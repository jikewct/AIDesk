import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  symlink,
  readdir,
  utimes,
  readFile,
  stat
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DesktopLog, logId, turnId, errorCode, timestamp } from '../src/main/logging'

test('local timestamps preserve the instant and identifiers are safe', () => {
  const date = new Date('2026-12-28T01:23:46.553Z')
  assert.equal(Date.parse(timestamp(date)), date.getTime())
  assert.match(timestamp(date), /[+-]\d\d:\d\d$/)
  assert.equal(logId('abc'), 'ba7816bf8f01cfea')
  assert.equal(turnId('private'), undefined)
  assert.equal(errorCode({ code: 'private' }), 'unknown')
})

test('Desktop rotates by size, expires only managed files and drains on shutdown', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'aidesk-log-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'logs')
  await mkdir(dir)
  const old = new Date(Date.now() - 8 * 86400000)
  const name = timestamp(old).slice(0, 10) + '.' + old.getTime() + '000000.jsonl'
  await writeFile(join(dir, 'desktop.' + name), 'expired')
  await writeFile(join(dir, 'runtime.' + name), 'unrelated')
  const active = join(dir, 'desktop.log')
  const yesterday = new Date(Date.now() - 86400000)
  await writeFile(join(dir, 'desktop.log.1'), 'expired')
  await utimes(active + '.1', old, old)
  for (let n = 0; n < 2; n++) {
    const sink = new DesktopLog(root)
    sink.write('desktop.started', { n })
    await sink.close()
  }
  const lines = (await readFile(active, 'utf8')).trim().split('\n')
  assert.deepEqual(
    lines.map((line) => JSON.parse(line).fields.n),
    [0, 1]
  )
  assert.equal(JSON.parse(lines[0]).fields.pid, process.pid)
  assert.deepEqual((await readdir(dir)).sort(), ['desktop.log', 'runtime.' + name])
  await utimes(active, yesterday, yesterday)
  const next = new DesktopLog(root)
  next.write('desktop.started')
  await next.close()
  assert.equal((await readFile(active + '.1', 'utf8')).trim(), lines.join('\n'))
  const sink = new DesktopLog(root, 240)
  for (let n = 0; n < 10; n++) sink.write('file.created', { n })
  await sink.close()
  assert.equal(await readFile(join(dir, 'runtime.' + name), 'utf8'), 'unrelated')
  const files = (await readdir(dir)).filter((f) => f.startsWith('desktop.')).sort()
  assert.equal(files.length, 8)
  for (const [i, f] of files.entries()) {
    assert.equal(f, i === 0 ? 'desktop.log' : 'desktop.log.' + i)
    const path = join(dir, f)
    if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o077, 0)
    const event = JSON.parse(await readFile(path, 'utf8'))
    assert.equal(event.fields.n, 9 - i)
  }
})
test('Desktop refuses a symlinked log directory without failing business operations', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'aidesk-log-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'other'))
  await symlink(join(root, 'other'), join(root, 'logs'), 'junction')
  const sink = new DesktopLog(root)
  sink.write('desktop.started')
  await sink.close()
  assert.deepEqual(await readdir(join(root, 'other')), [])
})
