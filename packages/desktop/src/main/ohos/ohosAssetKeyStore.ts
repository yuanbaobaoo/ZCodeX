import type { CredentialKeyStore } from "@zcode/shared/credential-security";
import {
  computeOhosAssetKeyAlias,
  loadOhosAssetKeyRing,
  ohosAssetKeyRingCandidates,
  type OhosAssetKeyRing,
} from "./ohosAssetKeyring.js";
import { logger } from "../logger.js";

let loggedLoadFailure = false;

function loadAddon(): OhosAssetKeyRing | undefined {
  const addon = loadOhosAssetKeyRing((candidate) =>
    logger.info(`[credential] OHOS asset keyring loaded: ${candidate}`),
  );
  if (!addon && !loggedLoadFailure) {
    loggedLoadFailure = true;
    logger.warn(
      "[credential] OHOS asset keyring unavailable; credentials fall back to a private file key",
      { candidates: ohosAssetKeyRingCandidates() },
    );
  }
  return addon;
}

/**
 * 每个凭据文件一条系统资产（别名取文件路径摘要），与桌面钥匙串按数据根隔离的语义一致。
 * 组件不可用时返回 undefined，由私钥文件回退兜底，登录仍可保存。
 */
export function createOhosAssetKeyStore(
  credentialsFilePath: string,
): CredentialKeyStore | undefined {
  const addon = loadAddon();
  if (!addon) return undefined;
  const alias = computeOhosAssetKeyAlias(credentialsFilePath);
  return {
    async get() {
      return addon.get(alias);
    },
    async set(value) {
      addon.set(alias, value);
    },
  };
}

export function isOhosAssetKeyStoreAvailable(): boolean {
  return loadAddon() !== undefined;
}
