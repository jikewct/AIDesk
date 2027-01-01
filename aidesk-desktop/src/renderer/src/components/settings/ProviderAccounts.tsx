import { observeAccounts, publishAccounts, refreshAccounts } from '../../store/provider-accounts'
import { useEffect, useRef, useState } from 'react'
import type {
  AccountAction,
  AccountLogin,
  ProviderAccounts as Accounts,
  ProviderAccount
} from '@aidesk/runtime-sdk'
import { useDesk } from '../../store/workspace'
import { canOpenTerminal, type ProjectOwner } from '../../../../shared/api'
import { projectError } from '../../store/projects'
import {
  Copy,
  ExternalLink,
  Ellipsis,
  Plus,
  RefreshCw,
  UserPlus,
  Users,
  X,
  Check
} from 'lucide-react'
import { ProviderIcon } from '../chat/ProviderIcon'
import { AccountMeters } from '../usage/Usage'
import './provider-accounts.css'

const stateLabels: Record<string, string> = {
  pending: '尚未登录',
  ready: '已登录',
  signed_out: '已注销',
  publishing: '正在更新凭据',
  deleting: '正在删除',
  logging_out: '正在注销',
  starting: '正在启动登录',
  waiting_authorization: '等待浏览器授权',
  verifying: '正在核对身份',
  waiting_confirmation: '请确认实际登录身份',
  completed: '登录完成',
  cancelled: '登录已取消',
  failed: '登录失败',
  interrupted: '登录已中断'
}
export function ProviderAccounts({ initialMachine = 'local' }: { initialMachine?: string }) {
  const machines = useDesk((s) => s.machines)
  const scope = useDesk((s) => s.account?.scope)
  const [machineId, setMachineId] = useState(initialMachine)
  const machine = machines.find((m) => m.id === machineId)
  const owner: ProjectOwner = {
    machineId,
    endpointId: machine?.endpointId ?? '',
    scope: machineId === 'local' ? undefined : scope
  }
  const key = JSON.stringify(owner)
  const [accounts, setAccounts] = useState<Accounts>()
  const [login, setLogin] = useState<AccountLogin>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [deviceCode, setDeviceCode] = useState(false)
  const [renaming, setRenaming] = useState<string>()
  const [name, setName] = useState('')
  const [draft, setDraft] = useState<{ account?: ProviderAccount }>()
  const [menu, setMenu] = useState<string>()
  const [copied, setCopied] = useState(false)
  const epoch = useRef(0)
  const local = machineId === 'local'
  const activeLogin =
    !!login && !['completed', 'failed', 'cancelled', 'interrupted'].includes(login.state)
  function request<T>(action: AccountAction, params: Record<string, unknown> = {}) {
    return window.desk.ai.accountRequest<T>(owner, action, params)
  }
  useEffect(() => {
    const generation = ++epoch.current
    setAccounts(undefined)
    setLogin(undefined)
    setError('')
    setDraft(undefined)
    setMenu(undefined)
    setRenaming(undefined)
    setBusy(false)
    if (!owner.endpointId || !machine || !canOpenTerminal(machine)) return
    let live = true
    const stop = observeAccounts(
      owner,
      (v, error) => {
        if (!v) {
          setError(projectError(error))
          return
        }
        setAccounts(v)
        if (local && v.active_login_id) {
          void request<AccountLogin>('login.get', { login_id: v.active_login_id })
            .then((task) => {
              if (live && generation === epoch.current) {
                setLogin(task)
                setDraft(undefined)
              }
            })
            .catch((e) => {
              if (live) setError(projectError(e))
            })
        }
      },
      true
    )
    return () => {
      live = false
      stop()
    }
  }, [key])
  useEffect(() => {
    if (!activeLogin || !login) return
    let live = true
    const generation = epoch.current
    const refresh = () =>
      void request<AccountLogin>('login.get', { login_id: login.login_id })
        .then((v) => {
          if (live && generation === epoch.current) setLogin(v)
        })
        .catch((e) => {
          if (live) setError(projectError(e))
        })
    const timer = setInterval(refresh, 1000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [key, login?.login_id, activeLogin])
  async function run(action: AccountAction, params: Record<string, unknown> = {}) {
    if (busy) return
    const generation = epoch.current
    setBusy(true)
    setError('')
    try {
      const result = await request<Accounts | AccountLogin>(action, params)
      if (generation !== epoch.current) return
      if ('login_id' in result) {
        setLogin(result)
        setDraft(undefined)
      } else publishAccounts(owner, result)
      setRenaming(undefined)
    } catch (e) {
      if (generation === epoch.current) setError(projectError(e))
    } finally {
      if (generation === epoch.current) setBusy(false)
    }
  }
  useEffect(() => {
    if (login && !activeLogin) refreshAccounts(owner)
  }, [login?.login_id, login?.state])
  function prepare(account?: ProviderAccount) {
    setMenu(undefined)
    setError('')
    setLogin(undefined)
    setDraft({ account })
    setDeviceCode(false)
    setCopied(false)
  }
  function start() {
    void run('login.start', {
      operation_id: crypto.randomUUID(),
      account_id: draft?.account?.id,
      device_code: deviceCode,
      auto_add: !deviceCode && !draft?.account
    })
  }
  const rows =
    accounts?.accounts.filter(
      (a) =>
        !(
          a.state === 'pending' &&
          accounts.active_login_id &&
          (!login || login.account_id === a.id)
        )
    ) ?? []
  return (
    <div className="provider-accounts">
      <div className="provider-bar">
        <ProviderIcon provider="codex" />
        <strong>Codex</strong>
        <span>
          <Users />
          {rows.length}
        </span>
        <select
          aria-label="账户所属设备"
          value={machineId}
          onChange={(e) => setMachineId(e.target.value)}
        >
          {machines.filter(canOpenTerminal).map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
        <button
          title="刷新账户列表"
          disabled={busy}
          onClick={() => {
            setError('')
            refreshAccounts(owner)
          }}
        >
          <RefreshCw />
        </button>
        {local && (
          <button
            title="添加 Codex 账户"
            aria-label="添加 Codex 账户"
            disabled={busy || activeLogin || !accounts}
            onClick={() => prepare()}
          >
            <Plus />
          </button>
        )}
      </div>
      {!local && <p>远程账户仅供查看，请在执行设备上管理账户。</p>}
      {(draft || activeLogin) && local && (
        <div className="provider-login" aria-live="polite">
          <div className="provider-instructions">
            <strong>
              <UserPlus />
              {draft?.account ? '重新登录 Codex' : '使用 Codex 登录'}
            </strong>
            <p>
              {draft
                ? deviceCode || draft.account
                  ? '授权后，请核对账户和工作区。'
                  : '授权后，AIDesk 会自动添加此账户。'
                : login && stateLabels[login.state]}
            </p>
            {draft && (
              <label>
                <input
                  type="checkbox"
                  checked={deviceCode}
                  onChange={(e) => setDeviceCode(e.target.checked)}
                />
                设备码登录
              </label>
            )}
            {login?.user_code && (
              <p>
                设备码 <code>{login.user_code}</code>
              </p>
            )}
            {login?.state === 'waiting_confirmation' && (
              <p>
                {login.identity?.email} · 工作区 {login.identity?.workspace_account_id ?? '未知'}
              </p>
            )}
          </div>
          {draft && (
            <button className="primary-login" disabled={busy} onClick={start}>
              <ExternalLink />
              {deviceCode ? '获取设备码' : '打开浏览器'}
            </button>
          )}
          {login?.state === 'waiting_authorization' && login.auth_url && (
            <>
              <button
                className="primary-login"
                onClick={() =>
                  void window.desk.ai
                    .openAccountLogin(owner, login.login_id)
                    .catch((e) => setError(projectError(e)))
                }
              >
                <ExternalLink />
                打开浏览器
              </button>
              <button
                title={copied ? '已复制' : '复制登录链接'}
                onClick={() =>
                  void navigator.clipboard
                    .writeText(login.auth_url!)
                    .then(() => setCopied(true))
                    .catch(() => setError('复制失败，请直接打开浏览器。'))
                }
              >
                {copied ? <Check /> : <Copy />}
              </button>
            </>
          )}
          {login?.state === 'waiting_confirmation' && (
            <button
              className="primary-login"
              disabled={busy}
              onClick={() => void run('login.confirm', { login_id: login.login_id })}
            >
              确认此账户与工作区
            </button>
          )}
          <button
            title="取消登录"
            disabled={busy}
            onClick={() =>
              draft
                ? setDraft(undefined)
                : login && void run('login.cancel', { login_id: login.login_id })
            }
          >
            <X />
          </button>
        </div>
      )}
      {login && !activeLogin && !draft && (
        <p role={login.state === 'failed' ? 'alert' : 'status'}>
          {stateLabels[login.state]}
          {login.state === 'failed' &&
            (login.error_code === 'account_identity_mismatch'
              ? '，账户或工作区与原账户不一致。'
              : '，请重新登录。')}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {accounts &&
        [...rows, undefined].map((a) => {
          const current =
            accounts.default_account.kind === 'managed'
              ? accounts.default_account.account_id === a?.id
              : !a
          const ready = !a || a.state === 'ready'
          return (
            <div
              key={a?.id ?? 'system'}
              className={a ? 'provider-account-row' : 'provider-system-row'}
            >
              <div className="provider-line">
                <div className="provider-name" title={a?.workspace_account_id ?? undefined}>
                  <strong>{a?.display_name ?? '系统默认'}</strong>
                  {current && <small>当前使用</small>}
                  {a && (
                    <p>
                      {[a.email !== a.display_name && a.email, a.plan, stateLabels[a.state]]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  )}
                </div>
                {ready && machine && (
                  <AccountMeters machine={machine} account={a} showIdentity={!a} />
                )}
                {local && ready && !current && (
                  <button
                    className="provider-switch"
                    title="设为新聊天的默认账户"
                    disabled={busy || activeLogin}
                    onClick={() =>
                      void run('default.set', {
                        account: a ? { kind: 'managed', account_id: a.id } : { kind: 'system' }
                      })
                    }
                  >
                    切换
                  </button>
                )}
                {local && a && (
                  <button
                    title="更多操作"
                    aria-expanded={menu === a.id}
                    onClick={() => setMenu(menu === a.id ? undefined : a.id)}
                  >
                    <Ellipsis />
                  </button>
                )}
              </div>
              {local && a && menu === a.id && (
                <div className="provider-actions">
                  <button disabled={busy || activeLogin} onClick={() => prepare(a)}>
                    重新登录
                  </button>
                  <button
                    disabled={busy}
                    onClick={() => {
                      setRenaming(a.id)
                      setName(a.display_name)
                    }}
                  >
                    改名
                  </button>
                  {ready && (
                    <button
                      disabled={busy || activeLogin}
                      onClick={() => void run('logout', { account_id: a.id })}
                    >
                      注销
                    </button>
                  )}
                  <button
                    disabled={busy || activeLogin}
                    onClick={() => void run('remove', { account_id: a.id })}
                  >
                    删除
                  </button>
                </div>
              )}
              {a && renaming === a.id && (
                <form
                  className="provider-actions"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void run('rename', { account_id: a.id, display_name: name })
                  }}
                >
                  <input
                    aria-label="账户名称"
                    value={name}
                    maxLength={256}
                    onChange={(e) => setName(e.target.value)}
                  />
                  <button disabled={busy}>保存</button>
                  <button type="button" onClick={() => setRenaming(undefined)}>
                    取消
                  </button>
                </form>
              )}
            </div>
          )
        })}
      <p className="provider-hint">切换仅影响新聊天，已有聊天继续使用原账户。</p>
    </div>
  )
}
