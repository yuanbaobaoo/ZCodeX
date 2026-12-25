import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import {
  applyOhosUserShellEnvToProcessEnv,
  ensureOhosDevecocliCltMirror,
  ensureOhosDevecocliLauncher,
  ensureOhosHdcDirectLauncher,
  ohosDevecocliCltMirrorDir,
  ohosSshWrapperBinDir,
} from "../src/ohos/ohosUserShellEnv.js";

// impl-07：zcode 自身子进程里的 hdc 统一走随包 hdc-direct；devecocli 用镜像 CLT 根。

function makeSandboxBase(): string {
  return mkdtempSync(join(tmpdir(), "zcodex-bridge-"));
}

/** 假 CLT 根：目录形状与真实 command-line-tools 一致，够 devecocli 校验。 */
function makeFakeClt(): string {
  const clt = mkdtempSync(join(tmpdir(), "zcodex-clt-"));
  const toolchains = join(clt, "sdk", "default", "openharmony", "toolchains");
  mkdirSync(toolchains, { recursive: true });
  // node/ohpm/hvigor 的三条入口是 devecocli 的 realpath 校验对象，bin 下的文件必须存在。
  for (const segments of [
    ["node", "bin"],
    ["node", "lib"],
    ["ohpm", "bin"],
    ["ohpm", "lib"],
    ["hvigor", "bin"],
    ["hvigor", "lib"],
    ["previewer"],
  ]) {
    mkdirSync(join(clt, ...segments), { recursive: true });
  }
  writeFileSync(join(clt, "node", "bin", "node"), "#!/bin/sh\necho real-node\n", { mode: 0o755 });
  writeFileSync(join(clt, "node", "bin", "npm"), "#!/bin/sh\necho real-npm\n", { mode: 0o755 });
  writeFileSync(join(clt, "node", "lib", "index.js"), "module.exports = {};\n", "utf8");
  writeFileSync(
    join(clt, "ohpm", "bin", "pm-cli.js"),
    '#!/usr/bin/env node\nrequire("../lib/index.js")\n',
    "utf8",
  );
  writeFileSync(join(clt, "ohpm", "lib", "index.js"), "module.exports = {};\n", "utf8");
  writeFileSync(
    join(clt, "hvigor", "bin", "hvigorw.js"),
    '// hvigorw bundle\nrequire("node:fs");\n',
    "utf8",
  );
  writeFileSync(join(clt, "hvigor", "lib", "index.js"), "module.exports = {};\n", "utf8");
  mkdirSync(join(clt, "sdk", "default", "openharmony", "native"), { recursive: true });
  mkdirSync(join(clt, "sdk", "default", "hms"), { recursive: true });
  writeFileSync(join(clt, "version.txt"), "# Version: 26.0.0\n", "utf8");
  writeFileSync(join(clt, "sdk", "default", "sdk-pkg.json"), '{"apiVersion":26}\n', "utf8");
  writeFileSync(join(toolchains, "oh-uni-package.json"), '{"apiVersion":26}\n', "utf8");
  writeFileSync(join(toolchains, "hdc"), "#!/bin/sh\necho real-hdc\n", { mode: 0o755 });
  return clt;
}

function isSymlinkTo(path: string, target: string): boolean {
  return lstatSync(path).isSymbolicLink() && readlinkSync(path) === target;
}

function isRealDir(path: string): boolean {
  const stats = lstatSync(path);
  return stats.isDirectory() && !stats.isSymbolicLink();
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

test("ensureOhosDevecocliCltMirror: 5 条被校验路径真实物化，其余条目链接到真实 CLT", () => {
  const base = makeSandboxBase();
  const clt = makeFakeClt();
  try {
    const root = ensureOhosDevecocliCltMirror(base, clt);
    assert.equal(root, ohosDevecocliCltMirrorDir(base));
    const mirror = root as string;
    // node/ohpm/hvigor 及其 bin 必须是真实目录：链接会让 realpath 落回真实 CLT。
    for (const name of ["node", "node/bin", "ohpm", "ohpm/bin", "hvigor", "hvigor/bin"]) {
      assert.equal(isRealDir(join(mirror, ...name.split("/"))), true, name);
    }
    // 顶层其余条目仍是链接
    for (const name of ["previewer", "version.txt"]) {
      assert.equal(isSymlinkTo(join(mirror, name), join(clt, name)), true, name);
    }
    // node/bin/node 是包装脚本：可执行，exec 到真实 CLT 的 node
    const nodeWrapper = join(mirror, "node", "bin", "node");
    const wrapperStats = lstatSync(nodeWrapper);
    assert.equal(wrapperStats.isFile(), true, "包装脚本是普通文件");
    assert.equal(wrapperStats.isSymbolicLink(), false, "包装脚本不是链接");
    assert.equal((wrapperStats.mode & 0o111) !== 0, true, "包装脚本可执行");
    const wrapper = readFileSync(nodeWrapper, "utf8");
    assert.match(wrapper, /^#!\/bin\/sh/u);
    assert.equal(wrapper.includes(`exec "${join(clt, "node", "bin", "node")}" "$@"`), true);
    // ohpm/hvigor 的被校验文件逐字节等于真实 CLT，且不是链接
    for (const relative of ["ohpm/bin/pm-cli.js", "hvigor/bin/hvigorw.js"]) {
      const mirrorFile = join(mirror, ...relative.split("/"));
      const realFile = join(clt, ...relative.split("/"));
      const fileStats = lstatSync(mirrorFile);
      assert.equal(fileStats.isFile(), true, relative);
      assert.equal(fileStats.isSymbolicLink(), false, relative);
      assert.equal(readFileSync(mirrorFile).equals(readFileSync(realFile)), true, relative);
    }
    // 这些目录里的其余条目继续链接：ohpm/lib、hvigor/lib 被 pm-cli.js / hvigorw.js require
    for (const relative of ["node/lib", "node/bin/npm", "ohpm/lib", "hvigor/lib"]) {
      assert.equal(
        isSymlinkTo(join(mirror, ...relative.split("/")), join(clt, ...relative.split("/"))),
        true,
        relative,
      );
    }
    // 走到 toolchains 的四层必须是真实目录：devecocli realpath 后不能落回真实 CLT。
    for (const segments of [
      ["sdk"],
      ["sdk", "default"],
      ["sdk", "default", "openharmony"],
      ["sdk", "default", "openharmony", "toolchains"],
    ]) {
      assert.equal(isRealDir(join(mirror, ...segments)), true, segments.join("/"));
    }
    // 中间层里的其它条目仍是链接
    assert.equal(
      isSymlinkTo(
        join(mirror, "sdk", "default", "sdk-pkg.json"),
        join(clt, "sdk", "default", "sdk-pkg.json"),
      ),
      true,
      "sdk-pkg.json 是链接",
    );
    assert.equal(
      isSymlinkTo(join(mirror, "sdk", "default", "hms"), join(clt, "sdk", "default", "hms")),
      true,
      "sdk/default 的其它条目是链接",
    );
    assert.equal(
      isSymlinkTo(
        join(mirror, "sdk", "default", "openharmony", "native"),
        join(clt, "sdk", "default", "openharmony", "native"),
      ),
      true,
      "openharmony 的其它条目是链接",
    );
    const toolchains = join(mirror, "sdk", "default", "openharmony", "toolchains");
    assert.equal(
      isSymlinkTo(
        join(toolchains, "oh-uni-package.json"),
        join(clt, "sdk", "default", "openharmony", "toolchains", "oh-uni-package.json"),
      ),
      true,
      "oh-uni-package.json 是链接",
    );
    // devecocli 的判定是 realpath 落在工具链根之内：5 条被校验路径必须都在镜像根里。
    const mirrorReal = realpathSync(mirror);
    for (const relative of [
      "node/bin/node",
      "ohpm/bin/pm-cli.js",
      "hvigor/bin/hvigorw.js",
      "sdk",
      "sdk/default/openharmony/toolchains/hdc",
    ]) {
      const resolved = realpathSync(join(mirror, ...relative.split("/")));
      assert.equal(
        resolved === mirrorReal || resolved.startsWith(`${mirrorReal}/`),
        true,
        `${relative} resolves to ${resolved}`,
      );
    }
    // toolchains/hdc 是转发器：普通文件、执行桥目录的 hdc-direct
    const forwarder = join(toolchains, "hdc");
    const stats = lstatSync(forwarder);
    assert.equal(stats.isFile(), true);
    assert.equal(stats.isSymbolicLink(), false);
    const content = readFileSync(forwarder, "utf8");
    assert.match(
      content,
      new RegExp(`exec "${join(ohosSshWrapperBinDir(base), "hdc-direct")}" "\\$@"`, "u"),
    );
    // 版本与 apiVersion 全部来自真实 CLT，镜像里没有硬编码版本号
    assert.equal(readFileSync(join(mirror, "version.txt"), "utf8"), "# Version: 26.0.0\n");
    assert.doesNotMatch(content, /26\.0\.0|apiVersion/u);
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(clt, { recursive: true, force: true });
  }
});

test("ensureOhosDevecocliCltMirror: 幂等重建，跟随真实 CLT 增删与内容变化", () => {
  const base = makeSandboxBase();
  const clt = makeFakeClt();
  try {
    const first = ensureOhosDevecocliCltMirror(base, clt) as string;
    const forwarder = join(first, "sdk", "default", "openharmony", "toolchains", "hdc");
    const nodeWrapper = join(first, "node", "bin", "node");
    const hvigorCopy = join(first, "hvigor", "bin", "hvigorw.js");
    const before = readFileSync(forwarder, "utf8");
    // 旧时间戳：内容没变时重建不得重写，mtime 保持不变即为证据。
    const stamp = new Date(2000, 0, 1);
    for (const path of [forwarder, nodeWrapper, hvigorCopy]) {
      utimesSync(path, stamp, stamp);
    }
    assert.equal(ensureOhosDevecocliCltMirror(base, clt), first);
    assert.equal(readFileSync(forwarder, "utf8"), before, "重复调用不重写转发器");
    for (const path of [nodeWrapper, hvigorCopy]) {
      assert.equal(statSync(path).mtimeMs, stamp.getTime(), `重复调用不重写 ${path}`);
    }

    // 真实 CLT 的 hvigorw.js 内容变化：镜像副本跟着更新
    writeFileSync(join(clt, "hvigor", "bin", "hvigorw.js"), "// hvigorw bundle v2\n", "utf8");
    ensureOhosDevecocliCltMirror(base, clt);
    assert.equal(
      readFileSync(hvigorCopy).equals(readFileSync(join(clt, "hvigor", "bin", "hvigorw.js"))),
      true,
      "副本跟随真实文件内容",
    );

    // 真实 CLT 换到新路径（升级装到新目录）：包装脚本改成新的 node 路径
    const upgraded = makeFakeClt();
    try {
      assert.equal(ensureOhosDevecocliCltMirror(base, upgraded), first);
      assert.equal(
        readFileSync(nodeWrapper, "utf8").includes(
          `exec "${join(upgraded, "node", "bin", "node")}" "$@"`,
        ),
        true,
        "包装脚本跟随真实 node 路径",
      );
    } finally {
      rmSync(upgraded, { recursive: true, force: true });
    }

    // 真实 CLT 新增条目：下一次重建补链接
    mkdirSync(join(clt, "jbr"), { recursive: true });
    mkdirSync(join(clt, "node", "include"), { recursive: true });
    ensureOhosDevecocliCltMirror(base, clt);
    assert.equal(isSymlinkTo(join(first, "jbr"), join(clt, "jbr")), true);
    assert.equal(
      isSymlinkTo(join(first, "node", "include"), join(clt, "node", "include")),
      true,
      "node/ 下的新增条目也补链接",
    );

    // 真实 CLT 删掉的条目与镜像里多出来的陈旧条目都被清掉
    rmSync(join(clt, "jbr"), { recursive: true, force: true });
    rmSync(join(clt, "node", "include"), { recursive: true, force: true });
    writeFileSync(join(first, "stale.txt"), "x", "utf8");
    ensureOhosDevecocliCltMirror(base, clt);
    assert.equal(existsSync(join(first, "jbr")), false);
    assert.equal(existsSync(join(first, "node", "include")), false);
    assert.equal(existsSync(join(first, "stale.txt")), false);

    // 真实 CLT 升级后版本随链接变化，代码里没有版本常量
    writeFileSync(join(clt, "version.txt"), "# Version: 30.0.0\n", "utf8");
    ensureOhosDevecocliCltMirror(base, clt);
    assert.equal(readFileSync(join(first, "version.txt"), "utf8"), "# Version: 30.0.0\n");
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(clt, { recursive: true, force: true });
  }
});

test("ensureOhosDevecocliCltMirror: 真实 CLT 不可用时安静跳过", () => {
  const base = makeSandboxBase();
  try {
    assert.equal(ensureOhosDevecocliCltMirror(base, undefined), undefined);
    assert.equal(ensureOhosDevecocliCltMirror(base, "  "), undefined);
    assert.equal(ensureOhosDevecocliCltMirror(base, join(base, "missing-clt")), undefined);
    // 自己就是镜像根：不能给自己建链接
    assert.equal(ensureOhosDevecocliCltMirror(base, ohosDevecocliCltMirrorDir(base)), undefined);
    assert.equal(existsSync(ohosDevecocliCltMirrorDir(base)), false);
    // sdk/default/openharmony 不可读：同样不生成镜像根
    const brokenClt = makeFakeClt();
    try {
      rmSync(join(brokenClt, "sdk", "default", "openharmony"), { recursive: true, force: true });
      assert.equal(ensureOhosDevecocliCltMirror(base, brokenClt), undefined);
      assert.equal(existsSync(ohosDevecocliCltMirrorDir(base)), false);
    } finally {
      rmSync(brokenClt, { recursive: true, force: true });
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("ensureOhosDevecocliCltMirror: 真实 CLT 缺被校验文件时整体跳过，不留半成品", () => {
  for (const relative of ["node/bin/node", "ohpm/bin/pm-cli.js", "hvigor/bin/hvigorw.js"]) {
    const base = makeSandboxBase();
    const clt = makeFakeClt();
    try {
      rmSync(join(clt, ...relative.split("/")));
      assert.equal(ensureOhosDevecocliCltMirror(base, clt), undefined, relative);
      assert.equal(existsSync(ohosDevecocliCltMirrorDir(base)), false, relative);
    } finally {
      rmSync(base, { recursive: true, force: true });
      rmSync(clt, { recursive: true, force: true });
    }
  }
});

test("ensureOhosDevecocliLauncher: 所有子命令都覆盖两个 CLT 变量，并留回退开关", () => {
  const base = makeSandboxBase();
  const clt = makeFakeClt();
  try {
    const mirrorRoot = ensureOhosDevecocliCltMirror(base, clt) as string;
    const binDir = ensureOhosDevecocliLauncher(base, mirrorRoot);
    assert.equal(binDir, ohosSshWrapperBinDir(base));
    const content = readFileSync(join(binDir as string, "devecocli"), "utf8");
    assert.equal(content.includes(`COMMAND_LINE_TOOL_PATH="${mirrorRoot}"`), true);
    assert.equal(content.includes(`DEVECO_CLI_CLT_PATH="${mirrorRoot}"`), true);
    assert.match(content, /export COMMAND_LINE_TOOL_PATH DEVECO_CLI_CLT_PATH/u);
    assert.match(content, /ZCODE_OHOS_DEVECOCLI_REAL_CLT/u);
    // 不再按子命令分流：没有 case 分支
    assert.doesNotMatch(content, /device\|log\|ui|\bcase\b/u);
    assert.match(content, /exit 127/u);
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(clt, { recursive: true, force: true });
  }
});

test("applyOhosUserShellEnvToProcessEnv: 桥目录前置 PATH，镜像根按环境 CLT 生成", () => {
  const base = makeSandboxBase();
  const clt = makeFakeClt();
  const saved = {
    PATH: process.env.PATH,
    ZCODE_OHOS_REAL_HOME: process.env.ZCODE_OHOS_REAL_HOME,
    COMMAND_LINE_TOOL_PATH: process.env.COMMAND_LINE_TOOL_PATH,
    DEVECO_CLI_CLT_PATH: process.env.DEVECO_CLI_CLT_PATH,
    ZCODE_OHOS_HDC_BRIDGE: process.env.ZCODE_OHOS_HDC_BRIDGE,
    HDC_KEY_DIR: process.env.HDC_KEY_DIR,
  };
  try {
    process.env.COMMAND_LINE_TOOL_PATH = clt;
    delete process.env.DEVECO_CLI_CLT_PATH;
    delete process.env.ZCODE_OHOS_HDC_BRIDGE;
    process.env.PATH = "/snapshot/bin:/usr/bin";

    applyOhosUserShellEnvToProcessEnv(() => {}, base);
    const binDir = ohosSshWrapperBinDir(base);
    assert.equal(process.env.PATH, `${binDir}:/snapshot/bin:/usr/bin`, "桥目录前置");
    assert.equal(process.env.HDC_KEY_DIR, join(base, ".zcode", "bridge", "hdc"));
    assert.equal(existsSync(join(binDir, "hdc")), true);
    assert.equal(existsSync(join(binDir, "devecocli")), true);
    assert.equal(existsSync(join(ohosDevecocliCltMirrorDir(base), "node")), true);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
    rmSync(clt, { recursive: true, force: true });
  }
});

test("applyOhosUserShellEnvToProcessEnv: 镜像根建不出来时清掉 devecocli 启动器与陈旧镜像根", () => {
  const base = makeSandboxBase();
  const clt = makeFakeClt();
  const saved = {
    PATH: process.env.PATH,
    ZCODE_OHOS_REAL_HOME: process.env.ZCODE_OHOS_REAL_HOME,
    COMMAND_LINE_TOOL_PATH: process.env.COMMAND_LINE_TOOL_PATH,
    DEVECO_CLI_CLT_PATH: process.env.DEVECO_CLI_CLT_PATH,
    ZCODE_OHOS_HDC_BRIDGE: process.env.ZCODE_OHOS_HDC_BRIDGE,
    HDC_KEY_DIR: process.env.HDC_KEY_DIR,
  };
  try {
    process.env.COMMAND_LINE_TOOL_PATH = clt;
    delete process.env.DEVECO_CLI_CLT_PATH;
    delete process.env.ZCODE_OHOS_HDC_BRIDGE;
    process.env.PATH = "/snapshot/bin:/usr/bin";

    // 首次启动：镜像根与 devecocli 启动器都建出来
    applyOhosUserShellEnvToProcessEnv(() => {}, base);
    const binDir = ohosSshWrapperBinDir(base);
    assert.equal(existsSync(join(binDir, "devecocli")), true);
    assert.equal(existsSync(join(ohosDevecocliCltMirrorDir(base), "node", "bin", "node")), true);

    // 真实 CLT 失效：镜像根建不出来时，上一次的启动器与镜像根必须一起清掉，
    // 否则 devecocli 被指向与当前真实 CLT 不匹配的镜像（impl-07）。
    rmSync(join(clt, "node", "bin", "node"), { force: true });
    process.env.PATH = "/snapshot/bin:/usr/bin";
    applyOhosUserShellEnvToProcessEnv(() => {}, base);
    assert.equal(existsSync(join(binDir, "devecocli")), false, "devecocli 启动器被清理");
    assert.equal(existsSync(ohosDevecocliCltMirrorDir(base)), false, "陈旧镜像根被清理");
    // 桥本身与密钥目录不受影响
    assert.equal(existsSync(join(binDir, "hdc")), true, "hdc 启动器保留");
    assert.equal(existsSync(join(binDir, "hdc-direct")), true, "hdc-direct 启动器保留");
    assert.equal(process.env.PATH, `${binDir}:/snapshot/bin:/usr/bin`, "PATH 仍前置桥目录");
    assert.equal(process.env.HDC_KEY_DIR, join(base, ".zcode", "bridge", "hdc"));
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
    rmSync(clt, { recursive: true, force: true });
  }
});

test("applyOhosUserShellEnvToProcessEnv: 清理按两种生成标记识别，设备上残留的启动器仍被清掉", () => {
  const base = makeSandboxBase();
  const saved = {
    PATH: process.env.PATH,
    ZCODE_OHOS_REAL_HOME: process.env.ZCODE_OHOS_REAL_HOME,
    COMMAND_LINE_TOOL_PATH: process.env.COMMAND_LINE_TOOL_PATH,
    DEVECO_CLI_CLT_PATH: process.env.DEVECO_CLI_CLT_PATH,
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

    delete process.env.COMMAND_LINE_TOOL_PATH;
    delete process.env.DEVECO_CLI_CLT_PATH;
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

test("ensureOhosDevecocliLauncher: 真实 home 可读时注入 HOME，读不到时不注入", () => {
  const base = makeSandboxBase();
  const clt = makeFakeClt();
  const readableHome = mkdtempSync(join(tmpdir(), "zcodex-home-"));
  try {
    const mirrorRoot = ensureOhosDevecocliCltMirror(base, clt) as string;
    const binDir = ensureOhosDevecocliLauncher(base, mirrorRoot, readableHome) as string;
    const content = readFileSync(join(binDir, "devecocli"), "utf8");
    assert.equal(content.includes(`HOME='${readableHome}'`), true, "可读时注入 HOME");
    // HOME 的设置排在排障分支之前：两条路径同一条 HOME 语义。
    assert.equal(
      content.indexOf("export HOME") < content.indexOf("ZCODE_OHOS_DEVECOCLI_REAL_CLT"),
      true,
      "HOME 在排障分支之前",
    );

    // 真实 home 读不到：不注入 HOME，devecocli 沿用进程 HOME。
    const missingHome = join(base, "no-such-home");
    const fallbackBin = ensureOhosDevecocliLauncher(base, mirrorRoot, missingHome) as string;
    const fallback = readFileSync(join(fallbackBin, "devecocli"), "utf8");
    assert.doesNotMatch(fallback, /^HOME=/mu);
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(clt, { recursive: true, force: true });
    rmSync(readableHome, { recursive: true, force: true });
  }
});

test("applyOhosUserShellEnvToProcessEnv: devecocli 的有效 HOME 下发给子进程", () => {
  const base = makeSandboxBase();
  const clt = makeFakeClt();
  const readableHome = mkdtempSync(join(tmpdir(), "zcodex-home-"));
  const saved = {
    PATH: process.env.PATH,
    ZCODE_OHOS_REAL_HOME: process.env.ZCODE_OHOS_REAL_HOME,
    ZCODE_OHOS_DEVECOCLI_HOME: process.env.ZCODE_OHOS_DEVECOCLI_HOME,
    COMMAND_LINE_TOOL_PATH: process.env.COMMAND_LINE_TOOL_PATH,
    DEVECO_CLI_CLT_PATH: process.env.DEVECO_CLI_CLT_PATH,
    ZCODE_OHOS_HDC_BRIDGE: process.env.ZCODE_OHOS_HDC_BRIDGE,
    HDC_KEY_DIR: process.env.HDC_KEY_DIR,
  };
  try {
    process.env.COMMAND_LINE_TOOL_PATH = clt;
    delete process.env.DEVECO_CLI_CLT_PATH;
    delete process.env.ZCODE_OHOS_HDC_BRIDGE;
    process.env.ZCODE_OHOS_REAL_HOME = readableHome;
    process.env.PATH = "/snapshot/bin:/usr/bin";

    applyOhosUserShellEnvToProcessEnv(() => {}, base);
    const binDir = ohosSshWrapperBinDir(base);
    const content = readFileSync(join(binDir, "devecocli"), "utf8");
    assert.equal(content.includes(`HOME='${readableHome}'`), true, "启动器带 HOME");
    assert.equal(process.env.ZCODE_OHOS_DEVECOCLI_HOME, readableHome, "有效 HOME 下发给子进程");

    // 真实 home 读不到：启动器不注入 HOME，有效 HOME 回落到进程 HOME。
    process.env.ZCODE_OHOS_REAL_HOME = join(base, "no-such-home");
    applyOhosUserShellEnvToProcessEnv(() => {}, base);
    const fallback = readFileSync(join(binDir, "devecocli"), "utf8");
    assert.doesNotMatch(fallback, /^HOME=/mu);
    assert.equal(
      process.env.ZCODE_OHOS_DEVECOCLI_HOME,
      process.env.HOME,
      "有效 HOME 回落进程 HOME",
    );
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
    rmSync(clt, { recursive: true, force: true });
    rmSync(readableHome, { recursive: true, force: true });
  }
});

test("applyOhosUserShellEnvToProcessEnv: ZCODE_OHOS_HDC_BRIDGE=0 不生成并清理既有产物", () => {
  const base = makeSandboxBase();
  const clt = makeFakeClt();
  const saved = {
    PATH: process.env.PATH,
    ZCODE_OHOS_REAL_HOME: process.env.ZCODE_OHOS_REAL_HOME,
    COMMAND_LINE_TOOL_PATH: process.env.COMMAND_LINE_TOOL_PATH,
    DEVECO_CLI_CLT_PATH: process.env.DEVECO_CLI_CLT_PATH,
    ZCODE_OHOS_HDC_BRIDGE: process.env.ZCODE_OHOS_HDC_BRIDGE,
    HDC_KEY_DIR: process.env.HDC_KEY_DIR,
  };
  try {
    process.env.COMMAND_LINE_TOOL_PATH = clt;
    process.env.PATH = "/snapshot/bin:/usr/bin";
    delete process.env.ZCODE_OHOS_HDC_BRIDGE;
    applyOhosUserShellEnvToProcessEnv(() => {}, base);
    const binDir = ohosSshWrapperBinDir(base);
    assert.equal(existsSync(join(binDir, "hdc")), true);

    process.env.ZCODE_OHOS_HDC_BRIDGE = "0";
    process.env.PATH = "/snapshot/bin:/usr/bin";
    applyOhosUserShellEnvToProcessEnv(() => {}, base);
    assert.equal(existsSync(join(binDir, "hdc")), false, "hdc 启动器被清理");
    assert.equal(existsSync(join(binDir, "hdc-direct")), false, "hdc-direct 启动器被清理");
    assert.equal(existsSync(join(binDir, "devecocli")), false, "devecocli 启动器被清理");
    assert.equal(existsSync(ohosDevecocliCltMirrorDir(base)), false, "镜像根被清理");
    assert.equal(process.env.PATH, "/snapshot/bin:/usr/bin", "不再前置桥目录");
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
    rmSync(clt, { recursive: true, force: true });
  }
});
