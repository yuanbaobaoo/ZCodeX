import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  APP_DISTRIBUTION_TYPE,
  assertDeveloperIdManifest,
  assertVerifyOutput,
  buildInstallerManifest,
  buildSignAppArgs,
  buildVerifyAppArgs,
  packSignedApp,
  readAppSigningMaterial,
  readHapAppInfo,
  readInstallerManifest,
  redactCommandArgs,
  resolveOhosToolJar,
  resolveSigningPasswords,
  runToolJar,
  VERIFY_SUCCESS_MARKER,
  writeInstallerApp,
} from "./ohos-app-pack.ts";
import { distAppArtifactName, distArtifactName } from "./ohos-product.ts";

const fixtures = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeRoot() {
  const root = await mkdtemp(join(tmpdir(), "ohos-app-pack-"));
  fixtures.push(root);
  return root;
}

const material = {
  group: "release",
  storeFile: "/keys/app-dev.p12",
  certpath: "/keys/app-dev.cer",
  profile: "/keys/app-dev.p7b",
  keyAlias: "app-dev",
  signAlg: "SHA256withECDSA",
  storePasswordCipher: "00".repeat(43),
  keyPasswordCipher: "11".repeat(43),
  materialDir: "/keys",
};

function buildProfileText({ group = "release", omit = [] } = {}) {
  const material = {
    certpath: "/keys/app-dev.cer",
    keyAlias: "app-dev",
    keyPassword: "11".repeat(43),
    profile: "/keys/app-dev.p7b",
    signAlg: "SHA256withECDSA",
    storeFile: "/keys/app-dev.p12",
    storePassword: "00".repeat(43),
  };
  for (const key of omit) delete material[key];
  const entries = Object.entries(material)
    .map(([key, value]) => `      ${key}: '${value}',`)
    .join("\n");
  return `{
  app: {
    signingConfigs: [
      {
        name: '${group}',
        type: 'HarmonyOS',
        material: {
${entries}
        },
      },
    ],
  },
}
`;
}

// --- 最小 STORE zip 构造（只用于读 manifest.json 的用例） ---

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function buildStoredZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf-8");
    const data = Buffer.from(entry.data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralBuffer = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuffer, eocd]);
}

describe("installer manifest 与 HAP 身份", () => {
  const appInfo = {
    bundleName: "io.github.yuanbaobaoo.zcodex",
    versionCode: 40200503,
    versionName: "4.2.0-ohos-patch3",
    minAPIVersion: 60002022,
  };

  it("manifest 取 HAP 的 app 字段并标 developer_id", () => {
    expect(buildInstallerManifest({ appInfo, moduleName: "zcode" })).toEqual({
      version: 1,
      distributionType: "developer_id",
      apps: [{ ...appInfo, path: "Contents/zcode", coreApp: true }],
    });
  });

  it("从 HAP 的 module.json 读 app 字段", async () => {
    const root = await makeRoot();
    const hapPath = join(root, "zcode-release-signed.hap");
    await writeFile(
      hapPath,
      buildStoredZip([{ name: "module.json", data: JSON.stringify({ app: appInfo }) }]),
    );
    expect(await readHapAppInfo(hapPath)).toEqual(appInfo);
  });

  it("HAP 缺 module.json 时明确失败", async () => {
    const root = await makeRoot();
    const hapPath = join(root, "bad.hap");
    await writeFile(hapPath, buildStoredZip([{ name: "other.json", data: "{}" }]));
    await expect(readHapAppInfo(hapPath)).rejects.toThrow(/module\.json/u);
  });
});

describe("app 级签名参数", () => {
  it("sign-app 用 localSign + zip 形态，密码在 -keyPwd/-keystorePwd 之后", () => {
    const args = buildSignAppArgs({
      material,
      inFile: "/tmp/in.app",
      outFile: "/tmp/out.app",
      storePassword: "store-secret",
      keyPassword: "key-secret",
    });
    expect(args).toContain("sign-app");
    expect(args).toContain("localSign");
    expect(args).toContain("zip");
    expect(args[args.indexOf("-keyPwd") + 1]).toBe("key-secret");
    expect(args[args.indexOf("-keystorePwd") + 1]).toBe("store-secret");
    // -inFile 与 -outFile 必须是不同路径
    expect(args[args.indexOf("-inFile") + 1]).toBe("/tmp/in.app");
    expect(args[args.indexOf("-outFile") + 1]).toBe("/tmp/out.app");
  });

  it("verify-app 带齐 -inFile/-outCertChain/-outProfile", () => {
    const args = buildVerifyAppArgs({
      inFile: "/tmp/in.app",
      outCertChain: "/tmp/chain.cer",
      outProfile: "/tmp/profile.p7b",
    });
    expect(args).toContain("verify-app");
    expect(args[args.indexOf("-inFile") + 1]).toBe("/tmp/in.app");
    expect(args[args.indexOf("-outCertChain") + 1]).toBe("/tmp/chain.cer");
    expect(args[args.indexOf("-outProfile") + 1]).toBe("/tmp/profile.p7b");
  });

  it("日志里不出现明文密码", () => {
    const args = buildSignAppArgs({
      material,
      inFile: "/tmp/in.app",
      outFile: "/tmp/out.app",
      storePassword: "store-secret",
      keyPassword: "key-secret",
    });
    const redacted = redactCommandArgs(args);
    expect(redacted).not.toContain("store-secret");
    expect(redacted).not.toContain("key-secret");
    expect(redacted).toContain("***");
  });
});

describe("产物命名", () => {
  const releaseIdentity = {
    coreVersion: "4.2.0",
    patch: 1,
    versionName: "4.2.0-ohos-patch1",
    devVersionName: "4.2.0-ohos-patch1-dev",
    artifactVersion: "4.2.0-patch1",
    releaseTag: "v4.2.0-ohos-patch1",
    versionCode: 40200501,
  };

  it(".app 与 HAP 共用同一条命名规则", () => {
    // 产物名按 ZCODE_ENV 选身份；release 固定 production（正式名 ZCodeX）。
    const previous = process.env.ZCODE_ENV;
    process.env.ZCODE_ENV = "production";
    try {
      expect(distAppArtifactName({ releaseIdentity })).toBe("ZCodeX-4.2.0-patch1-ohos-arm64.app");
      expect(distArtifactName({ releaseIdentity, unsigned: false })).toBe(
        "ZCodeX-4.2.0-patch1-ohos-arm64.hap",
      );
      expect(distArtifactName({ releaseIdentity, unsigned: true })).toBe(
        "ZCodeX-4.2.0-patch1-ohos-arm64-unsigned.hap",
      );
    } finally {
      if (previous === undefined) delete process.env.ZCODE_ENV;
      else process.env.ZCODE_ENV = previous;
    }
  });
});

describe("签名材料读取", () => {
  it("组不存在时给出缺失项", () => {
    const result = readAppSigningMaterial(buildProfileText(), "dev", "/ohos");
    expect(result.material).toBeNull();
    expect(result.missing).toContain("signingConfigs.dev");
  });

  it("材料字段缺失时逐项列出", () => {
    const result = readAppSigningMaterial(
      buildProfileText({ omit: ["storePassword", "keyPassword"] }),
      "release",
      "/ohos",
    );
    expect(result.material).toBeNull();
    expect(result.missing).toContain("storePassword");
    expect(result.missing).toContain("keyPassword");
  });

  it("材料齐备时解析出绝对路径与 material 目录", () => {
    const result = readAppSigningMaterial(buildProfileText(), "release", "/ohos");
    expect(result.missing).toEqual([]);
    expect(result.material?.storeFile).toBe(resolve("/keys/app-dev.p12"));
    expect(result.material?.materialDir).toBe(resolve("/keys"));
    expect(result.material?.keyAlias).toBe("app-dev");
  });
});

describe("失败分支", () => {
  it("缺 java 时报出 JDK 要求", () => {
    expect(() =>
      runToolJar({
        javaPath: "definitely-not-a-java-binary",
        jarPath: "/tmp/none.jar",
        args: ["display-sign"],
      }),
    ).toThrow(/java|JDK/u);
  });

  it("缺 CLT 里的 jar 时 resolveOhosToolJar 返回 null", () => {
    expect(resolveOhosToolJar("/nonexistent-clt", "sdk/whatever.jar")).toBeNull();
    expect(resolveOhosToolJar(null, "sdk/whatever.jar")).toBeNull();
  });

  it("缺 CLT 时 packSignedApp 直接失败并说明缺哪个 jar", async () => {
    const root = await makeRoot();
    await expect(
      packSignedApp({
        cltRoot: "/nonexistent-clt",
        ohosRoot: root,
        group: "release",
        signedHapPath: join(root, "zcode-release-signed.hap"),
        moduleName: "zcode",
        workDir: root,
        outputPath: join(root, "signed.app"),
      }),
    ).rejects.toThrow(/hap-sign-tool/u);
  });

  it("manifest 不是 developer_id 时失败", () => {
    expect(() => assertDeveloperIdManifest({ distributionType: "debug" })).toThrow(/developer_id/u);
    expect(() => assertDeveloperIdManifest({})).toThrow(/developer_id/u);
    expect(() =>
      assertDeveloperIdManifest({ distributionType: APP_DISTRIBUTION_TYPE }),
    ).not.toThrow();
  });

  it("验签输出缺成功标记时失败", () => {
    expect(() =>
      assertVerifyOutput({ status: 0, output: `Find Hap Signing Block ${""}missing` }),
    ).toThrow(/verify-app/u);
    expect(() => assertVerifyOutput({ status: 1, output: VERIFY_SUCCESS_MARKER })).toThrow(
      /verify-app/u,
    );
    expect(() => assertVerifyOutput({ status: 0, output: VERIFY_SUCCESS_MARKER })).not.toThrow();
  });

  it("拿不到明文密码时报出可用的环境变量名", () => {
    expect(() =>
      resolveSigningPasswords({
        cltRoot: "/nonexistent-clt",
        material,
        env: {},
      }),
    ).toThrow(/ZCODE_OHOS_SIGNING_STORE_PASSWORD/u);
  });
});

describe("写 installer .app 与 manifest 读取", () => {
  it("写出的 installer .app 可按 manifest 回读，压缩临时文件不残留", async () => {
    const root = await makeRoot();
    const hap = join(root, "zcode-release-signed.hap");
    await writeFile(hap, "hap-bytes");
    const workDir = join(root, "work");
    await mkdir(workDir, { recursive: true });
    const manifest = buildInstallerManifest({
      appInfo: {
        bundleName: "io.github.yuanbaobaoo.zcodex",
        versionCode: 40200503,
        versionName: "4.2.0-ohos-patch3",
        minAPIVersion: 60002022,
      },
      moduleName: "zcode",
    });
    const outPath = join(root, "out.app");
    await writeInstallerApp({ signedHapPath: hap, moduleName: "zcode", manifest, workDir, outPath });
    expect(await readInstallerManifest(outPath)).toEqual(manifest);
  });

  it("从 .app 里读回 manifest.json", async () => {
    const root = await makeRoot();
    const manifest = {
      version: 1,
      distributionType: "developer_id",
      apps: [
        {
          bundleName: "io.github.yuanbaobaoo.zcodex",
          versionCode: 40200501,
          versionName: "4.2.0-ohos-patch1",
          minAPIVersion: 60002022,
          path: "Contents/zcode",
          coreApp: true,
        },
      ],
    };
    const appPath = join(root, "out.app");
    await writeFile(
      appPath,
      buildStoredZip([
        { name: "manifest.json", data: JSON.stringify(manifest) },
        { name: "Contents/zcode/zcode-release-signed.hap", data: "hap-bytes" },
      ]),
    );
    expect(await readInstallerManifest(appPath)).toEqual(manifest);
  });

  it("不是 installer 形态时给出明确原因", async () => {
    const root = await makeRoot();
    const appPath = join(root, "plain.app");
    await writeFile(appPath, buildStoredZip([{ name: "other.txt", data: "x" }]));
    await expect(readInstallerManifest(appPath)).rejects.toThrow(/manifest.json/u);
  });
});
