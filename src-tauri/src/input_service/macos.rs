use super::{
    cursor_delta, repeatable_click, InputServiceStatus, MouseButton, NativeBehavior,
    NativeSettings, RepeatableClick, TriggerBehaviors, WheelDirection,
};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    ffi::{c_void, CString},
    panic::{catch_unwind, AssertUnwindSafe},
    sync::{
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
        Arc, Mutex, OnceLock, RwLock,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use tauri::Emitter;

const EVENT_BACKEND_READY: i32 = 1;
const EVENT_DEVICE_CONNECTED: i32 = 2;
const EVENT_DEVICE_DISCONNECTED: i32 = 3;
const EVENT_INPUT_REPORT: i32 = 4;
const EVENT_BACKEND_ERROR: i32 = 5;
const EVENT_TICK: i32 = 6;
const EVENT_MODIFIER_MAPPINGS_CHANGED: i32 = 7;
const EVENT_MODIFIER_MAPPING_DIAGNOSTIC: i32 = 8;
const CAPTURE_MODE_MASK: i32 = 0x03;
const CAPTURE_HARDWARE_MODIFIER_MAPPINGS: i32 = 0x04;
const HID_KEYBOARD_USAGE_PAGE: u64 = 0x0000_0007_0000_0000;
const HID_FUNCTION_USAGE: u64 = 0x0000_00ff_0000_0003;
const LONG_PRESS_MS: u64 = 600;
const LONG_PRESS_REPEAT_INITIAL_MS: u64 = 350;
const LONG_PRESS_REPEAT_INTERVAL_MS: u64 = 100;
const DOUBLE_CLICK_MS: u64 = 350;
const REPEAT_INITIAL_MS: u64 = 500;
const REPEAT_INTERVAL_MS: u64 = 50;
const MEDIA_REPEAT_INITIAL_MS: u64 = 350;
const MEDIA_REPEAT_INTERVAL_MS: u64 = 100;
const DENIED_RETRY_MS: u64 = 2_000;
const GRANTED_PERMISSION_RECHECK_MS: u64 = 3_000;
const PENDING_PERMISSION_RECHECK_MS: u64 = 500;
const GRANTED_TCC_CACHE_TTL_MS: u64 = 1_000;
const IO_RETURN_NOT_PERMITTED: i32 = 0xe00002e2_u32 as i32;
const STALE_INPUT_MONITORING_ERROR: &str =
    "macOS Input Monitoring authorization is stale for this build; remove the old Axonkey entry and add the current Axonkey.app again";
const MODIFIER_MAPPING_ERROR: &str = "RC003 modifier hardware mappings could not be applied";

type StopCallback = unsafe extern "C" fn(*mut c_void) -> bool;
type EventCallback = unsafe extern "C" fn(*mut c_void, i32, u32, *const u8, usize, i32);
type DecodeReportCallback =
    unsafe extern "C" fn(*mut c_void, u32, *const u8, usize, *mut u64, usize) -> usize;

#[repr(C)]
struct NativeCallbacks {
    context: *mut c_void,
    should_stop: StopCallback,
    on_event: EventCallback,
    decode_report: DecodeReportCallback,
}

#[repr(C)]
struct NativeSource {
    usage: u64,
    kind: i32,
    code: i32,
    flags: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct HardwareModifierMapping {
    source: u64,
    destination: u64,
}

fn power_key_guard() -> HardwareModifierMapping {
    let source = source_keys()
        .iter()
        .find(|source| source.id == "power")
        .expect("bundled RC003 descriptor defines the Power source");
    // Neutralize Power before loginwindow sees it; Quartz filtering is too late.
    HardwareModifierMapping {
        source: (u64::from(source.page) << 32) | u64::from(source.usage),
        destination: HID_KEYBOARD_USAGE_PAGE | 0x6f, // F20 (macOS keycode 90)
    }
}

extern "C" {
    fn axonkey_macos_input_run(
        callbacks: *const NativeCallbacks,
        capture: bool,
        modifier_mappings: *const HardwareModifierMapping,
        modifier_mapping_count: usize,
        cleanup_modifier_mapping_sources: *const u64,
        cleanup_modifier_mapping_source_count: usize,
        target_serial: *const std::ffi::c_char,
        vendor_id: u16,
        product_id: u16,
        sources: *const NativeSource,
        source_count: usize,
    ) -> i32;
    fn axonkey_macos_input_monitoring_granted() -> bool;
    fn axonkey_macos_accessibility_granted() -> bool;
    fn axonkey_macos_request_input_monitoring() -> bool;
    fn axonkey_macos_request_accessibility() -> bool;
    #[cfg(not(test))]
    fn axonkey_macos_post_key(
        code: u16,
        down: bool,
        flags: u64,
        autorepeat: bool,
        modifier: bool,
    ) -> bool;
    #[cfg(not(test))]
    fn axonkey_macos_post_system_key(kind: i32, down: bool) -> bool;
    #[cfg(not(test))]
    fn axonkey_macos_post_wheel(vertical: i32, horizontal: i32) -> bool;
    #[cfg(not(test))]
    fn axonkey_macos_post_wheel_pixels(vertical: i32, horizontal: i32) -> bool;
    #[cfg(not(test))]
    fn axonkey_macos_post_mouse_button(button: i32, down: bool) -> bool;
    fn axonkey_macos_post_mouse_click(button: i32) -> bool;
    #[cfg(not(test))]
    fn axonkey_macos_post_mouse_move(dx: i32, dy: i32) -> bool;
    #[cfg(not(test))]
    fn axonkey_macos_post_mouse_move_with_buttons(dx: i32, dy: i32, held_buttons: u32) -> bool;
    #[cfg(not(test))]
    fn axonkey_macos_post_absolute_mouse_move(abs_x: u16, abs_y: u16) -> bool;
    #[cfg(not(test))]
    fn axonkey_macos_post_absolute_mouse_move_with_buttons(
        abs_x: u16,
        abs_y: u16,
        held_buttons: u32,
    ) -> bool;
    fn axonkey_macos_post_text(text: *const u16, length: usize) -> bool;
}

#[derive(Default)]
struct RemoteOwnership {
    managed: bool,
    backend_active: bool,
}
impl RemoteOwnership {
    fn request_managed(&mut self, owned: bool) -> bool {
        self.managed = owned;
        !self.backend_active
    }
    fn begin_legacy(&mut self) -> bool {
        if self.managed {
            return false;
        }
        self.backend_active = true;
        true
    }
}

pub(super) type RemoteActionGuard = Box<dyn Fn() -> bool + Send + Sync>;

pub(super) struct RemoteInstance {
    pub id: String,
    pub serial: CString,
    pub on_report: Box<dyn Fn(u32, &[u8]) + Send + Sync>,
    pub action_guard: Mutex<RemoteActionGuard>,
    pub pending_settings: Mutex<Option<(NativeSettings, RemoteActionGuard)>>,
    pub switch_profile: Box<dyn Fn(super::ProfileDirection, bool) + Send + Sync>,
}

const MAX_SCHEDULED_ACTIONS: usize = 256;
#[cfg(not(test))]
const DEFAULT_KEY_HOLD_MS: u64 = 10;
#[cfg(test)]
const DEFAULT_KEY_HOLD_MS: u64 = 0;

fn lock_or_recover<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn read_or_recover<T>(lock: &RwLock<T>) -> std::sync::RwLockReadGuard<'_, T> {
    lock.read().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn write_or_recover<T>(lock: &RwLock<T>) -> std::sync::RwLockWriteGuard<'_, T> {
    lock.write()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl RemoteInstance {
    fn is_current(&self) -> bool {
        (lock_or_recover(&self.action_guard))()
    }
}

struct Shared {
    settings: RwLock<Arc<NativeSettings>>,
    status: Mutex<InputServiceStatus>,
    event_app: RwLock<Option<tauri::AppHandle>>,
    stop: AtomicBool,
    restart: AtomicBool,
    remote_ownership: Mutex<RemoteOwnership>,
    instance: Option<RemoteInstance>,
}

pub struct InputService {
    shared: Arc<Shared>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl InputService {
    pub fn start() -> Self {
        Self::start_configured(NativeSettings::default(), None)
    }

    pub(super) fn start_bound(settings: NativeSettings, instance: RemoteInstance) -> Self {
        Self::start_configured(settings, Some(instance))
    }

    fn start_configured(settings: NativeSettings, instance: Option<RemoteInstance>) -> Self {
        log::info!(target: "axonkey::input", "Starting macOS HID input service");
        let shared = Arc::new(Shared {
            settings: RwLock::new(Arc::new(settings)),
            status: Mutex::new(InputServiceStatus::default()),
            event_app: RwLock::new(None),
            stop: AtomicBool::new(false),
            restart: AtomicBool::new(false),
            remote_ownership: Mutex::new(RemoteOwnership::default()),
            instance,
        });
        let worker_shared = Arc::clone(&shared);
        let worker = thread::Builder::new()
            .name("Axonkey macOS HID input".into())
            .spawn(move || worker_loop(worker_shared))
            .ok();
        if worker.is_none() {
            lock_or_recover(&shared.status).error = Some("Cannot start the input worker".into());
            log::error!(target: "axonkey::input", "Cannot start the macOS input worker thread");
        }
        Self {
            shared,
            worker: Mutex::new(worker),
        }
    }

    /// A disabled mapper still owns IOHIDManager handles. Wait for the native
    /// run loop to close them before the instance service opens this remote.
    pub fn set_managed_remote_owned(&self, owned: bool) -> bool {
        lock_or_recover(&self.shared.remote_ownership).request_managed(owned)
    }

    pub fn update_settings(&self, mut settings: NativeSettings) -> Result<(), String> {
        for triggers in settings.behaviors.values_mut() {
            super::sanitize_platform_triggers(triggers);
        }
        for profile in settings.quick_profiles.values_mut() {
            for triggers in profile.behaviors.values_mut() {
                super::sanitize_platform_triggers(triggers);
            }
        }
        let settings_enabled = settings.enabled;
        let behavior_count = settings
            .behaviors
            .values()
            .map(|triggers| {
                triggers.click.len() + triggers.double_click.len() + triggers.long_press.len()
            })
            .sum::<usize>();
        let old_settings = Arc::clone(&read_or_recover(&self.shared.settings));
        let should_restart = old_settings.remote_settings_changed(&settings)
            && capture_configuration_changed(&old_settings, &settings);
        *write_or_recover(&self.shared.settings) = Arc::new(settings);
        if should_restart {
            self.shared.restart.store(true, Ordering::Release);
        }
        log::info!(
            target: "axonkey::input",
            "Input settings updated: enabled={}, behaviors={}, restart={should_restart}",
            settings_enabled,
            behavior_count,
        );
        Ok(())
    }

    pub(super) fn update_bound_settings(
        &self,
        settings: NativeSettings,
        guard: RemoteActionGuard,
    ) -> bool {
        let current = Arc::clone(&read_or_recover(&self.shared.settings));
        if capture_configuration_changed(&current, &settings) {
            return false;
        }
        let Some(instance) = self.shared.instance.as_ref() else {
            return false;
        };
        // Apply both on the input thread, between reports and action sequences.
        *lock_or_recover(&instance.pending_settings) = Some((settings, guard));
        true
    }

    pub(super) fn cached_status(&self) -> InputServiceStatus {
        lock_or_recover(&self.shared.status).clone()
    }

    pub fn status(&self) -> InputServiceStatus {
        let input_monitoring = Self::input_monitoring_granted();
        let accessibility = Self::accessibility_granted();
        let mut status = lock_or_recover(&self.shared.status);
        status.input_monitoring_granted = Some(effective_input_monitoring_granted(
            input_monitoring,
            &status,
        ));
        status.accessibility_granted = Some(accessibility);
        status.clone()
    }

    pub fn set_event_app(&self, app: tauri::AppHandle) {
        super::profile_switch::set_event_app(app.clone());
        *write_or_recover(&self.shared.event_app) = Some(app);
    }

    pub fn input_monitoring_granted() -> bool {
        static GRANTED_UNTIL_MS: AtomicU64 = AtomicU64::new(0);
        cached_tcc_grant(&GRANTED_UNTIL_MS, || unsafe {
            axonkey_macos_input_monitoring_granted()
        })
    }

    pub fn accessibility_granted() -> bool {
        static GRANTED_UNTIL_MS: AtomicU64 = AtomicU64::new(0);
        cached_tcc_grant(&GRANTED_UNTIL_MS, || unsafe {
            axonkey_macos_accessibility_granted()
        })
    }

    pub fn request_permission(kind: &str) -> Result<bool, String> {
        match kind {
            "inputMonitoring" => Ok(unsafe { axonkey_macos_request_input_monitoring() }),
            "accessibility" => Ok(unsafe { axonkey_macos_request_accessibility() }),
            _ => Err("Unsupported macOS permission".into()),
        }
    }
}

impl Drop for InputService {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::Release);
        let worker = lock_or_recover(&self.worker).take();
        if let Some(worker) = worker {
            let _ = worker.join();
        }
    }
}

fn monotonic_ms() -> u64 {
    static EPOCH: OnceLock<Instant> = OnceLock::new();
    // Offset by 1 so 0 always means "never cached".
    (EPOCH.get_or_init(Instant::now).elapsed().as_millis() as u64).saturating_add(1)
}

fn cached_tcc_grant(granted_until_ms: &AtomicU64, check: impl FnOnce() -> bool) -> bool {
    let now = monotonic_ms();
    let until = granted_until_ms.load(Ordering::Acquire);
    if until != 0 && now < until {
        return true;
    }
    let granted = check();
    granted_until_ms.store(
        if granted {
            now.saturating_add(GRANTED_TCC_CACHE_TTL_MS)
        } else {
            0
        },
        Ordering::Release,
    );
    granted
}

fn settings_enabled(shared: &Shared) -> bool {
    read_or_recover(&shared.settings).enabled
}

fn refresh_cached_permissions(shared: &Shared) -> (bool, bool) {
    let input_monitoring = InputService::input_monitoring_granted();
    let accessibility = InputService::accessibility_granted();
    let mut status = lock_or_recover(&shared.status);
    status.input_monitoring_granted = Some(effective_input_monitoring_granted(
        input_monitoring,
        &status,
    ));
    status.accessibility_granted = Some(accessibility);
    (input_monitoring, accessibility)
}

fn desired_capture(shared: &Shared) -> bool {
    let (input_monitoring, accessibility) = refresh_cached_permissions(shared);
    settings_enabled(shared) && input_monitoring && accessibility
}

fn permission_error(shared: &Shared) -> Option<String> {
    if !settings_enabled(shared) {
        return None;
    }
    let (input_monitoring, accessibility) = refresh_cached_permissions(shared);
    if !input_monitoring {
        return Some("macOS Input Monitoring permission is required".into());
    }
    if !accessibility {
        return Some("macOS Accessibility permission is required".into());
    }
    None
}

fn effective_input_monitoring_granted(
    preflight_granted: bool,
    status: &InputServiceStatus,
) -> bool {
    preflight_granted && !status.input_monitoring_open_denied
}

fn prepare_backend_attempt(status: &mut InputServiceStatus, permission_error: Option<String>) {
    status.backend_ready = false;
    if !status.input_monitoring_open_denied {
        status.device_connected = false;
        status.hardware_id = None;
    }
    status.capture_active = false;
    status.error = if status.input_monitoring_open_denied {
        Some(STALE_INPUT_MONITORING_ERROR.into())
    } else {
        permission_error
    };
}

fn record_backend_error(status: &mut InputServiceStatus, code: i32) {
    status.capture_active = false;
    log::error!(target: "axonkey::input", "macOS HID backend reported IOKit error {code}");
    if code == IO_RETURN_NOT_PERMITTED {
        status.input_monitoring_open_denied = true;
        status.error = Some(STALE_INPUT_MONITORING_ERROR.into());
    } else {
        status.error = Some(format!("macOS HID backend stopped with IOKit error {code}"));
    }
}

fn update_modifier_mapping_status(status: &mut InputServiceStatus, active: bool) {
    if !status.device_connected || !status.capture_active || status.input_monitoring_open_denied {
        return;
    }
    if active {
        if status.error.as_deref() == Some(MODIFIER_MAPPING_ERROR) {
            status.error = None;
        }
    } else if status.error.is_none() || status.error.as_deref() == Some(MODIFIER_MAPPING_ERROR) {
        status.error = Some(MODIFIER_MAPPING_ERROR.into());
    }
}

struct WorkerContext {
    shared: Arc<Shared>,
    capture: bool,
    hardware_modifier_mapping_usages: HashSet<u16>,
    hardware_modifier_mappings_active: bool,
    device_seen: bool,
    input: MacInputState,
    next_permission_check: Instant,
    decoded_usages: Option<HashSet<u16>>,
}

impl WorkerContext {
    fn apply_remote_settings(&mut self) {
        let Some(instance) = &self.shared.instance else {
            return;
        };
        let pending = lock_or_recover(&instance.pending_settings).take();
        if let Some((settings, guard)) = pending {
            {
                let mut current = write_or_recover(&self.shared.settings);
                if current.remote_settings_changed(&settings) {
                    self.input.cancel_gestures();
                }
                *current = Arc::new(settings);
            }
            *lock_or_recover(&instance.action_guard) = guard;
        }
    }
}

fn worker_loop(shared: Arc<Shared>) {
    while !shared.stop.load(Ordering::Acquire) {
        shared.restart.store(false, Ordering::Release);
        if !lock_or_recover(&shared.remote_ownership).begin_legacy() {
            thread::sleep(Duration::from_millis(20));
            continue;
        }
        let capture = desired_capture(&shared);
        let perm_error = permission_error(&shared);
        prepare_backend_attempt(&mut lock_or_recover(&shared.status), perm_error);

        let hardware_modifier_mappings = if capture {
            let settings = Arc::clone(&read_or_recover(&shared.settings));
            hardware_capture_mappings(&settings)
        } else {
            Vec::new()
        };
        let hardware_modifier_mapping_usages = hardware_action_usages(&hardware_modifier_mappings);
        let cleanup_modifier_mapping_sources = source_keys()
            .iter()
            .map(|source| (u64::from(source.page) << 32) | u64::from(source.usage))
            .collect::<Vec<_>>();
        let native_sources = native_sources();
        let (vendor_id, product_id) =
            crate::devices::descriptor_registry::primary_hardware("rc003")
                .expect("bundled RC003 descriptor defines its hardware identity");
        log::info!(target: "axonkey::input", "macOS capture configuration: capture={capture}, hardware_modifier_mappings={hardware_modifier_mappings:?}");
        let mut context = WorkerContext {
            shared: Arc::clone(&shared),
            capture,
            hardware_modifier_mapping_usages,
            hardware_modifier_mappings_active: false,
            device_seen: false,
            input: MacInputState::default(),
            next_permission_check: Instant::now()
                + Duration::from_millis(if capture {
                    GRANTED_PERMISSION_RECHECK_MS
                } else {
                    PENDING_PERMISSION_RECHECK_MS
                }),
            decoded_usages: None,
        };
        let callbacks = NativeCallbacks {
            context: (&mut context as *mut WorkerContext).cast(),
            should_stop: should_stop_callback,
            on_event: event_callback,
            decode_report: decode_report_callback,
        };
        let result = unsafe {
            axonkey_macos_input_run(
                &callbacks,
                capture,
                hardware_modifier_mappings.as_ptr(),
                hardware_modifier_mappings.len(),
                cleanup_modifier_mapping_sources.as_ptr(),
                cleanup_modifier_mapping_sources.len(),
                shared
                    .instance
                    .as_ref()
                    .map_or(std::ptr::null(), |instance| instance.serial.as_ptr()),
                vendor_id,
                product_id,
                native_sources.as_ptr(),
                native_sources.len(),
            )
        };
        if result != 0 {
            log::warn!(target: "axonkey::input", "macOS HID backend stopped with IOKit error {result}");
        }
        context.input.release_all();
        {
            let mut status = lock_or_recover(&shared.status);
            status.capture_active = false;
            if result != 0 {
                record_backend_error(&mut status, result);
                if status.input_monitoring_open_denied && !context.device_seen {
                    status.device_connected = false;
                    status.hardware_id = None;
                }
            }
        }
        // axonkey_macos_input_run has now closed all native HID handles.
        lock_or_recover(&shared.remote_ownership).backend_active = false;
        if !shared.stop.load(Ordering::Acquire) && !shared.restart.load(Ordering::Acquire) {
            let retry_ms = if lock_or_recover(&shared.status).input_monitoring_open_denied {
                DENIED_RETRY_MS
            } else {
                150
            };
            let deadline = Instant::now() + Duration::from_millis(retry_ms);
            while Instant::now() < deadline
                && !shared.stop.load(Ordering::Acquire)
                && !shared.restart.load(Ordering::Acquire)
            {
                let remaining = deadline.saturating_duration_since(Instant::now());
                thread::sleep(remaining.min(Duration::from_millis(25)));
            }
        }
    }
}

unsafe extern "C" fn should_stop_callback(context: *mut c_void) -> bool {
    if context.is_null() {
        return true;
    }
    catch_unwind(AssertUnwindSafe(|| {
        let context = &mut *(context.cast::<WorkerContext>());
        if context.shared.stop.load(Ordering::Acquire)
            || context.shared.restart.load(Ordering::Acquire)
            || lock_or_recover(&context.shared.remote_ownership).managed
        {
            return true;
        }
        let now = Instant::now();
        if now < context.next_permission_check {
            return false;
        }
        let recheck_ms = if context.capture {
            GRANTED_PERMISSION_RECHECK_MS
        } else {
            PENDING_PERMISSION_RECHECK_MS
        };
        context.next_permission_check = now + Duration::from_millis(recheck_ms);
        desired_capture(&context.shared) != context.capture
    }))
    .unwrap_or(true)
}

unsafe extern "C" fn event_callback(
    context: *mut c_void,
    event: i32,
    report_id: u32,
    bytes: *const u8,
    length: usize,
    code: i32,
) {
    if context.is_null() {
        return;
    }
    let context = &mut *(context.cast::<WorkerContext>());
    let result = catch_unwind(AssertUnwindSafe(|| match event {
        EVENT_BACKEND_READY => {
            log::info!(target: "axonkey::input", "macOS HID backend is ready");
            let perm_error = permission_error(&context.shared);
            let mut status = lock_or_recover(&context.shared.status);
            status.backend_ready = true;
            if !status.input_monitoring_open_denied {
                status.error = perm_error;
            }
        }
        EVENT_DEVICE_CONNECTED => {
            let capture_mode = code & CAPTURE_MODE_MASK;
            let next_hw_active = code & CAPTURE_HARDWARE_MODIFIER_MAPPINGS != 0;
            log::info!(
                target: "axonkey::input",
                "RC003 HID device connected (capture={}, capture_mode={}, hardware_mappings_active={})",
                context.capture,
                capture_mode,
                next_hw_active,
            );
            context.device_seen = true;
            if context.hardware_modifier_mappings_active != next_hw_active {
                context
                    .input
                    .release_hardware_mapped_chords(&context.hardware_modifier_mapping_usages);
            }
            context.hardware_modifier_mappings_active = next_hw_active;
            let mut status = lock_or_recover(&context.shared.status);
            if context.capture && capture_mode != 0 {
                status.input_monitoring_open_denied = false;
            }
            status.device_connected = true;
            status.hardware_id = crate::devices::descriptor_registry::primary_hardware("rc003")
                .map(|(vendor, product)| format!("HID\\VID_{vendor:04X}&PID_{product:04X}"));
            status.capture_active = context.capture && capture_mode != 0;
            if context.capture && capture_mode == 0 {
                status.error = Some("RC003 could not be captured or filtered on macOS".into());
            } else if context.capture
                && capture_mode == 2
                && !context.hardware_modifier_mappings_active
            {
                status.error = Some(MODIFIER_MAPPING_ERROR.into());
            } else if context.capture {
                status.error = None;
            }
        }
        EVENT_DEVICE_DISCONNECTED => {
            log::info!(target: "axonkey::input", "RC003 HID device disconnected");
            context.input.release_all();
            context.hardware_modifier_mappings_active = false;
            let mut status = lock_or_recover(&context.shared.status);
            status.device_connected = false;
            status.hardware_id = None;
            status.capture_active = false;
            if status.error.as_deref() == Some(MODIFIER_MAPPING_ERROR) {
                status.error = None;
            }
        }
        EVENT_MODIFIER_MAPPINGS_CHANGED => {
            let next_hw_active = code != 0;
            if context.hardware_modifier_mappings_active != next_hw_active {
                context
                    .input
                    .release_hardware_mapped_chords(&context.hardware_modifier_mapping_usages);
            }
            context.hardware_modifier_mappings_active = next_hw_active;
            let mut status = lock_or_recover(&context.shared.status);
            update_modifier_mapping_status(&mut status, context.hardware_modifier_mappings_active);
        }
        EVENT_MODIFIER_MAPPING_DIAGNOSTIC if !bytes.is_null() && length > 0 => {
            let message = String::from_utf8_lossy(std::slice::from_raw_parts(bytes, length));
            if code != 0 {
                log::warn!(target: "axonkey::input", "{message}");
            } else {
                log::info!(target: "axonkey::input", "{message}");
            }
        }
        EVENT_INPUT_REPORT if context.capture && !bytes.is_null() => {
            context.apply_remote_settings();
            let report = std::slice::from_raw_parts(bytes, length);
            if let Some(usages) = context.decoded_usages.take() {
                if let Some(instance) = &context.shared.instance {
                    (instance.on_report)(report_id, report);
                    if !instance.is_current() {
                        context.input.cancel_gestures();
                        context.input.active_usages = usages;
                        return;
                    }
                }
                context.input.process_report(
                    &context.shared,
                    usages,
                    context.hardware_modifier_mappings_active,
                    &context.hardware_modifier_mapping_usages,
                );
            }
        }
        EVENT_BACKEND_ERROR => {
            let mut status = lock_or_recover(&context.shared.status);
            record_backend_error(&mut status, code);
        }
        EVENT_TICK if context.capture => {
            context.apply_remote_settings();
            if !context.input.has_pending_timers() {
                return;
            }
            if context
                .shared
                .instance
                .as_ref()
                .is_none_or(RemoteInstance::is_current)
            {
                context.input.process_timers(&context.shared);
            } else {
                context.input.cancel_gestures();
            }
        }
        _ => {}
    }));
    if result.is_err() {
        let _ = catch_unwind(AssertUnwindSafe(|| {
            log::error!(target: "axonkey::input", "macOS input callback panicked; restarting backend");
            let mut status = lock_or_recover(&context.shared.status);
            status.error = Some("macOS input callback failed unexpectedly".into());
            status.capture_active = false;
            context.shared.restart.store(true, Ordering::Release);
        }));
    }
}

unsafe extern "C" fn decode_report_callback(
    context: *mut c_void,
    report_id: u32,
    bytes: *const u8,
    length: usize,
    output: *mut u64,
    capacity: usize,
) -> usize {
    if context.is_null() || bytes.is_null() || output.is_null() {
        return usize::MAX;
    }
    catch_unwind(AssertUnwindSafe(|| {
        let context = &mut *(context.cast::<WorkerContext>());
        context.decoded_usages = None;
        let Some(usages) = parse_hid_report(report_id, std::slice::from_raw_parts(bytes, length))
        else {
            return usize::MAX;
        };
        let mut known_usages = HashSet::with_capacity(usages.len());
        let mut count = 0usize;
        for usage in usages {
            let Some(source) = source_for_usage(usage) else {
                log::debug!(
                    target: "axonkey::input",
                    "Skipping unregistered RC003 usage 0x{usage:04X} in report {report_id}"
                );
                continue;
            };
            if count >= capacity {
                return usize::MAX;
            }
            *output.add(count) = (u64::from(source.page) << 32) | u64::from(source.usage);
            count += 1;
            known_usages.insert(usage);
        }
        context.decoded_usages = Some(known_usages);
        count
    }))
    .unwrap_or(usize::MAX)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash)]
pub(super) enum MacKey {
    Keyboard { code: u16, modifier: u64 },
    System { kind: i32 },
}

impl Default for MacKey {
    fn default() -> Self {
        Self::keyboard(0)
    }
}

mod remote_output;
pub(super) use remote_output::RemoteOutput;

impl MacKey {
    const fn keyboard(code: u16) -> Self {
        Self::Keyboard { code, modifier: 0 }
    }

    const fn modifier(code: u16, modifier: u64) -> Self {
        Self::Keyboard { code, modifier }
    }

    const fn system(kind: i32) -> Self {
        Self::System { kind }
    }

    fn modifier_flag(self) -> u64 {
        match self {
            Self::Keyboard { modifier, .. } => modifier,
            Self::System { .. } => 0,
        }
    }

    fn hardware_modifier_usage(self) -> Option<u64> {
        let usage = match self {
            Self::Keyboard { code: 59, .. } => 0xe0,
            Self::Keyboard { code: 56, .. } => 0xe1,
            Self::Keyboard { code: 58, .. } => 0xe2,
            Self::Keyboard { code: 55, .. } => 0xe3,
            Self::Keyboard { code: 62, .. } => 0xe4,
            Self::Keyboard { code: 60, .. } => 0xe5,
            Self::Keyboard { code: 61, .. } => 0xe6,
            Self::Keyboard { code: 54, .. } => 0xe7,
            Self::Keyboard { code: 63, .. } => return Some(HID_FUNCTION_USAGE),
            _ => return None,
        };
        Some(HID_KEYBOARD_USAGE_PAGE | usage)
    }
}

pub(super) const FLAG_SHIFT: u64 = 1 << 17;
pub(super) const FLAG_CONTROL: u64 = 1 << 18;
pub(super) const FLAG_OPTION: u64 = 1 << 19;
pub(super) const FLAG_COMMAND: u64 = 1 << 20;
pub(super) const FLAG_FN: u64 = 1 << 23;
pub(super) const FLAG_DEVICE_LEFT_CONTROL: u64 = 0x0000_0001;
pub(super) const FLAG_DEVICE_RIGHT_CONTROL: u64 = 0x0000_2000;
pub(super) const FLAG_DEVICE_LEFT_SHIFT: u64 = 0x0000_0002;
pub(super) const FLAG_DEVICE_RIGHT_SHIFT: u64 = 0x0000_0004;
pub(super) const FLAG_DEVICE_LEFT_COMMAND: u64 = 0x0000_0008;
pub(super) const FLAG_DEVICE_RIGHT_COMMAND: u64 = 0x0000_0010;
pub(super) const FLAG_DEVICE_LEFT_OPTION: u64 = 0x0000_0020;
pub(super) const FLAG_DEVICE_RIGHT_OPTION: u64 = 0x0000_0040;

#[derive(Clone, Copy)]
struct SourceKey {
    id: &'static str,
    page: u16,
    usage: u16,
    original: MacKey,
    preserve_original: bool,
    repeat_initial_ms: u64,
    repeat_interval_ms: u64,
}

fn source_keys() -> &'static [SourceKey] {
    static KEYS: OnceLock<Vec<SourceKey>> = OnceLock::new();
    KEYS.get_or_init(|| {
        crate::devices::descriptor_registry::descriptor_for_kind("rc003")
            .into_iter()
            .flat_map(|descriptor| &descriptor.inputs)
            .filter_map(|input| {
                let (page, usage) = input
                    .sources
                    .iter()
                    .find_map(|source| Some((source.page?, source.usage?)))?;
                let original = mac_key_for_hid_usage(page, usage)?;
                let media = matches!(original, MacKey::System { .. });
                Some(SourceKey {
                    id: crate::devices::descriptor_registry::input_key(input),
                    page,
                    usage,
                    original,
                    preserve_original: input.original,
                    repeat_initial_ms: if media || usage == 0xf1 {
                        MEDIA_REPEAT_INITIAL_MS
                    } else {
                        REPEAT_INITIAL_MS
                    },
                    repeat_interval_ms: if media {
                        MEDIA_REPEAT_INTERVAL_MS
                    } else {
                        REPEAT_INTERVAL_MS
                    },
                })
            })
            .collect()
    })
}

fn native_sources() -> Vec<NativeSource> {
    let voice = crate::devices::descriptor_registry::voice_key("rc003");
    let power = power_key_guard().source;
    source_keys()
        .iter()
        .map(|source| {
            let (kind, code) = match source.original {
                MacKey::Keyboard { code, .. } => (1, i32::from(code)),
                MacKey::System { kind } => (2, kind),
            };
            let usage = (u64::from(source.page) << 32) | u64::from(source.usage);
            NativeSource {
                usage,
                kind,
                code,
                flags: u32::from(voice == Some(source.id)) | (u32::from(usage == power) << 1),
            }
        })
        .collect()
}

fn mac_key_for_hid_usage(page: u16, usage: u16) -> Option<MacKey> {
    if page == 12 {
        return Some(match usage {
            0x41 => MacKey::keyboard(36),
            0xe2 => MacKey::system(7),
            0xe9 => MacKey::system(0),
            0xea => MacKey::system(1),
            0xfc | 0x224 => MacKey::keyboard(51),
            0x223 => MacKey::keyboard(115),
            _ => return None,
        });
    }
    if page != 7 {
        return None;
    }
    Some(match usage {
        0x1e..=0x27 => {
            return mac_key_for_name(
                ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"][usize::from(usage - 0x1e)],
            )
        }
        0x28 => MacKey::keyboard(36),
        0x29 => MacKey::keyboard(53),
        0x35 => MacKey::keyboard(50),
        0x3e => MacKey::keyboard(96),
        0x4a => MacKey::keyboard(115),
        0x4b => MacKey::keyboard(116),
        0x4e => MacKey::keyboard(121),
        0x4f => MacKey::keyboard(124),
        0x50 => MacKey::keyboard(123),
        0x51 => MacKey::keyboard(125),
        0x52 => MacKey::keyboard(126),
        0x65 => MacKey::keyboard(110),
        // The platform adapter preserves RC003's raw Power/Back/volume output.
        0x66 => MacKey::keyboard(90),
        0xf1 => MacKey::keyboard(51),
        0x80 => MacKey::system(0),
        0x81 => MacKey::system(1),
        _ => return None,
    })
}

fn source_for_usage(usage: u16) -> Option<SourceKey> {
    source_keys()
        .iter()
        .copied()
        .find(|source| source.usage == usage)
}

static MANAGED_HELD_KEYS: Mutex<Vec<MacKey>> = Mutex::new(Vec::new());
static CHORD_HELD_MODIFIERS: OnceLock<Mutex<HashMap<MacKey, usize>>> = OnceLock::new();

fn chord_held_modifiers() -> &'static Mutex<HashMap<MacKey, usize>> {
    CHORD_HELD_MODIFIERS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(test)]
pub(super) static TEST_POSTED_KEYS: Mutex<Vec<(MacKey, bool, u64, bool)>> = Mutex::new(Vec::new());

pub(super) fn managed_held_modifier_flags() -> u64 {
    lock_or_recover(&MANAGED_HELD_KEYS)
        .iter()
        .fold(0, |flags, key| flags | key.modifier_flag())
}

fn chord_held_modifier_flags() -> u64 {
    lock_or_recover(chord_held_modifiers())
        .iter()
        .filter(|(_, count)| **count > 0)
        .fold(0, |flags, (key, _)| flags | key.modifier_flag())
}

pub(super) fn active_held_modifier_flags() -> u64 {
    managed_held_modifier_flags() | chord_held_modifier_flags()
}

fn managed_key_is_held(key: MacKey) -> bool {
    lock_or_recover(&MANAGED_HELD_KEYS).contains(&key)
}

pub(super) fn managed_hold_chord(behavior: &NativeBehavior) -> Option<Vec<MacKey>> {
    behavior_chord(behavior)
}

pub(super) fn post_managed_held_key(key: MacKey, down: bool) {
    if down && !managed_output_permitted() {
        return;
    }
    let (should_post, managed_flags) = {
        let mut held = lock_or_recover(&MANAGED_HELD_KEYS);
        let should_post = if down {
            if held.contains(&key) {
                false
            } else {
                held.push(key);
                true
            }
        } else {
            let before = held.len();
            held.retain(|item| *item != key);
            held.len() != before
        };
        let managed = held
            .iter()
            .fold(0, |flags, item| flags | item.modifier_flag());
        (should_post, managed)
    };
    if should_post {
        post_key(
            key,
            down,
            managed_flags | chord_held_modifier_flags(),
            false,
        );
    }
}

fn managed_output_permitted() -> bool {
    #[cfg(test)]
    {
        true
    }
    #[cfg(not(test))]
    {
        InputService::accessibility_granted()
    }
}

#[cfg(test)]
pub(super) fn clear_managed_held_keys_for_test() {
    lock_or_recover(&MANAGED_HELD_KEYS).clear();
    lock_or_recover(chord_held_modifiers()).clear();
    lock_or_recover(&TEST_POSTED_KEYS).clear();
}

struct PressedChord {
    keys: Vec<MacKey>,
}

#[cfg_attr(not(test), allow(dead_code))]
fn press_flags(keys: &[MacKey]) -> Vec<u64> {
    let mut flags = 0;
    keys.iter()
        .map(|key| {
            flags |= key.modifier_flag();
            flags
        })
        .collect()
}

#[cfg_attr(not(test), allow(dead_code))]
fn release_flags(keys: &[MacKey]) -> Vec<u64> {
    (0..keys.len())
        .rev()
        .map(|remaining| {
            keys[..remaining]
                .iter()
                .fold(0, |flags, key| flags | key.modifier_flag())
        })
        .collect()
}

impl PressedChord {
    fn press(keys: &[MacKey]) -> Self {
        log::info!(target: "axonkey::input", "Mapped chord press: keys={keys:?}");
        let mut owned = Vec::new();
        for &key in keys {
            if managed_key_is_held(key) {
                continue;
            }
            if key.modifier_flag() != 0 {
                // Reference-count modifiers across concurrent chords so releasing one
                // chord does not drop a modifier still held by another button.
                let existing_chord_flags = {
                    let mut counts = lock_or_recover(chord_held_modifiers());
                    if let Some(count) = counts.get_mut(&key) {
                        if *count > 0 {
                            *count += 1;
                            owned.push(key);
                            continue;
                        }
                    }
                    counts
                        .iter()
                        .filter(|(_, count)| **count > 0)
                        .fold(0, |flags, (held, _)| flags | held.modifier_flag())
                };
                let flags =
                    managed_held_modifier_flags() | existing_chord_flags | key.modifier_flag();
                if post_key(key, true, flags, false) {
                    *lock_or_recover(chord_held_modifiers())
                        .entry(key)
                        .or_insert(0) += 1;
                    owned.push(key);
                }
            } else {
                let flags = active_held_modifier_flags();
                if post_key(key, true, flags, false) {
                    owned.push(key);
                }
            }
        }
        Self { keys: owned }
    }

    fn release(&mut self) {
        if self.keys.is_empty() {
            return;
        }
        log::info!(target: "axonkey::input", "Mapped chord release: keys={:?}", self.keys);
        // Release in reverse order (base keys first, modifiers last), retaining any
        // modifier flag still owned by another held chord or managed hold.
        for key in self.keys.drain(..).rev() {
            if key.modifier_flag() != 0 {
                let (should_post, remaining_chord_flags) = {
                    let mut counts = lock_or_recover(chord_held_modifiers());
                    let should_post = match counts.get_mut(&key) {
                        Some(count) if *count > 1 => {
                            *count -= 1;
                            false
                        }
                        Some(_) => {
                            counts.remove(&key);
                            true
                        }
                        None => false,
                    };
                    let remaining = counts
                        .iter()
                        .filter(|(_, count)| **count > 0)
                        .fold(0, |flags, (held, _)| flags | held.modifier_flag());
                    (should_post, remaining)
                };
                if should_post {
                    post_key(
                        key,
                        false,
                        managed_held_modifier_flags() | remaining_chord_flags,
                        false,
                    );
                }
            } else {
                let flags = active_held_modifier_flags();
                post_key(key, false, flags, false);
            }
        }
    }

    fn repeat(&self) {
        let flags = self
            .keys
            .iter()
            .fold(active_held_modifier_flags(), |flags, key| {
                flags | key.modifier_flag()
            });
        if let Some(key) = self
            .keys
            .iter()
            .copied()
            .rev()
            .find(|key| key.modifier_flag() == 0)
        {
            post_key(key, true, flags, true);
        }
    }

    fn is_empty(&self) -> bool {
        self.keys.is_empty()
    }
}

impl Drop for PressedChord {
    fn drop(&mut self) {
        self.release();
    }
}

fn post_key(key: MacKey, down: bool, flags: u64, autorepeat: bool) -> bool {
    #[cfg(test)]
    let posted = {
        lock_or_recover(&TEST_POSTED_KEYS).push((key, down, flags, autorepeat));
        true
    };
    #[cfg(not(test))]
    let posted = unsafe {
        match key {
            MacKey::Keyboard { code, modifier } => {
                axonkey_macos_post_key(code, down, flags, autorepeat, modifier != 0)
            }
            MacKey::System { kind } => axonkey_macos_post_system_key(kind, down),
        }
    };
    log::info!(target: "axonkey::input", "RC003 output: key={key:?}, phase={}, flags=0x{flags:X}, autorepeat={autorepeat}, posted={posted}", if down { "down" } else { "up" });
    if !posted {
        log::warn!(target: "axonkey::input", "RC003 output injection failed: key={key:?}, down={down}, autorepeat={autorepeat}");
    }
    posted
}

fn tap_key(key: MacKey) {
    let base = active_held_modifier_flags();
    post_key(key, true, base | key.modifier_flag(), false);
    post_key(key, false, base, false);
}

struct PressState {
    started_at: Instant,
    original: Option<MacKey>,
    long_fired: bool,
    long_repeat_due_at: Option<Instant>,
    passthrough: bool,
    held_outputs: PressedChord,
    click_repeat: Option<RepeatableClick>,
    next_repeat_at: Instant,
    repeat_interval_ms: u64,
}

struct PendingClick {
    due_at: Instant,
    original: Option<MacKey>,
}

#[derive(Default)]
struct ButtonState {
    pressed: Option<PressState>,
    pending_click: Option<PendingClick>,
}

struct ScheduledAction {
    due_at: Instant,
    behavior: NativeBehavior,
}

struct MacVoiceHoldPayload {
    button: &'static str,
    keys: Vec<MacKey>,
    behaviors: Vec<NativeBehavior>,
    sources: Vec<String>,
    pressed: Option<PressedChord>,
}

#[derive(Default)]
struct MacInputState {
    active_usages: HashSet<u16>,
    button_states: HashMap<&'static str, ButtonState>,
    quick_mode: super::quick_mode::QuickMode,
    epoch: Option<Instant>,
    scheduled_actions: Vec<ScheduledAction>,
    voice_hold: super::remote_actions::VoiceDoubleHold<MacVoiceHoldPayload>,
}

impl MacInputState {
    fn has_pending_timers(&mut self) -> bool {
        !self.scheduled_actions.is_empty()
            || !self.voice_hold.is_idle()
            || self.quick_mode.is_active()
            || self
                .button_states
                .values()
                .any(|state| state.pressed.is_some() || state.pending_click.is_some())
    }

    fn elapsed_ms(&mut self, now: Instant) -> u64 {
        let base = *self.epoch.get_or_insert(now);
        now.saturating_duration_since(base).as_millis() as u64
    }

    fn schedule_remote_behaviors(
        &mut self,
        shared: &Shared,
        behaviors: &[NativeBehavior],
        now: Instant,
    ) {
        // Schedule Delay steps via timestamps so CFRunLoop never blocks in thread::sleep.
        let mut due = now;
        for behavior in behaviors.iter().filter(|b| b.enabled()) {
            if self.scheduled_actions.len() >= MAX_SCHEDULED_ACTIONS {
                break;
            }
            match behavior {
                NativeBehavior::Delay { ms, .. } => {
                    log_behavior(behavior);
                    due += Duration::from_millis((*ms).min(300_000));
                }
                NativeBehavior::SwitchProfile { .. } => {
                    self.scheduled_actions.push(ScheduledAction {
                        due_at: due,
                        behavior: behavior.clone(),
                    });
                    // Do not execute remaining actions from the previous profile.
                    break;
                }
                _ => {
                    self.scheduled_actions.push(ScheduledAction {
                        due_at: due,
                        behavior: behavior.clone(),
                    });
                }
            }
        }
        self.drain_scheduled_actions(shared, now);
    }

    fn drain_scheduled_actions(&mut self, shared: &Shared, now: Instant) {
        if self.scheduled_actions.is_empty() {
            return;
        }
        if shared.stop.load(Ordering::Acquire)
            || shared
                .instance
                .as_ref()
                .is_some_and(|instance| !instance.is_current())
        {
            self.scheduled_actions.clear();
            return;
        }
        let mut ready = Vec::new();
        let mut pending = Vec::new();
        for action in self.scheduled_actions.drain(..) {
            if action.due_at <= now {
                ready.push(action);
            } else {
                pending.push(action);
            }
        }
        self.scheduled_actions = pending;
        for action in ready {
            if shared.stop.load(Ordering::Acquire)
                || shared
                    .instance
                    .as_ref()
                    .is_some_and(|instance| !instance.is_current())
            {
                self.scheduled_actions.clear();
                break;
            }
            match &action.behavior {
                NativeBehavior::SwitchProfile {
                    direction, wrap, ..
                } => {
                    log_behavior(&action.behavior);
                    if let Some(instance) = &shared.instance {
                        (instance.switch_profile)(*direction, *wrap);
                    } else {
                        super::profile_switch::execute(
                            super::profile_switch::DeviceId::Rc003,
                            *direction,
                            *wrap,
                        );
                    }
                    // Cancel remaining delayed actions belonging to the old profile.
                    self.scheduled_actions.clear();
                    break;
                }
                behavior => {
                    execute_single_behavior(behavior, 0, super::profile_switch::DeviceId::Rc003);
                }
            }
        }
    }

    fn execute_click_or_original(
        &mut self,
        shared: &Shared,
        behaviors: &[NativeBehavior],
        original: Option<MacKey>,
        now: Instant,
    ) {
        if has_enabled(behaviors) {
            self.schedule_remote_behaviors(shared, behaviors, now);
        } else if let Some(original) = original {
            tap_key(original);
        }
    }

    fn release_hardware_mapped_chords(&mut self, hardware_usages: &HashSet<u16>) {
        for &usage in hardware_usages {
            let Some(source) = source_for_usage(usage) else {
                continue;
            };
            if let Some(state) = self.button_states.get_mut(source.id) {
                if let Some(mut press) = state.pressed.take() {
                    if !press.held_outputs.is_empty() {
                        press.held_outputs.release();
                    }
                    if press.passthrough {
                        if let Some(original) = press.original {
                            post_key(original, false, 0, false);
                        }
                    }
                }
                state.pending_click = None;
            }
        }
    }

    fn try_enter_quick_mode(
        &mut self,
        shared: &Shared,
        settings: &NativeSettings,
        button: &'static str,
        behaviors: &[NativeBehavior],
        still_down: bool,
    ) -> bool {
        let Some(trigger) = super::quick_mode::find_overlay_trigger(behaviors) else {
            return false;
        };
        let source_id = shared
            .instance
            .as_ref()
            .map_or("legacy-rc003", |instance| instance.id.as_str());
        self.quick_mode.enter_trigger(
            source_id,
            "rc003",
            "小米遥控器",
            trigger,
            button,
            still_down,
            &settings.quick_profiles,
        )
    }

    fn execute_quick_executions(
        &mut self,
        shared: &Shared,
        settings: &NativeSettings,
        executions: Vec<super::managed::gesture::Execution>,
        fallback_button: &'static str,
        down: bool,
        now: Instant,
    ) {
        for exec in executions {
            let button = source_keys()
                .iter()
                .find(|s| s.id == exec.input)
                .map_or(fallback_button, |s| s.id);
            if self.try_enter_quick_mode(shared, settings, button, &exec.behaviors, down) {
                continue;
            }
            record_remote_trigger(shared, &exec.input, &exec.behaviors, &exec.sources);
            self.schedule_remote_behaviors(shared, &exec.behaviors, now);
        }
    }

    fn process_report(
        &mut self,
        shared: &Shared,
        usages: HashSet<u16>,
        hardware_modifier_mappings_active: bool,
        hardware_modifier_mapping_usages: &HashSet<u16>,
    ) {
        let pressed = usages
            .difference(&self.active_usages)
            .copied()
            .collect::<Vec<_>>();
        let released = self
            .active_usages
            .difference(&usages)
            .copied()
            .collect::<Vec<_>>();
        self.active_usages = usages;
        let now = Instant::now();
        let now_ms = self.elapsed_ms(now);
        let settings = Arc::clone(&read_or_recover(&shared.settings));

        for usage in pressed {
            if let Some(source) = source_for_usage(usage) {
                log::info!(target: "axonkey::input", "RC003 key: button={}, phase=down, usage=0x{usage:04X}, hardware_mapping={}", source.id, hardware_modifier_mappings_active && hardware_modifier_mapping_usages.contains(&usage));
                emit_remote_key_event(shared, source.id, true);
                if settings.enabled {
                    match self.quick_mode.edge(source.id, true, now_ms) {
                        super::quick_mode::Intercept::PassThrough => {}
                        super::quick_mode::Intercept::Swallow
                        | super::quick_mode::Intercept::Exited => continue,
                        super::quick_mode::Intercept::Execute(execs) => {
                            self.execute_quick_executions(
                                shared, &settings, execs, source.id, true, now,
                            );
                            continue;
                        }
                    }
                }
                if !hardware_modifier_mappings_active
                    || !hardware_modifier_mapping_usages.contains(&usage)
                {
                    self.press_source(shared, source);
                } else if !shared.stop.load(Ordering::Acquire)
                    && shared
                        .instance
                        .as_ref()
                        .is_none_or(RemoteInstance::is_current)
                {
                    // Hardware modifier remaps bypass synthetic output entirely.
                    if let Some(triggers) = settings
                        .behaviors
                        .get(source.id)
                        .filter(|_| settings.enabled)
                    {
                        let key = shared
                            .instance
                            .as_ref()
                            .map(|instance| format!("{}:{}", instance.id, source.id))
                            .unwrap_or_else(|| source.id.to_owned());
                        crate::library_usage::record_trigger(&key, &triggers.click_sources);
                    }
                }
            }
        }
        for usage in released {
            if let Some(source) = source_for_usage(usage) {
                log::info!(target: "axonkey::input", "RC003 key: button={}, phase=up, usage=0x{usage:04X}, hardware_mapping={}", source.id, hardware_modifier_mappings_active && hardware_modifier_mapping_usages.contains(&usage));
                emit_remote_key_event(shared, source.id, false);
                if settings.voice_double_hold_key == Some(source.id) {
                    match self.voice_hold.release(now) {
                        super::remote_actions::VoiceRelease::Ignored => {}
                        super::remote_actions::VoiceRelease::Consumed => continue,
                        super::remote_actions::VoiceRelease::ReleaseNow(mut payload) => {
                            if let Some(mut chord) = payload.pressed.take() {
                                chord.release();
                            }
                            continue;
                        }
                    }
                }
                if settings.enabled {
                    match self.quick_mode.edge(source.id, false, now_ms) {
                        super::quick_mode::Intercept::PassThrough => {}
                        super::quick_mode::Intercept::Swallow
                        | super::quick_mode::Intercept::Exited => continue,
                        super::quick_mode::Intercept::Execute(execs) => {
                            self.execute_quick_executions(
                                shared, &settings, execs, source.id, false, now,
                            );
                            continue;
                        }
                    }
                }
                let has_software_press = self
                    .button_states
                    .get(source.id)
                    .is_some_and(|state| state.pressed.is_some());
                if has_software_press
                    || !hardware_modifier_mappings_active
                    || !hardware_modifier_mapping_usages.contains(&usage)
                {
                    self.release_source(shared, source);
                }
            }
        }
    }

    fn press_source(&mut self, shared: &Shared, source: SourceKey) {
        let settings = Arc::clone(&read_or_recover(&shared.settings));
        let default_triggers = TriggerBehaviors::default();
        let triggers = settings
            .behaviors
            .get(source.id)
            .unwrap_or(&default_triggers);
        let state = self.button_states.entry(source.id).or_default();
        if state.pressed.is_some() {
            log::warn!(target: "axonkey::input", "RC003 duplicate down ignored: button={}", source.id);
            return;
        }
        let now = Instant::now();
        let pending_due = self.button_states.get_mut(source.id).and_then(|state| {
            if state
                .pending_click
                .as_ref()
                .is_some_and(|pending| now >= pending.due_at)
            {
                state.pending_click.take()
            } else {
                None
            }
        });
        if let Some(pending) = pending_due {
            log::info!(target: "axonkey::input", "RC003 gesture: button={}, trigger=click, origin=next_press", source.id);
            if self.try_enter_quick_mode(shared, &settings, source.id, &triggers.click, true) {
                return;
            }
            record_remote_trigger(shared, source.id, &triggers.click, &triggers.click_sources);
            self.execute_click_or_original(shared, &triggers.click, pending.original, now);
        }
        let state = self.button_states.entry(source.id).or_default();
        if !settings.enabled || !has_custom_behavior(triggers) {
            log::info!(target: "axonkey::input", "RC003 passthrough: button={}, mapping_enabled={}", source.id, settings.enabled);
            if source.preserve_original {
                post_key(source.original, true, 0, false);
            }
            state.pressed = Some(PressState {
                started_at: now,
                original: source.preserve_original.then_some(source.original),
                long_fired: false,
                long_repeat_due_at: None,
                passthrough: true,
                held_outputs: PressedChord { keys: Vec::new() },
                click_repeat: None,
                next_repeat_at: now + Duration::from_millis(source.repeat_initial_ms),
                repeat_interval_ms: source.repeat_interval_ms,
            });
            return;
        }

        let click_repeat = repeatable_click(triggers);
        if let Some(action) = click_repeat {
            record_remote_trigger(shared, source.id, &triggers.click, &triggers.click_sources);
            execute_repeatable_click(action);
        }
        if settings.voice_double_hold_key == Some(source.id) {
            if let Some(keys) = continuous_click_chord(triggers) {
                self.voice_hold.press(now, || MacVoiceHoldPayload {
                    button: source.id,
                    keys,
                    behaviors: triggers.click.clone(),
                    sources: triggers.click_sources.clone(),
                    pressed: None,
                });
                return;
            }
        }
        let held_outputs = continuous_click_chord(triggers)
            .map(|keys| {
                log::info!(target: "axonkey::input", "Mapped hold: button={}", source.id);
                for behavior in triggers.click.iter().filter(|behavior| behavior.enabled()) {
                    log_behavior(behavior);
                }
                record_remote_trigger(shared, source.id, &triggers.click, &triggers.click_sources);
                PressedChord::press(&keys)
            })
            .unwrap_or_else(|| PressedChord { keys: Vec::new() });
        state.pressed = Some(PressState {
            started_at: now,
            original: source.preserve_original.then_some(source.original),
            long_fired: false,
            long_repeat_due_at: None,
            passthrough: false,
            held_outputs,
            click_repeat,
            next_repeat_at: now
                + Duration::from_millis(if click_repeat.is_some() {
                    400
                } else {
                    source.repeat_initial_ms
                }),
            repeat_interval_ms: source.repeat_interval_ms,
        });
    }

    fn release_source(&mut self, shared: &Shared, source: SourceKey) {
        let settings = Arc::clone(&read_or_recover(&shared.settings));
        let default_triggers = TriggerBehaviors::default();
        let triggers = settings
            .behaviors
            .get(source.id)
            .unwrap_or(&default_triggers);
        let Some(state) = self.button_states.get_mut(source.id) else {
            log::warn!(target: "axonkey::input", "RC003 unmatched key-up ignored: button={}", source.id);
            return;
        };
        let Some(mut press) = state.pressed.take() else {
            log::warn!(target: "axonkey::input", "RC003 unmatched key-up ignored: button={}", source.id);
            return;
        };
        let now = Instant::now();
        log::info!(target: "axonkey::input", "RC003 release handling: button={}, held_ms={}, held_outputs={}, passthrough={}, long_fired={}", source.id, press.started_at.elapsed().as_millis(), press.held_outputs.keys.len(), press.passthrough, press.long_fired);
        if press.click_repeat.is_some() {
            state.pending_click = None;
            return;
        }
        if !press.held_outputs.is_empty() {
            press.held_outputs.release();
            state.pending_click = None;
            return;
        }
        if press.passthrough {
            if let Some(original) = press.original {
                post_key(original, false, 0, false);
            }
            state.pending_click = None;
            return;
        }
        if press.long_fired {
            state.pending_click = None;
            return;
        }
        let long_enabled = has_enabled(&triggers.long_press);
        if long_enabled && press.started_at.elapsed() >= Duration::from_millis(LONG_PRESS_MS) {
            state.pending_click = None;
            log::info!(target: "axonkey::input", "RC003 gesture: button={}, trigger=long_press, origin=key_up", source.id);
            if self.try_enter_quick_mode(shared, &settings, source.id, &triggers.long_press, false)
            {
                return;
            }
            record_remote_trigger(
                shared,
                source.id,
                &triggers.long_press,
                &triggers.long_press_sources,
            );
            self.schedule_remote_behaviors(shared, &triggers.long_press, now);
            return;
        }
        if has_enabled(&triggers.double_click) {
            let had_pending = self
                .button_states
                .get_mut(source.id)
                .and_then(|s| s.pending_click.take())
                .is_some();
            if had_pending {
                log::info!(target: "axonkey::input", "RC003 gesture: button={}, trigger=double_click", source.id);
                if self.try_enter_quick_mode(
                    shared,
                    &settings,
                    source.id,
                    &triggers.double_click,
                    false,
                ) {
                    return;
                }
                record_remote_trigger(
                    shared,
                    source.id,
                    &triggers.double_click,
                    &triggers.double_click_sources,
                );
                self.schedule_remote_behaviors(shared, &triggers.double_click, now);
            } else {
                log::info!(target: "axonkey::input", "RC003 click pending: button={}", source.id);
                if let Some(state) = self.button_states.get_mut(source.id) {
                    state.pending_click = Some(PendingClick {
                        due_at: now + Duration::from_millis(DOUBLE_CLICK_MS),
                        original: press.original,
                    });
                }
            }
        } else {
            state.pending_click = None;
            log::info!(target: "axonkey::input", "RC003 gesture: button={}, trigger=click", source.id);
            if self.try_enter_quick_mode(shared, &settings, source.id, &triggers.click, false) {
                return;
            }
            record_remote_trigger(shared, source.id, &triggers.click, &triggers.click_sources);
            self.execute_click_or_original(shared, &triggers.click, press.original, now);
        }
    }

    fn process_timers(&mut self, shared: &Shared) {
        let settings = Arc::clone(&read_or_recover(&shared.settings));
        if !settings.enabled {
            self.release_all();
            return;
        }
        let now = Instant::now();
        let (voice_release, voice_activate) = self.voice_hold.tick(now);
        if let Some(mut payload) = voice_release {
            if let Some(mut chord) = payload.pressed.take() {
                chord.release();
            }
        }
        if let Some(payload) = voice_activate {
            log::info!(target: "axonkey::input", "Mapped voice double-hold: button={}", payload.button);
            for behavior in payload
                .behaviors
                .iter()
                .filter(|behavior| behavior.enabled())
            {
                log_behavior(behavior);
            }
            record_remote_trigger(shared, payload.button, &payload.behaviors, &payload.sources);
            payload.pressed = Some(PressedChord::press(&payload.keys));
        }
        self.drain_scheduled_actions(shared, now);
        let now_ms = self.elapsed_ms(now);
        if let Some(execs) = self.quick_mode.tick(now_ms) {
            self.execute_quick_executions(shared, &settings, execs, "power", false, now);
        }
        let default_triggers = TriggerBehaviors::default();
        let mut deferred_quick: Vec<(&'static str, Vec<NativeBehavior>, bool)> = Vec::new();
        let mut deferred_behaviors: Vec<Vec<NativeBehavior>> = Vec::new();
        let mut deferred_clicks: Vec<(Vec<NativeBehavior>, Option<MacKey>)> = Vec::new();
        for source in source_keys().iter().copied() {
            let Some(state) = self.button_states.get_mut(source.id) else {
                continue;
            };
            let triggers = settings
                .behaviors
                .get(source.id)
                .unwrap_or(&default_triggers);
            if let Some(press) = state.pressed.as_mut() {
                if let Some(action) = press.click_repeat {
                    if repeatable_click(triggers) != Some(action) {
                        // Consume the old gesture when its mapping changes during a hold.
                        press.click_repeat = None;
                        press.long_fired = true;
                        state.pending_click = None;
                    } else {
                        if now >= press.next_repeat_at {
                            execute_repeatable_click(action);
                            press.next_repeat_at = now + Duration::from_millis(80);
                        }
                        continue;
                    }
                }
                let reached_long_press =
                    now.duration_since(press.started_at) >= Duration::from_millis(LONG_PRESS_MS);
                if press.held_outputs.is_empty()
                    && !press.long_fired
                    && !press.passthrough
                    && reached_long_press
                    && has_enabled(&triggers.long_press)
                {
                    log::info!(target: "axonkey::input", "RC003 gesture: button={}, trigger=long_press, origin=timer", source.id);
                    if super::quick_mode::find_overlay_trigger(&triggers.long_press).is_some() {
                        press.long_fired = true;
                        deferred_quick.push((source.id, triggers.long_press.clone(), true));
                    } else {
                        record_remote_trigger(
                            shared,
                            source.id,
                            &triggers.long_press,
                            &triggers.long_press_sources,
                        );
                        deferred_behaviors.push(triggers.long_press.clone());
                        press.long_fired = true;
                        press.long_repeat_due_at =
                            Some(now + Duration::from_millis(LONG_PRESS_REPEAT_INITIAL_MS));
                    }
                    state.pending_click = None;
                }
                if let Some(due_at) = press.long_repeat_due_at {
                    if !has_enabled(&triggers.long_press)
                        || !is_long_press_repeatable(&triggers.long_press)
                    {
                        press.long_repeat_due_at = None;
                    } else if now >= due_at {
                        log::info!(target: "axonkey::input", "RC003 repeat: button={}, trigger=long_press, origin=timer, held_ms={}", source.id, now.duration_since(press.started_at).as_millis());
                        deferred_behaviors.push(triggers.long_press.clone());
                        press.long_repeat_due_at =
                            Some(now + Duration::from_millis(LONG_PRESS_REPEAT_INTERVAL_MS));
                    }
                }
                if now >= press.next_repeat_at {
                    if !press.held_outputs.is_empty() || press.passthrough {
                        log::info!(target: "axonkey::input", "RC003 repeat: button={}, origin=timer, held_ms={}, passthrough={}", source.id, now.duration_since(press.started_at).as_millis(), press.passthrough);
                    }
                    if !press.held_outputs.is_empty() {
                        press.held_outputs.repeat();
                    } else if press.passthrough {
                        if let Some(original) = press.original {
                            post_key(original, true, 0, true);
                        }
                    }
                    press.next_repeat_at = now + Duration::from_millis(press.repeat_interval_ms);
                }
            }
            if pending_click_is_due(state, now) {
                log::info!(target: "axonkey::input", "RC003 gesture: button={}, trigger=click, origin=timer", source.id);
                if let Some(pending) = state.pending_click.take() {
                    if super::quick_mode::find_overlay_trigger(&triggers.click).is_some() {
                        deferred_quick.push((source.id, triggers.click.clone(), false));
                    } else {
                        record_remote_trigger(
                            shared,
                            source.id,
                            &triggers.click,
                            &triggers.click_sources,
                        );
                        deferred_clicks.push((triggers.click.clone(), pending.original));
                    }
                }
            }
        }
        for behaviors in deferred_behaviors {
            self.schedule_remote_behaviors(shared, &behaviors, now);
        }
        for (behaviors, original) in deferred_clicks {
            self.execute_click_or_original(shared, &behaviors, original, now);
        }
        for (button, behaviors, still_down) in deferred_quick {
            let _ = self.try_enter_quick_mode(shared, &settings, button, &behaviors, still_down);
        }
    }

    fn release_all(&mut self) {
        self.cancel_gestures();
        self.active_usages.clear();
    }

    fn cancel_gestures(&mut self) {
        self.quick_mode.reset();
        self.scheduled_actions.clear();
        for mut payload in self.voice_hold.cancel() {
            if let Some(mut chord) = payload.pressed.take() {
                chord.release();
            }
        }
        for (button, state) in self.button_states.iter_mut() {
            if let Some(mut press) = state.pressed.take() {
                log::info!(target: "axonkey::input", "Mapped forced release: button={button}, held_ms={}, held_outputs={}, passthrough={}", press.started_at.elapsed().as_millis(), press.held_outputs.keys.len(), press.passthrough);
                if !press.held_outputs.is_empty() {
                    press.held_outputs.release();
                }
                if press.passthrough {
                    if let Some(original) = press.original {
                        post_key(original, false, 0, false);
                    }
                }
            }
            state.pending_click = None;
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteKeyEvent {
    button: &'static str,
    pressed: bool,
}

fn emit_remote_key_event(shared: &Shared, button: &'static str, pressed: bool) {
    let app = read_or_recover(&shared.event_app).clone();
    if let Some(app) = app {
        let _ = app.emit("axonkey-remote-key", RemoteKeyEvent { button, pressed });
    }
}

fn pending_click_is_due(state: &ButtonState, now: Instant) -> bool {
    state.pressed.is_none()
        && state
            .pending_click
            .as_ref()
            .is_some_and(|pending| now >= pending.due_at)
}

fn parse_hid_report(report_id: u32, report: &[u8]) -> Option<HashSet<u16>> {
    let descriptor = crate::devices::descriptor_registry::descriptor_for_kind("rc003")?;
    if !descriptor
        .reports
        .values()
        .any(|candidate| candidate.report_id.map(u32::from) == Some(report_id))
    {
        return None;
    }
    let values = crate::devices::engine::decode_descriptor(descriptor, report)?;
    Some(
        descriptor
            .inputs
            .iter()
            .filter(|input| values.get(&input.id).is_some_and(|value| *value > 0.0))
            .filter_map(|input| input.sources.iter().find_map(|source| source.usage))
            .collect(),
    )
}

fn has_enabled(behaviors: &[NativeBehavior]) -> bool {
    behaviors.iter().any(NativeBehavior::enabled)
}

fn is_long_press_repeatable(behaviors: &[NativeBehavior]) -> bool {
    let mut has_action = false;
    for behavior in behaviors.iter().filter(|behavior| behavior.enabled()) {
        match behavior {
            NativeBehavior::Key { .. }
            | NativeBehavior::Shortcut { .. }
            | NativeBehavior::Mouse { .. }
            | NativeBehavior::Wheel { .. }
            | NativeBehavior::CursorMove { .. } => {
                has_action = true;
            }
            NativeBehavior::Delay { .. } => {}
            NativeBehavior::RunCommand { .. }
            | NativeBehavior::OpenApp { .. }
            | NativeBehavior::OpenPath { .. }
            | NativeBehavior::OpenWebsite { .. }
            | NativeBehavior::HttpRequest { .. }
            | NativeBehavior::TypeText { .. }
            | NativeBehavior::CopyText { .. }
            | NativeBehavior::Paste { .. }
            | NativeBehavior::SwitchProfile { .. }
            | NativeBehavior::QuickOverlay { .. }
            | NativeBehavior::ClipboardOverlay { .. }
            | NativeBehavior::Disabled { .. } => return false,
        }
    }
    has_action
}

fn has_custom_behavior(triggers: &TriggerBehaviors) -> bool {
    has_enabled(&triggers.click)
        || has_enabled(&triggers.double_click)
        || has_enabled(&triggers.long_press)
}

fn continuous_click_chord(triggers: &TriggerBehaviors) -> Option<Vec<MacKey>> {
    if has_enabled(&triggers.double_click) || has_enabled(&triggers.long_press) {
        return None;
    }
    let mut enabled_clicks = triggers.click.iter().filter(|behavior| behavior.enabled());
    let behavior = enabled_clicks.next()?;
    if enabled_clicks.next().is_some() {
        return None;
    }
    behavior_chord(behavior)
}

fn continuous_click_wheel(triggers: &TriggerBehaviors) -> Option<WheelDirection> {
    match repeatable_click(triggers) {
        Some(RepeatableClick::Wheel(direction)) => Some(direction),
        _ => None,
    }
}

fn execute_repeatable_click(action: RepeatableClick) {
    match action {
        RepeatableClick::Wheel(direction) => post_wheel(direction),
        RepeatableClick::CursorMove {
            direction,
            distance,
        } => post_cursor_move(direction, distance),
    }
}

fn wheel_axes(direction: WheelDirection) -> (i32, i32) {
    // Quartz line scrolling: positive values move up / left.
    match direction {
        WheelDirection::Up => (1, 0),
        WheelDirection::Down => (-1, 0),
        WheelDirection::Left => (0, 1),
        WheelDirection::Right => (0, -1),
    }
}

#[cfg(test)]
thread_local! {
    static TEST_WHEELS: std::cell::RefCell<Vec<WheelDirection>> = const { std::cell::RefCell::new(Vec::new()) };
    static TEST_MOVES: std::cell::RefCell<Vec<(i32, i32)>> = const { std::cell::RefCell::new(Vec::new()) };
    static TEST_ABSOLUTE_MOVES: std::cell::RefCell<Vec<(u16, u16)>> = const { std::cell::RefCell::new(Vec::new()) };
    static TEST_MOBILE_WHEEL_PIXELS: std::cell::RefCell<Vec<(i32, i32)>> = const { std::cell::RefCell::new(Vec::new()) };
    static TEST_MOBILE_MOUSE_BUTTONS: std::cell::RefCell<Vec<(MouseButton, bool)>> = const { std::cell::RefCell::new(Vec::new()) };
}

static MOBILE_HELD_MOUSE_BUTTONS: AtomicU32 = AtomicU32::new(0);

fn mobile_mouse_button_mask(button: MouseButton) -> u32 {
    match button {
        MouseButton::Left => 1 << 0,
        MouseButton::Right => 1 << 1,
        MouseButton::Middle => 1 << 2,
        MouseButton::Back | MouseButton::Forward => 0,
    }
}

#[cfg(not(test))]
fn mouse_button_code(button: MouseButton) -> i32 {
    match button {
        MouseButton::Left => 0,
        MouseButton::Right => 1,
        MouseButton::Middle => 2,
        MouseButton::Back => 3,
        MouseButton::Forward => 4,
    }
}

pub(super) fn reset_mobile_mouse_buttons() {
    MOBILE_HELD_MOUSE_BUTTONS.store(0, Ordering::Release);
}

pub(super) fn execute_single_mobile_behavior(behavior: &NativeBehavior) -> Result<(), String> {
    if !behavior.enabled() {
        return Ok(());
    }
    let needs_accessibility = matches!(
        behavior,
        NativeBehavior::Key { .. }
            | NativeBehavior::Shortcut { .. }
            | NativeBehavior::Mouse { .. }
            | NativeBehavior::Wheel { .. }
            | NativeBehavior::CursorMove { .. }
            | NativeBehavior::TypeText { .. }
            | NativeBehavior::Paste { .. }
    );
    if needs_accessibility && !managed_output_permitted() {
        return Err("请在 macOS 系统设置中授予 Axonkey 辅助功能权限".into());
    }
    execute_single_behavior(
        behavior,
        DEFAULT_KEY_HOLD_MS,
        super::profile_switch::DeviceId::Rc003,
    );
    Ok(())
}

pub(super) fn inject_relative_motion(dx: i32, dy: i32) -> Result<(), String> {
    if !managed_output_permitted() {
        return Err("请在 macOS 系统设置中授予 Axonkey 辅助功能权限".into());
    }
    #[cfg(test)]
    {
        TEST_MOVES.with(|events| events.borrow_mut().push((dx, dy)));
        return Ok(());
    }
    #[cfg(not(test))]
    {
        let held = MOBILE_HELD_MOUSE_BUTTONS.load(Ordering::Acquire);
        if unsafe { axonkey_macos_post_mouse_move_with_buttons(dx, dy, held) } {
            Ok(())
        } else {
            Err(format!("相对光标移动注入失败 (dx={dx}, dy={dy})"))
        }
    }
}

pub(super) fn inject_absolute_pointer(u: f64, v: f64) -> Result<(), String> {
    if !u.is_finite() || !v.is_finite() {
        return Err("绝对坐标包含非有限浮点数".into());
    }
    if !managed_output_permitted() {
        return Err("请在 macOS 系统设置中授予 Axonkey 辅助功能权限".into());
    }
    let abs_x = (u.clamp(0.0, 1.0) * 65535.0).round() as u16;
    let abs_y = (v.clamp(0.0, 1.0) * 65535.0).round() as u16;
    #[cfg(test)]
    {
        TEST_ABSOLUTE_MOVES.with(|events| events.borrow_mut().push((abs_x, abs_y)));
        return Ok(());
    }
    #[cfg(not(test))]
    {
        let held = MOBILE_HELD_MOUSE_BUTTONS.load(Ordering::Acquire);
        if unsafe { axonkey_macos_post_absolute_mouse_move_with_buttons(abs_x, abs_y, held) } {
            Ok(())
        } else {
            Err(format!("绝对光标定位失败 (u={u:.3}, v={v:.3})"))
        }
    }
}

pub(super) fn inject_wheel_delta(delta: i32, horizontal: bool) -> Result<(), String> {
    if delta == 0 {
        return Ok(());
    }
    if !managed_output_permitted() {
        return Err("请在 macOS 系统设置中授予 Axonkey 辅助功能权限".into());
    }
    // MobileInputController scales logical scroll deltas for Windows WHEEL_DELTA (120 per notch).
    // Convert to smooth Quartz pixel scroll (~1/3 scale) and align horizontal sign (Quartz +axis2 = left).
    let scaled = (f64::from(delta) / 3.0).round() as i32;
    let px = if scaled == 0 { delta.signum() } else { scaled };
    let (vertical, horiz) = if horizontal { (0, -px) } else { (px, 0) };
    #[cfg(test)]
    {
        TEST_MOBILE_WHEEL_PIXELS.with(|events| events.borrow_mut().push((vertical, horiz)));
        return Ok(());
    }
    #[cfg(not(test))]
    {
        if unsafe { axonkey_macos_post_wheel_pixels(vertical, horiz) } {
            Ok(())
        } else {
            Err(format!(
                "滚轮注入失败 (delta={delta}, horizontal={horizontal})"
            ))
        }
    }
}

pub(super) fn inject_mouse_button_edge(button: MouseButton, down: bool) -> Result<(), String> {
    if down && !managed_output_permitted() {
        return Err("请在 macOS 系统设置中授予 Axonkey 辅助功能权限".into());
    }
    let mask = mobile_mouse_button_mask(button);
    if mask != 0 {
        if down {
            MOBILE_HELD_MOUSE_BUTTONS.fetch_or(mask, Ordering::AcqRel);
        } else {
            MOBILE_HELD_MOUSE_BUTTONS.fetch_and(!mask, Ordering::AcqRel);
        }
    }
    #[cfg(test)]
    {
        TEST_MOBILE_MOUSE_BUTTONS.with(|events| events.borrow_mut().push((button, down)));
        return Ok(());
    }
    #[cfg(not(test))]
    {
        let code = mouse_button_code(button);
        if unsafe { axonkey_macos_post_mouse_button(code, down) } {
            Ok(())
        } else {
            Err(format!("鼠标按键注入失败 ({button:?}, down={down})"))
        }
    }
}

pub(super) fn inject_virtual_key_edge(key: &str, down: bool) -> Result<(), String> {
    if down && !managed_output_permitted() {
        return Err("请在 macOS 系统设置中授予 Axonkey 辅助功能权限".into());
    }
    let Some(keys) = parse_chord(key) else {
        return Err(format!("不支持的按键: {key}"));
    };
    if down {
        for mac_key in keys {
            post_managed_held_key(mac_key, true);
        }
    } else {
        for mac_key in keys.into_iter().rev() {
            post_managed_held_key(mac_key, false);
        }
    }
    Ok(())
}

#[cfg(test)]
pub(super) fn take_test_mobile_events() -> (
    Vec<(i32, i32)>,
    Vec<(u16, u16)>,
    Vec<(i32, i32)>,
    Vec<(MouseButton, bool)>,
    Vec<(MacKey, bool, u64, bool)>,
) {
    let moves = TEST_MOVES.with(|e| std::mem::take(&mut *e.borrow_mut()));
    let abs = TEST_ABSOLUTE_MOVES.with(|e| std::mem::take(&mut *e.borrow_mut()));
    let wheels = TEST_MOBILE_WHEEL_PIXELS.with(|e| std::mem::take(&mut *e.borrow_mut()));
    let buttons = TEST_MOBILE_MOUSE_BUTTONS.with(|e| std::mem::take(&mut *e.borrow_mut()));
    let keys = std::mem::take(&mut *lock_or_recover(&TEST_POSTED_KEYS));
    (moves, abs, wheels, buttons, keys)
}

#[cfg(test)]
fn post_wheel(direction: WheelDirection) {
    TEST_WHEELS.with(|events| events.borrow_mut().push(direction));
}

#[cfg(not(test))]
fn post_wheel(direction: WheelDirection) {
    let (vertical, horizontal) = wheel_axes(direction);
    if !unsafe { axonkey_macos_post_wheel(vertical, horizontal) } {
        log::warn!(target: "axonkey::input", "Wheel injection failed: {direction:?}");
    }
}

#[cfg(test)]
fn post_cursor_move(direction: WheelDirection, distance: u32) {
    TEST_MOVES.with(|events| events.borrow_mut().push(cursor_delta(direction, distance)));
}

#[cfg(not(test))]
fn post_cursor_move(direction: WheelDirection, distance: u32) {
    let (dx, dy) = cursor_delta(direction, distance);
    if !unsafe { axonkey_macos_post_mouse_move(dx, dy) } {
        log::warn!(target: "axonkey::input", "Cursor move injection failed: {direction:?}, distance={distance}");
    }
}

#[cfg(test)]
pub(super) fn post_absolute_cursor_move(abs_x: u16, abs_y: u16) {
    TEST_ABSOLUTE_MOVES.with(|events| events.borrow_mut().push((abs_x, abs_y)));
}

#[cfg(not(test))]
pub(super) fn post_absolute_cursor_move(abs_x: u16, abs_y: u16) {
    if !unsafe { axonkey_macos_post_absolute_mouse_move(abs_x, abs_y) } {
        log::warn!(target: "axonkey::input", "Absolute cursor move injection failed: x={abs_x}, y={abs_y}");
    }
}

fn supports_hardware_modifier_remap(source: &SourceKey) -> bool {
    // Back 0xF1 and volume 0x80/0x81 are raw RC003 usages. macOS does not
    // translate them through HID UserKeyMapping, unlike Home and the other
    // standard keyboard usages. A hardware entry for them suppresses the
    // software chord and the browser receives nothing.
    !matches!(source.usage, 0xf1 | 0x80 | 0x81)
}

fn key_used_in_reachable_quick_profile(settings: &NativeSettings, key: &str) -> bool {
    let in_quick_profile = settings
        .behaviors
        .values()
        .flat_map(|t| t.iter())
        .filter_map(|behavior| match behavior {
            NativeBehavior::QuickOverlay {
                enabled: true,
                profile_id,
            } => settings.quick_profiles.get(profile_id.trim()),
            _ => None,
        })
        .any(|profile| profile.behaviors.get(key).is_some_and(has_custom_behavior));
    if in_quick_profile {
        return true;
    }
    super::quick_mode::classify_clipboard_nav("rc003", key).is_some()
        && settings.behaviors.iter().any(|(trigger_key, triggers)| {
            trigger_key != key
                && triggers.iter().any(|behavior| {
                    matches!(
                        behavior,
                        NativeBehavior::ClipboardOverlay { enabled: true, .. }
                    )
                })
        })
}

fn hardware_modifier_mappings(settings: &NativeSettings) -> Vec<HardwareModifierMapping> {
    if !settings.enabled {
        return Vec::new();
    }
    source_keys()
        .iter()
        .filter(|source| {
            supports_hardware_modifier_remap(source)
                && settings.voice_double_hold_key != Some(source.id)
                && !key_used_in_reachable_quick_profile(settings, source.id)
        })
        .filter_map(|source| {
            let keys = continuous_click_chord(settings.behaviors.get(source.id)?)?;
            if keys.len() != 1 {
                return None;
            }
            Some(HardwareModifierMapping {
                source: (u64::from(source.page) << 32) | u64::from(source.usage),
                destination: keys[0].hardware_modifier_usage()?,
            })
        })
        .collect()
}

fn hardware_capture_mappings(settings: &NativeSettings) -> Vec<HardwareModifierMapping> {
    let mut mappings = hardware_modifier_mappings(settings);
    if settings.enabled
        && !mappings
            .iter()
            .any(|mapping| mapping.source == power_key_guard().source)
    {
        mappings.push(power_key_guard());
    }
    mappings
}

fn capture_configuration_changed(current: &NativeSettings, next: &NativeSettings) -> bool {
    current.enabled != next.enabled
        || hardware_capture_mappings(current) != hardware_capture_mappings(next)
}

fn hardware_action_usages(mappings: &[HardwareModifierMapping]) -> HashSet<u16> {
    // F20 only neutralizes Power; its configured gestures still run in software.
    mappings
        .iter()
        .filter(|mapping| **mapping != power_key_guard())
        .map(|mapping| mapping.source as u16)
        .collect()
}

fn record_remote_trigger(
    shared: &Shared,
    input: &str,
    behaviors: &[NativeBehavior],
    sources: &[String],
) {
    let accessibility_allowed = match shared.status.try_lock() {
        Ok(status) => status.accessibility_granted != Some(false),
        Err(std::sync::TryLockError::Poisoned(poisoned)) => {
            poisoned.into_inner().accessibility_granted != Some(false)
        }
        Err(std::sync::TryLockError::WouldBlock) => false,
    };
    // A fresh AX permission query can delay key repeat; telemetry uses the cached result.
    if !shared.stop.load(Ordering::Acquire)
        && shared
            .instance
            .as_ref()
            .is_none_or(RemoteInstance::is_current)
        && accessibility_allowed
        && behaviors.iter().any(|behavior| {
            behavior.enabled() && !matches!(behavior, NativeBehavior::Disabled { .. })
        })
    {
        let key = shared
            .instance
            .as_ref()
            .map(|instance| format!("{}:{input}", instance.id))
            .unwrap_or_else(|| input.to_owned());
        crate::library_usage::record_trigger(&key, sources);
    }
}

pub(super) fn execute_mouse_behavior(behavior: &NativeBehavior, hold_ms: u64) {
    execute_behaviors_with_hold(
        std::slice::from_ref(behavior),
        hold_ms,
        super::profile_switch::DeviceId::Mouse,
    );
}

#[allow(dead_code)]
pub(super) fn execute_quick_overlay_behavior(
    behavior: &NativeBehavior,
    hold_ms: u64,
    device_id: super::profile_switch::DeviceId,
) {
    execute_behaviors_with_hold(std::slice::from_ref(behavior), hold_ms, device_id);
}

pub(super) fn execute_behaviors(behaviors: &[NativeBehavior]) {
    execute_behaviors_with_hold(
        behaviors,
        DEFAULT_KEY_HOLD_MS,
        super::profile_switch::DeviceId::Rc003,
    );
}

fn execute_single_behavior(
    behavior: &NativeBehavior,
    hold_ms: u64,
    device_id: super::profile_switch::DeviceId,
) -> bool {
    log_behavior(behavior);
    match behavior {
        NativeBehavior::Key { .. } | NativeBehavior::Shortcut { .. } => {
            if let Some(keys) = behavior_chord(behavior) {
                let mut pressed = PressedChord::press(&keys);
                if hold_ms > 0 && !pressed.is_empty() {
                    thread::sleep(Duration::from_millis(hold_ms.min(1000)));
                }
                pressed.release();
            }
        }
        NativeBehavior::Paste { text, .. } => {
            let _ = super::text_output::paste_with(text, || {
                if let Some(keys) = behavior_chord(&NativeBehavior::Shortcut {
                    enabled: true,
                    keys: vec!["Win".into(), "V".into()],
                }) {
                    PressedChord::press(&keys).release();
                }
            });
        }
        NativeBehavior::TypeText { text, .. } => {
            let utf16 = text.encode_utf16().collect::<Vec<_>>();
            if !utf16.is_empty() {
                let posted = unsafe { axonkey_macos_post_text(utf16.as_ptr(), utf16.len()) };
                log::info!(target: "axonkey::input", "Mapped text input output: utf16_units={}, posted={posted}", utf16.len());
                if !posted {
                    log::warn!(target: "axonkey::input", "Mapped text input injection failed");
                }
            }
        }
        NativeBehavior::CopyText { text, .. } => super::text_output::copy_text(text),
        NativeBehavior::Delay { ms, .. } => {
            thread::sleep(Duration::from_millis((*ms).min(300_000)));
        }
        NativeBehavior::SwitchProfile {
            direction, wrap, ..
        } => {
            super::profile_switch::execute(device_id, *direction, *wrap);
            return true;
        }
        NativeBehavior::QuickOverlay { .. }
        | NativeBehavior::ClipboardOverlay { .. }
        | NativeBehavior::Disabled { .. } => {}
        NativeBehavior::OpenPath { .. }
        | NativeBehavior::OpenApp { .. }
        | NativeBehavior::OpenWebsite { .. }
        | NativeBehavior::RunCommand { .. }
        | NativeBehavior::HttpRequest { .. } => super::launch::execute(behavior),
        NativeBehavior::Wheel { direction, .. } => post_wheel(*direction),
        NativeBehavior::CursorMove {
            direction,
            distance,
            ..
        } => post_cursor_move(*direction, *distance),
        NativeBehavior::Mouse { button, .. } => {
            let code = match button {
                MouseButton::Left => 0,
                MouseButton::Right => 1,
                MouseButton::Middle => 2,
                MouseButton::Back => 3,
                MouseButton::Forward => 4,
            };
            if !unsafe { axonkey_macos_post_mouse_click(code) } {
                log::warn!(target: "axonkey::input", "Mouse button injection failed: {button:?}");
            }
        }
    }
    false
}

fn execute_behaviors_with_hold(
    behaviors: &[NativeBehavior],
    hold_ms: u64,
    device_id: super::profile_switch::DeviceId,
) {
    for behavior in behaviors.iter().filter(|behavior| behavior.enabled()) {
        if execute_single_behavior(behavior, hold_ms, device_id) {
            break;
        }
    }
}

fn log_behavior(behavior: &NativeBehavior) {
    match behavior {
        NativeBehavior::Wheel { direction, .. } => {
            log::info!(target: "axonkey::input", "Mapped wheel: {direction:?}")
        }
        NativeBehavior::CursorMove {
            direction,
            distance,
            ..
        } => {
            log::info!(target: "axonkey::input", "Mapped cursor move: {direction:?}, distance={distance}")
        }
        NativeBehavior::Mouse { button, .. } => {
            log::info!(target: "axonkey::input", "Mapped mouse button: {button:?}")
        }
        NativeBehavior::Key { key, .. } => {
            log::info!(target: "axonkey::input", "Mapped action: type=key, key={key:?}")
        }
        NativeBehavior::Shortcut { keys, .. } => {
            log::info!(target: "axonkey::input", "Mapped action: type=shortcut, keys={keys:?}")
        }
        NativeBehavior::TypeText { text, .. } => {
            log::info!(target: "axonkey::input", "Mapped action: type=typeText, chars={}", text.chars().count())
        }
        NativeBehavior::CopyText { text, .. } => {
            log::info!(target: "axonkey::input", "Mapped action: type=copyText, chars={}", text.chars().count())
        }
        NativeBehavior::Paste { text, .. } => {
            log::info!(target: "axonkey::input", "Mapped action: type=paste, chars={}", text.chars().count())
        }
        NativeBehavior::Delay { ms, .. } => {
            log::info!(target: "axonkey::input", "Mapped action: type=delay, effective_ms={}", (*ms).min(300_000))
        }
        NativeBehavior::SwitchProfile {
            direction, wrap, ..
        } => {
            log::info!(target: "axonkey::input", "Mapped profile switch: direction={direction:?}, wrap={wrap}")
        }
        NativeBehavior::QuickOverlay { profile_id, .. } => {
            log::info!(target: "axonkey::input", "Mapped quick overlay: profile_id={profile_id:?}")
        }
        NativeBehavior::ClipboardOverlay { action, .. } => {
            log::info!(target: "axonkey::input", "Mapped clipboard overlay: action={action:?}")
        }
        NativeBehavior::Disabled { .. } => {
            log::info!(target: "axonkey::input", "Mapped action: type=disabled")
        }
        NativeBehavior::OpenPath { .. }
        | NativeBehavior::OpenApp { .. }
        | NativeBehavior::OpenWebsite { .. }
        | NativeBehavior::RunCommand { .. }
        | NativeBehavior::HttpRequest { .. } => {}
    }
}

fn behavior_chord(behavior: &NativeBehavior) -> Option<Vec<MacKey>> {
    match behavior {
        NativeBehavior::Key { key, .. } => parse_chord(key),
        NativeBehavior::Shortcut { keys, .. } => {
            let chord = keys
                .iter()
                .filter_map(|key| parse_chord(key))
                .flatten()
                .fold(Vec::new(), |mut result, key| {
                    if !result.contains(&key) {
                        result.push(key);
                    }
                    result
                });
            (!chord.is_empty()).then_some(chord)
        }
        NativeBehavior::Wheel { .. }
        | NativeBehavior::CursorMove { .. }
        | NativeBehavior::Mouse { .. }
        | NativeBehavior::TypeText { .. }
        | NativeBehavior::CopyText { .. }
        | NativeBehavior::OpenPath { .. }
        | NativeBehavior::Paste { .. }
        | NativeBehavior::OpenApp { .. }
        | NativeBehavior::OpenWebsite { .. }
        | NativeBehavior::RunCommand { .. }
        | NativeBehavior::HttpRequest { .. }
        | NativeBehavior::Delay { .. }
        | NativeBehavior::SwitchProfile { .. }
        | NativeBehavior::QuickOverlay { .. }
        | NativeBehavior::ClipboardOverlay { .. }
        | NativeBehavior::Disabled { .. } => None,
    }
}

fn parse_chord(value: &str) -> Option<Vec<MacKey>> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut parts = trimmed
        .split('+')
        .filter(|part| !part.trim().is_empty())
        .collect::<Vec<_>>();
    if trimmed == "+" || trimmed.ends_with("++") {
        parts.push("+");
    }
    let mut keys = Vec::new();
    for part in parts {
        let key = mac_key_for_name(part.trim())?;
        if !keys.contains(&key) {
            keys.push(key);
        }
    }
    (!keys.is_empty()).then_some(keys)
}

fn mac_key_for_name(value: &str) -> Option<MacKey> {
    let upper = value.to_ascii_uppercase();
    let named = match upper.as_str() {
        "CTRL" | "CONTROL" | "LCTRL" => Some(MacKey::modifier(
            59,
            FLAG_CONTROL | FLAG_DEVICE_LEFT_CONTROL,
        )),
        "RCTRL" => Some(MacKey::modifier(
            62,
            FLAG_CONTROL | FLAG_DEVICE_RIGHT_CONTROL,
        )),
        "SHIFT" | "LSHIFT" => Some(MacKey::modifier(56, FLAG_SHIFT | FLAG_DEVICE_LEFT_SHIFT)),
        "RSHIFT" => Some(MacKey::modifier(60, FLAG_SHIFT | FLAG_DEVICE_RIGHT_SHIFT)),
        "ALT" | "LALT" | "OPTION" | "LOPTION" => {
            Some(MacKey::modifier(58, FLAG_OPTION | FLAG_DEVICE_LEFT_OPTION))
        }
        "RALT" | "ROPTION" => Some(MacKey::modifier(61, FLAG_OPTION | FLAG_DEVICE_RIGHT_OPTION)),
        "WIN" | "LWIN" | "CMD" | "COMMAND" => Some(MacKey::modifier(
            55,
            FLAG_COMMAND | FLAG_DEVICE_LEFT_COMMAND,
        )),
        "RWIN" | "RCMD" | "RCOMMAND" => Some(MacKey::modifier(
            54,
            FLAG_COMMAND | FLAG_DEVICE_RIGHT_COMMAND,
        )),
        "FN" => Some(MacKey::modifier(63, FLAG_FN)),
        "ESC" | "ESCAPE" => Some(MacKey::keyboard(53)),
        "ENTER" | "RETURN" => Some(MacKey::keyboard(36)),
        "SPACE" => Some(MacKey::keyboard(49)),
        "TAB" => Some(MacKey::keyboard(48)),
        "BACKSPACE" => Some(MacKey::keyboard(51)),
        "DELETE" => Some(MacKey::keyboard(117)),
        "INSERT" => Some(MacKey::keyboard(114)),
        "HOME" => Some(MacKey::keyboard(115)),
        "END" => Some(MacKey::keyboard(119)),
        "PAGEUP" => Some(MacKey::keyboard(116)),
        "PAGEDOWN" => Some(MacKey::keyboard(121)),
        "UP" | "ARROWUP" => Some(MacKey::keyboard(126)),
        "DOWN" | "ARROWDOWN" => Some(MacKey::keyboard(125)),
        "LEFT" | "ARROWLEFT" => Some(MacKey::keyboard(123)),
        "RIGHT" | "ARROWRIGHT" => Some(MacKey::keyboard(124)),
        "VOLUMEMUTE" => Some(MacKey::system(7)),
        "VOLUMEDOWN" => Some(MacKey::system(1)),
        "VOLUMEUP" => Some(MacKey::system(0)),
        "MEDIAPLAYPAUSE" => Some(MacKey::system(16)),
        "MEDIANEXT" => Some(MacKey::system(17)),
        "MEDIAPREVIOUS" => Some(MacKey::system(18)),
        ";" | ":" => Some(MacKey::keyboard(41)),
        "=" | "+" => Some(MacKey::keyboard(24)),
        "," | "，" | "<" => Some(MacKey::keyboard(43)),
        "-" | "_" => Some(MacKey::keyboard(27)),
        "." | "。" | ">" => Some(MacKey::keyboard(47)),
        "/" | "?" | "？" => Some(MacKey::keyboard(44)),
        "`" | "~" => Some(MacKey::keyboard(50)),
        "[" | "{" | "【" => Some(MacKey::keyboard(33)),
        "\\" | "|" => Some(MacKey::keyboard(42)),
        "]" | "}" | "】" => Some(MacKey::keyboard(30)),
        "'" | "\"" => Some(MacKey::keyboard(39)),
        _ => None,
    };
    if named.is_some() {
        return named;
    }
    if upper.len() == 1 {
        return key_code_for_ascii(upper.as_bytes()[0]).map(MacKey::keyboard);
    }
    let function = upper
        .strip_prefix('F')
        .and_then(|number| number.parse::<u8>().ok())?;
    function_key_code(function).map(MacKey::keyboard)
}

fn key_code_for_ascii(value: u8) -> Option<u16> {
    Some(match value {
        b'A' => 0,
        b'S' => 1,
        b'D' => 2,
        b'F' => 3,
        b'H' => 4,
        b'G' => 5,
        b'Z' => 6,
        b'X' => 7,
        b'C' => 8,
        b'V' => 9,
        b'B' => 11,
        b'Q' => 12,
        b'W' => 13,
        b'E' => 14,
        b'R' => 15,
        b'Y' => 16,
        b'T' => 17,
        b'1' => 18,
        b'2' => 19,
        b'3' => 20,
        b'4' => 21,
        b'6' => 22,
        b'5' => 23,
        b'9' => 25,
        b'7' => 26,
        b'8' => 28,
        b'0' => 29,
        b'O' => 31,
        b'U' => 32,
        b'I' => 34,
        b'P' => 35,
        b'L' => 37,
        b'J' => 38,
        b'K' => 40,
        b'N' => 45,
        b'M' => 46,
        _ => return None,
    })
}

fn function_key_code(number: u8) -> Option<u16> {
    Some(match number {
        1 => 122,
        2 => 120,
        3 => 99,
        4 => 118,
        5 => 96,
        6 => 97,
        7 => 98,
        8 => 100,
        9 => 101,
        10 => 109,
        11 => 103,
        12 => 111,
        13 => 105,
        14 => 107,
        15 => 113,
        16 => 106,
        17 => 64,
        18 => 79,
        19 => 80,
        20 => 90,
        _ => return None,
    })
}

pub(super) fn behavior_error(behavior: &NativeBehavior) -> Option<String> {
    match behavior {
        NativeBehavior::Key { key, .. } if parse_chord(key).is_none() => {
            Some(format!("不支持的按键：{key}"))
        }
        NativeBehavior::Shortcut { keys, .. }
            if keys.is_empty() || keys.iter().any(|key| parse_chord(key).is_none()) =>
        {
            Some("快捷键包含当前系统不支持的按键".into())
        }
        NativeBehavior::QuickOverlay { profile_id, .. } if profile_id.trim().is_empty() => {
            Some("未选择快捷交互配置".into())
        }
        _ => None,
    }
}

#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn validate_settings(settings: &NativeSettings) -> Result<(), String> {
    for (button, triggers) in settings.behaviors.iter().chain(
        settings
            .quick_profiles
            .values()
            .flat_map(|profile| profile.behaviors.iter()),
    ) {
        for behavior in triggers
            .click
            .iter()
            .chain(&triggers.double_click)
            .chain(&triggers.long_press)
        {
            if !behavior.enabled() {
                continue;
            }
            if let Some(error) = behavior_error(behavior) {
                return Err(format!("{button}: {error}"));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn native_filter_sources_come_from_the_descriptor() {
        let sources = native_sources();
        assert_eq!(sources.len(), source_keys().len());
        let voice = sources
            .iter()
            .find(|source| source.usage == (7u64 << 32) | 0x3e)
            .unwrap();
        assert_eq!((voice.kind, voice.code, voice.flags), (1, 96, 1));
        let power = sources
            .iter()
            .find(|source| source.usage == (7u64 << 32) | 0x66)
            .unwrap();
        assert_eq!((power.kind, power.code, power.flags), (1, 90, 2));
        assert_eq!(std::mem::size_of::<NativeSource>(), 24);
    }

    #[test]
    fn bound_remote_updates_software_mappings_without_restarting_capture() {
        let reports = Arc::new(Mutex::new(Vec::new()));
        let switches = Arc::new(Mutex::new(Vec::new()));
        let active = Arc::new(AtomicBool::new(true));
        let report_sink = reports.clone();
        let switch_sink = switches.clone();
        let is_current = active.clone();
        let settings: NativeSettings = serde_json::from_value(serde_json::json!({
            "enabled": true,
            "behaviors": {
                "up": {"click": [{"type": "wheel", "direction": "up"}]},
                "down": {"click": [{"type": "switchProfile", "direction": "next", "wrap": true}]},
                "voice": {"click": [{"type": "key", "key": "RCtrl"}]}
            }
        }))
        .unwrap();
        assert!(hardware_action_usages(&hardware_capture_mappings(&settings)).contains(&0x3e));
        let shared = Arc::new(Shared {
            settings: RwLock::new(Arc::new(settings)),
            status: Mutex::new(InputServiceStatus::default()),
            event_app: RwLock::new(None),
            stop: AtomicBool::new(false),
            restart: AtomicBool::new(false),
            remote_ownership: Mutex::new(RemoteOwnership::default()),
            instance: Some(RemoteInstance {
                id: "test-instance".into(),
                serial: CString::new("test-remote").unwrap(),
                action_guard: Mutex::new(Box::new(move || is_current.load(Ordering::Acquire))),
                pending_settings: Mutex::new(None),
                on_report: Box::new(move |_, bytes| {
                    report_sink.lock().unwrap().push(bytes.to_vec())
                }),
                switch_profile: Box::new(move |direction, wrap| {
                    switch_sink.lock().unwrap().push((direction, wrap))
                }),
            }),
        });
        let mut context = WorkerContext {
            shared: shared.clone(),
            capture: true,
            hardware_modifier_mapping_usages: HashSet::new(),
            hardware_modifier_mappings_active: false,
            device_seen: true,
            input: MacInputState::default(),
            next_permission_check: Instant::now() + Duration::from_secs(1),
            decoded_usages: None,
        };
        let send = |context: &mut WorkerContext, usage: u8| {
            let report = [1, usage, 0, 0, 0, 0, 0];
            unsafe {
                let mut decoded = [0u64; 32];
                let count = decode_report_callback(
                    (context as *mut WorkerContext).cast(),
                    1,
                    report.as_ptr(),
                    report.len(),
                    decoded.as_mut_ptr(),
                    decoded.len(),
                );
                assert_eq!(count, usize::from(usage != 0));
                if usage != 0 {
                    assert_eq!(decoded[0], (7u64 << 32) | u64::from(usage));
                }
                event_callback(
                    (context as *mut WorkerContext).cast(),
                    EVENT_INPUT_REPORT,
                    1,
                    report.as_ptr(),
                    report.len(),
                    0,
                );
            }
        };
        TEST_WHEELS.with(|events| events.borrow_mut().clear());
        send(&mut context, 0x52);
        TEST_WHEELS.with(|events| assert_eq!(*events.borrow(), vec![WheelDirection::Up]));
        context
            .input
            .button_states
            .get_mut("up")
            .unwrap()
            .pressed
            .as_mut()
            .unwrap()
            .next_repeat_at = Instant::now();
        context.input.process_timers(&shared);
        TEST_WHEELS.with(|events| assert_eq!(events.borrow().len(), 2));
        send(&mut context, 0);
        assert!(context.input.button_states["up"].pressed.is_none());
        assert_eq!(reports.lock().unwrap().len(), 2);
        send(&mut context, 0x51);
        send(&mut context, 0);
        assert_eq!(
            *switches.lock().unwrap(),
            vec![(super::super::ProfileDirection::Next, true)]
        );
        active.store(false, Ordering::Release);
        send(&mut context, 0x52);
        assert_eq!(reports.lock().unwrap().len(), 5);
        TEST_WHEELS.with(|events| assert_eq!(events.borrow().len(), 2));

        let service = InputService {
            shared: shared.clone(),
            worker: Mutex::new(None),
        };
        let mut updated = (**shared.settings.read().unwrap()).clone();
        updated.behaviors.insert(
            "up".into(),
            serde_json::from_value(serde_json::json!({
                "click": [{"type": "wheel", "direction": "down"}]
            }))
            .unwrap(),
        );
        assert!(service.update_bound_settings(updated.clone(), Box::new(|| true)));
        assert!(!unsafe { should_stop_callback((&mut context as *mut WorkerContext).cast()) });
        send(&mut context, 0);
        send(&mut context, 0x52);
        send(&mut context, 0);
        TEST_WHEELS.with(|events| {
            assert_eq!(
                events.borrow().as_slice(),
                [WheelDirection::Up, WheelDirection::Up, WheelDirection::Down]
            );
        });
        assert_eq!(reports.lock().unwrap().len(), 8);
        assert!(!shared.restart.load(Ordering::Acquire));

        updated.behaviors.remove("voice");
        assert!(!service.update_bound_settings(updated, Box::new(|| true)));
        context.input.release_all();
    }

    #[test]
    fn managed_remote_waits_for_native_handles_and_releases_ownership() {
        let mut ownership = super::RemoteOwnership::default();
        assert!(ownership.begin_legacy());
        assert!(
            !ownership.request_managed(true),
            "do not open while legacy handles exist"
        );
        assert!(
            !ownership.begin_legacy(),
            "legacy must not reopen during handoff"
        );
        ownership.backend_active = false;
        assert!(ownership.request_managed(true));
        assert!(
            !ownership.begin_legacy(),
            "disabled mappings still reserve ownership"
        );
        assert!(ownership.request_managed(false));
        assert!(
            ownership.begin_legacy(),
            "unbinding restores the legacy backend"
        );
    }
    use super::*;

    #[test]
    fn mouse_updates_keep_pending_remote_gestures_and_global_disable_clears_them() {
        let mut settings: NativeSettings = serde_json::from_value(serde_json::json!({
            "enabled": true,
            "behaviors": {
                "up": {
                    "click": [{"type": "wheel", "direction": "up"}],
                    "doubleClick": [{"type": "wheel", "direction": "down"}]
                }
            }
        }))
        .unwrap();
        let service = InputService {
            shared: Arc::new(Shared {
                settings: RwLock::new(Arc::new(settings.clone())),
                status: Mutex::new(InputServiceStatus::default()),
                event_app: RwLock::new(None),
                stop: AtomicBool::new(false),
                restart: AtomicBool::new(false),
                remote_ownership: Mutex::new(RemoteOwnership::default()),
                instance: None,
            }),
            worker: Mutex::new(None),
        };
        let source = source_for_usage(0x52).unwrap();
        let mut state = MacInputState::default();
        TEST_WHEELS.with(|events| events.borrow_mut().clear());
        state.press_source(&service.shared, source);
        state.release_source(&service.shared, source);
        assert!(state.button_states["up"].pending_click.is_some());

        settings.mouse_enabled = false;
        settings.mouse_edge_width = 16;
        settings.mouse_scroll_sensitivity = 200;
        settings.behaviors.insert(
            "mouse.top.up".into(),
            TriggerBehaviors {
                click: vec![NativeBehavior::Wheel {
                    enabled: true,
                    direction: WheelDirection::Left,
                }],
                ..TriggerBehaviors::default()
            },
        );
        service.update_settings(settings.clone()).unwrap();
        assert!(!service.shared.restart.load(Ordering::Acquire));
        state
            .button_states
            .get_mut("up")
            .unwrap()
            .pending_click
            .as_mut()
            .unwrap()
            .due_at = Instant::now() - Duration::from_millis(1);
        state.process_timers(&service.shared);
        TEST_WHEELS.with(|events| assert_eq!(*events.borrow(), [WheelDirection::Up]));

        state.press_source(&service.shared, source);
        state.release_source(&service.shared, source);
        assert!(state.button_states["up"].pending_click.is_some());
        settings.enabled = false;
        service.update_settings(settings).unwrap();
        assert!(service.shared.restart.load(Ordering::Acquire));
        state.process_timers(&service.shared);
        assert!(state.button_states["up"].pending_click.is_none());
        assert!(state.button_states["up"].pressed.is_none());
        TEST_WHEELS.with(|events| assert_eq!(*events.borrow(), [WheelDirection::Up]));
    }

    #[test]
    fn profile_switches_retain_the_remote_or_mouse_execution_source() {
        let behavior = NativeBehavior::SwitchProfile {
            enabled: true,
            direction: super::super::ProfileDirection::Next,
            wrap: false,
        };
        super::super::profile_switch::REQUESTS.with(|requests| requests.borrow_mut().clear());

        execute_behaviors(std::slice::from_ref(&behavior));
        execute_mouse_behavior(&behavior, 10);
        execute_behaviors(&[NativeBehavior::SwitchProfile {
            enabled: false,
            direction: super::super::ProfileDirection::Previous,
            wrap: true,
        }]);

        super::super::profile_switch::REQUESTS.with(|requests| {
            assert_eq!(
                serde_json::to_value(&*requests.borrow()).unwrap(),
                serde_json::json!([
                    {"deviceId": "rc003", "direction": "next", "wrap": false},
                    {"deviceId": "mouse", "direction": "next", "wrap": false},
                ])
            );
        });
    }

    #[test]
    fn pointer_settings_are_supported_and_wheel_holds_respect_other_actions() {
        let settings: NativeSettings = serde_json::from_value(serde_json::json!({
            "enabled": true,
            "behaviors": {"up": {"click": [
                {"type": "wheel", "direction": "left"},
                {"type": "mouse", "button": "back"}
            ]}}
        }))
        .unwrap();
        assert!(validate_settings(&settings).is_ok());
        let mut triggers = settings.behaviors["up"].clone();
        assert_eq!(continuous_click_wheel(&triggers), None);
        triggers.click.pop();
        assert_eq!(
            continuous_click_wheel(&triggers),
            Some(WheelDirection::Left)
        );
        let wheel = triggers.click[0].clone();
        triggers.double_click.push(wheel.clone());
        assert_eq!(continuous_click_wheel(&triggers), None);
        triggers.double_click.clear();
        triggers.long_press.push(wheel);
        assert_eq!(continuous_click_wheel(&triggers), None);
        triggers.long_press.clear();
        triggers.click = vec![NativeBehavior::CursorMove {
            enabled: true,
            direction: WheelDirection::Up,
            distance: 20,
        }];
        assert_eq!(
            repeatable_click(&triggers),
            Some(RepeatableClick::CursorMove {
                direction: WheelDirection::Up,
                distance: 20,
            })
        );
        triggers.long_press.push(triggers.click[0].clone());
        assert_eq!(repeatable_click(&triggers), None);
        assert_eq!(wheel_axes(WheelDirection::Up), (1, 0));
        assert_eq!(wheel_axes(WheelDirection::Down), (-1, 0));
        assert_eq!(wheel_axes(WheelDirection::Left), (0, 1));
        assert_eq!(wheel_axes(WheelDirection::Right), (0, -1));
    }

    #[test]
    fn wheel_hold_repeats_and_stops_on_release_settings_change_or_disable() {
        for direction in ["up", "down", "left", "right"] {
            let settings: NativeSettings = serde_json::from_value(serde_json::json!({
                "enabled": true,
                "behaviors": {"up": {"click": [{"type":"wheel", "direction":direction}]}}
            }))
            .unwrap();
            let shared = Shared {
                settings: RwLock::new(Arc::new(settings.clone())),
                status: Mutex::new(InputServiceStatus::default()),
                event_app: RwLock::new(None),
                stop: AtomicBool::new(false),
                restart: AtomicBool::new(false),
                remote_ownership: Mutex::new(RemoteOwnership::default()),
                instance: None,
            };
            let source = source_for_usage(0x52).unwrap();
            let mut state = MacInputState::default();
            TEST_WHEELS.with(|events| events.borrow_mut().clear());
            state.press_source(&shared, source);
            state.press_source(&shared, source);
            state.process_timers(&shared);
            TEST_WHEELS.with(|events| assert_eq!(events.borrow().len(), 1));
            let press = state
                .button_states
                .get_mut("up")
                .unwrap()
                .pressed
                .as_mut()
                .unwrap();
            assert!(press.held_outputs.is_empty());
            assert!(!press.passthrough);
            press.started_at = Instant::now() - Duration::from_secs(1);
            press.next_repeat_at = Instant::now();
            state.process_timers(&shared);
            TEST_WHEELS.with(|events| assert_eq!(events.borrow().len(), 2));
            state.release_source(&shared, source);
            state.process_timers(&shared);
            TEST_WHEELS.with(|events| assert_eq!(events.borrow().len(), 2));

            state.press_source(&shared, source);
            Arc::make_mut(&mut *shared.settings.write().unwrap())
                .behaviors
                .clear();
            state.process_timers(&shared);
            let press = state.button_states["up"].pressed.as_ref().unwrap();
            assert!(press.click_repeat.is_none());
            assert!(press.long_fired);
            assert!(!press.passthrough);
            state.release_source(&shared, source);
            TEST_WHEELS.with(|events| assert_eq!(events.borrow().len(), 3));

            *shared.settings.write().unwrap() = Arc::new(settings);
            state.press_source(&shared, source);
            Arc::make_mut(&mut *shared.settings.write().unwrap()).enabled = false;
            state.process_timers(&shared);
            assert!(state.button_states["up"].pressed.is_none());
            assert!(state.button_states["up"].pending_click.is_none());
            TEST_WHEELS.with(|events| assert_eq!(events.borrow().len(), 4));
        }
    }

    #[test]
    fn cursor_move_hold_repeats_and_stops_on_release_settings_change_or_disable() {
        for (direction, delta) in [
            ("up", (0, -50)),
            ("down", (0, 50)),
            ("left", (-50, 0)),
            ("right", (50, 0)),
        ] {
            let settings: NativeSettings = serde_json::from_value(serde_json::json!({
                "enabled": true,
                "behaviors": {"up": {"click": [{"type":"cursorMove", "direction":direction}]}}
            }))
            .unwrap();
            let shared = Shared {
                settings: RwLock::new(Arc::new(settings.clone())),
                status: Mutex::new(InputServiceStatus::default()),
                event_app: RwLock::new(None),
                stop: AtomicBool::new(false),
                restart: AtomicBool::new(false),
                remote_ownership: Mutex::new(RemoteOwnership::default()),
                instance: None,
            };
            let source = source_for_usage(0x52).unwrap();
            let mut state = MacInputState::default();
            TEST_MOVES.with(|events| events.borrow_mut().clear());
            state.press_source(&shared, source);
            state.press_source(&shared, source);
            state.process_timers(&shared);
            TEST_MOVES.with(|events| assert_eq!(*events.borrow(), vec![delta]));
            let press = state
                .button_states
                .get_mut("up")
                .unwrap()
                .pressed
                .as_mut()
                .unwrap();
            assert!(press.held_outputs.is_empty());
            assert!(!press.passthrough);
            press.started_at = Instant::now() - Duration::from_secs(1);
            press.next_repeat_at = Instant::now();
            state.process_timers(&shared);
            TEST_MOVES.with(|events| assert_eq!(*events.borrow(), vec![delta, delta]));
            state.release_source(&shared, source);
            state.process_timers(&shared);
            TEST_MOVES.with(|events| assert_eq!(events.borrow().len(), 2));

            state.press_source(&shared, source);
            Arc::make_mut(&mut *shared.settings.write().unwrap())
                .behaviors
                .clear();
            state.process_timers(&shared);
            let press = state.button_states["up"].pressed.as_ref().unwrap();
            assert!(press.click_repeat.is_none());
            assert!(press.long_fired);
            assert!(!press.passthrough);
            state.release_source(&shared, source);
            TEST_MOVES.with(|events| assert_eq!(events.borrow().len(), 3));

            *shared.settings.write().unwrap() = Arc::new(settings);
            state.press_source(&shared, source);
            Arc::make_mut(&mut *shared.settings.write().unwrap()).enabled = false;
            state.process_timers(&shared);
            assert!(state.button_states["up"].pressed.is_none());
            assert!(state.button_states["up"].pending_click.is_none());
            TEST_MOVES.with(|events| assert_eq!(events.borrow().len(), 4));
        }
    }

    #[test]
    fn long_press_behavior_repeats_after_pause_and_stops_on_release() {
        let settings: NativeSettings = serde_json::from_value(serde_json::json!({
            "enabled": true,
            "behaviors": {
                "up": {
                    "longPress": [{"type": "wheel", "direction": "up"}]
                }
            }
        }))
        .unwrap();
        let shared = Shared {
            settings: RwLock::new(Arc::new(settings)),
            status: Mutex::new(InputServiceStatus::default()),
            event_app: RwLock::new(None),
            stop: AtomicBool::new(false),
            restart: AtomicBool::new(false),
            remote_ownership: Mutex::new(RemoteOwnership::default()),
            instance: None,
        };
        let source = source_for_usage(0x52).unwrap();
        let mut state = MacInputState::default();
        TEST_WHEELS.with(|events| events.borrow_mut().clear());

        state.press_source(&shared, source);
        let press = state
            .button_states
            .get_mut("up")
            .unwrap()
            .pressed
            .as_mut()
            .unwrap();
        press.started_at = Instant::now() - Duration::from_millis(LONG_PRESS_MS + 1);
        state.process_timers(&shared);
        TEST_WHEELS.with(|events| assert_eq!(events.borrow().len(), 1));

        let press = state
            .button_states
            .get_mut("up")
            .unwrap()
            .pressed
            .as_mut()
            .unwrap();
        assert!(press.long_fired);
        assert!(press.long_repeat_due_at.is_some());
        press.long_repeat_due_at = Some(Instant::now());
        state.process_timers(&shared);
        TEST_WHEELS.with(|events| assert_eq!(events.borrow().len(), 2));

        let press = state
            .button_states
            .get_mut("up")
            .unwrap()
            .pressed
            .as_mut()
            .unwrap();
        press.long_repeat_due_at = Some(Instant::now());
        state.process_timers(&shared);
        TEST_WHEELS.with(|events| assert_eq!(events.borrow().len(), 3));

        state.release_source(&shared, source);
        state.process_timers(&shared);
        TEST_WHEELS.with(|events| assert_eq!(events.borrow().len(), 3));
    }

    #[test]
    fn parses_real_rc003_hid_reports() {
        assert_eq!(
            parse_hid_report(1, &[0x52, 0x00, 0x28, 0x00, 0x00, 0x00]),
            Some(HashSet::from([0x52, 0x28]))
        );
        assert_eq!(
            parse_hid_report(1, &[0x01, 0x3e, 0x00, 0x00, 0x00, 0x00, 0x00]),
            Some(HashSet::from([0x3e]))
        );
        assert_eq!(parse_hid_report(2, &[0x52, 0x00]), None);
        assert_eq!(parse_hid_report(1, &[0x52]), None);
    }

    #[test]
    fn maps_rc003_usages_to_supported_buttons() {
        assert_eq!(
            source_for_usage(0x3e).map(|source| source.id),
            Some("voice")
        );
        assert_eq!(
            source_for_usage(0x28).map(|source| source.id),
            Some("confirm")
        );
        assert_eq!(
            source_for_usage(0x4f).map(|source| source.id),
            Some("right")
        );
        assert_eq!(
            source_for_usage(0x66).map(|source| source.original),
            Some(MacKey::keyboard(90))
        );
        assert_eq!(
            source_for_usage(0x35).map(|source| (source.id, source.original)),
            Some(("tv", MacKey::keyboard(50)))
        );
        assert_eq!(
            source_for_usage(0xf1).map(|source| (
                source.id,
                source.original,
                source.repeat_initial_ms,
                source.repeat_interval_ms,
            )),
            Some(("back", MacKey::keyboard(51), 350, 50))
        );
        assert_eq!(
            source_for_usage(0x80).map(|source| (
                source.id,
                source.original,
                source.repeat_initial_ms,
                source.repeat_interval_ms,
            )),
            Some(("volumeUp", MacKey::system(0), 350, 100))
        );
        assert_eq!(
            source_for_usage(0x81).map(|source| (
                source.id,
                source.original,
                source.repeat_initial_ms,
                source.repeat_interval_ms,
            )),
            Some(("volumeDown", MacKey::system(1), 350, 100))
        );
    }

    #[test]
    fn parses_macos_modifiers_and_shortcuts() {
        assert_eq!(
            parse_chord("Ctrl+Right"),
            Some(vec![
                MacKey::modifier(59, FLAG_CONTROL | FLAG_DEVICE_LEFT_CONTROL),
                MacKey::keyboard(124),
            ])
        );
        assert_eq!(
            parse_chord("RAlt"),
            Some(vec![MacKey::modifier(
                61,
                FLAG_OPTION | FLAG_DEVICE_RIGHT_OPTION
            )])
        );
        assert_eq!(
            parse_chord("RWin"),
            Some(vec![MacKey::modifier(
                54,
                FLAG_COMMAND | FLAG_DEVICE_RIGHT_COMMAND
            )])
        );
        assert_eq!(
            parse_chord("Win+C"),
            Some(vec![
                MacKey::modifier(55, FLAG_COMMAND | FLAG_DEVICE_LEFT_COMMAND),
                MacKey::keyboard(8)
            ])
        );
        assert_eq!(parse_chord("VolumeUp"), Some(vec![MacKey::system(0)]));
        assert_eq!(parse_chord("MediaNext"), Some(vec![MacKey::system(17)]));
        assert_eq!(parse_chord("MediaPrevious"), Some(vec![MacKey::system(18)]));
        assert_eq!(parse_chord("MediaStop"), None);
        assert_eq!(parse_chord("Fn"), Some(vec![MacKey::modifier(63, FLAG_FN)]));
    }

    #[test]
    fn modifier_press_includes_its_state_flag() {
        assert_eq!(
            press_flags(&[MacKey::modifier(
                62,
                FLAG_CONTROL | FLAG_DEVICE_RIGHT_CONTROL,
            )]),
            vec![FLAG_CONTROL | FLAG_DEVICE_RIGHT_CONTROL]
        );
        assert_eq!(
            press_flags(&[
                MacKey::modifier(62, FLAG_CONTROL | FLAG_DEVICE_RIGHT_CONTROL),
                MacKey::keyboard(8),
            ]),
            vec![
                FLAG_CONTROL | FLAG_DEVICE_RIGHT_CONTROL,
                FLAG_CONTROL | FLAG_DEVICE_RIGHT_CONTROL,
            ]
        );
    }

    #[test]
    fn modifier_only_shortcut_uses_continuous_chord_with_combined_flags() {
        let settings: NativeSettings = serde_json::from_value(serde_json::json!({
            "enabled": true,
            "behaviors": { "menu": {
                "click": [{ "type": "shortcut", "keys": ["Ctrl", "Alt"] }]
            }}
        }))
        .unwrap();
        let control = FLAG_CONTROL | FLAG_DEVICE_LEFT_CONTROL;
        let option = FLAG_OPTION | FLAG_DEVICE_LEFT_OPTION;
        let keys = continuous_click_chord(&settings.behaviors["menu"]).unwrap();
        assert_eq!(
            keys,
            vec![MacKey::modifier(59, control), MacKey::modifier(58, option)]
        );
        assert_eq!(press_flags(&keys), vec![control, control | option]);
        // A multi-modifier chord must use software handling, not a single-key HID remap.
        assert!(hardware_modifier_mappings(&settings).is_empty());
    }

    #[test]
    fn releasing_both_modifier_sides_retains_the_remaining_side() {
        for (left, right) in [
            ("Ctrl", "RCtrl"),
            ("Shift", "RShift"),
            ("Alt", "RAlt"),
            ("Win", "RWin"),
        ] {
            let behavior = NativeBehavior::Shortcut {
                enabled: true,
                keys: vec![left.into(), right.into()],
            };
            let mut keys = behavior_chord(&behavior).unwrap();
            assert_eq!(keys.len(), 2);
            for _ in 0..2 {
                let first = keys[0].modifier_flag();
                let both = first | keys[1].modifier_flag();
                assert_eq!(press_flags(&keys), vec![first, both]);
                assert_eq!(release_flags(&keys), vec![first, 0]);
                let mut with_base = keys.clone();
                with_base.push(MacKey::keyboard(8));
                assert_eq!(release_flags(&with_base), vec![both, first, 0]);
                keys.reverse();
            }
        }
        assert!(release_flags(&[]).is_empty());
    }

    #[test]
    fn modifier_shortcuts_preserve_independent_sides() {
        let triggers: TriggerBehaviors = serde_json::from_value(serde_json::json!({
            "click": [{ "type": "shortcut", "keys": ["RCtrl", "Shift", "RAlt", "Win"] }]
        }))
        .unwrap();
        let keys = continuous_click_chord(&triggers).unwrap();
        assert_eq!(
            keys,
            vec![
                MacKey::modifier(62, FLAG_CONTROL | FLAG_DEVICE_RIGHT_CONTROL),
                MacKey::modifier(56, FLAG_SHIFT | FLAG_DEVICE_LEFT_SHIFT),
                MacKey::modifier(61, FLAG_OPTION | FLAG_DEVICE_RIGHT_OPTION),
                MacKey::modifier(55, FLAG_COMMAND | FLAG_DEVICE_LEFT_COMMAND),
            ]
        );
    }

    #[test]
    fn keeps_gesture_detection_for_multi_trigger_mappings() {
        let mut triggers = TriggerBehaviors::default();
        triggers.click.push(NativeBehavior::Key {
            enabled: true,
            key: "RAlt".into(),
        });
        assert_eq!(
            continuous_click_chord(&triggers),
            Some(vec![MacKey::modifier(
                61,
                FLAG_OPTION | FLAG_DEVICE_RIGHT_OPTION
            )])
        );
        triggers.long_press.push(NativeBehavior::Key {
            enabled: true,
            key: "Escape".into(),
        });
        assert_eq!(continuous_click_chord(&triggers), None);
    }

    #[test]
    fn guards_power_in_empty_and_gesture_profiles_without_skipping_actions() {
        let mut settings = NativeSettings {
            enabled: true,
            ..NativeSettings::default()
        };
        assert_eq!(
            hardware_capture_mappings(&settings),
            vec![power_key_guard()]
        );
        assert!(hardware_action_usages(&hardware_capture_mappings(&settings)).is_empty());

        settings.behaviors.insert(
            "power".into(),
            TriggerBehaviors {
                long_press: vec![NativeBehavior::Wheel {
                    enabled: true,
                    direction: WheelDirection::Up,
                }],
                ..TriggerBehaviors::default()
            },
        );
        settings.behaviors.insert(
            "voice".into(),
            TriggerBehaviors {
                click: vec![NativeBehavior::Key {
                    enabled: true,
                    key: "RCtrl".into(),
                }],
                ..TriggerBehaviors::default()
            },
        );
        let mappings = hardware_capture_mappings(&settings);
        assert!(mappings.contains(&power_key_guard()));
        let hardware_actions = hardware_action_usages(&mappings);
        assert_eq!(hardware_actions, HashSet::from([0x3e]));
        let shared = Shared {
            settings: RwLock::new(Arc::new(settings.clone())),
            status: Mutex::new(InputServiceStatus::default()),
            event_app: RwLock::new(None),
            stop: AtomicBool::new(false),
            restart: AtomicBool::new(false),
            remote_ownership: Mutex::new(RemoteOwnership::default()),
            instance: None,
        };
        let mut state = MacInputState::default();
        TEST_WHEELS.with(|events| events.borrow_mut().clear());
        state.process_report(&shared, HashSet::from([0x66]), true, &hardware_actions);
        state
            .button_states
            .get_mut("power")
            .unwrap()
            .pressed
            .as_mut()
            .unwrap()
            .started_at = Instant::now() - Duration::from_millis(LONG_PRESS_MS + 1);
        state.process_timers(&shared);
        TEST_WHEELS.with(|events| assert_eq!(*events.borrow(), vec![WheelDirection::Up]));
        state.process_report(&shared, HashSet::new(), true, &hardware_actions);
        assert!(state.button_states["power"].pressed.is_none());

        settings.behaviors.insert(
            "power".into(),
            TriggerBehaviors {
                click: vec![NativeBehavior::Key {
                    enabled: true,
                    key: "RCtrl".into(),
                }],
                ..TriggerBehaviors::default()
            },
        );
        let mappings = hardware_capture_mappings(&settings);
        assert_eq!(
            mappings
                .iter()
                .filter(|mapping| mapping.source == power_key_guard().source)
                .count(),
            1
        );
        assert!(!mappings.contains(&power_key_guard()));
        assert!(hardware_action_usages(&mappings).contains(&0x66));
        settings.enabled = false;
        assert!(hardware_capture_mappings(&settings).is_empty());
    }

    #[test]
    fn builds_hardware_mappings_for_any_standalone_modifier() {
        let modifiers = [
            ("Ctrl", 0xe0),
            ("RCtrl", 0xe4),
            ("Shift", 0xe1),
            ("RShift", 0xe5),
            ("Alt", 0xe2),
            ("LAlt", 0xe2),
            ("RAlt", 0xe6),
            ("Win", 0xe3),
            ("RWin", 0xe7),
        ];
        for source in source_keys().iter().copied() {
            for (modifier, destination_usage) in modifiers {
                let mut settings = NativeSettings {
                    enabled: true,
                    ..NativeSettings::default()
                };
                settings.behaviors.insert(
                    source.id.into(),
                    TriggerBehaviors {
                        click: vec![NativeBehavior::Key {
                            enabled: true,
                            key: modifier.into(),
                        }],
                        ..TriggerBehaviors::default()
                    },
                );
                let mappings = hardware_modifier_mappings(&settings);
                if supports_hardware_modifier_remap(&source) {
                    assert_eq!(
                        mappings,
                        vec![HardwareModifierMapping {
                            source: HID_KEYBOARD_USAGE_PAGE | u64::from(source.usage),
                            destination: HID_KEYBOARD_USAGE_PAGE | destination_usage,
                        }],
                        "source={} modifier={modifier}",
                        source.id,
                    );
                } else {
                    assert!(
                        mappings.is_empty(),
                        "source={} modifier={modifier} should stay on the software chord",
                        source.id,
                    );
                }
            }
        }

        let mut settings = NativeSettings {
            enabled: true,
            ..NativeSettings::default()
        };
        settings.behaviors.insert(
            "menu".into(),
            TriggerBehaviors {
                click: vec![NativeBehavior::Key {
                    enabled: true,
                    key: "Fn".into(),
                }],
                ..TriggerBehaviors::default()
            },
        );
        assert_eq!(
            hardware_modifier_mappings(&settings),
            vec![HardwareModifierMapping {
                source: HID_KEYBOARD_USAGE_PAGE | 0x65,
                destination: HID_FUNCTION_USAGE,
            }],
        );
    }

    #[test]
    fn keeps_synthetic_handling_for_non_standalone_modifier_mappings() {
        let mut settings = NativeSettings {
            enabled: true,
            ..NativeSettings::default()
        };
        let triggers = TriggerBehaviors {
            click: vec![NativeBehavior::Key {
                enabled: true,
                key: "RCtrl".into(),
            }],
            ..TriggerBehaviors::default()
        };
        settings.behaviors.insert("menu".into(), triggers.clone());
        assert_eq!(hardware_modifier_mappings(&settings).len(), 1);

        settings
            .behaviors
            .get_mut("menu")
            .unwrap()
            .double_click
            .push(NativeBehavior::Key {
                enabled: true,
                key: "Space".into(),
            });
        assert!(hardware_modifier_mappings(&settings).is_empty());

        settings.behaviors.insert(
            "menu".into(),
            TriggerBehaviors {
                long_press: vec![NativeBehavior::Key {
                    enabled: true,
                    key: "Space".into(),
                }],
                ..triggers.clone()
            },
        );
        assert!(hardware_modifier_mappings(&settings).is_empty());

        settings.behaviors.insert(
            "menu".into(),
            TriggerBehaviors {
                click: vec![
                    NativeBehavior::Key {
                        enabled: true,
                        key: "RCtrl".into(),
                    },
                    NativeBehavior::Key {
                        enabled: true,
                        key: "RAlt".into(),
                    },
                ],
                ..TriggerBehaviors::default()
            },
        );
        assert!(hardware_modifier_mappings(&settings).is_empty());

        for key in ["Space", "Ctrl+A"] {
            settings.behaviors.insert(
                "menu".into(),
                TriggerBehaviors {
                    click: vec![NativeBehavior::Key {
                        enabled: true,
                        key: key.into(),
                    }],
                    ..TriggerBehaviors::default()
                },
            );
            assert!(hardware_modifier_mappings(&settings).is_empty());
        }

        settings.behaviors.insert("menu".into(), triggers);
        settings.enabled = false;
        assert!(hardware_modifier_mappings(&settings).is_empty());
    }

    #[test]
    fn waits_for_an_in_progress_second_click_before_firing_single_click() {
        let now = Instant::now();
        let mut state = ButtonState {
            pending_click: Some(PendingClick {
                due_at: now,
                original: Some(MacKey::keyboard(53)),
            }),
            ..ButtonState::default()
        };
        assert!(pending_click_is_due(&state, now));

        state.pressed = Some(PressState {
            started_at: now,
            original: Some(MacKey::keyboard(53)),
            long_fired: false,
            long_repeat_due_at: None,
            passthrough: false,
            held_outputs: PressedChord { keys: Vec::new() },
            click_repeat: None,
            next_repeat_at: now,
            repeat_interval_ms: REPEAT_INTERVAL_MS,
        });
        assert!(!pending_click_is_due(&state, now));
    }

    #[test]
    fn modifier_mapping_retry_updates_routing_and_clears_only_its_error() {
        let shared = Arc::new(Shared {
            settings: RwLock::new(Arc::new(NativeSettings::default())),
            status: Mutex::new(InputServiceStatus {
                backend_ready: true,
                device_connected: true,
                capture_active: true,
                ..InputServiceStatus::default()
            }),
            event_app: RwLock::new(None),
            stop: AtomicBool::new(false),
            restart: AtomicBool::new(false),
            remote_ownership: Mutex::new(RemoteOwnership::default()),
            instance: None,
        });
        let mut context = WorkerContext {
            shared: Arc::clone(&shared),
            capture: true,
            hardware_modifier_mapping_usages: HashSet::from([0x3e]),
            hardware_modifier_mappings_active: false,
            device_seen: true,
            input: MacInputState::default(),
            next_permission_check: Instant::now(),
            decoded_usages: None,
        };
        let context_ptr = (&mut context as *mut WorkerContext).cast();
        unsafe {
            event_callback(
                context_ptr,
                EVENT_MODIFIER_MAPPINGS_CHANGED,
                0,
                std::ptr::null(),
                0,
                0,
            );
        }
        assert_eq!(
            shared.status.lock().unwrap().error.as_deref(),
            Some(MODIFIER_MAPPING_ERROR)
        );
        unsafe {
            event_callback(
                context_ptr,
                EVENT_MODIFIER_MAPPINGS_CHANGED,
                0,
                std::ptr::null(),
                0,
                1,
            );
        }
        assert!(context.hardware_modifier_mappings_active);
        let status = shared.status.lock().unwrap().clone();
        assert!(status.capture_active && status.device_connected && status.backend_ready);
        assert!(status.error.is_none());

        shared.status.lock().unwrap().error = Some("other input failure".into());
        unsafe {
            event_callback(
                context_ptr,
                EVENT_MODIFIER_MAPPINGS_CHANGED,
                0,
                std::ptr::null(),
                0,
                0,
            );
            event_callback(
                context_ptr,
                EVENT_MODIFIER_MAPPINGS_CHANGED,
                0,
                std::ptr::null(),
                0,
                1,
            );
        }
        assert_eq!(
            shared.status.lock().unwrap().error.as_deref(),
            Some("other input failure")
        );

        shared.status.lock().unwrap().error = Some(MODIFIER_MAPPING_ERROR.into());
        unsafe {
            event_callback(
                context_ptr,
                EVENT_DEVICE_DISCONNECTED,
                0,
                std::ptr::null(),
                0,
                0,
            );
        }
        assert!(!context.hardware_modifier_mappings_active);
        let status = shared.status.lock().unwrap();
        assert!(!status.device_connected && !status.capture_active);
        assert!(status.error.is_none());
    }

    #[test]
    fn modifier_mapping_recovery_preserves_permission_denial() {
        let mut status = InputServiceStatus {
            device_connected: true,
            capture_active: true,
            input_monitoring_open_denied: true,
            error: Some(STALE_INPUT_MONITORING_ERROR.into()),
            ..InputServiceStatus::default()
        };
        update_modifier_mapping_status(&mut status, false);
        update_modifier_mapping_status(&mut status, true);
        assert_eq!(status.error.as_deref(), Some(STALE_INPUT_MONITORING_ERROR));
        assert!(!effective_input_monitoring_granted(true, &status));
    }

    #[test]
    fn tcc_denial_preserves_detected_device_and_invalidates_stale_preflight() {
        let mut status = InputServiceStatus {
            backend_ready: false,
            device_connected: true,
            hardware_id: Some("HID\\VID_2717&PID_32B8".into()),
            ..InputServiceStatus::default()
        };

        record_backend_error(&mut status, IO_RETURN_NOT_PERMITTED);
        prepare_backend_attempt(&mut status, None);

        assert!(status.device_connected);
        assert_eq!(
            status.hardware_id.as_deref(),
            Some("HID\\VID_2717&PID_32B8")
        );
        assert!(!effective_input_monitoring_granted(true, &status));
        assert_eq!(status.error.as_deref(), Some(STALE_INPUT_MONITORING_ERROR));
    }

    #[test]
    fn absolute_pointer_helper_records_normalized_coordinates() {
        TEST_ABSOLUTE_MOVES.with(|events| events.borrow_mut().clear());
        let position = crate::devices::hisense_rcf3b65::parse_pointer_report(&[
            0x3f, 0x10, 0x90, 0x63, 0x27, 0x0d, 0x00, 0x00, 0x00,
        ])
        .unwrap();
        post_absolute_cursor_move(position.x, position.y);
        TEST_ABSOLUTE_MOVES.with(|events| {
            assert_eq!(*events.borrow(), vec![(50_977, 6_734)]);
        });
    }

    #[test]
    fn hardware_modifier_remapping_falls_back_to_software_when_reachable_quick_profile_overrides_key(
    ) {
        let without_quick: NativeSettings = serde_json::from_value(serde_json::json!({
            "enabled": true,
            "behaviors": {
                "voice": { "click": [{ "type": "key", "key": "RAlt" }] },
                "menu": { "click": [{ "type": "quickOverlay", "profileId": "q1" }] }
            },
            "quickProfiles": {
                "q1": {
                    "id": "q1",
                    "name": "提示词",
                    "deviceId": "rc003",
                    "behaviors": {
                        "up": { "click": [{ "type": "paste", "text": "hello" }] }
                    }
                }
            }
        }))
        .unwrap();
        assert_eq!(hardware_modifier_mappings(&without_quick).len(), 1);

        let with_quick_override: NativeSettings = serde_json::from_value(serde_json::json!({
            "enabled": true,
            "behaviors": {
                "voice": { "click": [{ "type": "key", "key": "RAlt" }] },
                "menu": { "click": [{ "type": "quickOverlay", "profileId": "q1" }] }
            },
            "quickProfiles": {
                "q1": {
                    "id": "q1",
                    "name": "提示词",
                    "deviceId": "rc003",
                    "behaviors": {
                        "voice": { "click": [{ "type": "paste", "text": "语音键提示词" }] }
                    }
                }
            }
        }))
        .unwrap();
        assert!(hardware_modifier_mappings(&with_quick_override).is_empty());
    }

    #[test]
    fn hardware_modifier_remapping_excludes_voice_key_when_voice_double_hold_is_enabled() {
        let mut settings: NativeSettings = serde_json::from_value(serde_json::json!({
            "enabled": true,
            "behaviors": {
                "voice": { "click": [{ "type": "key", "key": "RAlt" }] }
            }
        }))
        .unwrap();
        assert_eq!(hardware_modifier_mappings(&settings).len(), 1);
        let before = settings.clone();
        settings.voice_double_hold_key = Some("voice");
        assert!(hardware_modifier_mappings(&settings).is_empty());
        assert!(capture_configuration_changed(&before, &settings));
    }

    #[test]
    fn cached_tcc_grant_rechecks_immediately_until_granted_then_reuses_ttl() {
        let slot = AtomicU64::new(0);
        let mut calls = 0usize;
        assert!(!cached_tcc_grant(&slot, || {
            calls += 1;
            false
        }));
        assert!(cached_tcc_grant(&slot, || {
            calls += 1;
            true
        }));
        assert!(cached_tcc_grant(&slot, || {
            calls += 1;
            false
        }));
        assert_eq!(calls, 2);
    }
}
