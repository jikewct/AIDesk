import { projectPathErrors } from '../../shared/ai'
import { log, logId, errorCode, machine, operation } from '../logging'
import { RuntimeError, type AIDeskClient } from '@aidesk/runtime-sdk'
import { message, type Register, type ProjectRoute } from './handlers'
import type { ProjectOwner } from '../../shared/api'
export function bindProjects(
  register: Register,
  client: Pick<AIDeskClient, 'projects'>,
  projectRoute: ProjectRoute
) {
  const projectErrors: Record<string, string> = {
    method_not_found: 'Runtime 版本过旧，请升级并重启 Host。',
    forbidden: '请确认两台设备已绑定到同一账号，且目标设备已登录。',
    network_error: '无法连接项目服务，请检查目标设备及 Runtime 版本。',
    ...projectPathErrors,
    project_store_error: '项目数据库不可用，请检查 Runtime 数据目录。',
    not_found: '项目不存在或已移除，请刷新列表。',
    busy: '项目正在运行，请停止会话后再试。',
    conflict: '设备身份已变化，请重新选择设备。',
    timeout: '项目请求超时，请刷新列表确认结果。'
  }
  for (const action of ['list', 'open', 'rename', 'remove']) {
    const channel = 'projects:' + action
    register(channel, async (owner: ProjectOwner, value: string, name: string) => {
      if (!owner?.endpointId) throw Error('无效的项目请求。')
      const details = operation({ ...machine(owner.machineId, owner.endpointId), action })
      if (
        (action !== 'list' && (typeof value !== 'string' || !value.trim())) ||
        (action === 'rename' && (typeof name !== 'string' || !name.trim()))
      )
        throw Error('项目参数无效。')
      try {
        const { route, valid } = projectRoute(owner)
        const projects = client.projects(route)
        const result = await (action === 'list'
          ? projects.list()
          : action === 'open'
            ? projects.open(value)
            : action === 'rename'
              ? projects.rename(value, name)
              : projects.remove(value))
        if (!valid()) throw Error('设备已变化，请刷新项目。')
        const project_id = logId(
          action === 'open' ? (result as { id: string }).id : action === 'list' ? undefined : value
        )
        const event = {
          open: 'project.opened',
          rename: 'project.renamed',
          remove: 'project.removed',
          list: 'project.list_loaded'
        }[action]!
        log(event, { ...details(), project_id }, action === 'list' ? 'DEBUG' : 'INFO')
        return result
      } catch (error) {
        log('project.operation_failed', { ...details(), error_code: errorCode(error) }, 'WARN')
        if (error instanceof RuntimeError) throw Error(projectErrors[error.code] ?? message(error))
        throw error
      }
    })
  }
}
