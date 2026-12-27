import { bindWindowDrag } from './window/window-drag'
import { fullWindowChromeOptions } from './window/full-window-options'
import { app, BrowserWindow, Menu } from 'electron'
import { join } from 'node:path'
import { bindTerminal } from './ipc/terminal'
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
  bindTerminal(win)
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
