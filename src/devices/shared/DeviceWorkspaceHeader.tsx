import { Settings } from 'lucide-react'
import type { ReactNode } from 'react'

type DeviceWorkspaceHeaderProps = {
  deviceName: string
  profileControls: ReactNode
  onOpenSettings?: () => void
}

export function DeviceWorkspaceHeader({ deviceName, profileControls, onOpenSettings }: DeviceWorkspaceHeaderProps) {
  return (
    <header className="device-workspace-header">
      <div className="device-workspace-title">
        <h1 title={deviceName}>{deviceName}</h1>
      </div>
      <div className="device-workspace-controls">{profileControls}</div>
      {onOpenSettings ? (
        <button
          type="button"
          className="device-workspace-settings"
          aria-label={`${deviceName}设置`}
          title="设备设置"
          onClick={onOpenSettings}
        >
          <Settings size={16} aria-hidden="true" />
        </button>
      ) : (
        <span aria-hidden="true" />
      )}
    </header>
  )
}
