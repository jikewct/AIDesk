import assert from 'node:assert/strict'
import { test } from 'node:test'
import { device } from '../src/protocol.js'

test('设备扩展区分匿名心跳、账号退出与设备离线，忽略额外展示字段', () => {
  const base = {
    id: '1', device_code: '0123456789', endpoint_id: 'a'.repeat(64),
    name: 'Mac', platform: 'macos', runtime_version: '1', created_at: 'now',
    bound_at: null, last_seen_at: null, is_current: false
  }
  assert.equal(device(base).extends, null)
  for (const online of [false, true]) {
    for (const loggedIn of [undefined, false, true]) {
      const fields = { device_online: online, account_logged_in: loggedIn, extra: 1 }
      assert.deepEqual(device({ ...base, extends: fields }).extends, {
        deviceOnline: online, accountLoggedIn: loggedIn ?? null
      })
    }
  }
  assert.throws(() => device({ ...base, extends: { device_online: true, account_logged_in: 'false' } }))
})
