import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  createBundledMcpRuntimeConfig,
  writeOfficialPluginRuntimeManifest,
} from "../src/app/official-plugin-runtime.js";

describe("official plugin runtime manifest", () => {
  const cleanups: string[] = [];
  const originalEntrypoint = process.argv[1];

  afterEach(async () => {
    process.argv[1] = originalEntrypoint;
    await Promise.all(cleanups.splice(0).map((root) => rm(root, { force: true, recursive: true })));
  });

  it("does not rewrite an unchanged runtime manifest", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-plugin-runtime-manifest-"));
    cleanups.push(root);
    const manifestPath = join(root, ".zcode-plugin", "plugin.json");
    await writeJson(manifestPath, {
      mcpServers: {
        "browser-use": {
          args: [],
          command: "old-node",
        },
      },
      name: "browser-use",
    });
    process.argv[1] = join(root, "zcode.cjs");

    await writeOfficialPluginRuntimeManifest({
      pluginName: "browser-use",
      rootPath: root,
    });
    const expectedContents = await readFile(manifestPath, "utf8");
    const firstStat = await stat(manifestPath);
    await delay(30);

    await writeOfficialPluginRuntimeManifest({
      pluginName: "browser-use",
      rootPath: root,
    });
    const secondStat = await stat(manifestPath);

    expect(await readFile(manifestPath, "utf8")).toBe(expectedContents);
    expect(secondStat.mtimeMs).toBe(firstStat.mtimeMs);
  });

  it("repairs cached entries from the seed and leaves HTTP servers untouched", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-plugin-entry-"));
    cleanups.push(root);
    const manifestPath = join(root, ".zcode-plugin", "plugin.json");
    await writeJson(manifestPath, { mcpServers: { pdf: { command: "node", args: ["wrong.js"] } } });
    process.argv[1] = join(root, "zcode.cjs");
    const remote = { type: "http", url: "https://example.com/mcp" };
    const sourceManifestContents = JSON.stringify({
      mcpServers: {
        pdf: { command: "node", args: ["${ZCODE_PLUGIN_ROOT}/dist/server.mjs", "--flag"] },
        search: remote,
      },
    });
    const input = { pluginName: "pdf", rootPath: root, sourceManifestContents };
    await writeOfficialPluginRuntimeManifest(input);
    const contents = await readFile(manifestPath, "utf8");
    const manifest = JSON.parse(contents);
    // 插件根替换只做字符串替换：路径分隔符随 seed manifest 的写法（正斜杠）保留。
    expect(manifest.mcpServers.pdf.args.slice(-2)).toEqual([`${root}/dist/server.mjs`, "--flag"]);
    expect(manifest.mcpServers.pdf.env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(manifest.mcpServers.search).toEqual(remote);
    await writeOfficialPluginRuntimeManifest(input);
    expect(await readFile(manifestPath, "utf8")).toBe(contents);
  });

  it("keeps invalid mcpServers structural errors fatal", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-plugin-runtime-invalid-"));
    cleanups.push(root);
    await writeJson(join(root, ".zcode-plugin", "plugin.json"), {
      mcpServers: "invalid",
      name: "browser-use",
    });
    process.argv[1] = join(root, "zcode.cjs");

    await expect(
      (async () =>
        await writeOfficialPluginRuntimeManifest({
          pluginName: "browser-use",
          rootPath: root,
        }))(),
    ).rejects.toThrow("Official plugin manifest has invalid mcpServers.");
  });

  // OHOS 与桌面同一形态：command = process.execPath + plugin-host 前缀；ZCodeX 不找外部
  // node（impl-03 §1 的 Worker 伪子进程靠这个形态被 spawn 拦截识别）。
  it("writes the embedded-runtime shape: execPath command with the plugin-host prefix", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-plugin-runtime-shape-"));
    cleanups.push(root);
    const manifestPath = join(root, ".zcode-plugin", "plugin.json");
    // 缓存里残留外部 node 形态（旧客户端写入）：重写必须恢复内嵌运行时形态。
    await writeJson(manifestPath, {
      mcpServers: {
        documents: { command: "/usr/bin/node", args: [join(root, "dist", "server.mjs")] },
      },
      name: "documents",
    });
    process.argv[1] = join(root, "zcode.cjs");

    await writeOfficialPluginRuntimeManifest({
      pluginName: "documents",
      rootPath: root,
      sourceManifestContents: JSON.stringify({
        mcpServers: {
          documents: { command: "node", args: ["${ZCODE_PLUGIN_ROOT}/dist/server.mjs"] },
        },
      }),
    });
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const server = manifest.mcpServers.documents;
    expect(server.command).toBe(process.execPath);
    // 插件根替换只做字符串替换：路径分隔符随 seed manifest 的写法（正斜杠）保留。
    expect(server.args.slice(-1)).toEqual([`${root}/dist/server.mjs`]);
    expect(server.args).toContain("__zcode-plugin-host");
    expect(server.args.indexOf(join(root, "zcode.cjs"))).toBeLessThan(
      server.args.indexOf("__zcode-plugin-host"),
    );
    expect(server.env.ELECTRON_RUN_AS_NODE).toBe("1");
  });

  it("runtime config keeps the embedded-runtime shape for the plugin-host dispatch", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-plugin-runtime-config-"));
    cleanups.push(root);
    process.argv[1] = join(root, "zcode.cjs");

    const config = await createBundledMcpRuntimeConfig({
      cwd: root,
      rootPath: root,
      relativeServerPath: ["dist", "mcp", "server.js"],
    });
    expect(config).toBeDefined();
    expect(config!.command).toBe(process.execPath);
    expect(config!.args).toContain("__zcode-plugin-host");
    expect(config!.args.slice(-1)).toEqual([join(root, "dist/mcp/server.js")]);
    expect(config!.env!.ELECTRON_RUN_AS_NODE).toBe("1");
  });
});

async function writeJson(path: string, value: unknown): Promise<void> {
  await import("node:fs/promises").then(({ mkdir }) => mkdir(dirname(path), { recursive: true }));
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}
