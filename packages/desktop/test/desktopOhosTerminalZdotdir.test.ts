import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildOhosTerminalZdotdirShimFiles,
  ensureOhosTerminalZdotdirShim,
  isOhosTerminalPathPinEnabled,
  OHOS_TERMINAL_PATH_PIN_ENV_KEY,
} from "../src/main/desktopOhosTerminalZdotdir.js";

const roots: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "zcode-zdotdir-shim-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeLayout(): Promise<{ root: string; shimDir: string; bridgeBinDir: string }> {
  const root = await makeRoot();
  const bridgeBinDir = join(root, "bridge", "bin");
  mkdirSync(bridgeBinDir, { recursive: true });
  return { root, shimDir: join(root, "zdotdir"), bridgeBinDir };
}

describe("isOhosTerminalPathPinEnabled", () => {
  it("默认启用，关闭取值与 ZCODE_OHOS_HDC_BRIDGE 一致", () => {
    expect(isOhosTerminalPathPinEnabled({})).toBe(true);
    expect(isOhosTerminalPathPinEnabled({ [OHOS_TERMINAL_PATH_PIN_ENV_KEY]: "1" })).toBe(true);
    for (const value of ["0", "off", "false", "native", "disabled", " OFF "]) {
      expect(isOhosTerminalPathPinEnabled({ [OHOS_TERMINAL_PATH_PIN_ENV_KEY]: value })).toBe(false);
    }
  });
});

describe("buildOhosTerminalZdotdirShimFiles", () => {
  const shimDir = "/data/storage/el2/base/files/zcode-terminal/zdotdir";
  const bridgeBinDir = "/data/storage/el2/base/files/.zcode/bridge/bin";
  const files = buildOhosTerminalZdotdirShimFiles({ shimDir, bridgeBinDir });

  it("生成四个启动文件，都带生成标记", () => {
    expect(Object.keys(files).sort()).toEqual([".zlogin", ".zprofile", ".zshenv", ".zshrc"]);
    expect(Object.keys(files)).toEqual([".zshenv", ".zprofile", ".zshrc", ".zlogin"]);
    for (const content of Object.values(files)) {
      expect(content).toContain("zcode-ohos 生成");
      expect(content.endsWith("\n")).toBe(true);
    }
  });

  it("每个文件都 source 用户同名文件后把 ZDOTDIR 指回垫片", () => {
    for (const [name, content] of Object.entries(files)) {
      expect(content).toContain(`if [ -f "$ZDOTDIR/${name}" ]; then . "$ZDOTDIR/${name}"; fi`);
      expect(content.split("\n")).toContain('ZDOTDIR="$ZCODE_OHOS_SHIM_ZDOTDIR"');
      // 用户 rc 期间必须看到真实 ZDOTDIR：先指回用户目录，再 source
      const lines = content.split("\n");
      const pointBack = lines.indexOf('ZDOTDIR="$ZCODE_OHOS_USER_ZDOTDIR"');
      const sourceLine = lines.findIndex((line) => line.includes(`"$ZDOTDIR/${name}"`));
      expect(pointBack).toBeGreaterThan(0);
      expect(pointBack).toBeLessThan(sourceLine);
    }
  });

  it("原始 ZDOTDIR 优先于 $HOME，用户取消 ZDOTDIR 时回退 $HOME", () => {
    for (const content of Object.values(files)) {
      expect(content).toContain(
        'if [ -z "${ZCODE_OHOS_USER_ZDOTDIR:-}" ]; then ZCODE_OHOS_USER_ZDOTDIR="${ZCODE_OHOS_REAL_ZDOTDIR:-${HOME:-/}}"; fi',
      );
      // 每 source 一个文件都重新记下用户留下的值（含取消后回落 $HOME）
      expect(content).toContain('ZCODE_OHOS_USER_ZDOTDIR="${ZDOTDIR:-${HOME:-/}}"');
    }
  });

  it(".zlogin 前置桥目录、还原 ZDOTDIR 并清掉辅助变量", () => {
    const login = files[".zlogin"];
    expect(login).toContain(`ZCODE_OHOS_BRIDGE_BIN=${JSON.stringify(bridgeBinDir)}`);
    expect(login).toContain('ZCODE_OHOS_PATH_DIRS=("$ZCODE_OHOS_BRIDGE_BIN")');
    expect(login).toContain("for ZCODE_OHOS_PATH_DIR in ${(s.:.)PATH}; do");
    expect(login).toContain('[ "$ZCODE_OHOS_PATH_DIR" = "$ZCODE_OHOS_BRIDGE_BIN" ] && continue');
    expect(login).toContain('export PATH="${(j.:.)ZCODE_OHOS_PATH_DIRS}"');
    expect(login).toContain('export ZDOTDIR="$ZCODE_OHOS_USER_ZDOTDIR"');
    expect(login).toContain(
      "unset ZCODE_OHOS_USER_ZDOTDIR ZCODE_OHOS_SHIM_ZDOTDIR ZCODE_OHOS_REAL_ZDOTDIR",
    );
    // ZDOTDIR 还原与 PATH 前置都在 source 用户 .zlogin 之后
    const loginLines = login.split("\n");
    const sourceLine = loginLines.findIndex((line) => line.includes('"$ZDOTDIR/.zlogin"'));
    expect(sourceLine).toBeGreaterThan(0);
    expect(loginLines.indexOf('export ZDOTDIR="$ZCODE_OHOS_USER_ZDOTDIR"')).toBeGreaterThan(
      sourceLine,
    );
  });

  it("其余三个文件不前置 PATH，也不清理辅助变量（登录 shell 的最后一个文件才收尾）", () => {
    for (const name of [".zshenv", ".zprofile", ".zshrc"] as const) {
      expect(files[name]).not.toContain("ZCODE_OHOS_BRIDGE_BIN");
      expect(files[name]).not.toContain("unset ZCODE_OHOS_USER_ZDOTDIR");
    }
  });
});

describe("ensureOhosTerminalZdotdirShim", () => {
  it("写出四个垫片文件并返回垫片目录", async () => {
    const { shimDir, bridgeBinDir } = await makeLayout();
    expect(ensureOhosTerminalZdotdirShim({ shimDir, bridgeBinDir })).toBe(shimDir);
    const expected = buildOhosTerminalZdotdirShimFiles({ shimDir, bridgeBinDir });
    for (const [name, content] of Object.entries(expected)) {
      expect(readFileSync(join(shimDir, name), "utf8")).toBe(content);
    }
  });

  it("内容一致时不重写（幂等重建）", async () => {
    const { shimDir, bridgeBinDir } = await makeLayout();
    ensureOhosTerminalZdotdirShim({ shimDir, bridgeBinDir });
    const before = statSync(join(shimDir, ".zlogin"));
    expect(ensureOhosTerminalZdotdirShim({ shimDir, bridgeBinDir })).toBe(shimDir);
    const after = statSync(join(shimDir, ".zlogin"));
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it("内容变了就按当前桥目录重写", async () => {
    const { root, shimDir, bridgeBinDir } = await makeLayout();
    ensureOhosTerminalZdotdirShim({ shimDir, bridgeBinDir });
    const movedBridgeBin = join(root, "bridge-2", "bin");
    mkdirSync(movedBridgeBin, { recursive: true });
    ensureOhosTerminalZdotdirShim({ shimDir, bridgeBinDir: movedBridgeBin });
    expect(readFileSync(join(shimDir, ".zlogin"), "utf8")).toContain(
      `ZCODE_OHOS_BRIDGE_BIN=${JSON.stringify(movedBridgeBin)}`,
    );
  });

  it("桥目录不存在时不生成（保持用户原环境）", async () => {
    const root = await makeRoot();
    const shimDir = join(root, "zdotdir");
    expect(
      ensureOhosTerminalZdotdirShim({ shimDir, bridgeBinDir: join(root, "missing", "bin") }),
    ).toBeUndefined();
    expect(statSync(shimDir, { throwIfNoEntry: false })).toBeUndefined();
  });

  it("垫片目录不可写时返回 undefined", async () => {
    const { root, bridgeBinDir } = await makeLayout();
    const blocked = join(root, "blocked");
    writeFileSync(blocked, "");
    expect(ensureOhosTerminalZdotdirShim({ shimDir: blocked, bridgeBinDir })).toBeUndefined();
  });
});

describe("broker 源码与垫片接线", () => {
  const read = (path: string): string =>
    readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

  it("可读镜像与嵌入源码都在两条 spawn 路径上装垫片", () => {
    for (const path of [
      "../src/main/desktopOhosTerminalBroker.ts",
      "../scripts/ohos-terminal-broker.ts",
    ]) {
      const source = read(path);
      expect(source).toContain("ZCODE_OHOS_TERMINAL_ZDOTDIR");
      expect(source.match(/applyZdotdirShim\(env\);/gu)).toHaveLength(2);
    }
  });
});
