import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { buildRuntimeProcessEnvPatch } from "../src/runtime-tools/runtimeCommandEnv.js";
import {
  buildRuntimeToolEnvPatch,
  findRuntimeToolBinary,
} from "../src/runtime-tools/runtimeToolResolver.js";

const roots: string[] = [];
const originalCwd = process.cwd();

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function writeExecutable(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") {
    chmodSync(path, 0o755);
  }
  return path;
}

function bundledToolPath(root: string, toolDir: string, binaryName: string): string {
  return join(root, "bundled-tools", `${process.platform}-${process.arch}`, toolDir, binaryName);
}

/** PATH 里第一个带该命令可执行文件的目录（等价于 shell 的 `command -v`）。 */
function firstExecutableOnPath(pathValue: string | undefined, command: string): string | null {
  for (const entry of pathValue?.split(delimiter).filter(Boolean) ?? []) {
    const candidate = join(entry, command);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

interface OhosLikeLayout {
  /** 应用沙箱 base（OHOS 的数据根落点）。 */
  appBase: string;
  /** 随包桥目录：承载 hdc / hdc-direct / devecocli 启动器。 */
  bridgeBinDir: string;
  /** 预装工具 binDir。 */
  preinstalledBinDir: string;
  /** 用户自装工具目录。 */
  userBinDir: string;
  baseEnv: NodeJS.ProcessEnv;
}

/**
 * 装机态布局：应用沙箱（含桥目录、预装工具 binDir）与用户自装目录并存，
 * 用户目录里放同名命令（devecocli / rg）用来复现遮蔽问题。
 */
function makeOhosLikeLayout(options: { userDirFirst?: boolean } = {}): OhosLikeLayout {
  const appBase = makeRoot("zcode-app-sandbox-");
  const bridgeBinDir = join(appBase, ".zcode", "bridge", "bin");
  const preinstalledBinDir = join(appBase, ".zcode", "preinstalled-tools", "production", "bin");
  writeExecutable(join(bridgeBinDir, "devecocli"));
  writeExecutable(join(preinstalledBinDir, "pandoc"));

  const userHome = makeRoot("zcode-user-home-");
  const userBinDir = join(userHome, ".harmonybrew", "bin");
  writeExecutable(join(userBinDir, "devecocli"));
  writeExecutable(join(userBinDir, "rg"));

  const pathEntries = options.userDirFirst
    ? [userBinDir, bridgeBinDir, preinstalledBinDir, "/usr/bin"]
    : [bridgeBinDir, preinstalledBinDir, userBinDir, "/usr/bin"];

  return {
    appBase,
    bridgeBinDir,
    preinstalledBinDir,
    userBinDir,
    baseEnv: {
      PATH: pathEntries.join(delimiter),
      HOME: appBase,
      ZCODE_DATA_BASE_DIR: appBase,
      ZCODE_HOME: join(appBase, ".zcode"),
    },
  };
}

afterEach(() => {
  process.chdir(originalCwd);
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("findRuntimeToolBinary", () => {
  it("PATH 里的可执行副本优先于随包产物", () => {
    const pathDir = makeRoot("zcode-tool-path-");
    const pathBinary = writeExecutable(join(pathDir, "rg"));
    const bundledRoot = makeRoot("zcode-tool-bundled-");
    writeExecutable(bundledToolPath(bundledRoot, "ripgrep", "rg"));
    process.chdir(bundledRoot);

    expect(findRuntimeToolBinary("ripgrep", { PATH: pathDir })).toBe(pathBinary);
  });

  it("显式 ZCODE_RG_BINARY 优先于 PATH", () => {
    const explicit = writeExecutable(join(makeRoot("zcode-tool-explicit-"), "rg"));
    const pathDir = makeRoot("zcode-tool-path-");
    writeExecutable(join(pathDir, "rg"));

    expect(findRuntimeToolBinary("ripgrep", { PATH: pathDir, ZCODE_RG_BINARY: explicit })).toBe(
      explicit,
    );
  });

  it("PATH 里没有该命令时回落到随包产物", () => {
    const bundledRoot = makeRoot("zcode-tool-bundled-");
    const bundledBinary = writeExecutable(bundledToolPath(bundledRoot, "ripgrep", "rg"));
    process.chdir(bundledRoot);
    const emptyDir = makeRoot("zcode-tool-empty-");

    expect(realpathSync(findRuntimeToolBinary("ripgrep", { PATH: emptyDir }) ?? "")).toBe(
      realpathSync(bundledBinary),
    );
  });

  it("PATH 与随包产物都没有时返回 null", () => {
    const emptyDir = makeRoot("zcode-tool-empty-");
    process.chdir(makeRoot("zcode-tool-cwd-"));

    expect(findRuntimeToolBinary("ripgrep", { PATH: emptyDir })).toBeNull();
  });
});

describe("buildRuntimeToolEnvPatch", () => {
  it("把解析到的二进制写进环境变量，工具目录前置到 PATH", () => {
    const pathDir = makeRoot("zcode-tool-path-");
    const pathBinary = writeExecutable(join(pathDir, "rg"));

    const patch = buildRuntimeToolEnvPatch(["ripgrep"], { PATH: `${pathDir}${delimiter}/usr/bin` });

    expect(realpathSync(patch.ZCODE_RG_BINARY ?? "")).toBe(realpathSync(pathBinary));
    expect(patch.PATH?.split(delimiter)[0]).toBe(pathDir);
  });

  it("应用自有目录排在注入的工具目录之前，用户目录不越过桥目录", () => {
    const layout = makeOhosLikeLayout({ userDirFirst: true });

    const patch = buildRuntimeToolEnvPatch(["ripgrep"], layout.baseEnv);

    const entries = (patch.PATH ?? "").split(delimiter);
    expect(entries[0]).toBe(layout.bridgeBinDir);
    expect(entries.indexOf(layout.bridgeBinDir)).toBeLessThan(entries.indexOf(layout.userBinDir));
    expect(entries.indexOf(layout.preinstalledBinDir)).toBeLessThan(
      entries.indexOf(layout.userBinDir),
    );
  });

  it("应用自有目录里的工具副本优先：ZCODE_RG_BINARY 与 command -v 一致", () => {
    const layout = makeOhosLikeLayout({ userDirFirst: true });
    writeExecutable(join(layout.bridgeBinDir, "rg"));

    const patch = buildRuntimeToolEnvPatch(["ripgrep"], layout.baseEnv);

    const bridgeRg = join(layout.bridgeBinDir, "rg");
    expect(realpathSync(patch.ZCODE_RG_BINARY ?? "")).toBe(realpathSync(bridgeRg));
    expect(realpathSync(firstExecutableOnPath(patch.PATH, "rg") ?? "")).toBe(
      realpathSync(bridgeRg),
    );
  });
});

describe("buildRuntimeProcessEnvPatch", () => {
  it("用户目录不得越过随包桥目录与预装工具 binDir", () => {
    const layout = makeOhosLikeLayout({ userDirFirst: true });

    const patch = buildRuntimeProcessEnvPatch(layout.baseEnv, null, { platform: process.platform });

    const entries = (patch.PATH ?? "").split(delimiter);
    expect(entries.indexOf(layout.bridgeBinDir)).toBeGreaterThanOrEqual(0);
    expect(entries.indexOf(layout.bridgeBinDir)).toBeLessThan(entries.indexOf(layout.userBinDir));
    expect(entries.indexOf(layout.preinstalledBinDir)).toBeLessThan(
      entries.indexOf(layout.userBinDir),
    );
    // 应用自有目录排在最前：桥目录、预装工具 binDir。
    expect(entries.slice(0, 2)).toEqual([layout.bridgeBinDir, layout.preinstalledBinDir]);
    // 设备通道：裸 devecocli 必须命中随包启动器，而不是用户自装的那份。
    expect(firstExecutableOnPath(patch.PATH, "devecocli")).toBe(
      join(layout.bridgeBinDir, "devecocli"),
    );
  });

  it("command -v rg 与 ZCODE_RG_BINARY 指向同一个二进制", () => {
    const layout = makeOhosLikeLayout({ userDirFirst: true });
    const basePath = layout.baseEnv.PATH ?? "";

    const patch = buildRuntimeProcessEnvPatch(
      layout.baseEnv,
      { PATH: basePath },
      {
        platform: process.platform,
      },
    );

    // command -v rg 命中的二进制与 ZCODE_RG_BINARY 必须是同一个。
    const rgBinary = patch.ZCODE_RG_BINARY;
    expect(rgBinary).toBeTruthy();
    expect(realpathSync(firstExecutableOnPath(patch.PATH, "rg") ?? "")).toBe(
      realpathSync(rgBinary ?? ""),
    );
    const entries = (patch.PATH ?? "").split(delimiter);
    expect(entries.indexOf(layout.bridgeBinDir)).toBeLessThan(entries.indexOf(layout.userBinDir));
  });

  it("ZCODE_RG_BINARY 与 PATH 里解析到的 rg 指向同一个二进制", () => {
    const pathDir = makeRoot("zcode-tool-path-");
    const pathBinary = writeExecutable(join(pathDir, "rg"));
    const basePath = `${pathDir}${delimiter}/usr/bin`;

    const patch = buildRuntimeProcessEnvPatch(
      { PATH: basePath },
      { PATH: basePath },
      { platform: process.platform },
    );

    expect(realpathSync(patch.ZCODE_RG_BINARY ?? "")).toBe(realpathSync(pathBinary));
    const firstEntry = patch.PATH?.split(delimiter)[0];
    expect(firstEntry).toBe(pathDir);
    expect(realpathSync(join(firstEntry ?? "", "rg"))).toBe(realpathSync(pathBinary));
  });
});
