import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const name = 'AIDesk Local Code Signing'
const security = (...args) => execFileSync('/usr/bin/security', args, { encoding: 'utf8' })

function lookup() {
  // 自签名证书不需要加入系统信任根，按指纹选取用户钥匙串中的签名身份。
  const identities = security('find-identity', '-p', 'codesigning').split(
    'Valid identities only'
  )[0]
  const matches = identities.split('\n').filter((line) => line.includes('"' + name + '"'))
  if (matches.length > 1) throw Error('找到多个 AIDesk 签名身份，请检查钥匙串')
  if (!matches.length) return
  const fingerprint = matches[0].match(/\b[A-F0-9]{40}\b/i)?.[0]
  if (!fingerprint || /EXPIRED|REVOKED|NOT_VALID_YET/.test(matches[0]))
    throw Error('AIDesk 签名身份无效，请检查钥匙串')
  return fingerprint
}

export function localSigningIdentity(installer) {
  const existing = lookup()
  if (existing) return existing
  if (installer && process.env.CI && process.env.AIDESK_INSTALLER_TEST !== '1')
    throw Error('正式发布需导入固定的 Mac 签名身份')
  const keychain = security('default-keychain', '-d', 'user').trim().replace(/^"|"$/g, '')
  const dir = mkdtempSync(join(tmpdir(), 'aidesk-sign-'))
  try {
    const password = randomBytes(32).toString('hex')
    const openssl = (...args) =>
      execFileSync('/usr/bin/openssl', args, {
        cwd: dir,
        input: (password + '\n').repeat(2),
        stdio: ['pipe', 'pipe', 'pipe']
      })
    writeFileSync(
      join(dir, 'cert.cnf'),
      `[req]
prompt=no
distinguished_name=subject
x509_extensions=extensions
[subject]
CN=${name}
[extensions]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
`
    )
    // 临时私钥和导入文件均加密，只允许 codesign 直接使用导入的密钥。
    openssl(
      'req',
      '-new',
      '-x509',
      '-newkey',
      'rsa:3072',
      '-sha256',
      '-days',
      '3650',
      '-config',
      'cert.cnf',
      '-keyout',
      'key.pem',
      '-out',
      'cert.pem',
      '-passout',
      'stdin'
    )
    openssl(
      'pkcs12',
      '-export',
      '-in',
      'cert.pem',
      '-inkey',
      'key.pem',
      '-out',
      'sign.p12',
      '-passin',
      'stdin',
      '-passout',
      'stdin'
    )
    try {
      security(
        'import',
        join(dir, 'sign.p12'),
        '-k',
        keychain,
        '-P',
        password,
        '-T',
        '/usr/bin/codesign'
      )
    } catch {
      // 不把带有一次性密码的命令行写入构建日志。
      throw Error('导入 AIDesk 签名身份失败，请检查用户钥匙串是否已解锁')
    }
    const fingerprint = lookup()
    if (!fingerprint) throw Error('未找到刚导入的 AIDesk 签名身份')
    return fingerprint
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
