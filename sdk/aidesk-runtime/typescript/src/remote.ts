import { randomUUID } from 'node:crypto'
import { report, type Reporter } from './diagnostics.js'
import { execFile } from 'node:child_process'
import { RuntimeError } from './protocol.js'
import {
  directoryScript,
  parseDirectoryOutput,
  type DirectoryOperation,
  type RemotePlatform
} from './directories.js'
import {
  projectFileScript,
  parseCreatedEntry,
  parseProjectFile,
  parseProjectListing
} from './project-files.js'
import { withWorkingDirectory } from './terminal-cwd.js'

type Size = { cols: number; rows: number }
export interface TerminalSession {
  ready?: Promise<void>
  write(text: string): void
  resize(cols: number, rows: number): void
  kill(): void
  onData(listener: (data: string) => void): { dispose(): void }
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void }
}
export type PtyFactory = (
  file: string,
  args: string[],
  options: Size & { name: string }
) => TerminalSession
export interface ExecOptions {
  shell?: 'cmd' | 'pwsh' | 'default'
  cwd?: string
  timeoutSeconds?: number
}
export interface ExecResult {
  exitCode: number
  timedOut: boolean
  durationMs: number
  stdout: string
  stderr: string
  truncated: boolean
}

function parseOutput(raw: string): ExecResult {
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    throw new RuntimeError('invalid_response', '无法识别 Runtime 命令响应。')
  }
  if (
    !Number.isInteger(data?.exit_code) ||
    typeof data.timed_out !== 'boolean' ||
    typeof data.truncated !== 'boolean' ||
    typeof data.stdout !== 'string' ||
    typeof data.stderr !== 'string' ||
    !Number.isFinite(data.duration_ms)
  )
    throw new RuntimeError('invalid_response', 'Runtime 命令响应字段无效。')
  return {
    exitCode: data.exit_code,
    timedOut: data.timed_out,
    durationMs: data.duration_ms,
    stdout: data.stdout,
    stderr: data.stderr,
    truncated: data.truncated
  }
}

export class RuntimeDevice {
  private platform?: Promise<RemotePlatform>
  private readonly controller = new AbortController()
  constructor(
    readonly code: string,
    private readonly dataDir: string,
    private readonly executable: string,
    private readonly ensureHost: () => Promise<void>,
    private readonly spawnPty?: PtyFactory,
    private readonly diagnostic?: Reporter,
    private readonly endpointId?: string
  ) {}

  dispose() {
    this.controller.abort()
  }

  private async args(action: 'exec' | 'shell') {
    const { signal } = this.controller
    if (signal.aborted) throw new RuntimeError('cancelled', '设备操作已取消。')
    await this.ensureHost()
    if (signal.aborted) throw new RuntimeError('cancelled', '设备操作已取消。')
    return ['--data-dir', this.dataDir, action, this.code]
  }

  async exec(script: string, options: ExecOptions = {}): Promise<ExecResult> {
    const start = performance.now()
    const ids = { requestId: randomUUID(), endpointId: this.endpointId }
    report(this.diagnostic, { event: 'exec.started', ...ids })
    try {
      const result = await this.execute(script, options)
      report(this.diagnostic, {
        event: result.timedOut || result.exitCode !== 0 ? 'exec.failed' : 'exec.completed',
        ...ids,
        errorCode: result.timedOut ? 'timeout' : result.exitCode !== 0 ? 'exec_failed' : undefined,
        exitCode: result.exitCode,
        durationMs: Math.round(performance.now() - start)
      })
      return result
    } catch (error) {
      report(this.diagnostic, {
        event: 'exec.failed',
        ...ids,
        errorCode: error instanceof RuntimeError ? error.code : undefined,
        durationMs: Math.round(performance.now() - start)
      })
      throw error
    }
  }
  private async execute(script: string, options: ExecOptions): Promise<ExecResult> {
    const timeout = options.timeoutSeconds ?? 20
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 86400 || !script.trim())
      throw new RuntimeError('invalid_params', '命令或超时时间无效。')
    const args = await this.args('exec')
    args.push(
      '--stdin',
      '--json',
      '--shell',
      options.shell ?? 'default',
      '--timeout',
      String(timeout),
      '--max-output',
      '1048576'
    )
    if (options.cwd) args.push('--cwd', options.cwd)
    return new Promise((resolve, reject) => {
      const child = execFile(
        this.executable,
        args,
        {
          signal: this.controller.signal,
          timeout: timeout * 1000 + 15000,
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true,
          encoding: 'utf8'
        },
        (error, stdout, stderr) => {
          if (this.controller.signal.aborted)
            return reject(new RuntimeError('cancelled', '设备操作已取消。'))
          if (error?.killed)
            return reject(new RuntimeError('timeout', 'Runtime 执行超时，请检查设备连接。'))
          if (error && !stdout.trim())
            return reject(
              new RuntimeError(
                'exec_failed',
                stderr.trim().slice(-500) || '无法启动 Runtime 或连接远程设备。'
              )
            )
          try {
            resolve(parseOutput(stdout))
          } catch (cause) {
            reject(cause)
          }
        }
      )
      child.stdin?.on('error', () => {})
      child.stdin?.end(script)
    })
  }
  private async run(script: string, platform: RemotePlatform) {
    const result = await this.exec(script, { shell: platform === 'windows' ? 'pwsh' : 'cmd' })
    if (result.timedOut) throw new RuntimeError('timeout', '远程文件操作超时。')
    if (result.exitCode !== 0)
      throw new RuntimeError('exec_failed', result.stderr.trim() || '远程文件操作失败。')
    if (result.truncated) throw new RuntimeError('truncated', '远程输出过大，请选择更具体的目录。')
    return result.stdout
  }
  private detect(): Promise<RemotePlatform> {
    this.platform ??= this.run('echo AIDESK_PLATFORM_%OS%\n', 'posix')
      .then((output): RemotePlatform => {
        if (output.includes('AIDESK_PLATFORM_Windows_NT')) return 'windows'
        if (output.includes('AIDESK_PLATFORM_%OS%')) return 'posix'
        throw new RuntimeError('invalid_response', '无法识别远程设备系统。')
      })
      .catch((error) => {
        this.platform = undefined
        throw error
      })
    return this.platform
  }
  private async directory(operation: DirectoryOperation, path?: string, name?: string) {
    const platform = await this.detect()
    return parseDirectoryOutput(
      platform,
      await this.run(directoryScript(platform, operation, path, name), platform)
    )
  }
  readonly files = {
    listDirectory: (path?: string) => this.directory('list', path),
    inspectDirectory: (path: string) => this.directory('inspect', path),
    createDirectory: (parent: string, name: string) => this.directory('create', parent, name),
    list: async (root: string, path = '', showHidden = false) => {
      const platform = await this.detect()
      return parseProjectListing(
        platform,
        await this.run(projectFileScript(platform, 'list', root, path, showHidden), platform)
      )
    },
    read: async (root: string, path: string) => {
      const platform = await this.detect()
      return parseProjectFile(
        platform,
        await this.run(projectFileScript(platform, 'read', root, path), platform)
      )
    },
    create: async (root: string, path: string, name: string, kind: 'file' | 'directory') => {
      if (kind !== 'file' && kind !== 'directory')
        throw new RuntimeError('invalid_params', '新建类型无效。')
      const platform = await this.detect()
      const script = projectFileScript(
        platform,
        kind === 'file' ? 'createFile' : 'createDirectory',
        root,
        path,
        false,
        name
      )
      return parseCreatedEntry(platform, await this.run(script, platform))
    }
  }
  readonly terminal = {
    open: async ({ cols, rows, cwd }: Size & { cwd?: string }): Promise<TerminalSession> => {
      if (!this.spawnPty) throw new RuntimeError('configuration_error', '请配置终端 PTY。')
      const directory = cwd === undefined ? undefined : await this.files.inspectDirectory(cwd)
      const platform = directory ? await this.detect() : undefined
      const args = await this.args('shell')
      if (this.controller.signal.aborted) throw new RuntimeError('cancelled', '设备操作已取消。')
      const pty = this.spawnPty(this.executable, args, { cols, rows, name: 'xterm-256color' })
      return directory && platform ? withWorkingDirectory(pty, platform, directory.path) : pty
    }
  }
}
