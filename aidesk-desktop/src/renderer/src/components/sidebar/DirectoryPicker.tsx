import { useEffect, useRef, useState } from 'react'
import { ArrowUp, Folder, FolderPlus, Home, RefreshCw, X } from 'lucide-react'
import type { Directory, DirectoryListing } from '../../../../shared/api'

function errorMessage(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+': (?:Error: )?/,
    ''
  )
}
export function DirectoryPicker({
  machineId,
  initialPath,
  onSelect,
  onClose
}: {
  machineId: string
  initialPath?: string
  onSelect: (directory: Directory) => void
  onClose: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const serial = useRef(0)
  const [listing, setListing] = useState<DirectoryListing>()
  const [path, setPath] = useState(initialPath ?? '')
  const [name, setName] = useState('')
  const [creating, setCreating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function load(target?: string) {
    const id = ++serial.current
    setBusy(true)
    setError('')
    try {
      const result = await window.desk.listDirectory({ machineId, path: target || undefined })
      if (serial.current !== id) return
      setListing(result)
      setPath(result.path)
    } catch (error) {
      if (serial.current === id) setError(errorMessage(error))
    } finally {
      if (serial.current === id) setBusy(false)
    }
  }
  useEffect(() => {
    ref.current?.showModal()
    void load(initialPath)
    return () => {
      serial.current++
    }
  }, [machineId])
  async function create() {
    if (!listing || busy || !name.trim()) return
    const id = ++serial.current
    setBusy(true)
    setError('')
    try {
      const directory = await window.desk.createDirectory({
        machineId,
        parentPath: listing.path,
        name
      })
      if (serial.current !== id) return
      setName('')
      setCreating(false)
      await load(directory.path)
    } catch (error) {
      if (serial.current === id) setError(errorMessage(error))
    } finally {
      if (serial.current === id) setBusy(false)
    }
  }
  return (
    <dialog
      ref={ref}
      className="directory-picker"
      aria-labelledby="directory-picker-title"
      onCancel={onClose}
    >
      <header>
        <Folder />
        <strong id="directory-picker-title">选择远程项目目录</strong>
        <button title="关闭目录选择" onClick={onClose}>
          <X />
        </button>
      </header>
      <div className="directory-toolbar">
        <button title="远程用户主目录" disabled={busy} onClick={() => load(listing?.homePath)}>
          <Home />
        </button>
        <button
          title="上级目录"
          disabled={busy || !listing?.parentPath}
          onClick={() => load(listing?.parentPath ?? undefined)}
        >
          <ArrowUp />
        </button>
        <form
          onSubmit={(event) => {
            event.preventDefault()
            void load(path)
          }}
        >
          <input
            aria-label="远程目录路径"
            value={path}
            onChange={(event) => setPath(event.target.value)}
            placeholder="输入远程绝对路径"
            disabled={busy}
          />
          <button disabled={busy || !path}>前往</button>
        </form>
        <button title="刷新目录" disabled={busy} onClick={() => load(listing?.path)}>
          <RefreshCw />
        </button>
      </div>
      <div className="directory-roots">
        {listing?.roots.map((root) => (
          <button key={root.path} disabled={busy} onClick={() => load(root.path)}>
            <Folder />
            {root.name}
          </button>
        ))}
        <button
          className="create-folder-trigger"
          disabled={busy || !listing}
          onClick={() => setCreating(!creating)}
        >
          <FolderPlus />
          新建文件夹
        </button>
      </div>
      {creating && (
        <form
          className="new-directory-form"
          onSubmit={(event) => {
            event.preventDefault()
            void create()
          }}
        >
          <input
            aria-label="新文件夹名称"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="文件夹名称"
            autoFocus
            disabled={busy}
            required
            maxLength={255}
          />
          <button disabled={busy || !name.trim()}>创建文件夹</button>
          <button type="button" disabled={busy} onClick={() => setCreating(false)}>
            取消新建
          </button>
        </form>
      )}
      {error && (
        <p className="form-error directory-error" role="alert">
          {error}
        </p>
      )}
      <div className="directory-entries scrollbar-sleek" aria-busy={busy}>
        {busy ? (
          <p>正在读取远程目录…</p>
        ) : listing?.entries.length ? (
          listing.entries.map((entry) => (
            <button key={entry.path} title={entry.path} onClick={() => load(entry.path)}>
              <Folder />
              <span>{entry.name}</span>
            </button>
          ))
        ) : (
          listing && <p>当前目录没有子文件夹</p>
        )}
      </div>
      {listing?.truncated && (
        <p className="directory-limit">仅显示前 1000 个目录，可输入完整路径前往其他目录。</p>
      )}
      <footer>
        <span title={listing?.path}>{listing?.path}</span>
        <button onClick={onClose}>取消</button>
        <button
          className="primary"
          disabled={busy || !listing || !!error}
          onClick={() => listing && onSelect({ path: listing.path, name: listing.name })}
        >
          选择此目录
        </button>
      </footer>
    </dialog>
  )
}
