import { useEffect, useRef } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { createBehavior, normalizeBehavior, type Behavior } from '../../behaviorModel.ts'
import { replaceInstanceProfileBehaviors, type InstanceProfileBehaviors } from '../integration/instanceProfiles.ts'
import { setDynamicSupportPackageOverride } from '../integration/model.ts'
import type { DeviceController } from '../integration/useDeviceInstances.ts'
import {
  buildDynamicMobileSupportPackage,
  type DeckSnapshot,
  type StarterPresetId,
  type VoicePresetKind,
} from './dynamicSvg.ts'
import { extractMobileDeckLayout } from './deckLayout.ts'

export interface TileActionBindingsDto {
  tap?: unknown[]
  double?: unknown[]
  long?: unknown[]
  holdKeys?: string[]
}

export interface MobileDeckCachePayload {
  revision: number
  snapshot: DeckSnapshot
}

export interface MobilePresetAppliedPayload {
  revision: number
  snapshot: DeckSnapshot
  bindings?: Record<string, TileActionBindingsDto>
  behaviors?: Record<string, unknown>
}

const CACHED_MOBILE_DECK_STORAGE_KEY = 'axonkey.mobile.cachedDeck.v1'

export function loadCachedMobileDeck(): MobileDeckCachePayload | null {
  if (typeof window === 'undefined' || !('localStorage' in window)) return null
  try {
    const raw = window.localStorage.getItem(CACHED_MOBILE_DECK_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<MobileDeckCachePayload> | null
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !parsed.snapshot ||
      typeof parsed.snapshot !== 'object' ||
      !Array.isArray(parsed.snapshot.pages) ||
      parsed.snapshot.pages.length === 0 ||
      typeof parsed.snapshot.activePageId !== 'string'
    ) {
      return null
    }
    return {
      revision: typeof parsed.revision === 'number' && Number.isFinite(parsed.revision) ? parsed.revision : 0,
      snapshot: parsed.snapshot,
    }
  } catch {
    return null
  }
}

export function saveCachedMobileDeck(payload: MobileDeckCachePayload | null | undefined): void {
  if (
    !payload?.snapshot ||
    !Array.isArray(payload.snapshot.pages) ||
    payload.snapshot.pages.length === 0 ||
    typeof window === 'undefined' ||
    !('localStorage' in window)
  ) {
    return
  }
  try {
    window.localStorage.setItem(
      CACHED_MOBILE_DECK_STORAGE_KEY,
      JSON.stringify({ revision: payload.revision, snapshot: payload.snapshot }),
    )
  } catch {
    /* Ignore storage quota or restricted webview errors */
  }
}

function applyDynamicPackageFromDeck(snapshot: DeckSnapshot, pageId?: string): boolean {
  try {
    const pkg = buildDynamicMobileSupportPackage(snapshot, pageId ?? snapshot.activePageId)
    setDynamicSupportPackageOverride('axonkeyMobile', pkg)
    return true
  } catch {
    return false
  }
}

export function hydrateDynamicMobileSupportPackageFromCache(): MobileDeckCachePayload | null {
  const cached = loadCachedMobileDeck()
  if (!cached) return null
  applyDynamicPackageFromDeck(cached.snapshot, cached.snapshot.activePageId)
  return cached
}

function normalizeBehaviorArray(items: unknown, prefix: string): Behavior[] {
  if (!Array.isArray(items)) return []
  const out: Behavior[] = []
  items.forEach((raw, idx) => {
    const parsed = normalizeBehavior(raw, `${prefix}-${idx + 1}`)
    if (parsed) out.push(parsed)
  })
  return out
}

export function convertPresetPayloadToProfileBehaviors(
  payload: Pick<MobilePresetAppliedPayload, 'bindings' | 'behaviors'>,
): InstanceProfileBehaviors {
  const out: InstanceProfileBehaviors = {}

  if (payload.behaviors && typeof payload.behaviors === 'object') {
    for (const [tileId, rawTrig] of Object.entries(payload.behaviors)) {
      if (!rawTrig || typeof rawTrig !== 'object') continue
      const rec = rawTrig as { click?: unknown; doubleClick?: unknown; longPress?: unknown }
      const click = normalizeBehaviorArray(rec.click, `preset-${tileId}-click`)
      const doubleClick = normalizeBehaviorArray(rec.doubleClick, `preset-${tileId}-double`)
      const longPress = normalizeBehaviorArray(rec.longPress, `preset-${tileId}-long`)
      if (click.length > 0 || doubleClick.length > 0 || longPress.length > 0) {
        out[tileId] = { click, doubleClick, longPress }
      }
    }
    return out
  }

  if (payload.bindings && typeof payload.bindings === 'object') {
    for (const [tileId, binding] of Object.entries(payload.bindings)) {
      if (!binding || typeof binding !== 'object') continue
      let click = normalizeBehaviorArray(binding.tap, `preset-${tileId}-tap`)
      if (click.length === 0 && Array.isArray(binding.holdKeys) && binding.holdKeys.length > 0) {
        const cleanHold = binding.holdKeys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
        if (cleanHold.length === 1) {
          click = [createBehavior({ type: 'key', key: cleanHold[0], id: `preset-${tileId}-hold` })]
        } else if (cleanHold.length > 1) {
          click = [createBehavior({ type: 'shortcut', keys: cleanHold, id: `preset-${tileId}-hold` })]
        }
      }
      const doubleClick = normalizeBehaviorArray(binding.double, `preset-${tileId}-double`)
      const longPress = normalizeBehaviorArray(binding.long, `preset-${tileId}-long`)
      if (click.length > 0 || doubleClick.length > 0 || longPress.length > 0) {
        out[tileId] = { click, doubleClick, longPress }
      }
    }
  }

  return out
}

export function inferActiveStarterPreset(snapshot: DeckSnapshot | null | undefined): StarterPresetId | null {
  if (!snapshot?.pages?.length) return null
  const firstId = snapshot.pages[0]?.id
  const secondId = snapshot.pages[1]?.id
  if (firstId === 'classic-remote' && secondId === 'daily-media') return 'daily-remote'
  if (firstId === 'vibe-coding') return 'vibe-coding'
  if (firstId === 'presentation-main') return 'presentation-media'
  if (firstId === 'custom-canvas') return 'blank-canvas'
  return null
}

export function inferVoicePresetFromSummary(summary: string | null | undefined): VoicePresetKind | null {
  const trimmed = summary?.trim() ?? ''
  if (!trimmed) return 'pure-mic'
  if (trimmed === 'Alt') return 'hold-alt'
  if (trimmed === 'Win+H') return 'system-win-h'
  if (trimmed === 'Ctrl+Win') return 'ctrl-win'
  return null
}

let lastSyncedPresetRevision = 0

export function resetSyncedPresetRevisionForTest() {
  lastSyncedPresetRevision = 0
}

export async function applyPresetPayloadToDeviceController(
  controller: DeviceController,
  payload: MobilePresetAppliedPayload | null | undefined,
  targetInstanceId?: string,
): Promise<boolean> {
  if (!payload?.snapshot) return false
  if (payload.revision <= lastSyncedPresetRevision) return false
  lastSyncedPresetRevision = payload.revision

  saveCachedMobileDeck({ revision: payload.revision, snapshot: payload.snapshot })
  applyDynamicPackageFromDeck(payload.snapshot, payload.snapshot.activePageId)

  const nextBehaviors = convertPresetPayloadToProfileBehaviors(payload)
  const mobileInstances = controller.snapshot.store.instances.filter(
    inst => inst.kind === 'axonkeyMobile' && (!targetInstanceId || inst.id === targetInstanceId),
  )
  if (mobileInstances.length === 0) return false

  const nextMobileDeck = extractMobileDeckLayout(payload.snapshot)
  for (const inst of mobileInstances) {
    const effectiveId = controller.snapshot.runtime[inst.id]?.effectiveProfileId ?? inst.activeProfileId
    const targetProfile =
      inst.profiles.find(p => !p.quick && p.id === effectiveId) ?? inst.profiles.find(p => !p.quick) ?? inst.profiles[0]
    if (!targetProfile) continue
    await controller
      .update(inst.id, current => {
        const withBehaviors = replaceInstanceProfileBehaviors(current, targetProfile.id, nextBehaviors)
        return {
          ...withBehaviors,
          profiles: withBehaviors.profiles.map(p =>
            p.id === targetProfile.id ? { ...p, mobileDeck: structuredClone(nextMobileDeck) } : p,
          ),
        }
      })
      .catch(() => {})
  }
  return true
}

export function useAxonkeyMobilePresetSync(native: boolean, controller: DeviceController) {
  const controllerRef = useRef(controller)
  controllerRef.current = controller
  const hydratedCacheRef = useRef(false)
  if (native && !hydratedCacheRef.current) {
    hydratedCacheRef.current = true
    hydrateDynamicMobileSupportPackageFromCache()
  }

  useEffect(() => {
    if (!native) return
    let alive = true
    const applyDeckUpdate = (payload: MobileDeckCachePayload | null | undefined) => {
      if (!alive || !payload?.snapshot) return
      saveCachedMobileDeck(payload)
      applyDynamicPackageFromDeck(payload.snapshot, payload.snapshot.activePageId)
    }

    void invoke<MobileDeckCachePayload>('mobile_host_get_deck')
      .then(res => applyDeckUpdate(res))
      .catch(() => {})

    const unlistenDeckPromise = listen<MobileDeckCachePayload>('axonkey-mobile-deck-changed', event => {
      applyDeckUpdate(event.payload)
      void controllerRef.current.refresh()
    })

    const unlistenPresetPromise = listen<MobilePresetAppliedPayload>('axonkey-mobile-preset-applied', event => {
      if (!alive) return
      void applyPresetPayloadToDeviceController(controllerRef.current, event.payload)
    })
    return () => {
      alive = false
      void unlistenDeckPromise.then(unlisten => unlisten()).catch(() => {})
      void unlistenPresetPromise.then(unlisten => unlisten()).catch(() => {})
    }
  }, [native])
}
