# 0009. Axonkey Mobile 按 Profile 独立保存组件布局（`Profile.mobileDeck`）

状态：`accepted`

## 背景

此前 Axonkey Mobile 的页面与组件布局仅全局保存在单文件 `mobile-host/mobile-deck.json` 中，而桌面端设备的 Profile（`devices.json`、单配置导出 `axonkey-mapping`、全量备份 `axonkey-backup` 与云同步）只保存 `behaviors`（按键 ID 到触发动作的映射）。

这导致两个实际问题：

1. **配置导出/备份/云同步不带组件布局**：导出的 `axonkey-profile-*.json` 里只有随机生成的 `tile.*` 行为映射，恢复后既无法还原手机端排版，又因为重新创建的组件 ID 不同而使旧动态按键映射失效。
2. **多配置/按应用自动切换无法随场景切换手机面板**：为不同应用或场景创建多个 Axonkey Mobile 配置时，手机端无法随配置切换展示对应的页面和组件布局。

## 决定

将 Axonkey Mobile 的页面与组件布局升级为 **Profile 级真相源**：

1. **数据结构**：在 `managed::Profile`（Rust）与 `InstanceProfile`（TypeScript）上新增可选字段 `mobileDeck?: MobileDeckLayout`（包含 `activePageId`、`pages` 与可选的 `trackpadSplit` / `pointerSensitivity` / `scrollSensitivity`）。
2. **剥离派生丝印字段**：`mobileDeck` 仅保存布局本体，落盘、导出与云同步指纹计算时统一剥离 `actionSummary`、`hasDoubleClick`、`hasLongPress`、`voiceBindingSummary` 等由 `behaviors` 派生的字段；加载到 `DeckStore` 时由 `rehydrate_tile_metadata()` 按当前 Profile 的 `behaviors` 重算。
3. **双向同步与移动端零协议改动**：
   - 桌面切换 Profile（手动切换、按键切配置、前台应用自动切换、导入配置、套用预制）时，`MobileCoordinator` 将目标 Profile 的 `mobileDeck` 与 `behaviors` 同步到 `DeckStore`，递增 `deckRevision` 与 `inputEpoch` 并复用现有 `ServerMessage::DeckSnapshotPush` 推送给手机。
   - 手机端编辑布局（`deck.update`）或套用起步预设（`deck.apply_preset`）时，`MobileCoordinator` 在更新 `DeckStore` 后通过异步持久化通道回写 `DeviceManager::persist_mobile_profile_deck`，原子更新当前生效的 `axonkeyMobile` Profile，无需依赖前端窗口打开。
   - `mobile-host/mobile-deck.json` 退化为最近活跃布局的本地缓存与向后兼容来源。
4. **存量平滑迁移与格式兼容**：
   - 旧版本中 `mobileDeck` 缺失的 `axonkeyMobile` Profile 首次激活时保持现有 `mobile-deck.json` 布局不变，并自动将当前布局回填持久化到该 Profile，不重置用户已有排版。
   - 单配置导出（`axonkey-mapping` v2/v3）、全量备份（`axonkey-backup`）与云同步统一携带并校验可选字段 `mobileDeck`，导入不带 `mobileDeck` 的历史文件时保持兼容。

## 取舍与影响

- **优点**：每个 Mobile 配置完全自包含（布局 + 按键行为）；导出分享、全量备份、跨机云同步与前台应用自动切换均天然一致；手机端无需升级协议。
- **取舍**：`devices.json` 与导出 JSON 体积略增（每套布局约数 KB，受 8 页 / 每页 32 卡片 / 6 区块上限约束）；仅 `axonkeyMobile` 允许携带 `mobileDeck`，物理设备保持零开销。
