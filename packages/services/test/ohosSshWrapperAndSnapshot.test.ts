import { test } from "vitest";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyOhosUserShellEnvToProcessEnv,
  ensureOhosHdcDirectLauncher,
  ensureOhosSshWrappers,
  ohosSshWrapperBinDir,
} from "../src/ohos/ohosUserShellEnv.js";
import {
  applyOhosLoginShellSnapshotToProcessEnv,
  loadOhosLoginShellSnapshot,
  ohosLoginSnapshotPath,
  ohosTerminalShellHintPath,
  readOhosTerminalShellHint,
  sanitizeCapturedEnv,
  writeOhosTerminalShellHint,
} from "../src/ohos/ohosLoginShellSnapshot.js";

// 沙箱 base：应用产物的落点。真实 home 只是只读输入源（读 ~/.ssh/config、~/.harmony）。
function makeSandboxBase(): string {
  return mkdtempSync(join(tmpdir(), "zcodex-sandbox-"));
}

function makeFakeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "zcodex-env-"));
  mkdirSync(join(home, ".ssh"), { recursive: true });
  writeFileSync(join(home, ".ssh", "config"), "Host hsl\n  HostName 172.16.105.2\n");
  return home;
}

test("ensureOhosHdcDirectLauncher: 无 ssh 配置也生成 hdc-direct 启动器", () => {
  const base = makeSandboxBase();
  const home = makeFakeHome();
  try {
    const binDir = ensureOhosHdcDirectLauncher(base, home);
    assert.equal(binDir, ohosSshWrapperBinDir(base));
    assert.equal(binDir, join(base, ".zcode", "bridge", "bin"));
    const launcher = join(binDir as string, "hdc-direct");
    assert.equal(existsSync(launcher), true);
    const content = readFileSync(launcher, "utf8");
    // hdc-direct 只执行随包 CLI，不硬编码 CLT 路径；hdc 转发器与镜像根在 ohosHdcBridge.test.ts（impl-07）
    assert.match(content, /node-runtime\/hdc-direct\/dist\/src\/cli\.js/u);
    assert.match(content, /HDC_KEY_DIR=/u);
    assert.match(content, /\.zcode\/bridge\/hdc/u);
    assert.equal(existsSync(join(base, ".zcode", "bridge", "hdc")), true);
    assert.doesNotMatch(content, /toolchains|commandline-tools/u);
    assert.doesNotMatch(content, /tconn|file send|install --launch/u);
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("ensureOhosHdcDirectLauncher: 旧 ~/.harmony 的状态文件复制到沙箱数据目录，源文件保留", () => {
  const base = makeSandboxBase();
  const home = makeFakeHome();
  const legacy = join(home, ".harmony");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "hdckey"), "key");
  writeFileSync(join(legacy, "hdckey.pub"), "pub");
  writeFileSync(join(legacy, "hdc-direct-targets.json"), "[]");
  try {
    ensureOhosHdcDirectLauncher(base, home);
    const keyDir = join(base, ".zcode", "bridge", "hdc");
    assert.equal(readFileSync(join(keyDir, "hdckey"), "utf8"), "key");
    assert.equal(readFileSync(join(keyDir, "hdckey.pub"), "utf8"), "pub");
    assert.equal(readFileSync(join(keyDir, "hdc-direct-targets.json"), "utf8"), "[]");
    // 真实 home 是只读输入源：源文件留在原处。
    assert.equal(readFileSync(join(legacy, "hdckey"), "utf8"), "key");
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("ensureOhosHdcDirectLauncher: 幂等，重复调用不报错且路径不变", () => {
  const base = makeSandboxBase();
  const home = makeFakeHome();
  try {
    const first = ensureOhosHdcDirectLauncher(base, home);
    const second = ensureOhosHdcDirectLauncher(base, home);
    assert.equal(first, second);
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("ensureOhosSshWrappers: 无 ~/.ssh/config 不生成", () => {
  const base = makeSandboxBase();
  const home = mkdtempSync(join(tmpdir(), "zcodex-env-"));
  try {
    assert.equal(ensureOhosSshWrappers(base, home), undefined);
    assert.equal(ensureOhosSshWrappers(base, undefined), undefined);
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("ensureOhosSshWrappers: 生成 ssh/scp wrapper，候选链含 -F 与系统路径", () => {
  const base = makeSandboxBase();
  const home = makeFakeHome();
  try {
    const binDir = ensureOhosSshWrappers(base, home);
    assert.ok(binDir, "应返回 wrapper bin 目录");
    assert.equal(binDir, ohosSshWrapperBinDir(base));
    assert.equal(binDir, join(base, ".zcode/bridge/bin"));
    const ssh = readFileSync(join(binDir, "ssh"), "utf8");
    assert.match(ssh, /exec "\$s" -F .*\.ssh\/config "\$@"/);
    assert.match(ssh, /\/usr\/bin\/ssh/);
    assert.match(ssh, /exit 127/);
    const scp = readFileSync(join(binDir, "scp"), "utf8");
    assert.match(scp, /\/usr\/bin\/scp/);
    // -F 指向真实 home 的 ssh config（只读输入源）。
    assert.ok(ssh.includes(join(home, ".ssh", "config")), "ssh config 指向真实 home");
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("ensureOhosSshWrappers: 真实 home 不被写入", () => {
  const base = makeSandboxBase();
  const home = makeFakeHome();
  try {
    ensureOhosSshWrappers(base, home);
    assert.equal(existsSync(join(home, ".zcode")), false, "真实 home 下不落应用产物");
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("ensureOhosSshWrappers: 不写死工具链前缀，按运行时 PATH（登录快照）兜底", () => {
  const base = makeSandboxBase();
  const home = makeFakeHome();
  const previous = process.env.HOMEBREW_PREFIX;
  process.env.HOMEBREW_PREFIX = join(home, ".harmonybrew");
  try {
    const binDir = ensureOhosSshWrappers(base, home);
    assert.ok(binDir);
    const ssh = readFileSync(join(binDir, "ssh"), "utf8");
    assert.equal(ssh.includes(join(home, ".harmonybrew")), false, "不按前缀写死候选");
    assert.match(ssh, /for d in \$PATH/, "系统路径之后按运行时 PATH 兜底");
  } finally {
    if (previous === undefined) delete process.env.HOMEBREW_PREFIX;
    else process.env.HOMEBREW_PREFIX = previous;
    rmSync(base, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("ensureOhosSshWrappers: 权限不达标时删除重建恢复可执行", () => {
  const base = makeSandboxBase();
  const home = makeFakeHome();
  try {
    const binDir = ensureOhosSshWrappers(base, home);
    assert.ok(binDir);
    // 模拟平台坑：chmod 后不可执行（虚拟化层把 755 落成 660 一类）。
    chmodSync(join(binDir, "ssh"), 0o660);
    const repaired = ensureOhosSshWrappers(base, home);
    assert.ok(repaired);
    // mac 上 chmod 语义正常，660 再 ensure 会触发删除重建，恢复 x 位。
    const restored = ensureOhosSshWrappers(base, home);
    assert.ok(restored);
    assert.equal(readFileSync(join(binDir, "ssh"), "utf8").includes("-F"), true);
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("ensureOhosSshWrappers: 内容已一致且可执行时幂等不重写", () => {
  const base = makeSandboxBase();
  const home = makeFakeHome();
  try {
    const first = ensureOhosSshWrappers(base, home);
    assert.ok(first);
    const before = readFileSync(join(first!, "ssh"), "utf8");
    const again = ensureOhosSshWrappers(base, home);
    assert.ok(again);
    assert.equal(readFileSync(join(again!, "ssh"), "utf8"), before);
  } finally {
    rmSync(base, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

function writeSnapshot(sandboxBase: string, env: Record<string, string>) {
  mkdirSync(join(sandboxBase, ".zcode", "v2"), { recursive: true });
  writeFileSync(
    ohosLoginSnapshotPath(sandboxBase),
    JSON.stringify({
      version: 3,
      capturedAt: Date.now(),
      shell: "/usr/bin/zsh",
      cwd: "/storage/Users/currentUser",
      env,
    }),
    "utf8",
  );
}

test("采集结果清洗：剔除 shell 内部键与空值", () => {
  assert.deepEqual(
    sanitizeCapturedEnv({
      _: "/usr/bin/env",
      SHLVL: "2",
      PWD: "/",
      OLDPWD: "/",
      TERM: "dumb",
      EMPTY: "",
      HOME: "/storage/Users/currentUser",
      BSK_HOME: "/data/bsk",
    }),
    {
      HOME: "/storage/Users/currentUser",
      BSK_HOME: "/data/bsk",
    },
  );
});

test("快照合并：PATH 整体替换、用户键覆盖、SKIP_KEYS 不动", () => {
  const base = makeSandboxBase();
  const saved = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    FOO_DYNAMIC: process.env.FOO_DYNAMIC,
    BSK_HOME: process.env.BSK_HOME,
    TMPDIR: process.env.TMPDIR,
  };
  try {
    writeSnapshot(base, {
      PATH: "/snapshot/bin:/usr/bin",
      FOO_DYNAMIC: "from-snapshot",
      BSK_HOME: "snapshot-value",
      HOME: "/should-not-apply",
      TMPDIR: "/should-not-apply",
      LANG: "C",
    });
    process.env.FOO_DYNAMIC = "already-set";
    delete process.env.BSK_HOME;
    process.env.TMPDIR = "keep-me";

    const applied = applyOhosLoginShellSnapshotToProcessEnv(base);
    assert.equal(process.env.PATH, "/snapshot/bin:/usr/bin");
    assert.equal(process.env.FOO_DYNAMIC, "from-snapshot", "快照是 rc 演算结果，覆盖进程值");
    assert.equal(process.env.BSK_HOME, "snapshot-value", "未定义键补齐");
    assert.equal(process.env.HOME, saved.HOME, "SKIP_KEYS(HOME) 不被快照覆盖");
    assert.equal(process.env.TMPDIR, "keep-me", "SKIP_KEYS(TMPDIR) 不被快照覆盖");
    assert.ok(applied.includes("PATH"));
    assert.ok(applied.includes("BSK_HOME"));
    assert.ok(!applied.includes("TMPDIR"));
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = saved.HOME;
    if (saved.FOO_DYNAMIC === undefined) delete process.env.FOO_DYNAMIC;
    else process.env.FOO_DYNAMIC = saved.FOO_DYNAMIC;
    if (saved.BSK_HOME === undefined) delete process.env.BSK_HOME;
    else process.env.BSK_HOME = saved.BSK_HOME;
    if (saved.TMPDIR === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved.TMPDIR;
    rmSync(base, { recursive: true, force: true });
  }
});

test("无快照：不重放 rc，PATH 保持引导值；有快照才整体替换", () => {
  const base = makeSandboxBase();
  const home = mkdtempSync(join(tmpdir(), "zcodex-env-"));
  const saved = {
    PATH: process.env.PATH,
    ZCODE_OHOS_REAL_HOME: process.env.ZCODE_OHOS_REAL_HOME,
    FOO: process.env.FOO,
  };
  try {
    writeFileSync(
      join(home, ".zshrc"),
      ['export FOO="from-rc"', 'export PATH="$HOME/ctl:$PATH"', ""].join("\n"),
      "utf8",
    );
    process.env.ZCODE_OHOS_REAL_HOME = home;
    process.env.PATH = "/data/app/bin:/data/service/hnp/bin";
    delete process.env.FOO;

    applyOhosUserShellEnvToProcessEnv(() => {}, base);
    assert.equal(process.env.FOO, undefined, "rc 不再静态重放");
    assert.ok(
      process.env.PATH?.includes("/data/app/bin:/data/service/hnp/bin"),
      "无快照时保持引导 PATH",
    );

    writeSnapshot(base, { PATH: "/snapshot/bin:/usr/bin", FOO: "from-snapshot" });
    const result = applyOhosUserShellEnvToProcessEnv(() => {}, base);
    assert.ok(process.env.PATH?.endsWith("/snapshot/bin:/usr/bin"), "快照 PATH 整体替换");
    assert.equal(process.env.FOO, "from-snapshot");
    assert.equal(result.pathTouched, true);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("回灌：快照落到 process.env 后，终端 broker 需要的 CLT 变量在 env 里", () => {
  const base = makeSandboxBase();
  const saved = {
    DEVECO_CLI_CLT_PATH: process.env.DEVECO_CLI_CLT_PATH,
    PATH: process.env.PATH,
  };
  try {
    writeSnapshot(base, {
      PATH: "/snapshot/bin:/usr/bin",
      DEVECO_CLI_CLT_PATH: "/opt/command-line-tools",
    });

    applyOhosUserShellEnvToProcessEnv(() => {}, base);

    assert.equal(process.env.DEVECO_CLI_CLT_PATH, "/opt/command-line-tools");
    assert.ok(process.env.PATH?.endsWith("/snapshot/bin:/usr/bin"), "快照 PATH 整体替换");
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
  }
});

test("终端 shell hint：落盘回读往返；缺失与非法路径安全回退", () => {
  const base = makeSandboxBase();
  try {
    assert.equal(readOhosTerminalShellHint(base), undefined, "无 hint 文件");
    writeOhosTerminalShellHint(base, "/usr/bin/zsh");
    assert.equal(readOhosTerminalShellHint(base), "/usr/bin/zsh");
    assert.equal(ohosTerminalShellHintPath(base), join(base, ".zcode/v2/ohos-terminal-shell"));
    writeFileSync(ohosTerminalShellHintPath(base), "relative/bin/sh\n", "utf8");
    assert.equal(readOhosTerminalShellHint(base), undefined, "非绝对路径不信任");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("快照加载：损坏 json、旧版本与字段缺失都返回 null", () => {
  const base = makeSandboxBase();
  try {
    assert.equal(loadOhosLoginShellSnapshot(base), null, "无快照文件");
    mkdirSync(join(base, ".zcode", "v2"), { recursive: true });
    writeFileSync(ohosLoginSnapshotPath(base), "{broken", "utf8");
    assert.equal(loadOhosLoginShellSnapshot(base), null, "损坏 json");
    writeFileSync(
      ohosLoginSnapshotPath(base),
      JSON.stringify({ version: 2, capturedAt: Date.now(), env: { A: "1" } }),
      "utf8",
    );
    assert.equal(loadOhosLoginShellSnapshot(base), null, "v2 快照不再兼容");
    writeFileSync(
      ohosLoginSnapshotPath(base),
      JSON.stringify({ version: 3, capturedAt: Date.now(), env: { A: "1" } }),
      "utf8",
    );
    assert.equal(loadOhosLoginShellSnapshot(base), null, "缺 shell/cwd");
    assert.deepEqual(applyOhosLoginShellSnapshotToProcessEnv(base), []);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
