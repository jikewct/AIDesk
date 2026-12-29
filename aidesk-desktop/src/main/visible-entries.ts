import { execFile } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { promisify } from 'node:util'

// 仅过滤界面列表，复制目录时仍遍历全部内容。
export async function listVisibleEntries(path: string, showHidden: boolean) {
  const entries = await readdir(path, { withFileTypes: true })
  if (showHidden) return entries
  const hidden = new Set<string>()
  if (process.platform === 'win32') {
    // Node 的 Dirent 不暴露 Windows Hidden 属性，按目录一次读取，路径只作为数据传递。
    const { stdout } = await promisify(execFile)(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `
        $ErrorActionPreference = 'Stop'
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        Get-ChildItem -LiteralPath $env:AIDESK_LIST_DIR -Hidden -Force -Name
      `
      ],
      {
        windowsHide: true,
        env: { ...process.env, AIDESK_LIST_DIR: path },
        maxBuffer: 8 * 1024 * 1024
      }
    )
    for (const name of stdout.split(/\r?\n/)) hidden.add(name)
  }
  return entries.filter((entry) => !entry.name.startsWith('.') && !hidden.has(entry.name))
}
