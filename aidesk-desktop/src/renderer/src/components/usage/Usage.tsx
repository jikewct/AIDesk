import { observeAccounts } from '../../store/provider-accounts'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronRight, Gauge, RefreshCw } from 'lucide-react'
import type {
  AIProvider,
  UsageWindow,
  AccountSelection,
  ProviderAccount,
  ProviderAccounts
} from '@aidesk/runtime-sdk'
import type { Machine } from '../../../../shared/api'
import { useDesk } from '../../store/workspace'
import { FloatingPopup } from '../ui/FloatingPopup'
import { ProviderIcon } from '../chat/ProviderIcon'
import { providerName } from '../chat/ProviderPicker'
import { countdown, period, usageProviders, useUsage } from './useUsage'
import './usage.css'

type Usage = ReturnType<typeof useUsage>
type Props = {
  machine: Machine
  provider: AIProvider
  account?: AccountSelection
  accountGeneration?: number
}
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
  return (minutes ? minutes + ' 分钟前' : '刚刚') + (usage.error ? '更新成功' : '更新')
}
function UsageDetails({
  usage,
  provider,
  model
}: {
  usage: Usage
  provider: AIProvider
  model?: string
}) {
  const { data, now, error } = usage
  const limits = data?.limits.filter((l) => l.windows.length) ?? []
  return (
    <>
      <div className="usage-head">
        <ProviderIcon provider={provider} />
        <strong>{providerName(provider)}</strong>
        <span>{updated(usage)}</span>
        <button
          title={'刷新 ' + providerName(provider) + ' 使用量'}
          disabled={!usage.online || usage.loading}
          onClick={usage.refreshManually}
        >
          <RefreshCw className={usage.loading ? 'spin' : ''} />
        </button>
      </div>
      <section className="usage-card">
        {data && (
          <div className="usage-account">
            <strong>{data.account || '当前账号'}</strong>
            {plan(usage) && <span>{plan(usage)}</span>}
          </div>
        )}
        {error && (
          <div className="usage-note">
            {error}
            {data ? ' · 以下为缓存数据' : ''}
          </div>
        )}
        {!data && !error && <div className="usage-note">查询中…</div>}
        {data && !limits.length && <div className="usage-note">该账号未提供额度数据</div>}
        {data?.ordinary_usage_allowed === false && (
          <div className="usage-note critical">当前账号的常规额度不可用</div>
        )}
        {limits.map((l) => (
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
                <progress aria-label={period(w) + '已用'} max="100" value={w.used_percent} />
              </div>
            ))}
          </div>
        ))}
      </section>
    </>
  )
}

export function AccountMeters({
  machine,
  account,
  showIdentity = false
}: {
  machine: Machine
  account?: ProviderAccount
  showIdentity?: boolean
}) {
  // 账户列表可能很长，仅为可见行启动额度查询。
  const row = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting))
    observer.observe(row.current!)
    return () => observer.disconnect()
  }, [])
  const usage = useUsage(
    machine,
    'codex',
    account ? { kind: 'managed', account_id: account.id } : { kind: 'system' },
    account?.auth_generation,
    visible
  )
  const limits = usage.data?.limits
  const windows =
    (limits?.find((l) => l.id === 'codex') ?? limits?.find((l) => l.windows.length))?.windows ?? []
  return (
    <div ref={row} className="account-meters">
      {showIdentity && usage.data?.account && <small>{usage.data.account}</small>}
      {usage.error ? (
        <button title={usage.error} disabled={usage.loading} onClick={() => void usage.refresh()}>
          重试额度查询
        </button>
      ) : windows.length ? (
        windows.map((w, i) => (
          <span className={tone(w.used_percent)} key={i} title={exact(w)}>
            {period(w)}
            <progress aria-label={period(w) + '已用'} max="100" value={w.used_percent} />
            <b>已用 {w.used_percent}%</b>
          </span>
        ))
      ) : usage.data ? (
        '暂无额度'
      ) : (
        '查询中…'
      )}
    </div>
  )
}

function UsageAccounts({ machine, account }: Pick<Props, 'machine' | 'account'>) {
  const scope = useDesk((s) => (machine.id === 'local' ? undefined : s.account?.scope))
  const [list, setList] = useState<ProviderAccounts>()
  useEffect(() => {
    setList(undefined)
    if (!machine.endpointId) return
    return observeAccounts(
      { machineId: machine.id, endpointId: machine.endpointId, scope },
      (v) => {
        if (v) setList(v)
      }
    )
  }, [machine.id, machine.endpointId, scope])
  const ready = list?.accounts.filter((a) => a.state === 'ready') ?? []
  if (!ready.length || !list) return null
  const selected = account ?? list.default_account
  return (
    <div className="usage-accounts">
      <strong>账户</strong>
      {[undefined, ...ready].map((a) => (
        <div key={a?.id ?? 'system'} className="usage-account-line">
          <span>
            {(selected.kind === 'managed' ? selected.account_id === a?.id : !a) && '✓ '}
            {a?.display_name ?? '系统默认'}
          </span>
          <AccountMeters machine={machine} account={a} />
        </div>
      ))}
    </div>
  )
}

function ManageAccounts({ machine }: { machine: Machine }) {
  return (
    <button
      className="usage-manage"
      onClick={() =>
        window.dispatchEvent(new CustomEvent('manage-provider-accounts', { detail: machine.id }))
      }
    >
      管理账户…
      <ChevronRight />
    </button>
  )
}

function UsageRow({
  machine,
  provider,
  selected,
  onSelect
}: Props & { selected: boolean; onSelect: () => void }) {
  const usage = useUsage(machine, provider)
  const { data, now, error } = usage
  const primary =
    data?.limits.find((l) => l.id === provider && l.windows.length) ??
    data?.limits.find((l) => l.windows.length)
  const detail = useRef<HTMLDivElement>(null)
  // 详情与列表共用弹窗的点击和键盘边界。固定定位避免被列表滚动区裁切。
  useLayoutEffect(() => {
    const panel = detail.current
    const list = panel?.closest('.usage-popup')
    if (!panel || !list) return
    function locate() {
      if (!panel || !list) return
      const box = list.getBoundingClientRect()
      const width = panel.offsetWidth
      const right = box.right - 1
      const left = box.left - width + 1
      const beside = right + width <= innerWidth - 8 || left >= 8
      const above = box.top > innerHeight - box.bottom
      panel.style.maxHeight = beside
        ? ''
        : Math.max(80, (above ? box.top : innerHeight - box.bottom) - 8) + 'px'
      panel.style.left =
        (right + width <= innerWidth - 8
          ? right
          : left >= 8
            ? left
            : Math.min(box.left, innerWidth - width - 8)) + 'px'
      const top = beside ? box.top : above ? box.top - panel.offsetHeight : box.bottom
      panel.style.top = Math.max(8, Math.min(top, innerHeight - panel.offsetHeight - 8)) + 'px'
    }
    locate()
    const observer = new ResizeObserver(locate)
    observer.observe(panel)
    observer.observe(list)
    const movement = new MutationObserver(locate)
    movement.observe(list, { attributes: true, attributeFilter: ['style'] })
    window.addEventListener('resize', locate)
    return () => {
      observer.disconnect()
      movement.disconnect()
      window.removeEventListener('resize', locate)
    }
  }, [selected])
  return (
    <div className="usage-row" onMouseEnter={onSelect}>
      <button
        className="usage-provider"
        aria-expanded={selected}
        onClick={onSelect}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight') onSelect()
        }}
      >
        <span className="usage-brand">
          <ProviderIcon provider={provider} />
          <strong>{providerName(provider)}</strong>
          {plan(usage) && <span>· {plan(usage)}</span>}
          {primary && !error && <small>{reset(primary.windows[0], now)}</small>}
        </span>
        {error && (
          <span className="usage-note">
            {error}
            {data ? ' · 缓存' : ''}
          </span>
        )}
        {primary ? (
          <span className="usage-mini">
            {primary.windows.map((w, i) => (
              <span key={i} className={tone(w.used_percent)} title={exact(w)}>
                {period(w)}
                <progress aria-label={period(w) + '已用'} max="100" value={w.used_percent} />
                {w.used_percent}%
              </span>
            ))}
          </span>
        ) : (
          !error && <span className="usage-note">{data ? '该账号未提供额度数据' : '查询中…'}</span>
        )}
        <ChevronRight />
      </button>
      {selected && (
        <div ref={detail} className="floating-popup usage-flyout">
          <UsageDetails usage={usage} provider={provider} />
          <UsageAccounts machine={machine} />
          <ManageAccounts machine={machine} />
        </div>
      )}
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
  initial?: { usage: Usage; provider: AIProvider; account?: AccountSelection }
  close: () => void
  model?: string
}) {
  const [selected, select] = useState<AIProvider>()
  useEffect(() => {
    window.addEventListener('manage-provider-accounts', close)
    return () => window.removeEventListener('manage-provider-accounts', close)
  }, [close])
  // 允许鼠标沿斜线从较短的列表移到详情下半部。
  const dismiss = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(dismiss.current), [])
  return (
    <FloatingPopup
      label="AI 使用量"
      role="dialog"
      className="usage-popup"
      placement={initial ? 'top-start' : 'bottom-start'}
      anchor={anchor}
      width={initial ? 336 : 320}
      onClose={close}
    >
      <div className="usage-title">
        <strong>使用量</strong>
        <span>· {machine.name}</span>
      </div>
      {initial ? (
        <UsageDetails {...initial} model={model} />
      ) : (
        <div
          className="usage-list"
          onMouseEnter={() => window.clearTimeout(dismiss.current)}
          onMouseLeave={() => {
            window.clearTimeout(dismiss.current)
            dismiss.current = window.setTimeout(() => select(undefined), 220)
          }}
        >
          {usageProviders.map((provider) => (
            <UsageRow
              key={provider}
              machine={machine}
              provider={provider}
              selected={selected === provider}
              onSelect={() => select(provider)}
            />
          ))}
        </div>
      )}
      {initial && <UsageAccounts machine={machine} account={initial.account} />}
      <ManageAccounts machine={machine} />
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
  return (
    <ChatSummary
      key={
        props.machine.endpointId +
        ':' +
        props.provider +
        ':' +
        JSON.stringify(props.account) +
        ':' +
        props.accountGeneration
      }
      {...props}
    />
  )
}

function ChatSummary({
  machine,
  provider,
  model,
  account,
  accountGeneration,
  running
}: Props & { model?: string; running: boolean }) {
  const [anchor, show] = useState<HTMLElement | null>(null)
  const usage = useUsage(machine, provider, account, accountGeneration)
  const previous = useRef(running)
  useEffect(() => {
    if (previous.current && !running) void usage.refresh()
    previous.current = running
  }, [running])
  const { data, now } = usage
  const limits = data?.limits ?? []
  const bucket =
    limits.find((l) => model && (l.model === model || l.id === model)) ??
    limits.find((l) => l.id === provider) ??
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
            {period(w)} <progress max="100" value={w.used_percent} />
            {w.used_percent}%
            {w.resets_at && <span className="usage-time">{countdown(w, now)}</span>}
          </span>
        ))}
      </button>
      {anchor && (
        <UsagePanel
          machine={machine}
          model={model}
          initial={{ usage, provider, account }}
          anchor={anchor}
          close={() => show(null)}
        />
      )}
    </>
  )
}
