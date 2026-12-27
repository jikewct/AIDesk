import { ipcMain, type BrowserWindow, type IpcMainEvent } from 'electron'

export function bindWindowDrag(win: BrowserWindow) {
  let origin: number[] | undefined
  const valid = (event: IpcMainEvent) =>
    event.senderFrame === win.webContents.mainFrame && !win.isFullScreen()
  const start = (event: IpcMainEvent) => {
    if (valid(event)) origin = win.getPosition()
  }
  const move = (event: IpcMainEvent, dx: number, dy: number) => {
    if (!origin || !valid(event) || !Number.isFinite(dx) || !Number.isFinite(dy)) return
    win.setPosition(Math.round(origin[0] + dx), Math.round(origin[1] + dy), false)
  }
  const end = () => {
    origin = undefined
  }
  const zoom = (event: IpcMainEvent) => {
    if (!valid(event)) return
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
  }
  ipcMain.on('titlebar:start', start)
  ipcMain.on('titlebar:move', move)
  ipcMain.on('titlebar:end', end)
  ipcMain.on('titlebar:zoom', zoom)
  win.once('closed', () => {
    ipcMain.off('titlebar:start', start)
    ipcMain.off('titlebar:move', move)
    ipcMain.off('titlebar:end', end)
    ipcMain.off('titlebar:zoom', zoom)
  })
}
