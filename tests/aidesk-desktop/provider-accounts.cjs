const assert = require('node:assert/strict')

// 受控 CLI 提供登录结果，真实 Host 和设置页处理确认、持久化及后续管理。
module.exports = async function providerAccounts({ page, client }) {
  const pane = page.locator('.provider-accounts')
  await page.getByTitle('关闭设置').click()
  const local = page.locator('[data-machine="local"]')
  await local.hover()
  await local.locator('.device-usage').click()
  await page.locator('.usage-popup > .usage-manage').click()
  await page.getByRole('heading', { name: 'AI 提供商', exact: true }).waitFor()
  await pane.getByTitle('添加 Codex 账户').click()
  await pane.getByRole('button', { name: '打开浏览器', exact: true }).click()
  await pane.getByText('登录完成', { exact: true }).waitFor()
  const row = pane.locator('.provider-account-row')
  await row.getByTitle('更多操作').click()
  await row.getByText('重新登录', {exact:true}).click()
  await pane.getByLabel('设备码登录').check()
  await pane.getByText('获取设备码', {exact:true}).click()
  await pane.getByRole('button', { name: '确认此账户与工作区', exact: true }).waitFor()
  await page.getByTitle('关闭设置').click()
  await page.getByTitle('设置', { exact: true }).click()
  await page.getByRole('button', {name:'AI 提供商',exact:true}).click()
  await pane.getByRole('button', { name: '确认此账户与工作区', exact: true }).click()
  await pane.getByText('登录完成', { exact: true }).waitFor()
  const accounts = await client.ai().accounts.list()
  assert.equal(accounts.accounts.length, 1)
  const id = accounts.accounts[0].id
  assert.equal(accounts.accounts[0].provider_account_id, id)
  await row.getByTitle('更多操作').click()
  let release
  let timer
  const renamed = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(Error('Account subscription did not receive the rename')), 8000)
    release = client.ai().accounts.watch(v => {
      if (v.accounts.some(a => a.id === id && a.display_name === '工作账户 A')) resolve()
    }, reject)
  })
  await row.getByRole('button', { name: '改名', exact: true }).click()
  await row.getByLabel('账户名称').fill('工作账户 A')
  await row.getByRole('button', { name: '保存', exact: true }).click()
  await row.getByText('工作账户 A', { exact: true }).waitFor()
  try { await renamed } finally { clearTimeout(timer); release.stop() }
  await row.getByRole('button', { name: '切换', exact: true }).click()
  await row.getByText('当前使用', { exact: true }).waitFor()
  assert.deepEqual((await client.ai().accounts.list()).default_account, { kind: 'managed', account_id: id })
  await page.getByTitle('关闭设置').click()
  const picker = page.getByLabel('Codex 执行账户')
  await picker.getByRole('option', { name: '工作账户 A', exact: true }).waitFor({ state: 'attached' })
  assert.equal(await picker.inputValue(), id)
  await picker.selectOption(id)
  assert.equal(await picker.inputValue(), id)
  await picker.selectOption('system')
  await page.locator('.ai-chat:visible .usage-summary').first().click()
  await page.locator('.usage-account-line').filter({hasText:'工作账户 A'}).waitFor()
  await page.locator('.usage-popup > .usage-manage').click()
  const system = pane.locator('.provider-system-row').filter({ has: page.getByText('系统默认', { exact: true }) })
  await system.getByRole('button', { name: '切换', exact: true }).click()
  await row.getByTitle('更多操作').click()
  for (let attempt=0; attempt<5; attempt++) {
    await row.getByRole('button', { name: '注销', exact: true }).click()
    await page.waitForFunction(() => {
      const pane=document.querySelector('.provider-accounts')
      return /已注销/.test(pane?.textContent ?? '') || !!pane?.querySelector('[role=alert]')?.textContent
    })
    const state=(await client.ai().accounts.list()).accounts.find(a => a.id === id)
    if (state.state === 'signed_out') break
    const error=await pane.getByRole('alert').innerText()
    assert.match(error,/正在运行|稍后重试/,error)
    await page.waitForTimeout(200)
  }
  await row.getByText(/已注销/).waitFor()
  await row.getByRole('button', { name: '删除', exact: true }).click()
  await row.waitFor({ state: 'detached' })
  assert.equal((await client.ai().accounts.list()).accounts.length, 0)
  console.log('Provider accounts passed: usage shortcut, browser auto-add, device login reattachment, confirmation, subscription, rename, default, selection, logout and removal')
}
