import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  bundledNpmRootCandidates,
  describeOhosSpawnableNodeProbe,
  probeOhosSpawnableNode,
  resetOhosSpawnableNodeCacheForTest,
  resolveOhosSpawnableNodeExecPath,
} from "../src/app/mcp-node-fallback.js";

// OHOS 真机（impl-07）：应用内「可执行 node」的判定必须是真实 exec 试跑——只看执行位会
// 选中包管理器装的 wrapper 脚本（带执行位但不是 ELF），平台拒绝 exec，报错还指向别的文件。

const originalPath = process.env.PATH;
const originalExplicit = process.env.ZCODE_OHOS_SPAWNABLE_NODE;

afterEach(() => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  if (originalExplicit === undefined) delete process.env.ZCODE_OHOS_SPAWNABLE_NODE;
  else process.env.ZCODE_OHOS_SPAWNABLE_NODE = originalExplicit;
  resetOhosSpawnableNodeCacheForTest();
});

/** 能真的起进程的候选：探针要 spawn 成功才算可执行。 */
function createRunnableNode(dir: string): string {
  const nodePath = join(dir, "node");
  writeFileSync(nodePath, "#!/bin/sh\nexit 0\n");
  chmodSync(nodePath, 0o755);
  return nodePath;
}

/** 带执行位但 exec 不掉的候选：shebang 指向不存在的解释器，execve 必然失败。 */
function createNonExecutableNode(dir: string): string {
  const nodePath = join(dir, "node");
  writeFileSync(nodePath, "#!/zcode-missing-interpreter\n");
  chmodSync(nodePath, 0o777);
  return nodePath;
}

describe("resolveOhosSpawnableNodeExecPath", () => {
  it("非 ohos 平台原样返回 execPath", async () => {
    await expect(resolveOhosSpawnableNodeExecPath("/bundle/electron", "darwin")).resolves.toBe(
      "/bundle/electron",
    );
  });

  it("ohos 上 PATH 里的 node 能真的起进程时用它", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ohos-node-"));
    const nodePath = createRunnableNode(dir);
    process.env.PATH = dir;
    delete process.env.ZCODE_OHOS_SPAWNABLE_NODE;
    resetOhosSpawnableNodeCacheForTest();

    await expect(
      resolveOhosSpawnableNodeExecPath("/data/storage/el1/bundle/libs/arm64/electron", "ohos"),
    ).resolves.toBe(nodePath);
  });

  it("ohos 上执行位通过但 exec 失败的候选判为不可执行，不回落 electron stub", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ohos-node-"));
    createNonExecutableNode(dir);
    process.env.PATH = dir;
    delete process.env.ZCODE_OHOS_SPAWNABLE_NODE;
    resetOhosSpawnableNodeCacheForTest();

    const resolved = await resolveOhosSpawnableNodeExecPath(
      "/data/storage/el1/bundle/libs/arm64/electron",
      "ohos",
    );
    // 不回落 electron stub：那样报错会指向 electron，而不是真正不可执行的那个文件。
    expect(resolved).toBeUndefined();
  });

  it("ohos 上探测不到任何 node 时不回落 electron stub", async () => {
    process.env.PATH = mkdtempSync(join(tmpdir(), "ohos-node-empty-"));
    delete process.env.ZCODE_OHOS_SPAWNABLE_NODE;
    resetOhosSpawnableNodeCacheForTest();

    await expect(
      resolveOhosSpawnableNodeExecPath("/data/storage/el1/bundle/libs/arm64/electron", "ohos"),
    ).resolves.toBeUndefined();
  });
});

describe("probeOhosSpawnableNode", () => {
  it("带执行位但不可执行的候选给出原因，文案点名「存在但不可执行」", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ohos-node-"));
    const nodePath = createNonExecutableNode(dir);
    resetOhosSpawnableNodeCacheForTest();

    const probe = await probeOhosSpawnableNode({
      env: { PATH: dir } as NodeJS.ProcessEnv,
      fallbackExecPath: "/bundle/electron",
      platform: "ohos",
    });

    expect(probe.execPath).toBeUndefined();
    expect(probe.rejected).toHaveLength(1);
    expect(probe.rejected[0]?.path).toBe(nodePath);
    expect(probe.rejected[0]?.reason).toBeTruthy();
    expect(describeOhosSpawnableNodeProbe(probe)).toContain("exists but is not executable");
    expect(describeOhosSpawnableNodeProbe(probe)).toContain(nodePath);
  });

  it("没有任何候选时文案说明是没找到 node，而不是不可执行", async () => {
    resetOhosSpawnableNodeCacheForTest();

    const probe = await probeOhosSpawnableNode({
      env: { PATH: "" } as NodeJS.ProcessEnv,
      fallbackExecPath: "/bundle/electron",
      platform: "ohos",
    });

    expect(probe.execPath).toBeUndefined();
    expect(probe.rejected).toEqual([]);
    expect(describeOhosSpawnableNodeProbe(probe)).toContain("no node runtime found");
  });

  it("非 ohos 平台直接返回调用方的运行时路径，不探测也不 spawn", async () => {
    resetOhosSpawnableNodeCacheForTest();

    const probe = await probeOhosSpawnableNode({
      fallbackExecPath: "/bundle/electron",
      platform: "darwin",
    });

    expect(probe).toEqual({ execPath: "/bundle/electron", rejected: [] });
  });
});

describe("bundledNpmRootCandidates", () => {
  it("按 baseDirs 顺序去重生成 node-runtime/npm 候选", () => {
    expect(bundledNpmRootCandidates(["/a", "/b", "/a"])).toEqual([
      join("/a", "node-runtime", "npm"),
      join("/b", "node-runtime", "npm"),
    ]);
  });
});
