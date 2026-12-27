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
    const remote = new RuntimeDevice('0123456789', dir, file, async () => {})
    const script = "echo 'a b'\nexit 3"
    const result = await remote.exec(script, { cwd: dir, shell: 'cmd' })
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
