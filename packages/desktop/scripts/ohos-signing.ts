// OHOS 签名：选组、材料体检、dev 调试签名生成（devecocli）。签名本体由 hvigor 的
// SignHap 完成；材料与密码由用户维护，dev 一组由 devecocli 生成（spec 01）。
import { spawnSync } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import process from "node:process";

import { pathExists } from "./ohos-cli.ts";
import {
  findSigningConfigBlock,
  listSigningConfigNames,
  readStringField,
  setProductSigningConfig,
} from "./ohos-build-profile.ts";
import { devBundleNameFrom } from "./ohos-product.ts";
import { ensureOhosAppJson5, readOhosBundleName, withAppBundleName } from "./ohos-version.ts";

// 开发包签名组名（build-profile 的 dev product 指向它）。
export const DEV_SIGNING_CONFIG = "dev";
// devecocli 生成调试签名用的 product：devecocli 的默认 product 是 default，材料落在
// <product>_<bundleName>_<hash>=.p7b。
export const DEVECO_DEBUG_SIGN_PRODUCT = "default";

/**
 * devecocli 的有效 HOME：应用内由 devecocli 启动器决定（ZCODE_OHOS_DEVECOCLI_HOME，真实 home
 * 可读时是真实 home），其余场景沿用进程 HOME。材料目录跟着它走——devecocli 按 $HOME 解析
 * ~/.ohos/config，不看 XDG_CONFIG_HOME。
 */
export function resolveOhosSigningHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.ZCODE_OHOS_DEVECOCLI_HOME?.trim() || env.HOME?.trim() || "";
}

/** devecocli 的签名材料目录：<devecocli HOME>/.ohos/config。 */
export function resolveOhosSigningConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveOhosSigningHome(env), ".ohos", "config");
}

// 读取 devecocli 生成的 .p7b（PKCS#7 内嵌 JSON）：包名、失效时间、授权设备 UDID。
interface DebugProfile {
  bundleName: string | null;
  notAfter: number | null;
  deviceIds: string[];
}

interface DebugProfileJson {
  "bundle-info"?: { "bundle-name"?: string };
  validity?: { "not-after"?: number };
  "debug-info"?: { "device-ids"?: unknown[] };
}

export async function readDebugProfile(file: string): Promise<DebugProfile | null> {
  let raw;
  try {
    raw = await readFile(file, "latin1");
  } catch {
    return null;
  }
  const start = raw.indexOf('{"');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < raw.length; index += 1) {
    const char = raw[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}" && --depth === 0) {
      try {
        const json = JSON.parse(raw.slice(start, index + 1)) as DebugProfileJson;
        return {
          bundleName: json["bundle-info"]?.["bundle-name"] ?? null,
          notAfter: json.validity?.["not-after"] ?? null,
          deviceIds: (json["debug-info"]?.["device-ids"] ?? []).map((id) =>
            String(id).toUpperCase(),
          ),
        };
      } catch {
        return null;
      }
    }
  }
  return null;
}

// 设备 UDID（调试 profile 按 UDID 授权设备）；查询失败返回 null。
export function deviceUdid(hdcPath: string, serial: string): string | null {
  const result = spawnSync(hdcPath, ["-t", serial, "shell", "bm", "get", "--udid"], {
    encoding: "utf-8",
    stdio: "pipe",
  });
  if (result.status !== 0) return null;
  const match = /[0-9A-Fa-f]{64}/u.exec(result.stdout ?? "");
  return match ? match[0].toUpperCase() : null;
}

// devecocli 生成的调试 profile 文件名：<product>_<bundleName>_<hash>=.p7b。product 由
// devecocli 决定（默认 default），判定不写死前缀，按 <product>_* 泛化扫描。
const DEV_SIGNING_PROFILE_PATTERN = /^[^_]+_/u;

/** 一个已解析的调试 profile 候选。 */
export interface DebugProfileCandidate {
  /** 材料文件名。 */
  name: string;
  /** profile 内嵌 JSON 解析出的信息。 */
  info: DebugProfile;
}

/**
 * 复用判据 (bundleName, UDID 集合, notAfter)：profile 绑定同一个 bundleName、未过期
 * （validity.not-after）、且 debug-info.device-ids 覆盖本次要签的设备时命中即复用，不重新生成。
 */
export function selectReusableDebugProfile(
  candidates: readonly DebugProfileCandidate[],
  {
    bundleName,
    udids,
    now = Date.now(),
  }: { bundleName: string; udids: readonly string[]; now?: number },
): DebugProfileCandidate | null {
  const wanted = udids.map((udid: string) => udid.toUpperCase());
  return (
    candidates.find(
      ({ info }) =>
        info.bundleName === bundleName &&
        (info.notAfter === null || info.notAfter * 1000 > now) &&
        wanted.every((udid: string) => info.deviceIds.includes(udid)),
    ) ?? null
  );
}

// 本地 dev 签名可用性检查：dev profile 必须绑定开发包名、未过期、覆盖给定设备。
export async function devSigningProblem({
  materialsDir = resolveOhosSigningConfigDir(),
  bundleName,
  udids,
  now = Date.now(),
}: {
  materialsDir?: string;
  bundleName: string;
  udids: string[];
  now?: number;
}): Promise<string | null> {
  const wanted = udids.map((udid: string) => udid.toUpperCase());
  const profiles = (await pathExists(materialsDir))
    ? (await readdir(materialsDir)).filter(
        (name) => name.endsWith(".p7b") && DEV_SIGNING_PROFILE_PATTERN.test(name),
      )
    : [];
  if (profiles.length === 0) return "没有 dev 签名材料（应存在 <product>_*.p7b）";
  const candidates = (
    await Promise.all(
      profiles.map(async (name) => ({
        name,
        info: await readDebugProfile(join(materialsDir, name)),
      })),
    )
  ).flatMap(({ name, info }) => (info ? [{ name, info }] : []));
  const bound = candidates.filter(({ info }) => info.bundleName === bundleName);
  if (bound.length === 0) return `没有绑定 ${bundleName} 的 profile`;
  if (selectReusableDebugProfile(bound, { bundleName, udids, now })) return null;
  return bound
    .map(({ info }) => {
      const expired = info.notAfter !== null && info.notAfter * 1000 <= now;
      const missing = wanted.filter((udid: string) => !info.deviceIds.includes(udid));
      return expired ? "已过期" : `未覆盖设备 ${missing.join("、") || "(未知)"}`;
    })
    .join("；");
}

// 生成 dev 调试签名并回填 build-profile；材料可用时直接返回。
export async function ensureDevSigningMaterials({
  ohosRoot,
  hdcPath,
  serials,
  force = false,
  version,
  log,
}: {
  ohosRoot: string;
  hdcPath: string;
  serials: string[];
  force?: boolean;
  version: { versionName: string; versionCode: number };
  log?: (message: string) => void;
}) {
  const bundleName = devBundleNameFrom(readOhosBundleName(ohosRoot));
  ensureOhosAppJson5(ohosRoot, { ...version, log });
  const udids = serials
    .map((serial: string) => deviceUdid(hdcPath, serial))
    .filter((udid): udid is string => Boolean(udid));
  const reason = force ? "--resign 指定重新生成" : await devSigningProblem({ bundleName, udids });
  if (!reason) return { bundleName };
  if (udids.length === 0) {
    throw new Error(
      `dev 调试签名需要重新生成（${reason}），但没有已连接设备；` +
        "devecocli 生成 profile 时要注册设备 UDID，先连一台设备再重试",
    );
  }

  log?.(
    `dev 调试签名需要生成（${reason}）：devecocli signature generate --product ${DEVECO_DEBUG_SIGN_PRODUCT}`,
  );
  withAppBundleName(ohosRoot, bundleName, () => {
    const args = ["signature", "generate", "--product", DEVECO_DEBUG_SIGN_PRODUCT];
    if (force) args.push("--force");
    const result = spawnSync("devecocli", args, {
      cwd: ohosRoot,
      stdio: "inherit",
      env: process.env,
    });
    if (result.error) {
      throw new Error(
        `无法执行 devecocli（${result.error.message}）：安装 @deveco/deveco-cli 后重试，` +
          "或按 specs/ohos-port/impl/impl-01 准备签名材料",
      );
    }
    if (result.status !== 0) {
      throw new Error(
        `devecocli signature generate 失败（exit ${result.status}）：先 devecocli auth login，并确认已连接设备`,
      );
    }
  });

  const remaining = await devSigningProblem({ bundleName, udids });
  if (remaining) {
    throw new Error(`devecocli 执行后 dev 签名仍不可用（${remaining}）；可加 --resign 强制重签`);
  }
  return { bundleName };
}

// 把 product 的 signingConfig 指向指定组；材料由用户维护，只校验组存在。
export async function applySigningSelection({
  ohosRoot,
  product,
  signingName,
  log,
}: {
  ohosRoot: string;
  product: string;
  signingName: string;
  log?: (message: string) => void;
}): Promise<{ changed: boolean; available: string[] }> {
  const profilePath = join(ohosRoot, "build-profile.json5");
  const text = await readFile(profilePath, "utf-8");
  const available = listSigningConfigNames(text);
  if (!available.includes(signingName)) {
    throw new Error(
      `build-profile.json5 没有 signingConfigs['${signingName}']（已有：${available.join(" / ") || "无"}）`,
    );
  }
  const { text: next, changed } = setProductSigningConfig(text, product, signingName);
  if (changed) {
    await writeFile(profilePath, next, "utf-8");
    log?.(`product ${product} 的 signingConfig → ${signingName}`);
  }
  return { changed, available };
}

// 签名组是否可用：组存在且 certpath/profile/storeFile 均有值且存在。
export async function readSigningMaterialState(
  ohosRoot: string,
  groupName: string,
): Promise<{ state: "usable" | "missing" | "incomplete"; missing: string[] }> {
  const profilePath = join(ohosRoot, "build-profile.json5");
  if (!(await pathExists(profilePath)))
    return { state: "missing", missing: ["build-profile.json5"] };
  const text = await readFile(profilePath, "utf-8");
  const block = findSigningConfigBlock(text, groupName);
  if (!block) return { state: "missing", missing: [`signingConfigs.${groupName}`] };
  const missing: string[] = [];
  for (const key of ["certpath", "profile", "storeFile"]) {
    const value = readStringField(block, key);
    if (!value) missing.push(key);
    else if (!(await pathExists(resolve(ohosRoot, value)))) missing.push(value);
  }
  return missing.length > 0 ? { state: "incomplete", missing } : { state: "usable", missing: [] };
}
