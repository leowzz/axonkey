import assert from 'node:assert/strict'
import test from 'node:test'
import { createBehavior, parseMappingImport } from '../src/behaviorModel.ts'
import { packageFor } from '../src/devices/integration/model.ts'
import {
  applyImportedInstanceProfile,
  createInstanceProfileExport,
  instanceProfileExportFilename,
  parseInstanceProfileImport,
  resolveImportPreviewInputs,
} from '../src/devices/integration/instanceProfileTransfer.ts'

test('instance profile export/import round-trips for rc003 and remains compatible with legacy mapping transfer', () => {
  const pkg = packageFor('rc003')
  const instance = {
    id: 'inst-1',
    kind: 'rc003',
    name: '小米遥控器',
    binding: 'BTHLEDEVICE\\1',
    enabled: true,
    activeProfileId: 'default',
    profiles: [
      {
        id: 'default',
        name: '默认配置',
        behaviors: {
          volumeUp: {
            click: [createBehavior({ type: 'shortcut', keys: ['Meta', 'Up'] })],
            doubleClick: [],
            longPress: [],
          },
          home: {
            click: [createBehavior({ type: 'shortcut', keys: ['Meta', 'Tab'] })],
            doubleClick: [],
            longPress: [],
          },
        },
      },
    ],
  }
  const exported = createInstanceProfileExport(instance, instance.profiles[0], pkg, '2026-12-15T08:00:54.000Z')
  assert.equal(exported.format, 'axonkey-mapping')
  assert.equal(exported.deviceId, 'rc003')
  assert.equal(exported.profileName, '默认配置')
  assert.equal(Object.keys(exported.behaviors).length, pkg.inputs.length)

  const parsed = parseInstanceProfileImport(JSON.stringify(exported), pkg)
  assert.equal(parsed.profileName, '默认配置')
  assert.deepEqual(parsed.behaviors.volumeUp.click[0].keys, ['Meta', 'Up'])
  assert.deepEqual(parsed.behaviors.home.click[0].keys, ['Meta', 'Tab'])

  // Also stays readable by legacy rc003 mapping parser
  const legacyParsed = parseMappingImport(JSON.stringify(exported), 'rc003')
  assert.ok(legacyParsed)
  assert.deepEqual(legacyParsed.behaviors.volumeUp.click[0].keys, ['Meta', 'Up'])
})

test('instance profile export/import preserves Kivo OLED display config and bumps minAppVersion for command behaviors', () => {
  const pkg = packageFor('kivoK18Lite')
  const firstKey = pkg.inputs[0].id
  const exported = createInstanceProfileExport(
    { kind: 'kivoK18Lite', enabled: true },
    {
      name: '工作流',
      display: { mode: 'custom', line1: 'Work', line2: 'Mode' },
      behaviors: {
        [firstKey]: {
          click: [createBehavior({ type: 'runCommand', command: 'echo ok' })],
          doubleClick: [],
          longPress: [],
        },
      },
    },
    pkg,
  )
  assert.equal(exported.version, 3)
  assert.equal(exported.minAppVersion, '1.9.19')
  const parsed = parseInstanceProfileImport(JSON.stringify(exported), pkg)
  assert.deepEqual(parsed.display, { mode: 'custom', line1: 'Work', line2: 'Mode' })
  assert.equal(parsed.behaviors[firstKey].click[0].command, 'echo ok')
})

test('parseInstanceProfileImport rejects mismatched device models, full backups, and invalid keys with clear errors', () => {
  const rc003 = packageFor('rc003')
  const xbox = packageFor('xboxBluetooth')
  const xboxExport = createInstanceProfileExport(
    { kind: 'xboxBluetooth', enabled: true },
    { name: '手柄', behaviors: {} },
    xbox,
  )
  assert.throws(
    () => parseInstanceProfileImport(JSON.stringify(xboxExport), rc003),
    /无法导入到「小米蓝牙遥控器2Pro」/,
  )
  assert.throws(
    () => parseInstanceProfileImport(JSON.stringify({ format: 'axonkey-backup', version: 2 }), rc003),
    /设置 → 数据备份/,
  )
  const badKey = createInstanceProfileExport({ kind: 'rc003', enabled: true }, { name: 'A', behaviors: {} }, rc003)
  badKey.behaviors.nonExistentKey = { click: [], doubleClick: [], longPress: [] }
  assert.throws(() => parseInstanceProfileImport(JSON.stringify(badKey), rc003), /不支持的按键/)
})

test('applyImportedInstanceProfile supports both save-as-new (with deduplicated name & app binding) and overwrite', () => {
  const base = {
    id: 'inst-1',
    kind: 'rc003',
    name: '小米蓝牙遥控器2Pro',
    binding: 'BTHLEDEVICE\\NEW',
    enabled: true,
    activeProfileId: 'default',
    applicationProfiles: [
      { application: { id: 'win:code', name: 'VS Code', path: 'C:\\code.exe' }, profileId: 'default' },
    ],
    profiles: [{ id: 'default', name: '默认配置', behaviors: {} }],
  }
  const imported = {
    profileName: '默认配置',
    behaviors: {
      home: { click: [createBehavior({ type: 'key', key: 'Tab' })], doubleClick: [], longPress: [] },
    },
  }

  const overwritten = applyImportedInstanceProfile(base, imported, {
    mode: 'overwrite',
    name: '默认配置',
    targetProfileId: 'default',
  })
  assert.equal(overwritten.profileName, '默认配置')
  assert.equal(overwritten.instance.profiles.length, 1)
  assert.equal(overwritten.instance.profiles[0].behaviors.home.click[0].key, 'Tab')

  const addedGlobal = applyImportedInstanceProfile(base, imported, {
    mode: 'new',
    name: '默认配置',
    targetProfileId: 'default',
  })
  assert.equal(addedGlobal.profileName, '默认配置 2')
  assert.equal(addedGlobal.instance.profiles.length, 2)
  assert.equal(addedGlobal.instance.activeProfileId, addedGlobal.instance.profiles[1].id)

  const addedForApp = applyImportedInstanceProfile(base, imported, {
    mode: 'new',
    name: '代码专用',
    targetProfileId: 'default',
    appId: 'win:code',
  })
  assert.equal(addedForApp.profileName, '代码专用')
  assert.equal(addedForApp.instance.activeProfileId, 'default')
  assert.equal(addedForApp.instance.applicationProfiles[0].profileId, addedForApp.instance.profiles[1].id)
})

test('instanceProfileExportFilename includes sanitized device/profile names and local timestamp', () => {
  assert.equal(
    instanceProfileExportFilename('小米遥控器', '默认配置', new Date(2026, 11, 15, 16, 0, 54)),
    'axonkey-profile-小米遥控器-默认配置-20261215-160054.json',
  )
})

test('axonkeyMobile profile export/import preserves dynamic tile inputs across pages and rejects invalid keys', () => {
  const pkg = packageFor('axonkeyMobile')
  const exported = createInstanceProfileExport(
    { kind: 'axonkeyMobile', enabled: true },
    {
      name: '通用遥控与语音输入',
      behaviors: {
        'remote.back': {
          click: [createBehavior({ type: 'key', key: 'Backspace' })],
          doubleClick: [],
          longPress: [createBehavior({ type: 'shortcut', keys: ['Ctrl', 'Z'] })],
        },
        'tile.mxvwa7p1hxri2': {
          click: [createBehavior({ type: 'key', key: 'Enter' })],
          doubleClick: [],
          longPress: [],
        },
        'tile.emptyOnly': { click: [], doubleClick: [], longPress: [] },
        'mobile.voice': {
          click: [createBehavior({ type: 'shortcut', keys: ['Ctrl', 'Shift', 'D'] })],
          doubleClick: [],
          longPress: [],
        },
      },
    },
    pkg,
    '2026-12-21T02:50:21.817Z',
  )
  assert.ok('tile.mxvwa7p1hxri2' in exported.behaviors)
  assert.equal('tile.emptyOnly' in exported.behaviors, false)

  // Importing a profile exported from another mobile page (with extra empty and configured tile.* keys)
  const crossPageJson = JSON.stringify({
    format: 'axonkey-mapping',
    version: 2,
    exportedAt: '2026-12-21T02:50:21.817Z',
    deviceId: 'axonkeyMobile',
    enabled: true,
    profileName: '通用遥控与语音输入',
    behaviors: {
      'tile.mxvwi1e5txsw7': { click: [], doubleClick: [], longPress: [] },
      'tile.mxvwa7p1hxri2': {
        click: [{ id: '45e9458a5c48d4debdc7ae81ce264fc2', enabled: true, type: 'key', key: 'Enter' }],
        doubleClick: [],
        longPress: [],
      },
      'remote.back': {
        click: [{ id: 'af4f9966-e63a-4ad7-af5b-39a7f90e4ff2', enabled: true, type: 'key', key: 'Backspace' }],
        doubleClick: [],
        longPress: [{ id: 'd495c13a-7992-4e73-a4d8-f26a6c48095d', enabled: true, type: 'shortcut', keys: ['Ctrl', 'Z'] }],
      },
      'mobile.voice': {
        click: [{ id: '12973280c0e9e85ed7ab5a7a94894211', enabled: true, type: 'shortcut', keys: ['Ctrl', 'Shift', 'D'] }],
        doubleClick: [],
        longPress: [],
      },
    },
  })
  const parsed = parseInstanceProfileImport(crossPageJson, pkg)
  assert.equal(parsed.profileName, '通用遥控与语音输入')
  assert.equal(parsed.behaviors['tile.mxvwa7p1hxri2'].click[0].key, 'Enter')
  assert.equal(parsed.behaviors['remote.back'].click[0].key, 'Backspace')
  assert.deepEqual(parsed.behaviors['mobile.voice'].click[0].keys, ['Ctrl', 'Shift', 'D'])
  assert.equal('tile.mxvwi1e5txsw7' in parsed.behaviors, false)

  assert.throws(
    () =>
      parseInstanceProfileImport(
        JSON.stringify({
          format: 'axonkey-mapping',
          version: 2,
          deviceId: 'axonkeyMobile',
          behaviors: { 'bad key with spaces': { click: [], doubleClick: [], longPress: [] } },
        }),
        pkg,
      ),
    /不支持的按键/,
  )
})

test('axonkeyMobile profile export/import round-trips profile-scoped mobileDeck, strips derived fields, and resolves preview labels', () => {
  const pkg = packageFor('axonkeyMobile')
  const rc003 = packageFor('rc003')
  const customLayout = {
    activePageId: 'custom-remote',
    trackpadSplit: 0.25,
    pointerSensitivity: 1.6,
    scrollSensitivity: 1.1,
    pages: [
      {
        id: 'custom-remote',
        name: '自定义遥控',
        layout: 'remote',
        columns: 3,
        tiles: [
          {
            id: 'tile.mxvwa7p1hxri2',
            label: '发送确认',
            actionSummary: 'Enter',
            icon: 'enter',
            accent: 'blue',
            colSpan: 2,
            rowSpan: 1,
            mode: 'gesture',
            hasDoubleClick: true,
            hasLongPress: false,
          },
        ],
        zones: [
          {
            id: 'zone-keys',
            kind: 'bento-grid',
            columns: 2,
            tileIds: ['tile.mxvwa7p1hxri2'],
          },
          {
            id: 'zone-voice',
            kind: 'voice-dock',
            padHeight: 'tall',
            tileIds: ['should-be-cleared'],
          },
        ],
      },
    ],
  }
  const exported = createInstanceProfileExport(
    { kind: 'axonkeyMobile', enabled: true },
    {
      name: '带布局配置',
      mobileDeck: customLayout,
      behaviors: {
        'tile.mxvwa7p1hxri2': {
          click: [createBehavior({ type: 'key', key: 'Enter' })],
          doubleClick: [],
          longPress: [],
        },
      },
    },
    pkg,
    '2026-12-21T04:00:00.000Z',
  )
  assert.ok(exported.mobileDeck)
  assert.equal(exported.mobileDeck.activePageId, 'custom-remote')
  assert.equal('actionSummary' in exported.mobileDeck.pages[0].tiles[0], false)
  assert.equal('hasDoubleClick' in exported.mobileDeck.pages[0].tiles[0], false)
  assert.deepEqual(exported.mobileDeck.pages[0].zones[1].tileIds, [])

  const parsed = parseInstanceProfileImport(JSON.stringify(exported), pkg)
  assert.equal(parsed.mobileDeck?.pages[0].tiles[0].label, '发送确认')
  assert.equal(parsed.mobileDeck?.pointerSensitivity, 1.6)

  const previewInputs = resolveImportPreviewInputs('axonkeyMobile', [], parsed.mobileDeck)
  assert.equal(previewInputs.find(item => item.id === 'tile.mxvwa7p1hxri2')?.label, '发送确认')

  // Apply as new profile preserves imported mobileDeck; legacy import without mobileDeck inherits active layout
  const baseInstance = {
    id: 'mobile-1',
    kind: 'axonkeyMobile',
    name: 'Axonkey Mobile',
    binding: null,
    enabled: true,
    activeProfileId: 'p-default',
    profiles: [
      {
        id: 'p-default',
        name: '默认配置',
        behaviors: {},
        mobileDeck: parsed.mobileDeck,
      },
    ],
  }
  const addedWithDeck = applyImportedInstanceProfile(baseInstance, parsed, {
    mode: 'new',
    name: '带布局配置',
    targetProfileId: 'p-default',
  })
  assert.equal(addedWithDeck.instance.profiles[1].mobileDeck?.activePageId, 'custom-remote')

  const legacyWithoutDeck = {
    profileName: '旧配置',
    behaviors: {
      'remote.back': { click: [createBehavior({ type: 'key', key: 'Backspace' })], doubleClick: [], longPress: [] },
    },
  }
  const overwritten = applyImportedInstanceProfile(baseInstance, legacyWithoutDeck, {
    mode: 'overwrite',
    name: '默认配置',
    targetProfileId: 'p-default',
  })
  assert.equal(overwritten.instance.profiles[0].mobileDeck?.activePageId, 'custom-remote')

  // Reject mobileDeck on non-mobile devices and invalid activePageId
  assert.throws(
    () =>
      parseInstanceProfileImport(
        JSON.stringify({
          format: 'axonkey-mapping',
          version: 2,
          deviceId: 'rc003',
          behaviors: {},
          mobileDeck: exported.mobileDeck,
        }),
        rc003,
      ),
    /仅 Axonkey Mobile/,
  )
  assert.throws(
    () =>
      parseInstanceProfileImport(
        JSON.stringify({
          ...exported,
          mobileDeck: { ...exported.mobileDeck, activePageId: 'missing-page' },
        }),
        pkg,
      ),
    /当前页面不存在/,
  )
})
