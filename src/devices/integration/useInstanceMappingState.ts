import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import type { Platform } from '../../appTypes'
import {
  inspectBehaviorMapWarnings,
  sanitizeProfileBehaviors,
  triggerTypes,
  type ClipboardOverlayAction,
  type SwitchProfileBehavior,
  type TriggerBehaviors,
  type TriggerType,
} from '../../behaviorModel'
import { recordLibraryAdditions } from '../../cloud/libraryUsage'
import type { QuickOverlayEditorContext } from '../../components/BehaviorEditor'
import { removedProfileSwitchTriggers } from '../../profileNavigation'
import { clonePresetBehaviors, materializePresetToProfile, type DevicePresetOption } from '../bundledPresets.ts'
import type { DeviceSupportPackage } from '../types.ts'
import { setApplicationProfile } from './applicationProfiles'
import {
  addQuickInstanceProfile,
  applyInstanceProfileSwitch,
  createInstanceBehaviorHistory,
  deleteInstanceProfile,
  findQuickOverlayTriggerBinding,
  instanceBehaviorHistoryReducer,
  mergeEditedProfileBehaviors,
  profileBehaviorsSignature,
  removeInstanceProfileSwitch,
  replaceInstanceProfileBehaviors,
  type InstanceBehaviorHistory,
  type InstanceBehaviorHistoryAction,
  type InstanceProfileBehaviors,
} from './instanceProfiles'
import { emptyTriggers, type DeviceInstance } from './model'
import type { DeviceController } from './useDeviceInstances'

export function countConfiguredInputs(behaviors: InstanceProfileBehaviors, quick?: boolean): number {
  return Object.values(behaviors).filter(sequences =>
    (quick ? (['click'] as const) : triggerTypes).some(
      trigger => (sequences?.[trigger]?.filter(step => step.enabled).length ?? 0) > 0,
    ),
  ).length
}

export type PendingProfileSwitch = {
  inputId: string
  trigger: TriggerType
  behavior: SwitchProfileBehavior
  additionItemId?: string
}

export type PendingProfileSwitchDeletion = {
  profileId: string
  inputId: string
  triggers: TriggerType[]
  sequences: TriggerBehaviors
}

export type UseInstanceMappingStateOptions = {
  instance: DeviceInstance
  pkg: DeviceSupportPackage
  controller: DeviceController
  native: boolean
  platform: Platform
  selected: string
  isScreenSelected: boolean
  settingsOpen: boolean
  status?: DeviceController['snapshot']['runtime'][string]
  applicationProfile?: NonNullable<DeviceInstance['applicationProfiles']>[number]
  profile: DeviceInstance['profiles'][number]
  editingQuickProfileId: string | null
  setEditingQuickProfileId: (id: string | null) => void
  setPresetDialogOpen: (open: boolean) => void
  update: (change: (item: DeviceInstance) => DeviceInstance) => void | Promise<unknown>
  onToast?: (message: string) => void
}

function formatSaveError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function useInstanceMappingState({
  instance,
  pkg,
  controller,
  native,
  selected,
  isScreenSelected,
  settingsOpen,
  status,
  applicationProfile,
  profile,
  editingQuickProfileId,
  setEditingQuickProfileId,
  setPresetDialogOpen,
  update,
  onToast,
}: UseInstanceMappingStateOptions) {
  const [pendingSwitch, setPendingSwitch] = useState<PendingProfileSwitch | null>(null)
  const [pendingDeletion, setPendingDeletion] = useState<PendingProfileSwitchDeletion | null>(null)
  const [input, setInput] = useState<{ pressed: string[]; values: Record<string, number> }>({ pressed: [], values: {} })

  useEffect(() => {
    if (!native) return
    let alive = true
    const listener = listen<{ instanceId: string; pressed: string[]; values: Record<string, number> }>(
      'axonkey-device-input',
      event => {
        if (alive && event.payload.instanceId === instance.id) setInput(event.payload)
      },
    )
    return () => {
      alive = false
      void listener.then(unlisten => unlisten())
    }
  }, [native, instance.id])

  useEffect(() => {
    setInput({ pressed: [], values: {} })
  }, [instance.enabled, profile.id, status?.state])

  const validProfileIds = useMemo(() => new Set(instance.profiles.map(item => item.id)), [instance.profiles])
  const sanitizedProfiles = useMemo(
    () => new Map(instance.profiles.map(item => [item.id, sanitizeProfileBehaviors(item.behaviors, validProfileIds)])),
    [instance.profiles, validProfileIds],
  )
  const currentSanitized = useMemo(
    () => sanitizedProfiles.get(profile.id) ?? sanitizeProfileBehaviors(profile.behaviors, validProfileIds),
    [profile.behaviors, profile.id, sanitizedProfiles, validProfileIds],
  )
  const [cleanedInputs, setCleanedInputs] = useState<string[]>([])
  const cleanedInputsRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    cleanedInputsRef.current = new Set()
    setCleanedInputs([])
  }, [instance.id, profile.id])

  const [history, setHistory] = useState(() => createInstanceBehaviorHistory(profile.id, currentSanitized.behaviors))
  const historyRef = useRef(history)
  historyRef.current = history
  const pendingSavesRef = useRef(0)
  const saveSeqRef = useRef(0)
  const expectedSaveRef = useRef<{
    profileId: string
    signature: string
    baseRevision: number
    minRevision: number | null
  } | null>(null)
  const snapshotRevisionRef = useRef(controller.snapshot.store.revision)
  snapshotRevisionRef.current = controller.snapshot.store.revision

  const applyHistoryAction = useCallback((action: InstanceBehaviorHistoryAction) => {
    const current = historyRef.current
    const next = instanceBehaviorHistoryReducer(current, action)
    if (next === current) return null
    historyRef.current = next
    setHistory(next)
    return next
  }, [])

  useEffect(() => {
    if (profile.id !== historyRef.current.profileId) {
      expectedSaveRef.current = null
      applyHistoryAction({ type: 'replace', profileId: profile.id, present: currentSanitized.behaviors })
      return
    }
    if (pendingSavesRef.current > 0) return
    const expected = expectedSaveRef.current
    if (expected && expected.profileId === profile.id) {
      const incomingSig = profileBehaviorsSignature(currentSanitized.behaviors)
      if (incomingSig === expected.signature) {
        expectedSaveRef.current = null
        return
      }
      const revision = controller.snapshot.store.revision
      if (
        (expected.minRevision !== null && revision < expected.minRevision) ||
        (expected.minRevision === null && revision <= expected.baseRevision)
      ) {
        return
      }
      expectedSaveRef.current = null
    }
    applyHistoryAction({ type: 'sync', profileId: profile.id, present: currentSanitized.behaviors })
  }, [applyHistoryAction, controller.snapshot.store.revision, currentSanitized.behaviors, profile.id])

  const saveProfileBehaviors = useCallback(
    (
      profileId: string,
      behaviors: InstanceProfileBehaviors,
      options?: {
        previousHistory?: InstanceBehaviorHistory
        onSuccess?: () => void
        onRollback?: () => void
        errorPrefix?: string
      },
    ) => {
      const seq = ++saveSeqRef.current
      const expected = {
        profileId,
        signature: profileBehaviorsSignature(behaviors),
        baseRevision: snapshotRevisionRef.current,
        minRevision: null as number | null,
      }
      expectedSaveRef.current = expected
      pendingSavesRef.current += 1
      void controller
        .update(instance.id, item => {
          const target = item.profiles.find(p => p.id === profileId)
          const ids = new Set(item.profiles.map(p => p.id))
          const sanitizedTarget = sanitizeProfileBehaviors(target?.behaviors, ids)
          const merged = mergeEditedProfileBehaviors(
            target?.behaviors,
            sanitizedTarget.behaviors,
            behaviors,
            sanitizedTarget.droppedInputIds,
            cleanedInputsRef.current,
          )
          return replaceInstanceProfileBehaviors(item, profileId, merged)
        })
        .then(savedSnap => {
          if (expectedSaveRef.current === expected && typeof savedSnap?.store?.revision === 'number') {
            expected.minRevision = savedSnap.store.revision
          }
          options?.onSuccess?.()
        })
        .catch(error => {
          if (saveSeqRef.current === seq) {
            if (expectedSaveRef.current === expected) expectedSaveRef.current = null
            if (options?.previousHistory && historyRef.current.profileId === profileId) {
              historyRef.current = options.previousHistory
              setHistory(options.previousHistory)
            }
            options?.onRollback?.()
          }
          onToast?.(`${options?.errorPrefix ?? '保存行为更改失败'}：${formatSaveError(error)}`)
        })
        .finally(() => {
          pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1)
        })
    },
    [controller, instance.id, onToast],
  )

  const applyPresetAsNew = (preset: DevicePresetOption) => {
    const nextProfile = materializePresetToProfile(preset, {
      existingNames: instance.profiles.map(item => item.name),
    })
    setPresetDialogOpen(false)
    pendingSavesRef.current += 1
    void controller
      .update(instance.id, item => {
        const added = { ...item, profiles: [...item.profiles, nextProfile] }
        if (nextProfile.quick) return added
        return applicationProfile
          ? setApplicationProfile(added, applicationProfile.application, nextProfile.id)
          : { ...added, activeProfileId: nextProfile.id }
      })
      .then(() => {
        if (nextProfile.quick) {
          setEditingQuickProfileId(nextProfile.id)
        } else {
          setEditingQuickProfileId(null)
        }
        onToast?.(`已复制预制配置「${nextProfile.name}」`)
      })
      .catch(error => {
        onToast?.(`复制预制配置失败：${formatSaveError(error)}`)
      })
      .finally(() => {
        pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1)
      })
  }

  const applyPresetToCurrent = (preset: DevicePresetOption) => {
    const freshBehaviors = clonePresetBehaviors(preset.behaviors, true)
    const targetProfileId = profile.id
    const previousHistory = historyRef.current
    const seq = ++saveSeqRef.current
    const expected = {
      profileId: targetProfileId,
      signature: profileBehaviorsSignature(freshBehaviors),
      baseRevision: snapshotRevisionRef.current,
      minRevision: null as number | null,
    }
    expectedSaveRef.current = expected
    setPresetDialogOpen(false)
    applyHistoryAction({ type: 'replace', profileId: targetProfileId, present: freshBehaviors })
    pendingSavesRef.current += 1
    void controller
      .update(instance.id, item => {
        const replaced = replaceInstanceProfileBehaviors(item, targetProfileId, freshBehaviors)
        if (!preset.display && !preset.mobileDeck) return replaced
        return {
          ...replaced,
          profiles: replaced.profiles.map(entry =>
            entry.id === targetProfileId
              ? {
                  ...entry,
                  ...(preset.display ? { display: { ...preset.display } } : {}),
                  ...(preset.mobileDeck ? { mobileDeck: structuredClone(preset.mobileDeck) } : {}),
                }
              : entry,
          ),
        }
      })
      .then(savedSnap => {
        if (expectedSaveRef.current === expected && typeof savedSnap?.store?.revision === 'number') {
          expected.minRevision = savedSnap.store.revision
        }
        onToast?.(`已套用预制配置「${preset.name}」`)
      })
      .catch(error => {
        if (saveSeqRef.current === seq) {
          if (expectedSaveRef.current === expected) expectedSaveRef.current = null
          if (historyRef.current.profileId === targetProfileId) {
            historyRef.current = previousHistory
            setHistory(previousHistory)
          }
        }
        onToast?.(`套用预制配置失败：${formatSaveError(error)}`)
      })
      .finally(() => {
        pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1)
      })
  }

  const activeBehaviors = history.profileId === profile.id ? history.present : currentSanitized.behaviors

  const inputWarnings = useMemo(() => {
    const cleanedSet = new Set(cleanedInputs)
    const warnings = inspectBehaviorMapWarnings(
      activeBehaviors,
      pkg.inputs.map(item => item.id),
      validProfileIds,
    )
    const appendWarning = (inputId: string, reason: string) => {
      if (!warnings[inputId]) warnings[inputId] = reason
      else if (!warnings[inputId].includes(reason)) warnings[inputId] = `${warnings[inputId]}；${reason}`
    }
    const isUnchangedFromDisk = (inputId: string) =>
      !cleanedSet.has(inputId) &&
      JSON.stringify(activeBehaviors[inputId] ?? emptyTriggers()) ===
        JSON.stringify(currentSanitized.behaviors[inputId] ?? emptyTriggers())

    for (const [inputId, reason] of Object.entries(currentSanitized.warnings)) {
      if (isUnchangedFromDisk(inputId)) appendWarning(inputId, reason)
    }
    const runtimeProfileErrors = status?.mappingErrors?.[profile.id]
    if (runtimeProfileErrors) {
      for (const [inputId, reason] of Object.entries(runtimeProfileErrors)) {
        if (isUnchangedFromDisk(inputId)) appendWarning(inputId, reason)
      }
    }
    return warnings
  }, [
    activeBehaviors,
    cleanedInputs,
    currentSanitized.behaviors,
    currentSanitized.warnings,
    pkg.inputs,
    profile.id,
    status?.mappingErrors,
    validProfileIds,
  ])

  const selectedHasDroppedItems =
    currentSanitized.droppedInputIds.has(selected) &&
    !cleanedInputs.includes(selected) &&
    JSON.stringify(activeBehaviors[selected] ?? emptyTriggers()) ===
      JSON.stringify(currentSanitized.behaviors[selected] ?? emptyTriggers())

  const canUndo = history.profileId === profile.id && history.past.length > 0
  const canRedo = history.profileId === profile.id && history.future.length > 0

  const cleanInvalidInput = useCallback(
    (inputId: string) => {
      const previousCleaned = new Set(cleanedInputsRef.current)
      cleanedInputsRef.current.add(inputId)
      setCleanedInputs(prev => (prev.includes(inputId) ? prev : [...prev, inputId]))
      saveProfileBehaviors(profile.id, activeBehaviors, {
        onSuccess: () => onToast?.('已清理无效映射项'),
        onRollback: () => {
          cleanedInputsRef.current = previousCleaned
          setCleanedInputs([...previousCleaned])
        },
        errorPrefix: '清理无效映射项失败',
      })
    },
    [activeBehaviors, onToast, profile.id, saveProfileBehaviors],
  )

  const undoBehaviorChange = useCallback(() => {
    if (historyRef.current.profileId !== profile.id) return
    const previousHistory = historyRef.current
    const next = applyHistoryAction({ type: 'undo' })
    if (!next) return
    saveProfileBehaviors(profile.id, next.present, {
      previousHistory,
      onSuccess: () => onToast?.('已撤销行为更改'),
      errorPrefix: '撤销行为更改失败',
    })
  }, [applyHistoryAction, onToast, profile.id, saveProfileBehaviors])

  const redoBehaviorChange = useCallback(() => {
    if (historyRef.current.profileId !== profile.id) return
    const previousHistory = historyRef.current
    const next = applyHistoryAction({ type: 'redo' })
    if (!next) return
    saveProfileBehaviors(profile.id, next.present, {
      previousHistory,
      onSuccess: () => onToast?.('已重做行为更改'),
      errorPrefix: '重做行为更改失败',
    })
  }, [applyHistoryAction, onToast, profile.id, saveProfileBehaviors])

  const changeSequence = (id: string, sequences: TriggerBehaviors) => {
    if (historyRef.current.profileId !== profile.id) {
      const replaced = createInstanceBehaviorHistory(profile.id, currentSanitized.behaviors)
      historyRef.current = replaced
      setHistory(replaced)
    }
    const triggers = profile.quick
      ? []
      : removedProfileSwitchTriggers(historyRef.current.present[id] ?? emptyTriggers(), sequences)
    if (triggers.length) {
      setPendingDeletion({ profileId: profile.id, inputId: id, triggers, sequences })
      return false
    }
    const previousHistory = historyRef.current
    const next = applyHistoryAction({ type: 'change', inputId: id, sequences })
    if (!next) return
    saveProfileBehaviors(profile.id, next.present, {
      previousHistory,
      errorPrefix: '保存行为更改失败',
    })
  }

  const renameProfile = (name: string) =>
    update(item => ({ ...item, profiles: item.profiles.map(p => (p.id === profile.id ? { ...p, name } : p)) }))

  const toggleQuickPromptMode = (promptMode: boolean) =>
    update(item => ({
      ...item,
      profiles: item.profiles.map(p => {
        if (p.id !== profile.id || !p.quick) return p
        if (promptMode) return { ...p, promptMode: true }
        const { promptMode: _removed, ...rest } = p
        return rest
      }),
    }))

  const deleteProfile = () => {
    if (editingQuickProfileId === profile.id) setEditingQuickProfileId(null)
    update(item => deleteInstanceProfile(item, profile.id))
  }

  const previewQuickProfile = useCallback(
    (targetProfileId: string, explicitTriggerInput?: string) => {
      const target = instance.profiles.find(item => item.id === targetProfileId)
      if (!target) return
      const behaviorsForPreview =
        target.id === profile.id ? activeBehaviors : (sanitizedProfiles.get(target.id)?.behaviors ?? {})
      const triggerInput = explicitTriggerInput ?? findQuickOverlayTriggerBinding(instance, target.id)?.inputId ?? ''
      if (!native) {
        onToast?.('桌面应用中可打开顶层快捷交互窗预览')
        return
      }
      void invoke('preview_quick_overlay', {
        sourceId: instance.id,
        deviceKind: instance.kind,
        deviceName: instance.name,
        profileId: target.id,
        profileName: target.name,
        triggerInput,
        behaviors: behaviorsForPreview,
        promptMode: Boolean(target.quick && target.promptMode),
      }).catch(() => {
        onToast?.('无法打开快捷交互窗预览')
      })
    },
    [activeBehaviors, instance, native, onToast, profile.id, sanitizedProfiles],
  )

  const previewClipboardOverlay = useCallback(
    (triggerInputId: string, action: ClipboardOverlayAction = 'paste') => {
      if (!native) {
        onToast?.('桌面应用中可打开剪贴板浮窗预览')
        return
      }
      void invoke('preview_clipboard_overlay', {
        sourceId: instance.id,
        deviceKind: instance.kind,
        deviceName: instance.name,
        triggerInput: triggerInputId,
        action,
      }).catch(() => {
        onToast?.('无法打开剪贴板浮窗预览')
      })
    },
    [instance.id, instance.kind, instance.name, native, onToast],
  )

  const createQuickProfile = useCallback(
    async (name?: string, sourceProfileId?: string) => {
      let createdId: string | null = null
      await controller.update(instance.id, item => {
        const result = addQuickInstanceProfile(item, name, sourceProfileId)
        createdId = result.profileId
        return result.instance
      })
      return createdId
    },
    [controller, instance.id],
  )

  const quickOverlayContext = useMemo<QuickOverlayEditorContext>(
    () => ({
      currentProfileId: profile.id,
      profiles: instance.profiles.map(item => ({
        id: item.id,
        name: item.name,
        quick: item.quick,
        promptMode: item.promptMode,
        configuredCount: countConfiguredInputs(
          item.id === profile.id ? activeBehaviors : (sanitizedProfiles.get(item.id)?.behaviors ?? {}),
          item.quick,
        ),
      })),
      onCreateQuickProfile: createQuickProfile,
      onEditProfile: targetId => setEditingQuickProfileId(targetId),
      onPreviewProfile: (targetId, triggerInputId) => previewQuickProfile(targetId, triggerInputId),
      onPreviewClipboard: (triggerInputId, action) => previewClipboardOverlay(triggerInputId, action),
    }),
    [
      activeBehaviors,
      createQuickProfile,
      instance.profiles,
      previewClipboardOverlay,
      previewQuickProfile,
      profile.id,
      sanitizedProfiles,
      setEditingQuickProfileId,
    ],
  )

  const confirmPendingSwitch = (behavior: SwitchProfileBehavior) => {
    if (!pendingSwitch) return
    const targetSwitch = pendingSwitch
    const targetProfileId = profile.id
    const baseRevision = snapshotRevisionRef.current
    pendingSavesRef.current += 1
    let nextProfileBehaviors: InstanceProfileBehaviors | undefined
    void controller
      .update(instance.id, item => {
        const updated = applyInstanceProfileSwitch(item, targetSwitch.inputId, targetSwitch.trigger, behavior)
        nextProfileBehaviors = updated.profiles.find(p => p.id === targetProfileId)?.behaviors
        return updated
      })
      .then(savedSnap => {
        if (nextProfileBehaviors && historyRef.current.profileId === targetProfileId) {
          expectedSaveRef.current = {
            profileId: targetProfileId,
            signature: profileBehaviorsSignature(nextProfileBehaviors),
            baseRevision,
            minRevision: typeof savedSnap?.store?.revision === 'number' ? savedSnap.store.revision : null,
          }
          applyHistoryAction({ type: 'replace', profileId: targetProfileId, present: nextProfileBehaviors })
        }
        if (targetSwitch.additionItemId && behavior.enabled) recordLibraryAdditions([targetSwitch.additionItemId])
        onToast?.('已应用到此设备的所有配置文件')
      })
      .catch(error => {
        onToast?.(`应用切换配置文件失败：${formatSaveError(error)}`)
      })
      .finally(() => {
        pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1)
      })
    setPendingSwitch(null)
  }

  const confirmPendingDeletion = () => {
    if (!pendingDeletion) return
    const targetDeletion = pendingDeletion
    const baseRevision = snapshotRevisionRef.current
    pendingSavesRef.current += 1
    let nextProfileBehaviors: InstanceProfileBehaviors | undefined
    void controller
      .update(instance.id, item => {
        const updated = removeInstanceProfileSwitch(
          item,
          targetDeletion.profileId,
          targetDeletion.inputId,
          targetDeletion.triggers,
          targetDeletion.sequences,
        )
        nextProfileBehaviors = updated.profiles.find(p => p.id === targetDeletion.profileId)?.behaviors
        return updated
      })
      .then(savedSnap => {
        if (nextProfileBehaviors && historyRef.current.profileId === targetDeletion.profileId) {
          expectedSaveRef.current = {
            profileId: targetDeletion.profileId,
            signature: profileBehaviorsSignature(nextProfileBehaviors),
            baseRevision,
            minRevision: typeof savedSnap?.store?.revision === 'number' ? savedSnap.store.revision : null,
          }
          applyHistoryAction({
            type: 'replace',
            profileId: targetDeletion.profileId,
            present: nextProfileBehaviors,
          })
        }
        onToast?.('已同步删除切换配置文件行为')
      })
      .catch(error => {
        onToast?.(`删除切换配置文件行为失败：${formatSaveError(error)}`)
      })
      .finally(() => {
        pendingSavesRef.current = Math.max(0, pendingSavesRef.current - 1)
      })
    setPendingDeletion(null)
  }

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    if (!profile.quick && (settingsOpen || pendingSwitch || pendingDeletion || isScreenSelected)) return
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
      if (undo && canUndo) {
        event.preventDefault()
        undoBehaviorChange()
      } else if (redo && canRedo) {
        event.preventDefault()
        redoBehaviorChange()
      }
    }
    window.addEventListener('keydown', handleHistoryShortcut)
    return () => window.removeEventListener('keydown', handleHistoryShortcut)
  }, [
    canRedo,
    canUndo,
    isScreenSelected,
    pendingDeletion,
    profile.quick,
    pendingSwitch,
    redoBehaviorChange,
    settingsOpen,
    undoBehaviorChange,
  ])

  return {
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
  }
}
