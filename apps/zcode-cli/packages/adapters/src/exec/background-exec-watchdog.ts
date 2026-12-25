/**
 * 后台 exec 的无进展看门狗（apps/zcode-cli/docs/design/v2/tool/04-bash.md「后台命令的无进展看门狗」）。
 *
 * 前台等待预算在命令转后台时失效，命令此后没有时间上限：卡死的构建会一直占着后台任务，
 * 界面只显示「处理中」，没有任何失败信号。看门狗按「输出字节数不再增长」计时：每次输出增长
 * 都把期限推后，连续无进展超过阈值就停掉这个后台任务，让它以超时终态结算并上报。
 *
 * 判据是输出字节数而不是心跳：心跳每秒都在发，卡死的命令也照发。
 */

/** 无进展的默认阈值。 */
export const DEFAULT_BACKGROUND_EXEC_NO_PROGRESS_MS = 15 * 60_000;

/** 环境变量：覆盖无进展阈值（毫秒）。 */
export const BACKGROUND_EXEC_NO_PROGRESS_ENV_KEY = "ZCODE_BACKGROUND_EXEC_NO_PROGRESS_MS";

/** 解析无进展阈值；非法取值回落默认值。 */
export function resolveBackgroundExecNoProgressMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[BACKGROUND_EXEC_NO_PROGRESS_ENV_KEY]?.trim();
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_BACKGROUND_EXEC_NO_PROGRESS_MS;
}

export interface BackgroundExecWatchdogOptions {
  /** 无进展阈值（毫秒）。 */
  noProgressMs?: number;
  /** 到期回调。 */
  onTimeout: (noProgressMs: number) => void;
  /** 计时器（可注入，便于用例）。 */
  setTimer?: (callback: () => void, delayMs: number) => () => void;
}

export interface BackgroundExecWatchdogHandle {
  /** 输出字节数变化时调用：只有增长才推后期限。 */
  noteOutputBytes(totalBytes: number): void;
  /** 结束：清掉计时器。 */
  dispose(): void;
}

/**
 * 起一个无进展看门狗。
 *
 * 期限从现在开始计时；输出字节数增长时重新计时。计时器不阻止进程退出。
 */
export function startBackgroundExecWatchdog(
  options: BackgroundExecWatchdogOptions,
): BackgroundExecWatchdogHandle {
  const noProgressMs =
    options.noProgressMs !== undefined && options.noProgressMs > 0
      ? options.noProgressMs
      : DEFAULT_BACKGROUND_EXEC_NO_PROGRESS_MS;
  const setTimer =
    options.setTimer ??
    ((callback: () => void, delayMs: number): (() => void) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return () => clearTimeout(timer);
    });
  let lastBytes = 0;
  let cancel: (() => void) | undefined;
  const arm = (): void => {
    cancel?.();
    cancel = setTimer(() => {
      cancel = undefined;
      options.onTimeout(noProgressMs);
    }, noProgressMs);
  };
  arm();
  return {
    noteOutputBytes(totalBytes: number): void {
      if (totalBytes <= lastBytes) return;
      lastBytes = totalBytes;
      arm();
    },
    dispose(): void {
      cancel?.();
      cancel = undefined;
    },
  };
}
