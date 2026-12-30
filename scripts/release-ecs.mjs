import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const desktop = 'aidesk-desktop/package.json'
const lock = 'package-lock.json'
const usage = '用法：npm run release -- patch | minor | major | 1.2.3'

function parts(version) {
  if (!/^(0|[1-9]\d{0,4})(\.(0|[1-9]\d{0,4})){2}$/.test(version)) throw Error(usage)
  const values = version.split('.').map(Number)
  if (values.some((n) => n > 65535)) throw Error('版本号每段不能超过 65535')
  return values
}

export function nextVersion(current, input) {
  const previous = parts(current)
  const index = ['major', 'minor', 'patch'].indexOf(input)
  const version =
    index < 0 ? input : previous.map((n, i) => (i < index ? n : i === index ? n + 1 : 0)).join('.')
  const next = parts(version)
  const diff = next.findIndex((n, i) => n !== previous[i])
  if (diff < 0 || next[diff] < previous[diff]) throw Error('指定版本必须高于 ' + current)
  return version
}

function npm(...args) {
  execFileSync(process.execPath, [process.env.npm_execpath, ...args], { stdio: 'inherit' })
}

function release(input) {
  if (process.env.AIDESK_INSTALLER_TEST === '1')
    throw Error('请先取消 AIDESK_INSTALLER_TEST，测试包不能正式发布')
  if (
    !(process.platform === 'darwin' && ['arm64', 'x64'].includes(process.arch)) &&
    !(process.platform === 'win32' && process.arch === 'x64')
  )
    throw Error('请在目标 Mac 或 Windows x64 上发版')
  const original = [desktop, lock].map((file) => readFileSync(file, 'utf8'))
  const current = JSON.parse(original[0]).version
  const locked = (text) => JSON.parse(text).packages['aidesk-desktop'].version
  if (locked(original[1]) !== current) throw Error('桌面版本与锁文件不一致，请先核对')
  const version = nextVersion(current, input)
  console.log('AIDesk ' + current + ' → ' + version)
  let bumped
  try {
    npm(
      'version',
      version,
      '-w',
      'aidesk',
      '--no-git-tag-version',
      '--ignore-scripts',
      '--package-lock-only'
    )
    bumped = [desktop, lock].map((file) => readFileSync(file, 'utf8'))
    if (JSON.parse(bumped[0]).version !== version || locked(bumped[1]) !== version)
      throw Error('版本号未正确写入')
    npm('run', 'package:installer')
  } catch (error) {
    // 打包前后尚未访问发布服务器。保留构建期间用户另行编辑的文件。
    for (const [i, file] of [desktop, lock].entries()) {
      const content = readFileSync(file, 'utf8')
      if (content === original[i]) continue
      if (bumped && content !== bumped[i]) console.warn(file + ' 已被另行修改，请核对版本')
      else writeFileSync(file, original[i])
    }
    throw error
  }
  // 发布失败时服务器可能已保存版本文件，必须复用同一份安装包。
  try {
    npm('run', 'release:ecs')
  } catch (error) {
    console.error(
      '已保留 ' + version + ' 和安装包。修复后执行 npm run release:ecs 重试，无需重新升版。'
    )
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw Error(usage)
    release(process.argv[2])
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
