import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AIItem, AIMessage, AISession, AITurn } from '@aidesk/runtime-sdk'
import {
  activityBlocks,
  applyMessage,
  formatDuration,
  joinWindows,
  mergeHistory,
  render,
  transcript
} from '../src/renderer/src/components/chat/runtime-events'

const session: AISession = {
  session_id: 's',
  project_id: 'p',
  provider: 'codex',
  account: { kind: 'system' },
  title: '',
  state: 'running',
  last_seq: 1,
  config: {},
  active_turn_id: 't',
  last_turn_id: 't',
  error_code: null,
  created_at: 0,
  updated_at: 0
}
const turn: AITurn = {
  session_id: 's',
  turn_id: 't',
  turn_no: 1,
  model: null,
  reasoning_effort: null,
  error_code: null,
  started_at: 1000,
  finished_at: null,
  state: 'running',
  usage: null
}
const page = { before_cursor: null, after_cursor: null, has_before: false, has_after: false }
function item(order: number, type: string, state: string): AIItem {
  return {
    order,
    type,
    state,
    session_id: 's',
    turn_id: 't',
    item_id: String(order),
    revision: 1,
    created_at: 1000,
    updated_at: 1000,
    content: { text: 'message ' + order },
    has_detail: false
  }
}
const tool = item(3, 'command_execution', 'running')
const prompt = item(1, 'user_message', 'completed')
const progress = item(2, 'assistant_message', 'streaming')
const answer = item(4, 'assistant_message', 'completed')
const snapshot = {
  session,
  session_id: 's',
  current_requests: [],
  sync_cursor: 'a',
  page,
  turns: [{ ...turn, items: [prompt, progress, tool], items_page: page }]
}
test('a failed tool remains counted after completion, replay and late history pages', () => {
  const initial = applyMessage(transcript(), {
    mode: 'snapshot',
    subscription_id: '1',
    cursor: 'a',
    snapshot
  })
  const running = render(initial).turns[0]
  assert.equal(running.running, true)
  assert.equal(running.steps.length, 2)
  const completed = {
    ...turn,
    finished_at: 448000,
    state: 'completed',
    activity: {
      total: 1,
      failed: 1,
      running: 0,
      completed: 0,
      cancelled: 0,
      interrupted: 0,
      unknown: 0
    }
  }
  const batch: AIMessage = {
    kind: 'batch',
    subscription_id: '1',
    from_cursor: 'a',
    cursor: 'b',
    data: {
      changes: [
        {
          op: 'item.replaced',
          item: { ...tool, state: 'failed', revision: 2, content: { action: 'test' } }
        },
        { op: 'item.created', item: answer },
        { op: 'turn.completed', turn: completed },
        { op: 'session.updated', fields: { active_turn_id: null, state: 'completed' } }
      ]
    }
  }
  const next = applyMessage(initial, batch)
  assert.equal(applyMessage(next, batch), next)
  const view = render(mergeHistory(next, snapshot, true))
  assert.equal(view.status, 'idle')
  const result = view.turns[0]
  assert.equal(result.failed, 1)
  assert.equal(result.error, undefined)
  assert.equal(result.steps[1].title, '运行测试')
  assert.equal(result.steps[1].state, 'failed')
  assert.deepEqual(
    result.answers.map((row) => row.text),
    ['message 4']
  )
  assert.equal(formatDuration(result.end! - result.start!), '7 分 27 秒')
  assert.equal(formatDuration(-500), '0 秒')
  assert.equal(formatDuration(3661000), '1 小时 1 分 1 秒')
})

test('reset keeps explicit commentary separate, without guessing tool failures from turn failure', () => {
  const history = {
    ...snapshot,
    turns: [
      {
        ...turn,
        state: 'failed',
        error_code: 'timeout',
        items_page: page,
        items: [
          prompt,
          { ...progress, content: { text: '进度', phase: 'commentary' as const } },
          answer
        ]
      }
    ]
  }
  const view = applyMessage(transcript(), {
    subscription_id: '1',
    cursor: 'a',
    kind: 'reset',
    data: { snapshot: history, reason: 'reset' }
  })
  const result = render(view).turns[0]
  assert.equal(result.steps[0].text, '进度')
  assert.equal(result.answers[0].text, 'message 4')
  assert.equal(result.failed, 0)
  assert.match(result.error!, /超时/)
})

test('only consecutive commands share a block and old exit codes never become commands', () => {
  const items = [
    { ...tool, content: { command: 'git status', exit_code: 0 } },
    { ...item(4, 'command_execution', 'failed'), content: { label: '退出码 1' } },
    item(5, 'web_search', 'completed'),
    item(6, 'command_execution', 'completed'),
    item(7, 'assistant_message', 'completed'),
    item(8, 'command_execution', 'running')
  ]
  const steps = render(
    mergeHistory(transcript(), {
      ...snapshot,
      turns: [{ ...turn, items, items_page: page }]
    })
  ).turns[0].steps
  assert.deepEqual(
    activityBlocks(steps).map((b) => (Array.isArray(b) ? b.length : b.kind)),
    [2, 'tool', 1, 'assistant', 1]
  )
  assert.equal(steps[0].command, 'git status')
  assert.equal(steps[0].exitCode, 0)
  assert.equal(steps[1].command, undefined)
  assert.equal(steps[1].exitCode, '1')
})

test('history only joins a contiguous live window and keeps live revisions', () => {
  const windowAt = (no: number) => ({
    ...snapshot,
    page: { ...page, before_cursor: 'before' + no, after_cursor: 'after' + no },
    turns: [{ ...snapshot.turns[0], turn_no: no, turn_id: 't' + no, items: [] }]
  })
  const history = mergeHistory(transcript(), windowAt(2))
  const live = mergeHistory(transcript(), windowAt(4))
  assert.equal(joinWindows(history, live), undefined)
  const adjacent = mergeHistory(history, windowAt(3), false, true)
  assert.equal(adjacent.before, 'before2')
  assert.equal(adjacent.after, 'after3')
  assert.equal(joinWindows(adjacent, live)?.turns.size, 3)
  const overlap = mergeHistory(adjacent, windowAt(4), false, true)
  assert.equal(joinWindows(overlap, live)?.turns.get('t4'), live.turns.get('t4'))
})
