import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Check, ChevronDown, Pencil, RefreshCw, Search, Trash2, TriangleAlert, X } from 'lucide-react'
import type { MacPermissions, ManagedDriverInstallOutcome, Platform } from '../../appTypes'
import { BehaviorLibraryContext } from '../../cloud/BehaviorLibraryContext'
import {
  getLocalCustomDeviceByKind,
  removeLocalCustomDevice,
  type CatalogDeviceModel,
} from '../../cloud/deviceModelCatalog'
import { useDeviceModelCatalog } from '../../cloud/useDeviceModelCatalog'
import { captureDeleteLocalDevice } from '../capture/model'
import { MobileAppDownloadCard } from '../axonkey-mobile/MobileAppDownloadCard'
import {
  getPresetsForDevice,
  materializePresetToProfile,
  pickDefaultPreset,
  summarizePresetHighlights,
} from '../bundledPresets.ts'
import { DeviceBindingPicker } from './IntegrationControls'
import { ModelCatalogBody, ModelTagPills } from './ModelMarkdown'
import {
  deviceMatchesKind,
  getLocalCloudDescriptorOverrides,
  getSupportPackages,
  isLocalCustomCatalogModel,
  isMobileRemoteDevice,
  isMobileRemoteKind,
  isNetworkManagedKind,
  localCloudOverrideWarningText,
  mobileRemoteFallbackKind,
  mobileRemoteKindForSoftware,
  mobileRemoteKinds,
  newInstance,
  packageFor,
  subscribeSupportPackages,
  supportsWindowsDriver,
  usesHidVoice,
  type DeviceInstance,
  type DeviceKind,
  type DiscoveredDevice,
} from './model'
import type { DeviceController } from './useDeviceInstances'

export type Integration = { kind?: DeviceKind; device?: DiscoveredDevice; instance?: DeviceInstance }

export type IntegrationProps = {
  controller: DeviceController
  native: boolean
  platform: Platform
  permissions: MacPermissions
  onPermissions: () => void
  onInstallDriver?: (
    instanceId: string,
  ) => Promise<ManagedDriverInstallOutcome | void> | ManagedDriverInstallOutcome | void
}

type IntegrationStep = 'kind' | 'mobile-model' | 'details'

export function packageSubtitle(pkg: { kind: DeviceKind; name: string; model: string }, platform?: Platform) {
  const model = pkg.model.split(' · ')[0]
  return [
    pkg.name.includes(model) ? '' : model,
    usesHidVoice(pkg.kind) && platform && platform !== 'windows' && platform !== 'macos' ? '仅配置' : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

export function renderLocalCloudOverrideWarning(
  overrides: ReturnType<typeof getLocalCloudDescriptorOverrides>,
  native: boolean,
) {
  if (overrides.length === 0) return null
  return (
    <div className="managed-warning" role="status">
      <TriangleAlert size={15} aria-hidden="true" />
      <span>{localCloudOverrideWarningText(overrides)}</span>
      {native && (
        <button
          type="button"
          onClick={() => {
            void invoke('open_local_custom_devices_dir', { highlightFile: null }).catch(() => {})
          }}
        >
          打开本机目录
        </button>
      )}
    </div>
  )
}

export function catalogCardSubtitle(
  pkg: { kind: DeviceKind; name: string; model: string },
  catalogModel: CatalogDeviceModel | undefined,
  platform?: Platform,
) {
  const brand = catalogModel?.brand_name
  const showBrand = brand && !pkg.name.toLowerCase().includes(brand.toLowerCase())
  return [showBrand ? brand : '', packageSubtitle(pkg, platform)].filter(Boolean).join(' · ')
}

function previewLocalStorage(native: boolean) {
  if (native || typeof window === 'undefined') return undefined
  try {
    return 'localStorage' in window ? window.localStorage : undefined
  } catch {
    return undefined
  }
}

export function IntegrationDialog({
  initial,
  controller,
  native,
  platform,
  permissions,
  onPermissions,
  onInstallDriver,
  onClose,
  onOpenCapture,
  onEditLocalModel,
  onDeleteLocalModel,
  onToast,
  onComplete,
}: IntegrationProps & {
  initial: Integration
  onClose: () => void
  onOpenCapture?: () => void
  onEditLocalModel?: (kind: string) => void
  onDeleteLocalModel?: (kind: string) => Promise<void>
  onToast?: (message: string) => void
  onComplete: (id: string) => void
}) {
  const packages = useSyncExternalStore(subscribeSupportPackages, getSupportPackages, getSupportPackages)
  const manualAdd = !initial.kind && !initial.instance
  const mobileModelSelection = Boolean(initial.device && isMobileRemoteDevice(initial.device) && !initial.instance)
  const libraryContext = useContext(BehaviorLibraryContext)
  const retainedKinds = useMemo(
    () => controller.snapshot.store.instances.map(item => item.kind),
    [controller.snapshot.store.instances],
  )
  const {
    modelsByCode,
    loading: catalogLoading,
    refresh: refreshCatalog,
  } = useDeviceModelCatalog(libraryContext?.client, libraryContext?.accountReady ?? true, {
    native,
    retainedKinds,
    onNativeDescriptorsSynced: () => void controller.refresh(),
  })
  const [kind, setKind] = useState<DeviceKind | undefined>(() =>
    mobileModelSelection ? mobileRemoteFallbackKind : (initial.kind ?? packages[0]?.kind),
  )
  const [step, setStep] = useState<IntegrationStep>(() => (initial.kind ? 'details' : 'kind'))
  const [name, setName] = useState(
    () =>
      initial.instance?.name ??
      (mobileModelSelection
        ? packageFor(mobileRemoteFallbackKind).name
        : initial.kind
          ? packageFor(initial.kind).name
          : ''),
  )
  const [nameCustomized, setNameCustomized] = useState(false)
  const [selectedBrand, setSelectedBrand] = useState<string>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [detailsCatalogExpanded, setDetailsCatalogExpanded] = useState(false)
  // null follows discovery defaults; an empty string is the user's explicit “bind later” choice.
  const [bindingChoice, setBindingChoice] = useState<string | null>(
    initial.device?.id ?? initial.instance?.binding ?? null,
  )
  const [presetChoice, setPresetChoice] = useState<string | null>(null)
  const [localError, setError] = useState('')
  const [recognizing, setRecognizing] = useState(false)
  const [pendingInstance, setPendingInstance] = useState<DeviceInstance | null>(null)
  const [installingDriver, setInstallingDriver] = useState(false)
  const [driverInstallNotice, setDriverInstallNotice] = useState<{
    status: 'error' | 'restartRequired'
    text: string
  } | null>(null)
  const [confirmDeleteModel, setConfirmDeleteModel] = useState<{ kind: string; name: string } | null>(null)
  const [deletingLocalKind, setDeletingLocalKind] = useState<string | null>(null)
  const [deleteLocalError, setDeleteLocalError] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const confirmDeleteDialogRef = useRef<HTMLElement>(null)
  const packageGridRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(true)
  const identifyAbortRef = useRef<AbortController | null>(null)
  useEffect(() => {
    mountedRef.current = true
    const modal = dialog.current
    const focus = document.activeElement
    modal?.showModal()
    return () => {
      mountedRef.current = false
      identifyAbortRef.current?.abort()
      identifyAbortRef.current = null
      modal?.close()
      if (focus instanceof HTMLElement && focus.isConnected) focus.focus()
    }
  }, [])
  useEffect(() => {
    if (!confirmDeleteModel) return
    const previousFocus = typeof document !== 'undefined' ? document.activeElement : null
    confirmDeleteDialogRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    return () => {
      if (typeof HTMLElement !== 'undefined' && previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus()
      }
    }
  }, [confirmDeleteModel])
  const availableBrands = useMemo(() => {
    const seen = new Set<string>()
    const list: string[] = []
    for (const pkg of packages) {
      const brand = modelsByCode.get(pkg.kind)?.brand_name
      if (brand && !seen.has(brand)) {
        seen.add(brand)
        list.push(brand)
      }
    }
    return list
  }, [modelsByCode, packages])
  const effectiveBrand = selectedBrand !== 'all' && availableBrands.includes(selectedBrand) ? selectedBrand : 'all'
  const filteredPackages = useMemo(() => {
    const normalizedQuery = searchQuery.trim().toLowerCase()
    return packages.filter(pkg => {
      const catalog = modelsByCode.get(pkg.kind)
      if (effectiveBrand !== 'all' && catalog?.brand_name !== effectiveBrand) return false
      if (!normalizedQuery) return true
      return [
        pkg.name,
        pkg.model,
        pkg.kind,
        catalog?.name,
        catalog?.model,
        catalog?.brand_name,
        ...(catalog?.tags ?? []),
      ].some(field => field?.toLowerCase().includes(normalizedQuery))
    })
  }, [effectiveBrand, modelsByCode, packages, searchQuery])
  const effectivePackage =
    (kind ? filteredPackages.find(p => p.kind === kind) : undefined) ?? filteredPackages[0] ?? null
  const activeCatalogModel = effectivePackage ? modelsByCode.get(effectivePackage.kind) : undefined
  const isEffectiveLocalModel = Boolean(
    effectivePackage &&
    (isLocalCustomCatalogModel(activeCatalogModel) || Boolean(getLocalCustomDeviceByKind(effectivePackage.kind))),
  )
  const affectedDeleteInstanceCount = confirmDeleteModel
    ? controller.snapshot.store.instances.filter(item => item.kind === confirmDeleteModel.kind).length
    : 0
  const localCloudOverrides = getLocalCloudDescriptorOverrides()
  const effectiveOverrides = effectivePackage
    ? localCloudOverrides.filter(item => item.kind === effectivePackage.kind)
    : []
  const currentInstanceId = pendingInstance?.id ?? initial.instance?.id
  const candidates = controller.snapshot.discovered.filter(
    d =>
      (isMobileRemoteKind(kind) ? isMobileRemoteDevice(d) : kind && deviceMatchesKind(d, kind)) &&
      !controller.snapshot.store.instances.some(i => i.id !== currentInstanceId && i.binding === d.id),
  )
  const binding = bindingChoice ?? candidates.find(d => d.identityQuality !== 'ambiguous')?.id ?? ''
  const device = candidates.find(d => d.id === binding)
  const needsMobileModelSelection = !initial.instance && Boolean(device && isMobileRemoteDevice(device))
  const selectedPackage = kind ? packageFor(kind) : null
  const needsWindowsDriverInstall = Boolean(
    native &&
    platform === 'windows' &&
    kind &&
    supportsWindowsDriver(kind) &&
    binding &&
    onInstallDriver &&
    controller.snapshot.runtime[currentInstanceId ?? '']?.driverInstalled !== true,
  )
  const selectedOverrides = selectedPackage
    ? localCloudOverrides.filter(item => item.kind === selectedPackage.kind)
    : []
  const selectedCatalog = kind ? modelsByCode.get(kind) : undefined
  const devicePresets = useMemo(
    () => (!initial.instance && kind ? getPresetsForDevice(kind, selectedCatalog, platform) : []),
    [initial.instance, kind, platform, selectedCatalog],
  )
  const defaultPreset = useMemo(() => pickDefaultPreset(devicePresets), [devicePresets])
  const effectivePresetSlug = presetChoice ?? defaultPreset?.slug ?? 'blank'
  const selectedPreset =
    effectivePresetSlug === 'blank'
      ? null
      : (devicePresets.find(item => item.slug === effectivePresetSlug) ?? defaultPreset ?? null)
  const selectedPresetHighlights = useMemo(
    () =>
      selectedPreset && selectedPackage
        ? summarizePresetHighlights(selectedPreset, selectedPackage.inputs, platform)
        : [],
    [platform, selectedPackage, selectedPreset],
  )
  const hasSelectedCatalogDetails =
    !needsMobileModelSelection &&
    Boolean(
      selectedCatalog &&
      (selectedCatalog.description || selectedCatalog.tags.length > 0 || selectedCatalog.links.length > 0),
    )
  const recognitionError =
    '识别失败，请按下遥控器任意按钮，然后再次尝试 一键识别。如果依然识别失败，请看遥控器背面或者说明书确认型号，并手动选择。'
  function proceedWithPackage(pkg: (typeof packages)[number]) {
    const changed = pkg.kind !== kind || !name.trim()
    setKind(pkg.kind)
    if (changed) setPresetChoice(null)
    if (changed || !nameCustomized) {
      setName(pkg.name)
      setNameCustomized(false)
    }
    setDetailsCatalogExpanded(false)
    setError('')
    setStep('details')
  }
  function handlePackageKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, index: number) {
    if (!filteredPackages.length) return
    let nextIndex = -1
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (index + 1) % filteredPackages.length
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (index - 1 + filteredPackages.length) % filteredPackages.length
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = filteredPackages.length - 1
    }
    if (nextIndex < 0) return
    event.preventDefault()
    setKind(filteredPackages[nextIndex].kind)
    packageGridRef.current?.querySelectorAll<HTMLButtonElement>('button.managed-package')[nextIndex]?.focus()
  }
  async function identifyMobileRemote() {
    if (!binding || !native) return
    identifyAbortRef.current?.abort()
    const abortController = typeof AbortController !== 'undefined' ? new AbortController() : null
    identifyAbortRef.current = abortController
    const signal = abortController?.signal
    const isCancelled = () => Boolean(signal?.aborted) || !mountedRef.current
    setRecognizing(true)
    setError('')
    try {
      await controller.refreshInformation(binding)
      if (isCancelled()) return
      const deadline = Date.now() + 12_000
      while (Date.now() < deadline) {
        if (isCancelled()) return
        const snapshot = await controller.refresh()
        if (isCancelled()) return
        const current = snapshot.discovered.find(item => item.id === binding)
        const information = current?.deviceInfo
        if (information?.status === 'ready') {
          const detectedKind = information.detectedKind ?? undefined
          const detected = isMobileRemoteKind(detectedKind)
            ? detectedKind
            : (mobileRemoteKindForSoftware(information.softwareRevision) ?? mobileRemoteFallbackKind)
          setKind(detected)
          return
        }
        if (information?.status === 'error') break
        await new Promise<void>(resolve => {
          if (isCancelled()) {
            resolve()
            return
          }
          const onAbort = () => {
            clearTimeout(timer)
            resolve()
          }
          const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
          }, 300)
          signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      if (!isCancelled()) setError(recognitionError)
    } catch {
      if (!isCancelled()) setError(recognitionError)
    } finally {
      if (identifyAbortRef.current === abortController) identifyAbortRef.current = null
      if (mountedRef.current) setRecognizing(false)
    }
  }
  async function runWindowsDriverInstall(instanceId: string) {
    if (!onInstallDriver) {
      onComplete(instanceId)
      return
    }
    setInstallingDriver(true)
    setDriverInstallNotice(null)
    setError('')
    try {
      const outcome = await onInstallDriver(instanceId)
      if (!outcome || outcome.ok) {
        onComplete(instanceId)
        return
      }
      setDriverInstallNotice({
        status: outcome.status === 'restartRequired' ? 'restartRequired' : 'error',
        text: outcome.message || outcome.error || '未完成管理员授权或驱动安装失败。',
      })
    } catch (e) {
      setDriverInstallNotice({
        status: 'error',
        text: String(e),
      })
    } finally {
      setInstallingDriver(false)
    }
  }
  async function integrate() {
    if (!kind) return
    if (
      pendingInstance &&
      pendingInstance.kind === kind &&
      pendingInstance.name === name.trim() &&
      pendingInstance.binding === (binding || null)
    ) {
      if (pendingInstance.binding && needsWindowsDriverInstall) {
        await runWindowsDriverInstall(pendingInstance.id)
      } else {
        onComplete(pendingInstance.id)
      }
      return
    }
    try {
      setError('')
      setDriverInstallNotice(null)
      const base =
        pendingInstance ??
        initial.instance ??
        (() => {
          const fresh = newInstance(kind, null)
          if (!selectedPreset) {
            return effectivePresetSlug === 'blank'
              ? { ...fresh, profiles: [{ id: 'default', name: '默认配置', behaviors: {} }] }
              : fresh
          }
          const initialProfile = materializePresetToProfile(selectedPreset)
          return { ...fresh, activeProfileId: initialProfile.id, profiles: [initialProfile] }
        })()
      const instance = { ...base, kind, name: name.trim(), binding: binding || null }
      const result = await controller.put(instance)
      const saved = instance.id
        ? result.store.instances.find(i => i.id === instance.id)
        : result.store.instances[result.store.instances.length - 1]
      if (!saved) return
      setPendingInstance(saved)
      const driverAlreadyInstalled = result.runtime[saved.id]?.driverInstalled === true
      if (
        native &&
        platform === 'windows' &&
        supportsWindowsDriver(kind) &&
        saved.binding &&
        onInstallDriver &&
        !driverAlreadyInstalled
      ) {
        await runWindowsDriverInstall(saved.id)
        return
      }
      onComplete(saved.id)
    } catch (e) {
      setError(String(e))
    }
  }
  async function handleConfirmDeleteLocalModel() {
    if (!confirmDeleteModel) return
    const target = confirmDeleteModel
    setDeletingLocalKind(target.kind)
    setDeleteLocalError('')
    try {
      if (onDeleteLocalModel) {
        await onDeleteLocalModel(target.kind)
      } else {
        await captureDeleteLocalDevice(target.kind, native)
        removeLocalCustomDevice(target.kind, previewLocalStorage(native))
        await refreshCatalog().catch(() => {})
        await controller.refresh()
        onToast?.(`已删除本机自定义型号「${target.name}」`)
      }
      setConfirmDeleteModel(null)
      if (kind === target.kind) {
        const remaining = getSupportPackages().filter(pkg => pkg.kind !== target.kind)
        setKind(remaining[0]?.kind)
      }
    } catch (e) {
      setDeleteLocalError(e instanceof Error ? e.message : String(e))
    } finally {
      setDeletingLocalKind(null)
    }
  }
  return (
    <dialog
      ref={dialog}
      className="managed-integration-modal"
      aria-labelledby="managed-integration-title"
      onCancel={event => {
        if (installingDriver || deletingLocalKind) {
          event.preventDefault()
          return
        }
        if (confirmDeleteModel) {
          event.preventDefault()
          setConfirmDeleteModel(null)
          setDeleteLocalError('')
          return
        }
        onClose()
      }}
    >
      <section className="behavior-dialog managed-integration-dialog">
        <header className="behavior-dialog-head">
          <h2 id="managed-integration-title">
            {initial.instance ? '绑定物理设备' : manualAdd ? '添加设备' : '集成设备'}
          </h2>
          <button aria-label="关闭集成" className="dialog-close" disabled={installingDriver} onClick={onClose}>
            <X size={17} aria-hidden="true" />
          </button>
        </header>
        <div className={`behavior-dialog-body managed-integration-body${step === 'kind' ? ' is-catalog-picker' : ''}`}>
          {step === 'kind' ? (
            <>
              <div className="managed-catalog-toolbar">
                {availableBrands.length > 0 && (
                  <div className="managed-brand-pills" role="group" aria-label="按品牌筛选">
                    <button
                      type="button"
                      className="managed-brand-pill"
                      aria-pressed={effectiveBrand === 'all'}
                      onClick={() => setSelectedBrand('all')}
                    >
                      全部
                    </button>
                    {availableBrands.map(brand => (
                      <button
                        key={brand}
                        type="button"
                        className="managed-brand-pill"
                        aria-pressed={effectiveBrand === brand}
                        onClick={() => setSelectedBrand(brand)}
                      >
                        {brand}
                      </button>
                    ))}
                  </div>
                )}
                <div className="managed-catalog-search-group">
                  <div className="managed-catalog-search">
                    <Search size={14} aria-hidden="true" />
                    <input
                      type="search"
                      aria-label="搜索设备型号"
                      placeholder="搜索名称或型号…"
                      value={searchQuery}
                      onChange={event => setSearchQuery(event.target.value)}
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        className="managed-catalog-search-clear"
                        aria-label="清空搜索"
                        onClick={() => setSearchQuery('')}
                      >
                        <X size={13} />
                      </button>
                    )}
                  </div>
                  {(native || Boolean(libraryContext?.client)) && (
                    <button
                      type="button"
                      className={`managed-icon managed-catalog-refresh${catalogLoading ? ' is-spinning' : ''}`}
                      aria-label="刷新型号列表"
                      title="刷新型号列表"
                      disabled={catalogLoading}
                      onClick={() => {
                        void (async () => {
                          await refreshCatalog().catch(() => {})
                          if (native) await controller.refresh()
                        })()
                      }}
                    >
                      <RefreshCw size={14} />
                    </button>
                  )}
                </div>
              </div>
              <div className="managed-catalog-picker">
                <div className="managed-catalog-list-pane">
                  {filteredPackages.length > 0 ? (
                    <div ref={packageGridRef} className="managed-package-grid">
                      {filteredPackages.map((pkg, index) => {
                        const selected = effectivePackage?.kind === pkg.kind
                        const subtitle = catalogCardSubtitle(pkg, modelsByCode.get(pkg.kind), platform)
                        return (
                          <button
                            type="button"
                            className="managed-package"
                            data-kind={pkg.kind}
                            data-selected={selected || undefined}
                            aria-pressed={selected}
                            key={pkg.kind}
                            onClick={() => setKind(pkg.kind)}
                            onDoubleClick={() => proceedWithPackage(pkg)}
                            onKeyDown={event => handlePackageKeyDown(event, index)}
                          >
                            <span className="managed-package-artwork">
                              <img src={pkg.artwork} alt="" />
                            </span>
                            <span className="managed-package-meta">
                              <strong>{pkg.name}</strong>
                              {subtitle && <small>{subtitle}</small>}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  ) : (
                    <p className="managed-catalog-no-match">没有匹配的设备型号</p>
                  )}
                </div>
                <aside className="managed-catalog-detail" aria-label="型号详情" aria-live="polite">
                  {effectivePackage ? (
                    <>
                      <div className="managed-catalog-detail-head">
                        <span className="managed-catalog-detail-artwork">
                          <img src={effectivePackage.artwork} alt="" />
                        </span>
                        <div className="managed-catalog-detail-title">
                          <h3>{effectivePackage.name}</h3>
                          <p>
                            {[
                              activeCatalogModel?.brand_name,
                              effectivePackage.model.split(' · ')[0],
                              usesHidVoice(effectivePackage.kind) && platform !== 'windows' && platform !== 'macos'
                                ? '仅配置'
                                : '',
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </p>
                          {activeCatalogModel && <ModelTagPills tags={activeCatalogModel.tags} />}
                        </div>
                      </div>
                      {isEffectiveLocalModel && (
                        <div className="managed-local-model-actions" role="group" aria-label="本机自定义型号操作">
                          {onEditLocalModel && (
                            <button
                              type="button"
                              className="managed-local-model-btn"
                              disabled={Boolean(deletingLocalKind)}
                              onClick={() => onEditLocalModel(effectivePackage.kind)}
                            >
                              <Pencil size={13} aria-hidden="true" />
                              重新适配
                            </button>
                          )}
                          <button
                            type="button"
                            className="managed-local-model-btn danger"
                            disabled={Boolean(deletingLocalKind)}
                            onClick={() => {
                              setDeleteLocalError('')
                              setConfirmDeleteModel({ kind: effectivePackage.kind, name: effectivePackage.name })
                            }}
                          >
                            <Trash2 size={13} aria-hidden="true" />
                            删除型号
                          </button>
                        </div>
                      )}
                      {renderLocalCloudOverrideWarning(effectiveOverrides, native)}
                      {effectivePackage.kind === 'axonkeyMobile' && <MobileAppDownloadCard native={native} />}
                      <ModelCatalogBody model={activeCatalogModel} loading={catalogLoading} native={native} />
                    </>
                  ) : (
                    <p className="managed-model-empty">请调整品牌筛选或搜索关键词</p>
                  )}
                </aside>
              </div>
            </>
          ) : step === 'mobile-model' ? (
            <>
              <div className="managed-integration-product">
                <img src={packageFor(mobileRemoteFallbackKind).artwork} alt="" />
                <div>
                  <h3>选择遥控器型号</h3>
                  <p>移动系列遥控器</p>
                </div>
              </div>
              <div className="managed-mobile-models" role="radiogroup" aria-label="移动系列遥控器型号">
                {mobileRemoteKinds.map(modelKind => {
                  const pkg = packageFor(modelKind)
                  const subtitle = packageSubtitle(pkg)
                  return (
                    <button
                      key={modelKind}
                      type="button"
                      className="managed-package"
                      data-kind={pkg.kind}
                      data-selected={kind === modelKind || undefined}
                      role="radio"
                      aria-checked={kind === modelKind}
                      disabled={recognizing}
                      onClick={() => setKind(modelKind)}
                    >
                      <span className="managed-package-artwork">
                        <img src={pkg.artwork} alt="" />
                      </span>
                      <span className="managed-package-meta">
                        <strong>{pkg.name}</strong>
                        {subtitle && <small>{subtitle}</small>}
                      </span>
                      {kind === modelKind && <Check size={18} aria-hidden="true" />}
                    </button>
                  )
                })}
              </div>
              <div className="managed-mobile-identify">
                <button
                  type="button"
                  className="managed-primary"
                  disabled={!native || !binding || !device?.connected || recognizing}
                  onClick={() => void identifyMobileRemote()}
                >
                  {recognizing ? '正在识别…' : '一键识别'}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="managed-integration-product">
                <img src={selectedPackage!.artwork} alt="" />
                <div className="managed-integration-product-meta">
                  <h3>{needsMobileModelSelection ? '移动系列遥控器' : selectedPackage!.name}</h3>
                  {!needsMobileModelSelection && catalogCardSubtitle(selectedPackage!, selectedCatalog, platform) && (
                    <p>{catalogCardSubtitle(selectedPackage!, selectedCatalog, platform)}</p>
                  )}
                </div>
                {hasSelectedCatalogDetails && (
                  <button
                    type="button"
                    className="managed-model-info-toggle"
                    aria-expanded={detailsCatalogExpanded}
                    onClick={() => setDetailsCatalogExpanded(open => !open)}
                  >
                    <span>型号说明</span>
                    <ChevronDown size={14} aria-hidden="true" />
                  </button>
                )}
              </div>
              {hasSelectedCatalogDetails && detailsCatalogExpanded && (
                <div className="managed-details-catalog-panel">
                  <ModelTagPills tags={selectedCatalog!.tags} />
                  <ModelCatalogBody model={selectedCatalog} native={native} showEmptyNote={false} />
                </div>
              )}
              <div className="settings-form-fields">
                <label className="settings-form-row">
                  <span className="settings-form-label">设备名称</span>
                  <input
                    value={name}
                    maxLength={60}
                    onChange={e => {
                      setName(e.target.value)
                      setNameCustomized(true)
                    }}
                  />
                </label>
                {!isNetworkManagedKind(kind) && (
                  <div className="settings-form-row">
                    <span className="settings-form-label" id="integration-binding-label">
                      绑定设备
                    </span>
                    <DeviceBindingPicker
                      labelledBy="integration-binding-label"
                      value={binding}
                      devices={candidates}
                      onChange={setBindingChoice}
                    />
                  </div>
                )}
                {!initial.instance && !needsMobileModelSelection && devicePresets.length > 0 && (
                  <label className="settings-form-row" htmlFor="integration-preset-select">
                    <span className="settings-form-label">初始配置</span>
                    <select
                      id="integration-preset-select"
                      value={effectivePresetSlug}
                      onChange={e => setPresetChoice(e.target.value)}
                    >
                      {devicePresets.map(preset => (
                        <option key={preset.slug} value={preset.slug}>
                          {preset.name}
                          {preset.isDefault ? '（推荐默认）' : ''}
                        </option>
                      ))}
                      <option value="blank">空白配置（自行录制）</option>
                    </select>
                  </label>
                )}
              </div>
              {!initial.instance && !needsMobileModelSelection && selectedPreset && (
                <div className="managed-preset-preview">
                  <div className="managed-preset-preview-head">
                    <strong>{selectedPreset.name}</strong>
                    <span>{selectedPreset.source === 'cloud' ? '云端下发' : '内置开箱方案'}</span>
                  </div>
                  {selectedPreset.description && <p>{selectedPreset.description}</p>}
                  {selectedPresetHighlights.length > 0 && (
                    <ul className="managed-preset-highlights" aria-label="预制按键说明">
                      {selectedPresetHighlights.map(item => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
              {kind === 'axonkeyMobile' && <MobileAppDownloadCard native={native} variant="compact" />}
              {device?.identityQuality === 'session' && (
                <p className="integration-attention">此设备重新连接后需再次绑定。</p>
              )}
              {device?.identityQuality === 'ambiguous' && (
                <p className="managed-error">设备标识冲突，请断开其余同型号设备后重试。</p>
              )}
              {native && platform === 'macos' && (!permissions.inputMonitoring || !permissions.accessibility) && (
                <div className="integration-attention">
                  <span>
                    需要
                    {[!permissions.inputMonitoring && '输入监控', !permissions.accessibility && '辅助功能']
                      .filter(Boolean)
                      .join('、')}
                    权限
                  </span>
                  <button
                    onClick={() => {
                      onClose()
                      onPermissions()
                    }}
                  >
                    去授权
                  </button>
                </div>
              )}
              {usesHidVoice(kind) && platform !== 'windows' && platform !== 'macos' && (
                <p className="integration-attention">此设备暂不支持输入监听。</p>
              )}
              {platform === 'windows' && supportsWindowsDriver(kind) && (
                <p className="integration-attention">
                  {needsWindowsDriverInstall
                    ? '点击下方按钮将立即唤起 Windows 管理员权限弹窗（UAC）为这台设备安装 Quarbor Universal 按键驱动。'
                    : '添加完成后，这台设备会单独连接 Quarbor Universal 驱动。'}
                </p>
              )}
              {!native && <p className="integration-preview">预览模式，不会连接真实设备。</p>}
              {renderLocalCloudOverrideWarning(selectedOverrides, native)}
            </>
          )}
          {installingDriver && (
            <p className="integration-uac-status" role="status" aria-live="polite">
              正在唤起 Windows UAC 管理员授权并安装设备按键驱动，请在系统弹窗中确认…
            </p>
          )}
          {driverInstallNotice && (
            <p className="managed-error integration-uac-error" role="alert">
              <strong>
                {driverInstallNotice.status === 'restartRequired'
                  ? '需先重启电脑以完成驱动环境初始化'
                  : '未完成驱动安装'}
              </strong>
              <span>{driverInstallNotice.text}</span>
            </p>
          )}
          {localError && (
            <p className="managed-error" role="alert">
              {localError}
            </p>
          )}
        </div>
        <footer className="managed-dialog-footer">
          {pendingInstance && driverInstallNotice ? (
            <>
              <button type="button" disabled={installingDriver} onClick={() => onComplete(pendingInstance.id)}>
                先进入配键位（稍后安装）
              </button>
              {driverInstallNotice.status !== 'restartRequired' && (
                <button
                  type="button"
                  className="managed-primary"
                  disabled={installingDriver || Boolean(binding && !device) || device?.identityQuality === 'ambiguous'}
                  onClick={() => void integrate()}
                >
                  重新授权安装
                </button>
              )}
            </>
          ) : (
            <>
              {step === 'kind' && onOpenCapture && (
                <button type="button" className="managed-integration-adapt-link" onClick={onOpenCapture}>
                  没有找到型号？适配新设备
                </button>
              )}
              <button type="button" disabled={installingDriver} onClick={onClose}>
                取消
              </button>
              {step === 'details' && manualAdd && (
                <button
                  type="button"
                  disabled={installingDriver}
                  onClick={() => {
                    setError('')
                    setDriverInstallNotice(null)
                    setStep('kind')
                  }}
                >
                  更换型号
                </button>
              )}
              {step === 'mobile-model' && (
                <button
                  type="button"
                  disabled={recognizing || installingDriver}
                  onClick={() => {
                    setError('')
                    setDriverInstallNotice(null)
                    setStep('details')
                  }}
                >
                  上一步
                </button>
              )}
              {step === 'kind' ? (
                <button
                  type="button"
                  className="managed-primary"
                  disabled={!effectivePackage}
                  onClick={() => {
                    if (effectivePackage) proceedWithPackage(effectivePackage)
                  }}
                >
                  下一步
                </button>
              ) : (
                kind && (
                  <button
                    type="button"
                    className="managed-primary"
                    disabled={
                      !name.trim() ||
                      controller.busy ||
                      recognizing ||
                      installingDriver ||
                      device?.identityQuality === 'ambiguous' ||
                      Boolean(binding && !device)
                    }
                    onClick={() => {
                      if (step === 'details' && needsMobileModelSelection) {
                        setError('')
                        setStep('mobile-model')
                      } else {
                        void integrate()
                      }
                    }}
                  >
                    {step === 'details' && needsMobileModelSelection
                      ? '下一步'
                      : !native
                        ? '保存预览'
                        : installingDriver
                          ? '正在安装驱动…'
                          : needsWindowsDriverInstall
                            ? initial.instance
                              ? '保存并配置驱动'
                              : '集成并配置驱动'
                            : initial.instance
                              ? '保存'
                              : binding
                                ? '集成设备'
                                : '添加设备'}
                  </button>
                )
              )}
            </>
          )}
        </footer>
      </section>
      {confirmDeleteModel && (
        <div
          className="managed-confirm-backdrop"
          onClick={event => {
            if (event.target === event.currentTarget && !deletingLocalKind) {
              setConfirmDeleteModel(null)
              setDeleteLocalError('')
            }
          }}
        >
          <section
            ref={confirmDeleteDialogRef}
            className="behavior-dialog managed-confirm-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="managed-delete-local-model-title"
            aria-describedby="managed-delete-local-model-desc"
            onKeyDown={event => {
              if (event.key !== 'Tab') return
              const controls =
                confirmDeleteDialogRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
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
            }}
          >
            <header className="behavior-dialog-head">
              <h2 id="managed-delete-local-model-title">确认删除自定义型号？</h2>
            </header>
            <div className="behavior-dialog-body" id="managed-delete-local-model-desc">
              <p>
                将从本机目录删除「{confirmDeleteModel.name}」（{confirmDeleteModel.kind}
                ）的自定义设备描述文件，此操作无法撤销。
              </p>
              {affectedDeleteInstanceCount > 0 && (
                <p className="managed-confirm-warning">
                  当前有 {affectedDeleteInstanceCount} 台已接入设备正在使用此型号，删除后需重新适配才可恢复自定义定义。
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
                  setConfirmDeleteModel(null)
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
        </div>
      )}
    </dialog>
  )
}
