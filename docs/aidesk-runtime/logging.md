# Desktop 与 Runtime 结构化日志及调用追踪

排查桌面端 AI 问题时，先看本机 `logs/desktop.log` 和 `logs/runtime.log`。远程会话还要查看目标 Host 的同一目录。用两端相同的 `connection_id` 对齐握手，再在执行端按 `request_id`、`session_id` 或 `turn_id` 查找具体操作。时间戳使用系统本地时间和 UTC 偏移量，例如 `2026-12-28T09:23:46.553+08:00`。旧版的 `01:23:46.553Z` 表示同一时刻，跨时区排序应先解析时间，耗时由各进程的单调时钟测量。

## 一、日志配置

Host 启动时，[`logging.rs`](../../aidesk-runtime/src/logging.rs) 安装一次全局订阅器。Runtime、Agent、Device 和 Storage 直接使用 `tracing`。嵌入库的程序自行决定如何消费事件。Server 沿用现有订阅器，Relay 和 remote-control 保留各自的日志实现。

| 配置 | 默认行为 |
| --- | --- |
| 目录 | `<数据目录>/logs/`。优先使用 `--data-dir`，其次为 `AIDESK_DATA_DIR`，默认在 `~/.aidesk/aidesk/logs/` |
| 格式 | `desktop.log` 和 `runtime.log` 是直接写入的普通文件，内容为 JSON Lines，每行一个 JSON 事件 |
| 过滤 | `RUST_LOG` 默认 `info`。可设置 `info,aidesk_runtime=debug,aidesk_storage=debug` |
| 控制台 | 设 `AIDESK_LOG_STDERR=1` 同步输出可读日志。文件初始化失败时回退到 stderr。CLI 的 stdout 保留给命令结果 |
| 轮转 | 同日重启追加写入。跨本地日期或下一条记录将超过 25 MiB 时归档。重启时根据文件最后修改时间判断日期 |
| 清理 | 启动和轮转时按最后修改时间保留最近 7 个本地日期。每个来源最多 8 个文件，含当前日志和 7 份归档，合计每个来源最多 200 MiB |
| 写入 | `tracing-appender` 工作线程异步写入，队列最多 4096 条。积压时允许丢弃事件，正常退出时通过 `WorkerGuard` 排空队列 |

各进程在启动时读取日志配置。`npm run dev` 和 `npm run dev:isolated` 自动为本次 Host 开启 stderr，终端和文件可同时查看 Runtime 日志。SDK 会复用正在运行的 Host，单独重启桌面窗口不会改变日志级别。后台 Host 的标准流可能被丢弃，排查时优先读取文件。强制终止、磁盘故障或队列溢出都可能导致日志缺失。业务数据仍由项目数据库和会话记录负责保存。

在仓库根目录运行以下命令，可用隔离 Host 调试，避免占用现有设备身份。

```sh
RUST_LOG=info,aidesk_runtime=debug,aidesk_agent=debug npm run dev:isolated
```

隔离模式退出时会清理临时目录。如需保留日志，退出前从启动输出中标明的目录复制 `runtime/logs/`。不要复制凭据、设备密钥、IPC 描述文件或项目正文。

### 远程桌面 Viewer 连接日志

从本机设备密钥所在目录进入 `logs/viewer/`。启用日志时，每次启动查看器单独创建一个英文纯文本日志文件，重连沿用原文件，分离窗口另建文件。例如 `home-win_0703525813_d75a980182_20270101_081720_476.log`，依次为远端设备名、十位设备码、端点 ID 前十位和本地时间（精确到毫秒）。文件名只保留 ASCII 字母、数字、下划线和短横线。缺少可用名称或设备码时对应位置为 `unknown`。文件头含原设备名、完整端点 ID、设备码、时区和启动方式，分享前请检查这些信息。

在远程桌面的「更多 → 日志」中，选择「打开」查看当前窗口的日志，或选择「复制路径」将日志文件的完整路径复制到本机剪贴板。同一设备并行连接时，菜单使用该窗口创建文件时保存的路径。关闭日志或文件创建失败时，入口会禁用或隐藏。Desktop 的「设置 → 远程桌面」还可以打开整个日志目录、修改级别或恢复默认值。修改仅对新建会话生效。

- 默认使用 `DEBUG`。命令行选项 `--viewer-log` 优先于环境变量 `RC_VIEWER_LOG`。例如 `aidesk-runtime view <设备码> --viewer-log trace`。
- Desktop 将级别保存在数据目录的 `desktop-viewer.json`，启动查看器时作为命令行选项传入。没有有效配置时，Desktop 启动时读取环境变量，未设置时使用 `debug`。
- `off` 不创建会话日志。`error`、`warn`、`info` 逐级增加错误、警告、连接阶段和用户操作。`debug` 增加连接计划、候选地址的处理结果、重试和任务流程、各阶段耗时、参数发送结果、主机反馈和每 30 秒一次的统计。`trace` 将统计间隔缩短至 5 秒。

事件首行包含本地时间、级别、模块、英文消息和源码位置。同一事件的所有参数都在下一行，用空格分隔，不按字段数或行宽换行。地址列表按候选顺序放在方括号内，空列表显示为 `[]`。调试日志可能包含设备标识、IP、端口和中转主机名，分享前应脱敏。查看器不会把画面内容、按键、剪贴板、密钥或会话证明写入这些事件。托管进程在会话日志创建前启动失败时，请检查 SDK 捕获的 stderr 和退出状态。

每个会话独立异步写入，正常退出时排空队列。目录不可写时提示到 stderr，连接照常继续。会话文件暂不自动清理，不参与上述 JSON 日志轮转。

## 二、Desktop 与 Host 事件对照

Electron 主进程写 `desktop.log`，Host 写 `runtime.log`。两个来源独立轮转，不依赖软链接或 stderr。当前文件归档为 `.log.1`，原来的 `.log.1` 顺延为 `.log.2`，依次类推。数字越大，归档越旧。轮转时淘汰原来的 `.log.7`。正常退出会排空写入队列，异常退出、队列满或磁盘故障可能丢失事件。

启动配置以嵌套对象存入 `fields`。例如 `fields.network.relay_urls.value` 是数组，`fields.network.relay_urls.from` 给出来源。普通业务事件保持原有字段结构。旧日志保留原格式，查最新一次启动的 Relay 可运行以下命令。

```sh
jq -c 'select(.fields.message == "config.loaded") | .fields.network.relay_urls' ~/.aidesk/aidesk/logs/runtime.log | tail -1
```

按 `desktop.started` 或 `host.starting` 的时间和 `fields.pid` 区分同一文件中的多次启动。旧版带日期和时间戳的 `.jsonl` 文件不重命名、不合并，按原创建日期保留 7 天，过渡期间单独计算。历史日志不会因升级而改写。

实时跟踪当前文件可用 `tail -F`，轮转后会自动跟随同名新文件。

```sh
logs="${AIDESK_DATA_DIR:-$HOME/.aidesk/aidesk}/logs"
tail -F "$logs/desktop.log" "$logs/runtime.log"
```

从 Desktop 的 `fields.message` 查用户操作。按 `remote` 和 `machine_id` 确认实际目标，以 `project_id`、`session_id`、`terminal_id` 和 `turn_id` 串联操作。标识摘要规则见下文。`request_id` 标识单次操作，AI 协议请求和握手使用原有 ID 的摘要。`duration_ms` 是该步骤耗时，发送确认与推理结束分开计时。`error_code` 只记录分类。Desktop 默认 INFO，设置 `RUST_LOG=info,aidesk_desktop=debug` 可查看目录刷新等细节。WARN 表示操作失败、超时或状态异常，ERROR 表示内部或持久化错误。高频协议细节留在 DEBUG/TRACE。

| 来源 | 事件 | 含义 |
| --- | --- | --- |
| Host | `config.loaded` | 启动时记录一次[生效配置和来源](README.md#启动配置与诊断)。通过 `config show` 查询运行中的 Host，通过 `config preview` 预览下次启动。两个命令返回真实的 `host.data_dir.value`，日志使用 `host.data_dir_id.value` 摘要，复杂过滤器以 `custom` 表示 |
| Desktop | `desktop.config_loaded` | Electron 主进程启动时记录一次。检查 `host.managed.value`、`host.auto_start.value`、程序来源和数据目录摘要。主进程热重载会再次记录 |
| Host | `relay.configured` | 每个候选地址一条。`source` 为 `cli`、`env`、`local` 或 `builtin`，`public_fallback` 表示是否允许公共回退。记录协议、主机、端口和格式有效的完整公开证书指纹 `rc-cert`。其余查询参数省略 |
| Host | `relay.home_changed` | `relays` 为节点实际公布的 Home Relay，空值表示当前没有。选中地址不保证转发授权 |
| Host | `relay.guest_sync` | 首次同步访客列表及成功状态变化。`success=false` 时检查 `reason`，包括 `not_owner`（需中转码加入）、`clock`（校时）、`refused`、`request_failed` |
| Host | `relay.public_fallback` | `enabled` 表示是否启用公共候选，实际路径以连接日志为准 |
| Desktop | `desktop.started`、`desktop.stopped` | 主进程启动、正常退出 |
| Desktop | `runtime.starting`、`runtime.attached`、`runtime.start_failed`、`runtime.disconnected` | 开发脚本或 SDK 尝试启动、SDK 连接成功、连接或启动失败、失去连接 |
| 开发脚本 | `runtime.stopping`、`runtime.stopped`、`runtime.crashed` | 写入 `desktop.log` 并输出到终端。分别表示请求停止、正常退出、异常退出。用 `host_pid` 匹配 `host.starting` 的 `pid`，终态含退出码或信号。热重载只更新 Electron 的 PID |
| Desktop 和 Host | `auth.login_started`、`auth.login_succeeded`、`auth.login_failed` | 显式登录开始、成功、失败。用同一文件内的 `request_id` 关联开始和结果。`device_bound=false` 表示登录成功但设备绑定失败。失败记录错误分类，不记录用户名、密码或令牌 |
| Desktop 和 Host | `auth.registered`、`auth.restored`、`auth.logged_out` | 注册成功、恢复已有登录态、退出成功。未找到已登录会话时不产生恢复成功事件。登录前的客户端校验失败只在 Desktop 记录 |
| Desktop | `device.list_loaded`、`device.list_failed`、`device.status_changed` | 获取设备目录、刷新失败、在线状态变化 |
| Desktop | `remote.connecting`、`remote.connected`、`remote.disconnected`、`remote.connect_failed` | 远程 AI 通道握手、建立、关闭和失败 |
| Desktop | `viewer.started`、`viewer.connected`、`viewer.paused`、`viewer.closed`、`viewer.failed` | 远程桌面进程启动、连接、暂停、关闭、失败 |
| Desktop | `project.opened`、`project.renamed`、`project.removed`、`project.list_loaded`、`project.operation_failed` | 打开、重命名、移除项目、刷新列表（DEBUG）或失败 |
| Desktop | `directory.list_loaded`、`directory.created`、`file.created`、`file.opened`、`file.operation_failed` | 目录刷新（DEBUG）、新建目录或文件、读取文件、操作失败 |
| Desktop | `terminal.opening`、`terminal.opened`、`terminal.exited`、`terminal.closed`、`terminal.failed` | 请求创建、PTY 就绪、进程退出、主动关闭、启动失败 |
| Desktop | `exec.started`、`exec.completed`、`exec.failed` | SDK 远程命令开始、成功、超时或失败，含远程文件操作使用的命令，不采集交互式终端输入 |
| Desktop | `chat.opened`、`chat.route_resolved` | 打开对话页、解析目标设备。空白页在首次发送时才创建持久化会话 |
| Desktop | `session.list_loaded`、`session.created`、`session.renamed`、`session.removed`、`session.configured` | 列表加载、创建、改名、删除、配置成功。Host 的 `session.created` 表示执行端已创建 |
| Desktop | `history.loaded` | 订阅快照、重置或分页成功，记录来源和轮次数。恢复订阅不等同于重新加载历史 |
| Desktop | `message.sending`、`message.accepted`、`message.received`、`message.finished` | 发起发送、服务端确认、首次收到助手文本、观察到轮次终态。仅跟踪当前窗口发出的轮次，历史回放不计作新回复。订阅中断时以执行端日志为准 |
| Desktop | `turn.cancel_requested`、`ai.operation_failed` | 取消请求获确认、AI 操作失败。实际取消结果由执行端记录 |
| Desktop | `ai.rpc` | DEBUG 事件。使用协议请求和握手 ID 的摘要，可与执行端匹配。Desktop 业务操作单独生成请求 ID |
| 执行端 Host | `turn.started`、`turn.first_response`、`turn.finished`、`turn.cancelled`、`turn.failed` | 推理开始、首个文本、结束、取消和失败。远程项目在目标机器查看执行细节 |

排查时先查本机两个文件，确认发送与回复是否属于同一轮。远程 AI 流由本机 Host 透明转发，客户端仍记录操作结果。打开已有会话通常先收到订阅快照，只有翻页或查询指定轮次才单独请求历史。

```sh
logs="${AIDESK_DATA_DIR:-$HOME/.aidesk/aidesk}/logs"
jq -c --arg id '<轮次 UUID>' 'select(.fields.turn_id == $id or any(.spans[]?; .turn_id == $id))' "$logs"/desktop.log* "$logs"/runtime.log*
```

## 三、定位故障

JSON 顶层的 `level`、`timestamp` 和 `target` 表示级别、时间和模块。`fields.message` 是事件名，`fields.error_code` 是可用时记录的错误码。`span` 表示当前操作，`spans` 从外到内保留调用上下文。无跨进程采集服务，排查远端问题需要分别读取两端文件。

| 现象 | 先查哪些事件 | 如何判断 |
| --- | --- | --- |
| Host 运行中失去本机监听 | `ipc.accept_failed`、`ipc.listener_failed`、`host.failed` | 查看 `kind` 或 `panic`。CLI 清理后通过 `operation` 标明故障来源并以非零状态退出 |
| Host 任务异常或关闭超时 | `host.failed`、`host.cleanup_failed` | 检查 `operation`。运行和清理同时失败时保留首次故障并额外记录清理失败 |
| Host 无法启动 | `host.starting`、`host.ready`、`host.failed`、`ipc.start_failed` | 检查版本、AI 协议、失败操作 `operation` 和 I/O 错误类别 `io_kind`。配置校验早于文件日志初始化。完全没有日志时先看启动终端、日志过滤级别和数据目录写权限 |
| 设备离线或设备列表失败 | `device.heartbeat`、`device.presence`、`ipc.failed` | 心跳状态变化记录错误码和重试间隔。目录中各设备的在线快照需开 debug，心跳成功不代表远端已授权 |
| AI 握手失败 | `ai.connect_failed`、`ai.handshake_failed`、`ai.remote_rejected`、`ai.invalid_handshake` | 只有明确的协议拒绝或版本字段能证实不兼容。断流、超时、授权失败分开判断 |
| 远端 AI 不可用 | `ai.remote_connected`、`ai.access_denied`、`ai.access_revoked`、`provider.probed` | 先核对握手和访问权限，再核对目标设备是否检测到提供方和版本 |
| 模型列表为空 | `models.loaded`、`models.failed` | 检查提供方、模型数、缓存命中、刷新标志和耗时 |
| 会话不同步 | `session.created`、`ai.subscribed`、`ai.subscription_reset`、`ai.request_failed`、`ai.stream_closed` | 检查列表订阅、恢复或重置结果。关闭窗口也会结束流，需对照前后请求 |
| 回复慢或被取消 | `turn.started`、`turn.first_response`、`turn.finished`、`turn.failed` | 首响从执行任务启动计至首个非空助手文本片段。工具事件不计入首响。终态区分完成、取消和失败 |
| 历史缺失或写入异常 | `storage.opened`、`storage.operation_failed`、`storage.slow_operation`、`transcript.io_or_format_error`、`turn.persist_failed` | 核对数据库版本和迁移、索引及会话文件。存储耗时含排队和打开数据库，达到 250 ms 时告警。普通 IPC 成功请求达到 1 秒时记录 `ipc.slow` |

使用 jq 筛选当前 Host 的异常和单轮事件。

```sh
logs="${AIDESK_DATA_DIR:-$HOME/.aidesk/aidesk}/logs"
jq -c 'select(.level == "WARN" or .level == "ERROR")' "$logs/runtime.log"
jq -c --arg id '<轮次 UUID>' 'select(any(.spans[]?; .turn_id == $id))' "$logs/runtime.log"
```

### 跨端关联与隐私边界

- AI V2 沿用已有握手和请求 ID。目标端通过 `ai.peer → ai.request → ai.turn` 关联任务，本机执行时外层为 `ai.connect`。代理只转发握手后的字节流，逐请求诊断保存在执行端。Rust 客户端每次握手生成新的 UUID。协议字段和报文格式保持不变。
- 对设备端点、项目、会话、请求和握手 ID 记录 SHA-256 摘要的前 16 个十六进制字符。相同输入可以跨设备比对，摘要不作为身份认证依据。轮次使用经校验的 UUID。日志仍包含可关联的运行信息，分享前应审阅。
- Host 仅接收四个 AIDesk 模块的事件。字段使用固定事件名、已知方法、状态、错误码、计数和耗时。禁止记录凭据、设备码、私钥、完整路径、Prompt、回复、终端命令、工具输出、原始错误正文和协议帧。新增埋点应使用显式字段或 `#[instrument(skip_all)]`，避免自动捕获参数。外部程序和第三方组件自己的控制台输出不在此过滤范围。
- Unix 新建目录权限为 0700，文件为 0600。拒绝将日志目录链接到其他位置。清理只处理本来源的固定文件、编号归档和文件名日期与创建时间戳匹配的旧版普通日志文件。

## 验证和后续范围

在仓库根目录执行 `npm test`、`npm run test:host` 和 `npm run smoke`。分别覆盖轮转与权限、模拟提供方与跨端流程、后台 Host 的结构化日志及敏感信息检查、桌面端联调。测试使用隔离数据目录。

桌面端和 Host 只写本机文件，不上传日志。日志查看器、脱敏导出和集中采集不在当前范围。
