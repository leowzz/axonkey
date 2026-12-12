import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import {
  generateDeviceDescriptors,
  parseDescriptorSvg,
  readBundledDescriptors,
} from '../scripts/generate-device-descriptors.mjs'
import { deviceDescriptors } from '../src/devices/generatedDescriptors.ts'

test('the committed device index is generated from all sixteen protocol SVGs', () => {
  generateDeviceDescriptors({ check: true })
  assert.deepEqual(deviceDescriptors, readBundledDescriptors())
  assert.equal(Object.keys(deviceDescriptors).length, 16)
  for (const descriptor of Object.values(deviceDescriptors)) {
    assert.equal(new Set(descriptor.inputs.map(input => input.id)).size, descriptor.inputs.length)
    for (const input of descriptor.inputs) {
      assert.ok(input.path)
      assert.ok(input.anchor.x >= 0 && input.anchor.x <= descriptor.viewBox.width)
      assert.ok(input.anchor.y >= 0 && input.anchor.y <= descriptor.viewBox.height)
    }
  }
})

test('Sony RMF-TX800C retains its stable inputs and uses click-only GATT voice', () => {
  const sony = deviceDescriptors['rmf-tx800c']
  assert.equal(sony.inputs.length, 16)
  const microphone = sony.inputs.find(input => input.id === 'rmf-tx800c.voice')
  assert.ok(microphone)
  assert.equal(microphone.label, '麦克风')
  assert.equal(microphone.short, '麦克风')
  assert.ok(sony.inputs.every(input => input.id !== 'rmf-tx800c.power'))
  assert.ok(sony.inputs.every(input => input.id === input.stableId && input.id.startsWith('rmf-tx800c.')))
  assert.deepEqual(sony.identities[0].vendorIds, [0x054c])
  assert.deepEqual(sony.identities[0].productIds, [0x0df7])
  assert.deepEqual(sony.voice, {
    engine: 'tcl-rc902v-atvv',
    transport: 'gatt',
    triggerModes: ['click'],
  })
})

test('Sony microphone has an interactive hotspot while infrared power stays decorative', () => {
  for (const path of ['../docs/device-drafts/rmf-tx800c.svg', '../public/device-descriptors/rmf-tx800c.svg']) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8')
    const power = source.match(/<g\b[^>]*\bid="key-power"[^>]*>/)?.[0]
    assert.ok(power, path + ': missing power artwork')
    assert.doesNotMatch(power, /data-ak-key|data-ak-role|role="button"|tabindex/)
    assert.ok(!source.includes('data-ak-region="rmf-tx800c.power"'))
    assert.match(source, /<g\b[^>]*\bid="key-voice"[^>]*data-ak-key="rmf-tx800c\.voice"[^>]*tabindex="0"[^>]*aria-label="麦克风"/)
    assert.match(source, /data-ak-region="rmf-tx800c\.voice" data-ak-anchor="83\.5 289"/)
  }
  const source = readFileSync(new URL('../public/device-descriptors/rmf-tx800c.svg', import.meta.url), 'utf8')
  assert.match(source, /<ak:voice\b[^>]*trigger-key="rmf-tx800c\.voice"/)
  assert.match(source, /<ak:input\b[^>]*id="rmf-tx800c\.voice"[^>]*target="#key-voice"[^>]*>\s*<ak:source report="voice-control" field="start-search"/)
})

test('stable RC003 protocol IDs retain existing saved mapping IDs', () => {
  const { inputs } = deviceDescriptors.rc003
  assert.equal(inputs[0].id, 'power')
  assert.equal(inputs[1].id, 'voice')
  assert.equal(inputs.find(input => input.id === 'confirm').stableId, 'xiaomi.rc003.confirm')
})

test('legacy alias lists retain the same primary saved mapping ID as the native registry', () => {
  const source = readFileSync(new URL('../public/device-descriptors/rc003.svg', import.meta.url), 'utf8')
  const descriptor = parseDescriptorSvg(
    source.replace('legacy-key="power"', 'legacy-key=" power  oldPower "'),
    '/test.svg',
  )
  assert.equal(descriptor.inputs[0].id, 'power')
  assert.equal(descriptor.inputs[0].stableId, 'xiaomi.rc003.power')
})

test('identity hardware and software recognition fields come from protocol metadata', () => {
  const source = readFileSync(new URL('../public/device-descriptors/cmiot-a15.svg', import.meta.url), 'utf8')
  const descriptor = parseDescriptorSvg(
    source.replaceAll('CMIOT3_B311', 'future-software').replaceAll('vid="0x0416"', 'vid="0x010416 0x1234"'),
    '/test.svg',
  )
  assert.deepEqual(descriptor.identities[0].vendorIds, [0x0416, 0x1234])
  assert.deepEqual(descriptor.identities[0].productIds, [0x0300])
  assert.equal(descriptor.identities[0].softwareContains, 'future-software')
  assert.equal(descriptor.identities[0].softwareFallback, false)
  assert.ok(deviceDescriptors.rc313.identities.every(identity => identity.softwareFallback))
})

test('voice capabilities and analog trigger settings are generated from the SVG declarations', () => {
  assert.deepEqual(deviceDescriptors['cmiot-a15'].voice, {
    engine: 'cmiot-a15.g7221',
    transport: 'hid-report',
    triggerModes: ['hold', 'click'],
  })
  assert.deepEqual(deviceDescriptors['tcl-rc802a'].voice, {
    engine: 'tcl-rc802a.ico',
    transport: 'hid-report',
    triggerModes: ['hold'],
  })
  for (const id of ['tcl-rc902n', 'tcl-rc902v']) {
    assert.deepEqual(deviceDescriptors[id].voice, {
      engine: 'tcl-rc902v-atvv',
      transport: 'gatt',
      triggerModes: ['hold'],
    })
  }
  assert.deepEqual(
    deviceDescriptors['tcl-rc902v'].identities.map(identity => ({
      vendorIds: identity.vendorIds,
      productIds: identity.productIds,
      informationRequired: identity.informationRequired,
      softwareContains: identity.softwareContains,
      windowsPrefix: identity.windowsPrefix,
    })),
    [
      {
        vendorIds: [0x0417],
        productIds: [0x0304],
        informationRequired: true,
        softwareContains: 'RC902V',
        windowsPrefix: 'BTHLEDEVICE',
      },
      {
        vendorIds: [0x045e, 0x045e, 0x045e],
        productIds: [0x0040],
        informationRequired: false,
        softwareContains: '',
        windowsPrefix: 'BTHLEDEVICE',
      },
    ],
  )
  assert.equal(deviceDescriptors.rc003.voice.transport, 'gatt')
  assert.equal(deviceDescriptors.xbox.voice, null)
  assert.equal(deviceDescriptors['hisense-rcf3b65'].voice, null)
  assert.equal(deviceDescriptors['phicomm-db1-r'].voice, null)
  assert.equal(deviceDescriptors['oneplus-rc-001a'].voice, null)
  assert.equal(deviceDescriptors['kivo-k18-lite'].voice, null)
  assert.equal(deviceDescriptors['g17-touch'].voice, null)
  assert.equal(deviceDescriptors['hisense-rcf3b65'].inputs.length, 18)
  assert.equal(deviceDescriptors['phicomm-db1-r'].inputs.length, 12)
  assert.equal(deviceDescriptors['oneplus-rc-001a'].inputs.length, 13)
  assert.equal(deviceDescriptors['kivo-k18-lite'].inputs.length, 18)
  assert.equal(deviceDescriptors['g17-touch'].inputs.length, 23)
  assert.deepEqual(deviceDescriptors['kivo-k18-lite'].identities, [
    {
      vendorIds: [0x2e8a],
      productIds: [0xa018],
      softwareContains: '',
      softwareFallback: false,
      windowsPrefix: '',
      informationRequired: false,
      modelContains: '',
      manufacturerContains: '',
    },
  ])
  assert.deepEqual(
    deviceDescriptors['kivo-k18-lite'].inputs.map(input => ({
      id: input.id,
      stableId: input.stableId,
      label: input.label,
      short: input.short,
    })),
    Array.from({ length: 18 }, (_, index) => {
      const code = String(index + 1).padStart(2, '0')
      return {
        id: `kivo.k18Lite.k${code}`,
        stableId: `kivo.k18Lite.k${code}`,
        label: `K${code}`,
        short: `K${code}`,
      }
    }),
  )
  for (const descriptor of Object.values(deviceDescriptors)) {
    assert.ok(descriptor.identities.length >= 1, `${descriptor.id} must declare runtime identity`)
    if (descriptor.id !== 'kivo.k18Lite' && descriptor.id !== 'g17.touch') {
      assert.ok(descriptor.identities.every(identity => identity.windowsPrefix))
    }
  }
  assert.deepEqual(
    deviceDescriptors.xbox.inputs
      .filter(input => input.kind === 'trigger')
      .map(input => ({
        id: input.id,
        short: input.short,
        threshold: input.threshold,
        releaseThreshold: input.releaseThreshold,
      })),
    [
      { id: 'xbox.lt', short: 'LT', threshold: 0.55, releaseThreshold: 0.35 },
      { id: 'xbox.rt', short: 'RT', threshold: 0.55, releaseThreshold: 0.35 },
    ],
  )
})

test('analog thresholds also follow a nested source declaration', () => {
  const source = readFileSync(new URL('../public/device-descriptors/xbox.svg', import.meta.url), 'utf8')
  const nested = source.replace(
    /<ak:input id="xbox.lt"[^>]*\/>/,
    input =>
      input.replace(' threshold="0.55" release-threshold="0.35"', '').replace(' />', '>') +
      '<ak:source report="controller" engine="xbox.axis-u16" field="axis" offset="9" min="0" max="1023" threshold="0.7" release-threshold="0.4" /></ak:input>',
  )
  const input = parseDescriptorSvg(nested, '/test.svg').inputs.find(input => input.id === 'xbox.lt')
  assert.equal(input.threshold, 0.7)
  assert.equal(input.releaseThreshold, 0.4)
})

test('descriptor generation rejects inputs without an accurate interactive region', () => {
  const source = readFileSync(new URL('../public/device-descriptors/rc003.svg', import.meta.url), 'utf8')
  assert.throws(
    () =>
      parseDescriptorSvg(
        source.replace('data-ak-region="xiaomi.rc003.power"', 'data-ak-region="unknown"'),
        '/test.svg',
      ),
    /needs a unique ID/,
  )
  assert.throws(
    () => parseDescriptorSvg(source.replace('data-ak-anchor="132 162"', 'data-ak-anchor="invalid"'), '/test.svg'),
    /invalid or duplicate region/,
  )
})

test('hidden protocol inputs are retained in metadata without changing visible mapping regions', () => {
  const source = readFileSync(new URL('../public/device-descriptors/rc003.svg', import.meta.url), 'utf8')
  const hidden =
    '<ak:input id="xiaomi.rc003.hidden" label="Hidden input" kind="button" report="keyboard" page="0x07" usage="0x65" />'
  const descriptor = parseDescriptorSvg(source.replace('</ak:inputs>', `${hidden}</ak:inputs>`), '/test.svg')
  assert.deepEqual(descriptor.inputs, deviceDescriptors.rc003.inputs)
})

test('Kivo K18 Lite SVG has a flat top enclosure edge and exact keycap-to-region alignment', () => {
  const source = readFileSync(new URL('../public/device-descriptors/kivo-k18-lite.svg', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /usbc|kivo-k18-usbc-port/i)
  assert.deepEqual(deviceDescriptors['kivo-k18-lite'].viewBox, { width: 600, height: 496 })
  const regionsTag = source.match(/<g\b[^>]*\bdata-ak-regions=["']true["'][^>]*>/)?.[0] ?? ''
  assert.ok(regionsTag)
  assert.doesNotMatch(regionsTag, /\btransform=/)

  const shellRect = source.match(/<g id="kivo-k18-shell"[\s\S]*?<rect x="(\d+)" y="(\d+)" width="(\d+)" height="(\d+)"/)
  assert.ok(shellRect)
  const [, shellX, shellY, shellW, shellH] = shellRect.map(Number)
  assert.deepEqual([shellX, shellY, shellW, shellH], [8, 8, 584, 480])

  for (const input of deviceDescriptors['kivo-k18-lite'].inputs) {
    const suffix = input.id.split('.').pop()
    const keyGroup = source.match(new RegExp(`<g id="key-${suffix}"[\\s\\S]*?<\\/g>`))?.[0] ?? ''
    const hit = keyGroup.match(/<rect class="hit" x="(\d+)" y="(\d+)" width="(\d+)" height="(\d+)" rx="(\d+)"/)
    assert.ok(hit, `missing hit rect for ${input.id}`)
    const [, x, y, w, h, rx] = hit.map(Number)
    assert.equal(y > shellY, true)
    assert.deepEqual(input.anchor, { x: x + w / 2, y: y + h / 2 })
    const expectedPath = `M ${x + rx} ${y} H ${x + w - rx} A ${rx} ${rx} 0 0 1 ${x + w} ${y + rx} V ${y + h - rx} A ${rx} ${rx} 0 0 1 ${x + w - rx} ${y + h} H ${x + rx} A ${rx} ${rx} 0 0 1 ${x} ${y + h - rx} V ${y + rx} A ${rx} ${rx} 0 0 1 ${x + rx} ${y} Z`
    assert.equal(input.path, expectedPath)
  }
})

test('MiMouse MK17 AI exposes all 17 vendor-collection keys and leaves the two mode keys unmapped', () => {
  const mimouse = deviceDescriptors['mimouse-mk17']
  assert.equal(mimouse.id, 'mimouse.mk17')
  assert.deepEqual(mimouse.identities[0].vendorIds, [0x248a])
  assert.deepEqual(mimouse.identities[0].productIds, [0x8258])
  assert.equal(mimouse.identities[0].windowsPrefix, 'BTHLEDEVICE')

  // 「智能」「数字」是整盘模式切换键（cmd 0xD1），不建热区、不可自定义。
  assert.deepEqual(
    mimouse.inputs.map(input => input.stableId),
    [
      'mimouse.mk17.voice',
      'mimouse.mk17.ai',
      'mimouse.mk17.translate',
      'mimouse.mk17.screenshot',
      'mimouse.mk17.draw',
      'mimouse.mk17.sheet',
      'mimouse.mk17.write',
      'mimouse.mk17.mindmap',
      'mimouse.mk17.proof',
      'mimouse.mk17.reading',
      'mimouse.mk17.ppt',
      'mimouse.mk17.insight',
      'mimouse.mk17.summary',
      'mimouse.mk17.template',
      'mimouse.mk17.longform',
      'mimouse.mk17.shortform',
      'mimouse.mk17.browse',
    ],
  )
  // Typing keys stay with the OS; this support package carries no audio engine yet.
  assert.equal(mimouse.voice, null)
  assert.deepEqual(mimouse.viewBox, { width: 346, height: 430 })

  const source = readFileSync(new URL('../public/device-descriptors/mimouse-mk17.svg', import.meta.url), 'utf8')
  // Vendor frame: `05 FF F1 FE C0 9F 01 <keycode> EF`, keycode at offset 7.
  assert.ok(source.includes('encoding="vendor-state"'))
  assert.ok(source.includes('prefix="0x05 0xFF 0xF1 0xFE 0xC0 0x9F 0x01"'))
  assert.ok(source.includes('state-offset="7"'))
  // 实机长按采集（2026-12-12）证明固件会发 keycode+0x0F 的松开帧，且按住期间不连发。
  // 超时只做「设备异常」兜底，必须远大于长按阈值——140ms 会把任何长按截成一次点击。
  // 长按还被实现为「按住组合键直到松手」，所以兜底窗口必须容得下一次长按说话（60s）。
  const releaseWindows = [...source.matchAll(/repeat-release-ms="(\d+)"/g)].map(m => Number(m[1]))
  assert.equal(releaseWindows.length, 3)
  for (const window of releaseWindows) {
    assert.ok(window >= 30000, `repeat-release-ms=${window} 太短，会打断按住说话`)
  }

  // 实机采集的按下码（每颗都另有一个 +0x0F 的松开码，故只断言按下码）。
  const keycodes = [
    '0x50', '0x51', '0x52', '0x30', '0x31', '0x32', '0x33',
    '0x35', '0x36', '0x37', '0x38', '0x3A', '0x3B', '0x3C', '0x3D', '0x3E', '0x3F',
  ]
  for (const code of keycodes) {
    const hits = source.split(`equals="${code}"`).length - 1
    assert.equal(hits, 3, `keycode ${code} 应恰好出现在三条通道的 source 里，实际 ${hits} 次`)
  }

  // 热区与键节点必须和 ak:input 一一对应，否则界面上会出现「能点但没定义」或反之。
  const inputIds = [...source.matchAll(/<ak:input id="([^"]+)"/g)].map(m => m[1])
  const keyIds = [...source.matchAll(/data-ak-key="([^"]+)"/g)].map(m => m[1])
  const regionIds = [...source.matchAll(/data-ak-region="([^"]+)"/g)].map(m => m[1])
  assert.equal(inputIds.length, 17)
  assert.deepEqual(keyIds.sort(), [...inputIds].sort())
  assert.deepEqual(regionIds.sort(), [...inputIds].sort())

  // 模式键有图形节点，但绝不允许挂 data-ak-key。
  for (const modeGroup of ['smart-mode-key', 'numpad-mode-key']) {
    const block = source.match(new RegExp(`<g id="${modeGroup}"[^>]*>`, 'g'))?.[0] ?? ''
    assert.ok(block.length > 0, `缺少模式键图形节点 ${modeGroup}`)
    assert.ok(!block.includes('data-ak-key'), `${modeGroup} 不应绑定输入`)
  }
})

test('every bundled descriptor keeps the root data-ak metadata in sync with ak:device', () => {
  // Rust 的解析器要求 data-ak-device / data-ak-revision 与 ak:device 的 id / revision 完全一致，
  // 不一致会静默丢弃整份描述符，前端只表现为“未知设备支持包”。
  const dir = new URL('../public/device-descriptors/', import.meta.url)
  const files = readdirSync(dir).filter(name => name.endsWith('.svg'))
  assert.ok(files.length > 0)
  for (const file of files) {
    const source = readFileSync(new URL(file, dir), 'utf8')
    const device = source.match(/<ak:device\b[^>]*>/)?.[0]
    if (!device) continue
    const rootId = source.match(/data-ak-device="([^"]+)"/)?.[1]
    const rootRevision = source.match(/data-ak-revision="([^"]+)"/)?.[1]
    const deviceId = device.match(/\bid="([^"]+)"/)?.[1]
    const deviceRevision = device.match(/\brevision="([^"]+)"/)?.[1]
    assert.equal(deviceId, rootId, `${file}: ak:device id 与 data-ak-device 不一致`)
    assert.equal(deviceRevision, rootRevision, `${file}: ak:device revision 与 data-ak-revision 不一致`)
  }
})
