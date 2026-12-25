// spec：specs/ohos-port/impl/impl-04 —— agent 可见的两个文件访问面快照。
//
// 断点：host 进程由 appspawn 拉起、不继承 main 的 env，main 注入的两个快照到不了 agent，
// agent Bash 读不到就无从判断能不能读用户目录。因此这两个快照在 agent spawn env 的
// 构造处按平台事实自取，本用例钉住取值与形态。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ZCODE_OHOS_FULL_DISK_ACCESS_STATE_FILE_ENV_KEY } from "@zcode/shared";
import {
  OHOS_FULL_DISK_ACCESS_STATE_FILENAME,
  readOhosFullDiskAccessGrantedSync,
  resolveOhosFileAccessEnvSnapshot,
  resolveOhosFullDiskAccessStatePaths,
} from "../src/ohos/ohosFileAccessEnv.js";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** OHOS 身份 + 真实 home 指向可读目录。 */
function ohosEnv(realHome: string): NodeJS.ProcessEnv {
  return { ZCODE_OHOS_RUNTIME: "1", ZCODE_OHOS_REAL_HOME: realHome };
}

/** 桥文件的 haps 形态候选（ArkTS context.filesDir 视图）。 */
function hapsStatePath(sandboxBase: string): string {
  return resolveOhosFullDiskAccessStatePaths(sandboxBase)[0];
}

/** 写桥文件：ArkTS 侧的目录由系统给，写入方不负责建目录之外的任何事。 */
function writeStateFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

describe("OHOS 文件访问面快照（agent 可见）", () => {
  it("非 OHOS 平台不注入这两个键", () => {
    const sandboxBase = makeTempDir("zcodex-file-access-");
    const snapshot = resolveOhosFileAccessEnvSnapshot(
      { ZCODE_OHOS_REAL_HOME: sandboxBase },
      sandboxBase,
    );
    expect(snapshot).toEqual({});
  });

  it("OHOS：全盘增强位取桥文件、用户目录位取真实 home 可读性", () => {
    const sandboxBase = makeTempDir("zcodex-file-access-");
    const realHome = makeTempDir("zcodex-real-home-");
    writeStateFile(hapsStatePath(sandboxBase), JSON.stringify({ granted: true, updatedAt: 1 }));

    const snapshot = resolveOhosFileAccessEnvSnapshot(ohosEnv(realHome), sandboxBase);

    expect(snapshot.ZCODE_OHOS_FULL_DISK_ACCESS).toBe("1");
    expect(snapshot.ZCODE_OHOS_USER_FILE_ACCESS).toBe("1");
  });

  it('桥文件缺失或损坏时全盘位按未授权报，形态是 "0" 而不是空值', () => {
    const sandboxBase = makeTempDir("zcodex-file-access-");
    const realHome = makeTempDir("zcodex-real-home-");

    const missing = resolveOhosFileAccessEnvSnapshot(ohosEnv(realHome), sandboxBase);
    expect(missing.ZCODE_OHOS_FULL_DISK_ACCESS).toBe("0");
    expect(missing.ZCODE_OHOS_USER_FILE_ACCESS).toBe("1");

    writeStateFile(hapsStatePath(sandboxBase), "{not json");
    const broken = resolveOhosFileAccessEnvSnapshot(ohosEnv(realHome), sandboxBase);
    expect(broken.ZCODE_OHOS_FULL_DISK_ACCESS).toBe("0");
  });

  it('真实 home 读不到时用户目录位是 "0"，与全盘位互不影响', () => {
    const sandboxBase = makeTempDir("zcodex-file-access-");
    const missingHome = join(makeTempDir("zcodex-real-home-"), "not-readable");
    writeStateFile(hapsStatePath(sandboxBase), JSON.stringify({ granted: true, updatedAt: 1 }));

    const snapshot = resolveOhosFileAccessEnvSnapshot(ohosEnv(missingHome), sandboxBase);

    expect(snapshot.ZCODE_OHOS_FULL_DISK_ACCESS).toBe("1");
    expect(snapshot.ZCODE_OHOS_USER_FILE_ACCESS).toBe("0");
  });

  it("桥文件候选覆盖 haps 形态与扁平形态", () => {
    const sandboxBase = makeTempDir("zcodex-file-access-");
    const candidates = resolveOhosFullDiskAccessStatePaths(sandboxBase);
    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toContain(join("haps", "zcode", "files"));
    expect(candidates[1]).toBe(join(sandboxBase, OHOS_FULL_DISK_ACCESS_STATE_FILENAME));

    // 扁平形态也认：写在那里同样读得到授权位。
    writeStateFile(candidates[1], JSON.stringify({ granted: true }));
    expect(readOhosFullDiskAccessGrantedSync(sandboxBase)).toBe(true);
  });

  it("快照带上全盘授权桥文件路径，agent 侧据此现场取值", () => {
    const sandboxBase = makeTempDir("zcodex-file-access-");
    const realHome = makeTempDir("zcodex-real-home-");

    const snapshot = resolveOhosFileAccessEnvSnapshot(ohosEnv(realHome), sandboxBase);

    expect(snapshot[ZCODE_OHOS_FULL_DISK_ACCESS_STATE_FILE_ENV_KEY]).toBe(
      hapsStatePath(sandboxBase),
    );
  });

  it("agent spawn env 带上这两个快照（接线）", () => {
    const source = readFileSync(
      join(repoRoot, "packages/services/src/zcode-agent/zcodeAgentProcessManager.ts"),
      "utf8",
    );
    expect(source).toContain("...resolveOhosFileAccessEnvSnapshot(),");
    // 用户目录位在 spawn env 的构造处取值；全盘增强位在每次工具子进程 spawn 时现读桥文件。
    const snapshotAt = source.indexOf("...resolveOhosFileAccessEnvSnapshot(),");
    const spawnAt = source.indexOf("env: childEnv");
    expect(snapshotAt).toBeGreaterThan(-1);
    expect(spawnAt).toBeGreaterThan(-1);
    expect(snapshotAt).toBeLessThan(spawnAt);
  });
});
