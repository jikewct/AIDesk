import { useEffect, useState } from 'react'
import type { MacControlAccess } from '../../../../shared/api'
import './mac-permissions.css'

export function MacPermissions() {
  const [access, setAccess] = useState<MacControlAccess>()
  const [requested, setRequested] = useState(false)
  const [failed, setFailed] = useState(false)
  const permissions = window.desk.macPermissions!
  useEffect(() => {
    // 读取主进程已有的 Host 探测结果，返回窗口后重新检查，避免重复发起授权。
    const check = () => {
      if (!document.hidden)
        void permissions('status')
          .then(setAccess)
          .catch(() => {})
    }
    check()
    const timer = setInterval(check, 3000)
    window.addEventListener('focus', check)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', check)
    }
  }, [permissions])
  if (!access || (access.input && access.screen)) return null
  async function authorize(action: 'request' | 'input' | 'screen') {
    setFailed(false)
    if (action === 'request') setRequested(true)
    try {
      await permissions(action)
    } catch {
      setFailed(true)
    }
  }
  return (
    <div className="mac-control-access" role="status">
      <strong>{!access.input ? '远程鼠标和键盘不可用' : '远程画面不可用'}</strong>
      <p>
        {access.owned
          ? '请在系统设置的「隐私与安全性」中允许 AIDesk 访问下列权限。'
          : '正在复用独立 Host。请为启动它的应用授权，再重新连接。'}
      </p>
      {!access.input && (
        <button onClick={() => void authorize(access.owned && !requested ? 'request' : 'input')}>
          {access.owned && !requested ? '申请辅助功能权限' : '打开辅助功能设置'}
        </button>
      )}
      {!access.screen && <button onClick={() => void authorize('screen')}>打开屏幕录制设置</button>}
      {failed && <p>无法打开系统设置，请手动前往「隐私与安全性」。</p>}
    </div>
  )
}
