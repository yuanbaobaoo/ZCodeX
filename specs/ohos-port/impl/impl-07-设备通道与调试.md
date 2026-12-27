# impl-07 设备通道与调试

> 状态：已实现 · 随包 `hdc-direct` + 内置 `ohos-dev` skill；zcode 自身子进程的 `hdc` 统一转发到它

设备调试走 **CLI**：Agent 在 Bash 里用 `hdc` 或 `hdc-direct`（等价），`bm`/`aa` 经 `shell` 执行。两者最终都落在随包
`hdc-direct`（纯 JS，TCP 直连设备 `hdcd`），不依赖用户安装 CLT，也不要求本地 hdc server。应用内**没有**
`ohos_hdc` 工具，也没有提示词工具段。

## 为什么由应用提供 `hdc`

- 官方 `hdc` 是 client/server：客户端先连本地 server，server 再转发到设备。沙箱内 server
  起不来：设备侧私钥路径 `/data/service/el2/public/hdc_service/hdc_public_key.pem` 打开失败，
  hdc 自选的 UDS 路径 `/data/hdc/hdc_huks/hdc_credential.socket` bind 失败（`ret:-13`）；沙箱的
  AF_UNIX bind 能力本身具备。设备侧 hdc 又是 HiShell 裁剪版（`-m`/`-s` 均报
  `Unsupport option`），所以官方客户端在应用内的 `list targets` / `shell` 是空输出且退出码 0
  （实测环境 HarmonyOS 7.0.0.130 / HAD-W32）。补齐可读私钥与可写 UDS 路径后能否列出设备未验证。
- 而 `$ZCODE_HDC_TARGET`（`127.0.0.1:<persist.hdc.port>`）就是设备端 `hdcd` 的 TCP
  端口，本身可达。`hdc-direct` 直连这个端口，因此 `list targets` / `shell` / `file` /
  `install` 在沙箱内可用。
- 统一入口：只要随包资产可用，zcode 自身子进程（host、Agent Bash、MCP、脚本、应用内交互终端）
  里的 `hdc` 与 `hdc-direct` 都等于随包客户端。Agent Bash 与应用内终端是
  同一条路径：Agent Bash 的 `SHELL` 是终端 broker exec 通道的虚拟 shell 标识
  （`ZCODE_OHOS_AGENT_SHELL=ohos-broker-zsh`），agent 在自己线程内把这个标识的 `spawn` 拦截成
  exec 通道的 TCP 客户端，broker 用 `/usr/bin/zsh -ilc`
  执行并套用 ZDOTDIR 垫片，桥目录由垫片在用户 rc 之后前置到 `PATH` 最前（见「应用内终端的 PATH
  钉扎」）。应用外的用户 shell 不在应用 PATH 上，仍用自己安装的 `hdc`。
- 取舍：`hdc-direct` 是协议实现，需要跟随 hdc 版本维护；但它是让「开发 → 装机 → 调试」
  在应用内闭环的路径。

## 使用面

| 使用面       | 入口                                        | 说明                                                                                                              |
| ------------ | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Agent Bash   | `hdc` / `hdc-direct`                        | 二者等价（桥目录 `hdc` 转发到 `hdc-direct`）：`list targets`、`-t <target> shell …`、`file send\|recv`、`install` |
| 应用内终端   | `hdc` / `hdc-direct`                        | ZDOTDIR 垫片在用户 rc 之后前置桥目录，裸 `hdc` 与 `hdc-direct` 都命中随包客户端                                   |
| 设备侧管理   | `hdc shell "bm …"`、`hdc shell "aa …"`      | 安装、卸载、查询、启停都由设备侧命令完成                                                                          |
| 开发自测豁免 | `hdc shell "uitest …"` / `snapshot_display` | 仅调试本工作区构建的应用（不变量 1 的豁免，见 [impl-11](impl-11-平台适配治理与不变量.md)）                        |

## host 注入（唯一 owner：`packages/services/src/ohos/ohosUserShellEnv.ts`）

host 启动时对 `process.env` 做以下注入，agent 与其 Bash 子进程继承：

| 变量               | 值                                                                        | 缺失时                                                   |
| ------------------ | ------------------------------------------------------------------------- | -------------------------------------------------------- |
| `ZCODE_HDC_TARGET` | `127.0.0.1:<persist.hdc.port>`                                            | 不注入，Skill 让 Agent 自己 `param get persist.hdc.port` |
| `PATH`             | 前置桥目录 `~/.zcode/bridge/bin`（`hdc`、`hdc-direct` 与 `ssh`/`scp` wrapper） | 保持原 PATH                                              |
| `HDC_KEY_DIR`      | `<数据目录>/bridge/hdc`                                                   | 由启动器自行导出                                         |

用户环境变量（含 `DEVECO_CLI_CLT_PATH` 等 CLT 变量）经登录 shell 快照直通，应用不改写；
CLT 变量与 `devecocli` 的事实见内置 skill `ohos-dev`。

- 门禁：`ensureOhosHdcDirectLauncher` 成功（桥目录可写）且 `ZCODE_OHOS_HDC_BRIDGE` 未关闭。
  关闭时不生成启动器并清理既有产物，`hdc` 回到用户环境的客户端。
- 端口来源：`param get persist.hdc.port`，host 启动时解析一次；失败不阻断启动。解析逻辑
  是纯函数 `resolveOhosHdcTarget`，由 `packages/services/test/ohosHdcTarget.test.ts` 钉住。
- 不在 PATH 里前置 toolchains：host 启动早于 home 可读时 `existsSync` 会失败，Agent 里裸 `hdc` 报 127；桥目录启动器绕开该时序。
- Agent runtime 的最终 PATH 按「应用自有目录 → 工具目录 → 其余目录」排序（[impl-03](impl-03-运行时与终端.md) §23）：应用自有目录含随包桥目录与预装工具 binDir（可能为空），恒排在用户目录之前；桥目录因此是终端与 Agent Bash 里 `hdc` / `hdc-direct` / `ssh` / `scp` 的命中来源。

## 应用内终端的 PATH 钉扎（ZDOTDIR 垫片）

终端 broker 以 `/usr/bin/zsh -il`（交互）与 `-ilc`（Agent Bash exec）启动，用户 rc 会按自己的
顺序重算 `PATH`（实测真实 CLT 的 `sdk/default/openharmony/toolchains` 排第一、桥目录排第 9），
裸 `hdc` 命中用户自己的客户端，在沙箱内 `list targets` 为空。垫片在用户启动文件跑完之后把桥目录
前置到 `PATH` 最前：不改用户 rc、不改 broker 的登录 shell 语义，删掉后下次启动重建。

- 位置：应用沙箱 `/data/storage/el2/base/files/zcode-terminal/zdotdir/`（与 broker 端口文件
  同级），main 在 attach broker 时按当前 `<realHome>/.zcode/bridge/bin` 重建，内容一致时不重写。
- 触发：main 把目录经 `ZCODE_OHOS_TERMINAL_ZDOTDIR` 交给 broker 进程；broker 在 exec（`-ilc`）
  与交互（`-il`）两处 spawn 的 env 里设 `ZDOTDIR=<垫片>` 与
  `ZCODE_OHOS_REAL_ZDOTDIR=<原始 ZDOTDIR，没有则 $HOME>`。broker 的 `SHELL` 仍是系统
  `/usr/bin/zsh`。
- 为什么必须逐文件接力：zsh 每读一个启动文件都重新取 `ZDOTDIR`。垫片 `.zshenv` 一旦把
  `ZDOTDIR` 改成用户目录，后续 `.zprofile`/`.zshrc`/`.zlogin` 就全部从用户目录读，垫片里靠后
  的文件永远不执行。所以四个垫片文件各自做同一套接力：把 `ZDOTDIR` 指回用户当前值 → source
  用户同名文件（存在才 source）→ 用 `ZCODE_OHOS_USER_ZDOTDIR` 记下用户 rc 留下的值 → 把
  `ZDOTDIR` 指回垫片目录，让 zsh 接着读垫片的下一个文件。用户 rc 改 `ZDOTDIR` 时后续垫片文件
  跟随新值，取消时回退 `$HOME`。
- 收尾在 `.zlogin`（登录 shell 的最后一个启动文件，`-il` 与 `-ilc` 都会读）：source 用户
  `.zlogin` 之后把桥目录去重并前置到 `PATH` 最前，再把 `ZDOTDIR` 还原成用户 rc 留下的值，
  最后 `unset` 三个辅助变量。用户 rc 的 `PATH` 条目、`alias` 与导出变量原样保留。
- 影响面：桥目录前置后，终端里的 `hdc`、`hdc-direct`、`ssh`、`scp` 全部命中
  应用生成的启动器，与 host / Agent Bash 的语义一致；`hdc` 与 `hdc-direct` 都是随包客户端。
- 开关与降级：`ZCODE_OHOS_TERMINAL_PATH_PIN`（`0`/`off`/`false`/`native`/`disabled` 关闭，
  默认开启）。桥目录不存在、垫片目录不可写或开关关闭时不设 `ZDOTDIR`，终端保持用户 rc 的原样
  `PATH`，启动不受影响。
- 四个垫片文件都带 `ZCodeX 生成` 标记，可安全删除，下次启动重建。

## 桥目录产物

桥目录 `~/.zcode/bridge/` 下只有应用生成的东西，全部幂等、每次启动按当前环境重建，
目录不可写时安静跳过、不阻断启动。

| 路径             | 内容                                                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bin/hdc-direct` | 导出 `HDC_KEY_DIR`，用 PATH 里的 `node` 执行 `$ZCODE_BUNDLED_RESOURCE_DIR/node-runtime/hdc-direct/dist/src/cli.js`；缺 node 或随包资产时报原因退出 127 |
| `bin/hdc`        | 导出同一个 `HDC_KEY_DIR` 后 `exec <桥目录>/hdc-direct "$@"`                                                                                            |
| `hdc/`           | hdc-direct 的密钥与设备记录（`hdckey`、`hdckey.pub`、`hdc-direct-targets.json`）                                                                       |

`bin/hdc` 与 `bin/hdc-direct` 同门禁：随包客户端不可用时两者都不生成，Agent 看到的
`hdc` 就是用户环境的那个。

- 应用生成的启动器（`bin/hdc`、`bin/hdc-direct`）首行带 `ZCodeX 生成`
  标记。清理时按 `ZCodeX 生成` 与 `zcode-ohos 生成` 两种标记识别：带其一即视为应用生成物
  并删除，不带标记的一律保留。
- 桥目录里带生成标记的 `bin/devecocli`、`devecocli-clt/`、`toolchain-sign-state.json`
  与按名清理的 `bin/devecocli-selfsign-repair` 在每次启动时删除：它们是应用在自己数据根里的
  自产文件，用户放进桥目录的同名文件（不带生成标记）不受影响。

### `devecocli` 与 CLT

应用不包装、不重配置用户安装的 `devecocli`：`command -v devecocli` 命中用户自己的那份，
CLT 变量按登录 shell 快照直通。devecocli 只认 `COMMAND_LINE_TOOL_PATH`、按 `$HOME` 解析
凭据与签名材料、设备子命令在沙箱内够不到设备——这些事实与用法（含真实 HOME 与 CLT 变量的
取值配方）只写在内置 skill `ohos-dev`，应用代码不承载。

## 随包资产与打包

- 依赖：`packages/desktop/package.json` 的 `hdc-direct`（固定 tgz URL）。
- staging：`packages/desktop/scripts/bundled-hdc-direct-assets.ts`，由 `prepare-agent-node-bundle.mjs` 的
  `stageBundledHdcDirectRuntime()` 复制到 `bundled-agents/linux-arm64/glm/node-runtime/hdc-direct/`。
- 硬性校验：`bundle-ohos.ts` 在 packaging 阶段校验入口存在，缺失时失败，不产出「能装但
  装不了应用」的 HAP。开关 `ZCODE_OHOS_HDC_BRIDGE=0` 时跳过（仅排障用）。

## 首次使用

`hdc` 首次运行生成密钥 `~/.zcode/bridge/hdc/hdckey(.pub)`（`HDC_KEY_DIR`），设备弹一次「允许调试」对话框；
用户点允许后后续命令直接可用。密钥丢失/重装会再弹一次。

## 环境检查（写进内置 Skill）

设备客户端（`hdc` / `hdc-direct`）是硬性要求；`node` 是用户环境里的普通命令，只有随包启动器
执行客户端时需要；`devecocli` 是可选项。ZCodeX 自身跑在应用内嵌 Node 上，不需要用户环境里
的任何工具。

```sh
command -v node || echo OPTIONAL-MISSING:node
command -v hdc  || echo MISSING:hdc
command -v devecocli || echo OPTIONAL-MISSING:devecocli
```

- 缺设备客户端（或它要的 `node`）：停下、报告缺失项、让用户补；不猜绝对路径、不继续硬写工程。
- `devecocli` 是可选项：用户可用 node/npm 安装，或直接用 `hvigorw` 构建。
- 签名材料是最常见的卡点：`devecocli auth status` 不是已登录态时先问用户要华为签名材料，
  不要用构建失败去发现这件事。

## SDK 自动发现（skill 内三级降级）

1. **扫 `PATH`**：对每个 PATH 目录及其上 1–3 级检查 `sdk/default/openharmony`；
   并先看 `DEVECO_CLI_CLT_PATH` / `COMMAND_LINE_TOOL_PATH` / `DEVECO_SDK_HOME` 提示。
2. **按可执行文件反推**：取 `hdc` / `hvigorw` / `ohpm` 的 `realpath`，剥离
   `/sdk/default/openharmony/...` 后缀，或向上最多 6 级找 SDK 根。
3. **问用户**：把 SDK 路径要过来，用 `OHOS_SDK=<path>`（hvigor 另需
   `DEVECO_SDK_HOME=$OHOS_SDK/sdk`）重跑构建。绝不编造路径。

这条策略降低 CLT 的硬依赖：CLT、DevEco Studio、brew、npm、手工解包都只是"用户提供
SDK 的方式"，Skill 负责发现而不是要求某一种安装。

## 内置 Skill

`apps/zcode-cli/packages/bundled-skills/skills/ohos-dev/SKILL.md` 是设备调试的唯一提示词
来源，随包内置、`priority: 1_000_000`、system scope。覆盖：

1. 环境检查与双端事实：`node` 只是设备客户端启动器的普通依赖，ZCodeX 自身不用用户的 node；
   `devecocli` 直用用户安装的那份（CLT 变量、HOME 与设备子命令沙箱限制的事实，skill 是唯一出处），
   含签名材料可用性（`devecocli auth status`、本机 `~/.ohos/config` 的 p12 密码不可复原）。
2. TCP/目标写法：优先 `-t "$ZCODE_HDC_TARGET"`；`hdc tconn 127.0.0.1:$(param get persist.hdc.port)`。
3. `bm`/`aa` 配方：`hdc install <hap> --launch <bundle> EntryAbility`（install 不接受 `-r`，
   内部固定 `bm install -p <remote> -r -d`）、`hdc shell "bm dump -n <bundle>"`、
   `hdc shell "aa start -a EntryAbility -b <bundle>"`、`force-stop`、`hilog`。
4. UI 调试整条命令：`uitest dumpLayout` + `file recv`、`snapshot_display` + `file recv`，
   并区分设备侧 `/data/local/tmp` 与应用 shell 里的同名目录。
5. 工具链 ELF 的签名闸门：按安装形态分域的闸门事实与处理方式；是否处理由 agent 自行判断，
   具体知识只在本 skill。
6. 失败模式：`hdc: not found`、键未授权、端口漂移、CLT 变量导致的 devecocli 报错的判定与处理；
   含**无错误码的静默失败**（devecocli 登录拉不起浏览器、后台任务挂起无输出）与 hvigor `00303312`。
7. 权限边界：`install`/`bm`/`aa force-stop` 属破坏性操作，先确认目标；写工具链目录、补造或改写 SDK
   元数据、覆盖用户已有安装（`npm install -g --force`）、放开安装脚本（`--allow-scripts`）必须先问用户。
8. 停下与上报：同一命令或同一类错误连续失败 2 次、报错指向环境而非工程代码、连续多次工具调用没有
   新的用户可见进展时，Agent 停下并报告原始命令与报错，不自造绕行方案。

## hdc-direct 认证状态机（0.3.2）

daemon 在公钥已受信任时，提交公钥后**直接返回 `AUTH_OK`（4）**，既不下发签名挑战，也不发收尾 `CHANNEL_CLOSE`；pubkey 阶段收到 OK 即视为认证完成。签名路径的收尾 CLOSE 用可选短等待。

本仓库依赖 **v0.3.2** tgz（`packages/desktop/package.json`）；回归测试覆盖伪造已信任公钥的 daemon。

## 失败模式

| 症状                                                                              | 原因                                                                                                                                              | 处理                                                                                                                                |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `hdc: not found` / 127                                                            | 桥目录启动器未生成（桥目录不可写、`ZCODE_OHOS_HDC_BRIDGE` 关闭）                                                                                  | 检查 `~/.zcode/bridge/bin/hdc`；确认随包资产存在                                                                                    |
| `hdc-direct: bundled runtime missing`                                             | 打包未 stage hdc-direct                                                                                                                           | 用完整 agent bundle 打包（不要 `--skip-agent`）                                                                                     |
| `hdc list targets` 空                                                             | 未传 target 或设备端 hdcd 未监听                                                                                                                  | `echo $ZCODE_HDC_TARGET`；`hdc -t "$ZCODE_HDC_TARGET" list targets`                                                                 |
| 首次 `hdc` 弹「允许调试」                                                         | 新密钥需要授权                                                                                                                                    | 让用户点允许；密钥在 `~/.zcode/bridge/hdc/hdckey`                                                                                   |
| `[Fail]` 连接超时                                                                 | 端口漂移或无线调试关闭                                                                                                                            | 重新读 `persist.hdc.port`；`hdc tconn` 重连                                                                                         |
| 安装成功但启动失败                                                                | bundle/ability 写错或签名不符                                                                                                                     | `bm dump -n <bundle>` 核对；`aa start` 看返回码                                                                                     |
| `devecocli device list` 报 `No active devices.`                                   | 设备子命令调真实 hdc 客户端，需要 hdc server，应用沙箱起不了 server（CLT 变量事实见内置 skill）                                                   | 设备操作改走随包 `hdc`/`hdc-direct`；不要在应用内自建 hdc server                                                                    |
| `COMMAND_LINE_TOOL_PATH is invalid: … missing required: node, ohpm, hvigor.`      | CLT 变量指向非 CLT 根（例如只含版本号的目录）                                                                                                     | 让 `COMMAND_LINE_TOOL_PATH` 指向完整的真实 CLT 根（取值配方见内置 skill）                                                           |
| `Unsafe toolchain path: node resolves outside the toolchain root`                 | 变量指向的根里有路径 realpath 落到根外（指向了拷贝，或根不完整）                                                                                  | 核对变量指向用户真实 CLT 根；不改用户环境迁就变量                                                                                   |
| 终端裸 `hdc` 列不出设备                                                           | 垫片未生成（沙箱目录不可写、开关关闭），终端 PATH 里没有桥目录                                                                                    | 看 main 日志 `zdotdir=`；临时用桥目录 `hdc` 绝对路径                                                                                |
| `devecocli auth login` 打印登录链接后 `Error: Login failed`                       | 设备侧拉不起浏览器（devecocli 自身行为，没有可判读的错误码）                                                                                      | 把完整链接原样交给用户并说明必须在运行 devecocli 的这台机器打开（链接带本地回调端口）；需要时重新 `auth login` 取新链接；不搁置登录 |
| 命令没报错但结果不对（退出 0、输出为空、后台任务挂起）                            | 静默失败：后台任务还在跑、输出落在任务输出文件、路径落空                                                                                          | 先确认后台任务状态并读它的输出；超时就按失败处理并报告，不无限等待                                                                  |
| `00303312 Cannot find the corresponding SDK version under the specified SDK path` | hvigor 扫描 SDK 元数据后组件数为 0：`sdk/default/sdk-pkg.json` 或组件级 `oh-uni-package.json` 解析失败（缺 `data` 包装、`apiVersion` 不是字符串） | 先 `cat` 这两类文件核对格式；不往目录布局或版本号目录方向排查，不自造 SDK 布局；修元数据或换 CLT 属于用户环境，报告并停下           |

## 验收场景

1. Agent 会话里 `hdc -t "$ZCODE_HDC_TARGET" list targets` 与 `hdc-direct … list targets` 输出一致。
2. `hdc install <hap> --launch <bundle> EntryAbility` 装机、`hdc shell "aa start …"` 拉起、
   `hdc shell "hilog …"` 看日志。
3. 桥目录 `bin/` 里只有 `hdc`、`hdc-direct`（以及 `ssh` 配置存在时的 `ssh`/`scp` wrapper）；
   用户放进桥目录的不带生成标记的同名文件不被清理。
4. `devecocli create` 识别真实 API level（实测环境 API 26；CLT 变量与 HOME 的取值配方见内置 skill）。
5. `devecocli build` 走完 hvigor（实测 33 tasks，BUILD SUCCESSFUL）。
6. 缺设备客户端所需的 `node` 时，Agent 停下报告缺失项，不写工程代码；`devecocli` 缺失按可选项处理，说明并给出 `hvigorw` 等替代。
7. 随包 hdc-direct 缺失时打包失败，不产出半成品 HAP。
8. `ZCODE_OHOS_HDC_BRIDGE=0` 时不生成启动器，`hdc` 回落到用户环境的客户端。
9. 应用内终端里裸 `hdc list targets` 列出设备（ZDOTDIR 垫片把桥目录前置到 PATH 最前）。
10. Agent Bash 里裸 `hdc list targets` 同样列出设备（broker exec 通道的 `zsh -ilc` + ZDOTDIR 垫片）。
11. `devecocli auth login` 拉不起浏览器时，Agent 把完整链接原样交给用户并说明必须在本机打开，不搁置登录这条线。
12. hvigor 报 `00303312` 时，Agent 先核对 `sdk/default/sdk-pkg.json` 与组件级 `oh-uni-package.json` 的格式，不按布局方向排查、不自造 SDK 布局。
13. 同一命令或同一类错误连续失败 2 次，或需要写工具链目录、覆盖用户已有安装时，Agent 停下并报告原始命令与报错。

## 调试与排查

### 症状速查

| 症状                                       | 根因                                                         | 处置                                                         |
| ------------------------------------------ | ------------------------------------------------------------ | ------------------------------------------------------------ |
| `hdc` 无 target / 端口漂移                 | `persist.hdc.port` 可能变化；hdcd 也可能仍在 `0.0.0.0:46273` | 重读 `param get persist.hdc.port`；skill 里给了 `tconn` 配方 |
| Agent Bash 读不到 `/data/local/tmp` 的文件 | 应用沙箱的 `/data/local/tmp` 是独立空目录                    | 走工作区路径或直接贴命令文本                                 |
| `devecocli log` 报找不到工具链             | CLT 变量缺失、指向不完整的根，或 HOME 不在真实 home          | 按 skill 的取值配方补 `COMMAND_LINE_TOOL_PATH` 与 `HOME`     |
| 应用内终端裸 `hdc` 列不出设备              | ZDOTDIR 垫片没生成（桥目录不可写、开关关闭）                 | 看 main 日志 `zdotdir=`；或用桥目录绝对路径                  |

### 取证命令

开发机（宿主）的 CLT 与真机的应用内命令不通用：宿主上需要 `DEVECO_CLI_CLT_PATH`；应用内
不注入 CLT 变量（用户环境经登录快照直通），devecocli 在应用内的用法见内置 skill `ohos-dev`。

```bash
export DEVECO_CLI_CLT_PATH=/Users/Shared/local/ohos/command-line-tools_26.0.0_Release

# hdc 的设备与 shell（开发机走真实 CLT；应用内 Agent Bash 的 hdc/hdc-direct 等价）
hdc list targets
hdc -t "$ZCODE_HDC_TARGET" shell id

# 应用 hilog（含 main/host 转发；dev 包名）
devecocli log --bundle-name io.github.yuanbaobaoo.zcodex.dev --from 2m

# 系统事件（MMI、ability、SELinux）；缓冲区有限，重启即丢
hdc shell "hilog -x"
```

Windows 宿主（Git Bash）的 hdc 与 POSIX 不同：

```bash
hdc tconn <ip:port>                     # hdc server 不保持 TCP target，先连
hdc -t <ip:port> shell id               # 命令统一带 -t <ip:port>
MSYS_NO_PATHCONV=1 hdc -t <ip:port> file send <本地文件> /storage/media/100/local/files/Docs/Download/<名称>
```

- `file send` / `file recv` 的路径会被 MSYS 改写，命令前加 `MSYS_NO_PATHCONV=1`。
- 用户 Downloads（`/storage/Users/currentUser/Download/…`）经 hdc 落在其物理路径
  `/storage/media/100/local/files/Docs/Download/…`；`hdc shell` 解析不了 `/storage/Users/currentUser`
  （推送待安装的 `.app` 用这条路径，装机流程见 [impl-01](impl-01-构建与打包.md)「设备类型与本地安装」）。

### UI 注入注意

中文 IME 会吞 ASCII；`uitest uiInput` 长文本容易截断（要分段输入）；组合键到不了 Electron；清空用循环 `keyEvent 2055`；`snapshot_display` 出来是 3120×2080，分析图缩放后要按比例换算坐标。

## 相关

- 运行时与终端：[impl-03](./impl-03-运行时与终端.md)
- 本机电脑控制：[impl-06](./impl-06-本机电脑控制.md)
- 治理与不变量：[impl-11](./impl-11-平台适配治理与不变量.md)
