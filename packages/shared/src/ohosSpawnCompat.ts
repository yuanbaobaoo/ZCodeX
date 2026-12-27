// OHOS 真机 bundle 树 ELF 无执行位（impl-04）：ZCodeX 自己的 Node 子进程在本线程内转成
// Worker 伪子进程；Agent Bash 的 `ohos-broker-zsh` spawn 转成 broker exec 通道的 TCP 客户端（impl-03 §9）。

import childProcess, { type ChildProcess, type SpawnOptions } from "node:child_process";
import {
  constants as fsConstants,
  closeSync,
  openSync,
  readFileSync,
  readlinkSync,
  writeSync,
} from "node:fs";
import { EventEmitter } from "node:events";
import { isAbsolute } from "node:path";
import { connect, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import { Worker } from "node:worker_threads";
import { isOhosRuntime } from "./runtimeEnv.js";

// Agent Bash 虚拟 shell 的唯一标识：作为 ZCODE_OHOS_AGENT_SHELL / SHELL 的值与 spawn 的
// command 出现；main 与 agent 两侧共用，杜绝各自写字面量后漂移。
export const OHOS_BROKER_EXEC_SHELL_ID = "ohos-broker-zsh";
// broker exec 通道的端口文件：main 侧 Worker 用 ZCODE_TERMINAL_PORT_FILE 指到同一绝对路径。
export const OHOS_BROKER_PORT_FILE = "/data/storage/el2/base/files/zcode-terminal/broker-port.txt";

interface OhosWorkerData {
  argv: string[];
  entry?: string;
  source?: string;
  sourceIsEsm?: boolean;
  cwd?: string;
}

// Worker 伪子进程的线程内引导：stdio 全部经 parentPort 桥接；process.exit 改为投递退出
// 消息并抛哨兵展开当前调用栈（真 process.exit 在 Worker 线程会连整个 Host 一起杀）。
const WORKER_BOOTSTRAP = `
const { parentPort, workerData } = require("node:worker_threads");
const { Readable } = require("node:stream");
const emit = (type, chunk) => {
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
  parentPort.postMessage({ type, data: buffer.toString("base64") });
};
const hook = (type) => (chunk, encoding, callback) => {
  emit(type, chunk);
  if (typeof encoding === "function") encoding();
  else if (typeof callback === "function") callback();
  return true;
};
process.stdout.write = hook("stdout");
process.stderr.write = hook("stderr");
const stdin = new Readable({ read() {} });
stdin.isTTY = false;
try { Object.defineProperty(process, "stdin", { value: stdin, configurable: true }); } catch {}
// 桥接 stdin 不是真实句柄，不自带「读取中让进程存活」的语义：读取期间持有 keepAlive
// 定时器模拟真 node 的 stdin 行为，end / 停读后放掉，线程才能像真进程一样自然排空。
let stdinEnded = false;
const stdinKeepAlive = setInterval(() => {}, 1 << 30);
stdinKeepAlive.unref();
const syncStdinKeepAlive = () => {
  const reading = stdin.listenerCount("data") > 0 || stdin.listenerCount("readable") > 0;
  if (reading && !stdinEnded) stdinKeepAlive.ref();
  else stdinKeepAlive.unref();
};
stdin.on("newListener", (event) => {
  if (event === "data" || event === "readable") queueMicrotask(syncStdinKeepAlive);
});
stdin.on("removeListener", (event) => {
  if (event === "data" || event === "readable") queueMicrotask(syncStdinKeepAlive);
});
stdin.on("end", () => {
  stdinEnded = true;
  syncStdinKeepAlive();
});
parentPort.on("message", (message) => {
  if (!message) return;
  if (message.type === "stdin") stdin.push(Buffer.from(message.data, "base64"));
  else if (message.type === "stdin-end") stdin.push(null);
});
process.argv = workerData.argv;
// Worker 线程没有 chdir：cwd 契约只覆盖 process.cwd()/process.chdir()，相对路径的
// 真实文件访问仍落在宿主进程 cwd（impl-03 §1 的已知限制）。
let cwdValue = typeof workerData.cwd === "string" ? workerData.cwd : process.cwd();
process.cwd = () => cwdValue;
process.chdir = (dir) => {
  cwdValue = require("node:path").resolve(cwdValue, String(dir));
};
const exitRequest = new Error("process.exit requested");
const exitPosted = { value: false };
const postExit = (code) => {
  if (exitPosted.value) return;
  exitPosted.value = true;
  parentPort.postMessage({ type: "exit", code });
};
process.exit = (code) => {
  postExit(Number.isFinite(code) ? code : (process.exitCode ?? 0));
  // 抛哨兵展开 process.exit 的调用栈；哨兵若是顶层未捕获，由下面的钩子吞掉。
  throw exitRequest;
};
const fail = (error) => {
  emit("stderr", String((error && error.stack) || error) + "\\n");
  // 顶层异常路径不抛哨兵（抛出去没有接收方）：退出消息交父线程 terminate 收口。
  postExit(1);
};
process.once("uncaughtException", (error) => {
  if (error === exitRequest) return;
  fail(error);
});
process.once("unhandledRejection", (reason) => {
  if (reason === exitRequest) return;
  fail(reason);
});
const loadEntry = async () => {
  if (workerData.entry) {
    await import(require("node:url").pathToFileURL(workerData.entry).href);
  } else if (workerData.sourceIsEsm) {
    const href = "data:text/javascript;base64," + Buffer.from(workerData.source, "utf8").toString("base64");
    await import(href);
  } else {
    const fn = require("node:vm").runInThisContext(
      "(function (exports, require, module, __filename, __dirname) { " + workerData.source + "\\n })",
      { filename: "<ohos-worker-eval>" }
    );
    const moduleObj = { exports: {} };
    fn(moduleObj.exports, require, moduleObj, "<ohos-worker-eval>", cwdValue);
  }
};
// 入口顶层跑完后 unref parentPort：不再有常驻句柄的线程自然排空退出（exit 码随
// process.exitCode），server 类入口靠自己的句柄常驻，行为与真 node 进程一致。
loadEntry()
  .then(() => parentPort.unref())
  .catch(fail);
`;

export interface OhosWorkerChildOptions {
  /** 绝对路径入口（.js/.cjs/.mjs，ESM 与 CJS 均可）。 */
  entry?: string;
  /** `--eval` 形态的源码；`sourceIsEsm` 为 false 时按 CommonJS eval。 */
  source?: string;
  sourceIsEsm?: boolean;
  /** 生效 argv，不含 execPath：引导线程把它置为 `[process.execPath, ...argv]`。 */
  argv: string[];
  env: Record<string, string>;
  cwd?: string;
  execArgv?: string[];
  resourceLimits?: {
    maxOldGenerationSizeMb?: number;
    maxYoungGenerationSizeMb?: number;
    codeRangeSizeMb?: number;
    stackSizeMb?: number;
  };
  /** 呈现给调用方的 spawnargs（缺省为 argv）。 */
  spawnargs?: readonly string[];
}

// 伪子进程没有进程身份：pid 恒为 undefined（threadId 会误导入 terminateProcessTree、
// 负 pgid 信号这类按 pid 的路径）；终止就是 terminate 线程，按信号语义发 exit/close。
class OhosWorkerChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly spawnfile: string;
  readonly spawnargs: string[];
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  private readonly worker: Worker;
  private settled = false;
  private closeEmitted = false;

  constructor(worker: Worker, spawnfile: string, spawnargs: string[]) {
    super();
    this.worker = worker;
    this.spawnfile = spawnfile;
    this.spawnargs = spawnargs;
    this.stdin.on("data", (chunk: Buffer) =>
      worker.postMessage({ type: "stdin", data: Buffer.from(chunk).toString("base64") }),
    );
    this.stdin.on("end", () => worker.postMessage({ type: "stdin-end" }));
    worker.on("message", (message: { type?: string; data?: string; code?: unknown }) => {
      if (!message) return;
      if (message.type === "stdout") this.stdout.write(Buffer.from(message.data ?? "", "base64"));
      else if (message.type === "stderr")
        this.stderr.write(Buffer.from(message.data ?? "", "base64"));
      else if (message.type === "exit") {
        // 线程退出消息（process.exit / 顶层异常）：收掉线程并按该退出码收尾。
        void this.worker.terminate();
        this.settle(typeof message.code === "number" ? message.code : 1, null);
      }
    });
    worker.on("error", (error) => {
      this.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
      // 没有监听方时不再 emit error：真 ChildProcess 会把无监听 error 变成未捕获异常，
      // 在 agent 线程里那等于整条链路崩溃；stderr 已带完整栈。
      if (this.listenerCount("error") > 0) this.emit("error", error);
      this.settle(1, null);
    });
    worker.on("exit", (code) => {
      // 线程自然结束（事件循环排空 / exitCode）：退出消息没来时按线程退出码收尾。
      if (!this.settled) this.settle(typeof code === "number" ? code : 1, null);
    });
    this.stdin.resume();
    queueMicrotask(() => this.emit("spawn"));
  }

  get pid(): number | undefined {
    return undefined;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    if (!this.settled) {
      void this.worker.terminate();
      this.settle(null, normalizeSignalName(signal));
    }
    return true;
  }

  ref(): this {
    this.worker.ref();
    return this;
  }

  unref(): this {
    this.worker.unref();
    return this;
  }

  // 真子进程语义：exit 先于 close；被信号终止时 code 为 null。emit 一律异步入队，
  // 绝不与 start/spawn 的同步段同帧发出（调用方要来得及挂监听）。
  private settle(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.settled) return;
    this.settled = true;
    if (code === null) this.signalCode = signal;
    else this.exitCode = code;
    queueMicrotask(() => {
      this.emit("exit", code, signal);
      this.stdout.end();
      this.stderr.end();
      const emitClose = () => {
        if (this.closeEmitted) return;
        this.closeEmitted = true;
        this.emit("close", code, signal);
      };
      this.stdout.once("close", emitClose);
      this.stderr.once("close", emitClose);
      const timer = setTimeout(emitClose, 1_000);
      timer.unref?.();
    });
  }
}

export function startOhosWorkerChild(options: OhosWorkerChildOptions): ChildProcess {
  const workerData: OhosWorkerData = {
    argv: [process.execPath, ...options.argv],
    ...(options.entry === undefined ? {} : { entry: options.entry }),
    ...(options.source === undefined ? {} : { source: options.source }),
    ...(options.sourceIsEsm === undefined ? {} : { sourceIsEsm: options.sourceIsEsm }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  };
  const worker = new Worker(WORKER_BOOTSTRAP, {
    eval: true,
    workerData,
    env: { ...options.env },
    execArgv: options.execArgv ?? [],
    ...(options.resourceLimits === undefined ? {} : { resourceLimits: options.resourceLimits }),
    stdout: false,
    stderr: false,
  });
  return new OhosWorkerChild(worker, process.execPath, [
    ...(options.spawnargs ?? options.argv),
  ] as string[]) as unknown as ChildProcess;
}

interface OhosNodeWorkerPlan {
  entry?: string;
  source?: string;
  sourceIsEsm?: boolean;
  argv: string[];
  execArgv?: string[];
  resourceLimits?: OhosWorkerChildOptions["resourceLimits"];
  spawnargs: string[];
}

function parseMaxOldSpaceSizeMb(arg: string): number | undefined {
  const value = Number(arg.slice("--max-old-space-size=".length));
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

// 只识别 ZCodeX 自己会发出的 Node CLI 形态；其余原样放行（真 spawn 按平台现状失败，
// 绝不静默模拟）。识别到的形态在 Worker 里等价运行：
//   (a) [可 honour 的 Node 选项…] <绝对路径 .js/.cjs/.mjs 入口> [参数…] —— plugin-host
//       前缀（[zcode.cjs, __zcode-plugin-host, server]）与 dynamic-workflow 入口都是它；
//   (b) [可 honour 的 Node 选项…] [--input-type=module|commonjs] --eval <source> [-- 参数…]；
//   (c) 可 honour 的 Node 选项：--require/-r（转 Worker execArgv）、--max-old-space-size=N
//       （转 resourceLimits.maxOldGenerationSizeMb）。
export function planOhosNodeWorkerChild(args: readonly string[]): OhosNodeWorkerPlan | undefined {
  const execArgv: string[] = [];
  let maxOldGenerationSizeMb: number | undefined;
  let inputType: "module" | "commonjs" | undefined;
  let evalSource: string | undefined;
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === undefined) break;
    if (arg === "--require" || arg === "-r") {
      const value = args[index + 1];
      if (typeof value !== "string") return undefined;
      execArgv.push(arg, value);
      index += 2;
      continue;
    }
    if (arg.startsWith("--require=") || arg.startsWith("-r=")) {
      execArgv.push(arg);
      index += 1;
      continue;
    }
    if (arg.startsWith("--max-old-space-size=")) {
      const value = parseMaxOldSpaceSizeMb(arg);
      if (value === undefined) return undefined;
      maxOldGenerationSizeMb = value;
      index += 1;
      continue;
    }
    // agent Worker 的 execArgv 里带着 --no-warnings（真机实测会进 plugin-host 前缀），
    // Worker execArgv 原样支持。
    if (arg === "--no-warnings") {
      execArgv.push(arg);
      index += 1;
      continue;
    }
    if (arg === "--input-type=module" || arg === "--input-type=commonjs") {
      inputType = arg === "--input-type=module" ? "module" : "commonjs";
      index += 1;
      continue;
    }
    if (arg === "--eval" || arg === "-e") {
      const value = args[index + 1];
      if (typeof value !== "string") return undefined;
      evalSource = value;
      index += 2;
      break;
    }
    if (arg.startsWith("--eval=") || arg.startsWith("-e=")) {
      evalSource = arg.slice(arg.indexOf("=") + 1);
      index += 1;
      break;
    }
    break;
  }
  const resourceLimits =
    maxOldGenerationSizeMb === undefined ? undefined : { maxOldGenerationSizeMb };
  if (evalSource !== undefined) {
    const rest = args.slice(index);
    if (rest[0] === "--") rest.shift();
    return {
      source: evalSource,
      sourceIsEsm: inputType === "module",
      argv: [...rest],
      ...(execArgv.length > 0 ? { execArgv } : {}),
      ...(resourceLimits === undefined ? {} : { resourceLimits }),
      spawnargs: [...args],
    };
  }
  const entry = args[index];
  if (typeof entry === "string" && isAbsolute(entry) && /\.(js|cjs|mjs)$/.test(entry)) {
    return {
      entry,
      argv: args.slice(index),
      ...(execArgv.length > 0 ? { execArgv } : {}),
      ...(resourceLimits === undefined ? {} : { resourceLimits }),
      spawnargs: [...args],
    };
  }
  return undefined;
}

function pickStringEnv(
  env: Record<string, string | undefined> | NodeJS.ProcessEnv | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? process.env)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

// broker 端口文件可能在 Worker 启动后才写出：异步重试约 2.5s，期间绝不阻塞事件循环。
const OHOS_BROKER_PORT_ATTEMPTS = 50;
const OHOS_BROKER_PORT_RETRY_MS = 50;

interface OhosBrokerSpawnOptions {
  cwd?: string | undefined;
  env?: Record<string, string | undefined> | NodeJS.ProcessEnv | undefined;
  signal?: AbortSignal | undefined;
  shell?: boolean | string | undefined;
  stdio?: ReadonlyArray<"pipe" | "ignore" | "inherit" | number | undefined> | string | undefined;
}

interface OhosExecSink {
  write(chunk: string): void;
  end(): void;
}

function createStreamSink(stream: PassThrough): OhosExecSink {
  return {
    write(chunk) {
      if (!stream.destroyed) stream.write(chunk);
    },
    end() {
      if (!stream.destroyed) stream.end();
    },
  };
}

function createInheritSink(stream: NodeJS.WriteStream | undefined): OhosExecSink {
  return {
    write(chunk) {
      stream?.write(chunk);
    },
    end() {},
  };
}

// 进程内「子进程」与父进程共享 fd 表：父进程 spawn 后会 close 自己的副本，先按
// /proc/self/fd 重新 open 出自有 fd；reopen 不可行（管道等）时直写传入 fd 且绝不关闭它。
function createFdSink(fd: number): OhosExecSink {
  let target = fd;
  let owned = false;
  try {
    const path = readlinkSync(`/proc/self/fd/${fd}`);
    target = openSync(
      path,
      fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT,
      0o600,
    );
    owned = true;
  } catch {
    // 直写原 fd。
  }
  return {
    write(chunk) {
      try {
        writeSync(target, Buffer.from(chunk, "utf8"));
      } catch {
        // 共享副本已被父进程关闭：输出无处可写，丢弃。
      }
    },
    end() {
      if (owned) {
        try {
          closeSync(target);
        } catch {
          // 已关闭。
        }
      }
    },
  };
}

function createDiscardSink(): OhosExecSink {
  return { write() {}, end() {} };
}

function createStdioSink(
  spec: "pipe" | "ignore" | "inherit" | number | undefined,
  stream: PassThrough,
  inheritTarget: NodeJS.WriteStream | undefined,
): OhosExecSink {
  if (spec === "ignore") return createDiscardSink();
  if (typeof spec === "number") return createFdSink(spec);
  if (spec === "inherit") return createInheritSink(inheritTarget);
  return createStreamSink(stream);
}

function readBrokerPort(portFile: string): number | undefined {
  try {
    const port = Number(readFileSync(portFile, "utf8").trim());
    if (Number.isInteger(port) && port > 0 && port < 65536) return port;
  } catch {
    // broker 启动中或文件缺失：继续重试。
  }
  return undefined;
}

const SIGNAL_NAMES_BY_NUMBER: Record<number, NodeJS.Signals> = {
  1: "SIGHUP",
  2: "SIGINT",
  3: "SIGQUIT",
  9: "SIGKILL",
  15: "SIGTERM",
};

function normalizeSignalName(signal: NodeJS.Signals | number | undefined): NodeJS.Signals {
  if (typeof signal === "number")
    return SIGNAL_NAMES_BY_NUMBER[signal] ?? (String(signal) as NodeJS.Signals);
  return signal ?? "SIGTERM";
}

// 执行适配器把 broker shell 的 spawn 当真子进程对待：exit → close 的顺序、信号语义与
// stdio 形态（pipe / ignore / 数值 fd）都对齐真 ChildProcess（impl-03 §9）。
class OhosBrokerExecChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly spawnfile: string;
  readonly spawnargs: string[];
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  private pidValue: number | undefined;
  private socket: Socket | undefined;
  private settled = false;
  private closeEmitted = false;
  private stdoutSink: OhosExecSink = createStreamSink(this.stdout);
  private stderrSink: OhosExecSink = createStreamSink(this.stderr);

  constructor(spawnfile: string, spawnargs: string[]) {
    super();
    this.spawnfile = spawnfile;
    this.spawnargs = spawnargs;
    // stdin 不转发给命令（与真 child 不同，命令以 stdin=ignore/pipe 形态拿到的是空流）：
    // 常驻 flow 模式丢弃写入，保证 buffer 不增长、写入永不报错。
    this.stdin.resume();
  }

  get pid(): number | undefined {
    // broker 回帧前没有真实 pid；绝不报 0/1/负数，负 pgid 信号会打到全应用。
    return this.pidValue;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    if (!this.settled) this.settle(null, normalizeSignalName(signal));
    return true;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }

  start(command: string, options: OhosBrokerSpawnOptions | undefined, portFile: string): void {
    this.stdoutSink = createStdioSink(
      resolveStdioEntry(options?.stdio, 1),
      this.stdout,
      process.stdout,
    );
    this.stderrSink = createStdioSink(
      resolveStdioEntry(options?.stdio, 2),
      this.stderr,
      process.stderr,
    );
    const signal = options?.signal;
    if (signal) {
      if (signal.aborted) this.kill("SIGTERM");
      else signal.addEventListener("abort", () => this.kill("SIGTERM"), { once: true });
    }
    this.readPortThenConnect(command, options, portFile, 0);
  }

  private readPortThenConnect(
    command: string,
    options: OhosBrokerSpawnOptions | undefined,
    portFile: string,
    attempt: number,
  ): void {
    if (this.settled) return;
    const port = readBrokerPort(portFile);
    if (port !== undefined) {
      this.openExecSocket(port, command, options);
      return;
    }
    if (attempt + 1 >= OHOS_BROKER_PORT_ATTEMPTS) {
      this.fail("zcode terminal broker port unavailable");
      return;
    }
    const timer = setTimeout(
      () => this.readPortThenConnect(command, options, portFile, attempt + 1),
      OHOS_BROKER_PORT_RETRY_MS,
    );
    timer.unref?.();
  }

  private openExecSocket(
    port: number,
    command: string,
    options: OhosBrokerSpawnOptions | undefined,
  ): void {
    const socket = connect({ port, host: "127.0.0.1" });
    this.socket = socket;
    let buffer = "";
    socket.once("connect", () => {
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(options?.env ?? process.env)) {
        if (typeof value === "string") env[key] = value;
      }
      socket.write(
        JSON.stringify({ type: "exec", command, cwd: options?.cwd ?? process.cwd(), env }) + "\n",
      );
    });
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
        if (!line.trim()) continue;
        let message: { type?: string; pid?: unknown; data?: unknown; code?: unknown };
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        this.handleFrame(message);
      }
    });
    socket.on("error", () => {
      // error 后必有 close；不重复 fail。
    });
    socket.on("close", () => {
      if (!this.settled) this.fail("zcode terminal broker closed the exec channel");
    });
  }

  private handleFrame(message: {
    type?: string;
    pid?: unknown;
    data?: unknown;
    code?: unknown;
  }): void {
    if (message.type === "spawned") {
      const pid = message.pid;
      if (typeof pid === "number" && Number.isInteger(pid) && pid > 1) this.pidValue = pid;
      return;
    }
    if (message.type === "data") {
      this.stdoutSink.write(
        typeof message.data === "string" ? message.data : String(message.data ?? ""),
      );
      return;
    }
    if (message.type === "exit") {
      const code = typeof message.code === "number" ? message.code : 1;
      this.settle(code, null);
    }
  }

  private fail(message: string): void {
    this.stderrSink.write(`${OHOS_BROKER_EXEC_SHELL_ID}: ${message}\n`);
    this.settle(127, null);
  }

  // 真子进程语义：exit 先于 close；被信号终止时 code 为 null、signalCode 记信号。
  // settle 可能在 spawn() 的同步段触发（signal 已 abort）：emit 统一异步入队，
  // 绝不早于 spawn 事件与调用方的监听挂载。
  private settle(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.settled) return;
    this.settled = true;
    this.socket?.destroy();
    this.socket = undefined;
    this.stdoutSink.end();
    this.stderrSink.end();
    if (code === null) this.signalCode = signal;
    else this.exitCode = code;
    queueMicrotask(() => {
      this.emit("exit", code, signal);
      const emitClose = () => {
        if (this.closeEmitted) return;
        this.closeEmitted = true;
        this.emit("close", code, signal);
      };
      // close 必须在 stdio 排空之后；流迟迟不关时由兜底定时器收口，绝不悬挂。
      this.stdout.once("close", emitClose);
      this.stderr.once("close", emitClose);
      const timer = setTimeout(emitClose, 1_000);
      timer.unref?.();
    });
  }
}

function resolveStdioEntry(
  stdio: OhosBrokerSpawnOptions["stdio"],
  position: 1 | 2,
): "pipe" | "ignore" | "inherit" | number | undefined {
  if (stdio === undefined || typeof stdio === "string") {
    // "pipe"/"ignore"/"inherit" 三个整体形态按三路同值展开。
    return stdio === undefined ? undefined : (stdio as "pipe" | "ignore" | "inherit");
  }
  return stdio[position];
}

export function startOhosBrokerExecChild(
  spawnargs: readonly string[],
  options: OhosBrokerSpawnOptions | undefined,
  portFile: string = OHOS_BROKER_PORT_FILE,
): ChildProcess {
  const command = spawnargs.length > 0 ? String(spawnargs[spawnargs.length - 1]) : "";
  const child = new OhosBrokerExecChild(OHOS_BROKER_EXEC_SHELL_ID, [...spawnargs]);
  queueMicrotask(() => child.emit("spawn"));
  child.start(command, options, portFile);
  return child as unknown as ChildProcess;
}

interface PatchedChildProcessModule {
  spawn: typeof childProcess.spawn;
  __ohosPluginHostPatched?: boolean;
}

let installedPatch:
  | { module: PatchedChildProcessModule; originalSpawn: typeof childProcess.spawn }
  | undefined;

export function installOhosSpawnCompat(): void {
  if (!isOhosRuntime()) return;
  // 补丁必须装在活的 CJS module 对象上：bundle 产物里所有 spawn 调用点都在调用时从该对象
  // 取值；经 namespace import 得到的 interop 对象属性是 getter-only，赋值是静默空操作。
  const module = childProcess as unknown as PatchedChildProcessModule;
  if (module.__ohosPluginHostPatched) return;
  const originalSpawn = module.spawn;
  installedPatch = { module, originalSpawn };
  module.spawn = function patchedSpawn(
    command: string,
    args: readonly string[] | undefined,
    options?: OhosBrokerSpawnOptions,
  ) {
    if (command === process.execPath && Array.isArray(args)) {
      const plan = planOhosNodeWorkerChild(args);
      if (plan) {
        console.error(`[ohos-spawn] node child in worker: ${plan.entry ?? "eval"}`);
        return startOhosWorkerChild({
          entry: plan.entry,
          source: plan.source,
          sourceIsEsm: plan.sourceIsEsm,
          argv: plan.argv,
          env: pickStringEnv(options?.env),
          ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(plan.execArgv === undefined ? {} : { execArgv: plan.execArgv }),
          ...(plan.resourceLimits === undefined ? {} : { resourceLimits: plan.resourceLimits }),
          spawnargs: plan.spawnargs,
        });
      }
    }
    if (command === OHOS_BROKER_EXEC_SHELL_ID && !options?.shell) {
      console.error("[ohos-spawn] broker exec");
      return startOhosBrokerExecChild(Array.isArray(args) ? args : [], options);
    }
    return originalSpawn(command, args as string[], (options ?? undefined) as SpawnOptions);
  } as typeof childProcess.spawn;
  module.__ohosPluginHostPatched = true;
}

// 仅供测试：把 spawn 恢复为原实现，验证补丁确实装在活模块对象上且可卸载。
export function uninstallOhosSpawnCompatForTest(): void {
  if (!installedPatch) return;
  installedPatch.module.spawn = installedPatch.originalSpawn;
  delete installedPatch.module.__ohosPluginHostPatched;
  installedPatch = undefined;
}
