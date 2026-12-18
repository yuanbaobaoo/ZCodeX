import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyOhosDataRootEnvPatch,
  applyOhosDevDataRootEnv,
  assertOhosSandboxDataRoot,
  ensureOhosSandboxDataRootEnv,
  hasOhosDevIdentity,
  isOhosSandboxDataRootPath,
  OHOS_SANDBOX_FILES,
  resolveOhosDataRootEnvPatch,
  resolveOhosEffectiveDataRoot,
} from "../src/ohos/ohosDevDataRoot.js";
import { bootstrapOhosHostUserShellEnv } from "../src/ohos/ohosUserShellEnv.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeAppDir(): { appDir: string; marker: string } {
  const appDir = mkdtempSync(join(tmpdir(), "zcode-ohos-dev-identity-"));
  roots.push(appDir);
  return { appDir, marker: join(appDir, "dev-identity.json") };
}

describe("ohos dev data root", () => {
  it("无标记：不是 dev 身份，不改 env", () => {
    const { appDir } = makeAppDir();
    const marker = join(appDir, "missing.json");
    const env: NodeJS.ProcessEnv = { ZCODE_DATA_BASE_DIR: OHOS_SANDBOX_FILES };
    expect(hasOhosDevIdentity(marker)).toBe(false);
    expect(applyOhosDevDataRootEnv(OHOS_SANDBOX_FILES, env, marker)).toBeNull();
    expect(env).toEqual({ ZCODE_DATA_BASE_DIR: OHOS_SANDBOX_FILES });
  });

  it("有标记：数据根与会话库指向沙箱下的 .zcode-dev，base dir 不变", () => {
    const { appDir, marker } = makeAppDir();
    writeFileSync(marker, JSON.stringify({ identity: "dev" }), "utf-8");
    const env: NodeJS.ProcessEnv = { ZCODE_DATA_BASE_DIR: OHOS_SANDBOX_FILES };
    expect(hasOhosDevIdentity(marker)).toBe(true);
    const devRoot = join(OHOS_SANDBOX_FILES, ".zcode-dev");
    expect(applyOhosDevDataRootEnv(OHOS_SANDBOX_FILES, env, marker)).toBe(devRoot);
    expect(env.ZCODE_DATA_ROOT_DIR).toBe(devRoot);
    expect(env.ZCODE_HOME).toBe(devRoot);
    expect(env.ZCODE_SESSION_DB_PATH).toBe(join(devRoot, "cli", "db", "db.sqlite"));
    expect(env.ZCODE_DATA_BASE_DIR).toBe(OHOS_SANDBOX_FILES);
  });
});

// impl-03 §4 / impl-08 §3：数据根恒落应用沙箱，main 与 host 各自求值，取值必须同源。
describe("ohos 数据根 env 补丁", () => {
  const realHome = "/storage/Users/currentUser";

  it("数据根恒落沙箱：HOME、ZCODE_HOME、XDG、TMPDIR 都在沙箱 base 下", () => {
    const patch = resolveOhosDataRootEnvPatch(realHome);
    expect(patch.HOME).toBe(OHOS_SANDBOX_FILES);
    expect(patch.ZCODE_DATA_BASE_DIR).toBe(OHOS_SANDBOX_FILES);
    expect(patch.ZCODE_HOME).toBe(join(OHOS_SANDBOX_FILES, ".zcode"));
    expect(patch.XDG_CONFIG_HOME).toBe(join(OHOS_SANDBOX_FILES, ".config"));
    expect(patch.XDG_CACHE_HOME).toBe(join(OHOS_SANDBOX_FILES, ".cache"));
    expect(patch.TMPDIR).toBe(join(OHOS_SANDBOX_FILES, ".zcode", "tmp"));
  });

  it("真实 home 只作只读输入源标识：ZCODE_OHOS_REAL_HOME 标出它的位置", () => {
    expect(resolveOhosDataRootEnvPatch(realHome).ZCODE_OHOS_REAL_HOME).toBe(realHome);
    expect(resolveOhosDataRootEnvPatch(undefined).ZCODE_OHOS_REAL_HOME).toBeUndefined();
  });

  it("apply：HOME 覆盖，数据根与 XDG 显式值优先，TMPDIR 不在其中", () => {
    const explicit: NodeJS.ProcessEnv = {
      HOME: "/previous/home",
      ZCODE_DATA_BASE_DIR: "/previous/base",
      ZCODE_HOME: "/previous/zcode",
      XDG_CONFIG_HOME: "/previous/config",
      XDG_CACHE_HOME: "/previous/cache",
    };
    applyOhosDataRootEnvPatch(resolveOhosDataRootEnvPatch(realHome), explicit);
    expect(explicit.HOME).toBe(OHOS_SANDBOX_FILES);
    expect(explicit.ZCODE_DATA_BASE_DIR).toBe("/previous/base");
    expect(explicit.ZCODE_HOME).toBe("/previous/zcode");
    expect(explicit.XDG_CONFIG_HOME).toBe("/previous/config");
    expect(explicit.XDG_CACHE_HOME).toBe("/previous/cache");
    expect(explicit.ZCODE_OHOS_REAL_HOME).toBe(realHome);

    const fresh: NodeJS.ProcessEnv = {};
    applyOhosDataRootEnvPatch(resolveOhosDataRootEnvPatch(realHome), fresh);
    expect(fresh.HOME).toBe(OHOS_SANDBOX_FILES);
    expect(fresh.ZCODE_DATA_BASE_DIR).toBe(OHOS_SANDBOX_FILES);
    expect(fresh.ZCODE_HOME).toBe(join(OHOS_SANDBOX_FILES, ".zcode"));
    expect(fresh.XDG_CONFIG_HOME).toBe(join(OHOS_SANDBOX_FILES, ".config"));
    expect(fresh.XDG_CACHE_HOME).toBe(join(OHOS_SANDBOX_FILES, ".cache"));
    expect(fresh.TMPDIR).toBeUndefined();
  });
});

// host 引导：appspawn 拉起、不继承 main env，数据根必须自算落沙箱。
const HOST_ENV_KEYS = [
  "HOME",
  "ZCODE_DATA_BASE_DIR",
  "ZCODE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "ZCODE_OHOS_REAL_HOME",
  "ZCODE_OHOS_RUNTIME",
  "ZCODE_OHOS_CUA_RUNTIME",
  "ZCODE_HDC_TARGET",
  "TMPDIR",
] as const;

describe("ohos host 数据根", () => {
  it("真实 home 可读时：数据根仍落沙箱，真实 home 只作只读输入源标识", () => {
    const home = mkdtempSync(join(tmpdir(), "zcode-ohos-host-sandbox-"));
    roots.push(home);
    const saved = new Map<string, string | undefined>(
      HOST_ENV_KEYS.map((key) => [key, process.env[key]]),
    );
    try {
      for (const key of HOST_ENV_KEYS) delete process.env[key];
      process.env.ZCODE_OHOS_RUNTIME = "1";
      process.env.ZCODE_OHOS_REAL_HOME = home;
      // param 只在设备可用：给出现成目标，跳过设备端口探测。
      process.env.ZCODE_HDC_TARGET = "127.0.0.1:1";

      bootstrapOhosHostUserShellEnv();

      expect(process.env.HOME).toBe(OHOS_SANDBOX_FILES);
      expect(process.env.ZCODE_DATA_BASE_DIR).toBe(OHOS_SANDBOX_FILES);
      expect(process.env.ZCODE_HOME).toBe(join(OHOS_SANDBOX_FILES, ".zcode"));
      expect(process.env.ZCODE_OHOS_REAL_HOME).toBe(home);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("真实 home 建不出 .zcode/tmp 时：数据根与 HOME 仍落沙箱", () => {
    const home = mkdtempSync(join(tmpdir(), "zcode-ohos-host-blocked-"));
    roots.push(home);
    // .zcode 建成普通文件：真实 home 里放不下应用产物，等价于无全盘权限。
    writeFileSync(join(home, ".zcode"), "not-a-directory", "utf-8");
    const saved = new Map<string, string | undefined>(
      HOST_ENV_KEYS.map((key) => [key, process.env[key]]),
    );
    try {
      for (const key of HOST_ENV_KEYS) delete process.env[key];
      process.env.ZCODE_OHOS_RUNTIME = "1";
      process.env.ZCODE_OHOS_REAL_HOME = home;
      process.env.ZCODE_HDC_TARGET = "127.0.0.1:1";

      bootstrapOhosHostUserShellEnv();

      expect(process.env.HOME).toBe(OHOS_SANDBOX_FILES);
      expect(process.env.ZCODE_DATA_BASE_DIR).toBe(OHOS_SANDBOX_FILES);
      expect(process.env.ZCODE_HOME).toBe(join(OHOS_SANDBOX_FILES, ".zcode"));
      expect(process.env.ZCODE_OHOS_REAL_HOME).toBe(home);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("真实 home 不可读时：启动不抛，TMPDIR 落沙箱内的 tmp", () => {
    const home = mkdtempSync(join(tmpdir(), "zcode-ohos-host-unreadable-"));
    roots.push(home);
    const saved = new Map<string, string | undefined>(
      HOST_ENV_KEYS.map((key) => [key, process.env[key]]),
    );
    try {
      for (const key of HOST_ENV_KEYS) delete process.env[key];
      process.env.ZCODE_OHOS_RUNTIME = "1";
      process.env.ZCODE_OHOS_REAL_HOME = home;
      process.env.ZCODE_HDC_TARGET = "127.0.0.1:1";

      expect(() => bootstrapOhosHostUserShellEnv()).not.toThrow();
      expect(process.env.HOME).toBe(OHOS_SANDBOX_FILES);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

// impl-03 §4：子进程入口自应用沙箱数据根补丁（ensure）+ 落点自检（assert）。
// appspawn 拉起的子进程不继承 main 的 env，入口不自己打补丁就会用真实 home 兜底建出第二个数据根。
describe("ohos 沙箱数据根自应用与防御", () => {
  const realHome = "/storage/Users/currentUser";

  /** 子进程视角的 env：HOME 是真实 home，没有任何数据根 env。 */
  function childEnv(): NodeJS.ProcessEnv {
    return { ZCODE_OHOS_RUNTIME: "1", HOME: realHome };
  }

  it("自应用补丁后：数据根、HOME、ZCODE_HOME 都落沙箱，真实 home 只作只读输入源标识", () => {
    const env = childEnv();
    const status = ensureOhosSandboxDataRootEnv({ env });
    expect(status.applied).toBe(true);
    expect(status.insideSandbox).toBe(true);
    expect(status.dataRoot).toBe(join(OHOS_SANDBOX_FILES, ".zcode"));
    expect(env.HOME).toBe(OHOS_SANDBOX_FILES);
    expect(env.ZCODE_DATA_BASE_DIR).toBe(OHOS_SANDBOX_FILES);
    expect(env.ZCODE_HOME).toBe(join(OHOS_SANDBOX_FILES, ".zcode"));
    expect(env.ZCODE_OHOS_REAL_HOME).toBe(realHome);
  });

  it("未自应用补丁时：数据根会落到真实 home，自检打出明确告警", () => {
    const env = childEnv();
    expect(resolveOhosEffectiveDataRoot(env)).toBe(join(realHome, ".zcode"));
    expect(isOhosSandboxDataRootPath(join(realHome, ".zcode"))).toBe(false);

    const warnings: string[] = [];
    const check = assertOhosSandboxDataRoot(env, { warn: (message) => warnings.push(message) });
    expect(check.insideSandbox).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(join(realHome, ".zcode"));
    expect(warnings[0]).toContain(OHOS_SANDBOX_FILES);
    expect(warnings[0]).toContain("必须自应用沙箱数据根补丁");
    expect(warnings[0]).toContain("真实 home 不得作数据根落点");
  });

  it("落点在沙箱内时自检不告警", () => {
    const env = childEnv();
    ensureOhosSandboxDataRootEnv({ env });
    const warnings: string[] = [];
    const check = assertOhosSandboxDataRoot(env, { warn: (message) => warnings.push(message) });
    expect(check.insideSandbox).toBe(true);
    expect(warnings).toEqual([]);
  });

  it("补丁幂等：重复调用后 env 与数据根不变", () => {
    const env = childEnv();
    ensureOhosSandboxDataRootEnv({ env });
    const snapshot = { ...env };
    const second = ensureOhosSandboxDataRootEnv({ env });
    expect(env).toEqual(snapshot);
    expect(second.applied).toBe(true);
    expect(second.insideSandbox).toBe(true);
    expect(second.dataRoot).toBe(join(OHOS_SANDBOX_FILES, ".zcode"));
  });

  it("非 OHOS 运行期：补丁是空操作，env 不变", () => {
    const env: NodeJS.ProcessEnv = { HOME: "/tmp/zcode-home" };
    const status = ensureOhosSandboxDataRootEnv({ env });
    expect(status.applied).toBe(false);
    expect(status.dataRoot).toBeNull();
    expect(env).toEqual({ HOME: "/tmp/zcode-home" });
  });

  it("显式落在真实 home 的数据根被拉回沙箱", () => {
    const env: NodeJS.ProcessEnv = {
      ZCODE_OHOS_RUNTIME: "1",
      HOME: realHome,
      ZCODE_DATA_BASE_DIR: realHome,
      ZCODE_DATA_ROOT_DIR: join(realHome, ".zcode"),
    };
    const status = ensureOhosSandboxDataRootEnv({ env });
    expect(status.insideSandbox).toBe(true);
    expect(status.dataRoot).toBe(join(OHOS_SANDBOX_FILES, ".zcode"));
    expect(env.ZCODE_DATA_BASE_DIR).toBe(OHOS_SANDBOX_FILES);
    expect(env.ZCODE_DATA_ROOT_DIR).toBeUndefined();
  });
});
