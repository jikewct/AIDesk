const { launchElectron } = require('./electron.cjs')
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
  const { startDeviceServer } = await import('../aidesk-runtime/device-server.mjs')
  const { url: server, close } = await startDeviceServer()
  const client = new AIDeskClient({ executable, dataDir, server, autoStart: false })
  const launch = (profile) =>
    launchElectron({
      args: [
        path.resolve(__dirname, '../../aidesk-desktop'),
        '--user-data-dir=' + path.join(dir, profile)
      ],
      env: {
        ...process.env,
        AIDESK_ELECTRON_PROFILE: path.join(dir, profile),
        AIDESK_DATA_DIR: dataDir,
        AIDESK_SERVER_URL: server
      }
    })
  let app
  try {
    app = await launch('profile')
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
    if (process.argv.includes('--live-ai')) {
      await require('./live-ai.cjs')({
        page,
        client,
        projectId: first.id,
        dataDir,
        executable,
        launch
      })
      return
    }
    await page.getByTitle('设置', { exact: true }).click()
    await page.getByRole('button', { name: 'AI 提供商', exact: true }).click()
    const accountPane = page.locator('.provider-accounts')
    await accountPane.getByText('系统默认', { exact: true }).waitFor()
    await page.waitForFunction(() => !document.querySelector('.provider-accounts button')?.disabled)
    assert.equal(await accountPane.getByRole('alert').count(), 0)
    if (process.env.AIDESK_TEST_MANAGED_CODEX === '1') await require('./provider-accounts.cjs')({ page, client })
    await page.getByTitle('关闭设置').click()
    const { endpointId } = await client.runtime.info()
    const context = { machineId: 'local', endpointId, projectId: first.id }
    await page.evaluate(async (root) => {
      const entry = {
        machineId: 'local',
        root,
        relativePath: '',
        kind: 'file',
        name: 'private-smoke-file.txt'
      }
      await window.desk.createProjectEntry(entry)
      await window.desk.readProjectFile({ ...entry, relativePath: entry.name })
      await window.desk.open({
        machineId: 'local',
        sessionId: 'smoke-terminal',
        cwd: root,
        size: { cols: 80, rows: 24 }
      })
      window.desk.close('smoke-terminal')
    }, project)
    const session = await page.evaluate((c) => window.desk.ai.create(c, '初始会话'), context)
    const chat = { ...context, sessionId: session.id }
    await page.evaluate((c) => window.desk.ai.rename(c, '会话重命名'), chat)
    assert.equal((await api.sessions.get(first.id, session.id)).title, '会话重命名')
    await assert.rejects(
      page.evaluate((c) => window.desk.ai.list(c), { ...context, endpointId: 'invalid' }),
      /设备不可用/
    )
    // 未打开的历史会话不进入侧栏，重载也不恢复标签。
    const agents = page.locator('.project-session')
    const toggle = page.locator('.session-toggle')
    const history = async () => {
      await page.locator('[title="历史会话"]:visible').first().click()
      return page.locator('.chat-history [data-session-id="' + session.id + '"]')
    }
    await require('./usage-smoke.cjs')(app, page)
    await row('我的项目').click()
    await (await history()).waitFor()
    assert.deepEqual(await agents.locator('.session-title').allTextContents(), ['AI 对话'])
    await click('关闭历史')
    await require('./workspace-views.cjs')(page, project, api)
    await page.reload()
    await row('我的项目').click()
    // 首次进入项目会自动打开一个新的空白对话。
    await click('关闭对话')
    await toggle.waitFor({ state: 'detached' })
    assert.equal(await page.getByText(/ai:subscribe|设备不可用或账号已切换/).count(), 0)
    const richReply = [
      '回复 12', '', '```mermaid', 'flowchart LR', ' A[设备] --> B[项目]', '```',
      '', '```ts', 'const count = 42', '```'
    ].join('\n')
    const replies = {
      9: '[stablyai/orca](https://github.com/stablyai/orca) [危险链接](javascript:alert(1))',
      10: '回复 10\n\n```mermaid\ninvalid diagram\n```',
      11: '回复 11\n\n```mermaid\nflowchart LR\nA --> B',
      12: richReply
    }
    const records = []
    // 目录跨越 100 条摘要的分页边界，正文仍只加载最近 10 轮。
    for (let n = 1; n <= 100; n++) {
      const turn_id = require('node:crypto').randomUUID()
      for (const [type, text] of [['turn.accepted','历史问题 '+n],['assistant.delta','历史回答 '+n],['turn.completed']]) {
        records.push(JSON.stringify({ v: 1, seq: records.length + 1, turn_id, ts: 450, type, text }))
      }
    }
    for (let n = 1; n <= 12; n++) {
      const turn_id = require('node:crypto').randomUUID()
      for (const type of ['turn.accepted', 'assistant.delta', 'turn.completed']) {
        if (n === 8 && type === 'assistant.delta') {
          // 首次只加载最后 50 项，唯一失败步骤位于上一页。
          for (let i = 1; i <= 52; i++) {
            records.push(JSON.stringify({
              v: 1, seq: records.length + 1, turn_id, ts: 500, type: 'tool.finished',
              tool: 'commandExecution', item_key: i, text: 'npm test -- case-' + i,
              activity: { kind: 'tool', action: 'test', exit_code: i === 1 ? 1 : 0, outcome: i === 1 ? 'failed' : 'completed' }
            }))
          }
        }
        if (n === 9 && type === 'assistant.delta') {
          const emit = (type, fields) => records.push(JSON.stringify({
            v: 1, seq: records.length + 1, turn_id, ts: 500, type, ...fields
          }))
          emit('turn.started', {})
          emit('assistant.replace', { item_key: 11, text: '正在查找项目资料', activity: { kind: 'commentary' } })
          for (const item_key of [1, 2]) {
            for (const event of ['tool.started', 'tool.finished']) {
              records.push(JSON.stringify({
                v: 1, seq: records.length + 1, turn_id, ts: 500, type: event,
                tool: 'webSearch', item_key,
                activity: { kind: 'tool', action: 'web_search',
                  outcome: event === 'tool.started' ? null : item_key === 1 ? 'failed' : 'completed' },
                text: item_key === 1 && event === 'tool.finished' ? 'Orca GitHub 搜索' : undefined
              }))
            }
          }
        }
        const text =
          type === 'turn.accepted'
            ? '问题 ' + n
            : type === 'assistant.delta'
              ? (replies[n] ?? '回复 ' + n)
              : undefined
        records.push(
          JSON.stringify({ v: 1, seq: records.length + 1, turn_id,
            ts: n === 9 && type === 'turn.completed' ? 947 : 500, type, text })
        )
      }
    }
    fs.writeFileSync(
      path.join(project, '.ai', 'sessions', session.id + '.jsonl'),
      records.join('\n') + '\n'
    )
    await (await history()).click()
    await agents.filter({ hasText: '会话重命名' }).waitFor()
    await client.ai().session(session.id, first.id).update({ title: '恢复后同步' })
    await agents.filter({ hasText: '恢复后同步' }).waitFor()
    await client.ai().session(session.id, first.id).update({ title: '会话重命名' })
    await agents.filter({ hasText: '会话重命名' }).waitFor()
    const visible = page.locator('.ai-chat:visible')
    await visible.getByText('回复 12', { exact: true }).waitFor()
    const rail = visible.getByRole('navigation', { name: '会话轮次' })
    const directory = rail.getByRole('dialog', { name: '会话目录' })
    const mark = (no) => rail.getByRole('button', { name: `跳到第 ${no} 轮`, exact: true })
    const width = (no) => mark(no).locator('i').evaluate(el => el.getBoundingClientRect().width)
    assert.ok(await width(109) <= 10)
    await rail.getByRole('button', { name: '搜索会话' }).click()
    await rail.getByRole('status').filter({hasText:'会话搜索暂未实现'}).waitFor()
    await mark(109).hover()
    await directory.locator('.preview strong').filter({ hasText: /^问题 9$/ }).waitFor()
    await page.waitForFunction(() =>
      document.querySelector('.chat-outline.outline-expanded .outline-mark[data-selected=true] i')
        ?.getBoundingClientRect().width === 21
    )
    assert.ok(await width(109) > await width(110))
    assert.ok(await width(110) > await width(112))
    assert.deepEqual(await rail.locator('.outline-count').allTextContents(), ['108', '3'])
    await mark(111).hover()
    await directory.locator('.preview strong').filter({ hasText: /^问题 11$/ }).waitFor()
    await directory.getByText('共 112 轮').waitFor()
    await directory.locator('.outline-page').filter({hasText:'更早的轮次'}).click()
    const target = directory.locator('[data-outline-no="4"]')
    await target.hover()
    await target.getByText('历史回答 4', { exact: true }).waitFor()
    await target.click()
    await visible.locator('.chat-turn[data-turn-no="4"]').waitFor()
    await rail.locator('.outline-mark[aria-current]').filter({visible:true}).waitFor()
    assert.equal(await rail.locator('[aria-current].outline-mark').getAttribute('aria-label'), '跳到第 4 轮')
    assert.equal(await visible.locator('.chat-turn[data-turn-no="112"]').count(),0)
    const offset = () => visible.locator('[data-turn-no="4"]').evaluate(el =>
      el.getBoundingClientRect().top - el.closest('.chat-transcript').getBoundingClientRect().top)
    assert.ok(Math.abs(await offset() - 15) <= 1)
    await row('我的项目').hover()
    await page.getByTitle('在 我的项目 新建对话').click()
    await visible.locator('.chat-welcome').waitFor()
    await page.locator('.aidesk-tab:visible').filter({hasText:'会话重命名'}).click()
    await visible.locator('.chat-turn[data-turn-no="4"]').waitFor()
    assert.ok(Math.abs(await offset() - 15) <= 1)
    await visible.getByText('加载后续对话').click()
    await visible.locator('.chat-turn[data-turn-no="21"]').waitFor()
    await rail.getByTitle('回到最新').click()
    await visible.locator('.chat-turn[data-turn-no="112"]').waitFor()
    const paged = visible.locator('.chat-turn').filter({ hasText: '问题 8' })
    await paged.getByTitle('定位失败步骤').click()
    await paged.locator('.command-row.failed:focus').waitFor()
    assert.equal(await paged.locator('.command-block summary').count(), 1)
    assert.equal(await paged.locator('.command-row').count(), 52)
    assert.equal(await paged.locator('.command-row.failed code').innerText(), 'npm test -- case-1')
    await paged.locator('.command-row.failed').getByText('退出码 1').waitFor()
    await paged.locator('.command-block summary').click()
    await paged.locator('.command-row').first().waitFor({ state: 'hidden' })
    await paged.getByTitle('定位失败步骤').click()
    await paged.locator('.command-row.failed:focus').waitFor()
    await paged.locator('.activity-toggle').click()
    const activity = visible.locator('.chat-turn').filter({ hasText: '问题 9' })
    const activityToggle = activity.getByRole('button', { name: '工作了 7 分 27 秒' })
    await activityToggle.waitFor()
    assert.equal(await activityToggle.getAttribute('aria-expanded'), 'false')
    await activity.getByRole('link', { name: 'stablyai/orca' }).waitFor()
    await activity.getByText('· 1 项失败').click()
    await activity.getByText('正在查找项目资料').waitFor()
    assert.equal(await activity.getByText('搜索网页').count(), 2)
    await activity.locator('.chat-tool.failed').waitFor()
    await activityToggle.click()
    await activity.locator('.activity-timeline').waitFor({ state: 'hidden' })
    await activityToggle.click()
    const searches = activity.locator('details.chat-tool')
    await searches.first().locator('summary').click()
    await searches.first().getByText('Orca GitHub 搜索').waitFor()
    await searches.last().locator('summary').click()
    await searches.last().getByText('本次搜索未记录搜索词。').waitFor()
    // 截获系统浏览器调用，不访问站外地址。
    await app.evaluate(({ shell }) => {
      shell.openExternal = async (url) => { globalThis.openedWebLink = url }
    })
    await visible.getByRole('link', { name: 'stablyai/orca' }).click()
    assert.equal(await app.evaluate(() => globalThis.openedWebLink), 'https://github.com/stablyai/orca')
    assert.equal(await visible.getByRole('link', { name: '危险链接' }).count(), 0)
    for (const url of ['file:///tmp/test', 'javascript:alert(1)', 'https://name:pass@example.com'])
      await assert.rejects(page.evaluate((href) => window.desk.openWebLink(href), url))
    const diagram = visible.getByTitle('放大图表')
    await diagram.waitFor()
    await diagram.locator('img').evaluate(img => img.decode())
    await visible.locator('.hljs-keyword').filter({ hasText: 'const' }).waitFor()
    await visible.getByText('无法绘制图表，已显示源码。').waitFor()
    await visible.locator('pre').filter({ hasText: 'A --> B' }).waitFor()
    await diagram.click()
    await visible.getByTitle('放大', { exact: true }).click()
    await visible.getByText('125%').waitFor()
    await visible.getByTitle('关闭预览').click()
    await diagram.locator('..').getByText('源码', { exact: true }).click()
    await visible.locator('pre').filter({ hasText: '设备' }).waitFor()
    await visible.getByText('图表', { exact: true }).click()
    const plus = page.locator('.task-workspace:visible .new-tab-trigger')
    assert.ok((await plus.boundingBox()).y < 36)
    const historyButton = page.locator('.task-workspace:visible .aidesk-group-actions [title="历史会话"]')
    const centerY = async (locator) => {
      const rect = await locator.boundingBox()
      return rect.y + rect.height / 2
    }
    const tabY = await centerY(page.locator('.task-workspace:visible .dv-active-tab .aidesk-tab'))
    for (const action of [plus, historyButton]) {
      const iconY = await centerY(action.locator('svg'))
      assert.ok(Math.abs(iconY - tabY) <= 1, `Icon center ${iconY} vs tab center ${tabY}`)
    }
    await historyButton.click()
    const historyDialog = page.getByRole('dialog', { name: 'AI 历史会话' })
    await historyDialog.getByText('会话重命名').waitFor()
    const anchorBox = await historyButton.boundingBox()
    const dialogBox = await historyDialog.boundingBox()
    const viewportWidth = await page.evaluate(() => window.innerWidth)
    assert.ok(Math.abs(dialogBox.x - Math.min(anchorBox.x, viewportWidth - dialogBox.width - 8)) <= 1)
    assert.ok(dialogBox.y >= anchorBox.y + anchorBox.height)
    await historyDialog.getByTitle('关闭历史').click()
    await historyDialog.waitFor({ state: 'hidden' })
    await plus.click()
    const menu = page.getByRole('menu', { name: '新建标签页' })
    await menu.getByRole('searchbox').fill('会话重命名')
    await menu.getByRole('menuitem').filter({ hasText: '已打开' }).click()
    await menu.waitFor({ state: 'hidden' })
    assert.equal(await visible.locator('.chat-user').count(), 10)
    await visible.getByText('加载更早的对话').click()
    await visible.getByText('问题 1', { exact: true }).waitFor()
    await visible.locator('textarea').fill('未发送草稿')
    await visible.getByTitle('重新同步最近对话').click()
    await visible.locator('.chat-turn[data-turn-no="101"]').waitFor({ state: 'detached' })
    await visible.getByText('加载更早的对话').waitFor()
    await activity.getByText('正在查找项目资料').waitFor()
    assert.equal(await visible.locator('.chat-user').count(), 10)
    assert.equal(await visible.locator('textarea').inputValue(), '未发送草稿')
    await visible.getByTitle('选择 AI 和模型').click()
    const picker = page.locator('.ai-picker')
    const search = picker.getByRole('searchbox')
    await search.fill('no-such-model-000')
    assert.equal(await picker.getByRole('option').count(), 0)
    await search.press('Escape')
    await picker.waitFor({ state: 'hidden' })
    assert.equal(await visible.locator('textarea').inputValue(), '未发送草稿')
    // 轮次跳转测试已从项目行打开第二个对话，再从标签菜单打开第三个。
    assert.equal(await agents.count(), 2)
    await plus.click()
    await menu.getByRole('menuitem', { name: '新建 AI 对话' }).click()
    await toggle.filter({ hasText: '3 个智能体' }).click()
    assert.equal(await agents.count(), 0)
    assert.equal(await toggle.innerText(), '+2')
    await toggle.click()
    assert.equal(await agents.count(), 3)
    await agents.last().click()
    assert.equal(await agents.last().getAttribute('aria-current'), 'page')
    await agents.first().click()
    assert.equal(await visible.locator('textarea').inputValue(), '未发送草稿')
    assert.equal(await agents.count(), 3)
    await page.locator('.aidesk-tab').filter({ hasText: '会话重命名' }).getByTitle('关闭对话').click()
    assert.equal(await agents.count(), 2)
    const sidebarSearch = page.getByLabel('搜索设备、项目或会话')
    await sidebarSearch.fill('会话重命名')
    await page.locator('.search-empty').waitFor()
    await sidebarSearch.fill('')
    await (await history()).click()
    await agents.filter({ hasText: '会话重命名' }).waitFor()
    assert.equal(await agents.count(), 3)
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
    // Keep the row actions visible if another window takes the pointer.
    await row('外部重命名').focus()
    await click('删除 外部重命名')
    await button('移除项目')
    await row('外部重命名').waitFor({ state: 'hidden' })
    assert.deepEqual(await api.list(), [])
    await open('测试项目')
    await row('外部重命名').waitFor()
    assert.equal((await api.list())[0].id, first.id)
    assert.deepEqual(await api.sessions.list(first.id), [])
    // 只替换目录查询，验证显式选择不会被默认提供方覆盖，无需安装或调用真实模型。
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('ai:providers')
      ipcMain.removeHandler('ai:models')
      ipcMain.handle('ai:providers', () =>
        ['codex', 'claude_code'].map((provider) => ({ provider, installed: true }))
      )
      ipcMain.handle('ai:models', (_event, _context, provider) => [
        { id: provider + '-test', name: provider + ' test model', settings: {} }
      ])
    })
    await row('外部重命名').click()
    await plus.click()
    await menu.getByRole('menuitem', { name: 'Claude Code' }).click()
    await menu.getByText('claude_code test model').click()
    await visible.getByLabel('给 Claude Code 发送消息').waitFor()
    await visible.getByText('claude_code test model').waitFor()
    assert.equal(await visible.locator('.usage-summary').count(), 0)
    // 模拟退出后移动项目，确认真实 Host 的创建失败保留草稿且不提示重连。
    const moved = project + '-moved'
    fs.renameSync(project, moved)
    try {
      const input = visible.getByLabel('给 Claude Code 发送消息')
      await input.fill('目录失效测试')
      await input.press('Enter')
      const warning = visible.locator('.chat-error').filter({ hasText: '找不到项目目录' })
      await warning.waitFor({ timeout: 6000 })
      assert.ok((await warning.innerText()).includes(first.path))
      assert.equal(await warning.getByText('重试连接').count(), 0)
      assert.equal(await input.inputValue(), '目录失效测试')
    } finally {
      fs.renameSync(moved, project)
    }
    await click('收起侧栏')
    await click('展开侧栏')
    await require('./usage-smoke.cjs').switchDevice(app, page)
    await require('./directory-prefetch.cjs')(app, page)
    await require('./transfer-progress.cjs')(app, page)
    await app.close()
    app = undefined
    const logs = path.join(dataDir, 'logs')
    const text = fs.readFileSync(path.join(logs, 'desktop.log'), 'utf8')
    const events = text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).fields)
    const config = events.find((e) => e.message === 'desktop.config_loaded')
    assert.ok(config?.host.data_dir_id.value && config.host.auto_start.value && !config.host.managed.value)
    const hostConfig = fs.readFileSync(path.join(logs, 'runtime.log'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line).fields)
      .find((e) => e.message === 'config.loaded')
    assert.equal(config.host.data_dir_id.value, hostConfig.host.data_dir_id.value)
    assert.equal(config.server.url.value, new URL(hostConfig.server.url.value).origin)
    assert.ok(!text.includes(dataDir) && !text.includes(executable))
    for (const name of [
      'desktop.started',
      'desktop.stopped',
      'runtime.attached',
      'project.opened',
      'file.created',
      'file.opened',
      'terminal.opened',
      'terminal.closed',
      'chat.opened',
      'session.created',
      'session.renamed',
      'session.removed',
      'chat.route_resolved',
      'project.removed'
    ])
      assert.ok(
        events.some((e) => e.message === name),
        name
      )
    assert.ok(
      events.some(
        (e) => e.message === 'history.loaded' && e.mode === 'snapshot' && e.turn_count === 10
      )
    )
    assert.ok(
      events.some((e) => e.message === 'history.loaded' && e.mode === 'page' && e.turn_count === 11)
    )
    assert.ok(!events.some((e) => e.message === 'message.received'))
    for (const secret of [
      project,
      session.id,
      endpointId,
      '会话重命名',
      '回复 12',
      'private-smoke-file',
      'smoke-terminal'
    ])
      assert.ok(!text.includes(secret), 'private value in Desktop log')
    console.log(
      'Real Host project UI passed: open, reuse, refresh, restore without cache, remove and reopen, AI session routing'
    )
  } finally {
    close()
    await app?.close()
    execFileSync(executable, ['--data-dir', dataDir, 'host-stop'], { stdio: 'ignore' })
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
