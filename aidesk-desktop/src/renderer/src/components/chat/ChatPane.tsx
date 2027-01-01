import { useEffect, useRef, useState } from 'react'
import type { IDockviewPanelProps } from 'dockview-react'
import { ChatUsage } from '../usage/Usage'
import { ChatOutline } from './outline/ChatOutline'
import { useTurnNavigation } from './outline/useTurnNavigation'
import { TurnActivity } from './TurnActivity'
import {
  ArrowUp,
  Check,
  Copy,
  MessageSquare,
  Monitor,
  Folder,
  RefreshCw,
  Square
} from 'lucide-react'
import { projectPathErrors } from '../../../../shared/ai'
import { useDesk } from '../../store/workspace'
import { useTaskContext } from '../pane-manager/TaskContext'
import { useRuntimeChat } from './useRuntimeChat'
import { ProviderPicker, providerName } from './ProviderPicker'
import './chat.css'

function message(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+': (?:Error: )?/,
    ''
  )
}
export function ChatPane({ api, params }: IDockviewPanelProps<{ tabId: string }>) {
  const tab = useDesk((state) => state.tabs.find((item) => item.id === params.tabId))
  const taskContext = useTaskContext()
  const [panelVisible, setPanelVisible] = useState(api.isVisible)
  const visible = taskContext.visible && panelVisible
  useEffect(() => {
    const listener = api.onDidVisibilityChange((event) => setPanelVisible(event.isVisible))
    return () => listener.dispose()
  }, [api])
  const runtime = useRuntimeChat(tab, visible)
  const connecting = runtime.loading
  const session = runtime.view
  const label = providerName(runtime.provider)
  const [error, setError] = useState('')
  const [draft, setDraft] = useState('')
  const [submitted, setSubmitted] = useState<{ id: string; text: string }>()
  useEffect(() => {
    if (!submitted) return
    const turn = session.turns.find((t) => t.id === submitted.id)
    if (!turn || turn.running) return
    if (turn.errorCode === 'usage_limit_exceeded') {
      setDraft((current) => current || submitted.text)
    }
    setSubmitted(undefined)
  }, [submitted, session.turns])
  const [sending, setSending] = useState(false)
  const [copied, setCopied] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const scroll = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const navigation = useTurnNavigation(runtime, visible, scroll, follow)
  const anchor = useRef<number | undefined>(undefined)
  function older(cursor?: string) {
    const node = scroll.current
    if (node) {
      follow.current = false
      anchor.current = node.scrollHeight - node.scrollTop
    }
    void runtime.more(cursor)
  }
  useEffect(() => {
    const node = scroll.current
    if (node && !runtime.paging && anchor.current !== undefined) {
      node.scrollTop = node.scrollHeight - anchor.current
      anchor.current = undefined
    }
  }, [runtime.paging])
  // 图片和高亮异步加载会改变消息高度，仅在用户仍跟随末尾时补齐滚动。
  useEffect(() => {
    const node = scroll.current
    const messages = node?.querySelector('.chat-messages')
    if (!visible || !node || !messages) return
    const observer = new ResizeObserver(() => {
      if (follow.current) node.scrollTop = node.scrollHeight
    })
    observer.observe(messages)
    return () => observer.disconnect()
  }, [visible])
  useEffect(() => {
    if (follow.current && visible) scroll.current?.scrollTo({ top: scroll.current.scrollHeight })
  }, [session, visible])
  useEffect(() => {
    if (visible && !connecting && api.isActive) input.current?.focus()
  }, [visible, connecting])
  if (!tab) return null
  const working = connecting || sending || session?.status === 'running'
  const connected = runtime.ready && !connecting
  function retry() {
    navigation.latest()
    setError('')
    runtime.retry()
  }
  async function send() {
    const text = draft.trim()
    if (!text || working || !connected) return
    setSending(true)
    setError('')
    setDraft('')
    navigation.latest()
    try {
      const id = await runtime.send(text)
      if (id) setSubmitted({ id, text })
    } catch (error) {
      setError(message(error))
      setDraft((current) => current || text)
    } finally {
      setSending(false)
      input.current?.focus()
    }
  }
  const notice = error || runtime.notice
  const pathProblem = notice && Object.values(projectPathErrors).includes(notice)
  return (
    <div
      className="ai-chat"
      data-chat-tab={tab.id}
      data-chat-status={connecting ? 'connecting' : (session?.status ?? 'error')}
    >
      <div className="chat-reading-area">
        <div
          className="chat-transcript scrollbar-sleek"
          ref={scroll}
          onScroll={navigation.onScroll}
        >
          {!session?.items.length && (
            <div className="chat-welcome">
              <span className="empty-icon">
                <MessageSquare />
              </span>
              <h2>今天想完成什么？</h2>
              <p>{'在 ' + runtime.device?.name + ' 上使用 ' + label + '，从当前项目开始'}</p>
              <span title={tab.cwd}>{tab.cwd}</span>
            </div>
          )}
          <div className="chat-messages">
            {runtime.before && (
              <button className="chat-more" disabled={runtime.paging} onClick={() => older()}>
                加载更早的对话
              </button>
            )}
            {session.turns.map((turn) => (
              <TurnActivity
                key={turn.id}
                turn={turn}
                clockOffset={session.clockOffset}
                expanded={expanded[turn.id]}
                onExpand={(value) => {
                  follow.current = false
                  setExpanded((previous) => ({ ...previous, [turn.id]: value }))
                }}
                paging={runtime.paging}
                older={older}
                newer={(cursor) => void runtime.more(cursor, true)}
                expand={runtime.expand}
              />
            ))}
            {runtime.after && (
              <button
                className="chat-more"
                disabled={runtime.paging}
                onClick={() => void runtime.more(undefined, true)}
              >
                加载后续对话
              </button>
            )}
          </div>
        </div>
        {visible && runtime.latestNo > 1 && (
          <ChatOutline
            key={tab.sessionId}
            chat={runtime}
            current={navigation.current}
            jump={navigation.jump}
            latest={navigation.latest}
          />
        )}
      </div>
      <div className="chat-composer-area">
        {runtime.navigationError && (
          <div className="chat-error" role="alert">
            {runtime.navigationError}
            <button onClick={runtime.clearNavigationError}>关闭</button>
          </div>
        )}
        {notice && (
          <div className="chat-error" role="alert">
            <span>
              {notice}
              {pathProblem && tab.cwd && (
                <>
                  <br />
                  项目路径：<bdi>{tab.cwd}</bdi>
                </>
              )}
            </span>
            {(!pathProblem || !connected) && (
              <button onClick={retry} disabled={connecting}>
                <RefreshCw />
                {pathProblem ? '重新加载' : '重试连接'}
              </button>
            )}
          </div>
        )}
        <div className="chat-composer">
          <textarea
            ref={input}
            aria-label={`给 ${label} 发送消息`}
            placeholder={connecting ? '正在连接…' : `询问 ${label}，分析当前项目…`}
            value={draft}
            rows={3}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                void send()
              }
            }}
          />
          <div className="chat-composer-actions">
            {runtime.provider === 'codex' && (runtime.accountList || runtime.view.account) && (
              <select
                className="chat-account-select"
                aria-label="Codex 执行账户"
                disabled={!!tab.sessionId || working}
                value={runtime.account?.kind === 'managed' ? runtime.account.account_id : 'system'}
                onChange={(e) =>
                  runtime.chooseAccount(
                    e.target.value === 'system'
                      ? { kind: 'system' }
                      : { kind: 'managed', account_id: e.target.value }
                  )
                }
              >
                <option value="system">系统默认账户</option>
                {runtime.accountList?.accounts
                  .filter(
                    (a) =>
                      a.state === 'ready' ||
                      (runtime.account?.kind === 'managed' && runtime.account.account_id === a.id)
                  )
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.display_name}
                      {a.state !== 'ready' ? '（不可用）' : ''}
                    </option>
                  ))}
                {runtime.account?.kind === 'managed' &&
                  !runtime.accountList?.accounts.some(
                    (a) =>
                      runtime.account?.kind === 'managed' && a.id === runtime.account.account_id
                  ) && <option value={runtime.account.account_id}>原账户（不可用）</option>}
              </select>
            )}
            <ProviderPicker chat={runtime} disabled={working} />
            {tab.sessionId && (
              <button
                className="chat-copy"
                title="重新同步最近对话"
                disabled={connecting}
                onClick={retry}
              >
                <RefreshCw />
              </button>
            )}
            {session?.items.length ? (
              <button
                title="复制可见对话"
                className="chat-copy"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(
                      session.turns
                        .flatMap((turn) => [
                          ...(turn.prompt ? [turn.prompt] : []),
                          ...((expanded[turn.id] ?? (turn.running || !!turn.error))
                            ? turn.steps.filter((i) => i.kind !== 'tool')
                            : []),
                          ...turn.answers
                        ])
                        .map((i) => i.text)
                        .join('\n\n')
                    )
                    setCopied(true)
                    setTimeout(() => setCopied(false), 1500)
                  } catch {
                    setError('无法复制对话。')
                  }
                }}
              >
                {copied ? <Check /> : <Copy />}
              </button>
            ) : null}
            {session.turnId && !connecting ? (
              <button
                className="chat-send stop"
                title={`停止 ${label}`}
                onClick={() => {
                  void runtime.stop().catch((error) => setError(message(error)))
                }}
              >
                <Square />
              </button>
            ) : (
              <button
                className="chat-send"
                title={sending ? '正在发送…' : '发送消息'}
                disabled={!connected || working || !draft.trim()}
                onClick={send}
              >
                <ArrowUp />
              </button>
            )}
          </div>
        </div>
        <div className="chat-project" title={tab.cwd}>
          <button
            title="查看设备项目"
            onClick={() => useDesk.getState().select({ machineId: tab.machineId })}
          >
            <Monitor />
            {runtime.device?.name}
          </button>
          <span>
            <Folder />
            {tab.cwd}
          </span>
          {runtime.device && visible && runtime.device.endpointId === runtime.endpointId && (
            <ChatUsage
              machine={runtime.device}
              provider={runtime.provider}
              account={runtime.provider === 'codex' ? runtime.account : undefined}
              accountGeneration={
                runtime.account?.kind === 'managed'
                  ? runtime.accountList?.accounts.find(
                      (a) =>
                        runtime.account?.kind === 'managed' && a.id === runtime.account.account_id
                    )?.auth_generation
                  : undefined
              }
              model={runtime.selectedModel?.id ?? runtime.model}
              running={session.status === 'running'}
            />
          )}
          <small>Enter 发送 · Shift+Enter 换行</small>
        </div>
      </div>
    </div>
  )
}
