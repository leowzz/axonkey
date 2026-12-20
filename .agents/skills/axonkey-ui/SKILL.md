---
name: axonkey-ui
description: 为 Axonkey 桌面应用新增页面、设置项或交互功能，以及调整现有 UI 时，遵循项目的布局、视觉、控件和验证约定；更新 README 界面截图时遵循图片压缩约定。不用于 website 官网或独立诊断 Demo 的默认设计。
---

# Axonkey UI

Axonkey 是本地设备映射工具，使用 React、TypeScript、Tauri 和普通 CSS。设计目标是清晰、紧凑、可操作的桌面控制台。用户在当前任务中给出的设计要求优先于这些默认约定。

## 从现有实现定位

路径均相对仓库根目录。按当前任务选择入口，无需通读全部文件：

| 改动 | 入口与职责 |
| --- | --- |
| 页面与双栏外壳导航 | `src/app/AppController.tsx`、`src/app/AppSidebar.tsx`、`src/app/ContextBar.tsx`、`src/app/AppModals.tsx`、`src/app/MouseMappingWorkspace.tsx`、`src/components/HomeDashboard.tsx`、`src/devices/integration/DeviceHub.tsx`、`src/appTypes.ts` |
| 模块化样式与主题 | `src/styles/index.css`（声明 `@layer reset, tokens, base, shell, components, pages, vibrancy;`）与 `src/styles/{tokens,themes,base,shell,components,home,mapping,workflow,settings,overlays,vibrancy,capture}.css`，以及 `src/theme.ts`（浅色/深色/跟随系统）；`src/styles.css` 仅作转发入口，**勿再把样式写回单一 `src/styles.css`**。搜索 `.app-shell`、`.ax-shell-body`、`.ax-sidebar`、`.ax-context-bar`、`.main-content` 及目标页面类名 |
| 设置分类与控件 | `src/components/SettingsPage.tsx`、`src/components/AutostartControl.tsx`、`src/styles/settings.css`；搜索 `.settings-layout`、`.settings-nav`、`.settings-form-row` |
| 问号说明浮层 | `src/components/SettingsHelp.tsx`；搜索 `.settings-help`、`.settings-help-popover` |
| 映射页设备状态行 | `src/components/DeviceRail.tsx`，状态与跳转由 `AppController` 与 `src/devices/integration/railOverview.ts` 提供 |
| 保存与应用设置 | `src/appConfig.tsx` 的 `getStoredSettings`，以及 `src/app/useMouseProfiles.ts`、`src/app/useSystemAndDrivers.ts`、`src/app/AppController.tsx` 的保存与原生同步 |
| 原生输入与命令 | `src-tauri/src/input_service/mod.rs` 的 `NativeSettings`，以及 `src-tauri/src/commands/{devices,capture,driver,audio,system}.rs` |

先检查当前源码和相邻控件，再决定复用或扩展；下文尺寸是现有基准，不是新增一套样式系统的理由。

## 页面结构与滚动

- 桌面外壳采用连续双栏框架（`.app-shell` → `.ax-shell-body`）：左侧为可折叠的 `AppSidebar`（提供设备总览、全部已接入设备直切、`+` 添加设备、AI 配置、账号与同步、设置、关于、外观主题循环切换与底部全局总开关胶囊），右侧 `.app-main` 承载可选顶部禁用提示条与 `main.main-content`。首页与工作区顶部使用 `ContextBar`（`.ax-context-bar`）展示标题与上下文操作。**不要恢复或误用已淘汰的 `AppHeader`、`AppBottomBar` 或 `AppSettingsPanel`。**
- 外壳占满视口，内容区通过 flex/grid 分配剩余空间。可收缩的内容容器设置 `min-height: 0`、`min-width: 0`，明确由哪一层负责滚动。不要让 body 和页面同时出现纵向滚动条。
- 新的全页工作区默认撑满可用高度，内容少时也保留完整页面区域。用父容器分配高度，避免重复扣减导航高度；不要给每个子区块都设置 `100vh`。
- 页面内容超出后仍须可达，不用 `overflow: hidden` 掩盖被截断的内容。映射页已有内部滚动区，可沿用；新增嵌套滚动仅用于确实独立的面板。
- 顶部禁用提示位于 `.app-main` 顶部（`main.main-content` 之上），保留它占据的空间与滚动定位避让。
- 切换主页面按现有方式回到顶部；分类切换不应丢失已编辑的配置。弹窗打开时检查新的滚动容器是否仍会在背景滚动。

## macOS 毛玻璃、主题与视觉层次

- 外观主题由 `src/theme.ts` 与 `src/styles/{tokens,themes}.css` 统一驱动（支持 `light` / `dark` / `system`，持久化键 `axonkey.theme.v1`，同步 `data-theme` 与 `color-scheme`）。所有新增控件必须使用语义 token（`--surface-*`、`--text-*`、`--border-*`、`--accent-*`），严禁写死明色或暗色色值导致单边主题对比度崩坏。
- macOS 使用 Tauri 原生 Vibrancy，配置入口是 `src-tauri/tauri.macos.conf.json`。`AppController` 只在原生 macOS 环境给根元素添加 `.macos-vibrancy`，相关样式集中定义在 `src/styles/vibrancy.css` 的 `@layer vibrancy`；不要让 Windows 或普通浏览器跟随透明化。CSS 模糊不能代替原生窗口对桌面背景的模糊。
- 整体亮度在 `src/styles/vibrancy.css` 中通过 `--surface-canvas` 等语义 token 统一控制（浅色模式以 `rgb(255 255 255 / 38%)` 为基准，深色模式以 `rgb(18 20 26 / 46%)` 为基准），由 `.macos-vibrancy .app-shell` 承担单一提亮/压暗底色：`html`、`body`、`#root` 和 `.main-content` 保持透明，后续页面继承此亮度；不要把 `.app-shell` 又改成全透明，也不要为每页重复添加提亮层或多余的 `backdrop-filter`。
- 每个主面板只承担一层半透明底色，内部内容尽量透明，避免多层透明色叠加造成割裂。沿用现有圆角、细边框和透明度；调整局部材质时同时检查浅色与深色模式下的可读性。
- 红黄绿按钮所在的原生标题栏使用 `titleBarStyle: Overlay`，让 Vibrancy 覆盖到顶部。不要改为 `Transparent`：它只移除标题栏底色，会直接透出未经模糊的桌面。保留原生按钮和标题，并沿用 `.native-titlebar` 的 28px 预留区、`data-tauri-drag-region` 和主窗口拖拽权限；标题栏高度计入 `--native-titlebar-height` 与 `--sticky-header-height`，避免遮挡导航或挤压滚动区域。
- 左侧边栏与右侧主工作区构成连续双栏，用细竖线（`--border-hairline`）区分；总览与映射工作区保持干净背景，不恢复点阵装饰；关于页的介绍、功能卡片和更新区域使用一致的材质层次。
- 选中块与辅助文字需在浅色与深色模式下都保持清晰对比度；错误、警告、按下与禁用状态仍须可区分。
- 映射页顶部按键列表使用半透明卡片、柔和边框和低饱和数字徽标；普通按键不要全部使用醒目的蓝色圆点。选中键用蓝色强调，实际按下用绿色反馈，名称与配置数量保持可读。
- 输入框、操作卡片、按钮保留足够底色支撑阅读与操作，弹窗和帮助浮层优先保证清晰度，不要求所有元素透明。

## 分隔线

- **不要增加无意义的横线。** 优先用间距、对齐和轻微底色差异组织内容；只有确实需要表达独立区域边界时才使用分隔线，不为“层次感”给标题、工具栏、表单行或每个区块机械加线。
- 总览页顶部单击／双击／长按切换区下方保持无线条；macOS 映射页“当前序列”上方的触发选择区底线和序列下方的底线均已移除，后续视觉优化不得重新加回。
- 面板外边框、输入框和序列卡片边框、必要的左右栏竖向分隔与横线不同；按其实际作用保留，不因去横线而一并清除。

## 设置页：顶栏水平分段导航 + 紧凑桌面偏好表单

- 因左侧已有主导航 `AppSidebar`，设置页采用**顶栏清爽的水平分段导航**（`.settings-layout` 纵向排列，`.settings-nav` 水平排列于顶部），不再嵌套第二层左侧边栏。常规设置分类为「启动设置 / 设备与权限 / 页面布局 / 数据备份」；「账号与同步」和「关于」作为独立页面（`.settings-layout.is-standalone`）从 `AppSidebar` 直接进入，顶部不显示分段导航条。同类新增项进入相应分类，不重新堆成长页。
- 外观主题切换控件（`浅色 / 深色 / 跟随系统`）位于「页面布局」分类内，并与 `AppSidebar` 底部主题按钮共享同一状态；鼠标映射参数位于“系统鼠标”工作区右上角齿轮打开的 `DeviceSettingsDrawer` 中。
- 设置页顶部不重复放“设置”大标题或第二套总开关（全局总开关已统一在 `AppSidebar` 底部胶囊，调用 `SettingsPage` 时传 `hideNavEnableSwitch`）；内容区保留当前分类标题与分类级“更改自动保存”提示。
- 表单采用“右对齐标签 + 左对齐控件”的两列分组卡片布局，标签末尾使用中文冒号。控件紧邻标签，不推到页面最右端；同组的标签、输入起点和单位对齐。
- 普通设置行不放大图标、说明段落或独立重卡片。用统一分组容器、适度组间距和原生感控件表达层次。这是设置页约定，不要求映射工作区、主页等页面全部改成表单。
- 复用 `.settings-form-fields`、`.settings-form-row`、`.settings-form-label`、`.settings-form-control`（样式位于 `src/styles/settings.css`）。尺寸随内容和窗口调整，避免强行压缩文字或让控件溢出。
- 分类状态由 `AppController` 管理，切换分类不丢失已编辑值。映射页或首页权限入口应指定目标分类（如 `permissions`），不能只跳到设置页默认分类。

## 控件与说明

- 沿用 `src/styles/tokens.css` 语义变量（兼顾浅色与深色模式）、细边框、蓝色选中态和 `lucide-react` 图标。新样式按职责归入 `src/styles/*` 对应 `@layer` 模块或组件专属样式，优先更新现有规则，避免累积冲突覆盖。
- 设置表单的布尔选项使用带文字标签的复选框；`AppSidebar` 底部全局总开关使用状态胶囊，设备状态行仍使用开关，不因表单风格而替换。
- 连续参数使用滑条并实时显示当前值；精确时长使用数值框，数值右对齐、单位紧邻。范围、默认值和特殊值含义放进该字段的帮助说明，例如“默认 0 毫秒，不限制触发间隔”。
- 标签与输入关联，复选框和开关有可访问名称；保留键盘操作及 focus-visible。分类导航标记当前项，隐藏分类不进入焦点顺序。
- 介绍文案统一使用 `SettingsHelp`：控件旁放圆圈问号 `CircleHelp`，不用感叹号或常驻说明段落。仅在悬停或点击（含键盘聚焦后按 Enter/Space）时展开，不在获得初始焦点或页面/弹窗打开时默认展开；点击不固定展开，光标离开问号与浮层区域后关闭。保留跨越两者间隙的短暂关闭延时，进入浮层取消关闭；失焦、Esc、外部点击、滚动和窗口变化时关闭。
- 浮层通过 portal 放到 `document.body`，按触发按钮定位并避开视口边缘，不撑高表单或被滚动容器裁切。复用已有组件，不为新字段实现独立 tooltip。
- 错误、未授权、需要重启等影响操作的状态直接显示，不藏进问号；帮助文字说明用户可感知的结果及必要限制，使用简体中文。
- 文案与预设保持工具中立：界面提示、帮助浮层、内置预设和设备目录描述不得点名绑定具体第三方商业语音输入法（如微信输入法、豆包输入法等），不得使用“防注入”“反注入”“绕过”等敏感表述；统一用中性功能描述（如“硬件级虚拟键盘输出”“在所用语音输入或录音应用的音频设置中选择虚拟麦克风”）。

## 无障碍（A11y）

新增页面、对话框或交互控件时同步满足以下要求，不能事后补丁：

- **键盘与焦点可见**：所有可点击项（含设备卡片、SVG 热区、自定义列表项）必须可用键盘聚焦并触发（`Enter` / `Space`）。不要只写 `outline: none` 抹掉焦点框；隐藏原生轮廓时必须在元素或其容器上提供清晰的 `:focus-visible` / `:focus-within` 替代高亮，并兼容 `forced-colors: active`。
- **弹窗与抽屉焦点管理**：优先使用原生 `<dialog>.showModal()`；使用自定义 portal 弹窗或 `alertdialog` 时，打开期间必须锁住背景交互（`#root.inert = true`）、把焦点移入弹窗并限制 `Tab` 循环、支持 `Escape` 关闭（非忙碌状态），关闭时把焦点还回触发按钮。
- **语义与读屏名称**：每个独立页面/视图保留语义化主标题 `<h1>`（视觉字号由样式类控制，不跳级直接用 `<h3>`）；纯图标按钮、表单控件和状态区域提供准确的可访问名称（注意 `SettingsHelp` 会自动补「说明」后缀，避免重复），装饰图标统一加 `aria-hidden="true"`。
- **对比度与动效**：浅色与深色主题下的正文及辅助文字均需满足 WCAG AA（≥ 4.5:1），状态色不能只靠颜色区分；新增动画同时尊重 `@media (prefers-reduced-motion: reduce)`。

## 系统权限与设备状态

- macOS 权限页不显示“系统权限已就绪”汇总卡片。每行左侧为权限名称，右侧紧邻授权状态、操作按钮、问号说明；不要让按钮远离状态。
- “重新检测”属于系统权限分类，在该分类标题旁使用小圆形刷新图标按钮，带可访问名称和悬停提示。检测中或环境不支持时禁用；不放到设置页右上角全局区域。
- 保留逐项真实权限状态、授权动作和异常提示；浏览器预览不能显示成已授权，平台差异按实际能力表达。
- 映射页鼠标状态行顺序为“授权状态 / 功能开关 / 设置齿轮”。齿轮打开系统鼠标的右侧设备设置抽屉（`DeviceSettingsDrawer`），权限状态与功能开关各自表达独立含义。

## 新设置项的完整接入

新增设置时同时确认：类型、缺省值、旧配置兼容、读取与范围约束、控件状态、本地保存，以及实际功能所需的原生同步。默认值不应意外改变旧用户行为；不要出现“界面可调，执行端忽略”的设置。

- 普通配置沿用自动保存、即时应用和现有保存失败反馈；系统权限、驱动安装等操作保留明确动作入口。
- 控件的范围与执行端的有效范围一致；数值含义跨平台一致。无法支持的平台应明确解释或按现有约定不显示。
- 只调整布局时不改设置含义、默认值或输入处理逻辑。

## 完成与验证

- 纯样式小改动检查 diff，做与变化相称的构建或页面验证；不要为 CSS 数值、文案复制式地新增测试。TSX 或类型变化运行 `npm run build`。
- 对高度、滚动和分类导航改动，在实际受支持的窗口尺寸中检查短内容、长内容和较矮窗口。验证导航固定、内容可滚动、末项可达、控件无横向溢出，以及切换后的焦点和状态。
- 验证滚动时实际滚动一个超出容器高度的页面；不能用无溢出的页面证明滚动正常。桌面最小宽度以当前 CSS 和 Tauri 配置为准，不把被 `min-width` 撑开的页面当成小屏适配成功。
- 页面视觉改动优先看浏览器或桌面实际效果；截图不可用时可测量 DOM 布局，但不要把尺寸检查称为视觉验收。浏览器预览不能证明原生 Vibrancy 的桌面透色、Tauri 权限、保存到原生服务或硬件输入已生效。
- 问号交互改动检查悬停、点击后离开、进入浮层、键盘聚焦与关闭；不要只验证首次展开。
- 涉及新行为或共享设置契约时补充对应行为测试。输入服务变更可运行 `cargo test --manifest-path src-tauri/Cargo.toml --lib input_service`；测试关键默认值、边界与实际行为，不重复扫描代码文字。
- 收尾说明具体变化、已做验证，以及仍未验证的运行环境。不要因编写页面而自行发布、升级依赖或重构无关页面。

## README 界面截图

仅更新 README 截图时，按本节处理，无需执行桌面 UI 的构建或交互验证。

- 首页与映射截图分别使用 `docs/images/axonkey-home.webp`、`docs/images/axonkey-mapping.webp`；替换对应文件，保留 README 的相对路径与显示宽度。
- 默认每张控制在 **500 KB 以内**，使用无损 WebP 格式并保留文字可读性；原图已经小于目标时不增大文件。
- 先移除元数据并做无损压缩；仍超过 500 KB 时，从原始截图等比缩小，避免反复缩放已压缩版本。宽度 1500px 可作为尝试值，最终以体积和清晰度决定，不裁剪界面内容。
- 可用 ImageMagick：`rtk proxy magick "$source_image" -strip -define webp:lossless=true "$output_image"`；需要缩小时，在 `-strip` 前加入 `-resize '1500x>'`。
- 完成后检查每张文件大小、图片能否打开、缩放后的文字清晰度及 README 引用；汇报最终体积。纯截图替换无需运行应用构建。
