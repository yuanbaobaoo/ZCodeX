// spec：specs/ohos-port/impl/impl-03 §4 —— OHOS 运行期数据根恒为应用沙箱，
// 自定义数据目录设置（dataBaseDir）在三个调用点都必须被忽略。
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDataBaseDir, setDataBaseDir } from "@zcode/services/node";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");

function readSource(relativePath: string): string {
  return readFileSync(join(repoRoot, relativePath), "utf8");
}

const tempDirs: string[] = [];

afterEach(async () => {
  setDataBaseDir(null);
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("OHOS 自定义数据目录设置的调用点", () => {
  it("三个调用点都经适配层守卫后才应用 dataBaseDir", () => {
    const bootstrap = readSource("packages/desktop/src/main/desktopDataBaseDirBootstrap.ts");
    expect(bootstrap).toContain('guardOhosDataBaseDir(dataBaseDir, { source: "setting" })');
    expect(bootstrap.indexOf("guardOhosDataBaseDir(")).toBeLessThan(
      bootstrap.indexOf("setDataBaseDir("),
    );

    const main = readSource("packages/desktop/src/main/index.ts");
    expect(main).toContain(
      'guardOhosDataBaseDir(bootstrapSettings.dataBaseDir, { source: "setting" })',
    );
    expect(main.indexOf("guardOhosDataBaseDir(")).toBeLessThan(main.indexOf("setDataBaseDir("));

    const preinstalled = readSource("packages/desktop/src/preinstalled-tools/process.ts");
    expect(preinstalled).toContain('guardOhosDataBaseDir(baseDir, { source: "derived" })');
    expect(preinstalled.indexOf("guardOhosDataBaseDir(")).toBeLessThan(
      preinstalled.indexOf("setDataBaseDir("),
    );
  });

  it("早引导在 OHOS 运行期不应用自定义数据目录并打出告警", async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), "zcode-ohos-dbdir-"));
    tempDirs.push(dataRoot);
    await mkdir(join(dataRoot, "v2"), { recursive: true });
    await writeFile(
      join(dataRoot, "v2", "setting.json"),
      JSON.stringify({ dataBaseDir: "/storage/Users/currentUser/custom-zcode" }),
      "utf8",
    );

    const envKeys = ["ZCODE_OHOS_RUNTIME", "ZCODE_DATA_BASE_DIR", "ZCODE_DATA_ROOT_DIR"];
    const saved = new Map(envKeys.map((key) => [key, process.env[key]]));
    process.env.ZCODE_OHOS_RUNTIME = "1";
    process.env.ZCODE_DATA_BASE_DIR = dataRoot;
    process.env.ZCODE_DATA_ROOT_DIR = dataRoot;

    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map((arg) => String(arg)).join(" "));
    });

    try {
      const { applyEarlyDataBaseDirBootstrap } =
        await import("../src/main/desktopDataBaseDirBootstrap.js");
      const applied = applyEarlyDataBaseDirBootstrap();

      // 设置值仍被读出（供其它用途），但没有落到数据根解析上。
      expect(applied).toBe("/storage/Users/currentUser/custom-zcode");
      expect(getDataBaseDir()).toBe(dataRoot);
      expect(errors.some((line) => line.includes("[ohos-data-root]"))).toBe(true);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
