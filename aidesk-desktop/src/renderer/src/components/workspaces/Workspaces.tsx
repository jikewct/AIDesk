import { useEffect, useState, type ReactNode } from 'react'
import type { Connections } from '../sidebar/ConnectionIndicator'
import { useDesk, type WorkspaceView } from '../../store/workspace'
import { Sidebar } from '../sidebar/Sidebar'
import { ProjectSidebar } from '../sidebar/ProjectSidebar'
import { FileSidebar } from '../sidebar/FileSidebar'
import { SessionSidebar } from '../sidebar/SessionSidebar'
import { TaskDialog } from '../sidebar/TaskDialog'
import { ProjectExplorer } from '../project-files/ProjectExplorer'
import { TabBar } from '../tab-bar/TabBar'
import { PaneManager } from '../pane-manager/PaneManager'
import { Transfers } from '../files/Transfers'

type Props = { settings: () => void; connections: Connections }

function WorkspaceFrame({
  view,
  settings,
  sidebar,
  children,
  explorer,
  filesHidden = true,
  toggleFiles
}: {
  view: WorkspaceView
  settings: () => void
  sidebar: (query: string) => ReactNode
  children?: ReactNode
  explorer?: ReactNode
  filesHidden?: boolean
  toggleFiles?: () => void
}) {
  const active = useDesk((s) => s.view === view)
  const widthKey = 'sidebar-width-' + view
  const [hidden, hide] = useState(false)
  const [width, setWidth] = useState(() => {
    const stored = Number(localStorage.getItem(widthKey) ?? localStorage.getItem('sidebar-width'))
    return stored >= 235 && stored <= window.innerWidth * 0.48 ? stored : 280
  })
  useEffect(() => {
    localStorage.setItem(widthKey, String(width))
  }, [width, widthKey])
  return (
    <div className="workspace-view" data-workspace={view} hidden={!active}>
      <div className="rail" hidden={hidden} style={{ width }}>
        <Sidebar view={view} active={active && !hidden} settings={settings} hide={() => hide(true)}>
          {sidebar}
        </Sidebar>
        <div
          className="handle"
          onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId))
              setWidth(Math.max(235, Math.min(window.innerWidth * 0.48, e.clientX)))
          }}
        />
      </div>
      <main>
        {active && (
          <TabBar
            settings={settings}
            show={hidden ? () => hide(false) : undefined}
            filesHidden={filesHidden}
            toggleFiles={toggleFiles}
          />
        )}
        <PaneManager view={view} />
        {children}
      </main>
      {explorer}
    </div>
  )
}

export function ProjectWorkspace({ settings, connections }: Props) {
  const [filesHidden, hideFiles] = useState(
    () => localStorage.getItem('project-files-collapsed') === 'true'
  )
  const [filesWidth, setFilesWidth] = useState(() => {
    const stored = Number(localStorage.getItem('project-files-width'))
    return stored >= 220 && stored <= 520 ? stored : 300
  })
  useEffect(() => {
    localStorage.setItem('project-files-collapsed', String(filesHidden))
  }, [filesHidden])
  useEffect(() => {
    localStorage.setItem('project-files-width', String(filesWidth))
  }, [filesWidth])
  return (
    <WorkspaceFrame
      view="项目"
      settings={settings}
      filesHidden={filesHidden}
      toggleFiles={() => hideFiles(!filesHidden)}
      sidebar={(query) => <ProjectSidebar connections={connections} query={query} />}
      explorer={
        !filesHidden && (
          <ProjectExplorer
            width={filesWidth}
            close={() => hideFiles(true)}
            resize={(value) =>
              setFilesWidth(Math.max(220, Math.min(520, window.innerWidth * 0.42, value)))
            }
          />
        )
      }
    >
      <TaskDialog />
    </WorkspaceFrame>
  )
}

export function SessionWorkspace({ settings }: Pick<Props, 'settings'>) {
  return (
    <WorkspaceFrame
      view="会话"
      settings={settings}
      sidebar={(query) => (
        <div className="tree scrollbar-sleek">
          <SessionSidebar query={query} />
        </div>
      )}
    />
  )
}

export function FileWorkspace({ settings, connections }: Props) {
  return (
    <WorkspaceFrame
      view="文件"
      settings={settings}
      sidebar={(query) => <FileSidebar connections={connections} query={query} />}
    >
      <Transfers />
    </WorkspaceFrame>
  )
}
