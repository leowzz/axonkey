import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'
import React from 'react'
import Renderer, { act } from 'react-test-renderer'
import * as deviceDefinitions from '../src/devices/index.ts'
import { createBehavior, createEmptyBehaviorMap } from '../src/behaviorModel.ts'

const require = createRequire(import.meta.url)
const text = node => typeof node === 'string' ? node : (Array.isArray(node) ? node : node?.children ?? []).map(text).join('')
const source = ts.transpileModule(readFileSync('src/components/ProfileImportDialog.tsx', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
}).outputText
const module = { exports: {} }
vm.runInNewContext(source, {
  module, exports: module.exports,
  require(name) {
    if (name === '../devices/index.ts') return deviceDefinitions
    if (name === '../appConfig') return {
      buttons: [{ id: 'power', label: '电源' }],
      behaviorSummary: behavior => behavior.key,
      normalizeProfileName: name => name.trim(),
    }
    return require(name)
  },
})

test('profile import preview counts and lists only the target device and explains its switch', async () => {
  const behaviors = createEmptyBehaviorMap()
  behaviors.power.click = [createBehavior({ type: 'key', key: 'Esc' }), createBehavior({ type: 'key', key: 'Enter' })]
  behaviors['mouse.top.up'].click = [createBehavior({ type: 'key', key: 'PageUp' })]
  for (const [deviceId, inputCount, stepCount, visible, hidden, switchName] of [
    ['rc003', '1个遥控器按键', '2个行为步骤', '电源：Esc', 'PageUp', '映射总开关'],
    ['mouse', '1个鼠标输入', '1个行为步骤', 'PageUp', '电源：Esc', '系统鼠标映射开关'],
  ]) {
    let view
    await act(async () => { view = Renderer.create(React.createElement(module.exports.ProfileImportDialog, {
      fileName: 'device.json', suggestedName: '测试', deviceId, behaviors, platform: 'macos', enabled: false,
      onCancel() {}, onSave() {},
    })) })
    try {
      const content = text(view.toJSON())
      for (const expected of [inputCount, stepCount, visible, switchName]) assert.ok(content.includes(expected), expected)
      assert.ok(!content.includes(hidden), `must not preview another device: ${hidden}`)
    } finally { await act(async () => view.unmount()) }
  }
})

test('imports without an optional device switch show no switch application notice', async () => {
  let view
  await act(async () => { view = Renderer.create(React.createElement(module.exports.ProfileImportDialog, {
    fileName: 'mouse.json', suggestedName: '鼠标配置', deviceId: 'mouse', behaviors: createEmptyBehaviorMap(), platform: 'macos',
    onCancel() {}, onSave() {},
  })) })
  try { assert.ok(!text(view.toJSON()).includes('保存后会一并应用')) }
  finally { await act(async () => view.unmount()) }
})

test('managed device profile import dialog previews custom inputs and offers overwrite or save-as-new', async () => {
  let savedName = null
  let overwritten = 0
  let view
  await act(async () => { view = Renderer.create(React.createElement(module.exports.ProfileImportDialog, {
    fileName: 'remote.json',
    suggestedName: '办公映射',
    deviceName: '小米遥控器',
    inputs: [{ id: 'volumeUp', label: '音量加' }, { id: 'home', label: '主页键' }],
    activeProfileName: '默认配置',
    behaviors: {
      volumeUp: { click: [createBehavior({ type: 'key', key: 'Up' })], doubleClick: [], longPress: [] },
      home: { click: [], doubleClick: [], longPress: [] },
    },
    platform: 'windows',
    onCancel() {},
    onSave(name) { savedName = name },
    onOverwriteCurrent() { overwritten += 1 },
  })) })
  try {
    const content = text(view.toJSON())
    assert.ok(content.includes('小米遥控器'))
    assert.ok(content.includes('1个已配按键'))
    assert.ok(content.includes('音量加：Up'))
    const buttons = view.root.findAllByType('button')
    const overwriteBtn = buttons.find(btn => text(btn) === '覆盖「默认配置」')
    const saveBtn = buttons.find(btn => text(btn) === '保存为新配置')
    assert.ok(overwriteBtn)
    assert.ok(saveBtn)
    await act(async () => overwriteBtn.props.onClick())
    await act(async () => saveBtn.props.onClick())
    assert.equal(overwritten, 1)
    assert.equal(savedName, '办公映射')
  } finally { await act(async () => view.unmount()) }
})

test('managed device profile import dialog counts and previews configured dynamic inputs outside active page', async () => {
  let view
  await act(async () => { view = Renderer.create(React.createElement(module.exports.ProfileImportDialog, {
    fileName: 'mobile.json',
    suggestedName: '通用遥控',
    deviceName: 'Axonkey Mobile',
    inputs: [{ id: 'remote.back', label: '返回' }],
    behaviors: {
      'remote.back': { click: [createBehavior({ type: 'key', key: 'Backspace' })], doubleClick: [], longPress: [] },
      'tile.mxvwa7p1hxri2': { click: [createBehavior({ type: 'key', key: 'Enter' })], doubleClick: [], longPress: [] },
      'tile.empty': { click: [], doubleClick: [], longPress: [] },
    },
    platform: 'macos',
    onCancel() {},
    onSave() {},
  })) })
  try {
    const content = text(view.toJSON())
    assert.ok(content.includes('2个已配按键'))
    assert.ok(content.includes('2个行为步骤'))
    assert.ok(content.includes('返回：Backspace'))
    assert.ok(content.includes('tile.mxvwa7p1hxri2：Enter'))
    assert.ok(!content.includes('tile.empty'))
  } finally { await act(async () => view.unmount()) }
})
