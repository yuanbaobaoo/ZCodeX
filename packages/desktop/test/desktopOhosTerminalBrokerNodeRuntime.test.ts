import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  attachOhosTerminalBroker,
  ensureOhosTerminalWrapperArtifacts,
} from "../src/main/desktopOhosTerminalBroker.js";
import {
  collectOhosTerminalNodeCandidates,
  describeOhosTerminalNodeRejections,
} from "../src/main/desktopOhosTerminalNodeRuntime.js";

// OHOS 终端 broker 的 Node 运行时（impl-03 §9、impl-07）：候选按「CLT 根下的 node → PATH 上的
// node」排列，逐个真实 exec 试跑；不可执行的候选回退到下一个，全部不可用时报「存在但不可执行 +
// 候选路径 + 平台错误码」。spawn 失败只转成日志与状态，不冒泡成主进程未捕获异常。

type BrokerPort = Parameters<typeof attachOhosTerminalBroker>[0];

const roots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "zcode-broker-node-"));
  roots.push(root);
  return root;
}

/** CLT 根下的 node 候选（node/bin/node 形状）。 */
function cltNodePath(root: string): string {
  return join(root, "node", "bin", "node");
}

/** 起得了进程的假 node：打印自身路径后退出（wrapper 的 exec 试跑会等它结束）。 */
function writeRunnableNode(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '#!/bin/sh\necho "NODE=$0"\nexit 0\n');
  chmodSync(path, 0o755);
  return path;
}

/** 常驻的假 node：模拟 broker 长驻（绝对路径调 sleep，不依赖 PATH）。 */
function writeLongRunningNode(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '#!/bin/sh\necho "NODE=$0"\n/bin/sleep 30\n');
  chmodSync(path, 0o755);
  return path;
}

/** 起不了进程的假 node：文件在但没有执行位 → execve 报 EACCES。 */
function writeNonExecutableNode(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  chmodSync(path, 0o644);
  return path;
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
  return { info, warn, error, logger: { info: collect(info), warn: collect(warn), error: collect(error) } };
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

/** 直接执行 wrapper（走它自己的 #!/bin/sh shebang）。 */
function runWrapper(
  sandboxDir: string,
  env: NodeJS.ProcessEnv,
  args: string[] = ["-c", "echo hi"],
): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(join(sandboxDir, "zsh"), args, { env, encoding: "utf8" });
}

const ENV_KEYS = [
  "DEVECO_CLI_CLT_PATH",
  "COMMAND_LINE_TOOL_PATH",
  "PATH",
  "ZCODE_DATA_ROOT_DIR",
  "ZCODE_OHOS_TERMINAL_PATH_PIN",
] as const;

const originalEnv = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of ENV_KEYS) originalEnv.set(key, process.env[key]);
  // PATH 钉到空目录：候选只认测试显式给出的路径。
  process.env.PATH = "";
  delete process.env.DEVECO_CLI_CLT_PATH;
  delete process.env.COMMAND_LINE_TOOL_PATH;
  process.env.ZCODE_DATA_ROOT_DIR = makeRoot();
  process.env.ZCODE_OHOS_TERMINAL_PATH_PIN = "0";
});

afterEach(() => {
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("终端 broker 的 node 候选", () => {
  it("候选顺序：CLT 根下的 node → PATH 上的 node", () => {
    const root = makeRoot();
    const cltNode = writeNonExecutableNode(cltNodePath(root));
    const pathDir = makeRoot();
    const pathNode = writeNonExecutableNode(join(pathDir, "node"));
    process.env.DEVECO_CLI_CLT_PATH = root;
    process.env.PATH = pathDir;

    expect(collectOhosTerminalNodeCandidates()).toEqual([cltNode, pathNode]);
  });

  it("不存在的文件不算候选", () => {
    const root = makeRoot();
    process.env.DEVECO_CLI_CLT_PATH = root;

    expect(collectOhosTerminalNodeCandidates()).toEqual([]);
  });

  it("不可用候选的文案点名路径与原因", () => {
    expect(describeOhosTerminalNodeRejections([])).toBe("no node runtime found");
    expect(
      describeOhosTerminalNodeRejections([
        { path: "/clt/node", reason: "EACCES: spawn /clt/node EACCES" },
      ]),
    ).toBe("node runtime exists but is not executable: /clt/node (EACCES: spawn /clt/node EACCES)");
  });
});

describe("终端 broker：node 不可执行时的行为", () => {
  it("spawn 失败（EACCES）不产生未捕获异常，broker 转为不可用", async () => {
    const root = makeRoot();
    const cltNode = writeNonExecutableNode(cltNodePath(root));
    process.env.DEVECO_CLI_CLT_PATH = root;
    const port = new FakePort();
    const captured = createLogger();
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown): void => {
      uncaught.push(error);
    };
    process.on("uncaughtException", onUncaught);
    const dispose = attachOhosTerminalBroker(port as unknown as BrokerPort, {
      logger: captured.logger,
    });
    try {
      port.emit(spawnRequest("req-1"));

      await waitFor(() => port.posted.length > 0);
      const failed = port.posted[0]!;
      expect(failed.type).toBe("ohos-pty/spawn-failed");
      expect(failed.requestId).toBe("req-1");
      expect(String(failed.message)).toContain("exists but is not executable");
      expect(String(failed.message)).toContain(cltNode);
      expect(String(failed.message)).toContain("EACCES");
      expect(uncaught).toEqual([]);
      expect(captured.error.join("\n")).toContain("exists but is not executable");
    } finally {
      process.off("uncaughtException", onUncaught);
      dispose();
    }
  });

  it("CLT 根下的 node 不可执行时回退到 PATH 上可执行的 node", async () => {
    const root = makeRoot();
    const cltNode = writeNonExecutableNode(cltNodePath(root));
    const pathDir = makeRoot();
    const pathNode = writeLongRunningNode(join(pathDir, "node"));
    process.env.DEVECO_CLI_CLT_PATH = root;
    process.env.PATH = pathDir;
    const port = new FakePort();
    const captured = createLogger();
    const dispose = attachOhosTerminalBroker(port as unknown as BrokerPort, {
      logger: captured.logger,
    });
    try {
      await waitFor(() => captured.info.some((line) => line.includes("broker started")));

      const started = captured.info.find((line) => line.includes("broker started"))!;
      expect(started).toContain(pathNode);
      expect(started).not.toContain(cltNode);
      expect(captured.warn.join("\n")).toContain("EACCES");
    } finally {
      dispose();
    }
  });

  it("候选都不可执行时给出「存在但不可执行 + 候选路径 + 原因」", async () => {
    const root = makeRoot();
    const cltNode = writeNonExecutableNode(cltNodePath(root));
    const pathDir = makeRoot();
    const pathNode = writeNonExecutableNode(join(pathDir, "node"));
    process.env.DEVECO_CLI_CLT_PATH = root;
    process.env.PATH = pathDir;
    const port = new FakePort();
    const captured = createLogger();
    const dispose = attachOhosTerminalBroker(port as unknown as BrokerPort, {
      logger: captured.logger,
    });
    try {
      port.emit(spawnRequest("req-2"));

      await waitFor(() => port.posted.length > 0);
      const message = String(port.posted[0]!.message);
      expect(message).toContain("exists but is not executable");
      expect(message).toContain(cltNode);
      expect(message).toContain(pathNode);
      expect(message).toContain("EACCES");
    } finally {
      dispose();
    }
  });

  it("CLT 根下的 node 可执行时用它起 broker（行为不变）", async () => {
    const root = makeRoot();
    const cltNode = writeLongRunningNode(cltNodePath(root));
    const pathDir = makeRoot();
    const pathNode = writeLongRunningNode(join(pathDir, "node"));
    process.env.DEVECO_CLI_CLT_PATH = root;
    process.env.PATH = pathDir;
    const port = new FakePort();
    const captured = createLogger();
    const dispose = attachOhosTerminalBroker(port as unknown as BrokerPort, {
      logger: captured.logger,
    });
    try {
      await waitFor(() => captured.info.some((line) => line.includes("broker started")));

      const started = captured.info.find((line) => line.includes("broker started"))!;
      expect(started).toContain(cltNode);
      expect(started).not.toContain(pathNode);
    } finally {
      dispose();
    }
  });

  it("一个候选都没有时 broker 不可用并说明未找到 node", async () => {
    const port = new FakePort();
    const captured = createLogger();
    const dispose = attachOhosTerminalBroker(port as unknown as BrokerPort, {
      logger: captured.logger,
    });
    try {
      port.emit(spawnRequest("req-3"));

      await waitFor(() => port.posted.length > 0);
      expect(port.posted[0]!.type).toBe("ohos-pty/spawn-failed");
      expect(String(port.posted[0]!.message)).toContain("CLT Node not found");
      expect(captured.error.join("\n")).toContain("CLT Node not found");
    } finally {
      dispose();
    }
  });
});

describe("wrapper 启动器：与 broker 的 node 选择一致", () => {
  it("CLT 根下的 node 不可执行时回退到 PATH 上的 node", () => {
    const root = makeRoot();
    const cltNode = writeNonExecutableNode(cltNodePath(root));
    const pathDir = makeRoot();
    const pathNode = writeRunnableNode(join(pathDir, "node"));
    const sandboxDir = join(makeRoot(), "sandbox");
    ensureOhosTerminalWrapperArtifacts({ sandboxDir, portFile: join(makeRoot(), "port.txt") });

    const result = runWrapper(sandboxDir, {
      PATH: pathDir,
      DEVECO_CLI_CLT_PATH: root,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`NODE=${pathNode}`);
    expect(result.stdout).not.toContain(cltNode);
  });

  it("候选都不可执行时报「存在但不可执行」并退出 127", () => {
    const root = makeRoot();
    const cltNode = writeNonExecutableNode(cltNodePath(root));
    const pathDir = makeRoot();
    const pathNode = writeNonExecutableNode(join(pathDir, "node"));
    const sandboxDir = join(makeRoot(), "sandbox");
    ensureOhosTerminalWrapperArtifacts({ sandboxDir, portFile: join(makeRoot(), "port.txt") });

    const result = runWrapper(sandboxDir, {
      PATH: pathDir,
      DEVECO_CLI_CLT_PATH: root,
    });

    expect(result.status).toBe(127);
    expect(result.stderr).toContain("exists but is not executable");
    expect(result.stderr).toContain(cltNode);
    expect(result.stderr).toContain(pathNode);
  });

  it("CLT 根下的 node 可执行时用它（行为不变）", () => {
    const root = makeRoot();
    const cltNode = writeRunnableNode(cltNodePath(root));
    const pathDir = makeRoot();
    const pathNode = writeRunnableNode(join(pathDir, "node"));
    const sandboxDir = join(makeRoot(), "sandbox");
    ensureOhosTerminalWrapperArtifacts({ sandboxDir, portFile: join(makeRoot(), "port.txt") });

    const result = runWrapper(sandboxDir, {
      PATH: pathDir,
      DEVECO_CLI_CLT_PATH: root,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`NODE=${cltNode}`);
    expect(result.stdout).not.toContain(pathNode);
  });
});
