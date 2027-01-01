# 桌面会话桥接

桥接位于 aidesk-rc::desktop_bridge，底层实现为 remote-control 的 embedded::desktop_bridge。
本地 Runtime 的桌面入口在打开 lobby、view、内部 Viewer 前注入 DesktopHost；host 命令不安装桌面启动器。

## 职责

| 接口 | 职责 |
| --- | --- |
| DesktopHost::viewer_command | 桌面宿主把 rc 的 Viewer 参数映射为本应用的可执行文件和内部子命令，返回尚未启动的 Command |
| DesktopHost::open_terminal | 桌面宿主在当前用户会话打开终端，使用既有身份和目标 endpoint |

宿主回调不访问账号 HTTP，不创建 Node，不提供授权。托管 Viewer 的状态通过 stdout 和进程退出通知返回，详见[状态与排障](viewer.md#状态与排障)。

## 回调如何接入

[cli::run](../../aidesk-runtime/src/cli/mod.rs) 在桌面构建中通过 [prepare_command_environment](../../aidesk-runtime/src/cli/platform.rs)，在 `lobby`、`view` 和 `__rc-view` 入口调用 [desktop_bridge::install](../../aidesk-runtime/src/cli/desktop_bridge.rs)。它把实现了 `DesktopHost` 的 `RuntimeDesktop` 注册到 [rc 的进程内 OnceLock](../../third_party/remote-control/apps/remote-control/src/embedded/desktop_bridge.rs)。每个进程只能安装一次。Viewer 子进程有独立的内存，因此也要安装，才能继续打开分屏或终端。

这里的 `DesktopHost` 指桌面程序提供的回调接口，后台 `runtime::Host` 则拥有设备身份、IPC 和节点。rc 持有会话，AIDesk 决定如何调用本机应用。这样 rc 无需依赖 AIDesk 的命令行结构。调用回调本身不经过 TCP。

### 主窗口和分离窗口

- AIDesk Desktop 调用 [startViewer](../../sdk/aidesk-runtime/typescript/src/viewer.ts) 启动 `__rc-view --managed`。CLI 的 `view <设备码>` 直接在当前进程启动查看器。大厅不提供查看器入口。
- [RuntimeClient::view](../../aidesk-runtime/src/runtime/client/command.rs) 向 `viewer_node` 注入停止信号、`viewer_command` 和 `open_terminal`。主窗口与分离窗口都通过本机 Host 查询线路并校验身份。
- [detach_in](../../third_party/remote-control/apps/remote-control/src/viewer_node/display.rs) 传递显示器、父窗口和线路限制。桥接把 `view` 映射为 `__rc-view`，返回未启动的命令。主窗口再追加密钥路径、配置管道并跟踪子进程。分离窗口通过 stdin 接收父窗口的屏幕授权更新，不能同时启用 `--managed`。

### 从 Viewer 打开终端

终端按钮 → `ViewerDesktop::open_terminal` → `RuntimeDesktop::open_terminal` → `launch_terminal` → `__rc-shell --key <本机密钥路径> <目标端点>`。macOS 通过 AppleScript 调用 Terminal，Windows 优先启动 Windows Terminal，失败后创建新控制台，Linux 依次尝试可用的终端模拟器。新进程核验本机身份后调用 `RuntimeClient::shell`。桥接只负责打开本机终端，后续交互由 rc 使用独立 QUIC 连接传输，详见[远控数据通道](runtime-command-architecture.md#5-连接与会话管理与远控数据的区别)。

## 连接与窗口

设备码仍经 RuntimeClient 请求本地 Runtime 解析。
会话证明、路由和授权仍由既有 rc 流程准备；不把证明或会话密钥放入启动参数或桥接状态事件。

关闭 Viewer 不停止本地 Runtime；附着大厅仍不能停止已有 Host。
终端或其它远控操作结束后，最后一个活动使用会立即移除被控提示与快照中的 `hosting` 状态。
用于避免重复确认的空闲许可仍可缓存，但不计为活动控制；重新使用时恢复提示，多会话场景仅在最后一个使用结束后清除。

## 验证范围

[桥接测试](../../aidesk-runtime/src/cli/desktop_bridge.rs) 检查分屏参数、特殊字符和密钥路径，并拒绝非 Viewer 命令。托管进程退出、状态上报和可见窗口测试见[独立入口验证](viewer.md#独立入口验证)。
