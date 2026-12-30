import { packager } from '@electron/packager'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { validateReleaseVersion } from './release.mjs'
import { prepareMacApp, buildDmg } from './macos/installer.mjs'
import { createRequire } from 'node:module'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  createReadStream,
  readdirSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const require = createRequire(new URL('../aidesk-desktop/package.json', import.meta.url))
const mac = process.platform === 'darwin'
const arch = process.arch

// npm 安装和打包可能使用不同镜像。只复用与当前 Electron 校验清单一致的缓存。
async function cachedElectronZip(version, checksums) {
  const cache =
    process.env.electron_config_cache ||
    (mac
      ? join(homedir(), 'Library/Caches/electron')
      : join(process.env.LOCALAPPDATA || join(homedir(), 'AppData/Local'), 'electron/Cache'))
  if (!existsSync(cache)) return
  const name = `electron-v${version}-${process.platform}-${arch}.zip`
  for (const dir of readdirSync(cache)) {
    const file = join(cache, dir, name)
    if (!existsSync(file)) continue
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    if (hash.digest('hex') === checksums[name]) return dirname(file)
  }
}

// 仅携带目标平台的 PTY 二进制和 JS，SDK 已由 electron-vite 打入主进程。
function stagePty(app) {
  const source = dirname(require.resolve('node-pty/package.json'))
  const dest = join(app, 'node_modules/node-pty')
  const native = 'prebuilds/' + process.platform + '-' + arch
  mkdirSync(dest, { recursive: true })
  for (const part of ['package.json', 'LICENSE', 'lib', native])
    cpSync(join(source, part), join(dest, part), {
      recursive: true,
      filter: (file) => !/\.(pdb|map|test\.js)$/.test(file)
    })
  if (mac) chmodSync(join(dest, native, 'spawn-helper'), 0o755)
}

export async function packageDesktop(runtime, buildUI, installer = false) {
  const output = resolve(process.env.AIDESK_DIST_DIR || 'dist', (mac ? 'mac-' : 'win-') + arch)
  mkdirSync(output, { recursive: true })
  const work = mkdtempSync(join(output, '.build-'))
  const app = join(work, 'app')
  const bundle = join(work, mac ? 'AIDesk.app' : 'AIDesk')
  try {
    await buildUI(join(app, 'out'))
    const { name, productName, version: defaultVersion, main } = require('./package.json')
    const version = validateReleaseVersion(process.env.AIDESK_RELEASE_VERSION ?? defaultVersion)
    writeFileSync(join(app, 'package.json'), JSON.stringify({ name, productName, version, main }))
    stagePty(app)
    const electronVersion = require('electron/package.json').version
    const checksums = require('electron/checksums.json')
    const [desktop] = await packager({
      dir: app,
      name: productName,
      appVersion: version,
      buildVersion: version,
      win32metadata: mac ? undefined : { CompanyName: productName },
      icon: resolve('aidesk-desktop/assets/AIDesk.' + (mac ? 'icns' : 'ico')),
      out: join(work, 'packaged'),
      appBundleId: 'com.aidesk.desktop',
      electronVersion,
      electronZipDir: await cachedElectronZip(electronVersion, checksums),
      download: { checksums },
      asar: { unpackDir: 'node_modules/node-pty' },
      prune: false
    })
    renameSync(mac ? join(desktop, 'AIDesk.app') : desktop, bundle)
    const resources = mac ? join(bundle, 'Contents/Resources') : bundle
    mkdirSync(join(resources, 'runtime'), { recursive: true })
    copyFileSync(runtime, join(resources, 'runtime', mac ? 'aidesk-runtime' : 'aidesk-runtime.exe'))
    const entry = mac ? 'Contents/MacOS/AIDesk' : 'AIDesk.exe'
    if (mac) {
      const release = await prepareMacApp(bundle, version, installer)
      if (release) buildDmg(bundle, output, release)
    } else {
      for (const script of ['Install-Service.cmd', 'Uninstall-Service.cmd'])
        copyFileSync(join('deploy/aidesk-desktop/windows', script), join(bundle, script))
    }
    // 完成构建后再替换上次的输出，避免开发环境和发布包共用 out。
    const dest = join(output, mac ? 'AIDesk.app' : 'AIDesk')
    if (existsSync(dest)) {
      const oldWindowsBundle =
        !mac &&
        existsSync(join(dest, 'AIDesk.bat')) &&
        existsSync(join(dest, 'desktop', 'AIDesk.exe'))
      if (!existsSync(join(dest, entry)) && !oldWindowsBundle)
        throw Error('目标目录包含未知内容：' + dest)
      renameSync(dest, join(work, 'previous'))
    }
    try {
      renameSync(bundle, dest)
    } catch (error) {
      if (existsSync(join(work, 'previous'))) renameSync(join(work, 'previous'), dest)
      throw error
    }
    console.log('AIDesk:', mac ? dest : join(dest, entry))
    return { path: dest, version }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
