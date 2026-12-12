# plan-02 上游 v4.2.0 合并

> 状态：已实施（代码级验证：类型检查与架构检查无错误，工程测试仅余 2 个凭据库用例的环境性失败，生产构建通过，生产产物经鸿蒙打包链的 `node:sqlite` 改写在副本上实证；真机验证与提交由维护者进行；剩余待办与待验证项见 [plan-01](./plan-01-待实施与路线图.md)）

把上游 v4.0.0 → v4.2.0 以一笔全新提交合入本仓，再单独做鸿蒙适配与文档。上游镜像只读，不在本仓留任何上游 git 引用（[AGENTS §4](../../../../ai-context/AGENTS.md)）。

约定：本文写**方案与待确认项**；平台适配的边界与禁止恢复清单见 [impl-11](../impl/impl-11-平台适配治理与不变量.md)，能力可用性对照见 [summary-01](../summary/summary-01-上游能力与鸿蒙新增.md)，上游功能清单见 [plan-01](./plan-01-待实施与路线图.md)。

## 1 目标与范围

| 项           | 内容                                                                                                                                                                               |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 上游区间     | v4.0.0（`a4b44451`）→ v4.2.0（`82a618d4`），1315 文件，+137744 / −14719                                                                                                            |
| 落地形态     | 一笔全新提交进本仓，内容是「上游 v4.2.0 业务核心 + 本仓鸿蒙适配」；不 fetch / merge / rebase 上游，不配 upstream remote，不打 `upstream-*` tag                                     |
| 本仓跟随范围 | 上游业务核心整体跟随；平台差异只落在四类位置：`shared/src/platform.ts` 能力合同、每端 factory、平台前缀文件、构建配置（[coding-rules §1](../../../../ai-context/coding-rules.md)） |
| 允许的差异   | main / host 入口允许运行时差异（进程模型、shell、文件桥、sqlite 加载、凭据后端），但差异必须落在平台前缀文件或入口文件里                                                           |
| 不做的事     | 不把平台分支写进上游业务文件；不在本仓保留上游的 commit / author / branch / tag；不借合并之机做与上游无关的重构                                                                    |

## 2 合并预演结论

预演方式：在一次性临时仓库里，把上游 v4.2.0 的树与本仓当前树放在同一条历史上试合并，用完即弃，本仓工作区未落地任何改动。

| 指标                                | 数值                                                                                                                          |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 上游变更文件                        | 1315                                                                                                                          |
| 文本冲突文件                        | 20                                                                                                                            |
| 文本冲突块                          | 22（18 个文件各 1 块；`packages/services/src/setting/settingService.ts` 与 `packages/ui/src/UpdateStatusDialog.tsx` 各 2 块） |
| delete/modify 冲突                  | 1（`README.en.md`）                                                                                                           |
| 冲突文件合计                        | 21                                                                                                                            |
| 自动合并成功                        | 1294                                                                                                                          |
| OHOS 适配面 A（相对 v4.0.0 的差异） | 594（新增 416 / 修改 177 / 删除 1）                                                                                           |
| 上游变更面 B                        | 1315                                                                                                                          |
| A ∩ B（双改文件）                   | 62（21 个冲突 + 41 个自动合并但需核对）                                                                                       |
| OHOS 独有新增文件                   | 416 / 416 保留                                                                                                                |
| 594 个适配面文件内的 OHOS 标记行    | 0 丢失                                                                                                                        |
| 合并后悬空 import                   | 0                                                                                                                             |

其他预演事实：

- 上游删除 20 个文件，本仓侧与 v4.0.0 字节相同 → 全部跟随删除；需要迁入 `scripts/engineering-test-files.json` 的清单为空（这批是已退役的 App 业务单测，CLI 走独立 vitest 工程）。
- 唯一 rename：`packages/shared/src/feedbackPrivacy.ts` → `packages/shared/src/feedback-privacy/feedbackPrivacy.ts`（R084）。本仓未改过该文件，`packages/shared/src/index.ts` 的导出随上游结构自动同步。
- 21 个冲突的 base 区重叠行全部 ≤ 1（9 个为 1 行、12 个为 0 行）：冲突多来自相邻改动落在同一 hunk，不是同一行被双方改写。
- 类型检查、架构检查、工程测试的结论以合并后工作区的门禁结果为准；真机验证项见 [plan-01](./plan-01-待实施与路线图.md)。

## 3 冲突处置清单

### P0 平台硬约束

| 文件                                               | 冲突性质                                                                                                                                                                                   | 处置                                                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `packages/services/src/project-storage/startup.ts` | import 区相邻行；上游用 `createRequire(import.meta.url)("node:sqlite")`（v4.0.0 即此写法，v4.2.0 在相邻 import 区新增 `pathToFileURL` / `createServiceLogger` / `startup-integrity` 导入） | **必须保留 `loadNodeSqlite()`**（本仓 `packages/services/src/project-storage/startup.ts:2,5-6`） |

理由链（每一环都指向代码或已验证事实）：

- OHOS Electron 内嵌 Node 20.18 没有 `node:sqlite`（Node 22.5+ 才有），见 `packages/shared/src/nodeSqliteCompat.ts:8-9`。
- OHOS 用自研 NAPI 绑定 `zcode_sqlite.node`（候选布局 `packages/shared/src/nodeSqliteCompat.ts:25-33`）+ 发行包 adapter 兜底。
- `loadNodeSqlite()` 还承担各进程入口的 JIT 解锁（`prctl(jit)`），见 [impl-03 §14](../impl/impl-03-运行时与终端.md) 与 `packages/shared/src/nodeSqliteCompat.ts` 的解绑说明。
- 兼容层负责 BigInt（> 2^53）、写语句参数内联、`setReadBigInts` 按语句生效等语义，见 [summary-01 数据库行](../summary/summary-01-上游能力与鸿蒙新增.md) 与 [impl-04](../impl/impl-04-权限文件与凭据.md)。

取上游写法会在 OHOS 抛 MODULE_NOT_FOUND → 任务库（task index / automation / off-peak）打不开 → 应用启动失败或数据不可用。回归测试：`packages/shared/test/nodeSqliteCompat.test.ts`。

### P1 平台行为分歧，需人工判断

| 文件                                                                                                 | 冲突性质                       | 处置                                                                                                                           |
| ---------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `packages/services/src/setting/settingService.ts`（2 块）                                            | 数据根解析路径分歧             | 保留本仓数据根解析；上游新增的 `bootstrapSettingsFile()` 与 `verifyConfiguredDataDirectoryMigrationOnStartup()` 接本仓路径解析 |
| `packages/ui/src/v4/composer/useComposerAttachments.ts`                                              | 同一 effect 两侧各有入口       | 本仓 `addExternalFilesAsAttachments`（投送）与上游 `onOpenAttachmentPaths` effect 并存                                         |
| `packages/ui/src/UpdateStatusDialog.tsx`（2 块）+ `packages/ui/src/UpdateStatusDialogController.tsx` | prop 集合分歧                  | `externalDownload`（本仓外部下载形态）与 `installVerificationKind` 两个 prop 都保留、都传                                      |
| `packages/ui/src/settings/BrowserSettingsSection.tsx`                                                | 导入入口门控与默认浏览器结构   | 保留本仓隐藏导入入口的 `platform.isOhos` 门控，取上游 `DefaultBrowserSettings` 结构                                            |
| `packages/desktop/src/main/index.ts`                                                                 | `will-quit` 两侧各挂一个监听器 | 两个监听器并存：本仓的 `closeAllTaskNotifications()`（不可丢）与上游的 `chromeExtensionBrowserBridge.close()`                  |

### P2 版本与策略一致性

| 文件组                                            | 冲突性质                             | 处置                                                                                                                                |
| ------------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| node-repl-host 版本组（4 文件）                   | 本仓 `0.7.4` vs 上游 `0.7.2`         | 取上游全部新代码（含 `BARE_REFERENCE_REMINDER`）→ 版本升 `0.7.5` → 4 处同步（该文件自身规则：js 结果行为变了就升版）                |
| `packages/desktop/src/main/autoUpdater.ts`        | 1 个 import 冲突                     | import 取上游写法（`readWindowsAuthenticodeSignature`）；本仓 OHOS 更新链路与 `isOhosRuntime()` 短路保留                            |
| `packages/desktop/src/main/desktopHostProcess.ts` | 凭据后端与后端描述符                 | 取上游 `createSystemCredentialCipher` + `BrowserBackendDescriptor`，保留本仓 `executeCredentialCipherRequest`（凭据走 Asset Store） |
| `packages/services/src/paths.ts`                  | `node:fs` 与 `node:fs/promises` 取舍 | import 集合随上游（`lstatSync` 为 v4.0.0 既有导入）                                                                                 |

`autoUpdater.ts` 的本仓侧约 230 行独立更新链路（`fetchLatestOhosRelease` / `ohosUpdateChecker` / `openOhosDownloadPage` / `isOhosRuntime()` 短路 electron-updater）必须逐行复核，含 2 处 `verify` 调用点的语义。

### P3 文档与账本

| 文件                                                         | 冲突性质           | 处置                                                                                                   |
| ------------------------------------------------------------ | ------------------ | ------------------------------------------------------------------------------------------------------ |
| `README.md`                                                  | 上游改写「更新」表 | 整张「更新」表保留（AGENTS §7 例外，账本不得删改），在上方追加 v4.2.0 一行；不采用上游 bullet 列表结构 |
| `README.en.md`                                               | delete/modify      | 维持删除（`git rm`）                                                                                   |
| `apps/zcode-cli/docs/design/v2/tool/00-tool-change-chain.md` | 两侧各加章节       | 本仓 21 行技能记录（`ohos-guide` / `ohos-dev` 触发收窄）与上游 52 行 memory 权限豁免记录并存           |

### P4 纯追加

| 文件                                                      | 处置                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `architecture-policy.yaml`                                | exceptions 三条并存（本仓 `ohos-credential-storage` + `ohos-dev-data-root` + 上游 `official-glm54-model-id-catalog-edit`）；上游新增 5 个模块（`feedback-privacy`、`chrome-extension-bridge`、`attachment-preview`、`new-tab-launcher`、`git-review-ui`）与约 12 条新 exception 全部保留；本仓现有 14 条 `ohos-*` exception 一条不能丢 |
| `packages/ui/src/i18n/locales/{en-US,zh-CN}.ts`           | 各加一组 key；本仓 `chat.attachments.externalFilesNoComposer` 保留                                                                                                                                                                                                                                                                     |
| `{ja-JP,ko-KR,ru-RU}.ts`                                  | 自动合并；本仓各 3 行全留                                                                                                                                                                                                                                                                                                              |
| `apps/zcode-cli/packages/bootstrap/src/app/create-app.ts` | 保留本仓 `existsSync` 导入 + 取上游 path 别名（`posix` / `win32`）                                                                                                                                                                                                                                                                     |

### 自动合并成功但需核对的重点文件

| 文件                                                               | 核对点                                                                                                                     |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| 根 `package.json`                                                  | `version→4.2.0`、`ohos {"patch":9}`、6 个 `ohos:*` 脚本、新增 `test:worktree-lifecycle` 与 `chokidar@4.0.3` patch 全部完好 |
| `pnpm-lock.yaml`                                                   | 与 package.json 的 patch / 依赖声明一致                                                                                    |
| `scripts/engineering-test-files.json`                              | 合并后共 240 条：本仓 239 条登记全留 + 上游新增 1 条 `packages/desktop/test/e2ePdfPageLimitFixture.test.ts`                |
| `scripts/architecture/upstream-snapshot.json`                      | 上游整体替换，必须同步，否则 `architecture:check` 判未受管新文件                                                           |
| `knip.json`                                                        | 与上游新增依赖 / 导出面一致                                                                                                |
| `packages/shared/src/platform.ts`                                  | 8 个新能力位（§5）全部可选（`?`），缺失即 UI 隐藏                                                                          |
| `packages/shared/src/channels.ts`                                  | 新增频道与 IPC 载荷                                                                                                        |
| `packages/desktop/src/preload/index.ts`                            | 能力位暴露面                                                                                                               |
| `packages/desktop/src/main/desktopMainIpcPlatform.ts`              | 数据目录迁移与对话框能力位                                                                                                 |
| `packages/desktop/src/main/browserView/browserGuestManager.ts`     | 截图路径不受影响（[impl-11 不变量 8](../impl/impl-11-平台适配治理与不变量.md)）                                            |
| `packages/ui/src/styles.css`                                       | 无 OHOS 覆盖被上游样式覆盖                                                                                                 |
| `packages/services/src/node.ts`                                    | 进程入口与平台判定                                                                                                         |
| `packages/desktop/src/host/database-startup/tasksStorageWorker.ts` | sqlite 加载路径与 [impl-03 §14](../impl/impl-03-运行时与终端.md) 一致                                                      |

`.github/**` 不受影响（上游 v4.2.0 的 `.github/` tracked 文件数为 0）。

## 4 接缝文件核对清单

自动合并成功也要逐项核对；这几处的平台差异是行为性的，标识符存活检查覆盖不到。

| 文件                                           | 核对内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/desktop/src/main/index.ts`           | 1 个冲突块（`will-quit`）；按 `ohos` 与 `cua` 关键字不区分大小写匹配 88 处。重点核对 11 个上游 hunk：import 区、OHOS 凭据（`createDesktopCredentialCipher`）、窗口遍历、`getApplicationWindowsExcludingCuaIndicator`、`closeToTraySupported: isOhosRuntime()`、`awaitRuntimeEnvReady: waitForOhosLoginShellSnapshot`、`ensureOhosHomeGrant`/`bootstrapOhosShareInbox`/`writeOhosWindowThemeFile`、托盘（`process.platform === "win32"`或`isOhosRuntime()`）、`skipForceUpdateForOhosRuntime`；另注意上游修正了 `windowHostProcessMap` 的 key 语义（`webContents.id` vs `BrowserWindow.id`） |
| `packages/desktop/src/host/index.ts`           | 路径是 `src/host/index.ts`（不存在 `src/main/host/index.ts`）；自动合并；按 `ohos` 与 `cua` 关键字不区分大小写匹配 38 处（仅 `ohos` 28 处）。必须核对开头 `isOhosRuntime()` 顶层守卫 + `bootstrapOhosHostUserShellEnv()`、`installOhosNodeRuntimeCompat()` JIT 引导、`createOhosPtyRelayClient`（`isOhosRuntime() && msg.terminalPtyAttached`）、OHOS appspawn `exit()` 兜底                                                                                                                                                                                                                |
| `packages/ui/src/terminal/TerminalSession.tsx` | 自动合并，但文件内 0 处 OHOS 标识符 —— OHOS 改动是行为性的，标识符存活检查对它无保护，必须人工走查终端 IPC 语义                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `packages/desktop/src/main/autoUpdater.ts`     | 见 P2                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## 5 上游新能力在鸿蒙的处置

### 5.1 chrome-extension-bridge

处置：**保留上游代码入库 + OHOS 入口短路**，不整体剔除。

上游要求（代码事实）：

| 项         | 事实                                                                                                                                                                                                                                                                                |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 扩展形态   | MV3，`minimum_chrome_version: 125`，权限 `debugger` / `tabs` / `tabGroups` / `storage` / `alarms`，`host_permissions: http://127.0.0.1/*`，background service worker（`packages/desktop/resources/chrome-extension/manifest.json`）                                                 |
| 服务端边界 | main 起 `node:http` + `ws`，只监听 `127.0.0.1`，要求 `Host: 127.0.0.1:<port>`，WebSocket 升级要求 `Origin: chrome-extension://<id>` 白名单（manifest `key` 固定扩展 ID），见 `packages/desktop/src/main/browserView/chromeExtension/chromeExtensionBridgeServer.ts:14,31-35,92-133` |
| 扩展目录   | 同步到 `getAppConfigDir()/browser-extension`，用户在浏览器手动加载，见 `packages/desktop/src/main/browserView/chromeExtension/chromeExtensionIpc.ts:22,35-37`                                                                                                                       |
| 打开方式   | macOS 用 `open -a "Google Chrome"`，其它平台只把 `chrome://extensions` / `edge://extensions` 复制到剪贴板，见 `packages/desktop/src/main/browserView/chromeExtension/chromeExtensionIpc.ts:84-105`                                                                                  |
| 浏览器枚举 | 硬编码 `browserUseDefaultBrowserSchema = ["iab","chrome","edge"]`，见 `packages/shared/src/browser-use/backend.ts:11-24`                                                                                                                                                            |

鸿蒙侧四个待验证前提（**不是「不可行」，是待验证**）：

| #   | 前提                                                                                                                                                                                                                                                                                                                                                         |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | 鸿蒙确有 Chromium 内核浏览器（ArkWeb 内核：OpenHarmony 4.1–5.1 为 Chromium M114，6.0/6.1 为 M132），但**该浏览器是否支持 MV3 扩展 + `chrome.debugger` + 加载未打包扩展，目前无证据**（内核版本不等于扩展 API 可用）                                                                                                                                          |
| 2   | 扩展目录跨应用可读性：`getAppConfigDir()` = `{dataBaseDir}/.zcode/v2`（`packages/services/src/paths.ts:52-66`）；OHOS 数据根优先真实 home、不可写先落沙箱（`packages/desktop/src/main/desktopEarlyOhosEnvBootstrap.ts:34-60`），dev 包是 `~/.zcode-dev`（[impl-08](../impl/impl-08-开发包与数据根.md)）。若落沙箱，浏览器应用读不到该目录 → 用户无法加载扩展 |
| 3   | 打开方式：`shell.openPath(目录)` 在 OHOS 恒报成功但无目录处理器（[coding-rules §5](../../../../ai-context/coding-rules.md)）；`openBrowserExtensionsPage` 非 macOS 只复制地址到剪贴板                                                                                                                                                                        |
| 4   | 上游 schema 只认 chrome / edge，支持鸿蒙浏览器要改 `packages/shared/src/browser-use/backend.ts`（上游业务文件）→ 未来合并成本上升；握手还要求 `Origin: chrome-extension://<id>` 与 manifest `key` 派生的扩展 ID 一致                                                                                                                                         |

本次动作：不 `bridge.start()`、不 `syncChromeExtensionDirectory()`、不注册扩展 IPC、4 个能力位（`getChromeExtensionBridgeStatus` / `onChromeExtensionBridgeStatusChanged` / `openChromeExtensionDirectory` / `openBrowserExtensionsPage`）不实现 → 设置页相关行自动隐藏；确认 `packages/desktop/scripts/bundle-ohos.ts` 不把 `resources/chrome-extension` stage 进 HAP；policy 保留 `chrome-extension-bridge` 模块（roots 存在）。

**把「鸿蒙 Chromium 浏览器扩展桥可行性验证」列为真机待验证项**：扩展支持 + `chrome.debugger`、能否加载未打包扩展、扩展目录跨应用可读落点、loopback 互通、扩展 ID 握手。验证可行后再做适配（扩 schema + 目录落点 + 打开方式）。

### 5.2 受管 worktree / worktree 生命周期

处置：**先验证 git 事实，再决定是否适配**。

| 项            | 事实                                                                                                                                                                                                                                                                                    |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 上游实现      | 设备列表对每个源仓库执行 `git worktree list --porcelain -z`（`packages/services/src/git/managed-worktree/gitWorktreeRepo.ts:311`，`worktreeSupport.ts:60-86` 解析 NUL 分隔字段），每个 worktree 再跑 `git status --porcelain` 与 `git log -1 --format=%s`（`docs/git/worktree.md:567`） |
| OHOS git 取值 | 二进制解析只有 `ZCODE_GIT_BINARY` 或 PATH `git`（`packages/services/src/git/config.ts:53-60`），无 OHOS 分支；host 经 `bootstrapOhosHostUserShellEnv()` 拿登录 shell PATH                                                                                                               |
| 依赖背景      | git 依赖不是本次新增：v4.0.0 已有 GitPane / git checkpoint / git diff 等能力在鸿蒙运行                                                                                                                                                                                                  |
| 版本门禁      | 上游有 `gitEnvironmentProvider.ts:23` 的版本解析与 `gitCommandProvider.ts:148-155` 的版本门禁，但 worktree 扫描本身未见版本门禁                                                                                                                                                         |

本次动作：合入代码，**先在真机验证 `git --version` 与 `git worktree list --porcelain -z` 是否可用**。可用 → 零适配；不可用 → 再定降级方案（改解析属改上游文件，或 UI 降级）。

### 5.3 「用 ZCode 打开文件」

处置：**决策项；本次只保证不破坏**。

| 项         | 事实                                                                                                                                                                                                                                                                                                                                    |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 上游入口   | macOS `app.on("open-file")`、Windows/Linux `process.argv` 与 `second-instance`（`packages/desktop/src/main/index.ts` 新增 `handleOpenAttachmentPaths` / `routeOpenAttachmentPaths` / `extractOpenAttachmentPathsFromArgs` / `extractOpenAttachmentPathsFromSingleInstanceData`）                                                        |
| OHOS 入口  | ArkTS Ability Want：`packages/desktop/ohos/entry/src/main/module.json5:144-171` 的 `EntryAbility.skills` 已声明 `ohos.want.action.viewData`（entities `entity.system.home` + `entity.system.browsable`，第一条 `uris: []`；第二条是 `zcode` scheme 的 OAuth 回调）                                                                      |
| 可复用管线 | 本仓已有外部文件进会话管线（投送，[impl-09](../impl/impl-09-投送与语音输入.md)）：ArkTS `ShareReceiveCoordinator.ets` 落沙箱 → main `packages/desktop/src/main/desktopOhosShareInbox.ts` 监听沙箱收件目录、幂等键 batchId、搬运到数据根（rename 跨文件系统 EXDEV 回退 cp+rm）、经 `PlatformChannels.ExternalFilesReceived` 转发聚焦窗口 |

本次动作：能力位 `onOpenAttachmentPaths` 不实现 → UI 隐藏（上游 argv / open-file 路径在 OHOS 恒不触发，不实现不会破坏现有功能）。是否本轮实现由维护者决定；实现需 ArkTS 接 viewData Want + URI 授权 + 复用投送搬运 + 触发 `onOpenAttachmentPaths`。

### 5.4 其余能力

| 能力                                                                                                                                                           | 处置                                                                                                                                                                     | 依据 / 验证点                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 数据目录迁移（坏库恢复）                                                                                                                                       | 鸿蒙上过渡性拒绝（`updateDataBaseDirForWindow` 在发起拷贝前抛错）；迁移链的 SQLite URI 打开在随包绑定上的可用性未验证；完整适配见 [plan-01](./plan-01-待实施与路线图.md) | 与 `ensureOhosHomeGrant` / [impl-08](../impl/impl-08-开发包与数据根.md) 数据根协同；`AbortSignal` 支持度待真机验证                                           |
| 退出确认 `dialog.showMessageBoxSync`                                                                                                                           | **真机必验**                                                                                                                                                             | OHOS main 同步 `child_process` 有 SIGABRT 前科（[coding-rules §4](../../../../ai-context/coding-rules.md)）；若失败改异步 + 平台前缀 helper                  |
| 附件预览 / 新标签页启动器 / Git Review                                                                                                                         | 纯 UI 或纯函数，无需适配                                                                                                                                                 | 附件预览走 `zcode-media` 协议；新标签页「最近访问」在 OHOS 应为空态（Chrome 数据导入恒失败，[summary-01](../summary/summary-01-上游能力与鸿蒙新增.md) B 档） |
| 反馈隐私脱敏 / 会话分享警告分组 / 远程连接图标                                                                                                                 | 纯 UI 或纯函数，无需适配                                                                                                                                                 |                                                                                                                                                              |
| 内置 provider（GLM-5.4 / MiniMax-M4 / tokenhub aggregator / Gemini-4 / `google-interactions` 与 `google-generative-ai` 协议、新依赖 `@ai-sdk/google@3.0.152`） | 纯配置 + 纯 JS，无需适配                                                                                                                                                 | `packages/provider-node/src/zcode-builtin-cache-paths.ts` 是双改文件，要逐行核对                                                                             |
| 5 门新语言（es-ES / pt-BR / id-ID / hi-IN / tr-TR，约 +4.8 万行，`SUPPORTED_LOCALES` 5→10）                                                                    | 建议全量合入（不改上游业务文件，未来合并成本最低）                                                                                                                       | 需评估 HAP 体积与 locale 行数例外（上游已扩 exception）                                                                                                      |
| `chokidar@4.0.3` patch                                                                                                                                         | 必须合入并 `pnpm install` 生效                                                                                                                                           | 修 watcher close 后迟到 stat 报错导致的进程级 unhandled error；沙箱内监听行为待实测                                                                          |
| Linux 窗口变换（`desktopWindowTransform.ts`，`attachLinuxWindowTransformState` 无条件调用）                                                                    | 确认只多两个监听、无副作用                                                                                                                                               | OHOS 非 Linux                                                                                                                                                |
| 更新验签 / 回滚、macOS stapler、Windows 验签                                                                                                                   | 不适用                                                                                                                                                                   | 确认 OHOS 分支不触发新 autoUpdater 路径                                                                                                                      |

8 个新能力位（`packages/shared/src/platform.ts`，全部可选，缺失即 UI 隐藏）逐个表态：`updateDataBaseDir` 过渡性拒绝（发起拷贝前抛错，完整适配见 [plan-01](./plan-01-待实施与路线图.md)）；`resolveBrowserPreviewSource` 随附件预览自然可用；`getSystemLanguageTag` 与 `onOpenAttachmentPaths` 随上游带入，鸿蒙行为待真机确认；扩展桥 4 个（`getChromeExtensionBridgeStatus` / `onChromeExtensionBridgeStatusChanged` / `openChromeExtensionDirectory` / `openBrowserExtensionsPage`）在鸿蒙不暴露（preload 短路，设置页整行隐藏）。

## 6 平台事实与待验证项

| #   | 待验证项                                                     | 怎么验                                                                  |
| --- | ------------------------------------------------------------ | ----------------------------------------------------------------------- |
| 1   | 设备 git 版本与 `git worktree list --porcelain -z`           | 真机终端跑 `git --version`、`git worktree list --porcelain -z`          |
| 2   | 扩展桥四个前提（§5.1）                                       | 真机浏览器加载未打包扩展 + `chrome.debugger` + loopback 握手 + 目录可读 |
| 3   | `dialog.showMessageBoxSync` 是否 SIGABRT                     | 真机触发退出确认，看 main 进程是否被信号终止                            |
| 4   | `dialog.showMessageBox({ signal })` 是否支持                 | 真机触发数据目录迁移的取消按钮                                          |
| 5   | `titleBarOverlay` 传对象（非 Windows）                       | 真机启动，确认无副作用                                                  |
| 6   | 沙箱内 loopback bind                                         | 真机跑扩展桥 server 的 loopback 监听                                    |
| 7   | `app.getPreferredSystemLanguages()`                          | 真机读系统语言列表                                                      |
| 8   | chokidar 沙箱监听                                            | 真机触发文件监听，确认 watcher close 后无进程级 unhandled error         |
| 9   | 118 个新增 `packages/desktop/test/e2e/**` 在 OHOS 的准入处置 | 按 `scripts/engineering-test-files.json` 的登记口径逐个定去留           |

## 7 执行阶段与验收

| 阶段 | 内容                     | 验收命令                                                                                                                                                                                   |
| ---- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0    | 把本方案落成文档（可选） | `npx oxfmt --check specs/ohos-port`                                                                                                                                                        |
| 1    | 上游合并提交             | `pnpm install` → `pnpm typecheck` → `pnpm lint`（0 error，不新增 warning）→ `pnpm fmt:check` → `pnpm test:engineering` → `pnpm test:architecture` → `pnpm architecture:check -- --changed` |
| 2    | 鸿蒙适配提交             | 同阶段 1；改 `.ets` 时另需 hvigor 构建（`pnpm ohos:run -- --build`）—— `.ets` 不在 typecheck 覆盖内                                                                                        |
| 3    | 文档提交                 | `npx oxfmt --check specs/ohos-port` + `pnpm test:architecture`                                                                                                                             |
| 4    | 真机验证                 | 按 [coding-rules §7](../../../../ai-context/coding-rules.md) 证据分级做真机冒烟：启动、终端、agent 会话、`hdc-direct` 设备列表与 shell、截图、电脑控制权限校验                             |
| 5    | 发版                     | 由维护者指示（版本与 `ohos.patch` 见 §9 决策点 3）                                                                                                                                         |

提交纪律：上游合并单独一笔、不与平台功能混提；适配单独一笔；文档单独一笔；author / committer 固定 `yuanbaobao <1021443805@qq.com>`，不加 `Co-authored-by`，不加 upstream remote / 分支 / `upstream-*` tag，提交信息不带上游 commit hash / 作者 / 分支名；**禁止自动提交与推送**。

## 8 审查门禁

| 门禁            | 判定                                                                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OHOS 资产零丢失 | 416 个独有文件、594 个适配面文件内的 OHOS 标记、239 条 engineering 登记（合并后含上游新增共 240 条）、14 条 policy exception、6 个 `ohos:*` 脚本，一项不少                |
| P0 硬约束       | `loadNodeSqlite()` 保留；`status.json` 只由 ArkTS 写；桥路径唯一来源 `ohos/paths.ts`；截图只有 `@ohos.screenshot` 一条路径；main 同步 spawn 门禁只放行两条已登记路径      |
| 接缝文件        | §4 的 4 个文件逐行核对留记录（哪个文件、哪一处、结论）                                                                                                                    |
| 能力位          | 8 个新能力位逐个表态（实现 / 不实现），理由写到 §5                                                                                                                        |
| 不变量          | [impl-11](../impl/impl-11-平台适配治理与不变量.md) 的 15 条不变量与禁止恢复清单逐条过（尤其不得复活 `desktopCapturer`、node-pty、HNP、main 侧截图子通道、第二条控制通道） |
| 提交形态        | 三笔分离，作者与提交信息符合 §7                                                                                                                                           |
| 验证程度        | 如实标注（代码级 / 构建 / 真机），不把未跑的说成跑了                                                                                                                      |

## 9 决策点

| #   | 决策项                  | 选项                                                                                 | 推荐                                                                                                                           |
| --- | ----------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| 1   | chrome-extension-bridge | 保留代码 + OHOS 入口短路 / 整体剔除 / 原样合入先不处理                               | 保留代码 + OHOS 入口短路                                                                                                       |
| 2   | 提交形态                | 三笔分离 / 一笔合并                                                                  | 三笔分离（符合 AGENTS §4 与 coding-rules §10）                                                                                 |
| 3   | 版本与发版              | `version 4.2.0` + `ohos.patch = 1` → `v4.2.0-ohos-patch1` / 递增为 10 / 只合并不发版 | `v4.2.0-ohos-patch1`（与历次换上游版本线从 patch1 重新起一致；versionCode 由 `packages/desktop/scripts/ohos-version.ts` 派生） |
| 4   | 5 门新语言              | 全量合入 / 暂不引入                                                                  | 全量合入                                                                                                                       |
| 5   | 受管 worktree           | 先验 git 事实再定 / 本轮直接做降级                                                   | 先验 git 事实再定                                                                                                              |
| 6   | 「用 ZCode 打开文件」   | 本轮不实现、列 plan-01 / 本轮实现                                                    | 本轮不实现、列 plan-01                                                                                                         |

以上 6 项待维护者确认。

## 10 风险与遗留

| 风险                                                 | 说明                                                                                                                    |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 验证程度                                             | 类型检查、架构检查、工程测试的结论以合并后工作区的门禁结果为准；真机验证项见 [plan-01](./plan-01-待实施与路线图.md)     |
| `TerminalSession.tsx` 是标识符盲区                   | 文件内 0 处 OHOS 标识符，标识符存活检查对它无保护，只能人工走查终端 IPC 语义                                            |
| `autoUpdater.ts` 与 node-repl-host 的上游改名 / 升版 | 上游改名与升版会影响本仓调用点，需逐个核对                                                                              |
| 扩展桥前提未验证                                     | 四个前提都缺真机证据；验证结果可能反过来改变「保留代码 + 短路」这个处置                                                 |
| 本机 `diff` 的坑                                     | PATH 上的 `diff` 是 OHOS command-line-tools 版本（对不同文件静默返回空、exit 0）；文件比对必须用 `/usr/bin/diff` 或 git |
