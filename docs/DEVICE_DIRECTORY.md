# 设备目录与扩展边界

设备实现按型号聚合，所有物理设备与手机端均通过独立实例层（`DeviceHub` / `InstanceWorkspace`）管理扫描、绑定、多配置文件、应用专属配置和后台监听，允许同型号多实例；系统鼠标保留独立的系统级配置入口。概念、平台差异和接入步骤见 [设备集成约定](DEVICE_INTEGRATION.md)。

## 内置设备清单（19 款 SVG 描述符 + 系统鼠标）

运行时内置描述符位于 `public/device-descriptors/`，同时支持云端同步描述符（`cloud-device-descriptors.json`）与本机自定义热加载（`app_data_dir()/custom-devices/`），加载优先级为 **本机自定义 > 云端同步 > 内置兜底**。

| `DeviceKind` | SVG 描述符 | 前端目录 | Rust 入口 | 传输 / 语音与特性 |
| --- | --- | --- | --- | --- |
| `rc003` | `rc003.svg` | `src/devices/xiaomi-remote/` | `src-tauri/src/devices/xiaomi_remote/` | 蓝牙 HID + ATVV BLE GATT 语音（ADPCM） |
| `cmiotA15` | `cmiot-a15.svg` | `src/devices/cmiot-a15-remote/` | `src-tauri/src/devices/cmiot_a15/` | 蓝牙 HID + `0xF8`/`0xFC` G.722.1 语音（支持按住/点按） |
| `xmBt29` | `xm-bt-29.svg` | `src/devices/xm-bt-29-remote/` | `src-tauri/src/devices/xm_bt_29/`（回归测试） | 蓝牙 HID（复用 A15 语音链路，含数字键） |
| `rc313` | `rc313.svg` | `src/devices/rc-313-remote/` | 由 `descriptor_registry.rs` 加载 | 蓝牙 HID（复用 A15 语音链路） |
| `obeRcuR5` | `obe-rcu-r5.svg` | `src/devices/obe-rcu-r5-remote/` | `src-tauri/src/devices/obe_rcu_r5/` | 蓝牙 HID + `0x1E` 加密 SBC 语音 |
| `tclRc802a` | `tcl-rc802a.svg` | `src/devices/tcl-rc802a-remote/` | `src-tauri/src/devices/tcl_rc802a/` | 蓝牙 HID（22 键，联合 GATT 条件）+ EB/EC ICO 按住语音 |
| `tclRc902n` | `tcl-rc902n.svg` | `src/devices/tcl-rc902n-remote/` | `src-tauri/src/devices/tcl_rc902n/` | 蓝牙 HID（22 键，联合 GATT 条件）+ ATVV BLE HTT 语音 |
| `tclRc902v` | `tcl-rc902v.svg` | `src/devices/tcl-rc902v-remote/` | `src-tauri/src/devices/tcl_rc902v/` | 蓝牙 HID（27 键，联合 GATT 条件）+ ATVV BLE HTT 语音 |
| `googleChromecast` | `google-chromecast.svg` | `src/devices/google-chromecast-remote/` | `src-tauri/src/devices/google_chromecast/` | Google Chromecast A0，14 个 HID 按键，Windows 语音键由 ATVV 开始和结束通知驱动 |
| `rmfTx800c` | `rmf-tx800c.svg` | `src/devices/rmf-tx800c-remote/` | 由 `descriptor_registry.rs` 加载 | 蓝牙 HID（Sony TV VRC 001）+ ATVV 控制事件麦克风 |
| `hisenseRcf3b65` | `hisense-rcf3b65.svg` | `src/devices/hisense-rcf3b65-remote/` | `src-tauri/src/devices/hisense_rcf3b65/` | 蓝牙 HID（18 键，音频待接入） |
| `phicommDb1R` | `phicomm-db1-r.svg` | `src/devices/phicomm-db1-r-remote/` | `src-tauri/src/devices/phicomm_db1_r/` | 蓝牙 HID（12 键，音频待接入） |
| `oneplusRc001a` | `oneplus-rc-001a-remote/` | `src/devices/oneplus-rc-001a-remote/` | `src-tauri/src/devices/oneplus_rc_001a/` | 蓝牙 HID（13 键，音频待接入） |
| `xboxBluetooth` | `xbox.svg` | `src/devices/xbox-controller/` | `src-tauri/src/devices/xbox/`（回归测试） | 蓝牙 HID 手柄（按键 + 扳机/摇杆阈值 + 帽开关） |
| `kivoK18Lite` | `kivo-k18-lite.svg` | `src/devices/kivo-k18-lite/` | `src-tauri/src/devices/kivo_k18_lite/` | USB Raw HID（免驱，18 键 + OLED 屏幕配置） |
| `g17Touch` | `g17-touch.svg` | `src/devices/g17-touch/` | 由 `descriptor_registry.rs` 加载 | USB Raw HID（免驱，17 机械键 + 4 段电容滑条） |
| `axonkeyMobile` | `axonkey-mobile.svg` | `src/devices/axonkey-mobile/` | `src-tauri/src/mobile_host/` | 局域网 TLS WebSocket 手机端（`axonkey.mobile/1`） |
| `mouse`（系统鼠标） | 无固定 SVG | `src/devices/system-mouse/` | `src-tauri/src/input_service/mouse*.rs` | 系统级鼠标按键、四向滚轮与屏幕边缘 |

## 前端目录结构

```text
src/devices/
  types.ts                      公共设备、按键视图、设置页契约
  index.ts                      跨型号公共出口
  registry.ts                   旧型号级元数据注册（系统鼠标与历史迁移兼容）
  pages.ts                      旧型号级设置页注册
  generatedDescriptors.ts       由 scripts/generate-device-descriptors.mjs 自动生成，勿手改
  bundledModelCatalog.json      内置设备型号目录兜底数据
  bundledPresets.ts             内置设备预制配置兜底数据
  shared/
    descriptorSvg.ts            生成索引与运行时自定义/云端 SVG 到设备视图的统一适配
    RemoteControl.tsx           协议 SVG 共用的按键交互图渲染器
    DeviceWorkspaceHeader.tsx   设备工作区顶栏
    DeviceSettingsDrawer.tsx    设备设置与设备信息侧抽屉
  integration/
    model.ts                    聚合 19 款内置支持包与实例契约（含 quarborTarget 绑定字段）
    useDeviceInstances.ts       原生快照查询、串行保存（put_device_instance）与浏览器预览存储
    useInstanceMappingState.ts  实例工作区映射编辑状态与触发切换
    useVoiceAmplitude.ts        实例语音波形振幅订阅
    DeviceHub.tsx               设备首页、安全网横幅、本机自定义型号管理与工作台调度
    DeviceCard.tsx              已添加设备卡片（状态、配置切换、语音/驱动/绑定操作）
    DeviceDiscoverySection.tsx  在线与已配对设备发现列表分区
    DeviceInfoPanel.tsx         BLE GATT 设备信息与电量详情面板
    DiscoveryHelpDialog.tsx     设备发现帮助弹窗
    IntegrationControls.tsx     实例绑定、解绑与驱动状态通用控件
    IntegrationDialog.tsx       设备集成绑定与本地自定义型号管理弹窗
    InstanceWorkspace.tsx       设备实例映射工作区
    TroubleshootModalDialog.tsx 故障排查弹窗容器
    ConnectionTroubleshootPage.tsx  连接排查向导
    railOverview.ts             设备状态栏与侧边栏状态摘要计算
    applicationProfiles.ts      实例级按应用自动切换配置辅助
    instanceProfiles.ts         实例配置管理逻辑
    instanceCli.ts              实例侧 CLI 辅助
    ModelMarkdown.tsx           设备型号说明 Markdown 渲染
  capture/
    DeviceCaptureWorkbench.tsx  应用内 4 步零门槛「适配新设备」Studio 主控制器
    CaptureDeviceList.tsx       步骤 1：候选设备列表、安全分级与 Quarbor 驱动挂载
    CaptureSafetyBanner.tsx     Windows 常驻「一键恢复系统原生驱动」安全网横幅（复用至 DeviceHub）
    CaptureSafetyConfirmDialog.tsx  驱动挂载前 UAC 透明提示、Keep-Alive 自动回滚与退出清理弹窗
    CaptureTemplateBuilder.tsx  步骤 2：5 类内置外形模板、边按边建键、安全克隆与本地 SVG 导入
    CaptureLearnPanel.tsx       步骤 3：实时学习按键、高频噪声过滤与事件流拖放配对面板
    CaptureSvgStage.tsx         SVG 选键、热区高亮与实时试按舞台
    CaptureVerifyAndInstallPanel.tsx  步骤 4：逐键试按验证、编译与一键保存启用面板
    templates.ts                5 类 SVG 模板生成器、动态建键规格与安全 custom.* ID 克隆工具
    model.ts                    Studio 状态契约、事件配对算法与 Tauri capture/devices 命令封装
  <model-dir>/                  各型号薄支持包（definition.ts / view.ts，按需含专属组件如 KivoScreenEditor、MobileDeviceConnectionCard）
  system-mouse/                 系统鼠标定义、区域与输入 ID（inputs.ts）及设置页
  xbox-controller/              手柄定义、输入导出（inputs.ts）与资源说明
```

- 协议图形统一放在 `public/device-descriptors/`，`scripts/generate-device-descriptors.mjs` 在开发/构建前生成 `src/devices/generatedDescriptors.ts`；运行时云端与本机自定义 SVG 通过 `shared/descriptorSvg.ts` 的 `parseRuntimeDescriptorSvg` 动态解析为相同视图结构。
- `registry.ts` / `pages.ts` 仅保留给系统鼠标和历史配置迁移，新增设备型号只需接入 `descriptor_registry.rs` 与 `integration/model.ts`。

## Rust 与原生桥接目录

```text
src-tauri/src/devices/
  mod.rs                        声明型号与共享模块
  shared.rs                     蓝牙 HID 服务标识解析
  device_descriptor.rs          SVG 元数据入口解析和校验
  descriptor_registry.rs        19 款内置描述符 + 云端同步 + 本机 custom-devices/ 注册表
  engine.rs                     通用报告解码、状态分组与轴/扳机滞回阈值
  xiaomi_remote/                RC003 入口与 voice/{mod,atvv,macos}.rs
  cmiot_a15/                    CMIOT-A15 音频会话、录音控制、FC 分片重组、G.722.1（siren.rs）与 README.md
  obe_rcu_r5/                   OBE-RCU-R5 描述符与加密 SBC 语音解码（voice.rs）
  tcl_rc802a/                   TCL RC802A 描述符、ICO 语音与回归测试（README.md / tests.rs）
  tcl_rc902n/                   TCL RC902N 描述符与说明（README.md）
  tcl_rc902v/                   TCL RC902V 描述符与说明（README.md）
  google_chromecast/            A0 设备描述、按住说话协议与回归测试
  hisense_rcf3b65/              Hisense RCF3B65 描述符与回归测试
  phicomm_db1_r/                斐讯 DB1-R 描述符与回归测试
  oneplus_rc_001a/              OnePlus RC-001A 描述符与回归测试
  kivo_k18_lite/                Kivo K18 Lite 描述符与 OLED 点阵字体/绘制（font.rs）
  xbox/                         Xbox 真实报告回归测试（#[cfg(test)]）
  xm_bt_29/                     XM-BT-29 回归测试（#[cfg(test)]）

src-tauri/src/audio_service/
  atvv.rs                       ATVV 会话、控制报文与 IMA ADPCM 解码
  windows.rs                    Windows GATT 连接与虚拟麦克风转发

src-tauri/src/commands/
  mod.rs                        Tauri 命令模块聚合
  devices.rs                    设备快照、实例增删改（put_device_instance(quarborTarget)）、云端与本机 custom-devices/（install/read/delete/list/open）
  capture.rs                    Studio 采集命令（capture_list_candidates / capture_list_bound_drivers / attach / detach / session / compile / export）
  driver.rs                     按实例 Quarbor 驱动安装、解绑与批量清理
  audio.rs                      虚拟麦克风驱动探测、重启、增益与信号监测
  system.rs                     平台状态、权限助手、日志与外部链接

src-tauri/src/device_capture/
  mod.rs                        采集引擎入口与公共类型
  candidates.rs                 Windows PnP / hidapi / BLE GATT 候选枚举与三级安全分级
  session.rs                    Quarbor / hidapi 原始报文采集会话与高频噪声隔离
  compiler.rs                   草稿合并、碰撞检测与 axonkey.device/1 描述符编译校验

src-tauri/src/mobile_host/
  mod.rs / protocol.rs / session.rs / deck.rs / pairing.rs / tls.rs / transport.rs / discovery.rs / windows_vhid.rs

src-tauri/native/
  macos_input.m                 macOS HID 捕获、事件过滤与键鼠输出桥接
  macos_pcm_queue.h             macOS 实例级有界 PCM 环形队列
  devices/xiaomi_remote/
    macos_audio.m               CoreBluetooth、ATVV 会话与 AVAudioEngine
    macos_audio_trace.h         RC003 蓝牙事件追踪
```

- `audio_service` 保留统一入口、公共状态、增益约束、诊断和监测；`AudioServiceManager` 按 `instanceId` 管理实例级语音服务，输出固定为 Windows `Quarbor Virtual Microphone` 或 macOS `MiRemoteV 2ch`。
- `input_service` 承载跨平台输入捕获、手势状态机（`managed/gesture.rs`）、快捷/剪贴板浮窗状态机（`quick_mode.rs`）、按应用切换（`managed/app_profiles.rs`）与动作调度。报告统一经 `devices/engine.rs` 解码。
- `cmiot_a15::HidSession` 供 macOS 与单元测试使用，Windows 通道直接组合共享按键状态、录音控制和音频流模块。

## TCL 联合身份匹配与语音说明

关联 [Issue #67](https://github.com/leowzz/axonkey/issues/67)。三款 TCL 遥控器均要求硬件标识和 GATT Device Information Service 特征同时匹配后才能绑定、安装驱动或启动输入（字段缺失或不符时不按名称或 `detectedKind` 回退）：

| 型号 | 联合身份条件 | 已采集按键 | 语音协议 | 详细说明 |
| --- | --- | --- | --- | --- |
| RC802A | `DEV_VID&010416_PID&0301` + `0x2A24` 含 `BT_RC802A` + `0x2A29` 含 `TCL` | 22 | `0xEB` 启停 / `0xEC` ICO 按住语音（G.722.1） | [RC802A 说明](../src-tauri/src/devices/tcl_rc802a/README.md) |
| RC902N | `DEV_VID&010417_PID&0304` + `0x2A28` 含 `RC902N` | 22 | ATVV BLE HTT 按住语音（`A` 键） | [RC902N 说明](../src-tauri/src/devices/tcl_rc902n/README.md) |
| RC902V | `DEV_VID&010417_PID&0304` + `0x2A28` 含 `RC902V`，或 BLE `045E:0040` | 27 | ATVV BLE HTT 按住语音（`A` 键） | [RC902V 说明](../src-tauri/src/devices/tcl_rc902v/README.md) |

RC902N/V 共用硬件候选身份，读取 GATT 识别后只更新型号，不重算已发现实物 ID。
