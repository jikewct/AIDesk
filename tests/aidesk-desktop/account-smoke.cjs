const { launchElectron } = require('./electron.cjs')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidesk-account-'))
  const env = {
    ...process.env,
    ...(await require('./runtime-fixture.cjs')(dir, false)),
    AIDESK_TEST_HOST: path.join(dir, 'host')
  }
  const app = await launchElectron({
    args: [path.resolve(__dirname, '../../aidesk-desktop'), '--user-data-dir=' + path.join(dir, 'profile')],
    env
  })
  const page = await app.firstWindow()
  page.setDefaultTimeout(6000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const title = (name) => page.getByTitle(name, { exact: true })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const item = (name) => page.getByRole('menuitem', { name, exact: true })
  const field = (name) => page.getByLabel(name, { exact: true })
  const row = (name) => page.locator('.machine .name').filter({ hasText: name })
  const modal = page.locator('dialog[open]')
  const login = async (name, register = false) => {
    await title('登录').click()
    if (register) await button('注册账号').click()
    await field('用户名').fill(name)
    await field('密码').fill('test-only-password')
    if (register) await button('注册').click()
    await modal.getByRole('button', { name: '登录', exact: true }).click()
    await title('账号菜单').filter({ hasText: name }).waitFor()
    await row('MacBook Pro').waitFor()
  }
  const logout = async () => {
    await title('账号菜单').click()
    await item('退出登录').click()
    await modal.getByRole('button', { name: '退出登录' }).click()
    await title('登录').waitFor()
    assert.equal(await page.locator('[data-machine=remote]').count(), 0)
  }
  try {
    await title('登录').waitFor()
    await title('临时协助').click()
    await button('生成本机协助码').click()
    await button('复制协助码').waitFor()
    await modal.getByTitle('关闭').click()
    await require('node:timers/promises').setTimeout(100)
    assert.ok(fs.existsSync(path.join(dir, 'invite-cancelled')))
    await page.addInitScript(() => {
      if (sessionStorage.getItem('legacySeeded')) return
      sessionStorage.setItem('legacySeeded', '1')
      localStorage.setItem(
        'aidesk-workspace-v1',
        JSON.stringify({
          tasks: [
            {
              id: 'old',
              machineId: 'a'.repeat(64),
              cwd: 'C:\\Users\\fixture\\Projects',
              name: '旧项目'
            },
            { id: 'unmatched', machineId: 'e'.repeat(64), name: '待恢复项目' }
          ],
          machines: [],
          target: { machineId: 'local' }
        })
      )
    })
    await page.reload()
    await assert.rejects(page.evaluate(() => window.desk.auth.login({ username: '', password: '' })))
    await login('first', true)
    await page.getByText('旧项目', { exact: true }).waitFor()
    await page.waitForFunction(() =>
      JSON.parse(localStorage.getItem('aidesk-workspace-v1')).tasks.some(
        (t) => t.name === '旧项目' && t.projectId && t.endpointId
      )
    )
    await page.reload()
    await title('账号菜单').waitFor()
    fs.writeFileSync(path.join(dir, 'signed-out'), '')
    await title('刷新设备').click()
    await page.locator('.machine').filter({ hasText: 'MacBook Pro' }).getByTitle('对方未登录当前账号').waitFor()
    await page.locator('.machine').filter({ hasText: 'Windows-PC' }).getByTitle('设备离线 · 心跳超时或尚未报到').waitFor()
    await page.locator('.machine').filter({ hasText: 'MacBook Pro' }).hover()
    assert.equal(await page.locator('.machine').filter({ hasText: 'MacBook Pro' }).locator('.device-viewer').count(), 0)
    fs.unlinkSync(path.join(dir, 'signed-out'))
    fs.writeFileSync(path.join(dir, 'offline'), '')
    await title('刷新设备').click()
    await page.getByText('无法连接账号服务，请检查网络后重试。').waitFor()
    const gpu = page.locator('.machine').filter({ hasText: 'GPU-01' })
    await gpu.getByTitle(/直连.*暂停新建会话/).waitFor()
    assert.equal(await gpu.locator('.device-viewer').count(), 0)
    fs.unlinkSync(path.join(dir, 'offline'))
    await title('刷新设备').click()
    await gpu.hover()
    await gpu.getByTitle('直连（P2P） · 局域网 · 8 ms').waitFor()
    assert.equal(await page.locator('[data-machine=local] .device-viewer').count(), 0)
    await title('设置').click()
    await button('远程桌面').click()
    const level = field('远程桌面日志级别')
    await level.waitFor()
    assert.equal(await level.inputValue(), 'debug')
    await level.selectOption('trace')
    await page.waitForFunction(() => document.querySelector('[aria-label="远程桌面日志级别"]')?.value === 'trace')
    await title('关闭设置').click()
    await gpu.hover()
    await gpu.locator('.device-viewer').click()
    await gpu.locator('.device-viewer.active').waitFor()
    const viewer = JSON.parse(fs.readFileSync(env.AIDESK_TEST_HOST + '.viewer', 'utf8'))
    assert.deepEqual(viewer.args, [
      '__rc-view',
      '--managed',
      'a'.repeat(64),
      '--key',
      path.join(env.AIDESK_DATA_DIR, 'device.key'),
      '--name=GPU-01',
      '--desktop-resolution',
      '1920x1080',
      '--viewer-log',
      'trace',
      '--device-code',
      '0000000002'
    ])
    await title('设置').click()
    await button('远程桌面').click()
    await level.waitFor()
    assert.equal(await level.inputValue(), 'trace')
    await button('恢复默认设置').click()
    await page.waitForFunction(() => document.querySelector('[aria-label="远程桌面日志级别"]')?.value === 'debug')
    await title('关闭设置').click()
    process.kill(viewer.pid, 0)
    for (const flag of ['offline', 'heartbeat-timeout']) {
      fs.writeFileSync(path.join(dir, flag), '')
      await title('刷新设备').click()
      await gpu.getByTitle(/直连.*暂停新建会话/).waitFor()
      assert.equal(await gpu.locator('.device-viewer').count(), 0)
      assert.ok(!fs.existsSync(env.AIDESK_TEST_HOST + '.viewer-eof'))
      process.kill(viewer.pid, 0)
      fs.unlinkSync(path.join(dir, flag))
      await title('刷新设备').click()
      await gpu.locator('.device-viewer.active').waitFor()
    }
    await row('GPU-01').click({ button: 'right' })
    await item('重命名设备').click()
    await field('设备名称').fill('新设备名')
    await button('保存').click()
    await row('新设备名').waitFor()
    await row('新设备名').click()
    await title('复制设备码').click()
    await button('已复制').waitFor()
    await logout()
    await app.evaluate(async (_, pid) => {
      for (let i = 0; i < 40; i++) {
        try {
          process.kill(pid, 0)
        } catch (error) {
          if (error.code === 'ESRCH') return
          throw error
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      throw Error('Viewer still running after logout')
    }, viewer.pid)
    assert.equal(fs.readFileSync(env.AIDESK_TEST_HOST + '.viewer-eof', 'utf8'), String(viewer.pid))
    await login('second')
    assert.equal(await page.getByText('旧项目', { exact: true }).count(), 0)
    await logout()
    await login('first')
    await page.getByText('旧项目', { exact: true }).waitFor()
    await row('本地机器').click()
    await button('解除绑定').click()
    await modal.getByRole('button', { name: '解除绑定' }).click()
    await button('绑定本机').click()
    await modal.getByRole('button', { name: '绑定本机' }).click()
    await button('解除绑定').waitFor()
    await row('新设备名').click()
    await button('解除绑定').click()
    await modal.getByRole('button', { name: '解除绑定' }).click()
    await page.locator('.machine .device-badge').filter({ hasText: '待关联' }).waitFor()
    await page.getByText('旧项目', { exact: true }).first().waitFor()
    await assert.rejects(
      page.evaluate(() => window.desk.listDirectory({ machineId: 'a'.repeat(64) })),
      /当前账号/
    )
    assert.deepEqual(errors, [])
    const log = fs.readFileSync(path.join(env.AIDESK_DATA_DIR, 'logs', 'desktop.log'), 'utf8')
    const events = log.trim().split('\n').map(line => JSON.parse(line).fields)
    for (const name of ['auth.registered', 'auth.restored', 'auth.logged_out', 'auth.login_failed'])
      assert.ok(events.some(e => e.message === name), name)
    const successes = events.filter(e => e.message === 'auth.login_succeeded')
    assert.equal(successes.length, 3)
    for (const e of successes) {
      assert.equal(e.device_bound, true)
      assert.ok(events.some(start => start.message === 'auth.login_started' && start.request_id === e.request_id))
    }
    assert.ok(!log.includes('test-only-password') && !log.includes('"first"'))
    console.log(
      'Account UI passed: register, login, restore, rename, copy, logout, migration, account isolation, bind and unbind'
    )
  } catch (error) {
    console.error(await page.locator('body').innerText())
    throw error
  } finally {
    await app.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
