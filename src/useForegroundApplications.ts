import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import type { ForegroundApplications } from './applications'

function sameForegroundSnapshot(prev: ForegroundApplications, next: ForegroundApplications): boolean {
  if (prev.supported !== next.supported || prev.error !== next.error) return false
  if (
    prev.current?.id !== next.current?.id ||
    prev.current?.name !== next.current?.name ||
    prev.current?.path !== next.current?.path
  ) {
    return false
  }
  if (prev.recent.length !== next.recent.length) return false
  for (let i = 0; i < prev.recent.length; i += 1) {
    const a = prev.recent[i]
    const b = next.recent[i]
    if (
      a.lastUsedAt !== b.lastUsedAt ||
      a.application.id !== b.application.id ||
      a.application.name !== b.application.name ||
      a.application.path !== b.application.path
    ) {
      return false
    }
  }
  return true
}

const UNSUPPORTED_SNAPSHOT: ForegroundApplications = {
  supported: false,
  current: null,
  recent: [],
  error: null,
}

type Listener = (snapshot: ForegroundApplications) => void

let sharedSnapshot: ForegroundApplications = {
  supported: true,
  current: null,
  recent: [],
  error: null,
}
const listeners = new Set<Listener>()
let pollTimer: ReturnType<typeof setTimeout> | undefined
let inFlight = false
let visibilityBound = false

function notifyListeners(next: ForegroundApplications) {
  if (sameForegroundSnapshot(sharedSnapshot, next)) return
  sharedSnapshot = next
  for (const listener of listeners) {
    listener(sharedSnapshot)
  }
}

function clearPollTimer() {
  if (pollTimer !== undefined) {
    clearTimeout(pollTimer)
    pollTimer = undefined
  }
}

function scheduleNextPoll() {
  clearPollTimer()
  if (listeners.size === 0) return
  if (typeof document !== 'undefined' && document.hidden) return
  pollTimer = setTimeout(() => void refreshSharedForeground(), 1000)
}

async function refreshSharedForeground() {
  if (listeners.size === 0 || inFlight) return
  clearPollTimer()
  inFlight = true
  try {
    const next = await invoke<ForegroundApplications>('foreground_applications')
    if (listeners.size > 0) notifyListeners(next)
  } catch (error) {
    if (listeners.size > 0) {
      const message = `无法读取前台应用：${String(error)}`
      notifyListeners({ ...sharedSnapshot, current: null, error: message })
    }
  } finally {
    inFlight = false
    scheduleNextPoll()
  }
}

function onVisibilityChange() {
  if (typeof document !== 'undefined' && !document.hidden) {
    void refreshSharedForeground()
  } else {
    clearPollTimer()
  }
}

function subscribeForeground(listener: Listener): () => void {
  const firstSubscriber = listeners.size === 0
  listeners.add(listener)
  listener(sharedSnapshot)
  if (firstSubscriber) {
    if (!visibilityBound && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange)
      visibilityBound = true
    }
    void refreshSharedForeground()
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      clearPollTimer()
      inFlight = false
      sharedSnapshot = {
        supported: true,
        current: null,
        recent: [],
        error: null,
      }
      if (visibilityBound && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
        visibilityBound = false
      }
    }
  }
}

export function useForegroundApplications(native: boolean) {
  const [snapshot, setSnapshot] = useState<ForegroundApplications>(() =>
    native ? sharedSnapshot : UNSUPPORTED_SNAPSHOT,
  )
  useEffect(() => {
    if (!native) {
      setSnapshot(UNSUPPORTED_SNAPSHOT)
      return
    }
    return subscribeForeground(next => {
      setSnapshot(prev => (sameForegroundSnapshot(prev, next) ? prev : next))
    })
  }, [native])
  return snapshot
}
