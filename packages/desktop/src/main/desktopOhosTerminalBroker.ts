import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { MessagePortMain } from "electron";
import { isOhosRuntime } from "@zcode/shared";
import { OHOS_BROKER_EXEC_SHELL_ID, OHOS_BROKER_PORT_FILE } from "@zcode/shared/ohos-spawn-compat";
import { ohosSshWrapperBinDir } from "@zcode/services/ohos";
import { OHOS_SANDBOX_FILES } from "@zcode/services/ohos-dev-data-root";
import { isOhosEmulatorRuntime } from "./desktopOhosDeviceProfile.js";
import {
  ensureOhosTerminalZdotdirShim,
  isOhosTerminalPathPinEnabled,
  OHOS_TERMINAL_ZDOTDIR_ENV_KEY,
} from "./desktopOhosTerminalZdotdir.js";
import type {
  OhosPtyHostToMainMessage,
  OhosPtyMainToHostMessage,
} from "@zcode/services/terminal/ohosTerminalPty";

// OHOS 终端 broker（impl-03 §9）：Main 用 Worker 线程承载 broker 并转发消息，zsh 由 broker 持有。
// Host 仍是 utilityProcess（看不到 /usr/bin），经 MessagePort 使用原 ohos-pty 协议。

interface BrokerDependencies {
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
  };
  // exec 通道端口文件的注入点：生产恒用共享常量，测试注入临时文件。
  portFile?: string;
}

const BROKER_SOURCE =
  '// OHOS terminal broker: owns /usr/bin/zsh and speaks ohos-pty JSON lines over stdio.\n// Main runs this file as a Worker thread in the Electron main process; Host connects through a relayed MessagePort.\nimport { spawn } from "node:child_process";\nimport { createInterface } from "node:readline";\nimport { createServer } from "node:net";\nimport { existsSync, writeFileSync } from "node:fs";\nimport { join } from "node:path";\nconst shell = process.env.ZCODE_TERMINAL_SHELL || "/usr/bin/zsh";\nfunction applyZdotdirShim(env) {\n  const shimDir = process.env.ZCODE_OHOS_TERMINAL_ZDOTDIR;\n  if (!shimDir || !existsSync(join(shimDir, ".zlogin"))) return;\n  const real = env.ZDOTDIR || env.HOME;\n  env.ZDOTDIR = shimDir;\n  if (real) env.ZCODE_OHOS_REAL_ZDOTDIR = real;\n}\nconst sessions = /* @__PURE__ */ new Map();\nlet nextId = 0;\nfunction send(message) {\n  process.stdout.write(JSON.stringify(message) + "\\n");\n}\nfunction echoTransform(chunk) {\n  let echo = "";\n  let toShell = "";\n  for (const ch of chunk) {\n    if (ch === "\\r") {\n      echo += "\\r\\n";\n      toShell += "\\n";\n    } else if (ch === "\\x7F") {\n      echo += "\\b \\b";\n    } else {\n      echo += ch;\n      toShell += ch;\n    }\n  }\n  return { echo, toShell };\n}\nfunction startSession(message) {\n  const sessionId = String(++nextId);\n  const env = Object.assign({}, message.env || {}, { SHELL: shell, TERM: "xterm-256color" });\n  delete env.NODE_OPTIONS;\n  delete env.ELECTRON_RUN_AS_NODE;\n  delete env.ELECTRON_EXEC_PATH_OHOS;\n  applyZdotdirShim(env);\n  const child = spawn(shell, ["-il"], { cwd: message.cwd, env, stdio: ["pipe", "pipe", "pipe"] });\n  let lastChar = "";\n  const normalize = (chunk) => {\n    let output = "";\n    for (const char of chunk) {\n      if (char === "\\n" && lastChar !== "\\r") output += "\\r";\n      output += char;\n      lastChar = char;\n    }\n    return output;\n  };\n  sessions.set(sessionId, child);\n  child.stdout?.on(\n    "data",\n    (chunk) => send({ type: "ohos-pty/data", sessionId, data: normalize(chunk.toString()) })\n  );\n  child.stderr?.on(\n    "data",\n    (chunk) => send({ type: "ohos-pty/data", sessionId, data: normalize(chunk.toString()) })\n  );\n  child.on(\n    "spawn",\n    () => send({ type: "ohos-pty/spawned", requestId: message.requestId, sessionId, pid: child.pid })\n  );\n  child.on("error", (error) => {\n    send({ type: "ohos-pty/spawn-failed", requestId: message.requestId, message: String(error) });\n    sessions.delete(sessionId);\n  });\n  child.on("close", (code) => {\n    sessions.delete(sessionId);\n    send({ type: "ohos-pty/exit", sessionId, exitCode: typeof code === "number" ? code : 1 });\n  });\n  sessions.set(sessionId + ":child", child);\n}\nconst execServer = createServer({ allowHalfOpen: true }, (socket) => {\n  let running;\n  const killRunningCommand = () => {\n    const child = running;\n    running = undefined;\n    if (!child || child.exitCode !== null || child.signalCode !== null) return;\n    try {\n      child.kill("SIGTERM");\n    } catch {}\n    const pid = child.pid;\n    setTimeout(() => {\n      if (child.exitCode === null && child.signalCode === null && pid) {\n        try {\n          process.kill(pid, "SIGKILL");\n        } catch {}\n      }\n    }, 2000).unref();\n  };\n  socket.on("close", killRunningCommand);\n  let buffer = "";\n  socket.on("data", (chunk) => {\n    buffer += chunk.toString();\n    let index = buffer.indexOf("\\n");\n    while (index >= 0) {\n      const line = buffer.slice(0, index);\n      buffer = buffer.slice(index + 1);\n      index = buffer.indexOf("\\n");\n      if (!line.trim()) continue;\n      let request;\n      try {\n        request = JSON.parse(line);\n      } catch {\n        socket.end();\n        return;\n      }\n      if (!request || request.type !== "exec" || typeof request.command !== "string") {\n        socket.end();\n        return;\n      }\n      const env = Object.assign({}, request.env || {}, { SHELL: shell, TERM: "dumb" });\n      delete env.NODE_OPTIONS;\n      delete env.ELECTRON_RUN_AS_NODE;\n      delete env.ELECTRON_EXEC_PATH_OHOS;\n      applyZdotdirShim(env);\n      const child = spawn(shell, ["-ilc", request.command], {\n        cwd: request.cwd,\n        env,\n        stdio: ["ignore", "pipe", "pipe"]\n      });\n      running = child;\n      child.on("spawn", () => {\n        if (!socket.destroyed) socket.write(JSON.stringify({ type: "spawned", pid: child.pid }) + "\\n");\n      });\n      const sendData = (data) => {\n        if (!socket.destroyed)\n          socket.write(JSON.stringify({ type: "data", data: data.toString() }) + "\\n");\n      };\n      child.stdout.on("data", sendData);\n      child.stderr.on("data", sendData);\n      child.on("error", () => {\n        running = undefined;\n        if (!socket.destroyed) socket.write(JSON.stringify({ type: "exit", code: 127 }) + "\\n");\n        socket.end();\n      });\n      child.on("close", (code) => {\n        running = undefined;\n        if (!socket.destroyed)\n          socket.write(\n            JSON.stringify({ type: "exit", code: typeof code === "number" ? code : 1 }) + "\\n"\n          );\n        socket.end();\n      });\n      return;\n    }\n  });\n  socket.on("error", () => void 0);\n});\nconst portFile = process.env.ZCODE_TERMINAL_PORT_FILE;\nexecServer.listen(0, "127.0.0.1", () => {\n  const address = execServer.address();\n  if (portFile && address && typeof address === "object") {\n    try {\n      writeFileSync(portFile, String(address.port) + "\\n", "utf8");\n    } catch {\n    }\n  }\n});\nconst lines = createInterface({ input: process.stdin });\nlines.on("line", (line) => {\n  let message;\n  try {\n    message = JSON.parse(line);\n  } catch {\n    return;\n  }\n  if (!message || typeof message !== "object") return;\n  if (message.type === "ohos-pty/spawn") {\n    startSession(message);\n    return;\n  }\n  const child = sessions.get(message.sessionId ?? "");\n  if (!child) return;\n  if (message.type === "ohos-pty/write") {\n    const { echo, toShell } = echoTransform(message.data || "");\n    if (echo) send({ type: "ohos-pty/data", sessionId: message.sessionId, data: echo });\n    if (toShell && child.stdin && !child.stdin.destroyed) child.stdin.write(toShell);\n    return;\n  }\n  if (message.type === "ohos-pty/kill") child.kill("SIGTERM");\n});\nconst shutdown = () => {\n  for (const [key, value] of sessions)\n    if (!key.endsWith(":child")) {\n      try {\n        value.kill("SIGTERM");\n      } catch {\n      }\n    }\n  execServer.close();\n};\nlines.on("close", shutdown);\n';

// 终端 broker 相关产物的沙箱目录：ZDOTDIR 垫片放这里（Host/Agent 与 Main 的 uid 不同，
// 用户 home 下的脚本可能不可执行）。
const OHOS_TERMINAL_SANDBOX_DIR = "/data/storage/el2/base/files/zcode-terminal";

export function shouldAttachOhosTerminalBroker(): boolean {
  if (!isOhosRuntime()) return false;
  return !isOhosEmulatorRuntime();
}

// Host fork 之前调用：Agent Bash 的 SHELL 直接指向 broker exec 通道的虚拟 shell 标识，
// 命令由 agent 线程内的 spawn 拦截送进 broker（impl-03 §9）——没有 wrapper 进程，
// 因此没有运行时候选门，也不写任何 Agent Bash 产物。
export function prepareOhosAgentShell(): string | undefined {
  if (!shouldAttachOhosTerminalBroker()) return undefined;
  process.env.ZCODE_OHOS_AGENT_SHELL = OHOS_BROKER_EXEC_SHELL_ID;
  return OHOS_BROKER_EXEC_SHELL_ID;
}

// 应用内终端的 PATH 钉扎（impl-07）：垫片写到 broker 端口文件同级的沙箱目录，经 broker
// 进程 env 下发。开关关闭、桥目录不存在或写不出来时返回 undefined——broker 不设 ZDOTDIR，
// 终端保持用户 rc 的原样 PATH，启动不被阻断。
function prepareOhosTerminalZdotdir(logger: BrokerDependencies["logger"]): string | undefined {
  if (!isOhosTerminalPathPinEnabled()) return undefined;
  const shimDir = ensureOhosTerminalZdotdirShim({
    shimDir: join(OHOS_TERMINAL_SANDBOX_DIR, "zdotdir"),
    bridgeBinDir: ohosSshWrapperBinDir(OHOS_SANDBOX_FILES),
  });
  if (!shimDir) {
    logger.warn("[ohos-terminal] zdotdir shim unavailable; terminal keeps the user PATH");
  }
  return shimDir;
}

/** spawn 失败的原因：平台给的错误码 + 描述（例：EACCES: spawn /path EACCES）。 */
function describeSpawnError(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    const message = (error as { message?: unknown }).message;
    if (typeof code === "string" && typeof message === "string") return code + ": " + message;
    if (typeof code === "string") return code;
    if (typeof message === "string") return message;
  }
  return String(error);
}

/** broker 不可用时的兜底文案前缀。 */
const BROKER_RUNTIME_UNAVAILABLE = "OHOS terminal broker runtime unavailable";

// stdin end 后 Worker 应自行排空退出；超过该时限仍不退就 terminate，避免线程常驻。
const OHOS_TERMINAL_WORKER_TERMINATE_MS = 1_000;

export function attachOhosTerminalBroker(
  port: MessagePortMain,
  dependencies: BrokerDependencies,
): () => void {
  const logger = dependencies.logger;
  let worker: Worker | undefined;
  let exited = false;
  let disposed = false;
  let state: "starting" | "ready" | "unavailable" = "starting";
  let unavailableReason = BROKER_RUNTIME_UNAVAILABLE + " (broker not started)";
  const queued: OhosPtyHostToMainMessage[] = [];

  const postSpawnFailed = (requestId: string, message: string): void => {
    try {
      port.postMessage({ type: "ohos-pty/spawn-failed", requestId, message });
    } catch {
      // 端口已关闭（Host 已退出）：没有接收方，无需再报错。
    }
  };

  // broker 不可用：把 spawn 请求明确拒掉，终端提示失败而不是静默挂起。Host 仍是终端
  // 服务所有者，不因 broker 起不来而退出。
  const markUnavailable = (reason: string): void => {
    if (state === "unavailable") return;
    state = "unavailable";
    unavailableReason = reason;
    logger.error("[ohos-terminal] " + reason);
    for (const message of queued.splice(0)) {
      if (message.type === "ohos-pty/spawn") postSpawnFailed(message.requestId, reason);
    }
  };

  port.on("message", (event: Electron.MessageEvent) => {
    const message = event.data as OhosPtyHostToMainMessage;
    if (state === "unavailable") {
      if (message.type === "ohos-pty/spawn") postSpawnFailed(message.requestId, unavailableReason);
      return;
    }
    // broker 线程起来之前先排队：Worker 启动是异步的，终端请求不能丢。
    if (state === "starting") {
      queued.push(message);
      return;
    }
    if (worker?.stdin && !worker.stdin.destroyed) {
      worker.stdin.write(JSON.stringify(message) + "\n");
    }
  });
  port.start();

  const dispose = (): void => {
    disposed = true;
    try {
      worker?.stdin?.end();
    } catch {
      // 线程已退出
    }
    if (!worker || exited) return;
    // stdin end 后 broker 会自行排空退出；线程不退就 terminate，避免常驻。
    const victim = worker;
    const timer = setTimeout(() => {
      try {
        void victim.terminate();
      } catch {
        // 线程已退出
      }
    }, OHOS_TERMINAL_WORKER_TERMINATE_MS);
    victim.once("exit", () => clearTimeout(timer));
  };

  const dataRoot =
    process.env.ZCODE_DATA_ROOT_DIR?.trim() ||
    join(process.env.HOME?.trim() || "/data/storage/el2/base/files", ".zcode");
  const brokerDir = join(dataRoot, "terminal");
  const brokerPath = join(brokerDir, "ohos-terminal-broker.mjs");
  try {
    mkdirSync(brokerDir, { recursive: true });
    writeFileSync(brokerPath, BROKER_SOURCE, "utf8");
  } catch (error) {
    logger.error("[ohos-terminal] cannot write broker script", error);
    markUnavailable("OHOS terminal broker unavailable (cannot write broker script)");
    return dispose;
  }
  const zdotdirShim = prepareOhosTerminalZdotdir(logger);
  const brokerEnv = {
    ...process.env,
    ZCODE_OHOS_RUNTIME: "1",
    ZCODE_TERMINAL_PORT_FILE: dependencies.portFile ?? OHOS_BROKER_PORT_FILE,
    ...(zdotdirShim ? { [OHOS_TERMINAL_ZDOTDIR_ENV_KEY]: zdotdirShim } : {}),
  };

  // broker 用 Electron 内置的 Node 在 Worker 线程里跑（impl-03 §9）：没有运行时候选查找；
  // error/早退 exit 只转成日志与状态，不冒泡成主进程未捕获异常。
  const startWorker = (): void => {
    if (disposed) return;
    let broker: Worker;
    try {
      broker = new Worker(pathToFileURL(brokerPath), {
        env: brokerEnv,
        stdin: true,
        stdout: true,
        stderr: true,
      });
    } catch (error) {
      markUnavailable(
        "OHOS terminal broker unavailable (worker start failed: " + describeSpawnError(error) + ")",
      );
      return;
    }
    worker = broker;
    broker.on("online", () => {
      if (state === "unavailable" || disposed) return;
      state = "ready";
      logger.info(
        "[ohos-terminal] broker worker online threadId=" +
          String(broker.threadId) +
          " zdotdir=" +
          (zdotdirShim ?? "(none)"),
      );
      for (const message of queued.splice(0)) {
        if (broker.stdin && !broker.stdin.destroyed) {
          broker.stdin.write(JSON.stringify(message) + "\n");
        }
      }
    });
    broker.stderr?.on("data", (chunk: Buffer) => {
      logger.warn("[ohos-terminal] broker stderr: " + chunk.toString().trim());
    });
    // stdin 写失败（线程已退出）转成日志，不冒泡成未捕获异常。
    broker.stdin?.on("error", () => undefined);
    let buffer = "";
    broker.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim().length > 0) {
          try {
            port.postMessage(JSON.parse(line) as OhosPtyMainToHostMessage);
          } catch {
            // 端口已关闭（Host 已退出）或消息不是合法 JSON：都不冒泡成未捕获异常。
            logger.warn("[ohos-terminal] invalid broker message");
          }
        }
        index = buffer.indexOf("\n");
      }
    });
    broker.on("error", (error) => {
      logger.error("[ohos-terminal] broker worker error", error);
      markUnavailable(
        "OHOS terminal broker unavailable (worker error: " + describeSpawnError(error) + ")",
      );
    });
    broker.on("exit", (code) => {
      exited = true;
      logger.warn("[ohos-terminal] broker exited code=" + String(code ?? -1));
      if (!disposed) {
        markUnavailable(
          "OHOS terminal broker unavailable (broker exited, code=" + String(code ?? -1) + ")",
        );
      }
    });
  };
  startWorker();
  return dispose;
}
