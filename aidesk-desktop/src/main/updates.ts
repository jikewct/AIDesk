import { app, dialog, type Tray } from 'electron'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { downloadUpdate, verifyDownload, type Release } from './releases'
import { stageMacUpdate, launchMacUpdate } from './mac-update'
import { log } from './logging'

export function startUpdater(
  current: Release,
  tray: Tray,
  render: () => void,
  notify: (message: string) => void
) {
  const mac = process.platform === 'darwin'
  const directory = join(app.getPath('userData'), 'updates')
  let ready: Awaited<ReturnType<typeof downloadUpdate>>
  let busy = false
  async function check(manual: boolean) {
    if (busy || tray.isDestroyed()) return
    busy = true
    render()
    try {
      ready ??= await downloadUpdate(current, directory)
      if (tray.isDestroyed()) return
      if (!ready) {
        if (manual) await dialog.showMessageBox({ message: '已是最新版本 ' + current.version })
        return
      }
      if (!manual) {
        notify(
          'AIDesk ' +
            ready.version +
            ' 已下载，请在' +
            (mac ? '菜单栏' : '托盘') +
            '中确认重启安装。'
        )
        return
      }
      const result = await dialog.showMessageBox({
        type: 'question',
        buttons: ['稍后', '重启安装'],
        cancelId: 0,
        message: '安装 AIDesk ' + ready.version + '？',
        detail: '将关闭桌面程序和它启动的 Host，中断远控和终端连接。保留用户数据。'
      })
      if (result.response !== 1 || tray.isDestroyed()) return
      await verifyDownload(ready)
      if (mac) {
        const appPath = join(process.resourcesPath, '../..')
        const work = await stageMacUpdate(appPath, current, ready)
        await launchMacUpdate(appPath, work, app.getPath('userData'))
      } else {
        const installer = spawn(ready.path, ['/S', '/UPDATE'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        })
        await once(installer, 'spawn')
        installer.unref()
      }
      app.quit()
    } catch {
      ready = undefined
      log('desktop.update_failed', {}, 'WARN')
      if (manual && !tray.isDestroyed())
        dialog.showErrorBox(
          'AIDesk',
          '更新失败。请检查网络、发布签名和安装包完整性。' +
            (mac ? '请将应用复制到可写的应用程序目录后重试。' : '')
        )
    } finally {
      busy = false
      render()
    }
  }
  const initial = setTimeout(() => void check(false), 15000)
  const interval = setInterval(() => {
    if (!ready) void check(false)
  }, 6 * 3600000)
  app.once('before-quit', () => {
    clearTimeout(initial)
    clearInterval(interval)
  })
  return () => ({
    label: busy
      ? '正在检查更新…'
      : ready
        ? '重启安装 ' + ready.version
        : '检查更新 · ' + current.version,
    enabled: !busy,
    click: () => void check(true)
  })
}
