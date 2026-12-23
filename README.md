# Axonkey · Vibe Coding 快捷键与语音输入工具

把各种输入设备（遥控器、小键盘、游戏手柄、手机、系统鼠标）变成 Vibe Coding（AI 编程）的快捷控制器。在 macOS 和 Windows 上，为 Cursor、Claude Code、OpenAI Codex 等工具配置快捷键、常用提示词、命令/Webhook 和组合动作，也能将遥控器用作语音输入麦克风。

[![Release](https://img.shields.io/github/v/release/leowzz/axonkey?style=flat&color=blue)](https://github.com/leowzz/axonkey/releases)
[![Build](https://img.shields.io/github/actions/workflow/status/leowzz/axonkey/build-tag.yml?style=flat&label=build)](https://github.com/leowzz/axonkey/actions/workflows/build-tag.yml)
[![Downloads](https://img.shields.io/github/downloads/leowzz/axonkey/total?style=flat&color=brightgreen)](https://github.com/leowzz/axonkey/releases)
[![macOS 13+](https://img.shields.io/badge/macOS-13%2B-blue?style=flat&logo=apple&logoColor=white)](#系统要求)
[![Windows 11 x64](https://img.shields.io/badge/Windows-11%20x64-0078D4?style=flat)](#系统要求)
[![Tauri 2](https://img.shields.io/badge/Tauri-2-24C8D8?style=flat&logo=tauri&logoColor=white)](./src-tauri/Cargo.toml)
[![React 18](https://img.shields.io/badge/React-18-61DAFB?style=flat&logo=react&logoColor=white)](./package.json)
[![License: GPL-3.0-only](https://img.shields.io/badge/License-GPL--3.0--only-blue?style=flat)](./LICENSE)

[**⬇ 下载 Axonkey（macOS / Windows）**](https://github.com/leowzz/axonkey/releases) · [**⬇ 下载 Axonkey Mobile（Android 最新版）**](https://github.com/timeStarry/axonkey-mobile/releases/latest)

## 界面截图

<table>
<tr>
<th width="50%">首页</th>
<th width="50%">按键配置</th>
</tr>
<tr>
<td align="center"><a href="./docs/images/axonkey-home.webp"><img src="./docs/images/axonkey-home.webp" height="280" alt="Axonkey 我的设备，展示已添加设备、连接状态、当前配置和发现设备"></a></td>
<td align="center"><a href="./docs/images/axonkey-mapping.webp"><img src="./docs/images/axonkey-mapping.webp" height="280" alt="Axonkey 按键配置，展示遥控器、触发方式和行为编辑器"></a></td>
</tr>
</table>

## 主要功能

- **新一代连续双栏桌面控制台**：采用可折叠左侧边栏（一屏直切全部已接入设备并实时显示连接状态点）与顶部上下文条，左下角集成外观主题切换（浅色 / 深色 / 跟随系统，macOS 适配原生 Vibrancy 毛玻璃）与全局总开关胶囊；设置页采用清爽的顶栏水平分段导航。
- **多设备按键映射与按应用切换**：支持遥控器、USB 小键盘、Xbox 手柄、手机扫码面板（`axonkey.mobile/1`）和系统鼠标；独立配置单击、双击和长按，支持多配置文件、官方/云端预制配置以及按前台应用自动切换。
- **Windows 零门槛「适配新设备」4 步 Studio**：无需手写 SVG 或命令行，通过「1. 发现与接入 → 2. 外观与键位 → 3. 学习按键 → 4. 试按并启用」四步向导把任意未知 HID 遥控器、小键盘、旋钮或脚踏板纳入映射：
  - 自动发现设备并按安全分级校验，挂载 Quarbor 驱动前给出透明 UAC 说明，并在工作台与首页常驻「一键恢复系统原生驱动」安全网。
  - 内置 5 类可视化外形模板（遥控器、小键盘矩阵、旋钮控制器、脚踏板、自定义网格），支持「边按边建键」与安全克隆内置外形。
  - 实时学习按键时自动过滤陀螺仪/语音等高频干扰流；最后一步实机试按点亮验证、一键保存即用，首页支持随时「重新适配」或「删除型号」。
- **鼠标快捷操作**：自定义屏幕顶部及左右边缘的点击、滚动，以及中键与前进／后退键。
- **丰富组合动作与行为库**：支持快捷键、媒体控制、模拟输入/粘贴/写入剪贴板、打开文件/应用/网站、后台执行命令（`runCommand`）、发送 HTTP 请求（`httpRequest`）及多步延时序列；内置分类行为库，支持云端推荐与社区分享。
- **快捷交互窗、剪贴板浮窗与语音输入**：顶层不抢焦点的快捷按键预览浮窗（含纯 Prompt 模式）与内存级剪贴板历史浮窗；支持多款语音遥控器转发至虚拟麦克风，并保留 `axonkey-cli` 供终端与 AI Agent 自动化操作。

## 搭配 Cursor、Claude Code 和 Codex

| 工具 | 可以配置的快捷操作 |
| --- | --- |
| [Cursor](https://cursor.com/docs/reference/keyboard-shortcuts) | 打开 AI 聊天面板、切换聊天标签页，将常用快捷键映射到遥控器或鼠标。 |
| [Claude Code](https://code.claude.com/docs/en/interactive-mode) | 输入常用提示词，或发送 `Ctrl+R` 查找历史输入。 |
| [OpenAI Codex](https://developers.openai.com/codex/app/commands) | 为桌面应用的新建会话、切换会话和打开终端配置快捷键。 |

先按上述官方说明确认目标工具的快捷键，再到 Axonkey 的“映射”中配置对应操作。快捷键作用于当前前台应用，文本写入当前聚焦的输入框。

例如，将一个遥控器按键设为输入“先阅读相关代码，给出修改计划”，另一个设为切换会话；需要口述需求时，配合语音输入法把遥控器收音转成提示词。配置步骤见 [遥控器映射](docs/USAGE.md#遥控器映射)和[鼠标映射](docs/USAGE.md#鼠标映射)。

## 系统要求

| 系统 | 首次使用需准备 |
| --- | --- |
| macOS 13 及以上（Apple Silicon / Intel） | 授予输入监控和辅助功能权限；语音功能另需安装音频驱动 |
| Windows 11 64 位 | 部分设备需安装输入驱动；语音功能另需安装音频驱动 |

驱动和权限均可按应用内引导设置。支持的设备型号及各平台可用功能以应用内列表和设备状态为准。只使用鼠标映射时无需遥控器，Windows 也无需输入驱动。目前不支持普通键盘映射或 Linux。

### Google G9N9N 遥控器

Windows 版已实测 Google Chromecast Voice Remote A0，支持 14 个按键和按住语音键说话。拼多多上标注为 G9N9N 的遥控器可能来自不同批次，外观相同的设备也可能使用不同主板或蓝牙协议。购买前请向卖家确认电池仓或设备标签上的具体型号，并确认话筒键支持持续按住说话，不是只能短按或开关式录音。可参考[无线麦项目的设备购买提示](https://github.com/ZSTDJan/windows-remote-mic-app#支持的设备)。

## 开始使用

1. 下载并安装：macOS 将应用拖入“应用程序”；Windows 运行安装包。
2. 连接设备；蓝牙设备先在系统设置中配对并唤醒。打开 Axonkey，从首页发现列表添加设备，按引导完成授权或所需驱动安装。
3. 进入设备工作区，选择按键和目标操作，确认对应功能开关已开启。修改会自动保存并立即生效。

仅使用鼠标快捷操作时，直接从首页进入“系统鼠标”并配置操作。

需要语音输入时，在输入法或录音应用中选择麦克风：macOS 选 `MiRemoteV 2ch`，Windows 选 `Quarbor Virtual Microphone`。

### 手机端配套应用（Axonkey Mobile）

配合开源 Android 客户端 [Axonkey Mobile](https://github.com/timeStarry/axonkey-mobile)，无需实体遥控器即可将手机变成 macOS / Windows 的无线遥控器、动态快捷面板、触控板／空中飞鼠与 16 kHz 虚拟麦克风（需与电脑处于同一局域网）。

- **下载最新 APK**：前往 [Axonkey Mobile Latest Release](https://github.com/timeStarry/axonkey-mobile/releases/latest)，或用手机扫描下方二维码直接打开下载页；安装后在桌面端添加 **Axonkey Mobile** 设备并点击「配对」扫码连接。

<p align="center">
<a href="https://github.com/timeStarry/axonkey-mobile/releases/latest"><img src="./docs/images/axonkey-mobile-latest-qr.png" width="180" alt="扫码前往 Axonkey Mobile 最新 Release 下载 Android APK"></a>
</p>

详细步骤见 [使用指南](docs/USAGE.md)；无法打开应用、授权失败或按键无响应时，见 [常见问题](docs/TROUBLESHOOTING.md)。

## 使用前了解

- **本地运行**：无需账号，全部本地功能可直接使用。登录后可在左侧边栏「账号与同步」手动同步配置或开启自动同步，默认关闭；断网或退出登录不影响本地使用。详见 [账号与云端同步](docs/CLOUD_SYNC.md)。
- **关闭窗口后继续运行**：要停止映射，可点击左侧边栏底部的全局总开关胶囊暂停，或从系统托盘／菜单栏退出 Axonkey。
- **语音限制**：macOS 上长时间连续说话可能延迟或丢失尾句，目前尚未解决。[查看说明](docs/TROUBLESHOOTING.md#长时间说话时音频延迟)
- **更新**：在左侧边栏「关于」中检查当前主版本的更新；跨主版本需从下载页手动安装。

## 更多帮助

- [使用指南](docs/USAGE.md)：安装、映射、快捷交互窗、剪贴板浮窗、语音、设置与配置备份。
- [Agent CLI](docs/CLI.md)：让 Agent 通过终端查看和配置快捷键、预制方案、行为序列及采集新设备。
- [行为格式](docs/BEHAVIORS.md)：文本、路径、命令/HTTP、浮窗行为、行为库边界与版本兼容约定。
- [常见问题](docs/TROUBLESHOOTING.md)：启动、授权、设备连接和日志排查。
- [设备集成指南](docs/DEVICE_INTEGRATION.md#新设备接入流程)：应用内采集工作台、从照片制作 SVG、检查热区、采集实际输入到注册设备和实机验收；含扫描、绑定和多实例约定。
- [架构说明](docs/ARCHITECTURE.md)与[架构决策记录](docs/adr/README.md)：系统架构、存储与平台边界。
- [开发与发布](docs/DEVELOPMENT.md)：源码运行、构建、签名与发布流程。
- [第三方说明](THIRD_PARTY_NOTICES.md)：驱动来源与许可。

灵感来自 [remote-mic-app](https://github.com/HD838A/remote-mic-app)，感谢原项目。

Windows 按键映射和虚拟麦克风使用 `QuarborUniversalKeyboardDriver`和`QuarborVirtualMicrophoneDriver`，感谢 `奇桦科技有限公司` 提供的专有驱动。

## 开源协议

- Axonkey 原创源码基于 **GNU General Public License v3.0 only（`GPL-3.0-only`）** 开源，完整条款见 [`LICENSE`](LICENSE)。
- 协议作用域边界及针对 Windows 专有驱动 / SDK 的 GPLv3 第 7 条附加例外见 [`LICENSE-EXCEPTION.md`](LICENSE-EXCEPTION.md)，第三方依赖与上游许可详见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
- Windows 安装包内附带的奇桦科技 `QuarborUniversalKeyboardDriver` 与 `QuarborVirtualMicrophoneDriver` 仍受原厂《免费使用 / 禁止转售许可证》约束；如需商业分发、付费捆绑或商业集成，须另行获取奇桦科技书面授权。

## 投喂一点Token

如果 Axonkey 用着顺手，欢迎投喂一点Token，让我继续折腾好玩又好用的小功能 😄

<p align="center">
<img src="./docs/images/sponsor-wechat.webp" width="320" alt="微信赞赏码：投喂一点Token">
</p>

