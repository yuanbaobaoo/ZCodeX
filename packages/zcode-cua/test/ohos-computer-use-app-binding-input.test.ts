import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOhosComputerUseRuntime } from "../ohos-computer-use.js";

const FAKE_TOKEN = "fake-token";
const CONTEXT = {
  sessionId: "test",
  runtimeScope: "main",
  workspaceKey: "test",
} as const;

interface RecordedCommand {
  id: string;
  type: string;
  args: Record<string, unknown>;
}

// 模拟 ArkTS 侧：轮询 cmd-*，校验 token，执行 handler 并写 ack。
function createFakeArkTS(dir: string, handler: (command: RecordedCommand) => unknown) {
  const commands: RecordedCommand[] = [];
  const timer = setInterval(() => {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith("cmd-") || !name.endsWith(".json")) continue;
      const path = join(dir, name);
      const command = JSON.parse(readFileSync(path, "utf8")) as RecordedCommand & { token: string };
      if (command.token !== FAKE_TOKEN) {
        rmSync(path, { force: true });
        continue;
      }
      commands.push(command);
      let payload: Record<string, unknown>;
      try {
        payload = { id: command.id, ok: true, data: (handler(command) ?? {}) as object };
      } catch (error) {
        payload = {
          id: command.id,
          ok: false,
          error: {
            message: error instanceof Error ? error.message : String(error),
            code: (error as { code?: string }).code,
          },
        };
      }
      writeFileSync(join(dir, `ack-${command.id}.json`), JSON.stringify(payload), "utf8");
      rmSync(path, { force: true });
    }
  }, 10);
  return {
    commands,
    stop: () => clearInterval(timer),
  };
}

function setupBridgeDir(): string {
  const dir = join(tmpdir(), `zcode-cua-binding-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "token.json"), JSON.stringify({ token: FAKE_TOKEN }), "utf8");
  return dir;
}

const dirs: string[] = [];
const bridges: Array<{ stop: () => void }> = [];

function createRuntime(dir: string, handler: (command: RecordedCommand) => unknown = () => ({})) {
  dirs.push(dir);
  const bridge = createFakeArkTS(dir, handler);
  bridges.push(bridge);
  return {
    runtime: createOhosComputerUseRuntime({ bridgeDir: dir, platform: "ohos" }),
    commands: bridge.commands,
  };
}

afterEach(() => {
  for (const bridge of bridges) bridge.stop();
  bridges.length = 0;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

async function execute(
  runtime: ReturnType<typeof createOhosComputerUseRuntime>,
  toolName: string,
  args: Record<string, unknown>,
) {
  return await runtime.execute({ toolName, arguments: args, context: CONTEXT });
}

function parseText(result: { content: unknown }): Record<string, unknown> {
  const blocks = result.content as Array<{ text: string }>;
  return JSON.parse(blocks[0].text) as Record<string, unknown>;
}

// ArkTS 侧的 paste 回执（落地判定 + 兜底计划）。
function pasteExecReport(report: Record<string, unknown>) {
  return (command: RecordedCommand) => {
    if (command.type === "exec") {
      return { done: true, opResults: [{ op: "paste", ...report }] };
    }
    return { launched: true };
  };
}

describe("app 绑定与拉起结论（impl-06 §7.1）", () => {
  it("非注册表的 bundle id 直接放行并按包名拉起", async () => {
    const { runtime, commands } = createRuntime(setupBridgeDir(), () => ({ launched: true }));
    const result = await execute(runtime, "get_app_state", {
      app_ref: { bundle_id: "com.vendor.newapp" },
    });
    expect(result.isError).toBeFalsy();
    const launch = commands.find((command) => command.type === "launch");
    expect(launch?.args.bundleName).toBe("com.vendor.newapp");
    // 注册表之外的目标不带 ability。
    expect(launch?.args.ability).toBeUndefined();
  });

  it("形似包名的显示名同样能绑定", async () => {
    const { runtime, commands } = createRuntime(setupBridgeDir(), () => ({ launched: true }));
    const result = await execute(runtime, "get_app_state", {
      app_ref: { name: "com.vendor.newapp" },
    });
    expect(result.isError).toBeFalsy();
    expect(commands.find((command) => command.type === "launch")?.args.bundleName).toBe(
      "com.vendor.newapp",
    );
  });

  it("注册表里的 ability 特例仍然生效", async () => {
    const { runtime, commands } = createRuntime(setupBridgeDir(), () => ({ launched: true }));
    const result = await execute(runtime, "get_app_state", {
      app_ref: { bundle_id: "com.huawei.hmos.settings" },
    });
    expect(result.isError).toBeFalsy();
    expect(commands.find((command) => command.type === "launch")?.args.ability).toBe(
      "com.huawei.hmos.settings.MainAbility",
    );
  });

  it("既不是别名也不是包名的名字报 invalid_request 并指引查包名", async () => {
    const { runtime } = createRuntime(setupBridgeDir(), () => ({ launched: true }));
    const result = await execute(runtime, "get_app_state", { app_ref: { name: "微信" } });
    expect(result.isError).toBe(true);
    const payload = parseText(result);
    expect(payload.code).toBe("invalid_request");
    expect(String(payload.message)).toContain("bm dump -a");
  });

  it("startAbility 的 16000001 / 16000019 映射为 app_not_found", async () => {
    for (const errorCode of [16000001, 16000019]) {
      const { runtime } = createRuntime(setupBridgeDir(), () => ({
        bundleName: "com.vendor.missing",
        launched: false,
        errorCode,
        reason: "the bundle exposes no launchable entry to this caller",
      }));
      const result = await execute(runtime, "get_app_state", {
        app_ref: { bundle_id: "com.vendor.missing" },
      });
      expect(result.isError).toBe(true);
      const payload = parseText(result);
      expect(payload.code).toBe("app_not_found");
      expect(payload.action_sent).toBe(false);
      // 平台原始码不进模型上下文。
      expect(String(payload.message)).not.toContain(String(errorCode));
    }
  });

  it("其它拉起拒绝码映射为 launch_failed", async () => {
    const { runtime } = createRuntime(setupBridgeDir(), () => ({
      bundleName: "com.vendor.busy",
      launched: false,
      errorCode: 16000078,
      reason: "multi-instance is not supported",
    }));
    const result = await execute(runtime, "get_app_state", {
      app_ref: { bundle_id: "com.vendor.busy" },
    });
    expect(result.isError).toBe(true);
    expect(parseText(result).code).toBe("launch_failed");
  });

  it("list_apps 的 note 给出查包名的命令", async () => {
    const { runtime } = createRuntime(setupBridgeDir(), () => ({
      apps: [],
      enumeration: "unsupported",
    }));
    const result = await execute(runtime, "list_apps", {});
    expect(result.isError).toBeFalsy();
    expect(String(parseText(result).note)).toContain("bm dump -a");
  });
});

describe("文本投递兜底链（impl-06 §7.2）", () => {
  it("落地判定为 not_detected 时用原始键通道补发一次", async () => {
    const { runtime, commands } = createRuntime(
      setupBridgeDir(),
      pasteExecReport({
        delivered: true,
        channel: "paste_key",
        clipboardVerified: true,
        landing: "not_detected",
        fallback: { channel: "key_event", text: "ab" },
      }),
    );
    const result = await execute(runtime, "type", { text: "ab" });
    expect(result.isError).toBeFalsy();
    const payload = parseText(result);
    expect(payload.action_sent).toBe(true);
    expect(payload.method).toBe("key_event");
    const execs = commands.filter((command) => command.type === "exec");
    // 一次粘贴 + 一次键事件兜底：文本只写一遍。
    expect(execs).toHaveLength(2);
    expect(execs[0]?.args.ops).toEqual([{ op: "paste", text: "ab" }]);
    expect(execs[1]?.args.ops).toEqual([
      { op: "key_down", key: "a" },
      { op: "key_up", key: "a" },
      { op: "key_down", key: "b" },
      { op: "key_up", key: "b" },
    ]);
  });

  it("落地判定为 detected 时不再补发，不重复写入", async () => {
    const { runtime, commands } = createRuntime(
      setupBridgeDir(),
      pasteExecReport({
        delivered: true,
        channel: "paste_key",
        clipboardVerified: true,
        landing: "detected",
      }),
    );
    const result = await execute(runtime, "type", { text: "ab" });
    expect(result.isError).toBeFalsy();
    const payload = parseText(result);
    expect(payload.method).toBe("paste");
    expect(payload.landed).toBe("detected");
    expect(commands.filter((command) => command.type === "exec")).toHaveLength(1);
  });

  it("ArkTS 没回落地判定时按已送达处理，不补发", async () => {
    const { runtime, commands } = createRuntime(setupBridgeDir(), () => ({ done: true }));
    const result = await execute(runtime, "type", { text: "ab" });
    expect(result.isError).toBeFalsy();
    const payload = parseText(result);
    expect(payload.landed).toBe("unverified");
    expect(commands.filter((command) => command.type === "exec")).toHaveLength(1);
  });

  it("剪贴板核对失败（delivered=false）同样走兜底", async () => {
    const { runtime, commands } = createRuntime(
      setupBridgeDir(),
      pasteExecReport({
        delivered: false,
        channel: "none",
        clipboardVerified: false,
        landing: "not_detected",
        fallback: { channel: "key_event", text: "ab" },
      }),
    );
    const result = await execute(runtime, "paste", { text: "ab" });
    expect(result.isError).toBeFalsy();
    const payload = parseText(result);
    expect(payload.method).toBe("key_event");
    expect(commands.filter((command) => command.type === "exec")).toHaveLength(2);
  });

  it("非 ASCII 文本没有可执行的键通道兜底，如实上报失败", async () => {
    const { runtime, commands } = createRuntime(
      setupBridgeDir(),
      pasteExecReport({
        delivered: true,
        channel: "paste_key",
        clipboardVerified: true,
        landing: "not_detected",
      }),
    );
    const result = await execute(runtime, "type", { text: "你好" });
    expect(result.isError).toBe(true);
    const payload = parseText(result);
    expect(payload.code).toBe("input_not_delivered");
    expect(payload.action_sent).toBe(false);
    // 没有兜底动作：只发过一次粘贴。
    expect(commands.filter((command) => command.type === "exec")).toHaveLength(1);
  });

  it("strategy=event 仍直接走原始键通道，不经剪贴板", async () => {
    const { runtime, commands } = createRuntime(setupBridgeDir(), () => ({ done: true }));
    const result = await execute(runtime, "type", { text: "A", strategy: "event" });
    expect(result.isError).toBeFalsy();
    const execs = commands.filter((command) => command.type === "exec");
    expect(execs).toHaveLength(1);
    expect(execs[0]?.args.ops).toEqual([
      { op: "key_down", key: "shift_left" },
      { op: "key_down", key: "a" },
      { op: "key_up", key: "a" },
      { op: "key_up", key: "shift_left" },
    ]);
  });
});
