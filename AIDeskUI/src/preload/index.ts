import { installWindowDrag } from './window-drag'
import { contextBridge, ipcRenderer } from 'electron'
import type { Desktop, Output, ViewerUpdate } from '../shared/api'
const desktop: Desktop = {
  viewer: {
    open: owner => ipcRenderer.invoke('viewer:open', owner),
    subscribe(callback) {
      const receive = (_: unknown, update: ViewerUpdate) => callback(update)
      ipcRenderer.on('viewer:status', receive)
      ipcRenderer.send('viewer:sync')
      return () => ipcRenderer.removeListener('viewer:status', receive)
    }
  },
 ai:{
  providers:c=>ipcRenderer.invoke('ai:providers',c),
  list:c=>ipcRenderer.invoke('ai:list',c),
  create:(c,title)=>ipcRenderer.invoke('ai:create',c,title),
  rename:(c,title)=>ipcRenderer.invoke('ai:rename',c,title),
  remove:c=>ipcRenderer.invoke('ai:remove',c),
  send:(c,options)=>ipcRenderer.invoke('ai:send',c,options),
  events:(c,after,wait)=>ipcRenderer.invoke('ai:events',c,after,wait),
  status:c=>ipcRenderer.invoke('ai:status',c),
  cancel:(c,id)=>ipcRenderer.invoke('ai:cancel',c,id)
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
