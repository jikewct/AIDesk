import { bindViewers } from './viewer'
import {aiErrors,type ChatContext} from '../../shared/ai'
import { app, ipcMain, type BrowserWindow } from 'electron'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { AIDeskClient, RuntimeError, type Credentials, type Device } from '@aidesk/runtime-sdk'
import {
  LOCAL_MACHINE,
  type AccountSnapshot,
  type Machine,
  type ProjectOwner
} from '../../shared/api'
import { spawn } from 'node-pty'
import type { RuntimeDevice } from '@aidesk/runtime-sdk'

function executable() {
  if (process.env.AIDESK_RUNTIME_BIN) return process.env.AIDESK_RUNTIME_BIN
  const name = process.platform === 'win32' ? 'aidesk-runtime.exe' : 'aidesk-runtime'
  if (app.isPackaged) {
    const path = resolve(process.resourcesPath, name)
    if (existsSync(path)) return path
  } else {
    for (const build of ['debug', 'release']) {
      const path = resolve(app.getAppPath(), '../AIDeskRuntime/target', build, name)
      if (existsSync(path)) return path
    }
  }
  return name
}
const runtimeBin = executable()
const client = new AIDeskClient({
  executable: runtimeBin,
  spawnPty: spawn,
  autoStart: true,
  server: process.env.AIDESK_SERVER_URL || undefined
})
const messages: Record<string, string> = {
  busy: '设备服务正忙，请稍后重试。',
  not_authenticated: '请重新登录。',
  already_authenticated: '已有登录账号，请先退出。',
  forbidden: '没有权限执行此操作。',
  conflict: '账号或设备绑定冲突。',
  invalid_params: '请检查输入的内容。',
  network_error: '无法连接账号服务，请检查网络后重试。',
  timeout: '请求超时，请刷新确认操作结果。',
  server_mismatch: '正在运行的 Runtime 使用了其他账号服务器，请检查服务配置。',
  start_failed: '无法启动 Runtime，请检查 AIDESK_RUNTIME_BIN。',
  identity_mismatch: 'Runtime 设备身份不匹配。'
}
function message(error: unknown) {
  if (error instanceof RuntimeError) {
    if (error.status === 401) return '账号或密码错误，或登录已过期。'
    return messages[error.code] ?? error.message
  }
  return '设备服务不可用，请刷新重试。'
}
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
  restrict: (ids: Set<string>, changed: boolean) => void
) {
  let localEndpoint: string | undefined
  let account: AccountSnapshot['account'] = null
  const remotes = new Map<string, RuntimeDevice>()
  const names = new Map<string, string>()
  const viewers = bindViewers(win, runtimeBin, client.dataDir, owner => {
    const id = owner.endpointId
    if (!account || owner.scope !== account.scope || owner.machineId !== id ||
        id === localEndpoint || !remotes.has(id)) return
    return names.get(id)
  })
  function revoke(id: string) {
    remotes.get(id)?.dispose()
    remotes.delete(id)
  }
  let codes = new Map<string, string>()
  function update(next: AccountSnapshot) {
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
      if (self) local = machine(self, true)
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
  const channels: string[] = []
  let queue = Promise.resolve()
  function handle<T extends unknown[]>(name: string, action: (...args: T) => Promise<unknown>) {
    channels.push(name)
    ipcMain.handle(name, (event, ...args: T) => {
      if (event.senderFrame !== win.webContents.mainFrame) throw Error('无效的窗口请求')
      const result = queue.then(async () => {
        try {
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
  // Project requests can wait on another Host. Keep the account queue independent.
  const projectErrors: Record<string, string> = {
    method_not_found: 'Runtime 版本过旧，请升级并重启 Host。',
    forbidden: '目标设备未授权项目访问，请检查 --allow-projects。',
    network_error: '无法连接项目服务，请检查目标设备及 Runtime 版本。',
    path_unavailable: '项目目录不存在或不可访问。',
    project_store_error: '项目数据库不可用，请检查 Runtime 数据目录。',
    not_found: '项目不存在或已移除，请刷新列表。',
    busy: '项目正在运行，请停止会话后再试。',
    conflict: '设备身份已变化，请重新选择设备。',
    timeout: '项目请求超时，请刷新列表确认结果。'
  }
  function projectRoute(owner:ProjectOwner){
      const local = owner.machineId === LOCAL_MACHINE.id
      const remote = remotes.get(owner.machineId)
      const valid = () =>
        local
          ? localEndpoint === owner.endpointId
          : !!remote &&
            owner.machineId === owner.endpointId &&
            owner.scope === account?.scope &&
            remotes.get(owner.machineId) === remote
      if (!valid()) throw Error('设备不可用或账号已切换，请刷新设备列表。')
    return {valid,route:local?undefined:{deviceCode:remote!.code,expectedEndpointId:owner.endpointId}}
  }
  for(const action of ['providers','list','create','rename','remove','send','cancel','status','events']){
    const channel='ai:'+action
    channels.push(channel)
    ipcMain.handle(channel,async(event,c:ChatContext,value,wait)=>{
      if(event.senderFrame!==win.webContents.mainFrame||!c?.endpointId||typeof c.projectId!=='string'||!c.projectId) throw Error('无效的 AI 请求。')
      const {route,valid}=projectRoute(c)
      const sessions=client.projects(route).sessions
      const ai=client.ai(route)
      const run=async()=>{
        if(action==='providers')return ai.providers()
        if(action==='list')return sessions.list(c.projectId)
        if(action==='create')return sessions.create(c.projectId,value)
        if(typeof c.sessionId!=='string'||!c.sessionId)throw Error('无效的会话。')
        const chat=ai.session(c.projectId,c.sessionId)
        switch(action){
          case 'rename':return sessions.rename(c.projectId,c.sessionId,value)
          case 'remove':return sessions.remove(c.projectId,c.sessionId)
          case 'send':return chat.send(value)
          case 'cancel':return chat.cancel(value)
          case 'status':return chat.status()
          case 'events':return chat.events({afterSeq:value,waitMs:wait})
        }
      }
      try{
        const result=await run()
        if(!valid())throw Error('账号或设备已变化，请刷新。')
        return result
      }catch(error){
        if(error instanceof RuntimeError)throw Error(aiErrors[error.code]??message(error))
        throw error
      }
    })
  }
  for (const action of ['list', 'open', 'rename', 'remove']) {
    const channel = 'projects:' + action
    channels.push(channel)
    ipcMain.handle(channel, async (event, owner: ProjectOwner, value: string, name: string) => {
      if (event.senderFrame !== win.webContents.mainFrame || !owner?.endpointId)
        throw Error('无效的项目请求。')
      const {route,valid}=projectRoute(owner)
      if (
        (action !== 'list' && (typeof value !== 'string' || !value.trim())) ||
        (action === 'rename' && (typeof name !== 'string' || !name.trim()))
      )
        throw Error('项目参数无效。')
      const projects = client.projects(route)
      try {
        const result = await (action === 'list'
          ? projects.list()
          : action === 'open'
            ? projects.open(value)
            : action === 'rename'
              ? projects.rename(value, name)
              : projects.remove(value))
        if (!valid()) throw Error('设备已变化，请刷新项目。')
        return result
      } catch (error) {
        if (error instanceof RuntimeError) throw Error(projectErrors[error.code] ?? message(error))
        throw error
      }
    })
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
    for (const channel of channels) ipcMain.removeHandler(channel)
  })
  return (id: string) => remotes.get(id)
}
