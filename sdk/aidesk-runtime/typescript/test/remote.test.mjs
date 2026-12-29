import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AIDeskClient } from '@aidesk/runtime-sdk'
import { RuntimeDevice } from '../out/remote.js'

test('remote requests require a ten-digit code and configured PTY', async () => {
  const client = new AIDeskClient()
  for (const code of [1234567890, 'abc', 'a'.repeat(64)])
    assert.throws(() => client.device(code), { code: 'invalid_params' })
  const device = client.device('0123456789')
  await assert.rejects(device.terminal.open({ cols: 80, rows: 24 }), {
    code: 'configuration_error'
  })
  await assert.rejects(device.exec(' '), { code: 'invalid_params' })
  device.dispose()
  await assert.rejects(device.exec('test'), { code: 'cancelled' })
})
test(
  'Runtime CLI preserves argv, stdin and nonzero results and rejects malformed JSON',
  { skip: process.platform === 'win32' },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'runtime cli-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const file = join(dir, 'runtime')
    await writeFile(
      file,
      `#!/usr/bin/env node
const script=require('node:fs').readFileSync(0,'utf8')
if(script==='malformed')console.log('bad')
else console.log(JSON.stringify({exit_code:3,timed_out:false,duration_ms:1,stdout:script,stderr:JSON.stringify(process.argv.slice(2)),truncated:false}))
process.exitCode=3
`,
      { mode: 0o700 }
    )
    const events = []
    const remote = new RuntimeDevice(
      '0123456789',
      dir,
      file,
      async () => {},
      undefined,
      (e) => events.push(e)
    )
    const script = "echo 'a b'\nexit 3"
    const result = await remote.exec(script, { cwd: dir, shell: 'cmd' })
    assert.deepEqual(
      events.map((e) => e.event),
      ['exec.started', 'exec.failed']
    )
    assert.equal(events[0].requestId, events[1].requestId)
    assert.equal(events[1].exitCode, 3)
    for (const value of [dir, '0123456789', 'echo'])
      assert.ok(!JSON.stringify(events).includes(value))
    assert.equal(result.exitCode, 3)
    assert.equal(result.stdout, script)
    const args = JSON.parse(result.stderr)
    assert.deepEqual(args.slice(0, 8), [
      '--data-dir',
      dir,
      'exec',
      '0123456789',
      '--stdin',
      '--json',
      '--shell',
      'cmd'
    ])
    assert.deepEqual(args.slice(-2), ['--cwd', dir])
    await assert.rejects(remote.exec('malformed'), { code: 'invalid_response' })
  }
)

test(
  'cp passes exactly one device code and keeps both paths literal',
  { skip: process.platform === 'win32' },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'runtime-copy-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const file = join(dir, 'runtime')
    const log = join(dir, 'argv')
    await writeFile(
      file,
      `#!/usr/bin/env node
const args=process.argv.slice(2)
if(args[2]==='exec')console.log(JSON.stringify({exit_code:0,timed_out:false,duration_ms:1,stdout:'AIDESK_PLATFORM_%OS%',stderr:'',truncated:false}))
else require('node:fs').appendFileSync(${JSON.stringify(log)},JSON.stringify(args)+'\\n')
`,
      { mode: 0o700 }
    )
    const device = new RuntimeDevice('0123456789', dir, file, async () => {})
    const local = join(dir, 'a $ b')
    const remote = "/tmp/a ' b"
    const signal = new AbortController().signal
    await device.copyPath(local, remote, true, signal)
    await device.copyPath(local, remote, false, signal)
    const { readFile } = await import('node:fs/promises')
    const peer = '0123456789:' + remote
    assert.deepEqual(
      (await readFile(log, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
      [
        ['--data-dir', dir, 'cp', local, peer],
        ['--data-dir', dir, 'cp', peer, local]
      ]
    )
    device.dispose()
    await assert.rejects(device.copyPath(local, remote, true, signal))
  }
)
