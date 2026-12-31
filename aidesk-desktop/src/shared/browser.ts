import type { DirectoryListing } from './api'

// 设备首次请求返回用户目录内容和可用盘符，子目录始终使用实际列出的条目。
export function deviceRoot(listing: Pick<DirectoryListing, 'homePath' | 'roots' | 'entries'>) {
  if (listing.homePath.startsWith('/')) return { path: listing.homePath, entries: listing.entries }
  const drives = listing.roots.filter((root) => /^[a-z]:[\\/]$/i.test(root.path))
  const systemDrive = drives.find((root) => /^c:/i.test(root.path))
  return { path: systemDrive?.path ?? drives[0]?.path ?? listing.homePath, entries: drives }
}

export type Location = { machineId: string; path: string }
export type Item = Location & { name: string }
export type Entry = {
  name: string
  kind: 'file' | 'directory' | 'symlink'
  size?: number
  modified?: number
}
export type Listing = { entries: Entry[]; truncated: boolean }
export type Transfer = {
  id: string
  source: Item
  target: Location
  move: boolean
  state: '等待' | '传输中' | '完成' | '失败' | '取消' | '跳过'
  bytes: number
  total?: number
  started?: number
  finished?: number
  folder?: boolean
  currentFile?: string
  connection?: 'direct' | 'relay' | 'unknown'
  phase?:
    '正在取消' | '等待设备恢复' | '准备中' | '正在统计文件' | '正在传输' | '正在校验' | '正在完成'
  error?: string
}
export type FileCommand =
  | { action: 'list' | 'prefetch'; location: Location; showHidden?: boolean }
  | { action: 'image' | 'preview'; item: Item }
  | { action: 'rename'; item: Item; name: string }
  | { action: 'delete'; items: Item[] }
  | { action: 'transfer'; items: Item[]; target: Location; move: boolean }
  | { action: 'cancel' | 'retry'; id: string }
  | { action: 'jobs' }
export type FileResult = {
  file?: import('./project-files').ProjectFile
  snapshots?: (Listing & { path: string })[]
  listing?: Listing
  image?: Uint8Array
  jobs?: Transfer[]
  changed?: boolean
}
export function childPath(path: string, name: string) {
  const sep = path.startsWith('/') ? '/' : '\\'
  return path.replace(/[\\/]+$/, '') + sep + name
}
export function crumbs(path: string) {
  const root = path.match(/^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+\\?|\/)/i)?.[0]
  if (!root) return []
  let current = root
  return [
    { name: root, path: root },
    ...path
      .slice(root.length)
      .split(/[\\/]/)
      .filter(Boolean)
      .map((name) => ({ name, path: (current = childPath(current, name)) }))
  ]
}
export function supported(source: string, target: string, move = false) {
  return !move || source === target || source === 'local' || target === 'local'
}
