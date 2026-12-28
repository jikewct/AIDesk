import { Fragment, useEffect, useRef, useState } from 'react'
import type { IDockviewPanelProps } from 'dockview-react'
import { MarkdownMessage } from './MarkdownMessage'
import {
  ArrowUp,
  Check,
  ChevronDown,
  Copy,
  MessageSquare,
  Monitor,
  Folder,
  Globe,
  RefreshCw,
  Square,
  Terminal
} from 'lucide-react'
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
  const [sending, setSending] = useState(false)
  const [copied, setCopied] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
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
    follow.current = true
    setError('')
    runtime.retry()
  }
  async function send() {
    const text = draft.trim()
    if (!text || working || !connected) return
    setSending(true)
    setError('')
    setDraft('')
    follow.current = true
    try {
      await runtime.send(text)
    } catch (error) {
      setError(message(error))
      setDraft((current) => current || text)
    } finally {
      setSending(false)
      input.current?.focus()
    }
  }
  const notice = error || runtime.notice || session?.error
  return (
    <div
      className="ai-chat"
      data-chat-tab={tab.id}
      data-chat-status={connecting ? 'connecting' : (session?.status ?? 'error')}
    >
      <div
        className="chat-transcript scrollbar-sleek"
        ref={scroll}
        onScroll={() => {
          const node = scroll.current
          if (node) follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 90
        }}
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
          {session?.items.map((item) => (
            <Fragment key={item.id}>
              {item.earlier && (
                <button
                  className="chat-more"
                  disabled={runtime.paging}
                  onClick={() => older(item.earlier!)}
                >
                  加载本轮更早的消息
                </button>
              )}
              {item.kind === 'tool' ? (
                <ToolActivity item={item} expand={runtime.expand} />
              ) : (
                <article className={'chat-message chat-' + item.kind} key={item.id}>
                  {item.kind === 'assistant' ? (
                    <MarkdownMessage text={item.text || (working ? '…' : '')} />
                  ) : (
                    <div className="user-message-text">{item.text}</div>
                  )}
                </article>
              )}
              {item.kind !== 'tool' && item.detail && (
                <button
                  className="chat-more"
                  onClick={() => void runtime.expand(item.id, item.revision)}
                >
                  展开完整内容
                </button>
              )}
            </Fragment>
          ))}
          {session?.status === 'running' && (
            <div className="chat-working">
              <i className="chat-pulse" />
              {label} 正在执行…
            </div>
          )}
          {session?.status === 'interrupted' && (
            <p className="chat-stopped">已停止。可以继续发送消息。</p>
          )}
        </div>
      </div>
      <div className="chat-composer-area">
        {notice && (
          <div className="chat-error" role="alert">
            <span>{notice}</span>
            <button onClick={retry} disabled={connecting}>
              <RefreshCw />
              重试连接
            </button>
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
                      session.items
                        .filter((i) => i.kind !== 'tool')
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
          <small>Enter 发送 · Shift+Enter 换行</small>
        </div>
      </div>
    </div>
  )
}

type Chat = ReturnType<typeof useRuntimeChat>

function ToolActivity({
  item,
  expand
}: {
  item: Chat['view']['items'][number]
  expand: Chat['expand']
}) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  // 工具从执行中转为完成时修订号可能改变，展开状态下读取最新详情。
  const read = useRef(expand)
  read.current = expand
  useEffect(() => {
    if (!open || !item.detail) return
    let live = true
    setLoading(true)
    void read.current(item.id, item.revision).finally(() => {
      if (live) setLoading(false)
    })
    return () => {
      live = false
    }
  }, [open, item.id, item.revision, item.detail])
  const running = item.state === 'running'
  return (
    <details
      className={'chat-tool ' + item.state}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        {item.webSearch ? <Globe /> : <Terminal />}
        <span>{item.title}</span>
        <small>
          {running
            ? '执行中'
            : item.state === 'failed'
              ? '失败'
              : item.state === 'interrupted'
                ? '已停止'
                : '完成'}
        </small>
        <ChevronDown />
      </summary>
      {open && (
        <div className="tool-body">
          <small>
            {item.webSearch ? '网页搜索' : '工具调用'} · {new Date(item.createdAt).toLocaleString()}
          </small>
          {item.text ? (
            <pre>{item.text}</pre>
          ) : (
            <p>
              {item.detail
                ? loading
                  ? '正在读取详情…'
                  : '未能读取详情，请收起后重试。'
                : running
                  ? '正在执行，等待详情…'
                  : item.webSearch
                    ? '本次搜索未记录搜索词。'
                    : '本次调用未记录详情。'}
            </p>
          )}
        </div>
      )}
    </details>
  )
}
