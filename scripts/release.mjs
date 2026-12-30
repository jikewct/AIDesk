import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign
} from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export function validateReleaseVersion(version) {
  if (
    typeof version !== 'string' ||
    !/^(0|[1-9]\d{0,4})(\.(0|[1-9]\d{0,4})){2}$/.test(version) ||
    version.split('.').some((n) => Number(n) > 65535)
  )
    throw Error('请指定三段数字版本号，例如 0.1.6，每段不能超过 65535')
  return version
}

export function createRelease(version) {
  validateReleaseVersion(version)
  const test = process.env.AIDESK_INSTALLER_TEST === '1'
  const name = test ? 'AIDeskTest' : 'AIDesk'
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
  const config = {
    version,
    publicKey: createPublicKey(key).export({ format: 'pem', type: 'spki' }),
    test
  }
  // 只将公钥放入应用，私钥留在构建进程。
  function writeManifest(dir, target, file) {
    const bytes = readFileSync(join(dir, file))
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const notes = process.env.AIDESK_RELEASE_NOTES?.trim()
    if (notes && notes.length > 1000) throw Error('更新说明最多 1000 个字符')
    const payload = JSON.stringify({
      product: name,
      version,
      file,
      size: bytes.length,
      sha256,
      notes
    })
    if (Buffer.byteLength(JSON.stringify({ payload })) > 16000) throw Error('更新清单过大')
    const signature = sign(null, Buffer.from(payload), key).toString('base64')
    writeFileSync(join(dir, 'latest-' + target + '.json'), JSON.stringify({ payload, signature }))
    console.log('Installer:', join(dir, file))
  }
  return { name, config, writeManifest }
}
