// spec：specs/ohos-port/impl/impl-03 §4、impl-04 —— 每个子进程入口自应用沙箱数据根补丁。
// appspawn 拉起的子进程不继承 main 的 env，入口不自己打补丁就会用真实 home 兜底建出第二个数据根。
//
// 维度分工：本文件覆盖「入口」——哪些子进程入口自应用补丁；「落点」维度（哪些路径落在数据根下）
// 由 packages/services/test/ohosSandboxDataRootInvariant.test.ts 全仓扫描覆盖。
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");

function readSource(relativePath: string): string {
  return readFileSync(join(repoRoot, relativePath), "utf8");
}

/** 直接自应用补丁的子进程入口。 */
const DIRECT_ENTRIES = [
  "packages/desktop/src/scheduler/index.ts",
  "packages/desktop/src/extension-host/index.ts",
  "packages/desktop/src/preinstalled-tools/process.ts",
];

/** 经各自宿主引导间接自应用补丁的入口。 */
const HOSTED_ENTRIES = [
  { file: "packages/desktop/src/host/index.ts", marker: "bootstrapOhosHostUserShellEnv();" },
  { file: "packages/desktop/src/main/index.ts", marker: "desktopEarlyOhosEnvBootstrap.js" },
];

describe("OHOS 子进程入口的沙箱数据根补丁", () => {
  it("每个直接入口都在自己的模块体里自应用补丁", () => {
    for (const file of DIRECT_ENTRIES) {
      expect(readSource(file), file).toContain("ensureOhosSandboxDataRootEnv();");
    }
  });

  it("宿主引导与直接入口收敛到同一个 ensure 入口", () => {
    for (const entry of HOSTED_ENTRIES) {
      expect(readSource(entry.file), entry.file).toContain(entry.marker);
    }
    expect(readSource("packages/services/src/ohos/ohosUserShellEnv.ts")).toContain(
      "ensureOhosSandboxDataRootEnv();",
    );
    expect(readSource("packages/desktop/src/main/desktopEarlyOhosEnvBootstrap.ts")).toContain(
      "ensureOhosSandboxDataRootEnv();",
    );
  });

  it("scheduler 入口在构造 tasks-index 仓库之前就自应用补丁", () => {
    const source = readSource("packages/desktop/src/scheduler/index.ts");
    const patchAt = source.indexOf("ensureOhosSandboxDataRootEnv();");
    const repoAt = source.indexOf("new AutomationRepo()");
    expect(patchAt).toBeGreaterThan(-1);
    expect(repoAt).toBeGreaterThan(-1);
    expect(patchAt).toBeLessThan(repoAt);
  });

  it("scheduler 入口自应用补丁后数据根落沙箱（子进程 HOME 是真实 home）", async () => {
    const { ensureOhosSandboxDataRootEnv, OHOS_SANDBOX_FILES } =
      await import("@zcode/services/ohos-dev-data-root");
    // appspawn 拉起的子进程拿到的就是真实 home 作为 HOME，且没有任何数据根 env。
    const env: NodeJS.ProcessEnv = {
      ZCODE_OHOS_RUNTIME: "1",
      HOME: "/storage/Users/currentUser",
    };
    const status = ensureOhosSandboxDataRootEnv({ env });
    expect(status.applied).toBe(true);
    expect(status.insideSandbox).toBe(true);
    expect(status.dataRoot).toBe(join(OHOS_SANDBOX_FILES, ".zcode"));
    expect(env.HOME).toBe(OHOS_SANDBOX_FILES);
    expect(env.ZCODE_DATA_BASE_DIR).toBe(OHOS_SANDBOX_FILES);
    expect(env.ZCODE_HOME).toBe(join(OHOS_SANDBOX_FILES, ".zcode"));
  });
});
