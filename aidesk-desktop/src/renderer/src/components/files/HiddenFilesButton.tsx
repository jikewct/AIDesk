import { Eye, EyeOff } from 'lucide-react'
import { useDesk } from '../../store/workspace'

export function useShowHidden(machineId: string) {
  return useDesk((s) => !!s.hiddenVisible[machineId])
}

export function HiddenFilesButton({ machineId }: { machineId: string }) {
  const visible = useShowHidden(machineId)
  return (
    <button
      className="hidden-files-button"
      title={visible ? '不显示隐藏文件和文件夹' : '显示隐藏文件和文件夹'}
      aria-pressed={visible}
      onClick={() =>
        useDesk.setState((s) => ({
          hiddenVisible: { ...s.hiddenVisible, [machineId]: !visible }
        }))
      }
    >
      {visible ? <EyeOff /> : <Eye />}
    </button>
  )
}
