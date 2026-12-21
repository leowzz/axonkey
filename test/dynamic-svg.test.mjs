import assert from 'node:assert/strict'
import test from 'node:test'
import { parseRuntimeDescriptorSvg } from '../src/devices/shared/descriptorSvg.ts'
import {
  emptySnapshot,
  getLocalCloudDescriptorOverrides,
  newInstance,
  packageFor,
  resetRuntimeSupportPackages,
  setDynamicSupportPackageOverride,
  setRuntimeSupportPackages,
  subscribeSupportPackages,
} from '../src/devices/integration/model.ts'
import {
  buildDynamicMobileSupportPackage,
  escapeXml,
  normalizePageZones,
  packBentoTiles,
  synthesizeMobileDescriptorSvg,
} from '../src/devices/axonkey-mobile/dynamicSvg.ts'
import {
  applyPresetPayloadToDeviceController,
  convertPresetPayloadToProfileBehaviors,
  hydrateDynamicMobileSupportPackageFromCache,
  inferActiveStarterPreset,
  inferVoicePresetFromSummary,
  loadCachedMobileDeck,
  resetSyncedPresetRevisionForTest,
  saveCachedMobileDeck,
} from '../src/devices/axonkey-mobile/presetSync.ts'

function makeTile(id, label, overrides = {}) {
  return {
    id,
    label,
    icon: 'sparkles',
    accent: 'slate',
    colSpan: 1,
    rowSpan: 1,
    mode: 'gesture',
    ...overrides,
  }
}

function makeBaseSnapshot(pages, activePageId = pages[0]?.id ?? 'default') {
  return {
    version: 1,
    activePageId,
    trackpadSplit: 0,
    pointerSensitivity: 1.4,
    scrollSensitivity: 1.0,
    doubleClickWindowMs: 300,
    longPressWindowMs: 600,
    voiceBindingSummary: 'Alt',
    pages,
  }
}

test('packBentoTiles places 1x1, 2x1, 1x2, and 2x2 tiles using dense row-major first-fit', () => {
  const tiles = [
    makeTile('tall', '音量+', { colSpan: 1, rowSpan: 2 }), // (0,0) w=1 h=2 -> occupies (0,0),(0,1)
    makeTile('wide', '继续执行', { colSpan: 2, rowSpan: 1 }), // (1,0) w=2 h=1 -> occupies (1,0),(2,0)
    makeTile('small-a', '确认', { colSpan: 1, rowSpan: 1 }), // (1,1) w=1 h=1 -> occupies (1,1)
    makeTile('hero', '大动作垫', { colSpan: 2, rowSpan: 2 }), // cannot fit at (2,1), goes to (0,2) w=2 h=2
    makeTile('hole-filler', '补位键', { colSpan: 1, rowSpan: 1 }), // dense hole-fill into (2,1)!
    makeTile('side-2', '右下1', { colSpan: 1, rowSpan: 2 }), // fills (2,2)..(2,3)!
  ]

  const packed = packBentoTiles(tiles, 3)
  assert.equal(packed.columns, 3)
  assert.equal(packed.totalRows, 4)
  assert.deepEqual(
    packed.items.map(item => ({
      id: item.tile.id,
      col: item.col,
      row: item.row,
      colSpan: item.colSpan,
      rowSpan: item.rowSpan,
    })),
    [
      { id: 'tall', col: 0, row: 0, colSpan: 1, rowSpan: 2 },
      { id: 'wide', col: 1, row: 0, colSpan: 2, rowSpan: 1 },
      { id: 'small-a', col: 1, row: 1, colSpan: 1, rowSpan: 1 },
      { id: 'hero', col: 0, row: 2, colSpan: 2, rowSpan: 2 },
      { id: 'hole-filler', col: 2, row: 1, colSpan: 1, rowSpan: 1 },
      { id: 'side-2', col: 2, row: 2, colSpan: 1, rowSpan: 2 },
    ],
  )
})

test('normalizePageZones handles Plan B Siri Remote, legacy dpad-3x3 corner rescue, and orphan tile rescue', () => {
  const classicPage = {
    id: 'classic-remote',
    name: '经典遥控器',
    layout: 'remote',
    columns: 3,
    tiles: [
      makeTile('remote.esc', '退出', { icon: 'esc', accent: 'rose' }),
      makeTile('remote.menu', '菜单', { icon: 'search', accent: 'blue' }),
      makeTile('remote.home', '主页', { icon: 'command' }),
      makeTile('remote.back', '返回', { icon: 'undo' }),
      makeTile('remote.up', '上', { icon: 'arrow-up' }),
      makeTile('remote.vol_up', '音量+', { icon: 'volume-up' }),
      makeTile('remote.left', '左', { icon: 'arrow-left' }),
      makeTile('remote.ok', '确认', { icon: 'enter', accent: 'blue' }),
      makeTile('remote.right', '右', { icon: 'arrow-right' }),
      makeTile('remote.mute', '静音', { icon: 'volume-mute' }),
      makeTile('remote.down', '下', { icon: 'arrow-down' }),
      makeTile('remote.vol_down', '音量-', { icon: 'volume-down' }),
      makeTile('remote.q1', 'Q1'),
      makeTile('remote.q2', 'Q2'),
      makeTile('remote.q3', 'Q3'),
      makeTile('remote.q4', 'Q4'),
    ],
  }

  const classicZones = normalizePageZones(classicPage)
  assert.equal(classicZones.length, 4)
  assert.equal(classicZones[0].kind, 'bento-grid')
  assert.equal(classicZones[0].columns, 3)
  assert.deepEqual(classicZones[0].tileIds, ['remote.esc', 'remote.menu', 'remote.home'])
  assert.equal(classicZones[1].kind, 'dpad-3x3')
  assert.deepEqual(classicZones[1].tileIds, [
    '',
    'remote.up',
    '',
    'remote.left',
    'remote.ok',
    'remote.right',
    '',
    'remote.down',
    '',
  ])
  assert.equal(classicZones[2].kind, 'bento-grid')
  assert.equal(classicZones[2].columns, 4)
  assert.deepEqual(classicZones[2].tileIds, ['remote.back', 'remote.mute', 'remote.vol_down', 'remote.vol_up'])
  assert.equal(classicZones[3].kind, 'bento-grid')
  assert.equal(classicZones[3].columns, 2)
  assert.deepEqual(classicZones[3].tileIds, ['remote.q1', 'remote.q2', 'remote.q3', 'remote.q4'])

  // Legacy explicit dpad-3x3 with non-empty corner slots [0, 2, 6, 8] must rescue corners right below the ring!
  const legacyDpadPage = {
    id: 'legacy-dpad-corners',
    name: '旧版九宫格',
    columns: 3,
    tiles: [
      makeTile('c.tl', '返回'),
      makeTile('c.up', '上', { icon: 'arrow-up' }),
      makeTile('c.tr', '音量+'),
      makeTile('c.left', '左', { icon: 'arrow-left' }),
      makeTile('c.ok', '确定', { icon: 'enter' }),
      makeTile('c.right', '右', { icon: 'arrow-right' }),
      makeTile('c.bl', '静音'),
      makeTile('c.down', '下', { icon: 'arrow-down' }),
      makeTile('c.br', '音量-'),
      makeTile('c.q1', '快捷1'),
    ],
    zones: [
      {
        id: 'z-ring',
        kind: 'dpad-3x3',
        tileIds: ['c.tl', 'c.up', 'c.tr', 'c.left', 'c.ok', 'c.right', 'c.bl', 'c.down', 'c.br'],
      },
      {
        id: 'z-bottom',
        kind: 'bento-grid',
        columns: 2,
        tileIds: ['c.q1'],
      },
    ],
  }
  const rescuedLegacy = normalizePageZones(legacyDpadPage)
  assert.equal(rescuedLegacy.length, 3)
  assert.equal(rescuedLegacy[0].kind, 'dpad-3x3')
  assert.deepEqual(rescuedLegacy[0].tileIds, ['', 'c.up', '', 'c.left', 'c.ok', 'c.right', '', 'c.down', ''])
  assert.equal(rescuedLegacy[1].kind, 'bento-grid')
  assert.equal(rescuedLegacy[1].columns, 4)
  assert.deepEqual(rescuedLegacy[1].tileIds, ['c.tl', 'c.tr', 'c.bl', 'c.br'])
  assert.deepEqual(rescuedLegacy[2].tileIds, ['c.q1'])

  const ringSvg = synthesizeMobileDescriptorSvg(makeBaseSnapshot([legacyDpadPage]))
  assert.ok(ringSvg.includes('r="88"'), 'dpad-3x3 must render outer concentric circular clickpad ring (r=88)')
  assert.ok(ringSvg.includes('r="36"'), 'dpad-3x3 must render inner circular confirm button (r=36)')

  // Orphan rescue when only pointer-pad is declared in zones
  const mixedWithOrphan = {
    id: 'mixed-1',
    name: '混排页',
    columns: 4,
    tiles: [makeTile('t1', '键1'), makeTile('t2', '键2')],
    zones: [{ id: 'z-pad', kind: 'pointer-pad', pointerMode: 'trackpad', tileIds: [] }],
  }
  const rescued = normalizePageZones(mixedWithOrphan)
  assert.equal(rescued.length, 2)
  assert.equal(rescued[0].kind, 'pointer-pad')
  assert.equal(rescued[1].kind, 'bento-grid')
  assert.equal(rescued[1].columns, 4)
  assert.deepEqual(rescued[1].tileIds, ['t1', 't2'])
})

test('XML escaping and special tile IDs pass strict parseRuntimeDescriptorSvg validation', () => {
  assert.equal(
    escapeXml(`A & B <script>"x"</script> 'y'\x00`),
    'A &amp; B &lt;script&gt;&quot;x&quot;&lt;/script&gt; &apos;y&apos;',
  )

  const trickyPage = {
    id: 'custom<page>&1',
    name: `测试 <Bento> & "引号" '单引号'`,
    columns: 3,
    tiles: [
      makeTile('tile.custom.1', `保存 & 提交 <Ctrl+S>`, {
        actionSummary: `Ctrl+"Shift"+<Enter> & 'Alt'`,
        colSpan: 2,
        rowSpan: 1,
        accent: 'blue',
        icon: 'save',
      }),
      // Colliding sanitized DOM IDs ('tile.a-b' vs 'tile.a_b' vs 'tile/a-b')
      makeTile('tile.a-b', '键 A-B', { icon: 'terminal', accent: 'violet', mode: 'hold', actionSummary: '按住 Shift' }),
      makeTile('tile/a-b', '键 /A-B', { icon: 'code', accent: 'emerald', rowSpan: 2 }),
      makeTile('tile:a-b', '   ', { icon: 'unknown-custom-icon', accent: 'amber' }),
    ],
  }

  const snapshot = makeBaseSnapshot([trickyPage])
  snapshot.voiceBindingSummary = `Win+"H" & <Alt>`

  const svg = synthesizeMobileDescriptorSvg(snapshot)
  assert.ok(!svg.includes('<script>'), 'raw unescaped tag must never appear in SVG')
  const parsed = parseRuntimeDescriptorSvg(svg, {
    kind: 'axonkeyMobile',
    name: 'Axonkey Mobile',
    model: 'Axonkey Mobile',
  })

  assert.equal(parsed.supportPackage.kind, 'axonkeyMobile')
  assert.equal(parsed.supportPackage.inputs.length, 5) // 4 custom tiles + mobile.voice
  assert.equal(parsed.supportPackage.inputs[0].id, 'tile.custom.1')
  assert.equal(parsed.supportPackage.inputs[0].label, '保存 & 提交 <Ctrl+S>')
  assert.equal(parsed.supportPackage.inputs[4].id, 'mobile.voice')
  assert.deepEqual(parsed.remoteView.voice, {
    engine: 'axonkey-mobile.pcm',
    transport: 'network',
    triggerModes: ['hold', 'click'],
  })
})

test('buildDynamicMobileSupportPackage succeeds across Classic Remote, Multi-Span Bento, Mixed Pointer+Keys, and Blank pages', () => {
  const classicPage = {
    id: 'classic-remote',
    name: '经典遥控器',
    layout: 'remote',
    columns: 3,
    tiles: [
      makeTile('remote.esc', '退出/中断', { icon: 'esc', accent: 'rose' }),
      makeTile('remote.menu', '命令菜单', { icon: 'search', accent: 'blue' }),
      makeTile('remote.home', '主页/对话', { icon: 'command' }),
      makeTile('remote.back', '返回', { icon: 'undo' }),
      makeTile('remote.up', '上', { icon: 'arrow-up' }),
      makeTile('remote.vol_up', '音量+', { icon: 'volume-up' }),
      makeTile('remote.left', '左', { icon: 'arrow-left' }),
      makeTile('remote.ok', '确认', { icon: 'enter', accent: 'blue', actionSummary: 'Enter' }),
      makeTile('remote.right', '右', { icon: 'arrow-right' }),
      makeTile('remote.mute', '静音', { icon: 'volume-mute' }),
      makeTile('remote.down', '下', { icon: 'arrow-down' }),
      makeTile('remote.vol_down', '音量-', { icon: 'volume-mute' }),
      makeTile('remote.q1', '继续执行', { icon: 'sparkles', accent: 'blue' }),
      makeTile('remote.q2', '接受变更', { icon: 'check', accent: 'emerald' }),
      makeTile('remote.q3', '撤销', { icon: 'undo', accent: 'amber' }),
      makeTile('remote.q4', '播放/暂停', { icon: 'play', accent: 'violet' }),
    ],
  }

  const bentoPage = {
    id: 'bento-pro',
    name: '多尺寸 Bento',
    layout: 'grid',
    columns: 4,
    tiles: [
      makeTile('b.hero', 'AI 执行', {
        colSpan: 2,
        rowSpan: 2,
        accent: 'blue',
        icon: 'sparkles',
        actionSummary: 'Ctrl+Enter',
      }),
      makeTile('b.vol_plus', '音量+', { colSpan: 1, rowSpan: 2, accent: 'emerald', icon: 'volume-up', mode: 'hold' }),
      makeTile('b.esc', '中断', { colSpan: 1, rowSpan: 1, accent: 'rose', icon: 'esc' }),
      makeTile('b.undo', '撤销', { colSpan: 1, rowSpan: 1, accent: 'amber', icon: 'undo' }),
      makeTile('b.wide', '粘贴提示词', { colSpan: 2, rowSpan: 1, accent: 'violet', icon: 'clipboard' }),
    ],
  }

  const mixedPage = {
    id: 'mixed-pad',
    name: '触控+快捷混排',
    columns: 3,
    tiles: [
      makeTile('m.up', '上移', { icon: 'arrow-up' }),
      makeTile('m.left', '左移', { icon: 'arrow-left' }),
      makeTile('m.ok', '回车', { icon: 'enter', accent: 'blue' }),
      makeTile('m.right', '右移', { icon: 'arrow-right' }),
      makeTile('m.down', '下移', { icon: 'arrow-down' }),
      makeTile('m.copy', '复制', { icon: 'copy' }),
      makeTile('m.paste', '粘贴', { icon: 'clipboard' }),
      makeTile('m.run', '运行', { colSpan: 2, rowSpan: 1, icon: 'play', accent: 'emerald' }),
    ],
    zones: [
      { id: 'z-pointer', kind: 'pointer-pad', pointerMode: 'relative', tileIds: [] },
      {
        id: 'z-dpad',
        kind: 'dpad-3x3',
        tileIds: ['', 'm.up', '', 'm.left', 'm.ok', 'm.right', '', 'm.down', ''],
      },
      {
        id: 'z-bento',
        kind: 'bento-grid',
        columns: 2,
        tileIds: ['m.copy', 'm.paste', 'm.run'],
      },
    ],
  }

  const blankPage = {
    id: 'blank',
    name: '空白页',
    columns: 3,
    tiles: [],
  }

  const snapshot = makeBaseSnapshot([classicPage, bentoPage, mixedPage, blankPage], 'classic-remote')

  const pkgClassic = buildDynamicMobileSupportPackage(snapshot, 'classic-remote')
  assert.equal(pkgClassic.inputs.length, 17)
  assert.equal(pkgClassic.inputs.find(i => i.id === 'remote.vol_down')?.icon, 'volumeDown')

  const pkgBento = buildDynamicMobileSupportPackage(snapshot, 'bento-pro')
  assert.equal(pkgBento.inputs.length, 6) // 5 bento tiles + mobile.voice
  assert.equal(pkgBento.remoteView?.ariaLabel, 'Axonkey Mobile · 多尺寸 Bento')

  const pkgMixed = buildDynamicMobileSupportPackage(snapshot, 'mixed-pad')
  assert.equal(pkgMixed.inputs.length, 9) // 5 dpad (4 blank corners skipped) + 3 bento + mobile.voice

  const pkgBlank = buildDynamicMobileSupportPackage(snapshot, 'blank')
  assert.equal(pkgBlank.inputs.length, 1) // mobile.voice always present
  assert.equal(pkgBlank.inputs[0].id, 'mobile.voice')
})

test('setDynamicSupportPackageOverride updates subscribers cleanly without triggering cloud-override warnings', () => {
  resetRuntimeSupportPackages()
  try {
    let notifications = 0
    const unsubscribe = subscribeSupportPackages(() => {
      notifications += 1
    })

    // Simulate a cloud descriptor existing for axonkeyMobile
    const bundledMobile = packageFor('axonkeyMobile')
    setRuntimeSupportPackages([{ ...bundledMobile, name: 'Axonkey Mobile Cloud' }])
    assert.equal(getLocalCloudDescriptorOverrides().length, 0)

    const customSnapshot = makeBaseSnapshot([
      {
        id: 'custom-v3',
        name: '自定义测试页',
        columns: 2,
        tiles: [makeTile('custom.btn1', '专属宏 1', { colSpan: 2, rowSpan: 2, accent: 'emerald' })],
      },
    ])
    const dynamicPkg = buildDynamicMobileSupportPackage(customSnapshot)

    const beforeNotifications = notifications
    const changed = setDynamicSupportPackageOverride('axonkeyMobile', dynamicPkg)
    assert.equal(changed, true)
    assert.equal(notifications, beforeNotifications + 1)
    assert.deepEqual(
      packageFor('axonkeyMobile').inputs.map(i => i.id),
      ['custom.btn1', 'mobile.voice'],
    )
    // Crucial: zero false cloud-override warnings!
    assert.equal(getLocalCloudDescriptorOverrides().length, 0)

    // Clearing override restores cloud/bundled package cleanly
    const cleared = setDynamicSupportPackageOverride('axonkeyMobile', null)
    assert.equal(cleared, true)
    assert.equal(packageFor('axonkeyMobile').name, 'Axonkey Mobile Cloud')

    unsubscribe()
  } finally {
    resetRuntimeSupportPackages()
  }
})

test('gesture-pad renders 6 interactive hotzones in canonical [up, down, left, right, tap, double] order and pointer-pad respects padHeight & showButtons', () => {
  const gesturePage = {
    id: 'gesture-v4',
    name: '手势与触控混排',
    columns: 2,
    tiles: [
      makeTile('gp.up', '上滑', { icon: 'arrow-up', accent: 'blue', actionSummary: 'Win+Tab' }),
      makeTile('gp.down', '下滑', { icon: 'arrow-down', actionSummary: 'Win+D' }),
      makeTile('gp.left', '左滑', { icon: 'arrow-left', actionSummary: '上一桌面' }),
      makeTile('gp.right', '右滑', { icon: 'arrow-right', actionSummary: '下一桌面' }),
      makeTile('gp.tap', '轻点', { icon: 'enter', accent: 'emerald', actionSummary: '播放/暂停' }),
      makeTile('gp.double', '双击', { icon: 'sparkles', accent: 'violet', actionSummary: '全屏' }),
      makeTile('extra.orphan', '额外键', { icon: 'zap', accent: 'amber' }),
    ],
    zones: [
      {
        id: 'z-ptr-compact-nobtns',
        kind: 'pointer-pad',
        pointerMode: 'trackpad',
        padHeight: 'compact',
        showButtons: false,
        tileIds: [],
      },
      {
        id: 'z-gesture',
        kind: 'gesture-pad',
        padHeight: 'tall',
        tileIds: ['gp.up', 'gp.down', 'gp.left', 'gp.right', 'gp.tap', 'gp.double'],
      },
    ],
  }

  const normalized = normalizePageZones(gesturePage)
  assert.equal(normalized.length, 3) // pointer-pad + gesture-pad + rescued orphan bento-grid
  assert.equal(normalized[0].kind, 'pointer-pad')
  assert.equal(normalized[0].padHeight, 'compact')
  assert.equal(normalized[0].showButtons, false)
  assert.equal(normalized[1].kind, 'gesture-pad')
  assert.equal(normalized[1].padHeight, 'tall')
  assert.deepEqual(normalized[2].tileIds, ['extra.orphan'])

  const fillNormalized = normalizePageZones({
    ...gesturePage,
    zones: [{ ...gesturePage.zones[0], padHeight: 'fill' }, gesturePage.zones[1]],
  })
  assert.equal(fillNormalized[0].padHeight, 'fill')
  const fillSvg = synthesizeMobileDescriptorSvg(
    makeBaseSnapshot([{ ...gesturePage, zones: [{ ...gesturePage.zones[0], padHeight: 'fill' }, gesturePage.zones[1]] }]),
  )
  assert.ok(fillSvg.includes('height="164"'), 'pointer-pad fill height should render at tall preview height in SVG')

  const snapshot = makeBaseSnapshot([gesturePage])
  const svg = synthesizeMobileDescriptorSvg(snapshot)
  assert.ok(!svg.includes('>左键<'), 'showButtons=false on pointer-pad must hide Left/Right button strip')
  assert.ok(svg.includes('Win+Tab'), 'gesture-pad slot actionSummary silkscreen must render in SVG')

  const pkg = buildDynamicMobileSupportPackage(snapshot)
  assert.deepEqual(
    pkg.inputs.map(i => i.id),
    ['gp.up', 'gp.down', 'gp.left', 'gp.right', 'gp.tap', 'gp.double', 'extra.orphan', 'mobile.voice'],
  )
  assert.deepEqual(
    pkg.remoteView?.buttons.slice(0, 6).map(b => b.short),
    ['上滑', '下滑', '左滑', '右滑', '轻点', '双击'],
  )

  // Also verify empty slot "" in gesture-pad renders placeholder cleanly without broken inputs
  const sparseGesturePage = {
    id: 'sparse-gpad',
    name: '精简手势垫',
    columns: 2,
    tiles: [makeTile('gp.only_up', '切窗', { icon: 'arrow-up' }), makeTile('gp.only_tap', '确认', { icon: 'enter' })],
    zones: [
      {
        id: 'z-sparse',
        kind: 'gesture-pad',
        tileIds: ['gp.only_up', '', '', '', 'gp.only_tap', ''],
      },
    ],
  }
  const sparsePkg = buildDynamicMobileSupportPackage(makeBaseSnapshot([sparseGesturePage]))
  assert.deepEqual(
    sparsePkg.inputs.map(i => i.id),
    ['gp.only_up', 'gp.only_tap', 'mobile.voice'],
  )
  assert.equal(sparsePkg.inputs[0].label, '手势垫 · 上滑（切窗）')
})

test('presetSync converts Rust bindings & behaviors, infers active preset/voice, and updates DeviceController idempotently', async () => {
  resetSyncedPresetRevisionForTest()
  resetRuntimeSupportPackages()
  try {
    // 1. Blank canvas + pure mic -> empty behaviors {}
    const blankBehaviors = convertPresetPayloadToProfileBehaviors({
      bindings: {},
      behaviors: {},
    })
    assert.deepEqual(blankBehaviors, {})

    // 2. Bindings fallback conversion (tap, double, long, holdKeys)
    const converted = convertPresetPayloadToProfileBehaviors({
      bindings: {
        'ppt.next': { tap: [{ type: 'key', enabled: true, key: 'PageDown' }] },
        'mobile.voice': { tap: [{ type: 'shortcut', enabled: true, keys: ['Win', 'H'] }] },
      },
    })
    assert.equal(converted['ppt.next']?.click[0]?.type, 'key')
    assert.equal(converted['mobile.voice']?.click[0]?.type, 'shortcut')

    // 3. Preset & voice inference
    assert.equal(
      inferActiveStarterPreset(
        makeBaseSnapshot([
          { id: 'classic-remote', name: '经典遥控器', columns: 3, tiles: [] },
          { id: 'daily-media', name: '影音与网页', columns: 3, tiles: [] },
        ]),
      ),
      'daily-remote',
    )
    assert.equal(
      inferActiveStarterPreset(
        makeBaseSnapshot([{ id: 'custom-canvas', name: '自定义面板', columns: 2, tiles: [] }]),
      ),
      'blank-canvas',
    )
    assert.equal(inferVoicePresetFromSummary('Alt'), 'hold-alt')
    assert.equal(inferVoicePresetFromSummary('Win+H'), 'system-win-h')
    assert.equal(inferVoicePresetFromSummary('Ctrl+Win'), 'ctrl-win')
    assert.equal(inferVoicePresetFromSummary(null), 'pure-mic')

    // 4. Deduplicated controller sync across multiple listeners (e.g. AppController + MobileDeviceConnectionCard)
    let currentInst = newInstance('axonkeyMobile', 'Axonkey Mobile')
    let updateCalls = 0
    const mockSnap = emptySnapshot()
    mockSnap.store.instances = [currentInst]
    const mockController = {
      snapshot: mockSnap,
      update: async (_id, fn) => {
        updateCalls += 1
        currentInst = fn(currentInst)
        mockSnap.store.instances = [currentInst]
        return mockSnap
      },
    }

    const presetSnap = makeBaseSnapshot(
      [
        {
          id: 'presentation-main',
          name: '演示与影音',
          columns: 2,
          tiles: [makeTile('ppt.next', '下一页', { actionSummary: 'PageDown' })],
        },
      ],
      'presentation-main',
    )
    presetSnap.voiceBindingSummary = 'Win+H'

    const payload = {
      revision: 7,
      snapshot: presetSnap,
      behaviors: {
        'ppt.next': { click: [{ type: 'key', enabled: true, key: 'PageDown' }], doubleClick: [], longPress: [] },
        'mobile.voice': {
          click: [{ type: 'shortcut', enabled: true, keys: ['Win', 'H'] }],
          doubleClick: [],
          longPress: [],
        },
      },
    }

    const applied1 = await applyPresetPayloadToDeviceController(mockController, payload)
    const applied2 = await applyPresetPayloadToDeviceController(mockController, payload)
    assert.equal(applied1, true)
    assert.equal(applied2, false)
    assert.equal(updateCalls, 1)
    const updatedBehaviors = currentInst.profiles[0].behaviors
    assert.ok(Boolean(updatedBehaviors['ppt.next']), 'ppt.next must be synced into active profile behaviors')
    assert.ok(!('remote.esc' in updatedBehaviors), 'old remote.esc must be replaced cleanly by preset behaviors')
    assert.equal(
      currentInst.profiles[0].mobileDeck?.activePageId,
      'presentation-main',
      'presetSync must persist profile-scoped mobileDeck alongside behaviors',
    )
  } finally {
    resetRuntimeSupportPackages()
    resetSyncedPresetRevisionForTest()
  }
})

test('inline voice-dock zone renders mobile.voice in place with padHeight and avoids duplicate bottom key-voice', () => {
  const snap = makeBaseSnapshot(
    [
      {
        id: 'gesture-deck',
        name: '手势触控台',
        layout: 'remote',
        columns: 4,
        tiles: [
          makeTile('t.back', '删除', { colSpan: 2, actionSummary: 'Backspace' }),
          makeTile('t.enter', '回车', { colSpan: 2, actionSummary: 'Enter' }),
        ],
        zones: [
          { id: 'z-voice', kind: 'voice-dock', padHeight: 'tall', tileIds: [] },
          { id: 'z-actions', kind: 'bento-grid', columns: 4, tileIds: ['t.back', 't.enter'] },
        ],
      },
    ],
    'gesture-deck',
  )
  const svgText = synthesizeMobileDescriptorSvg(snap, 'gesture-deck')
  const voiceMatches = svgText.match(/id="key-voice"/g) ?? []
  assert.equal(voiceMatches.length, 1, 'must render exactly one #key-voice element')
  assert.ok(svgText.includes('height="62"'), 'tall voice-dock must use 62px SVG height')
  const pkg = buildDynamicMobileSupportPackage(snap, 'gesture-deck')
  assert.deepEqual(
    pkg.inputs.map(i => i.id),
    ['mobile.voice', 't.back', 't.enter'],
    'inline voice-dock placed above action tiles must order mobile.voice before them',
  )
  assert.ok(
    svgText.indexOf('id="key-voice"') < svgText.indexOf('data-ak-key="t.back"'),
    'inline voice-dock SVG group must appear before following action tiles',
  )
})

test('cached mobile deck hydrates dynamic support package synchronously before async IPC', () => {
  const store = new Map()
  const prevWindow = globalThis.window
  globalThis.window = {
    localStorage: {
      getItem: key => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: key => store.delete(key),
    },
  }
  try {
    resetRuntimeSupportPackages()
    const snap = makeBaseSnapshot(
      [
        {
          id: 'cached-gesture-console',
          name: '手势触控台',
          layout: 'remote',
          columns: 4,
          tiles: [makeTile('t.custom.enter', '回车', { colSpan: 2, actionSummary: 'Enter' })],
          zones: [
            { id: 'z-voice', kind: 'voice-dock', padHeight: 'standard', tileIds: [] },
            { id: 'z-grid', kind: 'bento-grid', columns: 4, tileIds: ['t.custom.enter'] },
          ],
        },
      ],
      'cached-gesture-console',
    )
    saveCachedMobileDeck({ revision: 9, snapshot: snap })
    assert.equal(loadCachedMobileDeck()?.revision, 9)

    const hydrated = hydrateDynamicMobileSupportPackageFromCache()
    assert.equal(hydrated?.snapshot.activePageId, 'cached-gesture-console')
    assert.deepEqual(
      packageFor('axonkeyMobile').inputs.map(i => i.id),
      ['mobile.voice', 't.custom.enter'],
    )
  } finally {
    resetRuntimeSupportPackages()
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
})

test('mobile.flip special key only appears when snapshot.rearFlipEnabled is true', () => {
  const baseSnap = makeBaseSnapshot(
    [
      {
        id: 'main',
        name: '快捷面板',
        layout: 'grid',
        columns: 2,
        tiles: [makeTile('tile.ok', '确认')],
      },
    ],
    'main',
  )

  const pkgDisabled = buildDynamicMobileSupportPackage(baseSnap, 'main')
  assert.deepEqual(
    pkgDisabled.inputs.map(i => i.id),
    ['tile.ok', 'mobile.voice'],
    'mobile.flip must be hidden when rearFlipEnabled is false/absent',
  )

  const flipSnap = { ...baseSnap, rearFlipEnabled: true }
  const svgText = synthesizeMobileDescriptorSvg(flipSnap, 'main')
  assert.ok(svgText.includes('id="key-flip"'), 'SVG must render #key-flip when rearFlipEnabled is true')
  assert.ok(svgText.includes('data-ak-key="mobile.flip"'), 'SVG must tag mobile.flip key')

  const pkgEnabled = buildDynamicMobileSupportPackage(flipSnap, 'main')
  assert.deepEqual(
    pkgEnabled.inputs.map(i => i.id),
    ['tile.ok', 'mobile.voice', 'mobile.flip'],
  )
  const flipInput = pkgEnabled.inputs.find(i => i.id === 'mobile.flip')
  assert.equal(flipInput?.label, '翻转')
  assert.equal(flipInput?.icon, 'flip')
})
