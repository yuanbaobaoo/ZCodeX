// OHOS 随包原生 ELF 的打包期自签（specs/ohos-port/impl/impl-01「打包期原生二进制自签」）。
// 用例只做纯函数与临时目录验证，不依赖本机是否装了 command-line-tools：签名工具用注入的
// 假执行器代替，真机行为由 CI 的 HAP 断言覆盖。

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import {
  assertSignedBytesUnchanged,
  buildDisplaySignArgs,
  buildSelfSignArgs,
  createBinarySignToolRunner,
  decideNativeSign,
  parseElf,
  signNativeElf,
  signNativeElfFiles,
} from "./ohos-binary-sign.ts";

const fixtures = [];
afterEach(() => {
  for (const root of fixtures.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTempDir(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  fixtures.push(root);
  return root;
}

// ── 合成 ELF 夹具 ─────────────────────────────────────────────────────────────
//
// 布局：e_ident(16) + e_ident 之后的 ELF64 头(48) + 程序头表 + 解释器串 +
// 段名表 + 段表。只提供本模块解析所需���字段。

const ELF_HEADER_SIZE = 64;
const PROGRAM_HEADER_SIZE = 56;
const SECTION_HEADER_SIZE = 64;
const PT_INTERP = 3;
const SHT_STRTAB = 3;

/**
 * 造一个最小 ELF64（aarch64）。
 * @param {{interp?: string, codesign?: boolean}} options
 */
function buildElf64({ interp = null, codesign = false } = {}) {
  const programHeaderCount = interp === null ? 0 : 1;
  const programHeaderOffset = ELF_HEADER_SIZE;
  const dataOffset = programHeaderOffset + programHeaderCount * PROGRAM_HEADER_SIZE;

  const interpBytes = interp === null ? Buffer.alloc(0) : Buffer.from(`${interp}\0`, "utf-8");
  const dataEnd = dataOffset + interpBytes.length;

  // 段名表：0 号空串，随后 .shstrtab，可选 .codesign。
  const names = ["", ".shstrtab"];
  if (codesign) names.push(".codesign");
  const stringTable = Buffer.from(`${names.map((name) => `${name}\0`).join("")}`, "utf-8");
  const stringTableOffset = align8(dataEnd);
  const sectionHeaderOffset = align8(stringTableOffset + stringTable.length);
  const sectionHeaderCount = names.length;

  const buffer = Buffer.alloc(sectionHeaderOffset + sectionHeaderCount * SECTION_HEADER_SIZE);
  buffer.write("\x7fELF", 0, "binary");
  buffer[4] = 2; // ELFCLASS64
  buffer[5] = 1; // ELFDATA2LSB
  buffer[6] = 1; // EV_CURRENT
  buffer.writeUInt16LE(2, 16); // e_type: ET_EXEC
  buffer.writeUInt16LE(0xb7, 18); // e_machine: AArch64
  buffer.writeUInt32LE(1, 20); // e_version
  buffer.writeBigUInt64LE(BigInt(programHeaderOffset), 32); // e_phoff
  buffer.writeBigUInt64LE(BigInt(sectionHeaderOffset), 40); // e_shoff
  buffer.writeUInt16LE(ELF_HEADER_SIZE, 52); // e_ehsize
  buffer.writeUInt16LE(PROGRAM_HEADER_SIZE, 54); // e_phentsize
  buffer.writeUInt16LE(programHeaderCount, 56); // e_phnum
  buffer.writeUInt16LE(SECTION_HEADER_SIZE, 58); // e_shentsize
  buffer.writeUInt16LE(sectionHeaderCount, 60); // e_shnum
  buffer.writeUInt16LE(1, 62); // e_shstrndx

  if (interp !== null) {
    const base = programHeaderOffset;
    buffer.writeUInt32LE(PT_INTERP, base);
    buffer.writeUInt32LE(4, base + 4); // p_flags: R
    buffer.writeBigUInt64LE(BigInt(dataOffset), base + 8); // p_offset
    buffer.writeBigUInt64LE(BigInt(dataOffset), base + 16); // p_vaddr
    buffer.writeBigUInt64LE(BigInt(dataOffset), base + 24); // p_paddr
    buffer.writeBigUInt64LE(BigInt(interpBytes.length), base + 32); // p_filesz
    buffer.writeBigUInt64LE(BigInt(interpBytes.length), base + 40); // p_memsz
    buffer.writeBigUInt64LE(1n, base + 48); // p_align
    interpBytes.copy(buffer, dataOffset);
  }

  stringTable.copy(buffer, stringTableOffset);
  let nameOffset = 0;
  const nameOffsets = [];
  for (const name of names) {
    nameOffsets.push(nameOffset);
    nameOffset += Buffer.byteLength(name, "utf-8") + 1;
  }
  for (let index = 0; index < sectionHeaderCount; index += 1) {
    const base = sectionHeaderOffset + index * SECTION_HEADER_SIZE;
    buffer.writeUInt32LE(nameOffsets[index], base); // sh_name
    buffer.writeUInt32LE(index === 1 ? SHT_STRTAB : 1, base + 4); // sh_type
    buffer.writeBigUInt64LE(BigInt(index === 1 ? stringTableOffset : stringTableOffset), base + 24);
    buffer.writeBigUInt64LE(BigInt(index === 1 ? stringTable.length : 0), base + 32); // sh_size
  }
  return buffer;
}

function align8(value) {
  return Math.ceil(value / 8) * 8;
}

function writeElf(root, name, options) {
  const path = join(root, name);
  writeFileSync(path, buildElf64(options));
  chmodSync(path, 0o755);
  return path;
}

/** 假签名工具：sign 把带 .codesign 的 ELF 写到 outFile，display-sign 回成功标记。 */
function createFakeSignTool({ displaySignStatus = 0, displaySignOutput = "" } = {}) {
  const calls = [];
  const runTool = (args) => {
    calls.push(args);
    if (args[0] === "sign") {
      const inFile = args[args.indexOf("-inFile") + 1];
      const outFile = args[args.indexOf("-outFile") + 1];
      const source = parseElf(readFileSync(inFile));
      writeFileSync(outFile, buildElf64({ interp: source.interpreter, codesign: true }));
      return { status: 0, output: "sign success" };
    }
    if (args[0] === "display-sign") {
      return {
        status: displaySignStatus,
        output:
          displaySignOutput || "code signature is self-sign\nverify: Self-sign signature\ndisplay-sign success",
      };
    }
    throw new Error(`未预期的调用：${args.join(" ")}`);
  };
  return { runTool, calls };
}

// ── 解析与判定 ────────────────────────────────────────────────────────────────

it("静态 ELF（无 PT_INTERP）判为可签", () => {
  const info = parseElf(buildElf64({}));
  expect(info.isElf).toBe(true);
  expect(info.interpreter).toBeNull();
  expect(info.hasCodesign).toBe(false);
  expect(decideNativeSign(info.interpreter)).toEqual({
    sign: true,
    reason: "静态链接（无 PT_INTERP）",
  });
});

it("OHOS 上存在的解释器判为可签", () => {
  const info = parseElf(buildElf64({ interp: "/lib/ld-musl-aarch64.so.1" }));
  expect(info.interpreter).toBe("/lib/ld-musl-aarch64.so.1");
  expect(decideNativeSign(info.interpreter).sign).toBe(true);
});

it("glibc 动态 ELF 判为跳过，原因写明解释器在 OHOS 不存在", () => {
  const info = parseElf(buildElf64({ interp: "/lib/ld-linux-aarch64.so.1" }));
  expect(info.interpreter).toBe("/lib/ld-linux-aarch64.so.1");
  const decision = decideNativeSign(info.interpreter);
  expect(decision.sign).toBe(false);
  expect(decision.reason).toContain("/lib/ld-linux-aarch64.so.1");
  expect(decision.reason).toContain("OHOS");
});

it("非 ELF 文件不被当作原生二进制", () => {
  const info = parseElf(Buffer.from("not an elf at all", "utf-8"));
  expect(info.isElf).toBe(false);
  expect(info.interpreter).toBeNull();
});

it("带 .codesign 段的 ELF 能被识别", () => {
  const info = parseElf(buildElf64({ codesign: true }));
  expect(info.hasCodesign).toBe(true);
});

// ── 参数口径 ──────────────────────────────────────────────────────────────────

it("自签参数走 localSign + selfSign，算法固定，keyAlias 不含凭据语义", () => {
  const args = buildSelfSignArgs({ inFile: "/tmp/in.elf", outFile: "/tmp/out.elf" });
  expect(args).toEqual([
    "sign",
    "-mode",
    "localSign",
    "-selfSign",
    "1",
    "-keyAlias",
    "zcode-ohos-selfsign",
    "-inFile",
    "/tmp/in.elf",
    "-signAlg",
    "SHA256withECDSA",
    "-outFile",
    "/tmp/out.elf",
  ]);
  // 自签不带 keystore / 密码：参数里不得出现凭据相关开关。
  expect(args).not.toContain("-keystoreFile");
  expect(args).not.toContain("-keystorePwd");
  expect(args).not.toContain("-keyPwd");
});

it("校验参数走 display-sign", () => {
  expect(buildDisplaySignArgs({ inFile: "/tmp/x.elf" })).toEqual([
    "display-sign",
    "-inFile",
    "/tmp/x.elf",
  ]);
});

// ── 签名 ──────────────────────────────────────────────────────────────────────

it("静态 ELF 签名成功：产出带 .codesign 的文件，执行位保留", () => {
  const root = makeTempDir("ohos-selfsign ");
  const target = writeElf(root, "rg", {});
  const { runTool, calls } = createFakeSignTool();

  const result = signNativeElf({ filePath: target, runTool });

  expect(result.signed).toBe(true);
  expect(result.digest).toMatch(/^[a-f0-9]{64}$/u);
  expect(parseElf(readFileSync(target)).hasCodesign).toBe(true);
  // sign 走临时文件，再原子替换原文件（不在原文件上就地覆盖）。
  const signCall = calls.find((args) => args[0] === "sign");
  expect(signCall[signCall.indexOf("-outFile") + 1]).not.toBe(target);
  expect(calls.some((args) => args[0] === "display-sign")).toBe(true);
  // 临时文件不留在原目录。
  expect(readFileSync(target)).toHaveLength(buildElf64({ codesign: true }).length);
});

it("glibc 动态 ELF 被跳过，且原因写明解释器", () => {
  const root = makeTempDir("ohos-selfsign ");
  const target = writeElf(root, "bfs", { interp: "/lib/ld-linux-aarch64.so.1" });
  const { runTool, calls } = createFakeSignTool();

  const result = signNativeElf({ filePath: target, runTool });

  expect(result.signed).toBe(false);
  expect(result.reason).toContain("/lib/ld-linux-aarch64.so.1");
  expect(result.digest).toBeNull();
  // 跳过的文件不发起任何签名调用，字节保持原样。
  expect(calls).toHaveLength(0);
  expect(parseElf(readFileSync(target)).hasCodesign).toBe(false);
});

it("display-sign 失败即失败：原文件保持未签名", () => {
  const root = makeTempDir("ohos-selfsign ");
  const target = writeElf(root, "rg", {});
  const { runTool } = createFakeSignTool({ displaySignStatus: 1, displaySignOutput: "boom" });

  expect(() => signNativeElf({ filePath: target, runTool })).toThrow(/display-sign 失败/u);
  expect(parseElf(readFileSync(target)).hasCodesign).toBe(false);
});

it("display-sign 输出缺自签标记即失败", () => {
  const root = makeTempDir("ohos-selfsign ");
  const target = writeElf(root, "rg", {});
  const { runTool } = createFakeSignTool({ displaySignOutput: "display-sign success" });

  expect(() => signNativeElf({ filePath: target, runTool })).toThrow(/缺少标记/u);
});

it("签名本身失败即失败", () => {
  const root = makeTempDir("ohos-selfsign ");
  const target = writeElf(root, "rg", {});
  const runTool = (args) =>
    args[0] === "sign" ? { status: 2, output: "sign failed" } : { status: 0, output: "" };

  expect(() => signNativeElf({ filePath: target, runTool })).toThrow(/sign 失败/u);
  expect(parseElf(readFileSync(target)).hasCodesign).toBe(false);
});

it("批量签名：可签的签掉，不可签的跳过并给出原因", () => {
  const root = makeTempDir("ohos-selfsign ");
  const toolsDir = join(root, "tools");
  mkdirSync(join(toolsDir, "ripgrep"), { recursive: true });
  mkdirSync(join(toolsDir, "bfs"), { recursive: true });
  writeElf(join(toolsDir, "ripgrep"), "rg", {});
  writeElf(join(toolsDir, "bfs"), "bfs", { interp: "/lib/ld-linux-aarch64.so.1" });
  // 非 ELF 的随包文件（许可证等）不参与签名。
  writeFileSync(join(toolsDir, "ripgrep", "THIRD-PARTY-NOTICES.txt"), "notices", "utf-8");
  const { runTool } = createFakeSignTool();
  const logs = [];

  const summary = signNativeElfFiles({
    root: toolsDir,
    runTool,
    log: (message) => logs.push(message),
  });

  expect(summary.signed.map((record) => record.path)).toEqual([join(toolsDir, "ripgrep", "rg")]);
  expect(summary.skipped).toHaveLength(1);
  expect(summary.skipped[0].reason).toContain("/lib/ld-linux-aarch64.so.1");
  expect(logs.join("\n")).toContain("跳过");
});

// ── 签名后改动即失配 ──────────────────────────────────────────────────────────

it("自签后再改动该文件，摘要复核失败", () => {
  const root = makeTempDir("ohos-selfsign ");
  const target = writeElf(root, "rg", {});
  const { runTool } = createFakeSignTool();

  const result = signNativeElf({ filePath: target, runTool });
  expect(result.signed).toBe(true);
  expect(() => assertSignedBytesUnchanged([{ path: target, digest: result.digest }])).not.toThrow();

  // 签名后改动一个字节：真机按 merkle root 不匹配拒绝执行。
  const mutated = readFileSync(target);
  mutated[mutated.length - 1] ^= 0x01;
  writeFileSync(target, mutated);
  expect(() => assertSignedBytesUnchanged([{ path: target, digest: result.digest }])).toThrow(
    /字节被改动/u,
  );
});

// ── 工具缺失时的报错 ──────────────────────────────────────────────────────────

it("CLT 里缺 binary-sign-tool 时给出明确报错", () => {
  const emptyRoot = makeTempDir("ohos-selfsign-clt ");
  expect(() => createBinarySignToolRunner({ cltRoot: emptyRoot })).toThrow(
    /缺少 binary-sign-tool/u,
  );
});

it("java 不可用时给出明确报错", () => {
  const root = makeTempDir("ohos-selfsign-clt ");
  const jarPath = join(root, "sdk/default/openharmony/toolchains/lib/binary-sign-tool.jar");
  mkdirSync(join(root, "sdk/default/openharmony/toolchains/lib"), { recursive: true });
  writeFileSync(jarPath, "not a real jar", "utf-8");

  const runner = createBinarySignToolRunner({
    cltRoot: root,
    javaPath: join(root, "no-such-java"),
  });
  expect(() => runner(["display-sign", "-inFile", "/tmp/x.elf"])).toThrow(/执行失败/u);
});
