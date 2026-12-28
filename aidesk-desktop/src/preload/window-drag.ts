import { ipcRenderer } from 'electron'

// Keep window movement in the isolated preload, outside the renderer's public API.
export function installWindowDrag() {
  const surfaces =
    '.titlebar, .titlebar-left, .aidesk-dockview .dv-void-container, [data-terminal-focus-release-surface="true"]'
  const controls = 'button, input, .menu, .titlebar-no-drag, .handle'
  window.addEventListener('DOMContentLoaded', () => {
    document.documentElement.dataset.manualWindowDrag = 'true'
  })
  window.addEventListener(
    'pointerdown',
    (event) => {
      if (!event.isTrusted || event.button !== 0 || !event.isPrimary) return
      const target = event.target
      if (!(target instanceof Element) || target.closest(controls)) return
      const surface = target.closest(surfaces)
      if (!surface) return
      // 标题栏空白区由窗口接管，在 Dockview 启动整组拖拽前拦截，标签自身仍可分屏。
      if (surface.matches('.dv-void-container')) {
        event.preventDefault()
        event.stopPropagation()
      }
      if (event.detail === 2) {
        ipcRenderer.send('titlebar:zoom')
        return
      }
      const { pointerId, screenX, screenY } = event
      surface.setPointerCapture(pointerId)
      ipcRenderer.send('titlebar:start')
      function move(e: PointerEvent) {
        if (e.pointerId !== pointerId || !(e.buttons & 1)) return
        ipcRenderer.send('titlebar:move', e.screenX - screenX, e.screenY - screenY)
      }
      function end(e: PointerEvent) {
        if (e.pointerId !== pointerId) return
        window.removeEventListener('pointermove', move)
        window.removeEventListener('lostpointercapture', end)
        ipcRenderer.send('titlebar:end')
      }
      window.addEventListener('pointermove', move)
      window.addEventListener('lostpointercapture', end)
    },
    true
  )
}
