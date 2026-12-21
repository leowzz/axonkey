import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { emptySnapshot } from './model'
import type { DeviceInformation, DeviceInstance, DeviceKind, DeviceSnapshot } from './model'
const previewKey = 'axonkey.device-instances.preview.v1'
type InformationUpdate = {
  id: string
  kind?: DeviceKind
  bluetoothAddress: string | null
  deviceInfo: DeviceInformation
}
export type PutDeviceInstanceOptions = {
  quarborTarget?: string | null
}

function normalizeQuarborTarget(value: string | null | undefined): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed || null
}

function resolveQuarborTargetPayload(
  instance: DeviceInstance,
  options?: PutDeviceInstanceOptions,
): { instance: DeviceInstance; quarborTarget: string | null } {
  const hasExplicit = Boolean(options && 'quarborTarget' in options)
  const explicitTarget = hasExplicit ? normalizeQuarborTarget(options?.quarborTarget) : undefined
  const quarborTarget = explicitTarget !== undefined ? explicitTarget : normalizeQuarborTarget(instance.quarborTarget)
  if (explicitTarget !== undefined) {
    return {
      instance: { ...instance, quarborTarget: explicitTarget },
      quarborTarget,
    }
  }
  if (quarborTarget && instance.quarborTarget !== quarborTarget) {
    return {
      instance: { ...instance, quarborTarget },
      quarborTarget,
    }
  }
  return { instance, quarborTarget }
}
export function useDeviceInstances(native: boolean) {
  const [snapshot, setSnapshot] = useState<DeviceSnapshot>(emptySnapshot)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const current = useRef(snapshot)
  const hasAccepted = useRef(false)
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const pendingInformation = useRef(new Set<Map<string, InformationUpdate>>())
  const accept = useCallback((value: DeviceSnapshot, updates: Iterable<InformationUpdate> = []) => {
    if (value.store.revision < current.current.store.revision) return current.current
    const applied = applyInformation(value, updates)
    if (hasAccepted.current && deviceSnapshotsEqual(current.current, applied)) {
      return current.current
    }
    const next =
      hasAccepted.current && storeUnchanged(current.current.store, applied.store)
        ? { ...applied, store: current.current.store }
        : applied
    hasAccepted.current = true
    current.current = next
    setSnapshot(next)
    return next
  }, [])
  const receiveSnapshot = useCallback(
    async (operation: () => Promise<DeviceSnapshot>) => {
      const updates = new Map<string, InformationUpdate>()
      pendingInformation.current.add(updates)
      try {
        return accept(await operation(), updates.values())
      } finally {
        pendingInformation.current.delete(updates)
      }
    },
    [accept],
  )
  const refresh = useCallback(
    async (throwOnError = false): Promise<DeviceSnapshot> => {
      if (native) {
        try {
          const value = await receiveSnapshot(() => invoke<DeviceSnapshot>('device_snapshot'))
          setLoaded(true)
          return value
        } catch (e) {
          setError(String(e))
          if (throwOnError) throw e
          return current.current
        }
      }
      return current.current
    },
    [native, receiveSnapshot],
  )
  useEffect(() => {
    if (!native) {
      try {
        const saved = localStorage.getItem(previewKey)
        if (saved) {
          const store: DeviceSnapshot['store'] = JSON.parse(saved)
          accept({ ...emptySnapshot(), store })
        }
        setLoaded(true)
      } catch {
        setError('浏览器预览配置无法读取。')
      }
      return
    }
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let unlisten: (() => void) | undefined
    void listen<InformationUpdate>('axonkey-device-information', ({ payload }) => {
      if (!active) return
      for (const updates of pendingInformation.current) updates.set(payload.id, payload)
      accept(applyInformation(current.current, [payload]))
    })
      .then(stop => {
        if (active) unlisten = stop
        else stop()
      })
      .catch(() => {})
    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }
    const schedule = () => {
      clearTimer()
      if (!active) return
      if (typeof document !== 'undefined' && document.hidden) return
      timer = setTimeout(() => void poll(), 1000)
    }
    const poll = async () => {
      clearTimer()
      await refresh()
      schedule()
    }
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        void poll()
      } else {
        clearTimer()
      }
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    void poll()
    return () => {
      active = false
      clearTimer()
      unlisten?.()
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [native, refresh, accept])
  const refreshInformation = useCallback(
    async (binding: string) => {
      if (!native) return
      try {
        await receiveSnapshot(() => invoke<DeviceSnapshot>('refresh_device_information', { binding }))
        setError('')
      } catch (error) {
        setError(String(error))
        throw error
      }
    },
    [native, receiveSnapshot],
  )
  const toggleRecording = useCallback(
    async (instanceId: string) => {
      if (!native) return
      try {
        const recording = await invoke<boolean>('toggle_device_recording', { instanceId })
        const latest = current.current
        accept({
          ...latest,
          runtime: { ...latest.runtime, [instanceId]: { ...latest.runtime[instanceId], recording } },
        })
        setError('')
      } catch (error) {
        setError(String(error))
        throw error
      }
    },
    [native, accept],
  )
  const transact = useCallback(
    (operation: (latest: DeviceSnapshot) => Promise<DeviceSnapshot>) => {
      setBusy(true)
      const task = queue.current
        .catch(() => {})
        .then(async () => {
          const value = await receiveSnapshot(async () => {
            const value = await operation(current.current)
            if (!native) localStorage.setItem(previewKey, JSON.stringify(value.store))
            return value
          })
          setError('')
          return value
        })
      queue.current = task
      void task
        .catch(e => setError(String(e)))
        .finally(() => {
          if (queue.current === task) setBusy(false)
        })
      return task
    },
    [receiveSnapshot, native],
  )
  const put = useCallback(
    (instance: DeviceInstance, options?: PutDeviceInstanceOptions) =>
      transact(async latest => {
        const resolved = resolveQuarborTargetPayload(instance, options)
        if (native) {
          return invoke<DeviceSnapshot>('put_device_instance', {
            revision: latest.store.revision,
            instance: resolved.instance,
            ...(resolved.quarborTarget ? { quarborTarget: resolved.quarborTarget } : {}),
          })
        }
        const saved = { ...resolved.instance, id: resolved.instance.id || crypto.randomUUID() }
        return {
          ...latest,
          store: {
            ...latest.store,
            revision: latest.store.revision + 1,
            instances: [...latest.store.instances.filter(i => i.id !== saved.id), saved],
          },
        }
      }),
    [native, transact],
  )
  const update = useCallback(
    (id: string, change: (instance: DeviceInstance) => DeviceInstance, options?: PutDeviceInstanceOptions) =>
      transact(async latest => {
        const instance = latest.store.instances.find(i => i.id === id)
        if (!instance) throw new Error('设备已被移除')
        const resolved = resolveQuarborTargetPayload(change(instance), options)
        if (native) {
          return invoke<DeviceSnapshot>('put_device_instance', {
            revision: latest.store.revision,
            instance: resolved.instance,
            ...(resolved.quarborTarget ? { quarborTarget: resolved.quarborTarget } : {}),
          })
        }
        return {
          ...latest,
          store: {
            ...latest.store,
            revision: latest.store.revision + 1,
            instances: latest.store.instances.map(i => (i.id === id ? resolved.instance : i)),
          },
        }
      }),
    [native, transact],
  )
  const remove = useCallback(
    (id: string) =>
      transact(async latest => {
        if (native) return invoke<DeviceSnapshot>('remove_device_instance', { revision: latest.store.revision, id })
        return {
          ...latest,
          store: {
            ...latest.store,
            revision: latest.store.revision + 1,
            instances: latest.store.instances.filter(i => i.id !== id),
          },
        }
      }),
    [native, transact],
  )
  const reorder = useCallback(
    (ids: string[]) =>
      transact(async latest => {
        if (native)
          return invoke<DeviceSnapshot>('reorder_device_instances', {
            revision: latest.store.revision,
            ids,
          })
        const byId = new Map(latest.store.instances.map(instance => [instance.id, instance]))
        const instances = ids
          .map(id => byId.get(id))
          .filter((instance): instance is DeviceInstance => Boolean(instance))
        if (instances.length !== latest.store.instances.length) throw new Error('设备顺序无效')
        return {
          ...latest,
          store: {
            ...latest.store,
            revision: latest.store.revision + 1,
            instances,
          },
        }
      }),
    [native, transact],
  )
  return useMemo(
    () => ({
      snapshot,
      error,
      busy,
      loaded,
      refresh,
      refreshInformation,
      toggleRecording,
      put,
      update,
      remove,
      reorder,
    }),
    [snapshot, error, busy, loaded, refresh, refreshInformation, toggleRecording, put, update, remove, reorder],
  )
}
export type DeviceController = ReturnType<typeof useDeviceInstances>

function applyInformation(snapshot: DeviceSnapshot, updates: Iterable<InformationUpdate>): DeviceSnapshot {
  const byId = new Map(Array.from(updates, update => [update.id, update]))
  if (!byId.size) return snapshot
  return {
    ...snapshot,
    discovered: snapshot.discovered.map(device => {
      const update = byId.get(device.id)
      return update &&
        device.connected &&
        device.identityQuality !== 'ambiguous' &&
        device.bluetoothAddress === update.bluetoothAddress
        ? { ...device, ...(update.kind ? { kind: update.kind } : {}), deviceInfo: update.deviceInfo }
        : device
    }),
  }
}

function storeUnchanged(prev: DeviceSnapshot['store'], next: DeviceSnapshot['store']): boolean {
  if (prev === next) return true
  if (prev.version !== next.version || prev.revision !== next.revision) return false
  if (prev.instances.length !== next.instances.length) return false
  for (let i = 0; i < prev.instances.length; i++) {
    const a = prev.instances[i]
    const b = next.instances[i]
    if (a === b) continue
    if (
      a.id !== b.id ||
      a.kind !== b.kind ||
      a.name !== b.name ||
      a.binding !== b.binding ||
      a.bindingQuality !== b.bindingQuality ||
      a.bindingPairingId !== b.bindingPairingId ||
      a.audioGainDb !== b.audioGainDb ||
      a.voiceDoubleHold !== b.voiceDoubleHold ||
      a.cmiotA15RecordingMode !== b.cmiotA15RecordingMode ||
      a.quarborTarget !== b.quarborTarget ||
      a.hideDriverMissingReminder !== b.hideDriverMissingReminder ||
      a.enabled !== b.enabled ||
      a.activeProfileId !== b.activeProfileId ||
      a.appProfileSwitching !== b.appProfileSwitching ||
      a.profiles.length !== b.profiles.length ||
      (a.applicationProfiles?.length ?? 0) !== (b.applicationProfiles?.length ?? 0)
    ) {
      return false
    }
  }
  return true
}

function deviceInfoEqual(a: DeviceInformation | undefined, b: DeviceInformation | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.status === b.status &&
    a.bluetoothName === b.bluetoothName &&
    a.batteryLevel === b.batteryLevel &&
    a.manufacturer === b.manufacturer &&
    a.modelNumber === b.modelNumber &&
    a.serialNumber === b.serialNumber &&
    a.hardwareRevision === b.hardwareRevision &&
    a.firmwareRevision === b.firmwareRevision &&
    a.softwareRevision === b.softwareRevision &&
    a.detectedKind === b.detectedKind &&
    a.updatedAt === b.updatedAt &&
    a.error === b.error
  )
}

function discoveredEqual(prev: DeviceSnapshot['discovered'], next: DeviceSnapshot['discovered']): boolean {
  if (prev === next) return true
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]
    const b = next[i]
    if (a === b) continue
    if (
      a.id !== b.id ||
      a.kind !== b.kind ||
      a.name !== b.name ||
      a.transport !== b.transport ||
      a.identityQuality !== b.identityQuality ||
      a.vendorId !== b.vendorId ||
      a.productId !== b.productId ||
      a.connected !== b.connected ||
      a.paired !== b.paired ||
      a.bluetoothAddress !== b.bluetoothAddress ||
      a.pairingId !== b.pairingId ||
      !deviceInfoEqual(a.deviceInfo, b.deviceInfo)
    ) {
      return false
    }
  }
  return true
}

function mappingErrorsEqual(
  a: Record<string, Record<string, string>> | undefined,
  b: Record<string, Record<string, string>> | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  for (const profileId of aKeys) {
    const aProfile = a[profileId]
    const bProfile = b[profileId]
    if (aProfile === bProfile) continue
    if (!aProfile || !bProfile) return false
    const aInputs = Object.keys(aProfile)
    const bInputs = Object.keys(bProfile)
    if (aInputs.length !== bInputs.length) return false
    for (const inputId of aInputs) {
      if (aProfile[inputId] !== bProfile[inputId]) return false
    }
  }
  return true
}

function runtimeEqual(prev: DeviceSnapshot['runtime'], next: DeviceSnapshot['runtime']): boolean {
  if (prev === next) return true
  const prevKeys = Object.keys(prev)
  const nextKeys = Object.keys(next)
  if (prevKeys.length !== nextKeys.length) return false
  for (const key of prevKeys) {
    const a = prev[key]
    const b = next[key]
    if (a === b) continue
    if (!a || !b) return false
    if (
      a.state !== b.state ||
      a.error !== b.error ||
      a.reports !== b.reports ||
      a.recording !== b.recording ||
      a.effectiveProfileId !== b.effectiveProfileId ||
      a.driverInstalled !== b.driverInstalled ||
      a.standaloneDriverInstalled !== b.standaloneDriverInstalled ||
      a.driverState !== b.driverState ||
      !mappingErrorsEqual(a.mappingErrors, b.mappingErrors)
    ) {
      return false
    }
  }
  return true
}

function deviceSnapshotsEqual(prev: DeviceSnapshot, next: DeviceSnapshot): boolean {
  if (prev === next) return true
  return (
    prev.error === next.error &&
    prev.scanError === next.scanError &&
    prev.scanning === next.scanning &&
    storeUnchanged(prev.store, next.store) &&
    discoveredEqual(prev.discovered, next.discovered) &&
    runtimeEqual(prev.runtime, next.runtime)
  )
}
