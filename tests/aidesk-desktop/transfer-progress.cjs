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
  job.currentFile = 'images/second.png'
  await send()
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
  console.log('Transfer progress passed: one bar, latest file, phases, single file and history')
}
