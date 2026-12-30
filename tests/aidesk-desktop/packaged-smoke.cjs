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
const output = resolve(
  process.env.AIDESK_DIST_DIR || 'dist',
  (mac ? 'mac-' : 'win-') + process.arch,
  mac ? 'AIDesk.app' : 'AIDesk'
)

function checkMacSigning(app) {
  const targets = [
    ['', 'com.aidesk.desktop'],
    ['Contents/Resources/runtime/aidesk-runtime', 'com.aidesk.runtime'],
    ['Contents/Frameworks/AIDesk Helper.app', 'com.aidesk.desktop.helper'],
    ...['GPU', 'Plugin', 'Renderer'].map((role) => [
      `Contents/Frameworks/AIDesk Helper (${role}).app`,
      'com.aidesk.desktop.helper.' + role.toLowerCase()
    ])
  ]
  let signer
  for (const [path, identifier] of targets) {
    const result = spawnSync('/usr/bin/codesign', ['-dr-', join(app, path)], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const rule = result.stdout + result.stderr
    assert.ok(rule.includes(`identifier "${identifier}"`), rule)
    assert.doesNotMatch(rule, /designated => .*cdhash/i)
    const certificate = rule.match(/certificate leaf = H"([0-9a-f]+)"/i)?.[1]
    if (!path) signer = certificate
    assert.equal(certificate, signer, identifier)
  }
  console.log('Mac signing passed: stable App, Runtime and Helper identities')
}

async function main() {
  if (mac) checkMacSigning(output)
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
  const bundle = mac ? join(cwd, 'AIDesk.app') : cwd
  const runtime = join(
    bundle,
    mac ? 'Contents/Resources/runtime/aidesk-runtime' : 'runtime/aidesk-runtime.exe'
  )
  const executable = join(bundle, mac ? 'Contents/MacOS/AIDesk' : 'AIDesk.exe')
  const info = () =>
    spawnSync(runtime, ['host-info'], { env, timeout: 5000, windowsHide: true }).status === 0
  function launch(envOverride = env, background = false) {
    const portFile = join(root, 'profile', 'DevToolsActivePort')
    rmSync(portFile, { force: true })
    const flags = ['--remote-debugging-port=0', '--user-data-dir=' + join(root, 'profile')]
    if (background) flags.push('--background')
    const child = spawn(executable, flags, { cwd, env: envOverride, timeout: 65000 })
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
      pid: child.pid,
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
  const appCommand = (...args) => {
    const result = spawnSync(executable, ['--user-data-dir=' + join(root, 'profile'), ...args], {
      cwd,
      env,
      timeout: 10000
    })
    assert.equal(result.status, 0, String(result.stderr))
  }
  async function runUI(owned) {
    const ui = launch(env, owned)
    const windowCommand = (expression) => {
      const result = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-Command', '(Get-Process -Id ' + ui.pid + ').' + expression],
        { encoding: 'utf8', windowsHide: true }
      )
      assert.equal(result.status, 0, result.stderr)
      return result.stdout.trim()
    }
    for (let i = 0; i < 400 && !ui.endpoint(); i++) {
      if (await Promise.race([ui.done.then(() => true), delay(100, false)])) break
    }
    assert.ok(ui.endpoint(), ui.log())
    if (owned) {
      for (let i = 0; i < 150 && !info(); i++) await delay(100)
      assert.ok(info(), '登录启动应在后台拉起 Host')
      if (!mac) assert.equal(windowCommand('MainWindowHandle'), '0')
      appCommand()
    }
    const browser = await chromium.connectOverCDP(ui.endpoint())
    let page
    try {
      const [context] = browser.contexts()
      page = context.pages()[0] ?? (await context.waitForEvent('page'))
      await page.locator('[data-machine=local]').waitFor({ timeout: 15000 })
      assert.ok(info(), '窗口打开后 Host 应可连接')
      if (mac) {
        // 以 Host 的实际权限为准，测试不操作系统授权开关。
        const result = spawnSync(runtime, ['host-info'], { env, encoding: 'utf8', timeout: 5000 })
        assert.equal(result.status, 0, result.stderr)
        const { screen, input } = JSON.parse(result.stdout).mac_permissions
        assert.equal(typeof screen, 'boolean')
        assert.equal(typeof input, 'boolean')
        const status = await page.evaluate(() => window.desk.macPermissions('status'))
        assert.deepEqual(status, { screen, input, owned })
        const hint = page.locator('.mac-control-access')
        await hint.waitFor({ state: screen && input ? 'hidden' : 'visible', timeout: 5000 })
        if (!input) assert.match(await hint.innerText(), /辅助功能/)
        if (!screen) assert.match(await hint.innerText(), /屏幕录制/)
        console.log('Host and permission UI match', status)
      }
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
        if (mac && !process.env.CI) {
          await page.waitForFunction(
            () => document.visibilityState === 'visible' && document.hasFocus()
          )
          // 按 PID 操作副屏测试窗口的原生关闭按钮，不触及用户已有窗口。
          const closed = spawnSync(
            '/usr/bin/osascript',
            [
              '-e',
              `tell application "System Events" to tell (first process whose unix id is ${ui.pid}) to click (first button of window 1 whose subrole is "AXCloseButton")`
            ],
            { encoding: 'utf8', timeout: 5000 }
          )
          assert.equal(closed.status, 0, closed.stderr)
          await delay(500)
          const visible = () =>
            spawnSync(
              '/usr/bin/swift',
              [
                '-e',
                `import Cocoa
          let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly,kCGNullWindowID) as! [[String:Any]]
          print(windows.filter { $0["kCGWindowOwnerPID"] as? Int == ${ui.pid} && $0["kCGWindowLayer"] as? Int == 0 }.count)`
              ],
              { encoding: 'utf8' }
            ).stdout.trim()
          assert.equal(visible(), '0', '点击关闭后主窗口仍然可见')
          assert.ok(info(), '关闭主窗口后 Host 应继续运行')
          appCommand()
          await delay(700)
          assert.equal(visible(), '1', '再次启动应恢复窗口')
          await page.waitForFunction(
            () => document.visibilityState === 'visible' && document.hasFocus()
          )
        } else if (!mac) {
          assert.equal(windowCommand('CloseMainWindow()'), 'True')
          await delay(600)
          assert.equal(windowCommand('MainWindowHandle'), '0')
          assert.ok(info(), '关闭窗口后 Host 应继续运行')
          appCommand()
          await delay(600)
          assert.match(windowCommand('MainWindowHandle'), /^[1-9]\d*$/)
        } else appCommand()
        const previous = readFileSync(join(data, 'node-ipc.json'), 'utf8')
        const stopped = spawnSync(runtime, ['host-stop'], {
          env,
          windowsHide: true,
          timeout: 35000
        })
        assert.equal(stopped.status, 0)
        for (let i = 0; i < 150 && !info(); i++) await delay(100)
        assert.ok(info(), '后台 Host 应自动恢复')
        assert.notEqual(readFileSync(join(data, 'node-ipc.json'), 'utf8'), previous)
        assert.ok(info(), '重复启动不应关闭原 Host')
      }
    } finally {
      appCommand('--quit')
      await browser.close()
      await ui.done
    }
    assert.equal(await ui.done, 0, ui.log())
    assert.equal(info(), !owned, '仅回收桌面端启动的 Host')
  }
  try {
    cpSync(output, bundle, { recursive: true, verbatimSymlinks: true })
    mkdirSync(data)
    writeFileSync(join(data, 'settings.txt'), 'public_relays=0\nlan_visible=0\n')
    await runUI(true)
    // 使用真实打包版，验证普通启动保留托盘，显式接管按顺序退出托盘与 Host。
    const { runDev } = await import('../../aidesk-desktop/scripts/dev.mjs')
    const devEnv = { ...env, AIDESK_RUNTIME_BIN: runtime }
    const tray = launch()
    try {
      for (let i = 0; i < 150 && !info(); i++) await delay(100)
      assert.ok(info(), tray.log())
      const identity = readFileSync(join(data, 'device.key'))
      await assert.rejects(runDev(devEnv, false), /--restart-host/)
      assert.ok(info())
      await runDev(devEnv, true, ['-e', `
        const assert = require('node:assert/strict')
        assert.throws(() => process.kill(${tray.pid}, 0), { code: 'ESRCH' })
        assert.ok(require('node:fs').existsSync(require('node:path').join(process.env.AIDESK_DATA_DIR, 'node-ipc.json')))
      `])
      assert.equal(await tray.done, 0, tray.log())
      assert.deepEqual(readFileSync(join(data, 'device.key')), identity)
      assert.ok(!info(), '开发会话结束后安装版不应自动重启')
      console.log('Packaged tray takeover passed')
    } finally {
      if (await Promise.race([tray.done.then(() => false), delay(100, true)])) appCommand('--quit')
      await tray.done
    }
    assert.ok(!existsSync(join(data, 'node-ipc.json')))
    const host = spawn(runtime, ['host', '--managed'], {
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore']
    })
    const done = new Promise((resolve) => host.once('exit', resolve))
    try {
      for (let i = 0; i < 100 && !info(); i++) await delay(100)
      assert.ok(info())
      await runUI(false)
    } finally {
      host.stdin.end()
      await done
    }
    console.log('Packaged AIDesk passed: launch, local PTY, duplicate, shutdown, independent Host')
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
