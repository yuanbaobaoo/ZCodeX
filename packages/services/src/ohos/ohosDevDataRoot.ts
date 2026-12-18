// 开发包数据根（impl-08）：dev 身份由 HAP 内标记决定，读不到即正式包，行为不变。
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { isOhosRuntime } from "@zcode/shared";

/** 应用沙箱文件根：数据根、设置库与任务索引库的落点（impl-03 §4）。 */
export const OHOS_SANDBOX_FILES = "/data/storage/el2/base/files";

/** 用户目录的父目录：真实 home 在它下面，只作只读输入源，不是落点。 */
const OHOS_USER_STORAGE_ROOT = "/storage/Users";

/** 数据根 env 补丁：HOME / 数据根 / XDG / TMPDIR 恒落应用沙箱。 */
export interface OhosDataRootEnvPatch {
  HOME: string;
  ZCODE_DATA_BASE_DIR: string;
  ZCODE_HOME: string;
  XDG_CONFIG_HOME: string;
  XDG_CACHE_HOME: string;
  TMPDIR: string;
  ZCODE_OHOS_REAL_HOME?: string;
}

/**
 * 纯函数：数据根恒为应用沙箱 base（impl-03 §4）。
 *
 * 应用自身产物（桥目录、凭据、会话、日志、快照、临时目录）一律落沙箱：卸载即随沙箱清空。
 * 真实 home 只作只读输入源——ZCODE_OHOS_REAL_HOME 标出它的位置；有全盘权限时才读得到
 * ~/.ssh/config 与登录 shell 环境，读不到不改变数据根。
 */
export function resolveOhosDataRootEnvPatch(realHome: string | undefined): OhosDataRootEnvPatch {
  const base = OHOS_SANDBOX_FILES;
  const patch: OhosDataRootEnvPatch = {
    HOME: base,
    ZCODE_DATA_BASE_DIR: base,
    ZCODE_HOME: join(base, ".zcode"),
    XDG_CONFIG_HOME: join(base, ".config"),
    XDG_CACHE_HOME: join(base, ".cache"),
    TMPDIR: join(base, ".zcode", "tmp"),
  };
  if (realHome) {
    patch.ZCODE_OHOS_REAL_HOME = realHome;
  }
  return patch;
}

/**
 * 把补丁写进 env：HOME 强制覆盖，数据根与 XDG 沿用「显式值优先」。
 * TMPDIR 不在其中：它只对 host（agent）与终端生效，main 保持原值（impl-03 §7）。
 */
export function applyOhosDataRootEnvPatch(
  patch: OhosDataRootEnvPatch,
  env: NodeJS.ProcessEnv = process.env,
): void {
  env.HOME = patch.HOME;
  env.ZCODE_DATA_BASE_DIR ??= patch.ZCODE_DATA_BASE_DIR;
  env.ZCODE_HOME ??= patch.ZCODE_HOME;
  env.XDG_CONFIG_HOME ??= patch.XDG_CONFIG_HOME;
  env.XDG_CACHE_HOME ??= patch.XDG_CACHE_HOME;
  if (patch.ZCODE_OHOS_REAL_HOME) {
    env.ZCODE_OHOS_REAL_HOME = patch.ZCODE_OHOS_REAL_HOME;
  }
}

/**
 * 真实用户 home：优先 currentUser，其次首个非隐藏用户目录。可用 ZCODE_OHOS_REAL_HOME 覆盖。
 *
 * 它只标出「只读输入源」的位置，不是数据根落点（impl-03 §4）。
 *
 * platform 用默认参数注入：运行期判定不得直接读宿主平台标识，否则宿主换了二进制就整层
 * 失效（impl-11 平台身份守卫）；这里保持可测、可注入。
 */
export function resolveOhosRealHome(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform | string = process.platform,
): string | undefined {
  const override = env.ZCODE_OHOS_REAL_HOME?.trim();
  if (override) return override;
  try {
    const entries = readdirSync(OHOS_USER_STORAGE_ROOT).filter((name) => !name.startsWith("."));
    const current = entries.find((name) => name === "currentUser");
    if (current) return join(OHOS_USER_STORAGE_ROOT, current);
    if (entries[0]) return join(OHOS_USER_STORAGE_ROOT, entries[0]);
  } catch {
    // 应用沙箱内 /storage/Users 不可读是常态，走标准路径回退
  }
  return isOhosRuntime(platform, env) ? join(OHOS_USER_STORAGE_ROOT, "currentUser") : undefined;
}

/** 数据根是否落在应用沙箱文件根下。 */
export function isOhosSandboxDataRootPath(candidate: string): boolean {
  const normalized = resolve(candidate);
  const base = resolve(OHOS_SANDBOX_FILES);
  return normalized === base || normalized.startsWith(base + sep);
}

/**
 * 运行期数据根（env 视角）：与 `services/paths.ts` 的 `getZCodeDataRootDir()` 同语义
 * （`ZCODE_DATA_ROOT_DIR` > `ZCODE_DATA_BASE_DIR` > `HOME` 下的 `.zcode`）。
 * 纯读取，供子进程入口在写盘前自检落点。
 */
export function resolveOhosEffectiveDataRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.ZCODE_DATA_ROOT_DIR?.trim();
  if (override && isAbsolute(override)) return override;
  const base = env.ZCODE_DATA_BASE_DIR?.trim() || env.HOME?.trim() || homedir();
  return join(base, ".zcode");
}

export interface OhosSandboxDataRootOptions {
  /** 目标 env；默认 `process.env`。 */
  env?: NodeJS.ProcessEnv;
  /** 告警通道；默认 `console.error`（早引导不得引入 desktop logger）。 */
  warn?: (message: string) => void;
}

export interface OhosSandboxDataRootCheck {
  /** 运行期解析出的数据根。 */
  dataRoot: string;
  /** 数据根是否落在应用沙箱文件根下。 */
  insideSandbox: boolean;
}

export interface OhosSandboxDataRootStatus {
  /** 是否处于 OHOS 运行期并执行了补丁。 */
  applied: boolean;
  /** 运行期解析出的数据根；非 OHOS 运行期为 null。 */
  dataRoot: string | null;
  /** 数据根是否落在应用沙箱文件根下。 */
  insideSandbox: boolean;
  /** 开发包数据根；正式包为 null。 */
  devRoot: string | null;
}

/**
 * 数据根落点自检：不在应用沙箱下就用 `console.error` 打出明确告警。
 *
 * 不静默、不抛异常——落点异常只告警，不打断启动（impl-03 §4）。
 */
export function assertOhosSandboxDataRoot(
  env: NodeJS.ProcessEnv = process.env,
  options: OhosSandboxDataRootOptions = {},
): OhosSandboxDataRootCheck {
  const dataRoot = resolveOhosEffectiveDataRoot(env);
  const insideSandbox = isOhosSandboxDataRootPath(dataRoot);
  if (!insideSandbox) {
    (options.warn ?? defaultOhosWarn)(
      `[ohos-data-root] 数据根不在应用沙箱下：dataRoot=${dataRoot} sandbox=${OHOS_SANDBOX_FILES} ` +
        "（子进程入口必须自应用沙箱数据根补丁；真实 home 不得作数据根落点）",
    );
  }
  return { dataRoot, insideSandbox };
}

/** 告警通道默认实现：早引导不得引入 desktop logger，只能走控制台。 */
function defaultOhosWarn(message: string): void {
  // eslint-disable-next-line no-console -- 早引导不得引入 desktop logger，只能走控制台
  console.error(message);
}

/** 自定义数据目录候选值的来源语义。 */
export type OhosDataBaseDirSource = "setting" | "derived";

export interface OhosDataBaseDirGuardOptions extends OhosSandboxDataRootOptions {
  /**
   * 候选值的来源：
   * - `setting`：设置里的自定义数据目录——OHOS 运行期一律不生效（非空即告警）；
   * - `derived`：由进程自身落点推导出的 base dir——与当前沙箱 base 相同时照常生效。
   */
  source?: OhosDataBaseDirSource;
}

export interface OhosDataBaseDirGuardResult {
  /** 是否处于 OHOS 运行期。 */
  ohosRuntime: boolean;
  /** 调用方必须忽略该值（不得调用 `setDataBaseDir`）。 */
  ignored: boolean;
  /** 运行期数据根；OHOS 运行期恒为应用沙箱。 */
  dataRoot: string;
}

/**
 * 自定义数据目录守卫（impl-03 §4）：OHOS 运行期数据根恒为应用沙箱，
 * `dataBaseDir` 设置无论指向沙箱内还是沙箱外都不生效。
 *
 * 命中时用 `console.error` 打出告警（不静默、不抛异常打断启动）；非 OHOS 运行期
 * 保持原行为，调用方照旧应用该值。开发包数据根（`.zcode-dev`）不受影响：
 * 它由 `ZCODE_DATA_ROOT_DIR` 决定，与本守卫无关（impl-08）。
 *
 * platform 用默认参数注入：运行期判定只认注入值，不直接读宿主平台标识（impl-11 平台身份守卫）。
 */
export function guardOhosDataBaseDir(
  candidate: string | null | undefined,
  options: OhosDataBaseDirGuardOptions = {},
  platform: NodeJS.Platform | string = process.platform,
): OhosDataBaseDirGuardResult {
  const env = options.env ?? process.env;
  const dataRoot = resolveOhosEffectiveDataRoot(env);
  if (!isOhosRuntime(platform, env)) {
    return { ohosRuntime: false, ignored: false, dataRoot };
  }
  const trimmed = candidate?.trim() ?? "";
  if (!trimmed) {
    return { ohosRuntime: true, ignored: false, dataRoot };
  }
  const source = options.source ?? "setting";
  if (source === "derived") {
    const currentBase = env.ZCODE_DATA_BASE_DIR?.trim() || OHOS_SANDBOX_FILES;
    const sameAsCurrent = resolve(trimmed) === resolve(currentBase);
    if (sameAsCurrent && isOhosSandboxDataRootPath(join(trimmed, ".zcode"))) {
      return { ohosRuntime: true, ignored: false, dataRoot };
    }
  }
  const reason =
    source === "setting"
      ? "自定义数据目录设置在 OHOS 运行期不生效"
      : "自定义数据目录候选值不在应用沙箱下，已忽略";
  (options.warn ?? defaultOhosWarn)(
    `[ohos-data-root] ${reason}：dataBaseDir=${trimmed} dataRoot=${dataRoot} ` +
      `sandbox=${OHOS_SANDBOX_FILES}（数据根恒为应用沙箱）`,
  );
  return { ohosRuntime: true, ignored: true, dataRoot };
}

/**
 * 确保沙箱数据根（幂等）：应用沙箱补丁 + dev 身份覆盖 + 落点自检。
 *
 * 子进程入口必须各自调用：appspawn 拉起的子进程不继承 main 的 env，
 * 未自应用补丁的进程会用真实 home 兜底建出第二个数据根（impl-03 §4）。
 *
 * platform 用默认参数注入：本次调用的运行期判定与真实 home 解析必须用同一个平台值，
 * 否则注入平台时两处判定可能不一致（impl-11 平台身份守卫）。
 */
export function ensureOhosSandboxDataRootEnv(
  options: OhosSandboxDataRootOptions = {},
  platform: NodeJS.Platform | string = process.platform,
): OhosSandboxDataRootStatus {
  const env = options.env ?? process.env;
  if (!isOhosRuntime(platform, env)) {
    return { applied: false, dataRoot: null, insideSandbox: true, devRoot: null };
  }
  const realHome = resolveOhosRealHome(env, platform);
  const patch = resolveOhosDataRootEnvPatch(realHome);
  applyOhosDataRootEnvPatch(patch, env);
  // 绝对不变量：数据根恒为应用沙箱，真实 home 永不作数据根落点。
  // 补丁的「显式值优先」面向通用语义；OHOS 运行期把数据根键强制拉回沙箱。
  env.HOME = patch.HOME;
  env.ZCODE_DATA_BASE_DIR = patch.ZCODE_DATA_BASE_DIR;
  env.ZCODE_HOME = patch.ZCODE_HOME;
  env.XDG_CONFIG_HOME = patch.XDG_CONFIG_HOME;
  env.XDG_CACHE_HOME = patch.XDG_CACHE_HOME;
  const rootOverride = env.ZCODE_DATA_ROOT_DIR?.trim();
  if (rootOverride && !isOhosSandboxDataRootPath(rootOverride)) {
    delete env.ZCODE_DATA_ROOT_DIR;
  }
  // 开发包数据根（impl-08）：沙箱下的 .zcode-dev；正式包不改 env。
  const devRoot = applyOhosDevDataRootEnv(OHOS_SANDBOX_FILES, env);
  const check = assertOhosSandboxDataRoot(env, options);
  return {
    applied: true,
    dataRoot: check.dataRoot,
    insideSandbox: check.insideSandbox,
    devRoot,
  };
}

/** build-ohos --dev-identity 写进 resfile 组装副本的标记；正式包没有该文件。 */
export const OHOS_DEV_IDENTITY_MARKER =
  "/data/storage/el1/bundle/zcode/resources/resfile/resources/app/config/dev-identity.json";

export const OHOS_DEV_DATA_ROOT_NAME = ".zcode-dev";

export function hasOhosDevIdentity(markerPath: string = OHOS_DEV_IDENTITY_MARKER): boolean {
  return existsSync(markerPath);
}

/**
 * 按 dev 身份写数据根/会话库 env 并返回数据根；正式包返回 null 且不改 env。
 * main 与 host 各调一次：appspawn 隔离下 host 不继承 main env（impl-03）。
 */
export function applyOhosDevDataRootEnv(
  baseDir: string,
  env: NodeJS.ProcessEnv = process.env,
  markerPath: string = OHOS_DEV_IDENTITY_MARKER,
): string | null {
  if (!hasOhosDevIdentity(markerPath)) return null;
  const root = join(baseDir, OHOS_DEV_DATA_ROOT_NAME);
  env.ZCODE_DATA_ROOT_DIR = root;
  env.ZCODE_HOME = root;
  env.ZCODE_SESSION_DB_PATH = join(root, "cli", "db", "db.sqlite");
  return root;
}
