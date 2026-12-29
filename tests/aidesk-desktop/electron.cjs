const { _electron } = require('playwright-core')
const assert = require('node:assert/strict')

async function launchElectron(options) {
  const app = await _electron.launch({
    ...options,
    env: { ...(options.env ?? process.env), AIDESK_TEST_SECONDARY_DISPLAY: '1' }
  })
  try {
    await app.firstWindow()
    const state = await app.evaluate(({ BrowserWindow, screen }) => {
      const [win] = BrowserWindow.getAllWindows()
      const primary = screen.getPrimaryDisplay().id
      const secondary = screen.getAllDisplays().find((display) => display.id !== primary)
      return {
        visible: win.isVisible(),
        focusable: win.isFocusable(),
        display: screen.getDisplayMatching(win.getBounds()).id,
        secondary: secondary?.id
      }
    })
    assert.ok(state.visible && state.focusable, '测试窗口应当可见且能获得焦点')
    if (state.secondary !== undefined)
      assert.equal(state.display, state.secondary, '测试窗口应位于副屏')
    return app
  } catch (error) {
    await app.close()
    throw error
  }
}

module.exports = { launchElectron }
