import { bindFiles } from './files'
import { log, logId, errorCode, machine, operation } from '../logging'
import type { RuntimeDevice } from '@aidesk/runtime-sdk'
import type {
  ProjectFileRequest,
  ProjectListRequest,
  CreateProjectEntryRequest
} from '../../shared/project-files'
import { dialog, ipcMain, type BrowserWindow } from 'electron'
import { localShells } from '../local-terminal'
import {
  LocalDeviceBackend,
  remoteBackend,
  type TerminalSession,
  type DeviceBackend
} from '../device-backend'
import {
  LOCAL_MACHINE,
  type ChooseDirectoryRequest,
  type ListDirectoryRequest,
  type CreateDirectoryRequest,
  type InspectDirectoryRequest,
  type OpenTerminalRequest,
  type Output,
  type Size
} from '../../shared/api'

function validSize(size: Size) {
  return size && [size.cols, size.rows].every((n) => Number.isInteger(n) && n > 0 && n <= 2000)
}

export function bindTerminal(
  win: BrowserWindow,
  remoteFor: (id: string) => RuntimeDevice | undefined
) {
  const web = win.webContents
  const sessions = new Map<string, TerminalSession>()
  const opening = new Map<string, symbol>()
  const timings = new Map<string, ReturnType<typeof operation>>()
  async function files<T>(machineId: string, event: string, run: () => Promise<T>) {
    const details = operation(machine(machineId))
    try {
      const result = await run()
      log(event, details(), event === 'directory.list_loaded' ? 'DEBUG' : 'INFO')
      return result
    } catch (error) {
      log(
        'file.operation_failed',
        { ...details(), action: event, error_code: errorCode(error) },
        'WARN'
      )
      throw error
    }
  }
  const local = new LocalDeviceBackend()
  const remotes = new Map<string, string>()
  const restrictFiles = bindFiles(win, remoteFor)
  function restrict(ids: Set<string>, changed: boolean) {
    restrictFiles(ids, changed)
    for (const [id, machine] of remotes)
      if (changed || !ids.has(machine)) {
        close(id)
        output({ id, exit: 1 })
      }
  }
  const backend = (machineId: string): DeviceBackend => {
    if (machineId === LOCAL_MACHINE.id) return local
    const device = remoteFor(machineId)
    if (!device) throw Error('当前账号无法连接此设备，请刷新设备列表。')
    return remoteBackend(device)
  }
  const output = (event: Output) => {
    if (!web.isDestroyed()) web.send('output', event)
  }
  function close(id: string) {
    const details = timings.get(id)
    if (details) log('terminal.closed', details())
    timings.delete(id)
    remotes.delete(id)
    opening.delete(id)
    const pty = sessions.get(id)
    sessions.delete(id)
    pty?.kill()
  }
  function clear() {
    remotes.clear()
    for (const id of timings.keys()) close(id)
  }
  ipcMain.handle('shells', (event) => {
    if (event.senderFrame === web.mainFrame) return localShells()
  })
  ipcMain.handle('choose-directory', async (event, request: ChooseDirectoryRequest) => {
    if (event.senderFrame !== web.mainFrame || !request || typeof request.machineId !== 'string')
      throw Error('目录选择参数无效')
    if (request.machineId !== LOCAL_MACHINE.id) throw Error('暂不支持远程目录选择。')
    if (request.initialPath !== undefined) await local.inspectDirectory(request.initialPath)
    const result = await dialog.showOpenDialog(win, {
      title: '选择项目目录',
      buttonLabel: '选择目录',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: request.initialPath
    })
    if (result.canceled || !result.filePaths[0]) return null
    return local.inspectDirectory(result.filePaths[0])
  })
  function projectRequest(event: Electron.IpcMainInvokeEvent, request: ProjectFileRequest) {
    if (
      event.senderFrame !== web.mainFrame ||
      !request ||
      typeof request.machineId !== 'string' ||
      typeof request.root !== 'string' ||
      typeof request.relativePath !== 'string'
    )
      throw Error('项目文件参数无效。')
  }
  ipcMain.handle('project:create', (event, request: CreateProjectEntryRequest) => {
    projectRequest(event, request)
    if (typeof request.name !== 'string' || !['file', 'directory'].includes(request.kind))
      throw Error('新建文件参数无效。')
    return files(
      request.machineId,
      request.kind === 'file' ? 'file.created' : 'directory.created',
      () =>
        backend(request.machineId).createProjectEntry(
          request.root,
          request.relativePath,
          request.name,
          request.kind
        )
    )
  })
  ipcMain.handle('project:list', (event, request: ProjectListRequest) => {
    projectRequest(event, request)
    if (request.showHidden !== undefined && typeof request.showHidden !== 'boolean')
      throw Error('项目文件参数无效。')
    return files(request.machineId, 'directory.list_loaded', () =>
      backend(request.machineId).listProjectFiles(
        request.root,
        request.relativePath,
        request.showHidden
      )
    )
  })
  ipcMain.handle('project:read', (event, request: ProjectFileRequest) => {
    projectRequest(event, request)
    return files(request.machineId, 'file.opened', () =>
      backend(request.machineId).readProjectFile(request.root, request.relativePath)
    )
  })
  ipcMain.handle('list-directory', (event, request: ListDirectoryRequest) => {
    if (
      event.senderFrame !== web.mainFrame ||
      !request ||
      typeof request.machineId !== 'string' ||
      (request.path !== undefined && typeof request.path !== 'string')
    )
      throw Error('目录列表参数无效')
    return files(request.machineId, 'directory.list_loaded', () =>
      backend(request.machineId).listDirectory(request.path, request.showHidden)
    )
  })
  ipcMain.handle('create-directory', (event, request: CreateDirectoryRequest) => {
    if (
      event.senderFrame !== web.mainFrame ||
      !request ||
      typeof request.machineId !== 'string' ||
      typeof request.parentPath !== 'string' ||
      typeof request.name !== 'string'
    )
      throw Error('新建目录参数无效')
    return files(request.machineId, 'directory.created', () =>
      backend(request.machineId).createDirectory(request.parentPath, request.name)
    )
  })
  ipcMain.handle('inspect-directory', (event, request: InspectDirectoryRequest) => {
    if (event.senderFrame !== web.mainFrame || !request || typeof request.machineId !== 'string')
      throw Error('目录检查参数无效')
    return backend(request.machineId).inspectDirectory(request.path)
  })
  ipcMain.handle('open', async (event, request: OpenTerminalRequest) => {
    if (
      event.senderFrame !== web.mainFrame ||
      !request ||
      typeof request.sessionId !== 'string' ||
      !request.sessionId ||
      typeof request.machineId !== 'string' ||
      (request.cwd !== undefined && typeof request.cwd !== 'string') ||
      (request.shell !== undefined && typeof request.shell !== 'string') ||
      sessions.has(request.sessionId) ||
      opening.has(request.sessionId) ||
      !validSize(request.size)
    )
      throw Error('终端参数无效')
    const id = request.sessionId
    const details = operation({ ...machine(request.machineId), terminal_id: logId(id) })
    timings.set(id, details)
    log('terminal.opening', details())
    const token = Symbol(id)
    opening.set(id, token)
    if (request.machineId !== LOCAL_MACHINE.id) remotes.set(id, request.machineId)
    try {
      const pty = await backend(request.machineId).openTerminal(request)
      // Directory validation can finish after a tab closes or a renderer reloads.
      if (opening.get(id) !== token || web.isDestroyed()) {
        pty.kill()
        return
      }
      sessions.set(id, pty)
      let started = !pty.ready
      pty.onData((data) => {
        if (sessions.get(id) === pty) output({ id, data })
      })
      pty.onExit(({ exitCode }) => {
        if (sessions.get(id) !== pty) return
        timings.delete(id)
        if (started) log('terminal.exited', { ...details(), exit_code: exitCode })
        remotes.delete(id)
        sessions.delete(id)
        if (started) output({ id, exit: exitCode })
      })
      await pty.ready
      started = true
      if (sessions.get(id) === pty) log('terminal.opened', details())
    } catch (error) {
      if (opening.get(id) === token) {
        timings.delete(id)
        log('terminal.failed', { ...details(), error_code: errorCode(error) }, 'WARN')
        close(id)
        throw error
      }
    } finally {
      if (opening.get(id) === token) opening.delete(id)
    }
  })
  ipcMain.on('write', (event, id, text) => {
    if (event.senderFrame === web.mainFrame && typeof text === 'string')
      sessions.get(id)?.write(text)
  })
  ipcMain.on('resize', (event, id, size) => {
    if (event.senderFrame === web.mainFrame && validSize(size))
      sessions.get(id)?.resize(size.cols, size.rows)
  })
  ipcMain.on('close', (event, id) => {
    if (event.senderFrame === web.mainFrame) close(id)
  })
  web.on('did-start-navigation', (_, url, inPlace, main) => {
    if (main && !inPlace) clear()
  })
  web.on('render-process-gone', clear)
  win.on('closed', () => {
    clear()
    for (const channel of [
      'open',
      'shells',
      'choose-directory',
      'inspect-directory',
      'project:create',
      'project:list',
      'project:read',
      'list-directory',
      'create-directory'
    ])
      ipcMain.removeHandler(channel)
    for (const channel of ['write', 'resize', 'close']) ipcMain.removeAllListeners(channel)
  })
  return restrict
}
