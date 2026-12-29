import { log, machine, operation } from '../logging'
import { dialog, ipcMain, type BrowserWindow, type IpcMainEvent } from 'electron'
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
  lookup: (owner: ProjectOwner) => string | undefined
) {
  const choosing = new Set<string>()
  const active = new Map<
    string,
    {
      viewer: ReturnType<typeof startViewer>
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
    const name = lookup(owner)
    if (!name) log('viewer.failed', { ...details(), error_code: 'unavailable' }, 'WARN')
    if (!name) throw Error('设备已离线或账号已切换，请刷新设备列表。')
    const id = owner.endpointId
    const existing = active.get(id)
    if (existing) {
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
    if (choosing.has(id)) return
    choosing.add(id)
    let desktopResolution: '1920x1080' | '1600x900' | '1280x720' | undefined
    try {
      const { response } = await dialog.showMessageBox(win, {
        type: 'question',
        title: '远程桌面分辨率',
        message: '选择连接期间的远端桌面分辨率',
        detail:
          '适用于 Windows 被控端，会同时改变其本机屏幕。断开连接后恢复原分辨率；不支持所选尺寸时保留原设置。',
        buttons: ['1920 × 1080', '1600 × 900', '1280 × 720', '保持原分辨率', '取消'],
        defaultId: 0,
        cancelId: 4,
        noLink: true
      })
      if (response === 4 || win.isDestroyed()) return
      desktopResolution = (['1920x1080', '1600x900', '1280x720'] as const)[response]
      if (!lookup(owner)) throw Error('设备已离线或账号已切换，请刷新设备列表。')
    } finally {
      choosing.delete(id)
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
      desktopResolution
    )
    const update: ViewerUpdate = { id, state: 'connecting' }
    active.set(id, { viewer, update, details })
    publish(update)
  })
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
    restrict(ids: Set<string>, changed: boolean) {
      for (const id of active.keys()) if (changed || !ids.has(id)) revoke(id)
    }
  }
}
