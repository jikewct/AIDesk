const assert = require('node:assert/strict')

module.exports = async (app, page) => {
  const job = {
    id: 'progress-test',
    source: { machineId: 'local', path: '/home/test', name: 'Documents' },
    target: { machineId: 'windows', path: 'C:\\' },
    move: false,
    state: '传输中',
    bytes: 50,
    total: 100,
    started: Date.now(),
    folder: true,
    phase: '正在传输',
    currentFile: 'images/first.png'
  }
  const send = async () =>
    app.evaluate(
      ({ BrowserWindow }, job) =>
        BrowserWindow.getAllWindows()[0].webContents.send('file-jobs', [job]),
      job
    )
  await send()
  const transfers = page.locator('.transfers')
  await transfers.getByText('最近传输  images/first.png').waitFor()
  await transfers.getByTitle('展开传输任务').click()
  assert.equal(await transfers.locator('progress').count(), 1)
  const switchTo = async (view) => {
    await page.locator('.view-switch').getByRole('button', { name: view, exact: true }).click()
    await page.locator(`[data-workspace="${view}"]:visible`).waitFor()
    assert.equal(await page.locator('.workspace-view:visible').count(), 1)
    assert.equal(
      await page.locator('.workspace-view:visible .transfers').count(),
      view === '文件' ? 1 : 0
    )
  }
  const search = page.locator('aside .search input:visible')
  await search.fill('预加载')
  const rail = page.locator('.rail:visible')
  const handle = await rail.locator('.handle').boundingBox()
  const initialWidth = (await rail.boundingBox()).width
  await page.mouse.move(handle.x + 3, handle.y + 80)
  await page.mouse.down()
  await page.mouse.move(handle.x + 35, handle.y + 80)
  await page.mouse.up()
  const fileWidth = (await rail.boundingBox()).width
  assert.notEqual(fileWidth, initialWidth)
  await switchTo('项目')
  assert.equal((await rail.boundingBox()).width, initialWidth)
  assert.equal(await search.inputValue(), '')
  await search.fill('项目搜索')
  await switchTo('会话')
  assert.equal(await search.inputValue(), '')
  assert.equal(await page.locator('.project-explorer:visible').count(), 0)
  // 后台进度事件只能更新文件工作区。
  job.currentFile = 'images/second.png'
  await send()
  await transfers.getByText('最近传输  images/second.png').waitFor({ state: 'attached' })
  assert.equal(await transfers.isVisible(), false)
  await switchTo('项目')
  assert.equal(await search.inputValue(), '项目搜索')
  await search.fill('')
  await switchTo('文件')
  assert.equal(await search.inputValue(), '预加载')
  assert.equal((await rail.boundingBox()).width, fileWidth)
  await transfers.getByText('最近传输  images/second.png').waitFor()
  assert.equal(await transfers.getByText(/first.png/).count(), 0)
  job.phase = '正在校验'
  await send()
  await transfers.locator('.transfer-current-file').getByText('正在校验…').waitFor()
  job.folder = false
  job.source.name = 'single.dmg'
  await send()
  await transfers.getByText('single.dmg', { exact: true }).waitFor()
  assert.equal(await transfers.locator('progress').count(), 1)
  assert.equal(await transfers.locator('.transfer-current-file').count(), 0)
  job.state = '完成'
  job.finished = Date.now()
  await send()
  await transfers.locator('.transfer-job').getByText('完成', { exact: true }).waitFor()
  assert.equal(await transfers.locator('progress').count(), 0)
  await switchTo('项目')
  assert.equal(await transfers.isVisible(), false)
  await switchTo('会话')
  assert.equal(await transfers.isVisible(), false)
  await switchTo('文件')
  await transfers.locator('.transfer-job').getByText('完成', { exact: true }).waitFor()
  console.log(
    'Workspace isolation passed: sidebar widths, searches, background progress and history'
  )
  console.log('Transfer progress passed: one bar, latest file, phases, single file and history')
}
