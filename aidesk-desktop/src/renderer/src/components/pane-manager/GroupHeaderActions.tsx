import { useEffect, useRef, useState } from 'react'
import type { IDockviewHeaderActionsProps } from 'dockview-react'
import type { AIModel, AIProvider, AIProviderInfo } from '@aidesk/runtime-sdk'
import {
  ArrowLeft,
  ChevronRight,
  FileCode2,
  MessageSquare,
  Plus,
  RotateCw,
  Search,
  SquareTerminal
} from 'lucide-react'
import { canOpenTerminal } from '../../../../shared/api'
import { useDesk, type Task } from '../../store/workspace'
import { aiContext } from '../../store/sessions'
import { projectError } from '../../store/projects'
import { useTaskContext } from './TaskContext'
import { HistoryButton } from '../chat/HistoryButton'
import { ProviderIcon } from '../chat/ProviderIcon'
import { providerName } from '../chat/ProviderPicker'
import { FloatingPopup } from '../ui/FloatingPopup'

export function GroupHeaderActions({ activePanel, group }: IDockviewHeaderActionsProps) {
  const { visible } = useTaskContext()
  const { create, tabs, tasks, machines } = useDesk()
  const [menu, showMenu] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const tab = tabs.find((t) => t.id === activePanel?.id)
  const taskId = tab?.taskId ?? ''
  const task = tasks.find((t) => t.id === taskId)
  const enabled = canOpenTerminal(machines.find((m) => m.id === task?.machineId))
  useEffect(() => {
    if (!visible) showMenu(false)
  }, [visible])
  function activate() {
    showMenu(false)
    group.api.setActive()
  }
  if (tab?.view === '文件') return null
  return (
    <div className="aidesk-group-actions">
      <button
        ref={anchor}
        className="new-tab-trigger"
        title="新建标签页"
        aria-haspopup="menu"
        aria-expanded={menu}
        onClick={() => showMenu(!menu)}
      >
        <Plus />
      </button>
      {tab?.kind === 'terminal' && tab.ended && (
        <button
          title="新建连接"
          disabled={!enabled}
          onClick={() => {
            activate()
            create(taskId)
          }}
        >
          <RotateCw />
        </button>
      )}
      {task && <HistoryButton project={taskId} onOpen={activate} />}
      {menu && visible && task && (
        <FloatingPopup
          anchor={anchor.current}
          placement="bottom-start"
          width={294}
          className="new-tab-menu"
          label="新建标签页"
          onClose={() => showMenu(false)}
        >
          <NewTabMenu task={task} enabled={enabled} activate={activate} />
        </FloatingPopup>
      )}
    </div>
  )
}

function NewTabMenu({
  task,
  enabled,
  activate
}: {
  task: Task
  enabled: boolean
  activate: () => void
}) {
  const desk = useDesk()
  const [query, search] = useState('')
  const [providers, setProviders] = useState<AIProviderInfo[]>([])
  const [provider, select] = useState<AIProvider>()
  const [models, setModels] = useState<AIModel[]>([])
  const [notice, setNotice] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const canChat = !!task.projectId && !!task.cwd
  useEffect(() => {
    if (!canChat || !enabled || !task.endpointId) return
    let live = true
    const context = aiContext(task)
    setNotice(provider ? '正在读取模型…' : '正在检测 AI 服务…')
    const request = provider
      ? window.desk.ai.models(context, provider).then((list) => {
          if (live) setModels(list)
        })
      : window.desk.ai.providers(context).then((list) => {
          if (live) setProviders(list)
        })
    request.then(
      () => {
        if (live) setNotice('')
      },
      (error) => {
        if (live) setNotice(projectError(error))
      }
    )
    return () => {
      live = false
    }
  }, [task.id, task.endpointId, canChat, enabled, provider])
  function openProvider(value?: AIProvider) {
    select(value)
    setModels([])
    search('')
    input.current?.focus()
  }
  function chat(model?: string) {
    activate()
    desk.createChat(task.id, undefined, undefined, provider ? { provider, model } : undefined)
  }
  const term = query.trim().toLowerCase()
  const matches = (text: string) => text.toLowerCase().includes(term)
  const tabs = desk.tabs.filter((t) => t.view === desk.view && t.taskId === task.id)
  const openSessions = new Set(tabs.map((tab) => tab.sessionId))
  const history = task.sessions?.filter((item) => !openSessions.has(item.id)) ?? []
  return (
    <>
      <label className="new-tab-search">
        <Search />
        <input
          ref={input}
          type="search"
          aria-label="搜索新建菜单"
          value={query}
          placeholder={provider ? '搜索模型…' : '搜索标签页、历史会话和智能体…'}
          onChange={(e) => search(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter')
              e.currentTarget
                .closest('[role=menu]')
                ?.querySelector<HTMLButtonElement>('[role=menuitem]:not(:disabled):not(.menu-back)')
                ?.click()
          }}
        />
      </label>
      {provider ? (
        <>
          <button role="menuitem" className="menu-back" onClick={() => openProvider()}>
            <ArrowLeft />
            {providerName(provider)}
          </button>
          {!term && (
            <button role="menuitem" onClick={() => chat()}>
              <ProviderIcon provider={provider} />
              使用默认模型
            </button>
          )}
          {models
            .filter((m) => matches(m.name + ' ' + m.id))
            .map((m) => (
              <button role="menuitem" key={m.id} onClick={() => chat(m.id)} title={m.id}>
                <ProviderIcon provider={provider} />
                <span>{m.name}</span>
              </button>
            ))}
        </>
      ) : (
        <>
          {matches('新建终端 terminal') && (
            <button
              role="menuitem"
              disabled={!enabled}
              onClick={() => {
                activate()
                desk.create(task.id)
              }}
            >
              <SquareTerminal />
              新建终端
            </button>
          )}
          {matches('新建 AI 对话') && (
            <button role="menuitem" disabled={!canChat} onClick={() => chat()}>
              <MessageSquare />
              新建 AI 对话
            </button>
          )}
          <div className="provider-section">
            {enabled &&
              providers
                .filter((p) => matches(providerName(p.provider)))
                .map((p) => (
                  <button
                    role="menuitem"
                    key={p.provider}
                    disabled={!p.installed}
                    onClick={() => openProvider(p.provider)}
                  >
                    <ProviderIcon provider={p.provider} />
                    <span>{providerName(p.provider)}</span>
                    {p.installed ? <ChevronRight /> : <small>未安装</small>}
                  </button>
                ))}
          </div>
          {term &&
            tabs
              .filter((t) => matches(t.title))
              .map((t) => (
                <button
                  role="menuitem"
                  key={t.id}
                  onClick={() => {
                    activate()
                    desk.activate(task.id, t.id)
                  }}
                >
                  {t.kind === 'file' ? (
                    <FileCode2 />
                  ) : t.kind === 'terminal' ? (
                    <SquareTerminal />
                  ) : (
                    <MessageSquare />
                  )}
                  <span>{t.title}</span>
                  <small>已打开</small>
                </button>
              ))}
          {term &&
            history
              .filter((item) => matches(item.title))
              .map((item) => (
                <button
                  role="menuitem"
                  key={item.id}
                  onClick={() => {
                    activate()
                    desk.createChat(task.id, item.id, item.title)
                  }}
                >
                  <MessageSquare />
                  <span>{item.title}</span>
                  <small>历史</small>
                </button>
              ))}
        </>
      )}
      {notice && <p>{notice}</p>}
      {!notice && <p className="no-match">没有匹配项</p>}
    </>
  )
}
