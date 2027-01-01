# Codex 多账户管理方案

状态：首阶段代码已接入，第二阶段待实现。本文基于 2027-01-01 本地 ORCA 源码和 AIDesk 实现编写；实际首阶段接口见[账户接口](accounts.md)，其余阶段描述仍为设计。受控提供方测试不能代替真实官方账户登录验收。首版只实现 Codex，多提供方共用账户标识与路由模型，Claude Code 接入另行设计。

## 1. 目标与范围

在同一目标 Runtime 中保存多个 Codex 登录身份，新聊天可以选择账户，不同账户可以并发执行。账户凭据、原生会话及进程由执行设备持有；Desktop 和 SDK 使用业务 ID，不接收凭据或指定账户目录。

本功能中的“提供方账户”与 AIDesk 登录账号、设备身份分开。添加 Codex 账户不改变 AIDesk 账号、设备绑定和远程授权，也不创建新的设备身份。

分两阶段交付：

| 阶段 | u |
| --- | --- |

首版使用 ChatGPT 浏览器登录，本机支持时提供设备码登录；远程登录只走设备码。API Key 的添加、导入外部凭据、自动轮换账户、跨设备复制凭据、共享所有账户历史不在首版范围。原有系统默认 Codex 环境继续可用，其认证方式不强制改成 ChatGPT。

## 2. ORCA 实现依据与取舍

源码位于本机 `/Users/changtaowang/Home/Repos/orca`，下表使用相对该目录的路径。该目录没有可读取的 Git 仓库元数据，因此不标注提交号；实现时应重新核对目标 Codex 版本。

| ORCA 源码 | 已核实行为 | AIDesk 采用方式 |
| --- | --- | --- |
| `src/main/codex-accounts/managed-homes/codex-managed-home-lifecycle.ts` | UUID 账户目录和 `.orca-managed-home` 所有权标记 | 采用独立目录和所有权校验，不导入 ORCA 私有数据 |
| `src/main/codex-accounts/login/codex-login-session.ts` | 设置 `CODEX_HOME` 后启动 `codex login` 或 `login --device-auth`，读取授权输出并检查凭据变化 | 采用 CLI 登录，由目标 Runtime 管理任务 |
| `src/main/codex-accounts/account-management/codex-account-registration.ts` | 保存账户元数据；重新登录先在临时目录完成，再替换正式凭据 | 采用暂存登录与失败回滚；AIDesk 额外要求重登身份一致 |
| `src/main/codex-accounts/account-management/codex-account-selection.ts` | 按运行环境记录选择，切换时同步配置、运行目录及额度 | 每个 Runtime 独立保存默认值，会话记录具体账户 |
| `src/main/codex/app-server/shared-servers/codex-shared-server-key.ts` | 按程序版本、参数、环境、技能目录等决定进程共享；环境包含账户目录 | 扩展现有 Rust 进程池键，保留已有远程隔离维度 |
| `src/main/codex-accounts/runtime-home/routing/codex-history-sharing.ts` | 跨账户共享历史默认开启 | 首版不采用，避免将账户管理与文件合并耦合 |
| `src/main/codex/history/shared-store/codex-account-history-links.ts` | 链接历史目录，处理冲突及 SQLite 存储位置 | 不照搬；第二阶段仅迁移显式选中的会话 |
| `src/main/codex/structured/launch/codex-structured-launch-resolution.ts` | 恢复时解析账户变化，确认线程卸载，再准备目标目录中的恢复数据 | 第二阶段采用显式切换和卸载确认 |

ORCA 还包含旧共享目录、WSL 凭据回写和历史迁移兼容逻辑。AIDesk 无此历史包袱，不新增这些兼容层。

## 3. 现状与模块职责

当前 [AI 服务](../ai-service.md) 使用目标设备已登录的 CLI；[进程池](../../../aidesk-runtime/crates/aidesk-agent/src/codex_pool.rs) 的键为程序、对端和远程项目目录，尚无提供方账户维度。[模型缓存](../../../aidesk-runtime/src/ai_service/models.rs) 也尚未区分账户。共享类型 `SessionContext` 和 SQLite `ai_sessions` 未保存账户绑定。Codex 通知主要按 `threadId` 分发，没有独立账户事件路由。

建议沿用现有边界：

| 模块 | 职责 |
| --- | --- |
| Runtime `provider_account_service` | 账户业务、身份确认、默认值、登录任务、账户使用租约和生命周期协调 |
| `aidesk-agent` | CLI 登录适配、App Server RPC、账户事件解析、受控子进程环境和进程回收 |
| `aidesk-storage` | 账户元数据、默认值、会话绑定和数据库迁移 |
| ProjectService | 会话归属、占用、账户与原生线程绑定的持久化 |
| AIService | 发送前解析账户、获取使用租约、按账户查模型、运行及取消 |
| Runtime API 与权限服务 | 身份验证、资源授权、设备路由、能力协商及事件订阅 |
| Desktop 与 TypeScript SDK | 账户列表、登录状态、选择及错误展示 |

Host 初始化账户服务后注入 AIService；入口只初始化和分发，业务模块通过 `execute_command` 调用对应处理函数。沿用现有根数据目录和存储初始化，不再创建独立数据库框架。

```mermaid
flowchart LR
    UI[Desktop / SDK] --> R[本机 Runtime 路由]
    R --> T[目标 Runtime：鉴权与能力检查]
    T --> A[ProviderAccountService]
    T --> AI[AIService / ProjectService]
    A --> DB[目标设备账户元数据]
    A --> L[CLI 登录任务]
    AI --> P[按账户隔离的 Codex Pool]
    L --> H[账户 CODEX_HOME]
    P --> H
```

## 4. 标识与存储

### 4.1 账户引用

提供方账户 ID 由目标 Runtime 生成 UUID，在该 Runtime 数据目录内有效。跨设备引用使用 `endpoint_id + provider + account_id`，禁止将控制端同名账户解释为目标账户。

账户选择使用显式联合类型：

```typescript
type AccountSelection =
  | { kind: 'system' }
  | { kind: 'managed'; account_id: string }
```

请求省略 `account` 表示使用默认值；返回和持久化后的绑定必须是具体选择。不得让 `null` 同时表示“系统账户”和“跟随默认”。账户 ID 不等于邮箱，同邮箱不同工作区可以建立不同记录。

### 4.2 目录与元数据

```text
<data-dir>/provider-accounts/codex/<account_id>/
  .aidesk-managed-account       # 格式版本、provider、account_id
  home/                        # 正式 CODEX_HOME
    auth.json
    config.toml
  login-staging/<login_id>/     # 临时 CODEX_HOME，终态后清理
```

元数据放入现有 Runtime SQLite 索引。首阶段迁移版本为 3，账户、默认值和登录任务作为不含 Token 的 JSON 聚合保存在 `provider_account_state` 单行中，服务在互斥锁内通过 SQLite 原子更新整个快照；以下逻辑资源不分别建表：

| 数据 | 字段 |
| --- | --- |
| `provider_accounts` | `id`、`provider`、`display_name`、`provider_account_id`、`workspace_account_id`、`email`、`auth_generation`、`lifecycle_state`、创建/更新时间、最近认证时间 |
| `provider_account_defaults` | `provider`、账户选择；不存路径 |
| `ai_sessions` 扩展 | `account_kind`、`account_id`；第二阶段增加账户切换恢复所需的持久化记录 |
| 轮次受理记录 | 固定本轮账户引用和认证代次，作为执行归属及幂等校验的一部分 |

账户目录由服务根据 ID 推导。读取、写入、替换和删除均校验规范路径、目录所有权标记及链接边界。Unix 新目录使用 0700、凭据使用 0600，Windows 使用当前执行用户私有 ACL；不能只依靠进程 umask。

托管账户显式使用 Codex 的文件凭据存储，令每个 `CODEX_HOME/auth.json` 成为唯一凭据源。AIDesk 数据库不保存 Token，日志和 RPC 不传回文件内容。系统默认账户沿用用户现有文件或系统凭据库配置，不强行迁移。账户删除不宣称撤销所有已签发的远端令牌。

### 4.3 配置与系统默认环境

首版为托管账户生成最小受控 `config.toml`，固定凭据存储方式和必要的执行配置；沿用现有 hooks/MCP 等启动策略。用户系统配置可能带有自定义提供方、强制工作区、SQLite 路径或敏感环境配置，不整体复制，也不建立双向同步。后续需要共享设置时采用显式白名单和配置版本。

系统默认账户是虚拟条目，不创建托管凭据目录，不允许通过账户删除接口删除 `~/.codex`。其有效目录遵循 Host 原有启动环境，并固定为该 Host 的运行配置；不接受客户端提供任意路径。目录变化或认证变化导致原生恢复失败时明确报错，不悄悄改用托管账户。

## 5. 登录、重新认证与删除

### 5.1 登录任务

登录是 Host 持有的后台任务，生命周期独立于 RPC 连接。`login.start` 立即返回 `login_id`，通过查询和订阅取得进度；前端断线不取消任务。任务状态为 `starting → waiting_authorization → verifying → waiting_confirmation → completed`，失败、取消和超时分别进入终态，等待身份确认也有超时。Host 重启后未终结任务标记 `interrupted`，不自动再次打开浏览器。

流程：创建未就绪账户记录和暂存目录，写受控配置，使用目标 CLI 启动 `codex login`。环境只对子进程生效，不更改 Host 全局环境。解析 stdout/stderr 时分别维护有界缓冲区，授权链接不写普通日志。用户在浏览器完成登录；设备码流程返回验证地址和用户码。

每个 Host 同时只允许一个 Codex 登录任务，以规避 CLI 浏览器回调端口竞争。登录有超时、取消令牌和进程树清理，Windows 使用项目现有进程包装，不依赖未引用的 shell 拼接。用户主动登录时允许按目标桌面交互规则打开浏览器；后台启动 Host 不自动打开。

进程退出码为零不足以证明登录成功。需确认暂存凭据有效、身份可读取，必要时启动暂存 App Server 调用 `account/read`。桌面端新建浏览器账户传 `auto_add:true`，核验成功后直接发布并显示账户。设备码、重登和默认 SDK 流程仍需用户确认实际邮箱和工作区。仅打开浏览器不代表登录成功。

实现必须核对安装版本对 `--device-auth`、文件凭据存储和 `account/read` 的支持。登录解析失败或身份不明返回明确错误，不读取其他账户或系统默认凭据兜底。

### 5.2 重新认证与原子发布

重新认证先阻止该账户取得新的使用租约；如果仍有活跃轮次或探测任务，返回 `busy`。正式凭据保留，登录始终在暂存目录进行。与 ORCA 可更新身份元数据的做法不同，AIDesk 首版要求提供方账户和工作区身份匹配；不匹配时提示新增账户，取消不影响原凭据。

通过核验及必要确认后，等待该账户实例退出，再在同一文件系统中原子替换凭据，递增 `auth_generation`，失效模型及额度缓存，恢复租约准入。刷新 Token 由 Codex 管理；正常刷新不递增代次，显式重新认证、注销和配置变更才触发实例更新。

文件发布与 SQLite 不能组成一个事务。持久化 `publishing` 状态及操作 ID，再发布文件和提交新代次；保留可识别的旧文件直到提交完成。Host 启动时先完成或回滚未决发布，核对身份后才开放该账户。不能在新凭据与旧代次不一致时接受执行。

### 5.3 注销与删除

首版注销、删除都不自动取消正在运行的任务，有使用租约时返回 `busy`。取得独占生命周期租约后停止对应实例；注销清除托管凭据并保留账户记录，删除额外移除默认引用、清理私有文件并将记录置为已删除。被聊天引用的账户元数据保留墓碑，不级联删除聊天或历史。

删除默认账户后，新聊天退回明确的系统默认选择；已绑定该账户的聊天显示账户不可用，不能自动换身份续聊。文件清理失败保持可重试的 `deleting` 状态并禁止使用；不报告删除成功。历史文件保留策略与账户凭据清理分开，禁止递归穿透链接删除。

## 6. 账户解析与会话语义

### 6.1 首版规则

新建会话解析优先级为：请求显式账户 → 目标 Runtime 的提供方默认账户 → 系统默认。首版不增加项目默认值。创建时已指定提供方则立即保存具体账户；提供方尚未确定则首次发送时在会话占用下确定并持久化。

账户绑定在写入 `turn.accepted` 前完成，与提供方认领及本轮受理协调；受理后的轮次不得随默认值变化。没有原生线程且没有活跃轮次的会话可改账户；已经建立原生线程的会话在首版固定账户。换全局默认值只影响未绑定的会话。

发送顺序：检查调用权限和会话归属 → 检查既有 `turn_id` 幂等结果 → 取得会话占用 → 解析并取得账户使用租约 → 检查账户状态及启动能力 → 固定账户及配置并受理 → 取得对应实例 → 启动/恢复原生线程。等待外部 I/O 时不持有 SQLite 或账户映射锁。

同一 `turn_id` 重试必须匹配原受理账户及输入；默认值变化不能改变已受理重试的身份。模型查询、配置兼容性判断和执行全部使用同一账户解析结果。模型或原生恢复失败不会自动改用其他账户或开启新线程。

### 6.2 第二阶段：显式跨账户恢复

参考 ORCA，但不自动将所有旧聊天改为当前默认账户。新增 `ai.session.account.switch`，用户选择具体目标账户；仅会话空闲且有执行权限时允许。

切换流程：锁定会话和源/目标账户租约，记录切换意图 → 确认原线程卸载、无旧写入者 → 在目标目录暂存该线程的完整恢复材料 → 核对原生 ID、历史完整性、路径和冲突 → 在目标实例恢复 → 提交会话新绑定及账户变更事件。失败保留原绑定及源历史，不覆盖冲突副本；不能确认卸载时返回 `busy`。

切换必须有可重入的持久化操作记录。崩溃后按记录核对恢复结果，禁止两个账户同时写同一原生线程；账户租约按稳定 ID 顺序获取，避免交叉切换死锁。只迁移经验证的线程恢复材料，不复制凭据、其他聊天或数据库锁文件。不同 Codex 版本所需的 rollout 和索引修复需独立适配与验证；验证不通过时禁用切换能力。

跨账户恢复前界面说明历史将用于目标账户请求。首版不建立通用的历史目录软链接或共享 SQLite 数据库；全量共享历史另行评估。

## 7. 进程池、模型和账户事件

扩展池键为程序路径、现有对端/远程项目根、认证来源、账户选择、规范账户目录、认证代次和启动配置版本。首阶段实际以程序、对端、远程目录和 `AccountRuntime {home, generation}` 作为键，账户 ID 由规范目录隐含，认证来源沿用对端与启动器边界；固定启动参数暂不单独保存配置版本。Host 内固定的参数无需每次重新计算；未来允许动态更换 CLI 时还需按二进制代次失效。不同账户、系统默认与隔离启动器不得共用同一实例。

账户使用租约覆盖活跃轮次、模型/额度探测及启动等待。注销或重登先关闭准入，再确认租约归零并等待进程退出。现有每 Host 四个 AI 轮次、进程池最多四个实例的上限保持不变；满时只淘汰空闲实例，无可淘汰项返回 `busy`。账户数量可以超过四个，实例按需创建。登录及暂存验证使用单独受限槽位，不挤占运行中的实例。

模型缓存键增加认证来源、账户和代次；保留现有五分钟 TTL。按需查询当前查看账户，不为全部账户预启动进程。ChatGPT 额度通过 `account/rateLimits/read` 查询，保存读取时间；不支持或未知显示未知，不显示为剩余零或无限额。限流后结束或暂停该轮，提示用户处理，不自动换账户重放。

Codex RPC 分为三类路由：请求 ID 对应的响应、带线程标识的会话通知、`account/updated` 等账户通知。账户通知进入实例所属账户的有界事件通道，不能因缺少 `threadId` 被丢弃。CLI 登录状态来自登录任务，两类事件不混用。缓冲溢出触发重新获取快照，不能静默丢失关键状态。

## 8. API、权限与远程边界

以下为拟新增的 AI 流方法，不是现有协议承诺。实现时同步方法注册、能力声明、Rust/TypeScript 类型、IPC 文档和共享样例；外层 IPC version 1 不因账户字段自动变更。AI 握手公布 `provider_accounts` 能力，第二阶段另公布 `session_account_switch`，服务端拒绝未协商的新语义，不保留另一套旧账户接口。

| 方法 | 用途 |
| --- | --- |
| `ai.account.list/get` | 查询账户摘要及当前默认值；不返回本地路径、凭据、授权链接 |
| `ai.account.default.set` | 设置目标 Runtime 的提供方默认账户 |
| `ai.account.login.start/get/cancel/confirm` | 新增或重登；任务查询按权限返回短期登录信息，确认实际身份后发布 |
| `ai.account.rename/logout/remove` | 重命名、注销、删除托管账户 |
| `ai.account.usage.get` | 按账户查询额度及读取时间 |

`ai.provider.get`、`ai.model.list/get`、`ai.session.create/update` 增加 `account` 选择；会话和轮次返回固定账户引用。新建/重新登录任务由客户端提供 `operation_id`，相同 ID 返回原任务，参数不同返回 `conflict`，避免断线重试创建多个账户。账户列表订阅使用现有快照/增量机制扩展独立资源，不混入某个聊天的正文序号。

新增 `AiAccountRead`、`AiAccountManage` 权限，并在策略中明确来源：本机经过 IPC 认证可管理；远程同账号设备只有账户摘要读取和经现有策略允许的身份使用能力，首版不开放远程重命名、默认值修改、注销、删除和浏览器登录。远程设备码登录单独作为后续管理能力；首阶段没有启用入口，全部远程登录请求拒绝。登录任务只对发起主体及目标本机可见，验证地址和用户码不做全局广播。

这些业务限制不构成对已经拥有任意命令/文件访问权限的可信设备的 OS 安全隔离；整体信任边界仍遵循现有[授权规则](../permission-service.md)。

远程运行还必须通过原有 `AIDESK_ALLOW_ACCOUNT_CODEX` 和 `AiUseLocalIdentity` 检查。若配置了隔离启动器，认证来源由该启动器负责，首版不注入目标机托管账户目录；显式请求托管账户返回 `account_scope_mismatch`，失败不回退本机身份。账户管理不能借此绕过原远程隔离设计。

## 9. 界面与错误

设置页按目标设备列出系统默认及托管账户，展示名称、邮箱/工作区、认证状态、默认标记和最近额度。新聊天账户选择与模型选择联动，切换账户后重新验证模型；旧会话显示实际绑定账户。账户状态错误不影响本地历史查看。

| 错误 | 行为 |
| --- | --- |
| `account_not_found` / `account_deleted` | 拒绝执行，显示失效引用；不换默认账户 |
| `account_scope_mismatch` | 账户与提供方、执行设备或认证来源不匹配 |
| `account_identity_mismatch` | 重登身份不符，保留原凭据 |
| `provider_auth_required` | 需要在目标设备重新登录 |
| `account_unavailable` | 凭据目录不可读、所有权不明或发布未决，拒绝回退 |
| `account_login_failed` / `account_login_timeout` | 登录失败或超时，可重新开始 |
| `busy` | 会话、账户或进程容量冲突，保留现有任务 |
| `resume_unavailable` | 原生历史无法完整恢复，保留历史并明确提示 |
| `unsupported_method` / `forbidden` | 能力不支持或调用未获授权 |

日志记录账户内部 ID、任务 ID、认证代次、状态和错误类别；不记录 Token、完整认证输出、登录 URL、设备码或完整邮箱。UI 的诊断导出使用相同脱敏规则。

## 10. 迁移与实施顺序

1. 在现有数据库迁移框架增加账户表、默认值和会话绑定。已有 Codex 会话显式绑定系统默认，未绑定提供方的空会话保留待解析状态；不移动原生历史，不改业务会话 ID 和 JSONL 文件名。
2. 实现账户存储、目录所有权和生命周期租约，再完成暂存登录、发布恢复和取消清理。首次启动不扫描或导入用户其他账户。
3. 将解析后的运行配置贯穿 `SessionContext`、`provider::Input`、模型缓存和池键；迁移全部调用方。生命周期变更可只回收对应账户实例，不要求重启整个 Host。
4. 增加 API、事件和权限能力，更新 Desktop、TypeScript SDK、方法清单及共享样例。修订 [AI 服务现状](../ai-service.md)、[数据模型](data-model.md)、[接口参考](api.md)、[连接生命周期](connection-lifecycle.md) 中对应描述；在实现完成前保留其现状表述。
5. 完成首版验收后，再实现跨账户恢复及崩溃恢复；与首版分开发布能力，不预留无实现行为的接口。

Host 停止时先停止账户新操作和使用租约准入，取消登录任务及活跃轮次，等待 CLI 与 App Server 退出，完成可恢复状态落盘后再关闭存储。删除、重登和停机并发由同一账户生命周期状态机裁决。

## 11. 验证与验收

| 场景 | 验收要求 |
| --- | --- |
| 两账户并发 | 同项目使用不同账户时，目录、进程、模型缓存及原生线程不串用 |
| 默认值变化 | 已绑定聊天及已受理重试保持原账户，新聊天使用新默认 |
| 登录异常 | 浏览器关闭、设备码超时、重复请求、断线和取消均有唯一终态，无遗留进程 |
| 重新认证 | 失败、取消或身份不符不破坏旧凭据；发布前后崩溃可恢复到一致代次 |
| 生命周期竞态 | 发送、查询、注销和删除并发时，租约阻止凭据被运行中任务替换或删除 |
| 文件边界 | 标记不符、路径穿越、符号链接和 Windows junction 不得导致越界读写/删除 |
| 远程 | 控制端账户 ID 不误用；凭据不离开执行设备；身份开关及隔离启动器继续生效 |
| 容量与缓存 | 超过四个账户可按需使用；只回收空闲实例；失效缓存不影响其他账户 |
| 重启与迁移 | 旧会话 ID、历史及系统默认恢复路径不变，未决登录和删除状态可收敛 |
| 第二阶段切换 | 卸载未经确认则拒绝；恢复冲突和中断不覆盖源历史、不出现双写 |

身份、目录边界、持久化与竞态用调用真实代码的单元/集成测试验证；CLI 适配可用受控假提供方验证协议和故障路径，另外使用经授权的真实账户完成登录及身份核对。不能只以假提供方通过宣称真实登录可用。

实现阶段从仓库根目录运行 `npm test`；跨端执行 `npm run smoke`，增加与账户功能对应的场景，并使用隔离数据目录。登录、输入、窗口和焦点验证遵循仓库第二块物理显示器要求，不中断现有 Host。分别在 macOS、Windows、Linux 验证目录权限、进程清理和凭据发布；WSL 作为独立执行环境另行验收，不假设 Windows 路径可直接用作 Linux `CODEX_HOME`。

本文仅新增方案，不要求为文档变更启动真实登录或跨端 smoke。

## 12. 官方资料

- [Codex 环境变量](https://learn.chatgpt.com/docs/config-file/environment-variables)：`CODEX_HOME` 管理认证、配置、会话等状态，指定目录需要已存在。
- [Codex 认证](https://learn.chatgpt.com/docs/auth)：CLI 登录、设备码及凭据存储选择；实现时核对安装版本和组织认证要求。
- [Codex App Server](https://learn.chatgpt.com/docs/app-server)：身份查询、账户事件、模型及额度接口；以实际 CLI 生成的 schema 为准。
