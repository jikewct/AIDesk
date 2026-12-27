import { useEffect, useState } from 'react'
import type { IDockviewPanelProps } from 'dockview-react'
import { FileText, RefreshCw } from 'lucide-react'
import type { ProjectFile } from '../../../../shared/project-files'
import { useDesk } from '../../store/workspace'

export function FilePreview({ params }: IDockviewPanelProps<{ tabId: string }>) {
  const tab = useDesk((state) => state.tabs.find((tab) => tab.id === params.tabId))
  const [file, setFile] = useState<ProjectFile>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (!tab?.cwd || tab.filePath === undefined) return
    let alive = true
    setLoading(true)
    setError('')
    void window.desk
      .readProjectFile({ machineId: tab.machineId, root: tab.cwd, relativePath: tab.filePath })
      .then((result) => {
        if (alive) setFile(result)
      })
      .catch((error) => {
        if (alive)
          setError(
            String(error.message).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
          )
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [tab?.machineId, tab?.cwd, tab?.filePath, revision])
  const lines = file?.content.split('\n') ?? []
  const clipped = lines.length > 10000
  return (
    <div className="file-preview" data-file-preview={tab?.filePath}>
      <header>
        <FileText />
        <span title={tab?.filePath}>{tab?.filePath}</span>
        <small>只读预览</small>
        <button title="刷新文件内容" onClick={() => setRevision(revision + 1)}>
          <RefreshCw className={loading ? 'spin' : ''} />
        </button>
      </header>
      {loading ? (
        <div className="file-preview-empty">正在读取文件…</div>
      ) : error ? (
        <div className="file-preview-empty" role="alert">
          {error}
          <button onClick={() => setRevision(revision + 1)}>重试</button>
        </div>
      ) : file?.kind === 'binary' ? (
        <div className="file-preview-empty">
          <FileText />
          <p>此文件为二进制文件或非 UTF-8 文本，暂不支持预览</p>
          <small>{file.size.toLocaleString()} 字节</small>
        </div>
      ) : (
        <div className="file-preview-content scrollbar-sleek">
          <pre className="file-preview-numbers" aria-hidden="true">
            {lines
              .slice(0, 10000)
              .map((_, index) => index + 1)
              .join('\n')}
          </pre>
          <pre className="file-preview-code">{lines.slice(0, 10000).join('\n')}</pre>
        </div>
      )}
      {file && !loading && !error && (
        <footer>
          <span>{file.kind === 'text' ? 'UTF-8' : '二进制'}</span>
          <span>{file.size.toLocaleString()} 字节</span>
          {(file.truncated || clipped) && <span>仅预览前 256 KB / 10000 行</span>}
        </footer>
      )}
    </div>
  )
}
