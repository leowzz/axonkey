import { useState } from 'react'
import { AlertTriangle, Check, Copy, Download, FolderOpen, Sparkles } from 'lucide-react'
import {
  formatHexShort,
  type CaptureCollisionWarning,
  type CaptureDraftInputItem,
  type CapturedKeySample,
  type CompiledCaptureResult,
  type ParsedCaptureDraft,
} from './model'

export type LiveHitEntry = {
  id: number
  inputId: string
  label: string
  pressed: boolean
  reportId: number
  hex: string
}

export type KeyTestRecord = {
  pressedNow: boolean
  verifiedPress: boolean
  verifiedRelease: boolean
  lastHex: string | null
}

export type CaptureVerifyAndInstallPanelProps = {
  nativeRuntime: boolean
  draft: ParsedCaptureDraft | null
  adaptedInputs: readonly CaptureDraftInputItem[]
  samples: ReadonlyMap<string, CapturedKeySample>
  testRecords: ReadonlyMap<string, KeyTestRecord>
  liveHits: readonly LiveHitEntry[]
  compiled: CompiledCaptureResult | null
  compiling: boolean
  targetStatus: 'active' | 'draft'
  onTargetStatusChange: (status: 'active' | 'draft') => void
  collisions: readonly CaptureCollisionWarning[]
  installingLocal: boolean
  savingExport: boolean
  exportedPath: string | null
  onResetLiveTest: () => void
  onRecaptureKey: (inputId: string) => void
  onClearKey: (inputId: string) => void
  onSimulateLiveTestKey?: (inputId: string) => void
  onInstallLocalAndUse: () => void
  onSaveExport: () => void
  onOpenLocalDir: () => void
  onRecompile: () => void
  onBackToLearn: () => void
  onGoToTemplate: () => void
}

const CLI_GENERATE_CMD = 'npm run generate:devices'

export function CaptureVerifyAndInstallPanel({
  nativeRuntime,
  draft,
  adaptedInputs,
  samples,
  testRecords,
  liveHits,
  compiled,
  compiling,
  targetStatus,
  onTargetStatusChange,
  collisions,
  installingLocal,
  savingExport,
  exportedPath,
  onResetLiveTest,
  onRecaptureKey,
  onClearKey,
  onSimulateLiveTestKey,
  onInstallLocalAndUse,
  onSaveExport,
  onOpenLocalDir,
  onRecompile,
  onBackToLearn,
  onGoToTemplate,
}: CaptureVerifyAndInstallPanelProps) {
  const [copiedCli, setCopiedCli] = useState(false)

  if (!draft) {
    return (
      <div className="capture-empty-box">
        <strong>请先选择外观模板或 SVG 图稿</strong>
        <button type="button" className="capture-btn-primary" onClick={onGoToTemplate}>
          去选外观模板
        </button>
      </div>
    )
  }

  const adaptedCount = adaptedInputs.length
  const verifiedCompleteCount = adaptedInputs.filter(item => {
    const rec = testRecords.get(item.id)
    return Boolean(rec?.verifiedPress && rec?.verifiedRelease)
  }).length
  const distinctSourceDevices = new Set(
    adaptedInputs.map(item => samples.get(item.id)?.sourceDeviceName?.trim()).filter(Boolean),
  )
  const showPerRowDeviceName = distinctSourceDevices.size > 1
  const validationState: 'compiling' | 'pending' | 'ok' | 'draft' = compiling
    ? 'compiling'
    : adaptedCount === 0
      ? 'pending'
      : compiled?.validated
        ? 'ok'
        : 'draft'
  const validationLabel =
    validationState === 'compiling'
      ? '正在编译校验…'
      : validationState === 'pending'
        ? '待采集'
        : validationState === 'ok'
          ? '校验通过'
          : '草稿待完善'

  const handleCopyCli = async () => {
    try {
      await navigator.clipboard?.writeText(CLI_GENERATE_CMD)
      setCopiedCli(true)
      setTimeout(() => setCopiedCli(false), 1800)
    } catch {
      /* Clipboard may be unavailable. */
    }
  }

  return (
    <div className="capture-export-step">
      <div className="capture-live-test-card">
        <div className="capture-live-test-head">
          <Sparkles size={15} aria-hidden="true" />
          <strong>实时试按验证</strong>
          <span className="capture-test-progress">
            已验证 {verifiedCompleteCount} / {adaptedCount}
          </span>
          {liveHits.length > 0 && (
            <button type="button" className="capture-copy-btn" onClick={onResetLiveTest}>
              重置
            </button>
          )}
          <span className={`capture-validation-pill is-${validationState}`}>{validationLabel}</span>
        </div>

        {adaptedInputs.length === 0 ? (
          <p className="capture-empty-hint">尚未采集任何按键，请先返回第 3 步学习按键。</p>
        ) : (
          <div className="capture-test-key-list" role="list" aria-label="按键按下抬起测试列表">
            {adaptedInputs.map(input => {
              const record = testRecords.get(input.id)
              const sample = samples.get(input.id)
              const pressedNow = Boolean(record?.pressedNow)
              const verifiedPress = Boolean(record?.verifiedPress)
              const verifiedRelease = Boolean(record?.verifiedRelease)
              return (
                <div
                  key={input.id}
                  role="listitem"
                  data-test-key={input.id}
                  data-pressed-now={pressedNow || undefined}
                  data-verified-press={verifiedPress || undefined}
                  data-verified-release={verifiedRelease || undefined}
                  className={`capture-test-key-row${pressedNow ? ' is-pressing' : ''}${verifiedPress && verifiedRelease ? ' is-verified-both' : ''}`}
                >
                  <div className="capture-test-key-info">
                    <strong className="capture-test-key-label">{input.label}</strong>
                    {sample?.pressHex && (
                      <code
                        className="capture-test-key-hex"
                        title={`按下: ${sample.pressHex}${sample.releaseHex ? `\n抬起: ${sample.releaseHex}` : ''}`}
                      >
                        {formatHexShort(sample.pressHex, 4)}
                      </code>
                    )}
                    {showPerRowDeviceName && sample?.sourceDeviceName && (
                      <small className="capture-test-key-device" title={sample.sourceDeviceName}>
                        {sample.sourceDeviceName}
                      </small>
                    )}
                  </div>
                  <div className="capture-test-state-badges">
                    <span
                      className={`capture-test-badge ${pressedNow ? 'is-down-now' : verifiedPress ? 'is-verified' : 'is-idle'}`}
                    >
                      {pressedNow ? '按下中' : verifiedPress ? '按下 ✓' : '待按下'}
                    </span>
                    <span
                      className={`capture-test-badge ${!pressedNow && verifiedRelease ? 'is-up-verified' : pressedNow ? 'is-waiting-up' : 'is-idle'}`}
                    >
                      {!pressedNow && verifiedRelease ? '抬起 ✓' : pressedNow ? '松开测试…' : '待抬起'}
                    </span>
                    {!nativeRuntime && onSimulateLiveTestKey && (
                      <button
                        type="button"
                        className="capture-row-mini-btn"
                        aria-label={`模拟试按 ${input.label}`}
                        onClick={() => onSimulateLiveTestKey(input.id)}
                      >
                        试按
                      </button>
                    )}
                    <button
                      type="button"
                      className="capture-row-mini-btn"
                      aria-label={`重新采集 ${input.label}`}
                      onClick={() => onRecaptureKey(input.id)}
                    >
                      重采
                    </button>
                    <button
                      type="button"
                      className="capture-row-mini-btn is-danger"
                      aria-label={`清空 ${input.label} 按键定义`}
                      onClick={() => onClearKey(input.id)}
                    >
                      清空
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {liveHits.length > 0 && (
          <div className="capture-live-hit-list" aria-label="实机试按命中记录">
            {liveHits.map(hit => (
              <div key={hit.id} className={`capture-live-hit-row ${hit.pressed ? 'is-down' : 'is-up'}`}>
                <strong>{hit.label}</strong>
                <span>{hit.pressed ? '按下' : '抬起'}</span>
                <code>{formatHexShort(hit.hex, 5)}</code>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="capture-export-box">
        {collisions.length > 0 && (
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
                      按键冲突：【{firstLabel}】与【{secondLabel}】（<code>{formatHexShort(item.pressHex, 5)}</code>）
                    </span>
                    <div className="capture-collision-actions">
                      <button type="button" onClick={() => onRecaptureKey(item.firstInputId)}>
                        重采 {firstLabel}
                      </button>
                      <button type="button" onClick={() => onRecaptureKey(item.secondInputId)}>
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

        <div className="capture-export-actions">
          <button
            type="button"
            className="capture-btn-primary capture-export-btn"
            disabled={compiling || installingLocal || savingExport || adaptedCount === 0 || collisions.length > 0}
            onClick={onInstallLocalAndUse}
          >
            <Sparkles size={15} aria-hidden="true" />
            {installingLocal ? '正在保存并启用…' : '保存并立即使用'}
          </button>
          <button
            type="button"
            className="capture-btn-secondary capture-export-btn"
            disabled={!compiled || compiling || savingExport || installingLocal}
            onClick={onSaveExport}
          >
            <Download size={15} aria-hidden="true" />
            {savingExport ? '正在导出…' : '导出 SVG + 采集记录'}
          </button>
        </div>

        {exportedPath && (
          <p className="capture-exported-path" role="status">
            已输出：<code>{exportedPath}</code>
          </p>
        )}

        <details className="capture-advanced-details">
          <summary>高级选项与开发者贡献</summary>
          <div className="capture-advanced-body">
            <div className="capture-export-options">
              <div className="capture-status-choice" role="group" aria-label="导出状态">
                <button
                  type="button"
                  aria-pressed={targetStatus === 'active'}
                  className={targetStatus === 'active' ? 'is-selected' : undefined}
                  onClick={() => onTargetStatusChange('active')}
                >
                  正式启用 (active)
                </button>
                <button
                  type="button"
                  aria-pressed={targetStatus === 'draft'}
                  className={targetStatus === 'draft' ? 'is-selected' : undefined}
                  onClick={() => onTargetStatusChange('draft')}
                >
                  保留草稿 (draft)
                </button>
              </div>

              {compiled && (
                <div className="capture-compile-counts">
                  <span>已适配 {compiled.adaptedCount} 键</span>
                  <span>待采集 {compiled.pendingCount} 键</span>
                </div>
              )}
            </div>

            <div className="capture-cli-next">
              <div className="capture-cli-next-head">
                <span>保存后自动热加载到本机；也可导出提交 PR 贡献至官方设备库</span>
                <div className="capture-cli-next-actions">
                  {nativeRuntime && (
                    <button
                      type="button"
                      className="capture-copy-btn"
                      onClick={onOpenLocalDir}
                      aria-label="打开本机设备目录"
                    >
                      <FolderOpen size={13} aria-hidden="true" />
                      打开本机目录
                    </button>
                  )}
                  <button
                    type="button"
                    className="capture-copy-btn"
                    onClick={() => void handleCopyCli()}
                    aria-label="复制设备索引生成命令"
                  >
                    {copiedCli ? <Check size={13} /> : <Copy size={13} />}
                    {copiedCli ? '已复制' : '复制'}
                  </button>
                </div>
              </div>
              <code>{CLI_GENERATE_CMD}</code>
            </div>
          </div>
        </details>

        <div className="capture-step-footer">
          <button type="button" className="capture-btn-secondary" onClick={onBackToLearn}>
            返回学习按键
          </button>
          <button type="button" className="capture-btn-secondary" disabled={compiling} onClick={onRecompile}>
            重新编译校验
          </button>
        </div>
      </div>
    </div>
  )
}
