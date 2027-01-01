# 旧版 Viewer 流程备查

本文记录切换前的 `view/` 实现。涉及 AIDesk 和大厅的说明仅用于对照旧版本。当前 Desktop 和 CLI 入口、编译选项及排障方法见 [Viewer 连接流程与调试指南](viewer.md)。

从 [`prepare_and_run_viewer`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L667) 开始读，可以看到不同入口如何共用一次首拨。[`run_core`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L778) 负责拿到拨号结果并在会话返回后清理租约，[`run_connected`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L167) 负责从桌面握手一直运行到关窗。只查某个故障时，可直接跳到[排查表](#排查表)。

[入口选择](#入口选择) · [资源归属](#资源归属) · [首拨与重试](#首拨与重试) · [握手与首帧](#握手与首帧) · [切线与重连](#切线与重连) · [退出与清理](#退出与清理) · [修改后的验证](#修改后的验证)

源码链接相对本文所在目录，指向本地检出的 Rust 文件和定义行。浏览器若无法展开 Git 子模块，请在已初始化子模块的工作区打开本文。行号随源码变化时，可按链接中的函数名搜索。旧的[逐行分析](viewer-run-connected-analysis.md)保留了重构前的实现。

## 入口选择

| 从哪里打开 | 第一个断点 | 如何得到线路 | 窗口所在进程 |
| --- | --- | --- | --- |
| 原生 `remote-control view <id>` | [`run_cli`](../../third_party/remote-control/apps/remote-control/src/lib.rs#L662) → [`view::run`](../../third_party/remote-control/apps/remote-control/src/view/mod.rs#L1168) | 按条件请求 `dial-proof`，也可显式指定静态线路 | 原生 CLI |
| `aidesk-runtime view <设备码>` | [`execute_view`](../../aidesk-runtime/src/cli/view.rs#L43) → [`ViewArgs::open_viewer`](../../aidesk-runtime/src/cli/view.rs#L70) | 先解析设备码，再用 Host 回调请求 `dial` | 当前 Runtime 命令进程 |
| 程序调用 `RemoteService::open_view` | [`RemoteService::open_view`](../../aidesk-runtime/src/remote_service/viewer.rs#L119) → [`launch`](../../aidesk-runtime/src/remote_service/viewer.rs#L144) | 父进程解析设备，子进程使用 Host 回调 | 托管子进程 |
| Windows 大厅 | [`Backend::control`](../../third_party/remote-control/apps/remote-control/src/lobby/backend.rs#L2265) → [`session`](../../third_party/remote-control/apps/remote-control/src/lobby/backend.rs#L2829) | 直接调用大厅的 ViewerSource | 大厅进程内的独立窗口 |
| macOS / Linux 大厅 | [`Backend::control`](../../third_party/remote-control/apps/remote-control/src/lobby/backend.rs#L2265) → [`session`](../../third_party/remote-control/apps/remote-control/src/lobby/backend.rs#L2922) | 父进程取得证明和线路，通过管道和参数传入 | 独立子进程 |
| 从现有会话分离屏幕 | [`detach_display`](../../third_party/remote-control/apps/remote-control/src/view/mod.rs#L844) → [`detach_in`](../../third_party/remote-control/apps/remote-control/src/view/mod.rs#L1023) | 继承启动配置，有签发者时重新申请证明 | 独立子进程 |

### 原生 CLI

```mermaid
flowchart TD
    A["run_cli → view::run"] --> B["run_traced → run_with_trace"]
    B --> C["run_process_viewer 创建 Tokio 运行时"]
    C --> D{"prepare_process_link 已有计划？"}
    D -->|是| E["session_key 读取凭据或本机签发"]
    D -->|否| F{"needs_node_discovery"}
    F -->|跳过| E
    F -->|允许| G["临时公钥 → dial-proof"]
    G -->|节点不可用| E
    G -->|成功且证明有效| H["合入计划并保存签发者"]
    G -->|明确拒绝或回复无效| X["返回错误"]
    H --> I["ViewerEnvironment"]
    E --> I
    I --> J["prepare_and_run_viewer"]
```

1. [`ViewArgs::run_traced`](../../third_party/remote-control/apps/remote-control/src/view/mod.rs#L259) 在设置加载前打开会话日志。[`run_with_trace`](../../third_party/remote-control/apps/remote-control/src/view/mod.rs#L1173) 加载语言、主题和平台配置，[`run_process_viewer`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L583) 创建两条工作线程的运行时。
2. [`prepare_process_link`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L545) 先判断是否已传入计划。[`needs_node_discovery`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L508) 在启用 `--standalone`、`--proof-stdin`、私有分屏，或指定 `--key`、`--addr`、`--via`、`--relay` 时跳过发现。单独使用 `--no-public` 仍可查询节点。
3. [`discover_node_link`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L520) 生成临时密钥，只发送公钥。[`dial_proof_reply`](../../third_party/remote-control/apps/remote-control/src/lobby/backend.rs#L877) 校验返回的证明，[`DialPlan::from_node`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L44) 解析地址、中转和公共中转策略。节点不可用时可回退到本机身份。收到无效回复或 Windows 已接通管道后报告的 `Connected` 错误时直接返回。
4. [`session_key`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L6) 按需读取标准输入。私有授权在最前，随后才是可选的会话密钥和证明。无外部证明时由设备密钥为新会话公钥签名。不要在断点输出、截图或日志中暴露这些值。

### AIDesk 命令与托管窗口

```mermaid
flowchart TD
    A["view 设备码"] --> B["execute_view → resolve → open_viewer"]
    C["RemoteService::open_view"] --> D["resolve → launch → supervise"]
    D --> E["子进程 __rc-view --managed"]
    F["桌面桥接 viewer_command"] --> G["子进程 __rc-view"]
    E --> H["execute_internal_view"]
    G --> H
    H --> I["RuntimeClient::view 核验密钥路径"]
    B --> I
    I --> J["EmbeddedView::run"]
    J --> K["回调请求 dial → 合入计划 → 保存回调"]
    K --> L["run_with_trace → run_process_viewer"]
    L --> M["prepare_and_run_viewer"]
```

- **设备码命令**由 [`execute_command`](../../aidesk-runtime/src/cli/remote.rs#L39) 分派。[`resolve`](../../aidesk-runtime/src/cli/remote.rs#L29) 连接本机 Host、解析远端设备后释放命令运行时。[`arguments`](../../aidesk-runtime/src/remote_service/viewer.rs#L40) 传递端点 ID、设备名、设备码和本机密钥路径。设备码保留前导零，拨号使用解析后的端点 ID。
- **托管方式**由 [`supervise`](../../aidesk-runtime/src/remote_service/viewer.rs#L179) 持有子进程，读取 stdout 的 `@status`，转换为会话阶段。[`execute_internal_view`](../../aidesk-runtime/src/cli/view.rs#L108) 在托管模式下保留 stdin 监听父进程退出，会拒绝同时需要从 stdin 读取证明或分屏数据的参数。[`viewer_command`](../../aidesk-runtime/src/cli/desktop_bridge.rs#L15) 也会构造内部命令，不能仅根据 `__rc-view` 推断已托管。
- **共同入口**是 [`RuntimeClient::view`](../../aidesk-runtime/src/runtime/client/command.rs#L93)。它核对密钥路径，再经 [`create_rc_node_request_callback`](../../aidesk-runtime/src/runtime/client/mod.rs#L124) 把本机 IPC 请求交给 [`EmbeddedView::run`](../../third_party/remote-control/apps/remote-control/src/view/mod.rs#L236)。此处先拿计划，[`apply_dial_plan`](../../third_party/remote-control/apps/remote-control/src/view/mod.rs#L269) 保留调用方更严格的限制。后续 [`request_local_node`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L380) 优先使用嵌入回调，再尝试 Windows 窗口绑定的节点，最后才调用本机 IPC。已选中的回调返回错误时不会改查其他节点。

### 大厅与分屏

```mermaid
flowchart TD
    A["Backend::control 登记目标"] --> B{"平台"}
    B -->|Windows| C["session_in_process → ViewerSource::plan"]
    C --> D["LobbyLaunch 携带节点、注册与上报回调"]
    D --> E["run_lobby → run_lobby_viewer"]
    E --> F["借用大厅运行时，按策略申请端点"]
    F --> Z["prepare_and_run_viewer"]
    B -->|macOS 或 Linux| G["session 申请 dial-proof"]
    G --> H["启动子进程，stdin 写入临时密钥和证明"]
    P["detach_display → detach_in"] --> Q{"有大厅签发者？"}
    Q -->|有| R["lobby_popout 重新签发并核验"]
    Q -->|无| S["沿用启动线路，子进程自行签发"]
    R --> T["按父进程选择子进程入口"]
    S --> T
    H --> T
    T -->|原生| U["view::run"]
    T -->|嵌入| V["__rc-view → EmbeddedView::run"]
    U --> W["run_process_viewer"]
    V --> W
    W --> Z
```

Windows 的 [`session_in_process`](../../third_party/remote-control/apps/remote-control/src/lobby/backend.rs#L2849) 查询 [`ViewerSource::plan`](../../third_party/remote-control/apps/remote-control/src/lobby/backend.rs#L687)，构造 `LobbyLaunch`。[`run_lobby`](../../third_party/remote-control/apps/remote-control/src/view/mod.rs#L784) 拒绝依赖 stdin 的选项。[`run_lobby_viewer`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L483) 对照节点确认结果与实际策略，保留端点复用资格。最终是否借用由 [`ViewerSource::open`](../../third_party/remote-control/apps/remote-control/src/lobby/backend.rs#L682) 决定。用户在建窗期间取消时，注册回调会拒绝窗口，首拨任务随之回收。

非 Windows 大厅先向节点申请证明，再启动子进程。子进程启动前出错时还没有 Viewer 会话文件，应查大厅输出。分屏通过 [`configure_viewer_window`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L805) 保存的 `DetachSpec` 获得设备及线路限制。[`lobby_popout`](../../third_party/remote-control/apps/remote-control/src/view/mod.rs#L990) 使用新的会话公钥校验签发者。带 `--popout-pipe` 的子窗口还会跟踪父窗口授权版本。仅指定 `--display` 不代表一定有父管道。

## 资源归属

| 对象 | 在哪里建立 | 何时更新或释放 |
| --- | --- | --- |
| [`ViewerEnvironment`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L472) | 进程入口或大厅入口 | 借用运行时，保存计时起点、线路、日志及可选的大厅资源。独立运行时随入口返回而释放 |
| [`Link`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L137) | [`Link::new`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L154) | 持有目标、凭据来源与候选策略。[`Link::merge_dial`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L232) 更新候选，但不能撤销启动时的 `--no-public` |
| [`OutboundEndpoint`](../../third_party/remote-control/apps/remote-control/src/lobby/backend.rs#L511) | [`Link::open`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L310) | `borrowed` 决定释放责任，`reused` 用于记录是否复用。只有前者决定 [`OutboundEndpoint::close_owned`](../../third_party/remote-control/apps/remote-control/src/lobby/backend.rs#L519) 是否关闭端点 |
| [`ViewerInput`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L609) | 并行准备阶段 | 窗口和控制写任务使用同一队列与时间原点，切线时仍保留 |
| [`ViewerResources`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L629) | 首拨启动后 | 将显示设置、输入、计时和解码准备结果交给连接核心 |
| [`ConnectedViewer`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L153) | [`finish_dial_and_run_session`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L1140) | 将选定连接、首流结果、能力和展示资源一次性交给会话 |
| [`ViewerSession`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L513) 与 [`Shared`](../../third_party/remote-control/apps/remote-control/src/view/mod.rs#L511) | [`initialize_session`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L570) | 帧队列和共享状态跨重连保留，活动连接与端点句柄随切线更新 |
| [`PendingConnection`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L698) → [`ActiveConnection`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L681) | [`start_connection_readers`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L713) → [`activate_connection`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L783) | 每轮重建接收任务。验证通过后才绑定写流，失败时撤销本轮任务 |

判断入口差异时分开看三个问题。运行时由谁持有，查看 `ViewerEnvironment.runtime` 的来源。端点由谁创建，查看 [`EndpointProvider`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L130)。候选能否向节点刷新，查看 [`DialPlanSource`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L123)。原生 CLI 可以从节点取得计划，同时自己创建运行时和端点。

## 首拨与重试

```mermaid
flowchart TD
    A["prepare_and_run_viewer"] --> B["start_initial_dial 后台任务"]
    A --> C["当前线程准备输入、画质和显示资源"]
    B --> D["Link::open → dial_link"]
    C --> E{"平台"}
    E -->|Windows| F["run_with_viewer_window 创建窗口并启动渲染线程"]
    E -->|macOS 或 Linux| G["保存标题，后台探测解码能力"]
    F --> H["run_core 等待首拨"]
    G --> H
    D --> H
    H -->|任务或绑定失败| X["返回错误"]
    H -->|取得租约与结果| I["retry_failed_initial_dial"]
    I --> J{"最终 QUIC 结果"}
    J -->|失败| K["保留错误"]
    J -->|成功| L["resolve_decoder → desktop_hello → send_hello"]
    L --> M["run_connected 运行至会话返回"]
    K --> N["close_owned 清理拨号租约"]
    M --> N
    N --> O["返回原结果"]
```

[`start_initial_dial`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L964) 在后台打开端点，[`dial_link`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L344) 保存拨号结果与分阶段统计。与此同时 Windows 在 [`run_with_viewer_window`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L726) 中创建独立窗口上下文并启动渲染线程。macOS 和 Linux 先启动解码能力探测，等握手给出尺寸才建窗。两条路径都在 [`InitialDialTask::wait`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L887) 取得首拨结果，在 [`PreparedDisplay::resolve_decoder`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L645) 取得能力。日志中 `window` 与 `dial` 的先后顺序可变。

| 首拨结果 | [`retry_failed_initial_dial`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L1009) 如何处理 |
| --- | --- |
| 已连通 | 使用当前连接，不再拨号 |
| 显式要求只走中转，或只走中转且正在测试指定中转 | 保持限制，返回失败 |
| 保存的只走中转偏好，未测试指定中转 | 首拨预算 10 秒，失败后关闭自建端点，以自动模式重建端点，重拨预算 15 秒 |
| 自动模式、节点计划 | 首拨预算 15 秒。[`refresh_candidates_and_redial`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L1054) 清理旧 IP 路径、刷新候选，必要时重建端点。无新物理局域网地址且有中转时最多等上线 1.2 秒，再给重拨 10 秒 |
| 自动模式、静态计划 | 保留首拨失败原因，无节点刷新重试 |

上述恢复分支互斥，最多追加一次拨号。端点绑定失败或任务退出发生在拿到 `DialAttempt` 之前，不进入此表。[`connection_from_dial_result`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L1100) 在恢复结束后才把最终网络错误转换为界面提示。

## 握手与首帧

```mermaid
sequenceDiagram
    participant C as 连接核心
    participant H as 远端 Host
    participant S as 会话
    participant R as 渲染线程
    C->>H: 打开双向流并写入 Desktop Hello
    C->>S: ConnectedViewer 含首次发送结果
    S->>S: 建立输入写任务与共享状态
    alt 主机正在交接服务
        S->>H: 刷新线路，重拨并重发 Hello
    else 明确拒绝
        S-->>C: 返回拒绝原因并清理
    end
    opt 连接可继续
        S->>S: 启动控制、单向流和视频接收
        H-->>S: 画面参数或暂停提示
        S->>S: 激活连接并绑定控制写流
        S->>R: 接入窗口和帧队列
        H-->>S: 视频数据
        S-->>R: 交付可解码帧
        R->>R: 首次呈现后记录 on_first_frame
    end
```

1. [`initial_hello_capabilities`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L1116) 根据解码、控制和分屏能力组合标志。[`desktop_hello`](../../third_party/remote-control/apps/remote-control/src/view/mod.rs#L709) 读取最终端点的证明和显示配置。[`send_hello`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L138) 打开双向控制流，主窗口随后还发送音频偏好。在 Windows 已绑定窗口时，外层 [`while_open`](../../third_party/remote-control/apps/remote-control/src/view/mod.rs#L1156) 处理关窗取消，其他情况直接等待操作完成，内层发送错误保留给握手阶段判断。
2. [`start_session_controls`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L267) 把窗口输入和普通配置汇入 [`run_control_writer`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L303)。绑定通道收到 `Some(binding)` 时切到新流，收到 `None` 时解绑。[`drain_stale_inputs_for_reconnect`](../../third_party/remote-control/apps/remote-control/src/view/control.rs#L473) 清除过期输入，避免重连后回放旧操作。
3. [`complete_initial_handshake`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L799) 只消费一次首流结果。主机交接时由 [`redial_during_initial_handoff`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L942) 在共用的 45 秒截止时间内恢复。普通拒绝不会走交接重试。控制流由 [`spawn_ctrl_read`](../../third_party/remote-control/apps/remote-control/src/view/control.rs#L153) 读取，视频由 [`start_video_receiver`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L767) 交给 [`run`](../../third_party/remote-control/apps/remote-control/src/video_rx.rs#L153)。
4. [`wait_for_initial_picture`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L906) 通常等待 18 秒，等待主机用户确认时放宽到 55 秒，共用起点。暂停或阻塞提示允许返回 1280×720 占位尺寸，此时 `placeholder=true`。[`open_window_and_start_rendering`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L985) 更新 Windows 窗口或在其他平台建窗，再接入帧队列。
5. 只有首次呈现后才调用 [`Shared::on_first_frame`](../../third_party/remote-control/apps/remote-control/src/view/mod.rs#L556)。按平台查看 [`render_ready`](../../third_party/remote-control/apps/remote-control/src/view/decode.rs#L392)、[`render_loop`](../../third_party/remote-control/apps/remote-control/src/mac/render.rs#L121)、[`record_present`](../../third_party/remote-control/apps/remote-control/src/linux/render.rs#L340)。视频到达、`@status connected` 和用户看到首帧是三个不同的时刻。媒体接收可以早于窗口就绪，图中仅展示一条可能的成功时序。

## 切线与重连

[`start_session_monitoring`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L1058) 启动心跳和 [`stats_loop`](../../third_party/remote-control/apps/remote-control/src/view/stats.rs#L295)。心跳每 200 毫秒检查一次，重连期间暂停发送。[`monitor_connection`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L1114) 为当前连接启动 [`spawn_watchdog`](../../third_party/remote-control/apps/remote-control/src/view/control.rs#L413)，同时监听连接关闭、解码能力变化和用户切线。多个事件同时到达时优先处理连接关闭。

```mermaid
flowchart TD
    A["monitor_connection"] --> B{"收到什么事件？"}
    B -->|能力变化| C["send_codec_change 沿当前控制流发送"]
    C -->|成功| A
    C -->|写入失败| X["监督任务返回"]
    B -->|连接关闭| D["classify_disconnect"]
    D -->|主动离开或终止原因| X
    D -->|丢失、交接或隐私变更| E["停止旧接收任务并解绑写流"]
    B -->|用户切线| E
    E --> F{"恢复类型"}
    F -->|切线| G["切换端点，失败时尝试恢复原线路"]
    F -->|隐私重绑定| H["清空旧帧，等待新版授权"]
    F -->|丢失或交接| I["按退避策略重试"]
    G -->|可继续| J["try_reconnect"]
    G -->|无法恢复| X
    H -->|授权就绪| J
    I --> J
    J --> K["刷新线路 → 拨号 → 重发 Hello → 校验画面"]
    K -->|就绪| L["resume_session 绑定新连接"]
    L --> A
    K -->|可重试| F2["检查时限、关窗及授权状态"]
    F2 -->|允许| J
    F2 -->|终止| X
    K -->|明确拒绝且不可恢复| X
```

- **路径迁移**仍可沿用同一条 QUIC 连接。[`watch_lan_upgrade`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L1389) 在节点管理且允许直连时探测物理局域网和 EasyTier 候选。[`watch_public_pause`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L1288) 还要求允许公共中转，并在对应暂停阶段按预算探测。首拨为 `relay`、首帧为 `direct`，单凭这两个字段不能判定发生了重连。
- **新建连接**先由 [`classify_disconnect`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L1187) 区分终止、丢失、交接和隐私重绑定。用户主动切线走 [`switch_route_or_restore_previous`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L1256)。[`Route::switch`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L1239) 先释放旧的自建端点再申请新端点，避免同一会话密钥同时出现在两条线路。
- **重拨预算**由 [`reconnect`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L1284) 管理。普通恢复按 [`REJOIN_FOR`](../../third_party/remote-control/crates/rc-viewer/src/session.rs#L976) 的 45 秒截止时间决定是否继续发起尝试。[`try_reconnect`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L1410) 的单次拨号预算为 5 秒，[`wait_for_reconnect_picture`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L1531) 另有等待限制。因此实际结束时刻可能晚于 45 秒。运行期中转回退另看 [`fallback_to_auto_if_needed`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L1391)，不要套用首拨的判断条件。
- **隐私分屏**等待父窗口新版授权，不套用普通重连截止时间。普通重连可在等待画面参数时并行接收视频，隐私重绑定必须先验证屏幕和授权版本。父窗口结束时分屏保持暂停。成功后 [`resume_session`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L1579) 更新活动连接、复位音频和断线标志，继续使用原窗口与队列。

## 退出与清理

| 返回位置 | 清理责任 | 调试时观察什么 |
| --- | --- | --- |
| 窗口注册被取消，或准备阶段提前失败 | [`InitialDialTask::drop`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L897) 发出取消并等待首拨。若任务已经返回租约，则接手清理 | `cancel` 是否已被取走，任务是否已交还租约 |
| 首拨任务已经完成 | [`InitialDialTask::wait`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L887) 解除析构取消逻辑，避免重复等待任务 | 区分任务失败和 `DialResult::TimedOut` |
| 已取租约，后续拨号或握手失败 | [`run_core`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L778) 保存结果，调用 `close_owned` 后再返回 | 不要在保存结果处直接用 `?` 提前返回 |
| 进入窗口循环后退出 | [`wait_until_closed`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L975) 返回，[`shutdown_session`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L1634) 处理最后一条活动连接 | 重连后 `active_conn`、`active_ep` 可能已不同于首拨 |
| 外层入口返回 | [`ViewerTrace::run`](../../third_party/remote-control/apps/remote-control/src/view/session_trace.rs#L222) 写结束事件，释放日志工作线程守卫 | 检查 `duration_ms`、`reconnect_count` 和此前的错误事件 |

正常关窗时，先断开剪贴板，根据窗口关闭标志和既有 `quit` 判断是否主动退出，再设置停止标记。随后释放手柄，关闭帧队列并通知音频停止，尽力发送 `ReleaseAll`，等待渲染线程和播放器退出。关闭父子窗口通道后最多等待分屏 1.5 秒，再读取最后活动连接和租约。留出 100 毫秒发送时间，按 [`viewer_close`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L1694) 选择关闭码，最后清理自建端点。借用端点保留给大厅，关闭自建端点的等待上限为 2 秒。

## 排查表

在远程桌面「更多 → 日志 → [打开](../../third_party/remote-control/apps/remote-control/src/view/mod.rs#L72)」查看当前会话日志，选择同一子菜单的「[复制路径](../../third_party/remote-control/apps/remote-control/src/view/mod.rs#L98)」可复制文件的绝对路径。也可在 Desktop「设置 → 远程桌面」打开 `logs/viewer/`。默认级别为 `DEBUG`。可在设置中调整新会话的级别，也可用 `--viewer-log trace` 跟踪单次连接。文件命名和隐私说明见[日志文档](logging.md#远程桌面-viewer-连接日志)。[`ViewerTrace::record`](../../third_party/remote-control/apps/remote-control/src/view/session_trace.rs#L189) 将事件送至当前会话的订阅器，[`format_event`](../../third_party/remote-control/apps/remote-control/src/view/session_trace.rs#L105) 输出英文纯文本。[`ViewerTrace::failure`](../../third_party/remote-control/apps/remote-control/src/view/session_trace.rs#L206) 只记录阶段和可用的 I/O 分类，详细原因还需结合调用方的错误返回。

| 症状或最后一条关键日志 | 优先检查 | 建议断点 |
| --- | --- | --- |
| 找不到会话文件 | 先确认级别未设为 OFF，再检查实际密钥目录、上层设备解析是否成功、子进程是否已启动，再查 stderr 的目录权限提示 | [`ViewerTrace::open`](../../third_party/remote-control/apps/remote-control/src/view/session_trace.rs#L134)、[`execute_internal_view`](../../aidesk-runtime/src/cli/view.rs#L108) |
| `stage=node_request` 或 `stage=dial_plan` | 区分 IPC 失败与回复解析失败，核对 Host 身份以及 `ok` 后的制表符字段 | [`EmbeddedView::run`](../../third_party/remote-control/apps/remote-control/src/view/mod.rs#L236)、[`parse_dial_reply`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L116) |
| `stage=credentials_or_plan` | 检查发现条件、父进程写入顺序与证明验证结果，避免打印原始凭据 | [`prepare_process_link`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L545)、[`dial_proof_reply`](../../third_party/remote-control/apps/remote-control/src/lobby/backend.rs#L877) |
| `Endpoint ready` 后首拨失败 | 查看 `relay_only`、候选数量、超时、是否刷新或切回自动线路 | [`dial_link`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L344)、[`retry_failed_initial_dial`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L1009) |
| `QUIC connection established` 后停住 | 检查解码探测是否返回、双向流是否打开、主机是否正在交接 | [`PreparedDisplay::resolve_decoder`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L645)、[`send_hello`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L138)、[`complete_initial_handshake`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L799) |
| `Desktop handshake complete` 后一直没有首帧 | 先检查 `placeholder`、等待确认与暂停状态，再检查首个关键帧、帧队列和平台呈现回调 | [`wait_for_initial_picture`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L906)、[`run_reader`](../../third_party/remote-control/apps/remote-control/src/video_rx.rs#L168)、[`Shared::on_first_frame`](../../third_party/remote-control/apps/remote-control/src/view/mod.rs#L556) |
| 已显示首帧，后来画面停止 | 区分仍有心跳、仍有视频包、仍在呈现三种情况。会话日志不逐帧写入，结合 CSV 的 FPS 和解码错误判断 | [`spawn_watchdog`](../../third_party/remote-control/apps/remote-control/src/view/control.rs#L413)、[`stats_loop`](../../third_party/remote-control/apps/remote-control/src/view/stats.rs#L295)、[`monitor_connection`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L1114) |
| 反复出现 `Starting reconnect attempt` | 对比尝试次数、延迟、关闭码以及授权版本，确认是否进入永久拒绝分支 | [`send_reconnect_hello`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L1489)、[`wait_for_reconnect_picture`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L1531)、[`close_after_refusal`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L1604) |
| 退出时底层出现 `relay_recv_channel closed` | 对齐本地时间与 UTC，核对其发生在关窗前还是端点回收期间。单条底层消息不能证明会话异常 | [`shutdown_session`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L1634)、[`OutboundEndpoint::close_owned`](../../third_party/remote-control/apps/remote-control/src/lobby/backend.rs#L519) |

### 如何核对连接计划

1. 查看 `Received connection plan from local node` 的来源、耗时和候选数量。DEBUG 下的 `Connection plan received` 按节点返回顺序列出 `addrs`（直连）、`via`（对端中转）、`own`（本端中转）和 `public`（允许公共中转）。父进程传入的已筛选线路标记为 `Supplied connection routes`。
2. 对照 `Effective connection plan` 和逐个候选的 `action`。`submit` 表示已交给拨号器，`skip_public`、`skip_relay_only`、`skip_non_primary`、`skip_duplicate` 分别表示公共中转受限、仅走中转、非首选中转和重复候选。底层可以并行探测，最终线路以 `Selected connection route` 为准。
3. 用 `phase` 和 `attempt` 区分首拨、重试、主机交接与重连。查看 `Connection plan changes` 中新增、保留和移除的地址，再看 `Removed retry candidate` 是否因公网端口变化而剔除旧地址。`Dial timing breakdown` 记录每轮拨号的结果和回退原因。连接建立后的切线可查 `Connection route changed`。

### 如何追踪一次画质调整

以下是 Mac 连接 home-win 时通过菜单调整帧率的实测节选。

```text
10:14:06.285 INFO  [ui] Frame rate changed                                  mac/viewer.rs:1818
    source=user previous=15 current=30
```

1. [画质选择](../../third_party/remote-control/apps/remote-control/src/quality.rs#L923)区分菜单操作（`source=user`）与脚本（`source=script`）。操作事件右侧指向调用处。查看同一时间的 `Picture settings updated`，确认 `queued=true`。
2. [控制流写入结果](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L436)中的 `sent=true` 表示写入成功。要判断主机实际采用的参数，继续查找 [Host stream parameters updated](../../third_party/remote-control/apps/remote-control/src/view/control.rs#L213)。本次主机在 10:14:06.399 返回 `fps_limit=30`。参数更新没有请求编号，连续操作时应结合时间和参数核对。
3. [呈现统计](../../third_party/remote-control/apps/remote-control/src/view/stats.rs#L446)中的 `fps` 是实际呈现帧率。窗口有焦点、已显示首帧且未暂停、等待、重连或出现状态提示时，连续三个采样周期收到完整帧却没有呈现才报告 `Frames received without presentation`。静态桌面没有新帧不会单独触发此警告。

### 如何读首帧耗时

以下字段来自一次 home-win 连接 Mac 的实测。两次路径采样之间已经从中转切到直连。

```text
08:25:18.770 INFO  [dial] QUIC connection established
    path=relay rtt_ms=742.1 elapsed_ms=1217 retried=false
08:25:19.194 INFO  [render] First frame displayed
    total_elapsed_ms=1717 path=direct rtt_ms=3.7
```

- `click_to_dial_ms` 从入口指定的起点到网络首拨。Windows 大厅从点击开始，独立进程从 `run_process_viewer` 开始。后者不含设备码解析、子进程启动或嵌入入口预取计划的时间。
- `dial_ms` 包含首拨后的恢复耗时。建连到首帧还要经历能力等待、Hello、画面参数、关键帧和呈现。`capability_wait_ms` 与 `quic_to_hello_ms` 有重叠，不能再相加。
- `hello_to_info_ms`、`info_to_idr_ms`、`idr_to_present_ms` 分别定位主机返回参数、收到首个关键帧和本地呈现。并发采样可能出现负值，缺失的时间戳显示为 `n/a`。
- `duration_ms` 从会话日志入口开始计算。`reconnect_count` 统计成功恢复次数，首拨重试、握手交接和未成功的重拨不会各自增加这个值。窗口关闭前曾经失败的会话也可能以 `Session ended` 收尾，需要向前看错误和关闭码。

## 修改后的验证

从主仓库根目录运行。第一条覆盖 AIDesk 集成，后两条分别验证原生和嵌入构建的 Viewer 测试。

```sh
npm test
(cd third_party/remote-control && cargo test --locked -p remote-control --lib view::)
(cd third_party/remote-control && cargo test --locked -p remote-control --features embedded --lib view::)
```

| 修改范围 | 可先运行的测试 |
| --- | --- |
| 自动发现、拒绝和静态线路 | [`cli_distinguishes_unavailable_node_from_invalid_reply`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L1629)、[`manual_cli_routes_never_request_node_credentials`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L1614) |
| 提前关窗、首拨取消 | [`abandoning_initial_dial_waits_for_cancellation`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L1645)、[`completed_initial_dial_error_is_returned_without_polling_twice`](../../third_party/remote-control/apps/remote-control/src/view/connection.rs#L1660) |
| 重连、拒绝、授权 | [`rejoins_on_loss_and_handoff_but_not_on_the_hosts_reasons`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L1914)、[`reconnect_refusal_preserves_privacy_error_and_detached_fast_exit`](../../third_party/remote-control/apps/remote-control/src/view/session.rs#L1953) |
| 首帧与会话日志隔离 | [`first_actual_present_is_recorded_once_even_after_a_skip`](../../third_party/remote-control/apps/remote-control/src/view/mod.rs#L1577)、[`concurrent_sessions_keep_separate_files_and_flush_on_error`](../../third_party/remote-control/apps/remote-control/src/view/session_trace.rs#L336) |

涉及跨端联调时按仓库约定运行 `npm run smoke`，使用隔离数据目录。真机检查还要分别确认两个方向的真实窗口、首帧、持续收帧和关窗行为。Mac 本机界面测试使用第二块物理屏。解析地址的单元测试仅检查字符串和候选选择，不要求样例地址在线。
