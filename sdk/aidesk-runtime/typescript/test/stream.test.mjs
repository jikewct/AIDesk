import { test } from 'node:test'
import assert from 'node:assert/strict'
import { followEvents } from '@aidesk/runtime-sdk/stream'

test('closing a view drops pending events without polling again', async () => {
  const controller = new AbortController()
  const pending = Promise.withResolvers()
  let calls = 0
  const chat = {
    events() {
      calls++
      return pending.promise
    }
  }
  const stream = followEvents(chat, controller.signal)
  const next = stream.next()
  controller.abort()
  pending.resolve({ events: [{ seq: 1 }], nextSeq: 1, hasMore: true })
  assert.equal((await next).done, true)
  assert.equal((await stream.next()).done, true)
  assert.equal(calls, 1)
})
