import type { DragEvent } from 'react'
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Download,
  GripVertical,
  Link2,
  Play,
  Plus,
  RotateCcw,
  SkipForward,
  Sparkles,
  Trash2,
} from 'lucide-react'
import {
  HID_EVENT_DRAG_MIME,
  formatHexShort,
  formatReportIdHex,
  isInputDefined,
  type CaptureCollisionWarning,
  type CaptureDraftInputItem,
  type CaptureSessionStatus,
  type CapturedKeySample,
  type PairedHidEventItem,
  type ParsedCaptureDraft,
} from './model'
import type { DynamicDeviceSpec, TemplateKeyIcon } from './templates'

export type KeyFilter = 'all' | 'pending' | 'captured' | 'skipped'
export type StreamSubTab = 'events' | 'keys'

const DYNAMIC_ICON_OPTIONS: ReadonlyArray<{ value: TemplateKeyIcon; label: string }> = [
  { value: 'center', label: '通用' },
  { value: 'power', label: '电源' },
  { value: 'home', label: '主页' },
  { value: 'back', label: '返回' },
  { value: 'menu', label: '菜单' },
  { value: 'mic', label: '语音' },
  { value: 'mute', label: '静音' },
  { value: 'volumeUp', label: '音量+' },
  { value: 'volumeDown', label: '音量-' },
  { value: 'up', label: '上' },
  { value: 'down', label: '下' },
  { value: 'left', label: '左' },
  { value: 'right', label: '右' },
  { value: 'settings', label: '设置' },
  { value: 'tv', label: '信号' },
  { value: 'm', label: '快捷' },
  { value: 'number', label: '数字' },
  { value: 'delete', label: '删除' },
]

export type CaptureLearnPanelProps = {
  nativeRuntime: boolean
  draft: ParsedCaptureDraft | null
  sessionStatus: CaptureSessionStatus | null
  samples: ReadonlyMap<string, CapturedKeySample>
  skippedIds: ReadonlySet<string>
  selectedInputId: string | null
  armedWaiting: boolean
  autoAdvance: boolean
  onAutoAdvanceChange: (value: boolean) => void
  keyFilter: KeyFilter
  onKeyFilterChange: (value: KeyFilter) => void
  streamTab: StreamSubTab
  onStreamTabChange: (value: StreamSubTab) => void
  streamingReportIds: readonly number[]
  collisions: readonly CaptureCollisionWarning[]
  collisionIds: ReadonlySet<string>
  pairedHidEvents: readonly PairedHidEventItem[]
  rawFrameCount: number
  boundLabelsByEventSig: ReadonlyMap<string, string[]>
  draggingHidEventId: string | null
  dropKeyRowId: string | null
  onDropKeyRowIdChange: (id: string | null) => void
  lastCapturedInputId: string | null
  dynamicSpec: DynamicDeviceSpec | null
  onAddDynamicKey?: () => void
  onUpdateDynamicKey?: (keyId: string, patch: { label?: string; icon?: TemplateKeyIcon }) => void
  onRemoveDynamicKey?: (keyId: string) => void
  onReorderDynamicKey?: (fromIndex: number, toIndex: number) => void
  onArmKey: (inputId: string | null) => void
  onStartSequential: () => void
  onSkipCurrentKey: () => void
  onRecaptureCurrentKey: () => void
  onClearKey: (inputId: string, options?: { armAfter?: boolean; silent?: boolean }) => void
  onClearAllKeys: () => void
  onAssignHidEvent: (inputId: string, eventId: string) => void
  onEventDragStart: (event: DragEvent<HTMLElement>, item: PairedHidEventItem) => void
  onEventDragEnd: () => void
  onExportRawProbeJson: () => void
  onClearStream: () => void
  onSimulateKeyPress?: () => void
  onSimulateGyroNoise?: () => void
  onGoToTemplateStep: () => void
  onGoToVerifyStep: () => void
  onOpenDeviceDrawer: () => void
}

export function CaptureLearnPanel({
  nativeRuntime,
  draft,
  sessionStatus,
  samples,
  skippedIds,
  selectedInputId,
  armedWaiting,
  autoAdvance,
  onAutoAdvanceChange,
  keyFilter,
  onKeyFilterChange,
  streamTab,
  onStreamTabChange,
  streamingReportIds,
  collisions,
  collisionIds,
  pairedHidEvents,
  rawFrameCount,
  boundLabelsByEventSig,
  draggingHidEventId,
  dropKeyRowId,
  onDropKeyRowIdChange,
  lastCapturedInputId,
  dynamicSpec,
  onAddDynamicKey,
  onUpdateDynamicKey,
  onRemoveDynamicKey,
  onReorderDynamicKey,
  onArmKey,
  onStartSequential,
  onSkipCurrentKey,
  onRecaptureCurrentKey,
  onClearKey,
  onClearAllKeys,
  onAssignHidEvent,
  onEventDragStart,
  onEventDragEnd,
  onExportRawProbeJson,
  onClearStream,
  onSimulateKeyPress,
  onSimulateGyroNoise,
  onGoToTemplateStep,
  onGoToVerifyStep,
  onOpenDeviceDrawer,
}: CaptureLearnPanelProps) {
  const currentInput: CaptureDraftInputItem | null = draft?.inputs.find(item => item.id === selectedInputId) ?? null
  const currentInputDefined = Boolean(currentInput && isInputDefined(currentInput, samples))
  const totalCount = draft?.inputs.length ?? 0
  const adaptedCount = draft ? draft.inputs.filter(item => isInputDefined(item, samples)).length : 0
  const skippedCount = draft
    ? draft.inputs.filter(item => !isInputDefined(item, samples) && skippedIds.has(item.id)).length
    : 0

  const filteredInputs = draft
    ? draft.inputs.filter(item => {
        const defined = isInputDefined(item, samples)
        if (keyFilter === 'pending') return !defined && !skippedIds.has(item.id)
        if (keyFilter === 'captured') return defined
        if (keyFilter === 'skipped') return !defined && skippedIds.has(item.id)
        return true
      })
    : []

  const selectedDynamicIndex =
    dynamicSpec && selectedInputId ? dynamicSpec.keys.findIndex(k => k.id === selectedInputId) : -1
  const selectedDynamicKey = selectedDynamicIndex >= 0 && dynamicSpec ? dynamicSpec.keys[selectedDynamicIndex] : null

  return (
    <div className="capture-keys-step" aria-label="HID 事件流面板">
      {!nativeRuntime && (onSimulateKeyPress || onSimulateGyroNoise) && (
        <div className="capture-sim-bar" role="region" aria-label="浏览器预览模拟器">
          <span className="capture-sim-label">
            <Sparkles size={13} aria-hidden="true" />
            预览模拟
          </span>
          <div className="capture-sim-actions">
            {onSimulateKeyPress && (
              <button type="button" className="capture-tool-button" onClick={onSimulateKeyPress}>
                模拟按下按键
              </button>
            )}
            {onSimulateGyroNoise && (
              <button type="button" className="capture-tool-button" onClick={onSimulateGyroNoise}>
                <Activity size={12} aria-hidden="true" />
                模拟陀螺仪噪声 (0x6F)
              </button>
            )}
          </div>
        </div>
      )}

      <div
        className={`capture-prompt-card${armedWaiting && sessionStatus?.active ? ' is-armed' : ''}`}
        aria-live="polite"
      >
        {!draft && !dynamicSpec ? (
          <div className="capture-prompt-head">
            <strong className="capture-prompt-title">尚未选择外观模板或图稿</strong>
            <button type="button" className="capture-btn-secondary" onClick={onGoToTemplateStep}>
              去选模板
            </button>
          </div>
        ) : dynamicSpec && dynamicSpec.keys.length === 0 ? (
          <>
            <div className="capture-prompt-head">
              <strong className="capture-prompt-title">边按边建键：按下设备任意键自动创建</strong>
              <button type="button" className="capture-btn-secondary" onClick={onAddDynamicKey}>
                <Plus size={13} aria-hidden="true" />
                手动加一键
              </button>
            </div>
            <div className="capture-prompt-status-row">
              {sessionStatus?.active ? (
                <span className="capture-prompt-hint is-waiting">
                  保持设备静止约 0.5 秒后，短按并松开实体按键，画布将自动新增该键位…
                </span>
              ) : (
                <span className="capture-prompt-hint is-warn">
                  尚未连接采集会话，请先打开右侧设备树挂载或连接设备
                  <button type="button" className="capture-inline-link" onClick={onOpenDeviceDrawer}>
                    打开设备树
                  </button>
                </span>
              )}
            </div>
          </>
        ) : armedWaiting && currentInput ? (
          <>
            <div className="capture-prompt-head">
              <strong className="capture-prompt-title">请按下并松开【{currentInput.label}】</strong>
              <code className="capture-prompt-id">{currentInput.id}</code>
            </div>
            <div className="capture-prompt-status-row">
              {sessionStatus?.active ? (
                <span className="capture-prompt-hint is-waiting">
                  保持静止 0.5 秒后短按并松开；也可从下方事件流直接拖拽到左侧按键…
                </span>
              ) : (
                <span className="capture-prompt-hint is-warn">
                  尚未连接采集会话，请先在设备树挂载或连接设备
                  <button type="button" className="capture-inline-link" onClick={onOpenDeviceDrawer}>
                    打开设备树
                  </button>
                </span>
              )}
            </div>
            <div className="capture-prompt-controls">
              <button type="button" className="capture-btn-secondary" onClick={onSkipCurrentKey}>
                <SkipForward size={13} aria-hidden="true" />
                跳过（纯红外/无信号）
              </button>
              <button type="button" className="capture-btn-secondary" onClick={onRecaptureCurrentKey}>
                <RotateCcw size={13} aria-hidden="true" />
                重采
              </button>
              {currentInputDefined && (
                <button type="button" className="capture-btn-secondary" onClick={() => onClearKey(currentInput.id)}>
                  <Trash2 size={13} aria-hidden="true" />
                  清空该键
                </button>
              )}
              <button type="button" className="capture-btn-secondary" onClick={() => onArmKey(null)}>
                停止逐步
              </button>
              <label className="capture-inline-check capture-auto-advance">
                <input
                  type="checkbox"
                  checked={autoAdvance}
                  onChange={event => onAutoAdvanceChange(event.target.checked)}
                />
                <span>自动下一键</span>
              </label>
            </div>
          </>
        ) : (
          <>
            <div className="capture-prompt-head">
              <strong className="capture-prompt-title">
                {currentInput ? `当前按键：【${currentInput.label}】` : '点击左侧画布按键开始学习'}
              </strong>
              {currentInput && <code className="capture-prompt-id">{currentInput.id}</code>}
            </div>
            {currentInput && currentInputDefined && (
              <div className="capture-prompt-status-row">
                <span className="capture-prompt-hint is-done">
                  {samples.has(currentInput.id) ? (
                    <>
                      ↓ {formatHexShort(samples.get(currentInput.id)?.pressHex, 5)} / ↑{' '}
                      {formatHexShort(samples.get(currentInput.id)?.releaseHex, 5) || '—'}
                      {samples.get(currentInput.id)?.durationMs
                        ? ` · ${samples.get(currentInput.id)?.durationMs}ms`
                        : ''}
                    </>
                  ) : (
                    '已包含预设按键映射定义'
                  )}
                </span>
              </div>
            )}
            <div className="capture-prompt-controls">
              <button type="button" className="capture-btn-primary" onClick={onStartSequential}>
                开始逐步学习
              </button>
              {dynamicSpec && onAddDynamicKey && (
                <button type="button" className="capture-btn-secondary" onClick={onAddDynamicKey}>
                  <Plus size={13} aria-hidden="true" />
                  新增键位
                </button>
              )}
              {currentInput && currentInputDefined && (
                <>
                  <button type="button" className="capture-btn-secondary" onClick={onRecaptureCurrentKey}>
                    <RotateCcw size={13} aria-hidden="true" />
                    重采该键
                  </button>
                  <button type="button" className="capture-btn-secondary" onClick={() => onClearKey(currentInput.id)}>
                    <Trash2 size={13} aria-hidden="true" />
                    清空
                  </button>
                </>
              )}
              <label className="capture-inline-check capture-auto-advance">
                <input
                  type="checkbox"
                  checked={autoAdvance}
                  onChange={event => onAutoAdvanceChange(event.target.checked)}
                />
                <span>自动下一键</span>
              </label>
            </div>
          </>
        )}
      </div>

      {dynamicSpec && selectedDynamicKey && onUpdateDynamicKey && (
        <div className="capture-dynamic-key-editor" aria-label="编辑当前动态按键">
          <input
            type="text"
            aria-label="重命名当前按键"
            value={selectedDynamicKey.label}
            maxLength={16}
            onChange={event => onUpdateDynamicKey(selectedDynamicKey.id, { label: event.target.value })}
          />
          <select
            aria-label="选择按键图标"
            value={selectedDynamicKey.icon ?? 'center'}
            onChange={event =>
              onUpdateDynamicKey(selectedDynamicKey.id, { icon: event.target.value as TemplateKeyIcon })
            }
          >
            {DYNAMIC_ICON_OPTIONS.map(opt => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          {onReorderDynamicKey && (
            <>
              <button
                type="button"
                className="capture-icon-mini-btn"
                aria-label="上移键位顺序"
                disabled={selectedDynamicIndex <= 0}
                onClick={() => onReorderDynamicKey(selectedDynamicIndex, selectedDynamicIndex - 1)}
              >
                <ArrowUp size={12} />
              </button>
              <button
                type="button"
                className="capture-icon-mini-btn"
                aria-label="下移键位顺序"
                disabled={selectedDynamicIndex >= dynamicSpec.keys.length - 1}
                onClick={() => onReorderDynamicKey(selectedDynamicIndex, selectedDynamicIndex + 1)}
              >
                <ArrowDown size={12} />
              </button>
            </>
          )}
          {onRemoveDynamicKey && (
            <button
              type="button"
              className="capture-icon-mini-btn is-danger"
              aria-label="删除当前键位"
              onClick={() => onRemoveDynamicKey(selectedDynamicKey.id)}
            >
              <Trash2 size={12} />
            </button>
          )}
        </div>
      )}

      {streamingReportIds.length > 0 && (
        <div className="capture-noise-notice" role="status">
          <Activity size={13} aria-hidden="true" />
          <span>
            已自动隔离高频流噪声报告 {streamingReportIds.map(id => formatReportIdHex(id)).join('、')}
            （如陀螺仪 / 语音流），不干扰按键学习
          </span>
        </div>
      )}

      {collisions.length > 0 && draft && (
        <div className="capture-collision-alert" role="alert">
          <AlertTriangle size={14} aria-hidden="true" />
          <div className="capture-collision-list">
            {collisions.map(item => {
              const firstLabel = draft.inputs.find(i => i.id === item.firstInputId)?.label ?? item.firstInputId
              const secondLabel = draft.inputs.find(i => i.id === item.secondInputId)?.label ?? item.secondInputId
              return (
                <div
                  key={`${item.firstInputId}-${item.secondInputId}-${item.reportId}`}
                  className="capture-collision-row"
                >
                  <span>
                    按键冲突：【{firstLabel}】与【{secondLabel}】按下报文相同（
                    <code>{formatHexShort(item.pressHex, 5)}</code>）
                  </span>
                  <div className="capture-collision-actions">
                    <button
                      type="button"
                      onClick={() => onClearKey(item.firstInputId, { armAfter: true, silent: true })}
                    >
                      重采 {firstLabel}
                    </button>
                    <button
                      type="button"
                      onClick={() => onClearKey(item.secondInputId, { armAfter: true, silent: true })}
                    >
                      重采 {secondLabel}
                    </button>
                    <button type="button" onClick={() => onClearKey(item.firstInputId)}>
                      清空 {firstLabel}
                    </button>
                    <button type="button" onClick={() => onClearKey(item.secondInputId)}>
                      清空 {secondLabel}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      <div className="capture-stream-toolbar">
        <div className="capture-stage-mode-tabs" role="tablist" aria-label="采集流与按键切换">
          <button
            type="button"
            role="tab"
            aria-selected={streamTab === 'events'}
            className={`capture-mode-tab${streamTab === 'events' ? ' active' : ''}`}
            onClick={() => onStreamTabChange('events')}
          >
            HID 事件流
            {pairedHidEvents.length > 0 && <span className="capture-tab-count">{pairedHidEvents.length}</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={streamTab === 'keys'}
            className={`capture-mode-tab${streamTab === 'keys' ? ' active' : ''}`}
            onClick={() => onStreamTabChange('keys')}
          >
            按键清单
            {totalCount > 0 && (
              <span className="capture-tab-count">
                {adaptedCount}/{totalCount}
              </span>
            )}
          </button>
        </div>

        {streamTab === 'events' ? (
          <div className="capture-stream-actions">
            <button
              type="button"
              className="capture-tool-button"
              disabled={pairedHidEvents.length === 0 && rawFrameCount === 0}
              onClick={onExportRawProbeJson}
            >
              <Download size={12} aria-hidden="true" />
              导出 JSON
            </button>
            <button
              type="button"
              className="capture-tool-button"
              disabled={pairedHidEvents.length === 0 && rawFrameCount === 0}
              aria-label="清空 HID 事件流"
              onClick={onClearStream}
            >
              <Trash2 size={12} aria-hidden="true" />
              清空
            </button>
          </div>
        ) : (
          <div className="capture-stream-actions">
            <div className="capture-filter-pills" role="group" aria-label="按键状态筛选">
              <button type="button" aria-pressed={keyFilter === 'all'} onClick={() => onKeyFilterChange('all')}>
                全部 ({totalCount})
              </button>
              <button type="button" aria-pressed={keyFilter === 'pending'} onClick={() => onKeyFilterChange('pending')}>
                待采 ({Math.max(0, totalCount - adaptedCount - skippedCount)})
              </button>
              <button
                type="button"
                aria-pressed={keyFilter === 'captured'}
                onClick={() => onKeyFilterChange('captured')}
              >
                已采 ({adaptedCount})
              </button>
              {skippedCount > 0 && (
                <button
                  type="button"
                  aria-pressed={keyFilter === 'skipped'}
                  onClick={() => onKeyFilterChange('skipped')}
                >
                  已跳过 ({skippedCount})
                </button>
              )}
            </div>
            <button
              type="button"
              className="capture-tool-button is-danger-hover"
              disabled={adaptedCount === 0}
              aria-label="清空全部按键定义"
              onClick={onClearAllKeys}
            >
              <Trash2 size={12} aria-hidden="true" />
              清空全部
            </button>
          </div>
        )}
      </div>

      {streamTab === 'events' ? (
        pairedHidEvents.length === 0 ? (
          <div className="capture-empty-box">
            <strong>{sessionStatus?.active ? '按下实体设备按键产生 HID 事件' : '等待连接设备采集会话'}</strong>
            <span>
              {sessionStatus?.active
                ? '每次按下与抬起会自动合并为单条事件，可直接拖拽到左侧画布按键上。'
                : '请先在第 1 步或右侧设备树挂载并连接设备。'}
            </span>
          </div>
        ) : (
          <div className="capture-hid-event-list" role="list" aria-label="HID 事件流列表">
            {pairedHidEvents.map(item => {
              const sig = `${item.reportId}:${item.pressHex}`
              const boundLabels = boundLabelsByEventSig.get(sig) ?? []
              const isDraggingThis = draggingHidEventId === item.id
              return (
                <div
                  key={item.id}
                  role="listitem"
                  draggable
                  data-hid-event-id={item.id}
                  data-pressed={item.isPressed || undefined}
                  className={`capture-hid-event-card${item.isPressed ? ' is-pressed' : ''}${isDraggingThis ? ' is-dragging' : ''}${boundLabels.length > 0 ? ' is-bound' : ''}`}
                  onDragStart={event => onEventDragStart(event, item)}
                  onDragEnd={onEventDragEnd}
                >
                  <div className="capture-hid-event-head">
                    <GripVertical size={13} className="capture-hid-grip" aria-hidden="true" />
                    <span className="capture-hex-chip">{formatReportIdHex(item.reportId)}</span>
                    {item.source.deviceName && (
                      <span className="capture-hid-device-tag" title={item.source.instanceId ?? undefined}>
                        {item.source.deviceName}
                      </span>
                    )}
                    <span className={`capture-hid-hit-pill${item.isPressed ? ' is-live' : ''}`}>
                      {item.isPressed ? '按下中' : `×${item.hitCount}`}
                    </span>
                    {boundLabels.length > 0 && (
                      <span className="capture-hid-bound-badge">{boundLabels.join('、')}</span>
                    )}
                  </div>

                  <div className="capture-hid-pair-rows">
                    <div className="capture-hid-pair-row">
                      <span className="capture-hid-phase is-press">按下</span>
                      <code>{item.pressHex}</code>
                    </div>
                    <div className="capture-hid-pair-row">
                      <span className="capture-hid-phase is-release">抬起</span>
                      <code>{item.hasObservedRelease || !item.isPressed ? item.releaseHex : '等待抬起…'}</code>
                    </div>
                  </div>

                  {currentInput && (
                    <div className="capture-hid-card-actions">
                      <span className="capture-hid-drag-hint">拖拽到左侧按键</span>
                      <button
                        type="button"
                        className="capture-probe-bind"
                        aria-label={`绑定事件到 ${currentInput.label}`}
                        onClick={() => onAssignHidEvent(currentInput.id, item.id)}
                      >
                        <Link2 size={11} aria-hidden="true" />
                        绑定到 {currentInput.label}
                      </button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )
      ) : !draft || draft.inputs.length === 0 ? (
        <div className="capture-empty-box">
          <strong>尚未创建任何按键</strong>
          <span>按下设备任意键或点击上方「新增键位」创建第一个按键。</span>
        </div>
      ) : (
        <div className="capture-key-list" role="list" aria-label="设备按键采集列表">
          {filteredInputs.map(item => {
            const sample = samples.get(item.id)
            const isDefined = isInputDefined(item, samples)
            const isSelected = selectedInputId === item.id
            const hasCollision = collisionIds.has(item.id)
            const justCaptured = lastCapturedInputId === item.id
            const isRowDrop = dropKeyRowId === item.id
            return (
              <div
                key={item.id}
                role="listitem"
                data-key-row={item.id}
                className={`capture-key-row${isSelected ? ' is-selected' : ''}${isDefined ? ' is-captured' : ''}${hasCollision ? ' is-collision' : ''}${justCaptured ? ' is-flash' : ''}${isRowDrop ? ' is-drop-target' : ''}`}
                onDragOver={event => {
                  if (!draggingHidEventId && !event.dataTransfer?.types?.includes(HID_EVENT_DRAG_MIME)) {
                    return
                  }
                  event.preventDefault()
                  if (dropKeyRowId !== item.id) onDropKeyRowIdChange(item.id)
                }}
                onDragLeave={() => {
                  if (dropKeyRowId === item.id) onDropKeyRowIdChange(null)
                }}
                onDrop={event => {
                  const droppedId = event.dataTransfer?.getData(HID_EVENT_DRAG_MIME) || draggingHidEventId || ''
                  if (!droppedId) return
                  event.preventDefault()
                  onAssignHidEvent(item.id, droppedId)
                }}
              >
                <button
                  type="button"
                  aria-pressed={isSelected}
                  className="capture-key-row-main"
                  onClick={() => onArmKey(item.id)}
                >
                  <span className="capture-key-dot" aria-hidden="true" />
                  <span className="capture-key-label">{item.label}</span>
                  {sample ? (
                    <code className="capture-key-hex" title={`按下: ${sample.pressHex}\n抬起: ${sample.releaseHex}`}>
                      {formatHexShort(sample.pressHex, 5)}
                    </code>
                  ) : isDefined ? (
                    <span className="capture-key-hex">预设定义</span>
                  ) : (
                    <span className="capture-key-pending">{skippedIds.has(item.id) ? '纯红外/已跳过' : '待采集'}</span>
                  )}
                </button>
                {isDefined && (
                  <button
                    type="button"
                    className="capture-key-clear-btn"
                    aria-label={`清空 ${item.label} 按键定义`}
                    title="清空该键定义"
                    onClick={() => onClearKey(item.id)}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}

      <div className="capture-step-footer">
        <span className="capture-footer-summary">
          已学习 {adaptedCount} / {totalCount} 键{skippedCount > 0 ? `（跳过 ${skippedCount} 键）` : ''}
        </span>
        <button
          type="button"
          className="capture-btn-primary"
          disabled={!draft || adaptedCount === 0}
          onClick={onGoToVerifyStep}
        >
          <Play size={13} aria-hidden="true" />
          下一步：试按并启用
        </button>
      </div>
    </div>
  )
}
