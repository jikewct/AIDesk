import { useEffect, useRef, useState } from 'react'
import {
  Eye,
  FilePen,
  FolderOpen,
  Search,
  ChevronDown,
  Globe,
  SquareTerminal,
  FlaskConical,
  Hammer,
  Package,
  GitBranch,
  GitCompareArrows,
  Wrench,
  type LucideIcon
} from 'lucide-react'
import type { useRuntimeChat } from './useRuntimeChat'
import { activityBlocks, formatDuration, type ChatTurn, type ChatItem } from './runtime-events'
import { MarkdownMessage } from './MarkdownMessage'
import './activity.css'

const states: Record<string, string> = {
  running: '执行中',
  completed: '完成',
  failed: '失败',
  interrupted: '已中断',
  cancelled: '已取消'
}

type Chat = ReturnType<typeof useRuntimeChat>

const activityIcons: Record<string, LucideIcon> = {
  read: Eye,
  list: FolderOpen,
  search: Search,
  test: FlaskConical,
  build: Hammer,
  install: Package,
  git_status: GitBranch,
  git_diff: GitCompareArrows,
  write: FilePen,
  file_change: FilePen,
  web_search: Globe
}

// 命令与工具共用动作图标；命令优先使用提供方识别出的读取、搜索等语义。
function ActivityIcon({ item }: { item: ChatItem }) {
  const Icon =
    activityIcons[item.action] ??
    (item.webSearch ? Globe : item.isCommand ? SquareTerminal : Wrench)
  return <Icon className="activity-icon" aria-hidden="true" />
}

function CommandBlock({ items }: { items: ChatItem[] }) {
  const failures = items.filter((item) => item.state === 'failed').length
  const last = items[items.length - 1]
  const rows = items.map((item) => (
    <div
      className={'command-row ' + item.state}
      key={item.id}
      tabIndex={item.state === 'failed' ? -1 : undefined}
    >
      <ActivityIcon item={item} />
      {items.length === 1 && <span>{item.title}</span>}
      <code title={item.command}>
        {item.command || (item.title === '执行命令' ? '未记录命令' : item.title)}
      </code>
      <small>
        {item.elapsed != null && (
          <span>{item.elapsed < 1000 ? '不足 1 秒' : formatDuration(item.elapsed)}</span>
        )}
        {item.exitCode != null && <span>退出码 {item.exitCode}</span>}
        <span>{states[item.state] ?? '结果未知'}</span>
      </small>
    </div>
  ))
  if (items.length === 1) return <div className="command-block">{rows}</div>
  return (
    <details className="command-block">
      <summary>
        <ActivityIcon item={last} />
        <span className="command-count">执行命令 · {items.length} 条</span>
        <code title={last.command}>
          {last.command || (last.title === '执行命令' ? '未记录命令' : last.title)}
        </code>
        {failures > 0 && <span className="command-failures">{failures} 项失败</span>}
        <ChevronDown className="activity-chevron" />
      </summary>
      <div className="command-list scrollbar-sleek">{rows}</div>
    </details>
  )
}

function ToolActivity({ item, expand }: { item: ChatItem; expand: Chat['expand'] }) {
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
        <ActivityIcon item={item} />
        <span>
          {item.title}
          {item.label && <em title={item.label}>{item.label}</em>}
        </span>
        {item.elapsed != null && (
          <small>{item.elapsed < 1000 ? '不足 1 秒' : formatDuration(item.elapsed)}</small>
        )}
        <small>{states[item.state] ?? '结果未知'}</small>
        <ChevronDown />
      </summary>
      {open && (
        <div className="tool-body">
          <small>
            {item.title} · {states[item.state] ?? '结果未知'} ·{' '}
            {new Date(item.createdAt).toLocaleString()}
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

function TimeLabel({ turn, clockOffset }: { turn: ChatTurn; clockOffset: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!turn.running) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [turn.running])
  const end = turn.running ? now + clockOffset : turn.end
  const duration = turn.start != null && end != null ? formatDuration(end - turn.start) : ''
  if (turn.running)
    return (
      <>
        <i className="chat-pulse" /> {turn.state === 'starting' ? '正在准备' : '正在工作'}
        {duration && ' · ' + duration}
      </>
    )
  if (turn.state === 'completed') return <>{duration ? '工作了 ' + duration : '执行过程'}</>
  return (
    <>
      {states[turn.state] ?? '已停止'}
      {duration && ' · ' + duration}
    </>
  )
}

function Message({
  item,
  expand,
  progress = false
}: {
  item: ChatItem
  expand: Chat['expand']
  progress?: boolean
}) {
  if (item.kind === 'tool') return <ToolActivity item={item} expand={expand} />
  return (
    <>
      <article className={'chat-message chat-' + (progress ? 'progress' : item.kind)}>
        {item.kind === 'assistant' ? (
          <MarkdownMessage text={item.text || '…'} />
        ) : (
          <div className="user-message-text">{item.text}</div>
        )}
      </article>
      {item.detail && (
        <button className="chat-more" onClick={() => void expand(item.id, item.revision)}>
          展开完整内容
        </button>
      )}
    </>
  )
}

export function TurnActivity({
  turn,
  expanded,
  onExpand,
  clockOffset,
  paging,
  older,
  newer,
  expand
}: {
  turn: ChatTurn
  expanded?: boolean
  onExpand: (value: boolean) => void
  clockOffset: number
  paging: boolean
  older: (cursor: string) => void
  newer: (cursor: string) => void
  expand: Chat['expand']
}) {
  const timeline = useRef<HTMLDivElement>(null)
  const open = expanded ?? (turn.running || !!turn.error)
  const hasSteps = !!(turn.steps.length || turn.earlier)
  const show = hasSteps || turn.state !== 'completed'
  const [locating, setLocating] = useState(false)
  const requested = useRef<string | null>(null)
  // 失败项可能在更早的分页中。每个游标只请求一次，用户收起或请求失败即停止。
  useEffect(() => {
    if (!locating || paging) return
    const target = timeline.current?.querySelector<HTMLElement>(
      '.chat-tool.failed summary, .command-row.failed'
    )
    if (open && !target && turn.earlier && turn.earlier !== requested.current) {
      requested.current = turn.earlier
      older(turn.earlier)
      return
    }
    setLocating(false)
    if (!target) return
    const block = target.closest<HTMLDetailsElement>('details.command-block')
    if (block) block.open = true
    requestAnimationFrame(() => {
      target.focus({ preventScroll: true })
      target.scrollIntoView({ block: 'center' })
    })
  }, [locating, paging, open, turn.earlier, older])
  function failures() {
    requested.current = null
    onExpand(true)
    setLocating(true)
  }
  return (
    <section className="chat-turn" data-turn-no={turn.no}>
      {turn.prompt ? (
        <Message item={turn.prompt} expand={expand} />
      ) : (
        turn.preview && (
          <article className="chat-message chat-user">
            <div className="user-message-text">{turn.preview}</div>
          </article>
        )
      )}
      {show && (
        <div className="activity-header">
          <button
            className="activity-toggle"
            aria-expanded={hasSteps ? open : undefined}
            disabled={!hasSteps}
            onClick={() => onExpand(!open)}
          >
            <Wrench className="activity-icon" aria-hidden="true" />
            <TimeLabel turn={turn} clockOffset={clockOffset} />
            {hasSteps && <ChevronDown className="activity-chevron" />}
          </button>
          {turn.failed > 0 && (
            <button
              className="activity-failed"
              disabled={locating}
              onClick={failures}
              title="定位失败步骤"
            >
              · {turn.failed} 项失败
            </button>
          )}
        </div>
      )}
      {open && hasSteps && (
        <div className="activity-timeline" ref={timeline}>
          {turn.earlier && (
            <button className="chat-more" disabled={paging} onClick={() => older(turn.earlier!)}>
              加载本轮更早的消息
            </button>
          )}
          {activityBlocks(turn.steps).map((block) =>
            Array.isArray(block) ? (
              <CommandBlock key={block[0].id} items={block} />
            ) : (
              <Message key={block.id} item={block} expand={expand} progress />
            )
          )}
        </div>
      )}
      {turn.answers.map((item) => (
        <Message key={item.id} item={item} expand={expand} />
      ))}
      {turn.later && (
        <button className="chat-more" disabled={paging} onClick={() => newer(turn.later!)}>
          加载本轮后续消息
        </button>
      )}
      {turn.error && (
        <p className="activity-error" role="alert">
          {turn.error}
        </p>
      )}
    </section>
  )
}
