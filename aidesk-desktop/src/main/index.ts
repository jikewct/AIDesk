import { startLogging, stopLogging, log, logId } from './logging'
import { loadDesktopConfig, diagnostics, compact } from './config'
import { bindWindowDrag } from './window/window-drag'
import { fullWindowChromeOptions } from './window/full-window-options'
import { app, BrowserWindow, dialog, Menu, screen, shell } from 'electron'
import { join } from 'node:path'
import { verifyWindowsInstall, confirmWindowsInstall } from './update-windows'
import { bindTerminal } from './ipc/terminal'
import appIcon from '../../assets/AIDesk-256.png?asset'
import { startTray, notifyTray } from './tray'
import { registerTray } from './runtime/tray-instance'
import { createRuntime } from './runtime/client'
import { bindAccount } from './ipc/account'
import { bindProjects } from './ipc/projects'
import { bindAi } from './ipc/ai'
import { windowHandlers } from './ipc/handlers'

import { mkdirSync } from 'node:fs'
import { installedRelease } from './releases'
import { bindMacPermissions } from './mac-permissions'
import { desktopService } from './windows-service'

const mac = process.platform === 'darwin'
const background = app.isPackaged && (mac || process.platform === 'win32')
const release = background ? installedRelease(process.resourcesPath) : undefined
if (release?.test) {
  const profile =
    mac && app.commandLine.hasSwitch('user-data-dir')
      ? app.getPath('userData')
      : join(app.getPath('appData'), 'AIDeskTest')
  mkdirSync(profile, { recursive: true })
  app.setPath('userData', profile)
  const isolated = mac && process.env.AIDESK_TEST_SECONDARY_DISPLAY === '1'
  if (!isolated || !process.env.AIDESK_DATA_DIR) process.env.AIDESK_DATA_DIR = join(profile, 'host')
  if (!isolated || !/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.AIDESK_SERVER_URL || ''))
    process.env.AIDESK_SERVER_URL = 'http://127.0.0.1:1'
}
const config = loadDesktopConfig(
  {
    packaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    windowsProduct:
      process.platform === 'win32' && release ? (release.test ? 'AIDeskTest' : 'AIDesk') : undefined
  },
  process.env
)
const { profile, renderer, testSecondaryDisplay } = config.desktop
if (profile.value) app.setPath('userData', profile.value)
let supervisor: ReturnType<typeof startTray> | undefined
let quitting = false
let trialReady = false
const trial = process.platform === 'win32' && release && process.argv.includes('--update-trial')
let showRequested =
  !background ||
  (!process.argv.includes('--background') && !(mac && app.getLoginItemSettings().wasOpenedAtLogin))
function showMainWindow() {
  showRequested = true
  if (quitting || !app.isReady() || (background && !supervisor)) return
  if (mac && background) void app.dock?.show()
  const win = BrowserWindow.getAllWindows()[0]
  if (!win) return createWindow()
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}
if (app.isPackaged && !app.requestSingleInstanceLock()) app.exit(0)
if (background && process.argv.includes('--quit')) app.exit(0)
app.on('second-instance', (_, argv) => {
  if (background && argv.includes('--quit')) app.quit()
  else if (!argv.includes('--background')) showMainWindow()
})
app.on('before-quit', () => {
  quitting = true
})
const runtimeBin = config.host.runtimeBin.value
const client = createRuntime(config, background ? false : config.host.autoStart.value)
startLogging(client.dataDir, config.logging.level.value)
const summary = diagnostics(config, app.getPath('userData'), logId)
log('desktop.config_loaded', summary)
if (['info', 'debug', 'trace'].includes(config.logging.level.value)) console.info(compact(summary))
let draining = false
app.on('will-quit', (event) => {
  if (draining) return
  event.preventDefault()
  draining = true
  const timeout = setTimeout(() => app.exit(), supervisor ? 60000 : 1500)
  supervisor?.tray.destroy()
  void Promise.resolve(supervisor?.host.close())
    .catch(() => log('desktop.host_stop_failed', {}, 'ERROR'))
    .then(() => stopLogging())
    .finally(() => {
      clearTimeout(timeout)
      app.quit()
    })
})

function createWindow() {
  // 测试窗口首次显示就落在副屏，兼容副屏位于主屏左侧或上方的布局。
  const area = testSecondaryDisplay.value
    ? screen.getAllDisplays().find((display) => display.id !== screen.getPrimaryDisplay().id)
        ?.workArea
    : undefined
  const width = Math.min(1380, area?.width ?? 1380)
  const height = Math.min(880, area?.height ?? 880)
  const macAccess = mac && supervisor
  const serviceAccess = process.platform === 'win32' && background && !release?.test
  const win = new BrowserWindow({
    width,
    height,
    ...(area && {
      x: area.x + Math.floor((area.width - width) / 2),
      y: area.y + Math.floor((area.height - height) / 2)
    }),
    minWidth: 800,
    minHeight: 500,
    title: 'AIDesk',
    icon: appIcon,
    ...fullWindowChromeOptions(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      // 沙箱 preload 无法可靠读取 defaultApp，只暴露本窗口实际注册的接口。
      additionalArguments: [
        ...(release ? ['--aidesk-updates'] : []),
        ...(macAccess
          ? ['--aidesk-mac-permissions']
          : serviceAccess
            ? ['--aidesk-windows-service']
            : [])
      ],
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  win.on('close', (event) => {
    if (!quitting && supervisor && !supervisor.tray.isDestroyed()) {
      event.preventDefault()
      win.hide()
      if (mac) app.dock?.hide()
    }
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  if (process.platform === 'darwin') bindWindowDrag(win)
  const register = windowHandlers(win)
  const updater = supervisor?.updater
  if (updater) {
    const sendStatus = () => {
      if (!win.webContents.isDestroyed())
        win.webContents.send('desktop:update-status', updater.status())
    }
    win.once('closed', updater.subscribe(sendStatus))
    register('desktop:update', async (action: string) => {
      if (action === 'mounted') sendStatus()
      // 本地 Host 可用且 React 首次挂载后，才允许安装器提交新启动入口。
      if (action === 'mounted' && trial && trialReady && !quitting) {
        trialReady = false
        await confirmWindowsInstall().catch(() => app.quit())
      }
      if (action === 'click') updater.click()
      if (action === 'dismiss') updater.dismiss()
    })
  }
  if (macAccess) bindMacPermissions(register, macAccess.getState)
  if (serviceAccess)
    register('windows:service', (action: string) => desktopService(runtimeBin, action))
  // 只允许会话链接交给系统浏览器，窗口内仍禁止导航和弹窗。
  register('window:open-web-link', async (href: string) => {
    if (typeof href !== 'string' || !/^https?:\/\//i.test(href)) throw Error('不支持的链接')
    const url = new URL(href)
    if (url.username || url.password) throw Error('不支持带凭据的链接')
    await shell.openExternal(url.href)
  })
  const account = bindAccount(win, register, client, runtimeBin, (ids, changed) =>
    restrict(ids, changed)
  )
  const restrict = bindTerminal(win, account.remoteFor)
  bindProjects(register, client, account.projectRoute)
  bindAi(register, client, account.projectRoute, win)
  if (renderer.value) void win.loadURL(renderer.value)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}

app.whenReady().then(async () => {
  if (!app.isPackaged) app.dock?.setIcon(appIcon)
  Menu.setApplicationMenu(
    process.platform === 'win32'
      ? null
      : Menu.buildFromTemplate([
          ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
          { role: 'editMenu' },
          { role: 'viewMenu' },
          { role: 'windowMenu' }
        ])
  )
  if (background) {
    if (mac && !showRequested) app.dock?.hide()
    // 先登记托盘，再启动 Host。接管请求与 --quit 共用正常退出和资源清理流程。
    app.once(
      'quit',
      registerTray(client.dataDir, () => app.quit())
    )
    if (process.platform === 'win32' && release) {
      try {
        await verifyWindowsInstall(release, runtimeBin, !!trial)
      } catch {
        log('desktop.install_verification_failed', {}, 'ERROR')
        if (!trial && showRequested)
          dialog.showErrorBox('AIDesk', '安装文件校验失败，请重新运行安装程序恢复。')
        return app.quit()
      }
    }
    supervisor = startTray(config, client, showMainWindow, release)
    try {
      await supervisor.host.refresh()
      trialReady = true
      if (release && process.argv.includes('--update-rolled-back'))
        notifyTray(supervisor.tray, '更新未完成，已恢复原版本。')
    } catch {
      if (trial) return app.quit()
      notifyTray(supervisor.tray, 'Host 暂时不可用，将自动重试。请从菜单查看日志。')
    }
  }
  if (showRequested) showMainWindow()
  app.on('activate', showMainWindow)
})
app.on('window-all-closed', () => {
  if (!supervisor) app.quit()
})
