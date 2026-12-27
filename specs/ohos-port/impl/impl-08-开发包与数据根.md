# impl-08 开发包与数据根

> 状态：已实现 · dev 包身份（包名/label/签名/产物名）与独立数据根 `<sandboxBase>/.zcode-dev`

开发包（`pnpm ohos:run` 装机）要在同一台设备上与正式包共存，必须同时隔离**身份**与**数据**：身份决定系统里算几个应用，数据根决定会话、凭据和日志写到哪里。

## 开发包身份

`pnpm ohos:run` 装机用的**开发包**与 `pnpm ohos:bundle` 打出的**正式包**必须有可区分的身份，并能在同一台设备上共存；正式包的身份、签名与产物名保持不变。

> 范围：本改造隔离**包名与显示名（label）**；数据根另见 [开发包数据根](#开发包数据根)（dev 包 `<sandboxBase>/.zcode-dev`、正式包 `<sandboxBase>/.zcode`，`<sandboxBase>` = 应用沙箱 `/data/storage/el2/base/files`）。

### 背景

dev 装机与正式包必须能在同一台设备上共存。共用 `bundleName` 时，开发装机只能靠「versionCode 1e9 > 正式版」覆盖安装：同一时刻设备上只有一套包，换方向安装要先卸载，开发时无法同时对照正式版。

开发包因此使用独立身份（`dev` product），与正式包并存，互不覆盖。

### 身份表（唯一事实源）

| 项                                  | 正式包                                  | 开发包（ohos:run）                              |
| ----------------------------------- | --------------------------------------- | ----------------------------------------------- |
| bundleName                          | `io.github.yuanbaobaoo.zcodex`          | `io.github.yuanbaobaoo.zcodex.dev`              |
| HAP 模块名                          | `zcode`                                 | `zcode`                                         |
| 设置页名称（app label）             | `$string:app_name` = `ZCodeX`           | `$string:app_name_dev` = `ZCodeX-dev`           |
| 桌面/启动器名称（ability label）    | `$string:EntryAbility_label` = `ZCodeX` | `$string:EntryAbility_label_dev` = `ZCodeX-dev` |
| 窗口/任务预览标题（页面 `<title>`） | `ZCodeX`                                | `ZCodeX-dev`                                    |
| 快捷方式 `wants.bundleName`         | 正式包名                                | `io.github.yuanbaobaoo.zcodex.dev`              |
| 签名配置                            | `signingConfigs.release`                | `signingConfigs.dev`                            |
| product / target                    | `release` / `release`                   | `dev` / `dev`                                   |
| 产物目录                            | `entry/build/release/outputs/release/`  | `entry/build/dev/outputs/dev/`                  |
| 产物名                              | `zcode-release-*.hap`                   | `zcode-dev-*.hap`                               |

规则：

| #   | 规则                                                                                                                                                                                                            |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **包名后缀只能用点号加一段**：HarmonyOS 的 bundleName schema 只允许字母、数字、下划线分段（`^[a-zA-Z](\w*[0-9a-zA-Z])?(\.[0-9a-zA-Z]\w*){2,}$`），连字符非法。所以包名是 `.dev`，用户看得见的 label 才用 `-dev` |
| 2   | 正式包身份只有一个来源：`AppScope/app.template.json5`（和 [impl-11](impl-11-平台适配治理与不变量.md) 的不变量一致）。开发包身份从同一个模板**派生**成 `<release bundleName>.dev`，不另写包名字面量              |
| 3   | label 资源成对存在，并且要同名同步：`app_name` / `app_name_dev`（AppScope，管设置页）与 `EntryAbility_label` / `EntryAbility_label_dev`（entry 模块，管桌面）                                                   |
| 4   | 两个包名都以 `io.github.yuanbaobaoo.` 开头、正式名是开发名的前缀，所以**不能用 `includes` 判断装没装**，设备探测必须按完整包名精确匹配                                                                          |
| 5   | 开发包数据根 `<sandboxBase>/.zcode-dev`、正式包 `<sandboxBase>/.zcode`，互不覆盖（[开发包数据根](#开发包数据根)）；不做数据迁移或同步                                                                           |

### 构建侧：product + target

#### 项目级 `build-profile.json5`（机器相关，模板入库）

- `app.products` 有三个身份：`default`（hvigor 校验要求存在，命令不使用）、`release`（正式包，`signingConfig: 'release'`）、`dev`（`bundleName` = 派生的开发包名、`label` = `$string:app_name_dev`、`signingConfig: 'dev'`，由 devecocli 回填）。
- `modules[zcode].targets` 与 product 一一对应：`default` / `release` / `dev`，各自 `applyToProducts` 只含同名 product。一个 product 只能命中一个 target。
- 本机 `build-profile.json5` 被 gitignore，可能缺条目：`ohos:bundle` / `ohos:sign` 在构建前把模板里的 product/target 合并进本机文件，并把同一 product 从其它 target 的 `applyToProducts` 移除。合并只做增量与纠正，不覆盖用户/devecocli 回填的 `signingConfig`。

#### 模块级 `entry/build-profile.json5`（入库）

`dev` target 承载两处 per-product 覆盖：

| 覆盖项                                 | 值                                                     | 为什么                                                                                                                                                                 |
| -------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source.abilities[EntryAbility].label` | `$string:EntryAbility_label_dev`                       | product 的 `label` 只管设置页名称，桌面图标名由 module 的 ability label 决定。少了这段，桌面还显示 `ZCodeX`                                                            |
| `resource.directories`                 | `["./src/main/resources_dev", "./src/main/resources"]` | 快捷方式 profile 里的 `wants.bundleName` 是写死的包名，hvigor 不替换，只能用 `resources_dev` 下同名的 `shortcuts_config.json` 覆盖。覆盖目录放前面，缺文件时回落主资源 |

#### 签名

| 项                       | 做法                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 只维护 dev 一套签名      | 材料在 `~/.ohos/config/`，由 devecocli 生成：`ohos:sign` 调 `devecocli signature generate --product default`（脚本传的是 devecocli 的默认 product，不是 `--product dev`），profile 文件按 `<product>_<bundleName>_<hash>=.p7b` 命名。正式包的签名材料由用户自备（`signingConfigs.release`），本仓库不生成正式签名材料                                                                                                                                                                 |
| 生成签名前的包名临时改写 | `devecocli signature generate --product default` 读的是 `AppScope/app.json5` 的 bundleName，不认 product 级覆盖。所以生成前把 `app.json5` 的 bundleName **临时**替换为开发包名，结束后无条件还原；万一中断留下残局，下一次 `ensureOhosAppJson5` 会从模板重生成，自动修好。devecocli 会把名为 `default` 的签名组写进 `build-profile.json5`，而 dev 流程要求 `dev` 组——Windows 上叠加 `.cmd` shim 问题，dev 材料自动生成开箱不可用，手动序列见 [impl-01](impl-01-构建与打包.md)「签名」 |
| 什么时候才调 devecocli   | 前置条件：devecocli 已登录、实名、有团队、至少一台设备（AGC 云设备或 hdc 连接）。`ohos:sign --signing dev` 只按 `<product>_*` 前缀扫描 `.p7b`（不写死 `dev_`），只有材料缺失、包名不符、profile 过期、已连接设备的 UDID 未覆盖时才去调。其它签名组只做存在性校验，不访问 AGC                                                                                                                                                                                                          |
| 强制重签                 | `--resign`（权限或 ACL 改过、profile 异常时用）                                                                                                                                                                                                                                                                                                                                                                                                                                       |

#### 构建流程（ohos:run）

```text
pnpm ohos:bundle --product dev   # 补 dev product/target + resfile 组装 +
                                 # assembleHap(enableSignTask=false) → zcode-dev-unsigned.hap
pnpm ohos:sign --product dev     # 必要时 devecocli（临时改 app.json5 → 还原）
                                 # + product.signingConfig=dev + assembleHap(签名) → zcode-dev-signed.hap
hdc install -r entry/build/dev/outputs/dev/zcode-dev-signed.hap
aa force-stop / aa start -b io.github.yuanbaobaoo.zcodex.dev
```

- dev 装机必须签名：未签名 HAP 装不上，`ohos:run` 在 install 前就报可行动错误（登录/连接设备/`--resign`）。
- 正式包走 `release` product：`pnpm ohos:bundle` 产出未签名 HAP，`pnpm ohos:sign --product release --signing release` 用用户自备的 `signingConfigs.release` 签名；`pnpm ohos:release` 出 installer 模式签名 `.app`，CI 只发签名 `.app`（材料由仓库 Secrets 注入，缺项即失败）。
- 窗口标题：桌面窗口标题跟随渲染页 `<title>`（Electron 默认行为），页面加载后会覆盖启动时的
  ability label，导致开发包的 dock/任务预览从 `ZCodeX-dev` 变回 `ZCodeX`。`ohos:run` 给
  `build-ohos.ts` 传 `--dev-identity`，只把 HAP 内组装副本的 `out/renderer/index.html`
  标题设为 `ZCodeX-dev`（幂等，不碰本地 `out/`）；正式打包不传该开关，标题保持 `ZCodeX`。
- `--hqf` 增量（`run` 专用，实现见 `packages/desktop/scripts/ohos-hqf.ts`）：产物目录 `entry/build/dev/outputs/dev/`；hqf 的打包与签名在 hvigor 里一步完成；`patch.json` 的 `bundleName` 取自 `AppScope/app.json5`（hvigor 不认 product 级覆盖），所以构建 hqf 期间临时改成开发包名、结束还原；`bm quickfix` 应用时不带 `-b`，依赖 hqf 自身身份，所以先按开发包名确认已安装，否则回落全量。
- 基线文件按包名分文件（`build/zcode-dev-baseline-<bundle>.json`），开发/正式互不影响无差异时早退。

### 模块名与升级安装

HAP 模块名固定为 `zcode`：它与 bundleName 相互独立（bundleName 改名不影响模块名），同时是设备端 `bundle/zcode`、`haps/zcode/files` 路径的组成部分。设备上若已有不同模块名的同包名安装，`hdc install -r` 会报 9568267 `install entry already exist`：

- 开发包：`pnpm ohos:run` 检测到模块名不一致时先卸载再重装，数据根 `<sandboxBase>/.zcode-dev` 保留；
- 正式包：先 `hdc uninstall io.github.yuanbaobaoo.zcodex` 再装新 HAP，数据根 `<sandboxBase>/.zcode` 保留。

### 验收

| Case        | 条件                                   | 期望                                                                                                                     |
| ----------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| OHOS-DEV-01 | `pnpm ohos:run`                        | 装出 `io.github.yuanbaobaoo.zcodex.dev`；设置页与桌面名称均为 `ZCodeX-dev`                                               |
| OHOS-DEV-02 | 设备上已有正式包，再跑 `ohos:run`      | 两个包同时在设备上，可分别打开；正式包不被覆盖或卸载                                                                     |
| OHOS-DEV-03 | 首启后查看包信息                       | `bm dump -n <dev bundle>` 的 `label` 为 `$string:app_name_dev`，`EntryAbility.label` 为 `$string:EntryAbility_label_dev` |
| OHOS-DEV-04 | 开发包「新建窗口」快捷方式             | 拉起开发包自身，不跳到正式包                                                                                             |
| OHOS-DEV-05 | `pnpm ohos:bundle`                     | 产物包名 `io.github.yuanbaobaoo.zcodex`、label `ZCodeX`；`AppScope/app.json5` bundleName 为正式名                        |
| OHOS-DEV-06 | 本机 build-profile 缺 dev 条目         | `ohos:run` 自动补齐后构建成功；不覆盖已有 signingConfig                                                                  |
| OHOS-DEV-07 | 生成 dev 签名被中断                    | 下次 dev/bundle 构建从模板重生成 app.json5，不残留开发包名                                                               |
| OHOS-DEV-08 | 未登录 devecocli / 无设备              | 给出可行动报错（登录/连接设备/`--resign`），不产出错身份包                                                               |
| OHOS-DEV-09 | 两包读写用户数据                       | dev 包使用 `<sandboxBase>/.zcode-dev`，正式包保持 `<sandboxBase>/.zcode`（[开发包数据根](#开发包数据根)）                |
| OHOS-DEV-10 | dev 包启动完成后悬停 dock / 看任务预览 | 标题保持 `ZCodeX-dev`，不回落成 `ZCodeX`                                                                                 |

### 非目标

- **数据根已隔离，隔离范围是数据根本身**：开发包 `<sandboxBase>/.zcode-dev`、正式包 `<sandboxBase>/.zcode`，实现见 [开发包数据根](#开发包数据根)。隔离范围不含记忆目录：`packages/services/src/memory/memoryService.ts` 的 `getProjectMemoriesRoot()` 固定 `{homedir}/.zcode/cli/memories/projects`（鸿蒙上 `{homedir}` 是应用沙箱 base），agent 侧只读 `ZCODE_DATA_BASE_DIR`、不读 `ZCODE_DATA_ROOT_DIR`，开发包与正式包共用同一处记忆（收尾项见 [plan-01](../plan/plan-01-待实施与路线图.md)）。
- 不为 Desktop 的源码开发/Preview 通道引入独立身份。
- 不改正式包的身份、签名与产物名，不做开发包↔正式包的数据迁移或同步。

## 开发包数据根

### 1 决策

- **正式包的数据根是 `<sandboxBase>/.zcode`**，**开发包是 `<sandboxBase>/.zcode-dev`**；`<sandboxBase>` = 应用沙箱 `/data/storage/el2/base/files`（[impl-03](impl-03-运行时与终端.md) §4）。沿用本仓库「开发身份加 `-dev` 后缀」的习惯（`bundleName` 用 `.dev`、label 用 `-dev`、数据根用 `.zcode-dev`）。
- 数据根与 `HOME` 都恒落应用沙箱，不随全盘授权变化；真实 home 只作只读输入源（zsh 登录环境、`~/.ssh`、`~/.gitconfig`、系统目录授权都依赖它），应用不写它。
- **应用数据根的取值口唯一**：`packages/services/src/paths.ts` 的 `getZCodeDataRootDir()`。应用自有产物（应用配置目录、任务索引库、Agent 会话库、provider 配置目录、插件管理工作区、模型 IO 目录、远端身份迁移备份）都从它派生，正式包落 `<sandboxBase>/.zcode`、开发包落 `<sandboxBase>/.zcode-dev`（见 [应用数据落点边界](#5-应用数据落点边界)）。
- **工作区级 `.zcode` 不属于应用数据根**：`<workspacePath>/.zcode/agents`、`<workspacePath>/.zcode/hooks` 等是用户项目目录内的配置，随项目存放，不随应用沙箱清理，也不参与开发包与正式包的隔离。
- 加固项**下游适配层优先**，上游只做必需的 seam。

### 2 背景

- 凭据主密钥的资产库别名是 `ZCode Credential Encryption:sha256(凭据文件绝对路径)`（[impl-04](impl-04-权限文件与凭据.md) D2），而 OHOS 资产库条目**按应用（uid）隔离**。两个包共用 `<sandboxBase>/.zcode` 时算出同一别名却各持不同条目：后启动的包要么查不到密钥触发自动重置（备份并清空共享凭据文件），要么用自己的密钥解对方密文失败 —— 登录态互相作废。
- 合法的 HAP 与 App Bundle 均约 522–525 MB，体积由 `libelectron.so`(187 MB) + app(225 MB) + glm(72 MB) 等必要负载决定；不存在"更小且可安装"的形态。缺 ACL 的 profile 会让 `hdc install` 报 9568289。

### 3 生效条件

`build-ohos --dev-identity`（即 `ohos:run` 的构建路径）在 resfile 组装副本里写 `config/dev-identity.json`；**main 与 host 各自读**同一个 `<app>/config/dev-identity.json` 并设置，读不到即正式包（行为不变）。host 必须自己读：OHOS 的 utilityProcess 由 appspawn 侧拉起，**不继承 main env**（[impl-03](impl-03-运行时与终端.md)），只靠 main 的 env 会让 host 仍落在正式包根；凡 main 侧决定数据根的分支（dev 身份）host 都要各自求值（appspawn 拉起、不继承 main env）；agent 在 host 内以 worker 运行，继承 host env。正式打包（`ohos:bundle`）不带该步骤。

### 4 设置的变量

| 变量                    | dev 值                     | 说明                                                                                                           |
| ----------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `ZCODE_DATA_ROOT_DIR`   | `<sandboxBase>/.zcode-dev` | 数据根，决定 `v2/`、日志、任务索引、凭据目录                                                                   |
| `ZCODE_HOME`            | 同数据根                   | CUA/终端/子进程按它找 dev 根                                                                                   |
| `ZCODE_SESSION_DB_PATH` | `<root>/cli/db/db.sqlite`  | Agent 会话库跟着 dev 根                                                                                        |
| `ZCODE_DATA_BASE_DIR`   | 恒为 `<sandboxBase>`       | base dir 同时影响 shell 环境等其它路径，不能改；host 侧自算同一份补丁（[impl-03](impl-03-运行时与终端.md) §4） |

dev 根恒在沙箱内（`<sandboxBase>/.zcode-dev`），与全盘授权无关。真实 home 的既有数据应用不读也不写，不存在与真实 home 之间的合并或迁移。用户发起的数据目录迁移在鸿蒙上仍是过渡性拒绝（见 §8 的拒绝表）。

自定义数据目录（`dataBaseDir`）设置在 OHOS 运行期不生效：指向沙箱内还是沙箱外都忽略，数据根恒为应用沙箱，命中时用 `console.error` 打出 `[ohos-data-root]` 告警。开发包数据根由 `ZCODE_DATA_ROOT_DIR` 决定，不受该设置影响（[impl-03](impl-03-运行时与终端.md) §4）。

#### 上游 seam

- `packages/services/src/paths.ts`：`getZCodeDataRootDir()` 优先返回 `ZCODE_DATA_ROOT_DIR`，**只认绝对路径**；相对路径与空值回落 `{dataBaseDir}/.zcode`。
- `packages/services/src/setting/settingService.ts`：设置文件路径由 `bootstrapSettingsFile()` 解析——`ZCODE_DESKTOP_HOME_DIR` 优先（桌面 e2e 独立 home），否则 `getZCodeDataRootDir()/v2/setting.json`；设置实例读写与启动迁移校验（`verifyConfiguredDataDirectoryMigrationOnStartup`）同用这一份解析，不绕开数据根。
- `packages/desktop/src/main/desktopDataBaseDirBootstrap.ts`：main 的启动引导——`resolveBootstrapSettingsFile()` 按数据根取 `{root}/v2/setting.json`，`applyEarlyDataBaseDirBootstrap()` 读出 `dataBaseDir`，经适配层守卫 `guardOhosDataBaseDir()` 判定后才 `setDataBaseDir()`（OHOS 运行期该设置不生效，数据根恒沙箱），同时删除 `ZCODE_CREDENTIALS_FILE` env；打包产物按 main 入口的 import 顺序求值模块体，它晚于 logger、早于 crashReporter（见 [impl-03](impl-03-运行时与终端.md) §4）。

#### 用户 shell 快照与凭据

- `ZCODE_DATA_ROOT_DIR`、`ZCODE_SESSION_DB_PATH` 在 `SHELL_EXPORT_SKIP_KEYS` 中（`packages/services/src/ohos/ohosUserShellEnv.ts`）：用户 shell 快照合并不能覆盖引导设定的数据根。
- `credentials.json`、`credential-source`、私有密钥文件与文件锁都在 `<root>/v2/`，随数据根整体隔离；两个包各自持有凭据文件与资产库条目，互不作废。资产库条目别名按凭据文件绝对路径计算（[impl-04](impl-04-权限文件与凭据.md) D2）。

### 5 应用数据落点边界

应用自有产物的落点由受管数据根派生，取值口唯一：`packages/services/src/paths.ts` 的 `getZCodeDataRootDir()`（`ZCODE_DATA_ROOT_DIR` 绝对路径优先，否则 `{base dir}/.zcode`）。

| 落点                                         | 派生入口                                                                     | 正式包                                          | 开发包                                              |
| -------------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------- | --------------------------------------------------- |
| 应用配置目录（设置、日志、任务索引库、凭据） | `getAppConfigDir()`                                                          | `<sandboxBase>/.zcode/v2`                       | `<sandboxBase>/.zcode-dev/v2`                       |
| 任务索引库（含远端身份迁移用库）             | `getTasksIndexDatabasePath()`、`getZCodeDataRootDir()/v2/tasks-index.sqlite` | `<sandboxBase>/.zcode/v2/tasks-index.sqlite`    | `<sandboxBase>/.zcode-dev/v2/tasks-index.sqlite`    |
| Agent 会话库                                 | `getZCodeDataRootDir()/cli/db/db.sqlite`                                     | `<sandboxBase>/.zcode/cli/db/db.sqlite`         | `<sandboxBase>/.zcode-dev/cli/db/db.sqlite`         |
| provider 配置目录                            | `getProviderWorkspaceConfigDir()`                                            | `<sandboxBase>/.zcode/cli`                      | `<sandboxBase>/.zcode-dev/cli`                      |
| 插件管理工作区                               | `getZCodeDataRootDir()/plugin-workspace`                                     | `<sandboxBase>/.zcode/plugin-workspace`         | `<sandboxBase>/.zcode-dev/plugin-workspace`         |
| 模型 IO 目录（debug / rollout）              | `resolveModelIODirs()`（服务侧读取位置）                                     | `<sandboxBase>/.zcode/cli/{debug,rollout}`      | `<sandboxBase>/.zcode-dev/cli/{debug,rollout}`      |
| 远端身份迁移备份                             | `getZCodeDataRootDir()/server/migration-backups`                             | `<sandboxBase>/.zcode/server/migration-backups` | `<sandboxBase>/.zcode-dev/server/migration-backups` |

四类目录互不重叠，边界如下：

- **应用数据根**（上表）是应用私有产物，随应用沙箱清理；开发包与正式包各自一份。
- **base dir**（`ZCODE_DATA_BASE_DIR`，OHOS 上恒为 `<sandboxBase>`）只作 shell 环境等其它路径的基准，不是数据根；落在 base dir 下的收件箱（`{base dir}/share-inbox`）不在数据根里（见 [impl-09](impl-09-投送与语音输入.md)）。
- **工作区级 `.zcode`** 是用户项目目录内的配置，不是应用数据根，不随应用沙箱清理，也不参与开发包与正式包的隔离。
- **真实 home** 只作只读输入源（登录 shell 环境、`~/.ssh`、`~/.gitconfig`），应用不写它。

### 6 实现清单

| 层   | 文件                                                                                                                                                                                                           | 内容                                                             |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| 上游 | `packages/services/src/paths.ts`                                                                                                                                                                               | `ZCODE_DATA_ROOT_DIR` seam + 受管数据根派生（provider 配置目录） |
| 上游 | `packages/services/src/session/sourceServerWorkspaceAliasRepo.ts`                                                                                                                                              | Agent 会话库与远端身份迁移备份从受管数据根派生                   |
| 上游 | `packages/services/src/zcode-agent/zcodeAgentService.ts`                                                                                                                                                       | 插件管理工作区从受管数据根派生                                   |
| 上游 | `packages/services/src/zcode-agent/modelTrajectoryFileTail.ts`                                                                                                                                                 | 模型 IO 目录从受管数据根派生                                     |
| 上游 | `packages/desktop/src/host/sourceServerDirectory.ts`                                                                                                                                                           | 远端身份迁移用任务库路径从受管数据根派生                         |
| 上游 | `packages/desktop/src/main/desktopDataBaseDirBootstrap.ts`                                                                                                                                                     | 启动引导按数据根读 `setting.json` 并应用 `dataBaseDir`           |
| 下游 | `packages/services/src/ohos/ohosDevDataRoot.ts`                                                                                                                                                                | 标记识别 + 数据根/会话库 env 注入（main 与 host 共用）           |
| 下游 | `packages/services/src/ohos/ohosUserShellEnv.ts`                                                                                                                                                               | host 入口按标记自设 dev 根（早于 shell 快照合并）                |
| 下游 | `packages/desktop/src/main/desktopEarlyOhosEnvBootstrap.ts`                                                                                                                                                    | main：按沙箱 base 应用 dev 根并打日志                            |
| 下游 | `packages/desktop/scripts/ohos-dev-identity.ts`、`build-ohos.ts`                                                                                                                                               | dev 打包写身份标记                                               |
| 门禁 | `architecture-policy.yaml`                                                                                                                                                                                     | `ohos-dev-data-root` 例外                                        |
| 测试 | `packages/services/test/ohosSandboxDataRootInvariant.test.ts`、`packages/services/test/ohosDevDataRoot.test.ts`、`packages/services/test/paths.test.ts`、`packages/desktop/scripts/ohos-dev-identity.test.mjs` | 全仓落点不变量、标记识别、env 注入、根覆盖、标记写入             |

### 7 验收

| 项                   | 条件                             | 期望                                                                   |
| -------------------- | -------------------------------- | ---------------------------------------------------------------------- |
| dev 选择独立数据根   | 装机 dev 包后启动                | `ZCODE_DATA_ROOT_DIR` = `<sandboxBase>/.zcode-dev`，`ZCODE_HOME` 同值  |
| dev 实际写入 dev 根  | dev 包内产生会话 / 日志          | 文件落在 `<sandboxBase>/.zcode-dev/` 下                                |
| host 也落在 dev 根   | dev 包启动后拉起 host            | host 侧 `ZCODE_DATA_ROOT_DIR` 同为 `<sandboxBase>/.zcode-dev`          |
| 正式包根不变         | 正式包启动                       | 数据根为 `<sandboxBase>/.zcode`，无 dev 身份日志                       |
| 登录不被凭据层拦住   | dev 包内完成一次浏览器授权登录   | 凭据写进 dev 根的 `v2/credentials.json`，资产库条目按 dev 路径别名保存 |
| 构建产物带标记       | `pnpm ohos:bundle --product dev` | resfile 组装副本含 `config/dev-identity.json`                          |
| 交替启动后登录态保持 | 两侧各登录一次后交替启动         | 互不清对方的凭据（数据根与资产库条目都隔离）                           |
| 沙箱清理后回到初始态 | 清除应用数据后重装               | 数据根、凭据、桥目录一并清空，重启后是空数据                           |
| 应用落点受数据根管辖 | 正式包内枚举应用自有落点         | 全部落在 `<sandboxBase>/.zcode/` 下                                    |
| dev 落点隔离         | dev 包内枚举应用自有落点         | 全部落在 `<sandboxBase>/.zcode-dev/` 下                                |

### 8 数据隔离与不做

- 两个身份的数据根互相独立，**不做自动迁移**：dev 首次启动是空数据，正式包读 `<sandboxBase>/.zcode`，互不影响。
- 需要把正式包里的会话带到 dev 时，手工复制到 `<sandboxBase>/.zcode-dev`。

| 不做                                       | 原因                                                                                                                                                                                                                          |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 改 HOME 做隔离                             | `HOME` 恒为应用沙箱 base；真实 home 是只读输入源，zsh / ssh / git / 系统授权都依赖它                                                                                                                                          |
| 改 vendor `web_engine` 注入 env            | 上游升级冲突大                                                                                                                                                                                                                |
| 为体积裁剪 `libelectron` 或改 HAP 内部压缩 | 破坏签名与加载，且省不下多少                                                                                                                                                                                                  |
| 把"不可用"自动当"损坏"清凭据               | 设备锁屏/钥匙串未解锁时会误删正常登录（`systemCredentialCipher.ts` 明确禁止）                                                                                                                                                 |
| 明文私钥/密码落进仓库                      | 安全底线；CI 的签名材料与明文密码只从仓库 Secrets 注入，不入库、不打印                                                                                                                                                        |
| 用 `hdc install` 装 `.app`                 | 直接 9568446；`.app` 的装机路径（系统应用安装器，从 Downloads 双击触发）见 [impl-01](impl-01-构建与打包.md)「设备类型与本地安装」                                                                                             |
| 鸿蒙上执行更换数据目录（数据目录迁移）     | 过渡性拒绝：`updateDataBaseDirForWindow` 在发起拷贝前抛错（`Data directory migration is not supported on OHOS`）；迁移链的 SQLite URI 打开在随包绑定上的可用性未验证。完整适配见 [plan-01](../plan/plan-01-待实施与路线图.md) |
| 在鸿蒙上支持自定义数据目录                 | 数据根恒为应用沙箱（[impl-03](impl-03-运行时与终端.md) §4）：设置里的 `dataBaseDir` 在 OHOS 运行期不生效，命中即告警；设置页不展示该入口                                                                                      |

### 9 未决项与残余风险

- 独立 CLI / Server / 远端 Host 不设置 `ZCODE_DATA_ROOT_DIR`，行为不变。
- CLI 侧的模型 IO 写入位置按自身 home 派生：`apps/zcode-cli/packages/bootstrap/src/app/paths.ts` 的 `getModelIoDir()` 以 CLI 存储根（`storage.dir`）为基准，落点是 `<sandboxBase>/.zcode/cli/{debug,rollout}`——在应用沙箱内，但不参与开发包与正式包的隔离。服务侧的读取位置由受管数据根派生（`packages/services/src/zcode-agent/modelTrajectoryFileTail.ts` 的 `resolveModelIODirs()`）：正式包 `<sandboxBase>/.zcode/cli/{debug,rollout}`，开发包 `<sandboxBase>/.zcode-dev/cli/{debug,rollout}`。开发包下写入位置与读取位置分属两个根，模型 IO 调试视图读到的是空目录。
- 同一身份内的 `install -r` 升级若改变凭据文件路径或资产库条目，登录态会失效：Main 自动备份原文件并解除绑定，用户重新登录即可；结构性损坏由登录页「备份并重建凭据」处理，不需要手工删文件（[impl-04](impl-04-权限文件与凭据.md) D6）。

### 10 设备侧只读回归

装机并启动后，从设备把应用沙箱内的日志目录拉到本机核对。全程只读：只列目录与拉取文件，不写设备、不删设备文件。

```bash
BUNDLE=io.github.yuanbaobaoo.zcodex              # 开发包：io.github.yuanbaobaoo.zcodex.dev
MODULE=zcode
SANDBOX="/data/app/el2/100/base/$BUNDLE/haps/$MODULE/files"   # 应用私有目录的物理形态
LOGDIR="$SANDBOX/.zcode/v2/logs"                 # 开发包：$SANDBOX/.zcode-dev/v2/logs
OUT=/tmp/zcodex-logs && mkdir -p "$OUT"

hdc shell "ls -R $LOGDIR"                        # 只读列目录：落点都在应用沙箱内
hdc file recv "$LOGDIR" "$OUT"                   # 拉取日志目录（只读设备）
# hdc 版本不支持目录 recv 时逐个文件拉取：
# for name in $(hdc shell "ls $LOGDIR" | tr -d '\r'); do hdc file recv "$LOGDIR/$name" "$OUT/$name"; done

grep -R "/storage/Users/currentUser/\.zcode" "$OUT"   # 期望无输出：真实 home 不作落点
grep -R "scheduler bootstrap failed" "$OUT"           # 期望无输出：子进程入口已自应用沙箱补丁
hdc shell "ls /storage/Users/currentUser/.zcode"      # 期望无该目录：真实 home 未被写入
```

设备侧用应用私有目录的物理形态定位；应用内看到的 `<sandboxBase>`（`/data/storage/el2/base/files`）是同一份应用私有数据的逻辑视图。路径形态与实际不符时，先用 `hdc shell "ls /data/app/el2/100/base/$BUNDLE/haps/$MODULE"` 定位后再跑断言。

| 断言                                           | 期望 |
| ---------------------------------------------- | ---- |
| 日志中出现 `/storage/Users/currentUser/.zcode` | 无   |
| 日志中出现 `scheduler bootstrap failed`        | 无   |
| 设备上存在 `/storage/Users/currentUser/.zcode` | 无   |
