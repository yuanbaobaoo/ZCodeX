# summary-02 当前状态与交接

> 状态：清单/基线
> 本文只描述**当前**状态：跑起来的是什么、平台事实里哪些最容易踩错、哪些结论还没有真机证据、还欠哪些活、动这个仓库要守哪些纪律。
> 功能细节按模块看 [impl-01](../impl/impl-01-构建与打包.md) / [impl-03](../impl/impl-03-运行时与终端.md) / [impl-04](../impl/impl-04-权限文件与凭据.md) / [impl-06](../impl/impl-06-本机电脑控制.md) / [impl-07](../impl/impl-07-设备通道与调试.md)；待办在 [plan-01](../plan/plan-01-待实施与路线图.md)。

## 1 当前已实现的机制

| 机制                         | 当前行为                                                                                                                                                                                                                                                                        | 关键位置                                                                                                                                                                                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| release 出签名 `.app`        | `ohos:release` = bundle(release) → 签 HAP → `app_packing_tool --mode installer` → `hap-sign-tool sign-app` → `verify-app` → 落 `packages/desktop/dist/`；签名材料缺失时退出码 1，不产出交付物                                                                                   | `packages/desktop/scripts/release-ohos.ts:111`, `packages/desktop/scripts/ohos-app-pack.ts:453`                                                                                                                                                                                         |
| `ohos:bundle` 只出未签名 HAP | hvigor 用 `-p properties.enableSignTask=false` 关掉签名                                                                                                                                                                                                                         | `packages/desktop/scripts/bundle-ohos.ts:120`                                                                                                                                                                                                                                           |
| CI 只发签名 `.app`           | 签名材料由仓库 Secrets 注入（p12 / cer / p7b + `material/{fd,ac,ce}` + 明文 storePassword / keyPassword + keyAlias），缺任一项即失败；签名组取 `OHOS_SIGNING_GROUP`，默认 `release`                                                                                             | `.github/workflows/ohos-hap.yml`                                                                                                                                                                                                                                                        |
| 打包期随包原生 ELF 自签      | 只针对 ZCodeX 自己的 HAP 内资产（`resfile/resources/tools`）；按 ELF 的 PT_INTERP 判定签还是跳过——设备上没有 glibc loader 的 `bfs` / `ugrep` 跳过；签完用 `display-sign` 复核                                                                                                   | `packages/desktop/scripts/ohos-binary-sign.ts:182`, `packages/desktop/scripts/ohos-binary-sign.ts:302`                                                                                                                                                                                  |
| 工具链 ELF 按需原地自签      | 判据只用只读的 `selfsign --check` → 同目录临时文件签名 → `mv` 原子覆盖 → 复核；进程内互斥（单例 Promise）；状态文件写前重读合并；候选集 13 项（含 `es2abc` / `jerry` / `jerry-snapshot`）；失败 fail-open，错误文案区分「段缺失 / 段头无效 / 段已存在」三种状态                 | `packages/services/src/ohos/ohosSignedToolchain.ts:46`, `packages/services/src/ohos/ohosSignedToolchain.ts:405`, `packages/services/src/ohos/ohosSignedToolchain.ts:500`, `packages/services/src/ohos/ohosSignedToolchain.ts:628`, `packages/services/src/ohos/ohosUserShellEnv.ts:454` |
| devecocli HOME 统一          | 桥启动器 exec devecocli 之前把 `HOME` 指向真实 home；真实 home 不可读时不注入；该注入只作用于 devecocli 进程，应用自身数据根与终端 / Agent Bash 的 `HOME` 恒为应用沙箱                                                                                                          | `packages/services/src/ohos/ohosUserShellEnv.ts:381`, `packages/services/src/ohos/ohosUserShellEnv.ts:708`                                                                                                                                                                              |
| 签名材料复用                 | 判据是 bundleName ∧ `validity.not-after` 未过期 ∧ `debug-info.device-ids` 覆盖目标设备；命中即复用，不重新生成                                                                                                                                                                  | `packages/desktop/scripts/ohos-signing.ts:121`                                                                                                                                                                                                                                          |
| 终端 broker 的 node 解析     | 候选顺序：env `DEVECO_CLI_CLT_PATH` → env `COMMAND_LINE_TOOL_PATH` → 登录 shell 快照里的 `DEVECO_CLI_CLT_PATH`；再取 CLT 根下的 node，最后取 PATH 上的 node；每个候选做**真实 exec 试跑**（执行位不作判据），不可用就回退下一个；每次 spawn 都挂 `error` 监听，失败转日志与状态 | `packages/desktop/src/main/desktopOhosTerminalNodeRuntime.ts:12`, `packages/desktop/src/main/desktopOhosTerminalNodeRuntime.ts:74`, `packages/desktop/src/main/desktopOhosTerminalBroker.ts:481`                                                                                        |
| 登录 shell 快照回灌 main     | 快照落盘成功后把同一份快照写回 main 的 `process.env`（PATH 整体替换 + 用户键覆盖），终端 broker 与 Agent Bash 的 node 解析据此拿到 `DEVECO_CLI_CLT_PATH`                                                                                                                        | `packages/services/src/ohos/ohosLoginShellSnapshot.ts:200`, `packages/desktop/src/main/desktopEarlyOhosEnvBootstrap.ts:110`                                                                                                                                                             |
| 全盘访问的取值时机           | ArkTS 在 `onCreate` / `onWindowStageCreate` 落授权桥文件；main 读不到桥文件时不写死 `0`；agent 侧每次工具子进程 spawn 现读桥文件，全盘位不冻结在会话创建时的快照上                                                                                                              | `packages/desktop/ohos/entry/src/main/ets/entryability/EntryAbility.ets:90`, `packages/services/src/ohos/ohosFileAccessEnv.ts:78`, `apps/zcode-cli/packages/adapters/src/exec/ohos-file-access-env.ts:17`                                                                               |
| CUA 按 bundleName 绑定       | 形似包名（≥2 段、点分隔、段首字母）直接放行；系统拒绝码 `16000001` / `16000019` 归一成 `app_not_found`                                                                                                                                                                          | `packages/zcode-cua/ohos-computer-use.js:90`, `packages/zcode-cua/ohos-computer-use.js:523`, `packages/zcode-cua/ohos-computer-use.js:566`                                                                                                                                              |
| 原生输入框的输入兜底         | 剪贴板粘贴 + 回读落地判定（屏幕指纹）+ 原始键通道；只在确定没落进输入框 / 没送达时补发一次，表外字符如实报失败                                                                                                                                                                  | `packages/zcode-cua/ohos-computer-use.js:588`, `packages/zcode-cua/ohos-computer-use.js:605`                                                                                                                                                                                            |
| 后台 exec 无进展看门狗       | 默认阈值 15 分钟，`ZCODE_BACKGROUND_EXEC_NO_PROGRESS_MS` 可覆盖（非法值回落默认）；判据是输出字节数是否还在增长，不是心跳                                                                                                                                                       | `apps/zcode-cli/packages/adapters/src/exec/background-exec-watchdog.ts:11`, `apps/zcode-cli/packages/adapters/src/exec/node-execution-adapter-lifecycle.ts:188`                                                                                                                         |
| 数据根恒落应用沙箱           | 数据根恒为 `/data/storage/el2/base/files` 下的 `.zcode`（dev 包 `.zcode-dev`）；真实 home 只作只读输入源；相对路径写入的解析基准也在沙箱内                                                                                                                                      | `packages/services/src/ohos/ohosDevDataRoot.ts:8`, `packages/services/src/ohos/ohosDevDataRoot.ts:233`                                                                                                                                                                                  |
| 依赖只认 PATH                | 运行时工具解析三级：显式 `ZCODE_*_BINARY` → PATH（登录 shell 快照的 PATH，无快照时用进程 PATH）→ 随包产物；工具目录排在用户目录之前                                                                                                                                             | `packages/services/src/runtime-tools/runtimeToolResolver.ts:181`                                                                                                                                                                                                                        |
| 权限与品牌等适配面           | 受限权限矩阵、授权 API、凭据安全存储、数据根与品牌相关行为见 impl-04 与 impl-08                                                                                                                                                                                                 | `specs/ohos-port/impl/impl-04-权限文件与凭据.md`                                                                                                                                                                                                                                        |

## 2 关键平台事实

这一节是踩错概率最高的部分，判据与取值都以它为准。

1. **应用进程 execve 用户环境的 ELF 时强制 BinSec 签名校验**。ZCodeX 进程 uid 20020264、SELinux `u:r:develop_tools_hap:s0`；`execve` 时平台校验 ELF 的 `.codesign` 段，段缺失或段头无效一律 `Permission denied` / 退出码 126。**执行位只是必要条件**：属主、组、模式都满足（`file_manager` 组、`-rwxrwx---`）照样被拒——闸门看的是签名，不是权限位。
2. **exec 真实 CLT 二进制会被平台 `code_protect` 改元数据**：内容不变，首次 exec 改 mtime + ctime，之后只改 ctime；沙箱副本 exec 不改元数据。**所以判据只能用只读的 `selfsign --check`，绝不能 exec 真实文件做探测**。
3. **app 域可以写用户存储**：`touch` / `echo >` / 零字节追加全部 rc=0（app 在 `file_manager` 组、目录 770）。但**被 exec 过的 inode 会变成不可写**（`selfsign --strip` 报 `Operation not permitted`），重新 `cp` 一份即恢复。
4. **HiShell（uid 20020086、`u:r:hishell_hap:s0`）不校验二进制签名**，同一批未签名文件在 HiShell 可执行。“文件在别的终端能跑、在 ZCodeX 里跑不了”= 签名问题。
5. **`hdc shell`（uid 2000）看不到 `/storage/Users/currentUser`**。用户存储的取证只能在**应用内终端（app uid）**里做。
6. **`selfsign` 3.1.1（HarmonyBrew Linux 版）语义**：用法 `selfsign <input_elf> [output_elf] [--force] [--strip] [--check]`；**没有 `--help` / `-h`**（会被当位置参数）；**flag 位置不敏感**；`--strip` 是**原地重写**（会改 size），`<f>` 是 **append-only**；三种状态消息要区分——`bad ElfSignInfo header` / `no .codesign section` / `already has a .codesign section`。
7. **镜像 CLT 根（`<SB>/.zcode/bridge/devecocli-clt`）的形态**：`sdk/default/openharmony/` 下的 `ets` / `js` / `native` / `previewer` 是**指向真实 CLT 的符号链接**，只有 `toolchains` 是真实目录；`node/bin/node` 是 `#!/bin/sh` 包装脚本，固定 exec 真实 CLT 的 node。
8. **OHOS 上所有 app 进程的 PGID = 1**（broker spawn 没有 `detached` / `setsid`），所以 `kill(-pgid)` 永远瞄不准非组长。
9. **CLT 自带的 `diff` 是坏 stub**（对两个明显不同的文件也返回“相同”），比对要用 `comm` / `wc` / `md5` / `sha256sum`。
10. **设备端 `grep` / `find` 是 shell 函数包装**，会把随包的 ugrep / bfs 当附加文件读而 permission denied；统计用 `awk` / `printenv` / 逐层 `ls`。

## 3 已验证与未验证

### 已验证（有真机证据）

除第 4 节提到的“按需原地签”外，本文第 1 节的机制都有真机证据，证据与实测环境写在对应模块文档里：

| 机制                                                | 证据落点                                                                                 |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 签名 `.app` 的出包链路与 CI 注入                    | impl-01「设备类型与本地安装」「打包期原生二进制自签」                                    |
| 随包原生 ELF 自签与 PT_INTERP 判定                  | impl-01「打包期原生二进制自签」                                                          |
| 签名材料复用判据                                    | impl-01「签名」                                                                          |
| devecocli HOME 注入、镜像 CLT 根、桥目录产物        | impl-07「桥目录产物」「镜像 CLT 根」                                                     |
| 终端 broker 的 node 解析与回退、登录 shell 快照回灌 | impl-03 §9「终端：Main 起 broker」、impl-03「登录 shell 快照」                           |
| 全盘访问的取值时机与用户目录位                      | impl-04「权限与文件访问面」                                                              |
| CUA 按 bundleName 绑定、输入兜底                    | impl-06 §7.1                                                                             |
| 后台 exec 无进展看门狗（计时与终态登记）            | impl-03「通知」、apps/zcode-cli/docs/design/v2/tool/04-bash.md「后台命令的无进展看门狗」 |

### 未验证

**按需原地签的真机行为**还没有真机证据，下面四条是具体风险，每条都能单独证伪：

1. `mv` 覆盖**被 exec 过**的 code_protect inode 是否 EPERM（被 exec 过的 inode 已不可写，见第 2 节第 3 条）。
2. `selfsign --strip` 处理 22–25MB 档位（`t1` / `t2` / `js_rawheap_translator`）时的行为。
3. 签完之后**执行位是否保持**（平台对已存在文件的权限位处理不稳，见 impl-04 的权限事实）。
4. 回退工具（原生 `binary-sign-tool`）的参数契约是否与 jar 版一致。

## 4 已知问题与待办

按优先级：

1. **后台 exec 看门狗只登记终态、不杀进程树**。真机可复现：`sleep 1200` 与 `devecocli build` 链在 killed 通知之后仍存活 70 分钟以上。根因三条：
   - **目标错配**：adapter 的 child 是 broker wrapper，真正的命令是 broker 的孙进程；`kill(-pgid)` 在 PGID=1 的环境里瞄不准（见第 2 节第 8 条）。
   - **错误全被吞掉**：`catch(() => undefined)`，kill 失败没有留下任何痕迹。
   - **伪造退出码**：`finishExit({ code: timedOut ? 143 : 137 })`（`apps/zcode-cli/packages/adapters/src/exec/node-execution-adapter-run.ts:261`），终态看起来像被杀干净了。

   修复方向：broker 用 `detached: true` spawn 并把 pid / pgid 通过 exec socket 返回；exec 协议加 `kill` 消息；broker 在 socket 关闭时杀子进程；不伪造退出码；不吞 kill 错误。验证可用仓库内的 harness——`apps/zcode-cli/packages/adapters/tests/background-exec-watchdog.test.ts` 能注入 `processEnv`，把阈值压到 50ms 即可跑完整链路（`:86`）。

2. **后台通知没有 reason 字段**。`normalizeBackgroundTaskNotificationStatus`（`apps/zcode-cli/packages/core/src/tool/executor/background-tasks.ts:863`）把 `cancelled` / `timed_out` / `killed` / `stopped` 全归一成 `killed`；`timeoutFailureMessage` 只进 ExecutionResult（`apps/zcode-cli/packages/adapters/src/exec/node-execution-adapter-lifecycle.ts:298`），没进通知构造——`formatLocalBashTaskNotification`（`apps/zcode-cli/packages/core/src/runtime-task/notification.ts:129`）从不读 `input.error`。结果是模型与界面都看不出到底是超时、取消还是被杀。
3. **`ohos-dev` SKILL §2 的表述易被误读**。§2 说镜像里的 node 是包装脚本、固定 exec 真实 CLT 的 node、不复制副本不自签；同一份 SKILL 的 §5.2 才是 ZCodeX 对真实工具链 ELF 按需原地自签的完整判据与流程。读 SKILL 时以 §5.2 为准。
4. **候选集未含 `node`**。真实 CLT 的 node 自身缺 `.codesign` 时是已知缺口——终端 broker 的 node 解析因此会回退到 PATH 上的 node。
5. **`fmt:check` 全仓基线不合规**（约 1609 个文件），不是本批引入；本批改动的文件本身保持格式合规。

## 5 动这个仓库要守的纪律

来自 `ai-context/AGENTS.md` 与 `ZCodeX/AGENTS.md` 的要点，加上这个项目特有的坑：

- **禁止自动提交**：改动完成后由用户明确指示才 `git commit`；不主动 `git add` / `git commit` / `git push`。
- **文档只写现状**：`specs/**` 与 README 不写版本沿革、变更记录、修复 / 删除历史、真机验证日志；日期只用来标注当前结论的实测环境。
- **先 spec 后代码**：新增 / 修改行为先写 `specs/ohos-port/`，spec 与代码同一笔提交。
- **平台判断统一走 `isOhosRuntime()`**：不裸比 `"openharmony"` 字符串，不在 OHOS 适配面直接读 `process.platform` 做分支。
- **新增测试登记 `scripts/engineering-test-files.json`**；**新文件落 unmanaged module 时加 `architecture-policy.yaml` 例外**（例外与实际文件一一对应）。
- **不要驱动用户的 HiShell 或任何系统终端**：只允许 CDP 驱动 ZCodeX 应用内终端 + `hdc shell` 只读。越界往 HiShell 打字属于禁止操作。
- **设备纪律**：不 `hdc smode`；不删设备上既有文件；不读凭据 / 私钥 / 密码；`file send` 只发到 `/data/local/tmp`。
- **设备上的遗留状态**：设备上有一条卡住的构建链（pid 链 `51560→51564→51707→51717`，app uid），`hdc shell` 杀不了；`/data/local/tmp/zcodextestprobe5/` 下有三个探针文件待删（`probe.cjs` / `probe1.sh` / `probe2.sh`）。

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

`pnpm fmt:check` 全仓基线不合规（约 1609 个文件）；本批改动的文件本身格式合规。

### 真机验证的可用配方

- **CDP 驱动真机页面**：9229 给 renderer，9330 给 main inspector；元素枚举、求值、点击走 `packages/desktop/scripts/ohos-device-cdp.ts`。
- **uitest / snapshot_display**：调试自建应用时在 `hdc shell` 里用；产品级控制只走 CUA。
- **file recv 用序列号目标**：让目标应用把产物写到设备全局可读路径 `/data/local/tmp`，再 `hdc -t "$ZCODE_HDC_TARGET" file recv /data/local/tmp/<file> <本地路径>`（`file` 子命令只有 `send` / `recv` 加两个位置参数，没有 `-b`）。
- **uitest 豁免**只对自己的工程包名有效。
