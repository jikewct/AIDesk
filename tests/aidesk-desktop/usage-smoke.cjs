const assert = require('node:assert/strict')

module.exports = async (app, page) => {
  const local = page.locator('[data-machine="local"]')
  const open = async () => {
    await local.hover()
    await local.locator('.device-usage').click()
  }
  const popup = page.getByRole('dialog', { name: 'AI 使用量' })
  const summary = page.locator('.ai-chat:visible .usage-summary')
  if (process.env.AIDESK_TEST_LIVE_USAGE === '1') {
    await open()
    await popup.locator('.usage-mini progress').first().waitFor({ timeout: 16000 })
    await popup.locator('.usage-provider').hover()
    await popup.locator('.usage-window').first().waitFor()
    const account = await popup.locator('.usage-account').allTextContents()
    assert.ok(account.every((value) => value.includes('***@')))
    console.log('Live Codex usage passed, windows:', await popup.locator('.usage-window').count())
    await page.keyboard.press('Escape')
  }
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('ai:usage')
    const counts = new Map()
    ipcMain.handle('ai:usage', (_, owner, provider) => {
      const count = (counts.get(owner.endpointId) ?? 0) + 1
      counts.set(owner.endpointId, count)
      const local = owner.machineId === 'local'
      const now = Date.now()
      return {
        provider,
        plan: 'plus',
        account: 't***@example.org',
        ordinary_usage_allowed: count === 1,
        limits: [
          {
            id: 'codex',
            model: null,
            windows: [
              {
                duration_minutes: 300,
                used_percent: local ? (count === 1 ? 12 : 100) : 42,
                resets_at: now + 7200000
              },
              {
                duration_minutes: 10080,
                used_percent: 16,
                resets_at: now + 500000000
              }
            ]
          }
        ]
      }
    })
  })
  await page.reload()
  await local.waitFor()
  await open()
  await popup.getByText('12%', { exact: false }).waitFor()
  await popup.locator('.usage-provider').hover()
  await popup.getByText('t***@example.org').waitFor()
  const detail = popup.locator('.usage-flyout')
  assert.equal(await detail.locator('progress').count(), 2)
  await detail.locator('.usage-account').hover()
  assert.ok(await popup.locator('.usage-mini').isVisible())
  assert.ok(await detail.isVisible())
  await popup.locator('.usage-title').hover()
  await detail.waitFor({ state: 'hidden' })
  await popup.locator('.usage-provider').click()
  await detail.waitFor()
  const listBox = await popup.boundingBox()
  const detailBox = await detail.boundingBox()
  assert.ok(
    detailBox.x >= listBox.x + listBox.width - 2 || detailBox.y >= listBox.y + listBox.height - 2
  )
  const win = await app.browserWindow(page)
  const bounds = await win.evaluate((w) => w.getBounds())
  try {
    await win.evaluate((w) => w.setSize(800, 580))
    await popup.locator('.usage-provider').hover()
    await detail.waitFor()
    await page.waitForFunction(() => {
      const box = document.querySelector('.usage-flyout')?.getBoundingClientRect()
      return (
        innerWidth <= 800 &&
        box &&
        box.right <= innerWidth &&
        box.bottom <= innerHeight &&
        box.top >= 0 &&
        box.left >= 0
      )
    })
    await detail.getByTitle('刷新 Codex 使用量').hover()
    assert.ok(await detail.isVisible())
  } finally {
    await win.evaluate((w, rect) => w.setBounds(rect), bounds)
    await win.dispose()
  }
  await page.keyboard.press('Escape')
  await page.locator('.task-select').filter({ hasText: '我的项目' }).click()
  await summary.filter({ hasText: '5h 12%' }).waitFor()
  assert.deepEqual(
    await summary.locator('progress').evaluateAll((nodes) => nodes.map((n) => n.value)),
    [12, 16]
  )
  assert.doesNotMatch(await summary.innerText(), /后重置/)
  assert.ok(await summary.locator('progress').first().isVisible())
  await summary.click()
  await popup.getByTitle('刷新 Codex 使用量').click()
  await popup.getByText('已用 100%').waitFor()
  await popup.getByText('当前账号的常规额度不可用').waitFor()
  await page.keyboard.press('Escape')
  await summary.filter({ hasText: '5h 100%' }).waitFor()
  assert.equal(await summary.locator('.critical').count(), 1)
  console.log('Usage UI passed: device list, masked details, shared refresh and exhausted limit')
}

// 在目录预取用例接管设备列表之前，验证两个端点的结果互不覆盖。
module.exports.switchDevice = async (app, page) => {
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('devices:list')
    ipcMain.handle('devices:list', () => ({
      machines: [
        { id: 'local', name: '本地机器', endpointId: 'usage-local', status: 'online' },
        {
          id: 'usage-peer',
          name: '额度设备',
          endpointId: 'usage-remote',
          status: 'online',
          bound: true,
          deviceCode: '1234567890'
        }
      ],
      account: { scope: 'usage-test', user: { id: 'usage', username: 'usage' } }
    }))
  })
  await page.getByTitle('刷新设备').click()
  for (const [name, percent] of [
    ['额度设备', 42],
    ['本地机器', 12],
    ['额度设备', 42]
  ]) {
    await page.getByLabel(name + ' AI 使用量').click()
    const popup = page.getByRole('dialog', { name: 'AI 使用量' })
    await popup
      .locator('.usage-mini')
      .filter({ hasText: percent + '%' })
      .waitFor({ timeout: 5000 })
    await page.keyboard.press('Escape')
  }
  console.log('Usage UI passed: switching remote and local devices')
}
