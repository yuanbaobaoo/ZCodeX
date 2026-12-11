// 鸿蒙更新检查：三级数据源降级（GitHub API → atom → gh-proxy 代理），规则见 impl-02。
// 解析与排序在 @zcode/shared 的 ohosReleaseVersion.ts；网络收口镜像 forceUpdateGuard.ts。

import {
  mapGithubReleaseToUpdateInfo,
  ohosReleasePageUrl,
  parseOhosReleaseAtomFeed,
  type OhosGithubReleaseInfo,
} from "@zcode/shared";
import type { Session } from "electron";

export const OHOS_GITHUB_LATEST_RELEASE_API_URL =
  "https://api.github.com/repos/yuanbaobaoo/ZCodeX/releases/latest";
export const OHOS_GITHUB_RELEASES_ATOM_URL =
  "https://github.com/yuanbaobaoo/ZCodeX/releases.atom";
// 第三方 GitHub 代理前缀：直连 GitHub 不可达时的兜底，只参与版本查询。
// 拼在原 URL 前即可代理该资源；代理不带任何凭据，返回的 html_url 也不采信。
export const OHOS_GITHUB_PROXY_BASE = "https://gh-proxy.com/";

const OHOS_UPDATE_REQUEST_TIMEOUT_MS = 10_000;
const OHOS_UPDATE_MAX_RESPONSE_BYTES = 1024 * 1024;

export async function fetchLatestOhosRelease(options: {
  apiUrl?: string;
  atomUrl?: string;
  fetchImpl?: () => Promise<unknown>;
}): Promise<OhosGithubReleaseInfo> {
  if (options.fetchImpl) {
    const release = await options.fetchImpl();
    const mapped = mapGithubReleaseToUpdateInfo(release);
    if (!mapped) {
      throw new Error("ohos update check response missing tag_name/html_url");
    }
    return mapped;
  }

  const apiUrl = options.apiUrl ?? OHOS_GITHUB_LATEST_RELEASE_API_URL;
  const atomUrl = options.atomUrl ?? OHOS_GITHUB_RELEASES_ATOM_URL;

  try {
    const release = await requestGithubResource(apiUrl);
    const mapped = mapGithubReleaseToUpdateInfo(release);
    if (!mapped) {
      throw new Error("ohos update check response missing tag_name/html_url");
    }
    return mapped;
  } catch (apiError) {
    // 配额超限（403/429）是共享出口 IP 的常态；其他失败（断网、5xx）也一并降级。
    try {
      const xml = await requestGithubResourceText(atomUrl);
      const mapped = parseOhosReleaseAtomFeed(xml);
      if (mapped) {
        return mapped;
      }
    } catch {
      // atom 也失败：走代理层
    }

    // 第三级：GitHub 代理。代理前缀直接拼在原 URL 前，依次代理 API 与 atom。
    // 代理是第三方中转：返回的 html_url 不采信，跳转地址一律用常量拼的 GitHub release 页。
    try {
      const release = await requestGithubResource(OHOS_GITHUB_PROXY_BASE + apiUrl);
      const mapped = mapGithubReleaseToUpdateInfo(release);
      if (mapped) {
        return { ...mapped, htmlUrl: ohosReleasePageUrl(mapped.title) };
      }
    } catch {
      // 代理 API 失败：继续尝试代理 atom
    }

    try {
      const xml = await requestGithubResourceText(OHOS_GITHUB_PROXY_BASE + atomUrl);
      const mapped = parseOhosReleaseAtomFeed(xml);
      if (mapped) {
        return mapped;
      }
    } catch {
      // 代理 atom 也失败：抛回 API 错误
    }

    throw apiError;
  }
}

// 直连 session：绕开 main 进程被注入的代理环境变量（经代理访问 GitHub 被拒，impl-02）。
let ohosDirectSession: Session | null = null;

async function ensureOhosDirectSession() {
  if (!ohosDirectSession) {
    const { session } = await import("electron");
    ohosDirectSession = session.fromPartition("ohos-update-direct");
  }
  await ohosDirectSession.setProxy({ mode: "direct" });
  return ohosDirectSession;
}

async function requestGithubResource(url: string): Promise<unknown> {
  return JSON.parse(await requestGithubResourceText(url));
}

async function requestGithubResourceText(url: string): Promise<string> {
  const [{ net }, directSession] = await Promise.all([
    import("electron"),
    ensureOhosDirectSession(),
  ]);
  return new Promise<string>((resolve, reject) => {
    let request: ReturnType<typeof net.request>;
    let timer: ReturnType<typeof setTimeout>;
    let data = "";
    let receivedBytes = 0;
    let settled = false;

    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      request?.abort();
      reject(error);
    };

    const finish = (value: string) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    timer = setTimeout(() => {
      fail(new Error("ohos update check request timeout"));
    }, OHOS_UPDATE_REQUEST_TIMEOUT_MS);
    timer.unref?.();

    // net.request 仅支持单参 options 形式，双参会触发 TypeError（impl-02）。
    request = net.request({
      url,
      session: directSession,
      headers: {
        // GitHub API 强制要求 User-Agent；vnd.github+json 固定返回稳定 JSON 结构。
        "User-Agent": "zcode-ohos-updater",
        Accept: "application/vnd.github+json, application/atom+xml, text/html, */*",
      },
    });
    request.on("response", (response) => {
      const statusCode = response.statusCode ?? 0;
      const isOkStatus = statusCode >= 200 && statusCode < 300;
      response.on("data", (chunk) => {
        receivedBytes += Buffer.byteLength(chunk);
        if (receivedBytes > OHOS_UPDATE_MAX_RESPONSE_BYTES) {
          fail(new Error("ohos update check response too large"));
          return;
        }
        // 非 2xx 时保留少量响应体做诊断：区分 GitHub 本体（JSON message）与中间层应答。
        if (!isOkStatus && data.length > 2048) {
          return;
        }
        data += chunk.toString();
      });
      response.on("end", () => {
        if (!isOkStatus) {
          fail(
            new Error(
              `ohos update check request failed with status ${statusCode}: ${data.slice(0, 200)}`,
            ),
          );
          return;
        }
        finish(data);
      });
      response.on("error", (error) => {
        fail(error instanceof Error ? error : new Error(String(error)));
      });
    });
    request.on("error", (error) => {
      fail(error instanceof Error ? error : new Error(String(error)));
    });
    request.end();
  });
}
