import { createHash, verify } from 'node:crypto'
import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

export const releaseTarget = process.platform === 'darwin' ? 'mac-' + process.arch : 'win-x64'
export type Release = {
  version: string
  publicKey: string
  test: boolean
  files?: { file: string; sha256: string }[]
}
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
  const { product, version, file, size, sha256, notes = '' } = JSON.parse(payload)
  if (
    product !== (current.test ? 'AIDeskTest' : 'AIDesk') ||
    file !==
      (target === 'win-x64'
        ? product + '-Setup-' + version + '-x64.exe'
        : product + '-' + version + '-' + target + '.dmg') ||
    typeof notes !== 'string' ||
    notes.length > 1000 ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > 1024 ** 3 ||
    !/^[a-f0-9]{64}$/.test(sha256)
  )
    throw Error('更新清单无效')
  if (versionNumber(version) <= versionNumber(current.version)) return
  return { version, file, size, sha256, notes }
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

const sources = ['https://47.122.109.66/releases/', 'https://github.com/jikewct/AIDesk/releases/']

// 清单限制总耗时，安装包仅限制连续无数据时间，兼容低带宽下载。
async function* request(url: string, test: boolean, manifest: boolean) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), manifest ? 8000 : 30000)
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: test ? 'error' : 'follow'
    })
    if (response.status !== 200 || !response.body || (!test && !response.url.startsWith('https:')))
      throw Error('无法获取更新')
    for await (const bytes of response.body) {
      if (!manifest) timeout.refresh()
      yield bytes
    }
  } finally {
    clearTimeout(timeout)
    controller.abort()
  }
}

export async function downloadUpdate(
  current: Release,
  directory: string,
  local = process.env.AIDESK_TEST_FEED,
  progress?: (version: string, received: number, total: number) => void
) {
  const feeds = current.test ? (local ?? '').split(',') : sources
  if (current.test && feeds.some((url) => !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(url)))
    throw Error('需要本地测试源')
  const results = await Promise.allSettled(
    feeds.map(async (base) => {
      const chunks: Buffer[] = []
      let length = 0
      for await (const bytes of request(
        base + 'latest/download/latest-' + releaseTarget + '.json',
        current.test,
        true
      )) {
        length += bytes.length
        if (length > 16384) throw Error('更新清单过大')
        chunks.push(Buffer.from(bytes))
      }
      return readManifest(current, Buffer.concat(chunks).toString())
    })
  )
  if (results.every((result) => result.status === 'rejected')) throw Error('没有可用的更新清单')
  const releases = results.flatMap((result) =>
    result.status === 'fulfilled' && result.value ? [result.value] : []
  )
  const release = releases.sort((a, b) => versionNumber(b.version) - versionNumber(a.version))[0]
  if (!release) return
  if (
    releases.some(
      (item) =>
        versionNumber(item.version) === versionNumber(release.version) &&
        (item.sha256 !== release.sha256 || item.size !== release.size || item.file !== release.file)
    )
  )
    throw Error('更新源同版本文件不一致')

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
  for (const base of feeds) {
    try {
      const output = await open(partial, 'wx')
      try {
        let size = 0
        progress?.(release.version, 0, release.size)
        for await (const bytes of request(
          base + 'download/v' + release.version + '/' + release.file,
          current.test,
          false
        )) {
          size += bytes.length
          if (size > release.size) throw Error('安装包过大')
          await output.writeFile(bytes)
          progress?.(release.version, size, release.size)
        }
      } finally {
        await output.close()
      }
      await verifyDownload({ ...release, path: partial })
      await rename(partial, update.path)
      return update
    } catch (error) {
      if (base === feeds.at(-1)) throw error
    } finally {
      await rm(partial, { force: true })
    }
  }
}
