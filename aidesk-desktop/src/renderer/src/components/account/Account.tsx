import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Check,
  CircleUserRound,
  CircleAlert,
  Copy,
  Laptop,
  LogOut,
  Monitor,
  MonitorSmartphone,
  Pencil,
  Unlink,
  X
} from 'lucide-react'
import { createPortal } from 'react-dom'
import { canOpenTerminal, type Machine } from '../../../../shared/api'
import { useDesk } from '../../store/workspace'
import { FloatingPopup } from '../ui/FloatingPopup'
import './account.css'

function errorText(error: unknown) {
  return (error as Error).message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
}
export function Modal({
  title,
  children,
  close,
  locked
}: {
  title: string
  children: ReactNode
  close: () => void
  locked?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    ref.current?.showModal()
  }, [])
  return createPortal(
    <dialog
      className="task-dialog account-dialog"
      aria-label={title}
      ref={ref}
      onCancel={(e) => {
        if (locked) e.preventDefault()
        else close()
      }}
    >
      <header>
        <strong>{title}</strong>
        <button title="关闭" disabled={locked} onClick={close}>
          <X />
        </button>
      </header>
      {children}
    </dialog>,
    document.body
  )
}

function LocalDeviceCode({ code }: { code: string }) {
  const [result, setResult] = useState<'copied' | 'failed'>()
  useEffect(() => {
    if (!result) return
    const timer = setTimeout(() => setResult(undefined), 1800)
    return () => clearTimeout(timer)
  }, [result])

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(code)
      setResult('copied')
    } catch {
      setResult('failed')
    }
  }

  const label =
    result === 'copied'
      ? '已复制本机设备码'
      : result === 'failed'
        ? '复制失败，请手动复制'
        : '复制本机设备码'
  return (
    <div className="local-device-code">
      <code title="本机设备码">{code}</code>
      <button title={label} aria-label={label} onClick={copyCode}>
        {result === 'copied' ? <Check /> : result === 'failed' ? <CircleAlert /> : <Copy />}
      </button>
    </div>
  )
}

export function AccountButton() {
  const { account, machines, select, mutate, busy, tabs } = useDesk()
  const [mode, setMode] = useState<
    'menu' | 'login' | 'register' | 'profile' | 'devices' | 'logout'
  >()
  const [username, setName] = useState('')
  const [password, setPassword] = useState('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [saving, save] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const close = () => {
    setMode(undefined)
    setPassword('')
    setError('')
    setNotice('')
  }
  const register = mode === 'register'
  const title = register ? '注册账号' : '登录 AIDesk'
  const user = account?.user
  const localCode = machines.find((machine) => machine.id === 'local')?.deviceCode
  useEffect(() => {
    if (!user && mode && mode !== 'login' && mode !== 'register') close()
  }, [user?.id, mode])
  const remoteCount = tabs.filter(
    (t) => t.machineId !== 'local' && t.kind === 'terminal' && !t.ended
  ).length
  async function submit() {
    save(true)
    setError('')
    setNotice('')
    try {
      const credentials = { username: username.trim(), password }
      if (register) {
        await mutate(() => window.desk.auth.register(credentials))
        setMode('login')
        setNotice('注册成功，请登录。')
      } else {
        await mutate(
          mode === 'logout' ? window.desk.auth.logout : () => window.desk.auth.login(credentials)
        )
        close()
      }
    } catch (e) {
      setError(errorText(e))
    } finally {
      save(false)
    }
  }
  return (
    <>
      <button
        ref={anchor}
        className="account-trigger"
        title={user ? '账号菜单' : '登录'}
        onClick={() => (mode ? close() : setMode(user ? 'menu' : 'login'))}
      >
        <CircleUserRound />
        <strong>{user?.username ?? '登录'}</strong>
      </button>
      {localCode && <LocalDeviceCode key={localCode} code={localCode} />}
      {mode === 'menu' && user && (
        <FloatingPopup
          anchor={anchor.current}
          placement="top-start"
          label="账号菜单"
          onClose={close}
        >
          <span className="floating-popup-label">{user.username}</span>
          <button role="menuitem" onClick={() => setMode('profile')}>
            <CircleUserRound />
            我的账号
          </button>
          <button role="menuitem" onClick={() => setMode('devices')}>
            <MonitorSmartphone />
            设备管理
          </button>
          <button role="menuitem" onClick={() => setMode('logout')}>
            <LogOut />
            退出登录
          </button>
        </FloatingPopup>
      )}
      {(mode === 'login' || register) && (
        <Modal title={title} close={close} locked={saving}>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            <label className="field-label">
              用户名
              <input
                required
                autoFocus
                autoComplete="username"
                value={username}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label className="field-label">
              密码
              <input
                required
                type="password"
                autoComplete={register ? 'new-password' : 'current-password'}
                minLength={register ? 12 : 1}
                placeholder={register ? '至少 12 个字符' : ''}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            {notice && <p role="status">{notice}</p>}
            {error && (
              <p role="alert" className="form-error">
                {error}
              </p>
            )}
            <footer>
              <button
                type="button"
                disabled={saving}
                onClick={() => {
                  setMode(register ? 'login' : 'register')
                  setError('')
                  setNotice('')
                }}
              >
                {register ? '返回登录' : '注册账号'}
              </button>
              <button
                className="primary"
                disabled={saving || busy || !username.trim() || !password}
              >
                {saving ? '处理中…' : register ? '注册' : '登录'}
              </button>
            </footer>
          </form>
        </Modal>
      )}
      {mode === 'profile' && user && (
        <Modal title="我的账号" close={close}>
          <dl className="device-meta">
            <dt>用户名</dt>
            <dd>{user.username}</dd>
            <dt>账号 ID</dt>
            <dd>{user.id}</dd>
            <dt>注册时间</dt>
            <dd>{user.createdAt}</dd>
          </dl>
        </Modal>
      )}
      {mode === 'devices' && user && (
        <Modal title="设备管理" close={close}>
          <div className="account-devices">
            {machines.map((m) => (
              <button
                key={m.id}
                onClick={() => {
                  select({ machineId: m.id })
                  close()
                }}
              >
                {m.id === 'local' ? <Laptop /> : <Monitor />}
                <strong>{m.name}</strong>
                <small>{m.deviceCode}</small>
                <i className={m.status} />
              </button>
            ))}
          </div>
        </Modal>
      )}
      {mode === 'logout' && user && (
        <Modal title="退出登录" close={close} locked={saving}>
          <p>
            退出 {user.username} 后将隐藏远程项目，重新登录后可继续使用。
            {remoteCount > 0 && '当前的 ' + remoteCount + ' 个远程终端将断开。'}
          </p>
          {error && (
            <p role="alert" className="form-error">
              {error}
            </p>
          )}
          <footer>
            <button disabled={saving} onClick={close}>
              取消
            </button>
            <button disabled={busy || saving} className="primary" onClick={submit}>
              退出登录
            </button>
          </footer>
        </Modal>
      )}
    </>
  )
}

export function DeviceActions({
  machine: m,
  menu,
  close
}: {
  machine: Machine
  menu?: boolean
  close?: () => void
}) {
  const { account, mutate, busy, select } = useDesk()
  const [action, setAction] = useState<'rename' | 'unbind' | 'bind'>()
  const [name, setName] = useState(m.name)
  const [error, setError] = useState('')
  const [saving, save] = useState(false)
  const [copied, copy] = useState(false)
  const role = menu ? 'menuitem' : undefined
  const title = action === 'rename' ? '重命名设备' : action === 'bind' ? '绑定本机' : '解除绑定'
  function dismiss() {
    setAction(undefined)
    setError('')
    close?.()
  }
  async function submit() {
    save(true)
    setError('')
    try {
      const devices = window.desk.devices
      await mutate(() =>
        action === 'bind'
          ? devices.bind()
          : action === 'rename'
            ? devices.rename(m.deviceCode!, name.trim())
            : devices.unbind(m.deviceCode!)
      )
      dismiss()
    } catch (e) {
      setError(errorText(e))
    } finally {
      save(false)
    }
  }
  return (
    <>
      {menu && (
        <button
          role={role}
          onClick={() => {
            select({ machineId: m.id })
            close?.()
          }}
        >
          <Monitor />
          设备概览
        </button>
      )}
      {m.deviceCode && (
        <button
          role={role}
          title="复制设备码"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(m.deviceCode!)
              copy(true)
              setTimeout(() => copy(false), 1800)
            } catch {
              setError('复制失败，请手动复制设备码。')
            }
          }}
        >
          <Copy />
          {copied ? '已复制' : '复制设备码'}
        </button>
      )}
      {m.bound && account && (
        <>
          <button
            role={role}
            onClick={() => {
              setName(m.name)
              setAction('rename')
            }}
          >
            <Pencil />
            重命名设备
          </button>
          <button role={role} onClick={() => setAction('unbind')}>
            <Unlink />
            解除绑定
          </button>
        </>
      )}
      {account && m.id === 'local' && m.bound === false && (
        <button role={role} onClick={() => setAction('bind')}>
          <Laptop />
          绑定本机
        </button>
      )}
      {error && !action && <p role="alert">{error}</p>}
      {action && (
        <Modal title={title} close={dismiss} locked={saving}>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            {action === 'rename' ? (
              <label className="field-label">
                设备名称
                <input required autoFocus value={name} onChange={(e) => setName(e.target.value)} />
              </label>
            ) : (
              <p>
                {action === 'bind'
                  ? '将本机绑定到 ' + account?.user.username + '？'
                  : '将「' +
                    m.name +
                    '」从当前账号解绑？项目配置和文件会保留。' +
                    (m.id === 'local' ? '' : '该设备的远程终端会断开。')}
              </p>
            )}
            {error && (
              <p role="alert" className="form-error">
                {error}
              </p>
            )}
            <footer>
              <button type="button" disabled={saving} onClick={dismiss}>
                取消
              </button>
              <button
                disabled={busy || saving || (action === 'rename' && !name.trim())}
                className={action === 'unbind' ? 'danger' : 'primary'}
              >
                {action === 'rename' ? '保存' : title}
              </button>
            </footer>
          </form>
        </Modal>
      )}
    </>
  )
}

export function DeviceDetails({ machine: m }: { machine: Machine }) {
  const local = m.id === 'local'
  const stale = useDesk((s) => s.stale)
  return (
    <section className="device-details">
      <dl className="device-meta">
        <dt>设备码</dt>
        <dd>{m.deviceCode ?? '暂未获取'}</dd>
        <dt>系统</dt>
        <dd>{m.platform ?? '—'}</dd>
        <dt>Runtime</dt>
        <dd>{m.runtimeVersion ?? '—'}</dd>
        <dt>账号绑定</dt>
        <dd>{m.pending ? '待关联' : m.bound ? '已绑定' : m.bound === false ? '未绑定' : '—'}</dd>
      </dl>
      {!local && !canOpenTerminal(m) && (
        <p>
          {stale
            ? '设备状态暂时无法更新，请稍后刷新。'
            : m.pending
              ? '项目已保留，设备重新绑定后可继续使用。'
              : m.offlineReason ?? '设备离线，请检查目标设备的 Runtime。'}
        </p>
      )}
      <div className="device-actions">
        <DeviceActions machine={m} />
      </div>
    </section>
  )
}
