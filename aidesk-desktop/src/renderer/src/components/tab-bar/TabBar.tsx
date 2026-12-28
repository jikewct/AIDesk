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
  toggleFiles: () => void
}) {
  const { target, tasks, machines, tabs, activeByTask, close, create, select } = useDesk()
  const task = tasks.find((t) => t.id === target.taskId)
  const machine = machines.find((m) => m.id === target.machineId)
  const docked = task && tabs.some((tab) => tab.taskId === task.id)
  const Icon = machine?.id === LOCAL_MACHINE.id ? Laptop : Monitor
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]') || !task) return
      const command = e.metaKey || (e.ctrlKey && e.shiftKey)
      if (!command) return
      if (e.key.toLowerCase() === 'w' && activeByTask[task.id]) {
        e.preventDefault()
        close(activeByTask[task.id]!)
      }
      if (e.key.toLowerCase() === 't') {
        e.preventDefault()
        create(task.id)
      }
    }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  }, [task, activeByTask, close, create])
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
      {!docked && (
        <div className="workspace-breadcrumb">
          <button title="查看设备项目" onClick={() => select({ machineId: target.machineId })}>
            <Icon />
            <span>{machine?.name}</span>
          </button>
          {task && <span>{task.name}</span>}
        </div>
      )}
      <div className="workspace-tab-drag-handle" aria-hidden="true" />
      <button title={filesHidden ? '显示项目文件' : '隐藏项目文件'} onClick={toggleFiles}>
        <PanelRight />
      </button>
      <button title="打开终端设置" onClick={settings}>
        <Settings />
      </button>
    </header>
  )
}
