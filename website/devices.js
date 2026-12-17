import rc003Svg from '../public/device-descriptors/rc003.svg?raw';
import kivoK18LiteSvg from '../public/device-descriptors/kivo-k18-lite.svg?raw';
import kivoK18S3Svg from '../public/device-descriptors/kivo-k18-s3.svg?raw';
import axonkeyMobileSvg from '../public/device-descriptors/axonkey-mobile.svg?raw';
import xboxSvg from '../public/device-descriptors/xbox.svg?raw';

import rc003Url from '../public/device-descriptors/rc003.svg';
import kivoK18LiteUrl from '../public/device-descriptors/kivo-k18-lite.svg';
import kivoK18S3Url from '../public/device-descriptors/kivo-k18-s3.svg';
import axonkeyMobileUrl from '../public/device-descriptors/axonkey-mobile.svg';
import xboxUrl from '../public/device-descriptors/xbox.svg';
import tclRc802aUrl from '../public/device-descriptors/tcl-rc802a.svg';
import mouseUrl from '../public/mouse-device.svg';

/**
 * 标志性交互设备定义。
 * 每个按键 ID 均与 public/device-descriptors/*.svg 内的 data-ak-region 一一对应。
 */
export const STAGE_DEVICES = [
  {
    id: 'rc003',
    name: '小米遥控器 2 Pro',
    shortName: '蓝牙遥控器',
    model: 'RC003 · 13 键',
    platforms: 'macOS / Windows',
    transport: '蓝牙 HID + 语音',
    svgRaw: rc003Svg,
    aspect: 'portrait',
    defaultKey: 'xiaomi.rc003.voice',
    voiceKey: 'xiaomi.rc003.voice',
    voiceChannel: 'MiRemoteV 2ch / Quarbor Virtual Mic',
    mappings: {
      'xiaomi.rc003.voice': {
        label: '语音键',
        click: {
          type: 'shortcut',
          title: '唤起语音输入快捷键',
          keys: ['⌥', 'Space'],
          summary: '触发系统或所用语音应用的收音开关',
        },
        double: {
          type: 'prompt',
          title: '发送审阅提示词',
          text: '检查当前 diff 的边界条件与回归风险',
          summary: '粘贴预设提示词并回车提交',
        },
        hold: {
          type: 'voice',
          title: '按住收音 · 虚拟麦克风',
          channel: '16 kHz BLE GATT → 虚拟麦克风',
          summary: '按住实时转发音频至系统虚拟麦，松开即停',
        },
      },
      'xiaomi.rc003.confirm': {
        label: '确认键',
        click: {
          type: 'sequence',
          title: '接受变更并继续',
          steps: ['⌘ ↵', '延时 120ms', 'Enter'],
          summary: '确认 AI 补丁并切入下一步',
        },
        double: {
          type: 'shortcut',
          title: '打开命令面板',
          keys: ['⌘', '⇧', 'P'],
          summary: '在 Cursor / VS Code 中快速执行命令',
        },
        hold: {
          type: 'overlay',
          title: '呼出快捷交互浮窗',
          summary: '顶层显示当前方案键位，不抢占编辑器焦点',
        },
      },
      'xiaomi.rc003.up': {
        label: '方向上',
        click: {
          type: 'shortcut',
          title: '上一个 AI 会话',
          keys: ['⌃', '⇧', 'Tab'],
          summary: '快速回看上一条代码对话',
        },
        double: {
          type: 'shortcut',
          title: '查找历史提示词',
          keys: ['⌃', 'R'],
          summary: '在 Claude Code / 终端中检索历史输入',
        },
      },
      'xiaomi.rc003.down': {
        label: '方向下',
        click: {
          type: 'shortcut',
          title: '下一个 AI 会话',
          keys: ['⌃', 'Tab'],
          summary: '切换至下一个会话标签页',
        },
      },
      'xiaomi.rc003.left': {
        label: '方向左',
        click: {
          type: 'shortcut',
          title: '撤销上一步',
          keys: ['⌘', 'Z'],
          summary: '回退刚刚应用的代码修改',
        },
      },
      'xiaomi.rc003.right': {
        label: '方向右',
        click: {
          type: 'shortcut',
          title: '重做修改',
          keys: ['⌘', '⇧', 'Z'],
          summary: '恢复已撤销的编辑',
        },
      },
      'xiaomi.rc003.back': {
        label: '返回键',
        click: {
          type: 'shortcut',
          title: '中断当前生成',
          keys: ['Esc'],
          summary: '立即停止正在输出的回复或命令',
        },
        hold: {
          type: 'shortcut',
          title: '终端强制终止',
          keys: ['⌃', 'C'],
          summary: '终止当前前台运行的 CLI 进程',
        },
      },
      'xiaomi.rc003.home': {
        label: '主页键',
        click: {
          type: 'shortcut',
          title: '打开 AI 聊天面板',
          keys: ['⌘', 'L'],
          summary: '聚焦侧边栏对话输入框',
        },
        double: {
          type: 'shortcut',
          title: '新建对话',
          keys: ['⌘', 'N'],
          summary: '开启干净上下文的新会话',
        },
      },
      'xiaomi.rc003.volumeUp': {
        label: '音量加',
        click: {
          type: 'media',
          title: '音量提高 / 滚轮上翻',
          keys: ['Vol +'],
          summary: '按前台应用自动切换滚轮或系统音量',
        },
      },
      'xiaomi.rc003.volumeDown': {
        label: '音量减',
        click: {
          type: 'media',
          title: '音量降低 / 滚轮下翻',
          keys: ['Vol −'],
          summary: '按前台应用自动切换滚轮或系统音量',
        },
      },
      'xiaomi.rc003.menu': {
        label: '菜单键',
        click: {
          type: 'overlay',
          title: '剪贴板历史浮窗',
          summary: '呼出内存级剪贴板历史并一键粘贴',
        },
      },
      'xiaomi.rc003.tv': {
        label: 'TV 键',
        click: {
          type: 'command',
          title: '执行测试并通知',
          command: 'npm test && git status -s',
          summary: '后台运行命令（runCommand）',
        },
      },
      'xiaomi.rc003.power': {
        label: '电源键',
        click: {
          type: 'shortcut',
          title: '切换终端面板',
          keys: ['⌃', '`'],
          summary: '快速展开或收起集成终端',
        },
      },
    },
  },
  {
    id: 'kivoK18Lite',
    name: 'Kivo K18 Lite',
    shortName: 'OLED 宏键盘',
    model: '18 键 + 128×32 OLED',
    platforms: 'macOS / Windows',
    transport: 'USB-C Raw HID 免驱',
    svgRaw: kivoK18LiteSvg,
    aspect: 'landscape',
    defaultKey: 'kivo.k18Lite.k01',
    oledProfile: 'CURSOR · AI',
    mappings: {
      'kivo.k18Lite.k01': {
        label: 'K01',
        oled: 'K01 · AI Chat',
        click: {
          type: 'shortcut',
          title: '打开 AI 聊天',
          keys: ['⌘', 'L'],
          summary: '聚焦聊天面板，OLED 实时回显状态',
        },
        double: {
          type: 'shortcut',
          title: '内联编辑',
          keys: ['⌘', 'K'],
          summary: '直接在选中代码处发起修改',
        },
      },
      'kivo.k18Lite.k02': {
        label: 'K02',
        oled: 'K02 · Plan First',
        click: {
          type: 'prompt',
          title: '先读代码再出计划',
          text: '先阅读相关代码，给出修改计划，确认后再改',
          summary: '一键输入高频提示词',
        },
      },
      'kivo.k18Lite.k03': {
        label: 'K03',
        oled: 'K03 · Accept All',
        click: {
          type: 'sequence',
          title: '接受并跑单测',
          steps: ['⌘ ↵', '延时 150ms', 'npm test'],
          summary: '多步组合动作，一次按下顺序执行',
        },
      },
      'kivo.k18Lite.k04': {
        label: 'K04',
        oled: 'K04 · Terminal',
        click: {
          type: 'shortcut',
          title: '开关终端',
          keys: ['⌃', '`'],
          summary: '展开或隐藏内置终端',
        },
      },
      'kivo.k18Lite.k05': {
        label: 'K05',
        oled: 'K05 · Search',
        click: {
          type: 'shortcut',
          title: '全局搜索',
          keys: ['⌘', '⇧', 'F'],
          summary: '在工作区中搜索符号与文本',
        },
      },
      'kivo.k18Lite.k06': {
        label: 'K06',
        oled: 'K06 · Quick File',
        click: {
          type: 'shortcut',
          title: '快速打开文件',
          keys: ['⌘', 'P'],
          summary: '按文件名模糊跳转',
        },
      },
      'kivo.k18Lite.k07': {
        label: 'K07',
        oled: 'K07 · Diff View',
        click: {
          type: 'command',
          title: '查看当前变更摘要',
          command: 'git diff --stat',
          summary: '后台执行命令检查改动范围',
        },
      },
      'kivo.k18Lite.k08': {
        label: 'K08',
        oled: 'K08 · Clipboard',
        click: {
          type: 'overlay',
          title: '剪贴板历史浮窗',
          summary: '快速选取最近复制的片段',
        },
      },
      'kivo.k18Lite.k14': {
        label: 'K14',
        oled: 'K14 · Hold Cmd',
        hold: {
          type: 'shortcut',
          title: '按住修饰键协同',
          keys: ['Hold ⌘'],
          summary: '支持多键独立按住与组合触发',
        },
        click: {
          type: 'shortcut',
          title: '撤销编辑',
          keys: ['⌘', 'Z'],
          summary: '单按撤销，长按作修饰键',
        },
      },
      'kivo.k18Lite.k18': {
        label: 'K18',
        oled: 'K18 · Webhook',
        click: {
          type: 'http',
          title: '触发构建 Webhook',
          command: 'POST http://127.0.0.1:8787/hooks/rebuild',
          summary: '发送 HTTP 请求（httpRequest）',
        },
      },
    },
  },
  {
    id: 'kivoK18S3',
    name: 'Kivo K18 S3',
    shortName: '三分区宏键盘',
    model: '18 键全键无冲 · 三分区',
    platforms: 'macOS / Windows',
    transport: 'ESP32-S3 USB-C 免驱',
    svgRaw: kivoK18S3Svg,
    aspect: 'landscape',
    defaultKey: 'kivo.k18S3.k01',
    mappings: {
      'kivo.k18S3.k01': {
        label: 'K01 · 左区',
        click: {
          type: 'shortcut',
          title: '打开 AI 聊天面板',
          keys: ['⌘', 'L'],
          summary: '左区 2×3 专用于 AI 对话与提示词控制',
        },
        double: {
          type: 'shortcut',
          title: '新建对话',
          keys: ['⌘', 'N'],
          summary: '清空上下文开启新会话',
        },
      },
      'kivo.k18S3.k02': {
        label: 'K02 · 左区',
        click: {
          type: 'prompt',
          title: '先读代码再出计划',
          text: '先阅读相关代码，给出修改计划，确认后再改',
          summary: '一键发出高频协作指令',
        },
      },
      'kivo.k18S3.k07': {
        label: 'K07 · 左区',
        click: {
          type: 'shortcut',
          title: '接受当前补丁',
          keys: ['⌘', '↵'],
          summary: '盲操确认代码改动',
        },
      },
      'kivo.k18S3.k08': {
        label: 'K08 · 左区',
        click: {
          type: 'shortcut',
          title: '中断生成',
          keys: ['Esc'],
          summary: '立即停止当前回复',
        },
      },
      'kivo.k18S3.k03': {
        label: 'K03 · 中区',
        click: {
          type: 'shortcut',
          title: '上一个标签页',
          keys: ['⌃', '⇧', 'Tab'],
          summary: '中区 2×3 用于文件与窗口导航',
        },
      },
      'kivo.k18S3.k04': {
        label: 'K04 · 中区',
        click: {
          type: 'shortcut',
          title: '下一个标签页',
          keys: ['⌃', 'Tab'],
          summary: '快速切回目标代码或会话',
        },
      },
      'kivo.k18S3.k09': {
        label: 'K09 · 中区',
        click: {
          type: 'shortcut',
          title: '快速打开文件',
          keys: ['⌘', 'P'],
          summary: '模糊搜索工作区文件',
        },
      },
      'kivo.k18S3.k10': {
        label: 'K10 · 中区',
        click: {
          type: 'shortcut',
          title: '全局搜索',
          keys: ['⌘', '⇧', 'F'],
          summary: '全仓检索符号与报错',
        },
      },
      'kivo.k18S3.k05': {
        label: 'K05 · 右区',
        click: {
          type: 'command',
          title: '运行发布测试',
          command: 'npm run test:release',
          summary: '右区 2×3 用于命令、剪贴板与浮窗',
        },
      },
      'kivo.k18S3.k06': {
        label: 'K06 · 右区',
        click: {
          type: 'overlay',
          title: '快捷交互浮窗',
          summary: '顶层速览三分区键位映射',
        },
      },
      'kivo.k18S3.k13': {
        label: 'K13 · 修饰协同',
        hold: {
          type: 'shortcut',
          title: '全键无冲修饰按住',
          keys: ['Hold ⌘'],
          summary: '三分区全键无冲，支持多键同时独立按住组合触发',
        },
        click: {
          type: 'shortcut',
          title: '撤销上一步',
          keys: ['⌘', 'Z'],
          summary: '单击撤销，长按作修饰键',
        },
      },
      'kivo.k18S3.k18': {
        label: 'K18 · 右区',
        click: {
          type: 'http',
          title: '触发构建 Webhook',
          command: 'POST http://127.0.0.1:8787/hooks/rebuild',
          summary: '一键触发本地或远端流水线',
        },
      },
    },
  },
  {
    id: 'axonkeyMobile',
    name: 'Axonkey Mobile',
    shortName: 'Axonkey Mobile',
    model: '17 键动态丝印 + 空鼠',
    platforms: 'macOS / Windows',
    transport: '局域网 WSS 加密免驱',
    repoUrl: 'https://github.com/timeStarry/axonkey-mobile',
    svgRaw: axonkeyMobileSvg,
    aspect: 'portrait',
    defaultKey: 'mobile.voice',
    voiceKey: 'mobile.voice',
    voiceChannel: 'WSS 16 kHz PCM → 虚拟麦克风',
    dynamicSilk: {
      'remote.q1': '继续执行',
      'remote.q2': '接受变更',
      'remote.q3': '撤销修改',
      'remote.q4': '跑单测',
    },
    mappings: {
      'mobile.voice': {
        label: '按住说话',
        hold: {
          type: 'voice',
          title: '按住触发 + 无线麦克风',
          channel: 'WSS 16 kHz PCM → 虚拟麦克风',
          summary: '同步保持触发键并推送手机收音至系统虚拟麦',
        },
        click: {
          type: 'shortcut',
          title: '单击切换录音',
          keys: ['Alt'],
          summary: '支持按住或单击两种语音触发模式',
        },
      },
      'remote.q1': {
        label: '快捷 1 · 动态丝印',
        click: {
          type: 'prompt',
          title: '继续执行计划',
          text: '按上述计划继续实现并补充最小验证',
          summary: '桌面端改完映射，手机按钮文字实时同步',
        },
      },
      'remote.q2': {
        label: '快捷 2 · 动态丝印',
        click: {
          type: 'shortcut',
          title: '接受变更',
          keys: ['⌘', '↵'],
          summary: '应用当前建议改动',
        },
      },
      'remote.q3': {
        label: '快捷 3 · 动态丝印',
        click: {
          type: 'shortcut',
          title: '撤销修改',
          keys: ['⌘', 'Z'],
          summary: '回退上一步',
        },
      },
      'remote.q4': {
        label: '快捷 4 · 动态丝印',
        click: {
          type: 'command',
          title: '运行测试',
          command: 'npm run test:release',
          summary: '后台触发项目测试脚本',
        },
      },
      'remote.ok': {
        label: 'OK 确认',
        click: {
          type: 'shortcut',
          title: '确认 / 回车',
          keys: ['Enter'],
          summary: '圆盘中心一键确认，另支持触控板与双模体感空鼠',
        },
      },
      'remote.esc': {
        label: '退出 / 中断',
        click: {
          type: 'shortcut',
          title: '停止生成',
          keys: ['Esc'],
          summary: '打断正在进行的输出',
        },
      },
      'remote.home': {
        label: '主页 / 对话',
        click: {
          type: 'shortcut',
          title: '聚焦 AI 对话',
          keys: ['⌘', 'L'],
          summary: '回到 AI 对话框',
        },
      },
      'remote.menu': {
        label: '命令菜单',
        click: {
          type: 'overlay',
          title: '呼出快捷交互窗',
          summary: '桌面浮层展示完整键位',
        },
      },
    },
  },
  {
    id: 'xboxBluetooth',
    name: '标准无线手柄',
    shortName: '蓝牙手柄',
    model: '25 输入 · 双摇杆与扳机',
    platforms: 'macOS / Windows',
    transport: '蓝牙 HID 045E:02E0',
    svgRaw: xboxSvg,
    aspect: 'landscape',
    defaultKey: 'xbox.rt',
    mappings: {
      'xbox.rt': {
        label: 'RT 右扳机',
        click: {
          type: 'sequence',
          title: '发送并确认',
          steps: ['⌘ ↵', '延时 100ms', 'Enter'],
          summary: '55% 触发 / 35% 释放滞回防抖，线性扳机不连发',
        },
      },
      'xbox.lt': {
        label: 'LT 左扳机',
        click: {
          type: 'shortcut',
          title: '中断 / 取消',
          keys: ['Esc'],
          summary: '左手食指即时打断',
        },
      },
      'xbox.lb': {
        label: 'LB 左肩键',
        click: {
          type: 'shortcut',
          title: '上一标签页',
          keys: ['⌃', '⇧', 'Tab'],
          summary: '在编辑器或浏览器标签间左切',
        },
      },
      'xbox.rb': {
        label: 'RB 右肩键',
        click: {
          type: 'shortcut',
          title: '下一标签页',
          keys: ['⌃', 'Tab'],
          summary: '在编辑器或浏览器标签间右切',
        },
      },
      'xbox.a': {
        label: 'A 键',
        click: {
          type: 'shortcut',
          title: '确认回车',
          keys: ['Enter'],
          summary: '主动作确认',
        },
      },
      'xbox.b': {
        label: 'B 键',
        click: {
          type: 'shortcut',
          title: '撤销上一步',
          keys: ['⌘', 'Z'],
          summary: '快速回退',
        },
      },
      'xbox.x': {
        label: 'X 键',
        click: {
          type: 'prompt',
          title: '解释当前报错',
          text: '定位这个报错的根因并给出最小修复',
          summary: '一键发出排障提示词',
        },
      },
      'xbox.y': {
        label: 'Y 键',
        click: {
          type: 'overlay',
          title: '快捷交互浮窗',
          summary: '不离手柄查看当前映射',
        },
      },
      'xbox.dpad.up': {
        label: '十字键上',
        click: {
          type: 'shortcut',
          title: '上翻历史命令',
          keys: ['↑'],
          summary: '浏览终端或聊天历史',
        },
      },
      'xbox.dpad.down': {
        label: '十字键下',
        click: {
          type: 'shortcut',
          title: '下翻历史命令',
          keys: ['↓'],
          summary: '向下浏览历史',
        },
      },
    },
  },
];

export const GALLERY_DEVICES = [
  {
    name: '蓝牙语音遥控器',
    count: '12+ 内置型号',
    detail: '小米 2 Pro、TCL RC802A / 902N / 902V、海信指向、移动与斐讯等',
    image: rc003Url,
    secondaryImage: tclRc802aUrl,
    stageId: 'rc003',
  },
  {
    name: '定制机械宏键盘',
    count: 'OLED / 三分区全键无冲',
    detail: 'Kivo K18 Lite、K18 S3，USB-C 免驱且多台独立绑定与组合按住',
    image: kivoK18LiteUrl,
    secondaryImage: kivoK18S3Url,
    stageId: 'kivoK18Lite',
  },
  {
    name: 'Axonkey Mobile',
    count: '局域网 WSS 免驱',
    detail: '动态丝印同步、多点触控与体感空鼠、按住语音转发至虚拟麦',
    image: axonkeyMobileUrl,
    stageId: 'axonkeyMobile',
    repoUrl: 'https://github.com/timeStarry/axonkey-mobile',
  },
  {
    name: '标准蓝牙手柄',
    count: '25 输入 · 滞回防抖',
    detail: '按键、十字键、双摇杆四向与线性扳机，全输入三态触发',
    image: xboxUrl,
    stageId: 'xboxBluetooth',
  },
  {
    name: '系统鼠标',
    count: '30 输入 · 零硬件',
    detail: '屏幕顶/左/右边缘与侧键、四向滚轮，免额外驱动直接用',
    image: mouseUrl,
    stageId: null,
  },
  {
    name: '任意未知 HID',
    count: 'Windows 4 步 Studio',
    detail: '应用内可视化模板学习遥控器、小键盘、旋钮或脚踏板，一键恢复原生驱动',
    image: kivoK18S3Url,
    stageId: 'kivoK18S3',
  },
];

export const APP_PROFILES = [
  {
    id: 'cursor',
    app: 'Cursor',
    profile: 'Vibe Coding',
    rows: [
      { key: '语音键 · 长按', action: '虚拟麦克风实时收音' },
      { key: '确认键 · 单击', action: '⌘ ↵ 接受当前修改' },
      { key: '主页键 · 单击', action: '⌘ L 聚焦 AI 对话面板' },
      { key: '返回键 · 单击', action: 'Esc 中断生成' },
    ],
  },
  {
    id: 'claude',
    app: 'Claude Code',
    profile: 'Terminal Agent',
    rows: [
      { key: '方向上 · 双击', action: '⌃ R 检索历史提示词' },
      { key: '快捷 1 · 单击', action: '输入「先读代码再给计划」' },
      { key: '返回键 · 长按', action: '⌃ C 终止当前命令' },
      { key: 'TV 键 · 单击', action: 'runCommand: git status -s' },
    ],
  },
  {
    id: 'codex',
    app: 'OpenAI Codex',
    profile: 'Desktop App',
    rows: [
      { key: '主页键 · 双击', action: '⌘ N 新建任务会话' },
      { key: '肩键 LB / RB', action: '切换工作线程标签页' },
      { key: '电源键 · 单击', action: '⌃ ` 展开或隐藏终端' },
      { key: '菜单键 · 单击', action: '呼出剪贴板历史浮窗' },
    ],
  },
];
