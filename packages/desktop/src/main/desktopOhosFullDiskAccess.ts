/*
 * OHOS「访问全盘文件」授权状态桥（main 侧，读者）：EntryAbility 在窗口创建与
 * onForeground 时把 checkAccessToken 结果写入 haps 沙箱桥文件（impl-04），
 * 这里读取并经目录 watch 推送变更给 renderer。路径与桥原语见 ohos/paths.ts、ohos/fileBridge.ts。
 *
 * 授权状态只投影「当前是否已授权」，不带任何需要重启或迁移的语义：数据根恒落应用沙箱，
 * 授权变化不影响主流程（impl-03 §4、impl-04）。
 */

import { isOhosRuntime, type OhosFullDiskAccessStatus } from "@zcode/shared";
import { readJsonSync, watchJsonValue, writeTextAtomic } from "./ohos/fileBridge.js";
import { OHOS_BRIDGE_PATHS } from "./ohos/paths.js";

const UNSUPPORTED_STATUS: OhosFullDiskAccessStatus = { supported: false, granted: false };

/** 组装推给 renderer 的状态：只含授权位。 */
export function buildOhosFullDiskAccessStatus(granted: boolean): OhosFullDiskAccessStatus {
  return { supported: true, granted };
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
  return buildOhosFullDiskAccessStatus(granted);
}

// 同步快照：早期引导（bootstrapOhosRuntimeEnv）注入 ZCODE_OHOS_FULL_DISK_ACCESS 用，
// 那里是同步上下文且早于首窗——桥文件尚未由 ArkTS 写入时按未授权报，watch 回调随后纠正。
export function readOhosFullDiskAccessGrantedSync(): boolean {
  if (!isOhosRuntime()) return false;
  const parsed = readJsonSync<{ granted?: unknown }>(OHOS_BRIDGE_PATHS.fullDiskAccessState);
  return typeof parsed?.granted === "boolean" ? parsed.granted : false;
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
