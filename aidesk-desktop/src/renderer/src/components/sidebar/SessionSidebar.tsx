import { useEffect, useState, useRef } from 'react'
import { ChevronRight } from 'lucide-react'
import { canOpenTerminal } from '../../../../shared/api'
import { useSelection, useDesk, type Task } from '../../store/workspace'
import { projectError } from '../../store/projects'
import {
  aiContext,
  recordRun,
  refreshSessions,
  runKey,
  stillCurrent,
  useRunStates
} from '../../store/sessions'

function SessionSync({ task, online }: { task: Task; online: boolean }) {
  const [error, fail] = useState('')
  useEffect(() => {
    if (!online || !task.projectId || !task.endpointId) return
    const owner = aiContext(task)
    let live = true
    void refreshSessions(task).catch((e) => {
      if (live) fail(projectError(e))
    })
    const stop = window.desk.ai.watch(
      owner,
      (items) => {
        if (!live || !stillCurrent(owner)) return
        fail('')
        for (const item of items)
          recordRun(
            task,
            item.session_id,
            item.active_turn_id
              ? 'running'
              : item.state === 'completed'
                ? 'idle'
                : ['failed', 'cancelled', 'interrupted', 'waiting_for_confirmation'].includes(
                      item.state
                    )
                  ? 'error'
                  : 'new'
          )
        const latest = items.map((i) => ({
          id: i.session_id,
          title: i.title,
          updatedAt: Math.floor(i.updated_at / 1000),
          projectId: i.project_id
        }))
        const ids = new Set(latest.map((i) => i.id))
        useDesk.setState((s) => ({
          tasks: s.tasks.map((t) =>
            t.id !== task.id
              ? t
              : {
                  ...t,
                  sessions:
                    items.length < 100
                      ? latest
                      : [...latest, ...(t.sessions ?? []).filter((i) => !ids.has(i.id))]
                }
          )
        }))
      },
      fail
    )
    return () => {
      live = false
      stop()
    }
  }, [task.id, task.projectId, task.endpointId, online])
  return error ? (
    <p role="alert">
      {task.name} · {error}
    </p>
  ) : null
}
export function SessionSidebar({ query }: { query: string }) {
  const visible = useDesk((s) => s.view === '会话')
  const { target, activeByTask } = useSelection('会话')
  const { tasks, machines, createChat, tabs } = useDesk()
  const states = useRunStates()
  const [folded, fold] = useState<string[]>([])
  const [unread, setUnread] = useState(new Set<string>())
  const previous = useRef(states)
  useEffect(() => {
    const active = tabs.find((tab) => tab.id === activeByTask[target.taskId ?? ''])
    const current = tasks.find((t) => t.id === active?.taskId)
    const read =
      visible && current && active?.sessionId ? runKey(current, active.sessionId) : undefined
    const before = previous.current
    previous.current = states
    setUnread((old) => {
      const next = new Set(old)
      for (const key of Object.keys(states)) {
        if (states[key] === 'idle' && before[key] === 'running') next.add(key)
        if (key === read || states[key] !== 'idle') next.delete(key)
      }
      return next.size === old.size && [...next].every((key) => old.has(key)) ? old : next
    })
  }, [states, target, tabs, activeByTask, tasks, visible])
  const groups = ['工作中', '需处理', '已完成', '状态未知']
  const rows = tasks
    .flatMap((task) => {
      const machine = machines.find((m) => m.id === task.machineId)
      const online = canOpenTerminal(machine)
      const sessions = new Map(task.sessions?.map((s) => [s.id, s]))
      for (const tab of tabs)
        if (
          tab.view === '会话' &&
          tab.taskId === task.id &&
          tab.kind === 'ai' &&
          !sessions.has(tab.sessionId ?? tab.id)
        )
          sessions.set(tab.sessionId ?? tab.id, {
            id: tab.sessionId ?? tab.id,
            title: tab.title,
            updatedAt: 0,
            projectId: task.projectId!
          })
      return [...sessions.values()].map((item) => {
        const key = runKey(task, item.id)
        const state = states[key]
        const group =
          state === 'running'
            ? 0
            : state === 'error' || state === 'interrupted'
              ? 1
              : state === 'idle'
                ? 2
                : 3
        const tab = tabs.find(
          (t) => t.view === '会话' && t.taskId === task.id && (t.sessionId ?? t.id) === item.id
        )
        const selected = tab && target.taskId === task.id && activeByTask[task.id] === tab.id
        return {
          key,
          selected,
          item,
          tab,
          task,
          online,
          group,
          subtitle: machine?.name + ' · ' + task.name + (online ? '' : ' · 离线')
        }
      })
    })
    .filter((r) =>
      (r.item.title + ' ' + r.subtitle).toLowerCase().includes(query.trim().toLowerCase())
    )
    .sort((a, b) => b.item.updatedAt - a.item.updatedAt)
  return (
    <>
      {visible &&
        tasks.map((t) => (
          <SessionSync
            key={t.id}
            task={t}
            online={canOpenTerminal(machines.find((m) => m.id === t.machineId))}
          />
        ))}
      {groups.map((name, index) => {
        const group = rows.filter((r) => r.group === index)
        const closed = folded.includes(name)
        return (
          <div key={name}>
            <button
              className="session-group"
              onClick={() => fold(closed ? folded.filter((n) => n !== name) : [...folded, name])}
            >
              <ChevronRight className={closed ? '' : 'expanded'} />
              {name} · {group.length}
            </button>
            {!closed &&
              group.map(({ item, key, task, tab, selected, online, subtitle }) => (
                <button
                  className={'session-line ' + (selected ? 'chosen' : '')}
                  key={key}
                  disabled={!online && !tab}
                  onClick={() =>
                    tab
                      ? useDesk.getState().activate(task.id, tab.id)
                      : createChat(task.id, item.id, item.title)
                  }
                >
                  <span>
                    {unread.has(key) && <i aria-label="未读结果" className="unread-dot" />}
                    {item.title || 'AI 对话'}
                  </span>
                  <small>
                    {item.updatedAt
                      ? new Date(item.updatedAt * 1000).toLocaleString('zh-CN', {
                          month: 'numeric',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit'
                        })
                      : ''}
                  </small>
                  <small>{subtitle}</small>
                </button>
              ))}
          </div>
        )
      })}
    </>
  )
}
