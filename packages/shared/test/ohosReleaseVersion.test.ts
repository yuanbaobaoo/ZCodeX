import assert from "node:assert/strict";
import { test } from "vitest";
import {
  compareOhosReleaseTags,
  compareOhosReleaseVersions,
  mapGithubReleaseToUpdateInfo,
  ohosArtifactVersionFromTag,
  ohosReleasePageUrl,
  ohosVersionCodeFromTag,
  parseOhosReleaseAtomFeed,
  parseOhosReleaseVersion,
} from "../src/ohosReleaseVersion.js";

test("parseOhosReleaseVersion: 识别既有 tag 形态", () => {
  assert.deepEqual(parseOhosReleaseVersion("v3.14.3"), {
    major: 3,
    minor: 14,
    patch: 3,
    kind: "base",
    seq: 0,
  });
  assert.deepEqual(parseOhosReleaseVersion("3.14.3"), {
    major: 3,
    minor: 14,
    patch: 3,
    kind: "base",
    seq: 0,
  });
  assert.deepEqual(parseOhosReleaseVersion("v3.14.3-ohos-patch7"), {
    major: 3,
    minor: 14,
    patch: 3,
    kind: "patch",
    seq: 7,
  });
  assert.deepEqual(parseOhosReleaseVersion("v3.14.3-ohos-fix2"), {
    major: 3,
    minor: 14,
    patch: 3,
    kind: "fix",
    seq: 2,
  });
  // 未识别后缀按基线参与排序（kind=dev）
  const dev = parseOhosReleaseVersion("v3.14.3-dev");
  assert.equal(dev?.kind, "dev");
  assert.equal(parseOhosReleaseVersion("ohos-tools"), null);
  assert.equal(parseOhosReleaseVersion("v3.14"), null);
});

test("compareOhosReleaseVersions: 排序与发版时序一致", () => {
  // dev 与 base 同级（见下方断言），不参与严格递增序列
  const ordered = [
    "v3.14.3",
    "v3.14.3-ohos-fix2",
    "v3.14.3-ohos-fix10",
    "v3.14.3-ohos-patch1",
    "v3.14.3-ohos-patch7",
    "v3.14.3-ohos-patch10",
    "v3.14.4",
  ];
  for (let i = 0; i + 1 < ordered.length; i += 1) {
    const diff = compareOhosReleaseTags(ordered[i + 1]!, ordered[i]);
    assert.ok(diff !== null && diff > 0, `${ordered[i + 1]} 应大于 ${ordered[i]}`);
    const same = compareOhosReleaseTags(ordered[i]!, ordered[i]!);
    assert.equal(same, 0);
  }

  // dev 与 base 同级：互不提示更新
  assert.equal(compareOhosReleaseTags("v3.14.3-dev", "v3.14.3"), 0);
  // 跨基线恒增
  assert.ok(compareOhosReleaseTags("v4.0.0", "v3.14.3-ohos-patch99")! > 0);
  // 无法解析返回 null
  assert.equal(compareOhosReleaseTags("garbage", "v3.14.3"), null);
});

test("compareOhosReleaseVersions: 结构化入参直接比较", () => {
  const a = parseOhosReleaseVersion("v3.14.3-ohos-patch10")!;
  const b = parseOhosReleaseVersion("v3.14.3-ohos-patch7")!;
  // 回归点：patch10 > patch7（纯字典序会得到相反结果）
  assert.ok(compareOhosReleaseVersions(a, b) > 0);
});

test("ohosArtifactVersionFromTag: 资产名版本段与 tag 后缀解耦", () => {
  assert.equal(ohosArtifactVersionFromTag("v4.0.0-ohos-patch3"), "4.0.0-patch3");
  assert.equal(ohosArtifactVersionFromTag("v4.0.0-ohos-patch10"), "4.0.0-patch10");
  assert.equal(ohosArtifactVersionFromTag("v4.0.0"), "4.0.0");
  assert.equal(ohosArtifactVersionFromTag("v3.14.3-ohos-fix2"), "3.14.3-fix2");
  // dev 不产生发行包，回退基础版本段；非法 tag 返回 null 由调用方兜底。
  assert.equal(ohosArtifactVersionFromTag("v4.0.0-dev"), "4.0.0");
  assert.equal(ohosArtifactVersionFromTag("ohos-tools"), null);
});

test("ohosVersionCodeFromTag: 跨基线单调且在 int32 内", () => {
  assert.equal(ohosVersionCodeFromTag("v3.14.3"), 31_403_000);
  assert.equal(ohosVersionCodeFromTag("v3.14.3-ohos-fix2"), 31_403_002);
  assert.equal(ohosVersionCodeFromTag("v3.14.3-ohos-patch1"), 31_403_501);
  assert.equal(ohosVersionCodeFromTag("v3.14.3-ohos-patch7"), 31_403_507);
  // 同基线内 patch7 < patch10 < 3.14.4 裸基线
  assert.ok(
    ohosVersionCodeFromTag("v3.14.3-ohos-patch7") < ohosVersionCodeFromTag("v3.14.3-ohos-patch10"),
  );
  assert.ok(ohosVersionCodeFromTag("v3.14.3-ohos-patch10") < ohosVersionCodeFromTag("v3.14.4"));
  assert.ok(ohosVersionCodeFromTag("v3.14.3-ohos-patch7") < 2 ** 31 - 1);

  assert.throws(() => ohosVersionCodeFromTag("ohos-tools"));
  assert.throws(() => ohosVersionCodeFromTag("v3.100.3"));
  assert.throws(() => ohosVersionCodeFromTag("v3.14.3-ohos-patch500"));
});

test("mapGithubReleaseToUpdateInfo: latest 响应字段映射", () => {
  const mapped = mapGithubReleaseToUpdateInfo({
    tag_name: "v3.14.3-ohos-patch7",
    html_url: "https://github.com/yuanbaobaoo/ZCodeX/releases/tag/v3.14.3-ohos-patch7",
    body: "## v3.14.3-ohos-patch7\n\n- 修复某问题",
    published_at: "2026-10-01T00:00:00Z",
  });
  assert.deepEqual(mapped, {
    version: "3.14.3-ohos-patch7",
    title: "v3.14.3-ohos-patch7",
    markdown: "## v3.14.3-ohos-patch7\n\n- 修复某问题",
    releaseDate: "2026-10-01T00:00:00Z",
    htmlUrl: "https://github.com/yuanbaobaoo/ZCodeX/releases/tag/v3.14.3-ohos-patch7",
  });

  // body/published_at 可缺省
  const minimal = mapGithubReleaseToUpdateInfo({
    tag_name: "v3.15.0",
    html_url: "https://github.com/yuanbaobaoo/ZCodeX/releases/tag/v3.15.0",
    body: null,
  });
  assert.equal(minimal?.markdown, null);
  assert.equal(minimal?.releaseDate, undefined);

  assert.equal(mapGithubReleaseToUpdateInfo({ tag_name: "v1" }), null);
  assert.equal(mapGithubReleaseToUpdateInfo(null), null);
});

test("parseOhosReleaseAtomFeed: 首个 entry 作为最新版本（降级数据源）", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Releases · yuanbaobaoo/ZCodeX</title>
  <entry>
    <title>v3.14.3-ohos-patch7</title>
    <updated>2026-10-08T05:04:17Z</updated>
    <content type="html">&lt;h2&gt;v3.14.3-ohos-patch7&lt;/h2&gt;</content>
  </entry>
  <entry>
    <title>v3.14.3-ohos-patch6</title>
    <updated>2026-10-07T05:04:17Z</updated>
  </entry>
</feed>`;
  const mapped = parseOhosReleaseAtomFeed(xml);
  assert.equal(mapped?.version, "3.14.3-ohos-patch7");
  assert.equal(mapped?.title, "v3.14.3-ohos-patch7");
  assert.equal(mapped?.markdown, null);
  assert.equal(mapped?.releaseDate, "2026-10-08T05:04:17Z");
  assert.equal(
    mapped?.htmlUrl,
    "https://github.com/yuanbaobaoo/ZCodeX/releases/tag/v3.14.3-ohos-patch7",
  );

  // 无 entry / 无 title 返回 null；title 中的 XML 实体需反转义
  assert.equal(parseOhosReleaseAtomFeed("<feed></feed>"), null);
  assert.equal(parseOhosReleaseAtomFeed("<entry><updated>x</updated></entry>"), null);
  const escaped = parseOhosReleaseAtomFeed("<entry><title>v1.0.0 &amp; stable</title></entry>");
  assert.equal(escaped?.title, "v1.0.0 & stable");
});

test("ohosReleasePageUrl: release 页地址由仓库常量拼出", () => {
  assert.equal(
    ohosReleasePageUrl("v3.14.3-ohos-patch7"),
    "https://github.com/yuanbaobaoo/ZCodeX/releases/tag/v3.14.3-ohos-patch7",
  );
  // tag 里的特殊字符要转义，避免拼出越界的地址
  assert.equal(
    ohosReleasePageUrl("v1.0.0/rc 1"),
    "https://github.com/yuanbaobaoo/ZCodeX/releases/tag/v1.0.0%2Frc%201",
  );
  // 与 atom 解析路径同源：同一个 tag 拼出同一个跳转地址
  const atom = parseOhosReleaseAtomFeed("<entry><title>v3.14.3-ohos-patch7</title></entry>");
  assert.equal(atom?.htmlUrl, ohosReleasePageUrl("v3.14.3-ohos-patch7"));
});
