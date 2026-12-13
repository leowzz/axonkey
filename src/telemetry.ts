import { appStorage } from './appStorage.ts'

export const telemetryPreferenceStorageKey = 'axonkey.telemetry-enabled.v1'

export const allowedTelemetryEvents: ReadonlySet<string> = new Set([
  'windows_hid_driver_install',
  'voice_recording_start',
])

type AegisLike = {
  reportEvent: (name: string) => void
  destroy?: () => void
}

let configuredRumId: string | undefined
let tencentRum: AegisLike | null = null
let initializing: Promise<void> | null = null

export function isAnonymousTelemetryEnabled(storage: Pick<Storage, 'getItem'> = appStorage): boolean {
  try {
    return storage.getItem(telemetryPreferenceStorageKey) === '1'
  } catch {
    return false
  }
}

export function setAnonymousTelemetryEnabled(
  enabled: boolean,
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = appStorage,
): void {
  try {
    if (enabled) storage.setItem(telemetryPreferenceStorageKey, '1')
    else storage.removeItem(telemetryPreferenceStorageKey)
  } catch {
    // Telemetry preference persistence must never disrupt app controls.
  }

  if (enabled) {
    if (configuredRumId) void initializeTencentRum(configuredRumId, storage)
  } else {
    try {
      tencentRum?.destroy?.()
    } catch {
      // Ignore teardown errors.
    }
    tencentRum = null
    initializing = null
  }
}

function isWhitelistedAnonymousEvent(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false
  const record = payload as Record<string, unknown>
  const name = typeof record.msg === 'string' ? record.msg : typeof record.name === 'string' ? record.name : ''
  return allowedTelemetryEvents.has(name)
}

export async function initializeTencentRum(
  id: string | undefined,
  storage: Pick<Storage, 'getItem'> = appStorage,
): Promise<void> {
  const rumId = id?.trim()
  configuredRumId = rumId || undefined
  if (!rumId || !isAnonymousTelemetryEnabled(storage)) return
  if (tencentRum) return
  if (initializing) return initializing

  initializing = (async () => {
    try {
      const { default: Aegis } = await import('aegis-web-sdk')
      if (!isAnonymousTelemetryEnabled(storage) || configuredRumId !== rumId) return
      tencentRum = new Aegis({
        id: rumId,
        reportApiSpeed: false,
        reportAssetSpeed: false,
        onError: false,
        pagePerformance: false,
        webVitals: false,
        spa: false,
        beforeReport: (logs: unknown) => {
          if (!isAnonymousTelemetryEnabled(storage)) return false
          if (Array.isArray(logs)) {
            const filtered = logs.filter(isWhitelistedAnonymousEvent)
            return filtered.length > 0 ? filtered : false
          }
          return isWhitelistedAnonymousEvent(logs) ? logs : false
        },
        beforeReportSpeed: () => false,
      }) as unknown as AegisLike
    } catch {
      tencentRum = null
    } finally {
      initializing = null
    }
  })()

  return initializing
}

export function reportTencentEvent(name: string) {
  if (!allowedTelemetryEvents.has(name) || !isAnonymousTelemetryEnabled()) return
  const report = () => {
    try {
      if (!isAnonymousTelemetryEnabled()) return
      tencentRum?.reportEvent(name)
    } catch {
      // Telemetry must never interfere with the application flow.
    }
  }

  globalThis.setTimeout(report, 0)
}
