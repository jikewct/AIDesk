import { useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Gauge, RefreshCw } from 'lucide-react'
import type { AIProvider, UsageWindow } from '@aidesk/runtime-sdk'
import type { Machine } from '../../../../shared/api'
import { FloatingPopup } from '../ui/FloatingPopup'
import { ProviderIcon } from '../chat/ProviderIcon'
import { providerName } from '../chat/ProviderPicker'
import { countdown, period, usageProviders, useUsage } from './useUsage'
import './usage.css'

type Usage = ReturnType<typeof useUsage>
type Props = { machine: Machine; provider: AIProvider }
function tone(percent: number) {
  return percent >= 95 ? 'critical' : percent >= 80 ? 'warning' : 'normal'
}
function reset(w: UsageWindow, now: number) {
  if (!w.resets_at) return '重置时间未知'
  return w.resets_at <= now ? '等待更新' : countdown(w, now) + '后重置'
}
function exact(w: UsageWindow) {
  return w.resets_at ? new Date(w.resets_at).toLocaleString() + ' 重置' : '重置时间未知'
}
function plan(usage: Usage) {
  return usage.data?.plan?.replace(/^./, (c) => c.toUpperCase())
}
function updated(usage: Usage) {
  if (usage.loading) return '更新中…'
  if (!usage.updated) return ''
  const minutes = Math.max(0, Math.floor((usage.now - usage.updated) / 60000))
  return (
    (usage.error ? '上次成功更新' : '更新') + (minutes ? '于 ' + minutes + ' 分钟前' : '于刚刚')
  )
}
function UsageRow({
  machine,
  provider,
  details,
  onSelect,
  model
}: Props & { details: boolean; onSelect: () => void; model?: string }) {
  const usage = useUsage(machine, provider)
  const { data, now, error } = usage
  const limits = data?.limits.filter((l) => l.windows.length) ?? []
  const primary = limits.find((l) => l.id === 'codex') ?? limits[0]
  const title = (
    <>
      <ProviderIcon provider={provider} />
      <strong>{providerName(provider)}</strong>
      {plan(usage) && <span>· {plan(usage)}</span>}
    </>
  )
  return (
    <div className="usage-card">
      <div className="usage-head">
        {details ? (
          <div className="usage-brand">{title}</div>
        ) : (
          <button className="usage-brand" onClick={onSelect}>
            {title}
            <ChevronRight />
          </button>
        )}
        <button
          title={'刷新 ' + providerName(provider) + ' 使用量'}
          disabled={!usage.online || usage.loading}
          onClick={() => void usage.refresh()}
        >
          <RefreshCw className={usage.loading ? 'spin' : ''} />
        </button>
      </div>
      {details && data?.account && <div className="usage-account">{data.account}</div>}
      {error && (
        <div className="usage-note">
          {error}
          {data ? ' · 以下为缓存数据' : ''}
        </div>
      )}
      {data && !limits.length && <div className="usage-note">该账号未提供额度数据</div>}
      {data?.ordinary_usage_allowed === false && (
        <div className="usage-note critical">当前账号的常规额度不可用</div>
      )}
      {details
        ? limits.map((l) => (
            <div key={l.id} className="usage-bucket">
              {(limits.length > 1 || l.model) && (
                <strong>
                  {l.model ?? l.id}
                  {model && l.model === model ? ' · 当前模型' : ''}
                </strong>
              )}
              {l.windows.map((w, i) => (
                <div key={i} className={'usage-window ' + tone(w.used_percent)}>
                  <div title={exact(w)}>
                    <b>{period(w)}</b>
                    <span>{reset(w, now)}</span>
                    <strong>已用 {w.used_percent}%</strong>
                  </div>
                  <progress max="100" value={w.used_percent} />
                </div>
              ))}
            </div>
          ))
        : primary && (
            <button className="usage-mini" onClick={onSelect}>
              {primary.windows.map((w, i) => (
                <span key={i} className={tone(w.used_percent)} title={exact(w)}>
                  {period(w)}
                  <progress max="100" value={w.used_percent} />
                  {w.used_percent}%
                </span>
              ))}
            </button>
          )}
      <div className="usage-stamp">
        {!details && primary?.windows[0] && <span>{reset(primary.windows[0], now)}</span>}
        <span>{updated(usage)}</span>
      </div>
    </div>
  )
}

function UsagePanel({
  machine,
  anchor,
  initial,
  close,
  model
}: {
  machine: Machine
  anchor: HTMLElement
  initial?: AIProvider
  close: () => void
  model?: string
}) {
  const [selected, select] = useState(initial)
  return (
    <FloatingPopup
      label="AI 使用量"
      role="dialog"
      className="usage-popup"
      placement={initial ? 'top-start' : 'bottom-start'}
      anchor={anchor}
      width={336}
      onClose={close}
    >
      <div className="usage-title">
        {selected && !initial && (
          <button title="返回智能体列表" onClick={() => select(undefined)}>
            <ChevronLeft />
          </button>
        )}
        <strong>使用量</strong>
        <span>· {machine.name}</span>
      </div>
      {(selected ? [selected] : usageProviders).map((provider) => (
        <UsageRow
          key={provider}
          machine={machine}
          provider={provider}
          details={!!selected}
          onSelect={() => select(provider)}
          model={model}
        />
      ))}
    </FloatingPopup>
  )
}

export function DeviceUsage({ machine }: { machine: Machine }) {
  const [anchor, show] = useState<HTMLElement | null>(null)
  const label = machine.name + ' AI 使用量'
  return (
    <>
      <button
        className="device-usage"
        title={label}
        aria-label={label}
        aria-expanded={!!anchor}
        onClick={(e) => show(anchor ? null : e.currentTarget)}
      >
        <Gauge />
      </button>
      {anchor && <UsagePanel machine={machine} anchor={anchor} close={() => show(null)} />}
    </>
  )
}

export function ChatUsage(props: Props & { model?: string; running: boolean }) {
  if (!usageProviders.includes(props.provider)) return null
  return <ChatSummary key={props.machine.endpointId + ':' + props.provider} {...props} />
}

function ChatSummary({
  machine,
  provider,
  model,
  running
}: Props & { model?: string; running: boolean }) {
  const [anchor, show] = useState<HTMLElement | null>(null)
  const usage = useUsage(machine, provider)
  const previous = useRef(running)
  useEffect(() => {
    if (previous.current && !running) void usage.refresh()
    previous.current = running
  }, [running])
  const { data, now } = usage
  const limits = data?.limits ?? []
  const bucket =
    limits.find((l) => model && (l.model === model || l.id === model)) ??
    limits.find((l) => l.id === 'codex') ??
    (limits.length === 1 ? limits[0] : undefined)
  const windows = bucket?.windows ?? []
  const title = [
    machine.name + ' · ' + providerName(provider),
    [plan(usage), data?.account].filter(Boolean).join(' · '),
    ...windows.map((w) => period(w) + ' 已用 ' + w.used_percent + '% · ' + exact(w)),
    usage.error,
    updated(usage)
  ]
    .filter(Boolean)
    .join('\n')
  const max = Math.max(0, ...windows.map((w) => w.used_percent))
  return (
    <>
      <button
        className={'usage-summary ' + tone(max)}
        aria-label={title}
        title={title}
        aria-expanded={!!anchor}
        onClick={(e) => show(anchor ? null : e.currentTarget)}
      >
        <Gauge />
        {usage.error && <span className="usage-stale">{data ? '缓存' : '额度不可用'}</span>}
        {!windows.length && !usage.error && <span>{usage.loading ? '查询中…' : '查看额度'}</span>}
        {windows.map((w, i) => (
          <span key={i} className={tone(w.used_percent)}>
            {period(w)} {w.used_percent}%
            {w.resets_at && <span className="usage-time"> · {reset(w, now)}</span>}
          </span>
        ))}
      </button>
      {anchor && (
        <UsagePanel
          machine={machine}
          model={model}
          initial={provider}
          anchor={anchor}
          close={() => show(null)}
        />
      )}
    </>
  )
}
