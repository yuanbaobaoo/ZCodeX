// @vitest-environment jsdom
// spec：specs/ohos-port/impl/impl-04-权限文件与凭据.md —— 全盘授权状态在显示时重新查询
//
// 断点：桥文件是 ArkTS 写的授权投影，落盘与授权变化都可能晚于界面挂载那一刻；只靠变更
// 推送会让界面显示陈旧的「未开启」。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { IPlatformService, OhosFullDiskAccessStatus } from "@zcode/shared";
import {
  useOhosFullDiskAccessStatus,
  type OhosFullDiskAccessStatusState,
} from "../src/hooks/useOhosFullDiskAccessStatus.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const repoRoot = join(import.meta.dirname, "../../..");

let latest: OhosFullDiskAccessStatusState | undefined;

function Probe(props: { platform: IPlatformService }) {
  const state = useOhosFullDiskAccessStatus(props.platform);
  useEffect(() => {
    latest = state;
  }, [state]);
  return null;
}

describe("useOhosFullDiskAccessStatus", () => {
  it("refresh 会重新查一次状态", async () => {
    const status: OhosFullDiskAccessStatus = {
      granted: true,
      realHomeReadable: true,
      supported: true,
    };
    const getStatus = vi.fn(async () => status);
    const platform = {
      getOhosFullDiskAccessStatus: getStatus,
      onOhosFullDiskAccessChanged: vi.fn(() => () => {}),
    } as unknown as IPlatformService;
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(Probe, { platform }));
      });
      expect(getStatus).toHaveBeenCalledTimes(1);

      await act(async () => {
        await latest?.refresh();
      });

      expect(getStatus).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("引导页在鸿蒙那一步显示时重新查一次状态", () => {
    const source = readFileSync(
      join(repoRoot, "packages/ui/src/onboarding/OccupationOnboarding.tsx"),
      "utf8",
    );
    expect(source).toContain("refreshOhosFullDiskAccess");
    expect(source).toContain("void refreshOhosFullDiskAccess()");
  });
});
