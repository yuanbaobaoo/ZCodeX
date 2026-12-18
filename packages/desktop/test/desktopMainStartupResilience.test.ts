// spec：specs/ohos-port/impl/impl-03-运行时与终端.md §4 —— 启动期健壮性
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const testDir = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = resolve(testDir, "../../..");
const desktopSrcDir = join(repoRoot, "packages/desktop/src");
const mainDir = join(desktopSrcDir, "main");
const earlyBootstrapFile = join(mainDir, "desktopEarlyOhosEnvBootstrap.ts");
const loggerFile = join(mainDir, "logger.ts");

// getAppConfigDir 的返回值由用例控制；日志目录建不出来时 main 不能崩（模块级 mkdir 也不能抛）。
const state = vi.hoisted(() => ({ appConfigDir: { value: "" } }));

vi.mock("@zcode/services/node", () => ({
  getAppConfigDir: () => state.appConfigDir.value,
  maybeThrowInjectedFsFault: () => undefined,
}));

const tempDirs: string[] = [];

/** 日志目录的父路径是普通文件时，mkdir 永远失败（ENOTDIR，与用户权限无关）。 */
function createUncreatableConfigDir(): string {
  const root = mkdtempSync(join(tmpdir(), "zcode-logger-logdir-"));
  tempDirs.push(root);
  const blocker = join(root, "app-config");
  writeFileSync(blocker, "not a directory");
  return blocker;
}

/** 去掉注释后取 import 语句里的模块说明符（只认行首 import，避开字符串里的 "import"）。 */
function listImportSpecifiers(source: string): string[] {
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  return [...withoutComments.matchAll(/^[ \t]*import\s+(?:[^"';]*?\sfrom\s+)?"([^"]+)"/gm)].map(
    (match) => match[1],
  );
}

function resolveSourceFile(fromFile: string, specifier: string): string | null {
  let base: string;
  if (specifier.startsWith(".")) {
    base = resolve(dirname(fromFile), specifier.replace(/\.js$/, ""));
  } else if (specifier.startsWith("@desktop/")) {
    base = resolve(desktopSrcDir, specifier.slice("@desktop/".length).replace(/\.js$/, ""));
  } else {
    return null;
  }
  for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, "index.ts")]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** 早引导在 desktop 侧的传递依赖（含 @desktop 别名）。 */
function collectDesktopDependencyClosure(entry: string): string[] {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop();
    if (!file || seen.has(file)) continue;
    seen.add(file);
    for (const specifier of listImportSpecifiers(readFileSync(file, "utf8"))) {
      const resolved = resolveSourceFile(file, specifier);
      if (resolved) queue.push(resolved);
    }
  }
  return [...seen];
}

function listSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listSourceFiles(full));
    } else if (entry.isFile() && statSync(full).isFile()) {
      files.push(full);
    }
  }
  return files;
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("main 入口的启动顺序约束", () => {
  it("OHOS 早引导是 main 入口的第一个 import", () => {
    const source = readFileSync(join(mainDir, "index.ts"), "utf8");

    expect(listImportSpecifiers(source)[0]).toBe("./desktopEarlyOhosEnvBootstrap.js");
  });

  it("早引导的依赖图不引入 desktop logger", () => {
    const closure = collectDesktopDependencyClosure(earlyBootstrapFile);

    expect(closure).not.toContain(loggerFile);
  });

  it("早引导不再依赖数据合并 / 会话钉 / 资产库条目迁移", () => {
    const specifiers = listImportSpecifiers(readFileSync(earlyBootstrapFile, "utf8"));
    for (const forbidden of [
      "@zcode/services/ohos-sandbox-merge",
      "@zcode/services/ohos-session-pin",
      "./desktopOhosSandboxMerge.js",
      "./ohos/ohosAssetKeyring.js",
    ]) {
      expect(specifiers).not.toContain(forbidden);
    }
    // 数据根恒落应用沙箱：早引导只依赖数据根 env 补丁这一条路径。
    expect(specifiers).toContain("@zcode/services/ohos-dev-data-root");
  });

  it("shared / services 不 import @desktop（否则会间接拉进 desktop logger）", () => {
    const offenders: string[] = [];
    for (const pkg of ["shared", "services"]) {
      for (const file of listSourceFiles(join(repoRoot, "packages", pkg, "src"))) {
        const specifiers = listImportSpecifiers(readFileSync(file, "utf8"));
        if (specifiers.some((specifier) => specifier.startsWith("@desktop/"))) {
          offenders.push(file);
        }
      }
    }

    expect(offenders).toEqual([]);
  });
});

describe("main logger 的日志目录容错", () => {
  it("import 该模块不抛：日志目录建不出来时不崩主进程", async () => {
    state.appConfigDir.value = createUncreatableConfigDir();

    await expect(import("../src/main/logger.js")).resolves.toBeDefined();
  });

  it("后续写日志不抛，且只丢文件日志（console 输出保留）", async () => {
    state.appConfigDir.value = createUncreatableConfigDir();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { logger, webRemoteControlRelayLogger } = await import("../src/main/logger.js");

      expect(() => logger.info("logger fault tolerance probe")).not.toThrow();
      expect(() => logger.error("logger fault tolerance probe")).not.toThrow();
      expect(() => webRemoteControlRelayLogger.info("relay probe")).not.toThrow();
      expect(warn).toHaveBeenCalled();
      expect(log).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  it("目录可写时照旧落盘（正常场景行为不变）", async () => {
    const root = mkdtempSync(join(tmpdir(), "zcode-logger-logdir-"));
    tempDirs.push(root);
    state.appConfigDir.value = join(root, "app-config");

    const { logger } = await import("../src/main/logger.js");
    logger.info("logger writable probe");

    const logDir = join(state.appConfigDir.value, "logs");
    expect(existsSync(logDir)).toBe(true);
    expect(readdirSync(logDir).some((name) => name.endsWith(".log"))).toBe(true);
  });
});
