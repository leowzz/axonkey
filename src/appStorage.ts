import { invoke } from '@tauri-apps/api/core'
import { logError } from './runtimeLogging.ts'

export const storageMigrationMarkerKey = 'axonkey.storage-migrated.v1'

export const persistedConfigKeys = [
  'axonkey.settings.v1',
  'axonkey.mapping-profiles.v1',
  'axonkey.mapping-profiles.v2',
  'axonkey.saved-sequences.v1',
  'axonkey.audio-settings.v2',
  'axonkey.ui-state.v1',
  'axonkey.theme.v1',
  'axonkey.telemetry-enabled.v1',
  'axonkey.cli-allow-high-risk-behaviors.v1',
  'axonkey.cloud-exclude-high-risk.v1',
  'axonkey.cloud-profile-metadata.v1',
  'axonkey.cloud-installation.v1',
  'axonkey.cloud-computer-name.v1',
  'axonkey.relay.v1',
  'axonkey.device-input-selection.v1',
  'axonkey.mapping-panel-layout.v1',
  'axonkey.device-hub-card-order.v1',
  'axonkey.device-hub-discovered-expanded.v1',
  'axonkey.remote-interaction-hint.v1',
] as const

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
type InvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>

const maxBackgroundRetries = 3
const retryBaseDelayMs = 200
const cloudIgnoredStorageKeys = new Set(['axonkey.relay.v1', 'axonkey.cloud-profile-metadata.v1'])

let nativeHydrated = false
let lifecycleBound = false
let activeInvoke: InvokeFn = invoke
const memory = new Map<string, string>()
const pendingUpdates = new Map<string, string | null>()
let flushScheduled = false
let writeChain: Promise<void> = Promise.resolve()
let activeWrite: Promise<void> | null = null
let retryTimer: ReturnType<typeof setTimeout> | null = null
let consecutiveFailures = 0
let storageRevision = 0

function bumpStorageRevision(key: string) {
  if (!cloudIgnoredStorageKeys.has(key)) {
    storageRevision += 1
  }
}

export function getAppStorageRevision(): number {
  return storageRevision
}

function clearRetryTimer() {
  if (retryTimer !== null) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
}

function scheduleRetry() {
  if (retryTimer !== null || !pendingUpdates.size || consecutiveFailures > maxBackgroundRetries) return
  const delayMs = retryBaseDelayMs * 2 ** Math.max(0, consecutiveFailures - 1)
  retryTimer = setTimeout(() => {
    retryTimer = null
    if (!nativeHydrated || !pendingUpdates.size) return
    void enqueueFlush(false).catch(() => {})
  }, delayMs)
  const maybeNodeTimer = retryTimer as unknown as { unref?: () => void }
  maybeNodeTimer?.unref?.()
}

function bindLifecycleFlush() {
  if (lifecycleBound || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  lifecycleBound = true
  window.addEventListener('pagehide', () => {
    void flushAppStorage().catch(() => {})
  })
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') void flushAppStorage().catch(() => {})
    })
  }
}

function fallbackStorage(): StorageLike {
  if (typeof window !== 'undefined' && 'localStorage' in window) {
    const store = window.localStorage
    if (!store) throw new Error('localStorage is unavailable')
    return store
  }
  if (typeof localStorage !== 'undefined' && localStorage) {
    return localStorage
  }
  throw new Error('localStorage is unavailable')
}

function tryLegacyLocalStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
  } catch {
    // Ignore restricted WebView storage environments.
  }
  return null
}

function enqueueFlush(isExplicitFlush = false): Promise<void> {
  if (!pendingUpdates.size) return activeWrite ?? Promise.resolve()
  clearRetryTimer()
  const batch = Object.fromEntries(pendingUpdates.entries())
  pendingUpdates.clear()
  const call = activeInvoke
  const nextWrite = writeChain.then(async () => {
    try {
      await call<void>('update_app_config', { updates: batch })
      consecutiveFailures = 0
    } catch (error) {
      for (const [key, value] of Object.entries(batch)) {
        if (!pendingUpdates.has(key)) pendingUpdates.set(key, value)
      }
      consecutiveFailures += 1
      logError('Failed to persist app configuration to data directory', error)
      if (!isExplicitFlush && consecutiveFailures <= maxBackgroundRetries) {
        scheduleRetry()
      }
      throw error
    }
  })
  activeWrite = nextWrite
  // Keep writeChain recoverable for subsequent queued writes; callers observe real failures via activeWrite/nextWrite.
  writeChain = nextWrite
    .catch(() => {})
    .finally(() => {
      if (activeWrite === nextWrite) activeWrite = null
    })
  return nextWrite
}

function scheduleFlush() {
  if (flushScheduled) return
  clearRetryTimer()
  flushScheduled = true
  queueMicrotask(() => {
    flushScheduled = false
    void enqueueFlush(false).catch(() => {})
  })
}

export const appStorage: StorageLike = {
  getItem(key: string): string | null {
    if (!nativeHydrated) return fallbackStorage().getItem(key)
    return memory.get(key) ?? null
  },

  setItem(key: string, value: string): void {
    const normalized = String(value)
    if (!nativeHydrated) {
      const store = fallbackStorage()
      if (store.getItem(key) !== normalized) bumpStorageRevision(key)
      store.setItem(key, normalized)
      return
    }
    if (memory.get(key) === normalized && !pendingUpdates.has(key)) return
    memory.set(key, normalized)
    pendingUpdates.set(key, normalized)
    bumpStorageRevision(key)
    consecutiveFailures = 0
    scheduleFlush()
  },

  removeItem(key: string): void {
    if (!nativeHydrated) {
      const store = fallbackStorage()
      if (store.getItem(key) !== null) bumpStorageRevision(key)
      store.removeItem(key)
      return
    }
    const hadKey = memory.delete(key)
    if (hadKey || pendingUpdates.has(key)) {
      pendingUpdates.set(key, null)
      bumpStorageRevision(key)
      consecutiveFailures = 0
      scheduleFlush()
    }
    tryLegacyLocalStorage()?.removeItem(key)
  },
}

export async function flushAppStorage(): Promise<void> {
  if (!nativeHydrated) return
  clearRetryTimer()
  flushScheduled = false
  if (activeWrite) {
    await activeWrite
  }
  while (pendingUpdates.size > 0) {
    clearRetryTimer()
    flushScheduled = false
    await enqueueFlush(true)
  }
}

export async function bootstrapAppStorage(options?: {
  invokeFn?: InvokeFn
  legacyStorage?: StorageLike | null
  forceNative?: boolean
}): Promise<void> {
  const isNative = options?.forceNative ?? (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window)
  if (!isNative) {
    nativeHydrated = false
    return
  }

  activeInvoke = options?.invokeFn ?? invoke
  memory.clear()
  pendingUpdates.clear()

  try {
    const loaded = await activeInvoke<Record<string, string>>('load_app_config')
    for (const [key, value] of Object.entries(loaded ?? {})) {
      if (typeof value === 'string') memory.set(key, value)
    }
  } catch (error) {
    nativeHydrated = false
    logError('Failed to load native app storage; falling back to WebView localStorage', error)
    return
  }

  nativeHydrated = true
  bindLifecycleFlush()

  if (memory.get(storageMigrationMarkerKey) !== '1') {
    const legacy = options?.legacyStorage === undefined ? tryLegacyLocalStorage() : options.legacyStorage
    const migrated: Record<string, string> = {}
    if (legacy) {
      for (const key of persistedConfigKeys) {
        let legacyValue: string | null = null
        try {
          legacyValue = legacy.getItem(key)
        } catch {
          legacyValue = null
        }
        if (legacyValue === null || memory.has(key)) continue
        memory.set(key, legacyValue)
        migrated[key] = legacyValue
      }
    }
    memory.set(storageMigrationMarkerKey, '1')
    migrated[storageMigrationMarkerKey] = '1'

    try {
      await activeInvoke<void>('update_app_config', { updates: migrated })
    } catch (error) {
      // Keep hydrated values in memory and queue retry on next flush; legacy localStorage stays untouched.
      for (const [key, value] of Object.entries(migrated)) {
        if (!pendingUpdates.has(key)) pendingUpdates.set(key, value)
      }
      consecutiveFailures = 1
      scheduleRetry()
      logError('Failed to persist migrated legacy localStorage config; queued for retry', error)
    }
  }
}

export function resetAppStorageForTests(): void {
  clearRetryTimer()
  nativeHydrated = false
  activeInvoke = invoke
  memory.clear()
  pendingUpdates.clear()
  flushScheduled = false
  writeChain = Promise.resolve()
  activeWrite = null
  consecutiveFailures = 0
  storageRevision = 0
}
