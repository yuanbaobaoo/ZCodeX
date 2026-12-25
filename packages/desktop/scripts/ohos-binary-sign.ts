#!/usr/bin/env node
// OHOS 随包原生 ELF 的打包期自签（specs/ohos-port/impl/impl-01「打包期原生二进制自签」）。
//
// 真机 execve 的闸门是 OHOS 二进制签名：ELF 的 `.codesign` 段由 BinSec 的 CheckSigned 校验，
// 缺该段一律 EACCES，与执行位、路径、noexec 无关。自签走 binary-sign-tool 的 SelfSignSignProvider，
// 零凭据（不需要 keystore / 密码 / 私钥）。
//
// 判定（是否签）、签名、校验三件事都在这里，build-ohos.ts（打包）与 CI 断言共用同一份实现，
// 避免两处口径漂移。

import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

import { resolveOhosToolJar, runToolJar } from "./ohos-app-pack.ts";
import { resolveCommandLineToolsRoot } from "./ohos-env.ts";

/** binary-sign-tool 在 CLT 里的位置（相对 CLT 根）。 */
export const BINARY_SIGN_TOOL_JAR = "sdk/default/openharmony/toolchains/lib/binary-sign-tool.jar";

/** 自签别名：固定名，不承载任何凭据语义（自签不据此取密钥）。 */
export const SELF_SIGN_KEY_ALIAS = "zcode-ohos-selfsign";

/** 自签算法。 */
export const SELF_SIGN_ALGORITHM = "SHA256withECDSA";

/** OHOS 设备上存在的动态链接器。设备只有 musl 一套，glibc 的 loader 不在设备上。 */
export const OHOS_AVAILABLE_INTERPRETERS: readonly string[] = ["/lib/ld-musl-aarch64.so.1"];

/** display-sign 输出里的自签标记。 */
export const DISPLAY_SIGN_SELF_SIGN_MARKER = "code signature is self-sign";

/** display-sign 输出里的成功标记。 */
export const DISPLAY_SIGN_SUCCESS_MARKER = "display-sign success";

const PT_INTERP = 3;

// ── ELF 解析 ──────────────────────────────────────────────────────────────────

interface ElfLayout {
  is64: boolean;
  littleEndian: boolean;
  programHeaderOffset: number;
  programHeaderEntrySize: number;
  programHeaderCount: number;
  sectionHeaderOffset: number;
  sectionHeaderEntrySize: number;
  sectionHeaderCount: number;
  sectionNameIndex: number;
}

export interface ElfInfo {
  /** 是否是 ELF 文件。 */
  isElf: boolean;
  /** PT_INTERP 指向的动态链接器；静态链接或非 ELF 时为 null。 */
  interpreter: string | null;
  /** 是否带 `.codesign` 段。 */
  hasCodesign: boolean;
}

function readElfLayout(bytes: Buffer): ElfLayout | null {
  if (bytes.length < 64) return null;
  if (bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) {
    return null;
  }
  const is64 = bytes[4] === 2;
  const littleEndian = bytes[5] !== 2;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (offset: number): number => view.getUint16(offset, littleEndian);
  const u32 = (offset: number): number => view.getUint32(offset, littleEndian);
  const u64 = (offset: number): number => Number(view.getBigUint64(offset, littleEndian));
  if (is64) {
    return {
      is64,
      littleEndian,
      programHeaderOffset: u64(0x20),
      programHeaderEntrySize: u16(0x36),
      programHeaderCount: u16(0x38),
      sectionHeaderOffset: u64(0x28),
      sectionHeaderEntrySize: u16(0x3a),
      sectionHeaderCount: u16(0x3c),
      sectionNameIndex: u16(0x3e),
    };
  }
  return {
    is64,
    littleEndian,
    programHeaderOffset: u32(0x1c),
    programHeaderEntrySize: u16(0x2a),
    programHeaderCount: u16(0x2c),
    sectionHeaderOffset: u32(0x20),
    sectionHeaderEntrySize: u16(0x2e),
    sectionHeaderCount: u16(0x30),
    sectionNameIndex: u16(0x32),
  };
}

/** 解析 ELF：动态链接器路径与 `.codesign` 段是否存在。 */
export function parseElf(bytes: Buffer): ElfInfo {
  const layout = readElfLayout(bytes);
  if (!layout) return { isElf: false, interpreter: null, hasCodesign: false };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (offset: number): number => view.getUint32(offset, layout.littleEndian);
  const u64 = (offset: number): number => Number(view.getBigUint64(offset, layout.littleEndian));

  let interpreter: string | null = null;
  for (let index = 0; index < layout.programHeaderCount; index += 1) {
    const base = layout.programHeaderOffset + index * layout.programHeaderEntrySize;
    if (base + layout.programHeaderEntrySize > bytes.length) break;
    const type = u32(base);
    if (type !== PT_INTERP) continue;
    const offset = layout.is64 ? u64(base + 8) : u32(base + 4);
    const size = layout.is64 ? u64(base + 32) : u32(base + 16);
    if (offset + size > bytes.length) continue;
    const raw = bytes.subarray(offset, offset + size);
    const terminator = raw.indexOf(0);
    interpreter = raw.subarray(0, terminator === -1 ? raw.length : terminator).toString("utf-8");
    break;
  }

  return { isElf: true, interpreter, hasCodesign: hasElfSection(bytes, ".codesign") };
}

/** ELF 是否带指定名字的段（段名取自 `.shstrtab`）。 */
export function hasElfSection(bytes: Buffer, sectionName: string): boolean {
  const layout = readElfLayout(bytes);
  if (!layout || layout.sectionHeaderCount === 0) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (offset: number): number => view.getUint32(offset, layout.littleEndian);
  const u64 = (offset: number): number => Number(view.getBigUint64(offset, layout.littleEndian));
  const sectionBase = (index: number): number =>
    layout.sectionHeaderOffset + index * layout.sectionHeaderEntrySize;
  const sectionOffset = (index: number): number =>
    layout.is64 ? u64(sectionBase(index) + 24) : u32(sectionBase(index) + 16);
  const sectionSize = (index: number): number =>
    layout.is64 ? u64(sectionBase(index) + 32) : u32(sectionBase(index) + 20);
  const sectionNameOffset = (index: number): number => u32(sectionBase(index));

  if (layout.sectionNameIndex >= layout.sectionHeaderCount) return false;
  const namesOffset = sectionOffset(layout.sectionNameIndex);
  const namesSize = sectionSize(layout.sectionNameIndex);
  if (namesOffset + namesSize > bytes.length) return false;
  const names = bytes.subarray(namesOffset, namesOffset + namesSize);

  for (let index = 0; index < layout.sectionHeaderCount; index += 1) {
    const nameOffset = sectionNameOffset(index);
    if (nameOffset >= names.length) continue;
    const end = names.indexOf(0, nameOffset);
    const name = names.subarray(nameOffset, end === -1 ? names.length : end).toString("utf-8");
    if (name === sectionName) return true;
  }
  return false;
}

// ── 判定 ──────────────────────────────────────────────────────────────────────

export interface NativeSignDecision {
  /** 是否签名。 */
  sign: boolean;
  /** 人类可读的原因，进构建日志。 */
  reason: string;
}

/** 判定一个 ELF 该不该签：静态链接或解释器在 OHOS 存在才签。 */
export function decideNativeSign(interpreter: string | null): NativeSignDecision {
  if (interpreter === null) {
    return { sign: true, reason: "静态链接（无 PT_INTERP）" };
  }
  if (OHOS_AVAILABLE_INTERPRETERS.includes(interpreter)) {
    return { sign: true, reason: `动态链接器 ${interpreter} 在 OHOS 存在` };
  }
  return {
    sign: false,
    reason:
      `动态链接器 ${interpreter} 在 OHOS 不存在（设备只有 ${OHOS_AVAILABLE_INTERPRETERS.join("、")}），` +
      "签名后仍不可执行",
  };
}

// ── 工具调用 ──────────────────────────────────────────────────────────────────

/** binary-sign-tool 的一次调用结果。 */
export interface BinarySignToolResult {
  status: number;
  output: string;
}

/** binary-sign-tool 的调用入口（可注入，便于用例）。 */
export type BinarySignToolRunner = (args: string[]) => BinarySignToolResult;

/** 自签参数：`sign -mode localSign -selfSign 1 …`。 */
export function buildSelfSignArgs({
  inFile,
  outFile,
  keyAlias = SELF_SIGN_KEY_ALIAS,
}: {
  inFile: string;
  outFile: string;
  keyAlias?: string;
}): string[] {
  return [
    "sign",
    "-mode",
    "localSign",
    "-selfSign",
    "1",
    "-keyAlias",
    keyAlias,
    "-inFile",
    inFile,
    "-signAlg",
    SELF_SIGN_ALGORITHM,
    "-outFile",
    outFile,
  ];
}

/** 校验参数：`display-sign -inFile …`。 */
export function buildDisplaySignArgs({ inFile }: { inFile: string }): string[] {
  return ["display-sign", "-inFile", inFile];
}

/** display-sign 输出必须同时命中自签标记与成功标记。 */
export function assertSelfSignedOutput(output: string): void {
  const missing = [DISPLAY_SIGN_SELF_SIGN_MARKER, DISPLAY_SIGN_SUCCESS_MARKER].filter(
    (marker) => !output.includes(marker),
  );
  if (missing.length > 0) {
    throw new Error(`binary-sign-tool display-sign 输出缺少标记：${missing.join("、")}`);
  }
}

/** 造一个调用 CLT 里 binary-sign-tool 的执行器。 */
export function createBinarySignToolRunner({
  cltRoot,
  javaPath = "java",
}: {
  cltRoot: string;
  javaPath?: string;
}): BinarySignToolRunner {
  const jarPath = resolveOhosToolJar(cltRoot, BINARY_SIGN_TOOL_JAR);
  if (!jarPath) {
    throw new Error(
      `command-line-tools 缺少 binary-sign-tool（${join(cltRoot, BINARY_SIGN_TOOL_JAR)}）：` +
        "重装 command-line-tools，或把 DEVECO_CLI_CLT_PATH 指到正确的根目录",
    );
  }
  return (args: string[]) => {
    try {
      return runToolJar({ javaPath, jarPath, args });
    } catch (error) {
      throw new Error(
        `binary-sign-tool 执行失败（${javaPath}）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
}

// ── 签名 ──────────────────────────────────────────────────────────────────────

export interface SignedFileRecord {
  /** 文件绝对路径。 */
  path: string;
  /** 签名后文件的 sha256。 */
  digest: string;
}

export interface NativeSignResult {
  /** 是否签了。 */
  signed: boolean;
  /** 原因，进日志。 */
  reason: string;
  /** 签名后的文件摘要；未签时为 null。 */
  digest: string | null;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * 给一个 ELF 自签：先写临时文件再原子替换（工具会重写 ELF，不在原文件上就地覆盖），
 * 替换前用 display-sign 校验，校验不过直接失败。
 */
export function signNativeElf({
  filePath,
  runTool,
  // 临时文件名以点开头：HAP resfile 过滤点开头条目，构建被中断时残留的临时文件不会被打进包。
  tempName = `.zcode-selfsign-${basename(filePath)}.tmp`,
}: {
  filePath: string;
  runTool: BinarySignToolRunner;
  tempName?: string;
}): NativeSignResult {
  const info = parseElf(readFileSync(filePath));
  if (!info.isElf) {
    return { signed: false, reason: "非 ELF 文件", digest: null };
  }
  const decision = decideNativeSign(info.interpreter);
  if (!decision.sign) {
    return { signed: false, reason: decision.reason, digest: null };
  }

  const tempPath = join(dirname(filePath), tempName);
  try {
    const signResult = runTool(buildSelfSignArgs({ inFile: filePath, outFile: tempPath }));
    if (signResult.status !== 0) {
      throw new Error(
        `binary-sign-tool sign 失败（exit ${signResult.status}）：${signResult.output.trim()}`,
      );
    }
    const verifyResult = runTool(buildDisplaySignArgs({ inFile: tempPath }));
    if (verifyResult.status !== 0) {
      throw new Error(
        `binary-sign-tool display-sign 失败（exit ${verifyResult.status}）：${verifyResult.output.trim()}`,
      );
    }
    assertSelfSignedOutput(verifyResult.output);

    // 工具重写 ELF：先落临时文件，再原子替换原文件；权限位沿用原文件（只改 mode，不改字节）。
    chmodSync(tempPath, statSync(filePath).mode & 0o7777);
    renameSync(tempPath, filePath);
    return { signed: true, reason: decision.reason, digest: sha256File(filePath) };
  } finally {
    rmSync(tempPath, { force: true });
  }
}

/** 随包 ELF 的签名结果汇总。 */
export interface NativeSignSummary {
  /** 签了的文件。 */
  signed: SignedFileRecord[];
  /** 跳过的文件与原因。 */
  skipped: { path: string; reason: string }[];
}

/** 递归收集目录下的 ELF 文件。 */
export function collectNativeElfFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile()) continue;
      let head: Buffer;
      try {
        head = readFileSync(path).subarray(0, 4);
      } catch {
        continue;
      }
      if (head.length === 4 && head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
        found.push(path);
      }
    }
  };
  walk(root);
  return found.sort();
}

/** 给目录下的原生 ELF 逐个判定并签名。 */
export function signNativeElfFiles({
  root,
  runTool,
  log,
}: {
  root: string;
  runTool: BinarySignToolRunner;
  log?: (message: string) => void;
}): NativeSignSummary {
  const summary: NativeSignSummary = { signed: [], skipped: [] };
  for (const filePath of collectNativeElfFiles(root)) {
    const result = signNativeElf({ filePath, runTool });
    if (!result.signed) {
      summary.skipped.push({ path: filePath, reason: result.reason });
      log?.(`跳过 ${filePath}：${result.reason}`);
      continue;
    }
    summary.signed.push({ path: filePath, digest: result.digest ?? "" });
    log?.(`已自签 ${filePath}：${result.reason}`);
  }
  return summary;
}

/**
 * 签名后文件字节被改动即失配（真机表现为 merkle root 不匹配 → EPERM）。
 * 构建期用摘要复核，确保自签是该 ELF 的最后一步变换。
 */
export function assertSignedBytesUnchanged(records: readonly SignedFileRecord[]): void {
  for (const record of records) {
    const actual = sha256File(record.path);
    if (actual !== record.digest) {
      throw new Error(
        `自签后文件字节被改动（${record.path}）：签名与实际内容不匹配，真机会因 merkle root 不匹配拒绝执行`,
      );
    }
  }
}

// ── CI 断言 ───────────────────────────────────────────────────────────────────

/** HAP 内随包原生工具的路径前缀。 */
export const HAP_TOOLS_PREFIX = "resources/resfile/resources/tools/";

export interface VerifyBundledNativeToolsResult {
  /** 检查到的 ELF 数量。 */
  checked: number;
  /** 失败原因（空数组表示全部通过）。 */
  errors: string[];
}

// zip 读取：只读中央目录与目标条目，不整包进内存（与 ohos-app-pack.ts 的读法一致）。

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  localOffset: number;
}

interface ZipArchive {
  entries: ZipEntry[];
  read: (entry: ZipEntry) => Buffer;
  extractTo: (entry: ZipEntry, destination: string) => void;
  close: () => void;
}

/** 打开 zip：列出条目并提供按名读取 / 落盘。只读中央目录与目标条目，不整包进内存。 */
function openZip(zipPath: string): ZipArchive {
  const handle = openSync(zipPath, "r");
  const size = statSync(zipPath).size;
  const tailLength = Math.min(size, 66_000);
  const tail = Buffer.alloc(tailLength);
  readSync(handle, tail, 0, tailLength, size - tailLength);
  let eocd = -1;
  for (let index = tail.length - 22; index >= 0; index -= 1) {
    if (tail.readUInt32LE(index) === EOCD_SIGNATURE) {
      eocd = index;
      break;
    }
  }
  if (eocd === -1) {
    closeSync(handle);
    throw new Error(`不是合法的 zip：${zipPath}`);
  }
  const count = tail.readUInt16LE(eocd + 10);
  const centralOffset = tail.readUInt32LE(eocd + 16);
  const central = Buffer.alloc(size - centralOffset);
  readSync(handle, central, 0, central.length, centralOffset);

  const entries: ZipEntry[] = [];
  let cursor = 0;
  for (let index = 0; index < count; index += 1) {
    if (central.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      closeSync(handle);
      throw new Error(`zip central directory 损坏：${zipPath}`);
    }
    const method = central.readUInt16LE(cursor + 10);
    const compressedSize = central.readUInt32LE(cursor + 20);
    const nameLength = central.readUInt16LE(cursor + 28);
    const extraLength = central.readUInt16LE(cursor + 30);
    const commentLength = central.readUInt16LE(cursor + 32);
    const localOffset = central.readUInt32LE(cursor + 42);
    const name = central.toString("utf-8", cursor + 46, cursor + 46 + nameLength);
    entries.push({ name, method, compressedSize, localOffset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  const dataOf = (entry: ZipEntry): Buffer => {
    const header = Buffer.alloc(30);
    readSync(handle, header, 0, 30, entry.localOffset);
    if (header.readUInt32LE(0) !== LOCAL_SIGNATURE) throw new Error("zip local header 损坏");
    const dataOffset = entry.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    const raw = Buffer.alloc(entry.compressedSize);
    readSync(handle, raw, 0, entry.compressedSize, dataOffset);
    return entry.method === 0 ? raw : inflateRawSync(raw);
  };

  return {
    entries,
    read: (entry) => dataOf(entry),
    extractTo: (entry, destination) => writeFileSync(destination, dataOf(entry)),
    close: () => closeSync(handle),
  };
}

/** 从 .app（installer zip）里取出内层 HAP 的条目。 */
function findInnerHapEntry(entries: readonly ZipEntry[]): ZipEntry {
  const hap = entries.find((entry) => entry.name.startsWith("Contents/") && entry.name.endsWith(".hap"));
  if (!hap) throw new Error(".app 里没有内层 HAP（不是 installer 形态的 .app）");
  return hap;
}

/**
 * 断言 HAP（.hap 或 .app）里随包原生 ELF 的自签状态。
 *
 * 每个 ELF 落在两个互斥的桶里：
 * - 可在 OHOS 执行（静态链接，或解释器在 OHOS 存在）→ 必须带 `.codesign` 且 display-sign 通过；
 * - 不可在 OHOS 执行（glibc 动态链接）→ 必须不带 `.codesign`（打包期按同一判定跳过）。
 */
export function verifyBundledNativeTools({
  archivePath,
  runTool,
  log,
}: {
  archivePath: string;
  runTool: BinarySignToolRunner;
  log?: (message: string) => void;
}): VerifyBundledNativeToolsResult {
  const errors: string[] = [];
  const workDir = join(tmpdir(), `ohos-selfsign-${process.pid}-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });
  let archive: ZipArchive | null = null;
  let hap: ZipArchive | null = null;
  try {
    archive = openZip(archivePath);
    hap = archive;
    if (archivePath.endsWith(".app")) {
      const inner = findInnerHapEntry(archive.entries);
      const hapPath = join(workDir, basename(inner.name));
      archive.extractTo(inner, hapPath);
      hap = openZip(hapPath);
    }
    const entries = hap.entries.filter(
      (entry) => entry.name.startsWith(HAP_TOOLS_PREFIX) && !entry.name.endsWith("/"),
    );
    for (const entry of entries) {
      const extracted = join(workDir, basename(entry.name));
      hap.extractTo(entry, extracted);
      const info = parseElf(readFileSync(extracted));
      if (!info.isElf) {
        rmSync(extracted, { force: true });
        continue;
      }
      const decision = decideNativeSign(info.interpreter);
      if (decision.sign) {
        if (!info.hasCodesign) {
          errors.push(`${entry.name}：可执行于 OHOS（${decision.reason}）但缺 .codesign 段`);
        } else {
          const result = runTool(buildDisplaySignArgs({ inFile: extracted }));
          if (result.status !== 0) {
            errors.push(
              `${entry.name}：binary-sign-tool display-sign 失败（exit ${result.status}）：${result.output.trim()}`,
            );
          } else {
            try {
              assertSelfSignedOutput(result.output);
            } catch (error) {
              errors.push(`${entry.name}：${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
      } else if (info.hasCodesign) {
        errors.push(`${entry.name}：${decision.reason}，不应带 .codesign 段`);
      } else {
        log?.(`跳过 ${entry.name}：${decision.reason}`);
      }
      rmSync(extracted, { force: true });
    }
    return { checked: entries.length, errors };
  } finally {
    hap?.close();
    if (hap !== archive) archive?.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

// ── CLI ───────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const [command, target] = process.argv.slice(2);
  if (command !== "verify" || !target) {
    console.error("用法：ohos-binary-sign.ts verify <hap|app>");
    process.exitCode = 2;
    return;
  }
  const cltRoot = resolveCommandLineToolsRoot(process.env, process.platform);
  if (!cltRoot) {
    console.error("::error::未找到 OHOS command-line-tools（binary-sign-tool.jar 所在处）");
    process.exitCode = 1;
    return;
  }
  const runTool = createBinarySignToolRunner({ cltRoot });
  const result = verifyBundledNativeTools({
    archivePath: resolve(target),
    runTool,
    log: (message) => console.log(message),
  });
  if (result.errors.length > 0) {
    for (const error of result.errors) console.error(`::error::${error}`);
    console.error(`::error::随包原生 ELF 自签断言失败（${result.errors.length} 项）`);
    process.exitCode = 1;
    return;
  }
  console.log(`随包原生 ELF 自签断言通过（${result.checked} 个条目）`);
}

const entryPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (entryPath === fileURLToPath(import.meta.url)) {
  await main();
}
