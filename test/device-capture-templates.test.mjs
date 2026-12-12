import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import {
  addDynamicKey,
  buildDynamicDeviceSvg,
  cloneBuiltinSvgAsCustom,
  createDynamicDeviceSpec,
  createUniqueCustomDeviceId,
  generateTemplateSvg,
  isSafeCustomDeviceId,
  removeDynamicKey,
  reorderDynamicKeys,
  updateDynamicKey,
} from '../src/devices/capture/templates.ts'
import { bundledSupportPackages, deriveDeviceKindFromId, isBuiltinDeviceKind } from '../src/devices/integration/model.ts'
import { parseRuntimeDescriptorSvg } from '../src/devices/shared/descriptorSvg.ts'

/**
 * Simulates what `device_capture::compiler::compile_svg` produces when activating
 * a draft SVG with real hardware identity and captured samples (optionally leaving
 * uncaptured keys as `binding="pending"`, e.g. skipped IR keys).
 */
function activateDraftForRuntimeValidation(draftSvg, capturedIndices = [0]) {
  const capturedSet = new Set(capturedIndices)
  let index = 0
  let svg = draftSvg
    .replace(/(<svg\b[^>]*?\bdata-ak-status\s*=\s*["'])[^"']*(['"])/i, '$1active$2')
    .replace(/(<ak:device\b[^>]*?\bstatus\s*=\s*["'])[^"']*(['"])/i, '$1active$2')

  const identityAndReports = `
      <ak:identity>
        <ak:match transport="usb-hid" vid="0x1189" pid="0x8890" usage-page="0x01" usage="0x06" windows-prefix="HID" required="true" />
      </ak:identity>
      <ak:reports>
        <ak:report id="captured-buttons" direction="input" report-id="0x01" length="9" encoding="bit-field" prefix="0x01 0x00 0x00" state-group="captured-buttons" />
      </ak:reports>`

  svg = svg.replace(/(<ak:device\b[^>]*>)/i, `$1${identityAndReports}`)

  svg = svg.replace(/<ak:input\b[^>]*\/>/gi, tag => {
    const currentIndex = index++
    if (!capturedSet.has(currentIndex)) return tag
    const byteVal = (0x04 + (currentIndex % 0x50)).toString(16).toUpperCase().padStart(2, '0')
    const open = tag
      .replace(/\/\s*>$/, '>')
      .replace(/(\bbinding\s*=\s*["'])[^"']*(['"])/i, '$1captured$2')
    return `${open}<ak:source report="captured-buttons" offset="3" bit="0" width="8" equals="0x${byteVal}"/><ak:hid-capture version="1" press="01 00 00 ${byteVal} 00 00 00 00 00" press-length="9" release="01 00 00 00 00 00 00 00 00" release-length="9"/></ak:input>`
  })
  return svg
}

test('all 5 parametric device templates generate valid axonkey.device/1 SVGs that pass parseRuntimeDescriptorSvg', () => {
  const cases = [
    { name: 'remote compact-12', config: { kind: 'remote', variant: 'compact-12' }, expectedKeys: 12 },
    { name: 'remote standard-18', config: { kind: 'remote', variant: 'standard-18' }, expectedKeys: 18 },
    { name: 'remote full-28', config: { kind: 'remote', variant: 'full-28' }, expectedKeys: 28 },
    { name: 'keypad 2x2', config: { kind: 'keypad', preset: '2x2' }, expectedKeys: 4 },
    { name: 'keypad 3x2', config: { kind: 'keypad', preset: '3x2' }, expectedKeys: 6 },
    { name: 'keypad 3x3', config: { kind: 'keypad', preset: '3x3' }, expectedKeys: 9 },
    { name: 'keypad 4x3', config: { kind: 'keypad', preset: '4x3' }, expectedKeys: 12 },
    { name: 'keypad custom 5x2', config: { kind: 'keypad', preset: 'custom', rows: 2, cols: 5 }, expectedKeys: 10 },
    { name: 'knob-pad 1 knob + 2 btns', config: { kind: 'knob-pad', knobCount: 1, buttonCount: 2 }, expectedKeys: 5 },
    { name: 'knob-pad 2 knobs + 4 btns', config: { kind: 'knob-pad', knobCount: 2, buttonCount: 4 }, expectedKeys: 10 },
    { name: 'knob-pad 3 knobs + 0 btns', config: { kind: 'knob-pad', knobCount: 3, buttonCount: 0 }, expectedKeys: 9 },
    { name: 'foot-pedal 1', config: { kind: 'foot-pedal', pedalCount: 1 }, expectedKeys: 1 },
    { name: 'foot-pedal 2', config: { kind: 'foot-pedal', pedalCount: 2 }, expectedKeys: 2 },
    { name: 'foot-pedal 3', config: { kind: 'foot-pedal', pedalCount: 3 }, expectedKeys: 3 },
    {
      name: 'custom-grid 2x4 circle landscape',
      config: { kind: 'custom-grid', rows: 2, cols: 4, shape: 'circle', orientation: 'landscape' },
      expectedKeys: 8,
    },
    {
      name: 'custom-grid 4x2 rounded portrait',
      config: { kind: 'custom-grid', rows: 4, cols: 2, shape: 'rounded', orientation: 'portrait' },
      expectedKeys: 8,
    },
  ]

  for (const item of cases) {
    const generated = generateTemplateSvg(item.config, {
      displayName: `测试 ${item.name}`,
      vendor: 'TestVendor',
      model: 'M1',
      suffix: 'a1b2',
    })

    assert.equal(generated.keyCount, item.expectedKeys, `${item.name} keyCount`)
    assert.ok(generated.deviceId.startsWith('custom.'), `${item.name} should use custom. namespace`)
    assert.equal(isBuiltinDeviceKind(generated.kind), false, `${item.name} must not collide with built-in kind`)

    // Draft SVG must fail runtime activation directly (status="draft")
    assert.throws(() => parseRuntimeDescriptorSvg(generated.svgContent, { kind: generated.kind }))

    // Activating with partial samples (simulating skipped IR keys) must pass strict parser!
    const activeSvg = activateDraftForRuntimeValidation(generated.svgContent, [0])
    const parsed = parseRuntimeDescriptorSvg(activeSvg, { kind: generated.kind })
    assert.equal(parsed.id, generated.deviceId, `${item.name} parsed id`)
    assert.equal(parsed.supportPackage.inputs.length, item.expectedKeys, `${item.name} parsed inputs`)
    assert.equal(Object.keys(parsed.remoteView.keyRegions).length, item.expectedKeys, `${item.name} keyRegions`)

    for (const input of parsed.supportPackage.inputs) {
      const region = parsed.remoteView.keyRegions[input.id]
      assert.ok(region, `${item.name} region exists for ${input.id}`)
      assert.ok(region.path.length > 0, `${item.name} region path non-empty`)
      assert.ok(
        region.anchor.x >= 0 && region.anchor.x <= parsed.remoteView.viewBox.width,
        `${item.name} anchor.x in viewBox`,
      )
      assert.ok(
        region.anchor.y >= 0 && region.anchor.y <= parsed.remoteView.viewBox.height,
        `${item.name} anchor.y in viewBox`,
      )
    }
  }
})

test('learn-as-you-press dynamic SVG builder supports empty state, add, rename, icon, reorder, and remove', () => {
  let spec = createDynamicDeviceSpec({
    displayName: '桌面迷你宏盘',
    vendor: 'DIY',
    model: 'Mini-Learn',
    suffix: '9f0e',
  })
  assert.equal(isBuiltinDeviceKind(deriveDeviceKindFromId(spec.deviceId)), false)

  // Empty canvas before first key press renders cleanly
  const emptyResult = buildDynamicDeviceSvg(spec)
  assert.equal(emptyResult.keyCount, 0)
  assert.match(emptyResult.svgContent, /viewBox="0 0 360 220"/)

  // Press 3 keys dynamically
  const r1 = addDynamicKey(spec, { label: '复制', short: '复制', icon: 'm' })
  spec = r1.spec
  const r2 = addDynamicKey(spec, { label: '粘贴', short: '粘贴', icon: 'center' })
  spec = r2.spec
  const r3 = addDynamicKey(spec, { label: '静音', short: '静音', icon: 'mute', shape: 'circle' })
  spec = r3.spec

  // Rename key 2 and change icon, then reorder key 3 to position 0, then delete key 1
  spec = updateDynamicKey(spec, r2.added.id, { label: '撤销', short: '撤销', icon: 'back' })
  spec = reorderDynamicKeys(spec, 2, 0)
  assert.deepEqual(
    spec.keys.map(k => k.id),
    [r3.added.id, r1.added.id, r2.added.id],
  )
  spec = removeDynamicKey(spec, r1.added.id)
  assert.equal(spec.keys.length, 2)

  const built = buildDynamicDeviceSvg(spec)
  assert.equal(built.keyCount, 2)

  const activeSvg = activateDraftForRuntimeValidation(built.svgContent, [0, 1])
  const parsed = parseRuntimeDescriptorSvg(activeSvg, { kind: built.kind })
  assert.equal(parsed.supportPackage.inputs.length, 2)
  assert.equal(parsed.supportPackage.inputs[0].label, '静音')
  assert.equal(parsed.supportPackage.inputs[0].icon, 'mute')
  assert.equal(parsed.supportPackage.inputs[1].label, '撤销')
  assert.equal(parsed.supportPackage.inputs[1].icon, 'back')
})

test('cloneBuiltinSvgAsCustom rewrites device ID, strips old protocol, and never overrides built-in models', () => {
  const bundledFiles = [
    'public/device-descriptors/rc003.svg',
    'public/device-descriptors/kivo-k18-lite.svg',
    'public/device-descriptors/tcl-rc902v.svg',
  ]

  for (const filePath of bundledFiles) {
    const rawSvg = readFileSync(filePath, 'utf8')
    const originalParsed = parseRuntimeDescriptorSvg(rawSvg)
    const cloned = cloneBuiltinSvgAsCustom(rawSvg, {
      deviceId: 'xiaomi.rc003', // Deliberately pass built-in ID to verify anti-collision rewrite!
      displayName: '我的克隆遥控器',
      suffix: 'cafe',
    })

    assert.notEqual(cloned.deviceId, 'xiaomi.rc003')
    assert.ok(cloned.deviceId.startsWith('custom.'), `${filePath} clone should have custom. prefix`)
    assert.equal(isBuiltinDeviceKind(cloned.kind), false, `${filePath} clone kind must not collide with built-in`)
    assert.equal(cloned.keyCount, originalParsed.supportPackage.inputs.length)

    // Old protocol sections and bindings must be completely stripped
    assert.doesNotMatch(cloned.svgContent, /<ak:identity\b/i)
    assert.doesNotMatch(cloned.svgContent, /<ak:reports\b/i)
    assert.doesNotMatch(cloned.svgContent, /<ak:voice\b/i)
    assert.doesNotMatch(cloned.svgContent, /<ak:source\b/i)
    assert.doesNotMatch(cloned.svgContent, /<ak:hid-capture\b/i)
    assert.doesNotMatch(cloned.svgContent, /\blegacy-key\s*=/i)
    assert.match(cloned.svgContent, /data-ak-status="draft"/)
    assert.match(cloned.svgContent, /binding="pending"/)

    // Activating the cloned SVG with new hardware samples must strictly pass parseRuntimeDescriptorSvg
    const activeSvg = activateDraftForRuntimeValidation(cloned.svgContent, [0, 1])
    const parsedClone = parseRuntimeDescriptorSvg(activeSvg, { kind: cloned.kind })
    assert.equal(parsedClone.id, cloned.deviceId)
    assert.equal(parsedClone.supportPackage.inputs.length, originalParsed.supportPackage.inputs.length)
    for (const input of parsedClone.supportPackage.inputs) {
      assert.ok(input.id.startsWith(`${cloned.deviceId}.`), `cloned input id should be namespaced: ${input.id}`)
    }
  }
})

test('createUniqueCustomDeviceId and isSafeCustomDeviceId reject built-in kinds, mouse, and existing custom kinds', () => {
  for (const pkg of bundledSupportPackages) {
    assert.equal(isSafeCustomDeviceId(pkg.kind), false, `built-in kind ${pkg.kind} must be rejected`)
  }
  assert.equal(isSafeCustomDeviceId('xiaomi.rc003'), false)
  assert.equal(isSafeCustomDeviceId('mouse'), false)

  const id1 = createUniqueCustomDeviceId('rc003', { suffix: '12ab' })
  const kind1 = deriveDeviceKindFromId(id1)
  assert.equal(isBuiltinDeviceKind(kind1), false)
  assert.ok(isSafeCustomDeviceId(id1))

  // Existing kinds collision avoidance
  const id2 = createUniqueCustomDeviceId('rc003', { suffix: '12ab', existingKinds: [kind1] })
  const kind2 = deriveDeviceKindFromId(id2)
  assert.notEqual(kind2, kind1)
  assert.ok(isSafeCustomDeviceId(id2, [kind1]))
})
