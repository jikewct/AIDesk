import { listVisibleEntries } from './visible-entries'
import { homedir, userInfo } from 'node:os'
import { readFileSync, accessSync, constants } from 'node:fs'
import { spawn } from 'node-pty'
import { stat, access, readdir, mkdir } from 'node:fs/promises'
import { isAbsolute, normalize, basename, dirname, join, parse } from 'node:path'
import type { Directory, DirectoryListing, Size } from '../shared/api'

export function localShells() {
  if (process.platform === 'win32')
    return { system: 'powershell.exe', choices: ['powershell.exe', 'cmd.exe'] }
  const system = process.env.SHELL || userInfo().shell || '/bin/sh'
  let candidates = ['/bin/sh', '/bin/bash', '/bin/zsh']
  try {
    candidates = readFileSync('/etc/shells', 'utf8')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.startsWith('/'))
  } catch {
    /* use standard shells */
  }
  const choices = [...new Set([system, ...candidates])].filter((file) => {
    try {
      accessSync(file, constants.X_OK)
      return true
    } catch {
      return false
    }
  })
  return { system, choices }
}
export async function inspectLocalDirectory(value: string): Promise<Directory> {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0'))
    throw Error('请选择有效的绝对目录路径。')
  const path = normalize(value)
  try {
    if (!(await stat(path)).isDirectory()) throw Error('NOT_DIRECTORY')
    await access(path, constants.R_OK | constants.X_OK)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') throw Error('项目目录不存在，请重新选择目录。')
    if (code === 'EACCES' || code === 'EPERM') throw Error('没有权限访问项目目录。')
    if ((error as Error).message === 'NOT_DIRECTORY') throw Error('所选路径不是文件夹。')
    throw Error('无法访问项目目录，请检查路径和权限。')
  }
  return { path, name: basename(path) || path }
}

export async function openLocalTerminal({ cols, rows }: Size, selected?: string, cwd?: string) {
  const { system, choices } = localShells()
  if (selected !== undefined && typeof selected !== 'string') throw Error('Shell 参数无效')
  if (selected && !choices.includes(selected))
    throw Error('所选 Shell 不可用，请在终端设置中切换到系统默认。')
  const shell = selected || system
  const args = process.platform === 'darwin' ? ['-l'] : []
  const directory = await inspectLocalDirectory(cwd ?? homedir())
  return spawn(shell, args, { cwd: directory.path, name: 'xterm-256color', cols, rows })
}

async function localRoots(path: string) {
  if (process.platform === 'win32') {
    const drives = await Promise.all(
      Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', async (letter) => {
        const root = letter + ':\\'
        return await access(root).then(
          () => ({ path: root, name: letter + ':' }),
          () => undefined
        )
      })
    )
    return drives.filter((d) => d !== undefined)
  }
  const roots = [{ path: parse(path).root, name: parse(path).root }]
  if (process.platform === 'darwin') {
    for (const entry of await readdir('/Volumes', { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory() && !entry.name.startsWith('.'))
        roots.push({ name: entry.name, path: join('/Volumes', entry.name) })
    }
  }
  return roots
}
export async function listLocalDirectory(path?: string, showHidden = true): Promise<DirectoryListing> {
  const dir = await inspectLocalDirectory(path ?? homedir())
  const entries = (await listVisibleEntries(dir.path, showHidden)).filter((entry) =>
    entry.isDirectory()
  )
  return {
    ...dir,
    parentPath: dirname(dir.path) === dir.path ? null : dirname(dir.path),
    homePath: homedir(),
    roots:
      path === undefined
        ? await localRoots(dir.path)
        : [{ path: parse(dir.path).root, name: parse(dir.path).root }],
    entries: entries
      .slice(0, 1000)
      .map((entry) => ({ name: entry.name, path: join(dir.path, entry.name) })),
    truncated: entries.length > 1000
  }
}
export async function createLocalDirectory(parentPath: string, name: string): Promise<Directory> {
  if (!name.trim() || name === '.' || name === '..' || /[/\\\x00-\x1f\x7f]/.test(name))
    throw Error('请输入有效的文件夹名称。')
  const parent = await inspectLocalDirectory(parentPath)
  const path = join(parent.path, name)
  await mkdir(path)
  return inspectLocalDirectory(path)
}
