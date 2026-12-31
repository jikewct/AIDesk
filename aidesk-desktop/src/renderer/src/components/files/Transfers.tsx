import { useEffect, useState } from 'react'
import { ArrowDownUp, ChevronUp, File, Folder, ArrowRight, CircleX } from 'lucide-react'
import { useDesk } from '../../store/workspace'
import { type Item, type Location, type Transfer } from '../../../../shared/browser'
import { invalidateDirectories } from './directory-cache'
import './files.css'
let dragged: Item[] = []
let clipboard: { items: Item[]; move: boolean } | undefined
export function remember(items: Item[], move: boolean) {
  clipboard = { items, move }
}
export function beginDrag(e: React.DragEvent, items: Item[]) {
  dragged = items
  e.dataTransfer.effectAllowed = 'copy'
  e.dataTransfer.setData('application/x-aidesk-items', 'files')
}
export function destination(location: Location) {
  return { 'data-copy-to': JSON.stringify(location) }
}
let pendingRefresh: number | undefined
export function changed() {
  invalidateDirectories()
  if (pendingRefresh !== undefined) return
  pendingRefresh = window.setTimeout(() => {
    pendingRefresh = undefined
    window.dispatchEvent(new Event('aidesk-files-changed'))
  }, 180)
}
export function useFileRevision() {
  const [revision, set] = useState(0)
  useEffect(() => {
    const update = () => set((n) => n + 1)
    window.addEventListener('aidesk-files-changed', update)
    return () => window.removeEventListener('aidesk-files-changed', update)
  }, [])
  return revision
}
export function size(n: number) {
  const i = Math.min(4, Math.floor(Math.log(Math.max(1, n)) / Math.log(1024)))
  return (n / 1024 ** i).toFixed(i ? 1 : 0) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][i]
}
export async function paste(target: Location) {
  const batch = clipboard
  if (!batch) return
  await window.desk.files({ action: 'transfer', ...batch, target })
  if (batch.move && batch === clipboard) clipboard = undefined
}
function label(target: Location) {
  return (
    (useDesk.getState().machines.find((m) => m.id === target.machineId)?.name ?? target.machineId) +
    ' · ' +
    target.path
  )
}
function CurrentTransfer({
  job,
  open,
  toggle
}: {
  job: Transfer
  open: boolean
  toggle: () => void
}) {
  const machines = useDesk((s) => s.machines)
  const [, tick] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => tick(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const name = (id: string) => machines.find((m) => m.id === id)?.name ?? id
  const rate =
    job.started && job.bytes
      ? (job.bytes * 1000) / Math.max((job.finished ?? Date.now()) - job.started, 1)
      : 0
  const seconds = rate && job.total ? Math.max(0, Math.ceil((job.total - job.bytes) / rate)) : 0
  const eta = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((v) => String(v).padStart(2, '0'))
    .join(':')
  const source = job.source.machineId,
    target = job.target.machineId
  const sourceName =
    source === target
      ? job.source.path.split(/[\\/]/).filter(Boolean).at(-1) || job.source.path
      : name(source)
  const targetName =
    source === target
      ? job.target.path.split(/[\\/]/).filter(Boolean).at(-1) || job.target.path
      : name(target)
  const direction =
    source === target
      ? job.move
        ? '移动'
        : '复制'
      : source === 'local'
        ? '上传'
        : target === 'local'
          ? '下载'
          : job.connection === 'direct'
            ? '直连'
            : job.connection === 'relay'
              ? '中继'
              : '互传'
  const percent = job.total ? Math.min(100, Math.floor((job.bytes * 100) / job.total)) : undefined
  return (
    <div className="transfer-current">
      <button
        className="transfer-summary"
        aria-expanded={open}
        title={label(job.source) + ' → ' + label(job.target)}
        onClick={toggle}
      >
        {job.folder ? <Folder /> : <File />}
        <strong title={job.source.name}>{job.source.name}</strong>
        <span className="transfer-direction">
          {direction} · {sourceName} <ArrowRight /> {targetName}
        </span>
        <progress
          aria-label="传输进度"
          max={job.total || 1}
          value={job.total ? job.bytes : undefined}
        />
        <span>
          {job.phase && job.phase !== '正在传输'
            ? job.phase
            : percent === undefined
              ? '准备中'
              : percent + '%'}
        </span>
        {rate > 0 && <span className="transfer-rate">{size(rate)}/s</span>}
        <span className="transfer-eta">
          {seconds ? '剩余 ' + eta : percent === 100 ? '正在完成' : ''}
        </span>
      </button>
      <button title="取消传输" onClick={() => window.desk.files({ action: 'cancel', id: job.id })}>
        <CircleX />
      </button>
      <button title={open ? '收起传输任务' : '展开传输任务'} onClick={toggle}>
        <ChevronUp style={{ transform: open ? 'rotate(180deg)' : '' }} />
      </button>
    </div>
  )
}
export function Transfers() {
  const [jobs, set] = useState<Transfer[]>([])
  const [open, expand] = useState(false)
  const [hint, show] = useState('')
  const active = useDesk((s) => s.view === '文件')
  const scope = useDesk((s) => s.account?.scope)
  useEffect(() => {
    clipboard = undefined
    dragged = []
  }, [scope])
  useEffect(() => {
    let alive = true
    let previous = new Map<string, string>()
    function receive(list: Transfer[]) {
      if (!alive) return
      if (list.some((j) => j.state === '完成' && previous.get(j.id) !== j.state)) changed()
      if (list.some((j) => j.state === '失败' && previous.get(j.id) !== j.state)) expand(true)
      previous = new Map(list.map((j) => [j.id, j.state]))
      set(list)
    }
    void window.desk.files({ action: 'jobs' }).then((r) => receive(r.jobs ?? []))
    const unsubscribe = window.desk.onTransfers(receive)
    return () => {
      alive = false
      unsubscribe()
    }
  }, [])
  useEffect(() => {
    if (!active) return
    // 只截获应用内文件拖放。Tab 拖拽完整交给 Dockview。
    let last: HTMLElement | null = null,
      timer: number | undefined
    function reset() {
      clearTimeout(timer)
      last?.classList.remove('copy-over')
      last = null
      show('')
      dragged = []
    }
    function handle(e: DragEvent) {
      if (!dragged.length || !e.dataTransfer?.types.includes('application/x-aidesk-items')) return
      e.stopPropagation()
      e.preventDefault()
      const el = (e.target as HTMLElement).closest<HTMLElement>('[data-copy-to]')
      const target: Location | undefined = el && JSON.parse(el.dataset.copyTo!)
      const valid = !!target
      e.dataTransfer.dropEffect = valid ? 'copy' : 'none'
      if (last !== el) {
        last?.classList.remove('copy-over')
        clearTimeout(timer)
        last = el
        if (valid && el) {
          el.classList.add('copy-over')
          if (el.dataset.folderTab) timer = window.setTimeout(() => el.click(), 480)
        }
      }
      show(target ? '复制到 ' + label(target) : '目标不可用')
      if (e.type === 'drop') {
        if (target && valid)
          void window.desk
            .files({ action: 'transfer', items: dragged, target, move: false })
            .catch((e) => show(e.message))
        reset()
      }
    }
    window.addEventListener('dragover', handle, true)
    window.addEventListener('drop', handle, true)
    window.addEventListener('dragend', reset, true)
    return () => {
      reset()
      window.removeEventListener('dragover', handle, true)
      window.removeEventListener('drop', handle, true)
      window.removeEventListener('dragend', reset, true)
    }
  }, [active])
  const running = jobs.filter((j) => j.state === '等待' || j.state === '传输中')
  const current = running.find((j) => j.state === '传输中')
  if (!jobs.length && !hint) return null
  return (
    <div className="transfers">
      {current && !hint ? (
        <CurrentTransfer key={current.id} job={current} open={open} toggle={() => expand(!open)} />
      ) : (
        <button onClick={() => expand(!open)}>
          <ArrowDownUp />
          {hint ||
            '传输任务　进行中 ' +
              running.length +
              '　已完成 ' +
              jobs.filter((j) => j.state === '完成').length +
              '　失败 ' +
              jobs.filter((j) => j.state === '失败').length +
              ''}
          <ChevronUp style={{ transform: open ? 'rotate(180deg)' : '' }} />
        </button>
      )}
      {current?.folder && !hint && (
        <div className="transfer-current-file" title={current.currentFile}>
          {current.phase === '正在传输'
            ? current.currentFile
              ? '最近传输  ' + current.currentFile
              : '正在读取文件…'
            : (current.phase ?? '准备中') + '…'}
        </div>
      )}
      {open && (
        <div>
          {jobs
            .slice()
            .reverse()
            .filter((j) => j.id !== current?.id)
            .map((j) => (
              <div className="transfer-job" key={j.id}>
                <strong>{j.source.name}</strong>
                <span>{j.state}</span>
                {running.includes(j) ? (
                  <button onClick={() => window.desk.files({ action: 'cancel', id: j.id })}>
                    取消
                  </button>
                ) : (
                  ['失败', '取消'].includes(j.state) && (
                    <button onClick={() => window.desk.files({ action: 'retry', id: j.id })}>
                      重试
                    </button>
                  )
                )}
                <small>
                  {label(j.source)} → {label(j.target)} {j.error}
                </small>
              </div>
            ))}
        </div>
      )}
    </div>
  )
}
