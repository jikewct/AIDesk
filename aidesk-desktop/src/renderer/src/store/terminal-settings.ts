import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { ITerminalOptions } from '@xterm/xterm'
import { DEFAULT_TERMINAL_THEMES } from '../../../shared/terminal-themes/defaults'
import { resolveTerminalMinimumContrastRatio } from '../../../shared/terminal-themes/terminal-contrast-correction'

export const defaults = {
  shell: '',
  font: 'Menlo',
  fontSize: 13,
  lineHeight: 1,
  theme: 'light' as 'light' | 'dark',
  cursorStyle: 'block' as 'block' | 'bar' | 'underline',
  cursorBlink: true,
  gpu: 'auto' as 'auto' | 'on' | 'off',
  contrast: 'auto' as 'auto' | 'off' | 'custom',
  minimumContrast: 4.5,
  brightBold: true,
  images: false,
  scrollSensitivity: 1.15,
  fastScrollSensitivity: 5,
  scrollback: 10000,
  scrollOnUserInput: true,
  copyOnSelect: false
}
export type Preferences = typeof defaults
interface Settings {
  values: Preferences
  update: (patch: Partial<Preferences>) => void
}
export const useTerminalSettings = create<Settings>()(
  persist(
    (set) => ({
      values: defaults,
      update: (patch) => set((state) => ({ values: { ...state.values, ...patch } }))
    }),
    {
      name: 'aidesk.terminal.v1',
      merge: (stored, current) => ({
        ...current,
        values: { ...defaults, ...(stored as Partial<Settings>)?.values }
      })
    }
  )
)

export function terminalOptions(p: Preferences): ITerminalOptions {
  const theme =
    DEFAULT_TERMINAL_THEMES[
      p.theme === 'dark' ? 'Ghostty Default Style Dark' : 'Builtin Tango Light'
    ]
  return {
    theme,
    fontFamily: '"' + p.font + '", Menlo, Consolas, "Orca Nerd Font Symbols", monospace',
    fontSize: p.fontSize,
    lineHeight: p.lineHeight,
    cursorBlink: p.cursorBlink,
    cursorStyle: p.cursorStyle,
    minimumContrastRatio: resolveTerminalMinimumContrastRatio(
      theme.background,
      p.theme,
      p.contrast === 'off' ? 1 : p.contrast === 'custom' ? p.minimumContrast : undefined
    ),
    drawBoldTextInBrightColors: p.brightBold,
    scrollback: p.scrollback,
    scrollSensitivity: p.scrollSensitivity,
    fastScrollSensitivity: p.fastScrollSensitivity,
    scrollOnUserInput: p.scrollOnUserInput
  }
}
