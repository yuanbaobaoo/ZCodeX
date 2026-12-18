import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OHOS_SANDBOX_FILES } from "../src/ohos/ohosDevDataRoot.js";
import { applyOhosExecShimToProcessEnv } from "../src/ohos/ohosExecShim.js";
import { ensureOhosTmpDir, ohosTmpDirPath } from "../src/ohos/ohosTmpDir.js";
import { resolveDefaultSpawnCwd } from "../src/ohos/ohosSpawnCwd.js";

test("ensureOhosTmpDir: 创建沙箱内的 .zcode/tmp 且权限 0700", () => {
  const base = mkdtempSync(join(tmpdir(), "zcode-ohos-tmp-"));
  try {
    const dir = ensureOhosTmpDir(base);
    assert.equal(dir, join(base, ".zcode", "tmp"));
    assert.equal(dir, ohosTmpDirPath(base));
    assert.equal(statSync(dir!).mode & 0o777, 0o700);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("ensureOhosTmpDir: 目录已存在时幂等", () => {
  const base = mkdtempSync(join(tmpdir(), "zcode-ohos-tmp-"));
  try {
    const first = ensureOhosTmpDir(base);
    const second = ensureOhosTmpDir(base);
    assert.equal(first, second);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("resolveDefaultSpawnCwd: 非 OHOS 保持 process.cwd()", () => {
  assert.equal(resolveDefaultSpawnCwd("darwin"), process.cwd());
});

test("applyOhosExecShimToProcessEnv: shim 缺失时不注入、存在时前置且幂等", () => {
  const saved = process.env.LD_PRELOAD;
  try {
    delete process.env.LD_PRELOAD;
    assert.equal(
      applyOhosExecShimToProcessEnv(() => false),
      false,
      "shim 缺失不注入",
    );
    assert.equal(process.env.LD_PRELOAD, undefined);

    assert.equal(
      applyOhosExecShimToProcessEnv(() => true),
      true,
    );
    const injected = process.env.LD_PRELOAD ?? "";
    assert.match(injected, /libzcode_exec_shim\.so$/);
    applyOhosExecShimToProcessEnv(() => true);
    assert.equal(process.env.LD_PRELOAD, injected, "重复调用不叠加");

    process.env.LD_PRELOAD = "/system/lib64/libother.so";
    applyOhosExecShimToProcessEnv(() => true);
    assert.equal(
      process.env.LD_PRELOAD,
      `${injected}:/system/lib64/libother.so`,
      "已有预加载项保留在后",
    );
  } finally {
    if (saved === undefined) delete process.env.LD_PRELOAD;
    else process.env.LD_PRELOAD = saved;
  }
});

// 隐藏缺陷的回归：真实 home 在没有全盘权限时不可读，以它作 spawn cwd 会直接失败，
// agent 的 Bash 与终端因此不可用（impl-03 §4、impl-04）。
test("resolveDefaultSpawnCwd: OHOS 且真实 home 可读时落到真实 home", () => {
  const home = mkdtempSync(join(tmpdir(), "zcode-ohos-cwd-"));
  const previous = process.env.ZCODE_OHOS_REAL_HOME;
  process.env.ZCODE_OHOS_REAL_HOME = home;
  try {
    assert.equal(resolveDefaultSpawnCwd("ohos"), home);
    assert.equal(resolveDefaultSpawnCwd("openharmony"), home);
  } finally {
    if (previous === undefined) delete process.env.ZCODE_OHOS_REAL_HOME;
    else process.env.ZCODE_OHOS_REAL_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test("resolveDefaultSpawnCwd: OHOS 且真实 home 不可读时落应用沙箱", () => {
  const missing = join(tmpdir(), "zcode-ohos-cwd-missing-home");
  const previous = process.env.ZCODE_OHOS_REAL_HOME;
  process.env.ZCODE_OHOS_REAL_HOME = missing;
  try {
    assert.equal(resolveDefaultSpawnCwd("ohos"), OHOS_SANDBOX_FILES);
    assert.equal(resolveDefaultSpawnCwd("openharmony"), OHOS_SANDBOX_FILES);
  } finally {
    if (previous === undefined) delete process.env.ZCODE_OHOS_REAL_HOME;
    else process.env.ZCODE_OHOS_REAL_HOME = previous;
  }
});
