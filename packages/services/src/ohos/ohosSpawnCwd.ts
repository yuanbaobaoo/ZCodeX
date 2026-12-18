import { isOhosRuntime } from "@zcode/shared";
import { OHOS_SANDBOX_FILES } from "./ohosDevDataRoot.js";
import { isOhosRealHomeReadable, resolveOhosRealHome } from "./ohosUserShellEnv.js";

// OHOS 进程 cwd 可能是沙箱根 `/`；登录 shell 的工具链初始化要求 cwd 对 uid 可读（impl-03/impl-04）。
// 真实 home 可读（有全盘权限）时用它，否则用应用沙箱 base——不可读时以它作 cwd 会直接失败。
export function resolveDefaultSpawnCwd(platform: string = process.platform): string {
  if (!isOhosRuntime(platform)) return process.cwd();
  const realHome = resolveOhosRealHome();
  if (realHome && isOhosRealHomeReadable(realHome)) return realHome;
  return OHOS_SANDBOX_FILES;
}
