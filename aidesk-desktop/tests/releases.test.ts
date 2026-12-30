import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { downloadUpdate, readManifest, verifyDownload, releaseTarget } from '../src/main/releases'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const current = {
  test: true,
  version: '0.1.9',
  publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString()
}
const bytes = Buffer.from('test installer')
const file =
  releaseTarget === 'win-x64'
    ? 'AIDeskTest-Setup-0.1.10-x64.exe'
    : 'AIDeskTest-0.1.10-' + releaseTarget + '.dmg'
function manifest(extra = {}) {
  const payload = JSON.stringify({
    version: '0.1.10',
    file,
    product: 'AIDeskTest',
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    ...extra
  })
  return JSON.stringify({
    payload,
    signature: sign(null, Buffer.from(payload), privateKey).toString('base64')
  })
}

test('accept only signed newer releases for this product and exact filename', () => {
  assert.equal(readManifest(current, manifest())?.version, '0.1.10')
  for (const version of ['0.1.10', '0.2.0'])
    assert.equal(readManifest({ ...current, version }, manifest()), undefined)
  assert.throws(() => readManifest(current, manifest().replace('0.1.10', '0.1.11')))
  assert.throws(() => readManifest({ ...current, test: false }, manifest()))
  assert.throws(() => readManifest(current, manifest({ file: '../test.exe' })))
  assert.throws(() => readManifest(current, manifest({ size: 2 ** 32 })))
})

test('download checks bytes, reuses validated cache and rejects tampering', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'aidesk-release-'))
  let asset = bytes
  let downloads = 0
  const server = createServer((req, res) => {
    if (req.url === '/latest/download/latest-' + releaseTarget + '.json') return res.end(manifest())
    if (req.url === '/download/v0.1.10/' + file) {
      downloads++
      return res.end(asset)
    }
    res.writeHead(404).end()
  }).listen(0, '127.0.0.1')
  t.after(async () => {
    server.close()
    await rm(directory, { recursive: true, force: true })
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const feed = 'http://127.0.0.1:' + address.port + '/'
  await assert.rejects(downloadUpdate(current, directory, 'https://example.com/'))
  const update = await downloadUpdate(current, directory, feed)
  assert.ok(update)
  await downloadUpdate(current, directory, feed)
  assert.equal(downloads, 1)
  asset = Buffer.alloc(bytes.length)
  await writeFile(update.path, asset)
  await assert.rejects(verifyDownload(update))
  await assert.rejects(downloadUpdate(current, directory, feed))
  asset = bytes
  assert.deepEqual(await downloadUpdate(current, directory, feed), update)
})

test('release assets must match the OS and CPU architecture', () => {
  for (const target of ['mac-arm64', 'mac-x64', 'win-x64']) {
    const file =
      target === 'win-x64'
        ? 'AIDeskTest-Setup-0.1.10-x64.exe'
        : 'AIDeskTest-0.1.10-' + target + '.dmg'
    assert.equal(readManifest(current, manifest({ file }), target)?.file, file)
    for (const other of ['mac-arm64', 'mac-x64', 'win-x64'])
      if (other !== target) assert.throws(() => readManifest(current, manifest({ file }), other))
  }
})

test('双源验签、最高版本、摘要冲突、损坏回退和下载进度', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'aidesk-sources-'))
  const newer = manifest({
    version: '0.2.0',
    file: file.replace('0.1.10', '0.2.0'),
    notes: '新版说明'
  })
  const manifests = [manifest(), newer]
  const attempts: string[] = []
  const feeds: string[] = []
  for (const index of [0, 1]) {
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/latest/')) {
        const data = Buffer.from(manifests[index])
        const split = data.indexOf('新版') + 1
        res.write(data.subarray(0, split))
        return res.end(data.subarray(split))
      }
      attempts.push(index + ':' + req.url)
      res.end(index ? bytes : Buffer.alloc(bytes.length))
    }).listen(0, '127.0.0.1')
    t.after(() => {
      server.close()
    })
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    feeds.push('http://127.0.0.1:' + address.port + '/')
  }
  t.after(() => rm(directory, { recursive: true, force: true }))
  const progress: number[] = []
  const check = () =>
    downloadUpdate(current, directory, feeds.join(','), (_, n) => progress.push(n))
  const update = await check()
  assert.equal(update?.version, '0.2.0')
  assert.equal(update?.notes, '新版说明')
  assert.deepEqual(
    attempts,
    [0, 1].map((i) => i + ':/download/v0.2.0/' + file.replace('0.1.10', '0.2.0'))
  )
  assert.equal(progress.at(-1), bytes.length)
  manifests[0] = 'bad'
  assert.deepEqual(await check(), update)
  manifests[1] = 'bad'
  await assert.rejects(check(), /没有可用/)
  manifests[0] = manifest()
  manifests[1] = manifest({ sha256: '0'.repeat(64) })
  await assert.rejects(check(), /不一致/)
  await assert.rejects(
    downloadUpdate(current, directory, feeds[0] + ',https://example.com/'),
    /本地测试源/
  )
})
