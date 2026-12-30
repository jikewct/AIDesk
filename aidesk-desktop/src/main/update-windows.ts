import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Release } from './releases'

// Electron 默认把 app.asar 当目录处理，校验时必须读取磁盘上的原始文件。
export async function verifyWindowsInstall(release: Release, runtimeBin: string, trial: boolean) {
  const { createReadStream } = require('original-fs') as typeof import('node:fs')
  const runtime = release.files?.find(
    ({ file }) => file.replaceAll('\\', '/') === 'runtime/aidesk-runtime.exe'
  )
  if (!runtime) throw Error('缺少 Runtime 校验信息')
  // 登录恢复和开机自启可能并行，禁止用未写完或其他版本的 Runtime 启动 Host。
  await verify(runtimeBin, runtime.sha256)
  if (!trial) return
  for (const { file, sha256 } of release.files!) {
    await verify(join(dirname(process.execPath), file), sha256)
  }
  async function verify(path: string, sha256: string) {
    const hash = createHash('sha256')
    for await (const bytes of createReadStream(path)) hash.update(bytes)
    if (hash.digest('hex') !== sha256) throw Error('安装文件校验失败')
  }
}

export function confirmWindowsInstall() {
  return writeFile(join(dirname(process.execPath), '.update-ready'), '', { flag: 'wx' })
}
