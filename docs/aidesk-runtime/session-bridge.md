# 桌面会话桥接

桥接位于 aidesk-rc::desktop_bridge，底层实现为 remote-control 的 embedded::desktop_bridge。
本地 Runtime 的桌面入口在打开 lobby、view、内部 Viewer 前注入 DesktopHost；host 命令不安装桌面启动器。

## 职责

| 接口 | 职责 |
| --- | --- |
| DesktopHost::viewer_command | 桌面宿主把 rc 的 Viewer 参数映射为本应用的可执行文件和内部子命令，返回尚未启动的 Command |
| DesktopHost::open_terminal | 桌面宿主在当前用户会话打开终端，使用既有身份和目标 endpoint |
| DesktopHost::session_event | 大厅会话状态通知：Connecting、Waiting、Connected、Paused、Closed、Failed、Cancelled |

宿主回调不访问账号 HTTP，不创建 Node，不提供授权；回调必须及时返回，不得重入图形事件循环。
状态通知在会话表锁外执行；终态由大厅会话拥有者在会话函数返回后发布。
它是本进程的桌面集成通知，不是已经实现的跨进程 Runtime 事件订阅 API。

## 回调如何接入

[cli::run](../../aidesk-runtime/src/cli/mod.rs) 在桌面构建中通过 [prepare_command_environment](../../aidesk-runtime/src/cli/platform.rs)，在 `lobby`、`view` 和 `__rc-view` 入口调用 [desktop_bridge::install](../../aidesk-runtime/src/cli/desktop_bridge.rs)。它把实现了 `DesktopHost` 的 `RuntimeDesktop` 注册到 [rc 的进程内 OnceLock](../../third_party/remote-control/apps/remote-control/src/embedded/desktop_bridge.rs)。每个进程只能安装一次。Viewer 子进程有独立的内存，因此也要安装，才能继续打开分屏或终端。

这里的 `DesktopHost` 指桌面程序提供的回调接口，后台 `runtime::Host` 则拥有设备身份、IPC 和节点。rc 持有会话，AIDesk 决定如何调用本机应用。这样 rc 无需依赖 AIDesk 的命令行结构。调用回调本身不经过 TCP。

### 从大厅打开 Viewer 子进程

以 macOS 和 Linux 大厅为例，具体调用见 [lobby/backend.rs](../../third_party/remote-control/apps/remote-control/src/lobby/backend.rs) 和 [内部命令入口](../../aidesk-runtime/src/cli/view.rs)。

1. 大厅准备目标端点和 Viewer 参数，rc 调用 `viewer_command`。AIDesk 检查首个参数为 `view`，把它映射为当前可执行文件的 `__rc-view` 子命令，逐项保留其余参数。
2. 回调返回尚未启动的 Command。rc 补齐密钥路径、配置标准流、启动并跟踪子进程。会话证明经标准输入交付，状态由标准输出回传。
3. 子进程通过 `RuntimeClient::connect_using_device_key_path` 核对本机 Host，使用已有端点打开 Viewer。托管模式保留标准输入以监听父进程生命周期。
4. 大厅将子进程状态转成进程内的 `SessionEvent`。当前 AIDesk 实现只把目标和阶段写到标准错误。rc 在清理后报告终态，并负责异常退出时回收子进程。

直接运行 `view <设备码>` 时，CLI 先解析设备码，再在当前进程启动 Viewer。只有需要另开窗口时才会用到 `viewer_command`。Windows 大厅的主 Viewer 也在进程内运行。

### 从 Viewer 打开终端

终端按钮 → `embedded::open_terminal` → `RuntimeDesktop::open_terminal` → `launch_terminal` → `__rc-shell --key <本机密钥路径> <目标端点>`。macOS 通过 AppleScript 调用 Terminal，Windows 优先启动 Windows Terminal，失败后创建新控制台，Linux 依次尝试可用的终端模拟器。新进程核验本机身份后调用 `RuntimeClient::shell`。桥接只负责打开本机终端，后续交互由 rc 使用独立 QUIC 连接传输，详见[远控数据通道](runtime-command-architecture.md#5-连接与会话管理与远控数据的区别)。

## 连接与窗口

设备码仍经 RuntimeClient 请求本地 Runtime 解析。
会话证明、路由和授权仍由既有 rc 流程准备；不把证明或会话密钥放入启动参数或桥接状态事件。

- Windows 大厅主 Viewer 保留进程内方式，窗口注册和取消仍走原有窗口句柄。
- 其它平台大厅 Viewer 保留用户侧子进程方式，证明通过 stdin 传递，状态通过既有 stdout 协议读取。
- Viewer 分屏副窗也通过宿主 viewer_command 映射启动命令，保留原有管道、显示器参数及日志处理。
- 终端按钮由宿主实现平台启动方式，rc 不再硬编码 __rc-shell。
- rc 的大厅和分屏代码不再硬编码 __rc-view；内部命令名称仅由 aidesk-runtime 掌握。

返回 Command 后，rc 会话拥有者配置管道、启动并等待 Viewer，保留关闭/取消逻辑。
非 Windows 大厅的 Viewer 子进程增加作用域清理，证明写入或状态处理错误返回时也终止并回收子进程。
关闭 Viewer 不停止本地 Runtime；附着大厅仍不能停止已有 Host。
终端或其它远控操作结束后，最后一个活动使用会立即移除被控提示与快照中的 `hosting` 状态。
用于避免重复确认的空闲许可仍可缓存，但不计为活动控制；重新使用时恢复提示，多会话场景仅在最后一个使用结束后清除。

## 验证范围

Windows desktop 构建回归包含 CLI、身份、账号设备 API、Host ownership、终端授权及启动参数映射。
启动参数测试验证包含空格和 shell 字符的内容作为原始参数传递，且非 Viewer 命令被拒绝。
macOS/Linux 的实际窗口激活、子进程与分屏行为仍需对应系统实测；本机测试不代替双机画面、音频和输入验收。
默认 Windows headless 构建仍受既有 rc 条件编译问题阻塞。

完整远控任务 API、跨进程状态订阅以及系统服务与用户会话 helper 不属于本次桌面宿主桥接。
