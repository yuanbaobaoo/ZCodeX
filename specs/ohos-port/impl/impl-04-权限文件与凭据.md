# impl-04 权限、文件与凭据

> 状态：已实现 · 系统权限矩阵与授权 API、全盘/Desktop 目录授权、凭据安全存储

本模块覆盖三类访问边界：系统权限（能做什么）、文件与目录授权（能读写哪里）、凭据存储（登录态放哪里）。平台事实的代码出处集中在 `module.json5` 与 `packages/desktop/src/main/ohos/`。

## 平台权限与系统约束

改适配层代码前先过一遍本文。权限的**产品规则与引导 UX** 见 [文件与目录权限](#文件与目录权限)，电脑控制的权限门禁见 [impl-06](impl-06-本机电脑控制.md)。

环境与终端统一按**用户 zsh 登录环境**描述：HiShell 与 HarmonyBrew 是这套环境的常见来源，不是适配目标；应用不识别、不探测任何包管理器前缀。

### 1 系统权限（module.json5）

| 权限                                           | 类型 / 授予              | 作用                                                                               | 缺失后果                                                                                               |
| ---------------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `CUSTOM_SANDBOX`                               | system_grant             | 允许 exec **用户目录 ELF**（zsh 环境里的工具链）                                   | 终端/agent 执行用户安装的工具报 EPERM（toybox 文案与"未安装"相同）                                     |
| `kernel.ALLOW_WRITABLE_CODE_MEMORY`（+define） | 受限 ACL                 | 阻止 libadapter 向 Chromium 进程注入 jitless                                       | renderer 退回解释执行，WebAssembly 不可用                                                              |
| `READ_WRITE_DESKTOP_DIRECTORY`                 | 受限 ACL（user_grant）   | 仅 Desktop 目录读写                                                                | Desktop 读写 EPERM（已授全盘也不行）                                                                   |
| `READ_WRITE_USER_FILE`                         | system_grant（受限 ACL） | 访问并修改**用户目录**下的文件（真实 home 及其下的 Documents/Download 等公共路径） | 真实 home 读不到：用户 shell 环境不采集/不注入、`~/.ssh/config` 不可读；数据根恒落沙箱，主流程不受影响 |
| `ACCESS_USER_FULL_DISK`                        | manual_settings          | 用户**公共路径**免弹窗访问（可选增强）；引导见 [文件与目录权限](#文件与目录权限)   | 只影响公共路径的访问方式：真实 home 可读性不变，终端与 Agent 的可用性不变                              |
| `CONTROL_DEVICE`                               | manual_settings（ACL）   | 输入注入、跨应用拉起、应用枚举                                                     | 电脑控制整体不可用（注入 201）                                                                         |
| `CUSTOM_SCREEN_CAPTURE`                        | user_grant               | `@ohos.screenshot` 截屏 + 帧流录屏                                                 | 截图/录屏不可用                                                                                        |
| `MICROPHONE`                                   | user_grant               | 语音输入采集                                                                       | 语音输入不可用                                                                                         |
| `READ_PASTEBOARD`                              | system_grant（受限）     | 读剪贴板（粘贴图片/文本）                                                          | 读取剪贴板被拒                                                                                         |
| `FILE_ACCESS_PERSIST`                          | system_grant             | 选择器授权持久化                                                                   | 每次重新选择文件                                                                                       |
| `INTERNET` / `GET_NETWORK_INFO`                | system_grant             | 网络与网络状态                                                                     | 无法联网                                                                                               |

- `requestPermissionsFromUser` 与 `openPermissionOnSetting` 的适用类型见 §2；受限 ACL 由 debug Profile 携带（`devecocli signature generate` 按 `module.json5` 自动申请），缺 ACL 时装机报 **9568289**。
- 电脑控制的权限聚合只要求 `CONTROL_DEVICE + CUSTOM_SCREEN_CAPTURE` 两个产品权限（[impl-06](impl-06-本机电脑控制.md)）；不声明 `SYSTEM_FLOAT_WINDOW`，也不创建自定义指针窗口。
- `READ_WRITE_USER_FILE` 与 `ACCESS_USER_FULL_DISK` **不是包含关系、不能互相替代**：前者是 system_grant（声明 + Profile ACL 即装机即授，用户零操作、无设置开关），后者是 manual_settings（只能由用户在系统设置手动开启）。
- 真实 home 是否可读以 `isOhosRealHomeReadable()`（对真实 home 做 `accessSync(R_OK|X_OK)`）为**唯一判据**，不等价于任何权限的 token：system_grant 的权限授权状态恒为已授权，manual_settings 的权限可能已授权而真实 home 仍读不到。
- 删权限前先确认没有代码路径依赖：`module.json5` 里的注释（如权限与 spec 的对应关系）就是线索。

### 2 授权 API 语义（决定 UX 的关键）

| API                                       | 适用权限类型                   | 行为                                                           |
| ----------------------------------------- | ------------------------------ | -------------------------------------------------------------- |
| `requestPermissionsFromUser(ctx, [perm])` | user_grant                     | 弹窗；必须在窗口就绪/前台后调用（`onCreate` 阶段会返回 -1）    |
| `requestPermissionOnSetting(ctx, [perm])` | **仅** user_grant 且被用户撤销 | 弹窗；传 manual_settings 必报 `12100014`（SDK 契约，since 21） |
| `openPermissionOnSetting(ctx, perm)`      | **仅** manual_settings         | 直接打开该权限的系统设置页（since 22）                         |

- `12100014` 不是运行时缺陷：`CONTROL_DEVICE` / `ACCESS_USER_FULL_DISK` 是 manual_settings，弹窗类 API 不接受这种类型。`requestPermissionOnSetting` 不接受这种类型，请求它们必然失败。
- manual_settings 权限只能由用户在设置页手动开启；API 不可用时回退 `startAbility({ bundleName: 'com.huawei.hmos.settings', …, uri: 'application_info_entry', parameters: { pushParams: 'io.github.yuanbaobaoo.zcodex' } })` 到应用信息页。
- 设置页的全盘权限开关在应用运行中可点，点击后直接进入生物识别确认，页面不提示"请关闭应用后修改"；开关对运行中进程是否立即生效未验证。`atm perm -g/-c` 只对 user_grant 生效，manual_settings 无法脚本授权。
- manual_settings 的「屏幕共享」开关还会触发**生物识别确认**；本产品不依赖它（见 §3）。
- PC 上窗口覆盖/切回不触发 ability 的 `onForeground`/`onBackground`，权限状态回流要用轮询（[文件与目录权限](#文件与目录权限)）。

### 3 截屏与录屏

- **截图唯一路径**：`@ohos.screenshot.capture({ displayId })`（公开 API，`@atomicservice`，`@since 14`）+ `image.createImagePacker()` 编码 JPEG。只需 `CUSTOM_SCREEN_CAPTURE`。真机实测 3120×2080。
- **被系统拒绝的是 AVScreenCapture 自定义录屏**：`desktopCapturer` 元数据可枚举但取帧永不返回；renderer `getDisplayMedia` 挂起；系统日志 `Verify custom screen recording failed`。这不是"鸿蒙没有三方截屏能力"。
- **录屏 = 截屏帧流**：`record_start/record_stop` 以 1–5 fps 连续截图（JPEG 落 `computer-control/recordings/<session>/`），因此只需要截屏权限，不声明 `CUSTOM_SCREEN_RECORDING`。
- 取屏失败时如实报 `unavailable`，由设置页引导授权；不降级到 native / hdcd。
- 截图会缩到 1280 宽，不叠加指针标记，细节见 [impl-06](impl-06-本机电脑控制.md) §5。

### 4 V8 / NAPI：Smi 参数铁律（最重要）

libelectron 的 V8 为间接 Local ABI，而 `v8::Object::Get` 的 Smi 快路径返回**裸 tagged 值**——任何数字经 `napi_get_element/get_property` 进入 native 即 SEGV（被当槽位地址二次解引用）。

- 安全通道：字符串/对象/BigInt、`napi_get_cb_info` 位置参数（argv）；
- 对策：sqlite 包装层把数组/对象参数展开为位置参数；**新增任何 NAPI 取值路径必须维持"数字只走 cb_info 通道"**。

### 5 内核 / 沙箱约束

| 约束                                     | 事实                                                                                                                                                                                                                                                                                                                                                                                                   | 对策                                                                                                                                                                                                                                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| io_uring 被 seccomp 拒                   | syscall 425 → SIGSYS；host 不继承 env 无法注入变量                                                                                                                                                                                                                                                                                                                                                     | 构建期二进制补丁（见 impl-03）                                                                                                                                                                                                                                                              |
| el1 bundle 里的 ELF 不可 exec            | 闸门是 OHOS 二进制签名（ELF `.codesign` 段，BinSec `CheckSigned`），在 Developer-ID 安装形态（`develop_tools_hap` 域）强制：随包 ELF 缺该段一律 EACCES，与路径、执行位、noexec 无关；应用自身命名空间里 bundle/el2/storage 均无 noexec（域差异见下节）                                                                                                                                                 | 随包 ELF 在打包期自签（见 impl-01「打包期原生二进制自签」）；终端用系统 `/usr/bin/zsh`（由 broker 持有，见 impl-03）                                                                                                                                                                        |
| ptmx 被拒                                | openpty/forkpty 不可用                                                                                                                                                                                                                                                                                                                                                                                 | broker 持有 zsh + 管道哑终端（见 impl-03）                                                                                                                                                                                                                                                  |
| glibc 动态链接 ELF 在 OHOS 跑不起来      | 设备只有 `/lib/ld-musl-aarch64.so.1`，`/lib/ld-linux-aarch64.so.1` 不存在；glibc 动态的随包工具自签后由 EACCES 变 ENOENT                                                                                                                                                                                                                                                                               | 只签静态链接或解释器在 OHOS 存在的 ELF；glibc 动态的随包工具在打包期跳过并记录原因（见 impl-01「打包期原生二进制自签」）                                                                                                                                                                    |
| `/storage/Users` 顶层不可枚举            | readdir/glob 返回空，子目录直访正常                                                                                                                                                                                                                                                                                                                                                                    | `resolveOhosRealHome` 优先 `currentUser`，其次首个非隐藏目录                                                                                                                                                                                                                                |
| appspawn env 隔离                        | host 不继承 main env                                                                                                                                                                                                                                                                                                                                                                                   | 登录 shell 快照在 main/host 双入口各自应用；沙箱数据根补丁在每个子进程入口各自应用（见 impl-03）                                                                                                                                                                                            |
| 签名闸门按安装形态分域                   | 同一台设备、同一批字节相同的文件：Developer-ID 安装形态（`develop_tools_hap` 域）拦未签名 ELF，debug 安装形态（`develop_tools_debug_hap` 域）放行；证据见下节「两个 SELinux 域与二进制签名闸门」                                                                                                                                                                                                       | 应用不按签名形态分支（没有 DEV 证书与 debug 证书的区分逻辑）；该域差异已向平台方提出                                                                                                                                                                                                        |
| 用户文件属主被虚拟化                     | `/storage/Users` 属主恒为 file_manager ≠ 应用 uid，chmod/chown 被忽略                                                                                                                                                                                                                                                                                                                                  | ssh/scp wrapper 统一加 `-F`（见 impl-03）                                                                                                                                                                                                                                                   |
| 子进程视图由启动方式决定                 | appspawn 视图（main/GPU/终端 broker，Agent Bash 的命令也经 broker 在这个视图执行）：`/usr/bin` 是已填充的真实目录；nativespawn 视图（Renderer/NodeService/Host）：`/usr/bin` 是 0411 空挂载；`hdc shell` 视图（uid 2000）：`/usr/bin` 不可列。main 与 NodeService 带同一 SELinux label（debug 装机 `u:r:develop_tools_debug_hap:s0`），差别只在拉起者（EntryAbility vs 系统 nativespawn 守护）带来的视图差异 | agent 用 `/bin` 或用户环境工具；shebang 由 exec shim 兜底                                                                                                                                                                                                                                   |
| main 同步 `child_process` 会终止应用     | 同步 spawn/execFile 任一目标都 SIGABRT；异步 spawn 可用                                                                                                                                                                                                                                                                                                                                                | 同步路径禁用；异步登记路径是登录 shell 采集，终端 zsh 由 Main 进程内的 broker Worker 线程异步 spawn                                                                                                                                                                                         |
| `/tmp` 可写但跨进程共享                  | 属主/组 expert(1076)、2770 sticky；应用 token 在 expert 组，实际可写，但不是应用沙箱                                                                                                                                                                                                                                                                                                                   | agent/终端 `TMPDIR=<el2 files>/.zcode/tmp`；不要硬编码 `/tmp`                                                                                                                                                                                                                               |
| 未签名来源 ELF 副本被拦 exec             | Developer-ID 形态（`develop_tools_hap` 域）下随包 zsh 副本一律 EACCES：缺 `.codesign` 段即被 BinSec `CheckSigned` 拦下（域差异见下节）                                                                                                                                                                                                                                                                 | 终端直接使用系统 `/usr/bin/zsh`                                                                                                                                                                                                                                                             |
| AF_UNIX 路径 bind 被拦截                 | `/storage/Users` 上 `listen()` EPERM                                                                                                                                                                                                                                                                                                                                                                   | socket 落 el2 区，`ZCODE_OHOS_SOCKET_DIR` 下发                                                                                                                                                                                                                                              |
| 管道执行合并 stderr→stdout               | agent Bash 失败时 `stderr` 为空、错误在 `stdout`                                                                                                                                                                                                                                                                                                                                                       | 依赖 stderr 的判定必须同时看 stdout                                                                                                                                                                                                                                                         |
| bundle 树 ELF 无执行位                   | 安装区 `libs/.../electron` 与 `libelectron.so` 是 0644，`execve` 任何 bundle 树 ELF 必 EACCES。执行位是 exec 的**必要非充分**条件：0755 仍会被签名闸门拒（EACCES，闸门域差异见下节）                                                                                                                                                                                                                   | ZCodeX 自己的 Node 子进程走 agent 线程内的 spawn 拦截 → Worker 伪子进程，进程内等价运行、不 exec bundle 树 ELF（见 [impl-03](impl-03-运行时与终端.md) §1）；随包原生 ELF 的可执行性由打包期自签解决（见 impl-01「打包期原生二进制自签」）                                                   |
| `~/` 恒指应用沙箱                        | agent 的 `HOME` 恒是沙箱 el2 base（host 侧自算），与全盘授权无关                                                                                                                                                                                                                                                                                                                                       | 提示词教判定配方（见 §6）                                                                                                                                                                                                                                                                   |
| HarmonyOS 工程路径含中文                 | DevEco 工具链限制（非平台/zcode 限制）：`devecocli create` 拒绝非 ASCII 路径（`Project path can only contain letters, digits, dots, underscores, hyphens or slashes (/)`），`hvigor` 报 `00306003 Invalid project path`（允许空格/括号/@，不允许中文；父目录同样受限）                                                                                                                                 | 工作区可以含中文，但工程建在纯 ASCII 路径（如 `~/Documents/demo`）；Agent 遇到时先说明原因并建议换路径/重命名，不要静默切目录                                                                                                                                                               |
| `Desktop` 读写 EPERM                     | 已授全盘权限也不行，Desktop 走独立受限权限                                                                                                                                                                                                                                                                                                                                                             | 另声明 `READ_WRITE_DESKTOP_DIRECTORY`（见本文「文件与目录权限」）                                                                                                                                                                                                                           |
| 用户自装 CLT 的工具链 ELF 受签名闸门约束 | Developer-ID 安装形态（`develop_tools_hap` 域）下，`~/local/commandline-tools-*/` 里未带有效 `.codesign` 段的工具链 ELF 被 BinSec `CheckSigned` 拦下（`Permission denied` / 退出码 126），hvigor 构建在第一次 spawn 未签名 SDK 工具时失败；执行位只是必要条件，权限位齐备照样被拒。实测设备上 CLT 的 `node/bin/node`（v24.18.1）在两个域都能执行，域差异见下节                                         | 如何处理是 agent 的决策，知识只在内置 skill `ohos-dev`（见 [impl-07](impl-07-设备通道与调试.md)）；应用不改写用户其它文件，`chmod` 无济于事                                                                                                                                                                                                                     |

#### 两个 SELinux 域与二进制签名闸门（真机实测）

同一台设备（HUAWEI MateBook Pro / HAD-W24 7.0.0.136(SP7C00E100R13P5) / API 26）、同一次 CLT 安装、
字节相同的二进制（模式 `-rwxrwx---`、组 `file_manager`，应用 uid 在该组内；`selfsign --check` 在两种
形态下都报 `bad ElfSignInfo header`，即未签名）：

| 安装形态                                       | bundle-manager 字段                                              | 进程域                           | 未签名 CLT ELF（`restool` / `hap-sign-tool` / `syscap_tool` / `rawheap_translator`）的 exec |
| ---------------------------------------------- | ---------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------- |
| Developer-ID 签名 `.app`，经系统应用安装器装机 | `appProvisionType: release`、`appDistributionType: developer_id` | `u:r:develop_tools_hap:s0`       | 拒绝：`EACCES` / 退出码 126                                                                 |
| debug 签名 HAP，`hdc install` 装机             | `appProvisionType: debug`、`appDistributionType: none`           | `u:r:develop_tools_debug_hap:s0` | 放行（rc=0）                                                                                |

- BinSec 校验在两个域都运行、只在 `develop_tools_hap` 域强制：debug 域的 hilog 同样出现
  `[BinSec][svc:node_task]…CheckSigned, ret: 1006205605`（一次构建 181 行），构建照常成功；
  两个域的 `avc: denied` 均为 0。
- `node`（`node/bin/node`，v24.18.1）在两个域都能执行。
- 后果：Developer-ID 形态下 hvigor 构建在第一次 spawn SDK 工具时失败
  （`spawn …/sdk/default/openharmony/toolchains/restool EACCES`）；debug 形态从零构建可以跑完。
  设备上以 debug 签名构建的示例应用运行在 `u:r:debug_hap:s0`。
- 产品决策：应用不按签名形态分支（没有 DEV 证书与 debug 证书的区分逻辑）；该域差异已向平台方提出，
  应用不做按形态的绕行。

#### `/usr/bin` 可见性按视图区分（真机实测）

| 视图                                         | `/usr/bin`                             | `/usr/bin/env` | `/bin/sh`    |
| -------------------------------------------- | -------------------------------------- | -------------- | ------------ |
| agent Bash 与 broker 终端会话（appspawn 视图） | 已填充的真实目录                       | 可执行         | 存在且可执行 |
| 普通 `hdc shell` 视图（uid 2000）            | 不可列（readdir 报 Permission denied） | 不可执行       | 存在且可执行 |

- 同一台设备上不同视图的结论不同；描述 `/usr/bin` 时必须带上视图，否则与实测冲突。
- nativespawn 视图（Renderer / NodeService / Host）的 `/usr/bin` 见下一节的 `/proc` 证据（0411 空挂载）。
- exec shim（`native/ohos-exec-shim`）按缺失解释器改写 shebang，解释器存在时透明（见 [impl-03](impl-03-运行时与终端.md) §8）。

#### nativespawn 视图（未解，需厂商）

```
/proc/<main>/root/usr/bin/env        → /system/bin/toybox      (存在)
/proc/<node>/root/usr/bin            → mode 0411，readdir EACCES
```

平台侧没有可用挂载开关（ArkTS `startNativeChildProcess` 只有 isolation 选项；schema 无 mount 字段），启动链路在 vendor 的 `libadapter.so`。当前用 exec shim 兜住 shebang；根治需厂商把 `/usr/bin` 纳入 nativespawn 沙箱。

#### LD_PRELOAD exec-shim

`native/ohos-exec-shim/exec_shim.c`（`libzcode_exec_shim.so`）拦截 `execve/execv/execvp/execvpe/posix_spawn(p)`，解析 shebang；解释器缺失时改写成 `/bin/env <命令> <脚本>` 交给 PATH 解析，存在时完全透明。

- 注入：host 引导 `LD_PRELOAD=<bundle libs>/libzcode_exec_shim.so`，作用于继承该 env 的进程树。
- **预加载只认 bundle 内库**：用户目录路径被加载器忽略；`LD_LIBRARY_PATH` 不受此限。
- 边界：host/CLI 自身与不经该 env 的 exec 不受覆盖。

### 6 平台身份与「两个容易踩的坑」

`isOhosRuntime()` 以 `ZCODE_OHOS_RUNTIME=1` 为权威信号（host 引导 `??=` 注入，agent / MCP / Bash 经 env 继承）。原因：MCP 子进程可能跑在用户环境的 Linux node 里，`process.platform` 报 `linux`；只按平台名判定会让整个 CUA 退化成占位实现。信号只做加法，缺省判定沿用平台名。

#### `~/` 恒指应用沙箱

- agent 的 `HOME` 恒是应用沙箱 base（`/data/storage/el2/base/files`）——host 侧自行求值数据根
  （appspawn 拉起、不继承 main env），agent 继承 host env。授权与否都不改变这个落点
  （见 [impl-03](impl-03-运行时与终端.md) §4）。
- 沙箱数据根补丁由每个子进程入口各自自应用：appspawn 拉起的子进程不继承 main 的 env，
  `utilityProcess.fork` 的 `env` 也传不进去，入口必须在自己的模块体最早期调
  `ensureOhosSandboxDataRootEnv()`（`services/ohos/ohosDevDataRoot.ts`）。落点不在
  `/data/storage/el2/base/files` 下时用 `console.error` 告警，不静默、不抛异常打断启动。
  真实 home 永不作数据根落点；能不能读它由 `isOhosRealHomeReadable()` 判定。
- 真实 home 另有标识：`ZCODE_OHOS_REAL_HOME` 标出它的位置，agent 需要读用户目录时按该路径拼全路径。
- 文件访问面有两个互不等价的环境快照：`ZCODE_OHOS_USER_FILE_ACCESS`（用户目录读写是否真的生效，判据是真实 home 实际可读）与 `ZCODE_OHOS_FULL_DISK_ACCESS`（全盘增强开关是否开启）。
- 这两个快照在 agent Bash 里必须可见：skill 教给 agent 的判定配方就是读这两个 env，取不到值就无从判断能不能读用户目录。两个键恒存在，未授权时取值是 `"0"`，不是空值。
- 快照的取值来源是平台事实本身：全盘增强位读 ArkTS 写的授权桥文件 `<haps/zcode/files>/full-disk-access.json`，用户目录位读真实 home 的实际可读性。agent 侧由 spawn env 的构造处自取（`services/ohos/ohosFileAccessEnv.ts` → `services/zcode-agent/zcodeAgentProcessManager.ts`）：host 由 appspawn 拉起、不继承 main 的 env，main 侧的 env 快照不构成 agent 侧的取值来源。
- 内置 skill `ohos-dev` / `ohos-guide` 里教了这套判定配方，访问用户文件一律用全路径。

#### Desktop 即使有全盘权限也 EPERM

- 实测环境：7.0.0.115(SP11C00E100R13P5) / API 26。`ZCODE_OHOS_FULL_DISK_ACCESS=1` 时家目录、Documents、Download、Music 都能写，**唯独 Desktop 报 EPERM**。
- 排查结论：Desktop 与 Documents 的 DAC/ACL 完全一样（owner `20001006`、group `file_manager`、`drwxrws--x`），应用也已经在 `file_manager` 组里，所以不是权限位问题。续测确认 Desktop 走的是**独立的受限权限** `ohos.permission.READ_WRITE_DESKTOP_DIRECTORY`（user_grant / system_basic）。
- 做法：`module.json5` 里声明 `READ_WRITE_USER_FILE` 与 Desktop 专用权限，并写进 debug Profile 的 allowed-acls。缺 ACL 装机报 9568289，要用 `devecocli signature generate` 重新生成签名材料。
- 结果：声明之后 Desktop 及其子目录读写恢复正常。

### 7 工具链行为

- hvigor 增量不感知 resfile/libs 变化 → 装机迭代前清缓存（脚本已自动）；
- HAP libs 的 `.node`/`.so` 会被 strip 去符号 → 对账用行为验证，勿按 md5 误判；
- `app.isPackaged` 恒 false（exec 名是 electron）→ 打包态分支用 OHOS 显式守卫；
- tsup 失败不回滚 out/ → 构建有 error 时勿装机。

## 文件与目录权限

鸿蒙按目录授权，三类目录的授予方式各不相同：**用户目录权限**是 system_grant，装机即授、应用不引导；**全盘权限**是 manual_settings，应用只能引导；**Desktop 权限**是 user_grant，由系统在访问时弹窗。应用对三者的处理也不同——用户目录权限与 Desktop 都保持代码无感，只有全盘要主动引导。

### 1 权限模型

| 权限                                           | 覆盖范围                                                                   | 授予方式                                                                    |
| ---------------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `ohos.permission.READ_WRITE_USER_FILE`         | 用户目录（真实 home 及其下的 Documents/Download 等公共路径）；Desktop 除外 | `system_grant`：声明 + Profile ACL 即装机即授，用户零操作、无设置开关       |
| `ohos.permission.ACCESS_USER_FULL_DISK`        | 用户公共路径免弹窗访问（可选增强）                                         | `manual_settings`：系统设置面板；应用只做引导；不开启不影响真实 home 可读性 |
| `ohos.permission.READ_WRITE_DESKTOP_DIRECTORY` | 仅 Desktop                                                                 | `user_grant`：声明后由系统按访问/首次启动弹窗确认；应用不在启动路径主动请求 |

`module.json5` 同时声明三项；`READ_WRITE_USER_FILE` 与 Desktop 权限是受限权限，需随签名 Profile 的 allowed-acls 下发（缺 ACL 安装报 9568289，见 [平台权限与系统约束](#平台权限与系统约束)）。Documents/Download 不单独声明目录权限。

三项权限互不包含：用户目录权限不覆盖 Desktop（实测 EPERM），全盘权限不替代用户目录权限，反之亦然。

#### 平台事实

- 用户目录工具链 exec 的解锁来自 `CUSTOM_SANDBOX`（system_grant，装机即授）；**全盘权限不参与用户目录 ELF exec**。rc 文件、用户工具目录、`~/.ssh/config` 的读取以真实 home 实际可读为准。
- 核心功能（编辑器、agent、已授权工作区）不依赖任何目录权限。用户目录权限（`READ_WRITE_USER_FILE`，system_grant）随装机授予，覆盖真实 home 与 Documents/Download 等公共路径的读写：数据根与 `HOME` 恒落应用沙箱（main 与 host 各自求值同一份补丁，host 侧自算），真实 home 只作只读输入源。
- **真实 home 可读性以 `isOhosRealHomeReadable()` 为唯一判据**（对真实 home 做 `accessSync(R_OK|X_OK)`），不等价于任何权限的 token：`READ_WRITE_USER_FILE` 是 system_grant，授权状态恒为已授权；`ACCESS_USER_FULL_DISK` 是 manual_settings，可能已授权而真实 home 仍读不到。判据只决定「能不能读」，不决定数据根落点。
- 读不到真实 home 时：不采集也不注入用户 shell 环境、`~/.ssh/config` 不可读、`~/.harmony` 读不到；终端与 Agent 的其余能力不受影响。
- **全盘权限是可选增强**：它只影响用户公共路径的访问是否免弹窗，不参与真实 home 可读性判定，也不是用户 PATH 采集或终端可用的前置条件。应用引导只说明用途与当前位置，不承诺「不开就用不了终端」。
- 授权状态变化只推状态，不改变数据根，也不要求重启。
- 启动即索要属于过度索取；应用内提示只出现在引导页与主页 toast。
- Desktop 与 Documents 的 DAC/ACL 完全一样（owner `20001006`、group `file_manager`、`drwxrws--x`），但 Desktop 走独立的受限权限，已授全盘权限仍然 EPERM。声明 Desktop 权限后读写恢复正常（真机 7.0.0.115 / API 26 实证）。
- 系统设置里的全盘权限开关在应用运行中可点，点击后直接进入生物识别确认，页面不提示「请关闭应用后修改」；开关对运行中进程是否立即生效未验证。`atm perm -c` 撤不掉这类权限，撤权只能走设置 UI。
- 未授权时应用进程连**读**真实 home 都被拒（实测 `readFile('/storage/Users/currentUser/.zcode/v2/setting.json')` → `EPERM: operation not permitted, open ...`）。真实 home 的既有数据应用不读也不写：数据根恒在应用沙箱，撤销授权不触发任何数据迁移。

### 2 产品规则

1. 启动与窗口创建路径不出现任何全盘权限相关界面，也不调用权限请求 API。权限状态变化只刷新状态，不弹模态。
2. **一次性 toast**：首次进入主页面（判定＝App 挂载；登录页 WelcomeScreen 期间 App 不挂载，天然排除）且未授权时，在右下角展示一次应用内 toast：说明用途 +「去开启」按钮。文案只讲全盘权限的用途（公共路径免弹窗）与可选性质，不暗示不开就不能用终端或 Agent。**不自动消失**——只有用户点关闭（×）才消失；「去开启」后 toast 保留（状态由轮询回流）。**不设登录态门槛**——API Key 模式跳过登录后无 user 对象也要展示。展示即持久化标记（renderer localStorage），之后启动/会话只展示一次；「清除应用数据」后标记随 localStorage 重置。
3. **引导页说明**：职业引导向导（OccupationOnboarding，设置 → 引导 可重开）末尾的「鸿蒙系统环境介绍」一步（仅 OHOS）并列展示两项状态——用户目录访问（按真实 home 实际可读判定）与全盘权限（可选增强，当前授权状态）——并说明全盘权限的用途与不开启的影响 +「跳转」按钮（触发同一授权链路，状态经轮询回流刷新）。导航规则：偏好页「跳过」进入鸿蒙页，跳过语义（偏好按未选择记录）保留到鸿蒙页「开始使用」；鸿蒙页作为末页**不显示跳过按钮**，只有「开始使用」。
4. **Desktop 不做应用内提示**：没有独立卡片、按钮或权限桥。代码正常读写 Desktop，系统未授权时由系统弹窗处理（把 Desktop 下的目录作为工作区、终端 `cd` 到 Desktop 执行命令等）。用户也可以提前在系统设置里授予，应用不感知、不缓存该状态。
5. **状态回流**：ArkTS 在 `onCreate` 与 `onWindowStageCreate` 就查一次 `checkAccessTokenSync` 并落桥文件（冷启动的落盘早于 main 启动引导的读取），`onForeground` 与 1s 轮询在值变化时重写；renderer 经推送自动刷新（授权成功不额外弹提示）。PC 上窗口覆盖/切回不触发 ability 的 `onForeground`/`onBackground`，所以状态回流依赖 1s 轮询 `checkAccessTokenSync`（值变化才写桥文件）。
6. 点击「去开启」不乐观翻转任何 UI 状态；以系统真实授权状态为唯一事实。
7. **授权/撤销变化只推状态**：授权状态变化时 main 把新的 `{supported, granted}` 推给 renderer，UI 刷新当前状态即可；不弹模态、不要求重启、不触发数据迁移。数据根恒落应用沙箱（[impl-03](impl-03-运行时与终端.md) §4），授权只决定「真实 home 读不读得到」。

### 3 状态所有者与链路

```text
ArkTS EntryAbility（状态唯一采集者）
  │ onCreate / onWindowStageCreate / onForeground / 1s 轮询：
  │   checkAccessToken(ACCESS_USER_FULL_DISK)
  │ 写桥文件 <haps/zcode/files>/full-disk-access.json { granted, updatedAt }
  │ READ_WRITE_USER_FILE 是 system_grant：无用户开关，不轮询、不跳设置页
  ▼
main desktopOhosFullDiskAccess.ts（桥文件读者 + fs.watch 推送）
  │ IPC：OhosFullDiskAccessStatus(invoke) / OhosFullDiskAccessChanged(send)
  │      状态 = {supported, granted(全盘增强), realHomeReadable(用户目录实际可读)}
  │ env：ZCODE_OHOS_USER_FILE_ACCESS="1"/"0"（用户目录读写是否生效）
  │      ZCODE_OHOS_FULL_DISK_ACCESS="1"/"0"（全盘增强是否开启）
  │      main 侧：桥文件缺失时不写该键（未知 ≠ 未授权），watch 回调在桥文件出现后补写
  │      agent 侧：每次工具子进程 spawn 现读桥文件（host 不继承 main env）
  │ 授权变化：只推状态，不迁移数据、不提示重启（impl-03 §4）
  ▼
preload window.zcode → desktopPlatform（IPlatformService 可选方法）
  ▼
packages/ui：OhosFullDiskAccessPrompt（一次性 toast）+ OccupationOnboarding 引导步骤

授权触发（renderer → ArkTS，请求文件通道）：
  OhosFullDiskAccessRequest(send) → main 写 <haps/zcode/files>/full-disk-access.request
  EntryAbility 前台 1s 轮询发现请求文件：删除 + openPermissionOnSetting 拉系统设置页
  （openPermissionOnSetting 失败时 startAbility 跳应用信息设置页兜底）
```

- 桥文件路径约定与 window-theme 桥一致：main 侧写死 `/data/storage/el2/base/haps/zcode/files`（ArkTS `this.context.filesDir` 的模块级形态，见 [impl-05](impl-05-显示主题与性能.md)）。
- **取值时机**：桥文件是授权状态的唯一投影，三个读取方各按自己的时机取值——main 启动引导读一次
  （桥文件还没落盘时状态未知，不把「还没写」当成「未授权」写进 env，桥文件出现后由 watch 回调
  补写）；agent 侧每次工具子进程 spawn 现读一次（会话级 env 快照会把「会话创建时还没落盘」
  冻结成整场未授权）；UI 在显示该状态时重新查一次，不只依赖变更事件。
- 「已展示标记」归 renderer（localStorage key `zcode:ohos-full-disk-prompt-shown:v1`）；「授权状态」唯一事实是系统授权，桥文件是它的投影。
- 应用内不提供设置页开关；权限只能在系统设置中开启或关闭。
- Desktop 权限**不进这条链路**：不建状态文件、不建请求通道。

### 4 接口

- **iframe / window.open 导航自定义 scheme 在 OHOS Electron 上静默失败**（无 onNewWant、无外部协议分发），不能由 web 侧导航触发系统能力。触发统一走：renderer `OhosFullDiskAccessRequest` IPC → main 落 `full-disk-access.request` → EntryAbility 前台 1s 轮询消费并拉 `openPermissionOnSetting`；失败兜底跳应用信息设置页。
- IPC（`packages/shared/src/channels.ts`）：
  - `OhosFullDiskAccessStatus`（invoke → OhosFullDiskAccessStatus）：main 读桥文件；文件不存在/损坏视为未授权（与系统真实状态的下一次 ArkTS 写入对齐）。
  - `OhosFullDiskAccessChanged`（main→renderer send）：桥文件 fs.watch 变更推送。
  - `OhosFullDiskAccessRequest`（send → void）：main 写请求文件。
- `IPlatformService`（均为可选，仅 Desktop-OHOS 实现）：`getOhosFullDiskAccessStatus()`、`onOhosFullDiskAccessChanged(handler)`、`requestOhosFullDiskAccess()`。
- 状态契约 `OhosFullDiskAccessStatus` 有三个字段：`supported`（当前平台是否有这个入口）、`granted`（全盘增强 `ACCESS_USER_FULL_DISK` 是否已开启）、`realHomeReadable`（真实 home 是否实际可读，即用户目录读写是否生效）。两个授权位互不等价；状态变化不带任何需要重启或迁移的语义。
- agent 侧暴露两个快照：`ZCODE_OHOS_USER_FILE_ACCESS`（`shared/runtimeEnv.ts` 常量 `ZCODE_OHOS_USER_FILE_ACCESS_ENV_KEY`）= 用户目录读写是否生效（判据是真实 home 实际可读）；`ZCODE_OHOS_FULL_DISK_ACCESS`（常量 `ZCODE_OHOS_FULL_DISK_ACCESS_ENV_KEY`）= 全盘增强是否开启。main 侧在启动时注入、IPC watch 回调刷新 `process.env`；agent 侧的取值由 agent spawn env 的构造处按平台事实自取（`services/ohos/ohosFileAccessEnv.ts`），host 由 appspawn 拉起、不继承 main 的 env。**取值语义**：用户目录位是会话级快照（判据是真实 home 实际可读，运行期间不变）；全盘位在每次工具子进程 spawn 时现读桥文件——桥文件读不到就保留继承来的值（未知 ≠ 未授权）。agent 提示词与 `ohos-dev` skill 教的是 `echo $HOME` 判定配方。

### 5 验收

- 全新安装首次进入主页面：右下角出现一次 toast；关闭后重启不会再次出现。
- toast 点「去开启」→ 出现系统「访问全盘文件」面板；开启后返回应用，状态自动刷新。
- 首次进入时已完成授权：不弹 toast。
- 登录页不弹（App 不挂载）；API Key 模式跳过登录进入主页要弹；退出登录再登录不重复弹（标记仍在）。
- 引导页/主页只有全盘权限与用户目录访问两项提示，没有 Desktop 专属提示；设置页不提供全盘权限开关。
- 冷启动无权限弹窗；把 Desktop 下的目录作为工作区、或在终端 `cd` 到 Desktop 执行命令时，未授权场景由系统弹窗处理，应用代码不需要额外请求。
- 应用运行期间在系统设置里开关全盘权限：状态自动刷新，不弹模态、不要求重启；`echo $HOME` 始终是应用沙箱 base。
- 授予 `READ_WRITE_USER_FILE`（装机即授）时：真实 home 可读（`isOhosRealHomeReadable()` 为真）、用户 shell 环境被采集、`~/.ssh/config` 可读；与全盘权限开关状态无关。
- agent Bash 里 `printenv ZCODE_OHOS_FULL_DISK_ACCESS` 与 `printenv ZCODE_OHOS_USER_FILE_ACCESS` 都取到值（`"1"` 或 `"0"`）：全盘增强位与系统授权开关一致，用户目录位与真实 home 可读性一致。
- 未授予 `READ_WRITE_USER_FILE` 的包：真实 home 读不到，用户 PATH 不采集，终端与 Agent 的其余能力正常。
- 只授予全盘权限、未授予用户目录权限：真实 home 仍读不到（两者不互相替代）。
- Documents/Download 不单独声明目录权限：授予用户目录权限后可读写。
- 用户目录权限对 Documents/Download 的覆盖与 Desktop 的行为以应用身份探针实测为准：shell uid 看不到 `/storage/Users`，探针必须在应用进程内执行。
- 非 OHOS 平台：无 toast、无设置项、IPC 不产生。

## 凭据安全存储

上游 v3.18.2 把凭据容器升级为 `enc:v2:`：主密钥放系统钥匙串（`@napi-rs/keyring`），Host 经凭据桥
向 Main 请求加解密。该原生包没有 OHOS 产物，本文固定鸿蒙侧的密钥落点与回退边界。

### 系统能力

HarmonyOS 的等价物是 **Asset Store Kit**：ArkTS 接口 `@ohos.security.asset`，native 接口
`<sdk>/native/sysroot/usr/include/asset/asset_api.h`（`libasset_ndk.z.so`，API 11+）。它提供
按别名存储的敏感字节（`ASSET_TAG_SECRET`），系统负责加密与访问控制，语义对应桌面钥匙串条目。
`HUKS` 管不可导出的密钥，不适合本场景：凭据容器需要取回一段可再派生的密钥文本。

### 决策

| #   | 决策                                                                      | 理由                                                                                   |
| --- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| D1  | 自有 NAPI 绑定 `ohos_asset_keyring.node`（`native/ohos-asset-keyring`）   | Node 侧不能直接调 ArkTS 接口；与 `zcode_sqlite.node` 同一构建/打包链，不引入文件轮询桥 |
| D2  | 主密钥条目别名 = `ZCode Credential Encryption:<sha256(凭据文件绝对路径)>` | 与桌面钥匙串「按数据根隔离」一致；换数据根得到新条目，不串用其它数据根的密钥           |
| D3  | 仅 Main 访问资产库；Host/CLI 仍走上游凭据桥                               | 系统主密钥不进 Host/CLI，保持上游边界                                                  |
| D4  | 资产库不可用时回退同目录私钥文件（`credential-secret`，0600）             | 保证登录永远可保存；回退打 warn，不静默降级                                            |
| D5  | OHOS 构建不把桌面钥匙串原生包 stage 进 agent bundle                       | agent 以进程内 Worker 运行，凭据只经 Host→Main 桥；HAP 里不放其它平台二进制            |
| D6  | 回退与已绑定目录的自动重置由上游实现，OHOS 只保留「选后端」一层           | Main 对全平台开启回退 + 重置；OHOS 不单独 bootstrap，减少分叉                          |

> 跨包边界：D2 的别名只随凭据文件路径变化，资产库条目又**按应用（uid）隔离**，两个包共用同一数据根时会互相作废登录态（查不到密钥触发重置，或解不开对方密文）。开发包使用独立数据根 `<sandboxBase>/.zcode-dev`（[impl-08](impl-08-开发包与数据根.md)），各自持有凭据文件与资产库条目；同一身份内换凭据文件路径仍会触发重置。

### 实现位置

```text
packages/desktop/native/ohos-asset-keyring/asset_keyring.c   资产库 NAPI 绑定（get/set/remove）
packages/desktop/native/ohos-asset-keyring/build.sh          交叉编译（与 sqlite 同一 SDK clang 探测）
packages/desktop/src/main/ohos/ohosAssetKeyring.ts             资产库 addon 加载、别名计算（不依赖 logger）
packages/desktop/src/main/ohos/ohosAssetKeyStore.ts          CredentialKeyStore 适配（候选布局、别名）
packages/desktop/src/main/ohos/ohosCredentialBootstrap.ts    凭据 cipher factory（资产库 keyStore 注入）
packages/desktop/src/main/index.ts                           Main 全局凭据服务用的 cipher（回退/自动重置在此开启）
packages/desktop/src/main/desktopHostProcess.ts              Host 桥使用的 cipher（同一 factory；Host 不直接访问资产库）
packages/desktop/scripts/build-ohos.ts                      自动编译 + 双份复制（app 根 + HAP libs）
```

打包布局与 `zcode_sqlite.node` 一致（impl-03）：`resfile/resources/app/`、`electron/libs/arm64-v8a/`、
`libs/arm64/` 三个候选都要能找到；缺 resfile 副本会让 HarmonyOS 7 PC 抽取布局下首选后端落空。

### 不变量

1. 资产库路径下主密钥明文不落盘；回退文件只允许同目录 0600。
2. 凭据文件路径是别名的唯一来源；不得用固定全局别名。
3. 密钥不经任何 RPC 暴露（上游 `CredentialCipher` 约束不变）。
4. 资产库失败必须走回退或抛出 `CREDENTIAL_SECURE_STORAGE_UNAVAILABLE`；禁止静默吞错。
5. 回退开关必须在首次凭据访问前开启；回退开启后不访问系统库。
6. 资产库条目只按凭据文件绝对路径计算别名，不得引入与数据根切换相关的条目迁移路径；别名不变即条目不变。

### 运行行为

- HAP 内 `libs/arm64-v8a/ohos_asset_keyring.node` 经系统抽取后从 `/data/storage/el1/bundle/libs/arm64/`
  成功加载；resfile app 根的副本因 dlopen namespace 限制加载失败，属预期，候选链覆盖两种布局。
- `OH_Asset_Query` 首次返回 `ErrCode::NotFound`，随后 `Add` 成功；Main 与 Host 共用同一密钥，
  `web-remote-control` 取登录态成功，凭据以 v2 格式保存。
- 桌面端 `@napi-rs/keyring` 不出现在 HAP（构建期已裁剪），密钥只经资产库/私钥文件。

### 验收

- 真机：登录 → 保存凭据 → 杀进程重启 → 静默登录成功；`credentials.json` 内容为 `enc:v2:os:`。
- `ohos_asset_keyring.node` 在 HAP 的 app 根与 `entry/libs/arm64-v8a/` 各一份。
- 删除资产库绑定后启动：日志出现回退 warn，登录仍可保存（`enc:v2:env:` + `credential-secret`）。
- `pnpm typecheck` 通过；`ohosAssetKeyStore` 不参与 README/前端代码。
