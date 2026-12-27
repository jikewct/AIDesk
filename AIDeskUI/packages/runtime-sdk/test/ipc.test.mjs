import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AIDeskClient } from '@aidesk/runtime-sdk'

test('IPC v1 framing, identity checks, structured errors and interrupted writes', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aidesk-test-'))
  const key = join(dataDir, 'device.key')
  const token = Buffer.alloc(32, 7)
  const endpoint_id = 'a'.repeat(64)
  const heartbeat = { state: 'online', device_code: '0123456789', last_success_at: 1, error: null }
  const calls = []
  const server = createServer((socket) => {
    socket.on('error', () => {})
    let bytes = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      bytes = Buffer.concat([bytes, chunk])
      if (bytes.length < 36 || bytes.length < 36 + bytes.readUInt32BE(32)) return
      assert.deepEqual(bytes.subarray(0, 32), token)
      const { version, id, method, params } = JSON.parse(bytes.subarray(36))
      assert.equal(version, 1)
      calls.push(method)
      const response = { version, id }
      switch (method) {
        case 'runtime.info':
          response.result = {
            api_version: 1,
            runtime_version: 'test',
            endpoint_id,
            server_origin: 'http://localhost',
            methods: [],
            heartbeat
          }
          break
        case 'device.identity':
          response.result = { endpoint_id, key_path: key }
          break
        case 'device.rename':
          assert.equal(params.device_code, '0123456789')
          return socket.destroy()
        case 'device.unbind':
          response.error = { code: 'forbidden', status: 403, message: 'Denied' }
          break
        case 'device.code':
          response.id = 'wrong'
          response.result = { device_code: '0123456789' }
          break
        case 'device.list':
          return socket.end(Buffer.from([0, 65, 0, 0]))
        case 'device.heartbeat.status':
          response.result = heartbeat
          break
        default:
          throw Error(method)
      }
      const body = Buffer.from(JSON.stringify(response))
      const header = Buffer.alloc(4)
      header.writeUInt32BE(body.length)
      socket.write(header.subarray(0, 2))
      setImmediate(() => socket.end(Buffer.concat([header.subarray(2), body])))
    })
  })
  t.after(async () => {
    server.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  await writeFile(key, '')
  const publish = (address) =>
    writeFile(
      join(dataDir, 'node-ipc.json'),
      JSON.stringify({ address, token: [...token], endpoint_id }),
      { mode: 0o600 }
    )
  await publish('192.0.2.1:8080')
  const client = new AIDeskClient({ dataDir, timeoutMs: 2000 })
  await assert.rejects(client.connect(), { code: 'invalid_discovery' })
  await publish('127.0.0.1:' + server.address().port)
  await assert.rejects(new AIDeskClient({ dataDir, endpointId: 'b'.repeat(64) }).connect(), {
    code: 'identity_mismatch'
  })
  await Promise.all([client.connect(), client.connect()])
  assert.deepEqual(calls, ['runtime.info', 'device.identity'])
  await assert.rejects(client.devices.rename('0123456789', '中文'), { code: 'disconnected' })
  assert.equal(calls.filter((m) => m === 'device.rename').length, 1)
  assert.equal((await client.devices.heartbeatStatus()).deviceCode, '0123456789')
  await assert.rejects(client.devices.unbind('0123456789'), { code: 'forbidden', status: 403 })
  await assert.rejects(client.devices.get(1234567890), { code: 'invalid_params' })
  await assert.rejects(client.devices.code(), { code: 'invalid_response' })
  await assert.rejects(client.devices.list(), { code: 'invalid_response' })
  await assert.rejects(client.auth.login({ username: 'test', password: 'x'.repeat(65536) }), {
    code: 'request_too_large'
  })
})
