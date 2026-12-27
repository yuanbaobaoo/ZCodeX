# impl-06 本机电脑控制（CUA）

> 状态：已实现（真机验证）· 执行端：随包 ArkTS HAR，跑在独立 `:cua` 进程
> 上游接口：`computer-use` 工具面；本文是该能力在鸿蒙上的**唯一**规格

ZCode 在鸿蒙本机上做 Computer Use：截图、点击/拖拽/滚动、输入、按键、窗口与应用状态、跨应用拉起、帧流录屏。

- 执行端是随包的 **ArkTS 服务**（`ohos/cua` HAR），不经 hdcd，也不需要开发者模式。
- 前提只有两个产品权限：**辅助操作**（`CONTROL_DEVICE`）+ **截屏**（`CUSTOM_SCREEN_CAPTURE`）。
- 控制发生在**真实屏**（`displayId = 0`）。

## 1 目标与非目标

|        | 内容                                                                                                                                            |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 目标   | 复用上游 CUA 的工具面与调用链，只在 runtime 实现层接一个 OHOS 后端；设置页可门控、状态可回流、权限丢了能回收；Agent 操作在屏幕上可见            |
| 非目标 | 不做审批 UI（沿用上游 CUA 授权流程）；不提供 dev 档的 hdcd 控制动作；不实现原生 AVScreenCapture 录屏（要 manual_settings 加指纹，三方代劳不了） |

## 2 架构

```text
Renderer（CUA 插件 / 设置页）
  │  IPC：zcode:ohos-computer-control-status / -request（preload → main）
  ▼
main（desktopOhosComputerControlPermission.ts）
  │  读 status.json、watch 目录；写 permission.request
  ▼
文件桥 <haps>/zcode/files/computer-control/
  │  token.json / status.json / permission.request / start.request / cmd-*.json / ack-*.json
  ▼
:cua 进程（CuaHelperAbility → cua HAR 的 ComputerControlService，1s 轮询）
  │  screenshot.capture、inputEventClient、bundleManager、startAbility、
  ▼
系统能力
```

Agent 侧的调用链（与上游同构）：`mcp__node_repl__js` → node_repl host → cua-broker（UDS，socket 落 `ZCODE_OHOS_SOCKET_DIR`）→ `packages/zcode-cua/ohos-computer-use.js` → 上面的文件桥。

三条约定：

- **唯一写入方**：ArkTS 写 `token.json` 与 `status.json`，main 只读，并通过目录 watch 把状态推给 renderer。
- **命令协议**：main / Node 侧写 `cmd-<id>.json`（带 token），ArkTS 校验 token、执行、写 `ack-<id>.json`。文件即协议，不用 socket（沙箱对 UDS bind 有限制）。
- **路径单一来源**：`packages/desktop/src/main/ohos/paths.ts` 的 `OHOS_BRIDGE_PATHS`，ArkTS 侧用同样的目录名，契约测试钉着（不变量 3）。

### 2.1 模块与进程

| 位置                                       | 角色                                                                                                             |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `packages/desktop/ohos/cua/`（HAR）        | 执行端：文件桥、截图、输入、窗口布局。只依赖系统 Kit 与自身资源                                                  |
| `entry/ets/cuahelper/CuaHelperAbility.ets` | `:cua` 进程宿主，`process: ":cua"`；`init` 完成后执行宿主请求的自检，窗口创建后最小化                            |
| `entry/ets/entryability/EntryAbility.ets`  | 消费 `start.request` 拉起 Helper；把宿主 want 的 `zcode.selftest` 透传给 Helper；不创建 `ComputerControlService` |
| `packages/zcode-cua/ohos-computer-use.js`  | Node 侧工具编排（工具名 → 桥命令 → 结果整形）                                                                    |

CUA HAR 的边界：不 import `EntryAbility`、workspace、项目/会话 UI、Electron renderer；权限、ability、process 声明仍留在 entry 的 `module.json5`。

## 3 权限与门禁

| 权限                    | 类型 / 授予            | 作用                    | 缺失后果                        |
| ----------------------- | ---------------------- | ----------------------- | ------------------------------- |
| `CONTROL_DEVICE`        | manual_settings（ACL） | 输入注入、跨应用拉起    | 注入返回 201 / `not_authorized` |
| `CUSTOM_SCREEN_CAPTURE` | user_grant（normal）   | `@ohos.screenshot` 截图 | 截图 `unavailable`              |

`status.json` 回传两项产品权限与聚合结果，聚合口径是 **`controlDevice && screenCapture`**：

```json
{
  "apiAvailable": true,
  "permission": "granted",
  "permissions": { "controlDevice": true, "screenCapture": true },
  "capture": "...",
  "recordings": "...",
  "updatedAt": 0
}
```

- `granted` 由 main 推导、UI 再判一次。缺任一项：设置页开关锁定、已启用的电脑控制被回收，点击弹授权对话框并列出缺项（`listMissingOhosPermissions`）。
- 授权入口按缺什么分流：
  - 缺截屏 → 跳应用信息页（`application_info_entry`）。该页同时有「截屏」「辅助操作」两个开关；PC 上 `requestPermissionsFromUser` 对截屏是一秒拒，`openPermissionOnSetting` 也不会为它弹面板。
  - 只缺辅助操作（manual_settings）→ 用 `openPermissionOnSetting` 打开专用设置页；不可用时回退应用信息页。
  - 分流必须落到真有对应开关的页面。截屏已授权时不要打开辅助操作页——`SelectedResult.GRANTED=1` 不弹任何界面，用户看到的就是「点了没反应」。
  - `requestPermissionOnSetting` 只接受 user_grant，传 manual_settings 必报 `12100014`，不用它（见 [impl-04](impl-04-权限文件与凭据.md)）。
- **启动不弹任何授权框**：应用启动、状态回流、权限变化都不弹，只在用户点「去开启」时才跳设置页。
- **权限丢了要回收**：`useOhosCuaPermissionReconcile` 在 App 挂载时读一次状态；缺一个权限且插件仍启用 → `setEnabled(false)` 加 toast，开关回到关闭。权限恢复不会自动重开。
- **录屏不需要第三个权限**：帧流复用截屏权限，不声明 `CUSTOM_SCREEN_RECORDING`。
- **门禁口径**：只有 `controlDevice && screenCapture` 两个权限。ArkTS 写入的 `permissions`、main 的解析与 UI 的判定是同一口径；`ACCESS_VIRTUAL_SCREEN` / `FLOAT_VIEW` 不声明、不参与门禁。

## 4 真屏控制与会话模型

P1 用「单应用前台」逼近 mac / win 上的 PiP 隔离：

1. `get_app_state(app_ref)` 拉起目标应用，由系统把它前置；ZCode 留在后面，但不最小化（避免异常退出后窗口恢复不了）。
2. `window_layout` 桥命令返回 `window.getAllWindowLayoutInfo(0, {excludeSystemWindows:true})` 的矩形和自身窗口矩形；排除自身后，取面积最大的那个当 `target_window`。真机实证（API 26）：这个 API 三方可用；`getVisibleWindowInfo` 除 `supportsFocus` 外不可用。
3. 截图是**整屏**，坐标也保持全屏坐标，不裁剪不偏移——避免 frame 状态丢失导致点击错位。`target_window` 只作为诊断和视觉参照返回给模型。
4. `stop_computer_control` 清掉会话缓存；下次 `get_app_state` 重新取窗口矩形。
5. 启发式只有「移除自身窗口 + 目标窗口是最大窗口」这一条。判定失败时 `target_window` 缺省，模型按整屏坐标操作（fail-open 到整屏，不误加偏移）。

## 5 截图与录屏

| 能力 | 做法                                                                                                                                                                                             | 实测                                                               |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| 截图 | `@ohos.screenshot.capture({ displayId: 0 })` → `PixelMap` → 缩到 1280 宽、JPEG quality 60 → 落 `computer-control/shots/` → ack 返回路径；runtime 读文件转 base64，`provider: "arkts-screenshot"` | 3120×2080 原图缩到 1280 宽后单帧约 100KB；失败如实报 `unavailable` |
| 录屏 | `record_start`（fps 1–5，maxFrames 默认 300）让 ArkTS 定时截图落 `computer-control/recordings/<id>/frame-*.jpg`；`record_stop` 返回 `{ id, frames, bytes, dir }`                                 | 当前唯一三方可用、又不需要生物识别的录屏实现                       |

- **坐标换算**：模型读的是缩图坐标，`exec` 带 `coordSpace:"image"` 时 ArkTS 按 `display_width / width` 还原到显示坐标；不传则按显示坐标处理。
- **不降级到 native / hdcd**：截图失败就报 `unavailable`，由设置页引导授权。
- 缩图与降质量是为了让 Node 桥/Agent 连续观察时不被原图撑爆（3120×2080 原图单帧数 MB）。

## 6 系统光标

不使用自定义 Agent 指针，也不创建 `TYPE_FLOAT` 覆盖窗：

- 输入由 `inputEventClient` 注入，移动的是系统光标；用户看到的就是系统光标本身。
- 不声明 `SYSTEM_FLOAT_WINDOW`，不加载 `CursorOverlay`，不维护 20s 指针 idle 计时器。
- 截图只截系统画面，不额外画指针标记；模型按真实界面判断动作结果。
- `stop`/`shutdown` 只回收输入、截图与桥状态；没有指针窗口需要销毁。

## 7 工具面与规则（P0）

沿用上游 CUA 的工具与语义：`request_access`、`stop_computer_control`、`list_apps`、`list_windows`、`get_app_state`、`left_click`、`left_click_drag`、`scroll`、`type`、`paste`、`key`、`perform_action`、`set_value`、`select_text`，加上 OHOS 接入的 `record_start` / `record_stop`。

| 规则                     | 做法                                                                                                                                                                  | 为什么                                                                                                                                        |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `app_ref` 才是 SDK 字段  | 解析顺序 `app_ref` → `app` / `app_id` / `target_app`；`{name}` 走内置别名（default browser / browser / 浏览器 → `com.huawei.hmos.browser`）                           | 只读 `app` 系列会丢失 `app_ref`，`get_app_state` 落在伪桌面                                                                                   |
| 拉起用 launcher want     | `{bundleName, action:"ohos.want.action.home", entities:["entity.system.home"]}`，失败再回退显式 `EntryAbility`；系统设置直接传 `com.huawei.hmos.settings.MainAbility` | 真机实证：浏览器用显式 `EntryAbility` 报 ability not found；系统设置没有 launcher want 入口，bundle-only 报 16000019，显式 MainAbility 可拉起 |
| 形似包名直接放行         | 形似包名（至少两段、点分隔、段首字母）的 `bundle_id` / `{name}` 直接作为拉起目标，不做白名单校验；注册表里声明了入口的目标继续带 ability                              | 公开 SDK 没有 bundle 枚举 API，注册表只有内置候选；新装应用只能按包名绑定（见 §7.1）                                                          |
| 拉起失败映射成结论       | `startAbility` 回 `16000001` / `16000019` 时对模型报 `app_not_found`；平台原始码只留在 ArkTS 侧 hilog                                                                 | 模型要的是「这个包拉不起来」的结论，不是平台数字（见 §7.1）                                                                                   |
| 不枚举应用               | `list_apps` 返回伪桌面加内置候选（浏览器 / Chromium / 设置 / 文件 / 记事本 / 计算器），并明示「非完整列表」与 `hdc-direct shell 'bm dump -a'` 的查法                  | 公开 SDK 没有 bundle 列表 API：`getAllBundleInfo` 不存在，`getVisibleWindowInfo` 要 `VISIBLE_WINDOW_INFO`（201）。宁可给候选，不编造应用      |
| 文本输入默认走剪贴板     | `type` 与 `paste` 都落 `paste` op（剪贴板 + 粘贴键，Ctrl+V 兜底）；落地判定为「没落进输入框」时用原始键通道补发一次                                                   | 输入法会截获键注入与粘贴键，两条通道都可能不落进输入框；投递链按「判定 → 兜底 → 如实上报」走，不假装成功（见 §7.2）                           |
| 键名兼容 mac 写法        | `Control_L` / `Shift_L` / `Alt_L` / `Meta_L` / `Cmd_L` 归一成 `ctrl_left` / `shift_left` / `alt_left` / `meta_left`；`Return` / `Esc` / `Del` 同样归一                | 模型习惯 mac 命名                                                                                                                             |
| 没有 AX 也返回可动作状态 | `get_app_state` 恒返回 visual mode 加截图，附带 `display`、`windows`（窗口矩形）与 `target_window`                                                                    | 缺 elements / window 时客户端会把结果拒掉；`getApp()` 不能因此失败                                                                            |
| 状态给真实值             | `bridge_alive` 读 token / status 文件；`screen_recording` 用最近一次截图结果；截图结果补 `width` / `height`                                                           | 面板上的状态要能对上现实                                                                                                                      |

### 7.1 应用绑定与拉起

- **注册表**：公开 SDK 没有 bundle 枚举 API（`getAllBundleInfo` 不存在，`queryAbilityInfo` 要系统权限），注册表只保留真机确认过的启动入口作为「可拉起候选」，不冒充完整应用列表。
- **按名绑定**：`app_ref` / `app` / `app_id` / `target_app` / `bundle_id` 给出的值只要形似包名（至少两段、点分隔、段首字母）就作为拉起目标，不做白名单校验；新装应用因此能按包名直接绑定。
- **显示名**：先查内置别名（`default browser` / `browser` / `浏览器` → `com.huawei.hmos.browser`，`harmonyos desktop` → 伪桌面）；别名未命中且不像包名时报 `invalid_request`，并指引用 `hdc-direct shell 'bm dump -a'` 查包名。
- **ability 特例**：注册表里声明了入口的目标继续带 ability（系统设置 `com.huawei.hmos.settings.MainAbility`）；其余目标走 launcher want（`action=home` + `entity.system.home`），系统拒绝后再回退显式 `EntryAbility`。
- **失败结论**：拉起被系统拒绝（`16000001` 指定的 ability 不存在 / `16000019` 没有匹配的 ability）时对模型报 `app_not_found`；平台原始码只留在 ArkTS 侧 hilog，不进模型上下文。
- **查包名**：`list_apps` 的 note 指明用 `hdc-direct shell 'bm dump -a'` 枚举包名，再按 `get_app_state({app_ref:{bundle_id:'<bundle>'}})` 绑定。

### 7.2 输入通道与兜底链

| 通道       | 承载方式                                    | 适用             | 已知限制                                        |
| ---------- | ------------------------------------------- | ---------------- | ----------------------------------------------- |
| 剪贴板粘贴 | pasteboard 写入 + 系统粘贴键（Ctrl+V 兜底） | 任意文本，含中文 | 部分输入法的 IME 层吞掉粘贴键，文本不落进输入框 |
| 原始键事件 | 逐字符 `key_down` / `key_up`                | 仅 US 布局 ASCII | 非 ASCII 表达不了；拼音输入法会吞掉字符分隔符   |

投递链：

1. `type` / `paste` 先走剪贴板粘贴通道；`strategy:"event"` 显式指定原始键通道。
2. ArkTS 侧投递后给出落地判定：`detected`（屏幕出现变化）/ `not_detected`（屏幕无变化，文本没落进输入框）/ `unverified`（取不到判定依据，例如截屏权限缺失）。
3. 判定为 `not_detected` 时，ArkTS 侧在回执里带上可执行兜底（原始键通道 + 原文），由 Node 侧补发一次。判定依据缺失时按已送达处理，不重复写入同一段文本。
4. 原文非 ASCII 时没有可用的键通道，投递判为失败并如实上报（`input_not_delivered`，`action_sent:false`），由模型改走应用自带的粘贴菜单或改输 ASCII。

跨输入法版本差异：落地判定只有「屏幕有没有变」这一条代理信号（公开 SDK 读不到别的应用的输入框内容），输入法弹出候选窗同样会让屏幕变化，因此 `detected` 只表示屏幕有变化，不表示文本正确；判定缺失一律按未判定上报。

### 7.3 控件树现状

公开 SDK 拿不到别的应用的无障碍树，`get_app_state` 的 `elements` 恒为空，状态形态是 visual mode：截图 + 全屏坐标操作。窗口布局只有矩形没有身份，`windows` / `target_window_rect` 只作诊断与视觉参照，不做坐标偏移。`perform_action` / `set_value` / `select_text` 需要控件树，保持报错并给出可读原因与替代路径（点坐标 + `type` / `paste`）。

**发布时注意**：CUA 的工具面由 `node-repl-host` 插件的 `dist/mcp/server.js` 携带（`@zcode/zcode-cua` 构建时被打进这个 bundle）。只改 `packages/zcode-cua` 不会进 HAP，必须同时重建 `@zcode/node-repl-host`。设备插件缓存按 `dist/build-identity.json` 比较：该文件记录 `cuaHelperBuildId` 和 `server.js` 的 SHA-256，内容变化就重新 seed；只改 CUA 代码、不 bump 版本号也会生效。发布版本号仍按发布规则更新。

## 8 生命周期与清理

```text
Agent 首次调用任一工具
  → Node 侧 ensureBridgeToken 写 start.request
  → EntryAbility watcher 消费 → startAbility(CuaHelperAbility, process=":cua")
  → Helper onCreate 初始化 ComputerControlService → 写 token.json / status.json（bridge ready）
  → 工具执行（cmd/ack 往返）
Agent stop / reset
  → Helper 删 token/status → 100ms 后 terminateSelf → :cua 进程消失
主进程异常退出
  → 随 app 一并清理；下次调用重新拉起
```

- Helper 的主窗口创建后立即 `minimize()`，不抢前台。
- 不做「常驻 Helper」：`:cua` 进程按需拉起、空闲即退，避免长期占用输入/截屏权限。

## 9 失败模式

| 症状                                 | 原因                               | 处理                                                        |
| ------------------------------------ | ---------------------------------- | ----------------------------------------------------------- |
| 工具返回 `not_authorized`            | 辅助操作或截屏没授予；注入返回 201 | 设置页「去开启」→ 系统设置页                                |
| `unavailable`（截图）                | 权限被撤销，或截屏 API 失败        | 看 `checkScreenCapturePermission` 日志与权限状态            |
| 开关锁定、点「去开启」跳到应用信息页 | 缺截屏（正常分流）                 | 在应用信息页同时打开「截屏」与「辅助操作」                  |
| 点击没反应                           | 坐标基于上一轮布局，或目标窗口失焦 | 先 `get_app_state` 重新取布局                               |
| 拉起无效                             | bundle / ability 不匹配            | 用 `launch` 校验 bundle，必要时回退 launcher want           |
| `app_not_found`                      | 包没装，或没有对本调用方开放的入口 | 用 `hdc-direct shell 'bm dump -a'` 查真实包名再绑定         |
| `input_not_delivered`                | 文本没落进输入框，且原文非 ASCII   | 改用应用自带的粘贴菜单，或改输 ASCII                        |
| `helper_unavailable`                 | 桥 token 缺失，或 `:cua` 没起来    | 重启应用；确认 `CuaHelperAbility onCreate` / `bridge ready` |
| 录屏 0 帧                            | 截屏失败或权限被撤销               | 先验证单张截图                                              |

## 10 安全边界

- 桥目录在应用沙箱内，只有应用自己读写；token 每次启动重新生成，ArkTS 校验通过才执行。
- 设备调试由 agent 走 `hdc-direct` CLI；CUA 仍是唯一能改设备状态的产品通道（[impl-11](impl-11-平台适配治理与不变量.md)）。
- 截图、录屏都不越出应用沙箱；模型只拿到当次的 base64 或路径。

## 11 验收

| 场景                         | 期望                                         | 证据                                                            |
| ---------------------------- | -------------------------------------------- | --------------------------------------------------------------- |
| 两权限齐 → 开电脑控制        | 开关可开、插件启用                           | `bridge ready: api=true permission=granted`                     |
| 缺截屏 → 开电脑控制 → 去开启 | 开关锁定，对话框列出「截屏」，跳到应用信息页 | `permission panel: control=true capture=false` 加应用信息页     |
| 撤销权限 → 重启 ZCode        | 开关自动关闭并 toast                         | `permissions refreshed` 两个字段都有变化                        |
| 截图                         | 1280 宽 JPEG，无合成指针标记                 | `screenshot ok: 1280x853 <bytes>`、`provider: arkts-screenshot` |
| 录屏                         | N 帧、字节数                                 | `record stopped: frames=5 bytes=…`                              |
| 拉起                         | 目标进程出现                                 | `launch dispatched: <bundle>` 加 `ps`                           |
| 独立进程                     | `ps` 见 `…:cua`，stop 后消失                 | `ps: o.zcode.dev:cua`、`CuaHelperAbility onDestroy`             |
| 启动                         | 不弹任何授权框                               | 冷启动日志里没有权限请求                                        |

## 12 自动化链路与排查

Agent 的自动化能力是一条多层链路，任何一层断开都表现为「Agent 说做不了」，但根因完全不同：

```text
模型
 └ mcp__node_repl__js（MCP 工具）
    └ node_repl host 进程（stdio MCP server）
       └ cua-broker（UDS + token，socket 落 ZCODE_OHOS_SOCKET_DIR）
          └ OhosComputerUseRuntime（packages/zcode-cua/ohos-computer-use.js）
             └ 文件桥 → :cua 进程（cua HAR 的 ComputerControlService）
                └ screenshot / inputEventClient / startAbility

旁路（调试/部署，不依赖 MCP）：
  agent Bash 的 hdc-direct（随包 CLI，TCP target）
```

CUA 的每一层都经由 `mcp__node_repl__js`；该工具缺席时，技能加载、插件开关、权限授予全部正常也无济于事。

### 12.1 症状速查

| 症状                                                                 | 根因                                                                                | 处置                                                                                                                                 |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| MCP 面板全红「MCP 进程启动失败」，hilog 有 `spawn …/electron EACCES` | 拦截没生效：spawn args 未命中 Worker 伪子进程的三种形态（impl-03 §1），落到真 spawn | 对照 hilog `[ohos-spawn] node child in worker` 是否出现；查 args 前缀里的 Node 旗标是否都被 honour                                   |
| 会话工具面无 `mcp__node_repl__js`（面板可能绿）                      | ① 同上；② MCP 服务器启动晚于本轮工具表生成                                          | ① 由 Worker 伪子进程形态处理；② 下一轮 `initializeMcp` 会补注册；持续缺失按 §12.2 取证                                               |
| Agent 在 Bash 里翻 socket、自造 bridge                               | 没拿到 `mcp__node_repl__js`，退化为旁路探索                                         | 拿到 `mcp__node_repl__js` 后即恢复；别按它猜的路径排查                                                                               |
| 开关能开，但会话里没有 `agent.computerUse` 工具                      | 插件未启用，或 `node_repl` 宿主没注册（Browser Use 与 Computer Use 都关时）         | 查插件启用态与 hilog 的 `node child in worker`；见本文 §2                                                                            |
| 截图 `unavailable`                                                   | 权限被撤销 / 截屏 API 失败                                                          | 查 `checkScreenCapturePermission` 日志                                                                                               |
| 录屏 0 帧                                                            | 截屏失败 / 权限撤销                                                                 | 先验证单张截图；帧流复用截屏权限                                                                                                     |
| CUA 报 "runtime bridge is unavailable"                               | ① runtime 标记被 env 清洗；② broker UDS 落真实 home 被拦                            | 由 `ZCODE_OHOS_CUA_RUNTIME` + `ZCODE_OHOS_SOCKET_DIR` 保证                                                                           |
| 模型说 "no window bound"，转去 `list_windows`                        | `list_apps` 只给内置候选（公开 SDK 无法枚举应用）                                   | `list_apps` 标注「非完整列表」与 `hdc-direct shell 'bm dump -a'` 的查法；`get_app_state({app_ref:{bundle_id}})` 按包名绑定并透明拉起 |
| 文本没进输入框                                                       | 输入法吞掉粘贴键或键注入                                                            | 看 `type` / `paste` 回执的 `landed`：`not_detected` 已用原始键通道兜底；非 ASCII 报 `input_not_delivered`                            |
| 应用启动后开关仍 ON、权限其实已撤销                                  | 插件启用态持久化                                                                    | `useOhosCuaPermissionReconcile` 启动回收（见本文 §3）                                                                                |
| CUA 首次调用超时 / `helper_unavailable`                              | `:cua` 没被拉起，或 token 未生成                                                    | 看 `start.request` 是否被消费、`CuaHelperAbility onCreate` 与 `bridge ready`                                                         |

### 12.2 取证工具箱（按可靠性）

| 工具                                                                                | 用途                                                                      | 注意                                                                                           |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `hilog -x \| grep 'node child in worker'`                                           | 最硬证据：stdio MCP 是否已被 spawn 拦截转成 Worker 伪子进程（impl-03 §1） | 比面板可信；官方 stdio MCP 没有 `server.mjs` 子进程可看（`ps` 里出现 `server.mjs` 反而是异常） |
| `ps -ef \| grep ':cua'`                                                             | CUA Helper 是否在跑                                                       | 只有调用过 CUA 才会出现；stop 后应消失                                                         |
| `~/.zcode/cli/rollout/model-io-<sessionId>.jsonl`（开发态在 `cli/debug/`）          | 唯一能证明「模型发了什么」                                                | 区分模型能力问题与 harness 丢参                                                                |
| MCP 面板                                                                            | 服务器连接状态                                                            | 面板与故障排查走独立进程；面板绿 ≠ 会话工具面有                                                |
| `devecocli log --bundle-name io.github.yuanbaobaoo.zcodex.dev --from 2m`            | 应用 hilog（含 main/host 转发）                                           | 需 `DEVECO_CLI_CLT_PATH`；否则报 "DevEco Studio installation not found"                        |
| `aa start … --ps zcode.selftest perm\|control\|screenshot\|record\|launch:<bundle>` | 免模型自检                                                                | 先 `aa force-stop`，否则不触发 onCreate；自检跑在 `:cua` 进程                                  |
| 应用内 Bash（让 Agent 执行）                                                        | 读应用命名空间 `~/.zcode/...`                                             | shell 域读不到应用命名空间；反之亦然                                                           |

### 12.3 复现与自检命令

下例用 dev 包名；正式包去掉 `.dev`。

```bash
# stdio MCP 拦截与 CUA Helper 是否真的起来
hdc-direct shell "hilog -x | grep 'node child in worker'"
hdc-direct shell "ps -ef | grep ':cua' | grep -v grep"

# 免模型自检（先 force-stop）
hdc-direct shell "aa force-stop io.github.yuanbaobaoo.zcodex.dev"
hdc-direct shell "aa start -a EntryAbility -b io.github.yuanbaobaoo.zcodex.dev --ps zcode.selftest screenshot"
devecocli log --bundle-name io.github.yuanbaobaoo.zcodex.dev --from 1m | grep -E "selftest|bridge ready"
```

自检参数的落点与顺序：

- `EntryAbility.onCreate` 只读 `want.parameters['zcode.selftest']`，拉起 `CuaHelperAbility` 时作为 want 参数透传；无该参数则不带 `parameters`，启动与其他入口一致。
- `:cua` 进程的 `CuaHelperAbility.onCreate` 先 `ComputerControlService.init(context)`（建 `bridgeDir`、写 `token.json`、起 1s 轮询），`.then` 之后才执行自检——自检与生产命令同进程、同初始化状态。
- `perm` / `control` 延后 4s：`onCreate` 阶段 ability 未前台，权限弹窗会被系统忽略。
- 未知 kind 只打一条 `unknown selftest kind` warn，不做其他动作。
- 取证看三处 hilog：`EntryAbility` 的 `forward selftest to CuaHelper`、`CuaHelperAbility` 的 `onCreate` / `selftest requested`、`ComputerControl` 的 `bridge ready` 与 `selftest screenshot|record|launch` 结果。
- `launch:<bundle>` 只带包名，先按 launcher 入口（`action=home` + `entity.system.home`）拉起，目标无该入口时报 `16000019 No matching ability is found.`；再回退显式 `EntryAbility`，目标无该 ability 时报 `16000001 The specified ability does not exist.`。`com.huawei.hmos.settings` 既无 launcher 入口也无 `EntryAbility`，bundle-only 自检对它即落在这两条拒绝上；产品路径由 Node 侧 `packages/zcode-cua/ohos-computer-use.js` 的 `CURATED_APPS` 显式传 `com.huawei.hmos.settings.MainAbility`。带 launcher 入口的目标打出 `launch dispatched` 并返回 `selftest launch ok`；目标是调用方自身时 launcher want 报 `16000078 Multi-instance is not supported.`，回退 `EntryAbility` 打出 `launch dispatched via fallback ability` 并返回 `selftest launch ok`。

### 12.4 排查经验

| 教训                 | 说明                                                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 先分类再归因         | 用 model-io 原文区分「模型没发工具 / 工具没注册 / 调用被拒」，别一上来就猜链路                                                                               |
| 日志要分域           | hilog（系统 + main/host console）、应用命名空间里的文件（CLI/agent 结构化日志）、ArkTS 的 `ComputerControl` tag 是三套；拿错工具会得出「没有日志」的错误结论 |
| 面板状态不是会话事实 | MCP 面板进程和会话 pool 不是一回事                                                                                                                           |
| 模型额度会打断验证   | 额度用尽时改走进程表、面板、自检命令这些不依赖模型的证据                                                                                                     |

## 13 相关

- 权限与 API 语义：[impl-04](./impl-04-权限文件与凭据.md)
- 设备通道与 `hdc-direct`：[impl-07](./impl-07-设备通道与调试.md)
- 平台适配治理与不变量：[impl-11](./impl-11-平台适配治理与不变量.md)
- 待实施与收尾：[plan-01](../plan/plan-01-待实施与路线图.md)
