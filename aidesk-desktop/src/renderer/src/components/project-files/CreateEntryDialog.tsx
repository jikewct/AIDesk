import { useEffect, useRef, useState } from 'react'
import { FilePlus2, FolderPlus, X } from 'lucide-react'
import type { ProjectEntry } from '../../../../shared/project-files'

export function CreateEntryDialog({
  root,
  machineId,
  parent,
  kind,
  onClose,
  onCreated
}: {
  root: string
  machineId: string
  parent: string
  kind: 'file' | 'directory'
  onClose: () => void
  onCreated: (entry: ProjectEntry) => Promise<void>
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const folder = kind === 'directory'
  useEffect(() => {
    ref.current?.showModal()
  }, [])
  return (
    <dialog
      ref={ref}
      className="project-create-dialog"
      aria-labelledby="project-create-title"
      onCancel={(event) => {
        if (busy) event.preventDefault()
        else onClose()
      }}
    >
      <form
        onSubmit={async (event) => {
          event.preventDefault()
          if (busy || !name.trim()) return
          setBusy(true)
          setError('')
          try {
            const entry = await window.desk.createProjectEntry({
              machineId,
              root,
              relativePath: parent,
              name,
              kind
            })
            await onCreated(entry)
            onClose()
          } catch (error) {
            setError(
              String((error as Error).message).replace(
                /^Error invoking remote method '[^']+': (?:Error: )?/,
                ''
              )
            )
          } finally {
            setBusy(false)
          }
        }}
      >
        <header>
          {folder ? <FolderPlus /> : <FilePlus2 />}
          <strong id="project-create-title">{folder ? '新建文件夹' : '新建文件'}</strong>
          <button type="button" title="关闭新建窗口" disabled={busy} onClick={onClose}>
            <X />
          </button>
        </header>
        <p className="project-create-location" title={parent || root}>
          位置 · {parent || root}
        </p>
        <label className="field-label">
          {folder ? '文件夹名称' : '文件名称'}
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            autoFocus
            required
            maxLength={255}
            disabled={busy}
            placeholder={folder ? '例如：components' : '例如：index.ts'}
          />
        </label>
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        <footer>
          <button type="button" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button className="primary" disabled={busy || !name.trim()}>
            {busy ? '正在创建…' : '创建'}
          </button>
        </footer>
      </form>
    </dialog>
  )
}
