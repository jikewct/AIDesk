import { listProjectFiles, readProjectFile, createProjectEntry } from './project-files'
import type { ProjectListing, ProjectFile, ProjectEntry } from '../shared/project-files'
import type { TerminalSession, RuntimeDevice } from '@aidesk/runtime-sdk'
import type { Directory, DirectoryListing, OpenTerminalRequest } from '../shared/api'
import {
  inspectLocalDirectory,
  listLocalDirectory,
  createLocalDirectory,
  openLocalTerminal
} from './local-terminal'
export type { TerminalSession }
export interface DeviceBackend {
  createProjectEntry(
    root: string,
    path: string,
    name: string,
    kind: 'file' | 'directory'
  ): Promise<ProjectEntry>
  listProjectFiles(root: string, path: string, showHidden?: boolean): Promise<ProjectListing>
  readProjectFile(root: string, path: string): Promise<ProjectFile>
  listDirectory(path?: string, showHidden?: boolean): Promise<DirectoryListing>
  createDirectory(parentPath: string, name: string): Promise<Directory>
  inspectDirectory(path: string): Promise<Directory>
  openTerminal(request: OpenTerminalRequest): Promise<TerminalSession>
}

export class LocalDeviceBackend implements DeviceBackend {
  createProjectEntry = createProjectEntry
  listProjectFiles = listProjectFiles
  readProjectFile = readProjectFile
  listDirectory = listLocalDirectory
  createDirectory = createLocalDirectory
  inspectDirectory = inspectLocalDirectory
  openTerminal({ size, shell, cwd }: OpenTerminalRequest) {
    return openLocalTerminal(size, shell, cwd)
  }
}

export function remoteBackend({ files, terminal }: RuntimeDevice): DeviceBackend {
  return {
    createProjectEntry: files.create,
    listProjectFiles: files.list,
    readProjectFile: files.read,
    listDirectory: files.listDirectory,
    createDirectory: files.createDirectory,
    inspectDirectory: files.inspectDirectory,
    openTerminal: ({ size, cwd }) => terminal.open({ ...size, cwd })
  }
}
