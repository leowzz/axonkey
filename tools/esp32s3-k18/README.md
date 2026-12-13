# Kivo K18 S3 (ESP32-S3) 固件

面向 `YD-ESP32-S3` 三分区 18 键直连机械小键盘的 Vendor Raw HID 固件。通过单一厂商页 HID 接口（`0x303A:0xA018`，`Usage Page 0xFF60 / Usage 0x01`）向 Axonkey 上报 18 键全键无冲位图，Windows 与 macOS 双端均无需安装拦截驱动。

## 硬件定义

- 主控：`esp32-s3-devkitc-1`（`YD-ESP32-S3`，芯片反装、Type-C 插 USB-OTG 口）
- 按键：`K01..K18` 直连 18 路 `INPUT_PULLUP` 安全 GPIO（低电平触发，10 ms 独立非对称消抖：按下零延迟触发、按住续期防抖、松开延迟确认）：
  - Row 2（后排）：`K01=IO12`, `K02=IO11`, `K03=IO10`, `K04=IO38`, `K05=IO47`, `K06=IO21`
  - Row 1（中排）：`K07=IO17`, `K08=IO16`, `K09=IO15`, `K10=IO41`, `K11=IO40`, `K12=IO39`
  - Row 0（前排）：`K13=IO6`, `K14=IO5`, `K15=IO4`, `K16=IO1`, `K17=IO2`, `K18=IO42`
- 串口与升级：保留 USB CDC（支持 1200 bps 自动进下载模式）并暴露 ESP32-S3 eFuse 唯一 MAC 序列号（支持多台同型号独立绑定）

## HID 报文约定

单一 Top-Level Application Collection（`Usage Page 0xFF60`，`Usage 0x01`）：

| Report ID | 类型 | 线长 | 结构（紧跟 1B Report ID 的载荷） |
| --- | --- | --- | --- |
| `0x01` | Input | 8 B | `key_bitmap: u32 LE`（`bit 0..17` 对应 `K01..K18`）、`enc_delta: i8 (0)`、`flags: u8 (0)`、`seq: u8` |
| `0x01` | Feature | 8 B | 当前状态快照 `[key_bitmap: u32 LE, 0, 0, seq]` |

## 构建与烧录

```sh
cd tools/esp32s3-k18
pio run -e esp32s3
pio run -e esp32s3 -t upload
```
