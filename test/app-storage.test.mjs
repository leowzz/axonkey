import assert from 'node:assert/strict'
import test from 'node:test'
import {
  appStorage,
  bootstrapAppStorage,
  flushAppStorage,
  resetAppStorageForTests,
  storageMigrationMarkerKey,
} from '../src/appStorage.ts'
import { readMappingPanelWidths, storeMappingPanelWidths, mappingPanelLayoutStorageKey } from '../src/components/mappingPanelLayout.ts'

function createMapStorage(seed = {}) {
  const map = new Map(Object.entries(seed))
  return {
    map,
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
  }
}

test('native bootstrap migrates legacy localStorage non-destructively and skips re-importing after marker is written', async t => {
  t.after(() => resetAppStorageForTests())
  const disk = new Map([['axonkey.settings.v1', '{"enabled":true,"mouseEdgeWidth":5}']])
  const legacy = createMapStorage({
    'axonkey.settings.v1': '{"enabled":false}',
    'axonkey.mapping-profiles.v2': '{"version":2,"profiles":[]}',
    'axonkey.saved-sequences.v1': '[{"id":"1","name":"清空"}]',
    'axonkey.device-model-catalog.cache.v2': '{"items":[]}',
  })

  const invokeMock = async (cmd, args) => {
    if (cmd === 'load_app_config') return Object.fromEntries(disk.entries())
    if (cmd === 'update_app_config') {
      for (const [key, value] of Object.entries(args.updates)) {
        if (value === null) disk.delete(key)
        else disk.set(key, value)
      }
      return
    }
    assert.fail(`Unexpected command: ${cmd}`)
  }

  await bootstrapAppStorage({
    forceNative: true,
    legacyStorage: legacy,
    invokeFn: invokeMock,
  })

  // Existing native disk entry wins over stale WebView entry; missing keys migrate to disk with marker.
  assert.equal(appStorage.getItem('axonkey.settings.v1'), '{"enabled":true,"mouseEdgeWidth":5}')
  assert.equal(appStorage.getItem('axonkey.mapping-profiles.v2'), '{"version":2,"profiles":[]}')
  assert.equal(appStorage.getItem('axonkey.saved-sequences.v1'), '[{"id":"1","name":"清空"}]')
  assert.equal(disk.get('axonkey.mapping-profiles.v2'), '{"version":2,"profiles":[]}')
  assert.equal(disk.get('axonkey.saved-sequences.v1'), '[{"id":"1","name":"清空"}]')
  assert.equal(disk.get(storageMigrationMarkerKey), '1')

  // Legacy WebView localStorage is preserved intact during automatic migration for rollback safety.
  assert.equal(legacy.map.get('axonkey.mapping-profiles.v2'), '{"version":2,"profiles":[]}')
  assert.equal(legacy.map.get('axonkey.saved-sequences.v1'), '[{"id":"1","name":"清空"}]')
  assert.equal(legacy.map.has('axonkey.device-model-catalog.cache.v2'), true)

  // Subsequent writes coalesce and explicit removeItem deletes from disk; next boot never re-imports legacy keys.
  appStorage.setItem('axonkey.ui-state.v1', '{"activePage":"mapping"}')
  appStorage.setItem('axonkey.ui-state.v1', '{"activePage":"settings"}')
  appStorage.removeItem('axonkey.saved-sequences.v1')
  await flushAppStorage()

  assert.equal(disk.get('axonkey.ui-state.v1'), '{"activePage":"settings"}')
  assert.equal(disk.has('axonkey.saved-sequences.v1'), false)

  // Simulate restarting the upgraded app while legacy localStorage still holds another untouched key.
  resetAppStorageForTests()
  legacy.map.set('axonkey.saved-sequences.v1', '[{"id":"stale","name":"旧残留"}]')
  await bootstrapAppStorage({
    forceNative: true,
    legacyStorage: legacy,
    invokeFn: invokeMock,
  })
  assert.equal(appStorage.getItem('axonkey.saved-sequences.v1'), null)
  assert.equal(appStorage.getItem('axonkey.ui-state.v1'), '{"activePage":"settings"}')
})

test('transient disk write failure during upgrade migration preserves all legacy data and retries cleanly', async t => {
  t.after(() => resetAppStorageForTests())
  const disk = new Map()
  const legacy = createMapStorage({
    'axonkey.mapping-profiles.v2': '{"version":2,"profiles":[{"id":"mouse:work","name":"办公"}]}',
    'axonkey.saved-sequences.v1': '[{"id":"seq-1","name":"常用提示词"}]',
  })
  let failWrite = true

  await bootstrapAppStorage({
    forceNative: true,
    legacyStorage: legacy,
    invokeFn: async (cmd, args) => {
      if (cmd === 'load_app_config') return Object.fromEntries(disk.entries())
      if (cmd === 'update_app_config') {
        if (failWrite) throw new Error('disk temporarily full')
        for (const [key, value] of Object.entries(args.updates)) {
          if (value === null) disk.delete(key)
          else disk.set(key, value)
        }
        return
      }
      assert.fail(`Unexpected command: ${cmd}`)
    },
  })

  // Even when the initial disk write failed, neither memory nor legacy localStorage loses any user config!
  assert.equal(
    appStorage.getItem('axonkey.mapping-profiles.v2'),
    '{"version":2,"profiles":[{"id":"mouse:work","name":"办公"}]}',
  )
  assert.equal(
    legacy.map.get('axonkey.mapping-profiles.v2'),
    '{"version":2,"profiles":[{"id":"mouse:work","name":"办公"}]}',
  )
  assert.equal(disk.has(storageMigrationMarkerKey), false)

  // Once disk recovers, flushing persists both the queued migration and any new edits.
  failWrite = false
  await flushAppStorage()
  assert.equal(
    disk.get('axonkey.mapping-profiles.v2'),
    '{"version":2,"profiles":[{"id":"mouse:work","name":"办公"}]}',
  )
  assert.equal(disk.get('axonkey.saved-sequences.v1'), '[{"id":"seq-1","name":"常用提示词"}]')
  assert.equal(disk.get(storageMigrationMarkerKey), '1')

  // Subsequent failed runtime writes reject explicit flushAppStorage() and re-queue without losing newer edits.
  failWrite = true
  appStorage.setItem('axonkey.audio-settings.v2', '{"gain":6}')
  await assert.rejects(() => flushAppStorage(), /disk temporarily full/)
  appStorage.setItem('axonkey.ui-state.v1', '{"activePage":"settings"}')

  failWrite = false
  await flushAppStorage()
  assert.equal(disk.get('axonkey.audio-settings.v2'), '{"gain":6}')
  assert.equal(disk.get('axonkey.ui-state.v1'), '{"activePage":"settings"}')
})

test('non-native mode delegates directly to fallback localStorage', t => {
  const prevWindow = globalThis.window
  t.after(() => {
    globalThis.window = prevWindow
    resetAppStorageForTests()
  })
  resetAppStorageForTests()
  const fallback = createMapStorage()
  globalThis.window = { localStorage: fallback }

  appStorage.setItem('axonkey.settings.v1', '{"mouseEnabled":true}')
  assert.equal(appStorage.getItem('axonkey.settings.v1'), '{"mouseEnabled":true}')
  assert.equal(fallback.map.get('axonkey.settings.v1'), '{"mouseEnabled":true}')
  appStorage.removeItem('axonkey.settings.v1')
  assert.equal(appStorage.getItem('axonkey.settings.v1'), null)
})

test('panel widths persist per device across native reloads, migrate from legacy storage and reset independently', async t => {
  t.after(() => resetAppStorageForTests())
  const disk = new Map()
  const legacy = createMapStorage({ [mappingPanelLayoutStorageKey]: JSON.stringify({ g17: { diagram: 420, library: 280 } }) })
  const invokeFn = async (cmd, args) => {
    if (cmd === 'load_app_config') return Object.fromEntries(disk)
    assert.equal(cmd, 'update_app_config')
    for (const [key, value] of Object.entries(args.updates)) {
      if (value === null) disk.delete(key)
      else disk.set(key, value)
    }
  }
  await bootstrapAppStorage({ forceNative: true, legacyStorage: legacy, invokeFn })
  assert.deepEqual(readMappingPanelWidths('g17'), { diagram: 420, library: 280 })
  assert.deepEqual(readMappingPanelWidths('g17-second'), {})
  storeMappingPanelWidths('g17-second', { diagram: 310, library: 250 })
  storeMappingPanelWidths('g17', { diagram: undefined, library: 360 })
  await flushAppStorage()
  resetAppStorageForTests()
  await bootstrapAppStorage({ forceNative: true, legacyStorage: legacy, invokeFn })
  assert.deepEqual(readMappingPanelWidths('g17'), { library: 360 })
  assert.deepEqual(readMappingPanelWidths('g17-second'), { diagram: 310, library: 250 })
  storeMappingPanelWidths('g17', {})
  assert.deepEqual(readMappingPanelWidths('g17'), {})
  assert.deepEqual(readMappingPanelWidths('g17-second'), { diagram: 310, library: 250 })
  await flushAppStorage()
})

test('invalid panel preferences fall back to automatic sizing while valid fields remain usable', async t => {
  t.after(() => resetAppStorageForTests())
  await bootstrapAppStorage({ forceNative: true, legacyStorage: null, invokeFn: async cmd => cmd === 'load_app_config' ? { [storageMigrationMarkerKey]: '1' } : undefined })
  for (const raw of ['{broken', 'null', '[]', '42']) {
    appStorage.setItem(mappingPanelLayoutStorageKey, raw)
    assert.deepEqual(readMappingPanelWidths('one'), {})
  }
  appStorage.setItem(mappingPanelLayoutStorageKey, JSON.stringify({ one: { diagram: -1, library: 280 }, two: { diagram: '300', library: null } }))
  assert.deepEqual(readMappingPanelWidths('one'), { library: 280 })
  assert.deepEqual(readMappingPanelWidths('two'), {})
  await flushAppStorage()
})

test('in-flight background disk write failure rejects flushAppStorage and background retries use backoff', async t => {
  t.after(() => resetAppStorageForTests())
  const disk = new Map([[storageMigrationMarkerKey, '1']])

  // Part 1: Background flush is already in flight when flushAppStorage() is awaited; failure must reject, not succeed silently.
  let rejectInFlightWrite
  let writeStarted
  const inFlightStarted = new Promise(resolve => {
    writeStarted = resolve
  })
  let failNextWrite = false
  await bootstrapAppStorage({
    forceNative: true,
    legacyStorage: null,
    invokeFn: async (cmd, args) => {
      if (cmd === 'load_app_config') return Object.fromEntries(disk.entries())
      assert.equal(cmd, 'update_app_config')
      if (rejectInFlightWrite === undefined) {
        writeStarted()
        return new Promise((_resolve, reject) => {
          rejectInFlightWrite = reject
        })
      }
      if (failNextWrite) throw new Error('still failing')
      for (const [key, value] of Object.entries(args.updates)) {
        if (value === null) disk.delete(key)
        else disk.set(key, value)
      }
    },
  })

  appStorage.setItem('axonkey.settings.v1', '{"inFlight":true}')
  await inFlightStarted
  const flushing = flushAppStorage()
  rejectInFlightWrite(new Error('background disk failure'))
  await assert.rejects(() => flushing, /background disk failure/)
  assert.equal(disk.has('axonkey.settings.v1'), false)

  // Subsequent explicit flush succeeds and persists the re-queued update.
  await flushAppStorage()
  assert.equal(disk.get('axonkey.settings.v1'), '{"inFlight":true}')

  // Part 2: Background write failures automatically retry with exponential backoff until succeeding.
  resetAppStorageForTests()
  const retryDisk = new Map([[storageMigrationMarkerKey, '1']])
  const attemptTimestamps = []
  let resolvePersisted
  const persisted = new Promise(resolve => {
    resolvePersisted = resolve
  })

  await bootstrapAppStorage({
    forceNative: true,
    legacyStorage: null,
    invokeFn: async (cmd, args) => {
      if (cmd === 'load_app_config') return Object.fromEntries(retryDisk.entries())
      assert.equal(cmd, 'update_app_config')
      attemptTimestamps.push(Date.now())
      if (attemptTimestamps.length <= 2) {
        throw new Error(`transient write failure #${attemptTimestamps.length}`)
      }
      for (const [key, value] of Object.entries(args.updates)) {
        if (value === null) retryDisk.delete(key)
        else retryDisk.set(key, value)
      }
      resolvePersisted()
    },
  })

  appStorage.setItem('axonkey.theme.v1', 'dark')
  await persisted
  assert.equal(attemptTimestamps.length, 3)
  assert.ok(attemptTimestamps[1] - attemptTimestamps[0] >= 100, 'first retry should wait backoff delay')
  assert.ok(attemptTimestamps[2] - attemptTimestamps[1] >= 250, 'second retry should wait longer exponential backoff')
  assert.equal(retryDisk.get('axonkey.theme.v1'), 'dark')
})
