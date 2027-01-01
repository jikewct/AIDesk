import type { AIItem, AIMessage, AIHistory, AISession, AITurn } from '@aidesk/runtime-sdk'
import { aiErrors } from '../../../../shared/ai'

type View = {
  session?: AISession
  cursor?: string
  before?: string | null
  after?: string | null
  later: Record<string, string | null>
  turns: Map<string, AITurn>
  clockOffset: number
  items: AIItem[]
  pages: Record<string, string | null>
}
export function transcript(): View {
  return { turns: new Map(), clockOffset: 0, items: [], pages: {}, later: {} }
}
export function mergeHistory(view: View, page: AIHistory, within = false, forward = false) {
  const items = new Map(view.items.map((item) => [item.item_id, item]))
  const turns = new Map(view.turns)
  const pages = { ...view.pages }
  const later = { ...view.later }
  for (const turn of page.turns) {
    // 向前翻页可能晚于实时更新返回，只补缺失的轮次和消息。
    const { items: entries, items_page, ...metadata } = turn
    if (!turns.has(turn.turn_id)) turns.set(turn.turn_id, metadata)
    if (!within || !forward) pages[turn.turn_id] = items_page.before_cursor
    if (!within || forward) later[turn.turn_id] = items_page.after_cursor
    for (const item of entries)
      if ((items.get(item.item_id)?.revision ?? 0) < item.revision) items.set(item.item_id, item)
  }
  return {
    ...view,
    items: [...items.values()].sort((a, b) => a.order - b.order),
    turns,
    pages,
    later,
    after: within || (!forward && view.turns.size > 0) ? view.after : page.page.after_cursor,
    before: within || forward ? view.before : page.page.before_cursor
  }
}
// 历史窗口与实时窗口相邻时才拼接，重叠轮次以订阅中的最新内容为准。
export function joinWindows(history: View, live: View): View | undefined {
  const first = Math.min(...Array.from(live.turns.values(), (t) => t.turn_no))
  const last = Math.max(...Array.from(history.turns.values(), (t) => t.turn_no))
  if (last + 1 < first) return
  const turns = new Map([...history.turns, ...live.turns])
  return {
    ...live,
    turns,
    items: [...history.items.filter((item) => !live.turns.has(item.turn_id)), ...live.items],
    pages: { ...history.pages, ...live.pages },
    later: { ...history.later, ...live.later },
    before: turns.size > live.turns.size ? history.before : live.before
  }
}

export function applyMessage(view: View, message: AIMessage): View {
  const clockOffset =
    message.server_time_ms == null ? view.clockOffset : message.server_time_ms - Date.now()
  if ('mode' in message && message.mode === 'resume') {
    if (view.cursor !== message.cursor) throw Error('同步位置已变化')
    return { ...view, clockOffset, session: message.session }
  }
  if ('kind' in message && message.kind === 'batch') {
    if (message.cursor === view.cursor) return view
    if (!view.session || message.from_cursor !== view.cursor) throw Error('同步位置已变化')
    const session = { ...view.session }
    const turns = new Map(view.turns)
    const items = new Map(view.items.map((i) => [i.item_id, i]))
    for (const op of message.data.changes) {
      if (op.op === 'session.updated') Object.assign(session, op.fields)
      if ('turn' in op) {
        const old = turns.get(op.turn.turn_id)
        turns.set(op.turn.turn_id, { ...op.turn, prompt_preview: old?.prompt_preview })
      }
      if ('item' in op) {
        const old = items.get(op.item.item_id)
        if (old && old.revision >= op.item.revision) continue
        if (op.op === 'item.replaced' && !old && view.pages[op.item.turn_id]) continue
        items.set(op.item.item_id, op.item)
      }
    }
    return {
      ...view,
      cursor: message.cursor,
      session,
      turns,
      clockOffset,
      items: [...items.values()].sort((a, b) => a.order - b.order)
    }
  }
  const snapshot = 'mode' in message ? message.snapshot : message.data.snapshot
  if (snapshot.sync_cursor !== message.cursor) throw Error('快照已失效')
  return mergeHistory(
    { ...transcript(), clockOffset, session: snapshot.session, cursor: message.cursor },
    snapshot
  )
}
const actions: Record<string, string> = {
  read: '读取文件',
  list: '查看目录',
  search: '搜索内容',
  test: '运行测试',
  build: '构建项目',
  install: '安装依赖',
  git_status: '检查代码修改状态',
  git_diff: '查看代码变更',
  write: '修改文件',
  web_search: '搜索网页',
  command_execution: '执行命令',
  file_change: '修改文件'
}

function presentItem(item: AIItem) {
  const kind =
    item.type === 'user_message' ? 'user' : item.type === 'assistant_message' ? 'assistant' : 'tool'
  const action = item.content.action ?? item.type
  return {
    id: item.item_id,
    kind,
    text: item.content.text ?? '',
    phase: item.content.phase,
    title: Object.hasOwn(actions, action)
      ? actions[action]
      : (item.content.summary ?? item.content.name ?? '调用工具'),
    state: item.state,
    webSearch: item.type === 'web_search',
    createdAt: item.created_at,
    action,
    label: item.content.label,
    isCommand: item.type === 'command_execution',
    command:
      item.content.command ??
      (item.content.label?.startsWith('退出码 ') ? undefined : item.content.label),
    exitCode: item.content.exit_code ?? item.content.label?.match(/^退出码 (-?\d+)$/)?.[1],
    elapsed:
      item.content.started && item.state !== 'running'
        ? Math.max(0, item.updated_at - item.created_at)
        : undefined,
    detail: item.has_detail,
    revision: item.revision
  }
}
export type ChatItem = ReturnType<typeof presentItem>

// 只合并相邻的命令，进度说明、其他工具及轮次边界保持原顺序。
export function activityBlocks(steps: ChatItem[]) {
  const blocks: (ChatItem | ChatItem[])[] = []
  for (const item of steps) {
    const last = blocks.at(-1)
    if (!item.isCommand) blocks.push(item)
    else if (Array.isArray(last)) last.push(item)
    else blocks.push([item])
  }
  return blocks
}

export function formatDuration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  return [hours && hours + ' 小时', minutes && (minutes % 60) + ' 分', (seconds % 60) + ' 秒']
    .filter(Boolean)
    .join(' ')
}

function groupTurn(
  turn: AITurn,
  entries: ChatItem[],
  earlier?: string | null,
  later?: string | null
) {
  const running = ['starting', 'running', 'cancelling'].includes(turn.state)
  const prompt = entries.find((i) => i.kind === 'user')
  const body = entries.filter((i) => i.kind !== 'user')
  // 明确标注的最终答复始终独立展示。旧记录和 Claude 的无标记回复保留末尾连续正文。
  let split = body.findIndex((i) => i.phase === 'final_answer')
  if (split < 0) {
    split = body.length
    while (split && body[split - 1].kind === 'assistant' && !body[split - 1].phase) split--
  }
  const isReply = (i: ChatItem, index: number) =>
    index >= split && i.kind === 'assistant' && i.phase !== 'commentary'
  const steps = body.filter((item, index) => !isReply(item, index))
  const answers = body.filter(isReply)
  const failed =
    turn.activity?.failed ?? steps.filter((i) => i.kind === 'tool' && i.state === 'failed').length
  const start =
    turn.state === 'starting' ? null : (turn.started_at ?? turn.accepted_at ?? prompt?.createdAt)
  return {
    id: turn.turn_id,
    no: turn.turn_no,
    later,
    prompt,
    preview: turn.prompt_preview,
    earlier,
    steps,
    answers,
    running,
    failed,
    start,
    end: turn.finished_at,
    state: turn.state,
    activity: turn.activity,
    errorCode: turn.error_code,
    error: turn.state === 'failed' ? (aiErrors[turn.error_code ?? ''] ?? '本轮执行失败') : undefined
  }
}
export type ChatTurn = ReturnType<typeof groupTurn>

export function sessionStatus(s?: AISession) {
  return s?.active_turn_id
    ? 'running'
    : s?.state === 'failed'
      ? 'error'
      : ['interrupted', 'cancelled'].includes(s?.state ?? '')
        ? 'interrupted'
        : 'idle'
}
export function render(view: View) {
  const s = view.session
  const groups = new Map<string, ChatItem[]>()
  const items = view.items.map((item) => {
    const row = presentItem(item)
    const entries = groups.get(item.turn_id) ?? []
    entries.push(row)
    groups.set(item.turn_id, entries)
    return row
  })
  const turns = [...view.turns.values()]
    .sort((a, b) => a.turn_no - b.turn_no)
    .map((turn) =>
      groupTurn(
        turn,
        groups.get(turn.turn_id) ?? [],
        view.pages[turn.turn_id],
        view.later[turn.turn_id]
      )
    )
  return {
    status: sessionStatus(s),
    provider: s?.provider,
    account: s?.account,
    turnId: s?.active_turn_id,
    model: s?.config.model,
    clockOffset: view.clockOffset,
    items,
    turns
  }
}
