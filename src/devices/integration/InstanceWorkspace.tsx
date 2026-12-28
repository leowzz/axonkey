import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type CSSProperties,
} from 'react'
import { createPortal } from 'react-dom'
import { invoke } from '@tauri-apps/api/core'
import { ChevronDown, Info, RefreshCw, Settings2, TriangleAlert } from 'lucide-react'
import type { MacPermissions, ManagedDriverAction, MappingEditorStyle, MappingInput, Platform } from '../../appTypes'
import type { CatalogDeviceModel } from '../../cloud/deviceModelCatalog'
import { collectHighRiskBehaviorsFromMap, formatHighRiskBehaviorWarning } from '../../cloud/cloudData'
import { AppErrorBoundary } from '../../components/AppErrorBoundary'
import { ApplicationProfileToolbar } from '../../components/ApplicationProfileToolbar'
import { BatteryIndicator } from '../../components/BatteryIndicator'
import { BehaviorHistoryActions } from '../../components/BehaviorHistoryActions'
import { BehaviorSummaryPopover } from '../../components/BehaviorSummaryPopover'
import { DeviceRecordingStatus } from '../../components/DeviceRail'
import { iconFor } from '../../components/InputIcon'
import { LegacyMappingEditor } from '../../components/LegacyMappingEditor'
import { MappingColumnSplitter } from '../../components/MappingColumnSplitter'
import { useMappingPanelWidths } from '../../components/mappingPanelLayout'
import { PresetProfileDialog } from '../../components/PresetProfileDialog'
import { ProfileImportDialog } from '../../components/ProfileImportDialog'
import { ProfileSwitchConfirmDialog } from '../../components/ProfileSwitchConfirmDialog'
import { ProfileSwitchDeleteDialog } from '../../components/ProfileSwitchDeleteDialog'
import { QuickOverlayConfigurator } from '../../components/QuickOverlayConfigurator'
import { SettingsHelp } from '../../components/SettingsHelp'
import { defaultWorkflowSplitRatio } from '../../components/workflowSplitLayout'
import { getStoredDeviceInput, storeDeviceInput } from '../../deviceInputSelection'
import { reportTencentEvent } from '../../telemetry'
import { useForegroundApplications } from '../../useForegroundApplications'
import { getPresetsForDevice, pickDefaultPreset } from '../bundledPresets.ts'
import { KivoScreenEditor } from '../kivo-k18-lite/KivoScreenEditor'
import { MobileAppDownloadCard } from '../axonkey-mobile/MobileAppDownloadCard'
import { DeviceSettingsDrawer } from '../shared/DeviceSettingsDrawer'
import { DeviceWorkspaceHeader } from '../shared/DeviceWorkspaceHeader'
import { RemoteControl } from '../shared/RemoteControl'
import { setApplicationProfile } from './applicationProfiles'
import { BoundDeviceInfo, DeviceInformationPanel } from './DeviceInfoPanel'
import {
  addInstanceProfile,
  bindQuickOverlayTrigger,
  findQuickOverlayTriggerBinding,
  hasExistingNonQuickBehavior,
} from './instanceProfiles'
import {
  applyImportedInstanceProfile,
  createInstanceProfileExport,
  instanceProfileExportFilename,
  parseInstanceProfileImport,
  resolveCachedMobileDeckLayout,
  resolveImportPreviewInputs,
  type ImportedInstanceProfile,
} from './instanceProfileTransfer'
import { DeviceBindingPicker } from './IntegrationControls'
import {
  defaultRecordingMode,
  deviceMatchesKind,
  deviceScreenSelectionId,
  emptyTriggers,
  getLocalCloudDescriptorOverrides,
  getSupportPackages,
  instanceState,
  instanceStatusLabel,
  isNetworkManagedKind,
  localCloudOverrideWarningText,
  packageFor,
  subscribeSupportPackages,
  supportsDeviceInformation,
  supportsWindowsDriver,
  usesHidVoice,
  usesSingleLaneWorkspace,
  type DeviceInstance,
} from './model'
import { buildRailOverviewItems, railKeyGlyphText, shouldOpenRailSummaryPopover } from './railOverview'
import type { DeviceController } from './useDeviceInstances'
import { countConfiguredInputs, useInstanceMappingState } from './useInstanceMappingState'
import { useVoiceAmplitude } from './useVoiceAmplitude'

const MobileDeviceConnectionCard = lazy(() =>
  import('../axonkey-mobile/MobileDeviceConnectionCard').then(mod => ({ default: mod.MobileDeviceConnectionCard })),
)
const WorkflowAxonkey = lazy(() =>
  import('../../components/WorkflowAxonkey').then(mod => ({ default: mod.WorkflowAxonkey })),
) as typeof import('../../components/WorkflowAxonkey').WorkflowAxonkey

type InstanceVoiceStripProps = {
  native: boolean
  instanceId: string
  recording: boolean
  audioGainDb: number
  canToggleRecording: boolean
  onToggleRecording: () => void
  disabled: boolean
  idleLabel: string
  title: string
  showCalibrationButton: boolean
  onOpenAudioCalibration: (instanceId: string) => void
}

const InstanceVoiceStrip = memo(function InstanceVoiceStrip({
  native,
  instanceId,
  recording,
  audioGainDb,
  canToggleRecording,
  onToggleRecording,
  disabled,
  idleLabel,
  title,
  showCalibrationButton,
  onOpenAudioCalibration,
}: InstanceVoiceStripProps) {
  const { bars: voiceAmplitudes, tone: voiceTone } = useVoiceAmplitude(native, instanceId, recording, audioGainDb)
  return (
    <div className={`rail-voice-strip${recording ? ` is-recording tone-${voiceTone}` : ''}`}>
      <DeviceRecordingStatus
        recording={recording}
        onToggle={canToggleRecording ? onToggleRecording : undefined}
        disabled={disabled}
        idleLabel={idleLabel}
        title={title}
        amplitudes={voiceAmplitudes}
        levelTone={voiceTone}
      />
      {showCalibrationButton && (
        <button
          type="button"
          className="managed-audio-calibration"
          aria-label="校准音量"
          disabled={!native}
          title={!native ? '请在桌面应用中校准音量' : '校准音量'}
          onClick={native ? () => onOpenAudioCalibration(instanceId) : undefined}
        >
          校准
        </button>
      )}
    </div>
  )
})

type Props = {
  mappingStyle: MappingEditorStyle
  instance: DeviceInstance
  controller: DeviceController
  native: boolean
  platform: Platform
  permissions: MacPermissions
  onPermissions: () => void
  onBack: () => void
  onBind: () => void
  onUnbindDevice: (instanceId: string) => Promise<void>
  onRemoveDevice: (instanceId: string) => Promise<void>
  onOpenAudioCalibration: (instanceId: string) => void
  onOpenAudioDriver: () => void
  driverAction: ManagedDriverAction | null
  onInstallDriver: (instanceId: string) => void
  batteryLevel: number | null
  onToast?: (message: string) => void
  catalogModel?: CatalogDeviceModel | null
}

export function InstanceWorkspace({
  mappingStyle,
  instance,
  controller,
  native,
  platform,
  permissions,
  onPermissions,
  onBack,
  onBind,
  onUnbindDevice,
  onRemoveDevice,
  onOpenAudioCalibration,
  onOpenAudioDriver,
  onInstallDriver,
  driverAction,
  batteryLevel,
  onToast,
  catalogModel,
}: Props) {
  useSyncExternalStore(subscribeSupportPackages, getSupportPackages, getSupportPackages)
  const pkg = packageFor(instance.kind)
  const panelLayout = useMappingPanelWidths(instance.id)
  const localCloudOverride = getLocalCloudDescriptorOverrides().find(item => item.kind === instance.kind)
  const singleLaneWorkspace = usesSingleLaneWorkspace(instance.kind)
  const voice = pkg.remoteView?.voice
  const voiceModes = voice?.triggerModes ?? []
  const effectiveRecordingMode = instance.cmiotA15RecordingMode ?? defaultRecordingMode(instance.kind)
  const supportsVoiceDoubleHold =
    (platform === 'windows' || platform === 'macos') &&
    Boolean(voice) &&
    voice?.transport !== 'network' &&
    (!voiceModes.includes('click') || (voiceModes.includes('hold') && effectiveRecordingMode === 'hold'))
  const analogInputs = useMemo(
    () => pkg.remoteView?.buttons.filter(button => button.kind === 'trigger') ?? [],
    [pkg.remoteView?.buttons],
  )
  const [splitRatio, setSplitRatio] = useState(defaultWorkflowSplitRatio)
  const MappingEditor = mappingStyle === 'legacy' ? LegacyMappingEditor : WorkflowAxonkey
  const [railMode, setRailMode] = useState<'diagram' | 'list'>('diagram')
  const [selected, setSelected] = useState<string>(() =>
    getStoredDeviceInput(instance.id, [
      ...pkg.inputs.map(input => input.id),
      ...(pkg.screenRegion ? [deviceScreenSelectionId] : []),
    ]),
  )
  const isScreenSelected = Boolean(pkg.screenRegion && selected === deviceScreenSelectionId)
  useEffect(() => {
    if (isScreenSelected) return
    if (pkg.inputs.length > 0 && !pkg.inputs.some(input => input.id === selected)) {
      setSelected(
        getStoredDeviceInput(instance.id, [
          ...pkg.inputs.map(input => input.id),
          ...(pkg.screenRegion ? [deviceScreenSelectionId] : []),
        ]),
      )
    }
  }, [instance.id, isScreenSelected, pkg.inputs, pkg.screenRegion, selected])
  const selectInput = (inputId: string) => {
    setSelected(inputId)
    storeDeviceInput(instance.id, inputId)
  }
  const [settings, setSettings] = useState(false)
  const [editingApplicationId, setEditingApplicationId] = useState('')
  const applications = useForegroundApplications(native)
  const [recordingPending, setRecordingPending] = useState(false)
  const workspaceRef = useRef<HTMLDivElement>(null)
  const [settingsSection, setSettingsSection] = useState<'overview' | 'information'>('overview')
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [pendingPhysicalAction, setPendingPhysicalAction] = useState<'unbind' | 'remove' | null>(null)
  const [toolboxCategory, setToolboxCategory] = useState('all')
  const recordingRef = useRef({ instanceId: instance.id, recording: false })
  const [editingQuickProfileId, setEditingQuickProfileId] = useState<string | null>(null)
  const [presetDialogOpen, setPresetDialogOpen] = useState(false)
  const profileFileInputRef = useRef<HTMLInputElement>(null)
  const [pendingProfileImport, setPendingProfileImport] = useState<{
    fileName: string
    suggestedName: string
    data: ImportedInstanceProfile
  } | null>(null)
  useEffect(() => {
    setEditingQuickProfileId(null)
    setPresetDialogOpen(false)
    setPendingProfileImport(null)
  }, [instance.id])
  const devicePresets = useMemo(
    () => getPresetsForDevice(instance.kind, catalogModel, platform),
    [catalogModel, instance.kind, platform],
  )
  const defaultPreset = useMemo(() => pickDefaultPreset(devicePresets), [devicePresets])
  useEffect(() => {
    if (editingQuickProfileId && !instance.profiles.some(item => item.id === editingQuickProfileId)) {
      setEditingQuickProfileId(null)
    }
  }, [editingQuickProfileId, instance.profiles])
  const applicationProfile = instance.applicationProfiles?.find(
    binding => binding.application.id === editingApplicationId,
  )
  const permanentProfile =
    instance.profiles.find(p => !p.quick && p.id === (applicationProfile?.profileId ?? instance.activeProfileId)) ??
    instance.profiles.find(p => !p.quick) ??
    instance.profiles[0]
  const editingProfileOverride = editingQuickProfileId
    ? (instance.profiles.find(p => p.id === editingQuickProfileId) ?? null)
    : null
  const profile = editingProfileOverride ?? permanentProfile
  const selectedInput: MappingInput<string> = pkg.inputs.find(i => i.id === selected) ??
    pkg.inputs[0] ?? {
      id: selected || 'pending',
      label: pkg.name,
      short: '—',
      icon: 'center',
    }
  const sonyMicSelected = instance.kind === 'rmfTx800c' && selectedInput.id === 'rmf-tx800c.voice'
  const mobileFlipSelected = instance.kind === 'axonkeyMobile' && selectedInput.id === 'mobile.flip'
  const status = controller.snapshot.runtime[instance.id]
  const recording = native && !!status?.recording
  const boundDevice = instance.binding
    ? controller.snapshot.discovered.find(device => device.id === instance.binding)
    : undefined
  const [informationRefreshRemaining, setInformationRefreshRemaining] = useState(0)
  const informationRefreshLocked = informationRefreshRemaining > 0
  const informationAvailable = !!boundDevice?.connected && boundDevice.identityQuality !== 'ambiguous'
  const refreshInformation = controller.refreshInformation
  useEffect(() => {
    if (settings && settingsSection === 'information' && native && informationAvailable && instance.binding) {
      void refreshInformation(instance.binding).catch(() => {})
    }
  }, [settings, settingsSection, native, informationAvailable, instance.binding, refreshInformation])
  useEffect(() => {
    if (!informationRefreshLocked) return
    const timer = setInterval(() => setInformationRefreshRemaining(seconds => Math.max(0, seconds - 1)), 1000)
    return () => clearInterval(timer)
  }, [informationRefreshLocked])
  useEffect(() => {
    const recording = status?.recording === true
    const previous = recordingRef.current
    if (previous.instanceId === instance.id && recording && !previous.recording)
      reportTencentEvent('voice_recording_start')
    recordingRef.current = { instanceId: instance.id, recording }
  }, [instance.id, status?.recording])
  const availableDevices = useMemo(
    () =>
      controller.snapshot.discovered.filter(
        device =>
          deviceMatchesKind(device, instance.kind) &&
          !controller.snapshot.store.instances.some(item => item.id !== instance.id && item.binding === device.id),
      ),
    [controller.snapshot.discovered, controller.snapshot.store.instances, instance.id, instance.kind],
  )
  const update = useCallback(
    (change: (item: DeviceInstance) => DeviceInstance) =>
      controller.update(instance.id, change).catch(error => {
        onToast?.(`保存配置失败：${error instanceof Error ? error.message : String(error)}`)
      }),
    [controller, instance.id, onToast],
  )
  const toggleRecording = useCallback(async () => {
    setRecordingPending(true)
    try {
      await controller.toggleRecording(instance.id)
    } catch {
      // The controller exposes HID errors through the device hub banner.
    } finally {
      setRecordingPending(false)
    }
  }, [controller, instance.id])
  const unbindDevice = () => {
    setPendingPhysicalAction('unbind')
    void onUnbindDevice(instance.id)
      .catch(() => {})
      .finally(() => setPendingPhysicalAction(null))
  }
  const removeDevice = () => {
    setPendingPhysicalAction('remove')
    void onRemoveDevice(instance.id)
      .then(onBack)
      .catch(() => {})
      .finally(() => setPendingPhysicalAction(null))
  }

  const {
    input,
    activeBehaviors,
    inputWarnings,
    selectedHasDroppedItems,
    canUndo,
    canRedo,
    cleanInvalidInput,
    undoBehaviorChange,
    redoBehaviorChange,
    changeSequence,
    renameProfile,
    toggleQuickPromptMode,
    deleteProfile,
    createQuickProfile,
    quickOverlayContext,
    applyPresetAsNew,
    applyPresetToCurrent,
    pendingSwitch,
    setPendingSwitch,
    confirmPendingSwitch,
    pendingDeletion,
    setPendingDeletion,
    confirmPendingDeletion,
  } = useInstanceMappingState({
    instance,
    pkg,
    controller,
    native,
    platform,
    selected,
    isScreenSelected,
    settingsOpen: settings,
    status,
    applicationProfile,
    profile,
    editingQuickProfileId,
    setEditingQuickProfileId,
    setPresetDialogOpen,
    update,
    onToast,
  })

  const voiceMapping = activeBehaviors[selected]
  const voiceClicks = voiceMapping?.click.filter(step => step.enabled) ?? []
  const canHoldVoiceShortcut =
    voiceClicks.length === 1 &&
    (voiceClicks[0].type === 'key' || voiceClicks[0].type === 'shortcut') &&
    !voiceMapping.doubleClick.some(step => step.enabled) &&
    !voiceMapping.longPress.some(step => step.enabled)

  const mapped = useMemo(
    () =>
      Object.keys(activeBehaviors).filter(id =>
        Object.values(activeBehaviors[id]).some(sequence => sequence.some(b => b.enabled)),
      ),
    [activeBehaviors],
  )
  const overviewItems = useMemo(
    () => buildRailOverviewItems(pkg.inputs, activeBehaviors, platform, pkg.remoteView?.buttons, inputWarnings),
    [activeBehaviors, inputWarnings, pkg.inputs, pkg.remoteView?.buttons, platform],
  )
  const configuredInputCount = useMemo(() => countConfiguredInputs(activeBehaviors, false), [activeBehaviors])
  const quickProfiles = useMemo(() => instance.profiles.filter(item => item.quick), [instance.profiles])
  const importPreviewInputs = useMemo(
    () => resolveImportPreviewInputs(instance.kind, pkg.inputs, pendingProfileImport?.data.mobileDeck),
    [instance.kind, pendingProfileImport?.data.mobileDeck, pkg.inputs],
  )
  const handleExportProfile = async () => {
    try {
      const fallbackMobileDeck =
        instance.kind === 'axonkeyMobile' && !profile.mobileDeck ? resolveCachedMobileDeckLayout() : undefined
      const serialized = JSON.stringify(
        createInstanceProfileExport(
          instance,
          {
            ...profile,
            behaviors: activeBehaviors,
            ...(profile.mobileDeck || fallbackMobileDeck
              ? { mobileDeck: profile.mobileDeck ?? fallbackMobileDeck }
              : {}),
          },
          pkg,
        ),
        null,
        2,
      )
      const filename = instanceProfileExportFilename(instance.name, profile.name)
      if (native) {
        const path = await invoke<string | null>('save_mapping_file', {
          defaultFilename: filename,
          filterName: 'Axonkey 配置文件',
          content: serialized,
        })
        if (!path) return
        onToast?.(`配置已保存：${path.split(/[\\/]/).pop() ?? filename}`)
        return
      }
      const url = URL.createObjectURL(new Blob([serialized], { type: 'application/json' }))
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 0)
      onToast?.('配置已导出')
    } catch (error) {
      onToast?.(`导出配置失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const handleImportProfileFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    try {
      const imported = parseInstanceProfileImport(await file.text(), pkg)
      const fallbackName = file.name.replace(/\.[^.]+$/, '').trim() || '导入配置'
      setPendingProfileImport({
        fileName: file.name,
        suggestedName: imported.profileName || fallbackName,
        data: imported,
      })
    } catch (error) {
      onToast?.(`导入失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const commitProfileImport = (mode: 'new' | 'overwrite', name: string) => {
    const pending = pendingProfileImport
    if (!pending) return
    const highRiskFindings = collectHighRiskBehaviorsFromMap(pending.data.behaviors, pending.fileName)
    if (
      highRiskFindings.length > 0 &&
      typeof window !== 'undefined' &&
      typeof window.confirm === 'function' &&
      !window.confirm(formatHighRiskBehaviorWarning(highRiskFindings, '配置文件'))
    ) {
      return
    }
    let appliedName = name
    void controller
      .update(instance.id, item => {
        const result = applyImportedInstanceProfile(item, pending.data, {
          mode,
          name,
          targetProfileId: profile.id,
          appId: applicationProfile?.application.id,
        })
        appliedName = result.profileName
        return result.instance
      })
      .then(() => {
        setPendingProfileImport(null)
        onToast?.(mode === 'overwrite' ? `已覆盖「${appliedName}」` : `已导入并切换到「${appliedName}」`)
      })
      .catch(error => {
        onToast?.(`导入配置失败：${error instanceof Error ? error.message : String(error)}`)
      })
  }
  const diagramTabLabel = instance.kind === 'xboxBluetooth' ? '手柄' : singleLaneWorkspace ? '控制器' : '遥控器'
  const isNetworkDevice = isNetworkManagedKind(instance.kind)
  const showCalibrationButton =
    !!voice &&
    (voice.transport === 'gatt' ||
      ((usesHidVoice(instance.kind) || voice.transport === 'network') &&
        (platform === 'windows' || platform === 'macos')))
  const standbyVoiceLabel = '语音待机'
  const voiceDeviceTitle = platform === 'macos' ? '虚拟麦克风：MiRemoteV 2ch' : '虚拟麦克风：Quarbor Virtual Microphone'
  const supportsDriver = supportsWindowsDriver(instance.kind)
  const hasDriverTarget = Boolean(instance.binding || isNetworkDevice)
  const ready = status?.state === 'exclusive'
  const connectionState = native ? instanceState(instance, controller.snapshot) : undefined
  const connectionLabel = native ? instanceStatusLabel(instance, controller.snapshot) : '预览模式'
  const deviceOffline =
    native && platform === 'windows' && supportsDriver && !!instance.binding && status?.driverState === 'offline'
  const driverMissing =
    native && platform === 'windows' && supportsDriver && (!hasDriverTarget || status?.driverState === 'missing')
  const currentDriverAction = hasDriverTarget && driverAction?.instanceId === instance.id ? driverAction : null
  const driverRunning = currentDriverAction?.status === 'running'
  const driverRestartRequired = currentDriverAction?.status === 'restartRequired'
  const driverInstalled = status?.driverInstalled === true
  const driverCommunicationError =
    native && platform === 'windows' && supportsDriver && hasDriverTarget && driverInstalled && !deviceOffline
      ? status?.error
      : null
  const driverBusy = driverAction?.status === 'running'
  const driverErrorDetail = !deviceOffline
    ? currentDriverAction?.status === 'error'
      ? currentDriverAction.error
      : driverCommunicationError
    : null
  const showDriverBanner =
    deviceOffline || driverRestartRequired || !!driverErrorDetail || driverMissing || !!currentDriverAction
  const driverNoticeMessage = driverErrorDetail
    ? '驱动错误，请重新安装。'
    : driverRestartRequired
      ? (currentDriverAction?.message ?? '需要重启 Windows 后继续安装驱动。')
      : deviceOffline
        ? '设备不在线'
        : !hasDriverTarget
          ? '尚未绑定物理设备，请先绑定设备，再安装按键驱动。'
          : driverRunning
            ? '正在安装按键驱动，请完成 Windows 管理员授权…'
            : isNetworkDevice
              ? '当前未检测到 Quarbor 按键驱动（安装后可启用硬件级虚拟键盘输出，提升系统与应用全局热键的兼容性）。'
              : '按键驱动未安装，请先安装此设备的按键驱动。'

  if (profile.quick) {
    const quickTriggerBinding = findQuickOverlayTriggerBinding(instance, profile.id)
    return (
      <QuickOverlayConfigurator
        key={profile.id}
        deviceKind={instance.kind}
        deviceName={instance.name}
        profileId={profile.id}
        profileName={profile.name}
        promptMode={Boolean(profile.promptMode)}
        triggerInput={quickTriggerBinding?.inputId}
        triggerType={quickTriggerBinding?.trigger ?? 'click'}
        inputs={pkg.inputs}
        behaviors={activeBehaviors}
        platform={platform}
        onChange={changeSequence}
        onBindTrigger={(nextInputId, nextTrigger) => {
          const hadExisting =
            Boolean(nextInputId) && hasExistingNonQuickBehavior(permanentProfile, nextInputId, nextTrigger, profile.id)
          void controller
            .update(instance.id, item =>
              bindQuickOverlayTrigger(item, profile.id, permanentProfile.id, nextInputId || null, nextTrigger),
            )
            .then(() => {
              if (!nextInputId) {
                onToast?.('已解除快捷交互窗唤起按键')
                return
              }
              const keyLabel = pkg.inputs.find(item => item.id === nextInputId)?.label ?? nextInputId
              onToast?.(
                hadExisting ? `已将「${keyLabel}」切换为快捷交互窗唤起键` : `已绑定「${keyLabel}」唤起快捷交互窗`,
              )
            })
            .catch(error => {
              onToast?.(`绑定唤起按键失败：${error instanceof Error ? error.message : String(error)}`)
            })
        }}
        onTogglePromptMode={toggleQuickPromptMode}
        onRename={renameProfile}
        onDuplicate={() => {
          void createQuickProfile(undefined, profile.id)
            .then(id => {
              if (id) setEditingQuickProfileId(id)
            })
            .catch(error => {
              onToast?.(`复制快捷配置失败：${error instanceof Error ? error.message : String(error)}`)
            })
        }}
        onDelete={deleteProfile}
        onClose={() => setEditingQuickProfileId(null)}
        history={{ canUndo, canRedo, onUndo: undoBehaviorChange, onRedo: redoBehaviorChange }}
      />
    )
  }

  return (
    <div
      ref={workspaceRef}
      className="mapping-page mapping-flow-page managed-instance-workspace"
      style={
        {
          '--device-diagram-ratio': pkg.remoteView
            ? pkg.remoteView.viewBox.width / pkg.remoteView.viewBox.height
            : undefined,
          '--mapping-diagram-width':
            panelLayout.widths.diagram === undefined ? undefined : `${panelLayout.widths.diagram}px`,
        } as CSSProperties
      }
    >
      <div className="mapping-workbench">
        <DeviceWorkspaceHeader
          deviceName={instance.name}
          onOpenSettings={() => setSettings(v => !v)}
          profileControls={
            <ApplicationProfileToolbar
              instance={instance}
              applications={applications}
              native={native}
              platform={platform}
              editingApplicationId={applicationProfile?.application.id ?? ''}
              profileId={profile.id}
              onSelectApplication={id => {
                setEditingQuickProfileId(null)
                setEditingApplicationId(id)
              }}
              onUpdate={change => controller.update(instance.id, change)}
              onSwitchProfile={nextId => {
                const target = instance.profiles.find(item => item.id === nextId)
                if (target?.quick) {
                  setEditingQuickProfileId(target.id)
                  return
                }
                setEditingQuickProfileId(null)
                update(item =>
                  applicationProfile
                    ? setApplicationProfile(item, applicationProfile.application, nextId)
                    : { ...item, activeProfileId: nextId },
                )
              }}
              onCreateProfile={() => {
                setEditingQuickProfileId(null)
                update(item => addInstanceProfile(item, false, applicationProfile?.application.id))
              }}
              onCreateQuickProfile={() => {
                void createQuickProfile()
                  .then(id => {
                    if (id) setEditingQuickProfileId(id)
                  })
                  .catch(error => {
                    onToast?.(`创建快捷配置失败：${error instanceof Error ? error.message : String(error)}`)
                  })
              }}
              quickProfileCount={quickProfiles.length}
              onOpenQuickOverlay={() => {
                const existing = quickProfiles[0]
                if (existing) {
                  setEditingQuickProfileId(existing.id)
                  return
                }
                void createQuickProfile()
                  .then(id => {
                    if (id) setEditingQuickProfileId(id)
                  })
                  .catch(error => {
                    onToast?.(`创建快捷配置失败：${error instanceof Error ? error.message : String(error)}`)
                  })
              }}
              onOpenPresets={devicePresets.length > 0 ? () => setPresetDialogOpen(true) : undefined}
              onImportProfile={() => profileFileInputRef.current?.click()}
              onExportProfile={() => void handleExportProfile()}
              onDuplicateProfile={() =>
                update(item => addInstanceProfile(item, true, applicationProfile?.application.id))
              }
              onRenameProfile={renameProfile}
              onDeleteProfile={deleteProfile}
            />
          }
        />
        {showDriverBanner && (
          <div className="managed-driver-notice" role="status" aria-live="polite">
            <div className="managed-driver-notice-copy">
              <span>{driverNoticeMessage}</span>
              {driverErrorDetail && (
                <details className="managed-driver-notice-details">
                  <summary>查看错误详情</summary>
                  <code>{driverErrorDetail}</code>
                </details>
              )}
            </div>
            {!deviceOffline && !driverRestartRequired && (
              <button
                type="button"
                className="managed-driver-notice-install"
                disabled={driverBusy}
                onClick={hasDriverTarget ? () => onInstallDriver(instance.id) : onBind}
              >
                {!hasDriverTarget
                  ? '绑定设备'
                  : driverRunning
                    ? '正在安装…'
                    : driverInstalled
                      ? '重新安装驱动'
                      : currentDriverAction?.error
                        ? '重试安装'
                        : '安装驱动'}
              </button>
            )}
          </div>
        )}
        <aside className="mapping-device-rail panel-surface">
          <section className="managed-instance-status" aria-label="设备状态">
            {instance.binding || isNetworkDevice ? (
              <span
                className={`managed-instance-connection${connectionState === 'exclusive' ? ' ready' : status?.error ? ' warning' : ''}`}
                title={connectionState === 'standby' ? '驱动已就绪，蓝牙未连接（按遥控器按键唤醒）' : connectionLabel}
              >
                {connectionState === 'needsRebind' ? '需重新绑定' : connectionLabel}
              </span>
            ) : (
              <button type="button" className="managed-instance-bind" onClick={onBind}>
                绑定设备
              </button>
            )}
            {supportsDeviceInformation(instance.kind) && (
              <span className="managed-instance-power">
                <BatteryIndicator level={batteryLevel} compact />
              </span>
            )}
            <button
              type="button"
              role="switch"
              className={`switch ${instance.enabled ? 'on' : ''}`}
              aria-label="启用此设备"
              aria-checked={instance.enabled}
              onClick={() => update(item => ({ ...item, enabled: !item.enabled }))}
            >
              <span />
            </button>
          </section>
          <div className="rail-mode-tabs" role="tablist" aria-label="按键视图">
            <button
              type="button"
              role="tab"
              className={`rail-tab${railMode === 'diagram' ? ' active' : ''}`}
              aria-selected={railMode === 'diagram'}
              onClick={() => setRailMode('diagram')}
            >
              {diagramTabLabel}
            </button>
            <button
              type="button"
              role="tab"
              className={`rail-tab${railMode === 'list' ? ' active' : ''}`}
              aria-selected={railMode === 'list'}
              onClick={() => setRailMode('list')}
            >
              已配速览{overviewItems.length > 0 ? ` (${overviewItems.length})` : ''}
            </button>
          </div>
          {railMode === 'diagram' ? (
            <>
              <div className="remote-stage">
                <div className="remote-art">
                  <RemoteControl
                    activeId={selected}
                    pressedIds={input.pressed}
                    mappedIds={mapped}
                    warnings={inputWarnings}
                    onSelect={selectInput}
                    remoteView={pkg.remoteView}
                    screenRegion={pkg.screenRegion}
                  />
                </div>
              </div>
              {analogInputs.length > 0 && (
                <div className="managed-analog">
                  {analogInputs.map(button => (
                    <label key={button.id}>
                      {button.short} <meter min={0} max={1} value={input.values[button.id] ?? 0} />
                    </label>
                  ))}
                  <SettingsHelp id="managed-analog-help" label="摇杆与扳机映射">
                    {analogInputs.map(button => (
                      <p key={button.id}>
                        {button.short} 超过 {Math.round(button.threshold * 100)}% 时触发，低于{' '}
                        {Math.round(button.releaseThreshold * 100)}% 时释放。
                      </p>
                    ))}
                  </SettingsHelp>
                </div>
              )}
            </>
          ) : (
            <div className="rail-keymap-list" role="listbox" aria-label="已配按键速览">
              {overviewItems.length === 0 ? (
                <div className="rail-keymap-empty">
                  <p>当前配置暂无已配按键</p>
                  <button type="button" onClick={() => setRailMode('diagram')}>
                    前往选键配置
                  </button>
                </div>
              ) : (
                overviewItems.map(item => {
                  const isSelected = item.input.id === selected
                  const isPressed = input.pressed.includes(item.input.id)
                  const glyphText = railKeyGlyphText(item.input, item.short)
                  return (
                    <BehaviorSummaryPopover
                      key={item.input.id}
                      openDelay={250}
                      placement="right"
                      label={item.input.label}
                      platform={platform}
                      groups={item.groups}
                      shouldOpen={anchor => shouldOpenRailSummaryPopover(anchor, item.hasAbbreviatedDetails)}
                    >
                      <button
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        className={`rail-keymap-row${isSelected ? ' selected' : ''}${isPressed ? ' pressed' : ''}${item.warning ? ' has-warning' : ''}`}
                        onClick={() => selectInput(item.input.id)}
                      >
                        <span className="rail-keymap-head">
                          <strong>{item.input.label}</strong>
                          <span className="rail-keymap-glyph" aria-hidden="true">
                            {item.warning && <TriangleAlert size={13} className="rail-keymap-warning-icon" />}
                            {glyphText ?? iconFor(item.input.icon, 14)}
                          </span>
                        </span>
                        <span className="rail-keymap-summary">{item.summary}</span>
                      </button>
                    </BehaviorSummaryPopover>
                  )
                })
              )}
            </div>
          )}
          {voice && (
            <InstanceVoiceStrip
              native={native}
              instanceId={instance.id}
              recording={recording}
              audioGainDb={instance.audioGainDb ?? 0}
              canToggleRecording={voice.engine === 'cmiot-a15.g7221'}
              onToggleRecording={() => void toggleRecording()}
              disabled={
                !native ||
                !instance.enabled ||
                (!informationAvailable && !isNetworkDevice) ||
                !ready ||
                recordingPending
              }
              idleLabel={standbyVoiceLabel}
              title={voiceDeviceTitle}
              showCalibrationButton={showCalibrationButton}
              onOpenAudioCalibration={onOpenAudioCalibration}
            />
          )}
          {instance.kind === 'axonkeyMobile' && (
            <AppErrorBoundary>
              <Suspense fallback={null}>
                <MobileDeviceConnectionCard
                  native={native}
                  instanceId={instance.id}
                  controller={controller}
                  editingProfile={profile}
                  editingBehaviors={activeBehaviors}
                  isEditingEffectiveProfile={
                    !profile.quick && profile.id === (status?.effectiveProfileId ?? instance.activeProfileId)
                  }
                  onToast={onToast}
                />
              </Suspense>
            </AppErrorBoundary>
          )}
        </aside>
        <MappingColumnSplitter panel="diagram" onResize={width => panelLayout.resize('diagram', width)} />
        <section className="mapping-main" aria-label="设备映射工作区">
          {status?.error && !driverCommunicationError && (
            <p role="alert" className="managed-error">
              {status.error}
            </p>
          )}
          {native && platform === 'macos' && (!permissions.accessibility || !permissions.inputMonitoring) && (
            <p className="managed-notice">
              需要
              {[!permissions.inputMonitoring && '输入监控', !permissions.accessibility && '辅助功能']
                .filter(Boolean)
                .join('、')}
              权限。<button onClick={onPermissions}>前往授权</button>
            </p>
          )}
          {localCloudOverride && (
            <div className="managed-warning" role="status">
              <TriangleAlert size={15} aria-hidden="true" />
              <span>{localCloudOverrideWarningText([localCloudOverride])}</span>
              {native && (
                <button
                  type="button"
                  onClick={() => void invoke('open_local_custom_devices_dir', { highlightFile: null }).catch(() => {})}
                >
                  打开本机目录
                </button>
              )}
            </div>
          )}
          {!isScreenSelected && !profile.quick && configuredInputCount === 0 && defaultPreset && (
            <div className="preset-blank-banner" role="region" aria-label="预制配置建议">
              <span>当前配置为空，可直接套用开箱方案快速上手。</span>
              <div className="preset-blank-banner-actions">
                <button
                  type="button"
                  className="preset-blank-apply"
                  onClick={() => applyPresetToCurrent(defaultPreset)}
                >
                  一键套用「{defaultPreset.name}」
                </button>
                <button type="button" className="preset-blank-browse" onClick={() => setPresetDialogOpen(true)}>
                  查看全部预制
                </button>
              </div>
            </div>
          )}
          {isScreenSelected ? (
            <KivoScreenEditor
              instance={instance}
              profile={profile}
              applicationName={applicationProfile?.application.name}
              native={native}
              onUpdate={update}
            />
          ) : (
            <AppErrorBoundary>
              <Suspense fallback={null}>
                <MappingEditor
                  header={
                    <section className="key-picker">
                      <div className="key-picker-head">
                        <div className="key-picker-heading">
                          <h2>{selectedInput.label}</h2>
                          {sonyMicSelected ? (
                            <span className="key-picker-voice-guidance">此键只报告点按，语音快捷键请配在「单击」</span>
                          ) : mobileFlipSelected ? (
                            <span className="key-picker-voice-guidance">手机倒扣切背屏时自动触发「单击」动作</span>
                          ) : supportsVoiceDoubleHold && instance.voiceDoubleHold && selectedInput.icon === 'mic' ? (
                            <span className="key-picker-voice-guidance">
                              {canHoldVoiceShortcut
                                ? '短按一次，再按住触发「单击」快捷键'
                                : '双击长按未生效。请在「单击」只配一个按键或组合键，清空「双击」和「长按」'}
                            </span>
                          ) : (
                            selectedInput.icon === 'mic' && (
                              <span
                                className="key-picker-voice-guidance"
                                title="要按住说话，请将语音快捷键配在「单击」，「双击」「长按」留空。这样按下即保持、松开即释放；「长按」表示按住一段时间后触发行为。"
                              >
                                要按住说话，请将语音快捷键配在「单击」，「双击」「长按」留空
                              </span>
                            )
                          )}
                        </div>
                        <div className="key-picker-actions">
                          <BehaviorHistoryActions
                            canUndo={canUndo}
                            canRedo={canRedo}
                            onUndo={undoBehaviorChange}
                            onRedo={redoBehaviorChange}
                          />
                        </div>
                      </div>
                      {inputWarnings[selected] && (
                        <div className="key-picker-mapping-warning" role="status">
                          <TriangleAlert size={14} aria-hidden="true" />
                          <span>{inputWarnings[selected]}，已自动跳过无效项</span>
                          {selectedHasDroppedItems && (
                            <button type="button" onClick={() => cleanInvalidInput(selected)}>
                              清理无效项
                            </button>
                          )}
                        </div>
                      )}
                    </section>
                  }
                  splitRatio={splitRatio}
                  onSplitRatioChange={setSplitRatio}
                  platform={platform}
                  button={selectedInput}
                  sequences={activeBehaviors[selected] ?? emptyTriggers()}
                  libraryWidth={panelLayout.widths.library}
                  onLibraryWidthChange={width => panelLayout.resize('library', width)}
                  onChange={changeSequence}
                  onRequestProfileSwitch={(inputId, trigger, behavior, additionItemId) =>
                    setPendingSwitch({ inputId, trigger, behavior, additionItemId })
                  }
                  toolboxCategory={toolboxCategory}
                  onToolboxCategoryChange={setToolboxCategory}
                  quickOverlayContext={quickOverlayContext}
                />
              </Suspense>
            </AppErrorBoundary>
          )}
        </section>
      </div>
      {settings && (
        <DeviceSettingsDrawer deviceName={instance.name} onClose={() => setSettings(false)}>
          <nav className="settings-nav device-settings-drawer-nav" aria-label={`${instance.name}设置分类`}>
            <button
              type="button"
              aria-current={settingsSection === 'overview' ? 'page' : undefined}
              onClick={() => setSettingsSection('overview')}
            >
              <Settings2 size={16} />
              <span>设备设置</span>
            </button>
            {supportsDeviceInformation(instance.kind) && (
              <button
                type="button"
                aria-current={settingsSection === 'information' ? 'page' : undefined}
                onClick={() => setSettingsSection('information')}
              >
                <Info size={16} />
                <span>设备信息</span>
              </button>
            )}
            {settingsSection === 'information' && (
              <button
                type="button"
                className="settings-refresh"
                aria-label="刷新设备信息"
                title={informationRefreshLocked ? `${informationRefreshRemaining} 秒后可再次刷新` : '刷新设备信息'}
                disabled={!native || !informationAvailable || !instance.binding || informationRefreshLocked}
                onClick={() => {
                  if (!instance.binding || informationRefreshLocked) return
                  setInformationRefreshRemaining(10)
                  void refreshInformation(instance.binding).catch(() => {})
                }}
              >
                {informationRefreshLocked ? (
                  <span className="device-information-countdown" aria-hidden="true">
                    {informationRefreshRemaining}s
                  </span>
                ) : (
                  <RefreshCw size={14} aria-hidden="true" />
                )}
              </button>
            )}
          </nav>
          <section
            className="device-settings-drawer-panel"
            aria-label={settingsSection === 'information' ? '设备信息' : '设备设置'}
          >
            {settingsSection === 'information' ? (
              <DeviceInformationPanel binding={instance.binding} device={boundDevice} native={native} />
            ) : (
              <>
                {supportsDriver && platform === 'windows' && (
                  <div className="settings-form-row managed-driver-status-row">
                    <span className="settings-form-label">按键驱动：</span>
                    <div className="settings-form-control managed-driver-status-control">
                      <strong>
                        {!native
                          ? '预览模式'
                          : driverRestartRequired
                            ? '需重启后安装'
                            : deviceOffline
                              ? '设备不在线'
                              : status?.driverState === 'installed'
                                ? '已安装'
                                : status?.driverState === 'connected'
                                  ? '已连接'
                                  : status?.driverState === 'connecting'
                                    ? '连接中'
                                    : status?.driverState === 'missing'
                                      ? '未安装'
                                      : status?.driverState === 'disconnected'
                                        ? '等待设备'
                                        : '检测中'}
                      </strong>
                      {native && !deviceOffline && !driverRestartRequired && (
                        <button
                          type="button"
                          disabled={driverBusy || !hasDriverTarget}
                          onClick={() => onInstallDriver(instance.id)}
                        >
                          {driverRunning ? '正在安装…' : driverInstalled ? '重新安装驱动' : '安装驱动'}
                        </button>
                      )}
                    </div>
                  </div>
                )}
                <div className="settings-form-fields">
                  {voice && (platform === 'windows' || platform === 'macos') && (
                    <div className="settings-form-row">
                      <span className="settings-form-label">虚拟麦克风：</span>
                      <div className="settings-form-control">
                        <button type="button" className="dialog-secondary" onClick={onOpenAudioDriver}>
                          管理驱动
                        </button>
                      </div>
                    </div>
                  )}
                  {voiceModes.includes('hold') &&
                    voiceModes.includes('click') &&
                    (platform === 'windows' || platform === 'macos') &&
                    (isNetworkDevice ? (
                      <div className="settings-form-row">
                        <label className="settings-form-label" htmlFor="mobile-voice-trigger-mode">
                          语音按键：
                        </label>
                        <div className="settings-form-control">
                          <span className="manual-key-select cmiot-recording-select">
                            <select
                              id="mobile-voice-trigger-mode"
                              value={instance.cmiotA15RecordingMode ?? defaultRecordingMode(instance.kind)}
                              onChange={event => {
                                const cmiotA15RecordingMode = event.target.value === 'click' ? 'click' : 'hold'
                                update(item => ({ ...item, cmiotA15RecordingMode }))
                              }}
                            >
                              <option value="hold">录音期间持续按住</option>
                              <option value="click">开始与结束各按一次</option>
                            </select>
                            <span className="manual-key-select-icon" aria-hidden="true">
                              <ChevronDown size={14} />
                            </span>
                          </span>
                          <SettingsHelp id="mobile-voice-trigger-mode-help" label="语音按键触发方式">
                            控制手机端语音流开始和结束时，电脑端如何触发语音键绑定的快捷键：持续按住适合按住说话类应用；开始与结束各按一次适合单击切换录音的快捷键。
                          </SettingsHelp>
                        </div>
                      </div>
                    ) : (
                      <label className="settings-form-row">
                        <span className="settings-form-label">语音录制：</span>
                        <span className="settings-form-control">
                          <span className="manual-key-select cmiot-recording-select">
                            <select
                              value={instance.cmiotA15RecordingMode ?? defaultRecordingMode(instance.kind)}
                              onChange={event => {
                                const cmiotA15RecordingMode = event.target.value === 'click' ? 'click' : 'hold'
                                update(item => ({ ...item, cmiotA15RecordingMode }))
                              }}
                            >
                              <option value="hold">按住录音，松开停止</option>
                              <option value="click">点击开始，再次点击停止</option>
                            </select>
                            <span className="manual-key-select-icon" aria-hidden="true">
                              <ChevronDown size={14} />
                            </span>
                          </span>
                        </span>
                      </label>
                    ))}
                  {supportsVoiceDoubleHold && (
                    <div className="settings-form-row">
                      <span className="settings-form-label">语音键：</span>
                      <div className="settings-form-control">
                        <label className="settings-checkbox">
                          <input
                            type="checkbox"
                            checked={instance.voiceDoubleHold ?? false}
                            onChange={event => {
                              const voiceDoubleHold = event.target.checked
                              update(item => ({ ...item, voiceDoubleHold }))
                            }}
                          />
                          短按一次，再按住触发快捷键
                        </label>
                        <SettingsHelp id="voice-double-hold-help" label="语音键双击长按">
                          在「单击」中只配一个按键或组合键，「双击」和「长按」留空。单独按住只开麦，快速双击不发键。第二次按住
                          350 毫秒后按下快捷键，松手时释放。为避免被识别成点按，快捷键至少保持 600 毫秒。
                        </SettingsHelp>
                      </div>
                    </div>
                  )}
                  <label className="settings-form-row">
                    <span className="settings-form-label">设备名称：</span>
                    <input
                      key={instance.name}
                      defaultValue={instance.name}
                      maxLength={60}
                      onBlur={e => {
                        const name = e.target.value.trim()
                        if (name && name !== instance.name) update(item => ({ ...item, name }))
                      }}
                    />
                  </label>
                  <div className="settings-form-row">
                    <span className="settings-form-label">设备型号：</span>
                    <span className="settings-form-control">{pkg.model}</span>
                  </div>
                  {!isNetworkDevice && (
                    <div className="settings-form-row">
                      <span className="settings-form-label" id="instance-binding-label">
                        物理设备：
                      </span>
                      <div className="settings-form-control managed-instance-binding-control">
                        {instance.binding ? (
                          <BoundDeviceInfo
                            binding={instance.binding}
                            device={boundDevice}
                            onRebind={onBind}
                            onUnbind={unbindDevice}
                            disabled={pendingPhysicalAction !== null}
                          />
                        ) : (
                          <DeviceBindingPicker
                            labelledBy="instance-binding-label"
                            value=""
                            devices={availableDevices}
                            onChange={binding => {
                              if (binding) update(item => ({ ...item, binding }))
                            }}
                          />
                        )}
                      </div>
                    </div>
                  )}
                </div>
                {instance.kind === 'axonkeyMobile' && <MobileAppDownloadCard native={native} variant="compact" />}
                <div className="managed-remove">
                  {confirmRemove ? (
                    <>
                      <span>移除此设备及其全部配置？</span>
                      <button disabled={pendingPhysicalAction !== null} onClick={removeDevice}>
                        {pendingPhysicalAction === 'remove' ? '正在解除绑定…' : '确认移除'}
                      </button>
                      <button onClick={() => setConfirmRemove(false)}>取消</button>
                    </>
                  ) : (
                    <button onClick={() => setConfirmRemove(true)}>移除设备</button>
                  )}
                </div>
              </>
            )}
          </section>
        </DeviceSettingsDrawer>
      )}
      {pendingSwitch &&
        createPortal(
          <ProfileSwitchConfirmDialog
            button={pkg.inputs.find(i => i.id === pendingSwitch.inputId)!}
            trigger={pendingSwitch.trigger}
            behavior={pendingSwitch.behavior}
            targets={instance.profiles.map(p => ({
              id: p.id,
              name: p.name,
              behaviors:
                (p.id === profile.id ? activeBehaviors : p.behaviors)[pendingSwitch.inputId]?.[pendingSwitch.trigger] ??
                [],
            }))}
            activeProfileId={profile.id}
            platform={platform}
            onCancel={() => setPendingSwitch(null)}
            onConfirm={confirmPendingSwitch}
          />,
          document.body,
        )}
      {pendingDeletion &&
        createPortal(
          <ProfileSwitchDeleteDialog
            button={pkg.inputs.find(i => i.id === pendingDeletion.inputId)!}
            targets={pendingDeletion.triggers.map(trigger => ({
              trigger,
              profiles: instance.profiles.filter(p =>
                (p.id === profile.id ? activeBehaviors : p.behaviors)[pendingDeletion.inputId]?.[trigger].some(
                  b => b.type === 'switchProfile',
                ),
              ),
            }))}
            onCancel={() => setPendingDeletion(null)}
            onConfirm={confirmPendingDeletion}
          />,
          document.body,
        )}
      {presetDialogOpen &&
        createPortal(
          <PresetProfileDialog
            deviceName={instance.name}
            platform={platform}
            inputs={pkg.inputs}
            presets={devicePresets}
            activeProfileName={profile.name}
            activeProfileIsQuick={Boolean(profile.quick)}
            onCopyAsNew={applyPresetAsNew}
            onOverwriteCurrent={applyPresetToCurrent}
            onClose={() => setPresetDialogOpen(false)}
          />,
          document.body,
        )}
      {pendingProfileImport &&
        createPortal(
          <ProfileImportDialog
            fileName={pendingProfileImport.fileName}
            suggestedName={pendingProfileImport.suggestedName}
            behaviors={pendingProfileImport.data.behaviors}
            deviceName={instance.name}
            inputs={importPreviewInputs}
            activeProfileName={profile.name}
            platform={platform}
            onCancel={() => setPendingProfileImport(null)}
            onSave={name => commitProfileImport('new', name)}
            onOverwriteCurrent={() => commitProfileImport('overwrite', profile.name)}
          />,
          document.body,
        )}
      <input
        ref={profileFileInputRef}
        className="mapping-file-input"
        type="file"
        accept=".json,application/json"
        aria-label="选择设备配置文件"
        onChange={event => void handleImportProfileFile(event)}
      />
    </div>
  )
}
