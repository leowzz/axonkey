use crate::commands::devices::{ensure_path_extension, sanitize_filename_with_extension};
#[cfg(target_os = "windows")]
use crate::commands::driver::driver_log_path;
use crate::device_capture;
#[cfg(target_os = "windows")]
use crate::input_service::{self, managed::DeviceManager, InputService};
#[cfg(target_os = "windows")]
use tauri::Manager;

fn pause_managed_pipes_for_capture(app: &tauri::AppHandle) {
    #[cfg(target_os = "windows")]
    {
        input_service::mobile_quarbor::pause();
        if let Some(input) = app.try_state::<InputService>() {
            let _ = input.pause_for_driver_migration();
        }
        if let Some(manager) = app.try_state::<DeviceManager>() {
            manager.pause_for_driver_migration();
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = app;
}

fn resume_managed_pipes_after_capture(app: &tauri::AppHandle) {
    #[cfg(target_os = "windows")]
    if !device_capture::is_workbench_active() && !device_capture::session_status().active {
        input_service::mobile_quarbor::resume();
        if let Some(input) = app.try_state::<InputService>() {
            input.resume_after_driver_migration();
        }
        if let Some(manager) = app.try_state::<DeviceManager>() {
            manager.resume_after_driver_migration();
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = app;
}

/// RAII guard that pauses managed HID/Quarbor pipes while a capture operation
/// starts or runs and guarantees resumption on any error, panic, or `JoinError`
/// unless explicitly disarmed after a live session takes over.
struct CapturePipePauseGuard {
    app: tauri::AppHandle,
    disarmed: bool,
}

impl CapturePipePauseGuard {
    fn new(app: &tauri::AppHandle) -> Self {
        pause_managed_pipes_for_capture(app);
        Self {
            app: app.clone(),
            disarmed: false,
        }
    }

    fn disarm(&mut self) {
        self.disarmed = true;
    }
}

impl Drop for CapturePipePauseGuard {
    fn drop(&mut self) {
        if !self.disarmed {
            resume_managed_pipes_after_capture(&self.app);
        }
    }
}

pub(crate) fn cleanup_capture_on_main_window_close(app: &tauri::AppHandle) {
    let was_active =
        device_capture::is_workbench_active() || device_capture::session_status().active;
    device_capture::set_workbench_active(false);
    if !was_active {
        return;
    }
    log::info!(
        target: "axonkey::capture",
        "Main window closed while capture workbench/session was active; stopping capture and resuming managed pipes"
    );
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = tauri::async_runtime::spawn_blocking(device_capture::stop_session).await;
        resume_managed_pipes_after_capture(&app_handle);
    });
}

#[tauri::command]
pub(crate) async fn capture_set_workbench_active(
    app: tauri::AppHandle,
    active: bool,
) -> Result<bool, String> {
    device_capture::set_workbench_active(active);
    if active {
        pause_managed_pipes_for_capture(&app);
        Ok(true)
    } else {
        let _ = tauri::async_runtime::spawn_blocking(device_capture::stop_session).await;
        resume_managed_pipes_after_capture(&app);
        Ok(false)
    }
}

#[tauri::command]
pub(crate) async fn capture_list_candidates(
    include_gatt: Option<bool>,
) -> Result<Vec<device_capture::CaptureCandidate>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        device_capture::list_candidates(include_gatt.unwrap_or(false))
    })
    .await
    .map_err(|error| format!("枚举采集设备任务异常：{error}"))?
}

#[tauri::command]
pub(crate) async fn capture_list_bound_drivers(
) -> Result<Vec<device_capture::CaptureCandidate>, String> {
    tauri::async_runtime::spawn_blocking(device_capture::list_bound_quarbor_candidates)
        .await
        .map_err(|error| format!("查询已挂载拦截驱动任务异常：{error}"))?
}

#[tauri::command]
pub(crate) async fn capture_attach_driver(
    app: tauri::AppHandle,
    instance_id: String,
    allow_caution: Option<bool>,
) -> Result<device_capture::CaptureDriverActionResult, String> {
    let _guard = CapturePipePauseGuard::new(&app);
    #[cfg(target_os = "windows")]
    let app_for_task = app.clone();
    let task_result = tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "windows")]
        let (resource_dir, log_path) = (
            app_for_task.path().resource_dir().ok(),
            driver_log_path(&app_for_task, "input", "capture-install").ok(),
        );
        #[cfg(not(target_os = "windows"))]
        let (resource_dir, log_path): (
            Option<std::path::PathBuf>,
            Option<std::path::PathBuf>,
        ) = (None, None);
        device_capture::attach_driver(
            &instance_id,
            allow_caution.unwrap_or(false),
            false,
            resource_dir.as_deref(),
            log_path.as_deref(),
        )
    })
    .await;
    task_result.map_err(|error| format!("挂载拦截驱动任务异常：{error}"))?
}

#[tauri::command]
pub(crate) fn capture_confirm_driver_attach(instance_id: Option<String>) -> Result<bool, String> {
    Ok(device_capture::confirm_driver_attach(
        instance_id.as_deref(),
    ))
}

#[tauri::command]
pub(crate) async fn capture_detach_driver(
    app: tauri::AppHandle,
    instance_id: String,
) -> Result<device_capture::CaptureDriverActionResult, String> {
    let _guard = CapturePipePauseGuard::new(&app);
    #[cfg(target_os = "windows")]
    let app_for_task = app.clone();
    let task_result = tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "windows")]
        let (resource_dir, log_path) = (
            app_for_task.path().resource_dir().ok(),
            driver_log_path(&app_for_task, "input", "capture-uninstall").ok(),
        );
        #[cfg(not(target_os = "windows"))]
        let (resource_dir, log_path): (
            Option<std::path::PathBuf>,
            Option<std::path::PathBuf>,
        ) = (None, None);
        device_capture::detach_driver(&instance_id, resource_dir.as_deref(), log_path.as_deref())
    })
    .await;
    task_result.map_err(|error| format!("恢复系统驱动任务异常：{error}"))?
}

#[tauri::command]
pub(crate) fn capture_parse_draft_svg(
    svg_content: String,
) -> Result<device_capture::ParsedCaptureDraft, String> {
    device_capture::parse_draft_svg(&svg_content)
}

#[tauri::command]
pub(crate) async fn capture_start_session(
    app: tauri::AppHandle,
    target_id: String,
    instance_id: String,
    passthrough_standard_keys: Option<bool>,
) -> Result<device_capture::CaptureSessionStatus, String> {
    use tauri::Emitter;

    let mut guard = CapturePipePauseGuard::new(&app);
    let app_for_events = app.clone();
    let instance_for_confirm = instance_id.clone();
    let sink = std::sync::Arc::new(move |event: device_capture::CaptureEvent| {
        if matches!(&event, device_capture::CaptureEvent::KeyCaptured { .. }) {
            let _ = device_capture::confirm_driver_attach(Some(&instance_for_confirm));
        }
        let disconnected = matches!(
            &event,
            device_capture::CaptureEvent::Status {
                connected: false,
                ..
            }
        );
        let _ = app_for_events.emit(device_capture::CAPTURE_EVENT_NAME, event);
        if disconnected {
            resume_managed_pipes_after_capture(&app_for_events);
        }
    });
    let status = tauri::async_runtime::spawn_blocking(move || {
        device_capture::start_session(
            target_id,
            instance_id,
            passthrough_standard_keys.unwrap_or(false),
            sink,
        )
    })
    .await
    .map_err(|error| format!("启动输入采集任务异常：{error}"))??;

    guard.disarm();
    Ok(status)
}

#[tauri::command]
pub(crate) async fn capture_stop_session(app: tauri::AppHandle) -> Result<bool, String> {
    let result = tauri::async_runtime::spawn_blocking(device_capture::stop_session)
        .await
        .map_err(|error| format!("停止输入采集任务异常：{error}"))?;
    resume_managed_pipes_after_capture(&app);
    result
}

#[tauri::command]
pub(crate) fn capture_arm_key(input_id: Option<String>) -> Result<bool, String> {
    device_capture::arm_key(input_id)
}

#[tauri::command]
pub(crate) fn capture_set_live_preview_svg(svg_content: Option<String>) -> Result<bool, String> {
    device_capture::set_live_preview_svg(svg_content)
}

#[tauri::command]
pub(crate) fn capture_compile_svg(
    draft_svg: String,
    candidate: Option<device_capture::CaptureCandidate>,
    samples: Vec<device_capture::CapturedKeySample>,
    target_status: Option<String>,
    metadata_overrides: Option<device_capture::CaptureMetadataOverrides>,
) -> Result<device_capture::CompiledCaptureResult, String> {
    device_capture::compile_svg_with_metadata(
        &draft_svg,
        candidate.as_ref(),
        &samples,
        target_status.as_deref(),
        metadata_overrides.as_ref(),
    )
}

fn validate_capture_export_payload(
    svg_content: &str,
    markdown_content: Option<&str>,
) -> Result<(), String> {
    if svg_content.len() > device_capture::MAX_CAPTURE_EXPORT_BYTES {
        return Err("SVG 导出内容过大（超过 4 MB 限制）。".into());
    }
    if let Some(md) = markdown_content {
        if md.len() > device_capture::MAX_CAPTURE_EXPORT_BYTES {
            return Err("Markdown 摘要内容过大（超过 4 MB 限制）。".into());
        }
    }
    device_capture::compiler::validate_compiled_svg(svg_content)
}

#[tauri::command]
pub(crate) async fn capture_save_export(
    window: tauri::WebviewWindow,
    default_svg_filename: String,
    svg_content: String,
    default_markdown_filename: Option<String>,
    markdown_content: Option<String>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    validate_capture_export_payload(&svg_content, markdown_content.as_deref())?;
    let safe_svg_name =
        sanitize_filename_with_extension(&default_svg_filename, "svg", "device-descriptor");
    let safe_md_name = default_markdown_filename
        .map(|name| sanitize_filename_with_extension(&name, "md", "device-capture-summary"));

    tauri::async_runtime::spawn_blocking(move || {
        let Some(selected) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_file_name(&safe_svg_name)
            .add_filter("SVG", &["svg"])
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let svg_path = ensure_path_extension(
            selected
                .into_path()
                .map_err(|error| format!("无法使用所选保存位置：{error}"))?,
            "svg",
        );
        device_capture::save_export_with_sibling_markdown(
            &svg_path,
            &svg_content,
            safe_md_name.as_deref(),
            markdown_content.as_deref(),
        )?;
        Ok(Some(svg_path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|error| format!("保存采集导出任务异常：{error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_oversized_or_invalid_capture_export_payloads() {
        let oversized = "x".repeat(device_capture::MAX_CAPTURE_EXPORT_BYTES + 1);
        assert!(validate_capture_export_payload(&oversized, None).is_err());
        assert!(validate_capture_export_payload("<svg/>", Some(&oversized)).is_err());
        assert!(validate_capture_export_payload("<svg><script/></svg>", None).is_err());
    }

    #[test]
    fn save_export_with_sibling_markdown_confines_markdown_to_svg_directory() {
        let dir = std::env::temp_dir().join(format!(
            "axonkey-capture-export-test-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let valid_svg = include_str!("../../../public/device-descriptors/tcl-rc902n.svg");
        let svg_path = dir.join("custom-remote.svg");

        device_capture::save_export_with_sibling_markdown(
            &svg_path,
            valid_svg,
            Some(r"..\..\escape.exe"),
            Some("# Summary"),
        )
        .unwrap();

        assert!(svg_path.is_file());
        let expected_md = dir.join("escape.exe.md");
        assert!(expected_md.is_file());
        assert_eq!(std::fs::read_to_string(&expected_md).unwrap(), "# Summary");
        assert!(!dir.parent().unwrap().join("escape.exe").exists());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
