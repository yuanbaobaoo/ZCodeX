import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MessagePortMain } from "electron";
import { isOhosRuntime } from "@zcode/shared";
import { ohosSshWrapperBinDir } from "@zcode/services/ohos";
import { OHOS_SANDBOX_FILES } from "@zcode/services/ohos-dev-data-root";
import { isOhosEmulatorRuntime } from "./desktopOhosDeviceProfile.js";
import {
  collectOhosTerminalNodeCandidates,
  describeOhosTerminalNodeRejections,
  type OhosTerminalNodeRejection,
} from "./desktopOhosTerminalNodeRuntime.js";
import {
  ensureOhosTerminalZdotdirShim,
  isOhosTerminalPathPinEnabled,
  OHOS_TERMINAL_ZDOTDIR_ENV_KEY,
} from "./desktopOhosTerminalZdotdir.js";
import type {
  OhosPtyHostToMainMessage,
  OhosPtyMainToHostMessage,
} from "@zcode/services/terminal/ohosTerminalPty";

// OHOS 终端 broker（impl-03 §9）：Main 只启动用户 Node 子进程并转发消息，zsh 由 broker 持有。
// Host 仍是 utilityProcess（看不到 /usr/bin），经 MessagePort 使用原 ohos-pty 协议。

interface BrokerDependencies {
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
  };
}

const BROKER_SOURCE =
  "#!/usr/bin/env node\n// OHOS terminal broker POC: owns /usr/bin/zsh and speaks ohos-pty JSON lines over stdio.\n// Main starts this with the CLT Node runtime; Host connects through a relayed MessagePort.\nimport { spawn } from \"node:child_process\";\nimport { createInterface } from \"node:readline\";\nimport { createServer } from \"node:net\";\nimport { existsSync, writeFileSync } from \"node:fs\";\n\nconst shell = process.env.ZCODE_TERMINAL_SHELL || '/usr/bin/zsh';\n// 应用内终端的 PATH 钉扎（impl-07）：main 写出 ZDOTDIR 垫片并下发目录，垫片跑完用户启动文件\n// 后把桥目录前置到 PATH；目录或 .zlogin 不在时不接管 ZDOTDIR，用户 rc 保持原样。\nfunction applyZdotdirShim(env) {\n  const dir = process.env.ZCODE_OHOS_TERMINAL_ZDOTDIR;\n  if (!dir || !existsSync(dir + '/.zlogin')) return;\n  const real = env.ZDOTDIR || env.HOME;\n  env.ZDOTDIR = dir;\n  if (real) env.ZCODE_OHOS_REAL_ZDOTDIR = real;\n}\nconst sessions = new Map();\nlet nextId = 0;\nfunction send(message) { process.stdout.write(JSON.stringify(message) + '\\n'); }\nfunction echoTransform(chunk) {\n  let echo = ''; let toShell = '';\n  for (const ch of chunk) {\n    if (ch === '\\r') { echo += '\\r\\n'; toShell += '\\n'; }\n    else if (ch === '\\u007f') { echo += '\\b \\b'; }\n    else { echo += ch; toShell += ch; }\n  }\n  return { echo, toShell };\n}\nfunction startSession(message) {\n  const sessionId = String(++nextId);\n  const env = Object.assign({}, message.env || {}, { SHELL: shell, TERM: 'xterm-256color' });\n  delete env.NODE_OPTIONS; delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_EXEC_PATH_OHOS;\n  applyZdotdirShim(env);\n  const child = spawn(shell, ['-il'], { cwd: message.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });\n  let lastChar = '';\n  const normalize = (chunk) => {\n    let output = '';\n    for (const char of chunk) {\n      if (char === '\\n' && lastChar !== '\\r') output += '\\r';\n      output += char; lastChar = char;\n    }\n    return output;\n  };\n  sessions.set(sessionId, child);\n  child.stdout.on('data', (chunk) => send({ type: 'ohos-pty/data', sessionId, data: normalize(chunk.toString()) }));\n  child.stderr.on('data', (chunk) => send({ type: 'ohos-pty/data', sessionId, data: normalize(chunk.toString()) }));\n  child.on('spawn', () => send({ type: 'ohos-pty/spawned', requestId: message.requestId, sessionId, pid: child.pid }));\n  child.on('error', (error) => { send({ type: 'ohos-pty/spawn-failed', requestId: message.requestId, message: String(error) }); sessions.delete(sessionId); });\n  child.on('close', (code) => { sessions.delete(sessionId); send({ type: 'ohos-pty/exit', sessionId, exitCode: typeof code === 'number' ? code : 1 }); });\n  sessions.set(sessionId + ':child', child);\n}\n// Agent Bash 的 exec 通道：wrapper 以本机 TCP 连接，broker 用系统 zsh -ilc 执行。\nconst execServer = createServer((socket) => {\n  let buffer = '';\n  socket.on('data', (chunk) => {\n    buffer += chunk.toString();\n    let index = buffer.indexOf('\\n');\n    while (index >= 0) {\n      const line = buffer.slice(0, index);\n      buffer = buffer.slice(index + 1);\n      index = buffer.indexOf('\\n');\n      if (!line.trim()) continue;\n      let request;\n      try { request = JSON.parse(line); } catch { socket.end(); return; }\n      if (!request || request.type !== 'exec' || typeof request.command !== 'string') { socket.end(); return; }\n      const env = Object.assign({}, request.env || {}, { SHELL: shell, TERM: 'dumb' });\n      delete env.NODE_OPTIONS; delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_EXEC_PATH_OHOS;\n      applyZdotdirShim(env);\n      const child = spawn(shell, ['-ilc', request.command], { cwd: request.cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });\n      const sendData = (data) => { if (!socket.destroyed) socket.write(JSON.stringify({ type: 'data', data: data.toString() }) + '\\n'); };\n      child.stdout.on('data', sendData);\n      child.stderr.on('data', sendData);\n      child.on('error', () => { if (!socket.destroyed) socket.write(JSON.stringify({ type: 'exit', code: 127 }) + '\\n'); socket.end(); });\n      child.on('close', (code) => { if (!socket.destroyed) socket.write(JSON.stringify({ type: 'exit', code: typeof code === 'number' ? code : 1 }) + '\\n'); socket.end(); });\n      return;\n    }\n  });\n  socket.on('error', () => undefined);\n});\nconst portFile = process.env.ZCODE_TERMINAL_PORT_FILE;\nexecServer.listen(0, '127.0.0.1', () => {\n  const address = execServer.address();\n  if (portFile && address && typeof address === 'object') {\n    try { writeFileSync(portFile, String(address.port) + '\\n', 'utf8'); } catch { /* Main 会看到端口日志 */ }\n  }\n});\nconst lines = createInterface({ input: process.stdin });\nlines.on('line', (line) => {\n  let message;\n  try { message = JSON.parse(line); } catch { return; }\n  if (!message || typeof message !== 'object') return;\n  if (message.type === 'ohos-pty/spawn') { startSession(message); return; }\n  const child = sessions.get(message.sessionId);\n  if (!child) return;\n  if (message.type === 'ohos-pty/write') {\n    const { echo, toShell } = echoTransform(message.data || '');\n    if (echo) send({ type: 'ohos-pty/data', sessionId: message.sessionId, data: echo });\n    if (toShell && !child.stdin.destroyed) child.stdin.write(toShell);\n    return;\n  }\n  if (message.type === 'ohos-pty/kill') child.kill('SIGTERM');\n});\nconst shutdown = () => { for (const [key, value] of sessions) if (!key.endsWith(':child')) { try { value.kill('SIGTERM'); } catch {} } process.exit(0); };\nprocess.on('SIGTERM', shutdown);\nprocess.on('SIGINT', shutdown);\nlines.on('close', shutdown);";

// 终端 broker 相关产物的沙箱目录：broker wrapper 与 ZDOTDIR 垫片都放这里（Host/Agent 与
// Main 的 uid 不同，用户 home 下的脚本可能不可执行）。
const OHOS_TERMINAL_SANDBOX_DIR = "/data/storage/el2/base/files/zcode-terminal";
// Agent Bash 的 wrapper 产物：`zsh` 是 /bin/sh 启动器，`zsh.js` 是同目录的 Node body。
const OHOS_TERMINAL_WRAPPER_NAME = "zsh";
const OHOS_TERMINAL_WRAPPER_BODY_NAME = "zsh.js";

export function shouldAttachOhosTerminalBroker(): boolean {
  if (!isOhosRuntime()) return false;
  return !isOhosEmulatorRuntime();
}

// 终端 broker 的 Node 运行时候选按「CLT 根下的 node → PATH 上的 node」排列，
// 解析规则见 desktopOhosTerminalNodeRuntime.ts（impl-03 §9、impl-07）：CLT 根来自 env 的
// DEVECO_CLI_CLT_PATH → env 的 COMMAND_LINE_TOOL_PATH → 登录 shell 快照文件里的
// DEVECO_CLI_CLT_PATH。快照是用户环境的唯一来源（impl-03 §6），冷启动阶段 main 的 env 里
// 还没有这两个变量时按快照文件解析即可，不必等下一次启动。
// 应用内 HOME 是应用沙箱，用户自装 CLT 在真实 home，因此 home 下的目录布局不是解析来源；
// 取不到时按「未安装」处理，由调用方报出补法（set DEVECO_CLI_CLT_PATH）。

interface PreparedTerminalShell {
  dataRoot: string;
  brokerDir: string;
  portFile: string;
  wrapperPath: string;
}

let preparedShell: PreparedTerminalShell | undefined;

/** Node body：连 broker 的 exec 通道，把最后一个 argv 当命令发出去。 */
export function buildOhosTerminalWrapperBody(portFile: string): string {
  const lines = [
    'const fs = require("node:fs");',
    'const net = require("node:net");',
    "const command = process.argv.length > 2 ? process.argv[process.argv.length - 1] : '';",
    "let port = 0;",
    "for (let attempt = 0; attempt < 50 && !port; attempt += 1) {",
    "  try { port = Number(fs.readFileSync(" +
      JSON.stringify(portFile) +
      ", 'utf8').trim()); } catch { /* broker 启动中 */ }",
    "  if (!port) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);",
    "}",
    "if (!port) { process.stderr.write('zsh broker port unavailable\\n'); process.exit(127); }",
    "const socket = net.connect(port, '127.0.0.1');",
    "let buffer = '';",
    "socket.on('connect', () => socket.write(JSON.stringify({ type: 'exec', command, cwd: process.cwd(), env: process.env }) + '\\n'));",
    "socket.on('data', (chunk) => {",
    "  buffer += chunk.toString();",
    "  let index = buffer.indexOf('\\n');",
    "  while (index >= 0) {",
    "    const line = buffer.slice(0, index);",
    "    buffer = buffer.slice(index + 1);",
    "    try {",
    "      const message = JSON.parse(line);",
    "      if (message.type === 'data') process.stdout.write(message.data);",
    "      else if (message.type === 'exit') { socket.end(); process.exit(typeof message.code === 'number' ? message.code : 0); }",
    "    } catch { /* ignore */ }",
    "    index = buffer.indexOf('\\n');",
    "  }",
    "});",
    "socket.on('error', () => process.exit(127));",
    "",
  ];
  return lines.join("\n");
}

/**
 * Agent Bash 的 wrapper 启动器（impl-03 §9）：`#!/bin/sh`，只做两件事——运行时解析 Node 运行时、
 * 把全部 argv 原样透传给同目录的 `zsh.js`。
 *
 * 解释器固定 `/bin/sh`：agent 视图里 `/bin/sh` 存在且可执行，`/usr/bin/env` 不可靠。
 * 启动器不写死任何路径：每次执行都按当前环境重新解析 Node，CLT 升级或移动后 Agent Bash
 * 下一次执行即可恢复，不需要重启应用。
 */
export function buildOhosTerminalWrapperLauncher(): string {
  return [
    "#!/bin/sh",
    "# ZCodeX 生成（可安全删除，下次启动重建）：OHOS Agent Bash 的终端 wrapper 启动器（impl-03 §9）。",
    "# 只做两件事：运行时解析 Node 运行时、把 argv 原样透传给同目录的 zsh.js。",
    "# argv 契约：最后一个 argv 是要执行的命令，全部 argv 原样透传。",
    "",
    "set -u",
    "set -f",
    "",
    "# 最后一个位置参数 = 命令（zsh.js 按同一契约取最后一个 argv）。",
    'last=""',
    "for last; do :; done",
    "",
    "# 不可执行候选的记录（路径 + 平台给的真实原因），用于最终报错。",
    'NODE_REJECTED=""',
    "",
    "reject_node() {",
    '  reject_path="$1"',
    '  reject_reason="$2"',
    '  if [ -z "$NODE_REJECTED" ]; then',
    '    NODE_REJECTED="$reject_path ($reject_reason)"',
    "  else",
    '    NODE_REJECTED="$NODE_REJECTED; $reject_path ($reject_reason)"',
    "  fi",
    "}",
    "",
    "# 真实 exec 试跑：候选要能真的起进程才算可执行。执行位不作为判据——平台按签名或",
    "# 脚本形态拒绝 exec 时执行位照样是 0755。试跑失败时记下平台给的真实原因。",
    "try_node() {",
    '  trial_candidate="$1"',
    '  [ -f "$trial_candidate" ] || return 1',
    '  trial_output="$("$trial_candidate" --version 2>&1)"',
    "  trial_status=$?",
    '  if [ "$trial_status" -eq 0 ]; then',
    '    NODE="$trial_candidate"',
    "    return 0",
    "  fi",
    '  trial_reason="$trial_output"',
    '  [ -n "$trial_reason" ] || trial_reason="exit $trial_status"',
    '  reject_node "$trial_candidate" "$trial_reason"',
    "  return 1",
    "}",
    "",
    "# CLT 根下的 Node：tool/node/bin/node → node/bin/node。",
    "node_from_clt_root() {",
    '  root="$1"',
    '  for candidate in "$root/tool/node/bin/node" "$root/node/bin/node"; do',
    '    if [ -f "$candidate" ]; then',
    '      echo "$candidate"',
    "      return 0",
    "    fi",
    "  done",
    "  return 1",
    "}",
    "",
    "# 从 PATH 上的工具反推 CLT 根：hdc 在 <root>/sdk/default/openharmony/toolchains，",
    "# ohpm 在 <root>/ohpm/bin，hvigorw 在 <root>/hvigor/bin。",
    "clt_root_from_tool() {",
    '  tool_path="$1"',
    '  tool_dir="${tool_path%/*}"',
    '  case "$tool_dir" in',
    '    */sdk/default/openharmony/toolchains) echo "${tool_dir%/sdk/default/openharmony/toolchains}" ;;',
    '    */ohpm/bin) echo "${tool_dir%/ohpm/bin}" ;;',
    '    */hvigor/bin) echo "${tool_dir%/hvigor/bin}" ;;',
    "    *) return 1 ;;",
    "  esac",
    "  return 0",
    "}",
    "",
    "# 五项校验确认反推出的根确实是 CLT 根。",
    "clt_root_is_valid() {",
    '  root="$1"',
    '  [ -f "$root/node/bin/node" ] || return 1',
    '  [ -f "$root/ohpm/bin/pm-cli.js" ] || return 1',
    '  [ -f "$root/hvigor/bin/hvigorw.js" ] || return 1',
    '  [ -f "$root/sdk/default/openharmony/toolchains/hdc" ] || return 1',
    '  [ -d "$root/sdk" ] || return 1',
    "  return 0",
    "}",
    "",
    'NODE=""',
    "",
    "# 1) DEVECO_CLI_CLT_PATH → 2) COMMAND_LINE_TOOL_PATH。",
    'for clt_root in "${DEVECO_CLI_CLT_PATH:-}" "${COMMAND_LINE_TOOL_PATH:-}"; do',
    '  [ -n "$clt_root" ] || continue',
    '  clt_node="$(node_from_clt_root "$clt_root")" || continue',
    '  try_node "$clt_node" && break',
    "done",
    "",
    "# 3) 按 PATH 上的 hdc/ohpm/hvigorw 反推 CLT 根（跳过应用自己的桥目录与沙箱目录）。",
    'if [ -z "$NODE" ]; then',
    "  IFS=:",
    "  for dir in ${PATH:-}; do",
    '    case "$dir" in',
    "      */.zcode/bridge/*|*/data/storage/*) continue ;;",
    "    esac",
    "    for tool in hdc ohpm hvigorw; do",
    '      [ -x "$dir/$tool" ] || continue',
    '      clt_root="$(clt_root_from_tool "$dir/$tool")" || continue',
    '      [ -n "$clt_root" ] || continue',
    '      clt_root_is_valid "$clt_root" || continue',
    '      clt_node="$(node_from_clt_root "$clt_root")" || continue',
    '      try_node "$clt_node" && break',
    "    done",
    '    [ -n "$NODE" ] && break',
    "  done",
    "  unset IFS",
    "fi",
    "",
    "# 4) PATH 上逐目录找 node（同样按真实 exec 试跑判定可执行）。",
    'if [ -z "$NODE" ]; then',
    "  IFS=:",
    "  for dir in ${PATH:-}; do",
    '    [ -f "$dir/node" ] || continue',
    '    try_node "$dir/node" && break',
    "  done",
    "  unset IFS",
    "fi",
    "",
    'if [ -z "$NODE" ]; then',
    '  if [ -n "$NODE_REJECTED" ]; then',
    '    echo "zcode terminal wrapper: node runtime exists but is not executable: $NODE_REJECTED" >&2',
    "  else",
    '    echo "zcode terminal wrapper: node runtime not found (set DEVECO_CLI_CLT_PATH or COMMAND_LINE_TOOL_PATH to the command line tools root)" >&2',
    "  fi",
    '  echo "zcode terminal wrapper: command: $last" >&2',
    "  exit 127",
    "fi",
    "",
    "# zsh.js 与启动器同目录；dirname 不可用时退回纯 shell 推导。",
    'script_dir="$(dirname "$0" 2>/dev/null)"',
    'if [ -z "$script_dir" ] || [ "$script_dir" = "." ]; then',
    '  script_dir="${0%/*}"',
    '  [ "$script_dir" = "$0" ] && script_dir="."',
    "fi",
    "",
    'exec "$NODE" "$script_dir/zsh.js" "$@"',
    "",
  ].join("\n");
}

// 单文件 Node wrapper：整个 zsh 里就是 Node body（首行是 node 绝对路径的 shebang）。
const LEGACY_WRAPPER_BODY_MARKER = "const command = process.argv";

/** 两种 wrapper 形态：单文件 Node wrapper；`zsh` 启动器 + 同目录 `zsh.js`。 */
export function isLegacyOhosTerminalWrapper(content: string): boolean {
  return content.startsWith("#!") && content.includes(LEGACY_WRAPPER_BODY_MARKER);
}

function readFileIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// 平台对已存在文件的 chmod 不可靠（impl-04）：删除重建，让创建时的 mode 在 open(2) 时生效。
// 内容一致不重写（幂等）：每次启动按当前环境重建，产物没变时不动文件。
function writeArtifactIfChanged(path: string, content: string, mode: number): boolean {
  try {
    const current = readFileIfPresent(path);
    const needsExecutable = (mode & 0o111) !== 0;
    if (current === content && (!needsExecutable || isExecutableFile(path))) return true;
    rmSync(path, { force: true });
    writeFileSync(path, content, { mode });
    return true;
  } catch {
    return false;
  }
}

export interface OhosTerminalWrapperArtifacts {
  /** wrapper 所在目录（应用沙箱）。 */
  sandboxDir: string;
  /** broker 端口文件：Node body 按它连 broker 的 exec 通道。 */
  portFile: string;
}

/**
 * 写出 Agent Bash 的 wrapper 产物：`zsh`（/bin/sh 启动器，运行时解析 Node）与同目录 `zsh.js`
 * （Node body）。两个文件按内容比对重建（一致不重写）；单个 `zsh` 的形态被识别并清掉后按新形态
 * 重建。写不出来时返回 undefined，调用方因此不设 Agent Bash 的 SHELL。
 */
export function ensureOhosTerminalWrapperArtifacts(
  options: OhosTerminalWrapperArtifacts,
): string | undefined {
  const { sandboxDir, portFile } = options;
  const wrapperPath = join(sandboxDir, OHOS_TERMINAL_WRAPPER_NAME);
  const bodyPath = join(sandboxDir, OHOS_TERMINAL_WRAPPER_BODY_NAME);
  try {
    mkdirSync(sandboxDir, { recursive: true });
  } catch {
    return undefined;
  }
  const existing = readFileIfPresent(wrapperPath);
  if (existing !== undefined && isLegacyOhosTerminalWrapper(existing)) {
    rmSync(wrapperPath, { force: true });
  }
  if (!writeArtifactIfChanged(wrapperPath, buildOhosTerminalWrapperLauncher(), 0o755)) {
    return undefined;
  }
  if (!writeArtifactIfChanged(bodyPath, buildOhosTerminalWrapperBody(portFile), 0o644)) {
    return undefined;
  }
  return wrapperPath;
}

// Host fork 之前调用：把 Agent Bash 的 SHELL 指向 wrapper（wrapper 再连 broker 的 zsh）。
export function prepareOhosAgentShell(): string | undefined {
  if (!shouldAttachOhosTerminalBroker()) return undefined;
  if (preparedShell) return preparedShell.wrapperPath;
  // wrapper 的 Node 由启动器在每次执行时自行解析（同一套候选顺序 + 真实 exec 试跑）；
  // 这里只判断「有没有候选」——一个都没有时不装 wrapper，Agent Bash 保持默认 shell。
  if (collectOhosTerminalNodeCandidates().length === 0) return undefined;
  const dataRoot =
    process.env.ZCODE_DATA_ROOT_DIR?.trim() ||
    join(process.env.HOME?.trim() || "/data/storage/el2/base/files", ".zcode");
  // Host/Agent 与 Main 的 uid 不同，用户 home 下的 wrapper 可能不可执行；
  // 放到应用沙箱（同 bundle 共享）保证 Agent Bash 能 exec。
  const sandboxDir = OHOS_TERMINAL_SANDBOX_DIR;
  const portFile = join(sandboxDir, "broker-port.txt");
  // wrapper 产物与具体 Node 路径无关：启动器在每次执行时按当前环境解析 Node。
  const wrapperPath = ensureOhosTerminalWrapperArtifacts({ sandboxDir, portFile });
  if (!wrapperPath) return undefined;
  preparedShell = {
    dataRoot,
    brokerDir: join(dataRoot, "terminal"),
    portFile,
    wrapperPath,
  };
  process.env.ZCODE_OHOS_AGENT_SHELL = wrapperPath;
  return wrapperPath;
}

// 应用内终端的 PATH 钉扎（impl-07）：垫片写到与 broker wrapper 同级的沙箱目录，经 broker
// 进程 env 下发。开关关闭、桥目录不存在或写不出来时返回 undefined——broker 不设 ZDOTDIR，
// 终端保持用户 rc 的原样 PATH，启动不被阻断。
function prepareOhosTerminalZdotdir(logger: BrokerDependencies["logger"]): string | undefined {
  if (!isOhosTerminalPathPinEnabled()) return undefined;
  const shimDir = ensureOhosTerminalZdotdirShim({
    shimDir: join(OHOS_TERMINAL_SANDBOX_DIR, "zdotdir"),
    bridgeBinDir: ohosSshWrapperBinDir(OHOS_SANDBOX_FILES),
  });
  if (!shimDir) {
    logger.warn("[ohos-terminal] zdotdir shim unavailable; terminal keeps the user PATH");
  }
  return shimDir;
}

/** spawn 失败的原因：平台给的错误码 + 描述（例：EACCES: spawn /path EACCES）。 */
function describeSpawnError(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    const message = (error as { message?: unknown }).message;
    if (typeof code === "string" && typeof message === "string") return code + ": " + message;
    if (typeof code === "string") return code;
    if (typeof message === "string") return message;
  }
  return String(error);
}

/** broker 不可用时的兜底文案前缀。 */
const BROKER_RUNTIME_UNAVAILABLE = "OHOS terminal broker runtime unavailable";

export function attachOhosTerminalBroker(
  port: MessagePortMain,
  dependencies: BrokerDependencies,
): () => void {
  const logger = dependencies.logger;
  let child: ChildProcessWithoutNullStreams | undefined;
  let disposed = false;
  let state: "starting" | "ready" | "unavailable" = "starting";
  let unavailableReason = BROKER_RUNTIME_UNAVAILABLE + " (CLT Node not found)";
  const queued: OhosPtyHostToMainMessage[] = [];
  const rejected: OhosTerminalNodeRejection[] = [];

  const postSpawnFailed = (requestId: string, message: string): void => {
    try {
      port.postMessage({ type: "ohos-pty/spawn-failed", requestId, message });
    } catch {
      // 端口已关闭（Host 已退出）：没有接收方，无需再报错。
    }
  };

  // broker 不可用：把 spawn 请求明确拒掉，终端提示失败而不是静默挂起。Host 仍是终端
  // 服务所有者，不因 broker 起不来而退出。
  const markUnavailable = (reason: string): void => {
    if (state === "unavailable") return;
    state = "unavailable";
    unavailableReason = reason;
    logger.error("[ohos-terminal] " + reason);
    for (const message of queued.splice(0)) {
      if (message.type === "ohos-pty/spawn") postSpawnFailed(message.requestId, reason);
    }
  };

  port.on("message", (event: Electron.MessageEvent) => {
    const message = event.data as OhosPtyHostToMainMessage;
    if (state === "unavailable") {
      if (message.type === "ohos-pty/spawn") postSpawnFailed(message.requestId, unavailableReason);
      return;
    }
    // broker 还没起来时先排队：候选试跑是异步的，终端请求不能丢。
    if (state === "starting") {
      queued.push(message);
      return;
    }
    if (child && !child.stdin.destroyed) child.stdin.write(JSON.stringify(message) + "\n");
  });
  port.start();

  const dispose = (): void => {
    disposed = true;
    try {
      child?.stdin.end();
    } catch {
      // 已退出
    }
    try {
      child?.kill("SIGTERM");
    } catch {
      // 已退出
    }
  };

  const dataRoot =
    preparedShell?.dataRoot ??
    (process.env.ZCODE_DATA_ROOT_DIR?.trim() ||
      join(process.env.HOME?.trim() || "/data/storage/el2/base/files", ".zcode"));
  const brokerDir = preparedShell?.brokerDir ?? join(dataRoot, "terminal");
  const brokerPath = join(brokerDir, "ohos-terminal-broker.mjs");
  try {
    mkdirSync(brokerDir, { recursive: true });
    writeFileSync(brokerPath, BROKER_SOURCE, "utf8");
  } catch (error) {
    logger.error("[ohos-terminal] cannot write broker script", error);
    markUnavailable("OHOS terminal broker unavailable (cannot write broker script)");
    return dispose;
  }
  const zdotdirShim = prepareOhosTerminalZdotdir(logger);
  const brokerEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    ZCODE_OHOS_RUNTIME: "1",
    ...(preparedShell ? { ZCODE_TERMINAL_PORT_FILE: preparedShell.portFile } : {}),
    ...(zdotdirShim ? { [OHOS_TERMINAL_ZDOTDIR_ENV_KEY]: zdotdirShim } : {}),
  };

  const candidates = collectOhosTerminalNodeCandidates();
  if (candidates.length === 0) {
    logger.error(
      "[ohos-terminal] CLT Node not found; terminal broker unavailable (set DEVECO_CLI_CLT_PATH)",
    );
    // 没有运行时也不回退 Main zsh：把 spawn 明确拒掉，终端提示失败而不是静默挂起。
    markUnavailable(BROKER_RUNTIME_UNAVAILABLE + " (CLT Node not found)");
    return dispose;
  }

  // 候选逐个真实 exec 试跑（impl-03 §9）：'spawn' 事件才算真正起进程；'error' 事件带平台
  // 给的真实原因（EACCES 等），据此判为不可执行并回退到下一个候选。每次 spawn 都挂了
  // 'error' 监听，失败只转成日志与状态，不冒泡成主进程未捕获异常。
  const startCandidate = (index: number): void => {
    if (disposed) return;
    const nodePath = candidates[index];
    if (!nodePath) {
      markUnavailable(
        BROKER_RUNTIME_UNAVAILABLE + " (" + describeOhosTerminalNodeRejections(rejected) + ")",
      );
      return;
    }
    let broker: ChildProcessWithoutNullStreams;
    try {
      broker = spawn(nodePath, [brokerPath], {
        cwd: dataRoot,
        env: brokerEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      const reason = describeSpawnError(error);
      rejected.push({ path: nodePath, reason });
      logger.warn("[ohos-terminal] node runtime is not executable: " + nodePath + " (" + reason + ")");
      startCandidate(index + 1);
      return;
    }
    child = broker;
    let started = false;
    broker.on("error", (error) => {
      if (started) {
        logger.error("[ohos-terminal] broker process error", error);
        markUnavailable(
          "OHOS terminal broker unavailable (broker process error: " + describeSpawnError(error) + ")",
        );
        return;
      }
      const reason = describeSpawnError(error);
      rejected.push({ path: nodePath, reason });
      logger.warn("[ohos-terminal] node runtime is not executable: " + nodePath + " (" + reason + ")");
      if (child === broker) child = undefined;
      startCandidate(index + 1);
    });
    broker.on("spawn", () => {
      started = true;
      state = "ready";
      logger.info(
        "[ohos-terminal] broker started pid=" +
          String(broker.pid) +
          " node=" +
          nodePath +
          " zdotdir=" +
          (zdotdirShim ?? "(none)"),
      );
      for (const message of queued.splice(0)) {
        if (!broker.stdin.destroyed) broker.stdin.write(JSON.stringify(message) + "\n");
      }
    });
    broker.stderr.on("data", (chunk: Buffer) => {
      logger.warn("[ohos-terminal] broker stderr: " + chunk.toString().trim());
    });
    // stdin 写失败（broker 已退出）转成日志，不冒泡成未捕获异常。
    broker.stdin.on("error", () => undefined);
    let buffer = "";
    broker.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim().length > 0) {
          try {
            port.postMessage(JSON.parse(line) as OhosPtyMainToHostMessage);
          } catch {
            // 端口已关闭（Host 已退出）或消息不是合法 JSON：都不冒泡成未捕获异常。
            logger.warn("[ohos-terminal] invalid broker message");
          }
        }
        index = buffer.indexOf("\n");
      }
    });
    broker.on("exit", (code) => {
      logger.warn("[ohos-terminal] broker exited code=" + String(code ?? -1));
      if (started) {
        markUnavailable(
          "OHOS terminal broker unavailable (broker exited, code=" + String(code ?? -1) + ")",
        );
      }
    });
  };
  startCandidate(0);
  return dispose;
}
