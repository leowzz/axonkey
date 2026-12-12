# Architecture

[交互式 3D 架构图](architecture-3d.html)（下载后用浏览器打开，基于 v1.9.27 的源码快照）。Three.js 已内嵌，可离线使用。仅在更新内嵌库时，安装仓库依赖后执行 `npm install --prefix .build/axonkey-3d --no-save --ignore-scripts three@0.180.0` 和 `node scripts/bundle-architecture-three.mjs`；图的内容和交互直接编辑 HTML 中的第二个脚本。

See the [architecture decision records](adr/README.md) for the trade-offs behind
long-lived design choices.

Axonkey uses device integrations to manage 16 bundled SVG device models (plus cloud-synced and local `custom-devices/` descriptors) and independent physical-device instances. See [device integration](DEVICE_INTEGRATION.md) for discovery, binding, and runtime contracts, and [device directory](DEVICE_DIRECTORY.md) for the full module map. The detailed input and voice paths below use the RC003 integration as a concrete example.

内置与动态扩展设备描述实现见 [SVG 设备描述协议](DEVICE_DESCRIPTOR_SVG.md)（`axonkey.device/1`）。SVG 描述设备类型、报告布局和能力；实例绑定、平台权限、驱动句柄、用户映射及语音后端仍由应用管理。

手机端已通过 [Mobile Host](../src-tauri/src/mobile_host/mod.rs) 接入，见 [手机协议 v1](MOBILE_PROTOCOL_V1.md)（`axonkey.mobile/1`）。统一输入源抽象仍是 [设计提案](adr/0003-transport-independent-device-input.md)；下面以 RC003 为例说明核心输入与语音链路，并补充其余平台子系统。

```text
Windows
  RC003 BTHLEDEVICE parent
    -> QuarborUniversalKeyboardDriver per-device binding
    -> duplex per-instance Universal v1 pipe (Tokio + prost)
    -> exact VID/PID device selection
    -> bundled SVG descriptor + shared report/state engine
    -> mapping snapshot, gesture state and shared held-key counts
    -> driver-supported standard keys -> keysend -> independent synthetic HID output
    -> media / unsupported keys and connected chords -> SendInput virtual keys
    -> SendInput cursor movement, mouse clicks, wheel and Unicode text
    -> validated application / website system launches

  RC003 ATVV voice service
    -> Windows Bluetooth GATT control and audio notifications
    -> Rust frame accumulator and 16 kHz IMA ADPCM decoder
    -> PCM mixing/resampling and IOCTL injection into Quarbor Virtual Microphone
    -> Quarbor Virtual Microphone selected by the consuming application

macOS
  RC003 HID interfaces
    -> IOHIDManager exact VID/PID matching
    -> bundled SVG descriptor + shared report decoder
    -> exclusive capture, or CGEventTap suppression fallback
    -> mapping snapshot and gesture state
    -> CoreGraphics keyboard/unicode events or AppKit system-key events

  RC003 ATVV voice service
    -> CoreBluetooth control and audio notifications
    -> Rust frame accumulator and 16 kHz IMA ADPCM decoder
    -> AVAudioEngine bound to MiRemoteV 2ch output
    -> MiRemoteV 2ch input selected by the consuming application
```

The device manager discovers each physical instance—including Bluetooth LE remotes (resolved via Bluetooth address to the matching `BTHLEDEVICE\` Quarbor node) and Windows USB HID Quarbor-bound devices (`HID\` / `USB\` driver nodes merged into `Discovered` with a stable `usb_driver_device_id` and verified `quarbor_target` per binding)—and starts one pipe client per bound instance. Other keyboards do not enter Axonkey's event loop and therefore cannot be suppressed by an Axonkey mapping. Descriptor hot-reloads (such as installing or deleting a local custom SVG) use a monotonic `ScanSync` counter (`requested` / `completed` with a `Condvar`) inside `DeviceManager::refresh_descriptors_and_wait`, ensuring synchronous rescan completion without stale wakeups or shutdown lost-wakeups.

The Windows Universal client is implemented in Rust. `protox` and `prost-build` generate
types from the vendor schema without protoc; Tokio handles the duplex pipe,
and the `windows` crate is used only for native system input/output APIs. The
BTHLEDEVICE source has a passive vendor descriptor, so RC003 physical reports
are decoded directly from their Report ID and little-endian usage slots.
Driver-supported standard remote keyboard actions use semantic keysend commands
with correlated Result responses. Unmapped/disabled inputs forward their
original keyboard usages. Media/volume keys and unsupported output usages use
SendInput virtual keys.
Chords containing virtual keys and other chords sharing those keys use the same virtual backend.
Down edges remember the selected backend; cancellation, capture failures and shutdown release virtual keys too.
All remote behavior types enter the scheduler, including delayed sequences,
wheel holds and explicit disabled actions. An unconfigured single click still forwards the
original key when only double/long press is mapped. Cursor movement, mouse clicks, wheel and
Unicode text use SendInput; application/website actions use validated system launches.
Independent system mouse mappings keep their SendInput backend.
The driver blocks physical input and releases its injected state on disconnect.
See [the Universal input design](quarbor-v3-read.md) for framing, recovery and validation.

On macOS, the input service starts in non-exclusive monitor mode. When custom
mappings are enabled and both Input Monitoring and Accessibility permissions
are available, it first requests exclusive device access. If exclusive access
is unavailable, it keeps a monitored device open and arms a short-lived
CGEventTap match from each RC003 HID edge. Only the corresponding native event
is suppressed; generated Axonkey events carry a private marker and bypass the
filter. This keeps native remote behavior intact before permissions are granted or after
they are revoked. Back and Volume +/- are device-specific raw usages on
macOS, so they enter the same mapping and gesture state machine as the other ten
buttons. Their preserve-original behavior emits Delete or AppKit system-volume
events with the remote's native repeat timing.

Settings are immutable snapshots from the input thread's perspective. The UI
saves a normalized copy and swaps the service snapshot; no process restart or
system reboot is involved in a mapping edit. On macOS, changing the master
enabled state restarts only the IOHIDManager session so it can enter or leave
capture mode safely.

Installing or removing Quarbor requires administrator access. Normal Axonkey execution uses the current user's privileges. Quitting Axonkey closes the Quarbor pipe client and releases mapped outputs.

The macOS backend is compiled from `native/macos_input.m` and
`native/devices/xiaomi_remote/macos_audio.m` and links only Apple system frameworks. Input Monitoring
authorizes raw HID reports; Accessibility authorizes event filtering and
generated keyboard events; the Bluetooth usage description covers the separate
ATVV voice connection. macOS needs no input driver. Its optional virtual audio
driver is a pinned BlackHole derivative built and packaged by Axonkey as
`MiRemoteV2ch.driver`.

`AudioServiceManager` is the application-facing audio module on both platforms.
It owns one `AudioService` per RC003 instance, keyed by `instanceId`; each
service owns its Bluetooth session, frame accumulation, ADPCM decoder, gain,
PCM queue and diagnostics. Rust owns frame accumulation, ADPCM decoding, gain,
and audio diagnostics. On Windows, each RC003 service uses Windows Bluetooth GATT
APIs with the selector filtered by its bound Bluetooth address. RC003 and A15
PCM sources feed the shared mixer and resampler, which writes directly to the
fixed Quarbor Virtual Microphone through IOCTLs. On macOS, each
service owns an Objective-C adapter that hides CoreBluetooth,
ATVV session control, AVAudioEngine device binding, reconnect timeouts and
sleep-safe audio-engine lifetime. The macOS service prepares Core Audio output
when RC003 voice capabilities are confirmed and reuses the configured engine
between presses. After five idle seconds it pauses IO while retaining the graph;
disconnect and shutdown release the output. A bounded single-producer,
single-consumer PCM ring feeds an AVAudioSourceNode, with a 30 ms prebuffer and
2 ms fades at underruns. The render callback performs no allocation, logging,
or blocking synchronization; the main queue collects rendered-sample counters.

The legacy setup page and the Windows CMIOT A15 recorder retain a compatibility
audio service. Their commands omit `instanceId`; RC003 instance settings and
calibration commands include it and are routed to that instance's service.

Long presses can still exhibit approximately 1.8–2 seconds of cumulative delay
and missing speech at release on RC003 firmware 2671. The investigation is
paused; see [measurements, limitations, and shelved experiments](RC003_AUDIO_LATENCY.md).
The experimental background queue and post-stop packet handling are not part of
the current implementation and must not be described as confirmed fixes.

The first-run guide does not install or probe the Windows input driver. After an RC003 instance is added, its workspace resolves the matching Quarbor node and invokes `--install <instanceId>` for that device only. Runtime status is read from that same node and is shown in the instance settings panel; a missing driver opens the per-device install dialog. The installer owns package staging and restoration, while the UI uses its `rebootRequired` result and accepts exit code 3010 as success requiring a reboot.
The Windows audio package bundles the original Quarbor Virtual Microphone installer,
INF, SYS, catalog and license. Driver management invokes `--status`, `--install`
and `--uninstall`, reading the `--output` JSON file for the operation result,
device presence, warnings and reboot requirement. The installer requests elevation
when needed. Device presence includes hidden devices and does not imply readiness;
the running audio service separately checks its control connection and capture state.
Platform resources remain split between `tauri.windows.conf.json` and
`tauri.macos.conf.json`. macOS builds generate signed install/uninstall PKGs
from the pinned source before Tauri embeds them; the app invokes the macOS
Installer engine with explicit administrator authorization and refreshes the
audio service afterward.

## Codebase Module Architecture

### Frontend (`src/`)

- **Application Shell & Controllers (`src/app/`)**:
  - `AppController.tsx`: top-level desktop shell coordinator composing the continuous two-column frame (`AppSidebar` + right-hand `.app-main` workspace), page navigation, and lifecycle wiring.
  - `AppSidebar.tsx` & `ContextBar.tsx`: collapsible left sidebar (overview, direct device switching with live status dots, `+` new-device studio entry, AI/CLI config, cloud sync, settings, about, Light/Dark/System theme cycler, and global power pill) paired with the top workspace context bar.
  - `AppModals.tsx` & `MouseMappingWorkspace.tsx`: isolated modal orchestration and dedicated system-mouse mapping workspace.
  - Domain hooks: `useCliDispatcher.ts` (CLI IPC command dispatch), `useSystemAndDrivers.ts` (platform permissions, Quarbor input/audio driver probes & actions), `useMouseProfiles.ts` (system mouse profiles, editor preferences, and theme state), and `useAppBackup.ts` (v2/v3 export, import preview, and legacy migration).
- **Modular CSS & Theme System (`src/styles/` & `src/theme.ts`)**:
  - `src/styles.css` delegates to `src/styles/index.css`, which declares an explicit cascade layer order: `@layer reset, tokens, base, shell, components, pages, vibrancy;`.
  - Split stylesheets (`tokens.css`, `themes.css`, `base.css`, `shell.css`, `components.css`, `home.css`, `mapping.css`, `workflow.css`, `settings.css`, `overlays.css`, `vibrancy.css`, plus `capture.css`) eliminate selector specificity conflicts across pages.
  - `src/theme.ts` manages `light` / `dark` / `system` preferences (`axonkey.theme.v1`), `prefers-color-scheme` subscriptions, `data-theme` / `color-scheme` synchronization, and token-level macOS native Vibrancy adaptation (`vibrancy.css`).
- **Behavior Dialogs (`src/components/behavior-dialogs/`)**:
  - `BehaviorEditDialog.tsx`, `QuickOverlayFields.tsx`, `ClipboardOverlayFields.tsx`, `SequencePasteDialog.tsx`, `TextInputPresetDialog.tsx`, `httpHeaders.ts`, and `shared.ts` modularize action creation and editing across workflow and legacy editors.
- **Device Integration & Workspace (`src/devices/integration/`)**:
  - `DeviceHub.tsx` is decomposed into focused subcomponents: `DeviceCard.tsx`, `DeviceDiscoverySection.tsx`, `DeviceInfoPanel.tsx`, `DiscoveryHelpDialog.tsx`, `IntegrationControls.tsx`, `IntegrationDialog.tsx`, `TroubleshootModalDialog.tsx`, `ConnectionTroubleshootPage.tsx`, and `ModelMarkdown.tsx`.
  - `InstanceWorkspace.tsx` is backed by `useDeviceInstances.ts`, `useInstanceMappingState.ts`, `useVoiceAmplitude.ts`, `railOverview.ts`, `applicationProfiles.ts`, `instanceProfiles.ts`, `instanceCli.ts`, and `model.ts`.
- **4-Step New-Device Capture Studio (`src/devices/capture/`)**:
  - `DeviceCaptureWorkbench.tsx` orchestrates the 4-step studio (`1. 发现与接入` → `2. 外观与键位` → `3. 学习按键` → `4. 试按并启用`) using `CaptureDeviceList.tsx`, `CaptureSafetyBanner.tsx` (also mounted in `DeviceHub` as a persistent Windows driver-recovery safety net), `CaptureSafetyConfirmDialog.tsx`, `CaptureTemplateBuilder.tsx`, `CaptureLearnPanel.tsx`, `CaptureSvgStage.tsx`, `CaptureVerifyAndInstallPanel.tsx`, `model.ts`, and `templates.ts` (5 built-in SVG template families, dynamic press-to-add key specs, and safe built-in cloning).

### Rust Backend (`src-tauri/src/`)

- **Streamlined Entry (`src-tauri/src/lib.rs`)**: wires Tauri plugins (`log`, `single_instance`, `dialog`, `clipboard_manager`, `updater`, `autostart`), managed state initialization, and `tauri::generate_handler![]` registration without embedding business logic.
- **Modular Tauri Commands (`src-tauri/src/commands/`)**:
  - `mod.rs`: command module index.
  - `devices.rs`: device snapshot enrichment, `put_device_instance` (including verified `quarborTarget` persistence), `remove_device_instance`, `reorder_device_instances`, `update_input_settings`, cloud descriptor sync, and local custom descriptor lifecycle (`install_local_custom_device`, `delete_local_custom_device`, `read_local_custom_device_svg`, `list_local_custom_devices`, `open_local_custom_devices_dir`).
  - `capture.rs`: capture workbench lifecycle (`capture_set_workbench_active`), candidate & bound-driver discovery (`capture_list_candidates`, `capture_list_bound_drivers`), Quarbor attach/detach (`capture_attach_driver`, `capture_detach_driver`), draft parsing, live session control (`capture_start_session`, `capture_stop_session`, `capture_arm_key`, `capture_set_live_preview_svg`), compilation, and export.
  - `driver.rs`: per-instance Quarbor driver resolution, installation, unbinding, batch cleanup, and legacy audio driver migration.
  - `audio.rs`: Windows/macOS virtual microphone probing, service restart, signal monitor window/export, gain, and stretch compensation.
  - `system.rs`: platform detection, macOS permission helper & probes, log directory opening, external URL/page launching, and app restart.
- **Window & Process Lifecycle (`src-tauri/src/window_lifecycle.rs`)**: centralizes main window creation/focusing, system tray/menu bar integration, autostart argument handling, macOS permission helper window mode, CLI headless window recycling (`schedule_cli_window_recycle`), Windows interactive desktop checks, and orderly `shutdown_device_services`.

## Additional Core Subsystems

### Unified Native Storage (`app_data_dir`)

Desktop persistence is consolidated in Tauri's `app_data_dir` rather than relying on WebView `localStorage` (see [ADR 0005](adr/0005-native-app-config-storage.md)):

- `app-config.json` (`src-tauri/src/app_storage.rs`, `src/appStorage.ts`): unified key-value snapshot for system mouse profiles, global settings, saved behavior sequences, cloud sync metadata, and UI preferences; written atomically via `.tmp` + `sync_all` + `.bak` with `0600` permissions on Unix.
- `device-instances.json`: managed device instances, physical bindings, per-instance profiles (including `quick` / `promptMode` profiles and per-application bindings), audio gain, and OLED display settings.
- `custom-devices/`: locally captured and validated `axonkey.device/1` `.svg` descriptors (and optional `.md` notes), hot-loaded with highest priority over cloud and bundled descriptors (`src-tauri/src/devices/descriptor_registry.rs`).
- `cloud-device-descriptors.json`: persisted cloud-synced SVG descriptors.
- `relay-session.json` (`src-tauri/src/relay.rs`): Relay refresh token and account metadata (access token stays in memory only).
- `usage.sqlite3` (`src-tauri/src/library_usage.rs`): local behavior-library usage telemetry queue and audio session duration log.

### Overlay Windows & Quick Mode

Axonkey hosts pre-warmed, non-activating top-most overlay windows that never steal focus from the foreground application:

- **Quick Interaction Overlay & Configurator** (`src-tauri/src/quick_overlay.rs`, `src-tauri/src/input_service/quick_mode.rs`, `src/components/QuickOverlay.tsx`, `src/components/QuickOverlayConfigurator.tsx`): one-shot modal profile execution (see [ADR 0004](adr/0004-quick-interaction-overlay-profiles.md)). Both the runtime overlay and the standalone configurator compute layouts (`panel`, `matrix`, `controller`, `mouse`) via `buildQuickOverlayView()` in `src/components/quickOverlayModel.ts` and share `QuickOverlaySurface.tsx`; the configurator edits only `TriggerBehaviors.click` while preserving double-click/long-press data.
- **Clipboard History HUD** (`src-tauri/src/clipboard_history.rs`, `src/components/ClipboardHud.tsx`): reuses the `quick-overlay` non-activating native window (`420×460`) for in-memory MRU clipboard history browsing and password-manager-filtered paste/copy (see [ADR 0008](adr/0008-clipboard-history-quick-overlay.md)).
- **Profile Switch & Recording Overlays** (`src-tauri/src/profile_switch_overlay.rs`, `src-tauri/src/recording_overlay.rs`): transient HUD indicators for profile switches and active voice recording.

### New-Device Capture Engine & Local Custom Descriptors

`src-tauri/src/device_capture/{mod,candidates,session,compiler}.rs`, `src-tauri/src/commands/capture.rs`, and `src/devices/capture/` implement candidate HID/PnP/GATT enumeration, 3-tier safety classification (`safe` / `caution` / `blocked`), Windows Quarbor attach/detach with safe UAC prompts, keep-alive rollback, and persistent recovery banners, idle-baseline & high-frequency stream noise isolation (filtering gyro/voice streams), raw press/release sampling, collision detection, `axonkey.device/1` compilation, and synchronous hot-reload into `descriptor_registry.rs` (`ScanSync` rescan via `install_local_custom_device`). The same Rust engine powers both the desktop 4-step "Adapt New Device" Studio and `axonkey-cli capture`.

### Agent CLI IPC (`cli_ipc` & `axonkey-cli`)

`src-tauri/src/bin/axonkey-cli.rs` communicates with the running desktop app over local IPC (`src-tauri/src/cli_ipc.rs`), launching a background instance on demand when the app is closed. The UI owns config validation, persistence, and native snapshot application; `axonkey-cli capture` runs directly in the CLI process without requiring the desktop UI.

### Relay Cloud Sync, Presets & Library Usage

`src-tauri/src/relay.rs` and `src/cloud/` connect to Relay (`https://relay.wleo.cn/api`) for optional account auth (Cap HashWX + email/SMS OTP), manual/auto config sync, cloud behavior library & community sharing (with strict filtering against `runCommand`/`httpRequest`/`quickOverlay`/`clipboardOverlay`), and cloud device preset profiles materialized as independent local copies (see [ADR 0006](adr/0006-cloud-device-preset-profiles.md), [ADR 0007](adr/0007-command-http-clipboard-behaviors-and-library-ia.md), and [Cloud Sync](CLOUD_SYNC.md)).
