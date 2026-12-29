import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import type { AIOutline, AIOutlineQuery } from '@aidesk/runtime-sdk'
import type { useRuntimeChat } from '../useRuntimeChat'
import { projectError } from '../../../store/projects'
import './outline.css'

type Props = {
  chat: ReturnType<typeof useRuntimeChat>
  current: number
  jump: (no: number) => void
  latest: () => void
}

export function ChatOutline({ chat, current, jump, latest }: Props) {
  const [searchHint, setSearchHint] = useState(false)
  const [open, setOpen] = useState(false)
  const [hover, setHover] = useState<number>()
  const [page, setPage] = useState<AIOutline>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [capacity, setCapacity] = useState(15)
  const root = useRef<HTMLElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const closeTimer = useRef<number>(0)
  const sequence = useRef(0)
  const total = chat.latestNo
  const active = Math.max(1, Math.min(current, total))
  const count = Math.min(capacity, total)
  const start = Math.max(1, Math.min(total - count + 1, active - Math.floor(count / 2)))
  const rows = chat.view.turns
  const live = new Map(rows.map((t) => [t.no, t]))
  const entries = new Map(page?.turns.map((t) => [t.turn_no, t]))
  const selected = hover ?? active
  const complete = rows.length === total && rows.every((t) => t.prompt?.text || t.preview)
  const local = complete || (!entries.has(selected) && live.has(selected))
  const displayed = local
    ? rows.map((t) => ({
        turn_no: t.no,
        turn_id: t.id,
        state: t.state,
        failed: t.failed,
        question: (t.prompt?.text || t.preview || '').slice(0, 100),
        answer_preview: t.answers[0]?.text.slice(0, 200) ?? ''
      }))
    : page?.turns
  const [railTarget, setRailTarget] = useState<number>()

  function close() {
    window.clearTimeout(closeTimer.current)
    setSearchHint(false)
    setOpen(false)
    setHover(undefined)
  }
  async function load(query: AIOutlineQuery, focus?: number) {
    const request = ++sequence.current
    setBusy(true)
    setError('')
    try {
      const value = await chat.outline(query)
      if (request !== sequence.current) return
      setPage(value)
      if (focus !== undefined) setHover(focus)
    } catch (e) {
      if (request === sequence.current) setError(projectError(e))
    } finally {
      if (request === sequence.current) setBusy(false)
    }
  }
  useEffect(() => {
    const node = root.current?.parentElement
    if (!node) return
    const observer = new ResizeObserver(([entry]) => {
      setCapacity(Math.max(3, Math.min(29, Math.floor((entry.contentRect.height - 112) / 12))))
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (!open && !searchHint) return
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) close()
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('keydown', escape)
    }
  }, [open, searchHint])
  useEffect(
    () => () => {
      sequence.current++
      window.clearTimeout(closeTimer.current)
    },
    []
  )
  // 刻度只需当前附近的一页摘要，打开目录后才渲染列表。
  const centerPage = Math.floor((active - 1) / 50)
  const latestState = rows.at(-1)?.state
  useEffect(() => {
    if (total && !open && !complete) void load({ around_turn: active })
  }, [total, centerPage, latestState, complete])
  useLayoutEffect(() => {
    if (!open || !list.current) return
    const node = list.current
    const row = node.querySelector<HTMLElement>(`[data-outline-no="${selected}"]`)
    if (row) node.scrollTop = row.offsetTop - (node.clientHeight - row.offsetHeight) / 2
  }, [open, page, railTarget, local])
  function show(no: number) {
    window.clearTimeout(closeTimer.current)
    setSearchHint(false)
    setOpen(true)
    setRailTarget(no)
    setHover(no)
  }
  // 只在指针停留的轮次缺页时加载，避免快速滑过刻度时旧请求覆盖新预览。
  useEffect(() => {
    if (!open || complete || busy || error || entries.has(selected)) return
    const timer = window.setTimeout(() => void load({ around_turn: selected }), 80)
    return () => window.clearTimeout(timer)
  }, [open, selected, complete, busy, page, error])
  function choose(no: number) {
    if (chat.paging) return
    close()
    jump(no)
  }
  const first = page?.turns[0]?.turn_no ?? 1
  const last = page?.turns.at(-1)?.turn_no ?? total
  return (
    <nav
      ref={root}
      aria-label="会话轮次"
      className={'chat-outline' + (open || searchHint ? ' outline-expanded' : '')}
      onMouseEnter={() => window.clearTimeout(closeTimer.current)}
      onMouseLeave={() => {
        closeTimer.current = window.setTimeout(close, 240)
      }}
    >
      <div className="outline-rail">
        <button
          className="outline-trigger"
          aria-label="搜索会话"
          title="会话搜索暂未实现"
          onClick={() => {
            close()
            setSearchHint(true)
          }}
        >
          <Search />
        </button>
        {searchHint && (
          <span className="outline-hint" role="status">
            会话搜索暂未实现
          </span>
        )}
        <button
          className="outline-count"
          aria-label="更早的轮次"
          title={`前面还有 ${selected - 1} 轮`}
          disabled={selected <= 1}
          onClick={() => show(selected - 1)}
        >
          {selected - 1}
        </button>
        {Array.from({ length: count }, (_, i) => {
          const no = start + i
          const state = live.get(no)?.state ?? entries.get(no)?.state
          return (
            <button
              key={no}
              className={'outline-mark ' + (state ?? '')}
              aria-label={`跳到第 ${no} 轮`}
              aria-current={no === active ? 'location' : undefined}
              data-selected={no === selected}
              onMouseEnter={() => show(no)}
              onFocus={(e) => {
                if (e.currentTarget.matches(':focus-visible')) show(no)
              }}
              onClick={() => choose(no)}
              style={{ '--distance': Math.min(10, Math.abs(selected - no)) } as React.CSSProperties}
            >
              <i />
            </button>
          )
        })}
        <button
          className="outline-count"
          aria-label="更晚的轮次"
          title={`后面还有 ${total - selected} 轮`}
          disabled={selected >= total}
          onClick={() => show(selected + 1)}
        >
          {total - selected}
        </button>
        {(active < total || chat.after) && (
          <button
            aria-label="回到最新"
            title="回到最新"
            className="outline-latest"
            onClick={() => {
              close()
              latest()
            }}
          >
            <ArrowDown />
          </button>
        )}
      </div>
      {open && (
        <div className="outline-popup" role="dialog" aria-label="会话目录">
          <header>
            <strong>会话目录</strong>
            <span>共 {total} 轮</span>
            <button aria-label="关闭目录" onClick={close}>
              <X />
            </button>
          </header>
          {error && !local ? (
            <div className="outline-error">
              {error}
              <button onClick={() => void load({ around_turn: selected }, selected)}>重试</button>
            </div>
          ) : (
            <div ref={list} className="outline-list scrollbar-sleek" aria-busy={busy}>
              {!local && page?.page.before_cursor && (
                <button
                  className="outline-page"
                  disabled={busy}
                  onClick={() => void load({ before: page.page.before_cursor! }, first - 1)}
                >
                  <ChevronUp />
                  更早的轮次
                </button>
              )}
              {!displayed && busy && <p>正在加载目录…</p>}
              {displayed?.map((entry) => {
                const no = entry.turn_no
                const turn = live.get(no)
                const preview =
                  entry.answer_preview || (turn?.running ? turn.answers[0]?.text.slice(0, 200) : '')
                const failed = turn?.failed ?? entry.failed
                return (
                  <button
                    key={entry.turn_id}
                    data-outline-no={no}
                    aria-current={no === active ? 'location' : undefined}
                    className={'outline-entry' + (no === selected ? ' preview' : '')}
                    onMouseEnter={() => setHover(no)}
                    onFocus={() => setHover(no)}
                    onClick={() => choose(no)}
                    disabled={chat.paging}
                  >
                    <span className="outline-number">{no}</span>
                    <span className="outline-text">
                      <strong>
                        {turn?.prompt?.text ||
                          turn?.preview ||
                          entry.question ||
                          '第 ' + no + ' 轮'}
                      </strong>
                      {no === selected && preview && <span>{preview}</span>}
                    </span>
                    {turn?.running ? (
                      <i className="chat-pulse" aria-label="执行中" />
                    ) : failed > 0 ? (
                      <small>{failed} 项失败</small>
                    ) : entry.state === 'failed' ? (
                      <small>失败</small>
                    ) : null}
                  </button>
                )
              })}
              {!local && page?.page.after_cursor && (
                <button
                  className="outline-page"
                  disabled={busy}
                  onClick={() => void load({ after: page.page.after_cursor! }, last + 1)}
                >
                  更晚的轮次
                  <ChevronDown />
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </nav>
  )
}
