import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  installOhosSpawnCompat,
  planOhosNodeWorkerChild,
  startOhosWorkerChild,
  uninstallOhosSpawnCompatForTest,
} from "../src/ohosSpawnCompat.js";

type ChildProcessSpawn = (command: string, args: readonly string[]) => ChildProcess;

function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const tick = () => {
      if (check()) {
        resolve();
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        reject(new Error("waitFor timeout"));
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

async function collectExit(child: ChildProcess): Promise<[number | null, NodeJS.Signals | null]> {
  return new Promise((resolve) => child.once("exit", (code, signal) => resolve([code, signal])));
}

describe("startOhosWorkerChild", () => {
  it("bridges argv/env/stdout/stderr/stdin and propagates the exit code", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ohos-worker-"));
    const entry = join(dir, "entry.cjs");
    writeFileSync(
      entry,
      `
      console.log("argv-ok:" + process.argv[1].endsWith("entry.cjs") + ":env:" + process.env.OHOS_TEST_ENV);
      console.error("stderr-ok");
      let buffer = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf("\\n")) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (line === "exit7") {
            process.exit(7);
          }
          process.stdout.write("echo:" + line + "\\n");
        }
      });
      `,
    );

    const child = startOhosWorkerChild({
      entry,
      argv: [entry],
      env: { OHOS_TEST_ENV: "1" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const exitCode = collectExit(child);
    const spawned = new Promise<void>((resolve) => child.once("spawn", resolve));

    expect(child.pid).toBeUndefined();
    expect(child.spawnfile).toBe(process.execPath);
    await spawned;
    await waitFor(() => stdout.includes("argv-ok:true:env:1") && stderr.includes("stderr-ok"));
    child.stdin.write("ping\n");
    await waitFor(() => stdout.includes("echo:ping"));
    child.stdin.write("exit7\n");

    await expect(exitCode).resolves.toEqual([7, null]);
    // 线程内 process.exit 不得杀掉宿主：父事件循环仍能起新 Worker。
    const parentAlive = await new Promise<number | null>((resolve) => {
      const probe = startOhosWorkerChild({ argv: [], env: {}, source: "process.exit(4);" });
      probe.once("exit", (code) => resolve(code));
    });
    expect(parentAlive).toBe(4);
  }, 15_000);

  it("env 以传入为准，不并入宿主环境", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ohos-worker-"));
    const entry = join(dir, "env-check.cjs");
    process.env.OHOS_WORKER_PARENT_ONLY = "leak";
    try {
      writeFileSync(
        entry,
        `console.log("present:" + (process.env.OHOS_WORKER_CHILD_ONLY ?? "missing") + ";parent:" + (process.env.OHOS_WORKER_PARENT_ONLY ?? "missing"));`,
      );
      const child = startOhosWorkerChild({
        entry,
        argv: [entry],
        env: { OHOS_WORKER_CHILD_ONLY: "1" },
      });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      await collectExit(child);
      await waitFor(() => stdout.includes("present:1"));
      expect(stdout).toContain("parent:missing");
    } finally {
      delete process.env.OHOS_WORKER_PARENT_ONLY;
    }
  }, 15_000);

  it("cwd 契约：process.cwd() 返回请求值，chdir 只更新该值", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ohos-worker-"));
    const entry = join(dir, "cwd-check.cjs");
    writeFileSync(
      entry,
      `
      console.log("cwd:" + process.cwd());
      process.chdir("sub/dir");
      console.log("after:" + process.cwd());
      `,
    );
    const child = startOhosWorkerChild({
      entry,
      argv: [entry],
      env: {},
      cwd: "/data/storage/el2/base/files",
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    await collectExit(child);
    await waitFor(() => stdout.includes("after:"));
    // chdir 只更新 cwd 值（Worker 线程不能真 chdir）：相对目标按平台规则拼到请求值之后。
    const [before = "", after = ""] = stdout
      .split("\n")
      .map((line) => line.slice(line.indexOf(":") + 1));
    expect(stdout).toContain("cwd:/data/storage/el2/base/files");
    expect(after).not.toBe(before);
    expect(after.toLowerCase()).toContain("sub");
  }, 15_000);

  it("ESM 入口按文件 URL 加载", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ohos-worker-"));
    const entry = join(dir, "entry.mjs");
    writeFileSync(
      entry,
      `console.log("esm:" + (import.meta.url.endsWith("entry.mjs") ? "ok" : "bad"));`,
    );
    const child = startOhosWorkerChild({ entry, argv: [entry], env: {} });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    await expect(collectExit(child)).resolves.toEqual([0, null]);
    await waitFor(() => stdout.includes("esm:ok"));
  }, 15_000);

  it("--eval 形态：ESM 源码经 data URL 加载，CJS 源码按 require 语义求值", async () => {
    const esmChild = startOhosWorkerChild({
      source: 'console.log("payload:" + process.argv.at(-1));',
      sourceIsEsm: true,
      argv: ["--", "PAYLOAD"],
      env: {},
    });
    let esmOut = "";
    esmChild.stdout.on("data", (chunk: Buffer) => (esmOut += chunk.toString()));
    await collectExit(esmChild);
    await waitFor(() => esmOut.includes("payload:PAYLOAD"));

    const cjsChild = startOhosWorkerChild({
      source: "console.log('cjs:' + (typeof require === 'function'));",
      argv: [],
      env: {},
    });
    let cjsOut = "";
    cjsChild.stdout.on("data", (chunk: Buffer) => (cjsOut += chunk.toString()));
    await collectExit(cjsChild);
    await waitFor(() => cjsOut.includes("cjs:true"));
  }, 15_000);

  it("kill 按被信号终止的语义收尾", async () => {
    const child = startOhosWorkerChild({
      source: "setInterval(() => {}, 1000);",
      argv: [],
      env: {},
    });
    const exit = collectExit(child);
    const close = new Promise<[number | null, NodeJS.Signals | null]>((resolve) =>
      child.once("close", (code, signal) => resolve([code, signal])),
    );
    await new Promise<void>((resolve) => child.once("spawn", resolve));
    expect(child.kill("SIGTERM")).toBe(true);
    expect(child.killed).toBe(true);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBe("SIGTERM");
    await expect(exit).resolves.toEqual([null, "SIGTERM"]);
    await expect(close).resolves.toEqual([null, "SIGTERM"]);
  }, 15_000);

  it("未捕获异常走退出消息：exit 1、宿主存活、stderr 带栈", async () => {
    const child = startOhosWorkerChild({
      source: "setTimeout(() => { throw new Error('boom-marker'); }, 10);",
      argv: [],
      env: {},
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    await expect(collectExit(child)).resolves.toEqual([1, null]);
    await waitFor(() => stderr.includes("boom-marker"));
  }, 15_000);

  it("线程自然结束时按 exitCode 收尾", async () => {
    const child = startOhosWorkerChild({
      source: "process.exitCode = 5;",
      argv: [],
      env: {},
    });
    await expect(collectExit(child)).resolves.toEqual([5, null]);
  }, 15_000);
});

describe("planOhosNodeWorkerChild", () => {
  it("形态 (a)：绝对路径 .js/.cjs/.mjs 入口（含 plugin-host 前缀形态）", () => {
    expect(planOhosNodeWorkerChild(["/x/entry.cjs", "--flag"])).toEqual({
      entry: "/x/entry.cjs",
      argv: ["/x/entry.cjs", "--flag"],
      spawnargs: ["/x/entry.cjs", "--flag"],
    });
    expect(
      planOhosNodeWorkerChild(["/x/zcode.cjs", "__zcode-plugin-host", "/p/server.mjs"]),
    ).toMatchObject({
      entry: "/x/zcode.cjs",
      argv: ["/x/zcode.cjs", "__zcode-plugin-host", "/p/server.mjs"],
    });
    expect(planOhosNodeWorkerChild(["C:\\x\\entry.cjs"])).toMatchObject({
      entry: "C:\\x\\entry.cjs",
    });
  });

  it("形态 (b)：--input-type + --eval 源码，-- 后是参数", () => {
    expect(planOhosNodeWorkerChild(["--input-type=module", "--eval", "SRC", "--", "PAY"])).toEqual({
      source: "SRC",
      sourceIsEsm: true,
      argv: ["PAY"],
      spawnargs: ["--input-type=module", "--eval", "SRC", "--", "PAY"],
    });
    expect(planOhosNodeWorkerChild(["--input-type=module", "--eval", "SRC"])).toMatchObject({
      sourceIsEsm: true,
      argv: [],
    });
    expect(planOhosNodeWorkerChild(["--input-type=commonjs", "--eval", "SRC"])).toMatchObject({
      sourceIsEsm: false,
    });
  });

  it("形态 (c)：可 honour 的 Node 选项转 execArgv / resourceLimits", () => {
    expect(planOhosNodeWorkerChild(["--max-old-space-size=512", "/e/entry.mjs"])).toEqual({
      entry: "/e/entry.mjs",
      argv: ["/e/entry.mjs"],
      resourceLimits: { maxOldGenerationSizeMb: 512 },
      spawnargs: ["--max-old-space-size=512", "/e/entry.mjs"],
    });
    expect(
      planOhosNodeWorkerChild(["--require", "/p.cjs", "/x/zcode.cjs", "marker", "/s.js"]),
    ).toMatchObject({
      entry: "/x/zcode.cjs",
      execArgv: ["--require", "/p.cjs"],
    });
    expect(planOhosNodeWorkerChild(["-r=/p.cjs", "--eval", "SRC"])).toMatchObject({
      execArgv: ["-r=/p.cjs"],
      source: "SRC",
    });
  });

  it("形态 (c)：--no-warnings 照真机 agent execArgv 形态与 --require 一同被 honour", () => {
    expect(
      planOhosNodeWorkerChild([
        "--no-warnings",
        "--require",
        "/p/ohos-node-compat.cjs",
        "/g/zcode.cjs",
        "__zcode-plugin-host",
        "/c/server.mjs",
      ]),
    ).toEqual({
      entry: "/g/zcode.cjs",
      argv: ["/g/zcode.cjs", "__zcode-plugin-host", "/c/server.mjs"],
      execArgv: ["--no-warnings", "--require", "/p/ohos-node-compat.cjs"],
      spawnargs: [
        "--no-warnings",
        "--require",
        "/p/ohos-node-compat.cjs",
        "/g/zcode.cjs",
        "__zcode-plugin-host",
        "/c/server.mjs",
      ],
    });
  });

  it("其余形态一律放行真 spawn", () => {
    expect(planOhosNodeWorkerChild([])).toBeUndefined();
    expect(planOhosNodeWorkerChild(["--version"])).toBeUndefined();
    expect(planOhosNodeWorkerChild(["relative-entry.cjs"])).toBeUndefined();
    expect(planOhosNodeWorkerChild(["/x/entry.ts"])).toBeUndefined();
    expect(planOhosNodeWorkerChild(["--input-type=module"])).toBeUndefined();
    expect(planOhosNodeWorkerChild(["--eval"])).toBeUndefined();
    expect(planOhosNodeWorkerChild(["--max-old-space-size=bogus", "/e.js"])).toBeUndefined();
    expect(planOhosNodeWorkerChild(["--unknown-flag", "/e.cjs"])).toBeUndefined();
  });
});

// 补丁必须装在活的 CJS module 对象上（bundle 里所有 spawn 调用点都在调用时从该对象取值）；
// 用 require 观察同一个活对象，证明 install 替换、uninstall 恢复。
describe("ohosSpawnCompat live-module patch", () => {
  it('install 替换 require("node:child_process").spawn，uninstall 恢复原实现', async () => {
    const require = createRequire(import.meta.url);
    const live = require("node:child_process") as { spawn: ChildProcessSpawn };
    const originalSpawn = live.spawn;
    const previousRuntime = process.env.ZCODE_OHOS_RUNTIME;
    process.env.ZCODE_OHOS_RUNTIME = "1";
    try {
      installOhosSpawnCompat();
      expect(live.spawn).not.toBe(originalSpawn);
      expect(require("node:child_process").spawn).not.toBe(originalSpawn);

      // 未识别的形态仍走原实现（真子进程能起来、能退出）。
      const child = live.spawn(process.execPath, ["--version"]) as ChildProcess;
      const exitCode = await new Promise<number | null>((resolve) => child.once("exit", resolve));
      expect(exitCode).toBe(0);
    } finally {
      uninstallOhosSpawnCompatForTest();
      if (previousRuntime === undefined) delete process.env.ZCODE_OHOS_RUNTIME;
      else process.env.ZCODE_OHOS_RUNTIME = previousRuntime;
    }
    expect(live.spawn).toBe(originalSpawn);
  });

  it("非 OHOS 运行时不装补丁", () => {
    const require = createRequire(import.meta.url);
    const live = require("node:child_process") as { spawn: unknown };
    const originalSpawn = live.spawn;
    const previousRuntime = process.env.ZCODE_OHOS_RUNTIME;
    delete process.env.ZCODE_OHOS_RUNTIME;
    try {
      installOhosSpawnCompat();
      expect(live.spawn).toBe(originalSpawn);
    } finally {
      if (previousRuntime !== undefined) process.env.ZCODE_OHOS_RUNTIME = previousRuntime;
    }
  });

  it("plugin-host 形态被拦截成 Worker 伪子进程", async () => {
    const require = createRequire(import.meta.url);
    const live = require("node:child_process") as {
      spawn: (command: string, args?: readonly string[]) => ChildProcess;
    };
    const dir = mkdtempSync(join(tmpdir(), "ohos-spawn-"));
    const entry = join(dir, "zcode.cjs");
    writeFileSync(entry, `console.log("host:" + process.argv[2]);`);
    const previousRuntime = process.env.ZCODE_OHOS_RUNTIME;
    process.env.ZCODE_OHOS_RUNTIME = "1";
    installOhosSpawnCompat();
    try {
      const child = live.spawn(process.execPath, [entry, "__zcode-plugin-host", "/p/s.mjs"]);
      expect(child.spawnfile).toBe(process.execPath);
      expect(child.spawnargs).toEqual([entry, "__zcode-plugin-host", "/p/s.mjs"]);
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      await expect(collectExit(child)).resolves.toEqual([0, null]);
      await waitFor(() => stdout.includes("host:__zcode-plugin-host"));
    } finally {
      uninstallOhosSpawnCompatForTest();
      if (previousRuntime === undefined) delete process.env.ZCODE_OHOS_RUNTIME;
      else process.env.ZCODE_OHOS_RUNTIME = previousRuntime;
    }
  }, 15_000);
});
