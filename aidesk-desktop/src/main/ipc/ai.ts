import { RuntimeError, type AIDeskClient, type AISend } from '@aidesk/runtime-sdk'
import { message, type Register, type ProjectRoute } from './handlers'
import { aiErrors, type AIContext, type ChatContext } from '../../shared/ai'

export function bindAi(
  register: Register,
  client: Pick<AIDeskClient, 'ai' | 'projects'>,
  projectRoute: ProjectRoute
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
  bind('providers', (_, route) => client.ai(route).providers())
  bind('list', (c, route) => client.projects(route).sessions.list(c.projectId))
  bind('create', (c, route, title: string) =>
    client.projects(route).sessions.create(c.projectId, title)
  )
  bind('rename', (c: ChatContext, route, title: string) =>
    client.projects(route).sessions.rename(c.projectId, session(c), title)
  )
  bind('remove', (c: ChatContext, route) =>
    client.projects(route).sessions.remove(c.projectId, session(c))
  )
  bind('send', (c: ChatContext, route, options: AISend) =>
    client.ai(route).session(c.projectId, session(c)).send(options)
  )
  bind('cancel', (c: ChatContext, route, id: string) =>
    client.ai(route).session(c.projectId, session(c)).cancel(id)
  )
  bind('status', (c: ChatContext, route) =>
    client.ai(route).session(c.projectId, session(c)).status()
  )
  bind('events', (c: ChatContext, route, afterSeq: number, waitMs: number) =>
    client.ai(route).session(c.projectId, session(c)).events({ afterSeq, waitMs })
  )
}
