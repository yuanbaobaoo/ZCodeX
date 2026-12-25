// spec：specs/ohos-port/impl/impl-04-权限文件与凭据.md —— 桥文件解析容错
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseOhosFullDiskAccessState,
  readOhosFullDiskAccessStateFileSync,
} from "../src/main/desktopOhosFullDiskAccess.js";

describe("parseOhosFullDiskAccessState", () => {
  it("parses granted=true", () => {
    expect(parseOhosFullDiskAccessState('{"granted":true,"updatedAt":1}\n')).toBe(true);
  });

  it("parses granted=false", () => {
    expect(parseOhosFullDiskAccessState('{"granted":false}')).toBe(false);
  });

  it("returns undefined for malformed JSON", () => {
    expect(parseOhosFullDiskAccessState("{not json")).toBeUndefined();
  });

  it("returns undefined when granted is missing or not boolean", () => {
    expect(parseOhosFullDiskAccessState("{}")).toBeUndefined();
    expect(parseOhosFullDiskAccessState('{"granted":"yes"}')).toBeUndefined();
    expect(parseOhosFullDiskAccessState("[true]")).toBeUndefined();
    expect(parseOhosFullDiskAccessState("null")).toBeUndefined();
  });
});

describe("readOhosFullDiskAccessStateFileSync", () => {
  it("桥文件缺失时状态未知，不等于未授权", () => {
    const dir = mkdtempSync(join(tmpdir(), "zcodex-fda-"));
    try {
      expect(
        readOhosFullDiskAccessStateFileSync(join(dir, "full-disk-access.json")),
      ).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("桥文件写着已授权时读到 true，写着未授权时读到 false", () => {
    const dir = mkdtempSync(join(tmpdir(), "zcodex-fda-"));
    const statePath = join(dir, "full-disk-access.json");
    try {
      writeFileSync(statePath, JSON.stringify({ granted: true, updatedAt: 1 }), "utf8");
      expect(readOhosFullDiskAccessStateFileSync(statePath)).toBe(true);
      writeFileSync(statePath, JSON.stringify({ granted: false, updatedAt: 2 }), "utf8");
      expect(readOhosFullDiskAccessStateFileSync(statePath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("桥文件损坏时状态未知", () => {
    const dir = mkdtempSync(join(tmpdir(), "zcodex-fda-"));
    const statePath = join(dir, "full-disk-access.json");
    try {
      writeFileSync(statePath, "{not json", "utf8");
      expect(readOhosFullDiskAccessStateFileSync(statePath)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
