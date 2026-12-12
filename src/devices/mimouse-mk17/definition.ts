import type { DeviceSupportPackage } from '../types.ts'
import { mimouseMk17View } from './view.ts'

/**
 * 咪鼠 AI 键盘/小键盘（MK17 AI）。
 *
 * 智能键不走标准键盘集合，而是通过厂商自定义 HID 通道（Usage Page 0xFF12）
 * 上报 0x05 / 0x9F 帧。因此这里只声明厂商通道的身份匹配与输入，
 * 打字键仍由系统原生处理，不拦截、不接管。
 *
 * `usesVendorUsbHid: true` 表示该设备在 Windows 上按标准 HID 共享读取即可，
 * 不能为它安装 Quarbor 按键驱动（那会顶替掉一把真实在用的键盘）。
 */
export const mimouseMk17SupportPackage: DeviceSupportPackage = {
  kind: 'mimouseMk17',
  name: '咪鼠 MK17 AI',
  model: 'MK17 AI',
  artwork: mimouseMk17View.artworkUrl,
  inputs: mimouseMk17View.buttons,
  remoteView: { ...mimouseMk17View, usesVendorUsbHid: true },
}
