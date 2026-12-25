// spec：specs/ohos-port/impl/impl-08 §5 —— 应用数据落点恒在应用沙箱内，开发包与正式包各自一份。
//
// 护栏分两层：
// 1) 全仓扫描：应用自有产物的路径只经受管数据根 getZCodeDataRootDir() 派生。新增落点若从
//    base dir 直拼（如 join(getDataBaseDir(), ".zcode", ...)），本用例直接失败——不靠逐点白名单，
//    新增子进程入口或新增数据落点都会落到同一条规则上。
// 2) 运行时枚举：把可解析的落点在 OHOS env 下逐个求值，断言都在应用沙箱内；开发包 env 下
//    同一批落点都落在 .zcode-dev 下；真实 home 不是落点。
//
// 边界：工作区级 .zcode（<workspacePath>/.zcode/agents、hooks）是用户项目目录内的配置，
// 不是应用数据根，不在本用例的落点集合里。
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  getAppConfigDir,
  getConversationWorkspaceDir,
  getProviderWorkspaceConfigDir,
  getTasksIndexDatabasePath,
  getZCodeDataRootDir,
  setDataBaseDir,
} from "../src/paths.js";
import { resolveModelIODirs } from "../src/zcode-agent/modelTrajectoryFileTail.js";
import { OHOS_SANDBOX_FILES } from "../src/ohos/ohosDevDataRoot.js";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");

/** 应用沙箱文件根（impl-03 §4）；正式包与开发包的数据根都在它下面。 */
const SANDBOX_BASE = resolve(OHOS_SANDBOX_FILES);
const OFFICIAL_ROOT = resolve(SANDBOX_BASE, ".zcode");
const DEV_ROOT = resolve(SANDBOX_BASE, ".zcode-dev");
/** 真实 home 只作只读输入源，不是落点。 */
const REAL_HOME = resolve("/storage/Users/currentUser");

interface LandingPoint {
  label: string;
  path: string;
}

/** 可解析的应用数据落点：每项都对应一处真实读写路径。 */
function collectLandingPoints(): LandingPoint[] {
  return [
    { label: "数据根", path: getZCodeDataRootDir() },
    { label: "应用配置目录", path: getAppConfigDir() },
    { label: "任务索引库", path: getTasksIndexDatabasePath() },
    { label: "共享会话工作区", path: getConversationWorkspaceDir() },
    { label: "provider 配置目录", path: getProviderWorkspaceConfigDir() },
    ...resolveModelIODirs().map((path, index) => ({ label: `模型 IO 目录 #${index}`, path })),
  ];
}

function isInside(parent: string, child: string): boolean {
  const from = resolve(parent);
  const to = resolve(child);
  return to === from || to.startsWith(from + sep);
}

const ENV_KEYS = [
  "HOME",
  "ZCODE_DATA_BASE_DIR",
  "ZCODE_DATA_ROOT_DIR",
  "ZCODE_OHOS_REAL_HOME",
] as const;

function withOhosEnv(env: Record<string, string | undefined>, run: () => void): void {
  const saved = new Map<string, string | undefined>(ENV_KEYS.map((key) => [key, process.env[key]]));
  try {
    for (const key of ENV_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined) process.env[key] = value;
    }
    setDataBaseDir(null);
    run();
  } finally {
    setDataBaseDir(null);
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** 正式包 env：HOME 与 base dir 都是应用沙箱，数据根由 base dir 派生。 */
function officialEnv(): Record<string, string | undefined> {
  return {
    HOME: SANDBOX_BASE,
    ZCODE_DATA_BASE_DIR: SANDBOX_BASE,
    ZCODE_OHOS_REAL_HOME: REAL_HOME,
  };
}

/** 开发包 env：数据根由 dev 身份标记决定（impl-08 §3），落在同沙箱下的 .zcode-dev。 */
function devEnv(): Record<string, string | undefined> {
  return { ...officialEnv(), ZCODE_DATA_ROOT_DIR: DEV_ROOT };
}

const SKIPPED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "out",
  "build",
  "coverage",
  "test",
  "tests",
  "__tests__",
  "e2e",
  "__mocks__",
  "fixtures",
]);
const SOURCE_FILE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;
const TEST_FILE = /\.(?:test|spec|stories)\.[cm]?[jt]sx?$|\.d\.ts$/;

function collectSourceFiles(root: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue;
      collectSourceFiles(full, acc);
    } else if (entry.isFile() && SOURCE_FILE.test(entry.name) && !TEST_FILE.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

/** 数据根取值口：唯一允许从 base dir 派生的位置。 */
const DATA_ROOT_SEAM_FILE = "packages/services/src/paths.ts";

/** base dir 不得直接作路径根（join/resolve 实参、模板串内插）。 */
const DATA_BASE_DIR_AS_PATH_ROOT = [
  /\bjoin\(\s*getDataBaseDir\(\)\s*,/g,
  /\bresolve\(\s*getDataBaseDir\(\)\s*,/g,
  /\$\{\s*getDataBaseDir\(\)\s*\}/g,
];

/** 受管数据根派生的落点：首段不得是绝对路径，也不得带 .. 逃出数据根。 */
const MANAGED_ROOT_PATH = [
  /\bjoin\(\s*getZCodeDataRootDir\(\)\s*,\s*([^)]*)\)/g,
  /\bresolve\(\s*getZCodeDataRootDir\(\)\s*,\s*([^)]*)\)/g,
];

function seamRanges(text: string): Array<[number, number]> {
  const marker = "export function getZCodeDataRootDir()";
  const start = text.indexOf(marker);
  if (start < 0) return [];
  const end = text.indexOf("\n}", start);
  return [[start, end < 0 ? text.length : end]];
}

function firstSegmentStaysInsideRoot(argument: string): boolean {
  const literal = /^["'`]([^"'`]*)["'`]/.exec(argument.trim());
  if (!literal) return true;
  const value = literal[1];
  if (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value)) return false;
  return !value.split(/[\\/]/).includes("..");
}

describe("OHOS 应用数据落点不变量（impl-08）", () => {
  it("全仓扫描：应用数据落点只经受管数据根派生，不从 base dir 直拼", () => {
    const files = [
      ...collectSourceFiles(join(repoRoot, "packages")),
      ...collectSourceFiles(join(repoRoot, "apps")),
    ];
    const bypasses: string[] = [];
    const escapes: string[] = [];
    let seamCount = 0;
    let managedRootHits = 0;

    for (const file of files) {
      const text = readFileSync(file, "utf8");
      const rel = relative(repoRoot, file);
      const ranges = rel === DATA_ROOT_SEAM_FILE ? seamRanges(text) : [];
      if (rel === DATA_ROOT_SEAM_FILE) {
        seamCount += (text.match(/export function getZCodeDataRootDir\(\)/g) ?? []).length;
      }
      for (const pattern of DATA_BASE_DIR_AS_PATH_ROOT) {
        pattern.lastIndex = 0;
        let match = pattern.exec(text);
        while (match !== null) {
          const inSeam = ranges.some(([from, to]) => match.index >= from && match.index <= to);
          if (!inSeam) {
            const line = text.slice(0, match.index).split("\n").length;
            bypasses.push(`${rel}:${line} ${match[0].trim()}`);
          }
          match = pattern.exec(text);
        }
      }
      for (const pattern of MANAGED_ROOT_PATH) {
        pattern.lastIndex = 0;
        let match = pattern.exec(text);
        while (match !== null) {
          managedRootHits += 1;
          if (!firstSegmentStaysInsideRoot(match[1])) {
            const line = text.slice(0, match.index).split("\n").length;
            escapes.push(`${rel}:${line} ${match[0].trim()}`);
          }
          match = pattern.exec(text);
        }
      }
    }

    // 取值口必须存在且唯一：改名或复制会让上面的豁免失效。
    expect(seamCount).toBe(1);
    // 规则本身要真的扫到东西，否则是空转通过。
    expect(managedRootHits).toBeGreaterThan(0);
    expect(bypasses).toEqual([]);
    expect(escapes).toEqual([]);
  });

  it("正式包：应用自有落点都在应用沙箱的数据根下，真实 home 不是落点", () => {
    withOhosEnv(officialEnv(), () => {
      const points = collectLandingPoints();
      expect(points.length).toBeGreaterThan(0);
      expect(getZCodeDataRootDir()).toBe(OFFICIAL_ROOT);
      for (const point of points) {
        expect(isInside(OFFICIAL_ROOT, point.path), point.label).toBe(true);
        expect(isInside(SANDBOX_BASE, point.path), point.label).toBe(true);
        expect(isInside(REAL_HOME, point.path), point.label).toBe(false);
      }
    });
  });

  it("开发包：同一批落点都落在 .zcode-dev 下，与正式包数据根不重叠", () => {
    withOhosEnv(devEnv(), () => {
      const points = collectLandingPoints();
      expect(getZCodeDataRootDir()).toBe(DEV_ROOT);
      for (const point of points) {
        expect(isInside(DEV_ROOT, point.path), point.label).toBe(true);
        expect(isInside(OFFICIAL_ROOT, point.path), point.label).toBe(false);
        expect(isInside(SANDBOX_BASE, point.path), point.label).toBe(true);
      }
    });
  });
});
