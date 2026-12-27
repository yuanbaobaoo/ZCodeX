# impl-03 运行时与终端

> 状态：已实现 · 本文是运行时适配点的**唯一**目录；每个适配点都包含实现在哪、为什么这么做

每条适配都按同样的顺序写：**平台约束 → 我们的做法 → 注意什么**。平台为什么长这样，见
[impl-04](impl-04-权限文件与凭据.md)；哪些功能在鸿蒙上直接不可用，见 [summary-01](../summary/summary-01-上游能力与鸿蒙新增.md)。

## 进程模型

```
HAP（io.github.yuanbaobaoo.zcodex）
 └─ main（Electron main，ArkTS EntryAbility 拉起）
     ├─ renderer / GPU（Chromium 子进程，XComponent 内 web 内容）
     ├─ terminal broker（main 进程内的 Worker 线程，持有 /usr/bin/zsh -il 与 -ilc）
     └─ NodeService host（系统 nativespawn 守护拉起，不继承 main env）
         ├─ host 服务（会话/任务索引/存储）
         │   └─ agent CLI = 进程内 Worker（worker_threads 跑 zcode.cjs）
         │       └─ Agent Bash = 同线程内的 broker exec 通道客户端（无独立进程）
         └─ 终端会话经 MessagePort 转发给 terminal broker（Host 不持有 shell）

     :cua（CuaHelperAbility，按需拉起）= CUA 执行端，见 impl-06
```

main 与 NodeService 由不同拉起方启动：main 由 ArkTS `EntryAbility` 拉起，NodeService 由系统
`nativespawn` 守护拉起（其 `/proc/self/exe` 是 `/system/bin/nativespawn`）。两者带同一
SELinux label（debug 装机为 `u:r:develop_tools_debug_hap:s0`），挂载视图却不同——main 视图里
`/usr/bin` 是已填充的真实目录，NodeService 视图里是 0411 空挂载；差别只在拉起者，以及随之
而来的 `/usr/bin` 是否被填充。

## 适配点

### 1. agent 跑在 host 进程里

- 约束：exec 链路受限，agent 起不了独立进程。
- 做法：host 里用 `worker_threads` 跑 `zcode.cjs`，stdio 管道模拟 ChildProcess；Worker 的 `online`
  事件映射成 spawn 事件，是 runtime lifecycle "available" 的触发源，任务列表靠它，别删。
- 注意：Worker 的 stdout 是 JSON-RPC 专用通道，能被 agent 加载的模块（`@zcode/shared` 的
  sqlite/compat 链路）一律不准 `console.log`，否则宿主 parse 失败、`protocol_parse_error` 断链，
  还可能引发 agent 无限重生——统一用 `console.error` 或 serviceLogger。
- 注意：worker 的 `exit` 在 stdout 异常关闭时可能不触发，进程回收不能只靠它。transport 异常关闭
  时只落 warn（带帧长度与哈希，不落原始帧内容），worker 的 stderr 实时落 serviceLogger
  （`packages/services/src/zcode-agent/`）。
- **ZCodeX 自己的 Node 子进程是 agent 线程内的 Worker 伪子进程**（`shared/ohosSpawnCompat.ts` 的
  spawn 拦截，随 `--require ohos-node-compat.cjs` 预加载装在活的 `child_process` 模块对象上；
  bundle 里所有 spawn 调用点都在调用时从该对象取值）：`command === process.execPath` 且
  args 命中三种形态之一时，spawn 转成同线程内的 `worker_threads` 伪子进程，不 exec 任何
  bundle 树 ELF（impl-04）。三种形态：(a) `[绝对路径 .js/.cjs/.mjs 入口, 参数…]`——官方/内置
  stdio MCP server（plugin-host 前缀 `[zcode.cjs, __zcode-plugin-host, server]`）与
  dynamic-workflow 沙箱入口都是它；(b) `[--input-type=module|commonjs] --eval <源码> [-- 参数…]`——
  script/dynamic workflow 子进程；(c) 前 (a)/(b) 带 agent Worker 会下发的 Node 选项
  `--no-warnings`、`--require/-r`（转 Worker execArgv）、`--max-old-space-size=N`
  （转 `resourceLimits.maxOldGenerationSizeMb`）。未命中的形态原样放行真 spawn，按平台现状失败，
  不静默模拟；拦截只认 `process.execPath`，用户环境里的 node/命令一律原样执行，无兜底 shim。
- 伪子进程契约：`spawnfile`/`spawnargs`/`stdin`/`stdout`/`stderr`/`exit`/`close`/`kill` 与真
  ChildProcess 对齐（stdio 用 parentPort 消息桥接，exit 先于 close，kill 按信号语义收尾）；
  `pid` 恒为 undefined（线程没有进程身份，按 pid 的进程树终止/负 pgid 信号路径自然落空）；
  线程内 `process.argv = [execPath, …argv]`、env 恰为 spawn options.env、`process.cwd()` 返回
  请求的 cwd 而 `process.chdir()` 只更新该值——Worker 线程不能真 chdir，相对路径的真实文件
  访问仍落在宿主进程 cwd（已知限制）；`process.exit(code)` 的语义是投递退出消息并由父线程
  terminate 收口（真 `process.exit` 在 Worker 线程会连 Host 一起杀），未捕获异常/未处理拒绝走
  同一退出路径（退出码 1）；入口顶层跑完后 parentPort unref，无常驻句柄的线程自然排空退出
  （exit 码随 `process.exitCode`），server 类入口靠自己的句柄常驻。崩溃隔离只有 JS 异常这一层：
  线程内硬崩（native crash）仍是进程级。`node_repl` 每个执行格子的 Worker（Worker 内再建
  Worker）在此形态下正常工作（真机实证）。

### 2. seccomp 拒绝 io_uring

- 约束：syscall 425 一被调用就 SIGSYS，任一进程首次异步文件 IO 触发；host 由 appspawn 拉起，
  不继承 env，没法用 `UV_USE_IO_URING=0` 注入。
- 做法：构建期给 `libelectron.so` 打 4 字节 ×2 的二进制补丁，禁用 io_uring
  （`ohos-patch-libelectron.ts`，按 `UV_USE_IO_URING` 字符串地址反查 adrp/add 引用对做动态锚定，
  幂等，纯 Node）。

### 3. 沙箱默认禁 RWX，V8 CodeRange 直接 OOM

- 做法：各进程入口在加载业务代码前调 `loadNodeSqlite()` 触发 JIT 解锁。首选绑定 `zcode_sqlite.node` 在模块
  初始化里自带 `prctl(0x6a6974, …)`（选项号 ASCII 就是 "jit"）；兼容层在没有 prctl 的绑定上再加载
  adapter 取解锁副作用。agent 经 host env 继承。
- 另：Chromium 侧靠 `ALLOW_WRITABLE_CODE_MEMORY` 权限阻止 jitless 注入。

### 4. 数据根恒落应用沙箱

- 约束：应用自身产物（会话、凭据、设置库、任务索引、日志、桥目录、快照、临时目录）必须落在应用一定
  能写、且随卸载一起清空的位置；真实用户目录的写权限由系统按「访问全盘文件」授予，不能当落点。
- 做法：数据根恒为应用沙箱 `<sandboxBase>/.zcode`，`<sandboxBase>` = `/data/storage/el2/base/files`；
  `HOME`、`ZCODE_DATA_BASE_DIR`、`ZCODE_HOME`、`XDG_CONFIG_HOME`、`XDG_CACHE_HOME`、`TMPDIR` 都按它取值
  （`services/ohos/ohosDevDataRoot.ts` 的 `resolveOhosDataRootEnvPatch` 是唯一取值口，main 与每个子进程入口共用）。
  开发包的数据根是同沙箱下的 `.zcode-dev`（[impl-08](impl-08-开发包与数据根.md)）。
- 自定义数据目录（`dataBaseDir`）设置在 OHOS 运行期不生效：指向沙箱内还是沙箱外都忽略，数据根
  恒为应用沙箱。命中时用 `console.error` 打出 `[ohos-data-root]` 告警，不静默、不抛异常打断启动。
  判定在适配层 `services/ohos/ohosDevDataRoot.ts` 的 `guardOhosDataBaseDir()`；main 早引导
  （`desktopDataBaseDirBootstrap.ts`）、main 设置回读（`main/index.ts`）与预装工具进程
  （`preinstalled-tools/process.ts`）三个调用点都先过守卫再决定是否 `setDataBaseDir()`。
  设置页在 OHOS 上不展示「数据目录」入口。
- 子进程入口必须自应用沙箱数据根补丁：appspawn 拉起的子进程（host、cron scheduler、extension host、
  预装工具进程）不继承 main 的 env，`utilityProcess.fork` 的 `env` 也传不进去。补丁写在子进程自己的
  模块体最早期——`ensureOhosSandboxDataRootEnv()`（`services/ohos/ohosDevDataRoot.ts`），main 与 host
  走同一个入口。未自应用补丁的进程会用 `HOME` 兜底拼出真实 home，在真实 home 里建出第二个数据根。
  补丁后落点不在 `<sandboxBase>` 下时用 `console.error` 打出告警（不静默、不抛异常打断启动）。
  真实 home 永不作数据根落点。
- 真实 home 是**只读输入源**：位置由 `ZCODE_OHOS_REAL_HOME` 标出。有「访问全盘文件」权限时可读
  `~/.ssh/config`、采集登录 shell 环境（采集的 `HOME` 与 `cwd` 指向真实 home）；没有权限时读不到，
  主流程照常——数据根不变、不合并、不要求重启、不弹阻塞式模态、不抛错。
- **cwd 可以是真实 home，落点必须在沙箱**：`resolveDefaultSpawnCwd()`
  （`services/ohos/ohosSpawnCwd.ts`）在真实 home 可读时把它作为 agent spawn 的默认 cwd
  （登录 shell 的工具链初始化要求 cwd 对 uid 可读）；真实 home 只作 cwd，不作写入目标——
  任何相对路径写入（工作区产物、配置、会话、缓存）都要落在沙箱内的数据根
  （`<sandboxBase>/.zcode`）下，相对路径的解析基准也必须在沙箱内。
- 可读判据只有一条：`accessSync(realHome, R_OK | X_OK)`（`services/ohos/ohosUserShellEnv.ts` 的
  `isOhosRealHomeReadable`）。它只决定「能不能读」，不决定数据根落点。
- HOME 的注入面没有例外：应用自身数据根、终端与 agent Bash 的 `HOME` 恒为应用沙箱；
  用户工具（如 devecocli）要读真实登录态时，由 agent 按内置 skill 的配方自带 `HOME` 取值。
- 落点清单（全部在沙箱内）：`bridge/bin`、`bridge/hdc`、
  `v2/ohos-login-env.json`、`v2/ohos-terminal-shell`、`tmp`、`v2/credentials.json` 与私钥回退文件。
- 真实 home 里的既有文件（用户的 `.zcode`、`.harmony`、`.ssh/config`、rc 等）应用只读不写：
  用户目录里 hdc 客户端的默认状态目录 `~/.harmony` 里的状态文件复制进沙箱，源文件保留在原处。
- 启动顺序约束：`packages/desktop/src/main/index.ts` 的**第一个 import** 必须是 OHOS 早引导
  （`./desktopEarlyOhosEnvBootstrap.js`），早于任何会初始化 logger 或触碰数据根的模块。打包产物按 import
  顺序求值模块体，logger 在模块级建日志目录——它晚于早引导求值就会把目录创建失败抛在主进程启动期。
- 早引导的依赖图不能引入 desktop 的 logger（`packages/desktop/src/main/logger.ts`）：
  `desktopEarlyOhosEnvBootstrap.ts` 的直接依赖 `@zcode/shared`、`@zcode/shared/nodeSqliteCompat`、
  `@zcode/shared/ohos-node-runtime-compat`、`@zcode/services/ohos`、`@zcode/services/ohos-dev-data-root`、
  `@zcode/services/ohos-login-snapshot`、`./desktopRuntimeEnv.js`、`./desktopOhosFullDiskAccess.js` 及其传递依赖都不
  import logger；新增依赖要保持该性质。
- 日志目录不可写不得让应用崩溃：目录创建是惰性的（每次写日志前才确保存在），创建失败只丢这一条文件日志
  并在控制台告警，不抛未捕获异常；日志保留期清理在目录不存在时同样不抛。
- 硬约束：数据库初始化（任务索引库、设置文件）必须在沙箱数据根上完成；数据根恒沙箱，没有任何分支
  会把它切到真实 home。

### 5. 拿不到用户的 zsh 登录环境

- 约束：GUI 应用继承不到登录环境，agent 的非交互 spawn 也不读 rc，工具链不可见。
- 做法：`services/ohos/ohosUserShellEnv.ts` 在 main 和 host 两个入口注入用户 shell 环境。
  唯一来源是「登录 shell 快照 v3」：不静态重放 rc，也不探测或前置任何包管理器前缀。
- 说明：exec shim 只解决脚本执行，不提供 PATH（见第 8 条）。
- 说明：HiShell、HarmonyBrew 只是这个 zsh 环境常见的来源，应用当普通用户配置处理，不识别、
  不特判。

### 6. 登录 shell 快照 v3

- 采集（main）：引导后异步跑 `/usr/bin/zsh -ilc 'env -0'`，和用户终端同一个 shell、同一套 rc；
  用标记对提取防止 rc 的 stdout 污染，12s 超时。`cwd=<realHome>`、`HOME=<realHome>`（rc 里的工具链初始化
  要求 cwd 对进程 uid 可读），给一份最小基线 env（`PATH/LANG/TMPDIR/TERM=dumb`），不继承
  `process.env`；`TMPDIR` 指向沙箱内的 tmp。
- 采集条件：真实 home 可读（有「访问全盘文件」权限）才采集；读不到时跳过采集，上一份快照继续用。
- 落盘：剔除 `_/SHLVL/PWD/OLDPWD/TERM` 和空值，写到沙箱内 `<sandboxBase>/.zcode/v2/ohos-login-env.json`，
  格式 v3 = `{version, capturedAt, shell, cwd, env}`。
- 应用（host）：PATH 用快照整体替换，其余键覆盖；`SHELL_EXPORT_SKIP_KEYS` 保护
  HOME/XDG/TMPDIR 这些应用自己管的键。没有快照就保持引导自身的 PATH。
- 应用（main）：采集落盘成功后，把同一份快照再应用进 main 的 `process.env`，写入路径与引导注入
  同一条（`applyOhosUserShellEnvToProcessEnv`）。引导期快照尚未落盘时 main 只有桥目录 PATH，
  回灌之后 main 的 PATH 才含用户目录、`DEVECO_CLI_CLT_PATH` 才在 env 里；终端 broker 与
  main 域子进程的基线 env 据此带上用户环境。
- 时序：main 在首个 Host spawn 前等快照落盘（`awaitRuntimeEnvReady`，4s 超时）。采集只在 main
  做：host 视图里没有 `/usr/bin/zsh`，而 main 的异步 spawn 不会触发 clone3 SIGSYS。

```
main 引导 ── 采集 v3（cwd=realHome, 最小基线） ──落盘──► <sandbox>/.zcode/v2/ohos-login-env.json
          └─ 落盘成功 ──► 回灌 main 的 process.env（PATH 整体替换 + 用户键覆盖）
host 引导 ── 有快照：PATH 整体替换 + 用户键覆盖；无快照：保持引导 PATH ──► agent Worker / Bash
终端      ── main 域 spawn /usr/bin/zsh -il（env 随 spawn 消息下发：快照 PATH/LD_PRELOAD/TMPDIR）
（快照由 main 每次启动重写；host 启动读到的可能是上一次的，下次启动自愈）
```

### 7. 临时目录与 socket 目录

- TMPDIR：平台 `/tmp` 属主/组 expert(1076)、权限 `2770`；应用 token 在 expert 组里，实际**可写**，
  但它是真实 userdata 目录、跨进程共享且不随应用清理。仍改用沙箱内的 `<sandboxBase>/.zcode/tmp`——
  与应用数据同文件系统，卸载即随沙箱清空；启动时按 `0700` 创建；只对 host（agent）和终端生效，
  main 保持原值；`TMPDIR` 进 `SHELL_EXPORT_SKIP_KEYS`。
- socket：AF_UNIX 路径型 bind 在 `/storage/Users` 被虚拟化层拦（EPERM），所以 socket 不跟 TMPDIR
  走。host 引导另建 `/data/storage/el2/base/files/tmp`，经 `ZCODE_OHOS_SOCKET_DIR` 下发，
  node-repl broker 优先用它。

### 8. shebang 解释器按视图可见：exec shim 改写 shebang

- 约束：`/usr/bin` 的可见性随进程视图而变（真机实测）。
  - **agent Bash 与 broker 终端会话**（appspawn 视图）：`/usr/bin` 是已填充的真实目录，`/usr/bin/env`
    可执行，`/bin/sh` 存在且可执行。
  - **普通 `hdc shell` 视图**（uid 2000）：`/usr/bin` 不可列，`/usr/bin/env` 不可执行，`/bin/sh`
    存在且可执行。
  - **nativespawn 视图**（Renderer / NodeService / Host）：`/usr/bin` 是 0411 空挂载，readdir 报 EACCES。
    包管理器装的 shim 脚本（`#!/usr/bin/env node`）的解释器只在部分视图下存在。
- 做法：host 引导注入 `LD_PRELOAD=<bundle libs>/libzcode_exec_shim.so`（`native/ohos-exec-shim`），
  Bash / MCP / 插件子进程执行脚本时，把缺失解释器的 shebang 改写为 `/bin/env …` 交给 PATH 解析。
- 说明：解释器存在时透明（appspawn 视图的 `/usr/bin/env` 直接命中）。

### 9. 终端：Main 起 broker，broker 持有系统 zsh

- 约束：nativespawn 视图（Renderer / NodeService / Host）没有 `/usr/bin`，也禁止 exec 非系统
  ELF；Host 是 utility 进程，看不到 `/usr/bin`、也不能 forkpty；appspawn 视图（main 进程与
  agent Bash 的 shell 链）有系统 `/usr/bin/zsh`，而终端服务所有者仍是 Host。
- 做法：main 用 `node:worker_threads` 把 `ohos-terminal-broker.mjs` 跑成自己进程里的
  Worker 线程（`stdin`/`stdout`/`stderr` pipe 形态）。broker 线程与 main 共享同一进程和挂载
  视图，因此能看到系统 `/usr/bin/zsh`；它只用 Electron 内置的 Node 运行时，没有运行时候选
  查找。broker 用 `ohos-pty` JSON 行协议在 Worker 的 stdin/stdout 管道上提供服务，main 把行
  转发给专用 MessagePort；Host 经它与 broker 通信（`createOhosPtyRelayClient`）。broker 另开
  一个 loopback TCP exec 通道供 Agent Bash 使用：端口写在应用沙箱
  `zcode-terminal/broker-port.txt`，客户端发一行 JSON
  `{type:"exec",command,cwd,env}`，broker 依次回 `{type:"spawned",pid}`（zsh 起来后的真实 pid）、
  `{type:"data",data}`（stderr 已并入 stdout）与最后的 `{type:"exit",code}`。
- Agent Bash 没有 wrapper 进程：`SHELL` 的值是 broker exec 通道的虚拟 shell 标识
  `ohos-broker-zsh`（main 在 fork Host 前写进 `ZCODE_OHOS_AGENT_SHELL`，并随 Host env 进
  agent 的 `SHELL`）。agent 在自己的 Worker 线程内拦截这个标识的 `spawn`
  （`shared/ohosSpawnCompat.ts`，经 `--require ohos-node-compat.cjs` 预加载装在活的
  `child_process` 模块对象上），把它变成同线程内的 exec 通道客户端：执行适配器拿到的
  「子进程」是进程内对象（stdin 不转发、stdout 收 data 帧、`pid` 在 broker 回 `spawned` 帧
  之前为空），真正的命令是 broker 线程 spawn 的 `zsh -ilc` 子进程，位于 main 进程。
  spawn 的最后一个 argv 是命令；stdio 的三种形态（pipe / `ignore` / 数值 fd，Bash 合并输出
  走数值 fd）都有对应处理，数值 fd 按 `/proc/self/fd` 重新 open 出自有副本，不关闭传入的 fd。
- 停止语义：适配器的停止（15 分钟无输出看门狗、用户停止、适配器关闭，同一条路径）对这个
  进程内对象 `kill()`——销毁 exec 通道的 socket；broker 侧对「命令还在跑就对端消失」的
  socket 回 SIGTERM、2s 后仍活着再 SIGKILL。broker 回过 `spawned` 帧之后，适配器的进程树
  信号（`process.kill(-pid)` 落空回退单 pid、`ps -A -o pid= -o ppid=` 的后代枚举）直接打到
  命令进程；任务结算不等退出（143/137），与真子进程语义一致。
- exec 通道的失败路径：端口文件在时限（约 50 × 50ms）内没出现、connect 失败或 broker 在
  exit 帧之前断开时，拦截侧把原因写进 stderr 并以 127（或 1）退出；不产生未处理的
  `error` 事件，也不悬挂。
- 依赖：ZCodeX 自身组件只使用 Electron 内置的 Node 运行时，broker 是 main 进程内的
  Worker 线程，Agent Bash 的执行链是进程内对象加 broker 的 `zsh -ilc`，不查找外部 Node、
  没有运行时候选兜底；broker 起不来时走既有的 unavailable 路径（终端请求收到
  `ohos-pty/spawn-failed`），**不回退 Main 托管 zsh**。
- 失败路径：Worker 的 `error` 与早退 `exit` 都只转成日志与状态，**不冒泡成主进程未捕获异常**
  （未捕获异常会让 Electron 弹错误框，工作区服务随之退出）。broker 不可用时终端请求收到
  `ohos-pty/spawn-failed`，消息形如 `OHOS terminal broker runtime unavailable (…)`；Host 仍是
  终端服务所有者，不因 broker 起不来而退出。
- 代码：`desktopOhosTerminalBroker.ts`（起 broker / 附着 MessagePort / 设 Agent Bash 的
  `SHELL`）+ `ohosTerminalPty.ts`（Host 侧协议与客户端）+
  `shared/ohosSpawnCompat.ts`（Agent 侧 spawn 拦截与 exec 通道客户端）。模拟器上
  `shouldAttachOhosTerminalBroker()` 为 false（`isOhosEmulatorRuntime`），即模拟器没有终端 broker。
- 说明：Main 在引导阶段写好 broker 脚本（数据根 `terminal/ohos-terminal-broker.mjs`），每次启动按当前环境重建、内容一致不重写，幂等；同一份脚本的源镜像在 `packages/desktop/scripts/ohos-terminal-broker.ts`，两处保持一致。
- 应用内终端的 PATH 钉扎：broker 在 `-il`/`-ilc` 两处 spawn 的 env 里设 `ZDOTDIR=<垫片>` 与
  `ZCODE_OHOS_REAL_ZDOTDIR`；垫片（应用沙箱 `zcode-terminal/zdotdir/`，main 按当前桥目录重建）
  逐个启动文件接力：用户的 `.zshenv`/`.zprofile`/`.zshrc`/`.zlogin` 照常执行（期间看到真实
  `ZDOTDIR`），最后 `.zlogin` 把 `<sandboxBase>/.zcode/bridge/bin` 去重后前置到 `PATH` 最前，再还原
  `ZDOTDIR`。用户 rc 重算的 `PATH` 顺序不影响终端里的 `hdc`；垫片内容与开关见
  [impl-07](impl-07-设备通道与调试.md)。

### 10. 没有 PTY（`/dev/ptmx` 被 SELinux 拒）

- 说明：缺的是 PTY 设备，不是 shell。shell 仍是系统 `/usr/bin/zsh -il`，日常命令、登录环境、
  cwd、别名和 shell 历史都正常。fork+exec 本身也没问题。
- 被 PTY 带走的是四件事：
  1. 行规程：内核 echo、DEL、`\r`→`\n`，由应用层 `echoTransform` / `#normalizeOutput` 补；
  2. 信号与作业控制：Ctrl-C/Ctrl-Z 不会转成 SIGINT/SIGTSTP，`fg`/`bg` 没意义；
  3. `termios` 与窗口尺寸：`isatty()` 为 false、`cols/rows=0`、`resize()` 是空实现；
  4. 依赖前三者的全屏 TUI：vim / top / less 退化成 dumb，或直接报 not a terminal。
- 说明：OHOS 不走 node-pty，也不分发它的 OHOS prebuild。

### 11. 终端秒退会把 Host 拖死

- 现象：管道 shell 秒退 → 终端注册表立刻删 → renderer 晚到的 `terminal.onDynamicData` 订阅在
  Host 的 RPC listen 处理器里同步抛 `Terminal not found` → Host `uncaughtException` →
  dispose + `exit(1)` → 窗口 workspace RPC 无人应答，main 也不会重生。
- 三层防护：`terminalService` 退出后保留短期墓碑（晚到订阅补发退出码，write/resize 幂等丢弃）；
  `OhosRelayPty` 闩住早于订阅的退出事件；`packages/rpc` 的 `channelServer.onEventListen` 加异常
  边界（单个事件 getter 同步抛只杀该订阅）。
- 恢复入口：Host 意外退出时 `PlatformChannels.LocalHostExited` 通知窗口，renderer 弹「重新加载
  窗口」；reload 后 dom-ready 走全新 spawn，上一宿主已从 windowHostProcessMap 摘除。

### 12. 裸 `ssh`/`scp` 不可用，改走 wrapper

- 原因一：`/storage/Users` 属主被虚拟化层固定成 20001006，ssh 读默认路径的 config 时强制
  「属主 == 进程 uid」→ `Bad owner or permissions`；rc 里的 `ssh -F` alias 不在 env 里，
  spawn 出来的子进程继承不到。
- 原因二：host rootfs 视图里没有 `/usr/bin/ssh`。
- 做法：引导时在沙箱内的 `<sandboxBase>/.zcode/bridge/bin/` 生成 `ssh`、`scp` wrapper（幂等；
  真实 home 的 `~/.ssh/config` 可读时才生成——读不到可能是没有全盘权限，也可能用户没有 ssh 配置，
  两种情况都不生成，避免掩盖「未配置」；和用户自己的 bin 隔离）。候选链 = `/usr/bin` → `/bin` →
  运行时 PATH（登录快照，排除 wrapper 自身目录），统一追加 `-F <realHome>/.ssh/config`；
  wrapper 目录前置进 PATH，遮蔽系统 ssh。
- 边界：wrapper 与它指向的 config 分处两地——wrapper 写沙箱，config 读真实 home（只读输入源）。
  zcode 自身的远程连接走 ssh2 + `ssh -G -F`（`sshConfigAlias.ts`），不受这个坑影响。

### 13. 平台身份与「不能同步 spawn」

- 平台身份：OHOS 的 UA 仍报 Linux，所以渲染进程的判定由 preload 同步暴露
  `window.zcode.isOhosRuntime`，再经 `IPlatformService.isOhos` 进 UI——电脑控制用 `local-ohos`
  文案分支；远程连接保留 Docker 入口，选中后提示「HarmonyOS 设备不支持 Docker 连接，请改用 SSH」
  并禁用（不发起探测）。
- Docker 探测：`desktopRuntimeEnv` 的两个 docker 探测经 `isMainProcessExternalCommandAllowed`
  在动态导入前短路；`ssh -G` 探测（`listSSHConfigAliasesFromLocalConfig`）在 OHOS 直接跳过
  spawn，改用配置文件解析结果。
- 硬约束：OHOS 的 main 进程禁止同步 `child_process`（`spawnSync`、
  `process.binding("spawn_sync")`、executor 同步路径）；异步 `spawn` 只允许已登记的登录 shell
  采集路径，终端的 zsh 由 main 进程内的 broker Worker 线程异步 spawn（broker 脚本内嵌在
  `desktopOhosTerminalBroker.ts`，guard 登记条目覆盖该文件）。新增调用点先判断平台，再登记到
  `packages/desktop/test/desktopMainChildProcessGuard.test.ts`。

### 14. 没有 `node:sqlite`，用自有 NAPI 绑定

- 约束：Node 20.18 没有 `node:sqlite`；发行包自带的绑定有三个缺陷（写语句 `run()` 空转、裸命名
  参数绑 NULL；API 26 起数组整参绑定失效）。
- 做法：自研 NAPI 绑定 `zcode_sqlite.node`（C 源在 `packages/desktop/native/ohos-zcode-sqlite/`，
  交叉编译，语义对齐 node:sqlite）优先，发行包绑定包装兜底；统一入口
  `shared/nodeSqliteCompat.ts`，回归测试 `packages/shared/test/nodeSqliteCompat.test.ts`。
- 约束一：候选路径要覆盖两种安装布局——模块物化布局走 `bundle/zcode/…`（resfile
  副本 + 模块 libs）；HarmonyOS 7 PC 上模块 libs 不物化，HAP 根 `libs/arm64-v8a` 会被
  系统抽取归一化成 `bundle/libs/arm64`。adapter 与 zcode 的候选必须覆盖同一套布局，否则首选
  后端静默落空、装机即崩。
- 约束二：打包必须双份复制（resfile app 根 + HAP libs）。utility/host 进程的 `.node` require
  有 loader 重定向到 bundle libs，少了 libs 副本 host 就加载失败；产物缺失时 `build-ohos.ts`
  会先自动编译（build.sh 自带 CLT clang 探测），失败即硬失败——静默 WARN 降级会产出装机必崩的包。
- 约束三：候选的 `existsSync` 落空要计入最终报错（probed-missing），否则看不到首选后端被跳过。
- 约束四：上游业务文件直接写 ESM 静态 import（`packages/shared/src/sqlite-migrations/` 的 backup /
  restore / table-snapshot 与 `packages/services/src/onboarding/localUsageEvidence.ts`），运行期钩子拦不住。
  源码层不改这些文件；鸿蒙打包链 `build-ohos.ts` 在 `stageApp()` 之后对暂存树的 `out/main`、`out/host`、
  `out/scheduler`、`out/extension-host` 依次执行 `patchOhosNodeSqliteStaticImports`：定位 `loadNodeSqlite`
  所在 chunk，同目录生成 `ohos-node-sqlite-shim.mjs`，把静态 import 与 `createRequire` 取值点都改写到
  shim。tsup 直接产出的 `out/` 保留这些静态 import，不是可装机形态——核对产物里的 `node:sqlite`
  要看打包链暂存树或 HAP。`out/main` 改写失败会中止打包；其余三个图的失败只记一行日志后继续。

### 15. BLOB 列读取

迁移备份逐行哈希，`sort_key` 是 BLOB。绑定层用 `napi_create_arraybuffer` 加 memcpy 返回 Buffer；
不使用 `napi_create_external_arraybuffer`（运行时对无 finalizer 的外部 buffer 会 SIGSEGV，
且内存永久泄漏）。

### 16. HAP 打包会过滤点开头的文件

- 约束：resfile 里 `.zcode-plugin/`、`.mcp.json` 这类点条目会被打包链过滤，官方插件内容因此缺失
  （插件协议以 `.zcode-plugin/plugin.json` 作为存在性证据）。另外 CLI 进程内 Worker 的
  argv/`__dirname`/cwd 启发式定位不可靠，需要宿主显式注入。
- 做法一：build-ohos 在 stage 阶段把点条目平铺成非点副本（`zcode-flat/plugin.json`、
  `zcode-flat/mcp.json`，打包日志里有 `glm dot entries flattened` 计数），CLI
  （`bundled-plugins.ts` 的 `flatFileCanonicalPath`）反向还原成标准路径。
- 做法二：main 解析资源根 → `HostInitMessage.bundledResourceDir`（fork env 在 OHOS 传不进 host）
  → host 落 `process.env.ZCODE_BUNDLED_RESOURCE_DIR` → agent spawn env 透传到 Worker → CLI 的
  `candidateBaseDirs()` 把这个目录置顶。seed 源缺失时每进程打一次 warn，带候选目录的实际值。
- 验证：应用内终端 `echo $ZCODE_BUNDLED_RESOURCE_DIR` 应输出 glm 路径。

### 17. 几个零散的 Node 20 / API 差异

- `fs/promises.glob`：Node 20 在 ESM 链接期就会因为命名导入不存在而崩。`sshConfigAlias.ts`
  运行时检测 `iterateGlobMatches()`，`fsPromises.glob` 缺失时回退字面量匹配。
- `http.setGlobalProxyFromEnv`：OHOS Electron 内嵌 Node 20.18 没有这个 API（Node 24.14+ / 25.4+
  才有），静态具名导入同样在 ESM 链接期崩。扩展宿主入口 `extension-host/runtime.ts` 用命名空间
  导入加运行时能力检测，缺失时记一条 warn，扩展请求直连——环境代理对扩展宿主不生效。扩展宿主
  子进程的 env 走 `main/extensionHostSupervisor.ts` 的白名单（不含 `ZCODE_OHOS_RUNTIME`），
  平台身份由 `process.platform` 兜底（`packages/shared/src/runtimeEnv.ts` 的 `isOhosRuntime`）。
- 出站平台标识：服务端不认 `openharmony` 这个 key，平台分支统一收口到 `isOhosRuntime()`，
  对外用 `mapOutboundPlatformKey()` 按 linux 上报。
- 进程名：`process.title` 赋值会 SIGSEGV，`app.isPackaged` 恒 false，前者收口到
  `assignProcessTitle()`，后者用显式守卫处理。

### 18. 打开目录、打开方式

- `shell.openPath(目录)` 在 OHOS 静默失效：openPath 映射成 viewData Want，目录没有处理器只会弹
  应用选择器；而 `LaunchHelper` 对 startAbility 失败只记 hilog，同步恒报成功。
- 目录改走 `shell.showItemInFolder`：`openPathInFileManager`（`desktopMainIpcHelpers.ts`）的
  OHOS 分支映射成 `filemanager://openDirectory` appLink（`FileManagerAdapter.openItemInFolder`），
  注册方是系统文件管理器 `com.huawei.hmos.filemanager`，能直接定位；`openPathInDefaultApp` 对目录也转
  `showItemInFolder`。`shell.openPath(文件)` 的 viewData 语义对文件仍然可用。
- 「打开方式」下拉在 OHOS 是空的：mac Finder / win Explorer 是以伪编辑器身份进列表的，OHOS 的
  编辑器 defs 为空（系统文件管理器是系统 ability，没有可 stat 的应用包路径；目录路径也没扩展名，
  拿不到 UTD 图标）。做法：`getEditorDefsForCurrentPlatform()` 的 OHOS 分支返回 `filemanager`
  伪编辑器 def（`openInEditor` 的入口校验要求 id 在列表内）；`getInstalledEditors()` 跳过路径
  探测和 `getFileIcon`，输出内联常量图标、名称按系统语言（zh「文件管理器」/ en「Files」）；
  `openInEditor()` 的 `filemanager` 分支复用 `shell.showItemInFolder`；UI 侧
  `openWithEditors.ts` 的 pin 列表加入 `filemanager`（置顶 + 工作区头部快捷按钮）。
- 尚未做：第三方编辑器（VS Code 等）的检测。

### 19. 通知与退出清理

- 通知：Electron Notification 落成 OHOS 系统通知，生命周期比应用长。适配层
  `NotificationAdapter` 用 `notificationManager.publish` 发布，`tapDismissed:false`（点击不消除），
  点击走 WantAgent 拉起应用；通知归 DistributedNotificationService 所有，进程退出不会自动撤销。
  main 侧 `desktopNotifications.ts` 在超上限逐出较早通知时同步 `close()`，但真正生效的清理在 ArkTS。
- 退出：Electron 的 quit 生命周期在 OHOS 不执行——关窗后进程由系统直接终结，
  `before-quit`/`will-quit`/`exit` 都不跑。依赖它的清理挪到 ArkTS `EntryAbility.onDestroy`
  （系统保证调用）；现行例子是退出时 `notificationManager.cancelAll()`。

### 20. 预装工具链在鸿蒙没有可用目标

- 事实：`packages/desktop/src/preinstalled-tools/catalog.json` 只登记了 darwin/arm64（五个工具），
  `loadPreinstalledToolsCatalog` 按 `process.platform/arch` 解析后是空的，安装与回收流程走不到，
  main 的预装工具进程也不会去碰 `child_process`。
- UI：帮助菜单的「预装工具」入口按 `platform.isOhos` 置灰（见 [summary-01](../summary/summary-01-上游能力与鸿蒙新增.md) 的 B 档）。
  当前决策不适配、不排期，保持置灰。
- 后续风险：上游补齐 linux 目标后，如果清单里出现 `linux/arm64`，必须先给 main 域的调用点加
  `isOhosRuntime()` 短路，再按 [impl-11](impl-11-平台适配治理与不变量.md) 的检查清单登记。
- 决策记录：见 [defer-02 预装工具与文档环境](../defer/defer-02-预装工具与文档环境.md)。当前不要新增 OHOS
  catalog 目标、预装资源、签名或文档转换代码；未来重启前先重新核对上游合同。

### 21. 语音与凭据

- 语音的麦克风权限：入口和桌面保持一致（`platform.supportsVoiceInput`、
  `supportsMicrophoneCapture` 都为 true），识别走 zcode-server 的 ASR realtime。麦克风授权由
  ArkWeb 在 `getUserMedia` 时经适配层 `PermissionManagerAdapter`（`'microphone' →
ohos.permission.MICROPHONE`）触发，应用侧只需在 `module.json5` 声明这个 user_grant 权限。
  失败路径见 [impl-09](impl-09-投送与语音输入.md)。
- 凭据主密钥：上游用的 `@napi-rs/keyring` 没有 OHOS 产物。Main 是唯一访问者，主密钥存系统资产库
  Asset Store；随包 NAPI 绑定 `ohos_asset_keyring.node` 与 sqlite 同布局、双份复制。资产库不可用时
  回退同目录 0600 私钥文件并打 warn，登录不会因此保存失败。密钥别名按凭据文件路径摘要隔离数据根。
  细节见 [impl-04](impl-04-权限文件与凭据.md)。

### 22. 内置浏览器控制（Browser Use）

- 架构：renderer `<webview>` guest → main `browserGuestManager`（`webContents.debugger` 走 CDP）
  → agent 侧 `node_repl` 的浏览器代理 broker。端口已注册 `BrowserAbility` 与
  `BrowserEmbeddedAbility`（embeddedUI），`<webview>` 可挂载。
- 约束一（socket 目录）：`node_repl` 的浏览器代理监听 `znrb-*.sock`，必须与 `znr`（bootstrap
  broker）、`znrc`（CUA broker）同规则落 `ZCODE_OHOS_SOCKET_DIR`（el2 tmp）。真实 home 上
  AF_UNIX 路径型 bind 被系统拦截（impl-04），固定用 `tmpdir()` 会 bind 失败但内核仍拿到该
  socketPath，浏览器控制只报“连接套接字不存在”（真机实证）。
- 约束二（截图）：CDP `Page.captureScreenshot` 在端口上触发原生 SIGTRAP——Chromium 144 的
  `RenderWidgetHostImpl::GetSnapshotFromBrowser` 两个 `fromSurface` 分支都会崩，page 与 webview
  guest 一致（真机 3/3）。OHOS 截图一律走 main 直读 guest surface（`webContents.capturePage`）：
  viewport 直接读；clip 用 `capturePage(rect)`；fullPage 用**滚动分段 + 行拼接**——按当前
  viewport 高度逐段 `window.scrollTo`，每段 capturePage 一次，在 main 里按 BGRA 行拷进整页
  buffer，再 `nativeImage.createFromBitmap` 出 PNG，最后归一成 CSS 尺寸。
  不沿用 `Emulation.setDeviceMetricsOverride` 或撑高宿主 `<webview>` 的方案：截图 surface
  协调器会在 prepare 后把 surface/metrics 固定回 viewport，手动 resize/metrics 会被覆盖，
  真机表现为“视口内容被拉伸成整页”（底部空白/丢标记）。滚动方案只依赖已稳定的 viewport
  surface，且能触发懒加载；代价是固定头/动画元素会在每段重复。整页按
  `width*height*dpr²` 设设备像素上限，超限明确报错，不截半页。端口升级后需复验 CDP 截图。
- 约束三（插件缓存）：`node-repl-host` 是官方 seed 单元，缓存目录按 `version` 区分且只在
  目标目录不可用时回退上一版本；是否重新 seed 由 `dist/build-identity.json` 的
  `cuaHelperBuildId` + `server.js` SHA-256 决定，内容变化即重建缓存，不依赖版本号变化。
  发布版本号仍按发布规则更新。
- 约束四（托盘归属）：状态栏图标只能有一个 owner。ArkTS 的 `addToStatusBar`（web_engine
  的 StatusBarManager）与 Electron `Tray` 同时注册时，后注册的条目会覆盖端口 tray item：图标还在，但 `Tray` 的
  `click`/context menu 永远收不到（真机实证）。OHOS 只由 main 创建 Tray，不注册 ArkTS 状态栏条目（扩展声明
  `StatusBarEntryAbility` 仍在 HAP，但没有调用点），统一由 main 的 `createDesktopTray` 管理；关闭驻留的 `canHideToTray` 必须放行 `ohos` 且 `desktopTrayReady`。
- 约束五（退出菜单）：鸿蒙状态栏会在 app 菜单末尾自动追加一个“退出”（平台项，真机验证会
  走同一 `app-quit`/`disposeHostProcess` 流程）。托盘模板在 ohos 下不提供自己的 quit，
  否则菜单出现两个“退出”；win/linux 仍由托盘模板提供。
- 验证：用 GLM-5.3-Flash 完成打开页面、读正文、输入、点击、截图（1280×720）；
  详见 [summary-01](../summary/summary-01-上游能力与鸿蒙新增.md) 的 C2 清单。

### 23. 搜索工具（rg / bfs / ugrep）的解析

- 做法：`findRuntimeToolBinary()`（`services/runtime-tools/runtimeToolResolver.ts`）按
  **显式 `ZCODE_RG_BINARY` / `ZCODE_BFS_BINARY` / `ZCODE_UGREP_BINARY` → PATH → 随包产物**
  三级解析；PATH 取登录 shell 快照的 PATH（无快照时取进程 PATH）。
- **最终 PATH 的优先级不变量**：`buildRuntimeProcessEnvPatch()`（`services/runtime-tools/runtimeCommandEnv.ts`）
  组装 Agent runtime 的最终 PATH 时按「应用自有目录 → 工具目录 → 其余目录」三段排序。
  应用自有目录 = 应用数据根下的随包桥目录（`<数据根>/bridge/bin`，承载 `hdc` /
  `hdc-direct` / `devecocli` 启动器）与预装工具 binDir（`<数据根>/preinstalled-tools/<发布身份>/bin`）；
  两者恒排在前一段，**必须优先于任何用户目录**。工具目录注入只把用户目录往后压，不得让用户目录
  越过应用自有目录——用户自装的同名命令（如用户自己的 `devecocli`）不遮蔽随包启动器，
  设备通道对 Agent 始终可用。
- 应用自有目录**恒在最终 PATH 的最前**，两个成员都可能为空：预装工具 binDir 在鸿蒙没有可用目标时
  只剩目录本身、没有入口文件（清单只登记 darwin/win32 资源，见 §20），空目录不遮蔽任何命令。
  段内顺序是预装工具 binDir 在前、随包桥目录在后（预装工具 binDir 由 agent spawn 侧前置，桥目录
  由 host 引导前置）；桥目录是 `hdc` / `hdc-direct` / `devecocli` 启动器的唯一来源。
- 工具解析用的 PATH 与最终 PATH 同源：解析发生在「应用自有目录 + 其余目录」上，解析出的工具
  目录按解析结果排在其余目录之前，所以 `ZCODE_*_BINARY` 指向的二进制与 Agent Bash 里
  `command -v rg` / `bfs` / `ugrep` 实际执行的是同一个。
- 约束：随包产物在装机态位于 resfile 内、没有执行位，`X_OK` 判定不通过就被跳过；PATH 里没有
  可执行副本时按未安装处理——`find` / `grep` 回落系统命令（见「已知限制」）。

## 已知限制

- **resfile/bundle 内工具没有执行位**：`rg` / `bfs` / `ugrep` 等随包工具在 HAP 内无法直接 `execve`；agent Bash 里调用会报 permission denied，临时用 `/bin/grep`、`/usr/bin/find` 或 harmonybrew 工具替代。根治（staging 补执行位 / 打包器统一加执行位）见 [plan-01](../plan/plan-01-待实施与路线图.md) §5。
