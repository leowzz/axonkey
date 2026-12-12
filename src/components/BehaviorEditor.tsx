import {
  ArrowDown,
  ArrowUp,
  ArrowLeft,
  ArrowRight,
  Ban,
  ChevronDown,
  ClipboardCopy,
  ClipboardList,
  ClipboardPaste,
  Copy,
  Clock3,
  FolderOpen,
  Globe,
  Keyboard,
  MousePointer2,
  MoveDown,
  MoveLeft,
  MoveRight,
  MoveUp,
  Pencil,
  Play,
  RotateCcw,
  Send,
  SkipBack,
  SkipForward,
  Square,
  Terminal,
  Trash2,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react'
import type { Behavior, TriggerType } from '../behaviorModel'
import { defaultCursorDistance } from '../behaviorModel'
import { macosShortcutPresets } from '../macosShortcutPresets'
import { behaviorSummary, behaviorTypeLabels, keyDisplayName, rightModifierChoices } from '../appConfig'
import type { AdvancedBehaviorType, CommonBehaviorPreset, Platform, MappingInput } from '../appTypes'
import type { ReactNode, RefObject } from 'react'
import { useState } from 'react'
import { mappingTriggerLabel } from './behavior-dialogs/shared'

export type { QuickOverlayEditorContext, QuickOverlayProfileOption } from './behavior-dialogs/shared'
export { BehaviorEditDialog, type BehaviorEditDialogProps } from './behavior-dialogs/BehaviorEditDialog'
export { SequencePasteDialog, type SequencePasteDialogProps } from './behavior-dialogs/SequencePasteDialog'
export { TextInputPresetDialog, type TextInputPresetDialogProps } from './behavior-dialogs/TextInputPresetDialog'

function rightModifierGlyph(key: string, platform: Platform) {
  if (platform === 'macos') {
    if (key === 'RAlt') return 'Opt'
    if (key === 'RWin') return 'Cmd'
    return 'Ctrl'
  }
  if (key === 'RAlt') return 'Alt'
  if (key === 'RWin') return 'Win'
  return 'Ctrl'
}

type BehaviorEditorProps<Id extends string> = {
  editorRef: RefObject<HTMLElement>
  attention: boolean
  platform: Platform
  button: MappingInput<Id>
  trigger: TriggerType
  behaviors: Behavior[]
  onApplyCommonBehavior: (preset: CommonBehaviorPreset) => void
  onAddAdvancedBehavior: (type: AdvancedBehaviorType) => void
  onRemoveBehavior: (behaviorId: string) => void
  onMoveBehavior: (behaviorId: string, direction: -1 | 1) => void
  onEditBehavior: (behaviorId: string) => void
  onReturnToMappings: () => void
  onCopySequence: () => void
  onPasteSequence: () => void
  onClearSequence: () => void
}

type BehaviorActionButtonProps = {
  icon: ReactNode
  label: string
  detail?: string
  onClick: () => void
}

function BehaviorActionButton({ icon, label, detail, onClick }: BehaviorActionButtonProps) {
  return (
    <button type="button" className="behavior-action-button" onClick={onClick}>
      <span className="behavior-action-icon">{icon}</span>
      <span className="behavior-action-copy">
        <strong>{label}</strong>
        {detail && <small>{detail}</small>}
      </span>
    </button>
  )
}

export function BehaviorEditor<Id extends string>({
  editorRef,
  attention,
  platform,
  button,
  trigger,
  behaviors,
  onApplyCommonBehavior,
  onAddAdvancedBehavior,
  onRemoveBehavior,
  onMoveBehavior,
  onEditBehavior,
  onReturnToMappings,
  onCopySequence,
  onPasteSequence,
  onClearSequence,
}: BehaviorEditorProps<Id>) {
  const [activeTab, setActiveTab] = useState<BehaviorEditorTab>('common')
  const tabId = `behavior-${button.id}-${trigger}`
  return (
    <section
      ref={editorRef}
      className={`behavior-editor ${attention ? 'attention' : ''}`}
      aria-label={`${button.label}${mappingTriggerLabel(button, trigger)}行为配置`}
    >
      {button.id === 'voice' && (
        <details className="voice-button-guidance">
          <summary>
            <span>
              语音键不建议配置双击/长按事件。切换语音输入法麦克风为{' '}
              <strong>{platform === 'windows' ? 'Quarbor Virtual Microphone' : 'MiRemoteV 2ch'}</strong>
            </span>
            <ChevronDown size={16} aria-hidden="true" />
          </summary>
          <div className="voice-button-guidance-content">
            <div>
              <strong>语音键配置建议</strong>
              <p>
                建议只配置单击行为，映射到语音输入使用的修饰键。这样长按语音键时，会持续按住单击行为映射的修饰键，无需另设长按行为。
              </p>
              <p>
                <strong>不建议配置双击或长按事件。</strong>
              </p>
              <p>受遥控器硬件限制，只有长按语音键时才会产生音频流。</p>
            </div>
            <div>
              <strong>切换语音输入法的麦克风</strong>
              <p>
                请在语音输入法中将麦克风设为{' '}
                <strong>{platform === 'windows' ? 'Quarbor Virtual Microphone' : 'MiRemoteV 2ch'}</strong>
                ，以接收遥控器语音。
              </p>
              <p>豆包输入法：设置 → 语音输入 → 麦克风选择。</p>
            </div>
          </div>
        </details>
      )}
      <div className="behavior-editor-body">
        <section className="behavior-current-panel" aria-labelledby={`${tabId}-current-title`}>
          <div className="behavior-column-heading behavior-sequence-heading">
            <h3 id={`${tabId}-current-title`}>当前序列</h3>
            <span>
              {button.label} · {mappingTriggerLabel(button, trigger)}
            </span>
            <div className="behavior-sequence-actions">
              <button type="button" className="reset-button" onClick={onCopySequence}>
                <Copy size={13} /> 复制序列
              </button>
              <button type="button" className="reset-button" onClick={onPasteSequence}>
                <ClipboardPaste size={13} /> 粘贴序列
              </button>
              <button
                type="button"
                className="reset-button"
                disabled={behaviors.length === 0}
                onClick={onClearSequence}
              >
                <Trash2 size={13} /> 清除序列
              </button>
            </div>
          </div>
          <div className="behavior-list">
            {behaviors.length === 0 && (
              <div className="behavior-empty">
                {trigger === 'click' || button.inheritDefault ? (button.originalLabel ?? '保留原按键') : '尚未设置'}
              </div>
            )}
            {behaviors.map((behavior, index) => (
              <BehaviorItem
                platform={platform}
                key={behavior.id}
                behavior={behavior}
                index={index}
                total={behaviors.length}
                onRemove={onRemoveBehavior}
                onMove={onMoveBehavior}
                onEdit={onEditBehavior}
              />
            ))}
          </div>
        </section>
        <section className="behavior-actions" aria-label="选择行为">
          <div className="behavior-column-heading">
            <h3>可选行为</h3>
          </div>
          <div className="behavior-editor-head">
            <div className="behavior-editor-head-actions">
              <div className="behavior-tabs" role="tablist" aria-label="行为分类">
                {(
                  [
                    ['common', '常用'],
                    ['navigation', '导航编辑'],
                    ['media', '媒体控制'],
                    ['advanced', '追加步骤'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    id={`${tabId}-${id}-tab`}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === id}
                    aria-controls={`${tabId}-${id}-panel`}
                    className={activeTab === id ? 'active' : ''}
                    onClick={() => setActiveTab(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="icon-button behavior-return-button"
                title="返回选中触发项"
                aria-label="返回选中触发项"
                onClick={onReturnToMappings}
              >
                <ArrowUp size={15} />
              </button>
            </div>
          </div>
          <div
            id={`${tabId}-${activeTab}-panel`}
            role="tabpanel"
            aria-labelledby={`${tabId}-${activeTab}-tab`}
            className="behavior-action-grid"
          >
            {activeTab === 'common' && (
              <>
                <BehaviorActionButton
                  icon={<RotateCcw size={17} />}
                  label={
                    trigger === 'click' || button.inheritDefault
                      ? (button.originalLabel ?? '保留原按键')
                      : '清除触发方式'
                  }
                  detail={
                    trigger === 'click' || button.inheritDefault
                      ? (button.originalDescription ?? '使用遥控器原始输入')
                      : '移除当前触发行为'
                  }
                  onClick={() => onApplyCommonBehavior('original')}
                />
                <BehaviorActionButton
                  icon={<Ban size={17} />}
                  label="禁用此触发方式"
                  detail="不发送任何输入"
                  onClick={() => onApplyCommonBehavior('disabled')}
                />
                <BehaviorActionButton
                  icon={<kbd>Esc</kbd>}
                  label="返回 / 关闭"
                  onClick={() => onApplyCommonBehavior('escape')}
                />
                <BehaviorActionButton
                  icon={<kbd>Enter</kbd>}
                  label="确认 / 回车"
                  onClick={() => onApplyCommonBehavior('enter')}
                />
                <BehaviorActionButton
                  icon={<kbd>Space</kbd>}
                  label="空格"
                  onClick={() => onApplyCommonBehavior('space')}
                />
                {rightModifierChoices().map(({ preset, key }) => (
                  <BehaviorActionButton
                    key={preset}
                    icon={<kbd>{rightModifierGlyph(key, platform)}</kbd>}
                    label={keyDisplayName(key, platform)}
                    onClick={() => onApplyCommonBehavior(preset)}
                  />
                ))}
                <BehaviorActionButton
                  icon={<ArrowLeft size={17} />}
                  label="上一标签页"
                  detail={`${keyDisplayName('Ctrl', platform)} + Shift + Tab`}
                  onClick={() => onApplyCommonBehavior('previousTab')}
                />
                <BehaviorActionButton
                  icon={<ArrowRight size={17} />}
                  label="下一标签页"
                  detail={`${keyDisplayName('Ctrl', platform)} + Tab`}
                  onClick={() => onApplyCommonBehavior('nextTab')}
                />
                {macosShortcutPresets(platform).map(action => (
                  <BehaviorActionButton
                    key={action.preset}
                    icon={<Keyboard size={17} />}
                    label={action.name}
                    detail={action.description}
                    onClick={() => onApplyCommonBehavior(action.preset)}
                  />
                ))}
                <BehaviorActionButton
                  icon={<ClipboardPaste size={17} />}
                  label="输入文本并回车"
                  detail="等待 30 毫秒后回车"
                  onClick={() => onApplyCommonBehavior('textAndEnter')}
                />
                <BehaviorActionButton
                  icon={<Trash2 size={17} />}
                  label="删除全部文本"
                  detail={`${keyDisplayName(platform === 'macos' ? 'Win' : 'Ctrl', platform)}+A，等待 30 毫秒后 ${keyDisplayName(platform === 'macos' ? 'Win' : 'Ctrl', platform)}+X`}
                  onClick={() => onApplyCommonBehavior('deleteAllText')}
                />
                <BehaviorActionButton
                  icon={<Keyboard size={17} />}
                  label="其他按键 / 组合键"
                  detail="直接录入目标按键"
                  onClick={() => onApplyCommonBehavior('customKey')}
                />
                <BehaviorActionButton
                  icon={<Copy size={17} />}
                  label="复制"
                  detail={`${keyDisplayName(platform === 'macos' ? 'Win' : 'Ctrl', platform)} + C`}
                  onClick={() => onApplyCommonBehavior('copy')}
                />
                <BehaviorActionButton
                  icon={<ClipboardPaste size={17} />}
                  label="粘贴"
                  detail={`${keyDisplayName(platform === 'macos' ? 'Win' : 'Ctrl', platform)} + V`}
                  onClick={() => onApplyCommonBehavior('pasteShortcut')}
                />
                <BehaviorActionButton
                  icon={<ClipboardCopy size={17} />}
                  label="写入剪贴板"
                  detail="仅写入文本，不粘贴"
                  onClick={() => onApplyCommonBehavior('copyText')}
                />
                <BehaviorActionButton
                  icon={<Terminal size={17} />}
                  label="执行命令"
                  onClick={() => onApplyCommonBehavior('runCommand')}
                />
                <BehaviorActionButton
                  icon={<Send size={17} />}
                  label="发送 HTTP 请求"
                  onClick={() => onApplyCommonBehavior('httpRequest')}
                />
                <BehaviorActionButton
                  icon={<FolderOpen size={17} />}
                  label="打开应用"
                  onClick={() => onApplyCommonBehavior('openApp')}
                />
                <BehaviorActionButton
                  icon={<Globe size={17} />}
                  label="打开网站"
                  onClick={() => onApplyCommonBehavior('openWebsite')}
                />
              </>
            )}
            {activeTab === 'navigation' && (
              <>
                <BehaviorActionButton
                  icon={<kbd>↑</kbd>}
                  label="方向上"
                  onClick={() => onApplyCommonBehavior('arrowUp')}
                />
                <BehaviorActionButton
                  icon={<kbd>↓</kbd>}
                  label="方向下"
                  onClick={() => onApplyCommonBehavior('arrowDown')}
                />
                <BehaviorActionButton
                  icon={<kbd>←</kbd>}
                  label="方向左"
                  onClick={() => onApplyCommonBehavior('arrowLeft')}
                />
                <BehaviorActionButton
                  icon={<kbd>→</kbd>}
                  label="方向右"
                  onClick={() => onApplyCommonBehavior('arrowRight')}
                />
                <BehaviorActionButton
                  icon={<kbd>Tab</kbd>}
                  label="切换焦点"
                  onClick={() => onApplyCommonBehavior('tab')}
                />
                <BehaviorActionButton
                  icon={<kbd>Back</kbd>}
                  label="向前删除"
                  onClick={() => onApplyCommonBehavior('backspace')}
                />
                <BehaviorActionButton
                  icon={<kbd>Del</kbd>}
                  label="向后删除"
                  onClick={() => onApplyCommonBehavior('delete')}
                />
                <BehaviorActionButton
                  icon={<kbd>Home</kbd>}
                  label="跳到开头"
                  onClick={() => onApplyCommonBehavior('keyHome')}
                />
                <BehaviorActionButton
                  icon={<kbd>End</kbd>}
                  label="跳到结尾"
                  onClick={() => onApplyCommonBehavior('keyEnd')}
                />
                <BehaviorActionButton
                  icon={<kbd>PgUp</kbd>}
                  label="向上翻页"
                  onClick={() => onApplyCommonBehavior('pageUp')}
                />
                <BehaviorActionButton
                  icon={<kbd>PgDn</kbd>}
                  label="向下翻页"
                  onClick={() => onApplyCommonBehavior('pageDown')}
                />
                {(platform === 'windows' || platform === 'macos') && (
                  <>
                    <BehaviorActionButton
                      icon={<ArrowUp size={17} />}
                      label="鼠标滚轮向上"
                      onClick={() => onApplyCommonBehavior('wheelUp')}
                    />
                    <BehaviorActionButton
                      icon={<ArrowDown size={17} />}
                      label="鼠标滚轮向下"
                      onClick={() => onApplyCommonBehavior('wheelDown')}
                    />
                    <BehaviorActionButton
                      icon={<ArrowLeft size={17} />}
                      label="鼠标滚轮向左"
                      onClick={() => onApplyCommonBehavior('wheelLeft')}
                    />
                    <BehaviorActionButton
                      icon={<ArrowRight size={17} />}
                      label="鼠标滚轮向右"
                      onClick={() => onApplyCommonBehavior('wheelRight')}
                    />
                    <BehaviorActionButton
                      icon={<MousePointer2 size={17} />}
                      label="鼠标左键"
                      onClick={() => onApplyCommonBehavior('mouseLeft')}
                    />
                    <BehaviorActionButton
                      icon={<MousePointer2 size={17} />}
                      label="鼠标右键"
                      onClick={() => onApplyCommonBehavior('mouseRight')}
                    />
                    <BehaviorActionButton
                      icon={<MoveUp size={17} />}
                      label="光标上移"
                      detail={`默认 ${defaultCursorDistance} 像素`}
                      onClick={() => onApplyCommonBehavior('cursorUp')}
                    />
                    <BehaviorActionButton
                      icon={<MoveDown size={17} />}
                      label="光标下移"
                      detail={`默认 ${defaultCursorDistance} 像素`}
                      onClick={() => onApplyCommonBehavior('cursorDown')}
                    />
                    <BehaviorActionButton
                      icon={<MoveLeft size={17} />}
                      label="光标左移"
                      detail={`默认 ${defaultCursorDistance} 像素`}
                      onClick={() => onApplyCommonBehavior('cursorLeft')}
                    />
                    <BehaviorActionButton
                      icon={<MoveRight size={17} />}
                      label="光标右移"
                      detail={`默认 ${defaultCursorDistance} 像素`}
                      onClick={() => onApplyCommonBehavior('cursorRight')}
                    />
                  </>
                )}
              </>
            )}
            {activeTab === 'media' && (
              <>
                <BehaviorActionButton
                  icon={<Play size={17} />}
                  label="播放 / 暂停"
                  onClick={() => onApplyCommonBehavior('mediaPlayPause')}
                />
                <BehaviorActionButton
                  icon={<SkipBack size={17} />}
                  label="上一首"
                  onClick={() => onApplyCommonBehavior('mediaPrevious')}
                />
                <BehaviorActionButton
                  icon={<SkipForward size={17} />}
                  label="下一首"
                  onClick={() => onApplyCommonBehavior('mediaNext')}
                />
                {platform === 'windows' && (
                  <BehaviorActionButton
                    icon={<Square size={17} />}
                    label="停止播放"
                    onClick={() => onApplyCommonBehavior('mediaStop')}
                  />
                )}
                <BehaviorActionButton
                  icon={<Volume2 size={17} />}
                  label="增大音量"
                  onClick={() => onApplyCommonBehavior('volumeUp')}
                />
                <BehaviorActionButton
                  icon={<Volume1 size={17} />}
                  label="减小音量"
                  onClick={() => onApplyCommonBehavior('volumeDown')}
                />
                <BehaviorActionButton
                  icon={<VolumeX size={17} />}
                  label="静音"
                  onClick={() => onApplyCommonBehavior('volumeMute')}
                />
              </>
            )}
            {activeTab === 'advanced' && (
              <>
                <BehaviorActionButton
                  icon={<Keyboard size={17} />}
                  label="模拟输入文字"
                  onClick={() => onAddAdvancedBehavior('typeText')}
                />
                <BehaviorActionButton
                  icon={<FolderOpen size={17} />}
                  label="打开文件或文件夹"
                  onClick={() => onAddAdvancedBehavior('openPath')}
                />
                <BehaviorActionButton
                  icon={<Keyboard size={17} />}
                  label="按键 / 组合键"
                  onClick={() => onAddAdvancedBehavior('key')}
                />
                <BehaviorActionButton
                  icon={<ClipboardPaste size={17} />}
                  label="粘贴文本"
                  onClick={() => onAddAdvancedBehavior('paste')}
                />
                <BehaviorActionButton
                  icon={<ClipboardCopy size={17} />}
                  label="写入剪贴板"
                  onClick={() => onAddAdvancedBehavior('copyText')}
                />
                <BehaviorActionButton
                  icon={<Clock3 size={17} />}
                  label="等待"
                  onClick={() => onAddAdvancedBehavior('delay')}
                />
                <BehaviorActionButton
                  icon={<Terminal size={17} />}
                  label="执行命令"
                  onClick={() => onAddAdvancedBehavior('runCommand')}
                />
                <BehaviorActionButton
                  icon={<Send size={17} />}
                  label="发送 HTTP 请求"
                  onClick={() => onAddAdvancedBehavior('httpRequest')}
                />
                <BehaviorActionButton
                  icon={<FolderOpen size={17} />}
                  label="打开应用"
                  onClick={() => onAddAdvancedBehavior('openApp')}
                />
                <BehaviorActionButton
                  icon={<Globe size={17} />}
                  label="打开网站"
                  onClick={() => onAddAdvancedBehavior('openWebsite')}
                />
                <BehaviorActionButton
                  icon={<ClipboardList size={17} />}
                  label="剪贴板浮窗"
                  onClick={() => onAddAdvancedBehavior('clipboardOverlay')}
                />
              </>
            )}
          </div>
        </section>
      </div>
    </section>
  )
}

type BehaviorEditorTab = 'common' | 'navigation' | 'media' | 'advanced'

type BehaviorItemProps = {
  platform: Platform
  behavior: Behavior
  index: number
  total: number
  onRemove: (behaviorId: string) => void
  onMove: (behaviorId: string, direction: -1 | 1) => void
  onEdit: (behaviorId: string) => void
}

function BehaviorItem({ platform, behavior, index, total, onRemove, onMove, onEdit }: BehaviorItemProps) {
  const editable = behavior.type !== 'disabled'
  return (
    <div className="behavior-item">
      <span className="behavior-item-index">{String(index + 1).padStart(2, '0')}</span>
      <button type="button" className="behavior-item-summary" disabled={!editable} onClick={() => onEdit(behavior.id)}>
        <span className="behavior-type-label">{behaviorTypeLabels[behavior.type]}</span>
        <strong>{behaviorSummary(behavior, platform)}</strong>
      </button>
      <div className="behavior-item-actions">
        {editable && (
          <button
            type="button"
            className="icon-button"
            title="编辑"
            aria-label="编辑行为"
            onClick={() => onEdit(behavior.id)}
          >
            <Pencil size={14} />
          </button>
        )}
        <button
          type="button"
          className="icon-button"
          title="上移"
          aria-label="上移行为"
          disabled={index === 0}
          onClick={() => onMove(behavior.id, -1)}
        >
          <ArrowUp size={14} />
        </button>
        <button
          type="button"
          className="icon-button"
          title="下移"
          aria-label="下移行为"
          disabled={index === total - 1}
          onClick={() => onMove(behavior.id, 1)}
        >
          <ArrowDown size={14} />
        </button>
        <button
          type="button"
          className="icon-button"
          title="删除"
          aria-label="删除行为"
          onClick={() => onRemove(behavior.id)}
        >
          <Trash2 size={14} />
        </button>
      </div>
    </div>
  )
}
