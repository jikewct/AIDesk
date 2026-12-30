import { validateReleaseVersion } from './release.mjs'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

async function buildRuntime() {
  const cargo = spawn(
    'cargo',
    [
      'build',
      ...(mode === 'package' || mode === 'installer' || mode === 'helper:install' ? ['--release'] : []),
      '--locked',
      '-p',
      'aidesk-runtime',
      '--features',
      'desktop',
      '--message-format=json-render-diagnostics'
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  )
  const done = once(cargo, 'close')
  let executable
  for await (const line of createInterface({ input: cargo.stdout })) {
    const artifact = JSON.parse(line)
    if (
      artifact.reason === 'compiler-artifact' &&
      artifact.target.name === 'aidesk-runtime' &&
      artifact.target.kind.includes('bin')
    )
      executable = artifact.executable
  }
  const [code] = await done
  if (code !== 0 || !executable || !isAbsolute(executable) || !existsSync(executable))
    throw Error('Cargo did not produce an aidesk-runtime executable')
  return executable
}

async function npm(args, env) {
  const child = spawn(process.execPath, [process.env.npm_execpath, ...args], {
    env,
    stdio: 'inherit'
  })
  const interrupt = () => child.kill('SIGINT')
  const terminate = () => child.kill('SIGTERM')
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', terminate)
  try {
    const [code, signal] = await once(child, 'close')
    if (code !== 0) throw Error(`npm ${args.join(' ')} exited with ${signal ?? code}`)
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', terminate)
  }
}

const mode = process.argv[2]
if (mode === 'helper:install' && process.platform !== 'win32') {
  console.error('helper:install 仅支持在 Windows 本机运行。')
  process.exit(1)
}
if (mode === 'package' || mode === 'installer') {
  if (mode === 'installer' && process.argv[3] && process.argv[3] !== process.platform) {
    if (process.argv.length !== 4) throw Error('用法：npm run package:installer -- 0.1.6')
    process.env.AIDESK_RELEASE_VERSION = validateReleaseVersion(process.argv[3])
  }
  const supported = process.platform === 'darwin' ? ['arm64', 'x64'] : ['x64']
  if (!['darwin', 'win32'].includes(process.platform) || !supported.includes(process.arch) ||
      (mode === 'package' && process.argv[3] && process.argv[3] !== process.platform))
    throw Error('请在目标 macOS (arm64/x64) 或 Windows (x64) 机器上打包')
}
const executable =
  mode === 'dev' && process.env.AIDESK_RUNTIME_BIN
    ? resolve(process.env.AIDESK_RUNTIME_BIN)
    : await buildRuntime()
console.log('Runtime:', executable)
const env = { ...process.env, AIDESK_RUNTIME_BIN: executable }
switch (mode) {
  case 'helper:install': {
    // 普通权限完成构建。只为固定的安装命令请求 UAC，路径通过环境传递。
    const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const install = spawnSync(powershell, [
      '-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference = 'Stop'
       $installer = Start-Process -FilePath $env:AIDESK_RUNTIME_BIN -ArgumentList 'windows-service','install' -Verb RunAs -PassThru -Wait
       exit $installer.ExitCode`
    ], { env, stdio: 'inherit' })
    if (install.error) throw install.error
    if (install.status !== 0) {
      console.error('Helper 安装失败或已取消授权，请检查管理员权限和服务状态。')
      process.exitCode = install.status ?? 1
    } else {
      console.log('Windows 桌面服务已安装或更新，Host 将自动重新探测 Helper。')
    }
    break
  }
  case 'installer':
  case 'package': {
    const { packageDesktop } = await import('./package-desktop.mjs')
    const bundle = await packageDesktop(
      executable,
      (output) => npm(['run', 'build', '-w', 'aidesk', '--', '--outDir', output], env),
      mode === 'installer'
    )
    if (mode === 'installer' && process.platform === 'win32') {
      const { buildInstaller } = await import('./windows/installer.mjs')
      buildInstaller(bundle.path, bundle.version)
    }
    break
  }
  case 'build':
    break
  case 'upgrade-host': {
    await npm(['run', 'build:sdk'], env)
    const { AIDeskClient } = await import('@aidesk/runtime-sdk')
    const current = new AIDeskClient({ server: env.AIDESK_SERVER_URL || undefined })
    const info = await current.runtime.info()
    if (info.methods.includes('ai.connect') && !info.methods.includes('ai.subscribe')) {
      await current.ai().providers()
      console.log('Host already supports AI V2')
      break
    }
    const next = new AIDeskClient({
      executable,
      autoStart: true,
      dataDir: current.dataDir,
      server: env.AIDESK_SERVER_URL || info.serverOrigin,
      endpointId: info.endpointId
    })
    // host-stop waits for both IPC cleanup and release of the device identity lock.
    const stopped = spawnSync(executable, ['--data-dir', current.dataDir, 'host-stop'], {
      stdio: 'inherit',
      timeout: 35000
    })
    if (stopped.status !== 0) throw stopped.error ?? Error('Could not stop the previous Host')
    await next.connect()
    await next.ai().providers()
    console.log('Host upgraded to AI V2')
    break
  }
  case 'host':
    await npm(['run', 'build:sdk'], env)
    await npm(['run', 'test:host', '-w', '@aidesk/runtime-sdk'], env)
    break
  case 'smoke:ai':
  case 'smoke':
    await npm(['run', 'build:ui'], env)
    await npm(['run', 'smoke:projects', '-w', 'aidesk', ...(mode === 'smoke:ai' ? ['--', '--live-ai'] : [])], env)
    break
  case 'dev':
  case 'isolated': {
    const restart = ['--restart', '--restart-host'].includes(process.argv[3])
    if (process.argv.length > 3 && (!restart || mode !== 'dev' || process.argv.length !== 4))
      throw Error('Usage: npm run dev [-- --restart|--restart-host] or npm run dev:isolated')
    await npm(['run', 'build:sdk'], env)
    const { runDev } = await import('../aidesk-desktop/scripts/dev.mjs')
    if (mode === 'dev') {
      await runDev(env, restart)
      break
    }
    const dir = mkdtempSync(join(tmpdir(), 'aidesk-dev-'))
    const data = join(dir, 'runtime')
    console.log('Isolated workspace:', dir)
    try {
      await runDev({
        ...env,
        AIDESK_DATA_DIR: data,
        AIDESK_ELECTRON_PROFILE: join(dir, 'profile')
      }, false)
    } finally {
      if (!existsSync(join(data, 'node-ipc.json')))
        rmSync(dir, { recursive: true, force: true })
      else console.error('Host descriptor still exists. Preserved', dir)
    }
    break
  }
  default:
    throw Error('Unknown desktop command')
}
