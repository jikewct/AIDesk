import { deviceRoot } from '../src/shared/browser'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { useDesk, deviceFiles } from '../src/renderer/src/store/workspace'
import { LOCAL_MACHINE } from '../src/shared/api'

test('两个设备独立导航，重复打开只激活原标签，跨视图保留各自选择', () => {
  const state = useDesk.getState
  const { switchView, browse, activate, close, createChat } = state()
  useDesk.setState({
    tasks: [{ id: 'project', projectId: 'p', machineId: 'local', name: 'Project', cwd: '/a' }],
    machines: [LOCAL_MACHINE, { ...LOCAL_MACHINE, id: 'remote', name: 'Windows' }]
  })
  switchView('项目')
  createChat('project', 'session')
  const projectChat = state().activeByTask.project
  switchView('会话')
  createChat('project', 'session')
  const sessionChat = state().activeByTask.project
  assert.notEqual(projectChat, sessionChat)
  browse('local', '/a')
  const local = state().activeByTask[deviceFiles]!
  browse('remote', 'D:\\')
  const remote = state().activeByTask[deviceFiles]!
  browse('local', '/a/b')
  browse('local', '/a/b', 'a.txt')
  assert.equal(state().activeByTask[deviceFiles], local)
  assert.equal(state().tabs.filter((t) => t.view === '文件').length, 2)
  assert.deepEqual(state().tabs.find((t) => t.id === local)?.history, {
    paths: ['/a', '/a/b'],
    index: 1
  })
  activate(deviceFiles, remote)
  assert.equal(state().target.machineId, 'remote')
  switchView('项目')
  assert.equal(state().activeByTask.project, projectChat)
  activate(deviceFiles, local)
  assert.equal(state().target.taskId, 'project')
  switchView('会话')
  assert.equal(state().activeByTask.project, sessionChat)
  switchView('文件')
  assert.equal(state().activeByTask[deviceFiles], remote)
  close(remote)
  assert.equal(state().target.machineId, 'local')
  assert.equal(state().activeByTask[deviceFiles], local)
  assert.equal(state().tabs.find((t) => t.id === local)?.filePath, 'a.txt')
  close(local)
  assert.equal(state().target.taskId, undefined)
})

test('设备顶层按目标系统显示用户目录内容或 Windows 盘符', () => {
  for (const homePath of ['/Users/test', '/home/test']) {
    const entries = [{ name: 'Downloads', path: homePath + '/Downloads' }]
    const roots = [
      { name: '/', path: '/' },
      { name: 'Recovery', path: '/Volumes/Recovery' }
    ]
    assert.deepEqual(deviceRoot({ homePath, entries, roots }), { path: homePath, entries })
  }
  const drives = [
    { name: 'D:', path: 'D:\\' },
    { name: 'C:', path: 'C:\\' }
  ]
  const homePath = 'C:\\Users\\test'
  const roots = [...drives, { name: '主目录', path: homePath }]
  assert.deepEqual(deviceRoot({ homePath, entries: [], roots }), { path: 'C:\\', entries: drives })
  assert.equal(deviceRoot({ homePath, entries: [], roots: [drives[0]] }).path, 'D:\\')
})
