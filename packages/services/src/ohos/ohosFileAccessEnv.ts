// OHOS 文件访问面快照（specs/ohos-port/impl/impl-04）：agent 侧自取的两个授权位。
//
// 为什么在 agent spawn env 的构造处取值，而不是等 main 注入后继承：
// host 进程由 appspawn 拉起，不继承 main 的 env（utilityProcess.fork 的 env 传不进去，
// 见 packages/desktop/src/host/index.ts 顶部注释与 impl-04 §6），main 启动时注入的两个
// 快照到不了 host，随后的 agent 与 agent Bash 更读不到。而 skill 教给 agent 的判定配方
// 就是读这两个 env，取不到值就无从判断能不能读用户目录。
//
// 取值来源是平台事实本身，与 main 读的是同一份事实：
//   - 全盘增强位（ACCESS_USER_FULL_DISK）：ArkTS 写的授权桥文件，与 main 侧同一份文件；
//   - 用户目录位：判据是真实 home 实际可读（services 的 isOhosUserFileAccessEnabled）。
//
// 取值语义：用户目录位是会话级快照（判据是真实 home 实际可读，运行期间不变）；全盘增强位
// 在每次工具子进程 spawn 时现读桥文件——桥文件读不到就保留继承来的值（未知 ≠ 未授权）。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildOhosFileAccessEnvSnapshot, isOhosRuntime } from "@zcode/shared";
import { OHOS_SANDBOX_FILES } from "./ohosDevDataRoot.js";
import { isOhosUserFileAccessEnabled } from "./ohosUserShellEnv.js";

/**
 * ArkTS 写的全盘授权桥文件名。与 desktop 侧 OHOS_BRIDGE_PATHS.fullDiskAccessState
 * 指向同一个文件（契约由 packages/desktop/test/ohosBridgePathsContract.test.ts 钉住）。
 */
export const OHOS_FULL_DISK_ACCESS_STATE_FILENAME = "full-disk-access.json";

/**
 * 桥文件候选路径：ArkTS 的 context.filesDir 是 haps 形态
 * （/data/storage/el2/base/haps/zcode/files），应用沙箱 base 是扁平形态
 * （/data/storage/el2/base/files），两个都覆盖（同 share-inbox / device-profile 的候选推导）。
 */
export function resolveOhosFullDiskAccessStatePaths(
  sandboxBase: string = OHOS_SANDBOX_FILES,
): string[] {
  const base = sandboxBase.replace(/\/+$/, "");
  const hapsPath = join(
    base.replace(/\/files$/, ""),
    "haps",
    "zcode",
    "files",
    OHOS_FULL_DISK_ACCESS_STATE_FILENAME,
  );
  const flatPath = join(base, OHOS_FULL_DISK_ACCESS_STATE_FILENAME);
  return hapsPath === flatPath ? [hapsPath] : [hapsPath, flatPath];
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * 全盘增强授权位：读 ArkTS 写的桥文件。桥文件未写或损坏时按未授权处理
 * （与 main 侧 readOhosFullDiskAccessGrantedSync 同一判据）。
 */
export function readOhosFullDiskAccessGrantedSync(
  sandboxBase: string = OHOS_SANDBOX_FILES,
): boolean {
  for (const path of resolveOhosFullDiskAccessStatePaths(sandboxBase)) {
    const parsed = readJsonFile(path);
    if (!parsed || typeof parsed !== "object") {
      continue;
    }
    const granted = (parsed as { granted?: unknown }).granted;
    if (typeof granted === "boolean") {
      return granted;
    }
  }
  return false;
}

/**
 * agent 可见的两个文件访问面快照。非 OHOS 平台返回空对象（该平台没有这两个键）。
 *
 * platform 用默认参数注入：运行期判定不得直接读宿主平台标识，否则宿主换了二进制就整层
 * 失效（impl-11 平台身份守卫）；这里保持可测、可注入。形参放在末位，已有调用方不改。
 */
export function resolveOhosFileAccessEnvSnapshot(
  env: NodeJS.ProcessEnv = process.env,
  sandboxBase: string = OHOS_SANDBOX_FILES,
  platform: NodeJS.Platform | string = process.platform,
): Record<string, string> {
  if (!isOhosRuntime(platform, env)) {
    return {};
  }
  return buildOhosFileAccessEnvSnapshot({
    fullDiskAccessGranted: readOhosFullDiskAccessGrantedSync(sandboxBase),
    // 桥文件路径随快照下发：agent 侧每次工具子进程 spawn 现场读它，全盘位不冻结在会话创建时。
    fullDiskAccessStateFile: resolveOhosFullDiskAccessStatePaths(sandboxBase)[0],
    userFileAccessEnabled: isOhosUserFileAccessEnabled(env),
  });
}
