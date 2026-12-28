import { BatteryIndicator } from '../../components/BatteryIndicator'
import type { DiscoveredDevice } from './model'

export function BoundDeviceInfo({
  binding,
  device,
  onRebind,
  onUnbind,
  disabled,
}: {
  binding: string
  device?: DiscoveredDevice
  onRebind: () => void
  onUnbind: () => void
  disabled: boolean
}) {
  const transport = device?.transport === 'Bluetooth' ? '蓝牙' : device?.transport
  const status = device?.identityQuality === 'ambiguous' ? '标识冲突' : device?.connected ? '已连接' : '未连接'
  return (
    <div className="managed-bound-device">
      <div className="device-binding-copy">
        <strong>{device?.name ?? '原绑定设备'}</strong>
        <small>{device ? `${transport} · ${device.id.slice(-6)}` : binding}</small>
        <span
          className={`device-binding-status${device?.identityQuality === 'ambiguous' ? ' is-unavailable' : !device?.connected ? ' is-offline' : ''}`}
        >
          <i />
          {status}
        </span>
      </div>
      <div className="managed-bound-device-actions">
        <button type="button" className="dialog-secondary" onClick={onRebind} disabled={disabled}>
          重新绑定
        </button>
        <button type="button" className="dialog-secondary" onClick={onUnbind} disabled={disabled}>
          {disabled ? '正在解除绑定…' : '解除绑定，保留配置'}
        </button>
      </div>
    </div>
  )
}

export function DeviceInformationPanel({
  binding,
  device,
  native,
}: {
  binding: string | null
  device?: DiscoveredDevice
  native: boolean
}) {
  const info = device?.deviceInfo
  const unavailable = !binding
    ? '未绑定设备'
    : !native
      ? '预览模式'
      : !device?.connected
        ? '设备未连接'
        : device.identityQuality === 'ambiguous'
          ? '设备身份冲突'
          : info?.status === 'disconnected'
            ? '蓝牙未连接'
            : info?.status === 'ready'
              ? '设备未提供'
              : info?.status === 'error'
                ? '读取失败'
                : info?.status === 'retrying'
                  ? '正在重试…'
                  : '读取中…'
  const value = (text?: string | number | null) => (!binding ? '未绑定设备' : (text ?? unavailable))
  const fields = [
    ['设备蓝牙名称', value(info?.bluetoothName)],
    ['设备蓝牙地址', value(device?.bluetoothAddress)],
    [
      '电量',
      !binding ? (
        '未绑定设备'
      ) : device?.connected && info?.status !== 'disconnected' && info?.batteryLevel != null ? (
        <BatteryIndicator level={info.batteryLevel} />
      ) : (
        unavailable
      ),
    ],
    ['制造商', value(info?.manufacturer)],
    ['型号', value(info?.modelNumber)],
    ['序列号', value(info?.serialNumber)],
    ['硬件版本', value(info?.hardwareRevision)],
    ['固件版本', value(info?.firmwareRevision)],
    ['软件版本', value(info?.softwareRevision)],
  ] as const
  return (
    <div className="settings-form-fields managed-device-information">
      {fields.map(([label, value]) => (
        <div className="settings-form-row" key={label}>
          <span className="settings-form-label">{label}：</span>
          <span className="settings-form-control">{value}</span>
        </div>
      ))}
      {binding && info?.error && (
        <p role="status" className="managed-error">
          {info.status === 'retrying' ? '读取失败，正在重试。' : '读取失败，稍后自动刷新。'}
          {info.error}
        </p>
      )}
    </div>
  )
}
