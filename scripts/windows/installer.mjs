import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
  copyFileSync
} from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { createRequire } from 'node:module'
import { createRelease } from '../release.mjs'

const require = createRequire(import.meta.url)
const archiveHash = '9877df902530f96357d13a7a31ae2b9df67f48b11ffc9a1700a7c961574ec5fa'
const digest = (data) => createHash('sha256').update(data).digest('hex')
function compiler(work) {
  const cache = join(process.env.LOCALAPPDATA, 'AIDeskBuild', 'nsis-3.0.4.1')
  mkdirSync(cache, { recursive: true })
  const archive = join(cache, 'nsis.7z')
  if (!existsSync(archive) || digest(readFileSync(archive)) !== archiveHash) {
    execFileSync(
      'curl.exe',
      [
        '-fL',
        '--retry',
        '2',
        '-o',
        archive,
        'https://github.com/electron-userland/electron-builder-binaries/releases/download/nsis-3.0.4.1/nsis-3.0.4.1.7z'
      ],
      { stdio: 'inherit' }
    )
  }
  if (digest(readFileSync(archive)) !== archiveHash) throw Error('NSIS 工具包校验失败')
  execFileSync(require('7zip-bin').path7za, ['x', '-y', archive, '-o' + work], { stdio: 'ignore' })
  return join(work, 'Bin', 'makensis.exe')
}

export function buildInstaller(bundle, version) {
  const { name, config, writeManifest } = createRelease(version)
  const dir = dirname(bundle)
  const work = mkdtempSync(join(dir, '.installer-'))
  const file = name + '-Setup-' + version + '-x64.exe'
  try {
    // 安装器解压后由试运行的客户端按原始字节核对整个应用目录。
    const files = readdirSync(bundle, { recursive: true, encoding: 'utf8' })
      .filter((file) => statSync(join(bundle, file)).isFile())
      .map((file) => ({ file, sha256: digest(readFileSync(join(bundle, file))) }))
    writeFileSync(join(work, 'release.json'), JSON.stringify({ ...config, files }))
    const args = [
      '/V2',
      '/INPUTCHARSET',
      'UTF8',
      '/DRUNTIME_HASH=' + digest(readFileSync(join(bundle, 'runtime', 'aidesk-runtime.exe'))),
      '/DPRODUCT=' + name,
      '/DVERSION=' + version,
      '/DBUNDLE=' + bundle,
      '/DWORK=' + work,
      '/DOUTPUT=' + join(work, file)
    ]
    if (config.test) args.push('/DTEST_BUILD')
    execFileSync(
      compiler(work),
      [...args, resolve('deploy/aidesk-desktop/windows/installer.nsi')],
      {
        stdio: 'inherit'
      }
    )
    copyFileSync(join(work, file), join(dir, file))
    writeManifest(dir, 'win-x64', file)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
