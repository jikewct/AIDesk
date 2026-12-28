import { startLogging, stopLogging } from './logging'
import { bindWindowDrag } from './window/window-drag'
import { fullWindowChromeOptions } from './window/full-window-options'
import { app, BrowserWindow, Menu } from 'electron'
import { join } from 'node:path'
import { bindTerminal } from './ipc/terminal'
import { createRuntime } from './runtime/client'
import { bindAccount } from './ipc/account'
import { bindProjects } from './ipc/projects'
import { bindAi } from './ipc/ai'
import { windowHandlers } from './ipc/handlers'

if (!app.isPackaged && process.env.AIDESK_ELECTRON_PROFILE)
  app.setPath('userData', process.env.AIDESK_ELECTRON_PROFILE)
const { client, runtimeBin } = createRuntime()
startLogging(client.dataDir)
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
  const win = new BrowserWindow({
    width: 1380,
    height: 880,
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
  const account = bindAccount(win, register, client, runtimeBin, (ids, changed) =>
    restrict(ids, changed)
  )
  const restrict = bindTerminal(win, account.remoteFor)
  bindProjects(register, client, account.projectRoute)
  bindAi(register, client, account.projectRoute, win)
  const url = process.env.ELECTRON_RENDERER_URL
  if (!app.isPackaged && url) void win.loadURL(url)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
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
