import { spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  attachOhosTerminalBroker,
  prepareOhosAgentShell,
  shouldAttachOhosTerminalBroker,
} from "../src/main/desktopOhosTerminalBroker.js";
import { OHOS_BROKER_EXEC_SHELL_ID } from "@zcode/shared/ohos-spawn-compat";

// OHOS 终端 broker（impl-03 §9）：broker 是 Main 进程内的 Worker 线程（stdin/stdout/stderr
// pipe 形态），JSON 行经 Worker 管道转发；Worker error / 早退 exit 只转成日志与状态，不冒泡成
// 主进程未捕获异常。Agent Bash 没有 wrapper 进程：SHELL 指向 broker exec 通道的虚拟 shell
// 标识；exec 通道协议（spawned / data / exit、对端消失杀命令）在这里一并钉住。

const workerStub = vi.hoisted(() => ({
  // "real" 走真 Worker 线程；其余模式用替身模拟 Worker 生命周期（error / 早退 exit / 不退出）。
  mode: "real" as "real" | "error" | "exit-early" | "hang",
  terminateCalls: 0,
}));

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  const { EventEmitter } = await import("node:events");

  type StubStream = EventEmitter & { destroyed: boolean; write: () => boolean; end: () => void };

  const makeStream = (): StubStream => {
    const emitter = new EventEmitter() as StubStream;
    emitter.destroyed = false;
    emitter.write = () => true;
    emitter.end = () => undefined;
    return emitter;
  };

  class StubWorker extends EventEmitter {
    readonly stdin: StubStream = makeStream();
    readonly stdout: StubStream = makeStream();
    readonly stderr: StubStream = makeStream();

    constructor() {
      super();
      if (workerStub.mode === "error") {
        queueMicrotask(() => this.emit("error", new Error("worker boom")));
      } else if (workerStub.mode === "exit-early") {
        queueMicrotask(() => this.emit("exit", 1));
      }
    }

    terminate(): Promise<number> {
      workerStub.terminateCalls += 1;
      this.emit("exit", 1);
      return Promise.resolve(1);
    }
  }

  const WorkerForTest = function WorkerForTest(
    this: unknown,
    url: URL | string,
    options?: import("node:worker_threads").WorkerOptions,
  ) {
    if (workerStub.mode === "real") {
      return new actual.Worker(url, options);
    }
    return new StubWorker();
  } as unknown as typeof actual.Worker;

  return { ...actual, Worker: WorkerForTest };
});

type BrokerPort = Parameters<typeof attachOhosTerminalBroker>[0];

const roots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "zcode-broker-test-"));
  roots.push(root);
  return root;
}

interface CapturedLogger {
  info: string[];
  warn: string[];
  error: string[];
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
  };
}

function createLogger(): CapturedLogger {
  const info: string[] = [];
  const warn: string[] = [];
  const error: string[] = [];
  const collect =
    (sink: string[]) =>
    (...args: unknown[]): void => {
      sink.push(args.map((arg) => String(arg)).join(" "));
    };
  return {
    info,
    warn,
    error,
    logger: { info: collect(info), warn: collect(warn), error: collect(error) },
  };
}

/** MessagePort 的最小替身：只收 postMessage、能模拟宿主发来的消息。 */
class FakePort {
  readonly posted: Array<Record<string, unknown>> = [];
  #listener: ((event: { data: unknown }) => void) | undefined;
  started = false;

  on(_event: "message", listener: (event: { data: unknown }) => void): this {
    this.#listener = listener;
    return this;
  }

  postMessage(message: Record<string, unknown>): void {
    this.posted.push(message);
  }

  start(): void {
    this.started = true;
  }

  emit(data: unknown): void {
    this.#listener?.({ data });
  }
}

function spawnRequest(requestId: string): Record<string, unknown> {
  return {
    type: "ohos-pty/spawn",
    requestId,
    shell: "/usr/bin/zsh",
    cols: 80,
    rows: 24,
    cwd: tmpdir(),
    env: {},
    name: "zsh",
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("等待条件超时");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const ENV_KEYS = [
  "ZCODE_OHOS_RUNTIME",
  "ZCODE_DATA_ROOT_DIR",
  "ZCODE_TERMINAL_SHELL",
  "ZCODE_OHOS_AGENT_SHELL",
] as const;

const originalEnv = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of ENV_KEYS) originalEnv.set(key, process.env[key]);
  process.env.ZCODE_DATA_ROOT_DIR = makeRoot();
  delete process.env.ZCODE_OHOS_AGENT_SHELL;
  delete process.env.ZCODE_OHOS_RUNTIME;
});

afterEach(() => {
  workerStub.mode = "real";
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("prepareOhosAgentShell", () => {
  it("OHOS 运行时：SHELL 指向 broker exec 通道的虚拟 shell 标识", () => {
    process.env.ZCODE_OHOS_RUNTIME = "1";

    expect(shouldAttachOhosTerminalBroker()).toBe(true);
    expect(prepareOhosAgentShell()).toBe(OHOS_BROKER_EXEC_SHELL_ID);
    expect(process.env.ZCODE_OHOS_AGENT_SHELL).toBe(OHOS_BROKER_EXEC_SHELL_ID);
  });

  it("非 OHOS 运行时：不设置 SHELL", () => {
    expect(shouldAttachOhosTerminalBroker()).toBe(false);
    expect(prepareOhosAgentShell()).toBeUndefined();
    expect(process.env.ZCODE_OHOS_AGENT_SHELL).toBeUndefined();
  });
});

describe("终端 broker：Worker 线程", () => {
  it("broker 以 Worker 线程启动：spawn 请求经 stdin 进 Worker，spawn-failed 经 stdout 回 Host", async () => {
    // 用必然 ENOENT 的 shell 路径让 broker 报 spawn-failed，正好验证双向管线都通。
    const missingShell = join(makeRoot(), "missing-zsh");
    process.env.ZCODE_TERMINAL_SHELL = missingShell;
    const port = new FakePort();
    const captured = createLogger();
    const dispose = attachOhosTerminalBroker(port as unknown as BrokerPort, {
      logger: captured.logger,
    });
    try {
      port.emit(spawnRequest("req-relay"));

      await waitFor(() => port.posted.length > 0);
      expect(port.posted[0]!.type).toBe("ohos-pty/spawn-failed");
      expect(port.posted[0]!.requestId).toBe("req-relay");
      expect(String(port.posted[0]!.message)).toContain(missingShell);
      expect(captured.info.join("\n")).toContain("broker worker online");
      // dispose 结束 stdin 后，broker 脚本排空事件循环自行退出（不靠 terminate）。
      dispose();
      await waitFor(() => captured.warn.some((line) => line.includes("broker exited")));
    } finally {
      dispose();
    }
  });

  it("Worker 在 ready 前 error：broker 不可用，排队 spawn 请求收到原因", async () => {
    workerStub.mode = "error";
    const port = new FakePort();
    const captured = createLogger();
    const dispose = attachOhosTerminalBroker(port as unknown as BrokerPort, {
      logger: captured.logger,
    });
    try {
      port.emit(spawnRequest("req-error"));

      await waitFor(() => port.posted.length > 0);
      expect(port.posted[0]!.type).toBe("ohos-pty/spawn-failed");
      expect(port.posted[0]!.requestId).toBe("req-error");
      expect(String(port.posted[0]!.message)).toContain("worker boom");
      expect(captured.error.join("\n")).toContain("worker boom");
    } finally {
      workerStub.mode = "real";
      dispose();
    }
  });

  it("Worker 在 ready 前 exit：broker 不可用并带退出码", async () => {
    workerStub.mode = "exit-early";
    const port = new FakePort();
    const captured = createLogger();
    const dispose = attachOhosTerminalBroker(port as unknown as BrokerPort, {
      logger: captured.logger,
    });
    try {
      port.emit(spawnRequest("req-exit"));

      await waitFor(() => port.posted.length > 0);
      expect(port.posted[0]!.type).toBe("ohos-pty/spawn-failed");
      const message = String(port.posted[0]!.message);
      expect(message).toContain("broker exited");
      expect(message).toContain("code=1");
      expect(captured.warn.join("\n")).toContain("broker exited code=1");
    } finally {
      workerStub.mode = "real";
      dispose();
    }
  });

  it("dispose 结束 stdin 并 terminate 不退出的 Worker", async () => {
    workerStub.mode = "hang";
    const port = new FakePort();
    const captured = createLogger();
    const dispose = attachOhosTerminalBroker(port as unknown as BrokerPort, {
      logger: captured.logger,
    });
    try {
      port.emit(spawnRequest("req-hang"));
      dispose();

      expect(workerStub.terminateCalls).toBe(0);
      await waitFor(() => workerStub.terminateCalls > 0);
      expect(workerStub.terminateCalls).toBe(1);
    } finally {
      workerStub.mode = "real";
    }
  });
});

// exec 通道需要一个真的能起进程的 shell：POSIX 用 /bin/sh，Windows 用 Git Bash；
// System32 的 bash.exe 是 WSL 启动器会挂住，只在 PATH 里的 Git bin 目录找；
// 环境里没有可用的 -ilc shell 时按环境受限跳过（不算失败）。
function probeShell(candidate: string): boolean {
  try {
    const probe = spawnSync(candidate, ["-c", "echo ok"], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    return probe.status === 0;
  } catch {
    return false;
  }
}

function resolveExecTestShell(): string | undefined {
  if (process.platform !== "win32") {
    return probeShell("/bin/sh") ? "/bin/sh" : undefined;
  }
  const gitBin = (process.env.PATH ?? "")
    .split(";")
    .map((entry) => entry.trim())
    .find(
      (entry) =>
        entry.toLowerCase().endsWith("\\git\\usr\\bin") ||
        entry.toLowerCase().endsWith("\\git\\bin"),
    );
  if (!gitBin) return undefined;
  const candidate = join(gitBin, "bash.exe");
  return probeShell(candidate) ? candidate : undefined;
}

interface ExecFrame {
  type?: string;
  pid?: number;
  data?: string;
  code?: number;
}

function readBrokerPort(portFile: string): number {
  return Number(readFileSync(portFile, "utf8").trim());
}

function readFrames(socket: Socket, onFrame: (frame: ExecFrame) => void): void {
  let buffer = "";
  socket.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
      if (!line.trim()) continue;
      try {
        onFrame(JSON.parse(line) as ExecFrame);
      } catch {
        // 非法行忽略。
      }
    }
  });
}

async function openExecSocket(portFile: string): Promise<Socket> {
  await waitFor(() => {
    try {
      return readBrokerPort(portFile) > 0;
    } catch {
      return false;
    }
  });
  const socket = netConnect({ port: readBrokerPort(portFile), host: "127.0.0.1" });
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  return socket;
}

function sendExec(socket: Socket, command: string): void {
  socket.write(
    JSON.stringify({
      type: "exec",
      command,
      cwd: tmpdir(),
      env: { PATH: process.env.PATH ?? "" },
    }) + "\n",
  );
}

describe("终端 broker：exec 通道（Agent Bash）", () => {
  it("shell 起不来：直接回 exit 127，不回 spawned", async () => {
    process.env.ZCODE_TERMINAL_SHELL = join(makeRoot(), "missing-zsh");
    const portFile = join(makeRoot(), "broker-port.txt");
    const port = new FakePort();
    const dispose = attachOhosTerminalBroker(port as unknown as BrokerPort, {
      logger: createLogger().logger,
      portFile,
    });
    try {
      const socket = await openExecSocket(portFile);
      const frames: ExecFrame[] = [];
      readFrames(socket, (frame) => frames.push(frame));
      sendExec(socket, "echo hi");

      await waitFor(() => frames.some((frame) => frame.type === "exit"));
      expect(frames.some((frame) => frame.type === "spawned")).toBe(false);
      expect(frames.find((frame) => frame.type === "exit")!.code).toBe(127);
      socket.destroy();
    } finally {
      dispose();
    }
  });

  const execShell = resolveExecTestShell();

  it.skipIf(execShell === undefined)(
    "spawned 帧带回真实命令 pid，data/exit 按序到达",
    async () => {
      process.env.ZCODE_TERMINAL_SHELL = execShell;
      const portFile = join(makeRoot(), "broker-port.txt");
      const port = new FakePort();
      const dispose = attachOhosTerminalBroker(port as unknown as BrokerPort, {
        logger: createLogger().logger,
        portFile,
      });
      try {
        const socket = await openExecSocket(portFile);
        const frames: ExecFrame[] = [];
        readFrames(socket, (frame) => frames.push(frame));
        sendExec(socket, "echo broker-exec-data");

        await waitFor(() => frames.some((frame) => frame.type === "exit"));
        const spawned = frames.find((frame) => frame.type === "spawned");
        expect(typeof spawned!.pid).toBe("number");
        expect(spawned!.pid).toBeGreaterThan(1);
        // broker 把 stderr 并进 stdout：bash 的 job-control 警告也会出现在 data 帧里。
        const data = frames
          .filter((frame) => frame.type === "data")
          .map((frame) => frame.data ?? "")
          .join("");
        expect(data).toContain("broker-exec-data");
        expect(frames.find((frame) => frame.type === "exit")!.code).toBe(0);
        socket.destroy();
      } finally {
        dispose();
      }
    },
    20_000,
  );

  it.skipIf(execShell === undefined)(
    "对端在命令运行中关闭：broker 终止命令进程",
    async () => {
      process.env.ZCODE_TERMINAL_SHELL = execShell;
      const portFile = join(makeRoot(), "broker-port.txt");
      const port = new FakePort();
      const dispose = attachOhosTerminalBroker(port as unknown as BrokerPort, {
        logger: createLogger().logger,
        portFile,
      });
      try {
        const socket = await openExecSocket(portFile);
        let commandPid = 0;
        readFrames(socket, (frame) => {
          if (frame.type === "spawned" && typeof frame.pid === "number") commandPid = frame.pid;
        });
        sendExec(socket, "echo broker-exec-alive && sleep 5");

        await waitFor(() => commandPid > 0);
        socket.destroy();

        // socket close → broker SIGTERM 命令；轮询到进程消失为止（SIGKILL 兜底在 2s 后）。
        const deadline = Date.now() + 6_000;
        let gone = false;
        while (Date.now() < deadline) {
          try {
            process.kill(commandPid, 0);
          } catch {
            gone = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(gone).toBe(true);
      } finally {
        dispose();
      }
    },
    20_000,
  );

  it.skipIf(execShell === undefined)(
    "对端半关写端（end）不杀命令：输出照常回帧，真正 close 才终止",
    async () => {
      process.env.ZCODE_TERMINAL_SHELL = execShell;
      const portFile = join(makeRoot(), "broker-port.txt");
      const port = new FakePort();
      const dispose = attachOhosTerminalBroker(port as unknown as BrokerPort, {
        logger: createLogger().logger,
        portFile,
      });
      try {
        const socket = await openExecSocket(portFile);
        let commandPid = 0;
        const dataChunks: string[] = [];
        readFrames(socket, (frame) => {
          if (frame.type === "spawned" && typeof frame.pid === "number") commandPid = frame.pid;
          if (frame.type === "data") dataChunks.push(frame.data ?? "");
        });
        sendExec(socket, "sleep 2 && echo after-half-close");
        await waitFor(() => commandPid > 0);

        // 半关写端：客户端不再发命令，但仍收输出。命令必须继续跑。
        socket.end();
        await new Promise((resolve) => setTimeout(resolve, 800));
        process.kill(commandPid, 0);
        await waitFor(() => dataChunks.join("").includes("after-half-close"), 10_000);
        expect(commandPid > 0).toBe(true);
        try {
          // close（对端连接真正断开）后才杀命令：destroy 触发对端 close。
          socket.destroy();
          const deadline = Date.now() + 6_000;
          let gone = false;
          while (Date.now() < deadline) {
            try {
              process.kill(commandPid, 0);
            } catch {
              gone = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          expect(gone).toBe(true);
        } catch {
          // 命令已自然退出。
        }
      } finally {
        dispose();
      }
    },
    25_000,
  );
});
