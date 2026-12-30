import { app, clipboard, dialog, Menu, nativeImage, Notification, shell, Tray } from 'electron'
import { join } from 'node:path'
import type { AIDeskClient } from '@aidesk/runtime-sdk'
import { BackgroundHost, type HostState } from './runtime/lifecycle'
import type { DesktopConfig } from './config'

import { startUpdater } from './updates'
import type { Release } from './releases'

const mac = process.platform === 'darwin'
export function notifyTray(tray: Tray, content: string) {
  if (tray.isDestroyed()) return
  if (mac) {
    if (Notification.isSupported()) new Notification({ title: 'AIDesk', body: content }).show()
  } else tray.displayBalloon({ title: 'AIDesk', content })
}

// 32px 蓝底白色 A，直接生成 BGRA，避免托盘依赖外部图标路径。
function trayIcon() {
  const pixels = Buffer.alloc(32 * 32 * 4)
  for (let y = 0; y < 32; y++)
    for (let x = 0; x < 32; x++) {
      const dx = Math.abs(x - 15.5)
      if (Math.hypot(Math.max(0, dx - 8), Math.max(0, Math.abs(y - 15.5) - 8)) > 7.5) continue
      const leg = (y - 6) * 0.39
      const white = y >= 6 && y < 26 && (Math.abs(dx - leg) < 2.3 || (y >= 18 && y <= 20 && dx < 6))
      pixels.writeUInt32LE(white ? 0xffffffff : 0xff2563eb, (y * 32 + x) * 4)
    }
  return nativeImage.createFromBitmap(pixels, { width: 32, height: 32, scaleFactor: mac ? 2 : 1 })
}

export function startTray(
  config: DesktopConfig,
  client: AIDeskClient,
  show: () => void,
  release?: Release
) {
  const tray = new Tray(trayIcon())
  // 静默更新不显示安装向导，由重启后的托盘提示旧目录残留。
  const retained = process.argv.find((arg) => arg.startsWith('--retained-install='))
  if (release && retained)
    tray.displayBalloon({
      title: 'AIDesk ' + release.version + ' 已安装',
      content: '旧版目录未完全删除：' + retained.slice('--retained-install='.length)
    })
  const updateItem = release
    ? startUpdater(release, tray, render, (message) => notifyTray(tray, message))
    : undefined
  const login = mac
    ? {}
    : {
        name: release?.test ? 'AIDeskTest' : 'AIDesk',
        path: process.execPath,
        args: ['--background']
      }
  let state: HostState = { online: false, owned: false, update: false }
  let initialized = false
  let busy = false
  let label = '正在连接 Host'
  const host = new BackgroundHost(
    client,
    config.host.runtimeBin.value,
    config.server.url.value,
    (next) => {
      if (tray.isDestroyed()) return
      if (
        initialized &&
        next.online === state.online &&
        next.owned === state.owned &&
        next.update === state.update &&
        next.code === state.code
      )
        return
      initialized = true
      const notify = next.update && !state.update
      state = next
      label = state.online ? '在线' : state.owned ? 'Host 运行中，等待上线' : '未连接或离线'
      if (state.update) label += ' · 可切换到随包版本'
      render()
      if (notify) notifyTray(tray, '后台 Host 与当前程序版本不同，可从菜单重启并切换版本。')
    }
  )
  async function restart() {
    if (busy) return
    busy = true
    render()
    try {
      if (
        state.owned &&
        (
          await dialog.showMessageBox({
            type: 'question',
            buttons: ['取消', '重启'],
            cancelId: 0,
            message: '重启 Host 将中断当前远控和终端连接，是否继续？'
          })
        ).response !== 1
      )
        return
      await host.refresh(true)
    } catch {
      dialog.showErrorBox('AIDesk', 'Host 启动失败，请查看运行日志。')
    } finally {
      busy = false
      render()
    }
  }
  function render() {
    if (tray.isDestroyed()) return
    tray.setToolTip('AIDesk · ' + label)
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label, enabled: false },
        { label: '打开主界面', click: show },
        {
          label: '复制设备码',
          enabled: !!state.code,
          click: () => {
            if (state.code) clipboard.writeText(state.code)
          }
        },
        { type: 'separator' },
        {
          label: '登录时自动启动',
          enabled: !release?.test,
          type: 'checkbox',
          checked: app.getLoginItemSettings(login).openAtLogin,
          click: (item) => app.setLoginItemSettings({ ...login, openAtLogin: item.checked })
        },
        {
          label: state.update ? '重启并切换到随包 Host' : '重启 Host',
          enabled: state.owned && !busy,
          click: () => void restart()
        },
        ...(updateItem ? [updateItem()] : []),
        { label: '打开日志目录', click: () => void shell.openPath(join(client.dataDir, 'logs')) },
        { type: 'separator' },
        { label: '退出 AIDesk', click: () => app.quit() }
      ])
    )
  }
  tray.on('double-click', show)
  tray.on('balloon-click', show)
  render()
  return { tray, host }
}
