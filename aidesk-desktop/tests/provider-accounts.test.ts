import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ProviderAccounts } from '@aidesk/runtime-sdk'
import {
  observeAccounts,
  publishAccounts,
  refreshAccounts
} from '../src/renderer/src/store/provider-accounts'

test('同一设备共享六小时账户刷新，手动刷新立即执行，最后一个视图退出后停止', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const owner = { machineId: 'local', endpointId: 'test' }
  const list: ProviderAccounts = {
    provider: 'codex',
    active_login_id: null,
    accounts: [],
    default_account: { kind: 'system' }
  }
  let calls = 0
  const request = async () => {
    calls++
    return list
  }
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { desk: { ai: { accountRequest: request } } }
  })
  t.after(() => Reflect.deleteProperty(globalThis, 'window'))
  const snapshots: (ProviderAccounts | undefined)[] = []
  const one = observeAccounts(owner, (value) => snapshots.push(value))
  const two = observeAccounts(owner, () => {})
  await Promise.resolve()
  assert.equal(calls, 1)
  const interval = 6 * 60 * 60 * 1000
  t.mock.timers.tick(interval - 1)
  assert.equal(calls, 1)
  t.mock.timers.tick(1)
  await Promise.resolve()
  assert.equal(calls, 2)
  refreshAccounts(owner)
  refreshAccounts(owner)
  assert.equal(calls, 3)
  const changed = { ...list, active_login_id: 'new' }
  publishAccounts(owner, changed)
  await Promise.resolve()
  assert.equal(snapshots.at(-1), changed)
  one()
  t.mock.timers.tick(interval)
  await Promise.resolve()
  assert.equal(calls, 4)
  two()
  t.mock.timers.tick(interval)
  assert.equal(calls, 4)
})
