use crate::app_restart;
#[cfg(target_os = "macos")]
use crate::audio_service::AudioServiceManager;
use crate::input_service::{self, InputService};
use crate::relay;
#[cfg(target_os = "macos")]
use crate::window_lifecycle::{
    apply_permission_helper_mode, reveal_target_for_executable, MAIN_WINDOW_LABEL,
};
use crate::window_lifecycle::{
    runtime_log_info, shutdown_device_services, LogInfo, PermissionHelperWindowState, ALLOW_EXIT,
};
#[cfg(target_os = "windows")]
use crate::windows_vmic;
use tauri::Manager;

#[derive(serde::Serialize)]
pub(crate) struct SystemProbe {
    platform: &'static str,
    microphone_driver_abnormal: bool,
    microphone_driver_warning_suppressed: bool,
    rc003_connected: bool,
    input_backend_ready: bool,
    input_backend_error: Option<String>,
    device_hardware_id: Option<String>,
    input_monitoring_granted: Option<bool>,
    input_authorization_stale: Option<bool>,
    accessibility_granted: Option<bool>,
    capture_active: bool,
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn rc003_connected(input_connected: bool, bluetooth_connected: bool) -> bool {
    input_connected || bluetooth_connected
}

#[tauri::command]
pub(crate) fn get_platform() -> &'static str {
    #[cfg(target_os = "windows")]
    return "windows";
    #[cfg(target_os = "macos")]
    return "macos";
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    return "unsupported";
}

#[tauri::command]
pub(crate) fn open_log_directory(app: tauri::AppHandle) -> Result<LogInfo, String> {
    let info = runtime_log_info(&app)?;
    let directory = std::path::Path::new(&info.directory);
    std::fs::create_dir_all(directory)
        .map_err(|error| format!("Cannot create the Axonkey log directory: {error}"))?;

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer.exe")
            .arg(directory)
            .spawn()
            .map_err(|error| format!("Cannot open the Axonkey log directory: {error}"))?;
    }

    #[cfg(target_os = "macos")]
    {
        // The bundle identifier makes the log directory end in `.app`.
        // Opening it launches it as an application; reveal a log inside instead.
        let current_file = std::path::Path::new(&info.current_file);
        let reveal_target = if current_file.is_file() {
            current_file
        } else {
            directory
        };
        let output = std::process::Command::new("/usr/bin/open")
            .arg("-R")
            .arg("--")
            .arg(reveal_target)
            .output()
            .map_err(|error| format!("Cannot open the Axonkey log directory: {error}"))?;
        if !output.status.success() {
            let detail = String::from_utf8_lossy(&output.stderr);
            return Err(format!(
                "Cannot open the Axonkey log directory ({}): {}",
                output.status,
                detail.trim(),
            ));
        }
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = directory;
        return Err("Opening the Axonkey log directory is not supported on this platform".into());
    }

    Ok(info)
}

#[cfg(any(target_os = "windows", test))]
fn windows_settings_target(page: &str) -> Result<&'static str, String> {
    match page {
        "bluetooth" => Ok("ms-settings:bluetooth"),
        "deviceManager" => Ok("devmgmt.msc"),
        "sound" => Ok("ms-settings:sound"),
        "services" => Ok("services.msc"),
        _ => Err("Unsupported settings page".into()),
    }
}

#[cfg(target_os = "windows")]
fn shell_execute_open(target: &str, context: &str) -> Result<(), String> {
    if target.is_empty() || target.chars().any(char::is_control) {
        return Err(format!("{context}: invalid target"));
    }
    #[link(name = "shell32")]
    unsafe extern "system" {
        fn ShellExecuteW(
            window: *mut std::ffi::c_void,
            operation: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show: i32,
        ) -> isize;
    }
    let operation: Vec<u16> = "open".encode_utf16().chain(Some(0)).collect();
    let target_w: Vec<u16> = target.encode_utf16().chain(Some(0)).collect();
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            operation.as_ptr(),
            target_w.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    };
    if result <= 32 {
        return Err(format!("{context} (system error {result})"));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn open_windows_settings(page: String) -> Result<(), String> {
    let target = windows_settings_target(&page)?;
    log::info!(target: "axonkey::runtime", "Opening Windows settings page: {page}");
    shell_execute_open(target, "Cannot open Windows settings")
}

#[tauri::command]
pub(crate) fn open_system_settings(page: String) -> Result<(), String> {
    log::info!(target: "axonkey::runtime", "Opening system settings page: {page}");
    #[cfg(target_os = "windows")]
    {
        return open_windows_settings(page);
    }

    #[cfg(target_os = "macos")]
    {
        let uri = match page.as_str() {
            "bluetooth" => "x-apple.systempreferences:com.apple.BluetoothSettings",
            "sound" => "x-apple.systempreferences:com.apple.Sound-Settings.extension",
            "inputMonitoring" => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent"
            }
            "accessibility" => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
            }
            _ => return Err("Unsupported settings page".into()),
        };
        let output = std::process::Command::new("/usr/bin/open")
            .arg("--")
            .arg(uri)
            .output()
            .map_err(|error| format!("Cannot open macOS System Settings: {error}"))?;
        if !output.status.success() {
            let detail = String::from_utf8_lossy(&output.stderr);
            return Err(format!(
                "Cannot open macOS System Settings ({}): {}",
                output.status,
                detail.trim(),
            ));
        }
        Ok(())
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = page;
        Err("System settings are not supported on this platform".into())
    }
}

#[tauri::command]
pub(crate) fn set_permission_helper_mode(
    app: tauri::AppHandle,
    state: tauri::State<'_, PermissionHelperWindowState>,
    enabled: bool,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let window = app
            .get_webview_window(MAIN_WINDOW_LABEL)
            .ok_or_else(|| "Main window is unavailable".to_string())?;
        apply_permission_helper_mode(&window, &state, enabled)
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, state, enabled);
        Err("Permission helper mode is only available on macOS".into())
    }
}

#[tauri::command]
pub(crate) fn reveal_current_app() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let executable = std::env::current_exe()
            .map_err(|error| format!("Cannot locate the current executable: {error}"))?;
        let target = reveal_target_for_executable(&executable);
        let output = std::process::Command::new("/usr/bin/open")
            .arg("-R")
            .arg("--")
            .arg(target)
            .output()
            .map_err(|error| format!("Cannot reveal Axonkey in Finder: {error}"))?;
        if !output.status.success() {
            let detail = String::from_utf8_lossy(&output.stderr);
            return Err(format!(
                "Cannot reveal Axonkey in Finder ({}): {}",
                output.status,
                detail.trim(),
            ));
        }
        Ok(())
    }

    #[cfg(not(target_os = "macos"))]
    Err("Revealing the current app is only available on macOS".into())
}

#[tauri::command]
pub(crate) fn start_current_app_drag(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let executable = std::env::current_exe()
            .map_err(|error| format!("Cannot locate the current executable: {error}"))?;
        let target = reveal_target_for_executable(&executable);
        let path_cstr = std::ffi::CString::new(target.to_string_lossy().as_bytes())
            .map_err(|_| "Invalid Axonkey path".to_string())?;
        let window = app
            .get_webview_window(MAIN_WINDOW_LABEL)
            .ok_or_else(|| "Main window is unavailable".to_string())?;
        app.run_on_main_thread(move || {
            if let Ok(ns_win) = window.ns_window() {
                extern "C" {
                    fn axonkey_macos_start_file_drag(
                        ns_window_ptr: *mut std::ffi::c_void,
                        path_utf8: *const std::ffi::c_char,
                    ) -> bool;
                }
                unsafe {
                    let _ = axonkey_macos_start_file_drag(ns_win, path_cstr.as_ptr());
                }
            }
        })
        .map_err(|error| format!("Cannot start Axonkey file drag: {error}"))?;
        Ok(())
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("Dragging the current app is only available on macOS".into())
    }
}

#[tauri::command]
pub(crate) fn request_macos_permission(kind: String) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        let result = InputService::request_permission(&kind);
        match &result {
            Ok(granted) => {
                log::info!(target: "axonkey::runtime", "macOS permission request completed: kind={kind}, granted={granted}")
            }
            Err(error) => {
                log::warn!(target: "axonkey::runtime", "macOS permission request failed: kind={kind}, error={error}")
            }
        }
        result
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = kind;
        Err("macOS permissions are only available on macOS".into())
    }
}

#[tauri::command]
pub(crate) fn open_external_url(url: String) -> Result<(), String> {
    if let Ok(parsed) = tauri::Url::parse(&url) {
        log::info!(
            target: "axonkey::runtime",
            "Opening external URL host={}",
            parsed.host_str().unwrap_or("")
        );
    }
    input_service::launch::open_website(&url)
}

fn resolve_external_page_url(page: &str, ticket: Option<&str>) -> Result<String, String> {
    match page {
        "github" => Ok("https://github.com/leowzz/axonkey".to_owned()),
        "releases" => Ok("https://github.com/leowzz/axonkey/releases".to_owned()),
        "console" => relay::console_url(ticket.unwrap_or("")),
        _ => Err("Unsupported external page".into()),
    }
}

#[tauri::command]
pub(crate) fn open_external_page(page: String, ticket: Option<String>) -> Result<(), String> {
    let url = resolve_external_page_url(&page, ticket.as_deref())?;
    log::info!(target: "axonkey::runtime", "Opening external page: {page}");

    #[cfg(target_os = "windows")]
    {
        shell_execute_open(&url, "Cannot open the external page")
    }

    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("/usr/bin/open")
            .arg("--")
            .arg(url)
            .status()
            .map_err(|error| format!("Cannot open the external page: {error}"))?;
        if status.success() {
            Ok(())
        } else {
            Err("Cannot open the external page in the default browser".into())
        }
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = url;
        Err("External pages are only supported on macOS and Windows".into())
    }
}

#[tauri::command]
pub(crate) async fn probe_system_state(app: tauri::AppHandle) -> Result<SystemProbe, String> {
    let input_status = app.state::<InputService>().status();
    log::debug!(target: "axonkey::runtime", "Running system state probe");

    #[cfg(target_os = "windows")]
    {
        let microphone_driver = windows_vmic::snapshot();
        Ok(SystemProbe {
            platform: "windows",
            microphone_driver_abnormal: microphone_driver.microphone_driver_abnormal,
            microphone_driver_warning_suppressed: microphone_driver
                .microphone_driver_warning_suppressed,
            rc003_connected: input_status.device_connected,
            input_backend_ready: input_status.backend_ready,
            input_backend_error: input_status.error,
            device_hardware_id: input_status.hardware_id,
            input_monitoring_granted: None,
            input_authorization_stale: None,
            accessibility_granted: None,
            capture_active: input_status.capture_active,
        })
    }

    #[cfg(target_os = "macos")]
    {
        let audio_service = app.state::<AudioServiceManager>();
        audio_service.refresh(None);
        let audio_status = audio_service.status(None);
        Ok(SystemProbe {
            platform: "macos",
            microphone_driver_abnormal: false,
            microphone_driver_warning_suppressed: false,
            rc003_connected: rc003_connected(
                input_status.device_connected,
                audio_status.bluetooth_connected,
            ),
            input_backend_ready: input_status.backend_ready,
            input_backend_error: input_status.error,
            device_hardware_id: input_status.hardware_id,
            input_monitoring_granted: input_status.input_monitoring_granted,
            input_authorization_stale: Some(input_status.input_monitoring_open_denied),
            accessibility_granted: input_status.accessibility_granted,
            capture_active: input_status.capture_active,
        })
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        Ok(SystemProbe {
            platform: "unsupported",
            microphone_driver_abnormal: false,
            microphone_driver_warning_suppressed: false,
            rc003_connected: false,
            input_backend_ready: input_status.backend_ready,
            input_backend_error: input_status.error,
            device_hardware_id: input_status.hardware_id,
            input_monitoring_granted: None,
            input_authorization_stale: None,
            accessibility_granted: None,
            capture_active: false,
        })
    }
}

#[tauri::command]
pub(crate) fn dismiss_microphone_driver_warning() -> bool {
    #[cfg(target_os = "windows")]
    {
        windows_vmic::dismiss_microphone_driver_warning()
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

#[tauri::command]
pub(crate) async fn restart_app(app: tauri::AppHandle) -> Result<(), String> {
    ALLOW_EXIT.store(true, std::sync::atomic::Ordering::Release);
    let restart_app = app.clone();
    app_restart::restart_after_shutdown(
        move || shutdown_device_services(&app),
        move || app_restart::trigger_restart(&restart_app),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_only_whitelisted_windows_settings_and_external_pages() {
        assert_eq!(
            windows_settings_target("bluetooth").unwrap(),
            "ms-settings:bluetooth"
        );
        assert_eq!(
            windows_settings_target("deviceManager").unwrap(),
            "devmgmt.msc"
        );
        assert_eq!(
            windows_settings_target("sound").unwrap(),
            "ms-settings:sound"
        );
        assert_eq!(windows_settings_target("services").unwrap(), "services.msc");
        assert!(windows_settings_target("cmd.exe & calc").is_err());

        assert_eq!(
            resolve_external_page_url("github", None).unwrap(),
            "https://github.com/leowzz/axonkey"
        );
        assert_eq!(
            resolve_external_page_url("releases", None).unwrap(),
            "https://github.com/leowzz/axonkey/releases"
        );
        assert!(resolve_external_page_url("evil", None).is_err());
    }
}
