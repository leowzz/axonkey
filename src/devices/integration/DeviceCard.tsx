import type { PointerEvent as ReactPointerEvent } from 'react'
import { Check, ChevronRight, Clock3, Link2Off, Moon, Pause, RefreshCw, TriangleAlert } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { BatteryIndicator } from '../../components/BatteryIndicator'
import { packageFor, supportsDeviceInformation, type DeviceKind } from './model'

const deviceStatusAppearance: Record<
  string,
  { icon: LucideIcon; tone: 'ready' | 'muted' | 'connecting' | 'warning' | 'error' }
> = {
  exclusive: { icon: Check, tone: 'ready' },
  standby: { icon: Moon, tone: 'muted' },
  paused: { icon: Pause, tone: 'muted' },
  disconnected: { icon: Link2Off, tone: 'muted' },
  needsRebind: { icon: Link2Off, tone: 'warning' },
  opening: { icon: RefreshCw, tone: 'connecting' },
  unbound: { icon: Link2Off, tone: 'warning' },
  unsupported: { icon: Clock3, tone: 'warning' },
  error: { icon: TriangleAlert, tone: 'error' },
}

export type DeviceCardProps = {
  kind: DeviceKind | 'mouse'
  instanceId?: string
  discovered?: boolean
  unbound?: boolean
  title: string
  subtitle: string
  status: string
  state?: string
  profile?: string
  applicationProfileCount?: number
  applicationProfileSwitching?: boolean
  batteryLevel?: number | null
  onClick: () => void
  dragging?: boolean
  dragOver?: boolean
  onPointerDown?: (event: ReactPointerEvent<HTMLButtonElement>) => void
}

export function DeviceCard({
  kind,
  instanceId,
  discovered = false,
  unbound = false,
  title,
  subtitle,
  status,
  state,
  profile,
  applicationProfileCount = 0,
  applicationProfileSwitching = false,
  batteryLevel = null,
  onClick,
  dragging = false,
  dragOver = false,
  onPointerDown,
}: DeviceCardProps) {
  const appearance = state ? deviceStatusAppearance[state] : undefined
  const StatusIcon = appearance?.icon
  return (
    <button
      className={`my-devices-card${kind === 'mouse' ? ' managed-system-mouse' : ''}`}
      data-instance-id={instanceId}
      data-discovered={discovered || undefined}
      data-unbound={unbound || undefined}
      data-dragging={dragging || undefined}
      data-drag-over={dragOver || undefined}
      onPointerDown={onPointerDown}
      onClick={onClick}
    >
      <div className="my-devices-card-main">
        <span className="my-devices-artwork">
          <img src={kind === 'mouse' ? '/mouse-device.svg' : packageFor(kind).artwork} alt="" />
        </span>
        <span className="my-devices-identity">
          <strong>{title}</strong>
          <span className="my-devices-count">{subtitle}</span>
        </span>
      </div>
      <span className="my-devices-summary">
        <span className="my-devices-telemetry">
          {unbound ? (
            <span className="my-devices-unbound-badge">
              <Link2Off size={14} aria-hidden="true" />
              未绑定
            </span>
          ) : (
            <span className="my-devices-status" data-tone={appearance?.tone}>
              {StatusIcon ? (
                <StatusIcon size={12} aria-hidden="true" />
              ) : (
                <i className="my-devices-status-dot" aria-hidden="true" />
              )}
              <span>{status}</span>
            </span>
          )}
        </span>
        {!unbound && kind !== 'mouse' && supportsDeviceInformation(kind) && (
          <span className="my-devices-power">
            <BatteryIndicator level={batteryLevel} />
          </span>
        )}
        <span className="my-devices-profile">
          {profile ? (
            <strong className="my-devices-profile-current">{profile}</strong>
          ) : (
            <ChevronRight size={15} aria-hidden="true" />
          )}
          {applicationProfileCount > 0 && (
            <small className="my-devices-application-profiles">
              {applicationProfileCount} 个应用配置{applicationProfileSwitching ? ' · 自动切换' : ' · 已暂停'}
            </small>
          )}
        </span>
      </span>
    </button>
  )
}
