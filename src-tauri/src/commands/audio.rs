use crate::audio_service::{self, AudioServiceManager, AudioServiceStatus, AudioTarget};
use crate::commands::driver::is_axonkey_mobile_instance;
use crate::devices;
use crate::input_service::managed::Snapshot as DeviceSnapshot;
use crate::mobile_host;
#[cfg(target_os = "windows")]
use crate::windows_vmic;
use tauri::Manager;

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
pub(crate) async fn probe_windows_audio_driver(app: tauri::AppHandle) -> Result<bool, String> {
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
pub(crate) fn probe_audio_state(
    instance_id: Option<String>,
    audio_service: tauri::State<'_, AudioServiceManager>,
    app: tauri::AppHandle,
) -> AudioServiceStatus {
    if is_axonkey_mobile_instance(&app, instance_id.as_deref()) {
        if let Some(mobile_host) = app.try_state::<mobile_host::ManagedMobileHost>() {
            if let Some(mobile_host) = mobile_host.running() {
                mobile_host.refresh_audio();
                return mobile_host.audio_status_and_level().0;
            }
        }
    }
    audio_service.refresh(instance_id.as_deref());
    audio_service.status(instance_id.as_deref())
}

#[tauri::command]
pub(crate) async fn restart_audio_service(
    app: tauri::AppHandle,
    instance_id: Option<String>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if is_axonkey_mobile_instance(&app, instance_id.as_deref()) {
            return tauri::async_runtime::spawn_blocking(move || {
                app.try_state::<mobile_host::ManagedMobileHost>()
                    .ok_or_else(|| "手机连接服务尚未启动".to_string())?
                    .handle()?
                    .restart_audio_service()
            })
            .await
            .map_err(|error| format!("音频重启失败：{error}"))?;
        }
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
pub(crate) async fn open_signal_monitor(app: tauri::AppHandle) -> Result<(), String> {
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
pub(crate) async fn get_signal_monitor_state(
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
pub(crate) async fn export_signal_monitor(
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
pub(crate) fn get_audio_test_state(
    instance_id: Option<String>,
    audio_service: tauri::State<'_, AudioServiceManager>,
    app: tauri::AppHandle,
) -> (AudioServiceStatus, audio_service::AudioLevel) {
    if is_axonkey_mobile_instance(&app, instance_id.as_deref()) {
        if let Some(mobile_host) = app.try_state::<mobile_host::ManagedMobileHost>() {
            if let Some(mobile_host) = mobile_host.running() {
                return mobile_host.audio_status_and_level();
            }
        }
    }
    (
        audio_service.status(instance_id.as_deref()),
        audio_service.level(instance_id.as_deref()),
    )
}

#[tauri::command]
pub(crate) fn get_audio_level(
    instance_id: Option<String>,
    audio_service: tauri::State<'_, AudioServiceManager>,
    app: tauri::AppHandle,
) -> audio_service::AudioLevel {
    if is_axonkey_mobile_instance(&app, instance_id.as_deref()) {
        if let Some(mobile_host) = app.try_state::<mobile_host::ManagedMobileHost>() {
            if let Some(mobile_host) = mobile_host.running() {
                return mobile_host.audio_status_and_level().1;
            }
        }
    }
    audio_service.level(instance_id.as_deref())
}

#[tauri::command]
pub(crate) fn set_audio_stretch_compensation(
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
pub(crate) fn set_audio_gain(
    gain: i16,
    instance_id: Option<String>,
    audio_service: tauri::State<'_, AudioServiceManager>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    if is_axonkey_mobile_instance(&app, instance_id.as_deref()) {
        if let Some(mobile_host) = app.try_state::<mobile_host::ManagedMobileHost>() {
            if let Some(mobile_host) = mobile_host.running() {
                mobile_host.set_audio_gain_db(gain);
            }
        }
        return Ok(());
    }
    audio_service.set_gain_db(instance_id.as_deref(), gain)
}
