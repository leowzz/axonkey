//! Shared remote gestures; each platform supplies its keyboard representation.
use super::{
    MouseButton, NativeBehavior, NativeSettings, RepeatableClick, TriggerBehaviors, WheelDirection,
};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

const DOUBLE_CLICK: Duration = Duration::from_millis(350);
const LONG_PRESS: Duration = Duration::from_millis(600);
pub(super) const VOICE_TAP: Duration = Duration::from_millis(450);
pub(super) const VOICE_GAP: Duration = Duration::from_millis(550);
pub(super) const VOICE_HOLD: Duration = Duration::from_millis(350);
pub(super) const MIN_VOICE_SHORTCUT: Duration = Duration::from_millis(600);

// The physical button still controls audio. Gate only the mapped keyboard chord.
#[derive(Default)]
enum VoiceHoldPhase<T> {
    #[default]
    Idle,
    First(Instant),
    Waiting(Instant),
    Second {
        started: Instant,
        payload: Option<T>,
        active_since: Option<Instant>,
    },
}

pub(super) enum VoiceRelease<T> {
    Ignored,
    Consumed,
    ReleaseNow(T),
}

pub(super) struct VoiceDoubleHold<T> {
    phase: VoiceHoldPhase<T>,
    pending_release: Option<(Instant, T)>,
}

impl<T> Default for VoiceDoubleHold<T> {
    fn default() -> Self {
        Self {
            phase: VoiceHoldPhase::Idle,
            pending_release: None,
        }
    }
}

impl<T> VoiceDoubleHold<T> {
    pub(super) fn is_idle(&self) -> bool {
        matches!(self.phase, VoiceHoldPhase::Idle) && self.pending_release.is_none()
    }

    pub(super) fn press(&mut self, now: Instant, make_payload: impl FnOnce() -> T) {
        use VoiceHoldPhase::*;
        self.phase = match std::mem::take(&mut self.phase) {
            Waiting(end) if now.duration_since(end) <= VOICE_GAP => Second {
                started: now,
                payload: Some(make_payload()),
                active_since: None,
            },
            Idle | Waiting(_) => First(now),
            other => other,
        };
    }

    pub(super) fn release(&mut self, now: Instant) -> VoiceRelease<T> {
        use VoiceHoldPhase::*;
        match std::mem::take(&mut self.phase) {
            First(start) if now.duration_since(start) <= VOICE_TAP => {
                self.phase = Waiting(now);
                VoiceRelease::Consumed
            }
            Second {
                active_since: Some(start),
                payload: Some(payload),
                ..
            } => {
                // An early release can otherwise be interpreted as tap-to-toggle.
                let due = now.max(start + MIN_VOICE_SHORTCUT);
                if due > now {
                    match self.pending_release.replace((due, payload)) {
                        Some((_, previous)) => VoiceRelease::ReleaseNow(previous),
                        None => VoiceRelease::Consumed,
                    }
                } else {
                    VoiceRelease::ReleaseNow(payload)
                }
            }
            First(_) | Second { .. } => VoiceRelease::Consumed,
            phase @ (Idle | Waiting(_)) => {
                self.phase = phase;
                VoiceRelease::Ignored
            }
        }
    }

    pub(super) fn tick(&mut self, now: Instant) -> (Option<T>, Option<&mut T>) {
        let mut release = if self
            .pending_release
            .as_ref()
            .is_some_and(|(due, _)| now >= *due)
        {
            self.pending_release.take().map(|(_, payload)| payload)
        } else {
            None
        };
        let activate = match &mut self.phase {
            VoiceHoldPhase::Second {
                started,
                payload,
                active_since,
            } if active_since.is_none() && now.duration_since(*started) >= VOICE_HOLD => {
                if release.is_none() {
                    release = self.pending_release.take().map(|(_, payload)| payload);
                }
                *active_since = Some(now);
                payload.as_mut()
            }
            _ => None,
        };
        (release, activate)
    }

    pub(super) fn cancel(&mut self) -> Vec<T> {
        let mut released = Vec::new();
        if let Some((_, payload)) = self.pending_release.take() {
            released.push(payload);
        }
        if let VoiceHoldPhase::Second {
            active_since: Some(_),
            payload: Some(payload),
            ..
        } = std::mem::take(&mut self.phase)
        {
            released.push(payload);
        }
        released
    }
}

struct VoiceActionPayload<K> {
    button: &'static str,
    keys: Vec<K>,
    sources: Vec<String>,
}

struct Press<K> {
    started: Instant,
    triggers: TriggerBehaviors,
    second: bool,
    long_fired: bool,
    repeat: Option<RepeatableClick>,
    next_repeat: Instant,
    held: Vec<K>,
}

#[derive(Default)]
struct Button<K> {
    press: Option<Press<K>>,
    pending: Option<(Instant, Vec<NativeBehavior>, Vec<String>)>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub(super) struct HidKey {
    pub page: u16,
    pub usage: u16,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Output<K = HidKey> {
    LibraryTrigger(&'static str, Vec<String>),
    CursorMove(WheelDirection, u32),
    MouseClick(MouseButton),
    Wheel(WheelDirection),
    TypeText(String),
    CopyText(String),
    OpenPath(String),
    Paste(String),
    OpenApp(String),
    OpenWebsite(String),
    RunCommand {
        command: String,
        working_directory: Option<String>,
    },
    HttpRequest {
        method: String,
        url: String,
        headers: Option<std::collections::BTreeMap<String, String>>,
        body: Option<String>,
    },
    Key(K, bool),
    SwitchProfile(super::ProfileDirection, bool),
}

#[derive(Default)]
pub(super) struct RemoteActions<K = HidKey> {
    revision: u64,
    enabled: bool,
    source_id: String,
    device_kind: String,
    device_name: String,
    epoch: Option<Instant>,
    quick_profiles: std::sync::Arc<HashMap<String, super::QuickProfileConfig>>,
    quick_mode: super::quick_mode::QuickMode,
    button_refs: HashMap<String, &'static str>,
    held: HashMap<K, usize>,
    held_order: Vec<K>,
    releases: Vec<Output<K>>,
    buttons: HashMap<&'static str, Button<K>>,
    voice_hold: VoiceDoubleHold<VoiceActionPayload<K>>,
    scheduled: Vec<(Instant, Output<K>)>,
}

pub(super) trait RemoteKey: Copy + Eq + std::hash::Hash + Default {
    fn chord(behavior: &NativeBehavior) -> Option<Vec<Self>>;
    fn original(button: &str) -> Option<Self>;
}

#[cfg(any(windows, test))]
impl RemoteKey for HidKey {
    fn chord(behavior: &NativeBehavior) -> Option<Vec<Self>> {
        super::windows::behavior_hid_chord(behavior)
    }
    fn original(button: &str) -> Option<Self> {
        super::windows::original_key_for_button(button)
    }
}

fn enabled(actions: &[NativeBehavior]) -> bool {
    actions.iter().any(NativeBehavior::enabled)
}

fn is_long_press_repeatable(actions: &[NativeBehavior]) -> bool {
    let mut has_action = false;
    for action in actions.iter().filter(|action| action.enabled()) {
        match action {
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

fn queued_actions<K>(queue: &[(Instant, Output<K>)]) -> usize {
    queue
        .iter()
        .filter(|(_, output)| !matches!(output, Output::LibraryTrigger(..)))
        .count()
}

fn schedule<K: RemoteKey>(
    queue: &mut Vec<(Instant, Output<K>)>,
    actions: &[NativeBehavior],
    sources: Option<&[String]>,
    input: &'static str,
    now: Instant,
) {
    if let Some(sources) = sources.filter(|_| {
        actions
            .iter()
            .any(|action| action.enabled() && !matches!(action, NativeBehavior::Disabled { .. }))
    }) {
        if queued_actions(queue) < 256 {
            queue.push((now, Output::LibraryTrigger(input, sources.to_vec())));
        }
    }
    let mut due = now;
    for action in actions.iter().filter(|action| action.enabled()) {
        if queued_actions(queue) >= 256 {
            break;
        }
        match action {
            NativeBehavior::Delay { ms, .. } => due += Duration::from_millis((*ms).min(300_000)),
            NativeBehavior::CursorMove {
                direction,
                distance,
                ..
            } => {
                queue.push((due, Output::CursorMove(*direction, *distance)));
            }
            NativeBehavior::Mouse { button, .. } => {
                queue.push((due, Output::MouseClick(*button)));
            }
            NativeBehavior::Wheel { direction, .. } => queue.push((due, Output::Wheel(*direction))),
            NativeBehavior::TypeText { text, .. } => {
                queue.push((due, Output::TypeText(text.clone())))
            }
            NativeBehavior::CopyText { text, .. } => {
                queue.push((due, Output::CopyText(text.clone())))
            }
            NativeBehavior::OpenPath { path, .. } => {
                queue.push((due, Output::OpenPath(path.clone())))
            }
            NativeBehavior::Paste { text, .. } => queue.push((due, Output::Paste(text.clone()))),
            NativeBehavior::OpenApp { path, .. } => {
                queue.push((due, Output::OpenApp(path.clone())))
            }
            NativeBehavior::OpenWebsite { url, .. } => {
                queue.push((due, Output::OpenWebsite(url.clone())))
            }
            NativeBehavior::RunCommand {
                command,
                working_directory,
                ..
            } => queue.push((
                due,
                Output::RunCommand {
                    command: command.clone(),
                    working_directory: working_directory.clone(),
                },
            )),
            NativeBehavior::HttpRequest {
                method,
                url,
                headers,
                body,
                ..
            } => queue.push((
                due,
                Output::HttpRequest {
                    method: method.clone(),
                    url: url.clone(),
                    headers: headers.clone(),
                    body: body.clone(),
                },
            )),
            NativeBehavior::Key { .. } | NativeBehavior::Shortcut { .. } => {
                if let Some(keys) = K::chord(action) {
                    if queued_actions(queue) + keys.len() * 2 <= 256 {
                        queue.extend(keys.iter().map(|key| (due, Output::Key(*key, true))));
                        queue.extend(keys.iter().rev().map(|key| (due, Output::Key(*key, false))));
                    }
                }
            }
            NativeBehavior::SwitchProfile {
                direction, wrap, ..
            } => {
                queue.push((due, Output::SwitchProfile(*direction, *wrap)));
            }
            NativeBehavior::QuickOverlay { .. }
            | NativeBehavior::ClipboardOverlay { .. }
            | NativeBehavior::Disabled { .. } => {}
        }
    }
}

enum OwnedOverlayTrigger {
    QuickProfile(String),
    Clipboard(super::ClipboardOverlayAction),
}

fn find_owned_overlay_trigger(actions: &[NativeBehavior]) -> Option<OwnedOverlayTrigger> {
    match super::quick_mode::find_overlay_trigger(actions)? {
        super::quick_mode::OverlayTrigger::QuickProfile(id) => {
            Some(OwnedOverlayTrigger::QuickProfile(id.to_owned()))
        }
        super::quick_mode::OverlayTrigger::Clipboard(action) => {
            Some(OwnedOverlayTrigger::Clipboard(action))
        }
    }
}

fn repeat_output<K>(action: RepeatableClick) -> Output<K> {
    match action {
        RepeatableClick::Wheel(direction) => Output::Wheel(direction),
        RepeatableClick::CursorMove {
            direction,
            distance,
        } => Output::CursorMove(direction, distance),
    }
}

fn schedule_click<K: RemoteKey>(
    queue: &mut Vec<(Instant, Output<K>)>,
    actions: &[NativeBehavior],
    button: &'static str,
    sources: &[String],
    now: Instant,
) {
    if enabled(actions) {
        schedule(queue, actions, Some(sources), button, now);
    } else if queued_actions(queue) + 2 <= 256 {
        // Configuring only double/long press must preserve an ordinary click.
        // An explicitly enabled Disabled action suppresses this fallback.
        if let Some(key) = K::original(button) {
            queue.extend([
                (now, Output::Key(key, true)),
                (now, Output::Key(key, false)),
            ]);
        }
    }
}

impl<K: RemoteKey> RemoteActions<K> {
    pub fn set_source(
        &mut self,
        source_id: impl Into<String>,
        device_kind: impl Into<String>,
        device_name: impl Into<String>,
    ) {
        self.source_id = source_id.into();
        self.device_kind = device_kind.into();
        self.device_name = device_name.into();
    }

    fn elapsed_ms(&mut self, now: Instant) -> u64 {
        let base = *self.epoch.get_or_insert(now);
        now.saturating_duration_since(base).as_millis() as u64
    }

    fn source_meta(&self) -> (&str, &str, &str) {
        let id = if self.source_id.is_empty() {
            "legacy-rc003"
        } else {
            &self.source_id
        };
        let kind = if self.device_kind.is_empty() {
            "rc003"
        } else {
            &self.device_kind
        };
        let name = if self.device_name.is_empty() {
            "遥控器"
        } else {
            &self.device_name
        };
        (id, kind, name)
    }

    fn try_enter_quick_overlay(
        &mut self,
        actions: &[NativeBehavior],
        button: &'static str,
        still_down: bool,
    ) -> bool {
        let Some(trigger) = find_owned_overlay_trigger(actions) else {
            return false;
        };
        let (id, kind, name) = (
            self.source_meta().0.to_owned(),
            self.source_meta().1.to_owned(),
            self.source_meta().2.to_owned(),
        );
        match trigger {
            OwnedOverlayTrigger::QuickProfile(profile_id) => self.quick_mode.enter_with_profiles(
                &id,
                &kind,
                &name,
                &profile_id,
                button,
                still_down,
                &self.quick_profiles,
            ),
            OwnedOverlayTrigger::Clipboard(action) => self
                .quick_mode
                .enter_clipboard(&id, &kind, &name, action, button, still_down),
        }
    }

    fn apply_quick_executions(
        &mut self,
        executions: Vec<super::managed::gesture::Execution>,
        now: Instant,
    ) {
        for exec in executions {
            let button = self
                .button_refs
                .get(&exec.input)
                .copied()
                .unwrap_or("unknown");
            let still_down = self
                .buttons
                .get(button)
                .and_then(|s| s.press.as_ref())
                .is_some();
            if self.try_enter_quick_overlay(&exec.behaviors, button, still_down) {
                continue;
            }
            schedule(
                &mut self.scheduled,
                &exec.behaviors,
                Some(&exec.sources),
                button,
                now,
            );
        }
    }

    pub fn cancel(&mut self) {
        self.quick_mode.reset();
        self.releases.extend(
            self.held_order
                .drain(..)
                .rev()
                .map(|key| Output::Key(key, false)),
        );
        self.held.clear();
        self.buttons.clear();
        let _ = self.voice_hold.cancel();
        self.scheduled.clear();
    }

    pub fn synchronize(&mut self, revision: u64, enabled: bool) {
        if revision != self.revision || enabled != self.enabled {
            self.cancel();
            self.revision = revision;
            self.enabled = enabled;
        }
    }

    pub fn edge(
        &mut self,
        button: &'static str,
        down: bool,
        settings: &NativeSettings,
        now: Instant,
    ) {
        self.button_refs.entry(button.to_owned()).or_insert(button);
        // An overlay opened after key-down must not swallow the matching release.
        if !down && settings.voice_double_hold_key == Some(button) && self.release_voice(now) {
            return;
        }
        if self.quick_profiles.as_ref() != &settings.quick_profiles {
            self.quick_profiles = std::sync::Arc::new(settings.quick_profiles.clone());
        }
        if settings.enabled {
            let now_ms = self.elapsed_ms(now);
            match self.quick_mode.edge(button, down, now_ms) {
                super::quick_mode::Intercept::PassThrough => {}
                super::quick_mode::Intercept::Swallow | super::quick_mode::Intercept::Exited => {
                    return;
                }
                super::quick_mode::Intercept::Execute(executions) => {
                    self.apply_quick_executions(executions, now);
                    return;
                }
            }
        } else {
            self.quick_mode.reset();
        }
        let defaults = TriggerBehaviors::default();
        let triggers = settings.behaviors.get(button).unwrap_or(&defaults);
        let custom = enabled(&triggers.click)
            || enabled(&triggers.double_click)
            || enabled(&triggers.long_press);
        // A single keyboard click follows the physical press. The platform
        // output adapter owns keyboard repeat.
        let held = if !settings.enabled || !custom {
            K::original(button).map(|key| vec![key]).unwrap_or_default()
        } else if !enabled(&triggers.double_click) && !enabled(&triggers.long_press) {
            let clicks: Vec<_> = triggers
                .click
                .iter()
                .filter(|action| action.enabled())
                .collect();
            if clicks.len() == 1 {
                K::chord(clicks[0]).unwrap_or_default()
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };
        let state = self.buttons.entry(button).or_default();
        if down {
            if state.press.is_some() {
                return;
            }
            if !held.is_empty() {
                if settings.enabled && custom && settings.voice_double_hold_key == Some(button) {
                    self.voice_hold.press(now, || VoiceActionPayload {
                        button,
                        keys: held,
                        sources: triggers.click_sources.clone(),
                    });
                    return;
                }
                if settings.enabled && custom {
                    self.scheduled.push((
                        now,
                        Output::LibraryTrigger(button, triggers.click_sources.clone()),
                    ));
                }
                self.scheduled
                    .extend(held.iter().map(|key| (now, Output::Key(*key, true))));
                state.press = Some(Press {
                    started: now,
                    triggers: triggers.clone(),
                    second: false,
                    long_fired: false,
                    repeat: None,
                    next_repeat: now,
                    held,
                });
                return;
            }
            let mut pending_due_actions = None;
            let second = match state.pending.take() {
                Some((due, actions, sources)) if now >= due => {
                    pending_due_actions = Some((actions, sources));
                    false
                }
                Some(_) => true,
                None => false,
            };
            let repeat = super::repeatable_click(triggers);
            if let Some(action) = repeat {
                {
                    self.scheduled.push((
                        now,
                        Output::LibraryTrigger(button, triggers.click_sources.clone()),
                    ));
                }
                self.scheduled.push((now, repeat_output(action)));
            }
            state.press = Some(Press {
                started: now,
                triggers: triggers.clone(),
                second,
                long_fired: false,
                repeat,
                next_repeat: now + Duration::from_millis(400),
                held: Vec::new(),
            });
            if let Some((actions, sources)) = pending_due_actions {
                if self.try_enter_quick_overlay(&actions, button, true) {
                    self.buttons.remove(button);
                } else {
                    schedule_click(&mut self.scheduled, &actions, button, &sources, now);
                }
            }
        } else if let Some(press) = self.buttons.get_mut(button).and_then(|s| s.press.take()) {
            if !press.held.is_empty() {
                self.scheduled.extend(
                    press
                        .held
                        .iter()
                        .rev()
                        .map(|key| (now, Output::Key(*key, false))),
                );
                return;
            }
            if press.repeat.is_some() || press.long_fired {
                return;
            }
            // A release may arrive just before the next timer tick.
            if enabled(&press.triggers.long_press)
                && now.duration_since(press.started) >= LONG_PRESS
            {
                if !self.try_enter_quick_overlay(&press.triggers.long_press, button, false) {
                    schedule(
                        &mut self.scheduled,
                        &press.triggers.long_press,
                        Some(&press.triggers.long_press_sources),
                        button,
                        now,
                    );
                }
            } else if press.second {
                if !self.try_enter_quick_overlay(&press.triggers.double_click, button, false) {
                    schedule(
                        &mut self.scheduled,
                        &press.triggers.double_click,
                        Some(&press.triggers.double_click_sources),
                        button,
                        now,
                    );
                }
            } else if enabled(&press.triggers.double_click) {
                self.buttons.entry(button).or_default().pending = Some((
                    now + DOUBLE_CLICK,
                    press.triggers.click,
                    press.triggers.click_sources,
                ));
            } else if !self.try_enter_quick_overlay(&press.triggers.click, button, false) {
                schedule_click(
                    &mut self.scheduled,
                    &press.triggers.click,
                    button,
                    &press.triggers.click_sources,
                    now,
                );
            }
        }
    }

    fn release_voice(&mut self, now: Instant) -> bool {
        match self.voice_hold.release(now) {
            VoiceRelease::Ignored => false,
            VoiceRelease::Consumed => true,
            VoiceRelease::ReleaseNow(payload) => {
                self.scheduled.extend(
                    payload
                        .keys
                        .iter()
                        .rev()
                        .map(|k| (now, Output::Key(*k, false))),
                );
                true
            }
        }
    }

    pub fn tick(&mut self, now: Instant, mut emit: impl FnMut(Output<K>)) {
        let (release, activate) = self.voice_hold.tick(now);
        if let Some(payload) = release {
            self.scheduled.extend(
                payload
                    .keys
                    .iter()
                    .rev()
                    .map(|k| (now, Output::Key(*k, false))),
            );
        }
        if let Some(payload) = activate {
            self.scheduled.push((
                now,
                Output::LibraryTrigger(payload.button, std::mem::take(&mut payload.sources)),
            ));
            self.scheduled
                .extend(payload.keys.iter().map(|k| (now, Output::Key(*k, true))));
        }
        let now_ms = self.elapsed_ms(now);
        if let Some(executions) = self.quick_mode.tick(now_ms) {
            self.apply_quick_executions(executions, now);
        }
        let mut quick_entries: Vec<(&'static str, OwnedOverlayTrigger, bool)> = Vec::new();
        for (&button, state) in &mut self.buttons {
            if let Some(press) = state.press.as_mut() {
                if !press.held.is_empty() {
                    continue;
                }
                if let Some(action) = press.repeat {
                    if now >= press.next_repeat {
                        self.scheduled.push((now, repeat_output(action)));
                        press.next_repeat = now + Duration::from_millis(80);
                    }
                } else if enabled(&press.triggers.long_press) {
                    if !press.long_fired && now.duration_since(press.started) >= LONG_PRESS {
                        if let Some(trigger) =
                            find_owned_overlay_trigger(&press.triggers.long_press)
                        {
                            press.long_fired = true;
                            quick_entries.push((button, trigger, true));
                        } else {
                            schedule(
                                &mut self.scheduled,
                                &press.triggers.long_press,
                                Some(&press.triggers.long_press_sources),
                                button,
                                now,
                            );
                            press.long_fired = true;
                            press.next_repeat = now + Duration::from_millis(350);
                        }
                    } else if press.long_fired
                        && is_long_press_repeatable(&press.triggers.long_press)
                        && now >= press.next_repeat
                    {
                        schedule(
                            &mut self.scheduled,
                            &press.triggers.long_press,
                            None,
                            button,
                            now,
                        );
                        press.next_repeat = now + Duration::from_millis(100);
                    }
                }
            }
            if state
                .pending
                .as_ref()
                .is_some_and(|(due, _, _)| now >= *due)
            {
                let (_, actions, sources) = state.pending.take().unwrap();
                if let Some(trigger) = find_owned_overlay_trigger(&actions) {
                    quick_entries.push((button, trigger, false));
                } else {
                    schedule_click(&mut self.scheduled, &actions, button, &sources, now);
                }
            }
        }
        for (button, trigger, still_down) in quick_entries {
            let (id, kind, name) = (
                self.source_meta().0.to_owned(),
                self.source_meta().1.to_owned(),
                self.source_meta().2.to_owned(),
            );
            match trigger {
                OwnedOverlayTrigger::QuickProfile(profile_id) => {
                    let _ = self.quick_mode.enter_with_profiles(
                        &id,
                        &kind,
                        &name,
                        &profile_id,
                        button,
                        still_down,
                        &self.quick_profiles,
                    );
                }
                OwnedOverlayTrigger::Clipboard(action) => {
                    let _ = self
                        .quick_mode
                        .enter_clipboard(&id, &kind, &name, action, button, still_down);
                }
            }
        }
        for release in self.releases.drain(..) {
            emit(release);
        }
        // Stable order preserves modifier down / key down / key up / modifier up.
        self.scheduled.sort_by_key(|(due, _)| *due);
        let ready = self.scheduled.partition_point(|(due, _)| *due <= now);
        for (_, output) in self.scheduled.drain(..ready) {
            match output {
                Output::Key(key, true) => {
                    let count = self.held.entry(key).or_default();
                    *count += 1;
                    if *count == 1 {
                        self.held_order.push(key);
                        emit(output);
                    }
                }
                Output::Key(key, false) => {
                    if let Some(count) = self.held.get_mut(&key) {
                        *count -= 1;
                        if *count == 0 {
                            self.held.remove(&key);
                            self.held_order.retain(|held| *held != key);
                            emit(output);
                        }
                    }
                }
                _ => emit(output),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn settings(triggers: serde_json::Value) -> NativeSettings {
        serde_json::from_value(json!({"enabled": true, "behaviors": {"up": triggers}})).unwrap()
    }

    fn voice_mapping() -> NativeSettings {
        let mut config: NativeSettings = serde_json::from_value(json!({
            "enabled": true,
            "behaviors": {"voice": {"click": [{"type":"shortcut","keys":["Ctrl","Win"]}]}}
        }))
        .unwrap();
        config.voice_double_hold_key = Some("voice");
        config
    }

    #[test]
    fn voice_double_hold_ignores_single_hold_quick_double_tap_and_late_second_press() {
        let config = voice_mapping();
        let now = Instant::now();
        for edges in [
            [0, 900, 1000, 2000],
            [0, 100, 200, 549],
            [0, 100, 651, 1400],
        ] {
            let mut actions = RemoteActions::default();
            for ms in 0..=2100 {
                let t = now + Duration::from_millis(ms);
                if let Some(i) = edges.iter().position(|&edge| edge == ms) {
                    actions.edge("voice", i % 2 == 0, &config, t);
                }
                assert!(keys(&mut actions, t).is_empty(), "{edges:?} at {ms} ms");
            }
        }
    }

    #[test]
    fn voice_double_hold_leaves_other_keys_and_unconfigured_devices_alone() {
        let mut config = voice_mapping();
        let now = Instant::now();
        let mut actions = RemoteActions::default();
        actions.edge("up", true, &config, now);
        assert_eq!(keys(&mut actions, now), [(7, 0x52, true)]);
        actions.edge("up", false, &config, now);
        assert_eq!(keys(&mut actions, now), [(7, 0x52, false)]);
        config.voice_double_hold_key = None;
        actions.edge("voice", true, &config, now);
        assert_eq!(keys(&mut actions, now), [(7, 0xe0, true), (7, 0xe3, true)]);
        actions.edge("voice", false, &config, now);
        assert_eq!(
            keys(&mut actions, now),
            [(7, 0xe3, false), (7, 0xe0, false)]
        );
    }

    #[test]
    fn voice_double_hold_releases_the_configured_chord_on_release_or_input_loss() {
        let config = voice_mapping();
        let now = Instant::now();
        let at = |ms| now + Duration::from_millis(ms);
        for (release, expected, cancel) in
            [(600, 1150, false), (1500, 1500, false), (600, 600, true)]
        {
            let mut actions = RemoteActions::default();
            actions.edge("voice", true, &config, at(0));
            actions.edge("voice", false, &config, at(100));
            actions.edge("voice", true, &config, at(200));
            assert!(keys(&mut actions, at(549)).is_empty());
            assert_eq!(
                keys(&mut actions, at(550)),
                [(7, 0xe0, true), (7, 0xe3, true)]
            );
            assert!(keys(&mut actions, at(release)).is_empty());
            if cancel {
                actions.cancel();
            } else {
                actions.edge("voice", false, &config, at(release));
            }
            if expected > release {
                assert!(keys(&mut actions, at(expected - 1)).is_empty());
            }
            assert_eq!(
                keys(&mut actions, at(expected)),
                [(7, 0xe3, false), (7, 0xe0, false)]
            );
            assert!(keys(&mut actions, at(2500)).is_empty());
        }
    }

    #[test]
    fn a15_uses_its_own_bindings_and_preserves_consumer_usage_page() {
        let settings: NativeSettings = serde_json::from_value(json!({
            "enabled": true,
            "behaviors": {
                "confirm": {"click": [{"type": "key", "key": "B"}]},
                "cmiotA15.confirm": {"click": [{"type": "key", "key": "A"}]}
            }
        }))
        .unwrap();
        let now = Instant::now();
        let mut actions = RemoteActions::default();
        actions.edge("cmiotA15.confirm", true, &settings, now);
        assert_eq!(keys(&mut actions, now), vec![(7, 4, true)]);
        actions.edge("cmiotA15.confirm", false, &settings, now);
        assert_eq!(keys(&mut actions, now), vec![(7, 4, false)]);
        actions.edge("cmiotA15.volumeUp", true, &settings, now);
        assert_eq!(keys(&mut actions, now), vec![(12, 0xe9, true)]);
        actions.cancel();
        assert_eq!(keys(&mut actions, now), vec![(12, 0xe9, false)]);
    }

    fn moves(cursor: &mut RemoteActions, now: Instant) -> Vec<(i32, i32)> {
        let mut output = Vec::new();
        cursor.tick(now, |event| {
            if let Output::CursorMove(direction, distance) = event {
                output.push(super::super::cursor_delta(direction, distance))
            }
        });
        output
    }

    fn keys(actions: &mut RemoteActions, now: Instant) -> Vec<(u16, u16, bool)> {
        let mut output = Vec::new();
        actions.tick(now, |event| {
            if let Output::Key(key, down) = event {
                output.push((key.page, key.usage, down));
            }
        });
        output
    }

    fn outputs(actions: &mut RemoteActions, now: Instant) -> Vec<Output> {
        let mut output = Vec::new();
        actions.tick(now, |event| {
            if !matches!(event, Output::LibraryTrigger(..)) {
                output.push(event);
            }
        });
        output
    }

    #[test]
    fn library_sequence_counts_once_and_long_repeat_never_counts_again() {
        let source = "00000000-0000-4000-8000-000000000001";
        let config = settings(json!({"longPress":[
            {"type":"key","key":"A","libraryItemId":source},
            {"type":"key","key":"B","libraryItemId":source}
        ]}));
        let now = Instant::now();
        let mut actions = RemoteActions::<HidKey>::default();
        actions.edge("up", true, &config, now);
        let mut markers = vec![];
        actions.tick(now + LONG_PRESS, |event| {
            if let Output::LibraryTrigger(input, sources) = event {
                markers.push((input, sources));
            }
        });
        assert_eq!(markers, vec![("up", vec![source.to_owned()])]);
        markers.clear();
        for offset in [950, 1050, 1200] {
            actions.tick(now + Duration::from_millis(offset), |event| {
                if let Output::LibraryTrigger(input, sources) = event {
                    markers.push((input, sources));
                }
            });
        }
        assert!(markers.is_empty());
        actions.edge("up", false, &config, now + Duration::from_secs(2));
        actions.edge("up", true, &config, now + Duration::from_secs(3));
        actions.tick(now + Duration::from_millis(3600), |event| {
            if let Output::LibraryTrigger(input, sources) = event {
                markers.push((input, sources));
            }
        });
        assert_eq!(markers.len(), 1);
    }

    #[test]
    fn usage_markers_do_not_reduce_the_output_queue_capacity() {
        let now = Instant::now();
        let mut queue = vec![(now, Output::<HidKey>::Wheel(WheelDirection::Up)); 254];
        let actions = vec![NativeBehavior::Key {
            enabled: true,
            key: "A".into(),
        }];
        schedule(&mut queue, &actions, Some(&[]), "up", now);
        assert_eq!(queued_actions(&queue), 256);
        assert_eq!(queue.len(), 257);
    }

    #[test]
    fn all_behavior_types_keep_sequence_order_and_cancel_delayed_side_effects() {
        let config = settings(json!({"click":[
            {"type":"disabled"},
            {"type":"paste","text":"ignored","enabled":false},
            {"type":"delay","ms":300000,"enabled":false},
            {"type":"wheel","direction":"left"},
            {"type":"paste","text":"中文🙂"},
            {"type":"typeText","text":"输入🙂"},
            {"type":"typeText","text":"ignored","enabled":false},
            {"type":"cursorMove","direction":"right","distance":23},
            {"type":"mouse","button":"left"},
            {"type":"key","key":"A"},
            {"type":"shortcut","keys":["Shift","B"]},
            {"type":"delay","ms":100},
            {"type":"openApp","path":"C:\\Example.exe"},
            {"type":"openPath","path":"C:\\文档 & 文件夹"},
            {"type":"openWebsite","url":"https://example.com/"},
            {"type":"copyText","text":"复制到剪贴板"},
            {"type":"runCommand","command":"echo hi","workingDirectory":"C:\\Work"},
            {"type":"httpRequest","method":"POST","url":"http://127.0.0.1:8123/hook","headers":{"X-A":"1"},"body":"{}"}
        ]}));
        let now = Instant::now();
        let mut actions = RemoteActions::default();
        actions.synchronize(1, true);
        actions.edge("up", true, &config, now);
        assert!(outputs(&mut actions, now).is_empty());
        actions.edge("up", false, &config, now);
        let key = |usage, down| Output::Key(HidKey { page: 7, usage }, down);
        assert_eq!(
            outputs(&mut actions, now),
            [
                Output::Wheel(WheelDirection::Left),
                Output::Paste("中文🙂".into()),
                Output::TypeText("输入🙂".into()),
                Output::CursorMove(WheelDirection::Right, 23),
                Output::MouseClick(MouseButton::Left),
                key(4, true),
                key(4, false),
                key(0xe1, true),
                key(5, true),
                key(5, false),
                key(0xe1, false),
            ]
        );
        assert!(outputs(&mut actions, now + Duration::from_millis(99)).is_empty());
        let mut expected_headers = std::collections::BTreeMap::new();
        expected_headers.insert("X-A".into(), "1".into());
        assert_eq!(
            outputs(&mut actions, now + Duration::from_millis(100)),
            [
                Output::OpenApp("C:\\Example.exe".into()),
                Output::OpenPath("C:\\文档 & 文件夹".into()),
                Output::OpenWebsite("https://example.com/".into()),
                Output::CopyText("复制到剪贴板".into()),
                Output::RunCommand {
                    command: "echo hi".into(),
                    working_directory: Some("C:\\Work".into()),
                },
                Output::HttpRequest {
                    method: "POST".into(),
                    url: "http://127.0.0.1:8123/hook".into(),
                    headers: Some(expected_headers),
                    body: Some("{}".into()),
                },
            ]
        );
        actions.edge("up", true, &config, now + Duration::from_secs(1));
        actions.edge("up", false, &config, now + Duration::from_secs(1));
        outputs(&mut actions, now + Duration::from_secs(1));
        actions.synchronize(2, true);
        assert!(outputs(&mut actions, now + Duration::from_secs(2)).is_empty());
    }

    #[test]
    fn wheel_holds_repeat_on_both_axes_and_stop_on_release_or_input_loss() {
        for direction in ["up", "down", "left", "right"] {
            let config = settings(json!({"click":[{"type":"wheel","direction":direction}]}));
            let now = Instant::now();
            let mut actions = RemoteActions::default();
            actions.edge("up", true, &config, now);
            let first = outputs(&mut actions, now);
            assert!(matches!(first.as_slice(), [Output::Wheel(_)]));
            actions.edge("up", true, &config, now + Duration::from_millis(100));
            assert!(outputs(&mut actions, now + Duration::from_millis(399)).is_empty());
            assert_eq!(
                outputs(&mut actions, now + Duration::from_millis(400)),
                first
            );
            assert!(outputs(&mut actions, now + Duration::from_millis(479)).is_empty());
            assert_eq!(
                outputs(&mut actions, now + Duration::from_millis(480)),
                first
            );
            actions.edge("up", false, &config, now + Duration::from_millis(490));
            assert!(outputs(&mut actions, now + Duration::from_secs(1)).is_empty());
            actions.edge("up", true, &config, now + Duration::from_secs(2));
            actions.cancel();
            assert!(outputs(&mut actions, now + Duration::from_secs(3)).is_empty());
        }
    }

    #[test]
    fn wheel_respects_gestures_and_missing_single_click_preserves_original() {
        let config = settings(json!({
            "doubleClick":[{"type":"wheel","direction":"down"}],
            "longPress":[{"type":"wheel","direction":"up"}]
        }));
        let now = Instant::now();
        let mut actions = RemoteActions::default();
        actions.edge("up", true, &config, now);
        assert!(outputs(&mut actions, now).is_empty());
        actions.edge("up", false, &config, now);
        assert!(outputs(&mut actions, now + Duration::from_millis(349)).is_empty());
        assert_eq!(
            keys(&mut actions, now + Duration::from_millis(350)),
            [(7, 0x52, true), (7, 0x52, false)]
        );
        actions.edge("up", true, &config, now + Duration::from_secs(1));
        actions.edge("up", false, &config, now + Duration::from_secs(1));
        actions.edge("up", true, &config, now + Duration::from_millis(1100));
        actions.edge("up", false, &config, now + Duration::from_millis(1110));
        assert_eq!(
            outputs(&mut actions, now + Duration::from_millis(1110)),
            [Output::Wheel(WheelDirection::Down)]
        );
        actions.edge("up", true, &config, now + Duration::from_secs(2));
        assert!(outputs(&mut actions, now + Duration::from_millis(2599)).is_empty());
        assert_eq!(
            outputs(&mut actions, now + Duration::from_millis(2600)),
            [Output::Wheel(WheelDirection::Up)]
        );
        actions.edge("up", false, &config, now + Duration::from_millis(2610));
        assert!(outputs(&mut actions, now + Duration::from_secs(3)).is_empty());
        let config = settings(json!({
            "click":[{"type":"disabled"}],
            "doubleClick":[{"type":"wheel","direction":"down"}]
        }));
        actions.edge("up", true, &config, now + Duration::from_secs(4));
        actions.edge("up", false, &config, now + Duration::from_secs(4));
        assert!(outputs(&mut actions, now + Duration::from_secs(5)).is_empty());
    }

    #[test]
    fn mouse_clicks_follow_single_double_and_long_press_gestures() {
        let config = settings(json!({
            "click": [{"type":"mouse", "button":"left"},
                {"type":"mouse", "button":"forward", "enabled":false}],
            "doubleClick": [{"type":"mouse", "button":"right"}],
            "longPress": [{"type":"mouse", "button":"left"}]
        }));
        let now = Instant::now();
        let mut actions = RemoteActions::default();
        let output = |actions: &mut RemoteActions, now| {
            let mut events = Vec::new();
            actions.tick(now, |event| {
                if !matches!(event, Output::LibraryTrigger(..)) {
                    events.push(event);
                }
            });
            events
        };
        actions.edge("up", true, &config, now);
        actions.edge("up", false, &config, now);
        assert!(output(&mut actions, now + Duration::from_millis(349)).is_empty());
        assert_eq!(
            output(&mut actions, now + Duration::from_millis(350)),
            [Output::MouseClick(MouseButton::Left)]
        );
        actions.edge("up", true, &config, now + Duration::from_secs(1));
        actions.edge("up", false, &config, now + Duration::from_secs(1));
        actions.edge("up", true, &config, now + Duration::from_millis(1100));
        actions.edge("up", false, &config, now + Duration::from_millis(1110));
        assert_eq!(
            output(&mut actions, now + Duration::from_millis(1110)),
            [Output::MouseClick(MouseButton::Right)]
        );
        assert!(output(&mut actions, now + Duration::from_secs(2)).is_empty());
        actions.edge("up", true, &config, now + Duration::from_secs(3));
        assert!(output(&mut actions, now + Duration::from_millis(3599)).is_empty());
        assert_eq!(
            output(&mut actions, now + Duration::from_millis(3600)),
            [Output::MouseClick(MouseButton::Left)]
        );
        actions.edge("up", false, &config, now + Duration::from_millis(3610));
        assert!(output(&mut actions, now + Duration::from_secs(4)).is_empty());
    }

    #[test]
    fn overlapping_chords_keep_shared_shift_down_until_last_release() {
        let config: NativeSettings = serde_json::from_value(json!({"enabled":true,"behaviors":{
            "up":{"click":[{"type":"shortcut","keys":["Shift","A"]}]},
            "down":{"click":[{"type":"shortcut","keys":["LShift","B"]}]}
        }}))
        .unwrap();
        let now = Instant::now();
        let mut actions = RemoteActions::default();
        actions.edge("up", true, &config, now);
        assert_eq!(keys(&mut actions, now), [(7, 0xe1, true), (7, 4, true)]);
        actions.edge("down", true, &config, now);
        assert_eq!(keys(&mut actions, now), [(7, 5, true)]);
        actions.edge("up", false, &config, now);
        assert_eq!(keys(&mut actions, now), [(7, 4, false)]);
        actions.edge("down", false, &config, now);
        assert_eq!(keys(&mut actions, now), [(7, 5, false), (7, 0xe1, false)]);
    }

    #[test]
    fn keyboard_gestures_and_mixed_sequences_preserve_delays_and_key_order() {
        let config = settings(json!({
            "click":[{"type":"key","key":"A"}],
            "doubleClick":[{"type":"shortcut","keys":["Shift","B"]},
                {"type":"delay","ms":100},{"type":"key","key":"C"}],
            "longPress":[{"type":"key","key":"RAlt"}]
        }));
        let now = Instant::now();
        let mut actions = RemoteActions::default();
        actions.edge("up", true, &config, now);
        actions.edge("up", false, &config, now);
        assert!(keys(&mut actions, now).is_empty());
        actions.edge("up", true, &config, now + Duration::from_millis(100));
        actions.edge("up", false, &config, now + Duration::from_millis(110));
        assert_eq!(
            keys(&mut actions, now + Duration::from_millis(110)),
            [
                (7, 0xe1, true),
                (7, 5, true),
                (7, 5, false),
                (7, 0xe1, false)
            ]
        );
        assert!(keys(&mut actions, now + Duration::from_millis(209)).is_empty());
        assert_eq!(
            keys(&mut actions, now + Duration::from_millis(210)),
            [(7, 6, true), (7, 6, false)]
        );
        actions.edge("up", true, &config, now + Duration::from_secs(1));
        assert!(keys(&mut actions, now + Duration::from_millis(1599)).is_empty());
        assert_eq!(
            keys(&mut actions, now + Duration::from_millis(1600)),
            [(7, 0xe6, true), (7, 0xe6, false)]
        );
        actions.edge("up", false, &config, now + Duration::from_millis(1700));
        assert!(keys(&mut actions, now + Duration::from_secs(2)).is_empty());
        actions.edge("up", true, &config, now + Duration::from_secs(3));
        actions.edge("up", false, &config, now + Duration::from_secs(3));
        assert_eq!(
            keys(&mut actions, now + Duration::from_millis(3350)),
            [(7, 4, true), (7, 4, false)]
        );
    }

    #[test]
    fn reconfiguration_and_input_loss_release_chords_and_cancel_delayed_keys() {
        let config = settings(json!({"click":[{"type":"shortcut","keys":["Ctrl","A"]}]}));
        let now = Instant::now();
        let mut actions = RemoteActions::default();
        actions.synchronize(1, true);
        actions.edge("up", true, &config, now);
        assert_eq!(keys(&mut actions, now), [(7, 0xe0, true), (7, 4, true)]);
        actions.synchronize(2, true);
        assert_eq!(keys(&mut actions, now), [(7, 4, false), (7, 0xe0, false)]);
        actions.edge("up", false, &config, now);
        assert!(keys(&mut actions, now).is_empty());
        actions.edge("up", true, &config, now);
        keys(&mut actions, now);
        actions.cancel();
        actions.cancel();
        assert_eq!(keys(&mut actions, now), [(7, 4, false), (7, 0xe0, false)]);
        let config =
            settings(json!({"click":[{"type":"delay","ms":100},{"type":"key","key":"B"}]}));
        actions.edge("up", true, &config, now);
        actions.edge("up", false, &config, now);
        actions.cancel();
        assert!(keys(&mut actions, now + Duration::from_secs(1)).is_empty());
    }

    #[test]
    fn unmapped_or_disabled_remote_forwards_original_hid_edges() {
        let config = settings(json!({"click":[{"type":"key","key":"A"}]}));
        let now = Instant::now();
        let mut actions = RemoteActions::default();
        actions.edge("voice", true, &config, now);
        assert_eq!(keys(&mut actions, now), [(7, 0x3e, true)]);
        actions.edge("voice", false, &config, now);
        assert_eq!(keys(&mut actions, now), [(7, 0x3e, false)]);
        let config = NativeSettings {
            enabled: false,
            ..config
        };
        actions.edge("up", true, &config, now);
        assert_eq!(keys(&mut actions, now), [(7, 0x52, true)]);
        actions.edge("up", false, &config, now);
        assert_eq!(keys(&mut actions, now), [(7, 0x52, false)]);
    }

    #[test]
    fn click_moves_immediately_repeats_and_stops_after_release_or_configuration_change() {
        let config =
            settings(json!({"click": [{"type":"cursorMove", "direction":"right", "distance":23}]}));
        let now = Instant::now();
        let mut cursor = RemoteActions::default();
        cursor.synchronize(1, true);
        cursor.edge("up", true, &config, now);
        assert_eq!(moves(&mut cursor, now), [(23, 0)]);
        cursor.edge("up", true, &config, now + Duration::from_millis(100));
        assert!(moves(&mut cursor, now + Duration::from_millis(100)).is_empty());
        assert_eq!(
            moves(&mut cursor, now + Duration::from_millis(400)),
            [(23, 0)]
        );
        cursor.edge("up", false, &config, now + Duration::from_millis(410));
        assert!(moves(&mut cursor, now + Duration::from_secs(1)).is_empty());
        cursor.edge("up", true, &config, now + Duration::from_secs(2));
        cursor.synchronize(2, true);
        assert!(moves(&mut cursor, now + Duration::from_secs(3)).is_empty());
        cursor.edge("up", false, &config, now + Duration::from_secs(3));
        assert!(moves(&mut cursor, now + Duration::from_secs(4)).is_empty());
        cursor.edge("up", true, &config, now + Duration::from_secs(5));
        cursor.synchronize(2, false);
        assert!(moves(&mut cursor, now + Duration::from_secs(6)).is_empty());
    }

    #[test]
    fn double_click_suppresses_single_and_single_waits_for_second_click() {
        let config = settings(json!({
            "click": [{"type":"cursorMove", "direction":"up", "distance":10}],
            "doubleClick": [{"type":"cursorMove", "direction":"down", "distance":20}]
        }));
        let now = Instant::now();
        let mut cursor = RemoteActions::default();
        cursor.edge("up", true, &config, now);
        cursor.edge("up", false, &config, now + Duration::from_millis(10));
        assert!(moves(&mut cursor, now + Duration::from_millis(200)).is_empty());
        cursor.edge("up", true, &config, now + Duration::from_millis(210));
        cursor.edge("up", false, &config, now + Duration::from_millis(220));
        assert_eq!(
            moves(&mut cursor, now + Duration::from_millis(220)),
            [(0, 20)]
        );
        assert!(moves(&mut cursor, now + Duration::from_secs(1)).is_empty());
        cursor.edge("up", true, &config, now + Duration::from_secs(2));
        cursor.edge("up", false, &config, now + Duration::from_millis(2010));
        assert_eq!(
            moves(&mut cursor, now + Duration::from_millis(2360)),
            [(0, -10)]
        );
    }

    #[test]
    fn long_press_has_threshold_and_repeat_and_never_emits_single_on_release() {
        let config = settings(json!({
            "click": [{"type":"cursorMove", "direction":"left", "distance":10}],
            "longPress": [{"type":"cursorMove", "direction":"right", "distance":30}]
        }));
        let now = Instant::now();
        let mut cursor = RemoteActions::default();
        cursor.edge("up", true, &config, now);
        assert!(moves(&mut cursor, now + Duration::from_millis(599)).is_empty());
        assert_eq!(
            moves(&mut cursor, now + Duration::from_millis(600)),
            [(30, 0)]
        );
        assert_eq!(
            moves(&mut cursor, now + Duration::from_millis(950)),
            [(30, 0)]
        );
        cursor.edge("up", false, &config, now + Duration::from_millis(960));
        assert!(moves(&mut cursor, now + Duration::from_secs(2)).is_empty());
        // Release arriving before a timer tick still recognizes a long press.
        cursor.edge("up", true, &config, now + Duration::from_secs(3));
        cursor.edge("up", false, &config, now + Duration::from_millis(3650));
        assert_eq!(
            moves(&mut cursor, now + Duration::from_millis(3650)),
            [(30, 0)]
        );
    }

    #[test]
    fn cursor_sequences_honor_delays_without_blocking_and_cancel_queued_moves() {
        let config = settings(json!({"click": [
            {"type":"cursorMove", "direction":"left", "distance":12},
            {"type":"delay", "ms":100},
            {"type":"cursorMove", "direction":"down", "distance":15}
        ]}));
        let now = Instant::now();
        let mut cursor = RemoteActions::default();
        cursor.edge("up", true, &config, now);
        cursor.edge("up", false, &config, now);
        assert_eq!(moves(&mut cursor, now), [(-12, 0)]);
        assert!(moves(&mut cursor, now + Duration::from_millis(99)).is_empty());
        assert_eq!(
            moves(&mut cursor, now + Duration::from_millis(100)),
            [(0, 15)]
        );
        cursor.edge("up", true, &config, now + Duration::from_secs(1));
        cursor.edge("up", false, &config, now + Duration::from_secs(1));
        cursor.cancel();
        assert!(moves(&mut cursor, now + Duration::from_secs(2)).is_empty());
    }
    #[test]
    fn profile_switches_keep_order_delays_flags_and_cancel_on_reconfiguration() {
        let config = settings(json!({"click":[
            {"type":"switchProfile","direction":"next"},
            {"type":"delay","ms":100},
            {"type":"switchProfile","direction":"next","enabled":false,"wrap":true},
            {"type":"switchProfile","direction":"previous","wrap":true}
        ]}));
        let now = Instant::now();
        let mut actions = RemoteActions::default();
        actions.synchronize(1, true);
        actions.edge("up", true, &config, now);
        actions.edge("up", false, &config, now);
        assert_eq!(
            outputs(&mut actions, now),
            [Output::SwitchProfile(
                super::super::ProfileDirection::Next,
                true
            )]
        );
        assert!(outputs(&mut actions, now + Duration::from_millis(99)).is_empty());
        assert_eq!(
            outputs(&mut actions, now + Duration::from_millis(100)),
            [Output::SwitchProfile(
                super::super::ProfileDirection::Previous,
                true
            )]
        );
        actions.edge("up", true, &config, now + Duration::from_secs(1));
        actions.edge("up", false, &config, now + Duration::from_secs(1));
        actions.synchronize(2, true);
        assert!(outputs(&mut actions, now + Duration::from_secs(2)).is_empty());
    }

    #[test]
    fn quick_overlay_switches_remote_actions_to_independent_profile_and_exits_after_one_use_or_repeat_trigger(
    ) {
        let config: NativeSettings = serde_json::from_value(json!({
            "enabled": true,
            "behaviors": {
                "menu": { "click": [{ "type": "quickOverlay", "profileId": "q-prompts" }] },
                "up": { "click": [{ "type": "key", "key": "B" }] }
            },
            "quickProfiles": {
                "q-prompts": {
                    "id": "q-prompts",
                    "name": "语音提示词",
                    "deviceId": "rc003",
                    "deviceName": "遥控器",
                    "behaviors": {
                        "up": { "click": [{ "type": "paste", "text": "润色这段文字" }] }
                    }
                }
            }
        }))
        .unwrap();
        let now = Instant::now();
        let mut actions = RemoteActions::default();
        actions.set_source("rc-1", "rc003", "客厅遥控器");
        actions.synchronize(1, true);

        // 1. Tap `menu` -> enters Quick Mode without emitting any output.
        actions.edge("menu", true, &config, now);
        actions.edge("menu", false, &config, now + Duration::from_millis(20));
        assert!(outputs(&mut actions, now + Duration::from_millis(20)).is_empty());

        // 2. Press `menu` again -> exits Quick Mode cleanly without executing anything.
        actions.edge("menu", true, &config, now + Duration::from_millis(50));
        actions.edge("menu", false, &config, now + Duration::from_millis(70));
        assert!(outputs(&mut actions, now + Duration::from_millis(70)).is_empty());

        // 3. Tap `menu` to re-enter, then tap `up` -> executes Quick Profile paste and exits back to base profile!
        actions.edge("menu", true, &config, now + Duration::from_millis(100));
        actions.edge("menu", false, &config, now + Duration::from_millis(120));
        actions.edge("up", true, &config, now + Duration::from_millis(150));
        actions.edge("up", false, &config, now + Duration::from_millis(170));
        assert_eq!(
            outputs(&mut actions, now + Duration::from_millis(170)),
            [Output::Paste("润色这段文字".into())]
        );

        // 4. Subsequent `up` press runs the base profile (`Key("B")`, usage 0x05 on page 0x07).
        actions.edge("up", true, &config, now + Duration::from_millis(220));
        assert_eq!(
            keys(&mut actions, now + Duration::from_millis(220)),
            vec![(7, 5, true)]
        );
    }

    #[test]
    fn clipboard_overlay_in_remote_actions_navigates_up_down_and_pastes_selected_or_cancels() {
        crate::clipboard_history::set_entries_for_test(vec![
            "第一段剪贴板".into(),
            "第二段剪贴板".into(),
            "第三段剪贴板".into(),
        ]);
        let config: NativeSettings = serde_json::from_value(json!({
            "enabled": true,
            "behaviors": {
                "menu": { "click": [{ "type": "clipboardOverlay", "action": "paste" }] },
                "confirm": { "click": [{ "type": "key", "key": "B" }] }
            }
        }))
        .unwrap();
        let now = Instant::now();
        let mut actions = RemoteActions::default();
        actions.set_source("rc-1", "rc003", "客厅遥控器");
        actions.synchronize(1, true);

        // 1. Tap `menu` -> enters clipboard list HUD without emitting outputs.
        actions.edge("menu", true, &config, now);
        actions.edge("menu", false, &config, now + Duration::from_millis(20));
        assert!(outputs(&mut actions, now + Duration::from_millis(20)).is_empty());

        // 2. Tap `down` to select entry #2, then `confirm` -> emits Paste("第二段剪贴板") and exits.
        actions.edge("down", true, &config, now + Duration::from_millis(50));
        actions.edge("down", false, &config, now + Duration::from_millis(70));
        assert!(outputs(&mut actions, now + Duration::from_millis(70)).is_empty());

        actions.edge("confirm", true, &config, now + Duration::from_millis(100));
        actions.edge("confirm", false, &config, now + Duration::from_millis(120));
        assert_eq!(
            outputs(&mut actions, now + Duration::from_millis(120)),
            [Output::Paste("第二段剪贴板".into())]
        );

        // 3. Subsequent press of `confirm` runs base profile Key("B") (`(7, 5, true)`).
        actions.edge("confirm", true, &config, now + Duration::from_millis(170));
        actions.edge("confirm", false, &config, now + Duration::from_millis(190));
        assert_eq!(
            keys(&mut actions, now + Duration::from_millis(190)),
            vec![(7, 5, true), (7, 5, false)]
        );

        // 4. Re-enter via `menu`, tap `down`, `up`, then `back` -> cancels cleanly without outputs.
        actions.edge("menu", true, &config, now + Duration::from_millis(240));
        actions.edge("menu", false, &config, now + Duration::from_millis(260));
        actions.edge("down", true, &config, now + Duration::from_millis(280));
        actions.edge("down", false, &config, now + Duration::from_millis(300));
        actions.edge("up", true, &config, now + Duration::from_millis(320));
        actions.edge("up", false, &config, now + Duration::from_millis(340));
        actions.edge("back", true, &config, now + Duration::from_millis(360));
        actions.edge("back", false, &config, now + Duration::from_millis(380));
        assert!(outputs(&mut actions, now + Duration::from_millis(380)).is_empty());

        crate::clipboard_history::clear();
    }

    #[test]
    fn long_press_does_not_repeat_external_launch_command_or_http_actions() {
        for behavior in [
            json!({"type": "runCommand", "command": "echo hi"}),
            json!({"type": "openApp", "path": "C:\\Example.exe"}),
            json!({"type": "openPath", "path": "C:\\Docs\\a.txt"}),
            json!({"type": "httpRequest", "method": "POST", "url": "https://example.com/hook"}),
        ] {
            let config = settings(json!({ "longPress": [behavior] }));
            let now = Instant::now();
            let mut actions = RemoteActions::default();
            actions.edge("up", true, &config, now);
            assert!(outputs(&mut actions, now + Duration::from_millis(599)).is_empty());
            assert_eq!(
                outputs(&mut actions, now + Duration::from_millis(600)).len(),
                1
            );
            for offset in [950, 1050, 1150, 1500] {
                assert!(
                    outputs(&mut actions, now + Duration::from_millis(offset)).is_empty(),
                    "side-effect action must not repeat at +{offset}ms"
                );
            }
            actions.edge("up", false, &config, now + Duration::from_millis(1600));
        }
    }
}
