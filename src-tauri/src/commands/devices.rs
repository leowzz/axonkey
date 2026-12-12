use crate::app_storage;
use crate::audio_service::AudioServiceManager;
use crate::backup_files;
use crate::commands::audio::audio_targets;
use crate::devices;
use crate::foreground;
use crate::input_service::managed::{
    DeviceManager, Instance as DeviceInstance, Snapshot as DeviceSnapshot,
};
use crate::input_service::mouse::MouseService;
use crate::input_service::{InputService, NativeSettings};
use crate::mobile_host;
use crate::recording_overlay;
use tauri::Manager;

const NATIVE_SETTINGS_CACHE_KEY: &str = "axonkey.native-runtime-settings.v1";
const LEGACY_SETTINGS_KEY: &str = "axonkey.settings.v1";
const AUDIO_SETTINGS_KEY: &str = "axonkey.audio-settings.v2";

fn apply_gatt_recording_status(snapshot: &mut DeviceSnapshot, audio_service: &AudioServiceManager) {
    for instance in &snapshot.store.instances {
        if matches!(
            devices::descriptor_registry::voice_engine(&instance.kind),
            Some("rc003-atvv" | "tcl-rc902v-atvv")
        ) {
            if let Some(status) = snapshot.runtime.get_mut(&instance.id) {
                status.recording = audio_service.status(Some(&instance.id)).forwarding;
            }
        }
    }
}

pub(crate) fn enrich_device_snapshot_with_app(
    app: &tauri::AppHandle,
    snapshot: &mut DeviceSnapshot,
) {
    if let Some(audio_service) = app.try_state::<AudioServiceManager>() {
        apply_gatt_recording_status(snapshot, &audio_service);
    }
    if let Some(mobile_host) = app.try_state::<mobile_host::MobileHostHandle>() {
        mobile_host.enrich_device_snapshot(snapshot);
    }
}

fn apply_native_settings(
    settings: NativeSettings,
    input_service: &InputService,
    mouse_service: &MouseService,
    manager: &DeviceManager,
) -> Result<(), String> {
    recording_overlay::set_enabled(settings.show_recording_overlay)?;
    manager.set_enabled(settings.enabled);
    input_service.update_settings(settings.clone())?;
    mouse_service.update_settings(&settings)
}

fn hydrate_native_settings_from_store(app: &tauri::AppHandle) {
    let Some(store) = app.try_state::<app_storage::AppConfigStore>() else {
        return;
    };
    let entries = match store.snapshot() {
        Ok(entries) => entries,
        Err(error) => {
            log::warn!(
                target: "axonkey::runtime",
                "Cannot read persisted settings during headless startup: {error}"
            );
            return;
        }
    };

    if let Some(raw) = entries
        .get(NATIVE_SETTINGS_CACHE_KEY)
        .or_else(|| entries.get(LEGACY_SETTINGS_KEY))
    {
        match serde_json::from_str::<NativeSettings>(raw) {
            Ok(settings) => {
                if let (Some(input), Some(mouse), Some(manager)) = (
                    app.try_state::<InputService>(),
                    app.try_state::<MouseService>(),
                    app.try_state::<DeviceManager>(),
                ) {
                    if let Err(error) = apply_native_settings(settings, &input, &mouse, &manager) {
                        log::warn!(
                            target: "axonkey::runtime",
                            "Failed to hydrate persisted input settings: {error}"
                        );
                    }
                }
            }
            Err(error) => {
                log::warn!(
                    target: "axonkey::runtime",
                    "Ignoring unreadable persisted input settings: {error}"
                );
            }
        }
    }

    if let Some(raw_audio) = entries.get(AUDIO_SETTINGS_KEY) {
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(raw_audio) {
            if let Some(audio) = app.try_state::<AudioServiceManager>() {
                if let Some(gain) = parsed
                    .get("gain")
                    .and_then(|value| value.as_i64())
                    .and_then(|value| i16::try_from(value).ok())
                {
                    let _ = audio.set_gain_db(None, gain);
                }
                #[cfg(target_os = "macos")]
                if let Some(stretch) = parsed
                    .get("stretchCompensation")
                    .and_then(|value| value.as_bool())
                {
                    let _ = audio.set_stretch_compensation(None, stretch);
                }
            }
        }
    }
}

pub(crate) fn start_device_services(app: &tauri::AppHandle) -> Result<(), String> {
    let app_data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    devices::descriptor_registry::load_persisted_cloud_descriptors(&app_data_dir);
    let _ = devices::descriptor_registry::load_local_custom_descriptors(&app_data_dir);
    let device_path = app_data_dir.join("device-instances.json");
    app.manage(foreground::Monitor::start(
        device_path.with_file_name("recent-applications.json"),
    )?);
    app.manage(AudioServiceManager::start());
    #[cfg(target_os = "windows")]
    let input_service = InputService::start(std::sync::Arc::new(
        std::sync::atomic::AtomicBool::new(false),
    ));
    #[cfg(not(target_os = "windows"))]
    let input_service = InputService::start();
    app.manage(input_service);
    app.manage(MouseService::start());
    let device_manager = DeviceManager::start(app.clone(), device_path);
    let initial_snapshot = device_manager.snapshot();
    app.manage(device_manager);
    app.state::<AudioServiceManager>()
        .sync_instances(&audio_targets(&initial_snapshot));
    if let Some(mobile_host) = app.try_state::<mobile_host::MobileHostHandle>() {
        mobile_host.attach_app_handle(app.clone());
        mobile_host.sync_from_device_snapshot(&initial_snapshot);
    }
    app.state::<InputService>().set_event_app(app.clone());
    hydrate_native_settings_from_store(app);
    Ok(())
}

#[tauri::command]
pub(crate) fn refresh_device_information(
    binding: String,
    manager: tauri::State<'_, DeviceManager>,
    app: tauri::AppHandle,
) -> Result<DeviceSnapshot, String> {
    let mut snapshot = manager.refresh_information(&binding)?;
    enrich_device_snapshot_with_app(&app, &mut snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub(crate) async fn toggle_device_recording(
    app: tauri::AppHandle,
    instance_id: String,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<DeviceManager>().toggle_recording(&instance_id)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn device_snapshot(
    manager: tauri::State<'_, DeviceManager>,
    audio_service: tauri::State<'_, AudioServiceManager>,
    app: tauri::AppHandle,
) -> Result<DeviceSnapshot, String> {
    let mut snapshot = manager.snapshot();
    apply_gatt_recording_status(&mut snapshot, &audio_service);
    if let Some(mobile_host) = app.try_state::<mobile_host::MobileHostHandle>() {
        mobile_host.enrich_device_snapshot(&mut snapshot);
    }
    Ok(snapshot)
}

#[tauri::command]
pub(crate) fn sync_cloud_device_descriptors(
    app: tauri::AppHandle,
    descriptors: Vec<devices::descriptor_registry::CloudDescriptorSvg>,
) -> devices::descriptor_registry::CloudDescriptorSyncResult {
    let (result, valid_descriptors) =
        devices::descriptor_registry::sync_cloud_descriptors_with_valid(&descriptors);
    if let Ok(app_data_dir) = app.path().app_data_dir() {
        devices::descriptor_registry::save_persisted_cloud_descriptors(
            &app_data_dir,
            &valid_descriptors,
        );
    }
    if result.changed {
        if let Some(manager) = app.try_state::<DeviceManager>() {
            let snapshot = manager.refresh_descriptors();
            if let Some(audio_service) = app.try_state::<AudioServiceManager>() {
                audio_service.sync_instances(&audio_targets(&snapshot));
            }
        }
    }
    result
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstalledLocalCustomDeviceResult {
    #[serde(flatten)]
    pub entry: devices::descriptor_registry::LocalCustomDeviceEntry,
    pub discovered_device_id: Option<String>,
}

#[tauri::command]
pub(crate) async fn install_local_custom_device(
    app: tauri::AppHandle,
    svg_content: String,
    markdown_content: Option<String>,
) -> Result<InstalledLocalCustomDeviceResult, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法获取应用数据目录：{error}"))?;
    let (entry, _changed) = devices::descriptor_registry::install_local_custom_descriptor(
        &app_data_dir,
        &svg_content,
        markdown_content.as_deref(),
    )?;
    let app_for_scan = app.clone();
    let kind_for_match = entry.kind.clone();
    let discovered_device_id = tauri::async_runtime::spawn_blocking(move || {
        let Some(manager) = app_for_scan.try_state::<DeviceManager>() else {
            return None;
        };
        let snapshot = manager.refresh_descriptors_and_wait(std::time::Duration::from_millis(1500));
        if let Some(audio_service) = app_for_scan.try_state::<AudioServiceManager>() {
            audio_service.sync_instances(&audio_targets(&snapshot));
        }
        snapshot
            .discovered
            .iter()
            .find(|device| {
                device.kind == kind_for_match
                    && !snapshot
                        .store
                        .instances
                        .iter()
                        .any(|inst| inst.binding.as_deref() == Some(device.id.as_str()))
            })
            .or_else(|| {
                snapshot
                    .discovered
                    .iter()
                    .find(|device| device.kind == kind_for_match)
            })
            .map(|device| device.id.clone())
    })
    .await
    .map_err(|error| format!("等待刷新设备列表失败：{error}"))?;

    Ok(InstalledLocalCustomDeviceResult {
        entry,
        discovered_device_id,
    })
}

#[tauri::command]
pub(crate) async fn delete_local_custom_device(
    app: tauri::AppHandle,
    kind: String,
) -> Result<bool, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法获取应用数据目录：{error}"))?;
    let deleted =
        devices::descriptor_registry::delete_local_custom_descriptor(&app_data_dir, &kind)?;
    if deleted {
        let app_for_scan = app.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            if let Some(manager) = app_for_scan.try_state::<DeviceManager>() {
                let snapshot =
                    manager.refresh_descriptors_and_wait(std::time::Duration::from_millis(1200));
                if let Some(audio_service) = app_for_scan.try_state::<AudioServiceManager>() {
                    audio_service.sync_instances(&audio_targets(&snapshot));
                }
            }
        })
        .await;
    }
    Ok(deleted)
}

#[tauri::command]
pub(crate) fn read_local_custom_device_svg(
    app: tauri::AppHandle,
    kind: String,
) -> Result<devices::descriptor_registry::LocalCustomDeviceEntry, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法获取应用数据目录：{error}"))?;
    devices::descriptor_registry::read_local_custom_descriptor_svg(&app_data_dir, &kind)
}

#[tauri::command]
pub(crate) fn list_local_custom_devices(
    app: tauri::AppHandle,
) -> Result<Vec<devices::descriptor_registry::LocalCustomDeviceEntry>, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法获取应用数据目录：{error}"))?;
    let (changed, entries) =
        devices::descriptor_registry::load_local_custom_descriptors(&app_data_dir);
    if changed {
        if let Some(manager) = app.try_state::<DeviceManager>() {
            let snapshot = manager.refresh_descriptors();
            if let Some(audio_service) = app.try_state::<AudioServiceManager>() {
                audio_service.sync_instances(&audio_targets(&snapshot));
            }
        }
    }
    Ok(entries)
}

#[tauri::command]
pub(crate) async fn open_local_custom_devices_dir(
    app: tauri::AppHandle,
    highlight_file: Option<String>,
) -> Result<String, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法获取应用数据目录：{error}"))?;
    let dir = devices::descriptor_registry::custom_devices_dir(&app_data_dir);
    std::fs::create_dir_all(&dir).map_err(|error| format!("无法创建本机设备目录：{error}"))?;
    if let Some(file_str) = highlight_file
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let candidate = std::path::Path::new(file_str);
        if candidate.is_file() {
            backup_files::open_shell_target(&app, candidate, true, "本机设备目录")?;
            return Ok(dir.to_string_lossy().into_owned());
        }
    }
    backup_files::open_shell_target(&app, &dir, false, "本机设备目录")?;
    Ok(dir.to_string_lossy().into_owned())
}

#[tauri::command]
pub(crate) fn put_device_instance(
    revision: u64,
    mut instance: DeviceInstance,
    quarbor_target: Option<String>,
    manager: tauri::State<'_, DeviceManager>,
    audio_service: tauri::State<'_, AudioServiceManager>,
    app: tauri::AppHandle,
) -> Result<DeviceSnapshot, String> {
    if let Some(target) = quarbor_target
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        instance.quarbor_target = Some(target.to_string());
    }
    let mut snapshot = manager.put(revision, instance)?;
    audio_service.sync_instances(&audio_targets(&snapshot));
    apply_gatt_recording_status(&mut snapshot, &audio_service);
    if let Some(mobile_host) = app.try_state::<mobile_host::MobileHostHandle>() {
        mobile_host.sync_from_device_snapshot(&snapshot);
        mobile_host.enrich_device_snapshot(&mut snapshot);
    }
    Ok(snapshot)
}

#[tauri::command]
pub(crate) fn remove_device_instance(
    revision: u64,
    id: String,
    manager: tauri::State<'_, DeviceManager>,
    audio_service: tauri::State<'_, AudioServiceManager>,
    app: tauri::AppHandle,
) -> Result<DeviceSnapshot, String> {
    let mut snapshot = manager.remove(revision, &id)?;
    audio_service.sync_instances(&audio_targets(&snapshot));
    enrich_device_snapshot_with_app(&app, &mut snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub(crate) fn render_kivo_oled_preview(line1: String, line2: String) -> Vec<u8> {
    devices::kivo_k18_lite::font::render_two_lines_128x32(&line1, &line2).to_vec()
}

#[tauri::command]
pub(crate) fn reorder_device_instances(
    revision: u64,
    ids: Vec<String>,
    manager: tauri::State<'_, DeviceManager>,
    audio_service: tauri::State<'_, AudioServiceManager>,
    app: tauri::AppHandle,
) -> Result<DeviceSnapshot, String> {
    let mut snapshot = manager.reorder(revision, &ids)?;
    audio_service.sync_instances(&audio_targets(&snapshot));
    enrich_device_snapshot_with_app(&app, &mut snapshot);
    Ok(snapshot)
}

#[tauri::command]
pub(crate) fn update_input_settings(
    settings: serde_json::Value,
    input_service: tauri::State<'_, InputService>,
    mouse_service: tauri::State<'_, MouseService>,
    manager: tauri::State<'_, DeviceManager>,
    config_store: tauri::State<'_, app_storage::AppConfigStore>,
) -> Result<(), String> {
    log::debug!(target: "axonkey::runtime", "Applying input settings from frontend");
    let parsed: NativeSettings = serde_json::from_value(settings.clone())
        .map_err(|error| format!("Invalid input settings payload: {error}"))?;
    if let Ok(serialized) = serde_json::to_string(&settings) {
        let mut updates = std::collections::BTreeMap::new();
        updates.insert(NATIVE_SETTINGS_CACHE_KEY.to_string(), Some(serialized));
        if let Err(error) = config_store.update(updates) {
            log::warn!(
                target: "axonkey::runtime",
                "Failed to cache native runtime settings: {error}"
            );
        }
    }
    apply_native_settings(parsed, &input_service, &mouse_service, &manager)
}

#[tauri::command]
pub(crate) fn write_mapping_file(path: String, content: String) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("Mapping file path is empty".into());
    }
    let result = std::fs::write(&path, content)
        .map_err(|error| format!("Cannot save mapping file: {error}"));
    match &result {
        Ok(()) => log::info!(target: "axonkey::runtime", "Mapping file exported successfully"),
        Err(error) => log::warn!(target: "axonkey::runtime", "Mapping file export failed: {error}"),
    }
    result
}
