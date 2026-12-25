// spec：specs/ohos-port/impl/impl-03 §4、impl-04 —— 读不到真实 home 时的降级行为
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { isPackaged: false, getPath: (name: string) => `/mock/${name}` },
}));

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const uiSrcDir = join(repoRoot, "packages/ui/src");
const sharedPlatformFile = join(repoRoot, "packages/shared/src/platform.ts");
const desktopMainDir = join(repoRoot, "packages/desktop/src/main");

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const ENV_KEYS = [
  "HOME",
  "ZCODE_DATA_BASE_DIR",
  "ZCODE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "ZCODE_OHOS_REAL_HOME",
  "ZCODE_OHOS_RUNTIME",
  "ZCODE_OHOS_FULL_DISK_ACCESS",
  "ZCODE_OHOS_USER_FILE_ACCESS",
  "ZCODE_OHOS_HDC_BRIDGE",
  "ZCODE_HDC_TARGET",
  "TMPDIR",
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

describe("读不到真实 home 的降级行为", () => {
  it("数据根恒落应用沙箱：HOME、数据根、ZCODE_HOME 与 TMPDIR 都在沙箱 base 下", async () => {
    const { OHOS_SANDBOX_FILES, applyOhosDataRootEnvPatch, resolveOhosDataRootEnvPatch } =
      await import("@zcode/services/ohos-dev-data-root");

    const patch = resolveOhosDataRootEnvPatch("/storage/Users/currentUser");
    expect(patch.HOME).toBe(OHOS_SANDBOX_FILES);
    expect(patch.ZCODE_DATA_BASE_DIR).toBe(OHOS_SANDBOX_FILES);
    expect(patch.ZCODE_HOME).toBe(join(OHOS_SANDBOX_FILES, ".zcode"));
    expect(patch.XDG_CONFIG_HOME).toBe(join(OHOS_SANDBOX_FILES, ".config"));
    expect(patch.XDG_CACHE_HOME).toBe(join(OHOS_SANDBOX_FILES, ".cache"));
    expect(patch.TMPDIR).toBe(join(OHOS_SANDBOX_FILES, ".zcode", "tmp"));
    // 真实 home 只是只读输入源标识。
    expect(patch.ZCODE_OHOS_REAL_HOME).toBe("/storage/Users/currentUser");

    const env: NodeJS.ProcessEnv = {};
    applyOhosDataRootEnvPatch(patch, env);
    expect(env.HOME).toBe(OHOS_SANDBOX_FILES);
    expect(env.ZCODE_DATA_BASE_DIR).toBe(OHOS_SANDBOX_FILES);
  });

  it("早引导在真实 home 读不到时不抛，数据根恒落沙箱", async () => {
    const saved = saveEnv();
    const missingHome = join(makeTempDir("zcodex-home-"), "not-readable");
    try {
      for (const key of ENV_KEYS) delete process.env[key];
      process.env.ZCODE_OHOS_RUNTIME = "1";
      process.env.ZCODE_OHOS_REAL_HOME = missingHome;
      process.env.ZCODE_HDC_TARGET = "127.0.0.1:1";
      vi.resetModules();

      await expect(import("../src/main/desktopEarlyOhosEnvBootstrap.js")).resolves.toBeDefined();

      const { OHOS_SANDBOX_FILES } = await import("@zcode/services/ohos-dev-data-root");
      expect(process.env.HOME).toBe(OHOS_SANDBOX_FILES);
      expect(process.env.ZCODE_DATA_BASE_DIR).toBe(OHOS_SANDBOX_FILES);
      expect(process.env.ZCODE_HOME).toBe(join(OHOS_SANDBOX_FILES, ".zcode"));
      // 真实 home 只作只读输入源标识。
      expect(process.env.ZCODE_OHOS_REAL_HOME).toBe(missingHome);
      // 用户目录读写快照：真实 home 读不到时为 "0"，与全盘增强开关无关。
      expect(process.env.ZCODE_OHOS_USER_FILE_ACCESS).toBe("0");
    } finally {
      restoreEnv(saved);
      vi.resetModules();
    }
  });

  it("无快照时保持引导 PATH，不重放 rc", async () => {
    const { applyOhosUserShellEnvToProcessEnv } = await import("@zcode/services/ohos");
    const sandboxBase = makeTempDir("zcodex-snapshot-");
    const saved = saveEnv();
    try {
      // 关掉随包桥：桥目录不会被创建，PATH 前置不会发生。
      process.env.ZCODE_OHOS_HDC_BRIDGE = "0";
      process.env.PATH = "/data/app/bin:/data/service/hnp/bin";
      delete process.env.ZCODE_OHOS_REAL_HOME;

      applyOhosUserShellEnvToProcessEnv(() => {}, sandboxBase);

      expect(process.env.PATH).toBe("/data/app/bin:/data/service/hnp/bin");
    } finally {
      restoreEnv(saved);
    }
  });

  it("不再有重启提示模态：组件、挂载点与状态字段都没有", async () => {
    expect(existsSync(join(uiSrcDir, "OhosFullDiskAccessRestartPrompt.tsx"))).toBe(false);
    expect(readFileSync(join(uiSrcDir, "App.tsx"), "utf8")).not.toContain(
      "OhosFullDiskAccessRestartPrompt",
    );

    const platformSource = readFileSync(sharedPlatformFile, "utf8");
    expect(platformSource).not.toContain("restartRequired");
    expect(platformSource).not.toContain("OhosFullDiskAccessRestartReason");
    expect(platformSource).not.toContain("OhosFullDiskAccessMigration");

    const mainSource = readFileSync(join(desktopMainDir, "desktopOhosFullDiskAccess.ts"), "utf8");
    expect(mainSource).not.toContain("setOhosFullDiskAccessRestartState");
    expect(mainSource).not.toContain("fullDiskAccessMainBaseline");

    const { buildOhosFullDiskAccessStatus } =
      await import("../src/main/desktopOhosFullDiskAccess.js");
    // 全盘增强与用户目录实际可读是两个互不等的授权位（impl-04）。
    expect(buildOhosFullDiskAccessStatus(true, true)).toEqual({
      supported: true,
      granted: true,
      realHomeReadable: true,
    });
    expect(buildOhosFullDiskAccessStatus(false, false)).toEqual({
      supported: true,
      granted: false,
      realHomeReadable: false,
    });
    expect(buildOhosFullDiskAccessStatus(false, true)).toEqual({
      supported: true,
      granted: false,
      realHomeReadable: true,
    });
  });

  it("授权状态变化只推授权位，不带任何重启或迁移语义", async () => {
    const dir = makeTempDir("zcodex-fda-");
    const statePath = join(dir, "full-disk-access.json");
    writeFileSync(statePath, JSON.stringify({ granted: true, updatedAt: 1 }), "utf8");
    const seen: boolean[] = [];

    const { watchOhosFullDiskAccessGrantedFile } =
      await import("../src/main/desktopOhosFullDiskAccess.js");
    const dispose = watchOhosFullDiskAccessGrantedFile({
      statePath,
      onChange: (granted) => seen.push(granted),
      logger: { warn: () => {} },
    });
    try {
      expect(seen).toEqual([true]);
    } finally {
      dispose();
    }
  });
});
