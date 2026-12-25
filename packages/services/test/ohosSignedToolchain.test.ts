import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import {
  classifyOhosSelfSignStatus,
  createOhosSelfSignSigner,
  describeOhosSignStatus,
  ensureOhosSignedToolchains,
  type OhosSignToolRun,
  type OhosToolchainSignCandidate,
} from "../src/ohos/ohosSignedToolchain.js";

// impl-07「工具链 ELF 的按需原地自签」：只读判据 → 临时文件签名 → mv 覆盖 → 复核。

const SIGN_MARK = "SIGNED";
const BAD_HEADER_MARK = "BADHEADER";

const CANDIDATES: readonly OhosToolchainSignCandidate[] = [
  { relativePath: "toolchains/restool" },
  { relativePath: "toolchains/lib/hap-sign-tool" },
];

interface Fixture {
  /** 真实 CLT 根。 */
  cltRoot: string;
  /** 候选的真实路径。 */
  realPaths: string[];
  cleanup: () => void;
}

/** 假 CLT：两个候选条目 + 一个已带坏段头的条目。 */
function makeFixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "zcodex-toolchain-sign-"));
  const cltRoot = join(base, "clt");
  mkdirSync(join(cltRoot, "toolchains", "lib"), { recursive: true });
  writeFileSync(join(cltRoot, "toolchains", "restool"), "REAL RESTOOL\n");
  writeFileSync(join(cltRoot, "toolchains", "lib", "hap-sign-tool"), "REAL HAP SIGN TOOL\n");
  return {
    cltRoot,
    realPaths: [
      join(cltRoot, "toolchains", "restool"),
      join(cltRoot, "toolchains", "lib", "hap-sign-tool"),
    ],
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

/**
 * 假 selfsign：按真实 selfsign 的语义模拟——`--check` 只读，`--strip` 原地去段，
 * 裸调用原地追加，已带段时报 `already has a .codesign section`。
 */
function makeSelfSignRun(calls: string[][] = []): OhosSignToolRun {
  return async (args) => {
    calls.push([...args]);
    const [first, ...rest] = args;
    if (first === "--check") {
      const file = rest[0] ?? "";
      const content = readFileSync(file, "utf8");
      if (content.includes(BAD_HEADER_MARK)) {
        return { status: 1, output: `check failed: ${file} (bad ElfSignInfo header)` };
      }
      if (content.includes(SIGN_MARK)) {
        return { status: 0, output: `check ok: ${file}` };
      }
      return { status: 1, output: `check failed: ${file} (no .codesign section)` };
    }
    if (first === "--strip") {
      const file = rest[0] ?? "";
      const content = readFileSync(file, "utf8");
      if (!content.includes(SIGN_MARK)) {
        return { status: 0, output: `no .codesign section to strip: ${file}` };
      }
      writeFileSync(file, content.replace(SIGN_MARK, ""));
      return { status: 0, output: `stripped: ${file}` };
    }
    const file = first ?? "";
    const content = readFileSync(file, "utf8");
    if (content.includes(SIGN_MARK)) {
      return {
        status: 3,
        output: "error: already has a .codesign section; strip first or use --force",
      };
    }
    writeFileSync(file, `${content}${SIGN_MARK}\n`);
    return { status: 0, output: `selfsign ok: ${file} (in-place, append-only)` };
  };
}

test("候选已带有效签名：零写入零改写", async () => {
  const fixture = makeFixture();
  try {
    const realFile = fixture.realPaths[0] as string;
    writeFileSync(realFile, `PRE SIGNED\n${SIGN_MARK}\n`);
    const before = statSync(realFile);
    const beforeList = readdirSync(join(fixture.cltRoot, "toolchains")).sort();
    const calls: string[][] = [];
    const result = await ensureOhosSignedToolchains({
      realCltRoot: fixture.cltRoot,
      candidates: [CANDIDATES[0] as OhosToolchainSignCandidate],
      resolveSigner: () =>
        createOhosSelfSignSigner("fake-selfsign", { run: makeSelfSignRun(calls) }),
    });
    assert.equal(result.verified.length, 1);
    assert.equal(result.signed.length, 0);
    assert.equal(result.failures.length, 0);
    // 只跑了只读判据，没有任何写入动作
    assert.deepEqual(
      calls.map((call) => call[0]),
      ["--check"],
      "已签文件只做只读判据",
    );
    const after = statSync(realFile);
    assert.equal(readFileSync(realFile, "utf8"), `PRE SIGNED\n${SIGN_MARK}\n`);
    assert.equal(after.size, before.size);
    assert.equal(Math.round(after.mtimeMs), Math.round(before.mtimeMs));
    assert.deepEqual(readdirSync(join(fixture.cltRoot, "toolchains")).sort(), beforeList);
  } finally {
    fixture.cleanup();
  }
});

test("候选签名无效：签临时文件后 mv 覆盖真实文件并复核通过", async () => {
  const fixture = makeFixture();
  try {
    const realFile = fixture.realPaths[0] as string;
    const calls: string[][] = [];
    const result = await ensureOhosSignedToolchains({
      realCltRoot: fixture.cltRoot,
      candidates: [CANDIDATES[0] as OhosToolchainSignCandidate],
      resolveSigner: () =>
        createOhosSelfSignSigner("fake-selfsign", { run: makeSelfSignRun(calls) }),
    });
    assert.equal(result.signed.length, 1);
    assert.equal(result.verified.length, 0);
    assert.equal(result.failures.length, 0);
    assert.match(readFileSync(realFile, "utf8"), new RegExp(SIGN_MARK, "u"));
    // 签名发生在临时文件上：临时名带 pid + 随机后缀，且不是真实文件本身
    const stripped = calls.find((call) => call[0] === "--strip");
    assert.ok(stripped, "走的是 strip → sign 的自签流程");
    const tempPath = stripped[1] as string;
    assert.notEqual(tempPath, realFile);
    assert.match(
      tempPath,
      /\.zcode-sign-restool\.\d+\.[0-9a-f]{8}$/u,
      "临时文件名带 pid + 随机后缀",
    );
    assert.equal(
      tempPath.slice(0, tempPath.lastIndexOf("/")),
      join(fixture.cltRoot, "toolchains"),
      "临时文件与真实文件同目录",
    );
    // 临时文件已被 rename 覆盖掉，不留残留
    assert.deepEqual(readdirSync(join(fixture.cltRoot, "toolchains")).sort(), ["lib", "restool"]);
  } finally {
    fixture.cleanup();
  }
});

test("签名工具不可用：明确报错且真实文件与目录均未被写", async () => {
  const fixture = makeFixture();
  try {
    const realFile = fixture.realPaths[0] as string;
    const before = statSync(realFile);
    const beforeList = readdirSync(join(fixture.cltRoot, "toolchains")).sort();
    const result = await ensureOhosSignedToolchains({
      realCltRoot: fixture.cltRoot,
      candidates: CANDIDATES,
      resolveSigner: () => undefined,
    });
    assert.equal(result.signed.length, 0);
    assert.equal(result.failures.length, 1);
    assert.match(result.failures[0]?.reason ?? "", /签名工具不可用/u);
    const after = statSync(realFile);
    assert.equal(readFileSync(realFile, "utf8"), "REAL RESTOOL\n");
    assert.equal(after.size, before.size);
    assert.equal(Math.round(after.mtimeMs), Math.round(before.mtimeMs));
    assert.deepEqual(readdirSync(join(fixture.cltRoot, "toolchains")).sort(), beforeList);
  } finally {
    fixture.cleanup();
  }
});

test("自签失败：临时文件被删，真实文件保持原样", async () => {
  const fixture = makeFixture();
  try {
    const realFile = fixture.realPaths[0] as string;
    const beforeList = readdirSync(join(fixture.cltRoot, "toolchains")).sort();
    const result = await ensureOhosSignedToolchains({
      realCltRoot: fixture.cltRoot,
      candidates: [CANDIDATES[0] as OhosToolchainSignCandidate],
      resolveSigner: () =>
        createOhosSelfSignSigner("fake-selfsign", {
          run: async (args) => {
            const [first, ...rest] = args;
            if (first === "--check") {
              return { status: 1, output: `check failed: ${rest[0]} (no .codesign section)` };
            }
            return { status: 2, output: "selfsign: Operation not permitted" };
          },
        }),
    });
    assert.equal(result.signed.length, 0);
    assert.equal(result.failures.length, 1);
    assert.match(result.failures[0]?.reason ?? "", /临时文件自签失败/u);
    assert.equal(readFileSync(realFile, "utf8"), "REAL RESTOOL\n");
    assert.deepEqual(readdirSync(join(fixture.cltRoot, "toolchains")).sort(), beforeList);
  } finally {
    fixture.cleanup();
  }
});

test("并发调用只执行一次（进程内互斥）", async () => {
  const fixture = makeFixture();
  try {
    const calls: string[][] = [];
    const options = {
      realCltRoot: fixture.cltRoot,
      candidates: [CANDIDATES[0] as OhosToolchainSignCandidate],
      resolveSigner: () =>
        createOhosSelfSignSigner("fake-selfsign", { run: makeSelfSignRun(calls) }),
    };
    const first = ensureOhosSignedToolchains(options);
    const second = ensureOhosSignedToolchains(options);
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.signed.length, 1);
    assert.equal(secondResult.signed.length, 1);
    // 单次执行的调用序列：check(真实) → strip(临时) → sign(临时) → check(临时) → check(真实)
    assert.equal(calls.length, 5, "并发调用共享同一次执行，签名工具只被调起一次");
    const realFile = fixture.realPaths[0] as string;
    const tempPath = calls[1]?.[1] ?? "";
    assert.deepEqual(calls[0], ["--check", realFile]);
    assert.deepEqual(calls[1], ["--strip", tempPath]);
    assert.deepEqual(calls[2], [tempPath]);
    assert.deepEqual(calls[3], ["--check", tempPath]);
    assert.deepEqual(calls[4], ["--check", realFile]);
  } finally {
    fixture.cleanup();
  }
});

test("状态命中即跳过：连只读判据都不跑", async () => {
  const fixture = makeFixture();
  try {
    const statePath = join(fixture.cltRoot, "..", "toolchain-sign-state.json");
    const calls: string[][] = [];
    const options = {
      realCltRoot: fixture.cltRoot,
      candidates: CANDIDATES,
      resolveSigner: () =>
        createOhosSelfSignSigner("fake-selfsign", { run: makeSelfSignRun(calls) }),
      statePath,
    };
    const first = await ensureOhosSignedToolchains(options);
    assert.equal(first.signed.length, 2);
    const callsAfterFirst = calls.length;
    assert.ok(callsAfterFirst > 0);

    const second = await ensureOhosSignedToolchains(options);
    assert.equal(second.cached.length, 2);
    assert.equal(second.signed.length, 0);
    assert.equal(second.verified.length, 0);
    assert.equal(calls.length, callsAfterFirst, "命中状态文件时不再调签名工具");
  } finally {
    fixture.cleanup();
  }
});

test("真实文件变化后重新签", async () => {
  const fixture = makeFixture();
  try {
    const statePath = join(fixture.cltRoot, "..", "toolchain-sign-state.json");
    const calls: string[][] = [];
    const options = {
      realCltRoot: fixture.cltRoot,
      candidates: [CANDIDATES[0] as OhosToolchainSignCandidate],
      resolveSigner: () =>
        createOhosSelfSignSigner("fake-selfsign", { run: makeSelfSignRun(calls) }),
      statePath,
    };
    const first = await ensureOhosSignedToolchains(options);
    assert.equal(first.signed.length, 1);

    // 真实文件内容与 mtime 都变：必须重新签
    const realFile = fixture.realPaths[0] as string;
    writeFileSync(realFile, "REAL RESTOOL v2\n");
    const stamp = new Date(2030, 0, 2);
    utimesSync(realFile, stamp, stamp);

    const second = await ensureOhosSignedToolchains(options);
    assert.equal(second.cached.length, 0);
    assert.equal(second.signed.length, 1);
    assert.match(readFileSync(realFile, "utf8"), /REAL RESTOOL v2/u);
  } finally {
    fixture.cleanup();
  }
});

test("状态文件写入前重新读取并合并，不丢既有条目", async () => {
  const fixture = makeFixture();
  try {
    const statePath = join(fixture.cltRoot, "..", "toolchain-sign-state.json");
    writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        entries: { "toolchains/t1": { size: 1, mtimeMs: 2, state: "signed" } },
      }),
    );
    await ensureOhosSignedToolchains({
      realCltRoot: fixture.cltRoot,
      candidates: [CANDIDATES[0] as OhosToolchainSignCandidate],
      resolveSigner: () => createOhosSelfSignSigner("fake-selfsign", { run: makeSelfSignRun() }),
      statePath,
    });
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as {
      entries: Record<string, { state: string }>;
    };
    assert.equal(parsed.entries["toolchains/t1"]?.state, "signed", "既有条目保留");
    assert.equal(parsed.entries["toolchains/restool"]?.state, "signed", "本次条目写入");
  } finally {
    fixture.cleanup();
  }
});

test("三类 selfsign 状态文案区分", async () => {
  assert.equal(
    classifyOhosSelfSignStatus("check failed: /x (bad ElfSignInfo header)"),
    "bad-header",
  );
  assert.equal(classifyOhosSelfSignStatus("check failed: /x (no .codesign section)"), "no-section");
  assert.equal(
    classifyOhosSelfSignStatus(
      "error: already has a .codesign section; strip first or use --force",
    ),
    "already-signed",
  );
  const texts = [
    describeOhosSignStatus("no-section"),
    describeOhosSignStatus("bad-header"),
    describeOhosSignStatus("already-signed"),
  ];
  assert.equal(new Set(texts).size, 3, "三种状态的文案互不相同");
  assert.match(texts[0] ?? "", /no \.codesign section/u);
  assert.match(texts[1] ?? "", /bad ElfSignInfo header/u);
  assert.match(texts[2] ?? "", /already has a \.codesign section/u);
});

test("段头无效的候选：失败原因点名 bad ElfSignInfo header", async () => {
  const fixture = makeFixture();
  try {
    const realFile = fixture.realPaths[0] as string;
    writeFileSync(realFile, `${BAD_HEADER_MARK}\n`);
    const result = await ensureOhosSignedToolchains({
      realCltRoot: fixture.cltRoot,
      candidates: [CANDIDATES[0] as OhosToolchainSignCandidate],
      resolveSigner: () => createOhosSelfSignSigner("fake-selfsign", { run: makeSelfSignRun() }),
    });
    assert.equal(result.signed.length, 0);
    assert.equal(result.failures.length, 1);
    assert.match(result.failures[0]?.reason ?? "", /bad ElfSignInfo header/u);
  } finally {
    fixture.cleanup();
  }
});
