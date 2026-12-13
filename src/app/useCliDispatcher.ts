import { useCallback, type MutableRefObject } from 'react'
import { invoke } from '@tauri-apps/api/core'
import appPackage from '../../package.json'
import { profilesStorageKey, settingsStorageKey } from '../appConfig'
import { appStorage, flushAppStorage } from '../appStorage'
import type { Platform } from '../appTypes'
import { highRiskBehaviorTypes, type HighRiskBehaviorType, type TriggerBehaviors } from '../behaviorModel'
import { cliSchema, type CliRequest } from '../cliContract'
import type { CatalogDeviceModel } from '../cloud/deviceModelCatalog'
import { mouseInputs } from '../components/MouseMapping'
import { composeActiveProfileBehaviors, snapshotDeviceProfiles } from '../deviceProfiles'
import { getPresetsForDevice } from '../devices/bundledPresets'
import {
  InstanceCliError,
  normalizeCliDeviceSelector,
  processInstanceCliRequest,
  resolveCliInstance,
} from '../devices/integration/instanceCli'
import { getSupportPackages } from '../devices/integration/model'
import type { DeviceController } from '../devices/integration/useDeviceInstances'
import { devices } from '../devices/registry'
import { processMouseCliRequest } from '../mouseCli'
import { effectiveMouseProfileId, mouseApplicationProfile } from '../mouseProfiles'
import { logError } from '../runtimeLogging'
import { useCliRequests } from '../useCliRequests'
import type { useForegroundApplications } from '../useForegroundApplications'
import type { MouseProfilesController } from './useMouseProfiles'

export const cliAllowHighRiskBehaviorsStorageKey = 'axonkey.cli-allow-high-risk-behaviors.v1'

export function isCliHighRiskBehaviorsAllowed(storage: Pick<Storage, 'getItem'> = appStorage): boolean {
  try {
    const raw = storage.getItem(cliAllowHighRiskBehaviorsStorageKey)
    return raw === '1' || raw === 'true'
  } catch {
    return false
  }
}

export function setCliHighRiskBehaviorsAllowed(
  enabled: boolean,
  storage: Pick<Storage, 'setItem' | 'removeItem'> = appStorage,
): void {
  if (enabled) storage.setItem(cliAllowHighRiskBehaviorsStorageKey, '1')
  else storage.removeItem(cliAllowHighRiskBehaviorsStorageKey)
}

function collectHighRiskCliTypes(params: CliParams): HighRiskBehaviorType[] {
  const raw = params.sequence ?? params.actions ?? (params.action === undefined ? [] : [params.action])
  if (!Array.isArray(raw)) return []
  const found: HighRiskBehaviorType[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const type = (entry as Record<string, unknown>).type
    if (
      typeof type === 'string' &&
      (highRiskBehaviorTypes as readonly string[]).includes(type) &&
      !found.includes(type as HighRiskBehaviorType)
    ) {
      found.push(type as HighRiskBehaviorType)
    }
  }
  return found
}

function assertCliHighRiskWriteAllowed(method: string, params: CliParams) {
  if (method !== 'mapping.set') return
  const highRiskTypes = collectHighRiskCliTypes(params)
  if (highRiskTypes.length === 0 || isCliHighRiskBehaviorsAllowed()) return
  throw new CliOperationError(
    'high_risk_behavior_blocked',
    `默认禁止通过 CLI 写入高危外部执行行为（${highRiskTypes.join('、')}）。请在应用中手动配置，或显式开启 CLI 高危行为写入许可后再试。`,
  )
}

type CliParams = Record<string, unknown>

class CliOperationError extends Error {
  code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

async function loadCliKeymapSvg(url: string) {
  const dataPrefix = 'data:image/svg+xml;charset=utf-8,'
  if (url.startsWith(dataPrefix)) {
    return decodeURIComponent(url.slice(dataPrefix.length))
  }
  const response = await fetch(new URL(url, window.location.href))
  if (!response.ok) throw new Error(`无法读取键位图 SVG（HTTP ${response.status}）`)
  return response.text()
}

function cliParams(value: unknown): CliParams {
  if (value === null || value === undefined) return {}
  if (typeof value !== 'object' || Array.isArray(value))
    throw new CliOperationError('invalid_arguments', 'params 必须是对象')
  return value as CliParams
}

function cliPlatform(platform: Platform): 'windows' | 'macos' {
  return platform === 'macos' ? 'macos' : 'windows'
}

export function useCliDispatcher({
  nativeRuntime,
  platform,
  platformReady,
  deviceInstances,
  catalogModelsRef,
  foregroundApplications,
  mouseProfiles,
}: {
  nativeRuntime: boolean
  platform: Platform
  platformReady: boolean
  deviceInstances: DeviceController
  catalogModelsRef: MutableRefObject<ReadonlyMap<string, CatalogDeviceModel>>
  foregroundApplications: ReturnType<typeof useForegroundApplications>
  mouseProfiles: MouseProfilesController
}) {
  const {
    enabled,
    mouseEnabled,
    setMouseEnabled,
    mouseApplicationProfileSwitching,
    setMouseApplicationProfileSwitching,
    mouseEditingApplicationId,
    setProfiles,
    setActiveProfileIds,
    setMouseGlobalProfileId,
    dispatchBehaviorHistory,
    profileStateRef,
    mouseGlobalProfileRef,
    inputSettingsRef,
    syncInputSettings,
  } = mouseProfiles

  const processCliRequest = useCallback(
    async (request: CliRequest) => {
      const respond = async (response: Record<string, unknown>) => {
        await invoke('cli_write_response', {
          response: {
            protocol: cliSchema,
            id: request.id,
            ...response,
          },
        })
      }
      try {
        if (request.protocol !== cliSchema) throw new CliOperationError('invalid_arguments', '不支持的 CLI 协议版本')
        const params = cliParams(request.params)
        assertCliHighRiskWriteAllowed(request.method, params)
        const platformName = cliPlatform(platform)
        const snapshot = await deviceInstances.refresh(true)
        const instanceContext = {
          platform: platformName,
          snapshot,
          update: deviceInstances.update,
          catalogModels: catalogModelsRef.current,
        }
        const sharedMethod = ['capabilities', 'status', 'keymap.get'].includes(request.method)
        const systemMouseTarget = normalizeCliDeviceSelector(params.device) === 'mouse' && params.instance === undefined
        if (request.method === 'device.list' || (!sharedMethod && !systemMouseTarget)) {
          const result = await processInstanceCliRequest(request.method, params, instanceContext)
          await respond({ ok: true, result })
          return
        }
        if (snapshot.error) throw new CliOperationError('app_error', snapshot.error)
        const cliDevices = [
          ...getSupportPackages().map(item => ({
            id: item.kind,
            name: item.name,
            model: item.model,
            inputKind: 'button',
            inputIds: item.inputs.map(input => input.id),
            buttons: item.remoteView?.buttons,
            remoteView: item.remoteView,
          })),
          devices.find(item => item.id === 'mouse')!,
        ]
        if (request.method === 'capabilities') {
          await respond({
            ok: true,
            result: {
              schema: cliSchema,
              applications: foregroundApplications,
              platform: platformName,
              appVersion: appPackage.version,
              highRiskWritePolicy: isCliHighRiskBehaviorsAllowed() ? 'allowed' : 'blocked_by_default',
              triggers: ['click', 'doubleClick', 'longPress'],
              sequence: {
                type: 'array',
                description: '按顺序执行的行为；空数组表示保留原始输入',
              },
              behaviors: [
                { type: 'key', fields: ['key'] },
                { type: 'shortcut', fields: ['keys'] },
                { type: 'wheel', fields: ['direction'] },
                { type: 'mouse', fields: ['button'] },
                { type: 'cursorMove', fields: ['direction', 'distance'], distance: { min: 1, max: 500 } },
                { type: 'paste', fields: ['text'], optionalFields: ['title'] },
                { type: 'typeText', fields: ['text'], optionalFields: ['title'] },
                { type: 'copyText', fields: ['text'], optionalFields: ['title'] },
                { type: 'delay', fields: ['ms'], ms: { min: 0, max: 300000 } },
                { type: 'openApp', fields: ['path'] },
                { type: 'openPath', fields: ['path'] },
                { type: 'openWebsite', fields: ['url'] },
                { type: 'runCommand', fields: ['command'], optionalFields: ['workingDirectory', 'title'] },
                {
                  type: 'httpRequest',
                  fields: ['method', 'url'],
                  optionalFields: ['headers', 'body', 'title'],
                  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
                },
                {
                  type: 'switchProfile',
                  fields: ['direction', 'wrap'],
                  scope: 'instanceProfiles',
                  exclusive: true,
                  inheritedByNewProfiles: true,
                },
                {
                  type: 'quickOverlay',
                  fields: ['profileId'],
                  description: '按触发方式唤起快捷交互窗；必须为唯一行为',
                  exclusive: true,
                },
                {
                  type: 'clipboardOverlay',
                  optionalFields: ['action'],
                  actions: ['paste', 'copyText'],
                  description:
                    '按触发方式唤起剪贴板浮窗列表（由新到旧），支持上下切换并按确认键粘贴或复制；必须为唯一行为',
                  exclusive: true,
                },
                { type: 'disabled', fields: [] },
              ],
              devices: cliDevices.map(item => ({
                id: item.id,
                name: item.name,
                model: item.model,
                inputKind: item.inputKind,
                presetCount:
                  item.id === 'mouse'
                    ? 0
                    : getPresetsForDevice(item.id, catalogModelsRef.current.get(item.id) ?? null, platformName).length,
                keymap: item.remoteView
                  ? { method: 'keymap.get', format: 'svg' }
                  : { method: 'keymap.get', format: null, coordinateSystem: 'semantic-inputs' },
                inputs: item.inputIds.map(inputId => {
                  const button = item.buttons?.find(candidate => candidate.id === inputId)
                  return { id: inputId, label: button?.label ?? inputId }
                }),
              })),
              targeting: { instance: '--instance <id>', device: '--device <kind>（必须只有一个匹配实例）' },
              operations: [
                'device.list',
                'device.toggle',
                'preset.list',
                'preset.apply',
                'profile.list',
                'profile.create',
                'profile.activate',
                'profile.rename',
                'profile.duplicate',
                'profile.delete',
                'profile.prompt-mode',
                'profile.application-list',
                'profile.application-set',
                'profile.application-remove',
                'profile.application-toggle',
                'mapping.list',
                'mapping.get',
                'mapping.set',
                'mapping.clear',
                'shortcut.list',
                'shortcut.get',
                'shortcut.set',
                'shortcut.clear',
                'keymap.get',
              ],
              instances: (await processInstanceCliRequest('device.list', {}, instanceContext)).devices,
              profiles: Object.fromEntries([
                ...snapshot.store.instances.map(instance => [
                  instance.id,
                  instance.profiles.map(profile => ({
                    id: profile.id,
                    name: profile.name,
                    active: profile.id === instance.activeProfileId,
                    ...(profile.quick ? { quick: true } : {}),
                    ...(profile.quick && profile.promptMode ? { promptMode: true } : {}),
                  })),
                ]),
                [
                  'mouse',
                  snapshotDeviceProfiles(
                    profileStateRef.current.profiles,
                    profileStateRef.current.activeProfileIds,
                    profileStateRef.current.behaviors,
                  )
                    .filter(profile => profile.deviceId === 'mouse')
                    .map(profile => ({
                      id: profile.id,
                      name: profile.name,
                      active: profile.id === mouseGlobalProfileRef.current,
                      ...(profile.quick ? { quick: true } : {}),
                      ...(profile.quick && profile.promptMode ? { promptMode: true } : {}),
                    })),
                ],
              ]),
            },
          })
          return
        }
        if (request.method === 'status') {
          await respond({
            ok: true,
            result: {
              schema: cliSchema,
              appVersion: appPackage.version,
              platform: platformName,
              mappingEnabled: enabled,
              mouseEnabled,
              revision: snapshot.store.revision,
              instances: (await processInstanceCliRequest('device.list', {}, instanceContext)).devices,
            },
          })
          return
        }
        if (request.method === 'keymap.get') {
          const selector = normalizeCliDeviceSelector(params.device)
          let instance = params.instance !== undefined || !selector ? resolveCliInstance(params, snapshot) : null
          let device = cliDevices.find(item => item.id.toLowerCase() === (instance?.kind.toLowerCase() ?? selector))
          if (!device) {
            instance = resolveCliInstance(params, snapshot)
            device = cliDevices.find(item => item.id.toLowerCase() === instance!.kind.toLowerCase())
          }
          if (!device) {
            throw new InstanceCliError('invalid_target', `当前版本不支持设备型号：${instance?.kind ?? selector}`)
          }
          const remoteView = device.remoteView
          const artwork = remoteView
            ? {
                format: 'svg',
                url: remoteView.artworkUrl,
                ariaLabel: remoteView.ariaLabel,
                viewBox: remoteView.viewBox,
                svg: await loadCliKeymapSvg(remoteView.artworkUrl),
              }
            : null
          const keys = device.inputIds.map(inputId => {
            const button = device.buttons?.find(candidate => candidate.id === inputId)
            const mouseInput = mouseInputs.find(candidate => candidate.id === inputId)
            const region = remoteView?.keyRegions[inputId]
            const normalized =
              remoteView && region
                ? {
                    x: region.anchor.x / remoteView.viewBox.width,
                    y: region.anchor.y / remoteView.viewBox.height,
                  }
                : null
            const verticalZone = normalized
              ? normalized.y < 1 / 3
                ? 'upper'
                : normalized.y < 2 / 3
                  ? 'middle'
                  : 'lower'
              : null
            const horizontalZone = normalized
              ? normalized.x < 1 / 3
                ? 'left'
                : normalized.x < 2 / 3
                  ? 'center'
                  : 'right'
              : null
            return {
              id: inputId,
              label: button?.label ?? mouseInput?.label ?? inputId,
              short: button?.short ?? null,
              side: button?.side ?? null,
              position:
                button && remoteView
                  ? {
                      percent: { x: button.x, y: button.y },
                      viewBox: region?.anchor ?? null,
                      normalized,
                      zone: { vertical: verticalZone, horizontal: horizontalZone },
                    }
                  : null,
              regionPath: region?.path ?? null,
              regionTransform: region?.transform ?? null,
              context: mouseInput?.contextLabel ?? null,
            }
          })
          await respond({
            ok: true,
            result: {
              schema: cliSchema,
              device: { id: device.id, name: device.name, model: device.model, inputKind: device.inputKind },
              instance: instance ? { id: instance.id, kind: instance.kind, name: instance.name } : null,
              artwork,
              layout: remoteView
                ? {
                    coordinateSystem: 'svg-viewBox',
                    origin: 'top-left',
                    percentRange: { x: [0, 100], y: [0, 100] },
                    verticalZones: {
                      upper: [0, 33.333],
                      middle: [33.333, 66.667],
                      lower: [66.667, 100],
                    },
                  }
                : { coordinateSystem: 'semantic-inputs' },
              keys,
            },
          })
          return
        }
        if (request.method === 'device.toggle') {
          if (params.dryRun !== undefined && typeof params.dryRun !== 'boolean') {
            throw new CliOperationError('invalid_arguments', 'dryRun 必须是布尔值')
          }
          if (typeof params.enabled !== 'boolean') {
            throw new CliOperationError('invalid_arguments', '启用或停用鼠标映射需要 --on 或 --off')
          }
          const dryRun = params.dryRun === true
          const nextEnabled = params.enabled === true
          if (!dryRun) {
            const storedRaw = appStorage.getItem(settingsStorageKey)
            if (storedRaw) {
              try {
                const parsed = JSON.parse(storedRaw) as Record<string, unknown>
                appStorage.setItem(settingsStorageKey, JSON.stringify({ ...parsed, mouseEnabled: nextEnabled }))
              } catch {
                /* ignore malformed cache; React effect will rewrite */
              }
            }
            await flushAppStorage()
            await syncInputSettings({ ...inputSettingsRef.current, mouseEnabled: nextEnabled })
            setMouseEnabled(nextEnabled)
          }
          await respond({
            ok: true,
            result: {
              device: 'mouse',
              before: mouseEnabled,
              enabled: nextEnabled,
              ...(dryRun ? { dryRun: true } : { applied: true, saved: true }),
            },
          })
          return
        }
        const result = await processMouseCliRequest(
          request.method,
          params,
          {
            ...profileStateRef.current,
            globalProfileId: mouseGlobalProfileRef.current,
            autoSwitching: mouseApplicationProfileSwitching,
          },
          platformName,
          async next => {
            const edited = mouseApplicationProfile(next.profiles, mouseEditingApplicationId)?.id ?? next.globalProfileId
            const editorIds = { ...next.activeProfileIds, mouse: edited }
            const editorBehaviors = composeActiveProfileBehaviors(next.profiles, editorIds)
            const runtimeId = effectiveMouseProfileId(
              next.profiles,
              next.globalProfileId,
              next.autoSwitching,
              foregroundApplications.current?.id,
            )
            const runtime = composeActiveProfileBehaviors(next.profiles, { ...editorIds, mouse: runtimeId })
            appStorage.setItem(
              profilesStorageKey,
              JSON.stringify({
                version: 2,
                migrationReviewed: true,
                profiles: next.profiles,
                activeProfileIds: { ...editorIds, mouse: next.globalProfileId },
                applicationProfileSwitching: { mouse: next.autoSwitching },
              }),
            )
            await flushAppStorage()
            profileStateRef.current = {
              profiles: next.profiles,
              activeProfileIds: editorIds,
              behaviors: editorBehaviors,
            }
            mouseGlobalProfileRef.current = next.globalProfileId
            setProfiles(next.profiles)
            setActiveProfileIds(editorIds)
            setMouseGlobalProfileId(next.globalProfileId)
            setMouseApplicationProfileSwitching(next.autoSwitching)
            dispatchBehaviorHistory({ type: 'replace', present: editorBehaviors })
            const cliQuickProfiles = next.profiles.map(profile => {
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
            await syncInputSettings({
              ...inputSettingsRef.current,
              behaviors: runtime,
              quickProfiles: cliQuickProfiles,
            })
          },
        )
        await respond({ ok: true, result })
      } catch (error) {
        const code = error instanceof CliOperationError || error instanceof InstanceCliError ? error.code : 'app_error'
        const message = error instanceof Error ? error.message : String(error)
        try {
          await respond({ ok: false, error: { code, message } })
        } catch (responseError) {
          logError('Failed to write CLI response', responseError)
        }
      }
    },
    [
      catalogModelsRef,
      deviceInstances.refresh,
      deviceInstances.update,
      dispatchBehaviorHistory,
      enabled,
      foregroundApplications,
      inputSettingsRef,
      mouseApplicationProfileSwitching,
      mouseEditingApplicationId,
      mouseEnabled,
      mouseGlobalProfileRef,
      platform,
      profileStateRef,
      setActiveProfileIds,
      setMouseApplicationProfileSwitching,
      setMouseEnabled,
      setMouseGlobalProfileId,
      setProfiles,
      syncInputSettings,
    ],
  )

  useCliRequests(nativeRuntime && platformReady, processCliRequest)
}
