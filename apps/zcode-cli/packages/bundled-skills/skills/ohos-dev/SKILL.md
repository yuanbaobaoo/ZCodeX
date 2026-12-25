---
name: ohos-dev
description: "在鸿蒙 PC 上创建、构建、签名、安装、调试鸿蒙应用（ArkTS/HAP），或了解其开发方式与环境时使用：发现 OHOS SDK，用 devecocli 或 hvigorw 构建，用应用自带的 hdc / hdc-direct 驱动设备，读 hilog，避开沙箱坑。"
when_to_use: "用户要做鸿蒙应用开发，或询问开发方式、工具链与环境时使用；与开发无关的系统环境查看、设备信息、日常桌面操作不要用本技能，直接用 Bash 采集或交给 Computer Use。"
---

# 在本机开发鸿蒙应用

你运行在鸿蒙 PC 上的 ZCode 应用里。硬性依赖只有 `node` 与应用自带的设备客户端（`hdc` /
`hdc-direct`，两者等价）；OHOS SDK、`devecocli`、`hvigorw`、`python` 都可以由用户以任意
方式提供（命令行工具、DevEco Studio、brew、npm、手工解包）。**要做的是发现它们，而不是
假定某一种安装布局。**

> **边界**：本技能服务鸿蒙应用开发——既包括实际创建、构建、签名、安装、调试，也包括用户询问开发方式、
> 工具链和环境。与开发无关的普通系统巡检（只想看系统版本、设备信息或做桌面操作）不要走下面的环境门禁
> 和 SDK 发现：系统使用、终端、Harmonybrew 的问题加载 `ohos-guide`，其余用普通 Bash 采集或交给 Computer Use。

## 0. 环境门禁（实际动手开发时执行）

> 只是了解开发流程、问概念时不必跑本节；确认要做工程、构建或装机时再执行。
> 这不是系统巡检清单——与开发无关的系统/设备环境查询跳过本节和 §1。

```sh
command -v node || echo 缺少:node
command -v hdc || echo 缺少:设备客户端
command -v devecocli || echo 可选缺失:devecocli
command -v devecocli >/dev/null && devecocli auth status 2>&1 | head -5   # 可选：登录态/签名材料可用性
echo "$ZCODE_OHOS_REAL_HOME"                                              # 可选：真实 home（未登录的判据）
```

- `node` 必须有：设备客户端就是一个 Node 程序。
- 设备客户端必须有：应用里的 `hdc` 与 `hdc-direct` 等价，都指向随包客户端；报缺失说明桥目录
  没生成，如实报告，不要到别的路径找替代品。
- `devecocli` 是**可选项**：用户的包源里有时，可以用 node/npm 安装（安装前先问用户）；
  没有就改用 `hvigorw` 构建。
- **签名材料先看**：`devecocli auth status` 不是已登录态时，签名会退回 OpenHarmony 默认证书、
  真机拒装。这一步早点问用户要材料，比构建完再返工便宜得多。
- **「未登录」先分清环境限制和真的掉线**：devecocli 的登录态是**持久的**——token 在真实 home 的
  `~/.config/deveco-cli/token.{dek,enc}`，跨进程、跨会话、应用重启都还在，只有显式
  `devecocli auth logout` 才清掉。devecocli 按 `$HOME` 解析凭据目录（**不看
  `XDG_CONFIG_HOME`**）：真实 home 不可读时启动器不注入凭据目录，`auth status` 就报未登录。
  这是**环境限制，不是掉线**，不要据此重新 `auth login`。判据：真实 home 可读 →
  `auth status` 的结论可信；真实 home 不可读 → 按环境限制处理并上报。
- `node` 和设备客户端都没有时：**停下**，说清缺什么、怎么补，然后问用户；
  不要开始写工程代码，不要猜 CLT 绝对路径，也不要把 token 花在跑不起来的构建上。
- **不自行修用户环境的可执行文件**：可执行文件不可执行时（缺执行位、缺签名、被平台拦下），
  ZCodeX 侧会按需原地签真实工具链 ELF——只读判据 → 同目录临时文件签名 → 原子替换（§5.2）。agent 不要
  自己 `chmod`、不要自己签任何文件、不要把用户文件复制到别处再签、不要自己跑 `selfsign` 写任何东西。
  ZCodeX 侧也失败时停下报错并上报，带上路径与原因；兜底命令序列见 §5.3。

## 1. 查找 OHOS SDK（三级降级，命中即停）

目标：把 `OHOS_SDK` 设为一个包含 `sdk/default/openharmony` 的根目录。按顺序尝试，
三级都失败才问用户。

**第 1 级 — 扫 `PATH`**（用户的 SDK 可能来自命令行工具、DevEco、brew 等）：

```sh
find_sdk_from_path() {
  for d in $(printf '%s' "$PATH" | tr ':' ' '); do
    [ -n "$d" ] || continue
    for cand in "$d" "$d/.." "$d/../.." "$d/../../.."; do
      [ -d "$cand/sdk/default/openharmony" ] && { printf '%s\n' "$cand"; return 0; }
    done
  done
  return 1
}
```

**第 2 级 — 从可执行文件位置反推**（`hdc` / `hvigorw` / `ohpm`）：

```sh
find_sdk_from_tool() {
  for tool in hdc hvigorw ohpm; do
    p="$(command -v "$tool" 2>/dev/null)" || continue
    rp="$(readlink -f "$p" 2>/dev/null || printf '%s' "$p")"
    # 桥目录里的是应用生成的镜像（.zcode/bridge），不是用户的 SDK，跳过
    case "$rp" in
      */.zcode/bridge/*) continue ;;
    esac
    case "$rp" in
      */sdk/default/openharmony/*) printf '%s\n' "${rp%%/sdk/default/openharmony/*}"; return 0 ;;
    esac
    dir="$(dirname "$rp")"; i=0
    while [ "$i" -lt 6 ]; do
      [ -d "$dir/sdk/default/openharmony" ] && { printf '%s\n' "$dir"; return 0; }
      dir="$(dirname "$dir")"; i=$((i + 1))
    done
  done
  return 1
}
```

**第 3 级 — 问用户**要 SDK 路径，然后用 `OHOS_SDK=<路径>` 重新构建（hvigor 还需要
`DEVECO_SDK_HOME=$OHOS_SDK/sdk`）。**绝不自己编一个路径。**

开始查之前，先看环境里已有的提示：`DEVECO_CLI_CLT_PATH`、`COMMAND_LINE_TOOL_PATH`、
`DEVECO_SDK_HOME`——它们可能已经指向 SDK 根。

## 2. 设备客户端：`hdc` 与 `hdc-direct` 等价

- **两者都由应用提供**：`~/.zcode/bridge/bin/hdc-direct` 是纯 Node 客户端，直接按 hdc 线协议
  连设备端 `hdcd` 的 TCP 端口（`$ZCODE_HDC_TARGET`），**不需要本地 hdc server，也不需要
  CLT**；同目录的 `hdc` 是转发器，`exec` 到 `hdc-direct`。
- **Agent Bash、应用内终端与脚本里两者可以混用**：两者走同一条路径——Agent Bash 的 `SHELL` 是
  应用沙箱里的 broker wrapper，broker 用 `/usr/bin/zsh -ilc` 执行并套用 ZDOTDIR 垫片，垫片在用户 rc
  之后把桥目录前置到 `PATH` 最前，裸 `hdc` / `hdc-direct` 同样落到随包客户端。桥目录没生成时如实
  报告，不要找别的路径替代。目标要显式传：

  ```sh
  hdc -t "$ZCODE_HDC_TARGET" shell id
  hdc-direct -t "$ZCODE_HDC_TARGET" shell id      # 同一条命令，两种写法都行
  ```

  环境变量缺失时用：`hdc tconn 127.0.0.1:$(param get persist.hdc.port)`。

- 支持：`list targets`、`shell "<命令>"`、`file send|recv`、
  `install <hap> [--launch <bundle> <ability>]`、`root`、`tconn`。`install` 不接受 `-r`
  （内部固定 `bm install -p <remote> -r -d`，重复装机本来就保留数据）。
- **`file` 只认设备路径，没有 `-b`**：随包 `hdc-direct` 的 `file` 子命令只有 `send` / `recv` 两个
  动作加两个位置参数（`file recv <远端路径> <本地路径>`）。`hdc file recv -b <bundle>` 会在 hdc
  协议层报 `[E005101] Invalid bundle name`——错误来自客户端/daemon 的协议处理，不是目标应用的
  问题；`-b` 还会被当成远端路径的一部分。
- **取应用产物的做法**：让目标应用自己把产物写到设备全局可读路径 `/data/local/tmp`，再
  `hdc -t "$ZCODE_HDC_TARGET" file recv /data/local/tmp/<file> <本地路径>`。设备侧的
  `/data/local/tmp` 跨进程共享、不随应用清理，取回后自己清掉（§4）。
- 首次运行会在 `~/.zcode/bridge/hdc/hdckey(.pub)` 生成密钥（`HDC_KEY_DIR`），设备弹一次「允许调试」——
  让用户点允许。密钥丢了或重装会再弹一次。
- `bm` / `aa` 是设备侧命令，统一这样走：`hdc -t "$ZCODE_HDC_TARGET" shell "bm …"`。
- 应用外的用户 shell 不在应用 PATH 上，那里用的是用户自己安装的 `hdc`；两边的结论不要混着讲。

### 关于 `devecocli`

应用在桥目录提供了一个 `devecocli` 启动器：它对**所有**子命令都把 `COMMAND_LINE_TOOL_PATH`
与 `DEVECO_CLI_CLT_PATH` 指向应用生成的镜像 CLT 根——镜像跟随真实 CLT，除 `toolchains/hdc`
转发到随包 `hdc-direct` 外，`node`/`ohpm`/`hvigor` 的被校验入口是镜像内的真实文件，其余
条目链接用户真实的 CLT。镜像里的 node 是包装脚本，固定 exec 真实 CLT 的 node，不复制副本、
不自签；真实 CLT 的工具链 ELF 由 ZCodeX 按需原地自签（§5.2）。所以 `device`/`log`/`ui` 能列到设备，
`build`/`create`/`signature`/`auth` 仍在真实 CLT 的目录树上工作。镜像根必须与真实 CLT
同步：真实 CLT 升级后重启应用重建，否则 devecocli 报
`Unsafe toolchain path: node resolves outside the toolchain root`。`command -v devecocli`
失败时启动器报 127，此时用 node/npm 安装（先问用户），或直接用 `hvigorw` 构建。某个子命令
在镜像根下出问题时，用 `ZCODE_OHOS_DEVECOCLI_REAL_CLT=1 devecocli …` 回到用户原环境排障。

- **登录拉不起浏览器时**：`devecocli auth login` 会打印
  `无法自动打开浏览器，请手动复制以下登录链接到浏览器打开：<链接>`，然后等本地回调，超时后
  `Error: Login failed`。这时把**完整链接原样**交给用户，并说明**必须在运行 devecocli 的这台机器上
  打开**（链接带本地回调端口 `port=<n>`，在别的机器打开回调不到）。登录是签名的硬门槛（§3.3），
  **不要把登录这条线搁置**去先做别的——把「等用户完成登录」作为当前唯一阻塞点告诉用户。
- **登录链接是一次性的，约 10 分钟过期**：链接过期是常态，不是登录态掉了——过期就重新执行
  `devecocli auth login` 取新链接，不要复用旧链接，也不要因为链接失效就认定需要重新登录
  （登录态是持久的，见 §0）。
- **换链前先结束上一个监听进程**：上一个 `auth login` 的回调监听还在跑的时候直接取新链接，两个
  回调端口会串起来，用户在浏览器里完成授权的是上一个链接。取新链接前先把上一个监听进程结束掉，
  再执行 `devecocli auth login`。
- **agent / 非交互终端用 `--no-prompt`**：`devecocli auth login --no-prompt` 直接打开浏览器、不等
  交互式 Enter 确认（`--help` 原文：*"Open the browser immediately without the interactive Enter
  confirmation (agents and non-interactive terminals)"*）。agent 会话、CI、无 TTY 的 shell 一律用它，
  不要用会卡在 Enter 上的交互式登录。

## 3. 创建 → 构建 → 签名 → 安装 → 调试

1. **创建工程**（有 `devecocli` 时优先）：

   ```sh
   devecocli create --project-path ~/Documents/Demo --app-name Demo --bundle-name com.example.demo
   ```

   工程写到用户指定的可写工作区。`Desktop` 受专用权限 `READ_WRITE_DESKTOP_DIRECTORY` 控制：
   已授予（且签名 Profile 的 allowed-acls 带上）时可以正常读写；未授予时 `readdir`/`mkdir` 报 EPERM，
   此时再请用户换到 `Documents`，不要默认说 Desktop 不可写。

   **模板没有可交互控件**：`devecocli create` 生成的 `entry/src/main/ets/pages/Index.ets` 只有文本
   控件，电脑控制只能截图读坐标，点不到东西。要让「点击 + 输入」都有可见证据，创建后立刻在
   `Index.ets` 里加一个 `TextInput` 和一个 `Button`（事件自己写），再往下走构建。模板由
   `devecocli create` 生成，仓库里没有现成的 ArkTS demo 模板可抄，不要到别处找。
2. **构建**：`cd <工程> && devecocli build --build-mode debug`。
   没有 `devecocli` 时，用第 1 步找到的 SDK：

   ```sh
   DEVECO_SDK_HOME=$OHOS_SDK/sdk HVIGOR_USER_HOME=$HOME/.hvigor \
     "$OHOS_SDK/node/bin/node" "$OHOS_SDK/hvigor/bin/hvigorw.js" --no-daemon assembleHap \
     --mode module -p module=entry@default -p product=default -p buildMode=debug \
     --analyze=off --parallel --incremental
   ```

   遇到 "permission denied" 先按 §5 判定是不是签名闸门；ZCodeX 侧会按需原地签真实工具链 ELF
   （只读判据 → 同目录临时文件签名 → 原子替换，§5.2）。agent 不要 `chmod`、不要自签、不要把文件
   复制到别处再试；ZCodeX 侧也失败就停下报错并上报（带上文件路径与原因），并给出可在 HiShell
   直接执行的命令序列（§5.3）。
3. **签名是唯一真正的门槛**：鸿蒙真机只安装华为调试材料签的 HAP。

   - 先看 `devecocli auth status`：不是已登录态时签名会退回 OpenHarmony 默认证书，
     `hdc install` 会被设备拒绝。**这时就停下问用户**要华为签名材料或已登录的
     `devecocli`，不要先构建，也不要循环重试。`auth status` 报未登录时，先按 §0 分清是环境限制
     还是真的没登录。
   - **先查有没有可复用的材料**：材料落在**真实 home** 的 `~/.ohos/config`（绝对路径是
     `$ZCODE_OHOS_REAL_HOME/.ohos/config`，见 §4；本节里的 `~` 恒指应用沙箱），文件名形如
     `default_<app>_<hash>=.{cer,csr,p12,p7b}`。生成前先看这个目录里有没有**绑定本 bundle +
     覆盖本机 UDID + 未过期**的 profile：p7b 内是 profile 的 JSON 片段，判据是
     `bundle-info.bundle-name` 等于本 bundle、`debug-info.device-ids` 含本机 UDID、
     `validity.not-after` 未过期。

     ```sh
     ls "$ZCODE_OHOS_REAL_HOME/.ohos/config" | grep '\.p7b$'
     strings -a "$ZCODE_OHOS_REAL_HOME/.ohos/config/<profile>.p7b" | grep -E 'bundle-name|device-ids|not-after'
     ```

     三项都对就直接用现成材料，不要重新 `signature generate`。
   - **只有缺失、过期、或没覆盖本机 UDID 时才生成**：用 `devecocli signature generate`。`--product`
     的默认值是 `default`（文件名 `default_*`），dev 组才是 `--product dev`（文件名 `dev_*`）——
     查目录时别只找 `dev_*`。正常情况下它自己就能看到设备；仍报 `No devices available.` 时补
     `--udid <本机 UDID>`。UDID 是设备序列号（形如 `59C0225513001654`），不是 `127.0.0.1:<port>`
     那个 target；拿不到就问用户，不要猜。
   - **p12 私钥密码不可读、不可复用**：它由 devecocli 随机生成并锁在 devecocli 的加密材料库里。
     判据只看上面那三个 profile 字段；不要去反查密码、翻材料库、反查 `cli.js`——这些是确定性失败。
4. **安装 + 启动**：

   ```sh
   hdc -t "$ZCODE_HDC_TARGET" install <hap> --launch <bundle> EntryAbility
   hdc -t "$ZCODE_HDC_TARGET" shell "bm dump -n <bundle>"
   hdc -t "$ZCODE_HDC_TARGET" shell "aa start -a EntryAbility -b <bundle>"
   hdc -t "$ZCODE_HDC_TARGET" shell "aa force-stop <bundle>"
   ```

   **改过源码就重签 + 重建 + 覆盖安装**：只 `install` 一个旧 HAP 覆盖不了新代码。重签（§3.3）→
   重新构建 → 再 `install` 覆盖，三步都要走；缺一步，设备上跑的还是旧包。

5. **日志**：`hdc -t "$ZCODE_HDC_TARGET" shell "hilog -x | grep <bundle>"`；
   看冷启动日志前先 `aa force-stop`（onCreate 只在冷启动打印）。
6. **UI 调试（仅限本工作区构建的应用）**：

   ```sh
   # 布局树：设备侧落盘，再 recv 回本机
   hdc -t "$ZCODE_HDC_TARGET" shell "uitest dumpLayout -p /data/local/tmp/layout.json"
   hdc -t "$ZCODE_HDC_TARGET" file recv /data/local/tmp/layout.json "$TMPDIR/layout.json"

   # 像素截图（3120×2080，换算成点击坐标）
   hdc -t "$ZCODE_HDC_TARGET" shell "snapshot_display -i 0 -f /data/local/tmp/shot.jpeg"
   hdc -t "$ZCODE_HDC_TARGET" file recv /data/local/tmp/shot.jpeg "$TMPDIR/shot.jpeg"
   ```

   两侧的 `/data/local/tmp` 不是同一个目录：`shell` 里写的是设备侧路径，你 Bash 里的同名目录是
   应用私有视图，文件必须先 `file recv` 回来才读得到。取回动作是
   `file recv <设备侧路径> <本地路径>`——**没有** `-b <bundle>` 这种按应用取的写法（§2）。
   设备侧的 `/data/local/tmp` 跨进程共享、不随应用清理，文件取回后自己清掉。驱动无关应用或
   系统 UI 不是你的职责，交给 Computer Use。

## 4. 环境事实（先读）

- `~` 恒指应用沙箱：`echo $HOME` 得到 `/data/storage/...`。真实用户 home 在
  `/storage/Users/currentUser/...`，由 `ZCODE_OHOS_REAL_HOME` 标出；用户文件路径一律写全。
- **devecocli 的凭据目录跟 `$HOME` 走，不跟 `XDG_CONFIG_HOME`**：登录 token 落在真实 home 的
  `~/.config/deveco-cli/token.{dek,enc}`，签名材料落在真实 home 的 `~/.ohos/config`。真实 home
  不可读时这些路径注入不了，`devecocli auth status` 报未登录是环境限制，不是掉线（§0）。
- 两个环境快照互不等价：`ZCODE_OHOS_USER_FILE_ACCESS`（`1`/`0`）是用户目录读写的实际
  生效状态（判据是真实 home 能不能读），`ZCODE_OHOS_FULL_DISK_ACCESS`（`1`/`0`）只是
  「访问全盘文件」这个可选增强开关。系统设置改了之后，用户目录位要新会话才变，全盘位
  下一次 Bash 就生效。
- **HarmonyOS 工程路径必须是 ASCII**：`devecocli create` 会报
  `Project path can only contain letters, digits, dots, underscores, hyphens or slashes (/)`，
  `hvigor` 报 `00306003 Specification Limit Violation: Invalid project path`（允许空格、括号、
  `@`，但**不允许中文**，且父目录同样不能含中文）。工作区目录可以叫中文名，但 HarmonyOS 工程
  必须放在纯 ASCII 路径下。遇到中文工作区：先向用户说明这是 DevEco 工具链限制，建议把工程放到
  如 `~/Documents/demo` 或重命名目录；**不要静默换到别的目录继续做**，也不要声称是鸿蒙平台或
  zcode 不支持。

- `Desktop` 需要**专用受限权限** `ohos.permission.READ_WRITE_DESKTOP_DIRECTORY`
  （user_grant / system_basic），必须随 debug Profile 的 allowed-acls 下发。**已授予时可以正常
  readdir/mkdir**；未授予时即使有 `ACCESS_USER_FULL_DISK` 与用户目录权限，真机对 `Desktop`
  仍是 `EPERM`，而 `Documents`/`Download`/家目录其它目录可写。本应用已声明该权限（真机 7.0.0.115 验证通过）。
  工作区在 `Desktop` 下且 `ls` 报 `EPERM` 时，先确认权限已授予、manifest 与 Profile ACL 都包含它；
  仍失败再请用户换可写目录。**不要仅凭目录名就判断 Desktop 不可写。**
- 你 shell 里的 `/data/local/tmp` 是应用私有视图，不是设备全局目录。设备侧（`hdc shell` 写的那一侧）
  的 `/data/local/tmp` 是全局目录，跨进程共享、不随应用清理。
- 临时文件用 `$TMPDIR`（host/终端为 `~/.zcode/tmp`），不要硬编码 `/tmp`：`/tmp` 是设备真实
  userdata 目录，应用凭 `expert` 组可写，但会跨进程共享、不随应用清理。
- 截图、layout dump 这类运行产物一律写 `$TMPDIR` 或工程外：工程目录只放源码与构建产物，
  不要把临时文件留在用户的工程里。
- 随包的 `rg`/`find`/`ugrep` 没有可执行位：用 `/bin/grep` 和 `/usr/bin/find`。
- 有的工具链 `node` 没可执行位或被签名闸门拦下：如实报告路径与原因，不要自己 `chmod` 或自签；
  ZCodeX 侧会按需原地签真实工具链 ELF（§5.2）；ZCodeX 侧也失败时给出可在 HiShell 直接执行的
  命令序列（§5.3）。

## 5. 可执行文件不可执行：签名闸门、判据与处理路径

### 5.1 根因判据

ZCodeX 应用进程（uid 20020264，SELinux `u:r:develop_tools_hap:s0`）execve 用户环境里的 ELF
时，平台强制**二进制签名校验**（BinSec `CheckSigned`）：ELF 的 `.codesign` 段缺失、或段头无效，
一律被拒，报 `Permission denied` / 退出码 126。**执行位只是必要条件**：属主、组、模式都满足
（例如 `file_manager` 组、`-rwxrwx---`）照样被拒——闸门看的是签名，不是权限位。

判定「是签名问题，不是文件损坏、不是权限位」的三条对照，命中即按签名问题处理：

- 同一 app 上下文里，同目录的其它原生二进制能跑（`hap-sign-tool` / `binary-sign-tool` /
  `ohos_packing_tool`）；
- HarmonyBrew 的 `node` 能跑（`selfsign --check` → `check ok`）；
- 出问题的那个文件 `selfsign --check` 失败（典型输出 `bad ElfSignInfo header` 或
  `no .codesign section`）。

对照事实：HiShell（uid 20020086、`u:r:hishell_hap:s0`）不做这项校验，同一个未签名文件在 HiShell
能正常执行。所以「文件在别的终端能跑、在 ZCodeX 里跑不了」= 签名问题，不是文件损坏、不是权限位。

### 5.2 ZCodeX 侧的处理（按需原地签真实工具链 ELF）

**范围**：ZCodeX 按需原地签真实 CLT 里的工具链 ELF；除此之外不改写用户环境的任何文件——不 `chmod`、
不 strip 用户其它文件、不改用户自己的配置与脚本、不做其它自修。工具链 ELF 原地自签**不影响该文件在
HiShell 下的执行能力**（HiShell 域不校验二进制签名）。

**触发时机**：懒执行，在每个 agent client 启动前完成；已有有效签名时这条路径是 no-op，只做只读检查。

**处理顺序**（ZCodeX 自己走，agent 只负责调用）：

1. **状态命中**：状态文件记的 size + mtime 与真实文件一致 → 跳过，连判据都不跑。
2. **只读判据**：`selfsign --check <真实文件>`；`check ok` → 该文件已有有效 `.codesign` 段，
   什么都不做。
3. **判据不通过 → 原子签**：`cp` 到同目录临时文件 `.zcode-sign-<name>.<pid>.<8位hex>` →
   `selfsign --strip <临时文件>` → `selfsign <临时文件>`（原地追加签）→
   `selfsign --check <临时文件>`（必须 `check ok`）→ `mv` 覆盖真实文件 →
   `selfsign --check <真实文件>` 复核。
4. **任一步失败**：删临时文件、明确报错，真实文件保持原样。

**判据只有只读的 `--check`，绝不对真实文件做 exec 试跑**：exec 会让平台 `code_protect` 改
mtime/ctime，并让该 inode 变不可写。

**候选集**（相对真实 CLT 根的完整相对路径，默认 13 项）：

- `toolchains/restool`、`toolchains/lib/hap-sign-tool`、`toolchains/lib/ohos_packing_tool`、
  `toolchains/lib/binary-sign-tool`、`toolchains/t1`、`toolchains/t2`、`toolchains/ark_disasm`、
  `toolchains/syscap_tool`、`toolchains/rawheap_translator`、`toolchains/js_rawheap_translator`、
  `sdk/default/openharmony/js/build-tools/ace-loader/bin/ark/build/bin/es2abc`、
  `sdk/default/openharmony/js/build-tools/ace-loader/bin/jerry`、
  `sdk/default/openharmony/js/build-tools/ace-loader/bin/jerry-snapshot`。

`hdc` 走随包客户端，不在候选集里；`libusb_shared.z.so` 不是 exec 对象，也不在候选集里。

**签名工具**：优先 `selfsign`（`<真实 home>/.harmonybrew/Cellar/ohos-selfsign/*/bin/selfsign`，用法
`selfsign <input_elf> [output_elf] [--force] [--strip] [--check]`，flag 位置不敏感）；回退真实 CLT 的
`toolchains/lib/binary-sign-tool`；两者都不可 exec 时**明确报错**，不做其它自修。回退工具自身在候选集
内时优先签它。

**进程内互斥**：整条流程由一个单例 Promise 把守，冷启动多个 NodeService 不会并发进入同一批文件的签名。

**状态文件**：桥目录的 `toolchain-sign-state.json`，逐候选记真实文件签名后的 size + mtime 与条目状态；
命中即跳过。写状态前重新读取并合并，不整份覆盖。

**失败一律 fail-open**：只记日志，不阻断启动、不阻断命令；错误文案点名签名闸门与具体文件路径，并区分
三种状态——`no .codesign section`（段缺失）、`bad ElfSignInfo header`（段头无效）、
`already has a .codesign section`（段已存在）。

支撑事实：

- **签名会重写 ELF**（体积 +6.3–7.5 KB，新增 4096 字节 `.codesign` 段），所以签名是最后一步变换；
  hvigor 首次构建准备 SDK toolchain 时会重写 toolchain ELF 并抹掉签名，这时状态文件记的 size + mtime
  对不上，会重新判定并重签；
- 镜像里的 `toolchains/` 条目指向真实 CLT 的路径，真实文件被替换后链接照旧解析到新文件——
  **签名即时生效**。

**agent 不要**：自己 `chmod`、自己跑 `selfsign` 写任何东西、把用户文件复制到别处再签。ZCodeX 侧也失败
时（典型是签名工具不可用）停下报错并上报（带上路径与原因），并按 §5.3 给出命令序列。

### 5.3 兜底路径：在用户的 HiShell 会话里完成构建 → 签名 → 装机

**ZCodeX 自身的处理也失败时**（典型是签名工具不可用，或自签报错），走这条兜底路径：**输出一套可直接
粘贴到 HiShell 执行的命令序列**，由用户在自己的终端会话里跑完。

> 这些命令**由用户在自己的终端会话（HiShell）里执行**。agent 只输出这份序列并等用户回话，
> **不要自己执行**。

HiShell 域（`u:r:hishell_hap:s0`）不校验二进制签名，同一批文件在 HiShell 里本来就能跑，
**不需要改动用户的任何工具链文件**（不 `selfsign`、不 `chmod`、不复制副本）。

```sh
# 0. 先确认工具链在 HiShell 里能跑
command -v node && node -v
command -v devecocli && devecocli device list

# 1. 构建（无 devecocli 时改用 hvigorw）
cd <工程目录>
devecocli build --build-mode debug
# 无 devecocli 时：
# DEVECO_SDK_HOME=<OHOS_SDK>/sdk HVIGOR_USER_HOME=$HOME/.hvigor \
#   <OHOS_SDK>/node/bin/node <OHOS_SDK>/hvigor/bin/hvigorw.js --no-daemon assembleHap \
#   --mode module -p module=entry@default -p product=default -p buildMode=debug --analyze=off

# 2. 签名（材料缺失、过期或没覆盖本机 UDID 时才生成；复用判据见 §3.3）
devecocli signature generate --product default --udid <本机 UDID>

# 3. 装机（HiShell 里的 hdc 是用户自己的客户端；没有目标时先 tconn）
hdc tconn 127.0.0.1:$(param get persist.hdc.port)
hdc install <hap> --launch <bundle> EntryAbility
```

`<OHOS_SDK>`、`<工程目录>`、`<hap>`、`<bundle>`、`<本机 UDID>` 按当前任务替换；UDID 拿不到就问
用户，不要猜（§3.3）。装的是 `*-signed.hap`，构建模式用 `--build-mode debug`。

## 6. 常见失败模式

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `缺少:node` / `缺少:设备客户端` | 工具链不可用 | 停下，告诉用户；不要写代码 |
| `hdc: not found`（127） | 桥目录启动器或随包资产缺失 | 检查 `~/.zcode/bridge/bin/hdc`；报告 |
| `hdc-direct: bundled runtime missing` | 打包没带随包客户端 | 报告；不要改用其它 hdc 二进制 |
| `hdc list targets` 为空 | 没传目标 / hdcd 没监听 | `echo $ZCODE_HDC_TARGET`；带 `-t` 重试 |
| `devecocli device list` 报 `No active devices.` | 没用桥目录启动器（绝对路径调了真 devecocli） | `command -v devecocli` 确认命中 `~/.zcode/bridge/bin` |
| `COMMAND_LINE_TOOL_PATH is invalid: … missing required: node, ohpm, hvigor.` | CLT 变量指向了非 CLT 根 | 清掉该变量走启动器；或让 `DEVECO_CLI_CLT_PATH` 指向真实 CLT |
| `Unsafe toolchain path: node resolves outside the toolchain root` | 镜像根与当前真实 CLT 不匹配（真实 CLT 升级后未重建）或镜像未生成 | 重启应用重建镜像；排障用 `ZCODE_OHOS_DEVECOCLI_REAL_CLT=1` |
| `devecocli log --from <窗口>` 无输出 | 相对时间窗行为，与 hdc 转发无关 | 用 `devecocli log --tail N` 复核 |
| 首次 `hdc` 弹「允许调试」 | 新密钥待授权 | 让用户点允许；密钥在 `~/.zcode/bridge/hdc/hdckey` |
| `[Fail]` 连接超时 | 端口漂移 / 无线调试关闭 | 重读 `persist.hdc.port`；`tconn` 重连 |
| `install` 报证书错误 | HAP 是 OpenHarmony 默认证书签的 | 向用户要华为签名材料；不要循环 |
| `devecocli` 不存在 | 可选项缺失 | 用 node/npm 安装（先问用户），或改用 hvigorw |
| node/hvigorw "permission denied" | 执行位缺失，或签名闸门拦截（`.codesign` 缺失/无效，见 §5） | 按 §5.1 判据判定；ZCodeX 侧按需原地签真实工具链 ELF（§5.2）；ZCodeX 侧也失败就停下报错并上报，并给出可在 HiShell 直接执行的命令序列（§5.3）；不要自行 chmod 或签用户文件 |
| 应用里 execve 用户的 ELF 报 `Permission denied` / 退出码 126 | 签名闸门：`.codesign` 段缺失或段头无效（执行位满足也会被拒） | 按 §5.1 判据判定；ZCodeX 侧按需原地签真实工具链 ELF（§5.2）；ZCodeX 侧也失败就停下报错并上报，并给出可在 HiShell 直接执行的命令序列（§5.3）；不要自行 chmod、签用户文件或复制副本自签 |
| ArkTS 报 `any`/对象字面量错误 | ArkTS 严格模式 | 显式类型；未使用 `catch {}` |
| 安装成功但应用立刻退出 | HAP 未签名或构建模式不对 | 用 `*-signed.hap` 与 `--build-mode debug` |
| `devecocli auth login` 打印链接后 `Error: Login failed` | 设备侧拉不起浏览器（devecocli 自身行为，没有可判读的错误码） | 把完整链接原样给用户 + 说明必须在本机打开；需要时重新 `auth login` 取新链接；不搁置登录 |
| `devecocli auth status` 报未登录 | 真实 home 不可读时凭据目录注入不了；登录态持久（token 在真实 home `~/.config/deveco-cli/token.{dek,enc}`） | 先确认真实 home 可读性；可读而未登录才是真的掉线；环境限制不要重新 `auth login` |
| 登录链接点开提示失效 / `Error: Login failed` | 链接一次性、约 10 分钟过期 | 结束旧监听后 `devecocli auth login --no-prompt` 取新链接；链接过期 ≠ 登录态丢失 |
| `hdc file recv -b <bundle>` 报 `[E005101] Invalid bundle name` | `file` 子命令只有 `send`/`recv` 加两个位置参数，没有 `-b`；错误来自 hdc 协议层 | 让应用写 `/data/local/tmp`，再 `file recv /data/local/tmp/<file> <本地路径>` |
| 签名材料目录里找不到 `dev_*` | `signature generate` 的 `--product` 默认是 `default` | 按 `default_*` 找；dev 组才加 `--product dev` |
| 命令没报错但结果不对（退出 0、输出为空、后台任务挂起） | 静默失败：后台任务还在跑、输出落在任务输出文件、路径落空 | 先确认后台任务状态并读它的输出；超时就按失败处理并报告，不要无限等待 |
| `00303312 Cannot find the corresponding SDK version under the specified SDK path` | hvigor 扫描 SDK 元数据后组件数为 0：`sdk/default/sdk-pkg.json` 或组件级 `oh-uni-package.json` 解析失败（缺 `data` 包装、`apiVersion` 不是字符串） | 先 `cat` 这两类文件核对格式；不要往「目录布局 / 版本号目录」方向排查，也不要自造 SDK 布局；修元数据或换 CLT 属于用户环境，报告并停下 |

## 7. 升级与求助

如果循环卡在环境问题上（工具缺失、`Documents` 之外的 EPERM、证书被拒、hdcd 拒绝连接），
**停下并报告原始命令与报错**，不要自己发明绕行方案——这些墙大多是刻意的沙箱策略，
用户提供缺失条件比你猜路径快得多。

**必须停下并报告的触发条件**（满足任一条就停，不要继续试）：

- 同一条命令或同一类错误连续失败 2 次；
- 报错指向环境而不是工程代码（找不到工具链、找不到 SDK 版本、拉不起浏览器、证书被拒、连接被拒）；
- 需要写工具链目录、补造或改写 SDK 元数据、覆盖用户已有安装（`npm install -g --force`）、
  放开安装脚本（`--allow-scripts`）——这些必须先问用户；
- 连续 5 次以上工具调用没有新的用户可见进展。

停下时给出四样东西：原始命令、原始报错、你已经确认的事实、需要用户做什么。

**先用手边的排障手段**（用完再停）：镜像根下某个子命令异常 → `ZCODE_OHOS_DEVECOCLI_REAL_CLT=1 devecocli …`
回到用户原环境复现一次，判断是镜像根的问题还是工具本身的问题；CLI 本身偏旧 → `devecocli update`。
两者都会动到用户环境，先问用户。
