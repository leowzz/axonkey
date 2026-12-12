import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyTheme,
  darkMediaQuery,
  getStoredThemePreference,
  initializeTheme,
  parseThemePreference,
  resolveTheme,
  storeThemePreference,
  subscribeSystemTheme,
  themeStorageKey,
} from '../src/theme.ts'

function createFakeStorage(seed = {}) {
  const map = new Map(Object.entries(seed))
  return {
    map,
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
  }
}

function createFakeRoot() {
  return {
    dataset: {},
    style: { colorScheme: '' },
  }
}

function createFakeMatchMedia(initialDark = false) {
  let matches = initialDark
  const listeners = new Set()
  const matchMedia = query => {
    assert.equal(query, darkMediaQuery)
    return {
      get matches() {
        return matches
      },
      addEventListener(type, fn) {
        if (type === 'change') listeners.add(fn)
      },
      removeEventListener(type, fn) {
        if (type === 'change') listeners.delete(fn)
      },
    }
  }
  return {
    matchMedia,
    listenerCount: () => listeners.size,
    emit(nextDark) {
      matches = nextDark
      for (const fn of listeners) fn({ matches: nextDark })
    },
  }
}

test('parseThemePreference validates values and falls back to system', () => {
  assert.equal(parseThemePreference('light'), 'light')
  assert.equal(parseThemePreference('dark'), 'dark')
  assert.equal(parseThemePreference('system'), 'system')
  assert.equal(parseThemePreference('invalid'), 'system')
  assert.equal(parseThemePreference(null), 'system')
  assert.equal(parseThemePreference(undefined), 'system')
})

test('storage helpers read and persist normalized theme preferences', () => {
  const storage = createFakeStorage()
  assert.equal(getStoredThemePreference(storage), 'system')

  storeThemePreference('dark', storage)
  assert.equal(storage.map.get(themeStorageKey), 'dark')
  assert.equal(getStoredThemePreference(storage), 'dark')

  storage.map.set(themeStorageKey, 'corrupted')
  assert.equal(getStoredThemePreference(storage), 'system')
})

test('resolveTheme respects explicit choices and delegates system preference', () => {
  assert.equal(resolveTheme('light', true), 'light')
  assert.equal(resolveTheme('dark', false), 'dark')
  assert.equal(resolveTheme('system', true), 'dark')
  assert.equal(resolveTheme('system', false), 'light')
})

test('applyTheme updates root dataset and colorScheme across light, dark, and system', () => {
  const root = createFakeRoot()
  const media = createFakeMatchMedia(true)

  assert.equal(applyTheme('dark', { root, matchMedia: media.matchMedia }), 'dark')
  assert.equal(root.dataset.theme, 'dark')
  assert.equal(root.dataset.themePreference, 'dark')
  assert.equal(root.style.colorScheme, 'dark')

  assert.equal(applyTheme('light', { root, matchMedia: media.matchMedia }), 'light')
  assert.equal(root.dataset.theme, 'light')
  assert.equal(root.dataset.themePreference, 'light')
  assert.equal(root.style.colorScheme, 'light')

  assert.equal(applyTheme('system', { root, matchMedia: media.matchMedia }), 'dark')
  assert.equal(root.dataset.theme, 'dark')
  assert.equal(root.dataset.themePreference, 'system')
  assert.equal(root.style.colorScheme, 'dark')
})

test('subscribeSystemTheme reacts to OS theme changes only when preference is system and cleans up', () => {
  const root = createFakeRoot()
  const media = createFakeMatchMedia(false)
  const observed = []

  const noopDispose = subscribeSystemTheme('dark', resolved => observed.push(resolved), {
    root,
    matchMedia: media.matchMedia,
  })
  assert.equal(media.listenerCount(), 0)
  noopDispose()

  const dispose = subscribeSystemTheme('system', resolved => observed.push(resolved), {
    root,
    matchMedia: media.matchMedia,
  })
  assert.equal(media.listenerCount(), 1)

  media.emit(true)
  assert.deepEqual(observed, ['dark'])
  assert.equal(root.dataset.theme, 'dark')
  assert.equal(root.style.colorScheme, 'dark')

  media.emit(false)
  assert.deepEqual(observed, ['dark', 'light'])
  assert.equal(root.dataset.theme, 'light')
  assert.equal(root.style.colorScheme, 'light')

  dispose()
  assert.equal(media.listenerCount(), 0)
})

test('initializeTheme restores stored preference, applies it, and tracks system changes', () => {
  const storage = createFakeStorage({ [themeStorageKey]: 'system' })
  const root = createFakeRoot()
  const media = createFakeMatchMedia(true)
  const changes = []

  const session = initializeTheme({
    storage,
    root,
    matchMedia: media.matchMedia,
    onChange: resolved => changes.push(resolved),
  })

  assert.equal(session.preference, 'system')
  assert.equal(session.resolved, 'dark')
  assert.equal(root.dataset.theme, 'dark')

  media.emit(false)
  assert.deepEqual(changes, ['light'])
  assert.equal(root.dataset.theme, 'light')

  session.dispose()
  assert.equal(media.listenerCount(), 0)
})
