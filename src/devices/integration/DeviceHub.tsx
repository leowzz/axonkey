import {
  lazy,
  Suspense,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { Plus, Radio } from 'lucide-react'
import { ContextBar } from '../../app/ContextBar'
import type {
  MacPermissions,
  ManagedDriverAction,
  ManagedDriverInstallOutcome,
  MappingEditorStyle,
  Platform,
} from '../../appTypes'
import { BehaviorLibraryContext } from '../../cloud/BehaviorLibraryContext'
import { useDeviceModelCatalog } from '../../cloud/useDeviceModelCatalog'
import type { DeviceId } from '../types.ts'
import { DeviceCard } from './DeviceCard'
import { DeviceDiscoverySection, type DeviceDiscoveryProps } from './DeviceDiscoverySection'
import { InstanceWorkspace } from './InstanceWorkspace'
import { IntegrationDialog, renderLocalCloudOverrideWarning, type Integration } from './IntegrationDialog'
import {
  batteryForDevice,
  buildWorkspaceDeviceOptions,
  deviceMatchesKind,
  getLocalCloudDescriptorOverrides,
  getStoredDeviceCardOrder,
  getSupportPackages,
  instanceState,
  instanceStatusLabel,
  isNetworkManagedKind,
  packageFor,
  saveDeviceCardOrder,
  subscribeSupportPackages,
  systemMouseCardId,
} from './model'
import type { DeviceController } from './useDeviceInstances'
import './DeviceHub.css'
import './DeviceCards.css'
import '../capture/DeviceCaptureWorkbench.css'

export { DeviceDiscoverySection, type DeviceDiscoveryProps }

const DeviceCaptureWorkbench = lazy(() =>
  import('../capture/DeviceCaptureWorkbench').then(mod => ({ default: mod.DeviceCaptureWorkbench })),
)
const ConnectionTroubleshootPage = lazy(() =>
  import('./ConnectionTroubleshootPage').then(mod => ({ default: mod.ConnectionTroubleshootPage })),
)

type Props = {
  mappingStyle: MappingEditorStyle
  bindInstanceId?: string | null
  onBindingOpened?: () => void
  selectedInstanceId: string | null
  onSelectInstance: (id: string | null) => void
  captureOpen?: boolean
  onCaptureOpenChange?: (open: boolean) => void
  onDeviceOrderChange?: () => void
  topSlot?: ReactNode
  controller: DeviceController
  native: boolean
  platform: Platform
  permissions: MacPermissions
  onBrandClick: () => void
  onPermissions: () => void
  onLegacy: (id: DeviceId) => void
  onOpenAudioCalibration: (instanceId: string) => void
  onOpenAudioDriver: () => void
  onOpenBluetoothSettings: () => void
  onOpenDeviceManager: () => void
  onOpenLogs?: () => void
  driverAction: ManagedDriverAction | null
  onInstallDriver: (
    instanceId: string,
  ) => Promise<ManagedDriverInstallOutcome | void> | ManagedDriverInstallOutcome | void
  onUnbindDevice: (instanceId: string) => Promise<void>
  onRemoveDevice: (instanceId: string) => Promise<void>
  mouseProfileName: string
  onToast?: (message: string) => void
}

export function DeviceHub(props: Props) {
  useSyncExternalStore(subscribeSupportPackages, getSupportPackages, getSupportPackages)
  const { controller, native } = props
  const { snapshot, error, busy } = controller
  const { selectedInstanceId: selected, onSelectInstance: setSelected } = props
  const hubLibraryContext = useContext(BehaviorLibraryContext)
  const hubRetainedKinds = useMemo(() => snapshot.store.instances.map(item => item.kind), [snapshot.store.instances])
  const { modelsByCode: hubModelsByCode } = useDeviceModelCatalog(
    hubLibraryContext?.client,
    hubLibraryContext?.accountReady ?? true,
    { native, retainedKinds: hubRetainedKinds },
  )
  const [integration, setIntegration] = useState<Integration | null>(null)
  const [internalCaptureOpen, setInternalCaptureOpen] = useState(false)
  const captureOpen = props.captureOpen ?? internalCaptureOpen
  const setCaptureOpen = (next: boolean) => {
    if (props.onCaptureOpenChange) props.onCaptureOpenChange(next)
    else setInternalCaptureOpen(next)
  }
  const [troubleshootOpen, setTroubleshootOpen] = useState(false)
  const [draggingInstanceId, setDraggingInstanceId] = useState<string | null>(null)
  const [dragOverInstanceId, setDragOverInstanceId] = useState<string | null>(null)
  const [savedCardOrder, setSavedCardOrder] = useState<string[]>(getStoredDeviceCardOrder)
  const didDragRef = useRef(false)
  const pointerDragRef = useRef<{
    id: string
    pointerId: number
    startX: number
    startY: number
    overId: string
    active: boolean
  } | null>(null)
  useEffect(() => {
    if (!props.bindInstanceId) return
    const target = snapshot.store.instances.find(item => item.id === props.bindInstanceId)
    if (!target) return
    setIntegration({ kind: target.kind, instance: target })
    props.onBindingOpened?.()
  }, [props.bindInstanceId, props.onBindingOpened, snapshot.store.instances])
  const instance = snapshot.store.instances.find(i => i.id === selected)
  const instanceById = new Map(snapshot.store.instances.map(item => [item.id, item]))
  const allCardIds = [...snapshot.store.instances.map(item => item.id), systemMouseCardId]
  const availableCardIds = new Set(allCardIds)
  const orderedCardIds = [
    ...savedCardOrder.filter(id => availableCardIds.has(id)),
    ...allCardIds.filter(id => !savedCardOrder.includes(id)),
  ]
  const orderedCardIdsKey = orderedCardIds.join('\0')
  useEffect(() => {
    saveDeviceCardOrder(orderedCardIds)
    setSavedCardOrder(current => {
      if (current.length === orderedCardIds.length && current.every((id, index) => id === orderedCardIds[index])) {
        return current
      }
      return orderedCardIds
    })
  }, [orderedCardIdsKey])
  function reorderCards(sourceId: string, targetId: string) {
    if (sourceId === targetId) return
    const ids = [...orderedCardIds]
    const sourceIndex = ids.indexOf(sourceId)
    const targetIndex = ids.indexOf(targetId)
    if (sourceIndex < 0 || targetIndex < 0) return
    ids.splice(sourceIndex, 1)
    const nextTargetIndex = ids.indexOf(targetId)
    ids.splice(sourceIndex < targetIndex ? nextTargetIndex + 1 : nextTargetIndex, 0, sourceId)
    setSavedCardOrder(ids)
    saveDeviceCardOrder(ids)
    props.onDeviceOrderChange?.()
    const managedIds = ids.filter(id => id !== systemMouseCardId && instanceById.has(id))
    const currentManagedIds = snapshot.store.instances.map(item => item.id)
    if (managedIds.some((id, index) => id !== currentManagedIds[index])) void controller.reorder(managedIds)
  }
  function finishDevicePointerDrag(targetId?: string) {
    const drag = pointerDragRef.current
    if (!drag) return
    const source = document.querySelector<HTMLElement>(`[data-instance-id="${CSS.escape(drag.id)}"]`)
    if (source?.hasPointerCapture(drag.pointerId)) source.releasePointerCapture(drag.pointerId)
    if (drag.active) {
      didDragRef.current = true
      const destinationId = targetId ?? drag.overId
      if (destinationId && destinationId !== drag.id) reorderCards(drag.id, destinationId)
    }
    pointerDragRef.current = null
    setDraggingInstanceId(null)
    setDragOverInstanceId(null)
    window.setTimeout(() => {
      didDragRef.current = false
    }, 0)
  }
  function handleDevicePointerDown(event: ReactPointerEvent<HTMLButtonElement>, id: string) {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    didDragRef.current = false
    pointerDragRef.current = {
      id,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      overId: id,
      active: false,
    }
  }
  useEffect(() => {
    const trackPointer = (event: PointerEvent) => {
      const drag = pointerDragRef.current
      if (!drag || drag.pointerId !== event.pointerId) return
      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-instance-id]')
        ?.dataset.instanceId
      drag.overId = target ?? ''
      if (!drag.active) {
        const distance = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY)
        if (distance < 6) return
        drag.active = true
        didDragRef.current = true
        setDraggingInstanceId(drag.id)
      }
      event.preventDefault()
      setDragOverInstanceId(target && target !== drag.id ? target : null)
    }
    const finishOutsideCard = (event: PointerEvent) => {
      if (pointerDragRef.current?.pointerId === event.pointerId) {
        event.preventDefault()
        finishDevicePointerDrag()
      }
    }
    window.addEventListener('pointermove', trackPointer)
    window.addEventListener('pointerup', finishOutsideCard)
    window.addEventListener('pointercancel', finishOutsideCard)
    return () => {
      window.removeEventListener('pointermove', trackPointer)
      window.removeEventListener('pointerup', finishOutsideCard)
      window.removeEventListener('pointercancel', finishOutsideCard)
    }
  })
  const localCloudOverrides = getLocalCloudDescriptorOverrides()
  const banner = (
    <>
      {!native && <p className="managed-notice">浏览器预览 · 设备连接需使用桌面应用</p>}
      {(error || snapshot.error || snapshot.scanError) && (
        <p className="managed-error" role="alert">
          {error || snapshot.error || snapshot.scanError}
        </p>
      )}
      {!instance && renderLocalCloudOverrideWarning(localCloudOverrides, native)}
    </>
  )
  const isWorkspaceView = Boolean(instance || captureOpen || troubleshootOpen)

  return (
    <section className={`managed-hub ${isWorkspaceView ? 'has-workspace mapping-active' : 'managed-hub-overview'}`}>
      {instance ? (
        <>
          {banner}
          <InstanceWorkspace
            key={instance.id}
            {...props}
            instance={instance}
            catalogModel={hubModelsByCode.get(instance.kind) ?? null}
            deviceOptions={buildWorkspaceDeviceOptions(snapshot.store.instances, orderedCardIds)}
            onSelectDevice={id => {
              if (id === systemMouseCardId) props.onLegacy('mouse')
              else setSelected(id)
            }}
            batteryLevel={batteryForDevice(instance.binding, snapshot.discovered)}
            onBack={() => setSelected(null)}
            onBind={() => setIntegration({ kind: instance.kind, instance })}
          />
        </>
      ) : captureOpen ? (
        <Suspense fallback={null}>
          <DeviceCaptureWorkbench
            native={native}
            onBack={() => setCaptureOpen(false)}
            onDevicesChanged={() => void controller.refresh()}
            onInstalledLocalDevice={installedKind => {
              void (async () => {
                const snap = await controller.refresh()
                const matched = snap.discovered.find(
                  d => deviceMatchesKind(d, installedKind) && !snap.store.instances.some(i => i.binding === d.id),
                )
                setCaptureOpen(false)
                setIntegration({ kind: installedKind, ...(matched ? { device: matched } : {}) })
              })()
            }}
            onToast={props.onToast}
          />
        </Suspense>
      ) : troubleshootOpen ? (
        <Suspense fallback={null}>
          <ConnectionTroubleshootPage
            native={native}
            platform={props.platform}
            onBack={() => setTroubleshootOpen(false)}
            onOpenBluetoothSettings={props.onOpenBluetoothSettings}
            onOpenDeviceManager={props.onOpenDeviceManager}
            onOpenLogs={props.onOpenLogs}
            onToast={props.onToast}
          />
        </Suspense>
      ) : (
        <>
          <ContextBar
            title="我的设备"
            titleId="my-devices-title"
            badge={<span className="my-devices-total">{orderedCardIds.length} 台已接入</span>}
            actions={
              <div className="my-devices-heading-actions">
                <button type="button" className="ax-btn ax-btn-sm" onClick={() => setCaptureOpen(true)}>
                  <Radio size={14} aria-hidden="true" />
                  适配新设备
                </button>
                <button type="button" className="ax-btn ax-btn-sm ax-btn-primary" onClick={() => setIntegration({})}>
                  <Plus size={14} aria-hidden="true" />
                  手动添加设备
                </button>
              </div>
            }
          />
          <div className="managed-hub-body">
            {props.topSlot && <div className="device-hub-top-slot">{props.topSlot}</div>}
            {banner}
            <div className="managed-device-sections">
              <section className="managed-device-section" aria-labelledby="my-devices-title">
                <div className="managed-device-grid">
                  {orderedCardIds.map(cardId => {
                    const item = instanceById.get(cardId)
                    if (item) {
                      return (
                        <DeviceCard
                          key={item.id}
                          instanceId={item.id}
                          kind={item.kind}
                          title={item.name}
                          subtitle={`实例 ${item.id.slice(-6)} · ${packageFor(item.kind).model}`}
                          status={native ? instanceStatusLabel(item, snapshot) : '预览配置'}
                          state={native ? instanceState(item, snapshot) : undefined}
                          unbound={!item.binding && !isNetworkManagedKind(item.kind)}
                          batteryLevel={batteryForDevice(item.binding, snapshot.discovered)}
                          profile={
                            item.profiles.find(
                              p =>
                                p.id ===
                                (controller.snapshot.runtime[item.id]?.effectiveProfileId ?? item.activeProfileId),
                            )?.name
                          }
                          applicationProfileCount={item.applicationProfiles?.length ?? 0}
                          applicationProfileSwitching={item.appProfileSwitching === true}
                          onClick={() => {
                            if (didDragRef.current) {
                              didDragRef.current = false
                              return
                            }
                            setSelected(item.id)
                          }}
                          dragging={draggingInstanceId === item.id}
                          dragOver={dragOverInstanceId === item.id}
                          onPointerDown={event => handleDevicePointerDown(event, item.id)}
                        />
                      )
                    }
                    if (cardId !== systemMouseCardId) return null
                    return (
                      <DeviceCard
                        key={systemMouseCardId}
                        instanceId={systemMouseCardId}
                        kind="mouse"
                        title="系统鼠标"
                        subtitle="按键、滚轮和屏幕边缘"
                        status="系统输入源"
                        profile={props.mouseProfileName}
                        dragging={draggingInstanceId === systemMouseCardId}
                        dragOver={dragOverInstanceId === systemMouseCardId}
                        onPointerDown={event => handleDevicePointerDown(event, systemMouseCardId)}
                        onClick={() => {
                          if (didDragRef.current) {
                            didDragRef.current = false
                            return
                          }
                          props.onLegacy('mouse')
                        }}
                      />
                    )
                  })}
                </div>
              </section>
              <DeviceDiscoverySection
                {...props}
                onIntegrated={setSelected}
                onOpenTroubleshoot={() => setTroubleshootOpen(true)}
              />
            </div>
          </div>
        </>
      )}
      {integration &&
        createPortal(
          <IntegrationDialog
            {...props}
            initial={integration}
            onClose={() => setIntegration(null)}
            onOpenCapture={() => {
              setIntegration(null)
              setCaptureOpen(true)
            }}
            onComplete={id => {
              setIntegration(null)
              setSelected(id)
            }}
          />,
          document.body,
        )}
      {busy && (
        <span className="managed-saving" role="status">
          正在保存…
        </span>
      )}
    </section>
  )
}
