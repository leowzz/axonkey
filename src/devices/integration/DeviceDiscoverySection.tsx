import { useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { RefreshCw } from 'lucide-react'
import { appStorage } from '../../appStorage'
import { BehaviorLibraryContext } from '../../cloud/BehaviorLibraryContext'
import { useDeviceModelCatalog } from '../../cloud/useDeviceModelCatalog'
import { DeviceCard } from './DeviceCard'
import { DiscoveryHelpDialog } from './DiscoveryHelpDialog'
import { IntegrationDialog, packageSubtitle, type Integration, type IntegrationProps } from './IntegrationDialog'
import { TroubleshootModalDialog } from './TroubleshootModalDialog'
import {
  batteryForDevice,
  deviceMatchesKind,
  getSupportPackages,
  isMobileRemoteDevice,
  packageFor,
  subscribeSupportPackages,
} from './model'

const discoveredDevicesExpandedKey = 'axonkey.device-hub-discovered-expanded.v1'

function getDiscoveredDevicesExpanded() {
  if (typeof window === 'undefined') return true
  try {
    return appStorage.getItem(discoveredDevicesExpandedKey) !== '0'
  } catch {
    return true
  }
}

export type DeviceDiscoveryProps = IntegrationProps & {
  onOpenBluetoothSettings: () => void
  onOpenDeviceManager: () => void
  onOpenLogs?: () => void
  onToast?: (message: string) => void
  guide?: boolean
  onIntegrated: (id: string) => void
  onOpenTroubleshoot?: () => void
}

export function DeviceDiscoverySection(props: DeviceDiscoveryProps) {
  const packages = useSyncExternalStore(subscribeSupportPackages, getSupportPackages, getSupportPackages)
  const { controller, native, guide = false } = props
  const { snapshot, error, busy } = controller
  const libraryContext = useContext(BehaviorLibraryContext)
  const retainedKinds = useMemo(() => snapshot.store.instances.map(item => item.kind), [snapshot.store.instances])
  const { refresh: refreshCatalog, loading: catalogLoading } = useDeviceModelCatalog(
    libraryContext?.client,
    libraryContext?.accountReady ?? true,
    {
      native,
      retainedKinds,
      onNativeDescriptorsSynced: () => void controller.refresh(),
    },
  )
  const [integration, setIntegration] = useState<Integration | null>(null)
  const [discoveryHelpOpen, setDiscoveryHelpOpen] = useState(false)
  const [troubleshootModalOpen, setTroubleshootModalOpen] = useState(false)
  const [discoveredExpanded, setDiscoveredExpanded] = useState(() => guide || getDiscoveredDevicesExpanded())
  const unboundDevices = snapshot.discovered.filter(
    d => deviceMatchesKind(d, d.kind) && !snapshot.store.instances.some(i => i.binding === d.id),
  )
  useEffect(() => {
    if (guide || typeof window === 'undefined') return
    try {
      appStorage.setItem(discoveredDevicesExpandedKey, discoveredExpanded ? '1' : '0')
    } catch {
      /* UI preference is best-effort. */
    }
  }, [discoveredExpanded, guide])

  return (
    <>
      {guide && (
        <section className="user-guide-supported" aria-labelledby="user-guide-supported-title">
          <h3 id="user-guide-supported-title">支持的设备</h3>
          <ul className="managed-package-grid">
            {packages.map(pkg => {
              const subtitle = packageSubtitle(pkg)
              return (
                <li key={pkg.kind} className="managed-package" data-kind={pkg.kind}>
                  <span className="managed-package-artwork">
                    <img src={pkg.artwork} alt="" />
                  </span>
                  <span className="managed-package-meta">
                    <strong>{pkg.name}</strong>
                    {subtitle && <small>{subtitle}</small>}
                  </span>
                </li>
              )
            })}
          </ul>
        </section>
      )}
      {guide && !native && <p className="managed-notice">浏览器预览 · 设备连接需使用桌面应用</p>}
      {guide && (error || snapshot.error || snapshot.scanError) && (
        <p className="managed-error" role="alert">
          {error || snapshot.error || snapshot.scanError}
        </p>
      )}
      <details
        className="managed-discovered-section"
        open={discoveredExpanded}
        onToggle={event => setDiscoveredExpanded(event.currentTarget.open)}
      >
        <summary className="managed-discovered-summary">
          <span>发现设备</span>
          <span className="managed-discovered-count">{unboundDevices.length}</span>
          <button
            type="button"
            className="managed-discovery-help"
            aria-haspopup="dialog"
            onClick={event => {
              event.preventDefault()
              event.stopPropagation()
              setDiscoveryHelpOpen(true)
            }}
          >
            找不到设备？
          </button>
          <button
            type="button"
            className={`managed-icon managed-discovery-refresh${catalogLoading ? ' is-spinning' : ''}`}
            aria-label="刷新设备"
            title="刷新设备"
            onClick={event => {
              event.preventDefault()
              event.stopPropagation()
              void (async () => {
                await refreshCatalog().catch(() => {})
                await controller.refresh()
              })()
            }}
            disabled={!native && !libraryContext?.client}
          >
            <RefreshCw size={14} />
          </button>
        </summary>
        <div className="managed-discovered-content">
          {guide && unboundDevices.length === 0 && <p className="managed-notice">暂未发现可添加的设备。</p>}
          <div className="managed-device-grid">
            {unboundDevices.map(device => (
              <DeviceCard
                key={device.id}
                kind={device.kind}
                discovered
                title={isMobileRemoteDevice(device) ? '移动系列遥控器' : packageFor(device.kind).name}
                subtitle={`${device.transport === 'Bluetooth' ? '蓝牙' : device.transport} · ${device.id.slice(-6)}`}
                status={
                  device.identityQuality === 'ambiguous'
                    ? '实例标识冲突，无法自动绑定'
                    : device.connected
                      ? '点击集成'
                      : '未连接'
                }
                batteryLevel={batteryForDevice(device.id, snapshot.discovered)}
                onClick={() => setIntegration({ kind: device.kind, device })}
              />
            ))}
          </div>
        </div>
      </details>
      {discoveryHelpOpen &&
        createPortal(
          <DiscoveryHelpDialog
            native={native}
            platform={props.platform}
            onOpenBluetoothSettings={props.onOpenBluetoothSettings}
            onOpenDeviceManager={props.onOpenDeviceManager}
            onOpenTroubleshoot={() => {
              setDiscoveryHelpOpen(false)
              if (props.onOpenTroubleshoot) {
                props.onOpenTroubleshoot()
              } else {
                setTroubleshootModalOpen(true)
              }
            }}
            onClose={() => setDiscoveryHelpOpen(false)}
          />,
          document.body,
        )}

      {troubleshootModalOpen &&
        createPortal(
          <TroubleshootModalDialog
            native={native}
            platform={props.platform}
            onOpenBluetoothSettings={props.onOpenBluetoothSettings}
            onOpenDeviceManager={props.onOpenDeviceManager}
            onOpenLogs={props.onOpenLogs}
            onToast={props.onToast}
            onClose={() => setTroubleshootModalOpen(false)}
          />,
          document.body,
        )}

      {integration &&
        createPortal(
          <IntegrationDialog
            {...props}
            initial={integration}
            onClose={() => setIntegration(null)}
            onComplete={id => {
              setIntegration(null)
              props.onIntegrated(id)
            }}
          />,
          document.body,
        )}
      {guide && busy && (
        <p className="managed-notice" role="status">
          正在保存…
        </p>
      )}
    </>
  )
}
