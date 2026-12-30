import { startDeviceServer } from '../aidesk-runtime/device-server.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { AIDeskClient } from '@aidesk/runtime-sdk'
import { runDev } from '../../aidesk-desktop/scripts/dev.mjs'

const executable = process.env.AIDESK_RUNTIME_BIN
async function workspace(t) {
  const server = await startDeviceServer()
  t.after(server.close)
  const data = mkdtempSync(join(tmpdir(), 'aidesk dev-'))
  t.after(() => rmSync(data, { recursive: true, force: true }))
  return { ...process.env, AIDESK_DATA_DIR: data, AIDESK_SERVER_URL: server.url, RUST_LOG: 'info' }
}
const checkUI = [
  '-e',
  `
  const assert = require('node:assert/strict')
  assert.equal(process.env.AIDESK_MANAGED_HOST, '1')
  if (process.platform === 'win32') {
    const fs = require('node:fs')
    const runtime = process.env.AIDESK_RUNTIME_BIN
    assert.notEqual(runtime, process.env.TEST_BUILD_RUNTIME)
    assert.ok(fs.existsSync(runtime))
    fs.writeFileSync(require('node:path').join(process.env.AIDESK_DATA_DIR, 'dev-runtime.txt'), runtime)
  }
  assert.ok(require('node:fs').existsSync(require('node:path').join(process.env.AIDESK_DATA_DIR, 'node-ipc.json')))
`
]

test(
  'dev protects a running Host, explicit takeover preserves identity and stops on UI exit',
  { timeout: 45000 },
  async (t) => {
    const env = await workspace(t)
    env.TEST_BUILD_RUNTIME = executable
    const dataDir = env.AIDESK_DATA_DIR
    const client = new AIDeskClient({ dataDir, executable, server: env.AIDESK_SERVER_URL, autoStart: true })
    try {
      await client.connect()
      const descriptor = join(dataDir, 'node-ipc.json')
      const before = readFileSync(descriptor, 'utf8')
      const identity = readFileSync(join(dataDir, 'device.key'))
      await assert.rejects(runDev(env, false, checkUI), /--restart-host/)
      assert.ok(readFileSync(descriptor, 'utf8') === before)
      await runDev(env, true, checkUI)
      if (process.platform === 'win32') {
        const copy = readFileSync(join(dataDir, 'dev-runtime.txt'), 'utf8')
        assert.ok(!existsSync(copy))
        assert.ok(existsSync(executable))
      }
      assert.ok(!existsSync(descriptor))
      assert.ok(readFileSync(join(dataDir, 'device.key')).equals(identity))
      const events = readFileSync(join(dataDir, 'logs', 'desktop.log'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).fields)
      assert.deepEqual(
        events.map((e) => e.message),
        ['runtime.starting', 'runtime.stopping', 'runtime.stopped']
      )
      assert.equal(events.at(-1).exit_code, 0)
      assert.equal(events[0].host_pid, events.at(-1).host_pid)
      await assert.rejects(runDev(env, false, ['-e', 'process.exit(7)']), /Desktop exited: 7/)
      assert.ok(!existsSync(descriptor))
    } finally {
      await client.runtime.stop().catch(() => {})
      client.disconnect()
    }
  }
)

test('managed Host stops on supervisor pipe EOF', { timeout: 30000 }, async (t) => {
  const env = await workspace(t)
  const host = spawn(executable, ['host', '--managed'], { env, stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(() => {
    if (host.exitCode === null) host.kill('SIGKILL')
  })
  const done = once(host, 'exit')
  const lines = createInterface({ input: host.stdout })
  let ready = false
  for await (const line of lines) {
    if (line === '@host-ready') {
      ready = true
      host.stdin.end()
    }
  }
  assert.ok(ready)
  assert.equal((await done)[0], 0)
  assert.ok(!existsSync(join(env.AIDESK_DATA_DIR, 'node-ipc.json')))
})

test('dev detects a tray without Host IPC and leaves other data directories alone', { timeout: 30000 }, async (t) => {
  const env = await workspace(t)
  env.TEST_BUILD_RUNTIME = executable
  const trayModule = new URL('../../aidesk-desktop/src/main/runtime/tray-instance.ts', import.meta.url)
  const tray = async (dir) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { registerTray } from '${trayModule.href}'
      const close = registerTray(process.argv[1], () => { close(); process.exit(0) })
      console.log('ready')
      process.stdin.resume()
    `, dir], { stdio: ['pipe', 'pipe', 'inherit'] })
    t.after(async () => {
      if (child.exitCode === null) {
        child.stdin.end()
        await once(child, 'exit')
      }
    })
    const [ready] = await once(child.stdout, 'data')
    assert.equal(ready.toString().trim(), 'ready')
    return child
  }
  const other = await tray(join(env.AIDESK_DATA_DIR, 'other'))
  const owner = await tray(env.AIDESK_DATA_DIR)
  await assert.rejects(runDev(env, false, checkUI), /--restart-host/)
  assert.equal(owner.exitCode, null)
  await runDev(env, true, checkUI)
  assert.equal(owner.exitCode, 0)
  assert.equal(other.exitCode, null)
})
