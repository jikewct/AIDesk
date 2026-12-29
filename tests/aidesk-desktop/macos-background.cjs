const { execFile, spawn } = require('node:child_process')
const { promisify } = require('node:util')
const { mkdtemp, rm } = require('node:fs/promises')
const { rmSync } = require('node:fs')
const { join, dirname } = require('node:path')
const { tmpdir } = require('node:os')
const { once } = require('node:events')
const { createInterface } = require('node:readline')
const assert = require('node:assert/strict')

const run = promisify(execFile)
let monitorBuild
async function buildMonitor() {
  const dir = await mkdtemp(join(tmpdir(), 'aidesk-focus-monitor-'))
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
  const executable = join(dir, 'monitor')
  await run('/usr/bin/xcrun', [
    'swiftc',
    join(__dirname, 'macos-background.swift'),
    '-o',
    executable
  ])
  return executable
}

async function prepareBackgroundApp(executable) {
  const monitorExecutable = await (monitorBuild ??= buildMonitor())
  const sourceBundle = dirname(dirname(dirname(executable)))
  assert.ok(
    sourceBundle.endsWith('.app'),
    'macOS 后台测试需要 Electron .app 可执行文件'
  )
  const dir = await mkdtemp(join(tmpdir(), 'aidesk-background-'))
  const bundle = join(dir, 'Background Test.app')
  let monitor
  let lines
  try {
    // APFS 优先使用写时复制；只修改临时副本，不更改 node_modules 或系统桌面设置。
    await run('/bin/cp', ['-cR', sourceBundle, bundle]).catch(async () => {
      await rm(bundle, { recursive: true, force: true })
      await run('/bin/cp', ['-R', sourceBundle, bundle])
    })
    const plist = join(bundle, 'Contents', 'Info.plist')
    await run('/usr/bin/plutil', [
      '-replace',
      'LSUIElement',
      '-bool',
      'true',
      plist
    ])
    await run('/usr/bin/plutil', [
      '-replace',
      'LSBackgroundOnly',
      '-bool',
      'true',
      plist
    ])
    monitor = spawn(monitorExecutable, [bundle], {
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const exited = once(monitor, 'close')
    let output = ''
    let errors = ''
    monitor.stdout.on('data', (data) => {
      output += data
    })
    monitor.stderr.on('data', (data) => {
      errors += data
    })
    monitor.stdin.on('error', (error) => {
      errors += error.message
    })
    lines = createInterface({ input: monitor.stdout })
    const ready = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(5000) }).then(
        ([line]) => line
      ),
      exited.then(() => {
        throw Error('系统焦点监听器启动失败：' + errors)
      })
    ])
    assert.equal(ready, 'ready')
    let finished = false
    return {
      executablePath: join(
        bundle,
        'Contents',
        'MacOS',
        executable.split('/').pop()
      ),
      async verify(pid) {
        const response = once(lines, 'line', {
          signal: AbortSignal.timeout(5000)
        })
        monitor.stdin.write(`verify:${pid}\n`)
        const [line] = await response
        assert.equal(
          line,
          'verified',
          '系统焦点监听器没有关联到测试应用，停止运行'
        )
      },
      async finish() {
        if (finished) return
        finished = true
        try {
          monitor.stdin.end('stop\n')
          const [code] = await exited
          assert.equal(code, 0, errors)
          assert.match(
            output,
            /activations=0\b/,
            '测试应用在启动、运行或退出期间激活了系统前台：' + output
          )
          console.log(
            'macOS background verified: 0 system activations from startup through exit'
          )
        } finally {
          lines.close()
          await rm(dir, { recursive: true, force: true })
        }
      }
    }
  } catch (error) {
    monitor?.kill()
    lines?.close()
    await rm(dir, { recursive: true, force: true })
    throw error
  }
}

module.exports = { prepareBackgroundApp }
