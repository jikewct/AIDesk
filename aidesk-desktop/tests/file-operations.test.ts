import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir, writeFile, readFile, readdir, cp, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RuntimeDevice } from '@aidesk/runtime-sdk'
import { device, transfer, type Conflict } from '../src/main/file-operations'
import { crumbs, supported, type Transfer } from '../src/shared/browser'

test('跨平台路径和传输范围', () => {
  assert.deepEqual(
    crumbs('C:\\Users\\王').map((c) => c.path),
    ['C:\\', 'C:\\Users', 'C:\\Users\\王']
  )
  assert.deepEqual(
    crumbs('/Users/a').map((c) => c.path),
    ['/', '/Users', '/Users/a']
  )
  assert(!supported('a', 'b'))
  assert(supported('a', 'local') && supported('local', 'b') && supported('a', 'a'))
})
test('目录递归复制、同名选择、取消、移动和路径保护', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'entries-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  const dest = join(path, 'dest')
  await mkdir(dest)
  const source = { machineId: 'local', path, name: 'src' }
  const target = { machineId: 'local', path: dest }
  await mkdir(join(path, 'src'))
  await writeFile(join(path, 'src', 'a'), 'hello')
  const job: Transfer = { id: 'test', state: '传输中', bytes: 0, move: false, source, target }
  const run = (j = job, c: Conflict = 'skip', signal = new AbortController().signal) =>
    transfer(
      { ...j },
      () => undefined,
      signal,
      async () => c,
      () => {}
    )
  await run()
  const read = (dir = 'src') => readFile(join(dest, dir, 'a'), 'utf8')
  assert.equal(await read(), 'hello')
  await writeFile(join(path, 'src', 'a'), 'updated')
  await run()
  assert.equal(await read(), 'hello')
  await run(job, 'both')
  assert.equal(await read('src (2)'), 'updated')
  await run(job, 'replace')
  assert.equal(await read(), 'updated')
  await assert.rejects(run({ ...job, target: { ...target, path } }), /自身/)
  await assert.rejects(run({ ...job, target: { ...target, path: join(path, 'src') } }), /自身/)
  await assert.rejects(
    run({ ...job, source: { ...source, machineId: 'a' }, target: { ...target, machineId: 'b' } }),
    /远端/
  )
  await assert.rejects(run(job, 'replace', AbortSignal.abort()))
  assert.throws(() => device(target, () => undefined).child('../escape'))
  await run({ ...job, move: true }, 'replace')
  assert.deepEqual(await readdir(path), ['dest'])
  assert.equal(await read(), 'updated')
})
test('本机和远端按方向调用 Runtime，出错不覆盖', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'entries-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  const dest = join(path, 'dest')
  await mkdir(dest)
  const source = { machineId: 'local', path, name: 'file' }
  const target = { machineId: 'remote', path: dest }
  await writeFile(join(path, 'file'), 'abc')
  let paused = false
  const calls: boolean[] = []
  const remote = {
    files: {
      measure: async (path: string) => ({ bytes: (await stat(path)).size, count: 1 }),
      entry: async (action: string, a: string, b?: string) => {
        const d = device({ machineId: 'local', path }, () => undefined)
        if (action === 'mkdir') return mkdir(a)
        if (action === 'rename') return d.rename(a, b!)
        if (action === 'remove') return d.remove(a)
        return d.exists(a)
      }
    },
    copyPath: async (local: string, peer: string, upload: boolean) => {
      calls.push(upload)
      if (calls.length === 3) throw Error('断开')
      await cp(upload ? local : peer, upload ? peer : local)
      if (calls.length === 1) paused = true
    }
  } as unknown as RuntimeDevice
  const job: Transfer = { id: 'test', state: '传输中', bytes: 0, move: false, source, target }
  const run = (j: Transfer) =>
    transfer(
      j,
      () => {
        if (!paused) return remote
        paused = false
        return undefined
      },
      new AbortController().signal,
      async () => 'replace',
      () => {}
    )
  await run(job)
  assert.equal(paused, false)
  await run({ ...job, source: { ...target, name: 'file' }, target: source })
  await writeFile(join(path, 'file'), 'new')
  await assert.rejects(run(job), /断开/)
  assert.equal(await readFile(join(dest, 'file'), 'utf8'), 'abc')
  assert.deepEqual(await readdir(dest), ['file'])
  assert.deepEqual(calls, [true, false, true])
})
