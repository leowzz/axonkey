import { Check, ChevronDown, FolderOpen, Keyboard, X } from 'lucide-react'
import { open } from '@tauri-apps/plugin-dialog'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import type { KeyboardEvent, ReactNode } from 'react'
import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  behaviorTypeLabels,
  isStandaloneModifierKey,
  keyDisplayName,
  keyGroupsForPlatform,
  shortcutModifiers,
} from '../../appConfig'
import type { MappingInput, Platform } from '../../appTypes'
import {
  type Behavior,
  type TriggerType,
  defaultCursorDistance,
  httpRequestMethods,
  maxCursorDistance,
  maxHttpBodyLength,
  normalizeApplicationPath,
  normalizeFilePath,
  normalizeHttpBody,
  normalizeHttpMethod,
  normalizeShellCommand,
  normalizeWebsiteUrl,
} from '../../behaviorModel'
import { SettingsHelp } from '../SettingsHelp'
import { useMappingDialogFocus } from '../useMappingDialogFocus'
import { ClipboardOverlayEditorFields } from './ClipboardOverlayFields'
import { formatHttpHeaderLines, parseHttpHeaderLines } from './httpHeaders'
import { QuickOverlayEditorFields } from './QuickOverlayFields'
import { mappingTriggerLabel, type QuickOverlayEditorContext } from './shared'

export type BehaviorEditDialogProps = {
  manageFocus?: boolean
  autoCapture?: boolean
  platform: Platform
  button: MappingInput<string>
  trigger: TriggerType
  behavior: Behavior
  capturing: boolean
  draft?: boolean
  inline?: boolean
  title?: string
  delayStep?: number
  children?: ReactNode
  headerActions?: ReactNode
  saveLabel?: string
  saveTone?: 'warning'
  actionChoices?: { label: string; options: { label: string; selected: boolean; behavior: Behavior }[] }
  quickOverlayContext?: QuickOverlayEditorContext
  onStartCapture: () => void
  onCancelCapture: () => void
  onCaptureKey: (behavior: Behavior, event: KeyboardEvent<HTMLElement>) => void
  onUpdate: (update: (behavior: Behavior) => Behavior) => void
  onClose: () => void
  onSave?: () => void
}

function shortcutModifierFamily(key: string) {
  return shortcutModifiers.find(
    modifier => key === modifier || key === `R${modifier}` || (modifier === 'Alt' && key === 'LAlt'),
  )
}

function ManualKeySelect({
  platform,
  value,
  onChange,
  label,
  includeModifiers = true,
}: {
  platform: Platform
  value: string
  onChange: (value: string) => void
  label: string
  includeModifiers?: boolean
}) {
  const platformGroups = keyGroupsForPlatform(platform)
  const groups = includeModifiers ? platformGroups : platformGroups.filter(group => group.label !== '单独修饰键')
  const knownValue = groups.some(group => group.options.some(option => option.value === value)) ? value : ''
  return (
    <div className="manual-key-select">
      <select value={value} aria-label={label} onChange={event => onChange(event.target.value)}>
        {value && !knownValue && <option value={value} disabled>{`当前：${keyDisplayName(value, platform)}`}</option>}
        <option value="">空</option>
        {groups.map(group => (
          <optgroup key={group.label} label={group.label}>
            {group.options.map(option => (
              <option key={`${group.label}-${option.value}`} value={option.value}>
                {option.label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      <span className="manual-key-select-icon" aria-hidden="true">
        <ChevronDown size={15} />
      </span>
    </div>
  )
}

export function BehaviorEditDialog({
  manageFocus = true,
  autoCapture = true,
  platform,
  button,
  trigger,
  behavior: savedBehavior,
  capturing,
  draft = false,
  inline = false,
  title,
  delayStep = 10,
  actionChoices,
  quickOverlayContext,
  children,
  headerActions,
  saveLabel = '保存',
  saveTone,
  onStartCapture,
  onCancelCapture,
  onCaptureKey,
  onUpdate,
  onClose,
  onSave,
}: BehaviorEditDialogProps) {
  const titleId = useId()
  const savedLaunchTarget =
    savedBehavior.type === 'openApp' || savedBehavior.type === 'openPath'
      ? savedBehavior.path
      : savedBehavior.type === 'openWebsite' || savedBehavior.type === 'httpRequest'
        ? savedBehavior.url
        : ''
  const savedCwdTarget = savedBehavior.type === 'runCommand' ? (savedBehavior.workingDirectory ?? '') : ''
  const savedHeadersText = savedBehavior.type === 'httpRequest' ? formatHttpHeaderLines(savedBehavior.headers) : ''
  const savedShortcutSignature =
    savedBehavior.type === 'key'
      ? `key:${savedBehavior.key}`
      : savedBehavior.type === 'shortcut'
        ? `shortcut:${savedBehavior.keys.join('+')}`
        : ''

  // Existing behaviors autosave; keep an incomplete manual selection local.
  const [emptyShortcut, setEmptyShortcut] = useState(false)
  const [launchTarget, setLaunchTarget] = useState(savedLaunchTarget)
  const [cwdTarget, setCwdTarget] = useState(savedCwdTarget)
  const [headersText, setHeadersText] = useState(savedHeadersText)
  const launchTargetRef = useRef(launchTarget)
  launchTargetRef.current = launchTarget
  const cwdTargetRef = useRef(cwdTarget)
  cwdTargetRef.current = cwdTarget
  const headersTextRef = useRef(headersText)
  headersTextRef.current = headersText
  const syncedIdentityRef = useRef({ id: savedBehavior.id, type: savedBehavior.type })

  useEffect(() => {
    const identityChanged =
      syncedIdentityRef.current.id !== savedBehavior.id || syncedIdentityRef.current.type !== savedBehavior.type
    syncedIdentityRef.current = { id: savedBehavior.id, type: savedBehavior.type }

    if (identityChanged) {
      setEmptyShortcut(false)
      setLaunchTarget(savedLaunchTarget)
      setCwdTarget(savedCwdTarget)
      setHeadersText(savedHeadersText)
      return
    }

    if (savedBehavior.type === 'key' || savedBehavior.type === 'shortcut') {
      setEmptyShortcut(false)
    }
    if (
      savedBehavior.type === 'openApp' ||
      savedBehavior.type === 'openPath' ||
      savedBehavior.type === 'openWebsite' ||
      savedBehavior.type === 'httpRequest'
    ) {
      const normalizer =
        savedBehavior.type === 'openPath'
          ? normalizeFilePath
          : savedBehavior.type === 'openApp'
            ? normalizeApplicationPath
            : normalizeWebsiteUrl
      const currentNormalized = normalizer(launchTargetRef.current) ?? ''
      if (currentNormalized !== savedLaunchTarget) setLaunchTarget(savedLaunchTarget)
    }
    if (savedBehavior.type === 'runCommand') {
      const trimmed = cwdTargetRef.current.trim()
      const currentNormalized = trimmed ? (normalizeFilePath(trimmed) ?? null) : ''
      if (currentNormalized !== savedCwdTarget) setCwdTarget(savedCwdTarget)
    }
    if (savedBehavior.type === 'httpRequest') {
      const parsed = parseHttpHeaderLines(headersTextRef.current)
      const currentNormalized = parsed.invalid ? null : formatHttpHeaderLines(parsed.headers)
      if (currentNormalized !== savedHeadersText) setHeadersText(savedHeadersText)
    }
  }, [
    savedBehavior.id,
    savedBehavior.type,
    savedCwdTarget,
    savedHeadersText,
    savedLaunchTarget,
    savedShortcutSignature,
  ])
  const [pickerError, setPickerError] = useState('')
  const [picking, setPicking] = useState(false)
  const [applicationDragOver, setApplicationDragOver] = useState(false)
  const dialogRef = useRef<HTMLElement>(null)
  const trapFocus = useMappingDialogFocus(dialogRef, manageFocus && !inline)
  useEffect(() => {
    if (inline || !autoCapture) return
    if (actionChoices || (savedBehavior.type !== 'key' && savedBehavior.type !== 'shortcut')) return
    onStartCapture()
    dialogRef.current?.querySelector<HTMLButtonElement>('.record-key-button')?.focus()
    // Start once per opened behavior; manual edits and capture cancellation
    // keep the same id and must not restart recording.
  }, [savedBehavior.id])
  const nativeRuntime = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
  const launchBehavior =
    savedBehavior.type === 'openApp' || savedBehavior.type === 'openPath' || savedBehavior.type === 'openWebsite'
  const normalizeTarget =
    savedBehavior.type === 'openPath'
      ? normalizeFilePath
      : savedBehavior.type === 'openApp'
        ? normalizeApplicationPath
        : normalizeWebsiteUrl
  const normalizedTarget = normalizeTarget(launchTarget)
  const updateLaunchTarget = (value: string) => {
    setLaunchTarget(value)
    setPickerError('')
    const target = normalizeTarget(value)
    // Keep incomplete edits local so existing mappings remain usable.
    if (target || draft)
      onUpdate(current =>
        current.type === 'openApp' || current.type === 'openPath'
          ? { ...current, path: target ?? '' }
          : current.type === 'openWebsite' || current.type === 'httpRequest'
            ? { ...current, url: target ?? '' }
            : current,
      )
  }
  const cwdTrimmed = cwdTarget.trim()
  const normalizedCwd = cwdTrimmed ? normalizeFilePath(cwdTrimmed) : undefined
  const cwdInvalid = Boolean(cwdTrimmed && !normalizedCwd)
  const updateWorkingDirectory = (value: string) => {
    setCwdTarget(value)
    setPickerError('')
    const trimmed = value.trim()
    const nextDir = trimmed ? normalizeFilePath(trimmed) : undefined
    if (trimmed && !nextDir) return
    onUpdate(current =>
      current.type === 'runCommand'
        ? { ...current, ...(nextDir ? { workingDirectory: nextDir } : { workingDirectory: undefined }) }
        : current,
    )
  }
  const parsedHeaders = parseHttpHeaderLines(headersText)
  const updateHeadersText = (value: string) => {
    setHeadersText(value)
    const parsed = parseHttpHeaderLines(value)
    if (parsed.invalid) return
    onUpdate(current =>
      current.type === 'httpRequest'
        ? { ...current, ...(parsed.headers ? { headers: parsed.headers } : { headers: undefined }) }
        : current,
    )
  }
  const updateLaunchTargetRef = useRef(updateLaunchTarget)
  updateLaunchTargetRef.current = updateLaunchTarget
  useEffect(() => {
    if (!nativeRuntime || (savedBehavior.type !== 'openApp' && savedBehavior.type !== 'openPath')) return
    let disposed = false
    let unlisten: (() => void) | undefined
    void getCurrentWebviewWindow()
      .onDragDropEvent(({ payload }) => {
        if (disposed) return
        if (payload.type === 'leave') {
          setApplicationDragOver(false)
          return
        }
        const rect = dialogRef.current?.getBoundingClientRect()
        const scale = window.devicePixelRatio || 1
        const x = payload.position.x / scale
        const y = payload.position.y / scale
        const inside = Boolean(rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom)
        setApplicationDragOver(payload.type !== 'drop' && inside)
        if (payload.type !== 'drop' || !inside) return
        if (payload.paths.length !== 1) {
          setPickerError('请一次拖入一个目标。')
          return
        }
        const path =
          savedBehavior.type === 'openPath'
            ? normalizeFilePath(payload.paths[0])
            : normalizeApplicationPath(payload.paths[0])
        if (!path) {
          setPickerError('不支持这个目标，请检查完整路径及文件类型。')
          return
        }
        updateLaunchTargetRef.current(path)
      })
      .then(stop => {
        if (disposed) stop()
        else unlisten = stop
      })
      .catch(error => {
        if (!disposed) setPickerError(`无法接收文件拖拽：${String(error)}`)
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [nativeRuntime, savedBehavior.type])
  const chooseApplication = async (directory = false) => {
    setPicking(true)
    setPickerError('')
    try {
      const path = await open({
        title:
          savedBehavior.type === 'runCommand'
            ? '选择工作目录'
            : savedBehavior.type === 'openPath'
              ? directory
                ? '选择文件夹'
                : '选择文件'
              : '选择应用',
        directory: savedBehavior.type === 'runCommand' ? true : directory,
        multiple: false,
        defaultPath:
          savedBehavior.type === 'runCommand'
            ? cwdTrimmed || undefined
            : platform === 'macos'
              ? '/Applications'
              : undefined,
        filters:
          savedBehavior.type === 'openPath' || savedBehavior.type === 'runCommand'
            ? undefined
            : [{ name: '应用', extensions: platform === 'macos' ? ['app'] : ['exe', 'com', 'lnk'] }],
      })
      if (typeof path === 'string') {
        if (savedBehavior.type === 'runCommand') updateWorkingDirectory(path)
        else updateLaunchTarget(path)
      }
    } catch (error) {
      setPickerError(`无法选择目标：${String(error)}`)
    } finally {
      setPicking(false)
    }
  }
  const behavior: Behavior = emptyShortcut
    ? { id: savedBehavior.id, enabled: savedBehavior.enabled, type: 'shortcut', keys: [] }
    : savedBehavior
  const captureValue =
    behavior.type === 'shortcut'
      ? behavior.keys.map(key => keyDisplayName(key, platform)).join(' + ')
      : behavior.type === 'key'
        ? keyDisplayName(behavior.key, platform)
        : ''
  const shortcutKeys = behavior.type === 'shortcut' ? behavior.keys : []
  const selectedShortcutModifiers = shortcutKeys.filter(key => shortcutModifierFamily(key))
  const shortcutBase =
    behavior.type === 'key' ? behavior.key : (shortcutKeys.find(key => !shortcutModifierFamily(key)) ?? '')
  const standaloneBase = isStandaloneModifierKey(shortcutBase)
  const setShortcut = (modifiers: string[], base: string) => {
    const selectedModifiers = isStandaloneModifierKey(base) ? [] : modifiers.filter(modifier => modifier !== base)
    if (!draft && selectedModifiers.length === 0 && !base) {
      setEmptyShortcut(true)
      return
    }
    setEmptyShortcut(false)
    onUpdate(current =>
      current.type === 'key' || current.type === 'shortcut'
        ? selectedModifiers.length > 0 || !base
          ? {
              id: current.id,
              enabled: current.enabled,
              type: 'shortcut',
              keys: base ? [...selectedModifiers, base] : selectedModifiers,
            }
          : { id: current.id, enabled: current.enabled, type: 'key', key: base }
        : current,
    )
  }
  const setModifier = (modifier: string, keys: string[]) => {
    onCancelCapture()
    setShortcut(
      shortcutModifiers.flatMap(family =>
        family === modifier ? keys : selectedShortcutModifiers.filter(key => shortcutModifierFamily(key) === family),
      ),
      shortcutBase,
    )
  }
  const commandValid =
    behavior.type === 'runCommand' ? Boolean(normalizeShellCommand(behavior.command)) && !cwdInvalid : true
  const httpBodyValid = behavior.type === 'httpRequest' ? normalizeHttpBody(behavior.body) !== null : true
  const httpValid =
    behavior.type === 'httpRequest'
      ? Boolean(normalizeHttpMethod(behavior.method) && normalizedTarget && !parsedHeaders.invalid && httpBodyValid)
      : true
  const canSave = launchBehavior
    ? Boolean(normalizedTarget)
    : behavior.type === 'key'
      ? Boolean(behavior.key)
      : behavior.type === 'shortcut'
        ? behavior.keys.length > 0
        : behavior.type === 'paste' || behavior.type === 'typeText' || behavior.type === 'copyText'
          ? Boolean(behavior.text.trim())
          : behavior.type === 'runCommand'
            ? commandValid
            : behavior.type === 'httpRequest'
              ? httpValid
              : behavior.type === 'quickOverlay'
                ? Boolean(behavior.profileId.trim())
                : behavior.type === 'clipboardOverlay'
                  ? true
                  : true
  const content = (
    <div
      className={inline ? 'behavior-inline-container' : 'behavior-dialog-backdrop'}
      role="presentation"
      onMouseDown={event => {
        if (!inline && event.target === event.currentTarget) onClose()
      }}
    >
      <section
        ref={dialogRef}
        className={`behavior-dialog behavior-edit-form${applicationDragOver ? ' application-drag-over' : ''}`}
        role={inline ? 'region' : 'dialog'}
        aria-modal={inline ? undefined : true}
        aria-labelledby={titleId}
        onKeyDownCapture={event => {
          if (!capturing) trapFocus(event)
          if (event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          if (capturing) onCancelCapture()
          else onClose()
        }}
        onKeyDown={event => {
          if (capturing) onCaptureKey(behavior, event)
        }}
      >
        <header className="behavior-dialog-head">
          <div>
            <span className="section-kicker">
              {button.label} · {mappingTriggerLabel(button, trigger)}
            </span>
            <h2 id={titleId}>{title ?? `${draft ? '添加' : '编辑'}${behaviorTypeLabels[behavior.type]}行为`}</h2>
          </div>
          <div className="behavior-dialog-head-actions">
            {headerActions}
            <button type="button" className="dialog-close" aria-label="关闭编辑" onClick={onClose}>
              <X size={17} />
            </button>
          </div>
        </header>
        <div className="behavior-dialog-body">
          {actionChoices ? (
            <div className="behavior-dialog-field">
              <span id={`${titleId}-behavior-action-choice-label`}>{actionChoices.label}</span>
              <div
                className="shortcut-modifiers"
                role="group"
                aria-labelledby={`${titleId}-behavior-action-choice-label`}
              >
                {actionChoices.options.map(option => (
                  <button
                    key={option.label}
                    type="button"
                    className={option.selected ? 'selected' : ''}
                    aria-pressed={option.selected}
                    onClick={() => onUpdate(() => option.behavior)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          ) : behavior.type === 'key' || behavior.type === 'shortcut' ? (
            <>
              <div className="behavior-key-capture-row">
                <div className="behavior-current-value">
                  <span>当前按键</span>
                  <strong>{captureValue || '未设置'}</strong>
                </div>
                <button
                  type="button"
                  autoFocus={(draft || inline) && capturing}
                  className={`record-key-button ${capturing ? 'capturing' : ''}`}
                  onClick={
                    capturing
                      ? onCancelCapture
                      : event => {
                          setEmptyShortcut(false)
                          event.currentTarget.focus()
                          onStartCapture()
                        }
                  }
                >
                  <Keyboard size={17} />
                  <strong>{capturing ? '按下目标按键…' : '开始录入'}</strong>
                </button>
              </div>
              <div className="behavior-manual-section">
                <div className={`shortcut-manual-builder ${standaloneBase ? 'standalone' : ''}`}>
                  <div className="behavior-field-title">
                    <strong>修饰键</strong>
                    <SettingsHelp id={`${titleId}-behavior-shortcut-modifiers-help`} label="修饰键">
                      修饰键与主按键组合发送，可同时选择左右侧。主按键留空时，仅发送选中的修饰键；主按键为单独修饰键时，其他修饰键不参与。
                    </SettingsHelp>
                  </div>
                  <div className="shortcut-modifiers">
                    {shortcutModifiers.map(modifier => {
                      const selected = selectedShortcutModifiers.some(key => shortcutModifierFamily(key) === modifier)
                      const rightKey = `R${modifier}`
                      const hasRight = selectedShortcutModifiers.includes(rightKey)
                      const hasLeft = selectedShortcutModifiers.some(
                        key => shortcutModifierFamily(key) === modifier && key !== rightKey,
                      )
                      return (
                        <div key={modifier} className="shortcut-modifier-choice">
                          <button
                            type="button"
                            disabled={standaloneBase}
                            className={selected ? 'selected' : ''}
                            aria-pressed={selected}
                            onClick={() => setModifier(modifier, selected ? [] : [modifier])}
                          >
                            {keyDisplayName(modifier, platform)}
                          </button>
                          <div className="manual-key-select modifier-side-select">
                            <select
                              aria-label={`${keyDisplayName(modifier, platform)} 左右侧`}
                              disabled={standaloneBase || !selected}
                              value={hasLeft && hasRight ? 'both' : hasRight ? 'right' : 'left'}
                              onChange={event =>
                                setModifier(
                                  modifier,
                                  event.target.value === 'both'
                                    ? [modifier, rightKey]
                                    : [event.target.value === 'right' ? rightKey : modifier],
                                )
                              }
                            >
                              <option value="left">左</option>
                              <option value="right">右</option>
                              <option value="both">左右同时</option>
                            </select>
                            <span className="manual-key-select-icon" aria-hidden="true">
                              <ChevronDown size={12} />
                            </span>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                  <span className="behavior-base-key-label">主按键</span>
                  <ManualKeySelect
                    platform={platform}
                    value={shortcutBase}
                    label="选择主按键或单独修饰键"
                    onChange={base => {
                      onCancelCapture()
                      setShortcut(isStandaloneModifierKey(base) ? [] : selectedShortcutModifiers, base)
                    }}
                  />
                </div>
              </div>
            </>
          ) : behavior.type === 'wheel' ? (
            <div className="behavior-dialog-field">
              <div className="behavior-launch-label">
                <span id={`${titleId}-behavior-wheel-direction-label`}>滚动方向</span>
                <SettingsHelp id={`${titleId}-behavior-wheel-help`} label="滚动方向">
                  {button.contextLabel
                    ? '每次触发发送一格滚轮事件。'
                    : '每次滚动一格。仅配置一个单击滚轮行为且未配置双击或长按时，按住连续滚动，松开停止。'}
                </SettingsHelp>
              </div>
              <div
                className="shortcut-modifiers"
                role="group"
                aria-labelledby={`${titleId}-behavior-wheel-direction-label`}
              >
                {(
                  [
                    ['up', '向上'],
                    ['down', '向下'],
                    ['left', '向左'],
                    ['right', '向右'],
                  ] as const
                ).map(([direction, label]) => (
                  <button
                    key={direction}
                    type="button"
                    className={behavior.direction === direction ? 'selected' : ''}
                    aria-pressed={behavior.direction === direction}
                    onClick={() =>
                      onUpdate(current => (current.type === 'wheel' ? { ...current, direction } : current))
                    }
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          ) : behavior.type === 'cursorMove' ? (
            <>
              <div className="settings-form-fields behavior-dialog-form">
                <div className="settings-form-row">
                  <div className="behavior-launch-label">
                    <span id={`${titleId}-behavior-cursor-direction-label`}>移动方向</span>
                    <SettingsHelp id={`${titleId}-behavior-cursor-direction-help`} label="移动方向">
                      从当前光标位置相对移动，不会跳到固定坐标。
                    </SettingsHelp>
                  </div>
                  <div className="settings-form-control">
                    <div
                      className="shortcut-modifiers"
                      role="group"
                      aria-labelledby={`${titleId}-behavior-cursor-direction-label`}
                    >
                      {(
                        [
                          ['up', '向上'],
                          ['down', '向下'],
                          ['left', '向左'],
                          ['right', '向右'],
                        ] as const
                      ).map(([direction, label]) => {
                        const selected = behavior.direction === direction
                        return (
                          <button
                            key={direction}
                            type="button"
                            className={selected ? 'selected' : ''}
                            aria-pressed={selected}
                            onClick={() =>
                              onUpdate(current => (current.type === 'cursorMove' ? { ...current, direction } : current))
                            }
                          >
                            {label}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                </div>
                <div className="settings-form-row">
                  <div className="behavior-launch-label">
                    <label htmlFor={`${titleId}-behavior-cursor-distance`}>移动距离</label>
                    <SettingsHelp id={`${titleId}-behavior-cursor-distance-help`} label="移动距离">
                      {button.contextLabel
                        ? `每次触发移动指定像素。范围 1–${maxCursorDistance}，默认 ${defaultCursorDistance}。`
                        : `每次移动的像素数量。范围 1–${maxCursorDistance}，默认 ${defaultCursorDistance}。仅配置一个单击光标移动行为且未配置双击或长按时，按住连续移动，松开停止。`}
                    </SettingsHelp>
                  </div>
                  <div className="settings-form-control">
                    <input
                      id={`${titleId}-behavior-cursor-distance`}
                      className="settings-number"
                      type="number"
                      min="1"
                      max={maxCursorDistance}
                      step="1"
                      value={behavior.distance}
                      onChange={event =>
                        onUpdate(current =>
                          current.type === 'cursorMove'
                            ? {
                                ...current,
                                distance: Math.max(
                                  1,
                                  Math.min(maxCursorDistance, Math.round(Number(event.target.value)) || 1),
                                ),
                              }
                            : current,
                        )
                      }
                    />
                    <span>像素</span>
                  </div>
                </div>
              </div>
            </>
          ) : behavior.type === 'switchProfile' ? (
            <div className="settings-form-fields behavior-dialog-form">
              <div className="settings-form-row">
                <span className="settings-form-label" id={`${titleId}-behavior-profile-direction-label`}>
                  切换到
                </span>
                <div className="settings-form-control">
                  <div
                    className="shortcut-modifiers"
                    role="group"
                    aria-labelledby={`${titleId}-behavior-profile-direction-label`}
                  >
                    {(
                      [
                        ['previous', '上一个'],
                        ['next', '下一个'],
                      ] as const
                    ).map(([direction, label]) => (
                      <button
                        key={direction}
                        type="button"
                        className={behavior.direction === direction ? 'selected' : ''}
                        aria-pressed={behavior.direction === direction}
                        onClick={() =>
                          onUpdate(current => (current.type === 'switchProfile' ? { ...current, direction } : current))
                        }
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              <div className="settings-form-row">
                <span className="settings-form-label">循环切换</span>
                <div className="settings-form-control">
                  <label className="settings-checkbox">
                    <input
                      type="checkbox"
                      checked={behavior.wrap}
                      onChange={event =>
                        onUpdate(current =>
                          current.type === 'switchProfile' ? { ...current, wrap: event.target.checked } : current,
                        )
                      }
                    />
                    到边缘自动循环
                  </label>
                </div>
              </div>
            </div>
          ) : behavior.type === 'quickOverlay' ? (
            <QuickOverlayEditorFields
              profileId={behavior.profileId}
              triggerInputId={button.id}
              context={quickOverlayContext}
              onSaveBeforeEdit={draft ? onSave : undefined}
              onSelectProfile={nextProfileId =>
                onUpdate(current =>
                  current.type === 'quickOverlay' ? { ...current, profileId: nextProfileId } : current,
                )
              }
            />
          ) : behavior.type === 'clipboardOverlay' ? (
            <ClipboardOverlayEditorFields
              action={behavior.action}
              triggerInputId={button.id}
              context={quickOverlayContext}
              onSelectAction={nextAction =>
                onUpdate(current =>
                  current.type === 'clipboardOverlay' ? { ...current, action: nextAction } : current,
                )
              }
            />
          ) : launchBehavior ? (
            <div className="behavior-dialog-field">
              <div className="behavior-launch-label">
                <label htmlFor={`${titleId}-behavior-launch-target`}>
                  {behavior.type === 'openPath' ? '路径' : behavior.type === 'openApp' ? '应用路径' : '网站地址'}
                </label>
                <SettingsHelp
                  id={`${titleId}-behavior-launch-help`}
                  label={
                    behavior.type === 'openPath'
                      ? '文件或文件夹路径'
                      : behavior.type === 'openApp'
                        ? '应用路径'
                        : '网站地址'
                  }
                >
                  {behavior.type === 'openPath'
                    ? '通过系统默认程序打开完整路径，可选择文件或文件夹，也可拖入编辑区。'
                    : behavior.type === 'openApp'
                      ? '可将应用或快捷方式拖入编辑区，也可选择应用或填写完整路径。Windows 支持 .exe、.com 和 .lnk；macOS 支持 .app。快捷方式保留自身的目标和启动参数。'
                      : '通过默认浏览器打开 HTTP 或 HTTPS 地址。未填写协议时使用 HTTPS。'}
                </SettingsHelp>
              </div>
              <div className="behavior-launch-row">
                <input
                  id={`${titleId}-behavior-launch-target`}
                  className="behavior-launch-input"
                  autoFocus={draft}
                  value={launchTarget}
                  placeholder={
                    behavior.type === 'openPath'
                      ? platform === 'macos'
                        ? '/Users/name/Documents'
                        : 'C:\\Users\\name\\Documents'
                      : behavior.type === 'openApp'
                        ? platform === 'macos'
                          ? '/Applications/Safari.app'
                          : 'C:\\Program Files\\App\\App.exe'
                        : 'https://example.com'
                  }
                  spellCheck={false}
                  aria-invalid={Boolean(launchTarget && !normalizedTarget)}
                  aria-describedby={launchTarget && !normalizedTarget ? `${titleId}-behavior-launch-error` : undefined}
                  onChange={event => updateLaunchTarget(event.target.value)}
                />
                {behavior.type === 'openPath' && (
                  <>
                    <button
                      type="button"
                      className="reset-button"
                      disabled={!nativeRuntime || picking}
                      onClick={() => void chooseApplication()}
                    >
                      选择文件
                    </button>
                    <button
                      type="button"
                      className="reset-button"
                      disabled={!nativeRuntime || picking}
                      onClick={() => void chooseApplication(true)}
                    >
                      选择文件夹
                    </button>
                  </>
                )}
                {behavior.type === 'openApp' && (
                  <button
                    type="button"
                    className="icon-button"
                    title={nativeRuntime ? '选择应用' : '选择应用仅在桌面应用中可用'}
                    aria-label="选择应用"
                    disabled={!nativeRuntime || picking}
                    onClick={() => void chooseApplication()}
                  >
                    <FolderOpen size={18} />
                  </button>
                )}
              </div>
              {launchTarget && !normalizedTarget && (
                <p id={`${titleId}-behavior-launch-error`} className="behavior-launch-error" role="alert">
                  {behavior.type === 'openPath'
                    ? '请填写文件或文件夹的完整路径。'
                    : behavior.type === 'openApp'
                      ? '请填写应用的完整路径（.exe、.com、.lnk 或 .app）。'
                      : '请输入有效的 HTTP 或 HTTPS 网站地址。'}
                </p>
              )}
              {pickerError && (
                <p className="behavior-launch-error" role="alert">
                  {pickerError}
                </p>
              )}
            </div>
          ) : behavior.type === 'paste' || behavior.type === 'typeText' || behavior.type === 'copyText' ? (
            <>
              <div className="behavior-dialog-field">
                <label htmlFor={`${titleId}-behavior-paste-title`}>显示标题</label>
                <input
                  id={`${titleId}-behavior-paste-title`}
                  className="behavior-launch-input"
                  value={behavior.title ?? ''}
                  maxLength={40}
                  placeholder="可选，用于在快捷交互窗展示"
                  onChange={event =>
                    onUpdate(current => {
                      if (current.type !== 'paste' && current.type !== 'typeText' && current.type !== 'copyText')
                        return current
                      const title = event.target.value
                      return title ? { ...current, title } : { ...current, title: undefined }
                    })
                  }
                />
              </div>
              <div className="behavior-dialog-field">
                <div className="behavior-launch-label">
                  <label htmlFor={`${titleId}-behavior-paste-text`}>文本内容</label>
                  <SettingsHelp id={`${titleId}-behavior-text-help`} label="文本方式说明">
                    {behavior.type === 'typeText'
                      ? '通过系统模拟输入文字，不读取或修改剪贴板；目标应用须支持系统文字输入。'
                      : behavior.type === 'copyText'
                        ? '仅将文本写入系统剪贴板，不会发送粘贴快捷键；会覆盖当前剪贴板内容。'
                        : '将文本写入剪贴板，再发送粘贴快捷键；会替换当前剪贴板内容。'}
                  </SettingsHelp>
                </div>
                <textarea
                  id={`${titleId}-behavior-paste-text`}
                  className="behavior-paste-input"
                  autoFocus={draft}
                  value={behavior.text}
                  placeholder={behavior.type === 'copyText' ? '输入要写入剪贴板的文本' : '输入要发送的文本'}
                  onChange={event =>
                    onUpdate(current =>
                      current.type === 'paste' || current.type === 'typeText' || current.type === 'copyText'
                        ? { ...current, text: event.target.value }
                        : current,
                    )
                  }
                />
              </div>
            </>
          ) : behavior.type === 'runCommand' ? (
            <>
              <div className="behavior-dialog-field">
                <label htmlFor={`${titleId}-behavior-command-title`}>显示标题</label>
                <input
                  id={`${titleId}-behavior-command-title`}
                  className="behavior-launch-input"
                  value={behavior.title ?? ''}
                  maxLength={40}
                  placeholder="可选，用于在快捷交互窗和列表中展示"
                  onChange={event =>
                    onUpdate(current => {
                      if (current.type !== 'runCommand') return current
                      const nextTitle = event.target.value
                      return nextTitle ? { ...current, title: nextTitle } : { ...current, title: undefined }
                    })
                  }
                />
              </div>
              <div className="behavior-dialog-field">
                <div className="behavior-launch-label">
                  <label htmlFor={`${titleId}-behavior-command-input`}>执行命令</label>
                  <SettingsHelp id={`${titleId}-behavior-command-help`} label="执行命令说明">
                    {platform === 'macos'
                      ? '按下后在后台线程调用 /bin/zsh -lc 非阻塞执行，不阻塞按键响应。'
                      : '按下后在后台线程无窗口调用 PowerShell 非阻塞执行，不弹出终端黑框。'}
                  </SettingsHelp>
                </div>
                <textarea
                  id={`${titleId}-behavior-command-input`}
                  className="behavior-paste-input behavior-mono-input"
                  autoFocus={draft}
                  value={behavior.command}
                  maxLength={4096}
                  spellCheck={false}
                  placeholder={
                    platform === 'macos' ? '例如：open -a "Raycast" 或 curl -fsS ...' : '例如：Start-Process notepad'
                  }
                  aria-invalid={Boolean(behavior.command && !normalizeShellCommand(behavior.command))}
                  onChange={event =>
                    onUpdate(current =>
                      current.type === 'runCommand' ? { ...current, command: event.target.value } : current,
                    )
                  }
                />
              </div>
              <div className="behavior-dialog-field">
                <label htmlFor={`${titleId}-behavior-command-cwd`}>工作目录</label>
                <div className="behavior-launch-row">
                  <input
                    id={`${titleId}-behavior-command-cwd`}
                    className="behavior-launch-input"
                    value={cwdTarget}
                    placeholder={platform === 'macos' ? '可选，例如 /Users/name/project' : '可选，例如 C:\\Projects'}
                    spellCheck={false}
                    aria-invalid={cwdInvalid}
                    aria-describedby={cwdInvalid ? `${titleId}-behavior-command-cwd-error` : undefined}
                    onChange={event => updateWorkingDirectory(event.target.value)}
                  />
                  <button
                    type="button"
                    className="reset-button"
                    disabled={!nativeRuntime || picking}
                    onClick={() => void chooseApplication(true)}
                  >
                    选择目录
                  </button>
                </div>
                {cwdInvalid && (
                  <p id={`${titleId}-behavior-command-cwd-error`} className="behavior-launch-error" role="alert">
                    工作目录需填写有效的绝对路径，或留空使用默认目录。
                  </p>
                )}
              </div>
            </>
          ) : behavior.type === 'httpRequest' ? (
            <>
              <div className="behavior-dialog-field">
                <label htmlFor={`${titleId}-behavior-http-title`}>显示标题</label>
                <input
                  id={`${titleId}-behavior-http-title`}
                  className="behavior-launch-input"
                  value={behavior.title ?? ''}
                  maxLength={40}
                  placeholder="可选，例如：开灯 / 触发 Webhook"
                  onChange={event =>
                    onUpdate(current => {
                      if (current.type !== 'httpRequest') return current
                      const nextTitle = event.target.value
                      return nextTitle ? { ...current, title: nextTitle } : { ...current, title: undefined }
                    })
                  }
                />
              </div>
              <div className="behavior-dialog-field">
                <div className="behavior-launch-label">
                  <label htmlFor={`${titleId}-behavior-http-url`}>请求地址</label>
                  <SettingsHelp id={`${titleId}-behavior-http-help`} label="HTTP 请求说明">
                    在后台异步发送 HTTP/HTTPS 请求（10 秒超时），支持本机 Agent 服务（如 127.0.0.1）与局域网
                    Webhook，不阻塞按键响应。
                  </SettingsHelp>
                </div>
                <div className="behavior-http-row">
                  <select
                    aria-label="请求方法"
                    className="manual-key-select behavior-http-method"
                    value={behavior.method}
                    onChange={event => {
                      const method = normalizeHttpMethod(event.target.value)
                      if (!method) return
                      onUpdate(current => (current.type === 'httpRequest' ? { ...current, method } : current))
                    }}
                  >
                    {httpRequestMethods.map(method => (
                      <option key={method} value={method}>
                        {method}
                      </option>
                    ))}
                  </select>
                  <input
                    id={`${titleId}-behavior-http-url`}
                    className="behavior-launch-input"
                    autoFocus={draft}
                    value={launchTarget}
                    placeholder="http://127.0.0.1:8123/api/webhook"
                    spellCheck={false}
                    aria-invalid={Boolean(launchTarget && !normalizedTarget)}
                    aria-describedby={launchTarget && !normalizedTarget ? `${titleId}-behavior-http-error` : undefined}
                    onChange={event => updateLaunchTarget(event.target.value)}
                  />
                </div>
                {launchTarget && !normalizedTarget && (
                  <p id={`${titleId}-behavior-http-error`} className="behavior-launch-error" role="alert">
                    请输入有效的 HTTP 或 HTTPS 地址（不支持内嵌用户名密码）。
                  </p>
                )}
              </div>
              <div className="behavior-dialog-field">
                <label htmlFor={`${titleId}-behavior-http-headers`}>请求头（可选）</label>
                <textarea
                  id={`${titleId}-behavior-http-headers`}
                  className="behavior-paste-input behavior-mono-input behavior-compact-textarea"
                  value={headersText}
                  spellCheck={false}
                  placeholder={'每行一条，格式 Name: Value\n例如 Content-Type: application/json'}
                  aria-invalid={parsedHeaders.invalid}
                  aria-describedby={parsedHeaders.invalid ? `${titleId}-behavior-http-headers-error` : undefined}
                  onChange={event => updateHeadersText(event.target.value)}
                />
                {parsedHeaders.invalid && (
                  <p id={`${titleId}-behavior-http-headers-error`} className="behavior-launch-error" role="alert">
                    请求头格式应为「名称: 值」（每行一条，最多 16 条且名称不可重复）。
                  </p>
                )}
              </div>
              {(behavior.method !== 'GET' || Boolean(behavior.body)) && (
                <div className="behavior-dialog-field">
                  <label htmlFor={`${titleId}-behavior-http-body`}>请求体（可选）</label>
                  <textarea
                    id={`${titleId}-behavior-http-body`}
                    className="behavior-paste-input behavior-mono-input behavior-compact-textarea"
                    value={behavior.body ?? ''}
                    maxLength={maxHttpBodyLength}
                    spellCheck={false}
                    placeholder='例如 {"action": "toggle"}'
                    onChange={event =>
                      onUpdate(current => {
                        if (current.type !== 'httpRequest') return current
                        const body = event.target.value
                        return body ? { ...current, body } : { ...current, body: undefined }
                      })
                    }
                  />
                </div>
              )}
            </>
          ) : behavior.type === 'delay' ? (
            <div className="behavior-dialog-field">
              <label htmlFor={`${titleId}-behavior-delay-ms`}>等待时间</label>
              <div className="behavior-delay-row">
                <input
                  id={`${titleId}-behavior-delay-ms`}
                  className="behavior-delay-input"
                  autoFocus={draft}
                  type="number"
                  min="0"
                  max="300000"
                  step={delayStep}
                  value={behavior.ms}
                  onChange={event =>
                    onUpdate(current =>
                      current.type === 'delay'
                        ? { ...current, ms: Math.max(0, Math.min(300000, Number(event.target.value) || 0)) }
                        : current,
                    )
                  }
                />
                <span>毫秒</span>
              </div>
            </div>
          ) : (
            <div className="behavior-dialog-field">这个行为不需要编辑。</div>
          )}
          {children}
        </div>
        {(!inline ||
          emptyShortcut ||
          (launchBehavior && !normalizedTarget) ||
          (behavior.type === 'runCommand' && !commandValid) ||
          (behavior.type === 'httpRequest' && !httpValid)) && (
          <footer className="behavior-dialog-actions">
            {((launchBehavior && !normalizedTarget) ||
              emptyShortcut ||
              (behavior.type === 'runCommand' && !commandValid) ||
              (behavior.type === 'httpRequest' && !httpValid) ||
              !draft) && (
              <span>
                <Check size={13} />{' '}
                {(launchBehavior && !normalizedTarget) ||
                (behavior.type === 'runCommand' && !commandValid) ||
                (behavior.type === 'httpRequest' && !httpValid)
                  ? '参数未完成，关闭保留原配置'
                  : emptyShortcut
                    ? '请选择至少一个按键，关闭保留原配置'
                    : '更改会自动保存'}
              </span>
            )}
            {draft ? (
              <div className="behavior-dialog-buttons">
                <button type="button" className="dialog-secondary" onClick={onClose}>
                  取消
                </button>
                <button
                  type="button"
                  className={`button ${saveTone ?? 'primary'}`}
                  disabled={!canSave}
                  onClick={onSave}
                >
                  {saveLabel}
                </button>
              </div>
            ) : !inline ? (
              <button type="button" className="button primary" onClick={onClose}>
                关闭
              </button>
            ) : null}
          </footer>
        )}
      </section>
    </div>
  )
  return manageFocus && !inline ? createPortal(content, document.body) : content
}
