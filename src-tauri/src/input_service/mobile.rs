use super::{
    ownership::{HeldOutput, OwnershipLedger, MAX_LEASES_PER_OWNER},
    MouseButton, NativeBehavior,
};
use std::collections::HashMap;
use std::sync::Mutex;
#[cfg(any(windows, target_os = "macos"))]
use std::sync::{mpsc, OnceLock};
#[cfg(any(windows, target_os = "macos"))]
use std::time::{Duration, Instant};

const MAX_PRESS_ID_BYTES: usize = 128;
const MAX_MOTION_DELTA: f64 = 4096.0;
#[cfg(any(windows, target_os = "macos"))]
const MAX_DELAY_MS: u64 = 10_000;
#[cfg(any(windows, target_os = "macos"))]
const MAX_SCHEDULED_DELAYS: usize = 64;

#[cfg(any(windows, target_os = "macos"))]
struct DelayedSequence {
    wake_at: Instant,
    remaining: Vec<NativeBehavior>,
    index: usize,
}

#[cfg(any(windows, target_os = "macos"))]
fn execute_single_platform_behavior(behavior: &NativeBehavior) -> Result<(), String> {
    #[cfg(windows)]
    {
        #[cfg(not(test))]
        if super::mobile_quarbor::try_execute_behavior(behavior) {
            return Ok(());
        }
        return super::windows::try_execute_mouse_behavior(behavior, 0);
    }
    #[cfg(target_os = "macos")]
    {
        return super::macos::execute_single_mobile_behavior(behavior);
    }
}

#[cfg(any(windows, target_os = "macos"))]
fn delay_scheduler() -> &'static mpsc::SyncSender<DelayedSequence> {
    static SCHEDULER: OnceLock<mpsc::SyncSender<DelayedSequence>> = OnceLock::new();
    SCHEDULER.get_or_init(|| {
        let (tx, rx) = mpsc::sync_channel::<DelayedSequence>(MAX_SCHEDULED_DELAYS);
        let _ = std::thread::Builder::new()
            .name("axonkey-mobile-delay".into())
            .spawn(move || {
                let mut pending: Vec<DelayedSequence> = Vec::new();
                loop {
                    let now = Instant::now();
                    let mut i = 0;
                    while i < pending.len() {
                        if pending[i].wake_at <= now {
                            let mut seq = pending.swap_remove(i);
                            if let Some(next_wake) = run_delayed_sequence(&mut seq) {
                                seq.wake_at = next_wake;
                                pending.push(seq);
                            }
                        } else {
                            i += 1;
                        }
                    }
                    let next_item = if let Some(earliest) = pending.iter().map(|s| s.wake_at).min()
                    {
                        let wait = earliest.saturating_duration_since(Instant::now());
                        match rx.recv_timeout(wait) {
                            Ok(item) => Some(item),
                            Err(mpsc::RecvTimeoutError::Timeout) => None,
                            Err(mpsc::RecvTimeoutError::Disconnected) => break,
                        }
                    } else {
                        match rx.recv() {
                            Ok(item) => Some(item),
                            Err(_) => break,
                        }
                    };
                    if let Some(item) = next_item {
                        if pending.len() < MAX_SCHEDULED_DELAYS {
                            pending.push(item);
                        } else {
                            log::warn!(
                                target: "axonkey::mobile",
                                "Mobile delay queue full; dropping delayed behavior sequence"
                            );
                        }
                    }
                }
            });
        tx
    })
}

#[cfg(any(windows, target_os = "macos"))]
fn run_delayed_sequence(seq: &mut DelayedSequence) -> Option<Instant> {
    while seq.index < seq.remaining.len() {
        let behavior = &seq.remaining[seq.index];
        seq.index += 1;
        if !behavior.enabled() {
            continue;
        }
        if let NativeBehavior::Delay { ms, .. } = behavior {
            let clamped = (*ms).min(MAX_DELAY_MS);
            if clamped > 0
                && seq.remaining[seq.index..]
                    .iter()
                    .any(NativeBehavior::enabled)
            {
                return Some(Instant::now() + Duration::from_millis(clamped));
            }
            continue;
        }
        if let Err(err) = execute_single_platform_behavior(behavior) {
            log::warn!(
                target: "axonkey::mobile",
                "Mobile delayed behavior failed: {err}"
            );
            return None;
        }
    }
    None
}

#[derive(Default, Debug)]
struct SessionAccumulators {
    ptr_x: f64,
    ptr_y: f64,
    scroll_x: f64,
    scroll_y: f64,
}

/// Platform-neutral executor for Axonkey Mobile control commands.
pub trait MobileInputBackend: Send + Sync {
    fn execute_behaviors(&self, behaviors: &[NativeBehavior]) -> Result<(), String>;
    fn inject_relative_motion(&self, dx: i32, dy: i32) -> Result<(), String>;
    fn inject_absolute_pointer(&self, u: f64, v: f64) -> Result<(), String>;
    fn inject_wheel(&self, delta: i32, horizontal: bool) -> Result<(), String>;
    fn inject_mouse_button(&self, button: MouseButton, down: bool) -> Result<(), String>;
    fn inject_key_edge(&self, key: &str, down: bool) -> Result<(), String>;
}

pub struct SystemMobileBackend;

impl MobileInputBackend for SystemMobileBackend {
    fn execute_behaviors(&self, behaviors: &[NativeBehavior]) -> Result<(), String> {
        #[cfg(any(windows, target_os = "macos"))]
        {
            for (index, behavior) in behaviors.iter().enumerate() {
                if !behavior.enabled() {
                    continue;
                }
                match behavior {
                    NativeBehavior::Delay { ms, .. } => {
                        let clamped = (*ms).min(MAX_DELAY_MS);
                        let rest = &behaviors[index + 1..];
                        if clamped > 0 && rest.iter().any(NativeBehavior::enabled) {
                            let seq = DelayedSequence {
                                wake_at: Instant::now() + Duration::from_millis(clamped),
                                remaining: rest.to_vec(),
                                index: 0,
                            };
                            delay_scheduler()
                                .try_send(seq)
                                .map_err(|_| "移动端延时队列已满，请稍后重试".to_string())?;
                            return Ok(());
                        }
                    }
                    _ => {
                        execute_single_platform_behavior(behavior)?;
                    }
                }
            }
            return Ok(());
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            let _ = behaviors;
            Err("当前平台暂不支持移动输入执行".into())
        }
    }

    fn inject_relative_motion(&self, dx: i32, dy: i32) -> Result<(), String> {
        #[cfg(windows)]
        {
            // Bypass Quarbor's 10ms (~15.6ms Windows tick) ReportPipe polling hops for
            // high-rate trackpad motion; keeps pointer moves sub-millisecond and ordered
            // with `inject_absolute_pointer`, `inject_wheel`, and `inject_mouse_button`.
            return super::windows::inject_relative_motion(dx, dy);
        }
        #[cfg(target_os = "macos")]
        {
            return super::macos::inject_relative_motion(dx, dy);
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            let _ = (dx, dy);
            Err("当前平台暂不支持相对触控板移动".into())
        }
    }

    fn inject_absolute_pointer(&self, u: f64, v: f64) -> Result<(), String> {
        #[cfg(windows)]
        {
            return super::windows::inject_absolute_virtual_desk(u, v);
        }
        #[cfg(target_os = "macos")]
        {
            return super::macos::inject_absolute_pointer(u, v);
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            let _ = (u, v);
            Err("当前平台暂不支持绝对光标映射".into())
        }
    }

    fn inject_wheel(&self, delta: i32, horizontal: bool) -> Result<(), String> {
        #[cfg(windows)]
        {
            return super::windows::inject_wheel_delta(delta, horizontal);
        }
        #[cfg(target_os = "macos")]
        {
            return super::macos::inject_wheel_delta(delta, horizontal);
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            let _ = (delta, horizontal);
            Err("当前平台暂不支持相对滚轮注入".into())
        }
    }

    fn inject_mouse_button(&self, button: MouseButton, down: bool) -> Result<(), String> {
        #[cfg(windows)]
        {
            // Keep pointer button edges on the same SendInput path as relative motion so
            // press-then-drag and move-then-click stay strictly FIFO without pipe lag.
            return super::windows::inject_mouse_button_edge(button, down);
        }
        #[cfg(target_os = "macos")]
        {
            return super::macos::inject_mouse_button_edge(button, down);
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            let _ = (button, down);
            Err("当前平台暂不支持显式鼠标按键边沿".into())
        }
    }

    fn inject_key_edge(&self, key: &str, down: bool) -> Result<(), String> {
        #[cfg(windows)]
        {
            #[cfg(not(test))]
            if super::mobile_quarbor::try_key_edge(key, down)? {
                return Ok(());
            }
            return super::windows::inject_virtual_key_edge(key, down);
        }
        #[cfg(target_os = "macos")]
        {
            return super::macos::inject_virtual_key_edge(key, down);
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            let _ = (key, down);
            Err("当前平台暂不支持显式键盘边沿".into())
        }
    }
}

/// Serializes input injection and ownership tracking across all mobile sessions.
pub struct MobileInputController<B: MobileInputBackend = SystemMobileBackend> {
    backend: B,
    state: Mutex<ControllerState>,
}

#[derive(Default)]
struct ControllerState {
    ledger: OwnershipLedger,
    accumulators: HashMap<String, SessionAccumulators>,
}

impl Default for MobileInputController<SystemMobileBackend> {
    fn default() -> Self {
        Self::new(SystemMobileBackend)
    }
}

impl<B: MobileInputBackend> MobileInputController<B> {
    pub fn new(backend: B) -> Self {
        Self {
            backend,
            state: Mutex::new(ControllerState::default()),
        }
    }

    pub fn execute_behaviors(&self, behaviors: &[NativeBehavior]) -> Result<(), String> {
        self.backend.execute_behaviors(behaviors)
    }

    pub fn pointer_motion(
        &self,
        session_id: &str,
        dx: f64,
        dy: f64,
        sensitivity: f64,
    ) -> Result<(), String> {
        if !dx.is_finite() || !dy.is_finite() || !sensitivity.is_finite() {
            return Err("相对位移包含非有限浮点数".into());
        }
        let scaled_dx = (dx * sensitivity).clamp(-MAX_MOTION_DELTA, MAX_MOTION_DELTA);
        let scaled_dy = (dy * sensitivity).clamp(-MAX_MOTION_DELTA, MAX_MOTION_DELTA);
        let (step_x, step_y) = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let acc = state.accumulators.entry(session_id.to_owned()).or_default();
            acc.ptr_x = (acc.ptr_x + scaled_dx).clamp(-MAX_MOTION_DELTA, MAX_MOTION_DELTA);
            acc.ptr_y = (acc.ptr_y + scaled_dy).clamp(-MAX_MOTION_DELTA, MAX_MOTION_DELTA);
            let step_x = acc.ptr_x.trunc() as i32;
            let step_y = acc.ptr_y.trunc() as i32;
            if step_x == 0 && step_y == 0 {
                return Ok(());
            }
            acc.ptr_x -= f64::from(step_x);
            acc.ptr_y -= f64::from(step_y);
            (step_x, step_y)
        };
        self.backend.inject_relative_motion(step_x, step_y)
    }

    pub fn pointer_absolute(&self, session_id: &str, u: f64, v: f64) -> Result<(), String> {
        if !u.is_finite() || !v.is_finite() {
            return Err("绝对坐标包含非有限浮点数".into());
        }
        {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(acc) = state.accumulators.get_mut(session_id) {
                acc.ptr_x = 0.0;
                acc.ptr_y = 0.0;
            }
        }
        let u_clamped = u.clamp(0.0, 1.0);
        let v_clamped = v.clamp(0.0, 1.0);
        self.backend.inject_absolute_pointer(u_clamped, v_clamped)
    }

    pub fn pointer_scroll(
        &self,
        session_id: &str,
        x: f64,
        y: f64,
        sensitivity: f64,
    ) -> Result<(), String> {
        if !x.is_finite() || !y.is_finite() || !sensitivity.is_finite() {
            return Err("滚轮位移包含非有限浮点数".into());
        }
        // 120 = WHEEL_DELTA on Windows; scale logical units smoothly while preserving remainder.
        let scaled_x = (x * sensitivity * 12.0).clamp(-MAX_MOTION_DELTA, MAX_MOTION_DELTA);
        let scaled_y = (y * sensitivity * 12.0).clamp(-MAX_MOTION_DELTA, MAX_MOTION_DELTA);
        let (step_x, step_y) = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let acc = state.accumulators.entry(session_id.to_owned()).or_default();
            acc.scroll_x = (acc.scroll_x + scaled_x).clamp(-MAX_MOTION_DELTA, MAX_MOTION_DELTA);
            acc.scroll_y = (acc.scroll_y + scaled_y).clamp(-MAX_MOTION_DELTA, MAX_MOTION_DELTA);
            let step_x = acc.scroll_x.trunc() as i32;
            let step_y = acc.scroll_y.trunc() as i32;
            if step_y != 0 {
                acc.scroll_y -= f64::from(step_y);
            }
            if step_x != 0 {
                acc.scroll_x -= f64::from(step_x);
            }
            (step_x, step_y)
        };
        if step_y != 0 {
            self.backend.inject_wheel(step_y, false)?;
        }
        if step_x != 0 {
            self.backend.inject_wheel(step_x, true)?;
        }
        Ok(())
    }

    pub fn pointer_button(
        &self,
        session_id: &str,
        press_id: &str,
        button: MouseButton,
        down: bool,
    ) -> Result<(), String> {
        let outputs = if down {
            vec![HeldOutput::MouseButton(button)]
        } else {
            Vec::new()
        };
        self.apply_hold_transition(session_id, press_id, outputs, down)
    }

    pub fn hold_keys(
        &self,
        session_id: &str,
        press_id: &str,
        keys: Vec<String>,
        down: bool,
    ) -> Result<(), String> {
        let outputs = if down {
            keys.into_iter().map(HeldOutput::Key).collect()
        } else {
            Vec::new()
        };
        self.apply_hold_transition(session_id, press_id, outputs, down)
    }

    fn apply_hold_transition(
        &self,
        session_id: &str,
        press_id: &str,
        outputs: Vec<HeldOutput>,
        down: bool,
    ) -> Result<(), String> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if down {
            if press_id.is_empty() || press_id.len() > MAX_PRESS_ID_BYTES {
                return Err("按键标识无效或过长".into());
            }
            if !state.ledger.contains(session_id, press_id)
                && state.ledger.held_count(session_id) >= MAX_LEASES_PER_OWNER
            {
                return Err("同时按住的按键数量过多".into());
            }
            let targets = state.ledger.acquire(session_id, press_id, outputs);
            let mut applied = Vec::with_capacity(targets.len());
            for out in targets {
                if let Err(err) = self.apply_held_output(&out, true) {
                    let rolled_back = state.ledger.release(session_id, press_id);
                    for prev in applied.into_iter().rev() {
                        if rolled_back.contains(&prev) {
                            let _ = self.apply_held_output(&prev, false);
                        }
                    }
                    return Err(err);
                }
                applied.push(out);
            }
            Ok(())
        } else {
            let targets = state.ledger.release(session_id, press_id);
            let mut first_err: Option<String> = None;
            for out in targets {
                if let Err(err) = self.apply_held_output(&out, false) {
                    if first_err.is_none() {
                        first_err = Some(err);
                    }
                }
            }
            match first_err {
                Some(err) => Err(err),
                None => Ok(()),
            }
        }
    }

    pub fn text_commit(&self, text: &str, paste_mode: bool, submit: bool) -> Result<(), String> {
        let mut behaviors = Vec::with_capacity(2);
        if paste_mode {
            behaviors.push(NativeBehavior::Paste {
                enabled: true,
                text: text.to_owned(),
            });
        } else {
            behaviors.push(NativeBehavior::TypeText {
                enabled: true,
                text: text.to_owned(),
            });
        }
        self.backend.execute_behaviors(&behaviors)?;
        if submit {
            let enter = [NativeBehavior::Key {
                enabled: true,
                key: "Enter".into(),
            }];
            self.backend.execute_behaviors(&enter)?;
        }
        Ok(())
    }

    pub fn revoke_session(&self, session_id: &str) -> Result<(), String> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.accumulators.remove(session_id);
        let to_release = state.ledger.revoke_owner(session_id);
        let all_idle = state.ledger.is_empty();
        let mut first_err: Option<String> = None;
        for out in to_release {
            if let Err(err) = self.apply_held_output(&out, false) {
                if first_err.is_none() {
                    first_err = Some(err);
                }
            }
        }
        #[cfg(all(windows, not(test)))]
        if all_idle {
            super::mobile_quarbor::reset_all_inputs();
        }
        #[cfg(target_os = "macos")]
        if all_idle {
            super::macos::reset_mobile_mouse_buttons();
        }
        #[cfg(not(any(all(windows, not(test)), target_os = "macos")))]
        let _ = all_idle;
        match first_err {
            Some(err) => Err(err),
            None => Ok(()),
        }
    }

    fn apply_held_output(&self, output: &HeldOutput, down: bool) -> Result<(), String> {
        match output {
            HeldOutput::MouseButton(btn) => self.backend.inject_mouse_button(*btn, down),
            HeldOutput::Key(key) => self.backend.inject_key_edge(key, down),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct MockBackend {
        fail_key: Mutex<Option<String>>,
        fail_behaviors: Mutex<Option<String>>,
        events: Mutex<Vec<(String, bool)>>,
        motions: Mutex<Vec<(i32, i32)>>,
        wheels: Mutex<Vec<(i32, bool)>>,
        behaviors_executed: Mutex<Vec<NativeBehavior>>,
    }

    impl MobileInputBackend for MockBackend {
        fn execute_behaviors(&self, behaviors: &[NativeBehavior]) -> Result<(), String> {
            if let Some(err) = self.fail_behaviors.lock().unwrap().clone() {
                return Err(err);
            }
            self.behaviors_executed
                .lock()
                .unwrap()
                .extend(behaviors.iter().cloned());
            Ok(())
        }
        fn inject_relative_motion(&self, dx: i32, dy: i32) -> Result<(), String> {
            self.motions.lock().unwrap().push((dx, dy));
            Ok(())
        }
        fn inject_absolute_pointer(&self, _u: f64, _v: f64) -> Result<(), String> {
            Ok(())
        }
        fn inject_wheel(&self, delta: i32, horizontal: bool) -> Result<(), String> {
            self.wheels.lock().unwrap().push((delta, horizontal));
            Ok(())
        }
        fn inject_mouse_button(&self, button: MouseButton, down: bool) -> Result<(), String> {
            self.events
                .lock()
                .unwrap()
                .push((format!("mouse:{button:?}"), down));
            Ok(())
        }
        fn inject_key_edge(&self, key: &str, down: bool) -> Result<(), String> {
            if down && self.fail_key.lock().unwrap().as_deref() == Some(key) {
                return Err(format!("inject failed for {key}"));
            }
            self.events.lock().unwrap().push((key.to_owned(), down));
            Ok(())
        }
    }

    #[test]
    fn failed_hold_rolls_back_lease_and_partial_presses() {
        let backend = MockBackend {
            fail_key: Mutex::new(Some("A".into())),
            ..Default::default()
        };
        let controller = MobileInputController::new(backend);

        let err = controller
            .hold_keys("s1", "voice:1", vec!["Ctrl".into(), "A".into()], true)
            .unwrap_err();
        assert!(err.contains("A"));
        assert_eq!(controller.state.lock().unwrap().ledger.held_count("s1"), 0);
        assert_eq!(
            *controller.backend.events.lock().unwrap(),
            vec![("Ctrl".into(), true), ("Ctrl".into(), false)]
        );

        *controller.backend.fail_key.lock().unwrap() = None;
        controller
            .hold_keys("s1", "voice:1", vec!["Ctrl".into(), "A".into()], true)
            .unwrap();
        assert_eq!(controller.state.lock().unwrap().ledger.held_count("s1"), 1);
    }

    #[test]
    fn rejects_invalid_press_id_and_excess_leases_per_owner() {
        let controller = MobileInputController::new(MockBackend::default());

        assert!(controller
            .hold_keys("s1", "", vec!["A".into()], true)
            .is_err());
        let long_id = "p".repeat(MAX_PRESS_ID_BYTES + 1);
        assert!(controller
            .hold_keys("s1", &long_id, vec!["A".into()], true)
            .is_err());

        for i in 0..MAX_LEASES_PER_OWNER {
            controller
                .pointer_button("s1", &format!("btn:{i}"), MouseButton::Left, true)
                .unwrap();
        }
        assert!(controller
            .pointer_button("s1", "btn:overflow", MouseButton::Left, true)
            .is_err());
        assert_eq!(
            controller.state.lock().unwrap().ledger.held_count("s1"),
            MAX_LEASES_PER_OWNER
        );
    }

    #[test]
    fn pointer_motion_and_scroll_reject_non_finite_and_clamp_large_deltas() {
        let controller = MobileInputController::new(MockBackend::default());

        // Non-finite inputs must error without poisoning accumulators.
        assert!(controller.pointer_motion("s1", f64::NAN, 1.0, 1.0).is_err());
        assert!(controller
            .pointer_motion("s1", 1.0, f64::INFINITY, 1.0)
            .is_err());
        assert!(controller
            .pointer_motion("s1", 1.0, 1.0, f64::NEG_INFINITY)
            .is_err());
        assert!(controller.pointer_scroll("s1", f64::NAN, 1.0, 1.0).is_err());
        assert!(controller
            .pointer_scroll("s1", 0.0, f64::INFINITY, 1.0)
            .is_err());

        // Subsequent finite motion works normally (accumulator was not poisoned).
        controller.pointer_motion("s1", 3.5, -2.5, 1.0).unwrap();
        assert_eq!(*controller.backend.motions.lock().unwrap(), vec![(3, -2)]);

        // Extreme finite values clamp cleanly to -4096..=4096.
        controller
            .pointer_motion("s1", 1_000_000.0, -1_000_000.0, 10.0)
            .unwrap();
        assert_eq!(
            *controller.backend.motions.lock().unwrap(),
            vec![(3, -2), (4096, -4096)]
        );

        controller
            .pointer_scroll("s1", 50_000.0, -50_000.0, 10.0)
            .unwrap();
        assert_eq!(
            *controller.backend.wheels.lock().unwrap(),
            vec![(-4096, false), (4096, true)]
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_system_backend_supports_pointer_wheel_buttons_and_key_edges() {
        super::super::macos::clear_managed_held_keys_for_test();
        let _ = super::super::macos::take_test_mobile_events();

        let controller = MobileInputController::default();
        controller.pointer_motion("s1", 12.0, -8.0, 1.0).unwrap();
        controller.pointer_absolute("s1", 0.5, 0.25).unwrap();
        controller.pointer_scroll("s1", 10.0, 10.0, 1.0).unwrap();
        controller
            .pointer_button("s1", "btn:l", MouseButton::Left, true)
            .unwrap();
        controller
            .hold_keys("s1", "voice:1", vec!["Alt".into()], true)
            .unwrap();
        controller.revoke_session("s1").unwrap();

        let (moves, abs, wheels, buttons, keys) = super::super::macos::take_test_mobile_events();
        assert_eq!(moves, vec![(12, -8)]);
        assert_eq!(abs, vec![(32768, 16384)]);
        assert_eq!(wheels, vec![(40, 0), (0, -40)]);
        assert_eq!(
            buttons,
            vec![(MouseButton::Left, true), (MouseButton::Left, false)]
        );
        assert_eq!(keys.len(), 2);
        assert!(keys[0].1);
        assert!(!keys[1].1);
    }

    #[cfg(windows)]
    #[test]
    fn text_commit_does_not_send_enter_when_clipboard_paste_fails() {
        let controller = MobileInputController::default();
        super::super::windows::take_test_keyboard_batches();
        super::super::text_output::FAIL_NEXT_CLIPBOARD_WRITE
            .with(|cell| *cell.borrow_mut() = Some("clipboard busy".into()));
        let err = controller.text_commit("secret", true, true).unwrap_err();
        assert!(err.contains("clipboard busy"));
        assert!(
            super::super::windows::take_test_keyboard_batches().is_empty(),
            "Enter must not be sent when Paste fails"
        );
    }
}
