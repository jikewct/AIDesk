import type { Terminal } from '@xterm/xterm'
import { WebglAddon } from '@xterm/addon-webgl'
import { ImageAddon } from '@xterm/addon-image'
import {
  terminalOptions,
  useTerminalSettings,
  type Preferences
} from '../../store/terminal-settings'

let accelerated: boolean | undefined
function hardwareAvailable() {
  if (accelerated === undefined) {
    const gl = document
      .createElement('canvas')
      .getContext('webgl2', { failIfMajorPerformanceCaveat: true })
    accelerated = !!gl
    gl?.getExtension('WEBGL_lose_context')?.loseContext()
  }
  return accelerated
}

export function configureTerminal(term: Terminal, resize: () => void) {
  let webgl: WebglAddon | undefined
  let image: ImageAddon | undefined
  function configure(p: Preferences, prev?: Preferences) {
    if (p.gpu !== prev?.gpu) {
      webgl?.dispose()
      webgl = undefined
      if (p.gpu === 'on' || (p.gpu === 'auto' && hardwareAvailable())) {
        try {
          const addon = new WebglAddon()
          term.loadAddon(addon)
          webgl = addon
          addon.onContextLoss(() => {
            addon.dispose()
            webgl = undefined
          })
        } catch (error) {
          console.warn('WebGL 不可用，使用 DOM 渲染', error)
        }
      }
    }
    if (p.images !== prev?.images) {
      image?.dispose()
      image = undefined
      if (p.images) {
        image = new ImageAddon({ enableSizeReports: false, storageLimit: 32, pixelLimit: 4194304 })
        term.loadAddon(image)
      }
    }
    if (prev) {
      term.options = terminalOptions(p)
      resize()
    }
  }
  configure(useTerminalSettings.getState().values)
  const stop = useTerminalSettings.subscribe((state, previous) =>
    configure(state.values, previous.values)
  )
  const copy = () => {
    if (useTerminalSettings.getState().values.copyOnSelect && term.hasSelection()) {
      void navigator.clipboard.writeText(term.getSelection()).catch(() => {})
    }
  }
  term.element?.addEventListener('mouseup', copy)
  return () => {
    stop()
    term.element?.removeEventListener('mouseup', copy)
  }
}
