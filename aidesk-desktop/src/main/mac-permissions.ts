import { shell, systemPreferences } from 'electron'
import type { HostState } from './runtime/lifecycle'
import type { Register } from './ipc/handlers'

export async function openMacPrivacy(key: 'input' | 'screen') {
  const pane = key === 'input' ? 'Accessibility' : 'ScreenCapture'
  await shell.openExternal(
    'x-apple.systempreferences:com.apple.preference.security?Privacy_' + pane
  )
}

export function bindMacPermissions(register: Register, getState: () => HostState) {
  register('mac:permissions', async (action: string) => {
    const { owned, macPermissions } = getState()
    if (action === 'request') {
      // 只在用户点击时由前台应用请求。返回值是弹窗前的状态，最终以 Host 探测为准。
      if (owned && !systemPreferences.isTrustedAccessibilityClient(false)) {
        systemPreferences.isTrustedAccessibilityClient(true)
      } else await openMacPrivacy('input')
    } else if (action === 'input' || action === 'screen') await openMacPrivacy(action)
    else if (action !== 'status') throw Error('无效的权限操作')
    return macPermissions && { ...macPermissions, owned }
  })
}
