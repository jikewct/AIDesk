# Viewer Node 重构方案

建议将 `viewer_node` 定位为 **AIDesk 专用的独立 Viewer 实现**，以一次远程桌面会话的生命周期组织代码。

原有 `view` 保持独立，继续服务原生 CLI 和 Lobby。`viewer_node` 只支持 AIDesk Desktop 和 AIDesk CLI，两者共用一套连接流程。

## 一、统一入口

根据现有源码，AIDesk Desktop 已经通过 TypeScript SDK 启动 Runtime 子进程，两个入口实际上可以很早就汇合。

```mermaid
flowchart TD
    A[AIDesk Desktop] --> B[SDK startViewer]
    B --> C["__rc-view --managed"]
    D[AIDesk CLI] --> E["view 设备码"]
    E --> F[解析设备码]
    C --> G[RuntimeClient::view]
    F --> G
    G --> H[viewer_node::run]
    H --> I[请求 Host 拨号计划]
    I --> J[建立连接]
    J --> K[运行桌面会话]
    K --> L[释放资源]
```

入口差异全部在 Runtime 层处理。

| 职责 | Desktop | CLI |
|---|---|---|
| 目标设备 | 已有 EndpointId | 设备码解析为 EndpointId |
| 进程管理 | 父进程托管 | 当前命令进程 |
| 父进程退出监听 | 需要 | 不需要 |
| 身份校验 | RuntimeClient | RuntimeClient |
| 拨号计划 | Host 回调 | Host 回调 |
| Viewer 实现 | viewer_node | viewer_node |

进入 `viewer_node` 后，不再判断来自 Desktop 还是 CLI。

相关入口：

- [Desktop viewer.ts](aidesk-desktop/src/main/ipc/viewer.ts)
- [SDK viewer.ts](sdk/aidesk-runtime/typescript/src/viewer.ts)
- [Runtime cli/view.rs](aidesk-runtime/src/cli/view.rs)
- [RuntimeClient::view](aidesk-runtime/src/runtime/client/command.rs)

## 二、明确可以删除的复杂度

| 现有机制 | viewer_node 方案 |
|---|---|
| `run_lobby_viewer` | 删除 |
| `run_process_viewer` | 统一为独立进程启动流程 |
| `LobbyLaunch` | 删除 |
| `ViewerSource` | 删除 |
| `ViewerEnvironment` | 删除，按阶段传递资源 |
| `DialPlanSource` | 删除，固定使用 Host 回调 |
| `EndpointProvider` | 删除，始终自行创建端点 |
| `OutboundEndpoint.borrowed` | 删除，端点始终归 Viewer 所有 |
| `discover_node_link` | 删除 |
| `needs_node_discovery` | 删除 |
| `prepare_process_link` | 删除 |
| `dial-proof` 发现流程 | 删除 |
| Lobby 窗口注册、取消注册 | 删除 |
| Lobby GPU 缓存复用 | 删除 |
| 原生 CLI 参数兼容 | 删除 |
| 多来源节点请求回退 | 删除 |

以下功能建议保留：

- 首拨与本地资源并行准备。
- 直连、中转、候选刷新及线路切换。
- 握手、首帧、音视频、输入控制。
- 断线重连、Host 服务交接。
- 多屏、分屏及隐私屏授权。
- 会话日志、状态上报、测试脚本。
- Windows、macOS、Linux 平台差异。

**入口可以简化，但连接建立后的业务能力应保持完整。**

## 三、目录结构

建议按执行阶段组织文件，独立功能保留自己的模块。

```text
viewer_node/
├── mod.rs              # 对外入口、生命周期主流程
├── options.rs          # AIDesk 专用参数
├── prepare.rs          # 身份、配置、运行时、拨号计划
├── connect.rs          # 端点、首拨、候选刷新、拨号重试
├── handshake.rs        # 桌面握手、能力协商、服务交接
├── session.rs          # 会话初始化、运行、首帧
├── reconnect.rs        # 连接监督、切线、断线重连
├── shutdown.rs         # 停止任务、关闭连接、释放资源
│
├── window.rs           # 窗口准备、渲染接入、窗口事件
├── display.rs          # 屏幕选择、分屏、隐私屏
├── control.rs          # 控制消息、输入队列
├── decode.rs           # 视频解码
├── stats.rs            # 统计与测试脚本
├── session_trace.rs    # 会话日志
└── state.rs            # 跨任务共享状态
```

其中最重要的是让 `mod.rs` 能够直接读出完整流程，避免阅读者在大量辅助函数中寻找执行顺序。

## 四、主流程设计

建议采用 `before_xxx`、`xxx`、`after_xxx` 的命名方式，明确每个阶段的准备、执行和结果处理。

以下为结构示意，具体类型在实现时根据 Rust 所有权调整。

### 4.1 总入口

```rust
pub fn run(
    options: ViewerOptions,
    node_request: NodeRequest,
) -> Result<()> {
    let mut viewer = before_run(options, node_request)?;

    let result = run_viewer(&mut viewer);

    after_run(viewer);

    result
}
```

### 4.2 Viewer 生命周期

```rust
fn run_viewer(viewer: &mut Viewer) -> Result<()> {
    // 连接前：获取拨号计划，准备会话身份。
    let plan = before_connect(viewer)?;

    // 首拨与本地资源准备并行进行。
    let dial = start_connect(viewer, plan)?;
    let presentation = prepare_presentation(viewer)?;

    // 等待首拨结果，必要时刷新候选并重试。
    let connection = wait_for_connect(viewer, dial)?;

    // 连接后：建立会话级资源。
    let mut session =
        after_connect(viewer, connection, presentation)?;

    let result = run_session(viewer, &mut session);

    after_session(viewer, session);

    result
}
```

### 4.3 会话生命周期

```rust
fn run_session(
    viewer: &Viewer,
    session: &mut ViewerSession,
) -> Result<()> {
    // 握手前：准备控制通道、接收任务和桌面能力。
    before_handshake(session)?;

    // 完成桌面握手，处理握手期间的服务交接。
    let desktop = handshake(viewer, session)?;

    // 握手后：接入渲染、音频和窗口。
    after_handshake(session, desktop)?;

    // 开始连接监督及后台服务。
    before_window_loop(session)?;

    // 主线程运行窗口事件循环。
    run_window_loop(session)?;

    Ok(())
}
```

### 4.4 重连流程

```rust
async fn monitor_connection(
    session: SessionHandle,
    mut connection: ActiveConnection,
) -> Result<()> {
    loop {
        let event = wait_for_connection_event(
            &session,
            &mut connection,
        ).await?;

        match classify_connection_event(event) {
            ConnectionAction::SwitchRoute => {
                switch_route(&session, &mut connection).await?;
            }

            ConnectionAction::Reconnect(reason) => {
                before_reconnect(&session, connection).await?;

                connection = reconnect(&session, reason).await?;

                after_reconnect(&session, &connection).await?;
            }

            ConnectionAction::Close => break,
        }
    }

    Ok(())
}
```

首次连接和重连共用底层拨号、握手函数，各自拥有清晰的上层流程。

## 五、完整执行顺序

```mermaid
flowchart TD
    A[before_run] --> B[before_connect]
    B --> C[start_connect]
    C --> D[后台网络拨号]
    C --> E[prepare_presentation]
    D --> F[wait_for_connect]
    E --> F

    F --> G[after_connect]
    G --> H[before_handshake]
    H --> I[handshake]
    I --> J[after_handshake]
    J --> K[before_window_loop]

    K --> L[run_window_loop]
    K --> M[monitor_connection]

    M --> N{连接事件}
    N -->|线路变化| O[switch_route]
    O --> M
    N -->|连接中断| P[before_reconnect]
    P --> Q[reconnect]
    Q --> R[after_reconnect]
    R --> M

    N -->|终止| S[请求关窗]
    S --> L
    L --> T[after_session]
    T --> U[after_run]
```

各阶段的职责固定下来：

| 函数 | 职责 |
|---|---|
| `before_run` | 创建日志、加载配置、初始化运行时 |
| `before_connect` | 请求 Host 计划、准备身份及连接策略 |
| `start_connect` | 启动异步首拨 |
| `prepare_presentation` | 准备输入队列、窗口和解码能力 |
| `wait_for_connect` | 等待拨号、处理失败和重试 |
| `after_connect` | 初始化会话级资源 |
| `before_handshake` | 准备首流和消息接收任务 |
| `handshake` | 完成桌面协议协商 |
| `after_handshake` | 接入窗口、渲染和媒体服务 |
| `before_window_loop` | 启动连接监督等后台任务 |
| `run_window_loop` | 运行原生窗口事件循环 |
| `after_session` | 停止会话任务、关闭活动连接 |
| `after_run` | 回收剩余端点、运行时及日志 |

`before` 和 `after` 用于有明确生命周期的阶段，普通业务函数仍然使用具体动作命名，例如 `request_dial_plan`、`refresh_candidates`、`start_video_decoder`。

## 六、简化数据结构

目前 `view` 中存在不少为了适配不同入口而引入的中间结构。建议重点保留三层资源归属。

```text
Viewer                          整个进程生命周期
│
├── ViewerOptions
├── ViewerTrace
├── Runtime
├── NodeRequest
├── DeviceIdentity
│
└── ViewerSession               整个窗口生命周期
    │
    ├── Shared
    ├── Input
    ├── Renderer
    ├── Audio
    ├── Clipboard
    ├── SessionTasks
    │
    └── ActiveConnection        单次网络连接生命周期
        ├── Endpoint
        ├── Connection
        ├── ControlStream
        ├── VideoReceiver
        └── ConnectionTasks
```

### Viewer

```rust
struct Viewer {
    options: ViewerOptions,
    runtime: Runtime,
    node_request: NodeRequest,
    identity: DeviceIdentity,
    trace: ViewerTrace,
}
```

### ViewerSession

```rust
struct ViewerSession {
    shared: Arc<Shared>,
    services: SessionServices,
    presentation: Presentation,
    shutdown: ShutdownSignal,
}
```

### ActiveConnection

```rust
struct ActiveConnection {
    endpoint: Endpoint,
    connection: Connection,
    tasks: ConnectionTasks,
}
```

重连时保留窗口和会话资源，更换网络连接及其关联任务。端点是否需要重建由实际重连策略决定。

避免将所有资源塞进一个带大量 `Option` 的全局 `ViewerContext`。

## 七、独立于旧 view 的实现方式

这里有一个需要提前解决的问题。

目前 `view` 目录之外的许多模块也直接依赖 `crate::view`，例如：

| 文件 | 依赖 |
|---|---|
| `window/mod.rs` | `CtrlTx`、`ViewLocal` |
| `toolbar/actions.rs` | 分屏、日志操作 |
| `mac/viewer.rs` | 渲染状态、分屏、日志 |
| `embedded/desktop_bridge.rs` | `ViewEvent` |
| `quality.rs` | Viewer 状态 |
| `gamepad_viewer.rs` | Viewer 控制接口 |

因此，仅复制 `view` 目录并修改入口，还不能实现真正独立。

建议采用**编译期选择实现**的方式。

```rust
// desktop_modules.rs

#[cfg(not(feature = "viewer-node"))]
mod view;

#[cfg(feature = "viewer-node")]
mod viewer_node;

#[cfg(feature = "viewer-node")]
use viewer_node as view;
```

AIDesk 的 `aidesk-rc` 开启 `viewer-node` 特性，原生 remote-control 默认保持原有实现。

这样现有平台模块中的 `crate::view::CtrlTx`，在 AIDesk 构建中实际指向 `viewer_node::CtrlTx`。

同时需要对原生 CLI 和 Lobby 中依赖旧 Viewer 的代码进行条件编译隔离，尤其是 Windows 的 `run_lobby`、`LobbyLaunch` 和原生 `ViewArgs`。

**新实现的约束：**

- `viewer_node/` 内禁止引用 `crate::view`。
- 禁止通过 `#[path]`、`include!` 引入旧 `view/` 文件。
- 相同功能直接复制到 `viewer_node/` 再精简。
- 可以继续使用 `rc_viewer`、`rc_net`、`rc_proto`、平台窗口及音视频等已有基础模块。
- AIDesk 构建最终不编译旧 `view/`。

这样既能保证新旧实现独立，也能避免复制整套跨平台窗口代码。

## 八、现有代码迁移策略

不建议先把旧目录完整复制后再整体重构。建议按业务功能逐步迁入。

| 现有文件 | 迁移目标 | 处理方式 |
|---|---|---|
| `view/mod.rs` | `mod.rs` | 重新编写主流程 |
| `view/mod.rs` | `options.rs` | 仅保留 AIDesk 参数 |
| `view/mod.rs` | `state.rs` | 复制共享状态并精简 |
| `view/mod.rs` | `display.rs` | 复制分屏逻辑，移除 Lobby 签发分支 |
| `view/connection.rs` | `prepare.rs` | 重写节点计划获取 |
| `view/connection.rs` | `connect.rs` | 复制拨号、重试逻辑 |
| `view/session.rs` | `handshake.rs` | 提取握手流程 |
| `view/session.rs` | `session.rs` | 重写会话编排 |
| `view/session.rs` | `reconnect.rs` | 复制重连及切线逻辑 |
| `view/session.rs` | `shutdown.rs` | 提取资源释放逻辑 |
| `view/control.rs` | `control.rs` | 复制后精简 |
| `view/decode.rs` | `decode.rs` | 复制后精简 |
| `view/stats.rs` | `stats.rs` | 复制后精简 |
| `view/session_trace.rs` | `session_trace.rs` | 复制后精简 |

## 九、实施顺序

建议分为五个阶段，每个阶段都可以独立验证。

### 第一阶段：建立独立模块

- 建立 `viewer_node` 目录和构建特性。
- 梳理外部模块对 `view` 的依赖。
- 隔离 Lobby 和原生 CLI 的 Viewer 入口。
- 定义 `ViewerOptions` 和统一入口。

### 第二阶段：打通首次连接

- 初始化运行时。
- 请求 Host 拨号计划。
- 创建端点并拨号。
- 完成桌面握手。
- 显示首帧并正常退出。

### 第三阶段：完善会话能力

- 输入控制。
- 音视频。
- 剪贴板。
- 工具栏、分辨率和多屏。
- 日志及状态上报。

### 第四阶段：完善异常恢复

- 首拨失败重试。
- 线路切换。
- 网络断开重连。
- Host 服务交接。
- 隐私屏重新授权。
- 各阶段提前关窗及资源回收。

### 第五阶段：切换 AIDesk 入口

- Desktop 和 CLI 全部切换到 `viewer_node`。
- 验证托管进程退出及 `@status` 上报。
- 验证新实现没有旧 `view/` 依赖。
- 更新 `docs/aidesk-runtime/viewer.md`。
- 验证原生 remote-control 原有构建不受影响。

---

**我的建议是优先重写流程编排，复制已经稳定的底层业务实现。**

这次重构最重要的验收标准是，开发人员打开 `viewer_node/mod.rs`，就能直接看懂一次远程桌面从启动、连接、握手、运行、重连到退出的完整过程。

以上方案已对照现有源码和文档分析，尚未修改代码。