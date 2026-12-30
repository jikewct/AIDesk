import { HandHelping } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { ViewerUpdate } from '../../../../shared/api'
import { Modal } from '../account/Account'

export function Assistance({ viewers }: { viewers: Record<string, ViewerUpdate> }) {
  const [open, setOpen] = useState(false)
  const [invite, setInvite] = useState('')
  const [code, setCode] = useState('')
  const [peer, setPeer] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const viewer = viewers[peer]
  useEffect(() => {
    if (!invite) return
    const timer = setTimeout(() => {
      setInvite('')
      setMessage('协助码已到期，请重新生成。')
    }, 300_000)
    return () => {
      clearTimeout(timer)
      void window.desk.viewer.cancelInvite().catch(() => {})
    }
  }, [invite])
  async function run(action: () => Promise<void>) {
    setBusy(true)
    setMessage('')
    try {
      await action()
    } catch (error) {
      setMessage(
        (error as Error).message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
      )
    } finally {
      setBusy(false)
    }
  }
  function close() {
    setOpen(false)
    setInvite('')
    setCode('')
    setMessage('')
    setPeer('')
  }
  return (
    <>
      <button title="临时协助" onClick={() => setOpen(true)}>
        <HandHelping />
      </button>
      {open && (
        <Modal title="临时协助" close={close} locked={busy}>
          <p>只向信任的人分享协助码。确认请求后，对方可以查看并操作本机桌面。</p>
          {invite ? (
            <>
              <label className="field-label">
                本机协助码 · 5 分钟内有效，仅限一次
                <input readOnly value={invite} onFocus={(event) => event.target.select()} />
              </label>
              <p>请保持此窗口打开，等待连接请求。关闭窗口将撤销未完成的邀请。</p>
              <footer>
                <button onClick={close}>关闭</button>
                <button
                  className="primary"
                  onClick={() =>
                    run(async () => {
                      await navigator.clipboard.writeText(invite)
                      setMessage('已复制协助码')
                    })
                  }
                >
                  复制协助码
                </button>
              </footer>
            </>
          ) : (
            <form
              onSubmit={(event) => {
                event.preventDefault()
                void run(async () => {
                  setPeer(await window.desk.viewer.assist(code.trim()))
                  setCode('')
                })
              }}
            >
              <label className="field-label">
                协助对方
                <input
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  placeholder="粘贴对方的临时协助码"
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <footer>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      setInvite(await window.desk.viewer.invite())
                    })
                  }
                >
                  生成本机协助码
                </button>
                <button className="primary" disabled={busy || !code.trim()}>
                  连接对方
                </button>
              </footer>
            </form>
          )}
          <p role="status">
            {busy
              ? '正在处理…'
              : message ||
                viewer?.error ||
                (viewer?.state === 'connecting'
                  ? '正在等待对方确认…'
                  : viewer?.state === 'connected'
                    ? '已连接'
                    : '')}
          </p>
        </Modal>
      )}
    </>
  )
}
