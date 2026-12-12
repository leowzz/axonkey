import { Check, ChevronRight, X } from 'lucide-react'
import { useRef } from 'react'
import { createPortal } from 'react-dom'
import type { MappingInput } from '../../appTypes'
import type { TriggerType } from '../../behaviorModel'
import { useMappingDialogFocus } from '../useMappingDialogFocus'
import { mappingTriggerLabel } from './shared'

export type TextInputPresetDialogProps = {
  button: MappingInput<string>
  trigger: TriggerType
  value: string
  onChange: (value: string) => void
  onClose: () => void
  onSave: () => void
}

export function TextInputPresetDialog({
  button,
  trigger,
  value,
  onChange,
  onClose,
  onSave,
}: TextInputPresetDialogProps) {
  const dialogRef = useRef<HTMLElement>(null)
  const trapFocus = useMappingDialogFocus(dialogRef)
  return createPortal(
    <div
      className="behavior-dialog-backdrop"
      role="presentation"
      onKeyDown={event => {
        trapFocus(event)
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onClose()
        }
      }}
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section
        ref={dialogRef}
        className="behavior-dialog behavior-edit-form text-input-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="text-input-dialog-title"
      >
        <header className="behavior-dialog-head">
          <div>
            <span className="section-kicker">
              {button.label} · {mappingTriggerLabel(button, trigger)}
            </span>
            <h2 id="text-input-dialog-title">输入文本并回车</h2>
          </div>
          <button type="button" className="dialog-close" aria-label="关闭输入文本" onClick={onClose}>
            <X size={17} />
          </button>
        </header>
        <div className="behavior-dialog-body">
          <div className="text-input-sequence" aria-label="粘贴文本，等待 30 毫秒，然后按下回车">
            <span>粘贴文本</span>
            <ChevronRight size={14} />
            <span>等待 30 毫秒</span>
            <ChevronRight size={14} />
            <span>回车</span>
          </div>
          <div className="behavior-dialog-field text-input-field">
            <label htmlFor="text-input-preset-value">文本内容</label>
            <textarea
              id="text-input-preset-value"
              className="behavior-paste-input"
              autoFocus
              value={value}
              placeholder="输入要发送的文本"
              onChange={event => onChange(event.target.value)}
            />
          </div>
        </div>
        <footer className="behavior-dialog-actions">
          <span>
            <Check size={13} /> 三个步骤会一起保存
          </span>
          <div className="behavior-dialog-buttons">
            <button type="button" className="dialog-secondary" onClick={onClose}>
              取消
            </button>
            <button type="button" className="button primary" disabled={!value.trim()} onClick={onSave}>
              应用行为
            </button>
          </div>
        </footer>
      </section>
    </div>,
    document.body,
  )
}
