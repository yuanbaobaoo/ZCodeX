import { execFileSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  isOhosHdcBridgeEnabled,
  isOhosRuntime,
  isZCodeCuaInternalFeatureEnabled,
  ZCODE_OHOS_CUA_RUNTIME_ENV_KEY,
  ZCODE_OHOS_RUNTIME_ENV_KEY,
} from "@zcode/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import {
  applyOhosLoginShellSnapshotToProcessEnv,
  readOhosTerminalShellHint,
} from "./ohosLoginShellSnapshot.js";
import { applyOhosExecShimToProcessEnv } from "./ohosExecShim.js";
import {
  ensureOhosSandboxDataRootEnv,
  OHOS_SANDBOX_FILES,
  resolveOhosRealHome,
} from "./ohosDevDataRoot.js";
import { ensureOhosSocketDir, ensureOhosTmpDir } from "./ohosTmpDir.js";
import {
  ensureOhosSignedToolchains,
  type OhosToolchainSignEnsureResult,
} from "./ohosSignedToolchain.js";

const logger = createServiceLogger("ohos-host-env");

// 登录 shell 快照 v3 是唯一来源：main 采集落盘，main/host 双入口各自合并。
// 无快照时保持引导 PATH，下次启动自愈（host 不继承 main env，impl-03）。

// 采集登录 shell 的基线 PATH：与 HiShell 的 appspawn 基线一致，另补 `/bin` 覆盖
// agent 视图（`/usr/bin` 空挂载，impl-04）。
export const OHOS_SHELL_BASE_PATH =
  "/usr/local/bin:/data/app/bin:/data/service/hnp/bin:/usr/bin:/bin:/vendor/bin";

// 真实 home 的解析在数据根适配层（只读输入源的位置，不是落点）；此路径是它的公开出口。
export { resolveOhosRealHome } from "./ohosDevDataRoot.js";

/**
 * 真实 home 的可读判据（唯一判据）：对真实 home 做 accessSync(R_OK|X_OK)。
 *
 * 它不等价于任何权限的 token：用户目录权限 READ_WRITE_USER_FILE 是 system_grant
 * （装机即授），全盘权限 ACCESS_USER_FULL_DISK 是可选增强——两者都不直接等于
 * 「真实 home 读得到」。
 *
 * 判据只决定「能不能读」，不决定数据根落点——数据根恒在应用沙箱（impl-03 §4）。
 * 读得到时可读 ~/.ssh/config、采集登录 shell 环境；读不到时主流程照常。
 */
export function isOhosRealHomeReadable(realHome: string): boolean {
  try {
    accessSync(realHome, constants.R_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 用户目录（真实 home、Documents/Download 等公共路径）读写是否真的生效。
 *
 * 判据是真实 home 实际可读，不是权限 token：用户目录权限 READ_WRITE_USER_FILE
 * 随装机授予，全盘权限 ACCESS_USER_FULL_DISK 只是可选增强（impl-04）。
 */
export function isOhosUserFileAccessEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const realHome = resolveOhosRealHome(env);
  return realHome ? isOhosRealHomeReadable(realHome) : false;
}

// 这些键由应用引导自身管理（数据根/身份/显示），不能被用户配置覆盖。
export const SHELL_EXPORT_SKIP_KEYS = new Set([
  "HOME",
  "PATH",
  "PWD",
  "OLDPWD",
  "SHELL",
  "ZCODE_HOME",
  "ZCODE_DATA_BASE_DIR",
  // 开发包数据根与会话库（impl-08）：由引导按身份决定，用户 shell 同名变量不能覆盖。
  "ZCODE_DATA_ROOT_DIR",
  "ZCODE_SESSION_DB_PATH",
  "HDC_KEY_DIR",
  "ZCODE_RUNTIME_ENV",
  "ZCODE_OHOS_REAL_HOME",
  // devecocli 的有效 HOME（真实 home 可读时是真实 home）：应用管理键，用户 rc 不能覆盖。
  "ZCODE_OHOS_DEVECOCLI_HOME",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "LD_LIBRARY_PATH",
  "TERM",
  "COLORTERM",
  "LANG",
  "LC_CTYPE",
  "LC_ALL",
  "TMPDIR",
]);

function isExecutableFileSync(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// ssh/scp wrapper 目录：应用沙箱下的 .zcode/bridge/bin（应用桥接产物，与用户自己的
// bin 隔离；ZCODE_HOME 同根）。host/agent/终端子进程与用户都可见，用户目录 ELF 可
// exec 是前提。
export function ohosSshWrapperBinDir(sandboxBase: string): string {
  return join(sandboxBase, ".zcode", "bridge", "bin");
}

function buildSshWrapperScript(sandboxBase: string, realHome: string, tool: "ssh" | "scp"): string {
  // 候选顺序：系统路径 → 运行时 PATH（排除自身）。PATH 来自登录 shell 快照，
  // 用户安装的 ssh 会自然出现在其中（impl-03）。
  const candidates = [`/usr/bin/${tool}`, `/bin/${tool}`];
  const selfBinDir = ohosSshWrapperBinDir(sandboxBase);
  // ssh config 读真实 home（只读输入源）：读不到真实 home 就不生成 wrapper。
  const configPath = join(realHome, ".ssh", "config");
  return [
    "#!/bin/sh",
    "# ZCodeX 生成（可安全删除，下次启动重建）。存在的原因：",
    "# /storage/Users 属主被虚拟化层固定为 20001006，ssh 读默认路径 config 会因",
    "# 「属主!=进程uid」直接退出（Bad owner or permissions，chmod 也救不了）；",
    "# -F 显式指向同一文件可跳过校验。HiShell 侧靠 rc alias 做同样的事，但",
    "# alias 不随 env 继承，spawn 的子进程只有 wrapper 这一条路。详见 specs/ohos-port/impl/impl-03。",
    `for s in ${candidates.join(" ")}; do`,
    `  if [ -x "$s" ]; then exec "$s" -F ${configPath} "$@"; fi`,
    "done",
    `IFS=:; for d in $PATH; do`,
    `  [ -z "$d" ] && continue`,
    `  [ "$d" = "${selfBinDir}" ] && continue`,
    `  if [ -x "$d/${tool}" ]; then exec "$d/${tool}" -F ${configPath} "$@"; fi`,
    "done",
    `echo "zcode: ${tool} not found (tried: ${candidates.join(", ")})" >&2`,
    "exit 127",
    "",
  ].join("\n");
}

/**
 * devecocli 的镜像 CLT 根：devecocli 不读 PATH，只从 `COMMAND_LINE_TOOL_PATH` 推导
 * `<root>/sdk/default/openharmony/toolchains/hdc`，并对 node / ohpm / hvigor / sdk / hdc
 * 做 realpath 包含性校验。这 5 条路径在镜像里是真实对象，其余条目链接到真实 CLT（impl-07）。
 */
export function ohosDevecocliCltMirrorDir(sandboxBase: string): string {
  return join(sandboxBase, ".zcode", "bridge", "devecocli-clt");
}

// 镜像里必须是真实目录的层：devecocli 会 realpath，链接会落回真实 CLT 的 toolchains。
const DEVECOCLI_MIRROR_REAL_DIR_SEGMENTS: readonly (readonly string[])[] = [
  ["sdk"],
  ["sdk", "default"],
  ["sdk", "default", "openharmony"],
  ["sdk", "default", "openharmony", "toolchains"],
];

const DEVECOCLI_TOOLCHAINS_SEGMENTS = ["sdk", "default", "openharmony", "toolchains"] as const;

// 这三项同样是 devecocli 的 realpath 校验对象：目录与 bin/ 必须真实，bin/ 下被校验的那个
// 文件真实物化（node 用包装脚本，ohpm/hvigor 逐字节拷贝），其余条目继续链接到真实 CLT。
const DEVECOCLI_MIRROR_ENTRIES: readonly { dir: string; checkedFile: string }[] = [
  { dir: "node", checkedFile: "node" },
  { dir: "ohpm", checkedFile: "pm-cli.js" },
  { dir: "hvigor", checkedFile: "hvigorw.js" },
];

function readEntryNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

// 用符号链接替换路径；已指向同一目标时不动（幂等重建）。
function replaceWithSymlink(linkPath: string, target: string): void {
  try {
    if (lstatSync(linkPath).isSymbolicLink() && readlinkSync(linkPath) === target) return;
    rmSync(linkPath, { recursive: true, force: true });
  } catch {
    // 不存在：直接创建
  }
  symlinkSync(target, linkPath);
}

/** 把 sourceDir 的条目镜像成 targetDir 里的链接，并删掉 targetDir 里多出来的条目。 */
function mirrorChildren(
  sourceDir: string,
  targetDir: string,
  isMirrored: (name: string) => boolean,
  keep: readonly string[] = [],
): void {
  const desired = new Set<string>();
  for (const name of readEntryNames(sourceDir)) {
    if (!isMirrored(name)) continue;
    desired.add(name);
    replaceWithSymlink(join(targetDir, name), join(sourceDir, name));
  }
  for (const name of readEntryNames(targetDir)) {
    if (desired.has(name) || keep.includes(name)) continue;
    rmSync(join(targetDir, name), { recursive: true, force: true });
  }
}

// 被校验路径必须是真实目录：符号链接会让 realpath 落回真实 CLT。
function ensureRealDirSync(path: string): void {
  try {
    if (lstatSync(path).isDirectory()) return;
    rmSync(path, { recursive: true, force: true });
  } catch {
    // 不存在：直接建
  }
  mkdirSync(path, { recursive: true });
}

/** 逐字节拷贝；内容一致时不重写（幂等重建），真实 CLT 内容变了才重新拷贝。 */
function ensureCopiedFile(mirrorPath: string, realPath: string): boolean {
  try {
    const source = readFileSync(realPath);
    try {
      const stats = lstatSync(mirrorPath);
      if (
        stats.isFile() &&
        stats.size === source.length &&
        readFileSync(mirrorPath).equals(source)
      ) {
        return true;
      }
    } catch {
      // 不存在或不可读：走复制
    }
    rmSync(mirrorPath, { recursive: true, force: true });
    copyFileSync(realPath, mirrorPath);
    return true;
  } catch {
    return false;
  }
}

// devecocli 用 <root>/node/bin/node 执行 hvigor/hvigorw 脚本，node 自身必须是镜像内的文件。
// 包装脚本固定 exec 真实 CLT 的 node：不复制副本、不签名、不回落 PATH 上的 node。
// 真实 CLT 的 node 不可执行时明确报错（候选路径 + 原因），修复责任交回用户。
function buildDevecocliNodeWrapper(realNodePath: string): string {
  return [
    "#!/bin/sh",
    "# ZCodeX 生成（可安全删除，下次启动重建）：devecocli 只接受工具链根内的 node。",
    "# 固定 exec 真实 CLT 的 node：不复制副本、不签名、不回落 PATH 上的 node。",
    `if [ ! -e "${realNodePath}" ]; then`,
    `  echo "node runtime not found: ${realNodePath}" >&2`,
    "  exit 127",
    "fi",
    `if [ ! -x "${realNodePath}" ]; then`,
    `  echo "node runtime exists but is not executable: ${realNodePath} (missing executable permission)" >&2`,
    "  exit 126",
    "fi",
    `exec "${realNodePath}" "$@"`,
    "",
  ].join("\n");
}

function buildToolchainsHdcForwarder(hdcDirectPath: string): string {
  return [
    "#!/bin/sh",
    "# ZCodeX 生成（可安全删除，下次启动重建）：devecocli 的 hdc 调用转到随包 hdc-direct。",
    `exec "${hdcDirectPath}" "$@"`,
    "",
  ].join("\n");
}

/** 按真实 CLT 重建镜像根并返回根目录；真实 CLT 不可读或目录不可写时返回 undefined。 */
export function ensureOhosDevecocliCltMirror(
  sandboxBase: string,
  realCltRoot: string | undefined,
): string | undefined {
  const root = ohosDevecocliCltMirrorDir(sandboxBase);
  const real = realCltRoot?.trim();
  // 自己就是镜像根时跳过：为它建链接会打回自身。
  if (!real || real === root) return undefined;
  const realSdk = join(real, "sdk", "default", "openharmony");
  const realCheckedFiles = DEVECOCLI_MIRROR_ENTRIES.map((entry) =>
    join(real, entry.dir, "bin", entry.checkedFile),
  );
  try {
    if (!statSync(realSdk).isDirectory()) return undefined;
    // 缺任一被校验路径就整体跳过：半成品镜像会让 devecocli 的所有子命令失败。
    for (const path of realCheckedFiles) {
      if (!statSync(path).isFile()) return undefined;
    }
  } catch {
    return undefined; // 真实 CLT 不可读：不生成，保持用户原环境
  }
  const realNodeBin = join(real, "node", "bin", "node");
  const realToolchains = join(real, ...DEVECOCLI_TOOLCHAINS_SEGMENTS);
  const mirrorToolchains = join(root, ...DEVECOCLI_TOOLCHAINS_SEGMENTS);
  const mirrorSdk = join(root, "sdk", "default", "openharmony");
  const hdcDirectPath = join(ohosSshWrapperBinDir(sandboxBase), "hdc-direct");
  const materialized = DEVECOCLI_MIRROR_ENTRIES.map((entry) => entry.dir);
  try {
    for (const segments of DEVECOCLI_MIRROR_REAL_DIR_SEGMENTS) {
      ensureRealDirSync(join(root, ...segments));
    }
    // 每层的下一跳是真实目录或物化文件，清理时必须保留，否则会把刚落好的镜像树删掉。
    mirrorChildren(real, root, (name) => name !== "sdk" && !materialized.includes(name), [
      "sdk",
      ...materialized,
    ]);
    mirrorChildren(join(real, "sdk"), join(root, "sdk"), (name) => name !== "default", ["default"]);
    mirrorChildren(
      join(real, "sdk", "default"),
      join(root, "sdk", "default"),
      (name) => name !== "openharmony",
      ["openharmony"],
    );
    mirrorChildren(realSdk, mirrorSdk, (name) => name !== "toolchains", ["toolchains"]);
    // toolchains：条目一律是指向真实 CLT 的符号链接。工具链 ELF 在真实 CLT 里原地自签，
    // 符号链接始终指向真实文件，签名即时生效，重建镜像不需要重签。
    mirrorChildren(realToolchains, mirrorToolchains, (name) => name !== "hdc", ["hdc"]);
    for (const entry of DEVECOCLI_MIRROR_ENTRIES) {
      const mirrorDir = join(root, entry.dir);
      ensureRealDirSync(mirrorDir);
      ensureRealDirSync(join(mirrorDir, "bin"));
      mirrorChildren(join(real, entry.dir), mirrorDir, (name) => name !== "bin", ["bin"]);
      mirrorChildren(
        join(real, entry.dir, "bin"),
        join(mirrorDir, "bin"),
        (name) => name !== entry.checkedFile,
        [entry.checkedFile],
      );
    }
    // node 包装脚本固定 exec 真实 CLT 的 node：不复制副本、不签名、不回落 PATH 上的 node。
    const nodeReady = ensureWrapperScript(
      join(root, "node", "bin", "node"),
      buildDevecocliNodeWrapper(realNodeBin),
    );
    const ohpmReady = ensureCopiedFile(
      join(root, "ohpm", "bin", "pm-cli.js"),
      join(real, "ohpm", "bin", "pm-cli.js"),
    );
    const hvigorReady = ensureCopiedFile(
      join(root, "hvigor", "bin", "hvigorw.js"),
      join(real, "hvigor", "bin", "hvigorw.js"),
    );
    if (!nodeReady || !ohpmReady || !hvigorReady) return undefined;
    if (
      !ensureWrapperScript(
        join(mirrorToolchains, "hdc"),
        buildToolchainsHdcForwarder(hdcDirectPath),
      )
    ) {
      return undefined;
    }
    return root;
  } catch {
    return undefined;
  }
}

/**
 * devecocli 进程要注入的 HOME：真实 home 可读时是真实 home，读不到时不注入——
 * devecocli 沿用进程 HOME。唯一判据是 `isOhosRealHomeReadable`（impl-07「devecocli 的 HOME」）。
 */
export function resolveOhosDevecocliHome(realHome: string | undefined): string | undefined {
  return realHome && isOhosRealHomeReadable(realHome) ? realHome : undefined;
}

/**
 * `devecocli` 分发启动器：CLT 变量指向镜像根，devecocli 内部的 hdc 落到随包客户端。
 * `ZCODE_OHOS_DEVECOCLI_REAL_CLT=1` 时不覆盖，直接用用户原环境（排障用）。
 *
 * `realHome` 是真实 home：可读时启动器把 HOME 指向它，读不到时不注入 HOME
 * （判据见 `resolveOhosDevecocliHome`）。HOME 的设置排在排障分支之前，两条路径的
 * HOME 语义一致（impl-07「devecocli 的 HOME」）。
 */
export function ensureOhosDevecocliLauncher(
  sandboxBase: string,
  mirrorRoot: string,
  realHome?: string,
): string | undefined {
  const binDir = ohosSshWrapperBinDir(sandboxBase);
  const home = resolveOhosDevecocliHome(realHome);
  const homeLines = home ? [`HOME=${shellQuote(home)}`, "export HOME"] : [];
  const script = [
    "#!/bin/sh",
    "# ZCodeX 生成（可安全删除，下次启动重建）。",
    "# devecocli 只从 CLT 变量推导 hdc；两个变量都指向镜像根，构建、签名与设备命令都落在",
    "# 真实 CLT 的目录树上（impl-07）。",
    `SELF_DIR="${binDir}"`,
    'REAL=""',
    "IFS=:; for d in $PATH; do",
    '  [ -z "$d" ] && continue',
    '  [ "$d" = "$SELF_DIR" ] && continue',
    '  if [ -x "$d/devecocli" ]; then REAL="$d/devecocli"; break; fi',
    "done",
    'if [ -z "$REAL" ]; then echo "devecocli: not found in PATH" >&2; exit 127; fi',
    ...homeLines,
    'if [ "${ZCODE_OHOS_DEVECOCLI_REAL_CLT:-}" = "1" ]; then exec "$REAL" "$@"; fi',
    `COMMAND_LINE_TOOL_PATH="${mirrorRoot}"`,
    `DEVECO_CLI_CLT_PATH="${mirrorRoot}"`,
    "export COMMAND_LINE_TOOL_PATH DEVECO_CLI_CLT_PATH",
    'exec "$REAL" "$@"',
    "",
  ].join("\n");
  try {
    mkdirSync(binDir, { recursive: true });
  } catch {
    return undefined;
  }
  removeLegacyOhosSelfSignRepair(binDir);
  return ensureWrapperScript(join(binDir, "devecocli"), script) ? binDir : undefined;
}

/**
 * 工具链 ELF 的按需原地自签（impl-07「工具链 ELF 的按需原地自签」）。
 *
 * 懒执行：首次真正要用 devecocli/CLT 之前调用，不在 host 启动关键路径上。
 * 失败一律 fail-open：只记日志，不阻断调用方。
 */
export async function prepareOhosToolchainSigning(
  options: {
    /** 应用沙箱（状态文件的落点）。 */
    sandboxBase?: string;
    /** 真实 home：selfsign 的解析位置。 */
    realHome?: string;
    /** 真实 CLT 根；缺省从进程环境解析。 */
    realCltRoot?: string | undefined;
    /** 日志。 */
    log?: (message: string) => void;
  } = {},
): Promise<OhosToolchainSignEnsureResult | undefined> {
  if (!isOhosRuntime()) return undefined;
  const sandboxBase = options.sandboxBase ?? OHOS_SANDBOX_FILES;
  const realCltRoot = options.realCltRoot ?? resolveCommandLineToolPath(process.env);
  if (!realCltRoot) return undefined;
  const realHome = options.realHome ?? resolveOhosRealHome();
  const statePath = join(sandboxBase, ".zcode", "bridge", "toolchain-sign-state.json");
  try {
    const result = await ensureOhosSignedToolchains({
      realCltRoot,
      ...(realHome ? { realHome } : {}),
      statePath,
      ...(options.log ? { log: options.log } : {}),
    });
    for (const failure of result.failures) {
      logger.warn(undefined, `工具链 ELF 自签未完成：${failure.path}（${failure.reason}）`);
    }
    return result;
  } catch (error) {
    logger.warn(
      undefined,
      `工具链 ELF 自签准备跳过：${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/**
 * 桥目录的 hdc 入口（impl-07）：`hdc-direct` 是应用自带的 TCP 直连客户端，`hdc` 转发到它。
 *
 * zcode 自身子进程（agent Bash、终端、脚本、devecocli）里的 hdc 都走这里；用户自己的
 * shell 不经过桥目录，仍用自己安装的 hdc。脚本不写死任何 CLT 路径，只用 PATH 里的
 * `node` 执行随包 CLI，找不到资产或 node 时明确报错退出 127。
 */
const LEGACY_HDC_STATE_DIR = ".harmony";
const HDC_STATE_FILES = ["hdckey", "hdckey.pub", "hdc-direct-targets.json"] as const;

/** hdc-direct 的密钥与设备记录收在应用沙箱的数据目录，不写用户 home 根下的 ~/.harmony。 */
function ohosHdcKeyDir(sandboxBase: string): string {
  return join(sandboxBase, ".zcode", "bridge", "hdc");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * 把旧版 ~/.harmony 的状态文件复制到应用沙箱的数据目录；幂等，失败只记录不阻断启动。
 *
 * 真实 home 是只读输入源：源文件留在原处，应用不删用户目录里的东西。
 */
function migrateLegacyHdcStateDir(realHome: string, keyDir: string): void {
  const legacyDir = join(realHome, LEGACY_HDC_STATE_DIR);
  if (!existsSync(legacyDir)) return;
  try {
    mkdirSync(dirname(keyDir), { recursive: true });
    mkdirSync(keyDir, { recursive: true });
    let copied = 0;
    for (const name of HDC_STATE_FILES) {
      const from = join(legacyDir, name);
      if (!existsSync(from)) continue;
      const to = join(keyDir, name);
      if (!existsSync(to)) {
        copyFileSync(from, to);
        // copyFileSync 不保留私有密钥的 0600；显式收紧，公钥保持 0644。
        chmodSync(to, name === "hdckey" ? 0o600 : 0o644);
        copied += 1;
      }
    }
    if (copied > 0) logger.info(`hdc state copied: ${copied} file(s) -> ${keyDir}`);
  } catch (error) {
    logger.warn(`hdc state copy skipped: ${error instanceof Error ? error.message : error}`);
  }
}

function buildHdcDirectLauncherScript(keyDir: string): string {
  return [
    "#!/bin/sh",
    "# ZCodeX 生成（可安全删除，下次启动重建）。",
    "# 随包 hdc-direct：TCP 直连设备 hdcd，不依赖本地 hdc server、CLT 或用户 PATH 里的 hdc。",
    "# hdc-direct 状态（密钥/设备记录）收在应用数据目录，不写 ~/.harmony。",
    `HDC_KEY_DIR=${shellQuote(keyDir)}`,
    "export HDC_KEY_DIR",
    'CLI="${ZCODE_BUNDLED_RESOURCE_DIR:-}/node-runtime/hdc-direct/dist/src/cli.js"',
    'if [ ! -f "$CLI" ]; then',
    '  echo "hdc-direct: bundled runtime missing ($CLI)" >&2',
    "  exit 127",
    "fi",
    'NODE_BIN="$(command -v node 2>/dev/null || true)"',
    'if [ -z "$NODE_BIN" ]; then',
    '  echo "hdc-direct: node not found in PATH" >&2',
    "  exit 127",
    "fi",
    'exec "$NODE_BIN" "$CLI" "$@"',
    "",
  ].join("\n");
}

function buildHdcLauncherScript(keyDir: string, hdcDirectPath: string): string {
  return [
    "#!/bin/sh",
    "# ZCodeX 生成（可安全删除，下次启动重建）。",
    "# zcode 自身子进程按 PATH 解析 hdc 时统一走随包 hdc-direct；用户自己的 shell 不经过这里。",
    `HDC_KEY_DIR=${shellQuote(keyDir)}`,
    "export HDC_KEY_DIR",
    `exec "${hdcDirectPath}" "$@"`,
    "",
  ].join("\n");
}

/** 生成 `hdc`/`hdc-direct` 启动器并返回桥目录；目录不可写时返回 undefined，不阻断启动。 */
export function ensureOhosHdcDirectLauncher(
  sandboxBase: string,
  realHome: string | undefined,
): string | undefined {
  const binDir = ohosSshWrapperBinDir(sandboxBase);
  try {
    mkdirSync(binDir, { recursive: true });
  } catch {
    return undefined;
  }
  const keyDir = ohosHdcKeyDir(sandboxBase);
  if (realHome) {
    migrateLegacyHdcStateDir(realHome, keyDir);
  }
  try {
    mkdirSync(keyDir, { recursive: true });
  } catch {
    return undefined;
  }
  const hdcDirectPath = join(binDir, "hdc-direct");
  if (!ensureWrapperScript(hdcDirectPath, buildHdcDirectLauncherScript(keyDir))) return undefined;
  // 同一门禁下的 PATH 入口：任何按 PATH 解析 hdc 的进程（脚本、hvigor、devecocli）都落到随包客户端。
  ensureWrapperScript(join(binDir, "hdc"), buildHdcLauncherScript(keyDir, hdcDirectPath));
  return binDir;
}

// 应用生成的启动器在首行带这个标记。识别端同时接受两种生成标记：
// 设备上残留的启动器因此仍会被清理，不会一直占着 PATH 前置目录。
const GENERATED_SCRIPT_MARKER = "ZCodeX 生成";
const LEGACY_GENERATED_SCRIPT_MARKERS: readonly string[] = ["zcode-ohos 生成"];

function isGeneratedScript(content: string): boolean {
  return [GENERATED_SCRIPT_MARKER, ...LEGACY_GENERATED_SCRIPT_MARKERS].some((marker) =>
    content.includes(marker),
  );
}

function removeGeneratedScript(path: string): void {
  try {
    if (!isGeneratedScript(readFileSync(path, "utf8"))) return;
    unlinkSync(path);
  } catch {
    // 不存在或不可读：无需清理
  }
}

/**
 * 桥目录里的自修脚本：按名字清理。
 *
 * 它是应用自产的产物（与生成标记无关），留着会让用户以为应用还在改用户环境的文件。
 */
function removeLegacyOhosSelfSignRepair(binDir: string): void {
  rmSync(join(binDir, "devecocli-selfsign-repair"), { force: true });
}

/** 关闭随包桥时清掉应用生成的入口，hdc 回落到用户环境的客户端（impl-07）。 */
function removeOhosHdcBridgeArtifacts(sandboxBase: string): void {
  const binDir = ohosSshWrapperBinDir(sandboxBase);
  for (const name of ["hdc", "hdc-direct", "devecocli"] as const) {
    removeGeneratedScript(join(binDir, name));
  }
  removeLegacyOhosSelfSignRepair(binDir);
  rmSync(ohosDevecocliCltMirrorDir(sandboxBase), { recursive: true, force: true });
}

function ensureWrapperScript(path: string, content: string): boolean {
  try {
    let upToDate = false;
    try {
      upToDate = readFileSync(path, "utf8") === content && isExecutableFileSync(path);
    } catch {
      // 不存在或不可读：走重建
    }
    if (upToDate) return true; // 幂等：内容一致且可执行则不重写
    // 平台对已存在文件的 chmod 不可靠（实证 chmod 600 落成 660），权限不达标时
    // 删除重建，让 open(2) 的 mode 参数在创建时生效（specs/ohos-port/impl/impl-04）。
    try {
      unlinkSync(path);
    } catch {
      // 不存在
    }
    writeFileSync(path, content, { mode: 0o755 });
    return isExecutableFileSync(path);
  } catch {
    return false; // 目录不可写等：调用方不前置空目录，保持系统原行为
  }
}

/**
 * 生成 ssh/scp wrapper 并返回 wrapper bin 目录（PATH 前置用）。wrapper 落应用沙箱，
 * 指向的 ~/.ssh/config 在真实 home（只读输入源）：读不到就不生成——没有用户 ssh 配置时
 * 注入 wrapper 只会掩盖「未配置」。
 */
export function ensureOhosSshWrappers(
  sandboxBase: string,
  realHome: string | undefined,
): string | undefined {
  if (!realHome) return undefined;
  try {
    accessSync(join(realHome, ".ssh", "config"), constants.R_OK);
  } catch {
    return undefined; // 无用户 ssh 配置 / 真实 home 读不到：不生成，避免掩盖「未配置」
  }
  const binDir = ohosSshWrapperBinDir(sandboxBase);
  try {
    mkdirSync(binDir, { recursive: true });
  } catch {
    return undefined;
  }
  const tools: Array<"ssh" | "scp"> = ["ssh", "scp"];
  let anyReady = false;
  for (const tool of tools) {
    if (
      ensureWrapperScript(join(binDir, tool), buildSshWrapperScript(sandboxBase, realHome, tool))
    ) {
      anyReady = true;
    }
  }
  return anyReady ? binDir : undefined;
}

/**
 * 终端 shell 决策（OHOS）：main 落盘的 hint 是唯一来源——只有 main 视图能验证系统
 * zsh 可执行，终端 shell 也在 main 域启动（specs/ohos-port/impl/impl-03）。返回 null 走通用候选链。
 */
export function resolveOhosTerminalShell(): string | null {
  if (!isOhosRuntime()) return null;
  return readOhosTerminalShellHint(OHOS_SANDBOX_FILES) ?? null;
}

export interface OhosUserShellEnvResult {
  /** 真实 home（只读输入源）：可读时给出，读不到时为 undefined。 */
  realHome?: string;
  pathTouched: boolean;
  appliedVars: string[];
  sshWrapperBinDir?: string;
}

/**
 * 把用户 shell 环境注入 process.env：快照 v3 是唯一来源（PATH 整体替换、其余键覆盖，
 * SKIP_KEYS 防应用管理键）。快照落应用沙箱；无快照时保持引导自身 PATH。
 */
export function applyOhosUserShellEnvToProcessEnv(
  log: (message: string) => void = () => {},
  sandboxBase: string = OHOS_SANDBOX_FILES,
): OhosUserShellEnvResult {
  const realHome = resolveOhosRealHome();
  // devecocli 的 HOME（impl-07「devecocli 的 HOME」）：真实 home 可读时是真实 home，读不到时
  // 不注入——devecocli 沿用进程 HOME。判据只有 isOhosRealHomeReadable 一条。
  const devecocliRealHome = resolveOhosDevecocliHome(realHome);
  // 有效 HOME 下发给子进程：签名材料目录按它解析（impl-01「签名」），不按应用沙箱的 HOME 找。
  const devecocliHome = devecocliRealHome ?? process.env.HOME?.trim();
  if (devecocliHome) {
    process.env.ZCODE_OHOS_DEVECOCLI_HOME = devecocliHome;
  } else {
    delete process.env.ZCODE_OHOS_DEVECOCLI_HOME;
  }

  const snapshotApplied = applyOhosLoginShellSnapshotToProcessEnv(sandboxBase, log);
  const hasSnapshotPath = snapshotApplied.includes("PATH");

  // ssh/scp wrapper 前置：平台属主校验坑 + 子进程视图差异的正解（02）。
  // hdc 入口放在同一桥目录：hdc 与 hdc-direct 都由应用提供，用户自己的 shell 不经过它（impl-07）。
  const sshWrapperBinDir = ensureOhosSshWrappers(sandboxBase, realHome);
  const hdcBridgeEnabled = isOhosHdcBridgeEnabled();
  const hdcBinDir = hdcBridgeEnabled
    ? ensureOhosHdcDirectLauncher(sandboxBase, realHome)
    : undefined;
  if (hdcBinDir) {
    // 桥目录里的自修脚本按名字清理，与镜像是否建得起来无关。
    removeLegacyOhosSelfSignRepair(hdcBinDir);
    // 子进程（agent/Bash/MCP）即使绕过启动器直接调随包 hdc-direct，也落在应用数据目录。
    process.env.HDC_KEY_DIR = ohosHdcKeyDir(sandboxBase);
    const realCltRoot = resolveCommandLineToolPath(process.env);
    // 镜像 CLT 根跟随真实 CLT 重建，只把 toolchains/hdc 换成随包客户端；真实 CLT 不完整时不生成。
    const mirrorRoot = ensureOhosDevecocliCltMirror(sandboxBase, realCltRoot);
    if (mirrorRoot) {
      ensureOhosDevecocliLauncher(sandboxBase, mirrorRoot, realHome);
    } else {
      // 镜像根建不出来（真实 CLT 缺被校验文件、不可读，或桥目录不可写）：清掉应用生成的
      // 启动器与上一次留下的镜像根，devecocli 回落用户原环境。只删带生成标记的脚本，
      // hdc / hdc-direct / ssh / scp 与密钥目录保持不动（impl-07）。
      removeGeneratedScript(join(hdcBinDir, "devecocli"));
      rmSync(ohosDevecocliCltMirrorDir(sandboxBase), { recursive: true, force: true });
    }
  } else if (!hdcBridgeEnabled) {
    removeOhosHdcBridgeArtifacts(sandboxBase);
  }
  const wrapperBinDir = sshWrapperBinDir ?? hdcBinDir;
  if (wrapperBinDir) {
    const entries = (process.env.PATH ?? "").split(":").filter(Boolean);
    if (!entries.includes(wrapperBinDir)) {
      process.env.PATH = [wrapperBinDir, ...entries].join(":");
    }
  }

  const appliedVars = snapshotApplied.filter((key) => key !== "PATH");
  const result: OhosUserShellEnvResult = {
    ...(realHome ? { realHome } : {}),
    pathTouched: hasSnapshotPath,
    appliedVars,
    ...(wrapperBinDir ? { sshWrapperBinDir: wrapperBinDir } : {}),
  };
  if (hasSnapshotPath || appliedVars.length > 0 || wrapperBinDir) {
    log(
      `user shell env injected: snapshot=${hasSnapshotPath ? "1" : "0"} ` +
        `vars=${appliedVars.join(",")} sshWrappers=${wrapperBinDir ?? "(none)"}`,
    );
  }
  return result;
}

/**
 * host（NodeService）入口注入：appspawn 拉起不继承 main 的 env，host 必须自行应用
 * 快照（agent Worker 及其 Bash 子进程经 process.env 继承）。非 OHOS 空操作。
 */
/**
 * 把 `param get persist.hdc.port` 的输出转成 `ZCODE_HDC_TARGET`。
 * 非法值、空值与读取异常一律返回 undefined —— 注入失败不能阻断 host 启动（impl-07）。
 */
export function resolveOhosHdcTarget(readPort: () => string): string | undefined {
  try {
    const port = readPort().trim();
    if (!/^\d+$/u.test(port) || Number(port) <= 0) return undefined;
    return `127.0.0.1:${port}`;
  } catch {
    return undefined;
  }
}

/**
 * devecocli 只认 `COMMAND_LINE_TOOL_PATH`，不吃 `DEVECO_CLI_CLT_PATH`；而用户环境
 * 通常只配后者。这里补一个别名（显式值优先，不覆盖），让外置工具按正常流程找到
 * 真实 CLT；镜像根的覆盖只发生在 devecocli 启动器里（impl-07）。
 */
export function resolveCommandLineToolPath(env: NodeJS.ProcessEnv): string | undefined {
  const explicit = env.COMMAND_LINE_TOOL_PATH?.trim();
  if (explicit) return explicit;
  return env.DEVECO_CLI_CLT_PATH?.trim() || undefined;
}

export function bootstrapOhosHostUserShellEnv(): void {
  if (!isOhosRuntime()) return;
  // 平台身份权威信号（impl-11）：MCP 子进程为绕开 bundle noexec 改由用户环境 node 启动，
  // 其 process.platform 报 "linux"。身份改由本标记跨解释器继承（agent / MCP 子进程 / Bash）。
  // ??= 让显式值优先，便于本地排查与测试。
  process.env[ZCODE_OHOS_RUNTIME_ENV_KEY] ??= "1";
  // 数据根恒落应用沙箱（impl-03 §4）：host 由 appspawn 拉起、不继承 main env，
  // 这里自算同一份补丁，两侧数据根同源；落点不在沙箱时由 ensure 打出告警。
  const dataRootStatus = ensureOhosSandboxDataRootEnv();
  // TMPDIR 只作用于 host（agent）与继承它的终端；平台 /tmp 可写但跨进程共享、不随应用清理（impl-03/impl-04）。
  // TMPDIR 跟数据根走，落应用沙箱内的 tmp。
  const tmpDir = ensureOhosTmpDir(OHOS_SANDBOX_FILES);
  if (dataRootStatus.devRoot) {
    logger.info(undefined, `dev data root=${dataRootStatus.devRoot}`);
  }
  applyOhosUserShellEnvToProcessEnv((message) => {
    logger.info(undefined, message);
  });
  if (tmpDir) {
    process.env.TMPDIR = tmpDir;
    logger.info(undefined, `TMPDIR=${tmpDir}`);
  }
  // 设备通道（impl-07）：`hdc` 由桥目录启动器转发到随包 hdc-direct（见 apply 阶段），
  // 这里把本机 hdcd 端口解析成 ZCODE_HDC_TARGET 供 skill / Agent 直接使用。
  const commandLineToolPath = resolveCommandLineToolPath(process.env);
  if (commandLineToolPath) {
    process.env.COMMAND_LINE_TOOL_PATH = commandLineToolPath;
  }
  // 端口来自设备参数 persist.hdc.port；一次同步调用（startup 阶段、2s 上限），
  // 失败只跳过注入，不阻断 host 启动。
  if (!process.env.ZCODE_HDC_TARGET?.trim()) {
    const target = resolveOhosHdcTarget(() =>
      execFileSync("param", ["get", "persist.hdc.port"], {
        encoding: "utf-8",
        timeout: 2000,
      }),
    );
    if (target) {
      process.env.ZCODE_HDC_TARGET = target;
      logger.info(undefined, `ZCODE_HDC_TARGET=${target}`);
    } else {
      logger.warn(undefined, "ZCODE_HDC_TARGET skipped: persist.hdc.port unavailable");
    }
  }

  // socket 目录不能跟随 TMPDIR（真实 home 拦截 AF_UNIX bind），由 host 下发、
  // CLI 侧读取（node-repl broker 的 znr-*.sock）。
  const socketDir = ensureOhosSocketDir();
  if (socketDir) {
    process.env.ZCODE_OHOS_SOCKET_DIR = socketDir;
  }
  // Computer Use 运行时门（impl-11）：node-repl server 以 ZCODE_OHOS_CUA_RUNTIME 是否存在
  // 决定要不要建 runtime。不能沿用 ZCODE_CUA_PERMISSION_BROKER_SOCKET —— 那个键在
  // buildMcpStdioEnv → sanitizeZCodeRuntimeEnv 被剔除（confused-deputy 防护），只会定向
  // 回注给名为 zcode-cua 的 server；OHOS 的 runtime 住在 node_repl 里，永远拿不到它。
  // kill switch 关闭时不注入，保持 unavailable。
  if (isZCodeCuaInternalFeatureEnabled(process.env)) {
    process.env[ZCODE_OHOS_CUA_RUNTIME_ENV_KEY] ??= "1";
  }
  // shebang 改写 shim：本进程自身无法受益（LD_PRELOAD 需启动时注入），但 agent 的
  // Bash 子进程与后续 MCP/插件子进程经 env 继承生效（impl-04）。
  if (applyOhosExecShimToProcessEnv()) {
    logger.info(undefined, "exec shim preloaded");
  }
}
