import { useEffect, useState } from 'react'
import type { UpdateStatus } from '../../shared/api'
import { UpdateNotice } from './components/update/UpdateNotice'
import { SettingsDialog } from './components/settings/SettingsDialog'
import { useDesk, type WorkspaceView } from './store/workspace'
import { useConnections } from './components/sidebar/ConnectionIndicator'
import {
  ProjectWorkspace,
  SessionWorkspace,
  FileWorkspace
} from './components/workspaces/Workspaces'

export function App() {
  const view = useDesk((s) => s.view)
  const machines = useDesk((s) => s.machines)
  const scope = useDesk((s) => s.account?.scope)
  const connections = useConnections(machines, scope)
  const refresh = useDesk((s) => s.refresh)
  // 首次进入才创建工作区。之后保留组件实例，避免销毁终端、草稿和分栏。
  const [visited, visit] = useState<WorkspaceView[]>([view])
  useEffect(() => {
    visit((previous) => (previous.includes(view) ? previous : [...previous, view]))
  }, [view])
  const mounted = (owner: WorkspaceView) => view === owner || visited.includes(owner)
  const [update, setUpdate] = useState<UpdateStatus>()
  const [settings, showSettings] = useState<boolean | string>(false)
  useEffect(() => {
    const manage = (event: Event) => showSettings((event as CustomEvent<string>).detail)
    window.addEventListener('manage-provider-accounts', manage)
    return () => window.removeEventListener('manage-provider-accounts', manage)
  }, [])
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
  useEffect(() => {
    if (!window.desk.softwareUpdate) return
    const unsubscribe = window.desk.onSoftwareUpdate(setUpdate)
    void window.desk.softwareUpdate('mounted')
    return unsubscribe
  }, [])
  useEffect(() => {
    void refresh(true)
    const timer = setInterval(() => void refresh(false, true), 15000)
    return () => clearInterval(timer)
  }, [refresh])
  return (
    <>
      {mounted('项目') && (
        <ProjectWorkspace connections={connections} settings={() => showSettings(true)} />
      )}
      {mounted('会话') && <SessionWorkspace settings={() => showSettings(true)} />}
      {mounted('文件') && (
        <FileWorkspace connections={connections} settings={() => showSettings(true)} />
      )}
      {!settings && <UpdateNotice status={update} />}
      {settings && (
        <SettingsDialog
          providerMachine={typeof settings === 'string' ? settings : undefined}
          updateStatus={update}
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
