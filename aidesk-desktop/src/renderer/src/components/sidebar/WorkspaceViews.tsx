import { ConnectionIndicator } from './ConnectionIndicator'
import { useEffect, useState, useRef } from 'react'
import { ChevronRight, Folder, Monitor, Laptop } from 'lucide-react'
import {
  canOpenTerminal,
  type Machine,
  type DeviceConnection,
  type Directory
} from '../../../../shared/api'
import { deviceRoot } from '../../../../shared/browser'
import { useDesk, type Task } from '../../store/workspace'
import {
  aiContext,
  recordRun,
  refreshSessions,
  runKey,
  stillCurrent,
  useRunStates
} from '../../store/sessions'
import { remoteDirectories } from '../files/directory-cache'
import { HiddenFilesButton, useShowHidden } from '../files/HiddenFilesButton'
import { destination, useFileRevision } from '../files/Transfers'
import { projectError } from '../../store/projects'

export function DeviceTree({
  machine,
  query,
  connection
}: {
  machine: Machine
  query: string
  connection?: DeviceConnection
}) {
  const machineId = machine.id
  const online = canOpenTerminal(machine)
  const visible = useDesk((s) => s.view === '文件')
  const showHidden = useShowHidden(machineId)
  const [nodes, set] = useState<Record<string, Directory[]>>({})
  const [expanded, toggle] = useState<string[]>([])
  const [error, fail] = useState('')
  const revision = useFileRevision()
  const pendingOpen = useRef(false)
  const defaultPath = useRef('')
  const loaded = useRef(new Map<string, number>())
  useEffect(() => {
    loaded.current.clear()
    defaultPath.current = ''
    fail('')
    set({})
  }, [showHidden, machine.deviceCode, machine.endpointId])
  const term = query.trim().toLowerCase()
  const match = (text: string) => text.toLowerCase().includes(term)
  useEffect(() => {
    if (!online) {
      set({})
      loaded.current.clear()
      pendingOpen.current = false
      defaultPath.current = ''
      return
    }
    let live = true
    const cache = remoteDirectories(machineId)
    if (!visible) {
      pendingOpen.current = false
      if (cache) {
        loaded.current.clear()
        defaultPath.current = ''
        set({})
      }
      return
    }
    // 进入文件视图即请求在线设备的盘符或用户目录，保持设备折叠。
    const paths = cache && !expanded.includes('') ? ['', ...expanded] : expanded
    for (const path of paths) {
      if (loaded.current.get(path) === revision) continue
      const cached = path ? cache?.directories(path) : undefined
      if (cached) {
        set((old) => ({ ...old, [path]: cached }))
        if (expanded.at(-1) === path) void cache?.preload(path)
      }
      const read = () =>
        window.desk.listDirectory({ machineId, path: path || undefined, showHidden })
      const request = cache && !path ? cache.root(read) : read()
      request.then(
        (r) => {
          if (!live) return
          loaded.current.set(path, revision)
          const directory = path ? r : deviceRoot(r)
          if (!path) {
            defaultPath.current = directory.path
            const state = useDesk.getState()
            if (
              pendingOpen.current &&
              state.view === '文件' &&
              !state.tabs.some((t) => t.view === '文件' && t.machineId === machineId)
            )
              state.browse(machineId, directory.path)
            pendingOpen.current = false
          }
          set((old) => ({ ...old, [path]: directory.entries }))
          if (cache && !cached && path && expanded.at(-1) === path && directory.entries.length)
            void cache.preload(path)
          if (
            cache &&
            !path &&
            !cache.get(directory.path) &&
            !useDesk.getState().tabs.some((t) => t.view === '文件' && t.machineId === machineId)
          )
            void cache
              .list(directory.path, () =>
                window.desk.files({
                  action: 'list',
                  location: { machineId, path: directory.path },
                  showHidden
                })
              )
              .then((result) => {
                if (
                  live &&
                  expanded.includes('') &&
                  result.listing?.entries.some((e) => e.kind === 'directory')
                )
                  void cache.preload(directory.path)
              })
              .catch(() => {})
        },
        (e) => {
          if (live) {
            if (cache && !path) {
              set({})
              loaded.current.clear()
              pendingOpen.current = false
              defaultPath.current = ''
            } else {
              set((old) => ({ ...old, [path]: [] }))
              fail(projectError(e))
            }
          }
        }
      )
    }
    return () => {
      live = false
    }
  }, [
    expanded,
    revision,
    online,
    machineId,
    showHidden,
    visible,
    machine.deviceCode,
    machine.endpointId
  ])
  function branch({ name, path }: Directory, depth: number, parentMatch: boolean): React.ReactNode {
    const found = parentMatch || match(name)
    const open = expanded.includes(path)
    const children =
      open || term
        ? nodes[path]
            ?.filter((d) => d.path !== path)
            .map((d) => branch(d, depth + 1, found))
            .filter(Boolean)
        : []
    if (!found && !children?.length) return null
    function expand() {
      fail('')
      if (open) {
        if (path || machineId === 'local') loaded.current.delete(path)
        if (!path) pendingOpen.current = false
      }
      toggle(open ? expanded.filter((p) => p !== path) : [...expanded, path])
    }
    const Icon = path ? Folder : machineId === 'local' ? Laptop : Monitor
    return (
      <div key={path}>
        <div
          className="device-branch"
          style={{ paddingLeft: depth * 14 }}
          {...(path && online ? destination({ machineId, path }) : {})}
        >
          <button
            disabled={!online}
            aria-label={open ? '折叠' : '展开'}
            aria-expanded={open}
            onClick={expand}
          >
            <ChevronRight className={open ? 'expanded' : ''} />
          </button>
          <button
            disabled={!online}
            title={path || name}
            onClick={() => {
              const desk = useDesk.getState()
              if (path) return desk.browse(machineId, path)
              const tab = desk.tabs.find((t) => t.view === '文件' && t.machineId === machineId)
              if (!open) expand()
              if (tab) return desk.activate(tab.taskId, tab.id)
              if (defaultPath.current) return desk.browse(machineId, defaultPath.current)
              pendingOpen.current = true
              if (open) toggle([...expanded])
            }}
          >
            <Icon />
            <span>{name}</span>
          </button>
          {!path && online && <ConnectionIndicator connection={connection} />}
          {!path && online && <HiddenFilesButton machineId={machineId} />}
          {!path && <i className={online ? 'online' : ''} />}
        </div>
        {children}
      </div>
    )
  }
  return (
    <>
      {branch({ name: machine.name, path: '' }, 0, false)}
      {error && <p role="alert">{error}</p>}
    </>
  )
}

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
export function Sessions({ query, visible }: { query: string; visible: boolean }) {
  const { tasks, machines, createChat, tabs, target, activeByTask } = useDesk()
  const states = useRunStates()
  const [folded, fold] = useState<string[]>([])
  const [unread, setUnread] = useState(new Set<string>())
  const previous = useRef(states)
  useEffect(() => {
    const active = tabs.find((tab) => tab.id === activeByTask[target.taskId ?? ''])
    const current = tasks.find((t) => t.id === active?.taskId)
    const read = current && active?.sessionId ? runKey(current, active.sessionId) : undefined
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
  }, [states, target, tabs, activeByTask, tasks])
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
