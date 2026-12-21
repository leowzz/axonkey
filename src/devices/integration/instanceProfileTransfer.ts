import {
  mappingTransferFormat,
  mappingTransferVersion,
  minAppVersionForBehaviors,
  normalizeBehavior,
  triggerTypes,
  type Behavior,
  type TriggerBehaviors,
} from '../../behaviorModel.ts'
import type { DeviceKind, DeviceSupportPackage } from '../types.ts'
import { extractMobileDeckLayout, parseMobileDeckLayout, type MobileDeckLayout } from '../axonkey-mobile/deckLayout.ts'
import { setApplicationProfile } from './applicationProfiles.ts'
import {
  bundledSupportPackages,
  emptyTriggers,
  getSupportPackages,
  isValidDynamicInputId,
  supportsDynamicInputs,
  type DeviceInstance,
  type InstanceProfile,
  type ProfileDisplayConfig,
} from './model.ts'

export type InstanceMappingTransfer = {
  format: typeof mappingTransferFormat
  version: 2 | 3
  minAppVersion?: string
  exportedAt: string
  deviceId: DeviceKind
  enabled: boolean
  profileName?: string
  display?: ProfileDisplayConfig
  mobileDeck?: MobileDeckLayout
  behaviors: Record<string, TriggerBehaviors>
}

export type ImportedInstanceProfile = {
  behaviors: Record<string, TriggerBehaviors>
  enabled?: boolean
  profileName?: string
  display?: ProfileDisplayConfig
  mobileDeck?: MobileDeckLayout
}

function sanitizeName(value: unknown): string {
  return typeof value === 'string'
    ? value
        .trim()
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .slice(0, 40)
    : ''
}

function isValidDisplayLine(value: string): boolean {
  let runes = 0
  for (const ch of value) {
    runes += 1
    if (runes > 64) return false
    const code = ch.codePointAt(0)!
    if (code <= 0x1f || code === 0x7f || (code >= 0xd800 && code <= 0xdfff)) return false
  }
  return true
}

function parseOptionalDisplay(value: unknown): ProfileDisplayConfig | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('配置文件中的屏幕设置无效')
  const raw = value as Record<string, unknown>
  if (
    Object.keys(raw).some(key => key !== 'mode' && key !== 'line1' && key !== 'line2') ||
    (raw.mode !== 'auto' && raw.mode !== 'custom') ||
    typeof raw.line1 !== 'string' ||
    !isValidDisplayLine(raw.line1) ||
    typeof raw.line2 !== 'string' ||
    !isValidDisplayLine(raw.line2)
  ) {
    throw new Error('配置文件中的屏幕设置无效')
  }
  return { mode: raw.mode, line1: raw.line1, line2: raw.line2 }
}

export function instanceProfileExportFilename(deviceName: string, profileName?: string, date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  const timestamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  const parts = [deviceName, profileName]
    .map(part =>
      part
        ?.trim()
        .replace(/[^\w\u4e00-\u9fff-]+/g, '-')
        .replace(/^-+|-+$/g, ''),
    )
    .filter(Boolean)
  const slug = parts.join('-') || 'mapping'
  return `axonkey-profile-${slug}-${timestamp}.json`
}

function hasAnyBehavior(triggers: TriggerBehaviors): boolean {
  return triggers.click.length > 0 || triggers.doubleClick.length > 0 || triggers.longPress.length > 0
}

export function createInstanceProfileExport(
  instance: Pick<DeviceInstance, 'kind' | 'enabled'>,
  profile: Pick<InstanceProfile, 'name' | 'behaviors' | 'display' | 'mobileDeck'>,
  pkg: Pick<DeviceSupportPackage, 'inputs'>,
  exportedAt = new Date().toISOString(),
): InstanceMappingTransfer {
  const behaviors: Record<string, TriggerBehaviors> = {}
  const allBehaviors: Behavior[] = []
  const appendInput = (inputId: string, raw: TriggerBehaviors | undefined) => {
    const triggers: TriggerBehaviors = {
      click: Array.isArray(raw?.click) ? structuredClone(raw.click) : [],
      doubleClick: Array.isArray(raw?.doubleClick) ? structuredClone(raw.doubleClick) : [],
      longPress: Array.isArray(raw?.longPress) ? structuredClone(raw.longPress) : [],
    }
    behaviors[inputId] = triggers
    for (const trigger of triggerTypes) allBehaviors.push(...triggers[trigger])
  }
  for (const input of pkg.inputs) {
    appendInput(input.id, profile.behaviors[input.id])
  }
  if (supportsDynamicInputs(instance.kind)) {
    for (const [inputId, raw] of Object.entries(profile.behaviors)) {
      if (Object.prototype.hasOwnProperty.call(behaviors, inputId) || !isValidDynamicInputId(inputId)) continue
      const triggers: TriggerBehaviors = {
        click: Array.isArray(raw?.click) ? structuredClone(raw.click) : [],
        doubleClick: Array.isArray(raw?.doubleClick) ? structuredClone(raw.doubleClick) : [],
        longPress: Array.isArray(raw?.longPress) ? structuredClone(raw.longPress) : [],
      }
      if (!hasAnyBehavior(triggers)) continue
      behaviors[inputId] = triggers
      for (const trigger of triggerTypes) allBehaviors.push(...triggers[trigger])
    }
  }

  const transfer: InstanceMappingTransfer = {
    format: mappingTransferFormat,
    version: mappingTransferVersion,
    exportedAt,
    deviceId: instance.kind,
    enabled: instance.enabled,
    behaviors,
  }
  const minAppVersion = minAppVersionForBehaviors(allBehaviors)
  if (minAppVersion) {
    transfer.version = 3
    transfer.minAppVersion = minAppVersion
  }
  const name = sanitizeName(profile.name)
  if (name) transfer.profileName = name
  if (profile.display) transfer.display = structuredClone(profile.display)
  if (supportsDynamicInputs(instance.kind) && profile.mobileDeck) {
    transfer.mobileDeck = extractMobileDeckLayout(profile.mobileDeck)
  }
  return transfer
}

export function parseInstanceProfileImport(
  value: unknown,
  pkg: Pick<DeviceSupportPackage, 'kind' | 'name' | 'inputs'>,
): ImportedInstanceProfile {
  let parsed: unknown = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value) as unknown
    } catch {
      throw new Error('文件不是有效的 JSON')
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('配置文件数据结构不正确')
  }
  const root = parsed as Record<string, unknown>
  if (root.format === 'axonkey-backup') {
    throw new Error('这是完整数据备份文件，请前往「设置 → 数据备份」导入')
  }
  if (root.format !== mappingTransferFormat || ![mappingTransferVersion, 3].includes(root.version as number)) {
    throw new Error('不是支持的 Axonkey 配置文件')
  }
  if (typeof root.deviceId !== 'string' || !root.deviceId.trim()) {
    throw new Error('配置文件缺少设备型号信息')
  }
  if (root.deviceId !== pkg.kind) {
    const sourceLabel =
      root.deviceId === 'mouse'
        ? '系统鼠标'
        : (getSupportPackages().find(item => item.kind === root.deviceId)?.name ?? root.deviceId)
    throw new Error(`此配置文件属于「${sourceLabel}」，无法导入到「${pkg.name}」`)
  }
  const rawBehaviors = root.behaviors
  if (!rawBehaviors || typeof rawBehaviors !== 'object' || Array.isArray(rawBehaviors)) {
    throw new Error('配置文件缺少按键映射数据')
  }
  const validInputIds = new Set(pkg.inputs.map(input => input.id))
  const allowDynamicInputs = supportsDynamicInputs(pkg.kind)
  const behaviors: Record<string, TriggerBehaviors> = Object.fromEntries(
    pkg.inputs.map(input => [input.id, emptyTriggers()]),
  )
  for (const [inputId, rawTriggers] of Object.entries(rawBehaviors as Record<string, unknown>)) {
    const isCurrentPageInput = validInputIds.has(inputId)
    if (!isCurrentPageInput && !(allowDynamicInputs && isValidDynamicInputId(inputId))) {
      throw new Error(`配置文件包含当前设备不支持的按键（${inputId}）`)
    }
    if (!rawTriggers || typeof rawTriggers !== 'object' || Array.isArray(rawTriggers)) {
      throw new Error('配置文件中的按键触发数据不正确')
    }
    const triggers = rawTriggers as Record<string, unknown>
    if (Object.keys(triggers).some(trigger => !(triggerTypes as readonly string[]).includes(trigger))) {
      throw new Error('配置文件包含不支持的触发方式')
    }
    const ids = new Set<string>()
    const parsedTriggers: TriggerBehaviors = emptyTriggers()
    for (const trigger of triggerTypes) {
      const list = triggers[trigger]
      if (!Array.isArray(list)) {
        throw new Error('配置文件中的按键序列不完整')
      }
      parsedTriggers[trigger] = list.map(entry => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new Error('配置文件包含不支持或不完整的行为，请升级 Axonkey 后重试')
        }
        const rawEntry = entry as Record<string, unknown>
        const normalized = normalizeBehavior(rawEntry)
        if (
          !normalized ||
          Object.entries(normalized).some(([key, val]) => JSON.stringify(rawEntry[key]) !== JSON.stringify(val))
        ) {
          throw new Error(`配置文件包含不支持或不完整的行为 ${String(rawEntry.type)}，请升级 Axonkey 后重试`)
        }
        if (ids.has(normalized.id)) {
          throw new Error('配置文件中同一按键存在重复的行为 ID')
        }
        ids.add(normalized.id)
        return normalized
      })
    }
    if (isCurrentPageInput || hasAnyBehavior(parsedTriggers)) {
      behaviors[inputId] = parsedTriggers
    }
  }

  const display = parseOptionalDisplay(root.display)
  let mobileDeck: MobileDeckLayout | undefined
  if (root.mobileDeck !== undefined) {
    if (!allowDynamicInputs) {
      throw new Error('仅 Axonkey Mobile 配置文件支持移动端组件布局')
    }
    mobileDeck = parseMobileDeckLayout(root.mobileDeck)
  }
  const profileName = sanitizeName(root.profileName)
  return {
    behaviors,
    enabled: typeof root.enabled === 'boolean' ? root.enabled : undefined,
    ...(profileName ? { profileName } : {}),
    ...(display ? { display } : {}),
    ...(mobileDeck ? { mobileDeck } : {}),
  }
}

const cachedMobileDeckStorageKey = 'axonkey.mobile.cachedDeck.v1'

export function resolveCachedMobileDeckLayout(): MobileDeckLayout | undefined {
  if (typeof window === 'undefined' || !('localStorage' in window)) return undefined
  try {
    const raw = window.localStorage.getItem(cachedMobileDeckStorageKey)
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as { snapshot?: unknown } | null
    if (!parsed?.snapshot) return undefined
    return parseMobileDeckLayout(parsed.snapshot)
  } catch {
    return undefined
  }
}

export function resolveImportPreviewInputs(
  kind: DeviceKind,
  inputs: readonly { id: string; label: string }[],
  mobileDeck?: MobileDeckLayout,
): readonly { id: string; label: string }[] {
  if (!supportsDynamicInputs(kind)) return inputs
  const byId = new Map<string, { id: string; label: string }>()
  for (const page of mobileDeck?.pages ?? []) {
    for (const tile of page.tiles ?? []) {
      const id = typeof tile.id === 'string' ? tile.id.trim() : ''
      const label = typeof tile.label === 'string' ? tile.label.trim() : ''
      if (id && !byId.has(id)) byId.set(id, { id, label: label || id })
    }
  }
  for (const input of inputs) {
    if (!byId.has(input.id)) byId.set(input.id, { id: input.id, label: input.label })
  }
  if (typeof window !== 'undefined' && 'localStorage' in window) {
    try {
      const raw = window.localStorage.getItem(cachedMobileDeckStorageKey)
      const parsed = raw
        ? (JSON.parse(raw) as { snapshot?: { pages?: { tiles?: { id?: unknown; label?: unknown }[] }[] } })
        : null
      for (const page of parsed?.snapshot?.pages ?? []) {
        for (const tile of page.tiles ?? []) {
          const id = typeof tile.id === 'string' ? tile.id.trim() : ''
          const label = typeof tile.label === 'string' ? tile.label.trim() : ''
          if (id && !byId.has(id)) byId.set(id, { id, label: label || id })
        }
      }
    } catch {
      /* Ignore malformed cached deck or restricted storage */
    }
  }
  const bundled = bundledSupportPackages.find(item => item.kind === kind)
  for (const input of bundled?.inputs ?? []) {
    if (!byId.has(input.id)) byId.set(input.id, { id: input.id, label: input.label })
  }
  return Array.from(byId.values())
}

export function uniqueInstanceProfileName(
  baseName: string,
  existing: readonly Pick<InstanceProfile, 'name'>[],
): string {
  const clean = sanitizeName(baseName) || '导入配置'
  const existingNames = new Set(existing.map(profile => profile.name.trim().toLowerCase()))
  if (!existingNames.has(clean.toLowerCase())) return clean
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const suffixText = ` ${suffix}`
    const candidate = `${clean.slice(0, Math.max(1, 40 - suffixText.length))}${suffixText}`
    if (!existingNames.has(candidate.toLowerCase())) return candidate
  }
  return clean
}

export function applyImportedInstanceProfile(
  instance: DeviceInstance,
  imported: ImportedInstanceProfile,
  options: {
    mode: 'new' | 'overwrite'
    name: string
    targetProfileId: string
    appId?: string
  },
): { instance: DeviceInstance; profileName: string } {
  if (options.mode === 'overwrite') {
    const target = instance.profiles.find(item => item.id === options.targetProfileId)
    if (!target) throw new Error('目标配置文件已不存在')
    return {
      profileName: target.name,
      instance: {
        ...instance,
        profiles: instance.profiles.map(item =>
          item.id === target.id
            ? {
                ...item,
                behaviors: structuredClone(imported.behaviors),
                ...(imported.display ? { display: structuredClone(imported.display) } : {}),
                ...(imported.mobileDeck ? { mobileDeck: structuredClone(imported.mobileDeck) } : {}),
              }
            : item,
        ),
      },
    }
  }

  const id = crypto.randomUUID()
  const profileName = uniqueInstanceProfileName(options.name, instance.profiles)
  const fallbackMobileDeck =
    !imported.mobileDeck && supportsDynamicInputs(instance.kind)
      ? (instance.profiles.find(item => item.id === options.targetProfileId)?.mobileDeck ??
        instance.profiles.find(item => item.id === instance.activeProfileId)?.mobileDeck)
      : undefined
  const resolvedMobileDeck = imported.mobileDeck ?? fallbackMobileDeck
  const nextProfile: InstanceProfile = {
    id,
    name: profileName,
    behaviors: structuredClone(imported.behaviors),
    ...(imported.display ? { display: structuredClone(imported.display) } : {}),
    ...(resolvedMobileDeck ? { mobileDeck: structuredClone(resolvedMobileDeck) } : {}),
  }
  const nextInstance: DeviceInstance = {
    ...instance,
    activeProfileId: id,
    profiles: [...instance.profiles, nextProfile],
  }
  const applicationProfile = options.appId
    ? instance.applicationProfiles?.find(binding => binding.application.id === options.appId)
    : undefined
  return {
    profileName,
    instance: applicationProfile
      ? setApplicationProfile(
          { ...nextInstance, activeProfileId: instance.activeProfileId },
          applicationProfile.application,
          id,
        )
      : nextInstance,
  }
}
