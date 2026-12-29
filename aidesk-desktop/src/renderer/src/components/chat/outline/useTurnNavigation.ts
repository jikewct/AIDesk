import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { useRuntimeChat } from '../useRuntimeChat'

type Chat = ReturnType<typeof useRuntimeChat>
type Position = { no: number; offset: number }

export function useTurnNavigation(
  chat: Chat,
  visible: boolean,
  scroll: RefObject<HTMLDivElement | null>,
  follow: RefObject<boolean>
) {
  const [current, setCurrent] = useState(0)
  const [pending, setPending] = useState<Position | null>(null)
  const saved = useRef<Position | null>(null)
  const restore = useRef(false)
  const frame = useRef(0)
  const targetTop = useRef<number | null>(null)

  function track() {
    const node = scroll.current
    if (!node || !node.clientHeight || !visible || pending) return
    if (targetTop.current !== null && Math.abs(node.scrollTop - targetTop.current) < 1) return
    targetTop.current = null
    const rows = node.querySelectorAll<HTMLElement>('[data-turn-no]')
    if (!rows.length) return
    const top = node.getBoundingClientRect().top
    const bottom = node.scrollHeight - node.clientHeight - node.scrollTop < 2
    let low = 0,
      high = rows.length - 1
    // 只查找越过阅读线的最后一轮，避免每次滚动都测量所有消息。
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (rows[mid].getBoundingClientRect().top <= top + 32) low = mid
      else high = mid - 1
    }
    const row = rows[bottom ? rows.length - 1 : low]
    const no = Number(row.dataset.turnNo)
    saved.current = { no, offset: row.getBoundingClientRect().top - top }
    setCurrent(no)
  }
  function onScroll() {
    const node = scroll.current
    if (!node || !node.clientHeight || pending) return
    if (targetTop.current !== null && Math.abs(node.scrollTop - targetTop.current) < 1) return
    follow.current = !chat.after && node.scrollHeight - node.scrollTop - node.clientHeight < 32
    cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(track)
  }
  function jump(no: number, offset = 15) {
    if (chat.paging || !visible) return
    follow.current = false
    cancelAnimationFrame(frame.current)
    setPending({ no, offset })
    if (!chat.view.turns.some((t) => t.no === no)) {
      void chat.more(undefined, false, no).then((ok) => {
        if (!ok) setPending(null)
      })
    }
  }
  function latest() {
    setPending(null)
    restore.current = false
    targetTop.current = null
    follow.current = true
    chat.latest()
    const node = scroll.current
    if (node) node.scrollTop = node.scrollHeight
    setCurrent(chat.latestNo)
  }
  useLayoutEffect(() => {
    if (!visible) {
      restore.current = !follow.current && !!saved.current
      targetTop.current = null
      setPending(null)
    }
    return () => cancelAnimationFrame(frame.current)
  }, [visible])
  useLayoutEffect(() => {
    if (!visible || chat.loading || !chat.view.turns.length) return
    if (restore.current && saved.current) {
      restore.current = false
      jump(saved.current.no, saved.current.offset)
      return
    }
    const node = scroll.current
    if (!node) return
    if (pending && !chat.paging) {
      const row = node.querySelector<HTMLElement>(`[data-turn-no="${pending.no}"]`)
      if (row) {
        node.scrollTop +=
          row.getBoundingClientRect().top - node.getBoundingClientRect().top - pending.offset
        targetTop.current = node.scrollTop
        saved.current = pending
        setCurrent(pending.no)
      }
      setPending(null)
    } else if (!pending && !chat.paging) {
      cancelAnimationFrame(frame.current)
      frame.current = requestAnimationFrame(track)
    }
  }, [visible, chat.loading, chat.paging, chat.view.turns, pending])
  return { current: current || chat.latestNo, jump, latest, onScroll }
}
