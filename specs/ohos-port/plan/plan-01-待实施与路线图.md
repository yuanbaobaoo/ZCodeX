# plan-01 待实施与路线图

> 状态：待实施（本文列的都是**尚未落地**的事）
> 已完成的功能在各自 `impl/` 文档里；本文收四类内容：交付加固、能力收尾、遗留工程问题、待验证的平台事实

约定：完成一项就从本文删掉，并把结论写回对应功能文档——本文不保留「已完成」的流水账。

## 1 交付加固

| ID       | 主题             | 方案要点                                                                                                                                                                                                                                                          | 位置                                                                   | 工期     | 风险 | 依赖 |
| -------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | -------- | ---- | ---- |
| **P0-1** | 打包期签名预检   | 解析 signingConfig 指向的 `.p7b`：`bundle-name` 与 `AppScope/app.template.json5` 一致、`allowed-acls` ⊇ `module.json5` 受限权限、`not-after` 未过期；不通过即 fail fast 并列出缺项；无签名材料时跳过（仍输出 unsigned）                                           | 下游 `packages/desktop/scripts/`（复用 `ohos-signing.ts` 的 p7b 解析） | 0.5–1 天 | 低   | 无   |
| **P0-2** | 正式签名 runbook | [impl-01](../impl/impl-01-构建与打包.md) 增一节：AGC 建应用 → 申请 ACL 清单 → release 证书/profile → `signingConfigs.release` → `pnpm ohos:release -- --signing release` → `verify-app` → 干净设备 install 验收；附 9568289 / 00303074 / 9568446 / 9568448 对照表 | 文档                                                                   | 0.5 天   | 低   | 无   |
| **P1-3** | 启动失败诊断增强 | `DatabaseStartupState` 增加 `dataBaseDir`（脱敏）与 `sqliteBackend`；"导出日志"附 `[ohos-bootstrap]`、`[ohos-sqlite]`、`[credential]` 关键行摘要                                                                                                                  | 上游 shared（小改）+ 下游日志                                          | 1 天     | 低   | 无   |
| **P1-4** | 交付前自检命令   | `pnpm ohos:verify <hap 或 app>`：验签 → profile（bundleName / ACL / 有效期）→ 版本是否 dev → 形态提示 → 体积说明                                                                                                                                                  | 下游脚本                                                               | 0.5–1 天 | 低   | P0-1 |

### 里程碑

| 里程碑           | 范围        | 解决什么                     |
| ---------------- | ----------- | ---------------------------- |
| **M1（1–2 天）** | P0-1 + P0-2 | 装机 9568289、无正式签名指南 |
| **M2（1 天）**   | P1-4        | 交付前无自检                 |
| **M3（1 天）**   | P1-3        | 启动失败不可定位             |

## 2 CUA 收尾（[impl-06](../impl/impl-06-本机电脑控制.md)）

| 项                 | 现状                                     | 下一步                      |
| ------------------ | ---------------------------------------- | --------------------------- |
| 点击脉冲的视觉回归 | 160ms 放大反馈已实现，只做过程序截图验证 | 补一条可复跑的视觉/日志断言 |

## 3 终端（[impl-03](../impl/impl-03-运行时与终端.md) §9）

| 项                     | 现状                                                                   | 下一步                                                                                             |
| ---------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| CLT Node 运行时来源    | broker 用用户 CLT Node 启动；找不到就明确报错，不回退 Main 托管 zsh    | 决定产品口径：随包 Node（需 ACL/证书）或把 CLT 变成显式前置条件并写进首启引导                      |
| HostTransport 完整迁移 | 当前保留 utilityProcess + broker 旁路，Host 只经 MessagePort 连 broker | 若要 Host 自己持有 zsh，需要普通子进程 + 新的 HostTransport/Renderer↔Host 通道；改造面大，单独立项 |
| broker 语义回归        | 后台任务、取消、输出截断沿用现有 ExecutionPort 包装                    | 补专项回归：长输出、并发会话、Ctrl-C、会话失败重试                                                 |
| 模拟器无终端           | `shouldAttachOhosTerminalBroker()` 在模拟器为 false                    | 明确产品说明即可；如需支持，先解决 CLT Node 在模拟器上的来源                                       |

## 4 语音输入（[impl-09](../impl/impl-09-投送与语音输入.md)）

| 项                     | 现状                           | 下一步                                                                                         |
| ---------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------- |
| 拒绝授权后的「去设置」 | OHOS 走 linux 文案，只提示文字 | 补 `microphone.openSettings`（跳应用信息页）并在 `resolveVoiceInputFailureNotice` 加 ohos 分支 |

## 5 遗留工程问题

来自真机排查、尚未根治的工程债；修完写回对应 `impl/` 文档并删行。

| 项                                                            | 现状                                                                                                                                                                                                                                                                                                                                                                  | 下一步                                                                                                                                                                                                                        |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| resfile 内工具没有执行位                                      | `rg` / `bfs` / `ugrep` 在 bundle 内无执行位，agent Bash 直接调用会 permission denied                                                                                                                                                                                                                                                                                  | 在 agent bundle 的 staging 侧补执行位（或换成不依赖执行位的实现）                                                                                                                                                             |
| 打包侧根治                                                    | 安装器不给 bundle 内 ELF 加执行位，目前靠运行时兜底                                                                                                                                                                                                                                                                                                                   | 让安装器/打包器统一加执行位，需要厂商支持                                                                                                                                                                                     |
| hdc target 发现                                               | `ZCODE_HDC_TARGET` 由 host 注入；缺失时 skill 回退 `param get persist.hdc.port`                                                                                                                                                                                                                                                                                       | 仍失败时考虑 `/proc/net/tcp` 兜底（尚未做）                                                                                                                                                                                   |
| `pnpm typecheck` 覆盖 tsup 的 host 入口                       | `packages/desktop/tsconfig.host.json` 没有设 `noEmit`（与上游一致），`tsc -b` 把编译输出写进 `packages/desktop/out/host`，覆盖 tsup 产出的 host 入口 `index.js`；`out/` 的合法生产者只有 tsup                                                                                                                                                                         | 评估给 `tsconfig.host.json` 加 `noEmit`（与 `tsconfig.main.json` 一致）是否可行；评估落地前，源码变更后跑过类型检查再用 `--skip-build` 打包或推设备，必须先重新完整构建（见 [impl-01](../impl/impl-01-构建与打包.md) 常见坑） |
| `tsup.config.ts` 的 `ohosNodeSqliteRewritePlugin` 未注册      | 该插件在 `esbuildOptions` 钩子里追加进 `options.plugins`，而 esbuild 在逐个调用插件 setup 之前已对插件数组做快照，追加的插件不参与构建；连带 `packages/shared/src/ohosNodeSqliteShim.ts` 与 `packages/shared/package.json` 的 `./ohos-node-sqlite-shim` 导出不进入任何产物。真机包的改写实际由 `build-ohos.ts` 完成（[impl-03](../impl/impl-03-运行时与终端.md) §14） | 二选一：删除这套不生效的代码与注释；或改走 tsup 的 `esbuildPlugins` 配置项，并同步调整 `build-ohos.ts` 的命中判定                                                                                                             |
| 鸿蒙打包链 `node:sqlite` 改写在 host / scheduler 失败时不中止 | `build-ohos.ts` 只对 `out/main` 的改写失败抛错；`host`、`scheduler`、`extension-host` 的任何失败只记一行 `rewrite skipped` 日志后继续打包，产物形态漂移时会打出启动即崩的包                                                                                                                                                                                           | 把「本图无 `node:sqlite` 消费者」与「改写失败」分开：前者跳过，后者中止打包                                                                                                                                                   |
| 生产构建不清理 `out/scheduler`                                | `run-production-build.mjs` 的清理清单没有 `out/scheduler`；`tsc` 与开发构建留下的旧 chunk、`.d.ts` 长期留存，并随 `stageApp()` 进入安装包                                                                                                                                                                                                                             | 评估把 `out/scheduler` 纳入清理清单                                                                                                                                                                                           |

## 6 待验证的平台事实

这些不是功能开发，只是把「不知道」变成「知道」；验证完就写进对应文档并把行删掉。

| 项                                                                | 现状                                                                                                                                                                                     | 怎么验                                                                                                    |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 用户环境里有没有 `python3`                                        | 未知，HAP 不带托管 python                                                                                                                                                                | 终端跑 `command -v python3` 和 `python3 -c "import docx"`                                                 |
| 「跟随系统」界面语言                                              | 能力位 `getSystemLanguageTag` 随上游带入：main 读 `app.getPreferredSystemLanguages?.()[0] ?? app.getLocale()`，renderer 读 `?.() ?? navigator.language`；鸿蒙上的取值未验                | 界面语言设成跟随系统，系统切英文后重启看                                                                  |
| CUA 模型级真屏端到端                                              | 截图/输入/`:cua` 生命周期已用桥命令验证，模型级场景删虚拟屏后待复验                                                                                                                      | 让真实 Agent 在真屏完成「打开浏览器 → 点击 → 截图 → stop」                                                |
| Chrome 扩展桥四前提                                               | 扩展桥鸿蒙入口短路，四个前提都缺证据：MV3 扩展 + `chrome.debugger`、加载未打包扩展、扩展目录跨应用可读、loopback 握手（impl-11「不采用的方案」）                                         | 真机浏览器加载未打包扩展 + `chrome.debugger`，逐一验证目录可读、loopback 握手与扩展 ID                    |
| 受管 worktree 的 git 命令                                         | `git worktree list --porcelain -z` 等在鸿蒙的可用性未知                                                                                                                                  | 真机终端跑 `git --version`、`git worktree list --porcelain -z`                                            |
| 退出确认 `dialog.showMessageBoxSync`                              | 在鸿蒙是否安全未知（OHOS main 同步 `child_process` 有 SIGABRT 前科）                                                                                                                     | 真机触发退出确认，看 main 进程是否被信号终止                                                              |
| 「用 ZCode 打开文件」的两条入口                                   | `open-file` 按 Electron 文档是 macOS 专属事件，鸿蒙上是否触发未实测；启动参数与 `second-instance` 是否带文件路径未知，最坏情况是启动参数里的文件路径被当作附件加入输入框（impl-09 §1.1） | 真机用文件关联拉起应用、运行中二次启动带文件路径，看是否被路由为附件                                      |
| SQLite URI 文件名                                                 | 随包绑定 `sqlite3_open_v2` 不带 `SQLITE_OPEN_URI`，URI 文件名可用性未验证                                                                                                                | 真机用随包绑定打开 `file://…?mode=rw` URI（数据目录迁移适配的前置证据）                                   |
| chokidar 沙箱监听                                                 | `chokidar@4` patch 修 watcher close 后的迟到 stat 报错；沙箱内监听行为未实测                                                                                                             | 真机触发文件监听，确认 watcher close 后无进程级 unhandled error                                           |
| 新增 e2e 用例的鸿蒙准入                                           | 上游新增 118 个 `packages/desktop/test/e2e/**` 用例                                                                                                                                      | 按 `scripts/engineering-test-files.json` 的登记口径逐个定去留                                             |
| es-ES / pt-BR / id-ID / hi-IN / tr-TR 五门 locale 的 HAP 体积增量 | 10 门 locale 全部静态 import 进 renderer bundle，随 `packages/desktop/out/` 进 resfile 打进 HAP；这五门源文件合计约 3.4MB，打包后的体积增量未实测                                        | 出 release HAP，比对 renderer assets 与 HAP 体积                                                          |
| 终端会话 UI 的 IPC 语义                                           | `packages/ui/src/terminal/TerminalSession.tsx`（1171 行）内 0 处 OHOS 标识符，标识符存活检查对它无保护；鸿蒙侧终端走 broker + MessagePort（impl-03 §9）                                  | 人工走查该文件的终端 IPC 语义（会话创建、输入回显、输出流、尺寸与退出码），对照 impl-03 §9 的 broker 契约 |

## 7 数据目录迁移（[impl-08](../impl/impl-08-开发包与数据根.md)）

| 项                   | 现状                                                                                                                                                                                                                                 | 下一步                                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 数据目录迁移完整适配 | 鸿蒙上过渡性拒绝：`updateDataBaseDirForWindow` 在发起拷贝前抛错；迁移链用 `file://…?mode=rw`、`?immutable=1` 与 `{ readOnly: true }` 打开任务库，随包 SQLite 绑定的 `sqlite3_open_v2` 不带 `SQLITE_OPEN_URI`，URI 文件名可用性未验证 | 适配四件事：SQLite URI 打开方式；`MessageChannelMain` 问答；`dialog.showMessageBox({ signal })` 的取消；验证迁移用到的硬链接。SQLite URI 可用性是前置证据（见 §6） |
| 开发包记忆目录隔离   | `getProjectMemoriesRoot()` 固定 `{homedir}/.zcode/cli/memories/projects`（鸿蒙上 `{homedir}` 是应用沙箱 base），agent 侧只读 `ZCODE_DATA_BASE_DIR`；开发包 `<sandboxBase>/.zcode-dev` 的隔离范围不含记忆目录，dev 与正式包共用记忆   | agent 侧认 `ZCODE_DATA_ROOT_DIR`（或等价 seam），让记忆根跟随数据根                                                                                                |
