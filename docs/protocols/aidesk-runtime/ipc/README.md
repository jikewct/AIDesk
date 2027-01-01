# Runtime 本地 IPC

## Host 启动与监听入口

[Host::start_runtime_host](../../../../aidesk-runtime/src/runtime/host.rs) 先取得设备码，失败时直接退出。成功后启动节点，注册远端项目与 AI 处理函数，再调用 `start_local_ipc_server`。本地 IPC 就绪后才启动心跳和账号设备成员刷新。完整顺序见[架构与调用链](../../../aidesk-runtime/runtime-command-architecture.md)。

| 入口 | 启动时机 | 接收和处理 |
| --- | --- | --- |
| [serve_endpoint](../../../../third_party/remote-control/apps/remote-control/src/node/lifecycle.rs) | 节点创建或重建 iroh 端点时 | `accept_loop` 接收跨设备 QUIC 连接，`network_loop` 观察地址变化，启用 LAN 时 `discovery::respond` 应答 UDP 查询 |
| [LocalIpcServer::bind_and_start_listening](../../../../aidesk-runtime/src/runtime/transport/ipc.rs) | Host 注册好远端回调后 | 绑定回环 TCP 并发布 `node-ipc.json`。由 `listen_for_local_ipc_connections` 接收连接，`handle_local_ipc_connection` 读首帧并鉴权 |
| [ensure_term_proxy](../../../../third_party/remote-control/apps/remote-control/src/node/request.rs) | 首次收到 rc 文本命令 `term-proxy` 时 | 独立回环 TCP 通过 `term_proxy_loop` 和 `handle_term_proxy_conn` 复用节点远程连接池 |

监听器遇到系统调用中断、连接中止或连接重置时继续接收。其他 `accept` 错误先通知 Host，再等待已有连接收尾。监听任务意外退出也会唤醒 Host。CLI 清理资源后以非零状态退出。单个连接的鉴权或报文错误只影响该连接。

[dispatch_local_ipc_request](../../../../aidesk-runtime/src/runtime/transport/ipc.rs) 根据首帧选择三个入口。

- 普通 JSON 进入 `RuntimeApi::handle_local_json_request`。项目交给 `route_project_request`，文件任务交给 `route_file_transfer`，其余交给 `dispatch_runtime_and_device_request`。
- `ai.connect` 交给 `handle_local_ai_connection`。成功后连接升级为 AI 双向流。
- 白名单内的 rc 文本交给 `handle_local_rc_command`，经 `RcService::request_handler` 调用 `Node::request`。

## 本机和远端 AI 请求

[register_project_and_ai_handlers](../../../../aidesk-runtime/crates/aidesk-rc/src/project.rs) 复用节点的 QUIC 端点。连接协商到 `aidesk/project/1` 时，`handle_application_quic_connection` 读取流的首字节。零表示 AI 双向流，其他值保留给文件任务前缀或项目 JSON。项目回调在读锁内执行，关闭时等待在途操作结束。AI 回调通过弱引用取得 RuntimeApi。

以 `ai.provider.list` 为例，[AI 传输层](../../../../aidesk-runtime/src/runtime/transport/ai_stream.rs) 根据目标设备选择路径。连接握手成功后，客户端才发送查询帧。

```text
本机 CLI → 本机 IPC → handle_local_ai_connection
  ├─ 本机目标 → serve_ai_session
  └─ 远端目标 → open_remote_ai_stream → forward_ai_stream_to_remote_host
                  ↓ QUIC
              目标节点 → handle_application_quic_connection
                  → handle_remote_ai_stream → serve_authenticated_remote_ai_stream
                  → serve_ai_session
```

执行端的 `serve_ai_session` 按帧分派，查询经过 `dispatch_ai_stream_request` → `RuntimeApi::handle_ai_request` → `AIService::providers`。本机和远端请求均在实际执行的 Host 上检查权限。

## 使用前提

手动运行 `adrt host` 后提供本接口。账号、设备请求由 Runtime 的
DeviceService 处理，远控请求仍交给 RcService；rc 不依赖这套账号协议。

账号设备 CLI 和远控设备码解析也使用此接口，不再自行访问账号 HTTP 服务。
大厅和业务命令必须连接同一数据目录下已运行的 host；`--server`、`--no-proxy`
只在启动宿主时生效，业务命令使用 `runtime.info` 返回的宿主配置。
客户端发现宿主不会读取私钥内容或创建新身份；身份初始化仍由 `identity` 和宿主启动负责。
桌面窗口仍在用户桌面侧创建，此接口不要求 Host 启动 Viewer 进程。

## 连接与帧格式

1. 在目标 Runtime 的数据目录读取 `node-ipc.json`，包含 `address`、`token` 和 `endpoint_id`。
2. 检查地址为回环地址、endpoint ID 与预期的本机身份一致，再建立 TCP 连接。
3. 写入 32 字节原始 token，随后写入 4 字节大端无符号请求长度及 UTF-8 请求。
4. 读取 4 字节大端响应长度及 UTF-8 响应，一般每次连接处理一个请求。`ai.connect` 握手成功后可在该连接上持续收发帧。

请求最多 64 KiB，响应最多 4 MiB。Unix 发现文件权限为 0600。
认证失败、非法长度及不受支持的旧 rc 命令直接关闭连接，不返回错误详情。
不要将发现文件、token、登录密码或原始请求写入日志。

rc 的制表符请求及原有超时规则不变。以 `{` 开头（允许前导空白）的请求进入
Runtime JSON API，使用独立的 API 版本号；rc 的 `ipc-version` 仍表示 rc 协议版本。

## AI 持续连接

AI 只接受 protocol 2。外层 IPC version 仍为 1。握手只发送一次 token，成功后在同一连接并发调用业务方法和订阅。远程设备码和预期身份只出现在握手中，目标 Host 单独检查 [AI 授权](../../../aidesk-runtime/README.md#远程访问)。

```json
{"version":1,"id":"open","method":"ai.connect","params":{"protocol":2,"features":["snapshot","batch","reset","list_watch"]}}
```

握手结果及完整限制见[共享样例](v1.json)。仅调用返回的 methods。每 15 秒发送 `{"type":"ping"}`，服务端回复 pong，连续 45 秒未收到完整帧会断开。详细报文见 [AIService V2 接口](../../../aidesk-runtime/ai-service/api.md) 和[同步协议](../../../aidesk-runtime/ai-service/streaming.md)。

## JSON 请求与响应

```json
{"version":1,"id":"devices-1","method":"device.list","params":{}}
```

`version` 必须为整数 1，`id` 必须为 1～128 字节的字符串，`params` 默认为空对象。
未知顶层字段、未知参数、错误参数类型均会被拒绝。

成功响应只有 `result`，失败响应只有 `error`，均返回当前 API 版本和请求 ID：

```json
{"version":1,"id":"devices-1","result":[]}
```

```json
{"version":1,"id":"devices-1","error":{"code":"not_authenticated","message":"Login is required"}}
```

无法提取有效 ID 时，错误响应的 `id` 为 `null`。服务端 HTTP 错误另带 `status`，
不会透传服务端原始错误内容。设备码和服务端记录 ID 始终为字符串，保留前导零。

## 方法


| 方法                        | params                              | result                                                                                                                                                       |
| ------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `runtime.status`          | `{}`                                | 内存快照 `{ version, endpoint_id, device_code?, user?, heartbeat, node_running }`。版本为 Host 程序版本，未知设备码和用户为 null，不触发网络或读取凭据                                        |
| `runtime.info`            | `{}`                                | API 版本、Runtime 版本、账号服务 origin、endpoint ID、支持的方法列表。macOS 桌面 Host 可返回 `mac_permissions`，其中 `screen` 为屏幕录制权限，`input` 为键鼠事件发送权限。结果只用于本机诊断，缺失表示未知                                                                                                            |
| `runtime.config`          | `{}`                                | 已认证的本机只读查询。返回 Host 启动快照，各组字段为 `{value, from}`。`host.desktop_build.value` 为桌面端拉起后台 Host 时传入的 Runtime SHA-256 标识，空或缺失表示不由桌面端管理，仅用于版本比对。含真实绝对目录 `host.data_dir.value`，不含密钥、令牌或完整启动器路径。拒绝额外参数，不支持跨设备路由。先检查 `runtime.info.methods`，未提供快照的嵌入式 Host 不公布此方法 |
| `runtime.stop`            | `{}`                                | `null`，通知当前 Host 正常关闭，已受理的写入继续完成。仅在明确要求停止时调用                                                                                                                 |
| `device.identity`         | `{}`                                | 本机 `endpoint_id`、`key_path`，不含私钥                                                                                                                             |
| `auth.register`           | `username`, `password`              | 用户资料；注册后不会自动登录                                                                                                                                               |
| `auth.login`              | `username`, `password`              | 返回 `user`、`device_bound` 和可空的 `binding_error`，已有会话时要求先退出                                                                                                     |
| `auth.restore`            | `{}`                                | `{ "authenticated": true/false, "user": 用户资料或 null }`                                                                                                        |
| `auth.me`                 | `{}`                                | 经账号服务验证的当前用户资料                                                                                                                                               |
| `auth.logout`             | `{}`                                | `null`；清理本地凭据，后台尝试撤销令牌                                                                                                                                         |
| `device.code`             | `{}`                                | 无需登录，返回 `{ "device_code": "0123456789" }`                                                                                                                    |
| `device.bind`             | `{}`                                | 需要登录，绑定本机并返回设备资料                                                                                                                                             |
| `device.list`             | `{}`                                | 当前账号完整设备列表，自动获取所有分页，`is_current` 标识本机                                                                                                                        |
| `device.directory`        | `{}`                                | `{ "user": 用户资料, "devices": 完整设备列表 }`，同一请求内读取，用于 lobby 账号设备目录                                                                                                |
| `device.get`              | `device_code`                       | 设备资料                                                                                                                                                         |
| `device.rename`           | `device_code`, `name`               | 更新后的设备资料                                                                                                                                                     |
| `device.unbind`           | `device_code`                       | `null`；解除账号绑定                                                                                                                                                |
| `device.heartbeat`        | `{}`                                | 使用本机身份签名发送一次心跳，返回设备资料                                                                                                                                        |
| `device.heartbeat.status` | `{}`                                | 自动心跳的 `state`、`device_code`、`last_success_at`（Unix 秒或 null）、`error`（错误码或 null），无需登录                                                                          |
| `project.open`            | `path`                              | 新登记或已存在的项目                                                                                                                                                   |
| `project.list`            | `{}`                                | 项目数组                                                                                                                                                         |
| `project.get`             | `project_id`                        | 项目                                                                                                                                                           |
| `project.rename`          | `project_id`, `name`                | 更新后的项目                                                                                                                                                       |
| `project.remove`          | `project_id`                        | `null`，隐藏项目                                                                                                                                                  |
| `project.session.create`  | `project_id`, `title?`              | AI 会话摘要                                                                                                                                                      |
| `project.session.list`    | `project_id`                        | AI 会话摘要数组                                                                                                                                                    |
| `project.session.get`     | `project_id`, `session_id`          | AI 会话摘要                                                                                                                                                      |
| `project.session.rename`  | `project_id`, `session_id`, `title` | 更新后的摘要                                                                                                                                                       |
| `project.session.remove`  | `project_id`, `session_id`          | `null`，隐藏会话                                                                                                                                                  |
| `ai.connect`              | `protocol: 2`、可选路由和 features        | 升级为 AI V2 双向连接                                                                                                                                               |


`project.*` 与 `ai.connect` 共用目标校验。省略路由字段表示本机。远端必须提供 10 位数字字符串 `device_code`，可附加字符串 `expected_endpoint_id`。字段类型错误（包括显式 null）、仅传预期端点或解析到本机均返回 `invalid_params`。预期身份与查询结果不符时返回 `conflict`，不会转发或回退到本机。

项目路径由目标 Host 解析，必须为绝对目录路径。找不到项目目录返回 `project_dir_missing`，路径包含非目录项返回 `project_not_directory`，拒绝访问返回 `project_access_denied`，其他路径异常保留 `path_unavailable`。创建会话时，`.ai` 或 `.ai/sessions` 是文件或符号链接返回 `transcript_dir_invalid`，无法创建记录返回 `transcript_create_failed`。错误响应不含实际路径，由桌面端展示当前项目路径。SQLite 索引读写或旧数据导入失败返回 `project_store_error`。会话接口只返回元数据。数据结构及调用示例见 [ProjectService](../../../aidesk-runtime/project-service.md)。

`device.code` 和 `device.bind` 的平台和 Runtime 版本由本机生成，不接受外部密钥或 endpoint ID。
签名接口只允许 DeviceService 的设备挑战流程，不提供通用签名。
账号设备返回 `extends: {device_online, account_logged_in}`。Runtime 和桌面端以两者同时为真判定账号在线。匿名设备响应省略账号字段。缺失状态时不授予同账号权限。本机认证通道的 `assist-code` 生成单次桌面邀请，`assist-cancel` 撤销邀请，`paste` 兑换连接码，使用规则见[账号与设备](../../../aidesk-runtime/account-presence.md)。

账号列表、详情、重命名、解绑和 `device.bind` 要求有效会话；设备注册、设备心跳和诊断不要求登录。
`device.heartbeat` 只使用已缓存的设备码上报一次，缺少设备码时返回 `not_found`，不会发起注册。
心跳收到 HTTP 404 后清除本机设备缓存，下次自动调度时先重新注册，再上报心跳。
Host 在启动时完成注册，发布 IPC 后立即发送设备心跳，
成功后每 30 秒续期；临时错误按 5、10、20、40、60 秒退避重试，繁忙时 5 秒重试。
自动调度随 host 停止而结束，附着大厅不另起任务。
主动登录时尝试绑定本机，冲突时保留登录状态，可显式调用 `device.bind` 重试。
Host 每 30 秒独立刷新账号成员关系，恢复会话和心跳不会触发绑定。
`runtime.info` 的 `heartbeat` 字段返回心跳诊断。正常状态包括 `starting`、`online`、
`busy`、`retrying`、`error`、`stopped`，不再以账号登录或绑定状态决定设备在线状态。
`online` 表示最近一次自动心跳成功，设备当前在线状态应以服务端设备列表为准。
`device_code` 和 `last_success_at` 在临时失败时保留，退出登录或解绑不会清空它们。
目标 Host 从已认证连接取得调用方身份。PermissionService 允许本机和同账号已绑定设备访问，其他设备的项目与 AI 请求返回 `forbidden`。
设备模块持有当前账号成员集合。退出、换号、解绑或明确失效时移除相关成员。核验异常仅暂停新业务。旧配对和持久化自动接受记录不能授予权限。
AI 握手及新请求检查准入，已建立的订阅只在撤权或连接结束时关闭。此策略不改变本机 IPC Token、方法范围或 AI 启动器要求。

## 会话、并发与错误

账号地址和代理设置取启动 host 时的 `--server`、`--no-proxy` 配置。
每个请求不接受自定义服务地址；先调用 `runtime.info` 核对连接到的 Runtime 配置。
退出大厅不会停止 Host。Host 重启后请重新打开大厅。

Host 默认按数据目录和账号服务 origin 隔离文件会话。`host --session-store keyring` 沿用按 origin 共享的系统凭据。详见[会话存储](../../../aidesk-runtime/README.md#session-storage)。每次账号操作
检查共享凭据和过期时间。凭据变更、`auth.restore` 和 `auth.me` 会调用服务端验证，账号 API 返回 401 时清除会话。IPC 不返回 access token。
本机身份与登录账号无关，退出或解绑不会删除私钥。

账号／设备操作串行执行，遇到正在处理的操作时立即返回 `busy`，不排队执行写操作。
前台请求会等待已接受的自动心跳完成，后台任务遇到服务繁忙时跳过，不抢占前台操作。
本机身份、Runtime 信息、心跳诊断及旧 rc 请求不受此锁影响。正常停止等待已接收的账号／设备请求完成，
不在会话保存或设备写入中途取消；旧 rc 长轮询会在停止时结束等待。

本仓库 IPC 客户端对 JSON 响应等待 60 秒，HTTP 请求仍沿用 AuthClient 的单次请求超时。
凭据授权提示或多页查询可能更久。连接断开／超时不表示操作没有执行，写操作不可自动重试；
`id` 仅用于关联响应，不提供幂等去重。先查询状态，再决定是否重试。

错误码：`invalid_request`、`unsupported_version`、`method_not_found`、`invalid_params`、
`not_authenticated`、`already_authenticated`、`busy`、`credential_store_error`、`identity_error`、
`network_error`、`protocol_error`、`configuration_error`、`forbidden`、`not_found`、`conflict`、
`rate_limited`、`server_error`、`response_too_large`。

## Python 连接示例

下面的代码只输出设备响应，不输出发现文件中的 token。`expected_endpoint` 应来自
AIDesk 已确认的本机身份。响应长度按字节计算，不按字符计算。

```python
import ipaddress
import json
import socket
import struct
from pathlib import Path


def call(data_dir, expected_endpoint, method, params=None):
    info = json.loads((Path(data_dir) / "node-ipc.json").read_text())
    host, port = info["address"].rsplit(":", 1)
    if not ipaddress.ip_address(host).is_loopback:
        raise ValueError("IPC address must be loopback")
    if info["endpoint_id"] != expected_endpoint:
        raise ValueError("IPC identity mismatch")
    request = json.dumps({
        "version": 1, "id": "aidesk-1", "method": method,
        "params": {} if params is None else params,
    }).encode("utf-8")
    if len(request) > 64 * 1024:
        raise ValueError("IPC request too large")
    with socket.create_connection((host, int(port)), timeout=10) as conn:
        conn.settimeout(60)
        conn.sendall(bytes(info["token"]) + struct.pack(">I", len(request)) + request)

        def read_exact(size):
            data = bytearray()
            while len(data) < size:
                chunk = conn.recv(size - len(data))
                if not chunk:
                    raise ConnectionError("IPC closed")
                data.extend(chunk)
            return data

        size = struct.unpack(">I", read_exact(4))[0]
        if size > 4 * 1024 * 1024:
            raise ValueError("IPC response too large")
        response = json.loads(read_exact(size))
        if response["version"] != 1 or response["id"] != "aidesk-1":
            raise ValueError("IPC response mismatch")
        return response


# call("/path/to/.aidesk", expected_endpoint, "runtime.info")
# call("/path/to/.aidesk", expected_endpoint, "device.list")
```
## 远端文件任务

控制端用本机 IPC 向同账号设备提交任务，见 [v1 请求与响应样例](v1.json) 的 `transfers`。三种方法都返回任务快照。

| 方法 | 参数 | 行为 |
| --- | --- | --- |
| `file.transfer.start` | `taskId` 为 UUID，`source` 和 `target` 各含十位 `deviceCode`、绝对 `path` 和可选 `endpointId`，可选 `options.excludes/maxBytes` | 固定两端身份。默认不排除文件，大小上限 0 表示不限。重复 ID 和相同参数返回已有状态，参数不同返回 conflict |
| `file.transfer.get` | `taskId`、`sourceDeviceCode`、可选 `sourceEndpointId` | 只查询本控制端创建的任务，创建超时后先用原 ID 查询 |
| `file.transfer.cancel` | 同 get | 请求停止单条流，已结束则返回终态。等待 cancelled 或其他终态再清理暂存目录 |

控制请求复用 `aidesk/project/1`，前缀为 ASCII `file.transfer/1` 和换行，后接 Start、Get 或 Cancel 的 JSON。源端由连接确定，不接收二次源端路由。控制端和源端均从已验证账号目录解析设备，任务所有者取自 QUIC 连接。源端用独立的 `rc/term/1` Put 流向目标发送数据，沿用连接池直连和中继回退。账号撤权终止传输。

状态依次为 queued、preparing、connecting、transferring、completed，取消经历 cancelling、cancelled，失败为 failed。统计完成前 totalBytes 和 totalFiles 为空，transferredBytes 与 completedFiles 按发送帧累计，完成时用接收端回执确认。startedAt 和 finishedAt 使用 Unix 毫秒时间。connection 取 direct、relay 或 unknown。终态仅保存在源 Host 内存，下次启动任务时清理超过一小时的记录。源端重启后任务丢失，重试应换新 UUID。Desktop 完成目标校验与提交后才对用户报告成功。

### Codex 提供方账户扩展

AI protocol 2 新增 `provider_accounts` 协商特性及 11 个 `ai.account.*` 方法，详见[账户接口](../../../aidesk-runtime/ai-service/accounts.md)。这些方法只在 AI 流调用；外层 IPC 仍为 version 1。登录任务和账户变更可通过独立快照订阅观察，凭据不通过 IPC 返回。
