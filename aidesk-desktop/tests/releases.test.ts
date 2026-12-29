import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { downloadUpdate, readManifest, verifyDownload } from '../src/main/releases'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const current = {
  test: true,
  version: '0.1.9',
  publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString()
}
const bytes = Buffer.from('test installer')
const file = 'AIDeskTest-Setup-0.1.10-x64.exe'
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
    if (req.url === '/latest/download/latest-win-x64.json') return res.end(manifest())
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
