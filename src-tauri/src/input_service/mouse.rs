//! Mouse input is independent of RC003 discovery and the Quarbor Universal driver.
//! Capture callbacks only classify and enqueue; actions run off the hook thread.
use super::{MouseButton, NativeBehavior, NativeSettings, TriggerBehaviors};
use std::sync::{
    atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering},
    mpsc::{self, SyncSender},
    Arc, Mutex, MutexGuard, TryLockError,
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

fn lock_or_recover<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn try_lock_or_recover<T>(mutex: &Mutex<T>) -> Option<MutexGuard<'_, T>> {
    match mutex.try_lock() {
        Ok(guard) => Some(guard),
        Err(TryLockError::Poisoned(poisoned)) => Some(poisoned.into_inner()),
        Err(TryLockError::WouldBlock) => None,
    }
}

#[cfg(windows)]
#[path = "mouse_windows.rs"]
mod platform;
#[cfg(target_os = "macos")]
#[path = "mouse_macos.rs"]
mod platform;

const WHEEL_INPUTS: [[&str; 4]; 3] = [
    [
        "mouse.top.up",
        "mouse.top.down",
        "mouse.top.left",
        "mouse.top.right",
    ],
    [
        "mouse.left.up",
        "mouse.left.down",
        "mouse.left.left",
        "mouse.left.right",
    ],
    [
        "mouse.right.up",
        "mouse.right.down",
        "mouse.right.left",
        "mouse.right.right",
    ],
];
// Keep the existing side-button indexes stable when adding the middle button.
const BUTTONS: [MouseButton; 5] = [
    MouseButton::Left,
    MouseButton::Right,
    MouseButton::Back,
    MouseButton::Forward,
    MouseButton::Middle,
];
const GLOBAL_BUTTON_INPUTS: [&str; 3] = [
    "mouse.global.buttonBack",
    "mouse.global.buttonForward",
    "mouse.global.buttonMiddle",
];
const BUTTON_INPUTS: [[&str; 5]; 3] = [
    [
        "mouse.top.buttonLeft",
        "mouse.top.buttonRight",
        "mouse.top.buttonBack",
        "mouse.top.buttonForward",
        "mouse.top.buttonMiddle",
    ],
    [
        "mouse.left.buttonLeft",
        "mouse.left.buttonRight",
        "mouse.left.buttonBack",
        "mouse.left.buttonForward",
        "mouse.left.buttonMiddle",
    ],
    [
        "mouse.right.buttonLeft",
        "mouse.right.buttonRight",
        "mouse.right.buttonBack",
        "mouse.right.buttonForward",
        "mouse.right.buttonMiddle",
    ],
];
const DOUBLE_CLICK: Duration = Duration::from_millis(350);
const LONG_PRESS: Duration = Duration::from_millis(600);
const LONG_REPEAT_INITIAL: Duration = Duration::from_millis(350);
const LONG_REPEAT_INTERVAL: Duration = Duration::from_millis(100);

// Decode independently of the hook so native message IDs can be tested on
// every host. WM_MBUTTON* and WM_XBUTTON* are distinct Windows messages.
#[cfg(any(windows, test))]
fn windows_button_event(message: usize, mouse_data: u32) -> Option<(usize, bool)> {
    match message {
        0x0201 | 0x0202 => Some((0, message == 0x0201)),
        0x0204 | 0x0205 => Some((1, message == 0x0204)),
        0x0207 | 0x0208 => Some((4, message == 0x0207)),
        0x020B | 0x020C => match (mouse_data >> 16) as u16 {
            1 => Some((2, message == 0x020B)),
            2 => Some((3, message == 0x020B)),
            _ => None,
        },
        _ => None,
    }
}

fn has_actions(actions: &[NativeBehavior]) -> bool {
    actions.iter().any(NativeBehavior::enabled)
}
fn has_triggers(triggers: &TriggerBehaviors) -> bool {
    has_actions(&triggers.click)
        || has_actions(&triggers.double_click)
        || has_actions(&triggers.long_press)
}
fn edge_width(shared: &Shared) -> f64 {
    f64::from(
        shared
            .mouse_edge_width
            .load(Ordering::Acquire)
            .clamp(1, 100),
    )
}

fn normalized_edge_width(value: u16) -> f64 {
    if value == 0 {
        8.0
    } else {
        f64::from(value.clamp(1, 100))
    }
}

struct Configuration {
    settings: NativeSettings,
    revision: u64,
}

struct Job {
    input: &'static str,
    sources: Vec<String>,
    record_usage: bool,
    behaviors: Vec<NativeBehavior>,
    revision: u64,
    repeats: usize,
    repeat_active: Option<Arc<AtomicBool>>,
    trigger_still_down: Option<Arc<AtomicBool>>,
}

impl Job {
    fn is_current(&self, shared: &Shared) -> bool {
        self.repeat_active
            .as_ref()
            .is_none_or(|active| active.load(Ordering::Acquire))
            && current_job(shared, self.revision)
    }
}

struct ScheduledJob {
    wake_at: Instant,
    job: Job,
    repeat_index: usize,
    behavior_index: usize,
}

const MAX_DELAYED_JOBS: usize = 64;

struct Shared {
    configuration: Mutex<Configuration>,
    quick_mode: Mutex<(Option<Instant>, super::quick_mode::QuickMode)>,
    stop: AtomicBool,
    ready: AtomicBool,
    active: AtomicBool,
    enabled: AtomicBool,
    mouse_edge_width: AtomicI32,
    revision: AtomicU64,
    key_hold_ms: AtomicU64,
    sender: SyncSender<Job>,
}

impl Shared {
    fn sync_atomic_projection(&self, config: &Configuration) {
        self.revision.store(config.revision, Ordering::Release);
        self.enabled.store(
            config.settings.enabled && config.settings.mouse_enabled,
            Ordering::Release,
        );
        self.mouse_edge_width.store(
            normalized_edge_width(config.settings.mouse_edge_width) as i32,
            Ordering::Release,
        );
        self.key_hold_ms.store(
            config.settings.mouse_key_hold_ms.min(1000),
            Ordering::Release,
        );
    }
}

fn quick_now_ms(epoch: &mut Option<Instant>, now: Instant) -> u64 {
    let base = *epoch.get_or_insert(now);
    now.checked_duration_since(base)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn immediate_overlay_trigger(
    actions: &[NativeBehavior],
) -> Option<super::quick_mode::OverlayTrigger<'_>> {
    let first = actions.iter().find(|action| action.enabled())?;
    super::quick_mode::find_overlay_trigger(std::slice::from_ref(first))
}

fn resolve_mouse_input(input: &str) -> &'static str {
    for group in WHEEL_INPUTS {
        for candidate in group {
            if candidate == input {
                return candidate;
            }
        }
    }
    for group in BUTTON_INPUTS {
        for candidate in group {
            if candidate == input {
                return candidate;
            }
        }
    }
    for candidate in GLOBAL_BUTTON_INPUTS {
        if candidate == input {
            return candidate;
        }
    }
    "mouse.global.buttonMiddle"
}

fn enter_mouse_quick_overlay(
    shared: &Shared,
    profile_id: &str,
    input: &'static str,
    still_down: bool,
) {
    let profile = {
        let config = lock_or_recover(&shared.configuration);
        config.settings.quick_profiles.get(profile_id).cloned()
    };
    let Some(profile) = profile else {
        log::warn!(
            target: "axonkey::quick_overlay",
            "Quick overlay target profile {:?} not found on source \"mouse\"",
            profile_id
        );
        return;
    };
    let mut guard = lock_or_recover(&shared.quick_mode);
    guard
        .1
        .enter_profile("mouse", "mouse", "系统鼠标", profile, input, still_down);
}

fn enter_mouse_clipboard_overlay(
    shared: &Shared,
    action: super::ClipboardOverlayAction,
    input: &'static str,
    still_down: bool,
) {
    // Sync clipboard history off the hook thread and outside `quick_mode` lock.
    crate::clipboard_history::sync_now();
    let entries = crate::clipboard_history::entries();
    let mut guard = lock_or_recover(&shared.quick_mode);
    let _ = guard.1.enter_clipboard_entries(
        "mouse",
        "mouse",
        "系统鼠标",
        action,
        input,
        still_down,
        &entries,
    );
}

fn enqueue_quick_executions(
    shared: &Shared,
    executions: Vec<super::managed::gesture::Execution>,
    revision: u64,
) {
    for exec in executions {
        enqueue(
            shared,
            exec.behaviors,
            exec.sources,
            resolve_mouse_input(&exec.input),
            revision,
        );
    }
}

fn enqueue_or_enter_quick_mode(
    shared: &Shared,
    actions: Vec<NativeBehavior>,
    sources: Vec<String>,
    input: &'static str,
    revision: u64,
    trigger_still_down: Option<Arc<AtomicBool>>,
) {
    if actions.is_empty() || !current_job(shared, revision) {
        return;
    }
    let _ = shared.sender.try_send(Job {
        input,
        sources,
        record_usage: true,
        behaviors: actions,
        revision,
        repeats: 1,
        repeat_active: None,
        trigger_still_down,
    });
}

fn run_job_step(
    state: &Shared,
    job: Job,
    mut repeat_index: usize,
    mut behavior_index: usize,
    mut execute_behavior: impl FnMut(&NativeBehavior, u64),
) -> Option<ScheduledJob> {
    if repeat_index == 0
        && behavior_index == 0
        && job.record_usage
        && job.is_current(state)
        && job.behaviors.iter().any(|behavior| {
            behavior.enabled() && !matches!(behavior, NativeBehavior::Disabled { .. })
        })
    {
        crate::library_usage::record_trigger(job.input, &job.sources);
    }
    while repeat_index < job.repeats {
        while behavior_index < job.behaviors.len() {
            if !job.is_current(state) {
                return None;
            }
            let behavior = &job.behaviors[behavior_index];
            behavior_index += 1;
            if !behavior.enabled() {
                continue;
            }
            match behavior {
                NativeBehavior::Delay { ms, .. } => {
                    let delay_ms = (*ms).min(300_000);
                    if delay_ms > 0 {
                        return Some(ScheduledJob {
                            wake_at: Instant::now() + Duration::from_millis(delay_ms),
                            job,
                            repeat_index,
                            behavior_index,
                        });
                    }
                }
                NativeBehavior::QuickOverlay { profile_id, .. } => {
                    let still_down = job
                        .trigger_still_down
                        .as_ref()
                        .is_some_and(|flag| flag.load(Ordering::Acquire));
                    enter_mouse_quick_overlay(state, profile_id.trim(), job.input, still_down);
                    return None;
                }
                NativeBehavior::ClipboardOverlay { action, .. } => {
                    let still_down = job
                        .trigger_still_down
                        .as_ref()
                        .is_some_and(|flag| flag.load(Ordering::Acquire));
                    enter_mouse_clipboard_overlay(state, *action, job.input, still_down);
                    return None;
                }
                _ => {
                    let hold_ms = state.key_hold_ms.load(Ordering::Acquire).min(1000);
                    execute_behavior(behavior, hold_ms);
                }
            }
        }
        repeat_index += 1;
        behavior_index = 0;
        if !job.is_current(state) {
            return None;
        }
    }
    None
}

fn action_worker_loop(
    state: Arc<Shared>,
    receiver: mpsc::Receiver<Job>,
    mut execute_behavior: impl FnMut(&NativeBehavior, u64),
) {
    let mut delayed: Vec<ScheduledJob> = Vec::new();
    while !state.stop.load(Ordering::Acquire) {
        let now = Instant::now();
        let mut idx = 0;
        while idx < delayed.len() {
            if !delayed[idx].job.is_current(&state) {
                delayed.swap_remove(idx);
            } else if delayed[idx].wake_at <= now {
                let item = delayed.swap_remove(idx);
                if let Some(next) = run_job_step(
                    &state,
                    item.job,
                    item.repeat_index,
                    item.behavior_index,
                    &mut execute_behavior,
                ) {
                    if delayed.len() < MAX_DELAYED_JOBS {
                        delayed.push(next);
                    }
                }
            } else {
                idx += 1;
            }
        }
        let wait = delayed
            .iter()
            .map(|item| item.wake_at.saturating_duration_since(Instant::now()))
            .min()
            .map_or(Duration::from_millis(50), |d| {
                d.min(Duration::from_millis(50))
            });
        match receiver.recv_timeout(wait) {
            Ok(job) => {
                if let Some(next) = run_job_step(&state, job, 0, 0, &mut execute_behavior) {
                    if delayed.len() < MAX_DELAYED_JOBS {
                        delayed.push(next);
                    } else {
                        log::warn!(
                            target: "axonkey::input",
                            "Mouse delayed job queue full; dropping delayed steps"
                        );
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
}

pub struct MouseService {
    shared: Arc<Shared>,
    workers: Mutex<Vec<JoinHandle<()>>>,
}

impl MouseService {
    pub fn start() -> Self {
        let (sender, receiver) = mpsc::sync_channel::<Job>(32);
        let shared = Arc::new(Shared {
            configuration: Mutex::new(Configuration {
                settings: NativeSettings::default(),
                revision: 0,
            }),
            quick_mode: Mutex::new((None, crate::input_service::quick_mode::QuickMode::default())),
            stop: AtomicBool::new(false),
            ready: AtomicBool::new(false),
            active: AtomicBool::new(false),
            enabled: AtomicBool::new(false),
            mouse_edge_width: AtomicI32::new(8),
            revision: AtomicU64::new(0),
            key_hold_ms: AtomicU64::new(10),
            sender,
        });
        let mut workers = Vec::new();
        #[cfg(windows)]
        {
            let (ready_tx, ready_rx) = mpsc::sync_channel::<bool>(1);
            let state = Arc::clone(&shared);
            match thread::Builder::new()
                .name("Axonkey mouse capture".into())
                .spawn(move || platform::run(state, ready_tx))
            {
                Ok(worker) => {
                    workers.push(worker);
                    let _ = ready_rx.recv_timeout(Duration::from_secs(2));
                }
                Err(error) => log::error!("Cannot start mouse capture: {error}"),
            }
        }
        #[cfg(target_os = "macos")]
        {
            let state = Arc::clone(&shared);
            match thread::Builder::new()
                .name("Axonkey mouse capture".into())
                .spawn(move || platform::run(state))
            {
                Ok(worker) => workers.push(worker),
                Err(error) => log::error!("Cannot start mouse capture: {error}"),
            }
        }
        let state = Arc::clone(&shared);
        if let Ok(worker) = thread::Builder::new()
            .name("Axonkey mouse actions".into())
            .spawn(move || {
                action_worker_loop(state, receiver, |behavior, hold_ms| {
                    #[cfg(any(windows, target_os = "macos"))]
                    platform::execute(behavior, hold_ms);
                    #[cfg(not(any(windows, target_os = "macos")))]
                    let _ = (behavior, hold_ms);
                });
            })
        {
            workers.push(worker);
        }
        Self {
            shared,
            workers: Mutex::new(workers),
        }
    }

    pub fn update_settings(&self, settings: &NativeSettings) -> Result<(), String> {
        let mut configuration = lock_or_recover(&self.shared.configuration);
        if configuration.settings.mouse_settings_changed(settings) {
            configuration.revision = configuration.revision.wrapping_add(1);
            lock_or_recover(&self.shared.quick_mode).1.reset();
        }
        configuration.settings = settings.clone();
        self.shared.sync_atomic_projection(&configuration);
        let active = settings.enabled
            && settings.mouse_enabled
            && (WHEEL_INPUTS.iter().flatten().any(|id| {
                settings
                    .behaviors
                    .get(*id)
                    .is_some_and(|t| has_actions(&t.click))
            }) || BUTTON_INPUTS
                .iter()
                .flatten()
                .any(|id| settings.behaviors.get(*id).is_some_and(has_triggers))
                || GLOBAL_BUTTON_INPUTS
                    .iter()
                    .any(|id| settings.behaviors.get(*id).is_some_and(has_triggers)));
        self.shared.active.store(active, Ordering::Release);
        drop(configuration);
        if active && !self.shared.ready.load(Ordering::Acquire) {
            return Err("鼠标监听尚未就绪；macOS 请检查输入监控与辅助功能权限，然后重试".into());
        }
        Ok(())
    }

    pub fn shutdown(&self) {
        self.shared.stop.store(true, Ordering::Release);
        let workers: Vec<JoinHandle<()>> = lock_or_recover(&self.workers).drain(..).collect();
        for worker in workers {
            let _ = worker.join();
        }
    }
}

impl Drop for MouseService {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn current_job(shared: &Shared, revision: u64) -> bool {
    !shared.stop.load(Ordering::Acquire)
        && shared.enabled.load(Ordering::Acquire)
        && shared.revision.load(Ordering::Acquire) == revision
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Edge {
    Top,
    Left,
    Right,
}
impl Edge {
    fn scope(self) -> usize {
        match self {
            Self::Top => 0,
            Self::Left => 1,
            Self::Right => 2,
        }
    }
}

/// Screen bounds, not the work area; corners consistently belong to the top.
fn screen_edge(
    x: f64,
    y: f64,
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
    width: f64,
) -> Option<Edge> {
    if !(x >= left && x < right && y >= top && y < bottom) {
        return None;
    }
    if y < top + width {
        Some(Edge::Top)
    } else if x < left + width {
        Some(Edge::Left)
    } else if x >= right - width {
        Some(Edge::Right)
    } else {
        None
    }
}

const SCROLL_REMAINDER_TIMEOUT: Duration = Duration::from_millis(500);

#[derive(Default)]
struct ScrollAccumulator {
    edge: Option<Edge>,
    key: Option<(&'static str, u64)>,
    remainder: f64,
    last_scroll: Option<Instant>,
    // Shared by opposite directions; retained when moving between screen edges.
    last_trigger: [Option<(u64, Instant)>; 2],
}

impl ScrollAccumulator {
    fn enter(&mut self, edge: Option<Edge>) {
        if self.edge != edge {
            self.reset();
            self.edge = edge;
        }
    }

    fn reset(&mut self) {
        self.key = None;
        self.remainder = 0.0;
        self.last_scroll = None;
    }

    fn prepare_remainder(&mut self, key: (&'static str, u64), now: Instant) {
        let expired = self
            .last_scroll
            .is_some_and(|last| now.saturating_duration_since(last) >= SCROLL_REMAINDER_TIMEOUT);
        if self.key != Some(key) || expired {
            self.remainder = 0.0;
            self.key = Some(key);
        }
        self.last_scroll = Some(now);
    }

    /// True only when an enabled mapping owns this input. Disabled actions count
    /// as mappings, while an empty list / all paused steps preserve native scroll.
    fn scroll(&mut self, shared: &Shared, direction: usize, amount: f64) -> bool {
        self.scroll_at(shared, direction, amount, Instant::now())
    }

    fn scroll_at(&mut self, shared: &Shared, direction: usize, amount: f64, now: Instant) -> bool {
        if !amount.is_finite() || amount <= 0.0 || direction >= 4 {
            return false;
        }
        let Some(config) = try_lock_or_recover(&shared.configuration) else {
            return false;
        };
        if !config.settings.enabled || !config.settings.mouse_enabled {
            self.reset();
            return false;
        }
        // Wheel mapping is edge-only. Ignore leftover global wheel rules.
        let Some(edge) = self.edge else {
            self.reset();
            return false;
        };
        let id = WHEEL_INPUTS[edge.scope()][direction];
        let sensitivity = match config.settings.mouse_scroll_sensitivity {
            0 => 100,
            value => value.clamp(25, 400),
        };
        let scaled_amount = if config.settings.mouse_ignore_scroll_acceleration {
            1.0
        } else {
            amount
        };
        let revision = config.revision;
        if let Some(mut guard) = try_lock_or_recover(&shared.quick_mode) {
            if guard.1.is_active() {
                self.prepare_remainder((id, revision), now);
                let total = self.remainder + scaled_amount * f64::from(sensitivity) / 100.0;
                if total.floor() as usize == 0 {
                    self.remainder = total;
                    return true;
                }
                self.reset();
                let intercept = guard.1.discrete_edge(id);
                drop(guard);
                drop(config);
                if let super::quick_mode::Intercept::Execute(execs) = intercept {
                    enqueue_quick_executions(shared, execs, revision);
                }
                return true;
            }
        }
        let actions = config.settings.behaviors.get(id).map(|item| &item.click);
        let Some(actions) = actions.filter(|a| has_actions(a)) else {
            self.reset();
            return false;
        };
        self.prepare_remainder((id, config.revision), now);
        let axis = direction / 2;
        let interval_ms = if axis == 0 {
            config.settings.mouse_vertical_scroll_interval_ms
        } else {
            config.settings.mouse_horizontal_scroll_interval_ms
        }
        .min(10_000);
        if interval_ms > 0
            && self.last_trigger[axis].is_some_and(|(revision, last)| {
                revision == config.revision
                    && now.saturating_duration_since(last) < Duration::from_millis(interval_ms)
            })
        {
            self.remainder = 0.0;
            self.last_scroll = None;
            return true;
        }
        // Event normalization removes magnitude-based acceleration, not momentum
        // events or OS event coalescing. Sensitivity still scales event counts.
        let total = self.remainder + scaled_amount * f64::from(sensitivity) / 100.0;
        let repeats = total.floor() as usize;
        if repeats == 0 {
            self.remainder = total;
            return true;
        }
        let is_overlay = immediate_overlay_trigger(actions).is_some();
        let job = Job {
            input: id,
            record_usage: true,
            sources: config
                .settings
                .behaviors
                .get(id)
                .map(|item| item.click_sources.clone())
                .unwrap_or_default(),
            behaviors: actions.clone(),
            revision: config.revision,
            repeats: if is_overlay || interval_ms > 0 {
                1
            } else {
                repeats.min(32)
            },
            repeat_active: None,
            trigger_still_down: None,
        };
        if shared.sender.try_send(job).is_ok() {
            self.last_trigger[axis] = Some((config.revision, now));
            self.remainder = if is_overlay || interval_ms > 0 {
                0.0
            } else {
                total.fract()
            };
            if self.remainder == 0.0 {
                self.last_scroll = None;
            }
            true
        } else {
            self.reset();
            false
        }
    }
}

// Button ownership is latched on physical down. A settings change must still
// consume its matching up, but never swallow an up whose down passed through.
#[derive(Default)]
struct ButtonTracker {
    pressed: [Option<Press>; BUTTONS.len()],
    pending: [Option<PendingClick>; BUTTONS.len()],
    quick_owned: [Option<&'static str>; BUTTONS.len()],
    pending_quick_releases: Vec<(&'static str, Instant)>,
}
struct Press {
    input: &'static str,
    triggers: TriggerBehaviors,
    revision: u64,
    started: Instant,
    position: (f64, f64),
    long_fired: bool,
    next_repeat: Option<Instant>,
    repeat_active: Arc<AtomicBool>,
    second: bool,
}
struct PendingClick {
    input: &'static str,
    sources: Vec<String>,
    actions: Vec<NativeBehavior>,
    revision: u64,
    released: Instant,
    position: (f64, f64),
}
fn enqueue(
    shared: &Shared,
    actions: Vec<NativeBehavior>,
    sources: Vec<String>,
    input: &'static str,
    revision: u64,
) {
    if !actions.is_empty() && current_job(shared, revision) {
        let _ = shared.sender.try_send(Job {
            input,
            sources,
            record_usage: true,
            behaviors: actions,
            revision,
            repeats: 1,
            repeat_active: None,
            trigger_still_down: None,
        });
    }
}
fn button_rule(
    config: &Configuration,
    edge: Option<Edge>,
    button: usize,
) -> Option<(&'static str, TriggerBehaviors)> {
    if !config.settings.enabled || !config.settings.mouse_enabled {
        return None;
    }
    // Left/right stay edge-only. Back/forward/middle use an edge rule when
    // present, otherwise inherit their global mapping.
    if button < 2 {
        let edge = edge?;
        let input = BUTTON_INPUTS[edge.scope()].get(button)?;
        let triggers = config.settings.behaviors.get(*input)?;
        return has_triggers(triggers).then(|| (*input, triggers.clone()));
    }
    if let Some(edge) = edge {
        if let Some(input) = BUTTON_INPUTS[edge.scope()].get(button) {
            if let Some(triggers) = config
                .settings
                .behaviors
                .get(*input)
                .filter(|item| has_triggers(item))
            {
                return Some((*input, triggers.clone()));
            }
        }
    }
    let input = GLOBAL_BUTTON_INPUTS.get(button.checked_sub(2)?)?;
    let triggers = config.settings.behaviors.get(*input)?;
    has_triggers(triggers).then(|| (*input, triggers.clone()))
}
fn quick_mouse_button_input(
    mode: &super::quick_mode::QuickMode,
    edge: Option<Edge>,
    button: usize,
) -> Option<&'static str> {
    if button < 2 {
        let edge = edge?;
        return BUTTON_INPUTS[edge.scope()].get(button).copied();
    }
    if let Some(edge) = edge {
        if let Some(&edge_input) = BUTTON_INPUTS[edge.scope()].get(button) {
            if mode.prefers_input(edge_input) {
                return Some(edge_input);
            }
        }
    }
    GLOBAL_BUTTON_INPUTS.get(button.checked_sub(2)?).copied()
}

impl ButtonTracker {
    #[cfg(windows)]
    fn has_active_button(&self, button: usize) -> bool {
        button < BUTTONS.len()
            && (self.pressed[button].is_some()
                || self.quick_owned[button].is_some()
                || self.pending[button].is_some())
    }

    fn flush_pending_quick_releases(&mut self, shared: &Shared) {
        if self.pending_quick_releases.is_empty() {
            return;
        }
        let Some(mut guard) = try_lock_or_recover(&shared.quick_mode) else {
            return;
        };
        let active_revision = shared
            .enabled
            .load(Ordering::Acquire)
            .then(|| shared.revision.load(Ordering::Acquire));
        let mut all_execs = Vec::new();
        for (input, at) in self.pending_quick_releases.drain(..) {
            let now_ms = quick_now_ms(&mut guard.0, at);
            if let super::quick_mode::Intercept::Execute(execs) = guard.1.edge(input, false, now_ms)
            {
                all_execs.extend(execs);
            }
        }
        drop(guard);
        if let Some(revision) = active_revision {
            enqueue_quick_executions(shared, all_execs, revision);
        }
    }

    fn tick(&mut self, shared: &Shared, now: Instant) {
        self.flush_pending_quick_releases(shared);
        let active_revision = shared
            .enabled
            .load(Ordering::Acquire)
            .then(|| shared.revision.load(Ordering::Acquire));
        if let Some(revision) = active_revision {
            let quick_execs = try_lock_or_recover(&shared.quick_mode).and_then(|mut guard| {
                let now_ms = quick_now_ms(&mut guard.0, now);
                guard.1.tick(now_ms)
            });
            if let Some(execs) = quick_execs {
                enqueue_quick_executions(shared, execs, revision);
            }
        }
        for index in 0..BUTTONS.len() {
            if let Some(press) = self.pressed[index].as_mut() {
                if !current_job(shared, press.revision) {
                    press.repeat_active.store(false, Ordering::Release);
                    press.next_repeat = None;
                } else if !press.long_fired
                    && has_actions(&press.triggers.long_press)
                    && now.duration_since(press.started) >= LONG_PRESS
                {
                    press.long_fired = true;
                    if immediate_overlay_trigger(&press.triggers.long_press).is_some() {
                        enqueue_or_enter_quick_mode(
                            shared,
                            press.triggers.long_press.clone(),
                            press.triggers.long_press_sources.clone(),
                            press.input,
                            press.revision,
                            Some(Arc::clone(&press.repeat_active)),
                        );
                        press.next_repeat = None;
                    } else {
                        enqueue(
                            shared,
                            press.triggers.long_press.clone(),
                            press.triggers.long_press_sources.clone(),
                            press.input,
                            press.revision,
                        );
                        press.next_repeat = Some(now + LONG_REPEAT_INITIAL);
                    }
                } else if press.next_repeat.is_some_and(|due| now >= due) {
                    let _ = shared.sender.try_send(Job {
                        input: press.input,
                        sources: Vec::new(),
                        record_usage: false,
                        behaviors: press.triggers.long_press.clone(),
                        revision: press.revision,
                        repeats: 1,
                        repeat_active: Some(Arc::clone(&press.repeat_active)),
                        trigger_still_down: None,
                    });
                    press.next_repeat = Some(now + LONG_REPEAT_INTERVAL);
                }
            }
            if self.pending[index].as_ref().is_some_and(|p| {
                !current_job(shared, p.revision) || now.duration_since(p.released) >= DOUBLE_CLICK
            }) {
                let pending = self.pending[index].take().unwrap();
                enqueue_or_enter_quick_mode(
                    shared,
                    pending.actions,
                    pending.sources,
                    pending.input,
                    pending.revision,
                    None,
                );
            }
        }
    }
    fn event(
        &mut self,
        shared: &Shared,
        button: usize,
        down: bool,
        edge: Option<Edge>,
        position: (f64, f64),
        now: Instant,
    ) -> bool {
        if button >= BUTTONS.len() {
            return false;
        }
        self.tick(shared, now);
        if down {
            if self.quick_owned[button].is_some() || self.pressed[button].is_some() {
                return true;
            }
            let Some(config) = try_lock_or_recover(&shared.configuration) else {
                return false;
            };
            if !config.settings.enabled || !config.settings.mouse_enabled {
                return false;
            }
            let revision = config.revision;
            let base_rule = button_rule(&config, edge, button);
            drop(config);

            if let Some(mut guard) = try_lock_or_recover(&shared.quick_mode) {
                if guard.1.is_active() {
                    let Some(quick_input) = quick_mouse_button_input(&guard.1, edge, button) else {
                        return false;
                    };
                    let now_ms = quick_now_ms(&mut guard.0, now);
                    let intercept = guard.1.edge(quick_input, true, now_ms);
                    drop(guard);
                    match intercept {
                        super::quick_mode::Intercept::PassThrough => {}
                        super::quick_mode::Intercept::Swallow
                        | super::quick_mode::Intercept::Exited => {
                            self.quick_owned[button] = Some(quick_input);
                            return true;
                        }
                        super::quick_mode::Intercept::Execute(execs) => {
                            self.quick_owned[button] = Some(quick_input);
                            enqueue_quick_executions(shared, execs, revision);
                            return true;
                        }
                    }
                }
            }

            let Some((input, triggers)) = base_rule else {
                return false;
            };
            let second = if let Some(pending) = self.pending[button].take() {
                let matches = pending.input == input
                    && pending.revision == revision
                    && (pending.position.0 - position.0).abs() <= 4.0
                    && (pending.position.1 - position.1).abs() <= 4.0;
                if !matches {
                    enqueue_or_enter_quick_mode(
                        shared,
                        pending.actions,
                        pending.sources,
                        pending.input,
                        pending.revision,
                        None,
                    );
                }
                matches
            } else {
                false
            };
            self.pressed[button] = Some(Press {
                input,
                triggers,
                revision,
                started: now,
                position,
                long_fired: false,
                next_repeat: None,
                repeat_active: Arc::new(AtomicBool::new(true)),
                second,
            });
            true
        } else {
            if let Some(quick_input) = self.quick_owned[button].take() {
                let active_revision = shared
                    .enabled
                    .load(Ordering::Acquire)
                    .then(|| shared.revision.load(Ordering::Acquire));
                if let Some(mut guard) = try_lock_or_recover(&shared.quick_mode) {
                    let now_ms = quick_now_ms(&mut guard.0, now);
                    let execs = match guard.1.edge(quick_input, false, now_ms) {
                        super::quick_mode::Intercept::Execute(execs) => Some(execs),
                        _ => None,
                    };
                    drop(guard);
                    if let (Some(execs), Some(revision)) = (execs, active_revision) {
                        enqueue_quick_executions(shared, execs, revision);
                    }
                } else {
                    self.pending_quick_releases.push((quick_input, now));
                }
                return true;
            }
            let Some(press) = self.pressed[button].take() else {
                return false;
            };
            press.repeat_active.store(false, Ordering::Release);
            if press.long_fired {
                if let Some(mut guard) = try_lock_or_recover(&shared.quick_mode) {
                    let now_ms = quick_now_ms(&mut guard.0, now);
                    let _ = guard.1.edge(press.input, false, now_ms);
                } else {
                    self.pending_quick_releases.push((press.input, now));
                }
                return true;
            }
            if !current_job(shared, press.revision) {
                return true;
            }
            if press.second {
                enqueue_or_enter_quick_mode(
                    shared,
                    press.triggers.double_click,
                    press.triggers.double_click_sources,
                    press.input,
                    press.revision,
                    None,
                );
            } else {
                let actions = if has_actions(&press.triggers.click) {
                    press.triggers.click
                } else {
                    vec![NativeBehavior::Mouse {
                        enabled: true,
                        button: BUTTONS[button],
                    }]
                };
                if has_actions(&press.triggers.double_click) {
                    self.pending[button] = Some(PendingClick {
                        input: press.input,
                        sources: press.triggers.click_sources,
                        actions,
                        revision: press.revision,
                        released: now,
                        position: press.position,
                    });
                } else {
                    enqueue_or_enter_quick_mode(
                        shared,
                        actions,
                        press.triggers.click_sources,
                        press.input,
                        press.revision,
                        None,
                    );
                }
            }
            true
        }
    }
}

impl Drop for ButtonTracker {
    fn drop(&mut self) {
        for press in self.pressed.iter().flatten() {
            press.repeat_active.store(false, Ordering::Release);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_middle_and_side_buttons_decode_distinct_down_up_messages() {
        for (down, up, data, button) in [
            (0x0201, 0x0202, 0, 0),
            (0x0204, 0x0205, 0, 1),
            (0x0207, 0x0208, 0, 4),
            (0x020B, 0x020C, 1 << 16, 2),
            (0x020B, 0x020C, 2 << 16, 3),
        ] {
            assert_eq!(windows_button_event(down, data), Some((button, true)));
            assert_eq!(windows_button_event(up, data), Some((button, false)));
        }
        for data in [0, 3 << 16] {
            assert_eq!(windows_button_event(0x020B, data), None);
            assert_eq!(windows_button_event(0x020C, data), None);
        }
        assert_eq!(windows_button_event(0x020A, 120 << 16), None);
    }

    #[test]
    fn middle_mapping_activates_capture_and_latches_global_or_edge_rules() {
        let (shared, receiver) = fixture(serde_json::json!({
            "mouse.global.buttonMiddle": {"click":[{"type":"key","key":"M"}]},
            "mouse.top.buttonMiddle": {"click":[{"type":"key","key":"T"}]},
            "mouse.left.buttonMiddle": {"click":[{"type":"disabled"}]},
            "mouse.right.buttonMiddle": {"click":[{"type":"key","key":"R","enabled":false}]}
        }));
        let service = MouseService {
            shared: Arc::new(shared),
            workers: Mutex::new(Vec::new()),
        };
        service.shared.active.store(false, Ordering::Release);
        let settings = service
            .shared
            .configuration
            .lock()
            .unwrap()
            .settings
            .clone();
        service.update_settings(&settings).unwrap();
        assert!(service.shared.active.load(Ordering::Acquire));
        let mut buttons = ButtonTracker::default();
        let now = Instant::now();
        for (edge, expected) in [
            (None, "M"),
            (Some(Edge::Top), "T"),
            (Some(Edge::Right), "M"),
        ] {
            assert!(buttons.event(&service.shared, 4, true, edge, (50.0, 50.0), now));
            assert!(buttons.event(&service.shared, 4, false, None, (80.0, 80.0), now));
            assert_key(receiver.try_recv().unwrap(), expected);
        }
        assert!(buttons.event(&service.shared, 4, true, Some(Edge::Left), (0.0, 50.0), now));
        assert!(buttons.event(&service.shared, 4, false, None, (50.0, 50.0), now));
        assert!(matches!(
            receiver.try_recv().unwrap().behaviors[0],
            NativeBehavior::Disabled { .. }
        ));
        for button in [2, 3] {
            assert!(!buttons.event(&service.shared, button, true, None, (50.0, 50.0), now));
        }
        let mut settings = settings;
        settings.mouse_enabled = false;
        service.update_settings(&settings).unwrap();
        assert!(!service.shared.active.load(Ordering::Acquire));
        assert!(!buttons.event(&service.shared, 4, true, None, (50.0, 50.0), now));
    }

    #[test]
    fn middle_double_and_long_press_preserve_unmapped_taps_and_cancel_repeats() {
        let (shared, receiver) = fixture(serde_json::json!({
            "mouse.global.buttonMiddle": {
                "doubleClick":[{"type":"key","key":"D"}],
                "longPress":[{"type":"key","key":"L"}]
            }
        }));
        let mut buttons = ButtonTracker::default();
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        assert!(buttons.event(&shared, 4, true, None, (50.0, 50.0), at(0)));
        assert!(buttons.event(&shared, 4, false, None, (50.0, 50.0), at(20)));
        assert!(receiver.try_recv().is_err());
        buttons.tick(&shared, at(370));
        assert!(matches!(
            receiver.try_recv().unwrap().behaviors[0],
            NativeBehavior::Mouse {
                button: MouseButton::Middle,
                ..
            }
        ));
        for (down, ms) in [(true, 500), (false, 520), (true, 650), (false, 670)] {
            assert!(buttons.event(&shared, 4, down, None, (50.0, 50.0), at(ms)));
        }
        assert_key(receiver.try_recv().unwrap(), "D");
        assert!(buttons.event(&shared, 4, true, None, (50.0, 50.0), at(1000)));
        buttons.tick(&shared, at(1600));
        assert_key(receiver.try_recv().unwrap(), "L");
        buttons.tick(&shared, at(1950));
        let repeat = receiver.try_recv().unwrap();
        assert!(!repeat.record_usage);
        assert!(repeat.is_current(&shared));
        assert!(buttons.event(&shared, 4, false, None, (50.0, 50.0), at(1960)));
        assert!(!repeat.is_current(&shared));
        buttons.tick(&shared, at(2500));
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn remote_updates_preserve_queued_mouse_actions_and_own_changes_cancel_them() {
        let (shared, receiver) = fixture(serde_json::json!({
            "mouse.top.up": {"click": [
                {"type": "paste", "text": "first"},
                {"type": "delay", "ms": 5000},
                {"type": "paste", "text": "second"}
            ]},
            "up": {"click": [{"type": "key", "key": "A"}]}
        }));
        let service = MouseService {
            shared: Arc::new(shared),
            workers: Mutex::new(Vec::new()),
        };
        let mut scroll = ScrollAccumulator::default();
        scroll.enter(Some(Edge::Top));
        assert!(scroll.scroll(&service.shared, 0, 1.0));
        let job = receiver.try_recv().unwrap();
        assert_eq!(job.behaviors.len(), 3);

        let mut settings = service
            .shared
            .configuration
            .lock()
            .unwrap()
            .settings
            .clone();
        settings.behaviors.get_mut("up").unwrap().click.clear();
        service.update_settings(&settings).unwrap();
        assert!(job.is_current(&service.shared));
        settings.behaviors.remove("up");
        service.update_settings(&settings).unwrap();
        assert!(job.is_current(&service.shared));
        service.update_settings(&settings).unwrap();
        assert!(job.is_current(&service.shared));

        settings
            .behaviors
            .get_mut("mouse.top.up")
            .unwrap()
            .click
            .clear();
        service.update_settings(&settings).unwrap();
        assert!(!job.is_current(&service.shared));
        assert!(!service.shared.active.load(Ordering::Acquire));
    }

    #[test]
    fn mouse_options_and_global_disable_invalidate_queued_actions() {
        for (key, value) in [
            ("enabled", serde_json::json!(false)),
            ("mouseEnabled", serde_json::json!(false)),
            ("mouseEdgeWidth", serde_json::json!(16)),
            ("mouseKeyHoldMs", serde_json::json!(25)),
            ("mouseHorizontalScrollIntervalMs", serde_json::json!(100)),
            ("mouseVerticalScrollIntervalMs", serde_json::json!(100)),
            ("mouseScrollSensitivity", serde_json::json!(200)),
            ("mouseIgnoreScrollAcceleration", serde_json::json!(true)),
        ] {
            let behaviors = serde_json::json!({
                "mouse.top.up": {"click": [{"type": "key", "key": "A"}]}
            });
            let (shared, receiver) = fixture(behaviors.clone());
            let service = MouseService {
                shared: Arc::new(shared),
                workers: Mutex::new(Vec::new()),
            };
            let mut scroll = ScrollAccumulator::default();
            scroll.enter(Some(Edge::Top));
            assert!(scroll.scroll(&service.shared, 0, 1.0));
            let job = receiver.try_recv().unwrap();
            let mut settings = serde_json::json!({
                "enabled": true,
                "mouseIgnoreScrollAcceleration": false,
                "mouseVerticalScrollIntervalMs": 0,
                "mouseHorizontalScrollIntervalMs": 0,
                "behaviors": behaviors,
            });
            settings[key] = value;

            service
                .update_settings(&serde_json::from_value(settings).unwrap())
                .unwrap();

            assert!(
                !job.is_current(&service.shared),
                "{key} must invalidate old jobs"
            );
            if key == "enabled" || key == "mouseEnabled" {
                assert!(!service.shared.active.load(Ordering::Acquire));
                assert!(!scroll.scroll(&service.shared, 0, 1.0));
            }
        }
    }

    #[test]
    fn configurable_edge_width_applies_to_all_three_edges() {
        for (x, y, edge) in [
            (50.0, 12.0, Edge::Top),
            (12.0, 50.0, Edge::Left),
            (87.0, 50.0, Edge::Right),
        ] {
            assert_eq!(screen_edge(x, y, 0.0, 0.0, 100.0, 100.0, 8.0), None);
            assert_eq!(screen_edge(x, y, 0.0, 0.0, 100.0, 100.0, 16.0), Some(edge));
        }
        assert_eq!(screen_edge(16.0, 16.0, 0.0, 0.0, 100.0, 100.0, 16.0), None);
        assert_eq!(
            screen_edge(84.0, 50.0, 0.0, 0.0, 100.0, 100.0, 16.0),
            Some(Edge::Right)
        );
        assert_eq!(
            screen_edge(2.0, 2.0, 0.0, 0.0, 100.0, 100.0, 16.0),
            Some(Edge::Top)
        );
        assert_eq!(normalized_edge_width(0), 8.0);
        assert_eq!(normalized_edge_width(1), 1.0);
        assert_eq!(normalized_edge_width(200), 100.0);
        let legacy: NativeSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(legacy.mouse_edge_width, 8);
        let saved: NativeSettings = serde_json::from_str(r#"{"mouseEdgeWidth":16}"#).unwrap();
        assert_eq!(saved.mouse_edge_width, 16);
    }

    #[test]
    fn edge_detection_handles_offset_displays_and_excludes_work_area() {
        assert_eq!(
            screen_edge(-100.0, -1079.0, -1920.0, -1080.0, 0.0, 0.0, 8.0),
            Some(Edge::Top)
        );
        assert_eq!(
            screen_edge(-100.0, -1072.0, -1920.0, -1080.0, 0.0, 0.0, 8.0),
            None
        );
        assert_eq!(
            screen_edge(0.0, -1080.0, -1920.0, -1080.0, 0.0, 0.0, 8.0),
            None
        );
        assert_eq!(screen_edge(10.0, 30.0, 0.0, 0.0, 1920.0, 1080.0, 8.0), None);
        assert_eq!(
            screen_edge(-1919.0, -500.0, -1920.0, -1080.0, 0.0, 0.0, 8.0),
            Some(Edge::Left)
        );
        assert_eq!(
            screen_edge(-1.0, -500.0, -1920.0, -1080.0, 0.0, 0.0, 8.0),
            Some(Edge::Right)
        );
        assert_eq!(
            screen_edge(-1919.0, -1080.0, -1920.0, -1080.0, 0.0, 0.0, 8.0),
            Some(Edge::Top)
        );
    }

    #[test]
    fn mappings_pass_through_accumulate_cancel_and_do_not_cross_devices() {
        let (sender, receiver) = mpsc::sync_channel(1);
        let settings: NativeSettings =
            serde_json::from_value(serde_json::json!({"enabled":true,"mouseIgnoreScrollAcceleration":false,"mouseVerticalScrollIntervalMs":0,"mouseHorizontalScrollIntervalMs":0,"behaviors":{
                "mouse.top.up":{"click":[{"type":"key","key":"A"}]},
                "mouse.top.down":{"click":[{"type":"disabled"}]},
                "mouse.top.left":{"click":[{"type":"key","key":"B","enabled":false}]},
                "voice":{"click":[{"type":"key","key":"RAlt"}]}
            }}))
            .unwrap();
        let shared = Shared {
            configuration: Mutex::new(Configuration {
                settings,
                revision: 1,
            }),
            quick_mode: Mutex::new((None, crate::input_service::quick_mode::QuickMode::default())),
            stop: AtomicBool::new(false),
            ready: AtomicBool::new(true),
            active: AtomicBool::new(true),
            enabled: AtomicBool::new(true),
            mouse_edge_width: AtomicI32::new(8),
            revision: AtomicU64::new(1),
            key_hold_ms: AtomicU64::new(10),
            sender,
        };
        let mut scroll = ScrollAccumulator::default();
        scroll.enter(Some(Edge::Top));
        assert!(!scroll.scroll(&shared, 2, 1.0));
        assert!(!scroll.scroll(&shared, 3, 1.0));
        assert!(scroll.scroll(&shared, 0, 0.5));
        assert!(receiver.try_recv().is_err());
        assert!(scroll.scroll(&shared, 0, 0.5));
        let job = receiver.try_recv().unwrap();
        assert_eq!(job.repeats, 1);
        assert!(matches!(&job.behaviors[0], NativeBehavior::Key { key, .. } if key == "A"));
        assert!(current_job(&shared, job.revision));
        assert!(scroll.scroll(&shared, 1, 1.0));
        assert!(!scroll.scroll(&shared, 0, 1.0)); // full queue preserves input
        {
            let mut config = shared.configuration.lock().unwrap();
            config.revision += 1;
            shared.sync_atomic_projection(&config);
        }
        assert!(!current_job(&shared, job.revision));
        {
            let mut config = shared.configuration.lock().unwrap();
            config.settings.enabled = false;
            shared.sync_atomic_projection(&config);
        }
        assert!(!scroll.scroll(&shared, 0, 1.0));
    }
    #[test]
    fn side_edges_trigger_each_discrete_tick_from_the_first_tick() {
        let (shared, receiver) = fixture(serde_json::json!({
            "mouse.left.up": {"click":[{"type":"key","key":"VolumeUp"}]},
            "mouse.left.down": {"click":[{"type":"key","key":"VolumeDown"}]},
            "mouse.right.up": {"click":[{"type":"key","key":"VolumeUp"}]},
            "mouse.right.down": {"click":[{"type":"key","key":"VolumeDown"}]}
        }));
        let mut scroll = ScrollAccumulator::default();
        for edge in [Edge::Left, Edge::Right] {
            scroll.enter(Some(edge));
            for direction in [0, 1] {
                for _ in 0..4 {
                    assert!(scroll.scroll(&shared, direction, 1.0));
                    assert_eq!(receiver.try_recv().unwrap().repeats, 1);
                    assert!(receiver.try_recv().is_err());
                }
            }
        }
    }

    #[test]
    fn scroll_sensitivity_scales_threshold_and_repeat_count() {
        for (sensitivity, amount, events, repeats) in [
            (100, 0.25, 4, 1),
            (400, 0.25, 1, 1),
            (25, 1.0, 4, 1),
            (200, 1.0, 1, 2),
            (0, 1.0, 1, 1),
            (1, 1.0, 4, 1),
            (1000, 0.25, 1, 1),
        ] {
            let (shared, receiver) = fixture(serde_json::json!({
                "mouse.left.up": {"click":[{"type":"key","key":"VolumeUp"}]}
            }));
            shared
                .configuration
                .lock()
                .unwrap()
                .settings
                .mouse_scroll_sensitivity = sensitivity;
            let mut scroll = ScrollAccumulator::default();
            scroll.enter(Some(Edge::Left));
            for _ in 1..events {
                assert!(scroll.scroll(&shared, 0, amount));
                assert!(receiver.try_recv().is_err());
            }
            assert!(scroll.scroll(&shared, 0, amount));
            assert_eq!(receiver.try_recv().unwrap().repeats, repeats);
            assert!(receiver.try_recv().is_err());
        }
    }

    #[test]
    fn ignoring_acceleration_normalizes_event_amount_and_preserves_sensitivity() {
        for sensitivity in [50, 100, 200] {
            let (shared, receiver) = fixture(serde_json::json!({
                "mouse.left.up": {"click":[{"type":"key","key":"VolumeUp"}]},
                "mouse.left.down": {"click":[{"type":"key","key":"VolumeDown"}]}
            }));
            {
                let mut config = shared.configuration.lock().unwrap();
                config.settings.mouse_ignore_scroll_acceleration = true;
                config.settings.mouse_scroll_sensitivity = sensitivity;
            }
            let mut scroll = ScrollAccumulator::default();
            scroll.enter(Some(Edge::Left));
            for direction in [0, 1] {
                // Same event count despite a rapidly increasing scroll magnitude.
                for (index, amount) in [0.04, 3.7596, 13.9608, 23.6027].into_iter().enumerate() {
                    assert!(scroll.scroll(&shared, direction, amount));
                    if sensitivity == 50 && index % 2 == 0 {
                        assert!(receiver.try_recv().is_err());
                    } else {
                        let job = receiver.try_recv().unwrap();
                        assert_eq!(job.repeats, if sensitivity == 200 { 2 } else { 1 });
                    }
                    assert!(receiver.try_recv().is_err());
                }
            }
            // Invalid or empty input cannot become an action through normalization.
            for amount in [0.0, -1.0, f64::NAN, f64::INFINITY] {
                assert!(!scroll.scroll(&shared, 0, amount));
            }
            assert!(receiver.try_recv().is_err());
            {
                let mut config = shared.configuration.lock().unwrap();
                config.settings.mouse_ignore_scroll_acceleration = false;
                config.settings.mouse_scroll_sensitivity = 100;
                config.revision += 1;
                shared.sync_atomic_projection(&config);
            }
            assert!(scroll.scroll(&shared, 0, 3.0));
            assert_eq!(receiver.try_recv().unwrap().repeats, 3);
        }
    }

    #[test]
    fn wheel_intervals_limit_each_axis_without_queued_repeats() {
        let (shared, receiver) = fixture(serde_json::json!({
            "mouse.top.up": {"click":[{"type":"key","key":"A"}]},
            "mouse.top.down": {"click":[{"type":"key","key":"B"}]},
            "mouse.top.left": {"click":[{"type":"key","key":"C"}]},
            "mouse.top.right": {"click":[{"type":"key","key":"D"}]},
            "mouse.right.up": {"click":[{"type":"key","key":"A"}]},
            "mouse.right.down": {"click":[{"type":"key","key":"B"}]},
            "mouse.right.left": {"click":[{"type":"key","key":"C"}]},
            "mouse.right.right": {"click":[{"type":"key","key":"D"}]}
        }));
        {
            let mut config = shared.configuration.lock().unwrap();
            config.settings.mouse_vertical_scroll_interval_ms = 100;
            config.settings.mouse_horizontal_scroll_interval_ms = 200;
        }
        let start = Instant::now();
        let mut scroll = ScrollAccumulator::default();
        scroll.enter(Some(Edge::Top));
        // Acceleration cannot create a burst of actions inside one interval.
        assert!(scroll.scroll_at(&shared, 0, 20.0, start));
        assert_eq!(receiver.try_recv().unwrap().repeats, 1);
        // Horizontal starts immediately, independently of vertical.
        assert!(scroll.scroll_at(&shared, 2, 20.0, start));
        assert_eq!(receiver.try_recv().unwrap().repeats, 1);
        for ms in [1, 50, 99] {
            // Changing edges and reversing direction cannot bypass the limiter.
            scroll.enter(Some(Edge::Right));
            assert!(scroll.scroll_at(&shared, 1, 100.0, start + Duration::from_millis(ms)));
            assert!(scroll.scroll_at(&shared, 3, 100.0, start + Duration::from_millis(ms)));
            assert!(receiver.try_recv().is_err());
        }
        assert!(scroll.scroll_at(&shared, 1, 1.0, start + Duration::from_millis(100)));
        assert_eq!(receiver.try_recv().unwrap().repeats, 1);
        assert!(scroll.scroll_at(&shared, 3, 1.0, start + Duration::from_millis(199)));
        assert!(receiver.try_recv().is_err());
        assert!(scroll.scroll_at(&shared, 3, 1.0, start + Duration::from_millis(200)));
        assert_eq!(receiver.try_recv().unwrap().repeats, 1);
        // Settings revisions cancel the previous interval; zero restores repeats.
        {
            let mut config = shared.configuration.lock().unwrap();
            config.settings.mouse_vertical_scroll_interval_ms = 0;
            config.revision += 1;
            shared.sync_atomic_projection(&config);
        }
        for _ in 0..2 {
            assert!(scroll.scroll_at(&shared, 0, 3.0, start + Duration::from_millis(201)));
            assert_eq!(receiver.try_recv().unwrap().repeats, 3);
        }
        assert!(scroll.scroll_at(&shared, 2, 1.0, start + Duration::from_millis(201)));
        assert_eq!(receiver.try_recv().unwrap().repeats, 1);
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn wheel_interval_starts_only_after_successful_enqueue() {
        let (mut shared, _) = fixture(serde_json::json!({
            "mouse.top.up": {"click":[{"type":"key","key":"A"}]}
        }));
        shared
            .configuration
            .lock()
            .unwrap()
            .settings
            .mouse_vertical_scroll_interval_ms = 100;
        let (sender, receiver) = mpsc::sync_channel(1);
        shared.sender = sender;
        let mut scroll = ScrollAccumulator::default();
        scroll.enter(Some(Edge::Top));
        let start = Instant::now();
        assert!(scroll.scroll_at(&shared, 0, 0.5, start));
        assert!(receiver.try_recv().is_err());
        assert!(scroll.scroll_at(&shared, 0, 0.5, start + Duration::from_millis(1)));
        // Queue is full at the next eligible event: preserve native input.
        assert!(!scroll.scroll_at(&shared, 0, 1.0, start + Duration::from_millis(101)));
        receiver.try_recv().unwrap();
        assert!(scroll.scroll_at(&shared, 0, 1.0, start + Duration::from_millis(102)));
        assert_eq!(receiver.try_recv().unwrap().repeats, 1);
    }

    fn fixture(behaviors: serde_json::Value) -> (Shared, mpsc::Receiver<Job>) {
        let (sender, receiver) = mpsc::sync_channel(32);
        let settings =
            serde_json::from_value(serde_json::json!({ "enabled": true, "mouseIgnoreScrollAcceleration": false, "mouseVerticalScrollIntervalMs": 0, "mouseHorizontalScrollIntervalMs": 0, "behaviors": behaviors }))
                .unwrap();
        (
            Shared {
                configuration: Mutex::new(Configuration {
                    settings,
                    revision: 1,
                }),
                quick_mode: Mutex::new((
                    None,
                    crate::input_service::quick_mode::QuickMode::default(),
                )),
                stop: AtomicBool::new(false),
                ready: AtomicBool::new(true),
                active: AtomicBool::new(true),
                enabled: AtomicBool::new(true),
                mouse_edge_width: AtomicI32::new(8),
                revision: AtomicU64::new(1),
                key_hold_ms: AtomicU64::new(10),
                sender,
            },
            receiver,
        )
    }
    fn assert_key(job: Job, expected: &str) {
        assert!(matches!(&job.behaviors[0], NativeBehavior::Key { key, .. } if key == expected));
    }
    #[test]
    fn wheel_rules_ignore_legacy_global_and_keep_unmapped_native() {
        let (shared, receiver) = fixture(serde_json::json!({
            "mouse.global.up": {"click":[{"type":"key","key":"G"}]},
            "mouse.global.left": {"click":[{"type":"key","key":"H"}]},
            "mouse.top.up": {"click":[{"type":"key","key":"T"}]},
            "mouse.left.up": {"click":[{"type":"disabled"}]},
            "mouse.right.up": {"click":[{"type":"key","key":"R","enabled":false}]}
        }));
        let mut scroll = ScrollAccumulator::default();
        assert!(!scroll.scroll(&shared, 0, 1.0));
        scroll.enter(Some(Edge::Top));
        assert!(scroll.scroll(&shared, 0, 1.0));
        assert_key(receiver.try_recv().unwrap(), "T");
        scroll.enter(Some(Edge::Left));
        assert!(scroll.scroll(&shared, 0, 1.0));
        assert!(matches!(
            receiver.try_recv().unwrap().behaviors[0],
            NativeBehavior::Disabled { .. }
        ));
        assert!(!scroll.scroll(&shared, 2, 1.0));
        scroll.enter(Some(Edge::Right));
        assert!(!scroll.scroll(&shared, 0, 1.0));
        scroll.enter(None);
        assert!(!scroll.scroll(&shared, 0, 1.0));
        assert!(receiver.try_recv().is_err());
    }
    #[test]
    fn button_clicks_latch_scope_and_keep_left_right_independent() {
        let (shared, receiver) = fixture(serde_json::json!({
            "mouse.global.buttonLeft": {"click":[{"type":"key","key":"G"}]},
            "mouse.top.buttonLeft": {"click":[{"type":"key","key":"T"}]},
            "mouse.left.buttonRight": {"click":[{"type":"key","key":"R"}]}
        }));
        let mut buttons = ButtonTracker::default();
        let now = Instant::now();
        assert!(buttons.event(&shared, 0, true, Some(Edge::Top), (20.0, 0.0), now));
        assert!(buttons.event(&shared, 1, true, Some(Edge::Left), (20.0, 50.0), now));
        assert!(receiver.try_recv().is_err());
        assert!(buttons.event(&shared, 0, false, None, (20.0, 50.0), now));
        assert_key(receiver.try_recv().unwrap(), "T");
        assert!(buttons.event(&shared, 1, false, Some(Edge::Top), (20.0, 0.0), now));
        assert_key(receiver.try_recv().unwrap(), "R");
    }
    #[test]
    fn side_buttons_use_their_edge_mappings_and_restore_original_clicks() {
        let (shared, receiver) = fixture(serde_json::json!({
            "mouse.top.buttonBack": {"click":[{"type":"key","key":"B"}]},
            "mouse.top.buttonForward": {"click":[{"type":"key","key":"F"}]}
        }));
        let mut buttons = ButtonTracker::default();
        let now = Instant::now();
        assert!(buttons.event(&shared, 2, true, Some(Edge::Top), (20.0, 0.0), now));
        assert!(buttons.event(&shared, 2, false, Some(Edge::Top), (20.0, 0.0), now));
        assert_key(receiver.try_recv().unwrap(), "B");
        assert!(buttons.event(&shared, 3, true, Some(Edge::Top), (20.0, 0.0), now));
        assert!(buttons.event(&shared, 3, false, Some(Edge::Top), (20.0, 0.0), now));
        assert_key(receiver.try_recv().unwrap(), "F");
        assert!(!buttons.event(&shared, 2, true, None, (50.0, 50.0), now));
        assert!(!buttons.event(&shared, 3, true, None, (50.0, 50.0), now));
    }
    #[test]
    fn side_buttons_inherit_global_anywhere_and_prefer_edge_rules() {
        let (shared, receiver) = fixture(serde_json::json!({
            "mouse.global.buttonBack": {"click":[{"type":"key","key":"G"}]},
            "mouse.global.buttonForward": {"click":[{"type":"key","key":"H"}]},
            "mouse.top.buttonBack": {"click":[{"type":"key","key":"T"}]},
            "mouse.left.buttonBack": {"click":[{"type":"disabled"}]},
            "mouse.right.buttonBack": {"click":[{"type":"key","key":"R","enabled":false}]}
        }));
        let mut buttons = ButtonTracker::default();
        let now = Instant::now();
        assert!(buttons.event(&shared, 2, true, None, (50.0, 50.0), now));
        assert!(buttons.event(&shared, 2, false, None, (50.0, 50.0), now));
        assert_key(receiver.try_recv().unwrap(), "G");
        assert!(buttons.event(&shared, 3, true, Some(Edge::Right), (20.0, 50.0), now));
        assert!(buttons.event(&shared, 3, false, Some(Edge::Right), (20.0, 50.0), now));
        assert_key(receiver.try_recv().unwrap(), "H");
        assert!(buttons.event(&shared, 2, true, Some(Edge::Top), (20.0, 0.0), now));
        assert!(buttons.event(&shared, 2, false, Some(Edge::Top), (20.0, 0.0), now));
        assert_key(receiver.try_recv().unwrap(), "T");
        assert!(buttons.event(&shared, 2, true, Some(Edge::Left), (0.0, 50.0), now));
        assert!(buttons.event(&shared, 2, false, Some(Edge::Left), (0.0, 50.0), now));
        assert!(matches!(
            receiver.try_recv().unwrap().behaviors[0],
            NativeBehavior::Disabled { .. }
        ));
        assert!(buttons.event(&shared, 2, true, Some(Edge::Right), (90.0, 50.0), now));
        assert!(buttons.event(&shared, 2, false, Some(Edge::Right), (90.0, 50.0), now));
        assert_key(receiver.try_recv().unwrap(), "G");
    }
    #[test]
    fn double_click_suppresses_singles_and_long_press_suppresses_single_on_release() {
        let (shared, receiver) = fixture(serde_json::json!({
            "mouse.top.buttonLeft": {
                "click":[{"type":"key","key":"C"}],
                "doubleClick":[{"type":"key","key":"D"}],
                "longPress":[{"type":"key","key":"L"}]
            }
        }));
        let mut buttons = ButtonTracker::default();
        let start = Instant::now();
        let mut event = |down, ms| {
            buttons.event(
                &shared,
                0,
                down,
                Some(Edge::Top),
                (50.0, 50.0),
                start + Duration::from_millis(ms),
            )
        };
        assert!(event(true, 0));
        assert!(event(false, 30));
        assert!(receiver.try_recv().is_err());
        assert!(event(true, 200));
        assert!(event(false, 400));
        assert_key(receiver.try_recv().unwrap(), "D");
        buttons.tick(&shared, start + Duration::from_millis(1000));
        assert!(receiver.try_recv().is_err());
        assert!(buttons.event(
            &shared,
            0,
            true,
            Some(Edge::Top),
            (50.0, 50.0),
            start + Duration::from_millis(1100)
        ));
        buttons.tick(&shared, start + Duration::from_millis(1699));
        assert!(receiver.try_recv().is_err());
        buttons.tick(&shared, start + Duration::from_millis(1700));
        assert_key(receiver.try_recv().unwrap(), "L");
        buttons.tick(&shared, start + Duration::from_millis(1800));
        assert!(buttons.event(
            &shared,
            0,
            false,
            Some(Edge::Top),
            (50.0, 50.0),
            start + Duration::from_millis(1900)
        ));
        assert!(receiver.try_recv().is_err());
        assert!(buttons.event(
            &shared,
            0,
            true,
            Some(Edge::Top),
            (50.0, 50.0),
            start + Duration::from_millis(2000)
        ));
        assert!(buttons.event(
            &shared,
            0,
            false,
            Some(Edge::Top),
            (50.0, 50.0),
            start + Duration::from_millis(2050)
        ));
        buttons.tick(&shared, start + Duration::from_millis(2400));
        assert_key(receiver.try_recv().unwrap(), "C");
    }

    #[test]
    fn long_press_repeats_after_pause_and_release_cancels_queued_repeats() {
        let (shared, receiver) = fixture(serde_json::json!({
            "mouse.top.buttonLeft": {
                "click":[{"type":"key","key":"C"}],
                "longPress":[{"type":"key","key":"L"}]
            }
        }));
        let mut buttons = ButtonTracker::default();
        let start = Instant::now();
        assert!(buttons.event(&shared, 0, true, Some(Edge::Top), (50.0, 0.0), start));
        buttons.tick(&shared, start + Duration::from_millis(599));
        assert!(receiver.try_recv().is_err());
        buttons.tick(&shared, start + Duration::from_millis(600));
        let initial = receiver.try_recv().unwrap();
        assert!(initial.record_usage);
        assert_key(initial, "L");
        buttons.tick(&shared, start + Duration::from_millis(949));
        assert!(receiver.try_recv().is_err());
        buttons.tick(&shared, start + Duration::from_millis(950));
        let repeat = receiver.try_recv().unwrap();
        assert!(repeat.is_current(&shared));
        buttons.tick(&shared, start + Duration::from_millis(1049));
        assert!(receiver.try_recv().is_err());
        buttons.tick(&shared, start + Duration::from_millis(1050));
        assert_key(receiver.try_recv().unwrap(), "L");
        assert!(buttons.event(
            &shared,
            0,
            false,
            None,
            (50.0, 50.0),
            start + Duration::from_millis(1051),
        ));
        assert!(!repeat.is_current(&shared));
        buttons.tick(&shared, start + Duration::from_secs(2));
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn side_button_long_repeats_cancel_on_configuration_disable_shutdown_or_capture_end() {
        for cancellation in ["configuration", "disable", "shutdown", "capture_end"] {
            let (shared, receiver) = fixture(serde_json::json!({
                "mouse.global.buttonBack": {"longPress":[{"type":"key","key":"L"}]}
            }));
            let mut buttons = ButtonTracker::default();
            let start = Instant::now();
            assert!(buttons.event(&shared, 2, true, None, (50.0, 50.0), start));
            buttons.tick(&shared, start + Duration::from_millis(600));
            assert_key(receiver.try_recv().unwrap(), "L");
            buttons.tick(&shared, start + Duration::from_millis(950));
            let repeat = receiver.try_recv().unwrap();
            assert!(repeat.is_current(&shared));
            match cancellation {
                "configuration" => {
                    let mut config = shared.configuration.lock().unwrap();
                    config.revision += 1;
                    shared.sync_atomic_projection(&config);
                }
                "disable" => {
                    let mut config = shared.configuration.lock().unwrap();
                    config.settings.mouse_enabled = false;
                    shared.sync_atomic_projection(&config);
                }
                "shutdown" => shared.stop.store(true, Ordering::Release),
                _ => (),
            }
            if cancellation == "capture_end" {
                drop(buttons);
            } else {
                buttons.tick(&shared, start + Duration::from_secs(2));
                assert!(buttons.event(
                    &shared,
                    2,
                    false,
                    None,
                    (50.0, 50.0),
                    start + Duration::from_secs(2)
                ));
            }
            assert!(!repeat.is_current(&shared), "{cancellation}");
            assert!(receiver.try_recv().is_err(), "{cancellation}");
        }
    }
    #[test]
    fn edge_button_rules_ignore_global_triggers_and_restore_unmapped_taps() {
        let (shared, receiver) = fixture(serde_json::json!({
            "mouse.global.buttonLeft": {"doubleClick":[{"type":"key","key":"D"}]},
            "mouse.top.buttonLeft": {"longPress":[{"type":"key","key":"L"}]}
        }));
        let (_, rule) =
            button_rule(&shared.configuration.lock().unwrap(), Some(Edge::Top), 0).unwrap();
        assert!(!has_actions(&rule.double_click));
        assert!(has_actions(&rule.long_press));
        assert!(!has_actions(&rule.click));
        let mut buttons = ButtonTracker::default();
        let start = Instant::now();
        assert!(buttons.event(&shared, 0, true, Some(Edge::Top), (50.0, 0.0), start));
        assert!(buttons.event(&shared, 0, false, Some(Edge::Top), (50.0, 0.0), start));
        assert!(matches!(
            receiver.try_recv().unwrap().behaviors[0],
            NativeBehavior::Mouse {
                button: MouseButton::Left,
                ..
            }
        ));
    }
    #[test]
    fn settings_changes_cancel_jobs_without_orphaning_button_releases() {
        let (shared, receiver) = fixture(serde_json::json!({
            "mouse.top.buttonLeft": {"click":[{"type":"key","key":"C"}],"doubleClick":[{"type":"key","key":"D"}]}
        }));
        let mut buttons = ButtonTracker::default();
        let now = Instant::now();
        {
            let mut config = shared.configuration.lock().unwrap();
            config.settings.enabled = false;
            shared.sync_atomic_projection(&config);
        }
        assert!(!buttons.event(&shared, 0, true, Some(Edge::Top), (50.0, 0.0), now));
        {
            let mut config = shared.configuration.lock().unwrap();
            config.settings.enabled = true;
            shared.sync_atomic_projection(&config);
        }
        assert!(!buttons.event(&shared, 0, false, Some(Edge::Top), (50.0, 0.0), now));
        assert!(buttons.event(&shared, 0, true, Some(Edge::Top), (50.0, 0.0), now));
        {
            let mut config = shared.configuration.lock().unwrap();
            config.revision += 1;
            shared.sync_atomic_projection(&config);
        }
        assert!(buttons.event(&shared, 0, false, Some(Edge::Top), (50.0, 0.0), now));
        assert!(receiver.try_recv().is_err());
        assert!(buttons.event(&shared, 0, true, Some(Edge::Top), (50.0, 0.0), now));
        assert!(buttons.event(&shared, 0, false, Some(Edge::Top), (50.0, 0.0), now));
        {
            let mut config = shared.configuration.lock().unwrap();
            config.settings.enabled = false;
            shared.sync_atomic_projection(&config);
        }
        buttons.tick(&shared, now + DOUBLE_CLICK);
        assert!(receiver.try_recv().is_err());
    }
    #[test]
    fn legacy_global_mouse_buttons_never_capture_anywhere_or_inherit_at_edges() {
        let (shared, receiver) = fixture(serde_json::json!({
            "mouse.global.buttonLeft": {"click":[{"type":"disabled"}], "doubleClick":[{"type":"key","key":"D"}], "longPress":[{"type":"key","key":"L"}]},
            "mouse.global.buttonRight": {"click":[{"type":"key","key":"R"}]},
            "mouse.top.buttonLeft": {"click":[{"type":"key","key":"T"}]}
        }));
        let mut buttons = ButtonTracker::default();
        let now = Instant::now();
        for button in 0..BUTTONS.len() {
            for edge in [None, Some(Edge::Left), Some(Edge::Right)] {
                assert!(!buttons.event(&shared, button, true, edge, (50.0, 50.0), now));
                buttons.tick(&shared, now + LONG_PRESS);
                assert!(!buttons.event(
                    &shared,
                    button,
                    false,
                    edge,
                    (50.0, 50.0),
                    now + LONG_PRESS
                ));
            }
        }
        assert!(receiver.try_recv().is_err());
        assert!(buttons.event(&shared, 0, true, Some(Edge::Top), (50.0, 0.0), now));
        assert!(buttons.event(&shared, 0, false, Some(Edge::Top), (50.0, 0.0), now));
        assert_key(receiver.try_recv().unwrap(), "T");
    }

    #[test]
    fn mouse_quick_mode_enters_exits_on_repeat_trigger_and_executes_independent_profile() {
        let (sender, receiver) = mpsc::sync_channel(32);
        let settings: NativeSettings = serde_json::from_value(serde_json::json!({
            "enabled": true,
            "mouseIgnoreScrollAcceleration": false,
            "mouseVerticalScrollIntervalMs": 0,
            "mouseHorizontalScrollIntervalMs": 0,
            "behaviors": {
                "mouse.global.buttonMiddle": {
                    "click": [{ "type": "quickOverlay", "profileId": "mouse-q1" }]
                }
            },
            "quickProfiles": {
                "mouse-q1": {
                    "id": "mouse-q1",
                    "name": "鼠标提示词",
                    "deviceId": "mouse",
                    "deviceName": "系统鼠标",
                    "behaviors": {
                        "mouse.global.buttonBack": {
                            "click": [{ "type": "paste", "text": "解释这段代码" }]
                        },
                        "mouse.top.up": {
                            "click": [{ "type": "key", "key": "F12" }]
                        }
                    }
                }
            }
        }))
        .unwrap();
        let shared = Shared {
            configuration: Mutex::new(Configuration {
                settings,
                revision: 1,
            }),
            quick_mode: Mutex::new((None, crate::input_service::quick_mode::QuickMode::default())),
            stop: AtomicBool::new(false),
            ready: AtomicBool::new(true),
            active: AtomicBool::new(true),
            enabled: AtomicBool::new(true),
            mouse_edge_width: AtomicI32::new(8),
            revision: AtomicU64::new(1),
            key_hold_ms: AtomicU64::new(10),
            sender,
        };
        let mut buttons = ButtonTracker::default();
        let mut scroll = ScrollAccumulator::default();
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);

        // 1. Click middle button -> enqueues QuickOverlay job off the hook thread; executing it enters Quick Mode.
        assert!(buttons.event(&shared, 4, true, None, (50.0, 50.0), at(0)));
        assert!(buttons.event(&shared, 4, false, None, (50.0, 50.0), at(20)));
        assert!(!shared.quick_mode.lock().unwrap().1.is_active());
        let overlay_job = receiver.try_recv().unwrap();
        assert!(run_job_step(&shared, overlay_job, 0, 0, |_, _| {}).is_none());
        assert!(shared.quick_mode.lock().unwrap().1.is_active());
        assert!(!buttons.event(&shared, 0, true, None, (50.0, 50.0), at(30)));
        assert!(!buttons.event(&shared, 0, false, None, (50.0, 50.0), at(40)));

        // 2. Press middle button again -> exits Quick Mode without executing anything.
        assert!(buttons.event(&shared, 4, true, None, (50.0, 50.0), at(50)));
        assert!(!shared.quick_mode.lock().unwrap().1.is_active());
        assert!(buttons.event(&shared, 4, false, None, (50.0, 50.0), at(70)));
        assert!(receiver.try_recv().is_err());

        // 3. Re-enter Quick Mode, then click unmapped-in-base Side Back -> executes Quick Profile paste & exits.
        assert!(buttons.event(&shared, 4, true, None, (50.0, 50.0), at(100)));
        assert!(buttons.event(&shared, 4, false, None, (50.0, 50.0), at(120)));
        let overlay_job = receiver.try_recv().unwrap();
        assert!(run_job_step(&shared, overlay_job, 0, 0, |_, _| {}).is_none());
        assert!(shared.quick_mode.lock().unwrap().1.is_active());
        assert!(buttons.event(&shared, 2, true, None, (50.0, 50.0), at(150)));
        assert!(buttons.event(&shared, 2, false, None, (50.0, 50.0), at(170)));
        assert!(!shared.quick_mode.lock().unwrap().1.is_active());
        let job = receiver.try_recv().unwrap();
        assert_eq!(
            job.behaviors,
            vec![NativeBehavior::Paste {
                enabled: true,
                text: "解释这段代码".into()
            }]
        );

        // 4. Re-enter Quick Mode, then scroll at Top Edge -> executes Quick Profile wheel action & exits.
        assert!(buttons.event(&shared, 4, true, None, (50.0, 50.0), at(200)));
        assert!(buttons.event(&shared, 4, false, None, (50.0, 50.0), at(220)));
        let overlay_job = receiver.try_recv().unwrap();
        assert!(run_job_step(&shared, overlay_job, 0, 0, |_, _| {}).is_none());
        assert!(shared.quick_mode.lock().unwrap().1.is_active());
        scroll.enter(Some(Edge::Top));
        assert!(scroll.scroll_at(&shared, 0, 1.0, at(250)));
        assert!(!shared.quick_mode.lock().unwrap().1.is_active());
        assert_key(receiver.try_recv().unwrap(), "F12");
    }

    #[test]
    fn mouse_clipboard_list_navigates_with_buttons_and_wheel_then_confirms_or_exits() {
        crate::clipboard_history::set_entries_for_test(vec![
            "剪贴板第一条".into(),
            "剪贴板第二条".into(),
            "剪贴板第三条".into(),
        ]);
        let (sender, receiver) = mpsc::sync_channel(32);
        let settings: NativeSettings = serde_json::from_value(serde_json::json!({
            "enabled": true,
            "mouseIgnoreScrollAcceleration": false,
            "mouseVerticalScrollIntervalMs": 0,
            "mouseHorizontalScrollIntervalMs": 0,
            "behaviors": {
                "mouse.top.buttonRight": {
                    "click": [{ "type": "clipboardOverlay", "action": "paste" }]
                }
            }
        }))
        .unwrap();
        let shared = Shared {
            configuration: Mutex::new(Configuration {
                settings,
                revision: 1,
            }),
            quick_mode: Mutex::new((None, crate::input_service::quick_mode::QuickMode::default())),
            stop: AtomicBool::new(false),
            ready: AtomicBool::new(true),
            active: AtomicBool::new(true),
            enabled: AtomicBool::new(true),
            mouse_edge_width: AtomicI32::new(8),
            revision: AtomicU64::new(1),
            key_hold_ms: AtomicU64::new(10),
            sender,
        };
        let mut buttons = ButtonTracker::default();
        let mut scroll = ScrollAccumulator::default();
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);

        // 1. Trigger via top-right click -> enqueues ClipboardOverlay job off the hook thread.
        assert!(buttons.event(&shared, 1, true, Some(Edge::Top), (50.0, 0.0), at(0)));
        assert!(buttons.event(&shared, 1, false, Some(Edge::Top), (50.0, 0.0), at(20)));
        let overlay_job = receiver.try_recv().unwrap();
        assert!(run_job_step(&shared, overlay_job, 0, 0, |_, _| {}).is_none());
        {
            let mut guard = shared.quick_mode.lock().unwrap();
            assert!(guard.1.is_active());
            assert_eq!(guard.1.active_clipboard_selected(), Some(0));
        }
        assert!(!buttons.event(&shared, 0, true, None, (50.0, 50.0), at(30)));
        assert!(!buttons.event(&shared, 0, false, None, (50.0, 50.0), at(40)));

        // 2. Navigate with Side Back (index -> 1), top-edge Wheel Down (-> 2), top-edge Wheel Up (-> 1).
        assert!(buttons.event(&shared, 2, true, None, (50.0, 50.0), at(50)));
        assert!(buttons.event(&shared, 2, false, None, (50.0, 50.0), at(70)));
        assert_eq!(
            shared
                .quick_mode
                .lock()
                .unwrap()
                .1
                .active_clipboard_selected(),
            Some(1)
        );
        scroll.enter(Some(Edge::Top));
        assert!(scroll.scroll_at(&shared, 1, 1.0, at(90)));
        {
            let mut guard = shared.quick_mode.lock().unwrap();
            assert!(guard.1.is_active());
            assert_eq!(guard.1.active_clipboard_selected(), Some(2));
        }
        assert!(scroll.scroll_at(&shared, 0, 1.0, at(110)));
        assert_eq!(
            shared
                .quick_mode
                .lock()
                .unwrap()
                .1
                .active_clipboard_selected(),
            Some(1)
        );

        // 3. Click Middle button -> executes Paste for selected entry #2 ("剪贴板第二条") and exits.
        assert!(buttons.event(&shared, 4, true, None, (50.0, 50.0), at(130)));
        assert!(buttons.event(&shared, 4, false, None, (50.0, 50.0), at(150)));
        assert!(!shared.quick_mode.lock().unwrap().1.is_active());
        assert_eq!(
            receiver.try_recv().unwrap().behaviors,
            vec![NativeBehavior::Paste {
                enabled: true,
                text: "剪贴板第二条".into()
            }]
        );

        // 4. Switch config to CopyText triggered by Middle button: Side Back/Forward step, repeat Middle exits without executing.
        let copy_settings: NativeSettings = serde_json::from_value(serde_json::json!({
            "enabled": true,
            "mouseIgnoreScrollAcceleration": false,
            "mouseVerticalScrollIntervalMs": 0,
            "mouseHorizontalScrollIntervalMs": 0,
            "behaviors": {
                "mouse.global.buttonMiddle": {
                    "click": [{ "type": "clipboardOverlay", "action": "copyText" }]
                },
                "mouse.top.buttonRight": {
                    "click": [{ "type": "clipboardOverlay", "action": "copyText" }]
                }
            }
        }))
        .unwrap();
        {
            let mut config = shared.configuration.lock().unwrap();
            *config = Configuration {
                settings: copy_settings,
                revision: 2,
            };
            shared.sync_atomic_projection(&config);
        }
        assert!(buttons.event(&shared, 4, true, None, (50.0, 50.0), at(200)));
        assert!(buttons.event(&shared, 4, false, None, (50.0, 50.0), at(220)));
        let overlay_job = receiver.try_recv().unwrap();
        assert!(run_job_step(&shared, overlay_job, 0, 0, |_, _| {}).is_none());
        assert!(buttons.event(&shared, 2, true, None, (50.0, 50.0), at(240)));
        assert!(buttons.event(&shared, 2, false, None, (50.0, 50.0), at(250)));
        assert!(buttons.event(&shared, 3, true, None, (50.0, 50.0), at(260)));
        assert!(buttons.event(&shared, 3, false, None, (50.0, 50.0), at(270)));
        assert_eq!(
            shared
                .quick_mode
                .lock()
                .unwrap()
                .1
                .active_clipboard_selected(),
            Some(0)
        );
        assert!(buttons.event(&shared, 4, true, None, (50.0, 50.0), at(280)));
        assert!(buttons.event(&shared, 4, false, None, (50.0, 50.0), at(290)));
        assert!(!shared.quick_mode.lock().unwrap().1.is_active());
        assert!(receiver.try_recv().is_err());

        // 5. Trigger CopyText via top-right click, confirm with Middle -> executes CopyText(#1).
        assert!(buttons.event(&shared, 1, true, Some(Edge::Top), (50.0, 0.0), at(310)));
        assert!(buttons.event(&shared, 1, false, Some(Edge::Top), (50.0, 0.0), at(320)));
        let overlay_job = receiver.try_recv().unwrap();
        assert!(run_job_step(&shared, overlay_job, 0, 0, |_, _| {}).is_none());
        assert!(buttons.event(&shared, 4, true, None, (50.0, 50.0), at(340)));
        assert!(buttons.event(&shared, 4, false, None, (50.0, 50.0), at(350)));
        assert!(!shared.quick_mode.lock().unwrap().1.is_active());
        assert_eq!(
            receiver.try_recv().unwrap().behaviors,
            vec![NativeBehavior::CopyText {
                enabled: true,
                text: "剪贴板第一条".into(),
                title: None
            }]
        );

        crate::clipboard_history::clear();
    }

    #[test]
    fn stale_scroll_remainder_resets_after_idle_gap_without_edge_leave() {
        let (shared, receiver) = fixture(serde_json::json!({
            "mouse.top.up": {"click":[{"type":"key","key":"A"}]}
        }));
        let mut scroll = ScrollAccumulator::default();
        scroll.enter(Some(Edge::Top));
        let start = Instant::now();
        assert!(scroll.scroll_at(&shared, 0, 0.6, start));
        assert!(receiver.try_recv().is_err());
        assert!(scroll.scroll_at(&shared, 0, 0.5, start + SCROLL_REMAINDER_TIMEOUT));
        assert!(receiver.try_recv().is_err());
        assert!(scroll.scroll_at(
            &shared,
            0,
            0.5,
            start + SCROLL_REMAINDER_TIMEOUT + Duration::from_millis(50)
        ));
        assert_eq!(receiver.try_recv().unwrap().repeats, 1);
    }

    #[test]
    fn quick_mode_release_contended_lock_flushes_on_next_tick() {
        let (sender, receiver) = mpsc::sync_channel(32);
        let settings: NativeSettings = serde_json::from_value(serde_json::json!({
            "enabled": true,
            "behaviors": {
                "mouse.global.buttonMiddle": {
                    "click": [{ "type": "quickOverlay", "profileId": "mouse-q1" }]
                }
            },
            "quickProfiles": {
                "mouse-q1": {
                    "id": "mouse-q1",
                    "name": "鼠标提示词",
                    "deviceId": "mouse",
                    "deviceName": "系统鼠标",
                    "behaviors": {
                        "mouse.global.buttonBack": {
                            "click": [{ "type": "key", "key": "X" }]
                        }
                    }
                }
            }
        }))
        .unwrap();
        let shared = Shared {
            configuration: Mutex::new(Configuration {
                settings,
                revision: 1,
            }),
            quick_mode: Mutex::new((None, crate::input_service::quick_mode::QuickMode::default())),
            stop: AtomicBool::new(false),
            ready: AtomicBool::new(true),
            active: AtomicBool::new(true),
            enabled: AtomicBool::new(true),
            mouse_edge_width: AtomicI32::new(8),
            revision: AtomicU64::new(1),
            key_hold_ms: AtomicU64::new(10),
            sender,
        };
        let mut buttons = ButtonTracker::default();
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);

        // Enter QuickMode via background job step.
        assert!(buttons.event(&shared, 4, true, None, (50.0, 50.0), at(0)));
        assert!(buttons.event(&shared, 4, false, None, (50.0, 50.0), at(10)));
        let overlay_job = receiver.try_recv().unwrap();
        assert!(run_job_step(&shared, overlay_job, 0, 0, |_, _| {}).is_none());
        assert!(shared.quick_mode.lock().unwrap().1.is_active());

        // Press Side Back while QuickMode is active (owned by QuickMode).
        assert!(buttons.event(&shared, 2, true, None, (50.0, 50.0), at(20)));

        // Simulate contention on `quick_mode` mutex during button-up!
        {
            let _held = shared.quick_mode.lock().unwrap();
            assert!(buttons.event(&shared, 2, false, None, (50.0, 50.0), at(40)));
            assert_eq!(buttons.pending_quick_releases.len(), 1);
        }

        // Next tick flushes the queued release and dispatches the QuickMode execution!
        buttons.tick(&shared, at(50));
        assert!(buttons.pending_quick_releases.is_empty());
        assert!(!shared.quick_mode.lock().unwrap().1.is_active());
        assert_key(receiver.try_recv().unwrap(), "X");
    }

    #[test]
    fn action_worker_schedules_delay_non_blockingly_so_later_jobs_run_immediately() {
        let (shared, receiver) = fixture(serde_json::json!({}));
        let shared = Arc::new(shared);
        let executed = Arc::new(Mutex::new(Vec::<String>::new()));
        let recorded = Arc::clone(&executed);
        let worker_shared = Arc::clone(&shared);
        let worker = thread::spawn(move || {
            action_worker_loop(worker_shared, receiver, |behavior, _| {
                if let NativeBehavior::Key { key, .. } = behavior {
                    recorded.lock().unwrap().push(key.clone());
                }
            });
        });

        // Job 1 has a long 60-second delay between A and B.
        shared
            .sender
            .send(Job {
                input: "mouse.top.up",
                sources: Vec::new(),
                record_usage: false,
                behaviors: vec![
                    NativeBehavior::Key {
                        enabled: true,
                        key: "A".into(),
                    },
                    NativeBehavior::Delay {
                        enabled: true,
                        ms: 60_000,
                    },
                    NativeBehavior::Key {
                        enabled: true,
                        key: "B".into(),
                    },
                ],
                revision: 1,
                repeats: 1,
                repeat_active: None,
                trigger_still_down: None,
            })
            .unwrap();

        // Job 2 sends C immediately and must NOT be blocked by Job 1's 60s delay!
        shared
            .sender
            .send(Job {
                input: "mouse.top.down",
                sources: Vec::new(),
                record_usage: false,
                behaviors: vec![NativeBehavior::Key {
                    enabled: true,
                    key: "C".into(),
                }],
                revision: 1,
                repeats: 1,
                repeat_active: None,
                trigger_still_down: None,
            })
            .unwrap();

        let deadline = Instant::now() + Duration::from_secs(1);
        while Instant::now() < deadline {
            if executed.lock().unwrap().as_slice() == ["A", "C"] {
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(*executed.lock().unwrap(), vec!["A", "C"]);

        shared.stop.store(true, Ordering::Release);
        worker.join().unwrap();
    }
}
