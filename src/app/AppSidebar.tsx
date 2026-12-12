import type { RefObject } from 'react'
import {
  Cloud,
  Gamepad2,
  Info,
  LayoutGrid,
  Monitor,
  Moon,
  Mouse,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings2,
  Sparkles,
  Sun,
} from 'lucide-react'
import type { ThemePreference } from '../theme'

const appIconUrl = new URL('../../src-tauri/icons/128x128@2x.png', import.meta.url).href

export type SidebarDeviceItem = {
  id: string
  name: string
  artwork?: string
  isMouse?: boolean
  tone: 'ready' | 'connecting' | 'warning' | 'error' | 'muted'
  statusLabel: string
}

export type AppSidebarProps = {
  collapsed: boolean
  hideBrand?: boolean
  onToggleCollapsed: () => void
  activeSection: 'home' | 'capture' | 'settings' | 'cloud' | 'about' | 'device'
  activeDeviceId: string | null
  devices: SidebarDeviceItem[]
  enabled: boolean
  onToggleEnabled: () => void
  theme: ThemePreference
  onCycleTheme: () => void
  hasUpdate: boolean
  settingsButtonRef?: RefObject<HTMLButtonElement>
  onBrandClick: () => void
  onOpenHome: () => void
  onSelectDevice: (id: string) => void
  onOpenCapture: () => void
  onOpenAgentConfig: () => void
  onOpenCloud: () => void
  onOpenSettings: () => void
  onOpenAbout: () => void
}

const themeMeta: Record<ThemePreference, { label: string; nextLabel: string }> = {
  light: { label: '浅色', nextLabel: '深色' },
  dark: { label: '深色', nextLabel: '跟随系统' },
  system: { label: '跟随系统', nextLabel: '浅色' },
}

export function nextThemePreference(current: ThemePreference): ThemePreference {
  if (current === 'light') return 'dark'
  if (current === 'dark') return 'system'
  return 'light'
}

export function AppSidebar({
  collapsed,
  hideBrand = false,
  onToggleCollapsed,
  activeSection,
  activeDeviceId,
  devices,
  enabled,
  onToggleEnabled,
  theme,
  onCycleTheme,
  hasUpdate,
  settingsButtonRef,
  onBrandClick,
  onOpenHome,
  onSelectDevice,
  onOpenCapture,
  onOpenAgentConfig,
  onOpenCloud,
  onOpenSettings,
  onOpenAbout,
}: AppSidebarProps) {
  const currentTheme = themeMeta[theme] ?? themeMeta.light
  const ThemeIcon = theme === 'dark' ? Moon : theme === 'system' ? Monitor : Sun

  const homeItem = (
    <button
      type="button"
      className="ax-sidebar-item"
      aria-label="设备总览"
      aria-current={activeSection === 'home' ? 'page' : undefined}
      title="设备总览"
      onClick={onOpenHome}
    >
      <LayoutGrid size={15} strokeWidth={1.8} aria-hidden="true" />
      {!collapsed && <span className="ax-sidebar-item-label">设备总览</span>}
    </button>
  )
  const showHomeInHeader = hideBrand && !collapsed

  return (
    <aside className={`ax-sidebar${collapsed ? ' is-collapsed' : ''}`} aria-label="主导航">
      <div className={`ax-sidebar-header${showHomeInHeader ? ' is-home-header' : ''}`}>
        {showHomeInHeader ? (
          homeItem
        ) : !hideBrand ? (
          <button
            type="button"
            className="ax-sidebar-brand"
            aria-label="Axonkey"
            title="Axonkey"
            onClick={onBrandClick}
          >
            <img src={appIconUrl} alt="" width={20} height={20} />
            {!collapsed && <span>Axonkey</span>}
          </button>
        ) : null}
        <button
          type="button"
          className="ax-sidebar-collapse"
          aria-label={collapsed ? '展开侧边栏' : '折叠侧边栏'}
          aria-expanded={!collapsed}
          title={collapsed ? '展开侧边栏' : '折叠侧边栏'}
          onClick={onToggleCollapsed}
        >
          {collapsed ? <PanelLeftOpen size={15} aria-hidden="true" /> : <PanelLeftClose size={15} aria-hidden="true" />}
        </button>
      </div>

      <nav className="ax-sidebar-scroll" aria-label="工作区与设备">
        {!showHomeInHeader && <div className="ax-sidebar-group">{homeItem}</div>}

        <div className="ax-sidebar-group" role="group" aria-label="已接入设备">
          {!collapsed && (
            <div className="ax-sidebar-group-head">
              <span className="ax-sidebar-group-label">已接入设备</span>
              <button
                type="button"
                className="ax-sidebar-group-action"
                aria-label="适配新设备"
                aria-current={activeSection === 'capture' ? 'page' : undefined}
                title="适配新设备"
                onClick={onOpenCapture}
              >
                <Plus size={13} strokeWidth={2} aria-hidden="true" />
              </button>
            </div>
          )}
          {devices.map(device => {
            const isCurrent = activeSection === 'device' && activeDeviceId === device.id
            const DeviceIcon = device.isMouse ? Mouse : Gamepad2
            return (
              <button
                key={device.id}
                type="button"
                className="ax-sidebar-item ax-sidebar-device"
                aria-label={`${device.name} · ${device.statusLabel}`}
                aria-current={isCurrent ? 'page' : undefined}
                title={`${device.name} · ${device.statusLabel}`}
                onClick={() => onSelectDevice(device.id)}
              >
                {device.artwork ? (
                  <span className="ax-sidebar-device-artwork" aria-hidden="true">
                    <img src={device.artwork} alt="" />
                  </span>
                ) : (
                  <DeviceIcon size={15} strokeWidth={1.8} aria-hidden="true" />
                )}
                {!collapsed && <span className="ax-sidebar-item-label">{device.name}</span>}
                <span className="ax-sidebar-status-dot" data-tone={device.tone} aria-hidden="true" />
              </button>
            )
          })}
          {collapsed && (
            <button
              type="button"
              className="ax-sidebar-item ax-sidebar-add"
              aria-label="适配新设备"
              aria-current={activeSection === 'capture' ? 'page' : undefined}
              title="适配新设备"
              onClick={onOpenCapture}
            >
              <Plus size={15} strokeWidth={1.8} aria-hidden="true" />
            </button>
          )}
        </div>
      </nav>

      <div className="ax-sidebar-footer">
        <button
          type="button"
          className="ax-sidebar-item"
          aria-label="AI / CLI 配置"
          aria-haspopup="dialog"
          title="AI / CLI 配置"
          onClick={onOpenAgentConfig}
        >
          <Sparkles size={15} strokeWidth={1.8} aria-hidden="true" />
          {!collapsed && <span className="ax-sidebar-item-label">AI 配置</span>}
        </button>

        <button
          type="button"
          className="ax-sidebar-item"
          aria-label="账号与同步"
          aria-current={activeSection === 'cloud' ? 'page' : undefined}
          title="账号与同步"
          onClick={onOpenCloud}
        >
          <Cloud size={15} strokeWidth={1.8} aria-hidden="true" />
          {!collapsed && <span className="ax-sidebar-item-label">账号与同步</span>}
        </button>

        <button
          ref={settingsButtonRef}
          type="button"
          className="ax-sidebar-item"
          aria-label="设置"
          aria-current={activeSection === 'settings' ? 'page' : undefined}
          title="设置"
          onClick={onOpenSettings}
        >
          <Settings2 size={15} strokeWidth={1.8} aria-hidden="true" />
          {!collapsed && <span className="ax-sidebar-item-label">设置</span>}
        </button>

        <button
          type="button"
          className="ax-sidebar-item"
          aria-label={hasUpdate ? '关于，有新版本可用' : '关于'}
          aria-current={activeSection === 'about' ? 'page' : undefined}
          title={hasUpdate ? '关于 · 发现新版本' : '关于'}
          onClick={onOpenAbout}
        >
          <Info size={15} strokeWidth={1.8} aria-hidden="true" />
          {!collapsed && <span className="ax-sidebar-item-label">关于</span>}
          {hasUpdate && <span className="ax-sidebar-update-dot" aria-hidden="true" />}
        </button>

        <button
          type="button"
          className="ax-sidebar-item"
          aria-label={`外观主题：${currentTheme.label}，点击切换为${currentTheme.nextLabel}`}
          title={`外观：${currentTheme.label}（点击切换为${currentTheme.nextLabel}）`}
          onClick={onCycleTheme}
        >
          <ThemeIcon size={15} strokeWidth={1.8} aria-hidden="true" />
          {!collapsed && (
            <>
              <span className="ax-sidebar-item-label">外观</span>
              <span className="ax-sidebar-item-meta">{currentTheme.label}</span>
            </>
          )}
        </button>

        <button
          type="button"
          className="ax-sidebar-power"
          aria-label={enabled ? '软件功能总开关：映射运行中' : '软件功能总开关：已暂停'}
          aria-pressed={enabled}
          title={enabled ? '映射运行中 · 点击暂停' : '映射已暂停 · 点击开启'}
          onClick={onToggleEnabled}
        >
          <span className="ax-sidebar-power-dot" aria-hidden="true" />
          {!collapsed && <span className="ax-sidebar-power-label">{enabled ? '映射运行中' : '已暂停'}</span>}
        </button>
      </div>
    </aside>
  )
}
