import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { AIConnection } from '@aidesk/runtime-sdk/stream'

const sample = JSON.parse(
  await readFile(new URL('../../../../docs/protocols/aidesk-runtime/ipc/v1.json', import.meta.url))
)
function frame(v) {
  const data = Buffer.from(JSON.stringify(v))
  const header = Buffer.alloc(4)
  header.writeUInt32BE(data.length)
  return Buffer.concat([header, data])
}
test(
  'V2 preserves frame order, resets a discontinuity and ignores detached subscriptions',
  { timeout: 5000 },
  async (t) => {
    const token = Buffer.alloc(32, 8)
    const diagnostics = []
    let connectionId,
      first,
      attempts = 0
    const server = createServer((socket) => {
      let buffer = Buffer.alloc(0),
        start = 32
      socket.on('error', () => {})
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk])
        while (buffer.length >= start + 4) {
          const n = buffer.readUInt32BE(start)
          if (buffer.length < start + 4 + n) return
          if (start) assert.deepEqual(buffer.subarray(0, start), token)
          const { method, id, params } = JSON.parse(buffer.subarray(start + 4, start + 4 + n))
          buffer = buffer.subarray(start + 4 + n)
          start = 0
          const reply = (result) => frame({ type: 'response', id, result })
          const batch = (subscription_id, from_cursor, cursor) =>
            frame({
              type: 'event',
              kind: 'batch',
              subscription_id,
              from_cursor,
              cursor,
              data: { changes: [] }
            })
          if (method === 'ai.connect') {
            connectionId = id
            assert.equal(params.protocol, 2)
            const hello = reply(sample.connect.response.result)
            socket.write(hello.subarray(0, 3))
            socket.write(hello.subarray(3))
          } else if (method === 'ai.session.subscribe') {
            attempts++
            if (!first) {
              first = id
              socket.write(
                Buffer.concat([
                  reply({
                    subscription_id: id,
                    mode: 'snapshot',
                    cursor: 'a',
                    snapshot: { sync_cursor: 'a' }
                  }),
                  batch(id, 'a', 'b'),
                  batch(id, 'a', 'b'),
                  batch(id, 'lost', 'c')
                ])
              )
            } else {
              assert.equal(params.force_reset, true)
              assert.equal(params.resume_cursor, undefined)
              socket.write(
                Buffer.concat([
                  reply({
                    subscription_id: id,
                    mode: 'reset',
                    cursor: 'd',
                    snapshot: { sync_cursor: 'd' }
                  }),
                  batch(first, 'b', 'stale'),
                  batch(id, 'd', 'e')
                ])
              )
            }
          } else {
            assert.equal(method, 'ai.session.unsubscribe')
            socket.write(reply({ unsubscribed: true }))
          }
        }
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const connection = new AIConnection(
      async () => ({
        host: '127.0.0.1',
        port: server.address().port,
        token,
        methods: sample.info.methods,
        endpointId: sample.info.endpoint_id
      }),
      {
        device_code: '0123456789',
        expected_endpoint_id: sample.connect.response.result.endpoint_id
      },
      (event) => diagnostics.push(event)
    )
    t.after(() => {
      connection.close()
      server.close()
    })
    const log = []
    await new Promise((resolve, reject) => {
      const feed = connection.watch(
        { session_id: 's' },
        (msg) => {
          log.push(msg.cursor)
          if (msg.cursor === 'e') {
            feed.stop()
            resolve()
          }
        },
        reject
      )
    })
    assert.deepEqual(log, ['a', 'b', 'd', 'e'])
    assert.equal(attempts, 2)
    assert.deepEqual(
      diagnostics.slice(0, 2).map((e) => e.event),
      ['remote.connecting', 'remote.connected']
    )
    assert.ok(diagnostics.every((e) => e.connectionId === connectionId))
    assert.ok(diagnostics.some((e) => e.requestId === first && e.method === 'ai.session.subscribe'))
    assert.ok(!JSON.stringify(diagnostics).includes('0123456789'))
  }
)
