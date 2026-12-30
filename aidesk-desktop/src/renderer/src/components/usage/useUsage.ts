import { useEffect, useState } from 'react'
import { create } from 'zustand'
import type { AIProvider, ProviderUsage, UsageWindow } from '@aidesk/runtime-sdk'
import { canOpenTerminal, type Machine, type ProjectOwner } from '../../../../shared/api'
import { useDesk } from '../../store/workspace'
import { projectError } from '../../store/projects'

export const usageProviders: AIProvider[] = ['codex']
type Entry = {
  data?: ProviderUsage
  updated?: number
  loading?: boolean
  error?: string
  checked?: number
}
const useCache = create<Record<string, Entry>>(() => ({}))
const ttl = 300000

// 设备面板和所有可见分栏共用请求。账号或设备身份改变后不复用旧响应。
useDesk.subscribe((s, prev) => {
  if (s.account?.scope !== prev.account?.scope) useCache.setState({}, true)
})

export function period(w: UsageWindow) {
  const m = w.duration_minutes
  if (!m) return '额度'
  if (m === 10080) return '周'
  if (m % 1440 === 0) return m / 1440 + '天'
  return m % 60 === 0 ? m / 60 + 'h' : m + '分钟'
}

export function countdown(w: UsageWindow, now: number) {
  if (!w.resets_at) return ''
  const minutes = Math.ceil((w.resets_at - now) / 60000)
  if (minutes <= 0) return '待更新'
  if (minutes >= 1440)
    return Math.floor(minutes / 1440) + '天' + Math.floor((minutes % 1440) / 60) + '小时'
  return (
    (minutes >= 60 ? Math.floor(minutes / 60) + '小时' : '') +
    (minutes % 60 ? (minutes % 60) + '分' : '')
  )
}

export function useUsage(machine: Machine, provider: AIProvider) {
  const scope = useDesk((s) => (machine.id === 'local' ? undefined : s.account?.scope))
  const endpointId = machine.endpointId
  const online = canOpenTerminal(machine) && !!endpointId && (machine.id === 'local' || !!scope)
  const key = JSON.stringify([scope, machine.id, endpointId, provider])
  const entry = useCache((s) => s[key])
  const [now, tick] = useState(Date.now)
  async function refresh(force = true) {
    if (!endpointId || !online) return
    const last = useCache.getState()[key]
    const time = Date.now()
    if (last?.loading) return
    const reset = last?.data?.limits.some((l) =>
      l.windows.some((w) => w.resets_at && w.resets_at > (last.checked ?? 0) && w.resets_at <= time)
    )
    if (!force && !reset && time - (last?.checked ?? 0) < (last?.error ? 60000 : ttl)) return
    const pending = { ...last, loading: true }
    useCache.setState({ [key]: pending })
    const owner: ProjectOwner = { machineId: machine.id, endpointId, scope }
    let next: Entry
    try {
      const data = await window.desk.ai.usage(owner, provider)
      next = { data, updated: Date.now() }
    } catch (e) {
      next = { ...last, loading: false, error: projectError(e) }
    }
    if (useCache.getState()[key] === pending)
      useCache.setState({ [key]: { ...next, checked: Date.now() } })
  }
  useEffect(() => {
    const update = () => {
      tick(Date.now())
      void refresh(false)
    }
    update()
    const timer = setInterval(update, 15000)
    return () => clearInterval(timer)
  }, [key, online])
  return { ...entry, now, online, refresh, error: online ? entry?.error : machine.offlineReason ?? '设备离线' }
}
