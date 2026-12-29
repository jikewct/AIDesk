import { ConnectionIndicator, useConnections } from './ConnectionIndicator'
import { projectError } from '../../store/projects'
import { Sessions, DeviceTree } from './WorkspaceViews'
import { ProjectRow } from './ProjectRow'
import { useState, useEffect } from 'react'
import {
  ChevronRight,
  Laptop,
  Monitor,
  MonitorPlay,
  LoaderCircle,
  RefreshCw,
  Search,
  Settings,
  PanelLeft,
  Plus
} from 'lucide-react'
import { AccountButton, DeviceActions } from '../account/Account'
import { FloatingPopup } from '../ui/FloatingPopup'
import {
  canOpenTerminal,
  LOCAL_MACHINE,
  type Machine,
  type ViewerUpdate
} from '../../../../shared/api'
import { useScrolledUnder } from '../../lib/list-interaction/use-scrolled-under'
import { useDesk, views } from '../../store/workspace'

export const labels = {
  online: '在线',
  offline: '离线',
  unknown: '状态未知',
  unreachable: '探测未响应'
}

export function Sidebar({ hide, settings }: { hide: () => void; settings: () => void }) {
  const {
    view,
    switchView,
    machines,
    account,
    tasks,
    tabs,
    target,
    select,
    refresh,
    refreshProjects,
    projectErrors,
    busy,
    warning,
    editTask
  } = useDesk()
  const connections = useConnections(machines, account?.scope)
  const [viewers, setViewers] = useState<Record<string, ViewerUpdate>>({})
  useEffect(
    () =>
      window.desk.viewer.subscribe((update) => {
        setViewers((previous) => ({ ...previous, [update.id]: update }))
      }),
    []
  )
  async function openViewer(machine: Machine) {
    if (!machine.endpointId || !account) return
    const id = machine.id
    try {
      await window.desk.viewer.open({
        machineId: id,
        endpointId: machine.endpointId,
        scope: account.scope
      })
    } catch (error) {
      setViewers((previous) => ({
        ...previous,
        [id]: { id, state: previous[id]?.state ?? 'failed', error: projectError(error) }
      }))
    }
  }
  const [menu, setMenu] = useState<{
    id: string
    anchor: HTMLElement
    point: { x: number; y: number }
  }>()
  const selectedDevice = machines.find((m) => m.id === menu?.id)
  const [queries, search] = useState<Record<string, string>>({})
  const query = queries['项目'] ?? ''
  const placeholder =
    view === '文件'
      ? '搜索设备或文件夹'
      : view === '会话'
        ? '搜索会话、项目或设备'
        : '搜索设备、项目或会话'
  const [folded, fold] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('aidesk-folded') || '[]')
    } catch {
      return []
    }
  })
  useEffect(() => localStorage.setItem('aidesk-folded', JSON.stringify(folded)), [folded])
  const [sentinel, scrolled] = useScrolledUnder()
  const filter = (text: string) => text.toLowerCase().includes(query.trim().toLowerCase())
  const chats = tabs.filter((tab) => tab.view === '项目' && tab.kind === 'ai')
  const matchesTask = (task: (typeof tasks)[number]) =>
    filter(task.name) || chats.some((tab) => tab.taskId === task.id && filter(tab.title))
  return (
    <aside>
      <header className="titlebar-left">
        <strong>AIDesk</strong>
        <button title="收起侧栏" onClick={hide}>
          <PanelLeft />
        </button>
      </header>
      <label className="search">
        <Search />
        <input
          aria-label={placeholder}
          placeholder={placeholder}
          value={queries[view] ?? ''}
          onChange={(e) => search({ ...queries, [view]: e.target.value })}
        />
        <kbd>⌕</kbd>
      </label>
      <div className="view-switch">
        {views.map((v) => (
          <button key={v} aria-pressed={v === view} onClick={() => switchView(v)}>
            {v}
          </button>
        ))}
      </div>
      <div className="tree scrollbar-sleek" hidden={view !== '会话'}>
        <Sessions visible={view === '会话'} query={queries['会话'] ?? ''} />
      </div>
      <div className="tree scrollbar-sleek" hidden={view !== '文件'}>
        {machines.map((m) => (
          <DeviceTree
            key={(account?.scope ?? '') + m.id}
            machine={m}
            connection={connections?.get(m.id)}
            query={queries['文件'] ?? ''}
          />
        ))}
      </div>
      <div hidden={view !== '项目'} className="heading device-heading">
        <b>设备</b>
        <button title="刷新设备" onClick={() => refresh()}>
          <RefreshCw className={busy ? 'spin' : ''} />
        </button>
      </div>
      <div
        hidden={view !== '项目'}
        className={'tree scrollbar-sleek ' + (scrolled ? 'scrolled' : '')}
      >
        <div ref={sentinel} />
        {machines.map((m) => {
          const local = m.id === LOCAL_MACHINE.id
          const viewer = viewers[m.id]
          const connecting = viewer?.state === 'connecting'
          const active = viewer?.state === 'connected' || viewer?.state === 'paused'
          const desktopLabel = !canOpenTerminal(m)
            ? '设备离线'
            : connecting
              ? '正在连接远程桌面'
              : active
                ? '切换到远程桌面'
                : '远程桌面'
          const children = tasks.filter((t) => t.machineId === m.id)
          const deviceMatch = filter([m.name, m.id, m.deviceCode].join(' '))
          if (!deviceMatch && !children.some(matchesTask)) return null
          const closed = folded.includes(m.id) && !query
          return (
            <section key={m.id} data-machine={local ? 'local' : 'remote'}>
              <div
                className={
                  'machine ' + (target.machineId === m.id && !target.taskId ? 'selected' : '')
                }
              >
                <button
                  title={closed ? '展开设备' : '折叠设备'}
                  aria-expanded={!closed}
                  onClick={() => {
                    if (closed) void refreshProjects(m.id)
                    fold(closed ? folded.filter((id) => id !== m.id) : [...folded, m.id])
                  }}
                >
                  <ChevronRight className={closed ? '' : 'expanded'} />
                </button>
                <button
                  className="name"
                  onContextMenu={(e) => {
                    e.preventDefault()
                    setMenu({
                      id: m.id,
                      anchor: e.currentTarget,
                      point: { x: e.clientX, y: e.clientY }
                    })
                  }}
                  title={local ? '本地机器' : m.id}
                  onClick={() => {
                    select({ machineId: m.id })
                    void refreshProjects(m.id)
                    fold(folded.filter((id) => id !== m.id))
                  }}
                >
                  {local ? <Laptop /> : <Monitor />}
                  <strong>{m.name}</strong>
                  {local && <small className="device-badge">本机</small>}
                  {m.pending && <small className="device-badge">待关联</small>}
                </button>
                <ConnectionIndicator connection={connections?.get(m.id)} />
                {!local && (
                  <button
                    className={'device-viewer' + (active ? ' active' : '')}
                    title={desktopLabel + ' · ' + m.name}
                    aria-label={m.name + ' 远程桌面'}
                    aria-busy={connecting}
                    disabled={!canOpenTerminal(m) || connecting}
                    onClick={() => void openViewer(m)}
                  >
                    {connecting ? <LoaderCircle className="spin" /> : <MonitorPlay />}
                  </button>
                )}
                <i className={m.status} title={labels[m.status]} aria-label={labels[m.status]} />
                <button
                  className="device-add"
                  disabled={!canOpenTerminal(m)}
                  title={`在 ${m.name} 新建项目`}
                  onClick={() => {
                    fold(folded.filter((id) => id !== m.id))
                    editTask({ machineId: m.id, mode: 'create' })
                  }}
                >
                  <Plus />
                </button>
              </div>
              {viewer?.error && (
                <div role="alert" className="device-warning">
                  {viewer.error}
                </div>
              )}
              {!closed && (
                <div className="children task-list">
                  {projectErrors[m.id] && canOpenTerminal(m) && (
                    <div role="status" className="device-warning">
                      {projectErrors[m.id]}
                    </div>
                  )}
                  {children
                    .filter((task) => deviceMatch || matchesTask(task))
                    .map((task) => (
                      <ProjectRow
                        key={task.id}
                        task={task}
                        online={canOpenTerminal(m)}
                        chats={chats.filter(
                          (tab) =>
                            tab.taskId === task.id &&
                            (deviceMatch || filter(task.name) || filter(tab.title))
                        )}
                        searching={!deviceMatch && !filter(task.name)}
                      />
                    ))}
                  {!children.length && !query && canOpenTerminal(m) && (
                    <button
                      className="new-task-inline"
                      onClick={() => editTask({ machineId: m.id, mode: 'create' })}
                    >
                      <Plus />
                      新建项目
                    </button>
                  )}
                </div>
              )}
            </section>
          )
        })}
        {query &&
          !machines.some(
            (m) =>
              filter([m.name, m.id, m.deviceCode].join(' ')) ||
              tasks.some((t) => t.machineId === m.id && matchesTask(t))
          ) && <p className="search-empty">没有匹配的设备或项目</p>}
      </div>
      {menu && selectedDevice && (
        <FloatingPopup
          label="设备操作"
          anchor={menu.anchor}
          point={menu.point}
          onClose={() => setMenu(undefined)}
        >
          <DeviceActions
            key={selectedDevice.id}
            machine={selectedDevice}
            menu
            close={() => setMenu(undefined)}
          />
        </FloatingPopup>
      )}
      {warning && (
        <div className="device-warning" role="status">
          {warning}
        </div>
      )}
      <div className="sidebar-footer">
        <AccountButton />
        <button title="终端设置" onClick={settings}>
          <Settings />
        </button>
      </div>
    </aside>
  )
}
