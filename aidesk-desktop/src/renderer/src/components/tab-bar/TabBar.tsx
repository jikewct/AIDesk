import { useEffect } from 'react'
import { Laptop, Monitor, PanelLeft, PanelRight, Settings } from 'lucide-react'
import { LOCAL_MACHINE } from '../../../../shared/api'
import { useDesk } from '../../store/workspace'

export function TabBar({
  show,
  settings,
  filesHidden,
  toggleFiles
}: {
  show?: () => void
  settings: () => void
  filesHidden: boolean
  toggleFiles?: () => void
}) {
  const { view, target, tasks, machines, tabs, activeByTask, close, create, select } = useDesk()
  const task = tasks.find((t) => t.id === target.taskId)
  const machine = machines.find((m) => m.id === target.machineId)
  const docked =
    target.taskId &&
    tabs.some((t) => t.view === view && (view !== '项目' || t.taskId === target.taskId))
  const Icon = machine?.id === LOCAL_MACHINE.id ? Laptop : Monitor
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]') || !target.taskId) return
      const command = e.metaKey || (e.ctrlKey && e.shiftKey)
      if (!command) return
      if (e.key.toLowerCase() === 'w' && activeByTask[target.taskId]) {
        e.preventDefault()
        close(activeByTask[target.taskId]!)
      }
      if (e.key.toLowerCase() === 't' && view !== '文件') {
        e.preventDefault()
        if (task) create(task.id)
      }
    }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  }, [view, task, tabs, target, activeByTask, close, create])
  return (
    <header
      data-terminal-focus-release-surface="true"
      className={['titlebar bar', show && 'collapsed', docked && 'docked', filesHidden && 'edge']
        .filter(Boolean)
        .join(' ')}
    >
      {show && (
        <button title="展开侧栏" onClick={show}>
          <PanelLeft />
        </button>
      )}
      {!docked && view === '项目' && (
        <div className="workspace-breadcrumb">
          <button title="查看设备项目" onClick={() => select({ machineId: target.machineId })}>
            <Icon />
            <span>{machine?.name}</span>
          </button>
          {task && <span>{task.name}</span>}
        </div>
      )}
      <div className="workspace-tab-drag-handle" aria-hidden="true" />
      {view === '项目' && (
        <button title={filesHidden ? '显示项目文件' : '隐藏项目文件'} onClick={toggleFiles}>
          <PanelRight />
        </button>
      )}
      <button title="打开终端设置" onClick={settings}>
        <Settings />
      </button>
    </header>
  )
}
