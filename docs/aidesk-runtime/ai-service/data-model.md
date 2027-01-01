# 资源定位与会话数据模型

[接口清单](api.md) · [同步协议](streaming.md)

## 1. ID 和作用域

**本次只调整新建项目与会话的 ID 生成规则。** 由目标 Host 生成标准 UUID，采用 UUID v4。其他现有 ID 继续按原含义使用。UI 不依赖 ID 格式推断时间、顺序或所属设备。

| 字段 | 范围 | 规则 |
| --- | --- | --- |
| `project_id` | 项目 | 新建使用 UUID，创建会话和按项目筛选时使用 |
| `session_id` | 会话 | 新建使用 UUID，在目标设备内可独立定位 |
| `turn_id` | 会话内一次发送 | 保留现有 UUID 和重试幂等语义。检索时带 `session_id` |
| `turn_no` | 单会话 | 首次受理时从 1 递增。取消或失败保留编号，幂等重试不增加 |
| `item_id` | 单会话 | 传输为不透明字符串，当前使用消息首次出现的事件序号。无需 UUID 或全局定位 |
| `order` | 单会话 | 消息首次出现时确定的稳定顺序，可使用创建事件序号。后续更新不移动消息 |
| `seq` | 单会话日志 | 延续现有递增事件序号，一条消息可对应多条事件 |
| `revision` | 单个 Item | 每次内容或状态变更递增，供局部更新校验 |
| `id`、`subscription_id` | 单条连接 | 分别关联 RPC 响应和订阅。断线后重新建立订阅 |
| `request_id` | 交互请求 | 用于匹配审批和用户输入，独立于 RPC 的 `id` |
| Codex 原生标识 | 提供方内部 | 保留 `threadId / turnId / itemId` 与业务资源的映射，客户端不可指定原生恢复标识 |

现有项目和会话的 32 位十六进制 ID，以及历史导入的合法 ID，均原样保留。读取时不强制 UUID 解析，不批量改库或重命名 `.ai/sessions/<session_id>.jsonl`。继续校验文件名、根目录及路径边界。

## 2. 定位与授权

`ai_sessions.id` 已是 [SQLite 独立主键](../../../aidesk-runtime/crates/aidesk-storage/src/schema.sql)。会话级请求使用 `session_id` 查询所属项目，内部仍检查项目、会话的可见性和调用权限。通常的读取可以使用以下关联条件。

```sql
SELECT s.id, s.project_id, s.provider, s.resume_id, p.path
FROM ai_sessions AS s JOIN projects AS p ON p.id = s.project_id
WHERE s.id = ? AND s.hidden = 0 AND p.hidden = 0
```

恢复隐藏记录采用单独授权路径。执行前通过目标 Host 获取规范工作目录和会话占用，禁止由客户端提供路径代替归属校验。轮次和消息按 `session_id + turn_id` 或 `session_id + item_id` 定位。按第十轮查找时传 `session_id + turn_no=10`。

UUID 本身不携带设备地址。客户端跨设备收藏建议保存 `endpoint_id + session_id`，设备码用于建立路由，`expected_endpoint_id` 用于核对身份。跨设备全局资源目录不在 V2 首批范围。

## 3. 数据字典

以下类型用于 [RPC 返回值](api.md) 和[增量推送](streaming.md)。使用 TypeScript 记法说明 JSON 类型，字段名与线上报文一致。`?` 表示字段可缺省，`null` 表示未设置、未知或尚未发生。时间为 Unix 毫秒，计数器为非负安全整数。V1 的时间和主键需按原格式转换。

### 提供方账户

`AccountSelection` 为 `{kind:"system"}` 或 `{kind:"managed",account_id:string}`，ID 只在执行 Runtime 内有效。会话和受理轮次包含 `account`，新轮次另含 `auth_generation`；旧事件中缺省为未知，不能推断成当前默认账户。新建时未指定账户才解析目标 Runtime 默认值，已有原生线程不可换账户。存储迁移至版本 3，原有已绑定提供方的会话显式使用系统默认，原生 ID 和日志文件不变。详情见[账户接口](accounts.md)。

### 提供方、模型与配置

```typescript
type Provider = {
  id: string                    // 例如 codex、claude_code
  name: string
  installed: boolean
  available: boolean
  auth_state: 'authenticated' | 'unauthenticated' | 'unknown'
  version: string | null
  capabilities: string[]        // models、streaming、resume、cancel、respond 等
}

type Setting =
  | { type: 'enum', values: string[], default: string | null }
  | { type: 'integer' | 'number', min: number, max: number, step?: number, default: number | null }
  | { type: 'boolean', default: boolean | null }

type Model = {
  id: string                    // 仅在同一个 provider 内唯一
  name: string
  description: string | null
  is_default: boolean
  capabilities: {
    image_input?: boolean
    file_input?: boolean
    tool_call?: boolean
    reasoning?: boolean
    context_window?: number     // token 数
    max_output_tokens?: number  // 硬上限
  }
  settings: Record<string, Setting>
}

type Config = {
  model?: string
  reasoning_effort?: string
  verbosity?: string
  temperature?: number
  max_output_tokens?: number
  service_tier?: string
}
type ConfigPatch = { [K in keyof Config]?: Config[K] | null }
```

- 连接的 `methods` 表示可调用的 RPC，`features` 表示可用的传输机制，Provider 的 `capabilities` 表示执行环境能力。模型支持图片不代表当前输入协议接受图片。工具可用性还受设备和会话授权限制。
- 模型的 `capabilities` 只读，省略表示未知，false 表示确认不支持。`settings` 声明可调字段的类型、合法范围和默认值。只有支持的字段才显示控件。模型 ID 从目录选择，不作为 settings 的子项。首批实现 model 和 reasoning_effort，其余仅在适配器支持且目录明确声明时开放。
- `source=provider` 来自目标机实际探测，`builtin` 表示内置候选，仅作提示。cached 表示本次命中缓存，和来源相互独立。按目标身份、访问主体、提供方和执行环境隔离缓存，建议有效期 5 分钟。账号、权限、启动器变化时失效。无法确认的能力不得标成已支持。
- 优先级为单轮 options → 会话 config → 提供方默认值。会话返回的 config 使用 ConfigPatch 的值域，未指定的 model、reasoning_effort 返回 null。补丁省略字段保留，传 null 清除。切换模型时，仅在新模型确认兼容时继承旧档位，否则清除。显式指定不兼容组合返回 invalid_params。取消、重试或重置不改变已受理轮次的配置。
- 例如会话默认 medium，本轮传 high，当前 Turn 使用 high，下一轮仍为 medium。沙箱、网络、文件权限、审批策略不能通过模型配置修改。

### 会话、轮次、消息与交互

```typescript
type TurnState = 'starting' | 'running' | 'waiting_approval' | 'waiting_input'
  | 'cancelling' | 'completed' | 'cancelled' | 'failed' | 'interrupted'

type Session = {
  session_id: string
  project_id: string
  title: string
  provider: string | null  // 项目接口创建的会话在首次发送前可未绑定
  config: ConfigPatch
  state: 'idle' | TurnState
  active_turn_id: string | null
  last_turn_id: string | null
  last_seq: number
  created_at: number | null
  updated_at: number
  error_code: string | null
}

type Turn = {
  session_id: string
  turn_id: string
  turn_no: number
  state: TurnState
  model: string | null
  reasoning_effort: string | null
  accepted_at?: number
  prompt_preview?: string
  activity?: {
    total: number
    running: number
    completed: number
    failed: number
    cancelled: number
    interrupted: number
    unknown: number
  }
  started_at: number | null
  finished_at: number | null
  usage: { scope: 'turn' | 'session', input_tokens: number, output_tokens: number } | null
  error_code: string | null
}

type Item = {
  session_id: string
  turn_id: string
  item_id: string
  type: string
  state: 'pending' | 'running' | 'streaming' | 'completed' | 'cancelled' | 'failed' | 'interrupted' | 'unknown'
  revision: number
  order: number
  created_at: number | null
  updated_at: number | null
  content: Record<string, unknown>
  has_detail: boolean
}

type DetailChunk = {
  format: 'text' | 'markdown' | 'diff'
  revision: number
  offset: number
  text: string
  total_bytes: number
  next_offset: number | null
}

type Interaction = {
  session_id: string
  turn_id: string
  request_id: string
  type: 'approval' | 'input'
  state: 'pending' | 'answered' | 'expired' | 'cancelled'
  content: string
  choices: string[]
  expires_at: number | null
}
```

- Session.state 描述活跃轮次或最近终态，从未发送时为 idle。last_turn_id 包含进行中的轮次。终态必须清空 active_turn_id。已受理时固定配置，Turn 展示已知的本轮值，提供方稍后确认的值通过更新补齐。旧记录无可靠时间时返回 null。
- `usage.scope=session` 表示会话累计，不能对各轮重复累加。交互请求仅发给有权处理的主体，input 的 choices 为空，审批选项由目标 Host 生成。轮次结束后仍待处理的请求转为 cancelled。
- 消息正文以 content 承载。has_detail 为 true 表示另有可展开的完整内容。DetailChunk 从完整脱敏正文起点计数，客户端用完整内容替换预览。next_offset 为 null 表示最后一段。内容改变时递增 revision，禁止跨版本拼接。

| Item.type | content 核心字段 | 归并规则 |
| --- | --- | --- |
| user_message、assistant_message | `format: text 或 markdown, text: string` | 同一个 Item 才能追加文本，不跨工具合并 |
| command_execution | `name, summary`，可选的 `command`、`exit_code` | 命令预览和退出码直接随消息返回，结束时保留开始阶段的命令 |
| file_change | `name, summary`，经脱敏后可扩展 path、action、additions、deletions | 返回受控相对路径，Diff 按需取 |
| tool_call、web_search | `name: string, summary: string` | 用稳定调用 ID 配对，同名并发不串线 |
| plan | `steps: {text: string, state: string}[]` | 更新原计划 |
| approval_request、user_input_request | `request_id: string, summary: string` | 通过 current_requests 获取可用操作 |
| error、unknown | `summary: string, code?: string` | 展示安全摘要，不丢弃消息顺序 |

### 轮次活动与计时

`aidesk-agent/src/activity/mod.rs` 将 Codex 和 Claude Code 的工具事件转换为统一活动。该目录下的 `command.rs` 识别 Shell 命令，`outcome.rs` 判断工具结果。`aidesk-storage/src/history.rs` 负责匹配调用和读写历史，`history/activity.rs` 负责更新轮次统计和处理轮次结束时仍在运行的工具。

- 时间戳为 Unix 毫秒，目前日志精度为秒。已启动轮次从 `started_at` 算到 `finished_at`，缺少开始时间时可退回 `accepted_at` 或用户消息时间。执行设备在会话订阅帧顶层返回 `server_time_ms`，用于校准运行中计时。主机时间不参与游标计算。
- `activity` 是整轮工具统计，保存在 ai_turn 中。每次工具状态变化随 `turn.updated` 下发，终态随 `turn.completed` 下发。按调用 ID 替换上一次状态，重试用新 ID。取消、中断、未知结果不计入失败。整轮失败时尚未结束的调用记为中断。工具完成但缺少可靠结果时记为 unknown。旧索引可能没有统计，不能根据整轮结果推断每一步成败。
- 日志沿用 v1 事件，新增可选的 `activity` 元数据。工具事件包含 `kind=tool` 和可选 action、outcome，正文事件可标注 commentary 或 final_answer。历史和推送的助手消息通过 `content.phase` 区分进度与最终答复。缺失时保留末尾连续正文，之前的消息随过程折叠。
- 工具 `content.action` 可为 read、list、search、test、build、install、git_status、git_diff、write、web_search。优先采用提供方的结构化动作，只对单一命令应用本地规则。命令预览在本地生成并写入历史，最多 384 个字符，超长附加省略号。常见凭据参数、URL 和多行脚本会被隐藏，规则不能覆盖所有敏感信息。工具事件的可选字段 `activity.exit_code` 单独记录退出码。其他工具由 activity/detail.rs 提取文件名和查询词。可选的 `content.label` 是首行摘要，最多 96 字符。工具详情通过 item.get 按需读取。`content.started` 为真时可用更新时间与创建时间之差估算已结束步骤耗时。
- 如果当前页缺少本轮最早的用户请求，`prompt_preview` 最多提供前 240 个字符。加载到完整消息后以原消息为准，向前翻页不回写较新的轮次统计。

## 4. 历史窗口与分页

```typescript
type Page = {
  has_before: boolean
  before_cursor: string | null
  has_after: boolean
  after_cursor: string | null
}
type TurnWithItems = Turn & { items: Item[], items_page: Page }
type History = {
  session_id: string
  turns: TurnWithItems[]
  page: Page
  sync_cursor: string | null
}
type Snapshot = {
  session: Session
  turns: TurnWithItems[]
  page: Page
  current_requests: Interaction[]
  sync_cursor: string
}
```

1. 默认取最近 10 轮，包括进行中的轮次。1000 轮会话首次显示 991～1000，before 取 981～990，after 从上边界之后读取。边界不重复。结果按 turn_no、轮内 order 升序。无更多内容时对应 has_* 为 false 且游标为 null。
2. around_turn 或 around_item 保证定位目标可见。窗口优先放入目标前的 ⌊(limit−1)/2⌋ 轮和后续轮次，一侧不足时从另一侧补足。精确查询只返回目标轮。轮内分页只返回所属轮的一个片段，合并时沿用原外层翻页位置。
3. 默认每轮最多 50 个 Item，先展示最近部分。超长工具输出或正文先返回摘要和 has_detail。建议单页约 1 MiB，完整帧不得超过协商上限。优先缩小相邻轮次窗口，再分页单轮消息，始终保留定位目标和继续读取的游标。无法放入最小结果时返回 response_too_large。
4. 翻页游标绑定设备、身份、会话或列表范围、方向、代际和排序边界。不得混用列表、轮次、消息和实时游标。同步游标仅在客户端持有对应状态时可用于续订。以 history 首次建缓存时，续订还需取得同一边界的会话元数据和待处理请求，见[续传约定](streaming.md)。
5. UI 以 turn_id、item_id 去重，按 revision 保留新版本。上翻时保留滚动锚点，新消息写入尾部。使用虚拟列表和有限缓存，丢弃缓存时一并丢弃依赖该缓存的同步位置。

## 5. 提供方映射、索引与异常恢复

- Runtime 受理输入时写入 user_message，和原生回显去重。Codex 按原生线程、轮次、Item 标识归并 started、delta、completed，Claude Code 按消息、内容块、tool_use_id 关联工具请求与结果。首个增量先到时补建 Item。最终完整内容与累积文本不符时以完整 Item 纠正。每轮仅写入一次终态。
- 当前命令和文件变更只显示类型和安全摘要，不采集原始命令、工具输出和 Diff。旧记录缺少原生边界时只合并同轮连续文本，按工具边界拆开。保留稳定业务 ID，不虚构调用详情。禁止把隐藏推理、凭据、未过滤原生帧或敏感参数写入历史或推送。
- 项目与会话元数据保存在 projects.db。存储层按会话维护单写入顺序，追加 JSONL 后更新可重建的索引和已应用位置，提交后再发布变化。标题、配置和审批变化也必须进入可恢复的同步顺序，不能仅靠正文 seq 推断。
- [SQLite 索引](../../../aidesk-runtime/crates/aidesk-storage/src/history.sql) 按会话持久化轮次摘要，分别对轮次号及 ID 建唯一约束。消息索引记录 item_id、所属轮次、order、revision、摘要与详情位置。维护最近物化状态，普通冷启动直接定位尾页，读取大轮次摘要时不解码全部输出。
- 终态持久化检查点。普通重启核验长度和修改时间后复用索引。首次导入、非正常退出未写入检查点或文件变更时按需扫描日志重建，替换 generation。增量缓存保留最近 512 条记录，单次追赶最多 32 条，缺少对应状态或超限时返回新快照。
