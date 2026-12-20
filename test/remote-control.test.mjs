import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'
import React from 'react'
import Renderer, { act } from 'react-test-renderer'
import { xiaomiRemoteView } from '../src/devices/xiaomi-remote/view.ts'
import { cmiotA15RemoteView } from '../src/devices/cmiot-a15-remote/view.ts'
import { xmBt29RemoteView } from '../src/devices/xm-bt-29-remote/view.ts'
import { gsR30dRemoteView } from '../src/devices/gs-r30d-remote/view.ts'
import { obeRcuR5RemoteView } from '../src/devices/obe-rcu-r5-remote/view.ts'
import { rc313RemoteView } from '../src/devices/rc-313-remote/view.ts'
import { xboxRemoteView } from '../src/devices/xbox-controller/inputs.ts'
import { tclRc802aRemoteView } from '../src/devices/tcl-rc802a-remote/view.ts'
import { tclRc902nRemoteView } from '../src/devices/tcl-rc902n-remote/view.ts'
import { tclRc902vRemoteView } from '../src/devices/tcl-rc902v-remote/view.ts'
import { hisenseRcf3b65RemoteView } from '../src/devices/hisense-rcf3b65-remote/view.ts'
import { phicommDb1RRemoteView } from '../src/devices/phicomm-db1-r-remote/view.ts'
import { oneplusRc001aRemoteView } from '../src/devices/oneplus-rc-001a-remote/view.ts'
import { siriRemote2View } from '../src/devices/siri-remote-2/view.ts'
import { kivoK18LiteView } from '../src/devices/kivo-k18-lite/view.ts'
import { kivoK18LiteSupportPackage } from '../src/devices/kivo-k18-lite/definition.ts'
import { g17TouchView } from '../src/devices/g17-touch/view.ts'

const require = createRequire(import.meta.url)
const module = { exports: {} }
const storage = new Map()
const testWindow = new EventTarget()
testWindow.localStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) }
const testDocument = Object.assign(new EventTarget(), { hidden: false })
test.beforeEach(() => { storage.clear(); testDocument.hidden = false })
const source = ts.transpileModule(readFileSync(new URL('../src/devices/shared/RemoteControl.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
}).outputText
vm.runInNewContext(source, {
  module, exports: module.exports,
  window: testWindow, document: testDocument,
  require: name => name === '../../appStorage.ts' ? { appStorage: { getItem: key => testWindow.localStorage.getItem(key), setItem: (key, value) => testWindow.localStorage.setItem(key, value), removeItem: key => storage.delete(key) } } : name === '../xiaomi-remote/view.ts' ? { xiaomiRemoteView } : require(name),
})
const { RemoteControl } = module.exports
const buttons = xiaomiRemoteView.buttons
const keyboardEvent = (key, repeat = false) => ({ key, repeat, preventDefault() {}, stopPropagation() {} })

function mount(props = {}) {
  const selected = []
  let view
  act(() => { view = Renderer.create(React.createElement(RemoteControl, {
    activeId: 'confirm', pressedId: null, mappedIds: [], onSelect: id => selected.push(id), ...props,
  })) })
  const key = id => view.root.findByProps({ 'data-remote-key': id })
  return { view, key, selected }
}

test('A15 added keys have independent selectable SVG regions', () => {
  const { view, key, selected } = mount({ remoteView: cmiotA15RemoteView })
  const ids = ['cmiotA15.mute', 'cmiotA15.settings', 'cmiotA15.channelUp', 'cmiotA15.channelDown', 'cmiotA15.m']
  for (const id of ids) {
    assert.ok(key(id).findByProps({ className: 'remote-key-surface' }).props.d)
    act(() => key(id).props.onClick())
  }
  assert.deepEqual(selected, ids)
  assert.notEqual(cmiotA15RemoteView.keyRegions[ids[2]].path, cmiotA15RemoteView.keyRegions[ids[3]].path)
  act(() => view.unmount())
})

test('OBE projector buttons select and show physical input feedback using the updated artwork', () => {
  const props = { remoteView: obeRcuR5RemoteView }
  const { view, key, selected } = mount(props)
  assert.equal(view.root.findByType('image').props.href, '/device-descriptors/obe-rcu-r5.svg')
  assert.equal(view.root.findAllByProps({ role: 'button' }).length, 12)
  assert.equal(key('obeRcuR5.locate').props['aria-label'], '定位键')
  assert.equal(key('obeRcuR5.voice').props['aria-label'], '语音键（菜单按钮）')
  assert.equal(view.root.findAllByProps({ 'data-remote-key': 'cmiotA15.mute' }).length, 0)
  for (const button of obeRcuR5RemoteView.buttons) {
    act(() => key(button.id).props.onClick())
    act(() => view.update(React.createElement(RemoteControl, {
      ...props, activeId: button.id, pressedId: button.id, mappedIds: [], onSelect: id => selected.push(id),
    })))
    assert.equal(key(button.id).props['aria-pressed'], true)
    assert.equal(view.root.findAll(node => node.props['data-remote-key'] && /\bpressed\b/.test(node.props.className)).length, 1)
    act(() => view.update(React.createElement(RemoteControl, {
      ...props, activeId: button.id, pressedId: null, mappedIds: [], onSelect: id => selected.push(id),
    })))
    assert.doesNotMatch(key(button.id).props.className, /\bpressed\b/)
  }
  assert.deepEqual(selected, obeRcuR5RemoteView.buttons.map(button => button.id))
  act(() => view.unmount())
})

test('XM-BT-29 numeric and delete keys select and highlight independently', () => {
  const ids = [...Array.from({ length: 10 }, (_, digit) => `xmBt29.digit${digit}`), 'xmBt29.delete']
  const props = { remoteView: xmBt29RemoteView }
  const { view, key, selected } = mount(props)
  assert.equal(view.root.findByType('image').props.href, '/device-descriptors/xm-bt-29.svg')
  assert.equal(view.root.findByType('svg').props.viewBox, '0 0 420 1560')
  assert.equal(new Set(ids.map(id => key(id).findByProps({ className: 'remote-key-surface' }).props.d)).size, 11)
  for (const id of ids) {
    act(() => key(id).props.onClick())
    act(() => view.update(React.createElement(RemoteControl, { ...props, activeId: id, pressedId: id, mappedIds: [], onSelect() {} })))
    assert.equal(key(id).props['aria-pressed'], true)
    assert.match(key(id).props.className, /\bpressed\b/)
    assert.equal(view.root.findAll(node => node.props['data-remote-key'] && /\bpressed\b/.test(node.props.className)).length, 1)
    act(() => view.update(React.createElement(RemoteControl, { ...props, activeId: id, pressedId: null, mappedIds: [], onSelect: id => selected.push(id) })))
    assert.doesNotMatch(key(id).props.className, /\bpressed\b/)
  }
  assert.deepEqual(selected, ids)
  for (const button of cmiotA15RemoteView.buttons) assert.ok(key(button.id))
  act(() => view.unmount())
})

test('each accessible SVG key selects its own input without activating its neighbours', () => {
  const { view, key, selected } = mount()
  for (const button of buttons) {
    assert.equal(key(button.id).props.role, 'button')
    assert.equal(key(button.id).props.tabIndex, 0)
    assert.equal(key(button.id).props['aria-label'], button.label)
    act(() => key(button.id).props.onClick())
  }
  assert.deepEqual(selected, buttons.map(button => button.id))
  act(() => view.unmount())
})

test('every bundled device renders its descriptor inputs through the common SVG control', () => {
  for (const remoteView of [xiaomiRemoteView, cmiotA15RemoteView, xmBt29RemoteView, gsR30dRemoteView, rc313RemoteView, obeRcuR5RemoteView, xboxRemoteView, tclRc802aRemoteView, tclRc902nRemoteView, tclRc902vRemoteView, hisenseRcf3b65RemoteView, phicommDb1RRemoteView, oneplusRc001aRemoteView, siriRemote2View, kivoK18LiteView, g17TouchView]) {
    const { view, key, selected } = mount({ remoteView })
    assert.equal(view.root.findByType('image').props.href, remoteView.artworkUrl)
    assert.equal(view.root.findAllByProps({ role: 'button' }).length, remoteView.buttons.length)
    for (const button of remoteView.buttons) {
      assert.equal(key(button.id).props['aria-label'], button.label)
      assert.equal(key(button.id).findByProps({ className: 'remote-key-surface' }).props.d, remoteView.keyRegions[button.id].path)
      act(() => key(button.id).props.onClick())
    }
    assert.deepEqual(selected, remoteView.buttons.map(button => button.id))
    act(() => view.unmount())
  }
  assert.equal(rc313RemoteView.artworkUrl, '/device-descriptors/rc313.svg')
  assert.equal(kivoK18LiteView.artworkUrl, '/device-descriptors/kivo-k18-lite.svg')
  assert.equal(g17TouchView.artworkUrl, '/device-descriptors/g17-touch.svg')
})

test('G17 Touch highlights simultaneous mechanical keys, touch zones, and slider gestures', () => {
  const pressedIds = ['g17.touch.num', 'g17.touch.enter', 'g17.touch.t2', 'g17.touch.swipeUp']
  const { view, key } = mount({
    remoteView: g17TouchView,
    activeId: 'g17.touch.swipeUp',
    pressedIds,
    mappedIds: ['g17.touch.swipeDown'],
    onSelect() {},
  })
  assert.equal(view.root.findAllByProps({ role: 'button' }).length, 23)
  for (const id of pressedIds) {
    assert.match(key(id).props.className, /\bpressed\b/)
  }
  assert.doesNotMatch(key('g17.touch.k0').props.className, /\bpressed\b/)
  assert.match(key('g17.touch.swipeDown').props.className, /\bmapped\b/)
  act(() => view.unmount())
})

test('Kivo K18 Lite highlights simultaneous multi-key presses across K01..K18', () => {
  const pressedIds = ['kivo.k18Lite.k01', 'kivo.k18Lite.k02', 'kivo.k18Lite.k03']
  const { view, key } = mount({
    remoteView: kivoK18LiteView,
    activeId: 'kivo.k18Lite.k01',
    pressedIds,
    mappedIds: ['kivo.k18Lite.k18'],
    onSelect() {},
  })
  assert.equal(view.root.findAllByProps({ role: 'button' }).length, 18)
  for (const id of pressedIds) {
    assert.match(key(id).props.className, /\bpressed\b/)
  }
  assert.doesNotMatch(key('kivo.k18Lite.k04').props.className, /\bpressed\b/)
  assert.match(key('kivo.k18Lite.k18').props.className, /\bmapped\b/)
  act(() => view.unmount())
})

test('Kivo K18 Lite interactive OLED screen region selects via pointer or keyboard and switches back to keys', () => {
  const baseProps = {
    remoteView: kivoK18LiteView,
    screenRegion: kivoK18LiteSupportPackage.screenRegion,
    mappedIds: ['kivo.k18Lite.k01'],
  }
  const { view, key, selected } = mount({ ...baseProps, activeId: 'kivo.k18Lite.k01' })
  assert.equal(view.root.findAllByProps({ role: 'button' }).length, 19)
  assert.equal(key('__screen__').props['aria-label'], 'OLED 屏幕')
  assert.equal(key('__screen__').props['aria-pressed'], false)
  assert.equal(key('kivo.k18Lite.k01').props['aria-pressed'], true)

  act(() => key('__screen__').props.onClick())
  assert.deepEqual(selected, ['__screen__'])

  act(() => view.update(React.createElement(RemoteControl, {
    ...baseProps,
    activeId: '__screen__',
    pressedId: null,
    onSelect: id => selected.push(id),
  })))
  assert.equal(key('__screen__').props['aria-pressed'], true)
  assert.match(key('__screen__').props.className, /\bselected\b/)
  assert.doesNotMatch(key('kivo.k18Lite.k01').props.className, /\bselected\b/)
  assert.match(key('kivo.k18Lite.k01').props.className, /\bmapped\b/)

  act(() => {
    key('__screen__').props.onKeyDown(keyboardEvent(' '))
    key('__screen__').props.onKeyUp(keyboardEvent(' '))
    key('kivo.k18Lite.k02').props.onKeyDown(keyboardEvent('Enter'))
    key('kivo.k18Lite.k02').props.onKeyUp(keyboardEvent('Enter'))
  })
  assert.deepEqual(selected, ['__screen__', '__screen__', 'kivo.k18Lite.k02'])
  act(() => view.unmount())
})

test('remote SVG preserves intrinsic viewBox dimensions and aspect ratio across key selection', () => {
  const { view, key } = mount({ remoteView: cmiotA15RemoteView, activeId: 'cmiotA15.power' })
  const container = view.root.findByProps({ className: 'remote-control-view' })
  const svg = view.root.findByType('svg')
  assert.equal(svg.props.width, 420)
  assert.equal(svg.props.height, 1320)
  assert.equal(container.props.style['--remote-aspect'], '420 / 1320')
  assert.equal(container.props.style['--remote-ratio'], String(420 / 1320))
  act(() => key('cmiotA15.voice').props.onClick())
  assert.equal(svg.props.width, 420)
  assert.equal(svg.props.height, 1320)
  assert.equal(container.props.style['--remote-aspect'], '420 / 1320')
  assert.equal(container.props.style['--remote-ratio'], String(420 / 1320))
  act(() => view.unmount())
})

test('Xbox preserves independent simultaneous presses and translated stick regions', () => {
  const props = { remoteView: xboxRemoteView, activeId: 'xbox.a', pressedIds: ['xbox.lb', 'xbox.rs.up'], mappedIds: ['xbox.x'], onSelect() {} }
  const { view, key } = mount(props)
  const originalKey = key('xbox.a')
  assert.match(key('xbox.lb').props.className, /\bpressed\b/)
  assert.match(key('xbox.rs.up').props.className, /\bpressed\b/)
  assert.match(key('xbox.x').props.className, /\bmapped\b/)
  assert.equal(key('xbox.rs.up').findByProps({ className: 'remote-key-surface' }).props.transform, 'translate(424 346)')
  act(() => view.update(React.createElement(RemoteControl, { ...props, activeId: 'xbox.b', pressedIds: [] })))
  assert.equal(key('xbox.a'), originalKey)
  assert.doesNotMatch(key('xbox.lb').props.className, /\bpressed\b/)
  assert.equal(key('xbox.b').props['aria-pressed'], true)
  act(() => view.unmount())
})

test('Enter activates once; Space waits for release, ignores repeats, and cancels on blur', () => {
  const { view, key, selected } = mount()
  act(() => {
    key('up').props.onKeyDown(keyboardEvent('Enter'))
    key('up').props.onKeyDown(keyboardEvent('Enter', true))
  })
  assert.match(key('up').props.className, /keyboard-pressed/)
  act(() => key('up').props.onKeyUp(keyboardEvent('Enter')))
  assert.doesNotMatch(key('up').props.className, /keyboard-pressed/)
  assert.deepEqual(selected, ['up'])
  act(() => {
    key('down').props.onKeyDown(keyboardEvent(' '))
    key('down').props.onKeyDown(keyboardEvent(' ', true))
  })
  assert.deepEqual(selected, ['up'])
  assert.match(key('down').props.className, /keyboard-pressed/)
  act(() => key('down').props.onKeyUp(keyboardEvent(' ')))
  assert.deepEqual(selected, ['up', 'down'])
  assert.doesNotMatch(key('down').props.className, /keyboard-pressed/)
  act(() => {
    key('voice').props.onKeyDown(keyboardEvent(' '))
    key('voice').props.onBlur()
    key('voice').props.onKeyUp(keyboardEvent(' '))
    key('home').props.onKeyDown(keyboardEvent('ArrowDown'))
  })
  assert.deepEqual(selected, ['up', 'down'])
  assert.doesNotMatch(key('voice').props.className, /keyboard-pressed/)
  act(() => view.unmount())
})

test('physical press feedback stays independent of selection and clears on release', () => {
  const props = { buttons, activeId: 'confirm', pressedId: 'voice', mappedIds: ['home'], onSelect() {} }
  const { view, key } = mount(props)
  assert.equal(key('confirm').props['aria-pressed'], true)
  assert.equal(key('voice').props['aria-pressed'], false)
  assert.match(key('voice').props.className, /\bpressed\b/)
  assert.match(key('home').props.className, /\bmapped\b/)
  act(() => view.update(React.createElement(RemoteControl, { ...props, pressedId: null })))
  assert.doesNotMatch(key('voice').props.className, /\bpressed\b/)
  assert.equal(key('confirm').props['aria-pressed'], true)
  act(() => view.unmount())
})

test('primary pointer feedback clears on release, leaving the key, and cancellation without selecting', () => {
  const { view, key, selected } = mount()
  for (const event of [{ button: 2, isPrimary: true }, { button: 0, isPrimary: false }]) {
    act(() => key('home').props.onPointerDown(event))
    assert.doesNotMatch(key('home').props.className, /pointer-pressed/)
  }
  for (const release of ['onPointerUp', 'onPointerLeave', 'onPointerCancel']) {
    act(() => key('home').props.onPointerDown({ button: 0, isPrimary: true }))
    assert.match(key('home').props.className, /pointer-pressed/)
    act(() => key('home').props[release]())
    assert.doesNotMatch(key('home').props.className, /pointer-pressed/)
  }
  assert.deepEqual(selected, [])
  act(() => view.unmount())
})

test('window blur and hiding the page cancel held keys without a later Space activation', () => {
  const { view, key, selected } = mount()
  for (const cancel of [
    () => testWindow.dispatchEvent(new Event('blur')),
    () => { testDocument.hidden = true; testDocument.dispatchEvent(new Event('visibilitychange')) },
  ]) {
    act(() => {
      key('home').props.onPointerDown({ button: 0, isPrimary: true })
      key('voice').props.onKeyDown(keyboardEvent(' '))
    })
    act(cancel)
    assert.doesNotMatch(key('home').props.className, /pointer-pressed/)
    assert.doesNotMatch(key('voice').props.className, /keyboard-pressed/)
    act(() => key('voice').props.onKeyUp(keyboardEvent(' ')))
  }
  assert.deepEqual(selected, [])
  act(() => view.unmount())
})

test('the first-use hint stays dismissed when switching between remote views', () => {
  const first = mount()
  assert.equal(first.view.root.findByProps({ className: 'remote-control-hint' }).props['aria-hidden'], false)
  act(() => first.key('home').props.onClick())
  assert.equal(first.view.root.findByProps({ className: 'remote-control-hint dismissed' }).props['aria-hidden'], true)
  act(() => first.view.unmount())
  const second = mount()
  assert.equal(second.view.root.findByProps({ className: 'remote-control-hint dismissed' }).props['aria-hidden'], true)
  act(() => second.view.unmount())
})

test('unavailable browser storage does not prevent key selection or dismissing the hint', () => {
  const localStorage = testWindow.localStorage
  testWindow.localStorage = {
    getItem() { throw new Error('storage unavailable') },
    setItem() { throw new Error('storage unavailable') },
  }
  let mounted
  try {
    mounted = mount()
    act(() => mounted.key('home').props.onClick())
    assert.deepEqual(mounted.selected, ['home'])
    assert.equal(mounted.view.root.findByProps({ className: 'remote-control-hint dismissed' }).props['aria-hidden'], true)
  } finally {
    if (mounted) act(() => mounted.view.unmount())
    testWindow.localStorage = localStorage
  }
})
