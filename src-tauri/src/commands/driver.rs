use crate::audio_service::AudioServiceManager;
use crate::commands::audio::audio_targets;
use crate::commands::devices::enrich_device_snapshot_with_app;
#[cfg(target_os = "windows")]
use crate::devices;
#[cfg(target_os = "windows")]
use crate::input_service;
use crate::input_service::managed::{DeviceManager, Snapshot as DeviceSnapshot};
#[cfg(target_os = "windows")]
use crate::mobile_host;
#[cfg(target_os = "windows")]
use crate::quarbor_installer;
#[cfg(target_os = "windows")]
use crate::windows_driver_devices;
#[cfg(target_os = "windows")]
use crate::windows_vmic;
use tauri::Manager;

#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DriverInstallationState {
    Installed,
    Reinstalled,
    RestartBeforeInstall,
}

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DriverActionResult {
    pub(crate) log_path: String,
    pub(crate) reboot_required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) installation_state: Option<DriverInstallationState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) driver_installed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) warning: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagedDriverUninstallFailure {
    pub(crate) instance_id: String,
    pub(crate) error: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LegacyAudioRemovalResult {
    pub(crate) log_path: String,
    pub(crate) reboot_required: bool,
    pub(crate) error: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagedDriverUninstallResult {
    pub(crate) device_count: usize,
    pub(crate) uninstalled_count: usize,
    pub(crate) unbound_count: usize,
    pub(crate) reboot_required: bool,
    pub(crate) failures: Vec<ManagedDriverUninstallFailure>,
}

pub(crate) fn is_axonkey_mobile_instance(
    app: &tauri::AppHandle,
    instance_id: Option<&str>,
) -> bool {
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

#[cfg(target_os = "windows")]
pub(crate) fn supports_quarbor(kind: &str) -> bool {
    devices::descriptor_registry::descriptor_for_kind(kind).is_some()
        && !devices::descriptor_registry::uses_vendor_usb_hid(kind)
}

#[cfg(target_os = "windows")]
fn resolve_quarbor_target(app: &tauri::AppHandle, instance_id: &str) -> Result<String, String> {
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

#[cfg(target_os = "windows")]
pub(crate) fn find_driver_helper(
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

#[cfg(target_os = "windows")]
pub(crate) fn driver_log_path(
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
pub(crate) fn run_driver_action(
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
pub(crate) async fn probe_legacy_audio_driver(_app: tauri::AppHandle) -> Result<bool, String> {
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
pub(crate) async fn uninstall_legacy_audio_driver(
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
pub(crate) async fn launch_driver_action(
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
        let _ = (_app, driver, action);
        Err("Driver installation is only supported on Windows and macOS".into())
    }
}

#[tauri::command]
pub(crate) async fn install_device_driver(
    _app: tauri::AppHandle,
    instance_id: String,
) -> Result<DriverActionResult, String> {
    #[cfg(target_os = "windows")]
    {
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
pub(crate) async fn unbind_device_instance(
    app: tauri::AppHandle,
    instance_id: String,
) -> Result<DeviceSnapshot, String> {
    #[cfg(target_os = "windows")]
    {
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
        let manager = app.state::<DeviceManager>();
        let mut snapshot = manager.unbind(&instance_id)?;
        app.state::<AudioServiceManager>()
            .sync_instances(&audio_targets(&snapshot));
        enrich_device_snapshot_with_app(&app, &mut snapshot);
        Ok(snapshot)
    }
}

#[tauri::command]
pub(crate) async fn uninstall_bound_device_drivers(
    app: tauri::AppHandle,
) -> Result<ManagedDriverUninstallResult, String> {
    #[cfg(target_os = "windows")]
    {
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
