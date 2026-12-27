import { useEffect, useState } from 'react'
import type { IDockviewPanelProps } from 'dockview-react'
import { TerminalPane } from '../terminal-pane/TerminalPane'
import { useDesk } from '../../store/workspace'
import { useTaskContext } from './TaskContext'

export function DockviewTerminalPane({ api, params }: IDockviewPanelProps<{ tabId: string }>) {
  const tab = useDesk((s) => s.tabs.find((t) => t.id === params.tabId))
  const task = useTaskContext()
  const [visible, setVisible] = useState(api.isVisible)
  useEffect(() => {
    const listener = api.onDidVisibilityChange((e) => setVisible(e.isVisible))
    return () => listener.dispose()
  }, [api])
  if (!tab) return null
  return (
    <div className="terminal-host" data-panel-id={api.id}>
      <TerminalPane tab={tab} visible={visible && task.visible} />
    </div>
  )
}
