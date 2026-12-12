import { useEffect, useRef } from 'react'
import type { Platform } from '../../appTypes'

export type DiscoveryHelpDialogProps = {
  native: boolean
  platform: Platform
  onOpenBluetoothSettings: () => void
  onOpenDeviceManager: () => void
  onOpenTroubleshoot: () => void
  onClose: () => void
}

export function DiscoveryHelpDialog({
  native,
  platform,
  onOpenBluetoothSettings,
  onOpenDeviceManager,
  onOpenTroubleshoot,
  onClose,
}: DiscoveryHelpDialogProps) {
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
  const system = platform === 'windows' ? 'Windows 设置' : platform === 'macos' ? 'macOS 系统设置' : '系统设置'
  return (
    <dialog
      ref={dialogRef}
      className="managed-discovery-help-dialog"
      aria-labelledby="managed-discovery-help-title"
      aria-describedby="managed-discovery-help-description"
      onCancel={onClose}
      onClick={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div>
        <header className="behavior-dialog-head">
          <h2 id="managed-discovery-help-title">找不到设备？</h2>
        </header>
        <div className="behavior-dialog-body">
          <p id="managed-discovery-help-description">蓝牙设备需要先在 {system}中进行蓝牙配对。</p>
        </div>
        <footer className="managed-dialog-footer">
          <button type="button" className="managed-discovery-troubleshoot" onClick={onOpenTroubleshoot}>
            设备无法连接排查
          </button>
          {platform === 'windows' && (
            <button type="button" onClick={onOpenDeviceManager} disabled={!native}>
              打开设备管理器
            </button>
          )}
          <button
            type="button"
            className="managed-primary"
            disabled={!native || (platform !== 'windows' && platform !== 'macos')}
            onClick={onOpenBluetoothSettings}
          >
            打开系统蓝牙设置
          </button>
          <button type="button" onClick={onClose} autoFocus>
            关闭
          </button>
        </footer>
      </div>
    </dialog>
  )
}
