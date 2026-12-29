export type ProjectEntry = {
  name: string
  size?: number
  modified?: number
  relativePath: string
  kind: 'directory' | 'file' | 'symlink'
}
export type ProjectListing = { entries: ProjectEntry[]; truncated: boolean }
export type ProjectFile = {
  kind: 'text' | 'binary'
  content: string
  size: number
  truncated: boolean
}
export function validateProjectEntryName(name: unknown, windows = false): asserts name is string {
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    name === '.' ||
    name === '..' ||
    /[/\\\x00-\x1f\x7f]/.test(name)
  )
    throw Error('请输入单个名称，不能包含路径分隔符或控制字符。')
  if (windows && /[<>:"|?*]|[ .]$|^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name))
    throw Error('名称包含 Windows 不允许的字符或保留名称。')
}
export const PREVIEW_LIMIT = 256 * 1024
export function validateRelativePath(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    /[\x00-\x1f\x7f]/.test(value) ||
    /^[\\/]|^[a-z]:/i.test(value) ||
    value.split(/[\\/]/).some((part) => part === '..' || part === '.')
  )
    throw Error('项目内路径无效。')
}
export function decodeProjectFile(bytes: Uint8Array, size: number): ProjectFile {
  let content = ''
  let kind: ProjectFile['kind'] = 'text'
  try {
    if (bytes.includes(0)) throw Error('binary')
    // A clipped UTF-8 sequence at the preview boundary is expected; malformed file bytes are not.
    const decoder = new TextDecoder('utf-8', { fatal: true })
    content = decoder.decode(bytes, { stream: size > bytes.length })
  } catch {
    kind = 'binary'
  }
  return { kind, content, size, truncated: size > bytes.length }
}
