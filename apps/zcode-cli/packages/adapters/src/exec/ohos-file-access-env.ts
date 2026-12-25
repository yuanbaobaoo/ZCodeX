import { readFileSync } from "node:fs";
import {
  isOhosRuntime,
  ZCODE_OHOS_FULL_DISK_ACCESS_ENV_KEY,
  ZCODE_OHOS_FULL_DISK_ACCESS_STATE_FILE_ENV_KEY,
} from "@zcode/shared";

/**
 * OHOS：每次工具子进程 spawn 前现场读一次全盘授权桥文件（impl-04）。
 *
 * 全盘增强位是「用户公共路径免弹窗」的授权投影，会在应用运行期间变化。agent spawn env
 * 里的会话级快照会把「会话创建时桥文件还没落盘」冻结成整场未授权；现场读一次就没有
 * 这个问题。桥文件读不到（还没写/损坏）时保留继承来的值——「还没写」不等于「未授权」。
 */
export function applyOhosFileAccessEnv(
  env: Record<string, string | undefined>,
  options: { platform?: string; readFile?: (path: string) => string } = {},
): void {
  const platform = options.platform ?? process.platform;
  if (!isOhosRuntime(platform, env)) return;
  const statePath = env[ZCODE_OHOS_FULL_DISK_ACCESS_STATE_FILE_ENV_KEY]?.trim();
  if (!statePath) return;
  const readFile = options.readFile ?? ((path: string): string => readFileSync(path, "utf8"));
  let granted: unknown;
  try {
    const parsed: unknown = JSON.parse(readFile(statePath));
    granted = (parsed as { granted?: unknown } | undefined)?.granted;
  } catch {
    return;
  }
  if (typeof granted !== "boolean") return;
  env[ZCODE_OHOS_FULL_DISK_ACCESS_ENV_KEY] = granted ? "1" : "0";
}
