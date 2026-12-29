import { childPath, type Listing, type FileResult } from '../../../../shared/browser'
import { canOpenTerminal, type DirectoryListing } from '../../../../shared/api'
import { useDesk } from '../../store/workspace'

type Snapshot = Listing & { path: string }
type Fetch = (path: string) => Promise<Snapshot[]>

// 每台设备最多一个后台命令。快速连续进入子目录时只保留最后一次预加载。
export class DirectoryCache {
  private entries = new Map<string, { listing: Listing; expires: number; detailed: boolean }>()
  private running?: string
  private pending?: string
  private disposed = false
  constructor(private fetch: Fetch) {}

  private rootRequest?: Promise<DirectoryListing>
  private listings = new Map<string, Promise<FileResult>>()

  // 展开设备时复用后台请求，超时后允许下次点击重试。
  root(read: () => Promise<DirectoryListing>) {
    if (!this.rootRequest) {
      this.rootRequest = new Promise<DirectoryListing>((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('设备目录请求超时')), 10000)
        read()
          .then(resolve, reject)
          .finally(() => clearTimeout(timer))
      }).finally(() => {
        this.rootRequest = undefined
      })
    }
    return this.rootRequest
  }

  list(path: string, read: () => Promise<FileResult>) {
    const active = this.listings.get(path)
    if (active) return active
    const request = read()
      .then((result) => {
        if (result.listing) this.save(path, result.listing)
        return result
      })
      .finally(() => this.listings.delete(path))
    this.listings.set(path, request)
    return request
  }

  get(path: string) {
    const item = this.entries.get(path)
    if (item && item.expires > Date.now()) return item.listing
    this.entries.delete(path)
  }

  directories(path: string) {
    return this.get(path)
      ?.entries.filter((e) => e.kind === 'directory')
      .map(({ name }) => ({ name, path: childPath(path, name) }))
  }

  save(path: string, listing: Listing, detailed = true) {
    if (this.disposed) return
    this.entries.delete(path)
    this.entries.set(path, { listing, detailed, expires: Date.now() + 30000 })
    if (this.entries.size > 128) this.entries.delete(this.entries.keys().next().value!)
  }

  async preload(path: string) {
    if (this.disposed) return
    if (this.running) {
      this.pending = this.running === path ? undefined : path
      return
    }
    this.running = path
    try {
      const snapshots = await this.fetch(path)
      // 预加载只有名称和类型，不能覆盖前台刚取回的完整元数据。
      for (const item of snapshots) {
        const previous = this.entries.get(item.path)
        if (!previous?.detailed || previous.expires <= Date.now()) this.save(item.path, item, false)
      }
    } catch {
      // 预加载失败时仍可通过正常的前台请求进入目录。
    } finally {
      this.running = undefined
      const next = this.pending
      this.pending = undefined
      if (next) void this.preload(next)
    }
  }

  dispose() {
    this.disposed = true
    this.pending = undefined
    this.entries.clear()
  }
}

const caches = new Map<string, DirectoryCache>()
export function invalidateDirectories(machineId?: string) {
  for (const [id, cache] of caches) {
    if (machineId && machineId !== id) continue
    cache.dispose()
    caches.delete(id)
  }
}

useDesk.subscribe((state, previous) => {
  if (state.account?.scope !== previous.account?.scope) return invalidateDirectories()
  if (state.hiddenVisible === previous.hiddenVisible && state.machines === previous.machines) return
  for (const id of caches.keys()) {
    const machine = state.machines.find((m) => m.id === id)
    const prior = previous.machines.find((m) => m.id === id)
    if (
      !canOpenTerminal(machine) ||
      machine?.deviceCode !== prior?.deviceCode ||
      machine?.endpointId !== prior?.endpointId ||
      state.hiddenVisible[id] !== previous.hiddenVisible[id]
    )
      invalidateDirectories(id)
  }
})
export function remoteDirectories(machineId: string) {
  const state = useDesk.getState()
  if (machineId === 'local' || !canOpenTerminal(state.machines.find((m) => m.id === machineId)))
    return
  let cache = caches.get(machineId)
  if (!cache) {
    const showHidden = !!state.hiddenVisible[machineId]
    cache = new DirectoryCache(async (path) => {
      const result = await window.desk.files({
        action: 'prefetch',
        location: { machineId, path },
        showHidden
      })
      return result.snapshots ?? []
    })
    caches.set(machineId, cache)
  }
  return cache
}
