import { accessSync, constants, existsSync } from "node:fs";
import { delimiter, dirname, join, normalize, resolve as resolvePath, sep } from "node:path";
import { getRuntimeToolRuntime, type RuntimeToolId } from "@zcode/shared";

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveExistingPath(candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }

    if (existsSync(candidate) && isExecutableFile(candidate)) {
      return candidate;
    }
  }

  return null;
}

function resolveCommandOnPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const pathEnv = env.PATH;
  if (!pathEnv) {
    return null;
  }

  const windowsPathExt =
    process.platform === "win32"
      ? (env.PATHEXT?.split(";").filter(Boolean) ?? [".EXE", ".CMD", ".BAT", ".COM"])
      : [""];
  const extensions = process.platform === "win32" && !command.includes(".") ? windowsPathExt : [""];

  for (const pathEntry of pathEnv.split(delimiter)) {
    if (!pathEntry) {
      continue;
    }

    for (const extension of extensions) {
      const candidate = join(pathEntry, `${command}${extension}`);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

function resolvePlatformScopedBundledToolRoots(moduleDir?: string): Array<string | null> {
  const platformKey = `${process.platform}-${process.arch}`;
  return [
    resolvePath(process.cwd(), "bundled-tools", platformKey),
    resolvePath(process.cwd(), "packages", "desktop", "bundled-tools", platformKey),
    resolvePath(process.cwd(), "..", "desktop", "bundled-tools", platformKey),
    moduleDir
      ? resolvePath(moduleDir, "..", "..", "..", "desktop", "bundled-tools", platformKey)
      : null,
    moduleDir ? resolvePath(moduleDir, "..", "..", "desktop", "bundled-tools", platformKey) : null,
  ];
}

export function prependPathEntries(
  currentPath: string | undefined,
  entries: readonly string[],
): string {
  const normalizedCurrent = currentPath?.split(delimiter).filter(Boolean) ?? [];
  return joinUniquePathEntries([...entries, ...normalizedCurrent]);
}

export function appendPathEntries(
  currentPath: string | undefined,
  entries: readonly string[],
): string {
  const normalizedCurrent = currentPath?.split(delimiter).filter(Boolean) ?? [];
  return joinUniquePathEntries([...normalizedCurrent, ...entries]);
}

function joinUniquePathEntries(entries: readonly string[]): string {
  const nextEntries: string[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    if (!entry || seen.has(entry)) {
      continue;
    }
    seen.add(entry);
    nextEntries.push(entry);
  }

  return nextEntries.join(delimiter);
}

/**
 * 应用自有目录的根：随包桥目录（`<数据根>/bridge/bin`，承载 `hdc` / `hdc-direct` /
 * `devecocli` 启动器）与预装工具 binDir（`<数据根>/preinstalled-tools/<发布身份>/bin`）
 * 都落在应用自己的数据根下。这些目录必须排在任何用户目录之前——用户目录里的同名命令
 * （如用户自装的 `devecocli`）不得遮蔽随包启动器（impl-03 §23）。
 */
export function resolveAppOwnedPathRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const roots = new Set<string>();
  const addRoot = (value: string | undefined): void => {
    const trimmed = value?.trim();
    if (trimmed) {
      roots.add(normalize(trimmed));
    }
  };

  // OHOS：数据根恒落应用沙箱（`<sandboxBase>/.zcode`），桥目录与预装工具 binDir 都在它下面。
  const dataBaseDir = env.ZCODE_DATA_BASE_DIR?.trim();
  if (dataBaseDir) {
    addRoot(join(dataBaseDir, ".zcode"));
  }
  addRoot(env.ZCODE_HOME);
  addRoot(env.ZCODE_DATA_ROOT_DIR);
  const home = env.HOME?.trim();
  if (home) {
    addRoot(join(home, ".zcode"));
  }

  return [...roots];
}

function isUnderRoot(entry: string, root: string): boolean {
  const normalizedEntry = normalize(entry);
  const normalizedRoot = normalize(root);
  if (normalizedEntry === normalizedRoot) {
    return true;
  }
  return normalizedEntry.startsWith(
    normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`,
  );
}

export interface PathEntryPartition {
  /** 应用自有目录：排在用户目录之前。 */
  appOwned: string[];
  /** 其余目录（系统目录、用户目录），保持原序。 */
  rest: string[];
}

/** 把 PATH 拆成「应用自有目录」与「其余目录」，各自保持原序。 */
export function partitionPathEntriesByOwner(
  pathValue: string | undefined,
  appOwnedRoots: readonly string[],
): PathEntryPartition {
  const appOwned: string[] = [];
  const rest: string[] = [];

  for (const entry of pathValue?.split(delimiter).filter(Boolean) ?? []) {
    if (appOwnedRoots.some((root) => isUnderRoot(entry, root))) {
      appOwned.push(entry);
    } else {
      rest.push(entry);
    }
  }

  return { appOwned, rest };
}

/** 按分组顺序拼 PATH：整体去重，先出现的条目占位（保序）。 */
export function composePathEntryGroups(groups: readonly (readonly string[])[]): string {
  const entries: string[] = [];
  for (const group of groups) {
    for (const entry of group) {
      entries.push(entry);
    }
  }
  return joinUniquePathEntries(entries);
}

export function findRuntimeToolBinary(
  toolId: RuntimeToolId,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const runtime = getRuntimeToolRuntime(toolId);
  const entrySegments = runtime.resolveEntrySegments(process.platform);
  const envPath = env[runtime.binaryEnvVar]?.trim();
  if (envPath && existsSync(envPath) && isExecutableFile(envPath)) {
    return envPath;
  }

  const binaryName = entrySegments[entrySegments.length - 1];
  if (!binaryName) {
    return null;
  }

  // PATH 优先：PATH 里已有可执行副本就用它，随包产物只在 PATH 里没有该命令时兜底。
  // 这样 ZCODE_*_BINARY 指向的二进制与 Agent Bash 里实际执行的命令是同一个。
  const onPath = resolveCommandOnPath(binaryName.replace(/\.exe$/i, ""), env);
  if (onPath) {
    return onPath;
  }

  const resourcesPath =
    typeof (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath === "string"
      ? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
      : null;
  const runtimeRoot = env.ZCODE_SERVER_RUNTIME_ROOT?.trim();
  const moduleDir: string | undefined = import.meta.dirname;
  const candidate = resolveExistingPath([
    runtimeRoot
      ? resolvePath(runtimeRoot, "tools", runtime.bundledResourceDir, ...entrySegments)
      : null,
    resourcesPath
      ? resolvePath(resourcesPath, "tools", runtime.bundledResourceDir, ...entrySegments)
      : null,
    ...resolvePlatformScopedBundledToolRoots(moduleDir).map((root) =>
      root ? resolvePath(root, runtime.bundledResourceDir, ...entrySegments) : null,
    ),
  ]);

  return candidate;
}

export function buildRuntimeToolEnvPatch(
  toolIds: readonly RuntimeToolId[],
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const envPatch: Record<string, string> = {};
  const pathEntries: string[] = [];
  // 应用自有目录（随包桥目录、预装工具 binDir）必须排在任何用户目录之前：工具目录注入只把
  // 用户目录往后压，不得让用户目录越过它们（impl-03 §23）。
  const appOwnedRoots = resolveAppOwnedPathRoots(baseEnv);
  const { appOwned, rest } = partitionPathEntriesByOwner(baseEnv.PATH, appOwnedRoots);
  // 解析用的 PATH 与最终 PATH 同源：应用自有目录在前，用户目录里的同名命令不遮蔽随包启动器。
  const resolutionEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    PATH: composePathEntryGroups([appOwned, rest]),
  };

  for (const toolId of toolIds) {
    const runtime = getRuntimeToolRuntime(toolId);
    const binaryPath = findRuntimeToolBinary(toolId, resolutionEnv);
    if (!binaryPath) {
      continue;
    }

    envPatch[runtime.binaryEnvVar] = binaryPath;
    pathEntries.push(dirname(binaryPath));
  }

  if (pathEntries.length > 0) {
    // 最终 PATH 按「应用自有目录 → 工具目录 → 其余目录」排序，工具目录仍排在用户目录之前，
    // 所以 PATH 里解析到的就是 env var 指向的那个二进制，命令与变量指向一致。
    envPatch.PATH = composePathEntryGroups([appOwned, pathEntries, rest]);
  }

  return envPatch;
}
