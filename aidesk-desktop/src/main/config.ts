import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'

export const levels = ['off', 'error', 'warn', 'info', 'debug', 'trace'] as const
export type LogLevel = (typeof levels)[number]
export const rotation = Object.freeze({ archives: 7, segment: 25 * 1024 * 1024, days: 7 })

export function logLevel(filter?: string): LogLevel {
  const filters =
    filter
      ?.toLowerCase()
      .split(',')
      .map((s) => s.trim()) ?? []
  const level =
    filters.findLast((f) => f.startsWith('aidesk_desktop='))?.split('=')[1] ??
    filters.findLast((f) => levels.some((level) => level === f))
  return levels.find((item) => item === level) ?? 'info'
}

type ConfigSource =
  'env' | 'builtin' | 'host' | 'electron' | 'packaged' | 'debug' | 'release' | 'path'
export type ConfigValue<T> = Readonly<{ value: T; from: ConfigSource }>
export type ConfigGroup = Record<string, ConfigValue<string | boolean | number | null>>

function setting<T>(value: T, from: ConfigSource): ConfigValue<T> {
  return Object.freeze({ value, from })
}

type Installation = {
  packaged: boolean
  appPath: string
  resourcesPath: string
  windowsProduct?: 'AIDesk' | 'AIDeskTest'
}

function binary(app: Installation, env: NodeJS.ProcessEnv) {
  const name = process.platform === 'win32' ? 'aidesk-runtime.exe' : 'aidesk-runtime'
  if (app.packaged) {
    // Windows 安装版使用固定路径，便携版和开发版不共用安装版的 Runtime。
    const path = app.windowsProduct
      ? resolve(app.resourcesPath, '../..', app.windowsProduct + '-Runtime', 'aidesk-runtime.exe')
      : resolve(
          app.resourcesPath,
          process.platform === 'darwin' ? '.' : process.platform === 'win32' ? '..' : '../..',
          'runtime',
          name
        )
    if (!existsSync(path)) throw Error('缺少 Runtime 程序：' + path)
    return setting(path, 'packaged')
  }
  if (env.AIDESK_RUNTIME_BIN) return setting(env.AIDESK_RUNTIME_BIN, 'env')
  for (const build of ['debug', 'release'] as const) {
    const path = resolve(app.appPath, '../target', build, name)
    if (existsSync(path)) return setting(path, build)
  }
  return setting(name, 'path')
}

export function loadDesktopConfig(app: Installation, env: NodeJS.ProcessEnv) {
  const dev = !app.packaged
  const managed = !app.packaged && env.AIDESK_MANAGED_HOST === '1'
  const server = env.AIDESK_SERVER_URL || undefined
  if (server) {
    const url = URL.parse(server)
    if (
      !url ||
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/'
    )
      throw Error('Invalid AIDESK_SERVER_URL')
  }
  const dir = env.AIDESK_DATA_DIR || '~/.aidesk/aidesk'
  const profile = dev ? env.AIDESK_ELECTRON_PROFILE || undefined : undefined
  const renderer = dev ? env.ELECTRON_RENDERER_URL || undefined : undefined
  const modeSource = dev && env.AIDESK_MANAGED_HOST !== undefined ? 'env' : 'builtin'
  return Object.freeze({
    host: Object.freeze({
      runtimeBin: binary(app, env),
      dataDir: setting(
        resolve(dir.replace(/^~(?=[/\\]|$)/, () => homedir())),
        env.AIDESK_DATA_DIR ? 'env' : 'builtin'
      ),
      managed: setting(managed, modeSource),
      autoStart: setting(!managed, modeSource)
    }),
    server: Object.freeze({ url: setting(server, server ? 'env' : 'host') }),
    desktop: Object.freeze({
      profile: setting(profile, profile ? 'env' : 'electron'),
      renderer: setting(renderer, renderer ? 'env' : 'builtin'),
      testSecondaryDisplay: setting(
        env.AIDESK_TEST_SECONDARY_DISPLAY === '1',
        env.AIDESK_TEST_SECONDARY_DISPLAY !== undefined ? 'env' : 'builtin'
      )
    }),
    logging: Object.freeze({
      level: setting(logLevel(env.RUST_LOG), env.RUST_LOG ? 'env' : 'builtin'),
      max_file_bytes: setting(rotation.segment, 'builtin'),
      retention_days: setting(rotation.days, 'builtin'),
      archives: setting(rotation.archives, 'builtin')
    })
  })
}
export type DesktopConfig = ReturnType<typeof loadDesktopConfig>

// Project only safe fields. Paths, credentials and the renderer URL stay out of both sinks.
export function diagnostics(
  config: DesktopConfig,
  profile: string,
  id: (s: string) => string | undefined
) {
  const { host, server, desktop, logging } = config
  return {
    host: {
      data_dir_id: setting(id(host.dataDir.value) ?? null, host.dataDir.from),
      runtime_bin_id: setting(id(host.runtimeBin.value) ?? null, host.runtimeBin.from),
      managed: host.managed,
      auto_start: host.autoStart
    },
    server: {
      url: setting(server.url.value ? new URL(server.url.value).origin : null, server.url.from)
    },
    desktop: {
      profile_id: setting(id(profile) ?? null, desktop.profile.from),
      renderer: setting(desktop.renderer.value ? 'dev' : 'file', desktop.renderer.from),
      test_secondary_display: desktop.testSecondaryDisplay
    },
    logging
  } satisfies Record<string, ConfigGroup>
}

export function compact(summary: Record<string, ConfigGroup>) {
  const lines = ['Desktop configuration']
  for (const [group, entries] of Object.entries(summary)) {
    lines.push('[' + group + ']')
    for (const [key, { value, from }] of Object.entries(entries))
      lines.push('  ' + key.padEnd(20) + String(value) + '  [' + from + ']')
  }
  return lines.join('\n')
}
