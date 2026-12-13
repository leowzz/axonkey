//! In-memory session clipboard history monitor for the clipboard quick overlay.
use serde::Serialize;

pub(crate) const MAX_ENTRIES: usize = 30;
pub(crate) const MAX_ENTRY_BYTES: usize = 64 * 1024;
pub(crate) const ENTRY_TTL_MS: u64 = 30 * 60 * 1000;
#[cfg(not(test))]
const POLL_INTERVAL_MS: u64 = 400;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardEntry {
    pub text: String,
    pub copied_at_ms: u64,
}

#[derive(Default)]
pub(crate) struct HistoryStore {
    items: Vec<ClipboardEntry>,
}

impl HistoryStore {
    pub(crate) fn prune_expired(&mut self, now_ms: u64) {
        self.items
            .retain(|entry| now_ms.saturating_sub(entry.copied_at_ms) < ENTRY_TTL_MS);
    }

    pub(crate) fn push(&mut self, text: String, now_ms: u64) -> bool {
        self.prune_expired(now_ms);
        if text.trim().is_empty() || text.len() > MAX_ENTRY_BYTES {
            return false;
        }
        self.items.retain(|entry| entry.text != text);
        self.items.insert(
            0,
            ClipboardEntry {
                text,
                copied_at_ms: now_ms,
            },
        );
        self.items.truncate(MAX_ENTRIES);
        true
    }

    pub(crate) fn entries(&self) -> Vec<ClipboardEntry> {
        self.items.clone()
    }

    #[allow(dead_code)]
    pub(crate) fn entries_at(&mut self, now_ms: u64) -> Vec<ClipboardEntry> {
        self.prune_expired(now_ms);
        self.items.clone()
    }

    pub(crate) fn clear(&mut self) {
        self.items.clear();
    }
}

#[cfg(not(test))]
mod runtime {
    use super::*;
    use std::sync::{LazyLock, Mutex, Once};
    use std::time::Duration;

    #[derive(Default)]
    struct MonitorState {
        store: HistoryStore,
        last_change: Option<i64>,
    }

    static STATE: LazyLock<Mutex<MonitorState>> =
        LazyLock::new(|| Mutex::new(MonitorState::default()));
    static MONITOR_THREAD: Once = Once::new();

    #[cfg(target_os = "macos")]
    fn current_change_count() -> Option<i64> {
        unsafe extern "C" {
            fn axonkey_macos_clipboard_change_count() -> std::os::raw::c_long;
        }
        Some(unsafe { axonkey_macos_clipboard_change_count() as i64 })
    }

    #[cfg(target_os = "macos")]
    fn read_allowed_text() -> Option<(i64, Option<String>)> {
        unsafe extern "C" {
            fn axonkey_macos_clipboard_read_text_if_allowed(
                out_change_count: *mut std::os::raw::c_long,
                max_bytes: usize,
            ) -> *mut std::os::raw::c_char;
            fn axonkey_macos_clipboard_free_string(ptr: *mut std::os::raw::c_char);
        }
        let mut count: std::os::raw::c_long = -1;
        let ptr =
            unsafe { axonkey_macos_clipboard_read_text_if_allowed(&mut count, MAX_ENTRY_BYTES) };
        if count < 0 {
            if !ptr.is_null() {
                unsafe { axonkey_macos_clipboard_free_string(ptr) };
            }
            return None;
        }
        if ptr.is_null() {
            return Some((count as i64, None));
        }
        let text = unsafe { std::ffi::CStr::from_ptr(ptr) }
            .to_str()
            .ok()
            .map(str::to_owned);
        unsafe { axonkey_macos_clipboard_free_string(ptr) };
        Some((count as i64, text))
    }

    #[cfg(windows)]
    fn windows_clipboard_sequence() -> u32 {
        #[link(name = "user32")]
        unsafe extern "system" {
            fn GetClipboardSequenceNumber() -> u32;
        }
        unsafe { GetClipboardSequenceNumber() }
    }

    #[cfg(windows)]
    fn current_change_count() -> Option<i64> {
        Some(windows_clipboard_sequence() as i64)
    }

    #[cfg(windows)]
    fn read_allowed_text() -> Option<(i64, Option<String>)> {
        use std::ffi::c_void;
        use std::sync::OnceLock;

        const CF_UNICODETEXT: u32 = 13;

        #[link(name = "user32")]
        unsafe extern "system" {
            fn OpenClipboard(hwnd_new_owner: *mut c_void) -> i32;
            fn CloseClipboard() -> i32;
            fn RegisterClipboardFormatW(lpsz_format: *const u16) -> u32;
            fn IsClipboardFormatAvailable(format: u32) -> i32;
            fn GetClipboardData(u_format: u32) -> *mut c_void;
        }

        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GlobalLock(h_mem: *mut c_void) -> *mut c_void;
            fn GlobalUnlock(h_mem: *mut c_void) -> i32;
            fn GlobalSize(h_mem: *mut c_void) -> usize;
        }

        struct ClipboardGuard;
        impl Drop for ClipboardGuard {
            fn drop(&mut self) {
                unsafe {
                    CloseClipboard();
                }
            }
        }

        struct GlobalLockGuard(*mut c_void);
        impl Drop for GlobalLockGuard {
            fn drop(&mut self) {
                if !self.0.is_null() {
                    unsafe {
                        GlobalUnlock(self.0);
                    }
                }
            }
        }

        fn register_format(name: &str) -> u32 {
            let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
            unsafe { RegisterClipboardFormatW(wide.as_ptr()) }
        }

        static FMT_EXCLUDE_MONITOR: OnceLock<u32> = OnceLock::new();
        static FMT_CAN_INCLUDE_HISTORY: OnceLock<u32> = OnceLock::new();
        static FMT_VIEWER_IGNORE: OnceLock<u32> = OnceLock::new();

        let seq_before = windows_clipboard_sequence();
        if unsafe { OpenClipboard(std::ptr::null_mut()) } == 0 {
            return None;
        }
        let _clip_guard = ClipboardGuard;

        let fmt_exclude = *FMT_EXCLUDE_MONITOR
            .get_or_init(|| register_format("ExcludeClipboardContentFromMonitorProcessing"));
        if fmt_exclude != 0 && unsafe { IsClipboardFormatAvailable(fmt_exclude) } != 0 {
            return Some((seq_before as i64, None));
        }

        let fmt_viewer_ignore =
            *FMT_VIEWER_IGNORE.get_or_init(|| register_format("Clipboard Viewer Ignore"));
        if fmt_viewer_ignore != 0 && unsafe { IsClipboardFormatAvailable(fmt_viewer_ignore) } != 0 {
            return Some((seq_before as i64, None));
        }

        let fmt_can_history = *FMT_CAN_INCLUDE_HISTORY
            .get_or_init(|| register_format("CanIncludeInClipboardHistory"));
        if fmt_can_history != 0 && unsafe { IsClipboardFormatAvailable(fmt_can_history) } != 0 {
            let handle = unsafe { GetClipboardData(fmt_can_history) };
            if !handle.is_null() {
                let size = unsafe { GlobalSize(handle) };
                if size >= std::mem::size_of::<u32>() {
                    let ptr = unsafe { GlobalLock(handle) };
                    if !ptr.is_null() {
                        let _lock_guard = GlobalLockGuard(handle);
                        let allow = unsafe { std::ptr::read_unaligned(ptr.cast::<u32>()) };
                        if allow == 0 {
                            return Some((seq_before as i64, None));
                        }
                    }
                }
            }
        }

        if unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT) } == 0 {
            return Some((seq_before as i64, None));
        }

        let handle = unsafe { GetClipboardData(CF_UNICODETEXT) };
        if handle.is_null() {
            return Some((seq_before as i64, None));
        }
        let byte_size = unsafe { GlobalSize(handle) };
        let max_u16_len = byte_size / 2;
        if max_u16_len == 0 {
            return Some((seq_before as i64, None));
        }
        let ptr = unsafe { GlobalLock(handle) };
        if ptr.is_null() {
            return Some((seq_before as i64, None));
        }
        let _lock_guard = GlobalLockGuard(handle);

        // Cap scanned UTF-16 code units to avoid copying huge clipboard payloads.
        let scan_cap = max_u16_len.min(MAX_ENTRY_BYTES + 1);
        let raw_slice = unsafe { std::slice::from_raw_parts(ptr.cast::<u16>(), scan_cap) };
        let nul_pos = raw_slice.iter().position(|&c| c == 0);
        let text = match nul_pos {
            Some(len) => {
                let decoded = String::from_utf16_lossy(&raw_slice[..len]);
                (decoded.len() <= MAX_ENTRY_BYTES).then_some(decoded)
            }
            None => {
                // No NUL found within scan_cap -> either oversized or unterminated.
                if max_u16_len > MAX_ENTRY_BYTES {
                    None
                } else {
                    let decoded = String::from_utf16_lossy(raw_slice);
                    (decoded.len() <= MAX_ENTRY_BYTES).then_some(decoded)
                }
            }
        };

        drop(_lock_guard);
        drop(_clip_guard);

        let seq_after = windows_clipboard_sequence();
        if seq_after != seq_before {
            return None;
        }
        Some((seq_after as i64, text))
    }

    #[cfg(not(any(target_os = "macos", windows)))]
    fn current_change_count() -> Option<i64> {
        None
    }

    #[cfg(not(any(target_os = "macos", windows)))]
    fn read_allowed_text() -> Option<(i64, Option<String>)> {
        None
    }

    pub fn initialize(_app: &tauri::AppHandle) {
        sync_now();
        MONITOR_THREAD.call_once(|| {
            if let Err(error) = std::thread::Builder::new()
                .name("axonkey-clipboard-monitor".into())
                .spawn(|| loop {
                    std::thread::sleep(Duration::from_millis(POLL_INTERVAL_MS));
                    sync_now();
                })
            {
                log::warn!(
                    target: "axonkey::clipboard",
                    "Cannot start clipboard history monitor: {error}"
                );
            }
        });
    }

    pub fn sync_now() {
        let now = crate::now_ms();
        let Some(count) = current_change_count() else {
            STATE
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .store
                .prune_expired(now);
            return;
        };
        let unchanged = {
            let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
            guard.store.prune_expired(now);
            guard.last_change == Some(count)
        };
        if unchanged {
            return;
        }
        let Some((actual_count, maybe_text)) = read_allowed_text() else {
            return;
        };
        let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
        guard.last_change = Some(actual_count);
        if let Some(text) = maybe_text {
            guard.store.push(text, crate::now_ms());
        } else {
            guard.store.prune_expired(crate::now_ms());
        }
    }

    pub fn entries() -> Vec<ClipboardEntry> {
        let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
        guard.store.entries_at(crate::now_ms())
    }

    pub fn clear() {
        let current = current_change_count();
        let mut guard = STATE.lock().unwrap_or_else(|e| e.into_inner());
        guard.store.clear();
        if let Some(count) = current {
            guard.last_change = Some(count);
        }
    }

    #[allow(dead_code)]
    pub(crate) fn clear_all() {
        clear();
    }
}

#[cfg(test)]
mod runtime {
    use super::*;
    use std::cell::RefCell;

    thread_local! {
        static TEST_STORE: RefCell<HistoryStore> = RefCell::new(HistoryStore::default());
    }

    #[allow(dead_code)]
    pub fn initialize(_app: &tauri::AppHandle) {}

    pub fn sync_now() {}

    pub fn entries() -> Vec<ClipboardEntry> {
        TEST_STORE.with(|store| store.borrow().entries())
    }

    pub fn clear() {
        TEST_STORE.with(|store| store.borrow_mut().clear());
    }

    pub(crate) fn clear_all() {
        clear();
    }

    pub fn set_entries_for_test(items: Vec<String>) {
        TEST_STORE.with(|store| {
            let mut store = store.borrow_mut();
            store.clear();
            let count = items.len();
            for (idx, text) in items.into_iter().rev().enumerate() {
                store.push(text, (idx + 1) as u64 * 100);
            }
            let _ = count;
        });
    }
}

#[allow(unused_imports)]
pub(crate) use runtime::clear_all;
#[cfg(test)]
pub use runtime::set_entries_for_test;
pub use runtime::{clear, entries, initialize, sync_now};

#[tauri::command]
pub async fn clear_clipboard_history(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "main" && window.label() != "quick-overlay" {
        return Err("Invalid window".into());
    }
    clear();
    let _ = crate::quick_overlay::close_if_clipboard_mode();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_store_deduplicates_mru_rejects_blank_or_oversized_and_caps_at_30() {
        let mut store = HistoryStore::default();
        assert!(!store.push(String::new(), 1));
        assert!(!store.push("   \n\t  ".into(), 2));
        assert!(!store.push("a".repeat(MAX_ENTRY_BYTES + 1), 3));
        assert!(store.entries().is_empty());

        assert!(store.push("first".into(), 10));
        assert!(store.push("second".into(), 20));
        assert!(store.push("first".into(), 30));
        let listed = store.entries();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].text, "first");
        assert_eq!(listed[0].copied_at_ms, 30);
        assert_eq!(listed[1].text, "second");

        for i in 0..35 {
            assert!(store.push(format!("item-{i}"), 100 + i as u64));
        }
        let capped = store.entries();
        assert_eq!(capped.len(), MAX_ENTRIES);
        assert_eq!(capped[0].text, "item-34");
        assert_eq!(capped[MAX_ENTRIES - 1].text, "item-5");

        store.clear();
        assert!(store.entries().is_empty());
    }

    #[test]
    fn test_runtime_entries_preserve_newest_first_order_and_clear() {
        set_entries_for_test(vec!["latest".into(), "older".into(), "oldest".into()]);
        let items: Vec<String> = entries().into_iter().map(|entry| entry.text).collect();
        assert_eq!(items, vec!["latest", "older", "oldest"]);
        clear_all();
        assert!(entries().is_empty());
    }

    #[test]
    fn history_store_expires_entries_past_30_minute_ttl() {
        let mut store = HistoryStore::default();
        assert!(store.push("old-secret".into(), 1_000));
        assert!(store.push("fresh-text".into(), 1_000 + ENTRY_TTL_MS - 1_000));

        // At 1_000 + ENTRY_TTL_MS, "old-secret" is expired while "fresh-text" remains valid.
        let remaining = store.entries_at(1_000 + ENTRY_TTL_MS);
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].text, "fresh-text");

        // Pushing after TTL also prunes stale entries.
        assert!(store.push("newest".into(), 1_000 + ENTRY_TTL_MS * 2));
        let listed = store.entries();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].text, "newest");
    }
}
