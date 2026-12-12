import { lazy, Suspense } from 'react'
import { createPortal } from 'react-dom'
import { Check } from 'lucide-react'
import type { AppPage, MacPermissions, ManagedDriverInstallOutcome, Platform } from '../appTypes'
import { AudioTestDialog } from '../components/AudioTestDialog'
import { BehaviorEditDialog, SequencePasteDialog, TextInputPresetDialog } from '../components/BehaviorEditor'
import { DriverMigrationFlow } from '../components/DriverMigrationDialog'
import { LegacyCleanupFlow } from '../components/LegacyCleanupDialog'
import { ManagedDriverCleanupDialog } from '../components/ManagedDriverCleanupDialog'
import { mouseInputs } from '../components/MouseMapping'
import { ProfileImportDialog } from '../components/ProfileImportDialog'
import { ProfileSwitchConfirmDialog } from '../components/ProfileSwitchConfirmDialog'
import { ProfileSwitchDeleteDialog } from '../components/ProfileSwitchDeleteDialog'
import type { SettingsSection } from '../components/SettingsPage'
import { UserGuideDialog } from '../components/UserGuideDialog'
import { VirtualAudioUpgradeDialog } from '../components/VirtualAudioUpgradeFlow'
import { WindowsAudioDriverDialog } from '../components/WindowsAudioDriverDialog'
import type { DeviceController } from '../devices/integration/useDeviceInstances'
import { deviceSettingsPages } from '../devices/pages'
import { deviceForInput } from '../devices/registry'
import { DeviceSettingsDrawer } from '../devices/shared/DeviceSettingsDrawer'
import type { useUserGuide } from '../hooks/useUserGuide'
import type { useWindowsAudioDriver } from '../hooks/useWindowsAudioDriver'
import type { PendingProfileImport } from './useAppBackup'
import type { MouseProfilesController } from './useMouseProfiles'
import type { SystemSettingsPage } from './useSystemAndDrivers'

const AgentConfigDialog = lazy(() =>
  import('../components/AgentConfigDialog').then(mod => ({ default: mod.AgentConfigDialog })),
)

export type AppModalsProps = {
  toast: string
  platform: Platform
  nativeRuntime: boolean
  macPermissions: MacPermissions
  deviceInstances: DeviceController
  mouseProfiles: MouseProfilesController
  pendingProfileImport: PendingProfileImport | null
  onCancelProfileImport: () => void
  onSaveImportedProfile: (name: string) => void
  deviceSettingsOpen: boolean
  onCloseDeviceSettings: () => void
  onOpenAudioDriver: () => void
  audioTestOpen: boolean
  audioTestInstanceId: string | null
  audioTestInstanceGain: number
  audioGain: number
  gainError: string
  onUpdateInstanceAudioGain: (gain: number) => void
  onUpdateAudioGain: (gain: number) => void
  onCloseAudioTest: () => void
  driverMigrationOpen: boolean
  onCloseDriverMigration: () => void
  virtualAudioUpgradeOpen: boolean
  onCloseVirtualAudioUpgrade: () => void
  userGuide: ReturnType<typeof useUserGuide>
  windowsAudioDriver: ReturnType<typeof useWindowsAudioDriver>
  windowsAudioDriverOpen: boolean
  onCloseWindowsAudioDriver: () => void
  managedDriverCleanupOpen: boolean
  onCloseManagedDriverCleanup: () => void
  legacyCleanupOpen: boolean
  onCloseLegacyCleanup: () => void
  agentConfigOpen: boolean
  onCloseAgentConfig: () => void
  onNavigateToPage: (page: AppPage) => void
  onSetSettingsSection: (section: SettingsSection) => void
  onSelectInstance: (id: string | null) => void
  onOpenSystemSettings: (page: SystemSettingsPage) => Promise<boolean>
  onOpenLogDirectory: () => Promise<void>
  onInstallManagedDriver: (
    instanceId: string,
  ) => Promise<ManagedDriverInstallOutcome | void> | ManagedDriverInstallOutcome | void
  showBehaviorToast: (message: string) => void
}

export function AppModals({
  toast,
  platform,
  nativeRuntime,
  macPermissions,
  deviceInstances,
  mouseProfiles,
  pendingProfileImport,
  onCancelProfileImport,
  onSaveImportedProfile,
  deviceSettingsOpen,
  onCloseDeviceSettings,
  onOpenAudioDriver,
  audioTestOpen,
  audioTestInstanceId,
  audioTestInstanceGain,
  audioGain,
  gainError,
  onUpdateInstanceAudioGain,
  onUpdateAudioGain,
  onCloseAudioTest,
  driverMigrationOpen,
  onCloseDriverMigration,
  virtualAudioUpgradeOpen,
  onCloseVirtualAudioUpgrade,
  userGuide,
  windowsAudioDriver,
  windowsAudioDriverOpen,
  onCloseWindowsAudioDriver,
  managedDriverCleanupOpen,
  onCloseManagedDriverCleanup,
  legacyCleanupOpen,
  onCloseLegacyCleanup,
  agentConfigOpen,
  onCloseAgentConfig,
  onNavigateToPage,
  onSetSettingsSection,
  onSelectInstance,
  onOpenSystemSettings,
  onOpenLogDirectory,
  onInstallManagedDriver,
  showBehaviorToast,
}: AppModalsProps) {
  const {
    selectedDevice,
    editableButtons,
    activeProfileIds,
    selectedBehavior,
    selectedButton,
    editingBehavior,
    capturingBehaviorId,
    setCapturingBehaviorId,
    setEditingBehaviorId,
    draftBehavior,
    setDraftBehavior,
    textInputDraft,
    setTextInputDraft,
    sequencePasteOpen,
    setSequencePasteOpen,
    mappingQuickOverlayContext,
    pendingProfileSwitch,
    setPendingProfileSwitch,
    pendingProfileSwitchTargets,
    confirmPendingProfileSwitch,
    pendingProfileSwitchDeletion,
    setPendingProfileSwitchDeletion,
    pendingProfileSwitchDeletionTargets,
    confirmPendingProfileSwitchDeletion,
    captureBehaviorKey,
    captureDraftBehaviorKey,
    updateBehavior,
    commitDraftBehavior,
    replaceWithCommonBehavior,
    commitTextInputPreset,
    cmiotA15RecordingMode,
    setCmiotA15RecordingMode,
    showMouseKeyGrid,
    setShowMouseKeyGrid,
    mouseIgnoreScrollAcceleration,
    setMouseIgnoreScrollAcceleration,
    mouseScrollSensitivity,
    setMouseScrollSensitivity,
    mouseVerticalScrollIntervalMs,
    setMouseVerticalScrollIntervalMs,
    mouseHorizontalScrollIntervalMs,
    setMouseHorizontalScrollIntervalMs,
    mouseEdgeWidth,
    setMouseEdgeWidth,
    mouseKeyHoldMs,
    setMouseKeyHoldMs,
  } = mouseProfiles

  const DeviceSettingsComponent = deviceSettingsPages[selectedDevice.id]

  return (
    <>
      {toast && (
        <div className="toast" role="status" aria-live="polite">
          <Check size={15} aria-hidden="true" /> {toast}
        </div>
      )}
      {pendingProfileSwitch &&
        createPortal(
          <ProfileSwitchConfirmDialog
            key={pendingProfileSwitch.behavior.id}
            button={[...editableButtons, ...mouseInputs].find(button => button.id === pendingProfileSwitch.inputId)!}
            trigger={pendingProfileSwitch.trigger}
            behavior={pendingProfileSwitch.behavior}
            targets={pendingProfileSwitchTargets}
            activeProfileId={activeProfileIds[deviceForInput(pendingProfileSwitch.inputId).id]}
            platform={platform}
            onCancel={() => setPendingProfileSwitch(null)}
            onConfirm={confirmPendingProfileSwitch}
          />,
          document.body,
        )}
      {pendingProfileSwitchDeletion &&
        createPortal(
          <ProfileSwitchDeleteDialog
            button={[...editableButtons, ...mouseInputs].find(
              button => button.id === pendingProfileSwitchDeletion.inputId,
            )!}
            targets={pendingProfileSwitchDeletionTargets}
            onCancel={() => setPendingProfileSwitchDeletion(null)}
            onConfirm={confirmPendingProfileSwitchDeletion}
          />,
          document.body,
        )}
      {pendingProfileImport && (
        <ProfileImportDialog
          deviceId={pendingProfileImport.deviceId}
          fileName={pendingProfileImport.fileName}
          suggestedName={pendingProfileImport.suggestedName}
          behaviors={pendingProfileImport.behaviors}
          platform={platform}
          enabled={pendingProfileImport.enabled}
          onCancel={onCancelProfileImport}
          onSave={onSaveImportedProfile}
        />
      )}
      {deviceSettingsOpen && (
        <DeviceSettingsDrawer deviceName={selectedDevice.name} onClose={onCloseDeviceSettings}>
          <DeviceSettingsComponent
            onOpenAudioDriver={onOpenAudioDriver}
            cmiotA15RecordingMode={cmiotA15RecordingMode}
            onCmiotA15RecordingModeChange={setCmiotA15RecordingMode}
            showMouseKeyGrid={showMouseKeyGrid}
            onShowMouseKeyGridChange={setShowMouseKeyGrid}
            mouseIgnoreScrollAcceleration={mouseIgnoreScrollAcceleration}
            onMouseIgnoreScrollAccelerationChange={setMouseIgnoreScrollAcceleration}
            mouseScrollSensitivity={mouseScrollSensitivity}
            onMouseScrollSensitivityChange={setMouseScrollSensitivity}
            mouseVerticalScrollIntervalMs={mouseVerticalScrollIntervalMs}
            onMouseVerticalScrollIntervalMsChange={setMouseVerticalScrollIntervalMs}
            mouseHorizontalScrollIntervalMs={mouseHorizontalScrollIntervalMs}
            onMouseHorizontalScrollIntervalMsChange={setMouseHorizontalScrollIntervalMs}
            mouseEdgeWidth={mouseEdgeWidth}
            onMouseEdgeWidthChange={setMouseEdgeWidth}
            mouseKeyHoldMs={mouseKeyHoldMs}
            onMouseKeyHoldMsChange={setMouseKeyHoldMs}
          />
        </DeviceSettingsDrawer>
      )}
      {editingBehavior && (
        <BehaviorEditDialog
          autoCapture={false}
          platform={platform}
          button={selectedButton}
          trigger={selectedBehavior.trigger}
          behavior={editingBehavior}
          quickOverlayContext={mappingQuickOverlayContext}
          capturing={capturingBehaviorId === editingBehavior.id}
          onStartCapture={() => setCapturingBehaviorId(editingBehavior.id)}
          onCancelCapture={() => setCapturingBehaviorId(null)}
          onCaptureKey={captureBehaviorKey}
          onUpdate={update => updateBehavior(editingBehavior.id, update)}
          onClose={() => {
            setEditingBehaviorId(null)
            setCapturingBehaviorId(null)
          }}
        />
      )}
      {draftBehavior && (
        <BehaviorEditDialog
          autoCapture={false}
          platform={platform}
          button={selectedButton}
          trigger={selectedBehavior.trigger}
          behavior={draftBehavior.behavior}
          quickOverlayContext={mappingQuickOverlayContext}
          capturing={capturingBehaviorId === draftBehavior.behavior.id}
          draft
          onStartCapture={() => setCapturingBehaviorId(draftBehavior.behavior.id)}
          onCancelCapture={() => setCapturingBehaviorId(null)}
          onCaptureKey={captureDraftBehaviorKey}
          onUpdate={update =>
            setDraftBehavior(current => (current ? { ...current, behavior: update(current.behavior) } : null))
          }
          onClose={() => {
            setDraftBehavior(null)
            setCapturingBehaviorId(null)
          }}
          onSave={() => commitDraftBehavior()}
        />
      )}
      {sequencePasteOpen && (
        <SequencePasteDialog
          platform={platform}
          button={selectedButton}
          trigger={selectedBehavior.trigger}
          onClose={() => setSequencePasteOpen(false)}
          onApply={sequence => {
            replaceWithCommonBehavior(sequence)
            setSequencePasteOpen(false)
            showBehaviorToast('当前序列已替换')
          }}
        />
      )}
      {textInputDraft !== null && (
        <TextInputPresetDialog
          button={selectedButton}
          trigger={selectedBehavior.trigger}
          value={textInputDraft}
          onChange={setTextInputDraft}
          onClose={() => setTextInputDraft(null)}
          onSave={commitTextInputPreset}
        />
      )}
      {audioTestOpen && (
        <AudioTestDialog
          platform={platform}
          nativeRuntime={nativeRuntime}
          instanceId={audioTestInstanceId ?? undefined}
          audioGain={audioTestInstanceId ? audioTestInstanceGain : audioGain}
          gainError={gainError}
          onAudioGainChange={audioTestInstanceId ? onUpdateInstanceAudioGain : onUpdateAudioGain}
          onClose={onCloseAudioTest}
        />
      )}
      {driverMigrationOpen && platform === 'windows' && <DriverMigrationFlow onComplete={onCloseDriverMigration} />}
      {virtualAudioUpgradeOpen && platform === 'windows' && (
        <VirtualAudioUpgradeDialog manual onContinue={onCloseVirtualAudioUpgrade} />
      )}
      {userGuide.open && (
        <UserGuideDialog
          saving={userGuide.saving}
          error={userGuide.error}
          deviceDiscovery={{
            controller: deviceInstances,
            native: nativeRuntime,
            platform,
            permissions: macPermissions,
            onPermissions: () => {
              onSetSettingsSection('permissions')
              onNavigateToPage('settings')
            },
            onOpenBluetoothSettings: () => void onOpenSystemSettings('bluetooth'),
            onOpenDeviceManager: () => void onOpenSystemSettings('deviceManager'),
            onOpenLogs: () => void onOpenLogDirectory(),
            onInstallDriver: onInstallManagedDriver,
          }}
          windowsAudioDriver={windowsAudioDriver}
          nativeRuntime={nativeRuntime}
          onOpenSound={() => void onOpenSystemSettings('sound')}
          onComplete={async instanceId => {
            if (await userGuide.complete()) {
              onNavigateToPage('home')
              onSelectInstance(instanceId)
            }
          }}
        />
      )}
      {windowsAudioDriverOpen && platform === 'windows' && (
        <WindowsAudioDriverDialog
          controller={windowsAudioDriver}
          nativeRuntime={nativeRuntime}
          onOpenSound={() => void onOpenSystemSettings('sound')}
          onClose={onCloseWindowsAudioDriver}
        />
      )}
      {managedDriverCleanupOpen && platform === 'windows' && (
        <ManagedDriverCleanupDialog
          onClose={onCloseManagedDriverCleanup}
          onDevicesChanged={() => void deviceInstances.refresh()}
        />
      )}
      {legacyCleanupOpen && platform === 'windows' && <LegacyCleanupFlow onComplete={onCloseLegacyCleanup} />}
      {agentConfigOpen &&
        createPortal(
          <Suspense fallback={null}>
            <AgentConfigDialog native={nativeRuntime} onClose={onCloseAgentConfig} onToast={showBehaviorToast} />
          </Suspense>,
          document.body,
        )}
    </>
  )
}
