import { useEffect, useRef } from 'react'
import { invoke } from '@tauri-apps/api/core'
import type { CliRequest } from './cliContract'
import { logError } from './runtimeLogging'

const CLI_FALLBACK_POLL_MS = 2_000

export function useCliRequests(enabled: boolean, processRequest: (request: CliRequest) => Promise<void>) {
  const handler = useRef(processRequest)
  handler.current = processRequest
  useEffect(() => {
    if (!enabled) return
    let active = true
    let polling = false
    let rerunRequested = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let unlisten: (() => void) | undefined

    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }

    const scheduleFallback = () => {
      clearTimer()
      if (!active) return
      if (typeof document !== 'undefined' && document.hidden) return
      timer = setTimeout(() => void poll(), CLI_FALLBACK_POLL_MS)
    }

    const poll = async () => {
      if (polling) {
        rerunRequested = true
        return
      }
      polling = true
      clearTimer()
      try {
        do {
          rerunRequested = false
          const requests = await invoke<CliRequest[]>('cli_poll_requests')
          // Polling claims the entire batch; finish it even when the callback changes.
          for (const request of requests) await handler.current(request)
        } while (active && rerunRequested)
      } catch (error) {
        logError('Failed to poll CLI requests', error)
      } finally {
        polling = false
      }
      scheduleFallback()
    }

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        void poll()
      } else {
        clearTimer()
      }
    }

    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      void import('@tauri-apps/api/event')
        .then(({ listen }) =>
          listen('axonkey-cli-request', () => {
            if (active) void poll()
          }),
        )
        .then(stop => {
          if (active) unlisten = stop
          else stop()
        })
        .catch(() => undefined)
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
  }, [enabled])
}
