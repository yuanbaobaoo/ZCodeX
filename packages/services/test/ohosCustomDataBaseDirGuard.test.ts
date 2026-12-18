// spec：specs/ohos-port/impl/impl-03 §4、impl-08 —— OHOS 运行期自定义数据目录设置不生效。
// 数据根恒为应用沙箱：dataBaseDir 无论指向沙箱内还是沙箱外都被忽略，命中即告警。
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  guardOhosDataBaseDir,
  OHOS_SANDBOX_FILES,
  OHOS_DEV_DATA_ROOT_NAME,
} from "../src/ohos/ohosDevDataRoot.js";

/** OHOS 运行期的最小 env：数据根 patch 已应用，HOME 已是沙箱 base。 */
function ohosEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ZCODE_OHOS_RUNTIME: "1",
    HOME: OHOS_SANDBOX_FILES,
    ZCODE_DATA_BASE_DIR: OHOS_SANDBOX_FILES,
    ...extra,
  };
}

describe("OHOS 自定义数据目录守卫", () => {
  it("沙箱外的数据目录被忽略并打出告警", () => {
    const warnings: string[] = [];
    const result = guardOhosDataBaseDir("/storage/Users/currentUser/custom-zcode", {
      env: ohosEnv(),
      warn: (message) => warnings.push(message),
    });

    expect(result.ohosRuntime).toBe(true);
    expect(result.ignored).toBe(true);
    expect(result.dataRoot).toBe(join(OHOS_SANDBOX_FILES, ".zcode"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("[ohos-data-root]");
    expect(warnings[0]).toContain("/storage/Users/currentUser/custom-zcode");
  });

  it("沙箱内的数据目录同样被忽略并打出告警", () => {
    const warnings: string[] = [];
    const insideSandbox = join(OHOS_SANDBOX_FILES, "custom-zcode");
    const result = guardOhosDataBaseDir(insideSandbox, {
      env: ohosEnv(),
      warn: (message) => warnings.push(message),
    });

    expect(result.ignored).toBe(true);
    expect(result.dataRoot).toBe(join(OHOS_SANDBOX_FILES, ".zcode"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("[ohos-data-root]");
    expect(warnings[0]).toContain(insideSandbox);
  });

  it("开发包数据根不受影响", () => {
    const devRoot = join(OHOS_SANDBOX_FILES, OHOS_DEV_DATA_ROOT_NAME);
    const warnings: string[] = [];
    const env = ohosEnv({ ZCODE_DATA_ROOT_DIR: devRoot });
    const result = guardOhosDataBaseDir("/storage/Users/currentUser/custom-zcode", {
      env,
      warn: (message) => warnings.push(message),
    });

    expect(result.ignored).toBe(true);
    expect(result.dataRoot).toBe(devRoot);
    expect(env.ZCODE_DATA_ROOT_DIR).toBe(devRoot);
    expect(env.HOME).toBe(OHOS_SANDBOX_FILES);
  });

  it("空值不告警也不忽略", () => {
    const warnings: string[] = [];
    const result = guardOhosDataBaseDir("   ", {
      env: ohosEnv(),
      warn: (message) => warnings.push(message),
    });

    expect(result.ignored).toBe(false);
    expect(warnings).toHaveLength(0);
  });

  it("非 OHOS 运行期保持原行为：照旧应用该值且不告警", () => {
    const warnings: string[] = [];
    const result = guardOhosDataBaseDir("/home/tester/custom-zcode", {
      env: { HOME: "/home/tester" },
      warn: (message) => warnings.push(message),
    });

    expect(result.ohosRuntime).toBe(false);
    expect(result.ignored).toBe(false);
    expect(warnings).toHaveLength(0);
  });

  it("推导来源与沙箱 base 相同时照常生效且不告警", () => {
    const warnings: string[] = [];
    const result = guardOhosDataBaseDir(OHOS_SANDBOX_FILES, {
      env: ohosEnv(),
      source: "derived",
      warn: (message) => warnings.push(message),
    });

    expect(result.ignored).toBe(false);
    expect(warnings).toHaveLength(0);
  });

  it("推导来源指向沙箱外时忽略并告警", () => {
    const warnings: string[] = [];
    const result = guardOhosDataBaseDir("/tmp/other-base", {
      env: ohosEnv(),
      source: "derived",
      warn: (message) => warnings.push(message),
    });

    expect(result.ignored).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("[ohos-data-root]");
  });
});
