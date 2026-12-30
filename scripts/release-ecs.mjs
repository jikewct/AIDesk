import { execFileSync } from 'node:child_process'
import { validateReleaseVersion } from './release.mjs'

function release(version) {
  if (process.argv.length !== 3) throw Error('用法：npm run release -- 0.1.6')
  validateReleaseVersion(version)
  if (process.env.AIDESK_INSTALLER_TEST === '1')
    throw Error('请先取消 AIDESK_INSTALLER_TEST，测试包不能正式发布')

  // 版本只传给本次打包和验签进程，不改写工作区的 package.json 和锁文件。
  const env = { ...process.env, AIDESK_RELEASE_VERSION: version }
  function run(script) {
    execFileSync(process.execPath, [process.env.npm_execpath, 'run', script], {
      stdio: 'inherit',
      env
    })
  }
  console.log('构建 AIDesk ' + version)
  run('package:installer')
  try {
    run('release:ecs')
  } catch (error) {
    console.error('已保留 ' + version + ' 安装包，修复后执行 npm run release:ecs 重试。')
    throw error
  }
}

try {
  release(process.argv[2])
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
