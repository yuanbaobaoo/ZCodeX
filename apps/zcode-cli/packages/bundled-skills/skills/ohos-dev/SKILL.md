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
command -v devecocli >/dev/null && devecocli auth status 2>&1 | head -5   # 可选：签名材料是否可用
```

- `node` 必须有：设备客户端就是一个 Node 程序。
- 设备客户端必须有：应用里的 `hdc` 与 `hdc-direct` 等价，都指向随包客户端；报缺失说明桥目录
  没生成，如实报告，不要到别的路径找替代品。
- `devecocli` 是**可选项**：用户的包源里有时，可以用 node/npm 安装（安装前先问用户）；
  没有就改用 `hvigorw` 构建。
- **签名材料先看**：`devecocli auth status` 不是已登录态时，签名会退回 OpenHarmony 默认证书、
  真机拒装。这一步早点问用户要材料，比构建完再返工便宜得多。
- `node` 和设备客户端都没有时：**停下**，说清缺什么、怎么补，然后问用户；
  不要开始写工程代码，不要猜 CLT 绝对路径，也不要把 token 花在跑不起来的构建上。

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
- **Agent Bash、应用内终端与脚本里两者可以混用**：agent Bash 的 shell-init 快照在用户 rc 之后
  重新 `export PATH`，宿主 PATH 已前置桥目录；应用内终端由 ZDOTDIR 垫片在用户 rc 之后把桥目录
  前置，裸 `hdc` / `hdc-direct` 同样落到随包客户端。桥目录没生成时如实报告，不要找别的路径
  替代。目标要显式传：

  ```sh
  hdc -t "$ZCODE_HDC_TARGET" shell id
  hdc-direct -t "$ZCODE_HDC_TARGET" shell id      # 同一条命令，两种写法都行
  ```

  环境变量缺失时用：`hdc tconn 127.0.0.1:$(param get persist.hdc.port)`。

- 支持：`list targets`、`shell "<命令>"`、`file send|recv`、
  `install <hap> [--launch <bundle> <ability>]`、`root`、`tconn`。`install` 不接受 `-r`
  （内部固定 `bm install -p <remote> -r -d`，重复装机本来就保留数据）。
- 首次运行会在 `~/.zcode/bridge/hdc/hdckey(.pub)` 生成密钥（`HDC_KEY_DIR`），设备弹一次「允许调试」——
  让用户点允许。密钥丢了或重装会再弹一次。
- `bm` / `aa` 是设备侧命令，统一这样走：`hdc -t "$ZCODE_HDC_TARGET" shell "bm …"`。
- 应用外的用户 shell 不在应用 PATH 上，那里用的是用户自己安装的 `hdc`；两边的结论不要混着讲。

### 关于 `devecocli`

应用在桥目录提供了一个 `devecocli` 启动器：它对**所有**子命令都把 `COMMAND_LINE_TOOL_PATH`
与 `DEVECO_CLI_CLT_PATH` 指向应用生成的镜像 CLT 根——镜像跟随真实 CLT，除 `toolchains/hdc`
转发到随包 `hdc-direct` 外，`node`/`ohpm`/`hvigor` 的被校验入口是镜像内的真实文件，其余
条目链接用户真实的 CLT。所以 `device`/`log`/`ui` 能列到设备，
`build`/`create`/`signature`/`auth` 仍在真实 CLT 的目录树上工作。镜像根必须与真实 CLT
同步：真实 CLT 升级后重启应用重建，否则 devecocli 报
`Unsafe toolchain path: node resolves outside the toolchain root`。`command -v devecocli`
失败时启动器报 127，此时用 node/npm 安装（先问用户），或直接用 `hvigorw` 构建。某个子命令
在镜像根下出问题时，用 `ZCODE_OHOS_DEVECOCLI_REAL_CLT=1 devecocli …` 回到用户原环境排障。

## 3. 创建 → 构建 → 签名 → 安装 → 调试

1. **创建工程**（有 `devecocli` 时优先）：

   ```sh
   devecocli create --project-path ~/Documents/Demo --app-name Demo --bundle-name com.example.demo
   ```

   工程写到用户指定的可写工作区。`Desktop` 受专用权限 `READ_WRITE_DESKTOP_DIRECTORY` 控制：
   已授予（且签名 Profile 的 allowed-acls 带上）时可以正常读写；未授予时 `readdir`/`mkdir` 报 EPERM，
   此时再请用户换到 `Documents`，不要默认说 Desktop 不可写。
2. **构建**：`cd <工程> && devecocli build --build-mode debug`。
   没有 `devecocli` 时，用第 1 步找到的 SDK：

   ```sh
   DEVECO_SDK_HOME=$OHOS_SDK/sdk HVIGOR_USER_HOME=$HOME/.hvigor \
     "$OHOS_SDK/node/bin/node" "$OHOS_SDK/hvigor/bin/hvigorw.js" --no-daemon assembleHap \
     --mode module -p module=entry@default -p product=default -p buildMode=debug \
     --analyze=off --parallel --incremental
   ```

   遇到 "permission denied" 就 `chmod +x` 一次（CLT 里有二进制默认没可执行位）。
3. **签名是唯一真正的门槛**：鸿蒙真机只安装华为调试材料签的 HAP。

   - 先看 `devecocli auth status`：不是已登录态时签名会退回 OpenHarmony 默认证书，
     `hdc install` 会被设备拒绝。**这时就停下问用户**要华为签名材料或已登录的
     `devecocli`，不要先构建，也不要循环重试。
   - 本机 `~/.ohos/config` 里的现成材料通常**不能**复用：即使 Profile 覆盖了本机 UDID，
     p12 密码也是 devecocli 随机生成并锁在加密材料库里的，拿不到明文密码就判死本地复用。
     不要去解析 p7b、翻材料库、反查 `cli.js`——这些是确定性失败。
   - 需要生成材料时用 `devecocli signature generate`（dev 组加 `--product dev`）。正常情况下
     它自己就能看到设备；仍报 `No devices available.` 时补 `--udid <本机 UDID>`。UDID 是设备
     序列号（形如 `59C0225513001654`），不是 `127.0.0.1:<port>` 那个 target；拿不到就问用户，
     不要猜。
4. **安装 + 启动**：

   ```sh
   hdc -t "$ZCODE_HDC_TARGET" install <hap> --launch <bundle> EntryAbility
   hdc -t "$ZCODE_HDC_TARGET" shell "bm dump -n <bundle>"
   hdc -t "$ZCODE_HDC_TARGET" shell "aa start -a EntryAbility -b <bundle>"
   hdc -t "$ZCODE_HDC_TARGET" shell "aa force-stop <bundle>"
   ```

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
   应用私有视图，文件必须先 `file recv` 回来才读得到。驱动无关应用或系统 UI 不是你的职责，
   交给 Computer Use。

## 4. 环境事实（先读）

- `~` 恒指应用沙箱：`echo $HOME` 得到 `/data/storage/...`。真实用户 home 在
  `/storage/Users/currentUser/...`，由 `ZCODE_OHOS_REAL_HOME` 标出；用户文件路径一律写全。
- `env | grep ZCODE_OHOS_FULL_DISK_ACCESS` 是进程启动时的全盘权限快照（`1`/`0`）；
  系统设置改了之后，新会话才会看到变化。
- **HarmonyOS 工程路径必须是 ASCII**：`devecocli create` 会报
  `Project path can only contain letters, digits, dots, underscores, hyphens or slashes (/)`，
  `hvigor` 报 `00306003 Specification Limit Violation: Invalid project path`（允许空格、括号、
  `@`，但**不允许中文**，且父目录同样不能含中文）。工作区目录可以叫中文名，但 HarmonyOS 工程
  必须放在纯 ASCII 路径下。遇到中文工作区：先向用户说明这是 DevEco 工具链限制，建议把工程放到
  如 `~/Documents/demo` 或重命名目录；**不要静默换到别的目录继续做**，也不要声称是鸿蒙平台或
  zcode 不支持。

- `Desktop` 需要**专用受限权限** `ohos.permission.READ_WRITE_DESKTOP_DIRECTORY`
  （user_grant / system_basic），必须随 debug Profile 的 allowed-acls 下发。**已授予时可以正常
  readdir/mkdir**；未授予时即使有 `ACCESS_USER_FULL_DISK`，真机对 `Desktop` 仍是 `EPERM`，
  而 `Documents`/`Download`/家目录其它目录可写。本应用已声明该权限（真机 7.0.0.115 验证通过）。
  工作区在 `Desktop` 下且 `ls` 报 `EPERM` 时，先确认权限已授予、manifest 与 Profile ACL 都包含它；
  仍失败再请用户换可写目录。**不要仅凭目录名就判断 Desktop 不可写。**
- 你 shell 里的 `/data/local/tmp` 是应用私有视图，不是设备全局目录。
- 临时文件用 `$TMPDIR`（host/终端为 `~/.zcode/tmp`），不要硬编码 `/tmp`：`/tmp` 是设备真实
  userdata 目录，应用凭 `expert` 组可写，但会跨进程共享、不随应用清理。
- 截图、layout dump 这类运行产物一律写 `$TMPDIR` 或工程外：工程目录只放源码与构建产物，
  不要把临时文件留在用户的工程里。
- 随包的 `rg`/`find`/`ugrep` 没有可执行位：用 `/bin/grep` 和 `/usr/bin/find`。
- 有的工具链 `node` 没可执行位：首次构建前 `chmod +x` 一次。

## 5. 常见失败模式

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
| node/hvigorw "permission denied" | 缺可执行位 | `chmod +x` 一次 |
| ArkTS 报 `any`/对象字面量错误 | ArkTS 严格模式 | 显式类型；未使用 `catch {}` |
| 安装成功但应用立刻退出 | HAP 未签名或构建模式不对 | 用 `*-signed.hap` 与 `--build-mode debug` |

## 6. 升级与求助

如果循环卡在环境问题上（工具缺失、`Documents` 之外的 EPERM、证书被拒、hdcd 拒绝连接），
**停下并报告原始命令与报错**，不要自己发明绕行方案——这些墙大多是刻意的沙箱策略，
用户提供缺失条件比你猜路径快得多。
