mod app_restart;
mod app_storage;
mod audio_service;
mod backup_files;
mod cli_ipc;
mod clipboard_history;
mod commands;
mod connection_troubleshoot;
pub mod device_capture;
mod devices;
mod driver_migration;
mod foreground;
mod input_service;
mod legacy_cleanup;
mod legacy_driver;
mod library_usage;
mod mobile_host;
mod onboarding;
mod profile_switch_overlay;
#[cfg(target_os = "windows")]
mod quarbor_installer;
mod quick_overlay;
#[cfg(any(target_os = "windows", target_os = "macos"))]
mod recording_overlay;
mod relay;
mod release_update;
mod window_lifecycle;
#[cfg(target_os = "windows")]
mod windows_driver_devices;
#[cfg(target_os = "windows")]
mod windows_runtime;
#[cfg(target_os = "windows")]
mod windows_vmic;

#[allow(unused_imports)]
use audio_service::AudioServiceManager;
pub(crate) use commands::audio::audio_targets;
#[allow(unused_imports)]
pub(crate) use commands::devices::start_device_services;
#[cfg(target_os = "windows")]
pub(crate) use commands::driver::{driver_log_path, find_driver_helper, run_driver_action};
#[allow(unused_imports)]
pub(crate) use commands::driver::{
    DriverActionResult, DriverInstallationState, LegacyAudioRemovalResult,
};
#[allow(unused_imports)]
use input_service::managed::DeviceManager;
#[allow(unused_imports)]
use input_service::mouse::MouseService;
#[allow(unused_imports)]
use input_service::InputService;
use tauri::Manager;
use tauri_plugin_log::{RotationStrategy, Target, TargetKind, TimezoneStrategy};
pub(crate) use window_lifecycle::schedule_cli_window_recycle;
use window_lifecycle::{
    args_request_autostart, ensure_cli_main_window, initialize_autostart, install_tray,
    launched_from_autostart, launched_from_cli_request, runtime_log_info, show_main_window,
    shutdown_device_services, PermissionHelperWindowState, ALLOW_EXIT, AUTOSTART_ARG,
    MAIN_WINDOW_LABEL, RUNTIME_LOG_FILE_BASENAME, RUNTIME_LOG_KEEP_FILES, RUNTIME_LOG_MAX_BYTES,
};

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "windows")]
    if let Some(exit_code) = mobile_host::windows_vhid::maybe_run_from_cli_args() {
        std::process::exit(exit_code);
    }

    #[cfg(target_os = "windows")]
    window_lifecycle::ensure_interactive_windows_desktop();

    tauri::Builder::default()
        .plugin(
            tauri_plugin_log::Builder::new()
                .targets([
                    Target::new(TargetKind::Stdout),
                    Target::new(TargetKind::LogDir {
                        file_name: Some(RUNTIME_LOG_FILE_BASENAME.into()),
                    }),
                ])
                .max_file_size(RUNTIME_LOG_MAX_BYTES)
                .rotation_strategy(RotationStrategy::KeepSome(RUNTIME_LOG_KEEP_FILES))
                .timezone_strategy(TimezoneStrategy::UseLocal)
                .level(log::LevelFilter::Info)
                .build(),
        )
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if args.iter().any(|arg| arg == cli_ipc::REQUEST_FLAG) {
                log::info!(target: "axonkey::cli", "Existing instance received a CLI request");
                ensure_cli_main_window(app);
                return;
            }
            if args_request_autostart(args) {
                log::info!(target: "axonkey::runtime", "Existing instance received an autostart launch");
                return;
            }
            log::info!(target: "axonkey::runtime", "Existing instance requested focus");
            show_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(
            tauri_plugin_updater::Builder::new()
                .default_version_comparator(|current, release| {
                    release_update::is_newer_release(&current, &release.version)
                })
                .build(),
        )
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![AUTOSTART_ARG]),
        ))
        .setup(|app| {
            library_usage::initialize(app.handle());
            input_service::text_output::initialize(app.handle().clone());
            clipboard_history::initialize(app.handle());
            let app_data_dir = resolve_app_data_dir(app.handle()).map_err(std::io::Error::other)?;
            device_capture::set_state_dir(app_data_dir.clone());
            device_capture::recover_unconfirmed_driver_attach(
                app.path().resource_dir().ok().as_deref(),
            );
            app.manage(app_storage::AppConfigStore::open(
                app_data_dir.join("app-config.json"),
            ));
            let managed_mobile_host = match mobile_host::MobileHostHandle::start(app_data_dir.clone()) {
                Ok(handle) => {
                    handle.attach_app_handle(app.handle().clone());
                    mobile_host::ManagedMobileHost::started(handle)
                }
                Err(error) => {
                    log::warn!(target: "axonkey::mobile", "Failed to start Axonkey Mobile WSS host: {error}");
                    mobile_host::ManagedMobileHost::failed(error)
                }
            };
            app.manage(managed_mobile_host);

            let default_panic_hook = std::panic::take_hook();
            std::panic::set_hook(Box::new(move |panic| {
                log::error!(target: "axonkey::panic", "Unhandled Rust panic: {panic}");
                default_panic_hook(panic);
            }));
            log::info!(
                target: "axonkey::runtime",
                "Axonkey {} starting on {} ({}), data_dir={}",
                env!("CARGO_PKG_VERSION"),
                std::env::consts::OS,
                std::env::consts::ARCH,
                app_data_dir.display(),
            );
            match runtime_log_info(app.handle()) {
                Ok(info) => log::info!(
                    target: "axonkey::runtime",
                    "Runtime log file: {} (max {} bytes, {} rotated files kept)",
                    info.current_file,
                    RUNTIME_LOG_MAX_BYTES,
                    RUNTIME_LOG_KEEP_FILES,
                ),
                Err(error) => log::warn!(target: "axonkey::runtime", "Cannot resolve runtime log path: {error}"),
            }
            if let Err(error) = initialize_autostart(app.handle()) {
                log::warn!(target: "axonkey::runtime", "Cannot initialize autostart: {error}");
            }
            if let Err(error) = cli_ipc::initialize(app.handle()) {
                log::warn!(target: "axonkey::cli", "Cannot initialize CLI bridge: {error}");
            }
            #[cfg(target_os = "macos")]
            if let Err(error) = window_lifecycle::register_cli_command() {
                log::warn!(target: "axonkey::cli", "Cannot register macOS CLI command: {error}");
            }
            #[cfg(target_os = "windows")]
            app.manage(driver_migration::MigrationState::default());
            #[cfg(target_os = "windows")]
            app.manage(legacy_cleanup::CleanupState::default());
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            recording_overlay::initialize(app.handle().clone());
            #[cfg(not(target_os = "windows"))]
            start_device_services(app.handle()).map_err(std::io::Error::other)?;
            app.manage(PermissionHelperWindowState::default());
            app.manage(profile_switch_overlay::OverlayState::default());
            #[cfg(target_os = "macos")]
            let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            quick_overlay::initialize(app.handle());
            #[cfg(not(any(target_os = "macos", windows)))]
            if let Err(error) = profile_switch_overlay::initialize(app.handle()) {
                log::warn!(target: "axonkey::profile_overlay", "Cannot initialize profile switch overlay: {error}");
            }
            app.manage(legacy_driver::LegacyProbeState::default());
            if let Err(error) = install_tray(app) {
                log::error!(target: "axonkey::runtime", "Failed to install the system tray: {error}");
                return Err(error.into());
            }
            if launched_from_cli_request() {
                log::info!(target: "axonkey::cli", "CLI launch will remain in the background");
                ensure_cli_main_window(app.handle());
            } else if launched_from_autostart() {
                log::info!(
                    target: "axonkey::runtime",
                    "Autostart launch will remain headless in the background"
                );
            } else {
                show_main_window(app.handle());
            }
            #[cfg(target_os = "windows")]
            legacy_cleanup::initialize(app.handle().clone());
            log::info!(target: "axonkey::runtime", "Axonkey startup completed");
            #[cfg(target_os = "windows")]
            windows_vmic::start();
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(target_os = "macos")]
            if window.label() == "signal-monitor" && matches!(event, tauri::WindowEvent::Destroyed) {
                if let Some(audio) = window.try_state::<AudioServiceManager>() {
                    audio.stop_signal_monitor(None);
                    if let Some(manager) = window.try_state::<DeviceManager>() {
                        for instance in manager.snapshot().store.instances {
                            audio.stop_signal_monitor(Some(&instance.id));
                        }
                    }
                }
            }
            if window.label() != MAIN_WINDOW_LABEL {
                return;
            }
            if matches!(
                event,
                tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
            ) {
                commands::capture::cleanup_capture_on_main_window_close(window.app_handle());
            }
            if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
                log::info!(
                    target: "axonkey::runtime",
                    "Closing main window to release WebView memory while keeping tray services active"
                );

                #[cfg(target_os = "macos")]
                let _ = window
                    .app_handle()
                    .set_activation_policy(tauri::ActivationPolicy::Accessory);
            }
        })
        .invoke_handler(tauri::generate_handler![
            library_usage::axonkey_record_library_additions,
            library_usage::axonkey_take_library_usage,
            library_usage::axonkey_ack_library_usage,
            relay::relay_request,
            relay::load_relay_session,
            relay::save_relay_session,
            onboarding::get_onboarding_completed,
            onboarding::complete_onboarding,
            legacy_cleanup::get_legacy_cleanup,
            legacy_cleanup::check_legacy_cleanup,
            legacy_cleanup::run_legacy_cleanup,
            driver_migration::get_driver_migration,
            driver_migration::check_driver_migration,
            driver_migration::run_driver_migration,
            release_update::check_release_update,
            profile_switch_overlay::show_profile_switch_overlay,
            profile_switch_overlay::get_profile_switch_overlay,
            profile_switch_overlay::reveal_profile_switch_overlay,
            profile_switch_overlay::hide_profile_switch_overlay,
            quick_overlay::get_quick_overlay,
            quick_overlay::reveal_quick_overlay,
            quick_overlay::dismiss_quick_overlay,
            quick_overlay::preview_quick_overlay,
            quick_overlay::trigger_quick_overlay_input,
            mobile_host::mobile_host_status,
            mobile_host::mobile_host_start_pairing,
            mobile_host::mobile_host_list_peers,
            mobile_host::mobile_host_rename_peer,
            mobile_host::mobile_host_revoke_peer,
            mobile_host::mobile_host_get_deck,
            quick_overlay::preview_clipboard_overlay,
            quick_overlay::select_clipboard_overlay_item,
            clipboard_history::clear_clipboard_history,
            app_storage::load_app_config,
            app_storage::update_app_config,
            commands::system::get_platform,
            commands::system::open_log_directory,
            commands::driver::launch_driver_action,
            commands::driver::probe_legacy_audio_driver,
            commands::driver::uninstall_legacy_audio_driver,
            commands::driver::install_device_driver,
            commands::driver::unbind_device_instance,
            commands::driver::uninstall_bound_device_drivers,
            commands::system::open_system_settings,
            commands::system::set_permission_helper_mode,
            commands::system::reveal_current_app,
            commands::system::start_current_app_drag,
            commands::system::open_external_url,
            commands::system::open_external_page,
            commands::system::request_macos_permission,
            commands::system::probe_system_state,
            commands::system::dismiss_microphone_driver_warning,
            commands::audio::probe_audio_state,
            commands::audio::probe_windows_audio_driver,
            commands::audio::restart_audio_service,
            commands::audio::get_audio_test_state,
            commands::audio::get_audio_level,
            commands::audio::set_audio_gain,
            commands::audio::set_audio_stretch_compensation,
            commands::audio::open_signal_monitor,
            commands::audio::get_signal_monitor_state,
            commands::audio::export_signal_monitor,
            commands::devices::update_input_settings,
            commands::devices::device_snapshot,
            commands::devices::sync_cloud_device_descriptors,
            commands::devices::install_local_custom_device,
            commands::devices::delete_local_custom_device,
            commands::devices::read_local_custom_device_svg,
            commands::devices::list_local_custom_devices,
            commands::devices::open_local_custom_devices_dir,
            foreground::foreground_applications,
            foreground::resolve_application_path,
            foreground::application_icons,
            commands::devices::refresh_device_information,
            commands::devices::toggle_device_recording,
            commands::system::restart_app,
            commands::devices::put_device_instance,
            commands::devices::remove_device_instance,
            commands::devices::reorder_device_instances,
            commands::devices::render_kivo_oled_preview,
            commands::devices::save_mapping_file,
            commands::devices::export_legacy_to_downloads,
            backup_files::open_backup_location,
            cli_ipc::cli_executable_path,
            cli_ipc::cli_poll_requests,
            cli_ipc::cli_write_response,
            connection_troubleshoot::diagnose_connection_issues,
            commands::capture::capture_set_workbench_active,
            commands::capture::capture_list_candidates,
            commands::capture::capture_list_bound_drivers,
            commands::capture::capture_attach_driver,
            commands::capture::capture_confirm_driver_attach,
            commands::capture::capture_detach_driver,
            commands::capture::capture_parse_draft_svg,
            commands::capture::capture_start_session,
            commands::capture::capture_stop_session,
            commands::capture::capture_arm_key,
            commands::capture::capture_set_live_preview_svg,
            commands::capture::capture_compile_svg,
            commands::capture::capture_save_export,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Axonkey")
        .run(|app, event| {
            match event {
                tauri::RunEvent::ExitRequested { api, code, .. } => {
                    if code.is_none() && !ALLOW_EXIT.load(std::sync::atomic::Ordering::Acquire) {
                        api.prevent_exit();
                    }
                }
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Reopen {
                    has_visible_windows: false,
                    ..
                } => {
                    show_main_window(app);
                }
                tauri::RunEvent::Exit => {
                    shutdown_device_services(app);
                }
                _ => {}
            }
        });
}

// tauri-build only passes `resource.lib` (which embeds the Common-Controls v6
// manifest required by `comctl32.dll` imports such as `TaskDialogIndirect`) via
// `rustc-link-arg-bins`, so Windows unit-test executables crash at load time
// with STATUS_ENTRYPOINT_NOT_FOUND (0xc0000139) unless linked here.
#[cfg(all(test, target_os = "windows"))]
#[link(name = "resource")]
extern "C" {}

const USE_PROD_DATA_DIR_ENV: &str = "AXONKEY_USE_PROD_DATA_DIR";

fn resolve_app_data_dir_from_base(
    base: std::path::PathBuf,
    is_debug: bool,
    use_prod_override: Option<&std::ffi::OsStr>,
) -> std::path::PathBuf {
    if !is_debug {
        return base;
    }
    let force_prod = use_prod_override
        .and_then(|value| value.to_str())
        .map(str::trim)
        .is_some_and(|value| matches!(value, "1" | "true" | "TRUE" | "yes" | "YES"));
    if force_prod {
        base
    } else {
        base.join("dev")
    }
}

/// Resolves the app data directory, isolating debug builds under `<app_data_dir>/dev`
/// unless `AXONKEY_USE_PROD_DATA_DIR=1` is set so development schemas never pollute release installs.
pub(crate) fn resolve_app_data_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let base = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(resolve_app_data_dir_from_base(
        base,
        cfg!(debug_assertions),
        std::env::var_os(USE_PROD_DATA_DIR_ENV).as_deref(),
    ))
}

#[cfg(test)]
mod tests {
    use crate::commands::devices::render_kivo_oled_preview;
    use crate::commands::system::rc003_connected;
    use crate::input_service::managed::Snapshot as DeviceSnapshot;
    use crate::window_lifecycle::{
        app_bundle_for_executable, args_request_autostart, is_isolated_windows_desktop,
        reveal_target_for_executable,
    };

    #[test]
    fn audio_targets_select_voice_backends_and_preserve_instance_settings() {
        let instances = super::devices::descriptor_registry::KINDS
            .iter()
            .copied()
            .chain(["unknown"])
            .map(|kind| {
                serde_json::from_value(serde_json::json!({
                    "id": kind,
                    "kind": kind,
                    "name": kind,
                    "binding": "physical-device",
                    "voiceTarget": "AA:BB:CC:DD:EE:FF",
                    "audioGainDb": 6,
                    "enabled": kind != "xmBt29",
                    "profiles": [],
                    "activeProfileId": "default"
                }))
                .unwrap()
            })
            .collect();
        let snapshot = DeviceSnapshot {
            store: super::input_service::managed::Store {
                instances,
                ..Default::default()
            },
            discovered: Vec::new(),
            runtime: Default::default(),
            error: None,
            scan_error: None,
            scanning: false,
        };
        let targets = super::audio_targets(&snapshot);
        let expected = if cfg!(windows) {
            vec![
                "rc003",
                "cmiotA15",
                "xmBt29",
                "rc313",
                "gsR30d",
                "obeRcuR5",
                "tclRc802a",
                "tclRc902n",
                "tclRc902v",
                "rmfTx800c",
            ]
        } else if cfg!(target_os = "macos") {
            vec![
                "rc003",
                "cmiotA15",
                "xmBt29",
                "rc313",
                "gsR30d",
                "obeRcuR5",
                "tclRc802a",
                "tclRc902n",
                "tclRc902v",
            ]
        } else {
            vec!["rc003", "tclRc902n", "tclRc902v"]
        };
        assert_eq!(
            targets
                .iter()
                .map(|target| target.instance_id.as_str())
                .collect::<Vec<_>>(),
            expected
        );
        for target in targets {
            let address = matches!(
                super::devices::descriptor_registry::voice_engine(&target.kind),
                Some("rc003-atvv" | "tcl-rc902v-atvv")
            )
            .then_some("AA:BB:CC:DD:EE:FF");
            assert_eq!(target.voice_target.as_deref(), address);
            assert_eq!(target.gain_db, 6);
            assert_eq!(target.enabled, target.kind != "xmBt29");
        }
    }

    #[test]
    fn audio_targets_wait_for_binding_and_rc003_address_but_keep_disabled_instances() {
        let instance =
            |id: &str, kind: &str, binding: Option<&str>, address: Option<&str>, enabled| {
                serde_json::from_value(serde_json::json!({
                    "id": id, "kind": kind, "name": id, "binding": binding,
                    "voiceTarget": address, "enabled": enabled,
                    "profiles": [], "activeProfileId": "default"
                }))
                .unwrap()
            };
        let mut snapshot = DeviceSnapshot {
            store: super::input_service::managed::Store {
                instances: vec![
                    instance("unbound", "rc003", None, Some("AA:BB:CC:DD:EE:01"), true),
                    instance("unresolved", "rc003", Some("physical-rc003"), None, true),
                    instance(
                        "disabled",
                        "rc003",
                        Some("physical-other"),
                        Some("AA:BB:CC:DD:EE:02"),
                        false,
                    ),
                    instance("pcm", "cmiotA15", Some("physical-pcm"), None, true),
                    instance("unbound-pcm", "cmiotA15", None, None, true),
                ],
                ..Default::default()
            },
            discovered: Vec::new(),
            runtime: Default::default(),
            error: None,
            scan_error: None,
            scanning: false,
        };
        let targets = super::audio_targets(&snapshot);
        let expected = if cfg!(any(windows, target_os = "macos")) {
            vec!["disabled", "pcm"]
        } else {
            vec!["disabled"]
        };
        assert_eq!(
            targets
                .iter()
                .map(|target| target.instance_id.as_str())
                .collect::<Vec<_>>(),
            expected
        );
        assert!(!targets[0].enabled);
        snapshot
            .discovered
            .push(super::input_service::managed::Discovered {
                id: "physical-rc003".into(),
                kind: "rc003".into(),
                name: "RC003".into(),
                transport: "Bluetooth".into(),
                identity_quality: "serial".into(),
                vendor_id: 0x2717,
                product_id: 0x32b8,
                connected: true,
                paired: true,
                bluetooth_address: Some("AA:BB:CC:DD:EE:03".into()),
                pairing_id: None,
                hid_instance_id: None,
                device_info: Default::default(),
            });
        let resolved = super::audio_targets(&snapshot)
            .into_iter()
            .find(|target| target.instance_id == "unresolved")
            .unwrap();
        assert_eq!(resolved.voice_target.as_deref(), Some("AA:BB:CC:DD:EE:03"));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn quarbor_commands_use_declared_windows_identities() {
        for kind in super::devices::descriptor_registry::KINDS {
            assert_eq!(
                super::commands::driver::supports_quarbor(kind),
                !super::devices::descriptor_registry::uses_vendor_usb_hid(kind),
                "{kind}"
            );
        }
        assert!(!super::commands::driver::supports_quarbor("unknown"));
    }

    #[test]
    fn recognizes_only_the_autostart_launch_argument() {
        assert!(args_request_autostart(["axonkey", "--autostart"]));
        assert!(args_request_autostart([
            "axonkey",
            "--other",
            "--autostart",
        ]));
        assert!(!args_request_autostart(["axonkey"]));
        assert!(!args_request_autostart(["axonkey", "--autostarted"]));
    }

    #[test]
    fn macos_connection_uses_bluetooth_when_hid_is_not_visible() {
        assert!(rc003_connected(false, true));
        assert!(rc003_connected(true, false));
        assert!(!rc003_connected(false, false));
    }

    #[test]
    fn finds_the_packaged_app_bundle_from_its_executable() {
        let executable = std::path::Path::new("/Applications/Axonkey.app/Contents/MacOS/axonkey");
        assert_eq!(
            app_bundle_for_executable(executable),
            Some(std::path::PathBuf::from("/Applications/Axonkey.app"))
        );
        assert_eq!(
            reveal_target_for_executable(executable),
            std::path::PathBuf::from("/Applications/Axonkey.app")
        );
        let bare = std::path::Path::new("/tmp/axonkey");
        assert_eq!(app_bundle_for_executable(bare), None);
        assert_eq!(
            reveal_target_for_executable(bare),
            std::path::PathBuf::from("/tmp/axonkey")
        );
    }

    #[test]
    fn detects_non_default_isolated_windows_desktops() {
        assert!(!is_isolated_windows_desktop(""));
        assert!(!is_isolated_windows_desktop("Default"));
        assert!(!is_isolated_windows_desktop("default"));
        assert!(is_isolated_windows_desktop(
            "exebox-CRC73DZUUINT6EMROH7UDNSSIH"
        ));
    }

    #[test]
    fn render_kivo_oled_preview_returns_exact_512_byte_1bpp_framebuffer() {
        let blank = render_kivo_oled_preview(String::new(), String::new());
        assert_eq!(blank.len(), super::devices::kivo_k18_lite::FRAME_BYTES);
        assert!(blank.iter().all(|&b| b == 0));

        let rendered = render_kivo_oled_preview("Kivo K18 Lite".into(), "悬浮终端".into());
        assert_eq!(rendered.len(), 512);
        assert_eq!(
            rendered.as_slice(),
            super::devices::kivo_k18_lite::font::render_two_lines_128x32(
                "Kivo K18 Lite",
                "悬浮终端"
            )
            .as_slice()
        );
    }

    #[test]
    fn isolates_debug_app_data_dir_unless_explicitly_overridden() {
        let base = std::path::PathBuf::from("/tmp/com.axonkey.app");
        assert_eq!(
            super::resolve_app_data_dir_from_base(base.clone(), false, None),
            base
        );
        assert_eq!(
            super::resolve_app_data_dir_from_base(base.clone(), true, None),
            base.join("dev")
        );
        assert_eq!(
            super::resolve_app_data_dir_from_base(
                base.clone(),
                true,
                Some(std::ffi::OsStr::new("1"))
            ),
            base
        );
        assert_eq!(
            super::resolve_app_data_dir_from_base(
                base.clone(),
                true,
                Some(std::ffi::OsStr::new("0"))
            ),
            base.join("dev")
        );
    }
}
