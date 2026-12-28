import { createContext, useContext, memo, useEffect, useRef, useState } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Check, Copy, Maximize2, X } from 'lucide-react'
import 'highlight.js/styles/github.css'
import './markdown.css'

function Source({ language, text }: { language: string; text: string }) {
  const [markup, setMarkup] = useState<{ language: string; text: string; html: string }>()
  useEffect(() => {
    if (
      !language ||
      !/^[a-z0-9+#.-]+$/i.test(language) ||
      language === 'mermaid' ||
      text.length > 50000
    )
      return
    let live = true
    // 只加载常用语法，不对未知语言做自动猜测。
    void import('highlight.js/lib/common')
      .then(({ default: highlighter }) => {
        if (!live || !highlighter.getLanguage(language)) return
        const html = highlighter.highlight(text, { language, ignoreIllegals: true }).value
        setMarkup({ language, text, html })
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [language, text])
  return (
    <pre>
      {markup?.language === language && markup.text === text ? (
        <code className="hljs" dangerouslySetInnerHTML={{ __html: markup.html }} />
      ) : (
        <code>{text}</code>
      )}
    </pre>
  )
}

function Diagram({ text }: { text: string }) {
  const [image, setImage] = useState<{ source: string; url?: string }>()
  const [zoom, setZoom] = useState(100)
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    let live = true
    let url: string | undefined
    async function draw() {
      if (text.length > 50000) throw Error('Diagram too large')
      const { default: mermaid } = await import('mermaid')
      if (!live) return
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'neutral' })
      const { svg } = await mermaid.render('diagram-' + crypto.randomUUID(), text)
      if (!live) return
      // 仅以图片显示生成的 SVG，避免将模型返回的内容插入应用 DOM。
      url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
      setImage({ source: text, url })
    }
    void draw().catch(() => {
      if (live) setImage({ source: text })
    })
    return () => {
      live = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [text])
  if (image?.source !== text) return <p role="status">正在绘制图表…</p>
  if (!image.url)
    return (
      <>
        <p role="status">无法绘制图表，已显示源码。</p>
        <Source language="mermaid" text={text} />
      </>
    )
  return (
    <>
      <button
        className="diagram-preview"
        title="放大图表"
        onClick={() => {
          setZoom(100)
          dialog.current?.showModal()
        }}
      >
        <img src={image.url} alt="Mermaid 图表" onError={() => setImage({ source: text })} />
        <Maximize2 />
      </button>
      <dialog
        ref={dialog}
        className="diagram-dialog"
        aria-label="图表预览"
        onClick={(e) => {
          if (e.target === e.currentTarget) dialog.current?.close()
        }}
      >
        <div className="diagram-actions">
          <button title="缩小" disabled={zoom <= 50} onClick={() => setZoom(zoom - 25)}>
            −
          </button>
          <span>{zoom}%</span>
          <button title="放大" disabled={zoom >= 300} onClick={() => setZoom(zoom + 25)}>
            +
          </button>
          <button title="关闭预览" onClick={() => dialog.current?.close()}>
            <X />
          </button>
        </div>
        <div className="diagram-viewport">
          <img style={{ width: zoom + '%' }} src={image.url} alt="放大的 Mermaid 图表" />
        </div>
      </dialog>
    </>
  )
}

const CodeBlock = memo(function CodeBlock({
  language,
  text,
  complete
}: {
  language: string
  text: string
  complete: boolean
}) {
  const [source, showSource] = useState(false)
  const [copy, setCopy] = useState('')
  useEffect(() => {
    if (!copy) return
    const timer = window.setTimeout(() => setCopy(''), 1600)
    return () => clearTimeout(timer)
  }, [copy])
  const diagram = language === 'mermaid' && complete
  return (
    <div className="markdown-block">
      <div className="code-tools">
        <span>{language || 'text'}</span>
        {diagram && <button onClick={() => showSource(!source)}>{source ? '图表' : '源码'}</button>}
        <button
          title="复制代码"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(text)
              setCopy('已复制')
            } catch {
              setCopy('复制失败')
            }
          }}
        >
          {copy === '已复制' ? <Check /> : <Copy />}
          {copy || '复制'}
        </button>
      </div>
      {diagram && !source ? (
        <Diagram text={text} />
      ) : (
        <Source language={complete ? language : ''} text={text} />
      )}
    </div>
  )
})

// 保持 pre 组件身份稳定，流式追加文字时已完成的图表不会重新挂载。
const MarkdownText = createContext('')
const MarkdownPre: Components['pre'] = ({ node, children }) => {
  const text = useContext(MarkdownText)
  const code = node?.children[0]
  if (code?.type !== 'element' || code.tagName !== 'code') return <pre>{children}</pre>
  const language =
    String(code.properties.className ?? '')
      .match(/language-([^\s,]+)/)?.[1]
      ?.toLowerCase() ?? ''
  const value = code.children
    .map((child) => (child.type === 'text' ? child.value : ''))
    .join('')
    .replace(/\n$/, '')
  // Markdown 解析器也会为未闭合的流式围栏创建 pre 节点。
  const raw = text.slice(node?.position?.start.offset, node?.position?.end.offset)
  const fence = raw.match(/^(`{3,}|~{3,})/)?.[1]
  const complete =
    !fence ||
    new RegExp('(?:^|\\n)[ >\\t]*' + fence[0] + '{' + fence.length + ',}[ \\t]*$').test(raw)
  return <CodeBlock language={language} text={value} complete={complete} />
}
const WebLink: Components['a'] = ({ href, children }) => {
  const [failed, setFailed] = useState(false)
  if (!href || !/^https?:\/\//i.test(href)) return <span>{children}</span>
  return (
    <>
      <a
        className="chat-link"
        href={href}
        title={href}
        onClick={(event) => {
          event.preventDefault()
          setFailed(false)
          void window.desk.openWebLink(href).catch(() => setFailed(true))
        }}
      >
        {children}
      </a>
      {failed && <small role="alert"> 无法打开链接</small>}
    </>
  )
}

export const MarkdownMessage = memo(function MarkdownMessage({ text }: { text: string }) {
  return (
    <MarkdownText.Provider value={text}>
      <div className="chat-markdown">
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ pre: MarkdownPre, a: WebLink }}>
          {text}
        </ReactMarkdown>
      </div>
    </MarkdownText.Provider>
  )
})
