/*
 * OHOS 系统资产库（Asset Store）访问：addon 加载与条目别名计算（impl-04 D2）。
 *
 * 这个模块刻意不依赖 logger：早期引导在存储目录建不出来时连首个 logger 的 mkdir 都会失败
 * （impl-03 §4）。日志由调用方用自己的通道输出。
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

/**
 * 系统资产库绑定：主密钥经 libasset_ndk.z.so 加密保存，明文不落盘。
 * 打包布局与 zcode_sqlite.node 一致（resfile app 根 + HAP libs），impl-04。
 */
export interface OhosAssetKeyRing {
  get(alias: string): string | null;
  set(alias: string, secret: string): void;
}

const ASSET_KEYRING_FILE = "ohos_asset_keyring.node";
const LAYOUT_CANDIDATES = [
  `/data/storage/el1/bundle/zcode/resources/resfile/resources/app/${ASSET_KEYRING_FILE}`,
  `/data/storage/el1/bundle/zcode/libs/arm64-v8a/${ASSET_KEYRING_FILE}`,
  `/data/storage/el1/bundle/libs/arm64/${ASSET_KEYRING_FILE}`,
] as const;

/** 资产库条目的系统服务名：与桌面钥匙串的按数据根隔离语义一致。 */
export const OHOS_ASSET_KEYRING_SYSTEM_SERVICE = "ZCode Credential Encryption";

let cached: OhosAssetKeyRing | null | undefined;

/** 候选布局（含 dev 原生产物）：加载失败时调用方据此打日志。 */
export function ohosAssetKeyRingCandidates(): string[] {
  return [
    ...LAYOUT_CANDIDATES,
    // dev 直接加载 native 目录产物；未编译时按不可用处理。
    join(import.meta.dirname, "../../../native/ohos-asset-keyring", ASSET_KEYRING_FILE),
  ];
}

/**
 * 加载资产库 addon（无 logger）：onLoaded 把加载到的候选路径交给调用方的日志通道。
 * 组件不可用时返回 undefined，由调用方走私钥文件回退。
 */
export function loadOhosAssetKeyRing(
  onLoaded?: (candidate: string) => void,
): OhosAssetKeyRing | undefined {
  if (cached !== undefined) return cached ?? undefined;
  const require = createRequire(import.meta.url);
  for (const candidate of ohosAssetKeyRingCandidates()) {
    if (!existsSync(candidate)) continue;
    try {
      cached = require(candidate) as OhosAssetKeyRing;
      onLoaded?.(candidate);
      return cached;
    } catch {
      // 单个候选加载失败（架构/依赖不符）继续试下一个，最终由调用方走回退。
    }
  }
  cached = null;
  return undefined;
}

/**
 * 资产库条目别名：凭据文件绝对路径的 sha256（impl-04 D2）。
 * 凭据文件路径是别名的唯一来源：数据根一变（沙箱 → 真实 home）别名就变。
 */
export function computeOhosAssetKeyAlias(credentialsFilePath: string): string {
  return `${OHOS_ASSET_KEYRING_SYSTEM_SERVICE}:${createHash("sha256")
    .update(resolve(credentialsFilePath))
    .digest("hex")}`;
}
