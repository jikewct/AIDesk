import { readProjectFile } from '../project-files'
import { dialog, ipcMain, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, readFile, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  device,
  transfer,
  UnconfirmedTransfer,
  type RemoteFor,
  type Conflict
} from '../file-operations'
import { supported, type Transfer, type FileCommand, type FileResult } from '../../shared/browser'

export function bindFiles(win: BrowserWindow, remoteFor: RemoteFor) {
  const web = win.webContents
  const jobs = new Map<string, Transfer>()
  const controllers = new Map<string, AbortController>()
  let queue = Promise.resolve()
  let last = 0
  function publish() {
    last = Date.now()
    if (!web.isDestroyed()) web.send('file-jobs', [...jobs.values()])
  }
  function enqueue(items: Transfer[]) {
    let choice: Conflict | undefined
    async function conflict(path: string): Promise<Conflict> {
      if (choice) return choice
      const result = await dialog.showMessageBox(win, {
        message: '目标已存在',
        detail: path,
        buttons: ['跳过', '保留两者', '覆盖'],
        cancelId: 0,
        defaultId: 0,
        checkboxLabel: '应用到本批次'
      })
      const selected = (['skip', 'both', 'replace'] as const)[result.response]
      if (result.checkboxChecked) choice = selected
      return selected
    }
    for (const job of items) {
      const controller = new AbortController()
      controllers.set(job.id, controller)
      jobs.set(job.id, job)
      // 串行提交，避免同一批次内的冲突判断与写入交错。
      queue = queue.then(async () => {
        try {
          controller.signal.throwIfAborted()
          job.started = Date.now()
          job.finished = undefined
          job.currentFile = undefined
          job.phase = '准备中'
          job.state = '传输中'
          publish()
          await transfer(job, remoteFor, controller.signal, conflict, () => {
            if (Date.now() - last > 150) publish()
          })
          if (job.state === '传输中') job.state = '完成'
        } catch (e) {
          job.state =
            controller.signal.aborted && !(e instanceof UnconfirmedTransfer) ? '取消' : '失败'
          if (job.state === '失败') job.error = (e as Error).message
        } finally {
          job.finished = Date.now()
          if (controllers.get(job.id) === controller) controllers.delete(job.id)
          publish()
        }
      })
    }
    publish()
  }
  ipcMain.handle('device-files', async (event, c: FileCommand): Promise<FileResult> => {
    if (event.senderFrame !== web.mainFrame) throw Error('无权访问设备文件')
    switch (c.action) {
      case 'prefetch': {
        const { remote, root } = device(c.location, remoteFor)
        return { snapshots: await remote?.files.prefetch(root, c.showHidden === true) }
      }
      case 'list':
        return { listing: await device(c.location, remoteFor).list(c.showHidden === true) }
      case 'preview': {
        const d = device(c.item, remoteFor)
        d.child(c.item.name)
        const read = d.remote?.files.read ?? readProjectFile
        return { file: await read(d.root, c.item.name) }
      }
      case 'image': {
        const d = device(c.item, remoteFor),
          from = d.child(c.item.name)
        if (!/\.(png|gif|jpe?g|webp|bmp|avif)$/i.test(c.item.name)) throw Error('图片格式无效')
        const dir = d.remote ? await mkdtemp(join(tmpdir(), 'aidesk-image-')) : undefined
        try {
          const path = dir ? join(dir, 'image') : from
          if (d.remote && (await d.remote.files.measure(from)).bytes > 32 * 1024 * 1024)
            throw Error('仅支持预览 32 MB 以内的图片')
          if (d.remote) await d.remote.copyPath(path, from, false, new AbortController().signal)
          const info = await lstat(path)
          if (!info.isFile() || info.size > 32 * 1024 * 1024)
            throw Error('仅支持预览 32 MB 以内的图片')
          return { image: await readFile(path) }
        } finally {
          if (dir) await rm(dir, { recursive: true, force: true })
        }
      }
      case 'rename': {
        const d = device(c.item, remoteFor)
        await d.rename(d.child(c.item.name), d.child(c.name))
        return { changed: true }
      }
      case 'delete': {
        const entries = c.items.map((item) => {
          const d = device(item, remoteFor)
          return { d, path: d.child(item.name) }
        })
        const result = await dialog.showMessageBox(win, {
          type: 'warning',
          message: '永久删除 ' + entries.length + ' 项？',
          detail: entries.map((e) => e.path).join('\n'),
          buttons: ['取消', '永久删除'],
          defaultId: 0,
          cancelId: 0
        })
        if (result.response !== 1) return {}
        for (const { d, path } of entries) await d.remove(path)
        return { changed: true }
      }
      case 'transfer': {
        if (c.items.some((i) => !supported(i.machineId, c.target.machineId, c.move)))
          throw Error('两台远端设备之间仅支持复制，请使用复制后粘贴')
        enqueue(
          c.items.map((source) => ({
            source,
            target: c.target,
            move: c.move === true,
            id: randomUUID(),
            bytes: 0,
            state: '等待'
          }))
        )
        return {}
      }
      case 'jobs':
        return { jobs: [...jobs.values()] }
      case 'cancel': {
        controllers.get(c.id)?.abort()
        const job = jobs.get(c.id)
        if (job?.state === '等待') {
          job.state = '取消'
          publish()
        }
        return {}
      }
      case 'retry': {
        const job = jobs.get(c.id)
        if (job && ['失败', '取消'].includes(job.state))
          enqueue([
            {
              ...job,
              connection: undefined,
              state: '等待',
              error: undefined,
              bytes: 0,
              total: undefined,
              started: undefined
            }
          ])
        return {}
      }
    }
  })
  function restrict(ids: Set<string>, changed: boolean) {
    for (const [id, job] of jobs) {
      if (
        [job.source, job.target].some(
          (i) => i.machineId !== 'local' && (changed || !ids.has(i.machineId))
        )
      ) {
        controllers.get(id)?.abort()
        jobs.delete(id)
      }
    }
    publish()
  }
  win.once('closed', () => {
    ipcMain.removeHandler('device-files')
    for (const controller of controllers.values()) controller.abort()
  })
  return restrict
}
