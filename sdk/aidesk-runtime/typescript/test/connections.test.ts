import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseConnections } from '../src/ipc.js'

test('只解析本机快照中的在线设备路径，忽略未知路径和无效延迟', () => {
  const local = '0'.repeat(64)
  const rows = [
    'ok\tme\t' + local + '\t0\t0',
    'code\tprivate',
    ...[
      'online\t9.2\t1\t1',
      'online\t0\t2\t0',
      'online\tNaN\t3\t0',
      'online\t23\t0\t1',
      'offline\t11\t1\t1',
      'online\t18\t5\t0',
      'online\t88\t1'
    ].map((status, i) => ['dev', String(i + 1).repeat(64), 0, 0, 'lan', status].join('\t')),
    'gen\t1'
  ].join('\n')
  assert.deepEqual(parseConnections(rows, local), [
    { endpointId: '1'.repeat(64), route: 'direct', rttMs: 9.2, lan: true },
    { endpointId: '2'.repeat(64), route: 'relay', rttMs: undefined, lan: false },
    { endpointId: '3'.repeat(64), route: 'public', rttMs: undefined, lan: false }
  ])
  assert.throws(() => parseConnections(rows, 'a'.repeat(64)))
  assert.throws(() => parseConnections('err\tunknown', local))
})
