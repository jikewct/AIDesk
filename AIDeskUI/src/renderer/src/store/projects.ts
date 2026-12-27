import type { Project } from '@aidesk/runtime-sdk'
import type { ProjectOwner } from '../../../shared/api'
import type { Task } from './workspace'

// Order reads and writes on one device without blocking other devices or account operations.
const pending = new Map<string, Promise<unknown>>()
export function ordered<T>(owner: ProjectOwner, action: () => Promise<T>) {
  const key = JSON.stringify([owner.scope, owner.endpointId])
  const previous = pending.get(key) ?? Promise.resolve()
  const next = previous.then(action, action)
  pending.set(key, next)
  const done = () => {
    if (pending.get(key) === next) pending.delete(key)
  }
  void next.then(done, done)
  return next
}
export function asTask(owner: ProjectOwner, project: Project, previous?: Task): Task {
  return {
    id: previous?.id ?? owner.endpointId + ':' + project.id,
    machineId: owner.machineId,
    endpointId: owner.endpointId,
    projectId: project.id,
    sessions:previous?.sessions,
    cwd: project.path,
    name: project.name
  }
}

export async function loadProjects(owner: ProjectOwner, cached: Task[]) {
  const api = window.desk.projects
  const projects = await api.list(owner)
  const known = new Map(projects.map((p) => [p.id, p]))
  const ids = new Map(cached.filter((t) => t.projectId).map((t) => [t.projectId, t]))
  const legacy: Task[] = []
  let warning = ''
  for (const task of cached) {
    if (task.projectId) continue
    if (!task.cwd) {
      legacy.push(task)
      continue
    }
    try {
      let project = projects.find((p) => p.path === task.cwd) ?? (await api.open(owner, task.cwd))
      // An existing Runtime name wins over stale or duplicate local records.
      if (!known.has(project.id) && task.name && task.name !== project.name)
        project = await api.rename(owner, project.id, task.name)
      known.set(project.id, project)
      if (!ids.has(project.id)) ids.set(project.id, task)
    } catch (error) {
      legacy.push(task)
      warning = task.name + ' 未迁移，' + projectError(error)
    }
  }
  const tasks = [...known.values()].map((project) => asTask(owner, project, ids.get(project.id)))
  return { tasks: [...tasks, ...legacy], warning }
}
export function projectError(error: unknown) {
  return String(error instanceof Error ? error.message : error).replace(
    /^Error invoking remote method '[^']+': (?:Error: )?/,
    ''
  )
}
