import { useState, type ReactNode } from 'react'
import { Search, Settings, PanelLeft } from 'lucide-react'
import { AccountButton } from '../account/Account'
import { MacPermissions } from './MacPermissions'
import { useDesk, views, type WorkspaceView } from '../../store/workspace'

export const labels = {
  online: '在线',
  offline: '离线',
  unknown: '状态未知',
  unreachable: '探测未响应'
}

export function Sidebar({
  view,
  active,
  hide,
  settings,
  children
}: {
  view: WorkspaceView
  active: boolean
  hide: () => void
  settings: () => void
  children: (query: string) => ReactNode
}) {
  const switchView = useDesk((s) => s.switchView)
  const [query, search] = useState('')
  const placeholder =
    view === '文件'
      ? '搜索设备或文件夹'
      : view === '会话'
        ? '搜索会话、项目或设备'
        : '搜索设备、项目或会话'
  return (
    <aside>
      {active && (
        <>
          <header className="titlebar-left">
            <strong>AIDesk</strong>
            <button title="收起侧栏" onClick={hide}>
              <PanelLeft />
            </button>
          </header>
          {window.desk.macPermissions && <MacPermissions />}
          <label className="search">
            <Search />
            <input
              aria-label={placeholder}
              placeholder={placeholder}
              value={query}
              onChange={(e) => search(e.target.value)}
            />
            <kbd>⌕</kbd>
          </label>
          <div className="view-switch">
            {views.map((v) => (
              <button key={v} aria-pressed={v === view} onClick={() => switchView(v)}>
                {v}
              </button>
            ))}
          </div>
        </>
      )}
      {children(query)}
      {active && (
        <div className="sidebar-footer">
          <AccountButton />
          <button title="终端设置" onClick={settings}>
            <Settings />
          </button>
        </div>
      )}
    </aside>
  )
}
