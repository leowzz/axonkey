import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import {
  behaviorFromCapturedKey,
  createMappingProfile,
  formatCapturedKey,
  getStoredProfiles,
  getStoredSettings,
  isRightModifierPreset,
  keyDisplayName,
  normalizeProfileName,
  profilesStorageKey,
  rightModifierKeys,
  settingsStorageKey,
  textAndEnterValue,
  type StoredUiState,
} from '../appConfig'
import type { Application } from '../applications'
import { appStorage } from '../appStorage'
import type {
  AdvancedBehaviorType,
  AppPage,
  CommonBehaviorPreset,
  DraftBehaviorState,
  MappingProfile,
  Platform,
} from '../appTypes'
import { behaviorHistoryReducer, createBehaviorHistory } from '../behaviorHistory'
import {
  cloneBehaviorMap,
  createBehavior,
  createDefaultBehaviorMap,
  createEmptyBehaviorMap,
  defaultCursorDistance,
  inspectBehaviorMapWarnings,
  moveBehavior,
  serializeSequence,
  updateBehaviorList,
  type Behavior,
  type BehaviorMap,
  type ButtonId,
  type ClipboardOverlayAction,
  type InputId,
  type SwitchProfileBehavior,
  type TriggerBehaviors,
  type TriggerType,
} from '../behaviorModel'
import { writeClipboardText } from '../clipboard'
import { recordLibraryAdditions } from '../cloud/libraryUsage'
import type { QuickOverlayEditorContext } from '../components/BehaviorEditor'
import { mouseInputs } from '../components/MouseMapping'
import { updateWorkflowInput } from '../components/workflowBehaviorBridge'
import { storeDeviceInput } from '../deviceInputSelection'
import { composeActiveProfileBehaviors, mergeDeviceBehaviors, snapshotDeviceProfiles } from '../deviceProfiles'
import type { DeviceId } from '../devices/index.ts'
import { deviceForInput, devices } from '../devices/registry'
import { macosShortcutPresets } from '../macosShortcutPresets'
import {
  addMouseApplicationForEditing,
  bindMouseApplication,
  deleteMouseProfile,
  effectiveMouseProfileId,
  mouseApplicationProfile,
} from '../mouseProfiles'
import {
  adjacentProfileId,
  applySharedProfileSwitch,
  changeProfileState,
  profileSwitchTargets,
  removedProfileSwitchTriggers,
  removeSharedProfileSwitch,
  type ProfileSwitchDeletion,
  type ProfileSwitchRequest,
} from '../profileNavigation'
import { logError, logInfo } from '../runtimeLogging'
import { applyTheme, storeThemePreference, subscribeSystemTheme, themeStorageKey } from '../theme'
import type { useForegroundApplications } from '../useForegroundApplications'

export type PendingProfileSwitchState = {
  inputId: InputId
  trigger: TriggerType
  behavior: SwitchProfileBehavior
  additionItemId?: string
}

export function normalizeUniqueProfileName(base: string, existing: MappingProfile[]) {
  const normalized = normalizeProfileName(base)
  const names = new Set(existing.map(profile => profile.name))
  if (!names.has(normalized)) return normalized
  let index = 2
  while (names.has(`${normalized} ${index}`)) index += 1
  return `${normalized} ${index}`
}

export function useMouseProfiles({
  nativeRuntime,
  platform,
  initialUiState,
  foregroundApplications,
  workspacePage,
  activePage,
  behaviorEditorRef,
  rowRefs,
  setToast,
  showBehaviorToast,
}: {
  nativeRuntime: boolean
  platform: Platform
  initialUiState: StoredUiState
  foregroundApplications: ReturnType<typeof useForegroundApplications>
  workspacePage: 'home' | 'mapping'
  activePage: AppPage
  behaviorEditorRef: RefObject<HTMLElement>
  rowRefs: MutableRefObject<Partial<Record<InputId, HTMLElement>>>
  setToast: (message: string, durationMs?: number) => void
  showBehaviorToast: (message: string) => void
}) {
  const [selectedDeviceId, setSelectedDeviceId] = useState<DeviceId>(initialUiState.selectedDeviceId)
  const selectedDevice = devices.find(device => device.id === selectedDeviceId)!
  const editableButtons = useMemo(() => (selectedDevice.buttons ? [...selectedDevice.buttons] : []), [selectedDevice])
  const isMouse = selectedDevice.inputKind === 'mouse'
  const [activeId, setActiveId] = useState<ButtonId>(initialUiState.activeId)

  const [storedProfiles] = useState(getStoredProfiles)
  const [profiles, setProfiles] = useState<MappingProfile[]>(storedProfiles.profiles)
  const [quickProfileEditRequest, setQuickProfileEditRequest] = useState<string | null>(null)
  const [activeProfileIds, setActiveProfileIds] = useState(storedProfiles.activeProfileIds)
  const [permanentProfileIds, setPermanentProfileIds] = useState(storedProfiles.activeProfileIds)
  const permanentProfileIdsRef = useRef(permanentProfileIds)
  permanentProfileIdsRef.current = permanentProfileIds

  const [mouseGlobalProfileId, setMouseGlobalProfileId] = useState(storedProfiles.activeProfileIds.mouse)
  const mouseGlobalProfileRef = useRef(mouseGlobalProfileId)
  mouseGlobalProfileRef.current = mouseGlobalProfileId
  const [mouseApplicationProfileSwitching, setMouseApplicationProfileSwitching] = useState(
    () => storedProfiles.applicationProfileSwitching?.mouse === true,
  )
  const [mouseEditingApplicationId, setMouseEditingApplicationId] = useState('')

  const activeProfileId = activeProfileIds[selectedDeviceId]
  const deviceProfiles = useMemo(
    () => profiles.filter(profile => profile.deviceId === selectedDeviceId),
    [profiles, selectedDeviceId],
  )

  const [behaviorHistory, dispatchBehaviorHistory] = useReducer(behaviorHistoryReducer, null, () =>
    createBehaviorHistory(composeActiveProfileBehaviors(storedProfiles.profiles, storedProfiles.activeProfileIds)),
  )
  const behaviors = behaviorHistory.present
  const runtimeMouseProfileId = effectiveMouseProfileId(
    profiles,
    mouseGlobalProfileId,
    mouseApplicationProfileSwitching,
    foregroundApplications.current?.id,
  )

  const { runtimeBehaviors, runtimeQuickProfiles } = useMemo(() => {
    const saved = snapshotDeviceProfiles(profiles, activeProfileIds, behaviors)
    let nextRuntime = behaviors
    for (const device of devices) {
      if (device.id === 'mouse') {
        const mouse = saved.find(profile => profile.id === runtimeMouseProfileId)
        if (mouse) nextRuntime = mergeDeviceBehaviors(nextRuntime, 'mouse', mouse.behaviors)
        continue
      }
      const editorProfile = saved.find(profile => profile.id === activeProfileIds[device.id])
      if (editorProfile?.quick) {
        const permanent =
          saved.find(profile => profile.id === permanentProfileIds[device.id] && !profile.quick) ??
          saved.find(profile => profile.deviceId === device.id && !profile.quick)
        if (permanent) nextRuntime = mergeDeviceBehaviors(nextRuntime, device.id, permanent.behaviors)
      }
    }
    const quickList = saved.map(profile => {
      const device = devices.find(item => item.id === profile.deviceId)
      const scoped: Record<string, TriggerBehaviors> = {}
      for (const inputId of device?.inputIds ?? []) {
        const seq = profile.behaviors[inputId]
        if (seq && (seq.click.length > 0 || seq.doubleClick.length > 0 || seq.longPress.length > 0)) {
          scoped[inputId] = seq
        }
      }
      return {
        id: profile.id,
        name: profile.name,
        deviceId: profile.deviceId,
        deviceName: profile.deviceId === 'mouse' ? '系统鼠标' : (device?.name ?? profile.deviceId),
        promptMode: Boolean(profile.quick && profile.promptMode),
        behaviors: scoped,
      }
    })
    return { runtimeBehaviors: nextRuntime, runtimeQuickProfiles: quickList }
  }, [profiles, activeProfileIds, behaviors, runtimeMouseProfileId, permanentProfileIds])

  const profileStateRef = useRef({ profiles, activeProfileIds, behaviors })
  profileStateRef.current = { profiles, activeProfileIds, behaviors }

  const setBehaviors = useCallback((update: SetStateAction<BehaviorMap>) => {
    dispatchBehaviorHistory({
      type: 'change',
      update: typeof update === 'function' ? update : () => update,
    })
  }, [])
  const canUndoBehavior = behaviorHistory.past.length > 0
  const canRedoBehavior = behaviorHistory.future.length > 0

  const [initialSettings] = useState(getStoredSettings)
  const [enabled, setEnabled] = useState(initialSettings.enabled)
  const [cmiotA15RecordingMode, setCmiotA15RecordingMode] = useState(initialSettings.cmiotA15RecordingMode)
  const [mouseEnabled, setMouseEnabled] = useState(initialSettings.mouseEnabled)
  const [mouseIgnoreScrollAcceleration, setMouseIgnoreScrollAcceleration] = useState(
    initialSettings.mouseIgnoreScrollAcceleration,
  )
  const [mouseScrollSensitivity, setMouseScrollSensitivity] = useState(initialSettings.mouseScrollSensitivity)
  const [mouseVerticalScrollIntervalMs, setMouseVerticalScrollIntervalMs] = useState(
    initialSettings.mouseVerticalScrollIntervalMs,
  )
  const [mouseEdgeWidth, setMouseEdgeWidth] = useState(initialSettings.mouseEdgeWidth)
  const [mouseHorizontalScrollIntervalMs, setMouseHorizontalScrollIntervalMs] = useState(
    initialSettings.mouseHorizontalScrollIntervalMs,
  )
  const [mouseKeyHoldMs, setMouseKeyHoldMs] = useState(initialSettings.mouseKeyHoldMs)
  const [theme, setTheme] = useState(initialSettings.theme ?? 'light')
  const [showRecordingOverlay, setShowRecordingOverlay] = useState(initialSettings.showRecordingOverlay)
  const [showRemoteKeyGrid, setShowRemoteKeyGrid] = useState(initialSettings.showRemoteKeyGrid)
  const [showMouseKeyGrid, setShowMouseKeyGrid] = useState(initialSettings.showMouseKeyGrid)

  const [autoSaveState, setAutoSaveState] = useState<'saved' | 'saving' | 'error'>('saved')
  const [applyRetry, setApplyRetry] = useState(0)
  const [selectedBehavior, setSelectedBehavior] = useState<{ buttonId: InputId; trigger: TriggerType }>(
    initialUiState.selectedBehavior,
  )
  const [capturingBehaviorId, setCapturingBehaviorId] = useState<string | null>(null)
  const [editingBehaviorId, setEditingBehaviorId] = useState<string | null>(null)
  const [draftBehavior, setDraftBehavior] = useState<DraftBehaviorState | null>(null)
  const [textInputDraft, setTextInputDraft] = useState<string | null>(null)
  const [sequencePasteOpen, setSequencePasteOpen] = useState(false)
  const [pendingProfileSwitch, setPendingProfileSwitch] = useState<PendingProfileSwitchState | null>(null)
  const [pendingProfileSwitchDeletion, setPendingProfileSwitchDeletion] = useState<ProfileSwitchDeletion | null>(null)
  const [behaviorEditorAttention, setBehaviorEditorAttention] = useState(false)

  const saveRevisionRef = useRef(0)
  const behaviorAttentionTimerRef = useRef<number | undefined>(undefined)

  const inputSettingsRef = useRef({
    showRecordingOverlay,
    cmiotA15RecordingMode,
    behaviors: runtimeBehaviors,
    quickProfiles: runtimeQuickProfiles,
    enabled,
    mouseEnabled,
    mouseKeyHoldMs,
    mouseScrollSensitivity,
    mouseIgnoreScrollAcceleration,
    mouseVerticalScrollIntervalMs,
    mouseHorizontalScrollIntervalMs,
    mouseEdgeWidth,
  })
  inputSettingsRef.current = {
    showRecordingOverlay,
    cmiotA15RecordingMode,
    behaviors: runtimeBehaviors,
    quickProfiles: runtimeQuickProfiles,
    enabled,
    mouseEnabled,
    mouseKeyHoldMs,
    mouseScrollSensitivity,
    mouseIgnoreScrollAcceleration,
    mouseVerticalScrollIntervalMs,
    mouseHorizontalScrollIntervalMs,
    mouseEdgeWidth,
  }

  type NativeInputSettingsPayload = typeof inputSettingsRef.current
  const settingsQueueRef = useRef<{
    flushing: boolean
    pending: NativeInputSettingsPayload | null
    waiters: Array<{ resolve: () => void; reject: (error: unknown) => void }>
  }>({ flushing: false, pending: null, waiters: [] })

  const syncInputSettings = useCallback((settings: NativeInputSettingsPayload): Promise<void> => {
    inputSettingsRef.current = settings
    const queue = settingsQueueRef.current
    return new Promise<void>((resolve, reject) => {
      queue.pending = settings
      queue.waiters.push({ resolve, reject })
      if (queue.flushing) return
      queue.flushing = true
      void (async () => {
        try {
          while (queue.pending !== null) {
            const payload = queue.pending
            const waiters = queue.waiters
            queue.pending = null
            queue.waiters = []
            try {
              if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
                await invoke('update_input_settings', { settings: payload })
              }
              for (const waiter of waiters) waiter.resolve()
            } catch (error) {
              for (const waiter of waiters) waiter.reject(error)
            }
          }
        } finally {
          queue.flushing = false
        }
      })()
    })
  }, [])

  const updateBehaviorState = useCallback(
    (next: BehaviorMap) => {
      setBehaviors(next)
      setAutoSaveState('saving')
    },
    [setBehaviors],
  )

  const updateSelectedBehaviorList = useCallback(
    (update: (list: Behavior[]) => Behavior[]) => {
      setBehaviors(current => updateBehaviorList(current, selectedBehavior.buttonId, selectedBehavior.trigger, update))
      setAutoSaveState('saving')
    },
    [selectedBehavior, setBehaviors],
  )

  const clearBehaviorEditingState = useCallback(() => {
    setCapturingBehaviorId(null)
    setEditingBehaviorId(null)
    setDraftBehavior(null)
    setTextInputDraft(null)
    setSequencePasteOpen(false)
  }, [])

  const switchMappingProfile = (id: string, notifyOnDesktop = false) => {
    const current = profileStateRef.current
    const next = changeProfileState(current, id)
    if (!next) return
    const target = next.profiles.find(profile => profile.id === id)!
    // Advance the ref before rendering so consecutive hardware events compose.
    profileStateRef.current = next
    setProfiles(next.profiles)
    setActiveProfileIds(next.activeProfileIds)
    if (!target.quick) {
      const nextPermanent = { ...permanentProfileIdsRef.current, [target.deviceId]: target.id }
      permanentProfileIdsRef.current = nextPermanent
      setPermanentProfileIds(nextPermanent)
    }
    if (target.deviceId === selectedDeviceId) {
      dispatchBehaviorHistory({ type: 'replace', present: next.behaviors })
      clearBehaviorEditingState()
    } else {
      dispatchBehaviorHistory({ type: 'rebaseDevice', deviceId: target.deviceId, behaviors: next.behaviors })
    }
    setAutoSaveState('saving')
    if (notifyOnDesktop && nativeRuntime) {
      const from = current.profiles.find(profile => profile.id === current.activeProfileIds[target.deviceId])!.name
      logInfo(`Showing profile switch notification: ${from} -> ${target.name}`)
      void invoke('show_profile_switch_overlay', {
        device: devices.find(device => device.id === target.deviceId)!.name,
        from,
        to: target.name,
      }).catch(error => logError('Failed to show profile switch notification', error))
    }
    setToast(`已切换到“${target.name}”`, 1800)
  }

  useEffect(() => {
    if (
      mouseEditingApplicationId &&
      !profiles.some(
        profile => profile.deviceId === 'mouse' && profile.applicationIds?.includes(mouseEditingApplicationId),
      )
    ) {
      setMouseEditingApplicationId('')
      switchMappingProfile(mouseGlobalProfileId)
    }
  }, [mouseEditingApplicationId, profiles])

  useEffect(() => {
    if (!quickProfileEditRequest) return
    // The behavior dialog can save its trigger binding in the same click that opens this page.
    setQuickProfileEditRequest(null)
    switchMappingProfile(quickProfileEditRequest)
  }, [quickProfileEditRequest])

  const profileSwitchRef = useRef<(request: ProfileSwitchRequest) => void>(() => {})
  profileSwitchRef.current = request => {
    const current = profileStateRef.current
    if (request.deviceId !== 'rc003' && request.deviceId !== 'cmiotA15' && request.deviceId !== 'mouse') return
    const fromId = request.deviceId === 'mouse' ? runtimeMouseProfileId : current.activeProfileIds[request.deviceId]
    const id = adjacentProfileId(current.profiles, fromId, request)
    if (id && request.deviceId === 'mouse') {
      const app = mouseApplicationProfile(current.profiles, foregroundApplications.current?.id)
      if (mouseApplicationProfileSwitching && app) {
        const nextProfiles = bindMouseApplication(current.profiles, foregroundApplications.current!.id, id)
        profileStateRef.current = { ...current, profiles: nextProfiles }
        setProfiles(nextProfiles)
        if (mouseEditingApplicationId === foregroundApplications.current!.id) switchMappingProfile(id)
      } else {
        mouseGlobalProfileRef.current = id
        setMouseGlobalProfileId(id)
        if (!mouseEditingApplicationId) switchMappingProfile(id)
      }
      if (nativeRuntime)
        void invoke('show_profile_switch_overlay', {
          device: '鼠标',
          from: current.profiles.find(profile => profile.id === fromId)!.name,
          to: current.profiles.find(profile => profile.id === id)!.name,
        }).catch(error => logError('Failed to show profile switch notification', error))
      return
    }
    if (id) switchMappingProfile(id, true)
  }

  useEffect(() => {
    if (!nativeRuntime) return
    let active = true
    let unlisten: (() => void) | undefined
    void listen<ProfileSwitchRequest>('axonkey-switch-profile', ({ payload }) => {
      if (active) profileSwitchRef.current(payload)
    })
      .then(cleanup => {
        if (active) unlisten = cleanup
        else cleanup()
      })
      .catch(error => logError('Failed to listen for profile switching', error))
    return () => {
      active = false
      unlisten?.()
    }
  }, [nativeRuntime])

  const activateNewProfile = (profile: MappingProfile) => {
    const current = profileStateRef.current
    if (!profile.quick) {
      for (const input of devices.find(device => device.id === profile.deviceId)!.inputIds) {
        for (const trigger of ['click', 'doubleClick', 'longPress'] as const) {
          const shared = current.behaviors[input][trigger].find(behavior => behavior.type === 'switchProfile')
          if (shared) profile.behaviors[input][trigger] = [createBehavior({ ...shared, id: undefined })]
        }
      }
    }
    const next = {
      profiles: [...snapshotDeviceProfiles(current.profiles, current.activeProfileIds, current.behaviors), profile],
      activeProfileIds: { ...current.activeProfileIds, [profile.deviceId]: profile.id },
      behaviors: mergeDeviceBehaviors(current.behaviors, profile.deviceId, profile.behaviors),
    }
    if (!profile.quick) {
      const nextPermanent = { ...permanentProfileIdsRef.current, [profile.deviceId]: profile.id }
      permanentProfileIdsRef.current = nextPermanent
      setPermanentProfileIds(nextPermanent)
      if (profile.deviceId === 'mouse') {
        if (mouseEditingApplicationId)
          next.profiles = bindMouseApplication(next.profiles, mouseEditingApplicationId, profile.id)
        else {
          mouseGlobalProfileRef.current = profile.id
          setMouseGlobalProfileId(profile.id)
        }
      }
    }
    profileStateRef.current = next
    setProfiles(next.profiles)
    setActiveProfileIds(next.activeProfileIds)
    dispatchBehaviorHistory({ type: 'replace', present: next.behaviors })
    clearBehaviorEditingState()
  }

  const createMappingProfileFromScratch = () => {
    const next = createMappingProfile(
      normalizeUniqueProfileName('新配置', deviceProfiles),
      createEmptyBehaviorMap(),
      selectedDeviceId,
    )
    activateNewProfile(next)
    setAutoSaveState('saving')
    setToast(`已新增“${next.name}”`, 1800)
  }

  const createQuickMappingProfileFromToolbar = () => {
    const next = createMappingProfile(
      normalizeUniqueProfileName('快捷交互', deviceProfiles),
      createEmptyBehaviorMap(),
      selectedDeviceId,
      true,
    )
    activateNewProfile(next)
    setAutoSaveState('saving')
    setToast(`已新增快捷交互配置“${next.name}”`, 1800)
  }

  const createQuickMappingProfileInline = (name: string): string => {
    const current = profileStateRef.current
    const existing = current.profiles.filter(item => item.deviceId === selectedDeviceId)
    const next = createMappingProfile(
      normalizeUniqueProfileName(name || '快捷交互', existing),
      createEmptyBehaviorMap(),
      selectedDeviceId,
      true,
    )
    const saved = [...snapshotDeviceProfiles(current.profiles, current.activeProfileIds, current.behaviors), next]
    profileStateRef.current = { ...current, profiles: saved }
    setProfiles(saved)
    setAutoSaveState('saving')
    return next.id
  }

  const duplicateMappingProfile = () => {
    const current = profiles.find(profile => profile.id === activeProfileId)
    if (!current) return
    const next = createMappingProfile(
      normalizeUniqueProfileName(`${current.name} 副本`, deviceProfiles),
      behaviors,
      selectedDeviceId,
      current.quick,
      Boolean(current.quick && current.promptMode),
    )
    activateNewProfile(next)
    setAutoSaveState('saving')
    setToast(`已复制为“${next.name}”`, 1800)
  }

  const toggleQuickMappingPromptMode = (promptMode: boolean) => {
    const nextProfiles = profiles.map(profile => {
      if (profile.id !== activeProfileId || !profile.quick) return profile
      if (promptMode) return { ...profile, promptMode: true }
      const { promptMode: _removed, ...rest } = profile
      return rest
    })
    profileStateRef.current = { ...profileStateRef.current, profiles: nextProfiles }
    setProfiles(nextProfiles)
    setAutoSaveState('saving')
  }

  const renameMappingProfile = (name: string) => {
    const nextName = normalizeUniqueProfileName(
      name,
      deviceProfiles.filter(profile => profile.id !== activeProfileId),
    )
    setProfiles(current =>
      current.map(profile => (profile.id === activeProfileId ? { ...profile, name: nextName } : profile)),
    )
    setToast(`配置文件已重命名为“${nextName}”`, 1800)
  }

  const deleteMappingProfile = () => {
    const current = profiles.find(profile => profile.id === activeProfileId)
    const regularCount = deviceProfiles.filter(profile => !profile.quick).length
    if (!current || (!current.quick && regularCount <= 1)) return
    if (!window.confirm(`确定删除配置文件“${current.name}”吗？`)) return
    const saved = snapshotDeviceProfiles(profiles, activeProfileIds, behaviors)
    const deleted =
      selectedDeviceId === 'mouse'
        ? deleteMouseProfile(saved, activeProfileId, mouseGlobalProfileRef.current)
        : {
            profiles: saved.filter(profile => profile.id !== activeProfileId),
            globalProfileId: mouseGlobalProfileRef.current,
          }
    const remaining = deleted.profiles
    const nextGlobalProfileId = deleted.globalProfileId
    const next =
      remaining.find(profile => profile.deviceId === selectedDeviceId && !profile.quick) ??
      remaining.find(profile => profile.deviceId === selectedDeviceId)!
    if (selectedDeviceId === 'mouse') {
      mouseGlobalProfileRef.current = nextGlobalProfileId
      setMouseGlobalProfileId(nextGlobalProfileId)
    }
    const editorProfileId =
      selectedDeviceId === 'mouse'
        ? (mouseApplicationProfile(remaining, mouseEditingApplicationId)?.id ?? nextGlobalProfileId)
        : (remaining.find(profile => profile.id === permanentProfileIdsRef.current[selectedDeviceId] && !profile.quick)
            ?.id ?? next.id)
    const editorProfile = remaining.find(profile => profile.id === editorProfileId) ?? next
    const nextPermanent = { ...permanentProfileIdsRef.current, [selectedDeviceId]: editorProfile.id }
    permanentProfileIdsRef.current = nextPermanent
    setPermanentProfileIds(nextPermanent)
    const nextState = {
      profiles: remaining,
      activeProfileIds: { ...activeProfileIds, [selectedDeviceId]: editorProfile.id },
      behaviors: mergeDeviceBehaviors(behaviors, selectedDeviceId, editorProfile.behaviors),
    }
    profileStateRef.current = nextState
    setProfiles(nextState.profiles)
    setActiveProfileIds(nextState.activeProfileIds)
    dispatchBehaviorHistory({ type: 'replace', present: nextState.behaviors })
    setEditingBehaviorId(null)
    setDraftBehavior(null)
    setTextInputDraft(null)
    setAutoSaveState('saving')
    setToast(`已删除“${current.name}”`, 1800)
  }

  const requestProfileSwitch = useCallback(
    (inputId: InputId, trigger: TriggerType, behavior: SwitchProfileBehavior, additionItemId?: string) => {
      setPendingProfileSwitch({ inputId, trigger, behavior, additionItemId })
    },
    [],
  )

  const updateWorkflow = useCallback(
    (inputId: InputId, sequences: TriggerBehaviors) => {
      const current = profileStateRef.current
      const deviceId = deviceForInput(inputId).id
      const profileId = current.activeProfileIds[deviceId]
      const isQuick = current.profiles.find(profile => profile.id === profileId)?.quick
      const triggers = isQuick ? [] : removedProfileSwitchTriggers(current.behaviors[inputId], sequences)
      if (triggers.length) {
        setPendingProfileSwitchDeletion({
          profileId,
          inputId,
          triggers,
          sequences: cloneBehaviorMap({ ...current.behaviors, [inputId]: sequences })[inputId],
        })
        return false
      }
      setBehaviors(current => updateWorkflowInput(current, inputId, sequences))
      setAutoSaveState('saving')
    },
    [setBehaviors],
  )

  const confirmPendingProfileSwitch = (behavior: SwitchProfileBehavior) => {
    if (!pendingProfileSwitch) return
    const next = applySharedProfileSwitch(
      profileStateRef.current,
      pendingProfileSwitch.inputId,
      pendingProfileSwitch.trigger,
      behavior,
    )
    profileStateRef.current = next
    setProfiles(next.profiles)
    dispatchBehaviorHistory({ type: 'replace', present: next.behaviors })
    if (pendingProfileSwitch.additionItemId && behavior.enabled)
      recordLibraryAdditions([pendingProfileSwitch.additionItemId])
    setPendingProfileSwitch(null)
    setAutoSaveState('saving')
    setToast('已应用到此设备的所有配置文件', 2200)
  }

  const confirmPendingProfileSwitchDeletion = () => {
    if (!pendingProfileSwitchDeletion) return
    const next = removeSharedProfileSwitch(profileStateRef.current, pendingProfileSwitchDeletion)
    profileStateRef.current = next
    setProfiles(next.profiles)
    dispatchBehaviorHistory({ type: 'replace', present: next.behaviors })
    setPendingProfileSwitchDeletion(null)
    setAutoSaveState('saving')
    setToast('已同步删除切换配置文件行为', 2200)
  }

  useEffect(() => {
    appStorage.setItem(
      settingsStorageKey,
      JSON.stringify({
        showRecordingOverlay,
        cmiotA15RecordingMode,
        showRemoteKeyGrid,
        showMouseKeyGrid,
        behaviors,
        enabled,
        mouseEnabled,
        mouseKeyHoldMs,
        mouseScrollSensitivity,
        mouseIgnoreScrollAcceleration,
        mouseVerticalScrollIntervalMs,
        mouseHorizontalScrollIntervalMs,
        mouseEdgeWidth,
        theme,
      }),
    )
    const revision = saveRevisionRef.current + 1
    saveRevisionRef.current = revision
    const syncNativeSettings = async () => {
      try {
        await syncInputSettings({
          showRecordingOverlay,
          cmiotA15RecordingMode,
          behaviors: runtimeBehaviors,
          quickProfiles: runtimeQuickProfiles,
          enabled,
          mouseEnabled,
          mouseKeyHoldMs,
          mouseScrollSensitivity,
          mouseIgnoreScrollAcceleration,
          mouseVerticalScrollIntervalMs,
          mouseHorizontalScrollIntervalMs,
          mouseEdgeWidth,
        })
        if (saveRevisionRef.current === revision) {
          setAutoSaveState('saved')
        }
      } catch (error) {
        if (saveRevisionRef.current !== revision) return
        logError('Failed to apply input mapping settings', error)
        setAutoSaveState('error')
        setToast(`映射已保存，但尚未应用：${String(error)}`, 4000)
      }
    }
    void syncNativeSettings()
  }, [
    behaviors,
    cmiotA15RecordingMode,
    showRecordingOverlay,
    showRemoteKeyGrid,
    showMouseKeyGrid,
    runtimeBehaviors,
    runtimeQuickProfiles,
    enabled,
    mouseEnabled,
    mouseKeyHoldMs,
    mouseScrollSensitivity,
    mouseIgnoreScrollAcceleration,
    mouseVerticalScrollIntervalMs,
    mouseHorizontalScrollIntervalMs,
    mouseEdgeWidth,
    theme,
    applyRetry,
    syncInputSettings,
    setToast,
  ])

  useEffect(() => {
    applyTheme(theme)
    storeThemePreference(theme)
    try {
      window.localStorage.setItem(themeStorageKey, theme)
    } catch {
      // Best-effort mirror for secondary overlay windows.
    }
    return subscribeSystemTheme(theme)
  }, [theme])

  useEffect(() => {
    const persistedProfiles = snapshotDeviceProfiles(profiles, activeProfileIds, behaviors)
    try {
      appStorage.setItem(
        profilesStorageKey,
        JSON.stringify({
          version: 2,
          migrationReviewed: true,
          activeProfileIds: { ...permanentProfileIds, mouse: mouseGlobalProfileId },
          profiles: persistedProfiles,
          applicationProfileSwitching: { mouse: mouseApplicationProfileSwitching },
        }),
      )
    } catch (error) {
      logError('Failed to save mapping profiles', error)
    }
  }, [
    profiles,
    activeProfileIds,
    permanentProfileIds,
    behaviors,
    mouseApplicationProfileSwitching,
    mouseGlobalProfileId,
  ])

  useEffect(
    () => () => {
      if (behaviorAttentionTimerRef.current !== undefined) {
        window.clearTimeout(behaviorAttentionTimerRef.current)
      }
    },
    [],
  )

  useEffect(() => {
    if (!capturingBehaviorId) return
    const handleOutsideKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setCapturingBehaviorId(null)
      }
    }
    window.addEventListener('keydown', handleOutsideKey)
    return () => window.removeEventListener('keydown', handleOutsideKey)
  }, [capturingBehaviorId])

  const resetMappings = () => {
    const defaults = createDefaultBehaviorMap()
    setBehaviors(current => ({
      ...current,
      ...Object.fromEntries(selectedDevice.inputIds.map(id => [id, defaults[id]])),
    }))
    setAutoSaveState('saving')
    setToast('已恢复默认映射，将自动保存', 2200)
  }

  const revealBehaviorEditor = () => {
    window.requestAnimationFrame(() => {
      const editor = behaviorEditorRef.current
      if (!editor) return
      const rect = editor.getBoundingClientRect()
      const topbarBottom =
        document.querySelector('.device-workspace-header, .topbar')?.getBoundingClientRect().bottom ?? 0
      const noticeBottom = document.querySelector('.mapping-disabled-notice')?.getBoundingClientRect().bottom ?? 0
      const editorFullyVisible =
        rect.top >= Math.max(topbarBottom, noticeBottom) + 8 && rect.bottom <= window.innerHeight - 8
      if (!editorFullyVisible) {
        const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
        editor.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' })
      }
      setBehaviorEditorAttention(false)
      window.requestAnimationFrame(() => setBehaviorEditorAttention(true))
      if (behaviorAttentionTimerRef.current !== undefined) {
        window.clearTimeout(behaviorAttentionTimerRef.current)
      }
      behaviorAttentionTimerRef.current = window.setTimeout(() => {
        behaviorAttentionTimerRef.current = undefined
        setBehaviorEditorAttention(false)
      }, 900)
    })
  }

  const returnToSelectedMapping = () => {
    const selectedRow = rowRefs.current[selectedBehavior.buttonId]
    if (!selectedRow) return
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    selectedRow.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' })
  }

  const selectBehaviorTarget = (buttonId: InputId, trigger: TriggerType, reveal = true) => {
    const device = deviceForInput(buttonId)
    if (device.id !== selectedDeviceId) {
      // An undo stack belongs to the editor that created it. Preserve both
      // running mappings while discarding history from the previous device.
      dispatchBehaviorHistory({ type: 'replace', present: profileStateRef.current.behaviors })
    }
    setSelectedDeviceId(device.id)
    if (device.inputKind === 'button') setActiveId(buttonId as ButtonId)
    setSelectedBehavior({ buttonId, trigger })
    storeDeviceInput(device.id, buttonId)
    clearBehaviorEditingState()
    if (reveal) revealBehaviorEditor()
  }

  const undoBehaviorChange = useCallback(() => {
    if (!canUndoBehavior) return
    dispatchBehaviorHistory({ type: 'undo' })
    setAutoSaveState('saving')
    clearBehaviorEditingState()
    showBehaviorToast('已撤销行为更改')
  }, [canUndoBehavior, clearBehaviorEditingState, showBehaviorToast])

  const redoBehaviorChange = useCallback(() => {
    if (!canRedoBehavior) return
    dispatchBehaviorHistory({ type: 'redo' })
    setAutoSaveState('saving')
    clearBehaviorEditingState()
    showBehaviorToast('已重做行为更改')
  }, [canRedoBehavior, clearBehaviorEditingState, showBehaviorToast])

  useEffect(() => {
    if (workspacePage !== 'mapping' || activePage === 'settings') return
    const handleHistoryShortcut = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || (!event.metaKey && !event.ctrlKey)) return
      const target = event.target
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
      )
        return
      if (
        typeof document !== 'undefined' &&
        document.querySelector?.('dialog[open], [aria-modal="true"], .app-settings-panel, .record-key-button.capturing')
      )
        return
      const key = event.key.toLowerCase()
      const undo = key === 'z' && !event.shiftKey
      const redo = (key === 'z' && event.shiftKey) || (key === 'y' && event.ctrlKey && !event.metaKey)
      if (undo && canUndoBehavior) {
        event.preventDefault()
        undoBehaviorChange()
      } else if (redo && canRedoBehavior) {
        event.preventDefault()
        redoBehaviorChange()
      }
    }
    window.addEventListener('keydown', handleHistoryShortcut)
    return () => window.removeEventListener('keydown', handleHistoryShortcut)
  }, [activePage, canRedoBehavior, canUndoBehavior, redoBehaviorChange, undoBehaviorChange, workspacePage])

  const replaceWithCommonBehavior = (next: Behavior[]) => {
    setBehaviors(current =>
      updateBehaviorList(current, selectedBehavior.buttonId, selectedBehavior.trigger, () => next),
    )
    setAutoSaveState('saving')
  }

  const copySelectedSequence = async () => {
    const sequence = behaviors[selectedBehavior.buttonId][selectedBehavior.trigger]
    try {
      await writeClipboardText(serializeSequence(sequence))
      showBehaviorToast('当前序列已复制')
    } catch (error) {
      logError('Failed to copy behavior sequence', error)
      showBehaviorToast('复制失败，请重试')
    }
  }

  const replaceWithKey = (key: string) => {
    replaceWithCommonBehavior([createBehavior({ type: 'key', key })])
    showBehaviorToast(`已设置为${keyDisplayName(key, platform)}`)
  }

  const beginBehaviorDraft = (type: AdvancedBehaviorType, mode: DraftBehaviorState['mode']) => {
    const behavior =
      type === 'key'
        ? { ...createBehavior({ type: 'shortcut' }), keys: [] }
        : createBehavior(
            type === 'paste' || type === 'typeText' || type === 'copyText'
              ? { type, text: '' }
              : type === 'openApp' || type === 'openPath'
                ? { type, path: '' }
                : type === 'openWebsite'
                  ? { type, url: '' }
                  : type === 'runCommand'
                    ? { type, command: '' }
                    : type === 'httpRequest'
                      ? { type, method: 'POST', url: '' }
                      : type === 'clipboardOverlay'
                        ? { type, action: 'paste' }
                        : { type, ms: 300 },
          )
    setEditingBehaviorId(null)
    setDraftBehavior({ behavior, mode })
    setCapturingBehaviorId(null)
  }

  const applyCommonBehavior = (preset: CommonBehaviorPreset) => {
    if (isRightModifierPreset(preset)) return replaceWithKey(rightModifierKeys[preset])
    const macosShortcut = macosShortcutPresets(platform).find(item => item.preset === preset)
    if (macosShortcut) {
      replaceWithCommonBehavior([createBehavior({ type: 'shortcut', keys: macosShortcut.keys })])
      showBehaviorToast(`已设为${macosShortcut.name}`)
      return
    }
    switch (preset) {
      case 'wheelUp':
      case 'wheelDown':
      case 'wheelLeft':
      case 'wheelRight':
        if (platform !== 'windows' && platform !== 'macos') return
        {
          const direction = ({ wheelUp: 'up', wheelDown: 'down', wheelLeft: 'left', wheelRight: 'right' } as const)[
            preset
          ]
          replaceWithCommonBehavior([createBehavior({ type: 'wheel', direction })])
          showBehaviorToast(
            `已设为${direction === 'up' ? '滚轮向上' : direction === 'down' ? '滚轮向下' : direction === 'left' ? '水平滚轮向左' : '水平滚轮向右'}`,
          )
        }
        return
      case 'mouseLeft':
      case 'mouseRight':
        if (platform !== 'windows' && platform !== 'macos') return
        {
          const button = ({ mouseLeft: 'left', mouseRight: 'right' } as const)[preset]
          replaceWithCommonBehavior([createBehavior({ type: 'mouse', button })])
          showBehaviorToast(button === 'left' ? '已设为鼠标左键' : '已设为鼠标右键')
        }
        return
      case 'cursorUp':
      case 'cursorDown':
      case 'cursorLeft':
      case 'cursorRight':
        if (platform !== 'windows' && platform !== 'macos') return
        {
          const direction = ({ cursorUp: 'up', cursorDown: 'down', cursorLeft: 'left', cursorRight: 'right' } as const)[
            preset
          ]
          replaceWithCommonBehavior([createBehavior({ type: 'cursorMove', direction })])
          showBehaviorToast(
            `已设为${{ up: '光标上移', down: '光标下移', left: '光标左移', right: '光标右移' }[direction]} ${defaultCursorDistance} 像素`,
          )
        }
        return
      case 'original':
        replaceWithCommonBehavior([])
        showBehaviorToast(
          selectedBehavior.trigger === 'click' ? (isMouse ? '已恢复默认输入规则' : '已保留原按键') : '已清除此触发方式',
        )
        return
      case 'disabled':
        replaceWithCommonBehavior([createBehavior({ type: 'disabled' })])
        showBehaviorToast('已禁用这个触发方式')
        return
      case 'escape':
        return replaceWithKey('Esc')
      case 'enter':
        return replaceWithKey('Enter')
      case 'space':
        return replaceWithKey('Space')
      case 'tab':
        return replaceWithKey('Tab')
      case 'previousTab':
      case 'nextTab':
        replaceWithCommonBehavior([
          createBehavior({
            type: 'shortcut',
            keys: preset === 'previousTab' ? ['Ctrl', 'Shift', 'Tab'] : ['Ctrl', 'Tab'],
          }),
        ])
        showBehaviorToast(preset === 'previousTab' ? '已设为上一标签页' : '已设为下一标签页')
        return
      case 'backspace':
        return replaceWithKey('Backspace')
      case 'delete':
        return replaceWithKey('Delete')
      case 'deleteAllText': {
        const modifier = platform === 'macos' ? 'Win' : 'Ctrl'
        replaceWithCommonBehavior([
          createBehavior({ type: 'shortcut', keys: [modifier, 'A'] }),
          createBehavior({ type: 'delay', ms: 30 }),
          createBehavior({ type: 'shortcut', keys: [modifier, 'X'] }),
        ])
        showBehaviorToast('已设为删除全部文本')
        return
      }
      case 'copy':
      case 'pasteShortcut':
      case 'undo':
      case 'selectAll':
      case 'closeTab': {
        const modifier = platform === 'macos' ? 'Win' : 'Ctrl'
        const specs = {
          copy: { key: 'C', label: '复制' },
          pasteShortcut: { key: 'V', label: '粘贴' },
          undo: { key: 'Z', label: '撤销' },
          selectAll: { key: 'A', label: '全选' },
          closeTab: { key: 'W', label: '关闭标签页' },
        } as const
        const spec = specs[preset]
        replaceWithCommonBehavior([createBehavior({ type: 'shortcut', keys: [modifier, spec.key] })])
        showBehaviorToast(`已设为${spec.label}`)
        return
      }
      case 'keyHome':
        return replaceWithKey('Home')
      case 'keyEnd':
        return replaceWithKey('End')
      case 'pageUp':
        return replaceWithKey('PageUp')
      case 'pageDown':
        return replaceWithKey('PageDown')
      case 'arrowUp':
        return replaceWithKey('Up')
      case 'arrowDown':
        return replaceWithKey('Down')
      case 'arrowLeft':
        return replaceWithKey('Left')
      case 'arrowRight':
        return replaceWithKey('Right')
      case 'volumeUp':
        return replaceWithKey('VolumeUp')
      case 'volumeDown':
        return replaceWithKey('VolumeDown')
      case 'volumeMute':
        return replaceWithKey('VolumeMute')
      case 'mediaPlayPause':
        return replaceWithKey('MediaPlayPause')
      case 'mediaPrevious':
        return replaceWithKey('MediaPrevious')
      case 'mediaNext':
        return replaceWithKey('MediaNext')
      case 'mediaStop':
        return replaceWithKey('MediaStop')
      case 'customKey':
        beginBehaviorDraft('key', 'replace')
        return
      case 'typeText':
      case 'copyText':
      case 'openPath':
      case 'openApp':
      case 'openWebsite':
      case 'runCommand':
      case 'httpRequest':
      case 'clipboardOverlay':
        beginBehaviorDraft(preset, 'replace')
        return
      case 'textAndEnter':
        setTextInputDraft(textAndEnterValue(behaviors[selectedBehavior.buttonId][selectedBehavior.trigger]) ?? '')
    }
  }

  const commitDraftBehavior = (behavior = draftBehavior?.behavior) => {
    if (!draftBehavior || !behavior) return
    if (draftBehavior.mode === 'replace') replaceWithCommonBehavior([behavior])
    else updateSelectedBehaviorList(list => [...list, behavior])
    setDraftBehavior(null)
    setCapturingBehaviorId(null)
    showBehaviorToast(draftBehavior.mode === 'replace' ? '行为已更新' : '步骤已添加')
  }

  const commitTextInputPreset = () => {
    if (textInputDraft === null || !textInputDraft.trim()) return
    replaceWithCommonBehavior([
      createBehavior({ type: 'paste', text: textInputDraft }),
      createBehavior({ type: 'delay', ms: 30 }),
      createBehavior({ type: 'key', key: 'Enter' }),
    ])
    setTextInputDraft(null)
    showBehaviorToast('已设置输入文本并回车')
  }

  const removeBehavior = (behaviorId: string) => {
    const current = profileStateRef.current.behaviors[selectedBehavior.buttonId]
    if (
      updateWorkflow(selectedBehavior.buttonId, {
        ...current,
        [selectedBehavior.trigger]: current[selectedBehavior.trigger].filter(behavior => behavior.id !== behaviorId),
      }) === false
    )
      return
    if (capturingBehaviorId === behaviorId) setCapturingBehaviorId(null)
    if (editingBehaviorId === behaviorId) setEditingBehaviorId(null)
  }

  const moveSelectedBehavior = (behaviorId: string, direction: -1 | 1) => {
    const list = behaviors[selectedBehavior.buttonId][selectedBehavior.trigger]
    const index = list.findIndex(behavior => behavior.id === behaviorId)
    if (index < 0) return
    updateBehaviorState(
      moveBehavior(behaviors, selectedBehavior.buttonId, selectedBehavior.trigger, index, index + direction),
    )
  }

  const updateBehavior = (behaviorId: string, update: (behavior: Behavior) => Behavior) => {
    updateSelectedBehaviorList(list => list.map(behavior => (behavior.id === behaviorId ? update(behavior) : behavior)))
  }

  const captureBehaviorKey = (behavior: Behavior, event: KeyboardEvent<HTMLElement>) => {
    const captured = formatCapturedKey(event)
    if (!captured) return
    event.preventDefault()
    updateBehavior(behavior.id, current =>
      current.type === 'key' || current.type === 'shortcut'
        ? { ...behaviorFromCapturedKey(captured, current.id), enabled: current.enabled }
        : current,
    )
    setCapturingBehaviorId(null)
    setEditingBehaviorId(null)
  }

  const captureDraftBehaviorKey = (behavior: Behavior, event: KeyboardEvent<HTMLElement>) => {
    const captured = formatCapturedKey(event)
    if (!captured) return
    event.preventDefault()
    commitDraftBehavior(behaviorFromCapturedKey(captured, behavior.id))
  }

  const addMouseApplication = (application: Application) => {
    const current = profileStateRef.current
    const saved = snapshotDeviceProfiles(current.profiles, current.activeProfileIds, current.behaviors)
    const added = addMouseApplicationForEditing(
      saved,
      application.id,
      mouseGlobalProfileRef.current,
      mouseApplicationProfileSwitching,
    )
    profileStateRef.current = { ...current, profiles: added.profiles }
    setProfiles(added.profiles)
    setMouseEditingApplicationId(application.id)
    setMouseApplicationProfileSwitching(added.autoSwitching)
    switchMappingProfile(added.profileId)
  }

  const selectMouseApplication = (applicationId: string) => {
    if (!applicationId) {
      setMouseEditingApplicationId('')
      switchMappingProfile(mouseGlobalProfileRef.current)
      return
    }
    const current = profileStateRef.current
    const bound = mouseApplicationProfile(current.profiles, applicationId)
    if (bound) {
      setMouseEditingApplicationId(applicationId)
      switchMappingProfile(bound.id)
      return
    }
    const application = [
      foregroundApplications.current,
      ...foregroundApplications.recent.map(entry => entry.application),
    ].find(item => item?.id === applicationId)
    if (!application) return
    addMouseApplication(application)
  }

  const switchMouseProfile = (id: string) => {
    const target = profileStateRef.current.profiles.find(profile => profile.id === id)
    if (!target?.quick) {
      if (mouseEditingApplicationId) {
        const nextProfiles = bindMouseApplication(profileStateRef.current.profiles, mouseEditingApplicationId, id)
        profileStateRef.current = { ...profileStateRef.current, profiles: nextProfiles }
        setProfiles(nextProfiles)
      } else {
        mouseGlobalProfileRef.current = id
        setMouseGlobalProfileId(id)
      }
    }
    switchMappingProfile(id)
  }

  const removeMouseApplication = () => {
    if (!mouseEditingApplicationId) return
    const nextProfiles = bindMouseApplication(profileStateRef.current.profiles, mouseEditingApplicationId, null)
    profileStateRef.current = { ...profileStateRef.current, profiles: nextProfiles }
    setProfiles(nextProfiles)
    setMouseEditingApplicationId('')
    switchMappingProfile(mouseGlobalProfileRef.current)
  }

  const activeMappingProfile = deviceProfiles.find(profile => profile.id === activeProfileId) ?? deviceProfiles[0]
  const isEditingQuickMappingProfile = Boolean(activeMappingProfile?.quick)
  const permanentMappingProfileId = isMouse
    ? (mouseApplicationProfile(profiles, mouseEditingApplicationId)?.id ?? mouseGlobalProfileId)
    : permanentProfileIds[selectedDeviceId]
  const permanentMappingProfile =
    deviceProfiles.find(profile => profile.id === permanentMappingProfileId && !profile.quick) ??
    deviceProfiles.find(profile => !profile.quick) ??
    deviceProfiles[0]

  const countDeviceConfiguredInputs = (map: BehaviorMap, deviceId: DeviceId, quick?: boolean) => {
    const dev = devices.find(item => item.id === deviceId)
    if (!dev) return 0
    return dev.inputIds.filter(inputId => {
      const seq = map[inputId]
      return Boolean(
        seq &&
        (seq.click.some(b => b.enabled) ||
          (!quick && (seq.doubleClick.some(b => b.enabled) || seq.longPress.some(b => b.enabled)))),
      )
    }).length
  }

  const findDeviceQuickTrigger = (targetProfileId: string): { inputId: InputId; trigger: TriggerType } | null => {
    const saved = snapshotDeviceProfiles(profiles, activeProfileIds, behaviors)
    for (const candidate of saved) {
      if (candidate.deviceId !== selectedDeviceId || candidate.quick || candidate.id === targetProfileId) continue
      for (const inputId of selectedDevice.inputIds) {
        const seq = candidate.behaviors[inputId]
        for (const trigger of ['click', 'doubleClick', 'longPress'] as const) {
          if (seq[trigger].some(b => b.enabled && b.type === 'quickOverlay' && b.profileId === targetProfileId)) {
            return { inputId, trigger }
          }
        }
      }
    }
    return null
  }

  const bindDeviceQuickTrigger = (quickProfileId: string, nextInputId: InputId | '', nextTrigger: TriggerType) => {
    const targetId = permanentMappingProfile?.id
    if (!targetId) return
    const current = profileStateRef.current
    const saved = snapshotDeviceProfiles(current.profiles, current.activeProfileIds, current.behaviors)
    const nextProfiles = saved.map(candidate => {
      if (candidate.deviceId !== selectedDeviceId || candidate.quick || candidate.id === quickProfileId)
        return candidate
      const updatedBehaviors = { ...candidate.behaviors }
      let changed = false
      for (const id of selectedDevice.inputIds) {
        const seq = updatedBehaviors[id]
        if (!seq) continue
        const nextSeq = {
          click: seq.click.filter(b => !(b.type === 'quickOverlay' && b.profileId === quickProfileId)),
          doubleClick: seq.doubleClick.filter(b => !(b.type === 'quickOverlay' && b.profileId === quickProfileId)),
          longPress: seq.longPress.filter(b => !(b.type === 'quickOverlay' && b.profileId === quickProfileId)),
        }
        if (
          nextSeq.click.length !== seq.click.length ||
          nextSeq.doubleClick.length !== seq.doubleClick.length ||
          nextSeq.longPress.length !== seq.longPress.length
        ) {
          updatedBehaviors[id] = nextSeq
          changed = true
        }
      }
      if (nextInputId && candidate.id === targetId) {
        const seq = updatedBehaviors[nextInputId] ?? { click: [], doubleClick: [], longPress: [] }
        updatedBehaviors[nextInputId] = {
          ...seq,
          [nextTrigger]: [createBehavior({ type: 'quickOverlay', profileId: quickProfileId })],
        }
        changed = true
      }
      return changed ? { ...candidate, behaviors: updatedBehaviors } : candidate
    })
    const activeProfileAfter = nextProfiles.find(item => item.id === current.activeProfileIds[selectedDeviceId])
    const nextBehaviors = activeProfileAfter
      ? mergeDeviceBehaviors(current.behaviors, selectedDeviceId, activeProfileAfter.behaviors)
      : current.behaviors
    profileStateRef.current = { ...current, profiles: nextProfiles, behaviors: nextBehaviors }
    setProfiles(nextProfiles)
    if (activeProfileAfter && current.activeProfileIds[selectedDeviceId] === targetId) {
      dispatchBehaviorHistory({ type: 'replace', present: nextBehaviors })
    }
    setAutoSaveState('saving')
    if (!nextInputId) {
      showBehaviorToast('已解除快捷交互窗唤起按键')
      return
    }
    const label = (isMouse ? mouseInputs : editableButtons).find(item => item.id === nextInputId)?.label ?? nextInputId
    showBehaviorToast(`已绑定「${label}」唤起快捷交互窗`)
  }

  const previewDeviceQuickProfile = (targetProfileId: string, explicitTriggerInput?: string) => {
    const saved = snapshotDeviceProfiles(profiles, activeProfileIds, behaviors)
    const target = saved.find(item => item.id === targetProfileId)
    if (!target) return
    const triggerInput = explicitTriggerInput ?? findDeviceQuickTrigger(target.id)?.inputId ?? ''
    if (!nativeRuntime) {
      setToast('桌面应用中可打开顶层快捷交互窗预览', 2000)
      return
    }
    const scoped: Record<string, TriggerBehaviors> = {}
    for (const inputId of selectedDevice.inputIds) {
      const seq = target.behaviors[inputId]
      if (seq && (seq.click.length > 0 || seq.doubleClick.length > 0 || seq.longPress.length > 0)) {
        scoped[inputId] = seq
      }
    }
    void invoke('preview_quick_overlay', {
      sourceId: isMouse ? 'mouse' : `legacy-${selectedDeviceId}`,
      deviceKind: selectedDeviceId,
      deviceName: isMouse ? '系统鼠标' : selectedDevice.name,
      profileId: target.id,
      profileName: target.name,
      triggerInput,
      behaviors: scoped,
      promptMode: Boolean(target.quick && target.promptMode),
    }).catch(() => {
      setToast('无法打开快捷交互窗预览', 2000)
    })
  }

  const previewDeviceClipboardOverlay = (triggerInputId: string, action: ClipboardOverlayAction = 'paste') => {
    if (!nativeRuntime) {
      setToast('桌面应用中可打开剪贴板浮窗预览', 2000)
      return
    }
    void invoke('preview_clipboard_overlay', {
      sourceId: isMouse ? 'mouse' : `legacy-${selectedDeviceId}`,
      deviceKind: selectedDeviceId,
      deviceName: isMouse ? '系统鼠标' : selectedDevice.name,
      triggerInput: triggerInputId,
      action,
    }).catch(() => {
      setToast('无法打开剪贴板浮窗预览', 2000)
    })
  }

  const quickOverlayActionsRef = useRef({
    createQuickMappingProfileInline,
    previewDeviceQuickProfile,
    previewDeviceClipboardOverlay,
  })
  quickOverlayActionsRef.current = {
    createQuickMappingProfileInline,
    previewDeviceQuickProfile,
    previewDeviceClipboardOverlay,
  }

  const mappingQuickOverlayContext: QuickOverlayEditorContext = useMemo(
    () => ({
      currentProfileId: activeProfileId,
      profiles: snapshotDeviceProfiles(profiles, activeProfileIds, behaviors)
        .filter(item => item.deviceId === selectedDeviceId)
        .map(item => ({
          id: item.id,
          name: item.name,
          quick: item.quick,
          promptMode: item.promptMode,
          configuredCount: countDeviceConfiguredInputs(item.behaviors, selectedDeviceId, item.quick),
        })),
      onCreateQuickProfile: name => quickOverlayActionsRef.current.createQuickMappingProfileInline(name),
      onEditProfile: setQuickProfileEditRequest,
      onPreviewProfile: (targetId, triggerInputId) =>
        quickOverlayActionsRef.current.previewDeviceQuickProfile(targetId, triggerInputId),
      onPreviewClipboard: (triggerInputId, action) =>
        quickOverlayActionsRef.current.previewDeviceClipboardOverlay(triggerInputId, action),
    }),
    [activeProfileId, activeProfileIds, behaviors, profiles, selectedDeviceId],
  )

  const mappingInputWarnings = useMemo(
    () => inspectBehaviorMapWarnings(behaviors, selectedDevice.inputIds, new Set(deviceProfiles.map(item => item.id))),
    [behaviors, deviceProfiles, selectedDevice.inputIds],
  )

  const editingBehavior = editingBehaviorId
    ? (behaviors[selectedBehavior.buttonId][selectedBehavior.trigger].find(
        behavior => behavior.id === editingBehaviorId,
      ) ?? null)
    : null
  const selectedButton =
    [...editableButtons, ...mouseInputs].find(button => button.id === selectedBehavior.buttonId) ?? editableButtons[0]

  const pendingProfileSwitchTargets = useMemo(
    () =>
      pendingProfileSwitch
        ? profileSwitchTargets(
            { profiles, activeProfileIds, behaviors },
            pendingProfileSwitch.inputId,
            pendingProfileSwitch.trigger,
          )
        : [],
    [activeProfileIds, behaviors, pendingProfileSwitch, profiles],
  )

  const pendingProfileSwitchDeletionTargets = useMemo(
    () =>
      pendingProfileSwitchDeletion
        ? pendingProfileSwitchDeletion.triggers.map(trigger => ({
            trigger,
            profiles: profileSwitchTargets(
              { profiles, activeProfileIds, behaviors },
              pendingProfileSwitchDeletion.inputId,
              trigger,
            ).filter(profile => profile.behaviors.some(behavior => behavior.type === 'switchProfile')),
          }))
        : [],
    [activeProfileIds, behaviors, pendingProfileSwitchDeletion, profiles],
  )

  return {
    selectedDeviceId,
    setSelectedDeviceId,
    selectedDevice,
    editableButtons,
    isMouse,
    activeId,
    profiles,
    setProfiles,
    activeProfileId,
    activeProfileIds,
    setActiveProfileIds,
    deviceProfiles,
    runtimeMouseProfileId,
    behaviors,
    dispatchBehaviorHistory,
    profileStateRef,
    mouseGlobalProfileRef,
    inputSettingsRef,
    syncInputSettings,
    canUndoBehavior,
    canRedoBehavior,
    enabled,
    setEnabled,
    cmiotA15RecordingMode,
    setCmiotA15RecordingMode,
    mouseEnabled,
    setMouseEnabled,
    mouseIgnoreScrollAcceleration,
    setMouseIgnoreScrollAcceleration,
    mouseScrollSensitivity,
    setMouseScrollSensitivity,
    mouseVerticalScrollIntervalMs,
    setMouseVerticalScrollIntervalMs,
    mouseEdgeWidth,
    setMouseEdgeWidth,
    mouseHorizontalScrollIntervalMs,
    setMouseHorizontalScrollIntervalMs,
    mouseKeyHoldMs,
    setMouseKeyHoldMs,
    showRecordingOverlay,
    setShowRecordingOverlay,
    showRemoteKeyGrid,
    setShowRemoteKeyGrid,
    showMouseKeyGrid,
    setShowMouseKeyGrid,
    theme,
    setTheme,
    mouseGlobalProfileId,
    setMouseGlobalProfileId,
    mouseApplicationProfileSwitching,
    setMouseApplicationProfileSwitching,
    mouseEditingApplicationId,
    autoSaveState,
    setAutoSaveState,
    setApplyRetry,
    selectedBehavior,
    capturingBehaviorId,
    setCapturingBehaviorId,
    editingBehaviorId,
    setEditingBehaviorId,
    editingBehavior,
    selectedButton,
    draftBehavior,
    setDraftBehavior,
    textInputDraft,
    setTextInputDraft,
    sequencePasteOpen,
    setSequencePasteOpen,
    behaviorEditorAttention,
    pendingProfileSwitch,
    setPendingProfileSwitch,
    pendingProfileSwitchTargets,
    confirmPendingProfileSwitch,
    pendingProfileSwitchDeletion,
    setPendingProfileSwitchDeletion,
    pendingProfileSwitchDeletionTargets,
    confirmPendingProfileSwitchDeletion,
    activeMappingProfile,
    isEditingQuickMappingProfile,
    permanentMappingProfile,
    mappingQuickOverlayContext,
    mappingInputWarnings,
    switchMappingProfile,
    activateNewProfile,
    createMappingProfileFromScratch,
    createQuickMappingProfileFromToolbar,
    duplicateMappingProfile,
    toggleQuickMappingPromptMode,
    renameMappingProfile,
    deleteMappingProfile,
    requestProfileSwitch,
    updateWorkflow,
    resetMappings,
    returnToSelectedMapping,
    selectBehaviorTarget,
    clearBehaviorEditingState,
    undoBehaviorChange,
    redoBehaviorChange,
    replaceWithCommonBehavior,
    copySelectedSequence,
    beginBehaviorDraft,
    applyCommonBehavior,
    commitDraftBehavior,
    commitTextInputPreset,
    removeBehavior,
    moveSelectedBehavior,
    updateBehavior,
    captureBehaviorKey,
    captureDraftBehaviorKey,
    addMouseApplication,
    selectMouseApplication,
    switchMouseProfile,
    removeMouseApplication,
    findDeviceQuickTrigger,
    bindDeviceQuickTrigger,
  }
}

export type MouseProfilesController = ReturnType<typeof useMouseProfiles>
