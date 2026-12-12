# 设备扫描、实例绑定、映射工作区与后台输入接入

本约定面向后续遥控器、手柄、旋钮和自定义固件设备。设备首页是统一入口；每个实物设备拥有独立身份、配置和运行状态。编辑页面选中哪个设备，不决定后台监听哪个设备。

新接入型号从[新设备接入流程](#新设备接入流程)开始。当前正式设备使用 `axonkey.device/1` SVG（16 款内置描述符 + 云端同步 + 本机 `custom-devices/` 热加载）；手机端通过独立的 [手机协议 v1](MOBILE_PROTOCOL_V1.md)（`axonkey.mobile/1`）接入；通用网络设备、连续触摸和独立音频输入统一抽象仍是 [后续设计](DEVICE_INPUT_SOURCES.md)。协议字段见 [SVG 设备描述协议](DEVICE_DESCRIPTOR_SVG.md)，代码职责见 [设备目录](DEVICE_DIRECTORY.md)。

## 用户流程

1. 安装并启动 Axonkey，首页自动展示内置支持包能够识别的在线设备和系统已配对设备。已配对的设备休眠、关机或断开后仍显示，状态为“未连接”；在系统中取消配对后移出发现列表。扫描不代替系统蓝牙配对。
2. 点击扫描到的设备，进入集成流程，确认实例名称、目标实物及平台准备状态。
3. 完成需要的驱动安装或系统授权后，绑定并启用实例；后台自动开始监听。权限缺失、打开失败、需要重启等状态必须真实显示，不能把“保存配置”当作“集成已就绪”。
4. 右上角“手动添加设备”允许选择内置支持包、离线建立实例和编辑配置。未扫描到实物时保持“等待绑定”，出现后由用户明确选择并绑定。
5. 同型号可以添加多个实例，例如客厅遥控器、书房遥控器；不限制一个型号只有一张卡片。一个物理设备同时只能归属一个实例。

用户不需要扫码。手动添加是自动发现的补充入口，并非另一套配置系统。

## 必须分开的概念

| 概念 | 职责 | 不能替代它的值 |
| --- | --- | --- |
| 支持包 / 设备类型 | 匹配规则、协议解码、能力、图形资源、平台准备步骤 | 不能表示一只具体设备 |
| 发现结果 | 在线 HID 与系统配对记录合并后的设备列表，分别记录 connected、paired 与身份可靠性 | 已配对不能表示当前在线、已集成或已授权 |
| 设备实例 | 用户保存的独立设备记录，有实例 ID 和名称 | 不能以型号或 VID/PID 作为实例 ID |
| 实物绑定 | 某个实例与明确物理身份的对应关系 | 不能自动选择第一个同型号设备 |
| 集成状态 | 连接、驱动、权限、绑定、运行模式及错误 | 不能只用 connected 一个布尔值 |
| 输入能力 | 按键、轴、扳机、旋钮等及范围、可用触发方式 | 不能永远固化为一张按钮列表 |
| 配置文件 | 某实例的映射与当前激活配置 | 不能按型号共享 activeProfileId |
| 后台会话 | 打开句柄、协议状态、手势状态、动作队列、取消信号 | 不能由页面组件拥有 |

系统鼠标仍是现有的系统级输入源，当前不按物理鼠标区分。遥控器语音由
`AudioServiceManager` 按实例维护，实例配置保存自己的增益和启用状态（CMIOT-A15 在 Windows/macOS 亦按实例通道维护录音控制与解码）；Windows 固定输出到
Quarbor Virtual Microphone，macOS 固定输出到 MiRemoteV 2ch，不提供输出设备选择。旧设置页保留全局兼容语音入口。Windows 和 macOS 的实例语音连接均按绑定蓝牙地址筛选。
macOS 在已连接外设列表、扫描发现和断线重连中使用同一地址检查，不按名称或列表顺序代替实物身份；
实例缺少有效地址时要求重新绑定。CoreBluetooth 的公开 UUID 不等于蓝牙地址，当前通过运行时检查的
`retrieveAddressForPeripheral:` 查询实际地址（未公开接口，[Bleak 的 `use_bdaddr`](https://github.com/hbldh/bleak/blob/develop/bleak/backends/corebluetooth/scanner.py) 也采用此方式）；
接口不可用或地址不可读时报告错误，不回退连接其他遥控器。旧版无实例的全局语音入口保留自动发现行为。
macOS 原生测试覆盖多设备筛选与重连，接口兼容性和两只 RC003 同时连接仍需 Mac 实机验证。
在 Mac 上运行 `node --test test/macos-audio-binding.test.mjs` 验证原生连接筛选。

## 身份与同型号多实例

- 优先使用经过适配验证的序列号等稳定身份。当前 HID 支持包结合类型、VID/PID 和序列号计算本地指纹，不把原始序列号显示或写入日志。
- 蓝牙地址形式的序列号统一格式后计算指纹，并兼容已有绑定的地址格式。在线 HID 与配对记录通过这个指纹合并，不能用同名或同型号猜测为同一实物。
- macOS 上序列号不是地址的设备（例如 RC003），通过对应 IORegistry 设备节点的 `DeviceAddress` 关联。已有实例首次在线时补充服务端维护的 `bindingPairingId`，不改变实例 ID、原绑定 ID 或映射；以后离线启动也可与配对记录合并。该字段可缺省，兼容旧版实例文件。
- VID/PID、产品名和“第几个设备”只能识别型号或扫描顺序，不能唯一绑定实物。
- 没有可靠序列号时，只授予本次连接的临时身份。断开或重启后必须重新绑定；不靠接口路径猜测是否为原设备。
- 多个设备报告相同稳定标识时，视为冲突，不打开其中任意一个。UI 提示用户消除歧义。
- 未来支持复合 HID 设备时，支持包须明确物理设备与多个接口/collection 的聚合规则。不能把同一设备的每个接口都当成独立实物。
- 实例可改名、暂停、解除绑定但保留配置，或移除。重新绑定只允许匹配该实例支持包的设备。

例如两个 RC003 可以使用同样的 `power` 输入 ID，因为运行时寻址是 `(instanceId, inputId)`。两只设备的单击不能合成一次双击，切换其中一只的配置不能改变另一只。

## 平台准备与设备拦截

### Windows

驱动是支持包的能力要求，不是所有设备的统一前置步骤。标准 HID 手柄使用系统 HID；不能为手柄强行安装 RC003 键盘驱动。需要专用驱动的设备进入现有安装流程，保留管理员授权、安装失败、驱动版本和需要重启等真实结果。

当前新实例层的 Windows 手柄独占拦截尚未接入，绑定后显示暂不支持，不启动共享监听。RC003 以及其他需要 Quarbor 拦截的 BLE / USB HID 设备（含本地 `custom-devices/` 自定义型号）均由实例管理器按实物注册独立 Quarbor pipe；在线的 `HID\` / `USB\` Quarbor 节点会自动合并进发现列表，驱动安装、经校验的 `quarborTarget` 绑定、连接状态和重连均按实例维护，不再使用全局驱动安装或全局状态检查。

### macOS

使用系统 HID 服务；系统授权在集成检查中可见，并可进入现有权限页处理。输入监控与辅助功能分别检查：读到报告并不意味着有权注入键盘或鼠标事件。权限不可由浏览器预览伪造。

### 遥控器设备信息

RC003 与 A15 共用设备级 `deviceInfo` 快照，包含蓝牙名称、电量、制造商、序列号、硬件/固件/软件版本与读取状态；`bluetoothAddress` 来自系统配对或 HID 身份。首页、设备侧栏和独立设置的“设备信息”页读取同一快照，不再运行旧的小米 PowerShell 电量轮询或 macOS 音频桥电量轮询。

首次连接及进入“设备信息”页面时立即请求读取，成功后每 5 分钟刷新。页面提供手动刷新按钮，点击后禁用 10 秒并逐秒显示倒计时，切换设置分类不会重置禁用时间；未绑定、未连接或预览模式下禁用。刷新请求交给后台调度，并重置该设备本轮刷新/重试计划；同一设备已有读取进行时复用本次读取，不再启动重复任务。失败后间隔 3 秒重试，最多额外重试 3 次（每轮最多 4 次尝试），随后等待 5 分钟进入下一轮；重连重新开始。

电量和详情字段读取成功后立即合入该物理设备的快照，每台设备独立结算读取状态及下一次刷新时间。后续字段失败或超时不会清空已经取得的有效字段；软件版本尚未确定时，电量更新不触发默认型号识别。后端通过 `axonkey-device-information` 事件发布合并后的设备信息，前端立即显示，并保留每秒快照轮询作为补偿；请求期间收到的事件会重放到返回的快照上，避免较早的响应覆盖新读数。缺失的可选服务/特征属于“设备未提供”，不是读取失败；未绑定时所有信息行显示“未绑定设备”。断开或身份冲突时清除当前读数，按物理地址保存的上次有效电量可在重新连接或重启后先行显示。

- Windows：各台设备独立读取，先读 180F/2A19 电量，再补充 180A 下的 2A29、2A25、2A27、2A26、2A28。通过物理蓝牙地址取得 WinRT 设备对象；名称使用系统 `BluetoothLEDevice.Name`（GAP Device Name 的系统视图），地址使用系统身份。以 `SharedReadOnly` 打开 GATT 服务，复用系统服务发现缓存，不修改通知订阅。设备信息整轮等待预算为 5 秒，每个 WinRT 操作最多等待 2 秒，均包含等锁时间；单操作超时取消当前操作并继续后续字段或服务，整轮超时或服务停止时结束本轮剩余读取。此前成功字段和真实错误均保留；可选 2A28 的单操作失败可忽略，整轮超时或取消仍报告失败。同步 API 调用与资源清理可能使日志中的实际耗时超出等待预算。配对查询与语音连接各自保留 15 秒等待期限。全局蓝牙锁仅覆盖操作创建，不覆盖异步通信等待。超时警告区分 `operation` 与 `request`，包含当前阶段的 `lock_wait_ms`、`initiation_ms`、`operation_ms`、`total_ms`；GATT 失败保留状态名称、数值及可取得的 ATT 协议错误码。
- Windows RC003 在读到有效电量前按 3 秒间隔重试 3 次，之后每隔 30 秒补读。电量读取成功且其余信息读取无错误时，恢复每 5 分钟刷新。
- Windows 设备信息的同步清理另行计时：`information stage` 日志带设备 ID、服务/特征编号和 `elapsed_ms`，区分 `error conversion`、`close` 与对象 `release`。步骤耗时达到 100 ms 时记录 WARN，否则仅记录 DEBUG，供定位异步请求结束后的额外等待；计时保留原线程、对象作用域和释放顺序。
- macOS：通过 CoreBluetooth 访问系统已连接的外设，在独立 central 的串行队列上读取 180A/180F，与系统 HID 和语音客户端共享物理连接，不替换音频外设的 delegate，也不订阅/写入特征。同一轮共享发现会话，身份和电量读取先于静态详情；各请求流式发布并独立完成，15 秒超时保留已安全匹配的部分字段。CoreBluetooth 的 UUID 不是 MAC 地址，蓝牙地址仍取系统配对记录；使用 2A50 的厂商/产品标识核对设备，序列号等于蓝牙地址时精确匹配，否则只在 HID 与 GATT 两侧都能唯一确定同型号设备时关联。发布前仍须等可能冲突的同型号或未知外设完成身份读取，避免把电量归给另一台设备；身份读取本身缓慢时仍可能延后发布。无法唯一确定时返回明确失败状态，不按设备名称猜测。macOS 原生读取与身份匹配需在 Mac 实机验证。

### 绑定后独占拦截

- 设备绑定并启用后默认独占，不提供输入模式选择或共享监听。
- macOS 标准手柄使用 HID 独占打开，成功后才报告独占状态；整个设备的原始输入被拦截，包括未配置按键。停用后释放句柄。
- RC003 沿用专用拦截实现。macOS 实例复用原输入服务、硬件修饰键映射、事件过滤与电源键保护；未配置按键透传保持原行为。停用后释放输入并恢复硬件映射。
- 当前 Windows 手柄按实例拦截尚未接入，显示真实的不支持状态；RC003 已按实例连接 Quarbor，并在设备工作区显示驱动状态和安装引导。

## 生命周期

后台服务由 Tauri 应用启动，每两秒扫描在线 HID，独立线程每五秒读取系统配对记录，慢查询不会阻塞输入读取。编辑页只查询状态、提交配置并订阅带实例 ID 的输入事件。

`device_snapshot` 只查询现有状态。设备扫描或配置变化后投递最新音频目标集，专用后台线程合并请求并创建、替换、移除设备音频服务；服务集合锁内只调整映射，蓝牙连接与停止均在锁外。退休服务的最后一份引用保留在后台，避免状态查询恰好成为最后持有者、承担同步等待蓝牙线程退出的工作。

实例语音服务仅在绑定后创建；RC003 还需取得绑定设备的蓝牙地址，等待期间不自动连接其他遥控器。HID 音频服务按实例和类型复用，蓝牙地址补齐不触发重建。Windows 新实例服务先暂停，配置增益后再应用启用状态；已绑定但停用的实例保留服务供再次启用。主动停止导致的语音请求取消不记录为连接故障，实际断连仍保留警告。

- macOS 读取 `system_profiler SPBluetoothDataType -json` 的在线与未连接设备记录；Windows 使用 Bluetooth / Bluetooth LE 的已配对设备选择器和系统设备属性。只接受支持包匹配的 VID/PID，不凭设备名称猜测协议。
- 配对记录中的连接标志不能代替实际可用的 HID 句柄；只有在线 HID 才会启动监听。已配对但离线的稳定身份可以先绑定，重连后自动开始监听。
- 系统配对查询失败时保留上次成功结果并显示错误，不把查询失败当成全部取消配对。
- 已保存的设备实例及配置独立于发现列表；断连、扫描为空和系统取消配对均不删除配置。取消配对只移除未集成的发现卡片，已集成的卡片继续显示“未连接”，由用户显式移除实例。

```text
手动添加 → 等待绑定 ─┐
扫描发现 → 选择实物 ─┴→ 绑定 + 启用 → 打开设备 → 独占拦截
                                 ↘ 失败 → 显示错误并重试
运行中 → 停用 / 总开关关闭 → 释放句柄、取消手势和待执行动作
运行中 → 断开 → 释放状态 → 稳定身份等待重连 / 临时身份要求重绑
运行中 → 配置切换或修改 → 取消旧动作与手势，应用该实例的新配置
移除 / 退出应用 → 停止监听、清理队列与句柄
```

- 关闭或切换编辑页不会停止后台服务；退出应用会停止。
- 每实例独立输入状态、手势判定与配置。通用动作队列有界，溢出显示错误；macOS RC003 在各自的原输入服务内执行动作，转发的报告只更新实例 UI，通用层不得再次执行映射。
- 延迟动作定期检查取消状态；停用、解绑、移除、配置变化、断开后不继续旧序列。
- 标准手柄的通用动作输出使用完整的按下/释放序列，目前不提供按住输出键、连续鼠标移动或虚拟手柄轴。RC003 保留原实现已有的按住与连续输出；断开、停用或切换配置时，原输入服务负责释放按住状态。以后扩展输出语义时必须增加失联释放测试。
- UI 输入反馈最多约 25 Hz；原始报告持续在原生端解码，不通过 React 逐包传递。
- macOS HID 库的全局管理器绑定创建线程的 RunLoop，必须在该线程退出前关闭；生命周期实机测试覆盖了重新创建服务。

## 配置与兼容

原生设备实例保存在 Tauri `app_data_dir()/device-instances.json`，schema 版本为 1。保存采用临时文件、同步和备份替换；无法解析时保留原文件并显示错误，不静默清空。请求携带 store revision，旧页面不能覆盖已发生的配置切换。

设备实例不再保存 `capture` 字段。旧配置中的该字段读取时忽略，下一次保存时移除，保留物理绑定、配置内容和当前配置。型号专用输入实现与物理实例管理分层：实例层负责稳定身份、绑定、启停、配置和状态，设备支持包保留该型号已验证的输入语义。

```json
{
  "version": 1,
  "revision": 2,
  "instances": [
    {
      "id": "unique-instance-id",
      "kind": "xboxBluetooth",
      "name": "桌面手柄",
      "binding": "hashed-physical-identity",
      "bindingQuality": "serial",
      "enabled": true,
      "activeProfileId": "default",
      "profiles": [{ "id": "default", "name": "默认配置", "behaviors": {} }]
    }
  ]
}
```

常规新增设备使用空白默认配置；进入设备工作区只读取实例配置。旧型号配置仅通过独立数据迁移向导转换：向导读取实例列表，仅提供 RC003 型号的覆盖目标，并允许新建。覆盖仅替换整组配置和活动配置，保留实例 ID、名称、绑定及其他设备设置；新建或尚未绑定时，保存后打开该实例的物理绑定窗口。向导也支持过渡版 v2 型号配置；完成迁移或导出并删除后，当前配置保存 `migrationReviewed` 标记，避免重复提示。

“导出并删除”通过系统下载目录与现有 `write_mapping_file` 命令保存旧配置快照，等待写入成功再清理。快照包含 v1 配置、v2 型号配置及共享设置的原始存储字符串，损坏的 JSON 也能无损导出；它不进入当前备份导入流程。

macOS 一旦为 RC003 建立实物绑定，旧 RC003 服务必须关闭 IOHIDManager 及设备句柄后，新实例才能打开监听；只设置旧映射 `enabled=false` 不会释放句柄。解除所有 RC003 绑定后才交还旧服务。RC003 的原生事件监听和硬件映射均按序列号限定实物；IOHIDServiceClient 未提供 SerialNumber 时，通过该服务的 IORegistry 条目读取。

浏览器使用独立预览存储 `axonkey.device-instances.preview.v1`，没有真实发现或监听，不与原生绑定混用。现有设置页的 v2 数据备份仍只覆盖原型号级配置；新实例文件目前需单独保存，后续统一备份应加入实例配置并在恢复时要求确认绑定，不能直接抢占另一台电脑的同型号设备。

## 映射工作区布局

### 默认首选：左侧设备、中间多泳道、右侧行为库

新设备接入时，**默认优先采用泳道式拖拽编辑布局**，以现有系统鼠标工作区为参考：左侧选择设备输入部位，中间编辑动作序列，右侧提供行为库。

| 区域 | 默认内容与交互 |
| --- | --- |
| 左侧设备区 | 设备示意图及可点击的输入部位，清晰标记当前选中项、已配置项和实际输入反馈；保留必要的权限状态与设备开关 |
| 中间编辑区 | 针对当前输入，并排展示单击、双击、长按泳道；从行为库拖入动作、拖动排序、编辑动作及拖入删除区，沿用已有序列操作 |
| 右侧行为库 | 常驻展示搜索、分类、行为与预置，支持拖入目标泳道；列表可滚动，名称和拖拽目标清晰可见 |

泳道按该输入实际支持的触发方式展示；设备只有一种触发方式时只显示对应泳道。设备示意图、输入名称和泳道内容保持同步，选择输入部位后直接编辑它的映射。

### 大型或密集设备：顶部触发按钮加单泳道

**设备较大，或设备区内容多、杂、难以点击时，优先把中间编辑区收为单泳道。** 手柄是典型场景，但不按设备型号硬性区分；遥控器、旋钮或自定义设备出现同样的空间问题时也采用此布局。

- 左侧设备区加宽，给完整设备示意图、摇杆方向、肩键、扳机等输入部位留出足够的显示与点击空间；不要为了保留多泳道而把设备图和点击区域不断缩小。
- 单泳道只占中间一条紧凑的编辑区域，不随窗口无限拉宽；手柄页以约 220～280px 为基准，额外宽度优先留给设备示意图。图示按可用宽度和高度等比适配，确保完整内容可见。
- 中间仍使用可拖拽的泳道编辑器，一次只显示当前触发方式的动作序列。泳道上方放独立的“单击”“双击”“长按”切换按钮，当前项有明确选中态；仅展示该输入支持的触发方式。
- 右侧行为库继续常驻，并可加宽，让搜索、分类、行为名称和拖拽操作更舒展。减少泳道节省出的宽度优先分配给设备区和行为库，同时保留单泳道内动作卡片的可读性与拖放空间。
- 切换触发按钮只切换当前可见序列，保留其他触发方式已配置的动作；动作增删、编辑和排序作用于当前输入的当前触发方式。布局变化不改变配置结构、保存方式或执行语义。

### 布局选择与实现约定

| 判断条件 | 推荐布局 |
| --- | --- |
| 设备图紧凑，输入部位易辨认、易点击，各区宽度充足 | 默认采用多泳道，便于同时查看不同触发方式 |
| 设备图较大或横向展开，例如手柄 | 采用单泳道与顶部触发按钮，扩大设备区和行为库 |
| 输入部位多、标注拥挤、点击区域难以区分 | 采用单泳道，优先保证设备选择的清晰度和可操作性 |
| 多泳道在受支持的窗口尺寸下明显挤压设备区或行为库 | 收为单泳道；不靠整体缩小文字、图形和点击目标维持多泳道 |

布局选择以实际内容和可用宽度为依据，不强制所有设备使用相同列宽。顶部保留设备名称、当前配置和返回入口；各区的滚动与焦点遵循 [axonkey-ui](../.agents/skills/axonkey-ui/SKILL.md)，长序列和行为库末项必须可达。

实现时优先复用并扩展 `src/components/WorkflowAxonkey.tsx` 及配套泳道、行为库组件，使单泳道和多泳道共享拖拽、动作编辑、序列操作与保存逻辑。单泳道是拖拽编辑器的布局变体，不以简化的动作表单或列表代替。

RC003 实例工作区直接复用 `WorkflowAxonkey` 的单击、双击、长按三泳道，以及 `ProfileManager`、`DeviceWorkspaceHeader`。设备断线、重连或变更运行状态不切换编辑器。每次编辑以实例和配置 ID 定位，切换配置行为的覆盖确认也限定在当前实例。

手柄实例同样复用 `WorkflowAxonkey`，通过 `activeTrigger` 一次显示单击、双击或长按中的一个泳道；顶部独立按钮显示当前触发方式及动作数量，左侧扩大手柄示意图，右侧常驻行为库。切换触发方式只更新可见泳道，保留同一个编辑器、各泳道的动作与滚动位置；配置仍按实例、配置文件和输入 ID 独立保存。

## 当前手柄支持范围

- 验证对象：Xbox Wireless Controller 蓝牙 `045e:02e0`，Usage Page 1 / Usage 5。
- 16 字节 Report 1：双摇杆、LT/RT、帽开关和 10 个普通按键；Report 2 的主键单独更新，不能因此释放 Report 1 上的按键。
- A/B/X/Y、LB/RB、View/Menu、LS/RS 点击、十字键四方向、左右摇杆各四方向、LT/RT；主键依设备与系统是否上报，分享键未启用。
- 轴归一化；方向和扳机在 55% 进入、低于 35% 释放，以滞回避免抖动。单击、双击、长按使用统一手势层，双击窗口 300 ms，长按 600 ms。
- 不因外观相同就复用协议。其他 PID、USB 模式、更新固件布局需要新增匹配与协议样本。
- 编辑页仅从 SVG 选择输入，不增加手柄按键列表；图中无 Xbox 品牌图标，标准按键字母保留。

## 新设备接入流程

新设备接入区分两条清晰路径：

- **路径 A（Windows 普通用户首选）：应用内 4 步零门槛采集 Studio**——免手写 SVG、免命令行，USB HID 与 BLE 设备统一采集、热加载并管理本地 `custom-devices/`，几分钟即可把未知设备变成可用映射实例。
- **路径 B（终端批量采集 / PR 正式内置）**：沿用「图稿 → 热区 → `axonkey-cli capture` 协议采集 → 正式注册 → 实机验收」的仓库协作流程，将完整 `axonkey.device/1` 描述符贡献到 `public/device-descriptors/`。

### 路径 A：Windows 零门槛「适配新设备」4 步 Studio（首选）

通过左侧边栏 `+` 或设备首页**「适配新设备」**进入 Studio（前端位于 `src/devices/capture/`，后端命令位于 `src-tauri/src/commands/capture.rs` 与 `src-tauri/src/commands/devices.rs`），按以下四步完成：

1. **1. 发现与接入（`CaptureDeviceList` / `CaptureSafetyBanner` / `CaptureSafetyConfirmDialog`）**
   - 调用 `capture_list_candidates` 枚举本机 PnP / hidapi / BLE `0x180A` GATT 候选设备，并按三级安全分级（`safe` / `caution` / `blocked`）自动拦截鼠标、内置主控设备及唯一物理键盘。
   - 对需要底层拦截的 USB / BLE HID 设备，挂载 Quarbor 驱动前给出透明的 UAC 权限与安全说明；高风险副键盘附带 15 秒 Keep-Alive 自动回滚保护。
   - `capture_list_bound_drivers` 持续追踪所有已绑定 Quarbor 的节点（含休眠/离线设备），在工作台顶部和设备首页 `DeviceHub` 常驻「一键恢复系统原生驱动」安全网横幅（`CaptureSafetyBanner`），随时可调用 `capture_detach_driver` 恢复系统原驱动。
2. **2. 外观与键位（`CaptureTemplateBuilder` / `templates.ts`）**
   - **5 类内置外形模板**：遥控器（12/18/28 键）、小键盘矩阵（2×2 / 3×2 / 3×3 / 4×3 / 自定义行列）、旋钮控制器（1-3 旋钮 + 功能键）、脚踏板（1-3 踏板）、自定义网格（自由行列、圆角/圆形与方向）。
   - **边按边建键（`dynamic` 模式）**：无需提前挑选键位数量，学习阶段按一个物理键即动态创建一个对应按键并生成 SVG 热区。
   - **安全克隆内置模板或导入本地 SVG**：可从仓库内置外形克隆生成带独立 `custom.*` ID 的草稿（不覆写内置设备），也可导入手绘或 `axonkey-device-svg` 生成的本地草稿。
3. **3. 学习按键（`CaptureLearnPanel` / `CaptureSvgStage`）**
   - 启动会话（`capture_start_session`）后，自动建立空闲基线并过滤陀螺仪、语音流等持续高频干扰 Report ID；逐键点选键帽并按下/松开实物按键，或直接从右侧事件流拖拽配对到键帽，自动记录 `<ak:hid-capture version="1" .../>` 并实时检测双键同码碰撞。
4. **4. 试按并启用（`CaptureVerifyAndInstallPanel`）**
   - 通过 `capture_compile_svg` 与 `capture_set_live_preview_svg` 在舞台上实机试按逐键点亮校验按下与松开。
   - 点击一键保存即调用 `install_local_custom_device`：后端校验并写入 `app_data_dir()/custom-devices/`，随后通过 `DeviceManager::refresh_descriptors_and_wait`（基于单调递增 `ScanSync` 计数器的同步重扫）立即刷新发现列表，同步返回新注册条目及匹配的 `discoveredDeviceId`。
   - 前端拿到返回结果后直接调用 `put_device_instance` 并传入经校验的 `quarborTarget`（Windows USB HID / BLE Quarbor 节点 ID），自动完成实例创建、实物绑定与启用，无需用户回到首页再手动二次绑定。
   - 已安装的本地型号展示在设备首页「本机自定义型号」列表，支持点击**「重新适配」**（通过 `read_local_custom_device_svg` 读回原 SVG 回到 Studio 编辑）或**「删除型号」**（通过 `delete_local_custom_device` 移除本地描述符并同步重扫）。

#### 相关核心 Tauri 命令清单

| 命令 | 所在模块 | 职责 |
| --- | --- | --- |
| `capture_list_candidates` | `commands/capture.rs` | 枚举候选 HID / PnP / BLE GATT 设备并返回安全分级 |
| `capture_list_bound_drivers` | `commands/capture.rs` | 列出当前所有已绑定 Quarbor 驱动的设备（驱动首页与工作台安全网横幅） |
| `capture_attach_driver` / `capture_detach_driver` | `commands/capture.rs` | 安全挂载 / 一键恢复 Windows Quarbor 驱动 |
| `capture_start_session` / `capture_stop_session` / `capture_arm_key` / `capture_set_live_preview_svg` | `commands/capture.rs` | 管理实时采集会话、单键监听与实机试按预览 |
| `capture_parse_draft_svg` / `capture_compile_svg` / `capture_save_export` | `commands/capture.rs` | 解析草稿、编译正式 `axonkey.device/1` 描述符与导出文件 |
| `install_local_custom_device` | `commands/devices.rs` | 写入 `custom-devices/`、通过 `ScanSync` 同步重扫并返回 `entry` 与 `discoveredDeviceId` |
| `read_local_custom_device_svg` | `commands/devices.rs` | 读取已安装本机自定义型号的原始 SVG 供 Studio 重新适配 |
| `delete_local_custom_device` | `commands/devices.rs` | 删除指定本机自定义型号并触发同步重扫 |
| `put_device_instance` | `commands/devices.rs` | 创建或更新设备实例，接受并校验持久化 `quarborTarget`（Windows USB/BLE Quarbor 节点） |

### 路径 B：CLI 采集与 PR 正式内置接入

当需要为官方仓库贡献内置支持包、从实拍照片精细绘制非规则外观，或通过 Agent 终端批处理采集时，按「图稿 → 热区 → 实际输入 → 正式注册 → 实机验收」推进。图稿与硬件协议可分开交接；照片制作和热区检查通过，不代表设备已经受支持。

| 阶段 | 交付物 | 完成条件 |
| --- | --- | --- |
| 外观草稿 | `docs/device-drafts/<device-id>.svg` 与同名 `.md` | 输入清单、图形和热区完整，未知键值保持待采集 |
| 协议采集 | 带连接方式、固件与操作说明的真实报告样本 | 身份、按下、释放、中立及特殊输入有证据 |
| 内置接入 | 正式 SVG、双端注册及回归测试 | 运行时解析、生成、发现、绑定、映射链路通过 |
| 实机验收 | 各目标平台的验证记录 | 实际输入、输出、断连释放与实例隔离通过 |

### 1. 确认身份并制作 SVG 草稿

给 Agent 提供设备正面照片；有侧键时补侧面照片，并说明品牌、型号和已知枚举信息。使用仓库 [axonkey-device-svg skill](../.agents/skills/axonkey-device-svg/SKILL.md)，例如：

> 使用 axonkey-device-svg，根据这些照片制作新设备 SVG 草稿。品牌 TCL，型号 RC802A；保留完整匹配条件，实际按键值与音频协议待后续采集。

型号优先查看电池盖内或背面；只有品牌也可以继续，使用一次生成的“品牌-6 位随机十六进制值”作为临时设备 ID。后续得知型号时保留已交付的稳定 ID，不因改展示名而重建用户映射。

图稿还原按键区域的形状、比例和排列，不绘制光影、纹理与品牌 Logo；软件 Logo 换成简单字母。侧键在同一 SVG 旁用扁平矩形底板示意，按实际高度排列，不复刻机身厚度或坡度。方向环和双向摇杆按真实可按方向拆分热区，指示灯、定位凸点不建输入。

每个可配置输入建立稳定的 `ak:input id`、对应 `data-ak-key`、精确 `data-ak-region` 路径与根画布坐标锚点。草稿采用[图稿草稿格式](../.agents/skills/axonkey-device-svg/references/draft-format.md)：标为 `draft` / `binding="pending"`，省略未知 identity、report、source、usage 和语音能力，不借用其他型号值。

在仓库根目录验证草稿，替换为实际文件名：

```sh
python -X utf8 .agents/skills/axonkey-device-svg/scripts/validate_draft.py docs/device-drafts/tcl-rc802a.svg
```

验证器只检查制作结构与引用，不证明外观、热区几何或硬件协议正确。[TCL RC802A 交接记录](device-drafts/tcl-rc802a.md)提供了输入清单、完整联合匹配条件和未确定项的示例。

### 2. 用通用模板检查热区

使用 [device-hotzones.html](device-drafts/device-hotzones.html?svg=tcl-rc802a.svg)，不要为每个设备复制图稿到独立 Demo。可双击 HTML 后“打开 SVG”、拖入 SVG，或“扫描目录”选择包含图稿的目录，再从列表切换文件。

需要相对路径自动加载时，在仓库根目录启动静态服务：

```sh
python -m http.server 8766 --bind 127.0.0.1
```

打开 `http://127.0.0.1:8766/docs/device-drafts/device-hotzones.html?svg=tcl-rc802a.svg`。`svg` 相对于 HTML 所在目录解析；例如测试正式 RC003 时改为 `?svg=../../public/device-descriptors/rc003.svg`。HTTP 服务提供目录列表时，页面还会自动列出模板同目录的 SVG；双击文件模式下用文件或目录选择器加载。

- 打开“显示热区”，核对轮廓贴合键帽、方向扇区和摇杆分区，逐一检查中心、边缘、间隙和交界；装饰区域不能命中。
- 点击图形与右侧列表，核对选中项一致；蓝色表示选中，按住时为绿色，松开恢复。用 Enter / Space 操作，Esc 清除选中。
- 检查正面与侧面输入各出现一次，锚点位于对应热区内。修改 SVG 后重新加载，模板会读取同一文件中的实际区域路径。

正式 SVG 的 `viewBox` 从 `0 0` 开始。热区优先直接写根坐标，`data-ak-regions` 父组不放 `transform`；如需变换，写在 region 的 `path` 自身，锚点仍为根坐标。当前测试页能累计父级变换，正式索引生成器只提取 path 自身的变换，不能仅凭测试页位置正确就认定正式渲染正确。

测试页不监听设备；这里的绿色按住反馈由鼠标、触摸或键盘模拟。图稿通过后仍留在 `docs/device-drafts/`，无需更改应用代码。

### 3. 采集真实身份、报告与能力

拿到草稿 SVG 后，可通过桌面应用设备页的**「适配新设备」采集工作台**，或让 Agent 按 [axonkey-device-capture skill](../.agents/skills/axonkey-device-capture/SKILL.md) 调用 `axonkey-cli capture`（详见 [CLI 文档](CLI.md#新设备输入采集capture)）引导完成硬件采样与编译：

1. **安全识别与拦截挂载**：枚举候选 HID / 蓝牙节点及 BLE `0x180A` GATT 特征，自动排除 Quarbor 虚拟输出与内置主控设备，拦截鼠标和唯一物理键盘误绑；Windows 下对需要底层拦截的遥控器或副键盘一键挂载 Quarbor 驱动，并在测试结束或中途退出时支持一键恢复系统原驱动。
2. **逐键采样与实时试按**：沿用草稿的稳定输入 ID，自动建立空闲基线、隔离陀螺仪/语音等持续高频流式 Report ID（如 `0x6F`、`0xEC`），记录每次按下与松开的完整原始十六进制报文（写入 `<ak:hid-capture version="1" .../>`）并检测双键同码冲突；编译后可在工作台内直接用 `DescriptorEngine` 实时试按点亮 SVG 热区验证。

人工核对与特殊协议补充仍需满足以下要求：样本覆盖按下、释放、中立、组合、长按/重复、轴或摇杆边界，以及断连时的状态释放（退出采集会话或关闭管道前必须发送 `ResetInput` 清空按下状态）。

身份规则保留所有 AND/OR 条件，并验证能命中目标和排除相近型号。运行时已支持通过 `ak:match` 的 `information-required="true"`、`model-contains`（`0x2A24`）、`manufacturer-contains`（`0x2A29`）与 `software-contains`（`0x2A28`）执行联合 GATT 匹配（例如已正式接入的 TCL RC802A / RC902N / RC902V）；草稿阶段的 `ak:pending-identity` 仅作待接入记录，不能当作可执行规则。

按 [v1 协议](DEVICE_DESCRIPTOR_SVG.md)补全 `ak:identity`、`ak:reports`、每个输入的 source、原始转发策略及已验证的平台要求。只有确实存在旧配置时才填写 `legacy-key`；没有旧配置的新设备直接使用稳定 ID。

麦克风图标只表示有一个按键。语音须另采集触发、控制与音频报告，确认格式、分片、采样率和平台链路后才声明 `ak:voice`。标准报告使用通用引擎现有编码；确需新厂商解码时扩展共享编码或内置白名单 engine，并用真实样本测试，不新建型号专用按键表或回退到相似设备。平台传输、权限、驱动和音频输出仍由应用实现。

### 4. 本机热加载试用与转为内置描述符

完成采样并编译出通过校验的正式 `axonkey.device/1` SVG 后，有两条使用路径：

- **本机自定义热加载（无需改代码）**：通过桌面端「适配新设备」4 步 Studio 一键保存启用（调用 `install_local_custom_device` 写入 `app_data_dir()/custom-devices/`、触发 `ScanSync` 同步重扫并直接调用 `put_device_instance(quarborTarget)` 绑定），或手动将通过校验的非草稿 SVG 放入 `custom-devices/`，后端 `descriptor_registry.rs` 会立即校验并热加载（优先级：**本机自定义 > 云端同步 > 内置兜底**）；后续可在设备首页「本机自定义型号」区随时「重新适配」（`read_local_custom_device_svg`）或「删除型号」（`delete_local_custom_device`）。也可上传至云端控制台供其他客户端动态同步（缓存于 `cloud-device-descriptors.json`）。
- **合入仓库成为内置支持包**：把完整 v1 描述符移入 `public/device-descriptors/<name>.svg`，清除草稿状态与待接入记录，并完成以下双端登记：

| 入口 | 新型号需要做的事 |
| --- | --- |
| `src-tauri/src/devices/descriptor_registry.rs` | 在 `KINDS`、`bundled_descriptor_for_kind` 及 `include_str!` 加载入口注册，使通用引擎内置读取该 SVG |
| `src/devices/<model>/` | 参考 [RC-313 定义](../src/devices/rc-313-remote/definition.ts)与[视图](../src/devices/rc-313-remote/view.ts)，通过 `createDescriptorView('<SVG 文件名，不含扩展名>')` 取得图形、输入与热区，提供薄的支持包定义和公开出口 |
| `src/devices/types.ts`、`src/devices/integration/model.ts` | 增加 `BuiltinDeviceKind`，把支持包加入 `supportPackages`；实例 `kind`、SVG 内 device ID 和文件名职责不同，明确对应关系 |
| `src-tauri/src/input_service/managed/` 与对应平台入口 | 核对发现、身份细分、绑定、驱动/权限、打开设备、报告传入通用引擎及输出链路；已有路径可覆盖时直接复用 |

前端旧型号级 `registry.ts` / `pages.ts` 用于历史配置与设置页，不是所有新实例型号都要添加的新注册入口。只有对应能力确实需要时才扩展，避免把设备接入重新做成一套专用页面。

运行生成命令，再让支持包引用生成结果：

```sh
npm run generate:devices
node scripts/generate-device-descriptors.mjs --check
```

生成器扫描正式目录中的 SVG，输出 `src/devices/generatedDescriptors.ts`；不要手改生成文件，也不要维护第二份 TS 热区或 HID 值表。生成成功只证明前端索引可生成，还必须用 Rust 解析器和真实报告测试完整定义。图形复用 `RemoteControl`，映射复用 `WorkflowAxonkey`，按上文布局规则选择多泳道或单泳道。

### 5. 回归与实机验收

为新描述符补实际解析/报告回归：身份正反例、每个输入的按下/释放、组合及多 report 状态互不误清、阈值和无效包；有厂商状态或音频时覆盖其真实样本。扩展现有内置设备测试的预期清单或数量，不能因新增型号而删掉已有覆盖。常规命令见下方[验证命令](#验证命令)。

- 从发现到绑定、启用、图上选键、保存/恢复配置、实际 report 触发、动作输出逐项验收。热区测试页只能验收图形，不能代替应用内真实输入反馈。
- 验证同型号双实例输入和配置隔离、身份冲突、重复绑定、断开重连、重启、权限/驱动失败、停用、延迟动作取消和退出清理。
- 验证已配对离线列表、取消配对和查询失败；无型号身份的配对记录不能按名字冒充已支持设备，离线也不能被暂停状态掩盖。
- 在最小与常用窗口尺寸检查选键、拖入、排序、编辑、删除、长内容滚动和触发方式切换后的独立保存。
- 按目标系统分别记录驱动、权限、独占、原始转发与语音实测结果；macOS 通过不能代替 Windows 验收。尚未支持或尚未实测的能力如实注明。

保留同名交接记录，在头部标注已转正及正式 SVG 地址，并更新测试结果和剩余事项（例如 [TCL RC802A 交接记录](device-drafts/tcl-rc802a.md) 与 [RC802A 音频说明](../src-tauri/src/devices/tcl_rc802a/README.md)）。

## 验证命令

以下常规检查在仓库根目录运行；标注硬件的命令针对现有蓝牙手柄或 RC003，新型号另用自身的协议样本与实机测试验收。

```sh
npm run generate:devices
node scripts/generate-device-descriptors.mjs --check
node --test test/remote-control-descriptors.test.mjs test/remote-control.test.mjs test/device-profiles.test.mjs test/device-mapping.test.mjs test/managed-device-discovery.test.mjs
npm run build
cargo test --manifest-path src-tauri/Cargo.toml --lib devices
cargo test --manifest-path src-tauri/Cargo.toml --lib input_service
# 接上并唤醒 045e:02e0 蓝牙手柄；以下使用临时空映射，不注入动作。
cargo test --manifest-path src-tauri/Cargo.toml --lib connected_controller_exclusive_read -- --ignored --nocapture
cargo test --manifest-path src-tauri/Cargo.toml --lib connected_controller_binding_lifecycle -- --ignored --nocapture
# 已配对设备可保持休眠；只读取配对列表，不连接或注入动作。
cargo test --manifest-path src-tauri/Cargo.toml --lib paired_devices_in_native_snapshot -- --ignored --nocapture
# 连接 RC003 检查原生句柄交接与暂停/恢复（先退出其他正在监听的 Axonkey）。
cargo test --manifest-path src-tauri/Cargo.toml --lib connected_remote_legacy_handoff -- --ignored --nocapture
```
