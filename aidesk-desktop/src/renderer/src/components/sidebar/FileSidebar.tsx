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
import { useDesk } from '../../store/workspace'
import { remoteDirectories } from '../files/directory-cache'
import { HiddenFilesButton, useShowHidden } from '../files/HiddenFilesButton'
import { destination, useFileRevision } from '../files/Transfers'
import { projectError } from '../../store/projects'

export function FileSidebar({
  query,
  connections
}: {
  query: string
  connections?: Map<string, DeviceConnection>
}) {
  const machines = useDesk((s) => s.machines)
  const scope = useDesk((s) => s.account?.scope)
  return (
    <div className="tree scrollbar-sleek">
      {machines.map((machine) => (
        <DeviceTree
          key={(scope ?? '') + machine.id}
          machine={machine}
          connection={connections?.get(machine.id)}
          query={query}
        />
      ))}
    </div>
  )
}

function DeviceTree({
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
