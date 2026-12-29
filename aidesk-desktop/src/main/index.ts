import { startLogging, stopLogging, log, logId } from './logging'
import { loadDesktopConfig, diagnostics, compact } from './config'
import { bindWindowDrag } from './window/window-drag'
import { fullWindowChromeOptions } from './window/full-window-options'
import { app, BrowserWindow, Menu, screen, shell } from 'electron'
import { join } from 'node:path'
import { bindTerminal } from './ipc/terminal'
import { createRuntime } from './runtime/client'
import { bindAccount } from './ipc/account'
import { bindProjects } from './ipc/projects'
import { bindAi } from './ipc/ai'
import { windowHandlers } from './ipc/handlers'

const config = loadDesktopConfig(
  {
    packaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath
  },
  process.env
)
const { profile, renderer, testSecondaryDisplay } = config.desktop
if (profile.value) app.setPath('userData', profile.value)
// 便携版重复双击时交给原窗口，避免第二个 UI 依赖首次启动脚本的 Host。
if (app.isPackaged && !app.requestSingleInstanceLock()) app.exit(0)
app.on('second-instance', () => {
  const win = BrowserWindow.getAllWindows()[0]
  if (win?.isMinimized()) win.restore()
  win?.focus()
})
const runtimeBin = config.host.runtimeBin.value
const client = createRuntime(config)
startLogging(client.dataDir, config.logging.level.value)
const summary = diagnostics(config, app.getPath('userData'), logId)
log('desktop.config_loaded', summary)
if (['info', 'debug', 'trace'].includes(config.logging.level.value)) console.info(compact(summary))
let draining = false
app.on('will-quit', (event) => {
  if (draining) return
  event.preventDefault()
  draining = true
  const timeout = setTimeout(() => app.exit(), 1500)
  void stopLogging().finally(() => {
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
    ...fullWindowChromeOptions(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  if (process.platform === 'darwin') bindWindowDrag(win)
  const register = windowHandlers(win)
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

app.whenReady().then(() => {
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
  createWindow()
  app.on('activate', () => {
    if (!BrowserWindow.getAllWindows().length) createWindow()
  })
})
app.on('window-all-closed', () => app.quit())
