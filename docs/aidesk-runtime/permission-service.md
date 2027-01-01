# Runtime 授权规则

[账号、设备绑定与在线状态](account-presence.md)

目标 Host 对已认证的本机请求和同账号已绑定设备开放全部业务权限。其他远程设备一律拒绝。提供方账户管理例外：`AiAccountManage` 仅允许本机，远程可信设备可读取摘要，并在原有本机身份开关允许时执行。登录链接、设备码与登录任务查询也只允许本机。其他操作、项目、会话和目录共用原有规则。账号内任一已绑定设备都能执行远程命令，请只绑定可信设备。

## 如何判断

| 调用来源或条件 | 目标 Host 的决定 |
| --- | --- |
| 通过本机 IPC Token 认证 | 允许本机接口支持的操作，无需登录账号 |
| 完整账号目录中本机与已认证对端均已登录、绑定且账号在线 | 允许全部远程业务操作，免人工确认 |
| 目标端未登录、本机未绑定、对端未绑定或属于其他账号 | 拒绝远程操作 |
| 尚未完成首次目录核验、目录刷新失败或设备服务不可用 | 拒绝新操作，保留已授权的会话 |
| 仅有设备码、在线状态、配对记录、旧自动接受记录或中继成员身份 | 这些信息不能授予业务权限 |

身份来自本机 IPC 或远端连接及其身份证明。请求参数不能指定自己为本机或同账号成员。控制端通过设备码查找目标，目标端独立验证调用设备。项目和 AI 未授权请求返回 `forbidden`，远控按原协议拒绝请求。业务授权不会开放远程调用本机专用 IPC 的能力。

## 成员刷新与撤权

[Devices](../../aidesk-runtime/src/device_service/mod.rs) 持有成员集合。[成员管理](../../aidesk-runtime/src/device_service/peers.rs)分别记录新操作能否准入和原授权是否已撤销。权限服务读取这份内存数据。路径与延迟不参与授权。

- 启动时刷新一次，每轮完成后等待 30 秒。登录、绑定和解绑成功会触发刷新。在目标机运行 `adrt devices` 也能立即请求完整目录。
- 明确退出、切换账号、会话失效或解绑会撤销相关成员。目录核验失败或心跳超时只暂停新建，无宽限期。其他设备发起的解绑要等目标端刷新后才生效，网络和排队时间会增加延迟。
- 控制端退出登录不会解除设备绑定。丢失设备时应从账号解绑，并在目标机刷新目录。
- 项目和会话操作在访问存储前校验。AI 在握手和新请求时检查准入。原订阅可持续推送，撤权信号会关闭对应连接。已启动的 AI 任务由目标 Host 管理。
- rc 对复用连接上的新操作重新校验。终端、命令和复制共用 QUIC 连接时，拒绝新操作只向新流返回错误，不关闭同连接上的其他流。成员移除时清理相应的托管会话和文件连接。已执行的命令、文件写入等不会回滚。

## 方法权限与执行位置

[api/methods.rs](../../aidesk-runtime/src/runtime/api/methods.rs) 同时声明方法名和权限。`runtime.info` 公布 IPC 方法，`ai.connect` 的应答公布流内方法。未登记的方法分别返回 `method_not_found` 和 `unsupported_method`，不会自动获得读取权限。

- 账号、设备和诊断请求在本机执行。项目请求在执行端根据反序列化后的操作确定方法及文件、项目或会话资源，再检查权限。
- AI 握手检查 `ai.connect` 权限，业务请求另按具体方法和资源授权。取消订阅由连接直接处理，删除订阅前检查 `ai.session.unsubscribe` 权限。
- [目标解析](../../aidesk-runtime/src/runtime/routing/target.rs) 只决定请求发往哪里。目标 Host 使用连接认证的身份检查实时成员关系，客户端提供的端点不能作为授权依据。

## 权限服务与远控适配

[PermissionService](../../aidesk-runtime/src/permission_service/mod.rs) 接收包含 `Subject`、`Permission` 和 `Resource` 的请求。`check(request)` 返回布尔值，`require(request)` 拒绝时返回 `PermissionError::Forbidden`。[policy.rs](../../aidesk-runtime/src/permission_service/policy.rs) 集中定义当前规则。[共享枚举](../../aidesk-runtime/crates/aidesk-types/src/lib.rs) 由原权限模块重新导出，便于将来按操作和资源细分。

Host 启动时向 [aidesk-rc](../../aidesk-runtime/crates/aidesk-rc/src/authorization.rs) 注入校验函数。适配层将经过认证的对端 ID 和下列操作传给权限服务。

| rc 操作 | AIDesk 权限 | 典型用途 |
| --- | --- | --- |
| `DesktopView` | `DesktopView` | 只读桌面会话 |
| `Desktop` | `DesktopControl` | 可控制桌面、GUI 代理请求 |
| `Shell` | `TerminalOpen` | 交互式终端 |
| `Command` | `CommandExecute` | 执行命令 |
| `FileRead` | `FileRead` | 从目标机下载、领取待发文件 |
| `FileWrite` | `FileWrite` | 向目标机上传、接收文件 |
| `Admin` | `RuntimeManage` | rc 远程管理 |

AIDesk 通过 `RcService::start_with_authorization` 在节点开始监听前安装授权回调。注入后，回调允许即可通过业务授权，拒绝时不能尝试旧授权。独立的临时协助仅在目标端专门签发协助码、对端已兑换、桌面解锁且机主本次确认时准入桌面。普通连接码与 GUI 代理请求不走这条路径。节点的成员同步只用于发现、路由和撤权清理。回调可能在节点锁内执行，不能访问网络或回调节点。独立运行的 rc 未注入回调时沿用其原生授权流程。

## 访问限制与启动配置

- 允许业务操作后仍要通过系统权限、锁屏策略、会话占用、文件路径等检查。设备已获授权也可能因缺少路由或平台能力而无法执行。
- 目标 Host 实时校验同账号身份，默认允许使用本机 Codex 和 Claude Code。两者可独立关闭本地身份访问。已配置的隔离启动器优先，失败时不回退，详见[远程访问](README.md#远程访问)。
- `Host::start_runtime_host` 只接收设备服务和启动选项。Rust API 与 CLI 均不接受显式授权列表。`runtime.config` 的 `security` 组报告 `account_codex` 和 `account_claude`。
