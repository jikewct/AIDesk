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
import { FolderPane } from '../files/FolderPane'
import { FilePreview } from '../project-files/FilePreview'
import { ChatPane } from '../chat/ChatPane'
import { TaskContext } from './TaskContext'
import { useShallow } from 'zustand/react/shallow'
import { useDesk, type WorkspaceView } from '../../store/workspace'

// 每个项目独立挂载，切换后保留已打开的分栏和终端。会话和文件各自使用一个工作区。
export function PaneManager() {
  const view = useDesk((s) => s.view)
  const taskId = useDesk((s) => s.target.taskId)
  const projects = useDesk(
    useShallow((s) => {
      const ids = new Set(s.tabs.filter((t) => t.view === '项目').map((t) => t.taskId))
      if (s.view === '项目' && s.target.taskId) ids.add(s.target.taskId)
      return [...ids]
    })
  )
  return (
    <div className="pane-manager">
      {!taskId &&
        (view === '项目' ? (
          <DeviceOverview />
        ) : (
          <div className="empty task-empty">
            <h2>{view === '文件' ? '选择设备浏览文件' : '选择会话继续对话'}</h2>
          </div>
        ))}
      {projects.map((id) => (
        <ViewDock
          key={id}
          owner="项目"
          projectTaskId={id}
          visible={view === '项目' && taskId === id}
        />
      ))}
      <ViewDock owner="会话" visible={view === '会话' && !!taskId} />
      <ViewDock owner="文件" visible={view === '文件' && !!taskId} />
    </div>
  )
}
function ViewDock({
  owner,
  visible,
  projectTaskId
}: {
  owner: WorkspaceView
  visible: boolean
  projectTaskId?: string
}) {
  const taskId =
    useDesk(
      (s) =>
        projectTaskId ?? (s.view === owner ? s.target.taskId : s.selections[owner]?.target.taskId)
    ) ?? ''
  const apiRef = useRef<DockviewApi | null>(null)
  const listeners = useRef<{ dispose(): void }[]>([])
  const [ready, setReady] = useState(false)
  const tabs = useDesk(
    useShallow((s) =>
      s.tabs.filter((t) => t.view === owner && (owner !== '项目' || t.taskId === projectTaskId))
    )
  )
  const active = useDesk((s) => (visible ? s.activeByTask[taskId] : undefined))
  useEffect(() => {
    if (!visible || owner !== '项目') return
    const state = useDesk.getState()
    const task = state.tasks.find((item) => item.id === taskId)
    if (
      task?.cwd &&
      task.projectId &&
      !state.tabs.some((tab) => tab.view === owner && tab.taskId === taskId)
    )
      state.createChat(taskId)
  }, [visible, taskId])
  const onReady = useCallback(
    ({ api }: DockviewReadyEvent) => {
      apiRef.current = api
      listeners.current = [
        api.onDidActivePanelChange((event) => {
          const state = useDesk.getState()
          if (state.view !== owner || (owner === '项目' && state.target.taskId !== projectTaskId))
            return
          const tab = state.tabs.find((t) => t.id === event.panel?.id)
          if (tab) state.activate(tab.taskId, tab.id)
        }),
        api.onDidRemovePanel((panel) => useDesk.getState().close(panel.id))
      ]
      setReady(true)
    },
    [owner, projectTaskId]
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
    const ids = new Set(tabs.map((t) => t.id))
    for (const tab of tabs) {
      const panel = api.getPanel(tab.id)
      if (panel && panel.title !== tab.title) panel.api.setTitle(tab.title)
    }
    for (const panel of [...api.panels]) {
      if (!ids.has(panel.id)) api.removePanel(panel)
    }
    for (const tab of tabs) {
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
  }, [tabs, ready])

  useEffect(() => {
    const api = apiRef.current
    if (!api || !active) return
    const panel = api.getPanel(active)
    if (panel && !panel.api.isActive) panel.api.setActive()
    if (!visible) return
    const frame = requestAnimationFrame(() => {
      document
        .querySelector<HTMLElement>(
          `[data-panel-id="${active}"] .xterm-helper-textarea, [data-chat-tab="${active}"] textarea, [data-file-list="${active}"]`
        )
        ?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [active, visible, ready])

  return (
    <TaskContext.Provider value={{ taskId, visible }}>
      <div
        className="task-workspace"
        hidden={!visible}
        data-view={owner}
        data-task-workspace={taskId}
      >
        <DockviewReact
          className="aidesk-dockview"
          components={{
            terminal: DockviewTerminalPane,
            ai: ChatPane,
            file: FilePreview,
            folder: FolderPane
          }}
          defaultTabComponent={TerminalTab}
          leftHeaderActionsComponent={GroupHeaderActions}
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
