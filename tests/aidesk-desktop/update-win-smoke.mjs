import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { downloadUpdate, installedRelease } from '../../aidesk-desktop/src/main/releases.ts'
import { buildInstaller } from '../../scripts/windows/installer.mjs'

assert.equal(process.platform, 'win32')
const output = resolve(process.env.AIDESK_DIST_DIR || 'dist', 'win-x64')
const manifest = JSON.parse(readFileSync(join(output, 'latest-win-x64.json'), 'utf8'))
const { version, product } = JSON.parse(manifest.payload)
assert.equal(product, 'AIDeskTest')
assert.match(version, /^\d{1,5}\.\d{1,5}\.\d{1,5}$/)
const setup = (v) => 'AIDeskTest-Setup-' + v + '-x64.exe'
const profile = join(process.env.APPDATA, 'AIDeskTest')
const programs = join(process.env.LOCALAPPDATA, 'Programs')
const installed = (v) => join(programs, 'AIDeskTest_' + v)
const runtimeDir = join(programs, 'AIDeskTest-Runtime')
const runtime = join(runtimeDir, 'aidesk-runtime.exe')
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const old = installed('0.0.0')
const next = installed(version)
const broken = installed('65535.65535.65535')
const registry = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AIDeskTest'
const journal = 'HKCU:\\Software\\AIDeskTest\\PendingUpdate'
const powershell = (command) =>
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8'
  }).trim()
const location = () =>
  powershell(
    `if(Test-Path -LiteralPath '${registry}') { (Get-ItemProperty -LiteralPath '${registry}').InstallLocation }`
  )
const shortcut = (folder) =>
  powershell(
    `$file=Join-Path ([Environment]::GetFolderPath('${folder}')) 'AIDeskTest.lnk'; if(Test-Path -LiteralPath $file){(New-Object -ComObject WScript.Shell).CreateShortcut($file).TargetPath}`
  )
for (const path of [profile, old, next, broken, runtimeDir])
  assert.ok(!existsSync(path), '已有测试数据，停止验收 ' + path)
assert.equal(powershell(`Test-Path -LiteralPath '${registry}'`), 'False')
assert.equal(powershell(`Test-Path -LiteralPath '${journal}'`), 'False')
assert.equal(
  powershell(
    String.raw`if (Test-Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce') { (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce').AIDeskTestRecovery }`
  ),
  ''
)
for (const folder of ['DesktopDirectory', 'Programs']) assert.equal(shortcut(folder), '')
const root = mkdtempSync(join(tmpdir(), 'aidesk-win-upgrade-'))
const env = { ...process.env, AIDESK_TEST_SECONDARY_DISPLAY: '1' }
delete env.AIDESK_TEST_FEED
delete env.AIDESK_ELECTRON_PROFILE
process.env.AIDESK_INSTALLER_TEST = '1'
delete process.env.AIDESK_UPDATE_KEY
const run = (exe, ...args) => {
  const result = spawnSync(exe, args, { env, timeout: 180000, stdio: 'ignore' })
  if (result.error) throw result.error
  return result.status
}
const waitHost = async (dir) => {
  assert.equal(digest(runtime), digest(join(dir, 'runtime', 'aidesk-runtime.exe')))
  for (let i = 0; i < 100; i++) {
    if (
      existsSync(join(profile, 'host', 'node-ipc.json')) &&
      run(runtime, '--data-dir', join(profile, 'host'), 'host-info') === 0
    ) {
      const active = powershell(
        `Get-Process -Name aidesk-runtime -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${runtime.replaceAll("'", "''")}' } | Select-Object -First 1 -ExpandProperty Path`
      )
      assert.equal(active.toLowerCase(), runtime.toLowerCase())
      return
    }
    await delay(300)
  }
  throw Error('未连接到隔离 Host')
}
function checkEntries(dir) {
  assert.equal(location().toLowerCase(), dir.toLowerCase())
  for (const folder of ['DesktopDirectory', 'Programs'])
    assert.equal(shortcut(folder).toLowerCase(), join(dir, 'AIDesk.exe').toLowerCase())
}
const server = createServer((req, res) => {
  if (req.url === '/latest/download/latest-win-x64.json')
    return createReadStream(join(output, 'latest-win-x64.json')).pipe(res)
  if (req.url === '/download/v' + version + '/' + setup(version))
    return createReadStream(join(output, setup(version))).pipe(res)
  res.writeHead(404).end()
})
try {
  // 同一测试密钥构造旧版本，正式版安装目录、服务和账号不参与测试。
  buildInstaller(join(output, 'AIDesk'), '0.0.0')
  assert.equal(run(join(output, setup('0.0.0')), '/S'), 0)
  checkEntries(old)
  const previous = installedRelease(join(old, 'resources'))
  assert.equal(previous?.test, true)
  mkdirSync(profile, { recursive: true })
  const marker = join(profile, 'keep.txt')
  writeFileSync(marker, 'user data')
  spawn(join(old, 'AIDesk.exe'), [], { env, stdio: 'ignore' }).unref()
  await waitHost(old)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const update = await downloadUpdate(
    previous,
    root,
    'http://127.0.0.1:' + server.address().port + '/'
  )
  assert.equal(update?.version, version)
  // 禁止删除旧目录中的一个文件，模拟加密软件占用。
  const sentinel = join(old, 'locked.txt')
  const holder = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '$file=[IO.File]::Open($env:LOCK_FILE,"Create","ReadWrite","None"); try { [Console]::WriteLine("locked"); [Console]::ReadLine() | Out-Null } finally { $file.Dispose() }'
    ],
    { env: { ...env, LOCK_FILE: sentinel }, stdio: ['pipe', 'pipe', 'inherit'] }
  )
  const closed = once(holder, 'exit')
  try {
    const locked = await Promise.race([once(holder.stdout, 'data'), closed.then(() => [])])
    assert.match(String(locked[0]), /locked/)
    assert.equal(run(update.path, '/S', '/UPDATE'), 0)
    assert.ok(existsSync(sentinel))
  } finally {
    holder.stdin.end('release\n')
    await closed
  }
  checkEntries(next)
  await waitHost(next)
  assert.equal(run(join(output, setup('0.0.0')), '/S', '/UPDATE'), 5)
  // 不能执行的测试主程序必须触发回滚，入口和用户数据保持不变。
  const bundle = join(root, 'invalid')
  mkdirSync(join(bundle, 'runtime'), { recursive: true })
  writeFileSync(join(bundle, 'AIDesk.exe'), 'invalid executable')
  writeFileSync(join(bundle, 'runtime', 'aidesk-runtime.exe'), 'invalid runtime')
  buildInstaller(bundle, '65535.65535.65535')
  assert.equal(run(join(root, setup('65535.65535.65535')), '/S', '/UPDATE'), 6)
  checkEntries(next)
  await waitHost(next)
  assert.equal(existsSync(join(broken, '.runtime-backup')), false)
  assert.equal(powershell(`Test-Path -LiteralPath '${journal}'`), 'False')
  // 模拟断电导致固定文件只写入了一部分，启动入口也已切换。
  assert.equal(run(join(next, 'AIDesk.exe'), '--quit'), 0)
  const backup = join(broken, '.runtime-backup')
  const expected = digest(runtime)
  for (let i = 0; i < 150; i++) {
    try {
      copyFileSync(runtime, backup)
      writeFileSync(runtime, 'partial write')
      break
    } catch (error) {
      if (i === 149) throw error
      await delay(300)
    }
  }
  powershell(`
    $ErrorActionPreference='Stop'
    $key=New-Item -Path '${journal}' -Force
    $previous=(Get-ItemProperty '${registry}').InstallLocation
    Set-ItemProperty $key.PSPath Directory $previous
    Set-ItemProperty $key.PSPath RuntimeHash '${expected}'
    Set-ItemProperty $key.PSPath Target '${broken.replaceAll("'", "''")}'
    Set-ItemProperty $key.PSPath Version '${version}'
    Set-ItemProperty $key.PSPath Shortcut '1'
    Set-ItemProperty $key.PSPath Login ''
    Set-ItemProperty '${registry}' DisplayVersion '65535.65535.65535'
    Set-ItemProperty '${registry}' InstallLocation '${broken.replaceAll("'", "''")}'
  `)
  // 两份副本均损坏时禁止写回。旧版随包文件恢复后可按原摘要修复。
  const bundled = join(next, 'runtime', 'aidesk-runtime.exe')
  const saved = join(root, 'original-runtime')
  copyFileSync(bundled, saved)
  writeFileSync(bundled, 'invalid bundled runtime')
  writeFileSync(backup, 'invalid backup')
  assert.equal(run(update.path, '/S', '/RECOVER'), 8)
  assert.equal(readFileSync(runtime, 'utf8'), 'partial write')
  assert.equal(powershell(`Test-Path -LiteralPath '${journal}'`), 'True')
  copyFileSync(saved, bundled)
  assert.equal(run(update.path, '/S', '/RECOVER'), 0)
  assert.equal(digest(runtime), expected)
  assert.equal(existsSync(backup), false)
  spawn(join(next, 'AIDesk.exe'), [], { env, stdio: 'ignore' }).unref()
  await waitHost(next)
  checkEntries(next)
  assert.equal(powershell(`Test-Path -LiteralPath '${journal}'`), 'False')
  assert.equal(powershell(`(Get-ItemProperty '${registry}').DisplayVersion`), version)
  assert.equal(readFileSync(marker, 'utf8'), 'user data')
  console.log(
    'Windows upgrade passed: signed feed, trial startup, shortcuts, Host, locked file, downgrade, rollback, recovery'
  )
} finally {
  server.close()
  const dir = location()
  if ([old, next, broken].some((path) => path.toLowerCase() === dir.toLowerCase())) {
    run(join(dir, 'AIDesk.exe'), '--quit')
    assert.equal(run(join(dir, 'Uninstall.exe'), '/S', '_?=' + dir), 0)
    assert.equal(existsSync(runtime), false)
  }
  for (const path of [old, next, broken, profile, root])
    rmSync(path, { force: true, recursive: true, maxRetries: 10, retryDelay: 300 })
}
