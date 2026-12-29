import type { BrowserWindowConstructorOptions } from 'electron'
import { nativeTitleBarOptions } from './presentation/window-title-bar-overlay'

// 复用 Orca 的窗口装饰：macOS 使用红绿灯，Windows 将原生按钮叠放到应用顶栏。
export const TITLEBAR_CSS_CENTER = 18
export const TRAFFIC_LIGHT_RADIUS = 6
export const TRAFFIC_LIGHT_X = 16

export function fullWindowChromeOptions(): BrowserWindowConstructorOptions {
  if (process.platform === 'win32') {
    return nativeTitleBarOptions(process.platform, false, false)
  }
  if (process.platform !== 'darwin') return {}
  return {
    acceptFirstMouse: true,
    backgroundColor: '#ffffff',
    ...nativeTitleBarOptions(process.platform, false, false),
    trafficLightPosition: {
      x: TRAFFIC_LIGHT_X,
      y: TITLEBAR_CSS_CENTER - TRAFFIC_LIGHT_RADIUS
    }
  }
}
