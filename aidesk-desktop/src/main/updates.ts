import { app, dialog, type Tray } from 'electron'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { downloadUpdate, verifyDownload, type Release } from './releases'
import { stageMacUpdate, launchMacUpdate } from './mac-update'
import { log } from './logging'
import type { UpdateStatus } from '../shared/api'

export function startUpdater(current: Release, tray: Tray, render: () => void) {
  const directory = join(app.getPath('userData'), 'updates')
  let ready: Awaited<ReturnType<typeof downloadUpdate>>
  let state: UpdateStatus = { version: current.version, label: '检查更新', busy: false, detail: '' }
  let timer: NodeJS.Timeout
  let stopped = false
  function change(label: string, busy: boolean, detail = '') {
    state = { version: current.version, label, busy, detail }
    render()
  }
  function schedule(delay: number) {
    clearTimeout(timer)
    if (!stopped) timer = setTimeout(() => void check(false), delay)
  }
  function failed(manual: boolean) {
    ready = undefined
    log('desktop.update_failed', {}, 'WARN')
    const message = '更新失败，请检查网络、安装权限或发布文件。将在 30 分钟后重试。'
    change('重新检查', false, message)
    if (manual && !stopped) dialog.showErrorBox('AIDesk', message)
    schedule(30 * 60000)
  }
  async function install() {
    if (!ready || stopped || tray.isDestroyed()) return
    change('正在安装…', true)
    try {
      await verifyDownload(ready)
      if (process.platform === 'darwin') {
        const appPath = join(process.resourcesPath, '../..')
        const work = await stageMacUpdate(appPath, current, ready)
        await launchMacUpdate(appPath, work, app.getPath('userData'))
        app.quit()
      } else {
        // 安装器完成解压后通过 --quit 请求退出。准备失败时原程序仍可使用。
        const installer = spawn(ready.path, ['/S', '/UPDATE'], {
          cwd: directory,
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        })
        await once(installer, 'exit')
        if (!stopped) failed(true)
      }
    } catch {
      failed(true)
    }
  }
  async function check(manual: boolean) {
    if (state.busy || stopped || tray.isDestroyed()) return
    if (ready) return install()
    clearTimeout(timer)
    change('正在检查更新…', true)
    try {
      ready = await downloadUpdate(current, directory, undefined, (version, received, total) => {
        const label = '正在下载 ' + version + ' · ' + Math.floor((received * 100) / total) + '%'
        if (label !== state.label)
          change(
            label,
            true,
            (received / 1048576).toFixed(1) + ' / ' + (total / 1048576).toFixed(1) + ' MB'
          )
      })
      if (stopped || tray.isDestroyed()) return
      if (!ready) {
        change('检查更新', false, '已是最新版本')
        schedule(6 * 3600000)
        if (manual) await dialog.showMessageBox({ message: '已是最新版本 ' + current.version })
        return
      }
      const detail = [ready.notes, '更新将重启桌面程序和它管理的 Host，中断远控和终端连接。']
        .filter(Boolean)
        .join('\n\n')
      const marker = ready.path + '.prompted'
      if (manual || !existsSync(marker)) {
        change('已下载 ' + ready.version, true, detail)
        const result = await dialog.showMessageBox({
          type: 'question',
          buttons: ['稍后', '立即更新'],
          cancelId: 0,
          defaultId: 0,
          message: 'AIDesk ' + ready.version + ' 已准备就绪',
          detail
        })
        await writeFile(marker, '').catch(() => {})
        if (result.response === 1) return install()
      }
      change('立即更新 ' + ready.version, false, detail)
    } catch {
      failed(manual)
    }
  }
  schedule(15000 + Math.random() * 15000)
  app.once('before-quit', () => {
    stopped = true
    clearTimeout(timer)
  })
  return {
    status: () => state,
    click: () => void check(true),
    item: () => ({
      label: state.label + (state.busy || ready ? '' : ' · ' + current.version),
      enabled: !state.busy,
      click: () => void check(true)
    })
  }
}
