import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { compact, diagnostics, loadDesktopConfig } from '../src/main/config'

const dev = { packaged: false, resourcesPath: '.', appPath: '.' }

test('Desktop freezes managed startup inputs, including the per-module log level', () => {
  const env = {
    AIDESK_RUNTIME_BIN: 'test-runtime',
    AIDESK_SERVER_URL: 'https://example.com',
    AIDESK_DATA_DIR: '~/workspace',
    AIDESK_MANAGED_HOST: '1',
    AIDESK_ELECTRON_PROFILE: 'dev-profile',
    RUST_LOG: 'warn,aidesk_desktop=debug'
  }
  const cfg = loadDesktopConfig(dev, env)
  env.AIDESK_RUNTIME_BIN = 'changed'
  env.AIDESK_MANAGED_HOST = '0'
  assert.ok(Object.isFrozen(cfg) && Object.isFrozen(cfg.host.runtimeBin))
  const report = diagnostics(cfg, 'dev-profile', () => 'digest')
  assert.deepEqual(report.host.runtime_bin_id, { value: 'digest', from: 'env' })
  assert.deepEqual(report.logging.level, { value: 'debug', from: 'env' })
  assert.ok(!JSON.stringify(report).includes('dev-profile'))
  assert.match(compact(report), /\[logging\][\s\S]*debug  \[env\]/)
  assert.equal(cfg.host.runtimeBin.value, 'test-runtime')
  assert.equal(cfg.host.dataDir.value, resolve(homedir(), 'workspace'))
  assert.equal(cfg.logging.level.value, 'debug')
  assert.equal(cfg.host.autoStart.value, false)
  assert.equal(cfg.desktop.profile.value, 'dev-profile')
  assert.equal(cfg.server.url.value, 'https://example.com')
  assert.equal(loadDesktopConfig(dev, env).host.autoStart.value, true)
})

test('Desktop defers unspecified account server to Host and rejects credentials', () => {
  const defaults = loadDesktopConfig(dev, {})
  assert.equal(defaults.server.url.value, undefined)
  assert.equal(defaults.logging.level.value, 'info')
  assert.equal(defaults.host.dataDir.from, 'builtin')
  assert.throws(
    () => loadDesktopConfig(dev, { AIDESK_SERVER_URL: 'https://user:pass@host' }),
    /Invalid AIDESK_SERVER_URL/
  )
})

test('packaged desktop resolves the bundled runtime and platform lifecycle and supports secondary display tests', (t) => {
  const root = mkdtempSync(resolve(tmpdir(), 'aidesk-config-'))
  const resourcesPath = resolve(
    root,
    process.platform === 'darwin'
      ? 'AIDesk.app/Contents/Resources'
      : process.platform === 'win32'
        ? 'resources'
        : 'desktop/resources'
  )
  const binary = resolve(
    process.platform === 'darwin' ? resourcesPath : root,
    'runtime',
    process.platform === 'win32' ? 'aidesk-runtime.exe' : 'aidesk-runtime'
  )
  mkdirSync(resolve(binary, '..'), { recursive: true })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const app = { ...dev, packaged: true, resourcesPath }
  assert.throws(() => loadDesktopConfig(app, {}), /缺少 Runtime/)
  writeFileSync(binary, '')
  const cfg = loadDesktopConfig(app, { AIDESK_RUNTIME_BIN: 'ignored', AIDESK_MANAGED_HOST: '0' })
  assert.equal(cfg.host.runtimeBin.value, binary)
  assert.equal(cfg.host.autoStart.value, true)
  const env = { AIDESK_TEST_SECONDARY_DISPLAY: '1' }
  assert.equal(loadDesktopConfig(dev, {}).desktop.testSecondaryDisplay.value, false)
  assert.equal(loadDesktopConfig(dev, env).desktop.testSecondaryDisplay.value, true)
  assert.equal(
    loadDesktopConfig({ ...dev, packaged: true, resourcesPath }, env).desktop.testSecondaryDisplay
      .value,
    true
  )
})

test('Windows installs share a stable Runtime across versions and isolate test builds', (t) => {
  const root = mkdtempSync(resolve(tmpdir(), 'aidesk-runtime-path-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const windowsProduct of ['AIDesk', 'AIDeskTest'] as const) {
    const binary = resolve(root, windowsProduct + '-Runtime', 'aidesk-runtime.exe')
    mkdirSync(resolve(binary, '..'))
    writeFileSync(binary, '')
    for (const suffix of ['0.1.3', '0.1.4_2']) {
      const resourcesPath = resolve(root, windowsProduct + '_' + suffix, 'resources')
      const app = { ...dev, packaged: true, resourcesPath, windowsProduct }
      assert.equal(loadDesktopConfig(app, {}).host.runtimeBin.value, binary)
    }
  }
})
