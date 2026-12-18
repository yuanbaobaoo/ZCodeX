// spec：specs/ohos-port/impl/impl-04-权限文件与凭据.md D2 —— 资产库条目别名按凭据文件路径隔离
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  computeOhosAssetKeyAlias,
  OHOS_ASSET_KEYRING_SYSTEM_SERVICE,
} from "../src/main/ohos/ohosAssetKeyring.js";

describe("资产库条目别名", () => {
  it("别名是系统服务名加凭据文件绝对路径的 sha256", () => {
    const path = "/data/storage/el2/base/files/.zcode/v2/credentials.json";
    expect(computeOhosAssetKeyAlias(path)).toBe(
      `${OHOS_ASSET_KEYRING_SYSTEM_SERVICE}:${createHash("sha256")
        .update(resolve(path))
        .digest("hex")}`,
    );
  });

  it("同一路径别名相同，换数据根别名不同", () => {
    const sandbox = "/data/storage/el2/base/files/.zcode/v2/credentials.json";
    const real = "/storage/Users/currentUser/.zcode/v2/credentials.json";
    expect(computeOhosAssetKeyAlias(sandbox)).toBe(computeOhosAssetKeyAlias(sandbox));
    expect(computeOhosAssetKeyAlias(sandbox)).not.toBe(computeOhosAssetKeyAlias(real));
  });

  it("dev 包用独立数据根，别名与正式包互不相同", () => {
    const release = "/data/storage/el2/base/files/.zcode/v2/credentials.json";
    const dev = "/data/storage/el2/base/files/.zcode-dev/v2/credentials.json";
    expect(computeOhosAssetKeyAlias(release)).not.toBe(computeOhosAssetKeyAlias(dev));
  });
});
