import { describe, expect, it } from "vitest";
import { applyOhosFileAccessEnv } from "../src/exec/ohos-file-access-env.js";

// spec：specs/ohos-port/impl/impl-04 —— agent 侧每次工具子进程 spawn 现读全盘授权桥文件。
//
// 断点：会话级 env 快照会把「会话创建时桥文件还没落盘」冻结成整场未授权；桥文件是 ArkTS
// 写的授权投影，会在应用运行期间变化，所以取值点放在 spawn 现场。

const STATE_FILE_KEY = "ZCODE_OHOS_FULL_DISK_ACCESS_STATE_FILE";
const FULL_DISK_KEY = "ZCODE_OHOS_FULL_DISK_ACCESS";
const USER_FILE_KEY = "ZCODE_OHOS_USER_FILE_ACCESS";

describe("applyOhosFileAccessEnv", () => {
  it("非 OHOS 平台不改 env", () => {
    const env: NodeJS.ProcessEnv = {
      [FULL_DISK_KEY]: "0",
      [STATE_FILE_KEY]: "/haps/full-disk-access.json",
    };

    applyOhosFileAccessEnv(env, { platform: "darwin", readFile: () => '{"granted":true}' });

    expect(env[FULL_DISK_KEY]).toBe("0");
  });

  it("OHOS：桥文件读到已授权时覆盖会话级快照", () => {
    const env: NodeJS.ProcessEnv = {
      [FULL_DISK_KEY]: "0",
      [STATE_FILE_KEY]: "/haps/full-disk-access.json",
    };

    applyOhosFileAccessEnv(env, {
      platform: "ohos",
      readFile: () => '{"granted":true,"updatedAt":1}',
    });

    expect(env[FULL_DISK_KEY]).toBe("1");
  });

  it("OHOS：桥文件读到未授权时写成 0", () => {
    const env: NodeJS.ProcessEnv = {
      [FULL_DISK_KEY]: "1",
      [STATE_FILE_KEY]: "/haps/full-disk-access.json",
    };

    applyOhosFileAccessEnv(env, {
      platform: "ohos",
      readFile: () => '{"granted":false,"updatedAt":1}',
    });

    expect(env[FULL_DISK_KEY]).toBe("0");
  });

  it("OHOS：桥文件缺失或损坏时保留继承来的值（未知不等于未授权）", () => {
    const env: NodeJS.ProcessEnv = {
      [FULL_DISK_KEY]: "1",
      [STATE_FILE_KEY]: "/haps/full-disk-access.json",
    };

    applyOhosFileAccessEnv(env, {
      platform: "ohos",
      readFile: () => {
        throw new Error("ENOENT");
      },
    });
    expect(env[FULL_DISK_KEY]).toBe("1");

    applyOhosFileAccessEnv(env, { platform: "ohos", readFile: () => "{not json" });
    expect(env[FULL_DISK_KEY]).toBe("1");

    applyOhosFileAccessEnv(env, { platform: "ohos", readFile: () => '{"granted":"yes"}' });
    expect(env[FULL_DISK_KEY]).toBe("1");
  });

  it("OHOS：没有桥文件路径时不动 env", () => {
    const env: NodeJS.ProcessEnv = { [FULL_DISK_KEY]: "0" };

    applyOhosFileAccessEnv(env, { platform: "ohos", readFile: () => '{"granted":true}' });

    expect(env[FULL_DISK_KEY]).toBe("0");
  });

  it("用户目录读写位不被改写", () => {
    const env: NodeJS.ProcessEnv = {
      [FULL_DISK_KEY]: "0",
      [STATE_FILE_KEY]: "/haps/full-disk-access.json",
      [USER_FILE_KEY]: "1",
    };

    applyOhosFileAccessEnv(env, { platform: "ohos", readFile: () => '{"granted":true}' });

    expect(env[USER_FILE_KEY]).toBe("1");
  });
});
