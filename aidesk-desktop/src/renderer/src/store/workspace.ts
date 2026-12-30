import type { AIProvider } from '@aidesk/runtime-sdk'
import { ordered, asTask, loadProjects, projectError } from './projects'
import type { ProjectOwner } from '../../../shared/api'
import { create } from 'zustand'
import {
  LOCAL_MACHINE,
  canOpenTerminal,
  type Machine,
  type AccountSnapshot
} from '../../../shared/api'

export type Task = {
  sessions?: import('@aidesk/runtime-sdk').ProjectSession[]
  projectId?: string
  endpointId?: string
  id: string
  machineId: string
  name: string
  cwd?: string
}
export type Target = { machineId: string; taskId?: string }
export const deviceFiles = '@device-files'
export const views = ['项目', '会话', '文件'] as const
export type WorkspaceView = (typeof views)[number]
type Selection = { target: Target; activeByTask: Record<string, string | undefined> }
export type Tab = {
  view: WorkspaceView
  history?: { paths: string[]; index: number }
  id: string
  machineId: string
  taskId: string
  kind: 'terminal' | 'ai' | 'file' | 'folder'
  filePath?: string
  sessionId?: string
  provider?: AIProvider
  initialModel?: string
  cwd?: string
  title: string
  ended?: boolean
}
export type TaskDialog = {
  machineId: string
  taskId?: string
  mode: 'create' | 'rename' | 'delete'
}

type RemoteWorkspace = { tasks: Task[]; machines: Machine[] }
type Saved = {
  archives?: Record<string, RemoteWorkspace>
  scope?: string
  tasks: Task[]
  machines: Machine[]
  target: Target
}
const storageKey = 'aidesk-workspace-v1'
function load(): Partial<Saved> {
  try {
    const raw = localStorage.getItem(storageKey)
    if (raw) return JSON.parse(raw)
    // Keep the user's existing workspace groups as tasks on the same devices.
    const spaces = JSON.parse(localStorage.getItem('spaces') ?? '[]')
    return {
      tasks: spaces.map((s: { id: string; machineId: string; project: string; name: string }) => ({
        id: s.id,
        machineId: s.machineId,
        name: s.name === 'main' ? s.project : `${s.project} / ${s.name}`
      }))
    }
  } catch {
    return {}
  }
}
const saved = load()

const archives = saved.archives ?? {}
const local = (item: Task) => item.machineId === LOCAL_MACHINE.id
const initialRemote = (saved.tasks ?? []).filter((t) => !local(t))
if (initialRemote.length || saved.scope)
  archives[saved.scope ?? 'legacy'] = {
    tasks: initialRemote,
    machines: (saved.machines ?? []).filter((m) => m.id !== 'local')
  }
let restoreTarget = saved.target?.machineId !== 'local' ? saved.target : undefined
const initialView =
  views.find((v) => v === globalThis.localStorage?.getItem('sidebar-view')) ?? '项目'
const projectTarget = saved.target?.machineId === 'local' ? saved.target : { machineId: 'local' }
let generation = 0
interface State extends AccountSnapshot {
  hiddenVisible: Record<string, boolean>
  view: WorkspaceView
  selections: Partial<Record<WorkspaceView, Selection>>
  switchView: (view: WorkspaceView) => void
  mutate: (action: () => Promise<unknown>) => Promise<void>
  target: Target
  tasks: Task[]
  tabs: Tab[]
  activeByTask: Record<string, string | undefined>
  dialog?: TaskDialog
  busy: boolean
  select: (target: Target) => void
  activate: (taskId: string, tabId: string) => void
  projectErrors: Record<string, string>
  refreshProjects: (machineId: string) => Promise<void>
  refresh: (restore?: boolean, background?: boolean) => Promise<void>
  create: (taskId: string) => void
  browse: (machineId: string, path: string, file?: string, index?: number) => void
  openFile: (taskId: string, relativePath: string, title: string) => void
  createChat: (
    taskId: string,
    sessionId?: string,
    title?: string,
    preset?: { provider: AIProvider; model?: string }
  ) => void
  renameTab: (id: string, title: string) => void
  close: (id: string) => void
  ended: (id: string) => void
  editTask: (dialog?: TaskDialog) => void
  saveTask: (request: {
    machineId: string
    name: string
    taskId?: string
    autoName?: string
    cwd?: string
  }) => Promise<void>
  deleteTask: (id: string) => Promise<void>
}

function ownerOf(state: State, machineId: string): ProjectOwner | undefined {
  const machine = state.machines.find((m) => m.id === machineId)
  if (!machine?.endpointId || !canOpenTerminal(machine)) return
  return {
    machineId,
    endpointId: machine.endpointId,
    scope: machineId === 'local' ? undefined : state.account?.scope
  }
}
function current(state: State, owner: ProjectOwner) {
  const next = ownerOf(state, owner.machineId)
  return next?.endpointId === owner.endpointId && next.scope === owner.scope
}
export const useDesk = create<State>((set, get) => ({
  account: null,
  hiddenVisible: {},
  machines: [LOCAL_MACHINE],
  view: initialView,
  selections: { 项目: { target: projectTarget, activeByTask: {} } },
  target: initialView === '项目' ? projectTarget : { machineId: 'local' },
  switchView(view) {
    const state = get()
    if (view === state.view) return
    const selections = {
      ...state.selections,
      [state.view]: { target: state.target, activeByTask: state.activeByTask }
    }
    const previous = selections[view]
    const owned = state.tabs.filter((t) => t.view === view)
    const activeByTask = { ...previous?.activeByTask }
    let target = previous?.target ?? { machineId: 'local' }
    const active = owned.find((t) => t.id === activeByTask[target.taskId ?? ''])
    if (
      !active &&
      (view !== '项目' || (target.taskId && !state.tasks.some((t) => t.id === target.taskId)))
    ) {
      const last = owned.at(-1)
      target = last ? { machineId: last.machineId, taskId: last.taskId } : { machineId: 'local' }
      if (last) activeByTask[last.taskId] = last.id
    }
    if (!state.machines.some((m) => m.id === target.machineId)) target = { machineId: 'local' }
    globalThis.localStorage?.setItem('sidebar-view', view)
    set({ view, selections, target, activeByTask })
  },
  tasks: (saved.tasks ?? []).filter(local),
  tabs: [],
  activeByTask: {},
  busy: false,
  async mutate(action) {
    generation++
    set({ busy: true })
    try {
      const notice = await action()
      await get().refresh(true)
      if (typeof notice === 'string') set({ warning: notice })
    } catch (error) {
      set({ busy: false })
      void get().refresh()
      throw error
    }
  },
  projectErrors: {},
  async refreshProjects(machineId) {
    const owner = ownerOf(get(), machineId)
    if (!owner) return
    await ordered(owner, async () => {
      if (!current(get(), owner)) return
      try {
        const cached = get().tasks.filter(
          (t) => t.machineId === machineId && (!t.endpointId || t.endpointId === owner.endpointId)
        )
        const result = await loadProjects(owner, cached)
        const state = get()
        if (!current(state, owner)) return
        // A session subscription can publish newer titles while project.list is in flight.
        const sessions = new Map(state.tasks.map((t) => [t.id, t.sessions]))
        const tasks = [
          ...state.tasks.filter((t) => t.machineId !== machineId),
          ...result.tasks.map((t) => ({ ...t, sessions: sessions.get(t.id) }))
        ]
        const ids = new Set(tasks.map((t) => t.id)).add(deviceFiles)
        const removed = state.tabs.filter((t) => !ids.has(t.taskId))
        for (const tab of removed) get().close(tab.id)
        set({
          tasks,
          projectErrors: { ...state.projectErrors, [machineId]: result.warning },
          target:
            state.target.taskId && !ids.has(state.target.taskId)
              ? { machineId: state.target.machineId }
              : state.target,
          dialog: state.dialog?.taskId && !ids.has(state.dialog.taskId) ? undefined : state.dialog
        })
      } catch (error) {
        if (current(get(), owner))
          set({ projectErrors: { ...get().projectErrors, [machineId]: projectError(error) } })
      }
    })
  },
  async refresh(restore = false, background = false) {
    if (get().busy && !restore) return
    const request = ++generation
    set({ busy: true })
    try {
      const snapshot = await (restore ? window.desk.auth.restore() : window.desk.devices.list())
      if (request !== generation) return
      const { account, stale } = snapshot
      const state = get()
      const scope = account?.scope
      const changed = scope !== state.account?.scope
      const cached = scope ? archives[scope] : undefined
      const machines = [...snapshot.machines]
      let tasks = changed ? [...state.tasks.filter(local), ...(cached?.tasks ?? [])] : state.tasks
      if (scope && !stale && archives.legacy) {
        const legacy = archives.legacy
        const matches = (task: Task) => machines.some((m) => m.id === task.machineId)
        tasks = [...tasks, ...legacy.tasks.filter(matches)]
        legacy.tasks = legacy.tasks.filter((t) => !matches(t))
        if (!legacy.tasks.length) delete archives.legacy
      }
      const previous = changed ? cached?.machines : state.machines
      for (const m of previous ?? []) {
        if (
          m.id !== 'local' &&
          !machines.some((row) => row.id === m.id) &&
          (stale || tasks.some((t) => t.machineId === m.id))
        )
          machines.push({
            ...m,
            status: 'unknown',
            bound: stale ? undefined : false,
            pending: stale ? m.pending : true
          })
      }
      for (const task of tasks)
        if (!machines.some((m) => m.id === task.machineId))
          machines.push({
            id: task.machineId,
            name: task.machineId.slice(0, 10),
            status: 'unknown',
            pending: true
          })
      let target = state.target
      let selections = state.selections
      if (
        restoreTarget &&
        machines.some((m) => m.id === restoreTarget?.machineId) &&
        (!restoreTarget.taskId || tasks.some((t) => t.id === restoreTarget?.taskId))
      )
        if (state.view === '项目') target = restoreTarget
        else selections = { ...selections, 项目: { target: restoreTarget, activeByTask: {} } }
      if (!stale) restoreTarget = undefined
      if (
        !machines.some((m) => m.id === target.machineId) ||
        (target.taskId &&
          target.taskId !== deviceFiles &&
          !tasks.some((t) => t.id === target.taskId))
      )
        target = { machineId: 'local' }
      const tabs = state.tabs.filter(
        (tab) =>
          tab.machineId === 'local' ||
          (!changed && machines.some((m) => m.id === tab.machineId && !m.pending))
      )
      set({
        ...snapshot,
        hiddenVisible: changed ? { local: !!state.hiddenVisible.local } : state.hiddenVisible,
        selections,
        projectErrors: changed ? {} : state.projectErrors,
        stale: !!stale,
        machines,
        tasks,
        target,
        tabs: tabs.length === state.tabs.length ? state.tabs : tabs,
        dialog: changed && state.dialog?.machineId !== 'local' ? undefined : state.dialog,
        warning:
          snapshot.warning ||
          (scope && archives.legacy?.tasks.length
            ? archives.legacy.tasks.length + ' 个旧远程项目待关联，匹配设备后自动恢复。'
            : undefined)
      })
      for (const machine of machines) {
        const prior = ownerOf(state, machine.id)
        if (!background || changed || !prior || prior.endpointId !== machine.endpointId)
          void get().refreshProjects(machine.id)
      }
    } catch {
      if (request === generation) set({ warning: '无法刷新设备，请稍后重试。' })
    } finally {
      if (request === generation) set({ busy: false })
    }
  },
  select(target) {
    restoreTarget = undefined
    set({ target })
  },
  activate(taskId, tabId) {
    const tab = get().tabs.find((t) => t.id === tabId && t.taskId === taskId)
    if (!tab || tab.view !== get().view) return
    if (
      get().target.machineId === tab.machineId &&
      get().target.taskId === taskId &&
      get().activeByTask[taskId] === tabId
    )
      return
    set({
      target: { machineId: tab.machineId, taskId },
      activeByTask: { ...get().activeByTask, [taskId]: tabId }
    })
  },
  editTask(dialog) {
    set({ dialog })
  },
  async saveTask({ machineId, name: value, taskId, cwd, autoName }) {
    const name = value.trim().slice(0, 80)
    const owner = ownerOf(get(), machineId)
    if (!owner) throw Error('设备暂不可连接，请刷新设备列表。')
    if (!name || (!taskId && !cwd)) throw Error('请填写项目名称并选择目录。')
    return ordered(owner, async () => {
      if (!current(get(), owner)) throw Error('设备已变化，请刷新。')
      const api = window.desk.projects
      const prior = get().tasks.find((t) => t.id === taskId && t.machineId === machineId)
      if (prior?.endpointId && prior.endpointId !== owner.endpointId)
        throw Error('设备已变化，请刷新。')
      if (taskId && !prior?.projectId) throw Error('项目尚未迁移，请检查原目录并刷新。')
      let project = prior?.projectId
        ? await api.rename(owner, prior.projectId, name)
        : await api.open(owner, cwd!)
      if (!current(get(), owner)) throw Error('设备已变化，请刷新。')
      const existing = get().tasks.find(
        (t) => t.endpointId === owner.endpointId && t.projectId === project.id
      )
      if (!prior && name !== autoName && name !== project.name)
        project = await api.rename(owner, project.id, name)
      if (!current(get(), owner)) throw Error('设备已变化，请刷新。')
      const task = asTask(owner, project, existing)
      restoreTarget = undefined
      set({
        tasks: [task, ...get().tasks.filter((t) => t.id !== task.id)],
        target: taskId ? get().target : { machineId, taskId: task.id },
        dialog: undefined,
        projectErrors: { ...get().projectErrors, [machineId]: '' }
      })
    })
  },
  async deleteTask(id) {
    const task = get().tasks.find((t) => t.id === id)
    if (!task) return
    const owner = ownerOf(get(), task.machineId)
    const forget = () => {
      const { tasks, tabs, activeByTask, target } = get()
      const nextActive = { ...activeByTask }
      delete nextActive[id]
      set({
        tasks: tasks.filter((t) => t.id !== id),
        tabs: tabs.filter((t) => t.taskId !== id),
        activeByTask: nextActive,
        target: target.taskId === id ? { machineId: target.machineId } : target,
        dialog: undefined
      })
    }
    if (!owner) {
      if (task.projectId) throw Error('请在设备恢复连接后移除项目。')
      return forget()
    }
    return ordered(owner, async () => {
      const latest = get().tasks.find((t) => t.id === id)
      if (!latest) return
      if (!current(get(), owner) || (latest.endpointId && latest.endpointId !== owner.endpointId))
        throw Error('设备已变化，请刷新。')
      if (latest.projectId) await window.desk.projects.remove(owner, latest.projectId)
      if (current(get(), owner)) forget()
    })
  },
  create(taskId) {
    const { tasks, machines, tabs, activeByTask } = get()
    const task = tasks.find((t) => t.id === taskId)
    if (!task || !machines.some((m) => m.id === task.machineId && canOpenTerminal(m))) return
    const names = new Set(
      tabs.filter((t) => t.view === get().view && t.taskId === taskId).map((t) => t.title)
    )
    let serial = 1
    while (names.has('终端 ' + serial)) serial++
    const tab: Tab = {
      view: get().view,
      id: crypto.randomUUID(),
      machineId: task.machineId,
      taskId,
      kind: 'terminal',
      cwd: task.cwd,
      title: '终端 ' + serial
    }
    set({ tabs: [...tabs, tab], activeByTask: { ...activeByTask, [taskId]: tab.id } })
  },
  browse(machineId, path, file, index) {
    get().switchView('文件')
    const { tabs, activeByTask, machines } = get()
    const taskId = deviceFiles
    const existing = tabs.find((t) => t.view === '文件' && t.machineId === machineId)
    const title = machines.find((m) => m.id === machineId)?.name ?? machineId
    const prior = existing?.history
    // 设备名仅激活已有标签。目录树与工具栏共用同一条导航历史，预览不新增目录记录。
    let history = prior ?? { paths: [path], index: 0 }
    if (prior && index !== undefined) history = { ...prior, index }
    else if (prior && existing?.cwd !== path)
      history = { paths: [...prior.paths.slice(0, prior.index + 1), path], index: prior.index + 1 }
    const tab: Tab = {
      view: '文件',
      id: existing?.id ?? crypto.randomUUID(),
      machineId,
      taskId,
      cwd: path,
      history,
      filePath: file,
      kind: 'folder',
      title
    }
    set({
      tabs: existing ? tabs.map((t) => (t.id === tab.id ? tab : t)) : [...tabs, tab],
      target: { machineId, taskId },
      activeByTask: { ...activeByTask, [taskId]: tab.id }
    })
  },
  openFile(taskId, relativePath, title) {
    const { tasks, tabs, activeByTask } = get()
    const task = tasks.find((t) => t.id === taskId)
    if (!task?.cwd) return
    const existing = tabs.find(
      (tab) =>
        tab.view === get().view &&
        tab.taskId === taskId &&
        tab.kind === 'file' &&
        tab.filePath === relativePath
    )
    if (existing) {
      set({ activeByTask: { ...activeByTask, [taskId]: existing.id } })
      return
    }
    const tab: Tab = {
      view: get().view,
      id: crypto.randomUUID(),
      taskId,
      machineId: task.machineId,
      cwd: task.cwd,
      kind: 'file',
      filePath: relativePath,
      title
    }
    set({ tabs: [...tabs, tab], activeByTask: { ...activeByTask, [taskId]: tab.id } })
  },
  createChat(taskId, sessionId, title, preset) {
    const { tasks, tabs, activeByTask } = get()
    const task = tasks.find((t) => t.id === taskId)
    if (!task?.cwd) return
    if (!task.projectId) return
    if (get().target.taskId !== taskId) get().select({ machineId: task.machineId, taskId })
    const existing =
      sessionId &&
      tabs.find(
        (tab) =>
          tab.view === get().view &&
          tab.kind === 'ai' &&
          tab.sessionId === sessionId &&
          tab.taskId === taskId
      )
    if (existing) {
      set({ activeByTask: { ...activeByTask, [taskId]: existing.id } })
      return
    }
    const id = crypto.randomUUID()
    const tab: Tab = {
      view: get().view,
      id,
      machineId: task.machineId,
      taskId,
      cwd: task.cwd,
      kind: 'ai',
      provider: preset?.provider,
      initialModel: preset?.model,
      sessionId,
      title: title || 'AI 对话'
    }
    set({ tabs: [...tabs, tab], activeByTask: { ...activeByTask, [taskId]: id } })
  },
  renameTab(id, title) {
    if (!get().tabs.some((t) => t.id === id && t.title !== title)) return
    set({ tabs: get().tabs.map((t) => (t.id === id ? { ...t, title } : t)) })
  },
  ended(id) {
    set({ tabs: get().tabs.map((t) => (t.id === id ? { ...t, ended: true } : t)) })
  },
  close(id) {
    const { tabs, activeByTask } = get()
    const tab = tabs.find((t) => t.id === id)
    if (!tab) return
    const rest = tabs.filter((t) => t.id !== id)
    const owned = rest.filter((t) => t.view === tab.view)
    const fallback = owned.at(-1)
    const closingActive =
      tab.view === get().view &&
      get().target.taskId === tab.taskId &&
      activeByTask[tab.taskId] === id
    set({
      tabs: rest,
      ...(closingActive && tab.view !== '项目'
        ? {
            target: fallback
              ? { machineId: fallback.machineId, taskId: fallback.taskId }
              : { machineId: tab.machineId }
          }
        : {}),
      activeByTask:
        activeByTask[tab.taskId] === id
          ? { ...activeByTask, [tab.taskId]: owned.findLast((t) => t.taskId === tab.taskId)?.id }
          : activeByTask
    })
  }
}))

useDesk.subscribe((state, previous) => {
  if (
    state.tasks === previous.tasks &&
    state.target === previous.target &&
    state.machines === previous.machines
  )
    return
  try {
    const { tasks, machines } = state
    const target =
      state.view === '项目' ? state.target : (state.selections.项目?.target ?? projectTarget)
    const scope = state.account?.scope
    if (scope)
      archives[scope] = {
        tasks: tasks.filter((t) => !local(t)),
        machines: machines.filter((m) => m.id !== 'local')
      }
    const inactive = Object.fromEntries(Object.entries(archives).filter(([key]) => key !== scope))
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        tasks,
        target: target.taskId === deviceFiles ? { machineId: target.machineId } : target,
        machines,
        scope,
        archives: inactive
      })
    )
  } catch {
    // Storage may be unavailable; the live workspace remains usable.
  }
})

// 后台工作区只读取属于自己的选中设备、项目和标签。
export function useSelection(view: WorkspaceView): Selection {
  const target = useDesk((s) => (s.view === view ? s.target : s.selections[view]?.target))
  const activeByTask = useDesk((s) =>
    s.view === view ? s.activeByTask : s.selections[view]?.activeByTask
  )
  return { target: target ?? { machineId: 'local' }, activeByTask: activeByTask ?? {} }
}
