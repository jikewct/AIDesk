import { createHash, verify } from 'node:crypto'
import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

export const releaseTarget = process.platform === 'darwin' ? 'mac-' + process.arch : 'win-x64'
export type Release = { version: string; publicKey: string; test: boolean }
export function installedRelease(resources: string): Release | undefined {
  const file = join(resources, 'aidesk-release.json')
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'))
}

function versionNumber(version: string) {
  if (typeof version !== 'string' || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version))
    throw Error('版本号无效')
  return version.split('.').reduce((n, part) => {
    if (+part > 65535) throw Error('版本号无效')
    return n * 65536 + Number(part)
  }, 0)
}

export function readManifest(current: Release, text: string, target = releaseTarget) {
  const { payload, signature } = JSON.parse(text)
  if (
    typeof payload !== 'string' ||
    !verify(null, Buffer.from(payload), current.publicKey, Buffer.from(signature, 'base64'))
  )
    throw Error('发布签名无效')
  const { product, version, file, size, sha256 } = JSON.parse(payload)
  if (
    product !== (current.test ? 'AIDeskTest' : 'AIDesk') ||
    file !==
      (target === 'win-x64'
        ? product + '-Setup-' + version + '-x64.exe'
        : product + '-' + version + '-' + target + '.dmg') ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > 1024 ** 3 ||
    !/^[a-f0-9]{64}$/.test(sha256)
  )
    throw Error('更新清单无效')
  if (versionNumber(version) <= versionNumber(current.version)) return
  return { version, file, size, sha256 }
}

export async function verifyDownload(update: { path: string; size: number; sha256: string }) {
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(update.path)) {
    size += chunk.length
    hash.update(chunk)
  }
  if (size !== update.size || hash.digest('hex') !== update.sha256) throw Error('安装包校验失败')
}

// 测试版只访问回环地址，正式版固定使用 GitHub 的稳定版发布页。
export async function downloadUpdate(
  current: Release,
  directory: string,
  local = process.env.AIDESK_TEST_FEED
) {
  if (current.test && (!local || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(local)))
    throw Error('需要本地测试源')
  const base = current.test ? local! : 'https://github.com/jikewct/AIDesk/releases/'
  async function request(path: string, timeout: number) {
    const response = await fetch(base + path, {
      signal: AbortSignal.timeout(timeout),
      redirect: current.test ? 'error' : 'follow'
    })
    if (!response.ok || !response.body || (!current.test && !response.url.startsWith('https:')))
      throw Error('无法获取更新')
    return response.body
  }
  let manifest = ''
  for await (const bytes of await request(
    'latest/download/latest-' + releaseTarget + '.json',
    20000
  )) {
    manifest += Buffer.from(bytes).toString()
    if (manifest.length > 16384) throw Error('更新清单过大')
  }
  const release = readManifest(current, manifest)
  if (!release) return
  await mkdir(directory, { recursive: true })
  const update = { ...release, path: join(directory, release.file) }
  if (existsSync(update.path)) {
    try {
      await verifyDownload(update)
      return update
    } catch {
      await rm(update.path)
    }
  }
  const partial = update.path + '.part'
  await rm(partial, { force: true })
  try {
    const output = await open(partial, 'wx')
    try {
      let size = 0
      for await (const bytes of await request(
        'download/v' + release.version + '/' + release.file,
        600000
      )) {
        size += bytes.length
        if (size > release.size) throw Error('安装包过大')
        await output.writeFile(bytes)
      }
    } finally {
      await output.close()
    }
    await verifyDownload({ ...release, path: partial })
    await rename(partial, update.path)
    return update
  } finally {
    await rm(partial, { force: true })
  }
}
