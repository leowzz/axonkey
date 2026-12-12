import { useCallback, useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { detectBrowserPlatform, withTimeout } from '../appConfig'
import type {
  AudioProbe,
  DriverActionResult,
  MacPermissionKind,
  MacPermissions,
  ManagedDriverAction,
  Platform,
  SystemProbe,
} from '../appTypes'
import type { DeviceController } from '../devices/integration/useDeviceInstances'
import { useAudioControls } from '../hooks/useAudioControls'
import { useWindowsAudioDriver } from '../hooks/useWindowsAudioDriver'
import { logError, logInfo } from '../runtimeLogging'
import {
  beginDriverAction,
  createDefaultSystemState,
  finishDriverAction,
  managedDriverInstallMessage,
  setDeviceConnection,
  setDriverStatus,
  type DriverActionKind,
  type DriverKind,
  type SystemState,
} from '../systemState'
import { reportTencentEvent } from '../telemetry'

export type SystemSettingsPage =
  'bluetooth' | 'deviceManager' | 'sound' | 'services' | 'inputMonitoring' | 'accessibility'

export function useSystemAndDrivers({
  nativeRuntime,
  deviceInstances,
  setToast,
}: {
  nativeRuntime: boolean
  deviceInstances: DeviceController
  setToast: (message: string) => void
}) {
  const [platform, setPlatform] = useState<Platform>(detectBrowserPlatform)
  const [platformReady, setPlatformReady] = useState(!nativeRuntime)
  const [macPermissions, setMacPermissions] = useState<MacPermissions>({
    inputMonitoring: false,
    accessibility: false,
    captureActive: false,
  })
  const [permissionHelperKind, setPermissionHelperKind] = useState<MacPermissionKind | null>(null)
  const [inputAuthorizationStale, setInputAuthorizationStale] = useState(false)
  const [systemState, setSystemState] = useState<SystemState>(createDefaultSystemState)
  const [microphoneDriverAbnormal, setMicrophoneDriverAbnormal] = useState(false)
  const [microphoneDriverWarningSuppressed, setMicrophoneDriverWarningSuppressed] = useState(false)
  const [managedDriverAction, setManagedDriverAction] = useState<ManagedDriverAction | null>(null)
  const [systemProbeState, setSystemProbeState] = useState<'loading' | 'ready' | 'error'>(
    nativeRuntime ? 'loading' : 'ready',
  )
  const [signalMonitorOpening, setSignalMonitorOpening] = useState(false)
  const [signalMonitorError, setSignalMonitorError] = useState('')

  const audioProbeRunningRef = useRef(false)
  const systemProbeRunningRef = useRef(false)
  const prevHelperPermissionsRef = useRef(macPermissions)

  const windowsAudioDriver = useWindowsAudioDriver(nativeRuntime && platform === 'windows')
  const audioControls = useAudioControls({
    platform,
    nativeRuntime,
    onToast: setToast,
  })

  useEffect(() => {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return
    let active = true
    void invoke<Platform>('get_platform')
      .then(detected => {
        if (active) {
          setPlatform(detected)
          setPlatformReady(true)
        }
      })
      .catch(error => logError('Failed to detect platform', error))
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    document.documentElement.classList.toggle('macos-vibrancy', nativeRuntime && platform === 'macos')
    return () => document.documentElement.classList.remove('macos-vibrancy')
  }, [nativeRuntime, platform])

  const openSignalMonitor = async () => {
    if (!nativeRuntime || platform !== 'macos' || signalMonitorOpening) return
    setSignalMonitorOpening(true)
    setSignalMonitorError('')
    try {
      await invoke('open_signal_monitor')
    } catch (error) {
      setSignalMonitorError(`无法打开语音链路监测：${String(error)}`)
    } finally {
      setSignalMonitorOpening(false)
    }
  }

  const openSystemSettings = async (page: SystemSettingsPage) => {
    try {
      await invoke('open_system_settings', { page })
      return true
    } catch (error) {
      logError(`Failed to open system settings: ${page}`, error)
      setToast(`浏览器预览无法打开${platform === 'macos' ? '系统设置' : 'Windows 设置'}`)
      window.setTimeout(() => setToast(''), 2200)
      return false
    }
  }

  const probeSystemState = useCallback(async (showChecking = true) => {
    if (systemProbeRunningRef.current || typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window))
      return false
    systemProbeRunningRef.current = true
    if (showChecking) {
      setSystemState(current => setDeviceConnection(current, { status: 'checking', message: '正在检查 RC003…' }))
    }
    try {
      const probe = await invoke<SystemProbe>('probe_system_state')
      setPlatform(probe.platform)
      setMicrophoneDriverAbnormal(probe.platform === 'windows' && probe.microphone_driver_abnormal)
      setMicrophoneDriverWarningSuppressed(probe.platform === 'windows' && probe.microphone_driver_warning_suppressed)
      setInputAuthorizationStale(probe.platform === 'macos' && probe.input_authorization_stale === true)
      const mappingRecovering =
        probe.platform === 'macos' &&
        probe.input_backend_error === 'RC003 modifier hardware mappings could not be applied'
      setMacPermissions(prev => {
        const inputMonitoring = probe.input_monitoring_granted === true
        const accessibility = probe.accessibility_granted === true
        const captureActive = probe.capture_active
        return prev.inputMonitoring === inputMonitoring &&
          prev.accessibility === accessibility &&
          prev.captureActive === captureActive
          ? prev
          : { inputMonitoring, accessibility, captureActive }
      })
      setSystemState(current => {
        const connectedDevice = {
          status: 'connected' as const,
          name: '小米遥控器 RC003',
          hardwareId: probe.device_hardware_id ?? undefined,
          message:
            probe.platform === 'macos'
              ? probe.input_authorization_stale
                ? '蓝牙已连接，但当前构建没有 HID 输入权限；重新授权后电源键、返回键等映射才会生效。'
                : probe.capture_active
                  ? 'IOKit 已识别 RC003，原始按键已被拦截。'
                  : 'macOS 已识别 RC003；启用映射后会由 Axonkey 接管。'
              : probe.device_hardware_id
                ? 'Windows 已检测到 RC003；设备驱动状态请在设备工作区查看。'
                : 'Windows 已检测到 RC003；按任意键唤醒后即可接管输入。',
        }
        const disconnectedDevice = {
          status: 'disconnected' as const,
          name: undefined,
          hardwareId: undefined,
          message: '未检测到 RC003，请确认蓝牙已配对并按任意键唤醒。',
        }
        const device = probe.rc003_connected ? connectedDevice : disconnectedDevice
        const macPermissionsReady = probe.input_monitoring_granted === true && probe.accessibility_granted === true
        const inputStatus = probe.input_authorization_stale
          ? 'error'
          : !macPermissionsReady
            ? 'missing'
            : probe.input_backend_error
              ? 'error'
              : probe.input_backend_ready
                ? 'installed'
                : 'checking'
        const inputMessage = probe.input_authorization_stale
          ? '当前构建的输入监控授权已失效。请在系统设置中移除旧 Axonkey，重新添加当前 Axonkey.app 并打开开关。'
          : !macPermissionsReady
            ? '需要授予输入监控和辅助功能权限。'
            : probe.input_backend_error
              ? mappingRecovering
                ? 'RC003 硬件按键映射尚未恢复，正在自动重试。'
                : `输入服务异常：${probe.input_backend_error}`
              : probe.capture_active
                ? 'macOS 原生输入服务已接管并拦截 RC003 原始按键。'
                : 'macOS 原生输入服务已就绪。'
        const next =
          probe.platform === 'macos'
            ? setDriverStatus(current, 'input', inputStatus, { message: inputMessage })
            : current
        if (!showChecking) {
          const unchanged =
            next.device.status === device.status &&
            next.device.name === device.name &&
            next.device.hardwareId === device.hardwareId &&
            next.device.message === device.message
          return unchanged ? next : setDeviceConnection(next, device)
        }
        return setDeviceConnection(next, device)
      })
      setSystemProbeState('ready')
      return true
    } catch (error) {
      logError('System probe failed', error)
      if (showChecking) {
        setSystemState(current => setDeviceConnection(current, { status: 'error', message: String(error) }))
      }
      setSystemProbeState('error')
      return false
    } finally {
      systemProbeRunningRef.current = false
    }
  }, [])

  const probeAudioState = useCallback(async () => {
    if (audioProbeRunningRef.current || typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return
    audioProbeRunningRef.current = true
    // Keep the last result visible during subsequent probes, including polling.
    setSystemState(current =>
      current.drivers.audio.status !== 'unknown'
        ? current
        : setDriverStatus(current, 'audio', 'checking', {
            message:
              platform === 'macos'
                ? '正在检查 MiRemoteV 2ch 与 RC003 语音通道…'
                : '正在检查 Quarbor Virtual Microphone 虚拟麦克风…',
          }),
    )
    try {
      const probe = await withTimeout(invoke<AudioProbe>('probe_audio_state'), 5_000, '检测超时，请点击“重新检测”再试')
      const outputName = platform === 'macos' ? 'MiRemoteV 2ch' : 'Quarbor Virtual Microphone'
      const stateMessage = probe.forwarding
        ? `正在把 RC003 麦克风音频转发到 ${outputName}。`
        : probe.state === 'stopped' && !probe.outputReady
          ? '设备语音服务未启用，当前不会输出声音。'
          : probe.state === 'ready'
            ? `${outputName} 已就绪，RC003 语音通道已连接。`
            : probe.state === 'connecting' || probe.state === 'scanning'
              ? `${outputName} 已就绪，正在连接 RC003 语音通道。`
              : probe.error
                ? `${outputName} 已就绪；语音通道：${probe.error}`
                : `${outputName} 已就绪，按住语音键时会自动开始转发。`
      const nextAudioStatus = probe.driverInstalled ? 'installed' : 'missing'
      const nextAudioMessage = probe.driverInstalled
        ? stateMessage
        : platform === 'macos'
          ? '未检测到 MiRemoteV 2ch 虚拟麦克风驱动。'
          : '未检测到 Quarbor Virtual Microphone 虚拟麦克风驱动。'
      setSystemState(current => {
        if (current.drivers.audio.status === nextAudioStatus && current.drivers.audio.message === nextAudioMessage) {
          return current
        }
        return setDriverStatus(current, 'audio', nextAudioStatus, {
          message: nextAudioMessage,
        })
      })
    } catch (error) {
      logError('Audio probe failed', error)
      const detail = error instanceof Error ? error.message : String(error)
      setSystemState(current =>
        setDriverStatus(current, 'audio', 'error', {
          message: `音频检测失败：${detail}。可点击“重新检测”，不影响按键映射。`,
        }),
      )
    } finally {
      audioProbeRunningRef.current = false
    }
  }, [platform])

  const runDriverAction = async (driver: DriverKind, action: DriverActionKind) => {
    if (driver === 'input') return
    setSystemState(current => beginDriverAction(current, driver, action))
    try {
      logInfo(`Starting driver action: ${driver}/${action}`)
      const result = await invoke<DriverActionResult>('launch_driver_action', { driver, action })
      const driverName =
        driver === 'audio' ? (platform === 'macos' ? 'MiRemoteV 2ch' : 'Quarbor Virtual Microphone') : '按键驱动'
      const restartRequired = result.rebootRequired
      const reportedStatus = action === 'install' ? (restartRequired ? 'restartRequired' : 'installed') : 'missing'
      setSystemState(current =>
        finishDriverAction(current, driver, action, {
          success: true,
          status: reportedStatus,
          restartRequired,
          message:
            platform === 'macos'
              ? `${driverName}${action === 'install' ? '安装' : '卸载'}已完成，Core Audio 已刷新。日志：${result.logPath}`
              : `${driverName}${action === 'install' ? '安装' : '卸载'}已完成，${restartRequired ? '请重启 Windows' : '无需重启 Windows'}。日志：${result.logPath}`,
        }),
      )
      if (platform === 'macos') window.setTimeout(() => void probeAudioState(), 800)
      logInfo(`Driver action completed: ${driver}/${action}`)
    } catch (error) {
      logError(`Driver action failed: ${driver}/${action}`, error)
      const browserPreview = typeof window !== 'undefined' && !('__TAURI_INTERNALS__' in window)
      setSystemState(current =>
        finishDriverAction(current, driver, action, {
          success: false,
          status: 'error',
          error: browserPreview ? '浏览器预览不会启动系统脚本，请在 Tauri 桌面版中操作。' : String(error),
        }),
      )
    }
  }

  const installManagedDriver = async (instanceId: string) => {
    if (managedDriverAction?.status === 'running') {
      return { ok: false, status: 'error' as const, error: '驱动安装正在进行中，请稍候。' }
    }
    setManagedDriverAction({ instanceId, status: 'running' })
    if (platform === 'windows') reportTencentEvent('windows_hid_driver_install')
    try {
      const result = await invoke<DriverActionResult>('install_device_driver', { instanceId })
      await deviceInstances.refresh()
      await new Promise(resolve => window.setTimeout(resolve, 900))
      await deviceInstances.refresh()
      const message = managedDriverInstallMessage(result)
      if (result.installationState === 'restart_before_install') {
        setManagedDriverAction({ instanceId, status: 'restartRequired', message })
        setToast(message)
        window.setTimeout(() => setToast(''), 3200)
        return { ok: false, status: 'restartRequired' as const, message }
      }
      setManagedDriverAction(null)
      setToast(message)
      window.setTimeout(() => setToast(''), 3200)
      return { ok: true, status: 'installed' as const, message }
    } catch (error) {
      const errorMessage = String(error)
      setManagedDriverAction(current => (current ? { ...current, status: 'error', error: errorMessage } : current))
      return { ok: false, status: 'error' as const, error: errorMessage }
    }
  }

  const unbindManagedInstance = async (instanceId: string) => {
    try {
      if (nativeRuntime) {
        await invoke('unbind_device_instance', { instanceId })
      } else {
        await deviceInstances.update(instanceId, item => ({ ...item, binding: null }))
      }
      await deviceInstances.refresh()
      setToast('物理设备已解除绑定')
      window.setTimeout(() => setToast(''), 3200)
    } catch (error) {
      setToast(String(error))
      window.setTimeout(() => setToast(''), 4200)
      throw error
    }
  }

  const removeManagedInstance = async (instanceId: string) => {
    await unbindManagedInstance(instanceId)
    try {
      await deviceInstances.remove(instanceId)
      await deviceInstances.refresh()
      setToast('设备已移除')
      window.setTimeout(() => setToast(''), 3200)
    } catch (error) {
      setToast(String(error))
      window.setTimeout(() => setToast(''), 4200)
      throw error
    }
  }

  const requestMacPermission = async (kind: MacPermissionKind) => {
    const permissionName = kind === 'inputMonitoring' ? '输入监控' : '辅助功能'
    setPermissionHelperKind(kind)
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      try {
        await invoke('set_permission_helper_mode', { enabled: true })
      } catch (error) {
        logError('Failed to enable permission helper mode', error)
        setToast(`无法切换授权小窗：${String(error)}`)
      }
    }
    setToast(`正在打开${permissionName}授权…`)
    let granted = false
    try {
      logInfo(`Requesting macOS permission: ${kind}`)
      granted = await invoke<boolean>('request_macos_permission', { kind })
      if (granted) {
        setToast(`${permissionName}权限已授权`)
      } else {
        const opened = await openSystemSettings(kind)
        if (opened) setToast(`已打开${permissionName}设置`)
      }
    } catch (error) {
      logError(`Failed to request macOS permission: ${kind}`, error)
      const browserPreview = typeof window !== 'undefined' && !('__TAURI_INTERNALS__' in window)
      if (browserPreview) {
        setToast('浏览器预览不会打开系统设置')
      } else {
        setToast(`无法请求系统权限：${String(error)}`)
        await openSystemSettings(kind)
      }
    }
    window.setTimeout(() => setToast(''), granted ? 1800 : 2600)
    window.setTimeout(() => void probeSystemState(false), 900)
  }

  const closePermissionHelper = async () => {
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      try {
        await invoke('set_permission_helper_mode', { enabled: false })
      } catch (error) {
        logError('Failed to restore the main window after permission helper', error)
        setToast(`无法恢复主窗口：${String(error)}`)
      }
    }
    setPermissionHelperKind(null)
    void probeSystemState(false)
  }

  const revealCurrentApp = async () => {
    try {
      logInfo('Revealing the current Axonkey app in Finder')
      await invoke('reveal_current_app')
      setToast('已在 Finder 中定位 Axonkey')
    } catch (error) {
      logError('Failed to reveal the current Axonkey app', error)
      const browserPreview = typeof window !== 'undefined' && !('__TAURI_INTERNALS__' in window)
      setToast(browserPreview ? '桌面版会在 Finder 中定位 Axonkey' : `无法定位 Axonkey：${String(error)}`)
    }
    window.setTimeout(() => setToast(''), 2400)
  }

  const startCurrentAppDrag = async () => {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
      setToast('桌面版支持直接拖动 Axonkey.app')
      window.setTimeout(() => setToast(''), 2000)
      return
    }
    try {
      await invoke('start_current_app_drag')
    } catch (error) {
      logError('Failed to start Axonkey file drag', error)
      void revealCurrentApp()
    }
  }

  const openLogDirectory = async () => {
    try {
      const info = await invoke<{ directory: string; currentFile: string }>('open_log_directory')
      logInfo('User opened the runtime log directory')
      setToast(`日志目录已打开：${info.directory}`)
    } catch (error) {
      logError('Failed to open the runtime log directory', error)
      setToast(nativeRuntime ? `无法打开日志目录：${String(error)}` : '浏览器预览不会打开日志目录')
    }
    window.setTimeout(() => setToast(''), 2600)
  }

  const dismissMicrophoneDriverWarning = async () => {
    try {
      setMicrophoneDriverWarningSuppressed(await invoke<boolean>('dismiss_microphone_driver_warning'))
    } catch (error) {
      logError('Failed to dismiss microphone driver warning', error)
      setToast(`无法关闭提醒：${String(error)}`)
      window.setTimeout(() => setToast(''), 2400)
    }
  }

  useEffect(() => {
    document.body.classList.toggle('permission-helper-mode', permissionHelperKind !== null)
    return () => document.body.classList.remove('permission-helper-mode')
  }, [permissionHelperKind])

  useEffect(() => {
    if (!permissionHelperKind || typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return
    const interval = window.setInterval(() => void probeSystemState(false), 1_000)
    return () => window.clearInterval(interval)
  }, [permissionHelperKind, probeSystemState])

  useEffect(() => {
    const prev = prevHelperPermissionsRef.current
    prevHelperPermissionsRef.current = macPermissions
    if (!permissionHelperKind) return
    if (!prev.inputMonitoring && macPermissions.inputMonitoring && !macPermissions.accessibility) {
      setPermissionHelperKind('accessibility')
      void openSystemSettings('accessibility')
    } else if (!prev.accessibility && macPermissions.accessibility && !macPermissions.inputMonitoring) {
      setPermissionHelperKind('inputMonitoring')
      void openSystemSettings('inputMonitoring')
    }
  }, [macPermissions, permissionHelperKind])

  useEffect(() => {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return
    const runIfVisible = () => {
      if (typeof document !== 'undefined' && document.hidden) return
      void probeSystemState(false)
    }
    const initialTimer = window.setTimeout(runIfVisible, 1_200)
    const interval = window.setInterval(runIfVisible, 3_000)
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) void probeSystemState(false)
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.clearTimeout(initialTimer)
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [probeSystemState])

  useEffect(() => {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return
    const runIfVisible = () => {
      if (typeof document !== 'undefined' && document.hidden) return
      void probeAudioState()
    }
    const initialTimer = window.setTimeout(runIfVisible, 1_500)
    const interval = window.setInterval(runIfVisible, 30_000)
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) void probeAudioState()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.clearTimeout(initialTimer)
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [probeAudioState])

  return {
    platform,
    platformReady,
    macPermissions,
    permissionHelperKind,
    setPermissionHelperKind,
    inputAuthorizationStale,
    systemState,
    systemProbeState,
    microphoneDriverAbnormal,
    microphoneDriverWarningSuppressed,
    managedDriverAction,
    windowsAudioDriver,
    audioControls,
    signalMonitorOpening,
    signalMonitorError,
    openSignalMonitor,
    runDriverAction,
    installManagedDriver,
    unbindManagedInstance,
    removeManagedInstance,
    openSystemSettings,
    requestMacPermission,
    closePermissionHelper,
    revealCurrentApp,
    startCurrentAppDrag,
    openLogDirectory,
    probeSystemState,
    probeAudioState,
    dismissMicrophoneDriverWarning,
  }
}
