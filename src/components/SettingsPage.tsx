import type { ReactNode } from 'react'
import {
  ArrowLeft,
  DatabaseBackup,
  ExternalLink,
  FileText,
  Info,
  LayoutDashboard,
  Monitor,
  Moon,
  Power,
  RotateCcw,
  ShieldCheck,
  Sun,
} from 'lucide-react'
import { DataBackupSettings } from './DataBackupSettings'
import type { DataBackupSettingsProps } from './DataBackupSettings'
import { SettingsHelp } from './SettingsHelp'
import { AutostartControl } from './AutostartControl'
import type { MacPermissionKind, MacPermissions, MappingEditorStyle, Platform } from '../appTypes'
import type { ThemePreference } from '../theme'
import { SelectControl } from './SelectControl'
import type { DriverActionKind, DriverState } from '../systemState'
import './SettingsPanelLayout.css'

export type SettingsSection = 'startup' | 'permissions' | 'remote' | 'backup' | 'cloud' | 'about'

type SettingsPageProps = {
  mappingStyle: MappingEditorStyle
  onMappingStyleChange: (style: MappingEditorStyle) => void
  theme?: ThemePreference
  onThemeChange?: (theme: ThemePreference) => void
  hideNavEnableSwitch?: boolean
  onOpenLogs?: () => void
  presentation?: 'page' | 'panel'
  onOpenConfigMigration: () => void
  debugMode: boolean
  onOpenDriverMigration: () => void
  onOpenLegacyCleanup: () => void
  onOpenWindowsAudioDriver: () => void
  onOpenVirtualAudioUpgrade: () => void
  onOpenUserGuide: () => void
  onOpenDevtools: () => void
  onBack: () => void
  aboutContent: ReactNode
  cloudContent?: ReactNode
  localDataResetContent?: ReactNode
  section: SettingsSection
  onSectionChange: (section: SettingsSection) => void
  enabled: boolean
  onToggleEnabled: () => void
  platform: Platform
  nativeRuntime: boolean
  showRecordingOverlay: boolean
  onShowRecordingOverlayChange: (value: boolean) => void
  showRemoteKeyGrid: boolean
  onShowRemoteKeyGridChange: (value: boolean) => void
  systemProbeState: 'loading' | 'ready' | 'error'
  permissions: MacPermissions
  inputAuthorizationStale: boolean
  inputDriver: DriverState
  audioDriver: DriverState
  onAudioAction: (action: DriverActionKind) => void
  stretchCompensation: boolean
  stretchError: string
  stretchUpdating: boolean
  onStretchCompensationChange: (enabled: boolean) => void
  audioRestarting: boolean
  audioRestartError: string
  onRestartAudio: () => void
  onProbeAudio: () => void
  onOpenSound: () => void
  onOpenManagedDriverCleanup: () => void
  onOpenSignalMonitor: () => void
  signalMonitorOpening: boolean
  signalMonitorError: string
  onRequestPermission: (kind: MacPermissionKind) => void
  onOpenSettings: (kind: MacPermissionKind) => void
  onRefresh: () => void
  backup: Omit<DataBackupSettingsProps, 'nativeRuntime'>
}

export function SettingsPage({
  mappingStyle,
  onMappingStyleChange,
  theme = 'light',
  onThemeChange,
  hideNavEnableSwitch = false,
  onOpenLogs,
  presentation = 'page',
  onOpenConfigMigration,
  debugMode,
  onOpenDriverMigration,
  onOpenLegacyCleanup,
  onOpenWindowsAudioDriver,
  onOpenVirtualAudioUpgrade,
  onOpenUserGuide,
  onOpenDevtools,
  onBack,
  aboutContent,
  cloudContent,
  localDataResetContent,
  section,
  onSectionChange,
  enabled,
  onToggleEnabled,
  platform,
  nativeRuntime,
  showRecordingOverlay,
  onShowRecordingOverlayChange,
  showRemoteKeyGrid,
  onShowRemoteKeyGridChange,
  systemProbeState,
  permissions,
  inputAuthorizationStale,
  inputDriver,
  audioDriver,
  onAudioAction,
  stretchCompensation,
  stretchError,
  stretchUpdating,
  onStretchCompensationChange,
  audioRestarting,
  audioRestartError,
  onRestartAudio,
  onProbeAudio,
  onOpenSound,
  onOpenManagedDriverCleanup,
  onOpenSignalMonitor,
  signalMonitorOpening,
  signalMonitorError,
  onRequestPermission,
  onOpenSettings,
  onRefresh,
  backup,
}: SettingsPageProps) {
  const currentSection = section
  const isStandaloneSection = currentSection === 'cloud' || currentSection === 'about'
  const sections = [
    { id: 'startup' as const, label: '启动设置', icon: <Power size={15} /> },
    { id: 'permissions' as const, label: '设备与权限', icon: <ShieldCheck size={15} /> },
    { id: 'remote' as const, label: '页面布局', icon: <LayoutDashboard size={15} /> },
    { id: 'backup' as const, label: '数据备份', icon: <DatabaseBackup size={15} /> },
  ]
  const loading = systemProbeState === 'loading'
  const failed = systemProbeState === 'error'
  const items = [
    {
      kind: 'inputMonitoring' as const,
      title: '输入监控',
      description: '读取设备按键，让自定义映射能够响应。',
      granted: permissions.inputMonitoring && !inputAuthorizationStale,
      stale: inputAuthorizationStale,
    },
    {
      kind: 'accessibility' as const,
      title: '辅助功能',
      description: '发送映射后的按键、快捷键和文本。',
      granted: permissions.accessibility,
      stale: false,
    },
  ]
  const audioInstalled = audioDriver.status === 'installed' || audioDriver.status === 'restartRequired'
  const audioBusy = audioRestarting || audioDriver.action.status === 'running' || audioDriver.status === 'checking'
  const audioStatus = !nativeRuntime
    ? '未检测'
    : audioRestarting
      ? '重启中…'
      : audioDriver.action.status === 'running'
        ? '等待授权…'
        : {
            unknown: '未检测',
            checking: '检测中',
            missing: '未安装',
            installed: '已安装',
            restartRequired: '需要重启',
            error: '操作失败',
          }[audioDriver.status]
  const audioError =
    audioRestartError || audioDriver.action.error || (audioDriver.status === 'error' ? audioDriver.message : undefined)
  const grantedCount = items.filter(item => item.granted).length
  const SectionHeading = presentation === 'page' ? 'h1' : 'h3'
  return (
    <div className={`settings-page settings-form-page${presentation === 'panel' ? ' settings-side-panel' : ''}`}>
      <div className={`settings-layout${isStandaloneSection ? ' is-standalone' : ''}`}>
        {!isStandaloneSection && (
          <nav className="settings-nav" aria-label="设置分类">
            {presentation === 'page' && (
              <button type="button" className="settings-nav-back" onClick={onBack}>
                <ArrowLeft size={16} aria-hidden="true" />
                <span>返回</span>
              </button>
            )}
            {sections.map(item => (
              <button
                key={item.id}
                id={`settings-nav-${item.id}`}
                type="button"
                aria-current={currentSection === item.id ? 'page' : undefined}
                aria-controls={`settings-panel-${item.id}`}
                onClick={() => onSectionChange(item.id)}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            ))}
            {!hideNavEnableSwitch && (
              <label className="settings-nav-enable-control">
                <span>软件总开关</span>
                <button
                  type="button"
                  className={`settings-nav-enable-switch ${enabled ? 'on' : ''}`}
                  aria-label="软件功能总开关"
                  title={`软件总开关 · ${enabled ? '已开启' : '已暂停'}`}
                  aria-pressed={enabled}
                  onClick={onToggleEnabled}
                >
                  <span />
                </button>
              </label>
            )}
          </nav>
        )}
        <div className="settings-panels">
          <section id="settings-panel-cloud" aria-label="账号与同步" hidden={currentSection !== 'cloud'}>
            {cloudContent}
          </section>
          <section id="settings-panel-about" aria-label="关于" hidden={currentSection !== 'about'}>
            {currentSection === 'about' && aboutContent}
          </section>
          <section
            id="settings-panel-backup"
            aria-labelledby="settings-nav-backup"
            hidden={currentSection !== 'backup'}
          >
            <SectionHeading className="settings-section-title">数据备份</SectionHeading>
            <DataBackupSettings {...backup} nativeRuntime={nativeRuntime} />
            {localDataResetContent}
            {debugMode && (
              <div className="settings-form-fields">
                <div className="settings-form-row">
                  <span className="settings-form-label">旧版配置：</span>
                  <div className="settings-form-control">
                    <button type="button" className="dialog-secondary" onClick={onOpenConfigMigration}>
                      数据迁移
                    </button>
                  </div>
                </div>
              </div>
            )}
          </section>
          <section
            id="settings-panel-startup"
            aria-labelledby="settings-nav-startup"
            hidden={currentSection !== 'startup'}
          >
            <SectionHeading className="settings-section-title">启动设置</SectionHeading>
            <AutostartControl supported={nativeRuntime && (platform === 'macos' || platform === 'windows')} />
          </section>
          <section
            id="settings-panel-permissions"
            aria-labelledby="settings-nav-permissions"
            hidden={currentSection !== 'permissions'}
          >
            <div className="settings-permissions-heading">
              <SectionHeading className="settings-section-title">设备与权限</SectionHeading>
              <button
                type="button"
                className="settings-refresh"
                aria-label={loading ? '正在检测系统权限' : '重新检测系统权限'}
                title={loading ? '检测中' : '重新检测'}
                aria-busy={loading}
                disabled={!nativeRuntime || loading || platform === 'unsupported'}
                onClick={onRefresh}
              >
                <RotateCcw size={14} />
              </button>
            </div>
            {!nativeRuntime && (
              <p className="permission-drag-note">
                <Info size={17} />
                浏览器预览无法检测或更改系统权限，请在桌面版中操作。
              </p>
            )}
            {platform === 'macos' ? (
              <>
                <div className="settings-form-fields">
                  {items.map(item => {
                    const known = nativeRuntime && !loading && !failed
                    const granted = known && item.granted
                    return (
                      <section
                        key={item.kind}
                        className="settings-form-row"
                        aria-labelledby={`permission-label-${item.kind}`}
                      >
                        <span id={`permission-label-${item.kind}`} className="settings-form-label">
                          {item.title}：
                        </span>
                        <div className="settings-form-control">
                          <span className={`settings-permission-status ${granted ? 'granted' : ''}`} aria-live="polite">
                            {!nativeRuntime
                              ? '未检测'
                              : loading
                                ? '检测中'
                                : failed
                                  ? '检测失败'
                                  : item.stale
                                    ? '需要重新授权'
                                    : granted
                                      ? '已授权'
                                      : '未授权'}
                          </span>
                          <button
                            type="button"
                            className="dialog-secondary"
                            disabled={!nativeRuntime || loading}
                            onClick={() => (granted ? onOpenSettings(item.kind) : onRequestPermission(item.kind))}
                          >
                            {granted ? '打开设置' : item.stale ? '重新授权' : '开始授权'}
                            <ExternalLink size={14} />
                          </button>
                          <SettingsHelp id={`permission-help-${item.kind}`} label={item.title}>
                            {item.description}
                          </SettingsHelp>
                        </div>
                      </section>
                    )
                  })}
                  <section className="settings-form-row" aria-labelledby="settings-audio-label">
                    <span id="settings-audio-label" className="settings-form-label">
                      虚拟麦克风：
                    </span>
                    <div className="settings-form-control">
                      <span>MiRemoteV 2ch</span>
                      <span
                        className={`settings-permission-status ${nativeRuntime && audioInstalled && !audioBusy ? 'granted' : ''}`}
                        aria-live="polite"
                      >
                        {audioStatus}
                      </span>
                      <button
                        type="button"
                        className={`dialog-secondary ${audioInstalled ? 'danger' : ''}`}
                        disabled={!nativeRuntime || audioBusy}
                        onClick={() => onAudioAction(audioInstalled ? 'uninstall' : 'install')}
                      >
                        {audioInstalled ? '卸载' : '安装驱动'}
                      </button>
                      <button
                        type="button"
                        className="dialog-secondary"
                        disabled={!nativeRuntime || !audioInstalled || audioBusy}
                        aria-busy={audioRestarting}
                        onClick={onRestartAudio}
                      >
                        {audioRestarting ? '重启中…' : '重启驱动'}
                      </button>
                      <button
                        type="button"
                        className="dialog-secondary"
                        disabled={!nativeRuntime || audioBusy}
                        onClick={onProbeAudio}
                      >
                        <RotateCcw size={14} />
                        重新检测
                      </button>
                      <span className="settings-control-tail">
                        <button
                          type="button"
                          className="dialog-secondary"
                          disabled={!nativeRuntime || audioBusy}
                          onClick={onOpenSound}
                        >
                          声音设置
                          <ExternalLink size={14} />
                        </button>
                        <SettingsHelp id="settings-audio-help" label="虚拟麦克风">
                          将支持语音的遥控器音频转发给语音输入法等应用。安装驱动后，还需在应用中选择 MiRemoteV 2ch
                          作为麦克风。切换声音设备后若没有声音，可点击“重启驱动”重新连接虚拟麦克风和遥控器；当前语音会中断，请连接恢复后再试。
                        </SettingsHelp>
                      </span>
                    </div>
                  </section>
                  <section className="settings-form-row" aria-labelledby="settings-audio-stretch-label">
                    <span id="settings-audio-stretch-label" className="settings-form-label">
                      语音补偿：
                    </span>
                    <div className="settings-form-control">
                      <label className="settings-checkbox">
                        <input
                          type="checkbox"
                          checked={stretchCompensation}
                          disabled={!nativeRuntime || stretchUpdating || audioBusy}
                          onChange={event => onStretchCompensationChange(event.target.checked)}
                        />
                        软件拉伸补偿（实验）
                      </label>
                      {stretchUpdating && <span role="status">正在应用…</span>}
                      <SettingsHelp id="settings-audio-stretch-help" label="软件拉伸补偿">
                        默认关闭，更改自动保存。实验性功能，会拉长收到的声音；收包不稳定时可能加重停顿或拖音，无法恢复缺失的字。出现卡顿加重时请关闭。请松开语音键、等待尾音结束后切换，下次讲话生效。
                      </SettingsHelp>
                      {stretchError && (
                        <span role="alert" className="settings-form-error">
                          {stretchError}
                        </span>
                      )}
                    </div>
                  </section>
                  <div className="settings-form-row">
                    <span className="settings-form-label">语音输入法：</span>
                    <div className="settings-form-control">
                      <span>麦克风请选择 MiRemoteV 2ch</span>
                      <SettingsHelp id="settings-audio-input-help" label="语音输入法麦克风设置">
                        豆包输入法：设置 → 语音输入 → 麦克风选择 → MiRemoteV
                        2ch。其他语音输入法请在各自的音频设置中选择此设备。
                      </SettingsHelp>
                    </div>
                  </div>
                </div>
                {nativeRuntime && audioError && (
                  <div className="permission-drag-note" role="alert">
                    <Info size={17} />
                    <div>
                      <strong>虚拟麦克风需要处理</strong>
                      <span>{audioError}</span>
                    </div>
                  </div>
                )}
                {grantedCount < 2 && (
                  <div className="permission-drag-note">
                    <Info size={17} />
                    <div>
                      <strong>{inputAuthorizationStale ? '需要重新授权当前应用' : '系统列表中没有 Axonkey？'}</strong>
                      <span>
                        {inputAuthorizationStale
                          ? (inputDriver.message ?? '当前应用的输入监控授权已失效，请重新授权后再使用按键映射。')
                          : '点击开始授权后，可通过授权小窗在 Finder 中定位应用，再将 Axonkey.app 拖入系统设置列表。'}
                      </span>
                    </div>
                  </div>
                )}
              </>
            ) : platform === 'windows' ? (
              <>
                <div className="settings-form-fields settings-device-fields">
                  <section className="settings-form-row" aria-labelledby="settings-user-guide-label">
                    <span id="settings-user-guide-label" className="settings-form-label">
                      使用指南：
                    </span>
                    <div className="settings-form-control">
                      <button type="button" className="dialog-secondary" onClick={onOpenUserGuide}>
                        打开指南
                      </button>
                    </div>
                  </section>
                  {debugMode && (
                    <section className="settings-form-row" aria-labelledby="settings-driver-migration-label">
                      <span id="settings-driver-migration-label" className="settings-form-label">
                        Quarbor HID Filter 驱动迁移：
                      </span>
                      <div className="settings-form-control">
                        <button
                          type="button"
                          className="dialog-secondary"
                          disabled={!nativeRuntime}
                          onClick={onOpenDriverMigration}
                        >
                          打开升级窗口
                        </button>
                      </div>
                    </section>
                  )}
                  {debugMode && (
                    <section className="settings-form-row" aria-labelledby="settings-legacy-cleanup-label">
                      <span id="settings-legacy-cleanup-label" className="settings-form-label">
                        旧驱动清理：
                      </span>
                      <div className="settings-form-control">
                        <button
                          type="button"
                          className="dialog-secondary"
                          disabled={!nativeRuntime}
                          onClick={onOpenLegacyCleanup}
                        >
                          打开旧驱动清理
                        </button>
                      </div>
                    </section>
                  )}
                  <section className="settings-form-row" aria-labelledby="settings-quarbor-cleanup-label">
                    <span id="settings-quarbor-cleanup-label" className="settings-form-label">
                      Quarbor Universal Keyboard 驱动：
                    </span>
                    <div className="settings-form-control">
                      <button
                        type="button"
                        className="dialog-secondary"
                        disabled={!nativeRuntime}
                        onClick={onOpenManagedDriverCleanup}
                      >
                        卸载已绑定设备驱动
                        <ExternalLink size={14} aria-hidden="true" />
                      </button>
                    </div>
                  </section>
                  <section className="settings-form-row" aria-labelledby="settings-windows-audio-label">
                    <span id="settings-windows-audio-label" className="settings-form-label">
                      虚拟麦克风：
                    </span>
                    <div className="settings-form-control">
                      <button type="button" className="dialog-secondary" onClick={onOpenWindowsAudioDriver}>
                        管理 Quarbor 驱动
                        <ExternalLink size={14} />
                      </button>
                    </div>
                  </section>
                  {debugMode && (
                    <section className="settings-form-row" aria-labelledby="settings-virtual-audio-upgrade-label">
                      <span id="settings-virtual-audio-upgrade-label" className="settings-form-label">
                        虚拟声卡升级：
                      </span>
                      <div className="settings-form-control">
                        <button
                          type="button"
                          className="dialog-secondary"
                          disabled={!nativeRuntime}
                          onClick={onOpenVirtualAudioUpgrade}
                        >
                          打开升级窗口
                        </button>
                      </div>
                    </section>
                  )}
                </div>
              </>
            ) : (
              <section className="settings-platform-note">
                <Info size={28} />
                <h3>当前系统暂不支持</h3>
                <p>请在 macOS 或 Windows 桌面版中配置系统权限。</p>
              </section>
            )}
            {platform === 'macos' && (
              <div className="settings-form-fields settings-device-fields">
                <section className="settings-form-row" aria-labelledby="settings-signal-label">
                  <span id="settings-signal-label" className="settings-form-label">
                    语音链路监测：
                  </span>
                  <div className="settings-form-control">
                    <button
                      type="button"
                      className="dialog-secondary"
                      disabled={!nativeRuntime || signalMonitorOpening}
                      aria-busy={signalMonitorOpening}
                      onClick={onOpenSignalMonitor}
                    >
                      {signalMonitorOpening ? '正在打开…' : '打开监测'}
                    </button>
                    <SettingsHelp id="settings-signal-help" label="语音链路监测">
                      查看遥控器蓝牙信号、语音收包速度、音频波形和应用音频队列的实时图表，排查卡顿与延迟。支持清空图表历史、标记位置和导出读数；清空历史不会清空音频队列。关闭窗口后停止监测。
                    </SettingsHelp>
                    {signalMonitorError && (
                      <span role="alert" className="settings-form-error">
                        {signalMonitorError}
                      </span>
                    )}
                  </div>
                </section>
              </div>
            )}
            {onOpenLogs && (
              <div className="settings-form-fields settings-device-fields">
                <section className="settings-form-row" aria-labelledby="settings-logs-label">
                  <span id="settings-logs-label" className="settings-form-label">
                    运行日志：
                  </span>
                  <div className="settings-form-control">
                    <button
                      type="button"
                      className="dialog-secondary"
                      disabled={!nativeRuntime}
                      title={nativeRuntime ? '打开日志目录' : '请在桌面应用中查看'}
                      onClick={onOpenLogs}
                    >
                      <FileText size={14} aria-hidden="true" />
                      打开日志目录
                    </button>
                  </div>
                </section>
              </div>
            )}
          </section>
          <section
            id="settings-panel-remote"
            aria-labelledby="settings-nav-remote"
            hidden={currentSection !== 'remote'}
          >
            <div className="settings-mouse-heading">
              <SectionHeading className="settings-section-title">页面布局</SectionHeading>
              <span>更改自动保存</span>
            </div>
            <div className="settings-form-fields">
              {onThemeChange && (
                <div className="settings-form-row">
                  <span id="settings-theme-label" className="settings-form-label">
                    外观主题：
                  </span>
                  <div className="settings-form-control">
                    <div className="ax-segmented" role="group" aria-labelledby="settings-theme-label">
                      {(
                        [
                          { id: 'light', label: '浅色', icon: Sun },
                          { id: 'dark', label: '深色', icon: Moon },
                          { id: 'system', label: '跟随系统', icon: Monitor },
                        ] as const
                      ).map(option => {
                        const Icon = option.icon
                        return (
                          <button
                            key={option.id}
                            type="button"
                            aria-pressed={theme === option.id}
                            onClick={() => onThemeChange(option.id)}
                          >
                            <Icon size={13} aria-hidden="true" />
                            {option.label}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                </div>
              )}
              <div className="settings-form-row">
                <label className="settings-form-label" htmlFor="settings-mapping-editor">
                  映射编辑器：
                </label>
                <div className="settings-form-control">
                  <SelectControl
                    id="settings-mapping-editor"
                    value={mappingStyle}
                    onChange={event => onMappingStyleChange(event.target.value === 'legacy' ? 'legacy' : 'flow')}
                  >
                    <option value="flow">新版流程图编辑器</option>
                    <option value="legacy">旧版列表编辑器</option>
                  </SelectControl>
                  <SettingsHelp id="mapping-editor-help" label="映射编辑器">
                    默认使用新版。读屏或纯键盘操作可选择旧版列表编辑器；选择自动保存，重启后仍然生效，不影响已有映射。
                  </SettingsHelp>
                </div>
              </div>
              <div className="settings-form-row">
                <span className="settings-form-label">录音悬浮窗：</span>
                <div className="settings-form-control">
                  <label className="settings-checkbox">
                    <input
                      type="checkbox"
                      checked={showRecordingOverlay}
                      onChange={event => onShowRecordingOverlayChange(event.target.checked)}
                    />
                    显示正在录音状态
                  </label>
                </div>
              </div>
              <div className="settings-form-row">
                <span className="settings-form-label">按键列表：</span>
                <div className="settings-form-control">
                  <label className="settings-checkbox">
                    <input
                      type="checkbox"
                      checked={showRemoteKeyGrid}
                      onChange={event => onShowRemoteKeyGridChange(event.target.checked)}
                    />
                    显示遥控器按键列表
                  </label>
                  <SettingsHelp id="remote-key-grid-help" label="显示遥控器按键列表">
                    默认开启。在映射页顶部显示所有遥控器按键；关闭后仍可通过左侧遥控器图选择按键。
                  </SettingsHelp>
                </div>
              </div>
              {debugMode && (
                <div className="settings-form-row" aria-labelledby="settings-devtools-label">
                  <span id="settings-devtools-label" className="settings-form-label">
                    开发者工具：
                  </span>
                  <div className="settings-form-control">
                    <button
                      type="button"
                      className="dialog-secondary"
                      disabled={!nativeRuntime}
                      onClick={onOpenDevtools}
                    >
                      打开 Web 开发者工具
                    </button>
                  </div>
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
