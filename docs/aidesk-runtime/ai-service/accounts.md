# Codex 提供方账户接口

首阶段实现独立账户目录、CLI 登录、身份确认、默认账户、固定会话账户、模型与额度隔离、重登、注销和删除。第二阶段跨账户恢复未实现。设计依据见[方案](multi-account-management.md)。从设备或聊天的额度面板点击「管理账户…」，或进入「设置 → AI 提供商」。点击 Codex 右侧的「+」和「打开浏览器」，授权并通过身份核验后自动添加。点击「切换」可更改新聊天的默认账户，也可以在输入区单独选择。

桌面端同一窗口内，同一执行设备的聊天、额度面板和设置共用账户列表。首次加载后每 6 小时自动刷新一次，关闭最后一个相关视图后停止。进入账户设置、点击账户或额度刷新按钮、登录结束时立即查询，切换默认账户等操作直接使用返回的列表。登录进度与额度查询使用独立的更新周期。

## 能力与权限

AI protocol 2 握手的 `features` 请求加入 `provider_accounts`；服务端返回后才能发送 `ai.account.*` 或请求中的 `account` 字段。`ai.account.list` 和 `ai.account.login.get` 使用 `watch:true` 时还需协商 `list_watch`。外层 IPC 版本保持 1。

账户只属于执行设备，跨设备保存引用需带 endpoint ID。可信远程设备可以读取摘要及额度，不能管理账户或读取登录任务。远程使用仍受 `AiUseLocalIdentity`、`AIDESK_ALLOW_ACCOUNT_CODEX` 和隔离启动器约束。已配置隔离启动器时拒绝显式托管账户，不注入目标机凭据。

## 类型

```typescript
type AccountSelection = {kind:'system'} | {kind:'managed';account_id:string}
```

请求省略账户时解析目标 Runtime 默认值。账户摘要包含 `id`、`provider`、`display_name`、`email`、`provider_account_id`、`workspace_account_id`、`auth_generation`、`state` 和时间字段；`plan`、`rate_limits`、`usage_read_at` 为可缺省的账户通知快照。时间均为 Unix 毫秒。不返回凭据和磁盘路径。

## 方法

以下方法均带 `ai.account.` 前缀，可选 `provider` 只接受 `codex`。未列出的请求字段拒绝。

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `list` | `watch?:boolean` | `{provider,accounts,default_account,active_login_id,system}` |
| `get` | `account_id` | 单个未删除账户摘要 |
| `default.set` | `account` | 最新账户列表；只影响未绑定的新会话 |
| `login.start` | `operation_id`、`account_id?`、`device_code?:boolean`、`auto_add?:boolean` | 登录任务；传账户 ID 表示重登 |
| `login.get` | `login_id`、`watch?:boolean` | 当前任务状态与短期授权信息，仅本机 |
| `login.confirm` | `login_id` | 当前任务；异步发布，通过 get 等待 completed |
| `login.cancel` | `login_id` | 当前任务；异步清理，通过 get 等待 cancelled |
| `rename` | `account_id`、`display_name` | 最新账户列表 |
| `logout` | `account_id` | 最新账户列表；保留记录，清除托管凭据 |
| `remove` | `account_id` | 最新账户列表；账户成为墓碑，聊天和历史保留 |
| `usage.get` | `account?` | `{usage,read_at}`；usage 与 `ai.usage.get` 相同 |

登录任务的 `operation_id` 必须为 UUID。同一 ID 和参数返回同一任务，不重复打开登录；参数冲突返回 `conflict`。终态记录保留至登录截止时间后 24 小时，过期后该幂等键不再保证去重。每 Host 最多 128 个未删除托管账户、256 个保留登录记录、一个并发登录任务；达到容量返回 `busy`。

状态链为 `starting → waiting_authorization → verifying → waiting_confirmation → completed`；快速登录可能不经过等待授权。终态另有 `failed`、`cancelled`、`interrupted`。CLI 授权阶段最长十分钟，验证最多 45 秒，身份确认使用原十分钟窗口的剩余时间。任务包含 `login_id`、`account_id`、`state`、`auth_url`、`user_code`、`identity`、`error_code` 和 `expires_at`。授权信息仅用于当前登录，不写普通日志。仅新建本机浏览器账户允许传 `auto_add:true`，核验成功后跳过 `waiting_confirmation`，即使关闭设置也会完成。默认值为 false，设备码或重登与自动添加同时请求会返回 `invalid_params`。取消、失败、超时不改变旧凭据；重登账户/工作区身份不同返回 `account_identity_mismatch`。

订阅首先返回带 `subscription_id` 的完整快照，后续发送 `kind:"list.snapshot"`、`data:<完整新快照>`；使用现有 `ai.session.unsubscribe` 取消。断线重新订阅，不使用聊天正文游标。RPC 断线不会取消已启动登录。登录任务在 Host 重启后标记 interrupted，不自动重开浏览器。

## 现有方法的账户字段

- `ai.provider.get`、`ai.model.list/get`、`ai.usage.get` 接受可选 `account`。
- `ai.session.create` 接受可选 `account`，创建时绑定实际选择；模型配置只按该账户的缓存校验。
- `ai.session.update` 的 `patch.account` 仅能修改尚无原生线程且无活跃轮次的会话；否则返回 `account_locked`。
- 会话返回 `account`，未绑定提供方的项目会话为 null，首次发送时持久化具体身份。轮次返回实际受理账户和认证代次，旧事件缺失字段为未知。
- 账户删除或注销后，绑定该账户的聊天仍可读取历史，发送失败，不自动切到系统或其他账户。重登、删除和注销与活跃轮次、模型/额度查询互斥，冲突返回 `busy`。

## 存储与运行

SQLite schema 3 保存会话账户 JSON 和 `provider_account_state` 元数据快照。原有已绑定提供方的会话迁移为系统默认，不改日志、会话 ID 或原生线程 ID。托管凭据位于 `<data-dir>/provider-accounts/codex/<UUID>/home/auth.json`；最小配置和托管实例启动参数固定文件凭据模式、OpenAI 提供方及 ChatGPT 登录方式，避免项目配置改变身份来源；不复制用户系统配置。

重新登录在同账户下的临时目录运行。发布前保存旧凭据和 publishing 状态，再原子替换并递增代次。未决发布在下次初始化时回滚；在本次进程内发布失败会保持不可用，需重启隔离 Host 完成恢复。注销/删除保持可重试状态，绝不递归穿透链接清理。删除保留 home 中的历史，系统默认目录不受该接口管理。

## SDK 示例

```typescript
const ai = client.ai()
const page = await ai.accounts.list()
const ready = page.accounts.find(a => a.state === 'ready')
if (!ready) throw new Error('请先在设置中添加账户')
const account = {kind:'managed',account_id:ready.id} as const
await ai.accounts.setDefault(account)
await ai.create(projectId, {provider:'codex',account})
```

Rust 客户端提供 `account_request`、`models_for_account`、`create_session` 和会话 `configure_account`；TypeScript 同时提供类型化账户方法、列表/登录订阅和通用账户请求。桌面设置页关闭后登录仍继续，列表的 `active_login_id` 使重开设置或另一个本机窗口可以接续查看并确认；Host 停机才取消任务。

## 验收边界

受控 CLI 集成覆盖两账户并发身份、固定会话绑定、取消、重登身份不符、活跃任务阻止注销；单元测试覆盖未决发布回滚、路径/所有权、删除墓碑和数据库重开。真实官方登录、Windows/Linux 平台及组织认证策略仍需要对应设备和授权账户验证，不能由假提供方结果推定已通过。

本机 macOS 验证已通过：仓库根目录 `npm test`、账户专项回归、TypeScript 类型检查和第二块物理显示器上的隔离 `npm run smoke`。界面 smoke 使用受控 CLI，覆盖额度入口、浏览器自动添加、关闭设置后接续设备码重登、确认身份、SDK 订阅更新、改名、默认账户、新聊天账户选择、注销与删除；未改动现有 Host 或真实凭据。已核对本机 Codex CLI 0.167.0 的登录命令参数，未执行真实 OpenAI 账户授权。
