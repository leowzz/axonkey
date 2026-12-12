import { appStorage } from './appStorage.ts'

export type ThemePreference = 'system' | 'light' | 'dark'
export type ResolvedTheme = 'light' | 'dark'

export const themeStorageKey = 'axonkey.theme.v1'
export const darkMediaQuery = '(prefers-color-scheme: dark)'

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>
type MediaQueryListLike = {
  matches: boolean
  addEventListener?: (type: 'change', listener: (event: { matches: boolean }) => void) => void
  removeEventListener?: (type: 'change', listener: (event: { matches: boolean }) => void) => void
  addListener?: (listener: (event: { matches: boolean }) => void) => void
  removeListener?: (listener: (event: { matches: boolean }) => void) => void
}
type MatchMediaFn = (query: string) => MediaQueryListLike

export type ThemeApplyOptions = {
  root?: HTMLElement | null
  matchMedia?: MatchMediaFn | null
}

export function parseThemePreference(value: unknown): ThemePreference {
  if (value === 'light' || value === 'dark' || value === 'system') return value
  return 'system'
}

export function getStoredThemePreference(storage: StorageLike = appStorage): ThemePreference {
  try {
    return parseThemePreference(storage.getItem(themeStorageKey))
  } catch {
    return 'system'
  }
}

export function storeThemePreference(preference: ThemePreference, storage: StorageLike = appStorage): void {
  const normalized = parseThemePreference(preference)
  try {
    storage.setItem(themeStorageKey, normalized)
  } catch {
    // Best-effort persistence in restricted storage environments.
  }
}

function getMatchMedia(custom?: MatchMediaFn | null): MatchMediaFn | null {
  if (custom !== undefined) return custom
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia.bind(window)
  }
  return null
}

export function systemPrefersDark(matchMedia?: MatchMediaFn | null): boolean {
  const fn = getMatchMedia(matchMedia)
  if (!fn) return false
  try {
    return Boolean(fn(darkMediaQuery)?.matches)
  } catch {
    return false
  }
}

export function resolveTheme(preference: ThemePreference, prefersDark?: boolean): ResolvedTheme {
  const normalized = parseThemePreference(preference)
  if (normalized === 'light' || normalized === 'dark') return normalized
  return (prefersDark ?? systemPrefersDark()) ? 'dark' : 'light'
}

export function applyTheme(preference: ThemePreference, options: ThemeApplyOptions = {}): ResolvedTheme {
  const normalized = parseThemePreference(preference)
  const resolved = resolveTheme(normalized, normalized === 'system' ? systemPrefersDark(options.matchMedia) : undefined)
  const root =
    options.root !== undefined ? options.root : typeof document !== 'undefined' ? document.documentElement : null
  if (root) {
    root.dataset.theme = resolved
    root.dataset.themePreference = normalized
    root.style.colorScheme = resolved
  }
  return resolved
}

export function subscribeSystemTheme(
  preference: ThemePreference,
  onChange?: (resolved: ResolvedTheme) => void,
  options: ThemeApplyOptions = {},
): () => void {
  if (parseThemePreference(preference) !== 'system') return () => {}
  const fn = getMatchMedia(options.matchMedia)
  if (!fn) return () => {}
  const mql = fn(darkMediaQuery)
  if (!mql) return () => {}

  const listener = (event: { matches: boolean }) => {
    const resolved: ResolvedTheme = event.matches ? 'dark' : 'light'
    const root =
      options.root !== undefined ? options.root : typeof document !== 'undefined' ? document.documentElement : null
    if (root) {
      root.dataset.theme = resolved
      root.dataset.themePreference = 'system'
      root.style.colorScheme = resolved
    }
    onChange?.(resolved)
  }

  if (typeof mql.addEventListener === 'function') {
    mql.addEventListener('change', listener)
    return () => mql.removeEventListener?.('change', listener)
  }
  if (typeof mql.addListener === 'function') {
    mql.addListener(listener)
    return () => mql.removeListener?.(listener)
  }
  return () => {}
}

export function initializeTheme(
  options: ThemeApplyOptions & {
    storage?: StorageLike
    onChange?: (resolved: ResolvedTheme) => void
  } = {},
): { preference: ThemePreference; resolved: ResolvedTheme; dispose: () => void } {
  const preference = getStoredThemePreference(options.storage)
  const resolved = applyTheme(preference, options)
  const dispose = subscribeSystemTheme(preference, options.onChange, options)
  return { preference, resolved, dispose }
}
