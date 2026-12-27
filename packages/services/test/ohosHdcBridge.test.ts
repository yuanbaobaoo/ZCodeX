import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import {
  applyOhosUserShellEnvToProcessEnv,
  ensureOhosHdcDirectLauncher,
  ohosSshWrapperBinDir,
} from "../src/ohos/ohosUserShellEnv.js";

// impl-07：zcode 自身子进程里的 hdc 统一走随包 hdc-direct；早期版本留在桥目录里的
// devecocli 启动器/镜像根/自签状态属应用自产文件，启动时清理，用户自己的同名文件不动。

function makeSandboxBase(): string {
  return mkdtempSync(join(tmpdir(), "zcodex-bridge-"));
}

test("ensureOhosHdcDirectLauncher: hdc 与 hdc-direct 同门禁，hdc 转发到 hdc-direct", () => {
  const base = makeSandboxBase();
  try {
    const binDir = ensureOhosHdcDirectLauncher(base, undefined);
    assert.equal(binDir, ohosSshWrapperBinDir(base));
    const hdcPath = join(binDir as string, "hdc");
    const directPath = join(binDir as string, "hdc-direct");
    assert.equal(existsSync(directPath), true);
    assert.equal(existsSync(hdcPath), true);
    const content = readFileSync(hdcPath, "utf8");
    assert.match(content, /^#!\/bin\/sh/u);
    assert.match(content, /HDC_KEY_DIR=/u);
    assert.match(content, /\.zcode\/bridge\/hdc/u);
    assert.match(content, new RegExp(`exec "${directPath}" "\\$@"`, "u"));
    // hdc 只是转发器：随包 CLI 路径与 node 解析留在 hdc-direct 里。
    assert.doesNotMatch(content, /node-runtime|command -v node/u);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("ensureOhosHdcDirectLauncher: 桥目录不可建时两个启动器都不生成", () => {
  const base = makeSandboxBase();
  try {
    // .zcode 被普通文件占住：桥目录建不出来。
    writeFileSync(join(base, ".zcode"), "blocked", "utf8");
    assert.equal(ensureOhosHdcDirectLauncher(base, undefined), undefined);
    assert.equal(existsSync(join(base, ".zcode", "bridge", "bin", "hdc")), false);
    assert.equal(existsSync(join(base, ".zcode", "bridge", "bin", "hdc-direct")), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("applyOhosUserShellEnvToProcessEnv: 桥目录前置 PATH，HDC_KEY_DIR 落应用数据目录", () => {
  const base = makeSandboxBase();
  const saved = {
    PATH: process.env.PATH,
    ZCODE_OHOS_REAL_HOME: process.env.ZCODE_OHOS_REAL_HOME,
    ZCODE_OHOS_HDC_BRIDGE: process.env.ZCODE_OHOS_HDC_BRIDGE,
    HDC_KEY_DIR: process.env.HDC_KEY_DIR,
  };
  try {
    delete process.env.ZCODE_OHOS_HDC_BRIDGE;
    process.env.PATH = "/snapshot/bin:/usr/bin";

    applyOhosUserShellEnvToProcessEnv(() => {}, base);
    const binDir = ohosSshWrapperBinDir(base);
    assert.equal(process.env.PATH, `${binDir}:/snapshot/bin:/usr/bin`, "桥目录前置");
    assert.equal(process.env.HDC_KEY_DIR, join(base, ".zcode", "bridge", "hdc"));
    assert.equal(existsSync(join(binDir, "hdc")), true);
    assert.equal(existsSync(join(binDir, "hdc-direct")), true);
    // 桥目录里只有 hdc / hdc-direct（加 ssh 配置存在时的 ssh/scp），没有应用生成的 devecocli。
    assert.equal(existsSync(join(binDir, "devecocli")), false);
    assert.equal(existsSync(join(base, ".zcode", "bridge", "devecocli-clt")), false);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
  }
});

test("applyOhosUserShellEnvToProcessEnv: 清理按两种生成标记识别，设备上残留的启动器仍被清掉", () => {
  const base = makeSandboxBase();
  const saved = {
    PATH: process.env.PATH,
    ZCODE_OHOS_REAL_HOME: process.env.ZCODE_OHOS_REAL_HOME,
    ZCODE_OHOS_HDC_BRIDGE: process.env.ZCODE_OHOS_HDC_BRIDGE,
    HDC_KEY_DIR: process.env.HDC_KEY_DIR,
  };
  try {
    const binDir = ohosSshWrapperBinDir(base);
    mkdirSync(binDir, { recursive: true });
    // 设备上残留的启动器：首行带另一种生成标记。
    writeFileSync(
      join(binDir, "hdc"),
      "#!/bin/sh\n# zcode-ohos 生成（可安全删除，下次启动重建）。\nexec /bin/true\n",
      { mode: 0o755 },
    );
    // 用户自己放的文件：没有生成标记，清理时必须保留。
    writeFileSync(join(binDir, "hdc-direct"), "#!/bin/sh\nexec /bin/true\n", { mode: 0o755 });

    process.env.ZCODE_OHOS_HDC_BRIDGE = "0";
    process.env.PATH = "/snapshot/bin:/usr/bin";
    applyOhosUserShellEnvToProcessEnv(() => {}, base);

    assert.equal(existsSync(join(binDir, "hdc")), false, "带旧标记的启动器被清理");
    assert.equal(existsSync(join(binDir, "hdc-direct")), true, "不带标记的文件保留");
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
  }
});

test("applyOhosUserShellEnvToProcessEnv: 启动时清掉早期版本的 devecocli 产物", () => {
  const base = makeSandboxBase();
  const saved = {
    PATH: process.env.PATH,
    ZCODE_OHOS_REAL_HOME: process.env.ZCODE_OHOS_REAL_HOME,
    ZCODE_OHOS_HDC_BRIDGE: process.env.ZCODE_OHOS_HDC_BRIDGE,
    HDC_KEY_DIR: process.env.HDC_KEY_DIR,
  };
  try {
    const binDir = ohosSshWrapperBinDir(base);
    mkdirSync(binDir, { recursive: true });
    // 早期版本的应用自产产物：带生成标记的 devecocli 启动器、按名清理的自修脚本、
    // 镜像 CLT 根与自签状态文件——都是应用在自家数据根里生成的。
    writeFileSync(
      join(binDir, "devecocli"),
      "#!/bin/sh\n# ZCodeX 生成（可安全删除，下次启动重建）。\nexec /bin/true\n",
      { mode: 0o755 },
    );
    writeFileSync(join(binDir, "devecocli-selfsign-repair"), "#!/bin/sh\n", { mode: 0o755 });
    mkdirSync(join(base, ".zcode", "bridge", "devecocli-clt", "node", "bin"), { recursive: true });
    writeFileSync(join(base, ".zcode", "bridge", "toolchain-sign-state.json"), "{}\n", "utf8");

    delete process.env.ZCODE_OHOS_HDC_BRIDGE;
    process.env.PATH = "/snapshot/bin:/usr/bin";
    applyOhosUserShellEnvToProcessEnv(() => {}, base);

    assert.equal(existsSync(join(binDir, "devecocli")), false, "devecocli 启动器被清理");
    assert.equal(existsSync(join(binDir, "devecocli-selfsign-repair")), false, "自修脚本被清理");
    assert.equal(
      existsSync(join(base, ".zcode", "bridge", "devecocli-clt")),
      false,
      "镜像根被清理",
    );
    assert.equal(
      existsSync(join(base, ".zcode", "bridge", "toolchain-sign-state.json")),
      false,
      "自签状态被清理",
    );
    // 本次生成的桥产物保持不动
    assert.equal(existsSync(join(binDir, "hdc")), true);
    assert.equal(existsSync(join(binDir, "hdc-direct")), true);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
  }
});

test("applyOhosUserShellEnvToProcessEnv: 用户自己的 devecocli 没有生成标记，不被清理", () => {
  const base = makeSandboxBase();
  const saved = {
    PATH: process.env.PATH,
    ZCODE_OHOS_REAL_HOME: process.env.ZCODE_OHOS_REAL_HOME,
    ZCODE_OHOS_HDC_BRIDGE: process.env.ZCODE_OHOS_HDC_BRIDGE,
    HDC_KEY_DIR: process.env.HDC_KEY_DIR,
  };
  try {
    const binDir = ohosSshWrapperBinDir(base);
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, "devecocli"), "#!/bin/sh\nexec /bin/true\n", { mode: 0o755 });

    delete process.env.ZCODE_OHOS_HDC_BRIDGE;
    process.env.PATH = "/snapshot/bin:/usr/bin";
    applyOhosUserShellEnvToProcessEnv(() => {}, base);

    assert.equal(existsSync(join(binDir, "devecocli")), true, "用户自己的文件保留");
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
  }
});

test("applyOhosUserShellEnvToProcessEnv: ZCODE_OHOS_HDC_BRIDGE=0 不生成并清理既有产物", () => {
  const base = makeSandboxBase();
  const saved = {
    PATH: process.env.PATH,
    ZCODE_OHOS_REAL_HOME: process.env.ZCODE_OHOS_REAL_HOME,
    ZCODE_OHOS_HDC_BRIDGE: process.env.ZCODE_OHOS_HDC_BRIDGE,
    HDC_KEY_DIR: process.env.HDC_KEY_DIR,
  };
  try {
    delete process.env.ZCODE_OHOS_HDC_BRIDGE;
    process.env.PATH = "/snapshot/bin:/usr/bin";
    applyOhosUserShellEnvToProcessEnv(() => {}, base);
    const binDir = ohosSshWrapperBinDir(base);
    assert.equal(existsSync(join(binDir, "hdc")), true);

    process.env.ZCODE_OHOS_HDC_BRIDGE = "0";
    process.env.PATH = "/snapshot/bin:/usr/bin";
    applyOhosUserShellEnvToProcessEnv(() => {}, base);
    assert.equal(existsSync(join(binDir, "hdc")), false, "hdc 启动器被清理");
    assert.equal(existsSync(join(binDir, "hdc-direct")), false, "hdc-direct 启动器被清理");
    assert.equal(
      existsSync(join(base, ".zcode", "bridge", "devecocli-clt")),
      false,
      "镜像根被清理",
    );
    assert.equal(process.env.PATH, "/snapshot/bin:/usr/bin", "不再前置桥目录");
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
  }
});
