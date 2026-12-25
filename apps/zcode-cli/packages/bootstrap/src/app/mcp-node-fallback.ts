import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "@zcode/contracts";
import { isOhosRuntime } from "@zcode/shared";
import { createMcpNodeFallbackProvider, type McpNodeFallbackProvider } from "@zcode/adapters/mcp";
import { bundleBaseDirs } from "./bundled-plugins.js";

/** 随包 npm 相对 zcode.cjs 的位置；与 desktop prepare:agent-bundle 的 staging 目录同一约定。 */
const BUNDLED_NPM_RELATIVE_SEGMENTS = ["node-runtime", "npm"] as const;

export interface McpNodeFallbackRuntime {
  /** 入口文件目录、bundle 自身目录（按优先级）。 */
  baseDirs: readonly string[];
  /** `process.versions.electron`；undefined 表示 agent 不在 Electron Node 上运行。 */
  electronVersion: string | undefined;
  execPath: string;
}

export interface ResolveMcpNodeFallbackProviderOptions {
  cliStorageRoot: string;
  logger?: Logger;
  /** 测试注入；缺省读取当前进程。 */
  runtime?: McpNodeFallbackRuntime;
}

/**
 * 只有 agent 自己跑在 Electron Node（桌面）上时才提供 fallback：纯 Node CLI、SEA 与远端
 * 不需要它，远端沿用 prependRunningNodeDirectory。规格见 docs/design/v2/mcp-node-fallback.md。
 */
export function resolveMcpNodeFallbackProvider(
  options: ResolveMcpNodeFallbackProviderOptions,
): McpNodeFallbackProvider | undefined {
  const runtime = options.runtime ?? currentRuntime();
  if (!runtime.electronVersion) return undefined;
  return {
    resolve: async () => {
      const probe = await probeOhosSpawnableNode({ fallbackExecPath: runtime.execPath });
      if (!probe.execPath) {
        // 没有可执行的 node：不给 MCP 子进程塞 electron stub——那会把失败报成误导性的
        // `spawn …/electron EACCES`。退回「用户自己 PATH 里的 node」，失败原因见探测日志。
        return undefined;
      }
      return createMcpNodeFallbackProvider({
        execPath: probe.execPath,
        logger: options.logger,
        npmRootCandidates: bundledNpmRootCandidates(runtime.baseDirs),
        storageRoot: options.cliStorageRoot,
      }).resolve();
    },
  };
}

export function bundledNpmRootCandidates(baseDirs: readonly string[]): string[] {
  return [...new Set(baseDirs.map((dir) => join(dir, ...BUNDLED_NPM_RELATIVE_SEGMENTS)))];
}

function currentRuntime(): McpNodeFallbackRuntime {
  return {
    baseDirs: bundleBaseDirs(),
    electronVersion: process.versions.electron,
    execPath: process.execPath,
  };
}

// OHOS 真机（impl-04/impl-07）：bundle 树 ELF 一律无执行位，子进程 execve process.execPath
// （electron stub）必 EACCES，官方 stdio MCP server 因此全部 spawn 失败。真机唯一可执行
// 的 node 来自用户环境（已在 PATH），候选顺序：显式 env > PATH。
//
// 判定方式是真实 exec 试跑，不是看执行位：包管理器装的 wrapper 脚本带执行位但不是 ELF，
// 平台按脚本拒绝 exec（EACCES）。只看 X_OK 会选中这种文件，再去 spawn 才失败，错误报成
// 「spawn …/electron EACCES」——真实原因是那个候选文件不可执行。
// home 下的目录布局不是解析来源。结果按进程缓存；非 ohos 平台原样返回。

/** 探测判定失败的候选。 */
export interface OhosSpawnableNodeRejection {
  /** 候选路径。 */
  path: string;
  /** 不可用的原因（平台错误码或判定描述）。 */
  reason: string;
}

/** 可执行 node 的探测结果。 */
export interface OhosSpawnableNodeProbe {
  /** 可直接 spawn 的 node 路径；没有可用候选时为 undefined。 */
  execPath?: string;
  /** 存在但不可用的候选及原因。 */
  rejected: OhosSpawnableNodeRejection[];
}

export interface ProbeOhosSpawnableNodeOptions {
  /** 非 OHOS 平台直接作为结果返回（不探测、不 spawn）。 */
  fallbackExecPath: string;
  env?: NodeJS.ProcessEnv;
  platform?: string;
}

const PROBE_TIMEOUT_MS = 5_000;

interface NodeExecTrial {
  ok: boolean;
  /** 候选文件是否存在：不存在不算「存在但不可执行」。 */
  exists: boolean;
  reason?: string;
}

function describeError(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    const message = (error as { message?: unknown }).message;
    if (typeof code === "string" && typeof message === "string") return `${code}: ${message}`;
    if (typeof code === "string") return code;
    if (typeof message === "string") return message;
  }
  return String(error);
}

/**
 * 真实 exec 试跑：候选要能真的起进程才算可执行。
 *
 * 先做基础门（常规文件 + 执行位），再用一次 `node --version` 的 spawn 判定：能起进程
 * 就是平台允许 exec，`error` 事件带的就是平台给的真实原因（EACCES / ENOENT …）。
 */
async function trialExecNode(path: string): Promise<NodeExecTrial> {
  try {
    if (!statSync(path).isFile()) return { exists: true, ok: false, reason: "not a regular file" };
  } catch (error) {
    return { exists: false, ok: false, reason: describeError(error) };
  }
  try {
    accessSync(path, constants.X_OK);
  } catch (error) {
    return { exists: true, ok: false, reason: describeError(error) };
  }
  return new Promise<NodeExecTrial>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (trial: NodeExecTrial): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(trial);
    };
    let child;
    try {
      child = spawn(path, ["--version"], { stdio: "ignore" });
    } catch (error) {
      finish({ exists: true, ok: false, reason: describeError(error) });
      return;
    }
    child.once("error", (error: Error) => {
      finish({ exists: true, ok: false, reason: describeError(error) });
    });
    child.once("spawn", () => {
      child.kill("SIGKILL");
      finish({ exists: true, ok: true });
    });
    timer = setTimeout(() => {
      finish({ exists: true, ok: false, reason: "exec trial timed out" });
    }, PROBE_TIMEOUT_MS);
    timer.unref?.();
  });
}

function collectOhosSpawnableNodeCandidates(env: NodeJS.ProcessEnv): string[] {
  const candidates: string[] = [];
  const explicit = env.ZCODE_OHOS_SPAWNABLE_NODE?.trim();
  if (explicit) candidates.push(explicit);
  for (const dir of (env.PATH ?? "").split(":").filter(Boolean)) {
    candidates.push(join(dir, "node"));
  }
  return [...new Set(candidates)];
}

let cachedOhosSpawnableNodeProbe: Promise<OhosSpawnableNodeProbe> | undefined;

/**
 * 探测可 spawn 的 node（OHOS）：真实 exec 试跑，结果按进程缓存。
 *
 * 非 OHOS 平台不探测也不 spawn，直接返回调用方的运行时路径。
 */
export function probeOhosSpawnableNode(
  options: ProbeOhosSpawnableNodeOptions,
): Promise<OhosSpawnableNodeProbe> {
  cachedOhosSpawnableNodeProbe ??= runOhosSpawnableNodeProbe(options);
  return cachedOhosSpawnableNodeProbe;
}

async function runOhosSpawnableNodeProbe(
  options: ProbeOhosSpawnableNodeOptions,
): Promise<OhosSpawnableNodeProbe> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (!isOhosRuntime(platform, env)) {
    return { execPath: options.fallbackExecPath, rejected: [] };
  }
  const rejected: OhosSpawnableNodeRejection[] = [];
  for (const candidate of collectOhosSpawnableNodeCandidates(env)) {
    const trial = await trialExecNode(candidate);
    if (trial.ok) return { execPath: candidate, rejected };
    if (trial.exists) rejected.push({ path: candidate, reason: trial.reason ?? "not executable" });
  }
  if (rejected.length > 0) {
    console.error(
      `[ohos-node] no executable node runtime: ${rejected
        .map((entry) => `${entry.path} exists but is not executable (${entry.reason})`)
        .join("; ")}`,
    );
  }
  return { rejected };
}

/** 探测结果的诊断文案：存在但不可执行时点名候选与原因。 */
export function describeOhosSpawnableNodeProbe(probe: OhosSpawnableNodeProbe): string {
  if (probe.execPath) return `spawnable node: ${probe.execPath}`;
  if (probe.rejected.length === 0) {
    return "no node runtime found (ZCODE_OHOS_SPAWNABLE_NODE unset, no node in PATH)";
  }
  return probe.rejected
    .map((entry) => `node runtime exists but is not executable: ${entry.path} (${entry.reason})`)
    .join("; ");
}

/**
 * 可 spawn 的 node 路径；探测不到时为 undefined（调用方据此按「没有可执行 node」处理，
 * 不回落 electron stub）。
 */
export async function resolveOhosSpawnableNodeExecPath(
  execPath: string,
  platform: string = process.platform,
): Promise<string | undefined> {
  const probe = await probeOhosSpawnableNode({ fallbackExecPath: execPath, platform });
  return probe.execPath;
}

/** 测试注入后复位探测缓存。 */
export function resetOhosSpawnableNodeCacheForTest(): void {
  cachedOhosSpawnableNodeProbe = undefined;
}
