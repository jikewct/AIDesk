import { execFileSync } from 'node:child_process'
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign
} from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
  copyFileSync
} from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'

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
  const test = process.env.AIDESK_INSTALLER_TEST === '1'
  const name = test ? 'AIDeskTest' : 'AIDesk'
  if (!/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version) || version.split('.').some((n) => +n > 65535))
    throw Error('需要三段数字版本号')
  const dir = dirname(bundle)
  const keyFile =
    process.env.AIDESK_UPDATE_KEY || join(homedir(), '.aidesk-build', name + '-release.pem')
  if (!existsSync(keyFile)) {
    if (process.env.AIDESK_UPDATE_KEY || (process.env.CI && !test)) throw Error('缺少发布签名密钥')
    mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 })
    const { privateKey } = generateKeyPairSync('ed25519')
    writeFileSync(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), {
      mode: 0o600,
      flag: 'wx'
    })
    console.warn('首次构建已生成发布私钥，请安全备份，后续发布必须使用同一把密钥：', keyFile)
  }
  const key = createPrivateKey(readFileSync(keyFile))
  if (key.asymmetricKeyType !== 'ed25519') throw Error('需要 Ed25519 发布私钥')
  const work = mkdtempSync(join(dir, '.installer-'))
  const file = name + '-Setup-' + version + '-x64.exe'
  try {
    const config = {
      version,
      publicKey: createPublicKey(key).export({ format: 'pem', type: 'spki' }),
      test
    }
    writeFileSync(join(work, 'release.json'), JSON.stringify(config))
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
    if (test) args.push('/DTEST_BUILD')
    execFileSync(compiler(work), [...args, resolve('deploy/aidesk-desktop/windows/installer.nsi')], {
      stdio: 'inherit'
    })
    const exe = readFileSync(join(work, file))
    const payload = JSON.stringify({
      product: name,
      version,
      file,
      size: exe.length,
      sha256: digest(exe)
    })
    const signature = sign(null, Buffer.from(payload), key).toString('base64')
    copyFileSync(join(work, file), join(dir, file))
    writeFileSync(join(dir, 'latest-win-x64.json'), JSON.stringify({ payload, signature }))
    console.log('Installer:', join(dir, file))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
