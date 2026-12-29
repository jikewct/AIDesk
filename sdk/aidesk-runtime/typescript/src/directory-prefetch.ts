import { posix, win32 } from 'node:path'
import { quoteShell, validRemotePath, type RemotePlatform } from './directories.js'
import { validateProjectEntryName, type ProjectEntry } from './file-types.js'

type Child = Pick<ProjectEntry, 'name' | 'kind'>
type Snapshot = { relative: string; entries: Child[] }
const directoryLimit = 48
const entryLimit = 2000
const perDirectory = 250

// 后台一次按广度读取两层。只缓存完整列表，不读取文件内容或逐项执行 stat。
export function prefetchScript(platform: RemotePlatform, root: string, showHidden: boolean) {
  validRemotePath(root, platform)
  if (platform === 'windows')
    return `
$ErrorActionPreference = 'Stop'
$root = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(root).toString('base64')}'))
$queue = [Collections.Queue]::new()
$queue.Enqueue(@{ path=$root; relative=''; depth=0 })
$left = ${entryLimit}
$available = ${directoryLimit}
$result = while ($queue.Count -and $left -gt 0) {
  $dir = $queue.Dequeue()
  try {
    $info = Get-Item -LiteralPath $dir.path -Force
    if (-not $info.PSIsContainer -or ($info.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
    $items = @(Get-ChildItem -LiteralPath $info.FullName -Force ${showHidden ? '' : "| Where-Object { -not $_.Name.StartsWith('.') -and -not ($_.Attributes -band [IO.FileAttributes]::Hidden) }"} | Select-Object -First ${perDirectory + 1})
    $entries = @(foreach ($item in $items) {
      $kind = 'file'
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { $kind = 'symlink' }
      elseif ($item.PSIsContainer) {
        $kind = 'directory'
        if ($dir.depth -lt 2 -and $available -gt 0) {
          $relative = ($dir.relative + '/' + $item.Name).TrimStart('/')
          $queue.Enqueue(@{ path=$item.FullName; relative=$relative; depth=($dir.depth+1) })
          $available--
        }
      }
      @{ name=$item.Name; kind=$kind }
    })
    if ($dir.depth -gt 0 -and $items.Count -le ${perDirectory} -and $items.Count -le $left) {
      $left -= $items.Count
      @{ relative=$dir.relative; entries=$entries }
    }
  } catch { continue }
}
ConvertTo-Json -InputObject @($result) -Depth 5 -Compress
`
  return `
set -eu
cd -P ${quoteShell(root)}
set -- .
available=${directoryLimit}
left=${entryLimit}
while [ "$#" -gt 0 ] && [ "$left" -gt 0 ]; do
  dir=$1
  shift
  [ ! -L "$dir" ] && [ -d "$dir" ] && [ -r "$dir" ] && [ -x "$dir" ] || continue
  count=0
  if [ "$dir" != . ]; then printf 'start\\000%s\\000' "\${dir#./}"; fi
  for item in "$dir"/* ${showHidden ? '"$dir"/.[!.]* "$dir"/..?*' : ''}; do
    if [ -L "$item" ]; then kind=symlink
    elif [ -d "$item" ]; then
      kind=directory
      case "$dir" in
        ./*/*) ;;
        *) if [ "$available" -gt 0 ]; then set -- "$@" "$item"; available=$((available-1)); fi ;;
      esac
    elif [ -f "$item" ]; then kind=file
    else continue; fi
    if [ "$dir" = . ]; then
      [ "$available" -gt 0 ] || break
      continue
    fi
    count=$((count+1))
    [ "$count" -le ${perDirectory} ] && [ "$left" -gt 0 ] || break
    printf '%s\\000%s\\000' "$kind" "\${item##*/}"
    left=$((left-1))
  done
  if [ "$dir" != . ]; then printf 'end\\000%s\\000' "$count"; fi
done
`
}

export function parsePrefetch(platform: RemotePlatform, root: string, stdout: string) {
  const snapshots: Snapshot[] = []
  if (platform === 'windows') {
    const data = JSON.parse(stdout.replace(/^\uFEFF/, '').trim())
    if (!Array.isArray(data)) throw Error('远端目录预加载结果无效')
    snapshots.push(...data.slice(0, directoryLimit))
  } else {
    const fields = stdout.split('\0')
    let current: Snapshot | undefined
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const kind = fields[i],
        value = fields[i + 1]
      if (kind === 'start') current = { relative: value, entries: [] }
      else if (kind === 'end') {
        if (current && current.entries.length === Number(value)) snapshots.push(current)
        current = undefined
      } else if (current && (kind === 'file' || kind === 'directory' || kind === 'symlink'))
        current.entries.push({ name: value, kind })
    }
  }
  const windows = platform === 'windows'
  const paths = windows ? win32 : posix
  let remaining = entryLimit
  return snapshots.slice(0, directoryLimit).map(({ relative, entries }) => {
    const parts = relative.split('/')
    if (
      parts.length > 2 ||
      !Array.isArray(entries) ||
      entries.length > perDirectory ||
      entries.length > remaining
    )
      throw Error('远端目录预加载超出范围')
    for (const name of parts) validateProjectEntryName(name, windows)
    for (const entry of entries) {
      validateProjectEntryName(entry.name, windows)
      if (!['directory', 'file', 'symlink'].includes(entry.kind)) throw Error('远端文件类型无效')
    }
    remaining -= entries.length
    return { path: paths.join(root, ...parts), entries, truncated: false }
  })
}
