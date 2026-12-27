import { existsSync } from "node:fs";
import { OHOS_BROKER_EXEC_SHELL_ID, OHOS_BROKER_PORT_FILE } from "@zcode/shared/ohos-spawn-compat";
import type { ExecutionShellSelection } from "@zcode/contracts";

// OHOS Agent Bash 的 shell 选择（impl-03 §9）：`ZCODE_OHOS_AGENT_SHELL` 是 broker exec 通道的
// 虚拟 shell 标识，不是文件路径。env 可能被 CLI 的 sanitize 丢掉，此时以 broker 端口文件存在为准。
export function resolveOhosBrokerShellSelection(
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean = existsSync,
): ExecutionShellSelection | undefined {
  const agentShellEnv = env.ZCODE_OHOS_AGENT_SHELL?.trim();
  const useBrokerShell =
    agentShellEnv === OHOS_BROKER_EXEC_SHELL_ID ||
    (agentShellEnv === undefined && exists(OHOS_BROKER_PORT_FILE));
  if (!useBrokerShell) return undefined;
  return {
    id: OHOS_BROKER_EXEC_SHELL_ID,
    label: "zsh (OHOS terminal broker)",
    path: OHOS_BROKER_EXEC_SHELL_ID,
    dialect: "posix",
    source: "auto-detected",
    display: { name: "zsh" },
  };
}
