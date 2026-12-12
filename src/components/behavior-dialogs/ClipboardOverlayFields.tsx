import { Eye } from 'lucide-react'
import { useId } from 'react'
import type { ClipboardOverlayAction } from '../../behaviorModel'
import { SettingsHelp } from '../SettingsHelp'
import type { QuickOverlayEditorContext } from './shared'

export function ClipboardOverlayEditorFields({
  action,
  triggerInputId,
  context,
  onSelectAction,
}: {
  action: ClipboardOverlayAction
  triggerInputId: string
  context?: QuickOverlayEditorContext
  onSelectAction: (action: ClipboardOverlayAction) => void
}) {
  const fieldId = useId()
  return (
    <div className="settings-form-fields behavior-dialog-form">
      <div className="settings-form-row">
        <div className="behavior-launch-label">
          <span className="settings-form-label" id={`${fieldId}-behavior-clipboard-action-label`}>
            选中后：
          </span>
          <SettingsHelp id={`${fieldId}-behavior-clipboard-overlay-help`} label="剪贴板浮窗">
            按下此键弹出近期剪贴板历史列表（由新到旧）；使用上下方向键切换条目，按确认（OK）键执行粘贴或仅写入剪贴板并退出，按返回、Esc
            或再次按下触发键直接关闭。
          </SettingsHelp>
        </div>
        <div className="settings-form-control">
          <div
            className="shortcut-modifiers"
            role="group"
            aria-labelledby={`${fieldId}-behavior-clipboard-action-label`}
          >
            {(
              [
                ['paste', '直接粘贴'],
                ['copyText', '仅写入剪贴板'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={action === value ? 'selected' : ''}
                aria-pressed={action === value}
                onClick={() => onSelectAction(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
      {context?.onPreviewClipboard && (
        <div className="settings-form-row">
          <span className="settings-form-label">预览：</span>
          <div className="settings-form-control">
            <button
              type="button"
              className="dialog-secondary"
              onClick={() => context.onPreviewClipboard?.(triggerInputId, action)}
            >
              <Eye size={14} aria-hidden="true" /> 预览剪贴板浮窗
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
