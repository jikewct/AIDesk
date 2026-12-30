import { useEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  ChevronRight,
  Folder,
  MessageSquare,
  Plus,
  Pencil,
  Trash2,
  SquareTerminal,
  Check,
  LoaderCircle,
  CircleAlert,
  Pause
} from 'lucide-react'
import type { AISession } from '@aidesk/runtime-sdk'
import { useSelection, useDesk, type Task, type Tab } from '../../store/workspace'
import { projectError } from '../../store/projects'
import {
  aiContext,
  recordRun,
  refreshSessions,
  runKey,
  stillCurrent,
  useRunStates
} from '../../store/sessions'
import { FloatingPopup } from '../ui/FloatingPopup'
import { ProviderIcon } from '../chat/ProviderIcon'

type SessionRef = { id: string; title: string }

function Activity({ task, tab, info }: { task: Task; tab: Tab; info?: AISession }) {
  const state = useRunStates((s) => (tab.sessionId ? s[runKey(task, tab.sessionId)] : undefined))
  const Icon =
    state === 'running'
      ? LoaderCircle
      : state === 'error'
        ? CircleAlert
        : state === 'interrupted'
          ? Pause
          : state === 'idle'
            ? Check
            : undefined
  const label =
    state === 'running'
      ? '执行中'
      : state === 'error'
        ? '失败'
        : state === 'interrupted'
          ? '已停止'
          : '已完成'
  return (
    <span className="session-activity">
      {Icon && <Icon aria-label={label} className={state === 'running' ? 'spin' : ''} />}
      {info?.provider ? <ProviderIcon provider={info.provider} /> : <MessageSquare />}
    </span>
  )
}

function updatedTime(timestamp: number) {
  const minutes = Math.floor((Date.now() - timestamp) / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return minutes + '分钟'
  if (minutes < 1440) return Math.floor(minutes / 60) + '小时'
  return new Date(timestamp).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
}

export function ProjectRow({
  task,
  online,
  chats,
  searching
}: {
  task: Task
  online: boolean
  chats: Tab[]
  searching: boolean
}) {
  const { target, activeByTask } = useSelection('项目')
  const { tabs, select, activate, editTask, createChat, create } = useDesk()
  const aiReady = useDesk(
    (s) =>
      online &&
      !!task.endpointId &&
      s.machines.find((m) => m.id === task.machineId)?.endpointId === task.endpointId &&
      !s.machines.find((m) => m.id === 'local')?.legacyAiHost
  )
  const scope = useDesk((s) => (task.machineId === 'local' ? undefined : s.account?.scope))
  const selected = target.taskId === task.id
  const running = tabs.filter(
    (t) => t.view === '项目' && t.taskId === task.id && t.kind === 'terminal' && !t.ended
  ).length
  const key = 'aidesk-agents-collapsed-' + (scope ?? 'local') + '-' + task.id
  const [collapsed, collapse] = useState(() => localStorage.getItem(key) === '1')
  const [details, setDetails] = useState<Map<string, AISession>>(new Map())
  const [error, setError] = useState('')
  const [menu, setMenu] = useState<{
    point: { x: number; y: number }
    anchor: HTMLElement
    session?: SessionRef
  }>()
  const [edit, setEdit] = useState<{ item: SessionRef; remove: boolean }>()
  const [busy, setBusy] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const shown = searching || !collapsed
  const active = activeByTask[task.id]
  const preview = chats.find((tab) => tab.id === active) ?? chats[0]
  // 只有已打开的会话需要状态更新，搜索和折叠不改变订阅范围。
  const watchIds = useDesk(
    useShallow((state) =>
      state.tabs.flatMap((tab) =>
        tab.view === '项目' && tab.kind === 'ai' && tab.taskId === task.id && tab.sessionId
          ? [tab.sessionId]
          : []
      )
    )
  )
  function toggle(value: boolean) {
    collapse(!value)
    localStorage.setItem(key, value ? '0' : '1')
  }
  function focusChat(tab: Tab) {
    select({ machineId: task.machineId, taskId: task.id })
    activate(task.id, tab.id)
  }
  useEffect(() => {
    setError('')
    setDetails(new Map())
    if (!aiReady || !task.projectId || !watchIds.length) return
    const ids = new Set(watchIds)
    const owner = aiContext(task)
    return window.desk.ai.watch(
      owner,
      (items) => {
        if (!stillCurrent(owner)) return
        setError('')
        const open = items.filter((item) => ids.has(item.session_id))
        setDetails(new Map(open.map((item) => [item.session_id, item])))
        const desk = useDesk.getState()
        for (const item of open) {
          const tab = desk.tabs.find(
            (t) => t.view === '项目' && t.taskId === task.id && t.sessionId === item.session_id
          )
          if (tab && tab.title !== item.title) desk.renameTab(tab.id, item.title)
          const state = item.active_turn_id
            ? 'running'
            : item.state === 'failed'
              ? 'error'
              : ['cancelled', 'interrupted'].includes(item.state)
                ? 'interrupted'
                : item.state === 'completed'
                  ? 'idle'
                  : 'new'
          recordRun(task, item.session_id, state)
        }
      },
      (e) => setError(projectError(e))
    )
  }, [task.projectId, task.endpointId, scope, watchIds, aiReady])
  useEffect(() => {
    if (edit) dialog.current?.showModal()
  }, [edit])
  function openMenu(e: React.MouseEvent<HTMLButtonElement>, session?: SessionRef) {
    e.preventDefault()
    setMenu({ point: { x: e.clientX, y: e.clientY }, anchor: e.currentTarget, session })
  }
  function chat() {
    toggle(true)
    createChat(task.id)
    setMenu(undefined)
  }
  function projectAction(mode: 'rename' | 'delete') {
    setMenu(undefined)
    editTask({ machineId: task.machineId, taskId: task.id, mode })
  }
  function sessionAction(remove: boolean) {
    if (menu?.session) {
      setError('')
      setEdit({ item: menu.session, remove })
    }
    setMenu(undefined)
  }
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!edit || busy) return
    setBusy(true)
    setError('')
    const { item, remove } = edit
    try {
      const c = { ...aiContext(task), sessionId: item.id }
      if (remove) {
        await window.desk.ai.remove(c)
        if (!stillCurrent(c)) return
        for (const tab of useDesk.getState().tabs)
          if (tab.taskId === task.id && tab.sessionId === item.id) useDesk.getState().close(tab.id)
      } else {
        const title = String(new FormData(e.currentTarget).get('title')).trim()
        if (!title) throw Error('请输入会话名称。')
        await window.desk.ai.rename(c, title)
      }
      setEdit(undefined)
      await refreshSessions(task)
    } catch (e) {
      setError(projectError(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <div className={'task-row ' + (selected ? 'selected' : '')} data-task-id={task.id}>
        <button
          className="task-select"
          aria-current={selected ? 'page' : undefined}
          title={task.name}
          onContextMenu={(e) => openMenu(e)}
          onClick={() => select({ machineId: task.machineId, taskId: task.id })}
        >
          <Folder />
          <span className="task-copy">
            <span>{task.name}</span>
            {running > 0 && <small>{running} 个终端</small>}
          </span>
        </button>
        <div className="task-actions">
          <button disabled={!task.projectId} title={'在 ' + task.name + ' 新建对话'} onClick={chat}>
            <Plus />
          </button>
          <button title={'重命名 ' + task.name} onClick={() => projectAction('rename')}>
            <Pencil />
          </button>
          <button title={'删除 ' + task.name} onClick={() => projectAction('delete')}>
            <Trash2 />
          </button>
        </div>
      </div>
      {preview && (
        <div className="open-chats">
          {!searching && (
            <button
              className="session-toggle"
              aria-expanded={shown}
              aria-label={(shown ? '收起' : '展开') + chats.length + ' 个智能体'}
              onClick={() => toggle(!shown)}
            >
              {shown ? (
                <span>{chats.length} 个智能体</span>
              ) : (
                <span className="session-summary">
                  <Activity task={task} tab={preview} info={details.get(preview.sessionId ?? '')} />
                  {chats.length > 1 && <span>+{chats.length - 1}</span>}
                </span>
              )}
              <ChevronRight className={shown ? 'expanded' : ''} />
            </button>
          )}
          {shown &&
            chats.map((tab) => {
              const { sessionId } = tab
              const item = sessionId ? details.get(sessionId) : undefined
              const current = selected && active === tab.id
              return (
                <button
                  key={tab.id}
                  className={'project-session ' + (current ? 'current' : '')}
                  title={tab.title}
                  aria-current={current ? 'page' : undefined}
                  onClick={() => focusChat(tab)}
                  onContextMenu={
                    sessionId ? (e) => openMenu(e, { id: sessionId, title: tab.title }) : undefined
                  }
                >
                  <Activity task={task} tab={tab} info={item} />
                  <span className="session-title">{tab.title}</span>
                  {item?.config.model && <span className="session-model">{item.config.model}</span>}
                  {!!item?.updated_at && <time>{updatedTime(item.updated_at)}</time>}
                </button>
              )
            })}
          {shown && error && !edit && <div className="device-warning">{error}</div>}
        </div>
      )}
      {menu && (
        <FloatingPopup
          anchor={menu.anchor}
          point={menu.point}
          label={menu.session ? '会话操作' : '项目操作'}
          onClose={() => setMenu(undefined)}
        >
          {menu.session ? (
            <>
              <button role="menuitem" onClick={() => sessionAction(false)}>
                <Pencil />
                重命名会话
              </button>
              <button role="menuitem" onClick={() => sessionAction(true)}>
                <Trash2 />
                移除会话
              </button>
            </>
          ) : (
            <>
              <button role="menuitem" disabled={!task.projectId} onClick={chat}>
                <MessageSquare />
                新建 AI 对话
              </button>
              <button
                role="menuitem"
                disabled={!online}
                onClick={() => {
                  select({ machineId: task.machineId, taskId: task.id })
                  create(task.id)
                  setMenu(undefined)
                }}
              >
                <SquareTerminal />
                新建终端
              </button>
              <button
                role="menuitem"
                disabled={!online || !task.cwd}
                onClick={() => {
                  setMenu(undefined)
                  useDesk.getState().browse(task.machineId, task.cwd!)
                }}
              >
                <Folder />
                打开所在文件夹
              </button>
              <button role="menuitem" onClick={() => projectAction('rename')}>
                <Pencil />
                重命名项目
              </button>
              <button role="menuitem" onClick={() => projectAction('delete')}>
                <Trash2 />
                移除项目
              </button>
            </>
          )}
        </FloatingPopup>
      )}
      {edit && (
        <dialog
          ref={dialog}
          className="task-dialog"
          aria-label={edit.remove ? '移除会话' : '重命名会话'}
          onCancel={(e) => {
            if (busy) e.preventDefault()
            else setEdit(undefined)
          }}
        >
          <form onSubmit={submit}>
            <header>
              <strong>{edit.remove ? '移除会话' : '重命名会话'}</strong>
            </header>
            {edit.remove ? (
              <p>从项目中移除「{edit.item.title}」？已保存的会话文件将保留。</p>
            ) : (
              <label>
                会话名称
                <input
                  name="title"
                  required
                  maxLength={80}
                  autoFocus
                  defaultValue={edit.item.title}
                />
              </label>
            )}
            {error && (
              <p role="alert" className="form-error">
                {error}
              </p>
            )}
            <footer>
              <button type="button" disabled={busy} onClick={() => setEdit(undefined)}>
                取消
              </button>
              <button disabled={busy} className={edit.remove ? 'danger' : 'primary'}>
                {edit.remove ? '移除' : '保存'}
              </button>
            </footer>
          </form>
        </dialog>
      )}
    </>
  )
}
