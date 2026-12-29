import { ProviderIcon } from '../chat/ProviderIcon'
import type { IDockviewPanelHeaderProps } from 'dockview-react'
import { destination } from '../files/Transfers'
import { childPath } from '../../../../shared/browser'
import { Laptop, Monitor, SquareTerminal, MessageSquare, FileCode2, RefreshCw } from 'lucide-react'
import { TabCloseGlyph } from '../tab-bar/strip/TabCloseGlyph'
import { runKey, useRunStates } from '../../store/sessions'
import { useDesk } from '../../store/workspace'

export function TerminalTab({ api }: IDockviewPanelHeaderProps) {
  const tab = useDesk((s) => s.tabs.find((t) => t.id === api.id))
  const ended = tab?.ended
  const chat = tab?.kind === 'ai'
  const key = useDesk((s) => {
    if (!chat || !tab.sessionId) return
    const task = s.tasks.find((t) => t.id === tab.taskId)
    return task && runKey(task, tab.sessionId)
  })
  const running = useRunStates((states) => !!key && states[key] === 'running')
  const machine = useDesk((s) => s.machines.find((m) => m.id === tab?.machineId))
  const folder = tab?.kind === 'folder'
  const Device = tab?.machineId === 'local' ? Laptop : Monitor
  const file = tab?.kind === 'file'
  return (
    <div
      className={'aidesk-tab ' + (ended ? 'tab-ended' : '')}
      {...(folder && !tab.filePath && tab.cwd
        ? { ...destination({ machineId: tab.machineId, path: tab.cwd }), 'data-folder-tab': tab.id }
        : {})}
      title={
        (folder || file) && tab.cwd
          ? machine?.name + ' · ' + (tab.filePath ? childPath(tab.cwd, tab.filePath) : tab.cwd)
          : (tab?.title ?? api.title) + (ended ? ' · 已结束' : '')
      }
      onClick={() => api.setActive()}
    >
      {running && <RefreshCw className="spin tab-running" aria-label="执行中" />}
      {folder ? (
        <Device />
      ) : file ? (
        <FileCode2 />
      ) : chat ? (
        tab.provider ? (
          <ProviderIcon provider={tab.provider} />
        ) : (
          <MessageSquare />
        )
      ) : (
        <SquareTerminal />
      )}
      <span className="aidesk-tab-title">
        {folder ? (machine?.name ?? tab.title) : (tab?.title ?? api.title)}
      </span>
      {ended && <i className="tab-status" aria-label="已结束" />}
      <button
        className="aidesk-tab-close"
        title={folder ? '关闭文件夹' : file ? '关闭文件' : chat ? '关闭对话' : '关闭终端'}
        onClick={(e) => {
          e.stopPropagation()
          api.close()
        }}
      >
        <TabCloseGlyph isPinned={false} />
      </button>
    </div>
  )
}
