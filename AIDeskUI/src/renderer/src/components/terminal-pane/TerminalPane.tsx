import { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { useTerminalSettings, terminalOptions } from '../../store/terminal-settings'
import { configureTerminal } from './configure-terminal'
import { LOCAL_MACHINE } from '../../../../shared/api'
import { useDesk, type Tab } from '../../store/workspace'
import '@xterm/xterm/css/xterm.css'
import './terminal-xterm-overrides.css'

export function TerminalPane({ tab, visible }: { tab: Tab; visible: boolean }) {
  const host = useRef<HTMLDivElement>(null)
  const focus = useRef<() => void>(() => {})
  const { id, machineId, cwd } = tab
  useEffect(() => {
    const node = host.current!
    node.dataset.terminalState = 'opening'
    const prefs = useTerminalSettings.getState().values
    const term = new Terminal(terminalOptions(prefs))
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.options.disableStdin = true
    term.open(node)
    term.writeln('\x1b[90m正在启动终端…\x1b[0m')
    const resize = () => {
      if (node.clientWidth && node.clientHeight) fit.fit()
    }
    resize()
    const stopSettings = configureTerminal(term, resize)
    const api = window.desk
    let alive = true
    function finish(message: string) {
      if (!alive) return
      node.dataset.terminalState = 'ended'
      term.options.disableStdin = true
      term.writeln('\r\n' + message)
      useDesk.getState().ended(id)
    }
    const unsubscribe = api.subscribe((event) => {
      if (event.id !== id) return
      if ('data' in event) term.write(event.data)
      else finish('终端已退出（' + event.exit + '）')
    })
    api
      .open({
        sessionId: id,
        machineId,
        size: { cols: term.cols, rows: term.rows },
        cwd,
        shell: machineId === LOCAL_MACHINE.id ? prefs.shell : undefined
      })
      .then(() => {
        if (alive && node.dataset.terminalState !== 'ended') {
          node.dataset.terminalState = 'ready'
          term.options.disableStdin = false
        }
      })
      .catch((err) => finish('无法启动终端 · ' + err.message))
    term.onData((data) => api.write(id, data))
    term.onResize((size) => api.resize(id, size))
    const observer = new ResizeObserver(resize)
    observer.observe(node)
    focus.current = () => {
      resize()
      term.focus()
    }
    return () => {
      alive = false
      observer.disconnect()
      stopSettings()
      unsubscribe()
      api.close(id)
      term.dispose()
    }
  }, [id, machineId, cwd])
  useEffect(() => {
    if (visible) focus.current()
  }, [visible])
  return <div className="pane-manager-root" hidden={!visible} ref={host} />
}
