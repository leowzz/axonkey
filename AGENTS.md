# Project skills

新增或修改 Axonkey 桌面应用的页面、设置项、交互功能或 UI 布局，以及更新 README 界面截图时，使用 [axonkey-ui](.agents/skills/axonkey-ui/SKILL.md)。官网 `website/` 和独立诊断 Demo 不默认套用此 skill。

根据设备实拍图片创建或修正设备 SVG、按键区与侧视图，为新设备准备待采集键值的图稿时，使用 [axonkey-device-svg](.agents/skills/axonkey-device-svg/SKILL.md)。实际输入协议与设备启用另行接入。

连接遥控器、键盘、手柄等真实硬件采集原始 HID 按键报文、安全挂载或恢复 Quarbor 拦截驱动，并将 SVG 草稿编译为 `axonkey.device/1` 描述符时，使用 [axonkey-device-capture](.agents/skills/axonkey-device-capture/SKILL.md)。

## Issue 与 PR

新的需求或改动默认**不**自动创建关联 Issue，也不默认进入 Issue 跟踪；仅在用户主动提出建票，或明确给出既有 Issue 时，才纳入 Issue 跟踪。

- 用户明确给出票号时，开工前先读 `leowzz/axonkey` 的原票。用户主动要求建票时，先按功能、设备或症状查重，复用验收范围匹配的票；确认无匹配项后再按已明确的任务范围创建 Issue，写清目标和可验证的验收条件。访问失败时记录缺口，恢复后先查重再建票。
- 新建或分诊 Issue 时，按[标签清单](.github/labels.json)同步打标：必选 1 个类型标签（`bug` / `enhancement` / `question` / `documentation`），按涉及范围补 1-2 个 `area:*` 模块标签，仅在明确限定或特发于特定平台时补 `os:windows` / `os:macos` / `os:linux`，按需附加 `accessibility`、`needs-info`、`duplicate`、`wontfix` 等状态标签；增改标签统一改 `.github/labels.json`。
- 创建 PR 时按[模板](.github/pull_request_template.md)填写改动和验证。有关联 Issue 时附票号和剩余事项；无关联 Issue 时省略模板中的「关联 Issue」节。只有合入默认分支即可满足整张票的验收条件时，才用 `Closes #编号`。
- 有关联 Issue 的任务，执行任务的 agent 在发现实质阻塞、完成验收或确认发布完成时，直接评论该 Issue。写清阶段、结果、证据和下一步，附适用的 PR、commit、CI run 或 Release 链接。先读已有评论，同一进展只写一次。合并、实机验收和发布分别记录；有必需项待完成就保留 Issue 打开。回写失败时在交付说明中标明。

## 架构决策

ADR 流程只适用于大型结构性重构或实质功能变更，例如重划模块或平台边界、新增主要功能、改变核心使用流程或兼容承诺；文案、样式微调、局部修复和小范围整理跳过 ADR。

在上述范围内，涉及设备接入、平台边界、数据兼容或其他难以逆转的架构选择时，查阅[架构决策记录](docs/adr/README.md)。新增或改变有实质取舍的架构决定时，同步 ADR 并在 PR 中链接。

## 通用规则

- 不要为猜测出来、几乎不会发生的竞态或安全边界情况加复杂度。真觉得要加，先说清楚具体会怎么出错、概率多大、要多写多少代码，我同意了再做。不要悄悄扩大改动范围。
- 外部传进来的数据，只在入口那一层校验一次。往里传已经确定类型的值，内部不要反复做防御性检查。
- 不要提前抽只用一次的函数。只有会复用、包住了确实复杂的逻辑，或者它代表一个能起清楚名字的概念时才抽。
- 主函数只写正常流程，校验和细节放到它下面的小函数里。
- 注释只写不明显的约束和反直觉的行为，不给显而易见的代码写注释。
- 自动生成的文件不要手改，改源头后重新生成。
- 测试测真实实现，不要把业务逻辑抄一份进测试。尽量少用 mock。
- 改动 `src/`、`test/`、`scripts/` 或前端配置时，提交前必须运行 `npm run typecheck && npm run test:release`（约 20 秒）；改动 `src-tauri/` 时运行对应的 `cargo test`。
- 按仓库现有的流程走，不要引入仓库没在用的工具或流程。
- 涉及UI, Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining.
- 删掉重复解释布局的文案，但保留必要的表单标签和控件名称。比如搜索框旁边已有「搜索」按钮，视觉上可以省掉重复标签，代码里的可访问名称却不能一起删。界面清爽和读屏能用不冲突。
- 新增或改动交互功能时默认同步考虑无障碍（A11y）：所有交互控件和卡片必须键盘可达并有可见 `:focus-visible` / `:focus-within` 焦点态（禁止只写 `outline: none` 不补替代焦点）；弹窗与抽屉优先用原生 `<dialog>.showModal()`，自定义浮层必须处理背景 `inert`、`Tab` 焦点循环、`Escape` 关闭与关闭后焦点恢复；每个页面保留语义化 `<h1>`、准确的 `aria-label`（装饰图标加 `aria-hidden="true"`）以及浅/深色主题下达标（WCAG AA ≥ 4.5:1）的文字对比度。
- 第三方软件合规与工具中立性红线：Axonkey 仅提供中立的通用输入设备映射与系统虚拟麦克风转发能力，禁止实现针对特定第三方客户端（如输入法、IM、语音转文字工具）的未授权接口调用、进程/窗口劫持或风控绕过；UI 文案、默认预设、协议枚举、代码注释和用户文档中禁止点名绑定或宣传适配具体商业语音输入法（如微信输入法、豆包输入法等），禁止出现“绕过防注入/反注入”等表述，统一使用中性功能描述（如“硬件级虚拟键盘输出”“按住 Alt 键”“在所用语音输入或录音应用的音频设置中选择虚拟麦克风”）。新增设备 SVG 或官网视觉素材时避免复制第三方注册商标 Logo 或未经授权的产品实物照。
