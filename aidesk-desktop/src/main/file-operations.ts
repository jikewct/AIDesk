import { listVisibleEntries } from './visible-entries'
import * as fs from 'node:fs/promises'
import { createReadStream, createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { join, posix, win32 } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  RuntimeError,
  type TransferStatus,
  validateProjectEntryName,
  type RuntimeDevice
} from '@aidesk/runtime-sdk'
import { supported, type Location, type Listing, type Transfer } from '../shared/browser'

export type RemoteFor = (machineId: string) => RuntimeDevice | undefined
export function device(location: Location, remoteFor: RemoteFor) {
  const { machineId, path } = location
  const remote = machineId === 'local' ? undefined : remoteFor(machineId)
  if (machineId !== 'local' && !remote) throw Error('设备不可用')
  const windows = remote ? !path.startsWith('/') : process.platform === 'win32'
  const paths = windows ? win32 : posix
  if (
    !paths.isAbsolute(path) ||
    /[\x00-\x1f]/.test(path) ||
    (windows && !/^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i.test(path))
  )
    throw Error('请输入有效绝对路径')
  const root = paths.normalize(path)
  function child(name: string) {
    validateProjectEntryName(name, windows)
    return paths.join(root, name)
  }
  async function exists(path: string) {
    if (remote) return remote.files.entry('exists', path)
    try {
      await fs.lstat(path)
      return true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw e
    }
  }
  async function rename(from: string, to: string) {
    if (await exists(to)) throw Error('目标已存在')
    if (remote) await remote.files.entry('rename', from, to)
    else await fs.rename(from, to)
  }
  async function remove(path: string) {
    if (remote) await remote.files.entry('remove', path)
    else await fs.rm(path, { recursive: true })
  }
  async function list(showHidden = false): Promise<Listing> {
    if (remote) return remote.files.browse(root, showHidden)
    const entries = (await listVisibleEntries(root, showHidden)).filter(
      (e) => e.isDirectory() || e.isFile() || e.isSymbolicLink()
    )
    return {
      truncated: false,
      entries: await Promise.all(
        entries.map(async (e) => {
          const info = await fs.lstat(join(root, e.name)).catch(() => undefined)
          return {
            name: e.name,
            kind: e.isDirectory() ? 'directory' : e.isFile() ? 'file' : 'symlink',
            modified: info?.mtimeMs,
            size: info?.size
          }
        })
      )
    }
  }
  return { root, remote, paths, child, exists, rename, remove, list }
}

async function measure(
  path: string,
  signal: AbortSignal,
  remote?: RuntimeDevice
): Promise<{ bytes: number; count: number; folder?: boolean }> {
  if (remote) return remote.files.measure(path)
  signal.throwIfAborted()
  const info = await fs.lstat(path)
  if (info.isFile()) return { bytes: info.size, count: 1, folder: false }
  if (!info.isDirectory()) throw Error('不支持复制链接或特殊文件')
  const result = { bytes: 0, count: 1, folder: true }
  for (const name of await fs.readdir(path)) {
    const child = await measure(join(path, name), signal)
    result.bytes += child.bytes
    result.count += child.count
  }
  return result
}
async function localCopy(
  from: string,
  to: string,
  signal: AbortSignal,
  progress: (bytes: number, path: string) => void
) {
  signal.throwIfAborted()
  const info = await fs.lstat(from)
  if (info.isDirectory()) {
    await fs.mkdir(to)
    for (const name of await fs.readdir(from))
      await localCopy(join(from, name), join(to, name), signal, progress)
  } else if (info.isFile()) {
    const input = createReadStream(from)
    input.on('data', (chunk) => progress(chunk.length, from))
    await pipeline(input, createWriteStream(to, { flags: 'wx', mode: info.mode }), { signal })
  } else throw Error('不支持复制链接或特殊文件')
}
export class UnconfirmedTransfer extends Error {}

// 任务创建响应丢失时只查询原 ID。源端确认停止之前，目标暂存目录仍可能在写入。
async function remoteCopy(
  src: RuntimeDevice,
  dst: RuntimeDevice,
  from: string,
  temp: string,
  job: Transfer,
  signal: AbortSignal,
  notify: () => void
) {
  const taskId = randomUUID()
  let status: TransferStatus | undefined
  let pendingSince = 0
  let cancelling = false
  const transient = (e: unknown) =>
    e instanceof RuntimeError &&
    ['timeout', 'network_error', 'host_unavailable', 'disconnected', 'busy', 'forbidden'].includes(
      e.code
    )
  try {
    status = await src.transfers.start({
      taskId,
      sourcePath: from,
      targetDeviceCode: dst.code,
      targetEndpointId: dst.endpointId,
      targetPath: temp
    })
  } catch (e) {
    if (!transient(e) || (e instanceof RuntimeError && ['busy', 'forbidden'].includes(e.code)))
      throw e
    pendingSince = Date.now()
  }
  while (true) {
    if (status) {
      job.bytes = status.transferredBytes
      job.connection = status.connection
      if (job.folder && status.currentFile)
        job.currentFile = status.currentFile.split('/').slice(1).join('/')
      if (status.state === 'completed') return
      if (status.state === 'failed') throw Error(status.error || '远端传输失败')
      if (status.state === 'cancelled') throw Error('远端传输已取消')
      job.phase = signal.aborted
        ? '正在取消'
        : status.state === 'preparing'
          ? '正在统计文件'
          : '正在传输'
      notify()
    }
    if (!signal.aborted) await delay(800, undefined, { signal }).catch(() => {})
    else if (cancelling || pendingSince) await delay(250)
    try {
      if (signal.aborted && !cancelling) {
        job.phase = '正在取消'
        notify()
        status = await src.transfers.cancel(taskId)
        cancelling = true
      } else status = await src.transfers.get(taskId)
      pendingSince = 0
    } catch (e) {
      pendingSince ||= Date.now()
      status = undefined
      job.phase = signal.aborted ? '正在取消' : '等待设备恢复'
      notify()
      if (
        (!transient(e) && !(e instanceof RuntimeError && e.code === 'not_found')) ||
        Date.now() - pendingSince > 30000
      )
        throw new UnconfirmedTransfer('无法确认源端已停止，已保留目标暂存文件 ' + temp)
    }
  }
}

export type Conflict = 'skip' | 'both' | 'replace'
export async function transfer(
  job: Transfer,
  remoteFor: RemoteFor,
  signal: AbortSignal,
  conflict: (path: string) => Promise<Conflict>,
  notify: () => void
) {
  const { source, target } = job
  if (!supported(source.machineId, target.machineId, job.move))
    throw Error('两台远端设备之间仅支持复制，请使用复制后粘贴')
  const src = device(source, remoteFor),
    dst = device(target, remoteFor)
  const from = src.child(source.name)
  let to = dst.child(source.name)
  const same = source.machineId === target.machineId
  if (same) {
    const canonical = async (path: string) => (src.remote ? path : await fs.realpath(path))
    const origin = await canonical(from)
    const destination = dst.paths.join(await canonical(dst.root), source.name)
    if (!src.remote && (await dst.exists(to))) {
      const [a, b] = await Promise.all([fs.lstat(from), fs.lstat(to)])
      if (a.dev === b.dev && a.ino === b.ino) throw Error('不能复制到原路径或自身内部')
    }
    const reverse = src.paths.relative(destination, origin)
    if (
      !src.paths.isAbsolute(reverse) &&
      reverse &&
      reverse !== '..' &&
      !reverse.startsWith('..' + src.paths.sep)
    )
      throw Error('目标包含源文件，不能替换')
    const rel = src.paths.relative(origin, destination)
    if (
      !rel ||
      (!src.paths.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + src.paths.sep))
    )
      throw Error('不能复制到原路径或自身内部')
  }
  let replace = false
  if (await dst.exists(to)) {
    const choice = await conflict(to)
    if (choice === 'skip') {
      job.state = '跳过'
      return
    }
    if (choice === 'both') {
      const { name, ext } = dst.paths.parse(source.name)
      for (let i = 2; await dst.exists(to); i++) to = dst.child(name + ' (' + i + ')' + ext)
    } else replace = true
  }
  signal.throwIfAborted()
  const stage = dst.child('.aidesk-' + randomUUID())
  const temp = dst.paths.join(stage, 'payload')
  const backup = dst.paths.join(stage, 'previous')
  if (dst.remote) await dst.remote.files.entry('mkdir', stage)
  else await fs.mkdir(stage, { mode: 0o700 })
  let preserve = false
  try {
    if (!same || !job.move) {
      job.phase = '正在统计文件'
      notify()
      const before = await measure(from, signal, src.remote)
      job.folder = before.folder ?? before.count > 1
      job.phase = '正在传输'
      notify()
      job.total = before.bytes
      signal.throwIfAborted()
      // 双远端任务直接报告进度。单远端及设备内复制仍采样暂存目录。
      let polling = false
      let samples = new Map<string, number>()
      async function scan(path: string): Promise<{ name: string; size: number }[]> {
        const files: { name: string; size: number }[] = []
        for (const entry of await fs.readdir(path, { withFileTypes: true })) {
          const full = join(path, entry.name)
          if (entry.isDirectory()) files.push(...(await scan(full)))
          else if (entry.isFile()) files.push({ name: full, size: (await fs.lstat(full)).size })
        }
        return files
      }
      const sampleTarget = (src.remote || dst.remote) && (same || !src.remote || !dst.remote)
      const timer = sampleTarget
        ? setInterval(async () => {
            if (polling || signal.aborted) return
            polling = true
            try {
              const progress = await measure(temp, signal, dst.remote)
              try {
                if (job.folder) {
                  const files = dst.remote
                    ? await dst.remote.files.progress(temp)
                    : await scan(temp)
                  if (signal.aborted || job.phase !== '正在传输' || job.state !== '传输中') return
                  const latest = files.filter((f) => samples.get(f.name) !== f.size).at(-1)
                  if (latest)
                    job.currentFile = dst.remote
                      ? latest.name
                      : dst.paths.relative(temp, latest.name)
                  samples = new Map(files.map((f) => [f.name, f.size]))
                }
              } catch {
                /* 文件名采样超限或目录变化时仍更新总体字节数 */
              }
              if (
                job.state === '传输中' &&
                job.phase === '正在传输' &&
                progress.bytes >= job.bytes
              ) {
                job.bytes = progress.bytes
                notify()
              }
            } catch {
              /* 目标可能尚未创建或已经提交 */
            } finally {
              polling = false
            }
          }, 1200)
        : undefined
      try {
        if (same && src.remote) await src.remote.files.entry('copy', from, temp)
        else if (src.remote && dst.remote) {
          try {
            await remoteCopy(src.remote, dst.remote, from, temp, job, signal, notify)
          } catch (e) {
            if (e instanceof UnconfirmedTransfer) preserve = true
            throw e
          }
        } else if (src.remote) await src.remote.copyPath(temp, from, false, signal)
        else if (dst.remote) await dst.remote.copyPath(from, temp, true, signal)
        else
          await localCopy(from, temp, signal, (n, file) => {
            if (job.folder) job.currentFile = src.paths.relative(from, file)
            job.bytes += n
            notify()
          })
      } finally {
        clearInterval(timer)
      }
      const verify = ({ bytes, count }: typeof before) => {
        if (bytes !== before.bytes || count !== before.count)
          throw Error('文件数量或大小发生变化，已保留源文件')
      }
      job.phase = '正在校验'
      notify()
      // 复制流结束后，远端校验和提交是独立请求。等待原设备恢复准入，撤权由 restrict 取消。
      const waitForDevice = async (id: string, remote: RuntimeDevice) => {
        while (!remoteFor(id)) await delay(500, undefined, { signal })
        if (remoteFor(id) !== remote) throw Error('设备已变化')
      }
      if (dst.remote) await waitForDevice(target.machineId, dst.remote)
      if (job.move && src.remote) await waitForDevice(source.machineId, src.remote)
      if (src.remote || dst.remote) verify(await measure(temp, signal, dst.remote))
      if (job.move) verify(await measure(from, signal, src.remote))
      job.bytes = before.bytes
    }
    signal.throwIfAborted()
    job.phase = '正在完成'
    notify()
    // 只在传输成功后替换目标。提交失败先还原原文件，再释放临时目录。
    if (replace) await dst.rename(to, backup)
    try {
      await dst.rename(same && job.move ? from : temp, to)
    } catch (error) {
      if (replace)
        try {
          await dst.rename(backup, to)
        } catch {
          preserve = true
          throw Error('原文件保存在 ' + backup)
        }
      throw error
    }
    if (job.move && !same) {
      signal.throwIfAborted()
      await src.remove(from)
    }
  } finally {
    if (!preserve) await dst.remove(stage)
  }
}
