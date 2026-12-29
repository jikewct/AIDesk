# 连接期间的 Windows 桌面分辨率

此协议与 `Quality` 的视频编码尺寸限制独立。控制端、Host 共用 `rc-proto::Msg`；TypeScript SDK 通过 Viewer 启动参数 `--desktop-resolution WIDTHxHEIGHT` 选择目标尺寸。

- Host `Info.Streaming` 能力位 `0x40` 表示此连接允许临时更改桌面模式，仅 Windows 的已授权「我的设备」非只读连接公布。
- 控制端在连接的 writer 选定且收到能力位后发送一次 `SetDesktopResolution`，tag 103，负载为大端 `u16 width + u16 height`。支持范围宽 640–7680、高 480–4320，驱动仍须支持具体模式。
- Host 在显示操作队列中切换当前显示器；返回 `DesktopResolutionResult`，tag 104，负载为 `u16 width + u16 height + u16 error长度 + UTF-8 error`。error 为空表示 Windows 已确认尺寸，否则 width/height 为被拒绝的请求尺寸，不能当作实际生效尺寸。
- 实际桌面布局通过既有 Monitors 通知，实际视频尺寸通过 Info 和解码帧更新；继续使用既有关键帧恢复和鼠标映射。
- Host 为每个显示器保存第一次变更前的模式，多连接共享模式，拒绝冲突目标尺寸，最后一个模式持有连接退出时恢复。连接取消后排队中的请求不能再次修改桌面。
- 没有能力位的旧版或其它平台 Host 保持原模式。虚拟屏规格仍使用既有虚拟显示器协议。

共享样例：请求 1920×1080 的完整帧为 `00 00 00 05 67 07 80 04 38`；成功响应为 `00 00 00 07 68 07 80 04 38 00 00`。固定字节测试见 `tests/remote-control/tests/rc_protocol.rs`。
