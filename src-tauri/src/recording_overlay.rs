//! Event-driven recording indicator shared by the native desktop backends.
use std::{
    collections::HashSet,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        LazyLock, Mutex, OnceLock,
    },
};
use tauri::Manager;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;

const WIDTH: i32 = 160;
const HEIGHT: i32 = 36;
static SHOW_RECORDING_OVERLAY: AtomicBool = AtomicBool::new(false);
static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
static ON_CLICK: OnceLock<fn()> = OnceLock::new();
static ACTIVE: LazyLock<Mutex<ActiveRecordings>> =
    LazyLock::new(|| Mutex::new(ActiveRecordings::default()));
#[derive(Default)]
struct ActiveRecordings {
    sources: HashSet<u64>,
}

impl ActiveRecordings {
    fn update(&mut self, id: u64, recording: bool) -> Option<bool> {
        let before = self.visible();
        if recording {
            self.sources.insert(id);
        } else {
            self.sources.remove(&id);
        }
        let after = self.visible();
        (before != after).then_some(after)
    }

    fn visible(&self) -> bool {
        !self.sources.is_empty()
    }
}

pub fn initialize(app: tauri::AppHandle) {
    let _ = APP.set(app);
    let _ = ON_CLICK.set(stop_active_recording);
}

pub(crate) fn set_enabled(enabled: bool) -> Result<(), String> {
    SHOW_RECORDING_OVERLAY.store(enabled, Ordering::Relaxed);
    if let Some(app) = APP.get() {
        app.run_on_main_thread(refresh_window)
            .map_err(|error| format!("Cannot schedule recording indicator: {error}"))?;
    }
    Ok(())
}

#[no_mangle]
pub extern "C" fn axonkey_show_recording_overlay() -> bool {
    SHOW_RECORDING_OVERLAY.load(Ordering::Relaxed)
}

pub(crate) struct RecordingSource {
    id: u64,
    active: AtomicBool,
}

impl Default for RecordingSource {
    fn default() -> Self {
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        Self {
            id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
            active: AtomicBool::new(false),
        }
    }
}

impl RecordingSource {
    pub(crate) fn set(&self, active: bool) {
        if self.active.swap(active, Ordering::AcqRel) == active {
            return;
        }
        let Some(app) = APP.get() else { return };
        if ACTIVE
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .update(self.id, active)
            .is_none()
        {
            return;
        }
        if let Err(error) = app.run_on_main_thread(refresh_window) {
            log::warn!(target: "axonkey::recording", "Cannot schedule recording indicator: {error}");
        }
    }

    #[cfg(test)]
    pub(crate) fn is_active(&self) -> bool {
        self.active.load(Ordering::Acquire)
    }
}

impl Drop for RecordingSource {
    fn drop(&mut self) {
        self.set(false);
    }
}

fn refresh_window() {
    let visible = ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).visible();
    #[cfg(windows)]
    windows::refresh_window(visible);
    #[cfg(target_os = "macos")]
    macos::refresh_window(visible);
}

fn supports_overlay_stop_recording(kind: &str) -> bool {
    matches!(
        crate::devices::descriptor_registry::voice_engine(kind),
        Some(
            "cmiot-a15.g7221"
                | "obe-rcu-r5.sbc"
                | "tcl-rc802a.ico"
                | "tcl-rc902v-atvv"
                | crate::devices::google_chromecast::VOICE_ENGINE
        )
    )
}

fn recording_a15_instances(snapshot: &crate::input_service::managed::Snapshot) -> Vec<String> {
    snapshot
        .store
        .instances
        .iter()
        .filter(|instance| {
            supports_overlay_stop_recording(&instance.kind)
                && snapshot
                    .runtime
                    .get(&instance.id)
                    .is_some_and(|status| status.recording)
        })
        .map(|instance| instance.id.clone())
        .collect()
}

fn stop_active_recording() {
    let Some(app) = APP.get() else { return };
    let Some(manager) = app.try_state::<crate::DeviceManager>() else {
        return;
    };
    let mut snapshot = manager.snapshot();
    crate::commands::devices::enrich_device_snapshot_with_app(app, &mut snapshot);
    let targets: Vec<(String, String)> = snapshot
        .store
        .instances
        .iter()
        .filter(|instance| {
            supports_overlay_stop_recording(&instance.kind)
                && snapshot
                    .runtime
                    .get(&instance.id)
                    .is_some_and(|status| status.recording)
        })
        .map(|instance| (instance.id.clone(), instance.kind.clone()))
        .collect();
    if targets.is_empty() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(manager) = app.try_state::<crate::DeviceManager>() else {
            return;
        };
        let audio = app.try_state::<crate::audio_service::AudioServiceManager>();
        for (id, kind) in targets {
            if matches!(
                crate::devices::descriptor_registry::voice_engine(&kind),
                Some("tcl-rc902v-atvv" | crate::devices::google_chromecast::VOICE_ENGINE)
            ) {
                if let Some(audio) = audio.as_ref() {
                    audio.handle_voice_key_edge(Some(&id), false);
                }
            } else if let Err(error) = manager.stop_recording(&id) {
                log::warn!(target: "axonkey::recording", "Cannot stop recording for {id}: {error}");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn click_targets_only_recording_a15_instances() {
        use crate::input_service::managed::{RuntimeStatus, Snapshot, Store};
        let mut snapshot = Snapshot {
            store: Store::default(),
            discovered: vec![],
            runtime: Default::default(),
            error: None,
            scan_error: None,
            scanning: false,
        };
        for (id, kind, recording) in [
            ("a15-one", "cmiotA15", true),
            ("xiaomi", "rc003", true),
            ("a15-idle", "cmiotA15", false),
            ("a15-two", "cmiotA15", true),
            ("tcl-v", "tclRc902v", true),
            ("sony-rmf", "rmfTx800c", true),
            ("chromecast", "googleChromecast", true),
        ] {
            snapshot.store.instances.push(
                serde_json::from_value(serde_json::json!({
                    "id": id, "kind": kind, "name": id, "binding": id,
                    "enabled": true, "profiles": [], "activeProfileId": "default",
                }))
                .unwrap(),
            );
            snapshot.runtime.insert(
                id.into(),
                RuntimeStatus {
                    recording,
                    ..Default::default()
                },
            );
        }
        assert_eq!(
            recording_a15_instances(&snapshot),
            ["a15-one", "a15-two", "tcl-v", "sony-rmf", "chromecast"]
        );
    }

    #[test]
    fn remains_visible_until_the_last_recording_stops() {
        let mut active = ActiveRecordings::default();
        assert_eq!(active.update(1, true), Some(true));
        assert_eq!(active.update(1, true), None);
        assert_eq!(active.update(2, true), None);
        assert_eq!(active.update(1, false), None);
        assert!(active.visible());
        assert_eq!(active.update(2, false), Some(false));
        assert_eq!(active.update(2, false), None);
        assert!(!active.visible());
    }
}
