import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { promisify } from 'node:util'
import { AIDeskClient, RuntimeError } from '@aidesk/runtime-sdk'
import { errorCode, log } from '../logging'

export type HostState = {
  macPermissions?: { screen: boolean; input: boolean }
  online: boolean
  owned: boolean
  update: boolean
  code?: string
}

async function buildId(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

// 只有此处负责拉起后台 Host，业务请求和退出过程都不能触发自动重启。
export class BackgroundHost {
  private timer?: NodeJS.Timeout
  private pending: Promise<void> = Promise.resolve()
  private closing = false
  private failures = 0
  private build?: string
  private options
  private probe: AIDeskClient

  constructor(
    private client: AIDeskClient,
    private executable: string,
    server: string | undefined,
    private changed: (state: HostState) => void
  ) {
    this.options = { dataDir: client.dataDir, executable, server, timeoutMs: 3000 }
    this.probe = new AIDeskClient(this.options)
  }

  private async inspectHost() {
    const info = await this.probe.runtime.info()
    const build = info.methods.includes('runtime.config')
      ? (await this.probe.runtime.config()).host.desktop_build?.value
      : undefined
    return {
      build: typeof build === 'string' && build ? build : undefined,
      macPermissions: info.macPermissions,
      heartbeat: info.heartbeat
    }
  }

  private async stopOwned() {
    this.probe.disconnect()
    try {
      if (!(await this.inspectHost()).build) return
    } catch (error) {
      if (error instanceof RuntimeError && error.code === 'host_unavailable') return
      throw error
    }
    // host-stop 等待 IPC 和设备锁都释放，避免下一次启动与旧进程竞争。
    await promisify(execFile)(this.executable, ['--data-dir', this.client.dataDir, 'host-stop'], {
      windowsHide: true,
      timeout: 35000
    })
    this.probe.disconnect()
    this.client.disconnect()
  }

  private async check() {
    this.build ??= await buildId(this.executable)
    let active
    try {
      active = await this.inspectHost()
    } catch (error) {
      if (this.closing || !(error instanceof RuntimeError && error.code === 'host_unavailable'))
        throw error
      this.client.disconnect()
      const launcher = new AIDeskClient({
        ...this.options,
        autoStart: true,
        desktopBuild: this.build
      })
      await launcher.connect()
      launcher.disconnect()
      active = await this.inspectHost()
    }
    const { heartbeat, build } = active
    this.changed({
      macPermissions: active.macPermissions,
      online: heartbeat.state === 'online',
      owned: !!build,
      update: !!build && build !== this.build,
      code: heartbeat.deviceCode ?? undefined
    })
  }

  // 定时探测、重启和退出串行执行。启动失败逐步退避，避免循环创建进程。
  refresh(restart = false) {
    if (this.closing) return this.pending
    clearTimeout(this.timer)
    this.pending = this.pending.then(async () => {
      if (this.closing) return
      try {
        if (restart) await this.stopOwned()
        await this.check()
        this.failures = 0
      } catch (error) {
        this.failures++
        this.changed({ online: false, owned: false, update: false })
        log('desktop.host_unavailable', { reason: errorCode(error) }, 'WARN')
        throw error
      } finally {
        if (!this.closing) {
          clearTimeout(this.timer)
          this.timer = setTimeout(
            () => void this.refresh().catch(() => {}),
            Math.min(60000, 5000 * 2 ** this.failures)
          )
        }
      }
    })
    const result = this.pending
    this.pending = result.catch(() => {})
    return result
  }

  async close() {
    this.closing = true
    clearTimeout(this.timer)
    await this.pending
    await this.stopOwned()
  }
}
