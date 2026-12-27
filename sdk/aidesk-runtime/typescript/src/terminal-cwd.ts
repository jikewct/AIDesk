import { randomUUID } from 'node:crypto'
import type { TerminalSession } from './remote.js'
import { changeDirectoryCommand, type RemotePlatform } from './directories.js'

// The CLI emits a title/Connecting message after enabling raw input. Commands then queue
// until its remote session connects. An OSC acknowledgement proves cd actually executed.
export function withWorkingDirectory(
  pty: TerminalSession,
  platform: RemotePlatform,
  path: string
): TerminalSession {
  const marker = 'aidesk-' + randomUUID()
  const success = `\x1b]777;${marker};OK\x07`
  const failure = `\x1b]777;${marker};FAIL\x07`
  const listeners = new Set<(data: string) => void>()
  let killed = false
  let sent = false,
    settled = false,
    pending = ''
  let resolve!: () => void, reject!: (error: Error) => void
  const ready = new Promise<void>((yes, no) => {
    resolve = yes
    reject = no
  })
  void ready.catch(() => {})
  const emit = (data: string) => {
    for (const listener of listeners) listener(data)
  }
  const stop = () => {
    if (!killed) {
      killed = true
      pty.kill()
    }
  }
  const finish = (error?: Error) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    if (error) {
      reject(error)
      stop()
    } else resolve()
  }
  const timer = setTimeout(
    () => finish(Error('远程终端切换目录超时，请检查连接和默认 Shell。')),
    30000
  )
  const data = pty.onData((chunk) => {
    if (settled) {
      emit(chunk)
      return
    }
    pending = (pending + chunk).slice(-65536)
    if (!sent) {
      emit(chunk)
      if (pending.includes('\x1b]0;') || /Connecting to|正在连接/.test(pending)) {
        sent = true
        pending = ''
        pty.write(changeDirectoryCommand(platform, path, marker))
      }
      return
    }
    const at = pending.indexOf(success)
    if (at >= 0) {
      const rest = pending.slice(at + success.length)
      pending = ''
      finish()
      emit(`\r\n工作目录 · ${path}\r\n` + rest)
    } else if (pending.includes(failure)) {
      finish(Error('远程终端无法切换到项目目录，请检查目录和访问权限。'))
    }
  })
  const exit = pty.onExit(() => {
    killed = true
    finish(Error('远程终端在切换目录前已退出。'))
    data.dispose()
    exit.dispose()
  })
  return {
    ready,
    write: (text) => pty.write(text),
    resize: (cols, rows) => pty.resize(cols, rows),
    kill: () => {
      finish(Error('终端已关闭。'))
      stop()
    },
    onData: (listener) => {
      listeners.add(listener)
      return {
        dispose: () => {
          listeners.delete(listener)
        }
      }
    },
    onExit: (listener) => pty.onExit(listener)
  }
}
