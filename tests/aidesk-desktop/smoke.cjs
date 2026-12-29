const { launchElectron } = require('./electron.cjs')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidesk-'))
  const projectDir = path.join(dir, '本地项目 with spaces')
  const docsDir = path.join(dir, '项目文档')
  fs.mkdirSync(projectDir)
  fs.mkdirSync(docsDir)
  const env = { ...process.env }
  if (!env.TEST_REAL) {
    Object.assign(env, await require('./runtime-fixture.cjs')(dir))
    env.AIDESK_TEST_HOST = path.join(dir, 'host')
  }
  const app = await launchElectron({
    // 仅此测试需要读取 .xterm-rows，禁用 GPU 以使用终端的 DOM 渲染。
    args: [path.resolve(__dirname, '../../aidesk-desktop'), '--disable-gpu', '--user-data-dir=' + dir],
    env,
    timeout: 12000
  })
  try {
    const page = await app.firstWindow()
    page.setDefaultTimeout(6000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    const remote = page.locator('[data-machine=remote] .name')
    const local = page.locator('[data-machine=local] .name')
    await local.waitFor()
    assert.equal(await page.locator('.machine.selected strong').innerText(), '本地机器')
    await remote.first().waitFor({ timeout: 12000 })
    if (env.TEST_REAL) {
      console.log('Real device rows:', await remote.count())
      return
    }
    const click = (title) => page.getByTitle(title, { exact: true }).click()
    const workspace = page.locator('.task-workspace:not([hidden])')
    const tabs = workspace.locator('.aidesk-tab')
    const box = workspace.locator('.pane-manager-root:not([hidden]) .xterm-helper-textarea')
    const text = (str) =>
      workspace
        .locator('.pane-manager-root:visible .xterm-rows')
        .filter({ hasText: str })
        .first()
        .waitFor()
    const task = (name) =>
      page.locator('.task-select').filter({ has: page.getByText(name, { exact: true }) })
    const chooseDirectory = async (directory, canceled = false) => {
      // Exercise renderer → preload → IPC and native dialog options with a controlled OS picker result.
      await app.evaluate(
        ({ dialog }, result) => {
          dialog.showOpenDialog = async (_win, options) => {
            globalThis.__aideskDirectoryOptions = options
            return result
          }
        },
        { canceled, filePaths: canceled ? [] : [directory] }
      )
      await page.getByRole('button', { name: '选择目录', exact: true }).click()
      await page.getByRole('button', { name: '选择目录', exact: true }).waitFor()
    }
    const makeTask = async (machine, name, directory = projectDir) => {
      await click(`在 ${machine} 新建项目`)
      if (machine === '本地机器') {
        await chooseDirectory(directory)
        assert.equal(await page.getByLabel('项目目录', { exact: true }).inputValue(), directory)
      } else {
        await page.getByRole('button', { name: '选择目录', exact: true }).click()
        const picker = page.getByRole('dialog', { name: '选择远程项目目录', exact: true })
        if (directory !== projectDir) {
          await page.waitForFunction(
            () => document.querySelector('.directory-picker .primary')?.disabled === false
          )
          await picker.getByLabel('远程目录路径').fill(directory)
          await picker.getByRole('button', { name: '前往', exact: true }).click()
          await page.waitForFunction(
            (target) =>
              document.querySelector('.directory-picker footer > span')?.textContent === target,
            directory
          )
        } else {
          await picker.getByRole('button', { name: 'Projects', exact: true }).click()
          if (machine === 'GPU-01')
            await picker.getByRole('button', { name: "AIDesk ' $ [test]", exact: true }).click()
        }
        await picker.getByRole('button', { name: '选择此目录', exact: true }).click()
      }
      await page.getByLabel('项目名称').fill(name)
      await page.getByRole('button', { name: '创建项目', exact: true }).click()
      await task(name).waitFor()
      await workspace.waitFor()
      await workspace.getByTitle('关闭对话', { exact: true }).click()
    }
    const open = async () => {
      const before = await workspace
        .locator('.dv-tab')
        .evaluateAll((nodes) => nodes.map((node) => node.dataset.tabPanelId))
      const trigger = workspace.locator('.new-tab-trigger').first()
      if (await trigger.isVisible()) {
        await trigger.click()
        await page.getByRole('menuitem', { name: '新建终端', exact: true }).click()
      } else await workspace.getByTitle('新建终端', { exact: true }).first().click()
      await page.waitForFunction(
        (ids) =>
          [...document.querySelectorAll('.task-workspace:not([hidden]) .dv-tab')].some(
            (node) => !ids.includes(node.dataset.tabPanelId)
          ),
        before
      )
      const id = await workspace
        .locator('.dv-tab')
        .evaluateAll(
          (nodes, ids) =>
            nodes.find((node) => !ids.includes(node.dataset.tabPanelId)).dataset.tabPanelId,
          before
        )
      await workspace.locator(`[data-panel-id="${id}"] .xterm-helper-textarea`).focus()
      // Wait until startup (including remote cd) completes before typing.
      await page.waitForFunction(
        (id) =>
          ['ready', 'ended'].includes(
            document.querySelector(`[data-panel-id="${id}"] .pane-manager-root`)?.dataset
              .terminalState
          ),
        id
      )
      await page.waitForFunction(
        (id) =>
          /终端已退出|无法启动终端|fixture-cwd=|[#$%❯]/.test(
            document.querySelector(`[data-panel-id="${id}"] .xterm-rows`)?.textContent ?? ''
          ),
        id
      )
      return id
    }
    const state = () => page.evaluate(() => JSON.parse(localStorage.getItem('aidesk-workspace-v1')))

    // Native directory selection: cancellation, automatic naming, preserved custom names and validation.
    await click('在 本地机器 新建项目')
    assert.equal(
      await page.getByRole('button', { name: '创建项目', exact: true }).isDisabled(),
      true
    )
    await chooseDirectory(projectDir, true)
    assert.equal(await page.getByLabel('项目目录', { exact: true }).inputValue(), '')
    assert.equal(await page.getByLabel('项目名称').inputValue(), '')
    await chooseDirectory(projectDir)
    assert.equal(await page.getByLabel('项目名称').inputValue(), path.basename(projectDir))
    if (env.AIDESK_SMOKE_SCREENSHOT)
      await page.screenshot({ path: env.AIDESK_SMOKE_SCREENSHOT.replace(/\.png$/, '-dialog.png') })
    const options = await app.evaluate(() => globalThis.__aideskDirectoryOptions)
    assert.deepEqual(options.properties, ['openDirectory', 'createDirectory'])
    await page.getByLabel('项目名称').fill('自定义名称')
    await chooseDirectory(docsDir)
    assert.equal(await page.getByLabel('项目名称').inputValue(), '自定义名称')
    const file = path.join(dir, 'not-a-directory.txt')
    fs.writeFileSync(file, 'fixture')
    await chooseDirectory(file)
    await page.getByRole('alert').filter({ hasText: '不是文件夹' }).waitFor()
    assert.equal(await page.getByLabel('项目目录', { exact: true }).inputValue(), docsDir)
    await page.getByRole('button', { name: '取消', exact: true }).click()
    assert.equal((await state()).tasks.length, 0)

    // Creating a task rechecks the directory even if it disappears after selection.
    const removedDir = path.join(dir, 'removed-project')
    fs.mkdirSync(removedDir)
    await click('在 本地机器 新建项目')
    await chooseDirectory(removedDir)
    fs.rmdirSync(removedDir)
    await page.getByRole('button', { name: '创建项目', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: '目录不存在' }).waitFor()
    await page.getByRole('button', { name: '取消', exact: true }).click()

    // Remote directory browsing, errors, new folders and cancellation do not create projects.
    await click('在 GPU-01 新建项目')
    await page.getByRole('button', { name: '选择目录', exact: true }).click()
    const picker = page.getByRole('dialog', { name: '选择远程项目目录', exact: true })
    await picker.getByRole('button', { name: 'Denied', exact: true }).click()
    await picker.getByRole('alert').filter({ hasText: '没有权限' }).waitFor()
    await picker.getByTitle('远程用户主目录').click()
    await picker.getByRole('button', { name: 'Projects', exact: true }).click()
    await picker.getByRole('button', { name: '新建文件夹', exact: true }).click()
    await picker.getByLabel('新文件夹名称').fill("新项目 ' $ [safe]")
    await picker.getByRole('button', { name: '创建文件夹', exact: true }).click()
    await page.waitForFunction(() =>
      document
        .querySelector('.directory-picker input[aria-label="远程目录路径"]')
        ?.value.endsWith("新项目 ' $ [safe]")
    )
    if (env.AIDESK_SMOKE_SCREENSHOT)
      await page.screenshot({ path: env.AIDESK_SMOKE_SCREENSHOT.replace(/\.png$/, '-remote.png') })
    await picker.getByRole('button', { name: '选择此目录', exact: true }).click()
    assert.equal(await page.getByLabel('项目名称').inputValue(), "新项目 ' $ [safe]")
    await page.getByRole('button', { name: '取消', exact: true }).click()
    assert.equal((await state()).tasks.length, 0)

    // A task owns its terminals; there is no device-level terminal.
    assert.equal(await page.getByTitle('新建终端', { exact: true }).count(), 0)
    await makeTask('本地机器', 'AIDesk 开发')
    const localTabId = await open()
    await page.keyboard.type('echo AIDesk-local-$((20+22))')
    await page.keyboard.press('Enter')
    await text('AIDesk-local-42')
    assert.equal(await tabs.count(), 1)
    assert.equal((await state()).tasks.find((t) => t.name === 'AIDesk 开发').cwd, projectDir)
    await page.keyboard.type('pwd')
    await page.keyboard.press('Enter')
    await text(projectDir)

    // A second task on the SAME device has its own tabs and layout.
    await makeTask('本地机器', '文档整理', docsDir)
    assert.equal(await tabs.count(), 0)
    await open()
    await page.keyboard.type('echo AIDesk-docs')
    await page.keyboard.press('Enter')
    await text('AIDesk-docs')
    await page.keyboard.type('pwd')
    await page.keyboard.press('Enter')
    await text(docsDir)
    await task('AIDesk 开发').click()
    await text('AIDesk-local-42')
    assert.equal(await tabs.count(), 1)

    // A background shell keeps executing while a different task is selected.
    await box.focus()
    await page.keyboard.type('sleep 1; echo AIDesk-background-ready')
    await page.keyboard.press('Enter')
    await task('文档整理').click()
    await page.waitForTimeout(1200)
    await task('AIDesk 开发').click()
    await page.waitForFunction(
      (id) =>
        (document
          .querySelector(`[data-panel-id="${id}"] .xterm-rows`)
          ?.textContent.match(/AIDesk-background-ready/g)?.length ?? 0) >= 2,
      localTabId
    )
    await text('AIDesk-background-ready')

    // Create a second terminal and drag it to the right edge to split the task.
    await open()
    assert.equal(await tabs.count(), 2)
    const content = workspace.locator('.dv-content-container').first()
    const bounds = await content.boundingBox()
    await workspace
      .locator('.dv-tab')
      .last()
      .dragTo(content, {
        force: true,
        targetPosition: { x: bounds.width - 20, y: bounds.height / 2 }
      })
    await page.waitForFunction(
      () => document.querySelectorAll('.task-workspace:not([hidden]) .dv-groupview').length === 2
    )
    await task('文档整理').click()
    assert.equal(await workspace.locator('.dv-groupview').count(), 1)
    await task('AIDesk 开发').click()
    assert.equal(await workspace.locator('.dv-groupview').count(), 2)

    // Remote terminal and resize use the existing daemon/PTY transport (fixture).
    await makeTask('GPU-01', '模型训练')
    await open()
    await text('fixture-cwd=')
    const gpuPath = (await state()).tasks.find((t) => t.name === '模型训练').cwd
    await page.keyboard.type('pwd')
    await page.keyboard.press('Enter')
    await text(gpuPath)
    assert.equal(
      await workspace.locator('.xterm-rows').filter({ hasText: 'FromBase64String' }).count(),
      0
    )
    await page.keyboard.type('test-input')
    await text('test-input')
    const previousSizes = await workspace
      .locator('.xterm-rows')
      .evaluate((node) => node.textContent.split('size=').length)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1180, 780))
    await page.waitForFunction(
      (count) =>
        document
          .querySelector('.task-workspace:not([hidden]) .xterm-rows')
          .textContent.split('size=').length > count,
      previousSizes
    )

    // Window drag and clickable controls still have the right native regions.
    const region = (selector) =>
      page
        .locator(selector)
        .first()
        .evaluate((el) => getComputedStyle(el).getPropertyValue('-webkit-app-region'))
    for (const selector of ['aside header', '.bar'])
      assert.equal(await region(selector), process.platform === 'darwin' ? 'no-drag' : 'drag')
    for (const selector of [
      '.aidesk-tab',
      '.aidesk-tab-close',
      '.aidesk-group-actions button',
      '.bar > button',
      '.handle'
    ])
      assert.equal(await region(selector), 'no-drag')
    if (process.platform === 'darwin') {
      const position = () =>
        app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getPosition())
      const before = await position()
      const area = await workspace.locator('.dv-void-container').first().boundingBox()
      assert.ok(area.width > 50)
      await page.evaluate(() => {
        window.groupDrags = 0
        document.addEventListener('dragstart', () => window.groupDrags++, true)
      })
      await page.mouse.move(area.x + 20, area.y + 15)
      await page.mouse.down()
      await page.mouse.move(area.x + 80, area.y + 30)
      await page.mouse.up()
      assert.notDeepEqual(before, await position())
      assert.equal(await page.evaluate(() => window.groupDrags), 0)
    }

    // Unreachable probes can still connect via relay. Task rename/search/delete.
    await makeTask('Windows-PC', '部署验证')
    await open()
    await text('fixture-cwd=')
    await task('部署验证').hover()
    await click('重命名 部署验证')
    await page.getByLabel('项目名称').fill('发布检查')
    await page.getByRole('button', { name: '保存', exact: true }).click()
    await task('发布检查').waitFor()
    await page.getByLabel('搜索设备、项目或会话').fill('发布检查')
    assert.equal(await page.locator('.task-select').count(), 1)
    await page.getByLabel('搜索设备、项目或会话').fill('')
    await box.focus()
    await page.keyboard.press('Control+d')
    await text('终端已退出')
    await task('发布检查').hover()
    await click('删除 发布检查')
    await page.getByRole('button', { name: '取消', exact: true }).click()
    await task('发布检查').waitFor()
    await task('发布检查').hover()
    await click('删除 发布检查')
    await page.getByRole('button', { name: '移除项目', exact: true }).click()
    assert.equal(await task('发布检查').count(), 0)
    assert.equal(
      (await state()).tasks.some((t) => t.machineId === 'c'.repeat(64)),
      false
    )

    // Deleting a task with a live shell cleans up that task's mounted terminal.
    const terminalCount = await page.locator('.xterm').count()
    await task('文档整理').hover()
    await click('删除 文档整理')
    await page.getByRole('button', { name: '移除项目', exact: true }).click()
    await page.waitForFunction(
      (count) => document.querySelectorAll('.xterm').length === count - 1,
      terminalCount
    )
    assert.equal(
      (await state()).tasks.some((t) => t.name === '文档整理'),
      false
    )

    // Reload keeps tasks but drops all tabs, terminal connections and split layouts.
    await task('AIDesk 开发').click()
    const saved = await state()
    for (const field of ['tabs', 'layouts', 'activeByTask']) assert.equal(field in saved, false)
    // Ignore obsolete tab data left by the previous UI implementation as well.
    await page.evaluate(() => {
      const saved = JSON.parse(localStorage.getItem('aidesk-workspace-v1'))
      saved.tabs = [
        {
          id: 'old-terminal',
          machineId: 'local',
          taskId: saved.target.taskId,
          kind: 'terminal',
          title: '旧终端'
        }
      ]
      saved.activeByTask = { [saved.target.taskId]: 'old-terminal' }
      saved.layouts = { [saved.target.taskId]: {} }
      localStorage.setItem('aidesk-workspace-v1', JSON.stringify(saved))
    })
    await page.reload()
    await workspace.waitFor()
    await workspace.getByTitle('关闭对话').click()
    assert.equal(await tabs.count(), 0)
    assert.equal(await workspace.locator('.dv-groupview').count(), 0)
    assert.equal(await page.locator('.xterm').count(), 0)
    assert.equal(await workspace.getByText('上次的终端已结束').count(), 0)
    await task('模型训练').click()
    await workspace.getByTitle('关闭对话', { exact: true }).click()
    assert.equal(await tabs.count(), 0)
    await task('AIDesk 开发').click()
    const freshId = await open()
    await page.keyboard.type('echo AIDesk-fresh-session')
    await page.keyboard.press('Enter')
    await text('AIDesk-fresh-session')
    await page.keyboard.type('pwd')
    await page.keyboard.press('Enter')
    await text(projectDir)
    await workspace.locator(`[data-tab-panel-id="${freshId}"] .aidesk-tab-close`).click()
    await page.waitForFunction(() => document.querySelectorAll('.xterm').length === 0)

    // Unified directory requests validate paths on their respective devices.
    const apiError = (request) =>
      page.evaluate(async (request) => {
        try {
          await window.desk.inspectDirectory(request)
          return ''
        } catch (error) {
          return error.message
        }
      }, request)
    assert.match(await apiError({ machineId: 'local', path: 'relative/path' }), /绝对目录/)
    assert.match(await apiError({ machineId: 'local', path: file }), /不是文件夹/)
    assert.match(await apiError({ machineId: 'a'.repeat(64), path: projectDir }), /远程绝对目录/)
    const remoteHome = await page.evaluate(() =>
      window.desk.listDirectory({ machineId: 'b'.repeat(64) })
    )
    assert.equal(remoteHome.path, '/home/fixture')
    await makeTask('MacBook Pro', '远程 Mac 项目')
    await open()
    await text('fixture-cwd=/home/fixture/Projects')
    await workspace.locator('.aidesk-tab-close').click()
    await task('AIDesk 开发').click()

    // Failed remote cd is surfaced by the IPC readiness promise, with no usable wrong-directory shell.
    const badDirectory = await page.evaluate(() =>
      window.desk.createDirectory({
        machineId: 'c'.repeat(64),
        parentPath: 'C:\\Users\\fixture\\Projects',
        name: 'BadShell'
      })
    )
    await makeTask('Windows-PC', '切换失败测试', badDirectory.path)
    await open()
    await text('无法切换到项目目录')
    assert.equal(await workspace.locator('[data-terminal-state=ready]').count(), 0)
    await workspace.locator('.aidesk-tab-close').click()
    await task('切换失败测试').hover()
    await click('删除 切换失败测试')
    await page.getByRole('button', { name: '移除项目', exact: true }).click()
    await task('AIDesk 开发').click()

    // Starting a new terminal rechecks a persisted project's directory instead of falling back to home.
    const missingDir = path.join(dir, 'vanishing-project')
    fs.mkdirSync(missingDir)
    await makeTask('本地机器', '目录失效测试', missingDir)
    fs.rmSync(missingDir, { recursive: true })
    await open()
    await text('项目目录不存在')
    await workspace.locator('.aidesk-tab-close').click()
    await task('AIDesk 开发').click()

    // Capture the fresh task workspace for visual inspection.
    if (env.AIDESK_SMOKE_SCREENSHOT) {
      await open()
      await page.keyboard.type('echo "AIDesk workspace ready"')
      await page.keyboard.press('Enter')
      await text('AIDesk workspace ready')
      await page.screenshot({ path: env.AIDESK_SMOKE_SCREENSHOT })
    }
    assert.deepEqual(errors, [])
    console.log(
      'Electron smoke passed: task isolation, background PTY, drag split, remote IO, task CRUD, local/remote directory picker, remote mkdir, automatic terminal cwd, invalid directories, reload clears tabs, window drag'
    )
  } catch (err) {
    const page = await app.firstWindow()
    console.error(await page.locator('body').innerText())
    await page.screenshot({ path: path.join(os.tmpdir(), 'aidesk-smoke-failure.png') })
    throw err
  } finally {
    await app.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
