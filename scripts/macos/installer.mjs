import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { localSigningIdentity } from './local-signing.mjs'
import { createRelease } from '../release.mjs'

const identity = process.env.AIDESK_MAC_IDENTITY
const profile = process.env.AIDESK_MAC_NOTARY_PROFILE
const run = (command, ...args) => execFileSync(command, args, { stdio: 'inherit' })

function notarize(file) {
  run('xcrun', 'notarytool', 'submit', file, '--keychain-profile', profile, '--wait')
}

export async function prepareMacApp(app, version, installer) {
  if (profile && !identity) throw Error('Apple 公证需要 Developer ID Application 签名')
  const resources = join(app, 'Contents/Resources')
  const runtime = join(resources, 'runtime/aidesk-runtime')
  chmodSync(runtime, 0o755)
  const release = installer ? createRelease(version) : undefined
  if (release) writeFileSync(join(resources, 'aidesk-release.json'), JSON.stringify(release.config))
  // 先签嵌套二进制，最后封存整个应用以及更新公钥。
  // Electron Packager 默认给不同角色的 Helper 使用同一个标识。
  for (const role of ['GPU', 'Plugin', 'Renderer']) {
    const plist = join(
      app,
      'Contents/Frameworks',
      `AIDesk Helper (${role}).app/Contents/Info.plist`
    )
    run(
      '/usr/bin/plutil',
      '-replace',
      'CFBundleIdentifier',
      '-string',
      'com.aidesk.desktop.helper.' + role.toLowerCase(),
      plist
    )
  }
  const { sign } = await import('@electron/osx-sign')
  const signingIdentity = identity || localSigningIdentity(installer)
  if (!identity) console.warn('使用本机固定自签名，未进行 Apple 公证', signingIdentity)
  await sign({
    app,
    identity: signingIdentity,
    identityValidation: Boolean(identity),
    binaries: [runtime],
    // 语言资源由框架封存，不作为可执行文件逐个签名。
    ignore: (file) => file.endsWith('.pak'),
    preAutoEntitlements: false,
    optionsForFile: (file) => ({
      hardenedRuntime: Boolean(identity),
      timestamp: identity ? undefined : 'none',
      additionalArguments: file === runtime ? ['--identifier', 'com.aidesk.runtime'] : []
    })
  })
  run('codesign', '--verify', '--deep', '--strict', app)
  if (profile) {
    const archive = app + '.zip'
    run('ditto', '-c', '-k', '--keepParent', app, archive)
    notarize(archive)
    run('xcrun', 'stapler', 'staple', app)
  }
  return release
}

export function buildDmg(app, output, release) {
  const target = 'mac-' + process.arch
  const file = release.name + '-' + release.config.version + '-' + target + '.dmg'
  const work = mkdtempSync(join(output, '.dmg-'))
  const image = join(work, file)
  const source = join(work, 'source')
  try {
    run('ditto', app, join(source, 'AIDesk.app'))
    symlinkSync('/Applications', join(source, 'Applications'))
    run(
      'hdiutil',
      'create',
      '-volname',
      release.name,
      '-srcfolder',
      source,
      '-fs',
      'HFS+',
      '-format',
      'UDZO',
      image
    )
    if (identity) run('codesign', '--timestamp', '--sign', identity, image)
    if (profile) {
      notarize(image)
      run('xcrun', 'stapler', 'staple', image)
    }
    run('hdiutil', 'verify', image)
    renameSync(image, join(output, file))
    release.writeManifest(output, target, file)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
