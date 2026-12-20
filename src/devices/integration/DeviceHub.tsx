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
import { invoke } from '@tauri-apps/api/core'
import { createPortal } from 'react-dom'
import { Pencil, Plus, Radio, Trash2 } from 'lucide-react'
import { ContextBar } from '../../app/ContextBar'
import type {
  MacPermissions,
  ManagedDriverAction,
  ManagedDriverInstallOutcome,
  MappingEditorStyle,
  Platform,
} from '../../appTypes'
import { AppErrorBoundary } from '../../components/AppErrorBoundary'
import { BehaviorLibraryContext } from '../../cloud/BehaviorLibraryContext'
import {
  applyLocalCustomDevices,
  removeLocalCustomDevice,
  type LocalCustomDeviceEntry,
} from '../../cloud/deviceModelCatalog'
import { useDeviceModelCatalog } from '../../cloud/useDeviceModelCatalog'
import type { InstalledLocalDeviceHandoff } from '../capture/DeviceCaptureWorkbench'
import { captureDeleteLocalDevice } from '../capture/model'
import type { DeviceId } from '../types.ts'
import { DeviceCard } from './DeviceCard'
import { DeviceDiscoverySection, type DeviceDiscoveryProps } from './DeviceDiscoverySection'
import { InstanceWorkspace } from './InstanceWorkspace'
import { IntegrationDialog, renderLocalCloudOverrideWarning, type Integration } from './IntegrationDialog'
import {
  batteryForDevice,
  deviceMatchesKind,
  getLocalCloudDescriptorOverrides,
  getStoredDeviceCardOrder,
  getSupportPackages,
  instanceState,
  instanceStatusLabel,
  isLocalCustomCatalogModel,
  isNetworkManagedKind,
  newInstance,
  packageFor,
  saveDeviceCardOrder,
  subscribeSupportPackages,
  systemMouseCardId,
  type DeviceInstance,
} from './model'
import type { DeviceController } from './useDeviceInstances'
import './DeviceHub.css'
import './DeviceCards.css'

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
  openAddDevice?: boolean
  onAddDeviceOpened?: () => void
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

function previewLocalStorage(native: boolean) {
  if (native || typeof window === 'undefined') return undefined
  try {
    return 'localStorage' in window ? window.localStorage : undefined
  } catch {
    return undefined
  }
}

export function DeviceHub(props: Props) {
  useSyncExternalStore(subscribeSupportPackages, getSupportPackages, getSupportPackages)
  const { controller, native } = props
  const { snapshot, error, busy } = controller
  const { selectedInstanceId: selected, onSelectInstance: setSelected } = props
  const hubLibraryContext = useContext(BehaviorLibraryContext)
  const hubRetainedKinds = useMemo(() => snapshot.store.instances.map(item => item.kind), [snapshot.store.instances])
  const {
    items: hubCatalogItems,
    modelsByCode: hubModelsByCode,
    refresh: refreshHubCatalog,
  } = useDeviceModelCatalog(hubLibraryContext?.client, hubLibraryContext?.accountReady ?? true, {
    native,
    retainedKinds: hubRetainedKinds,
  })
  const [integration, setIntegration] = useState<Integration | null>(null)
  const [internalCaptureOpen, setInternalCaptureOpen] = useState(false)
  const [editingLocalKind, setEditingLocalKind] = useState<string | null>(null)
  const [confirmDeleteLocalModel, setConfirmDeleteLocalModel] = useState<{ kind: string; name: string } | null>(null)
  const [deletingLocalKind, setDeletingLocalKind] = useState<string | null>(null)
  const [deleteLocalError, setDeleteLocalError] = useState('')
  const captureOpen = props.captureOpen ?? internalCaptureOpen
  const setCaptureOpen = (next: boolean) => {
    if (!next) setEditingLocalKind(null)
    if (props.onCaptureOpenChange) props.onCaptureOpenChange(next)
    else setInternalCaptureOpen(next)
  }
  useEffect(() => {
    if (!captureOpen) setEditingLocalKind(null)
  }, [captureOpen])
  const confirmDeleteDialogRef = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!confirmDeleteLocalModel) return
    const previousFocus = typeof document !== 'undefined' ? document.activeElement : null
    const root = typeof document !== 'undefined' ? document.getElementById('root') : null
    const wasInert = root?.inert ?? false
    if (root) root.inert = true
    confirmDeleteDialogRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !deletingLocalKind) {
        event.preventDefault()
        setConfirmDeleteLocalModel(null)
        setDeleteLocalError('')
        return
      }
      if (event.key !== 'Tab') return
      const controls = confirmDeleteDialogRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
      const first = controls?.[0]
      const last = controls?.[controls.length - 1]
      if (!first) {
        event.preventDefault()
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last?.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      if (root) root.inert = wasInert
      if (typeof HTMLElement !== 'undefined' && previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus()
      }
    }
  }, [confirmDeleteLocalModel, deletingLocalKind])
  const localCustomModels = useMemo(
    () => hubCatalogItems.filter(item => isLocalCustomCatalogModel(item)),
    [hubCatalogItems],
  )
  const affectedDeleteInstanceCount = confirmDeleteLocalModel
    ? snapshot.store.instances.filter(item => item.kind === confirmDeleteLocalModel.kind).length
    : 0
  function openNewCapture() {
    setIntegration(null)
    setSelected(null)
    setTroubleshootOpen(false)
    setEditingLocalKind(null)
    setCaptureOpen(true)
  }
  function openEditLocalModel(kind: string) {
    setIntegration(null)
    setSelected(null)
    setEditingLocalKind(kind)
    setCaptureOpen(true)
  }
  async function deleteLocalModel(kind: string, displayName?: string) {
    await captureDeleteLocalDevice(kind, native)
    removeLocalCustomDevice(kind, previewLocalStorage(native))
    await refreshHubCatalog().catch(() => {})
    await controller.refresh()
    props.onToast?.(`已删除本机自定义型号「${displayName || kind}」`)
  }
  async function handleConfirmDeleteLocalModel() {
    if (!confirmDeleteLocalModel) return
    const target = confirmDeleteLocalModel
    setDeletingLocalKind(target.kind)
    setDeleteLocalError('')
    try {
      await deleteLocalModel(target.kind, target.name)
      setConfirmDeleteLocalModel(null)
    } catch (e) {
      setDeleteLocalError(e instanceof Error ? e.message : String(e))
    } finally {
      setDeletingLocalKind(null)
    }
  }
  async function handleInstalledLocalDevice(installedKind: string, handoff?: InstalledLocalDeviceHandoff) {
    const kind = handoff?.kind?.trim() || installedKind
    const displayName = handoff?.displayName?.trim() || ''
    const quarborTarget = handoff?.quarborTarget?.trim() || null
    const preferredDeviceId = handoff?.discoveredDeviceId?.trim() || null

    if (hubLibraryContext?.client) {
      if (native) {
        await invoke<LocalCustomDeviceEntry[]>('list_local_custom_devices')
          .then(list => {
            if (Array.isArray(list)) applyLocalCustomDevices(list)
          })
          .catch(() => {})
      }
      void refreshHubCatalog().catch(() => {})
    } else {
      await refreshHubCatalog().catch(() => {})
    }
    const snap = await controller.refresh()

    const preferredDevice = preferredDeviceId ? snap.discovered.find(d => d.id === preferredDeviceId) : undefined
    const preferredUsable =
      preferredDevice &&
      preferredDevice.identityQuality !== 'ambiguous' &&
      !snap.store.instances.some(i => i.binding === preferredDevice.id && i.kind !== kind)
        ? preferredDevice
        : undefined
    const matchedDevice =
      preferredUsable ??
      snap.discovered.find(
        d =>
          deviceMatchesKind(d, kind) &&
          d.identityQuality !== 'ambiguous' &&
          !snap.store.instances.some(i => i.binding === d.id && i.kind !== kind),
      )

    if (!matchedDevice) {
      const ambiguousFallback =
        preferredDevice?.identityQuality === 'ambiguous'
          ? preferredDevice
          : snap.discovered.find(d => deviceMatchesKind(d, kind) && !snap.store.instances.some(i => i.binding === d.id))
      setCaptureOpen(false)
      setIntegration({ kind, ...(ambiguousFallback ? { device: ambiguousFallback } : {}) })
      return
    }

    const existingBound = snap.store.instances.find(i => i.kind === kind && i.binding === matchedDevice.id)
    const existingUnbound = !existingBound ? snap.store.instances.find(i => i.kind === kind && !i.binding) : undefined

    try {
      let targetInstanceId: string | undefined
      if (existingBound) {
        if (quarborTarget && existingBound.quarborTarget !== quarborTarget) {
          const savedSnap = await controller.put({ ...existingBound, quarborTarget }, { quarborTarget })
          targetInstanceId = savedSnap.store.instances.find(i => i.id === existingBound.id)?.id ?? existingBound.id
        } else {
          targetInstanceId = existingBound.id
        }
      } else {
        const base = existingUnbound ?? newInstance(kind, matchedDevice.id, { quarborTarget })
        const nextInstance: DeviceInstance = {
          ...base,
          name: existingUnbound ? existingUnbound.name : displayName || base.name,
          binding: matchedDevice.id,
          ...(quarborTarget ? { quarborTarget } : {}),
        }
        const savedSnap = await controller.put(nextInstance, quarborTarget ? { quarborTarget } : undefined)
        const saved =
          (nextInstance.id
            ? savedSnap.store.instances.find(i => i.id === nextInstance.id)
            : savedSnap.store.instances.find(i => i.kind === kind && i.binding === matchedDevice.id)) ??
          savedSnap.store.instances[savedSnap.store.instances.length - 1]
        targetInstanceId = saved?.id
      }
      if (targetInstanceId) {
        setCaptureOpen(false)
        setIntegration(null)
        setSelected(targetInstanceId)
        return
      }
    } catch (e) {
      props.onToast?.(`自动启用失败，请手动完成集成：${e instanceof Error ? e.message : String(e)}`)
    }

    setCaptureOpen(false)
    setIntegration({ kind, device: matchedDevice })
  }
  const [troubleshootOpen, setTroubleshootOpen] = useState(false)
  const [draggingInstanceId, setDraggingInstanceId] = useState<string | null>(null)
  const [dragOverInstanceId, setDragOverInstanceId] = useState<string | null>(null)
  const [savedCardOrder, setSavedCardOrder] = useState<string[]>(getStoredDeviceCardOrder)
  const didDragRef = useRef(false)
  const reorderSeqRef = useRef(0)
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
  useEffect(() => {
    if (!props.openAddDevice) return
    setTroubleshootOpen(false)
    setIntegration({})
    props.onAddDeviceOpened?.()
  }, [props.openAddDevice, props.onAddDeviceOpened])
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
    const previousOrder = [...orderedCardIds]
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
    if (managedIds.some((id, index) => id !== currentManagedIds[index])) {
      const seq = ++reorderSeqRef.current
      void controller.reorder(managedIds).catch(error => {
        if (reorderSeqRef.current === seq) {
          setSavedCardOrder(previousOrder)
          saveDeviceCardOrder(previousOrder)
          props.onDeviceOrderChange?.()
        }
        props.onToast?.(`保存设备顺序失败：${error instanceof Error ? error.message : String(error)}`)
      })
    }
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
  const finishDevicePointerDragRef = useRef(finishDevicePointerDrag)
  finishDevicePointerDragRef.current = finishDevicePointerDrag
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
        finishDevicePointerDragRef.current()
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
  }, [])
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
            batteryLevel={batteryForDevice(instance.binding, snapshot.discovered)}
            onBack={() => setSelected(null)}
            onBind={() => setIntegration({ kind: instance.kind, instance })}
          />
        </>
      ) : captureOpen ? (
        <AppErrorBoundary>
          <Suspense fallback={null}>
            <DeviceCaptureWorkbench
              native={native}
              platform={props.platform}
              editingLocalKind={editingLocalKind}
              onBack={() => setCaptureOpen(false)}
              onDevicesChanged={() => {
                void refreshHubCatalog().catch(() => {})
                void controller.refresh()
              }}
              onInstalledLocalDevice={(installedKind, handoff) => {
                void handleInstalledLocalDevice(installedKind, handoff)
              }}
              onToast={props.onToast}
            />
          </Suspense>
        </AppErrorBoundary>
      ) : troubleshootOpen ? (
        <AppErrorBoundary>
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
        </AppErrorBoundary>
      ) : (
        <>
          <ContextBar
            title="我的设备"
            titleId="my-devices-title"
            badge={<span className="my-devices-total">{orderedCardIds.length} 台已接入</span>}
            actions={
              <div className="my-devices-heading-actions">
                <button type="button" className="ax-btn ax-btn-sm" onClick={openNewCapture}>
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
              {localCustomModels.length > 0 && (
                <section className="managed-local-models-section" aria-labelledby="local-custom-models-title">
                  <div className="managed-local-models-head">
                    <h3 id="local-custom-models-title">本机自定义型号</h3>
                    <span className="managed-discovered-count">{localCustomModels.length}</span>
                  </div>
                  <div className="managed-local-models-list">
                    {localCustomModels.map(item => {
                      const pkg = packageFor(item.code)
                      return (
                        <div key={item.code} className="managed-local-model-card" data-local-kind={item.code}>
                          <span className="managed-local-model-artwork">
                            <img src={pkg.artwork} alt="" />
                          </span>
                          <div className="managed-local-model-info">
                            <strong>{item.name}</strong>
                            <small>{item.model || item.code}</small>
                          </div>
                          <div className="managed-local-model-actions" role="group" aria-label={`${item.name} 操作`}>
                            <button
                              type="button"
                              className="managed-local-model-btn"
                              disabled={Boolean(deletingLocalKind)}
                              onClick={() => openEditLocalModel(item.code)}
                            >
                              <Pencil size={13} aria-hidden="true" />
                              重新适配
                            </button>
                            <button
                              type="button"
                              className="managed-local-model-btn danger"
                              disabled={Boolean(deletingLocalKind)}
                              onClick={() => {
                                setDeleteLocalError('')
                                setConfirmDeleteLocalModel({ kind: item.code, name: item.name })
                              }}
                            >
                              <Trash2 size={13} aria-hidden="true" />
                              删除型号
                            </button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </section>
              )}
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
            onOpenCapture={openNewCapture}
            onEditLocalModel={openEditLocalModel}
            onDeleteLocalModel={kind =>
              deleteLocalModel(kind, hubModelsByCode.get(kind)?.name ?? packageFor(kind).name)
            }
            onToast={props.onToast}
            onComplete={id => {
              setIntegration(null)
              setSelected(id)
            }}
          />,
          document.body,
        )}
      {confirmDeleteLocalModel &&
        createPortal(
          <div
            className="managed-confirm-backdrop is-global"
            onClick={event => {
              if (event.target === event.currentTarget && !deletingLocalKind) {
                setConfirmDeleteLocalModel(null)
                setDeleteLocalError('')
              }
            }}
          >
            <section
              ref={confirmDeleteDialogRef}
              className="behavior-dialog managed-confirm-dialog"
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="hub-delete-local-model-title"
              aria-describedby="hub-delete-local-model-desc"
            >
              <header className="behavior-dialog-head">
                <h2 id="hub-delete-local-model-title">确认删除自定义型号？</h2>
              </header>
              <div className="behavior-dialog-body" id="hub-delete-local-model-desc">
                <p>
                  将从本机目录删除「{confirmDeleteLocalModel.name}」（{confirmDeleteLocalModel.kind}
                  ）的自定义设备描述文件，此操作无法撤销。
                </p>
                {affectedDeleteInstanceCount > 0 && (
                  <p className="managed-confirm-warning">
                    当前有 {affectedDeleteInstanceCount}{' '}
                    台已接入设备正在使用此型号，删除后需重新适配才可恢复自定义定义。
                  </p>
                )}
                {deleteLocalError && (
                  <p className="managed-error" role="alert">
                    {deleteLocalError}
                  </p>
                )}
              </div>
              <footer className="managed-dialog-footer">
                <button
                  type="button"
                  disabled={Boolean(deletingLocalKind)}
                  onClick={() => {
                    setConfirmDeleteLocalModel(null)
                    setDeleteLocalError('')
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="managed-danger-button"
                  disabled={Boolean(deletingLocalKind)}
                  onClick={() => void handleConfirmDeleteLocalModel()}
                >
                  {deletingLocalKind ? '正在删除…' : '确认删除'}
                </button>
              </footer>
            </section>
          </div>,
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
