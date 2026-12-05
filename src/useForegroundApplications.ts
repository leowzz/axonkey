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

export function useForegroundApplications(native: boolean) {
  const [snapshot, setSnapshot] = useState<ForegroundApplications>({
    supported: native,
    current: null,
    recent: [],
    error: null,
  })
  useEffect(() => {
    if (!native) return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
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
      timer = setTimeout(() => void refresh(), 1000)
    }
    const refresh = async () => {
      clearTimer()
      try {
        const next = await invoke<ForegroundApplications>('foreground_applications')
        if (active) setSnapshot(prev => (sameForegroundSnapshot(prev, next) ? prev : next))
      } catch (error) {
        if (active) {
          const message = `无法读取前台应用：${String(error)}`
          setSnapshot(prev =>
            prev.current === null && prev.error === message ? prev : { ...prev, current: null, error: message },
          )
        }
      }
      schedule()
    }
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        void refresh()
      } else {
        clearTimer()
      }
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    void refresh()
    return () => {
      active = false
      clearTimer()
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [native])
  return snapshot
}
