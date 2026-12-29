import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { dialog } from 'electron'

const run = promisify(execFile)
let changing = false
export async function desktopService(
  runtime: string,
  action: string
): Promise<{ installed: boolean; message: string }> {
  if (action === 'status') {
    try {
      const { stdout } = await run(runtime, ['windows-service', 'status'], {
        windowsHide: true,
        timeout: 10000
      })
      const info = JSON.parse(stdout)
      const protocol = info.helper_protocol ? ' · 协议 v' + info.helper_protocol : ''
      const status = info.state === 'Running' ? '运行中' : info.state
      return {
        installed: true,
        message:
          status +
          protocol +
          (info.update_required ? ' · 需要更新' : info.helper_error ? ' · Helper 暂不可用' : '')
      }
    } catch {
      return { installed: false, message: '未安装或无法查询服务' }
    }
  }
  if (changing || (action !== 'install' && action !== 'uninstall')) throw Error('无效的服务请求')
  changing = true
  try {
    const label = action === 'install' ? '安装或更新' : '卸载'
    const { response } = await dialog.showMessageBox({
      type: 'question',
      buttons: ['取消', label],
      cancelId: 0,
      message: label + ' Windows 桌面服务？',
      detail: '此操作影响本机所有用户，需要管理员授权。操作期间锁屏采集和特权输入会中断。'
    })
    if (response === 1) {
      const powershell = join(
        process.env.SystemRoot!,
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
      )
      await run(
        powershell,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Start-Process -FilePath $env:AIDESK_SERVICE_RUNTIME -ArgumentList 'windows-service','${action}' -Verb RunAs -Wait -PassThru -ErrorAction Stop; exit $p.ExitCode`
        ],
        { windowsHide: true, env: { ...process.env, AIDESK_SERVICE_RUNTIME: runtime } }
      )
    }
  } finally {
    changing = false
  }
  return desktopService(runtime, 'status')
}
