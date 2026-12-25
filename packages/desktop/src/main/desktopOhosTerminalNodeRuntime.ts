import { existsSync } from "node:fs";
import { join } from "node:path";
import { OHOS_SANDBOX_FILES } from "@zcode/services/ohos-dev-data-root";
import { loadOhosLoginShellSnapshot } from "@zcode/services/ohos-login-snapshot";

// OHOS 终端 broker 的 Node 运行时来源（impl-03 §9、impl-07）。
//
// 这里只解析「有哪些候选文件」；「能不能真的起进程」由调用方在真实 exec 试跑里判定：
// 执行位（X_OK）不作为判据——平台按签名或脚本形态拒绝 exec 时执行位照样是 0755，
// 只看执行位会选中起不了进程的候选。

/** CLT 根的来源顺序：env 的 DEVECO_CLI_CLT_PATH → env 的 COMMAND_LINE_TOOL_PATH → 登录 shell 快照。 */
export function resolveCltRoots(
  env: NodeJS.ProcessEnv = process.env,
  sandboxBase: string = OHOS_SANDBOX_FILES,
): string[] {
  const snapshot = loadOhosLoginShellSnapshot(sandboxBase);
  return [
    env.DEVECO_CLI_CLT_PATH?.trim(),
    env.COMMAND_LINE_TOOL_PATH?.trim(),
    snapshot?.DEVECO_CLI_CLT_PATH?.trim(),
  ].filter((root): root is string => Boolean(root));
}

/** CLT 根下的 node 形状：tool/node/bin/node → node/bin/node。 */
export function cltNodeCandidates(root: string): string[] {
  return [join(root, "tool", "node", "bin", "node"), join(root, "node", "bin", "node")];
}

/** 存在的 CLT node 候选（按优先级）。 */
export function resolveCltNodeCandidates(
  env: NodeJS.ProcessEnv = process.env,
  sandboxBase: string = OHOS_SANDBOX_FILES,
): string[] {
  const candidates: string[] = [];
  for (const root of resolveCltRoots(env, sandboxBase)) {
    for (const candidate of cltNodeCandidates(root)) {
      if (existsSync(candidate)) candidates.push(candidate);
    }
  }
  return [...new Set(candidates)];
}

/** 第一个存在的 CLT node。 */
export function resolveCltNodePath(
  env: NodeJS.ProcessEnv = process.env,
  sandboxBase: string = OHOS_SANDBOX_FILES,
): string | undefined {
  return resolveCltNodeCandidates(env, sandboxBase)[0];
}

/** PATH 上逐目录的 node 候选（存在的文件）。 */
export function resolvePathNodeCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const candidates: string[] = [];
  for (const dir of (env.PATH ?? "").split(":").filter(Boolean)) {
    const candidate = join(dir, "node");
    if (existsSync(candidate)) candidates.push(candidate);
  }
  return [...new Set(candidates)];
}

/**
 * 终端 broker 的 node 候选全集：CLT 根下的 node → PATH 上的 node。
 *
 * 候选按优先级排列，调用方逐个真实 exec 试跑；不可执行的候选按顺序回退。
 */
export function collectOhosTerminalNodeCandidates(
  env: NodeJS.ProcessEnv = process.env,
  sandboxBase: string = OHOS_SANDBOX_FILES,
): string[] {
  return [
    ...new Set([...resolveCltNodeCandidates(env, sandboxBase), ...resolvePathNodeCandidates(env)]),
  ];
}

/** 候选不可用的记录：路径 + 平台给的真实原因。 */
export interface OhosTerminalNodeRejection {
  /** 候选路径。 */
  path: string;
  /** 不可用的原因（平台错误码 + 描述）。 */
  reason: string;
}

/** 不可用候选的诊断文案：点名候选路径与原因。 */
export function describeOhosTerminalNodeRejections(
  rejected: readonly OhosTerminalNodeRejection[],
): string {
  if (rejected.length === 0) return "no node runtime found";
  return rejected
    .map((entry) => `node runtime exists but is not executable: ${entry.path} (${entry.reason})`)
    .join("; ");
}
