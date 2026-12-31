export class RuntimeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status?: number
  ) {
    super(message)
    this.name = 'RuntimeError'
  }
}
export function check(condition: unknown): asserts condition {
  if (!condition) throw new RuntimeError('invalid_response', 'Invalid Runtime IPC response')
}
export function object(value: unknown): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}
function string(value: unknown) {
  check(typeof value === 'string')
  return value
}
function boolean(value: unknown) {
  check(typeof value === 'boolean')
  return value
}
function number(value: unknown) {
  check(typeof value === 'number' && Number.isSafeInteger(value))
  return value
}
function nullable<T>(value: unknown, decode: (v: unknown) => T) {
  return value === null ? null : decode(value)
}
type ConfigField = { value: string | number | boolean | string[]; from: 'cli' | 'env' | 'local' | 'builtin' }
export function config(value: unknown) {
  const groups = object(value)
  check(typeof object(object(groups.host).data_dir).value === 'string')
  for (const group of Object.values(groups)) {
    for (const entry of Object.values(object(group))) {
      const { value, from } = object(entry)
      check(['cli', 'env', 'local', 'builtin'].includes(string(from)))
      check(typeof value === 'boolean' || typeof value === 'string' || Number.isSafeInteger(value) ||
        (Array.isArray(value) && value.every(item => typeof item === 'string')))
    }
  }
  return groups as Record<string, Record<string, ConfigField>>
}
export function empty(value: unknown) {
  check(value === null)
}
export function failure(value: unknown) {
  const data = object(value)
  return {
    code: string(data.code),
    message: string(data.message),
    status: data.status === undefined ? undefined : number(data.status)
  }
}
export function user(value: unknown) {
  const d = object(value)
  return {
    id: string(d.id),
    username: string(d.username),
    role: string(d.role),
    status: string(d.status),
    createdAt: string(d.created_at)
  }
}
export function login(value: unknown) {
  const d = object(value)
  return {
    user: user(d.user),
    deviceBound: boolean(d.device_bound),
    bindingError: nullable(d.binding_error, failure)
  }
}
export function restored(value: unknown) {
  const d = object(value)
  return { authenticated: boolean(d.authenticated), user: nullable(d.user, user) }
}
function code(value: unknown) {
  check(typeof value === 'string' && /^\d{10}$/.test(value))
  return value
}
export function deviceCode(value: unknown) {
  return code(object(value).device_code)
}
function endpoint(value: unknown) {
  check(typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value))
  return value
}
export function device(value: unknown) {
  const d = object(value)
  const extensions = d.extends == null ? null : object(d.extends)
  return {
    id: string(d.id),
    deviceCode: code(d.device_code),
    endpointId: endpoint(d.endpoint_id),
    name: string(d.name),
    platform: string(d.platform),
    runtimeVersion: string(d.runtime_version),
    createdAt: string(d.created_at),
    boundAt: nullable(d.bound_at, string),
    lastSeenAt: nullable(d.last_seen_at, string),
    extends: extensions == null ? null : {
      deviceOnline: boolean(extensions.device_online),
      accountLoggedIn: nullable(extensions.account_logged_in ?? null, boolean)
    },
    isCurrent: boolean(d.is_current)
  }
}
export function devices(value: unknown) {
  check(Array.isArray(value))
  return value.map(device)
}
export function directory(value: unknown) {
  const d = object(value)
  return { user: user(d.user), devices: devices(d.devices) }
}
export function heartbeat(value: unknown) {
  const d = object(value)
  return {
    state: string(d.state),
    deviceCode: nullable(d.device_code, code),
    lastSuccessAt: nullable(d.last_success_at, number),
    error: nullable(d.error, string)
  }
}
export function identity(value: unknown) {
  const d = object(value)
  return { endpointId: endpoint(d.endpoint_id), keyPath: string(d.key_path) }
}
export function info(value: unknown) {
  const d = object(value)
  check(Array.isArray(d.methods))
  const permissions = d.mac_permissions === undefined ? undefined : object(d.mac_permissions)
  return {
    apiVersion: number(d.api_version),
    runtimeVersion: string(d.runtime_version),
    endpointId: endpoint(d.endpoint_id),
    serverOrigin: string(d.server_origin),
    methods: d.methods.map(string),
    macPermissions: permissions
      ? { screen: boolean(permissions.screen), input: boolean(permissions.input) }
      : undefined,
    heartbeat: heartbeat(d.heartbeat)
  }
}
export function status(value: unknown) {
  const d = object(value)
  return {
    version: string(d.version),
    endpointId: endpoint(d.endpoint_id),
    deviceCode: nullable(d.device_code, code),
    user: nullable(d.user, user),
    heartbeat: heartbeat(d.heartbeat),
    nodeRunning: boolean(d.node_running)
  }
}

export function project(value: unknown) {
  const d = object(value)
  return {
    id: string(d.id),
    name: string(d.name),
    path: string(d.path),
    lastOpenedAt: number(d.last_opened_at)
  }
}
export function session(value: unknown) {
  const d = object(value)
  return {
    id: string(d.id),
    projectId: string(d.project_id),
    title: string(d.title),
    updatedAt: number(d.updated_at)
  }
}
export function arrayOf<T>(decode: (value: unknown) => T) {
  return (value: unknown) => {
    check(Array.isArray(value))
    return value.map(decode)
  }
}

const transferStates = [
  'queued',
  'preparing',
  'connecting',
  'transferring',
  'completed',
  'cancelling',
  'cancelled',
  'failed'
] as const
export function transferStatus(value: unknown, taskId: string) {
  const v = object(value)
  const state = string(v.state) as (typeof transferStates)[number]
  const connection = string(v.connection) as 'direct' | 'relay' | 'unknown'
  check(v.taskId === taskId && transferStates.includes(state))
  check(['direct', 'relay', 'unknown'].includes(connection))
  const transferredBytes = number(v.transferredBytes)
  const completedFiles = number(v.completedFiles)
  check(transferredBytes >= 0 && completedFiles >= 0)
  return {
    taskId,
    state,
    connection,
    startedAt: number(v.startedAt),
    finishedAt: nullable(v.finishedAt, number),
    totalFiles: nullable(v.totalFiles, number),
    totalBytes: nullable(v.totalBytes, number),
    transferredBytes,
    completedFiles,
    currentFile: nullable(v.currentFile, string),
    error: nullable(v.error, string)
  }
}
