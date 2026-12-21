import {
  clipboardOverlayMinAppVersion,
  commandBehaviorMinAppVersion,
  createEmptyBehaviorMap,
  minAppVersionForBehaviors,
  newBehaviorMinAppVersion,
  normalizeBehavior,
  quickOverlayMinAppVersion,
  triggerTypes,
} from './behaviorModel.ts'
import type { Behavior, BehaviorMap, TriggerBehaviors } from './behaviorModel.ts'
import type { ApplicationProfile } from './applications.ts'
import { devices } from './devices/index.ts'
import type { DeviceId } from './devices/index.ts'
import {
  extractMobileDeckLayout,
  parseMobileDeckLayout,
  type MobileDeckLayout,
} from './devices/axonkey-mobile/deckLayout.ts'
import { getSupportPackages, isValidDynamicInputId, supportsDynamicInputs } from './devices/integration/model.ts'
import type {
  DeviceDisplaySettings,
  DeviceInstance,
  DeviceKind,
  InstanceProfile,
  ProfileDisplayConfig,
} from './devices/integration/model.ts'
import type { MappingProfile, StoredSettings } from './appTypes.ts'
import { parseSavedSequences, savedSequenceBehaviors, savedSequenceContent } from './savedSequences.ts'
import type { SavedSequence } from './savedSequences.ts'
import { composeActiveProfileBehaviors, snapshotDeviceProfiles } from './deviceProfiles.ts'

export type BackupSettings = Omit<StoredSettings, 'behaviors'>
export type BackupDeviceInstance = {
  id: string
  kind: DeviceKind
  name: string
  enabled: boolean
  profiles: InstanceProfile[]
  activeProfileId: string
  appProfileSwitching?: boolean
  applicationProfiles?: ApplicationProfile[]
  audioGainDb?: number
  voiceDoubleHold?: boolean
  cmiotA15RecordingMode?: 'hold' | 'click'
  display?: DeviceDisplaySettings
}
export type PlannedInstanceRestore = {
  mode: 'update' | 'put'
  instance: DeviceInstance
}
export type BackupData = {
  profiles: MappingProfile[]
  activeProfileIds: Record<DeviceId, string>
  applicationProfileSwitching?: { mouse: boolean }
  instances?: BackupDeviceInstance[]
  savedSequences: SavedSequence[]
  settings: BackupSettings
  audio: { gain: number; stretchCompensation: boolean }
  preferences: { sidebarCollapsed: boolean }
}
export type BackupDocument = {
  format: 'axonkey-backup'
  version: 2 | 3
  minAppVersion?: string
  exportedAt: string
  appVersion: string
  activeProfileIds: Record<DeviceId, string>
  applicationProfileSwitching?: { mouse: boolean }
  profiles: {
    id: string
    name: string
    deviceId: DeviceId
    keys: Record<string, TriggerBehaviors>
    applicationIds?: string[]
    quick?: boolean
    promptMode?: boolean
  }[]
  instances?: BackupDeviceInstance[]
  savedBehaviors: { id: string; name: string; behaviors: Behavior[] }[]
  settings: BackupSettings
  audio: BackupData['audio']
  preferences: BackupData['preferences']
}
export type ParsedBackup = BackupData & { exportedAt: string; appVersion: string }

const invalid = (detail: string): never => {
  throw new Error(`备份文件无效：${detail}`)
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid('数据结构不正确')
  return value as Record<string, unknown>
}
function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) return invalid(`${label}不能为空`)
  return value
}
function boolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') return invalid(`${label}不正确`)
  return value
}
function integer(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    return invalid(`${label}超出支持范围`)
  return value
}
function behavior(value: unknown): Behavior {
  const raw = record(value)
  const normalized = normalizeBehavior(raw)
  if (
    !normalized ||
    Object.entries(normalized).some(([key, entry]) => JSON.stringify(raw[key]) !== JSON.stringify(entry))
  )
    return invalid(`包含不支持或不完整的行为 ${String(raw.type)}，请升级 Axonkey 后重试`)
  return normalized
}

export function backupFilename(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `axonkey-backup-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.json`
}

export function backupDeviceModelName(kind: DeviceKind): string {
  return getSupportPackages().find(pkg => pkg.kind === kind)?.name ?? kind
}

export function toBackupDeviceInstance(instance: DeviceInstance | BackupDeviceInstance): BackupDeviceInstance {
  return {
    id: instance.id,
    kind: instance.kind,
    name: instance.name,
    enabled: instance.enabled,
    activeProfileId: instance.activeProfileId,
    profiles: instance.profiles.map(profile => {
      const behaviors: Record<string, TriggerBehaviors> = {}
      for (const [inputId, triggers] of Object.entries(profile.behaviors ?? {})) {
        if (!triggers || typeof triggers !== 'object') continue
        behaviors[inputId] = {
          click: Array.isArray(triggers.click) ? structuredClone(triggers.click) : [],
          doubleClick: Array.isArray(triggers.doubleClick) ? structuredClone(triggers.doubleClick) : [],
          longPress: Array.isArray(triggers.longPress) ? structuredClone(triggers.longPress) : [],
        }
      }
      return {
        id: profile.id,
        name: profile.name,
        behaviors,
        ...(profile.quick ? { quick: true } : {}),
        ...(profile.quick && profile.promptMode ? { promptMode: true } : {}),
        ...(profile.display ? { display: structuredClone(profile.display) } : {}),
        ...(supportsDynamicInputs(instance.kind) && profile.mobileDeck
          ? { mobileDeck: extractMobileDeckLayout(profile.mobileDeck) }
          : {}),
      }
    }),
    ...(instance.appProfileSwitching === undefined ? {} : { appProfileSwitching: instance.appProfileSwitching }),
    ...(instance.applicationProfiles === undefined
      ? {}
      : { applicationProfiles: structuredClone(instance.applicationProfiles) }),
    ...(instance.audioGainDb === undefined ? {} : { audioGainDb: instance.audioGainDb }),
    ...(instance.voiceDoubleHold === undefined ? {} : { voiceDoubleHold: instance.voiceDoubleHold }),
    ...(instance.cmiotA15RecordingMode === undefined ? {} : { cmiotA15RecordingMode: instance.cmiotA15RecordingMode }),
    ...(instance.display === undefined ? {} : { display: structuredClone(instance.display) }),
  }
}

export function createDataBackup(
  data: Omit<BackupData, 'instances'> & {
    behaviors: BehaviorMap
    instances?: readonly (DeviceInstance | BackupDeviceInstance)[]
  },
  appVersion: string,
  date = new Date(),
): BackupDocument {
  const document: BackupDocument = {
    format: 'axonkey-backup',
    version: 2,
    exportedAt: date.toISOString(),
    appVersion,
    activeProfileIds: { ...data.activeProfileIds },
    ...(data.applicationProfileSwitching
      ? { applicationProfileSwitching: { ...data.applicationProfileSwitching } }
      : {}),
    profiles: snapshotDeviceProfiles(data.profiles, data.activeProfileIds, data.behaviors).map(profile => {
      const device = devices.find(device => device.id === profile.deviceId)!
      return {
        id: profile.id,
        name: profile.name,
        deviceId: device.id,
        ...(profile.applicationIds ? { applicationIds: [...profile.applicationIds] } : {}),
        ...(profile.quick ? { quick: true } : {}),
        ...(profile.quick && profile.promptMode ? { promptMode: true } : {}),
        keys: Object.fromEntries(
          device.inputIds.map(id => [device.id === 'mouse' ? id.replace(/^mouse\./, '') : id, profile.behaviors[id]]),
        ),
      }
    }),
    ...(data.instances !== undefined ? { instances: data.instances.map(toBackupDeviceInstance) } : {}),
    savedBehaviors: data.savedSequences.map(saved => {
      const behaviors = savedSequenceBehaviors(saved)
      if (!behaviors?.length) return invalid(`已保存的行为“${saved.name}”无法读取`)
      return { id: saved.id, name: saved.name, behaviors }
    }),
    settings: { ...data.settings },
    audio: { ...data.audio },
    preferences: { ...data.preferences },
  }
  const behaviors = [
    ...document.profiles.flatMap(profile =>
      Object.values(profile.keys).flatMap(triggers => triggerTypes.flatMap(trigger => triggers[trigger])),
    ),
    ...(document.instances ?? []).flatMap(instance =>
      instance.profiles.flatMap(profile =>
        Object.values(profile.behaviors).flatMap(triggers => triggerTypes.flatMap(trigger => triggers[trigger])),
      ),
    ),
    ...document.savedBehaviors.flatMap(saved => saved.behaviors),
  ]
  const behaviorMinVersion = minAppVersionForBehaviors(behaviors)
  const versionOrder = [
    newBehaviorMinAppVersion,
    quickOverlayMinAppVersion,
    commandBehaviorMinAppVersion,
    clipboardOverlayMinAppVersion,
  ]
  const candidates = [
    behaviorMinVersion,
    document.profiles.some(profile => profile.quick) ||
    (document.instances?.some(instance => instance.profiles.some(profile => profile.quick)) ?? false)
      ? quickOverlayMinAppVersion
      : undefined,
  ].filter((version): version is string => Boolean(version))
  const minAppVersion = candidates.sort((a, b) => versionOrder.indexOf(b) - versionOrder.indexOf(a))[0]
  if (minAppVersion) {
    document.version = 3
    document.minAppVersion = minAppVersion
  }
  return document
}

/** Reject the whole backup on unsupported data; never import a partial profile. */
export function parseDataBackup(text: string): ParsedBackup {
  let decoded: unknown
  try {
    decoded = JSON.parse(text)
  } catch {
    return invalid('不是有效的 JSON')
  }
  return parseDataBackupDocument(decoded)
}

export function parseDataBackupDocument(decoded: unknown): ParsedBackup {
  const root = record(decoded)
  if (root.format !== 'axonkey-backup' || ![2, 3].includes(root.version as number))
    return invalid('不是支持的 Axonkey 数据备份版本')
  const exportedAt = string(root.exportedAt, '备份时间')
  if (!Number.isFinite(Date.parse(exportedAt))) return invalid('备份时间不正确')
  if (!Array.isArray(root.profiles) || !root.profiles.length) return invalid('至少需要一个配置文件')
  const profileIds = new Set<string>()
  const profiles = root.profiles.map(value => {
    const raw = record(value)
    const id = string(raw.id, '配置 ID')
    if (profileIds.has(id)) return invalid('配置 ID 重复')
    profileIds.add(id)
    const name = string(raw.name, '配置名称')
    if (name.length > 40 || /[\u0000-\u001f\u007f]/.test(name)) return invalid('配置名称不正确')
    const map = createEmptyBehaviorMap()
    const device = devices.find(device => device.id === raw.deviceId)
    if (!device) return invalid('包含当前版本不支持的设备')
    const keys = record(raw.keys)
    const entries = new Map(device.inputIds.map(id => [device.id === 'mouse' ? id.replace(/^mouse\./, '') : id, id]))
    if ([...entries.keys()].some(key => !Object.prototype.hasOwnProperty.call(keys, key)))
      return invalid('设备按键列表不完整')
    for (const [key, value] of Object.entries(keys)) {
      const input = entries.get(key)
      if (!input) return invalid('包含当前版本不支持的按键')
      const triggers = record(value)
      if (Object.keys(triggers).some(trigger => !(triggerTypes as readonly string[]).includes(trigger)))
        return invalid('包含不支持的触发方式')
      const ids = new Set<string>()
      for (const trigger of triggerTypes) {
        const list = triggers[trigger]
        if (!Array.isArray(list)) return invalid('按键序列不完整')
        map[input][trigger] = list.map(value => {
          const item = behavior(value)
          if (ids.has(item.id)) return invalid('同一按键的行为 ID 重复')
          ids.add(item.id)
          return item
        })
      }
    }
    const applicationIds = raw.applicationIds === undefined ? undefined : parseApplicationIds(raw.applicationIds)
    const quick = raw.quick === undefined ? false : boolean(raw.quick, '快捷配置标记')
    const promptMode = raw.promptMode === undefined ? false : boolean(raw.promptMode, '纯 Prompt 模式')
    return {
      id,
      name,
      behaviors: map,
      deviceId: device.id,
      ...(applicationIds ? { applicationIds } : {}),
      ...(quick ? { quick: true } : {}),
      ...(quick && promptMode ? { promptMode: true } : {}),
    }
  })
  const activeIds = record(root.activeProfileIds)
  if (Object.keys(activeIds).some(id => !devices.some(device => device.id === id)))
    return invalid('包含当前版本不支持的设备')
  const activeProfileIds = Object.fromEntries(
    devices.map(device => {
      const activeId = string(activeIds[device.id], `${device.name}当前配置`)
      if (!profiles.some(profile => profile.id === activeId && profile.deviceId === device.id))
        return invalid('当前配置不属于对应设备')
      return [device.id, activeId]
    }),
  ) as Record<DeviceId, string>
  if (!Array.isArray(root.savedBehaviors)) return invalid('已保存的行为列表缺失')
  let savedSequences: SavedSequence[]
  try {
    savedSequences = parseSavedSequences(
      JSON.stringify(
        root.savedBehaviors.map(value => {
          const raw = record(value)
          if (!Array.isArray(raw.behaviors) || !raw.behaviors.length) return invalid('已保存的行为序列为空')
          return {
            id: string(raw.id, '行为 ID'),
            name: string(raw.name, '行为名称'),
            ...savedSequenceContent(raw.behaviors.map(behavior)),
          }
        }),
      ),
    )
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('备份文件无效：')) throw error
    return invalid('已保存的行为列表不完整、包含不支持的行为或重复 ID，请检查文件或升级 Axonkey')
  }
  const instances = root.instances === undefined ? undefined : parseBackupInstances(root.instances)
  const settings = record(root.settings)
  const audio = record(root.audio)
  const preferences = record(root.preferences)
  return {
    profiles,
    activeProfileIds,
    ...(root.applicationProfileSwitching === undefined
      ? {}
      : {
          applicationProfileSwitching: {
            mouse: boolean(record(root.applicationProfileSwitching).mouse, '应用自动切换'),
          },
        }),
    ...(instances !== undefined ? { instances } : {}),
    savedSequences,
    exportedAt,
    appVersion: string(root.appVersion, '应用版本'),
    settings: {
      enabled: boolean(settings.enabled, '映射总开关'),
      mouseEnabled: boolean(settings.mouseEnabled, '鼠标映射开关'),
      cmiotA15RecordingMode: settings.cmiotA15RecordingMode === 'hold' ? 'hold' : 'click',
      showRecordingOverlay:
        settings.showRecordingOverlay === undefined ? false : boolean(settings.showRecordingOverlay, '录音悬浮窗'),
      showRemoteKeyGrid: boolean(settings.showRemoteKeyGrid, '遥控器按键列表'),
      showMouseKeyGrid: boolean(settings.showMouseKeyGrid, '鼠标按键列表'),
      mouseIgnoreScrollAcceleration: boolean(settings.mouseIgnoreScrollAcceleration, '滚动加速设置'),
      mouseScrollSensitivity: integer(settings.mouseScrollSensitivity, 25, 400, '滚动灵敏度'),
      mouseVerticalScrollIntervalMs: integer(settings.mouseVerticalScrollIntervalMs, 0, 10000, '垂直触发间隔'),
      mouseHorizontalScrollIntervalMs: integer(settings.mouseHorizontalScrollIntervalMs, 0, 10000, '横向触发间隔'),
      mouseKeyHoldMs: integer(settings.mouseKeyHoldMs, 0, 1000, '按键保持时间'),
      mouseEdgeWidth: integer(settings.mouseEdgeWidth, 1, 100, '边缘宽度'),
    },
    audio: {
      gain: integer(audio.gain, -30, 30, '音频增益'),
      stretchCompensation: boolean(audio.stretchCompensation, '语音补偿'),
    },
    preferences: { sidebarCollapsed: boolean(preferences.sidebarCollapsed, '侧栏设置') },
  }
}

/**
 * Map portable backup instances onto the target machine while preserving local physical
 * device bindings (Bluetooth/HID paths, pairing IDs, Quarbor targets).
 * Match by exact id+kind first, then by same kind (preferring bound instances) for cross-machine restore.
 */
export function planBackupInstanceRestore(
  backupInstances: readonly BackupDeviceInstance[],
  existingInstances: readonly DeviceInstance[],
): PlannedInstanceRestore[] {
  const matchedExistingIds = new Set<string>()
  const matchedByBackupIndex = new Map<number, DeviceInstance>()

  backupInstances.forEach((backup, index) => {
    const exact = existingInstances.find(
      item => !matchedExistingIds.has(item.id) && item.id === backup.id && item.kind === backup.kind,
    )
    if (exact) {
      matchedExistingIds.add(exact.id)
      matchedByBackupIndex.set(index, exact)
    }
  })

  backupInstances.forEach((backup, index) => {
    if (matchedByBackupIndex.has(index)) return
    const candidates = existingInstances.filter(item => !matchedExistingIds.has(item.id) && item.kind === backup.kind)
    const matched = candidates.find(item => item.binding !== null) ?? candidates[0]
    if (matched) {
      matchedExistingIds.add(matched.id)
      matchedByBackupIndex.set(index, matched)
    }
  })

  const usedIds = new Set(existingInstances.map(item => item.id))
  return backupInstances.map((backup, index) => {
    const existing = matchedByBackupIndex.get(index)
    const portable = {
      name: backup.name,
      enabled: backup.enabled,
      profiles: structuredClone(backup.profiles),
      activeProfileId: backup.activeProfileId,
      ...(backup.appProfileSwitching !== undefined ? { appProfileSwitching: backup.appProfileSwitching } : {}),
      ...(backup.applicationProfiles !== undefined
        ? { applicationProfiles: structuredClone(backup.applicationProfiles) }
        : {}),
      ...(backup.audioGainDb !== undefined ? { audioGainDb: backup.audioGainDb } : {}),
      ...(backup.voiceDoubleHold !== undefined ? { voiceDoubleHold: backup.voiceDoubleHold } : {}),
      ...(backup.cmiotA15RecordingMode !== undefined ? { cmiotA15RecordingMode: backup.cmiotA15RecordingMode } : {}),
      ...(backup.display !== undefined ? { display: structuredClone(backup.display) } : {}),
    }
    if (existing) {
      return {
        mode: 'update',
        instance: {
          id: existing.id,
          kind: existing.kind,
          binding: existing.binding,
          ...(existing.bindingQuality !== undefined ? { bindingQuality: existing.bindingQuality } : {}),
          ...(existing.bindingPairingId !== undefined ? { bindingPairingId: existing.bindingPairingId } : {}),
          ...(existing.quarborTarget !== undefined ? { quarborTarget: existing.quarborTarget } : {}),
          ...(existing.hideDriverMissingReminder !== undefined
            ? { hideDriverMissingReminder: existing.hideDriverMissingReminder }
            : {}),
          ...portable,
        },
      }
    }
    const id = usedIds.has(backup.id) ? crypto.randomUUID() : backup.id
    usedIds.add(id)
    return {
      mode: 'put',
      instance: {
        id,
        kind: backup.kind,
        binding: null,
        ...portable,
      },
    }
  })
}

/** Keep the previous complete dataset when any storage write fails. */
export function writeBackupStorage(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  changes: Record<string, string>,
): void {
  const previous = Object.keys(changes).map(key => [key, storage.getItem(key)] as const)
  try {
    for (const [key, value] of Object.entries(changes)) storage.setItem(key, value)
  } catch (error) {
    try {
      for (const [key] of previous) storage.removeItem(key)
      for (const [key, value] of previous) if (value !== null) storage.setItem(key, value)
    } catch {
      throw new Error('备份导入失败，原数据恢复未完成；请保留备份文件并重试')
    }
    throw error
  }
}

export function restoreBackupStorage(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  backup: ParsedBackup,
  keys: { profiles: string; settings: string; savedSequences: string; audio: string; uiState: string },
  uiState: object,
): void {
  const behaviors = composeActiveProfileBehaviors(backup.profiles, backup.activeProfileIds)
  writeBackupStorage(storage, {
    [keys.profiles]: JSON.stringify({
      version: 2,
      migrationReviewed: true,
      activeProfileIds: backup.activeProfileIds,
      profiles: backup.profiles,
      ...(backup.applicationProfileSwitching
        ? { applicationProfileSwitching: backup.applicationProfileSwitching }
        : {}),
    }),
    [keys.settings]: JSON.stringify({ ...backup.settings, behaviors }),
    [keys.savedSequences]: JSON.stringify(backup.savedSequences),
    [keys.audio]: JSON.stringify(backup.audio),
    [keys.uiState]: JSON.stringify({
      ...uiState,
      sidebarCollapsed: backup.preferences.sidebarCollapsed,
      activePage: 'settings',
      settingsSection: 'backup',
    }),
  })
}

function parseApplicationIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 100) return invalid('应用关联列表不正确')
  return value.map(id => string(id, '应用 ID'))
}

function parseDisplayLine(value: unknown, label: string): string {
  if (typeof value !== 'string') return invalid(`${label}不正确`)
  let runes = 0
  for (const ch of value) {
    runes += 1
    if (runes > 64) return invalid(`${label}过长`)
    const code = ch.codePointAt(0)!
    if (code <= 0x1f || code === 0x7f || (code >= 0xd800 && code <= 0xdfff)) return invalid(`${label}包含无效字符`)
  }
  return value
}

function parseProfileDisplay(value: unknown): ProfileDisplayConfig {
  const raw = record(value)
  if (Object.keys(raw).some(key => key !== 'mode' && key !== 'line1' && key !== 'line2'))
    return invalid('屏幕配置包含不支持的字段')
  if (raw.mode !== 'auto' && raw.mode !== 'custom') return invalid('屏幕显示模式不正确')
  return {
    mode: raw.mode,
    line1: parseDisplayLine(raw.line1, '屏幕第一行'),
    line2: parseDisplayLine(raw.line2, '屏幕第二行'),
  }
}

function parseDeviceDisplay(value: unknown): DeviceDisplaySettings {
  const raw = record(value)
  if (
    Object.keys(raw).some(
      key => key !== 'brightness' && key !== 'sleepTimeoutSec' && key !== 'showKeyToast' && key !== 'showProfileToast',
    )
  )
    return invalid('设备屏幕设置包含不支持的字段')
  const brightness = integer(raw.brightness, 0, 100, '屏幕亮度')
  const sleepTimeoutSec = raw.sleepTimeoutSec
  if (
    typeof sleepTimeoutSec !== 'number' ||
    !Number.isInteger(sleepTimeoutSec) ||
    (sleepTimeoutSec !== 0 && (sleepTimeoutSec < 15 || sleepTimeoutSec > 3600))
  )
    return invalid('自动息屏时间超出支持范围')
  return {
    brightness,
    sleepTimeoutSec,
    showKeyToast: boolean(raw.showKeyToast, '按键提示'),
    showProfileToast: boolean(raw.showProfileToast, '配置切换提示'),
  }
}

function parseBackupInstances(value: unknown): BackupDeviceInstance[] {
  if (!Array.isArray(value) || value.length > 256) return invalid('设备实例列表不正确')
  const instanceIds = new Set<string>()
  const supportPackages = getSupportPackages()
  return value.map(item => {
    const raw = record(item)
    const id = string(raw.id, '设备实例 ID')
    if (instanceIds.has(id)) return invalid('设备实例 ID 重复')
    instanceIds.add(id)
    const kind = string(raw.kind, '设备型号')
    const support = supportPackages.find(pkg => pkg.kind === kind)
    if (!support) return invalid(`包含当前版本不支持或未安装的设备（${kind}）`)
    const name = string(raw.name, '设备名称')
    if (name.length > 200 || /[\u0000-\u001f\u007f]/.test(name)) return invalid('设备名称不正确')
    const enabled = boolean(raw.enabled, '设备启用状态')
    const audioGainDb = raw.audioGainDb === undefined ? undefined : integer(raw.audioGainDb, -30, 30, '设备音频增益')
    const voiceDoubleHold =
      raw.voiceDoubleHold === undefined ? undefined : boolean(raw.voiceDoubleHold, '语音键双击长按')
    const cmiotA15RecordingMode =
      raw.cmiotA15RecordingMode === undefined
        ? undefined
        : raw.cmiotA15RecordingMode === 'hold' || raw.cmiotA15RecordingMode === 'click'
          ? raw.cmiotA15RecordingMode
          : invalid('设备录音触发方式不正确')
    const appProfileSwitching =
      raw.appProfileSwitching === undefined ? undefined : boolean(raw.appProfileSwitching, '设备应用自动切换')
    const display = raw.display === undefined ? undefined : parseDeviceDisplay(raw.display)

    if (!Array.isArray(raw.profiles) || raw.profiles.length === 0 || raw.profiles.length > 64)
      return invalid('设备配置文件列表不正确')
    const validInputIds = new Set(support.inputs.map(input => input.id))
    const allowDynamicInputs = supportsDynamicInputs(kind)
    const profileIds = new Set<string>()
    const profiles: InstanceProfile[] = raw.profiles.map(entry => {
      const rawProfile = record(entry)
      const profileId = string(rawProfile.id, '设备配置 ID')
      if (profileIds.has(profileId)) return invalid('设备配置 ID 重复')
      profileIds.add(profileId)
      const profileName = string(rawProfile.name, '设备配置名称')
      if (profileName.length > 40 || /[\u0000-\u001f\u007f]/.test(profileName)) return invalid('设备配置名称不正确')
      const quick = rawProfile.quick === undefined ? false : boolean(rawProfile.quick, '快捷配置标记')
      const promptMode = rawProfile.promptMode === undefined ? false : boolean(rawProfile.promptMode, '纯 Prompt 模式')
      const profileDisplay = rawProfile.display === undefined ? undefined : parseProfileDisplay(rawProfile.display)
      let mobileDeck: MobileDeckLayout | undefined
      if (rawProfile.mobileDeck !== undefined) {
        if (!allowDynamicInputs) return invalid(`设备“${name}”不支持移动端组件布局`)
        try {
          mobileDeck = parseMobileDeckLayout(rawProfile.mobileDeck)
        } catch (error) {
          return invalid(error instanceof Error ? error.message : '移动端组件布局数据不正确')
        }
      }
      const rawBehaviors = record(rawProfile.behaviors)
      const behaviors: Record<string, TriggerBehaviors> = {}
      for (const [inputId, rawTriggers] of Object.entries(rawBehaviors)) {
        if (!validInputIds.has(inputId) && !(allowDynamicInputs && isValidDynamicInputId(inputId))) {
          return invalid(`设备“${name}”包含当前版本不支持的按键 ${inputId}`)
        }
        const triggers = record(rawTriggers)
        if (Object.keys(triggers).some(trigger => !(triggerTypes as readonly string[]).includes(trigger)))
          return invalid('包含不支持的触发方式')
        const actionIds = new Set<string>()
        const parsedTriggers: TriggerBehaviors = { click: [], doubleClick: [], longPress: [] }
        for (const trigger of triggerTypes) {
          const list = triggers[trigger]
          if (!Array.isArray(list)) return invalid('设备按键序列不完整')
          parsedTriggers[trigger] = list.map(action => {
            const parsedAction = behavior(action)
            if (actionIds.has(parsedAction.id)) return invalid('同一按键的行为 ID 重复')
            actionIds.add(parsedAction.id)
            return parsedAction
          })
        }
        behaviors[inputId] = parsedTriggers
      }
      return {
        id: profileId,
        name: profileName,
        behaviors,
        ...(quick ? { quick: true } : {}),
        ...(quick && promptMode ? { promptMode: true } : {}),
        ...(profileDisplay ? { display: profileDisplay } : {}),
        ...(mobileDeck ? { mobileDeck } : {}),
      }
    })
    const activeProfileId = string(raw.activeProfileId, '设备当前配置')
    if (!profiles.some(profile => !profile.quick && profile.id === activeProfileId)) return invalid('设备当前配置无效')

    let applicationProfiles: ApplicationProfile[] | undefined
    if (raw.applicationProfiles !== undefined) {
      if (!Array.isArray(raw.applicationProfiles) || raw.applicationProfiles.length > 128)
        return invalid('设备应用关联列表不正确')
      const appIds = new Set<string>()
      applicationProfiles = raw.applicationProfiles.map(binding => {
        const rawBinding = record(binding)
        const app = record(rawBinding.application)
        const appId = string(app.id, '应用 ID')
        if (appIds.has(appId)) return invalid('设备应用关联重复')
        appIds.add(appId)
        const appName = string(app.name, '应用名称')
        const appPath = string(app.path, '应用路径')
        const profileId = string(rawBinding.profileId, '应用关联配置 ID')
        if (!profileIds.has(profileId)) return invalid('应用关联的配置不存在')
        return { application: { id: appId, name: appName, path: appPath }, profileId }
      })
    }

    return {
      id,
      kind,
      name,
      enabled,
      profiles,
      activeProfileId,
      ...(appProfileSwitching !== undefined ? { appProfileSwitching } : {}),
      ...(applicationProfiles !== undefined ? { applicationProfiles } : {}),
      ...(audioGainDb !== undefined ? { audioGainDb } : {}),
      ...(voiceDoubleHold !== undefined ? { voiceDoubleHold } : {}),
      ...(cmiotA15RecordingMode !== undefined ? { cmiotA15RecordingMode } : {}),
      ...(display !== undefined ? { display } : {}),
    }
  })
}
