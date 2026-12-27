import { useRef, useState } from 'react'
import type { IDockviewHeaderActionsProps } from 'dockview-react'
import { ChevronDown, MessageSquare, RotateCw, SquareTerminal } from 'lucide-react'
import { canOpenTerminal } from '../../../../shared/api'
import { useDesk } from '../../store/workspace'
import { useTaskContext } from './TaskContext'
import { HistoryButton } from '../chat/HistoryButton'
import { FloatingPopup } from '../ui/FloatingPopup'

export function GroupHeaderActions({ activePanel, group }: IDockviewHeaderActionsProps) {
  const { taskId } = useTaskContext()
  const { create, createChat, tabs, tasks, machines } = useDesk()
  const [menu, showMenu] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const tab = tabs.find((t) => t.id === activePanel?.id)
  const task = tasks.find((t) => t.id === taskId)
  const enabled = canOpenTerminal(machines.find((m) => m.id === task?.machineId))
  const open = () => {
    group.api.setActive()
    create(taskId)
  }
  return (
    <div className="aidesk-group-actions">
      {tab?.kind === 'terminal' && tab.ended && (
        <button title="新建连接" disabled={!enabled} onClick={open}>
          <RotateCw />
        </button>
      )}
      <button
        ref={anchor}
        className="new-tab-trigger"
        title="新建标签页"
        aria-haspopup="menu"
        aria-expanded={menu}
        onClick={() => showMenu(!menu)}
      >
        <ChevronDown />
      </button>
      <HistoryButton onOpen={() => group.api.setActive()} />
      {menu && (
        <FloatingPopup anchor={anchor.current} label="新建标签页" onClose={() => showMenu(false)}>
          <button
            role="menuitem"
            disabled={!enabled}
            onClick={() => {
              showMenu(false)
              open()
            }}
          >
            <SquareTerminal />
            新建终端
          </button>
          <button
            role="menuitem"
            title="新建 AI 对话"
            disabled={!task?.cwd||!task.projectId}
            onClick={() => {
              showMenu(false)
              group.api.setActive()
              createChat(taskId)
            }}
          >
            <MessageSquare />
            新建 AI 对话
          </button>
        </FloatingPopup>
      )}
    </div>
  )
}
