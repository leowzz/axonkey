import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type MutableRefObject } from 'react'
import { invoke } from '@tauri-apps/api/core'
import appPackage from '../../package.json'
import {
  audioSettingsStorageKey,
  createMappingProfile,
  getStoredUiState,
  profilesStorageKey,
  settingsStorageKey,
  uiStateStorageKey,
  type StoredUiState,
} from '../appConfig'
import { appStorage, flushAppStorage, getAppStorageRevision } from '../appStorage'
import type { Platform } from '../appTypes'
import { createMappingExport, parseMappingImport, type ImportedMapping } from '../behaviorModel'
import {
  cloudExcludeHighRiskStorageKey,
  collectHighRiskBehaviorsFromMap,
  createCloudSnapshot,
  formatHighRiskBehaviorWarning,
  inspectBackupHighRiskBehaviors,
  prepareCloudRestore,
} from '../cloud/cloudData'
import { annotateSnapshot, cloudSource, saveProfileMetadata } from '../cloud/cloudMetadata'
import type { CatalogDeviceModel } from '../cloud/deviceModelCatalog'
import { useCloudSync } from '../cloud/useCloudSync'
import { useDeviceModelCatalog } from '../cloud/useDeviceModelCatalog'
import { useLibraryUsage } from '../cloud/libraryUsage'
import { createDataBackup, planBackupInstanceRestore, restoreBackupStorage, type ParsedBackup } from '../dataBackup'
import { composeActiveProfileBehaviors, snapshotDeviceProfiles } from '../deviceProfiles'
import type { DeviceId } from '../devices/index.ts'
import type { DeviceController } from '../devices/integration/useDeviceInstances'
import { clearLocalData } from '../localDataReset'
import { logError } from '../runtimeLogging'
import { parseSavedSequences, savedSequencesStorageKey } from '../savedSequences'
import { normalizeUniqueProfileName, type MouseProfilesController } from './useMouseProfiles'

export type PendingProfileImport = ImportedMapping & {
  deviceId: DeviceId
  fileName: string
  suggestedName: string
}

function mappingExportFilename(date = new Date(), profileName?: string) {
  const pad = (value: number) => String(value).padStart(2, '0')
  const timestamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  const slug =
    profileName
      ?.trim()
      .replace(/[^\w\u4e00-\u9fff-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'mapping'
  return `axonkey-profile-${slug}-${timestamp}.json`
}

export function useAppBackup({
  nativeRuntime,
  platform,
  platformReady,
  sidebarCollapsed,
  audioGain,
  stretchCompensation,
  deviceInstances,
  mouseProfiles,
  uiStateRef,
  catalogModelsRef,
  setToast,
  showBehaviorToast,
}: {
  nativeRuntime: boolean
  platform: Platform
  platformReady: boolean
  sidebarCollapsed: boolean
  audioGain: number
  stretchCompensation: boolean
  deviceInstances: DeviceController
  mouseProfiles: MouseProfilesController
  uiStateRef: MutableRefObject<StoredUiState>
  catalogModelsRef: MutableRefObject<ReadonlyMap<string, CatalogDeviceModel>>
  setToast: (message: string, durationMs?: number) => void
  showBehaviorToast: (message: string) => void
}) {
  const mappingFileInputRef = useRef<HTMLInputElement>(null)
  const [pendingProfileImport, setPendingProfileImport] = useState<PendingProfileImport | null>(null)
  const cloudMetadataInitialized = useRef(false)
  const cloudStateVersionRef = useRef(0)

  const {
    profiles,
    activeProfileId,
    activeProfileIds,
    behaviors,
    selectedDeviceId,
    isMouse,
    enabled,
    setEnabled,
    mouseEnabled,
    setMouseEnabled,
    cmiotA15RecordingMode,
    showRecordingOverlay,
    showRemoteKeyGrid,
    showMouseKeyGrid,
    mouseKeyHoldMs,
    mouseScrollSensitivity,
    mouseIgnoreScrollAcceleration,
    mouseVerticalScrollIntervalMs,
    mouseHorizontalScrollIntervalMs,
    mouseEdgeWidth,
    mouseApplicationProfileSwitching,
    profileStateRef,
    mouseGlobalProfileRef,
    activateNewProfile,
    clearBehaviorEditingState,
    setAutoSaveState,
  } = mouseProfiles

  const exportMappings = async () => {
    const activeProfile = profiles.find(profile => profile.id === activeProfileId)
    const serialized = JSON.stringify(
      createMappingExport(
        behaviors,
        isMouse ? mouseEnabled : enabled,
        undefined,
        activeProfile?.name,
        selectedDeviceId,
      ),
      null,
      2,
    )
    const filename = mappingExportFilename(new Date(), activeProfile?.name)

    if (nativeRuntime) {
      try {
        const path = await invoke<string | null>('save_mapping_file', {
          defaultFilename: filename,
          filterName: 'Axonkey 映射规则',
          content: serialized,
        })
        if (!path) return
        showBehaviorToast(`映射规则已保存：${path.split(/[\\/]/).pop() ?? filename}`)
      } catch (error) {
        logError('Failed to export mapping file', error)
        setToast(`导出失败：${String(error)}`, 3200)
      }
      return
    }

    const blob = new Blob([serialized], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 0)
    showBehaviorToast('映射规则已导出')
  }

  const buildBackup = (includeInstances: boolean) => {
    const current = profileStateRef.current
    const saved = snapshotDeviceProfiles(current.profiles, current.activeProfileIds, current.behaviors)
    const globalIds = { ...current.activeProfileIds, mouse: mouseGlobalProfileRef.current }
    return createDataBackup(
      {
        profiles: saved,
        activeProfileIds: globalIds,
        behaviors: composeActiveProfileBehaviors(saved, globalIds),
        applicationProfileSwitching: { mouse: mouseApplicationProfileSwitching },
        ...(includeInstances ? { instances: deviceInstances.snapshot.store.instances } : {}),
        savedSequences: parseSavedSequences(appStorage.getItem(savedSequencesStorageKey)),
        settings: {
          showRecordingOverlay,
          cmiotA15RecordingMode,
          showRemoteKeyGrid,
          showMouseKeyGrid,
          enabled,
          mouseEnabled,
          mouseKeyHoldMs,
          mouseScrollSensitivity,
          mouseIgnoreScrollAcceleration,
          mouseVerticalScrollIntervalMs,
          mouseHorizontalScrollIntervalMs,
          mouseEdgeWidth,
        },
        audio: { gain: audioGain, stretchCompensation },
        preferences: { sidebarCollapsed },
      },
      appPackage.version,
    )
  }

  const createBaseBackup = () => buildBackup(false)
  const createBackup = () => buildBackup(true)

  const restoreDataBackup = async (
    backup: ParsedBackup,
    options?: { skipHighRiskConfirm?: boolean; restoreInstances?: boolean },
  ) => {
    if (!options?.skipHighRiskConfirm) {
      const highRiskFindings = inspectBackupHighRiskBehaviors(backup)
      if (
        highRiskFindings.length > 0 &&
        typeof window !== 'undefined' &&
        typeof window.confirm === 'function' &&
        !window.confirm(formatHighRiskBehaviorWarning(highRiskFindings, '备份文件'))
      ) {
        throw new Error('已取消导入包含外部执行行为的备份')
      }
    }
    if (options?.restoreInstances !== false && backup.instances && backup.instances.length > 0) {
      const planned = planBackupInstanceRestore(backup.instances, deviceInstances.snapshot.store.instances)
      let restoredCount = 0
      try {
        for (const step of planned) {
          if (step.mode === 'update') {
            await deviceInstances.update(step.instance.id, () => step.instance)
          } else {
            await deviceInstances.put(step.instance)
          }
          restoredCount++
        }
      } catch (error) {
        throw new Error(`恢复设备配置未完成（已恢复 ${restoredCount} 个设备）：${String(error)}。请重试。`)
      }
    }
    restoreBackupStorage(
      appStorage,
      backup,
      {
        profiles: profilesStorageKey,
        settings: settingsStorageKey,
        savedSequences: savedSequencesStorageKey,
        audio: audioSettingsStorageKey,
        uiState: uiStateStorageKey,
      },
      uiStateRef.current,
    )
    // A queued scroll-save may run while the reload navigation starts.
    uiStateRef.current = {
      ...uiStateRef.current,
      sidebarCollapsed: backup.preferences.sidebarCollapsed,
      activePage: 'settings',
      settingsSection: 'backup',
    }
    await flushAppStorage()
    window.location.reload()
  }

  useEffect(() => {
    cloudStateVersionRef.current += 1
  }, [
    deviceInstances.snapshot.store,
    profiles,
    activeProfileIds,
    behaviors,
    sidebarCollapsed,
    audioGain,
    stretchCompensation,
    enabled,
    mouseEnabled,
    cmiotA15RecordingMode,
    showRecordingOverlay,
    showRemoteKeyGrid,
    showMouseKeyGrid,
    mouseKeyHoldMs,
    mouseScrollSensitivity,
    mouseIgnoreScrollAcceleration,
    mouseVerticalScrollIntervalMs,
    mouseHorizontalScrollIntervalMs,
    mouseEdgeWidth,
    mouseApplicationProfileSwitching,
  ])

  const getCloudChangeVersion = useCallback(
    () => cloudStateVersionRef.current + getAppStorageRevision() + deviceInstances.snapshot.store.revision,
    [deviceInstances.snapshot.store.revision],
  )

  useEffect(() => {
    if (!deviceInstances.loaded || !platformReady) return
    try {
      const excludeHighRiskBehaviors = appStorage.getItem(cloudExcludeHighRiskStorageKey) === '1'
      annotateSnapshot(
        createCloudSnapshot(
          createBaseBackup(),
          deviceInstances.snapshot.store.instances,
          {},
          {
            stripSensitiveHeaders: true,
            excludeHighRiskBehaviors,
          },
        ),
        cloudSource(platform === 'windows' || platform === 'macos' ? platform : 'unknown'),
        appPackage.version,
        !cloudMetadataInitialized.current,
      )
      cloudMetadataInitialized.current = true
    } catch (error) {
      logError('Failed to save cloud profile metadata', error)
    }
  }, [deviceInstances.loaded, deviceInstances.snapshot.store, platformReady, profiles, activeProfileIds, behaviors])

  const cloud = useCloudSync({
    native: nativeRuntime,
    ready: platformReady && deviceInstances.loaded && !deviceInstances.busy && !deviceInstances.snapshot.error,
    changeVersion: getCloudChangeVersion,
    snapshot: memory => {
      const source = cloudSource(platform === 'windows' || platform === 'macos' ? platform : 'unknown')
      const localMemory = Object.fromEntries(
        Object.entries(memory).map(([key, value]) => [key.replace(`/${source.source_installation_id}:`, '/'), value]),
      )
      const excludeHighRiskBehaviors = appStorage.getItem(cloudExcludeHighRiskStorageKey) === '1'
      return annotateSnapshot(
        createCloudSnapshot(createBaseBackup(), deviceInstances.snapshot.store.instances, localMemory, {
          stripSensitiveHeaders: true,
          excludeHighRiskBehaviors,
        }),
        source,
        appPackage.version,
      )
    },
    clearLocalData: async () => {
      await clearLocalData(appStorage, deviceInstances)
      await flushAppStorage()
      // A queued scroll-save may run while the reload navigation starts.
      uiStateRef.current = getStoredUiState()
      window.location.reload()
    },
    restore: async (cloudState, selection) => {
      const restored = prepareCloudRestore(
        cloudState,
        createBaseBackup(),
        deviceInstances.snapshot.store.instances,
        selection,
      )
      if (
        restored.highRiskBehaviors.length > 0 &&
        typeof window !== 'undefined' &&
        typeof window.confirm === 'function' &&
        !window.confirm(formatHighRiskBehaviorWarning(restored.highRiskBehaviors, '云端配置'))
      ) {
        throw new Error('已取消恢复包含外部执行行为的云端配置')
      }
      let restoredCount = 0
      try {
        for (const instance of restored.instances) {
          if (deviceInstances.snapshot.store.instances.some(item => item.id === instance.id))
            await deviceInstances.update(instance.id, () => instance)
          else await deviceInstances.put(instance)
          restoredCount++
        }
        // Commit profile metadata only after every device instance write has succeeded.
        saveProfileMetadata(restored.metadata)
        await flushAppStorage()
        if (
          selection.settings ||
          selection.savedBehaviors ||
          selection.devices.some(item => item.targetId.startsWith('legacy:'))
        )
          await restoreDataBackup(restored.backup, { skipHighRiskConfirm: true, restoreInstances: false })
      } catch (error) {
        throw new Error(`恢复未完成（已恢复 ${restoredCount} 个设备）：${String(error)}。请重试。`)
      }
    },
  })

  const retainedCatalogKinds = useMemo(
    () => deviceInstances.snapshot.store.instances.map(item => item.kind),
    [deviceInstances.snapshot.store.instances],
  )
  const { modelsByCode } = useDeviceModelCatalog(cloud.client, cloud.accountReady, {
    native: nativeRuntime,
    retainedKinds: retainedCatalogKinds,
    onNativeDescriptorsSynced: () => void deviceInstances.refresh(),
  })
  catalogModelsRef.current = modelsByCode
  useLibraryUsage(cloud.client, platform, nativeRuntime && platformReady)

  const openMappingImport = () => {
    mappingFileInputRef.current?.click()
  }

  const importMappings = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    try {
      const imported = parseMappingImport(await file.text(), selectedDeviceId)
      if (!imported) throw new Error('unsupported mapping file')
      const fallbackName = file.name.replace(/\.[^.]+$/, '').trim() || '导入配置'
      setPendingProfileImport({
        ...imported,
        deviceId: selectedDeviceId,
        fileName: file.name,
        suggestedName: imported.profileName || fallbackName,
      })
    } catch (error) {
      logError('Failed to import mapping file', error)
      setToast('导入失败：请选择属于当前设备的 Axonkey 映射 JSON 文件', 3000)
    }
  }

  const saveImportedProfile = (name: string) => {
    const pending = pendingProfileImport
    if (!pending) return
    const highRiskFindings = collectHighRiskBehaviorsFromMap(pending.behaviors, pending.fileName)
    if (
      highRiskFindings.length > 0 &&
      typeof window !== 'undefined' &&
      typeof window.confirm === 'function' &&
      !window.confirm(formatHighRiskBehaviorWarning(highRiskFindings, '映射文件'))
    ) {
      return
    }
    const next = createMappingProfile(
      normalizeUniqueProfileName(
        name,
        profiles.filter(profile => profile.deviceId === pending.deviceId),
      ),
      pending.behaviors,
      pending.deviceId,
    )
    activateNewProfile(next)
    if (pending.enabled !== undefined) {
      if (pending.deviceId === 'mouse') setMouseEnabled(pending.enabled)
      else setEnabled(pending.enabled)
    }
    setPendingProfileImport(null)
    clearBehaviorEditingState()
    setAutoSaveState('saving')
    setToast(`已导入并切换到“${next.name}”`, 2200)
  }

  return {
    cloud,
    mappingFileInputRef,
    pendingProfileImport,
    setPendingProfileImport,
    exportMappings,
    createBackup,
    restoreDataBackup,
    openMappingImport,
    importMappings,
    saveImportedProfile,
  }
}
