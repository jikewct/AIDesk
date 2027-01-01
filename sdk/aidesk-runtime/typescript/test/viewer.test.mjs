import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startViewer } from '@aidesk/runtime-sdk'

test(
  'selected desktop mode reaches the managed viewer and closing preserves stdin lifetime',
  { skip: process.platform === 'win32', timeout: 5000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'aidesk-viewer-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const executable = join(dir, 'viewer')
    await writeFile(
      executable,
      `#!/usr/bin/env node
const fs = require('node:fs')
fs.writeFileSync(${JSON.stringify(join(dir, 'argv.json'))}, JSON.stringify(process.argv.slice(2)))
for (const status of ['connecting', 'waiting', 'connected', 'first_frame', 'route', 'paused', 'resumed']) {
  console.log('@status ' + status)
}
process.stdin.resume()
process.stdin.on('end', () => process.exit(0))
`,
      { mode: 0o700 }
    )
    for (const resolution of ['1920x1080', undefined]) {
      const phases = []
      let viewer
      await new Promise((resolve, reject) => {
        viewer = startViewer(
          executable,
          dir,
          'a'.repeat(64),
          'Device name',
          (state, error) => {
            phases.push(state)
            if (state === 'connected' && phases.includes('paused')) viewer.close()
            if (state === 'closed') resolve()
            if (state === 'failed') reject(Error(error))
          },
          resolution
        )
        t.after(() => viewer.close())
      })
      const args = JSON.parse(await readFile(join(dir, 'argv.json'), 'utf8'))
      assert.deepEqual(args.slice(0, 2), ['__rc-view', '--managed'])
      if (resolution)
        assert.deepEqual(args.slice(-2), ['--desktop-resolution', resolution])
      else assert.ok(!args.includes('--desktop-resolution'))
      assert.deepEqual(phases, ['connecting', 'connecting', 'connected', 'paused', 'connected', 'closed'])
    }
    assert.throws(
      () =>
        startViewer(executable, dir, 'a'.repeat(64), 'test', () => {}, 'bad'),
      { code: 'invalid_params' }
    )
  }
)
