import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowLeft,
  ChevronRight,
  RotateCcw,
  Search,
  Settings,
  SquareTerminal,
  X
} from 'lucide-react'
import { defaults, terminalOptions, useTerminalSettings } from '../../store/terminal-settings'
import { version } from '../../../../../package.json'
import './settings.css'

function Row({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <div className="pref-row">
      <div>
        <strong>{title}</strong>
        {hint && <p>{hint}</p>}
      </div>
      {children}
    </div>
  )
}
function Switch({
  title,
  hint,
  value,
  onChange
}: {
  title: string
  hint?: string
  value: boolean
  onChange: (v: boolean) => void
}) {
  return (
    <Row title={title} hint={hint}>
      <button
        type="button"
        className="pref-switch"
        role="switch"
        aria-label={title}
        aria-checked={value}
        onClick={() => onChange(!value)}
      />
    </Row>
  )
}
function Segments<T extends string>({
  label,
  value,
  items,
  change
}: {
  label: string
  value: T
  items: Record<T, string>
  change: (v: T) => void
}) {
  return (
    <div className="segments" role="group" aria-label={label}>
      {(Object.keys(items) as T[]).map((key) => (
        <button key={key} aria-pressed={value === key} onClick={() => change(key)}>
          {items[key]}
        </button>
      ))}
    </div>
  )
}
function Slider({
  title,
  value,
  min,
  max,
  step,
  suffix = '',
  change
}: {
  title: string
  value: number
  min: number
  max: number
  step: number
  suffix?: string
  change: (v: number) => void
}) {
  return (
    <label className="pref-slider">
      <span>
        {title}
        <output>
          {value}
          {suffix}
        </output>
      </span>
      <input
        aria-label={title}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => change(e.target.valueAsNumber)}
      />
    </label>
  )
}
function SoftwareUpdate() {
  const [status, setStatus] = useState<import('../../../../shared/api').UpdateStatus>()
  useEffect(() => {
    const refresh = () => void window.desk.softwareUpdate!('status').then(setStatus)
    refresh()
    const timer = setInterval(refresh, 1000)
    return () => clearInterval(timer)
  }, [])
  return (
    <Row title={status ? '当前版本 ' + status.version : '读取版本中…'} hint={status?.detail}>
      <div className="segments">
        <button
          disabled={!status || status.busy}
          onClick={() => void window.desk.softwareUpdate!('click').then(setStatus)}
        >
          {status?.label ?? '检查更新'}
        </button>
      </div>
    </Row>
  )
}

function WindowsService() {
  const [status, setStatus] = useState({ installed: false, message: '正在查询…' })
  const [busy, setBusy] = useState(true)
  async function request(action: 'status' | 'install' | 'uninstall') {
    setBusy(true)
    try {
      setStatus(await window.desk.windowsService!(action))
    } catch {
      setStatus((old) => ({ ...old, message: '操作未完成，请检查管理员授权和服务状态。' }))
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    void request('status')
  }, [])
  return (
    <Row title="Windows 桌面服务" hint={status.message}>
      <div className="segments">
        <button disabled={busy} onClick={() => void request('status')}>
          刷新
        </button>
        <button disabled={busy} onClick={() => void request('install')}>
          {status.installed ? '更新' : '安装'}
        </button>
        {status.installed && (
          <button disabled={busy} onClick={() => void request('uninstall')}>
            卸载
          </button>
        )}
      </div>
    </Row>
  )
}

export function SettingsDialog({ close }: { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [query, search] = useState('')
  const [shells, setShells] = useState<{ system: string; choices: string[] }>()
  const { values: p, update } = useTerminalSettings()
  const options = terminalOptions(p)
  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    window.desk.shells().then(setShells)
    return () => node.close()
  }, [])
  const terminalGroups = [
    {
      title: '终端 Shell',
      hint: '选择新建本地终端使用的 Shell。远端终端沿用远端机器的配置。',
      keywords: '系统 自定义 登录 shell',
      body: (
        <Row title="本地 Shell">
          <select
            aria-label="本地 Shell"
            disabled={!shells}
            value={p.shell}
            onChange={(e) => update({ shell: e.target.value })}
          >
            <option value="">系统默认{shells ? '（' + shells.system + '）' : ''}</option>
            {shells?.choices.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </Row>
      )
    },
    {
      title: '外观',
      hint: '预览字体和配色。修改会同步到本地和远端终端。',
      keywords: '字体 主题 字号 行高 光标 闪烁 浅色 深色',
      body: (
        <>
          <div
            className="pref-preview"
            style={{
              background: options.theme?.background,
              color: options.theme?.foreground,
              fontFamily: options.fontFamily,
              fontSize: p.fontSize,
              lineHeight: p.lineHeight
            }}
          >
            <span style={{ color: options.theme?.blue }}>~/AIDesk</span>{' '}
            <span style={{ color: options.theme?.magenta }}>main</span> $ echo hello
            <br />
            hello
            <br />
            <span style={{ color: options.theme?.green }}>$</span>{' '}
            <span
              className={'sample-cursor ' + p.cursorStyle + (p.cursorBlink ? ' blinking' : '')}
            />
          </div>
          <Row title="终端主题">
            <Segments
              label="终端主题"
              items={{ light: '浅色', dark: '深色' }}
              value={p.theme}
              change={(theme) => update({ theme })}
            />
          </Row>
          <Row title="字体">
            <select
              aria-label="字体"
              value={p.font}
              onChange={(e) => update({ font: e.target.value })}
            >
              {['Menlo', 'Monaco', 'Courier New', 'Consolas', 'SF Mono', 'JetBrains Mono'].map(
                (f) => (
                  <option key={f}>{f}</option>
                )
              )}
            </select>
          </Row>
          <div className="slider-pair">
            <Slider
              title="字号"
              min={10}
              max={24}
              step={1}
              value={p.fontSize}
              suffix=" px"
              change={(fontSize) => update({ fontSize })}
            />
            <Slider
              title="行高"
              min={1}
              max={1.8}
              step={0.05}
              value={p.lineHeight}
              suffix="×"
              change={(lineHeight) => update({ lineHeight })}
            />
          </div>
          <Row title="光标样式">
            <Segments
              label="光标样式"
              items={{ block: '方块', bar: '竖线', underline: '下划线' }}
              value={p.cursorStyle}
              change={(cursorStyle) => update({ cursorStyle })}
            />
          </Row>
          <Switch
            title="光标闪烁"
            value={p.cursorBlink}
            onChange={(cursorBlink) => update({ cursorBlink })}
          />
        </>
      )
    },
    {
      title: '渲染',
      hint: '调整终端的绘制方式与文本可读性。',
      keywords: 'GPU 加速 WebGL DOM 色彩对比 粗体 亮色 内嵌图像 SIXEL iTerm2',
      body: (
        <>
          <Row title="GPU 加速" hint="自动模式优先使用硬件 WebGL，不可用时回退到 DOM。">
            <Segments
              label="GPU 加速"
              value={p.gpu}
              items={{ auto: '自动', on: '开', off: '关' }}
              change={(gpu) => update({ gpu })}
            />
          </Row>
          <Row title="色彩对比" hint="根据终端背景调整低对比度文字。">
            <Segments
              label="色彩对比"
              value={p.contrast}
              items={{ auto: '自动', off: '关闭', custom: '自定义' }}
              change={(contrast) => update({ contrast })}
            />
          </Row>
          {p.contrast === 'custom' && (
            <Slider
              title="最低对比度"
              value={p.minimumContrast}
              min={1}
              max={21}
              step={0.5}
              suffix=" : 1"
              change={(minimumContrast) => update({ minimumContrast })}
            />
          )}
          <Switch
            title="以亮色绘制粗体文本"
            hint="为粗体文本使用八种基础 ANSI 颜色的明亮版本。"
            value={p.brightBold}
            onChange={(brightBold) => update({ brightBold })}
          />
          <Switch
            title="内嵌图像"
            hint="显示终端输出中的 SIXEL 和 iTerm2 图像。"
            value={p.images}
            onChange={(images) => update({ images })}
          />
        </>
      )
    },
    {
      title: '终端交互',
      hint: '设置滚动、历史输出和剪贴板行为。',
      keywords: '滚动速度 普通 快速 Alt 回滚 历史 缓冲 输入 复制 选中 剪贴板',
      body: (
        <>
          <Row title="滚动速度" hint="按住 Alt 或 Option 滚动时使用快速倍率。">
            <button
              className="reset"
              onClick={() =>
                update({
                  scrollSensitivity: defaults.scrollSensitivity,
                  fastScrollSensitivity: defaults.fastScrollSensitivity
                })
              }
            >
              <RotateCcw />
              重置
            </button>
          </Row>
          <div className="slider-pair">
            <Slider
              title="普通"
              min={0.25}
              max={4}
              step={0.05}
              suffix="×"
              value={p.scrollSensitivity}
              change={(scrollSensitivity) => update({ scrollSensitivity })}
            />
            <Slider
              title="快速"
              min={1}
              max={10}
              step={0.5}
              suffix="×"
              value={p.fastScrollSensitivity}
              change={(fastScrollSensitivity) => update({ fastScrollSensitivity })}
            />
          </div>
          <Row title="回滚行数" hint="调低上限会移除超出范围的历史输出。">
            <select
              aria-label="回滚行数"
              value={p.scrollback}
              onChange={(e) => update({ scrollback: Number(e.target.value) })}
            >
              {[1000, 5000, 10000, 20000, 50000].map((n) => (
                <option key={n} value={n}>
                  {n.toLocaleString()} 行
                </option>
              ))}
            </select>
          </Row>
          <Switch
            title="输入时滚动到底部"
            value={p.scrollOnUserInput}
            onChange={(scrollOnUserInput) => update({ scrollOnUserInput })}
          />
          <Switch
            title="选中后自动复制"
            hint="将选中的终端文本复制到本机剪贴板。"
            value={p.copyOnSelect}
            onChange={(copyOnSelect) => update({ copyOnSelect })}
          />
        </>
      )
    }
  ]
  const generalGroups = [
    {
      title: '软件更新',
      hint: window.desk.softwareUpdate
        ? '自动下载新版本，确认后重启安装。'
        : '当前构建不支持在线更新。',
      keywords: '检查更新 版本 下载',
      body: window.desk.softwareUpdate ? (
        <SoftwareUpdate />
      ) : (
        <Row title={'当前版本 ' + version}>
          <div className="segments">
            <button disabled>检查更新</button>
          </div>
        </Row>
      )
    },
    ...(window.desk.windowsService
      ? [
          {
            title: 'Windows 远程控制',
            hint: '可选的 Helper 支持锁屏和管理员窗口控制。安装、更新和卸载需要管理员授权。',
            keywords: 'helper 服务 uac 安装 卸载 更新',
            body: <WindowsService />
          }
        ]
      : [])
  ]
  const [page, setPage] = useState('通用')
  const keyword = query.trim().toLowerCase()
  const heading = keyword ? '搜索结果' : page
  const groups = keyword
    ? [...generalGroups, ...terminalGroups].filter((group) =>
        [group.title, group.hint, group.keywords].join(' ').toLowerCase().includes(keyword)
      )
    : page === '通用'
      ? generalGroups
      : terminalGroups

  function openPage(name: string) {
    search('')
    setPage(name)
    dialog.current?.querySelector('article')?.scrollTo(0, 0)
  }

  return (
    <dialog className="settings-dialog" ref={dialog} aria-label="设置" onCancel={close}>
      <nav>
        <header className="titlebar-left" />
        <button onClick={close}>
          <ArrowLeft />
          返回应用
        </button>
        <label className="search">
          <Search />
          <input placeholder="搜索设置" value={query} onChange={(e) => search(e.target.value)} />
        </label>
        <button aria-pressed={heading === '通用'} onClick={() => openPage('通用')}>
          <Settings />
          通用
        </button>
        <small>工作区</small>
        <button aria-pressed={heading === '终端'} onClick={() => openPage('终端')}>
          <SquareTerminal />
          终端
        </button>
      </nav>
      <div className="settings-main">
        <header className="titlebar">
          设置
          <ChevronRight />
          <strong>{heading}</strong>
          <button onClick={close} title="关闭设置">
            <X />
          </button>
        </header>
        <article className="scrollbar-sleek">
          <div className="pref-content">
            <div className="pref-heading">
              <h1>{heading}</h1>
              {heading === '终端' && (
                <button className="reset" onClick={() => update(defaults)}>
                  <RotateCcw />
                  恢复默认设置
                </button>
              )}
            </div>
            {heading === '终端' && <p>更改自动保存到本机。</p>}
            {groups.map((g) => (
              <section key={g.title}>
                <h3>{g.title}</h3>
                <p>{g.hint}</p>
                <div className="pref-card">{g.body}</div>
              </section>
            ))}
            {!groups.length && <p>未找到匹配的设置</p>}
          </div>
        </article>
      </div>
    </dialog>
  )
}
