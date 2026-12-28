import type { AIItem, AIMessage, AIHistory, AISession } from '@aidesk/runtime-sdk'
import { aiErrors } from '../../../../shared/ai'

type View = {
  session?: AISession
  cursor?: string
  before?: string | null
  items: AIItem[]
  pages: Record<string, string | null>
}
export function transcript(): View {
  return { items: [], pages: {} }
}
export function mergeHistory(view: View, page: AIHistory, within = false) {
  const items = new Map(view.items.map((item) => [item.item_id, item]))
  const pages = { ...view.pages }
  for (const turn of page.turns) {
    pages[turn.turn_id] = turn.items_page.before_cursor
    for (const item of turn.items)
      if ((items.get(item.item_id)?.revision ?? 0) < item.revision) items.set(item.item_id, item)
  }
  return {
    ...view,
    items: [...items.values()].sort((a, b) => a.order - b.order),
    pages,
    before: within ? view.before : page.page.before_cursor
  }
}
export function applyMessage(view: View, message: AIMessage): View {
  if ('mode' in message && message.mode === 'resume') {
    if (view.cursor !== message.cursor) throw Error('同步位置已变化')
    return { ...view, session: message.session }
  }
  if ('kind' in message && message.kind === 'batch') {
    if (message.cursor === view.cursor) return view
    if (!view.session || message.from_cursor !== view.cursor) throw Error('同步位置已变化')
    const session = { ...view.session }
    const items = new Map(view.items.map((i) => [i.item_id, i]))
    for (const op of message.data.changes) {
      if (op.op === 'session.updated') Object.assign(session, op.fields)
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
      items: [...items.values()].sort((a, b) => a.order - b.order)
    }
  }
  const snapshot = 'mode' in message ? message.snapshot : message.data.snapshot
  if (snapshot.sync_cursor !== message.cursor) throw Error('快照已失效')
  return mergeHistory(
    { ...transcript(), session: snapshot.session, cursor: message.cursor },
    snapshot
  )
}
export function render(view: View) {
  const s = view.session
  const status = s?.active_turn_id
    ? 'running'
    : s?.state === 'failed'
      ? 'error'
      : ['interrupted', 'cancelled'].includes(s?.state ?? '')
        ? 'interrupted'
        : 'idle'
  const seen = new Set<string>()
  return {
    status,
    provider: s?.provider,
    turnId: s?.active_turn_id,
    model: s?.config.model,
    error: s?.error_code ? (aiErrors[s.error_code] ?? '执行失败') : undefined,
    items: view.items.map((item) => {
      const earlier = seen.has(item.turn_id) ? null : view.pages[item.turn_id]
      seen.add(item.turn_id)
      return {
        id: item.item_id,
        kind:
          item.type === 'user_message'
            ? 'user'
            : item.type === 'assistant_message'
              ? 'assistant'
              : 'tool',
        text: item.content.text ?? '',
        title: item.content.summary ?? item.content.name ?? item.type,
        state: item.state,
        webSearch: item.type === 'web_search',
        createdAt: item.created_at,
        earlier,
        detail: item.has_detail,
        revision: item.revision
      }
    })
  }
}
