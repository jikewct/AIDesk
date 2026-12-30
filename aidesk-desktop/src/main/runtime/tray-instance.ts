import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  unlinkSync,
  unwatchFile,
  watchFile,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// 每次启动使用不同的文件名。只接受同目录的退出请求，不执行文件内的路径或命令。
export function registerTray(dataDir: string, quit: () => void) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const marker = join(dataDir, `desktop-${process.pid}-${randomUUID()}.tray`)
  const request = marker + '.quit'
  writeFileSync(marker, '', { flag: 'wx', mode: 0o600 })
  function check() {
    if (!existsSync(request)) return
    unwatchFile(request)
    quit()
  }
  watchFile(request, { persistent: false, interval: 500 }, check)
  check()
  return () => {
    unwatchFile(request)
    remove(marker)
    remove(request)
  }
}

function remove(path: string) {
  try {
    unlinkSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

export function runningTrays(dataDir: string) {
  if (!existsSync(dataDir)) return []
  const trays = []
  for (const name of readdirSync(dataDir)) {
    const match = /^desktop-([1-9]\d{0,9})-([a-f0-9-]{36})\.tray$/.exec(name)
    if (!match) continue
    const pid = Number(match[1])
    const marker = join(dataDir, name)
    if (alive(pid)) trays.push({ pid, marker })
    else {
      remove(marker)
      remove(marker + '.quit')
    }
  }
  return trays
}

export async function quitTrays(trays: ReturnType<typeof runningTrays>) {
  for (const { marker } of trays) {
    try {
      writeFileSync(marker + '.quit', '', { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  // Windows 和 macOS 都等待进程真正退出，托盘在 will-quit 阶段先回收自管 Host。
  const deadline = Date.now() + 65000
  while (trays.some(({ pid }) => alive(pid))) {
    if (Date.now() >= deadline) throw Error('等待 AIDesk 托盘退出超时，请从托盘菜单退出后重试。')
    await delay(100)
  }
  for (const { marker } of trays) {
    remove(marker)
    remove(marker + '.quit')
  }
}
