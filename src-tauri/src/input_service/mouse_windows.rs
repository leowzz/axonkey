pub(super) use super::super::windows::execute_mouse_behavior as execute;
use super::{
    edge_width, screen_edge, windows_button_event, ButtonTracker, ScrollAccumulator, Shared,
};
use std::{
    cell::RefCell,
    ffi::c_void,
    sync::{atomic::Ordering, mpsc::SyncSender, Arc},
    time::Instant,
};

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Point {
    x: i32,
    y: i32,
}
#[repr(C)]
#[derive(Default)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}
#[repr(C)]
struct MonitorInfo {
    size: u32,
    monitor: Rect,
    work: Rect,
    flags: u32,
}
#[repr(C)]
struct MouseHook {
    point: Point,
    mouse_data: u32,
    flags: u32,
    time: u32,
    extra_info: usize,
}
#[repr(C)]
#[derive(Default)]
struct Message {
    hwnd: isize,
    message: u32,
    wparam: usize,
    lparam: isize,
    time: u32,
    point: Point,
    private: u32,
}

thread_local! {
    static CAPTURE: RefCell<Option<(Arc<Shared>, ScrollAccumulator, ButtonTracker)>> = const { RefCell::new(None) };
}

fn wheel_direction(message: usize, delta: i32, flags: u32) -> Option<usize> {
    if flags & 0x03 != 0 || delta == 0 {
        return None;
    }
    match message {
        0x020A => Some(if delta > 0 { 0 } else { 1 }),
        0x020E => Some(if delta > 0 { 3 } else { 2 }),
        _ => None,
    }
}

#[link(name = "user32")]
extern "system" {
    fn SetWindowsHookExW(
        kind: i32,
        callback: unsafe extern "system" fn(i32, usize, isize) -> isize,
        module: *mut c_void,
        thread: u32,
    ) -> isize;
    fn UnhookWindowsHookEx(hook: isize) -> i32;
    fn CallNextHookEx(hook: isize, code: i32, wparam: usize, lparam: isize) -> isize;
    fn PeekMessageW(message: *mut Message, hwnd: isize, min: u32, max: u32, remove: u32) -> i32;
    fn TranslateMessage(message: *const Message) -> i32;
    fn DispatchMessageW(message: *const Message) -> isize;
    fn MsgWaitForMultipleObjectsEx(
        count: u32,
        handles: *const isize,
        milliseconds: u32,
        wake_mask: u32,
        flags: u32,
    ) -> u32;
    fn MonitorFromPoint(point: Point, flags: u32) -> isize;
    fn GetMonitorInfoW(monitor: isize, info: *mut MonitorInfo) -> i32;
}
#[link(name = "kernel32")]
extern "system" {
    fn GetModuleHandleW(name: *const u16) -> *mut c_void;
}

unsafe extern "system" fn callback(code: i32, wparam: usize, lparam: isize) -> isize {
    let consumed = std::panic::catch_unwind(|| {
        if code < 0 || lparam == 0 {
            return false;
        }
        let event = &*(lparam as *const MouseHook);
        // Includes this application's SendInput output and other synthetic input.
        if event.flags & 0x03 != 0
            || (!matches!(wparam, 0x0200 | 0x020A | 0x020E)
                && windows_button_event(wparam, event.mouse_data).is_none())
        {
            return false;
        }
        CAPTURE.with(|capture| {
            let Ok(mut capture) = capture.try_borrow_mut() else {
                return false;
            };
            let Some((shared, scroll, buttons)) = capture.as_mut() else {
                return false;
            };
            process_mouse_event(shared, scroll, buttons, wparam, event)
        })
    })
    .unwrap_or(false);
    if consumed {
        1
    } else {
        CallNextHookEx(0, code, wparam, lparam)
    }
}

fn process_mouse_event(
    shared: &Shared,
    scroll: &mut ScrollAccumulator,
    buttons: &mut ButtonTracker,
    wparam: usize,
    event: &MouseHook,
) -> bool {
    // Fast path for high-polling-rate WM_MOUSEMOVE: skip MonitorFromPoint /
    // GetMonitorInfoW completely when mouse mapping is inactive.
    if wparam == 0x0200 {
        if !shared.active.load(Ordering::Acquire) {
            scroll.reset();
            return false;
        }
        let edge = monitor_edge(shared, event.point);
        scroll.enter(edge);
        return false;
    }
    if let Some((button, down)) = windows_button_event(wparam, event.mouse_data) {
        if down && !shared.active.load(Ordering::Acquire) && !buttons.has_active_button(button) {
            return false;
        }
        let edge = if down {
            monitor_edge(shared, event.point)
        } else {
            None
        };
        return buttons.event(
            shared,
            button,
            down,
            edge,
            (event.point.x as f64, event.point.y as f64),
            Instant::now(),
        );
    }
    if !shared.active.load(Ordering::Acquire) {
        scroll.reset();
        return false;
    }
    let edge = monitor_edge(shared, event.point);
    scroll.enter(edge);
    let delta = (event.mouse_data >> 16) as i16 as i32;
    let Some(direction) = wheel_direction(wparam, delta, event.flags) else {
        return false;
    };
    scroll.scroll(shared, direction, delta.unsigned_abs() as f64 / 120.0)
}

fn monitor_edge(shared: &Shared, point: Point) -> Option<super::Edge> {
    let monitor = unsafe { MonitorFromPoint(point, 0) };
    let mut info = MonitorInfo {
        size: std::mem::size_of::<MonitorInfo>() as u32,
        monitor: Rect::default(),
        work: Rect::default(),
        flags: 0,
    };
    if monitor == 0 || unsafe { GetMonitorInfoW(monitor, &mut info) } == 0 {
        return None;
    }
    screen_edge(
        point.x as f64,
        point.y as f64,
        info.monitor.left as f64,
        info.monitor.top as f64,
        info.monitor.right as f64,
        info.monitor.bottom as f64,
        edge_width(shared),
    )
}

pub(super) fn run(shared: Arc<Shared>, ready_tx: SyncSender<bool>) {
    CAPTURE.with(|capture| {
        *capture.borrow_mut() = Some((
            Arc::clone(&shared),
            ScrollAccumulator::default(),
            ButtonTracker::default(),
        ))
    });
    let hook = unsafe { SetWindowsHookExW(14, callback, GetModuleHandleW(std::ptr::null()), 0) };
    if hook == 0 {
        log::error!(
            "Cannot install mouse hook: {}",
            std::io::Error::last_os_error()
        );
        CAPTURE.with(|capture| *capture.borrow_mut() = None);
        let _ = ready_tx.send(false);
        return;
    }
    shared.ready.store(true, Ordering::Release);
    let _ = ready_tx.send(true);
    while !shared.stop.load(Ordering::Acquire) {
        let mut message = Message::default();
        unsafe {
            while PeekMessageW(&mut message, 0, 0, 0, 1) != 0 {
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
        CAPTURE.with(|capture| {
            if let Ok(mut guard) = capture.try_borrow_mut() {
                if let Some((state, _, buttons)) = guard.as_mut() {
                    buttons.tick(state, Instant::now());
                }
            }
        });
        // Wake immediately for hook messages; the timeout only services button
        // gesture timers and shutdown when there is no incoming input.
        let waited = unsafe { MsgWaitForMultipleObjectsEx(0, std::ptr::null(), 5, 0x04ff, 0x0004) };
        if waited == u32::MAX {
            log::error!(
                "Mouse message wait failed: {}",
                std::io::Error::last_os_error()
            );
            break;
        }
    }
    shared.ready.store(false, Ordering::Release);
    unsafe {
        UnhookWindowsHookEx(hook);
    }
    CAPTURE.with(|capture| *capture.borrow_mut() = None);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_wheel_axes_have_distinct_signs_and_never_reconsume_injected_events() {
        assert_eq!(wheel_direction(0x020A, 120, 0), Some(0));
        assert_eq!(wheel_direction(0x020A, -120, 0), Some(1));
        assert_eq!(wheel_direction(0x020E, -120, 0), Some(2));
        assert_eq!(wheel_direction(0x020E, 120, 0), Some(3));
        for flag in [1, 2, 3] {
            assert_eq!(wheel_direction(0x020A, 120, flag), None);
        }
        assert_eq!(wheel_direction(0x020A, 0, 0), None);
        assert_eq!(wheel_direction(0x0200, 120, 0), None);
    }
}
