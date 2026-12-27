import { constants } from 'node:fs'
import { open, readdir, realpath, stat, mkdir } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  PREVIEW_LIMIT,
  decodeProjectFile,
  validateRelativePath,
  validateProjectEntryName,
  type ProjectEntry,
  type ProjectListing,
  type ProjectFile
} from '../shared/project-files'

async function target(root: string, path: string) {
  validateRelativePath(path)
  if (typeof root !== 'string' || !isAbsolute(root)) throw Error('请选择有效的项目目录。')
  const base = await realpath(root)
  if (!(await stat(base)).isDirectory()) throw Error('项目目录不是文件夹。')
  const file = await realpath(resolve(base, path))
  const rel = relative(base, file)
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel))
    throw Error('不能访问项目目录之外的文件。')
  return file
}
function explain(error: unknown): never {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'EEXIST') throw Error('同名文件或文件夹已存在。')
  if (code === 'ENOENT' || code === 'ENOTDIR') throw Error('文件或目录不存在，请刷新项目文件。')
  if (code === 'EACCES' || code === 'EPERM') throw Error('没有权限读取此文件或目录。')
  throw error
}
export async function listProjectFiles(
  root: string,
  path: string,
  showHidden = false
): Promise<ProjectListing> {
  try {
    const directory = await target(root, path)
    const entries = (await readdir(directory, { withFileTypes: true }))
      .filter(
        (entry) =>
          (showHidden || !entry.name.startsWith('.')) &&
          (entry.isDirectory() || entry.isFile() || entry.isSymbolicLink())
      )
      .map((entry) => ({
        name: entry.name,
        relativePath: path ? path + '/' + entry.name : entry.name,
        kind: entry.isSymbolicLink()
          ? ('symlink' as const)
          : entry.isDirectory()
            ? ('directory' as const)
            : ('file' as const)
      }))
      .sort(
        (a, b) =>
          Number(b.kind === 'directory') - Number(a.kind === 'directory') ||
          a.name.localeCompare(b.name)
      )
    return { entries: entries.slice(0, 1000), truncated: entries.length > 1000 }
  } catch (error) {
    return explain(error)
  }
}
export async function readProjectFile(root: string, path: string): Promise<ProjectFile> {
  let file
  try {
    file = await open(await target(root, path), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    const info = await file.stat()
    if (!info.isFile()) throw Error('此路径不是普通文件。')
    const bytes = Buffer.alloc(Math.min(PREVIEW_LIMIT, info.size))
    let count = 0
    while (count < bytes.length) {
      const { bytesRead } = await file.read(bytes, count, bytes.length - count, count)
      if (!bytesRead) break
      count += bytesRead
    }
    return decodeProjectFile(bytes.subarray(0, count), info.size)
  } catch (error) {
    return explain(error)
  } finally {
    await file?.close()
  }
}

export async function createProjectEntry(
  root: string,
  parent: string,
  name: string,
  kind: 'file' | 'directory'
): Promise<ProjectEntry> {
  validateProjectEntryName(name, process.platform === 'win32')
  if (kind !== 'file' && kind !== 'directory') throw Error('新建类型无效。')
  try {
    const directory = await target(root, parent)
    if (!(await stat(directory)).isDirectory()) throw Error('请选择文件夹作为新建位置。')
    const path = join(directory, name)
    if (kind === 'directory') await mkdir(path)
    else {
      const file = await open(path, 'wx', 0o644)
      await file.close()
    }
    return { name, relativePath: parent ? parent + '/' + name : name, kind }
  } catch (error) {
    return explain(error)
  }
}
