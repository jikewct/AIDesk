const { _electron } = require('playwright-core')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { execFileSync } = require('node:child_process')

async function main() {
  const { AIDeskClient } = await import('@aidesk/runtime-sdk')
  const executable = process.env.AIDESK_RUNTIME_BIN
  assert.ok(executable && path.isAbsolute(executable), 'Run npm run smoke from the repository root')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidesk-projects-'))
  const dataDir = path.join(dir, 'runtime')
  const project = path.join(dir, '测试项目')
  fs.mkdirSync(project)
  const server = 'http://127.0.0.1:1'
  const client = new AIDeskClient({ executable, dataDir, server, autoStart: false })
  let app
  try {
    app = await _electron.launch({
      args: [path.resolve(__dirname, '../../aidesk-desktop'), '--disable-gpu', '--user-data-dir=' + path.join(dir, 'profile')],
      env: {
        ...process.env,
        AIDESK_ELECTRON_PROFILE: path.join(dir, 'profile'),
        AIDESK_DATA_DIR: dataDir,
        AIDESK_SERVER_URL: server
      }
    })
    const page = await app.firstWindow()
    page.setDefaultTimeout(8000)
    // The UI starts this isolated Host. Wait for its first device snapshot before creating a project.
    await page.getByTitle('刷新设备').waitFor()
    await page.locator('.device-heading .spin').waitFor({ state: 'hidden', timeout: 20000 })
    await client.connect()
    await app.evaluate(({ dialog }, project) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [project] })
    }, project)
    const row = (name) => page.locator('.task-select').filter({ hasText: name })
    const click = (title) => page.getByTitle(title, { exact: true }).click()
    const button = (name) => page.getByRole('button', { name, exact: true }).click()
    const open = async (name) => {
      await click('在 本地机器 新建项目')
      await button('选择目录')
      await page.getByRole('button', { name: '选择目录', exact: true }).waitFor()
      await page.getByLabel('项目名称').fill(name)
      await button('创建项目')
      await page.locator('.task-dialog[open]').waitFor({ state: 'hidden' })
    }
    await open('我的项目')
    await row('我的项目').waitFor()
    const api = client.projects()
    const [first] = await api.list()
    assert.equal(first.name, '我的项目')
    assert.equal(first.path, fs.realpathSync(project))
    const { endpointId } = await client.runtime.info()
    const context = { machineId: 'local', endpointId, projectId: first.id }
    const session = await page.evaluate((c) => window.desk.ai.create(c, '初始会话'), context)
    const chat = { ...context, sessionId: session.id }
    await page.evaluate((c) => window.desk.ai.rename(c, '会话重命名'), chat)
    assert.equal((await api.sessions.get(first.id, session.id)).title, '会话重命名')
    await assert.rejects(
      page.evaluate((c) => window.desk.ai.list(c), { ...context, endpointId: 'invalid' }),
      /设备不可用/
    )
    await page.evaluate((c) => window.desk.ai.remove(c), chat)
    await open('测试项目')
    assert.equal(await row('我的项目').count(), 1)
    assert.equal((await api.list()).length, 1)
    await api.rename(first.id, '外部重命名')
    await click('刷新设备')
    await row('外部重命名').waitFor()
    await page.evaluate(() => localStorage.removeItem('aidesk-workspace-v1'))
    await page.reload()
    await row('外部重命名').waitFor()
    await row('外部重命名').hover()
    await click('删除 外部重命名')
    await button('移除项目')
    await row('外部重命名').waitFor({ state: 'hidden' })
    assert.deepEqual(await api.list(), [])
    await open('测试项目')
    await row('外部重命名').waitFor()
    assert.equal((await api.list())[0].id, first.id)
    assert.deepEqual(await api.sessions.list(first.id), [])
    console.log(
      'Real Host project UI passed: open, reuse, refresh, restore without cache, remove and reopen, AI session routing'
    )
  } finally {
    await app?.close()
    execFileSync(executable, ['--data-dir', dataDir, 'host-stop'], { stdio: 'ignore' })
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
