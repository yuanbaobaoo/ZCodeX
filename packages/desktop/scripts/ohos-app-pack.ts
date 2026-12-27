// OHOS app 打包：installer 模式 `.app`（manifest.json + Contents/<模块>/HAP）+ app 级签名（hap-sign-tool sign-app）+ 验签。
// HAP 级签名由 hvigor 完成（sign-ohos.ts）；本模块只处理 `.app` 形态、app 级签名与验签。
import { spawnSync } from "node:child_process";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { open, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createDeflateRaw, deflateRawSync, inflateRawSync } from "node:zlib";

import { findSigningConfigBlock, readStringField } from "./ohos-build-profile.ts";

/** SDK 里的 jar（相对 CLT 根）。hvigorw assembleApp 出不了 installer 形态，app 级签名直接调它。 */
export const HAP_SIGN_TOOL_JAR = "sdk/default/openharmony/toolchains/lib/hap-sign-tool.jar";

/** installer 模式 manifest 的分发类型；本地安装（Developer ID）要求这个值。 */
export const APP_DISTRIBUTION_TYPE = "developer_id";

/** 明文密码的退路环境变量（对本次选中的签名组生效）。 */
export const SIGNING_STORE_PASSWORD_ENV = "ZCODE_OHOS_SIGNING_STORE_PASSWORD";
export const SIGNING_KEY_PASSWORD_ENV = "ZCODE_OHOS_SIGNING_KEY_PASSWORD";

/** 验签成功时 hap-sign-tool 的输出标记。 */
export const VERIFY_SUCCESS_MARKER = "Find Hap Signing Block success";

export interface OhosAppSigningMaterial {
  group: string;
  storeFile: string;
  certpath: string;
  profile: string;
  keyAlias: string;
  signAlg: string;
  storePasswordCipher: string;
  keyPasswordCipher: string;
  /** storeFile 同级目录：DevEco 材料的 `material/` 就在这里。 */
  materialDir: string;
}

export interface InstallerAppEntry {
  bundleName?: string;
  versionCode?: number;
  versionName?: string;
  minAPIVersion?: number;
  path?: string;
  coreApp?: boolean;
}

export interface InstallerManifest {
  version?: number;
  distributionType?: string;
  apps?: InstallerAppEntry[];
}

export interface AppSigningPasswords {
  storePassword: string;
  keyPassword: string;
}

/** 读 build-profile 里某个签名组的材料；缺项写进 missing，不抛异常。 */
export function readAppSigningMaterial(
  buildProfileText: string,
  group: string,
  ohosRoot: string,
): { material: OhosAppSigningMaterial | null; missing: string[] } {
  const block = findSigningConfigBlock(buildProfileText, group);
  if (!block) return { material: null, missing: [`signingConfigs.${group}`] };
  const missing: string[] = [];
  const read = (key: string): string => {
    const value = readStringField(block, key);
    if (!value) {
      missing.push(key);
      return "";
    }
    return value;
  };
  const storeFile = read("storeFile");
  const certpath = read("certpath");
  const profile = read("profile");
  const keyAlias = read("keyAlias");
  const storePasswordCipher = read("storePassword");
  const keyPasswordCipher = read("keyPassword");
  const signAlg = readStringField(block, "signAlg") ?? "SHA256withECDSA";
  if (missing.length > 0) return { material: null, missing };
  const resolvedStoreFile = resolve(ohosRoot, storeFile);
  return {
    material: {
      group,
      storeFile: resolvedStoreFile,
      certpath: resolve(ohosRoot, certpath),
      profile: resolve(ohosRoot, profile),
      keyAlias,
      signAlg,
      storePasswordCipher,
      keyPasswordCipher,
      materialDir: dirname(resolvedStoreFile),
    },
    missing: [],
  };
}

/** hap-sign-tool sign-app 的参数（localSign + zip 形态）。 */
export function buildSignAppArgs({
  material,
  inFile,
  outFile,
  storePassword,
  keyPassword,
}: {
  material: OhosAppSigningMaterial;
  inFile: string;
  outFile: string;
  storePassword: string;
  keyPassword: string;
}): string[] {
  return [
    "sign-app",
    "-mode",
    "localSign",
    "-keyAlias",
    material.keyAlias,
    "-keyPwd",
    keyPassword,
    "-appCertFile",
    material.certpath,
    "-profileFile",
    material.profile,
    "-inFile",
    inFile,
    "-outFile",
    outFile,
    "-signAlg",
    material.signAlg,
    "-keystoreFile",
    material.storeFile,
    "-keystorePwd",
    storePassword,
    "-inForm",
    "zip",
    "-signCode",
    "1",
  ];
}

/** hap-sign-tool verify-app 的参数；缺 -outProfile 会有 WARN。 */
export function buildVerifyAppArgs({
  inFile,
  outCertChain,
  outProfile,
}: {
  inFile: string;
  outCertChain: string;
  outProfile: string;
}): string[] {
  return [
    "verify-app",
    "-inFile",
    inFile,
    "-outCertChain",
    outCertChain,
    "-outProfile",
    outProfile,
  ];
}

/** 日志里遮住明文密码；argv 里只有 sign-app 带密码。 */
export function redactCommandArgs(args: string[]): string {
  const hidden = new Set(["-keyPwd", "-keystorePwd"]);
  return args
    .map((arg, index) => (index > 0 && hidden.has(args[index - 1]) ? "***" : arg))
    .join(" ");
}

/** 生成 installer manifest 需要的 HAP app 字段（取自 HAP 内 module.json）。 */
export interface HapAppInfo {
  bundleName: string;
  versionCode: number;
  versionName: string;
  minAPIVersion: number;
}

/** 从已签名 HAP 的 module.json 读 app 身份与 API 版本。 */
export async function readHapAppInfo(hapPath: string): Promise<HapAppInfo> {
  const handle = await open(hapPath, "r");
  try {
    const text = await readZipEntryText(handle, "module.json");
    if (text === null) throw new Error(`${hapPath} 里没有 module.json，无法生成 installer manifest`);
    const parsed = JSON.parse(text) as { app?: Record<string, unknown> };
    const app = parsed.app;
    const bundleName = typeof app?.bundleName === "string" ? app.bundleName : "";
    const versionName = typeof app?.versionName === "string" ? app.versionName : "";
    const versionCode = typeof app?.versionCode === "number" ? app.versionCode : Number.NaN;
    const minAPIVersion = typeof app?.minAPIVersion === "number" ? app.minAPIVersion : Number.NaN;
    if (
      !bundleName ||
      !versionName ||
      !Number.isInteger(versionCode) ||
      !Number.isInteger(minAPIVersion)
    ) {
      throw new Error(
        `${hapPath} 的 module.json 缺少 app.bundleName/versionCode/versionName/minAPIVersion`,
      );
    }
    return { bundleName, versionCode, versionName, minAPIVersion };
  } finally {
    await handle.close();
  }
}

/** installer 模式 `.app` 的 manifest.json，字段与 SDK 工具生成的一致。 */
export function buildInstallerManifest({
  appInfo,
  moduleName,
}: {
  appInfo: HapAppInfo;
  moduleName: string;
}): InstallerManifest {
  return {
    version: 1,
    distributionType: APP_DISTRIBUTION_TYPE,
    apps: [
      {
        bundleName: appInfo.bundleName,
        versionCode: appInfo.versionCode,
        versionName: appInfo.versionName,
        minAPIVersion: appInfo.minAPIVersion,
        path: `Contents/${moduleName}`,
        coreApp: true,
      },
    ],
  };
}

const ZIP_LOCAL_SIGNATURE = 0x04034b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_VERSION = 20;
const ZIP_METHOD_DEFLATE = 8;

function dosDateTime(date = new Date()): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

async function deflateFile(
  inputPath: string,
  outputPath: string,
): Promise<{ crc: number; compressedSize: number; uncompressedSize: number }> {
  let crc = 0;
  let uncompressedSize = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      crc = crc32(chunk, crc);
      uncompressedSize += chunk.length;
      callback(null, chunk);
    },
  });
  await pipeline(createReadStream(inputPath), meter, createDeflateRaw(), createWriteStream(outputPath));
  return { crc, compressedSize: (await stat(outputPath)).size, uncompressedSize };
}

/**
 * 写 installer 模式 `.app`（zip）：`Contents/<模块名>/<signed hap>` + `manifest.json`，两条目均 deflate。
 * 逐块读 HAP 压缩到临时文件，不把整包读进内存；写完后临时压缩文件删除。
 */
export async function writeInstallerApp({
  signedHapPath,
  moduleName,
  manifest,
  workDir,
  outPath,
}: {
  signedHapPath: string;
  moduleName: string;
  manifest: InstallerManifest;
  workDir: string;
  outPath: string;
}): Promise<void> {
  const manifestBuffer = Buffer.from(JSON.stringify(manifest), "utf-8");
  const manifestCompressed = deflateRawSync(manifestBuffer);
  const compressedHapPath = join(workDir, "contents-hap.deflate");
  let hapCompressed;
  try {
    hapCompressed = await deflateFile(signedHapPath, compressedHapPath);
    const entries: Array<{
      name: string;
      crc: number;
      compressedSize: number;
      uncompressedSize: number;
      sourcePath?: string;
      data?: Buffer;
    }> = [
      {
        name: `Contents/${moduleName}/${basename(signedHapPath)}`,
        ...hapCompressed,
        sourcePath: compressedHapPath,
      },
      {
        name: "manifest.json",
        crc: crc32(manifestBuffer),
        compressedSize: manifestCompressed.length,
        uncompressedSize: manifestBuffer.length,
        data: manifestCompressed,
      },
    ];
    const { time, date } = dosDateTime();
    const handle = await open(outPath, "w");
    try {
      let offset = 0;
      const write = async (buffer: Buffer): Promise<void> => {
        await handle.write(buffer, 0, buffer.length, offset);
        offset += buffer.length;
      };
      const centrals: Array<{ name: Buffer; localOffset: number; entry: (typeof entries)[number] }> =
        [];
      for (const entry of entries) {
        const name = Buffer.from(entry.name, "utf-8");
        const localOffset = offset;
        const local = Buffer.alloc(30);
        local.writeUInt32LE(ZIP_LOCAL_SIGNATURE, 0);
        local.writeUInt16LE(ZIP_VERSION, 4);
        local.writeUInt16LE(ZIP_FLAG_UTF8, 6);
        local.writeUInt16LE(ZIP_METHOD_DEFLATE, 8);
        local.writeUInt16LE(time, 10);
        local.writeUInt16LE(date, 12);
        local.writeUInt32LE(entry.crc >>> 0, 14);
        local.writeUInt32LE(entry.compressedSize, 18);
        local.writeUInt32LE(entry.uncompressedSize, 22);
        local.writeUInt16LE(name.length, 26);
        local.writeUInt16LE(0, 28);
        await write(local);
        await write(name);
        if (entry.data) {
          await write(entry.data);
        } else if (entry.sourcePath) {
          for await (const chunk of createReadStream(entry.sourcePath)) await write(chunk as Buffer);
        }
        centrals.push({ name, localOffset, entry });
      }
      const centralStart = offset;
      for (const { name, localOffset, entry } of centrals) {
        const central = Buffer.alloc(46);
        central.writeUInt32LE(ZIP_CENTRAL_SIGNATURE, 0);
        central.writeUInt16LE(ZIP_VERSION, 4);
        central.writeUInt16LE(ZIP_VERSION, 6);
        central.writeUInt16LE(ZIP_FLAG_UTF8, 8);
        central.writeUInt16LE(ZIP_METHOD_DEFLATE, 10);
        central.writeUInt16LE(time, 12);
        central.writeUInt16LE(date, 14);
        central.writeUInt32LE(entry.crc >>> 0, 16);
        central.writeUInt32LE(entry.compressedSize, 20);
        central.writeUInt32LE(entry.uncompressedSize, 24);
        central.writeUInt16LE(name.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0, 38);
        central.writeUInt32LE(localOffset, 42);
        await write(central);
        await write(name);
      }
      const centralSize = offset - centralStart;
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(ZIP_EOCD_SIGNATURE, 0);
      eocd.writeUInt16LE(0, 4);
      eocd.writeUInt16LE(0, 6);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(centralSize, 12);
      eocd.writeUInt32LE(centralStart, 16);
      eocd.writeUInt16LE(0, 20);
      await write(eocd);
    } finally {
      await handle.close();
    }
  } finally {
    await rm(compressedHapPath, { force: true });
  }
}

// --- zip 读取（只读中央目录与目标条目，不整包进内存） ---

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

async function readZipEntryText(
  handle: Awaited<ReturnType<typeof open>>,
  entryName: string,
): Promise<string | null> {
  const { size } = await handle.stat();
  const tailLength = Math.min(size, 66_000);
  const tail = Buffer.alloc(tailLength);
  await handle.read(tail, 0, tailLength, size - tailLength);
  let eocd = -1;
  for (let index = tail.length - 22; index >= 0; index -= 1) {
    if (tail.readUInt32LE(index) === EOCD_SIGNATURE) {
      eocd = index;
      break;
    }
  }
  if (eocd === -1) throw new Error("不是合法的 zip：找不到 central directory 结尾记录");
  const entries = tail.readUInt16LE(eocd + 10);
  const centralOffset = tail.readUInt32LE(eocd + 16);
  const central = Buffer.alloc(size - centralOffset);
  await handle.read(central, 0, central.length, centralOffset);

  let cursor = 0;
  for (let index = 0; index < entries; index += 1) {
    if (central.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new Error("zip central directory 损坏");
    }
    const method = central.readUInt16LE(cursor + 10);
    const compressedSize = central.readUInt32LE(cursor + 20);
    const nameLength = central.readUInt16LE(cursor + 28);
    const extraLength = central.readUInt16LE(cursor + 30);
    const commentLength = central.readUInt16LE(cursor + 32);
    const localOffset = central.readUInt32LE(cursor + 42);
    const name = central.toString("utf-8", cursor + 46, cursor + 46 + nameLength);
    if (name === entryName) {
      const header = Buffer.alloc(30);
      await handle.read(header, 0, 30, localOffset);
      if (header.readUInt32LE(0) !== LOCAL_SIGNATURE) throw new Error("zip local header 损坏");
      const dataOffset = localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
      const raw = Buffer.alloc(compressedSize);
      await handle.read(raw, 0, compressedSize, dataOffset);
      const data = method === 0 ? raw : inflateRawSync(raw);
      return data.toString("utf-8");
    }
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return null;
}

/** 读 installer 模式 `.app` 里的 manifest.json（工具自动生成的那份）。 */
export async function readInstallerManifest(appPath: string): Promise<InstallerManifest> {
  const handle = await open(appPath, "r");
  try {
    const text = await readZipEntryText(handle, "manifest.json");
    if (text === null) {
      throw new Error(`${appPath} 里没有 manifest.json（不是 installer 形态的 .app）`);
    }
    return JSON.parse(text) as InstallerManifest;
  } finally {
    await handle.close();
  }
}

/** manifest 必须是 developer_id 形态；debug 组打出的包装不上。 */
export function assertDeveloperIdManifest(manifest: InstallerManifest): void {
  const distributionType = manifest?.distributionType;
  if (distributionType !== APP_DISTRIBUTION_TYPE) {
    throw new Error(
      `installer manifest 的 distributionType 是 ${JSON.stringify(distributionType ?? null)}，` +
        `应为 "${APP_DISTRIBUTION_TYPE}"：当前签名组的 profile 不是 Developer ID 形态，打出的 .app 装不上`,
    );
  }
}

/** CLT 里的 jar 路径；不存在返回 null。 */
export function resolveOhosToolJar(
  cltRoot: string | null | undefined,
  relative: string,
): string | null {
  if (!cltRoot) return null;
  const jarPath = join(cltRoot, relative);
  return existsSync(jarPath) ? jarPath : null;
}

// --- 明文密码 ---

interface ResolverModule {
  _resolveFilename: (request: string, ...rest: unknown[]) => string;
}

/**
 * 加载 CLT 内 hvigor 的 decipher-util。
 * 插件代码 require("@ohos/hvigor")，该包不在插件的 node_modules 里（由 hvigorw 自带解析器加载），
 * 这里把模块解析指到 CLT 里的 @ohos/hvigor 包目录，才能单独 require 这个文件。
 */
function loadDecipherUtil(cltRoot: string): {
  decryptPwd: (materialDir: string, cipher: string, field: string) => string;
} {
  const decipherPath = join(
    cltRoot,
    "hvigor",
    "hvigor-ohos-plugin",
    "src",
    "utils",
    "decipher-util.js",
  );
  const hvigorEntry = join(cltRoot, "hvigor", "hvigor", "index.js");
  const require = createRequire(import.meta.url);
  const moduleApi = require("node:module") as ResolverModule;
  const original = moduleApi._resolveFilename;
  moduleApi._resolveFilename = function resolveFilename(
    this: unknown,
    request: string,
    ...rest: unknown[]
  ): string {
    if (request === "@ohos/hvigor") return hvigorEntry;
    return original.call(this, request, ...rest);
  };
  try {
    const loaded = require(decipherPath) as {
      DecipherUtil?: { decryptPwd: (dir: string, cipher: string, field: string) => string };
    };
    const decipher = loaded.DecipherUtil;
    if (!decipher?.decryptPwd) {
      throw new Error(`${decipherPath} 没有导出 DecipherUtil.decryptPwd`);
    }
    return decipher;
  } finally {
    moduleApi._resolveFilename = original;
  }
}

/**
 * 取明文密码：优先用 CLT 的 decipher-util 解 DevEco 密文，失败再退到环境变量。
 * 明文只驻内存，不写日志、不落盘。
 */
export function resolveSigningPasswords({
  cltRoot,
  material,
  env = process.env,
}: {
  cltRoot: string;
  material: OhosAppSigningMaterial;
  env?: NodeJS.ProcessEnv;
}): AppSigningPasswords {
  const problems: string[] = [];
  const decrypt = (cipher: string, field: string): string => {
    try {
      const decipher = loadDecipherUtil(cltRoot);
      const plain = decipher.decryptPwd(material.materialDir, cipher, field);
      return plain.length > 0 ? plain : "";
    } catch (error) {
      problems.push(`${field} 解密失败：${error instanceof Error ? error.message : String(error)}`);
      return "";
    }
  };
  let storePassword = decrypt(material.storePasswordCipher, "storePassword");
  let keyPassword = decrypt(material.keyPasswordCipher, "keyPassword");
  if (!storePassword) storePassword = env[SIGNING_STORE_PASSWORD_ENV]?.trim() ?? "";
  if (!keyPassword) keyPassword = env[SIGNING_KEY_PASSWORD_ENV]?.trim() ?? "";
  if (!storePassword || !keyPassword) {
    const missing = [
      !storePassword ? `${SIGNING_STORE_PASSWORD_ENV}（storePassword）` : "",
      !keyPassword ? `${SIGNING_KEY_PASSWORD_ENV}（keyPassword）` : "",
    ]
      .filter(Boolean)
      .join("、");
    throw new Error(
      `拿不到签名明文密码（缺 ${missing}）：` +
        `CLT 的 decipher-util 解不开 DevEco 密文时，用对应环境变量直接给明文；` +
        `材料目录 ${material.materialDir}/material/{fd,ac,ce} 需齐备` +
        (problems.length > 0 ? `。DevEco 解密：${problems.join("；")}` : ""),
    );
  }
  return { storePassword, keyPassword };
}

// --- 编排 ---

export interface PackSignedAppOptions {
  cltRoot: string;
  ohosRoot: string;
  group: string;
  signedHapPath: string;
  moduleName: string;
  workDir: string;
  /** 签名后的 `.app` 落地路径（必须与打包用的中间文件不同）。 */
  outputPath: string;
  javaPath?: string;
  log?: (step: string, message: string) => void;
}

export interface PackSignedAppResult {
  appPath: string;
  manifest: InstallerManifest;
}

interface JarResult {
  status: number;
  output: string;
}

/** 跑一个 SDK jar；输出被收集，失败时由调用方决定怎么报。 */
export function runToolJar({
  javaPath,
  jarPath,
  args,
}: {
  javaPath: string;
  jarPath: string;
  args: string[];
}): JarResult {
  const result = spawnSync(javaPath, ["-jar", jarPath, ...args], { encoding: "utf-8" });
  if (result.error) {
    throw new Error(
      `执行 ${javaPath} 失败：${result.error.message}（app 打包与 app 级签名都需要 JDK 11+）`,
    );
  }
  return {
    status: result.status ?? 1,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

/** 验签输出必须含成功标记，否则视为验签失败。 */
export function assertVerifyOutput({ status, output }: { status: number; output: string }): void {
  if (status !== 0 || !output.includes(VERIFY_SUCCESS_MARKER)) {
    throw new Error(`hap-sign-tool verify-app 没通过（exit ${status}）：\n${output.trim()}`);
  }
}

/**
 * installer 模式 `.app` 的完整流程：读 HAP 身份 → 生成 manifest 并写 zip → 校验 manifest → app 级签名 → 验签。
 * 中间产物都在 workDir 里；验签导出的 cert chain / profile 用完即删。
 */
export async function packSignedApp(options: PackSignedAppOptions): Promise<PackSignedAppResult> {
  const {
    cltRoot,
    ohosRoot,
    group,
    signedHapPath,
    moduleName,
    workDir,
    outputPath,
    javaPath = "java",
    log,
  } = options;

  const hapSignTool = resolveOhosToolJar(cltRoot, HAP_SIGN_TOOL_JAR);
  if (!hapSignTool) {
    throw new Error(
      `command-line-tools 缺少 hap-sign-tool（${join(cltRoot, HAP_SIGN_TOOL_JAR)}）：` +
        "重装 command-line-tools，或把 DEVECO_CLI_CLT_PATH 指到正确的根目录",
    );
  }

  const profileText = await readFile(join(ohosRoot, "build-profile.json5"), "utf-8");
  const { material, missing } = readAppSigningMaterial(profileText, group, ohosRoot);
  if (!material) {
    throw new Error(
      `签名组 ${group} 的材料不完整（缺 ${missing.join("、")}）：` +
        "在 build-profile.json5 的 signingConfigs 里补齐",
    );
  }

  const appInfo = await readHapAppInfo(signedHapPath);
  const unsignedManifest = buildInstallerManifest({ appInfo, moduleName });
  const passwords = resolveSigningPasswords({ cltRoot, material });
  log?.("sign", `签名组 ${group} 的明文密码已就绪（不回显）`);

  const unsignedApp = join(workDir, "unsigned.app");
  log?.(
    "pack",
    `installer .app → ${unsignedApp}（manifest.json + Contents/${moduleName}/${basename(signedHapPath)}）`,
  );
  await writeInstallerApp({
    signedHapPath,
    moduleName,
    manifest: unsignedManifest,
    workDir,
    outPath: unsignedApp,
  });

  const manifest = await readInstallerManifest(unsignedApp);
  assertDeveloperIdManifest(manifest);
  log?.(
    "manifest",
    `distributionType=${manifest.distributionType}，apps=${(manifest.apps ?? [])
      .map((app) => app.path ?? "?")
      .join("、")}`,
  );

  const signedApp = outputPath;
  log?.("sign", `hap-sign-tool sign-app → ${signedApp}`);
  const signResult = runToolJar({
    javaPath,
    jarPath: hapSignTool,
    args: buildSignAppArgs({
      material,
      inFile: unsignedApp,
      outFile: signedApp,
      storePassword: passwords.storePassword,
      keyPassword: passwords.keyPassword,
    }),
  });
  if (signResult.status !== 0) {
    throw new Error(
      `hap-sign-tool sign-app 失败（exit ${signResult.status}）：\n` +
        `${redactCommandArgs(["sign-app"])} 的输出：\n${signResult.output.trim()}`,
    );
  }

  const certChainPath = join(workDir, "cert-chain.cer");
  const profileOutPath = join(workDir, "signed-profile.p7b");
  const verifyResult = runToolJar({
    javaPath,
    jarPath: hapSignTool,
    args: buildVerifyAppArgs({
      inFile: signedApp,
      outCertChain: certChainPath,
      outProfile: profileOutPath,
    }),
  });
  await rm(certChainPath, { force: true });
  await rm(profileOutPath, { force: true });
  assertVerifyOutput(verifyResult);
  log?.("verify", `验签通过（${VERIFY_SUCCESS_MARKER}）`);

  return { appPath: signedApp, manifest };
}
