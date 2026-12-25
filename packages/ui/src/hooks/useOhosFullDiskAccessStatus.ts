import { useCallback, useEffect, useState } from "react";
import type { IPlatformService, OhosFullDiskAccessStatus } from "@zcode/shared";

export interface OhosFullDiskAccessStatusState {
  /** 最近一次查询到的状态；未查询到时为 undefined。 */
  status: OhosFullDiskAccessStatus | undefined;
  /**
   * 重新查询一次状态（impl-04）。
   *
   * 状态有两个来源：main 的桥文件 watch 推送，以及界面自己查询。桥文件是 ArkTS 写的授权
   * 投影，落盘与授权变化都可能晚于界面挂载那一刻——只靠推送会显示陈旧状态，所以显示该
   * 状态的界面在显示时要重新查一次。
   */
  refresh: () => Promise<void>;
}

/**
 * 查询并订阅 OHOS「访问全盘文件」授权状态（impl-04）；非 OHOS 平台恒为 undefined。
 * 状态回流靠 main 的桥文件 watch 推送（系统设置改动后 ≤1s 刷新）。
 */
export function useOhosFullDiskAccessStatus(
  platform: IPlatformService,
): OhosFullDiskAccessStatusState {
  const [status, setStatus] = useState<OhosFullDiskAccessStatus | undefined>(undefined);
  const refresh = useCallback(async (): Promise<void> => {
    if (!platform.getOhosFullDiskAccessStatus) return;
    try {
      setStatus(await platform.getOhosFullDiskAccessStatus());
    } catch {
      // 查询失败保持上一次的值：状态未知不等于未授权。
    }
  }, [platform]);
  useEffect(() => {
    if (!platform.getOhosFullDiskAccessStatus) return;
    let cancelled = false;
    void platform
      .getOhosFullDiskAccessStatus()
      .then((next) => {
        if (!cancelled) setStatus(next);
      })
      .catch(() => {});
    const dispose = platform.onOhosFullDiskAccessChanged?.((next) => setStatus(next));
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, [platform]);
  return { refresh, status };
}
