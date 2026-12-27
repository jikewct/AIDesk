export {
  PREVIEW_LIMIT,
  decodeProjectFile,
  validateRelativePath,
  validateProjectEntryName,
  type ProjectEntry,
  type ProjectListing,
  type ProjectFile
} from '@aidesk/runtime-sdk'
export type ProjectFileRequest = { machineId: string; root: string; relativePath: string }
export type CreateProjectEntryRequest = ProjectFileRequest & {
  name: string
  kind: 'file' | 'directory'
}
export type ProjectListRequest = ProjectFileRequest & { showHidden?: boolean }
