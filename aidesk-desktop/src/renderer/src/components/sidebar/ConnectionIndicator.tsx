import { useEffect, useState } from 'react'
import { ArrowLeftRight, Link2Off, LoaderCircle, Network, WifiOff } from 'lucide-react'
import { canOpenTerminal, type DeviceConnection, type Machine } from '../../../../shared/api'

const waitMs = 10_000
type Snapshot = { scope?: string; paths: Map<string, DeviceConnection | number> }

// 数字表示首次缺少路径时设定的截止时间。轮询失败时保留上一次有效快照。
export function updatePaths(
  previous: Snapshot,
  scope: string | undefined,
  ids: string[],
  routes: DeviceConnection[] | undefined,
  now: number,
  retry = false
): Snapshot {
  const known = routes && new Map(routes.map((c) => [c.endpointId, c]))
  const paths: Snapshot['paths'] = new Map()
  for (const id of ids) {
    const old = scope === previous.scope ? previous.paths.get(id) : undefined
    const current = known?.get(id) ?? (!known && typeof old === 'object' ? old : undefined)
    paths.set(id, current ?? (typeof old === 'number' && !retry ? old : now + waitMs))
  }
  return { scope, paths }
}

// 项目和文件视图共用本机连接快照。这里不发起连接，也不改变设备的操作权限。
export function useConnections(machines: Machine[], scope?: string) {
  const ids = machines
    .filter((m) => m.id !== 'local' && (canOpenTerminal(m) || (!m.pending && !!m.endpointId)))
    .map((m) => m.id)
    .sort()
  const key = JSON.stringify(ids)
  const [snapshot, set] = useState<Snapshot>({ paths: new Map() })
  const [revision, restart] = useState(0)
  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout>
    const now = Date.now()
    set((prev) => updatePaths(prev, scope, ids, undefined, now))
    async function refresh() {
      const routes = await window.desk.devices.connections().catch(() => undefined)
      if (!live) return
      const time = Date.now()
      if (routes) set((prev) => updatePaths(prev, scope, ids, routes, time))
      timer = setTimeout(refresh, 3000)
    }
    if (ids.length) void refresh()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [key, scope, revision])
  const retry = () => {
    const now = Date.now()
    set((prev) => updatePaths(prev, scope, ids, undefined, now, true))
    restart((n) => n + 1)
  }
  return { paths: snapshot.scope === scope ? snapshot.paths : undefined, retry }
}

export type Connections = ReturnType<typeof useConnections>
export type ConnectionPath = DeviceConnection | number

function describe(machine: Machine, path?: ConnectionPath) {
  // 展示本机仍在使用的路径，操作按钮继续由账号状态控制。
  if (typeof path !== 'object' && machine.status === 'offline' && !machine.pending)
    return { state: 'offline', Icon: WifiOff, label: machine.offlineReason ?? '设备离线' }
  if (typeof path !== 'object' && !canOpenTerminal(machine)) {
    const label = machine.pending
      ? '设备待关联'
      : machine.status === 'unknown'
        ? '设备状态未知'
        : machine.status === 'unreachable'
          ? '探测未响应'
          : '设备暂不可用'
    return { state: 'offline', Icon: WifiOff, label }
  }
  if (typeof path !== 'object') {
    if (path !== undefined && Date.now() >= path)
      return { state: 'disconnected', Icon: Link2Off, label: '设备在线 · 未能建立连接，点击设备重试' }
    return { state: 'checking', Icon: LoaderCircle, label: '正在确认连接状态' }
  }
  const { route, rttMs, lan } = path
  const direct = route === 'direct'
  const label = [
    direct ? '直连（P2P）' : route === 'public' ? '公共中继（Relay）' : '自建中继（Relay）',
    direct && lan && '局域网',
    rttMs && (rttMs < 1 ? '<1 ms' : Math.round(rttMs) + ' ms'),
    !canOpenTerminal(machine) && '账号在线状态待确认，暂停新建会话'
  ]
    .filter(Boolean)
    .join(' · ')
  return { state: route, Icon: direct ? ArrowLeftRight : Network, label }
}

export function ConnectionIndicator({
  machine,
  connection
}: {
  machine: Machine
  connection?: ConnectionPath
}) {
  const [, tick] = useState(0)
  useEffect(() => {
    if (typeof connection !== 'number') return
    const remaining = connection - Date.now()
    if (remaining <= 0) return
    const timer = setTimeout(() => tick((n) => n + 1), remaining)
    return () => clearTimeout(timer)
  }, [connection])
  if (machine.id === 'local') return null
  const { state, Icon, label } = describe(machine, connection)
  return (
    <span className={'connection-indicator ' + state} role="img" title={label} aria-label={label}>
      <Icon className={state === 'checking' ? 'spin' : undefined} aria-hidden="true" />
    </span>
  )
}
