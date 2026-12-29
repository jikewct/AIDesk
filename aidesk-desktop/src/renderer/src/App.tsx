import { useEffect, useState } from 'react'
import { Sidebar } from './components/sidebar/Sidebar'
import { ProjectExplorer } from './components/project-files/ProjectExplorer'
import { TaskDialog } from './components/sidebar/TaskDialog'
import { TabBar } from './components/tab-bar/TabBar'
import { Transfers } from './components/files/Transfers'
import { PaneManager } from './components/pane-manager/PaneManager'
import { TerminalSettings } from './components/settings/terminal/TerminalSettings'
import { useDesk } from './store/workspace'

export function App() {
  const hideProjectExplorer = useDesk((s) => s.view !== '项目')
  const refresh = useDesk((s) => s.refresh)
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
  const [settings, showSettings] = useState(false)
  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ',' && !document.querySelector('dialog[open]')) {
        e.preventDefault()
        showSettings(true)
      }
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [])
  const [hidden, hide] = useState(false)
  const [width, setWidth] = useState(() => {
    const stored = Number(localStorage.getItem('sidebar-width'))
    return stored >= 235 && stored <= window.innerWidth * 0.48 ? stored : 280
  })
  useEffect(() => {
    localStorage.setItem('sidebar-width', String(width))
  }, [width])
  useEffect(() => {
    void refresh(true)
    const timer = setInterval(() => void refresh(false, true), 15000)
    return () => clearInterval(timer)
  }, [refresh])
  return (
    <>
      {!hidden && (
        <div className="rail" style={{ width }}>
          <Sidebar settings={() => showSettings(true)} hide={() => hide(true)} />
          <div
            className="handle"
            onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
            onPointerMove={(e) => {
              if (e.currentTarget.hasPointerCapture(e.pointerId))
                setWidth(Math.max(235, Math.min(window.innerWidth * 0.48, e.clientX)))
            }}
          />
        </div>
      )}
      <main>
        <TabBar
          settings={() => showSettings(true)}
          show={hidden ? () => hide(false) : undefined}
          filesHidden={filesHidden || hideProjectExplorer}
          toggleFiles={() => hideFiles(!filesHidden)}
        />
        <PaneManager />
        <Transfers />
      </main>
      {!filesHidden && !hideProjectExplorer && (
        <ProjectExplorer
          width={filesWidth}
          close={() => hideFiles(true)}
          resize={(value) =>
            setFilesWidth(Math.max(220, Math.min(520, window.innerWidth * 0.42, value)))
          }
        />
      )}
      <TaskDialog />
      {settings && (
        <TerminalSettings
          close={() => {
            showSettings(false)
            requestAnimationFrame(() =>
              document
                .querySelector<HTMLTextAreaElement>(
                  '.task-workspace:not([hidden]) .pane-manager-root:not([hidden]) textarea'
                )
                ?.focus()
            )
          }}
        />
      )}
    </>
  )
}
