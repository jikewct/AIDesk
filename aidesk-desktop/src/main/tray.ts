import { app, clipboard, dialog, Menu, nativeImage, Notification, shell, Tray } from 'electron'
import { readFileSync } from 'node:fs'
import trayIcon from '../../assets/AIDesk-32.png?asset'
import { join } from 'node:path'
import type { AIDeskClient } from '@aidesk/runtime-sdk'
import { BackgroundHost, type HostState } from './runtime/lifecycle'
import type { DesktopConfig } from './config'

import { openMacPrivacy } from './mac-permissions'
import { startUpdater } from './updates'
import type { Release } from './releases'

const mac = process.platform === 'darwin'
export function notifyTray(tray: Tray, content: string) {
  if (tray.isDestroyed()) return
  if (mac) {
    if (Notification.isSupported()) new Notification({ title: 'AIDesk', body: content }).show()
  } else tray.displayBalloon({ title: 'AIDesk', content })
}

export function startTray(
  config: DesktopConfig,
  client: AIDeskClient,
  show: () => void,
  release?: Release
) {
  // macOS 菜单栏以 16 点显示同一张 32 像素图标。
  const icon = nativeImage.createFromBuffer(readFileSync(trayIcon), { scaleFactor: mac ? 2 : 1 })
  const tray = new Tray(icon)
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
        next.macPermissions?.input === state.macPermissions?.input &&
        next.macPermissions?.screen === state.macPermissions?.screen &&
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
        ...(mac
          ? [
              {
                label: '远程控制权限',
                submenu: (['input', 'screen'] as const).map((key) => {
                  const access = state.macPermissions?.[key]
                  return {
                    label:
                      (key === 'input' ? '辅助功能（鼠标和键盘）' : '屏幕录制') +
                      (access === undefined ? '…' : access ? ' · 已授权' : ' · 未授权'),
                    click: () => void openMacPrivacy(key)
                  }
                })
              }
            ]
          : []),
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
  return { tray, host, getState: () => state }
}
