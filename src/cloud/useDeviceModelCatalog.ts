import { invoke } from '@tauri-apps/api/core'
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import {
  activateCatalogDeviceDescriptors,
  applyLocalCustomDevices,
  buildOfflineFallbackCatalog,
  extractCatalogRuntimeDescriptors,
  findLocalCloudDescriptorOverrides,
  getLocalCustomDevices,
  hydratePreviewLocalCustomDevices,
  invalidateDeviceModelCatalogMemoryCache,
  loadDeviceModelCatalog,
  mergeCatalogWithLocalCustomDevices,
  readCachedDeviceModelCatalog,
  subscribeDeviceModelCatalog,
  subscribeLocalCustomDevices,
  warnLocalCloudOverrides,
  type CatalogCacheStorage,
  type CatalogDeviceModel,
  type CloudDescriptorSvgPayload,
  type LocalCustomDeviceEntry,
} from './deviceModelCatalog.ts'
import type { RelayClient } from './relayClient.ts'

export { invalidateDeviceModelCatalogMemoryCache }

const previewInstancesKey = 'axonkey.device-instances.preview.v1'

export type UseDeviceModelCatalogOptions = {
  native?: boolean
  retainedKinds?: readonly string[]
  onNativeDescriptorsSynced?: () => void
}

type SharedCatalogState = {
  items: CatalogDeviceModel[]
  loading: boolean
}

let lastSyncedNativeSignature: string | null = null
let lastWarnedLocalOverrideSignature: string | null = null

let storeInitialized = false
let storeState: SharedCatalogState = { items: [], loading: false }
const storeListeners = new Set<() => void>()
let detachCatalogCacheListener: (() => void) | null = null
const subscriberRetainedKinds = new Map<symbol, readonly string[]>()
const subscriberNativeCallbacks = new Map<symbol, (() => void) | undefined>()
let activeClientRef: RelayClient | undefined
let activeNativeFlag = false
let localCustomRefreshInFlight: Promise<LocalCustomDeviceEntry[]> | null = null
let localCustomLoadedNative: boolean | null = null
let catalogLoadInFlightKey: string | null = null
let catalogLoadToken = 0

function setSharedCatalogState(next: SharedCatalogState) {
  if (storeState.items === next.items && storeState.loading === next.loading) return
  storeState = next
  for (const listener of storeListeners) listener()
}

function notifyNativeDescriptorsSynced() {
  for (const callback of subscriberNativeCallbacks.values()) {
    callback?.()
  }
}

export function resetNativeDescriptorSyncCache() {
  lastSyncedNativeSignature = null
  lastWarnedLocalOverrideSignature = null
  storeInitialized = false
  storeState = { items: [], loading: false }
  localCustomRefreshInFlight = null
  localCustomLoadedNative = null
  catalogLoadInFlightKey = null
  catalogLoadToken += 1
  activeClientRef = undefined
  activeNativeFlag = false
}

function localStorageOrUndefined(): CatalogCacheStorage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage
  } catch {
    return undefined
  }
}

function collectRetainedKinds(storage: CatalogCacheStorage | undefined, explicitKinds?: readonly string[]): string[] {
  const result = new Set<string>(explicitKinds ?? [])
  for (const kinds of subscriberRetainedKinds.values()) {
    for (const kind of kinds) {
      if (kind.trim()) result.add(kind.trim())
    }
  }
  if (storage) {
    try {
      const raw = storage.getItem(previewInstancesKey)
      if (raw) {
        const parsed = JSON.parse(raw) as { instances?: { kind?: unknown }[] }
        if (Array.isArray(parsed?.instances)) {
          for (const instance of parsed.instances) {
            if (typeof instance?.kind === 'string' && instance.kind.trim()) {
              result.add(instance.kind.trim())
            }
          }
        }
      }
    } catch {
      /* Preview storage is best-effort. */
    }
  }
  return [...result].sort()
}

async function refreshLocalCustomDevices(native: boolean, force = false): Promise<LocalCustomDeviceEntry[]> {
  if (!force && localCustomLoadedNative === native && !localCustomRefreshInFlight) {
    return [...getLocalCustomDevices()]
  }
  if (localCustomRefreshInFlight) return localCustomRefreshInFlight
  const run = async (): Promise<LocalCustomDeviceEntry[]> => {
    if (native) {
      try {
        const list = await invoke<LocalCustomDeviceEntry[]>('list_local_custom_devices')
        if (Array.isArray(list)) applyLocalCustomDevices(list)
      } catch {
        /* Ignore when command is unavailable in non-desktop mocks. */
      }
      localCustomLoadedNative = native
      return [...getLocalCustomDevices()]
    }
    localCustomLoadedNative = native
    return hydratePreviewLocalCustomDevices(localStorageOrUndefined())
  }
  const task = run()
  localCustomRefreshInFlight = task
  void task.finally(() => {
    if (localCustomRefreshInFlight === task) localCustomRefreshInFlight = null
  })
  return task
}

async function syncNativeCloudDescriptors(
  descriptors: CloudDescriptorSvgPayload[],
  native: boolean,
  forceEvenWhenEmpty: boolean,
): Promise<boolean> {
  if (!native) return false
  if (descriptors.length === 0 && !forceEvenWhenEmpty && lastSyncedNativeSignature === null) return false
  const signature = JSON.stringify(descriptors)
  if (signature === lastSyncedNativeSignature) return false
  lastSyncedNativeSignature = signature
  try {
    const result = await invoke<{ changed?: boolean } | undefined>('sync_cloud_device_descriptors', { descriptors })
    if (result?.changed) {
      notifyNativeDescriptorsSynced()
      return true
    }
    return false
  } catch {
    lastSyncedNativeSignature = null
    return false
  }
}

function ensureStoreInitialized(
  client: RelayClient | undefined,
  retainedKinds?: readonly string[],
): SharedCatalogState {
  if (storeInitialized) return storeState
  const storage = localStorageOrUndefined()
  const combined = collectRetainedKinds(storage, retainedKinds)
  const cached = readCachedDeviceModelCatalog(storage)
  if (cached?.fresh) {
    activateCatalogDeviceDescriptors(cached.items)
    storeState = { items: cached.items, loading: false }
  } else {
    const fallback = buildOfflineFallbackCatalog(cached?.items, combined)
    activateCatalogDeviceDescriptors(fallback)
    storeState = { items: fallback, loading: Boolean(client) }
  }
  storeInitialized = true
  return storeState
}

function subscribeSharedCatalogStore(listener: () => void): () => void {
  storeListeners.add(listener)
  if (!detachCatalogCacheListener) {
    detachCatalogCacheListener = subscribeDeviceModelCatalog(() => {
      const storage = localStorageOrUndefined()
      const retainedKinds = collectRetainedKinds(storage)
      const cached = readCachedDeviceModelCatalog(storage)
      const next = cached?.fresh ? cached.items : buildOfflineFallbackCatalog(cached?.items, retainedKinds)
      const { cloudDescriptors } = activateCatalogDeviceDescriptors(next)
      void syncNativeCloudDescriptors(cloudDescriptors, activeNativeFlag, Boolean(activeClientRef))
      setSharedCatalogState({ items: next, loading: storeState.loading })
    })
  }
  return () => {
    storeListeners.delete(listener)
    if (storeListeners.size === 0 && detachCatalogCacheListener) {
      detachCatalogCacheListener()
      detachCatalogCacheListener = null
    }
  }
}

function getSharedCatalogSnapshot(): SharedCatalogState {
  return storeState
}

function syncSharedCatalog(
  client: RelayClient | undefined,
  accountReady: boolean,
  native: boolean,
  retainedKinds: readonly string[],
) {
  activeClientRef = client
  activeNativeFlag = native
  const storage = localStorageOrUndefined()
  const combinedRetained = collectRetainedKinds(storage, retainedKinds)
  const cached = readCachedDeviceModelCatalog(storage)
  if (cached?.fresh) {
    const { cloudDescriptors } = activateCatalogDeviceDescriptors(cached.items)
    void syncNativeCloudDescriptors(cloudDescriptors, native, Boolean(client))
    setSharedCatalogState({ items: cached.items, loading: false })
    return
  }
  if (!client) {
    const fallback = buildOfflineFallbackCatalog(cached?.items, combinedRetained)
    const { cloudDescriptors } = activateCatalogDeviceDescriptors(fallback)
    void syncNativeCloudDescriptors(cloudDescriptors, native, false)
    setSharedCatalogState({ items: fallback, loading: false })
    return
  }
  if (!accountReady) {
    setSharedCatalogState({ items: storeState.items, loading: true })
    return
  }
  const loadKey = `${native ? '1' : '0'}:${combinedRetained.join(',')}`
  if (catalogLoadInFlightKey === loadKey) return
  catalogLoadInFlightKey = loadKey
  const token = ++catalogLoadToken
  setSharedCatalogState({ items: storeState.items, loading: true })
  void loadDeviceModelCatalog(client, storage, undefined, { retainedKinds: combinedRetained })
    .then(loaded => {
      if (catalogLoadInFlightKey === loadKey) catalogLoadInFlightKey = null
      if (token !== catalogLoadToken) return
      const { cloudDescriptors } = extractCatalogRuntimeDescriptors(loaded)
      void syncNativeCloudDescriptors(cloudDescriptors, native, true)
      setSharedCatalogState({ items: loaded, loading: false })
    })
    .catch(() => {
      if (catalogLoadInFlightKey === loadKey) catalogLoadInFlightKey = null
      if (token !== catalogLoadToken) return
      const fallback = buildOfflineFallbackCatalog(cached?.items, combinedRetained)
      const { cloudDescriptors } = activateCatalogDeviceDescriptors(fallback)
      void syncNativeCloudDescriptors(cloudDescriptors, native, true)
      setSharedCatalogState({ items: fallback, loading: false })
    })
}

export function useDeviceModelCatalog(
  client: RelayClient | undefined,
  accountReady = true,
  options: UseDeviceModelCatalogOptions = {},
) {
  const native = options.native ?? (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window)
  const subscriberIdRef = useRef<symbol | null>(null)
  if (!subscriberIdRef.current) subscriberIdRef.current = Symbol('deviceModelCatalogSubscriber')
  const subscriberId = subscriberIdRef.current
  const explicitRetainedKey = (options.retainedKinds ?? []).join('\0')

  subscriberNativeCallbacks.set(subscriberId, options.onNativeDescriptorsSynced)
  if (options.retainedKinds?.length) {
    subscriberRetainedKinds.set(subscriberId, options.retainedKinds)
  } else {
    subscriberRetainedKinds.delete(subscriberId)
  }

  ensureStoreInitialized(client, options.retainedKinds)
  const { items, loading } = useSyncExternalStore(
    subscribeSharedCatalogStore,
    getSharedCatalogSnapshot,
    getSharedCatalogSnapshot,
  )
  const localDevices = useSyncExternalStore(subscribeLocalCustomDevices, getLocalCustomDevices, getLocalCustomDevices)

  useEffect(() => {
    return () => {
      subscriberNativeCallbacks.delete(subscriberId)
      subscriberRetainedKinds.delete(subscriberId)
    }
  }, [subscriberId])

  useEffect(() => {
    void refreshLocalCustomDevices(native)
  }, [native])

  useEffect(() => {
    syncSharedCatalog(client, accountReady, native, options.retainedKinds ?? [])
  }, [client, accountReady, native, explicitRetainedKey])

  const refresh = useCallback(async () => {
    activeClientRef = client
    activeNativeFlag = native
    const storage = localStorageOrUndefined()
    const retainedKinds = collectRetainedKinds(storage)
    const latestLocal = await refreshLocalCustomDevices(native, true)
    if (!client) {
      const cached = readCachedDeviceModelCatalog(storage)
      const fallback = cached?.fresh ? cached.items : buildOfflineFallbackCatalog(cached?.items, retainedKinds)
      const { cloudDescriptors } = activateCatalogDeviceDescriptors(fallback)
      await syncNativeCloudDescriptors(cloudDescriptors, native, false)
      setSharedCatalogState({ items: fallback, loading: false })
      return mergeCatalogWithLocalCustomDevices(fallback, latestLocal)
    }
    const token = ++catalogLoadToken
    catalogLoadInFlightKey = null
    setSharedCatalogState({ items: storeState.items, loading: true })
    try {
      const loaded = await loadDeviceModelCatalog(client, storage, undefined, {
        retainedKinds,
        forceRefresh: true,
      })
      const { cloudDescriptors } = extractCatalogRuntimeDescriptors(loaded)
      await syncNativeCloudDescriptors(cloudDescriptors, native, true)
      if (token === catalogLoadToken) {
        setSharedCatalogState({ items: loaded, loading: false })
      }
      return mergeCatalogWithLocalCustomDevices(loaded, latestLocal)
    } catch {
      if (token === catalogLoadToken) {
        setSharedCatalogState({ items: storeState.items, loading: false })
      }
      return mergeCatalogWithLocalCustomDevices(storeState.items, latestLocal)
    }
  }, [client, native])

  const localCloudOverrides = useMemo(
    () => findLocalCloudDescriptorOverrides(items, localDevices),
    [items, localDevices],
  )
  useEffect(() => {
    if (localCloudOverrides.length === 0) {
      lastWarnedLocalOverrideSignature = null
      return
    }
    const signature = JSON.stringify(localCloudOverrides.map(item => [item.kind, item.filePath, item.differsFromCloud]))
    if (signature === lastWarnedLocalOverrideSignature) return
    lastWarnedLocalOverrideSignature = signature
    warnLocalCloudOverrides(localCloudOverrides)
  }, [localCloudOverrides])

  const mergedItems = useMemo(() => mergeCatalogWithLocalCustomDevices(items, localDevices), [items, localDevices])
  const modelsByCode = useMemo(() => new Map(mergedItems.map(item => [item.code, item])), [mergedItems])
  return { items: mergedItems, modelsByCode, localCloudOverrides, loading, refresh }
}
