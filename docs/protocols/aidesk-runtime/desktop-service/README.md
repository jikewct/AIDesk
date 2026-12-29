# Windows 桌面服务本地协议 v2

用户 Host 与 SYSTEM Helper 在相同交互会话通过 `\\.\pipe\AIDesk.Desktop.<session>.v2` 通信。管道保留消息边界，拒绝网络客户端，按会话验证调用者；Host 继续校验管道所有者和 SCM 服务／直属代理 PID。

控制请求与控制响应仍为小型 UTF-8 JSON，`Capture` 请求也是 JSON，例如 `{"command":"Capture","rect":[0,0,1920,1080]}`。截图响应不再序列化成 JSON，不再 PNG 压缩、十六进制编码、解码或交换颜色通道。

## 截图响应

固定 24 字节头部，整数均为小端；随后为未经压缩的二进制数据。图像为顶向下、紧密排列的 BGRA8，alpha 为 255。

| 偏移 | 字节数 | 字段 |
| --- | --- | --- |
| 0 | 4 | 魔数 ASCII `ADBG` |
| 4 | 2 | 版本 2 |
| 6 | 2 | 类型：0 为像素，1 为错误 |
| 8 | 4 | 宽度 |
| 12 | 4 | 高度 |
| 16 | 4 | 每行字节数，必须为 width × 4 |
| 20 | 4 | 数据字节数 |
| 24 | 可变 | BGRA8 像素，或错误的 UTF-8 文本 |

成功响应的数据长度必须等于 width × height × 4，并与本次请求尺寸完全一致。单边最多 16384，总像素最多 16777216。Host 使用自己请求的尺寸确定接收上限，再验证头部与精确长度，不按对端自报尺寸分配缓冲区。错误响应的宽、高、行长度均为 0，错误文本最多 4096 字节。截断、额外字节、未知格式或错误尺寸均拒绝处理。

共享样例见 [v2.json](../../../../third_party/remote-control/docs/protocols/desktop-service/v2.json)，编码／解码测试直接使用该文件。1080p 完整响应为 8294424 字节；这部分数据只经过本机管道，Host → Viewer 仍使用 H.264／HEVC 视频。

## 更新要求

此版本移除 v1 的 PNG／十六进制 JSON 帧格式。用户 Host 和服务目录中的 Helper 必须一起更新；仅执行 `npm run dev` 不会更新 Program Files 内的服务副本。管理员运行新版 Runtime 的 `windows-service install` 后再重启用户 Host。服务本身的 SAS 控制管道仍使用原有协议。
