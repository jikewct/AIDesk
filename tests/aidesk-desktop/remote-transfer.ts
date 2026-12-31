// 由 remote_flow 提供三台独立 Host，覆盖 Desktop 主进程到真实目标目录的完整调用链。
import assert from 'node:assert/strict'
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { AIDeskClient } from '@aidesk/runtime-sdk'
import { transfer } from '../../aidesk-desktop/src/main/file-operations'
import type { Transfer } from '../../aidesk-desktop/src/shared/browser'

async function run() {
  const [dataDir, executable, source, target, sourceId, targetId] = process.argv.slice(2)
  assert.ok(targetId && sourceId && dataDir)
  const client = new AIDeskClient({ dataDir, executable, autoStart: false })
  await client.connect()
  const devices = new Map([
    [sourceId, client.device('0123456789', sourceId)],
    [targetId, client.device('0123456787', targetId)]
  ])
  const job: Transfer = {
    source: { machineId: sourceId, path: source, name: '资料' },
    target: { machineId: targetId, path: target },
    id: 'test',
    move: false,
    state: '传输中',
    bytes: 0
  }
  await mkdir(join(target, '资料'))
  await writeFile(join(target, '资料', 'old'), 'previous')
  await transfer(
    job,
    (id) => devices.get(id),
    new AbortController().signal,
    async () => 'replace',
    () => {}
  )
  assert.equal(job.connection, 'direct')
  assert.equal(job.bytes, 65543)
  assert.deepEqual(await readFile(join(target, '资料', '子目录', 'data')), Buffer.alloc(65536, 42))
  assert.equal(await readFile(join(source, '资料', 'skip.log'), 'utf8'), 'exclude')
  assert.deepEqual(await readdir(target), ['资料'])
  client.disconnect()
}
run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
