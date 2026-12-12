import { useRef, useState, type ChangeEvent } from 'react'
import {
  Camera,
  Check,
  Copy,
  Disc3,
  FileCode2,
  FolderOpen,
  Footprints,
  Grid2x2,
  Keyboard,
  LayoutGrid,
  Sparkles,
  Trash2,
  Tv,
  Wand2,
} from 'lucide-react'
import type { ParsedCaptureDraft } from './model'
import type { CustomGridShape, DeviceTemplateConfig, KeypadTemplatePreset, RemoteTemplateVariant } from './templates'

export type RepoSvgPreset = {
  slug: string
  label: string
  artworkUrl: string
  inputCount: number
}

export type TemplateBuilderMode = 'template' | 'dynamic' | 'import'

export type CaptureTemplateBuilderProps = {
  mode: TemplateBuilderMode
  onModeChange: (mode: TemplateBuilderMode) => void
  templateConfig: DeviceTemplateConfig
  onTemplateConfigChange: (config: DeviceTemplateConfig) => void
  displayName: string
  vendor: string
  model: string
  deviceId: string
  onMetadataChange: (patch: { displayName?: string; vendor?: string; model?: string }) => void
  draft: ParsedCaptureDraft | null
  svgFileName: string | null
  adaptedCount: number
  totalCount: number
  repoPresets: readonly RepoSvgPreset[]
  loadingPresetSlug: string | null
  onPickLocalSvg: (svgText: string, fileName: string) => Promise<void> | void
  onCloneRepoPreset: (preset: RepoSvgPreset) => Promise<void> | void
  onClearAllKeys: () => void
  onStartDynamicLearn: () => void
  onBackStep: () => void
  onNextStep: () => void
}

const SKILL_SVG_PROMPT =
  '请使用 axonkey-device-svg 技能，根据设备实拍照片生成 docs/device-drafts/<device-id>.svg 规范图稿'

export function CaptureTemplateBuilder({
  mode,
  onModeChange,
  templateConfig,
  onTemplateConfigChange,
  displayName,
  vendor,
  model,
  deviceId,
  onMetadataChange,
  draft,
  svgFileName,
  adaptedCount,
  totalCount,
  repoPresets,
  loadingPresetSlug,
  onPickLocalSvg,
  onCloneRepoPreset,
  onClearAllKeys,
  onStartDynamicLearn,
  onBackStep,
  onNextStep,
}: CaptureTemplateBuilderProps) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [copiedSkillPrompt, setCopiedSkillPrompt] = useState(false)

  const handleFilePick = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    await onPickLocalSvg(await file.text(), file.name)
  }

  const handleCopyPrompt = async () => {
    try {
      await navigator.clipboard?.writeText(SKILL_SVG_PROMPT)
      setCopiedSkillPrompt(true)
      setTimeout(() => setCopiedSkillPrompt(false), 1800)
    } catch {
      /* Clipboard may be unavailable in restricted contexts. */
    }
  }

  const selectTemplateKind = (kind: DeviceTemplateConfig['kind']) => {
    switch (kind) {
      case 'remote':
        onTemplateConfigChange({ kind: 'remote', variant: 'standard-18' })
        break
      case 'keypad':
        onTemplateConfigChange({ kind: 'keypad', preset: '3x3' })
        break
      case 'knob-pad':
        onTemplateConfigChange({ kind: 'knob-pad', knobCount: 1, buttonCount: 3 })
        break
      case 'foot-pedal':
        onTemplateConfigChange({ kind: 'foot-pedal', pedalCount: 3 })
        break
      case 'custom-grid':
        onTemplateConfigChange({ kind: 'custom-grid', rows: 3, cols: 4, shape: 'rounded', orientation: 'auto' })
        break
    }
  }

  return (
    <div className="capture-draft-step">
      <input
        ref={fileInputRef}
        type="file"
        accept=".svg,image/svg+xml"
        hidden
        aria-label="选择本地 SVG 图稿文件"
        onChange={event => void handleFilePick(event)}
      />

      <div className="capture-origin-tabs" role="tablist" aria-label="外观与键位起点">
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'template'}
          className={`capture-origin-tab${mode === 'template' ? ' is-active' : ''}`}
          onClick={() => onModeChange('template')}
        >
          <LayoutGrid size={14} aria-hidden="true" />
          <span>内置外形模板</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'dynamic'}
          className={`capture-origin-tab${mode === 'dynamic' ? ' is-active' : ''}`}
          onClick={() => onModeChange('dynamic')}
        >
          <Wand2 size={14} aria-hidden="true" />
          <span>边按边建键</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'import'}
          className={`capture-origin-tab${mode === 'import' ? ' is-active' : ''}`}
          onClick={() => onModeChange('import')}
        >
          <FileCode2 size={14} aria-hidden="true" />
          <span>导入 / 克隆 SVG</span>
        </button>
      </div>

      <div className="capture-meta-form" aria-label="设备名称与标识">
        <label className="capture-meta-field is-wide">
          <span>设备名称</span>
          <input
            type="text"
            value={displayName}
            maxLength={48}
            placeholder="例如：书房快捷小键盘"
            onChange={event => onMetadataChange({ displayName: event.target.value })}
          />
        </label>
        <label className="capture-meta-field">
          <span>厂商</span>
          <input
            type="text"
            value={vendor}
            maxLength={32}
            placeholder="自动识别或选填"
            onChange={event => onMetadataChange({ vendor: event.target.value })}
          />
        </label>
        <label className="capture-meta-field">
          <span>型号</span>
          <input
            type="text"
            value={model}
            maxLength={32}
            placeholder="自动识别或选填"
            onChange={event => onMetadataChange({ model: event.target.value })}
          />
        </label>
        {deviceId && (
          <div className="capture-meta-id-row">
            <span>独立 ID</span>
            <code>{deviceId}</code>
          </div>
        )}
      </div>

      {mode === 'template' && (
        <div className="capture-template-panel">
          <div className="capture-template-kind-grid" role="group" aria-label="选择设备外形模板">
            {(
              [
                { kind: 'remote', label: '电视遥控器', icon: Tv },
                { kind: 'keypad', label: '宏小键盘', icon: Keyboard },
                { kind: 'knob-pad', label: '旋钮控制盘', icon: Disc3 },
                { kind: 'foot-pedal', label: '脚踏开关', icon: Footprints },
                { kind: 'custom-grid', label: '自定义网格', icon: Grid2x2 },
              ] as const
            ).map(item => {
              const Icon = item.icon
              const selected = templateConfig.kind === item.kind
              return (
                <button
                  key={item.kind}
                  type="button"
                  aria-pressed={selected}
                  data-template-kind={item.kind}
                  className={`capture-template-kind-btn${selected ? ' is-selected' : ''}`}
                  onClick={() => selectTemplateKind(item.kind)}
                >
                  <Icon size={16} aria-hidden="true" />
                  <span>{item.label}</span>
                </button>
              )
            })}
          </div>

          <div className="capture-template-params">
            {templateConfig.kind === 'remote' && (
              <div className="capture-param-group" role="group" aria-label="遥控器按键规模">
                {(
                  [
                    { variant: 'compact-12', label: '简约 12 键' },
                    { variant: 'standard-18', label: '标准 18 键' },
                    { variant: 'full-28', label: '全功能 28 键（含数字）' },
                  ] as Array<{ variant: RemoteTemplateVariant; label: string }>
                ).map(opt => {
                  const selected = templateConfig.variant === opt.variant
                  return (
                    <button
                      key={opt.variant}
                      type="button"
                      aria-pressed={selected}
                      className={`capture-param-pill${selected ? ' is-selected' : ''}`}
                      onClick={() => onTemplateConfigChange({ kind: 'remote', variant: opt.variant })}
                    >
                      {opt.label}
                    </button>
                  )
                })}
              </div>
            )}

            {templateConfig.kind === 'keypad' && (
              <>
                <div className="capture-param-group" role="group" aria-label="小键盘布局预设">
                  {(
                    [
                      { preset: '2x2', label: '2×2 (4 键)' },
                      { preset: '3x2', label: '3×2 (6 键)' },
                      { preset: '3x3', label: '3×3 (9 键)' },
                      { preset: '4x3', label: '4×3 (12 键)' },
                      { preset: 'custom', label: '自定义行列' },
                    ] as Array<{ preset: KeypadTemplatePreset; label: string }>
                  ).map(opt => {
                    const selected = templateConfig.preset === opt.preset
                    return (
                      <button
                        key={opt.preset}
                        type="button"
                        aria-pressed={selected}
                        className={`capture-param-pill${selected ? ' is-selected' : ''}`}
                        onClick={() =>
                          onTemplateConfigChange(
                            opt.preset === 'custom'
                              ? {
                                  kind: 'keypad',
                                  preset: 'custom',
                                  rows: templateConfig.rows ?? 3,
                                  cols: templateConfig.cols ?? 4,
                                }
                              : { kind: 'keypad', preset: opt.preset },
                          )
                        }
                      >
                        {opt.label}
                      </button>
                    )
                  })}
                </div>
                {templateConfig.preset === 'custom' && (
                  <div className="capture-param-sliders">
                    <label>
                      <span>行数</span>
                      <input
                        type="number"
                        min={1}
                        max={8}
                        value={templateConfig.rows ?? 3}
                        onChange={event =>
                          onTemplateConfigChange({
                            ...templateConfig,
                            rows: Math.min(8, Math.max(1, Number(event.target.value) || 1)),
                          })
                        }
                      />
                    </label>
                    <label>
                      <span>列数</span>
                      <input
                        type="number"
                        min={1}
                        max={8}
                        value={templateConfig.cols ?? 4}
                        onChange={event =>
                          onTemplateConfigChange({
                            ...templateConfig,
                            cols: Math.min(8, Math.max(1, Number(event.target.value) || 1)),
                          })
                        }
                      />
                    </label>
                  </div>
                )}
              </>
            )}

            {templateConfig.kind === 'knob-pad' && (
              <div className="capture-param-stack">
                <div className="capture-param-group" role="group" aria-label="旋钮数量">
                  {([1, 2, 3] as const).map(count => {
                    const selected = templateConfig.knobCount === count
                    return (
                      <button
                        key={count}
                        type="button"
                        aria-pressed={selected}
                        className={`capture-param-pill${selected ? ' is-selected' : ''}`}
                        onClick={() =>
                          onTemplateConfigChange({
                            kind: 'knob-pad',
                            knobCount: count,
                            buttonCount: templateConfig.buttonCount ?? count * 2,
                          })
                        }
                      >
                        {count} 个旋钮（左/右/按压）
                      </button>
                    )
                  })}
                </div>
                <div className="capture-param-sliders">
                  <label>
                    <span>底部附加按键数</span>
                    <input
                      type="number"
                      min={0}
                      max={12}
                      value={templateConfig.buttonCount ?? 3}
                      onChange={event =>
                        onTemplateConfigChange({
                          ...templateConfig,
                          buttonCount: Math.min(12, Math.max(0, Number(event.target.value) || 0)),
                        })
                      }
                    />
                  </label>
                </div>
              </div>
            )}

            {templateConfig.kind === 'foot-pedal' && (
              <div className="capture-param-group" role="group" aria-label="脚踏板数量">
                {([1, 2, 3] as const).map(count => {
                  const selected = templateConfig.pedalCount === count
                  return (
                    <button
                      key={count}
                      type="button"
                      aria-pressed={selected}
                      className={`capture-param-pill${selected ? ' is-selected' : ''}`}
                      onClick={() => onTemplateConfigChange({ kind: 'foot-pedal', pedalCount: count })}
                    >
                      {count === 1 ? '单踏板' : count === 2 ? '双踏板' : '三踏板'}
                    </button>
                  )
                })}
              </div>
            )}

            {templateConfig.kind === 'custom-grid' && (
              <div className="capture-param-stack">
                <div className="capture-param-sliders">
                  <label>
                    <span>行数 (1-10)</span>
                    <input
                      type="number"
                      min={1}
                      max={10}
                      value={templateConfig.rows}
                      onChange={event =>
                        onTemplateConfigChange({
                          ...templateConfig,
                          rows: Math.min(10, Math.max(1, Number(event.target.value) || 1)),
                        })
                      }
                    />
                  </label>
                  <label>
                    <span>列数 (1-10)</span>
                    <input
                      type="number"
                      min={1}
                      max={10}
                      value={templateConfig.cols}
                      onChange={event =>
                        onTemplateConfigChange({
                          ...templateConfig,
                          cols: Math.min(10, Math.max(1, Number(event.target.value) || 1)),
                        })
                      }
                    />
                  </label>
                </div>
                <div className="capture-param-group" role="group" aria-label="键帽形状">
                  {(
                    [
                      { shape: 'rounded', label: '圆角矩形' },
                      { shape: 'circle', label: '圆形键帽' },
                    ] as Array<{ shape: CustomGridShape; label: string }>
                  ).map(opt => {
                    const selected = (templateConfig.shape ?? 'rounded') === opt.shape
                    return (
                      <button
                        key={opt.shape}
                        type="button"
                        aria-pressed={selected}
                        className={`capture-param-pill${selected ? ' is-selected' : ''}`}
                        onClick={() => onTemplateConfigChange({ ...templateConfig, shape: opt.shape })}
                      >
                        {opt.label}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {mode === 'dynamic' && (
        <div className="capture-dynamic-intro">
          <div className="capture-dynamic-intro-head">
            <Sparkles size={16} aria-hidden="true" />
            <strong>无需挑选外形，直接按实体键自动建键</strong>
          </div>
          <p>
            进入下一步后，每按下一个物理按键，画布就会自动生成对应的按键卡片；您可以随时在画布内改名、选图标、调整顺序或删除键位。
          </p>
          <button type="button" className="capture-btn-primary" onClick={onStartDynamicLearn}>
            <Wand2 size={14} aria-hidden="true" />
            进入空白画布，边按边建键
          </button>
        </div>
      )}

      {mode === 'import' && (
        <div className="capture-import-panel">
          <div className="capture-drop-card">
            <FileCode2 size={20} aria-hidden="true" />
            <div className="capture-drop-copy">
              <strong>{svgFileName ?? '导入本地 SVG 草稿或设备文件'}</strong>
              <span>
                {draft
                  ? `${draft.displayName} · ${totalCount} 个按键${adaptedCount > 0 ? ` · 已含 ${adaptedCount} 个定义` : ''}`
                  : '支持拖入画布或点击选择 .svg 文件'}
              </span>
            </div>
            <div className="capture-drop-actions">
              {draft && adaptedCount > 0 && (
                <button type="button" className="capture-btn-secondary" onClick={onClearAllKeys}>
                  <Trash2 size={13} aria-hidden="true" />
                  清空按键定义
                </button>
              )}
              <button type="button" className="capture-btn-primary" onClick={() => fileInputRef.current?.click()}>
                <FolderOpen size={14} aria-hidden="true" />
                {draft ? '重新选择' : '选择 SVG'}
              </button>
            </div>
          </div>

          <div className="capture-preset-section">
            <div className="capture-subpanel-head">
              <strong>或安全克隆现有设备外观 ({repoPresets.length})</strong>
              <span className="capture-subpanel-note">自动生成全新 ID 并清空旧键值，绝不覆盖内置型号</span>
            </div>
            <div className="capture-preset-svg-list" role="list" aria-label="可克隆的内置设备外观列表">
              {repoPresets.map(preset => (
                <button
                  key={preset.slug}
                  type="button"
                  role="listitem"
                  data-preset-slug={preset.slug}
                  disabled={loadingPresetSlug !== null}
                  className="capture-preset-row"
                  onClick={() => void onCloneRepoPreset(preset)}
                >
                  <span className="capture-preset-name">{preset.label}</span>
                  <code className="capture-preset-slug">{preset.slug}.svg</code>
                  <span className="capture-preset-count">
                    {loadingPresetSlug === preset.slug ? '克隆中…' : `${preset.inputCount} 键`}
                  </span>
                </button>
              ))}
            </div>
          </div>

          <details className="capture-ai-details">
            <summary>
              <Camera size={14} aria-hidden="true" />
              <span>进阶：用 AI 拍照生成 1:1 实拍外观 SVG</span>
            </summary>
            <div className="capture-ai-details-body">
              <p>
                拍摄设备正面与侧边按键实拍照，发送给 AI 使用 <code>axonkey-device-svg</code> 技能生成规范图稿。
              </p>
              <button
                type="button"
                className="capture-copy-btn"
                aria-label="复制生成 SVG 技能指令"
                onClick={() => void handleCopyPrompt()}
              >
                {copiedSkillPrompt ? <Check size={13} /> : <Copy size={13} />}
                {copiedSkillPrompt ? '已复制指令' : '复制 AI 绘图指令'}
              </button>
            </div>
          </details>
        </div>
      )}

      <div className="capture-step-footer">
        <button type="button" className="capture-btn-secondary" onClick={onBackStep}>
          上一步：选择设备
        </button>
        <button type="button" className="capture-btn-primary" onClick={onNextStep}>
          下一步：开始学习按键
        </button>
      </div>
    </div>
  )
}
