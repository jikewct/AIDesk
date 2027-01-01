import { log, errorCode, machine as machineFields, operation } from '../logging'
import { bindViewers } from './viewer'
import type { BrowserWindow } from 'electron'
import {
  RuntimeError,
  type AIDeskClient,
  type Credentials,
  type Device,
  type RuntimeDevice
} from '@aidesk/runtime-sdk'
import { message, type Register } from './handlers'
import {
  LOCAL_MACHINE,
  type AccountSnapshot,
  type Machine,
  type ProjectOwner
} from '../../shared/api'
function offlineReason(d: Device) {
  if (d.extends?.accountLoggedIn == null) return '无法确认登录状态，请更新账号服务和 Runtime'
  if (!d.extends.deviceOnline) return '设备离线 · 心跳超时或尚未报到'
  if (!d.extends.accountLoggedIn) return '对方未登录当前账号'
}

function machine(d: Device, local: boolean, localError?: string): Machine {
  const reason = local ? undefined : localError || offlineReason(d)
  return {
    id: local ? 'local' : d.endpointId,
    endpointId: d.endpointId,
    name: d.name,
    deviceCode: d.deviceCode,
    platform: d.platform,
    runtimeVersion: d.runtimeVersion,
    bound: true,
    lastSeenAt: d.lastSeenAt,
    offlineReason: reason,
    status: reason ? 'offline' : 'online'
  }
}

export function bindAccount(
  win: BrowserWindow,
  register: Register,
  client: Pick<AIDeskClient, 'runtime' | 'devices' | 'auth' | 'device' | 'assistance' | 'dataDir'>,
  runtimeBin: string,
  restrict: (ids: Set<string>, changed: boolean) => void
) {
  let localEndpoint: string | undefined
  let account: AccountSnapshot['account'] = null
  const remotes = new Map<string, RuntimeDevice>()
  const onlineNames = new Map<string, string>()
  const viewers = bindViewers(win, runtimeBin, client.dataDir, register, (owner) => {
    const id = owner.endpointId
    if (
      !account ||
      owner.scope !== account.scope ||
      owner.machineId !== id ||
      id === localEndpoint ||
      !remotes.has(id)
    )
      return
    const name = onlineNames.get(id)
    const device = remotes.get(id)
    return name && device ? { name, code: device.code } : undefined
  })
  register('viewer:invite', () => client.assistance.issue())
  register('viewer:cancel-invite', () => client.assistance.cancel())
  register('viewer:assist', async (code: string) => {
    const id = await client.assistance.join(code)
    if (onlineNames.has(id)) throw Error('同账号在线设备请直接从设备列表打开远程桌面。')
    await viewers.assist(id)
    return id
  })
  function revoke(id: string) {
    remotes.get(id)?.dispose()
    remotes.delete(id)
  }
  let statuses = new Map<string, Machine['status']>()
  let codes = new Map<string, string>()
  function update(next: AccountSnapshot, retained = new Set<string>()) {
    if (win.isDestroyed()) return next
    localEndpoint = next.machines.find((m) => m.id === LOCAL_MACHINE.id)?.endpointId
    const changed = account?.scope !== next.account?.scope
    if (changed) statuses.clear()
    if (!next.stale) {
      for (const m of next.machines) {
        if (statuses.has(m.id) && statuses.get(m.id) !== m.status)
          log('device.status_changed', { ...machineFields(m.id, m.endpointId), status: m.status })
      }
      statuses = new Map(next.machines.map((m) => [m.id, m.status]))
    }
    account = next.account
    const online = new Map(
      next.machines.flatMap((m) =>
        m.id !== 'local' && m.bound && m.deviceCode && m.status === 'online'
          ? [[m.id, m.deviceCode] as const]
          : []
      )
    )
    // remotes 持有在途命令、终端及 AI 订阅。只有 onlineNames 中的在线设备可发起新操作。
    for (const [id, device] of remotes) {
      if (changed || (!next.stale && (!retained.has(id) || (online.has(id) && online.get(id) !== device.code))))
        revoke(id)
    }
    for (const [id, code] of online) if (!remotes.has(id)) remotes.set(id, client.device(code, id))
    codes = new Map(
      next.machines.flatMap((m) => (m.bound && m.deviceCode ? [[m.deviceCode, m.id] as const] : []))
    )
    onlineNames.clear()
    for (const m of next.machines) if (online.has(m.id)) onlineNames.set(m.id, m.name)
    const active = new Set(remotes.keys())
    viewers.restrict(active, changed)
    restrict(active, changed)
    return next
  }
  async function snapshot(restore = false): Promise<AccountSnapshot> {
    let local: Machine = { ...LOCAL_MACHINE, platform: process.platform }
    const details = operation()
    let known = account
    try {
      const info = await client.runtime.info()
      const status = await client.runtime.status()
      local = {
        ...local,
        endpointId: info.endpointId,
        runtimeVersion: info.runtimeVersion,
        legacyAiHost: !info.methods.includes('ai.connect') || info.methods.includes('ai.subscribe'),
        deviceCode: status.deviceCode ?? undefined
      }
      const scope = (id: string) => JSON.stringify([info.serverOrigin, id])
      if (status.user) known = { user: status.user, scope: scope(status.user.id) }
      if (restore || !account || !status.user) {
        const session = await client.auth.restore()
        if (session.authenticated) log('auth.restored', details())
        if (!session.authenticated || !session.user)
          return update({
            account: null,
            machines: [local],
            warning: account ? '登录已过期，请重新登录。' : undefined
          })
        known = { user: session.user, scope: scope(session.user.id) }
      }
      const { user, devices } = await client.devices.directory()
      log('device.list_loaded', { ...details(), count: devices.length })
      const self = devices.find((d) => d.endpointId === info.endpointId)
      if (self) local = { ...local, ...machine(self, true) }
      else local.bound = false
      const localError = !self
        ? '请先绑定本机'
        : offlineReason(self) && '本机账号尚未在线，请检查连接或更新服务端和 Runtime'
      const remote = devices.filter((d) => !d.isCurrent && d.endpointId !== info.endpointId)
      const retained = new Set<string>()
      if (self && self.extends?.accountLoggedIn !== false) {
        for (const d of remote)
          if (d.extends?.accountLoggedIn !== false) retained.add(d.endpointId)
      }
      return update(
        {
          account: { user, scope: scope(user.id) },
          machines: [local, ...remote.map((d) => machine(d, false, localError))]
        },
        retained
      )
    } catch (error) {
      log('device.list_failed', { ...details(), error_code: errorCode(error) }, 'WARN')
      const expired =
        error instanceof RuntimeError &&
        (error.code === 'not_authenticated' || error.status === 401)
      return update({
        account: expired ? null : known,
        machines: [local],
        stale: !expired,
        warning: expired ? '登录已过期，请重新登录。' : message(error)
      })
    }
  }
  // 现有连接在目录暂不可用时仍可展示路径，路径不参与授权。
  register('devices:connections', async () => {
    const scope = account?.scope
    if (!scope || !remotes.size) return []
    const connections = await client.devices.connections()
    if (scope !== account?.scope) return []
    return connections.filter(({ endpointId }) => remotes.has(endpointId))
  })
  let queue = Promise.resolve()
  function handle<T extends unknown[]>(name: string, action: (...args: T) => Promise<unknown>) {
    register(name, (...args: T) => {
      const result = queue.then(async () => {
        try {
          if (win.isDestroyed()) throw Error()
          return await action(...args)
        } catch (error) {
          throw Error(message(error))
        }
      })
      queue = result.then(
        () => {},
        () => {}
      )
      return result
    })
  }
  function credentials(value: Credentials) {
    if (
      typeof value?.username !== 'string' ||
      !value.username.trim() ||
      typeof value.password !== 'string' ||
      !value.password
    )
      throw new RuntimeError('invalid_params', 'Invalid credentials')
    return { username: value.username.trim(), password: value.password }
  }
  function requireCode(code: string) {
    if (!account || !codes.has(code)) throw new RuntimeError('forbidden', 'Unknown device')
  }
  function projectRoute(owner: ProjectOwner) {
    const local = owner.machineId === LOCAL_MACHINE.id
    const remote = remoteFor(owner.machineId)
    const valid = () =>
      !win.isDestroyed() &&
      (local
        ? localEndpoint === owner.endpointId
        : !!remote &&
          owner.machineId === owner.endpointId &&
          owner.scope === account?.scope &&
          remotes.get(owner.machineId) === remote)
    if (!valid()) throw Error('设备不可用或账号已切换，请刷新设备列表。')
    return {
      valid,
      route: local ? undefined : { deviceCode: remote!.code, expectedEndpointId: owner.endpointId }
    }
  }
  handle('account:restore', () => snapshot(true))
  handle('devices:list', () => snapshot())
  handle('account:register', async (value: Credentials) => {
    const details = operation()
    await client.auth.register(credentials(value))
    log('auth.registered', details())
  })
  handle('account:login', async (value: Credentials) => {
    const details = operation()
    log('auth.login_started', details())
    try {
      const info = await client.runtime.info()
      const result = await client.auth.login(credentials(value))
      log('auth.login_succeeded', { ...details(), device_bound: result.deviceBound })
      update({
        account: { user: result.user, scope: JSON.stringify([info.serverOrigin, result.user.id]) },
        machines: [LOCAL_MACHINE]
      })
      return result.deviceBound ? null : '登录成功，本机绑定失败。请在本机概览中重试绑定。'
    } catch (error) {
      log('auth.login_failed', { ...details(), error_code: errorCode(error) }, 'WARN')
      throw error
    }
  })
  handle('account:logout', async () => {
    const details = operation()
    await client.auth.logout()
    log('auth.logged_out', details())
    update({ account: null, machines: [LOCAL_MACHINE] })
  })
  handle('devices:bind', async () => {
    await client.devices.bind()
  })
  handle('devices:rename', async (code: string, name: string) => {
    requireCode(code)
    if (typeof name !== 'string' || !name.trim())
      throw new RuntimeError('invalid_params', 'Invalid name')
    await client.devices.rename(code, name.trim())
  })
  handle('devices:unbind', async (code: string) => {
    requireCode(code)
    const id = codes.get(code)!
    await client.devices.unbind(code)
    codes.delete(code)
    for (const peer of remotes.keys()) {
      if (id === LOCAL_MACHINE.id || peer === id) {
        onlineNames.delete(peer)
        revoke(peer)
      }
    }
    const active = new Set(remotes.keys())
    viewers.restrict(active, false)
    restrict(active, false)
  })
  win.once('closed', () => {
    for (const id of remotes.keys()) revoke(id)
  })
  function remoteFor(id: string) {
    return onlineNames.has(id) ? remotes.get(id) : undefined
  }
  return { remoteFor, projectRoute }
}
