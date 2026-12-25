import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BACKGROUND_EXEC_NO_PROGRESS_ENV_KEY,
  DEFAULT_BACKGROUND_EXEC_NO_PROGRESS_MS,
  resolveBackgroundExecNoProgressMs,
  startBackgroundExecWatchdog,
} from "../src/exec/background-exec-watchdog.js";
import { NodeExecutionAdapter } from "../src/exec/index.js";
import type {
  BackgroundExecutionSnapshot,
  BackgroundExecutionStartResult,
  ExecutionRequest,
  ExecutionResult,
  ExecutionRunOptions,
} from "@zcode/contracts";

// 后台 exec 的无进展看门狗（apps/zcode-cli/docs/design/v2/tool/04-bash.md「后台命令的无进展看门狗」）。

type BackgroundLifecycleCapableAdapter = NodeExecutionAdapter & {
  runBashWithBackgroundLifecycle?: (
    request: ExecutionRequest,
    lifecycle: { mode: "explicit" | "auto_on_timeout" },
    options?: ExecutionRunOptions,
  ) => Promise<
    | { kind: "foreground"; result: ExecutionResult }
    | { kind: "backgrounded"; task: BackgroundExecutionStartResult }
  >;
  waitForBackgroundTask?: (
    taskId: string,
    options?: { signal?: AbortSignal },
  ) => Promise<BackgroundExecutionSnapshot | undefined>;
};

describe("后台 exec 无进展看门狗", () => {
  it("阈值解析：非法取值回落默认值", () => {
    expect(resolveBackgroundExecNoProgressMs({})).toBe(DEFAULT_BACKGROUND_EXEC_NO_PROGRESS_MS);
    expect(
      resolveBackgroundExecNoProgressMs({ [BACKGROUND_EXEC_NO_PROGRESS_ENV_KEY]: "0" }),
    ).toBe(DEFAULT_BACKGROUND_EXEC_NO_PROGRESS_MS);
    expect(
      resolveBackgroundExecNoProgressMs({ [BACKGROUND_EXEC_NO_PROGRESS_ENV_KEY]: "abc" }),
    ).toBe(DEFAULT_BACKGROUND_EXEC_NO_PROGRESS_MS);
    expect(
      resolveBackgroundExecNoProgressMs({ [BACKGROUND_EXEC_NO_PROGRESS_ENV_KEY]: "2500" }),
    ).toBe(2500);
  });

  it("输出不增长时到期，输出增长时重新计时", () => {
    const delays: number[] = [];
    let fire: (() => void) | undefined;
    let fired: number | undefined;
    const handle = startBackgroundExecWatchdog({
      noProgressMs: 1000,
      onTimeout: (noProgressMs) => {
        fired = noProgressMs;
      },
      setTimer: (callback, delayMs) => {
        delays.push(delayMs);
        fire = callback;
        return () => {
          fire = undefined;
        };
      },
    });

    expect(delays.length).toBe(1);
    handle.noteOutputBytes(0);
    expect(delays.length).toBe(1, "字节数没有增长时不重新计时");
    handle.noteOutputBytes(10);
    expect(delays.length).toBe(2, "字节数增长时重新计时");
    expect(fired).toBeUndefined();

    fire?.();
    expect(fired).toBe(1000);

    handle.dispose();
  });

  it("后台命令长时间无输出时被停成超时终态并上报原因", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-exec-watchdog-"));
    const adapter = new NodeExecutionAdapter({
      outputRootDir: root,
      processEnv: { [BACKGROUND_EXEC_NO_PROGRESS_ENV_KEY]: "50" },
    });
    const capable = adapter as BackgroundLifecycleCapableAdapter;

    try {
      const result = await capable.runBashWithBackgroundLifecycle!(
        {
          command: {
            mode: "argv",
            file: process.execPath,
            args: ["-e", "setTimeout(() => {}, 10000)"],
          },
          timeoutMs: 0,
          outputLimit: { persistOutput: "always" },
          trace: {
            sessionId: "exec-watchdog-session",
            attributes: { toolCallId: "toolu_watchdog" },
          } as never,
        },
        { mode: "explicit" },
      );

      expect(result.kind).toBe("backgrounded");
      const snapshot = await capable.waitForBackgroundTask!(
        (result as { task: BackgroundExecutionStartResult }).task.taskId,
      );
      expect(snapshot?.status).toBe("timed_out");
      expect(snapshot?.result?.error?.message).toMatch(/no-progress watchdog/u);
    } finally {
      await adapter.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
