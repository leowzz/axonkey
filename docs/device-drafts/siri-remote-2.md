# Siri Remote 2（A2540 / A2854）图稿与协议接入记录

- 状态：已转正至 `public/device-descriptors/siri-remote-2.svg`（`kind = "siriRemote2"`，`deviceId = "siri-remote-2"`）
- 厂商 / 型号：`Apple` / `A2540 / A2854`（第 2 代 Lightning `0x0314` 与第 3 代 USB-C `0x0315` 共用同一 13 键外观与 HID 编码）
- 图形视图：正面 12 个按键热区（`data-ak-view="front"`）+ 右侧面 1 个侧键热区（`data-ak-view="side"`），顶部麦克风孔与正面右边缘侧键薄边仅作装饰，不含商标图形。

## 1. 身份匹配规则

- 蓝牙 BLE HID：`transport="bluetooth-hid"`，`vid="0x004C|0x01004C|0x02004C"`，`pid="0x0314|0x0315"`，`usage-page="0x0C|0x01|0x07|0xFF00"`，`service="00001812-0000-1000-8000-00805F9B34FB"`，`windows-prefix="BTHLEDEVICE"`（排除 Magic Mouse `0x0269`、1 代 Siri Remote `0x0266`/`0x026D` 及非按键传感器集合 `0x20`）。
- USB 有线 HID：`transport="usb-hid"`，`vid="0x05AC"`，`pid="0x0314|0x0315"`，`usage-page="0x0C|0x01|0x07|0xFF00"`，`windows-prefix="HID\"` 或 `"USB\"`。

## 2. 输入清单与编码（13 键）

同时声明原始 BLE 3 字节 16-bit 位掩码报告（Report ID `0xFB`）以及 `viberemote` 所用的标准 Consumer（`0x0C`）/ Boot Keyboard（`0x07`）HID Usage，不同报告分组独立维护状态：

| Order | Stable Input ID | 标签 | 视图 | BLE `0xFB` 按下报文 | Consumer (`0x0C`) | Keyboard (`0x07`) |
| ---: | --- | --- | --- | --- | --- | --- |
| 0 | `siri-remote-2.power` | 电源 | `front` | `FB 10 00` (`offset=1, bit=4`) | `0x0030` | `0x0066` |
| 1 | `siri-remote-2.up` | 方向上 | `front` | `FB 00 02` (`offset=2, bit=1`) | `0x0042` | `0x0052` |
| 2 | `siri-remote-2.right` | 方向右 | `front` | `FB 00 04` (`offset=2, bit=2`) | `0x0045` | `0x004F` |
| 3 | `siri-remote-2.down` | 方向下 | `front` | `FB 00 08` (`offset=2, bit=3`) | `0x0043` | `0x0051` |
| 4 | `siri-remote-2.left` | 方向左 | `front` | `FB 00 10` (`offset=2, bit=4`) | `0x0044` | `0x0050` |
| 5 | `siri-remote-2.select` | 确认 (Select) | `front` | `FB 08 00` (`offset=1, bit=3`) | `0x0041` / `0x0080` | `0x002C` |
| 6 | `siri-remote-2.back` | 返回 | `front` | `FB 40 00` (`offset=1, bit=6`) | `0x0224` / `0x0040` | `0x0029` |
| 7 | `siri-remote-2.tv` | TV / 主页 | `front` | `FB 01 00` (`offset=1, bit=0`) | `0x0060` / `0x0223` | `0x0028` |
| 8 | `siri-remote-2.play-pause` | 播放 / 暂停 | `front` | `FB 00 01` (`offset=2, bit=0`) | `0x00CD` | — |
| 9 | `siri-remote-2.mute` | 静音 | `front` | `FB 80 00` (`offset=1, bit=7`) | `0x00E2` | — |
| 10 | `siri-remote-2.volume-up` | 音量加 | `front` | `FB 02 00` (`offset=1, bit=1`) | `0x00E9` | — |
| 11 | `siri-remote-2.volume-down` | 音量减 | `front` | `FB 04 00` (`offset=1, bit=2`) | `0x00EA` | — |
| 12 | `siri-remote-2.siri` | Siri / 语音 | `side` | `FB 20 00` (`offset=1, bit=5`) | `0x0004` / `0x0221` | — |

## 3. 未启用能力与后续待实测项

- **语音麦克风**：遥控器内置麦克风走 Apple 私有 `0xFA` Opus 音频流，当前未声明 `<ak:voice>`，`siri-remote-2.siri` 作为普通按键映射单击、双击、长按或按住快捷键。
- **触控板滑动**：圆环表面多点触控报文（`0xFC`，11/18 字节）在一期按键模式中自动忽略，不干扰 `0xFB` 按键保持态；触控光标移动与双指滚动留待二期扩展。
- **实机回验**：后续在 Windows（Quarbor BLE / USB）与 macOS（`IOHIDManager` / `hidapi`）连接 A2540 / A2854 实物时，核验蓝牙重连是否需额外 Feature Report 握手及 macOS 蓝牙集合原始报告格式。
