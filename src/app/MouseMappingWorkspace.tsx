import type { ChangeEvent, MutableRefObject, RefObject } from 'react'
import type { AppPage, MacPermissions, MappingEditorStyle, Platform } from '../appTypes'
import type { InputId } from '../behaviorModel'
import { BehaviorHistoryActions } from '../components/BehaviorHistoryActions'
import type { DeviceStatus } from '../components/DeviceRail'
import { MappingFlowPage } from '../components/MappingFlowPage'
import { MappingOptions } from '../components/MappingOptions'
import { MappingPage } from '../components/MappingPage'
import { MouseApplicationProfileToolbar } from '../components/MouseApplicationProfileToolbar'
import { mouseInputs } from '../components/MouseMapping'
import { QuickOverlayConfigurator } from '../components/QuickOverlayConfigurator'
import { getStoredDeviceInput } from '../deviceInputSelection'
import { buildWorkspaceDeviceOptions, systemMouseCardId } from '../devices/integration/model'
import type { DeviceController } from '../devices/integration/useDeviceInstances'
import { devices } from '../devices/registry'
import type { useForegroundApplications } from '../useForegroundApplications'
import type { MouseProfilesController } from './useMouseProfiles'

export type MouseMappingWorkspaceProps = {
  nativeRuntime: boolean
  platform: Platform
  debugMode: boolean
  mappingStyle: MappingEditorStyle
  onMappingStyleChange: (style: MappingEditorStyle) => void
  macPermissions: MacPermissions
  systemProbeState: 'loading' | 'ready' | 'error'
  inputAuthorizationStale: boolean
  deviceInstances: DeviceController
  foregroundApplications: ReturnType<typeof useForegroundApplications>
  mouseProfiles: MouseProfilesController
  mappingMainRef: RefObject<HTMLElement>
  behaviorEditorRef: RefObject<HTMLElement>
  rowRefs: MutableRefObject<Partial<Record<InputId, HTMLElement>>>
  mappingFileInputRef: RefObject<HTMLInputElement>
  onOpenMappingImport: () => void
  onImportMappings: (event: ChangeEvent<HTMLInputElement>) => Promise<void>
  onExportMappings: () => Promise<void>
  onNavigateToPage: (page: AppPage) => void
  onSelectInstance: (id: string | null) => void
  onOpenDeviceSettings: () => void
  showBehaviorToast: (message: string) => void
}

export function MouseMappingWorkspace({
  nativeRuntime,
  platform,
  debugMode,
  mappingStyle,
  onMappingStyleChange,
  macPermissions,
  systemProbeState,
  inputAuthorizationStale,
  deviceInstances,
  foregroundApplications,
  mouseProfiles,
  mappingMainRef,
  behaviorEditorRef,
  rowRefs,
  mappingFileInputRef,
  onOpenMappingImport,
  onImportMappings,
  onExportMappings,
  onNavigateToPage,
  onSelectInstance,
  onOpenDeviceSettings,
  showBehaviorToast,
}: MouseMappingWorkspaceProps) {
  if (mouseProfiles.isEditingQuickMappingProfile && mouseProfiles.permanentMappingProfile) {
    const triggerBinding = mouseProfiles.findDeviceQuickTrigger(mouseProfiles.activeMappingProfile.id)
    return (
      <QuickOverlayConfigurator
        key={mouseProfiles.activeMappingProfile.id}
        deviceKind={mouseProfiles.selectedDeviceId}
        deviceName={mouseProfiles.isMouse ? '系统鼠标' : mouseProfiles.selectedDevice.name}
        profileId={mouseProfiles.activeMappingProfile.id}
        profileName={mouseProfiles.activeMappingProfile.name}
        promptMode={Boolean(mouseProfiles.activeMappingProfile.promptMode)}
        triggerInput={triggerBinding?.inputId}
        triggerType={triggerBinding?.trigger ?? 'click'}
        inputs={mouseProfiles.isMouse ? mouseInputs : mouseProfiles.editableButtons}
        behaviors={mouseProfiles.behaviors}
        platform={platform}
        onChange={mouseProfiles.updateWorkflow}
        onBindTrigger={(inputId, nextTrigger) =>
          mouseProfiles.bindDeviceQuickTrigger(mouseProfiles.activeMappingProfile.id, inputId, nextTrigger)
        }
        onTogglePromptMode={mouseProfiles.toggleQuickMappingPromptMode}
        onRename={mouseProfiles.renameMappingProfile}
        onDuplicate={mouseProfiles.duplicateMappingProfile}
        onDelete={mouseProfiles.deleteMappingProfile}
        onClose={() => mouseProfiles.switchMappingProfile(mouseProfiles.permanentMappingProfile.id)}
        history={{
          canUndo: mouseProfiles.canUndoBehavior,
          canRedo: mouseProfiles.canRedoBehavior,
          onUndo: mouseProfiles.undoBehaviorChange,
          onRedo: mouseProfiles.redoBehaviorChange,
        }}
      />
    )
  }

  const deviceStatus: DeviceStatus = {
    title: '鼠标状态',
    rows: [
      {
        label: '输入权限',
        value: !nativeRuntime
          ? '浏览器预览'
          : platform === 'macos'
            ? systemProbeState === 'loading'
              ? '检测中'
              : systemProbeState === 'error'
                ? '检测失败'
                : macPermissions.inputMonitoring && macPermissions.accessibility && !inputAuthorizationStale
                  ? '已授权'
                  : '待授权'
            : platform === 'windows'
              ? '无需授权'
              : '不支持',
        tone:
          nativeRuntime && platform === 'macos'
            ? systemProbeState === 'ready' &&
              macPermissions.inputMonitoring &&
              macPermissions.accessibility &&
              !inputAuthorizationStale
              ? 'ready'
              : 'warning'
            : undefined,
      },
    ],
    toggle: { checked: mouseProfiles.mouseEnabled, onChange: () => mouseProfiles.setMouseEnabled(value => !value) },
    onOpenSettings: onOpenDeviceSettings,
  }

  const MappingPageComponent = mappingStyle === 'flow' ? MappingFlowPage : MappingPage

  const profileControls = (
    <MouseApplicationProfileToolbar
      profiles={mouseProfiles.deviceProfiles}
      activeProfileId={mouseProfiles.activeProfileId}
      applications={foregroundApplications}
      editingApplicationId={mouseProfiles.mouseEditingApplicationId}
      autoSwitching={mouseProfiles.mouseApplicationProfileSwitching}
      native={nativeRuntime}
      platform={platform}
      onAddApplication={mouseProfiles.addMouseApplication}
      onSelectApplication={mouseProfiles.selectMouseApplication}
      onSwitchProfile={mouseProfiles.switchMouseProfile}
      onToggle={() => mouseProfiles.setMouseApplicationProfileSwitching(value => !value)}
      onCreate={mouseProfiles.createMappingProfileFromScratch}
      onCreateQuick={mouseProfiles.createQuickMappingProfileFromToolbar}
      quickProfileCount={mouseProfiles.deviceProfiles.filter(item => item.quick).length}
      onOpenQuickOverlay={() => {
        const existing = mouseProfiles.deviceProfiles.find(item => item.quick)
        if (existing) mouseProfiles.switchMouseProfile(existing.id)
        else mouseProfiles.createQuickMappingProfileFromToolbar()
      }}
      onDuplicate={mouseProfiles.duplicateMappingProfile}
      onRename={mouseProfiles.renameMappingProfile}
      onDelete={mouseProfiles.deleteMappingProfile}
      onRemoveApplication={mouseProfiles.mouseEditingApplicationId ? mouseProfiles.removeMouseApplication : undefined}
    />
  )

  const mappingActions = (
    <div className="mapping-context-actions">
      <BehaviorHistoryActions
        canUndo={mouseProfiles.canUndoBehavior}
        canRedo={mouseProfiles.canRedoBehavior}
        onUndo={mouseProfiles.undoBehaviorChange}
        onRedo={mouseProfiles.redoBehaviorChange}
      />
      <span role="status" className={`auto-save-state ${mouseProfiles.autoSaveState}`}>
        {mouseProfiles.autoSaveState === 'error'
          ? '应用失败'
          : mouseProfiles.autoSaveState === 'saving'
            ? '保存中'
            : !nativeRuntime
              ? '已保存 · 预览'
              : mouseProfiles.enabled && (!mouseProfiles.isMouse || mouseProfiles.mouseEnabled)
                ? '已保存并生效'
                : '已保存 · 未开启'}
      </span>
      {mouseProfiles.autoSaveState === 'error' && (
        <button type="button" className="reset-button" onClick={() => mouseProfiles.setApplyRetry(value => value + 1)}>
          重试
        </button>
      )}
      <MappingOptions
        onImport={onOpenMappingImport}
        onExport={onExportMappings}
        onReset={mouseProfiles.resetMappings}
        flowEditor={mappingStyle === 'flow'}
        onFlowEditorChange={enabled => onMappingStyleChange(enabled ? 'flow' : 'legacy')}
      />
      <input
        ref={mappingFileInputRef}
        className="mapping-file-input"
        type="file"
        accept=".json,application/json"
        onChange={event => void onImportMappings(event)}
      />
    </div>
  )

  return (
    <MappingPageComponent
      activeDeviceId={mouseProfiles.selectedDeviceId === 'mouse' ? systemMouseCardId : undefined}
      deviceOptions={buildWorkspaceDeviceOptions(deviceInstances.snapshot.store.instances)}
      onSelectDevice={id => {
        if (id === systemMouseCardId) {
          mouseProfiles.setSelectedDeviceId('mouse')
          const mouseDevice = devices.find(d => d.id === 'mouse')!
          mouseProfiles.selectBehaviorTarget(getStoredDeviceInput(mouseDevice.id, mouseDevice.inputIds), 'click', false)
          onNavigateToPage('mapping')
          return
        }
        onNavigateToPage('home')
        onSelectInstance(id)
      }}
      onBackToDevices={() => onNavigateToPage('home')}
      onOpenSettings={onOpenDeviceSettings}
      profileControls={profileControls}
      debugMode={debugMode}
      selectedDeviceId={mouseProfiles.selectedDeviceId}
      selectBehaviorTarget={mouseProfiles.selectBehaviorTarget}
      activeId={mouseProfiles.activeId}
      mappingMainRef={mappingMainRef}
      deviceStatus={deviceStatus}
      isMouse={mouseProfiles.isMouse}
      selectedBehavior={mouseProfiles.selectedBehavior}
      adjustPreviewBattery={() => {}}
      editableButtons={mouseProfiles.editableButtons}
      pressedId={null}
      behaviors={mouseProfiles.behaviors}
      inputWarnings={mouseProfiles.mappingInputWarnings}
      onWorkflowChange={mouseProfiles.updateWorkflow}
      onRequestProfileSwitch={mouseProfiles.requestProfileSwitch}
      platform={platform}
      showRemoteKeyGrid={mouseProfiles.showRemoteKeyGrid}
      showMouseKeyGrid={mouseProfiles.showMouseKeyGrid}
      rowRefs={rowRefs}
      toolbar={<div className="key-picker-actions">{mappingActions}</div>}
      behaviorEditorProps={{
        editorRef: behaviorEditorRef,
        attention: mouseProfiles.behaviorEditorAttention,
        platform,
        button: mouseProfiles.selectedButton,
        trigger: mouseProfiles.selectedBehavior.trigger,
        behaviors:
          mouseProfiles.behaviors[mouseProfiles.selectedBehavior.buttonId][mouseProfiles.selectedBehavior.trigger],
        onApplyCommonBehavior: mouseProfiles.applyCommonBehavior,
        onAddAdvancedBehavior: type => mouseProfiles.beginBehaviorDraft(type, 'append'),
        onRemoveBehavior: mouseProfiles.removeBehavior,
        onMoveBehavior: mouseProfiles.moveSelectedBehavior,
        onEditBehavior: mouseProfiles.setEditingBehaviorId,
        onReturnToMappings: mouseProfiles.returnToSelectedMapping,
        onCopySequence: () => void mouseProfiles.copySelectedSequence(),
        onPasteSequence: () => mouseProfiles.setSequencePasteOpen(true),
        onClearSequence: () => {
          const current = mouseProfiles.profileStateRef.current.behaviors[mouseProfiles.selectedBehavior.buttonId]
          if (
            mouseProfiles.updateWorkflow(mouseProfiles.selectedBehavior.buttonId, {
              ...current,
              [mouseProfiles.selectedBehavior.trigger]: [],
            }) === false
          )
            return
          mouseProfiles.clearBehaviorEditingState()
          showBehaviorToast('当前序列已清除')
        },
      }}
      remoteView={mouseProfiles.selectedDevice.remoteView}
      quickOverlayContext={mouseProfiles.mappingQuickOverlayContext}
    />
  )
}
