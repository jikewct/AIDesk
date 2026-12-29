import { validRemotePath, quoteShell, type RemotePlatform } from './directories.js'
const ps = (s: string) =>
  "[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" +
  Buffer.from(s).toString('base64') +
  "'))"
export type EntryAction = 'exists' | 'rename' | 'remove' | 'copy' | 'mkdir' | 'measure' | 'progress'
export function entryScript(
  platform: RemotePlatform,
  action: EntryAction,
  path: string,
  target?: string
) {
  validRemotePath(path, platform)
  if (target !== undefined) validRemotePath(target, platform)
  if ((action === 'rename' || action === 'copy') && !target) throw Error('缺少目标路径')
  const windows = {
    progress: `$root=Get-Item -LiteralPath $a -Force
if ($root.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "不支持复制链接" }
$items=if($root.PSIsContainer){Get-ChildItem -LiteralPath $a -Recurse -Force -File | Where-Object { -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) }}else{@($root)}
$result=@($items | ForEach-Object { @{ name=$_.FullName.Substring($a.TrimEnd('\\').Length).TrimStart('\\'); size=$_.Length } })
ConvertTo-Json -InputObject $result -Compress`,

    measure: `$root=Get-Item -LiteralPath $a -Force
$bytes=[long]0
$count=0
function Measure-Entry($item) {
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "不支持复制链接" }
  $script:count++
  if ($item.PSIsContainer) {
    Get-ChildItem -LiteralPath $item.FullName -Force | ForEach-Object { Measure-Entry $_ }
  } else { $script:bytes+=$item.Length }
}
Measure-Entry $root
"$bytes $count $($root.PSIsContainer)"`,
    exists: 'if(Test-Path -LiteralPath $a){ "yes" }',
    mkdir:
      'if(Test-Path -LiteralPath $a){throw "目标已存在"}; [void][IO.Directory]::CreateDirectory($a)',
    remove: 'Remove-Item -LiteralPath $a -Recurse -Force',
    rename:
      'if((Get-Item -LiteralPath $a -Force).PSIsContainer){[IO.Directory]::Move($a,$b)}else{[IO.File]::Move($a,$b)}',
    copy: 'if(Test-Path -LiteralPath $b){throw "目标已存在"}; Copy-Item -LiteralPath $a -Destination $b -Recurse -Force'
  }
  const unix = {
    progress: `cd "$a"
find . -type f -exec sh -c '
  for file do
    if [ "$(uname)" = Darwin ]; then size=$(stat -f %z "$file"); else size=$(stat -c %s "$file"); fi
    printf "%s\\000%s\\000" "\${file#./}" "$size"
  done
' sh {} +`,

    measure: `if [ "$(uname)" = Darwin ]; then
  sizes=$(find "$a" -type f -exec stat -f '%z' {} + -o -type d -exec printf '0\\n%.0s' {} + -o -print)
else
  sizes=$(find "$a" -type f -printf '%s\\n' -o -type d -printf '0\\n' -o -print)
fi
printf '%s\\n' "$sizes" | awk '/^[0-9]+$/ {n+=$1;next} {exit 1} END {printf "%.0f %d\\n", n, NR}'
if [ -d "$a" ]; then printf 'true'; else printf 'false'; fi`,
    exists: 'if [ -e "$a" ] || [ -L "$a" ]; then echo yes; fi',
    mkdir: 'mkdir -m 700 "$a"',
    remove: 'rm -rf "$a"',
    rename: 'mv -n "$a" "$b"; test ! -e "$a" && test ! -L "$a"',
    copy: 'test ! -e "$b"; cp -Rp "$a" "$b"'
  }
  return platform === 'windows'
    ? `$ErrorActionPreference='Stop'
$a=${ps(path)}
$b=${ps(target ?? '')}
${windows[action]}`
    : `set -eu
a=${quoteShell(path)}
b=${quoteShell(target ?? '')}
${unix[action]}`
}
