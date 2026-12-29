const { _electron } = require('playwright-core')
const assert = require('node:assert/strict')

// 所有桌面测试共用后台启动入口；页面焦点由 CDP 模拟，不激活系统窗口。
async function launchElectron(options) {
  const background =
    process.platform === 'darwin'
      ? await require('./macos-background.cjs').prepareBackgroundApp(
          options.executablePath ?? require('electron')
        )
      : undefined
  let app
  try {
    // 自定义可执行文件时 Playwright 不会自动加载 loader，需要显式保留它。
    const loader = require('node:path').join(
      require.resolve('playwright-core/package.json'),
      '..',
      'lib/server/electron/loader.js'
    )
    app = await _electron.launch({
      ...options,
      ...(background
        ? {
            executablePath: background.executablePath,
            args: ['-r', loader, ...(options.args ?? [])]
          }
        : {}),
      env: { ...(options.env ?? process.env), AIDESK_TEST_BACKGROUND: '1' }
    })
    const page = await app.firstWindow()
    await background?.verify(app.process().pid)
    const state = await app.evaluate(({ app, BrowserWindow }) => {
      globalThis.__backgroundViolations = []
      app.on('browser-window-focus', () =>
        globalThis.__backgroundViolations.push('focus')
      )
      app.on('did-become-active', () =>
        globalThis.__backgroundViolations.push('activate')
      )
      app.on('browser-window-created', (_, win) => {
        win.on('show', () => globalThis.__backgroundViolations.push('show'))
      })
      for (const win of BrowserWindow.getAllWindows()) {
        win.on('show', () => globalThis.__backgroundViolations.push('show'))
      }
      return BrowserWindow.getAllWindows().map((win) => ({
        visible: win.isVisible(),
        focused: win.isFocused(),
        focusable: win.isFocusable()
      }))
    })
    assert.ok(state.length > 0, '后台测试必须创建真实窗口')
    for (const win of state)
      assert.deepEqual(win, {
        visible: false,
        focused: false,
        focusable: false
      })
    const session = await app.context().newCDPSession(page)
    await session.send('Emulation.setFocusEmulationEnabled', { enabled: true })
    const close = app.close.bind(app)
    app.close = async () => {
      try {
        const violations = await app.evaluate(
          () => globalThis.__backgroundViolations
        )
        assert.deepEqual(
          violations,
          [],
          '后台测试不应显示窗口或获取系统窗口焦点'
        )
      } finally {
        try {
          await close()
        } finally {
          await background?.finish()
        }
      }
    }
    return app
  } catch (error) {
    try {
      await app?.close()
    } finally {
      await background?.finish()
    }
    throw error
  }
}

module.exports = { launchElectron }
