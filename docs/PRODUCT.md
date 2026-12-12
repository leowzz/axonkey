# Axonkey Product Scope

## Purpose

Axonkey is a local-first device-mapping and voice-input tool for Windows and macOS. It turns supported remotes, keypads, game controllers, mobile devices (over LAN), and system mouse inputs into shortcut, prompt, and workflow controllers. Built-in support covers 16 SVG device descriptors plus system mouse, and users can also load cloud-synced descriptors or capture and hot-load custom local devices.

## Current features

- **Multi-device instance management**: Discover online HID and paired Bluetooth devices and keep each physical device's binding, profiles, audio gain, and runtime state separate.
- **Selective input capture**: Keep ordinary keyboard input outside device mappings; device reports are matched to the bound device instance.
- **Rich device support**: Supports Bluetooth remotes (RC003, CMIOT-A15, XM-BT-29, RC-313, OBE-RCU-R5, TCL RC802A/902N/902V, Sony RMF-TX800C, Hisense RCF3B65, Phicomm DB1-R, OnePlus RC-001A), USB Raw HID keypads (Kivo K18 Lite, G17 Touch), Xbox Bluetooth controller, Axonkey Mobile (`axonkey.mobile/1` over LAN TLS WebSocket), and system mouse.
- **Custom device capture & local hot-loading**: Built-in "Adapt New Device" workbench and `axonkey-cli capture` enumerate candidate HID/GATT devices, safely manage Windows Quarbor driver attach/detach, capture per-key raw reports, compile `axonkey.device/1` descriptors, and hot-load custom devices from `app_data_dir()/custom-devices/`.
- **System mouse shortcuts**: Configure mouse buttons, scrolling, and top/left/right screen-edge actions across multi-monitor setups.
- **Independent triggers and profiles**: Configure click, double-click, and long-press actions independently, manage multiple profiles per device, switch profiles via shared `switchProfile` keys, and automatically switch profiles per foreground application (`appProfileSwitching`).
- **Comprehensive behavior model**: Map inputs to keys, shortcuts, media controls, mouse buttons/wheel/cursor movement, pasted text (`paste`), Unicode text typing (`typeText`), clipboard copy (`copyText`), file/folder/app/website opening (`openPath`, `openApp`, `openWebsite`), background shell commands (`runCommand`), HTTP requests (`httpRequest`), delays, profile switching, quick overlays, clipboard history overlays, preserve-original, or disable.
- **Quick interaction & clipboard overlays**: Non-activating top-most HUD overlays for one-shot quick-profile execution (`quickOverlay`, including Prompt Mode and dedicated `QuickOverlayConfigurator`) and in-memory MRU clipboard history selection (`clipboardOverlay` / `ClipboardHud`).
- **Behavior library & cloud device presets**: Built-in categorized behavior library (`内置 | 推荐 | 社区 | 我的`), personal saved sequences, optional community sharing (with strict safety boundaries excluding `runCommand`/`httpRequest`/`quickOverlay`/`clipboardOverlay`), and cloud/bundled device preset profiles materialized as local copies.
- **Voice forwarding**: Forward voice from supported remotes to `Quarbor Virtual Microphone` on Windows and `MiRemoteV 2ch` on macOS, with per-instance gain (-30 dB to +30 dB) and live audio testing/diagnostics.
- **Local-first unified storage & optional cloud sync**: All local features work without an account or network. Desktop settings and configs are persisted in `app_data_dir()` (`app-config.json`, `device-instances.json`, `custom-devices/`, `usage.sqlite3`, `relay-session.json`). Users may optionally sign in to Relay for manual/automatic cloud sync and cross-device restore, or export/import JSON backups (v2/v3) and sequence text (`axonkey/1`, `axonkey/2`).
- **Agent CLI**: `axonkey-cli` lets AI agents and terminal scripts inspect capabilities/keymaps/devices, dry-run and apply mappings/profiles/presets, and drive new-device capture.
- **Background lifecycle & updates**: Apply edits immediately without reboot; keep running in the Windows notification area or macOS menu bar when closed; check major-version-isolated updates in Settings -> About.

## Defaults

New device instances start with a blank default profile (or an optional materialized preset when selected during setup). Imported or migrated configurations retain their saved mappings. System mouse inputs preserve their original behavior until a mapping is configured. Cloud sync is opt-in and disabled by default even after sign-in.

## Usability rules

- The home page shows added and discovered devices, connection state, battery when available, and the active profile. Each device workspace provides visual SVG input editing, profile management, and its own runtime status.
- Editing a mapping uses the visual workflow lanes and the always-visible categorized behavior library (defaulting to the complete local "内置" tab). Invalid custom shortcuts or malformed command/HTTP parameters cannot be saved.
- Missing devices, missing platform drivers, and missing macOS permissions surface distinct messages and remedies.
- A mapping failure, disconnect, or mode switch must not leave a replacement modifier or held key stuck down.
- Closing the main window keeps mappings active; disabling custom mappings or quitting the application releases input capture.

## Outside the supported scope

- Ordinary full-size system keyboard remapping.
- Linux desktop support.
- Public community sharing of arbitrary shell commands, HTTP requests, or overlay triggers (strictly restricted to local config, CLI, backup, and private personal cloud sync).
- Executing untrusted scripts inside device descriptor SVGs (descriptors are declarative data referencing only allowlisted built-in engines).
