import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, RefreshCw, Search, Zap } from 'lucide-react'
import type { AIModel, AIProvider } from '@aidesk/runtime-sdk'
import { FloatingPopup } from '../ui/FloatingPopup'
import { projectError } from '../../store/projects'
import { ProviderIcon } from './ProviderIcon'
import type { useRuntimeChat } from './useRuntimeChat'
import './provider-picker.css'

type Chat = ReturnType<typeof useRuntimeChat>
export const providerName = (p: string) => (p === 'claude_code' ? 'Claude Code' : 'Codex')
const labels: Record<string, [string, string]> = {
  minimal: ['极低', 'Minimal'],
  low: ['低', 'Fast'],
  medium: ['中', 'Medium'],
  high: ['高', 'High'],
  xhigh: ['超高', 'XHigh'],
  max: ['最高', 'Max'],
  ultra: ['极致', 'Ultra']
}

function Effort({
  values,
  value,
  save,
  busy
}: {
  values: string[]
  value: string
  save: (v: string) => void
  busy: boolean
}) {
  const [drag, setDrag] = useState<number>()
  const index = drag ?? Math.max(0, values.indexOf(value))
  const current = values[index]
  const [short, name] = labels[current] ?? [current, current]
  const fraction = index / Math.max(1, values.length - 1)
  return (
    <>
      <span className="effort-label">{short}</span>
      <div className="effort-track">
        <div
          className="effort-fill"
          style={{ width: `calc(11px + (100% - 22px) * ${fraction})` }}
        />
        <div className="effort-dots">
          {values.map((v, i) => (
            <i key={v} className={i < index ? 'lit' : ''} />
          ))}
        </div>
        <input
          type="range"
          aria-label="推理强度"
          aria-valuetext={short + ' · ' + name}
          title={name}
          min={0}
          max={values.length - 1}
          step={1}
          value={index}
          disabled={busy || values.length < 2}
          onChange={(e) => setDrag(e.currentTarget.valueAsNumber)}
          onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
          onPointerUp={(e) => {
            const n = e.currentTarget.valueAsNumber
            setDrag(undefined)
            if (values[n] !== value) save(values[n])
          }}
          onPointerCancel={() => setDrag(undefined)}
          onKeyUp={() => {
            if (drag !== undefined) {
              setDrag(undefined)
              save(current)
            }
          }}
          onBlur={() => setDrag(undefined)}
        />
      </div>
      <button
        className="effort-chip"
        title="切换推理强度"
        disabled={busy || values.length < 2}
        onClick={() => save(values[(index + 1) % values.length])}
      >
        <Zap />
        {name}
      </button>
    </>
  )
}

function ModelMenu({ chat, close }: { chat: Chat; close: () => void }) {
  const [query, search] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [other, setOther] = useState<AIModel[]>([])
  const [cursor, setCursor] = useState(-1)
  const list = useRef<HTMLDivElement>(null)
  const provider = chat.provider
  const alternate: AIProvider = provider === 'codex' ? 'claude_code' : 'codex'
  const term = query.trim().toLowerCase()
  const crossSearch =
    !!term &&
    !chat.view.provider &&
    chat.providers.some((p) => p.provider === alternate && p.installed)
  useEffect(() => {
    setOther([])
    if (!crossSearch) return
    let live = true
    void chat
      .otherModels(alternate)
      .then((models) => {
        if (live) setOther(models)
      })
      .catch((e) => {
        if (live) setError(projectError(e))
      })
    return () => {
      live = false
    }
  }, [crossSearch, alternate, chat.device?.endpointId])
  const selected = chat.selectedModel
  const setting = selected?.settings.reasoning_effort
  const rows = [
    ...chat.models.map((model) => ({ model, owner: provider })),
    ...other.map((model) => ({ model, owner: alternate }))
  ].filter(({ model, owner }) =>
    [model.id, model.name, providerName(owner)].some((s) => s.toLowerCase().includes(term))
  )
  useEffect(() => {
    const el = list.current
    if (!el) return
    if (cursor >= 0)
      el.querySelector<HTMLElement>('[data-cursor=true]')?.scrollIntoView({ block: 'nearest' })
    else if (term) el.scrollTop = 0
    else el.querySelector<HTMLElement>('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [cursor, term, provider, selected?.id])
  async function apply(model: string, effort: string, dismiss: boolean, owner = provider) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      if (owner !== provider) chat.select(owner)
      await chat.configure(model, effort)
      if (dismiss) close()
    } catch (e) {
      setError(projectError(e))
    } finally {
      setBusy(false)
    }
  }
  function pick({ model, owner }: (typeof rows)[number]) {
    const effort =
      owner === provider && model.settings.reasoning_effort?.values.includes(chat.effort)
        ? chat.effort
        : ''
    void apply(model.id, effort, true, owner)
  }
  const active = chat.providers.find((p) => p.provider === provider)
  const message =
    chat.providerError ||
    (chat.probing
      ? '正在检测 AI 服务…'
      : !active?.installed
        ? '此设备未安装可用的 AI 服务。'
        : chat.loadingModels && !chat.models.length
          ? '正在加载模型…'
          : chat.catalogError || '')
  return (
    <>
      <div className="picker-search">
        <Search />
        <input
          type="search"
          placeholder="搜索所有模型和智能体…"
          aria-label="搜索所有模型和智能体"
          value={query}
          onChange={(e) => {
            search(e.target.value)
            setCursor(-1)
            setError('')
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || !rows.length) return
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              setCursor((i) =>
                i < 0
                  ? e.key === 'ArrowDown'
                    ? 0
                    : rows.length - 1
                  : (i + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length
              )
            } else if (e.key === 'Enter' && rows[cursor < 0 ? 0 : cursor]) {
              e.preventDefault()
              pick(rows[cursor < 0 ? 0 : cursor])
            }
          }}
        />
        <button
          title="刷新模型列表"
          aria-label="刷新模型列表"
          disabled={busy || chat.probing || chat.loadingModels}
          onClick={() => {
            setError('')
            if (chat.providerError || !active?.installed) chat.retry()
            else chat.refreshModels()
          }}
        >
          <RefreshCw className={chat.loadingModels ? 'spin' : ''} />
        </button>
      </div>
      <div className="picker-body">
        <div className="picker-agents" aria-label="智能体">
          {(['codex', 'claude_code'] as const).map((p) => {
            const installed = chat.providers.some((t) => t.provider === p && t.installed)
            const locked = !!chat.view.provider && p !== provider
            return (
              <button
                key={p}
                aria-pressed={p === provider}
                aria-label={providerName(p)}
                title={
                  providerName(p) +
                  (locked ? ' · 切换智能体需新建会话' : !installed ? ' · 不可用' : '')
                }
                disabled={!installed || locked || busy}
                onClick={() => {
                  if (p !== provider) chat.select(p)
                  search('')
                  setError('')
                  setCursor(-1)
                }}
              >
                <ProviderIcon provider={p} />
              </button>
            )
          })}
        </div>
        <div className="picker-models scrollbar-sleek" role="listbox" aria-label="模型" ref={list}>
          {message && <p role="status">{message}</p>}
          {!message && !rows.length && (
            <p>{term ? '没有匹配的模型或智能体' : '暂无模型，可使用默认模型'}</p>
          )}
          {rows.map(({ model, owner }, i) => {
            const checked = owner === provider && model.id === selected?.id
            return (
              <button
                role="option"
                aria-selected={checked}
                data-cursor={cursor === i}
                key={owner + model.id}
                data-model={model.id}
                title={model.description || model.id}
                disabled={busy}
                onClick={() => pick({ model, owner })}
              >
                {crossSearch && <ProviderIcon provider={owner} />}
                <span>{model.name}</span>
                {checked && <Check />}
              </button>
            )
          })}
          {!term && active?.installed && !chat.loadingModels && (
            <button
              role="option"
              aria-selected={!chat.model && !selected}
              disabled={busy}
              onClick={() => void apply('', '', true)}
            >
              使用默认模型
            </button>
          )}
        </div>
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="picker-effort">
        {setting?.values.length ? (
          <Effort
            key={selected?.id}
            values={setting.values}
            value={chat.effort || setting.default || setting.values[0]}
            busy={busy}
            save={(v) => void apply(chat.model, v, false)}
          />
        ) : (
          <span>
            {chat.device?.name} · {providerName(provider)}
          </span>
        )}
      </div>
    </>
  )
}

export function ProviderPicker({ chat, disabled }: { chat: Chat; disabled: boolean }) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])
  const selected = chat.selectedModel
  return (
    <>
      <button
        className="chat-model-trigger ai-provider"
        ref={anchor}
        disabled={disabled}
        title="选择 AI 和模型"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <ProviderIcon provider={chat.provider} />
        <span>{selected?.name || chat.model || providerName(chat.provider) + ' · 默认模型'}</span>
        <ChevronDown />
      </button>
      {open && !disabled && (
        <FloatingPopup
          label="选择 AI 和模型"
          role="dialog"
          placement="top-start"
          width={416}
          anchor={anchor.current}
          className="ai-picker"
          onClose={() => setOpen(false)}
        >
          <ModelMenu chat={chat} close={() => setOpen(false)} />
        </FloatingPopup>
      )}
    </>
  )
}
