import { useState } from 'react'
import { X } from 'lucide-react'
import type { UpdateStatus } from '../../../../shared/api'
import './update-notice.css'

export function UpdateNotice({ status }: { status?: UpdateStatus }) {
  const [expanded, setExpanded] = useState(false)
  if (!status?.notice) return null
  const { version, notes } = status.notice
  return (
    <section className="update-notice" aria-label="可用更新" aria-live="polite">
      <button
        className="update-dismiss"
        disabled={status.busy}
        aria-label="关闭更新提示"
        title="关闭更新提示"
        onClick={() => void window.desk.softwareUpdate?.('dismiss')}
      >
        <X />
      </button>
      <h2>可用更新</h2>
      <p className="update-version">AIDesk v{version} 已准备就绪</p>
      <p>更新会中断远控和终端连接。</p>
      <button
        className="update-notes-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? '收起说明' : '发行说明'}
      </button>
      {expanded && <div className="update-notes">{notes.trim() || '此版本暂无发行说明。'}</div>}
      <button
        className="update-install"
        disabled={status.busy}
        onClick={() => void window.desk.softwareUpdate?.('click')}
      >
        {status.busy ? status.label : '更新'}
      </button>
    </section>
  )
}
