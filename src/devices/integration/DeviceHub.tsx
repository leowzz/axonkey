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
} from 'react'
import { createPortal } from 'react-dom'
import { invoke } from '@tauri-apps/api/core'
import { Check, Copy, Plus, Radio, Sparkles } from 'lucide-react'
import { buildAgentCliPrompt } from '../../agentPrompt.ts'
import type {
  MacPermissions,
  ManagedDriverAction,
  ManagedDriverInstallOutcome,
  MappingEditorStyle,
  Platform,
} from '../../appTypes'
import { writeClipboardText } from '../../clipboard'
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
const AgentConfigDialog = lazy(() =>
  import('../../components/AgentConfigDialog').then(mod => ({ default: mod.AgentConfigDialog })),
)

type Props = {
  mappingStyle: MappingEditorStyle
  bindInstanceId?: string | null
  onBindingOpened?: () => void
  selectedInstanceId: string | null
  onSelectInstance: (id: string | null) => void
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
  const [captureOpen, setCaptureOpen] = useState(false)
  const [troubleshootOpen, setTroubleshootOpen] = useState(false)
  const [agentDialogOpen, setAgentDialogOpen] = useState(false)
  const [agentCliPath, setAgentCliPath] = useState<string | null>(null)
  const [agentCopyState, setAgentCopyState] = useState<'idle' | 'copied'>('idle')
  const pendingAgentPathRef = useRef<Promise<string | null> | null>(null)
  const agentCopyTimerRef = useRef<number | null>(null)
  const [draggingInstanceId, setDraggingInstanceId] = useState<string | null>(null)
  const [dragOverInstanceId, setDragOverInstanceId] = useState<string | null>(null)
  const [savedCardOrder, setSavedCardOrder] = useState<string[]>(getStoredDeviceCardOrder)
  const didDragRef = useRef(false)
  useEffect(() => {
    if (!native || typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return
    let cancelled = false
    const request = invoke<string>('cli_executable_path').then(
      value => (typeof value === 'string' && value.trim() ? value.trim() : null),
      () => null,
    )
    pendingAgentPathRef.current = request
    void request.then(resolved => {
      if (!cancelled && resolved) setAgentCliPath(resolved)
    })
    return () => {
      cancelled = true
    }
  }, [native])
  useEffect(
    () => () => {
      if (agentCopyTimerRef.current !== null) window.clearTimeout(agentCopyTimerRef.current)
    },
    [],
  )
  const handleCopyAgentPrompt = async () => {
    try {
      const resolved = agentCliPath ?? (await pendingAgentPathRef.current) ?? null
      await writeClipboardText(buildAgentCliPrompt(resolved))
      setAgentCopyState('copied')
      props.onToast?.('已复制 Agent 提示词')
      if (agentCopyTimerRef.current !== null) window.clearTimeout(agentCopyTimerRef.current)
      agentCopyTimerRef.current = window.setTimeout(() => setAgentCopyState('idle'), 2200)
    } catch {
      setAgentCopyState('idle')
      props.onToast?.('复制失败，请点「用法与示例」手动复制')
    }
  }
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
  return (
    <section
      className={`managed-hub ${instance || captureOpen || troubleshootOpen ? 'has-workspace mapping-active' : ''}`}
    >
      {!captureOpen && !troubleshootOpen && banner}
      {instance ? (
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
          <header className="my-devices-heading">
            <div className="my-devices-heading-main">
              <button className="my-devices-brand" aria-label="Axonkey" title="Axonkey" onClick={props.onBrandClick}>
                <img src={new URL('../../../src-tauri/icons/128x128@2x.png', import.meta.url).href} alt="" />
                Axonkey
              </button>
              <h1 id="my-devices-title">我的设备</h1>
              <span className="my-devices-total">{orderedCardIds.length} 台已接入</span>
            </div>
            <div className="my-devices-heading-actions">
              <button className="my-devices-integrate" onClick={() => setCaptureOpen(true)}>
                <Radio size={15} />
                适配新设备
              </button>
              <button className="my-devices-integrate" onClick={() => setIntegration({})}>
                <Plus size={15} />
                手动添加设备
              </button>
            </div>
          </header>
          <aside className="home-ai-entry" aria-label="AI 配置入口">
            <div className="home-ai-entry-main">
              <span className="home-ai-entry-badge" aria-hidden="true">
                <Sparkles size={14} />
              </span>
              <div className="home-ai-entry-text">
                <strong className="home-ai-entry-title">AI 配置</strong>
                <span className="home-ai-entry-desc">
                  把提示词发给 Claude Code、Codex、Cursor 等 AI，直接代配按键、预制方案与快捷交互窗
                </span>
              </div>
            </div>
            <div className="home-ai-entry-actions">
              <button
                type="button"
                className="home-ai-copy-btn"
                data-copied={agentCopyState === 'copied' || undefined}
                aria-label="复制 Agent 提示词"
                onClick={() => void handleCopyAgentPrompt()}
              >
                {agentCopyState === 'copied' ? (
                  <Check size={14} aria-hidden="true" />
                ) : (
                  <Copy size={14} aria-hidden="true" />
                )}
                <span role="status">{agentCopyState === 'copied' ? '已复制提示词' : '复制提示词'}</span>
              </button>
              <button
                type="button"
                className="my-devices-integrate"
                aria-haspopup="dialog"
                onClick={() => setAgentDialogOpen(true)}
              >
                用法与示例
              </button>
            </div>
          </aside>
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
      {agentDialogOpen &&
        createPortal(
          <Suspense fallback={null}>
            <AgentConfigDialog
              native={native}
              initialCliPath={agentCliPath}
              onClose={() => setAgentDialogOpen(false)}
              onToast={props.onToast}
            />
          </Suspense>,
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
