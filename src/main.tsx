import { StrictMode, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { AppErrorBoundary } from './components/AppErrorBoundary'
import './designSystem.css'
import './styles.css'
import { appStorage, bootstrapAppStorage } from './appStorage'
import { installRuntimeLogging, logInfo } from './runtimeLogging'
import { applyTheme, parseThemePreference, subscribeSystemTheme, themeStorageKey } from './theme'

// The remote voice button sends F5; cancel refresh without blocking key handlers.
const preventF5Refresh = (event: KeyboardEvent) => {
  if (event.key === 'F5' || event.code === 'F5') event.preventDefault()
}
window.addEventListener('keydown', preventF5Refresh, true)

window.addEventListener('contextmenu', event => {
  const target = event.target
  if (!(target instanceof Element)) return
  const field = target.closest('input, textarea, [contenteditable], a[href]')
  if (
    field instanceof HTMLTextAreaElement ||
    (field instanceof HTMLInputElement &&
      ['text', 'search', 'url', 'tel', 'email', 'password', 'number'].includes(field.type)) ||
    (field instanceof HTMLElement && field.isContentEditable) ||
    field instanceof HTMLAnchorElement
  )
    return
  event.preventDefault()
})

installRuntimeLogging()
logInfo('Frontend runtime initialized')

const overlayView = new URLSearchParams(window.location.search).get('view')
const isProfileSwitchOverlay = overlayView === 'profile-switch-overlay'
const isQuickOverlay = overlayView === 'quick-overlay'
if (isProfileSwitchOverlay) document.documentElement.classList.add('profile-switch-overlay-window')
if (isQuickOverlay) document.documentElement.classList.add('quick-overlay-window')

const readEarlyThemePreference = () => {
  try {
    const raw = window.localStorage.getItem(themeStorageKey)
    return raw ? parseThemePreference(raw) : 'light'
  } catch {
    return 'light'
  }
}

let disposeThemeSubscription = () => {}

const syncActiveTheme = (pref: ReturnType<typeof parseThemePreference>) => {
  disposeThemeSubscription()
  applyTheme(pref)
  disposeThemeSubscription = subscribeSystemTheme(pref)
}

syncActiveTheme(readEarlyThemePreference())

// Keep long-lived secondary overlay windows in sync when the main window switches theme.
window.addEventListener('storage', event => {
  if (event.key !== themeStorageKey) return
  syncActiveTheme(event.newValue ? parseThemePreference(event.newValue) : 'light')
})

async function mount() {
  let RootComponent: ComponentType
  if (isProfileSwitchOverlay) {
    const mod = await import('./components/ProfileSwitchOverlay')
    RootComponent = mod.ProfileSwitchOverlay
  } else if (isQuickOverlay) {
    const mod = await import('./components/QuickOverlay')
    RootComponent = mod.QuickOverlay
  } else {
    const [{ default: App }, { getStoredSettings }, { initializeTencentRum }] = await Promise.all([
      import('./App'),
      import('./appConfig'),
      import('./telemetry'),
    ])
    initializeTencentRum(import.meta.env.TENCENT_RUM_ID)
    await bootstrapAppStorage()
    const hydratedTheme = getStoredSettings().theme ?? 'light'
    syncActiveTheme(hydratedTheme)
    try {
      appStorage.setItem(themeStorageKey, hydratedTheme)
      window.localStorage.setItem(themeStorageKey, hydratedTheme)
    } catch {
      // Best-effort mirror for secondary overlay windows.
    }
    RootComponent = App
  }
  const root = createRoot(document.getElementById('root')!)
  root.render(
    <StrictMode>
      <AppErrorBoundary>
        <RootComponent />
      </AppErrorBoundary>
    </StrictMode>,
  )
}

void mount()
