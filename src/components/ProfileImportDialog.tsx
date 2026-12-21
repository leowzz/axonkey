import { Check, FileJson, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { BehaviorMap, TriggerBehaviors } from '../behaviorModel'
import { devices, mouseInputParts } from '../devices/index.ts'
import type { DeviceId } from '../devices/index.ts'
import { buttons, behaviorSummary, normalizeProfileName } from '../appConfig'
import type { Platform } from '../appTypes'

type ProfileImportDialogProps = {
  fileName: string
  suggestedName: string
  behaviors: BehaviorMap | Record<string, TriggerBehaviors>
  deviceId?: DeviceId
  deviceName?: string
  inputs?: readonly { id: string; label: string }[]
  activeProfileName?: string
  platform: Platform
  enabled?: boolean
  onCancel: () => void
  onSave: (name: string) => void
  onOverwriteCurrent?: () => void
}

export function ProfileImportDialog({
  fileName,
  suggestedName,
  behaviors,
  deviceId,
  deviceName,
  inputs: customInputs,
  activeProfileName,
  platform,
  enabled,
  onCancel,
  onSave,
  onOverwriteCurrent,
}: ProfileImportDialogProps) {
  const [name, setName] = useState(suggestedName)
  const dialogRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return
    const previousFocus = document.activeElement
    const root = document.getElementById('root')
    const wasInert = root?.inert ?? false
    if (root && dialogRef.current && !root.contains(dialogRef.current)) root.inert = true
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCancel()
        return
      }
      if (event.key !== 'Tab' || !dialogRef.current) return
      const focusable = Array.from(
        dialogRef.current.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])',
        ),
      )
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      if (root) root.inert = wasInert
      if (typeof HTMLElement !== 'undefined' && previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus()
      }
    }
  }, [onCancel])
  const device = deviceId ? devices.find(device => device.id === deviceId) : undefined
  const resolvedDeviceName = deviceName ?? device?.name ?? '设备'
  const inputEntries: readonly (readonly [string, string])[] = customInputs
    ? customInputs.map(input => [input.id, input.label] as const)
    : (device?.inputIds ?? []).map(id => [
        id,
        id.startsWith('mouse.')
          ? (() => {
              const { scope, control } = mouseInputParts(id as Parameters<typeof mouseInputParts>[0])
              return `${scope.label} · ${control.label}`
            })()
          : (buttons.find(button => button.id === id)?.label ?? id),
      ])
  const behaviorRecord = behaviors as Record<string, TriggerBehaviors | undefined>
  const knownInputIds = new Set(inputEntries.map(([id]) => id))
  const extraInputEntries = customInputs
    ? Object.entries(behaviorRecord)
        .filter(
          ([id, triggers]) =>
            !knownInputIds.has(id) && triggers !== undefined && Object.values(triggers).some(list => list.length > 0),
        )
        .map(([id]) => [id, id] as const)
    : []
  const inputs = [...inputEntries, ...extraInputEntries].map(([id, label]) => [id, label, behaviorRecord[id]] as const)
  const configured = inputs.filter(
    ([, , triggers]) => triggers !== undefined && Object.values(triggers).some(list => list.length > 0),
  )
  const stepCount = inputs.reduce(
    (total, [, , triggers]) =>
      total + (triggers ? Object.values(triggers).reduce((sum, list) => sum + list.length, 0) : 0),
    0,
  )
  const previewItems = configured.slice(0, 8).map(([, label, triggers]) => {
    const first = triggers ? Object.values(triggers).flat()[0] : undefined
    return first ? `${label}：${first.type === 'paste' ? '粘贴文本' : behaviorSummary(first, platform)}` : label
  })
  const save = () => {
    const normalized = normalizeProfileName(name, suggestedName || '导入配置')
    if (normalized) onSave(normalized)
  }

  return (
    <div
      className="behavior-dialog-backdrop"
      role="presentation"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onCancel()
      }}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          onCancel()
        }
      }}
    >
      <section
        ref={dialogRef}
        className="behavior-dialog profile-import-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="profile-import-title"
      >
        <header className="behavior-dialog-head">
          <div>
            <span className="section-kicker">
              <FileJson size={13} aria-hidden="true" /> 导入配置文件
            </span>
            <h2 id="profile-import-title">预览并保存配置</h2>
          </div>
          <button type="button" className="dialog-close" aria-label="取消导入配置文件" onClick={onCancel}>
            <X size={17} aria-hidden="true" />
          </button>
        </header>
        <div className="behavior-dialog-body profile-import-body">
          <div className="profile-import-file">
            <FileJson size={17} aria-hidden="true" />
            <span>{fileName}</span>
          </div>
          <div className="profile-import-name">
            <label htmlFor="profile-import-name-input">配置名称</label>
            <input
              id="profile-import-name-input"
              autoFocus
              value={name}
              maxLength={40}
              onChange={event => setName(event.target.value)}
            />
          </div>
          <div className="profile-import-summary" aria-label="配置内容摘要">
            <div>
              <strong>{resolvedDeviceName}</strong>
              <span>所属设备</span>
            </div>
            <div>
              <strong>{configured.length}</strong>
              <span>{deviceId === 'mouse' ? '个鼠标输入' : customInputs ? '个已配按键' : '个遥控器按键'}</span>
            </div>
            <div>
              <strong>{stepCount}</strong>
              <span>个行为步骤</span>
            </div>
          </div>
          {previewItems.length > 0 ? (
            <div className="profile-import-preview">
              <strong>映射预览</strong>
              <ul>
                {previewItems.map((item, index) => (
                  <li key={`${item}-${index}`}>{item}</li>
                ))}
              </ul>
              {configured.length > previewItems.length && (
                <small>还有 {configured.length - previewItems.length} 个输入未展开</small>
              )}
            </div>
          ) : (
            <div className="profile-import-empty">此配置暂未设置任何映射，保存后可以继续编辑。</div>
          )}
          {enabled !== undefined && (
            <p className="profile-import-note">
              文件中的{deviceId === 'mouse' ? '系统鼠标映射开关' : '映射总开关'}为“{enabled ? '已开启' : '未开启'}
              ”，保存后会一并应用。
            </p>
          )}
        </div>
        <footer className="behavior-dialog-actions">
          <span>
            <Check size={13} aria-hidden="true" /> 保存后自动切换到此配置
          </span>
          <div className="behavior-dialog-buttons">
            <button type="button" className="dialog-secondary" onClick={onCancel}>
              取消
            </button>
            {onOverwriteCurrent && activeProfileName && (
              <button
                type="button"
                className="dialog-secondary"
                title={`覆盖当前配置「${activeProfileName}」`}
                onClick={onOverwriteCurrent}
              >
                {activeProfileName.length <= 8 ? `覆盖「${activeProfileName}」` : '覆盖当前配置'}
              </button>
            )}
            <button type="button" className="button primary" disabled={!name.trim()} onClick={save}>
              {onOverwriteCurrent ? '保存为新配置' : '保存并切换'}
            </button>
          </div>
        </footer>
      </section>
    </div>
  )
}
