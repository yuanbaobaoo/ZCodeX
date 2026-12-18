# impl-07 设备通道与调试

> 状态：已实现 · 随包 `hdc-direct` + 内置 `ohos-dev` skill；zcode 自身子进程的 `hdc` 统一转发到它

设备调试走 **CLI**：Agent 在 Bash 里用 `hdc` 或 `hdc-direct`（等价），`bm`/`aa` 经 `shell` 执行。两者最终都落在随包
`hdc-direct`（纯 JS，TCP 直连设备 `hdcd`），不依赖用户安装 CLT，也不要求本地 hdc server。应用内**没有**
`ohos_hdc` 工具，也没有提示词工具段。

## 为什么由应用提供 `hdc`

- 官方 `hdc` 是 client/server：客户端先连本地 server，server 再转发到设备。沙箱起不了
  server（HAP 禁止 AF_UNIX bind），设备侧 hdc 又是 HiShell 裁剪版（`-m`/`-s` 均报
  `Unsupport option`），所以官方客户端在应用内必然 `ConnectUds … status:-2`、`list targets` 空输出。
- 而 `$ZCODE_HDC_TARGET`（`127.0.0.1:<persist.hdc.port>`）就是设备端 `hdcd` 的 TCP
  端口，本身可达。`hdc-direct` 直连这个端口，因此 `list targets` / `shell` / `file` /
  `install` 在沙箱内可用。
- 统一入口：只要随包资产可用，zcode 自身子进程（host、Agent Bash、MCP、脚本、应用内交互终端、
  `hvigor`、`devecocli`）里的 `hdc` 与 `hdc-direct` 都等于随包客户端。Agent Bash 成立的原因是
  执行适配器的 shell-init 快照 source 完用户 rc 之后重新 `export PATH='<宿主 PATH>'`，而宿主
  PATH 已前置桥目录；应用内终端靠 ZDOTDIR 垫片在用户 rc 之后前置桥目录（见「应用内终端的 PATH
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

| 变量                     | 值                                                                   | 缺失时                                                   |
| ------------------------ | -------------------------------------------------------------------- | -------------------------------------------------------- |
| `ZCODE_HDC_TARGET`       | `127.0.0.1:<persist.hdc.port>`                                       | 不注入，Skill 让 Agent 自己 `param get persist.hdc.port` |
| `PATH`                   | 前置桥目录 `~/.zcode/bridge/bin`（`hdc`、`hdc-direct`、`devecocli`） | 保持原 PATH                                              |
| `HDC_KEY_DIR`            | `<数据目录>/bridge/hdc`                                              | 由启动器自行导出                                         |
| `DEVECO_CLI_CLT_PATH`    | 用户已有的真实 CLT 根（`??=`，不覆盖）                               | 不注入                                                   |
| `COMMAND_LINE_TOOL_PATH` | 缺省时从 `DEVECO_CLI_CLT_PATH` 补齐（devecocli 只认前者）            | 不注入                                                   |

- 门禁：`ensureOhosHdcDirectLauncher` 成功（桥目录可写）且 `ZCODE_OHOS_HDC_BRIDGE` 未关闭。
  关闭时不生成启动器并清理既有产物，`hdc` 回到用户环境的客户端。
- 端口来源：`param get persist.hdc.port`，host 启动时解析一次；失败不阻断启动。解析逻辑
  是纯函数 `resolveOhosHdcTarget`，由 `packages/services/test/ohosHdcTarget.test.ts` 钉住。
- 不在 PATH 里前置 toolchains：host 启动早于 home 可读时 `existsSync` 会失败，Agent 里裸 `hdc` 报 127；桥目录启动器绕开该时序。

## 应用内终端的 PATH 钉扎（ZDOTDIR 垫片）

终端 broker 以 `/usr/bin/zsh -il`（交互）与 `-ilc`（Agent Bash exec）启动，用户 rc 会按自己的
顺序重算 `PATH`（实测真实 CLT 的 `sdk/default/openharmony/toolchains` 排第一、桥目录排第 9），
裸 `hdc` 命中用户自己的客户端，在沙箱内 `list targets` 为空。垫片在用户启动文件跑完之后把桥目录
前置到 `PATH` 最前：不改用户 rc、不改 broker 的登录 shell 语义，删掉后下次启动重建。

- 位置：应用沙箱 `/data/storage/el2/base/files/zcode-terminal/zdotdir/`（与 broker wrapper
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
- 影响面：桥目录前置后，终端里的 `hdc`、`hdc-direct`、`devecocli`、`ssh`、`scp` 全部命中
  应用生成的启动器，与 host / Agent Bash 的语义一致；`hdc` 与 `hdc-direct` 都是随包客户端。
- 开关与降级：`ZCODE_OHOS_TERMINAL_PATH_PIN`（`0`/`off`/`false`/`native`/`disabled` 关闭，
  默认开启）。桥目录不存在、垫片目录不可写或开关关闭时不设 `ZDOTDIR`，终端保持用户 rc 的原样
  `PATH`，启动不受影响。
- 四个垫片文件都带 `zcode-ohos 生成` 标记，可安全删除，下次启动重建。

## 桥目录产物

桥目录 `~/.zcode/bridge/` 下只有应用生成的东西，全部幂等、每次启动按当前环境重建，
目录不可写时安静跳过、不阻断启动。

| 路径             | 内容                                                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bin/hdc-direct` | 导出 `HDC_KEY_DIR`，用 PATH 里的 `node` 执行 `$ZCODE_BUNDLED_RESOURCE_DIR/node-runtime/hdc-direct/dist/src/cli.js`；缺 node 或随包资产时报原因退出 127 |
| `bin/hdc`        | 导出同一个 `HDC_KEY_DIR` 后 `exec <桥目录>/hdc-direct "$@"`                                                                                            |
| `bin/devecocli`  | 在 PATH 上找到真实的 devecocli（跳过桥目录自身），把 CLT 变量指向镜像根后执行                                                                          |
| `hdc/`           | hdc-direct 的密钥与设备记录（`hdckey`、`hdckey.pub`、`hdc-direct-targets.json`）                                                                       |
| `devecocli-clt/` | 真实 CLT 的镜像根：`node`/`ohpm`/`hvigor` 的被校验文件真实物化，`toolchains/hdc` 转发到随包客户端                                                      |

`bin/hdc` 与 `bin/hdc-direct` 同门禁：随包客户端不可用时两者都不生成，Agent 看到的
`hdc` 就是用户环境的那个。

### 镜像 CLT 根（`bridge/devecocli-clt/`）

真实 CLT 根取自用户环境的 `COMMAND_LINE_TOOL_PATH` / `DEVECO_CLI_CLT_PATH`；取不到、与镜像根
同一个路径、`sdk/default/openharmony` 不可读，或缺少下面三个被校验文件时不生成镜像根，
并清掉应用生成的 `bin/devecocli` 启动器与镜像根，devecocli 回落用户原环境（`bin/hdc`、
`bin/hdc-direct` 与密钥目录不受影响）。

devecocli 1.3.10 只认 `COMMAND_LINE_TOOL_PATH`（`DEVECO_CLI_CLT_PATH` 在设备平台分支不生效），
先做存在性检查（缺项报 `… — missing required: node, ohpm, hvigor.`），再做包含性校验。被校验的
5 条路径：

| 校验项   | 路径                                            |
| -------- | ----------------------------------------------- |
| `node`   | `<root>/node/bin/node`                          |
| `ohpm`   | `<root>/ohpm/bin/pm-cli.js`                     |
| `hvigor` | `<root>/hvigor/bin/hvigorw.js`                  |
| `sdk`    | `<root>/sdk`                                    |
| `hdc`    | `<root>/sdk/default/openharmony/toolchains/hdc` |

判定是 realpath 落在工具链根的 realpath 之内，不禁止符号链接；越界报
`Unsafe toolchain path: <name> resolves outside the toolchain root`。`clangd` / `ace-server` /
`codelinter` / `version.txt` 不校验，`java` 只在 `includeJava=true` 时校验（设备分支不校验），
没有任何环境变量或参数能跳过校验。因此镜像里这 5 条路径必须是真实对象：

| 位置                                                           | 形态                                                                                                                                                               |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `node`、`node/bin`、`ohpm`、`ohpm/bin`、`hvigor`、`hvigor/bin` | 真实目录（链接会让 realpath 落回真实 CLT）                                                                                                                         |
| `node/bin/node`                                                | 包装脚本：`exec <真实 CLT>/node/bin/node "$@"`（可执行）                                                                                                           |
| `ohpm/bin/pm-cli.js`、`hvigor/bin/hvigorw.js`                  | 与真实 CLT 逐字节相同的拷贝                                                                                                                                        |
| 上述目录里的其余条目                                           | 指向真实 CLT 的符号链接（`ohpm/lib`、`ohpm/node_modules`、`node/lib`、`node/include`、`node/share`、`node/bin/npm`、`hvigor/hvigor`、`hvigor/hvigor-ohos-plugin`） |
| 顶层其余条目（本机为 `ace-server`、`clangd`、`codelinter`）    | 指向真实 CLT 的符号链接                                                                                                                                            |
| `sdk` → `default` → `openharmony` → `toolchains`               | 真实目录（devecocli 会 realpath，用链接会落回真实 CLT 的 toolchains）                                                                                              |
| 每一层里除下一跳以外的条目                                     | 指向真实 CLT 的符号链接（含 `sdk/default/sdk-pkg.json`、`toolchains/oh-uni-package.json`）                                                                         |
| `toolchains/hdc`                                               | 转发器：`exec <桥目录>/hdc-direct "$@"`                                                                                                                            |

- 物化范围只到被校验的三个文件：整棵拷贝是 610 MB（真实 `node` 219 MB、`ohpm` 107 MB、
  `hvigor` 284 MB），物化后新增的拷贝约 1.2 MB（`hvigorw.js` 1.18 MB + `pm-cli.js` 47 B）。
- 调用方式：devecocli 用 `<root>/node/bin/node` 执行 `<root>/hvigor/bin/hvigorw.js` 或
  `<root>/ohpm/bin/pm-cli.js`，hdc 直接调 `<root>/sdk/default/openharmony/toolchains/hdc`——
  都是绝对路径，不走 PATH，也没有覆盖项。`pm-cli.js` 的 `require('../lib/index.js')` 靠
  `ohpm/lib` 这条链接解析；`hvigorw.js` 是 CJS 单文件 bundle，不读兄弟目录。
- 版本号与 apiVersion 全部来自链接的真实文件（`sdk/default/sdk-pkg.json`、
  `toolchains/oh-uni-package.json`）；真实 CLT 顶层没有 `version.txt`。真实 CLT 升级后镜像
  自动跟随，代码里没有版本常量。
- 重建时按真实 CLT 的条目集合同步：缺的补链接、多出来的条目清掉；被拷贝文件内容变化时重新拷贝，
  包装脚本里的真实路径变化时重写，内容一致时不重写。镜像在 host 启动时按当时的真实 CLT 重建，
  真实 CLT 升级后要重启应用。

## `devecocli` 与镜像 CLT 根

devecocli 不读 PATH：它只从 `COMMAND_LINE_TOOL_PATH` 推导 `<clt>/sdk/default/openharmony/toolchains/hdc`，
不读 `DEVECO_CLI_CLT_PATH`。CLT 根的形状直接决定设备命令能不能用（HAD-W32 / HarmonyOS 7 / API 26）：

| `COMMAND_LINE_TOOL_PATH` 指向         | `devecocli device list` 结果                                                 |
| ------------------------------------- | ---------------------------------------------------------------------------- |
| 真实 CLT 根                           | `No active devices.`（官方 hdc 是 client/server，沙箱起不了 server）         |
| 只有版本号的骨架根                    | `COMMAND_LINE_TOOL_PATH is invalid: … missing required: node, ohpm, hvigor.` |
| 镜像根（被校验文件物化 + 转发器 hdc） | 设备命令走随包客户端（验收场景 3）                                           |

所以 `bin/devecocli` 对**所有**子命令都把 `COMMAND_LINE_TOOL_PATH` 与 `DEVECO_CLI_CLT_PATH`
指向镜像根：镜像根与真实 CLT 同步，`build/create/signature/auth/log/device/ui` 都在真实 CLT 的
目录树上工作，只把 hdc 换成随包客户端。

- 真 devecocli 通过扫描 PATH（排除桥目录自身）发现，用户用哪种方式安装都可以；不存在时
  启动器退出 127。
- 回退开关：`ZCODE_OHOS_DEVECOCLI_REAL_CLT=1 devecocli …` 不覆盖 CLT 变量，直接用用户
  原环境（某个子命令在镜像根下出问题时的排障路径）。
- 镜像根与真实 CLT 必须同步：启动器只在 host 启动时重建镜像，真实 CLT 升级（路径或内容变化）
  后要重启应用；不同步时 devecocli 报 `Unsafe toolchain path: … resolves outside the toolchain root`。
- 镜像根不存在（真实 CLT 不可读）时不生成启动器，`devecocli` 直接命中用户自己的那个。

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

硬性要求只有两个：`node` 与设备客户端（`hdc` / `hdc-direct`）。

```sh
command -v node || echo MISSING:node
command -v hdc  || echo MISSING:hdc
command -v devecocli || echo OPTIONAL-MISSING:devecocli
```

- 缺 `node`/`hdc`：停下、报告缺失项、让用户补；不猜绝对路径、不继续硬写工程。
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

1. 环境检查与双端事实（沙箱内 create/build/sign/install 均可，依赖 tools 而非 CLT 绝对路径），
   含签名材料可用性（`devecocli auth status`、本机 `~/.ohos/config` 的 p12 密码不可复原）。
2. TCP/目标写法：优先 `-t "$ZCODE_HDC_TARGET"`；`hdc tconn 127.0.0.1:$(param get persist.hdc.port)`。
3. `bm`/`aa` 配方：`hdc install <hap> --launch <bundle> EntryAbility`（install 不接受 `-r`，
   内部固定 `bm install -p <remote> -r -d`）、`hdc shell "bm dump -n <bundle>"`、
   `hdc shell "aa start -a EntryAbility -b <bundle>"`、`force-stop`、`hilog`。
4. UI 调试整条命令：`uitest dumpLayout` + `file recv`、`snapshot_display` + `file recv`，
   并区分设备侧 `/data/local/tmp` 与应用 shell 里的同名目录。
5. 失败模式：`hdc: not found`、键未授权、端口漂移、镜像根导致的 devecocli 报错的判定与处理。
6. 权限边界：`install`/`bm`/`aa force-stop` 属破坏性操作，先确认目标。

## hdc-direct 认证状态机（0.3.1）

daemon 在公钥已受信任时，提交公钥后**直接返回 `AUTH_OK`（4）**，既不下发签名挑战，也不发收尾 `CHANNEL_CLOSE`；pubkey 阶段收到 OK 即视为认证完成。签名路径的收尾 CLOSE 用可选短等待。

本仓库依赖 **v0.3.1** tgz（`packages/desktop/package.json`）；回归测试覆盖伪造已信任公钥的 daemon。

## 失败模式

| 症状                                                                         | 原因                                                             | 处理                                                                  |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------- |
| `hdc: not found` / 127                                                       | 桥目录启动器未生成（桥目录不可写、`ZCODE_OHOS_HDC_BRIDGE` 关闭） | 检查 `~/.zcode/bridge/bin/hdc`；确认随包资产存在                      |
| `hdc-direct: bundled runtime missing`                                        | 打包未 stage hdc-direct                                          | 用完整 agent bundle 打包（不要 `--skip-agent`）                       |
| `hdc list targets` 空                                                        | 未传 target 或设备端 hdcd 未监听                                 | `echo $ZCODE_HDC_TARGET`；`hdc -t "$ZCODE_HDC_TARGET" list targets`   |
| 首次 `hdc` 弹「允许调试」                                                    | 新密钥需要授权                                                   | 让用户点允许；密钥在 `~/.zcode/bridge/hdc/hdckey`                     |
| `[Fail]` 连接超时                                                            | 端口漂移或无线调试关闭                                           | 重新读 `persist.hdc.port`；`hdc tconn` 重连                           |
| 安装成功但启动失败                                                           | bundle/ability 写错或签名不符                                    | `bm dump -n <bundle>` 核对；`aa start` 看返回码                       |
| `devecocli device list` 报 `No active devices.`                              | 命令没走桥目录启动器（绝对路径调了真 devecocli）                 | `command -v devecocli` 确认命中 `~/.zcode/bridge/bin`；确认镜像根存在 |
| `COMMAND_LINE_TOOL_PATH is invalid: … missing required: node, ohpm, hvigor.` | CLT 变量指向非 CLT 根（例如只含版本号的目录）                    | 清掉该变量走启动器；或让 `DEVECO_CLI_CLT_PATH` 指向真实 CLT           |
| `Unsafe toolchain path: node resolves outside the toolchain root`            | 镜像根与当前真实 CLT 不匹配（真实 CLT 升级后未重建）或镜像未生成 | 重启应用重建镜像；排障用 `ZCODE_OHOS_DEVECOCLI_REAL_CLT=1` 回退       |
| 终端裸 `hdc` 列不出设备                                                      | 垫片未生成（沙箱目录不可写、开关关闭），终端 PATH 里没有桥目录   | 看 main 日志 `zdotdir=`；临时用桥目录 `hdc` 绝对路径                  |

## 验收场景

1. Agent 会话里 `hdc -t "$ZCODE_HDC_TARGET" list targets` 与 `hdc-direct … list targets` 输出一致。
2. `hdc install <hap> --launch <bundle> EntryAbility` 装机、`hdc shell "aa start …"` 拉起、
   `hdc shell "hilog …"` 看日志。
3. `devecocli device list` 列出设备，`devecocli log --tail 3` 有输出。
4. `devecocli create` 识别真实 API level（实测环境 API 26）。
5. `devecocli build` 走完 hvigor（实测 33 tasks，BUILD SUCCESSFUL）。
6. `devecocli signature generate` 成功，并自动识别到 1 台设备。
7. 把 `toolchains/hdc` 换成带日志的转发器后，日志里出现 `list targets` 与 `-t … shell param get …`，
   证明 hdc 调用确实经过桥目录。
8. `~/.zcode/bridge/devecocli-clt/sdk/default/openharmony/toolchains/hdc list targets` 与
   `hdc list targets` 一致。
9. 缺 `node`/`devecocli` 时，Agent 停下报告缺失项，不写工程代码。
10. 随包 hdc-direct 缺失时打包失败，不产出半成品 HAP。
11. `ZCODE_OHOS_HDC_BRIDGE=0` 时不生成启动器，`hdc` 回落到用户环境的客户端。
12. 应用内终端里裸 `hdc list targets` 列出设备（ZDOTDIR 垫片把桥目录前置到 PATH 最前）。

## 调试与排查

### 症状速查

| 症状                                       | 根因                                                         | 处置                                                         |
| ------------------------------------------ | ------------------------------------------------------------ | ------------------------------------------------------------ |
| `hdc` 无 target / 端口漂移                 | `persist.hdc.port` 可能变化；hdcd 也可能仍在 `0.0.0.0:46273` | 重读 `param get persist.hdc.port`；skill 里给了 `tconn` 配方 |
| Agent Bash 读不到 `/data/local/tmp` 的文件 | 应用沙箱的 `/data/local/tmp` 是独立空目录                    | 走工作区路径或直接贴命令文本                                 |
| `devecocli log` 报找不到工具链             | 镜像根没生成（`DEVECO_CLI_CLT_PATH` 缺失或 CLT 不可读）      | `ls ~/.zcode/bridge/devecocli-clt`；补齐 CLT 变量后重启应用  |
| 应用内终端裸 `hdc` 列不出设备              | ZDOTDIR 垫片没生成（桥目录不可写、开关关闭）                 | 看 main 日志 `zdotdir=`；或用桥目录绝对路径                  |

### 取证命令

开发机（宿主）的 CLT 与真机的应用内命令不通用：宿主上需要 `DEVECO_CLI_CLT_PATH`，应用内
由桥目录注入。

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

### UI 注入注意

中文 IME 会吞 ASCII；`uitest uiInput` 长文本容易截断（要分段输入）；组合键到不了 Electron；清空用循环 `keyEvent 2055`；`snapshot_display` 出来是 3120×2080，分析图缩放后要按比例换算坐标。

## 相关

- 运行时与终端：[impl-03](./impl-03-运行时与终端.md)
- 本机电脑控制：[impl-06](./impl-06-本机电脑控制.md)
- 治理与不变量：[impl-11](./impl-11-平台适配治理与不变量.md)
