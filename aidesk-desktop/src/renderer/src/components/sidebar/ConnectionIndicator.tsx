import { useEffect, useState } from 'react'
import { ArrowLeftRight, Network } from 'lucide-react'
import { canOpenTerminal, type DeviceConnection, type Machine } from '../../../../shared/api'

// 两个设备列表共用一次本机查询，独立于账号刷新和目录预加载。
export function useConnections(machines: Machine[], scope?: string) {
  const ids = machines.filter((m) => m.id !== 'local' && canOpenTerminal(m)).map((m) => m.id)
  const key = ids.length ? JSON.stringify([scope, ids]) : ''
  const [snapshot, set] = useState<{ key: string; routes: Map<string, DeviceConnection> }>()
  useEffect(() => {
    if (!key) {
      set(undefined)
      return
    }
    let live = true
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      const connections = await window.desk.devices.connections().catch(() => [])
      if (!live) return
      set({ key, routes: new Map(connections.map((c) => [c.endpointId, c])) })
      timer = setTimeout(refresh, 3000)
    }
    void refresh()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [key])
  return snapshot?.key === key ? snapshot.routes : undefined
}

export function ConnectionIndicator({ connection }: { connection?: DeviceConnection }) {
  if (!connection) return null
  const { route, rttMs, lan } = connection
  const direct = route === 'direct'
  const Icon = direct ? ArrowLeftRight : Network
  const label = [
    direct ? '直连（P2P）' : route === 'public' ? '公共中继（Relay）' : '自建中继（Relay）',
    direct && lan && '局域网',
    rttMs && (rttMs < 1 ? '<1 ms' : Math.round(rttMs) + ' ms')
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <span className={'connection-indicator ' + route} role="img" title={label} aria-label={label}>
      <Icon aria-hidden="true" />
    </span>
  )
}
