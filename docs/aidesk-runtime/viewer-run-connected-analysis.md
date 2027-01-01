# `run_connected` 源码解析

> 本文保留重构前的逐行源码快照。当前入口、窗口创建时机和资源归属见 [Viewer 连接流程](runtime-command-architecture.md#viewer-连接流程)。

本文依据 2026-12-31 的工作区源码，分析 `third_party/remote-control/apps/remote-control/src/view/session.rs` 的 L155–L1293。子模块 HEAD 为 `b5997931`，工作区存在未提交改动，因此以本文记录的源码快照为准。函数源码 SHA-256：`6229cd6678178775eb333410dfe646dc4eea4f7273ed4e0ceb65650eef106e0c`。

先解释整体结构，再提供所有源码行及逐条语句解读。跨多行的调用、类型和条件表达式合在一起说明；空行、原有注释和纯闭合括号保留在代码中。这里的分析没有修改 RC 子模块源码，也没有运行远程连接或开启窗口。

## 1. 它管理什么

`run_connected` 是一个同步的会话生命周期协调函数。进入时，首次 QUIC 连接已经建立，`run_core` 已经尝试打开双向控制流并发送 Hello；传来的 `first_stream` 仍可能是发送失败的结果。它接着处理首次应用层握手，准备窗口、输入与渲染，启动后台连接监督，等待窗口结束，再清理会话资源。

它不创建操作系统进程，不创建 Tokio runtime，也不是视频解码循环本身。它创建/调度同进程的线程和任务，并协调其他模块完成这些工作。

| 阶段 | 当前源码 | 主要职责 |
|---|---|---|
| 准备公共通道和 writer | L167–L367 | 输入排队、配置转发、鼠标节流、写流绑定/解绑 |
| 建立共享状态和配置连接 | L369–L439 | Shared、能力更新、线路设置、音频/帧队列 |
| 首次应用握手和可能的交接重试 | L441–L649 | 启动接收，等待 Info 或可展示的占位状态 |
| 创建/显示窗口，启动渲染 | L651–L717 | 冷启动窗口或复用早期窗口，连接渲染资源 |
| 启动持续运行任务 | L718–L1246 | Ping、统计、控制能力变化、切线、断线重连 |
| 脚本与窗口等待 | L1247–L1259 | 可选脚本，运行或等待 UI 消息循环 |
| 正常清理 | L1260–L1293 | 停止输入/视频/播放，关闭窗口及最终端点 |

## 2. 窗口与哪个进程、哪个 runtime 在一起

必须区分 `aidesk-runtime` 可执行文件、Host 进程，以及 `tokio::runtime::Runtime`。同一个可执行文件可以用不同子命令运行出多个进程；一个 Tokio runtime 只是某个进程里的异步执行器。

当前 CLI 命令 `aidesk-runtime view <设备码>` 的关系是：

```mermaid
flowchart LR
    subgraph P1[本机 Host 进程]
        H[RuntimeApi 与 RC 节点]
        I[本机 IPC 监听]
        I --> H
    end
    subgraph P2[view 命令所在进程]
        C[RuntimeClient]
        V[Viewer 窗口与当前线程]
        T[Viewer Tokio runtime]
        R[渲染线程]
        C --> V
        V <--> T
        T --> R
        R --> V
    end
    C <-->|本机 IPC：路由与节点命令| I
    T <-->|QUIC：桌面控制、视频、音频等| REM[远端 RC 节点]
```

- 与调用 `EmbeddedView::run` 的 CLI 是同一个进程；`run_connected` 没有 `Command::spawn`、`CreateProcess` 一类创建进程的调用。
- 与通过 `RuntimeClient` 连接的本机 Host 是不同进程。代码中的 `rt` 不属于这个 Host。
- CLI 解析设备码时创建的 Tokio runtime 已在 `RemoteContext::resolve` 中销毁。独立 Viewer 由 `run_core` 创建新的、两个工作线程的 Tokio runtime，然后借用给 `run_connected`。
- GUI 事件循环不是运行在 Tokio Future 里面。普通独立 Viewer 当前线程负责 UI；Tokio 工作线程负责异步网络/定时器；渲染另外有 OS 线程。
- Windows 大厅内嵌启动是另一条路径：可借用大厅的 runtime，并拥有独立的 `viewer-window` UI 线程；这些仍在调用方同一进程内。
- 如果调用的是 `RemoteService::open_view`，父调用方会先启动 `__rc-view --managed` 子进程。进程边界在这个外部启动层，不在 `run_connected`；窗口属于那个子进程。

## 3. 什么时候真正打开窗口

### 普通 CLI 独立 Viewer

```text
QUIC 已连上（run_core）
  → 发送 Hello（run_core）
  → run_connected 启动控制读/视频接收/单向流分发
  → 等待 Info，或收到可展示的暂停/阻塞提示
  → L667（Windows）/ L673（非 Windows）创建窗口
  → 启动或接入渲染线程
  → 后台监督任务开始运行
  → L1256/L1259 运行 UI 事件循环
```

窗口创建与第一帧呈现是两个时点。`Info` 提供尺寸、编码器等视频参数，完整视频帧稍后可能才到达。暂停或阻塞状态下，会用 `1280×720` 和空编码器先显示状态窗口，甚至暂时没有视频。单纯 `Waiting`（等待远端用户确认）不会直接走占位就绪条件，主要作用是把参数等待从 18 秒放宽到 55 秒。

Windows 普通路径在 L667 调用 `window::create`，其内部 `open_on_ui(..., show=true)` 请求显示。macOS 在 L673 进入平台实现，要求主线程，并通常调用 `makeKeyAndOrderFront`。隐藏/老板键/启动最小化等偏好可能让已创建的窗口暂不显示；因此“调用创建”“请求显示”“肉眼看到”“第一帧呈现”应分开理解。

### Windows 的早期窗口路径

`connection::run_windows(a, Some(LobbyLaunch))` 会在网络建连同时调用 `window::create_instance(..., show=false)`。这个函数启动同进程的 `viewer-window` 线程，创建隐藏的原生窗口并运行消息循环。`run_connected` 接到 `early=Some(...)` 后：

1. 复用已有输入队列和时间原点，避免连接前输入的时间判断失真。
2. 首次握手就绪，在 L658 等待窗口创建结果，在 L662 调用 `view.reveal()` 请求显示。
3. 将早期渲染资源接入共享帧队列。
4. L1254 等待窗口线程结束，不再在当前线程另开一套 UI 循环。

当前普通 CLI 的 `run_windows(a, None)` 不会提前创建这个窗口。

## 4. 整个远程会话的流程

```mermaid
flowchart TD
    A[接手首次 QUIC 连接与 Hello 结果] --> B[启动控制读、视频接收、单向流分发]
    B --> C{首次握手结果}
    C -->|Info 或可展示的暂停/阻塞状态| D[绑定 writer 与剪贴板]
    C -->|服务交接| E[刷新路由并重拨]
    E --> B
    C -->|明确拒绝或其他失败| X[返回错误]
    D --> W[创建/显示窗口并启动渲染]
    W --> F[UI 循环与后台任务并发运行]
    F -->|能力变化| G[当前控制流发送编码切换]
    G --> F
    F -->|主动切线或可恢复断线| H[解绑旧写流、停止旧连接接收任务]
    H --> J[刷新路由、拨号、发送新 Hello]
    J --> K{参数与授权是否就绪}
    K -->|是| L[提交新连接、绑定 writer、替换看门狗]
    L --> F
    K -->|可重试| J
    K -->|明确拒绝或尝试耗尽| Q[提示并请求关闭窗口]
    F -->|用户关闭| Z[窗口循环结束]
    Q --> Z
    Z --> N[停止帧队列与播放、请求释放按键]
    N --> O[等待渲染/播放、关闭分屏和最终连接端点]
```

远端采集、编码和鉴权不在这个函数实现。本函数发出 Hello，并通过控制读任务得到远端确认、画面参数、暂停/锁屏提示等；video_rx 接收视频，渲染线程完成解码/显示链路。QUIC 连上、应用会话接纳、收到完整帧、真正呈现第一帧是不同阶段。

## 5. 会话中的消息与数据走向

```text
本地窗口键鼠/手柄输入
  → CtrlTx / StampedMsg 公共队列
  → 跨重连 writer（合并、过滤、鼠标节流）
  → 当前 QUIC 双向控制流发送端
  → 远端

画质/音频设置
  → plain_tx
  → plain_rx 转发任务
  → 同一个 CtrlTx 公共队列
  → writer

video_rx 产生 NeedKey 等本连接专属请求
  → conn_ctrl_tx
  → 绑定该连接的 writer 专属队列
  → 当前连接（不能带到下一连接）

远端双向控制流接收端
  → spawn_ctrl_read
  → 更新 Shared、窗口状态、能力和 Info 通道

远端视频数据报/相关单向流事件
  → video_rx + uni_demux
  → FrameQueue
  → 渲染线程
  → 原生窗口

远端音频
  → 接收/分发任务
  → 有界音频队列
  → 播放工作线程（主窗口）
```

QUIC 单向流分发还处理剪贴板等数据。FrameQueue 与输入 channel 都是本进程对象，不是 Host IPC。Arc 克隆共享句柄，不会复制网络连接、窗口或图像队列。

## 6. 哪些资源跨重连，哪些随连接重建

| 资源 | 跨重连复用 | 说明 |
|---|---|---|
| 原生窗口与 WindowState | 是 | 重连不创建替代窗口；等待、暂停、恢复都更新原窗口 |
| Shared 与 FrameQueue | 是 | 保存当前连接/端点、状态、最新画面队列 |
| 公共输入队列与 writer 任务 | 是 | 解绑旧流、绑定新流；旧输入丢弃，适用的设置保留 |
| 渲染线程 | 是 | 继续消费同一帧队列 |
| 音频播放器 | 是 | 重连成功 request_reset，不重复启动播放器 |
| 剪贴板服务对象 | 是 | 连接绑定在每次重连时断开/重绑 |
| Ping、统计任务 | 是 | 基于共享状态工作，重连期间暂停 Ping |
| QUIC Connection | 否 | 每次拨号得到新连接 |
| 端点租约 | 视情况 | 切线/路由变化可替换；同线路重连可能复用 |
| 控制流 send/recv | 否 | 新连接重新 open_bi 和发送 Hello |
| 控制读、video_rx、uni_demux | 否 | 旧任务取消，新连接生成新任务 |
| 锁定键能力/DPI、NeedKey 队列 | 否 | 与对应连接绑定，防止旧状态污染新连接 |
| FirstVideo 与看门狗 | 否 | 每次接纳新连接重新跟踪首帧/静默 |

## 7. 重连分类与关键时间

| 条件 | 行为 |
|---|---|
| 当前解码能力下降 | 发送 SetCodec，在原连接协商，不直接重拨 |
| 用户切换“只走中转/自动” | 取消旧接收任务、重建适用端点、发送新 Hello，窗口保留 |
| 网络丢失/看门狗确认静默 | 若关闭原因允许，则进入 Lost 重连 |
| 远端服务交接 | 进入 Handoff 重连，给远端初始化时间 |
| 分屏隐私重新授权 | 等固定屏幕的新授权版本，未确认前不生产新画面 |
| 远端明确拒绝、目标屏幕消失、用户关窗 | 按关闭分类终止，不无条件重连 |

- Info 等待：普通 18 秒，等待远端用户确认时 55 秒。
- 初次握手期间交接：共享 45 秒预算。
- 正常运行后重连：`REJOIN_FOR = 45 秒`；Lost 的退避约为 0、0.5、1、2、2…秒，Handoff 为 0.25、0.5、1、2、2…秒。
- 单次重拨传入 5 秒限制；重连 open_bi 另设 5 秒超时。
- 未固定测试中继时，relay-only 失败超过 10 秒可回退自动模式。
- Ping 每 200ms；看门狗每 250ms 检查，控制消息静默阈值为 6 秒。
- 首个完整视频帧还由 FirstVideo/看门狗单独监控，超限提示 10 秒；暂停/阻塞等状态会影响其期限计算。

这里的 45 秒是循环检查/调度预算，不是包住所有内部操作的硬 timeout。单轮拨号、Hello 写入和 Info 等待可能跨过该时间点；不能把它理解为整个函数严格在 45 秒内返回。Privacy 等待新授权的路径还特意不受普通重连预算限制。

## 8. 阅读逐行代码需要的 Rust 概念

- `rt.spawn(async move { ... })`：将一个拥有捕获值的 Future 调度到同进程 runtime；不是创建新进程，也不保证专用 OS 线程。
- `spawn_blocking` / `std::thread::spawn`：同进程阻塞线程或显式 OS 线程，用于音频、渲染等。
- `rt.block_on(...)`：当前同步线程等待异步操作，runtime 工作线程仍处理其他任务。
- `Arc::clone`、`Connection::clone`、channel sender 的 clone：共享句柄，通常不复制底层资源。
- `Mutex` 保护复合共享数据；AtomicBool/U8 等用于跨线程状态。Acquire/Release 建立相应内存可见性，SeqCst 更强，Relaxed 只保证该原子访问本身的原子性。这里不对每次出现重复展开内存模型。
- `Option::take()`：将值取出，把原位置变为 None；用于只移交一次的接收端、首轮结果或资源。
- `AbortHandle::abort()`：请求取消异步任务，不等于已同步等到任务退出。隐私画面切换处还会 await 旧视频任务，防止旧画面再次入队。
- `tokio::select! { biased; ... }`：同轮多个分支已就绪时按书写顺序选择；不是抢占式实时优先级。
- `let _ = ...`：显式忽略返回值；不是保证该操作成功。
- `?` / `bail!`：可提前返回 Err。L1260 起的正常收尾不会自动在所有提前返回路径执行；外层 run_core 还有端点回收，runtime 所有者负责最终释放。不能把本函数当作“任意错误都统一经过末尾清理”。
- `Result<()>` 没有承载全部后台失败。有些故障经状态/工具栏展示并触发关窗，最终仍走到 Ok(())；有些早期初始化错误则直接返回 Err。

## 9. 源码逐行解读

下面所有 `/* Lxxxx */` 对应原文件行号；`解读 Lx–Ly` 解释紧随其后的语句或跨行表达式。没有再给空行和纯闭合括号重复解释；原有注释照录。源码为分析快照，不是要替换原文件的实现。

### 9.1 函数签名与入参（L155–L166）

```rust
// 解读 L155：接手首次 QUIC 连接和 Hello 结果，管理整个窗口会话；同步函数，不创建进程，也不创建 Tokio runtime。
/* L0155 */ pub(super) fn run_connected(
// 解读 L156：rt 是借用的 Viewer 运行时，负责网络、定时器及异步任务；本函数无权直接销毁它。
/* L0156 */     rt: &tokio::runtime::Runtime,
// 解读 L157：a 借用启动参数。异步任务不能长期借用它，所以后面会复制参数和克隆 Arc。
/* L0157 */     a: &ViewArgs,
// 解读 L158：route 按值移入并允许修改，持有当前连接策略、端点和端点租约；后台重连任务稍后接管其所有权。
/* L0158 */     mut route: Route,
// 解读 L159：initial_conn 是首次拨号取得的连接引用。
/* L0159 */     initial_conn: &Connection,
// 解读 L160：initial_dial 携带启动时间、拨号耗时、路径和候选尝试等统计。
/* L0160 */     initial_dial: InitialDial,
// 解读 L161：first_stream 是 HelloStreams，即 Result<(SendStream, RecvStream, Instant), String>；QUIC 成功而 Hello 失败也能进入这里处理。
/* L0161 */     first_stream: HelloStreams,
// 解读 L162：caps 是已探测的初始能力位掩码，后面会转换成可动态更新的 watch 通道。
/* L0162 */     caps: u8,
// 解读 L163：仅 Windows：early 可携带此前已创建的窗口、输入队列和早期渲染资源；普通 CLI 路径为 None。
/* L0163 */     #[cfg(windows)] early: Option<super::connection::EarlyWindow>,
// 解读 L164：仅 Windows：initial_gpu 携带早期选择的 GPU 或待完成的 GPU 探测工作。
/* L0164 */     #[cfg(windows)] initial_gpu: super::connection::InitialGpu,
// 解读 L165：仅 Windows：precompile 携带着色器预编译线程句柄，冷启动渲染路径使用它。
/* L0165 */     #[cfg(windows)] precompile: Option<std::thread::JoinHandle<()>>,
// 解读 L166：函数返回 Result<()>，成功表示同步执行路径完成，? 可提前返回错误。
/* L0166 */ ) -> Result<()> {
```

### 9.2 Windows WLAN 生命周期（L167–L179）

```rust
/* L0167 */     // 只要会话还持有 keep，工作线程就会保持 WLAN 低延迟模式。函数返回时发送端释放，
/* L0168 */     // 接收端随即结束等待，在工作线程上恢复原模式。
// 解读 L169–L170：以下生命周期保护仅在 Windows 编译；保存发送端的局部变量直到函数退出。
/* L0169 */     #[cfg(windows)]
/* L0170 */     let _wlan_lifetime = {
// 解读 L171：建立标准库同步通道；它用于控制线程寿命，不是远程网络通道。
/* L0171 */         let (keep, done) = std::sync::mpsc::channel::<()>();
// 解读 L172：启动同进程的 viewer-wlan OS 线程，worker 包装日志上下文；spawn 失败通过 ? 返回。
/* L0172 */         std::thread::Builder::new().name("viewer-wlan".into()).spawn(crate::session_log::worker(move || {
// 解读 L173：尝试进入无线网卡低延迟模式；得到的 RAII 守卫 _mode 在该线程中保留。
/* L0173 */             if let Some(_mode) = crate::wlan::LowLatency::enter() {
// 解读 L174–L176：阻塞等待信号；本函数释放 keep 后，recv 因通道关闭返回，_mode 随后析构，恢复无线设置。
/* L0174 */                 // Drop disables streaming mode here, never on the render thread.
/* L0175 */                 let _ = done.recv();
/* L0176 */             }
// 解读 L177–L179：保留 JoinHandle 以外的通道发送端 keep 作为作用域返回值；这里没有 join WLAN 线程，函数返回只是触发它结束等待。
/* L0177 */         }))?;
/* L0178 */         keep
/* L0179 */     };
```

### 9.3 连接句柄与日志（L180–L187）

```rust
// 解读 L180：clone 连接句柄，得到本函数可移动/替换的 conn；不会再拨一次号，也不复制一条底层连接。
/* L0180 */     let mut conn = initial_conn.clone();
// 解读 L181–L184：若配置光标导出目录，创建目录并注册到窗口模块；目录创建失败提前返回错误。
/* L0181 */     if let Some(dir) = &a.cursor_dump {
/* L0182 */         std::fs::create_dir_all(dir)?;
/* L0183 */         window::set_cursor_dump(dir.clone());
/* L0184 */     }
// 解读 L185：读取当前选择的网络路径种类、地址和 RTT；该路径后续仍可能迁移。
/* L0185 */     let (k, addr, rtt) = net::selected_path(&conn);
// 解读 L186：记录自整个启动起点至当前的耗时和当前路径，不是首帧显示耗时。
/* L0186 */     log!("connected in {} ms via {} {addr} (rtt {rtt:.0} ms)", initial_dial.t_start.elapsed().as_millis(), net::path_label(k));
/* L0187 */
```

### 9.4 输入时间原点及公共控制队列（L188–L206）

```rust
/* L0188 */     // 早期窗口可能已经产生输入，必须连同原时间基准一起接管队列，才能正确判断事件是否过期。
// 解读 L189–L191：Windows 若已有早期窗口，接管它原来的输入时间基准、发送端、接收端及窗口/渲染资源。
/* L0189 */     #[cfg(windows)]
/* L0190 */     let (input_epoch, stamped_tx, mut ctrl_rx, early) = match early {
/* L0191 */         Some(e) => (e.epoch, e.tx, e.rx, Some((e.window, e.state, e.render))),
// 解读 L192–L196：Windows 无早期窗口时，创建新的无界输入通道并以当前时间为输入时间原点。
/* L0192 */         None => {
/* L0193 */             let (tx, rx) = mpsc::unbounded_channel();
/* L0194 */             (Instant::now(), tx, rx, None)
/* L0195 */         }
/* L0196 */     };
// 解读 L197–L200：非 Windows 直接创建输入时间原点和 StampedMsg 无界通道。
/* L0197 */     #[cfg(not(windows))]
/* L0198 */     let input_epoch = Instant::now();
/* L0199 */     #[cfg(not(windows))]
/* L0200 */     let (stamped_tx, mut ctrl_rx) = mpsc::unbounded_channel::<StampedMsg>();
// 解读 L201：包装输入发送端为 CtrlTx，加入滚动方向配置和时间戳基准，供窗口、配置及后台任务共用。
/* L0201 */     let ctrl_tx = CtrlTx::with_scroll(stamped_tx, input_epoch, crate::quality::current().invert_scroll_flag());
// 解读 L202：克隆发送句柄供普通配置消息转发任务使用；clone 共享同一个队列。
/* L0202 */     let plain_ctrl = ctrl_tx.clone();
// 解读 L203–L206：macOS 提前创建播放控制信号，并克隆一份供音频配置变化通知使用；初始化失败返回错误。
/* L0203 */     #[cfg(target_os = "macos")]
/* L0204 */     let playback = Arc::new(PlaybackSignal::new()?);
/* L0205 */     #[cfg(target_os = "macos")]
/* L0206 */     let config_wake = playback.clone();
```

### 9.5 普通设置消息转发（L207–L219）

```rust
/* L0207 */     // 画质和音频配置通过 plain_tx 发送普通消息，再由转发任务汇入窗口输入共用的控制队列。
// 解读 L208：创建不带窗口输入时间戳的 Msg 配置通道 plain_tx/plain_rx。
/* L0208 */     let (plain_tx, mut plain_rx) = mpsc::unbounded_channel::<Msg>();
// 解读 L209–L210：在传入的 runtime 上启动异步任务，持续接收普通配置消息；spawn 是任务调度，不是新进程。
/* L0209 */     rt.spawn(crate::session_log::task(async move {
/* L0210 */         while let Some(m) = plain_rx.recv().await {
// 解读 L211–L214：macOS 遇到音频配置消息先唤醒播放器配置处理。
/* L0211 */             #[cfg(target_os = "macos")]
/* L0212 */             if matches!(m, Msg::Audio(_)) {
/* L0213 */                 config_wake.notify();
/* L0214 */             }
// 解读 L215–L219：通过 send_plain 汇入公共控制队列；若下游已关闭就退出转发任务。
/* L0215 */             if plain_ctrl.send_plain(m).is_err() {
/* L0216 */                 break;
/* L0217 */             }
/* L0218 */         }
/* L0219 */     }));
```

### 9.6 跨重连 writer：绑定和解绑（L220–L283）

```rust
/* L0220 */     // writer_tx 只负责切换写入目标。Some 交付新控制流、锁定键能力和该连接专用的消息队列，
/* L0221 */     // None 解除绑定，发送端全部释放才结束写任务。断线期间共享队列仍可接收设置变更。
// 解读 L222：创建 writer 控制通道：Some((写流, 锁定键能力接收端, 本连接消息接收端)) 表示绑定；None 表示解绑；通道关闭表示结束 writer。
/* L0222 */     let (writer_tx, mut writer_rx) = mpsc::unbounded_channel::<Option<(SendStream, watch::Receiver<u8>, mpsc::UnboundedReceiver<Msg>)>>();
// 解读 L223：启动一个跨重连保留的控制写任务；以后更换 QUIC 写流时复用这个任务。
/* L0223 */     rt.spawn(crate::session_log::task(async move {
// 解读 L224–L229：MousePacer 合并高频鼠标移动；注释给出的目标约 125 Hz，空闲后的首次移动及点击前刷新优先，不等于所有输入固定 125 Hz。
/* L0224 */         // Coalesce high-polling-rate mouse moves (e.g. 500–1000 Hz gaming mice)
/* L0225 */         // to ~125 Hz during continuous motion while sending the first move
/* L0226 */         // after idle immediately (0 ms) and flushing any pending move right
/* L0227 */         // before clicks, keys, or wheels. Prevents both half-duplex Wi-Fi
/* L0228 */         // uplink floods and Windows 11 Explorer/WebView2 drag stutter.
/* L0229 */         let mut pacer = MousePacer::default();
// 解读 L230：current 保存当前写流及其连接专属消息队列；初始没有绑定写流。
/* L0230 */         let mut current: Option<(SendStream, Option<mpsc::UnboundedReceiver<Msg>>)> = None;
// 解读 L231：active_lock_keys 保存当前连接的锁定键同步能力订阅。
/* L0231 */         let mut active_lock_keys: Option<watch::Receiver<u8>> = None;
// 解读 L232：carried 暂存断线时仍要保留的持久配置，不保留过时键鼠事件。
/* L0232 */         let mut carried: Vec<StampedMsg> = Vec::with_capacity(8);
// 解读 L233：batch 是复用的消息批次缓冲区。
/* L0233 */         let mut batch: Vec<StampedMsg> = Vec::with_capacity(16);
// 解读 L234：wire 是复用的编码字节缓冲区；初始容量不代表协议长度上限。
/* L0234 */         let mut wire: Vec<u8> = Vec::with_capacity(256);
/* L0235 */         // 多个分支同时就绪时按顺序处理，先切换连接，再处理能力和连接专属消息，最后处理窗口输入。
/* L0236 */         // carried 暂存断线时保留的设置，batch 和 wire 分别复用消息批次与编码缓冲区。
// 解读 L237–L239：无限循环中 biased select 按源码分支顺序处理同时就绪的事件；前面的连接切换优先于窗口输入。
/* L0237 */         loop {
/* L0238 */             tokio::select! {
/* L0239 */                 biased;
// 解读 L240–L241：收到新的写流及该连接对应的能力/消息接收端，进入重新绑定流程。
/* L0240 */                 w = writer_rx.recv() => match w {
/* L0241 */                     Some(Some((mut stream, mut lock_keys, mut conn_ctrl_rx))) => {
// 解读 L242–L243：先禁用旧锁定键能力并清空鼠标节流状态，防止上次连接状态泄漏。
/* L0242 */                         set_lock_keys_supported(0);
/* L0243 */                         pacer = MousePacer::default();
// 解读 L244–L245：提高控制流的 QUIC 流优先级；这是同一连接内的流调度优先级，设置失败被忽略。
/* L0244 */                         // Prioritize input/control ahead of audio and clipboard streams.
/* L0245 */                         let _ = stream.set_priority(100);
// 解读 L246–L252：清理公共队列里连接前积累的过期输入和连接临时消息，保留设置。Windows 同时重置指针状态。
/* L0246 */                         // Drop queued pre-connect inputs and stale ephemeral messages from the
/* L0247 */                         // shared channel while preserving persistent control messages and this
/* L0248 */                         // connection's own NeedKey(epoch=1) from `conn_ctrl_rx`.
/* L0249 */                         #[cfg(windows)]
/* L0250 */                         window::reset_pointer_and_drain(|| drain_stale_inputs_for_reconnect(&mut ctrl_rx, &mut batch));
/* L0251 */                         #[cfg(not(windows))]
/* L0252 */                         drain_stale_inputs_for_reconnect(&mut ctrl_rx, &mut batch);
// 解读 L253–L255：取出新连接专用消息队列已到达的消息，加入本批发送；例如关键帧请求必须属于这条连接。
/* L0253 */                         while let Ok(m) = conn_ctrl_rx.try_recv() {
/* L0254 */                             batch.push(StampedMsg::plain(m));
/* L0255 */                         }
// 解读 L256–L258：若有保留配置或待发消息，清空编码缓冲，将 carried 与 batch 按序编码并从向量中移出。
/* L0256 */                         if !carried.is_empty() || !batch.is_empty() {
/* L0257 */                             wire.clear();
/* L0258 */                             encode_stamped_batch(&mut wire, carried.drain(..).chain(batch.drain(..)));
// 解读 L259–L263：写入失败则解除当前写流和能力订阅，继续外层 writer 循环；这里不直接执行重拨。
/* L0259 */                             if stream.write_all(&wire).await.is_err() {
/* L0260 */                                 current = None;
/* L0261 */                                 active_lock_keys = None;
/* L0262 */                                 continue;
/* L0263 */                             }
/* L0264 */                         }
// 解读 L265：绑定新的写流和连接消息队列，以后公共输入可以发往它。
/* L0265 */                         current = Some((stream, Some(conn_ctrl_rx)));
// 解读 L266–L267：立即发布新连接的锁定键能力，并保存订阅以跟踪后续变更。
/* L0266 */                         set_lock_keys_supported(*lock_keys.borrow_and_update());
/* L0267 */                         active_lock_keys = Some(lock_keys);
/* L0268 */                     }
// 解读 L269–L273：收到显式解绑命令时，清空锁定键能力、鼠标节流器及当前写流。
/* L0269 */                     Some(None) => {
/* L0270 */                         set_lock_keys_supported(0);
/* L0271 */                         active_lock_keys = None;
/* L0272 */                         pacer = MousePacer::default();
/* L0273 */                         current = None;
// 解读 L274–L280：清理旧队列并把应保留的配置放入 carried；旧连接消息接收端随 current 释放，旧 NeedKey 不会写到新连接。
/* L0274 */                         // Flush old-connection inputs and stale ephemeral messages while keeping
/* L0275 */                         // persistent settings; dropping `current` immediately drops the old
/* L0276 */                         // connection's `conn_ctrl_rx` so its in-flight NeedKey can never
/* L0277 */                         // leak onto a subsequent connection.
/* L0278 */                         let mut drained = Vec::new();
/* L0279 */                         drain_stale_inputs_for_reconnect(&mut ctrl_rx, &mut drained);
/* L0280 */                         carried.extend(drained);
/* L0281 */                     }
// 解读 L282：writer_tx 的所有发送端均已释放，结束控制写任务。
/* L0282 */                     None => break,
/* L0283 */                 },
```

### 9.7 writer：能力更新与连接专属消息（L284–L319）

```rust
// 解读 L284–L286：仅在有当前写流且有能力订阅时，等待锁定键能力变更；expect 的前提由 select 分支条件保证。
/* L0284 */                 changed = async {
/* L0285 */                     active_lock_keys.as_mut().expect("guarded").changed().await
/* L0286 */                 }, if current.is_some() && active_lock_keys.is_some() => {
// 解读 L287–L288：能力更新后，读取并标记该版本已观察，再更新窗口的锁定键支持。
/* L0287 */                     if changed.is_ok() {
/* L0288 */                         set_lock_keys_supported(*active_lock_keys.as_mut().unwrap().borrow_and_update());
// 解读 L289–L292：能力发送端关闭时禁用锁定键同步并移除该订阅，但不因此主动重拨。
/* L0289 */                     } else {
/* L0290 */                         set_lock_keys_supported(0);
/* L0291 */                         active_lock_keys = None;
/* L0292 */                     }
/* L0293 */                 }
// 解读 L294–L296：有当前连接专属队列时，等待它的消息；该队列承载 NeedKey 等不能跨连接转发的请求。
/* L0294 */                 m = async {
/* L0295 */                     current.as_mut().expect("guarded").1.as_mut().expect("guarded").recv().await
/* L0296 */                 }, if current.as_ref().is_some_and(|(_, rx)| rx.is_some()) => {
// 解读 L297–L302：专属队列关闭就把该接收端设为 None，避免 select 持续读到 None 而空转。
/* L0297 */                     let Some(first) = m else {
/* L0298 */                         if let Some((_, rx)) = current.as_mut() {
/* L0299 */                             *rx = None;
/* L0300 */                         }
/* L0301 */                         continue;
/* L0302 */                     };
// 解读 L303–L309：将首条及队列里当前可取的其他专属消息收集成批，并包装成普通无输入时间戳消息。
/* L0303 */                     batch.clear();
/* L0304 */                     batch.push(StampedMsg::plain(first));
/* L0305 */                     if let Some((_, Some(rx))) = current.as_mut() {
/* L0306 */                         while let Ok(next) = rx.try_recv() {
/* L0307 */                             batch.push(StampedMsg::plain(next));
/* L0308 */                         }
/* L0309 */                     }
// 解读 L310–L312：取当前写流，复用 wire 编码本批；batch.drain(..) 消费本批元素但保留容量。
/* L0310 */                     let (s, _) = current.as_mut().expect("guarded");
/* L0311 */                     wire.clear();
/* L0312 */                     encode_stamped_batch(&mut wire, batch.drain(..));
// 解读 L313–L318：专属消息写入失败，禁用能力、解绑写流并重置鼠标节流器。
/* L0313 */                     if s.write_all(&wire).await.is_err() {
/* L0314 */                         set_lock_keys_supported(0);
/* L0315 */                         active_lock_keys = None;
/* L0316 */                         current = None;
/* L0317 */                         pacer = MousePacer::default();
/* L0318 */                     }
/* L0319 */                 }
```

### 9.8 writer：公共输入和鼠标节流（L320–L368）

```rust
// 解读 L320–L321：仅连接已绑定时读取公共控制队列；发送端全部关闭则退出 writer。
/* L0320 */                 m = ctrl_rx.recv(), if current.is_some() => {
/* L0321 */                     let Some(first) = m else { break };
// 解读 L322–L326：取出第一条后尽量收集当前可用消息，一批处理，减少逐消息写入。
/* L0322 */                     batch.clear();
/* L0323 */                     batch.push(first);
/* L0324 */                     while let Ok(next) = ctrl_rx.try_recv() {
/* L0325 */                         batch.push(next);
/* L0326 */                     }
// 解读 L327：计算相对 input_epoch 的毫秒数，供判定输入是否过期或被模式切换淘汰。
/* L0327 */                     let now = input_epoch.elapsed().as_millis() as u64;
// 解读 L328：丢弃 pacer 中已不适用于当前鼠标模式的待发移动。
/* L0328 */                     pacer.discard_stale(|t| window::game_mouse::accepts_motion(false, t, now));
// 解读 L329–L334：过滤本批：锁定键消息必须有当前支持位；绝对/相对鼠标移动分别检查有效性；其他消息保留。
/* L0329 */                     batch.retain(|p| match p.msg {
/* L0330 */                         Msg::LockKeys { valid, .. } => valid & local().lock_keys_supported.load(Ordering::Acquire) != 0,
/* L0331 */                         Msg::MouseMove { .. } => window::game_mouse::accepts_motion(false, p.tick_ms, now),
/* L0332 */                         Msg::MouseDelta { .. } => window::game_mouse::accepts_motion(true, p.tick_ms, now),
/* L0333 */                         _ => true,
/* L0334 */                     });
// 解读 L335：过滤后为空则直接等待下一次事件。
/* L0335 */                     if batch.is_empty() { continue; }
// 解读 L336：进一步合并可合并输入，例如相邻鼠标移动和适用的滚轮消息。
/* L0336 */                     coalesce_ctrl(&mut batch);
// 解读 L337：让鼠标节流器调整本批，可能暂存移动留待定时刷新。
/* L0337 */                     pacer.pace(&mut batch, Instant::now());
// 解读 L338：若本批全被延后，则无需进行空写入。
/* L0338 */                     if batch.is_empty() { continue; }
// 解读 L339–L341：取得当前写流，将剩余消息编码到复用缓冲区。
/* L0339 */                     let (s, _) = current.as_mut().expect("guarded by if current.is_some()");
/* L0340 */                     wire.clear();
/* L0341 */                     encode_stamped_batch(&mut wire, batch.drain(..));
// 解读 L342–L347：发送失败则禁用锁定键支持、移除绑定、清空节流状态；重连由另一任务管理。
/* L0342 */                     if s.write_all(&wire).await.is_err() {
/* L0343 */                         set_lock_keys_supported(0);
/* L0344 */                         active_lock_keys = None;
/* L0345 */                         current = None;
/* L0346 */                         pacer = MousePacer::default();
/* L0347 */                     }
/* L0348 */                 }
// 解读 L349–L351：只有 pacer 存在待发截止时间时才启用该分支，等待延后鼠标移动的发送时机。
/* L0349 */                 _ = async {
/* L0350 */                     tokio::time::sleep_until(pacer.deadline().expect("pending move").into()).await;
/* L0351 */                 }, if pacer.deadline().is_some() => {
// 解读 L352：计时到达后再检查积压鼠标事件是否已经失效。
/* L0352 */                     pacer.discard_stale(|t| window::game_mouse::accepts_motion(false, t, input_epoch.elapsed().as_millis() as u64));
// 解读 L353–L355：节流器有可刷新的移动且当前写流仍存在时才发送，断线不把鼠标事件缓存到下一连接。
/* L0353 */                     if let Some(m) = pacer.flush(Instant::now())
/* L0354 */                         && let Some((s, _)) = current.as_mut()
/* L0355 */                     {
// 解读 L356–L357：为单条移动复用编码缓冲并编码。
/* L0356 */                         wire.clear();
/* L0357 */                         encode_stamped_batch(&mut wire, std::iter::once(m));
// 解读 L358–L361：写失败后清空 current 并禁用锁定键；此分支没有像前面分支那样同时清空 active_lock_keys，后续 current 条件会阻止其被轮询。
/* L0358 */                         if s.write_all(&wire).await.is_err() {
/* L0359 */                             set_lock_keys_supported(0);
/* L0360 */                             current = None;
/* L0361 */                         }
/* L0362 */                     }
/* L0363 */                 }
/* L0364 */             }
/* L0365 */         }
// 解读 L366–L367：writer 结束时统一禁用锁定键同步。任务 JoinHandle 未保存，后续 runtime 结束时也会取消尚存任务。
/* L0366 */         set_lock_keys_supported(0);
/* L0367 */     }));
/* L0368 */
```

### 9.9 Shared 与动态能力（L369–L409）

```rust
/* L0369 */     // 渲染端可以更新解码能力。运行中的连接据此请求切换编码，下一次 Hello 也读取最新值。
/* L0370 */     // Shared 让窗口和后台任务能找到当前连接及端点，重连后两者都可能与首次拨号不同。
// 解读 L371：把初始 u8 caps 转成 watch 通道；同名 caps 现在是 Sender，hello_caps 是 Receiver，可观察解码能力降级。
/* L0371 */     let (caps, mut hello_caps) = watch::channel(caps);
// 解读 L372–L375：Windows 将能力订阅写入已有 DetachSpec，供分屏启动使用；expect 表示设计上只允许首次设置一次。
/* L0372 */     #[cfg(windows)]
/* L0373 */     if let Some(spec) = local().spec.get() {
/* L0374 */         spec.caps.set(hello_caps.clone()).expect("single initial desktop session");
/* L0375 */     }
// 解读 L376：创建 Arc<Shared>，作为窗口、渲染及网络任务共同持有的会话状态。
/* L0376 */     let sh = Arc::new(Shared {
// 解读 L377–L384：只在主窗口且可控制时解析请求的 Windows 分辨率；格式/数字解析失败得到 None，而非在这里返回错误。
/* L0377 */         desktop_resolution: if !a.view_only && a.display.is_none() {
/* L0378 */             a.desktop_resolution.as_deref().and_then(|size| {
/* L0379 */                 let (w, h) = size.split_once('x')?;
/* L0380 */                 Some((w.parse().ok()?, h.parse().ok()?))
/* L0381 */             })
/* L0382 */         } else {
/* L0383 */             None
/* L0384 */         },
// 解读 L385：保存公共控制发送器，其他任务通过它提交消息。
/* L0385 */         ctrl: ctrl_tx.clone(),
// 解读 L386：保存能力 watch 发送端，渲染端可据实际解码情况更新支持能力。
/* L0386 */         caps,
// 解读 L387：保存当前 QUIC 连接；重连成功会替换，退出时从这里取得最后一条连接。
/* L0387 */         active_conn: Mutex::new(conn.clone()),
// 解读 L388：保存当前端点租约；切线或刷新端点时更新，退出时释放最后的端点。
/* L0388 */         active_ep: Mutex::new(route.lease.clone()),
// 解读 L389：初始化不处于重连状态。
/* L0389 */         reconnecting: AtomicBool::new(false),
// 解读 L390：quit 初始为 false，表示会话仍在运行。
/* L0390 */         quit: AtomicBool::new(false),
// 解读 L391：user_exit 初始 false，用于区分主动关闭与故障导致的关闭。
/* L0391 */         user_exit: AtomicBool::new(false),
// 解读 L392：render 保存当前渲染统计 RenderSecond，默认初始化。
/* L0392 */         render: Mutex::default(),
// 解读 L393：host 保存最近远端统计 HostStats，初始为 None。
/* L0393 */         host: Mutex::default(),
// 解读 L394：input_rtt 保存输入往返耗时样本，默认空向量。
/* L0394 */         input_rtt: Mutex::default(),
// 解读 L395：probe 保存探测记录，默认空向量。
/* L0395 */         probe: Mutex::default(),
// 解读 L396：Once 保证首次呈现的记录/通知只执行一次；网络收到视频不等于已经呈现。
/* L0396 */         first_present: Once::new(),
// 解读 L397：把 initial_dial 转换成会话启动计时状态。
/* L0397 */         startup: StartupTiming::new(initial_dial),
// 解读 L398：最后画面时间初始为空，尚未呈现画面。
/* L0398 */         last_picture: Mutex::default(),
// 解读 L399：初始化最近控制消息时间；控制读任务接到消息时更新，供静默看门狗使用。
/* L0399 */         last_heard: Mutex::new(Instant::now()),
// 解读 L400：silent 初始 false；看门狗检测长期无消息时会设置。
/* L0400 */         silent: AtomicBool::new(false),
// 解读 L401：shot 是脚本请求保存下一张已展示画面的目标路径，初始 None。
/* L0401 */         shot: Mutex::default(),
// 解读 L402：waiting 初始 false；远端要求等待用户确认时由控制读任务更新。
/* L0402 */         waiting: AtomicBool::new(false),
// 解读 L403：建立暂停状态管理器，区别暂停、重连及正常连接。
/* L0403 */         paused: PauseStatus::default(),
// 解读 L404：阻塞/采集提示初始默认状态。
/* L0404 */         hint: Default::default(),
// 解读 L405：no_sas 保存远端报告 Ctrl+Alt+Del 未生效的时间，初始 None。
/* L0405 */         no_sas: Mutex::default(),
// 解读 L406：手柄资源槽初始为空，稍后按条件启动。
/* L0406 */         gamepad: Mutex::default(),
// 解读 L407：手柄就绪标志初始 false，远端报告 GamepadDriverStatus 后表明理解手柄协议。
/* L0407 */         gamepad_ready: Arc::new(AtomicBool::new(false)),
// 解读 L408：rx_events 保存当前 video_rx 的接收事件发送端，RestartEpoch 等事件通过它转发。
/* L0408 */         rx_events: Mutex::default(),
/* L0409 */     });
```

### 9.10 线路、配置、音频和帧队列（L410–L440）

```rust
// 解读 L410：把目标端点转成字符串，供设置和日志使用。
/* L0410 */     let id = a.id.to_string();
/* L0411 */     // 线路选择单独交给重连任务处理。画质和音频配置通过控制流发送，只有主窗口接管音频。
// 解读 L412：将实际线路及是否允许自动调整的信息交给画质/线路 UI。
/* L0412 */     crate::quality::line_used(route.relay_only, !a.relay_only);
// 解读 L413：建立线路切换通道，bool 表示想要的 relay_only 模式。
/* L0413 */     let (line_tx, mut line_rx) = mpsc::unbounded_channel::<bool>();
// 解读 L414–L416：仅当存在本机中继配置时，接入线路切换发送端。
/* L0414 */     if !route.link.own().is_empty() {
/* L0415 */         crate::quality::connect_line(line_tx);
/* L0416 */     }
// 解读 L417：记住首次屏幕/画质适配参数，以便后续无有效尺寸时回退。
/* L0417 */     let init_screen = crate::quality::screen();
// 解读 L418：让画质设置通过 plain_tx 发送协议控制消息。
/* L0418 */     crate::quality::connect(plain_tx.clone());
// 解读 L419：没有指定单独 display 时是主窗口；primary 表示会话主窗口，不是本机主显示器。
/* L0419 */     let primary = a.display.is_none();
// 解读 L420–L422：只有主窗口把音频配置接入控制通道，避免多个分屏重复接管音频。
/* L0420 */     if primary {
/* L0421 */         crate::audio::config::connect(plain_tx.clone());
/* L0422 */     }
// 解读 L423：创建有界音频包通道，容量由 AUDIO_PACKETS 指定，对音频排队设置边界。
/* L0423 */     let (audio_tx, audio_rx) = mpsc::channel::<bytes::Bytes>(crate::uni_demux::AUDIO_PACKETS);
// 解读 L424：用 Option 包住接收端，后面 take() 只允许启动一次播放器。
/* L0424 */     let mut audio_rx = Some(audio_rx);
// 解读 L425–L430：局部 RAII 守卫 StopPlayback 在析构时调用 request_stop，通知播放器停止，而不是在 Drop 中阻塞等待。
/* L0425 */     struct StopPlayback(Arc<PlaybackSignal>);
/* L0426 */     impl Drop for StopPlayback {
/* L0427 */         fn drop(&mut self) {
/* L0428 */             self.0.request_stop();
/* L0429 */         }
/* L0430 */     }
// 解读 L431：播放器停止守卫尚未安装。
/* L0431 */     let mut audio_stop = None;
// 解读 L432：播放器信号和阻塞任务句柄尚未创建。
/* L0432 */     let mut audio = None;
// 解读 L433：剪贴板服务尚未创建。
/* L0433 */     let mut clipboard = None;
// 解读 L434：创建跨重连共用的视频帧队列。
/* L0434 */     let frames = Arc::new(FrameQueue::default());
// 解读 L435：创建跨任务共享的接收统计计数器。
/* L0435 */     let counters = Arc::new(Mutex::new(RxCounters::default()));
// 解读 L436–L439：按参数创建测试用丢包模拟配置并记录日志；实际首次视频接收下方再次调用 make_sim(a)。
/* L0436 */     let sim = make_sim(a);
/* L0437 */     if let Some(s) = &sim {
/* L0438 */         log!("simulated loss: {} of the video datagrams", s.describe());
/* L0439 */     }
/* L0440 */
```

### 9.11 首次握手循环与 Hello 接管（L441–L482）

```rust
/* L0441 */     // Without a confirmation the picture information comes within a second;
/* L0442 */     // with one, after the host's user answered (30 s at most). A host that
/* L0443 */     // says why no picture can come (locked, no display) gets the window at
/* L0444 */     // once, at a size of its own until the picture comes.
/* L0445 */     // 首次握手循环返回画面参数和这一轮的接收任务句柄，供后面的窗口初始化和重连任务使用。
/* L0446 */     // 只有主机交接服务时才在这里重新拨号，多次交接共用同一个截止时间。
// 解读 L447：首次 Hello 的结果只消费一次，因此先包装进 Option，之后以 take() 取出。
/* L0447 */     let mut first_stream = Some(first_stream);
// 解读 L448：首次握手期间的服务交接只允许共享一份截止时间，防止每次交接无限重置等待预算。
/* L0448 */     let mut handoff_deadline: Option<Instant> = None;
// 解读 L449：记录分屏授权版本，重连重新授权时用来识别更新。
/* L0449 */     let mut bound_scope = crate::popout_link::revision();
// 解读 L450：同步首次握手循环：最终带出尺寸、编码器、三个接收任务句柄和首帧跟踪器。
/* L0450 */     let (sw, sh_, encoder, mut read_handle, mut video_handle, mut uni_handle, first_video) = loop {
// 解读 L451：每轮建立自己的 FirstVideo，跟踪该连接是否收到完整帧；窗口参数就绪不代表首帧就绪。
/* L0451 */         let first_video = rc_viewer::session::FirstVideo::default();
// 解读 L452：记录打开控制流/握手失败的回退文本。
/* L0452 */         let mut open_err: Option<String> = None;
// 解读 L453：记录本次尝试中更具体的隐私模式错误。
/* L0453 */         let mut privacy_error = None;
// 解读 L454–L455：Windows 为这条连接设置输入注入循环防护标识；失败直接通过 ? 返回。
/* L0454 */         #[cfg(windows)]
/* L0455 */         window::set_inject_loop_guard(crate::keys::connection_inject_tag(&id, &conn)?);
// 解读 L456–L459：主窗口每次尝试重置虚拟显示器记忆和会话 DPI 恢复状态。
/* L0456 */         if primary {
/* L0457 */             window::reset_vdisplay_memory();
/* L0458 */             window::reset_session_monitor_dpi();
/* L0459 */         }
/* L0460 */         // 首次直接消费 run_core 传入的结果，包括发送失败的情况。交接后原流已失效，
/* L0461 */         // 必须使用新连接和当前配置重新发送 Hello。
// 解读 L462–L463：首次直接使用 run_core 已发送 Hello 的结果，不再重复发送。
/* L0462 */         let opened = match first_stream.take() {
/* L0463 */             Some(first) => first,
// 解读 L464–L469：后续交接重试已更换连接，取最新画质/显示配置和能力重新构造 Hello，并同步等待发送完成；while_open 在有已绑定窗口时允许取消。
/* L0464 */             None => {
/* L0465 */                 let choice = crate::quality::choice();
/* L0466 */                 let restore = if primary { crate::quality::restore_vdisplays(&id, a.view_only) } else { Vec::new() };
/* L0467 */                 let hello =
/* L0468 */                     desktop_hello(&mut hello_caps, route.link.proof(), choice.quality(init_screen), hello_vdisplay(&id, a.view_only, true), restore);
/* L0469 */                 rt.block_on(while_open(Some(&conn), send_hello(&conn, hello, primary)))?
/* L0470 */             }
/* L0471 */         };
// 解读 L472–L476：发送成功后记录首次 Hello 发送时间，并取出双向控制流的发送/接收两半。
/* L0472 */         let streams = match opened {
/* L0473 */             Ok((send, recv, sent)) => {
/* L0474 */                 let _ = sh.startup.hello.set(sent);
/* L0475 */                 Some((send, recv))
/* L0476 */             }
// 解读 L477–L481：发送失败只记录 open_err，随后仍检查连接关闭原因，以识别服务交接或明确拒绝。
/* L0477 */             Err(e) => {
/* L0478 */                 open_err = Some(e);
/* L0479 */                 None
/* L0480 */             }
/* L0481 */         };
/* L0482 */
```

### 9.12 首次音频/剪贴板与接收任务（L483–L532）

```rust
// 解读 L483：got 用于保存本轮成功初始化的尺寸、编码和任务句柄，尚未成功时为 None。
/* L0483 */         let mut got: Option<(u32, u32, String, AbortHandle, tokio::task::JoinHandle<()>, AbortHandle)> = None;
// 解读 L484：只有 Hello 成功取得流时才建立本轮接收任务。
/* L0484 */         if let Some((send, recv)) = streams {
/* L0485 */             // Hello is on the wire. Neither OLE nor the playback worker is on its critical path.
/* L0486 */             // audio_rx 只取一次，避免首次握手重试时重复启动播放器和剪贴板服务。
// 解读 L487：主窗口且音频接收端尚未取走时启动播放器；take 确保首次交接重试不会重复创建。
/* L0487 */             if primary && let Some(rx) = audio_rx.take() {
// 解读 L488–L491：macOS 复用提前创建的信号，其他平台在此创建播放信号；失败返回错误。
/* L0488 */                 #[cfg(target_os = "macos")]
/* L0489 */                 let signal = playback.clone();
/* L0490 */                 #[cfg(not(target_os = "macos"))]
/* L0491 */                 let signal = Arc::new(PlaybackSignal::new()?);
// 解读 L492–L493：安装停止守卫，并准备一份共享信号给播放工作线程。
/* L0492 */                 audio_stop = Some(StopPlayback(signal.clone()));
/* L0493 */                 let playing = signal.clone();
// 解读 L494–L495：spawn_blocking 运行音频播放循环，保存控制信号与 JoinHandle；只是本进程阻塞线程，不是辅助进程。
/* L0494 */                 audio =
/* L0495 */                     Some((signal, rt.spawn_blocking(crate::session_log::worker(move || crate::audio::wasapi::Player::run_with_reset(rx, playing)))));
// 解读 L496：启动剪贴板同步服务；失败只记录日志并降级为 None，不阻止远控。
/* L0496 */                 clipboard = crate::clipsync::ViewerClipboard::start(rt.handle().clone()).map_err(|e| log!("clipboard sharing off: {e:#}")).ok();
/* L0497 */             }
// 解读 L498–L502：为新尝试清除旧的阻塞提示、无显示器、等待确认、隐私及锁屏 UI 状态。
/* L0498 */             sh.hint.store(crate::proto::HINT_NONE, Ordering::SeqCst);
/* L0499 */             window::set_no_display(false);
/* L0500 */             sh.waiting.store(false, Ordering::SeqCst);
/* L0501 */             window::set_privacy_screen(false, String::new(), true, false);
/* L0502 */             window::set_remote_lock_state(false, false);
/* L0503 */             // 每轮创建独立通道。控制读任务通过 info_tx 报告画面参数，单向流分发任务把接收事件
/* L0504 */             // 交给视频任务。视频任务的关键帧请求走 conn_ctrl_tx，随本轮连接一起失效。
// 解读 L505：创建控制读取任务到当前握手等待者的 Info 通道，传输宽、高、编码器名称。
/* L0505 */             let (info_tx, mut info_rx) = mpsc::unbounded_channel::<(u32, u32, String)>();
// 解读 L506：创建单向流分发到视频接收的事件通道。
/* L0506 */             let (rx_ev_tx, rx_ev_rx) = mpsc::unbounded_channel();
// 解读 L507：在 Shared 中发布当前连接的接收事件发送端。
/* L0507 */             *sh.rx_events.lock().unwrap() = Some(rx_ev_tx.clone());
// 解读 L508：有剪贴板服务时建立本连接专属的待接收剪贴板状态。
/* L0508 */             let clip = clipboard.as_ref().map(|_| Arc::new(crate::clipsync::PendingClip::default()));
// 解读 L509–L516：启动单向流分发任务：识别并分发剪贴板、音频和视频相关事件，保存 AbortHandle 以便切线/重连取消。
/* L0509 */             let u_handle = rt
/* L0510 */                 .spawn(crate::session_log::task(crate::uni_demux::dispatch(
/* L0511 */                     conn.clone(),
/* L0512 */                     crate::uni_demux::ClipTarget::Viewer(clip.as_ref().map(Arc::downgrade)),
/* L0513 */                     primary.then(|| audio_tx.clone()),
/* L0514 */                     Some(rx_ev_tx),
/* L0515 */                 )))
/* L0516 */                 .abort_handle();
// 解读 L517–L518：启动控制读任务，消费 recv，更新 Shared/UI 并发出 Info；同时返回锁定键能力订阅和 DPI 同步状态。
/* L0517 */             let (r_handle, lock_keys, dpi) =
/* L0518 */                 spawn_ctrl_read(rt.handle(), sh.clone(), frames.clone(), recv, clip.clone(), info_tx, route.public_pause_route(&conn), !a.view_only);
// 解读 L519–L521：符合条件时启动 LAN 路径升级监控，允许同一 QUIC 连接迁移至更好的局域网路径。
/* L0519 */             if let Some((lan_ep, lan_conn)) = route.lan_upgrade_route(&conn) {
/* L0520 */                 rt.spawn(crate::session_log::task(connection::watch_lan_upgrade(lan_ep, lan_conn)));
/* L0521 */             }
// 解读 L522：创建当前连接专用的出站控制队列，例如本连接视频接收生成的 NeedKey。
/* L0522 */             let (conn_ctrl_tx, conn_ctrl_rx) = mpsc::unbounded_channel::<Msg>();
// 解读 L523–L532：启动 video_rx 接收任务：向 frames 写入帧，更新首帧状态/计数，处理接收事件并按需请求关键帧。
/* L0523 */             let v_handle = rt.spawn(crate::session_log::task(video_rx::run(
/* L0524 */                 conn.clone(),
/* L0525 */                 frames.clone(),
/* L0526 */                 first_video.received.clone(),
/* L0527 */                 conn_ctrl_tx,
/* L0528 */                 Some(rx_ev_rx),
/* L0529 */                 counters.clone(),
/* L0530 */                 make_sim(a),
/* L0531 */                 primary.then(|| audio_tx.clone()),
/* L0532 */             )));
```

### 9.13 等待画面参数或占位状态（L533–L570）

```rust
/* L0533 */             // 这里等的是画面参数，首帧是否到达由后续看门狗跟踪。暂停或阻塞提示允许先用占位尺寸显示窗口。
/* L0534 */             // 普通等待上限为 18 秒，等待主机用户确认时从同一起点算起放宽到 55 秒。
// 解读 L535：首次等待 Info 的统一时间起点；等待状态变化不重置它。
/* L0535 */             let asked = Instant::now();
// 解读 L536–L537：当前线程 block_on 等待握手就绪；Tokio 后台接收任务同时运行。
/* L0536 */             let res = rt.block_on(while_open(Some(&conn), async {
/* L0537 */                 loop {
// 解读 L538–L540：若已暂停或有阻塞提示，立即使用 1280×720 和空编码器作为占位参数，允许显示状态窗口。
/* L0538 */                     if sh.paused.load(Ordering::SeqCst) || is_blocking_hint(sh.hint.load(Ordering::SeqCst)) {
/* L0539 */                         break Ok((1280, 720, String::new()));
/* L0540 */                     }
// 解读 L541：普通等待上限 18 秒，远端等待用户确认时放宽到 55 秒，均从 asked 计算。
/* L0541 */                     let limit = if sh.waiting.load(Ordering::SeqCst) { 55 } else { 18 };
// 解读 L542–L550：连接已关或等待超时，稍候 300ms 后返回本地化错误；这里的提示文本是视频等待失败，并不说明已经尝试解码。
/* L0542 */                     if conn.close_reason().is_some() || asked.elapsed() > Duration::from_secs(limit) {
/* L0543 */                         tokio::time::sleep(Duration::from_millis(300)).await;
/* L0544 */                         let msg = if is_en() {
/* L0545 */                             format!("No video from remote PC within {limit}s")
/* L0546 */                         } else {
/* L0547 */                             format!("对方 {limit} 秒内没有发来画面")
/* L0548 */                         };
/* L0549 */                         break Err(msg);
/* L0550 */                     }
// 解读 L551–L554：等待 Info 通道；收到尺寸/编码参数就结束等待，无需等第一帧视频到达。
/* L0551 */                     tokio::select! {
/* L0552 */                         r = info_rx.recv() => {
/* L0553 */                             match r {
/* L0554 */                                 Some(i) => break Ok(i),
// 解读 L555–L563：Info 发送端关闭说明控制流已无法给出参数，稍候后返回具体错误。
/* L0555 */                                 None => {
/* L0556 */                                     tokio::time::sleep(Duration::from_millis(300)).await;
/* L0557 */                                     let msg = if is_en() {
/* L0558 */                                         "Control stream closed before video started".to_string()
/* L0559 */                                     } else {
/* L0560 */                                         "未收到画面前控制流已关闭".to_string()
/* L0561 */                                     };
/* L0562 */                                     break Err(msg);
/* L0563 */                                 }
/* L0564 */                             }
/* L0565 */                         }
// 解读 L566–L567：连接关闭或 250ms 轮询定时器唤醒后，回到上层重新检查暂停、等待和超时状态。
/* L0566 */                         _ = conn.closed() => {}
/* L0567 */                         _ = tokio::time::sleep(Duration::from_millis(250)) => {}
/* L0568 */                     }
/* L0569 */                 }
// 解读 L570：外层 while_open 本身若因窗口取消等失败，? 直接返回；res 的内部 Result 则在下面分支处理。
/* L0570 */             }))?;
```

### 9.14 接纳连接或撤销本轮任务（L571–L614）

```rust
/* L0571 */             // 握手就绪后才把控制写流和剪贴板绑定到此连接。失败则撤销本轮接收任务，
/* L0572 */             // 保留隐私模式错误，稍后结合主机关闭原因给出提示。
// 解读 L573–L574：开始处理本次参数等待结果，成功时接纳该连接。
/* L0573 */             match res {
/* L0574 */                 Ok((w, h, enc)) => {
// 解读 L575–L577：有剪贴板服务和连接专属状态时，把它绑定到本次连接及普通控制通道。
/* L0575 */                     if let (Some(clipboard), Some(clip)) = (&clipboard, clip) {
/* L0576 */                         clipboard.bind(&conn, plain_tx.clone(), clip);
/* L0577 */                     }
// 解读 L578：发布当前活动连接，供 UI/关闭逻辑读取。
/* L0578 */                     *sh.active_conn.lock().unwrap() = conn.clone();
// 解读 L579：重置远端最近活动时间，为看门狗计时建立基准。
/* L0579 */                     *sh.last_heard.lock().unwrap() = Instant::now();
// 解读 L580：把控制写流、锁定键订阅和本连接消息接收端交给跨重连 writer；send 失败在这里被忽略。
/* L0580 */                     let _ = writer_tx.send(Some((send, lock_keys, conn_ctrl_rx)));
// 解读 L581：标记 DPI/分辨率同步已经连上选定 writer，按已知能力提交设置。
/* L0581 */                     dpi.lock().unwrap().connected(&sh.ctrl, sh.hint.load(Ordering::Acquire));
// 解读 L582–L584：允许隐私操作且不是分屏时，同步“断开后锁屏”的用户设置。
/* L0582 */                     if window::privacy_allowed() && !window::detached() {
/* L0583 */                         let _ = sh.ctrl.send(Msg::SetLockOnDisconnect { on: crate::quality::lock_on_disconnect() });
/* L0584 */                     }
// 解读 L585：通知游戏鼠标输入状态已连接。
/* L0585 */                     window::game_mouse::connected(true);
// 解读 L586：保存本轮成功资源，供循环末尾统一 break。
/* L0586 */                     got = Some((w, h, enc, r_handle, v_handle, u_handle));
/* L0587 */                 }
// 解读 L588–L594：等待失败：断开剪贴板绑定，取消控制读取、视频接收和单向流分发任务。abort 是请求取消，并非同步 join。
/* L0588 */                 Err(fallback_why) => {
/* L0589 */                     if let Some(clipboard) = &clipboard {
/* L0590 */                         clipboard.disconnect();
/* L0591 */                     }
/* L0592 */                     r_handle.abort();
/* L0593 */                     v_handle.abort();
/* L0594 */                     u_handle.abort();
// 解读 L595–L597：若连接尚未关闭，以 timeout 原因主动关闭。
/* L0595 */                     if conn.close_reason().is_none() {
/* L0596 */                         conn.close(0u32.into(), b"timeout");
/* L0597 */                     }
/* L0598 */                     // This control stream cleared the previous attempt's state before reading.
// 解读 L599–L600：保留隐私模式错误和回退错误文本，供后续结合远端关闭码挑选提示。
/* L0599 */                     privacy_error = window::privacy_error();
/* L0600 */                     open_err = Some(fallback_why);
/* L0601 */                 }
/* L0602 */             }
// 解读 L603–L608：若 Hello 本身失败而没拿到流，最多等 300ms 收集远端关闭原因，避免过早丢失明确拒绝/交接信息。
/* L0603 */         } else {
/* L0604 */             rt.block_on(async {
/* L0605 */                 if conn.close_reason().is_none() {
/* L0606 */                     let _ = tokio::time::timeout(Duration::from_millis(300), conn.closed()).await;
/* L0607 */                 }
/* L0608 */             });
/* L0609 */         }
/* L0610 */
// 解读 L611–L613：本轮成功时跳出首次握手循环，返回窗口初始化所需数据和任务句柄。
/* L0611 */         if let Some((w, h, enc, r_h, v_h, u_h)) = got {
/* L0612 */             break (w, h, enc, r_h, v_h, u_h, first_video);
/* L0613 */         }
/* L0614 */
```

### 9.15 首次服务交接重试与错误返回（L615–L650）

```rust
/* L0615 */         // 先检查主机是否正在交接服务，避免把交接时的控制流关闭误报为连接失败。
/* L0616 */         // 重拨成功后回到外层重新握手，其余关闭原因优先采用主机明确给出的拒绝信息。
// 解读 L617：检查首次初始化失败是否由远端服务交接触发；只有这种情况走此处初始重连。
/* L0617 */         if is_handoff_close(&conn) {
// 解读 L618：首次遇到交接时设定 45 秒截止时间，后续交接沿用这一截止时间。
/* L0618 */             let dl = *handoff_deadline.get_or_insert_with(|| Instant::now() + Duration::from_secs(45));
// 解读 L619：记录正在等待远端交接。
/* L0619 */             log!("host is handing off during initial connect; retrying...");
// 解读 L620–L625：同步执行初始交接重连循环；到达截止时间返回交接失败错误。
/* L0620 */             conn = rt.block_on(while_open(Some(&conn), async {
/* L0621 */                 loop {
/* L0622 */                     let now = Instant::now();
/* L0623 */                     if now >= dl {
/* L0624 */                         return Err(anyhow!("{}", close_text(net::CLOSE_HANDOFF)));
/* L0625 */                     }
// 解读 L626：每轮最多等待 1 秒，且不超过当前剩余预算。
/* L0626 */                     tokio::time::sleep(Duration::from_secs(1).min(dl - now)).await;
// 解读 L627–L630：向本机节点刷新路由；刷新失败只记录并继续尝试。
/* L0627 */                     if let Err(e) = route.refresh_from_node().await {
/* L0628 */                         log!("refresh route: {e:#}");
/* L0629 */                         continue;
/* L0630 */                     }
// 解读 L631：发布刷新后当前端点租约，清理时能找到它。
/* L0631 */                     *sh.active_ep.lock().unwrap() = route.lease.clone();
// 解读 L632–L636：每次拨号传入 5 秒限制；连上返回新连接，失败/超时则继续循环。
/* L0632 */                     match route.dial(Duration::from_secs(5)).await {
/* L0633 */                         net::DialResult::Connected(c) => return Ok(c),
/* L0634 */                         net::DialResult::Failed(e) => log!("initial handoff reconnect dial failed: {e:#}"),
/* L0635 */                         net::DialResult::TimedOut => log!("initial handoff reconnect dial timed out"),
/* L0636 */                     }
/* L0637 */                 }
// 解读 L638–L639：两层 ? 分别处理 while_open 与内部重连结果；替换 conn 后回到首次握手循环重新发送 Hello。
/* L0638 */             }))??;
/* L0639 */             continue;
/* L0640 */         }
// 解读 L641：读取最终 QUIC 关闭原因。
/* L0641 */         let closed = conn.close_reason();
// 解读 L642–L644：私有显示器的采集明确不可用时，向父进程输出当前 PID 对应的分屏采集失败事件。
/* L0642 */         if a.private_display && closed.as_ref().and_then(private_capture_failure) == Some(PrivateCaptureFailure::Unavailable) {
/* L0643 */             println!("@popout-capture-failed {}", std::process::id());
/* L0644 */         }
// 解读 L645–L648：优先使用远端拒绝原因及隐私错误，其次 open_err，最后默认连接失败；bail 返回 Err，不继续创建普通窗口。
/* L0645 */         bail!(
/* L0646 */             "{}",
/* L0647 */             closed.and_then(|r| refusal(r, privacy_error.as_deref())).or(open_err).unwrap_or_else(|| tr("连接失败", "Connection failed").into())
/* L0648 */         );
/* L0649 */     };
/* L0650 */
```

### 9.16 窗口创建与早期窗口显示（L651–L673）

```rust
// 解读 L651：记录握手得到的尺寸与编码器；空编码器表示只有占位状态。
/* L0651 */     log!("stream {sw}x{sh_}, host encoder {encoder}");
// 解读 L652：通过 PauseStatus 发布当前就绪状态；它会考虑暂停等状态，不代表第一帧已显示。
/* L0652 */     sh.paused.report_connected(status);
// 解读 L653：窗口标题优先用设备名称，没有名称时使用缩短的端点 ID。
/* L0653 */     let title = a.name.clone().unwrap_or_else(|| a.id.fmt_short().to_string());
/* L0654 */     // Windows 早期窗口已持有输入状态和渲染资源，直接显示并复用。空编码器名称表示
/* L0655 */     // 当前只有占位尺寸，尚未收到真实的视频参数。
// 解读 L656–L658：Windows 有早期窗口时先等待其原生创建结果，不再创建第二个窗口。
/* L0656 */     #[cfg(windows)]
/* L0657 */     let (wstate, hwnd, early_render, viewer) = if let Some((view, state, render)) = early {
/* L0658 */         view.ready()?;
// 解读 L659–L661：有真实编码器信息时更新窗口内的流尺寸；占位状态不伪装成真实流尺寸。
/* L0659 */         if !encoder.is_empty() {
/* L0660 */             window::set_stream((sw, sh_));
/* L0661 */         }
// 解读 L662：请求显示已提前创建的 Windows 窗口；reveal 是向窗口线程发消息，受隐藏/老板键等显示策略约束。
/* L0662 */         view.reveal();
// 解读 L663：复用早期 WindowState、画面句柄和渲染资源，并保存 viewer 供后面等待窗口关闭。
/* L0663 */         (state, view.picture(), Some(render), Some(view))
// 解读 L664–L665：Windows 普通路径：编码器为空时把 stream 标为 (0,0)，区分尚无真实视频与窗口初始占位大小。
/* L0664 */     } else {
/* L0665 */         let stream = if encoder.is_empty() { (0, 0) } else { (sw, sh_) };
// 解读 L666：创建 WindowState，关联输入发送器、流大小、是否允许控制及输入钩子测试配置。
/* L0666 */         let state = WindowState::new(ctrl_tx.clone(), stream, !a.view_only, a.hook_test);
// 解读 L667：普通 Windows CLI 在这里创建原生窗口，并按初始客户区尺寸显示；不是在前面的拨号阶段创建。
/* L0667 */         let hwnd = window::create(state.clone(), &title, window::initial_client_size((sw, sh_)))?;
// 解读 L668–L669：返回新窗口状态/画面句柄，没有早期 renderer，也没有早期 viewer 句柄。
/* L0668 */         (state, hwnd, None, None)
/* L0669 */     };
// 解读 L670–L671：非 Windows 在此构造 WindowState，记录尺寸及输入权限。
/* L0670 */     #[cfg(not(windows))]
/* L0671 */     let wstate = WindowState::new(ctrl_tx.clone(), (sw, sh_), !a.view_only, a.hook_test);
// 解读 L672–L673：非 Windows 在此调用平台窗口创建函数；macOS 要求当前线程为主线程。默认会展示，但启动最小化/隐藏策略可改变可见性。
/* L0672 */     #[cfg(not(windows))]
/* L0673 */     let hwnd = window::create(wstate.clone(), &title, window::initial_client_size((sw, sh_)))?;
```

### 9.17 手柄输入及窗口唤醒回调（L674–L697）

```rust
// 解读 L674：只有可控制的主窗口才启动手柄输入，分屏/只读窗口不重复接入。
/* L0674 */     if primary && !a.view_only {
// 解读 L675–L681：Windows 使用当前窗口句柄和焦点状态创建手柄管理对象，配合已协商的手柄就绪标志。
/* L0675 */         #[cfg(windows)]
/* L0676 */         let gamepad = crate::gamepad::GamepadViewer::start_with_window(
/* L0677 */             ctrl_tx.clone(),
/* L0678 */             wstate.focused.clone(),
/* L0679 */             sh.gamepad_ready.clone(),
/* L0680 */             window::bound_handle().expect("viewer window"),
/* L0681 */         );
// 解读 L682–L684：非 Windows 使用对应手柄实现，最后以 Arc 保存到 Shared，关闭时显式释放。
/* L0682 */         #[cfg(not(windows))]
/* L0683 */         let gamepad = crate::gamepad::GamepadViewer::start(ctrl_tx.clone(), wstate.focused.clone(), sh.gamepad_ready.clone());
/* L0684 */         *sh.gamepad.lock().unwrap() = Some(Arc::new(gamepad));
/* L0685 */     }
// 解读 L686–L687：Windows 把原生画面句柄暂存为整数，以便 move 到渲染线程后恢复为 HWND；不创建新窗口。
/* L0686 */     #[cfg(windows)]
/* L0687 */     let hwnd_raw = hwnd.0 as isize;
// 解读 L688–L692：Windows 注册窗口尺寸变化时唤醒帧队列/渲染线程的回调。
/* L0688 */     #[cfg(windows)]
/* L0689 */     {
/* L0690 */         let frames_wake = frames.clone();
/* L0691 */         window::set_resize_wake(Arc::new(move || frames_wake.wake()));
/* L0692 */     }
// 解读 L693–L696：所有平台注册光标变化唤醒渲染的回调，没有新视频帧时光标也可触发重绘。
/* L0693 */     {
/* L0694 */         let frames_wake = frames.clone();
/* L0695 */         window::set_cursor_wake(Arc::new(move || frames_wake.wake()));
/* L0696 */     }
/* L0697 */
```

### 9.18 渲染线程启动/复用（L698–L717）

```rust
/* L0698 */     // 已有渲染线程时只需接入共享状态和帧队列。其余情况在独立线程创建渲染循环。
// 解读 L699：定义冷启动渲染闭包，返回本进程 OS 渲染线程的 JoinHandle。
/* L0699 */     let cold_render = || -> Result<std::thread::JoinHandle<()>> {
// 解读 L700：克隆 Shared 和 FrameQueue 的 Arc 给线程，不复制底层队列。
/* L0700 */         let (sh, frames) = (sh.clone(), frames.clone());
// 解读 L701–L703：创建命名为 render 的线程，并包装日志上下文。
/* L0701 */         std::thread::Builder::new()
/* L0702 */             .name("render".into())
/* L0703 */             .spawn(crate::session_log::worker(move || {
// 解读 L704–L705：Windows 进入 render_loop，传入窗口、GPU 选择及着色器预编译任务；该路径预期 precompile 存在。
/* L0704 */                 #[cfg(windows)]
/* L0705 */                 let r = render_loop(&sh, frames, HWND(hwnd_raw as *mut _), initial_gpu, precompile.expect("standalone shader worker"));
// 解读 L706–L707：其他平台进入对应 render::render_loop。
/* L0706 */                 #[cfg(not(windows))]
/* L0707 */                 let r = render::render_loop(&sh, frames, hwnd);
// 解读 L708–L710：渲染循环返回错误时调用 render_error，记录错误、标记退出并请求关闭窗口。
/* L0708 */                 if let Err(e) = r {
/* L0709 */                     render_error(&sh, e);
/* L0710 */                 }
// 解读 L711–L713：把线程创建错误转换为 anyhow::Error；此时还没有调用冷启动闭包。
/* L0711 */             }))
/* L0712 */             .map_err(Into::into)
/* L0713 */     };
// 解读 L714–L715：Windows 有早期渲染资源则 attach 到 Shared/帧队列，否则调用 cold_render 新建线程。
/* L0714 */     #[cfg(windows)]
/* L0715 */     let render = if let Some(early) = early_render { early.attach(sh.clone(), frames.clone())? } else { cold_render()? };
// 解读 L716–L717：非 Windows 统一冷启动渲染线程。
/* L0716 */     #[cfg(not(windows))]
/* L0717 */     let render = cold_render()?;
```

### 9.19 Ping 与统计任务（L718–L738）

```rust
// 解读 L718–L720：克隆 Shared 并启动独立异步 Ping 任务。
/* L0718 */     {
/* L0719 */         let sh = sh.clone();
/* L0720 */         rt.spawn(crate::session_log::task(async move {
// 解读 L721：建立 200ms 周期定时器；Tokio interval 的首个 tick 通常立即就绪。
/* L0721 */             let mut tick = tokio::time::interval(Duration::from_millis(200));
// 解读 L722–L727：会话未退出时周期性运行；重连期间不发 Ping，正常时把 Ping 放入公共控制队列，而非在这里直接写网络。
/* L0722 */             while !sh.quit.load(Ordering::Relaxed) {
/* L0723 */                 tick.tick().await;
/* L0724 */                 if !sh.reconnecting.load(Ordering::Relaxed) {
/* L0725 */                     let _ = sh.ctrl.send(Msg::Ping { t_us: now_us() });
/* L0726 */                 }
/* L0727 */             }
/* L0728 */         }));
/* L0729 */     }
// 解读 L730–L732：准备统计任务所需 Arc 和参数副本，异步任务不借用 a。
/* L0730 */     {
/* L0731 */         let (sh, wstate, counters) = (sh.clone(), wstate.clone(), counters.clone());
/* L0732 */         let (csv, seconds, probe, from_lobby) = (a.csv.clone(), a.seconds, a.probe, route.link.from_lobby);
// 解读 L733–L737：启动 stats_loop，负责统计/CSV、seconds 自动关闭、probe 等逻辑；错误仅记录日志。
/* L0733 */         rt.spawn(crate::session_log::task(async move {
/* L0734 */             if let Err(e) = stats_loop(sh, wstate, counters, encoder, csv, seconds, probe, from_lobby).await {
/* L0735 */                 log!("stats: {e:#}");
/* L0736 */             }
/* L0737 */         }));
/* L0738 */     }
```

### 9.20 运行中监督任务：捕获资源与事件选择（L739–L774）

```rust
/* L0739 */     // 后台任务接管当前连接和接收任务句柄。外层循环监听连接关闭、解码能力变化和用户切换线路，
/* L0740 */     // 内层循环负责重拨和握手。编码变化可以在当前控制流上处理，无需重新拨号。
// 解读 L741–L752：为重连监督任务克隆必要句柄；音频保留的是控制信号，播放器本身跨重连复用。
/* L0741 */     {
/* L0742 */         let (sh, wstate, clipboard, plain_tx, writer_tx, frames, counters, audio_tx, audio_reset) = (
/* L0743 */             sh.clone(),
/* L0744 */             wstate.clone(),
/* L0745 */             clipboard.clone(),
/* L0746 */             plain_tx.clone(),
/* L0747 */             writer_tx.clone(),
/* L0748 */             frames.clone(),
/* L0749 */             counters.clone(),
/* L0750 */             audio_tx.clone(),
/* L0751 */             audio.as_ref().map(|(signal, _)| signal.clone()),
/* L0752 */         );
// 解读 L753–L755：复制丢包模拟和只读配置，供后续每条新连接初始化。
/* L0753 */         let sim_loss = a.sim_loss;
/* L0754 */         let sim_burst = a.sim_burst;
/* L0755 */         let view_only = a.view_only;
// 解读 L756：paired_child 表示与主窗口通信的分屏子窗口，隐私重新授权有专门行为。
/* L0756 */         let paired_child = a.popout_pipe && !primary;
// 解读 L757：保留目标端点字符串供重新协商和输入防护使用。
/* L0757 */         let dev_id = id.clone();
// 解读 L758：克隆 runtime Handle，允许后台任务继续派生同一运行时的子任务。
/* L0758 */         let rt_handle = rt.handle().clone();
// 解读 L759：把 conn、route、当前接收任务句柄等移入一个异步重连监督任务；窗口循环仍由外部线程运行。
/* L0759 */         rt.spawn(crate::session_log::task(async move {
// 解读 L760：为已接纳的首次连接启动看门狗，监控远端静默和完整首帧。
/* L0760 */             let mut watchdog_handle = spawn_watchdog(&rt_handle, sh.clone(), conn.clone(), first_video);
// 解读 L761：codec_epoch 为编码能力切换请求的版本计数。
/* L0761 */             let mut codec_epoch = 0;
// 解读 L762–L765：外层监督循环优先处理当前连接关闭，返回 Err(reason) 作为事件类型。
/* L0762 */             loop {
/* L0763 */                 let switch_to = tokio::select! {
/* L0764 */                     biased;
/* L0765 */                     reason = conn.closed() => Err(reason),
// 解读 L766–L771：解码能力变化时，在当前控制流发送编码降级请求并继续监督；不必重建连接，发送失败记录后结束此监督任务。
/* L0766 */                     Ok(()) = hello_caps.changed() => {
/* L0767 */                         if let Err(e) = send_codec_change(&sh.ctrl, *hello_caps.borrow_and_update(), &mut codec_epoch) {
/* L0768 */                             log!("codec fallback: {e}");
/* L0769 */                             return;
/* L0770 */                         }
/* L0771 */                         continue;
/* L0772 */                     }
// 解读 L773：用户要求切换线路时得到 Ok(want)，与被动断线事件区分。
/* L0773 */                     Some(want) = line_rx.recv() => Ok(want),
/* L0774 */                 };
```

### 9.21 主动切换线路（L775–L816）

```rust
// 解读 L775：记录本次事件来自连接关闭还是用户切线，后面选择 UI 成功提示。
/* L0775 */                 let handoff_wait = switch_to.is_err();
// 解读 L776：尚未确定重连类型；Lost/Handoff/Privacy 在下方赋值。
/* L0776 */                 let mut rejoin: Option<Rejoin> = None;
/* L0777 */                 // 主动切线时先停止旧连接的任务并解绑写流。如果无法建立目标线路的端点，尝试恢复原线路。
/* L0778 */                 // 被动断开时则先判断是否允许重连，避免用户关闭窗口后又发起拨号。
// 解读 L779–L780：收到与当前相同的线路选择时忽略，继续外层等待。
/* L0779 */                 match switch_to {
/* L0780 */                     Ok(want) if want == route.relay_only => continue,
// 解读 L781–L784：主动切线先解除剪贴板绑定。
/* L0781 */                     Ok(want) => {
/* L0782 */                         if let Some(clipboard) = &clipboard {
/* L0783 */                             clipboard.disconnect();
/* L0784 */                         }
// 解读 L785–L786：标记游戏鼠标断开并清空远端锁屏显示状态。
/* L0785 */                         window::game_mouse::connected(false);
/* L0786 */                         window::set_remote_lock_state(false, false);
// 解读 L787：记录目标线路为只走中转或自动。
/* L0787 */                         log!("route: {}; connecting again", if want { "relay only" } else { "auto" });
// 解读 L788–L791：撤下分屏/私有切屏能力，清空分屏通信和私有窗口状态，等待新会话重新协商。
/* L0788 */                         local().popouts.store(false, Ordering::Release);
/* L0789 */                         local().private_switch.store(false, Ordering::Release);
/* L0790 */                         local().hub.clear();
/* L0791 */                         clear_private_popout();
// 解读 L792–L794：置重连状态，更新暂停状态和工具栏“切换线路”提示。
/* L0792 */                         sh.reconnecting.store(true, Ordering::SeqCst);
/* L0793 */                         sh.paused.begin_reconnect(status);
/* L0794 */                         crate::toolbar::update(crate::toolbar::Tone::Fair, tr("正在切换线路…", "Switching route…").into(), vec![], true);
// 解读 L795–L798：取消旧连接的控制读、视频接收、单向流分发和看门狗。
/* L0795 */                         read_handle.abort();
/* L0796 */                         video_handle.abort();
/* L0797 */                         uni_handle.abort();
/* L0798 */                         watchdog_handle.abort();
// 解读 L799：通知 writer 解绑旧写流，公共配置队列仍保留。
/* L0799 */                         let _ = writer_tx.send(None);
// 解读 L800：主动关闭旧 QUIC 连接，原因 route。
/* L0800 */                         conn.close(0u32.into(), b"route");
// 解读 L801–L804：尝试创建目标线路端点；失败时尝试切回相反模式。
/* L0801 */                         if let Err(e) = route.switch(want).await {
/* L0802 */                             log!("route: {e:#}; back to the one before");
/* L0803 */                             let back = !want;
/* L0804 */                             if let Err(e) = route.switch(back).await {
// 解读 L805–L811：若回退也失败，标记退出、发布断开提示，稍候关闭窗口并结束监督任务。
/* L0805 */                                 log!("route: {e:#}");
/* L0806 */                                 sh.quit.store(true, Ordering::Release);
/* L0807 */                                 closed_status(tr("连接已断开", "Disconnected").to_string());
/* L0808 */                                 crate::toolbar::closed(tr("连接已断开", "Disconnected"));
/* L0809 */                                 tokio::time::sleep(CLOSED_NOTICE).await;
/* L0810 */                                 window::close();
/* L0811 */                                 return;
/* L0812 */                             }
// 解读 L813：回退成功时同步线路 UI 为实际恢复的模式。
/* L0813 */                             crate::quality::line_used(back, true);
/* L0814 */                         }
// 解读 L815：记录当前端点租约，后续新连接和退出清理使用它。
/* L0815 */                         *sh.active_ep.lock().unwrap() = route.lease.clone();
/* L0816 */                     }
```

### 9.22 被动关闭：判断结束或重连（L817–L884）

```rust
// 解读 L817–L820：被动关闭先断开剪贴板绑定。
/* L0817 */                     Err(reason) => {
/* L0818 */                         if let Some(clipboard) = &clipboard {
/* L0819 */                             clipboard.disconnect();
/* L0820 */                         }
// 解读 L821–L822：清理输入连接和远端锁屏状态。
/* L0821 */                         window::game_mouse::connected(false);
/* L0822 */                         window::set_remote_lock_state(false, false);
// 解读 L823：读取看门狗是否判定远端静默。
/* L0823 */                         let silent = sh.silent.load(Ordering::SeqCst);
// 解读 L824：检查用户是否已关窗或会话已经决定退出；这种情况下不应重拨。
/* L0824 */                         let leaving = sh.quit.load(Ordering::Relaxed) || wstate.closed.load(Ordering::Relaxed);
// 解读 L825–L831：决定是否允许重连：正在退出则否；配对分屏遇隐私重绑定则 Privacy；其余根据关闭原因归类 Lost/Handoff 或终止。
/* L0825 */                         let why = if leaving {
/* L0826 */                             None
/* L0827 */                         } else if paired_child && privacy_rebind(&reason) {
/* L0828 */                             Some(Rejoin::Privacy)
/* L0829 */                         } else {
/* L0830 */                             rejoin_for(&reason, silent)
/* L0831 */                         };
// 解读 L832：无法重连时进入终止分支。
/* L0832 */                         let Some(why_rejoin) = why else {
// 解读 L833–L841：分屏的目标显示器已消失或采集失败，直接关闭窗口，不走延迟提示和重连。
/* L0833 */                             if window::detached()
/* L0834 */                                 && (terminal_close_code(&reason) == Some(crate::proto::CLOSE_DISPLAY_UNAVAILABLE)
/* L0835 */                                     || private_capture_failure(&reason).is_some())
/* L0836 */                             {
/* L0837 */                                 log!("detached display closed/unavailable; closing window immediately");
/* L0838 */                                 sh.quit.store(true, Ordering::Release);
/* L0839 */                                 closed_status(why_closed(&reason).unwrap_or_else(|| close_text(crate::proto::CLOSE_DISPLAY_UNAVAILABLE).into()));
/* L0840 */                                 window::close();
/* L0841 */                                 return;
/* L0842 */                             }
// 解读 L843–L844：优先获取明确关闭原因，否则用静默原因；没有应展示的原因时直接结束监督任务。
/* L0843 */                             let why = why_closed(&reason).or_else(|| silent.then(|| silent_text().into()));
/* L0844 */                             let Some(why) = why else { return };
// 解读 L845–L846：记录断开原因和距最后一帧的时间；没显示过画面时日志为 NaN。
/* L0845 */                             let since = sh.last_picture.lock().unwrap().map_or(f64::NAN, |t| t.elapsed().as_secs_f64());
/* L0846 */                             log!("connection closed: {reason} ({why}); last picture {since:.2} s before");
// 解读 L847–L852：标记退出，发布关闭状态/工具栏提示，等待 CLOSED_NOTICE 后关闭窗口，结束任务。
/* L0847 */                             sh.quit.store(true, Ordering::Release);
/* L0848 */                             closed_status(why.clone());
/* L0849 */                             crate::toolbar::closed(&why);
/* L0850 */                             tokio::time::sleep(CLOSED_NOTICE).await;
/* L0851 */                             window::close();
/* L0852 */                             return;
/* L0853 */                         };
// 解读 L854：保留允许重连的具体类型，后面决定退避和是否重新授权。
/* L0854 */                         rejoin = Some(why_rejoin);
// 解读 L855–L860：Privacy：把分屏画面置为等待态并唤醒渲染，显示等待当前屏幕可用。
/* L0855 */                         let text = match why_rejoin {
/* L0856 */                             Rejoin::Privacy => {
/* L0857 */                                 popout_picture_wait(true);
/* L0858 */                                 frames.wake();
/* L0859 */                                 tr("窗口已暂停，等待此屏可用", "Window paused until this display is available")
/* L0860 */                             }
// 解读 L861–L864：Handoff：提示远端正在交接后台服务。
/* L0861 */                             Rejoin::Handoff => {
/* L0862 */                                 log!("host is handing off (CLOSE_HANDOFF); reconnecting...");
/* L0863 */                                 tr("对方正在切换后台服务，正在重连…", "Remote PC switching to service, reconnecting…")
/* L0864 */                             }
// 解读 L865–L868：Lost：提示连接丢失，日志区分远端静默和其他网络原因。
/* L0865 */                             Rejoin::Lost => {
/* L0866 */                                 log!("connection lost ({}); reconnecting...", if silent { "host silent".to_string() } else { reason.to_string() });
/* L0867 */                                 tr("连接中断，正在重连…", "Connection lost, reconnecting…")
/* L0868 */                             }
/* L0869 */                         };
// 解读 L870–L873：清理旧会话的分屏能力及私有画面状态。
/* L0870 */                         local().popouts.store(false, Ordering::Release);
/* L0871 */                         local().private_switch.store(false, Ordering::Release);
/* L0872 */                         local().hub.clear();
/* L0873 */                         clear_private_popout();
// 解读 L874–L876：标记重连，暂停正常连接状态并更新工具栏。
/* L0874 */                         sh.reconnecting.store(true, Ordering::SeqCst);
/* L0875 */                         sh.paused.begin_reconnect(status);
/* L0876 */                         crate::toolbar::update(crate::toolbar::Tone::Fair, text.into(), vec![], true);
// 解读 L877–L881：取消旧连接的四个任务，并解绑 writer，准备新的连接尝试。
/* L0877 */                         read_handle.abort();
/* L0878 */                         video_handle.abort();
/* L0879 */                         uni_handle.abort();
/* L0880 */                         watchdog_handle.abort();
/* L0881 */                         let _ = writer_tx.send(None);
/* L0882 */                     }
/* L0883 */                 }
/* L0884 */
```

### 9.23 Privacy 隔离与重连预算（L885–L932）

```rust
/* L0885 */                 // 隐私模式下，分离窗口必须重新取得指定屏幕的授权。先等旧视频任务完全退出再清空帧队列，
/* L0886 */                 // 防止旧任务在清空后又写入上一块屏幕的画面。
// 解读 L887：rescope 为 true 表示重新取得指定显示器的授权，而非普通网络重拨。
/* L0887 */                 let rescope = rejoin == Some(Rejoin::Privacy);
// 解读 L888–L892：先 await 已被 abort 的旧视频任务确实结束，再清空旧帧队列，防止旧生产者重新塞入上一授权画面。
/* L0888 */                 if rescope {
/* L0889 */                     // Close the old producer completely before discarding any old queued video.
/* L0890 */                     let _ = (&mut video_handle).await;
/* L0891 */                     let _ = frames.take_wait(Duration::ZERO);
/* L0892 */                 }
// 解读 L893–L894：记录本轮重连起点及 REJOIN_FOR 截止时间；当前常量为 45 秒。
/* L0893 */                 let started = Instant::now();
/* L0894 */                 let deadline = started + REJOIN_FOR;
// 解读 L895–L899：Lost/Handoff 创建带退避和截止时间的重试调度器；主动切线和 Privacy 不使用该调度器。
/* L0895 */                 let mut attempts = match rejoin {
/* L0896 */                     Some(Rejoin::Lost) => Some(RejoinAttempts::new(CoreRejoin::Lost, started, deadline)),
/* L0897 */                     Some(Rejoin::Handoff) => Some(RejoinAttempts::new(CoreRejoin::Handoff, started, deadline)),
/* L0898 */                     _ => None,
/* L0899 */                 };
// 解读 L900：用于主动切线/Privacy 的首次尝试是否立即执行。
/* L0900 */                 let mut first_attempt = true;
// 解读 L901：保存远端明确拒绝原因，避免被重连超时覆盖。
/* L0901 */                 let mut terminal_reason: Option<ConnectionError> = None;
// 解读 L902：保存成功接纳的新连接资源；初始没有。
/* L0902 */                 let mut reconnected = None;
// 解读 L903：本次尝试的授权版本初始取已绑定版本。
/* L0903 */                 let mut attempt_scope = bound_scope;
// 解读 L904：记录同一授权版本下允许的短暂布局忙重试次数。
/* L0904 */                 let mut layout_retries = (bound_scope, 0);
// 解读 L905–L908：重拨内循环首先检查 quit 和窗口关闭，退出时结束整个监督任务。
/* L0905 */                 loop {
/* L0906 */                     if sh.quit.load(Ordering::Relaxed) || wstate.closed.load(Ordering::Relaxed) {
/* L0907 */                         return;
/* L0908 */                     }
/* L0909 */                     // 普通重连受 REJOIN_FOR 限制。重新授权时等待主窗口为固定屏幕提供新版本的授权，
/* L0910 */                     // 主窗口断开后保留暂停窗口并结束重连任务。
// 解读 L911–L914：普通重连在循环边界检查 45 秒截止时间；Privacy 等待授权不受这一条件限制。
/* L0911 */                     let now = Instant::now();
/* L0912 */                     if !rescope && now >= deadline {
/* L0913 */                         break;
/* L0914 */                     }
// 解读 L915–L924：Privacy 下若主窗口已经断开，保留分屏暂停窗口并停止重连监督，不主动关闭该分屏窗口。
/* L0915 */                     if rescope {
/* L0916 */                         if crate::popout_link::ended() {
/* L0917 */                             crate::toolbar::update(
/* L0918 */                                 crate::toolbar::Tone::Fair,
/* L0919 */                                 tr("主窗口已断开，此窗口已暂停", "Parent disconnected; this window is paused").into(),
/* L0920 */                                 vec![],
/* L0921 */                                 true,
/* L0922 */                             );
/* L0923 */                             return;
/* L0924 */                         }
// 解读 L925：获取分屏固定的显示器标识，不能随意换成其他屏幕。
/* L0925 */                         let pin = window::pinned_display().unwrap_or_default();
// 解读 L926–L929：等待比 bound_scope 更新且对应固定显示器的授权；没等到时 200ms 后重试。
/* L0926 */                         let Some((revision, grant)) = crate::popout_link::next(bound_scope, &pin) else {
/* L0927 */                             tokio::time::sleep(Duration::from_millis(200)).await;
/* L0928 */                             continue;
/* L0929 */                         };
// 解读 L930–L931：记录新的授权版本，并更新子窗口后续 Hello 使用的 grant。
/* L0930 */                         attempt_scope = revision;
/* L0931 */                         *local().child_grant.lock().unwrap() = grant;
/* L0932 */                     }
```

### 9.24 中继回退与退避调度（L933–L967）

```rust
// 解读 L933–L940：未绑定测试中继且只走中转长时间失败（RELAY_TRY 当前 10 秒）时提示回退自动线路。
/* L0933 */                     if route.relay_only && !route.link.testing_relay() && started.elapsed() >= RELAY_TRY {
/* L0934 */                         log!("no connection through the relay in {} s: 自动 instead", RELAY_TRY.as_secs());
/* L0935 */                         crate::toolbar::update(
/* L0936 */                             crate::toolbar::Tone::Fair,
/* L0937 */                             tr("中转连不上，改回自动…", "Relay unreachable, back to Auto…").into(),
/* L0938 */                             vec![],
/* L0939 */                             true,
/* L0940 */                         );
// 解读 L941–L944：创建自动模式端点；失败则退出重拨内循环。
/* L0941 */                         if let Err(e) = route.switch(false).await {
/* L0942 */                             log!("route: {e:#}");
/* L0943 */                             break;
/* L0944 */                         }
// 解读 L945–L946：发布回退后的端点并同步线路 UI。
/* L0945 */                         *sh.active_ep.lock().unwrap() = route.lease.clone();
/* L0946 */                         crate::quality::line_used(false, true);
/* L0947 */                     }
/* L0948 */                     // The first try at once after a 线路 change or a lost
/* L0949 */                     // connection (then 0.5, 1, 2 s apart); the host handing
/* L0950 */                     // off needs a moment first.
// 解读 L951–L955：Lost/Handoff 从 RejoinAttempts 获取下次退避；超预算得到 None，结束尝试。
/* L0951 */                     let wait = match &mut attempts {
/* L0952 */                         Some(attempts) => match attempts.next_delay(now) {
/* L0953 */                             Some(d) => d,
/* L0954 */                             None => break,
/* L0955 */                         },
// 解读 L956：无调度器且第一次尝试时立即执行。
/* L0956 */                         None if first_attempt => Duration::ZERO,
// 解读 L957：Privacy 的后续尝试间隔为 1 秒。
/* L0957 */                         None if rescope => Duration::from_secs(1),
// 解读 L958–L959：其他无调度器尝试最多等待 1 秒且不超过剩余预算。
/* L0958 */                         None => Duration::from_secs(1).min(deadline.saturating_duration_since(now)),
/* L0959 */                     };
// 解读 L960–L963：非零延迟时异步等待，然后标记首次尝试已用过。
/* L0960 */                     if !wait.is_zero() {
/* L0961 */                         tokio::time::sleep(wait).await;
/* L0962 */                     }
/* L0963 */                     first_attempt = false;
// 解读 L964–L966：等待后再次检查退出，防止用户在 sleep 期间关闭窗口还继续拨号。
/* L0964 */                     if sh.quit.load(Ordering::Relaxed) || wstate.closed.load(Ordering::Relaxed) {
/* L0965 */                         return;
/* L0966 */                     }
/* L0967 */
```

### 9.25 刷新路由并拨号（L968–L1001）

```rust
// 解读 L968–L971：通过本机节点刷新候选地址/中继；失败记录后继续重拨循环。
/* L0968 */                     if let Err(e) = route.refresh_from_node().await {
/* L0969 */                         log!("refresh route: {e:#}");
/* L0970 */                         continue;
/* L0971 */                     }
// 解读 L972：更新 Shared 的当前端点租约。
/* L0972 */                     *sh.active_ep.lock().unwrap() = route.lease.clone();
// 解读 L973–L975：刷新后再次检查退出标志。
/* L0973 */                     if sh.quit.load(Ordering::Relaxed) || wstate.closed.load(Ordering::Relaxed) {
/* L0974 */                         return;
/* L0975 */                     }
/* L0976 */
// 解读 L977–L978：以 5 秒限制尝试连接远端，成功取得候选 new_conn。
/* L0977 */                     let new_conn = match route.dial(Duration::from_secs(5)).await {
/* L0978 */                         net::DialResult::Connected(c) => c,
// 解读 L979–L986：拨号失败或超时只记录，继续下一次尝试。
/* L0979 */                         net::DialResult::Failed(e) => {
/* L0980 */                             log!("reconnect dial failed: {e:#}");
/* L0981 */                             continue;
/* L0982 */                         }
/* L0983 */                         net::DialResult::TimedOut => {
/* L0984 */                             log!("reconnect dial timed out");
/* L0985 */                             continue;
/* L0986 */                         }
/* L0987 */                     };
// 解读 L988–L992：若拨号期间用户关窗，立即按主动/被动退出原因关闭刚建的新连接并结束任务。
/* L0988 */                     if sh.quit.load(Ordering::Acquire) || wstate.closed.load(Ordering::Acquire) {
/* L0989 */                         let (code, reason) = viewer_close(sh.leaving_voluntarily(&wstate));
/* L0990 */                         new_conn.close(code.into(), reason);
/* L0991 */                         return;
/* L0992 */                     }
// 解读 L993–L1001：Windows 为候选连接重建输入循环防护；失败关闭候选连接并停止本轮重连。
/* L0993 */                     #[cfg(windows)]
/* L0994 */                     match crate::keys::connection_inject_tag(&dev_id, &new_conn) {
/* L0995 */                         Ok(tag) => window::set_inject_loop_guard(tag),
/* L0996 */                         Err(e) => {
/* L0997 */                             log!("reconnect: {e:#}");
/* L0998 */                             new_conn.close(0u32.into(), b"input loop guard unavailable");
/* L0999 */                             break;
/* L1000 */                         }
/* L1001 */                     }
```

### 9.26 重连控制流打开与拒绝判定（L1002–L1024）

```rust
/* L1002 */                     // QUIC 建连只是第一步，还要重新打开控制流并发送当前配置。打开或写入失败时检查主机
/* L1003 */                     // 是否明确拒绝连接，避免反复重试。分离窗口的授权问题可转为等待下一版本。
// 解读 L1004–L1005：最多等 5 秒在候选 QUIC 连接打开双向控制流。
/* L1004 */                     let (mut new_send, new_recv) = match tokio::time::timeout(Duration::from_secs(5), new_conn.open_bi()).await {
/* L1005 */                         Ok(Ok(s)) => s,
// 解读 L1006–L1014：打开失败时检查是否为远端明确拒绝；Privacy 可将暂时布局问题转为等新授权，否则保存拒绝并停止重试。
/* L1006 */                         Ok(Err(e)) => {
/* L1007 */                             log!("reconnect open_bi failed: {e:#}");
/* L1008 */                             if let Some(reason) = check_terminal_refusal(&new_conn).await {
/* L1009 */                                 if rescope && park_refused_scope(&reason, attempt_scope, &mut bound_scope, &mut layout_retries) {
/* L1010 */                                     continue;
/* L1011 */                                 }
/* L1012 */                                 terminal_reason = Some(reason);
/* L1013 */                                 break;
/* L1014 */                             }
// 解读 L1015–L1017：普通打开失败关闭候选连接，再试下一轮。
/* L1015 */                             new_conn.close(0u32.into(), b"retry");
/* L1016 */                             continue;
/* L1017 */                         }
// 解读 L1018–L1022：打开控制流超时也关闭候选连接并重试。
/* L1018 */                         Err(_) => {
/* L1019 */                             log!("reconnect open_bi timed out");
/* L1020 */                             new_conn.close(0u32.into(), b"retry");
/* L1021 */                             continue;
/* L1022 */                         }
/* L1023 */                     };
/* L1024 */
```

### 9.27 重连 Hello 与最新配置（L1025–L1054）

```rust
// 解读 L1025：重读当前画质选择，不能照搬首次连接时的配置。
/* L1025 */                     let choice = crate::quality::choice();
// 解读 L1026–L1029：取当前屏幕适配参数；无有效尺寸时回退首次记录的 init_screen。
/* L1026 */                     let screen = match crate::quality::screen() {
/* L1027 */                         s if s.size == (0, 0) => init_screen,
/* L1028 */                         s => s,
/* L1029 */                     };
// 解读 L1030–L1033：主窗口重置虚拟显示器和 DPI 会话状态，为新连接重新同步。
/* L1030 */                     if primary {
/* L1031 */                         window::reset_vdisplay_memory();
/* L1032 */                         window::reset_session_monitor_dpi();
/* L1033 */                     }
// 解读 L1034：依据当前屏幕生成画质请求。
/* L1034 */                     let quality = choice.quality(screen);
// 解读 L1035：主窗口生成应恢复的虚拟显示器配置，分屏使用空列表。
/* L1035 */                     let restore = if primary { crate::quality::restore_vdisplays(&dev_id, view_only) } else { Vec::new() };
// 解读 L1036：用最新能力、身份/授权证明和画质构建新 Hello。
/* L1036 */                     let hello = desktop_hello(&mut hello_caps, route.link.proof(), quality, hello_vdisplay(&dev_id, view_only, true), restore);
// 解读 L1037–L1042：异步写 Hello；主窗口额外写音频配置；这一片段本身没有独立 timeout 包住写操作。
/* L1037 */                     if let Err(e) = async {
/* L1038 */                         new_send.write_all(&hello.encode()).await?;
/* L1039 */                         if primary { new_send.write_all(&Msg::Audio(crate::audio::config::choice()).encode()).await } else { Ok(()) }
/* L1040 */                     }
/* L1041 */                     .await
/* L1042 */                     {
// 解读 L1043–L1050：Hello 写失败先检查明确拒绝；Privacy 的可等待授权问题继续等，否则保存终止原因。
/* L1043 */                         log!("reconnect send hello failed: {e:#}");
/* L1044 */                         if let Some(reason) = check_terminal_refusal(&new_conn).await {
/* L1045 */                             if rescope && park_refused_scope(&reason, attempt_scope, &mut bound_scope, &mut layout_retries) {
/* L1046 */                                 continue;
/* L1047 */                             }
/* L1048 */                             terminal_reason = Some(reason);
/* L1049 */                             break;
/* L1050 */                         }
// 解读 L1051–L1053：没有明确拒绝时关闭候选连接，继续尝试。
/* L1051 */                         new_conn.close(0u32.into(), b"retry");
/* L1052 */                         continue;
/* L1053 */                     }
/* L1054 */
```

### 9.28 候选连接接收任务（L1055–L1086）

```rust
// 解读 L1055–L1059：清除上条连接遗留的阻塞、等待、隐私及锁屏状态。
/* L1055 */                     sh.hint.store(crate::proto::HINT_NONE, Ordering::SeqCst);
/* L1056 */                     window::set_no_display(false);
/* L1057 */                     sh.waiting.store(false, Ordering::SeqCst);
/* L1058 */                     window::set_privacy_screen(false, String::new(), true, false);
/* L1059 */                     window::set_remote_lock_state(false, false);
/* L1060 */                     // 先为候选连接启动接收任务。普通重连可并行接收视频，重新授权时要等到屏幕确认后
/* L1061 */                     // 才调用 start_video，因此用 take 将事件接收端只移交一次。
// 解读 L1062：创建本候选连接的 Info 通道。
/* L1062 */                     let (info_tx, mut info_rx) = mpsc::unbounded_channel::<(u32, u32, String)>();
// 解读 L1063–L1064：创建接收事件通道并将接收端包成 Option，供延后启动视频时唯一取走。
/* L1063 */                     let (rx_ev_tx, rx_ev_rx) = mpsc::unbounded_channel();
/* L1064 */                     let mut rx_ev_rx = Some(rx_ev_rx);
// 解读 L1065：发布当前候选连接的接收事件发送器。
/* L1065 */                     *sh.rx_events.lock().unwrap() = Some(rx_ev_tx.clone());
// 解读 L1066：为候选连接新建剪贴板接收状态，避免沿用旧连接数据。
/* L1066 */                     let new_clip = clipboard.as_ref().map(|_| Arc::new(crate::clipsync::PendingClip::default()));
// 解读 L1067–L1073：在当前 runtime 内启动候选连接的单向流分发任务，返回可取消句柄。
/* L1067 */                     let new_uni = tokio::spawn(crate::session_log::task(crate::uni_demux::dispatch(
/* L1068 */                         new_conn.clone(),
/* L1069 */                         crate::uni_demux::ClipTarget::Viewer(new_clip.as_ref().map(Arc::downgrade)),
/* L1070 */                         primary.then(|| audio_tx.clone()),
/* L1071 */                         Some(rx_ev_tx),
/* L1072 */                     )))
/* L1073 */                     .abort_handle();
// 解读 L1074–L1083：启动候选控制读取，接入 Shared/帧队列/Info 通道并取得本连接锁定键和 DPI 状态。
/* L1074 */                     let (new_read, lock_keys, dpi) = spawn_ctrl_read(
/* L1075 */                         &rt_handle,
/* L1076 */                         sh.clone(),
/* L1077 */                         frames.clone(),
/* L1078 */                         new_recv,
/* L1079 */                         new_clip.clone(),
/* L1080 */                         info_tx,
/* L1081 */                         route.public_pause_route(&new_conn),
/* L1082 */                         !view_only,
/* L1083 */                     );
// 解读 L1084–L1086：符合条件时监测候选连接的 LAN 热升级。
/* L1084 */                     if let Some((lan_ep, lan_conn)) = route.lan_upgrade_route(&new_conn) {
/* L1085 */                         tokio::spawn(crate::session_log::task(connection::watch_lan_upgrade(lan_ep, lan_conn)));
/* L1086 */                     }
```

### 9.29 延后启动 Privacy 视频（L1087–L1102）

```rust
// 解读 L1087：创建新连接专属首帧跟踪器。
/* L1087 */                     let first_video = rc_viewer::session::FirstVideo::default();
// 解读 L1088：创建新连接专属出站控制队列，避免旧 NeedKey 泄漏到新连接。
/* L1088 */                     let (conn_ctrl_tx, conn_ctrl_rx) = mpsc::unbounded_channel::<Msg>();
// 解读 L1089–L1100：定义延后启动视频的闭包；把当前连接、帧队列、首帧信号、模拟配置和音频通道交给 video_rx。rx_ev_rx.take() 确保事件接收端只交付一次。
/* L1089 */                     let mut start_video = || {
/* L1090 */                         tokio::spawn(crate::session_log::task(video_rx::run(
/* L1091 */                             new_conn.clone(),
/* L1092 */                             frames.clone(),
/* L1093 */                             first_video.received.clone(),
/* L1094 */                             conn_ctrl_tx.clone(),
/* L1095 */                             rx_ev_rx.take(),
/* L1096 */                             counters.clone(),
/* L1097 */                             (sim_loss > 0.0).then(|| crate::lossim::LossSim::new(sim_loss, sim_burst, now_us() ^ 0x9E37_79B9_7F4A_7C15)),
/* L1098 */                             primary.then(|| audio_tx.clone()),
/* L1099 */                         )))
/* L1100 */                     };
// 解读 L1101–L1102：普通重连立即接收视频；Privacy 重新授权时先不启动视频生产，等确认确切屏幕后再接入帧队列。
/* L1101 */                     // In a privacy handoff do not let a candidate produce pixels before the host accepts the exact display.
/* L1102 */                     let mut new_video = (!rescope).then(&mut start_video);
```

### 9.30 候选连接 Info/授权就绪等待（L1103–L1140）

```rust
// 解读 L1103–L1105：为本次候选连接设定普通 Info 截止 18 秒和用户确认截止 55 秒。
/* L1103 */                     let info_started = Instant::now();
/* L1104 */                     let info_deadline = info_started + Duration::from_secs(18);
/* L1105 */                     let waiting_deadline = info_started + Duration::from_secs(55);
// 解读 L1106：进入候选连接的握手就绪等待循环。
/* L1106 */                     let ready = loop {
// 解读 L1107–L1115：用户退出时，解除剪贴板并取消本轮所有候选接收任务；视频可能尚未启动，因此按 Option 处理。
/* L1107 */                         if sh.quit.load(Ordering::Relaxed) || wstate.closed.load(Ordering::Relaxed) {
/* L1108 */                             if let Some(clipboard) = &clipboard {
/* L1109 */                                 clipboard.disconnect();
/* L1110 */                             }
/* L1111 */                             new_read.abort();
/* L1112 */                             if let Some(v) = &new_video {
/* L1113 */                                 v.abort();
/* L1114 */                             }
/* L1115 */                             new_uni.abort();
// 解读 L1116–L1119：按主动/被动退出原因关闭候选连接，直接结束监督任务。
/* L1116 */                             let voluntary = sh.leaving_voluntarily(&wstate);
/* L1117 */                             let (code, reason) = viewer_close(voluntary);
/* L1118 */                             new_conn.close(code.into(), reason);
/* L1119 */                             return;
/* L1120 */                         }
// 解读 L1121–L1123：普通重连若远端处于暂停/阻塞态，可以视为就绪；Privacy 不允许用占位提示跳过确切屏幕确认。
/* L1121 */                         if !rescope && (sh.paused.load(Ordering::SeqCst) || is_blocking_hint(sh.hint.load(Ordering::SeqCst))) {
/* L1122 */                             break true;
/* L1123 */                         }
/* L1124 */                         // While the host asks its user, allow up to 55s (covering 30s
/* L1125 */                         // host confirmation + wake/privacy headroom) before timing out.
// 解读 L1126：根据当前是否等待远端用户确认，选择 55 秒或 18 秒的同起点截止时间。
/* L1126 */                         let active_deadline = if sh.waiting.load(Ordering::SeqCst) { waiting_deadline } else { info_deadline };
// 解读 L1127–L1130：饱和计算剩余时间；零表示本次候选等待超时，ready=false。
/* L1127 */                         let rem = active_deadline.saturating_duration_since(Instant::now());
/* L1128 */                         if rem.is_zero() {
/* L1129 */                             break false;
/* L1130 */                         }
// 解读 L1131–L1134：收到 Info 则 ready=true；Info 通道关闭则 false。重连时尺寸更新由控制读任务直接同步，不在这里再次创建窗口。
/* L1131 */                         tokio::select! {
/* L1132 */                             r = info_rx.recv() => {
/* L1133 */                                 break r.is_some();
/* L1134 */                             }
// 解读 L1135–L1137：候选连接关闭则本轮不接纳。
/* L1135 */                             _ = new_conn.closed() => {
/* L1136 */                                 break false;
/* L1137 */                             }
// 解读 L1138–L1140：最多每 100ms 醒来检查退出和暂停/等待状态。
/* L1138 */                             _ = tokio::time::sleep(rem.min(Duration::from_millis(100))) => {}
/* L1139 */                         }
/* L1140 */                     };
```

### 9.31 提交候选或撤销失败任务（L1141–L1178）

```rust
/* L1141 */                     // 等待画面参数期间主窗口可能再次更改授权。提交新连接前重新核对版本，
/* L1142 */                     // 若已过期就撤销本轮任务，不能把旧授权对应的画面交给渲染线程。
// 解读 L1143–L1145：提交前再次核对 Privacy 授权版本：等待 Info 期间主窗口可能又更新了授权，旧版本不能接纳。
/* L1143 */                     let scope_current = !rescope
/* L1144 */                         || crate::popout_link::next(bound_scope, &window::pinned_display().unwrap_or_default())
/* L1145 */                             .is_some_and(|(v, _)| v == attempt_scope);
// 解读 L1146：同时满足就绪、授权有效和连接未关闭，才提交候选连接。
/* L1146 */                     if ready && scope_current && new_conn.close_reason().is_none() {
// 解读 L1147–L1149：绑定候选连接的剪贴板同步。
/* L1147 */                         if let (Some(clipboard), Some(clip)) = (&clipboard, new_clip) {
/* L1148 */                             clipboard.bind(&new_conn, plain_tx.clone(), clip);
/* L1149 */                         }
// 解读 L1150–L1154：Privacy 接纳成功后更新已绑定授权版本，解除画面等待并唤醒渲染。
/* L1150 */                         if rescope {
/* L1151 */                             bound_scope = attempt_scope;
/* L1152 */                             popout_picture_wait(false);
/* L1153 */                             frames.wake();
/* L1154 */                         }
// 解读 L1155：已有视频任务则取出；Privacy 尚未启动时现在才启动视频接收。
/* L1155 */                         let running = new_video.take().unwrap_or_else(start_video);
// 解读 L1156–L1157：打包所有成功资源并退出重拨内循环，但尚未完成 writer 和 Shared 的最终切换。
/* L1156 */                         reconnected = Some((new_conn, new_send, new_read, running, new_uni, lock_keys, dpi, first_video, conn_ctrl_rx));
/* L1157 */                         break;
/* L1158 */                     }
// 解读 L1159–L1161：候选未接纳时解除剪贴板绑定。
/* L1159 */                     if let Some(clipboard) = &clipboard {
/* L1160 */                         clipboard.disconnect();
/* L1161 */                     }
// 解读 L1162：取消候选控制读任务。
/* L1162 */                     new_read.abort();
// 解读 L1163–L1166：若候选视频已启动，取消并 await 它退出，避免失败生产者继续写帧。
/* L1163 */                     if let Some(v) = new_video {
/* L1164 */                         v.abort();
/* L1165 */                         let _ = v.await;
/* L1166 */                     }
// 解读 L1167–L1168：取消单向流任务并保持 writer 解绑。
/* L1167 */                     new_uni.abort();
/* L1168 */                     let _ = writer_tx.send(None);
// 解读 L1169–L1175：再次检查终止拒绝，Privacy 可等待新授权，否则保存明确原因并结束尝试。
/* L1169 */                     if let Some(reason) = check_terminal_refusal(&new_conn).await {
/* L1170 */                         if rescope && park_refused_scope(&reason, attempt_scope, &mut bound_scope, &mut layout_retries) {
/* L1171 */                             continue;
/* L1172 */                         }
/* L1173 */                         terminal_reason = Some(reason);
/* L1174 */                         break;
/* L1175 */                     }
// 解读 L1176–L1177：其余失败以 retry 原因关闭候选连接，继续内循环。
/* L1176 */                     new_conn.close(0u32.into(), b"retry");
/* L1177 */                 }
/* L1178 */
```

### 9.32 明确拒绝与重试结束（L1179–L1210）

```rust
/* L1179 */                 // 明确拒绝和重试耗尽分别处理，避免用超时提示覆盖主机返回的具体原因。
// 解读 L1180–L1181：如果记录了明确拒绝，按分屏/关闭原因/隐私错误选择立即关闭或先提示后关闭。
/* L1180 */                 if let Some(reason) = terminal_reason {
/* L1181 */                     match reconnect_refusal_action(window::detached(), &reason, window::privacy_error().as_deref()) {
// 解读 L1182–L1187：目标分屏已不可用等情况：记录、置 quit、发布关闭状态并立即关闭窗口。
/* L1182 */                         ReconnectRefusal::CloseImmediately(why) => {
/* L1183 */                             log!("detached display closed/unavailable during reconnect ({reason}); closing window immediately");
/* L1184 */                             sh.quit.store(true, Ordering::Release);
/* L1185 */                             closed_status(why.clone());
/* L1186 */                             window::close();
/* L1187 */                         }
// 解读 L1188–L1195：普通明确拒绝：保留原因显示在工具栏，等待 CLOSED_NOTICE 后关闭窗口。
/* L1188 */                         ReconnectRefusal::NotifyAndClose(why) => {
/* L1189 */                             log!("reconnect refused ({reason}): {why}");
/* L1190 */                             sh.quit.store(true, Ordering::Release);
/* L1191 */                             closed_status(why.clone());
/* L1192 */                             crate::toolbar::closed(&why);
/* L1193 */                             tokio::time::sleep(CLOSED_NOTICE).await;
/* L1194 */                             window::close();
/* L1195 */                         }
/* L1196 */                     }
// 解读 L1197：处理完明确拒绝后结束监督任务，不再重拨。
/* L1197 */                     return;
/* L1198 */                 }
// 解读 L1199：解包成功重连结果；没有结果则进入重试耗尽/失败收尾。
/* L1199 */                 let Some((new_conn, new_send, new_read, new_video, new_uni, lock_keys, dpi, first_video, conn_ctrl_rx)) = reconnected else {
// 解读 L1200–L1207：若会话尚未退出，显示重连超时、标记退出并延后关闭窗口；这里也可能由创建端点失败等内循环 break 进入，不必然恰好耗尽 45 秒。
/* L1200 */                     if !sh.quit.load(Ordering::Relaxed) && !wstate.closed.load(Ordering::Relaxed) {
/* L1201 */                         log!("reconnect timed out after {} s", REJOIN_FOR.as_secs());
/* L1202 */                         sh.quit.store(true, Ordering::Release);
/* L1203 */                         closed_status(tr("重连超时", "Reconnect timed out").to_string());
/* L1204 */                         crate::toolbar::closed(tr("重连超时，连接已断开", "Reconnect timed out; disconnected"));
/* L1205 */                         tokio::time::sleep(CLOSED_NOTICE).await;
/* L1206 */                         window::close();
/* L1207 */                     }
// 解读 L1208–L1209：结束监督任务。
/* L1208 */                     return;
/* L1209 */                 };
/* L1210 */
```

### 9.33 正式接纳新连接并替换监督对象（L1211–L1246）

```rust
/* L1211 */                 // 新连接已就绪。重置音频播放状态，更新活动连接，绑定写流并同步控制设置，
/* L1212 */                 // 然后恢复正常状态，替换看门狗和接收任务句柄，继续监听下一次变化。
// 解读 L1213–L1214：记录新连接选中的路径和 RTT。
/* L1213 */                 let (k, addr, rtt) = net::selected_path(&new_conn);
/* L1214 */                 log!("reconnected via {} {addr} (rtt {rtt:.0} ms)", net::path_label(k));
// 解读 L1215–L1217：复用同一个播放器，但请求重置音频状态，以隔离断线前后的播放缓冲。
/* L1215 */                 if let Some(signal) = &audio_reset {
/* L1216 */                     signal.request_reset();
/* L1217 */                 }
// 解读 L1218：把新连接写入 Shared，退出清理和其他任务改用它。
/* L1218 */                 *sh.active_conn.lock().unwrap() = new_conn.clone();
// 解读 L1219：通知跨重连 writer 绑定新发送流、锁定键能力及新连接消息队列。
/* L1219 */                 let _ = writer_tx.send(Some((new_send, lock_keys, conn_ctrl_rx)));
// 解读 L1220：根据新连接能力重新执行 DPI/分辨率恢复。
/* L1220 */                 dpi.lock().unwrap().connected(&sh.ctrl, sh.hint.load(Ordering::Acquire));
// 解读 L1221–L1223：重新同步允许的断开锁屏配置。
/* L1221 */                 if window::privacy_allowed() && !window::detached() {
/* L1222 */                     let _ = sh.ctrl.send(Msg::SetLockOnDisconnect { on: crate::quality::lock_on_disconnect() });
/* L1223 */                 }
// 解读 L1224：恢复游戏鼠标连接状态。
/* L1224 */                 window::game_mouse::connected(true);
// 解读 L1225：重置最近活动时间，给新连接静默监控新的计时基准。
/* L1225 */                 *sh.last_heard.lock().unwrap() = Instant::now();
// 解读 L1226：清除旧连接的 silent 标志。
/* L1226 */                 sh.silent.store(false, Ordering::SeqCst);
// 解读 L1227：清除 reconnecting 标志，使 Ping 等恢复正常工作。
/* L1227 */                 sh.reconnecting.store(false, Ordering::SeqCst);
// 解读 L1228–L1229：报告当前已接纳状态，具体状态会考虑远端暂停。
/* L1228 */                 sh.paused.report_connected(|line| {
/* L1229 */                     status(line);
// 解读 L1230–L1234：区分被动重连成功、切至中继成功、切至自动成功，生成对应提示。
/* L1230 */                     let done = match (handoff_wait, route.relay_only) {
/* L1231 */                         (true, _) => tr("已重连", "Reconnected"),
/* L1232 */                         (false, true) => tr("已切到只走中转", "Now relay only"),
/* L1233 */                         (false, false) => tr("已切到自动线路", "Now on Auto route"),
/* L1234 */                     };
// 解读 L1235–L1236：更新工具栏为成功状态；该回调由 PauseStatus 的状态报告逻辑决定何时执行。
/* L1235 */                     crate::toolbar::update(crate::toolbar::Tone::Good, done.into(), vec![], false);
/* L1236 */                 });
// 解读 L1237：为新连接与新首帧跟踪器建立新的看门狗。
/* L1237 */                 let new_watchdog = spawn_watchdog(&rt_handle, sh.clone(), new_conn.clone(), first_video);
/* L1238 */
// 解读 L1239：监督任务今后监听新连接，而非首次连接。
/* L1239 */                 conn = new_conn;
// 解读 L1240–L1243：替换控制读、视频、单向流、看门狗任务句柄，返回外层监督循环等待下一次变化。
/* L1240 */                 read_handle = new_read;
/* L1241 */                 video_handle = new_video;
/* L1242 */                 uni_handle = new_uni;
/* L1243 */                 watchdog_handle = new_watchdog;
/* L1244 */             }
// 解读 L1245–L1246：结束重连任务定义并完成调度；外部当前线程继续往下走，不等待此任务结束。
/* L1245 */         }));
/* L1246 */     }
```

### 9.34 脚本与 UI 生命周期等待（L1247–L1259）

```rust
// 解读 L1247–L1250：若指定测试脚本，克隆状态和帧队列并在同一 runtime 启动脚本任务。
/* L1247 */     if let Some(path) = a.script.clone() {
/* L1248 */         let (sh, frames) = (sh.clone(), frames.clone());
/* L1249 */         rt.spawn(crate::session_log::task(async move { script_loop(&sh, &frames, &path).await }));
/* L1250 */     }
/* L1251 */     // 当前线程在这里等待窗口关闭。早期窗口已有消息循环，其余窗口由当前线程运行消息循环。
// 解读 L1252–L1254：Windows 早期窗口有自己的 UI 线程和消息循环，当前线程只 wait_closed 等它结束。
/* L1252 */     #[cfg(windows)]
/* L1253 */     if let Some(viewer) = viewer {
/* L1254 */         viewer.wait_closed();
// 解读 L1255–L1257：Windows 普通独立 Viewer 在当前线程进入窗口消息循环。
/* L1255 */     } else {
/* L1256 */         window::run_loop();
/* L1257 */     }
// 解读 L1258–L1259：非 Windows 在当前线程运行平台事件循环，macOS 必须是主线程。
/* L1258 */     #[cfg(not(windows))]
/* L1259 */     window::run_loop();
```

### 9.35 正常退出清理（L1260–L1293）

```rust
/* L1260 */     // 先区分用户主动关闭和后台触发的退出，再设置 quit 阻止继续重连。关闭帧队列并通知
/* L1261 */     // 播放器停止后再等待线程退出，同时趁控制流仍可用请求主机释放按键。
// 解读 L1262–L1264：窗口循环结束后先断开剪贴板，停止向远端同步剪贴板内容。
/* L1262 */     if let Some(c) = &clipboard {
/* L1263 */         c.disconnect();
/* L1264 */     }
// 解读 L1265：只有窗口标记关闭且后台尚未标记 quit，才认定为用户主动关窗。
/* L1265 */     let voluntary = wstate.closed.load(Ordering::Acquire) && !sh.quit.load(Ordering::Acquire);
// 解读 L1266：把主动退出结论写入 Shared，供并发清理/重连判断。
/* L1266 */     sh.user_exit.store(voluntary, Ordering::Release);
// 解读 L1267：置 quit，阻止继续重连并让 Ping 等任务退出。
/* L1267 */     sh.quit.store(true, Ordering::Release);
// 解读 L1268–L1270：取出 Shared 中手柄管理对象并释放本处持有的 Arc，触发相应资源清理。
/* L1268 */     if let Some(gp) = sh.gamepad.lock().unwrap().take() {
/* L1269 */         drop(gp);
/* L1270 */     }
// 解读 L1271：关闭帧队列，唤醒等待帧的渲染线程使其结束。
/* L1271 */     frames.close();
// 解读 L1272：释放 StopPlayback，调用播放信号 request_stop，先发停止信号再等待播放器。
/* L1272 */     drop(audio_stop);
// 解读 L1273：向公共控制队列请求 ReleaseAll，尽量释放远端仍按下的按键；发送错误被忽略，不是收到远端确认。
/* L1273 */     let _ = ctrl_tx.send(Msg::ReleaseAll);
// 解读 L1274：join 渲染线程，等待其结束；线程 panic 结果在此被忽略。
/* L1274 */     let _ = render.join();
// 解读 L1275–L1277：存在播放器时 block_on 等待其阻塞任务完成；结果同样未传播。
/* L1275 */     if let Some((_, player)) = audio {
/* L1276 */         let _ = rt.block_on(player);
/* L1277 */     }
/* L1278 */     // 关闭分离窗口后从 Shared 取出最后一次使用的连接和端点。给待发送的控制消息留出时间，
/* L1279 */     // 再按退出原因关闭连接，并释放本会话拥有的端点。
// 解读 L1280：关闭分屏通信 hub。
/* L1280 */     local().hub.close();
// 解读 L1281：请求关闭分离窗口，调用传入最多 1500ms 的等待参数。
/* L1281 */     window::close_all_detached(Duration::from_millis(1500));
// 解读 L1282–L1283：从 Shared 取最后实际使用的连接和端点；它们可能已经不同于 initial_conn/初始 route。
/* L1282 */     let final_conn = sh.active_conn.lock().unwrap().clone();
/* L1283 */     let final_ep = sh.active_ep.lock().unwrap().clone();
// 解读 L1284–L1285：在 runtime 上异步等待 100ms，给 ReleaseAll 等控制消息一次尽力发送机会，没有协议级交付保证。
/* L1284 */     rt.block_on(async {
/* L1285 */         tokio::time::sleep(Duration::from_millis(100)).await;
// 解读 L1286–L1289：连接尚未关闭时按退出性质发送关闭码：主动关闭使用 CLOSE_USER_EXIT，故障/后台停止使用一般停止码。
/* L1286 */         if final_conn.close_reason().is_none() {
/* L1287 */             let (code, reason) = viewer_close(voluntary);
/* L1288 */             final_conn.close(code.into(), reason);
/* L1289 */         }
// 解读 L1290：释放/关闭本会话拥有的端点；close_owned 会依据租约所有权处理，借用端点不能按独占资源随意关闭。
/* L1290 */         final_ep.close_owned().await;
// 解读 L1291–L1293：清理结束返回 Ok(())；正常走到这里也可能此前展示过会话失败，所有后台错误并不都会转成此函数 Err。
/* L1291 */     });
/* L1292 */     Ok(())
/* L1293 */ }
```

## 10. 正常退出顺序与边界

窗口结束 → 解除剪贴板绑定 → 记录是否用户主动退出 → 设置 quit → 释放手柄 → 关闭帧队列 → 通知播放停止 → 尽力发送 ReleaseAll → 等渲染/播放完成 → 关闭分屏通信与窗口 → 读取最后活动连接/端点 → 给控制消息 100ms 发送机会 → 关闭连接 → close_owned。

ReleaseAll 的入队与等待 100ms 都不等于远端确认释放；发送失败结果在这里忽略。旧连接任务会被 abort，但正常收尾没有逐个 join 所有 Tokio 任务；独立 Viewer 的 runtime 最终由 run_core 的所有者释放。该函数也不会停止独立运行的本机 Host。

阅读时可以把整段代码还原为三个层次：首次就绪之前的同步准备、窗口存续期间的并发任务、窗口结束后的同步回收。重连只更换连接相关资源，窗口生命周期通常持续到最终退出。

## 11. 对照源码入口

- [当前分析函数 session.rs](../../third_party/remote-control/apps/remote-control/src/view/session.rs)：握手后的整个会话。
- [connection.rs](../../third_party/remote-control/apps/remote-control/src/view/connection.rs)：run_core、run_windows、拨号、端点与路由管理。
- [control.rs](../../third_party/remote-control/apps/remote-control/src/view/control.rs)：控制读、DPI 恢复、首帧/静默看门狗、旧输入清理。
- [view/mod.rs](../../third_party/remote-control/apps/remote-control/src/view/mod.rs)：Shared、WindowState 相关上下文、run 入口。
- [Windows window/mod.rs](../../third_party/remote-control/apps/remote-control/src/window/mod.rs)：create、create_instance、reveal、run_loop。
- [mac/viewer.rs](../../third_party/remote-control/apps/remote-control/src/mac/viewer.rs)：macOS 原生窗口创建和事件循环。
- [Runtime CLI view.rs](../../aidesk-runtime/src/cli/view.rs)：公开 view 与 __rc-view 内部命令入口。
- [Runtime remote_service/viewer.rs](../../aidesk-runtime/src/remote_service/viewer.rs)：open_view 启动托管 Viewer 子进程的位置。

验证：逐行编号覆盖 L155–L1293，共 1139 行；所有非空、非原有注释、非纯括号的源码行均在解读范围内。源码快照校验通过。此为静态代码分析，没有启动 GUI、建立远程连接或修改运行逻辑；未运行 npm test。
