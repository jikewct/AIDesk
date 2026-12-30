import { DeviceDetails } from '../account/Account'
import type { IWatermarkPanelProps } from 'dockview-react'
import {
  SquareTerminal,
  FolderPlus,
  Folder,
  ArrowUpRight,
  Plus,
  Laptop,
  Monitor,
  MessageSquare
} from 'lucide-react'
import { LOCAL_MACHINE, canOpenTerminal } from '../../../../shared/api'
import { useSelection, useDesk } from '../../store/workspace'
import { useTaskContext } from './TaskContext'
import { HistoryButton } from '../chat/HistoryButton'
import { labels } from '../sidebar/Sidebar'

export function Watermark(_props: IWatermarkPanelProps) {
  const { taskId } = useTaskContext()
  const { machines, tasks, create, createChat } = useDesk()
  const task = tasks.find((t) => t.id === taskId)
  const machine = machines.find((m) => m.id === task?.machineId)
  const canOpen = canOpenTerminal(machine)
  const canChat = !!task?.cwd && !!task.projectId
  return (
    <div className="empty task-empty">
      <span className="empty-icon">
        <MessageSquare />
      </span>
      <h2>今天想完成什么？</h2>
      <p>
        在 {machine?.name} · {task?.name} 中开始你的工作
      </p>
      <button
        className="primary"
        title="新建 AI 对话"
        disabled={!canChat}
        onClick={() => createChat(taskId)}
      >
        <MessageSquare />
        新建对话
      </button>
      {!canChat && (
        <p>{!canOpen ? '设备暂不可连接，请刷新设备列表。' : '此设备暂不支持 AI 对话'}</p>
      )}
      <div className="task-capabilities">
        <HistoryButton />
        <button title="新建终端" disabled={!canOpen} onClick={() => create(taskId)}>
          <SquareTerminal />
          打开终端
        </button>
      </div>
    </div>
  )
}

export function DeviceOverview() {
  const { target } = useSelection('项目')
  const { machines, tasks, tabs, select, editTask } = useDesk()
  const machine = machines.find((m) => m.id === target.machineId)
  const children = tasks.filter((t) => t.machineId === target.machineId)
  const Icon = machine?.id === LOCAL_MACHINE.id ? Laptop : Monitor
  return (
    <div className="device-overview scrollbar-sleek">
      <div className="overview-content">
        <span className="overview-eyebrow">你的设备工作台</span>
        <h1>
          <Icon />
          {machine?.name ?? '选择设备'}
        </h1>
        <div className="overview-status">
          <i className={machine?.status} />
          {machine ? labels[machine.status] : '等待设备'}
          <span>·</span>
          {children.length} 个项目
        </div>
        {machine && <DeviceDetails key={machine.id} machine={machine} />}
        <div className="overview-heading">
          <h2>项目</h2>
          <button
            disabled={!canOpenTerminal(machine)}
            title="新建项目"
            onClick={() => editTask({ machineId: target.machineId, mode: 'create' })}
          >
            <Plus />
            新建项目
          </button>
        </div>
        {children.length ? (
          <div className="task-cards">
            {children.map((task) => {
              const count = tabs.filter((t) => t.view === '项目' && t.taskId === task.id).length
              return (
                <button
                  className="task-card"
                  key={task.id}
                  onClick={() => select({ machineId: task.machineId, taskId: task.id })}
                >
                  <span className="task-card-icon">
                    <Folder />
                  </span>
                  <span>
                    <strong>{task.name}</strong>
                    <small>{count ? `${count} 个标签页` : '打开项目工作区'}</small>
                  </span>
                  <ArrowUpRight />
                </button>
              )
            })}
          </div>
        ) : (
          <div className="overview-empty">
            <FolderPlus />
            <h2>从一个新项目开始</h2>
            <p>选择项目目录，开始工作。</p>
            <button
              disabled={!canOpenTerminal(machine)}
              className="primary"
              onClick={() => editTask({ machineId: target.machineId, mode: 'create' })}
            >
              <Plus />
              创建第一个项目
            </button>
          </div>
        )}
        <p className="overview-note">
          每个项目独立保留标签与分屏，切换项目时终端继续运行。
        </p>
      </div>
    </div>
  )
}
