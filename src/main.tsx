import { StrictMode, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { AppErrorBoundary } from './components/AppErrorBoundary'
import './designSystem.css'
import './styles.css'
import { installRuntimeLogging, logInfo } from './runtimeLogging'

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

async function mount() {
  let RootComponent: ComponentType
  if (isProfileSwitchOverlay) {
    const mod = await import('./components/ProfileSwitchOverlay')
    RootComponent = mod.ProfileSwitchOverlay
  } else if (isQuickOverlay) {
    const mod = await import('./components/QuickOverlay')
    RootComponent = mod.QuickOverlay
  } else {
    const [{ default: App }, { bootstrapAppStorage }, { initializeTencentRum }] = await Promise.all([
      import('./App'),
      import('./appStorage'),
      import('./telemetry'),
    ])
    initializeTencentRum(import.meta.env.TENCENT_RUM_ID)
    await bootstrapAppStorage()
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
