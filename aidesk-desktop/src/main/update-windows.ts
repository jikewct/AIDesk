import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Release } from './releases'

// Electron 默认把 app.asar 当目录处理，校验时必须读取磁盘上的原始文件。
export async function verifyWindowsInstall(release: Release) {
  const { createReadStream } = require('original-fs') as typeof import('node:fs')
  if (!release.files?.length) throw Error('缺少安装文件清单')
  for (const { file, sha256 } of release.files) {
    const hash = createHash('sha256')
    for await (const bytes of createReadStream(join(dirname(process.execPath), file)))
      hash.update(bytes)
    if (hash.digest('hex') !== sha256) throw Error('安装文件校验失败')
  }
}

export function confirmWindowsInstall() {
  return writeFile(join(dirname(process.execPath), '.update-ready'), '', { flag: 'wx' })
}
