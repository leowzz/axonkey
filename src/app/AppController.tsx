// @refresh reset
// Authorization callbacks can outlive a dev edit; remount instead of reusing
// an obsolete hook layout when Fast Refresh updates this stateful root.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { Check, Info } from 'lucide-react'
import { getStoredUiState, saveStoredUiState, type StoredUiState } from '../appConfig'
import type { AppPage } from '../appTypes'
import type { LegacyBackupImport } from '../backupImport'
import type { ButtonId, InputId } from '../behaviorModel'
import { BehaviorLibraryContext } from '../cloud/BehaviorLibraryContext'
import type { CatalogDeviceModel } from '../cloud/deviceModelCatalog'
import { AboutPage } from '../components/AboutPage'
import { AppErrorBoundary } from '../components/AppErrorBoundary'
import { CloudSyncSettings } from '../components/CloudSyncSettings'
import { HomeDashboard } from '../components/HomeDashboard'
import { LocalDataResetSettings } from '../components/LocalDataResetSettings'
import { MacPermissionHelperWindow } from '../components/MacPermissionHelperWindow'
import { SettingsPage, type SettingsSection } from '../components/SettingsPage'
import { getStoredDeviceInput } from '../deviceInputSelection'
import { useAxonkeyMobilePresetSync } from '../devices/axonkey-mobile/presetSync'
import { DeviceHub } from '../devices/integration/DeviceHub'
import {
  getStoredDeviceCardOrder,
  getSupportPackages,
  instanceState,
  instanceStatusLabel,
  packageFor,
  subscribeSupportPackages,
  systemMouseCardId,
} from '../devices/integration/model'
import { useDeviceInstances } from '../devices/integration/useDeviceInstances'
import { devices } from '../devices/registry'
import { useReleaseUpdate } from '../hooks/useReleaseUpdate'
import { useUserGuide } from '../hooks/useUserGuide'
import { logError } from '../runtimeLogging'
import { useForegroundApplications } from '../useForegroundApplications'
import { AppModals } from './AppModals'
import { AppSidebar, nextThemePreference, type SidebarDeviceItem } from './AppSidebar'
import { MouseMappingWorkspace } from './MouseMappingWorkspace'
import { useAppBackup } from './useAppBackup'
import { useCliDispatcher } from './useCliDispatcher'
import { useMouseProfiles } from './useMouseProfiles'
import { useSystemAndDrivers } from './useSystemAndDrivers'

function sidebarToneForState(state?: string): SidebarDeviceItem['tone'] {
  if (state === 'exclusive') return 'ready'
  if (state === 'opening') return 'connecting'
  if (state === 'error') return 'error'
  if (state === 'needsRebind' || state === 'unbound' || state === 'unsupported') return 'warning'
  return 'muted'
}

function AppController({
  initialBindingId = null,
  skipUserGuide = false,
  onOpenConfigMigration,
  onImportLegacyConfig,
}: {
  initialBindingId?: string | null
  skipUserGuide?: boolean
  onOpenConfigMigration: () => void
  onImportLegacyConfig: (backup: LegacyBackupImport, fileName: string) => void
}) {
  const nativeRuntime = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
  const deviceInstances = useDeviceInstances(nativeRuntime)
  useAxonkeyMobilePresetSync(nativeRuntime, deviceInstances)
  const foregroundApplications = useForegroundApplications(nativeRuntime)

  const [initialUiState] = useState<StoredUiState>(() => {
    const stored = getStoredUiState()
    const device = devices.find(item => item.id === stored.selectedDeviceId) ?? devices[0]
    const firstInput = device.inputIds[0]
    const validInput = device.inputIds.includes(stored.selectedBehavior.buttonId)
    const validActive = device.inputKind === 'button' && device.inputIds.includes(stored.activeId)
    return {
      ...stored,
      selectedBehavior: validInput ? stored.selectedBehavior : { buttonId: firstInput, trigger: 'click' },
      activeId: validActive ? stored.activeId : device.inputKind === 'button' ? (firstInput as ButtonId) : 'power',
    }
  })

  const [toast, setToastState] = useState('')
  const toastTimerRef = useRef<number | undefined>(undefined)
  const showToast = useCallback((message: string, durationMs?: number) => {
    if (toastTimerRef.current !== undefined) {
      window.clearTimeout(toastTimerRef.current)
      toastTimerRef.current = undefined
    }
    setToastState(message)
    if (message && durationMs && durationMs > 0) {
      toastTimerRef.current = window.setTimeout(() => {
        toastTimerRef.current = undefined
        setToastState('')
      }, durationMs)
    }
  }, [])
  useEffect(
    () => () => {
      if (toastTimerRef.current !== undefined) {
        window.clearTimeout(toastTimerRef.current)
        toastTimerRef.current = undefined
      }
    },
    [],
  )
  const showBehaviorToast = useCallback((message: string) => showToast(message, 1600), [showToast])

  const [debugMode, setDebugMode] = useState(false)
  const debugModeRef = useRef(debugMode)
  debugModeRef.current = debugMode
  const [driverMigrationOpen, setDriverMigrationOpen] = useState(false)
  const [legacyCleanupOpen, setLegacyCleanupOpen] = useState(false)
  const [windowsAudioDriverOpen, setWindowsAudioDriverOpen] = useState(false)
  const [virtualAudioUpgradeOpen, setVirtualAudioUpgradeOpen] = useState(false)
  const [managedDriverCleanupOpen, setManagedDriverCleanupOpen] = useState(false)
  const [deviceSettingsOpen, setDeviceSettingsOpen] = useState(false)
  const [agentConfigOpen, setAgentConfigOpen] = useState(false)
  const [captureOpen, setCaptureOpen] = useState(false)
  const [pendingAddDevice, setPendingAddDevice] = useState(false)
  const [deviceOrderRevision, setDeviceOrderRevision] = useState(0)

  const [audioTestOpen, setAudioTestOpen] = useState(false)
  const [audioTestInstanceId, setAudioTestInstanceId] = useState<string | null>(null)
  const [audioTestInstanceGain, setAudioTestInstanceGain] = useState(0)

  const [activePage, setActivePage] = useState<AppPage>(initialBindingId ? 'home' : initialUiState.activePage)
  const [workspacePage, setWorkspacePage] = useState<'home' | 'mapping'>(
    !initialBindingId && initialUiState.activePage === 'mapping' ? 'mapping' : 'home',
  )
  const [selectedInstanceId, setSelectedInstanceId] = useState<string | null>(initialBindingId)
  const [pendingBindingId, setPendingBindingId] = useState(initialBindingId)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(initialUiState.sidebarCollapsed)
  const [mappingStyle, setMappingStyle] = useState(initialUiState.mappingStyle)
  const [settingsSection, setSettingsSection] = useState<SettingsSection>(initialUiState.settingsSection)
  const lastSettingsSection = useRef<SettingsSection>('startup')
  if (settingsSection !== 'cloud' && settingsSection !== 'about') lastSettingsSection.current = settingsSection

  const behaviorEditorRef = useRef<HTMLElement>(null)
  const mappingMainRef = useRef<HTMLElement>(null)
  const mainContentRef = useRef<HTMLElement>(null)
  const settingsButtonRef = useRef<HTMLButtonElement>(null)
  const pageScrollTopRef = useRef(initialUiState.scrollTop)
  const rowRefs = useRef<Partial<Record<InputId, HTMLElement>>>({})
  const brandClickRef = useRef({ count: 0, lastAt: 0 })
  const catalogModelsRef = useRef<ReadonlyMap<string, CatalogDeviceModel>>(new Map())

  const system = useSystemAndDrivers({ nativeRuntime, deviceInstances, setToast: showToast })
  const { platform, platformReady, macPermissions, permissionHelperKind, setPermissionHelperKind } = system

  const userGuide = useUserGuide(
    platformReady && platform === 'windows',
    nativeRuntime,
    !initialBindingId,
    skipUserGuide,
  )
  const releaseUpdate = useReleaseUpdate(activePage === 'settings' && settingsSection === 'about', debugMode)

  const mouseProfiles = useMouseProfiles({
    nativeRuntime,
    platform,
    initialUiState,
    foregroundApplications,
    workspacePage,
    activePage,
    behaviorEditorRef,
    rowRefs,
    setToast: showToast,
    showBehaviorToast,
  })

  const navigateToPage = (page: AppPage) => {
    setDeviceSettingsOpen(false)
    if (page === 'settings') {
      setCaptureOpen(false)
      setActivePage(page)
      return
    }
    setCaptureOpen(false)
    setSelectedInstanceId(null)
    setWorkspacePage(page)
    setActivePage(page)
  }

  const closeSettingsPanel = () => setActivePage(workspacePage)

  const openMouseWorkspace = () => {
    setCaptureOpen(false)
    mouseProfiles.setSelectedDeviceId('mouse')
    const mouseDevice = devices.find(d => d.id === 'mouse')!
    mouseProfiles.selectBehaviorTarget(getStoredDeviceInput(mouseDevice.id, mouseDevice.inputIds), 'click', false)
    navigateToPage('mapping')
  }

  const selectSidebarDevice = (id: string) => {
    setDeviceSettingsOpen(false)
    setCaptureOpen(false)
    if (id === systemMouseCardId) {
      openMouseWorkspace()
      return
    }
    setWorkspacePage('home')
    setActivePage('home')
    setSelectedInstanceId(id)
  }

  const openAddDevice = () => {
    setDeviceSettingsOpen(false)
    setCaptureOpen(false)
    if (activePage !== 'home' || workspacePage !== 'home') {
      setSelectedInstanceId(null)
      setWorkspacePage('home')
      setActivePage('home')
    }
    setPendingAddDevice(true)
  }

  const openSettingsTab = (panel: 'settings' | 'cloud' | 'about') => {
    setDeviceSettingsOpen(false)
    setCaptureOpen(false)
    setSettingsSection(panel === 'settings' ? lastSettingsSection.current : panel)
    setActivePage('settings')
  }

  const uiStateRef = useRef<StoredUiState>(initialUiState)
  uiStateRef.current = {
    mappingStyle,
    sidebarCollapsed,
    activePage,
    selectedDeviceId: mouseProfiles.selectedDeviceId,
    activeId: mouseProfiles.activeId,
    selectedBehavior: mouseProfiles.selectedBehavior,
    settingsSection,
    scrollTop: pageScrollTopRef.current,
  }
  const persistUiState = useCallback(() => {
    saveStoredUiState(uiStateRef.current)
  }, [])

  useEffect(() => {
    persistUiState()
  }, [
    activePage,
    sidebarCollapsed,
    mouseProfiles.selectedDeviceId,
    mouseProfiles.activeId,
    mouseProfiles.selectedBehavior,
    settingsSection,
    mappingStyle,
    persistUiState,
  ])

  useEffect(() => {
    const mainContent = mainContentRef.current
    if (!mainContent) return
    const page: AppPage = activePage === 'settings' ? 'settings' : workspacePage
    const restoreFrame = window.requestAnimationFrame(() => {
      mainContent.scrollTop = pageScrollTopRef.current[page] ?? 0
    })
    let persistFrame: number | undefined
    const handleScroll = () => {
      pageScrollTopRef.current[page] = mainContent.scrollTop
      if (persistFrame !== undefined) return
      persistFrame = window.requestAnimationFrame(() => {
        persistFrame = undefined
        persistUiState()
      })
    }
    mainContent.addEventListener('scroll', handleScroll, { passive: true })
    return () => {
      window.cancelAnimationFrame(restoreFrame)
      if (persistFrame !== undefined) window.cancelAnimationFrame(persistFrame)
      pageScrollTopRef.current[page] = mainContent.scrollTop
      persistUiState()
      mainContent.removeEventListener('scroll', handleScroll)
    }
  }, [activePage, workspacePage, persistUiState])

  useEffect(() => {
    // Discard legacy coordinates so shipped artwork positions always take effect.
    try {
      const storage = window.localStorage
      for (let index = storage.length - 1; index >= 0; index -= 1) {
        const key = storage.key(index)
        if (key?.startsWith('axonkey.debug-hit-positions.')) storage.removeItem(key)
      }
    } catch (error) {
      logError('Failed to remove legacy hit positions', error)
    }
  }, [])

  useCliDispatcher({
    nativeRuntime,
    platform,
    platformReady,
    deviceInstances,
    catalogModelsRef,
    foregroundApplications,
    mouseProfiles,
  })

  const backup = useAppBackup({
    nativeRuntime,
    platform,
    platformReady,
    sidebarCollapsed,
    audioGain: system.audioControls.audioGain,
    stretchCompensation: system.audioControls.stretchCompensation,
    deviceInstances,
    mouseProfiles,
    uiStateRef,
    catalogModelsRef,
    setToast: showToast,
    showBehaviorToast,
  })

  const workspaceInstance = deviceInstances.snapshot.store.instances.find(
    instance => instance.id === selectedInstanceId,
  )

  const supportPackages = useSyncExternalStore(subscribeSupportPackages, getSupportPackages, getSupportPackages)
  const sidebarDevices = useMemo<SidebarDeviceItem[]>(() => {
    const { snapshot } = deviceInstances
    const byId = new Map(snapshot.store.instances.map(item => [item.id, item]))
    const allIds = [...snapshot.store.instances.map(item => item.id), systemMouseCardId]
    const available = new Set(allIds)
    const saved = getStoredDeviceCardOrder()
    const orderedIds = [...saved.filter(id => available.has(id)), ...allIds.filter(id => !saved.includes(id))]
    return orderedIds.flatMap<SidebarDeviceItem>(id => {
      if (id === systemMouseCardId) {
        const paused = nativeRuntime && (!mouseProfiles.enabled || !mouseProfiles.mouseEnabled)
        return [
          {
            id: systemMouseCardId,
            name: '系统鼠标',
            artwork: '/mouse-device.svg',
            isMouse: true,
            tone: paused ? 'muted' : nativeRuntime ? 'ready' : 'muted',
            statusLabel: !nativeRuntime ? '预览配置' : paused ? '已暂停' : '系统输入源',
          },
        ]
      }
      const item = byId.get(id)
      if (!item) return []
      const state = nativeRuntime ? instanceState(item, snapshot) : undefined
      return [
        {
          id: item.id,
          name: item.name,
          artwork: packageFor(item.kind).artwork,
          tone: nativeRuntime ? sidebarToneForState(state) : 'muted',
          statusLabel: nativeRuntime ? instanceStatusLabel(item, snapshot) : '预览配置',
        },
      ]
    })
  }, [
    deviceInstances,
    deviceOrderRevision,
    mouseProfiles.enabled,
    mouseProfiles.mouseEnabled,
    nativeRuntime,
    supportPackages,
  ])

  const activeSidebarSection: 'home' | 'capture' | 'settings' | 'cloud' | 'about' | 'device' =
    activePage === 'settings'
      ? settingsSection === 'cloud'
        ? 'cloud'
        : settingsSection === 'about'
          ? 'about'
          : 'settings'
      : captureOpen
        ? 'capture'
        : workspacePage === 'mapping' || workspaceInstance
          ? 'device'
          : 'home'

  const activeSidebarDeviceId =
    activeSidebarSection === 'device'
      ? workspacePage === 'mapping'
        ? systemMouseCardId
        : (workspaceInstance?.id ?? null)
      : null

  useEffect(() => {
    if (typeof document === 'undefined') return
    const sectionTitle =
      activePage === 'settings'
        ? settingsSection === 'cloud'
          ? '云同步'
          : settingsSection === 'about'
            ? '关于'
            : '设置'
        : captureOpen
          ? '适配新设备'
          : workspaceInstance
            ? workspaceInstance.name
            : workspacePage === 'mapping'
              ? mouseProfiles.selectedDevice.name
              : '我的设备'
    document.title = `Axonkey · ${sectionTitle}`
  }, [activePage, captureOpen, mouseProfiles.selectedDevice.name, settingsSection, workspaceInstance, workspacePage])

  const openInstanceAudioCalibration = (instanceId: string) => {
    const instance = deviceInstances.snapshot.store.instances.find(item => item.id === instanceId)
    setAudioTestInstanceId(instanceId)
    setAudioTestInstanceGain(instance?.audioGainDb ?? 0)
    setAudioTestOpen(true)
  }

  const updateInstanceAudioGain = (gain: number) => {
    setAudioTestInstanceGain(gain)
    if (audioTestInstanceId) {
      void deviceInstances.update(audioTestInstanceId, item => ({ ...item, audioGainDb: gain })).catch(() => {})
    }
  }

  const openAudioDriver = () => {
    if (platform === 'windows') {
      setWindowsAudioDriverOpen(true)
      void system.windowsAudioDriver.probe()
    } else {
      setSettingsSection('permissions')
      navigateToPage('settings')
    }
  }

  const toggleEnabled = () => {
    if (
      !mouseProfiles.enabled &&
      platform === 'macos' &&
      (!macPermissions.inputMonitoring || !macPermissions.accessibility)
    ) {
      setSettingsSection('permissions')
      navigateToPage('settings')
    }
    mouseProfiles.setEnabled(value => !value)
    mouseProfiles.setAutoSaveState('saving')
  }

  const handleBrandClick = () => {
    const now = Date.now()
    const clickState = brandClickRef.current
    if (now - clickState.lastAt > 1200) clickState.count = 0
    clickState.count += 1
    clickState.lastAt = now
    if (clickState.count < 5) return
    clickState.count = 0
    const next = !debugModeRef.current
    debugModeRef.current = next
    setDebugMode(next)
    showToast(next ? '调试模式已开启' : '调试模式已关闭', 2200)
  }

  const openDevtools = () => {
    if (!nativeRuntime || !debugMode) return
    void invoke('plugin:webview|internal_toggle_devtools').catch(error => {
      logError('Failed to toggle web developer tools', error)
      showToast('打开开发者工具失败', 2200)
    })
  }

  const handleBehaviorLibraryLogin = useCallback(() => {
    setDeviceSettingsOpen(false)
    setCaptureOpen(false)
    setSettingsSection('cloud')
    setActivePage('settings')
  }, [])

  const behaviorLibraryContextValue = useMemo(
    () => ({
      client: backup.cloud.client,
      userId: backup.cloud.user?.id ?? null,
      accountReady: backup.cloud.accountReady,
      debugMode,
      onLogin: handleBehaviorLibraryLogin,
    }),
    [backup.cloud.client, backup.cloud.user?.id, backup.cloud.accountReady, debugMode, handleBehaviorLibraryLogin],
  )

  if (permissionHelperKind) {
    const activePermission = !macPermissions[permissionHelperKind]
      ? permissionHelperKind
      : !macPermissions.inputMonitoring
        ? 'inputMonitoring'
        : !macPermissions.accessibility
          ? 'accessibility'
          : permissionHelperKind
    return (
      <>
        <MacPermissionHelperWindow
          activePermission={activePermission}
          permissions={macPermissions}
          nativeTitlebar={nativeRuntime && platform === 'macos'}
          onSelectPermission={kind => {
            setPermissionHelperKind(kind)
            void system.openSystemSettings(kind)
          }}
          onOpenSettings={kind => void system.openSystemSettings(kind)}
          onStartAppDrag={() => void system.startCurrentAppDrag()}
          onRevealApp={() => void system.revealCurrentApp()}
          onRefresh={() => void system.probeSystemState(false)}
          onClose={() => void system.closePermissionHelper()}
        />
        {toast && (
          <div className="toast" role="status" aria-live="polite">
            <Check size={15} aria-hidden="true" /> {toast}
          </div>
        )}
      </>
    )
  }

  const isMappingCanvasActive = activePage !== 'settings' && (workspacePage === 'mapping' || Boolean(workspaceInstance))

  return (
    <BehaviorLibraryContext.Provider value={behaviorLibraryContextValue}>
      <div className={`app-shell ${isMappingCanvasActive ? 'mapping-active' : ''}`}>
        <a className="skip-link" href="#main-content">
          跳至主内容
        </a>
        {nativeRuntime && platform === 'macos' && (
          <div className="native-titlebar" data-tauri-drag-region aria-hidden="true" />
        )}
        <div className="ax-shell-body">
          <AppSidebar
            collapsed={sidebarCollapsed}
            hideBrand={nativeRuntime && platform === 'windows'}
            onToggleCollapsed={() => setSidebarCollapsed(current => !current)}
            activeSection={activeSidebarSection}
            activeDeviceId={activeSidebarDeviceId}
            devices={sidebarDevices}
            enabled={mouseProfiles.enabled}
            onToggleEnabled={toggleEnabled}
            theme={mouseProfiles.theme}
            onCycleTheme={() => mouseProfiles.setTheme(current => nextThemePreference(current))}
            hasUpdate={releaseUpdate.hasUpdate}
            settingsButtonRef={settingsButtonRef}
            onBrandClick={handleBrandClick}
            onOpenHome={() => navigateToPage('home')}
            onSelectDevice={selectSidebarDevice}
            onAddDevice={openAddDevice}
            onOpenAgentConfig={() => setAgentConfigOpen(true)}
            onOpenCloud={() => openSettingsTab('cloud')}
            onOpenSettings={() => openSettingsTab('settings')}
            onOpenAbout={() => openSettingsTab('about')}
          />
          <div className="app-main">
            {!mouseProfiles.enabled && (
              <section className="mapping-disabled-notice ax-disabled-bar" aria-labelledby="mapping-disabled-title">
                <Info size={15} aria-hidden="true" />
                <div className="mapping-disabled-copy">
                  <strong id="mapping-disabled-title">自定义按键功能已暂停</strong>
                  <p>可以继续编辑和保存配置，开启后立即生效。</p>
                </div>
                <button type="button" className="mapping-enable-button" onClick={toggleEnabled}>
                  立即开启
                </button>
              </section>
            )}
            <main
              ref={mainContentRef}
              id="main-content"
              tabIndex={-1}
              key={activePage === 'settings' ? 'settings' : workspacePage}
              className="main-content"
            >
              {activePage === 'settings' ? (
                <AppErrorBoundary compact scope="设置页面" resetKey={settingsSection}>
                  <SettingsPage
                    mappingStyle={mappingStyle}
                    onMappingStyleChange={setMappingStyle}
                    theme={mouseProfiles.theme}
                    onThemeChange={mouseProfiles.setTheme}
                    presentation="panel"
                    hideNavEnableSwitch
                    onOpenLogs={() => void system.openLogDirectory()}
                    cloudContent={
                      <CloudSyncSettings
                        cloud={backup.cloud}
                        instances={deviceInstances.snapshot.store.instances}
                        platform={platform}
                      />
                    }
                    localDataResetContent={<LocalDataResetSettings cloud={backup.cloud} />}
                    aboutContent={
                      <AboutPage update={releaseUpdate} onOpenAgentConfig={() => setAgentConfigOpen(true)} />
                    }
                    onOpenConfigMigration={onOpenConfigMigration}
                    onOpenUserGuide={userGuide.show}
                    onOpenDevtools={openDevtools}
                    debugMode={debugMode}
                    onOpenDriverMigration={() => setDriverMigrationOpen(true)}
                    onOpenLegacyCleanup={() => setLegacyCleanupOpen(true)}
                    onOpenWindowsAudioDriver={openAudioDriver}
                    onOpenVirtualAudioUpgrade={() => setVirtualAudioUpgradeOpen(true)}
                    onBack={closeSettingsPanel}
                    enabled={mouseProfiles.enabled}
                    onToggleEnabled={toggleEnabled}
                    backup={{
                      onCreateBackup: backup.createBackup,
                      onRestoreBackup: backup.restoreDataBackup,
                      onImportLegacyConfig,
                    }}
                    onOpenSignalMonitor={() => void system.openSignalMonitor()}
                    signalMonitorOpening={system.signalMonitorOpening}
                    signalMonitorError={system.signalMonitorError}
                    stretchCompensation={system.audioControls.stretchCompensation}
                    stretchError={system.audioControls.stretchError}
                    stretchUpdating={system.audioControls.stretchUpdating}
                    onStretchCompensationChange={system.audioControls.updateStretchCompensation}
                    section={settingsSection}
                    onSectionChange={setSettingsSection}
                    showRemoteKeyGrid={mouseProfiles.showRemoteKeyGrid}
                    onShowRemoteKeyGridChange={mouseProfiles.setShowRemoteKeyGrid}
                    showRecordingOverlay={mouseProfiles.showRecordingOverlay}
                    onShowRecordingOverlayChange={mouseProfiles.setShowRecordingOverlay}
                    platform={platform}
                    nativeRuntime={nativeRuntime}
                    systemProbeState={system.systemProbeState}
                    permissions={macPermissions}
                    inputAuthorizationStale={system.inputAuthorizationStale}
                    inputDriver={system.systemState.drivers.input}
                    onRequestPermission={kind => void system.requestMacPermission(kind)}
                    onOpenSettings={kind => void system.openSystemSettings(kind)}
                    onRefresh={() => void system.probeSystemState(false)}
                    audioDriver={system.systemState.drivers.audio}
                    onAudioAction={action => void system.runDriverAction('audio', action)}
                    audioRestarting={system.audioControls.audioRestarting}
                    audioRestartError={system.audioControls.audioRestartError}
                    onRestartAudio={() => void system.audioControls.restartAudio().then(() => system.probeAudioState())}
                    onProbeAudio={() => void system.probeAudioState()}
                    onOpenSound={() => void system.openSystemSettings('sound')}
                    onOpenManagedDriverCleanup={() => setManagedDriverCleanupOpen(true)}
                  />
                </AppErrorBoundary>
              ) : workspacePage === 'mapping' ? (
                <AppErrorBoundary
                  compact
                  scope="按键映射工作区"
                  resetKey={`${mouseProfiles.selectedDeviceId}:${mouseProfiles.activeProfileId}`}
                >
                  <MouseMappingWorkspace
                    nativeRuntime={nativeRuntime}
                    platform={platform}
                    debugMode={debugMode}
                    mappingStyle={mappingStyle}
                    onMappingStyleChange={setMappingStyle}
                    macPermissions={macPermissions}
                    systemProbeState={system.systemProbeState}
                    inputAuthorizationStale={system.inputAuthorizationStale}
                    foregroundApplications={foregroundApplications}
                    mouseProfiles={mouseProfiles}
                    mappingMainRef={mappingMainRef}
                    behaviorEditorRef={behaviorEditorRef}
                    rowRefs={rowRefs}
                    mappingFileInputRef={backup.mappingFileInputRef}
                    onOpenMappingImport={backup.openMappingImport}
                    onImportMappings={backup.importMappings}
                    onExportMappings={backup.exportMappings}
                    onOpenDeviceSettings={() => setDeviceSettingsOpen(true)}
                    showBehaviorToast={showBehaviorToast}
                  />
                </AppErrorBoundary>
              ) : (
                <AppErrorBoundary
                  compact
                  scope={captureOpen ? '设备采集台' : '设备工作区'}
                  resetKey={`${captureOpen ? 'capture' : 'hub'}:${selectedInstanceId ?? ''}`}
                >
                  <HomeDashboard
                    microphoneDriverAbnormal={system.microphoneDriverAbnormal}
                    microphoneDriverWarningSuppressed={system.microphoneDriverWarningSuppressed}
                    onDismissMicrophoneDriverWarning={system.dismissMicrophoneDriverWarning}
                    onOpenAudioDriver={openAudioDriver}
                    deviceContent={
                      <DeviceHub
                        mappingStyle={mappingStyle}
                        selectedInstanceId={selectedInstanceId}
                        bindInstanceId={pendingBindingId}
                        onBindingOpened={() => setPendingBindingId(null)}
                        openAddDevice={pendingAddDevice}
                        onAddDeviceOpened={() => setPendingAddDevice(false)}
                        onSelectInstance={setSelectedInstanceId}
                        captureOpen={captureOpen}
                        onCaptureOpenChange={setCaptureOpen}
                        onDeviceOrderChange={() => setDeviceOrderRevision(revision => revision + 1)}
                        onOpenAudioDriver={openAudioDriver}
                        onOpenBluetoothSettings={() => void system.openSystemSettings('bluetooth')}
                        onOpenDeviceManager={() => void system.openSystemSettings('deviceManager')}
                        onOpenLogs={() => void system.openLogDirectory()}
                        controller={deviceInstances}
                        onBrandClick={handleBrandClick}
                        native={nativeRuntime}
                        platform={platform}
                        permissions={macPermissions}
                        mouseProfileName={
                          mouseProfiles.profiles.find(profile => profile.id === mouseProfiles.runtimeMouseProfileId)
                            ?.name ?? '默认配置'
                        }
                        onToast={showBehaviorToast}
                        onPermissions={() => {
                          setSettingsSection('permissions')
                          navigateToPage('settings')
                        }}
                        onOpenAudioCalibration={openInstanceAudioCalibration}
                        driverAction={system.managedDriverAction}
                        onInstallDriver={system.installManagedDriver}
                        onUnbindDevice={system.unbindManagedInstance}
                        onRemoveDevice={system.removeManagedInstance}
                        onLegacy={deviceId => {
                          mouseProfiles.setSelectedDeviceId(deviceId)
                          const device = devices.find(d => d.id === deviceId)!
                          mouseProfiles.selectBehaviorTarget(
                            getStoredDeviceInput(device.id, device.inputIds),
                            'click',
                            false,
                          )
                          navigateToPage('mapping')
                        }}
                      />
                    }
                    nativeRuntime={nativeRuntime}
                    settingsButtonRef={settingsButtonRef}
                  />
                </AppErrorBoundary>
              )}
            </main>
          </div>
        </div>
        <AppModals
          toast={toast}
          platform={platform}
          nativeRuntime={nativeRuntime}
          macPermissions={macPermissions}
          deviceInstances={deviceInstances}
          mouseProfiles={mouseProfiles}
          pendingProfileImport={backup.pendingProfileImport}
          onCancelProfileImport={() => backup.setPendingProfileImport(null)}
          onSaveImportedProfile={backup.saveImportedProfile}
          deviceSettingsOpen={deviceSettingsOpen}
          onCloseDeviceSettings={() => setDeviceSettingsOpen(false)}
          onOpenAudioDriver={openAudioDriver}
          audioTestOpen={audioTestOpen}
          audioTestInstanceId={audioTestInstanceId}
          audioTestInstanceGain={audioTestInstanceGain}
          audioGain={system.audioControls.audioGain}
          gainError={system.audioControls.gainError}
          onUpdateInstanceAudioGain={updateInstanceAudioGain}
          onUpdateAudioGain={system.audioControls.updateAudioGain}
          onCloseAudioTest={() => {
            setAudioTestOpen(false)
            setAudioTestInstanceId(null)
          }}
          driverMigrationOpen={driverMigrationOpen}
          onCloseDriverMigration={() => setDriverMigrationOpen(false)}
          virtualAudioUpgradeOpen={virtualAudioUpgradeOpen}
          onCloseVirtualAudioUpgrade={() => setVirtualAudioUpgradeOpen(false)}
          userGuide={userGuide}
          windowsAudioDriver={system.windowsAudioDriver}
          windowsAudioDriverOpen={windowsAudioDriverOpen}
          onCloseWindowsAudioDriver={() => setWindowsAudioDriverOpen(false)}
          managedDriverCleanupOpen={managedDriverCleanupOpen}
          onCloseManagedDriverCleanup={() => setManagedDriverCleanupOpen(false)}
          legacyCleanupOpen={legacyCleanupOpen}
          onCloseLegacyCleanup={() => setLegacyCleanupOpen(false)}
          agentConfigOpen={agentConfigOpen}
          onCloseAgentConfig={() => setAgentConfigOpen(false)}
          onNavigateToPage={navigateToPage}
          onSetSettingsSection={setSettingsSection}
          onSelectInstance={setSelectedInstanceId}
          onOpenSystemSettings={system.openSystemSettings}
          onOpenLogDirectory={system.openLogDirectory}
          onInstallManagedDriver={system.installManagedDriver}
          showBehaviorToast={showBehaviorToast}
        />
      </div>
    </BehaviorLibraryContext.Provider>
  )
}

export default AppController
