# 中国移动 GS-R30D 接入记录

正式描述符：[gs-r30d.svg](../../public/device-descriptors/gs-r30d.svg)。设备 ID `china-mobile-4bf6ee`、`kind` `chinaMobile4bf6ee` 在查明型号前生成，为保留已有映射而不改名。

## 身份

- 型号 `GS-R30D`（电池仓盖内），蓝牙名称 `YYYKQ`。
- VID `0x0416`、PID `0x0300`、`REV&0505`，与 CMIOT-A15、XM-BT-29、RC-313 相同。
- Device Information：`0x2A29` `IFLYTEK_BT2_RCU`，`0x2A24` `XFRCB22-B01-B304`，`0x2A28` `CMZDB30_B304_1601_R01_11588`。按软件版本含 `CMZDB30_B304` 识别。

## 输入来源

- 实机采集（Windows，`axonkey-cli capture key`）：`digit1` usage `0x1E`，`delete` usage `0x55`，`hash` usage `0xCC`，均为 9 字节 report `0x01`，松开全零。
- 其余按键与语音沿用 XM-BT-29 声明。Windows 实机上按键在应用内逐一点亮正常，语音在以 XM-BT-29 添加时可用；未逐键留存原始报文。
- `TV`：红外学习键（机身背面说明），不建输入。

## 未验收

- 内置版本（本次改动构建出的应用）的实机验收。
- macOS。
