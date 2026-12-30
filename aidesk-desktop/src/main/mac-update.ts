import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstat, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { installedRelease, type Release } from './releases'

const run = promisify(execFile)

// 映像仅作只读来源。先在应用所在卷完成复制和验签，失败时继续运行当前版本。
export async function stageMacUpdate(
  appPath: string,
  current: Release,
  update: { path: string; version: string }
) {
  if (!appPath.endsWith('.app') || !(await lstat(appPath)).isDirectory())
    throw Error('无效的应用目录')
  const work = await mkdtemp(join(dirname(appPath), '.aidesk-update-'))
  const mount = join(work, 'image')
  const staged = join(work, 'new.app')
  let mounted = false
  try {
    await mkdir(mount)
    await run('/usr/bin/hdiutil', [
      'attach',
      '-readonly',
      '-nobrowse',
      '-noautoopen',
      '-mountpoint',
      mount,
      update.path
    ])
    mounted = true
    const source = join(mount, 'AIDesk.app')
    if (!(await lstat(source)).isDirectory()) throw Error('无效的安装映像')
    await run('/usr/bin/ditto', [source, staged])
    await run('/usr/bin/hdiutil', ['detach', mount])
    mounted = false
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', staged])
    const next = installedRelease(join(staged, 'Contents/Resources'))
    if (
      !next ||
      next.version !== update.version ||
      next.test !== current.test ||
      next.publicKey !== current.publicKey
    )
      throw Error('更新版本或发布密钥不匹配')
    for (const [key, value] of [
      ['CFBundleIdentifier', 'com.aidesk.desktop'],
      ['CFBundleShortVersionString', update.version]
    ]) {
      const { stdout } = await run('/usr/bin/plutil', [
        '-extract',
        key,
        'raw',
        '-o',
        '-',
        join(staged, 'Contents/Info.plist')
      ])
      if (stdout.trim() !== value) throw Error('应用标识或版本不匹配')
    }
    return work
  } catch (error) {
    if (mounted) await run('/usr/bin/hdiutil', ['detach', mount])
    await rm(work, { recursive: true, force: true })
    throw error
  }
}

// 路径均通过位置参数传递。等待桌面端及其 Host 退出，替换或重新打开失败时恢复旧应用。
const replace = `
set -eu
pid=$1
app=$2
work=$3
shift 3
for i in {1..750}; do
  if ! kill -0 "$pid" 2>/dev/null; then
    /bin/mv "$app" "$work/old.app" || exit 1
    if /bin/mv "$work/new.app" "$app"; then
      if /usr/bin/open -n "$app" "$@"; then
        /bin/rm -r "$work"
        exit 0
      fi
      /bin/mv "$app" "$work/new.app"
    fi
    /bin/mv "$work/old.app" "$app"
    /usr/bin/open -n "$app" "$@"
    exit 1
  fi
  /bin/sleep 0.1
done
exit 1
`
export async function launchMacUpdate(appPath: string, work: string, profile: string) {
  // 显式保留自定义数据目录和账号服务，避免更新后误用默认身份。
  const args: string[] = []
  for (const key of [
    'AIDESK_DATA_DIR',
    'AIDESK_SERVER_URL',
    'AIDESK_TEST_SECONDARY_DISPLAY',
    'AIDESK_TEST_FEED'
  ]) {
    if (process.env[key]) args.push('--env', key + '=' + process.env[key])
  }
  args.push('--args', '--user-data-dir=' + profile)
  const child = spawn(
    '/bin/bash',
    ['-c', replace, 'aidesk-update', String(process.pid), appPath, work, ...args],
    { cwd: '/', detached: true, stdio: 'ignore' }
  )
  await once(child, 'spawn')
  child.unref()
}
