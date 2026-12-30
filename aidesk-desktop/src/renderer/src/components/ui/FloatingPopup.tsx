import { useLayoutEffect, useEffect, useRef, useState, type ReactNode } from 'react'
import { useDesk } from '../../store/workspace'
import { createPortal } from 'react-dom'
import './floating-popup.css'

export function FloatingPopup({
  anchor,
  point,
  placement = 'bottom-end',
  width = 200,
  label,
  role = 'menu',
  className = '',
  onClose,
  children
}: {
  anchor: HTMLElement | null
  point?: { x: number; y: number }
  placement?: 'bottom-end' | 'top-start' | 'bottom-start'
  width?: number
  label: string
  role?: 'menu' | 'dialog'
  className?: string
  onClose: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose
  // 菜单挂在 body，切换工作区时需单独关闭。
  useLayoutEffect(
    () =>
      useDesk.subscribe((next, previous) => {
        if (next.view !== previous.view) close.current()
      }),
    []
  )
  const [position, setPosition] = useState({ left: 0, top: 0, ready: false })
  function locate() {
    const popup = ref.current
    if (!popup) return
    const rect = anchor?.getBoundingClientRect(),
      box = popup.getBoundingClientRect()
    let left =
      point?.x ?? (placement !== 'bottom-end' ? (rect?.left ?? 8) : (rect?.right ?? 8) - box.width)
    let top =
      point?.y ??
      (placement === 'top-start' ? (rect?.top ?? 8) - box.height - 6 : (rect?.bottom ?? 8) + 6)
    if (!point && rect) {
      if (placement === 'top-start' && top < 8) top = rect.bottom + 6
      if (
        placement !== 'top-start' &&
        top + box.height > window.innerHeight - 8 &&
        rect.top >= box.height + 8
      )
        top = rect.top - box.height - 6
    }
    left = Math.max(8, Math.min(left, window.innerWidth - box.width - 8))
    top = Math.max(8, Math.min(top, window.innerHeight - box.height - 8))
    setPosition((previous) =>
      previous.left === left && previous.top === top && previous.ready
        ? previous
        : { left, top, ready: true }
    )
  }
  useLayoutEffect(locate, [anchor, point?.x, point?.y, placement, children])
  useEffect(() => {
    ref.current
      ?.querySelector<HTMLElement>('input, [role=menuitem]:not(:disabled), button:not(:disabled)')
      ?.focus()
    const outside = (event: PointerEvent) => {
      if ((event.target as Element).closest('dialog[open]')) return
      if (!ref.current?.contains(event.target as Node) && !anchor?.contains(event.target as Node))
        close.current()
    }
    const scroll = (event: Event) => {
      if (!ref.current?.contains(event.target as Node)) close.current()
    }
    // 异步加载额度等内容会改变弹窗高度，重新对齐锚点，避免超出窗口。
    const observer = new ResizeObserver(locate)
    if (ref.current) observer.observe(ref.current)
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('resize', locate)
    window.addEventListener('scroll', scroll, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('resize', locate)
      window.removeEventListener('scroll', scroll, true)
    }
  }, [anchor, point?.x, point?.y, placement])
  return createPortal(
    <div
      ref={ref}
      role={role}
      aria-label={label}
      className={'floating-popup ' + className}
      style={{
        width: Math.min(width, window.innerWidth - 16),
        left: position.left,
        top: position.top,
        visibility: position.ready ? 'visible' : 'hidden'
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          close.current()
          anchor?.focus({ preventScroll: true })
        }
        if (role !== 'menu' || event.nativeEvent.isComposing) return
        if (event.target instanceof HTMLInputElement && ['Home', 'End'].includes(event.key)) return
        const items = [
          ...(ref.current?.querySelectorAll<HTMLButtonElement>('[role=menuitem]:not(:disabled)') ??
            [])
        ]
        const current = items.indexOf(document.activeElement as HTMLButtonElement)
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          items[
            (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
          ]?.focus()
        } else if (event.key === 'Home' || event.key === 'End') {
          event.preventDefault()
          items[event.key === 'Home' ? 0 : items.length - 1]?.focus()
        } else if (event.key === 'Tab') close.current()
      }}
    >
      {children}
    </div>,
    document.body
  )
}
