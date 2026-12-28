import { ProviderIcon } from '../chat/ProviderIcon'
import type { IDockviewPanelHeaderProps } from 'dockview-react'
import { SquareTerminal, MessageSquare, FileCode2 } from 'lucide-react'
import { TabCloseGlyph } from '../tab-bar/strip/TabCloseGlyph'
import { useDesk } from '../../store/workspace'

export function TerminalTab({ api }: IDockviewPanelHeaderProps) {
  const tab = useDesk((s) => s.tabs.find((t) => t.id === api.id))
  const ended = tab?.ended
  const chat = tab?.kind === 'ai'
  const file = tab?.kind === 'file'
  return (
    <div
      className={'aidesk-tab ' + (ended ? 'tab-ended' : '')}
      title={(tab?.title ?? api.title) + (ended ? ' · 已结束' : '')}
      onClick={() => api.setActive()}
    >
      {file ? (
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
      <span className="aidesk-tab-title">{tab?.title ?? api.title}</span>
      {ended && <i className="tab-status" aria-label="已结束" />}
      <button
        className="aidesk-tab-close"
        title={file ? '关闭文件' : chat ? '关闭对话' : '关闭终端'}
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
