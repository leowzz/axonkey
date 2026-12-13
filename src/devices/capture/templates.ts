import type { RemoteButton } from '../../appTypes.ts'
import { bundledSupportPackages, deriveDeviceKindFromId, isBuiltinDeviceKind } from '../integration/model.ts'

export type TemplateKeyIcon = RemoteButton['icon']

export type DeviceTemplateMetadata = {
  deviceId?: string
  displayName?: string
  vendor?: string
  model?: string
  suffix?: string
  existingKinds?: Iterable<string>
}

export type RemoteTemplateVariant = 'compact-12' | 'standard-18' | 'full-28'
export type KeypadTemplatePreset = '2x2' | '3x2' | '3x3' | '4x3' | 'custom'
export type CustomGridShape = 'rounded' | 'circle'
export type CustomGridOrientation = 'auto' | 'portrait' | 'landscape'

export type DeviceTemplateConfig =
  | {
      kind: 'remote'
      variant: RemoteTemplateVariant
    }
  | {
      kind: 'keypad'
      preset: KeypadTemplatePreset
      rows?: number
      cols?: number
    }
  | {
      kind: 'knob-pad'
      knobCount: 1 | 2 | 3
      buttonCount?: number
    }
  | {
      kind: 'foot-pedal'
      pedalCount: 1 | 2 | 3
    }
  | {
      kind: 'custom-grid'
      rows: number
      cols: number
      shape?: CustomGridShape
      orientation?: CustomGridOrientation
    }

export type DynamicKeySpec = {
  id: string
  label: string
  short?: string
  icon?: TemplateKeyIcon
  shape?: CustomGridShape
}

export type DynamicDeviceSpec = {
  deviceId: string
  displayName: string
  vendor: string
  model: string
  columns?: number
  keys: DynamicKeySpec[]
}

export type GeneratedTemplateSvg = {
  deviceId: string
  kind: string
  displayName: string
  vendor: string
  model: string
  svgContent: string
  keyCount: number
}

export type CloneBuiltinSvgOptions = DeviceTemplateMetadata & {
  rewriteInputIds?: boolean
}

type LayoutKeyItem = {
  id: string
  slug: string
  label: string
  short: string
  icon: TemplateKeyIcon
  anchorX: number
  anchorY: number
  regionPath: string
  artworkMarkup: string
}

const VALID_ICONS: ReadonlySet<TemplateKeyIcon> = new Set<TemplateKeyIcon>([
  'power',
  'locate',
  'mic',
  'up',
  'left',
  'center',
  'right',
  'down',
  'back',
  'volumeUp',
  'volumeDown',
  'home',
  'menu',
  'tv',
  'mute',
  'settings',
  'm',
  'number',
  'delete',
])

const KEYPAD_PRESET_DIMS: Readonly<Record<Exclude<KeypadTemplatePreset, 'custom'>, { rows: number; cols: number }>> = {
  '2x2': { rows: 2, cols: 2 },
  '3x2': { rows: 2, cols: 3 },
  '3x3': { rows: 3, cols: 3 },
  '4x3': { rows: 3, cols: 4 },
}

export function sanitizeTemplateSlug(raw: string, fallback = 'device'): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '')
  return normalized || fallback
}

function randomShortHex(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(2)
    crypto.getRandomValues(bytes)
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  }
  return Math.floor(Math.random() * 0x10000)
    .toString(16)
    .padStart(4, '0')
}

const BUILTIN_KINDS_LOWER: ReadonlySet<string> = new Set(bundledSupportPackages.map(pkg => pkg.kind.toLowerCase()))

export function isSafeCustomDeviceId(deviceId: string, existingKinds?: Iterable<string>): boolean {
  const trimmed = deviceId.trim()
  if (!trimmed) return false
  const trimmedLower = trimmed.toLowerCase()
  if (trimmedLower === 'mouse' || isBuiltinDeviceKind(trimmed) || BUILTIN_KINDS_LOWER.has(trimmedLower)) {
    return false
  }
  const derivedKind = deriveDeviceKindFromId(trimmed)
  if (
    !derivedKind ||
    derivedKind.toLowerCase() === 'mouse' ||
    isBuiltinDeviceKind(derivedKind) ||
    BUILTIN_KINDS_LOWER.has(derivedKind.toLowerCase())
  ) {
    return false
  }
  if (existingKinds) {
    for (const kind of existingKinds) {
      const normalized = kind.trim().toLowerCase()
      if (normalized && (normalized === derivedKind.toLowerCase() || normalized === trimmedLower)) {
        return false
      }
    }
  }
  return true
}

export function createUniqueCustomDeviceId(
  baseName: string,
  options?: { existingKinds?: Iterable<string>; suffix?: string },
): string {
  const slug = sanitizeTemplateSlug(baseName, 'device')
  const explicitSuffix = options?.suffix ? sanitizeTemplateSlug(options.suffix, '').slice(0, 8) : ''
  const existingSet = new Set<string>()
  if (options?.existingKinds) {
    for (const kind of options.existingKinds) {
      const trimmed = kind.trim()
      if (trimmed) existingSet.add(trimmed)
    }
  }

  for (let attempt = 0; attempt < 32; attempt++) {
    const suffix =
      attempt === 0 && explicitSuffix
        ? explicitSuffix
        : attempt === 0
          ? randomShortHex()
          : `${explicitSuffix || randomShortHex()}${attempt.toString(16)}`
    const candidate = `custom.${slug}-${suffix}`.slice(0, 64).replace(/-+$/g, '')
    if (isSafeCustomDeviceId(candidate, existingSet)) {
      return candidate
    }
  }
  return `custom.device-${Date.now().toString(16).slice(-6)}`
}

function resolveTemplateIdentity(
  defaultBaseName: string,
  defaultDisplayName: string,
  metadata?: DeviceTemplateMetadata,
): { deviceId: string; kind: string; displayName: string; vendor: string; model: string } {
  const displayName = metadata?.displayName?.trim() || defaultDisplayName
  const vendor = metadata?.vendor?.trim() || 'Custom'
  const model = metadata?.model?.trim() || displayName
  const requestedId = metadata?.deviceId?.trim()
  const deviceId =
    requestedId && isSafeCustomDeviceId(requestedId, metadata?.existingKinds)
      ? requestedId
      : createUniqueCustomDeviceId(requestedId || metadata?.model || metadata?.displayName || defaultBaseName, {
          existingKinds: metadata?.existingKinds,
          suffix: metadata?.suffix,
        })
  const kind = deriveDeviceKindFromId(deviceId) || 'customDevice'
  return { deviceId, kind, displayName, vendor, model }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function fmt(n: number): string {
  const rounded = Math.round(n * 100) / 100
  return Object.is(rounded, -0) ? '0' : String(rounded)
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

function safeIcon(icon: TemplateKeyIcon | string | undefined, fallback: TemplateKeyIcon = 'center'): TemplateKeyIcon {
  if (icon && VALID_ICONS.has(icon as TemplateKeyIcon)) {
    return icon as TemplateKeyIcon
  }
  return fallback
}

function deriveShortLabel(label: string, explicitShort?: string, fallback = '键'): string {
  const trimmedExplicit = explicitShort?.trim()
  if (trimmedExplicit) return trimmedExplicit.slice(0, 4)
  const trimmedLabel = label.trim()
  if (!trimmedLabel) return fallback
  return [...trimmedLabel].slice(0, 4).join('')
}

function roundedRectPath(x: number, y: number, w: number, h: number, r: number): string {
  const rr = Math.min(r, w / 2, h / 2)
  if (rr <= 0) {
    return `M ${fmt(x)} ${fmt(y)} H ${fmt(x + w)} V ${fmt(y + h)} H ${fmt(x)} Z`
  }
  return [
    `M ${fmt(x + rr)} ${fmt(y)}`,
    `H ${fmt(x + w - rr)}`,
    `A ${fmt(rr)} ${fmt(rr)} 0 0 1 ${fmt(x + w)} ${fmt(y + rr)}`,
    `V ${fmt(y + h - rr)}`,
    `A ${fmt(rr)} ${fmt(rr)} 0 0 1 ${fmt(x + w - rr)} ${fmt(y + h)}`,
    `H ${fmt(x + rr)}`,
    `A ${fmt(rr)} ${fmt(rr)} 0 0 1 ${fmt(x)} ${fmt(y + h - rr)}`,
    `V ${fmt(y + rr)}`,
    `A ${fmt(rr)} ${fmt(rr)} 0 0 1 ${fmt(x + rr)} ${fmt(y)}`,
    'Z',
  ].join(' ')
}

function circlePath(cx: number, cy: number, r: number): string {
  return `M ${fmt(cx - r)} ${fmt(cy)} A ${fmt(r)} ${fmt(r)} 0 1 0 ${fmt(cx + r)} ${fmt(cy)} A ${fmt(r)} ${fmt(r)} 0 1 0 ${fmt(cx - r)} ${fmt(cy)} Z`
}

function annularSectorPath(
  cx: number,
  cy: number,
  innerR: number,
  outerR: number,
  startDeg: number,
  endDeg: number,
): string {
  const toRad = (deg: number) => (deg * Math.PI) / 180
  const s = toRad(startDeg)
  const e = toRad(endDeg)
  const ox1 = cx + outerR * Math.cos(s)
  const oy1 = cy + outerR * Math.sin(s)
  const ox2 = cx + outerR * Math.cos(e)
  const oy2 = cy + outerR * Math.sin(e)
  const ix1 = cx + innerR * Math.cos(e)
  const iy1 = cy + innerR * Math.sin(e)
  const ix2 = cx + innerR * Math.cos(s)
  const iy2 = cy + innerR * Math.sin(s)
  const sweep = (((endDeg - startDeg) % 360) + 360) % 360
  const largeArc = sweep > 180 ? 1 : 0
  return [
    `M ${fmt(ox1)} ${fmt(oy1)}`,
    `A ${fmt(outerR)} ${fmt(outerR)} 0 ${largeArc} 1 ${fmt(ox2)} ${fmt(oy2)}`,
    `L ${fmt(ix1)} ${fmt(iy1)}`,
    `A ${fmt(innerR)} ${fmt(innerR)} 0 ${largeArc} 0 ${fmt(ix2)} ${fmt(iy2)}`,
    'Z',
  ].join(' ')
}

function renderKeyButtonArtwork(opts: {
  shape: 'rounded' | 'circle'
  x: number
  y: number
  w: number
  h: number
  r?: number
  label: string
  fontSize?: number
  accentFill?: string
  accentText?: string
}): string {
  const cx = opts.x + opts.w / 2
  const cy = opts.y + opts.h / 2
  const fontSize = opts.fontSize ?? Math.max(11, Math.min(18, Math.round(Math.min(opts.w, opts.h) * 0.28)))
  const fill = opts.accentFill ?? '#F8FAFC'
  const textFill = opts.accentText ?? '#1E293B'
  const labelText = escapeXml(opts.label)

  if (opts.shape === 'circle') {
    const radius = Math.min(opts.w, opts.h) / 2
    return [
      `<circle cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(radius)}" fill="${fill}" stroke="#CBD5E1" stroke-width="1.5"/>`,
      `<text x="${fmt(cx)}" y="${fmt(cy)}" fill="${textFill}" font-size="${fontSize}" font-weight="600" text-anchor="middle" dominant-baseline="central">${labelText}</text>`,
    ].join('')
  }
  const rx = opts.r ?? Math.min(12, Math.round(Math.min(opts.w, opts.h) * 0.2))
  return [
    `<rect x="${fmt(opts.x)}" y="${fmt(opts.y)}" width="${fmt(opts.w)}" height="${fmt(opts.h)}" rx="${fmt(rx)}" fill="${fill}" stroke="#CBD5E1" stroke-width="1.5"/>`,
    `<text x="${fmt(cx)}" y="${fmt(cy)}" fill="${textFill}" font-size="${fontSize}" font-weight="600" text-anchor="middle" dominant-baseline="central">${labelText}</text>`,
  ].join('')
}

function assembleDraftSvg(params: {
  deviceId: string
  displayName: string
  vendor: string
  model: string
  width: number
  height: number
  chassisMarkup: string
  keys: readonly LayoutKeyItem[]
  emptyPlaceholderMarkup?: string
}): string {
  const { deviceId, displayName, vendor, model, width, height, chassisMarkup, keys, emptyPlaceholderMarkup } = params

  const inputsXml =
    keys.length > 0
      ? keys
          .map(
            (item, index) =>
              `        <ak:input id="${escapeXml(item.id)}" label="${escapeXml(item.label)}" short="${escapeXml(item.short)}" icon="${escapeXml(item.icon)}" kind="button" target="#key-${escapeXml(item.slug)}" order="${index}" original="false" binding="pending"/>`,
          )
          .join('\n')
      : ''

  const artworkKeysXml = keys
    .map(
      item =>
        `    <g id="key-${escapeXml(item.slug)}" data-ak-key="${escapeXml(item.id)}" data-ak-role="input" aria-label="${escapeXml(item.label)}" tabindex="0" role="button">${item.artworkMarkup}</g>`,
    )
    .join('\n')

  const regionsXml = keys
    .map(
      item =>
        `    <path data-ak-region="${escapeXml(item.id)}" data-ak-anchor="${fmt(item.anchorX)} ${fmt(item.anchorY)}" d="${item.regionPath}"/>`,
    )
    .join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:ak="urn:axonkey:device:1" width="${fmt(width)}" height="${fmt(height)}" viewBox="0 0 ${fmt(width)} ${fmt(height)}" fill="none" font-family="system-ui, -apple-system, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif" data-ak-schema="axonkey.device/1" data-ak-device="${escapeXml(deviceId)}" data-ak-revision="1" data-ak-status="draft" data-ak-template="true">
  <title>${escapeXml(displayName)}</title>
  <metadata>
    <ak:device schema="axonkey.device/1" id="${escapeXml(deviceId)}" vendor="${escapeXml(vendor)}" model="${escapeXml(model)}" revision="1" display-name="${escapeXml(displayName)}" status="draft">
      <ak:inputs>${inputsXml ? `\n${inputsXml}\n      ` : ''}</ak:inputs>
    </ak:device>
  </metadata>
  <g id="front-view" data-ak-view="front">
    ${chassisMarkup}${emptyPlaceholderMarkup ? `\n    ${emptyPlaceholderMarkup}` : ''}${artworkKeysXml ? `\n${artworkKeysXml}` : ''}
  </g>
  <g data-ak-regions="true" fill="transparent" pointer-events="none">${regionsXml ? `\n${regionsXml}\n  ` : ''}</g>
</svg>
`
}

function buildRemoteTemplate(
  variant: RemoteTemplateVariant,
  identity: { deviceId: string; displayName: string; vendor: string; model: string },
): { svgContent: string; keyCount: number } {
  const { deviceId } = identity
  const width = 260
  const keys: LayoutKeyItem[] = []
  const addCircleKey = (
    slug: string,
    label: string,
    short: string,
    icon: TemplateKeyIcon,
    cx: number,
    cy: number,
    r: number,
    opts?: { accentFill?: string; accentText?: string; fontSize?: number },
  ) => {
    keys.push({
      id: `${deviceId}.${slug}`,
      slug,
      label,
      short,
      icon,
      anchorX: cx,
      anchorY: cy,
      regionPath: circlePath(cx, cy, r),
      artworkMarkup: renderKeyButtonArtwork({
        shape: 'circle',
        x: cx - r,
        y: cy - r,
        w: r * 2,
        h: r * 2,
        label: short,
        fontSize: opts?.fontSize ?? 13,
        accentFill: opts?.accentFill,
        accentText: opts?.accentText,
      }),
    })
  }
  const addRectKey = (
    slug: string,
    label: string,
    short: string,
    icon: TemplateKeyIcon,
    x: number,
    y: number,
    w: number,
    h: number,
    r = 12,
    fontSize = 13,
  ) => {
    keys.push({
      id: `${deviceId}.${slug}`,
      slug,
      label,
      short,
      icon,
      anchorX: x + w / 2,
      anchorY: y + h / 2,
      regionPath: roundedRectPath(x, y, w, h, r),
      artworkMarkup: renderKeyButtonArtwork({
        shape: 'rounded',
        x,
        y,
        w,
        h,
        r,
        label: short,
        fontSize,
      }),
    })
  }

  // Top utility row
  if (variant === 'compact-12') {
    addCircleKey('power', '电源', '电源', 'power', 76, 68, 22, { accentFill: '#FEE2E2', accentText: '#B91C1C' })
    addCircleKey('mute', '静音', '静音', 'mute', 184, 68, 22)
  } else {
    addCircleKey('power', '电源', '电源', 'power', 64, 66, 20, { accentFill: '#FEE2E2', accentText: '#B91C1C' })
    addCircleKey('tv', '信号源', '信号', 'tv', 130, 66, 20)
    addCircleKey('mute', '静音', '静音', 'mute', 196, 66, 20)
  }

  // D-Pad ring + center OK button
  const dpadCx = 130
  const dpadCy = variant === 'compact-12' ? 196 : 204
  const innerR = 32
  const outerR = 76
  const midR = (innerR + outerR) / 2
  const sectors: Array<{
    slug: string
    label: string
    short: string
    icon: TemplateKeyIcon
    startDeg: number
    endDeg: number
    midDeg: number
  }> = [
    { slug: 'up', label: '上', short: '▲', icon: 'up', startDeg: 228, endDeg: 312, midDeg: 270 },
    { slug: 'right', label: '右', short: '▶', icon: 'right', startDeg: 318, endDeg: 42, midDeg: 0 },
    { slug: 'down', label: '下', short: '▼', icon: 'down', startDeg: 48, endDeg: 132, midDeg: 90 },
    { slug: 'left', label: '左', short: '◀', icon: 'left', startDeg: 138, endDeg: 222, midDeg: 180 },
  ]
  for (const sector of sectors) {
    const rad = (sector.midDeg * Math.PI) / 180
    const ax = dpadCx + midR * Math.cos(rad)
    const ay = dpadCy + midR * Math.sin(rad)
    const d = annularSectorPath(dpadCx, dpadCy, innerR, outerR, sector.startDeg, sector.endDeg)
    keys.push({
      id: `${deviceId}.${sector.slug}`,
      slug: sector.slug,
      label: sector.label,
      short: sector.short,
      icon: sector.icon,
      anchorX: ax,
      anchorY: ay,
      regionPath: d,
      artworkMarkup: `<path d="${d}" fill="#F8FAFC" stroke="#CBD5E1" stroke-width="1.5"/><text x="${fmt(ax)}" y="${fmt(ay)}" fill="#334155" font-size="14" font-weight="700" text-anchor="middle" dominant-baseline="central">${escapeXml(sector.short)}</text>`,
    })
  }
  addCircleKey('confirm', '确认', 'OK', 'center', dpadCx, dpadCy, 27, {
    accentFill: '#EFF6FF',
    accentText: '#1D4ED8',
    fontSize: 15,
  })

  // Navigation row
  const navY = dpadCy + outerR + 36
  addCircleKey('back', '返回', '返回', 'back', 64, navY, 22)
  addCircleKey('home', '主页', '主页', 'home', 130, navY, 22)
  addCircleKey('menu', '菜单', '菜单', 'menu', 196, navY, 22)

  let bottomY = navY + 46

  if (variant === 'compact-12') {
    addRectKey('volume-up', '音量加', '音量+', 'volumeUp', 50, bottomY, 72, 44, 14, 13)
    addRectKey('volume-down', '音量减', '音量-', 'volumeDown', 138, bottomY, 72, 44, 14, 13)
    bottomY += 74
  } else {
    // Voice / Settings / Custom row
    const midY = bottomY + 18
    addCircleKey('voice', '语音', '语音', 'mic', 64, midY, 21, { accentFill: '#ECFDF5', accentText: '#047857' })
    addCircleKey('settings', '设置', '设置', 'settings', 130, midY, 21)
    addCircleKey('custom-m', '快捷', 'M', 'm', 196, midY, 21)

    // Dual rockers: Volume & Channel
    const rockerY = midY + 40
    addRectKey('volume-up', '音量加', '音量+', 'volumeUp', 48, rockerY, 74, 44, 14, 13)
    addRectKey('volume-down', '音量减', '音量-', 'volumeDown', 48, rockerY + 52, 74, 44, 14, 13)
    addRectKey('channel-up', '频道加', '频道+', 'up', 138, rockerY, 74, 44, 14, 13)
    addRectKey('channel-down', '频道减', '频道-', 'down', 138, rockerY + 52, 74, 44, 14, 13)
    bottomY = rockerY + 114
  }

  if (variant === 'full-28') {
    const padStartY = bottomY + 8
    const btnW = 54
    const btnH = 38
    const gapX = 12
    const gapY = 10
    const startX = (width - (btnW * 3 + gapX * 2)) / 2
    for (let digit = 1; digit <= 9; digit++) {
      const row = Math.floor((digit - 1) / 3)
      const col = (digit - 1) % 3
      addRectKey(
        `digit-${digit}`,
        `数字 ${digit}`,
        String(digit),
        'number',
        startX + col * (btnW + gapX),
        padStartY + row * (btnH + gapY),
        btnW,
        btnH,
        10,
        15,
      )
    }
    addRectKey(
      'digit-0',
      '数字 0',
      '0',
      'number',
      startX + (btnW + gapX),
      padStartY + 3 * (btnH + gapY),
      btnW,
      btnH,
      10,
      15,
    )
    bottomY = padStartY + 4 * (btnH + gapY) + 18
  }

  const height = Math.max(460, Math.round(bottomY + 26))
  const chassisMarkup = `<rect x="20" y="16" width="${width - 40}" height="${height - 32}" rx="42" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="2.5"/>`

  return {
    svgContent: assembleDraftSvg({
      ...identity,
      width,
      height,
      chassisMarkup,
      keys,
    }),
    keyCount: keys.length,
  }
}

function buildGridTemplate(
  params: {
    rows: number
    cols: number
    shape: CustomGridShape
    orientation: CustomGridOrientation
    labelPrefix: string
    slugPrefix: string
  },
  identity: { deviceId: string; displayName: string; vendor: string; model: string },
): { svgContent: string; keyCount: number } {
  const { rows, cols, shape, orientation, labelPrefix, slugPrefix } = params
  const { deviceId } = identity
  const baseCell = cols >= 6 || rows >= 6 ? 64 : 80
  const cellW = orientation === 'landscape' ? Math.round(baseCell * 1.15) : baseCell
  const cellH = orientation === 'portrait' ? Math.round(baseCell * 1.15) : baseCell
  const gap = 14
  const padX = 36
  const padY = 36
  const width = padX * 2 + cols * cellW + (cols - 1) * gap
  const height = padY * 2 + rows * cellH + (rows - 1) * gap

  const keys: LayoutKeyItem[] = []
  let index = 0
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      index += 1
      const slug = `${slugPrefix}${index}`
      const short = `${labelPrefix}${index}`
      const label = `按键 ${index}`
      const x = padX + c * (cellW + gap)
      const y = padY + r * (cellH + gap)
      const cx = x + cellW / 2
      const cy = y + cellH / 2
      const radius = Math.min(cellW, cellH) / 2
      const regionPath = shape === 'circle' ? circlePath(cx, cy, radius) : roundedRectPath(x, y, cellW, cellH, 14)
      keys.push({
        id: `${deviceId}.${slug}`,
        slug,
        label,
        short: deriveShortLabel(label, short),
        icon: 'center',
        anchorX: cx,
        anchorY: cy,
        regionPath,
        artworkMarkup: renderKeyButtonArtwork({
          shape,
          x,
          y,
          w: cellW,
          h: cellH,
          r: 14,
          label: short,
          fontSize: Math.max(12, Math.min(18, Math.round(Math.min(cellW, cellH) * 0.26))),
        }),
      })
    }
  }

  const chassisMarkup = `<rect x="14" y="14" width="${width - 28}" height="${height - 28}" rx="24" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="2.5"/>`
  return {
    svgContent: assembleDraftSvg({
      ...identity,
      width,
      height,
      chassisMarkup,
      keys,
    }),
    keyCount: keys.length,
  }
}

function buildKnobPadTemplate(
  knobCount: 1 | 2 | 3,
  buttonCount: number,
  identity: { deviceId: string; displayName: string; vendor: string; model: string },
): { svgContent: string; keyCount: number } {
  const { deviceId } = identity
  const outerR = 54
  const innerR = 24
  const knobGap = 34
  const padX = 40
  const padY = 38
  const knobAreaWidth = knobCount * (outerR * 2) + (knobCount - 1) * knobGap

  const btnCols = buttonCount > 0 ? Math.min(Math.max(knobCount * 2, 3), Math.min(buttonCount, 6)) : 0
  const btnRows = buttonCount > 0 ? Math.ceil(buttonCount / btnCols) : 0
  const btnW = 72
  const btnH = 62
  const btnGap = 14
  const btnAreaWidth = btnCols > 0 ? btnCols * btnW + (btnCols - 1) * btnGap : 0

  const innerWidth = Math.max(knobAreaWidth, btnAreaWidth, 220)
  const width = padX * 2 + innerWidth
  const knobCy = padY + outerR + 6
  const btnStartY = knobCy + outerR + 34
  const height = btnRows > 0 ? btnStartY + btnRows * btnH + (btnRows - 1) * btnGap + padY : knobCy + outerR + padY + 12

  const keys: LayoutKeyItem[] = []
  const knobStartX = (width - knobAreaWidth) / 2 + outerR

  for (let i = 0; i < knobCount; i++) {
    const n = i + 1
    const cx = knobStartX + i * (outerR * 2 + knobGap)
    const cy = knobCy
    const midR = (innerR + outerR) / 2
    const prefix = knobCount === 1 ? '旋钮' : `旋钮 ${n}`

    // Counter-clockwise left arc (100deg..260deg)
    const ccwPath = annularSectorPath(cx, cy, innerR, outerR, 100, 260)
    const ccwAx = cx - midR
    const ccwAy = cy
    keys.push({
      id: `${deviceId}.knob-${n}-ccw`,
      slug: `knob-${n}-ccw`,
      label: `${prefix}左旋`,
      short: '↺',
      icon: 'left',
      anchorX: ccwAx,
      anchorY: ccwAy,
      regionPath: ccwPath,
      artworkMarkup: `<path d="${ccwPath}" fill="#F8FAFC" stroke="#CBD5E1" stroke-width="1.5"/><text x="${fmt(ccwAx)}" y="${fmt(ccwAy)}" fill="#334155" font-size="16" font-weight="700" text-anchor="middle" dominant-baseline="central">↺</text>`,
    })

    // Clockwise right arc (-80deg..80deg)
    const cwPath = annularSectorPath(cx, cy, innerR, outerR, -80, 80)
    const cwAx = cx + midR
    const cwAy = cy
    keys.push({
      id: `${deviceId}.knob-${n}-cw`,
      slug: `knob-${n}-cw`,
      label: `${prefix}右旋`,
      short: '↻',
      icon: 'right',
      anchorX: cwAx,
      anchorY: cwAy,
      regionPath: cwPath,
      artworkMarkup: `<path d="${cwPath}" fill="#F8FAFC" stroke="#CBD5E1" stroke-width="1.5"/><text x="${fmt(cwAx)}" y="${fmt(cwAy)}" fill="#334155" font-size="16" font-weight="700" text-anchor="middle" dominant-baseline="central">↻</text>`,
    })

    // Center knob press
    const pressPath = circlePath(cx, cy, innerR - 2)
    keys.push({
      id: `${deviceId}.knob-${n}-press`,
      slug: `knob-${n}-press`,
      label: `${prefix}按压`,
      short: `K${n}`,
      icon: 'center',
      anchorX: cx,
      anchorY: cy,
      regionPath: pressPath,
      artworkMarkup: renderKeyButtonArtwork({
        shape: 'circle',
        x: cx - (innerR - 2),
        y: cy - (innerR - 2),
        w: (innerR - 2) * 2,
        h: (innerR - 2) * 2,
        label: knobCount === 1 ? '按压' : `旋${n}`,
        fontSize: 12,
        accentFill: '#EFF6FF',
        accentText: '#1D4ED8',
      }),
    })
  }

  if (buttonCount > 0) {
    const btnStartX = (width - btnAreaWidth) / 2
    for (let i = 0; i < buttonCount; i++) {
      const r = Math.floor(i / btnCols)
      const c = i % btnCols
      const x = btnStartX + c * (btnW + btnGap)
      const y = btnStartY + r * (btnH + btnGap)
      const idx = i + 1
      keys.push({
        id: `${deviceId}.btn-${idx}`,
        slug: `btn-${idx}`,
        label: `功能键 ${idx}`,
        short: `B${idx}`,
        icon: 'center',
        anchorX: x + btnW / 2,
        anchorY: y + btnH / 2,
        regionPath: roundedRectPath(x, y, btnW, btnH, 12),
        artworkMarkup: renderKeyButtonArtwork({
          shape: 'rounded',
          x,
          y,
          w: btnW,
          h: btnH,
          r: 12,
          label: `B${idx}`,
          fontSize: 15,
        }),
      })
    }
  }

  const chassisMarkup = `<rect x="14" y="14" width="${width - 28}" height="${height - 28}" rx="26" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="2.5"/>`
  return {
    svgContent: assembleDraftSvg({
      ...identity,
      width,
      height,
      chassisMarkup,
      keys,
    }),
    keyCount: keys.length,
  }
}

function buildFootPedalTemplate(
  pedalCount: 1 | 2 | 3,
  identity: { deviceId: string; displayName: string; vendor: string; model: string },
): { svgContent: string; keyCount: number } {
  const { deviceId } = identity
  const pedalW = 116
  const pedalH = 168
  const gap = 22
  const padX = 36
  const padY = 38
  const width = padX * 2 + pedalCount * pedalW + (pedalCount - 1) * gap
  const height = padY * 2 + pedalH

  const names =
    pedalCount === 1
      ? [{ slug: 'pedal', label: '脚踏板', short: '踏板' }]
      : pedalCount === 2
        ? [
            { slug: 'left', label: '左踏板', short: '左踏' },
            { slug: 'right', label: '右踏板', short: '右踏' },
          ]
        : [
            { slug: 'left', label: '左踏板', short: '左踏' },
            { slug: 'center', label: '中踏板', short: '中踏' },
            { slug: 'right', label: '右踏板', short: '右踏' },
          ]

  const keys: LayoutKeyItem[] = names.map((meta, i) => {
    const x = padX + i * (pedalW + gap)
    const y = padY
    const cx = x + pedalW / 2
    const cy = y + pedalH / 2
    const ridges = [0, 1, 2, 3]
      .map(
        step =>
          `<line x1="${fmt(x + 22)}" y1="${fmt(y + 34 + step * 14)}" x2="${fmt(x + pedalW - 22)}" y2="${fmt(y + 34 + step * 14)}" stroke="#CBD5E1" stroke-width="3" stroke-linecap="round"/>`,
      )
      .join('')
    const artworkMarkup = [
      `<rect x="${fmt(x)}" y="${fmt(y)}" width="${fmt(pedalW)}" height="${fmt(pedalH)}" rx="18" fill="#F8FAFC" stroke="#94A3B8" stroke-width="2"/>`,
      ridges,
      `<text x="${fmt(cx)}" y="${fmt(y + pedalH - 34)}" fill="#1E293B" font-size="16" font-weight="700" text-anchor="middle" dominant-baseline="central">${escapeXml(meta.short)}</text>`,
    ].join('')
    return {
      id: `${deviceId}.${meta.slug}`,
      slug: meta.slug,
      label: meta.label,
      short: meta.short,
      icon: 'center',
      anchorX: cx,
      anchorY: cy,
      regionPath: roundedRectPath(x, y, pedalW, pedalH, 18),
      artworkMarkup,
    }
  })

  const chassisMarkup = `<rect x="14" y="14" width="${width - 28}" height="${height - 28}" rx="24" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="2.5"/>`
  return {
    svgContent: assembleDraftSvg({
      ...identity,
      width,
      height,
      chassisMarkup,
      keys,
    }),
    keyCount: keys.length,
  }
}

export function generateTemplateSvg(
  config: DeviceTemplateConfig,
  metadata?: DeviceTemplateMetadata,
): GeneratedTemplateSvg {
  switch (config.kind) {
    case 'remote': {
      const labelMap: Record<RemoteTemplateVariant, string> = {
        'compact-12': '简约遥控器（12 键）',
        'standard-18': '标准遥控器（18 键）',
        'full-28': '全功能遥控器（28 键）',
      }
      const identity = resolveTemplateIdentity(`remote-${config.variant}`, labelMap[config.variant], metadata)
      const built = buildRemoteTemplate(config.variant, identity)
      return { ...identity, ...built }
    }
    case 'keypad': {
      const dims =
        config.preset === 'custom'
          ? {
              rows: clampInt(config.rows, 1, 8, 3),
              cols: clampInt(config.cols, 1, 8, 3),
            }
          : KEYPAD_PRESET_DIMS[config.preset]
      const identity = resolveTemplateIdentity(
        `keypad-${dims.cols}x${dims.rows}`,
        `宏小键盘（${dims.cols}×${dims.rows}）`,
        metadata,
      )
      const built = buildGridTemplate(
        {
          rows: dims.rows,
          cols: dims.cols,
          shape: 'rounded',
          orientation: 'auto',
          labelPrefix: 'K',
          slugPrefix: 'k',
        },
        identity,
      )
      return { ...identity, ...built }
    }
    case 'knob-pad': {
      const knobCount = clampInt(config.knobCount, 1, 3, 1) as 1 | 2 | 3
      const buttonCount = clampInt(config.buttonCount, 0, 12, knobCount * 2)
      const identity = resolveTemplateIdentity(
        `knob-pad-${knobCount}`,
        `旋钮控制盘（${knobCount} 旋钮${buttonCount > 0 ? ` + ${buttonCount} 键` : ''}）`,
        metadata,
      )
      const built = buildKnobPadTemplate(knobCount, buttonCount, identity)
      return { ...identity, ...built }
    }
    case 'foot-pedal': {
      const pedalCount = clampInt(config.pedalCount, 1, 3, 3) as 1 | 2 | 3
      const identity = resolveTemplateIdentity(
        `foot-pedal-${pedalCount}`,
        `USB 脚踏开关（${pedalCount} 踏板）`,
        metadata,
      )
      const built = buildFootPedalTemplate(pedalCount, identity)
      return { ...identity, ...built }
    }
    case 'custom-grid': {
      const rows = clampInt(config.rows, 1, 10, 3)
      const cols = clampInt(config.cols, 1, 10, 3)
      const shape: CustomGridShape = config.shape === 'circle' ? 'circle' : 'rounded'
      const orientation: CustomGridOrientation = config.orientation ?? 'auto'
      const identity = resolveTemplateIdentity(`grid-${cols}x${rows}`, `自定义设备（${cols}×${rows}）`, metadata)
      const built = buildGridTemplate(
        {
          rows,
          cols,
          shape,
          orientation,
          labelPrefix: 'B',
          slugPrefix: 'btn',
        },
        identity,
      )
      return { ...identity, ...built }
    }
  }
}

export function createDynamicDeviceSpec(
  metadata?: DeviceTemplateMetadata & { columns?: number; initialKeys?: readonly DynamicKeySpec[] },
): DynamicDeviceSpec {
  const identity = resolveTemplateIdentity('learn-device', '自定义新设备', metadata)
  return {
    deviceId: identity.deviceId,
    displayName: identity.displayName,
    vendor: identity.vendor,
    model: identity.model,
    ...(metadata?.columns ? { columns: clampInt(metadata.columns, 1, 8, 3) } : {}),
    keys: metadata?.initialKeys ? metadata.initialKeys.map(item => ({ ...item })) : [],
  }
}

export function addDynamicKey(
  spec: DynamicDeviceSpec,
  partial?: Partial<Omit<DynamicKeySpec, 'id'>> & { id?: string },
): { spec: DynamicDeviceSpec; added: DynamicKeySpec } {
  const existingIds = new Set(spec.keys.map(item => item.id))
  let seq = spec.keys.length + 1
  let keyId = partial?.id?.trim() || `${spec.deviceId}.btn-${seq}`
  while (existingIds.has(keyId)) {
    seq += 1
    keyId = `${spec.deviceId}.btn-${seq}`
  }
  const label = partial?.label?.trim() || `按键 ${seq}`
  const short = deriveShortLabel(label, partial?.short, `K${seq}`)
  const added: DynamicKeySpec = {
    id: keyId,
    label,
    short,
    icon: safeIcon(partial?.icon, 'center'),
    shape: partial?.shape === 'circle' ? 'circle' : 'rounded',
  }
  return {
    spec: {
      ...spec,
      keys: [...spec.keys, added],
    },
    added,
  }
}

export function updateDynamicKey(
  spec: DynamicDeviceSpec,
  keyId: string,
  patch: Partial<Omit<DynamicKeySpec, 'id'>>,
): DynamicDeviceSpec {
  return {
    ...spec,
    keys: spec.keys.map(item => {
      if (item.id !== keyId) return item
      const nextLabel = patch.label !== undefined ? patch.label.trim() || item.label : item.label
      const nextShort =
        patch.short !== undefined
          ? deriveShortLabel(nextLabel, patch.short)
          : patch.label !== undefined
            ? deriveShortLabel(nextLabel)
            : item.short
      return {
        ...item,
        label: nextLabel,
        short: nextShort,
        icon: patch.icon !== undefined ? safeIcon(patch.icon, item.icon ?? 'center') : item.icon,
        shape: patch.shape !== undefined ? (patch.shape === 'circle' ? 'circle' : 'rounded') : item.shape,
      }
    }),
  }
}

export function removeDynamicKey(spec: DynamicDeviceSpec, keyId: string): DynamicDeviceSpec {
  return {
    ...spec,
    keys: spec.keys.filter(item => item.id !== keyId),
  }
}

export function reorderDynamicKeys(spec: DynamicDeviceSpec, fromIndex: number, toIndex: number): DynamicDeviceSpec {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= spec.keys.length ||
    toIndex >= spec.keys.length ||
    fromIndex === toIndex
  ) {
    return spec
  }
  const nextKeys = [...spec.keys]
  const [moved] = nextKeys.splice(fromIndex, 1)
  nextKeys.splice(toIndex, 0, moved)
  return {
    ...spec,
    keys: nextKeys,
  }
}

export function buildDynamicDeviceSvg(spec: DynamicDeviceSpec): GeneratedTemplateSvg {
  const deviceId = spec.deviceId.trim() || createUniqueCustomDeviceId(spec.displayName || 'learn-device')
  const displayName = spec.displayName.trim() || '自定义新设备'
  const vendor = spec.vendor.trim() || 'Custom'
  const model = spec.model.trim() || displayName
  const kind = deriveDeviceKindFromId(deviceId) || 'customDevice'

  if (spec.keys.length === 0) {
    const width = 360
    const height = 220
    const chassisMarkup = `<rect x="16" y="16" width="${width - 32}" height="${height - 32}" rx="24" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="2" stroke-dasharray="6 6"/>`
    const emptyPlaceholderMarkup = `<text x="${width / 2}" y="${height / 2}" fill="#64748B" font-size="15" font-weight="500" text-anchor="middle" dominant-baseline="central">按下设备任意键即可自动创建键位</text>`
    return {
      deviceId,
      kind,
      displayName,
      vendor,
      model,
      svgContent: assembleDraftSvg({
        deviceId,
        displayName,
        vendor,
        model,
        width,
        height,
        chassisMarkup,
        keys: [],
        emptyPlaceholderMarkup,
      }),
      keyCount: 0,
    }
  }

  const autoCols = spec.keys.length <= 2 ? spec.keys.length : spec.keys.length <= 6 ? 3 : 4
  const cols = clampInt(spec.columns, 1, 8, autoCols)
  const rows = Math.ceil(spec.keys.length / cols)
  const cellW = 104
  const cellH = 74
  const gap = 14
  const padX = 32
  const padY = 32
  const width = padX * 2 + cols * cellW + (cols - 1) * gap
  const height = padY * 2 + rows * cellH + (rows - 1) * gap

  const usedSlugs = new Set<string>()
  const layoutKeys: LayoutKeyItem[] = spec.keys.map((item, idx) => {
    const r = Math.floor(idx / cols)
    const c = idx % cols
    const x = padX + c * (cellW + gap)
    const y = padY + r * (cellH + gap)
    const cx = x + cellW / 2
    const cy = y + cellH / 2
    const baseSlug = sanitizeTemplateSlug(item.id.split('.').pop() || item.id, `k${idx + 1}`)
    let slug = baseSlug
    let dup = 2
    while (usedSlugs.has(slug)) {
      slug = `${baseSlug}-${dup}`
      dup += 1
    }
    usedSlugs.add(slug)

    const short = deriveShortLabel(item.label, item.short, `K${idx + 1}`)
    const shape: CustomGridShape = item.shape === 'circle' ? 'circle' : 'rounded'
    const radius = Math.min(cellW, cellH) / 2
    const regionPath = shape === 'circle' ? circlePath(cx, cy, radius) : roundedRectPath(x, y, cellW, cellH, 14)

    return {
      id: item.id,
      slug,
      label: item.label,
      short,
      icon: safeIcon(item.icon, 'center'),
      anchorX: cx,
      anchorY: cy,
      regionPath,
      artworkMarkup: renderKeyButtonArtwork({
        shape,
        x,
        y,
        w: cellW,
        h: cellH,
        r: 14,
        label: short,
        fontSize: 15,
      }),
    }
  })

  const chassisMarkup = `<rect x="14" y="14" width="${width - 28}" height="${height - 28}" rx="24" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="2.5"/>`
  return {
    deviceId,
    kind,
    displayName,
    vendor,
    model,
    svgContent: assembleDraftSvg({
      deviceId,
      displayName,
      vendor,
      model,
      width,
      height,
      chassisMarkup,
      keys: layoutKeys,
    }),
    keyCount: layoutKeys.length,
  }
}

function readXmlAttr(tag: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = tag.match(new RegExp(`\\b${escaped}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, 'i'))
  return match ? match[2].trim() : null
}

function upsertXmlAttr(tag: string, name: string, value: string): string {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const escapedVal = escapeXml(value)
  const regex = new RegExp(`(\\b${escapedName}\\s*=\\s*)(["'])[\\s\\S]*?\\2`, 'i')
  if (regex.test(tag)) {
    return tag.replace(regex, (_full, prefix: string) => `${prefix}"${escapedVal}"`)
  }
  const closing = /\/\s*>$/.test(tag) ? '/>' : '>'
  return tag.replace(/\/?\s*>$/, () => ` ${name}="${escapedVal}"${closing}`)
}

function removeXmlAttr(tag: string, names: readonly string[]): string {
  let next = tag
  for (const name of names) {
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    next = next.replace(new RegExp(`\\s+${escapedName}\\s*=\\s*(["'])[\\s\\S]*?\\1`, 'gi'), '')
  }
  return next
}

export function cloneBuiltinSvgAsCustom(sourceSvg: string, options?: CloneBuiltinSvgOptions): GeneratedTemplateSvg {
  const trimmed = sourceSvg.trim()
  if (!trimmed || !/<svg\b/i.test(trimmed)) {
    throw new Error('源 SVG 内容无效，无法克隆模板')
  }

  const rootTag = trimmed.match(/<svg\b[^>]*>/i)?.[0] ?? ''
  const deviceTag = trimmed.match(/<ak:device\b[^>]*>/i)?.[0] ?? ''
  const origDeviceId = readXmlAttr(deviceTag, 'id') || readXmlAttr(rootTag, 'data-ak-device') || 'device'
  const origDisplayName = readXmlAttr(deviceTag, 'display-name') || readXmlAttr(deviceTag, 'model') || origDeviceId
  const origModel = readXmlAttr(deviceTag, 'model') || origDisplayName

  const identity = resolveTemplateIdentity(origDeviceId, `${origDisplayName}（自定义）`, {
    ...options,
    displayName: options?.displayName?.trim() || `${origDisplayName}（自定义）`,
    vendor: options?.vendor?.trim() || 'Custom',
    model: options?.model?.trim() || origModel,
  })

  let next = trimmed
  // Rewrite root <svg> metadata attributes
  next = next.replace(/<svg\b[^>]*>/i, tag => {
    let updated = upsertXmlAttr(tag, 'data-ak-schema', 'axonkey.device/1')
    updated = upsertXmlAttr(updated, 'data-ak-device', identity.deviceId)
    updated = upsertXmlAttr(updated, 'data-ak-revision', '1')
    updated = upsertXmlAttr(updated, 'data-ak-status', 'draft')
    return updated
  })

  // Rewrite <ak:device> metadata attributes
  next = next.replace(/<ak:device\b[^>]*>/i, tag => {
    let updated = upsertXmlAttr(tag, 'schema', 'axonkey.device/1')
    updated = upsertXmlAttr(updated, 'id', identity.deviceId)
    updated = upsertXmlAttr(updated, 'vendor', identity.vendor)
    updated = upsertXmlAttr(updated, 'model', identity.model)
    updated = upsertXmlAttr(updated, 'revision', '1')
    updated = upsertXmlAttr(updated, 'display-name', identity.displayName)
    updated = upsertXmlAttr(updated, 'status', 'draft')
    return updated
  })

  // Strip original device protocol identity, reports, and voice declarations
  next = next
    .replace(/<ak:identity\b[^>]*>[\s\S]*?<\/ak:identity>\s*/gi, '')
    .replace(/<ak:identity\b[^>]*\/>\s*/gi, '')
    .replace(/<ak:pending-identity\b[^>]*>[\s\S]*?<\/ak:pending-identity>\s*/gi, '')
    .replace(/<ak:pending-identity\b[^>]*\/>\s*/gi, '')
    .replace(/<ak:reports\b[^>]*>[\s\S]*?<\/ak:reports>\s*/gi, '')
    .replace(/<ak:reports\b[^>]*\/>\s*/gi, '')
    .replace(/<ak:voice\b[^>]*>[\s\S]*?<\/ak:voice>\s*/gi, '')
    .replace(/<ak:voice\b[^>]*\/>\s*/gi, '')

  const rewriteIds = options?.rewriteInputIds !== false
  const idMap = new Map<string, string>()
  const usedNewIds = new Set<string>()
  let keyCount = 0

  next = next.replace(/<ak:input\b[^>]*\/>|<ak:input\b[^>]*>[\s\S]*?<\/ak:input>/gi, block => {
    const openTag = block.match(/^<ak:input\b[^>]*>/i)?.[0] ?? ''
    const oldId = readXmlAttr(openTag, 'id')
    if (!oldId) return block
    keyCount += 1

    let newId = oldId
    if (rewriteIds) {
      const leaf = sanitizeTemplateSlug(oldId.split('.').pop() || oldId, `k${keyCount}`)
      newId = `${identity.deviceId}.${leaf}`
      let dup = 2
      while (usedNewIds.has(newId)) {
        newId = `${identity.deviceId}.${leaf}-${dup}`
        dup += 1
      }
      usedNewIds.add(newId)
      idMap.set(oldId, newId)
    }

    let cleaned = openTag.replace(/\/\s*>$/, '>')
    cleaned = removeXmlAttr(cleaned, [
      'legacy-key',
      'report',
      'page',
      'usage',
      'engine',
      'field',
      'offset',
      'bit',
      'width',
      'equals',
      'threshold',
      'release-threshold',
      'min',
      'max',
      'deadzone',
      'direction',
      'direction-map',
      'neutral',
    ])
    cleaned = upsertXmlAttr(cleaned, 'id', newId)
    cleaned = upsertXmlAttr(cleaned, 'binding', 'pending')
    cleaned = upsertXmlAttr(cleaned, 'original', 'false')
    const label = readXmlAttr(cleaned, 'label') || newId
    if (!readXmlAttr(cleaned, 'short')) {
      cleaned = upsertXmlAttr(cleaned, 'short', deriveShortLabel(label))
    }
    if (!readXmlAttr(cleaned, 'icon')) {
      cleaned = upsertXmlAttr(cleaned, 'icon', 'center')
    }
    return cleaned.replace(/>$/, '/>')
  })

  if (rewriteIds && idMap.size > 0) {
    next = next.replace(/(\bdata-ak-(?:key|region)\s*=\s*)(["'])([\s\S]*?)\2/gi, (full, prefix, quote, val) => {
      const mapped = idMap.get(val.trim())
      return mapped ? `${prefix}${quote}${escapeXml(mapped)}${quote}` : full
    })
  }

  return {
    ...identity,
    svgContent: next,
    keyCount,
  }
}
