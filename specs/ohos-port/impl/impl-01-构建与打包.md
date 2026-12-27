# impl-01 构建与打包

> 状态：已实现 · 本文是三平台（macOS / Linux / Windows）构建、签名与装机的唯一说明

macOS / Linux / Windows 三个平台的开发者流程完全一致：`pnpm install` 装依赖 →
`pnpm ohos:setup` 备齐三类构建输入 → `pnpm ohos:bundle`（未签名）/ `pnpm ohos:sign`（签名）/
`pnpm ohos:run`（dev 装机）/ `pnpm ohos:release`（正式发布，固定 production）。
构建命令只校验输入，不在构建期下载。
平台差异只存在于脚本内部（见「Windows 原生构建」），
不要求开发者按平台换命令、加变量或手工准备工具链。真机接 USB 或网络 hdc 都行。

## 版本来源与后端环境

**版本号不通过命令行传，也不从 git tag 读**：唯一来源是仓库根 `package.json`。

```json
{
  "version": "4.2.0", // zcode core，随上游同步
  "ohos": { "patch": 4 } // OHOS 补丁序号，本仓库维护
}
```

| 场景                                | versionName                 | versionCode   | 产物名                                            |
| ----------------------------------- | --------------------------- | ------------- | ------------------------------------------------- |
| `ohos:bundle`（release），patch = 8 | `4.0.0-ohos-patch8`         | 40,000,508    | `ZCode-4.0.0-patch8-ohos-arm64-unsigned.hap`      |
| `ohos:bundle`（release），patch = 0 | `4.0.0`（基线，不带补丁号） | 40,000,000    | `ZCode-4.0.0-ohos-arm64-unsigned.hap`             |
| `ohos:run`（dev）                   | `4.0.0-ohos-patch8-dev`     | 1,000,000,000 | 不产资产，包名 `…zcodex.dev`、桌面名 `ZCodeX-dev` |

`pnpm ohos:bundle` 默认就是正式包：`ohos:bundle` 这行脚本在 `package.json` 里自带 `--env production`，
构建脚本本身不写任何默认环境。要打测试后端的包：

```bash
pnpm ohos:bundle              # 正式包（脚本里的 --env production），版本取自 package.json
pnpm ohos:bundle -- --env test   # 临时覆盖成测试后端（产物名变 ZCode Preview-…）
```

改默认环境就改 `package.json` 的 `ohos:bundle` 脚本，而不是改构建脚本。

`versionCode` 沿用 tag 时代的编码公式 `(major*10000 + minor*100 + patch) * 1000 + 500 + seq`
（见 [impl-02](impl-02-版本发布与更新.md)），所以约束不变：core 的 minor/patch ≤ 99、补丁序号 ≤ 499，
越界时构建脚本直接报错。`ohos.patch` 表示**当前已发版**的补丁序号；发版时先改这个字段再打 tag。
开发模式只读不改，不会动 `package.json`。

发版流程（CI 不计算版本，只执行 `ohos:release`）：

1. 改 `package.json` 的 `ohos.patch`（同步上游后改 `version`，此时补丁序号按需归 1）；
2. 写 `.github/release-notes/v<versionName>.md`；
3. 提交代码，打同名 tag，push 代码与 tag；
4. GitHub CI 被 tag 触发 → `pnpm ohos:release`（产出签名 `.app`）→ 产物名与安装包版本都来自 `package.json`。

发版 tag 按 `v<versionName>` 命名。CI 只从 `package.json` 读版本，不校验 tag。

`--env` 只覆盖后端环境这一轴。shell 里若已 `export ZCODE_PREVIEW_IDENTITY=1`，
默认的正式包也会被打成 `ZCode Preview` 身份（两轴约定见
[`desktop-product-identity.mjs`](../../../packages/desktop/scripts/desktop-product-identity.mjs)）。
`pnpm ohos:bundle` 会用脚本里的 `--env` 显式覆盖 `ZCODE_ENV`，所以 shell 里残留的 `ZCODE_ENV`
不会悄悄改变产物；但直接 `node packages/desktop/scripts/bundle-ohos.ts` 时不带 `--env`，
就跟随环境变量（未设置按 `test` 处理）。

### product 与产物路径

| product   | target    | 包名                          | 产物目录                               | 用途                                   |
| --------- | --------- | ----------------------------- | -------------------------------------- | -------------------------------------- |
| `default` | `default` | `AppScope/app.json5` 的正式名 | —                                      | hvigor 校验要求必须存在，命令不使用    |
| `release` | `release` | 正式名                        | `entry/build/release/outputs/release/` | 正式包（`ohos:bundle` 的默认 product） |
| `dev`     | `dev`     | 正式名 + `.dev`               | `entry/build/dev/outputs/dev/`         | 只服务 `ohos:run`                      |

目录规则是 `<module>/build/<product>/outputs/<target>`，文件名是
`<module>-<target>-{signed|unsigned}.hap`——hvigor 用 **target 名**拼文件名，不是 product 名。
product/target 的条目在 `build-profile.template.json5` 与 `entry/build-profile.json5` 里；
本机 `build-profile.json5` 缺条目时，`ohos:bundle` / `ohos:sign` 构建前幂等补齐。

### 交付产物与命名

`packages/desktop/dist/` 在一次 `ohos:release` 之后只放两样东西：

| 文件                          | 内容                                                                  |
| ----------------------------- | --------------------------------------------------------------------- |
| `ZCode-<版本>-ohos-arm64.app` | installer 模式签名 `.app`（`manifest.json` + `Contents/zcode/*.hap`） |
| `artifact-name.txt`           | 产物文件名（含换行），CI 用它定位交付物                               |

版本段是 `package.json` 的 `version` + `ohos.patch`（`4.2.0` + patch 1 → `4.2.0-patch1`），
命名规则由 `packages/desktop/scripts/ohos-product.ts` 的 `distArtifactName`（HAP）与
`distAppArtifactName`（`.app`）给出。`ohos:release` 清理 `dist/` 里的旧 release 产物
（`.hap` / 上一版 `.app`）后再落当前交付物。`.hap` 形态的中间产物留在
`packages/desktop/ohos/entry/build/release/outputs/release/`。

## 环境要求

## 环境要求

| 项                      | 说明                                                                                                                                                                                                                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node 24.14 + pnpm 10.33 | 仓库标准工具链（mise 管版本），装依赖跑 `pnpm install`                                                                                                                                                                                                                                                  |
| OHOS command-line-tools | 提供 hvigorw / ohpm / hdc（含 SDK）。**用 `pnpm ohos:setup` 获取**（约 2.1–2.7GB，按平台取官方原包，缓存到 `packages/desktop/.cache/ohos-clt/` 并回写 `.env`）；也可自行下载后写进 `.env`。已装过的机器走发现链，不重复下载。Windows 版入口是 `bin\hvigorw.bat` / `bin\ohpm.bat`，需要 PATH 上有 `node` |
| 系统库（仅 Linux）      | `libgl1` / `libx11-6`：HMS 工具链 `CompileResource` 的运行时依赖，缺了编译资源阶段失败                                                                                                                                                                                                                  |
| Electron v40 运行时     | 不入库，由 `pnpm ohos:setup` 取华为官方原包并校验 sha256；构建期只做存在性校验                                                                                                                                                                                                                          |
| 签名材料                | `ohos:release` 必需：`release` 组（app-dev 材料）缺失或不可用时命令失败；签名方式见下一节                                                                                                                                                                                                               |

构建与打包都不需要 DevEco Studio，也不需要 devecocli 和 python3（devecocli 只在 `ohos:sign`
的 dev 材料生成路径里被调用，见「签名」）。

### 怎么找到 command-line-tools

四步链，三平台同一实现；前两步是“已经装好了”的快路径，后两步是“让命令直接可用”：

1. `DEVECO_CLI_CLT_PATH`（devecocli 标准变量，可写 `.env`，样例见 `.env.example`）；
2. PATH 反推：`bin/`（或 `sdk/default/openharmony/toolchains`）在 PATH 里，hvigorw 或 hdc 反推根目录；
3. 项目缓存 `packages/desktop/.cache/ohos-clt/<版本>/command-line-tools/`；
4. 都没有则按平台下载：分卷来自 GitCode `ohos-tools` Release（与 CI 同源），逐分卷校验 sha256、
   合并解压后进入缓存，**并把最终路径回写 `.env`**。

第 4 步只有一个触发点：`pnpm ohos:setup`。构建命令（`dev-ohos` / `bundle-ohos` / `build-ohos`）
调用 `requireCommandLineTools()`，只走第 1–3 步；找不到就报错指向 `pnpm ohos:setup`，
不会在构建中途开始下载 2GB 级工具链。另外两类输入（Electron 运行时、原生编译输入）同一规则：
`ohos:setup` 取，构建期只校验。

机器上已有别处安装的 CLT（DevEco Studio 自带、手工解包等）时，把根目录写进 `.env` 的
`DEVECO_CLI_CLT_PATH`（或 export 同名变量）：`ohos:setup` 探测到有效路径就复用它，不重复下载。

发现逻辑（第 1–2 步）在 `packages/desktop/scripts/ohos-env.ts`，与 tesslo 项目的解析链
（`commandLineToolCandidates` 同策略）对齐；缓存与下载（第 3–4 步）在 `ohos-clt.ts`。不做 `~/command-line-tools`
这类机器路径猜测——没有生产者的落点只会误导。

### `.env` 与工具链脚手架

`.env`（不入库）是 CLT 路径的唯一落盘处。[scripts/ohos-env-setup.ts](../../../scripts/ohos-env-setup.ts)
把「判断」和「获取」拆成两个入口，职责不重叠：

| 触发                                          | 行为                                                                                                |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `pnpm install` 的 `postinstall`（check 模式） | **只判断**三类输入（CLT / 运行时 / 原生编译输入）；缺了就打印下一步命令。不写盘、不下载，永远退出 0 |
| `pnpm ohos:check`（check + strict）           | 同一套判断，缺任一输入时退出 1；供 CI / 预检当门禁，不写盘、不下载                                  |
| `pnpm ohos:setup`（install 模式）             | 逐项探测 → 缺什么补什么（CLT 写进 `.env`）；失败退出 1，并给出自行下载的指引                        |

`ohos:setup` 的规则（三平台一致且幂等）：

1. 显式环境变量 `DEVECO_CLI_CLT_PATH` 有效 → 只报告，不改写 `.env`；
2. `.env` 里已有有效路径 → 只报告；
3. PATH / 项目缓存里能找到 → 写入 `.env`（`.env` 不存在时先从 `.env.example` 生成）；
4. 都没有 → 按平台下载（先打印版本、体积、缓存目录），完成后写入 `.env`。

自行下载 command-line-tools 的人不需要跑任何下载命令：把根目录写进 `.env` 的
`DEVECO_CLI_CLT_PATH`（或 export 同名变量）。脚本只做存在性校验——找不到 `bin/hvigorw` 的无效值会被
告警并继续走后面的探测，不会把人引到空目录。

CI（存在 `CI` 变量）只跳过 `postinstall` 的检查：CI 的工具链由 workflow 自己准备，本地脚手架不碰
工作区。`ohos:check` / `ohos:setup` 是显式命令，在 CI 里调用照常执行。

为什么不按 TTY 决定“要不要问”：pnpm 生命周期脚本的 TTY 取决于父进程——实测 pnpm 10.33.2 在真终端下
stdin/stdout 都是 TTY，被 agent / IDE 的管道接管时都不是。按 TTY 判断会在半自动环境里挂住，
而 `CI` 是流水线通用约定（GitHub Actions 自动 `CI=true`，`Dockerfile.desktop-e2e` 显式 `ENV CI=1`）。

缓存目录会被写一个 `{"type":"commonjs"}` 的 `package.json` 标记：仓库根 `"type": "module"`，
而 CLT 的 `hvigorw.js` / `pm-cli.js` 是 CJS，没有这层标记时 Node 会把它们当 ESM 解析并报
`require is not defined in ES module scope`（复用已有缓存时脚本会自动补写）。

写盘只发生在 `ohos:setup`；构建命令只读 `.env` / 环境变量 / 缓存，不写入。

### Windows 原生构建

**开发者看到的流程与 macOS/Linux 完全一样**：`pnpm install` → `pnpm ohos:setup` →
`pnpm ohos:run` / `pnpm ohos:bundle`。三类输入（CLT、运行时、原生编译输入）都由
`ohos:setup` 取到本地，构建命令只校验。不需要 WSL、DevEco Studio 或额外环境变量。下面只记录脚本内部按平台分流的地方，
编译参数仍然只有一份。

| 环节                | POSIX                                                                  | Windows                                                                                                                                            |
| ------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLT 工具入口        | `bin/hvigorw`、`bin/ohpm`（sh 脚本）                                   | `bin/hvigorw.bat`、`bin/ohpm.bat`；`.bat` 不能直接执行，统一经 `cmd.exe /d /s /c` 且命令本身加引号（CLT 常解压到含空格路径）                       |
| CLT 探测            | `sh -c "command -v hvigorw"`                                           | `where.exe hvigorw`（同样的语义，遵守 PATHEXT）                                                                                                    |
| 原生交叉编译        | 用 `aarch64-unknown-linux-ohos-clang` 包装器（自带 target 与 sysroot） | SDK 里的同名包装器**在 Windows 包内仍是 sh 脚本、不可执行**，改直调 `clang.exe -target aarch64-linux-ohos --sysroot=<native>/sysroot -fuse-ld=lld` |
| Electron 运行时解包 | `unzip` + `tar` + `cp` + `chmod`                                       | 没有 `unzip`/`cp`/`chmod`：外层 zip 用系统自带 bsdtar（`tar -xf`，Win10 1803+），复制用 `fs.copyFileSync`，不设 POSIX 权限位                       |

实现落点（改行为只改这些地方）：

- `ohos-env.ts`：CLT 根与工具入口解析（`resolveCltTool` / `resolveCltHdc`）、跨平台 spawn（`spawnCltTool`）；
- `ohos-clt.ts`：CLT 的「已装 > 项目缓存」发现链（`requireCommandLineTools`）与下载实现
  （`ensureCommandLineTools`，只由 `pnpm ohos:setup` 调用），三平台同一实现；
- `build-ohos-native.ts`：`zcode_sqlite.node` / `ohos_asset_keyring.node` / `libzcode_exec_shim.so` 的**唯一**编译实现，
  `native/*/build.sh` 退化为 POSIX/CI 的薄入口，避免两套参数漂移；
- `ohos-native-deps.ts`：原生编译输入（Node 头文件 / sqlite 融合源）的缓存与获取，见下节；
- `fetch-ohos-runtime.ts`：运行时 zip 的解包与复制；
- `bundle-ohos.ts` / `build-ohos.ts` / `dev-ohos.ts`：编排，只调用上面几个模块。

命令分组：OHOS 相关 pnpm 脚本统一用 `ohos:<动作>`（`ohos:setup` / `ohos:check` / `ohos:run` /
`ohos:bundle`），不使用 `<动作>:…:ohos` 形式。

OHOS 自有脚本统一为 TypeScript（`strict`，无隐式 any 例外），由 Node 24 原生类型剥离直接执行
（`node x.ts`，无额外 runner）；`pnpm typecheck` 包含 `packages/desktop/scripts/tsconfig.json`。

上游 ZCode 已有的脚本（`bundle.mjs`、`prepare-agent-node-bundle.mjs`）保持 `.mjs`，不转 TypeScript；
只把其中指向 OHOS 实现的路径改成 `.ts`（Node 24 允许 `.mjs` 直接 import/spawn `.ts`），不新增 shim 文件。

命名口径（新增脚本按此选名）：`<动作>-ohos.ts` 是**命令入口**，与 pnpm 脚本对应
（`ohos:run` → `dev-ohos.ts`、`ohos:bundle` → `bundle-ohos.ts`），并登记到 `knip.json` 的 `entry`；
`ohos-<主题>.ts` 是**被入口 import 的适配模块**（env / clt / native-deps / version / dev-identity），
没有 CLI 入口。`build-ohos-native.ts`、`fetch-ohos-runtime.ts` 同样是入口，保持"动作在前"。

#### Windows 实测环境

两套实测环境记录在案（均为 Git Bash + Windows 11）：

| 环境 | 工具链版本                                                            | 覆盖范围                                    |
| ---- | --------------------------------------------------------------------- | ------------------------------------------- |
| A    | CLT windows-x64 26.0.0.865                                            | 构建到未签名 HAP（`ohos:bundle` 全链）      |
| B    | CLT windows-x64 26.0.1.450（hvigor 6.26.22、Node 24.9.0、JDK 25.0.2） | `pnpm ohos:release`（release 签名组）端到端 |

环境 A 的事实：

- CLT 由 `ohos-clt.ts` 自动获取：GitCode `ohos-tools` Release `v26.0` 的
  `commandline-tools-windows-x64-26.0.0.865.zip.part1` / `.part2`（各 1298MB），逐卷 sha256 校验后流式
  合并、解压到 `packages/desktop/.cache/ohos-clt/26.0.0.865/`。
- Windows 包与 POSIX 包的**目录事实**不同，适配依据就在这里：`bin/` 只有 `.bat`（没有无扩展名的
  `hvigorw`/`ohpm`），`sdk/default/openharmony/native/llvm/bin` 里唯一可执行的是 `clang.exe`
  （同名目标包装器是无扩展名的 171 字节 `#!/bin/sh` 脚本，Windows 上不可执行），`native/sysroot` 与
  `libasset_ndk.z.so` 齐全，`toolchains/hdc.exe` 存在，`tool/node/node.exe` 供 hvigor 使用。
- 全链路实测通过：workspace 构建 → desktop tsup+vite → agent bundle → 三个原生产物（均 ELF64
  AArch64，`e_machine=0xB7`）→ `hvigorw assembleHap`（4 分 05 秒 / 3 分 31 秒 / 4 分 01 秒三次实测）
  → `dist/ZCode-4.0.0-ohos-arm64-unsigned.hap`（523MB）+ `artifact-name.txt`。
- 原生编译输入由缓存自动补齐：该机 Node 安装没有 `include/node`，首次构建自动下载 Node 24.9.0 头文件与
  sqlite 融合源到 `packages/desktop/.cache/ohos-native/`，之后复用；全程没有为输入设置任何环境变量。
- 清空环境实测：删 `.env` 与两个 cache 后跑 `pnpm ohos:setup` → 获取 CLT（**9 分 06 秒**，
  含下载/校验/解压）并回写 `.env`；随后 `pnpm ohos:bundle` → `BUILD SUCCESSFUL 4 分 01 秒`，
  sha256 `024ea443…303cf8`。全过程只靠 `.env`，没有 export 任何 OHOS 变量。
- HAP 内 `electron` 启动器的**可执行位**不由宿主文件系统决定：NTFS 没有 POSIX 权限位，Windows 解包
  不做 `chmod`；实测 HAP 的 zip 条目里没有任何 unix 权限位（`bsdtar` 对所有 libs 条目统一显示
  `-rw-rw-r--`），Windows 解包不做 `chmod` 不改变打包结果。

环境 B 的事实：

- `pnpm ohos:release`（release 签名组）端到端跑通：未签名 HAP（hvigor 约 3 分钟）→ 签名 HAP（约 24 秒）
  → installer 模式 `.app` 打包 → app 级签名 → `verify-app` 通过；全程约 10 分钟；`.app` 164MB，
  `distributionType: developer_id`。三个厂商 jar（`binary-sign-tool`、`app_packing_tool`、
  `hap-sign-tool`）在 JDK 25 上运行。
- `pnpm ohos:bundle` 产物 `zcode-release-unsigned.hap` 约 552MB，与 CI（Linux）产物体积差在 0.1% 以内。

#### Windows 当前限制

- **`pnpm ohos:run` 在 Windows 上开箱不可用**，两个独立缺陷：
  1. `ohos-signing.ts` 以 `spawnSync` 无 shell 启动 `devecocli`，npm 全局安装在 Windows 上是 `.cmd`
     shim，报 `spawnSync devecocli ENOENT`；
  2. 与平台无关的签名组错配：脚本以 `--product default` 生成调试材料，devecocli 把签名组 `default`
     写进 `build-profile.json5`，而 dev 流程随后要求名为 `dev` 的组，报
     `build-profile.json5 没有 signingConfigs['dev']（已有：release / default）`。
- **`ohos:sign` 的 dev 材料自动生成在 Windows 上同样踩缺陷 1**；缺陷 2 对所有平台成立。
  可用的 dev 装机手动序列见「签名」。
- Git Bash 下 `tar` 解析到 GNU tar（`/usr/bin/tar`），解不了脚本要解的 `.zip`
  （`fetch-ohos-runtime.ts` / `ohos-native-deps.ts` / `ohos-clt.ts` 直接 spawn `tar`）；把一个只含
  `C:\Windows\System32\tar.exe`（bsdtar，名为 `tar.exe`）的目录放到 `PATH` 最前绕开。
- Git Bash 下 `hdc file send` / `file recv` 需要 `MSYS_NO_PATHCONV=1`，且先 `hdc tconn <ip:port>`、
  命令带 `-t <ip:port>`（见 [impl-07](impl-07-设备通道与调试.md)「取证命令」）。

### 原生编译输入从哪来（Node 头文件 / sqlite 融合源）

三个原生产物要编译，但有两样输入仓库**不收录**：`sqlite3.c`（被 `native/ohos-zcode-sqlite/.gitignore`
排除）和 `node_api.h`（属于本机 Node 安装内容）。为它们新增环境变量是不可接受的——打包命令没法表达，
`.env` 也不该堆机器路径。由 `ohos-native-deps.ts` 统一处理：

| 输入          | 查找顺序                                                                                                                                         | 缺失时                                                                                                                |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| Node 头文件   | 本机 Node 安装（Windows `<root>/include/node`，POSIX `<prefix>/include/node`）→ `packages/desktop/.cache/ohos-native/node-headers/node-v<版本>/` | 从 npmmirror（失败退 nodejs.org）下载 `node-v<版本>-headers.tar.gz`，用官方 `SHASUMS256.txt` 校验 sha256 后解包进缓存 |
| sqlite 融合源 | `packages/desktop/native/ohos-zcode-sqlite/sqlite3.c`（手工放置或 staging 拷贝）→ `.cache/ohos-native/sqlite-amalgamation-3530400/`              | 下载官方 `sqlite-amalgamation-3530400.zip`，按锁定 sha256 校验后解包进缓存                                            |

`.cache` 已被仓库 `.gitignore` 覆盖，所以这些下载物永远不入库；缓存命中即跳过，不重复联网。
获取入口是 `pnpm ohos:setup`（内部调 `ensureNodeHeaders` / `ensureSqliteSources`）；构建期用
`requireNodeHeaders` / `requireSqliteSources` 只做校验，不联网。
CI 仍可用位置参数指定融合源（`native/ohos-zcode-sqlite/build.sh <目录>`，等价 `--sqlite-src`），
其余情况一律走上面的默认链。手工预热缓存：`node packages/desktop/scripts/ohos-native-deps.ts`。

### Electron 运行时从哪来

`fetch-ohos-runtime.ts` 从 GitHub Release `tools` 下载 `electron-ohos-v40.0.1.20260928.2.zip`
（华为官方原包，368MB，解开后里面还有一层 `libelectron_144.tar.gz`），校验 sha256 后解出
`libelectron.so` / `libadapter.so` / `libffmpeg.so`、启动器，以及 resfile 的 pak、icudtl、快照、
locales、vulkan。获取入口是 `pnpm ohos:setup`（也可单独跑该脚本）；构建命令只做存在性校验，
缺了报错指向 `ohos:setup`。想换源用 `ZCODE_OHOS_ELECTRON_URL`。

下载是单次 `fetch`，无重试、无断点续传，失败只报 `fetch failed`。`ZCODE_OHOS_ELECTRON_URL` 接受
`file://` URL 指向本地已下载的原包，pinned sha256 照常校验——网络不稳时先把 zip 取到本地再走 `file://`。

### 签名

HAP 级签名是独立步骤：`pnpm ohos:bundle` 只出未签名 HAP，`pnpm ohos:sign` 负责 HAP 签名。
签名由 hvigor 的 SignHap 完成，材料来自 `packages/desktop/ohos/build-profile.json5` 的
`app.signingConfigs[]`，由 product 的 `signingConfig` 字段选择（本机文件不入库，模板入库）。

| 签名组    | 谁生成                                                                                                         | 用途                                          |
| --------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `dev`     | `ohos:sign` 经 devecocli 生成，命令是 `devecocli signature generate --product default`（不是 `--product dev`） | `ohos:run` 的 dev 包（按设备 UDID 授权）      |
| `release` | 用户自备（app-dev 材料：p12 + cer + p7b）                                                                      | `ohos:release` / 正式包                       |
| 其它名字  | 用户自备                                                                                                       | `ohos:sign -- --product <p> --signing <name>` |

- `ohos:sign` 默认 `--product dev --signing dev`；正式包用
  `pnpm ohos:sign -- --product release --signing release`。
- dev 材料缺失/过期/未覆盖已连接设备时，`ohos:sign` 自动调 devecocli 生成（前置：已登录、
  实名、有团队、至少一台设备）；其余组只做存在性校验。`bundle` 不调用 devecocli、不碰设备。
  脚本传给 devecocli 的是 `--product default`（devecocli 的默认 product），devecocli 会把名为
  `default` 的签名组写进 `build-profile.json5`，而 dev 流程要求的是 `dev` 组
  （`ohos-signing.ts` 的 `DEV_SIGNING_CONFIG`）——组名不一致时
  `ohos:run` 报 `build-profile.json5 没有 signingConfigs['dev']（已有：release / default）`，
  需要 `build-profile.json5` 里已有一组名为 `dev` 的材料（机器本机文件，不入库）。
- **Windows 上 `ohos:sign` / `ohos:run` 的 dev 材料自动生成开箱不可用**（当前限制，见
  「Windows 原生构建」）：`spawnSync devecocli ENOENT`（npm 全局安装是 `.cmd` shim）加上上面的
  组名错配。可用的手动序列：

  ```bash
  pnpm ohos:bundle -- --product dev
  # 在 packages/desktop/ohos 下执行；期间把 AppScope/app.json5 的 bundleName 临时设为
  # dev 包名，结束后还原
  devecocli signature generate --product default
  pnpm ohos:sign -- --product dev --signing default
  hdc -t <target> install -r packages/desktop/ohos/entry/build/dev/outputs/dev/zcode-dev-signed.hap
  hdc -t <target> shell "aa start -a EntryAbility -b io.github.yuanbaobaoo.zcodex.dev"
  ```

- 签名材料目录跟随 devecocli 的 HOME：devecocli 按 `$HOME` 解析 `~/.config/deveco-cli` 与
  `~/.ohos/config`，材料落在执行它的环境的 home 的 `.ohos/config`（构建宿主上即用户 home）。
  `ohos-signing.ts` 按进程 `HOME` 解析材料目录，不按应用沙箱的 `HOME` 找。
- 材料按 product 泛化扫描：devecocli 生成的调试 profile 落在
  `<product>_<bundleName>_<hash>=.p7b`，product 名由 devecocli 决定（默认是 `default`）。
  判定不写死 `dev_` 前缀，按 `<product>_*` 扫描 `.p7b`，再用 profile 内嵌的
  `bundle-info.bundle-name` 过滤。
- 复用判据是 (bundleName, UDID 集合, notAfter)：profile 绑定同一个 bundleName、未过期
  （`validity.not-after`）、且 `debug-info.device-ids` 覆盖本次要签的设备 UDID 集合时命中即复用，
  不重新生成。p12 密码锁在加密材料库，脚本不复用也不读取。
- build-profile 的 `storePassword` / `keyPassword` 是 DevEco/devecocli 的加密串
  （AES-128-GCM，密钥来自 storeFile 同级的 `material/` 目录），不能手写明文；材料与密码由
  用户维护，仓库不代管。app 级签名要的是明文密码，取法见「设备类型与本地安装」。
- Profile 与包名强绑定：`bundle-info.bundle-name` 必须等于 product 的 bundleName，否则 SignHap
  报 **00303074**，只产出 unsigned。dev 包名由 `AppScope/app.template.json5` 派生（impl-08）。
- devecocli 读的是 `AppScope/app.json5` 的 bundleName（不认 product 级覆盖），所以生成 dev 签名
  前后会临时改写再还原。
- 装机必须有签名：未签名 HAP 装不上（设备报 9568320），`ohos:run` 在 install 前就会失败。

`pnpm ohos:release` 固定 production、只使用 `release` product（不产出 dev 包），默认
`--signing release`：HAP 用该组签名后打 installer 模式 `.app` 并做 app 级签名。
`release` 组材料缺失或不可用时命令直接失败（退出码 1），不产出交付产物。
CI 跑 `pnpm ohos:release -- --signing "$OHOS_SIGNING_GROUP"`，仓库 Variables 的
`OHOS_SIGNING_GROUP` 默认 `release`。

`release` 组用 app-dev 材料：`storeFile` 是 app-dev 的 p12（`keyAlias` 为 `app-dev`），
`certpath` 是 app-dev 的 cer 证书链（DevID 证书链，leaf 主体形如
`CN="<开发者名>",DevID`），`profile` 是 `developer_id` 形态的 Provision Profile
（`app-distribution-type=developer_id`，不绑 UDID）。debug 组（`default`）是 debug 证书 +
debug profile，不满足本地安装的 Developer ID 要求。

### 打包期原生二进制自签

随包 ELF 在真机上能否 exec，闸门是 **OHOS 二进制签名**：ELF 的 `.codesign` 段由 BinSec 的
`CheckSigned` 校验，缺该段一律 EACCES。签名与路径、执行位、noexec 无关；执行位是 exec 的
**必要非充分**条件（0755 仍会被拒）。应用的 bundle/el2/storage 挂载都没有 noexec。这条闸门只在
Developer-ID 安装形态（`develop_tools_hap` 域）强制，两个安装形态的域对照见
[impl-04](impl-04-权限文件与凭据.md)「两个 SELinux 域与二进制签名闸门」。

**自签对象只有 ZCodeX 自己的随包资产**：HAP 内 `resfile/resources/tools` 下由 `build-ohos.ts`
的 `stageTools()` 拷进去的 ELF。打包期不碰用户环境里的可执行文件（command-line-tools、brew、
用户自己的工具链）：用户工具链 ELF 被签名闸门拦下时如何处理是 agent 的决策，知识在内置 skill
`ohos-dev`（判据与处理路径见 [impl-07](impl-07-设备通道与调试.md)）。

自签在打包期完成，零凭据。工具是 CLT 里的 `binary-sign-tool.jar`
（`<CLT>/sdk/default/openharmony/toolchains/lib/binary-sign-tool.jar`，主类
`com.ohos.hapsigntool.BinarySignTool`），走 `SelfSignSignProvider`：

```bash
java -jar <CLT>/sdk/default/openharmony/toolchains/lib/binary-sign-tool.jar sign \
  -mode localSign -selfSign 1 -keyAlias <alias> \
  -inFile <in.elf> -signAlg SHA256withECDSA -outFile <out.elf>
```

- `-selfSign 1` 是必需的：不带它会报 `Param {keystoreFile} is required`。自签不需要 keystore、
  密码、证书或任何私钥材料。
- `keyAlias` 只是一个固定名（不含凭据语义），自签不据此取密钥。
- 签名内容是 32 字节摘要，只表达完整性，不是身份凭证；设备接受结构合法的自签 `.codesign`。
- 工具会重写 ELF（体积 +6.3–7.5 KB，新增 4096 字节 `.codesign` 段，其中 296 字节非零），
  因此签名必须是该 ELF 的**最后一步变换**：事后改动任一字节都会导致 merkle root 不匹配，
  真机表现为 EPERM。
- 校验用 `display-sign`：

```bash
java -jar <CLT>/sdk/default/openharmony/toolchains/lib/binary-sign-tool.jar display-sign -inFile <signed.elf>
```

期望输出含 `code signature is self-sign` 与 `display-sign success`。

**只签能跑的 ELF。** 打包期解析每个随包 ELF 的 `PT_INTERP`：

| 情形                                    | 处理                                            |
| --------------------------------------- | ----------------------------------------------- |
| 无 `PT_INTERP`（静态链接）              | 签                                              |
| `PT_INTERP` 在 OHOS 存在（musl loader） | 签                                              |
| `PT_INTERP` 在 OHOS 不存在（glibc）     | 跳过，并记录原因（真机上会由 EACCES 变 ENOENT） |

设备上只有 `/lib/ld-musl-aarch64.so.1`，`/lib/ld-linux-aarch64.so.1` 不存在，因此 glibc 动态
链接的随包工具（`bfs`、`ugrep`）签名后在真机上是 ENOENT 而不是可执行。这类文件在打包期被跳过
并给出明确原因，不静默跳过。

**执行位置。** 签名发生在 `build-ohos.ts` 的 `stageTools()` 之后：先按字节拷进
`resResourcesDir/tools/<toolId>`，再对拷进来的副本签名。工具会重写 ELF，所以签名先写临时文件
再原子替换原文件，不在原文件上就地覆盖。

**与 HAP 签名的先后。** `bundle-ohos.ts` 的 `assembleHap` 把 resfile 打进 HAP，
`sign-ohos.ts` 再做 HAP 签名。因此 ELF 自签必须落在 `stageTools()` 之后、HAP 组装之前：
HAP 签名只覆盖 HAP 容器本身，不改写 HAP 内各条目的字节，随包 ELF 的 `.codesign` 段原样保留
（HAP 内条目与 resfile 源文件逐字节一致）。

### CI 用的工具链

CI 配置在 `.github/workflows/ohos-hap.yml`，要点：

- command-line-tools 用 Linux 版 26.0.0.851 官方原包，分卷托管在 [GitCode ohos-tools Release v26.0](https://gitcode.com/yuanbaobaoo/ohos-tools/releases/v26.0)
  （`commandline-tools-linux-x64-26.0.0.851.zip.part1/part2`，`cat` 合并），sha256 锁定校验；
  `OHOS_CLT_URL` 可以覆盖成任意整包直链。CI 自己装好 CLT 并设 `DEVECO_CLI_CLT_PATH`，
  所以 `postinstall` 的环境检查在 CI 里跳过（`CI` 变量），流水线不会重复下载。
- 同一批资产也是本地自动获取的来源：`ohos-clt.ts` 里按平台 pin 了 windows-x64（26.0.0.865）、
  linux-x64（26.0.0.851）、darwin-arm64（26.0.0.865）的分卷名与 sha256。**升级 CLT 时这两处
  （CI workflow 与 `ohos-clt.ts`）必须一起改**，否则本地/CI 会取到不同版本。
- 同一个 Release 里还托管了 HarmonyOS(aarch64) 的 CLT 分卷（例如
  `commandline-tools-harmonyos-26.0.0.201.tar.gz.part00/part01`），仅归档、未纳入自动获取清单
  （鸿蒙 PC 是部署目标，不是构建机）。直链必须是
  `.../ohos-tools/releases/download/v26.0/<资产>` 这种形态；`.../releases/v26.0/download/<资产>`
  返回的是前端壳，下不了。
- Electron 运行时同样从 GitHub Release `tools` 取：新 clone 跑一次 `pnpm ohos:setup` 要下 368MB
  （含未裁剪的调试库），CI 每次无缓存时也要下，这是选官方原包的既定代价；本地之后命中已解出的
  `ohos/` 资源，不重复下载。
- amd64 容器要 `apt install libgl1 libx11-6`：HMS 工具链的 `libimage_transcoder_shared.so` 运行时
  依赖它们，缺了 CompileResource 会失败。io_uring 补丁是纯 Node 实现，不需要 python3。
- CI 在构建后断言随包原生 ELF 的自签状态：HAP 内 `resources/resfile/resources/tools/**` 的每个 ELF
  都要有 `.codesign` 段且 `display-sign` 通过，并且要么无 `PT_INTERP`、要么其解释器在 OHOS 存在。
  断言失败时步骤以 `::error::` 报错并让 job 失败。
- workflow 产出签名 `.app` 并发布 Release（含 `sha256.txt` 与 `ZCode-latest-ohos-arm64.app` 别名）。
  当前已发布的 Release（`v4.2.0-ohos-patch1`）资产是未签名 HAP——签名 `.app` 这条发布路径还没有
  产出过 Release。

## 什么进仓库、什么不进

`pnpm install`、`pnpm ohos:bundle`、`pnpm ohos:sign`、`pnpm ohos:run` 能生成的产物一律不入库。

**不入库**

| 类别                 | 内容                                                                                                                                                                                         |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 依赖与缓存           | `node_modules/`、`dist/`、`out/`、`oh_modules/`、`.hvigor/`、`build/`、`hnp/`                                                                                                                |
| 工具链与编译输入缓存 | `packages/desktop/.cache/`：`ohos-clt/`（CLT，下载包 2.1–2.7GB、解压后约 7.5GB）、`ohos-native/`（Node 头文件 + sqlite 融合源，约 69MB）。仓库 `.gitignore` 的 `.cache` 规则覆盖，命中即复用 |
| 机器相关配置         | `.env`（CLT 路径）、根 `build-profile.json5`（含签名材料；只入库 `build-profile.template.json5`）、`AppScope/app.json5`                                                                      |
| 组装产物             | `web_engine/src/main/resources/resfile/resources/`                                                                                                                                           |
| Electron 运行时      | 三件 .so、启动器、`chrome_*.pak`、`icudtl.dat`、`resources.pak`、快照、`locales/*.pak`、`vulkan/`；`hnp/lib/arm64-v8a/` 下的 .so 副本由脚本同步                                              |
| HAP 资源             | `config/`、`glm/`、`tools/`、`icon.png` 由 build-ohos 硬校验后 staged，缺 glm/tools 直接失败（`--skip-agent` 只跳 glm），免得产出装机不可用的包                                              |
| 原生适配产物         | `zcode_sqlite.node`、`ohos_asset_keyring.node`、`libzcode_exec_shim.so`，由 build-ohos.ts 按需编译并拷进 HAP libs                                                                            |

**入库**：源码与模板（`build.sh`、`.cpp`、`build-profile.template.json5`、字体与 OFL 等），
锁文件（`pnpm-lock.yaml`、`oh-package-lock.json5`）保留以保证可复现。

**例外**：模块级的 `<module>/build-profile.json5`（`entry`、`web_engine`）不含机器信息，hvigor 在工程
配置阶段又强制要求，缺了报 `00304056 Not Found`，所以必须入库。忽略规则因此只锚定根目录的
`/build-profile.json5`。

### 应用图标

鸿蒙启动器图标 `AppScope/resources/base/media/app_icon.png` 为 1024×1024、8 位 RGBA PNG，矢量源是
`packages/desktop/build/zcodex-app-icon-ohos.svg`：底板是 `rx=144` 的圆角矩形，填充 `#161819 → #020202`
的纵向渐变，圆角外全透明；图标符号的几何与产品 logo 源 `packages/ui/src/assets/zcodex-logo.svg` 一致，
占画布宽约 69%、高约 59%。`startIcon.png` 是它的同字节副本。启动窗口图 `startWindowTransparent.png`
为 256×256 全透明 PNG。OHOS 打包时把该启动器图标复制为应用运行时资源图标
`resfile/resources/icon.png`。

## 设备类型与本地安装

本应用只支持 PC/2in1，不支持平板：

- `packages/desktop/ohos/entry/src/main/module.json5`、`packages/desktop/ohos/cua/src/main/module.json5`、`packages/desktop/ohos/web_engine/src/main/module.json5` 的 `deviceTypes` 均为 `["2in1"]`；`packages/desktop/ohos/entry/src/ohosTest/module.json5` 也是 `["2in1"]`。
- `web_engine` 的 vendor 适配层保留的 `deviceInfo.deviceType === 'tablet'` 运行时分支是上游惰性分支，不改变设备类型声明。

本地安装（侧载）要求（官方《本地安装应用开发指导（PC/2in1）》）：

- `deviceTypes` 仅 `2in1`，用 Developer ID 证书 + Developer ID Profile 签名。
- 产物是 `.app`（installer 模式：根目录 `manifest.json` + `Contents/<目录>/*.hap`），需 app 级签名（`hap-sign-tool sign-app`），内层 HAP 也需自身签名。
- `.app` 的装机走系统应用安装器：`hdc install` 装 `.app` 直接失败（9568446）。装法与实测行为见下「`.app` 装机路径」。

### `.app` 装机路径（真机实测）

环境：HUAWEI MateBook Pro / HAD-W24 7.0.0.136(SP7C00E100R13P5) / API 26。

- 前置：设置 > 隐私和安全 > 高级 打开「允许来自非应用市场的应用」。
- 安装器是 AppGallery 的 `appInstall4Developer` 模块，窗口标题「应用安装器」。它不能 `aa start` 拉起
  （UIExtensionAbility，报 `10100102`）；对 `.app` 做隐式 `viewData` 打开只会弹系统「选择打开方式」
  面板，没有系统处理器。
- 触发方式：`.app` 放在用户 Downloads（`/storage/Users/currentUser/Download/…`）下，用户在
  文件管理 → 下载 里双击该文件。Windows 宿主用 `hdc file send` 推文件时落到该目录的物理路径
  `/storage/media/100/local/files/Docs/Download/…`（`hdc shell` 解析不了 `/storage/Users/currentUser`，
  也读不到 GUI 侧 `/data/local/tmp` 的副本；见 [impl-07](impl-07-设备通道与调试.md)「取证命令」）。
- 对话流：正在查验 → 应用卡片（版本、开发者、「应用市场无法验证…」提示 + 风险勾选，勾选后
  「继续安装」可用）→ 系统提示「请输入锁屏密码」（设备锁屏凭据，由安装器索取；安全窗口，截图为
  黑屏）→ 正在安装 → 安装成功。全程约 3 分钟。
- 同 versionName/versionCode 的覆盖安装被接受，且是原地升级：只有 `updateTime` 变化，
  `installTime`、uid、登录态与已授权限保留。
- Developer-ID 签名组的 HAP 可以 `hdc install -r` 装机（debug 证书签的 HAP 不满足本地安装的
  Developer ID 要求）。

`pnpm ohos:release` 直接产出签名 `.app`（默认签名组 `release`），步骤是
bundle(release, production) → HAP 签名（`release` 组）→ installer 模式 `.app` 打包 →
app 级签名 → 验签 → 复制到 `packages/desktop/dist/`。实现落点是
`packages/desktop/scripts/ohos-app-pack.ts`（installer 打包 + app 级签名 + 验签）与
`packages/desktop/scripts/release-ohos.ts`（编排）。

### 为什么直接调 SDK jar

CLT 26.0.1.450（hvigor 6.26.22）的 build-profile schema 不接受 `packOptions.installerMode`，
`hvigor-ohos-plugin` 的 `PackageApp` 只产出 `--mode app` / `--mode fastApp`；
`hvigorw assembleApp` 出不了 installer 模式 `.app`。installer 形态因此直接调 SDK 的两个 jar：

| 工具               | 位置                                                                |
| ------------------ | ------------------------------------------------------------------- |
| `app_packing_tool` | `<CLT>/sdk/default/openharmony/toolchains/lib/app_packing_tool.jar` |
| `hap-sign-tool`    | `<CLT>/sdk/default/openharmony/toolchains/lib/hap-sign-tool.jar`    |

`app_packing_tool` 的真实用法（`-h` / `--help` 不被识别，会误落到 verify 模式，不要用它们探测）：

```bash
java -jar app_packing_tool.jar --mode installer --contents <目录> --out-path <file.app> [--force true|false]
```

- `--out-path` 必填；`--force` 默认 false。
- `--contents` 下**每应用一个直接子目录**，子目录名会进 manifest 的 `apps[].path`。
- 输出是 STORE ZIP（内层 HAP 不做二次压缩）。
- installer 模式的 manifest 由工具自动生成，形状：

```json
{
  "version": 1,
  "distributionType": "developer_id",
  "apps": [
    {
      "bundleName": "io.github.yuanbaobaoo.zcodex",
      "versionCode": 40200501,
      "versionName": "4.2.0-ohos-patch1",
      "minAPIVersion": 60002022,
      "path": "Contents/zcode",
      "coreApp": true
    }
  ]
}
```

`distributionType` 是 `developer_id`；`apps[].path` 是 `Contents/<子目录名>`；`coreApp` 为 true。
`ohos-app-pack.ts` 在打包后回读 manifest，`distributionType` 不是 `developer_id` 即失败
（debug 组打出的包装不上）。

`hap-sign-tool sign-app` 的必填参数集：

```
-mode localSign -keyAlias <alias> -appCertFile <cer> -profileFile <p7b>
-inFile <in.app> -outFile <out.app> -signAlg SHA256withECDSA
-keystoreFile <p12> -keystorePwd <明文> -keyPwd <明文> -inForm zip
```

- `-inFile` 与 `-outFile` 必须是不同路径（脚本先写临时文件再覆盖）。
- `-pwdInputMode 1` 是交互式输入（`System.console()`），只在真实终端下可用；管道输入会被拒
  （`Console not available. Please run in a terminal environment.`）并以空密码失败。
  非交互场景用默认的 `-pwdInputMode 0`，明文密码经 argv 传给 `java` 进程，
  **同一主机上可被进程列表看到**，存在窗口期；脚本不打印该命令，失败输出也不回显密码。
- app 级签名以 **ZIP signing block** 形式追加，不新增 zip 条目：`unzip -l` 仍只见
  `manifest.json` + `Contents/.../*.hap`。

`hap-sign-tool verify-app` 的必填参数是 `-inFile`（待验签的 `.app`）、`-outCertChain`、
`-outProfile`（缺 `-outProfile` 会有 WARN）。成功输出含
`Find Hap Signing Block success, version: 3, block count: 2`。脚本把导出的 cert chain 与
profile 写到临时目录后立即删除，不留在仓库或 `dist/`。

### 明文密码从哪来

- build-profile 只存 DevEco 密文（`storePassword` / `keyPassword`，86 字符小写 hex，
  AES-128-GCM），app 级签名要的是明文。
- 明文由 CLT 内 hvigor 的 `decipher-util.js` 解出：
  `<CLT>/hvigor/hvigor-ohos-plugin/src/utils/decipher-util.js` 的
  `DecipherUtil.decryptPwd(dirname(storeFile), <密文>, <字段名>)`
  （PBKDF2-SHA256 10000 次 + AES-128-GCM，密钥来自 `dirname(storeFile)/material/{fd,ac,ce}`）。
- 前置：`dirname(storeFile)/material/` 下有 `fd`（3 项）、`ac`（1 项）、`ce`（1 项）三份材料。
- 退路：环境变量 `ZCODE_OHOS_SIGNING_STORE_PASSWORD` 与 `ZCODE_OHOS_SIGNING_KEY_PASSWORD`
  直接给明文（对本次选中的签名组生效），用于拿不到 DevEco 材料的机器。
- 明文只驻内存：不写日志、不落盘、不回显命令。

### 内层 HAP 的签名

内层 HAP 必须用 `release` 组签（`developer_id` profile）。app 打包工具接受未签名 HAP，
那种 `.app` 装不上，脚本不使用这种输入。

## 常用命令

`pnpm ohos:setup` 一次备齐三类输入：CLT（下载 2.1–2.7GB、解压后约 7.5GB，落在
`.cache/ohos-clt/`）、Electron 运行时（368MB，落到 `ohos/` 资源目录）、原生编译输入（Node 头文件 +
sqlite 融合源，约 13MB，落到 `.cache/ohos-native/`）。构建命令只校验，缺了会提示先跑它；之后都命中本地。

```bash
pnpm ohos:bundle                    # 未签名正式包（product=release）→ packages/desktop/dist/
pnpm ohos:bundle -- --product dev   # 未签名 dev 包（产物留在 ohos/entry/build/dev/）
pnpm ohos:sign                      # 签 dev 包（--product dev --signing dev）
pnpm ohos:sign -- --product release --signing release   # 签正式包
pnpm ohos:run                       # bundle(dev) → sign(dev) → 装到 hdc 可见设备并启动（~30s）
pnpm ohos:run -- --build            # 全量闭环（~120s）：desktop 生产构建 + agent CLI 一起重建
pnpm ohos:run -- --agent            # 只重建 agent CLI 包（改 apps/zcode-cli 后用）
pnpm ohos:run -- --hqf --device <sn># 增量热推：hqf 打包+签名 → quickfix → 重启（~8s）
pnpm ohos:release                    # 正式发布（固定 production；默认签名组 release，产出签名 .app）
```

- `bundle` 用 `-p properties.enableSignTask=false` 关掉 hvigor 签名，只出 `*-unsigned.hap`；
  `sign` 再跑一次 `assembleHap`，命中增量后只重跑 SignHap（实测 ~4s）。
- `release` 的交付物是 installer 模式签名 `.app`（`dist/ZCode-<版本>-ohos-arm64.app`），
  内层 HAP 与 `.app` 各签一次；形态与工具参数见「设备类型与本地安装」。
- `--hqf` 是 `run` 的增量分支：hqf 的打包与签名在 hvigor 里不可拆（SignHqf 由 signingConfig
  是否存在决定），实现集中在 `packages/desktop/scripts/ohos-hqf.ts`；无基线、未安装、有删除、
  超阈值（200 文件 / 50MB）或 quickfix 失败时自动回退全量。
- `--build` 必须隐含 agent 重建：glm 默认从 `bundled-agents` 的已有产物 stage，漏掉这一步会把
  `apps/zcode-cli` 的改动静默撤掉（官方插件会整体消失）。

手动分步（HAP 级，调试用；正式交付走 `pnpm ohos:release`）：

```bash
node packages/desktop/scripts/bundle-ohos.ts
cd packages/desktop/ohos && hvigorw assembleHap --mode module -p product=release -p buildMode=debug -p properties.enableSignTask=false --no-daemon
node packages/desktop/scripts/sign-ohos.ts --product release --signing release
hdc install -r packages/desktop/ohos/entry/build/release/outputs/release/zcode-release-signed.hap
```

手动分步（开发身份，product=dev，身份表见 [impl-08](impl-08-开发包与数据根.md)）：

```bash
node packages/desktop/scripts/bundle-ohos.ts --product dev
node packages/desktop/scripts/sign-ohos.ts --product dev --signing dev
hdc install -r packages/desktop/ohos/entry/build/dev/outputs/dev/zcode-dev-signed.hap
hdc shell "aa start -a EntryAbility -b io.github.yuanbaobaoo.zcodex.dev"
```

开发包和正式包可以同机共存。

## 常见坑

| 现象                                                                         | 原因与处理                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "1 秒构建成功"，装上还是上一版                                               | hvigor 增量不感知 resfile 变化。手动装机前清 `packages/desktop/ohos/{.hvigor,entry/build,web_engine/build}`，bundle/dev 脚本已自动处理                                                                                                                                                                                                                                                                                 |
| `aa start` 报 10106102                                                       | 设备锁屏。developer mode 不会自动解锁，手动解锁后重试                                                                                                                                                                                                                                                                                                                                                                  |
| 看不到应用日志                                                               | main 进程的诊断输出进 hilog（tag `Electron`）：stderr 侧的 `console.error` / `logger.error` / `logger.warn` 进 hilog，记为 `E` 级；stdout 侧的 `console.log` / `logger.info` 也进 hilog，记为 `I` 级。早引导阶段（`index.ts` 首个 import 的模块求值）的 `console.log` 观测不到，早引导诊断一律用 `console.error`。默认缓冲几十秒就被系统日志滚没，先 `hdc shell "hilog -G 16M"`，再 `hdc shell "hilog -x -T Electron"` |
| HAP libs 里 .node/.so 的 md5 对不上                                          | hvigor 会 strip 去符号，正常现象。对账用行为验证，别按 md5 判断产物是否更新                                                                                                                                                                                                                                                                                                                                            |
| 报「没有 `<平台>` 的 command-line-tools 自动获取源」                         | 当前平台/架构不在自动获取清单里（清单见 `ohos-clt.ts`）。手动装 CLT 后设 `DEVECO_CLI_CLT_PATH` 或把 `bin/` 加进 PATH                                                                                                                                                                                                                                                                                                   |
| 构建报「Electron 运行时或 resfile 资源缺失」                                 | 构建期只校验不下载：先跑 `pnpm ohos:setup`（或单跑 `fetch-ohos-runtime.ts`）                                                                                                                                                                                                                                                                                                                                           |
| 构建报「未找到 Node 头文件 / sqlite 融合源」                                 | 同上：`pnpm ohos:setup` 一并备齐原生编译输入（约 13MB），也可手工预热 `ohos-native-deps.ts`                                                                                                                                                                                                                                                                                                                            |
| 报 `require is not defined in ES module scope`（`hvigorw.js` / `pm-cli.js`） | CLT 缓存目录缺 CJS 标记：仓库根是 `"type":"module"`。删掉 `packages/desktop/.cache/ohos-clt` 重跑，或在 `<版本>/package.json` 写 `{"type":"commonjs"}`（脚本会自动补，手工拷贝的包不会）                                                                                                                                                                                                                               |
| `pnpm ohos:setup` 后多出 `.env`                                              | 预期行为：脚手架生成/回写 CLT 路径。`.env` 已 gitignore，不要提交                                                                                                                                                                                                                                                                                                                                                      |
| Windows 报「未找到 command-line-tools（hvigorw）」                           | 手工准备过 CLT 但位置不对：`DEVECO_CLI_CLT_PATH` 要指向 `bin/` 的上一级（Windows 包入口是 `bin\hvigorw.bat`）。不设也行——`pnpm ohos:setup` 会取                                                                                                                                                                                                                                                                        |
| Windows 报「未找到 OHOS SDK clang」                                          | Windows 版 SDK 的目标包装器是 sh 脚本，脚本只用 `clang.exe`。确认 `sdk\default\openharmony\native\llvm\bin\clang.exe` 存在，且 `DEVECO_CLI_CLT_PATH` 指向的是 CLT 根（`bin/` 的上一级）                                                                                                                                                                                                                                |
| Windows 报「无法获取 Node 头文件」                                           | 本机 Node 安装不带 `include/node`，且从 npmmirror / nodejs.org 取头文件失败。可手工把 `include/node/node_api.h` 放进 `packages/desktop/.cache/ohos-native/node-headers/node-v<版本>/`                                                                                                                                                                                                                                  |
| 跑过 `pnpm typecheck` 后，`--skip-build` 打包或推设备装出的是旧 host 代码    | 根 `pnpm typecheck` 的 `tsc -b` 会把编译输出写进 `packages/desktop/out/host`，覆盖 tsup 产出的 host 入口 `index.js`（`packages/desktop/tsconfig.host.json` 没有设 `noEmit`，与上游一致）；`out/` 的合法生产者只有 tsup。源码变更后跑过类型检查，再用 `--skip-build` 打包或推设备之前必须重新完整构建                                                                                                                   |
| 比对文件时 `diff` 没有输出、退出码也是 0                                     | PATH 上的 `diff` 是 OHOS command-line-tools 自带版本（`sdk/default/openharmony/toolchains/diff`），对内容不同的两个文件静默返回空、退出码 0；文件比对用 `/usr/bin/diff` 或 `git diff`                                                                                                                                                                                                                                  |

### 调试端口（两个，别混）

| 端口 | 归谁                                                                              | 怎么用                                                                                                                                                             |
| ---- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 9229 | renderer 的 Chromium DevTools（main 启动时设置的 `--remote-debugging-port=9229`） | `hdc fport tcp:9229 tcp:9229` 后开 `chrome://inspect`，能取 DOM 和 Performance trace；仓库的真机 UI 自动化（`ohos-device-cdp.ts` 的 `ZCODE_CDP_BASE`）默认连这个口 |
| 9330 | main 进程的 Node inspector（厂商默认参数 `--inspect=9330`）                       | 需要调试 main 时单独 fport                                                                                                                                         |

厂商默认参数里的 `--inspect`（默认 127.0.0.1:9229）会抢占 9229，导致
`remote-debugging-port` 绑定失败，`chrome://inspect` 里只能看到 `node.js/…` 的 Node target，
`ohos-device-cdp.ts` 报 `no page target`（真机实测确认）。因此 `--inspect` 固定在 9330，9229 留给
renderer。

真机 UI 自动化的用法见 `packages/desktop/scripts/ohos-device-cdp.ts` 头注。
