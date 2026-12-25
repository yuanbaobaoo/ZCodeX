// spec：specs/ohos-port/impl/impl-03 §6 —— 登录 shell 快照采集成功后回灌 main 的 process.env
//
// 断点：引导期快照还没落盘，main 的 PATH 只有桥目录前缀，用户目录与 DEVECO_CLI_CLT_PATH
// 都不在 env 里；采集成功后必须把同一份快照再应用一次，否则终端 broker 永久不可用。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { isPackaged: false, getPath: (name: string) => `/mock/${name}` },
}));

const calls = vi.hoisted(() => ({ apply: 0, refresh: 0, sequence: [] as string[] }));

vi.mock("@zcode/services/ohos", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@zcode/services/ohos")>();
  return {
    ...actual,
    applyOhosUserShellEnvToProcessEnv: () => {
      calls.apply += 1;
      calls.sequence.push("apply");
      return { appliedVars: [], pathTouched: false };
    },
  };
});

vi.mock("@zcode/services/ohos-login-snapshot", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@zcode/services/ohos-login-snapshot")>();
  return {
    ...actual,
    refreshOhosLoginShellSnapshot: async () => {
      calls.refresh += 1;
      calls.sequence.push("refresh");
      return true;
    },
  };
});

const ENV_KEYS = [
  "HOME",
  "ZCODE_OHOS_RUNTIME",
  "ZCODE_OHOS_REAL_HOME",
  "ZCODE_OHOS_FULL_DISK_ACCESS",
  "ZCODE_OHOS_USER_FILE_ACCESS",
  "PATH",
] as const;

function saveEnv(): Map<string, string | undefined> {
  return new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(saved: Map<string, string | undefined>): void {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

afterEach(() => {
  vi.resetModules();
});

describe("登录 shell 快照回灌", () => {
  it("采集成功后把快照再应用进 main 的 process.env", async () => {
    const home = mkdtempSync(join(tmpdir(), "zcodex-home-"));
    const saved = saveEnv();
    try {
      process.env.ZCODE_OHOS_RUNTIME = "1";
      process.env.ZCODE_OHOS_REAL_HOME = home;
      calls.apply = 0;
      calls.refresh = 0;
      calls.sequence.length = 0;
      vi.resetModules();

      const { waitForOhosLoginShellSnapshot } =
        await import("../src/main/desktopEarlyOhosEnvBootstrap.js");
      const captured = await waitForOhosLoginShellSnapshot();

      expect(captured).toBe(true);
      expect(calls.refresh).toBe(1);
      // 引导期注入一次，采集成功后再应用一次：回灌到 main 的 process.env
      // （写入路径与引导注入同一条）。
      expect(calls.apply).toBe(2);
      expect(calls.sequence).toEqual(["apply", "refresh", "apply"]);
    } finally {
      restoreEnv(saved);
      vi.resetModules();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
