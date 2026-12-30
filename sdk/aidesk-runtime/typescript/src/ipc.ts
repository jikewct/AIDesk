import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import { createConnection, isIPv4 } from 'node:net'
import { join } from 'node:path'
import { check, failure, object, RuntimeError } from './protocol.js'

export async function discover(dir: string) {
  try {
    const file = await open(join(dir, 'node-ipc.json'), 'r')
    try {
      const stat = await file.stat()
      check(stat.isFile() && stat.size <= 4096)
      if (process.platform !== 'win32')
        check(stat.uid === process.getuid?.() && !(stat.mode & 0o077))
      const { address, token, endpoint_id } = object(JSON.parse(await file.readFile('utf8')))
      check(
        typeof address === 'string' &&
          typeof endpoint_id === 'string' &&
          /^[a-f0-9]{64}$/i.test(endpoint_id)
      )
      const match = /^(127\.[\d.]+|\[::1\]):(\d{1,5})$/.exec(address)
      check(
        match && (match[1] === '[::1]' || isIPv4(match[1])) && +match[2] > 0 && +match[2] <= 65535
      )
      check(
        Array.isArray(token) &&
          token.length === 32 &&
          token.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
      )
      return {
        host: match[1] === '[::1]' ? '::1' : match[1],
        port: +match[2],
        token: Buffer.from(token),
        endpointId: endpoint_id
      }
    } finally {
      await file.close()
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new RuntimeError('host_unavailable', 'Runtime discovery file missing')
    throw new RuntimeError('invalid_discovery', 'Cannot validate Runtime discovery file')
  }
}
export type Host = Awaited<ReturnType<typeof discover>>

export async function request<T>(
  host: Host,
  timeout: number,
  method: string,
  params: object,
  decode: (value: unknown) => T
) {
  const id = randomUUID()
  const payload = Buffer.from(JSON.stringify({ version: 1, id, method, params }))
  const bytes = await exchange(host, timeout, payload)
  let raw: unknown
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new RuntimeError('invalid_response', 'Invalid response JSON')
  }
  const response = object(raw)
  check(
    response.id === id && response.version === 1 && 'result' in response !== 'error' in response
  )
  if ('error' in response) {
    const error = failure(response.error)
    throw new RuntimeError(error.code, error.message, error.status)
  }
  return decode(response.result)
}

async function exchange(host: Host, timeout: number, payload: Buffer) {
  if (payload.length > 65536)
    throw new RuntimeError('request_too_large', 'Runtime request exceeds 64 KiB')
  const header = Buffer.alloc(36)
  host.token.copy(header)
  header.writeUInt32BE(payload.length, 32)
  return new Promise<Buffer>((resolve, reject) => {
    const socket = createConnection({ host: host.host, port: host.port })
    const timer = setTimeout(
      () => socket.destroy(new RuntimeError('timeout', 'Runtime request timed out')),
      timeout
    )
    let frame = Buffer.alloc(4),
      offset = 0,
      readingHeader = true
    socket.once('connect', () => socket.write(Buffer.concat([header, payload])))
    socket.once('error', (error: NodeJS.ErrnoException) =>
      reject(
        error instanceof RuntimeError
          ? error
          : new RuntimeError(
              error.code === 'ECONNREFUSED' ? 'host_unavailable' : 'disconnected',
              'Runtime connection failed'
            )
      )
    )
    socket.once('close', () => {
      clearTimeout(timer)
      reject(new RuntimeError('disconnected', 'Runtime closed before sending a complete response'))
    })
    socket.on('data', (chunk) => {
      let pos = 0
      while (pos < chunk.length) {
        const count = chunk.copy(frame, offset, pos)
        offset += count
        pos += count
        if (offset < frame.length) return
        if (!readingHeader) {
          socket.destroy()
          resolve(frame)
          return
        }
        const size = frame.readUInt32BE()
        if (!size || size > 4194304) {
          socket.destroy(new RuntimeError('invalid_response', 'Invalid response size'))
          return
        }
        frame = Buffer.alloc(size)
        offset = 0
        readingHeader = false
      }
    })
  })
}

// 连接码只通过本机认证 IPC 传递。拒绝批量码、中继码和含分隔符的输入。
const invitePattern = /^rc1[1-9A-HJ-NP-Za-km-z]{50,4096}$/
export async function assistance(host: Host, action: 'issue' | 'cancel' | 'join', invite?: string) {
  if (action === 'join' && (typeof invite !== 'string' || !invitePattern.test(invite)))
    throw new RuntimeError('invalid_params', '请输入完整的临时协助码。')
  const command =
    action === 'issue' ? 'assist-code' : action === 'cancel' ? 'assist-cancel' : 'paste\t' + invite
  const reply = (await exchange(host, 5000, Buffer.from(command))).toString('utf8')
  if (!reply.startsWith('ok\t'))
    throw new RuntimeError('unavailable', '临时协助不可用，请检查协助码和双方 Runtime 版本。')
  const value = reply.slice(3)
  if (action === 'cancel') return ''
  if (action === 'issue') {
    check(invitePattern.test(value))
    return value
  }
  check(/^[a-f0-9]{64}$/.test(value) && value !== host.endpointId)
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    const snapshot = (await exchange(host, 2000, Buffer.from('peek'))).toString('utf8')
    if (
      snapshot.split('\n').some((line) => {
        const fields = line.split('\t')
        return fields[0] === 'dev' && fields[1] === value && fields[5] === 'online'
      })
    )
      return value
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new RuntimeError('timeout', '未连接到对方，请确认设备在线并重新生成协助码。')
}

// peek 只读本机节点快照，不登记大厅窗口或文件接收心跳。
export async function readConnections(host: Host, timeout: number) {
  const bytes = await exchange(host, timeout, Buffer.from('peek'))
  return parseConnections(bytes.toString('utf8'), host.endpointId)
}

export type DeviceConnection = {
  endpointId: string
  route: 'direct' | 'relay' | 'public'
  rttMs?: number
  lan: boolean
}

export function parseConnections(snapshot: string, localId: string) {
  const lines = snapshot.split('\n')
  check(lines[0].startsWith('ok\tme\t' + localId + '\t'))
  const connections: DeviceConnection[] = []
  for (const line of lines) {
    if (!line.startsWith('dev\t')) continue
    const [, endpointId, , , , status, rtt, code, lan] = line.split('\t', 9)
    if (status !== 'online' || !/^[a-f0-9]{64}$/.test(endpointId) || endpointId === localId)
      continue
    const route =
      code === '1' ? 'direct' : code === '2' ? 'relay' : code === '3' ? 'public' : undefined
    if (!route || (lan !== '0' && lan !== '1')) continue
    const ms = Number(rtt)
    connections.push({
      endpointId,
      route,
      lan: lan === '1',
      rttMs: Number.isFinite(ms) && ms > 0 ? ms : undefined
    })
  }
  return connections
}
