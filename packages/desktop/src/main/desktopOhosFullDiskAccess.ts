/*
 * OHOS 文件访问状态桥（main 侧，读者）：EntryAbility 在窗口创建与 onForeground 时把
 * checkAccessToken(ACCESS_USER_FULL_DISK) 结果写入 haps 沙箱桥文件（impl-04），这里读取
 * 并经目录 watch 推送变更给 renderer。路径与桥原语见 ohos/paths.ts、ohos/fileBridge.ts。
 *
 * 状态有两个互不等价的授权位：全盘增强（ACCESS_USER_FULL_DISK，manual_settings）与用户
 * 目录实际可读（READ_WRITE_USER_FILE 是 system_grant，判据是真实 home 能不能读）。
 * 状态只投影「当前是什么」，不带任何需要重启或迁移的语义：数据根恒落应用沙箱，
 * 授权变化不影响主流程（impl-03 §4、impl-04）。
 */

import { isOhosRuntime, type OhosFullDiskAccessStatus } from "@zcode/shared";
import { isOhosUserFileAccessEnabled } from "@zcode/services/ohos";
import { readJsonSync, watchJsonValue, writeTextAtomic } from "./ohos/fileBridge.js";
import { OHOS_BRIDGE_PATHS } from "./ohos/paths.js";

const UNSUPPORTED_STATUS: OhosFullDiskAccessStatus = {
  supported: false,
  granted: false,
  realHomeReadable: false,
};

/**
 * 组装推给 renderer 的状态：全盘增强授权位 + 用户目录实际可读位，两者互不等价。
 */
export function buildOhosFullDiskAccessStatus(
  granted: boolean,
  realHomeReadable: boolean,
): OhosFullDiskAccessStatus {
  return { supported: true, granted, realHomeReadable };
}

// 解析桥文件内容；缺字段/坏 JSON 返回 undefined（调用方按未授权处理）。
export function parseOhosFullDiskAccessState(content: string): boolean | undefined {
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const granted = (parsed as { granted?: unknown }).granted;
    return typeof granted === "boolean" ? granted : undefined;
  } catch {
    return undefined;
  }
}

// 读取当前授权状态；桥文件未写或损坏时按未授权报（ArkTS 下一次写入会对齐真实状态）。
export async function readOhosFullDiskAccessStatus(): Promise<OhosFullDiskAccessStatus> {
  if (!isOhosRuntime()) {
    return UNSUPPORTED_STATUS;
  }
  const granted = readOhosFullDiskAccessGrantedSync();
  return buildOhosFullDiskAccessStatus(granted, readOhosUserFileAccessEnabledSync());
}

/**
 * 用户目录读写的实际状态：真实 home 实际可读即生效（判据见 services 的
 * isOhosRealHomeReadable）。它与全盘权限的授权位互不等价（impl-04）。
 */
export function readOhosUserFileAccessEnabledSync(): boolean {
  if (!isOhosRuntime()) return false;
  return isOhosUserFileAccessEnabled();
}

/**
 * 读取当前授权位；桥文件未写或损坏时返回 undefined（状态未知）。
 *
 * 「还没写」与「未授权」不等价：调用方据此决定是否把 env 写成确定性的 "0"——
 * 桥文件缺失时宁可留空，由桥文件出现后的 watch 回调补写（impl-04）。
 */
export function readOhosFullDiskAccessStateSync(): boolean | undefined {
  if (!isOhosRuntime()) return undefined;
  return readOhosFullDiskAccessStateFileSync(OHOS_BRIDGE_PATHS.fullDiskAccessState);
}

/** 同上，但路径可注入（测试用临时目录）。 */
export function readOhosFullDiskAccessStateFileSync(statePath: string): boolean | undefined {
  const parsed = readJsonSync<{ granted?: unknown }>(statePath);
  return typeof parsed?.granted === "boolean" ? parsed.granted : undefined;
}

// 同步快照：早期引导（bootstrapOhosRuntimeEnv）注入 ZCODE_OHOS_FULL_DISK_ACCESS 用，
// 那里是同步上下文且早于首窗。桥文件尚未由 ArkTS 写入时按未授权读，watch 回调随后纠正。
export function readOhosFullDiskAccessGrantedSync(): boolean {
  return readOhosFullDiskAccessStateSync() ?? false;
}

/**
 * watch 桥文件变更（ArkTS 在 onForeground 重写）。只在值变化时回调。
 * 非 OHOS 返回空 disposer。
 */
export function watchOhosFullDiskAccessGranted(
  onChange: (granted: boolean) => void,
  logger: { warn: (...args: unknown[]) => void },
): () => void {
  if (!isOhosRuntime()) {
    return () => {};
  }
  return watchOhosFullDiskAccessGrantedFile({
    statePath: OHOS_BRIDGE_PATHS.fullDiskAccessState,
    onChange,
    logger,
  });
}

/**
 * watch 桥文件并推送授权位变化。路径可注入（测试用临时目录）。
 *
 * emitInitial: true —— 注册 watch 时补发首值，消除「main 读桥文件 → 注册 watch」之间的
 * 竞态窗口。ArkTS 只在授权位变化时才重写桥文件、之后不再写：若它恰好在 main 读完桥文件
 * 之后、watch 注册之前把授权位改写掉，watch 既收不到变更事件（事件早于注册）也不会补发
 * 首值，这次跳变就永久丢失。补发首值把这次跳变补回来。
 */
export function watchOhosFullDiskAccessGrantedFile(options: {
  statePath: string;
  onChange: (granted: boolean) => void;
  logger: { warn: (...args: unknown[]) => void };
}): () => void {
  return watchJsonValue<boolean>({
    path: options.statePath,
    parse: (raw) =>
      typeof (raw as { granted?: unknown } | undefined)?.granted === "boolean"
        ? (raw as { granted: boolean }).granted
        : undefined,
    equals: (left, right) => left === right,
    onChange: (granted) => {
      options.onChange(granted);
    },
    // 注册即补发首值：堵住「读桥文件 → 注册 watch」之间丢掉变更的窗口（见上方说明）。
    emitInitial: true,
    logger: options.logger,
  });
}

/**
 * 写「去开启」请求文件（renderer 触发授权面板的通道）：iframe/window.open 自定义
 * scheme 在 OHOS Electron 均静默失败（真机实证，不进外部协议分发），改由 main 落
 * 请求文件、EntryAbility 前台轮询消费（impl-04）。
 */
export function writeOhosFullDiskAccessRequest(
  logger: { warn: (...args: unknown[]) => void } = console,
): void {
  if (!isOhosRuntime()) {
    return;
  }
  try {
    writeTextAtomic(OHOS_BRIDGE_PATHS.fullDiskAccessRequest, `${Date.now()}\n`);
  } catch (error) {
    logger.warn("[ohos-full-disk] write request failed:", error);
  }
}
