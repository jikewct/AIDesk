import { observeAccounts } from '../../store/provider-accounts'
import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  AIOutlineQuery,
  AIProvider,
  AIProviderInfo,
  AIModel,
  AccountSelection,
  ProviderAccounts
} from '@aidesk/runtime-sdk'

import { canOpenTerminal } from '../../../../shared/api'
import { useDesk, type Tab } from '../../store/workspace'
import {
  aiContext,
  bindSession,
  recordRun,
  refreshSessions,
  stillCurrent
} from '../../store/sessions'
import { projectError } from '../../store/projects'
import {
  applyMessage,
  joinWindows,
  mergeHistory,
  render,
  sessionStatus,
  transcript
} from './runtime-events'

export function useRuntimeChat(tab: Tab | undefined, visible: boolean) {
  const task = useDesk((s) => s.tasks.find((t) => t.id === tab?.taskId))
  const device = useDesk((s) => s.machines.find((m) => m.id === task?.machineId))
  const scope = useDesk((s) => (tab?.machineId === 'local' ? undefined : s.account?.scope))
  const historyOnly = useRef(false)
  const [providers, setProviders] = useState<AIProviderInfo[]>([])
  const [choice, choose] = useState<AIProvider>(tab?.provider ?? 'codex')
  const [model, setModel] = useState(tab?.initialModel ?? '')
  const [effort, setEffort] = useState('')
  const [accountChoice, setAccountChoice] = useState<AccountSelection>()
  const [accountList, setAccountList] = useState<ProviderAccounts>()
  const [models, setModels] = useState<AIModel[]>([])
  const [loadingModels, setLoadingModels] = useState(false)
  const [catalogError, setCatalogError] = useState('')
  const [refresh, refreshModels] = useState(0)
  const forceRefresh = useRef(false)
  const generation = useRef(0)
  const [paging, setPaging] = useState(false)
  const [problem, setProblem] = useState('')
  const [probeError, setProbeError] = useState('')
  const [probing, setProbing] = useState(true)
  const [loading, setLoading] = useState(!!tab?.sessionId)
  const [revision, reload] = useState(0)
  const [probe, reprobe] = useState(0)
  const [data, setView] = useState(transcript)
  const cache = useRef(data)
  // 跳到尚未加载的历史区间时保留实时窗口，避免新回复插入不连续的历史。
  const tail = useRef<ReturnType<typeof transcript> | null>(null)
  const [navigationError, setNavigationError] = useState('')
  const [latestNo, setLatestNo] = useState(0)
  const view = useMemo(() => render(data), [data])
  const id = tab?.sessionId
  const opened = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!visible || !tab || !task?.projectId || !task.endpointId || opened.current === tab.id)
      return
    opened.current = tab.id
    void window.desk.ai.opened({ ...aiContext(task, scope), sessionId: id }).catch(() => {})
  }, [visible, tab, task, scope, id])
  const key = 'aidesk-provider-' + task?.endpointId
  const provider = view.provider ?? choice
  // 标签跟随当前会话的实际提供方，重新探测时保留新建菜单或输入框的选择。
  useEffect(() => {
    if (!tab || tab.provider === provider || (id ? !view.provider : probing)) return
    useDesk.setState((state) => ({
      tabs: state.tabs.map((t) => (t.id === tab.id ? { ...t, provider } : t))
    }))
  }, [tab?.id, tab?.provider, provider, probing, id, view.provider])
  const info = providers.find((p) => p.provider === provider)
  const remote = tab?.machineId !== 'local'
  const legacyHost = useDesk((s) => s.machines.find((m) => m.id === 'local')?.legacyAiHost)
  const online =
    !legacyHost &&
    !!device?.endpointId &&
    device.endpointId === task?.endpointId &&
    canOpenTerminal(device) &&
    (!remote || !!scope)
  useEffect(() => {
    setProviders([])
    if (!task?.projectId || !tab || !online) return
    let live = true
    setProbing(true)
    setProbeError('')
    void window.desk.ai
      .providers(aiContext(task, scope))
      .then((list) => {
        if (!live) return
        setProviders(list)
        if (tab.provider) return
        const preferred = localStorage.getItem(key)
        choose(
          list.find((p) => p.installed && p.provider === preferred)?.provider ??
            list.find((p) => p.installed)?.provider ??
            'codex'
        )
      })
      .catch((e) => {
        if (live) setProbeError(projectError(e))
      })
      .finally(() => {
        if (live) setProbing(false)
      })
    return () => {
      live = false
    }
  }, [tab?.id, task?.projectId, task?.endpointId, scope, online, probe])
  const account = id ? (view.account ?? undefined) : (accountChoice ?? accountList?.default_account)
  const accountKey = JSON.stringify(account)
  useEffect(() => {
    setAccountChoice(undefined)
    setAccountList(undefined)
    if (!task?.endpointId || !online) return
    return observeAccounts(aiContext(task, scope), (list) => {
      if (list) setAccountList((old) => (JSON.stringify(old) === JSON.stringify(list) ? old : list))
    })
  }, [task?.endpointId, scope, online])
  useEffect(() => {
    const force = forceRefresh.current
    forceRefresh.current = false
    if (!force) setModels([])
    setCatalogError('')
    if (!task?.projectId || !online || !info?.installed) {
      setLoadingModels(false)
      return
    }
    setLoadingModels(true)
    let live = true
    void window.desk.ai
      .models(aiContext(task, scope), provider, force, provider === 'codex' ? account : undefined)
      .then((list) => {
        if (live) setModels(list)
      })
      .catch((e) => {
        if (live) setCatalogError(projectError(e))
      })
      .finally(() => {
        if (live) setLoadingModels(false)
      })
    return () => {
      live = false
    }
  }, [provider, info?.installed, scope, online, task?.endpointId, refresh, accountKey])
  useEffect(() => {
    generation.current++
    tail.current = null
    historyOnly.current = false
    setLatestNo(0)
    setNavigationError('')
    cache.current = transcript()
    setView(cache.current)
    setPaging(false)
    setProblem('')
    setLoading(!!id)
    if (!tab || !task?.projectId || !id || !online || !visible) return
    const c = { ...aiContext(task, scope), sessionId: id }
    let live = true
    const release = window.desk.ai.subscribe(
      c,
      (message) => {
        if (!live || !stillCurrent(c)) return
        if (
          ('mode' in message && message.mode !== 'resume') ||
          ('kind' in message && message.kind === 'reset')
        ) {
          generation.current++
          setPaging(false)
        }
        try {
          const next = applyMessage(tail.current ?? cache.current, message)
          if (tail.current) {
            tail.current = next
            cache.current = {
              ...cache.current,
              session: next.session,
              clockOffset: next.clockOffset
            }
          } else cache.current = next
          const latest = next.turns.get(next.session?.last_turn_id ?? '')
          setLatestNo(
            latest?.turn_no ?? Math.max(0, ...Array.from(next.turns.values(), (t) => t.turn_no))
          )
          setView(cache.current)
          setProblem('')
          setLoading(false)
          setModel(next.session?.config.model ?? '')
          setEffort(next.session?.config.reasoning_effort ?? '')
          recordRun(task, id, sessionStatus(next.session))
        } catch {
          reload((n) => n + 1)
        }
      },
      (msg) => {
        if (live) {
          setProblem(projectError(msg))
          setLoading(false)
        }
      },
      revision > 0
    )
    return () => {
      live = false
      generation.current++
      release()
    }
  }, [tab?.id, id, task?.projectId, task?.endpointId, scope, online, revision, visible])
  function latest() {
    generation.current++
    setPaging(false)
    setNavigationError('')
    if (tail.current) {
      cache.current = tail.current
      tail.current = null
      setView(cache.current)
    }
  }

  async function outline(query: AIOutlineQuery) {
    if (!task || !id) throw Error('当前会话不可用')
    const context = { ...aiContext(task, scope), sessionId: id }
    if (!historyOnly.current) {
      const result = await window.desk.ai.outline(context, query)
      if (result) return result
      historyOnly.current = true
    }
    // 旧设备的历史游标只交回 history，限制每轮读取的条目数。
    const history = await window.desk.ai.history(context, { ...query, limit: 30, item_limit: 4 })
    const turns = render(mergeHistory(transcript(), history)).turns
    return {
      session_id: id,
      total: latestNo,
      page: history.page,
      turns: turns.map((turn, index) => ({
        turn_id: turn.id,
        turn_no: turn.no,
        state: turn.state,
        started_at: history.turns[index].started_at,
        finished_at: history.turns[index].finished_at,
        question: (turn.prompt?.text || turn.preview || '').slice(0, 100),
        answer_preview: turn.answers[0]?.text.slice(0, 200) ?? '',
        failed: turn.failed
      }))
    }
  }

  async function more(inside?: string, forward = false, target?: number) {
    if (!task || !id || paging) return false
    const epoch = generation.current
    setPaging(true)
    setNavigationError('')
    try {
      const page = await window.desk.ai.history(
        { ...aiContext(task, scope), sessionId: id },
        target
          ? { around_turn: target, limit: 11 }
          : inside
            ? forward
              ? { items_after: inside }
              : { items_before: inside }
            : forward
              ? { after: cache.current.after ?? undefined }
              : { before: cache.current.before ?? undefined }
      )
      if (epoch !== generation.current) return false
      const live = tail.current ?? cache.current
      const historyWindow = mergeHistory(
        target ? transcript() : cache.current,
        page,
        !!inside,
        forward
      )
      if (target || tail.current) {
        const joined = joinWindows(historyWindow, live)
        tail.current = joined ? null : live
        cache.current = joined ?? {
          ...historyWindow,
          session: live.session,
          clockOffset: live.clockOffset
        }
      } else cache.current = historyWindow
      setView(cache.current)
      return true
    } catch (e) {
      if (epoch === generation.current) setNavigationError(projectError(e))
      return false
    } finally {
      if (epoch === generation.current) setPaging(false)
    }
  }
  async function expand(itemId: string, revision: number) {
    if (!task || !id) return
    const epoch = generation.current
    let text = '',
      offset: number | null = 0
    try {
      while (offset !== null) {
        const result: Awaited<ReturnType<typeof window.desk.ai.item>> = await window.desk.ai.item(
          { ...aiContext(task, scope), sessionId: id },
          itemId,
          revision,
          offset
        )
        if (epoch !== generation.current || !result.detail) return
        text += result.detail.text
        offset = result.detail.next_offset
      }
      cache.current = {
        ...cache.current,
        items: cache.current.items.map((it) =>
          it.item_id === itemId && it.revision === revision
            ? { ...it, has_detail: false, content: { ...it.content, text } }
            : it
        )
      }
      setView(cache.current)
    } catch (e) {
      if (epoch === generation.current) setProblem(projectError(e))
    }
  }
  async function configure(model: string, effort: string) {
    if (task && id)
      await window.desk.ai.configure(
        { ...aiContext(task, scope), sessionId: id },
        { model: model || null, reasoning_effort: effort || null }
      )
    setModel(model)
    setEffort(effort)
  }
  async function send(text: string) {
    if (!task || !tab) return
    const owner = aiContext(task, scope)
    let sessionId = id
    if (!sessionId) {
      const session = await window.desk.ai.create(
        owner,
        Array.from(text.trim().replace(/\s+/g, ' ')).slice(0, 42).join(''),
        provider,
        { model: model || undefined, reasoning_effort: effort || undefined },
        provider === 'codex' ? account : undefined
      )
      if (!stillCurrent(owner)) return
      bindSession(tab.id, session)
      sessionId = session.id
      void refreshSessions(task).catch(() => {})
    }
    const c = { ...owner, sessionId }
    const turnId = crypto.randomUUID()
    setProblem('')
    try {
      await window.desk.ai.send(c, { text, turnId, provider })
    } catch (error) {
      const status = await window.desk.ai.history(c, { turn_id: turnId }).catch(() => undefined)
      if (status?.turns[0]?.turn_id !== turnId) throw error
    }
    return turnId
  }
  async function stop() {
    if (task && id && view.turnId)
      await window.desk.ai.cancel({ ...aiContext(task, scope), sessionId: id }, view.turnId)
  }
  function retry() {
    setProblem('')
    if (!online) void useDesk.getState().refresh()
    reprobe((n) => n + 1)
    reload((n) => n + 1)
  }
  const agentName = provider === 'codex' ? 'Codex' : 'Claude Code'
  const agentKey = provider === 'codex' ? 'CODEX' : 'CLAUDE'
  const remoteNotice = `远程 ${agentName} 不可用。请确认目标设备已安装并登录 ${agentName}，且 AIDESK_ALLOW_ACCOUNT_${agentKey} 未设为 0。若已配置 AIDESK_REMOTE_${agentKey}_BIN，请检查该隔离启动器。修改配置后请重启目标设备的 Runtime。`
  const notice = legacyHost
    ? '本机 Runtime 版本过旧，无法连接本机或远程 AI。请更新并重启本机 Runtime。'
    : !online
      ? device?.status === 'offline'
        ? '设备离线，恢复连接后将继续同步。'
        : '正在等待设备信息，请刷新设备列表。'
      : problem ||
        probeError ||
        (!probing && !info?.installed
          ? remote
            ? remoteNotice
            : '本机未检测到此 AI 服务，请检查安装或切换提供方。'
          : '')
  return {
    view,
    account,
    accountList,
    chooseAccount: (value: AccountSelection) => {
      if (id) return
      setAccountChoice(value)
      setModel('')
      setEffort('')
    },
    loading: online && (loading || (!id && probing)),
    ready: online && !problem && !probeError && !!info?.installed && !probing,
    notice,
    send,
    stop,
    retry,
    device,
    endpointId: task?.endpointId,
    providers,
    providerError: !online ? notice : probeError,
    probing: online && probing,
    provider,
    model,
    models,
    selectedModel: models.find((m) => (model ? m.id === model : m.is_default)),
    effort,
    configure,
    refreshModels: () => {
      forceRefresh.current = true
      refreshModels((n) => n + 1)
    },
    otherModels: (p: AIProvider) =>
      task && online ? window.desk.ai.models(aiContext(task, scope), p) : Promise.resolve([]),
    catalogError,
    loadingModels,
    more,
    paging,
    before: data.before,
    after: data.after,
    latestNo,
    latest,
    outline,
    navigationError,
    clearNavigationError: () => setNavigationError(''),
    expand,
    select: (p: AIProvider) => {
      choose(p)
      localStorage.setItem(key, p)
      setModel('')
      setEffort('')
    }
  }
}
