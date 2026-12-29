const assert = require('node:assert/strict')
const { spawn, spawnSync } = require('node:child_process')
const {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { chromium } = require('playwright-core')

const mac = process.platform === 'darwin'
const output = resolve('dist', (mac ? 'mac-' : 'win-') + process.arch, 'AIDesk')

async function main() {
  const { startDeviceServer } = await import('../aidesk-runtime/device-server.mjs')
  const root = mkdtempSync(join(tmpdir(), 'aidesk-package-'))
  const cwd = join(root, '便携 测试')
  const data = join(root, 'runtime')
  const server = await startDeviceServer()
  const env = {
    ...process.env,
    AIDESK_DATA_DIR: data,
    AIDESK_SERVER_URL: server.url,
    AIDESK_TEST_SECONDARY_DISPLAY: '1'
  }
  const runtime = join(cwd, 'runtime', mac ? 'aidesk-runtime' : 'aidesk-runtime.exe')
  const info = () => spawnSync(runtime, ['host-info'], { env, timeout: 5000 }).status === 0
  function launch(envOverride = env) {
    const portFile = join(root, 'profile', 'DevToolsActivePort')
    rmSync(portFile, { force: true })
    const flags = ['--remote-debugging-port=0', '--user-data-dir=' + join(root, 'profile')]
    const child = mac
      ? spawn('./AIDesk.command', flags, { cwd, env: envOverride, timeout: 65000 })
      : spawn('cmd.exe', ['/d', '/c', 'AIDesk.bat', ...flags], {
          cwd,
          env: envOverride,
          timeout: 65000
        })
    let log = ''
    child.stderr.on('data', (chunk) => {
      log = (log + chunk).slice(-8192)
    })
    child.stdout.resume()
    const done = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code) => resolve(code))
    })
    return {
      done,
      endpoint: () => {
        const url = log.match(/DevTools listening on (ws:\/\/[^\s]+)/)?.[1]
        if (url || !existsSync(portFile)) return url
        // Windows GUI 程序可能不继承 stderr，通过隔离配置目录读取调试地址。
        const [port, path] = readFileSync(portFile, 'utf8').split(/\r?\n/)
        if (path) return 'ws://127.0.0.1:' + port + path
      },
      log: () => log
    }
  }
  async function runUI(owned) {
    const ui = launch()
    for (let i = 0; i < 400 && !ui.endpoint(); i++) {
      if (await Promise.race([ui.done.then(() => true), delay(100, false)])) break
    }
    assert.ok(ui.endpoint(), ui.log())
    const browser = await chromium.connectOverCDP(ui.endpoint())
    let page
    try {
      const [context] = browser.contexts()
      page = context.pages()[0] ?? (await context.waitForEvent('page'))
      await page.locator('[data-machine=local]').waitFor({ timeout: 15000 })
      assert.ok(info(), '窗口打开后 Host 应可连接')
      if (owned) {
        // 实际创建本地 PTY，验证原生模块、辅助程序和带空格的工作目录。
        await page.evaluate(async (cwd) => {
          const sessionId = 'packaged-pty'
          await window.desk.open({
            machineId: 'local',
            sessionId,
            cwd,
            size: { cols: 80, rows: 24 }
          })
          window.desk.close(sessionId)
        }, cwd)
        assert.equal(await launch().done, 0)
        assert.ok(info(), '重复启动不应关闭原 Host')
      }
    } finally {
      await page?.close().catch(() => {})
      await browser.close()
    }
    assert.equal(await ui.done, 0, ui.log())
    assert.equal(info(), !owned, '仅回收本次脚本启动的 Host')
  }
  try {
    cpSync(output, cwd, { recursive: true, verbatimSymlinks: true })
    mkdirSync(data)
    writeFileSync(join(data, 'settings.txt'), 'public_relays=0\nlan_visible=0\n')
    // 普通文件无法作为数据目录，启动失败时不得打开 Desktop。
    const failed = launch({ ...env, AIDESK_DATA_DIR: join(data, 'settings.txt') })
    assert.notEqual(await failed.done, 0)
    assert.equal(failed.endpoint(), undefined)
    await runUI(true)
    assert.ok(!existsSync(join(data, 'node-ipc.json')))
    const host = spawn(runtime, ['host', '--managed'], { env, stdio: ['pipe', 'pipe', 'ignore'] })
    const done = new Promise((resolve) => host.once('exit', resolve))
    try {
      for (let i = 0; i < 100 && !info(); i++) await delay(100)
      assert.ok(info())
      await runUI(false)
    } finally {
      host.stdin.end()
      await done
    }
    console.log(
      'Packaged AIDesk passed: startup failure, launch, local PTY, duplicate, shutdown, independent Host'
    )
  } finally {
    server.close()
    // Windows 上 Electron 子进程可能稍后才释放工作目录。
    if (!existsSync(join(data, 'node-ipc.json')))
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
    else console.warn('Preserved test directory:', root)
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
