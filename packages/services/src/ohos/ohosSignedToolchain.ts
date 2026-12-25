import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { createServiceLogger } from "#src/logger/serviceLogger.js";

/**
 * 真实 CLT 工具链 ELF 的按需原地自签（specs/ohos-port/impl/impl-07「工具链 ELF 的按需原地自签」）。
 *
 * 真机 app 域 exec 用户环境里的 ELF 时，OHOS 二进制签名闸门（BinSec `CheckSigned`）强制校验 ELF 的
 * `.codesign` 段：段缺失或段头无效一律 `Permission denied` / 退出 126。真实 CLT 里的工具链 ELF
 * 因此按需原地签：
 *
 *   状态命中 → 跳过（连只读判据都不跑）
 *   只读判据（`selfsign --check`）通过 → 什么都不做，该文件已有有效签名
 *   判据不通过 → 同目录临时文件上签名 → 校验 → `mv` 原子替换回真实文件 → 复核
 *
 * 判据只有只读的 `--check`：真实文件从不被 exec 试跑，exec 会让平台 `code_protect` 改 mtime/ctime
 * 并让该 inode 变不可写。除候选工具链 ELF 外不写用户环境的任何文件，也不做其它自修。
 */

const logger = createServiceLogger("ohos-toolchain-sign");

/** 候选条目：相对真实 CLT 根的完整相对路径。 */
export interface OhosToolchainSignCandidate {
  /** 相对真实 CLT 根的路径（POSIX 分隔）。 */
  relativePath: string;
}

/**
 * 候选集（可扩展配置）。
 *
 * `es2abc` 不在 `ark/build/bin`，而在 `sdk/default/openharmony/js/build-tools/ace-loader/bin/ark/build/bin/`。
 * `libusb_shared.z.so` 不是 exec 对象，不在候选集里；`hdc` 走随包客户端，不在候选集里。
 */
export const OHOS_TOOLCHAIN_SIGN_CANDIDATES: readonly OhosToolchainSignCandidate[] = [
  { relativePath: "toolchains/restool" },
  { relativePath: "toolchains/lib/hap-sign-tool" },
  { relativePath: "toolchains/lib/ohos_packing_tool" },
  { relativePath: "toolchains/lib/binary-sign-tool" },
  { relativePath: "toolchains/t1" },
  { relativePath: "toolchains/t2" },
  { relativePath: "toolchains/ark_disasm" },
  { relativePath: "toolchains/syscap_tool" },
  { relativePath: "toolchains/rawheap_translator" },
  { relativePath: "toolchains/js_rawheap_translator" },
  {
    relativePath: "sdk/default/openharmony/js/build-tools/ace-loader/bin/ark/build/bin/es2abc",
  },
  { relativePath: "sdk/default/openharmony/js/build-tools/ace-loader/bin/jerry" },
  { relativePath: "sdk/default/openharmony/js/build-tools/ace-loader/bin/jerry-snapshot" },
];

/** 签名工具调用的上限。 */
export const DEFAULT_TOOLCHAIN_SIGN_TIMEOUT_MS = 120_000;

/** 自签别名：固定名，不承载任何凭据语义。 */
const SELF_SIGN_KEY_ALIAS = "zcode-ohos-selfsign";

/** 自签算法。 */
const SELF_SIGN_ALGORITHM = "SHA256withECDSA";

/** display-sign 输出里的自签标记与成功标记。 */
const DISPLAY_SIGN_SELF_SIGN_MARKER = "code signature is self-sign";
const DISPLAY_SIGN_SUCCESS_MARKER = "display-sign success";

/** HarmonyBrew 的 selfsign 在真实 home 下的位置。 */
const HARMONYBREW_SELF_SIGN_CELLAR = ".harmonybrew/Cellar/ohos-selfsign";

/** 签名状态的分类：三种可诊断状态 + 未知。 */
export type OhosSignCheckStatus = "ok" | "no-section" | "bad-header" | "already-signed" | "unknown";

/** 一次签名判定的结果。 */
export interface OhosSignCheckResult {
  /** 签名是否有效。 */
  ok: boolean;
  /** 状态分类。 */
  status: OhosSignCheckStatus;
  /** 工具的原始输出或失败原因。 */
  detail: string;
}

/** 签名工具。 */
export interface OhosSelfSignTool {
  /** 工具路径。 */
  path: string;
  /** 工具种类。 */
  kind: "selfsign" | "binary-sign-tool";
}

/**
 * 解析签名工具：优先 HarmonyBrew 的 `selfsign`，回退真实 CLT 的原生 `binary-sign-tool`。
 * 两者都没有时返回 undefined，由调用方明确报错。
 */
export function resolveOhosSelfSignTool(options: {
  /** 真实 home：selfsign 的解析位置。 */
  realHome?: string;
  /** 真实 CLT 根：binary-sign-tool 的解析位置。 */
  realCltRoot?: string;
  exists?: (path: string) => boolean;
  readDir?: (path: string) => string[];
}): OhosSelfSignTool | undefined {
  const exists = options.exists ?? existsSync;
  const readDir =
    options.readDir ??
    ((path: string): string[] => {
      try {
        return readdirSync(path);
      } catch {
        return [];
      }
    });
  const realHome = options.realHome?.trim();
  if (realHome) {
    const cellar = join(realHome, ...HARMONYBREW_SELF_SIGN_CELLAR.split("/"));
    for (const version of readDir(cellar)) {
      const candidate = join(cellar, version, "bin", "selfsign");
      if (exists(candidate)) return { path: candidate, kind: "selfsign" };
    }
  }
  const realCltRoot = options.realCltRoot?.trim();
  if (realCltRoot) {
    const candidate = join(realCltRoot, "toolchains", "lib", "binary-sign-tool");
    if (exists(candidate)) return { path: candidate, kind: "binary-sign-tool" };
  }
  return undefined;
}

/** 跑一次签名工具的结果。 */
export interface OhosSignToolRunResult {
  /** 退出码；工具起不来时是 -1。 */
  status: number;
  /** 工具的输出（stdout 与 stderr 合流）。 */
  output: string;
}

/** 签名工具的调用入口（可注入，便于用例）。 */
export type OhosSignToolRun = (args: readonly string[]) => Promise<OhosSignToolRunResult>;

/** 签名器：原地签 + 只读复核。 */
export interface OhosToolchainSigner {
  /** 工具描述（进日志与错误文案）。 */
  tool: string;
  /** 工具种类。 */
  kind: "selfsign" | "binary-sign-tool";
  /** 只读复核：判据只读，不改内容也不改元数据。 */
  check(path: string): Promise<OhosSignCheckResult>;
  /** 原地签：把 path 变成带有效 `.codesign` 段的 ELF。 */
  sign(path: string): Promise<OhosSignCheckResult>;
}

async function runSignTool(
  toolPath: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<OhosSignToolRunResult> {
  return await new Promise<OhosSignToolRunResult>((resolve) => {
    let settled = false;
    let output = "";
    let child: ChildProcess | undefined;
    let timer: NodeJS.Timeout | undefined;
    const finish = (status: number): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        child?.kill("SIGKILL");
      } catch {
        // 已退出
      }
      resolve({ status, output: output.trim() });
    };
    timer = setTimeout(() => finish(-1), timeoutMs);
    timer.unref?.();
    try {
      child = spawn(toolPath, [...args], { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      finish(-1);
      return;
    }
    child.stdout?.on("data", (chunk: Buffer | string) => {
      output += String(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      output += String(chunk);
    });
    child.once("error", () => finish(-1));
    child.once("close", (code) => finish(code ?? -1));
  });
}

/** selfsign 的输出分类：区分段缺失、段头无效、段已存在。 */
export function classifyOhosSelfSignStatus(output: string): OhosSignCheckStatus {
  const text = output.toLowerCase();
  if (text.includes("bad elfsigninfo header")) return "bad-header";
  if (text.includes("already has a .codesign section")) return "already-signed";
  if (text.includes("no .codesign section")) return "no-section";
  return "unknown";
}

/**
 * `selfsign` 签名器：`--check` 作只读判据，签名前先 `--strip` 去旧段再原地追加。
 *
 * `--strip` 对没有 `.codesign` 段的文件是幂等的（rc=0），所以「先 strip 再签」对已签与未签的
 * 文件都成立。
 */
export function createOhosSelfSignSigner(
  toolPath: string,
  options: { run?: OhosSignToolRun; timeoutMs?: number } = {},
): OhosToolchainSigner {
  const run =
    options.run ??
    ((args: readonly string[]) =>
      runSignTool(toolPath, args, options.timeoutMs ?? DEFAULT_TOOLCHAIN_SIGN_TIMEOUT_MS));
  return {
    tool: toolPath,
    kind: "selfsign",
    async check(path: string): Promise<OhosSignCheckResult> {
      const result = await run(["--check", path]);
      if (result.status === 0) {
        return { ok: true, status: "ok", detail: result.output || "check ok" };
      }
      return {
        ok: false,
        status: classifyOhosSelfSignStatus(result.output),
        detail: result.output || `check 失败（exit ${result.status}）`,
      };
    },
    async sign(path: string): Promise<OhosSignCheckResult> {
      const strip = await run(["--strip", path]);
      if (strip.status !== 0) {
        return {
          ok: false,
          status: classifyOhosSelfSignStatus(strip.output),
          detail: `strip 失败（exit ${strip.status}）：${strip.output}`,
        };
      }
      const sign = await run([path]);
      if (sign.status !== 0) {
        return {
          ok: false,
          status: classifyOhosSelfSignStatus(sign.output),
          detail: `sign 失败（exit ${sign.status}）：${sign.output}`,
        };
      }
      return { ok: true, status: "ok", detail: sign.output };
    },
  };
}

/**
 * 原生 `binary-sign-tool` 签名器（回退路径）：签到临时文件，校验通过后替换回原路径。
 *
 * 参数按 jar 版形状（`sign` / `display-sign`）；原生 ELF 的参数契约与 jar 版一致这一点未验证，
 * 契约不符时按调用失败如实报错，不猜别的参数序。
 */
export function createOhosBinarySignToolSigner(
  toolPath: string,
  options: { run?: OhosSignToolRun; timeoutMs?: number } = {},
): OhosToolchainSigner {
  const run =
    options.run ??
    ((args: readonly string[]) =>
      runSignTool(toolPath, args, options.timeoutMs ?? DEFAULT_TOOLCHAIN_SIGN_TIMEOUT_MS));
  const verify = (output: string): boolean =>
    output.includes(DISPLAY_SIGN_SELF_SIGN_MARKER) && output.includes(DISPLAY_SIGN_SUCCESS_MARKER);
  return {
    tool: toolPath,
    kind: "binary-sign-tool",
    async check(path: string): Promise<OhosSignCheckResult> {
      const result = await run(["display-sign", "-inFile", path]);
      if (result.status === 0 && verify(result.output)) {
        return { ok: true, status: "ok", detail: result.output };
      }
      return {
        ok: false,
        status: classifyOhosSelfSignStatus(result.output),
        detail: result.output || `display-sign 失败（exit ${result.status}）`,
      };
    },
    async sign(path: string): Promise<OhosSignCheckResult> {
      const signedPath = `${path}.signed`;
      const sign = await run([
        "sign",
        "-mode",
        "localSign",
        "-selfSign",
        "1",
        "-keyAlias",
        SELF_SIGN_KEY_ALIAS,
        "-inFile",
        path,
        "-signAlg",
        SELF_SIGN_ALGORITHM,
        "-outFile",
        signedPath,
      ]);
      if (sign.status !== 0) {
        rmSync(signedPath, { force: true });
        return {
          ok: false,
          status: classifyOhosSelfSignStatus(sign.output),
          detail: `sign 失败（exit ${sign.status}）：${sign.output}`,
        };
      }
      const check = await run(["display-sign", "-inFile", signedPath]);
      if (check.status !== 0 || !verify(check.output)) {
        rmSync(signedPath, { force: true });
        return {
          ok: false,
          status: classifyOhosSelfSignStatus(check.output),
          detail: `display-sign 失败（exit ${check.status}）：${check.output}`,
        };
      }
      try {
        renameSync(signedPath, path);
      } catch (error) {
        rmSync(signedPath, { force: true });
        return {
          ok: false,
          status: "unknown",
          detail: `签名结果落位失败：${describeOhosError(error)}`,
        };
      }
      return { ok: true, status: "ok", detail: check.output };
    },
  };
}

/** 状态文件：逐候选记真实文件的 size + mtime 与条目状态。 */
interface OhosToolchainSignStateFile {
  version: 1;
  entries: Record<string, OhosToolchainSignStateEntry>;
}

interface OhosToolchainSignStateEntry {
  /** 真实文件大小（字节）：签名后的字节数。 */
  size: number;
  /** 真实文件 mtime（毫秒）：签名后的时间戳。 */
  mtimeMs: number;
  /** 条目状态：signed = 原地自签完成且复核通过。 */
  state: "signed";
}

/** 一次自签流程的输入。 */
export interface OhosToolchainSignEnsureOptions {
  /** 真实 CLT 根：候选的相对路径基准。 */
  realCltRoot: string;
  /** 真实 home：selfsign 的解析位置。 */
  realHome?: string;
  /** 候选集。 */
  candidates?: readonly OhosToolchainSignCandidate[];
  /** 签名工具调用（可注入，便于用例）。 */
  runSignTool?: OhosSignToolRun;
  /** 签名器解析（可注入，便于用例）；给出时优先于默认解析。 */
  resolveSigner?: () => OhosToolchainSigner | undefined;
  /** 状态文件路径（幂等与新鲜度）。 */
  statePath?: string;
  /** 日志。 */
  log?: (message: string) => void;
}

/** 一次自签流程的结果。 */
export interface OhosToolchainSignEnsureResult {
  /** 原地签完并复核通过的文件。 */
  signed: string[];
  /** 只读判据已通过、未改动的文件。 */
  verified: string[];
  /** 命中状态文件、未做判据的文件。 */
  cached: string[];
  /** 失败项与可诊断的原因。 */
  failures: { path: string; reason: string }[];
}

/** 待处理条目。 */
interface OhosPendingItem {
  candidate: OhosToolchainSignCandidate;
  /** 真实文件路径。 */
  realPath: string;
  /** 真实文件当前的 size + mtime。 */
  fingerprint: { size: number; mtimeMs: number };
  /** 只读判据的结果（判据不通过时给出）。 */
  check?: OhosSignCheckResult;
}

/** 进程内互斥：冷启动多个 NodeService 不会并发进入同一批文件的签名。 */
let inFlight: Promise<OhosToolchainSignEnsureResult> | undefined;

/**
 * 按需原地签真实 CLT 里的工具链 ELF。
 *
 * 进程内互斥由单例 Promise 把守：并发调用共享同一次执行，签名工具只被调起一次。
 * 失败一律 fail-open：结果里给出可诊断的原因，不抛异常、不阻断调用方。
 */
export function ensureOhosSignedToolchains(
  options: OhosToolchainSignEnsureOptions,
): Promise<OhosToolchainSignEnsureResult> {
  if (inFlight) return inFlight;
  const running: Promise<OhosToolchainSignEnsureResult> = runOhosToolchainSigning(options).finally(
    () => {
      if (inFlight === running) inFlight = undefined;
    },
  );
  inFlight = running;
  return running;
}

async function runOhosToolchainSigning(
  options: OhosToolchainSignEnsureOptions,
): Promise<OhosToolchainSignEnsureResult> {
  const candidates = options.candidates ?? OHOS_TOOLCHAIN_SIGN_CANDIDATES;
  const log = options.log ?? ((message: string) => logger.info(undefined, message));
  const result: OhosToolchainSignEnsureResult = {
    signed: [],
    verified: [],
    cached: [],
    failures: [],
  };
  const state = readState(options.statePath);

  const signer = lazySigner(options);
  const pending: OhosPendingItem[] = [];
  for (const candidate of candidates) {
    const segments = candidate.relativePath.split("/").filter(Boolean);
    if (segments.length === 0) continue;
    const realPath = join(options.realCltRoot, ...segments);
    const fingerprint = fingerprintOf(realPath);
    // 真实 CLT 里没有这个条目：不是失败项（不同 CLT 的工具链组成不同）。
    if (!fingerprint) continue;
    const cached = state.entries[candidate.relativePath];
    // 状态命中且真实文件未变：跳过，连只读判据都不跑。
    if (cached && cached.size === fingerprint.size && cached.mtimeMs === fingerprint.mtimeMs) {
      result.cached.push(realPath);
      continue;
    }
    pending.push({ candidate, realPath, fingerprint });
  }

  const tool = signer();
  if (!tool) {
    result.failures.push({
      path: options.realCltRoot,
      reason: "签名工具不可用（selfsign 与真实 CLT 的 binary-sign-tool 都不可 exec）：未写任何文件",
    });
    return result;
  }

  // 只读判据：check ok 的条目什么都不做。
  const needsSigning: OhosPendingItem[] = [];
  for (const item of pending) {
    const check = await tool.check(item.realPath);
    if (check.ok) {
      result.verified.push(item.realPath);
      continue;
    }
    item.check = check;
    needsSigning.push(item);
  }

  // 签名：临时文件 → 校验 → mv 覆盖 → 复核。
  const stateEntries: Record<string, OhosToolchainSignStateEntry> = {};
  for (const item of orderBySignerFirst(needsSigning, tool)) {
    const outcome = await signRealFile(item, tool);
    if (!outcome.ok) {
      result.failures.push({ path: item.realPath, reason: outcome.reason ?? "自签失败" });
      continue;
    }
    // 状态记的是签名之后的 size + mtime：真实文件被原地改写，源指纹已变。
    const signedFingerprint = fingerprintOf(item.realPath);
    result.signed.push(item.realPath);
    if (signedFingerprint) {
      stateEntries[item.candidate.relativePath] = {
        size: signedFingerprint.size,
        mtimeMs: signedFingerprint.mtimeMs,
        state: "signed",
      };
    }
    log(`工具链 ELF 已原地自签：${item.realPath}（签名工具 ${tool.tool}）`);
  }

  writeStateMerged(options.statePath, stateEntries);
  return result;
}

/**
 * 原地签一个真实文件：同目录临时文件上签名 → 校验 → `mv` 原子替换 → 复核。
 *
 * 任一步失败都删临时文件并报错；真实文件在 `mv` 之前保持原样。
 */
async function signRealFile(
  item: OhosPendingItem,
  tool: OhosToolchainSigner,
): Promise<{ ok: boolean; reason?: string }> {
  const tempPath = join(
    dirname(item.realPath),
    `.zcode-sign-${basename(item.realPath)}.${process.pid}.${randomBytes(4).toString("hex")}`,
  );
  try {
    copyFileSync(item.realPath, tempPath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    return { ok: false, reason: `复制到临时文件失败：${describeOhosError(error)}` };
  }
  // 判据状态贯穿失败原因：三种状态（段缺失 / 段头无效 / 段已存在）可区分。
  const verdict = describeOhosSignStatus(item.check?.status ?? "unknown");
  const sign = await tool.sign(tempPath);
  if (!sign.ok) {
    rmSync(tempPath, { force: true });
    return {
      ok: false,
      reason:
        `自签失败（判据：${verdict}）：临时文件自签失败：` +
        `${describeOhosSignStatus(sign.status)}（${sign.detail}）`,
    };
  }
  const tempCheck = await tool.check(tempPath);
  if (!tempCheck.ok) {
    rmSync(tempPath, { force: true });
    return {
      ok: false,
      reason:
        `自签失败（判据：${verdict}）：临时文件签名复核失败：` +
        `${describeOhosSignStatus(tempCheck.status)}（${tempCheck.detail}）`,
    };
  }
  try {
    renameSync(tempPath, item.realPath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    return {
      ok: false,
      reason: `自签失败（判据：${verdict}）：替换真实文件失败：${describeOhosError(error)}`,
    };
  }
  const finalCheck = await tool.check(item.realPath);
  if (!finalCheck.ok) {
    return {
      ok: false,
      reason:
        `自签失败（判据：${verdict}）：真实文件签名复核失败：` +
        `${describeOhosSignStatus(finalCheck.status)}（${finalCheck.detail}）`,
    };
  }
  return { ok: true };
}

/**
 * 回退签名工具（`binary-sign-tool`）自身也在候选集里时，它先签：否则它自己还没签名，
 * 用它签别的条目会起不来。
 */
function orderBySignerFirst(
  items: readonly OhosPendingItem[],
  tool: OhosToolchainSigner,
): OhosPendingItem[] {
  if (tool.kind !== "binary-sign-tool") return [...items];
  const index = items.findIndex((item) => item.realPath === tool.tool);
  if (index <= 0) return [...items];
  return [items[index] as OhosPendingItem, ...items.slice(0, index), ...items.slice(index + 1)];
}

function lazySigner(
  options: OhosToolchainSignEnsureOptions,
): () => OhosToolchainSigner | undefined {
  let resolved = false;
  let signer: OhosToolchainSigner | undefined;
  return (): OhosToolchainSigner | undefined => {
    if (resolved) return signer;
    resolved = true;
    signer = options.resolveSigner?.() ?? resolveDefaultSigner(options);
    return signer;
  };
}

function resolveDefaultSigner(
  options: OhosToolchainSignEnsureOptions,
): OhosToolchainSigner | undefined {
  const tool = resolveOhosSelfSignTool({
    ...(options.realHome ? { realHome: options.realHome } : {}),
    realCltRoot: options.realCltRoot,
  });
  if (!tool) return undefined;
  const run = options.runSignTool;
  const signerOptions = run ? { run } : {};
  return tool.kind === "selfsign"
    ? createOhosSelfSignSigner(tool.path, signerOptions)
    : createOhosBinarySignToolSigner(tool.path, signerOptions);
}

function fingerprintOf(path: string): { size: number; mtimeMs: number } | undefined {
  try {
    const stats = statSync(path);
    if (!stats.isFile()) return undefined;
    return { size: stats.size, mtimeMs: Math.round(stats.mtimeMs) };
  } catch {
    return undefined;
  }
}

function readState(path: string | undefined): OhosToolchainSignStateFile {
  const empty: OhosToolchainSignStateFile = { version: 1, entries: {} };
  if (!path) return empty;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object") return empty;
    const entries = (parsed as { entries?: unknown }).entries;
    if (!entries || typeof entries !== "object") return empty;
    return { version: 1, entries: entries as OhosToolchainSignStateFile["entries"] };
  } catch {
    return empty;
  }
}

/**
 * 写状态文件：先重新读取磁盘上的状态再合并本次条目，不整份覆盖。
 *
 * 写临时文件再 rename，避免并发写坏状态文件。
 */
function writeStateMerged(
  path: string | undefined,
  entries: Record<string, OhosToolchainSignStateEntry>,
): void {
  if (!path) return;
  const merged = { ...readState(path).entries, ...entries };
  const payload = `${JSON.stringify({ version: 1, entries: merged }, null, 2)}\n`;
  const tempPath = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tempPath, payload, "utf8");
    renameSync(tempPath, path);
  } catch {
    rmSync(tempPath, { force: true });
    // 状态文件写不了：下次重新判，功能不受影响
  }
}

/** 三种可诊断状态的中文说明。 */
export function describeOhosSignStatus(status: OhosSignCheckStatus): string {
  switch (status) {
    case "ok":
      return "签名有效";
    case "no-section":
      return "缺少 .codesign 段（no .codesign section）";
    case "bad-header":
      return ".codesign 段头无效（bad ElfSignInfo header）";
    case "already-signed":
      return "已带 .codesign 段（already has a .codesign section）";
    default:
      return "签名状态未知";
  }
}

function describeOhosError(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    const message = (error as { message?: unknown }).message;
    if (typeof code === "string" && typeof message === "string") return `${code}: ${message}`;
    if (typeof code === "string") return code;
    if (typeof message === "string") return message;
  }
  return String(error);
}
