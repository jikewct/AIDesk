import { posix } from 'node:path'
import {
  PREVIEW_LIMIT,
  decodeProjectFile,
  validateRelativePath,
  validateProjectEntryName,
  type ProjectListing,
  type ProjectEntry,
  type ProjectFile
} from './file-types.js'
import { quoteShell, validRemotePath, type RemotePlatform } from './directories.js'

const ps = (value: string) =>
  `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(value).toString('base64')}'))`
export function projectFileScript(
  platform: RemotePlatform,
  operation: 'list' | 'read' | 'createFile' | 'createDirectory',
  root: string,
  relativePath: string,
  showHidden = false,
  name?: string,
  details = false
) {
  validRemotePath(root, platform)
  validateRelativePath(relativePath)
  const creating = operation === 'createFile' || operation === 'createDirectory'
  if (creating) validateProjectEntryName(name, platform === 'windows')
  if (platform === 'windows')
    return `
$ErrorActionPreference = 'Stop'
try {
  $root = [IO.Path]::GetFullPath(${ps(root)})
  $relative = ${ps(relativePath)}
  $target = [IO.Path]::GetFullPath([IO.Path]::Combine($root, $relative))
  $prefix = $root.TrimEnd('\\') + '\\'
  if ($target -ne $root -and -not $target.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw '不能访问项目目录之外的文件。' }
  $cursor = Get-Item -LiteralPath $root -Force
  if (-not $cursor.PSIsContainer) { throw '项目目录不是文件夹。' }
  if ($cursor.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '暂不支持展开远程符号链接项目。' }
  foreach ($part in ($relative -split '[/\\\\]')) {
    if (-not $part) { continue }
    $cursor = Get-Item -LiteralPath ([IO.Path]::Combine($cursor.FullName, $part)) -Force
    if ($cursor.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '暂不支持读取远程符号链接。' }
  }
  ${
    operation === 'list'
      ? `
  if (-not $cursor.PSIsContainer) { throw '所选路径不是文件夹。' }
  $items = @(Get-ChildItem -LiteralPath $cursor.FullName -Force ${showHidden ? '' : "| Where-Object { -not $_.Name.StartsWith('.') -and -not ($_.Attributes -band [IO.FileAttributes]::Hidden) }"} | Sort-Object @{Expression={-not $_.PSIsContainer}},Name | Select-Object -First 1001)
  $entries = @($items | Select-Object -First 1000 | ForEach-Object {
    $kind = 'file'
    if ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) { $kind = 'symlink' } elseif ($_.PSIsContainer) { $kind = 'directory' }
    $rel = $_.Name
    if ($relative) { $rel = $relative.TrimEnd('/') + '/' + $_.Name }
    @{ name = $_.Name; relativePath = $rel; kind = $kind ${details ? ' ; size = [long]$_.Length; modified = ([DateTimeOffset]$_.LastWriteTimeUtc).ToUnixTimeMilliseconds()' : ''} }
  })
  @{ entries = $entries; truncated = ($items.Count -gt 1000) } | ConvertTo-Json -Depth 4 -Compress
  `
      : operation === 'read'
        ? `
  if ($cursor.PSIsContainer) { throw '此路径不是普通文件。' }
  $stream = [IO.File]::OpenRead($cursor.FullName)
  try {
    $buffer = New-Object byte[] ${PREVIEW_LIMIT}
    $count = 0
    while ($count -lt $buffer.Length) {
      $n = $stream.Read($buffer, $count, $buffer.Length - $count)
      if ($n -eq 0) { break }
      $count += $n
    }
    @{ size = $stream.Length; base64 = [Convert]::ToBase64String($buffer, 0, $count) } | ConvertTo-Json -Compress
  } finally { $stream.Dispose() }
  `
        : `
  if (-not $cursor.PSIsContainer) { throw '请选择文件夹作为新建位置。' }
  $name = ${ps(name!)}
  $child = [IO.Path]::Combine($cursor.FullName, $name)
  if (Test-Path -LiteralPath $child) { throw '同名文件或文件夹已存在。' }
  ${operation === 'createFile' ? '$file = [IO.File]::Open($child, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None); $file.Dispose()' : '[void][IO.Directory]::CreateDirectory($child)'}
  $rel = $name
  if ($relative) { $rel = $relative.TrimEnd("/") + '/' + $name }
  @{ name = $name; relativePath = $rel; kind = '${operation === 'createFile' ? 'file' : 'directory'}' } | ConvertTo-Json -Compress
  `
  }
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
`
  const parent = operation === 'read' ? posix.dirname(relativePath) : relativePath
  const filename = posix.basename(relativePath)
  return `
set -eu
cd -P ${quoteShell(root)}
root=$(pwd -P)
cd -P ${quoteShell('./' + (parent || '.'))}
base=$(pwd -P)
if [ "$root" != / ]; then case "$base" in "$root"|"$root"/*) ;; *) printf '不能访问项目目录之外的文件。\\n' >&2; exit 1;; esac; fi
if [ ! -r . ] || [ ! -x . ]; then printf '没有权限读取此目录。\\n' >&2; exit 1; fi
${
  operation === 'list'
    ? `
printf 'AIDESK_TREE_V${details ? 2 : 1}\\000'
count=0
truncated=0
prefix=\${base%/}
for group in directory symlink file; do
  for item in "$prefix"/* ${showHidden ? '"$prefix"/.[!.]* "$prefix"/..?*' : ''}; do
    if [ -L "$item" ]; then kind=symlink; elif [ -d "$item" ]; then kind=directory; elif [ -f "$item" ]; then kind=file; else continue; fi
    [ "$kind" = "$group" ] || continue
    if [ "$count" -ge 1000 ]; then truncated=1; break; fi
    name=\${item##*/}
    relative=${quoteShell(relativePath ? relativePath + '/' : '')}"$name"
    printf '%s\\000%s\\000%s\\000' "$name" "$relative" "$kind"
    ${
      details
        ? `meta=$(stat -c '%s %Y' "$item" 2>/dev/null || stat -f '%z %m' "$item" || echo '0 0')
    printf '%s\\000' "$meta"`
        : ''
    }
    count=$((count + 1))
  done
  [ "$truncated" -eq 0 ] || break
done
printf 'AIDESK_END\\000%s\\000' "$truncated"
`
    : operation === 'read'
      ? `
file=${quoteShell(filename)}
if [ -L "$file" ] || [ ! -f "$file" ]; then printf '此路径不是普通文件，或是符号链接。\\n' >&2; exit 1; fi
size=$(wc -c < "$file" | tr -d ' ')
printf 'AIDESK_FILE_V1\\n%s\\n' "$size"
head -c ${PREVIEW_LIMIT} "$file" | base64
`
      : `
name=${quoteShell(name!)}
if [ -e "./$name" ] || [ -L "./$name" ]; then printf '同名文件或文件夹已存在。\\n' >&2; exit 1; fi
${operation === 'createFile' ? '(set -C; : > "./$name")' : 'mkdir "./$name"'}
printf 'AIDESK_CREATED_V1\\000%s\\000%s\\000%s\\000' "$name" ${quoteShell(relativePath ? relativePath + '/' : '')}"$name" '${operation === 'createFile' ? 'file' : 'directory'}'
`
}
`
}
export function parseProjectListing(platform: RemotePlatform, stdout: string): ProjectListing {
  let listing: ProjectListing
  if (platform === 'windows') listing = JSON.parse(stdout.replace(/^\uFEFF/, '').trim())
  else {
    const parts = stdout.split('\0')
    const width = parts[0] === 'AIDESK_TREE_V2' ? 4 : 3
    if (
      (width === 3 && parts[0] !== 'AIDESK_TREE_V1') ||
      parts.at(-1) !== '' ||
      parts.at(-3) !== 'AIDESK_END' ||
      (parts.length - 4) % width !== 0
    )
      throw Error('无法识别远程项目文件列表。')
    const entries: ProjectEntry[] = []
    for (let i = 1; i < parts.length - 3; i += width)
      entries.push({
        ...(width === 4
          ? {
              size: Number(parts[i + 3].split(' ')[0]),
              modified: Number(parts[i + 3].split(' ')[1]) * 1000
            }
          : {}),
        name: parts[i],
        relativePath: parts[i + 1],
        kind: parts[i + 2] as ProjectEntry['kind']
      })
    listing = { entries, truncated: parts.at(-2) === '1' }
  }
  if (!Array.isArray(listing.entries) || typeof listing.truncated !== 'boolean')
    throw Error('远程项目文件数据无效。')
  for (const entry of listing.entries) {
    validateRelativePath(entry.relativePath)
    if (typeof entry.name !== 'string' || !['directory', 'file', 'symlink'].includes(entry.kind))
      throw Error('远程项目文件数据无效。')
  }
  listing.entries.sort(
    (a, b) =>
      Number(b.kind === 'directory') - Number(a.kind === 'directory') ||
      a.name.localeCompare(b.name)
  )
  return listing
}
export function parseProjectFile(platform: RemotePlatform, stdout: string): ProjectFile {
  let size: number, base64: string
  if (platform === 'windows') ({ size, base64 } = JSON.parse(stdout.replace(/^\uFEFF/, '').trim()))
  else {
    const lines = stdout.split('\n')
    if (lines[0] !== 'AIDESK_FILE_V1') throw Error('无法识别远程文件内容。')
    size = Number(lines[1])
    base64 = lines.slice(2).join('').trim()
  }
  if (
    !Number.isSafeInteger(size) ||
    size < 0 ||
    typeof base64 !== 'string' ||
    !/^[a-zA-Z0-9+/=\r\n]*$/.test(base64)
  )
    throw Error('远程文件数据无效。')
  const bytes = Buffer.from(base64, 'base64')
  if (bytes.length > PREVIEW_LIMIT || bytes.length > size) throw Error('远程文件超过预览大小限制。')
  return decodeProjectFile(bytes, size)
}

export function parseCreatedEntry(platform: RemotePlatform, stdout: string): ProjectEntry {
  let entry: ProjectEntry
  if (platform === 'windows') entry = JSON.parse(stdout.replace(/^\uFEFF/, '').trim())
  else {
    const parts = stdout.split('\0')
    if (parts[0] !== 'AIDESK_CREATED_V1' || parts.length !== 5 || parts[4] !== '')
      throw Error('无法识别远程新建结果。')
    entry = { name: parts[1], relativePath: parts[2], kind: parts[3] as ProjectEntry['kind'] }
  }
  validateRelativePath(entry.relativePath)
  validateProjectEntryName(entry.name, platform === 'windows')
  if (!['file', 'directory'].includes(entry.kind)) throw Error('远程新建结果无效。')
  return entry
}
