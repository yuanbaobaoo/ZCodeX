#!/usr/bin/env node
// OHOS 正式发布：bundle（release）→ HAP 签名（签名组）→ installer 模式 `.app` → app 级签名 → 验签 → dist。
// 默认签名组 release（app-dev / Developer ID 材料）；材料不可用时直接失败，不产出交付产物（spec 01）。
import { copyFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";

import { packSignedApp } from "./ohos-app-pack.ts";
import { requireCommandLineTools } from "./ohos-clt.ts";
import { CliError, createLog, fail, parseCli, printHelp, runProcess } from "./ohos-cli.ts";
import { applyOhosDotEnv } from "./ohos-env.ts";
import {
  distAppArtifactName,
  ensureProductProfile,
  OHOS_MODULE_NAME,
  OHOS_RELEASE_PRODUCT,
  resolveProductBuild,
} from "./ohos-product.ts";
import { readSigningMaterialState } from "./ohos-signing.ts";
import { readOhosReleaseIdentity } from "./ohos-version.ts";

await applyOhosDotEnv();

const PREFIX = "ohos:release";
const log = createLog(PREFIX);
const desktopRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(desktopRoot, "..", "..");
const ohosRoot = join(desktopRoot, "ohos");
const distRoot = join(desktopRoot, "dist");
const DEFAULT_SIGNING_GROUP = "release";

const HELP = `OHOS 正式发布：bundle（release）→ HAP 签名 → 签名 .app（installer 模式）→ dist/

用法：
  pnpm ohos:release [选项]

选项：
  --signing <name>   签名组名（默认 ${DEFAULT_SIGNING_GROUP}）；材料不可用时直接失败
  --skip-build       透传 bundle：跳过 JS 产物重建
  --skip-agent       透传 bundle：跳过 Agent bundle
  --dry-run          只打印步骤
  -h, --help         查看帮助

产物是 installer 模式的签名 .app（manifest.json + Contents/<模块名>/*.hap），
落到 packages/desktop/dist/。`;

let options;
try {
  options = parseCli(process.argv.slice(2), {
    values: { "--signing": "signing" },
    booleans: {
      "--skip-build": "skipBuild",
      "--skip-agent": "skipAgent",
      "--dry-run": "dryRun",
    },
    defaults: { signing: DEFAULT_SIGNING_GROUP, skipBuild: false, skipAgent: false, dryRun: false },
  });
} catch (error) {
  fail(PREFIX, error instanceof CliError ? error.message : String(error));
}
if (options.help) {
  printHelp(HELP);
  process.exit(0);
}

// release 固定 production；产物身份与后端环境都不允许再覆盖。
process.env.ZCODE_ENV = "production";

let releaseIdentity;
let moduleBuild;
try {
  releaseIdentity = readOhosReleaseIdentity(repoRoot);
  moduleBuild = resolveProductBuild({
    ohosRoot,
    product: OHOS_RELEASE_PRODUCT,
    releaseIdentity,
  });
} catch (error) {
  fail(PREFIX, error instanceof Error ? error.message : String(error));
}

if (!options.dryRun) {
  try {
    await ensureProductProfile(ohosRoot, OHOS_RELEASE_PRODUCT);
  } catch (error) {
    fail(PREFIX, error instanceof Error ? error.message : String(error));
  }
}

const material = await readSigningMaterialState(ohosRoot, options.signing);
if (material.state !== "usable") {
  fail(
    PREFIX,
    `签名组 ${options.signing} 不可用（${material.state}：${material.missing.join("、") || "未知"}）：` +
      "release 产出的是签名 .app，材料缺失直接失败；" +
      "在 build-profile.json5 的 signingConfigs 里补齐材料",
  );
}
log("signing", `签名组 ${options.signing} 可用`);

let cltRoot;
try {
  cltRoot = requireCommandLineTools().root;
} catch (error) {
  fail(PREFIX, error instanceof Error ? error.message : String(error));
}

const appName = distAppArtifactName({ releaseIdentity });
const signedHap = moduleBuild.hapPath(true);
const bundleArgs = ["--product", OHOS_RELEASE_PRODUCT, "--env", "production"];
if (options.skipBuild) bundleArgs.push("--skip-build");
if (options.skipAgent) bundleArgs.push("--skip-agent");
const signArgs = ["--product", OHOS_RELEASE_PRODUCT, "--signing", options.signing];

if (options.dryRun) {
  log("dry-run", `node packages/desktop/scripts/bundle-ohos.ts ${bundleArgs.join(" ")}`);
  log("dry-run", `node packages/desktop/scripts/sign-ohos.ts ${signArgs.join(" ")}`);
  log(
    "dry-run",
    `app_packing_tool --mode installer --contents <tmp>/contents/${OHOS_MODULE_NAME} --out-path <tmp>/unsigned.app`,
  );
  log("dry-run", `hap-sign-tool sign-app -mode localSign -inForm zip → <tmp>/signed.app`);
  log("dry-run", `hap-sign-tool verify-app → <tmp>/cert-chain.cer + <tmp>/signed-profile.p7b`);
  log("dry-run", `copy <tmp>/signed.app → dist/${appName}`);
  log("dry-run", `write dist/artifact-name.txt（${appName}）`);
  process.exit(0);
}

log("bundle", `bundle-ohos.ts ${bundleArgs.join(" ")}`);
const bundle = await runProcess(process.execPath, ["scripts/bundle-ohos.ts", ...bundleArgs], {
  cwd: desktopRoot,
  stdio: "inherit",
});
if (bundle.status !== 0) fail(PREFIX, "bundle-ohos.ts 失败（看上方输出）。");

log("sign", `sign-ohos.ts ${signArgs.join(" ")}`);
const sign = await runProcess(process.execPath, ["scripts/sign-ohos.ts", ...signArgs], {
  cwd: desktopRoot,
  stdio: "inherit",
});
if (sign.status !== 0) fail(PREFIX, "sign-ohos.ts 失败（看上方输出）。");

const workDir = await mkdtemp(join(tmpdir(), "ohos-app-pack-"));
await mkdir(distRoot, { recursive: true });
const targetPath = resolve(distRoot, appName);
try {
  const packed = await packSignedApp({
    cltRoot,
    ohosRoot,
    group: options.signing,
    signedHapPath: signedHap,
    moduleName: OHOS_MODULE_NAME,
    workDir,
    outputPath: join(workDir, "signed.app"),
    log: (step, message) => log(step, message),
  });
  // 复制在清理 workDir 之前做：signed.app 是临时目录里的中间产物。
  await copyFile(packed.appPath, targetPath);
  await writeFile(resolve(distRoot, "artifact-name.txt"), `${appName}\n`);
  await pruneReleaseArtifacts(distRoot, appName);
  log(
    "artifact",
    `${appName}（${((await stat(targetPath)).size / 1024 / 1024).toFixed(0)}MB，` +
      `distributionType=${packed.manifest.distributionType}）`,
  );
  log("done", `输出目录 ${distRoot}`);
} catch (error) {
  fail(PREFIX, error instanceof Error ? error.message : String(error));
} finally {
  await rm(workDir, { recursive: true, force: true });
}

/**
 * dist/ 只放当前交付物：清掉上一版的 release 产物（.hap / .app），保留 .DS_Store 之类的系统文件。
 */
async function pruneReleaseArtifacts(directory: string, keepName: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  const pattern = /-ohos-arm64(\.app|-unsigned\.hap|\.hap)$/;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name === keepName) continue;
    if (!pattern.test(entry.name)) continue;
    await rm(join(directory, entry.name), { force: true });
    log("prune", `清理旧产物 ${entry.name}`);
  }
}
