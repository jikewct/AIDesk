import assert from 'node:assert/strict'
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync
} from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  installedRelease,
  downloadUpdate,
  verifyDownload,
  releaseTarget
} from '../../aidesk-desktop/src/main/releases.ts'
import { stageMacUpdate } from '../../aidesk-desktop/src/main/mac-update.ts'
import { startDeviceServer } from '../aidesk-runtime/device-server.mjs'

assert.equal(process.platform, 'darwin')
const output = resolve(process.env.AIDESK_DIST_DIR || 'dist', releaseTarget)
const config = installedRelease(join(output, 'AIDesk.app/Contents/Resources'))
assert.equal(config?.test, true, '请用 AIDESK_INSTALLER_TEST=1 构建隔离 DMG')
const root = mkdtempSync(join(tmpdir(), 'aidesk-update-'))
const app = join(root, '更新 测试.app')
const data = join(root, 'host')
const profile = join(root, 'profile')
const exe = join(app, 'Contents/MacOS/AIDesk')
const runtime = join(app, 'Contents/Resources/runtime/aidesk-runtime')
const device = await startDeviceServer()
const file = 'AIDeskTest-' + config.version + '-' + releaseTarget + '.dmg'
const manifest = 'latest-' + releaseTarget + '.json'
const server = createServer((req, res) => {
  if (req.url === '/latest/download/' + manifest)
    return createReadStream(join(output, manifest)).pipe(res)
  if (req.url === '/download/v' + config.version + '/' + file)
    return createReadStream(join(output, file)).pipe(res)
  res.writeHead(404).end()
}).listen(0, '127.0.0.1')
await once(server, 'listening')
const env = {
  ...process.env,
  AIDESK_DATA_DIR: data,
  AIDESK_SERVER_URL: device.url,
  AIDESK_TEST_SECONDARY_DISPLAY: '1',
  AIDESK_TEST_FEED: 'http://127.0.0.1:' + server.address().port + '/'
}
async function waitFor(check) {
  for (let i = 0; i < 160; i++) {
    if (check()) return
    await delay(250)
  }
  throw Error('等待更新或重启超时')
}
try {
  mkdirSync(app)
  mkdirSync(data)
  mkdirSync(profile)
  writeFileSync(join(data, 'settings.txt'), 'public_relays=0\nlan_visible=0\n')
  writeFileSync(join(profile, 'marker'), 'keep')
  // 旧版仅模拟版本与安装目录，下载、验签、挂载、替换和新版启动均走实际流程。
  const current = { ...config, version: '0.0.0' }
  const update = await downloadUpdate(current, join(root, 'downloads'), env.AIDESK_TEST_FEED)
  assert.equal(update?.version, config.version)
  await verifyDownload(update)
  const work = await stageMacUpdate(app, current, update)
  execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      "import {launchMacUpdate} from './aidesk-desktop/src/main/mac-update.ts';await launchMacUpdate(...process.argv.slice(1))",
      app,
      work,
      profile
    ],
    { env }
  )
  await waitFor(() => !existsSync(work) && existsSync(exe))
  await waitFor(
    () =>
      existsSync(join(data, 'node-ipc.json')) &&
      spawnSync(runtime, ['host-info'], { env, timeout: 3000 }).status === 0
  )
  assert.equal(readFileSync(join(profile, 'marker'), 'utf8'), 'keep')
  assert.deepEqual(installedRelease(join(app, 'Contents/Resources')), config)
  console.log('Mac update passed: signed download, DMG, replacement, relaunch, Host, profile')
} finally {
  server.close()
  device.close()
  if (existsSync(exe)) {
    spawnSync(exe, ['--user-data-dir=' + profile, '--quit'], { env, timeout: 10000 })
    await waitFor(() => !existsSync(join(data, 'node-ipc.json')))
  }
  rmSync(root, { recursive: true, force: true })
}
