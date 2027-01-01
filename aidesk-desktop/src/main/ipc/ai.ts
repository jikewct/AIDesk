import type { ProjectOwner } from '../../shared/api'
import { errorCode, log, logId, machine, operation, turnId } from '../logging'
import { shell, type BrowserWindow } from 'electron'
import type {
  AIConfig,
  AccountAction,
  AccountSelection,
  AIProvider,
  AISession,
  AIHistoryQuery,
  AIOutlineQuery,
  AIMessage,
  AIHistory,
  AIItem,
  AITurn
} from '@aidesk/runtime-sdk'
import { RuntimeError, type AIDeskClient, type AISend } from '@aidesk/runtime-sdk'
import { message, type Register, type ProjectRoute } from './handlers'
import { aiErrors, type AIContext, type ChatContext } from '../../shared/ai'

export function bindAi(
  register: Register,
  client: Pick<AIDeskClient, 'ai' | 'projects'>,
  projectRoute: ProjectRoute,
  win: BrowserWindow
) {
  register(
    'ai:account',
    async (owner: ProjectOwner, action: AccountAction, params: Record<string, unknown>) => {
      const allowed = [
        'list',
        'get',
        'default.set',
        'login.start',
        'login.get',
        'login.cancel',
        'login.confirm',
        'rename',
        'logout',
        'remove',
        'usage.get'
      ]
      if (!allowed.includes(action)) throw Error('无效的账户操作。')
      const { route, valid } = projectRoute(owner)
      try {
        const result = await client.ai(route).accountRequest(action, params)
        if (!valid()) throw Error('账号或设备已变化，请刷新。')
        return result
      } catch (e) {
        if (e instanceof RuntimeError) throw Error(aiErrors[e.code] ?? e.message)
        throw e
      }
    }
  )
  register('ai:account-open-login', async (owner: ProjectOwner, id: string) => {
    const { route, valid } = projectRoute(owner)
    if (route) throw Error('请在执行设备上完成登录。')
    const task = await client.ai(route).accounts.login.get(id)
    if (!valid() || task.state !== 'waiting_authorization' || !task.auth_url)
      throw Error('登录链接已失效。')
    const url = new URL(task.auth_url)
    if (
      url.protocol !== 'https:' ||
      !['auth.openai.com', 'chatgpt.com'].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.port
    )
      throw Error('登录地址无效。')
    await shell.openExternal(url.href)
  })
  const pending = new Map<string, { details: ReturnType<typeof operation>; received: boolean }>()
  const events: Record<string, string> = {
    list: 'session.list_loaded',
    create: 'session.created',
    rename: 'session.renamed',
    remove: 'session.removed',
    send: 'message.accepted',
    history: 'history.loaded',
    configure: 'session.configured',
    cancel: 'turn.cancel_requested'
  }
  function contextFields(c: AIContext & { sessionId?: string }) {
    return {
      ...machine(c.machineId, c.endpointId),
      project_id: logId(c.projectId),
      session_id: logId(c.sessionId)
    }
  }
  // 额度属于设备上的智能体账号，不要求设备已打开项目。
  register(
    'ai:usage',
    async (owner: ProjectOwner, provider: AIProvider, account?: AccountSelection) => {
      const { route, valid } = projectRoute(owner)
      try {
        const usage = await client.ai(route).usage(provider, account)
        if (!valid() || usage.provider !== provider) throw Error('设备或账号已变化。')
        return usage
      } catch (error) {
        if (error instanceof RuntimeError) {
          if (
            ['unsupported_method', 'method_not_found', 'unsupported_version'].includes(error.code)
          )
            throw Error('目标设备的 Runtime 版本不支持额度查询。')
          if (error.code !== 'provider_error' && aiErrors[error.code])
            throw Error(aiErrors[error.code])
        }
        throw Error('暂时无法获取额度，请稍后刷新。')
      }
    }
  )
  register('ai:opened', async (c: ChatContext) => {
    if (c?.endpointId && c.projectId) log('chat.opened', contextFields(c))
  })
  function bind<C extends AIContext, Args extends unknown[]>(
    action: string,
    run: (context: C, route: ReturnType<ProjectRoute>['route'], ...args: Args) => Promise<unknown>
  ) {
    register('ai:' + action, async (context: C, ...args: Args) => {
      if (!context?.endpointId || typeof context.projectId !== 'string' || !context.projectId)
        throw Error('无效的 AI 请求。')
      const send = action === 'send' ? (args[0] as AISend) : undefined
      const id = turnId(send?.turnId ?? (action === 'cancel' ? args[0] : undefined))
      const provider = send?.provider
      const details = operation({
        ...contextFields(context),
        action,
        turn_id: id,
        provider: provider === 'codex' || provider === 'claude_code' ? provider : undefined
      })
      try {
        const { route, valid } = projectRoute(context)
        if (send || action === 'create')
          log('chat.route_resolved', { ...details(), remote: !!route })
        if (send) {
          log('message.sending', details())
          if (id) {
            pending.set(id, { details, received: false })
            if (pending.size > 1024) pending.delete(pending.keys().next().value!)
          }
        }
        const result = await run(context, route, ...args)
        if (!valid()) throw Error('账号或设备已变化，请刷新。')
        if (events[action]) {
          const fields = details()
          if (action === 'create') fields.session_id = logId((result as { id: string }).id)
          log(events[action], {
            ...fields,
            count: Array.isArray(result) ? result.length : undefined,
            mode: action === 'history' ? 'page' : undefined,
            turn_count: action === 'history' ? (result as AIHistory).turns.length : undefined
          })
        }
        return result
      } catch (error) {
        if (id && send && pending.get(id)?.details === details) pending.delete(id)
        log('ai.operation_failed', { ...details(), error_code: errorCode(error) }, 'WARN')
        if (error instanceof RuntimeError) throw Error(aiErrors[error.code] ?? message(error))
        throw error
      }
    })
  }
  function session(c: ChatContext) {
    if (typeof c.sessionId !== 'string' || !c.sessionId) throw Error('无效的会话。')
    return c.sessionId
  }
  const summary = (s: AISession) => ({
    id: s.session_id,
    projectId: s.project_id,
    title: s.title,
    updatedAt: Math.floor(s.updated_at / 1000)
  })
  function chat(c: ChatContext, route: ReturnType<ProjectRoute>['route']) {
    return client.ai(route).session(session(c), c.projectId)
  }
  bind('providers', (_, route) => client.ai(route).providers())
  bind(
    'models',
    async (_, route, provider: AIProvider, refresh: boolean, account?: AccountSelection) =>
      (await client.ai(route).models(provider, refresh, account)).models
  )
  bind('list', async (c, route) => {
    const result = []
    let before: string | undefined
    do {
      const page = await client.ai(route).list({ project_id: c.projectId, limit: 100, before })
      result.push(...page.sessions.map(summary))
      before = page.page.before_cursor ?? undefined
    } while (before)
    return result
  })
  bind(
    'create',
    async (
      c,
      route,
      title: string,
      provider?: AIProvider,
      config?: { model?: string; reasoning_effort?: string },
      account?: AccountSelection
    ) => summary(await client.ai(route).create(c.projectId, { title, provider, config, account }))
  )
  bind('rename', async (c: ChatContext, route, title: string) =>
    summary(await chat(c, route).update({ title }))
  )
  bind('configure', (c: ChatContext, route, config: AIConfig) => chat(c, route).update({ config }))
  bind('remove', (c: ChatContext, route) => chat(c, route).remove())
  bind('send', (c: ChatContext, route, options: AISend) => chat(c, route).send(options))
  bind('cancel', (c: ChatContext, route, id: string) => chat(c, route).cancel(id))
  bind('outline', async (c: ChatContext, route, q: AIOutlineQuery) => {
    try {
      return await chat(c, route).outline(q)
    } catch (error) {
      // 仅缺少目录能力时允许桌面端改用已授权的历史分页。
      if (
        error instanceof RuntimeError &&
        ['unsupported_method', 'method_not_found'].includes(error.code)
      )
        return null
      throw error
    }
  })
  bind('history', (c: ChatContext, route, q: AIHistoryQuery) => chat(c, route).history(q))
  bind('item', (c: ChatContext, route, id: string, revision: number, offset: number) =>
    chat(c, route).item(id, { include_detail: true, revision, offset })
  )
  const feeds = new Map<string, () => void>()
  function release(key: string) {
    feeds.get(key)?.()
    feeds.delete(key)
  }
  function clear() {
    pending.clear()
    for (const key of feeds.keys()) release(key)
  }
  win.webContents.on('did-start-loading', clear)
  win.once('closed', clear)
  register('ai:unsubscribe', async (key: string) => release(key))
  register('ai:subscribe', async (c: ChatContext, key: string, list: boolean, force: boolean) => {
    if (!c?.endpointId || !c.projectId || typeof key !== 'string' || !key || feeds.has(key))
      throw Error('无效订阅')
    const details = operation({ ...contextFields(c), action: list ? 'watch' : 'subscribe' })
    let resolved: ReturnType<ProjectRoute>
    try {
      resolved = projectRoute(c)
      if (!resolved.valid()) throw Error('设备已变化')
    } catch (error) {
      log('ai.operation_failed', { ...details(), error_code: 'unavailable' }, 'WARN')
      throw error
    }
    const { route, valid } = resolved
    if (!list) log('chat.route_resolved', { ...details(), remote: !!route })
    const push = (data: unknown, error?: string) => {
      if (!valid() || win.isDestroyed()) {
        release(key)
        return
      }
      win.webContents.send('ai:push', key, data, error)
    }
    const fail = (e: Error) => {
      log('ai.operation_failed', { ...details(), error_code: errorCode(e) }, 'WARN')
      push(null, e instanceof RuntimeError ? (aiErrors[e.code] ?? message(e)) : message(e))
    }
    function receive(message: AIMessage) {
      if (!valid() || win.isDestroyed()) return release(key)
      if ('kind' in message && message.kind === 'batch') {
        for (const change of message.data.changes) {
          if ('item' in change) reply(change.item)
        }
        for (const change of message.data.changes) {
          if (change.op === 'turn.completed') finish(change.turn)
        }
      } else if (!('mode' in message && message.mode === 'resume')) {
        const snapshot = 'mode' in message ? message.snapshot : message.data.snapshot
        log('history.loaded', {
          ...details(),
          mode: 'mode' in message && message.mode === 'snapshot' ? 'snapshot' : 'reset',
          turn_count: snapshot.turns.length
        })
        for (const turn of snapshot.turns) {
          for (const item of turn.items) reply(item)
          if (turn.finished_at != null) finish(turn)
        }
      }
      push(message)
    }
    function reply(item: AIItem) {
      if (item.type !== 'assistant_message' || !item.content?.text) return
      const sent = pending.get(item.turn_id)
      if (!sent || sent.received || sent.details().session_id !== logId(c.sessionId)) return
      sent.received = true
      log('message.received', sent.details())
    }
    function finish(turn: AITurn) {
      const sent = pending.get(turn.turn_id)
      if (!sent || sent.details().session_id !== logId(c.sessionId)) return
      log(
        'message.finished',
        {
          ...sent.details(),
          error_code: turn.error_code ? errorCode({ code: turn.error_code }) : undefined,
          state:
            turn.state === 'failed'
              ? 'failed'
              : turn.state === 'cancelled'
                ? 'cancelled'
                : 'completed'
        },
        turn.state === 'failed' ? 'WARN' : 'INFO'
      )
      pending.delete(turn.turn_id)
    }
    const feed = list
      ? client.ai(route).watchList(
          { project_id: c.projectId, limit: 100 },
          (page) => {
            log('session.list_loaded', { ...details(), count: page.sessions.length })
            push(page.sessions)
          },
          fail
        )
      : chat(c, route).subscribe(receive, fail, { force_reset: force })
    feeds.set(key, feed.stop)
  })
}
