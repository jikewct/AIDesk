import { report, type Reporter } from './diagnostics.js'
import { randomUUID } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'
import type { Host } from './ipc.js'
import { check, RuntimeError, failure, object } from './protocol.js'

type Route = { device_code?: string; expected_endpoint_id?: string }
type Listener = (data: any) => void
type Pending = { resolve: Listener; reject: (e: Error) => void }
const disconnected = () => new RuntimeError('disconnected', 'AI connection closed')
const base = ['snapshot', 'batch', 'reset']

// A single reader preserves frame order even when the first batch shares a TCP
// packet with the subscription response.
class Channel {
  socket: Socket
  methods: string[] = []
  pending = new Map<string, Pending>()
  feeds = new Map<string, Listener>()
  readonly connectionId = randomUUID()
  constructor(
    host: Host,
    onClose: () => void,
    private diagnostic?: Reporter
  ) {
    const socket = (this.socket = createConnection({ host: host.host, port: host.port }))
    let last = Date.now()
    const tick = setInterval(() => {
      if (Date.now() - last > 45000) socket.destroy()
      else this.send({ type: 'ping' })
    }, 15000)
    tick.unref()
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      clearInterval(tick)
      for (const rpc of this.pending.values()) rpc.reject(disconnected())
      this.pending.clear()
      onClose()
      for (const fn of this.feeds.values()) fn(null)
      this.feeds.clear()
    })
    let frame = Buffer.alloc(4),
      pos = 0,
      header = true
    socket.on('data', (chunk) => {
      try {
        let offset = 0
        while (offset < chunk.length) {
          const n = chunk.copy(frame, pos, offset)
          pos += n
          offset += n
          if (pos < frame.length) break
          pos = 0
          if (header) {
            const size = frame.readUInt32BE()
            check(size > 0 && size <= 4194304)
            frame = Buffer.alloc(size)
            header = false
            continue
          }
          const msg = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(frame)))
          frame = Buffer.alloc(4)
          header = true
          last = Date.now()
          if (msg.type === 'pong') continue
          if (msg.type === 'event') {
            check(typeof msg.subscription_id === 'string')
            this.feeds.get(msg.subscription_id)?.(msg)
            continue
          }
          check(msg.type === 'response' && typeof msg.id === 'string')
          const rpc = this.pending.get(msg.id)
          if (!rpc) continue
          if (msg.error) {
            const e = failure(msg.error)
            rpc.reject(new RuntimeError(e.code, e.message, e.status))
          } else rpc.resolve(object(msg.result))
          this.pending.delete(msg.id)
          if (!this.pending.size && !this.feeds.size) socket.unref()
        }
      } catch {
        socket.destroy()
      }
    })
  }
  send(value: object, token?: Buffer) {
    const body = Buffer.from(JSON.stringify(value))
    if (body.length > 65536)
      throw new RuntimeError('request_too_large', 'AI request exceeds 64 KiB')
    const size = Buffer.alloc(4)
    size.writeUInt32BE(body.length)
    this.socket.write(Buffer.concat(token ? [token, size, body] : [size, body]))
  }
  rpc(method: string, params: object, token?: Buffer, install?: Listener) {
    return new Promise<any>((resolve, reject) => {
      if (this.socket.destroyed) throw disconnected()
      if (!token && !this.methods.includes(method))
        throw new RuntimeError('unsupported_method', method)
      const id = token ? this.connectionId : randomUUID()
      if (!token)
        report(this.diagnostic, {
          event: 'ai.rpc',
          method,
          requestId: id,
          connectionId: this.connectionId
        })
      this.send(
        token ? { version: 1, id, method, params } : { type: 'request', id, method, params },
        token
      )
      this.socket.ref()
      const timeout = setTimeout(() => this.socket.destroy(), 60000)
      this.pending.set(id, {
        resolve: (data) => {
          clearTimeout(timeout)
          install?.(data)
          resolve(data)
        },
        reject: (e) => {
          clearTimeout(timeout)
          reject(e)
        }
      })
    })
  }
  drop(id: string) {
    this.feeds.delete(id)
    return this.rpc('ai.session.unsubscribe', { subscription_id: id }).catch(() => undefined)
  }
}

export class AIConnection {
  private connection?: Promise<Channel>
  private endpoint?: string
  private closed = false
  private stops = new Set<() => void>()
  constructor(
    private host: () => Promise<Host & { methods: string[] }>,
    private route: Route,
    private diagnostic?: Reporter
  ) {}
  private open() {
    if (this.closed) throw disconnected()
    if (!this.connection) {
      const pending = this.connect(() => {
        if (this.connection === pending) this.connection = undefined
      })
      this.connection = pending
      pending.catch(() => {
        if (this.connection === pending) this.connection = undefined
      })
    }
    return this.connection
  }
  private async connect(clear: () => void) {
    const host = await this.host()
    if (this.closed) throw disconnected()
    if (!host.methods.includes('ai.connect'))
      throw new RuntimeError('method_not_found', 'AI V2 unavailable')
    const start = performance.now()
    let connected = false
    const c = new Channel(
      host,
      () => {
        clear()
        if (connected) remote('remote.disconnected')
      },
      this.diagnostic
    )
    const remote = (
      event:
        'remote.connecting' | 'remote.connected' | 'remote.disconnected' | 'remote.connect_failed',
      error?: unknown
    ) => {
      if (this.route.device_code)
        report(this.diagnostic, {
          event,
          errorCode: error instanceof RuntimeError ? error.code : undefined,
          connectionId: c.connectionId,
          endpointId: this.endpoint ?? this.route.expected_endpoint_id,
          durationMs: Math.round(performance.now() - start)
        })
    }
    remote('remote.connecting')
    try {
      const hello = await c.rpc(
        'ai.connect',
        {
          protocol: 2,
          features: [...base, 'list_watch'],
          ...this.route,
          ...(this.route.device_code && this.endpoint
            ? { expected_endpoint_id: this.endpoint }
            : {})
        },
        host.token
      )
      check(
        hello.protocol === 2 &&
          base.every((f) => hello.features?.includes(f)) &&
          Array.isArray(hello.methods) &&
          typeof hello.endpoint_id === 'string'
      )
      const expected =
        this.endpoint ??
        (this.route.device_code ? this.route.expected_endpoint_id : host.endpointId)
      if (expected && expected !== hello.endpoint_id)
        throw new RuntimeError('identity_mismatch', 'AI endpoint changed')
      this.endpoint = hello.endpoint_id
      c.methods = hello.methods
      connected = true
      remote('remote.connected')
      return c
    } catch (e) {
      remote('remote.connect_failed', e)
      c.socket.destroy()
      throw e
    }
  }
  async call<T>(method: string, params: object): Promise<T> {
    return (await this.open()).rpc('ai.' + method, params)
  }
  close() {
    this.closed = true
    for (const stop of this.stops) stop()
    void this.connection?.then(
      (c) => c.socket.destroy(),
      () => {}
    )
  }
  watch(
    params: Record<string, unknown>,
    receive: Listener,
    error: (e: Error) => void,
    list = false
  ) {
    let generation = 0,
      stopped = false,
      timer: ReturnType<typeof setTimeout> | undefined
    let cursor = params.resume_cursor as string | undefined,
      active: { channel: Channel; id: string } | undefined
    const release = () => {
      const old = active
      active = undefined
      if (old) void old.channel.drop(old.id)
    }
    const stop = () => {
      stopped = true
      generation++
      clearTimeout(timer)
      release()
      this.stops.delete(stop)
    }
    const attach = async (force = false) => {
      const epoch = ++generation
      clearTimeout(timer)
      try {
        const channel = await this.open()
        if (stopped || generation !== epoch) return
        const args = list
          ? { ...params, watch: true }
          : { ...params, resume_cursor: force ? undefined : cursor, force_reset: force }
        await channel.rpc(
          list ? 'ai.session.list' : 'ai.session.subscribe',
          args,
          undefined,
          (initial) => {
            const id = initial.subscription_id
            check(typeof id === 'string')
            if (stopped || generation !== epoch) {
              void channel.drop(id)
              return
            }
            release()
            active = { channel, id }
            if (!list) {
              check(typeof initial.cursor === 'string')
              check(
                initial.mode === 'resume'
                  ? initial.cursor === cursor
                  : initial.snapshot?.sync_cursor === initial.cursor
              )
              cursor = initial.cursor
            }
            channel.feeds.set(id, (msg) => {
              if (stopped || generation !== epoch) return
              if (!msg) {
                active = undefined
                timer = setTimeout(() => void attach(), 750)
                return
              }
              if (msg.kind === 'error' || msg.kind === 'end') {
                stop()
                error(
                  new RuntimeError(
                    msg.data.code ?? 'disconnected',
                    msg.data.message ?? 'Subscription ended'
                  )
                )
                return
              }
              if (msg.kind === 'batch') {
                if (msg.cursor === cursor) return
                if (msg.from_cursor !== cursor || !Array.isArray(msg.data?.changes)) {
                  void attach(true)
                  return
                }
              }
              if (!list) {
                if (
                  typeof msg.cursor !== 'string' ||
                  (msg.kind !== 'batch' &&
                    (msg.kind !== 'reset' || msg.data?.snapshot?.sync_cursor !== msg.cursor))
                ) {
                  void attach(true)
                  return
                }
                cursor = msg.cursor
              }
              receive(msg)
            })
            receive(initial)
          }
        )
      } catch (e) {
        if (stopped || epoch !== generation) return
        if (
          e instanceof RuntimeError &&
          ['disconnected', 'host_unavailable', 'network_error', 'timeout'].includes(e.code)
        ) {
          timer = setTimeout(() => void attach(force), 1500)
        } else stop()
        error(e as Error)
      }
    }
    this.stops.add(stop)
    void attach(params.force_reset === true)
    return {
      stop,
      reset: () => {
        if (!stopped) void attach(true)
      }
    }
  }
}
