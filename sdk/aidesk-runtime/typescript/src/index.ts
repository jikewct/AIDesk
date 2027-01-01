import { report, type Reporter } from './diagnostics.js'
export type { Diagnostic } from './diagnostics.js'
export { startViewer, type ViewerLogLevel, type ViewerState, type DesktopResolution } from './viewer.js'
import { aiClient } from './ai.js'
export type * from './ai.js'
import { AIConnection } from './stream.js'
import { RuntimeDevice, type PtyFactory } from './remote.js'
export {
  type RuntimeDevice,
  type TransferStatus,
  type StartTransferRequest,
  type ExecOptions,
  type ExecResult,
  type PtyFactory,
  type TerminalSession
} from './remote.js'
export type { Directory, DirectoryListing } from './directories.js'
export * from './file-types.js'
import { spawn } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
export type { DeviceConnection } from './ipc.js'
import { assistance, discover, readConnections, request, type Host } from './ipc.js'
import * as protocol from './protocol.js'
import { RuntimeError } from './protocol.js'
export { RuntimeError }
export type User = ReturnType<typeof protocol.user>
export type Device = ReturnType<typeof protocol.device>
export type RuntimeInfo = ReturnType<typeof protocol.info>
export type Project = ReturnType<typeof protocol.project>
export type ProjectSession = ReturnType<typeof protocol.session>
export type ProjectTarget = { deviceCode: string; expectedEndpointId?: string }
export type RuntimeStatus = ReturnType<typeof protocol.status>
export type HeartbeatStatus = ReturnType<typeof protocol.heartbeat>
export type LoginResult = ReturnType<typeof protocol.login>
export type AccountDirectory = ReturnType<typeof protocol.directory>
export type Credentials = { username: string; password: string }
export interface ClientOptions {
  onDiagnostic?: Reporter
  spawnPty?: PtyFactory
  dataDir?: string
  executable?: string
  autoStart?: boolean
  desktopBuild?: string
  server?: string
  noProxy?: boolean
  timeoutMs?: number
  startupTimeoutMs?: number
  endpointId?: string
}
function target(code: string) {
  if (typeof code !== 'string' || !/^\d{10}$/.test(code))
    throw new RuntimeError('invalid_params', 'Expected a ten-digit device code')
  return { device_code: code }
}
function unavailable(error: unknown) {
  return error instanceof RuntimeError && error.code === 'host_unavailable'
}
type ConnectedHost = Host & { methods: string[] }
export class AIDeskClient {
  readonly dataDir: string
  readonly #options: ClientOptions
  readonly #timeout: number
  #host?: ConnectedHost
  #connecting?: Promise<ConnectedHost>
  #endpoint?: string

  constructor(options: ClientOptions = {}) {
    this.#options = { ...options }
    const dir = options.dataDir || process.env.AIDESK_DATA_DIR || '~/.aidesk/aidesk'
    this.dataDir = resolve(dir.replace(/^~(?=[/\\]|$)/, () => homedir()))
    this.#endpoint = options.endpointId
    this.#timeout = options.timeoutMs ?? 60000
    for (const ms of [this.#timeout, options.startupTimeoutMs ?? 15000])
      if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2147483647)
        throw new RuntimeError('invalid_params', 'Invalid timeout')
  }

  async #attach(timeout: number) {
    const host = await discover(this.dataDir)
    if (this.#endpoint && host.endpointId !== this.#endpoint)
      throw new RuntimeError('identity_mismatch', 'Unexpected Runtime endpoint')
    const info = await request(host, timeout, 'runtime.info', {}, protocol.info)
    if (info.apiVersion !== 1)
      throw new RuntimeError('unsupported_version', 'Expected Runtime API v1')
    if (
      this.#options.server &&
      new URL(this.#options.server).origin !== new URL(info.serverOrigin).origin
    )
      throw new RuntimeError('server_mismatch', 'Unexpected Runtime account server')
    const identity = await request(host, timeout, 'device.identity', {}, protocol.identity)
    const expected = await realpath(join(this.dataDir, 'device.key')).catch(() => null)
    const actual = await realpath(identity.keyPath).catch(() => null)
    if (
      !expected ||
      actual !== expected ||
      info.endpointId !== host.endpointId ||
      identity.endpointId !== host.endpointId
    )
      throw new RuntimeError('identity_mismatch', 'Runtime identity or data directory mismatch')
    this.#endpoint = host.endpointId
    this.#host = { ...host, methods: info.methods }
    return this.#host
  }

  async #startOrAttach() {
    try {
      return await this.#attach(this.#timeout)
    } catch (error) {
      if (!unavailable(error) || !this.#options.autoStart) throw error
    }
    const options = this.#options
    const args = ['--data-dir', this.dataDir]
    if (options.server) args.push('--server', options.server)
    if (options.noProxy) args.push('--no-proxy')
    report(options.onDiagnostic, { event: 'runtime.starting' })
    args.push('host')
    if (options.desktopBuild) args.push('--desktop-build', options.desktopBuild)
    const child = spawn(options.executable || 'aidesk-runtime', args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    })
    let failed = false
    child.once('error', () => {
      failed = true
    })
    child.unref()
    const deadline = Date.now() + (options.startupTimeoutMs ?? 15000)
    while (Date.now() < deadline) {
      await delay(100)
      try {
        return await this.#attach(Math.max(1, Math.min(this.#timeout, deadline - Date.now())))
      } catch (error) {
        if (!unavailable(error)) throw error
      }
      if (failed || child.exitCode !== null || child.signalCode !== null)
        throw new RuntimeError('start_failed', 'Runtime Host could not start')
    }
    throw new RuntimeError('timeout', 'Runtime Host startup timed out')
  }

  #ensure() {
    const attached = !!this.#host
    const start = performance.now()
    return (this.#connecting ??= this.#startOrAttach()
      .then(
        (host) => {
          if (!attached)
            report(this.#options.onDiagnostic, {
              event: 'runtime.attached',
              endpointId: host.endpointId,
              durationMs: Math.round(performance.now() - start)
            })
          return host
        },
        (error) => {
          report(this.#options.onDiagnostic, {
            event: 'runtime.start_failed',
            errorCode: error instanceof RuntimeError ? error.code : undefined,
            durationMs: Math.round(performance.now() - start)
          })
          throw error
        }
      )
      .finally(() => {
        this.#connecting = undefined
      }))
  }
  async connect() {
    await this.#ensure()
  }
  readonly #channels = new Map<string, AIConnection>()
  disconnect() {
    for (const channel of this.#channels.values()) channel.close()
    this.#channels.clear()
    this.#host = undefined
  }

  async #call<T>(
    method: string,
    decode: (value: unknown) => T,
    params: object = {},
    retryRead = false
  ): Promise<T> {
    return this.#withHost((host) => {
      if (method.startsWith('project.') && !host.methods.includes(method))
        throw new RuntimeError('method_not_found', 'Runtime does not support ' + method)
      return request(host, this.#timeout, method, params, decode)
    }, retryRead)
  }

  async #withHost<T>(read: (host: ConnectedHost) => Promise<T>, retryRead = false): Promise<T> {
    const host = this.#host ?? (await this.#ensure())
    try {
      return await read(host)
    } catch (error) {
      if (
        error instanceof RuntimeError &&
        ['host_unavailable', 'disconnected', 'timeout'].includes(error.code)
      ) {
        if (this.#host === host) {
          this.#host = undefined
          report(this.#options.onDiagnostic, {
            event: 'runtime.disconnected',
            errorCode: error.code
          })
        }
        if (retryRead && error.code !== 'timeout') return this.#withHost(read)
      }
      throw error
    }
  }
  #route(remote?: ProjectTarget) {
    const expected = remote?.expectedEndpointId
    if (
      expected !== undefined &&
      (typeof expected !== 'string' || !/^[a-f0-9]{64}$/i.test(expected))
    )
      throw new RuntimeError('invalid_params', 'Invalid endpoint ID')
    return remote === undefined
      ? {}
      : { ...target(remote.deviceCode), expected_endpoint_id: expected }
  }
  ai(remote?: ProjectTarget) {
    const route = this.#route(remote)
    const key = JSON.stringify(route)
    let channel = this.#channels.get(key)
    if (!channel) {
      channel = new AIConnection(() => this.#ensure(), route, this.#options.onDiagnostic)
      this.#channels.set(key, channel)
    }
    return aiClient(channel)
  }
  projects(remote?: ProjectTarget) {
    const route = this.#route(remote)
    const call = <T>(method: string, decode: (value: unknown) => T, params: object, read = false) =>
      this.#call('project.' + method, decode, { ...route, ...params }, read)
    const { project, session, arrayOf, empty } = protocol
    return {
      list: () => call('list', arrayOf(project), {}, true),
      open: (path: string) => call('open', project, { path }),
      get: (projectId: string) => call('get', project, { project_id: projectId }, true),
      rename: (projectId: string, name: string) =>
        call('rename', project, { project_id: projectId, name }),
      remove: (projectId: string) => call('remove', empty, { project_id: projectId }),
      sessions: {
        list: (projectId: string) =>
          call('session.list', arrayOf(session), { project_id: projectId }, true),
        create: (projectId: string, title?: string) =>
          call('session.create', session, { project_id: projectId, title }),
        get: (projectId: string, sessionId: string) =>
          call('session.get', session, { project_id: projectId, session_id: sessionId }, true),
        rename: (projectId: string, sessionId: string, title: string) =>
          call('session.rename', session, { project_id: projectId, session_id: sessionId, title }),
        remove: (projectId: string, sessionId: string) =>
          call('session.remove', empty, { project_id: projectId, session_id: sessionId })
      }
    }
  }

  device(code: string, endpointId?: string) {
    target(code)
    return new RuntimeDevice(
      code,
      this.dataDir,
      this.#options.executable || 'aidesk-runtime',
      async () => {
        if (!this.#host) await this.#ensure()
      },
      this.#options.spawnPty,
      this.#options.onDiagnostic,
      endpointId,
      (method, params, id) =>
        this.#call(
          'file.transfer.' + method,
          (value) => protocol.transferStatus(value, id),
          params,
          method === 'get'
        )
    )
  }
  readonly runtime = {
    info: () => this.#call('runtime.info', protocol.info, {}, true),
    config: async () => {
      // Diagnostics must not start a missing Host, even when autoStart is enabled.
      const host = this.#host ?? (await this.#attach(this.#timeout))
      if (!host.methods.includes('runtime.config'))
        throw new RuntimeError('method_not_found', 'Host does not support runtime.config')
      return this.#call('runtime.config', protocol.config)
    },
    status: () => this.#call('runtime.status', protocol.status, {}, true),
    stop: async () => {
      // Never launch a missing Host just to stop it.
      if (!this.#host) await this.#attach(this.#timeout)
      await this.#call('runtime.stop', protocol.empty)
      this.disconnect()
    }
  }
  readonly auth = {
    register: async ({ username, password }: Credentials) =>
      this.#call('auth.register', protocol.user, { username, password }),
    login: async ({ username, password }: Credentials) =>
      this.#call('auth.login', protocol.login, { username, password }),
    restore: () => this.#call('auth.restore', protocol.restored),
    me: () => this.#call('auth.me', protocol.user, {}, true),
    logout: () => this.#call('auth.logout', protocol.empty)
  }
  readonly assistance = {
    issue: () => this.#withHost((host) => assistance(host, 'issue')),
    cancel: () => this.#withHost((host) => assistance(host, 'cancel')),
    join: (invite: string) => this.#withHost((host) => assistance(host, 'join', invite))
  }
  readonly devices = {
    connections: () =>
      this.#withHost((host) => readConnections(host, Math.min(this.#timeout, 3000))),
    identity: () => this.#call('device.identity', protocol.identity, {}, true),
    code: () => this.#call('device.code', protocol.deviceCode),
    bind: () => this.#call('device.bind', protocol.device),
    list: () => this.#call('device.list', protocol.devices, {}, true),
    directory: () => this.#call('device.directory', protocol.directory, {}, true),
    get: async (code: string) => this.#call('device.get', protocol.device, target(code), true),
    rename: async (code: string, name: string) =>
      this.#call('device.rename', protocol.device, { ...target(code), name }),
    unbind: async (code: string) => this.#call('device.unbind', protocol.empty, target(code)),
    heartbeat: () => this.#call('device.heartbeat', protocol.device),
    heartbeatStatus: () => this.#call('device.heartbeat.status', protocol.heartbeat, {}, true)
  }
}
