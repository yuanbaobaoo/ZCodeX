import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  bundledNpmRootCandidates,
  resolveMcpNodeFallbackProvider,
} from "../src/app/mcp-node-fallback.js";

// OHOS 真机：ZCodeX 自身功能只跑内嵌运行时，自有 stdio MCP 子进程经 spawn 拦截跑在
// Worker 伪子进程里（impl-03 §1）；bootstrap 不探测、不回落任何用户环境的 node/npm/npx。

const originalRuntime = process.env.ZCODE_OHOS_RUNTIME;

afterEach(() => {
  if (originalRuntime === undefined) delete process.env.ZCODE_OHOS_RUNTIME;
  else process.env.ZCODE_OHOS_RUNTIME = originalRuntime;
});

describe("resolveMcpNodeFallbackProvider（OHOS）", () => {
  it("OHOS 运行时恒无 provider：不给 node/npm/npx 垫片，也不探测", () => {
    process.env.ZCODE_OHOS_RUNTIME = "1";
    expect(
      resolveMcpNodeFallbackProvider({
        cliStorageRoot: "/storage/cli",
        runtime: {
          baseDirs: ["/data/app/glm"],
          electronVersion: "44.7.0",
          execPath: "/data/app/electron",
        },
      }),
    ).toBeUndefined();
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
