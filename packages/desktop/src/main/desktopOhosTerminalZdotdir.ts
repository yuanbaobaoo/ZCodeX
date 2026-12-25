import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// 应用内交互终端的 PATH 钉扎（impl-07）：broker 以 `/usr/bin/zsh -il` 启动，用户 rc 会把 PATH
// 按自己的顺序重算（实测真实 CLT 的 toolchains 排第一），裸 `hdc` 命中的是用户自己的客户端，
// 在沙箱内列不出设备。垫片只做「跑完用户启动文件之后把桥目录前置」这一件事：不改用户 rc、
// 不改 broker 的登录 shell 语义；删掉后下次启动重建。

export const OHOS_TERMINAL_PATH_PIN_ENV_KEY = "ZCODE_OHOS_TERMINAL_PATH_PIN";
/** main 把垫片目录交给 broker 的键：broker 只在 spawn zsh 时用它设 ZDOTDIR。 */
export const OHOS_TERMINAL_ZDOTDIR_ENV_KEY = "ZCODE_OHOS_TERMINAL_ZDOTDIR";

// 与 ZCODE_OHOS_HDC_BRIDGE 同一套关闭取值。
const DISABLED_VALUES = new Set(["0", "off", "false", "native", "disabled"]);

export function isOhosTerminalPathPinEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[OHOS_TERMINAL_PATH_PIN_ENV_KEY]?.trim().toLowerCase();
  return !(raw && DISABLED_VALUES.has(raw));
}

const SHIM_FILE_NAMES = [".zshenv", ".zprofile", ".zshrc", ".zlogin"] as const;
// 垫片首行的生成标记。重建按内容比对：内容不一致即整体重写，
// 因此标记字符串变化不需要额外的清理分支。
const GENERATED_MARKER = "ZCodeX 生成";

export interface OhosTerminalZdotdirShimOptions {
  /** 垫片目录：应用沙箱，与 broker wrapper 同级（main 与 broker 都读得到）。 */
  shimDir: string;
  /** 桥目录 `<sandboxBase>/.zcode/bridge/bin`：`.zlogin` 前置到 PATH 的落点。 */
  bridgeBinDir: string;
}

// 每个文件的公共部分：zsh 每读一个启动文件都重新取 ZDOTDIR，所以只把 ZDOTDIR 指回用户目录
// 不够——后续文件会从用户目录读走，垫片里靠后的文件永远不执行。这里每读一个文件都做一次
// 「指回用户目录 → source 同名文件 → 记下用户留下的值 → 指回垫片」，让 zsh 接着读垫片的下
// 一个文件。用户 rc 改 ZDOTDIR 时靠 ZCODE_OHOS_USER_ZDOTDIR 跟随，取消时回退 $HOME。
function shimPrelude(fileName: string, shimDir: string): string[] {
  return [
    "# " +
      GENERATED_MARKER +
      "（可安全删除，下次启动重建）：应用内终端的 ZDOTDIR 垫片（impl-07）。",
    "# 用户 rc 被 source 期间看到的是真实 ZDOTDIR；用户改它（或取消它）时后续文件跟随。",
    "ZCODE_OHOS_SHIM_ZDOTDIR=" + JSON.stringify(shimDir),
    'if [ -z "${ZCODE_OHOS_USER_ZDOTDIR:-}" ]; then ZCODE_OHOS_USER_ZDOTDIR="${ZCODE_OHOS_REAL_ZDOTDIR:-${HOME:-/}}"; fi',
    'ZDOTDIR="$ZCODE_OHOS_USER_ZDOTDIR"',
    'if [ -f "$ZDOTDIR/' + fileName + '" ]; then . "$ZDOTDIR/' + fileName + '"; fi',
    'ZCODE_OHOS_USER_ZDOTDIR="${ZDOTDIR:-${HOME:-/}}"',
    'ZDOTDIR="$ZCODE_OHOS_SHIM_ZDOTDIR"',
  ];
}

// 登录 shell 的最后一个启动文件（`-il` 与 `-ilc` 都会读）：用户 rc 跑完后把桥目录去重、前置
// 到 PATH 最前，再把 ZDOTDIR 还原成用户的值并清掉垫片辅助变量。桥目录同时提供 `hdc`、
// `hdc-direct`、`devecocli` 与 `ssh`/`scp`，前置后终端里这些名字都命中应用生成物。
function shimLoginTail(bridgeBinDir: string): string[] {
  return [
    "# 登录 shell 的最后一个启动文件：用户 rc 之后前置桥目录，再还原 ZDOTDIR。",
    "ZCODE_OHOS_BRIDGE_BIN=" + JSON.stringify(bridgeBinDir),
    'if [ -d "$ZCODE_OHOS_BRIDGE_BIN" ]; then',
    '  ZCODE_OHOS_PATH_DIRS=("$ZCODE_OHOS_BRIDGE_BIN")',
    "  for ZCODE_OHOS_PATH_DIR in ${(s.:.)PATH}; do",
    '    [ -z "$ZCODE_OHOS_PATH_DIR" ] && continue',
    '    [ "$ZCODE_OHOS_PATH_DIR" = "$ZCODE_OHOS_BRIDGE_BIN" ] && continue',
    '    ZCODE_OHOS_PATH_DIRS+=("$ZCODE_OHOS_PATH_DIR")',
    "  done",
    '  export PATH="${(j.:.)ZCODE_OHOS_PATH_DIRS}"',
    "  unset ZCODE_OHOS_PATH_DIRS ZCODE_OHOS_PATH_DIR ZCODE_OHOS_BRIDGE_BIN",
    "fi",
    'export ZDOTDIR="$ZCODE_OHOS_USER_ZDOTDIR"',
    "unset ZCODE_OHOS_USER_ZDOTDIR ZCODE_OHOS_SHIM_ZDOTDIR ZCODE_OHOS_REAL_ZDOTDIR",
  ];
}

/** 四个垫片文件的最终内容（键为文件名）；纯函数，写出与单测共用。 */
export function buildOhosTerminalZdotdirShimFiles(
  options: OhosTerminalZdotdirShimOptions,
): Record<string, string> {
  const { shimDir, bridgeBinDir } = options;
  const files: Record<string, string> = {};
  for (const name of SHIM_FILE_NAMES) {
    const lines =
      name === ".zlogin"
        ? [...shimPrelude(name, shimDir), "", ...shimLoginTail(bridgeBinDir)]
        : shimPrelude(name, shimDir);
    files[name] = lines.join("\n") + "\n";
  }
  return files;
}

function readFileIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * 写出垫片并返回垫片目录。桥目录不存在（随包启动器没生成）、垫片目录不可写或写到一半失败
 * 时返回 undefined——调用方因此不设 ZDOTDIR，终端保持用户 rc 的原样行为。内容一致时不重写
 * （幂等），删掉目录后下次启动重建。
 */
export function ensureOhosTerminalZdotdirShim(
  options: OhosTerminalZdotdirShimOptions,
): string | undefined {
  const { shimDir, bridgeBinDir } = options;
  // 桥目录是 PATH 前置的落点：它不在时垫片没有意义，保持用户原环境。
  if (!existsSync(bridgeBinDir)) return undefined;
  try {
    mkdirSync(shimDir, { recursive: true });
  } catch {
    return undefined;
  }
  const files = buildOhosTerminalZdotdirShimFiles(options);
  try {
    for (const [name, content] of Object.entries(files)) {
      const path = join(shimDir, name);
      if (readFileIfPresent(path) === content) continue;
      writeFileSync(path, content, "utf8");
    }
  } catch {
    return undefined;
  }
  return shimDir;
}
