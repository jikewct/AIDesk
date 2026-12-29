import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

test('background test windows are opt-in and unavailable in packaged apps', (t) => {
  const resourcesPath = mkdtempSync(resolve(tmpdir(), 'aidesk-config-'))
  t.after(() => rmSync(resourcesPath, { recursive: true, force: true }))
  writeFileSync(
    resolve(resourcesPath, process.platform === 'win32' ? 'aidesk-runtime.exe' : 'aidesk-runtime'),
    ''
  )
  const env = { AIDESK_TEST_BACKGROUND: '1' }
  assert.equal(loadDesktopConfig(dev, {}).desktop.testBackground.value, false)
  assert.equal(loadDesktopConfig(dev, env).desktop.testBackground.value, true)
  assert.equal(
    loadDesktopConfig({ ...dev, packaged: true, resourcesPath }, env).desktop.testBackground.value,
    false
  )
})
