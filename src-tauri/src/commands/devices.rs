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
#[cfg(any(target_os = "windows", target_os = "macos"))]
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
    if let Some(mobile_host) = app.try_state::<mobile_host::ManagedMobileHost>() {
        if let Some(mobile_host) = mobile_host.running() {
            mobile_host.enrich_device_snapshot(snapshot);
        }
    }
}

fn apply_native_settings(
    settings: NativeSettings,
    input_service: &InputService,
    mouse_service: &MouseService,
    manager: &DeviceManager,
) -> Result<(), String> {
    #[cfg(any(target_os = "windows", target_os = "macos"))]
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
    let app_data_dir = crate::resolve_app_data_dir(app)?;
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
    if let Some(mobile_host) = app.try_state::<mobile_host::ManagedMobileHost>() {
        if let Some(mobile_host) = mobile_host.running() {
            mobile_host.attach_app_handle(app.clone());
            mobile_host.sync_from_device_snapshot(&initial_snapshot);
        }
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
    if let Some(mobile_host) = app.try_state::<mobile_host::ManagedMobileHost>() {
        if let Some(mobile_host) = mobile_host.running() {
            mobile_host.enrich_device_snapshot(&mut snapshot);
        }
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
    if let Ok(app_data_dir) = crate::resolve_app_data_dir(&app) {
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
    let app_data_dir = crate::resolve_app_data_dir(&app)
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
    let app_data_dir = crate::resolve_app_data_dir(&app)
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
    let app_data_dir = crate::resolve_app_data_dir(&app)
        .map_err(|error| format!("无法获取应用数据目录：{error}"))?;
    devices::descriptor_registry::read_local_custom_descriptor_svg(&app_data_dir, &kind)
}

#[tauri::command]
pub(crate) fn list_local_custom_devices(
    app: tauri::AppHandle,
) -> Result<Vec<devices::descriptor_registry::LocalCustomDeviceEntry>, String> {
    let app_data_dir = crate::resolve_app_data_dir(&app)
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

const MAX_EXPORT_BYTES: usize = 4_000_000;

pub(crate) fn sanitize_filename_with_extension(
    raw: &str,
    required_ext: &str,
    fallback_stem: &str,
) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let mut cleaned = String::with_capacity(base.len());
    for ch in base.chars() {
        if ch.is_control() || matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
            continue;
        }
        cleaned.push(ch);
    }
    let cleaned = cleaned.trim_matches([' ', '.']).to_string();
    let suffix = format!(".{required_ext}");
    let stem = if cleaned.len() > suffix.len()
        && cleaned[cleaned.len() - suffix.len()..].eq_ignore_ascii_case(&suffix)
    {
        cleaned[..cleaned.len() - suffix.len()]
            .trim_matches([' ', '.'])
            .to_string()
    } else {
        cleaned
    };
    let stem = if stem.is_empty() || stem == "." || stem == ".." || stem.contains("..") {
        fallback_stem.to_string()
    } else {
        stem.chars().take(120).collect()
    };
    format!("{stem}.{required_ext}")
}

pub(crate) fn ensure_path_extension(
    path: std::path::PathBuf,
    required_ext: &str,
) -> std::path::PathBuf {
    let matches_ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case(required_ext));
    if matches_ext {
        return path;
    }
    let mut os = path.into_os_string();
    os.push(".");
    os.push(required_ext);
    std::path::PathBuf::from(os)
}

fn validate_export_content(content: &str, label: &str) -> Result<(), String> {
    if content.len() > MAX_EXPORT_BYTES {
        return Err(format!("{label}过大（超过 4 MB 限制）"));
    }
    Ok(())
}

fn resolve_custom_device_highlight(
    dir: &std::path::Path,
    highlight_file: &str,
) -> Result<std::path::PathBuf, String> {
    let canonical_dir = dir
        .canonicalize()
        .map_err(|error| format!("无法规范化本机设备目录：{error}"))?;
    let raw = std::path::Path::new(highlight_file.trim());
    let candidate = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        canonical_dir.join(raw)
    };
    let canonical_candidate = candidate
        .canonicalize()
        .map_err(|_| "指定的本机设备文件不存在".to_string())?;
    if !canonical_candidate.starts_with(&canonical_dir) {
        return Err("拒绝访问本机设备目录之外的文件路径".into());
    }
    if !canonical_candidate.is_file() {
        return Err("指定的本机设备路径不是有效文件".into());
    }
    Ok(canonical_candidate)
}

#[tauri::command]
pub(crate) async fn open_local_custom_devices_dir(
    app: tauri::AppHandle,
    highlight_file: Option<String>,
) -> Result<String, String> {
    let app_data_dir = crate::resolve_app_data_dir(&app)
        .map_err(|error| format!("无法获取应用数据目录：{error}"))?;
    let dir = devices::descriptor_registry::custom_devices_dir(&app_data_dir);
    std::fs::create_dir_all(&dir).map_err(|error| format!("无法创建本机设备目录：{error}"))?;
    if let Some(file_str) = highlight_file
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let verified = resolve_custom_device_highlight(&dir, file_str)?;
        backup_files::open_shell_target(&app, &verified, true, "本机设备目录")?;
        return Ok(dir.to_string_lossy().into_owned());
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
    if let Some(mobile_host) = app.try_state::<mobile_host::ManagedMobileHost>() {
        if let Some(mobile_host) = mobile_host.running() {
            mobile_host.sync_from_device_snapshot(&snapshot);
            mobile_host.enrich_device_snapshot(&mut snapshot);
        }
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
pub(crate) async fn save_mapping_file(
    window: tauri::WebviewWindow,
    default_filename: String,
    filter_name: String,
    content: String,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    validate_export_content(&content, "配置文件内容")?;
    let safe_name = sanitize_filename_with_extension(&default_filename, "json", "axonkey-backup");
    let safe_filter = {
        let trimmed = filter_name.trim();
        if trimmed.is_empty() {
            "JSON".to_string()
        } else {
            trimmed.chars().take(64).collect()
        }
    };

    tauri::async_runtime::spawn_blocking(move || {
        let Some(selected) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_file_name(&safe_name)
            .add_filter(&safe_filter, &["json"])
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let path = ensure_path_extension(
            selected
                .into_path()
                .map_err(|error| format!("无法使用所选保存位置：{error}"))?,
            "json",
        );
        std::fs::write(&path, content)
            .map_err(|error| format!("Cannot save mapping file: {error}"))?;
        log::info!(target: "axonkey::runtime", "Mapping file exported successfully");
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|error| format!("导出配置文件任务异常：{error}"))?
}

fn write_legacy_export_into_dir(
    downloads_dir: &std::path::Path,
    filename: &str,
    content: &str,
) -> Result<std::path::PathBuf, String> {
    validate_export_content(content, "旧版备份内容")?;
    let safe_name = sanitize_filename_with_extension(filename, "json", "axonkey-legacy-backup");
    std::fs::create_dir_all(downloads_dir).map_err(|error| format!("无法访问下载目录：{error}"))?;
    let target = downloads_dir.join(&safe_name);
    if target.parent() != Some(downloads_dir) {
        return Err("无效的导出文件名".into());
    }
    std::fs::write(&target, content).map_err(|error| format!("无法写入下载目录：{error}"))?;
    Ok(target)
}

#[tauri::command]
pub(crate) async fn export_legacy_to_downloads(
    app: tauri::AppHandle,
    filename: String,
    content: String,
) -> Result<String, String> {
    let downloads_dir = app
        .path()
        .download_dir()
        .map_err(|error| format!("无法定位下载目录：{error}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        let target = write_legacy_export_into_dir(&downloads_dir, &filename, &content)?;
        log::info!(target: "axonkey::runtime", "Legacy mapping backup exported to Downloads");
        Ok(target.to_string_lossy().into_owned())
    })
    .await
    .map_err(|error| format!("导出旧版备份任务异常：{error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_export_filenames_and_enforces_required_extension() {
        assert_eq!(
            sanitize_filename_with_extension("my-backup.json", "json", "fallback"),
            "my-backup.json"
        );
        assert_eq!(
            sanitize_filename_with_extension("my-backup", "json", "fallback"),
            "my-backup.json"
        );
        assert_eq!(
            sanitize_filename_with_extension("../../evil.exe", "json", "fallback"),
            "evil.exe.json"
        );
        assert_eq!(
            sanitize_filename_with_extension(r"C:\Windows\System32\cmd.bat", "json", "fallback"),
            "cmd.bat.json"
        );
        assert_eq!(
            sanitize_filename_with_extension("   ...  ", "json", "fallback"),
            "fallback.json"
        );
        assert_eq!(
            sanitize_filename_with_extension("a..b.json", "json", "fallback"),
            "fallback.json"
        );
        assert_eq!(
            ensure_path_extension(std::path::PathBuf::from("foo.exe"), "json"),
            std::path::PathBuf::from("foo.exe.json")
        );
        assert_eq!(
            ensure_path_extension(std::path::PathBuf::from("foo.JSON"), "json"),
            std::path::PathBuf::from("foo.JSON")
        );
    }

    #[test]
    fn enforces_4mb_export_limit_and_writes_legacy_export_safely() {
        let oversized = "a".repeat(MAX_EXPORT_BYTES + 1);
        assert!(validate_export_content(&oversized, "测试").is_err());

        let dir =
            std::env::temp_dir().join(format!("axonkey-downloads-test-{}", uuid::Uuid::new_v4()));
        let path = write_legacy_export_into_dir(&dir, r"..\..\evil.bat", r#"{"ok":true}"#).unwrap();
        assert_eq!(path.parent(), Some(dir.as_path()));
        assert_eq!(
            path.file_name().and_then(|n| n.to_str()),
            Some("evil.bat.json")
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), r#"{"ok":true}"#);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn custom_devices_highlight_rejects_traversal_outside_directory() {
        let root =
            std::env::temp_dir().join(format!("axonkey-custom-dir-test-{}", uuid::Uuid::new_v4()));
        let custom_dir = root.join("custom");
        std::fs::create_dir_all(&custom_dir).unwrap();
        let inside = custom_dir.join("demo.svg");
        let outside = root.join("secret.txt");
        std::fs::write(&inside, "<svg/>").unwrap();
        std::fs::write(&outside, "secret").unwrap();

        let resolved = resolve_custom_device_highlight(&custom_dir, "demo.svg").unwrap();
        assert_eq!(resolved, inside.canonicalize().unwrap());

        assert!(resolve_custom_device_highlight(&custom_dir, "../secret.txt").is_err());
        assert!(resolve_custom_device_highlight(&custom_dir, outside.to_str().unwrap()).is_err());
        assert!(resolve_custom_device_highlight(&custom_dir, "missing.svg").is_err());

        let _ = std::fs::remove_dir_all(&root);
    }
}
