import { useLayoutEffect, useEffect, useRef, useState } from 'react'
import type { IDockviewPanelProps } from 'dockview-react'
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  RefreshCw,
  Folder,
  File,
  ChevronRight,
  PenLine
} from 'lucide-react'
import { useDesk } from '../../store/workspace'
import { childPath, crumbs, type Entry, type Item, type Listing } from '../../../../shared/browser'
import { remoteDirectories, invalidateDirectories } from './directory-cache'
import { HiddenFilesButton, useShowHidden } from './HiddenFilesButton'
import { FilePreview } from '../project-files/FilePreview'
import { FloatingPopup } from '../ui/FloatingPopup'
import {
  beginDrag,
  changed,
  destination,
  paste,
  remember,
  size,
  useFileRevision
} from './Transfers'
import { projectError } from '../../store/projects'

const columns = ['名称', '大小', '类型', '修改时间']
function type(e: Entry) {
  return e.kind === 'directory'
    ? '文件夹'
    : e.kind === 'symlink'
      ? '链接'
      : e.name.match(/\.([^.]+)$/)?.[1].toUpperCase() || '文件'
}
export function FolderPane(props: IDockviewPanelProps<{ tabId: string }>) {
  const { params } = props
  const tab = useDesk((s) => s.tabs.find((t) => t.id === params.tabId))
  const machine = useDesk((s) => s.machines.find((m) => m.id === tab?.machineId))
  const path = tab?.cwd ?? '',
    machineId = tab?.machineId ?? ''
  const location = { path, machineId }
  const showHidden = useShowHidden(machineId)
  const trail = crumbs(path)
  const history = tab?.history ?? { paths: [path], index: 0 }
  const [input, edit] = useState(false)
  const [listing, set] = useState<Listing>()
  const [error, fail] = useState('')
  const [refresh, reload] = useState(0)
  const revision = useFileRevision()
  const [selected, select] = useState<string[]>([])
  const [sort, order] = useState({ by: 0, direction: 1 })
  const [menu, show] = useState<{ x: number; y: number; entry?: Entry }>()
  const [renaming, setRenaming] = useState<Item>()
  const [rename, change] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const anchor = useRef('')
  const lastClick = useRef<
    { path: string; name: string; time: number; x: number; y: number } | undefined
  >(undefined)
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    let live = true
    fail('')
    if (!tab) return
    const cache = remoteDirectories(machineId)
    const cached = cache?.get(path)
    set(cached)
    // 缓存命中时先绘制，仍校验当前目录，并从新位置继续预取两层。
    const read = () => window.desk.files({ action: 'list', location, showHidden })
    const request = cache ? cache.list(path, read) : read()
    request.then(
      (r) => {
        if (live) {
          if (r.listing && cache) {
            if (!cached && r.listing.entries.some((e) => e.kind === 'directory'))
              void cache.preload(path)
          }
          set(r.listing)
          select((s) => s.filter((n) => r.listing?.entries.some((e) => e.name === n)))
        }
      },
      (e) => {
        if (live) {
          invalidateDirectories(machineId)
          set(undefined)
          fail(projectError(e))
        }
      }
    )
    if (cached) void cache?.preload(path)
    return () => {
      live = false
    }
  }, [path, machineId, refresh, revision, machine?.status, showHidden])
  useEffect(() => {
    select([])
    anchor.current = ''
    lastClick.current = undefined
    if (list.current) list.current.scrollTop = 0
  }, [path])
  function go(next?: string, index?: number) {
    if (!next || next === path) return
    if (!next.startsWith('/')) next = next.replaceAll('/', '\\')
    useDesk.getState().browse(machineId, next, undefined, index)
  }
  function open(e: Entry) {
    if (e.kind === 'symlink') return fail('暂不支持打开符号链接')
    if (e.kind === 'file') useDesk.getState().browse(machineId, path, e.name)
    else go(childPath(path, e.name))
  }
  const selection = new Set(selected)
  const rows = [...(listing?.entries ?? [])].sort((a, b) => {
    const cmp =
      sort.by === 1
        ? (a.size ?? 0) - (b.size ?? 0)
        : sort.by === 2
          ? type(a).localeCompare(type(b))
          : sort.by === 3
            ? (a.modified ?? 0) - (b.modified ?? 0)
            : 0
    return (
      Number(b.kind === 'directory') - Number(a.kind === 'directory') ||
      sort.direction * (cmp || a.name.localeCompare(b.name, 'zh', { numeric: true }))
    )
  })
  const items = rows
    .filter((e) => selection.has(e.name))
    .map((e) => ({ ...location, name: e.name }))
  async function action(key: string) {
    show(undefined)
    try {
      if (key === '粘贴' && !listing) return
      if (key === '粘贴') return await paste(location)
      if (!items.length) return
      if (key === '复制' || key === '剪切') return remember(items, key === '剪切')
      if (key === '重命名') {
        setRenaming(items[0])
        change(items[0].name)
        dialog.current?.showModal()
        return
      }
      if (key === '删除' && (await window.desk.files({ action: 'delete', items })).changed)
        changed()
    } catch (e) {
      fail(projectError(e))
    }
  }
  function choose(e: React.MouseEvent, name: string) {
    const names = rows.map((r) => r.name)
    if (e.shiftKey && names.includes(anchor.current)) {
      const a = names.indexOf(anchor.current),
        b = names.indexOf(name)
      select(names.slice(Math.min(a, b), Math.max(a, b) + 1))
    } else {
      anchor.current = name
      select(
        e.ctrlKey || e.metaKey
          ? selection.has(name)
            ? selected.filter((n) => n !== name)
            : [...selected, name]
          : [name]
      )
    }
  }
  return (
    <>
      {tab?.filePath && <FilePreview {...props} />}
      <div className="folder-pane" hidden={!!tab?.filePath}>
        <div className="pathbar">
          <button
            title="后退"
            disabled={!history.index}
            onClick={() => go(history.paths[history.index - 1], history.index - 1)}
          >
            <ArrowLeft />
          </button>
          <button
            title="前进"
            disabled={history.index >= history.paths.length - 1}
            onClick={() => go(history.paths[history.index + 1], history.index + 1)}
          >
            <ArrowRight />
          </button>
          <button title="上一级" disabled={trail.length < 2} onClick={() => go(trail.at(-2)?.path)}>
            <ArrowUp />
          </button>
          {input ? (
            <input
              autoFocus
              defaultValue={path}
              onFocus={(e) => e.target.select()}
              onBlur={() => edit(false)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  go(e.currentTarget.value)
                  edit(false)
                }
                if (e.key === 'Escape') edit(false)
              }}
            />
          ) : (
            <div title={path} onDoubleClick={() => edit(true)}>
              <strong>{machine?.name}</strong>
              {trail.map((t) => (
                <button key={t.path} onClick={() => go(t.path)}>
                  <ChevronRight />
                  {t.name}
                </button>
              ))}
            </div>
          )}
          <HiddenFilesButton machineId={machineId} />
          <button title="输入路径" onClick={() => edit(true)}>
            <PenLine />
          </button>
          <button
            title="刷新"
            onClick={() => {
              invalidateDirectories(machineId)
              reload((n) => n + 1)
            }}
          >
            <RefreshCw />
          </button>
        </div>
        {error && <p role="alert">{error}</p>}
        <div className="file-grid file-columns">
          {columns.map((c, by) => (
            <button
              key={c}
              onClick={() => order({ by, direction: sort.by === by ? -sort.direction : 1 })}
            >
              {c}
              {sort.by === by ? (sort.direction === 1 ? ' ↑' : ' ↓') : ''}
            </button>
          ))}
        </div>
        <div
          ref={list}
          data-file-list={params.tabId}
          className="file-rows scrollbar-sleek"
          tabIndex={0}
          {...(listing ? destination(location) : {})}
          onClick={() => {
            lastClick.current = undefined
            select([])
          }}
          onContextMenu={(e) => {
            e.preventDefault()
            select([])
            show({ x: e.clientX, y: e.clientY })
          }}
          onKeyDown={(e) => {
            const key = e.key.toLowerCase()
            if (e.ctrlKey || e.metaKey) {
              if (key === 'a') {
                e.preventDefault()
                select(rows.map((r) => r.name))
              }
              const cmd = ({ c: '复制', x: '剪切', v: '粘贴' } as Record<string, string>)[key]
              if (cmd) {
                e.preventDefault()
                void action(cmd)
              }
            } else if (key === 'delete') void action('删除')
            else if (key === 'f2' && items.length === 1) void action('重命名')
          }}
        >
          {rows.map((entry) => {
            const { name, kind } = entry,
              folder = kind === 'directory'
            return (
              <div
                key={name}
                className={'file-grid file-row ' + (selection.has(name) ? 'chosen' : '')}
                draggable={kind !== 'symlink'}
                {...(folder ? destination({ machineId, path: childPath(path, name) }) : {})}
                onDragStart={(e) => {
                  lastClick.current = undefined
                  beginDrag(e, selection.has(name) ? items : [{ ...location, name }])
                }}
                onClick={(e) => {
                  e.stopPropagation()
                  choose(e, name)
                  const previous = lastClick.current
                  const modified = e.ctrlKey || e.metaKey || e.shiftKey || e.altKey
                  // 按同一目录项识别两次点击，避免子元素切换或列表更新丢失原生 dblclick。
                  if (
                    !modified &&
                    previous?.path === path &&
                    previous.name === name &&
                    e.timeStamp - previous.time <= 500 &&
                    Math.hypot(e.clientX - previous.x, e.clientY - previous.y) <= 6
                  ) {
                    lastClick.current = undefined
                    open(entry)
                  } else {
                    lastClick.current = modified
                      ? undefined
                      : {
                          path,
                          name,
                          time: e.timeStamp,
                          x: e.clientX,
                          y: e.clientY
                        }
                  }
                }}
                onAuxClick={(e) => {
                  if (e.button === 1) open(entry)
                }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  lastClick.current = undefined
                  if (!selection.has(name)) select([name])
                  show({ x: e.clientX, y: e.clientY, entry })
                }}
              >
                <span title={name}>
                  {folder ? <Folder /> : <File />}
                  {name}
                </span>
                <span>{kind === 'file' && entry.size !== undefined ? size(entry.size) : ''}</span>
                <span>{type(entry)}</span>
                <span>
                  {entry.modified
                    ? new Date(entry.modified).toLocaleString('zh-CN', {
                        dateStyle: 'short',
                        timeStyle: 'short'
                      })
                    : ''}
                </span>
              </div>
            )
          })}
          {!rows.length && !error && <p>{listing ? '空文件夹' : '正在读取…'}</p>}
        </div>
        <footer>
          {rows.length} 项 {listing?.truncated && '（仅显示前 1000 项）'}
          {items.length > 0 && ' · 已选择 ' + items.length + ' 项'}
        </footer>
        {menu && (
          <FloatingPopup
            anchor={list.current}
            point={menu}
            label="文件操作"
            onClose={() => show(undefined)}
          >
            {menu.entry && (
              <button
                role="menuitem"
                onClick={() => {
                  open(menu.entry!)
                  show(undefined)
                }}
              >
                打开
              </button>
            )}
            {['复制', '剪切', '粘贴', '重命名', '删除'].map((key) => (
              <button
                role="menuitem"
                key={key}
                disabled={key === '重命名' ? items.length !== 1 : key !== '粘贴' && !items.length}
                onClick={() => action(key)}
              >
                {key}
              </button>
            ))}
          </FloatingPopup>
        )}
        <dialog ref={dialog}>
          <form
            onSubmit={async (e) => {
              e.preventDefault()
              dialog.current?.close()
              try {
                await window.desk.files({ action: 'rename', item: renaming!, name: rename })
                changed()
              } catch (e) {
                fail(projectError(e))
              }
            }}
          >
            <input
              aria-label="新名称"
              autoFocus
              value={rename}
              onChange={(e) => change(e.target.value)}
            />
            <button type="button" onClick={() => dialog.current?.close()}>
              取消
            </button>
            <button>重命名</button>
          </form>
        </dialog>
      </div>
    </>
  )
}
