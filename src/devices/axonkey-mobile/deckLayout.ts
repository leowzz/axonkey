import type { Behavior, TriggerBehaviors } from '../../behaviorModel.ts'
import type {
  DeckSnapshot,
  DeckZoneKind,
  EmbeddedPadHeight,
  EmbeddedPointerMode,
  MobileDeckPage,
  MobileDeckZone,
  MobileTile,
  PageLayout,
  TileAccent,
  TileMode,
} from './dynamicSvg.ts'

export interface MobileDeckLayout {
  activePageId: string
  trackpadSplit?: number
  pointerSensitivity?: number
  scrollSensitivity?: number
  pages: MobileDeckPage[]
}

const MAX_PAGES = 8
const MAX_TILES_PER_PAGE = 32
const MAX_ZONES_PER_PAGE = 6
const ICON_TOKEN_PATTERN = /^[a-z0-9-]{1,32}$/
const VOICE_KEY_ID = 'mobile.voice'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function clampSpan(value: unknown): 1 | 2 {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1
  return Math.round(value) >= 2 ? 2 : 1
}

function stripDerivedTile(tile: MobileTile): MobileTile {
  const subtitle = typeof tile.subtitle === 'string' ? tile.subtitle.trim().slice(0, 24) : ''
  return {
    id: tile.id.trim(),
    label: tile.label.trim().slice(0, 24),
    ...(subtitle ? { subtitle } : {}),
    icon: tile.icon,
    accent: tile.accent,
    colSpan: clampSpan(tile.colSpan),
    rowSpan: clampSpan(tile.rowSpan),
    mode: tile.mode || 'gesture',
  }
}

function normalizeZone(zone: MobileDeckZone): MobileDeckZone {
  const tileIds = zone.kind === 'voice-dock' ? [] : zone.tileIds.map(id => id.trim())
  return {
    id: zone.id.trim(),
    kind: zone.kind,
    ...(zone.columns !== undefined ? { columns: zone.columns } : {}),
    ...(zone.pointerMode !== undefined ? { pointerMode: zone.pointerMode } : {}),
    ...(zone.padHeight !== undefined ? { padHeight: zone.padHeight } : {}),
    ...(zone.showButtons !== undefined ? { showButtons: zone.showButtons } : {}),
    tileIds,
  }
}

function stripDerivedPage(page: MobileDeckPage): MobileDeckPage {
  const zones = Array.isArray(page.zones) && page.zones.length > 0 ? page.zones.map(normalizeZone) : undefined
  return {
    id: page.id.trim(),
    name: page.name.trim(),
    layout: page.layout ?? 'grid',
    columns: page.columns,
    tiles: page.tiles.map(stripDerivedTile),
    ...(zones ? { zones } : {}),
  }
}

/** Strips derived silkscreen fields (`actionSummary`, `hasDoubleClick`, `hasLongPress`, `voiceBindingSummary`). */
export function extractMobileDeckLayout(source: DeckSnapshot | MobileDeckLayout): MobileDeckLayout {
  return {
    activePageId: source.activePageId.trim(),
    ...(typeof source.trackpadSplit === 'number' && Number.isFinite(source.trackpadSplit)
      ? { trackpadSplit: source.trackpadSplit }
      : {}),
    ...(typeof source.pointerSensitivity === 'number' && Number.isFinite(source.pointerSensitivity)
      ? { pointerSensitivity: source.pointerSensitivity }
      : {}),
    ...(typeof source.scrollSensitivity === 'number' && Number.isFinite(source.scrollSensitivity)
      ? { scrollSensitivity: source.scrollSensitivity }
      : {}),
    pages: source.pages.map(stripDerivedPage),
  }
}

export function parseMobileDeckLayout(value: unknown): MobileDeckLayout {
  if (!isPlainObject(value)) {
    throw new Error('配置文件中的移动端组件布局数据结构不正确')
  }
  const trackpadSplit = value.trackpadSplit
  if (
    trackpadSplit !== undefined &&
    (typeof trackpadSplit !== 'number' || !Number.isFinite(trackpadSplit) || trackpadSplit < 0 || trackpadSplit > 1)
  ) {
    throw new Error('移动端组件布局中的触控板占比超出支持范围')
  }
  const pointerSensitivity = value.pointerSensitivity
  if (
    pointerSensitivity !== undefined &&
    (typeof pointerSensitivity !== 'number' ||
      !Number.isFinite(pointerSensitivity) ||
      pointerSensitivity < 0.2 ||
      pointerSensitivity > 5.0)
  ) {
    throw new Error('移动端组件布局中的指针灵敏度超出支持范围')
  }
  const scrollSensitivity = value.scrollSensitivity
  if (
    scrollSensitivity !== undefined &&
    (typeof scrollSensitivity !== 'number' ||
      !Number.isFinite(scrollSensitivity) ||
      scrollSensitivity < 0.2 ||
      scrollSensitivity > 5.0)
  ) {
    throw new Error('移动端组件布局中的滚动灵敏度超出支持范围')
  }
  if (!Array.isArray(value.pages) || value.pages.length === 0 || value.pages.length > MAX_PAGES) {
    throw new Error(`移动端组件布局页面数量必须在 1-${MAX_PAGES} 之间`)
  }

  const pages: MobileDeckPage[] = value.pages.map(rawPage => {
    if (!isPlainObject(rawPage)) {
      throw new Error('移动端组件布局中的页面数据不正确')
    }
    const id = typeof rawPage.id === 'string' ? rawPage.id.trim() : ''
    const name = typeof rawPage.name === 'string' ? rawPage.name.trim() : ''
    if (!id || !name) {
      throw new Error('移动端组件布局中的页面 ID 或名称不能为空')
    }
    const columns = rawPage.columns
    if (columns !== 2 && columns !== 3 && columns !== 4) {
      throw new Error('移动端组件布局页面列数仅支持 2、3、4')
    }
    const layout =
      rawPage.layout === undefined
        ? ('grid' as PageLayout)
        : typeof rawPage.layout === 'string' && rawPage.layout.trim()
          ? (rawPage.layout.trim() as PageLayout)
          : null
    if (!layout) {
      throw new Error('移动端组件布局中的页面版式不正确')
    }
    if (!Array.isArray(rawPage.tiles) || rawPage.tiles.length > MAX_TILES_PER_PAGE) {
      throw new Error(`移动端组件布局单页卡片数量不能超过 ${MAX_TILES_PER_PAGE}`)
    }
    const tiles: MobileTile[] = rawPage.tiles.map(rawTile => {
      if (!isPlainObject(rawTile)) {
        throw new Error('移动端组件布局中的卡片数据不正确')
      }
      const tileId = typeof rawTile.id === 'string' ? rawTile.id.trim() : ''
      const label = typeof rawTile.label === 'string' ? rawTile.label.trim().slice(0, 24) : ''
      if (!tileId || !label) {
        throw new Error('移动端组件布局中的卡片 ID 或标题不能为空')
      }
      const icon = typeof rawTile.icon === 'string' ? rawTile.icon : ''
      if (!ICON_TOKEN_PATTERN.test(icon)) {
        throw new Error(`移动端组件布局包含非法图标标识（${icon}）`)
      }
      const accent =
        typeof rawTile.accent === 'string' && rawTile.accent.trim() ? (rawTile.accent.trim() as TileAccent) : null
      if (!accent) {
        throw new Error('移动端组件布局中的卡片配色无效')
      }
      const mode =
        rawTile.mode === undefined
          ? ('gesture' as TileMode)
          : typeof rawTile.mode === 'string' && rawTile.mode.trim()
            ? (rawTile.mode.trim() as TileMode)
            : null
      if (!mode) {
        throw new Error('移动端组件布局中的卡片触发模式无效')
      }
      if (rawTile.subtitle !== undefined && rawTile.subtitle !== null && typeof rawTile.subtitle !== 'string') {
        throw new Error('移动端组件布局中的卡片副标题无效')
      }
      const subtitle = typeof rawTile.subtitle === 'string' ? rawTile.subtitle.trim().slice(0, 24) : ''
      return {
        id: tileId,
        label,
        ...(subtitle ? { subtitle } : {}),
        icon,
        accent,
        colSpan: clampSpan(rawTile.colSpan),
        rowSpan: clampSpan(rawTile.rowSpan),
        mode,
      }
    })

    const tileIdSet = new Set(tiles.map(t => t.id))
    let zones: MobileDeckZone[] | undefined
    if (rawPage.zones !== undefined) {
      if (!Array.isArray(rawPage.zones) || rawPage.zones.length > MAX_ZONES_PER_PAGE) {
        throw new Error(`移动端组件布局单页区块数量不能超过 ${MAX_ZONES_PER_PAGE}`)
      }
      if (rawPage.zones.length > 0) {
        zones = rawPage.zones.map(rawZone => {
          if (!isPlainObject(rawZone)) {
            throw new Error('移动端组件布局中的区块数据不正确')
          }
          const zoneId = typeof rawZone.id === 'string' ? rawZone.id.trim() : ''
          const kind =
            typeof rawZone.kind === 'string' && rawZone.kind.trim() ? (rawZone.kind.trim() as DeckZoneKind) : null
          if (!zoneId || !kind) {
            throw new Error('移动端组件布局中的区块 ID 或类型无效')
          }
          const zoneColumns = rawZone.columns
          if (zoneColumns !== undefined && zoneColumns !== 2 && zoneColumns !== 3 && zoneColumns !== 4) {
            throw new Error('移动端组件布局中的区块列数仅支持 2、3、4')
          }
          const pointerMode =
            rawZone.pointerMode === undefined
              ? undefined
              : typeof rawZone.pointerMode === 'string' && rawZone.pointerMode.trim()
                ? (rawZone.pointerMode.trim() as EmbeddedPointerMode)
                : null
          if (pointerMode === null) {
            throw new Error('移动端组件布局中的触控区模式无效')
          }
          const padHeight =
            rawZone.padHeight === undefined
              ? undefined
              : typeof rawZone.padHeight === 'string' && rawZone.padHeight.trim()
                ? (rawZone.padHeight.trim() as EmbeddedPadHeight)
                : null
          if (padHeight === null) {
            throw new Error('移动端组件布局中的触控区高度无效')
          }
          if (rawZone.showButtons !== undefined && typeof rawZone.showButtons !== 'boolean') {
            throw new Error('移动端组件布局中的触控区按钮开关无效')
          }
          if (rawZone.tileIds !== undefined && !Array.isArray(rawZone.tileIds)) {
            throw new Error('移动端组件布局中的区块卡片引用无效')
          }
          const rawTileIds = Array.isArray(rawZone.tileIds) ? rawZone.tileIds : []
          const tileIds: string[] = []
          for (const slot of rawTileIds) {
            if (typeof slot !== 'string') {
              throw new Error('移动端组件布局中的区块卡片引用无效')
            }
            tileIds.push(slot.trim())
          }
          const finalTileIds = kind === 'voice-dock' ? [] : tileIds
          if (kind === 'gesture-pad') {
            if (finalTileIds.length > 6) {
              throw new Error('手势触发垫最多支持 6 个手势槽位')
            }
            for (const slotId of finalTileIds) {
              if (slotId && !tileIdSet.has(slotId)) {
                throw new Error(`手势触发垫引用的卡片不存在（${slotId}）`)
              }
            }
          }
          return {
            id: zoneId,
            kind,
            ...(zoneColumns !== undefined ? { columns: zoneColumns } : {}),
            ...(pointerMode !== undefined ? { pointerMode } : {}),
            ...(padHeight !== undefined ? { padHeight } : {}),
            ...(rawZone.showButtons !== undefined ? { showButtons: rawZone.showButtons } : {}),
            tileIds: finalTileIds,
          }
        })
      }
    }

    return {
      id,
      name,
      layout,
      columns,
      tiles,
      ...(zones ? { zones } : {}),
    }
  })

  const activePageId = typeof value.activePageId === 'string' ? value.activePageId.trim() : ''
  if (!activePageId || !pages.some(page => page.id === activePageId)) {
    throw new Error('移动端组件布局中的当前页面不存在')
  }

  return {
    activePageId,
    ...(trackpadSplit !== undefined ? { trackpadSplit } : {}),
    ...(pointerSensitivity !== undefined ? { pointerSensitivity } : {}),
    ...(scrollSensitivity !== undefined ? { scrollSensitivity } : {}),
    pages,
  }
}

function summarizeVoiceBinding(triggers: TriggerBehaviors | undefined): string | null {
  if (!triggers) return null
  const seqs: Behavior[][] = [triggers.click ?? [], triggers.longPress ?? []]
  for (const seq of seqs) {
    const keys: string[] = []
    for (const item of seq) {
      if (!item?.enabled) continue
      if (item.type === 'key' && item.key.trim() && !keys.includes(item.key.trim())) {
        keys.push(item.key.trim())
      } else if (item.type === 'shortcut' && Array.isArray(item.keys)) {
        for (const k of item.keys) {
          if (k.trim() && !keys.includes(k.trim())) keys.push(k.trim())
        }
      }
    }
    if (keys.length > 0) return keys.join('+')
  }
  return null
}

/** Builds a renderable `DeckSnapshot` from a profile-scoped `MobileDeckLayout` and optional profile behaviors. */
export function buildDeckSnapshotFromLayout(
  layout: MobileDeckLayout,
  behaviors?: Record<string, TriggerBehaviors>,
  fallback?: DeckSnapshot | null,
): DeckSnapshot {
  const clean = extractMobileDeckLayout(layout)
  const pages: MobileDeckPage[] = clean.pages.map(page => ({
    ...page,
    tiles: page.tiles.map(tile => {
      const trig = behaviors?.[tile.id]
      return {
        ...tile,
        hasDoubleClick: Boolean(trig?.doubleClick?.some(b => b.enabled)),
        hasLongPress: Boolean(trig?.longPress?.some(b => b.enabled)),
      }
    }),
  }))
  return {
    version: fallback?.version ?? 1,
    activePageId: clean.activePageId,
    trackpadSplit: clean.trackpadSplit ?? fallback?.trackpadSplit ?? 0,
    pointerSensitivity: clean.pointerSensitivity ?? fallback?.pointerSensitivity ?? 1.4,
    scrollSensitivity: clean.scrollSensitivity ?? fallback?.scrollSensitivity ?? 1.0,
    doubleClickWindowMs: fallback?.doubleClickWindowMs ?? 300,
    longPressWindowMs: fallback?.longPressWindowMs ?? 600,
    voiceBindingSummary: behaviors
      ? summarizeVoiceBinding(behaviors[VOICE_KEY_ID])
      : (fallback?.voiceBindingSummary ?? null),
    ...(fallback?.rearFlipEnabled ? { rearFlipEnabled: true } : {}),
    pages,
  }
}

export function mobileDeckLayoutsEqual(
  left: MobileDeckLayout | undefined,
  right: MobileDeckLayout | undefined,
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  return JSON.stringify(extractMobileDeckLayout(left)) === JSON.stringify(extractMobileDeckLayout(right))
}

function makeTile(
  id: string,
  label: string,
  icon: string,
  accent: TileAccent,
  colSpan: 1 | 2 = 1,
  rowSpan: 1 | 2 = 1,
): MobileTile {
  return {
    id,
    label,
    icon,
    accent,
    colSpan,
    rowSpan,
    mode: 'gesture',
  }
}

function classicRemoteZones(): MobileDeckZone[] {
  return [
    {
      id: 'classic-top',
      kind: 'bento-grid',
      columns: 3,
      tileIds: ['remote.esc', 'remote.menu', 'remote.home'],
    },
    {
      id: 'classic-ring',
      kind: 'dpad-3x3',
      tileIds: ['', 'remote.up', '', 'remote.left', 'remote.ok', 'remote.right', '', 'remote.down', ''],
    },
    {
      id: 'classic-media',
      kind: 'bento-grid',
      columns: 4,
      tileIds: ['remote.back', 'remote.mute', 'remote.vol_down', 'remote.vol_up'],
    },
  ]
}

function classicRemotePage(): MobileDeckPage {
  return {
    id: 'classic-remote',
    name: '经典遥控器',
    layout: 'remote',
    columns: 3,
    tiles: [
      makeTile('remote.esc', 'Esc', 'power', 'rose'),
      makeTile('remote.menu', '菜单', 'menu', 'blue'),
      makeTile('remote.up', '上', 'arrow-up', 'slate'),
      makeTile('remote.down', '下', 'arrow-down', 'slate'),
      makeTile('remote.left', '左', 'arrow-left', 'slate'),
      makeTile('remote.right', '右', 'arrow-right', 'slate'),
      makeTile('remote.ok', '确定', 'enter', 'blue'),
      makeTile('remote.back', '返回', 'undo', 'slate'),
      makeTile('remote.home', '主页', 'home', 'slate'),
      makeTile('remote.vol_up', '音量+', 'volume-up', 'slate'),
      makeTile('remote.vol_down', '音量-', 'volume-down', 'slate'),
      makeTile('remote.mute', '静音', 'volume-mute', 'amber'),
    ],
    zones: classicRemoteZones(),
  }
}

function vibeCodingPage(name = '快捷面板'): MobileDeckPage {
  return {
    id: 'vibe-coding',
    name,
    layout: 'grid',
    columns: 3,
    tiles: [
      makeTile('tile.continue', '继续执行', 'play', 'emerald', 2),
      makeTile('tile.enter', '确认', 'enter', 'blue'),
      makeTile('tile.accept', '接受变更', 'check', 'emerald'),
      makeTile('tile.undo', '撤销', 'undo', 'amber'),
      makeTile('tile.esc', '中断', 'esc', 'rose'),
      makeTile('tile.copy', '复制', 'copy', 'slate'),
      makeTile('tile.paste', '粘贴', 'clipboard', 'slate'),
      makeTile('tile.terminal', '终端', 'terminal', 'violet'),
    ],
  }
}

/** Matches Rust `default_mobile_deck()` so freshly created Axonkey Mobile instances carry an explicit layout. */
export function createDefaultMobileDeckLayout(): MobileDeckLayout {
  return {
    activePageId: 'classic-remote',
    trackpadSplit: 0,
    pointerSensitivity: 1.4,
    scrollSensitivity: 1.0,
    pages: [classicRemotePage(), vibeCodingPage()],
  }
}

export function createMobilePresetDeckLayout(
  presetSlug: 'vibe-remote' | 'ai-coding' | 'media-reading' | 'presentation' | 'blank-canvas',
): MobileDeckLayout {
  switch (presetSlug) {
    case 'vibe-remote':
      return createDefaultMobileDeckLayout()
    case 'ai-coding':
      return {
        activePageId: 'vibe-coding',
        trackpadSplit: 0,
        pointerSensitivity: 1.4,
        scrollSensitivity: 1.0,
        pages: [vibeCodingPage('AI 编程副屏'), classicRemotePage()],
      }
    case 'media-reading':
      return {
        activePageId: 'classic-remote',
        trackpadSplit: 0,
        pointerSensitivity: 1.4,
        scrollSensitivity: 1.0,
        pages: [classicRemotePage()],
      }
    case 'presentation':
      return {
        activePageId: 'classic-remote',
        trackpadSplit: 0,
        pointerSensitivity: 1.4,
        scrollSensitivity: 1.0,
        pages: [classicRemotePage()],
      }
    case 'blank-canvas':
      return {
        activePageId: 'custom-canvas',
        trackpadSplit: 0,
        pointerSensitivity: 1.4,
        scrollSensitivity: 1.0,
        pages: [
          {
            id: 'custom-canvas',
            name: '自定义面板',
            layout: 'grid',
            columns: 2,
            tiles: [
              makeTile('custom.1', '自定义 1', 'sparkles', 'slate'),
              makeTile('custom.2', '自定义 2', 'command', 'slate'),
              makeTile('custom.3', '自定义 3', 'zap', 'slate'),
              makeTile('custom.4', '自定义 4', 'layout', 'slate'),
            ],
          },
        ],
      }
  }
}
