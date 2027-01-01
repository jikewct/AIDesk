import { log, machine, operation } from '../logging'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { levels, type LogLevel } from '../config'
import type { Register } from './handlers'
import { ipcMain, shell, type BrowserWindow, type IpcMainEvent } from 'electron'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { startViewer } from '@aidesk/runtime-sdk'
import type { ProjectOwner, ViewerUpdate } from '../../shared/api'

const run = promisify(execFile)
async function focusViewer(pid: number) {
  const options = { timeout: 3000, windowsHide: true }
  if (process.platform === 'darwin') {
    const script = `ObjC.import('AppKit'); $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}).activateWithOptions(3)`
    const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], options)
    if (stdout.trim() !== 'true') throw Error()
  } else if (process.platform === 'win32') {
    await run(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `if (-not (New-Object -ComObject WScript.Shell).AppActivate(${pid})) { exit 1 }`
      ],
      options
    )
  } else {
    const { stdout } = await run('wmctrl', ['-lp'], options)
    const id = stdout
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .find((cols) => Number(cols[2]) === pid)?.[0]
    if (!id) throw Error()
    await run('wmctrl', ['-ia', id], options)
  }
}

export function bindViewers(
  win: BrowserWindow,
  executable: string,
  dataDir: string,
  register: Register,
  lookup: (owner: ProjectOwner) => { name: string; code: string } | undefined
) {
  // 只允许打开当前数据目录下的固定目录，不接受渲染进程提供的任意路径。
  const directory = join(dataDir, 'logs', 'viewer')
  const settingsPath = join(dataDir, 'desktop-viewer.json')
  function initialLevel(): LogLevel {
    try {
      const saved = JSON.parse(readFileSync(settingsPath, 'utf8')).remoteDesktop?.logLevel
      if (levels.includes(saved)) return saved
    } catch {
      // 首次启动或配置不可读时仍允许连接。
    }
    return levels.find((v) => v === process.env.RC_VIEWER_LOG?.toLowerCase()) ?? 'debug'
  }
  let logLevel = initialLevel()
  register('viewer:log-settings', async (level?: LogLevel) => {
    if (level !== undefined) {
      if (!levels.includes(level)) throw Error('无效的远程桌面日志级别。')
      const temp = settingsPath + '.tmp'
      mkdirSync(dataDir, { recursive: true })
      writeFileSync(temp, JSON.stringify({ remoteDesktop: { logLevel: level } }), { mode: 0o600 })
      renameSync(temp, settingsPath)
      logLevel = level
    }
    return { level: logLevel, directory }
  })
  register('viewer:open-log-directory', async () => {
    mkdirSync(directory, { recursive: true })
    if (await shell.openPath(directory)) throw Error('无法打开日志目录。')
  })
  const active = new Map<
    string,
    {
      viewer: ReturnType<typeof startViewer>
      temporary: boolean
      update: ViewerUpdate
      details: ReturnType<typeof operation>
    }
  >()
  function publish(update: ViewerUpdate) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed())
      win.webContents.send('viewer:status', update)
  }
  function sync(event: IpcMainEvent) {
    if (event.senderFrame === win.webContents.mainFrame)
      for (const entry of active.values()) publish(entry.update)
  }
  ipcMain.on('viewer:sync', sync)
  ipcMain.handle('viewer:open', async (event, owner: ProjectOwner) => {
    if (event.senderFrame !== win.webContents.mainFrame || !owner?.endpointId)
      throw Error('无效的窗口请求。')
    const details = operation(machine(owner.machineId, owner.endpointId))
    const device = lookup(owner)
    if (!device) log('viewer.failed', { ...details(), error_code: 'unavailable' }, 'WARN')
    if (!device) throw Error('设备已离线或账号已切换，请刷新设备列表。')
    return open(owner.endpointId, device.name, false, device.code)
  })
  async function open(id: string, name: string, temporary: boolean, deviceCode?: string) {
    if (win.isDestroyed()) throw Error('窗口已关闭。')
    const details = operation(machine(id, id))
    const existing = active.get(id)
    if (existing) {
      if (existing.temporary !== temporary) throw Error('请先关闭已有远程桌面。')
      publish(existing.update)
      if (existing.viewer.pid) {
        try {
          await focusViewer(existing.viewer.pid)
        } catch {
          throw Error('远程桌面已打开，请切换到查看器窗口。')
        }
      }
      return
    }
    log('viewer.started', details())
    const viewer = startViewer(
      executable,
      dataDir,
      id,
      name,
      (state, error) => {
        const entry = active.get(id)
        if (entry?.viewer !== viewer) return
        if (state !== entry.update.state)
          log('viewer.' + state, details(), state === 'failed' ? 'WARN' : 'INFO')
        entry.update = { id, state, error }
        if (state === 'closed' || state === 'failed') active.delete(id)
        publish(entry.update)
      },
      temporary ? undefined : '1920x1080',
      { logLevel, deviceCode }
    )
    const update: ViewerUpdate = { id, state: 'connecting' }
    active.set(id, { viewer, update, details, temporary })
    publish(update)
  }
  function revoke(id: string) {
    const entry = active.get(id)
    if (!entry) return
    active.delete(id)
    log('viewer.closed', entry.details())
    entry.viewer.close()
    publish({ id, state: 'closed' })
  }
  win.once('closed', () => {
    ipcMain.removeHandler('viewer:open')
    ipcMain.removeListener('viewer:sync', sync)
    for (const id of active.keys()) revoke(id)
  })
  return {
    revoke,
    assist: (id: string) => open(id, '临时协助', true),
    restrict(ids: Set<string>, changed: boolean) {
      for (const [id, entry] of active)
        if (!entry.temporary && (changed || !ids.has(id))) revoke(id)
    }
  }
}
