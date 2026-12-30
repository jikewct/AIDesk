import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readdir, rename, unlink, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'

import { levels, rotation, type ConfigGroup, type LogLevel } from './config'
const { archives, segment } = rotation
type Level = 'INFO' | 'WARN' | 'ERROR' | 'DEBUG' | 'TRACE'
type Fields = Record<string, string | boolean | number | ConfigGroup | undefined>

export function timestamp(date: Date) {
  const offset = -date.getTimezoneOffset()
  const wall = new Date(date.getTime() + offset * 60000).toISOString().slice(0, -1)
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    wall +
    (offset < 0 ? '-' : '+') +
    pad(Math.floor(Math.abs(offset) / 60)) +
    ':' +
    pad(Math.abs(offset) % 60)
  )
}

export function logId(value: unknown) {
  if (typeof value === 'string' && value)
    return createHash('sha256').update(value).digest('hex').slice(0, 16)
}
export function turnId(value: unknown) {
  if (typeof value === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value))
    return value
}
export function machine(machineId: string, endpoint = machineId) {
  return { remote: machineId !== 'local', machine_id: logId(endpoint) }
}
export function operation(fields: Fields = {}): () => Fields {
  const start = performance.now()
  const request_id = logId(randomUUID())
  return () => ({ ...fields, request_id, duration_ms: Math.round(performance.now() - start) })
}
const codes = new Set(
  'invalid_response request_too_large busy timeout forbidden conflict not_authenticated invalid_params not_found network_error disconnected host_unavailable start_failed identity_mismatch server_mismatch cancelled exec_failed path_unavailable project_dir_missing project_not_directory project_access_denied transcript_dir_invalid transcript_create_failed usage_limit_exceeded usage_unsupported rate_limited context_limit_exceeded model_unavailable provider_error provider_unavailable provider_auth_required provider_mismatch resume_unavailable approval_required transcript_error project_store_error unsupported_version method_not_found unsupported_method EACCES EEXIST ENOENT EPERM'.split(
    ' '
  )
)
export function errorCode(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && codes.has(code) ? code : 'unknown'
}

function expired(day: string, today: string) {
  return Date.parse(today) - Date.parse(day) >= rotation.days * 86400000
}

async function regularFile(path: string) {
  const meta = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (meta && !meta.isFile()) throw Error('Invalid log file')
  return meta
}

async function prepare(dir: string, today: string, incoming: number, limit: number) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!(await lstat(dir)).isDirectory()) throw Error('Invalid log directory')
  // Expire only verifiable segments written by older Desktop versions.
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const match = /^desktop\.(\d{4}-\d\d-\d\d)\.(\d{19})\.jsonl$/.exec(entry.name)
    if (!match || !entry.isFile()) continue
    const day = timestamp(new Date(Number(BigInt(match[2]) / 1000000n))).slice(0, 10)
    if (day === match[1] && expired(day, today)) await unlink(join(dir, entry.name)).catch(() => {})
  }

  const path = join(dir, 'desktop.log')
  const current = await regularFile(path)
  const day = current ? timestamp(current.mtime).slice(0, 10) : today
  const size = current?.size ?? 0
  const rotate = size > 0 && (day !== today || size + incoming > limit)
  for (let i = archives; i >= 1; i--) {
    const archive = path + '.' + i
    const meta = await regularFile(archive)
    if (!meta) continue
    if (expired(timestamp(meta.mtime).slice(0, 10), today) || (rotate && i === archives))
      await unlink(archive)
    else if (rotate) await rename(archive, path + '.' + (i + 1))
  }
  if (rotate) {
    if (expired(day, today)) await unlink(path)
    else await rename(path, path + '.1')
  }
  return { file: await open(path, rotate || !current ? 'ax' : 'a', 0o600), size: rotate ? 0 : size }
}

export class DesktopLog {
  private file?: FileHandle
  private day = ''
  private size = 0
  private pending = 0
  private queue = Promise.resolve()
  private readonly dir: string
  private readonly level: number
  constructor(
    dataDir: string,
    private limit: number = segment,
    level: LogLevel = 'info'
  ) {
    this.dir = join(dataDir, 'logs')
    this.level = levels.indexOf(level)
  }

  write(message: string, fields: Fields = {}, level: Level = 'INFO') {
    if (this.pending >= 4096 || levels.indexOf(level.toLowerCase() as LogLevel) > this.level) return
    const now = new Date()
    const time = timestamp(now)
    const line =
      JSON.stringify({
        timestamp: time,
        level,
        source: 'desktop',
        target: 'aidesk_desktop::' + message.split('.')[0],
        fields: { message, pid: process.pid, ...fields }
      }) + '\n'
    const bytes = Buffer.byteLength(line)
    this.pending++
    this.queue = this.queue
      .then(async () => {
        const day = time.slice(0, 10)
        if (!this.file || day !== this.day || this.size + bytes > this.limit) {
          await this.file?.close()
          this.file = undefined
          const current = await prepare(this.dir, day, bytes, this.limit)
          this.file = current.file
          this.day = day
          this.size = current.size
        }
        await this.file.appendFile(line)
        this.size += bytes
      })
      .catch(() => {
        if (this.file) void this.file.close().catch(() => {})
        this.file = undefined
        if (!this.warned) console.warn('Desktop file logging unavailable')
        this.warned = true
      })
      .finally(() => {
        this.pending--
      })
  }
  private warned = false
  async close() {
    await this.queue
    await this.file?.close().catch(() => {})
  }
}

let logger: DesktopLog | undefined
export function startLogging(dataDir: string, level: LogLevel) {
  logger = new DesktopLog(dataDir, segment, level)
  log('desktop.started')
}
export function log(message: string, fields?: Fields, level?: Level) {
  logger?.write(message, fields, level)
}
export async function stopLogging() {
  log('desktop.stopped')
  const current = logger
  logger = undefined
  await current?.close()
}

export function sdkDiagnostic(d: import('@aidesk/runtime-sdk').Diagnostic) {
  log(
    d.event,
    {
      connection_id: logId(d.connectionId),
      request_id: logId(d.requestId),
      machine_id: logId(d.endpointId),
      duration_ms: d.durationMs,
      exit_code: d.exitCode,
      method: d.method,
      error_code: d.errorCode ? errorCode({ code: d.errorCode }) : undefined,
      remote: d.event.startsWith('remote.') || d.event.startsWith('exec.') ? true : undefined
    },
    d.event.endsWith('failed') ? 'WARN' : d.event === 'ai.rpc' ? 'DEBUG' : 'INFO'
  )
}
