import assert from 'node:assert/strict'
import { test } from 'node:test'
import { updatePaths } from '../src/renderer/src/components/sidebar/ConnectionIndicator'

const direct = { endpointId: 'a', route: 'direct', lan: true, rttMs: 9 } as const

test('缺少路径只计时一次，刷新重新计时，账号和设备独立', () => {
  const first = updatePaths({ paths: new Map() }, 'user', ['a'], [], 100)
  assert.equal(first.paths.get('a'), 10100)
  const next = updatePaths(first, 'user', ['a', 'b'], [], 3100)
  assert.equal(next.paths.get('a'), 10100)
  assert.equal(next.paths.get('b'), 13100)
  const retry = updatePaths(next, 'user', ['a'], undefined, 12000, true)
  assert.equal(retry.paths.get('a'), 22000)
  assert.ok(!retry.paths.has('b'))
  const changed = updatePaths(retry, 'other', ['a'], undefined, 13000)
  assert.equal(changed.paths.get('a'), 23000)
})

test('单次查询失败保留已知路径，确认断开后重新等待，超时仍能恢复', () => {
  const online = updatePaths({ paths: new Map() }, 'user', ['a'], [direct], 0)
  const failed = updatePaths(online, 'user', ['a'], undefined, 3000)
  assert.deepEqual(failed.paths.get('a'), direct)
  const lost = updatePaths(failed, 'user', ['a'], [], 6000)
  assert.equal(lost.paths.get('a'), 16000)
  const later = updatePaths(lost, 'user', ['a'], [], 18000)
  assert.equal(later.paths.get('a'), 16000)
  const restored = updatePaths(later, 'user', ['a'], [direct], 21000)
  assert.deepEqual(restored.paths.get('a'), direct)
})
