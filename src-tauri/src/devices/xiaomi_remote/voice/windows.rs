use super::atvv::AtvvDecoder;
use crate::audio_service::{clamp_gain_db, diagnostics::AudioDiagnostics, AudioServiceStatus};
use crate::devices::cmiot_a15::recording::RecordingMode;
use crate::devices::google_chromecast;
use crate::devices::tcl_rc902v::atvv::{
    approved_rc902_service_id, hex_bytes, upsample_8k_to_16k, AtvvSession as Rc902vAtvvSession,
    SessionAction as Rc902vSessionAction, SessionEvent as Rc902vSessionEvent,
};
use crate::windows_runtime::BluetoothRequest;
use crate::windows_vmic::{self, AudioSource, DriverSnapshot};
use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError},
        Arc, Condvar, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use windows::{
    core::GUID,
    Devices::{
        Bluetooth::{
            BluetoothConnectionStatus, BluetoothLEDevice,
            GenericAttributeProfile::{
                GattCharacteristic, GattCharacteristicProperties,
                GattClientCharacteristicConfigurationDescriptorValue, GattCommunicationStatus,
                GattDeviceService, GattSharingMode, GattValueChangedEventArgs, GattWriteOption,
            },
        },
        Enumeration::DeviceInformation,
    },
    Foundation::TypedEventHandler,
    Storage::Streams::{DataReader, DataWriter, IBuffer},
};

const VOICE_SERVICE_UUID: GUID = GUID::from_u128(0xab5e0001_5a21_4f05_bc7d_af01f617b664);
const TRANSMIT_UUID: GUID = GUID::from_u128(0xab5e0002_5a21_4f05_bc7d_af01f617b664);
const AUDIO_UUID: GUID = GUID::from_u128(0xab5e0003_5a21_4f05_bc7d_af01f617b664);
const CONTROL_UUID: GUID = GUID::from_u128(0xab5e0004_5a21_4f05_bc7d_af01f617b664);
const RETRY_DELAY: Duration = Duration::from_secs(2);
const MAX_RETRY_DELAY: Duration = Duration::from_secs(30);
const BLE_WAIT_SLICE: Duration = Duration::from_millis(250);
const CONNECTION_POLL: Duration = Duration::from_millis(100);
const BLUETOOTH_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_PENDING_VOICE_EDGES: usize = 16;

fn parse_bluetooth_address(target: Option<&str>) -> Option<u64> {
    let compact: String = target?
        .chars()
        .filter(|ch| *ch != ':' && *ch != '-')
        .collect();
    if compact.len() != 12 || !compact.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    u64::from_str_radix(&compact, 16).ok()
}

fn retry_backoff(consecutive_errors: u32) -> Duration {
    match consecutive_errors {
        0 | 1 => RETRY_DELAY,
        2 => Duration::from_secs(4),
        3 => Duration::from_secs(8),
        4 => Duration::from_secs(15),
        _ => MAX_RETRY_DELAY,
    }
}

struct BleDeviceGuard(BluetoothLEDevice);

impl Drop for BleDeviceGuard {
    fn drop(&mut self) {
        let _ = self.0.Close();
    }
}

fn wait_for_ble_connection(device: &BluetoothLEDevice, shared: &Shared) -> Result<bool, String> {
    if matches!(
        device.ConnectionStatus(),
        Ok(BluetoothConnectionStatus::Connected)
    ) {
        return Ok(true);
    }
    let signal = Arc::new((Mutex::new(false), Condvar::new()));
    let callback_signal = Arc::clone(&signal);
    let handler = TypedEventHandler::<BluetoothLEDevice, _>::new(move |sender, _| {
        if let Some(device) = sender.as_ref() {
            if matches!(
                device.ConnectionStatus(),
                Ok(BluetoothConnectionStatus::Connected)
            ) {
                let (lock, cvar) = &*callback_signal;
                let mut ready = lock.lock().unwrap_or_else(|e| e.into_inner());
                *ready = true;
                cvar.notify_all();
            }
        }
        Ok(())
    });
    let token = device.ConnectionStatusChanged(&handler).ok();
    let result = (|| {
        if matches!(
            device.ConnectionStatus(),
            Ok(BluetoothConnectionStatus::Connected)
        ) {
            return Ok(true);
        }
        let mut ticks = 0u8;
        while !shared.stop.load(Ordering::Acquire)
            && shared.wants_ble_connection()
            && !shared.ble_refresh.swap(false, Ordering::AcqRel)
        {
            let woken = {
                let (lock, cvar) = &*signal;
                let mut ready = lock.lock().unwrap_or_else(|e| e.into_inner());
                if !*ready {
                    let (guard, _) = cvar
                        .wait_timeout(ready, BLE_WAIT_SLICE)
                        .unwrap_or_else(|e| e.into_inner());
                    ready = guard;
                }
                std::mem::replace(&mut *ready, false)
            };
            if shared.stop.load(Ordering::Acquire)
                || !shared.wants_ble_connection()
                || shared.ble_refresh.swap(false, Ordering::AcqRel)
            {
                return Ok(false);
            }
            ticks = ticks.wrapping_add(1);
            if woken || ticks % 4 == 0 {
                match device.ConnectionStatus() {
                    Ok(BluetoothConnectionStatus::Connected) => return Ok(true),
                    Ok(_) => {}
                    Err(error) => {
                        return Err(format!("Cannot read BLE connection state: {error}"));
                    }
                }
            }
        }
        Ok(false)
    })();
    if let Some(token) = token {
        let _ = device.RemoveConnectionStatusChanged(token);
    }
    result
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum GattRemoteKind {
    Rc003,
    TclRc902n,
    TclRc902v,
    SonyRmfTx800c,
    Chromecast,
}

impl GattRemoteKind {
    fn from_kind(kind: &str) -> Self {
        match kind {
            "tclRc902n" => Self::TclRc902n,
            "tclRc902v" => Self::TclRc902v,
            "rmfTx800c" => Self::SonyRmfTx800c,
            google_chromecast::KIND => Self::Chromecast,
            _ => Self::Rc003,
        }
    }

    #[cfg(test)]
    fn from_tcl_kind(kind: &str) -> Self {
        if kind == "tclRc902n" {
            Self::TclRc902n
        } else {
            Self::TclRc902v
        }
    }

    fn uses_atvv_session(self) -> bool {
        matches!(
            self,
            Self::TclRc902n | Self::TclRc902v | Self::SonyRmfTx800c | Self::Chromecast
        )
    }

    fn descriptor_kind(self) -> &'static str {
        match self {
            Self::Rc003 => "rc003",
            Self::TclRc902n => "tclRc902n",
            Self::TclRc902v => "tclRc902v",
            Self::SonyRmfTx800c => "rmfTx800c",
            Self::Chromecast => google_chromecast::KIND,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Rc003 => "RC003",
            Self::TclRc902n => "TCL RC902N",
            Self::TclRc902v => "TCL RC902V",
            Self::SonyRmfTx800c => "Sony RMF-TX800C",
            Self::Chromecast => "Google G9N9N",
        }
    }
}

#[derive(Default)]
struct VoiceProtocolState {
    capabilities_confirmed: bool,
    microphone_opened: bool,
    streaming: bool,
    protocol_version: u16,
    selected_codec: u8,
    session_id: u8,
    frame_size: usize,
    last_voice_stop: Option<Instant>,
}

impl VoiceProtocolState {
    fn reset_connection(&mut self) {
        *self = Self {
            protocol_version: 0x0100,
            selected_codec: 0x02,
            frame_size: 120,
            ..Self::default()
        };
    }
}

#[derive(Default)]
struct VoiceEdgeState {
    held: bool,
    pending: VecDeque<(Instant, bool)>,
}

struct Shared {
    remote_kind: GattRemoteKind,
    recording_indicator: crate::recording_overlay::RecordingSource,
    diagnostics: AudioDiagnostics,
    status: Mutex<AudioServiceStatus>,
    protocol: Mutex<VoiceProtocolState>,
    decoder: Mutex<AtvvDecoder>,
    rc902v_session: Mutex<Rc902vAtvvSession>,
    rc902v_command_tx: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
    rc902v_resample_prev: Mutex<Option<i16>>,
    voice_edges: Mutex<VoiceEdgeState>,
    chromecast_forwarding: AtomicBool,
    source: AudioSource,
    input: Mutex<()>,
    a15_active: AtomicBool,
    a15_connected: AtomicBool,
    a15_received: AtomicBool,
    enabled: AtomicBool,
    stop: AtomicBool,
    ble_refresh: AtomicBool,
    target_bluetooth_address: Option<String>,
}

impl Shared {
    fn new(remote_kind: GattRemoteKind, target_bluetooth_address: Option<String>) -> Self {
        let mut protocol = VoiceProtocolState::default();
        protocol.reset_connection();
        Self {
            remote_kind,
            recording_indicator: Default::default(),
            diagnostics: AudioDiagnostics::default(),
            status: Mutex::new(AudioServiceStatus::default()),
            protocol: Mutex::new(protocol),
            decoder: Mutex::new(AtvvDecoder::default()),
            rc902v_session: Mutex::new(match remote_kind {
                GattRemoteKind::SonyRmfTx800c => Rc902vAtvvSession::on_request_click(),
                GattRemoteKind::Chromecast => google_chromecast::voice::session(),
                _ => Rc902vAtvvSession::default(),
            }),
            rc902v_command_tx: Mutex::new(None),
            rc902v_resample_prev: Mutex::new(None),
            voice_edges: Mutex::new(VoiceEdgeState::default()),
            chromecast_forwarding: AtomicBool::new(false),
            source: windows_vmic::source(),
            input: Mutex::new(()),
            a15_active: AtomicBool::new(false),
            a15_connected: AtomicBool::new(false),
            a15_received: AtomicBool::new(false),
            enabled: AtomicBool::new(true),
            stop: AtomicBool::new(false),
            ble_refresh: AtomicBool::new(false),
            target_bluetooth_address,
        }
    }

    fn update_status(&self, update: impl FnOnce(&mut AudioServiceStatus)) {
        if let Ok(mut status) = self.status.lock() {
            update(&mut status);
            self.recording_indicator
                .set(status.forwarding || self.a15_active.load(Ordering::Acquire));
        }
    }

    fn queue_voice_tap(&self, at: Instant) {
        let mut state = self.voice_edges.lock().unwrap();
        if !self.enabled.load(Ordering::Acquire) {
            return;
        }
        while state.pending.len() + 2 > MAX_PENDING_VOICE_EDGES {
            state.pending.pop_front();
            state.pending.pop_front();
        }
        state.pending.push_back((at, true));
        state.pending.push_back((at, false));
    }

    fn set_chromecast_voice_held(&self, down: bool) {
        if self.remote_kind != GattRemoteKind::Chromecast {
            return;
        }
        let mut state = self.voice_edges.lock().unwrap();
        if down && !self.enabled.load(Ordering::Acquire) {
            return;
        }
        if state.held == down {
            return;
        }
        state.held = down;
        while state.pending.len() >= MAX_PENDING_VOICE_EDGES {
            state.pending.pop_front();
            state.pending.pop_front();
        }
        state.pending.push_back((Instant::now(), down));
    }

    fn cancel_voice_edges_on_disable(&self) {
        let mut state = self.voice_edges.lock().unwrap();
        // If the input consumer already observed a press without its matching release,
        // keep a single release edge so held shortcut mappings cannot get stuck.
        let consumer_held = state.pending.front().map_or(state.held, |(_, down)| !*down);
        state.held = false;
        state.pending.clear();
        if consumer_held {
            state.pending.push_back((Instant::now(), false));
        }
    }

    fn set_a15_recording(&self, active: bool) {
        if let Ok(_input) = self.input.lock() {
            if self.a15_active.swap(active, Ordering::AcqRel) != active {
                self.source.clear();
                self.a15_received.store(false, Ordering::Release);
                self.diagnostics.control(if active { 0x04 } else { 0x00 });
                self.recording_indicator.set(active);
            }
        }
    }

    fn reset_rc003_output(&self) {
        if let Ok(_input) = self.input.lock() {
            if !self.a15_active.load(Ordering::Acquire) {
                self.source.clear();
            }
        }
    }

    fn enqueue_pcm(&self, a15: bool, frame: &[i16]) {
        let Ok(_input) = self.input.lock() else {
            return;
        };
        if !self.enabled.load(Ordering::Acquire) || a15 != self.a15_active.load(Ordering::Acquire) {
            return;
        }
        self.diagnostics.decoded(frame);
        self.source.push_pcm(frame);
        if a15 {
            self.a15_received.store(true, Ordering::Release);
        }
    }

    fn driver_connected(&self) -> bool {
        self.enabled.load(Ordering::Acquire) && windows_vmic::snapshot().connected
    }

    fn wants_ble_connection(&self) -> bool {
        if matches!(
            self.remote_kind,
            GattRemoteKind::SonyRmfTx800c | GattRemoteKind::Chromecast
        ) {
            // GATT voice control notifications also drive button mappings.
            self.enabled.load(Ordering::Acquire)
        } else {
            self.driver_connected()
        }
    }

    fn reset_voice_session(&self) {
        self.chromecast_forwarding.store(false, Ordering::Release);
        self.set_chromecast_voice_held(false);
        if let Ok(mut decoder) = self.decoder.lock() {
            decoder.reset_session();
        }
        if let Ok(mut prev) = self.rc902v_resample_prev.lock() {
            *prev = None;
        }
        if let Ok(mut protocol) = self.protocol.lock() {
            protocol.streaming = false;
            protocol.microphone_opened = false;
            protocol.last_voice_stop = Some(Instant::now());
        }
        self.reset_rc003_output();
        self.update_status(|status| {
            status.forwarding = false;
            status.received_data = false;
            if status.bluetooth_connected {
                status.state = "ready".into();
            }
        });
    }

    fn dispatch_rc902v_action(&self, action: Rc902vSessionAction) {
        apply_rc902v_events(self, action.events);
        if action.tx_commands.is_empty() {
            return;
        }
        if let Ok(guard) = self.rc902v_command_tx.lock() {
            if let Some(tx) = guard.as_ref() {
                for command in action.tx_commands {
                    let _ = tx.send(command);
                }
            }
        }
    }
}

pub struct AudioService {
    shared: Arc<Shared>,
    ble_worker: Mutex<Option<JoinHandle<()>>>,
}

impl AudioService {
    #[cfg(test)]
    pub(crate) fn without_workers() -> Self {
        Self {
            shared: Arc::new(Shared::new(GattRemoteKind::Rc003, None)),
            ble_worker: Mutex::new(None),
        }
    }

    #[cfg(test)]
    fn without_workers_rc902(kind: &str, target_bluetooth_address: Option<String>) -> Self {
        Self {
            shared: Arc::new(Shared::new(
                GattRemoteKind::from_tcl_kind(kind),
                target_bluetooth_address,
            )),
            ble_worker: Mutex::new(None),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_worker(worker: JoinHandle<()>) -> Self {
        let service = Self::without_workers();
        *service.ble_worker.lock().unwrap() = Some(worker);
        service
    }

    pub(crate) fn set_a15_recording(&self, active: bool) {
        self.shared.set_a15_recording(active);
    }

    pub(crate) fn set_a15_input_state(&self, connected: bool, recording: bool) {
        self.shared
            .a15_connected
            .store(connected, Ordering::Release);
        self.set_a15_recording(recording);
    }

    pub(crate) fn push_a15_pcm(&self, samples: &[i16]) {
        if samples.len() != 320 {
            return;
        }
        self.shared.enqueue_pcm(true, samples);
    }

    pub fn level(&self) -> crate::audio_service::AudioLevel {
        self.shared.diagnostics.level()
    }

    pub fn start() -> Self {
        // Saved instances own their BLE sessions; the legacy service must not
        // connect to the same remote a second time.
        Self::start_workers(GattRemoteKind::Rc003, None, false, false)
    }

    #[cfg(test)]
    pub fn start_a15() -> Self {
        Self::start_workers(GattRemoteKind::Rc003, None, false, true)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn start_paused(target_bluetooth_address: Option<String>) -> Self {
        Self::start_paused_for("rc003", target_bluetooth_address)
    }

    pub(crate) fn start_paused_for(kind: &str, target_bluetooth_address: Option<String>) -> Self {
        let bluetooth = target_bluetooth_address.is_some();
        Self::start_workers(
            GattRemoteKind::from_kind(kind),
            target_bluetooth_address,
            bluetooth,
            false,
        )
    }

    fn start_workers(
        remote_kind: GattRemoteKind,
        target_bluetooth_address: Option<String>,
        bluetooth: bool,
        enabled: bool,
    ) -> Self {
        log::info!(target: "axonkey::audio", "Starting Windows virtual microphone source");
        let shared = Arc::new(Shared::new(remote_kind, target_bluetooth_address));
        shared.enabled.store(enabled, Ordering::Release);
        let ble_worker = if bluetooth {
            let ble_shared = Arc::clone(&shared);
            let thread_name = format!("Axonkey {} voice BLE", remote_kind.label());
            thread::Builder::new()
                .name(thread_name)
                .spawn(move || ble_worker_loop(ble_shared))
                .ok()
        } else {
            None
        };
        if bluetooth && ble_worker.is_none() {
            shared.update_status(|status| {
                status.state = "error".into();
                status.error = Some("Cannot start the Windows Bluetooth voice worker".into());
            });
        }
        Self {
            shared,
            ble_worker: Mutex::new(ble_worker),
        }
    }

    pub fn refresh(&self) {
        if !self.status().bluetooth_connected {
            self.shared.ble_refresh.store(true, Ordering::Release);
        }
    }

    pub fn pause(&self) {
        self.set_enabled(false);
    }

    pub fn resume(&self) {
        self.set_enabled(true);
    }

    pub fn restart(&self) -> Result<(), String> {
        self.pause();
        self.resume();
        Ok(())
    }

    pub(crate) fn set_enabled(&self, enabled: bool) {
        if self.shared.enabled.swap(enabled, Ordering::AcqRel) == enabled {
            return;
        }
        self.shared.ble_refresh.store(true, Ordering::Release);
        if !enabled {
            self.shared
                .chromecast_forwarding
                .store(false, Ordering::Release);
            self.shared.cancel_voice_edges_on_disable();
            self.shared.set_a15_recording(false);
            self.shared.source.clear();
            self.shared.update_status(|status| {
                status.forwarding = false;
                status.received_data = false;
            });
        }
    }

    pub fn set_gain_db(&self, gain: i16) -> Result<(), String> {
        let gain = clamp_gain_db(gain);
        self.shared.source.set_gain_db(gain);
        Ok(())
    }

    pub(crate) fn set_recording_mode(&self, mode: RecordingMode) {
        if !self.shared.remote_kind.uses_atvv_session() {
            return;
        }
        let action = self
            .shared
            .rc902v_session
            .lock()
            .map(|mut session| session.set_recording_mode(mode, Instant::now()))
            .unwrap_or_default();
        self.shared.dispatch_rc902v_action(action);
    }

    pub(crate) fn handle_voice_key_edge(&self, pressed: bool) {
        if !self.shared.remote_kind.uses_atvv_session()
            || !self.shared.enabled.load(Ordering::Acquire)
        {
            return;
        }
        let action = self
            .shared
            .rc902v_session
            .lock()
            .map(|mut session| session.on_voice_key_edge(pressed, Instant::now()))
            .unwrap_or_default();
        self.shared.dispatch_rc902v_action(action);
    }

    pub(crate) fn take_voice_edges(&self, since: Instant) -> VecDeque<(Instant, bool)> {
        let mut state = self.shared.voice_edges.lock().unwrap();
        state.pending.retain(|(time, _)| *time >= since);
        std::mem::take(&mut state.pending)
    }

    pub fn status(&self) -> AudioServiceStatus {
        self.status_with_driver(windows_vmic::snapshot())
    }

    fn status_with_driver(&self, driver: DriverSnapshot) -> AudioServiceStatus {
        let mut status = self
            .shared
            .status
            .lock()
            .map(|status| status.clone())
            .unwrap_or_else(|_| AudioServiceStatus {
                state: "error".into(),
                error: Some("Windows audio status lock is unavailable".into()),
                ..AudioServiceStatus::default()
            });
        let enabled = self.shared.enabled.load(Ordering::Acquire);
        let a15 = self.shared.a15_connected.load(Ordering::Acquire)
            || self.shared.a15_active.load(Ordering::Acquire);
        if a15 {
            status.bluetooth_connected = true;
            status.received_data = self.shared.a15_received.load(Ordering::Acquire);
            status.forwarding =
                self.shared.a15_active.load(Ordering::Acquire) && status.received_data;
            status.error = None;
        }
        status.driver_installed = driver.installed;
        status.output_ready = enabled && driver.ready();
        status.forwarding &= status.output_ready;
        if !enabled {
            status.state = "stopped".into();
            status.error = None;
        } else if !driver.installed {
            status.state = "driverMissing".into();
            status.error = driver.error;
        } else if !driver.connected {
            status.state = "connecting".into();
            status.error = driver.error;
        } else if status.forwarding {
            status.state = "forwarding".into();
        } else if status.bluetooth_connected && status.state != "error" {
            status.state = "ready".into();
        } else if status.state.is_empty() {
            status.state = "scanning".into();
        }
        status
    }
}

impl Drop for AudioService {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::Release);
        self.shared.ble_refresh.store(true, Ordering::Release);
        if let Ok(worker) = self.ble_worker.get_mut() {
            if let Some(worker) = worker.take() {
                let _ = worker.join();
            }
        }
        self.shared.source.clear();
        self.shared.recording_indicator.set(false);
    }
}

fn ble_worker_loop(shared: Arc<Shared>) {
    let _apartment = match crate::windows_runtime::initialize_mta() {
        Ok(apartment) => apartment,
        Err(error) => {
            log::error!(target: "axonkey::audio", "Cannot initialize the Windows Bluetooth runtime: {error}");
            shared.update_status(|status| {
                status.state = "error".into();
                status.error = Some("Cannot initialize the Windows Bluetooth runtime".into());
            });
            return;
        }
    };

    let mut last_connection_error: Option<String> = None;
    let mut consecutive_errors = 0u32;
    let mut logged_waiting_for_ble = false;
    while !shared.stop.load(Ordering::Acquire) {
        shared.ble_refresh.store(false, Ordering::Release);
        if !shared.wants_ble_connection() {
            consecutive_errors = 0;
            logged_waiting_for_ble = false;
            wait_or_stop(&shared, Duration::from_millis(500), &shared.ble_refresh);
            continue;
        }
        shared.update_status(|status| {
            status.state = "scanning".into();
            status.bluetooth_connected = false;
            status.forwarding = false;
            status.error = None;
        });
        let label = shared.remote_kind.label();
        if let Some(address) = parse_bluetooth_address(shared.target_bluetooth_address.as_deref()) {
            let request =
                BluetoothRequest::for_address(address, BLUETOOTH_TIMEOUT, Some(&shared.stop));
            match request.run(&format!("{label} BLE connection state open"), || {
                BluetoothLEDevice::FromBluetoothAddressAsync(address)
            }) {
                Ok(device) => {
                    let guard = BleDeviceGuard(device);
                    if matches!(
                        guard.0.ConnectionStatus(),
                        Ok(BluetoothConnectionStatus::Disconnected)
                    ) {
                        match wait_ble_and_log(
                            &guard.0,
                            &shared,
                            label,
                            &mut logged_waiting_for_ble,
                            &mut last_connection_error,
                            &mut consecutive_errors,
                        ) {
                            BleWaitResult::Connected => {}
                            BleWaitResult::Interrupted => continue,
                            BleWaitResult::Stopped => break,
                        }
                    }
                }
                Err(_) if shared.stop.load(Ordering::Acquire) => break,
                Err(_) => {}
            }
        }
        match VoiceConnection::connect(Arc::clone(&shared)) {
            Ok(ConnectAttempt::WaitingForBle(device)) => {
                let guard = BleDeviceGuard(device);
                match wait_ble_and_log(
                    &guard.0,
                    &shared,
                    label,
                    &mut logged_waiting_for_ble,
                    &mut last_connection_error,
                    &mut consecutive_errors,
                ) {
                    BleWaitResult::Connected | BleWaitResult::Interrupted => continue,
                    BleWaitResult::Stopped => break,
                }
            }
            Ok(ConnectAttempt::Connected(mut connection)) => {
                last_connection_error = None;
                consecutive_errors = 0;
                logged_waiting_for_ble = false;
                log::info!(target: "axonkey::audio", "{label} voice GATT connected");
                let result = connection.run(&shared);
                connection.close(&shared);
                if shared.stop.load(Ordering::Acquire) {
                    break;
                }
                if let Err(error) = result {
                    log::warn!(target: "axonkey::audio", "{label} voice bridge stopped: {error}");
                    shared.update_status(|status| {
                        status.state = "error".into();
                        status.error = Some(error);
                    });
                }
                wait_or_stop(&shared, RETRY_DELAY, &shared.ble_refresh);
            }
            Err(error) => {
                if handle_connect_error(
                    &shared,
                    label,
                    error,
                    &mut logged_waiting_for_ble,
                    &mut last_connection_error,
                    &mut consecutive_errors,
                ) {
                    break;
                }
            }
        }
    }
}

enum BleWaitResult {
    Connected,
    Interrupted,
    Stopped,
}

fn wait_ble_and_log(
    device: &BluetoothLEDevice,
    shared: &Shared,
    label: &str,
    logged_waiting_for_ble: &mut bool,
    last_connection_error: &mut Option<String>,
    consecutive_errors: &mut u32,
) -> BleWaitResult {
    if !*logged_waiting_for_ble {
        log::info!(
            target: "axonkey::audio",
            "{label} voice bridge waiting for BLE connection"
        );
        *logged_waiting_for_ble = true;
        *last_connection_error = None;
    }
    match wait_for_ble_connection(device, shared) {
        Ok(true) => {
            *consecutive_errors = 0;
            *logged_waiting_for_ble = false;
            BleWaitResult::Connected
        }
        Ok(false) => {
            if shared.stop.load(Ordering::Acquire) {
                BleWaitResult::Stopped
            } else {
                BleWaitResult::Interrupted
            }
        }
        Err(error) => {
            if handle_connect_error(
                shared,
                label,
                error,
                logged_waiting_for_ble,
                last_connection_error,
                consecutive_errors,
            ) {
                BleWaitResult::Stopped
            } else {
                BleWaitResult::Interrupted
            }
        }
    }
}

fn handle_connect_error(
    shared: &Shared,
    label: &str,
    error: String,
    logged_waiting_for_ble: &mut bool,
    last_connection_error: &mut Option<String>,
    consecutive_errors: &mut u32,
) -> bool {
    if shared.stop.load(Ordering::Acquire) {
        return true;
    }
    *consecutive_errors = consecutive_errors.saturating_add(1);
    *logged_waiting_for_ble = false;
    if last_connection_error.as_deref() != Some(error.as_str()) {
        log::warn!(target: "axonkey::audio", "{label} voice bridge waiting: {error}");
        *last_connection_error = Some(error.clone());
    }
    shared.update_status(|status| {
        status.bluetooth_connected = false;
        status.forwarding = false;
        status.state = "scanning".into();
        status.error = Some(error);
    });
    wait_or_stop(
        shared,
        retry_backoff(*consecutive_errors),
        &shared.ble_refresh,
    );
    false
}

enum ConnectAttempt {
    Connected(VoiceConnection),
    WaitingForBle(BluetoothLEDevice),
}

struct VoiceConnection {
    device: BluetoothLEDevice,
    service: GattDeviceService,
    transmit: GattCharacteristic,
    audio: GattCharacteristic,
    control: GattCharacteristic,
    audio_token: Option<i64>,
    control_token: Option<i64>,
    commands: Receiver<Vec<u8>>,
}

impl VoiceConnection {
    fn connect(shared: Arc<Shared>) -> Result<ConnectAttempt, String> {
        let request = BluetoothRequest::new(BLUETOOTH_TIMEOUT, Some(&shared.stop));
        let target = shared.target_bluetooth_address.as_deref();
        let (device, service) = find_remote(shared.remote_kind, target, &request)?;
        if matches!(
            device.ConnectionStatus(),
            Ok(BluetoothConnectionStatus::Disconnected)
        ) {
            let _ = service.Close();
            return Ok(ConnectAttempt::WaitingForBle(device));
        }
        shared.update_status(|status| {
            status.bluetooth_connected = true;
            status.state = "connecting".into();
            status.error = None;
        });
        if let Ok(mut protocol) = shared.protocol.lock() {
            protocol.reset_connection();
        }
        if let Ok(mut decoder) = shared.decoder.lock() {
            decoder.reset_session();
        }
        if let Ok(mut prev) = shared.rc902v_resample_prev.lock() {
            *prev = None;
        }
        shared.reset_rc003_output();

        let characteristics = (|| {
            Ok::<_, String>((
                find_characteristic(&service, TRANSMIT_UUID, "transmit", &request)?,
                find_characteristic(&service, AUDIO_UUID, "audio", &request)?,
                find_characteristic(&service, CONTROL_UUID, "control", &request)?,
            ))
        })();
        let (transmit, audio, control) = match characteristics {
            Ok(characteristics) => characteristics,
            Err(error) => {
                let _ = service.Close();
                let _ = device.Close();
                return Err(error);
            }
        };
        let (command_tx, commands) = mpsc::channel();
        let rc902_tx = shared
            .remote_kind
            .uses_atvv_session()
            .then(|| command_tx.clone());
        let mut connection = Self {
            device,
            service,
            transmit,
            audio,
            control,
            audio_token: None,
            control_token: None,
            commands,
        };
        if shared.remote_kind.uses_atvv_session() {
            let audio_tx = command_tx.clone();
            connection.audio_token = Some(watch_packets(
                &connection.audio,
                Arc::clone(&shared),
                "audio packets",
                move |shared, bytes| handle_rc902v_audio_packet(shared, bytes, &audio_tx),
            )?);
            connection.control_token = Some(watch_packets(
                &connection.control,
                Arc::clone(&shared),
                "voice controls",
                move |shared, bytes| {
                    let audio_available = !matches!(
                        shared.remote_kind,
                        GattRemoteKind::SonyRmfTx800c | GattRemoteKind::Chromecast
                    ) || shared.driver_connected();
                    handle_rc902v_control_packet(shared, bytes, &command_tx, audio_available);
                },
            )?);
        } else {
            connection.audio_token = Some(watch_packets(
                &connection.audio,
                Arc::clone(&shared),
                "audio packets",
                handle_audio_packet,
            )?);
            connection.control_token = Some(watch_packets(
                &connection.control,
                Arc::clone(&shared),
                "voice controls",
                move |shared, bytes| {
                    if let Some(command) = handle_control_packet(shared, bytes) {
                        let _ = command_tx.send(command);
                    }
                },
            )?);
        }

        enable_notifications(&connection.audio, "audio", &request)?;
        enable_notifications(&connection.control, "control", &request)?;
        if shared.remote_kind.uses_atvv_session() {
            let label = shared.remote_kind.label();
            let action = shared
                .rc902v_session
                .lock()
                .map(|mut session| session.begin_negotiation(Instant::now()))
                .unwrap_or_default();
            for command in action.tx_commands {
                log::info!(
                    target: "axonkey::audio",
                    "{label} ATVV TX len={} hex={}",
                    command.len(),
                    hex_bytes(&command)
                );
                write_characteristic(&connection.transmit, &command, &request)?;
            }
            if let Ok(mut slot) = shared.rc902v_command_tx.lock() {
                *slot = rc902_tx;
            }
        } else {
            write_characteristic(
                &connection.transmit,
                &[0x0a, 0x01, 0x00, 0x00, 0x03, 0x03],
                &request,
            )?;
        }

        Ok(ConnectAttempt::Connected(connection))
    }

    fn run(&mut self, shared: &Shared) -> Result<(), String> {
        let label = shared.remote_kind.label();
        while !shared.stop.load(Ordering::Acquire)
            && !shared.ble_refresh.swap(false, Ordering::AcqRel)
        {
            if !shared.wants_ble_connection() {
                return Err(
                    "Quarbor virtual microphone control connection became unavailable".into(),
                );
            }
            if self
                .device
                .ConnectionStatus()
                .map_err(|error| format!("Cannot read {label} connection state: {error}"))?
                == BluetoothConnectionStatus::Disconnected
            {
                return Err(format!(
                    "{label} voice channel disconnected; wake the remote to reconnect"
                ));
            }
            if shared.remote_kind.uses_atvv_session() {
                let polled = shared
                    .rc902v_session
                    .lock()
                    .map(|mut session| {
                        if shared.remote_kind == GattRemoteKind::SonyRmfTx800c
                            && !shared.driver_connected()
                        {
                            if let Some(action) = session.abort_active_stream() {
                                return action;
                            }
                        }
                        session.poll_timers(Instant::now())
                    })
                    .unwrap_or_default();
                apply_rc902v_events(shared, polled.events);
                for command in polled.tx_commands {
                    log::debug!(
                        target: "axonkey::audio",
                        "{label} ATVV timer TX len={} hex={}",
                        command.len(),
                        hex_bytes(&command)
                    );
                    let request = BluetoothRequest::new(BLUETOOTH_TIMEOUT, Some(&shared.stop));
                    write_characteristic(&self.transmit, &command, &request)?;
                }
            }
            match self.commands.recv_timeout(CONNECTION_POLL) {
                Ok(command) => {
                    if shared.remote_kind.uses_atvv_session() {
                        log::info!(
                            target: "axonkey::audio",
                            "{label} ATVV TX len={} hex={}",
                            command.len(),
                            hex_bytes(&command)
                        );
                    }
                    let request = BluetoothRequest::new(BLUETOOTH_TIMEOUT, Some(&shared.stop));
                    write_characteristic(&self.transmit, &command, &request)?;
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => {
                    return Err(format!("{label} voice notification handler stopped"))
                }
            }
        }
        Ok(())
    }

    fn close(&mut self, shared: &Shared) {
        if let Ok(mut slot) = shared.rc902v_command_tx.lock() {
            *slot = None;
        }
        let close_commands = if shared.remote_kind.uses_atvv_session() {
            let (commands, events) = shared
                .rc902v_session
                .lock()
                .ok()
                .map(|mut session| {
                    let close_cmds = session
                        .abort_active_stream()
                        .map(|action| action.tx_commands)
                        .unwrap_or_default();
                    let disconnected = session.disconnect();
                    (close_cmds, disconnected.events)
                })
                .unwrap_or_default();
            apply_rc902v_events(shared, events);
            commands
        } else {
            shared
                .protocol
                .lock()
                .ok()
                .and_then(|protocol| {
                    (protocol.microphone_opened || protocol.streaming).then(|| {
                        let command = [0x0d, protocol.session_id];
                        let length = if protocol.protocol_version >= 0x0100 {
                            2
                        } else {
                            1
                        };
                        vec![command[..length].to_vec()]
                    })
                })
                .unwrap_or_default()
        };
        if !close_commands.is_empty() {
            let request = BluetoothRequest::new(BLUETOOTH_TIMEOUT, Some(&shared.stop));
            for command in close_commands {
                let _ = write_characteristic(&self.transmit, &command, &request);
            }
        }
        shared.reset_voice_session();
        shared.update_status(|status| {
            status.bluetooth_connected = false;
            status.forwarding = false;
            if status.driver_installed {
                status.state = "scanning".into();
            }
        });
    }
}

impl Drop for VoiceConnection {
    fn drop(&mut self) {
        if let Some(token) = self.audio_token.take() {
            let _ = self.audio.RemoveValueChanged(token);
        }
        if let Some(token) = self.control_token.take() {
            let _ = self.control.RemoveValueChanged(token);
        }
        let _ = self.service.Close();
        let _ = self.device.Close();
    }
}

fn find_remote(
    remote_kind: GattRemoteKind,
    target_bluetooth_address: Option<&str>,
    request: &BluetoothRequest<'_>,
) -> Result<(BluetoothLEDevice, GattDeviceService), String> {
    let label = remote_kind.label();
    if remote_kind.uses_atvv_session() {
        let valid_target = target_bluetooth_address
            .is_some_and(|addr| addr.chars().filter(|ch| ch.is_ascii_hexdigit()).count() == 12);
        if !valid_target {
            return Err(format!("{label} 实例缺少有效的蓝牙地址，请重新绑定遥控器"));
        }
    }
    let selector = GattDeviceService::GetDeviceSelectorFromUuid(VOICE_SERVICE_UUID)
        .map_err(|error| format!("Cannot create the {label} voice service selector: {error}"))?;
    let devices = request
        .run(&format!("{label} voice service enumeration"), || {
            DeviceInformation::FindAllAsyncAqsFilter(&selector)
        })
        .map_err(|error| format!("Cannot enumerate Bluetooth voice services: {error}"))?;
    let mut failures = Vec::new();
    for index in 0..devices.Size().unwrap_or_default() {
        let Ok(info) = devices.GetAt(index) else {
            continue;
        };
        let Ok(id) = info.Id() else {
            continue;
        };
        let id_text = id.to_string();
        let approved = if remote_kind.uses_atvv_session() {
            approved_rc902_service_id(
                remote_kind.descriptor_kind(),
                &id_text,
                target_bluetooth_address,
            )
        } else {
            approved_remote_service_id(&id_text, target_bluetooth_address)
        };
        if !approved {
            continue;
        }
        let name = info
            .Name()
            .map(|value| value.to_string())
            .unwrap_or_default();
        let result = (|| {
            // A service can be shared with the HID side of the remote. The
            // default sharing mode is left unspecified by Windows and can
            // produce a null object (reported as HRESULT 0) on those paths.
            let service = request.run("RC003 voice service open", || {
                GattDeviceService::FromIdWithSharingModeAsync(
                    &id,
                    GattSharingMode::SharedReadAndWrite,
                )
            })?;
            // The service already owns the BluetoothLEDevice for the same
            // instance. Re-opening it from GattSession.DeviceId() is not
            // equivalent: that ID is a Bluetooth device ID on some Windows
            // builds and a service/session ID on others.
            let device = match service.Device() {
                Ok(device) => device,
                Err(error) => {
                    let _ = service.Close();
                    return Err(error);
                }
            };
            Ok::<_, windows::core::Error>((device, service))
        })();
        match result {
            Ok(connection) => return Ok(connection),
            Err(error) => failures.push(format!("{name}: {error}")),
        }
    }
    if failures.is_empty() {
        Err(format!(
            "{label} voice service was not found; pair or wake the remote in Windows Bluetooth settings"
        ))
    } else {
        Err(format!(
            "Cannot open the {label} voice service ({})",
            failures.join("; ")
        ))
    }
}

fn approved_remote_service_id(id: &str, target_bluetooth_address: Option<&str>) -> bool {
    // Windows GATT instance paths retain the hardware identity even when the
    // device has a localized or user-chosen Bluetooth name.
    let normalized = id.to_ascii_lowercase();
    let approved = normalized.contains("_vid&012717_pid&32b8_")
        // Newer Windows Bluetooth stacks expose the same service below the
        // address-only BTHLE\DEV_* parent (for example C05D39C2CF83).
        || (normalized.contains(
            "bthledevice#{ab5e0001-5a21-4f05-bc7d-af01f617b664}_dev_",
        ) && !normalized.contains("_vid&")
            && !normalized.contains("_pid&"));
    if !approved {
        return false;
    }
    let Some(target) = target_bluetooth_address else {
        return true;
    };
    let compact: String = target
        .chars()
        .filter(|ch| ch.is_ascii_hexdigit())
        .map(|ch| ch.to_ascii_lowercase())
        .collect();
    compact.len() == 12 && normalized.contains(&compact)
}

fn find_characteristic(
    service: &GattDeviceService,
    uuid: GUID,
    name: &str,
    request: &BluetoothRequest<'_>,
) -> Result<GattCharacteristic, String> {
    let result = request
        .run(&format!("RC003 {name} discovery"), || {
            service.GetCharacteristicsForUuidAsync(uuid)
        })
        .map_err(|error| format!("Cannot discover the RC003 {name} characteristic: {error}"))?;
    if result
        .Status()
        .map_err(|error| format!("Cannot read RC003 {name} discovery status: {error}"))?
        != GattCommunicationStatus::Success
    {
        return Err(format!("RC003 {name} characteristic is unreachable"));
    }
    let characteristics = result
        .Characteristics()
        .map_err(|error| format!("Cannot read RC003 {name} characteristic: {error}"))?;
    if characteristics.Size().unwrap_or_default() == 0 {
        return Err(format!("RC003 {name} characteristic was not found"));
    }
    characteristics
        .GetAt(0)
        .map_err(|error| format!("Cannot open RC003 {name} characteristic: {error}"))
}

fn enable_notifications(
    characteristic: &GattCharacteristic,
    name: &str,
    request: &BluetoothRequest<'_>,
) -> Result<(), String> {
    let properties = characteristic
        .CharacteristicProperties()
        .map_err(|error| format!("Cannot read RC003 {name} properties: {error}"))?;
    let value = if properties.contains(GattCharacteristicProperties::Notify) {
        GattClientCharacteristicConfigurationDescriptorValue::Notify
    } else if properties.contains(GattCharacteristicProperties::Indicate) {
        GattClientCharacteristicConfigurationDescriptorValue::Indicate
    } else {
        return Err(format!("RC003 {name} characteristic cannot notify"));
    };
    let status = request
        .run(&format!("RC003 {name} subscription"), || {
            characteristic.WriteClientCharacteristicConfigurationDescriptorAsync(value)
        })
        .map_err(|error| format!("Cannot subscribe to RC003 {name}: {error}"))?;
    if status != GattCommunicationStatus::Success {
        return Err(format!("RC003 {name} subscription failed: {status:?}"));
    }
    Ok(())
}

fn write_characteristic(
    characteristic: &GattCharacteristic,
    bytes: &[u8],
    request: &BluetoothRequest<'_>,
) -> Result<(), String> {
    let writer = DataWriter::new().map_err(|error| format!("Cannot create GATT data: {error}"))?;
    writer
        .WriteBytes(bytes)
        .map_err(|error| format!("Cannot encode GATT data: {error}"))?;
    let buffer = writer
        .DetachBuffer()
        .map_err(|error| format!("Cannot finalize GATT data: {error}"))?;
    let properties = characteristic
        .CharacteristicProperties()
        .map_err(|error| format!("Cannot read RC003 transmit properties: {error}"))?;
    let option = if properties.contains(GattCharacteristicProperties::WriteWithoutResponse) {
        GattWriteOption::WriteWithoutResponse
    } else {
        GattWriteOption::WriteWithResponse
    };
    let status = request
        .run("RC003 voice command", || {
            characteristic.WriteValueWithOptionAsync(&buffer, option)
        })
        .map_err(|error| format!("Cannot write RC003 voice command: {error}"))?;
    if status != GattCommunicationStatus::Success {
        return Err(format!("RC003 voice command failed: {status:?}"));
    }
    Ok(())
}

fn watch_packets(
    characteristic: &GattCharacteristic,
    shared: Arc<Shared>,
    name: &str,
    handle: impl Fn(&Shared, &[u8]) + Send + 'static,
) -> Result<i64, String> {
    let handler = TypedEventHandler::<GattCharacteristic, GattValueChangedEventArgs>::new(
        move |_, args| {
            let Some(args) = args.as_ref() else {
                return Ok(());
            };
            match event_bytes(args) {
                Ok(bytes) => handle(&shared, &bytes),
                Err(error) => {
                    log::warn!(target: "axonkey::audio", "Cannot read RC003 voice notification: {error}")
                }
            }
            Ok(())
        },
    );
    characteristic
        .ValueChanged(&handler)
        .map_err(|error| format!("Cannot watch RC003 {name}: {error}"))
}

fn event_bytes(args: &GattValueChangedEventArgs) -> windows::core::Result<Vec<u8>> {
    let buffer: IBuffer = args.CharacteristicValue()?;
    let reader = DataReader::FromBuffer(&buffer)?;
    let mut bytes = vec![0; reader.UnconsumedBufferLength()? as usize];
    reader.ReadBytes(&mut bytes)?;
    Ok(bytes)
}

fn handle_control_packet(shared: &Shared, bytes: &[u8]) -> Option<Vec<u8>> {
    let opcode = *bytes.first()?;
    if !shared.a15_active.load(Ordering::Acquire) {
        shared.diagnostics.control(opcode);
    }
    let command = match bytes.first().copied()? {
        0x0b => {
            if bytes.len() < 7 {
                shared.update_status(|status| {
                    status.state = "error".into();
                    status.error = Some("RC003 returned invalid voice capabilities".into());
                });
                return None;
            }
            let mut unsupported = false;
            if let Ok(mut protocol) = shared.protocol.lock() {
                protocol.protocol_version = u16::from_be_bytes([bytes[1], bytes[2]]);
                let mut codecs = bytes[3];
                if protocol.protocol_version >= 0x0100 && codecs == 0 && bytes[4] & 0x03 != 0 {
                    codecs = bytes[4];
                }
                protocol.selected_codec = if codecs & 0x02 != 0 { 0x02 } else { 0x01 };
                let raw_frame_size = usize::from(u16::from_be_bytes([bytes[5], bytes[6]]));
                protocol.frame_size = if raw_frame_size == 0 {
                    120
                } else if raw_frame_size > 2048 {
                    log::warn!(
                        target: "axonkey::audio",
                        "RC003 reported oversized ATVV frame_size={raw_frame_size}; clamping to 2048"
                    );
                    2048
                } else {
                    raw_frame_size
                };
                unsupported = protocol.selected_codec != 0x02;
                protocol.capabilities_confirmed = !unsupported;
                log::info!(target: "axonkey::audio", "RC003 voice format: protocol_version=0x{:04x} selected_codec=0x{:02x} frame_bytes={} supported={}", protocol.protocol_version, protocol.selected_codec, protocol.frame_size, !unsupported);
            }
            shared.update_status(|status| {
                if unsupported {
                    status.state = "error".into();
                    status.error = Some("RC003 did not offer 16 kHz voice audio".into());
                } else {
                    status.state = "ready".into();
                    status.error = None;
                }
            });
            if !unsupported {
                log::info!(target: "axonkey::audio", "RC003 voice capabilities ready");
            }
            None
        }
        0x08 => shared.protocol.lock().ok().and_then(|mut protocol| {
            if !protocol.capabilities_confirmed
                || protocol.microphone_opened
                || protocol.streaming
                || !shared.driver_connected()
            {
                return None;
            }
            let bytes = [0x0c, 0x00, protocol.selected_codec];
            let length = if protocol.protocol_version >= 0x0100 {
                2
            } else {
                3
            };
            protocol.microphone_opened = true;
            Some(bytes[..length].to_vec())
        }),
        0x04 => {
            let mut accepted = false;
            if let Ok(mut protocol) = shared.protocol.lock() {
                if protocol.capabilities_confirmed && (bytes.len() < 3 || bytes[2] == 0x02) {
                    protocol.session_id = bytes.get(3).copied().unwrap_or_default();
                    protocol.streaming = true;
                    protocol.last_voice_stop = None;
                    accepted = true;
                }
            }
            if accepted {
                if let Ok(mut decoder) = shared.decoder.lock() {
                    decoder.reset_session();
                }
                shared.reset_rc003_output();
                shared.update_status(|status| {
                    status.forwarding = true;
                    status.state = "forwarding".into();
                    status.error = None;
                });
                log::info!(target: "axonkey::audio", "RC003 voice forwarding started");
            } else if bytes.len() >= 3 && bytes[2] != 0x02 {
                shared.update_status(|status| {
                    status.forwarding = false;
                    status.state = "error".into();
                    status.error = Some("RC003 started an unsupported 8 kHz stream".into());
                });
            }
            None
        }
        0x00 => {
            shared.reset_voice_session();
            log::info!(target: "axonkey::audio", "RC003 voice forwarding stopped");
            None
        }
        0x0a => {
            if bytes.len() >= 7 {
                let predictor = i16::from_be_bytes([bytes[4], bytes[5]]);
                if let Ok(mut decoder) = shared.decoder.lock() {
                    decoder.synchronize(i32::from(predictor), i32::from(bytes[6]));
                }
            }
            None
        }
        _ => None,
    };
    command
}

fn handle_audio_packet(shared: &Shared, bytes: &[u8]) {
    if bytes.is_empty() {
        return;
    }
    let frame_size = {
        let Ok(mut protocol) = shared.protocol.lock() else {
            return;
        };
        if !protocol.capabilities_confirmed {
            return;
        }
        if !protocol.streaming {
            if protocol
                .last_voice_stop
                .is_some_and(|stopped| stopped.elapsed() < Duration::from_millis(300))
            {
                return;
            }
            protocol.streaming = true;
            protocol.last_voice_stop = None;
        }
        protocol.frame_size.max(1)
    };
    shared.update_status(|status| {
        status.forwarding = true;
        status.received_data = true;
        status.state = "forwarding".into();
        status.error = None;
    });
    let frames = shared
        .decoder
        .lock()
        .map(|mut decoder| decoder.append(bytes, frame_size))
        .unwrap_or_default();
    if frames.is_empty() {
        return;
    }
    for frame in frames {
        shared.enqueue_pcm(false, &frame);
    }
}

fn handle_rc902v_control_packet(
    shared: &Shared,
    bytes: &[u8],
    command_tx: &mpsc::Sender<Vec<u8>>,
    audio_available: bool,
) {
    if !shared.enabled.load(Ordering::Acquire) {
        return;
    }
    let Some(&opcode) = bytes.first() else {
        return;
    };
    let label = shared.remote_kind.label();
    if !shared.a15_active.load(Ordering::Acquire) {
        shared.diagnostics.control(opcode);
    }
    log::info!(
        target: "axonkey::audio",
        "{label} ATVV CTL opcode=0x{opcode:02x} len={} hex={}",
        bytes.len(),
        hex_bytes(bytes)
    );
    let action = shared
        .rc902v_session
        .lock()
        .map(|mut session| {
            session.handle_control_with_audio(bytes, Instant::now(), audio_available)
        })
        .unwrap_or_default();
    apply_rc902v_events_with_audio(shared, action.events, audio_available);
    for command in action.tx_commands {
        let _ = command_tx.send(command);
    }
}

fn handle_rc902v_audio_packet(shared: &Shared, bytes: &[u8], command_tx: &mpsc::Sender<Vec<u8>>) {
    if bytes.is_empty() {
        return;
    }
    let label = shared.remote_kind.label();
    let (action, stats) = shared
        .rc902v_session
        .lock()
        .map(|mut session| {
            let action = session.handle_audio(bytes, Instant::now());
            (action, session.stats())
        })
        .unwrap_or_default();
    if stats.audio_packets == 1 {
        log::info!(
            target: "axonkey::audio",
            "{label} first AUDIO notification: len={}",
            bytes.len()
        );
    }
    apply_rc902v_events(shared, action.events);
    for command in action.tx_commands {
        let _ = command_tx.send(command);
    }
}

fn apply_rc902v_events(shared: &Shared, events: Vec<Rc902vSessionEvent>) {
    let audio_available = shared.remote_kind != GattRemoteKind::Chromecast
        || shared.chromecast_forwarding.load(Ordering::Acquire);
    apply_rc902v_events_with_audio(shared, events, audio_available);
}

fn apply_rc902v_events_with_audio(
    shared: &Shared,
    events: Vec<Rc902vSessionEvent>,
    audio_available: bool,
) {
    let label = shared.remote_kind.label();
    for event in events {
        match event {
            Rc902vSessionEvent::VoiceTap(at) => {
                shared.queue_voice_tap(at);
            }
            Rc902vSessionEvent::Capabilities(caps) => {
                log::info!(
                    target: "axonkey::audio",
                    "{label} CAPS_RESP: version=0x{:04x} codecs=0x{:02x} model=0x{:02x} frame_size={} extra=0x{:02x} vendor_len={}",
                    caps.version.wire_code(),
                    caps.codecs_mask,
                    caps.raw_model,
                    caps.frame_size,
                    caps.extra,
                    caps.vendor_data.len()
                );
                shared.update_status(|status| {
                    status.state = "ready".into();
                    status.error = None;
                });
            }
            Rc902vSessionEvent::SessionStarted {
                stream_id,
                sample_rate,
            } => {
                if let Ok(mut prev) = shared.rc902v_resample_prev.lock() {
                    *prev = None;
                }
                if shared.remote_kind == GattRemoteKind::Chromecast {
                    shared.set_chromecast_voice_held(true);
                    shared
                        .chromecast_forwarding
                        .store(audio_available, Ordering::Release);
                    if !audio_available {
                        log::info!(
                            target: "axonkey::audio",
                            "{label} ATVV voice key pressed without virtual microphone: stream_id={stream_id}"
                        );
                        continue;
                    }
                }
                shared.reset_rc003_output();
                shared.update_status(|status| {
                    status.forwarding = true;
                    status.received_data = false;
                    status.state = "forwarding".into();
                    status.error = None;
                });
                log::info!(
                    target: "axonkey::audio",
                    "{label} ATVV voice forwarding started: stream_id={stream_id} sample_rate={sample_rate}"
                );
            }
            Rc902vSessionEvent::PcmChunk {
                sample_rate,
                samples,
            } => {
                if shared.remote_kind == GattRemoteKind::Chromecast
                    && !shared.chromecast_forwarding.load(Ordering::Acquire)
                {
                    continue;
                }
                shared.update_status(|status| {
                    status.forwarding = true;
                    status.received_data = true;
                    status.state = "forwarding".into();
                    status.error = None;
                });
                if sample_rate == 8_000 {
                    let upsampled = shared
                        .rc902v_resample_prev
                        .lock()
                        .map(|mut prev| upsample_8k_to_16k(&samples, &mut prev))
                        .unwrap_or_default();
                    if !upsampled.is_empty() {
                        shared.enqueue_pcm(false, &upsampled);
                    }
                } else {
                    shared.enqueue_pcm(false, &samples);
                }
            }
            Rc902vSessionEvent::SessionStopped { stream_id, reason } => {
                let stats = shared
                    .rc902v_session
                    .lock()
                    .map(|session| session.stats())
                    .unwrap_or_default();
                shared.reset_voice_session();
                log::info!(
                    target: "axonkey::audio",
                    "{label} ATVV voice forwarding stopped: stream_id={stream_id} reason=0x{reason:02x} packets={} bytes={} len_range={}..{} decoded_samples={} sync_gaps={}",
                    stats.audio_packets,
                    stats.audio_bytes,
                    stats.min_packet_len,
                    stats.max_packet_len,
                    stats.decoded_samples,
                    stats.sync_gaps
                );
            }
            Rc902vSessionEvent::Error(message) => {
                log::warn!(target: "axonkey::audio", "{message}");
                shared.chromecast_forwarding.store(false, Ordering::Release);
                shared.set_chromecast_voice_held(false);
                shared.update_status(|status| {
                    status.forwarding = false;
                    status.state = "error".into();
                    status.error = Some(message);
                });
            }
            Rc902vSessionEvent::Disconnected => {
                if shared.remote_kind == GattRemoteKind::SonyRmfTx800c {
                    shared.voice_edges.lock().unwrap().pending.clear();
                }
                shared.reset_voice_session();
            }
        }
    }
}

fn wait_or_stop(shared: &Shared, duration: Duration, refresh: &AtomicBool) {
    let deadline = Instant::now() + duration;
    while !shared.stop.load(Ordering::Acquire)
        && !refresh.swap(false, Ordering::AcqRel)
        && Instant::now() < deadline
    {
        thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(test)]
mod tests {
    use super::{
        approved_remote_service_id, handle_rc902v_audio_packet, handle_rc902v_control_packet, mpsc,
        AudioService, GattRemoteKind, Instant, Ordering, RecordingMode, Shared,
    };
    use crate::windows_vmic::{DriverSnapshot, DriverStatus};

    fn ready_driver() -> DriverSnapshot {
        DriverSnapshot {
            installed: true,
            connected: true,
            status: Some(DriverStatus {
                capture_active: 1,
                capture_state: 3,
                ..Default::default()
            }),
            error: None,
            ..Default::default()
        }
    }

    #[test]
    fn recording_indicator_tracks_a15_control_and_rc003_forwarding() {
        let shared = Shared::new(GattRemoteKind::Rc003, None);
        assert!(!shared.recording_indicator.is_active());
        shared.set_a15_recording(true);
        shared.update_status(|status| status.forwarding = false);
        assert!(shared.recording_indicator.is_active());
        shared.set_a15_recording(false);
        assert!(!shared.recording_indicator.is_active());
        shared.update_status(|status| status.forwarding = true);
        assert!(shared.recording_indicator.is_active());
        shared.reset_voice_session();
        assert!(!shared.recording_indicator.is_active());
    }

    #[test]
    fn dropping_audio_service_clears_its_source_and_recording_indicator() {
        let audio = AudioService::without_workers();
        let shared = Arc::clone(&audio.shared);
        audio.set_a15_recording(true);
        audio.push_a15_pcm(&[1000; 320]);
        assert_eq!(shared.source.queued_samples(), 320);
        drop(audio);
        assert_eq!(shared.source.queued_samples(), 0);
        assert!(!shared.recording_indicator.is_active());
    }

    #[test]
    fn a15_routes_without_a_playback_selection_and_status_tracks_the_driver() {
        let audio = AudioService::without_workers();
        audio.set_a15_input_state(true, true);
        assert!(!audio.status_with_driver(ready_driver()).forwarding);
        audio.push_a15_pcm(&[1000; 320]);
        let status = audio.status_with_driver(ready_driver());
        assert!(status.forwarding && status.output_ready && status.received_data);
        let stopped = DriverSnapshot {
            status: None,
            ..ready_driver()
        };
        assert!(!audio.status_with_driver(stopped).forwarding);
        let missing = DriverSnapshot::default();
        let status = audio.status_with_driver(missing);
        assert!(!status.driver_installed && !status.output_ready && !status.forwarding);
        assert_eq!(status.state, "driverMissing");
        audio.set_a15_input_state(true, false);
        assert!(audio.status_with_driver(ready_driver()).bluetooth_connected);
        assert!(!audio.status_with_driver(ready_driver()).received_data);
    }

    #[test]
    fn a15_and_rc003_own_independent_sources_and_stop_only_their_own_queue() {
        let a15 = AudioService::without_workers();
        let rc003 = AudioService::without_workers();
        a15.set_a15_recording(true);
        a15.push_a15_pcm(&[2000; 320]);
        rc003.shared.enqueue_pcm(false, &[1000; 240]);
        assert_eq!(a15.shared.source.queued_samples(), 320);
        assert_eq!(rc003.shared.source.queued_samples(), 240);
        rc003.shared.reset_voice_session();
        assert_eq!(rc003.shared.source.queued_samples(), 0);
        assert_eq!(a15.shared.source.queued_samples(), 320);
        a15.set_a15_recording(false);
        a15.push_a15_pcm(&[3000; 320]);
        assert_eq!(a15.shared.source.queued_samples(), 0);
    }

    #[test]
    fn a15_session_rejects_rc003_frames_and_preserves_its_queue_across_ble_reset() {
        let shared = Shared::new(GattRemoteKind::Rc003, None);
        shared.enqueue_pcm(false, &[1000; 240]);
        shared.set_a15_recording(true);
        assert_eq!(shared.source.queued_samples(), 0);
        shared.enqueue_pcm(true, &[2000; 320]);
        shared.enqueue_pcm(false, &[3000; 240]);
        shared.reset_voice_session();
        assert_eq!(shared.source.queued_samples(), 320);
        shared.set_a15_recording(false);
        shared.enqueue_pcm(true, &[4000; 320]);
        assert_eq!(shared.source.queued_samples(), 0);
    }

    #[test]
    fn source_queue_is_bounded_and_diagnostics_keep_ungained_pcm() {
        let audio = AudioService::without_workers();
        audio.set_a15_recording(true);
        audio.set_gain_db(20).unwrap();
        for _ in 0..110 {
            audio.push_a15_pcm(&[6000; 320]);
        }
        assert_eq!(audio.shared.source.queued_samples(), 32_000);
        assert!((audio.level().peak - 6000.0 / 32768.0).abs() < 0.001);
        audio.set_enabled(false);
        assert_eq!(audio.shared.source.queued_samples(), 0);
        audio.push_a15_pcm(&[6000; 320]);
        assert_eq!(audio.shared.source.queued_samples(), 0);
        assert_eq!(audio.status_with_driver(ready_driver()).state, "stopped");
    }

    use std::sync::Arc;

    #[test]
    fn legacy_service_does_not_duplicate_saved_instances_bluetooth_sessions() {
        let legacy = AudioService::start();
        assert!(legacy.ble_worker.lock().unwrap().is_none());
        assert!(!legacy.shared.enabled.load(Ordering::Acquire));
    }

    #[test]
    fn paused_instances_wait_for_configuration_and_external_sources_keep_their_default() {
        let paused = AudioService::start_paused(Some("AA:BB:CC:DD:EE:FF".into()));
        assert!(!paused.shared.enabled.load(Ordering::Acquire));
        assert!(paused.ble_worker.lock().unwrap().is_some());
        assert_eq!(
            paused.shared.target_bluetooth_address.as_deref(),
            Some("AA:BB:CC:DD:EE:FF")
        );
        let external = AudioService::start_a15();
        assert!(external.shared.enabled.load(Ordering::Acquire));
        external.set_a15_input_state(true, true);
        external.push_a15_pcm(&[1000; 320]);
        assert!(external.status().received_data);
        assert!(external.ble_worker.lock().unwrap().is_none());
    }

    #[test]
    fn selects_rc003_voice_service_by_hardware_identity() {
        let id = r"\\?\BTHLEDevice#{ab5e0001-5a21-4f05-bc7d-af01f617b664}_Dev_VID&012717_PID&32b8_REV&00a4_001122334455#device";
        assert!(approved_remote_service_id(id, None));
        assert!(approved_remote_service_id(id, Some("00:11:22:33:44:55")));
        assert!(approved_remote_service_id(&id.to_ascii_uppercase(), None));
        assert!(!approved_remote_service_id(
            &id.replace("012717", "01046D"),
            None
        ));
        assert!(!approved_remote_service_id(
            &id.replace("32b8", "32b9"),
            None
        ));
        assert!(!approved_remote_service_id(
            &id.replace("32b8", "32b80"),
            None
        ));
        assert!(!approved_remote_service_id("RC003", None));
    }

    #[test]
    fn accepts_address_only_rc003_voice_service_instance() {
        let id = r"\\?\BTHLEDevice#{ab5e0001-5a21-4f05-bc7d-af01f617b664}_Dev_C05D39C2CF83#device";
        assert!(approved_remote_service_id(id, None));
        assert!(approved_remote_service_id(id, Some("C0:5D:39:C2:CF:83")));
        assert!(!approved_remote_service_id(id, Some("AA:BB:CC:DD:EE:FF")));
        assert!(!approved_remote_service_id(
            r"\\?\BTHLEDevice#{0000180f-0000-1000-8000-00805f9b34fb}_Dev_C05D39C2CF83#device",
            None
        ));
    }

    #[test]
    fn sony_control_delivers_one_tap_without_the_audio_driver() {
        let audio = AudioService::start_paused_for("rmfTx800c", None);
        audio.set_enabled(true);
        let since = Instant::now();
        audio
            .shared
            .rc902v_session
            .lock()
            .unwrap()
            .begin_negotiation(since);
        let (tx, rx) = mpsc::channel();
        let mut search = [0; 20];
        search[0] = 0x08;

        handle_rc902v_control_packet(&audio.shared, &search, &tx, false);
        assert!(audio.take_voice_edges(since).is_empty());
        handle_rc902v_control_packet(
            &audio.shared,
            &[0x0b, 1, 0, 2, 0, 0, 0xa0, 0, 0],
            &tx,
            false,
        );
        handle_rc902v_control_packet(&audio.shared, &search, &tx, false);
        assert_eq!(
            audio
                .take_voice_edges(since)
                .into_iter()
                .map(|(_, down)| down)
                .collect::<Vec<_>>(),
            [true, false]
        );
        assert!(audio.take_voice_edges(since).is_empty());
        assert!(rx.try_recv().is_err());

        handle_rc902v_control_packet(&audio.shared, &search, &tx, false);
        audio.set_enabled(false);
        assert!(audio.take_voice_edges(since).is_empty());
        handle_rc902v_control_packet(&audio.shared, &search, &tx, false);
        audio.set_enabled(true);
        assert!(audio.take_voice_edges(since).is_empty());
    }

    #[test]
    fn chromecast_a0_uses_gatt_for_hold_audio_and_release() {
        let audio = AudioService::start_paused_for("googleChromecast", None);
        audio.set_enabled(true);
        let shared = &audio.shared;
        let since = Instant::now();
        let (tx, rx) = mpsc::channel();
        let init = shared
            .rc902v_session
            .lock()
            .unwrap()
            .begin_negotiation(since);
        assert_eq!(init.tx_commands, [vec![0x0a, 1, 0, 0, 2, 3]]);
        let edges = || {
            audio
                .take_voice_edges(since)
                .into_iter()
                .map(|(_, down)| down)
                .collect::<Vec<_>>()
        };
        let control = |bytes: &[u8]| handle_rc902v_control_packet(shared, bytes, &tx, true);
        control(&[0x0b, 1, 0, 2, 3, 0, 128, 0, 0]);
        control(&[0x08]);
        assert!(edges().is_empty());
        control(&[4, 3, 2, 26]);
        handle_rc902v_audio_packet(shared, &[0x77; 64], &tx);
        control(&[4, 3, 2, 26]);
        handle_rc902v_audio_packet(shared, &[0x77; 64], &tx);
        assert_eq!(edges(), [true]);
        assert!(audio.status_with_driver(ready_driver()).forwarding);
        assert_eq!(shared.source.queued_samples(), 256);
        control(&[0, 2]);
        control(&[0, 2]);
        assert_eq!(edges(), [false]);
        assert!(!audio.status_with_driver(ready_driver()).forwarding);
        assert!(rx.try_recv().is_err());
        control(&[4, 3, 2, 129]);
        assert_eq!(edges(), [true]);
        let events = shared.rc902v_session.lock().unwrap().disconnect().events;
        super::apply_rc902v_events(shared, events);
        assert_eq!(edges(), [false]);
        assert!(!audio.status_with_driver(ready_driver()).forwarding);
    }

    #[test]
    fn chromecast_a0_without_virtual_mic_drives_voice_edges_without_recording_indicator() {
        let audio = AudioService::start_paused_for("googleChromecast", None);
        audio.set_enabled(true);
        let shared = &audio.shared;
        let since = Instant::now();
        let (tx, _rx) = mpsc::channel();
        shared
            .rc902v_session
            .lock()
            .unwrap()
            .begin_negotiation(since);
        handle_rc902v_control_packet(shared, &[0x0b, 1, 0, 2, 3, 0, 128, 0, 0], &tx, false);

        handle_rc902v_control_packet(shared, &[4, 3, 2, 26], &tx, false);
        handle_rc902v_audio_packet(shared, &[0x77; 64], &tx);
        handle_rc902v_audio_packet(shared, &[0x77; 64], &tx);
        assert_eq!(
            audio
                .take_voice_edges(since)
                .into_iter()
                .map(|(_, down)| down)
                .collect::<Vec<_>>(),
            [true]
        );
        assert!(!shared.recording_indicator.is_active());
        assert!(!audio.status_with_driver(ready_driver()).forwarding);
        assert_eq!(shared.source.queued_samples(), 0);

        handle_rc902v_control_packet(shared, &[0, 2], &tx, false);
        assert_eq!(
            audio
                .take_voice_edges(since)
                .into_iter()
                .map(|(_, down)| down)
                .collect::<Vec<_>>(),
            [false]
        );
        assert!(!shared.recording_indicator.is_active());
    }

    #[test]
    fn chromecast_a0_disabling_audio_releases_held_voice_edge_without_spurious_press() {
        let audio = AudioService::start_paused_for("googleChromecast", None);
        audio.set_enabled(true);
        let shared = &audio.shared;
        let since = Instant::now();
        let (tx, _rx) = mpsc::channel();
        shared
            .rc902v_session
            .lock()
            .unwrap()
            .begin_negotiation(since);
        handle_rc902v_control_packet(shared, &[0x0b, 1, 0, 2, 3, 0, 128, 0, 0], &tx, true);

        // Press is already observed by the input consumer before audio is disabled.
        handle_rc902v_control_packet(shared, &[4, 3, 2, 26], &tx, true);
        assert_eq!(
            audio
                .take_voice_edges(since)
                .into_iter()
                .map(|(_, down)| down)
                .collect::<Vec<_>>(),
            [true]
        );
        audio.set_enabled(false);
        assert_eq!(
            audio
                .take_voice_edges(since)
                .into_iter()
                .map(|(_, down)| down)
                .collect::<Vec<_>>(),
            [false]
        );
        assert!(audio.take_voice_edges(since).is_empty());

        // Press has not yet been consumed when audio is disabled: cancel cleanly with no edges.
        audio.set_enabled(true);
        handle_rc902v_control_packet(shared, &[4, 3, 2, 27], &tx, true);
        audio.set_enabled(false);
        assert!(audio.take_voice_edges(since).is_empty());
    }

    #[test]
    fn sony_bridge_keeps_click_recording_on_the_on_request_gatt_channel() {
        let shared = Shared::new(GattRemoteKind::from_kind("rmfTx800c"), None);
        shared.update_status(|status| status.bluetooth_connected = true);
        let (tx, rx) = mpsc::channel();
        let now = Instant::now();
        let init = {
            let mut session = shared.rc902v_session.lock().unwrap();
            session.set_recording_mode(RecordingMode::Hold, now);
            session.begin_negotiation(now)
        };
        assert_eq!(init.tx_commands, [vec![0x0a, 0x01, 0, 0, 0x03, 0]]);
        handle_rc902v_control_packet(&shared, &[0x0b, 0x01, 0, 0x02, 0, 0, 0xa0, 0, 0], &tx, true);
        handle_rc902v_control_packet(&shared, &[0x08], &tx, true);
        assert_eq!(rx.try_recv().unwrap(), vec![0x0c, 0]);
        handle_rc902v_control_packet(&shared, &[0x04, 0, 0x02, 0], &tx, true);
        handle_rc902v_audio_packet(&shared, &[0; 160], &tx);
        assert!(shared.status.lock().unwrap().forwarding);
        assert_eq!(shared.source.queued_samples(), 320);

        handle_rc902v_control_packet(&shared, &[0x08], &tx, true);
        assert_eq!(rx.try_recv().unwrap(), vec![0x0d, 0]);
        assert!(!shared.status.lock().unwrap().forwarding);
        assert_eq!(shared.source.queued_samples(), 0);
    }

    #[test]
    fn rc902_htt_bridge_supports_hold_to_talk_mode() {
        for (kind, label) in [("tclRc902n", "TCL RC902N"), ("tclRc902v", "TCL RC902V")] {
            let audio = AudioService::without_workers_rc902(kind, Some("A1:B2:C3:D4:E5:F6".into()));
            assert_eq!(audio.shared.remote_kind.label(), label);
            audio
                .shared
                .update_status(|status| status.bluetooth_connected = true);
            let (tx, rx) = mpsc::channel();
            *audio.shared.rc902v_command_tx.lock().unwrap() = Some(tx.clone());
            let init = audio
                .shared
                .rc902v_session
                .lock()
                .unwrap()
                .begin_negotiation(Instant::now());
            assert_eq!(
                init.tx_commands,
                vec![vec![0x0a, 0x01, 0x00, 0x00, 0x03, 0x03]]
            );

            // Synthetic CAPS_RESP (v1.0, 16k ADPCM, HTT model=0x03, frame_size=160).
            handle_rc902v_control_packet(
                &audio.shared,
                &[0x0b, 0x01, 0x00, 0x02, 0x03, 0x00, 0xa0, 0x01, 0x00],
                &tx,
                true,
            );
            assert_eq!(audio.status_with_driver(ready_driver()).state, "ready");

            // Stray audio before AUDIO_START must be dropped without starting forwarding.
            handle_rc902v_audio_packet(&audio.shared, &[0x7f; 160], &tx);
            assert!(!audio.status_with_driver(ready_driver()).forwarding);
            assert_eq!(audio.shared.source.queued_samples(), 0);

            // Hold mode: AUDIO_START(reason=0x03) -> PCM -> remote AUDIO_STOP on release.
            audio.handle_voice_key_edge(true);
            handle_rc902v_control_packet(&audio.shared, &[0x04, 0x03, 0x02, 0x05], &tx, true);
            assert!(audio.shared.recording_indicator.is_active());
            handle_rc902v_audio_packet(&audio.shared, &[0x7f; 160], &tx);
            assert_eq!(audio.shared.source.queued_samples(), 320);
            assert!(audio.status_with_driver(ready_driver()).forwarding);

            audio.handle_voice_key_edge(false);
            assert!(rx.try_recv().is_err());
            assert!(audio.shared.recording_indicator.is_active());
            assert!(audio.status_with_driver(ready_driver()).forwarding);
            assert_eq!(audio.shared.source.queued_samples(), 320);
            handle_rc902v_control_packet(&audio.shared, &[0x00, 0x02], &tx, true);
            assert!(!audio.shared.recording_indicator.is_active());
            assert!(!audio.status_with_driver(ready_driver()).forwarding);
            assert_eq!(audio.shared.source.queued_samples(), 0);
        }
    }

    #[test]
    fn parses_ble_addresses_and_backs_off_repeated_voice_errors() {
        assert_eq!(
            super::parse_bluetooth_address(Some("E8:55:40:E1:19:0B")),
            Some(0xe855_40e1_190b)
        );
        assert_eq!(
            super::parse_bluetooth_address(Some("e8-55-40-e1-19-0b")),
            Some(0xe855_40e1_190b)
        );
        assert_eq!(
            super::parse_bluetooth_address(Some("E85540E1190B")),
            Some(0xe855_40e1_190b)
        );
        assert_eq!(super::parse_bluetooth_address(Some("E8:55:40:E1:19")), None);
        assert_eq!(
            super::parse_bluetooth_address(Some("ZZ:55:40:E1:19:0B")),
            None
        );
        assert_eq!(super::parse_bluetooth_address(None), None);

        assert_eq!(super::retry_backoff(0), super::Duration::from_secs(2));
        assert_eq!(super::retry_backoff(1), super::Duration::from_secs(2));
        assert_eq!(super::retry_backoff(2), super::Duration::from_secs(4));
        assert_eq!(super::retry_backoff(3), super::Duration::from_secs(8));
        assert_eq!(super::retry_backoff(4), super::Duration::from_secs(15));
        assert_eq!(super::retry_backoff(5), super::Duration::from_secs(30));
        assert_eq!(super::retry_backoff(20), super::Duration::from_secs(30));
    }
}
