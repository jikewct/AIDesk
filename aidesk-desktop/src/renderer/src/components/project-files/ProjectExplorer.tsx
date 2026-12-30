import {canOpenTerminal} from '../../../../shared/api'
import { useEffect, useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  Copy,
  Eye,
  EyeOff,
  File,
  FileCode2,
  FilePlus2,
  FolderPlus,
  FileJson2,
  FileText,
  Folder,
  FolderOpen,
  FolderTree,
  Link,
  PanelRightClose,
  RefreshCw
} from 'lucide-react'
import type { ProjectEntry, ProjectListing } from '../../../../shared/project-files'
import { useSelection, useDesk } from '../../store/workspace'
import { FloatingPopup } from '../ui/FloatingPopup'
import { CreateEntryDialog } from './CreateEntryDialog'
import './project-files.css'

const message = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+': (?:Error: )?/,
    ''
  )
export function ProjectExplorer({
  width,
  close,
  resize
}: {
  width: number
  close: () => void
  resize: (value: number) => void
}) {
  const { target } = useSelection('项目')
  const { tasks, machines } = useDesk()
  const task = tasks.find((task) => task.id === target.taskId)
  const machine = machines.find((machine) => machine.id === target.machineId)
  return (
    <section className="project-explorer" style={{ width }} aria-label="项目文件">
      <div
        className="project-resizer"
        role="separator"
        aria-label="调整项目文件面板宽度"
        aria-orientation="vertical"
        tabIndex={0}
        onPointerDown={(event) => {
          event.preventDefault()
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId))
            resize(window.innerWidth - event.clientX)
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowLeft') {
            event.preventDefault()
            resize(width + 20)
          } else if (event.key === 'ArrowRight') {
            event.preventDefault()
            resize(width - 20)
          }
        }}
      />
      <header className="titlebar project-titlebar">
        <FolderTree />
        <strong>项目文件</strong>
        <button title="收起项目文件" onClick={close}>
          <PanelRightClose />
        </button>
      </header>
      {task && machine && !canOpenTerminal(machine) ? (
        <div className="project-files-empty">
          <FolderTree />
          <p>设备暂不可连接，请刷新设备列表。</p>
        </div>
      ) : task?.cwd ? (
        <FileTree
          key={`${task.machineId}/${task.cwd}`}
          root={task.cwd}
          machineId={task.machineId}
          taskId={task.id}
          name={task.name}
          deviceName={machine?.name ?? ''}
        />
      ) : (
        <div className="project-files-empty">
          <FolderTree />
          <p>{task ? '该项目尚未绑定目录' : '选择项目，查看目录和文件'}</p>
        </div>
      )}
    </section>
  )
}

type Node = { listing?: ProjectListing; loading: boolean; error?: string }
function FileTree({
  root,
  machineId,
  taskId,
  name,
  deviceName
}: {
  root: string
  machineId: string
  taskId: string
  name: string
  deviceName: string
}) {
  const [nodes, setNodes] = useState<Record<string, Node>>({})
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['']))
  const [selected, setSelected] = useState('')
  const [hidden, setHidden] = useState(
    () => localStorage.getItem('project-files-hidden') === 'true'
  )
  const [notice, setNotice] = useState('')
  const [menu, setMenu] = useState<{
    anchor: HTMLElement
    point: { x: number; y: number }
    parent: string
  }>()
  const [creating, setCreating] = useState<{ parent: string; kind: 'file' | 'directory' }>()
  const alive = useRef(true)
  const requests = useRef(new Map<string, number>())
  const sequence = useRef(0)
  const state = useRef({ expanded, hidden })
  state.current = { expanded, hidden }
  const refreshRef = useRef<() => void>(() => {})
  async function load(path: string, showHidden = state.current.hidden) {
    const version = ++sequence.current
    requests.current.set(path, version)
    setNodes((current) => ({
      ...current,
      [path]: { ...current[path], loading: true, error: undefined }
    }))
    try {
      const listing = await window.desk.listProjectFiles({
        machineId,
        root,
        relativePath: path,
        showHidden
      })
      if (alive.current && requests.current.get(path) === version)
        setNodes((current) => ({ ...current, [path]: { listing, loading: false } }))
    } catch (error) {
      if (alive.current && requests.current.get(path) === version)
        setNodes((current) => ({
          ...current,
          [path]: { ...current[path], loading: false, error: message(error) }
        }))
    }
  }
  function refresh() {
    setNotice('')
    // Refresh the root and currently expanded branches, never recursively scan the project.
    for (const path of state.current.expanded) void load(path)
    if (!state.current.expanded.has('')) void load('')
  }
  refreshRef.current = refresh
  useEffect(() => {
    alive.current = true
    void load('')
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => refreshRef.current(), 250)
    }
    window.addEventListener('focus', schedule)
    const changed=(event:Event)=>{if((event as CustomEvent).detail===taskId)schedule()}
    window.addEventListener('ai-completed',changed)
    return () => {
      alive.current = false
      if (timer) clearTimeout(timer)
      window.removeEventListener('focus', schedule)
      window.removeEventListener('ai-completed',changed)
    }
  }, [machineId, root])
  function toggle(path: string) {
    const next = new Set(expanded)
    if (next.has(path)) next.delete(path)
    else {
      next.add(path)
      if (!nodes[path]?.loading) void load(path)
    }
    setExpanded(next)
  }
  function showHidden() {
    const next = !hidden
    setHidden(next)
    localStorage.setItem('project-files-hidden', String(next))
    requests.current.clear()
    setNodes({})
    setExpanded(new Set(['']))
    void load('', next)
  }
  async function copyPath() {
    try {
      await navigator.clipboard.writeText(selected || root)
      setNotice('路径已复制')
    } catch {
      setNotice('无法复制路径')
    }
  }
  function contextMenu(event: React.MouseEvent<HTMLElement>, parent: string) {
    event.preventDefault()
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    setMenu({
      anchor: event.currentTarget,
      point:
        event.clientX || event.clientY
          ? { x: event.clientX, y: event.clientY }
          : { x: rect.left + 20, y: rect.bottom },
      parent
    })
  }
  async function created(entry: ProjectEntry) {
    const parent = creating?.parent ?? ''
    const show = hidden || entry.name.startsWith('.')
    if (show !== hidden) {
      setHidden(show)
      localStorage.setItem('project-files-hidden', String(show))
    }
    setSelected(entry.relativePath)
    setExpanded((current) => new Set([...current, '', parent]))
    await load(parent, show)
    if (show !== hidden && parent) await load('', show)
    if (entry.kind === 'file') useDesk.getState().openFile(taskId, entry.relativePath, entry.name)
  }
  function row(entry: ProjectEntry, depth: number) {
    const directory = entry.kind === 'directory',
      open = expanded.has(entry.relativePath)
    const node = nodes[entry.relativePath]
    const Icon = directory
      ? open
        ? FolderOpen
        : Folder
      : entry.kind === 'symlink'
        ? Link
        : /\.(tsx?|jsx?|py|rs|go|sh|css|html|vue)$/i.test(entry.name)
          ? FileCode2
          : /\.(json|jsonl|ya?ml|toml)$/i.test(entry.name)
            ? FileJson2
            : /\.(md|txt|log)$/i.test(entry.name)
              ? FileText
              : File
    return (
      <div
        key={entry.relativePath}
        role="treeitem"
        aria-expanded={directory ? open : undefined}
        aria-selected={selected === entry.relativePath}
      >
        <button
          className={
            'project-node ' +
            (directory ? 'folder-node' : 'file-node') +
            (selected === entry.relativePath ? ' selected' : '')
          }
          style={{ paddingLeft: 10 + depth * 14 }}
          data-project-path={entry.relativePath}
          onContextMenu={(event) => {
            setSelected(entry.relativePath)
            contextMenu(
              event,
              directory
                ? entry.relativePath
                : entry.relativePath.includes('/')
                  ? entry.relativePath.slice(0, entry.relativePath.lastIndexOf('/'))
                  : ''
            )
          }}
          title={
            entry.kind === 'symlink'
              ? `${entry.relativePath} · 符号链接暂不展开`
              : entry.relativePath
          }
          onClick={() => {
            setSelected(entry.relativePath)
            if (directory) toggle(entry.relativePath)
            else if (entry.kind === 'file')
              useDesk.getState().openFile(taskId, entry.relativePath, entry.name)
          }}
          onKeyDown={(event) => {
            const tree = event.currentTarget.closest('[role=tree]')
            const items = [...(tree?.querySelectorAll<HTMLButtonElement>('.project-node') ?? [])]
            const index = items.indexOf(event.currentTarget)
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              items[index + (event.key === 'ArrowDown' ? 1 : -1)]?.focus()
            } else if (event.key === 'Home' || event.key === 'End') {
              event.preventDefault()
              items[event.key === 'Home' ? 0 : items.length - 1]?.focus()
            } else if (event.key === 'ArrowRight' && directory && !open) {
              event.preventDefault()
              toggle(entry.relativePath)
            } else if (event.key === 'ArrowLeft') {
              event.preventDefault()
              if (directory && open) toggle(entry.relativePath)
              else
                event.currentTarget.parentElement?.parentElement
                  ?.closest('[role=treeitem]')
                  ?.querySelector<HTMLButtonElement>('.project-node')
                  ?.focus()
            }
          }}
        >
          <span className="project-node-chevron">
            {directory && (open ? <ChevronDown /> : <ChevronRight />)}
          </span>
          <Icon />
          <span>{entry.name}</span>
          {node?.loading && <RefreshCw className="spin project-node-loading" />}
        </button>
        {directory && open && <div role="group">{branch(entry.relativePath, depth + 1)}</div>}
      </div>
    )
  }
  function branch(path: string, depth: number): React.ReactNode {
    const node = nodes[path]
    if (!node || (node.loading && !node.listing))
      return (
        <p className="project-tree-note" style={{ paddingLeft: 28 + depth * 14 }}>
          正在读取…
        </p>
      )
    if (node.error)
      return (
        <div className="project-tree-error" role="status" style={{ paddingLeft: 18 + depth * 14 }}>
          <span>{node.error}</span>
          <button onClick={() => load(path)}>重试</button>
        </div>
      )
    return (
      <>
        {node.listing?.entries.map((entry) => row(entry, depth))}
        {!node.listing?.entries.length && (
          <p className="project-tree-note" style={{ paddingLeft: 28 + depth * 14 }}>
            空文件夹
          </p>
        )}
        {node.listing?.truncated && <p className="project-tree-note">仅显示前 1000 项</p>}
      </>
    )
  }
  return (
    <>
      <div className="project-tree-toolbar">
        <span title={root}>{name}</span>
        <button title={hidden ? '隐藏隐藏文件' : '显示隐藏文件'} onClick={showHidden}>
          {hidden ? <EyeOff /> : <Eye />}
        </button>
        <button title="折叠全部文件夹" onClick={() => setExpanded(new Set(['']))}>
          <ChevronsDownUp />
        </button>
        <button title="刷新项目文件" onClick={refresh}>
          <RefreshCw className={nodes['']?.loading ? 'spin' : ''} />
        </button>
      </div>
      <div
        className="project-tree scrollbar-sleek"
        role="tree"
        aria-label={`${name} 文件树`}
        onContextMenu={(event) => contextMenu(event, '')}
      >
        <div role="treeitem" aria-expanded={expanded.has('')}>
          <button
            className="project-root project-node"
            title={root}
            onClick={() => toggle('')}
            onContextMenu={(event) => contextMenu(event, '')}
          >
            <span className="project-node-chevron">
              {expanded.has('') ? <ChevronDown /> : <ChevronRight />}
            </span>
            <FolderOpen />
            <strong>{name}</strong>
          </button>
          {expanded.has('') && <div role="group">{branch('', 1)}</div>}
        </div>
      </div>
      <div className="project-tree-footer">
        <span title={selected || root}>{notice || selected || deviceName}</span>
        <button title="复制所选相对路径或项目路径" onClick={copyPath}>
          <Copy />
        </button>
      </div>
      {menu && (
        <FloatingPopup
          anchor={menu.anchor}
          point={menu.point}
          label="项目文件操作"
          onClose={() => setMenu(undefined)}
        >
          <span className="floating-popup-label" title={menu.parent || root}>
            {menu.parent || name}
          </span>
          <button
            role="menuitem"
            onClick={() => {
              setCreating({ parent: menu.parent, kind: 'file' })
              setMenu(undefined)
            }}
          >
            <FilePlus2 />
            新建文件
          </button>
          <button
            role="menuitem"
            onClick={() => {
              setCreating({ parent: menu.parent, kind: 'directory' })
              setMenu(undefined)
            }}
          >
            <FolderPlus />
            新建文件夹
          </button>
        </FloatingPopup>
      )}
      {creating && (
        <CreateEntryDialog
          root={root}
          machineId={machineId}
          parent={creating.parent}
          kind={creating.kind}
          onClose={() => setCreating(undefined)}
          onCreated={created}
        />
      )}
    </>
  )
}
