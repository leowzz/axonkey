use std::sync::atomic::{AtomicIsize, Ordering};
use windows::Win32::{
    Foundation::{LPARAM, LRESULT, WPARAM},
    System::LibraryLoader::GetModuleHandleW,
    UI::WindowsAndMessaging::{
        CallNextHookEx, SetWindowsHookExW, UnhookWindowsHookEx, HHOOK, KBDLLHOOKSTRUCT,
        LLKHF_INJECTED, WH_KEYBOARD_LL, WM_KEYDOWN, WM_SYSKEYDOWN,
    },
};

static ESCAPE_HOOK: AtomicIsize = AtomicIsize::new(0);

pub(super) fn install_escape_listener() {
    if ESCAPE_HOOK.load(Ordering::Acquire) != 0 {
        return;
    }
    // The overlay never takes keyboard focus; listen on Tauri's main message loop
    // ONLY while the overlay is open.
    let result = unsafe {
        GetModuleHandleW(None).and_then(|module| {
            SetWindowsHookExW(WH_KEYBOARD_LL, Some(on_keyboard), Some(module.into()), 0)
        })
    };
    match result {
        Ok(hook) => {
            let raw = hook.0 as isize;
            if ESCAPE_HOOK
                .compare_exchange(0, raw, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
            {
                unsafe {
                    let _ = UnhookWindowsHookEx(hook);
                }
            }
        }
        Err(error) => {
            log::warn!(target: "axonkey::quick_overlay", "Cannot listen for Escape: {error}");
        }
    }
}

pub(super) fn uninstall_escape_listener() {
    let raw = ESCAPE_HOOK.swap(0, Ordering::AcqRel);
    if raw != 0 {
        unsafe {
            let _ = UnhookWindowsHookEx(HHOOK(raw as *mut std::ffi::c_void));
        }
    }
}

unsafe extern "system" fn on_keyboard(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 && lparam.0 != 0 {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let event = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
            if is_physical_escape_press(wparam.0 as u32, event) {
                super::dismiss_on_escape();
            }
        }));
    }
    CallNextHookEx(None, code, wparam, lparam)
}

fn is_physical_escape_press(message: u32, event: &KBDLLHOOKSTRUCT) -> bool {
    matches!(message, WM_KEYDOWN | WM_SYSKEYDOWN)
        && event.vkCode == 0x1b
        && event.flags & LLKHF_INJECTED == Default::default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escape_dismissal_accepts_physical_presses_and_ignores_other_keys_releases_and_injection() {
        for (message, vk_code, flags, expected) in [
            (WM_KEYDOWN, 0x1b, Default::default(), true),
            (WM_SYSKEYDOWN, 0x1b, Default::default(), true),
            (WM_KEYDOWN, 0x41, Default::default(), false),
            (WM_KEYDOWN + 1, 0x1b, Default::default(), false),
            (WM_KEYDOWN, 0x1b, LLKHF_INJECTED, false),
        ] {
            let event = KBDLLHOOKSTRUCT {
                vkCode: vk_code,
                flags,
                ..Default::default()
            };
            assert_eq!(is_physical_escape_press(message, &event), expected);
        }
    }

    #[test]
    fn uninstall_escape_listener_is_idempotent_when_no_hook_installed() {
        uninstall_escape_listener();
        assert_eq!(ESCAPE_HOOK.load(Ordering::Acquire), 0);
    }
}
