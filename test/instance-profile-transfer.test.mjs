import assert from 'node:assert/strict'
import test from 'node:test'
import { createBehavior, parseMappingImport } from '../src/behaviorModel.ts'
import { packageFor } from '../src/devices/integration/model.ts'
import {
  applyImportedInstanceProfile,
  createInstanceProfileExport,
  instanceProfileExportFilename,
  parseInstanceProfileImport,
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
