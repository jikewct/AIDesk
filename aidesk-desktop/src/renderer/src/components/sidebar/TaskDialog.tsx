import { useEffect, useRef, useState } from 'react'
import { FolderOpen, FolderPlus, Pencil, Trash2, X } from 'lucide-react'
import { DirectoryPicker } from './DirectoryPicker'
import { LOCAL_MACHINE, type Directory } from '../../../../shared/api'
import { useDesk } from '../../store/workspace'

function message(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+': (?:Error: )?/,
    ''
  )
}

export function TaskDialog() {
  const { dialog, machines, tasks, tabs, editTask, saveTask, deleteTask } = useDesk()
  const ref = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState('')
  const [cwd, setCwd] = useState('')
  const [error, setError] = useState('')
  const [directoryPicker, setDirectoryPicker] = useState(false)
  const [busy, setBusy] = useState<'choose' | 'save'>()
  const autoName = useRef('')
  const task = tasks.find((t) => t.id === dialog?.taskId)
  useEffect(() => {
    setName(task?.name ?? '')
    setCwd(task?.cwd ?? '')
    setError('')
    setDirectoryPicker(false)
    autoName.current = ''
    if (dialog) ref.current?.showModal()
    else ref.current?.close()
  }, [dialog, task?.id])
  const machine = machines.find((m) => m.id === dialog?.machineId)
  const deleting = dialog?.mode === 'delete'
  const creating = dialog?.mode === 'create'
  const local = dialog?.machineId === LOCAL_MACHINE.id
  const title = deleting ? '移除项目' : dialog?.mode === 'rename' ? '重命名项目' : '新建项目'
  const Icon = deleting ? Trash2 : task ? Pencil : FolderPlus
  const running = tabs.filter(
    (t) => t.taskId === task?.id && t.kind === 'terminal' && !t.ended
  ).length
  function selectDirectory(directory: Directory) {
    setCwd(directory.path)
    const previous = autoName.current
    setName((value) => (!value.trim() || value === previous ? directory.name.slice(0, 80) : value))
    autoName.current = directory.name.slice(0, 80)
    setDirectoryPicker(false)
  }
  async function choose() {
    if (!dialog || busy) return
    if (!local) {
      setError('')
      setDirectoryPicker(true)
      return
    }
    setBusy('choose')
    setError('')
    try {
      const directory = await window.desk.chooseDirectory({ machineId: dialog.machineId })
      if (directory) selectDirectory(directory)
    } catch (error) {
      setError(message(error))
    } finally {
      setBusy(undefined)
    }
  }
  return (
    <>
      <dialog
        ref={ref}
        className="task-dialog"
        aria-labelledby="task-dialog-title"
        onCancel={(event) => {
          if (busy) event.preventDefault()
          else editTask()
        }}
      >
        {dialog && (
          <form
            onSubmit={async (event) => {
              event.preventDefault()
              if (busy) return
              setBusy('save')
              setError('')
              try {
                if (deleting && task) return await deleteTask(task.id)
                await saveTask({
                  autoName: autoName.current,
                  machineId: dialog.machineId,
                  name,
                  taskId: task?.id,
                  cwd: cwd || undefined
                })
              } catch (error) {
                setError(message(error))
              } finally {
                setBusy(undefined)
              }
            }}
          >
            <header>
              <span className="dialog-icon">
                <Icon />
              </span>
              <strong id="task-dialog-title">{title}</strong>
              <button type="button" title="关闭对话框" disabled={!!busy} onClick={() => editTask()}>
                <X />
              </button>
            </header>
            {deleting ? (
              <p>
                确定删除「{task?.name}」？
                {running
                  ? `这将结束该项目的 ${running} 个运行中终端。`
                  : '该项目的标签和布局会被移除。'}
                仅从列表移除，文件和历史会话会保留。
              </p>
            ) : (
              <>
                <p>设备 · {machine?.name}</p>
                {(creating || cwd) && (
                  <div className="field-label">
                    <label htmlFor="project-directory">项目目录</label>
                    <div className="directory-field">
                      <FolderOpen />
                      <input
                        id="project-directory"
                        name="cwd"
                        value={cwd}
                        readOnly
                        title={cwd}
                        placeholder={
                          local ? '选择本机上的项目文件夹' : '选择远程设备上的项目文件夹'
                        }
                      />
                      {creating && (
                        <button type="button" disabled={!!busy} onClick={choose}>
                          {busy === 'choose' ? '选择中…' : '选择目录'}
                        </button>
                      )}
                    </div>
                  </div>
                )}
                <label className="field-label">
                  项目名称
                  <input
                    name="name"
                    placeholder="例如：AIDesk 开发"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    required
                    maxLength={80}
                    autoFocus
                    disabled={!!busy}
                    pattern=".*\S.*"
                  />
                </label>
                <small>
                  {cwd
                    ? '新建终端将从此目录启动，不会移动或修改项目文件。'
                    : '每个项目拥有独立的标签页和分屏布局。'}
                </small>
              </>
            )}
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <footer>
              <button type="button" disabled={!!busy} onClick={() => editTask()}>
                取消
              </button>
              <button
                className={deleting ? 'danger' : 'primary'}
                disabled={!!busy || (!deleting && (!name.trim() || (creating && !cwd)))}
              >
                {busy === 'save' ? '正在检查…' : deleting ? '移除项目' : task ? '保存' : '创建项目'}
              </button>
            </footer>
          </form>
        )}
      </dialog>
      {directoryPicker && dialog && (
        <DirectoryPicker
          machineId={dialog.machineId}
          initialPath={cwd || undefined}
          onSelect={selectDirectory}
          onClose={() => setDirectoryPicker(false)}
        />
      )}
    </>
  )
}
