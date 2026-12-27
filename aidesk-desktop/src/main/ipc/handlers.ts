import { ipcMain, type BrowserWindow } from 'electron'
import { RuntimeError, type ProjectTarget } from '@aidesk/runtime-sdk'
import type { ProjectOwner } from '../../shared/api'

export type ProjectRoute = (owner: ProjectOwner) => {
  valid: () => boolean
  route?: ProjectTarget
}

export function windowHandlers(win: BrowserWindow) {
  const channels: string[] = []
  win.once('closed', () => {
    for (const channel of channels) ipcMain.removeHandler(channel)
  })
  return function register<T extends unknown[]>(
    channel: string,
    action: (...args: T) => Promise<unknown>
  ) {
    ipcMain.handle(channel, (event, ...args: T) => {
      if (event.senderFrame !== win.webContents.mainFrame) throw Error('无效的窗口请求')
      return action(...args)
    })
    channels.push(channel)
  }
}
export type Register = ReturnType<typeof windowHandlers>

const messages: Record<string, string> = {
  busy: '设备服务正忙，请稍后重试。',
  not_authenticated: '请重新登录。',
  already_authenticated: '已有登录账号，请先退出。',
  forbidden: '没有权限执行此操作。',
  conflict: '账号或设备绑定冲突。',
  invalid_params: '请检查输入的内容。',
  network_error: '无法连接账号服务，请检查网络后重试。',
  timeout: '请求超时，请刷新确认操作结果。',
  server_mismatch: '正在运行的 Runtime 使用了其他账号服务器，请检查服务配置。',
  start_failed: '无法启动 Runtime，请检查 AIDESK_RUNTIME_BIN。',
  identity_mismatch: 'Runtime 设备身份不匹配。'
}
export function message(error: unknown) {
  if (error instanceof RuntimeError) {
    if (error.status === 401) return '账号或密码错误，或登录已过期。'
    return messages[error.code] ?? error.message
  }
  return '设备服务不可用，请刷新重试。'
}
