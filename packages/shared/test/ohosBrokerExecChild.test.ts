import type { ChildProcess } from "node:child_process";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  installOhosSpawnCompat,
  OHOS_BROKER_EXEC_SHELL_ID,
  startOhosBrokerExecChild,
  uninstallOhosSpawnCompatForTest,
} from "../src/ohosSpawnCompat.js";

// Agent Bash 的 spawn 拦截（impl-03 §9）：`ohos-broker-zsh` 在本线程内变成 broker exec
// 通道的 TCP 客户端。这里用本地 net 服务扮演 broker，按协议逐帧钉住行为。

interface ExecRequest {
  type?: string;
  command?: string;
  cwd?: string;
  env?: Record<string, string>;
}

interface FakeBroker {
  server: Server;
  port: number;
  requests: ExecRequest[];
  reply: (request: ExecRequest, socket: Socket) => void;
}

function createFakeBroker(reply: FakeBroker["reply"]): Promise<FakeBroker> {
  const broker: FakeBroker = {
    server: createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        let index = buffer.indexOf("\n");
        while (index >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          index = buffer.indexOf("\n");
          if (!line.trim()) continue;
          let request: ExecRequest;
          try {
            request = JSON.parse(line) as ExecRequest;
          } catch {
            continue;
          }
          broker.requests.push(request);
          reply(request, socket);
        }
      });
    }),
    port: 0,
    requests: [],
    reply,
  };
  return new Promise((resolve) => {
    broker.server.listen(0, "127.0.0.1", () => {
      const address = broker.server.address();
      broker.port = typeof address === "object" && address !== null ? address.port : 0;
      resolve(broker);
    });
  });
}

function closeBroker(broker: FakeBroker): Promise<void> {
  return new Promise((resolve) => broker.server.close(() => resolve()));
}

const roots: string[] = [];
const originalEnv = new Map<string, string | undefined>();

function makePortFile(brokerPort: number): string {
  const portFile = join(mkdtempSync(join(tmpdir(), "ohos-broker-exec-")), "broker-port.txt");
  roots.push(portFile);
  writeFileSync(portFile, `${brokerPort}\n`, "utf8");
  return portFile;
}

interface ExecOptionsLike {
  cwd?: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  stdio?: ReadonlyArray<"pipe" | "ignore" | number | undefined> | string;
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

beforeEach(() => {
  originalEnv.set("ZCODE_OHOS_RUNTIME", process.env.ZCODE_OHOS_RUNTIME);
  process.env.ZCODE_OHOS_RUNTIME = "1";
});

afterEach(() => {
  uninstallOhosSpawnCompatForTest();
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("ohos broker exec child", () => {
  it("exec 帧、spawned pid、data/exit 语义与真实 child 对齐", async () => {
    const broker = await createFakeBroker((_request, socket) => {
      socket.write(JSON.stringify({ type: "spawned", pid: 424_242 }) + "\n");
      socket.write(JSON.stringify({ type: "data", data: "broker-out\n" }) + "\n");
      socket.write(JSON.stringify({ type: "exit", code: 0 }) + "\n");
    });
    const portFile = makePortFile(broker.port);
    const child = startOhosBrokerExecChild(
      ["-c", "-l", "echo hi"],
      { cwd: tmpdir(), env: { OHOS_TEST_ENV: "1" } },
      portFile,
    );
    let stdout = "";
    child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    const exit = new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
      child.once("exit", (code, signal) => resolve([code, signal])),
    );
    const close = new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
      child.once("close", (code, signal) => resolve([code, signal])),
    );
    const spawned = new Promise<void>((resolve) => child.once("spawn", resolve));
    await spawned;
    await waitFor(() => stdout.includes("broker-out"));
    expect(broker.requests[0]).toMatchObject({ type: "exec", command: "echo hi", cwd: tmpdir() });
    expect(broker.requests[0]!.env!["OHOS_TEST_ENV"]).toBe("1");
    expect(child.pid).toBe(424_242);
    expect(child.exitCode).toBe(0);
    expect(child.signalCode).toBeNull();
    await expect(exit).resolves.toEqual([0, null]);
    await expect(close).resolves.toEqual([0, null]);
    await closeBroker(broker);
  });

  it("stdin 写入不报错也不积压（命令拿不到 stdin）", async () => {
    const broker = await createFakeBroker((_request, socket) => {
      socket.write(JSON.stringify({ type: "spawned", pid: 424_243 }) + "\n");
      socket.write(JSON.stringify({ type: "exit", code: 0 }) + "\n");
    });
    const portFile = makePortFile(broker.port);
    const child = startOhosBrokerExecChild(["-c", "echo hi"], { cwd: tmpdir() }, portFile);
    const errors: unknown[] = [];
    child.stdin.on("error", (error: unknown) => errors.push(error));
    for (let round = 0; round < 64; round += 1) child.stdin.write("x".repeat(4096));
    child.stdin.end();
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    expect(errors).toEqual([]);
    await closeBroker(broker);
  });

  it("kill 销毁 socket 并按被信号终止的语义收尾", async () => {
    let sawClose = false;
    const broker = await createFakeBroker((_request, socket) => {
      socket.write(JSON.stringify({ type: "spawned", pid: 424_244 }) + "\n");
      socket.on("close", () => (sawClose = true));
    });
    const portFile = makePortFile(broker.port);
    const child = startOhosBrokerExecChild(["-c", "sleep 30"], { cwd: tmpdir() }, portFile);
    const exit = new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
      child.once("exit", (code, signal) => resolve([code, signal])),
    );
    await waitFor(() => child.pid === 424_244);
    expect(child.kill("SIGTERM")).toBe(true);
    expect(child.killed).toBe(true);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBe("SIGTERM");
    await expect(exit).resolves.toEqual([null, "SIGTERM"]);
    await waitFor(() => sawClose);
    await closeBroker(broker);
  });

  it("AbortSignal 触发 kill", async () => {
    const broker = await createFakeBroker((_request, socket) => {
      socket.write(JSON.stringify({ type: "spawned", pid: 424_245 }) + "\n");
    });
    const portFile = makePortFile(broker.port);
    const controller = new AbortController();
    const child = startOhosBrokerExecChild(
      ["-c", "sleep 30"],
      { cwd: tmpdir(), signal: controller.signal },
      portFile,
    );
    const exit = new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
      child.once("exit", (code, signal) => resolve([code, signal])),
    );
    await waitFor(() => child.pid === 424_245);
    controller.abort();
    await expect(exit).resolves.toEqual([null, "SIGTERM"]);
    await closeBroker(broker);
  });

  it("signal 已 abort：start 同步段不触发 exit/close，spawn 事件先行", async () => {
    const broker = await createFakeBroker((_request, socket) => {
      socket.write(JSON.stringify({ type: "spawned", pid: 424_248 }) + "\n");
    });
    const portFile = makePortFile(broker.port);
    const controller = new AbortController();
    controller.abort();
    const child = startOhosBrokerExecChild(
      ["-c", "sleep 30"],
      { cwd: tmpdir(), signal: controller.signal },
      portFile,
    );
    let sawExitOrClose = false;
    let sawSpawn = false;
    // spawn() 同步返回时绝不带 exit/close；spawn 事件已在微任务队列里排在前面。
    child.once("exit", () => (sawExitOrClose = true));
    child.once("close", () => (sawExitOrClose = true));
    child.once("spawn", () => (sawSpawn = true));
    expect(sawExitOrClose).toBe(false);
    expect(broker.requests).toHaveLength(0);
    const close = new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
      child.once("close", (code, signal) => resolve([code, signal])),
    );
    await expect(close).resolves.toEqual([null, "SIGTERM"]);
    expect(sawSpawn).toBe(true);
    await closeBroker(broker);
  });

  it("端口文件始终缺失：stderr 短消息 + exit 127，不悬挂", async () => {
    const missingPortFile = join(mkdtempSync(join(tmpdir(), "ohos-broker-exec-")), "missing.txt");
    roots.push(missingPortFile);
    const child = startOhosBrokerExecChild(["-c", "echo hi"], { cwd: tmpdir() }, missingPortFile);
    let stderr = "";
    child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const close = new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
      child.once("close", (code, signal) => resolve([code, signal])),
    );
    await expect(close).resolves.toEqual([127, null]);
    expect(stderr).toContain("zcode terminal broker port unavailable");
  });

  it("数字 fd 的 stdio：帧写进 fd，且不关闭不属于它的 fd", async () => {
    const outputPath = join(mkdtempSync(join(tmpdir(), "ohos-broker-exec-")), "out.txt");
    roots.push(outputPath);
    const fd = openSync(outputPath, "w");
    const broker = await createFakeBroker((_request, socket) => {
      socket.write(JSON.stringify({ type: "spawned", pid: 424_246 }) + "\n");
      socket.write(JSON.stringify({ type: "data", data: "fd-out\n" }) + "\n");
      socket.write(JSON.stringify({ type: "exit", code: 0 }) + "\n");
    });
    const portFile = makePortFile(broker.port);
    const child = startOhosBrokerExecChild(
      ["-c", "echo hi"],
      { cwd: tmpdir(), stdio: ["ignore", fd, fd] },
      portFile,
    );
    await new Promise<number | null>((resolve) => child.once("close", resolve));
    // 子进程收尾后 fd 仍归父进程所有：能继续写。
    writeSync(fd, "parent-check\n");
    const content = readFileSync(outputPath, "utf8");
    expect(content).toContain("fd-out");
    expect(content).toContain("parent-check");
    closeSync(fd);
    await closeBroker(broker);
  });

  it("spawned 帧里的 pid 0/1/负数不进 pid getter", async () => {
    const broker = await createFakeBroker((_request, socket) => {
      socket.write(JSON.stringify({ type: "spawned", pid: 1 }) + "\n");
      socket.write(JSON.stringify({ type: "exit", code: 0 }) + "\n");
    });
    const portFile = makePortFile(broker.port);
    const child = startOhosBrokerExecChild(["-c", "echo hi"], { cwd: tmpdir() }, portFile);
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    expect(child.pid).toBeUndefined();
    await closeBroker(broker);
  });

  it("broker 提前断开（无 exit 帧）：stderr 说明 + exit 127，不悬挂", async () => {
    const broker = await createFakeBroker((_request, socket) => {
      socket.write(JSON.stringify({ type: "spawned", pid: 424_247 }) + "\n");
      socket.end();
    });
    const portFile = makePortFile(broker.port);
    const child = startOhosBrokerExecChild(["-c", "echo hi"], { cwd: tmpdir() }, portFile);
    let stderr = "";
    child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const close = new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
      child.once("close", (code, signal) => resolve([code, signal])),
    );
    await expect(close).resolves.toEqual([127, null]);
    expect(stderr).toContain("closed the exec channel");
    await closeBroker(broker);
  });
});

// 拦截路由：install 后活模块对象上的 spawn 把 broker shell 标识转成进程内 child（不产生
// error 事件、不会真的去 exec 一个不存在的文件）；其余命令仍走原实现。
describe("ohosSpawnCompat routing", () => {
  it("broker shell 标识被拦截成进程内 exec child", async () => {
    const live = createRequire(import.meta.url)("node:child_process") as {
      spawn: (command: string, args?: readonly string[], options?: ExecOptionsLike) => ChildProcess;
    };
    const originalSpawn = live.spawn;
    installOhosSpawnCompat();
    try {
      expect(live.spawn).not.toBe(originalSpawn);
      // 端口文件（共享常量路径）不存在：拦截应给出 127 退出，而不是 ENOENT 的 error 事件。
      const child = live.spawn(OHOS_BROKER_EXEC_SHELL_ID, ["-c", "echo hi"], { cwd: tmpdir() });
      expect(child.spawnfile).toBe(OHOS_BROKER_EXEC_SHELL_ID);
      expect(child.spawnargs).toEqual(["-c", "echo hi"]);
      let sawError = false;
      child.once("error", () => (sawError = true));
      const close = new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
        child.once("close", (code, signal) => resolve([code, signal])),
      );
      await expect(close).resolves.toEqual([127, null]);
      expect(sawError).toBe(false);
    } finally {
      uninstallOhosSpawnCompatForTest();
    }
    expect(live.spawn).toBe(originalSpawn);
  });
});
