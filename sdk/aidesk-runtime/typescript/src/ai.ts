import type { AIConnection } from './stream.js'
export type AccountAction =
  | 'list'
  | 'get'
  | 'default.set'
  | 'login.start'
  | 'login.get'
  | 'login.cancel'
  | 'login.confirm'
  | 'rename'
  | 'logout'
  | 'remove'
  | 'usage.get'
export type AccountSelection = { kind: 'system' } | { kind: 'managed'; account_id: string }
export type ProviderAccount = {
  id: string
  provider: 'codex'
  display_name: string
  email: string | null
  provider_account_id: string | null
  workspace_account_id: string | null
  auth_generation: number
  plan?: string | null
  rate_limits?: Record<string, unknown> | null
  usage_read_at?: number | null
  state: 'pending' | 'ready' | 'signed_out' | 'publishing' | 'deleting' | 'logging_out' | 'deleted'
  created_at: number
  updated_at: number
  last_authenticated_at: number | null
}
export type ProviderAccounts = {
  provider: 'codex'
  active_login_id: string | null
  accounts: ProviderAccount[]
  default_account: AccountSelection
}
export type AccountLogin = {
  login_id: string
  account_id: string
  operation_id: string
  state: string
  auth_url: string | null
  user_code: string | null
  expires_at: number
  error_code: string | null
  identity: {
    email: string
    provider_account_id: string
    workspace_account_id: string | null
  } | null
}
export type AccountLoginOptions = {
  operation_id: string
  account_id?: string
  device_code?: boolean
  auto_add?: boolean
}
export type AIProvider = 'codex' | 'claude_code'
export type UsageWindow = {
  used_percent: number
  duration_minutes: number | null
  resets_at: number | null
}
export type ProviderUsage = {
  provider: AIProvider
  account: string | null
  plan: string | null
  limits: { id: string; model: string | null; windows: UsageWindow[] }[]
  ordinary_usage_allowed: boolean | null
}
export type AIProviderInfo = {
  id: AIProvider
  provider: AIProvider
  name: string
  installed: boolean
  available: boolean
  auth_state: string
  version: string | null
  capabilities: string[]
}
export type AIConfig = {
  model?: string | null
  reasoning_effort?: string | null
}
export type AIModel = {
  id: string
  name: string
  is_default: boolean
  description: string | null
  capabilities: { reasoning?: boolean }
  settings: {
    reasoning_effort?: {
      type: 'enum'
      values: string[]
      default: string | null
    }
  }
}
export type AISession = {
  session_id: string
  project_id: string
  account: AccountSelection | null
  provider: AIProvider | null
  title: string
  state: string
  last_seq: number
  config: AIConfig
  active_turn_id: string | null
  last_turn_id: string | null
  error_code: string | null
  created_at: number | null
  updated_at: number
}
export type AISend = {
  turnId: string
  text: string
  provider?: AIProvider
  model?: string
  reasoningEffort?: string
}
export type AIItem = {
  item_id: string
  turn_id: string
  session_id: string
  order: number
  type: string
  revision: number
  created_at: number
  updated_at: number
  state: string
  content: {
    text?: string
    summary?: string
    name?: string
    format?: string
    phase?: 'commentary' | 'final_answer'
    action?: string
    label?: string
    command?: string
    exit_code?: number
    started?: boolean
  }
  has_detail: boolean
}
export type AIPage = {
  has_before: boolean
  before_cursor: string | null
  has_after: boolean
  after_cursor: string | null
}
export type AIActivity = {
  total: number
  running: number
  completed: number
  failed: number
  cancelled: number
  interrupted: number
  unknown: number
}
export type AITurn = {
  account?: AccountSelection | null
  auth_generation?: number | null
  accepted_at?: number
  activity?: AIActivity
  prompt_preview?: string
  turn_id: string
  turn_no: number
  session_id: string
  state: string
  model: string | null
  reasoning_effort: string | null
  error_code: string | null
  started_at: number | null
  finished_at: number | null
  usage: Record<string, unknown> | null
}
export type AIHistory = {
  session_id: string
  turns: (AITurn & { items: AIItem[]; items_page: AIPage })[]
  page: AIPage
  sync_cursor: string | null
}
export type AISnapshot = AIHistory & {
  sync_cursor: string
  session: AISession
  current_requests: unknown[]
}
export type AIHistoryQuery = {
  before?: string
  after?: string
  turn_id?: string
  turn_no?: number
  around_item?: string
  around_turn?: number
  items_before?: string
  items_after?: string
  limit?: number
  item_limit?: number
}
export type AIOutlineQuery = Pick<AIHistoryQuery, 'before' | 'after' | 'around_turn' | 'limit'>
export type AIOutlineEntry = Pick<
  AITurn,
  'turn_id' | 'turn_no' | 'state' | 'started_at' | 'finished_at'
> & {
  question: string
  answer_preview: string
  failed: number
}
export type AIOutline = {
  session_id: string
  total: number
  turns: AIOutlineEntry[]
  page: AIPage
}
export type AIChange =
  | { op: 'session.updated'; fields: Partial<AISession> }
  | { op: 'item.created' | 'item.replaced'; item: AIItem }
  | { op: 'turn.started' | 'turn.updated' | 'turn.completed'; turn: AITurn }
export type AIMessage = {
  subscription_id: string
  cursor: string
  server_time_ms?: number
} & (
  | { mode: 'snapshot' | 'reset'; snapshot: AISnapshot; reason?: string }
  | { mode: 'resume'; session: AISession }
  | { kind: 'batch'; from_cursor: string; data: { changes: AIChange[] } }
  | { kind: 'reset'; data: { snapshot: AISnapshot; reason: string } }
)
type Filter = {
  project_id?: string
  keyword?: string
  state?: string
  limit?: number
}
type List = {
  sessions: AISession[]
  page: Pick<AIPage, 'has_before' | 'before_cursor'>
}
type OnError = (error: Error) => void
export function aiClient(channel: AIConnection) {
  const call = channel.call.bind(channel)
  return {
    accountRequest: <T>(action: AccountAction, params: Record<string, unknown> = {}) =>
      call<T>('account.' + action, params),
    accounts: {
      list: () => call<ProviderAccounts>('account.list', { provider: 'codex' }),
      get: (account_id: string) => call<ProviderAccount>('account.get', { account_id }),
      watch: (receive: (v: ProviderAccounts) => void, error: OnError) =>
        channel.watch({}, (v) => receive(v.data ?? v), error, true, 'ai.account.list'),
      setDefault: (account: AccountSelection) =>
        call<ProviderAccounts>('account.default.set', { account }),
      rename: (account_id: string, display_name: string) =>
        call<ProviderAccounts>('account.rename', { account_id, display_name }),
      logout: (account_id: string) => call<ProviderAccounts>('account.logout', { account_id }),
      remove: (account_id: string) => call<ProviderAccounts>('account.remove', { account_id }),
      usage: (account: AccountSelection) =>
        call<{ usage: ProviderUsage; read_at: number }>('account.usage.get', {
          account
        }),
      login: {
        start: (options: AccountLoginOptions) => call<AccountLogin>('account.login.start', options),
        get: (login_id: string) => call<AccountLogin>('account.login.get', { login_id }),
        watch: (login_id: string, receive: (v: AccountLogin) => void, error: OnError) =>
          channel.watch(
            { login_id },
            (v) => receive(v.data ?? v),
            error,
            true,
            'ai.account.login.get'
          ),
        cancel: (login_id: string) => call<AccountLogin>('account.login.cancel', { login_id }),
        confirm: (login_id: string) => call<AccountLogin>('account.login.confirm', { login_id })
      }
    },
    usage: (provider: AIProvider, account?: AccountSelection) =>
      call<ProviderUsage>('usage.get', { provider, account }),
    providers: async () =>
      (await call<{ providers: AIProviderInfo[] }>('provider.list', {})).providers,
    provider: (provider: AIProvider, account?: AccountSelection) =>
      call<AIProviderInfo>('provider.get', { provider, account }),
    models: (provider: AIProvider, refresh = false, account?: AccountSelection) =>
      call<{
        provider: AIProvider
        source: string
        cached: boolean
        default_model: string | null
        models: AIModel[]
      }>('model.list', { provider, refresh, account }),
    model: (provider: AIProvider, model: string, refresh = false, account?: AccountSelection) =>
      call<{
        provider: AIProvider
        source: string
        cached: boolean
        model: AIModel
      }>('model.get', {
        provider,
        model,
        account,
        refresh
      }),
    create: (
      project_id: string,
      options: {
        title?: string
        account?: AccountSelection
        provider?: AIProvider
        config?: { model?: string; reasoning_effort?: string }
      } = {}
    ) => call<AISession>('session.create', { project_id, ...options }),
    list: (query: Filter & { before?: string } = {}) => call<List>('session.list', query),
    watchList: (query: Filter, receive: (list: List) => void, error: OnError) =>
      channel.watch(query, (v) => receive(v.data ?? v), error, true),
    session(sessionId: string, projectId?: string) {
      const ids = { session_id: sessionId, project_id: projectId }
      return {
        get: () => call<AISession>('session.get', ids),
        update: (patch: { title?: string; config?: AIConfig; account?: AccountSelection }) =>
          call<AISession>('session.update', { ...ids, patch }),
        remove: () => call<{ removed: boolean }>('session.remove', ids),
        outline: (query: AIOutlineQuery = {}) =>
          call<AIOutline>('session.outline', { ...query, ...ids }),
        history: (query: AIHistoryQuery = {}) =>
          call<AIHistory>('session.history', { ...query, ...ids }),
        item: (
          item_id: string,
          options: {
            include_detail?: boolean
            offset?: number
            limit?: number
            revision?: number
          } = {}
        ) =>
          call<{
            item: AIItem
            detail: null | {
              text: string
              revision: number
              total_bytes: number
              next_offset: number | null
              format: string
              offset: number
            }
          }>('session.item.get', { ...options, ...ids, item_id }),
        subscribe: (
          receive: (message: AIMessage) => void,
          error: OnError,
          options: {
            initial_turns?: number
            resume_cursor?: string
            force_reset?: boolean
          } = {}
        ) => channel.watch({ ...options, ...ids }, receive, error),
        send: ({ text, turnId, provider, model, reasoningEffort }: AISend) =>
          call<AITurn>('session.send', {
            ...ids,
            input: { text },
            turn_id: turnId,
            provider,
            options: { model, reasoning_effort: reasoningEffort }
          }),
        cancel: (turn_id: string) => call<AITurn>('session.cancel', { ...ids, turn_id })
      }
    }
  }
}
export type AIChat = ReturnType<ReturnType<typeof aiClient>['session']>
