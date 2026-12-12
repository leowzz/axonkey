import { X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { behaviorSummary, behaviorTypeLabels } from '../../appConfig'
import type { MappingInput, Platform } from '../../appTypes'
import { type Behavior, parseSequenceImport, type TriggerType } from '../../behaviorModel'
import { readClipboardText } from '../../clipboard'
import { useMappingDialogFocus } from '../useMappingDialogFocus'
import { mappingTriggerLabel } from './shared'

export type SequencePasteDialogProps = {
  platform: Platform
  button: MappingInput<string>
  trigger: TriggerType
  onClose: () => void
  onApply: (behaviors: Behavior[]) => void
}

export function SequencePasteDialog({ platform, button, trigger, onClose, onApply }: SequencePasteDialogProps) {
  const dialogRef = useRef<HTMLElement>(null)
  const trapFocus = useMappingDialogFocus(dialogRef)
  const [value, setValue] = useState('')
  const [clipboardError, setClipboardError] = useState('')
  const [sourceOpen, setSourceOpen] = useState(false)
  const edited = useRef(false)
  const parsed = useMemo(() => parseSequenceImport(value), [value])
  const invalid = Boolean(value.trim() && parsed === null)
  const errorMessage = invalid
    ? '序列格式无效或包含当前版本不支持的行为；请升级 Axonkey 或检查复制内容。'
    : clipboardError

  useEffect(() => {
    let active = true
    void readClipboardText()
      .then(text => {
        if (active && !edited.current && parseSequenceImport(text) !== null) setValue(text)
      })
      .catch(() => {
        if (active && !edited.current) setClipboardError('无法读取剪贴板，请手动粘贴序列。')
      })
    return () => {
      active = false
    }
  }, [])

  return createPortal(
    <div
      className="behavior-dialog-backdrop"
      role="presentation"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose()
      }}
      onKeyDown={event => {
        trapFocus(event)
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onClose()
        }
      }}
    >
      <section
        ref={dialogRef}
        className="behavior-dialog sequence-paste-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sequence-paste-title"
      >
        <header className="behavior-dialog-head">
          <div>
            <span className="section-kicker">
              {button.label} · {mappingTriggerLabel(button, trigger)}
            </span>
            <h2 id="sequence-paste-title">粘贴序列</h2>
          </div>
          <button type="button" className="dialog-close" aria-label="关闭粘贴序列" onClick={onClose}>
            <X size={17} />
          </button>
        </header>
        <div className="behavior-dialog-body">
          {parsed !== null && (
            <div className="sequence-preview behavior-list" role="region" aria-label="待应用的行为序列">
              {parsed.length === 0 && <div className="behavior-empty">空序列，应用后将清除当前序列</div>}
              {parsed.map((behavior, index) => (
                <div className="behavior-item sequence-preview-item" key={behavior.id}>
                  <span className="behavior-item-index">{String(index + 1).padStart(2, '0')}</span>
                  <div className="sequence-preview-description">
                    <span className="behavior-type-label">{behaviorTypeLabels[behavior.type]}</span>
                    {!behavior.enabled && <span className="sequence-step-disabled">已停用</span>}
                    <strong>
                      {behavior.type === 'paste' || behavior.type === 'typeText'
                        ? behavior.text || '空文本'
                        : behavior.type === 'openApp'
                          ? behavior.path
                          : behaviorSummary(behavior, platform)}
                    </strong>
                  </div>
                </div>
              ))}
            </div>
          )}
          <details
            className="sequence-source"
            open={parsed === null || sourceOpen}
            onToggle={event => {
              if (parsed !== null) setSourceOpen(event.currentTarget.open)
            }}
          >
            <summary>{parsed === null ? '序列指令' : '查看或编辑指令'}</summary>
            <div className="behavior-dialog-field">
              <textarea
                id="sequence-paste-value"
                className="behavior-paste-input"
                aria-label="序列内容"
                autoFocus
                value={value}
                placeholder="粘贴序列指令，也可粘贴包含序列的分享内容"
                spellCheck={false}
                aria-invalid={invalid}
                aria-describedby={errorMessage ? 'sequence-paste-status' : undefined}
                onChange={event => {
                  edited.current = true
                  setSourceOpen(true)
                  setClipboardError('')
                  setValue(event.target.value)
                }}
              />
              {errorMessage && (
                <p id="sequence-paste-status" className="behavior-launch-error" role={invalid ? 'alert' : undefined}>
                  {errorMessage}
                </p>
              )}
            </div>
          </details>
        </div>
        <footer className="behavior-dialog-actions">
          <span>确认后替换当前序列，可撤销</span>
          <div className="behavior-dialog-buttons">
            <button type="button" className="dialog-secondary" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="button primary"
              disabled={parsed === null}
              onClick={() => {
                if (parsed !== null) onApply(parsed)
              }}
            >
              应用序列
            </button>
          </div>
        </footer>
      </section>
    </div>,
    document.body,
  )
}
