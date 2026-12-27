# summary-02 当前状态与交接

> 状态：清单/基线
> 本文只描述**当前**状态：跑起来的是什么、平台事实里哪些最容易踩错、哪些结论还没有真机证据、还欠哪些活、动这个仓库要守哪些纪律。
> 功能细节按模块看 [impl-01](../impl/impl-01-构建与打包.md) / [impl-03](../impl/impl-03-运行时与终端.md) / [impl-04](../impl/impl-04-权限文件与凭据.md) / [impl-06](../impl/impl-06-本机电脑控制.md) / [impl-07](../impl/impl-07-设备通道与调试.md)；待办在 [plan-01](../plan/plan-01-待实施与路线图.md)。

## 1 当前已实现的机制

| 机制                         | 当前行为                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 关键位置                                                                                                                                                                                                                                                                                |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| release 出签名 `.app`        | `ohos:release` = bundle(release) → 签 HAP → 写 installer .app（manifest.json + Contents/zcode/<signed hap>）→ `hap-sign-tool sign-app` → `verify-app` → 落 `packages/desktop/dist/`；签名材料缺失时退出码 1，不产出交付物                                                                                                                                                                                                                                                                                                              | `packages/desktop/scripts/release-ohos.ts:111`, `packages/desktop/scripts/ohos-app-pack.ts:453`                                                                                                                                                                                         |
| `ohos:bundle` 只出未签名 HAP | hvigor 用 `-p properties.enableSignTask=false` 关掉签名                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `packages/desktop/scripts/bundle-ohos.ts:120`                                                                                                                                                                                                                                           |
| CI 发布签名 `.app`（`.app.tar.gz`）与未签名 HAP | 签名材料由仓库 Secrets 注入（p12 / cer / p7b + `material/{fd,ac,ce}` + DevEco 密文 storePassword / keyPassword + keyAlias），缺任一项即失败；签名组取 `OHOS_SIGNING_GROUP`，默认 `release`；GitHub Release 不允许 `.app` 扩展名，签名 `.app` 以 `.app.tar.gz` 发布                                                                                                                                                                                                                                                                                                  | `.github/workflows/ohos-hap.yml`                                                                                                                                                                                                                                                        |
| 打包期随包原生 ELF 自签      | 只针对 ZCodeX 自己的 HAP 内资产（`resfile/resources/tools`）；按 ELF 的 PT_INTERP 判定签还是跳过——设备上没有 glibc loader 的 `bfs` / `ugrep` 跳过；签完用 `display-sign` 复核                                                                                                                                                                                                                                                                                                                                                           | `packages/desktop/scripts/ohos-binary-sign.ts:182`, `packages/desktop/scripts/ohos-binary-sign.ts:302`                                                                                                                                                                                  |
| 两个 SELinux 域与签名闸门    | 二进制签名 exec 闸门只在 Developer-ID 安装形态（`develop_tools_hap` 域）强制；debug 安装形态（`develop_tools_debug_hap` 域）对同一批字节相同的未签名文件放行；CLT `node` 两个域都能执行；应用不按签名形态分支，该域差异已向平台方提出                                                                                                                                                                                                                                                                                                   | `specs/ohos-port/impl/impl-04-权限文件与凭据.md`「两个 SELinux 域与二进制签名闸门」                                                                                                                                                                                                     |
| Windows 构建宿主             | `ohos:bundle`（CLT 26.0.0.865 与 26.0.1.450 两套实测）与 `ohos:release`（release 签名组，`verify-app` 通过）在 Windows 上端到端可用；`ohos:run` / `ohos:sign` 的 dev 材料自动生成在 Windows 上不可用（`.cmd` shim + 签名组错配），手动序列可用                                                                                                                                                                                                                                                                                          | `specs/ohos-port/impl/impl-01-构建与打包.md`「Windows 原生构建」「签名」                                                                                                                                                                                                                |
| 签名材料复用                 | 判据是 bundleName ∧ `validity.not-after` 未过期 ∧ `debug-info.device-ids` 覆盖目标设备；命中即复用，不重新生成                                                                                                                                                                                                                                                                                                                                                                                                                          | `packages/desktop/scripts/ohos-signing.ts:121`                                                                                                                                                                                                                                          |
| Agent Bash 的执行链          | `SHELL` 是 broker exec 通道的虚拟 shell 标识 `ohos-broker-zsh`（`ZCODE_OHOS_AGENT_SHELL`）；agent 在自己线程内拦截该标识的 `spawn`（`shared/ohosSpawnCompat.ts`，补丁装在活 `child_process` 模块对象上），把它变成 exec 通道的 TCP 客户端；执行适配器的「子进程」是进程内对象，真实命令是 broker 线程的 `zsh -ilc`（main 进程），stderr 并入 stdout；停止时 `kill()` 断开 socket 由 broker SIGTERM/SIGKILL，拿到 `spawned` pid 后进程树信号直达命令；终端 broker 是 Main 进程内的 Worker 线程，只用 Electron 内置 Node，不解析外部 node | `packages/shared/src/ohosSpawnCompat.ts`, `packages/desktop/src/main/desktopOhosTerminalBroker.ts`                                                                                                                                                                                      |
| 登录 shell 快照回灌 main     | 快照落盘成功后把同一份快照写回 main 的 `process.env`（PATH 整体替换 + 用户键覆盖）；终端 broker 与 main 域子进程的基线 env 据此带上用户环境                                                                                                                                                                                                                                                                                                                                                                                             | `packages/services/src/ohos/ohosLoginShellSnapshot.ts:200`, `packages/desktop/src/main/desktopEarlyOhosEnvBootstrap.ts:110`                                                                                                                                                             |
| 全盘访问的取值时机           | ArkTS 在 `onCreate` / `onWindowStageCreate` 落授权桥文件；main 读不到桥文件时不写死 `0`；agent 侧每次工具子进程 spawn 现读桥文件，全盘位不冻结在会话创建时的快照上                                                                                                                                                                                                                                                                                                                                                                      | `packages/desktop/ohos/entry/src/main/ets/entryability/EntryAbility.ets:90`, `packages/services/src/ohos/ohosFileAccessEnv.ts:78`, `apps/zcode-cli/packages/adapters/src/exec/ohos-file-access-env.ts:17`                                                                               |
| CUA 按 bundleName 绑定       | 形似包名（≥2 段、点分隔、段首字母）直接放行；系统拒绝码 `16000001` / `16000019` 归一成 `app_not_found`                                                                                                                                                                                                                                                                                                                                                                                                                                  | `packages/zcode-cua/ohos-computer-use.js:90`, `packages/zcode-cua/ohos-computer-use.js:523`, `packages/zcode-cua/ohos-computer-use.js:566`                                                                                                                                              |
| 原生输入框的输入兜底         | 剪贴板粘贴 + 回读落地判定（屏幕指纹）+ 原始键通道；只在确定没落进输入框 / 没送达时补发一次，表外字符如实报失败                                                                                                                                                                                                                                                                                                                                                                                                                          | `packages/zcode-cua/ohos-computer-use.js:588`, `packages/zcode-cua/ohos-computer-use.js:605`                                                                                                                                                                                            |
| 后台 exec 无进展看门狗       | 默认阈值 15 分钟，`ZCODE_BACKGROUND_EXEC_NO_PROGRESS_MS` 可覆盖（非法值回落默认）；判据是输出字节数是否还在增长，不是心跳                                                                                                                                                                                                                                                                                                                                                                                                               | `apps/zcode-cli/packages/adapters/src/exec/background-exec-watchdog.ts:11`, `apps/zcode-cli/packages/adapters/src/exec/node-execution-adapter-lifecycle.ts:188`                                                                                                                         |
| 数据根恒落应用沙箱           | 数据根恒为 `/data/storage/el2/base/files` 下的 `.zcode`（dev 包 `.zcode-dev`）；真实 home 只作只读输入源；相对路径写入的解析基准也在沙箱内                                                                                                                                                                                                                                                                                                                                                                                              | `packages/services/src/ohos/ohosDevDataRoot.ts:8`, `packages/services/src/ohos/ohosDevDataRoot.ts:233`                                                                                                                                                                                  |
| 依赖只认 PATH                | 运行时工具解析三级：显式 `ZCODE_*_BINARY` → PATH（登录 shell 快照的 PATH，无快照时用进程 PATH）→ 随包产物；工具目录排在用户目录之前                                                                                                                                                                                                                                                                                                                                                                                                     | `packages/services/src/runtime-tools/runtimeToolResolver.ts:181`                                                                                                                                                                                                                        |
| 权限与品牌等适配面           | 受限权限矩阵、授权 API、凭据安全存储、数据根与品牌相关行为见 impl-04 与 impl-08                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `specs/ohos-port/impl/impl-04-权限文件与凭据.md`                                                                                                                                                                                                                                        |

## 2 关键平台事实

这一节是踩错概率最高的部分，判据与取值都以它为准。

1. **二进制签名 exec 闸门按安装形态分域**。Developer-ID 签名 `.app` 装机的 ZCodeX 进程（uid 20020264）在 `u:r:develop_tools_hap:s0` 域：`execve` 未签名的用户环境 ELF 被拦（`Permission denied` / 退出码 126），**执行位只是必要条件**——属主、组、模式都满足（`file_manager` 组、`-rwxrwx---`）照样被拒。debug 签名 HAP `hdc install` 装机的进程在 `u:r:develop_tools_debug_hap:s0` 域：同一台设备、同一次 CLT 安装、同一批字节相同的未签名文件放行；BinSec 校验两个域都运行（debug 域 hilog 同样出现 `CheckSigned` 记录、构建照常成功，两个域的 `avc: denied` 均为 0）。闸门看的是签名与域，不看权限位；域对照与证据见 impl-04。
2. **exec 真实 CLT 二进制会被平台 `code_protect` 改元数据**：内容不变，首次 exec 改 mtime + ctime，之后只改 ctime；沙箱副本 exec 不改元数据。
3. **app 域可以写用户存储**：`touch` / `echo >` / 零字节追加全部 rc=0（app 在 `file_manager` 组、目录 770）。但**被 exec 过的 inode 会变成不可写**（对它原地写入报 `Operation not permitted`），重新 `cp` 一份即恢复。
4. **HiShell（uid 20020086、`u:r:hishell_hap:s0`）不校验二进制签名**，同一批未签名文件在 HiShell 可执行。“文件在别的终端能跑、在 ZCodeX 里跑不了”= 签名问题。
5. **`hdc shell`（uid 2000）看不到 `/storage/Users/currentUser`**。用户存储的取证只能在**应用内终端（app uid）**里做。
6. **OHOS 上所有 app 进程的 PGID = 1**（broker spawn 没有 `detached` / `setsid`），所以 `kill(-pgid)` 永远瞄不准非组长。
7. **CLT 自带的 `diff` 是坏 stub**（对两个明显不同的文件也返回“相同”），比对要用 `comm` / `wc` / `md5` / `sha256sum`。
8. **设备端 `grep` / `find` 是 shell 函数包装**，会把随包的 ugrep / bfs 当附加文件读而 permission denied；统计用 `awk` / `printenv` / 逐层 `ls`。
9. **Windows 宿主（Git Bash）的 hdc**：hdc server 不保持 TCP target，先 `hdc tconn <ip:port>`，命令统一带 `-t <ip:port>`；`file send` / `file recv` 的路径会被 MSYS 改写，命令前加 `MSYS_NO_PATHCONV=1`；用户 Downloads（`/storage/Users/currentUser/Download/…`）经 hdc 落在其物理路径 `/storage/media/100/local/files/Docs/Download/…`，推待安装的 `.app` 用这条物理路径（装机流程见 impl-01「`.app` 装机路径」）。

## 3 已验证

### 已验证（有真机证据）

本文第 1 节的机制都有真机证据，证据与实测环境写在对应模块文档里：

| 机制                                                          | 证据落点                                                                |
| ------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 签名 `.app` 的出包链路与 CI 注入                              | impl-01「设备类型与本地安装」「打包期原生二进制自签」                   |
| 随包原生 ELF 自签与 PT_INTERP 判定                            | impl-01「打包期原生二进制自签」                                         |
| 签名材料复用判据                                              | impl-01「签名」                                                         |
| `.app` 的装机路径与同版本覆盖安装                             | impl-01「`.app` 装机路径」                                              |
| 两个 SELinux 域与签名闸门的域差异（含 CLT `node` 双域可执行） | impl-04「两个 SELinux 域与二进制签名闸门」                              |
| Windows 构建宿主（bundle / release 全链 / dev 手动装机序列）  | impl-01「Windows 原生构建」「签名」                                     |
| 桥目录产物（hdc/hdc-direct 启动器、密钥目录）                  | impl-07「桥目录产物」                                                   |
| Agent Bash 的 broker exec 执行链、登录 shell 快照回灌         | impl-03 §9「终端：Main 起 broker」、impl-03「登录 shell 快照」          |
| 全盘访问的取值时机与用户目录位                                | impl-04「权限与文件访问面」                                             |
| CUA 按 bundleName 绑定、输入兜底                              | impl-06 §7.1                                                            |
| 后台 exec 无进展看门狗（计时与终态登记）                      | apps/zcode-cli/docs/design/v2/tool/04-bash.md「后台命令的无进展看门狗」 |

## 4 已知问题与待办

开放项的清单、证据与条目编号都在 [plan-01](../plan/plan-01-待实施与路线图.md)（其中的「下一步」均未选定方案），按优先级：

1. **O1 后台执行停止的完整终止缺真机证据**（plan-01 §3 终端：进程内对象断开 socket + 真实 pid 的进程树信号已到位，「后台构建链被整体终止」待真机复验）。
2. **O2 后台任务通知不带停止原因**（plan-01 §3 终端）。
3. **O3 Windows 上 `ohos:sign` / `ohos:run` 的 dev 材料生成不可用**（plan-01 §5 遗留工程问题）。
4. **O4 打包脚本健壮性**：`tar` 遮蔽、运行时下载无重试/续传、构建改写跟踪文件（plan-01 §5）。
5. **O5 界面**：composer 底部常驻 toast 遮挡「停止」；电脑控制权限对话框「去开启」不跳设置（plan-01 §8 界面）。
6. **O6 随包 `grep`/`ugrep` 在 agent 命令中 permission denied**（plan-01 §5）。

## 5 动这个仓库要守的纪律

来自 `ai-context/AGENTS.md` 与 `ZCodeX/AGENTS.md` 的要点，加上这个项目特有的坑：

- **禁止自动提交**：改动完成后由用户明确指示才 `git commit`；不主动 `git add` / `git commit` / `git push`。
- **文档只写现状**：`specs/**` 与 README 不写版本沿革、变更记录、修复 / 删除历史、真机验证日志；日期只用来标注当前结论的实测环境。
- **先 spec 后代码**：新增 / 修改行为先写 `specs/ohos-port/`，spec 与代码同一笔提交。
- **平台判断统一走 `isOhosRuntime()`**：不裸比 `"openharmony"` 字符串，不在 OHOS 适配面直接读 `process.platform` 做分支。
- **新增测试登记 `scripts/engineering-test-files.json`**；**新文件落 unmanaged module 时加 `architecture-policy.yaml` 例外**（例外与实际文件一一对应）。
- **不要驱动用户的 HiShell 或任何系统终端**：只允许 CDP 驱动 ZCodeX 应用内终端 + `hdc shell` 只读。越界往 HiShell 打字属于禁止操作。
- **设备纪律**：不 `hdc smode`；不删设备上既有文件；不读凭据 / 私钥 / 密码；`file send` 只发到 `/data/local/tmp` 与 Downloads 的物理路径 `/storage/media/100/local/files/Docs/Download/`（后者用于推待安装的 `.app`，见第 2 节第 9 条）。
- **设备上的遗留状态**：`/data/local/tmp/zcodextestprobe5/` 下有三个探针文件（`probe.cjs` / `probe1.sh` / `probe2.sh`）；`/data/local/tmp` 下可能留有 agent 会话创建的 `fa_launch.jpeg`、`fa_layout*.json`、`fa_state1.jpeg`。

## 6 测试与门禁入口

### 六条门禁（从仓库根执行）

| 命令                                                                             | 通过判据                     |
| -------------------------------------------------------------------------------- | ---------------------------- |
| `pnpm typecheck`                                                                 | 无错误                       |
| `pnpm lint`                                                                      | 0 错；warnings 是基线（544） |
| `pnpm architecture:check`                                                        | 无未登记例外                 |
| `pnpm test:architecture`                                                         | 61 / 61                      |
| `pnpm docs:stale-phrases:check`                                                  | 无残留表述                   |
| `ZCODE_CREDENTIAL_SECRET=0123456789abcdef0123456789abcdef pnpm test:engineering` | 259 文件 / 1785 用例通过     |

已知环境问题：不带 `ZCODE_CREDENTIAL_SECRET` 时，`packages/services/test/localServicesRemoteAuthority.test.ts` 会因本机钥匙串不可用而失败。

`pnpm fmt:check` 全仓基线不合规（约 1609 个文件）。

Windows 构建机（Git Bash / Node v24.9.0）上的实测数字：`pnpm typecheck` 0 错；`pnpm lint` 0 错、544 warnings（与基线持平）；`pnpm architecture:check -- --changed` 0 违规、0 新增；`pnpm test:architecture` 60 通过 / 1 跳过 / 0 失败（共 61）；`pnpm docs:stale-phrases:check` 通过；`pnpm check:e2e-remote-targets` 无私有队列时跳过（退出码 0）；`pnpm db:schema:check` 两份 schema 兼容；`ZCODE_CREDENTIAL_SECRET=… pnpm test:engineering` 264 文件 / 1803 用例：1704 通过、34 失败、65 跳过。这 34 条失败是本机 Windows 宿主的既有失败，与本仓改动无关：同一批文件在 HEAD 独立工作树里复现出完全相同的失败，错误特征均为宿主差异（Windows 路径分隔符、无 `/bin/sh`、符号链接 EPERM、控制台代码页、缺本地 C 工具链、NSIS 警告即错等）。

### 真机验证的可用配方

- **CDP 驱动真机页面**：9229 给 renderer，9330 给 main inspector；元素枚举、求值、点击走 `packages/desktop/scripts/ohos-device-cdp.ts`。
- **uitest / snapshot_display**：调试自建应用时在 `hdc shell` 里用；产品级控制只走 CUA。
- **file recv 用序列号目标**：让目标应用把产物写到设备全局可读路径 `/data/local/tmp`，再 `hdc -t "$ZCODE_HDC_TARGET" file recv /data/local/tmp/<file> <本地路径>`（`file` 子命令只有 `send` / `recv` 加两个位置参数，没有 `-b`）。
- **uitest 豁免**只对自己的工程包名有效。
