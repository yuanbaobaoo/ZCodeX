import { describe, expect, it } from "vitest";
import { resolveOhosBrokerShellSelection } from "../src/app/ohos-agent-shell-selection.js";

// OHOS Agent Bash 的 shell 选择（impl-03 §9）：虚拟 shell 标识优先于端口文件探测；
// env 被 sanitize 丢掉时才回落到「端口文件存在」。

describe("resolveOhosBrokerShellSelection", () => {
  it("ZCODE_OHOS_AGENT_SHELL 等于虚拟 shell 标识时选中 broker shell", () => {
    const selection = resolveOhosBrokerShellSelection(
      { ZCODE_OHOS_AGENT_SHELL: "ohos-broker-zsh" },
      () => false,
    );
    expect(selection).toMatchObject({
      id: "ohos-broker-zsh",
      path: "ohos-broker-zsh",
      dialect: "posix",
      source: "auto-detected",
    });
  });

  it("env 缺失且端口文件存在时回落选中", () => {
    const selection = resolveOhosBrokerShellSelection({}, () => true);
    expect(selection?.path).toBe("ohos-broker-zsh");
  });

  it("env 缺失且端口文件不存在时不选中", () => {
    expect(resolveOhosBrokerShellSelection({}, () => false)).toBeUndefined();
  });

  it("env 是其它值时不选中（不回落任意路径）", () => {
    expect(
      resolveOhosBrokerShellSelection({ ZCODE_OHOS_AGENT_SHELL: "/elsewhere/zsh" }, () => true),
    ).toBeUndefined();
  });

  it("env 命中时不依赖端口文件探测", () => {
    expect(
      resolveOhosBrokerShellSelection({ ZCODE_OHOS_AGENT_SHELL: " ohos-broker-zsh " }, () => false),
      ).toMatchObject({ id: "ohos-broker-zsh" });
  });
});
