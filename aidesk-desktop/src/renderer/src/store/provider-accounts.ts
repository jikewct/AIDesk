import type { ProviderAccounts } from '@aidesk/runtime-sdk'
import type { ProjectOwner } from '../../../shared/api'

const refreshInterval = 6 * 60 * 60 * 1000
type Listener = (list?: ProviderAccounts, error?: unknown) => void
type Entry = {
  listeners: Set<Listener>
  timer: ReturnType<typeof setInterval>
  list?: ProviderAccounts
  pending?: Promise<ProviderAccounts>
}
const entries = new Map<string, Entry>()

function key(owner: ProjectOwner) {
  return JSON.stringify([owner.scope, owner.machineId, owner.endpointId])
}

// 同一设备的分栏、设置和额度面板共享一次请求，最后一个视图离开后停止定时器。
export function observeAccounts(owner: ProjectOwner, listener: Listener, reload = false) {
  const id = key(owner)
  let entry = entries.get(id)
  if (!entry) {
    entry = {
      listeners: new Set(),
      timer: setInterval(() => refreshAccounts(owner), refreshInterval)
    }
    entries.set(id, entry)
  }
  entry.listeners.add(listener)
  if (entry.list && !reload) listener(entry.list)
  else refreshAccounts(owner)
  return () => {
    entry.listeners.delete(listener)
    if (!entry.listeners.size) {
      clearInterval(entry.timer)
      entries.delete(id)
    }
  }
}

export function publishAccounts(owner: ProjectOwner, list: ProviderAccounts) {
  const entry = entries.get(key(owner))
  if (!entry) return
  // 管理操作返回的最新快照优先于操作前发出的查询。
  entry.pending = undefined
  entry.list = list
  entry.listeners.forEach((listener) => listener(list))
}

export function refreshAccounts(owner: ProjectOwner) {
  const entry = entries.get(key(owner))
  if (!entry || entry.pending) return
  const request = window.desk.ai.accountRequest<ProviderAccounts>(owner, 'list')
  entry.pending = request
  void request.then(
    (list) => {
      if (entry.pending === request && entries.get(key(owner)) === entry)
        publishAccounts(owner, list)
    },
    (error) => {
      if (entry.pending !== request) return
      entry.pending = undefined
      entry.listeners.forEach((listener) => listener(undefined, error))
    }
  )
}
