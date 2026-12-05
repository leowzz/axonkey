mod app_restart;
mod app_storage;
mod audio_service;
mod backup_files;
mod cli_ipc;
mod clipboard_history;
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
#[cfg(target_os = "windows")]
mod windows_driver_devices;
#[cfg(target_os = "windows")]
mod windows_runtime;
#[cfg(target_os = "windows")]
mod windows_vmic;

use audio_service::{AudioServiceManager, AudioServiceStatus, AudioTarget};
use input_service::managed::{
    DeviceManager, Instance as DeviceInstance, Snapshot as DeviceSnapshot,
};
use input_service::mouse::MouseService;
use input_service::{InputService, NativeSettings};
use tauri::{Manager, PhysicalPosition, PhysicalSize};
use tauri_plugin_log::{RotationStrategy, Target, TargetKind, TimezoneStrategy};

const MAIN_WINDOW_LABEL: &str = "main";
const MAIN_WINDOW_WIDTH: f64 = 1180.0;
const MAIN_WINDOW_HEIGHT: f64 = 820.0;
const MAIN_WINDOW_MIN_WIDTH: f64 = 980.0;
const MAIN_WINDOW_MIN_HEIGHT: f64 = 680.0;
const TRAY_SHOW_ID: &str = "tray-show";
const TRAY_QUIT_ID: &str = "tray-quit";
const AUTOSTART_ARG: &str = "--autostart";
const LEGACY_AUTOSTART_MARKER: &str = "autostart-initialized";
const BACKGROUND_AUTOSTART_MARKER: &str = "autostart-background-initialized";
const NATIVE_SETTINGS_CACHE_KEY: &str = "axonkey.native-runtime-settings.v1";
const LEGACY_SETTINGS_KEY: &str = "axonkey.settings.v1";
const AUDIO_SETTINGS_KEY: &str = "axonkey.audio-settings.v2";
const CLI_WINDOW_IDLE_DESTROY_DELAY: std::time::Duration = std::time::Duration::from_secs(20);
#[allow(dead_code)]
const PERMISSION_HELPER_WIDTH: f64 = 368.0;
#[allow(dead_code)]
const PERMISSION_HELPER_HEIGHT: f64 = 356.0;
const RUNTIME_LOG_FILE_BASENAME: &str = "axonkey";
const RUNTIME_LOG_MAX_BYTES: u128 = 5_000_000;
const RUNTIME_LOG_KEEP_FILES: usize = 5;

static ALLOW_EXIT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static CLI_WINDOW_IDLE_EPOCH: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[allow(dead_code)]
#[derive(Clone, Copy)]
struct WindowGeometry {
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    resizable: bool,
    always_on_top: bool,
}

#[allow(dead_code)]
#[derive(Default)]
struct PermissionHelperWindowState(std::sync::Mutex<Option<WindowGeometry>>);

fn initialize_autostart(app: &tauri::AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    use tauri_plugin_autostart::ManagerExt;

    let directory = app.path().app_config_dir()?;
    let marker = directory.join(BACKGROUND_AUTOSTART_MARKER);
    // Apply the default once and migrate legacy entries, preserving user changes.
    if marker.try_exists()? {
        return Ok(());
    }
    std::fs::create_dir_all(&directory)?;
    let autostart = app.autolaunch();
    let was_enabled = autostart.is_enabled()?;
    let legacy_marker = directory.join(LEGACY_AUTOSTART_MARKER);
    let had_legacy_initialization = legacy_marker.try_exists()?;
    let should_be_enabled = !had_legacy_initialization || was_enabled;
    if should_be_enabled {
        autostart.enable()?;
    }
    if should_be_enabled && !autostart.is_enabled()? {
        return Err("Autostart did not become enabled".into());
    }
    std::fs::write(marker, b"initialized\n")?;
    Ok(())
}

fn args_request_autostart<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter()
        .skip(1)
        .any(|arg| arg.as_ref() == AUTOSTART_ARG)
}

fn launched_from_autostart() -> bool {
    args_request_autostart(std::env::args())
}

fn launched_from_cli_request() -> bool {
    std::env::args().any(|arg| arg == cli_ipc::REQUEST_FLAG)
}

#[cfg(any(target_os = "macos", test))]
fn app_bundle_for_executable(executable: &std::path::Path) -> Option<std::path::PathBuf> {
    executable
        .ancestors()
        .find(|path| path.extension().is_some_and(|extension| extension == "app"))
        .map(std::path::Path::to_path_buf)
}

#[cfg(any(target_os = "macos", test))]
fn reveal_target_for_executable(executable: &std::path::Path) -> std::path::PathBuf {
    app_bundle_for_executable(executable).unwrap_or_else(|| executable.to_path_buf())
}

#[cfg(target_os = "macos")]
fn register_cli_command() -> Result<(), String> {
    use std::os::unix::fs::symlink;

    if cfg!(debug_assertions) {
        return Ok(());
    }
    let executable =
        std::env::current_exe().map_err(|error| format!("Cannot locate Axonkey: {error}"))?;
    let Some(bundle) = app_bundle_for_executable(&executable) else {
        return Ok(());
    };
    let cli = bundle.join("Contents/MacOS/axonkey-cli");
    if !cli.is_file() {
        return Err(format!("Bundled CLI was not found at {}", cli.display()));
    }

    let home = std::env::var_os("HOME").ok_or_else(|| "HOME is not available".to_string())?;
    let bin_directory = std::path::PathBuf::from(home).join(".local/bin");
    std::fs::create_dir_all(&bin_directory)
        .map_err(|error| format!("Cannot create {}: {error}", bin_directory.display()))?;
    let link = bin_directory.join("axonkey-cli");

    match std::fs::symlink_metadata(&link) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            let target = std::fs::read_link(&link)
                .map_err(|error| format!("Cannot inspect {}: {error}", link.display()))?;
            if target == cli {
                return Ok(());
            }
            let managed = target
                .to_string_lossy()
                .contains(".app/Contents/MacOS/axonkey-cli");
            if !managed {
                return Err(format!("{} already points to another CLI", link.display()));
            }
            std::fs::remove_file(&link)
                .map_err(|error| format!("Cannot replace {}: {error}", link.display()))?;
        }
        Ok(_) => {
            return Err(format!(
                "{} already exists and is not a symlink",
                link.display()
            ))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("Cannot inspect {}: {error}", link.display())),
    }

    symlink(&cli, &link).map_err(|error| format!("Cannot register {}: {error}", link.display()))
}

#[cfg(target_os = "macos")]
fn apply_permission_helper_mode(
    window: &tauri::WebviewWindow,
    state: &PermissionHelperWindowState,
    enabled: bool,
) -> Result<(), String> {
    if enabled {
        let geometry = WindowGeometry {
            position: window
                .outer_position()
                .map_err(|error| format!("Cannot read window position: {error}"))?,
            size: window
                .outer_size()
                .map_err(|error| format!("Cannot read window size: {error}"))?,
            resizable: window
                .is_resizable()
                .map_err(|error| format!("Cannot read resizable state: {error}"))?,
            always_on_top: window
                .is_always_on_top()
                .map_err(|error| format!("Cannot read always-on-top state: {error}"))?,
        };
        let mut saved = state
            .0
            .lock()
            .map_err(|_| "Permission helper window state is unavailable".to_string())?;
        if saved.is_none() {
            *saved = Some(geometry);
        }
        drop(saved);

        let helper_size =
            tauri::LogicalSize::new(PERMISSION_HELPER_WIDTH, PERMISSION_HELPER_HEIGHT);
        window
            .set_min_size(Some(helper_size))
            .map_err(|error| format!("Cannot set helper minimum size: {error}"))?;
        window
            .set_resizable(false)
            .map_err(|error| format!("Cannot lock helper size: {error}"))?;
        window
            .set_size(helper_size)
            .map_err(|error| format!("Cannot resize permission helper: {error}"))?;
        window
            .set_always_on_top(true)
            .map_err(|error| format!("Cannot keep permission helper visible: {error}"))?;

        if let Some(monitor) = window
            .current_monitor()
            .map_err(|error| format!("Cannot read current monitor: {error}"))?
        {
            let scale = monitor.scale_factor();
            let work_area = monitor.work_area();
            let width = (PERMISSION_HELPER_WIDTH * scale).round() as i32;
            let margin = (20.0 * scale).round() as i32;
            let x = work_area.position.x + work_area.size.width as i32 - width - margin;
            let y = work_area.position.y + margin;
            window
                .set_position(PhysicalPosition::new(x, y))
                .map_err(|error| format!("Cannot position permission helper: {error}"))?;
        }
        window
            .set_focus()
            .map_err(|error| format!("Cannot focus permission helper: {error}"))?;
        return Ok(());
    }

    let geometry = state
        .0
        .lock()
        .map_err(|_| "Permission helper window state is unavailable".to_string())?
        .take();
    if let Some(geometry) = geometry {
        window
            .set_min_size(Some(tauri::LogicalSize::new(980.0, 680.0)))
            .map_err(|error| format!("Cannot restore minimum window size: {error}"))?;
        window
            .set_size(geometry.size)
            .map_err(|error| format!("Cannot restore window size: {error}"))?;
        window
            .set_position(geometry.position)
            .map_err(|error| format!("Cannot restore window position: {error}"))?;
        window
            .set_resizable(geometry.resizable)
            .map_err(|error| format!("Cannot restore resizable state: {error}"))?;
        window
            .set_always_on_top(geometry.always_on_top)
            .map_err(|error| format!("Cannot restore always-on-top state: {error}"))?;
    }
    Ok(())
}

fn ensure_main_window(
    app: &tauri::AppHandle,
    visible: bool,
) -> Result<tauri::WebviewWindow, String> {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        return Ok(window);
    }
    tauri::WebviewWindowBuilder::new(
        app,
        MAIN_WINDOW_LABEL,
        tauri::WebviewUrl::App("index.html".into()),
    )
    .title("Axonkey")
    .inner_size(MAIN_WINDOW_WIDTH, MAIN_WINDOW_HEIGHT)
    .min_inner_size(MAIN_WINDOW_MIN_WIDTH, MAIN_WINDOW_MIN_HEIGHT)
    .resizable(true)
    .visible(visible)
    .build()
    .map_err(|error| error.to_string())
}

fn show_main_window(app: &tauri::AppHandle) {
    CLI_WINDOW_IDLE_EPOCH.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        #[cfg(target_os = "macos")]
        let _ = handle.set_activation_policy(tauri::ActivationPolicy::Regular);

        #[cfg(target_os = "windows")]
        warn_if_isolated_windows_desktop();

        match ensure_main_window(&handle, true) {
            Ok(window) => {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            Err(error) => {
                log::error!(
                    target: "axonkey::runtime",
                    "Failed to open main window: {error}"
                );
            }
        }
    });
}

fn ensure_cli_main_window(app: &tauri::AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let already_exists = handle.get_webview_window(MAIN_WINDOW_LABEL).is_some();
        if let Err(error) = ensure_main_window(&handle, false) {
            log::error!(
                target: "axonkey::cli",
                "Failed to wake main window for CLI request: {error}"
            );
            return;
        }
        cli_ipc::notify_request(&handle);
        if !already_exists {
            schedule_cli_window_recycle(&handle);
        }
    });
}

pub(crate) fn schedule_cli_window_recycle(app: &tauri::AppHandle) {
    let epoch = CLI_WINDOW_IDLE_EPOCH.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
    let recycle_app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(CLI_WINDOW_IDLE_DESTROY_DELAY).await;
        if CLI_WINDOW_IDLE_EPOCH.load(std::sync::atomic::Ordering::Acquire) != epoch {
            return;
        }
        let handle = recycle_app.clone();
        let _ = recycle_app.run_on_main_thread(move || {
            if CLI_WINDOW_IDLE_EPOCH.load(std::sync::atomic::Ordering::Acquire) != epoch {
                return;
            }
            let Some(window) = handle.get_webview_window(MAIN_WINDOW_LABEL) else {
                return;
            };
            if window.is_visible().unwrap_or(true) {
                return;
            }
            log::info!(
                target: "axonkey::cli",
                "Destroying hidden main window after idle CLI request to reclaim WebView memory"
            );
            let _ = window.destroy();
        });
    });
}

// Windows 10/11 Virtual Desktops (Win+Tab) still bind processes to the `Default`
// Win32 desktop. Sandboxes created with `CreateDesktopW` (such as `exebox-*`)
// run without `explorer.exe` / `Shell_TrayWnd`, so windows and tray icons are
// invisible while `tauri_plugin_single_instance` blocks normal desktop launches.
#[cfg(any(target_os = "windows", test))]
fn is_isolated_windows_desktop(name: &str) -> bool {
    let trimmed = name.trim();
    !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("Default")
}

#[cfg(target_os = "windows")]
fn windows_thread_desktop_name() -> Option<String> {
    use windows::Win32::System::Threading::GetCurrentThreadId;

    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetThreadDesktop(dw_thread_id: u32) -> *mut std::ffi::c_void;
        fn GetUserObjectInformationW(
            h_obj: *mut std::ffi::c_void,
            n_index: i32,
            pv_info: *mut std::ffi::c_void,
            n_length: u32,
            lpn_length_needed: *mut u32,
        ) -> i32;
    }

    const UOI_NAME: i32 = 2;
    let mut buf = [0u16; 128];
    let mut needed = 0u32;
    let ok = unsafe {
        let desk = GetThreadDesktop(GetCurrentThreadId());
        !desk.is_null()
            && GetUserObjectInformationW(
                desk,
                UOI_NAME,
                buf.as_mut_ptr().cast(),
                (buf.len() * std::mem::size_of::<u16>()) as u32,
                &mut needed,
            ) != 0
    };
    if !ok {
        return None;
    }
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Some(String::from_utf16_lossy(&buf[..end]))
}

#[cfg(target_os = "windows")]
fn warn_if_isolated_windows_desktop() {
    if let Some(desktop) =
        windows_thread_desktop_name().filter(|name| is_isolated_windows_desktop(name))
    {
        log::warn!(
            target: "axonkey::runtime",
            "Axonkey is running inside an isolated Windows desktop ({desktop}); GUI windows and tray icons will not appear on the main desktop."
        );
    }
}

#[cfg(target_os = "windows")]
fn ensure_interactive_windows_desktop() {
    if std::env::var_os("AXONKEY_ALLOW_ISOLATED_DESKTOP").is_some() {
        return;
    }
    let Some(desktop) =
        windows_thread_desktop_name().filter(|name| is_isolated_windows_desktop(name))
    else {
        return;
    };
    let message = format!(
        "拒绝在隔离的 Windows 桌面 ({desktop}) 中启动 Axonkey：该环境没有主桌面任务栏，窗体与托盘图标均不可见，且继续驻留会占用全局单实例锁与设备通道，导致主桌面也无法打开软件。请改在系统独立终端（如 Win+R 输入 wt 或 powershell）中运行。"
    );
    eprintln!("\n[Axonkey] {message}\n");
    append_early_windows_runtime_log(&message);
    std::process::exit(1);
}

#[cfg(target_os = "windows")]
fn append_early_windows_runtime_log(message: &str) {
    use std::io::Write;

    let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") else {
        return;
    };
    let log_dir = std::path::PathBuf::from(local_app_data)
        .join("com.axonkey.app")
        .join("logs");
    if std::fs::create_dir_all(&log_dir).is_err() {
        return;
    }
    let log_path = log_dir.join(format!("{RUNTIME_LOG_FILE_BASENAME}.log"));
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)
    {
        let _ = writeln!(file, "[ERROR][axonkey::runtime] {message}");
    }
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
fn install_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::{
        menu::{Menu, MenuItem},
        tray::TrayIconBuilder,
    };

    let show = MenuItem::with_id(app, TRAY_SHOW_ID, "显示 Axonkey", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, TRAY_QUIT_ID, "退出 Axonkey", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;
    let tray = TrayIconBuilder::with_id("axonkey-tray")
        .icon(tauri::include_image!("./icons/32x32.png"))
        .tooltip("Axonkey")
        .menu(&menu)
        .on_menu_event(|app, event| {
            if event.id() == TRAY_SHOW_ID {
                show_main_window(app);
            } else if event.id() == TRAY_QUIT_ID {
                ALLOW_EXIT.store(true, std::sync::atomic::Ordering::Release);
                app.exit(0);
            }
        });

    #[cfg(target_os = "windows")]
    let tray = {
        use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};

        tray.show_menu_on_left_click(false)
            .on_tray_icon_event(|tray, event| {
                if matches!(
                    event,
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    }
                ) {
                    show_main_window(tray.app_handle());
                }
            })
    };

    tray.build(app)?;
    Ok(())
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn install_tray(_app: &tauri::App) -> tauri::Result<()> {
    Ok(())
}

#[tauri::command]
fn ping() -> &'static str {
    "ok"
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LogInfo {
    directory: String,
    current_file: String,
}

fn runtime_log_info(app: &tauri::AppHandle) -> Result<LogInfo, String> {
    let directory = app
        .path()
        .app_log_dir()
        .map_err(|error| format!("Cannot resolve the Axonkey log directory: {error}"))?;
    let current_file = directory.join(format!("{RUNTIME_LOG_FILE_BASENAME}.log"));
    Ok(LogInfo {
        directory: directory.to_string_lossy().into_owned(),
        current_file: current_file.to_string_lossy().into_owned(),
    })
}

#[tauri::command]
fn get_log_info(app: tauri::AppHandle) -> Result<LogInfo, String> {
    runtime_log_info(&app)
}

#[tauri::command]
fn open_log_directory(app: tauri::AppHandle) -> Result<LogInfo, String> {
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

#[tauri::command]
fn get_platform() -> &'static str {
    #[cfg(target_os = "windows")]
    return "windows";
    #[cfg(target_os = "macos")]
    return "macos";
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    return "unsupported";
}

#[cfg(target_os = "windows")]
fn find_driver_helper(
    driver: &str,
    action: &str,
    resource_dir: &std::path::Path,
) -> Result<std::path::PathBuf, String> {
    let file_name = match (driver, action) {
        ("legacy", "cleanup" | "status") => "uninstall-old-driver.exe",
        ("input" | "audio", _) => return Err("Unsupported driver action".into()),
        _ => return Err("Unsupported driver kind".into()),
    };

    let mut roots = vec![resource_dir.to_path_buf()];
    if let Ok(current) = std::env::current_dir() {
        roots.push(current.clone());
        if let Some(parent) = current.parent() {
            roots.push(parent.to_path_buf());
        }
    }
    if let Ok(executable) = std::env::current_exe() {
        if let Some(directory) = executable.parent() {
            roots.push(directory.to_path_buf());
        }
    }

    for root in roots {
        for candidate in [root.join(file_name), root.join("scripts").join(file_name)] {
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }

    Err(format!("Driver helper was not found: {file_name}"))
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
enum DriverInstallationState {
    Installed,
    Reinstalled,
    RestartBeforeInstall,
}

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DriverActionResult {
    log_path: String,
    reboot_required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    installation_state: Option<DriverInstallationState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    driver_installed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ManagedDriverUninstallFailure {
    instance_id: String,
    error: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LegacyAudioRemovalResult {
    log_path: String,
    reboot_required: bool,
    error: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ManagedDriverUninstallResult {
    device_count: usize,
    uninstalled_count: usize,
    unbound_count: usize,
    reboot_required: bool,
    failures: Vec<ManagedDriverUninstallFailure>,
}

#[cfg(target_os = "windows")]
fn driver_log_path(
    app: &tauri::AppHandle,
    driver: &str,
    action: &str,
) -> Result<std::path::PathBuf, String> {
    let directory = app
        .path()
        .app_log_dir()
        .map_err(|error| error.to_string())?;
    std::fs::create_dir_all(&directory)
        .map_err(|error| format!("Cannot create the driver log directory: {error}"))?;
    let file_name = if driver == "audio" {
        format!("quarbor-vmic-{action}.log")
    } else if driver == "legacy" {
        "old-driver-uninstall.log".to_string()
    } else if driver == "legacy-audio" {
        "legacy-audio-uninstall.log".to_string()
    } else {
        format!("quarbor-{action}.log")
    };
    Ok(directory.join(file_name))
}

#[cfg(target_os = "macos")]
fn macos_driver_log_path(action: &str) -> Result<std::path::PathBuf, String> {
    let home = std::env::var_os("HOME")
        .ok_or_else(|| "Cannot locate the macOS home directory".to_string())?;
    let directory = std::path::PathBuf::from(home)
        .join("Library")
        .join("Logs")
        .join("Axonkey");
    std::fs::create_dir_all(&directory)
        .map_err(|error| format!("Cannot create the driver log directory: {error}"))?;
    Ok(directory.join(format!("miremotev-{action}.log")))
}

#[cfg(target_os = "macos")]
fn find_macos_driver_package(
    action: &str,
    resource_dir: &std::path::Path,
) -> Result<std::path::PathBuf, String> {
    let file_name = match action {
        "install" => "MiRemoteV2ch-Install.pkg",
        "uninstall" => "MiRemoteV2ch-Uninstall.pkg",
        _ => return Err("Unsupported driver action".into()),
    };
    let mut roots = vec![resource_dir.to_path_buf()];
    if let Ok(current) = std::env::current_dir() {
        roots.push(current.clone());
        roots.push(current.join("src-tauri"));
        if let Some(parent) = current.parent() {
            roots.push(parent.to_path_buf());
        }
    }
    for root in roots {
        for candidate in [
            root.join(file_name),
            root.join("macos").join(file_name),
            root.join("resources").join("macos").join(file_name),
            root.join("src-tauri")
                .join("resources")
                .join("macos")
                .join(file_name),
        ] {
            if candidate.is_file() {
                return candidate
                    .canonicalize()
                    .map_err(|error| format!("Cannot resolve the driver package: {error}"));
            }
        }
    }
    Err(format!(
        "{file_name} was not found. Run `make build-macos-audio` before testing installation."
    ))
}

#[cfg(target_os = "macos")]
fn run_macos_driver_action(
    action: &str,
    resource_dir: &std::path::Path,
) -> Result<DriverActionResult, String> {
    let package = find_macos_driver_package(action, resource_dir)?;
    let log_path = macos_driver_log_path(action)?;
    let script = r#"on run argv
set packagePath to item 1 of argv
return do shell script "/usr/sbin/installer -pkg " & quoted form of packagePath & " -target /" with administrator privileges
end run"#;
    let output = std::process::Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(script)
        .arg(&package)
        .output()
        .map_err(|error| format!("Cannot launch the macOS driver installer: {error}"))?;
    let mut log = format!(
        "Axonkey MiRemoteV 2ch {action}\nPackage: {}\n",
        package.display()
    );
    log.push_str(&String::from_utf8_lossy(&output.stdout));
    log.push_str(&String::from_utf8_lossy(&output.stderr));
    std::fs::write(&log_path, log)
        .map_err(|error| format!("Cannot write the driver log: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "MiRemoteV 2ch {action} was cancelled or failed. Log: {}",
            log_path.display()
        ));
    }
    Ok(DriverActionResult {
        log_path: log_path.to_string_lossy().into_owned(),
        reboot_required: false,
        installation_state: None,
        ..Default::default()
    })
}

#[cfg(target_os = "windows")]
fn run_driver_action(
    app: &tauri::AppHandle,
    driver: &str,
    action: &str,
    resource_dir: &std::path::Path,
) -> Result<DriverActionResult, String> {
    use std::os::windows::process::CommandExt;
    use std::process::Stdio;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let log_path = driver_log_path(app, driver, action)?;
    let started = format!(
        "Axonkey {driver} driver {action} requested: {:?}\r\n",
        std::time::SystemTime::now()
    );
    std::fs::write(&log_path, started)
        .map_err(|error| format!("Cannot initialize the driver log: {error}"))?;

    let helper = find_driver_helper(driver, action, resource_dir).map_err(|error| {
        let _ = std::fs::write(&log_path, format!("ERROR: {error}\r\n"));
        format!("{error}. Log: {}", log_path.display())
    })?;
    let _ = std::fs::OpenOptions::new()
        .append(true)
        .open(&log_path)
        .and_then(|mut file| {
            use std::io::Write;
            writeln!(file, "Helper: {}", helper.display())
        });
    let mut command = std::process::Command::new(&helper);
    command
        .arg("--confirmed")
        .arg("--headless")
        .arg("--log-path")
        .arg(&log_path);
    command.creation_flags(CREATE_NO_WINDOW);
    let output = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|error| {
            let message = format!("Cannot launch the driver helper: {error}");
            let _ = std::fs::write(&log_path, format!("ERROR: {message}\r\n"));
            format!("{message}. Log: {}", log_path.display())
        })?;

    if let Ok(mut log) = std::fs::OpenOptions::new().append(true).open(&log_path) {
        use std::io::Write;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        if !stdout.trim().is_empty() {
            let _ = writeln!(log, "stdout:\r\n{stdout}");
        }
        if !stderr.trim().is_empty() {
            let _ = writeln!(log, "stderr:\r\n{stderr}");
        }
    }

    if !output.status.success() {
        let exit_code = output
            .status
            .code()
            .map_or_else(|| "unknown".to_string(), |code| code.to_string());
        let detail = std::fs::read_to_string(&log_path)
            .ok()
            .and_then(|contents| {
                let lines = contents
                    .lines()
                    .filter(|line| !line.trim().is_empty())
                    .rev()
                    .take(3)
                    .collect::<Vec<_>>();
                if lines.is_empty() {
                    None
                } else {
                    let mut text = lines.into_iter().rev().collect::<Vec<_>>().join(" | ");
                    if text.len() > 800 {
                        text = text.chars().take(800).collect();
                        text.push('…');
                    }
                    Some(text)
                }
            });
        let detail_suffix = detail
            .map(|text| format!(" 详情: {text}."))
            .unwrap_or_default();
        return Err(format!(
            "Driver {action} failed with exit code {exit_code}.{detail_suffix} Log: {}",
            log_path.display(),
        ));
    }

    Ok(DriverActionResult {
        log_path: log_path.to_string_lossy().into_owned(),
        reboot_required: true,
        installation_state: None,
        ..Default::default()
    })
}

#[tauri::command]
async fn probe_legacy_audio_driver(_app: tauri::AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        let resources = _app
            .path()
            .resource_dir()
            .map_err(|error| error.to_string())?;
        tauri::async_runtime::spawn_blocking(move || windows_vmic::legacy::probe(&resources))
            .await
            .map_err(|error| error.to_string())?
    }
    #[cfg(not(target_os = "windows"))]
    Ok(false)
}

#[tauri::command]
async fn uninstall_legacy_audio_driver(
    _app: tauri::AppHandle,
) -> Result<LegacyAudioRemovalResult, String> {
    #[cfg(target_os = "windows")]
    {
        let resources = _app
            .path()
            .resource_dir()
            .map_err(|error| error.to_string())?;
        tauri::async_runtime::spawn_blocking(move || {
            let log_path = driver_log_path(&_app, "legacy-audio", "uninstall")?;
            windows_vmic::legacy::uninstall(&resources, &log_path)
        })
        .await
        .map_err(|error| error.to_string())?
    }
    #[cfg(not(target_os = "windows"))]
    Err("旧版虚拟声卡清理仅支持 Windows。".into())
}

#[tauri::command]
async fn launch_driver_action(
    _app: tauri::AppHandle,
    driver: String,
    action: String,
) -> Result<DriverActionResult, String> {
    if driver != "audio" {
        return Err("Unsupported driver kind".into());
    }
    if !matches!(action.as_str(), "install" | "uninstall") {
        return Err("Unsupported driver action".into());
    }
    log::info!(target: "axonkey::runtime", "Driver action requested: {driver}/{action}");

    #[cfg(target_os = "windows")]
    {
        use tauri::Manager;

        let resource_dir = _app
            .path()
            .resource_dir()
            .map_err(|error| format!("Cannot resolve bundled resources: {error}"))?;
        tauri::async_runtime::spawn_blocking(move || {
            let log_path = driver_log_path(&_app, "audio", &action)?;
            windows_vmic::installer::run(&resource_dir, &action, &log_path)
        })
        .await
        .map_err(|error| format!("Driver task failed unexpectedly: {error}"))?
    }

    #[cfg(target_os = "macos")]
    {
        if driver != "audio" {
            return Err("macOS uses system permissions instead of an input driver".into());
        }
        let resource_dir = _app
            .path()
            .resource_dir()
            .map_err(|error| format!("Cannot resolve bundled resources: {error}"))?;
        let action_for_task = action.clone();
        _app.state::<AudioServiceManager>().pause(None);
        let task_result = tauri::async_runtime::spawn_blocking(move || {
            run_macos_driver_action(&action_for_task, &resource_dir)
        })
        .await;
        _app.state::<AudioServiceManager>().resume(None);
        let result =
            task_result.map_err(|error| format!("Driver task failed unexpectedly: {error}"))??;
        Ok(result)
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = _app;
        let _ = driver;
        let _ = action;
        Err("Driver installation is only supported on Windows and macOS".into())
    }
}

#[cfg(target_os = "windows")]
fn run_device_driver_action(
    app: &tauri::AppHandle,
    action: &str,
    resource_dir: &std::path::Path,
    target: &str,
) -> Result<DriverActionResult, String> {
    let log_path = driver_log_path(app, "input", action)?;
    std::fs::write(
        &log_path,
        format!(
            "Axonkey device driver {action} requested for {target:?}: {:?}\r\n",
            std::time::SystemTime::now()
        ),
    )
    .map_err(|error| format!("Cannot initialize the driver log: {error}"))?;
    let reply = quarbor_installer::run_for_device(action, resource_dir, target, &log_path)?;
    Ok(DriverActionResult {
        log_path: log_path.to_string_lossy().into_owned(),
        reboot_required: reply.reboot_required || reply.exit_code == 3010,
        installation_state: reply.installation_state,
        ..Default::default()
    })
}

#[cfg(target_os = "windows")]
fn run_uninstall_all_driver_action(
    app: &tauri::AppHandle,
    resource_dir: &std::path::Path,
) -> Result<DriverActionResult, String> {
    let log_path = driver_log_path(app, "input", "uninstall-all")?;
    std::fs::write(
        &log_path,
        format!(
            "Axonkey device driver uninstall-all requested: {:?}\r\n",
            std::time::SystemTime::now()
        ),
    )
    .map_err(|error| format!("Cannot initialize the driver log: {error}"))?;
    let exe = quarbor_installer::find(resource_dir)?;
    let reply = quarbor_installer::invoke(&exe, "uninstall-all", None, Some(&log_path))?;
    Ok(DriverActionResult {
        log_path: log_path.to_string_lossy().into_owned(),
        reboot_required: reply.reboot_required || reply.exit_code == 3010,
        installation_state: None,
        ..Default::default()
    })
}

#[tauri::command]
async fn install_device_driver(
    _app: tauri::AppHandle,
    instance_id: String,
) -> Result<DriverActionResult, String> {
    #[cfg(target_os = "windows")]
    {
        use tauri::Manager;

        if is_axonkey_mobile_instance(&_app, Some(&instance_id)) {
            let resource_dir = _app
                .path()
                .resource_dir()
                .map_err(|error| format!("Cannot resolve bundled resources: {error}"))?;
            let app_for_task = _app.clone();
            return tauri::async_runtime::spawn_blocking(move || {
                let log_path = driver_log_path(&app_for_task, "input", "mobile-vhid-install")?;
                mobile_host::windows_vhid::run_admin_action("install", &resource_dir, &log_path)
            })
            .await
            .map_err(|error| format!("Driver task failed unexpectedly: {error}"))?;
        }

        let target = resolve_quarbor_target(&_app, &instance_id)?;
        let resource_dir = _app
            .path()
            .resource_dir()
            .map_err(|error| format!("Cannot resolve bundled resources: {error}"))?;
        let target_for_store = target.clone();
        let app_for_task = _app.clone();
        let result = tauri::async_runtime::spawn_blocking(move || {
            run_device_driver_action(&app_for_task, "install", &resource_dir, &target)
        })
        .await
        .map_err(|error| format!("Driver task failed unexpectedly: {error}"))??;
        _app.state::<DeviceManager>()
            .remember_quarbor_target(&instance_id, &target_for_store)?;
        Ok(result)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (_app, instance_id);
        Err("设备驱动安装仅支持 Windows".into())
    }
}

#[tauri::command]
async fn unbind_device_instance(
    app: tauri::AppHandle,
    instance_id: String,
) -> Result<DeviceSnapshot, String> {
    #[cfg(target_os = "windows")]
    {
        use tauri::Manager;

        if is_axonkey_mobile_instance(&app, Some(&instance_id)) {
            let remaining_other_mobile = app
                .state::<DeviceManager>()
                .snapshot()
                .store
                .instances
                .iter()
                .any(|inst| inst.kind == "axonkeyMobile" && inst.id != instance_id);
            if !remaining_other_mobile
                && mobile_host::windows_vhid::probe_standalone_vhid_exists().unwrap_or(false)
            {
                let resource_dir = app
                    .path()
                    .resource_dir()
                    .map_err(|error| format!("Cannot resolve bundled resources: {error}"))?;
                let app_for_task = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let log_path =
                        driver_log_path(&app_for_task, "input", "mobile-vhid-uninstall")?;
                    mobile_host::windows_vhid::run_admin_action(
                        "uninstall",
                        &resource_dir,
                        &log_path,
                    )
                })
                .await
                .map_err(|error| format!("Driver task failed unexpectedly: {error}"))??;
            }
        } else if let Some(target) = resolve_installed_quarbor_target(&app, &instance_id)? {
            let resource_dir = app
                .path()
                .resource_dir()
                .map_err(|error| format!("Cannot resolve bundled resources: {error}"))?;
            let app_for_task = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                run_device_driver_action(&app_for_task, "uninstall", &resource_dir, &target)
            })
            .await
            .map_err(|error| format!("Driver task failed unexpectedly: {error}"))??;
        }

        let manager = app.state::<DeviceManager>();
        let mut snapshot = manager.unbind(&instance_id)?;
        app.state::<AudioServiceManager>()
            .sync_instances(&audio_targets(&snapshot));
        enrich_device_snapshot_with_app(&app, &mut snapshot);
        return Ok(snapshot);
    }
    #[cfg(not(target_os = "windows"))]
    {
        use tauri::Manager;
        let manager = app.state::<DeviceManager>();
        let mut snapshot = manager.unbind(&instance_id)?;
        app.state::<AudioServiceManager>()
            .sync_instances(&audio_targets(&snapshot));
        enrich_device_snapshot_with_app(&app, &mut snapshot);
        Ok(snapshot)
    }
}

#[tauri::command]
async fn uninstall_bound_device_drivers(
    app: tauri::AppHandle,
) -> Result<ManagedDriverUninstallResult, String> {
    #[cfg(target_os = "windows")]
    {
        use tauri::Manager;

        let mobile_vhid_exists =
            mobile_host::windows_vhid::probe_standalone_vhid_exists().unwrap_or(false);
        let targets = app
            .state::<DeviceManager>()
            .snapshot()
            .store
            .instances
            .iter()
            .filter(|instance| {
                supports_quarbor(&instance.kind)
                    && (instance.binding.is_some()
                        || (instance.kind == "axonkeyMobile" && mobile_vhid_exists))
            })
            .map(|instance| (instance.id.clone(), instance.binding.is_some()))
            .collect::<Vec<_>>();
        let resource_dir = app
            .path()
            .resource_dir()
            .map_err(|error| format!("Cannot resolve bundled resources: {error}"))?;
        let manager = app.state::<DeviceManager>();
        let mut result = ManagedDriverUninstallResult {
            device_count: 0,
            uninstalled_count: 0,
            unbound_count: 0,
            reboot_required: false,
            failures: Vec::new(),
        };
        result.device_count = targets.len();
        if targets.is_empty() && !mobile_vhid_exists {
            return Ok(result);
        }

        // The global action must release every per-device pipe and remove any
        // standalone Axonkey Mobile virtual output node BEFORE `--uninstall-all`
        // so the installer never rejects an unassociated output node and can purge
        // the Driver Store package cleanly.
        input_service::mobile_quarbor::pause();
        manager.pause_for_driver_migration();
        let app_for_task = app.clone();
        let action_result = tauri::async_runtime::spawn_blocking(move || {
            let mut mobile_reboot = false;
            if mobile_vhid_exists {
                let vhid_log =
                    driver_log_path(&app_for_task, "input", "mobile-vhid-uninstall-all")?;
                let vhid_res = mobile_host::windows_vhid::run_admin_action(
                    "uninstall",
                    &resource_dir,
                    &vhid_log,
                )?;
                mobile_reboot = vhid_res.reboot_required;
            }
            let mut action = run_uninstall_all_driver_action(&app_for_task, &resource_dir)?;
            action.reboot_required |= mobile_reboot;
            Ok::<DriverActionResult, String>(action)
        })
        .await;
        mobile_host::windows_vhid::invalidate_probe_cache();
        manager.resume_after_driver_migration();
        input_service::mobile_quarbor::resume();
        let action =
            action_result.map_err(|error| format!("Driver task failed unexpectedly: {error}"))?;

        match action {
            Ok(action) => {
                result.uninstalled_count = result.device_count;
                result.reboot_required = action.reboot_required;
                for (instance_id, has_physical_binding) in targets {
                    if !has_physical_binding {
                        continue;
                    }
                    match manager.unbind(&instance_id) {
                        Ok(_) => result.unbound_count += 1,
                        Err(error) => result
                            .failures
                            .push(ManagedDriverUninstallFailure { instance_id, error }),
                    }
                }
            }
            Err(error) => {
                result.failures = targets
                    .into_iter()
                    .map(|(instance_id, _)| ManagedDriverUninstallFailure {
                        instance_id,
                        error: error.clone(),
                    })
                    .collect();
            }
        }
        if result.unbound_count > 0 {
            let snapshot = manager.snapshot();
            app.state::<AudioServiceManager>()
                .sync_instances(&audio_targets(&snapshot));
        }
        return Ok(result);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        Err("设备驱动卸载仅支持 Windows".into())
    }
}

#[tauri::command]
fn open_windows_settings(page: String) -> Result<(), String> {
    let target = match page.as_str() {
        "bluetooth" => "ms-settings:bluetooth",
        "deviceManager" => "devmgmt.msc",
        "sound" => "ms-settings:sound",
        "services" => "services.msc",
        _ => return Err("Unsupported settings page".into()),
    };
    log::info!(target: "axonkey::runtime", "Opening Windows settings page: {page}");

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .arg("/C")
            .arg("start")
            .arg("")
            .arg(target)
            .spawn()
            .map_err(|error| format!("Cannot open Windows settings: {error}"))?;
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = target;
        Err("Windows settings are only available on Windows".into())
    }
}

#[tauri::command]
fn open_system_settings(page: String) -> Result<(), String> {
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
fn set_permission_helper_mode(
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
        let _ = app;
        let _ = state;
        let _ = enabled;
        Err("Permission helper mode is only available on macOS".into())
    }
}

#[tauri::command]
fn reveal_current_app() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let executable = std::env::current_exe()
            .map_err(|error| format!("Cannot locate the current executable: {error}"))?;
        let target = reveal_target_for_executable(&executable);
        let output = std::process::Command::new("/usr/bin/open")
            .arg("-R")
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
fn start_current_app_drag(app: tauri::AppHandle) -> Result<(), String> {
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
fn request_macos_permission(kind: String) -> Result<bool, String> {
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
fn open_external_url(url: String) -> Result<(), String> {
    if let Ok(parsed) = tauri::Url::parse(&url) {
        log::info!(
            target: "axonkey::runtime",
            "Opening external URL host={}",
            parsed.host_str().unwrap_or("")
        );
    }
    input_service::launch::open_website(&url)
}

#[tauri::command]
fn open_external_page(page: String, ticket: Option<String>) -> Result<(), String> {
    let url = match page.as_str() {
        "github" => "https://github.com/leowzz/axonkey".to_owned(),
        "releases" => "https://github.com/leowzz/axonkey/releases".to_owned(),
        "console" => relay::console_url(ticket.as_deref().unwrap_or(""))?,
        _ => return Err("Unsupported external page".into()),
    };
    log::info!(target: "axonkey::runtime", "Opening external page: {page}");

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .arg("/C")
            .arg("start")
            .arg("")
            .arg(url)
            .spawn()
            .map_err(|error| format!("Cannot open the external page: {error}"))?;
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("open")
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

#[derive(serde::Serialize)]
struct SystemProbe {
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

#[cfg(target_os = "windows")]
fn supports_quarbor(kind: &str) -> bool {
    devices::descriptor_registry::descriptor_for_kind(kind).is_some()
        && !devices::descriptor_registry::uses_vendor_usb_hid(kind)
}

#[cfg(target_os = "windows")]
fn resolve_quarbor_target(app: &tauri::AppHandle, instance_id: &str) -> Result<String, String> {
    use tauri::Manager;

    let snapshot = app.state::<DeviceManager>().snapshot();
    let instance = snapshot
        .store
        .instances
        .iter()
        .find(|instance| instance.id == instance_id && supports_quarbor(&instance.kind))
        .ok_or_else(|| "未找到要安装驱动的设备实例。".to_string())?;
    if instance.binding.is_none() {
        return Err("请先绑定物理设备。".into());
    }
    let devices = windows_driver_devices::list_present()?;
    input_service::managed::driver_target(
        instance,
        &snapshot.store.instances,
        &snapshot.discovered,
        &devices,
    )
    .map(|(target, _)| target)
    .ok_or_else(|| "未找到该设备对应的 Quarbor 设备节点，请先连接并唤醒设备。".into())
}

#[cfg(target_os = "windows")]
fn resolve_installed_quarbor_target(
    app: &tauri::AppHandle,
    instance_id: &str,
) -> Result<Option<String>, String> {
    use tauri::Manager;

    let snapshot = app.state::<DeviceManager>().snapshot();
    let instance = snapshot
        .store
        .instances
        .iter()
        .find(|instance| instance.id == instance_id)
        .ok_or_else(|| "未找到要解除绑定的设备实例。".to_string())?;
    if !supports_quarbor(&instance.kind) || instance.binding.is_none() {
        return Ok(None);
    }
    let devices = windows_driver_devices::list()?;
    Ok(input_service::managed::driver_target(
        instance,
        &snapshot.store.instances,
        &snapshot.discovered,
        &devices,
    )
    .filter(|(_, installed)| *installed)
    .map(|(target, _)| target))
}

fn is_axonkey_mobile_instance(app: &tauri::AppHandle, instance_id: Option<&str>) -> bool {
    let Some(id) = instance_id else {
        return false;
    };
    app.try_state::<DeviceManager>().is_some_and(|manager| {
        manager
            .snapshot()
            .store
            .instances
            .iter()
            .any(|inst| inst.id == id && inst.kind == "axonkeyMobile")
    })
}

#[tauri::command]
fn probe_audio_available(
    instance_id: Option<String>,
    audio_service: tauri::State<'_, AudioServiceManager>,
    app: tauri::AppHandle,
) -> Result<bool, String> {
    if is_axonkey_mobile_instance(&app, instance_id.as_deref()) {
        if let Some(mobile_host) = app.try_state::<mobile_host::MobileHostHandle>() {
            return Ok(mobile_host.audio_status_and_level().0.driver_installed);
        }
    }
    #[cfg(target_os = "windows")]
    {
        audio_service.refresh(instance_id.as_deref());
        Ok(audio_service
            .status(instance_id.as_deref())
            .driver_installed)
    }

    #[cfg(target_os = "macos")]
    {
        Ok(audio_service
            .status(instance_id.as_deref())
            .driver_installed)
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = audio_service;
        Ok(false)
    }
}

#[tauri::command]
async fn probe_windows_audio_driver(app: tauri::AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        let resources = app
            .path()
            .resource_dir()
            .map_err(|error| error.to_string())?;
        tauri::async_runtime::spawn_blocking(move || windows_vmic::installer::probe(&resources))
            .await
            .map_err(|error| format!("虚拟麦克风检测任务失败：{error}"))?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        Err("Quarbor 虚拟麦克风驱动管理仅支持 Windows".into())
    }
}

#[tauri::command]
fn probe_audio_state(
    instance_id: Option<String>,
    audio_service: tauri::State<'_, AudioServiceManager>,
    app: tauri::AppHandle,
) -> AudioServiceStatus {
    if is_axonkey_mobile_instance(&app, instance_id.as_deref()) {
        if let Some(mobile_host) = app.try_state::<mobile_host::MobileHostHandle>() {
            return mobile_host.audio_status_and_level().0;
        }
    }
    audio_service.refresh(instance_id.as_deref());
    audio_service.status(instance_id.as_deref())
}

pub(crate) fn audio_targets(snapshot: &DeviceSnapshot) -> Vec<AudioTarget> {
    snapshot
        .store
        .instances
        .iter()
        .filter(|instance| instance.binding.is_some())
        .filter(|instance| cfg!(windows) || instance.kind != "rmfTx800c")
        .filter(
            |instance| match devices::descriptor_registry::voice_engine(&instance.kind) {
                Some("rc003-atvv" | "tcl-rc902v-atvv") => true,
                Some("cmiot-a15.g7221" | "obe-rcu-r5.sbc" | "tcl-rc802a.ico") => {
                    cfg!(any(windows, target_os = "macos"))
                }
                _ => false,
            },
        )
        .filter_map(|instance| {
            let bound_device = instance.binding.as_ref().and_then(|binding| {
                snapshot
                    .discovered
                    .iter()
                    .find(|device| &device.id == binding)
            });
            let information_ok =
                !devices::descriptor_registry::requires_information(&instance.kind)
                    || bound_device.is_none_or(|device| {
                        devices::descriptor_registry::matches_information(
                            &instance.kind,
                            device.vendor_id,
                            device.product_id,
                            device.device_info.model_number.as_deref(),
                            device.device_info.manufacturer.as_deref(),
                            device.device_info.software_revision.as_deref(),
                        )
                    });
            let voice_target =
                if matches!(
                    devices::descriptor_registry::voice_engine(&instance.kind),
                    Some("rc003-atvv" | "tcl-rc902v-atvv")
                ) {
                    Some(instance.voice_target.clone().or_else(|| {
                        bound_device.and_then(|device| device.bluetooth_address.clone())
                    })?)
                } else {
                    None
                };
            Some(AudioTarget {
                instance_id: instance.id.clone(),
                kind: instance.kind.clone(),
                voice_target,
                gain_db: instance.audio_gain_db,
                recording_mode: instance.cmiot_a15_recording_mode,
                enabled: instance.enabled && information_ok,
            })
        })
        .collect()
}

#[tauri::command]
async fn restart_audio_service(
    app: tauri::AppHandle,
    instance_id: Option<String>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use tauri::Manager;
        tauri::async_runtime::spawn_blocking(move || {
            app.state::<AudioServiceManager>()
                .restart(instance_id.as_deref())
        })
        .await
        .map_err(|error| format!("音频重启失败：{error}"))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, instance_id);
        Err("手动重启虚拟麦克风仅支持 macOS".into())
    }
}

#[tauri::command]
async fn open_signal_monitor(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if let Some(window) = app.get_webview_window("signal-monitor") {
            window.unminimize().map_err(|e| e.to_string())?;
            window.show().map_err(|e| e.to_string())?;
            return window.set_focus().map_err(|e| e.to_string());
        }
        tauri::WebviewWindowBuilder::new(
            &app,
            "signal-monitor",
            tauri::WebviewUrl::App("bluetooth-signal.html".into()),
        )
        .title("语音链路监测 · Axonkey")
        .inner_size(1080.0, 760.0)
        .min_inner_size(680.0, 540.0)
        .build()
        .map_err(|e| format!("无法打开语音链路监测：{e}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("语音链路监测目前仅支持 macOS".into())
    }
}

#[tauri::command]
async fn get_signal_monitor_state(
    app: tauri::AppHandle,
    instance_id: Option<String>,
    after: Option<u64>,
    clear: Option<bool>,
) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || {
            app.state::<AudioServiceManager>().signal_snapshot(
                instance_id.as_deref(),
                after,
                clear.unwrap_or(false),
            )
        })
        .await
        .map_err(|e| format!("无法读取监测数据：{e}"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, instance_id, after, clear);
        Err("语音链路监测目前仅支持 macOS".into())
    }
}

#[tauri::command]
async fn export_signal_monitor(
    window: tauri::WebviewWindow,
    content: String,
) -> Result<bool, String> {
    use tauri_plugin_dialog::DialogExt;
    if content.len() > 4_000_000 {
        return Err("导出数据过大，请缩短采集时间后重试".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_file_name("语音链路监测读数.csv")
            .add_filter("CSV", &["csv"])
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let path = path
            .into_path()
            .map_err(|e| format!("无法使用所选位置：{e}"))?;
        std::fs::write(path, content).map_err(|e| format!("无法保存读数：{e}"))?;
        Ok(true)
    })
    .await
    .map_err(|e| format!("导出失败：{e}"))?
}

#[tauri::command]
fn get_audio_test_state(
    instance_id: Option<String>,
    audio_service: tauri::State<'_, AudioServiceManager>,
    app: tauri::AppHandle,
) -> (AudioServiceStatus, audio_service::AudioLevel) {
    if is_axonkey_mobile_instance(&app, instance_id.as_deref()) {
        if let Some(mobile_host) = app.try_state::<mobile_host::MobileHostHandle>() {
            return mobile_host.audio_status_and_level();
        }
    }
    (
        audio_service.status(instance_id.as_deref()),
        audio_service.level(instance_id.as_deref()),
    )
}

#[tauri::command]
fn get_audio_level(
    instance_id: Option<String>,
    audio_service: tauri::State<'_, AudioServiceManager>,
    app: tauri::AppHandle,
) -> audio_service::AudioLevel {
    if is_axonkey_mobile_instance(&app, instance_id.as_deref()) {
        if let Some(mobile_host) = app.try_state::<mobile_host::MobileHostHandle>() {
            return mobile_host.audio_status_and_level().1;
        }
    }
    audio_service.level(instance_id.as_deref())
}

#[tauri::command]
fn set_audio_stretch_compensation(
    enabled: bool,
    instance_id: Option<String>,
    audio_service: tauri::State<'_, AudioServiceManager>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        audio_service.set_stretch_compensation(instance_id.as_deref(), enabled)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (enabled, instance_id, audio_service);
        Err("拉伸补偿实验仅支持 macOS".into())
    }
}

#[tauri::command]
fn set_audio_gain(
    gain: i16,
    instance_id: Option<String>,
    audio_service: tauri::State<'_, AudioServiceManager>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    if is_axonkey_mobile_instance(&app, instance_id.as_deref()) {
        if let Some(mobile_host) = app.try_state::<mobile_host::MobileHostHandle>() {
            mobile_host.set_audio_gain_db(gain);
        }
        return Ok(());
    }
    audio_service.set_gain_db(instance_id.as_deref(), gain)
}

#[tauri::command]
fn refresh_device_information(
    binding: String,
    manager: tauri::State<'_, DeviceManager>,
    app: tauri::AppHandle,
) -> Result<DeviceSnapshot, String> {
    let mut snapshot = manager.refresh_information(&binding)?;
    enrich_device_snapshot_with_app(&app, &mut snapshot);
    Ok(snapshot)
}

#[tauri::command]
async fn toggle_device_recording(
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
async fn restart_app(app: tauri::AppHandle) -> Result<(), String> {
    ALLOW_EXIT.store(true, std::sync::atomic::Ordering::Release);
    let restart_app = app.clone();
    app_restart::restart_after_shutdown(
        move || shutdown_device_services(&app),
        move || restart_app.request_restart(),
    )
    .await
}

fn shutdown_device_services(app: &tauri::AppHandle) {
    device_capture::set_workbench_active(false);
    let _ = device_capture::stop_session();
    if let Some(mobile_host) = app.try_state::<mobile_host::MobileHostHandle>() {
        mobile_host.shutdown();
    }
    #[cfg(windows)]
    input_service::mobile_quarbor::pause();
    if let Some(service) = app.try_state::<DeviceManager>() {
        service.shutdown();
    }
    if let Some(service) = app.try_state::<MouseService>() {
        service.shutdown();
    }
    #[cfg(windows)]
    if let Some(service) = app.try_state::<InputService>() {
        service.shutdown();
    }
}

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

#[tauri::command]
async fn capture_set_workbench_active(app: tauri::AppHandle, active: bool) -> Result<bool, String> {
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
async fn capture_list_candidates(
    include_gatt: Option<bool>,
) -> Result<Vec<device_capture::CaptureCandidate>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        device_capture::list_candidates(include_gatt.unwrap_or(false))
    })
    .await
    .map_err(|error| format!("枚举采集设备任务异常：{error}"))?
}

#[tauri::command]
async fn capture_attach_driver(
    app: tauri::AppHandle,
    instance_id: String,
    allow_caution: Option<bool>,
) -> Result<device_capture::CaptureDriverActionResult, String> {
    pause_managed_pipes_for_capture(&app);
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
    resume_managed_pipes_after_capture(&app);
    task_result.map_err(|error| format!("挂载拦截驱动任务异常：{error}"))?
}

#[tauri::command]
async fn capture_detach_driver(
    app: tauri::AppHandle,
    instance_id: String,
) -> Result<device_capture::CaptureDriverActionResult, String> {
    pause_managed_pipes_for_capture(&app);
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
    resume_managed_pipes_after_capture(&app);
    task_result.map_err(|error| format!("恢复系统驱动任务异常：{error}"))?
}

#[tauri::command]
fn capture_parse_draft_svg(
    svg_content: String,
) -> Result<device_capture::ParsedCaptureDraft, String> {
    device_capture::parse_draft_svg(&svg_content)
}

#[tauri::command]
async fn capture_start_session(
    app: tauri::AppHandle,
    target_id: String,
    instance_id: String,
    passthrough_standard_keys: Option<bool>,
) -> Result<device_capture::CaptureSessionStatus, String> {
    use tauri::Emitter;

    pause_managed_pipes_for_capture(&app);
    let app_for_events = app.clone();
    let sink = std::sync::Arc::new(move |event: device_capture::CaptureEvent| {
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
    let task_result = tauri::async_runtime::spawn_blocking(move || {
        device_capture::start_session(
            target_id,
            instance_id,
            passthrough_standard_keys.unwrap_or(false),
            sink,
        )
    })
    .await
    .map_err(|error| format!("启动输入采集任务异常：{error}"))?;

    if task_result.is_err() {
        resume_managed_pipes_after_capture(&app);
    }
    task_result
}

#[tauri::command]
async fn capture_stop_session(app: tauri::AppHandle) -> Result<bool, String> {
    let result = tauri::async_runtime::spawn_blocking(device_capture::stop_session)
        .await
        .map_err(|error| format!("停止输入采集任务异常：{error}"))?;
    resume_managed_pipes_after_capture(&app);
    result
}

#[tauri::command]
fn capture_arm_key(input_id: Option<String>) -> Result<bool, String> {
    device_capture::arm_key(input_id)
}

#[tauri::command]
fn capture_set_live_preview_svg(svg_content: Option<String>) -> Result<bool, String> {
    device_capture::set_live_preview_svg(svg_content)
}

#[tauri::command]
fn capture_compile_svg(
    draft_svg: String,
    candidate: Option<device_capture::CaptureCandidate>,
    samples: Vec<device_capture::CapturedKeySample>,
    target_status: Option<String>,
) -> Result<device_capture::CompiledCaptureResult, String> {
    device_capture::compile_svg(
        &draft_svg,
        candidate.as_ref(),
        &samples,
        target_status.as_deref(),
    )
}

#[tauri::command]
fn capture_save_export(
    svg_path: String,
    svg_content: String,
    markdown_path: Option<String>,
    markdown_content: Option<String>,
) -> Result<bool, String> {
    device_capture::save_export(
        &svg_path,
        &svg_content,
        markdown_path.as_deref(),
        markdown_content.as_deref(),
    )
}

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

fn enrich_device_snapshot_with_app(app: &tauri::AppHandle, snapshot: &mut DeviceSnapshot) {
    if let Some(audio_service) = app.try_state::<AudioServiceManager>() {
        apply_gatt_recording_status(snapshot, &audio_service);
    }
    if let Some(mobile_host) = app.try_state::<mobile_host::MobileHostHandle>() {
        mobile_host.enrich_device_snapshot(snapshot);
    }
}

#[tauri::command]
async fn device_snapshot(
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
fn sync_cloud_device_descriptors(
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

#[tauri::command]
fn install_local_custom_device(
    app: tauri::AppHandle,
    svg_content: String,
    markdown_content: Option<String>,
) -> Result<devices::descriptor_registry::LocalCustomDeviceEntry, String> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法获取应用数据目录：{error}"))?;
    let (entry, changed) = devices::descriptor_registry::install_local_custom_descriptor(
        &app_data_dir,
        &svg_content,
        markdown_content.as_deref(),
    )?;
    if changed {
        if let Some(manager) = app.try_state::<DeviceManager>() {
            let snapshot = manager.refresh_descriptors();
            if let Some(audio_service) = app.try_state::<AudioServiceManager>() {
                audio_service.sync_instances(&audio_targets(&snapshot));
            }
        }
    }
    Ok(entry)
}

#[tauri::command]
fn list_local_custom_devices(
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
async fn open_local_custom_devices_dir(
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
fn put_device_instance(
    revision: u64,
    instance: DeviceInstance,
    manager: tauri::State<'_, DeviceManager>,
    audio_service: tauri::State<'_, AudioServiceManager>,
    app: tauri::AppHandle,
) -> Result<DeviceSnapshot, String> {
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
fn remove_device_instance(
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
fn render_kivo_oled_preview(line1: String, line2: String) -> Vec<u8> {
    devices::kivo_k18_lite::font::render_two_lines_128x32(&line1, &line2).to_vec()
}

#[tauri::command]
fn reorder_device_instances(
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

#[tauri::command]
fn update_input_settings(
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
fn write_mapping_file(path: String, content: String) -> Result<(), String> {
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

#[tauri::command]
async fn probe_system_state(app: tauri::AppHandle) -> Result<SystemProbe, String> {
    use tauri::Manager;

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
fn dismiss_microphone_driver_warning() -> bool {
    #[cfg(target_os = "windows")]
    {
        windows_vmic::dismiss_microphone_driver_warning()
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

#[cfg(any(target_os = "macos", test))]
fn rc003_connected(input_connected: bool, bluetooth_connected: bool) -> bool {
    input_connected || bluetooth_connected
}

fn start_device_services(app: &tauri::AppHandle) -> Result<(), String> {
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "windows")]
    if let Some(exit_code) = mobile_host::windows_vhid::maybe_run_from_cli_args() {
        std::process::exit(exit_code);
    }

    #[cfg(target_os = "windows")]
    ensure_interactive_windows_desktop();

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
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![AUTOSTART_ARG]),
        ))
        .setup(|app| {
            library_usage::initialize(app.handle());
            input_service::text_output::initialize(app.handle().clone());
            clipboard_history::initialize(app.handle());
            use tauri::Manager;
            let app_data_dir = app.path().app_data_dir().map_err(std::io::Error::other)?;
            app.manage(app_storage::AppConfigStore::open(
                app_data_dir.join("app-config.json"),
            ));
            match mobile_host::MobileHostHandle::start(app_data_dir.clone()) {
                Ok(handle) => {
                    handle.attach_app_handle(app.handle().clone());
                    app.manage(handle);
                }
                Err(error) => {
                    log::warn!(target: "axonkey::mobile", "Failed to start Axonkey Mobile WSS host: {error}");
                }
            }

            let default_panic_hook = std::panic::take_hook();
            std::panic::set_hook(Box::new(move |panic| {
                log::error!(target: "axonkey::panic", "Unhandled Rust panic: {panic}");
                default_panic_hook(panic);
            }));
            log::info!(
                target: "axonkey::runtime",
                "Axonkey {} starting on {} ({})",
                env!("CARGO_PKG_VERSION"),
                std::env::consts::OS,
                std::env::consts::ARCH,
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
            if let Err(error) = register_cli_command() {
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
                window
                    .state::<AudioServiceManager>()
                    .stop_signal_monitor(None);
            }
            if window.label() != MAIN_WINDOW_LABEL {
                return;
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
            mobile_host::mobile_host_update_deck,
            mobile_host::mobile_host_get_bindings,
            mobile_host::mobile_host_set_tile_binding,
            mobile_host::mobile_host_apply_preset,
            quick_overlay::preview_clipboard_overlay,
            quick_overlay::select_clipboard_overlay_item,
            clipboard_history::get_clipboard_history,
            clipboard_history::clear_clipboard_history,
            ping,
            app_storage::load_app_config,
            app_storage::update_app_config,
            get_platform,
            get_log_info,
            open_log_directory,
            launch_driver_action,
            probe_legacy_audio_driver,
            uninstall_legacy_audio_driver,
            install_device_driver,
            unbind_device_instance,
            uninstall_bound_device_drivers,
            open_windows_settings,
            open_system_settings,
            set_permission_helper_mode,
            reveal_current_app,
            start_current_app_drag,
            open_external_url,
            open_external_page,
            request_macos_permission,
            probe_system_state,
            dismiss_microphone_driver_warning,
            probe_audio_available,
            probe_audio_state,
            probe_windows_audio_driver,
            restart_audio_service,
            get_audio_test_state,
            get_audio_level,
            set_audio_gain,
            set_audio_stretch_compensation,
            open_signal_monitor,
            get_signal_monitor_state,
            export_signal_monitor,
            update_input_settings,
            device_snapshot,
            sync_cloud_device_descriptors,
            install_local_custom_device,
            list_local_custom_devices,
            open_local_custom_devices_dir,
            foreground::foreground_applications,
            foreground::resolve_application_path,
            foreground::application_icons,
            refresh_device_information,
            toggle_device_recording,
            restart_app,
            put_device_instance,
            remove_device_instance,
            reorder_device_instances,
            render_kivo_oled_preview,
            write_mapping_file,
            backup_files::open_backup_location,
            cli_ipc::cli_executable_path,
            cli_ipc::cli_poll_requests,
            cli_ipc::cli_write_response,
            cli_ipc::cli_cancel_request,
            connection_troubleshoot::diagnose_connection_issues,
            capture_set_workbench_active,
            capture_list_candidates,
            capture_attach_driver,
            capture_detach_driver,
            capture_parse_draft_svg,
            capture_start_session,
            capture_stop_session,
            capture_arm_key,
            capture_set_live_preview_svg,
            capture_compile_svg,
            capture_save_export,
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

#[cfg(test)]
mod tests {
    use super::{
        app_bundle_for_executable, args_request_autostart, rc003_connected,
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
        let snapshot = super::DeviceSnapshot {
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
        let expected = if cfg!(any(windows, target_os = "macos")) {
            vec![
                "rc003",
                "cmiotA15",
                "xmBt29",
                "rc313",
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
        let mut snapshot = super::DeviceSnapshot {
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
                super::supports_quarbor(kind),
                !super::devices::descriptor_registry::uses_vendor_usb_hid(kind),
                "{kind}"
            );
        }
        assert!(!super::supports_quarbor("unknown"));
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
        assert!(!super::is_isolated_windows_desktop(""));
        assert!(!super::is_isolated_windows_desktop("Default"));
        assert!(!super::is_isolated_windows_desktop("default"));
        assert!(super::is_isolated_windows_desktop(
            "exebox-CRC73DZUUINT6EMROH7UDNSSIH"
        ));
    }

    #[test]
    fn render_kivo_oled_preview_returns_exact_512_byte_1bpp_framebuffer() {
        let blank = super::render_kivo_oled_preview(String::new(), String::new());
        assert_eq!(blank.len(), super::devices::kivo_k18_lite::FRAME_BYTES);
        assert!(blank.iter().all(|&b| b == 0));

        let rendered = super::render_kivo_oled_preview("Kivo K18 Lite".into(), "悬浮终端".into());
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
}
