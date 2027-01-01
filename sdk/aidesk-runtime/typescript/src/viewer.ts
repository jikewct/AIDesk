import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { RuntimeError } from './protocol.js'

const viewerLevels = ['off', 'error', 'warn', 'info', 'debug', 'trace'] as const
export type ViewerLogLevel = (typeof viewerLevels)[number]
export type ViewerState = 'connecting' | 'connected' | 'paused' | 'closed' | 'failed'
export type DesktopResolution = '1280x720' | '1600x900' | '1920x1080' | '2560x1440' | '3840x2160'

// Managed viewers reserve stdin for parent lifetime. Never write to this pipe:
// EOF tells the viewer to close, including when the Electron process crashes.
export function startViewer(
  executable: string,
  dataDir: string,
  endpoint: string,
  name: string,
  notify: (state: ViewerState, error?: string) => void,
  desktopResolution?: DesktopResolution,
  options: { logLevel?: ViewerLogLevel; deviceCode?: string } = {}
) {
  if (!/^[a-f0-9]{64}$/i.test(endpoint))
    throw new RuntimeError('invalid_params', '无效的设备身份。')
  if (desktopResolution && !['1280x720', '1600x900', '1920x1080', '2560x1440', '3840x2160'].includes(desktopResolution))
    throw new RuntimeError('invalid_params', '无效的桌面分辨率。')
  const args = ['__rc-view', '--managed', endpoint, '--key', join(dataDir, 'device.key'), '--name=' + name]
  if (desktopResolution) args.push('--desktop-resolution', desktopResolution)
  if (options.logLevel !== undefined) {
    if (!viewerLevels.includes(options.logLevel))
      throw new RuntimeError('invalid_params', '无效的远程桌面日志级别。')
    args.push('--viewer-log', options.logLevel)
  }
  if (options.deviceCode !== undefined) {
    if (!/^[0-9]{10}$/.test(options.deviceCode))
      throw new RuntimeError('invalid_params', '无效的设备码。')
    args.push('--device-code', options.deviceCode)
  }
  const child = spawn(
    executable,
    args,
    { windowsHide: true, stdio: 'pipe' }
  )
  let closing = false
  let diagnostic = ''
  let timer: NodeJS.Timeout | undefined
  child.stderr.on('data', (chunk) => {
    diagnostic = (diagnostic + chunk).slice(-4096)
  })
  const lines = createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    if (closing) return
    if (line.startsWith('@status failed')) diagnostic = line.slice(0, 1024)
    switch (line.split('\t')[0]) {
      case '@status connecting':
      case '@status waiting':
        notify('connecting')
        break
      case '@status connected':
      case '@status resumed':
        notify('connected')
        break
      case '@status paused':
        notify('paused')
        break
    }
  })
  child.once('error', (error) => {
    diagnostic = error.message
  })
  child.once('close', (code) => {
    clearTimeout(timer)
    if (closing || code === 0) return notify('closed')
    const reason = /desktop build|unrecognized subcommand|unexpected argument/i.test(diagnostic)
      ? '请安装支持远程桌面的 Runtime（desktop 构建）。'
      : /ENOENT|EACCES/.test(diagnostic)
        ? '无法启动 Runtime，请检查安装路径和执行权限。'
        : /denied|forbidden|unauthorized/i.test(diagnostic)
          ? '目标设备未授权远程桌面访问。'
          : '无法连接远程桌面，请检查目标设备的网络和桌面服务。'
    notify('failed', reason)
  })
  return {
    pid: child.pid,
    close() {
      if (closing || child.exitCode !== null || child.signalCode !== null) return
      closing = true
      child.stdin.end()
      timer = setTimeout(() => child.kill('SIGKILL'), 4000)
      timer.unref()
    }
  }
}
