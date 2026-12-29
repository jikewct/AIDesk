import { useRef, useState } from 'react'
import { History, MessageSquare, X } from 'lucide-react'
import type { ProjectSession } from '@aidesk/runtime-sdk'
import { refreshSessions } from '../../store/sessions'
import { useDesk } from '../../store/workspace'
import { useTaskContext } from '../pane-manager/TaskContext'
import { FloatingPopup } from '../ui/FloatingPopup'
import './chat.css'

export function HistoryButton({ onOpen, project }: { project?: string; onOpen?: () => void }) {
  const context = useTaskContext()
  const taskId = project ?? context.taskId
  const task = useDesk((state) => state.tasks.find((item) => item.id === taskId))
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<ProjectSession[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  return (
    <>
      <button
        ref={anchor}
        title="历史会话"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={!task?.projectId}
        onClick={async () => {
          if (open) {
            setOpen(false)
            return
          }
          setOpen(true)
          setLoading(true)
          setError('')
          try {
            setItems(await refreshSessions(task!))
          } catch (error) {
            setError(String((error as Error).message))
          } finally {
            setLoading(false)
          }
        }}
      >
        <History />
      </button>
      {open && (
        <FloatingPopup
          anchor={anchor.current}
          placement="bottom-start"
          label="AI 历史会话"
          role="dialog"
          width={350}
          className="chat-history"
          onClose={() => setOpen(false)}
        >
          <header>
            <strong>项目历史会话</strong>
            <button title="关闭历史" onClick={() => setOpen(false)}>
              <X />
            </button>
          </header>
          {loading ? (
            <p>正在读取…</p>
          ) : error ? (
            <p role="alert">{error}</p>
          ) : !items.length ? (
            <p>这个项目还没有历史会话</p>
          ) : (
            items.map((item) => (
              <button
                key={item.id}
                data-session-id={item.id}
                onClick={() => {
                  onOpen?.()
                  useDesk.getState().createChat(taskId, item.id, item.title)
                  setOpen(false)
                }}
              >
                <MessageSquare />
                <span>
                  <strong>{item.title}</strong>
                  <small>{new Date(item.updatedAt * 1000).toLocaleString()}</small>
                </span>
              </button>
            ))
          )}
        </FloatingPopup>
      )}
    </>
  )
}
