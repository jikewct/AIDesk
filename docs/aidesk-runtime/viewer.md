# Viewer 连接流程与调试指南

AIDesk Desktop 和 CLI 的桌面构建统一使用 `viewer_node`。开发、打包和测试都使用 `desktop` 特性。未启用该特性的 Runtime 不包含查看器。原生 remote-control 独立构建仍使用 `view/`，参见[旧版流程备查](viewer-legacy.md)。

## AIDesk 独立入口

从仓库根目录运行 `cargo build -p aidesk-runtime --locked --features desktop`。[aidesk-rc 的 desktop 特性](../../aidesk-runtime/crates/aidesk-rc/Cargo.toml) 启用子模块的 `remote-control/viewer-node`，同时启用桌面和嵌入支持。[desktop_modules.rs](../../third_party/remote-control/apps/remote-control/src/desktop_modules.rs) 将平台窗口使用的 `crate::view` 绑定到 `viewer_node`，该构建不编译旧 `view/`，也不提供原生 CLI、大厅或预览窗口的 Viewer 启动入口。

Desktop 的 [SDK](../../sdk/aidesk-runtime/typescript/src/viewer.ts) 传入端点，Runtime 消费 `--managed` 并保留 stdin 监听父进程退出。CLI 先将设备码解析成端点。两者都在 [cli/view.rs](../../aidesk-runtime/src/cli/view.rs) 解析 [ViewerOptions](../../third_party/remote-control/apps/remote-control/src/viewer_node/options.rs)，通过 [RuntimeClient::view](../../aidesk-runtime/src/runtime/client/command.rs) 进入下列流程。

```mermaid
flowchart TD
    A["AIDesk Desktop"] --> B["SDK startViewer"]
    B --> C["__rc-view --managed"]
    D["CLI view 设备码"] --> E["device.get 解析端点"]
    C --> F["RuntimeClient::view"]
    E --> F
    F --> G["Viewer::before_run → run"]
    G --> H["before_connect → start_connect"]
    H --> I["prepare_presentation → wait_for_connect"]
    I --> J["after_connect → run_session"]
    J --> K["handshake → after_handshake"]
    K --> L["before_window_loop → wait_until_closed"]
    L --> M["after_session"]
```

| 阶段 | 具体行为 |
| --- | --- |
| [before_run → run → before_connect](../../third_party/remote-control/apps/remote-control/src/viewer_node/mod.rs) | 核对身份路径，打开会话日志，只通过本机 Host 回调请求 `dial`。保留显式直连地址，采用双方更严格的公共中转限制。 |
| [initialize_viewer](../../third_party/remote-control/apps/remote-control/src/viewer_node/prepare.rs) → [initialize_session_identity](../../third_party/remote-control/apps/remote-control/src/viewer_node/connect.rs) | 加载偏好，读取已有密钥，为本次临时公钥签发证明。独立进程持有运行时和端点。 |
| [start_connect → prepare_presentation → wait_for_connect → after_connect](../../third_party/remote-control/apps/remote-control/src/viewer_node/connect.rs) | 后台创建端点并首拨，主线程准备输入和解码。汇合后按能力构造 Hello。首拨失败由 `dial_initial_route` 判断是否重试，窗口提前关闭会取消拨号并回收当前端点。 |
| [before_handshake](../../third_party/remote-control/apps/remote-control/src/viewer_node/session.rs) → [handshake](../../third_party/remote-control/apps/remote-control/src/viewer_node/session/handshake.rs) → after_handshake | 建立共享状态，写入 Hello，启动接收任务，等待画面参数后接入渲染。Windows 已提前建窗，macOS 和 Linux 此时建窗。 |
| before_window_loop → [on_first_frame](../../third_party/remote-control/apps/remote-control/src/viewer_node/state.rs) | `@status connected` 表示握手后窗口就绪。实际呈现以 `@status first_frame` 为准，每个窗口只上报一次。 |
| [after_session](../../third_party/remote-control/apps/remote-control/src/viewer_node/session/shutdown.rs) | 关窗后停止输入和播放，唤醒并等待渲染线程，关闭活动连接和端点，最后退出运行时并排空日志。 |

### 依赖方向

`RuntimeClient` 负责组装会话。`embedded` 向外重新导出 `Viewer`、`ViewerOptions` 和 `ViewerDesktop`，`viewer_node` 内部不引用 `embedded` 或旧 `view/`。启用新实现时不编译旧的 `embedded::VIEWER` 全局上下文。

- [NodeRequest](../../third_party/remote-control/apps/remote-control/src/lib.rs) 是共享的本机 IPC 回调类型。`Viewer::before_run` 接收回调，首拨、刷新候选、探测直连和上报地址都使用本次会话传入的回调。请求失败时不会转向大厅。
- 画质和音频初始化显式接收身份文件同目录的 `quality.txt` 和 `audio.txt` 路径。Runtime 通过 `ViewerDesktop` 注入分屏命令、终端启动函数和停止信号。托管父进程监听和分离窗口授权管道互斥。

### 会话能力与窗口职责

| 能力 | 可控主窗口 | 只读主窗口 | 分离窗口 |
| --- | --- | --- | --- |
| 键鼠输入 | 支持 | 禁止 | 沿用启动权限 |
| 视频、画质 | 支持 | 支持 | 支持 |
| 音频播放、配置 | 支持 | 支持 | 由主窗口管理 |
| 双向剪贴板、手柄 | 支持 | 禁止 | 由主窗口管理 |
| 显示器 | 可选屏，可申请临时桌面分辨率 | 可选屏 | 固定到指定屏幕 ID |

- 窗口输入和[验证脚本](../../third_party/remote-control/apps/remote-control/src/viewer_node/script.rs)经过同一个 `CtrlTx`。只读模式仅放行观看所需的控制消息。画质和音频变更使用工具栏的配置接口，经过[控制写任务](../../third_party/remote-control/apps/remote-control/src/viewer_node/session/writer.rs)发送。临时分辨率请求在写流绑定且主机声明支持后发出，同一连接重复收到 `Info` 不会重复请求。
- 主窗口成功发送 Hello 后，`start_primary_services` 启动播放器和有权限的剪贴板服务。剪贴板在握手通过后绑定连接，提前收到的通知由 `PendingClip` 暂存。分离窗口通过 Runtime 的 `__rc-view` 启动，继承身份、显式地址与中转限制。
- SDK 从 stdout 读取 `@status`，普通诊断和每秒统计写入 stderr。等待批准、暂停和恢复按状态变化上报。会话日志保存在身份文件同级的 `logs/viewer/`，脚本日志只记录已识别的动作名。可用 `--viewer-log debug` 检查画面参数、设置写入、首帧耗时和退出清理。

### 异常恢复与退出

| 触发条件 | 行为 |
| --- | --- |
| QUIC 首拨失败 | 自动模式重新向 Host 请求 `dial` 并重试一次。普通仅中转模式失败后改用自动选路，指定中转测试保持限制。Host 拒绝和无效计划直接返回。 |
| 首次握手收到 `CLOSE_HANDOFF` | [handshake](../../third_party/remote-control/apps/remote-control/src/viewer_node/session/handshake.rs) 在同一轮 45 秒交接预算内刷新线路并重发 Hello，复用播放器和窗口准备结果。 |
| 切换线路、传输中断、主机静默或会话中交接 | [monitor_connection → reconnect → try_reconnect → resume_session](../../third_party/remote-control/apps/remote-control/src/viewer_node/session/reconnect.rs) 解绑旧读写任务，按最新计划拨号。普通恢复在 45 秒内发起尝试，普通仅中转模式持续失败 10 秒后可回到自动选路。用户指定的中转测试不自动切线。 |
| 分离窗口收到 `CLOSE_PRIVACY_REBIND` | 暂停画面，丢弃旧帧，等待父管道为目标屏幕发布更高版本的授权。握手中授权变更会撤销候选连接。只有授权仍有效且收到新画面参数时才恢复视频。 |
| 提前关窗或托管父进程退出 | `while_open` 取消首拨或握手。窗口运行期间先结束连接监督并等待任务退出，再由 `after_session` 清理播放、渲染和当前端点。主动取消不报告 `failed`。 |

恢复期间沿用会话密钥及已打开的窗口。重新绑定控制流时只保留可重复应用的配置，丢弃旧输入、剪贴板通知及一次性操作。`@status connected` 可以再次出现，`@status first_frame` 在同一窗口只上报一次。

### 状态与排障

Desktop 通过子进程 stdout 观察状态，stdin 只用于父进程存活检测。CLI 直接在命令进程内运行。两种入口都由本机 Host 提供线路，远端 Host 决定是否接受连接。

| 现象 | 检查位置 |
| --- | --- |
| 未收到 `connecting` | [RuntimeClient::view](../../aidesk-runtime/src/runtime/client/command.rs) 核对设备身份和本机 IPC。再查 [Viewer::before_connect](../../third_party/remote-control/apps/remote-control/src/viewer_node/mod.rs) 的 `dial_plan` 错误。 |
| 一直在连接 | 查 `Effective connection plan`、`Dial timing breakdown` 和 `Refreshed Host plan`，核对候选、直连限制和重试次数。`waiting` 表示等待远端批准。 |
| 已连接但没有画面 | [on_first_frame](../../third_party/remote-control/apps/remote-control/src/viewer_node/state.rs) 记录首帧耗时。检查关键帧代次、解码和呈现，以及 [spawn_watchdog](../../third_party/remote-control/apps/remote-control/src/viewer_node/control.rs) 的超时原因。 |
| 改了画质但没有生效 | [writer](../../third_party/remote-control/apps/remote-control/src/viewer_node/session/writer.rs) 的 `sent=true` 仅表示写入控制流。对照 `Host stream parameters updated` 与[实际呈现统计](../../third_party/remote-control/apps/remote-control/src/viewer_node/stats.rs)。 |
| 窗口暂停或退出 | `paused` 和 `resumed` 分别表示暂停、恢复。SDK 忽略 `route` 和 `first_frame`，以进程退出确定终态。查 `Session ended` 和 [SDK 的退出处理](../../sdk/aidesk-runtime/typescript/src/viewer.ts)。 |

### 独立入口验证

- 参数、身份、Host 错误和候选策略可运行 `cargo test -p aidesk-runtime --locked --features desktop --lib viewer_node`。
- 在具有第二块物理显示器的 macOS 上运行 `cargo test -p aidesk-runtime --locked --features desktop --test viewer_node -- --include-ignored --test-threads=1`。测试在隔离数据目录启动 Runtime Host 和回环 QUIC 测试端，验证拒绝路径、CLI 只读主窗口、Desktop 托管可控主窗口和 CLI 指定屏幕的可控窗口。测试使用固定 H.264 蓝色关键帧、静音 PCM24 和独立命名粘贴板，不采集本机屏幕或系统声音。脚本通过真实控制流验证键鼠、画质、音频、选屏及分辨率请求，测试端只检查消息，不向操作系统注入输入。
- [恢复回归](../../aidesk-runtime/tests/viewer_node.rs) 覆盖首个 QUIC 请求失败、拨号或握手期间关闭父管道、主机静默、两阶段服务交接、重连中关窗和隐私授权变更。线路回退测试使用本机不响应的中转端口，验证自动恢复直连。
- 独立验证原生默认入口可运行 `cargo check --manifest-path third_party/remote-control/Cargo.toml --locked -p remote-control --bin remote-control`。
