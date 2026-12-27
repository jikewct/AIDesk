import { useCallback, useEffect, useRef, useState } from 'react'
import {
  DockviewReact,
  themeLight,
  type DockviewApi,
  type DockviewReadyEvent
} from 'dockview-react'
import 'dockview-react/dist/styles/dockview.css'
import './pane-manager.css'
import { DockviewTerminalPane } from './DockviewTerminalPane'
import { TerminalTab } from './TerminalTab'
import { GroupHeaderActions } from './GroupHeaderActions'
import { Watermark, DeviceOverview } from './Watermark'
import { FilePreview } from '../project-files/FilePreview'
import { ChatPane } from '../chat/ChatPane'
import { TaskContext } from './TaskContext'
import { useDesk } from '../../store/workspace'

// Each task keeps its own Dockview mounted so switching tasks never tears down a PTY.
export function PaneManager() {
  const tasks = useDesk((s) => s.tasks)
  const taskId = useDesk((s) => s.target.taskId)
  return (
    <div className="pane-manager">
      {!taskId && <DeviceOverview />}
      {tasks.map((task) => (
        <TaskWorkspace key={task.id} taskId={task.id} visible={task.id === taskId} />
      ))}
    </div>
  )
}

function TaskWorkspace({ taskId, visible }: { taskId: string; visible: boolean }) {
  const apiRef = useRef<DockviewApi | null>(null)
  const listeners = useRef<{ dispose(): void }[]>([])
  const [ready, setReady] = useState(false)
  const tabs = useDesk((s) => s.tabs)
  const active = useDesk((s) => s.activeByTask[taskId])
  useEffect(() => {
    if (!visible) return
    const state = useDesk.getState()
    const task = state.tasks.find((item) => item.id === taskId)
    if (
      task?.cwd && task.projectId &&
      !state.tabs.some((tab) => tab.taskId === taskId)
    )
      state.createChat(taskId)
  }, [visible, taskId])
  const onReady = useCallback(
    ({ api }: DockviewReadyEvent) => {
      apiRef.current = api
      listeners.current = [
        api.onDidActivePanelChange((event) => {
          if (event.panel) useDesk.getState().activate(taskId, event.panel.id)
        }),
        api.onDidRemovePanel((panel) => useDesk.getState().close(panel.id))
      ]
      setReady(true)
    },
    [taskId]
  )

  useEffect(
    () => () => {
      listeners.current.forEach((listener) => listener.dispose())
    },
    []
  )

  useEffect(() => {
    const api = apiRef.current
    if (!api) return
    const current = useDesk.getState().tabs.filter((t) => t.taskId === taskId)
    const ids = new Set(current.map((t) => t.id))
    for (const tab of current) {
      const panel = api.getPanel(tab.id)
      if (panel && panel.title !== tab.title) panel.api.setTitle(tab.title)
    }
    for (const panel of [...api.panels]) {
      if (!ids.has(panel.id)) api.removePanel(panel)
    }
    for (const tab of current) {
      if (!api.getPanel(tab.id)) {
        api.addPanel({
          id: tab.id,
          component: tab.kind,
          title: tab.title,
          params: { tabId: tab.id },
          renderer: 'always'
        })
      }
    }
  }, [tabs, ready, taskId])

  useEffect(() => {
    const api = apiRef.current
    if (!api || !active) return
    const panel = api.getPanel(active)
    if (panel && !panel.api.isActive) panel.api.setActive()
    if (!visible) return
    const frame = requestAnimationFrame(() => {
      document
        .querySelector<HTMLTextAreaElement>(
          `[data-panel-id="${active}"] .xterm-helper-textarea, [data-chat-tab="${active}"] textarea`
        )
        ?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [active, visible, ready])

  return (
    <TaskContext.Provider value={{ taskId, visible }}>
      <div className="task-workspace" hidden={!visible} data-task-workspace={taskId}>
        <DockviewReact
          className="aidesk-dockview"
          components={{ terminal: DockviewTerminalPane, ai: ChatPane, file: FilePreview }}
          defaultTabComponent={TerminalTab}
          rightHeaderActionsComponent={GroupHeaderActions}
          watermarkComponent={Watermark}
          theme={themeLight}
          onReady={onReady}
          defaultRenderer="always"
          disableFloatingGroups
          hideBorders
        />
      </div>
    </TaskContext.Provider>
  )
}
