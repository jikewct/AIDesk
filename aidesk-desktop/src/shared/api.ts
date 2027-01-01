import type {
  ProjectListRequest,
  CreateProjectEntryRequest,
  ProjectEntry,
  ProjectFileRequest,
  ProjectListing,
  ProjectFile
} from './project-files'
import type { Credentials, User, Project, DeviceConnection } from '@aidesk/runtime-sdk'
export type { DeviceConnection }
export type Account = { user: User; scope: string }
export type AccountSnapshot = Snapshot & { account: Account | null; stale?: boolean }
export type Machine = {
  deviceCode?: string
  endpointId?: string
  platform?: string
  runtimeVersion?: string
  legacyAiHost?: boolean
  bound?: boolean
  lastSeenAt?: string | null
  offlineReason?: string
  pending?: boolean
  id: string
  name: string
  status: 'online' | 'offline' | 'unreachable' | 'unknown'
}
// Remote IDs are 64 hex characters. This reserved ID never reaches the CLI.
export const LOCAL_MACHINE: Machine = {
  id: 'local',
  name: '本地机器',
  status: 'online'
}
export function canOpenTerminal(machine?: Machine) {
  return (
    machine?.id === LOCAL_MACHINE.id ||
    !!(machine?.bound && machine.deviceCode && machine.status === 'online')
  )
}

export type Snapshot = { machines: Machine[]; warning?: string }
export type Size = { cols: number; rows: number }
export type Output = { id: string } & ({ data: string } | { exit: number })
import type { Directory, DirectoryListing } from '@aidesk/runtime-sdk'
export type { Directory, DirectoryListing }
export type ListDirectoryRequest = { machineId: string; path?: string; showHidden?: boolean }
export type CreateDirectoryRequest = { machineId: string; parentPath: string; name: string }
export type ChooseDirectoryRequest = { machineId: string; initialPath?: string }
export type InspectDirectoryRequest = { machineId: string; path: string }
export type OpenTerminalRequest = {
  sessionId: string
  machineId: string
  size: Size
  cwd?: string
  shell?: string
}
export type ProjectOwner = { machineId: string; endpointId: string; scope?: string }
export type ViewerUpdate = {
  id: string
  state: import('@aidesk/runtime-sdk').ViewerState
  error?: string
}
export type ViewerLogSettings = {
  level: import('@aidesk/runtime-sdk').ViewerLogLevel
  directory: string
}
export type MacControlAccess = { screen: boolean; input: boolean; owned: boolean }
export interface Desktop {
  macPermissions?(
    action: 'status' | 'request' | 'input' | 'screen'
  ): Promise<MacControlAccess | undefined>
  files(command: import('./browser').FileCommand): Promise<import('./browser').FileResult>
  onTransfers(listener: (jobs: import('./browser').Transfer[]) => void): () => void
  softwareUpdate?(action: 'click' | 'mounted' | 'dismiss'): Promise<void>
  onSoftwareUpdate(listener: (status: UpdateStatus) => void): () => void
  windowsService?(
    action: 'status' | 'install' | 'uninstall'
  ): Promise<{ installed: boolean; message: string }>
  openWebLink(url: string): Promise<void>
  viewer: {
    logSettings(level?: ViewerLogSettings['level']): Promise<ViewerLogSettings>
    openLogDirectory(): Promise<void>
    invite(): Promise<string>
    cancelInvite(): Promise<void>
    assist(code: string): Promise<string>
    open(owner: ProjectOwner): Promise<void>
    subscribe(callback: (update: ViewerUpdate) => void): () => void
  }
  ai: import('./ai').DesktopAI
  projects: {
    list(owner: ProjectOwner): Promise<Project[]>
    open(owner: ProjectOwner, path: string): Promise<Project>
    rename(owner: ProjectOwner, id: string, name: string): Promise<Project>
    remove(owner: ProjectOwner, id: string): Promise<void>
  }
  createProjectEntry(request: CreateProjectEntryRequest): Promise<ProjectEntry>
  listProjectFiles(request: ProjectListRequest): Promise<ProjectListing>
  readProjectFile(request: ProjectFileRequest): Promise<ProjectFile>
  shells(): Promise<{ system: string; choices: string[] }>
  auth: {
    restore(): Promise<AccountSnapshot>
    login(credentials: Credentials): Promise<string | null>
    register(credentials: Credentials): Promise<void>
    logout(): Promise<void>
  }
  devices: {
    connections(): Promise<DeviceConnection[]>
    list(): Promise<AccountSnapshot>
    bind(): Promise<void>
    rename(code: string, name: string): Promise<void>
    unbind(code: string): Promise<void>
  }
  chooseDirectory(request: ChooseDirectoryRequest): Promise<Directory | null>
  listDirectory(request: ListDirectoryRequest): Promise<DirectoryListing>
  createDirectory(request: CreateDirectoryRequest): Promise<Directory>
  inspectDirectory(request: InspectDirectoryRequest): Promise<Directory>
  open(request: OpenTerminalRequest): Promise<void>
  write(id: string, text: string): void
  resize(id: string, size: Size): void
  close(id: string): void
  subscribe(callback: (event: Output) => void): () => void
}
declare global {
  interface Window {
    desk: Desktop
  }
}

export type UpdateStatus = {
  version: string
  label: string
  busy: boolean
  detail: string
  notice?: { version: string; notes: string }
}
