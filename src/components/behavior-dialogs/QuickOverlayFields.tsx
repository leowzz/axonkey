import { ChevronDown, Eye, LayoutGrid, Plus } from 'lucide-react'
import { useEffect, useId, useMemo, useState } from 'react'
import { SettingsHelp } from '../SettingsHelp'
import type { QuickOverlayEditorContext } from './shared'

export function QuickOverlayEditorFields({
  profileId,
  triggerInputId,
  context,
  onSelectProfile,
  onSaveBeforeEdit,
}: {
  profileId: string
  triggerInputId: string
  context?: QuickOverlayEditorContext
  onSelectProfile: (profileId: string) => void
  onSaveBeforeEdit?: () => void
}) {
  const fieldId = useId()
  const candidates = useMemo(() => {
    const list = (context?.profiles ?? []).filter(item => item.id !== context?.currentProfileId)
    return [...list].sort((a, b) => Number(Boolean(b.quick)) - Number(Boolean(a.quick)))
  }, [context?.currentProfileId, context?.profiles])
  const quickCandidates = candidates.filter(item => item.quick)
  const regularCandidates = candidates.filter(item => !item.quick)
  const selectedTarget = candidates.find(item => item.id === profileId)
  const [creating, setCreating] = useState(() => candidates.length === 0)
  const [draftName, setDraftName] = useState('快捷交互')
  const [creatingBusy, setCreatingBusy] = useState(false)
  const [pendingOpenAfterCreateId, setPendingOpenAfterCreateId] = useState<string | null>(null)

  useEffect(() => {
    if (candidates.length === 0) setCreating(true)
  }, [candidates.length])

  useEffect(() => {
    if (!pendingOpenAfterCreateId || profileId !== pendingOpenAfterCreateId) return
    setPendingOpenAfterCreateId(null)
    onSaveBeforeEdit?.()
    context?.onEditProfile?.(pendingOpenAfterCreateId)
  }, [context, onSaveBeforeEdit, pendingOpenAfterCreateId, profileId])

  const submitCreate = async (openImmediately = false) => {
    const trimmed = draftName.trim()
    if (!trimmed || !context || creatingBusy) return
    setCreatingBusy(true)
    try {
      const createdId = await context.onCreateQuickProfile(trimmed)
      if (createdId) {
        onSelectProfile(createdId)
        setCreating(false)
        if (openImmediately && context.onEditProfile) {
          setPendingOpenAfterCreateId(createdId)
        }
      }
    } finally {
      setCreatingBusy(false)
    }
  }

  return (
    <div className="settings-form-fields behavior-dialog-form behavior-quick-overlay-form">
      <div className="settings-form-row">
        <div className="behavior-launch-label">
          <label htmlFor={`${fieldId}-${creating ? 'behavior-quick-profile-name' : 'behavior-quick-profile-select'}`}>
            关联配置：
          </label>
          <SettingsHelp id={`${fieldId}-behavior-quick-overlay-help`} label="快捷交互窗">
            按下此键唤起所选的独立配置文件，并在桌面顶层显示该配置下其他按键的功能预览；按下其他按键执行对应行为并退出模式，再次按下此触发键直接退出。
          </SettingsHelp>
        </div>
        <div className="settings-form-control">
          {!creating && candidates.length > 0 ? (
            <>
              <div className="manual-key-select">
                <select
                  id={`${fieldId}-behavior-quick-profile-select`}
                  value={profileId}
                  onChange={event => onSelectProfile(event.target.value)}
                >
                  <option value="">请选择独立配置…</option>
                  {quickCandidates.length > 0 && (
                    <optgroup label="快捷交互配置">
                      {quickCandidates.map(item => (
                        <option key={item.id} value={item.id}>
                          {item.name}（{item.promptMode ? 'Prompt · ' : ''}已配 {item.configuredCount} 键）
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {regularCandidates.length > 0 && (
                    <optgroup label="其他配置">
                      {regularCandidates.map(item => (
                        <option key={item.id} value={item.id}>
                          {item.name}（已配 {item.configuredCount} 键）
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
                <span className="manual-key-select-icon" aria-hidden="true">
                  <ChevronDown size={14} />
                </span>
              </div>
              {context && (
                <button type="button" className="dialog-secondary" onClick={() => setCreating(true)}>
                  <Plus size={14} aria-hidden="true" /> 新建快捷配置
                </button>
              )}
            </>
          ) : (
            <>
              <input
                id={`${fieldId}-behavior-quick-profile-name`}
                className="behavior-launch-input"
                style={{ maxWidth: 190 }}
                value={draftName}
                maxLength={40}
                placeholder="例如：AI 提示词"
                onChange={event => setDraftName(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void submitCreate()
                  }
                }}
              />
              <button
                type="button"
                className={context?.onEditProfile ? 'dialog-secondary' : 'button primary'}
                disabled={!draftName.trim() || !context || creatingBusy}
                onClick={() => void submitCreate(false)}
              >
                创建并关联
              </button>
              {context?.onEditProfile && (
                <button
                  type="button"
                  className="button primary"
                  disabled={!draftName.trim() || creatingBusy}
                  onClick={() => void submitCreate(true)}
                >
                  创建并立即配置
                </button>
              )}
              {candidates.length > 0 && (
                <button type="button" className="dialog-secondary" onClick={() => setCreating(false)}>
                  选择已有
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {selectedTarget && context && (context.onEditProfile || context.onPreviewProfile) && (
        <div className="settings-form-row">
          <span className="settings-form-label">配置内容：</span>
          <div className="settings-form-control">
            {selectedTarget.quick && context.onEditProfile && (
              <button
                type="button"
                className="dialog-secondary behavior-quick-overlay-edit"
                onClick={() => {
                  onSaveBeforeEdit?.()
                  context.onEditProfile?.(selectedTarget.id)
                }}
              >
                <LayoutGrid size={14} aria-hidden="true" />{' '}
                {onSaveBeforeEdit ? '保存并配置交互窗按键' : '配置交互窗按键'}
              </button>
            )}
            {context.onPreviewProfile && (
              <button
                type="button"
                className="dialog-secondary"
                onClick={() => context.onPreviewProfile?.(selectedTarget.id, triggerInputId)}
              >
                <Eye size={14} aria-hidden="true" /> 预览交互窗
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
