import { lazy, Suspense, useEffect, useRef } from 'react'
import type { Platform } from '../../appTypes'

const ConnectionTroubleshootPage = lazy(() =>
  import('./ConnectionTroubleshootPage').then(mod => ({ default: mod.ConnectionTroubleshootPage })),
)

export type TroubleshootModalDialogProps = {
  native: boolean
  platform: Platform
  onOpenBluetoothSettings: () => void
  onOpenDeviceManager: () => void
  onOpenLogs?: () => void
  onToast?: (message: string) => void
  onClose: () => void
}

export function TroubleshootModalDialog({
  native,
  platform,
  onOpenBluetoothSettings,
  onOpenDeviceManager,
  onOpenLogs,
  onToast,
  onClose,
}: TroubleshootModalDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = dialogRef.current
    const previousFocus = document.activeElement
    dialog?.showModal()
    return () => {
      dialog?.close()
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus()
    }
  }, [])
  return (
    <dialog
      ref={dialogRef}
      className="troubleshoot-dialog"
      aria-label="设备无法连接排查"
      onCancel={onClose}
      onClick={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="troubleshoot-dialog-shell">
        <Suspense fallback={null}>
          <ConnectionTroubleshootPage
            native={native}
            platform={platform}
            backLabel="关闭"
            onBack={onClose}
            onOpenBluetoothSettings={onOpenBluetoothSettings}
            onOpenDeviceManager={onOpenDeviceManager}
            onOpenLogs={onOpenLogs}
            onToast={onToast}
          />
        </Suspense>
      </div>
    </dialog>
  )
}
