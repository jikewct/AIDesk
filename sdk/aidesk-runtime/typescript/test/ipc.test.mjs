import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AIDeskClient } from '@aidesk/runtime-sdk'

const cases = JSON.parse(
  await readFile(new URL('../../../../docs/protocols/aidesk-runtime/ipc/v1.json', import.meta.url))
)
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
          response.result = cases.info
          break
        case 'runtime.config':
          assert.deepEqual(params, cases.config.request.params)
          response.result = cases.config.response.result
          break
        case 'file.transfer.start':
        case 'file.transfer.get':
        case 'file.transfer.cancel': {
          const sample = cases.transfers[method.split('.').at(-1)]
          assert.deepEqual(params, sample.request.params)
          response.result = sample.response.result
          break
        }
        case 'project.open':
        case 'project.get': {
          const sample = method === 'project.open' ? cases.open : cases.missing
          assert.deepEqual(params, sample.request.params)
          Object.assign(response, sample.response, { id })
          break
        }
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
  assert.deepEqual((await client.runtime.info()).macPermissions, { screen: true, input: false })
  assert.deepEqual(await client.runtime.config(), cases.config.response.result)
  const { taskId, source, target, options } = cases.transfers.start.request.params
  const transfers = client.device(source.deviceCode).transfers
  assert.deepEqual(
    await transfers.start({
      taskId,
      sourcePath: source.path,
      targetDeviceCode: target.deviceCode,
      targetPath: target.path,
      options
    }),
    cases.transfers.start.response.result
  )
  assert.deepEqual(await transfers.get(taskId), cases.transfers.get.response.result)
  assert.deepEqual(await transfers.cancel(taskId), cases.transfers.cancel.response.result)
  const projects = client.projects()
  const project = await projects.open(cases.open.request.params.path)
  assert.deepEqual(project, { id: 'p1', name: 'demo', path: '/example/demo', lastOpenedAt: 123 })
  await assert.rejects(projects.get('missing'), cases.missing.response.error)
  await assert.rejects(projects.list(), { code: 'method_not_found' })
  assert.ok(!calls.includes('project.list'))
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
