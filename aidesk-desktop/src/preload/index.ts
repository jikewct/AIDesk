import { installWindowDrag } from './window-drag'
import { contextBridge, ipcRenderer } from 'electron'
import type { Desktop, Output, UpdateStatus, ViewerUpdate } from '../shared/api'
function watch<T>(
  c: unknown,
  list: boolean,
  receive: (data: T) => void,
  error: (msg: string) => void,
  force = false
) {
  const key = crypto.randomUUID()
  let live = true
  const listener = (_: unknown, id: string, data: T, message?: string) => {
    if (key === id && live) {
      if (message) error(message)
      else receive(data)
    }
  }
  ipcRenderer.on('ai:push', listener)
  void ipcRenderer.invoke('ai:subscribe', c, key, list, force).catch((e) => {
    if (live) error(e.message)
  })
  return () => {
    live = false
    ipcRenderer.removeListener('ai:push', listener)
    void ipcRenderer.invoke('ai:unsubscribe', key).catch(() => {})
  }
}
const desktop: Desktop = {
  files: (command) => ipcRenderer.invoke('device-files', command),
  onTransfers(listener) {
    const receive = (_: unknown, jobs: import('../shared/browser').Transfer[]) => listener(jobs)
    ipcRenderer.on('file-jobs', receive)
    return () => {
      ipcRenderer.removeListener('file-jobs', receive)
    }
  },
  macPermissions: process.argv.includes('--aidesk-mac-permissions')
    ? (action) => ipcRenderer.invoke('mac:permissions', action)
    : undefined,
  softwareUpdate: process.argv.includes('--aidesk-updates')
    ? (action) => ipcRenderer.invoke('desktop:update', action)
    : undefined,
  onSoftwareUpdate(listener) {
    const receive = (_: unknown, status: UpdateStatus) => listener(status)
    ipcRenderer.on('desktop:update-status', receive)
    return () => ipcRenderer.removeListener('desktop:update-status', receive)
  },
  windowsService: process.argv.includes('--aidesk-windows-service')
    ? (action) => ipcRenderer.invoke('windows:service', action)
    : undefined,
  openWebLink: (url) => ipcRenderer.invoke('window:open-web-link', url),
  viewer: {
    logSettings: (level) => ipcRenderer.invoke('viewer:log-settings', level),
    openLogDirectory: () => ipcRenderer.invoke('viewer:open-log-directory'),
    invite: () => ipcRenderer.invoke('viewer:invite'),
    cancelInvite: () => ipcRenderer.invoke('viewer:cancel-invite'),
    assist: (code) => ipcRenderer.invoke('viewer:assist', code),
    open: (owner) => ipcRenderer.invoke('viewer:open', owner),
    subscribe(callback) {
      const receive = (_: unknown, update: ViewerUpdate) => callback(update)
      ipcRenderer.on('viewer:status', receive)
      ipcRenderer.send('viewer:sync')
      return () => ipcRenderer.removeListener('viewer:status', receive)
    }
  },
  ai: {
    accountRequest: (owner, action, params = {}) =>
      ipcRenderer.invoke('ai:account', owner, action, params),
    openAccountLogin: (owner, id) => ipcRenderer.invoke('ai:account-open-login', owner, id),
    usage: (owner, provider, account) => ipcRenderer.invoke('ai:usage', owner, provider, account),
    opened: (c) => ipcRenderer.invoke('ai:opened', c),
    providers: (c) => ipcRenderer.invoke('ai:providers', c),
    list: (c) => ipcRenderer.invoke('ai:list', c),
    create: (c, title, p, config, account) =>
      ipcRenderer.invoke('ai:create', c, title, p, config, account),
    rename: (c, title) => ipcRenderer.invoke('ai:rename', c, title),
    remove: (c) => ipcRenderer.invoke('ai:remove', c),
    send: (c, options) => ipcRenderer.invoke('ai:send', c, options),
    models: (c, p, refresh = false, account) =>
      ipcRenderer.invoke('ai:models', c, p, refresh, account),
    configure: (c, config) => ipcRenderer.invoke('ai:configure', c, config),
    outline: (c, q) => ipcRenderer.invoke('ai:outline', c, q),
    history: (c, q) => ipcRenderer.invoke('ai:history', c, q),
    item: (c, id, revision, offset) => ipcRenderer.invoke('ai:item', c, id, revision, offset),
    subscribe: (c, receive, error, force) => watch(c, false, receive, error, force),
    watch: (c, receive, error) => watch(c, true, receive, error),
    cancel: (c, id) => ipcRenderer.invoke('ai:cancel', c, id)
  },
  projects: {
    list: (owner) => ipcRenderer.invoke('projects:list', owner),
    open: (owner, path) => ipcRenderer.invoke('projects:open', owner, path),
    rename: (owner, id, name) => ipcRenderer.invoke('projects:rename', owner, id, name),
    remove: (owner, id) => ipcRenderer.invoke('projects:remove', owner, id)
  },
  createProjectEntry: (request) => ipcRenderer.invoke('project:create', request),
  listProjectFiles: (request) => ipcRenderer.invoke('project:list', request),
  readProjectFile: (request) => ipcRenderer.invoke('project:read', request),
  shells: () => ipcRenderer.invoke('shells'),
  auth: {
    restore: () => ipcRenderer.invoke('account:restore'),
    login: (credentials) => ipcRenderer.invoke('account:login', credentials),
    register: (credentials) => ipcRenderer.invoke('account:register', credentials),
    logout: () => ipcRenderer.invoke('account:logout')
  },
  devices: {
    connections: () => ipcRenderer.invoke('devices:connections'),
    list: () => ipcRenderer.invoke('devices:list'),
    bind: () => ipcRenderer.invoke('devices:bind'),
    rename: (code, name) => ipcRenderer.invoke('devices:rename', code, name),
    unbind: (code) => ipcRenderer.invoke('devices:unbind', code)
  },
  chooseDirectory: (request) => ipcRenderer.invoke('choose-directory', request),
  listDirectory: (request) => ipcRenderer.invoke('list-directory', request),
  createDirectory: (request) => ipcRenderer.invoke('create-directory', request),
  inspectDirectory: (request) => ipcRenderer.invoke('inspect-directory', request),
  open: (request) => ipcRenderer.invoke('open', request),
  write: (...args) => ipcRenderer.send('write', ...args),
  resize: (...args) => ipcRenderer.send('resize', ...args),
  close: (id) => ipcRenderer.send('close', id),
  subscribe: (callback) => {
    const receive = (_: unknown, event: Output) => callback(event)
    ipcRenderer.on('output', receive)
    return () => {
      ipcRenderer.removeListener('output', receive)
    }
  }
}
contextBridge.exposeInMainWorld('desk', desktop)

if (process.platform === 'darwin') installWindowDrag()
