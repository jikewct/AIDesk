import type { BrowserWindowConstructorOptions } from 'electron'
import { nativeTitleBarOptions } from './presentation/window-title-bar-overlay'

// macOS subset of Orca full-window-options.ts and main-window-visual-lifecycle.ts.
export const TITLEBAR_CSS_CENTER = 18
export const TRAFFIC_LIGHT_RADIUS = 6
export const TRAFFIC_LIGHT_X = 16

export function fullWindowChromeOptions(): BrowserWindowConstructorOptions {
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
