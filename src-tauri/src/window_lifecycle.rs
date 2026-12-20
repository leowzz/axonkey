use crate::cli_ipc;
use crate::device_capture;
use crate::input_service::managed::DeviceManager;
use crate::input_service::mouse::MouseService;
#[cfg(windows)]
use crate::input_service::InputService;
use crate::mobile_host;
use tauri::{Manager, PhysicalPosition, PhysicalSize};

pub(crate) const MAIN_WINDOW_LABEL: &str = "main";
pub(crate) const MAIN_WINDOW_WIDTH: f64 = 1180.0;
pub(crate) const MAIN_WINDOW_HEIGHT: f64 = 820.0;
pub(crate) const MAIN_WINDOW_MIN_WIDTH: f64 = 980.0;
pub(crate) const MAIN_WINDOW_MIN_HEIGHT: f64 = 680.0;
const TRAY_SHOW_ID: &str = "tray-show";
const TRAY_QUIT_ID: &str = "tray-quit";
pub(crate) const AUTOSTART_ARG: &str = "--autostart";
const LEGACY_AUTOSTART_MARKER: &str = "autostart-initialized";
const BACKGROUND_AUTOSTART_MARKER: &str = "autostart-background-initialized";
const CLI_WINDOW_IDLE_DESTROY_DELAY: std::time::Duration = std::time::Duration::from_secs(20);
#[allow(dead_code)]
const PERMISSION_HELPER_WIDTH: f64 = 368.0;
#[allow(dead_code)]
const PERMISSION_HELPER_HEIGHT: f64 = 356.0;
pub(crate) const RUNTIME_LOG_FILE_BASENAME: &str = "axonkey";
pub(crate) const RUNTIME_LOG_MAX_BYTES: u128 = 5_000_000;
pub(crate) const RUNTIME_LOG_KEEP_FILES: usize = 5;

pub(crate) static ALLOW_EXIT: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
static CLI_WINDOW_IDLE_EPOCH: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[allow(dead_code)]
#[derive(Clone, Copy)]
pub(crate) struct WindowGeometry {
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    resizable: bool,
    always_on_top: bool,
}

#[allow(dead_code)]
#[derive(Default)]
pub(crate) struct PermissionHelperWindowState(std::sync::Mutex<Option<WindowGeometry>>);

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LogInfo {
    pub(crate) directory: String,
    pub(crate) current_file: String,
}

pub(crate) fn runtime_log_info(app: &tauri::AppHandle) -> Result<LogInfo, String> {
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

pub(crate) fn initialize_autostart(
    app: &tauri::AppHandle,
) -> Result<(), Box<dyn std::error::Error>> {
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

pub(crate) fn args_request_autostart<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter()
        .skip(1)
        .any(|arg| arg.as_ref() == AUTOSTART_ARG)
}

pub(crate) fn launched_from_autostart() -> bool {
    args_request_autostart(std::env::args())
}

pub(crate) fn launched_from_cli_request() -> bool {
    std::env::args().any(|arg| arg == cli_ipc::REQUEST_FLAG)
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn app_bundle_for_executable(
    executable: &std::path::Path,
) -> Option<std::path::PathBuf> {
    executable
        .ancestors()
        .find(|path| path.extension().is_some_and(|extension| extension == "app"))
        .map(std::path::Path::to_path_buf)
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn reveal_target_for_executable(executable: &std::path::Path) -> std::path::PathBuf {
    app_bundle_for_executable(executable).unwrap_or_else(|| executable.to_path_buf())
}

#[cfg(target_os = "macos")]
pub(crate) fn register_cli_command() -> Result<(), String> {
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
pub(crate) fn apply_permission_helper_mode(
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

pub(crate) fn ensure_main_window(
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

pub(crate) fn show_main_window(app: &tauri::AppHandle) {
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

pub(crate) fn ensure_cli_main_window(app: &tauri::AppHandle) {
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
pub(crate) fn is_isolated_windows_desktop(name: &str) -> bool {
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
pub(crate) fn ensure_interactive_windows_desktop() {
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
pub(crate) fn install_tray(app: &tauri::App) -> tauri::Result<()> {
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
pub(crate) fn install_tray(_app: &tauri::App) -> tauri::Result<()> {
    Ok(())
}

pub(crate) fn shutdown_device_services(app: &tauri::AppHandle) {
    device_capture::set_workbench_active(false);
    let _ = device_capture::stop_session();
    crate::quick_overlay::shutdown();
    if let Some(audio) = app.try_state::<crate::audio_service::AudioServiceManager>() {
        #[cfg(target_os = "macos")]
        {
            audio.stop_signal_monitor(None);
            if let Some(manager) = app.try_state::<DeviceManager>() {
                for instance in manager.snapshot().store.instances {
                    audio.stop_signal_monitor(Some(&instance.id));
                }
            }
        }
        audio.sync_instances(&[]);
        audio.pause(None);
    }
    if let Some(mobile_host) = app.try_state::<mobile_host::ManagedMobileHost>() {
        if let Some(mobile_host) = mobile_host.running() {
            mobile_host.shutdown();
        }
    }
    #[cfg(windows)]
    crate::input_service::mobile_quarbor::pause();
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
    #[cfg(target_os = "windows")]
    crate::windows_vmic::shutdown();
    crate::clipboard_history::clear_all();
    crate::library_usage::shutdown();
}
