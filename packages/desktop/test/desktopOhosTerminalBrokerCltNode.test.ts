import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildOhosTerminalWrapperBody,
  buildOhosTerminalWrapperLauncher,
  ensureOhosTerminalWrapperArtifacts,
  isLegacyOhosTerminalWrapper,
} from "../src/main/desktopOhosTerminalBroker.js";
import { resolveCltNodePath } from "../src/main/desktopOhosTerminalNodeRuntime.js";

const roots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "zcode-clt-node-"));
  roots.push(root);
  return root;
}

function writeFile(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  return path;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

// 假 node：打印自身路径与全部参数，用来断言「解析到哪个 node」与「argv 是否原样透传」。
function writeFakeNode(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '#!/bin/sh\necho "NODE=$0"\nfor arg in "$@"; do echo "ARG=$arg"; done\n');
  chmodSync(path, 0o755);
  return path;
}

interface FakeCltRoot {
  /** CLT 根目录。 */
  root: string;
  /** CLT 根下的 node。 */
  nodePath: string;
  /** toolchains 目录：PATH 反推 CLT 根时 hdc 所在处。 */
  toolchainsDir: string;
}

// 假 CLT 根：node/bin/node + 五项校验里的其余四项（ohpm/hvigor/sdk/toolchains）。
function writeFakeCltRoot(root: string, nodePath?: string): FakeCltRoot {
  const resolvedNode = nodePath ?? writeFakeNode(join(root, "node", "bin", "node"));
  mkdirSync(join(root, "ohpm", "bin"), { recursive: true });
  writeFileSync(join(root, "ohpm", "bin", "pm-cli.js"), "// pm\n");
  writeFileSync(join(root, "ohpm", "bin", "ohpm"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(root, "ohpm", "bin", "ohpm"), 0o755);
  mkdirSync(join(root, "hvigor", "bin"), { recursive: true });
  writeFileSync(join(root, "hvigor", "bin", "hvigorw.js"), "// hvigor\n");
  writeFileSync(join(root, "hvigor", "bin", "hvigorw"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(root, "hvigor", "bin", "hvigorw"), 0o755);
  const toolchainsDir = join(root, "sdk", "default", "openharmony", "toolchains");
  mkdirSync(toolchainsDir, { recursive: true });
  writeFileSync(join(toolchainsDir, "hdc"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(toolchainsDir, "hdc"), 0o755);
  mkdirSync(join(root, "sdk"), { recursive: true });
  return { root, nodePath: resolvedNode, toolchainsDir };
}

// 直接执行 wrapper（走它自己的 #!/bin/sh shebang），env 只给测试需要的变量。
function runWrapper(
  sandboxDir: string,
  env: NodeJS.ProcessEnv,
  args: string[] = ["-c", "echo hi"],
) {
  return spawnSync(join(sandboxDir, "zsh"), args, {
    env: { PATH: "/usr/bin:/bin", ...env },
    encoding: "utf8",
  });
}

// 同上，但让出事件循环：body 要连同进程里的假 broker，spawnSync 会把那条回路堵死。
function runWrapperAsync(
  sandboxDir: string,
  env: NodeJS.ProcessEnv,
  args: string[] = ["-c", "echo hi"],
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(join(sandboxDir, "zsh"), args, {
      env: { PATH: "/usr/bin:/bin", ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

/** 登录 shell 快照（v3）：快照里的 DEVECO_CLI_CLT_PATH 是终端 broker 的兜底解析来源。 */
function writeLoginShellSnapshot(sandboxBase: string, env: Record<string, string>): void {
  const dir = join(sandboxBase, ".zcode", "v2");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "ohos-login-env.json"),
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

describe("resolveCltNodePath", () => {
  it("DEVECO_CLI_CLT_PATH 指向的 CLT 根下取 tool/node/bin/node", () => {
    const root = makeRoot();
    const nodePath = writeFile(join(root, "tool", "node", "bin", "node"));

    expect(resolveCltNodePath({ DEVECO_CLI_CLT_PATH: root }, makeRoot())).toBe(nodePath);
  });

  it("tool/node/bin/node 不存在时取 node/bin/node", () => {
    const root = makeRoot();
    const nodePath = writeFile(join(root, "node", "bin", "node"));

    expect(resolveCltNodePath({ DEVECO_CLI_CLT_PATH: root }, makeRoot())).toBe(nodePath);
  });

  it("CLT 根下没有 node 时返回 undefined", () => {
    const root = makeRoot();

    expect(resolveCltNodePath({ DEVECO_CLI_CLT_PATH: root }, makeRoot())).toBeUndefined();
  });

  it("没有 DEVECO_CLI_CLT_PATH 时不按 home 下的目录布局解析", () => {
    const home = makeRoot();
    writeFile(join(home, "local", "commandline-tools-1.0.0", "tool", "node", "bin", "node"));

    expect(resolveCltNodePath({ HOME: home }, makeRoot())).toBeUndefined();
  });

  it("env 里没有 CLT 变量时按登录 shell 快照解析", () => {
    const root = makeRoot();
    const nodePath = writeFile(join(root, "tool", "node", "bin", "node"));
    const sandbox = makeRoot();
    writeLoginShellSnapshot(sandbox, { DEVECO_CLI_CLT_PATH: root });

    expect(resolveCltNodePath({}, sandbox)).toBe(nodePath);
  });

  it("env 的 COMMAND_LINE_TOOL_PATH 也能解析 CLT 根", () => {
    const root = makeRoot();
    const nodePath = writeFile(join(root, "node", "bin", "node"));

    expect(resolveCltNodePath({ COMMAND_LINE_TOOL_PATH: root }, makeRoot())).toBe(nodePath);
  });

  it("env 里的 CLT 变量优先于快照", () => {
    const envRoot = makeRoot();
    const envNode = writeFile(join(envRoot, "node", "bin", "node"));
    const snapshotRoot = makeRoot();
    writeFile(join(snapshotRoot, "tool", "node", "bin", "node"));
    const sandbox = makeRoot();
    writeLoginShellSnapshot(sandbox, { DEVECO_CLI_CLT_PATH: snapshotRoot });

    expect(resolveCltNodePath({ DEVECO_CLI_CLT_PATH: envRoot }, sandbox)).toBe(envNode);
  });
});

describe("wrapper 启动器：Node 解析候选顺序", () => {
  it("DEVECO_CLI_CLT_PATH 优先于 COMMAND_LINE_TOOL_PATH", () => {
    const root = makeRoot();
    const deveco = writeFakeCltRoot(join(root, "deveco"));
    const cmdline = writeFakeCltRoot(join(root, "cmdline"));
    const sandboxDir = join(root, "sandbox");
    ensureOhosTerminalWrapperArtifacts({ sandboxDir, portFile: join(root, "port.txt") });

    const result = runWrapper(sandboxDir, {
      DEVECO_CLI_CLT_PATH: deveco.root,
      COMMAND_LINE_TOOL_PATH: cmdline.root,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`NODE=${deveco.nodePath}`);
    expect(result.stdout).not.toContain(cmdline.nodePath);
  });

  it("没有 DEVECO_CLI_CLT_PATH 时取 COMMAND_LINE_TOOL_PATH", () => {
    const root = makeRoot();
    const cmdline = writeFakeCltRoot(join(root, "cmdline"));
    const sandboxDir = join(root, "sandbox");
    ensureOhosTerminalWrapperArtifacts({ sandboxDir, portFile: join(root, "port.txt") });

    const result = runWrapper(sandboxDir, { COMMAND_LINE_TOOL_PATH: cmdline.root });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`NODE=${cmdline.nodePath}`);
  });

  it("两个变量都没有时按 PATH 上的工具反推 CLT 根", () => {
    const root = makeRoot();
    const clt = writeFakeCltRoot(join(root, "clt"));
    const sandboxDir = join(root, "sandbox");
    ensureOhosTerminalWrapperArtifacts({ sandboxDir, portFile: join(root, "port.txt") });

    const result = runWrapper(sandboxDir, { PATH: clt.toolchainsDir });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`NODE=${clt.nodePath}`);
  });

  it("按 PATH 上的 ohpm / hvigorw 也能反推出同一个 CLT 根", () => {
    const root = makeRoot();
    const clt = writeFakeCltRoot(join(root, "clt"));
    const sandboxDir = join(root, "sandbox");
    ensureOhosTerminalWrapperArtifacts({ sandboxDir, portFile: join(root, "port.txt") });

    for (const toolDir of [join(clt.root, "ohpm", "bin"), join(clt.root, "hvigor", "bin")]) {
      const result = runWrapper(sandboxDir, { PATH: toolDir });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`NODE=${clt.nodePath}`);
    }
  });

  it("反推时跳过应用自己的桥目录与沙箱目录", () => {
    const root = makeRoot();
    const clt = writeFakeCltRoot(join(root, "clt"));
    const bridge = writeFakeCltRoot(join(root, ".zcode", "bridge"));
    const sandbox = writeFakeCltRoot(join(root, "data", "storage", "el2", "clt"));
    const wrapperDir = join(root, "sandbox");
    ensureOhosTerminalWrapperArtifacts({
      sandboxDir: wrapperDir,
      portFile: join(root, "port.txt"),
    });

    const result = runWrapper(wrapperDir, {
      PATH: [bridge.toolchainsDir, sandbox.toolchainsDir, clt.toolchainsDir].join(":"),
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`NODE=${clt.nodePath}`);
    expect(result.stdout).not.toContain(bridge.nodePath);
    expect(result.stdout).not.toContain(sandbox.nodePath);
  });

  it("PATH 上没有 CLT 形态时取 PATH 上的 node", () => {
    const root = makeRoot();
    const nodePath = writeFakeNode(join(root, "bin", "node"));
    const sandboxDir = join(root, "sandbox");
    ensureOhosTerminalWrapperArtifacts({ sandboxDir, portFile: join(root, "port.txt") });

    const result = runWrapper(sandboxDir, { PATH: join(root, "bin") });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`NODE=${nodePath}`);
  });

  it("全部落空时 stderr 报错并退出 127", () => {
    const root = makeRoot();
    const sandboxDir = join(root, "sandbox");
    ensureOhosTerminalWrapperArtifacts({ sandboxDir, portFile: join(root, "port.txt") });

    const result = runWrapper(sandboxDir, { PATH: join(root, "empty") }, ["-c", "echo hi"]);

    expect(result.status).toBe(127);
    expect(result.stderr).toContain("node runtime not found");
    expect(result.stderr).toContain("echo hi");
  });
});

describe("wrapper 启动器：argv 契约", () => {
  it("全部 argv 原样透传给 Node", () => {
    const root = makeRoot();
    const clt = writeFakeCltRoot(join(root, "clt"));
    const sandboxDir = join(root, "sandbox");
    ensureOhosTerminalWrapperArtifacts({ sandboxDir, portFile: join(root, "port.txt") });

    const result = runWrapper(sandboxDir, { DEVECO_CLI_CLT_PATH: clt.root }, [
      "-c",
      "echo hi",
      "extra",
    ]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`ARG=${join(sandboxDir, "zsh.js")}`);
    expect(result.stdout).toContain("ARG=-c");
    expect(result.stdout).toContain("ARG=echo hi");
    expect(result.stdout).toContain("ARG=extra");
  });

  it("最后一个 argv 是命令：body 连上 broker 收到的就是它", async () => {
    const root = makeRoot();
    const sandboxDir = join(root, "sandbox");
    const portFile = join(sandboxDir, "broker-port.txt");
    const nodePath = join(root, "clt", "node", "bin", "node");
    mkdirSync(dirname(nodePath), { recursive: true });
    // 真 node：body 才有 node:fs / node:net。
    symlinkSync(process.execPath, nodePath);
    const clt = writeFakeCltRoot(join(root, "clt"), nodePath);
    ensureOhosTerminalWrapperArtifacts({ sandboxDir, portFile });

    const requests: Array<Record<string, unknown>> = [];
    const server = createServer((socket) => {
      socket.on("data", (chunk) => {
        for (const line of String(chunk).split("\n")) {
          if (!line.trim()) continue;
          requests.push(JSON.parse(line) as Record<string, unknown>);
          socket.write(JSON.stringify({ type: "data", data: "ok\n" }) + "\n");
          socket.write(JSON.stringify({ type: "exit", code: 0 }) + "\n");
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    writeFileSync(portFile, `${port}\n`);
    try {
      const result = await runWrapperAsync(sandboxDir, { DEVECO_CLI_CLT_PATH: clt.root }, [
        "-c",
        "echo hello",
      ]);

      expect(result.status).toBe(0);
      expect(requests).toEqual([expect.objectContaining({ type: "exec", command: "echo hello" })]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("wrapper 产物形态", () => {
  it("旧形态的单文件 Node wrapper 被清掉并按新形态重建", () => {
    const root = makeRoot();
    const sandboxDir = join(root, "sandbox");
    const portFile = join(root, "port.txt");
    mkdirSync(sandboxDir, { recursive: true });
    const legacy =
      "#!/storage/Users/currentUser/local/commandline-tools-harmonyos-26.0.1.223/node/bin/node\n" +
      buildOhosTerminalWrapperBody(portFile);
    writeFileSync(join(sandboxDir, "zsh"), legacy);
    expect(isLegacyOhosTerminalWrapper(legacy)).toBe(true);

    expect(ensureOhosTerminalWrapperArtifacts({ sandboxDir, portFile })).toBe(
      join(sandboxDir, "zsh"),
    );
    const launcher = readFileSync(join(sandboxDir, "zsh"), "utf8");
    expect(launcher.startsWith("#!/bin/sh\n")).toBe(true);
    expect(launcher).not.toContain("commandline-tools-harmonyos-26.0.1.223");
    expect(readFileSync(join(sandboxDir, "zsh.js"), "utf8")).toBe(
      buildOhosTerminalWrapperBody(portFile),
    );
  });

  it("内容一致时不重写（幂等重建）", async () => {
    const root = makeRoot();
    const sandboxDir = join(root, "sandbox");
    const portFile = join(root, "port.txt");
    ensureOhosTerminalWrapperArtifacts({ sandboxDir, portFile });
    const launcherMtime = statSync(join(sandboxDir, "zsh")).mtimeMs;
    const bodyMtime = statSync(join(sandboxDir, "zsh.js")).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 20));

    ensureOhosTerminalWrapperArtifacts({ sandboxDir, portFile });

    expect(statSync(join(sandboxDir, "zsh")).mtimeMs).toBe(launcherMtime);
    expect(statSync(join(sandboxDir, "zsh.js")).mtimeMs).toBe(bodyMtime);
  });

  it("启动器不写死任何 Node 路径", () => {
    const root = makeRoot();
    const clt = writeFakeCltRoot(join(root, "clt"));
    const sandboxDir = join(root, "sandbox");
    ensureOhosTerminalWrapperArtifacts({ sandboxDir, portFile: join(root, "port.txt") });

    const launcher = buildOhosTerminalWrapperLauncher();
    expect(launcher.startsWith("#!/bin/sh\n")).toBe(true);
    expect(launcher).toContain("DEVECO_CLI_CLT_PATH");
    expect(launcher).toContain("COMMAND_LINE_TOOL_PATH");
    expect(readFileSync(join(sandboxDir, "zsh"), "utf8")).not.toContain(clt.root);
  });

  it("Node body 保留「最后一个 argv 是命令」的契约", () => {
    const body = buildOhosTerminalWrapperBody(
      "/data/storage/el2/base/files/zcode-terminal/broker-port.txt",
    );

    expect(body).toContain("process.argv[process.argv.length - 1]");
    expect(body).not.toContain("#!");
  });
});
