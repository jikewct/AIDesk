# Runtime 命令调用链与通信架构总结

按 2026-12-28 工作区源码整理。命令从 [cli::run](../../aidesk-runtime/src/cli/mod.rs) 开始追踪，协议字段见 [Runtime IPC](../protocols/aidesk-runtime/ipc/README.md)。

**结构判断**　现有模块按生命周期、传输、业务分派和领域服务划分，建议保留。排查问题时先确定哪台设备执行操作，再选择对应的入口。账号与设备操作在本机 Host 执行，项目与 AI 可以交给目标 Host，远控数据由 rc 传输。

## 1. 角色与职责

| 角色 | 职责 | 主要文件 / 接口 |
| --- | --- | --- |
| CLI | 解析命令、发现正在运行的 Runtime、提交请求、输出结果 | [CLI](../../aidesk-runtime/src/cli/mod.rs)、[RuntimeClient](../../aidesk-runtime/src/runtime/client/mod.rs)：`RuntimeClient::connect_to_local_host/send_json_request` |
| Runtime / Host | 统一持有配置，装配 DeviceService、RcService，启动 IPC 和后台心跳，协调生命周期 | [host.rs](../../aidesk-runtime/src/runtime/host.rs)：`Host::start_runtime_host/shutdown_runtime_host` |
| IPC Server | 本地 token 鉴权、长度帧读写、JSON 与 rc 文本请求分流 | [ipc.rs](../../aidesk-runtime/src/runtime/transport/ipc.rs)：`LocalIpcServer::bind_and_start_listening`、`Client::request`、`is_allowed_rc_command` |
| RuntimeApi | JSON 方法解析、参数校验、账号设备操作协调、诊断状态读取 | [请求分发](../../aidesk-runtime/src/runtime/api/mod.rs)、[设备管理](../../aidesk-runtime/src/device_service/mod.rs) |
| DeviceService | 账号会话、本机身份、设备目录、注册、解绑与签名心跳 | [service.rs](../../aidesk-runtime/crates/aidesk-device/src/service.rs)：`DeviceService` |
| AuthClient | 调用账号设备 HTTP API | [client.rs](../../aidesk-runtime/crates/aidesk-device/src/client.rs)：`AuthClient` |
| PermissionService | 按本机身份和当前账号设备关系决定访问权限 | [授权规则](permission-service.md) |
| RcService | 启动和管理 rc Node，通过[适配器](../../aidesk-runtime/crates/aidesk-rc/src/authorization.rs)映射操作并调用统一校验函数 | [lib.rs](../../aidesk-runtime/crates/aidesk-rc/src/lib.rs)：`RcService::start_with_authorization/request_handler/account_peer_sync` |
| rc Node | 设备路由、身份凭证、授权、连接池、远控会话和状态 | [node/request.rs](../../third_party/remote-control/apps/remote-control/src/node/request.rs)：`Node::request`；[node/hosting.rs](../../third_party/remote-control/apps/remote-control/src/node/hosting.rs) |
| RuntimeClient / rc embedded | CLI 远控命令适配，调用 rc 客户端能力并注入本地 IPC 回调 | [command.rs](../../aidesk-runtime/src/runtime/client/command.rs)、[embedded.rs](../../third_party/remote-control/apps/remote-control/src/embedded.rs) |
| DesktopHost | 用户桌面侧窗口、终端和会话回调桥接 | [desktop_bridge.rs](../../aidesk-runtime/src/cli/desktop_bridge.rs)：`viewer_command/open_terminal/session_event` |
| aidesk-server | 提供账号、设备目录及在线记录 API，不转发终端或桌面数据 | [lib.rs](../../aidesk-server/src/lib.rs)、[devices.rs](../../aidesk-server/src/devices.rs) |

Runtime 是宿主程序，Host 是其装配与生命周期对象。DeviceService、RuntimeApi、RcService、
rc Node 属于同一 Host 进程内的逻辑模块，并非分别部署的 RPC 服务。
CLI 和 Lobby 通过 RuntimeClient 连接已有 Host。Viewer 窗口由桌面侧启动。Host 不负责创建用户窗口。

| 业务模块 | 边界与源码 |
| --- | --- |
| [Devices](../../aidesk-runtime/src/device_service/mod.rs) | 串行协调账号操作、在线状态和成员快照，底层 DeviceService 负责凭据和设备 HTTP 调用 |
| [ProjectService](../../aidesk-runtime/src/project_service/mod.rs) | 管理项目与会话索引、占用状态。通过 [ProjectSessions](../../aidesk-runtime/src/runtime/sessions.rs) 向 AI 提供会话上下文和租约 |
| [AIService](../../aidesk-runtime/src/ai_service/mod.rs) | 校验会话状态，受理轮次并调用提供方。[Task](../../aidesk-runtime/src/ai_service/turn.rs) 记录输出并发布终态 |
| [FileTransferService](../../aidesk-runtime/src/file_transfer_service/mod.rs) | 源 Host 管理远端复制任务、进度、取消和终态。关闭时先撤下任务入口，再取消任务并等待退出 |
| [RemoteService](../../aidesk-runtime/src/remote_service/mod.rs) | 客户端侧的设备解析和远控接口。CLI 解析目标后调用同步的 RuntimeClient 命令适配器 |

## 2. 总体架构与进程边界

```mermaid
flowchart TD
    CLI[CLI / Lobby] --> C[RuntimeClient]
    C -->|回环 TCP 与令牌| IPC
    subgraph H[本机 Host]
        IPC[IPC Server] -->|普通 JSON| API[RuntimeApi]
        IPC -->|ai.connect| AI[AI 双向流]
        IPC -->|rc 文本| N[rc Node]
        API -->|账号与设备| D[Devices]
        API -->|项目| R[项目路由]
        R -.-> T[resolve_request_target]
        AI -.-> T
        T -->|按设备码查询端点| D
        R -->|本机| P[ProjectService]
        R -->|远端单次请求| N
        AI -->|本机| A[AI API 与 AIService]
        AI -->|远端双向流| N
        A -->|会话上下文和租约| P
        HB[心跳与成员刷新] --> D
        D -->|同步账号成员| N
        ACL[PermissionService] -->|查询当前成员| D
    end
    D -->|DeviceService / HTTP| S[账号设备服务器]
    N -->|QUIC| Peer[目标设备节点]
    CLI -->|远控命令| RC[rc embedded]
    RC -->|控制查询| IPC
    RC -->|本地 TCP 代理| N
    RC -->|独立 QUIC| Peer
```

### 从 CLI 定位命令处理函数

[cli::run](../../aidesk-runtime/src/cli/mod.rs) 解析参数，优先执行离线预览，再调用 `platform::prepare_command_environment`。环境准备完成后才创建 Tokio 运行时。账号、设备、项目和 AI 等命令经 `execute_host_client_command` 连接一次已有 Host，再把客户端交给各模块的 `execute_command`。

`account::Command`、`device::Command` 和 `remote::Command` 通过 `#[command(flatten)]` 展开为顶层命令。模块名只在 Rust 代码里用于分组，命令行仍直接使用 `login`、`rename-device`、`shell` 等。以重命名设备为例，`rename-device CODE --name NAME` 解析为 `Command::Device(device::Command::RenameDevice { .. })`，随后经过 `execute_host_client_command → device::execute_command → execute_rename`。

| 命令 | 处理入口 |
| --- | --- |
| `config preview`、`config show` | [config](../../aidesk-runtime/src/cli/config.rs) 的 `execute_preview` 复用启动参数解析，`execute_show` 拒绝启动覆盖参数后读取运行中的快照 |
| `host`、`host-stop`、`host-info`、`status` | [host](../../aidesk-runtime/src/cli/host.rs) 的 `execute_start`、`execute_stop`、`execute_host_info`、`execute_runtime_status` |
| 注册、登录、退出、当前账号 | [account](../../aidesk-runtime/src/cli/account.rs) 的 `execute_command` 分派到 `execute_register`、`execute_login`、`execute_logout`、`execute_me` |
| `identity`、设备管理和心跳 | [device](../../aidesk-runtime/src/cli/device.rs) 的 `execute_identity` 离线运行，其余命令由 `device::execute_command` 分派并复用传入的客户端 |
| `project`、`project session`、`ai` | [project](../../aidesk-runtime/src/cli/project.rs) 和 [ai](../../aidesk-runtime/src/cli/ai.rs) 各自从 `execute_command` 分派到具体子命令 |
| `exec`、`shell`、`cp`、`desktop`、`view` | [remote::execute_command](../../aidesk-runtime/src/cli/remote.rs) 负责分派和退出码。双远端 `cp` 使用文件任务接口，其他处理函数通过 `RemoteContext::resolve` 解析目标并释放 CLI 运行时 |

桌面与无桌面构建在同一个函数内通过 `#[cfg(...)]` 选择实现。从调用点跳转到以下函数即可对照两种分支。

| 入口 | 桌面构建 | 无桌面构建 |
| --- | --- | --- |
| [platform::prepare_command_environment](../../aidesk-runtime/src/cli/platform.rs) | 按命令安装窗口桥接，优先执行内部桌面命令 | 在连接 Host 前拒绝 `view`，保留 `desktop` 自动化能力 |
| [platform::execute_lobby](../../aidesk-runtime/src/cli/platform.rs) | 连接已有 Host，在主线程运行大厅 | 返回构建提示 |
| [host::run_host_for_platform](../../aidesk-runtime/src/cli/host.rs) | 通过 `aidesk_rc::host_process` 准备进程环境和事件循环 | 直接运行 Host |
| [view::execute_view](../../aidesk-runtime/src/cli/view.rs) | 解析目标，释放 CLI 运行时后打开 Viewer | 直接调用时也返回构建提示 |

### Host 启动顺序与处理入口

[cli/host.rs](../../aidesk-runtime/src/cli/host.rs) 管理进程生命周期，[runtime/host.rs](../../aidesk-runtime/src/runtime/host.rs) 装配和关闭服务。嵌入方可直接调用 `Host::start_runtime_host`，使用 `HostStartupOptions::load_defaults()?` 加载默认配置。授权由目标 Host 根据当前账号设备关系判断。

```text
execute_start → load_startup_config → 仅托管模式保留就绪管道 → run_host_for_platform
└─ run_runtime_host_process
   ├─ initialize_host_logging                  日志守卫保留到退出记录完成
   ├─ start_and_run_runtime_host
   │  ├─ register_host_shutdown_signals         注册系统信号
   │  ├─ initialize_device_service              选择凭据存储，加载或创建设备身份
   │  ├─ build_host_startup_options            中继、Agent 和启动快照
   │  ├─ Host::start_runtime_host              见下方服务装配流程
   │  ├─ supervise_runtime_host                监听父进程，检查退出事件，通知就绪并等待
   │  └─ shutdown_host_with_deadline           统一等待 Host::shutdown_runtime_host
   └─ log_host_exit_result
```

```text
Host::start_runtime_host
├─ DeviceService::get_host_device_code → get_device_code（失败则终止启动）
├─ Devices::initialize_from_device_service → initialize_permission_service
├─ start_remote_control_node → RcService::start_with_authorization
│  └─ Node::start_with_policy → serve_endpoint
├─ RuntimeApi::initialize_with_rc_node
├─ HostServices::start_request_listeners
│  ├─ register_remote_request_handlers → RcService::register_project_and_ai_handlers
│  ├─ Devices::set_peer_sync
│  └─ start_local_ipc_server → LocalIpcServer::bind_and_start_listening
├─ Heartbeat::start_background_task
└─ start_account_peer_refresh_task
```

`device_manager` 包装 `device_service`，统一维护账号、设备和心跳状态。启动时注册远端回调，收到请求时从下表对应的处理函数继续追踪。

| 请求来源 | 接收与分派 | 业务处理 |
| --- | --- | --- |
| [本机 IPC](../../aidesk-runtime/src/runtime/transport/ipc.rs) | `listen_for_local_ipc_connections` → `handle_local_ipc_connection` → `read_authenticated_ipc_request` → `dispatch_local_ipc_request` | JSON 调用 `handle_local_json_request`，AI 握手调用 `handle_local_ai_connection`，rc 文本调用 `handle_local_rc_command` |
| [跨设备项目与 AI](../../aidesk-runtime/crates/aidesk-rc/src/project.rs) | rc 的 `accept_loop` 协商到 `aidesk/project/1` 后进入 `handle_application_quic_connection` | 首字节为零进入 `handle_remote_ai_stream`，其余进入 `handle_remote_project_request`，按文件任务前缀或项目 JSON 分发 |
| [本机远控数据代理](../../third_party/remote-control/apps/remote-control/src/node/hosting.rs) | 首次收到 `term-proxy` 时才调用 `ensure_term_proxy` 创建监听器 | `term_proxy_loop` → `handle_term_proxy_conn` |

**AI 订阅**　`AiSubscription::subscribe_to_session` 调用 `attach_to_session_stream`。同一目标优先复用连接。新建连接时，`Connection::connect_to_ai_stream` 先通过 `load_connection_info_from_descriptor` 读取本机 IPC 描述文件，再调用 `connect_authenticated_stream` 连接并发送令牌，最后发起 `ai.connect` 握手。断线重连时通过同一个订阅入口恢复游标。

**启动回滚**　节点取得身份锁后，`HostServices::start_request_listeners` 负责远端回调注册和 IPC 发布。任一步失败都会先撤下项目入口、等待在途请求和 AI 任务收尾，再解除成员同步、停止节点并返回原始错误。只有两个入口都就绪才启动心跳和成员刷新。

**就绪握手**　托管模式在平台初始化前保留 stdout 管道，把 RC 诊断转到 stderr。`supervise_runtime_host` 仅在托管模式创建阻塞读取 stdin 的线程。通知前先检查已到达的退出事件。两类监听器已装配、心跳及成员刷新已启动后才发送 `@host-ready`，不等待第一次心跳成功。管道 EOF 触发正常关闭，读取异常、线程启动失败或就绪写入失败都通过统一出口清理并返回错误。

**运行与退出**　`wait_for_host_shutdown` 按优先级检查 Host、系统信号和父进程管道。`Host::wait_for_shutdown_or_failure` 立即接收 IPC 监听故障和 `runtime.stop`，每秒检查 RC 节点、心跳任务和成员刷新任务。常驻任务意外结束视为故障，心跳请求失败仍按原策略重试。Unix 监听 SIGINT/SIGTERM，Windows 监听 Ctrl+C/Ctrl+Break。装配期间收到信号会先完成装配再关闭。

**清理顺序**　Host 取消成员刷新，并行等待刷新任务、心跳、IPC 和 `HostServices::drain_requests` 结束。项目入口通过写锁等待已有请求完成，IPC 保留已受理的普通写入，AI 先请求取消再等待任务结束。即使任务回收失败，也会执行 `stop_remote_node` 解除成员同步、停止节点，再返回错误。CLI 给异步清理 25 秒，超时会取消等待并以错误退出，在途操作可能未完成。随后 Tokio 运行时最多再等 2 秒。嵌入方自行管理期限，须显式等待 `shutdown_runtime_host().await` 并检查其结果。

**连接与授权**　[RuntimeClient::connect_using_device_key_path](../../aidesk-runtime/src/runtime/client/mod.rs) 读取描述文件，调用 `runtime.info` 和 `device.identity`，核对端点和密钥路径。远端身份来自经过认证的节点连接。项目、AI 和 rc 在执行端调用 [PermissionService](permission-service.md)，当前策略允许本机，远端按当前同账号成员判断。设备码只用于找到端点。

## 3. JSON IPC 和 Tab IPC 是同一个服务

两者共用同一个 `ipc::LocalIpcServer`、监听地址和 token 鉴权，仅 payload 格式和分流目标不同。

```text
客户端读取 node-ipc.json：address、token、endpoint_id
    ↓
连接本地 loopback TCP
    ↓
发送：token[32 字节] + request_len[u32 大端] + request[UTF-8]
    ↓
去除前导空白后，以 { 开头？
    ├─ 是 → ai.connect → 升级为 AI 双向流
    │       其他 JSON → RuntimeApi::handle_local_json_request
    └─ 否 → rc 命令白名单 → RcService → Node.request
    ↓
普通请求接收：reply_len[u32 大端] + reply[UTF-8]
```

普通连接处理一次请求和回复。AI 握手成功后复用连接，后续按请求 ID 和订阅 ID 分发。首帧请求上限 64 KiB，回复上限 4 MiB。
这是自定义版本化协议，不是完整的 JSON-RPC 2.0。

JSON 示例：

```json
{"version":1,"id":"example-1","method":"device.get","params":{"device_code":"0123456789"}}
```

成功返回同一 `version/id` 加 `result`，失败返回 `error`。
rc 文本请求如 `snapshot`、`dial\t<endpoint_id>`、`proof\t…`、`term-proxy`，
其中 `\t` 表示实际制表符。rc 回复为命令对应的自定义文本格式。

`term-proxy` 返回的本地代理地址是另一个 TCP 数据通道，不是第二套账号设备 IPC 服务。

### **3. 哪些命令使用本地 TCP 代理**


| **命令**            | **是否使用** | **远程通信方式**     |
| ----------------- | -------- | -------------- |
| `exec`            | 优先使用     | 池化 QUIC        |
| `cp`              | 优先使用     | 池化 QUIC        |
| `desktop windows` | 优先使用     | 池化 QUIC        |
| `desktop shot`    | 优先使用     | 池化 QUIC        |
| `desktop ui`      | 优先使用     | 池化 QUIC        |
| `shell`           | 否        | 独立 QUIC        |
| `view`            | 否        | 独立桌面 QUIC      |
| `project`         | 否        | Runtime 项目请求转发 |
| `ai`              | 否        | Runtime AI 双向流 |


## 4. 当前命令与接口映射

以下 HTTP 路径统一省略 `/api/v1` 前缀。账号设备命令的公共链路为：

```text
cli::run → RuntimeClient → JSON IPC → RuntimeApi → Devices → DeviceService → AuthClient → HTTP API
```

首次恢复、共享凭据变更及显式验证时访问 `GET /auth/me`。设备码和心跳不读取账号会话。

| CLI 命令 | JSON 方法 / 适配入口 | 后续调用 |
| --- | --- | --- |
| `identity` | 离线 `DeviceIdentity::load_or_create` | 读取或创建本机 `device.key`，返回身份 |
| `host` | `Host::start_runtime_host` | 初始化身份 → 获取设备码 → 初始化统一权限服务 → 启动 Node → 发布 IPC → 启动心跳及成员刷新 |
| `config preview` / `config show` | 本地 `RuntimeConfig::resolve_startup_config` / `runtime.config` | 预览下次启动参数 / 读取当前 Host 启动快照 |
| `host-info` / `status` | `runtime.info` / `runtime.status` | 查询版本与方法表 / 读取账号、节点和心跳快照 |
| `host-stop` | `runtime.stop` | 通知主循环退出，等待 IPC 描述文件消失和身份锁释放，最多等待 30 秒 |
| `lobby` | 连接已有 Host，`device.directory` + rc 文本接口 | 账号目录刷新、rc 快照和操作 |
| `register-account --username …` | `auth.register` → `register` | `POST /auth/register` |
| `login --username …` | `auth.login` → `login` | `POST /auth/login`，保存会话并尝试绑定本机 |
| `me` | `auth.me` → 校验后读取当前账号 | `GET /auth/me` |
| `logout` | `auth.logout` → `logout` | `POST /auth/logout` |
| `devices` | `device.list` → `list_devices` | `GET /devices`，聚合分页 |
| `device-code` | `device.code` → `get_device_code` | `POST /devices/challenges` → 本机签名 → `POST /devices/register` |
| `bind-device` | `device.bind` → `bind_device` | 携带账号凭据完成本机挑战并绑定 |
| `show-device <code>` | `device.get` → `device` | `GET /devices/{code}` |
| `rename-device <code> --name …` | `device.rename` → `rename_device` | `PATCH /devices/{code}` |
| `unbind-device <code>` | `device.unbind` → `unbind_device` | `DELETE /devices/{code}/binding` |
| `heartbeat` | `device.heartbeat` → `heartbeat` | 心跳挑战 → 签名 → 心跳提交；Host 每 30 秒另行自动上报 |
| `exec <code> …` | 先 `device.get`，后 `RuntimeClient::exec` | `embedded::exec` → `rc/term/1`，优先 Node 连接池 |
| `shell <code>` | 先 `device.get`，后 `RuntimeClient::shell` | `embedded::shell` → 独立 QUIC `rc/term/1` → 远端 PTY |
| `cp <源设备码:绝对路径> <目标设备码:绝对路径>` | `file.transfer.start/get/cancel` → [任务路由](../../aidesk-runtime/src/runtime/routing/transfer.rs) | 源 Host 调用 `Node::upload_with_progress`，复用池化 QUIC 的 Put 流 |
| `cp <本地路径> <code:path>` 或反向 | 先 `device.get`，后 `RuntimeClient::copy` | `embedded::copy` → `rc/term/1` 的 Put/Get，优先连接池 |
| `desktop windows <code>` | 先 `device.get`，后 `RuntimeClient::windows` | Gui 请求，经 `rc/term/1`，优先连接池 |
| `desktop shot <code>` | 先 `device.get`，后 `RuntimeClient::shot` | Gui 截图请求，经 `rc/term/1`，优先连接池 |
| `desktop ui <code> …` | 先 `device.get`，后 `RuntimeClient::ui` | 支持 tree、invoke、set-value、click、type、key、scroll、focus |
| `view <code>` | 先 `device.get`，后 `EmbeddedView::run` | Viewer 独立 QUIC `rc/desktop/3` |

[RemoteContext::resolve](../../aidesk-runtime/src/cli/remote.rs) 校验十位设备码，通过 `RuntimeClient::remote().resolve` 查询设备并核对返回的设备码，释放 CLI 的 Tokio 运行时后调用 rc。参数转换分别见 [终端](../../aidesk-runtime/src/cli/terminal.rs)、[文件](../../aidesk-runtime/src/cli/copy.rs)、[桌面](../../aidesk-runtime/src/cli/desktop.rs)、[Viewer](../../aidesk-runtime/src/cli/view.rs)。

### Viewer 连接流程

详见 [Viewer 连接流程与调试指南](viewer.md)，包含入口分流、首拨、握手、重连和退出时的函数链接与断点。

[查看器入口](../../third_party/remote-control/apps/remote-control/src/view/mod.rs)在拨号前准备设备身份、运行时和线路。各入口的资源来源如下。

| 入口 | 身份与线路 | 运行时和端点 |
| --- | --- | --- |
| Windows 进程内大厅 | 大厅提供已查询的计划和节点，注册独立窗口及事件回调 | 借用大厅运行时，节点按计划决定能否复用端点 |
| AIDesk Runtime 的 `view <code>` | `EmbeddedView::run` 用指定的回调查询线路，使用当前数据目录的设备密钥 | 查看器创建运行时和端点 |
| 原生 `remote-control view <id>` | 默认向本机节点发送 `dial-proof`，验证临时公钥对应的签名并读取线路。节点不可用时使用本地密钥和静态线路 | 查看器创建运行时和端点 |
| 带 `--proof-stdin` 的子窗口 | 从标准输入读取会话密钥和证明，继承父窗口传入的线路，允许向节点刷新 | 子进程创建运行时和端点 |

原生 CLI 显式指定 `--key`、`--addr`、`--via`、`--relay` 或 `--standalone` 时跳过节点发现。已收到的拒绝、无效签名和损坏的计划会导致启动失败。`--no-public` 在首次拨号和线路刷新时都有效。是否可以刷新线路、探测直连和上报直连地址取决于线路来源。

1. [prepare_and_run_viewer](../../third_party/remote-control/apps/remote-control/src/view/connection.rs) 启动一次首拨，同时准备输入队列、时间基准、画质和解码能力。Windows 同步启动独立的窗口线程和渲染线程。macOS 和 Linux 等握手给出画面尺寸后在主线程建窗。
2. `run_core` 接收首拨结果，按需重试，再用最终端点的证明发送 Hello。窗口提前关闭时取消首拨，释放自建端点，保留借用端点。
3. [run_connected](../../third_party/remote-control/apps/remote-control/src/view/session.rs) 接管连接和控制流，完成应用层握手、接入画面并启动重连监督。切换连接时复用窗口、输入队列和渲染线程。退出时先停止会话服务，再回收端点，最后由运行时的所有者决定何时释放运行时。

### 项目与会话管理

[项目 CLI](../../aidesk-runtime/src/cli/project.rs) → [ProjectClient::call](../../aidesk-runtime/src/runtime/client/project.rs) → 普通 JSON IPC → [route_project_request](../../aidesk-runtime/src/runtime/routing/project.rs)。

| 命令 | 方法 | 执行端行为 |
| --- | --- | --- |
| `project open / list / get / rename / remove` | `project.open / list / get / rename / remove`（各方法均带 `project.` 前缀） | 在目标设备解释路径或按项目 ID 访问索引 |
| `project session create / list / get / rename / remove` | `project.session.*` | 在所属项目下管理会话记录 |

路由层先取出设备码和可选的预期端点，再解析为 [Operation](../../aidesk-runtime/src/runtime/api/project.rs)。未指定设备时以本机身份执行。指定 `--device` 时通过 Devices 查询端点，拒绝身份不匹配和指向本机的远端路由。节点只转发操作本身，目标端 `handle_remote_project_request` 使用连接身份调用同一个 `Operation::authorize_and_execute_project_operation`，检查权限后在阻塞线程访问 ProjectService。详见[项目服务](project-service.md)。

### AI 命令与轮次生命周期

[AI CLI](../../aidesk-runtime/src/cli/ai.rs) → [AiClient / Chat](../../aidesk-runtime/src/runtime/client/ai.rs) → [连接池](../../aidesk-runtime/src/runtime/client/subscription.rs) → [ai.connect](../../aidesk-runtime/src/runtime/transport/ai_stream.rs)。本机目标直接进入消息循环。远端目标在握手时解析设备码并检查预期端点，由本机代理双向流，目标 Host 对每次 [handle_ai_request](../../aidesk-runtime/src/runtime/api/ai.rs) 重新授权。

| 命令 | 流内方法 | 执行过程 |
| --- | --- | --- |
| `ai providers` / `ai models` | `ai.provider.list` / `ai.model.list` | 在执行端检查提供方或查询模型，模型支持强制刷新 |
| `ai configure` | `ai.session.update` | 合并配置补丁，区分保留、清空和设置 |
| `ai send` | `ai.session.send` | 从参数或管道读取文本，携带轮次 ID 提交，返回受理结果 |
| `ai status` / `ai history` | `ai.session.get` / `ai.session.history` | 读取会话状态和配置，或用 before 游标向前翻页 |
| `ai cancel` | `ai.session.cancel` | 按轮次 ID 请求取消，最终状态由后台任务写回 |

```mermaid
sequenceDiagram
    participant C as CLI
    participant H as 目标 Host
    participant A as AIService
    participant T as 后台 Task
    C->>H: ai.session.send
    H->>A: 校验权限和会话归属后调用 handle
    alt 已受理的轮次 ID
        A-->>H: 返回原轮次状态或参数冲突
    else 新轮次
        A->>A: 校验提供方，取得并发名额和租约，记录受理事件
        A->>T: 启动提供方任务
        A-->>H: 返回受理结果
    end
    H-->>C: 返回轮次或错误
    opt 新任务运行期间
        T->>T: 记录增量输出和终态，通知订阅方
        C->>H: status 或 history 查询结果
    end
```

`send` 返回时推理可能仍在进行。连接中断后普通写请求不会自动重放。需要重试时可使用相同的 `--turn-id` 和原输入、选项。大厅等持续订阅的客户端可按游标恢复，详见 [AI 服务](ai-service.md)。

### 运行状态、账号与设备的 JSON 方法

| 方法 | params | 用途 |
| --- | --- | --- |
| `runtime.status` | `{}` | 读取本机状态快照 |
| `runtime.stop` | `{}` | 请求 Host 有序退出 |
| `runtime.config` | `{}` | 本机 Host 启动配置快照，供 `config show` 查询。离线 `config preview` 不调用 IPC |
| `runtime.info` | `{}` | 本地版本、配置 origin、方法表、自动心跳状态 |
| `device.identity` | `{}` | Host 本地身份，不返回私钥 |
| `auth.register` | `{username,password}` | 注册账号 |
| `auth.login` | `{username,password}` | 登录 |
| `auth.logout` | `{}` | 退出 |
| `auth.restore` | `{}` | 恢复并验证会话，无独立公开 CLI |
| `auth.me` | `{}` | 当前账号 |
| `device.code` | `{}` | 获取本机设备码 |
| `device.bind` | `{}` | 手动绑定本机 |
| `device.list` | `{}` | 账号设备列表 |
| `device.directory` | `{}` | 一起返回 user 与 devices，供 Lobby 使用 |
| `device.get` | `{device_code}` | 设备详情与 endpoint_id |
| `device.rename` | `{device_code,name}` | 重命名 |
| `device.unbind` | `{device_code}` | 解绑 |
| `device.heartbeat` | `{}` | 本机身份签名心跳 |
| `device.heartbeat.status` | `{}` | 自动心跳诊断，无独立公开 CLI |

`runtime.info`、`device.identity`、`device.heartbeat.status` 直接本地读取，不访问账号 HTTP API。
Lobby 目录每 15 秒刷新。Host 自动心跳由唯一后台 worker 执行，正常周期 30 秒，失败退避 5–60 秒；
它直接调用 `Devices::heartbeat_tick`，不绕回本地 IPC。见 [heartbeat.rs](../../aidesk-runtime/src/device_service/heartbeat.rs)。

## 5. 连接与会话管理，与远控数据的区别

两者属于同一次远控操作的不同部分。

| 分类 | 作用 | 例子 | 当前通道 |
| --- | --- | --- | --- |
| 连接与会话管理 | 准备、管理、结束连接 | 查询路由、获取 proof、允许连接、查询状态、断开 | 本地 Tab IPC → rc Node |
| 远控数据 | 传输实际操作内容与结果 | 命令、终端输入输出、文件字节、图片、画面、鼠标键盘事件 | 独立 TCP 代理 / QUIC 会话 |

鼠标点击虽然是在“控制电脑”，但在这一区分中属于会话数据，不能把“控制请求”理解成所有操作动作。
允许连接等远端协商也有网络交互；本地 Tab IPC 只描述客户端与本地 Node 的管理入口。

Runtime 无需始终和账号下每台设备保持远控会话。平时节点保持运行、等待连接，
并维护心跳、发现等后台通信；曾使用的连接可能暂时保留在连接池中。
“没有活跃远控会话”不等于“完全没有网络连接”。

### embedded 如何借用 Node 的连接池

[rc embedded](../../third_party/remote-control/apps/remote-control/src/embedded.rs) 是链接进调用进程的 Rust 接口，由 `aidesk_rc::embedded` 重新导出。后台 Host 中的 rc Node 则长期持有设备身份和连接池。短命的 CLI 进程无法直接使用另一个进程内的 QUIC 连接对象，因此 Node 提供只监听本机回环地址的 `term-proxy`，把一次本地 TCP 会话接到一个远端 QUIC 双向流。

| 通道 | 建立方式 | 承载内容 |
| --- | --- | --- |
| Runtime IPC | Host 启动时发布 `node-ipc.json`，客户端通过 [create_rc_node_request_callback](../../aidesk-runtime/src/runtime/client/mod.rs) 回调访问 | 用 IPC 令牌请求 `term-proxy`，取得代理地址和独立的代理令牌 |
| 本地代理 | [ensure_term_proxy](../../third_party/remote-control/apps/remote-control/src/node/request.rs) 首次绑定 `127.0.0.1:0`，系统分配端口。后续查询复用监听地址和令牌 | 每次操作新建 TCP 连接，依次写入 32 字节代理令牌、32 字节目标端点和一个 term OPEN 帧 |
| 跨设备连接 | [handle_term_proxy_conn](../../third_party/remote-control/apps/remote-control/src/node/hosting.rs) 按目标取池中连接或新建连接，打开独立双向流 | Node 用自身设备身份发送 OPEN，之后双向搬运 term 帧。远端仍须检查权限 |

例如，连续运行两次 `desktop shot`，两个 CLI 进程各自建立本地 TCP 连接，Node 可以在同一条 QUIC 连接上先后打开两个流。第一个 CLI 退出后，Node 仍可保留连接供第二次使用。代理只理解 rc 的 term 协议，不接受任意主机和端口。它也不负责[桌面窗口桥接](session-bridge.md)。

### desktop shot 的实际链路

```mermaid
sequenceDiagram
    participant CLI as CLI / rc 客户端
    participant IPC as Runtime IPC
    participant DS as RuntimeApi / DeviceService
    participant Node as 本地 rc Node
    participant Peer as 远端 rc Node
    CLI->>IPC: JSON device.get(device_code)
    IPC->>DS: 查询设备，内部调用账号 HTTP API
    DS-->>CLI: endpoint_id（经 IPC 返回）
    CLI->>IPC: rc 文本 term-proxy
    IPC->>Node: Node.request
    Node-->>CLI: 本地代理地址与 token（经 IPC 返回）
    CLI->>Node: 另建 loopback TCP：token + endpoint_id + Gui OPEN
    alt 有可用池化 QUIC 连接
        Node->>Peer: 在已有连接上打开双向流
    else 没有可用连接
        Node->>Peer: 建立 rc/term/1 QUIC 连接并打开流
    end
    Peer->>Peer: 授权检查 → serve_gui → 执行截图
    Peer-->>Node: 元数据 / 图片 / 执行结果
    Node-->>CLI: TCP 代理返回结果
    Note over CLI,Node: 本次流结束，底层 QUIC 连接可保留复用
```

它不是调用一个 `RcService.shot()` 方法。实际路径是：

```text
desktop::execute_command → execute_shot → RemoteContext::resolve
  → RuntimeClient::shot → embedded::shot
  → term::cli::gui_call → open_session
  → try_connect_pooled → 本地 Node 代理
  → open_pooled_term_stream → 复用连接或 dial_fresh
  → 远端 serve_term → term::serve → serve_gui
```

本地代理不可用、旧 Node 不支持代理或显式禁用连接池时，`open_session` 可回退到客户端独立建立 QUIC。
一旦代理返回错误，客户端会直接报错。Node 在写 OPEN 失败时会淘汰失效连接。GUI 操作本身包含在 OPEN 中，无法确定是否已送达时不会重发，以免重复点击或输入。其他类型可换连接重试一次 OPEN。
交互 `shell` 当前直接走 `connect()`，不走上述池化入口。

相关源码：

- [term/cli.rs](../../third_party/remote-control/apps/remote-control/src/term/cli.rs)：`gui_call`、`shot`。
- [term/client.rs](../../third_party/remote-control/apps/remote-control/src/term/client.rs)：`try_connect_pooled`、`open_session`、`connect`。
- [node/hosting.rs](../../third_party/remote-control/apps/remote-control/src/node/hosting.rs)：`handle_term_proxy_conn`、`open_pooled_term_stream`、`serve_term`、`serve_desktop`。
- [term/host.rs](../../third_party/remote-control/apps/remote-control/src/term/host.rs)：`serve_gui`、`serve_shell`、`serve_exec`、`serve_put`、`serve_get`。

## 6. 远控协议与桌面桥接

| 通道 | 协议 | 说明 |
| --- | --- | --- |
| 本地 term-proxy | TCP；token[32] + endpoint_id[32] + term OPEN 帧 | 后续透传 term 帧，与通用 IPC 长度帧不同 |
| 命令 / 终端 / CLI 文件 / 桌面自动化 | QUIC ALPN `rc/term/1`；kind[u8] + length[u32 大端] + payload | OPEN、WAITING、READY、INPUT、OUTPUT、STDERR、EXIT、FILE、DATA、DONE 等 |
| Viewer 桌面 | QUIC ALPN `rc/desktop/3` | 控制流为 length[u32 大端] + type[u8] + body；画面和音频另有数据格式 |
| rc 节点协调 / 管理 | `rc/meet/1` | rc 原生节点协议 |
| Lobby 原生文件功能 | `rc/files/1` | 与 CLI cp 使用的 `rc/term/1` 不同 |

`GuiReq` 虽然序列化成 JSON，但它在 rc term 二进制帧内传输，不是 Runtime JSON IPC 方法。
QUIC 可以直连，也可按网络情况回退 relay；账号服务器不承担远控数据转发。

协议定义：
[term/protocol.rs](../../third_party/remote-control/apps/remote-control/src/term/protocol.rs)、
[rc-proto/proto.rs](../../third_party/remote-control/crates/rc-proto/src/proto.rs)。

桌面构建还有隐藏入口 `__rc-view`、`__rc-shell`、`audio-agent`，以及仅 macOS 的 `privacy-cover`。
`__rc-view`、`__rc-shell` 使用已准备的 endpoint_id，经本地 Runtime 校验身份，不再查询设备码。
Windows 保留进程内主 Viewer，其它桌面平台采用用户侧子进程模式；终端、分屏等通过 DesktopHost 桥接。
`session_event` 目前是进程内会话状态回调，不是统一的跨进程 JSON 事件订阅接口。
详见 [桌面会话桥接](session-bridge.md)。

## 7. 模块边界评估

| 位置 | 判断与维护建议 |
| --- | --- |
| `runtime/host` 与各服务 | 生命周期集中在 Host，业务服务通过注入的接口协作。保持现有分层，避免在 CLI 重建设备服务 |
| `cli::execute_host_client_command` | 账号、设备、项目、AI 和诊断共用已有 Host。远控命令另行管理终端和运行时 |
| [routing/target.rs](../../aidesk-runtime/src/runtime/routing/target.rs) | 项目和 AI 共用 `resolve_request_target` 校验设备码和预期身份，拒绝回到本机。项目路由和 AI 握手分别管理单次请求与双向流 |
| [api/methods.rs](../../aidesk-runtime/src/runtime/api/methods.rs) | 生成 IPC 和 AI 两份方法清单及权限查询。执行端根据认证身份和实际资源检查权限，未知方法没有默认权限 |
| `runtime/api/ai.rs` 与 `ai_service` | API 同时处理字段校验、会话归属和响应组装。新增方法时可按请求类型拆分解析，轮次去重、并发限制和取消仍由 AIService 统一处理 |
| `runtime/client/command.rs` 与 `remote_service` | 前者保留 CLI 标准输入输出和退出码，后者提供可编程调用。两者共用设备解析与 rc，避免在界面层复制传输逻辑 |
