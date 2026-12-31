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
  assert(supported('a', 'b'))
  assert(!supported('a', 'b', true))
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
    run({
      ...job,
      move: true,
      source: { ...source, machineId: 'a' },
      target: { ...target, machineId: 'b' }
    }),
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

test('远端互传在源端启动，校验后提交，失败及取消保护原件，重试生成新任务', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'remote-copy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'target')
  await mkdir(dir)
  await writeFile(join(root, 'data'), 'new')
  await writeFile(join(dir, 'data'), 'old')
  const job: Transfer = {
    id: 'job',
    state: '传输中',
    move: false,
    bytes: 0,
    source: { machineId: 'a', path: root, name: 'data' },
    target: { machineId: 'b', path: dir }
  }
  const ids = new Set<string>()
  let mode = 'fail'
  let controller = new AbortController()
  const local = device({ machineId: 'local', path: dir }, () => undefined)
  const files = {
    measure: async (path: string) => ({ bytes: (await stat(path)).size, count: 1 }),
    entry: async (action: string, a: string, b: string) => {
      if (action === 'mkdir') return mkdir(a)
      if (action === 'rename') return local.rename(a, b)
      if (action === 'remove') return local.remove(a)
      return local.exists(a)
    }
  }
  const source = {
    files,
    code: '0123456789',
    transfers: {
      start: async ({
        taskId,
        sourcePath,
        targetDeviceCode,
        targetPath
      }: Record<string, string>) => {
        assert(!ids.has(taskId))
        ids.add(taskId)
        assert.equal(sourcePath, join(root, 'data'))
        assert.equal(targetDeviceCode, '0123456787')
        assert.equal(targetPath.split(/[\\/]/).at(-1), 'payload')
        await cp(sourcePath, targetPath)
        if (mode === 'cancel') controller.abort()
        if (mode === 'bad') await writeFile(targetPath, 'x')
        return {
          state: mode === 'fail' ? 'failed' : mode === 'cancel' ? 'transferring' : 'completed',
          error: '传输中断',
          transferredBytes: 3,
          connection: 'direct'
        }
      },
      cancel: async (id: string) => {
        assert(ids.has(id))
        return { state: 'cancelled', transferredBytes: 1 }
      }
    }
  } as unknown as RuntimeDevice
  const target = { files, code: '0123456787' } as unknown as RuntimeDevice
  const run = (choice: Conflict) =>
    transfer(
      { ...job },
      (id) => (id === 'a' ? source : target),
      controller.signal,
      async () => choice,
      () => {}
    )
  await run('skip')
  assert.equal(ids.size, 0)
  await assert.rejects(run('replace'), /传输中断/)
  mode = 'bad'
  await assert.rejects(run('replace'), /文件数量/)
  mode = 'cancel'
  await assert.rejects(run('replace'), /取消/)
  assert.deepEqual(await readdir(dir), ['data'])
  assert.equal(await readFile(join(dir, 'data'), 'utf8'), 'old')
  controller = new AbortController()
  mode = 'ok'
  await run('both')
  assert.equal(await readFile(join(dir, 'data (2)'), 'utf8'), 'new')
  await run('replace')
  assert.equal(await readFile(join(dir, 'data'), 'utf8'), 'new')
  assert.equal(await readFile(join(root, 'data'), 'utf8'), 'new')
  assert.equal(ids.size, 5)
})
