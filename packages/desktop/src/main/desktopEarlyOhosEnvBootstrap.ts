import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  isOhosRuntime,
  ZCODE_OHOS_FULL_DISK_ACCESS_ENV_KEY,
  ZCODE_OHOS_USER_FILE_ACCESS_ENV_KEY,
} from "@zcode/shared";
import { loadNodeSqlite } from "@zcode/shared/nodeSqliteCompat";
import { installOhosNodeRuntimeCompat } from "@zcode/shared/ohos-node-runtime-compat";
import {
  applyOhosUserShellEnvToProcessEnv,
  isOhosRealHomeReadable,
  resolveOhosRealHome,
} from "@zcode/services/ohos";
import {
  ensureOhosSandboxDataRootEnv,
  OHOS_SANDBOX_FILES,
} from "@zcode/services/ohos-dev-data-root";
import {
  refreshOhosLoginShellSnapshot,
  writeOhosTerminalShellHint,
} from "@zcode/services/ohos-login-snapshot";
import { resolveOhosZshPath } from "./desktopRuntimeEnv.js";
import { readOhosFullDiskAccessStateSync } from "./desktopOhosFullDiskAccess.js";

// 鸿蒙早期引导：必须在任何子进程 spawn 前执行（index.ts 顶部求值）。GUI 继承不到登录
// shell 环境，main/host 各自应用快照；数据根恒落应用沙箱，真实 home 只作只读输入源
// （与 host 共享同一份取值）。
export { OHOS_SANDBOX_FILES };

export function bootstrapOhosRuntimeEnv(): void {
  if (!isOhosRuntime()) return;

  // seccomp 白名单不含 io_uring（首次异步文件 IO 即 SIGSYS 击杀进程），
  // fork 前设 UV_USE_IO_URING=0 让 libuv 走线程池并被子进程继承。
  if (process.env.UV_USE_IO_URING === undefined) {
    process.env.UV_USE_IO_URING = "0";
  }

  // 数据根恒落应用沙箱（impl-03 §4）：应用自身产物（桥目录、凭据、会话、日志、快照）
  // 一律写沙箱，卸载即随沙箱清空。真实 home 只作只读输入源：读得到时可读
  // ~/.ssh/config 与登录 shell 环境，读不到不影响数据根，也不阻塞启动。
  const realHome = resolveOhosRealHome();
  // 全盘增强快照（impl-04）：ACCESS_USER_FULL_DISK 是否已开启（用户公共路径免弹窗），
  // 不表示真实 home 读得到。host/agent/Bash 经 env 继承自知文件访问面。此处早于
  // 首窗，桥文件可能尚未由 ArkTS 写入：桥文件缺失时状态未知，不能写成确定性的 "0"
  // （「还没写」不等于「未授权」），该键留空；桥文件出现后由 IPC watch 回调补写，
  // 之后拉起的子进程拿到纠正后的快照。
  const fullDiskAccessGranted = readOhosFullDiskAccessStateSync();
  if (fullDiskAccessGranted !== undefined) {
    process.env[ZCODE_OHOS_FULL_DISK_ACCESS_ENV_KEY] = fullDiskAccessGranted ? "1" : "0";
  }
  // 真实 home 的可读判据：只决定能不能读，不决定数据根落点。
  const realHomeReadable = realHome ? isOhosRealHomeReadable(realHome) : false;
  // 用户目录读写快照（impl-04）：判据是真实 home 实际可读，与全盘权限无关。
  process.env[ZCODE_OHOS_USER_FILE_ACCESS_ENV_KEY] = realHomeReadable ? "1" : "0";
  // 开发包数据根（impl-08）：标记存在才生效，正式包保持 {HOME}/.zcode。
  let devRoot: string | null = null;
  // 追踪日志经 Electron 适配层进 hilog（tag Electron）：装机排障用，记录分支与
  // 关键 env。注意默认缓冲滚动极快，抓取配方见 specs/ohos-port/README.md（hilog -G 16M + -T Electron）。
  console.error(
    `[ohos-bootstrap] realHome=${realHome ?? "(none)"} readable=${realHomeReadable} ` +
      `uid=${process.getuid?.() ?? "?"} envHOME=${process.env.HOME ?? "(none)"}`,
  );
  // 数据根 env 补丁（impl-03 §4）：main 与 host 共用同一份取值，两侧数据根不分叉。
  // 补丁与落点自检由适配层的 ensure 统一收口：落点不在沙箱时打出告警，不打断启动。
  const dataRootStatus = ensureOhosSandboxDataRootEnv();
  devRoot = dataRootStatus.devRoot;
  // 用户 shell 环境（登录快照）：main 注入 process.env；host/agent 由 host
  // 入口自行应用（不继承 main env）。
  applyOhosUserShellEnvToProcessEnv((message) => {
    console.error(`[ohos-bootstrap] ${message}`);
  });
  console.error(
    `[ohos-bootstrap] effective env: HOME=${process.env.HOME ?? "(none)"} ` +
      `ZCODE_DATA_BASE_DIR=${process.env.ZCODE_DATA_BASE_DIR ?? "(none)"}`,
  );
  if (devRoot) console.error(`[ohos-bootstrap] dev identity: dataRoot=${devRoot}`);

  // V8 JIT 引导必须尽早：沙箱默认禁 RWX，未 prctl(SET_JITFORT) 前跑重负载 JS
  // 会 CodeRange 崩溃。加载 sqlite 绑定即触发该 prctl 并预热兼容层缓存。
  // Node 20 兼容接管（node:sqlite require 钩子 + Promise.withResolvers polyfill，
  // specs/ohos-port/impl/impl-03 §14）先于 sqlite 预热安装，覆盖 main 静态图里的迟到取值。
  installOhosNodeRuntimeCompat();
  try {
    loadNodeSqlite();
  } catch (error) {
    // 绑定缺失不阻断启动：main 自身多为懒加载场景，报错会出现在具体功能路径。
    console.error("[ohos-bootstrap] sqlite adapter preload failed:", error);
  }

  // OHOS Electron 的 resourcesPath 与打包布局不对齐（实测两候选均 not-found），
  // 显式指到内置 Provider 配置的实际落盘位置。
  const builtinProviderConfig = join(
    "/data/storage/el1/bundle/zcode/resources/resfile/resources",
    "config/provider/zcode-builtin.json",
  );
  if (!process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE && existsSync(builtinProviderConfig)) {
    process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtinProviderConfig;
  }

  // 登录 shell 快照刷新（异步落盘）：main 侧系统 zsh 可 exec（host 视图没有），
  // 采集 rc 演算的完整环境；快照是 main/host/终端的唯一用户环境来源（impl-03）。
  if (realHome && realHomeReadable) {
    ohosLoginShellSnapshotReady = refreshOhosLoginShellSnapshot(realHome, OHOS_SANDBOX_FILES).then(
      (captured) => {
        console.error(`[ohos-bootstrap] login shell snapshot v3 captured=${captured}`);
        // 采集落盘后回灌 main 的 process.env：快照是唯一用户环境来源，引导期它还没落盘，
        // main 此时只有桥目录 PATH，用户目录与 DEVECO_CLI_CLT_PATH 都不在 env 里。
        // 写入路径与引导注入同一条（applyOhosUserShellEnvToProcessEnv），不另开写入点。
        if (captured) {
          applyOhosUserShellEnvToProcessEnv((message) => {
            console.error(`[ohos-bootstrap] ${message}`);
          });
        }
        return captured;
      },
      (error) => {
        console.error(`[ohos-bootstrap] login shell snapshot v3 failed: ${String(error)}`);
        return false;
      },
    );
  }
  // 终端 shell hint：fork env 传不进 appspawn host（装机实证），exec 又在 main——
  // main 视图解析出的可 exec shell 经文件下发，host 的 resolveTerminalShell 读取。
  const terminalShell = resolveOhosZshPath();
  if (terminalShell) {
    writeOhosTerminalShellHint(OHOS_SANDBOX_FILES, terminalShell);
  }
}

let ohosLoginShellSnapshotReady: Promise<boolean> | null = null;

/**
 * 首个 host spawn 前等待快照（有界）。快照是唯一用户环境来源（不再静态重放兜底），
 * 首次启动必须等采集完成，否则 agent/终端拿到的 PATH 缺 rc 演算结果（impl-03）。
 */
export async function waitForOhosLoginShellSnapshot(timeoutMs = 4_000): Promise<boolean> {
  const ready = ohosLoginShellSnapshotReady;
  if (!ready) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([ready, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

bootstrapOhosRuntimeEnv();
