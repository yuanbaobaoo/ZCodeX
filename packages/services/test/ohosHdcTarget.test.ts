import assert from "node:assert/strict";
import { test } from "vitest";
import { resolveOhosHdcTarget } from "../src/ohos/ohosUserShellEnv.js";

// impl-07：host 注入 ZCODE_HDC_TARGET，端口来自 `param get persist.hdc.port`。
test("resolveOhosHdcTarget 把 persist.hdc.port 转成 TCP target", () => {
  assert.equal(resolveOhosHdcTarget(() => "46273\n"), "127.0.0.1:46273");
  assert.equal(resolveOhosHdcTarget(() => "  46273  "), "127.0.0.1:46273");
});

test("resolveOhosHdcTarget 拒绝非法端口与空值", () => {
  assert.equal(resolveOhosHdcTarget(() => ""), undefined);
  assert.equal(resolveOhosHdcTarget(() => "   "), undefined);
  assert.equal(resolveOhosHdcTarget(() => "0"), undefined);
  assert.equal(resolveOhosHdcTarget(() => "-1"), undefined);
  assert.equal(resolveOhosHdcTarget(() => "abc"), undefined);
  assert.equal(resolveOhosHdcTarget(() => "1.5"), undefined);
});

test("resolveOhosHdcTarget 吞掉读取异常，不阻断 host 启动", () => {
  assert.equal(
    resolveOhosHdcTarget(() => {
      throw new Error("param not found");
    }),
    undefined,
  );
});
