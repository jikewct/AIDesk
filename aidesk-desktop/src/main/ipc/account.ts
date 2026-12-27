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
function machine(d: Device, local: boolean): Machine {
  return {
    id: local ? 'local' : d.endpointId,
    endpointId: d.endpointId,
    name: d.name,
    deviceCode: d.deviceCode,
    platform: d.platform,
    runtimeVersion: d.runtimeVersion,
    bound: true,
    lastSeenAt: d.lastSeenAt,
    status: local || d.online ? 'online' : 'offline'
  }
}

export function bindAccount(
  win: BrowserWindow,
  register: Register,
  client: Pick<AIDeskClient, 'runtime' | 'devices' | 'auth' | 'device' | 'dataDir'>,
  runtimeBin: string,
  restrict: (ids: Set<string>, changed: boolean) => void
) {
  let localEndpoint: string | undefined
  let account: AccountSnapshot['account'] = null
  const remotes = new Map<string, RuntimeDevice>()
  const names = new Map<string, string>()
  const viewers = bindViewers(win, runtimeBin, client.dataDir, (owner) => {
    const id = owner.endpointId
    if (
      !account ||
      owner.scope !== account.scope ||
      owner.machineId !== id ||
      id === localEndpoint ||
      !remotes.has(id)
    )
      return
    return names.get(id)
  })
  function revoke(id: string) {
    remotes.get(id)?.dispose()
    remotes.delete(id)
  }
  let codes = new Map<string, string>()
  function update(next: AccountSnapshot) {
    if (win.isDestroyed()) return next
    localEndpoint = next.machines.find((m) => m.id === LOCAL_MACHINE.id)?.endpointId
    const changed = account?.scope !== next.account?.scope
    account = next.account
    const online = new Map(
      next.machines.flatMap((m) =>
        m.id !== 'local' && m.bound && m.deviceCode && m.status === 'online'
          ? [[m.id, m.deviceCode] as const]
          : []
      )
    )
    for (const [id, device] of remotes) if (changed || online.get(id) !== device.code) revoke(id)
    for (const [id, code] of online) if (!remotes.has(id)) remotes.set(id, client.device(code))
    codes = new Map(
      next.machines.flatMap((m) => (m.bound && m.deviceCode ? [[m.deviceCode, m.id] as const] : []))
    )
    names.clear()
    for (const m of next.machines) if (online.has(m.id)) names.set(m.id, m.name)
    if (changed || !next.stale) viewers.restrict(new Set(codes.values()), changed)
    // A temporary directory outage must not tear down working shells.
    if (changed || !next.stale) restrict(new Set(codes.values()), changed)
    return next
  }
  async function snapshot(restore = false): Promise<AccountSnapshot> {
    let local: Machine = { ...LOCAL_MACHINE, platform: process.platform }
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
      known = status.user ? { user: status.user, scope: scope(status.user.id) } : null
      if (restore || !account || !known) {
        const session = await client.auth.restore()
        if (!session.authenticated || !session.user)
          return update({
            account: null,
            machines: [local],
            warning: account ? '登录已过期，请重新登录。' : undefined
          })
        known = { user: session.user, scope: scope(session.user.id) }
      }
      const { user, devices } = await client.devices.directory()
      const self = devices.find((d) => d.endpointId === info.endpointId)
      if (self) local = { ...local, ...machine(self, true) }
      else local.bound = false
      const remote = devices.filter((d) => !d.isCurrent && d.endpointId !== info.endpointId)
      return update({
        account: { user, scope: scope(user.id) },
        machines: [local, ...remote.map((d) => machine(d, false))]
      })
    } catch (error) {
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
    const remote = remotes.get(owner.machineId)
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
    await client.auth.register(credentials(value))
  })
  handle('account:login', async (value: Credentials) => {
    const info = await client.runtime.info()
    const result = await client.auth.login(credentials(value))
    update({
      account: { user: result.user, scope: JSON.stringify([info.serverOrigin, result.user.id]) },
      machines: [LOCAL_MACHINE]
    })
    return result.deviceBound ? null : '登录成功，本机绑定失败。请在本机概览中重试绑定。'
  })
  handle('account:logout', async () => {
    await client.auth.logout()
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
    viewers.revoke(id)
    revoke(id)
    restrict(new Set(codes.values()), false)
  })
  win.once('closed', () => {
    for (const id of remotes.keys()) revoke(id)
  })
  return { remoteFor: (id: string) => remotes.get(id), projectRoute }
}
