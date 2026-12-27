# Runtime 结构化日志与调用追踪

排查桌面端 AI 问题时，先看本机 Host 的 `logs/`。远程会话还要查看目标 Host 的同一目录。用两端相同的 `connection_id` 对齐握手，再在执行端按 `request_id`、`session_id` 或 `turn_id` 查找具体操作。时间戳采用 UTC，耗时由各进程的单调时钟测量。

## 一、Host 日志配置

Host 启动时，[`logging.rs`](../../aidesk-runtime/src/logging.rs) 安装一次全局订阅器。Runtime、Agent、Device 和 Storage 直接使用 `tracing`。嵌入库的程序自行决定如何消费事件。Server 沿用现有订阅器，Relay 和 remote-control 保留各自的日志实现。

| 配置 | 默认行为 |
| --- | --- |
| 目录 | `<数据目录>/logs/`。优先使用 `--data-dir`，其次为 `AIDESK_DATA_DIR`，默认在 `~/.aidesk/aidesk/logs/` |
| 格式 | `runtime.YYYY-MM-DD.<创建时的 Unix 纳秒>.jsonl`，每行一个 JSON 事件 |
| 过滤 | `RUST_LOG` 默认 `info`。可设置 `info,aidesk_runtime=debug,aidesk_storage=debug` |
| 控制台 | 设 `AIDESK_LOG_STDERR=1` 同步输出可读日志。文件初始化失败时回退到 stderr。CLI 的 stdout 保留给命令结果 |
| 轮转 | 每次 Host 启动新建文件，跨 UTC 日期或下一条记录将超过 25 MiB 时切换文件 |
| 清理 | 启动和轮转时保留最近 7 个 UTC 日期。为当前文件预留 25 MiB，历史文件最多占用 175 MiB，优先保留新文件 |
| 写入 | `tracing-appender` 工作线程异步写入，队列最多 4096 条。积压时允许丢弃事件，正常退出时通过 `WorkerGuard` 排空队列 |

日志只在启动 **Host 进程** 时读取配置。SDK 会复用正在运行的 Host，单独重启桌面窗口不会改变日志级别。后台 Host 的标准流可能被丢弃，排查时优先读取文件。强制终止、磁盘故障或队列溢出都可能导致日志缺失。业务数据仍由项目数据库和会话记录负责保存。

在仓库根目录运行以下命令，可用隔离 Host 调试，避免占用现有设备身份。

```sh
RUST_LOG=info,aidesk_runtime=debug,aidesk_agent=debug AIDESK_LOG_STDERR=1 npm run dev:isolated
```

隔离模式退出时会清理临时目录。如需保留日志，退出前从启动输出中标明的目录复制 `runtime/logs/`。不要复制凭据、设备密钥、IPC 描述文件或项目正文。

## 二、定位故障

JSON 顶层的 `level`、`timestamp` 和 `target` 表示级别、时间和模块。`fields.message` 是事件名，`fields.error_code` 是可用时记录的错误码。`span` 表示当前操作，`spans` 从外到内保留调用上下文。无跨进程采集服务，排查远端问题需要分别读取两端文件。

| 现象 | 先查哪些事件 | 如何判断 |
| --- | --- | --- |
| Host 无法启动 | `host.starting`、`host.ready`、`host.failed`、`ipc.start_failed` | 检查版本、AI 协议和失败时的 `stage`。完全没有日志时先看启动终端和数据目录写权限 |
| 设备离线或设备列表失败 | `device.heartbeat`、`device.presence`、`ipc.failed` | 心跳状态变化记录错误码和重试间隔。目录中各设备的在线快照需开 debug，心跳成功不代表远端已授权 |
| AI 握手失败 | `ai.connect_failed`、`ai.handshake_failed`、`ai.remote_rejected`、`ai.invalid_handshake` | 只有明确的协议拒绝或版本字段能证实不兼容。断流、超时、授权失败分开判断 |
| 远端 AI 不可用 | `ai.remote_connected`、`ai.access_denied`、`ai.access_revoked`、`provider.probed` | 先核对握手和访问权限，再核对目标设备是否检测到提供方和版本 |
| 模型列表为空 | `models.loaded`、`models.failed` | 检查提供方、模型数、缓存命中、刷新标志和耗时 |
| 会话不同步 | `session.created`、`ai.subscribed`、`ai.subscription_reset`、`ai.request_failed`、`ai.stream_closed` | 检查列表订阅、恢复或重置结果。关闭窗口也会结束流，需对照前后请求 |
| 回复慢或被取消 | `turn.started`、`turn.first_response`、`turn.finished`、`turn.failed` | 首响从执行任务启动计至首个非空助手文本片段。工具事件不计入首响。终态区分完成、取消和失败 |
| 历史缺失或写入异常 | `storage.opened`、`storage.operation_failed`、`storage.slow_operation`、`transcript.io_or_format_error`、`turn.persist_failed` | 核对数据库版本和迁移、索引及会话文件。存储耗时含排队和打开数据库，达到 250 ms 时告警。普通 IPC 成功请求达到 1 秒时记录 `ipc.slow` |

使用 jq 筛选异常和单轮事件。

```sh
logs="${AIDESK_DATA_DIR:-$HOME/.aidesk/aidesk}/logs"
jq -c 'select(.level == "WARN" or .level == "ERROR")' "$logs"/runtime.*.jsonl
jq -c --arg id '<轮次 UUID>' 'select(any(.spans[]?; .turn_id == $id))' "$logs"/runtime.*.jsonl
```

### 跨端关联与隐私边界

- AI V2 沿用已有握手和请求 ID。目标端通过 `ai.peer → ai.request → ai.turn` 关联任务，本机执行时外层为 `ai.connect`。代理只转发握手后的字节流，逐请求诊断保存在执行端。Rust 客户端每次握手生成新的 UUID。协议字段和报文格式保持不变。
- 对设备端点、项目、会话、请求和握手 ID 记录 SHA-256 摘要的前 16 个十六进制字符。相同输入可以跨设备比对，摘要不作为身份认证依据。轮次使用经校验的 UUID。日志仍包含可关联的运行信息，分享前应审阅。
- 仅接收四个 AIDesk 模块的事件。字段使用固定事件名、已知方法、状态、错误码、计数和耗时。禁止记录凭据、设备码、私钥、完整路径、Prompt、回复、终端命令、工具输出、原始错误正文和协议帧。新增埋点应使用显式字段或 `#[instrument(skip_all)]`，避免自动捕获参数。外部程序和第三方组件自己的控制台输出不在此过滤范围。
- Unix 新建目录权限为 0700，文件为 0600。拒绝将日志目录链接到其他位置。清理只处理文件名日期与创建时间戳匹配的普通日志文件。

## 验证和后续范围

在仓库根目录执行 `npm test`、`npm run test:host` 和 `npm run smoke`。分别覆盖轮转与权限、模拟提供方与跨端流程、后台 Host 的结构化日志及敏感信息检查、桌面端联调。测试使用隔离数据目录。

前两阶段覆盖 Host 日志基础设施和核心业务追踪。桌面端日志查看与脱敏导出属于第三阶段。跨进程集中采集和 OpenTelemetry 留待第四阶段评估，当前实现不上传日志。
