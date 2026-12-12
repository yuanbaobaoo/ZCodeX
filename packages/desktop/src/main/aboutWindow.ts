interface CustomAboutDialogHtmlInput {
  applicationName: string;
  appVersion: string;
  /** 仓库链接行前缀（如 "Github: "）；链接本身由 githubUrl 渲染为可点击 <a>。 */
  githubLabel: string;
  /** 仓库地址；点击后由主进程交给系统默认浏览器。 */
  githubUrl: string;
  optimizationLine: string;
  versionLabel: string;
  okButtonLabel: string;
}

/**
 * About 卡片设计宽度；BrowserWindow 创建窗口时使用同一数值。
 *
 * 宽度由「仓库地址必须单行展示」反推：13px 下 `https://github.com/yuanbaobaoo/ZCodeX`
 * 更短于旧地址，留余量按旧地址量得 SF Pro 约 273px、HarmonyOS Sans 约 260px。
 * 内容区 = 宽度 - 卡片左右 padding(15 + 15)，
 * 剩下的余量用于吸收不同系统字体的字宽差异；之前 256px（内容区 222px）会让地址在连字符处折行。
 */
export const ABOUT_DIALOG_WIDTH = 320;
const ABOUT_DIALOG_CONTENT_WIDTH = ABOUT_DIALOG_WIDTH - 30;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function createCustomAboutDialogHtml(input: CustomAboutDialogHtmlInput): string {
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'"
    />
    <title>${escapeHtml(input.applicationName)}</title>
    <style>
      :root {
        color-scheme: light dark;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
        --startup-page-bg: #f4f4f5;
        --about-primary: #0a0a0a;
        --about-primary-foreground: #fafafa;
        --about-primary-active: color-mix(in oklab, var(--about-primary) 80%, transparent);
      }

      * {
        box-sizing: border-box;
      }

      html,
      body {
        width: 100%;
        height: 100%;
        margin: 0;
        overflow: hidden;
        background: var(--startup-page-bg);
      }

      body {
        display: grid;
        place-items: center;
        padding: 0;
        user-select: none;
      }

      .about-window {
        width: 100%;
        max-width: ${ABOUT_DIALOG_WIDTH}px;
        height: 280px;
        display: grid;
        place-items: stretch;
        padding: 0;
        background: transparent;
      }

      .about-card {
        width: 100%;
        height: 100%;
        padding: 22px 15px 14px;
        display: flex;
        flex-direction: column;
        border: 0;
        border-radius: 0;
        background: transparent;
        color: #1d1d1f;
        box-shadow: none;
        -webkit-app-region: drag;
      }

      .content {
        width: 100%;
        max-width: ${ABOUT_DIALOG_CONTENT_WIDTH}px;
        margin: 0 auto;
        flex: 1;
        min-height: 0;
      }

      .app-icon {
        width: 52px;
        height: 52px;
        display: flex;
        align-items: center;
        justify-content: center;
      }

      .app-logo {
        width: 52px;
        height: 52px;
        display: block;
        filter: drop-shadow(0 10px 13px rgb(0 0 0 / 0.2)) drop-shadow(0 4px 5px rgb(0 0 0 / 0.2));
      }

      .title {
        margin: 20px 0 0;
        font-size: 13.5px;
        line-height: 1.18;
        font-weight: 700;
        letter-spacing: 0;
      }

      .meta {
        margin-top: 28px;
        display: flex;
        flex-direction: column;
        gap: 17px;
        font-size: 13px;
        line-height: 1.2;
        font-weight: 400;
        letter-spacing: 0;
        color: #303033;
      }

      /* 仓库行固定为两行：前缀一行、地址一行，地址因此总能拿到整行宽度。 */
      .github {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
      }

      .github-link {
        color: #0b7fff;
        text-decoration: underline;
        text-underline-offset: 2px;
        /* 地址只在连字符处有折行机会，折行后行尾会超出内容区；这里强制单行。 */
        white-space: nowrap;
        cursor: pointer;
        /* About 卡片整体是 drag 区，链接必须显式 no-drag 才能收到点击。 */
        -webkit-app-region: no-drag;
      }

      .github-link:hover {
        text-decoration-thickness: 2px;
      }

      .github-link:focus-visible {
        outline: 2px solid currentColor;
        outline-offset: 2px;
        border-radius: 2px;
      }


      .ok-button {
        width: 100%;
        height: 36px;
        border: 0;
        border-radius: 18px;
        background: var(--about-primary);
        color: var(--about-primary-foreground);
        font: inherit;
        font-size: 13px;
        font-weight: 500;
        letter-spacing: 0;
        outline: none;
        cursor: default;
        -webkit-app-region: no-drag;
      }

      .ok-button:active {
        background: var(--about-primary-active);
      }

      @media (prefers-color-scheme: dark) {
        :root {
          --startup-page-bg: #171717;
          --about-primary: #fafafa;
          --about-primary-foreground: #0a0a0a;
          --about-primary-active: color-mix(in oklab, var(--about-primary) 80%, transparent);
        }

        .about-card {
          color: #e8e8e8;
        }

        .meta {
          color: #e2e2e2;
        }

        .github-link {
          color: #4099ff;
        }
      }
    </style>
  </head>
  <body>
    <main class="about-window" aria-label="${escapeHtml(input.applicationName)} About Window">
      <section class="about-card" role="dialog" aria-modal="true" aria-labelledby="about-title">
        <div class="content">
          <div class="app-icon" aria-hidden="true">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="1024"
              height="1024"
              fill="none"
              viewBox="0 0 1024 1024"
              class="app-logo"
              focusable="false"
            >
              <defs>
                <linearGradient
                  id="zcodex-about-bg"
                  gradientUnits="userSpaceOnUse"
                  x1="0"
                  y1="0"
                  x2="0"
                  y2="1024"
                >
                  <stop offset="0" stop-color="#161819" />
                  <stop offset="1" stop-color="#020202" />
                </linearGradient>
                <linearGradient
                  id="zcodex-about-z"
                  gradientUnits="userSpaceOnUse"
                  x1="723"
                  y1="212"
                  x2="300.5"
                  y2="811"
                >
                  <stop offset="0" stop-color="#FFF07A" />
                  <stop offset="1" stop-color="#F59E0B" />
                </linearGradient>
                <linearGradient
                  id="zcodex-about-x"
                  gradientUnits="userSpaceOnUse"
                  x1="300"
                  y1="212"
                  x2="723"
                  y2="811"
                >
                  <stop offset="0" stop-color="#F59E0B" />
                  <stop offset="0.27" stop-color="#F59E0B" />
                  <stop offset="0.73" stop-color="#FFF07A" />
                  <stop offset="1" stop-color="#FFF07A" />
                </linearGradient>
              </defs>
              <rect width="1024" height="1024" rx="144" fill="url(#zcodex-about-bg)" />
              <path
                d=" M308.18 300.00 L416.18 300.00 L714.82 723.00 L606.82 723.00 Z"
                fill="url(#zcodex-about-x)"
              />
              <path
                d=" M529.00 212.00 L917.00 212.00 L494.11 811.00 L106.11 811.00 Z"
                fill="url(#zcodex-about-bg)"
              />
              <path
                d=" M177.00 212.00 L529.00 212.00 L473.45 290.69 A22 22 0 0 1 455.47 300.00 L177.00 300.00 Z"
                fill="#FFFFFF"
              />
              <path
                d=" M549.66 732.31 A22 22 0 0 1 567.63 723.00 L846.00 723.00 L846.00 811.00 L494.11 811.00 Z"
                fill="#FFFFFF"
              />
              <path
                d=" M583.00 212.00 L863.00 212.00 L440.11 811.00 L160.11 811.00 Z"
                fill="url(#zcodex-about-z)"
              />
            </svg>
          </div>
          <h1 id="about-title" class="title">
            ${escapeHtml(input.applicationName)}<br />
            ${escapeHtml(input.versionLabel)} ${escapeHtml(input.appVersion)}
          </h1>
          <div class="meta">
            ${input.optimizationLine ? `<div>${escapeHtml(input.optimizationLine)}</div>` : ""}
            <div class="github">
              <span class="github-label">${escapeHtml(input.githubLabel)}</span>
              <a
                class="github-link"
                href="${escapeHtml(input.githubUrl)}"
                >${escapeHtml(input.githubUrl)}</a
              >
            </div>
          </div>
        </div>
        <div class="spacer"></div>
        <button class="ok-button" type="button" autofocus>${escapeHtml(input.okButtonLabel)}</button>
      </section>
    </main>
    <script>
      const closeWindow = () => window.close();
      document.querySelector(".ok-button")?.addEventListener("click", closeWindow);
      window.addEventListener("keydown", (event) => {
        if (event.key === "Escape" || event.key === "Enter") {
          closeWindow();
        }
      });
    </script>
  </body>
</html>`;
}
