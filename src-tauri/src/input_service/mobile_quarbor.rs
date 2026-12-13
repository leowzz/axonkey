#![cfg_attr(test, allow(dead_code))]
//! Hardware-grade virtual HID output routing for Axonkey Mobile on Windows.
//!
//! Priority order (zero-reinstall first):
//! 1. **In-process shared Quarbor channel**: If `axonkey.exe` already owns a live
//!    `ManagedQuarborChannel` (for example, a paired Xiaomi RC003 / CMIOT A15 remote
//!    whose `QuarborUniversalKeyboardDriver` output device is already online in Windows),
//!    `Axonkey Mobile` routes `KeySend` / `MouseMove` / `ResetInput` directly through
//!    that existing channel with zero driver installation and zero UAC prompts.
//! 2. **Direct Quarbor pipe connection**: If no `ManagedQuarborChannel` is currently
//!    claiming the pipe (e.g., physical remote instance disabled/unbound, or standalone
//!    `ROOT\QUARBORUNIVERSALKEYBOARDOUTPUT\AXONKEYMOBILE` installed on a remote-free PC),
//!    connects directly via `windows_quarbor::Client`.
//! 3. **`SendInput` fallback**: Used transparently whenever no Quarbor Universal Keyboard
//!    driver node is installed on the machine yet.

use super::{
    cursor_delta, remote_actions::HidKey, windows::behavior_hid_chord, windows_quarbor::Client,
    MouseButton, NativeBehavior, WheelDirection,
};
use std::{
    collections::{HashSet, VecDeque},
    io,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{sync_channel, SyncSender},
        Arc, Mutex, MutexGuard, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};

fn lock_or_recover<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) const MOBILE_VHID_INSTANCE_ID: &str =
    r"ROOT\QUARBORUNIVERSALKEYBOARDOUTPUT\AXONKEYMOBILE";

const PUMP_POLL_INTERVAL: Duration = Duration::from_millis(10);
const RECONNECT_BACKOFF: Duration = Duration::from_millis(800);
const HANDSHAKE_BUDGET: Duration = Duration::from_millis(180);
const SHARED_CMD_TIMEOUT: Duration = Duration::from_millis(120);

pub(super) enum SharedOutputCommand {
    KeyEdge {
        keys: Vec<HidKey>,
        down: bool,
    },
    KeyTap {
        keys: Vec<HidKey>,
    },
    MouseMove {
        dx: i32,
        dy: i32,
        wheel: i32,
        pan: i32,
    },
    ResetAll,
}

struct QueuedSharedCommand {
    cmd: SharedOutputCommand,
    reply: SyncSender<bool>,
    cancelled: Arc<AtomicBool>,
}

struct SharedChannelSlot {
    id: u64,
    ready: AtomicBool,
    has_work: AtomicBool,
    wake: tokio::sync::Notify,
    queue: Mutex<VecDeque<QueuedSharedCommand>>,
}

pub(super) struct SharedChannelRegistration {
    slot: Arc<SharedChannelSlot>,
    held_by_mobile: HashSet<HidKey>,
}

static SHARED_CHANNELS: OnceLock<Mutex<Vec<Arc<SharedChannelSlot>>>> = OnceLock::new();
static NEXT_CHANNEL_ID: AtomicU64 = AtomicU64::new(1);

fn shared_channels() -> &'static Mutex<Vec<Arc<SharedChannelSlot>>> {
    SHARED_CHANNELS.get_or_init(|| Mutex::new(Vec::new()))
}

pub(super) fn register_shared_channel() -> SharedChannelRegistration {
    let slot = Arc::new(SharedChannelSlot {
        id: NEXT_CHANNEL_ID.fetch_add(1, Ordering::Relaxed),
        ready: AtomicBool::new(false),
        has_work: AtomicBool::new(false),
        wake: tokio::sync::Notify::new(),
        queue: Mutex::new(VecDeque::new()),
    });
    lock_or_recover(shared_channels()).push(Arc::clone(&slot));
    SharedChannelRegistration {
        slot,
        held_by_mobile: HashSet::new(),
    }
}

impl SharedChannelRegistration {
    pub(super) fn has_pending(&self) -> bool {
        self.slot.has_work.load(Ordering::Acquire)
    }

    pub(super) fn wake_notify(&self) -> &tokio::sync::Notify {
        &self.slot.wake
    }

    pub(super) fn pump(&mut self, reader: &mut Option<Client>) -> Option<io::Error> {
        let is_ready = reader.as_ref().is_some_and(|c| c.ready());
        self.slot.ready.store(is_ready, Ordering::Release);
        if !self.slot.has_work.load(Ordering::Acquire) {
            if !is_ready {
                self.held_by_mobile.clear();
            }
            return None;
        }
        let drained = drain_slot_queue(&self.slot);
        let mut fatal_error: Option<io::Error> = None;
        for item in drained {
            if item.cancelled.swap(true, Ordering::AcqRel) {
                continue;
            }
            if fatal_error.is_some() {
                let _ = item.reply.send(false);
                continue;
            }
            let Some(client) = reader.as_mut().filter(|c| c.ready()) else {
                self.held_by_mobile.clear();
                self.slot.ready.store(false, Ordering::Release);
                let _ = item.reply.send(false);
                continue;
            };
            let outcome = execute_on_shared_client(client, &mut self.held_by_mobile, item.cmd)
                .and_then(|handled| {
                    client.flush_outgoing()?;
                    Ok(handled)
                });
            match outcome {
                Ok(handled) => {
                    let _ = item.reply.send(handled);
                }
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    log::debug!(
                        target: "axonkey::mobile",
                        "Shared Quarbor output backpressured on channel {}, falling back: {err}",
                        self.slot.id
                    );
                    let _ = item.reply.send(false);
                }
                Err(err) => {
                    log::warn!(
                        target: "axonkey::mobile",
                        "Shared Quarbor output failed on channel {}: {err}",
                        self.slot.id
                    );
                    self.held_by_mobile.clear();
                    self.slot.ready.store(false, Ordering::Release);
                    let _ = item.reply.send(false);
                    fatal_error = Some(err);
                }
            }
        }
        fatal_error
    }

    pub(super) fn unregister(&mut self, reader: &mut Option<Client>) {
        self.slot.ready.store(false, Ordering::Release);
        if !self.held_by_mobile.is_empty() {
            if let Some(client) = reader.as_mut().filter(|c| c.ready()) {
                for hid in self.held_by_mobile.drain() {
                    let _ = client.send_key(hid.page, hid.usage, false);
                }
                let _ = client.flush_outgoing();
            } else {
                self.held_by_mobile.clear();
            }
        }
        for item in drain_slot_queue(&self.slot) {
            if !item.cancelled.swap(true, Ordering::AcqRel) {
                let _ = item.reply.send(false);
            }
        }
        lock_or_recover(shared_channels()).retain(|item| item.id != self.slot.id);
    }
}

fn drain_slot_queue(slot: &SharedChannelSlot) -> Vec<QueuedSharedCommand> {
    let mut q = lock_or_recover(&slot.queue);
    let drained: Vec<_> = q.drain(..).collect();
    slot.has_work.store(false, Ordering::Release);
    drained
}

#[cfg(test)]
fn pump_slot_with(
    slot: &SharedChannelSlot,
    held_by_mobile: &mut HashSet<HidKey>,
    is_ready: bool,
    mut execute: impl FnMut(&mut HashSet<HidKey>, SharedOutputCommand) -> io::Result<bool>,
) -> Option<io::Error> {
    slot.ready.store(is_ready, Ordering::Release);
    if !slot.has_work.load(Ordering::Acquire) {
        if !is_ready {
            held_by_mobile.clear();
        }
        return None;
    }
    let drained = drain_slot_queue(slot);
    let mut fatal_error: Option<io::Error> = None;
    for item in drained {
        if item.cancelled.swap(true, Ordering::AcqRel) {
            continue;
        }
        if fatal_error.is_some() || !is_ready {
            if !is_ready {
                held_by_mobile.clear();
                slot.ready.store(false, Ordering::Release);
            }
            let _ = item.reply.send(false);
            continue;
        }
        match execute(held_by_mobile, item.cmd) {
            Ok(handled) => {
                let _ = item.reply.send(handled);
            }
            Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                let _ = item.reply.send(false);
            }
            Err(err) => {
                held_by_mobile.clear();
                slot.ready.store(false, Ordering::Release);
                let _ = item.reply.send(false);
                fatal_error = Some(err);
            }
        }
    }
    fatal_error
}

fn execute_on_shared_client(
    client: &mut Client,
    held_by_mobile: &mut HashSet<HidKey>,
    cmd: SharedOutputCommand,
) -> io::Result<bool> {
    match cmd {
        SharedOutputCommand::KeyEdge { keys, down } => {
            if down {
                if !keys.iter().all(|k| client.supports_key(k.page, k.usage)) {
                    return Ok(false);
                }
                let mut newly_held = Vec::with_capacity(keys.len());
                for hid in keys {
                    if held_by_mobile.contains(&hid) {
                        continue;
                    }
                    match client.send_key(hid.page, hid.usage, true) {
                        Ok(_) => {
                            held_by_mobile.insert(hid);
                            newly_held.push(hid);
                        }
                        Err(err) => {
                            if err.kind() == io::ErrorKind::WouldBlock {
                                for prev in newly_held.into_iter().rev() {
                                    if client.send_key(prev.page, prev.usage, false).is_ok() {
                                        held_by_mobile.remove(&prev);
                                    }
                                }
                            }
                            return Err(err);
                        }
                    }
                }
                Ok(true)
            } else {
                for hid in keys.into_iter().rev() {
                    if held_by_mobile.contains(&hid) {
                        client.send_key(hid.page, hid.usage, false)?;
                        held_by_mobile.remove(&hid);
                    }
                }
                Ok(true)
            }
        }
        SharedOutputCommand::KeyTap { keys } => {
            if keys.is_empty() || !keys.iter().all(|k| client.supports_key(k.page, k.usage)) {
                return Ok(false);
            }
            if keys.len() == 1 {
                client.tap_key(keys[0].page, keys[0].usage)?;
            } else {
                for k in &keys {
                    client.send_key(k.page, k.usage, true)?;
                }
                for k in keys.iter().rev() {
                    client.send_key(k.page, k.usage, false)?;
                }
            }
            Ok(true)
        }
        SharedOutputCommand::MouseMove { dx, dy, wheel, pan } => {
            if !client.supports_mouse_move() {
                return Ok(false);
            }
            send_chunked_mouse_move(client, dx, dy, wheel, pan)?;
            Ok(true)
        }
        SharedOutputCommand::ResetAll => {
            let held: Vec<HidKey> = held_by_mobile.iter().copied().collect();
            for hid in held {
                client.send_key(hid.page, hid.usage, false)?;
                held_by_mobile.remove(&hid);
            }
            Ok(true)
        }
    }
}

pub(crate) fn has_shared_channel_ready() -> bool {
    lock_or_recover(shared_channels())
        .iter()
        .any(|slot| slot.ready.load(Ordering::Acquire))
}

fn dispatch_to_slot_with_timeout(
    slot: &Arc<SharedChannelSlot>,
    cmd: SharedOutputCommand,
    timeout: Duration,
) -> (u64, bool) {
    let id = slot.id;
    let (tx, rx) = sync_channel(1);
    let cancelled = Arc::new(AtomicBool::new(false));
    {
        let mut q = lock_or_recover(&slot.queue);
        q.push_back(QueuedSharedCommand {
            cmd,
            reply: tx,
            cancelled: Arc::clone(&cancelled),
        });
        slot.has_work.store(true, Ordering::Release);
    }
    slot.wake.notify_one();
    match rx.recv_timeout(timeout) {
        Ok(handled) => (id, handled),
        Err(_) => {
            let claimed_by_pump = cancelled.swap(true, Ordering::AcqRel);
            {
                let mut q = lock_or_recover(&slot.queue);
                q.retain(|item| !Arc::ptr_eq(&item.cancelled, &cancelled));
                if q.is_empty() {
                    slot.has_work.store(false, Ordering::Release);
                }
            }
            if claimed_by_pump {
                let handled = rx.recv_timeout(Duration::from_millis(50)).unwrap_or(false);
                (id, handled)
            } else {
                (id, false)
            }
        }
    }
}

fn dispatch_to_shared_channel(
    target_id: Option<u64>,
    cmd: SharedOutputCommand,
) -> Option<(u64, bool)> {
    let slot = {
        let guard = lock_or_recover(shared_channels());
        match target_id {
            Some(id) => guard
                .iter()
                .find(|s| s.id == id && s.ready.load(Ordering::Acquire))
                .cloned(),
            None => guard
                .iter()
                .find(|s| s.ready.load(Ordering::Acquire))
                .cloned(),
        }?
    };
    Some(dispatch_to_slot_with_timeout(
        &slot,
        cmd,
        SHARED_CMD_TIMEOUT,
    ))
}

fn broadcast_reset_to_shared_channels() {
    let ready_slots: Vec<Arc<SharedChannelSlot>> = lock_or_recover(shared_channels())
        .iter()
        .filter(|s| s.ready.load(Ordering::Acquire))
        .cloned()
        .collect();
    for slot in ready_slots {
        let _ =
            dispatch_to_slot_with_timeout(&slot, SharedOutputCommand::ResetAll, SHARED_CMD_TIMEOUT);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum HeldRoute {
    Shared(u64),
    Direct,
}

struct DirectChannelState {
    client: Option<Client>,
    last_connect_attempt: Option<Instant>,
}

impl Default for DirectChannelState {
    fn default() -> Self {
        Self {
            client: None,
            last_connect_attempt: None,
        }
    }
}

struct MobileQuarborHub {
    direct: Mutex<DirectChannelState>,
    held_routes: Mutex<Vec<(HidKey, HeldRoute)>>,
    paused: AtomicBool,
    connect_enabled: AtomicBool,
    direct_connected: AtomicBool,
}

static HUB: OnceLock<MobileQuarborHub> = OnceLock::new();

fn hub() -> &'static MobileQuarborHub {
    HUB.get_or_init(|| {
        let hub = MobileQuarborHub {
            direct: Mutex::new(DirectChannelState::default()),
            held_routes: Mutex::new(Vec::new()),
            paused: AtomicBool::new(false),
            connect_enabled: AtomicBool::new(false),
            direct_connected: AtomicBool::new(false),
        };
        let _ = thread::Builder::new()
            .name("axonkey-mobile-quarbor".into())
            .spawn(pump_worker);
        hub
    })
}

fn pump_worker() {
    loop {
        let h = hub();
        if h.paused.load(Ordering::Acquire) {
            thread::sleep(Duration::from_millis(50));
            continue;
        }
        // If an in-process ManagedQuarborChannel is already serving output, close
        // any idle direct pipe handle so we don't leak a second open pipe.
        if has_shared_channel_ready() {
            release_idle_direct_client(h);
            thread::sleep(Duration::from_millis(120));
            continue;
        }
        let mut sleep_dur = Duration::from_millis(120);
        let should_connect = {
            let mut guard = lock_or_recover(&h.direct);
            if guard.client.is_some() {
                drain_direct_client(&mut guard, &h.direct_connected);
                if guard.client.is_some() {
                    sleep_dur = PUMP_POLL_INTERVAL;
                }
                false
            } else if h.connect_enabled.load(Ordering::Acquire) {
                let can_try = guard
                    .last_connect_attempt
                    .is_none_or(|last| last.elapsed() >= RECONNECT_BACKOFF);
                if can_try {
                    guard.last_connect_attempt = Some(Instant::now());
                    true
                } else {
                    false
                }
            } else {
                false
            }
        };
        if should_connect {
            // Perform SetupAPI enumeration and pipe handshake completely outside
            // `h.direct` lock so key releases and `revoke_session` are never blocked.
            if let Some(client) = connect_direct_unlocked(&h.paused) {
                let mut guard = lock_or_recover(&h.direct);
                if !h.paused.load(Ordering::Acquire)
                    && !has_shared_channel_ready()
                    && guard.client.is_none()
                {
                    guard.client = Some(client);
                    h.direct_connected.store(true, Ordering::Release);
                    sleep_dur = PUMP_POLL_INTERVAL;
                }
            } else {
                h.direct_connected.store(false, Ordering::Release);
                sleep_dur = Duration::from_millis(300);
            }
        }
        thread::sleep(sleep_dur);
    }
}

fn release_idle_direct_client(h: &MobileQuarborHub) {
    let mut guard = lock_or_recover(&h.direct);
    if let Some(client) = guard.client.as_mut().filter(|c| c.ready()) {
        let _ = client.reset_input();
        let _ = client.finish_pending(Duration::from_millis(40));
    }
    if guard.client.is_some() || h.direct_connected.load(Ordering::Acquire) {
        drop_direct_locked(&mut guard, &h.direct_connected);
    }
}

fn drop_direct_locked(state: &mut DirectChannelState, connected_flag: &AtomicBool) {
    state.client = None;
    connected_flag.store(false, Ordering::Release);
}

fn drain_direct_client(state: &mut DirectChannelState, connected_flag: &AtomicBool) {
    for _ in 0..32 {
        let Some(client) = state.client.as_mut() else {
            connected_flag.store(false, Ordering::Release);
            return;
        };
        match client.poll() {
            Ok(Some(_)) => {
                connected_flag.store(client.ready(), Ordering::Release);
            }
            Ok(None) => {
                connected_flag.store(client.ready(), Ordering::Release);
                return;
            }
            Err(err) => {
                log::debug!(
                    target: "axonkey::mobile",
                    "Mobile direct Quarbor pipe disconnected: {err}"
                );
                drop_direct_locked(state, connected_flag);
                return;
            }
        }
    }
}

fn candidate_direct_instance_ids() -> Vec<String> {
    let mut ids = vec![MOBILE_VHID_INSTANCE_ID.to_string()];
    if let Ok(devices) = crate::windows_driver_devices::list_present() {
        for dev in devices {
            if dev.present
                && dev.bound
                && !ids
                    .iter()
                    .any(|existing| existing.eq_ignore_ascii_case(&dev.instance_id))
            {
                ids.push(dev.instance_id);
            }
        }
    }
    ids
}

fn connect_direct_unlocked(paused: &AtomicBool) -> Option<Client> {
    for instance_id in candidate_direct_instance_ids() {
        if paused.load(Ordering::Acquire) || has_shared_channel_ready() {
            return None;
        }
        let Ok(mut client) = Client::connect(&instance_id) else {
            continue;
        };
        let deadline = Instant::now() + HANDSHAKE_BUDGET;
        let mut failed = false;
        while !client.ready() && Instant::now() < deadline {
            if paused.load(Ordering::Acquire) || has_shared_channel_ready() {
                return None;
            }
            match client.poll() {
                Ok(Some(_)) => {
                    if client.ready() {
                        break;
                    }
                }
                Ok(None) => {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    client.wait_readable(remaining.min(Duration::from_millis(10)), None);
                }
                Err(_) => {
                    failed = true;
                    break;
                }
            }
        }
        if !failed && client.ready() {
            let _ = client.reset_input();
            let _ = client.flush_outgoing();
            log::info!(
                target: "axonkey::mobile",
                "Mobile direct Quarbor output ready: {instance_id}"
            );
            return Some(client);
        }
    }
    None
}

fn with_direct_client<R>(f: impl FnOnce(&mut Client) -> io::Result<R>) -> Option<R> {
    let h = hub();
    if h.paused.load(Ordering::Acquire) {
        return None;
    }
    let mut guard = lock_or_recover(&h.direct);
    if guard.client.is_none() {
        return None;
    }
    drain_direct_client(&mut guard, &h.direct_connected);
    let c = guard.client.as_mut().filter(|c| c.ready())?;
    match f(c) {
        Ok(val) => {
            if let Err(err) = c.flush_outgoing() {
                if err.kind() != io::ErrorKind::WouldBlock {
                    log::warn!(
                        target: "axonkey::mobile",
                        "Mobile direct Quarbor flush failed: {err}"
                    );
                    drop_direct_locked(&mut guard, &h.direct_connected);
                }
            }
            Some(val)
        }
        Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
            log::debug!(
                target: "axonkey::mobile",
                "Mobile direct Quarbor backpressured, falling back: {err}"
            );
            None
        }
        Err(err) => {
            log::warn!(
                target: "axonkey::mobile",
                "Mobile direct Quarbor command failed, falling back: {err}"
            );
            drop_direct_locked(&mut guard, &h.direct_connected);
            None
        }
    }
}

pub(crate) fn set_connect_enabled(enabled: bool) {
    let h = hub();
    let prev = h.connect_enabled.swap(enabled, Ordering::AcqRel);
    if enabled && !prev && !h.paused.load(Ordering::Acquire) {
        lock_or_recover(&h.direct).last_connect_attempt = None;
    }
}

pub(crate) fn is_connected() -> bool {
    has_shared_channel_ready() || hub().direct_connected.load(Ordering::Acquire)
}

pub(crate) fn pause() {
    let h = hub();
    h.paused.store(true, Ordering::Release);
    lock_or_recover(&h.held_routes).clear();
    broadcast_reset_to_shared_channels();
    let mut guard = lock_or_recover(&h.direct);
    if let Some(client) = guard.client.as_mut().filter(|c| c.ready()) {
        let _ = client.reset_input();
        let _ = client.finish_pending(Duration::from_millis(40));
    }
    drop_direct_locked(&mut guard, &h.direct_connected);
}

pub(crate) fn resume() {
    let h = hub();
    lock_or_recover(&h.direct).last_connect_attempt = None;
    h.paused.store(false, Ordering::Release);
}

pub(crate) fn reset_all_inputs() {
    let h = hub();
    lock_or_recover(&h.held_routes).clear();
    broadcast_reset_to_shared_channels();
    let _ = with_direct_client(|client| client.reset_input().map(|_| ()));
}

fn mouse_button_hid_key(button: MouseButton) -> Option<HidKey> {
    let usage = match button {
        MouseButton::Left => 1,
        MouseButton::Right => 2,
        MouseButton::Middle => 3,
        MouseButton::Back | MouseButton::Forward => return None,
    };
    Some(HidKey { page: 0x09, usage })
}

fn driver_wheel_steps(direction: WheelDirection) -> (i32, i32) {
    match direction {
        WheelDirection::Up => (1, 0),
        WheelDirection::Down => (-1, 0),
        WheelDirection::Left => (0, -1),
        WheelDirection::Right => (0, 1),
    }
}

fn clamp_motion_steps(value: i32) -> impl Iterator<Item = i32> {
    let mut remaining = value;
    std::iter::from_fn(move || {
        if remaining == 0 {
            return None;
        }
        let step = remaining.clamp(-127, 127);
        remaining -= step;
        Some(step)
    })
}

fn send_chunked_mouse_move(
    client: &mut Client,
    dx: i32,
    dy: i32,
    wheel: i32,
    pan: i32,
) -> std::io::Result<()> {
    let mut xs = clamp_motion_steps(dx);
    let mut ys = clamp_motion_steps(dy);
    let mut ws = clamp_motion_steps(wheel);
    let mut ps = clamp_motion_steps(pan);
    loop {
        let step = (
            xs.next().unwrap_or(0),
            ys.next().unwrap_or(0),
            ws.next().unwrap_or(0),
            ps.next().unwrap_or(0),
        );
        if step == (0, 0, 0, 0) {
            return Ok(());
        }
        client.move_mouse(step.0, step.1, step.2, step.3)?;
    }
}

fn send_chord_edge(chord: Vec<HidKey>, down: bool) -> bool {
    let h = hub();
    if !down {
        let mut matched_routes: Vec<(HeldRoute, Vec<HidKey>)> = Vec::new();
        {
            let mut routes = lock_or_recover(&h.held_routes);
            for k in &chord {
                if let Some(pos) = routes.iter().position(|(hk, _)| hk == k) {
                    let (_, route) = routes.remove(pos);
                    if let Some((_, keys)) = matched_routes.iter_mut().find(|(r, _)| *r == route) {
                        keys.push(*k);
                    } else {
                        matched_routes.push((route, vec![*k]));
                    }
                }
            }
        }
        if matched_routes.is_empty() {
            return false;
        }
        for (route, keys) in matched_routes {
            match route {
                HeldRoute::Shared(chan_id) => {
                    let _ = dispatch_to_shared_channel(
                        Some(chan_id),
                        SharedOutputCommand::KeyEdge { keys, down: false },
                    );
                }
                HeldRoute::Direct => {
                    let _ = with_direct_client(|client| {
                        for hid in keys.iter().rev() {
                            client.send_key(hid.page, hid.usage, false)?;
                        }
                        Ok(())
                    });
                }
            }
        }
        return true;
    }

    // 1. Try existing in-process ManagedQuarborChannel first (zero reinstall!)
    if let Some((chan_id, true)) = dispatch_to_shared_channel(
        None,
        SharedOutputCommand::KeyEdge {
            keys: chord.clone(),
            down: true,
        },
    ) {
        let mut routes = lock_or_recover(&h.held_routes);
        for k in chord {
            if !routes.iter().any(|(hk, _)| *hk == k) {
                routes.push((k, HeldRoute::Shared(chan_id)));
            }
        }
        return true;
    }

    // 2. Try standalone direct Quarbor pipe
    let direct_ok = with_direct_client(|client| {
        if !chord.iter().all(|k| client.supports_key(k.page, k.usage)) {
            return Ok(false);
        }
        let mut pressed: Vec<HidKey> = Vec::with_capacity(chord.len());
        for &hid in &chord {
            if let Err(err) = client.send_key(hid.page, hid.usage, true) {
                if err.kind() == io::ErrorKind::WouldBlock {
                    for prev in pressed.into_iter().rev() {
                        let _ = client.send_key(prev.page, prev.usage, false);
                    }
                }
                return Err(err);
            }
            pressed.push(hid);
        }
        Ok(true)
    })
    .unwrap_or(false);

    if direct_ok {
        let mut routes = lock_or_recover(&h.held_routes);
        for k in chord {
            if !routes.iter().any(|(hk, _)| *hk == k) {
                routes.push((k, HeldRoute::Direct));
            }
        }
    }
    direct_ok
}

pub(super) fn try_key_edge(key: &str, down: bool) -> Result<bool, String> {
    let behavior = NativeBehavior::Key {
        enabled: true,
        key: key.to_owned(),
    };
    let Some(chord) = behavior_hid_chord(&behavior) else {
        return Ok(false);
    };
    Ok(send_chord_edge(chord, down))
}

pub(super) fn try_mouse_button_edge(button: MouseButton, down: bool) -> Result<bool, String> {
    let Some(hid) = mouse_button_hid_key(button) else {
        return Ok(false);
    };
    Ok(send_chord_edge(vec![hid], down))
}

pub(super) fn try_relative_motion(dx: i32, dy: i32) -> bool {
    if dx == 0 && dy == 0 {
        return true;
    }
    if let Some((_, true)) = dispatch_to_shared_channel(
        None,
        SharedOutputCommand::MouseMove {
            dx,
            dy,
            wheel: 0,
            pan: 0,
        },
    ) {
        return true;
    }
    with_direct_client(|client| {
        if !client.supports_mouse_move() {
            return Ok(false);
        }
        send_chunked_mouse_move(client, dx, dy, 0, 0)?;
        Ok(true)
    })
    .unwrap_or(false)
}

fn try_tap_chord(chord: Vec<HidKey>) -> bool {
    if chord.is_empty() {
        return false;
    }
    if let Some((_, true)) = dispatch_to_shared_channel(
        None,
        SharedOutputCommand::KeyTap {
            keys: chord.clone(),
        },
    ) {
        return true;
    }
    with_direct_client(|client| {
        if !chord.iter().all(|k| client.supports_key(k.page, k.usage)) {
            return Ok(false);
        }
        if chord.len() == 1 {
            client.tap_key(chord[0].page, chord[0].usage)?;
        } else {
            for k in &chord {
                client.send_key(k.page, k.usage, true)?;
            }
            for k in chord.iter().rev() {
                client.send_key(k.page, k.usage, false)?;
            }
        }
        Ok(true)
    })
    .unwrap_or(false)
}

pub(super) fn try_execute_behavior(behavior: &NativeBehavior) -> bool {
    match behavior {
        NativeBehavior::Key { .. } | NativeBehavior::Shortcut { .. } => {
            let Some(chord) = behavior_hid_chord(behavior) else {
                return false;
            };
            try_tap_chord(chord)
        }
        NativeBehavior::Mouse { button, .. } => {
            let Some(hid) = mouse_button_hid_key(*button) else {
                return false;
            };
            try_tap_chord(vec![hid])
        }
        NativeBehavior::CursorMove {
            direction,
            distance,
            ..
        } => {
            let (dx, dy) = cursor_delta(*direction, *distance);
            try_relative_motion(dx, dy)
        }
        NativeBehavior::Wheel { direction, .. } => {
            let (wheel, pan) = driver_wheel_steps(*direction);
            if let Some((_, true)) = dispatch_to_shared_channel(
                None,
                SharedOutputCommand::MouseMove {
                    dx: 0,
                    dy: 0,
                    wheel,
                    pan,
                },
            ) {
                return true;
            }
            with_direct_client(|client| {
                if !client.supports_mouse_move() {
                    return Ok(false);
                }
                send_chunked_mouse_move(client, 0, 0, wheel, pan)?;
                Ok(true)
            })
            .unwrap_or(false)
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_doubao_left_and_right_alt_and_shortcuts_to_hid_usages() {
        let alt = behavior_hid_chord(&NativeBehavior::Key {
            enabled: true,
            key: "Alt".into(),
        })
        .expect("Alt HID chord");
        assert_eq!(
            alt,
            vec![HidKey {
                page: 0x07,
                usage: 0xE2
            }]
        );

        let ralt = behavior_hid_chord(&NativeBehavior::Key {
            enabled: true,
            key: "RAlt".into(),
        })
        .expect("RAlt HID chord");
        assert_eq!(
            ralt,
            vec![HidKey {
                page: 0x07,
                usage: 0xE6
            }]
        );
    }

    #[test]
    fn chunks_large_relative_motion_into_hid_i8_range() {
        let pos: Vec<i32> = clamp_motion_steps(300).collect();
        assert_eq!(pos, vec![127, 127, 46]);

        let neg: Vec<i32> = clamp_motion_steps(-260).collect();
        assert_eq!(neg, vec![-127, -127, -6]);
    }

    #[test]
    fn timed_out_shared_command_is_cancelled_and_never_executed_by_late_pump() {
        let slot = Arc::new(SharedChannelSlot {
            id: 42,
            ready: AtomicBool::new(true),
            has_work: AtomicBool::new(false),
            wake: tokio::sync::Notify::new(),
            queue: Mutex::new(VecDeque::new()),
        });
        let (id, handled) = dispatch_to_slot_with_timeout(
            &slot,
            SharedOutputCommand::KeyEdge {
                keys: vec![HidKey {
                    page: 0x07,
                    usage: 0x04,
                }],
                down: true,
            },
            Duration::from_millis(5),
        );
        assert_eq!(id, 42);
        assert!(!handled);
        assert!(lock_or_recover(&slot.queue).is_empty());
        assert!(!slot.has_work.load(Ordering::Acquire));

        // Even if an already-cancelled command stayed in the queue (simulating race
        // between drain and timeout), pump must skip it cleanly.
        let (tx, _rx) = sync_channel(1);
        lock_or_recover(&slot.queue).push_back(QueuedSharedCommand {
            cmd: SharedOutputCommand::KeyEdge {
                keys: vec![HidKey {
                    page: 0x07,
                    usage: 0x04,
                }],
                down: true,
            },
            reply: tx,
            cancelled: Arc::new(AtomicBool::new(true)),
        });
        slot.has_work.store(true, Ordering::Release);
        let mut held = HashSet::new();
        let mut executed = 0usize;
        let err = pump_slot_with(&slot, &mut held, true, |_, _| {
            executed += 1;
            Ok(true)
        });
        assert!(err.is_none());
        assert_eq!(executed, 0);
        assert!(held.is_empty());
    }

    #[test]
    fn shared_channel_would_block_preserves_ready_state_and_held_keys_while_fatal_error_resets() {
        let slot = Arc::new(SharedChannelSlot {
            id: 77,
            ready: AtomicBool::new(true),
            has_work: AtomicBool::new(false),
            wake: tokio::sync::Notify::new(),
            queue: Mutex::new(VecDeque::new()),
        });
        let existing_key = HidKey {
            page: 0x07,
            usage: 0xE2,
        };
        let mut held = HashSet::from([existing_key]);

        // 1. WouldBlock must reply false without clearing `ready` or `held`.
        let (tx1, rx1) = sync_channel(1);
        lock_or_recover(&slot.queue).push_back(QueuedSharedCommand {
            cmd: SharedOutputCommand::MouseMove {
                dx: 10,
                dy: 0,
                wheel: 0,
                pan: 0,
            },
            reply: tx1,
            cancelled: Arc::new(AtomicBool::new(false)),
        });
        slot.has_work.store(true, Ordering::Release);
        let err = pump_slot_with(&slot, &mut held, true, |_, _| {
            Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "Quarbor command queue full",
            ))
        });
        assert!(err.is_none());
        assert_eq!(rx1.try_recv().unwrap(), false);
        assert!(slot.ready.load(Ordering::Acquire));
        assert!(held.contains(&existing_key));

        // 2. Real transport error clears `ready` and `held` and returns Some(err).
        let (tx2, rx2) = sync_channel(1);
        lock_or_recover(&slot.queue).push_back(QueuedSharedCommand {
            cmd: SharedOutputCommand::MouseMove {
                dx: 10,
                dy: 0,
                wheel: 0,
                pan: 0,
            },
            reply: tx2,
            cancelled: Arc::new(AtomicBool::new(false)),
        });
        slot.has_work.store(true, Ordering::Release);
        let fatal = pump_slot_with(&slot, &mut held, true, |_, _| {
            Err(io::Error::new(io::ErrorKind::BrokenPipe, "pipe broken"))
        });
        assert!(fatal.is_some());
        assert_eq!(fatal.unwrap().kind(), io::ErrorKind::BrokenPipe);
        assert_eq!(rx2.try_recv().unwrap(), false);
        assert!(!slot.ready.load(Ordering::Acquire));
        assert!(held.is_empty());
    }
}
