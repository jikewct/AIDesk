// One development session owns a Host and the Vite watcher. Electron itself
// can be replaced by the watcher without ending the session.
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { tsImport } from 'tsx/esm/api'
import { AIDeskClient } from '@aidesk/runtime-sdk'

const { logLevel } = await tsImport('../src/main/config.ts', import.meta.url)
const { DesktopLog } = await tsImport('../src/main/logging.ts', import.meta.url)
const { runningTrays, quitTrays } = await tsImport(
  '../src/main/runtime/tray-instance.ts',
  import.meta.url
)
const desktop = fileURLToPath(new URL('../', import.meta.url))
const vite = join(
  dirname(createRequire(import.meta.url).resolve('electron-vite/package.json')),
  'bin/electron-vite.js'
)
const unix = process.platform !== 'win32'

function finished(child) {
  return new Promise((resolve) => {
    child.once('error', (error) => resolve({ error }))
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
}

function stopUI(ui) {
  if (!ui.pid || ui.exitCode !== null || ui.signalCode !== null) return
  // Vite spawns a new Electron process on each main-process rebuild.
  if (unix) {
    try {
      process.kill(-ui.pid, 'SIGTERM')
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  } else {
    spawnSync('taskkill', ['/pid', String(ui.pid), '/t', '/f'], { windowsHide: true })
  }
}

export async function runDev(env, restart, uiArgs = [vite, 'dev', '--watch']) {
  if (unix) return runSession(env, restart, uiArgs)

  // Windows 会锁住运行中的 exe。Host 和 UI 共用本次会话的副本，保留 Cargo 输出供下一次构建。
  const directory = mkdtempSync(join(tmpdir(), 'aidesk-runtime-'))
  const executable = join(directory, 'aidesk-runtime.exe')
  try {
    copyFileSync(env.AIDESK_RUNTIME_BIN, executable)
    await runSession({ ...env, AIDESK_RUNTIME_BIN: executable }, restart, uiArgs)
  } finally {
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 5 })
    } catch (error) {
      console.warn('无法清理开发 Runtime 副本', directory, error.message)
    }
  }
}

async function runSession(env, restart, uiArgs) {
  const level = logLevel(env.RUST_LOG)
  const executable = env.AIDESK_RUNTIME_BIN
  const client = new AIDeskClient({
    dataDir: env.AIDESK_DATA_DIR,
    autoStart: false,
    timeoutMs: 3000
  })
  const dataDir = client.dataDir
  const args = ['--data-dir', dataDir]
  const trays = runningTrays(dataDir)
  const inspect = () =>
    client.runtime.info().catch((error) => {
      if (error.code !== 'host_unavailable') throw error
    })
  const existing = await inspect()
  if (!restart && (existing || trays.length))
    throw Error(
      'Host or tray already running for ' +
        dataDir +
        '. Use npm run dev -- --restart-host to replace it, or npm run dev:isolated.'
    )
  if (restart) {
    // 即使 IPC 暂时消失，托盘也会重启 Host，因此先退出同目录的托盘。
    if (trays.length) {
      console.log('正在退出 AIDesk 托盘及其托管的 Host…')
      client.disconnect()
      await quitTrays(trays)
    }
    const remaining = trays.length ? await inspect() : existing
    if (
      remaining?.methods.includes('runtime.config') &&
      (await client.runtime.config()).host.desktop_build?.value
    )
      throw Error('检测到安装版管理的 Host，未找到对应托盘。请先从托盘菜单退出 AIDesk，再重试。')
    const stopped = spawnSync(executable, [...args, 'host-stop'], {
      stdio: 'inherit',
      timeout: 35000
    })
    if (stopped.status !== 0) throw stopped.error ?? Error('Could not stop existing Host')
    client.disconnect()
  }
  const server = env.AIDESK_SERVER_URL || existing?.serverOrigin
  if (server) args.push('--server', server)
  const host = spawn(executable, [...args, 'host', '--managed'], {
    env: { ...env, AIDESK_LOG_STDERR: '1' },
    stdio: ['pipe', 'pipe', 'inherit']
  })
  const done = finished(host)
  const lines = createInterface({ input: host.stdout })
  const ready = new Promise((resolve) =>
    lines.on('line', (line) => {
      if (line === '@host-ready') resolve('ready')
      else console.log(line)
    })
  )
  const interrupted = Promise.withResolvers()
  let stopping = false
  const stop = () => {
    stopping = true
    interrupted.resolve('stop')
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  const lifecycle = async (event, result) => {
    const fields = {
      host_pid: host.pid,
      ...(result && { exit_code: result.code, signal: result.signal })
    }
    console.log(event, fields)
    // Log only before UI startup and after UI exit, never hold its file across rotation.
    const log = new DesktopLog(dataDir, undefined, level)
    log.write(event, fields, event === 'runtime.crashed' ? 'ERROR' : 'INFO')
    await log.close()
  }
  let ui,
    uiDone,
    attached = false
  try {
    await lifecycle('runtime.starting')
    const started = await Promise.race([
      ready,
      done,
      interrupted.promise,
      delay(30000, 'timeout', { ref: false })
    ])
    if (started === 'stop') return
    if (started !== 'ready')
      throw started.error ?? Error('Host did not become ready: ' + (started.code ?? started))
    await client.connect()
    attached = true
    if (stopping || host.exitCode !== null || host.signalCode !== null) return
    ui = spawn(process.execPath, uiArgs, {
      cwd: desktop,
      detached: unix,
      stdio: 'inherit',
      env: { ...env, AIDESK_DATA_DIR: dataDir, AIDESK_MANAGED_HOST: '1' }
    })
    uiDone = finished(ui)
    const result = await Promise.race([uiDone, done.then(() => 'host'), interrupted.promise])
    if (result === 'stop') return
    if (result === 'host') throw Error('Runtime Host exited during development')
    if (result.code !== 0)
      throw result.error ?? Error('Desktop exited: ' + (result.signal ?? result.code))
  } finally {
    try {
      if (ui) {
        stopUI(ui)
        const timeout = setTimeout(() => ui.kill('SIGKILL'), 5000)
        await uiDone
        clearTimeout(timeout)
      }
      if (host.pid && host.exitCode === null && host.signalCode === null) {
        await lifecycle('runtime.stopping')
        // Use the authenticated runtime.stop RPC behind host-stop. stdin EOF
        // also stops just this child if startup or the supervisor failed.
        if (attached) await client.runtime.stop().catch(() => {})
        host.stdin.end()
        const timeout = setTimeout(() => host.kill('SIGKILL'), 30000)
        await done
        clearTimeout(timeout)
      }
      const result = await done
      await lifecycle(result.code === 0 ? 'runtime.stopped' : 'runtime.crashed', result)
      if (result.code !== 0 && !result.error)
        throw Error('Runtime exited: ' + (result.signal ?? result.code))
    } finally {
      client.disconnect()
      lines.close()
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
  }
}
