import { posix, win32 } from 'node:path'
export type Directory = { path: string; name: string }
export type DirectoryListing = Directory & {
  parentPath: string | null
  homePath: string
  roots: Directory[]
  entries: Directory[]
  truncated: boolean
}

export type RemotePlatform = 'windows' | 'posix'
export type DirectoryOperation = 'list' | 'inspect' | 'create'
export const quoteShell = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
const encoded = (value: string) => Buffer.from(value).toString('base64')
const psValue = (value: string) =>
  `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded(value)}'))`

export function validRemotePath(path: unknown, platform: RemotePlatform): asserts path is string {
  if (
    typeof path !== 'string' ||
    /[\x00-\x1f\x7f]/.test(path) ||
    !(platform === 'windows'
      ? win32.isAbsolute(path) && /^(?:[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i.test(path)
      : posix.isAbsolute(path))
  )
    throw Error('请选择有效的远程绝对目录路径（不支持控制字符）。')
}
export function validDirectoryName(name: unknown): asserts name is string {
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    name === '.' ||
    name === '..' ||
    /[/\\\x00-\x1f\x7f]/.test(name)
  )
    throw Error('请输入单个文件夹名称，不能包含路径分隔符或控制字符。')
}

// All scripts travel through exec --stdin. Windows values are encoded data; POSIX values are shell literals.
export function directoryScript(
  platform: RemotePlatform,
  operation: DirectoryOperation,
  path?: string,
  name?: string,
  showHidden = true
) {
  if (path !== undefined) validRemotePath(path, platform)
  if (operation === 'create') {
    validDirectoryName(name)
    if (
      platform === 'windows' &&
      /[<>:"|?*]|[ .]$|^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name!)
    )
      throw Error('Windows 文件夹名称包含无效字符或保留名称。')
  }
  if (platform === 'windows')
    return `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $path = ${path === undefined ? '$HOME' : psValue(path)}
  $dir = Get-Item -LiteralPath $path -Force
  if (-not $dir.PSIsContainer -or $dir.PSProvider.Name -ne 'FileSystem') { throw '所选路径不是文件夹。' }
  ${
    operation === 'create'
      ? `$child = [IO.Path]::Combine($dir.FullName, ${psValue(name!)})
  if (Test-Path -LiteralPath $child) { throw '同名文件或文件夹已存在。' }
  [void][IO.Directory]::CreateDirectory($child)
  $dir = Get-Item -LiteralPath $child -Force`
      : ''
  }
  $entries = @()
  $truncated = $false
  ${
    operation === 'list'
      ? `$items = @(Get-ChildItem -LiteralPath $dir.FullName -Directory -Force ${showHidden ? '' : "| Where-Object { -not $_.Name.StartsWith('.') -and -not ($_.Attributes -band [IO.FileAttributes]::Hidden) }"} | Select-Object -First 1001)
  $truncated = $items.Count -gt 1000
  $entries = @($items | Select-Object -First 1000 | ForEach-Object { @{ name = $_.Name; path = $_.FullName } })`
      : ''
  }
  $roots = @(Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Root } | ForEach-Object { @{ name = $_.Name + ':'; path = $_.Root } })
  $parent = $null
  if ($dir.Parent) { $parent = $dir.Parent.FullName }
  $name = $dir.Name
  if (-not $name) { $name = $dir.FullName }
  @{ path = $dir.FullName; name = $name; parentPath = $parent; homePath = $HOME; roots = $roots; entries = $entries; truncated = $truncated } | ConvertTo-Json -Depth 5 -Compress
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`
  return `
set -eu
cd -P ${path === undefined ? '"$HOME"' : quoteShell(path)}
${operation === 'create' ? `mkdir ${quoteShell('./' + name!)}\ncd -P ${quoteShell('./' + name!)}` : ''}
if [ ! -r . ] || [ ! -x . ]; then printf '没有权限访问远程目录。\\n' >&2; exit 1; fi
base=$(pwd -P)
name=\${base##*/}
[ -n "$name" ] || name=/
parent=$(cd .. && pwd -P)
[ "$base" != "$parent" ] || parent=''
printf 'AIDESK_DIR_V1\\000%s\\000%s\\000%s\\000%s\\000' "$base" "$name" "$parent" "$HOME"
truncated=0
${
  operation === 'list'
    ? `count=0
prefix=\${base%/}
for item in "$prefix"/* ${showHidden ? '"$prefix"/.[!.]* "$prefix"/..?*' : ''}; do
  [ -d "$item" ] || continue
  if [ "$count" -ge 1000 ]; then truncated=1; break; fi
  printf '%s\\000%s\\000' "\${item##*/}" "$item"
  count=$((count + 1))
done`
    : ''
}
printf 'AIDESK_END\\000%s\\000' "$truncated"
`
}

export function parseDirectoryOutput(platform: RemotePlatform, stdout: string): DirectoryListing {
  let value: DirectoryListing
  if (platform === 'windows') value = JSON.parse(stdout.replace(/^\uFEFF/, '').trim())
  else {
    const parts = stdout.split('\0')
    if (
      parts[0] !== 'AIDESK_DIR_V1' ||
      parts.at(-1) !== '' ||
      parts.at(-3) !== 'AIDESK_END' ||
      (parts.length - 8) % 2 !== 0
    )
      throw Error('无法识别远程目录列表。')
    const entries: Directory[] = []
    for (let i = 5; i < parts.length - 3; i += 2)
      entries.push({ name: parts[i], path: parts[i + 1] })
    value = {
      path: parts[1],
      name: parts[2],
      parentPath: parts[3] || null,
      homePath: parts[4],
      roots: [{ name: '/', path: '/' }],
      entries,
      truncated: parts.at(-2) === '1'
    }
  }
  validRemotePath(value.path, platform)
  if (
    typeof value.name !== 'string' ||
    !Array.isArray(value.entries) ||
    !Array.isArray(value.roots) ||
    typeof value.homePath !== 'string' ||
    typeof value.truncated !== 'boolean'
  )
    throw Error('无法识别远程目录列表。')
  for (const entry of [...value.entries, ...value.roots]) {
    if (typeof entry.name !== 'string' || typeof entry.path !== 'string')
      throw Error('远程目录数据无效。')
  }
  value.entries.sort((a, b) => a.name.localeCompare(b.name))
  return value
}

export function changeDirectoryCommand(platform: RemotePlatform, path: string, marker: string) {
  validRemotePath(path, platform)
  if (platform === 'windows') {
    const signal = (result: string) =>
      `[Console]::Write([char]27 + ']777;${marker};${result}' + [char]7)`
    return `try { Set-Location -LiteralPath (${psValue(path)}) -ErrorAction Stop; ${signal('OK')} } catch { ${signal('FAIL')} }\r`
  }
  return `cd ${quoteShell(path)} && printf '\\033]777;${marker};OK\\007' || printf '\\033]777;${marker};FAIL\\007'\r`
}
