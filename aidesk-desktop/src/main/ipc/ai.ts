import type { BrowserWindow } from 'electron'
import type { AIConfig, AIProvider, AISession, AIHistoryQuery } from '@aidesk/runtime-sdk'
import { RuntimeError, type AIDeskClient, type AISend } from '@aidesk/runtime-sdk'
import { message, type Register, type ProjectRoute } from './handlers'
import { aiErrors, type AIContext, type ChatContext } from '../../shared/ai'

export function bindAi(
  register: Register,
  client: Pick<AIDeskClient, 'ai' | 'projects'>,
  projectRoute: ProjectRoute,
  win: BrowserWindow
) {
  function bind<C extends AIContext, Args extends unknown[]>(
    action: string,
    run: (context: C, route: ReturnType<ProjectRoute>['route'], ...args: Args) => Promise<unknown>
  ) {
    register('ai:' + action, async (context: C, ...args: Args) => {
      if (!context?.endpointId || typeof context.projectId !== 'string' || !context.projectId)
        throw Error('无效的 AI 请求。')
      const { route, valid } = projectRoute(context)
      try {
        const result = await run(context, route, ...args)
        if (!valid()) throw Error('账号或设备已变化，请刷新。')
        return result
      } catch (error) {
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
    async (_, route, provider: AIProvider, refresh: boolean) =>
      (await client.ai(route).models(provider, refresh)).models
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
      config?: { model?: string; reasoning_effort?: string }
    ) => summary(await client.ai(route).create(c.projectId, { title, provider, config }))
  )
  bind('rename', async (c: ChatContext, route, title: string) =>
    summary(await chat(c, route).update({ title }))
  )
  bind('configure', (c: ChatContext, route, config: AIConfig) => chat(c, route).update({ config }))
  bind('remove', (c: ChatContext, route) => chat(c, route).remove())
  bind('send', (c: ChatContext, route, options: AISend) => chat(c, route).send(options))
  bind('cancel', (c: ChatContext, route, id: string) => chat(c, route).cancel(id))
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
    for (const key of feeds.keys()) release(key)
  }
  win.webContents.on('did-start-loading', clear)
  win.once('closed', clear)
  register('ai:unsubscribe', async (key: string) => release(key))
  register('ai:subscribe', async (c: ChatContext, key: string, list: boolean, force: boolean) => {
    if (!c?.endpointId || !c.projectId || typeof key !== 'string' || !key || feeds.has(key))
      throw Error('无效订阅')
    const { route, valid } = projectRoute(c)
    if (!valid()) throw Error('设备已变化')
    const push = (data: unknown, error?: string) => {
      if (!valid() || win.isDestroyed()) {
        release(key)
        return
      }
      win.webContents.send('ai:push', key, data, error)
    }
    const fail = (e: Error) =>
      push(null, e instanceof RuntimeError ? (aiErrors[e.code] ?? message(e)) : message(e))
    const feed = list
      ? client
          .ai(route)
          .watchList({ project_id: c.projectId, limit: 100 }, (page) => push(page.sessions), fail)
      : chat(c, route).subscribe(push, fail, { force_reset: force })
    feeds.set(key, feed.stop)
  })
}
