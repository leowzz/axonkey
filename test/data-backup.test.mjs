import assert from 'node:assert/strict'
import test from 'node:test'
import {
  backupFilename,
  createDataBackup,
  parseDataBackup,
  planBackupInstanceRestore,
  writeBackupStorage,
  restoreBackupStorage,
} from '../src/dataBackup.ts'
import { inspectBackupHighRiskBehaviors } from '../src/cloud/cloudData.ts'
import { sampleData, legacyBackup } from './fixtures/data-backup.mjs'
import { parseBackupImport, migrateBackupImport } from '../src/backupImport.ts'
import { createLegacyConfigExport, legacyProfilesKey } from '../src/configMigration.ts'
import { composeActiveProfileBehaviors } from '../src/deviceProfiles.ts'

test('backup round-trip retains mouse application bindings and a paused switch', () => {
  const data = sampleData()
  data.profiles.find(profile => profile.deviceId === 'mouse').applicationIds = ['windows:c:\\apps\\editor.exe']
  data.applicationProfileSwitching = { mouse: false }
  const restored = parseDataBackup(JSON.stringify(createDataBackup(data, '1.8.20')))
  assert.deepEqual(restored.applicationProfileSwitching, { mouse: false })
  assert.deepEqual(restored.profiles.find(profile => profile.deviceId === 'mouse').applicationIds, ['windows:c:\\apps\\editor.exe'])
  const values = new Map()
  restoreBackupStorage({ getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) }, restored,
    { profiles: 'profiles', settings: 'settings', savedSequences: 'saved', audio: 'audio', uiState: 'ui' }, {})
  assert.deepEqual(JSON.parse(values.get('profiles')).applicationProfileSwitching, { mouse: false })
})

test('backup round-trip preserves ordered profiles, active live edits, saved behaviors and all portable settings with a device-first structure', () => {
  const original = sampleData()
  const before = structuredClone(original)
  const document = createDataBackup(original, '1.0.14', new Date('2026-10-22T10:02:03Z'))
  assert.equal(document.version, 2)
  assert.deepEqual(document.profiles.map(profile => profile.deviceId), ['rc003', 'rc003', 'cmiotA15', 'cmiotA15', 'mouse', 'mouse'])
  assert.equal(document.profiles[0].keys.power.click[0].key, 'Esc')
  assert.equal(document.profiles[4].keys['top.up'].click[0].type, 'shortcut')
  assert.equal(document.profiles[0].keys['mouse.top.up'], undefined)
  assert.equal(document.profiles[4].keys.power, undefined)
  assert.equal(document.profiles[0].behaviors, undefined)
  assert.equal(document.savedBehaviors[0].behaviors[0].text, '多行\n文本')
  const restored = parseDataBackup(JSON.stringify(document))
  assert.deepEqual(restored.profiles.map(profile => profile.name), ['工作', '娱乐', '工作', '娱乐', '工作', '娱乐'])
  assert.deepEqual(restored.activeProfileIds, { rc003: 'rc003:play', cmiotA15: 'cmiotA15:work', mouse: 'mouse:work' })
  assert.deepEqual(restored.profiles[0].behaviors, original.profiles[0].behaviors)
  assert.deepEqual(restored.profiles[1].behaviors.tv, original.behaviors.tv)
  assert.deepEqual(restored.profiles[1].behaviors['mouse.top.up'].click, [])
  assert.equal(restored.profiles[4].behaviors['mouse.top.down'].click[0].id, 'live-mouse')
  assert.deepEqual(composeActiveProfileBehaviors(restored.profiles, restored.activeProfileIds), original.behaviors)
  assert.deepEqual(restored.savedSequences, original.savedSequences)
  assert.deepEqual(restored.settings, original.settings)
  assert.deepEqual(restored.audio, original.audio)
  assert.deepEqual(restored.preferences, original.preferences)
  assert.deepEqual(original, before)
  const secondExport = createDataBackup({ ...restored, behaviors: original.behaviors }, '1.0.14')
  assert.deepEqual(parseDataBackup(JSON.stringify(secondExport)).profiles, restored.profiles)
})

test('default backup filenames include the local timestamp and a JSON extension', () => {
  assert.equal(backupFilename(new Date(2026, 9, 22, 18, 2, 3)), 'axonkey-backup-20261022-180203.json')
})

test('malformed or newer backup data is rejected as a whole rather than silently dropping mappings', () => {
  const valid = createDataBackup(sampleData(), '1.0.14')
  for (const mutate of [
    data => { data.version = 4 },
    data => { data.profiles = [] },
    data => { data.profiles[1].id = data.profiles[0].id },
    data => { data.activeProfileIds.rc003 = 'missing' },
    data => { data.activeProfileIds.mouse = data.activeProfileIds.rc003 },
    data => { delete data.activeProfileIds.mouse },
    data => { data.activeProfileIds.joystick = data.activeProfileIds.rc003 },
    data => { data.profiles[0].deviceId = 'joystick' },
    data => { delete data.profiles[0].keys },
    data => { delete data.profiles[0].keys.voice },
    data => { data.profiles[0].keys.unknown = { click: [], doubleClick: [], longPress: [] } },
    data => { data.profiles[0].keys.power.click[0].type = 'future-action' },
    data => { delete data.profiles[0].keys.power.click[0].id },
    data => { data.profiles[0].keys.power.click[1].ms = -1 },
    data => { delete data.profiles[0].keys.power.longPress },
    data => { data.savedBehaviors[0].behaviors = [] },
    data => { data.savedBehaviors.push(structuredClone(data.savedBehaviors[0])) },
    data => { data.settings.mouseEdgeWidth = 0 },
    data => { data.audio.gain = 100 },
  ]) {
    const invalid = structuredClone(valid)
    mutate(invalid)
    assert.throws(() => parseDataBackup(JSON.stringify(invalid)))
  }
  assert.throws(() => parseDataBackup('{"format":'))
  assert.throws(() => parseDataBackup(JSON.stringify({ format: 'axonkey-mapping', version: 1 })))
})

test('restoring all backup keys preserves unrelated local system state and rolls back partial writes on failure', () => {
  const values = new Map([['profiles', 'old profiles'], ['settings', 'old settings'], ['setup', 'local permissions']])
  let failed = false
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem(key, value) {
      if (key === 'settings' && value === 'new settings' && !failed) { failed = true; throw new Error('Quota exceeded') }
      values.set(key, value)
    },
    removeItem: key => values.delete(key),
  }
  const original = new Map(values)
  assert.throws(() => writeBackupStorage(storage, { saved: 'new saved', profiles: 'new profiles', settings: 'new settings' }), /Quota/)
  assert.deepEqual(values, original)
  writeBackupStorage(storage, { saved: 'new saved', profiles: 'new profiles', settings: 'new settings' })
  assert.equal(values.get('profiles'), 'new profiles')
  assert.equal(values.get('settings'), 'new settings')
  assert.equal(values.get('saved'), 'new saved')
  assert.equal(values.get('setup'), 'local permissions')
})

test('restore writes compatible application storage and returns to backup settings after reload', () => {
  const data = parseDataBackup(JSON.stringify(createDataBackup(sampleData(), '1.0.14')))
  const values = new Map([['setup', 'local permissions']])
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) }
  const keys = { profiles: 'profiles', settings: 'settings', savedSequences: 'saved', audio: 'audio', uiState: 'ui' }
  restoreBackupStorage(storage, data, keys, { activePage: 'mapping', settingsSection: 'mouse', selectedDeviceId: 'mouse', sidebarCollapsed: false })
  const read = key => JSON.parse(values.get(key))
  assert.deepEqual(read('profiles'), { version: 2, migrationReviewed: true, profiles: data.profiles, activeProfileIds: data.activeProfileIds })
  assert.deepEqual(read('settings'), { ...data.settings, behaviors: composeActiveProfileBehaviors(data.profiles, data.activeProfileIds) })
  assert.deepEqual(read('saved'), data.savedSequences)
  assert.deepEqual(read('audio'), data.audio)
  assert.deepEqual(read('ui'), { activePage: 'settings', settingsSection: 'backup', selectedDeviceId: 'mouse', sidebarCollapsed: true })
  assert.equal(values.get('setup'), 'local permissions')
})

test('backups reject unknown versions', () => {
  for (const version of [undefined, 1, 4]) {
    const document = createDataBackup(sampleData(), '1.0.20')
    document.version = version
    assert.throws(() => parseDataBackup(JSON.stringify(document)), /版本/)
  }
})

test('backups missing the middle-button group or individual inputs are rejected', () => {
  const backup = createDataBackup(sampleData(), '1.0.20')
  const middleKeys = ['global', 'top', 'left', 'right'].map(scope => `${scope}.buttonMiddle`)
  for (const profile of backup.profiles.filter(profile => profile.deviceId === 'mouse')) {
    for (const key of middleKeys) delete profile.keys[key]
  }
  assert.throws(() => parseDataBackup(JSON.stringify(backup)), /设备按键列表不完整/)
  const incomplete = createDataBackup(sampleData(), '1.0.20')
  delete incomplete.profiles.find(profile => profile.deviceId === 'mouse').keys['global.buttonMiddle']
  assert.throws(() => parseDataBackup(JSON.stringify(incomplete)), /设备按键列表不完整/)
})

test('backup import routes current backups normally and historical v1 backups through migration', () => {
  const current = createDataBackup(sampleData(), '1.0.20')
  assert.equal(parseBackupImport(JSON.stringify(current)).kind, 'current')
  const transitional = createDataBackup(sampleData(), '1.0.19')
  assert.equal(parseBackupImport(JSON.stringify(transitional)).kind, 'legacy', 'complete transitional v2 backups still need device-instance migration')
  const file = legacyBackup()
  const before = structuredClone(file)
  const imported = parseBackupImport(JSON.stringify(file))
  assert.equal(imported.kind, 'legacy')
  assert.equal(imported.plan.mouse.length, 2)
  assert.equal(imported.plan.mouseActiveId, imported.plan.mouse[1].id)
  assert.equal(imported.plan.remote.activeProfileId, imported.plan.remote.profiles[1].id)
  assert.equal(imported.plan.remote.profiles[1].behaviors.power.click[0].key, 'B')
  assert.equal(imported.plan.mouse[1].behaviors['mouse.top.up'].click[0].key, 'PageDown')
  assert.deepEqual(imported.plan.mouse[1].behaviors['mouse.global.buttonMiddle'].click, [])
  assert.equal(imported.backup.profiles.some(profile => profile.deviceId === 'cmiotA15'), false)
  assert.equal(imported.backup.savedSequences[0].name, '粘贴并确认')
  assert.deepEqual(file, before)
})

test('legacy snapshots, raw shared profiles, transitional profiles and settings are recognized without changing storage', () => {
  const old = { version: 1, activeProfileId: 'one', profiles: [{ id: 'one', name: '旧配置', behaviors: { power: 'Ctrl+A', 'mouse.top.up': 'B' } }] }
  const values = new Map([[legacyProfilesKey, JSON.stringify(old)], ['axonkey.settings.v1', '{"enabled":false}']])
  const storage = { getItem: key => values.get(key) ?? null }
  const before = new Map(values)
  const snapshot = createLegacyConfigExport(storage)
  for (const text of [snapshot.content, JSON.stringify(old), JSON.stringify({ behaviors: { power: 'A' } }), JSON.stringify({
    version: 2, activeProfileIds: { mouse: 'mouse' }, profiles: [{ id: 'mouse', name: '鼠标', deviceId: 'mouse', behaviors: { 'mouse.top.up': 'B' } }],
  })]) {
    const imported = parseBackupImport(text)
    assert.equal(imported.kind, 'legacy')
    assert.ok(imported.plan.mouse.length || imported.plan.remote)
  }
  assert.deepEqual(values, before)
})

test('old v2 backups can omit the complete middle-button group; malformed mappings and unsupported versions are rejected', () => {
  const file = createDataBackup(sampleData(), '1.0.15')
  file.profiles = file.profiles.filter(profile => profile.deviceId !== 'cmiotA15')
  delete file.activeProfileIds.cmiotA15
  for (const profile of file.profiles.filter(profile => profile.deviceId === 'mouse')) {
    for (const key of Object.keys(profile.keys).filter(key => key.endsWith('.buttonMiddle'))) delete profile.keys[key]
  }
  assert.equal(parseBackupImport(JSON.stringify(file)).kind, 'legacy')
  for (const mutate of [
    data => { data.version = 4 },
    data => { data.profiles[0].keys.power.click[0].type = 'unknown' },
    data => { data.profiles.find(profile => profile.deviceId === 'mouse').keys['global.buttonMiddle'] = { click: [], doubleClick: [], longPress: [] } },
    data => { data.activeProfileIds.rc003 = 'missing' },
  ]) {
    const invalid = structuredClone(file)
    mutate(invalid)
    assert.throws(() => parseBackupImport(JSON.stringify(invalid)))
  }
  const invalid = legacyBackup()
  invalid.profiles[0].devices.rc003.keys.future = { click: [], doubleClick: [], longPress: [] }
  assert.throws(() => parseBackupImport(JSON.stringify(invalid)))
  assert.throws(() => parseBackupImport('{'))
})

function importStorage() {
  const data = sampleData()
  const values = new Map([
    ['axonkey.mapping-profiles.v2', JSON.stringify({ version: 2, migrationReviewed: true, profiles: data.profiles, activeProfileIds: data.activeProfileIds })],
    [legacyProfilesKey, 'local legacy source must be preserved'],
    ['axonkey.settings.v1', '{"enabled":true,"behaviors":{"power":"X"}}'],
    ['axonkey.ui-state.v1', '{"activePage":"settings","settingsSection":"backup"}'],
  ])
  return { values, data, storage: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) } }
}

test('confirming an old full backup imports mouse, chosen remote, saved behaviors and settings without deleting local legacy data', async () => {
  const { values, data, storage } = importStorage()
  const imported = parseBackupImport(JSON.stringify(legacyBackup()))
  const target = { id: 'living', kind: 'rc003', name: '客厅遥控器', binding: 'physical', enabled: false, audioGainDb: 3, profiles: [], activeProfileId: '' }
  const writes = []
  const bindingId = await migrateBackupImport(storage, imported, async instance => writes.push(instance), () => {}, target)
  assert.equal(bindingId, null)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].id, target.id)
  assert.equal(writes[0].name, target.name)
  assert.equal(writes[0].binding, target.binding)
  assert.equal(writes[0].enabled, false)
  const restored = JSON.parse(values.get('axonkey.mapping-profiles.v2'))
  assert.deepEqual(restored.profiles.filter(profile => profile.deviceId !== 'mouse'), data.profiles.filter(profile => profile.deviceId !== 'mouse'))
  assert.equal(restored.profiles.filter(profile => profile.deviceId === 'mouse').length, 2)
  assert.equal(values.get(legacyProfilesKey), 'local legacy source must be preserved')
  assert.equal(JSON.parse(values.get('axonkey.settings.v1')).mouseScrollSensitivity, imported.backup.settings.mouseScrollSensitivity)
  assert.equal(JSON.parse(values.get('axonkey.saved-sequences.v1'))[0].name, '粘贴并确认')
  assert.deepEqual(JSON.parse(values.get('axonkey.audio-settings.v2')), imported.backup.audio)
})

test('remote save failure restores all local import writes; retry can create an unbound device without legacy checkpoints', async () => {
  const { values, storage } = importStorage()
  const before = new Map(values)
  const imported = parseBackupImport(JSON.stringify(legacyBackup()))
  await assert.rejects(migrateBackupImport(storage, imported, async () => { throw new Error('保存设备失败') }, () => {}, null), /保存设备失败/)
  assert.deepEqual(values, before)
  let saved
  const id = await migrateBackupImport(storage, imported, async instance => { saved = instance }, () => {}, null)
  assert.equal(id, saved.id)
  assert.equal(saved.binding, null)
  assert.equal(values.get(legacyProfilesKey), before.get(legacyProfilesKey))
})

test('a failed local import write does not modify the remote or lose current data', async () => {
  const { values, storage } = importStorage()
  const before = new Map(values)
  let fail = true, writes = 0
  const failing = { ...storage, setItem(key, value) {
    if (key === 'axonkey.settings.v1' && fail) { fail = false; throw new Error('quota') }
    storage.setItem(key, value)
  } }
  await assert.rejects(migrateBackupImport(failing, parseBackupImport(JSON.stringify(legacyBackup())), async () => writes++, () => {}, null), /quota/)
  assert.deepEqual(values, before)
  assert.equal(writes, 0)
})

test('full backup import honors per-device skip choices while still restoring saved behaviors and settings', async () => {
  for (const selection of [{ mouse: false, remote: true }, { mouse: true, remote: false }]) {
    const { values, data, storage } = importStorage()
    let writes = 0
    await migrateBackupImport(storage, parseBackupImport(JSON.stringify(legacyBackup())), async () => writes++, () => {}, null, selection)
    assert.equal(writes, selection.remote ? 1 : 0)
    const current = JSON.parse(values.get('axonkey.mapping-profiles.v2'))
    if (!selection.mouse) {
      assert.deepEqual(current.profiles.filter(profile => profile.deviceId === 'mouse'), data.profiles.filter(profile => profile.deviceId === 'mouse'))
      assert.equal(current.activeProfileIds.mouse, data.activeProfileIds.mouse)
    }
    assert.equal(JSON.parse(values.get('axonkey.saved-sequences.v1'))[0].name, '粘贴并确认')
    assert.equal(values.get(legacyProfilesKey), 'local legacy source must be preserved')
  }
})


test('older backups default recording overlay off and new backups preserve enabling it', () => {
  const document = createDataBackup(sampleData(), '1.7.13')
  assert.equal(parseDataBackup(JSON.stringify(document)).settings.showRecordingOverlay, true)
  delete document.settings.showRecordingOverlay
  assert.equal(parseDataBackup(JSON.stringify(document)).settings.showRecordingOverlay, false)
})

function sampleManagedInstances() {
  return [
    {
      id: 'old-rc003-id',
      kind: 'rc003',
      name: '小米遥控器',
      binding: 'BTHLEDEVICE\\OLD_PC_ADDR',
      bindingQuality: 'serial',
      bindingPairingId: 'pair-old',
      quarborTarget: 'quarbor-old',
      hideDriverMissingReminder: true,
      audioGainDb: 6,
      enabled: true,
      activeProfileId: 'default',
      appProfileSwitching: true,
      applicationProfiles: [
        { application: { id: 'windows:c:\\apps\\code.exe', name: 'VS Code', path: 'C:\\apps\\code.exe' }, profileId: 'code' },
      ],
      profiles: [
        {
          id: 'default',
          name: '默认配置',
          behaviors: {
            volumeUp: {
              click: [{ id: 'vol-up-win', enabled: true, type: 'shortcut', keys: ['Meta', 'Up'] }],
              doubleClick: [],
              longPress: [],
            },
            home: {
              click: [{ id: 'home-tab', enabled: true, type: 'shortcut', keys: ['Meta', 'Tab'] }],
              doubleClick: [],
              longPress: [],
            },
          },
        },
        {
          id: 'code',
          name: '写代码',
          behaviors: {
            power: {
              click: [{ id: 'run-cmd', enabled: true, type: 'runCommand', command: 'echo hello' }],
              doubleClick: [],
              longPress: [],
            },
          },
        },
      ],
    },
  ]
}

test('backup round-trip includes managed device instances, strips machine-local bindings, and tracks high-risk & minAppVersion', () => {
  const instances = sampleManagedInstances()
  instances[0].voiceDoubleHold = true
  const document = createDataBackup({ ...sampleData(), instances }, '1.10.10')
  assert.equal(document.version, 3)
  assert.equal(document.minAppVersion, '1.9.19')
  assert.equal(document.instances.length, 1)
  assert.equal('binding' in document.instances[0], false)
  assert.equal('quarborTarget' in document.instances[0], false)
  assert.equal('bindingPairingId' in document.instances[0], false)
  const imported = parseBackupImport(JSON.stringify(document))
  assert.equal(imported.kind, 'current')
  assert.equal(imported.data.instances.length, 1)
  assert.equal(imported.data.instances[0].name, '小米遥控器')
  assert.equal(imported.data.instances[0].audioGainDb, 6)
  assert.equal(imported.data.instances[0].voiceDoubleHold, true)
  assert.equal(imported.data.instances[0].profiles[0].behaviors.volumeUp.click[0].type, 'shortcut')
  assert.equal(imported.data.instances[0].applicationProfiles[0].profileId, 'code')
  const findings = inspectBackupHighRiskBehaviors(imported.data)
  assert.equal(findings.length, 1)
  assert.equal(findings[0].type, 'runCommand')
  assert.ok(findings[0].location.includes('小米遥控器'))
})

test('malformed managed device instances in backup are rejected as a whole', () => {
  const valid = createDataBackup({ ...sampleData(), instances: sampleManagedInstances() }, '1.10.10')
  for (const mutate of [
    data => { data.instances[0].kind = 'unknownRemote999' },
    data => { data.instances[0].activeProfileId = 'missing' },
    data => { data.instances[0].profiles[0].behaviors.notARealKey = { click: [], doubleClick: [], longPress: [] } },
    data => { data.instances[0].profiles[0].behaviors.home.click[0].type = 'futureAction' },
    data => { data.instances[0].audioGainDb = 99 },
    data => { data.instances[0].voiceDoubleHold = 'false' },
    data => { data.instances.push(structuredClone(data.instances[0])) },
  ]) {
    const invalid = structuredClone(valid)
    mutate(invalid)
    assert.throws(() => parseDataBackup(JSON.stringify(invalid)))
  }
})

test('planBackupInstanceRestore matches same-kind instances across machines while preserving local hardware bindings', () => {
  const parsed = parseDataBackup(
    JSON.stringify(
      createDataBackup(
        {
          ...sampleData(),
          instances: [
            ...sampleManagedInstances(),
            {
              id: 'kivo-old',
              kind: 'kivoK18Lite',
              name: '桌面小键盘',
              binding: 'USB\\OLD',
              enabled: true,
              activeProfileId: 'default',
              profiles: [{ id: 'default', name: '默认配置', behaviors: {} }],
            },
          ],
        },
        '1.10.10',
      ),
    ),
  )
  const newPcExisting = [
    {
      id: 'new-pc-rc003-id',
      kind: 'rc003',
      name: '小米蓝牙遥控器2Pro',
      binding: 'BTHLEDEVICE\\NEW_PC_ADDR',
      bindingQuality: 'serial',
      bindingPairingId: 'pair-new',
      quarborTarget: 'quarbor-new',
      enabled: true,
      activeProfileId: 'default',
      profiles: [{ id: 'default', name: '默认配置', behaviors: {} }],
    },
  ]
  const plan = planBackupInstanceRestore(parsed.instances, newPcExisting)
  assert.equal(plan.length, 2)
  assert.equal(plan[0].mode, 'update')
  assert.equal(plan[0].instance.id, 'new-pc-rc003-id')
  assert.equal(plan[0].instance.binding, 'BTHLEDEVICE\\NEW_PC_ADDR')
  assert.equal(plan[0].instance.quarborTarget, 'quarbor-new')
  assert.equal(plan[0].instance.name, '小米遥控器')
  assert.equal(plan[0].instance.profiles[0].behaviors.volumeUp.click[0].keys[1], 'Up')
  assert.equal(plan[1].mode, 'put')
  assert.equal(plan[1].instance.kind, 'kivoK18Lite')
  assert.equal(plan[1].instance.binding, null)
})

test('parseBackupImport guides users when a single-device mapping file is opened in full backup import', () => {
  assert.throws(
    () => parseBackupImport(JSON.stringify({ format: 'axonkey-mapping', version: 2, deviceId: 'rc003', behaviors: {} })),
    /单个设备的配置文件/,
  )
})

test('full backup preserves axonkeyMobile dynamic tile inputs and per-profile mobileDeck layouts', () => {
  const mobileDeck = {
    activePageId: 'p-work',
    trackpadSplit: 0,
    pointerSensitivity: 1.5,
    scrollSensitivity: 1.2,
    pages: [
      {
        id: 'p-work',
        name: '工作流面板',
        layout: 'grid',
        columns: 2,
        tiles: [
          {
            id: 'tile.mxvwa7p1hxri2',
            label: '确认',
            icon: 'enter',
            accent: 'blue',
            colSpan: 1,
            rowSpan: 1,
            mode: 'gesture',
          },
        ],
      },
    ],
  }
  const mobileInstance = {
    id: 'mobile-inst-1',
    kind: 'axonkeyMobile',
    name: 'Axonkey Mobile',
    binding: null,
    enabled: true,
    activeProfileId: 'default',
    profiles: [
      {
        id: 'default',
        name: '通用遥控与语音输入',
        mobileDeck,
        behaviors: {
          'tile.mxvwa7p1hxri2': {
            click: [{ id: 'tile-enter', enabled: true, type: 'key', key: 'Enter' }],
            doubleClick: [],
            longPress: [],
          },
          'mobile.voice': {
            click: [{ id: 'voice-alt', enabled: true, type: 'key', key: 'Alt' }],
            doubleClick: [],
            longPress: [],
          },
        },
      },
    ],
  }
  const document = createDataBackup({ ...sampleData(), instances: [mobileInstance] }, '1.10.18')
  const parsed = parseDataBackup(JSON.stringify(document))
  assert.equal(parsed.instances[0].profiles[0].behaviors['tile.mxvwa7p1hxri2'].click[0].key, 'Enter')
  assert.equal(parsed.instances[0].profiles[0].mobileDeck?.activePageId, 'p-work')
  assert.equal(parsed.instances[0].profiles[0].mobileDeck?.pages[0].tiles[0].label, '确认')

  const badDoc = structuredClone(document)
  badDoc.instances[0].profiles[0].mobileDeck.activePageId = 'does-not-exist'
  assert.throws(() => parseDataBackup(JSON.stringify(badDoc)), /当前页面不存在/)
})
