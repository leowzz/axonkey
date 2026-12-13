use super::{
    CaptureAncestorNode, CaptureCandidate, CaptureDriverActionResult, CaptureGattInfo,
    CaptureSafetyTier,
};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    LazyLock, Mutex, OnceLock,
};

const CAUTION_ATTACH_CONFIRM_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);
const PENDING_ATTACH_MARKER_FILENAME: &str = "axonkey-capture-pending-attach.json";

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingAttachMarker {
    instance_id: String,
    attached_at_ms: u64,
    #[serde(default)]
    resource_dir: Option<String>,
}

struct PendingAttachWatchdog {
    token: u64,
    instance_id: String,
}

static STATE_DIR: OnceLock<PathBuf> = OnceLock::new();
static WATCHDOG_TOKEN: AtomicU64 = AtomicU64::new(1);
static ACTIVE_WATCHDOG: LazyLock<Mutex<Option<PendingAttachWatchdog>>> =
    LazyLock::new(|| Mutex::new(None));

pub(crate) fn set_state_dir(dir: PathBuf) {
    let _ = STATE_DIR.set(dir);
}

fn pending_attach_marker_path() -> PathBuf {
    STATE_DIR
        .get()
        .cloned()
        .unwrap_or_else(std::env::temp_dir)
        .join(PENDING_ATTACH_MARKER_FILENAME)
}

fn write_pending_attach_marker(marker_path: &Path, instance_id: &str, resource_dir: Option<&Path>) {
    if let Some(parent) = marker_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let marker = PendingAttachMarker {
        instance_id: instance_id.to_string(),
        attached_at_ms: crate::now_ms(),
        resource_dir: resource_dir.map(|p| p.to_string_lossy().into_owned()),
    };
    if let Ok(json) = serde_json::to_vec(&marker) {
        let _ = std::fs::write(marker_path, json);
    }
}

fn read_pending_attach_marker(marker_path: &Path) -> Option<PendingAttachMarker> {
    let bytes = std::fs::read(marker_path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn clear_pending_attach_marker(marker_path: &Path) {
    let _ = std::fs::remove_file(marker_path);
}

#[cfg(target_os = "windows")]
fn arm_caution_attach_watchdog(
    instance_id: String,
    resource_dir: Option<PathBuf>,
    log_path: Option<PathBuf>,
) {
    let marker_path = pending_attach_marker_path();
    write_pending_attach_marker(&marker_path, &instance_id, resource_dir.as_deref());
    let token = WATCHDOG_TOKEN.fetch_add(1, Ordering::AcqRel);
    {
        let mut guard = ACTIVE_WATCHDOG.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(PendingAttachWatchdog {
            token,
            instance_id: instance_id.clone(),
        });
    }
    let _ = std::thread::Builder::new()
        .name("Axonkey Capture Attach Watchdog".into())
        .spawn(move || {
            std::thread::sleep(CAUTION_ATTACH_CONFIRM_TIMEOUT);
            let should_rollback = {
                let mut guard = ACTIVE_WATCHDOG.lock().unwrap_or_else(|e| e.into_inner());
                if guard.as_ref().is_some_and(|w| {
                    w.token == token && w.instance_id.eq_ignore_ascii_case(&instance_id)
                }) {
                    *guard = None;
                    true
                } else {
                    false
                }
            };
            if should_rollback {
                log::warn!(
                    target: "axonkey::capture",
                    "Caution device driver attach for {} was not confirmed within {}s; rolling back automatically",
                    instance_id,
                    CAUTION_ATTACH_CONFIRM_TIMEOUT.as_secs()
                );
                let _ = super::session::stop_global_session();
                match detach_driver(&instance_id, resource_dir.as_deref(), log_path.as_deref()) {
                    Ok(_) => clear_pending_attach_marker(&marker_path),
                    Err(error) => {
                        log::error!(
                            target: "axonkey::capture",
                            "Automatic rollback detach failed for {}: {error}",
                            instance_id
                        );
                    }
                }
            }
        });
}

pub(crate) fn confirm_driver_attach(instance_id: Option<&str>) -> bool {
    let marker_path = pending_attach_marker_path();
    let cleared_memory = {
        let mut guard = ACTIVE_WATCHDOG.lock().unwrap_or_else(|e| e.into_inner());
        let matches = guard.as_ref().is_some_and(|w| {
            instance_id.is_none_or(|id| w.instance_id.eq_ignore_ascii_case(id.trim()))
        });
        if matches {
            *guard = None;
            true
        } else {
            false
        }
    };
    let cleared_disk = match read_pending_attach_marker(&marker_path) {
        Some(marker)
            if instance_id.is_none_or(|id| marker.instance_id.eq_ignore_ascii_case(id.trim())) =>
        {
            clear_pending_attach_marker(&marker_path);
            true
        }
        _ => false,
    };
    cleared_memory || cleared_disk
}

pub(crate) fn recover_unconfirmed_driver_attach(resource_dir: Option<&Path>) {
    let marker_path = pending_attach_marker_path();
    let Some(marker) = read_pending_attach_marker(&marker_path) else {
        return;
    };
    clear_pending_attach_marker(&marker_path);
    #[cfg(target_os = "windows")]
    {
        let res_dir = resource_dir
            .map(Path::to_path_buf)
            .or_else(|| marker.resource_dir.map(PathBuf::from));
        let instance_id = marker.instance_id;
        log::warn!(
            target: "axonkey::capture",
            "Detected unconfirmed Caution driver attach marker for {} after previous crash/restart; rolling back",
            instance_id
        );
        let _ = std::thread::Builder::new()
            .name("Axonkey Capture Crash Rollback".into())
            .spawn(move || {
                if let Err(error) = detach_driver(&instance_id, res_dir.as_deref(), None) {
                    log::error!(
                        target: "axonkey::capture",
                        "Failed to roll back unconfirmed driver attach for {}: {error}",
                        instance_id
                    );
                }
            });
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (resource_dir, marker);
    }
}

#[derive(Clone, Debug, Default)]
pub(crate) struct RawCandidateNode {
    pub instance_id: String,
    pub hardware_id: String,
    pub parent_chain: Vec<String>,
    pub ancestors: Vec<CaptureAncestorNode>,
    pub name: String,
    pub product_name: Option<String>,
    pub manufacturer_name: Option<String>,
    pub bluetooth_address: Option<String>,
    pub present: bool,
    pub bound: bool,
    pub recovery_active: bool,
    pub is_keyboard_class: bool,
    pub is_mouse_class: bool,
    pub vid: Option<u16>,
    pub pid: Option<u16>,
    pub usage_page: Option<u16>,
    pub usage: Option<u16>,
}

pub fn list_candidates(include_gatt: bool) -> Result<Vec<CaptureCandidate>, String> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::list_candidates(include_gatt)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = include_gatt;
        non_windows_impl::list_candidates()
    }
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
pub(crate) fn filter_bound_quarbor_candidates(
    candidates: Vec<CaptureCandidate>,
) -> Vec<CaptureCandidate> {
    candidates
        .into_iter()
        .filter(|candidate| candidate.bound_to_quarbor || candidate.recovery_active)
        .collect()
}

pub fn list_bound_quarbor_candidates() -> Result<Vec<CaptureCandidate>, String> {
    #[cfg(target_os = "windows")]
    {
        Ok(filter_bound_quarbor_candidates(
            windows_impl::list_candidates(false)?,
        ))
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(Vec::new())
    }
}

pub(crate) fn attach_driver(
    instance_id: &str,
    allow_caution: bool,
    allow_primary_input: bool,
    resource_dir: Option<&Path>,
    log_path: Option<&Path>,
) -> Result<CaptureDriverActionResult, String> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::attach_driver(
            instance_id,
            allow_caution,
            allow_primary_input,
            resource_dir,
            log_path,
        )
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (
            instance_id,
            allow_caution,
            allow_primary_input,
            resource_dir,
            log_path,
        );
        Err("当前系统无需挂载 Quarbor 驱动，可直接开启输入采集会话。".into())
    }
}

pub(crate) fn detach_driver(
    instance_id: &str,
    resource_dir: Option<&Path>,
    log_path: Option<&Path>,
) -> Result<CaptureDriverActionResult, String> {
    #[cfg(target_os = "windows")]
    {
        windows_impl::detach_driver(instance_id, resource_dir, log_path)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (instance_id, resource_dir, log_path);
        Err("当前系统未使用 Quarbor 驱动。".into())
    }
}

pub(crate) fn classify_and_build_candidates(
    raw_nodes: Vec<RawCandidateNode>,
) -> Vec<CaptureCandidate> {
    let physical_keyboard_count = count_physical_keyboards(&raw_nodes);
    let hid_parent_ids = collect_hid_parent_ids(&raw_nodes);
    let folded_nodes = fold_ble_hogp_children(raw_nodes);

    let mut candidates = Vec::new();
    for node in folded_nodes {
        if !node.present && !node.bound && !node.recovery_active {
            continue;
        }
        if is_hard_excluded(&node) {
            continue;
        }
        if is_superseded_bus_wrapper(&node, &hid_parent_ids) {
            continue;
        }
        let transport = infer_transport(&node);
        let (vid, pid) = resolve_vid_pid(&node);
        let (safety_tier, safety_reason) =
            classify_safety(&node, &transport, physical_keyboard_count);
        let display_name = choose_display_name(&node, vid, pid);
        let address = node
            .bluetooth_address
            .clone()
            .or_else(|| extract_ble_address(&node.instance_id))
            .map(|raw| format_mac_colon(&raw));
        let registered_kind =
            detect_registered_kind(&node.instance_id, vid, pid, node.usage_page, node.usage);
        let gatt_info = address.map(|bluetooth_address| CaptureGattInfo {
            manufacturer: node.manufacturer_name.clone(),
            model_number: None,
            software_revision: None,
            bluetooth_address: Some(bluetooth_address),
        });

        candidates.push(CaptureCandidate {
            target_id: make_target_id(&transport, &node.instance_id),
            display_name,
            transport,
            instance_id: node.instance_id,
            vid,
            pid,
            usage_page: node.usage_page,
            usage: node.usage,
            bound_to_quarbor: node.bound,
            recovery_active: node.recovery_active,
            registered_kind,
            safety_tier,
            safety_reason,
            gatt_info,
            ancestors: node.ancestors,
        });
    }

    candidates.sort_by(|left, right| {
        let left_bound = left.bound_to_quarbor || left.recovery_active;
        let right_bound = right.bound_to_quarbor || right.recovery_active;
        right_bound
            .cmp(&left_bound)
            .then_with(|| tier_rank(left.safety_tier).cmp(&tier_rank(right.safety_tier)))
            .then_with(|| left.display_name.cmp(&right.display_name))
            .then_with(|| left.instance_id.cmp(&right.instance_id))
    });
    candidates
}

fn tier_rank(tier: CaptureSafetyTier) -> u8 {
    match tier {
        CaptureSafetyTier::Safe => 0,
        CaptureSafetyTier::Caution => 1,
        CaptureSafetyTier::Blocked => 2,
    }
}

pub(crate) fn is_hard_excluded_id(id: &str, hardware_id: &str) -> bool {
    let upper = id.trim().to_ascii_uppercase();
    let hw_upper = hardware_id.trim().to_ascii_uppercase();
    upper.is_empty()
        || upper.starts_with("ROOT\\QUARBORUNIVERSALKEYBOARDOUTPUT")
        || upper.starts_with("QUARBOR\\")
        || upper.starts_with("ROOT\\")
        || upper.starts_with("SWD\\")
        || upper.starts_with("VHF\\")
        || upper.starts_with("UMB\\")
        || upper.starts_with("ACPI\\")
        || upper.starts_with("HID\\VIRTUAL")
        || upper.contains("PNP03")
        || upper.contains("PNP0F")
        || hw_upper.starts_with("QUARBOR\\")
        || hw_upper.starts_with("ACPI\\")
        || hw_upper.contains("PNP03")
        || hw_upper.contains("PNP0F")
}

fn is_virtual_ancestor(parent: &str) -> bool {
    let p = parent.to_ascii_uppercase();
    // Physical hardware on Windows ascends through ROOT\ACPI_HAL\0000 (and USB/IP uses ROOT\USB\).
    // Exclude software/virtual input buses without dropping physical devices.
    p.starts_with("QUARBOR\\")
        || p.starts_with("SWD\\")
        || p.starts_with("VHF\\")
        || p.starts_with("UMB\\")
        || p.starts_with("ROOT\\QUARBOR")
        || p.starts_with("ROOT\\SYSTEM\\")
        || p.starts_with("ROOT\\RDPBUS\\")
        || p.starts_with("ROOT\\DEVGEN\\")
        || p.starts_with("ROOT\\UMBUS\\")
}

fn is_virtual_node(node: &RawCandidateNode) -> bool {
    let upper = node.instance_id.to_ascii_uppercase();
    upper.starts_with("ROOT\\")
        || upper.starts_with("QUARBOR\\")
        || upper.starts_with("SWD\\")
        || upper.starts_with("VHF\\")
        || upper.starts_with("UMB\\")
        || upper.starts_with("HID\\VIRTUAL")
        || node
            .parent_chain
            .iter()
            .any(|parent| is_virtual_ancestor(parent))
}

fn collect_hid_parent_ids(raw_nodes: &[RawCandidateNode]) -> BTreeSet<String> {
    let mut parents = BTreeSet::new();
    for node in raw_nodes {
        if !node.present || is_virtual_node(node) {
            continue;
        }
        if node.instance_id.to_ascii_uppercase().starts_with("HID\\") {
            for parent in &node.parent_chain {
                parents.insert(parent.to_ascii_uppercase());
            }
        }
    }
    parents
}

fn is_superseded_bus_wrapper(node: &RawCandidateNode, hid_parent_ids: &BTreeSet<String>) -> bool {
    if node.bound || node.recovery_active {
        return false;
    }
    let upper = node.instance_id.to_ascii_uppercase();
    (upper.starts_with("USB\\") || upper.starts_with("BTHENUM\\"))
        && hid_parent_ids.contains(&upper)
}

fn is_hard_excluded(node: &RawCandidateNode) -> bool {
    if is_hard_excluded_id(&node.instance_id, &node.hardware_id) || is_virtual_node(node) {
        return true;
    }
    if node.usage_page == Some(0x0D) && node.usage == Some(0x05) {
        return true;
    }
    let has_external_bus = node.instance_id.to_ascii_uppercase().starts_with("BTH")
        || node.parent_chain.iter().any(|parent| {
            let p = parent.to_ascii_uppercase();
            p.starts_with("USB\\") || p.starts_with("BTH") || p.starts_with("PCI\\")
        });
    let has_acpi_parent = node.parent_chain.iter().any(|parent| {
        let p = parent.to_ascii_uppercase();
        p.starts_with("ACPI\\") && !p.starts_with("ACPI\\PNP0A")
    });
    has_acpi_parent && !has_external_bus
}

fn is_ble_hogp_id(id: &str) -> bool {
    let upper = id.to_ascii_uppercase();
    upper.starts_with("BTHLEDEVICE\\")
        || crate::devices::shared::bluetooth_hid_service(&upper).is_some()
}

fn is_keyboard_node(node: &RawCandidateNode) -> bool {
    node.is_keyboard_class || (node.usage_page == Some(0x01) && node.usage == Some(0x06))
}

fn is_mouse_node(node: &RawCandidateNode) -> bool {
    node.is_mouse_class
        || (node.usage_page == Some(0x01) && matches!(node.usage, Some(0x01 | 0x02)))
}

fn count_physical_keyboards(raw_nodes: &[RawCandidateNode]) -> usize {
    let mut containers = BTreeSet::new();
    for node in raw_nodes {
        if !node.present || is_virtual_node(node) {
            continue;
        }
        // BLE HOGP remotes declare keyboard collections for D-pad keys, so they
        // must never count as a replacement typing keyboard for a sole USB keyboard.
        if is_ble_hogp_id(&node.instance_id)
            || node
                .parent_chain
                .iter()
                .any(|parent| is_ble_hogp_id(parent))
        {
            continue;
        }
        if is_keyboard_node(node) {
            containers.insert(keyboard_container_key(node));
        }
    }
    containers.len()
}

fn keyboard_container_key(node: &RawCandidateNode) -> String {
    let upper = node.instance_id.to_ascii_uppercase();
    if upper.starts_with("ACPI\\")
        || upper.contains("PNP03")
        || node.hardware_id.to_ascii_uppercase().contains("PNP03")
    {
        return "INTERNAL_KEYBOARD".into();
    }
    if let Some(address) = &node.bluetooth_address {
        return format!("BT:{}", address.to_ascii_uppercase());
    }
    for parent in &node.parent_chain {
        let p = parent.to_ascii_uppercase();
        if p.starts_with("USB\\") && !p.contains("&MI_") {
            return p;
        }
        if p.starts_with("BTHENUM\\DEV_") {
            return p;
        }
    }
    if let (Some(vid), Some(pid)) = resolve_vid_pid(node) {
        return format!("VID:{vid:04X}:PID:{pid:04X}");
    }
    upper
}

fn fold_ble_hogp_children(raw_nodes: Vec<RawCandidateNode>) -> Vec<RawCandidateNode> {
    let mut ble_parents: BTreeMap<String, RawCandidateNode> = BTreeMap::new();
    let mut others = Vec::new();
    let mut ble_children = Vec::new();

    for node in raw_nodes {
        if is_ble_hogp_id(&node.instance_id) {
            ble_parents.insert(node.instance_id.to_ascii_uppercase(), node);
        } else if let Some(ble_parent) = node
            .parent_chain
            .iter()
            .find(|parent| is_ble_hogp_id(parent))
            .cloned()
        {
            ble_children.push((ble_parent, node));
        } else {
            others.push(node);
        }
    }

    for (ble_parent_id, child) in ble_children {
        let child_is_keyboard = is_keyboard_node(&child);
        let child_is_mouse = is_mouse_node(&child);
        let key = ble_parent_id.to_ascii_uppercase();
        let entry = ble_parents.entry(key).or_insert_with(|| RawCandidateNode {
            instance_id: ble_parent_id.clone(),
            hardware_id: ble_parent_id.clone(),
            parent_chain: child
                .parent_chain
                .iter()
                .filter(|p| !p.eq_ignore_ascii_case(&ble_parent_id))
                .cloned()
                .collect(),
            ancestors: child
                .ancestors
                .iter()
                .filter(|a| !a.id.eq_ignore_ascii_case(&ble_parent_id))
                .cloned()
                .collect(),
            name: child.name.clone(),
            product_name: child.product_name.clone(),
            manufacturer_name: child.manufacturer_name.clone(),
            bluetooth_address: child.bluetooth_address.clone(),
            present: child.present,
            bound: child.bound,
            recovery_active: child.recovery_active,
            is_keyboard_class: child_is_keyboard,
            is_mouse_class: child_is_mouse,
            vid: child.vid,
            pid: child.pid,
            usage_page: child.usage_page,
            usage: child.usage,
        });
        entry.present |= child.present;
        entry.is_keyboard_class |= child_is_keyboard;
        entry.is_mouse_class |= child_is_mouse;
        if entry.product_name.is_none() {
            entry.product_name = child.product_name;
        }
        if entry.manufacturer_name.is_none() {
            entry.manufacturer_name = child.manufacturer_name;
        }
        if entry.vid.is_none() {
            entry.vid = child.vid;
        }
        if entry.pid.is_none() {
            entry.pid = child.pid;
        }
        if should_prefer_usage(entry.usage_page, entry.usage, child.usage_page, child.usage) {
            entry.usage_page = child.usage_page;
            entry.usage = child.usage;
        }
        if is_generic_windows_name(&entry.name) && !is_generic_windows_name(&child.name) {
            entry.name = child.name;
        }
    }

    let mut combined: Vec<RawCandidateNode> = ble_parents.into_values().collect();
    combined.extend(others);
    combined
}

fn should_prefer_usage(
    current_page: Option<u16>,
    current_usage: Option<u16>,
    next_page: Option<u16>,
    next_usage: Option<u16>,
) -> bool {
    if current_page.is_none() && next_page.is_some() {
        return true;
    }
    let rank = |page: Option<u16>, usage: Option<u16>| match (page, usage) {
        (Some(0x01), Some(0x01 | 0x02)) => 4,
        (Some(0x0C), _) => 3,
        (Some(0x01), Some(0x06)) => 2,
        (Some(p), _) if p >= 0xFF00 => 2,
        (Some(_), _) => 1,
        _ => 0,
    };
    rank(next_page, next_usage) > rank(current_page, current_usage)
}

fn infer_transport(node: &RawCandidateNode) -> String {
    let upper = node.instance_id.to_ascii_uppercase();
    if is_ble_hogp_id(&upper)
        || upper.contains("{00001812-0000-1000-8000-00805F9B34FB}")
        || node.parent_chain.iter().any(|p| is_ble_hogp_id(p))
    {
        return "bluetooth-le".into();
    }
    if upper.starts_with("BTHENUM\\")
        || upper.contains("{00001124-0000-1000-8000-00805F9B34FB}")
        || node.bluetooth_address.is_some()
        || node
            .parent_chain
            .iter()
            .any(|p| p.to_ascii_uppercase().starts_with("BTHENUM\\"))
    {
        return "bluetooth-hid".into();
    }
    if upper.starts_with("USB\\")
        || node
            .parent_chain
            .iter()
            .any(|p| p.to_ascii_uppercase().starts_with("USB\\"))
    {
        return "usb-hid".into();
    }
    "hid".into()
}

fn classify_safety(
    node: &RawCandidateNode,
    transport: &str,
    physical_keyboard_count: usize,
) -> (CaptureSafetyTier, Option<String>) {
    if is_mouse_node(node) {
        return (
            CaptureSafetyTier::Blocked,
            Some("鼠标或指针设备禁止挂载拦截驱动，避免失去界面点击能力。".into()),
        );
    }
    if transport == "bluetooth-le" {
        if is_keyboard_node(node) && physical_keyboard_count == 0 {
            return (
                CaptureSafetyTier::Caution,
                Some(
                    "当前未检测到其他实体键盘；若该蓝牙设备是主输入键盘，挂载拦截驱动后会暂停原按键输入。"
                        .into(),
                ),
            );
        }
        return (CaptureSafetyTier::Safe, None);
    }
    if is_keyboard_node(node) {
        if physical_keyboard_count <= 1 {
            return (
                CaptureSafetyTier::Blocked,
                Some("当前仅检测到这一把实体键盘，禁止挂载拦截驱动以免锁死主输入。".into()),
            );
        }
        return (
            CaptureSafetyTier::Caution,
            Some(
                "挂载拦截驱动后该键盘的系统原按键将暂停，请确认另一把主键盘与鼠标正常可用。".into(),
            ),
        );
    }
    (CaptureSafetyTier::Safe, None)
}

pub(crate) fn parse_hex_token_after(text: &str, key: &str) -> Option<u32> {
    let upper = text.to_ascii_uppercase();
    let tokens: Vec<&str> = upper
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .filter(|token| !token.is_empty())
        .collect();
    tokens.windows(2).find_map(|pair| {
        (pair[0] == key)
            .then(|| u32::from_str_radix(pair[1], 16).ok())
            .flatten()
    })
}

fn resolve_vid_pid(node: &RawCandidateNode) -> (Option<u16>, Option<u16>) {
    let vid = node
        .vid
        .or_else(|| parse_hex_token_after(&node.instance_id, "VID").map(|v| v as u16))
        .or_else(|| parse_hex_token_after(&node.hardware_id, "VID").map(|v| v as u16));
    let pid = node
        .pid
        .or_else(|| parse_hex_token_after(&node.instance_id, "PID").map(|v| v as u16))
        .or_else(|| parse_hex_token_after(&node.hardware_id, "PID").map(|v| v as u16));
    (vid, pid)
}

pub(crate) fn extract_ble_address(instance_id: &str) -> Option<String> {
    let upper = instance_id.to_ascii_uppercase();
    let service = crate::devices::shared::bluetooth_hid_service(&upper)?;
    let head = service.split('\\').next()?;
    let candidate = head.rsplit('_').next()?;
    (candidate.len() == 12 && candidate.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| candidate.to_string())
}

fn format_mac_colon(address: &str) -> String {
    let hex: String = address
        .chars()
        .filter(|ch| ch.is_ascii_hexdigit())
        .flat_map(|ch| ch.to_uppercase())
        .collect();
    if hex.len() == 12 {
        hex.as_bytes()
            .chunks(2)
            .map(|pair| std::str::from_utf8(pair).unwrap_or_default())
            .collect::<Vec<_>>()
            .join(":")
    } else {
        address.to_string()
    }
}

fn is_generic_windows_name(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "hid keyboard device"
            | "hid-compliant consumer control device"
            | "hid-compliant vendor-defined device"
            | "hid-compliant system controller"
            | "hid-compliant device"
            | "usb input device"
            | "bluetooth le generic attribute service"
            | "bluetooth low energy gatt compliant hid device"
    ) || trimmed.contains("符合 HID 标准")
        || trimmed.contains("HID Keyboard Device")
        || trimmed.contains("蓝牙低功耗 GATT 兼容 HID 设备")
}

fn choose_display_name(node: &RawCandidateNode, vid: Option<u16>, pid: Option<u16>) -> String {
    if let Some(product) = node
        .product_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty() && !is_generic_windows_name(name))
    {
        return product.to_string();
    }
    if !node.name.trim().is_empty() && !is_generic_windows_name(&node.name) {
        return node.name.trim().to_string();
    }
    if !node.name.trim().is_empty() {
        if let (Some(v), Some(p)) = (vid, pid) {
            return format!("{} ({v:04X}:{p:04X})", node.name.trim());
        }
        return node.name.trim().to_string();
    }
    if let (Some(v), Some(p)) = (vid, pid) {
        return format!("HID 设备 ({v:04X}:{p:04X})");
    }
    node.instance_id.clone()
}

fn make_target_id(transport: &str, instance_id: &str) -> String {
    let mut hash = 0xcbf29ce484222325u64;
    for byte in instance_id.to_ascii_uppercase().as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{transport}:{hash:016x}")
}

fn detect_registered_kind(
    instance_id: &str,
    vid: Option<u16>,
    pid: Option<u16>,
    usage_page: Option<u16>,
    usage: Option<u16>,
) -> Option<String> {
    use crate::devices::descriptor_registry::{
        matches_hardware, matches_instance, registered_kinds, requires_information,
    };
    let kinds = registered_kinds();
    let instance_matches: Vec<&str> = kinds
        .iter()
        .copied()
        .filter(|kind| matches_instance(kind, instance_id))
        .collect();
    if instance_matches.len() == 1 && !requires_information(instance_matches[0]) {
        return Some(instance_matches[0].to_string());
    }
    if let (Some(v), Some(p)) = (vid, pid) {
        let hw_matches: Vec<&str> = kinds
            .iter()
            .copied()
            .filter(|kind| {
                !requires_information(kind) && matches_hardware(kind, v, p, usage_page, usage)
            })
            .collect();
        if hw_matches.len() == 1 {
            return Some(hw_matches[0].to_string());
        }
    }
    None
}

#[cfg(target_os = "windows")]
mod windows_impl {
    use super::*;
    use std::time::Duration;
    use windows::core::{GUID, PCWSTR};
    use windows::Win32::Devices::DeviceAndDriverInstallation::{
        CM_Get_Device_IDW, CM_Get_Parent, CM_Locate_DevNodeW, SetupDiDestroyDeviceInfoList,
        SetupDiEnumDeviceInfo, SetupDiGetClassDevsW, SetupDiGetDeviceInstanceIdW,
        SetupDiGetDeviceRegistryPropertyW, CM_LOCATE_DEVNODE_PHANTOM, CR_SUCCESS, DIGCF_ALLCLASSES,
        DIGCF_PRESENT, HDEVINFO, SETUP_DI_REGISTRY_PROPERTY, SPDRP_DEVICEDESC, SPDRP_FRIENDLYNAME,
        SP_DEVINFO_DATA,
    };
    use windows::Win32::Foundation::{
        ERROR_INSUFFICIENT_BUFFER, ERROR_INVALID_DATA, ERROR_NO_MORE_ITEMS,
    };

    const KEYBOARD_CLASS: GUID = GUID::from_u128(0x4d36e96b_e325_11ce_bfc1_08002be10318);
    const MOUSE_CLASS: GUID = GUID::from_u128(0x4d36e96f_e325_11ce_bfc1_08002be10318);

    struct DevInfoGuard(HDEVINFO);
    impl Drop for DevInfoGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = SetupDiDestroyDeviceInfoList(self.0);
            }
        }
    }

    pub(super) fn list_candidates(include_gatt: bool) -> Result<Vec<CaptureCandidate>, String> {
        let driver_devices = crate::windows_driver_devices::list()?;
        let (class_map, pnp_names) = read_pnp_metadata();
        let hid_hints = read_hidapi_hints();

        let mut raw_nodes = Vec::with_capacity(driver_devices.len());
        for dev in driver_devices {
            if !dev.present && !dev.bound && !dev.recovery_active {
                continue;
            }
            let upper = dev.instance_id.to_ascii_uppercase();
            let (is_keyboard_class, is_mouse_class) =
                class_map.get(&upper).copied().unwrap_or((false, false));
            let parent_chain = query_parent_chain(&dev.instance_id);
            let ancestors = build_ancestors(&dev.instance_id, &parent_chain, &pnp_names);
            let bt_parent_name = bluetooth_parent_name(&parent_chain, &pnp_names);
            let mut node = RawCandidateNode {
                bluetooth_address: dev.bluetooth_address(),
                instance_id: dev.instance_id,
                hardware_id: dev.hardware_id,
                parent_chain,
                ancestors,
                name: dev.name,
                product_name: bt_parent_name,
                manufacturer_name: None,
                present: dev.present,
                bound: dev.bound,
                recovery_active: dev.recovery_active,
                is_keyboard_class,
                is_mouse_class,
                vid: None,
                pid: None,
                usage_page: None,
                usage: None,
            };
            enrich_from_hidapi(&mut node, &hid_hints);
            raw_nodes.push(node);
        }

        let mut candidates = classify_and_build_candidates(raw_nodes);
        if include_gatt {
            enrich_candidates_with_gatt(&mut candidates);
        }
        Ok(candidates)
    }

    pub(super) fn attach_driver(
        instance_id: &str,
        allow_caution: bool,
        allow_primary_input: bool,
        resource_dir: Option<&Path>,
        log_path: Option<&Path>,
    ) -> Result<CaptureDriverActionResult, String> {
        if is_hard_excluded_id(instance_id, "") {
            return Err("该系统底层输入节点受安全保护，禁止挂载拦截驱动。".into());
        }
        let candidates = list_candidates(false)?;
        let matched = candidates
            .iter()
            .find(|c| c.instance_id.eq_ignore_ascii_case(instance_id));

        if let Some(candidate) = matched {
            match candidate.safety_tier {
                CaptureSafetyTier::Blocked if !allow_primary_input => {
                    return Err(candidate
                        .safety_reason
                        .clone()
                        .unwrap_or_else(|| "该设备为主输入设备，禁止挂载拦截驱动。".into()));
                }
                CaptureSafetyTier::Caution if !allow_caution && !allow_primary_input => {
                    return Err(candidate.safety_reason.clone().unwrap_or_else(|| {
                        "该设备为附加实体键盘，需确认风险后才能挂载拦截驱动。".into()
                    }));
                }
                _ => {}
            }
        } else if !allow_primary_input {
            return Err(format!(
                "未在可安全采集列表中找到设备节点 {instance_id}，请先刷新设备列表。"
            ));
        }

        let target_id = matched
            .map(|c| c.instance_id.clone())
            .unwrap_or_else(|| instance_id.to_string());
        let is_caution_tier = matched.is_some_and(|c| c.safety_tier == CaptureSafetyTier::Caution);
        let currently_bound = matched.is_some_and(|c| c.bound_to_quarbor);
        let result = run_installer_action(
            "install",
            &target_id,
            currently_bound,
            resource_dir,
            log_path,
        )?;
        if is_caution_tier && !currently_bound && result.ok && result.bound_to_quarbor {
            arm_caution_attach_watchdog(
                target_id,
                resource_dir.map(Path::to_path_buf),
                log_path.map(Path::to_path_buf),
            );
        }
        Ok(result)
    }

    pub(super) fn detach_driver(
        instance_id: &str,
        resource_dir: Option<&Path>,
        log_path: Option<&Path>,
    ) -> Result<CaptureDriverActionResult, String> {
        let devices = crate::windows_driver_devices::list()?;
        let matched = devices
            .iter()
            .find(|d| d.instance_id.eq_ignore_ascii_case(instance_id));
        let target_id = matched
            .map(|d| d.instance_id.clone())
            .unwrap_or_else(|| instance_id.to_string());
        let currently_bound = matched.is_some_and(|d| d.bound);
        let result = run_installer_action(
            "uninstall",
            &target_id,
            currently_bound,
            resource_dir,
            log_path,
        )?;
        if result.ok && !result.bound_to_quarbor {
            confirm_driver_attach(Some(&target_id));
        }
        Ok(result)
    }

    fn run_installer_action(
        action: &str,
        instance_id: &str,
        currently_bound: bool,
        resource_dir: Option<&Path>,
        log_path: Option<&Path>,
    ) -> Result<CaptureDriverActionResult, String> {
        let fallback_dir =
            std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
        let exe = crate::quarbor_installer::find(resource_dir.unwrap_or(&fallback_dir))?;
        let default_log = std::env::temp_dir().join(format!("axonkey-capture-{action}.log"));
        let log_target = log_path.unwrap_or(&default_log);
        if !log_target.exists() {
            let _ = std::fs::write(log_target, b"");
        }

        match crate::quarbor_installer::invoke(&exe, action, Some(instance_id), Some(log_target)) {
            Ok(reply) => {
                let bound_after = crate::windows_driver_devices::list()
                    .ok()
                    .and_then(|list| {
                        list.into_iter()
                            .find(|d| d.instance_id.eq_ignore_ascii_case(instance_id))
                            .map(|d| d.bound)
                    })
                    .unwrap_or(action == "install");
                let installation_state = reply
                    .installation_state
                    .and_then(|state| serde_json::to_value(state).ok())
                    .and_then(|v| v.as_str().map(str::to_owned));
                Ok(CaptureDriverActionResult {
                    ok: true,
                    instance_id: instance_id.to_string(),
                    bound_to_quarbor: bound_after,
                    reboot_required: reply.reboot_required || reply.exit_code == 3010,
                    cancelled_by_user: false,
                    installation_state,
                    message: None,
                })
            }
            Err(error) if error.contains("取消管理员授权") => {
                Ok(CaptureDriverActionResult {
                    ok: false,
                    instance_id: instance_id.to_string(),
                    bound_to_quarbor: currently_bound,
                    reboot_required: false,
                    cancelled_by_user: true,
                    installation_state: None,
                    message: Some(error),
                })
            }
            Err(error) => Err(error),
        }
    }

    #[derive(Clone, Debug)]
    struct HidHint {
        path_upper: String,
        vid: u16,
        pid: u16,
        usage_page: u16,
        usage: u16,
        product: Option<String>,
        manufacturer: Option<String>,
    }

    fn read_hidapi_hints() -> Vec<HidHint> {
        let Ok(api) = hidapi::HidApi::new() else {
            return Vec::new();
        };
        api.device_list()
            .map(|info| HidHint {
                path_upper: info.path().to_string_lossy().to_ascii_uppercase(),
                vid: info.vendor_id(),
                pid: info.product_id(),
                usage_page: info.usage_page(),
                usage: info.usage(),
                product: info
                    .product_string()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned),
                manufacturer: info
                    .manufacturer_string()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned),
            })
            .collect()
    }

    fn enrich_from_hidapi(node: &mut RawCandidateNode, hints: &[HidHint]) {
        // Windows HID device interface paths replace `\` in the PnP instance ID with `#`.
        let upper = node.instance_id.to_ascii_uppercase();
        let needle = upper.replace('\\', "#");
        let ble_service = crate::devices::shared::bluetooth_hid_service(&upper)
            .and_then(|rest| rest.split('\\').next())
            .map(|seg| format!("HID#{seg}"));
        for hint in hints {
            let matched = hint.path_upper.contains(&needle)
                || ble_service
                    .as_deref()
                    .is_some_and(|svc| hint.path_upper.contains(svc));
            if matched {
                node.vid = Some(hint.vid);
                node.pid = Some(hint.pid);
                if should_prefer_usage(
                    node.usage_page,
                    node.usage,
                    Some(hint.usage_page),
                    Some(hint.usage),
                ) {
                    node.usage_page = Some(hint.usage_page);
                    node.usage = Some(hint.usage);
                }
                if node.product_name.is_none()
                    || node
                        .product_name
                        .as_deref()
                        .is_some_and(is_generic_windows_name)
                {
                    node.product_name = hint.product.clone().or(node.product_name.clone());
                }
                if node.manufacturer_name.is_none() {
                    node.manufacturer_name = hint.manufacturer.clone();
                }
            }
        }
    }

    fn read_dev_property(
        set: HDEVINFO,
        info: &mut SP_DEVINFO_DATA,
        key: SETUP_DI_REGISTRY_PROPERTY,
    ) -> String {
        let mut size = 0u32;
        match unsafe {
            SetupDiGetDeviceRegistryPropertyW(set, info, key, None, None, Some(&mut size))
        } {
            Err(e)
                if e.code() == ERROR_INVALID_DATA.to_hresult()
                    || e.code() != ERROR_INSUFFICIENT_BUFFER.to_hresult() =>
            {
                return String::new();
            }
            Ok(()) if size == 0 => return String::new(),
            _ => {}
        }
        if size == 0 {
            return String::new();
        }
        let mut bytes = vec![0u8; size as usize];
        if unsafe {
            SetupDiGetDeviceRegistryPropertyW(set, info, key, None, Some(&mut bytes), None)
        }
        .is_err()
        {
            return String::new();
        }
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|b| u16::from_le_bytes([b[0], b[1]]))
            .collect();
        String::from_utf16_lossy(&units)
            .split('\0')
            .next()
            .unwrap_or_default()
            .trim()
            .to_string()
    }

    fn read_pnp_metadata() -> (BTreeMap<String, (bool, bool)>, BTreeMap<String, String>) {
        let mut classes = BTreeMap::new();
        let mut names = BTreeMap::new();
        let Ok(handle) = (unsafe {
            SetupDiGetClassDevsW(None, PCWSTR::null(), None, DIGCF_ALLCLASSES | DIGCF_PRESENT)
        }) else {
            return (classes, names);
        };
        let set = DevInfoGuard(handle);
        for index in 0.. {
            let mut info = SP_DEVINFO_DATA {
                cbSize: std::mem::size_of::<SP_DEVINFO_DATA>() as u32,
                ..Default::default()
            };
            match unsafe { SetupDiEnumDeviceInfo(set.0, index, &mut info) } {
                Ok(()) => {}
                Err(e) if e.code() == ERROR_NO_MORE_ITEMS.to_hresult() => break,
                Err(_) => break,
            }
            let mut size = 0u32;
            let _ = unsafe { SetupDiGetDeviceInstanceIdW(set.0, &info, None, Some(&mut size)) };
            if size == 0 {
                continue;
            }
            let mut buf = vec![0u16; size as usize];
            if unsafe { SetupDiGetDeviceInstanceIdW(set.0, &info, Some(&mut buf), None) }.is_err() {
                continue;
            }
            let id = String::from_utf16_lossy(&buf)
                .trim_end_matches('\0')
                .to_ascii_uppercase();
            if info.ClassGuid == KEYBOARD_CLASS || info.ClassGuid == MOUSE_CLASS {
                classes.insert(
                    id.clone(),
                    (
                        info.ClassGuid == KEYBOARD_CLASS,
                        info.ClassGuid == MOUSE_CLASS,
                    ),
                );
            }
            let mut label = read_dev_property(set.0, &mut info, SPDRP_FRIENDLYNAME);
            if label.is_empty() {
                label = read_dev_property(set.0, &mut info, SPDRP_DEVICEDESC);
            }
            if !label.is_empty() {
                names.insert(id, label);
            }
        }
        (classes, names)
    }

    fn is_tree_stop_node(upper_id: &str) -> bool {
        upper_id.starts_with("HTREE\\")
            || upper_id.starts_with("PCI\\")
            || upper_id.starts_with("ACPI\\")
            || upper_id.starts_with("ACPI_HAL\\")
            || upper_id.starts_with("ROOT\\ACPI_HAL\\")
            || upper_id.starts_with("BTH\\MS_BTHLE")
            || upper_id.starts_with("BTH\\MS_BTHBRB")
            || upper_id.starts_with("BTH\\MS_RFCOMM")
            || upper_id.starts_with("BTH\\MS_BTHPAN")
    }

    fn format_ancestor_label(parent_id: &str, pnp_names: &BTreeMap<String, String>) -> String {
        let upper = parent_id.to_ascii_uppercase();
        let raw = pnp_names
            .get(&upper)
            .map(String::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(parent_id);
        let vid = parse_hex_token_after(&upper, "VID");
        let pid = parse_hex_token_after(&upper, "PID");
        let mi = upper
            .split(['\\', '&'])
            .find(|tok| tok.starts_with("MI_"))
            .map(str::to_string);

        if let Some(mi_tag) = mi {
            if !raw.to_ascii_uppercase().contains(&mi_tag) {
                return format!("{raw} · {mi_tag}");
            }
        }
        if let (Some(v), Some(p)) = (vid, pid) {
            let vp = format!("{v:04X}:{p:04X}");
            if !raw.to_ascii_uppercase().contains(&vp) {
                return format!("{raw} ({vp})");
            }
        }
        raw.to_string()
    }

    fn build_ancestors(
        _instance_id: &str,
        parent_chain: &[String],
        pnp_names: &BTreeMap<String, String>,
    ) -> Vec<CaptureAncestorNode> {
        let mut kept = Vec::new();
        for parent in parent_chain {
            let upper = parent.to_ascii_uppercase();
            if is_tree_stop_node(&upper) {
                break;
            }
            kept.push(CaptureAncestorNode {
                id: parent.clone(),
                label: format_ancestor_label(parent, pnp_names),
            });
        }
        kept.reverse();
        kept
    }

    fn bluetooth_parent_name(
        parent_chain: &[String],
        pnp_names: &BTreeMap<String, String>,
    ) -> Option<String> {
        for parent in parent_chain {
            let upper = parent.to_ascii_uppercase();
            if upper.starts_with("BTHLE\\DEV_") || upper.starts_with("BTHENUM\\DEV_") {
                if let Some(name) = pnp_names
                    .get(&upper)
                    .map(String::as_str)
                    .map(str::trim)
                    .filter(|n| !n.is_empty() && !is_generic_windows_name(n))
                {
                    return Some(name.to_string());
                }
            }
        }
        None
    }

    fn query_parent_chain(instance_id: &str) -> Vec<String> {
        let wide: Vec<u16> = instance_id.encode_utf16().chain(Some(0)).collect();
        let mut node = 0u32;
        let mut chain = Vec::new();
        unsafe {
            if CM_Locate_DevNodeW(&mut node, PCWSTR(wide.as_ptr()), CM_LOCATE_DEVNODE_PHANTOM)
                != CR_SUCCESS
            {
                return chain;
            }
            for _ in 0..16 {
                let mut parent = 0u32;
                if CM_Get_Parent(&mut parent, node, 0) != CR_SUCCESS {
                    break;
                }
                let mut buf = [0u16; 512];
                if CM_Get_Device_IDW(parent, &mut buf, 0) != CR_SUCCESS {
                    break;
                }
                let len = buf.iter().position(|c| *c == 0).unwrap_or(buf.len());
                chain.push(String::from_utf16_lossy(&buf[..len]));
                node = parent;
            }
        }
        chain
    }

    const MAX_CONCURRENT_GATT: usize = 4;
    const GATT_CACHE_TTL: Duration = Duration::from_secs(30);

    type CachedGattEntry = (std::time::Instant, Option<String>, CaptureGattInfo);

    fn gatt_cache() -> &'static std::sync::Mutex<BTreeMap<String, CachedGattEntry>> {
        static CACHE: std::sync::OnceLock<std::sync::Mutex<BTreeMap<String, CachedGattEntry>>> =
            std::sync::OnceLock::new();
        CACHE.get_or_init(|| std::sync::Mutex::new(BTreeMap::new()))
    }

    fn read_cached_gatt(address_key: &str) -> Option<(Option<String>, CaptureGattInfo)> {
        let guard = gatt_cache().lock().ok()?;
        let (saved_at, name, info) = guard.get(address_key)?;
        (saved_at.elapsed() <= GATT_CACHE_TTL).then(|| (name.clone(), info.clone()))
    }

    fn write_cached_gatt(address_key: String, ble_name: Option<String>, info: CaptureGattInfo) {
        if let Ok(mut guard) = gatt_cache().lock() {
            guard.insert(address_key, (std::time::Instant::now(), ble_name, info));
        }
    }

    fn enrich_candidates_with_gatt(candidates: &mut [CaptureCandidate]) {
        use crate::devices::descriptor_registry::{
            matches_information, registered_kinds, requires_information,
        };
        use std::sync::atomic::{AtomicUsize, Ordering};

        let targets: Vec<(usize, String)> = candidates
            .iter()
            .enumerate()
            .filter_map(|(index, candidate)| {
                if candidate.transport != "bluetooth-le" {
                    return None;
                }
                let address_str = candidate
                    .gatt_info
                    .as_ref()
                    .and_then(|g| g.bluetooth_address.clone())
                    .or_else(|| {
                        extract_ble_address(&candidate.instance_id).map(|a| format_mac_colon(&a))
                    })?;
                Some((index, address_str))
            })
            .collect();
        if targets.is_empty() {
            return;
        }

        let results: std::sync::Mutex<Vec<(usize, String, Option<String>, CaptureGattInfo)>> =
            std::sync::Mutex::new(Vec::with_capacity(targets.len()));
        let cursor = AtomicUsize::new(0);
        let worker_count = targets.len().min(MAX_CONCURRENT_GATT);

        std::thread::scope(|scope| {
            for _ in 0..worker_count {
                scope.spawn(|| {
                    let Ok(_mta) = crate::windows_runtime::initialize_mta() else {
                        return;
                    };
                    loop {
                        let next_idx = cursor.fetch_add(1, Ordering::Relaxed);
                        let Some((cand_index, address_str)) = targets.get(next_idx) else {
                            break;
                        };
                        let cache_key = address_str.to_ascii_uppercase();
                        let queried = read_cached_gatt(&cache_key).or_else(|| {
                            let fresh = query_ble_gatt_dis(address_str)?;
                            if fresh.0.is_some()
                                || fresh.1.manufacturer.is_some()
                                || fresh.1.model_number.is_some()
                                || fresh.1.software_revision.is_some()
                            {
                                write_cached_gatt(cache_key, fresh.0.clone(), fresh.1.clone());
                            }
                            Some(fresh)
                        });
                        if let Some((ble_name, gatt)) = queried {
                            if let Ok(mut guard) = results.lock() {
                                guard.push((*cand_index, address_str.clone(), ble_name, gatt));
                            }
                        }
                    }
                });
            }
        });

        let collected = results.into_inner().unwrap_or_default();
        for (cand_index, address_str, ble_name, mut gatt) in collected {
            let Some(candidate) = candidates.get_mut(cand_index) else {
                continue;
            };
            gatt.bluetooth_address = Some(address_str);
            if let Some(name) = ble_name.filter(|n| !n.trim().is_empty()) {
                if is_generic_windows_name(&candidate.display_name)
                    || candidate.display_name.contains('(')
                {
                    candidate.display_name = name;
                }
            } else if let Some(model) = gatt.model_number.as_deref() {
                if is_generic_windows_name(&candidate.display_name)
                    || candidate.display_name.contains('(')
                {
                    candidate.display_name = model.to_string();
                }
            }
            if candidate.registered_kind.is_none() {
                if let (Some(vid), Some(pid)) = (candidate.vid, candidate.pid) {
                    candidate.registered_kind = registered_kinds()
                        .into_iter()
                        .find(|kind| {
                            requires_information(kind)
                                && matches_information(
                                    kind,
                                    vid,
                                    pid,
                                    gatt.model_number.as_deref(),
                                    gatt.manufacturer.as_deref(),
                                    gatt.software_revision.as_deref(),
                                )
                        })
                        .map(str::to_owned);
                }
            }
            candidate.gatt_info = Some(gatt);
        }
    }

    fn query_ble_gatt_dis(address_str: &str) -> Option<(Option<String>, CaptureGattInfo)> {
        use windows::core::GUID;
        use windows::Devices::Bluetooth::{
            BluetoothCacheMode, BluetoothLEDevice, GenericAttributeProfile::GattCommunicationStatus,
        };
        use windows::Storage::Streams::DataReader;

        let compact: String = address_str
            .chars()
            .filter(|ch| ch.is_ascii_hexdigit())
            .collect();
        let raw_address = u64::from_str_radix(&compact, 16).ok()?;
        let request =
            crate::windows_runtime::BluetoothRequest::new(Duration::from_millis(1200), None);
        let op_timeout = Duration::from_millis(500);

        let device = request
            .run_with_timeout("打开蓝牙设备信息", op_timeout, || {
                BluetoothLEDevice::FromBluetoothAddressAsync(raw_address)
            })
            .ok()?;

        let ble_name = device
            .Name()
            .ok()
            .map(|s| s.to_string())
            .filter(|s| !s.trim().is_empty());

        let uuid16 =
            |short: u16| GUID::from_u128(((short as u128) << 96) | 0x0000_1000_8000_00805f9b34fb);
        let mut info = CaptureGattInfo::default();

        if let Ok(services_result) =
            request.run_with_timeout("查询 GATT 180A 服务", op_timeout, || {
                device.GetGattServicesForUuidWithCacheModeAsync(
                    uuid16(0x180A),
                    BluetoothCacheMode::Cached,
                )
            })
        {
            if services_result.Status().ok() == Some(GattCommunicationStatus::Success) {
                if let Ok(services) = services_result.Services() {
                    if let Ok(service) = services.GetAt(0) {
                        for (char_id, slot) in [
                            (0x2A29u16, &mut info.manufacturer),
                            (0x2A24u16, &mut info.model_number),
                            (0x2A28u16, &mut info.software_revision),
                        ] {
                            if let Ok(chars_res) =
                                request.run_with_timeout("查询 GATT 特征", op_timeout, || {
                                    service.GetCharacteristicsForUuidWithCacheModeAsync(
                                        uuid16(char_id),
                                        BluetoothCacheMode::Cached,
                                    )
                                })
                            {
                                if let Ok(chars) = chars_res.Characteristics() {
                                    if let Ok(ch) = chars.GetAt(0) {
                                        if let Ok(val_res) = request.run_with_timeout(
                                            "读取 GATT 特征值",
                                            op_timeout,
                                            || {
                                                ch.ReadValueWithCacheModeAsync(
                                                    BluetoothCacheMode::Cached,
                                                )
                                            },
                                        ) {
                                            if val_res.Status().ok()
                                                == Some(GattCommunicationStatus::Success)
                                            {
                                                if let Ok(buf) = val_res.Value() {
                                                    if let Ok(len) = buf.Length() {
                                                        if len > 0 && len <= 256 {
                                                            if let Ok(reader) =
                                                                DataReader::FromBuffer(&buf)
                                                            {
                                                                let mut bytes =
                                                                    vec![0u8; len as usize];
                                                                if reader
                                                                    .ReadBytes(&mut bytes)
                                                                    .is_ok()
                                                                {
                                                                    if let Ok(text) =
                                                                        std::str::from_utf8(&bytes)
                                                                    {
                                                                        let cleaned = text
                                                                            .trim_matches('\0')
                                                                            .trim();
                                                                        if !cleaned.is_empty() {
                                                                            *slot = Some(
                                                                                cleaned.to_string(),
                                                                            );
                                                                        }
                                                                    }
                                                                }
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        let _ = service.Close();
                    }
                }
            }
        }
        let _ = device.Close();
        Some((ble_name, info))
    }
}

#[cfg(not(target_os = "windows"))]
mod non_windows_impl {
    use super::*;

    pub(super) fn list_candidates() -> Result<Vec<CaptureCandidate>, String> {
        let api = hidapi::HidApi::new().map_err(|e| format!("无法初始化 HID 枚举：{e}"))?;
        let mut raw_nodes = Vec::new();
        for info in api.device_list() {
            let path = info.path().to_string_lossy().into_owned();
            let transport_hint = info.bus_type();
            let prefix = match transport_hint {
                hidapi::BusType::Bluetooth => "BTHENUM\\",
                hidapi::BusType::Usb => "USB\\",
                _ => "",
            };
            raw_nodes.push(RawCandidateNode {
                instance_id: path.clone(),
                hardware_id: format!(
                    "{prefix}VID_{:04X}&PID_{:04X}",
                    info.vendor_id(),
                    info.product_id()
                ),
                parent_chain: if prefix.is_empty() {
                    Vec::new()
                } else {
                    vec![format!(
                        "{prefix}VID_{:04X}&PID_{:04X}",
                        info.vendor_id(),
                        info.product_id()
                    )]
                },
                ancestors: Vec::new(),
                name: info.product_string().unwrap_or_default().to_string(),
                product_name: info.product_string().map(str::to_owned),
                manufacturer_name: info.manufacturer_string().map(str::to_owned),
                bluetooth_address: info
                    .serial_number()
                    .filter(|s| s.chars().filter(|c| c.is_ascii_hexdigit()).count() == 12)
                    .map(str::to_owned),
                present: true,
                bound: false,
                recovery_active: false,
                is_keyboard_class: info.usage_page() == 0x01 && info.usage() == 0x06,
                is_mouse_class: info.usage_page() == 0x01 && matches!(info.usage(), 0x01 | 0x02),
                vid: Some(info.vendor_id()),
                pid: Some(info.product_id()),
                usage_page: Some(info.usage_page()),
                usage: Some(info.usage()),
            });
        }
        Ok(classify_and_build_candidates(raw_nodes))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw_node(id: &str) -> RawCandidateNode {
        RawCandidateNode {
            instance_id: id.into(),
            hardware_id: id.into(),
            present: true,
            ..Default::default()
        }
    }

    #[test]
    fn hard_excludes_quarbor_virtual_acpi_ps2_and_touchpad_nodes() {
        let mut quarbor_out = raw_node(r"ROOT\QUARBORUNIVERSALKEYBOARDOUTPUT\0000");
        quarbor_out.is_keyboard_class = true;

        let mut quarbor_col = raw_node(r"QUARBOR\UNIVERSALHIDCOLLECTION\1");
        quarbor_col.usage_page = Some(0x01);
        quarbor_col.usage = Some(0x06);

        let mut acpi_kb = raw_node(r"ACPI\PNP0303\4&123456&0");
        acpi_kb.is_keyboard_class = true;

        let mut touchpad = raw_node(r"HID\VEN_ELAN&DEV_1200&Col02\5&abc&0&0001");
        touchpad.usage_page = Some(0x0D);
        touchpad.usage = Some(0x05);

        let list = classify_and_build_candidates(vec![quarbor_out, quarbor_col, acpi_kb, touchpad]);
        assert!(list.is_empty());
    }

    #[test]
    fn blocks_mice_and_sole_physical_keyboard_even_when_ble_remote_and_quarbor_output_exist() {
        let mut quarbor_synth = raw_node(r"ROOT\QUARBORUNIVERSALKEYBOARDOUTPUT\0000");
        quarbor_synth.is_keyboard_class = true;

        let mut sole_usb_kb = raw_node(r"HID\VID_046D&PID_C31C&MI_00\7&1111&0&0000");
        sole_usb_kb.parent_chain = vec![r"USB\VID_046D&PID_C31C\SN001".into()];
        sole_usb_kb.is_keyboard_class = true;
        sole_usb_kb.usage_page = Some(0x01);
        sole_usb_kb.usage = Some(0x06);
        sole_usb_kb.name = "Logitech USB Keyboard".into();

        let mut usb_mouse = raw_node(r"HID\VID_046D&PID_C077\7&2222&0&0000");
        usb_mouse.parent_chain = vec![r"USB\VID_046D&PID_C077\SN002".into()];
        usb_mouse.is_mouse_class = true;
        usb_mouse.usage_page = Some(0x01);
        usb_mouse.usage = Some(0x02);
        usb_mouse.name = "Logitech USB Mouse".into();

        let ble_parent_id = r"BTHLEDEVICE\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&010416_PID&0301_REV&0001_AABBCCDDEEFF\8&9999&0&0011";
        let ble_parent = raw_node(ble_parent_id);
        let mut ble_child_kb = raw_node(
            r"HID\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&010416_PID&0301&Col01\9&8888&0&0000",
        );
        ble_child_kb.parent_chain = vec![ble_parent_id.into()];
        ble_child_kb.is_keyboard_class = true;
        ble_child_kb.usage_page = Some(0x01);
        ble_child_kb.usage = Some(0x06);
        ble_child_kb.product_name = Some("TCL RC802A".into());

        let candidates = classify_and_build_candidates(vec![
            quarbor_synth,
            sole_usb_kb,
            usb_mouse,
            ble_parent,
            ble_child_kb,
        ]);

        assert_eq!(candidates.len(), 3);
        let ble = candidates
            .iter()
            .find(|c| c.transport == "bluetooth-le")
            .expect("folded BLE parent must exist");
        assert_eq!(ble.instance_id, ble_parent_id);
        assert_eq!(ble.display_name, "TCL RC802A");
        assert_eq!(ble.vid, Some(0x0416));
        assert_eq!(ble.pid, Some(0x0301));
        assert_eq!(ble.safety_tier, CaptureSafetyTier::Safe);
        assert_eq!(
            ble.gatt_info
                .as_ref()
                .and_then(|g| g.bluetooth_address.as_deref()),
            Some("AA:BB:CC:DD:EE:FF")
        );

        let kb = candidates
            .iter()
            .find(|c| c.display_name == "Logitech USB Keyboard")
            .unwrap();
        assert_eq!(kb.safety_tier, CaptureSafetyTier::Blocked);
        assert!(kb.safety_reason.is_some());

        let mouse = candidates
            .iter()
            .find(|c| c.display_name == "Logitech USB Mouse")
            .unwrap();
        assert_eq!(mouse.safety_tier, CaptureSafetyTier::Blocked);
    }

    #[test]
    fn marks_external_keyboard_caution_when_laptop_internal_or_second_keyboard_exists() {
        let mut internal_laptop_kb = raw_node(r"ACPI\PNP0303\4&1111&0");
        internal_laptop_kb.is_keyboard_class = true;

        let mut usb_keypad = raw_node(r"HID\VID_1189&PID_8890&MI_00\7&3333&0&0000");
        usb_keypad.parent_chain = vec![r"USB\VID_1189&PID_8890\KP01".into()];
        usb_keypad.is_keyboard_class = true;
        usb_keypad.usage_page = Some(0x01);
        usb_keypad.usage = Some(0x06);
        usb_keypad.name = "USB Macro Keypad".into();

        let mut usb_keypad_consumer = raw_node(r"HID\VID_1189&PID_8890&MI_01&Col01\7&3333&0&0001");
        usb_keypad_consumer.parent_chain = vec![r"USB\VID_1189&PID_8890\KP01".into()];
        usb_keypad_consumer.usage_page = Some(0x0C);
        usb_keypad_consumer.usage = Some(0x01);
        usb_keypad_consumer.name = "USB Macro Consumer".into();

        let candidates = classify_and_build_candidates(vec![
            internal_laptop_kb,
            usb_keypad,
            usb_keypad_consumer,
        ]);
        assert_eq!(candidates.len(), 2);

        let kb = candidates
            .iter()
            .find(|c| c.display_name == "USB Macro Keypad")
            .unwrap();
        assert_eq!(kb.safety_tier, CaptureSafetyTier::Caution);

        let consumer = candidates
            .iter()
            .find(|c| c.display_name == "USB Macro Consumer")
            .unwrap();
        assert_eq!(consumer.safety_tier, CaptureSafetyTier::Safe);
    }

    #[test]
    fn retains_offline_quarbor_bound_or_recovery_nodes_for_one_click_restore() {
        let mut offline_bound = raw_node(
            r"BTHLEDEVICE\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&01005D_PID&0001\offline",
        );
        offline_bound.present = false;
        offline_bound.bound = true;
        offline_bound.name = "Phicomm DB1-R".into();

        let candidates = classify_and_build_candidates(vec![offline_bound]);
        assert_eq!(candidates.len(), 1);
        assert!(candidates[0].bound_to_quarbor);
        assert_eq!(
            candidates[0].registered_kind.as_deref(),
            Some("phicommDb1R")
        );
    }

    #[test]
    fn blocks_multi_collection_ble_mouse_and_cautions_sole_ble_keyboard_without_other_keyboards() {
        let ble_mouse_parent_id = r"BTHLEDEVICE\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&02046D_PID&B034_REV&0012_112233445566\8&aaaa&0&0015";
        let mut ble_mouse_parent = raw_node(ble_mouse_parent_id);
        ble_mouse_parent.name = "MX Master 3S".into();

        let mut child_mouse = raw_node(
            r"HID\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&02046D_PID&B034&Col01\9&bbbb&0&0000",
        );
        child_mouse.parent_chain = vec![ble_mouse_parent_id.into()];
        child_mouse.is_mouse_class = true;
        child_mouse.usage_page = Some(0x01);
        child_mouse.usage = Some(0x02);

        let mut child_vendor = raw_node(
            r"HID\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&02046D_PID&B034&Col02\9&bbbb&0&0001",
        );
        child_vendor.parent_chain = vec![ble_mouse_parent_id.into()];
        child_vendor.usage_page = Some(0xFF00);
        child_vendor.usage = Some(0x01);

        let mut child_consumer = raw_node(
            r"HID\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&02046D_PID&B034&Col03\9&bbbb&0&0002",
        );
        child_consumer.parent_chain = vec![ble_mouse_parent_id.into()];
        child_consumer.usage_page = Some(0x0C);
        child_consumer.usage = Some(0x01);

        let ble_kb_parent_id = r"BTHLEDEVICE\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&02046D_PID&B350_REV&0001_665544332211\8&cccc&0&0016";
        let mut ble_kb_child = raw_node(
            r"HID\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&02046D_PID&B350&Col01\9&dddd&0&0000",
        );
        ble_kb_child.parent_chain = vec![ble_kb_parent_id.into()];
        ble_kb_child.is_keyboard_class = true;
        ble_kb_child.usage_page = Some(0x01);
        ble_kb_child.usage = Some(0x06);
        ble_kb_child.product_name = Some("MX Keys Mini".into());

        // Zero non-BLE keyboards on PC -> BLE mouse is Blocked, BLE keyboard is Caution
        let candidates = classify_and_build_candidates(vec![
            ble_mouse_parent,
            child_mouse,
            child_vendor,
            child_consumer,
            ble_kb_child,
        ]);
        assert_eq!(candidates.len(), 2);

        let mouse = candidates
            .iter()
            .find(|c| c.instance_id == ble_mouse_parent_id)
            .unwrap();
        assert_eq!(mouse.safety_tier, CaptureSafetyTier::Blocked);
        assert_eq!(mouse.usage_page, Some(0x01));
        assert_eq!(mouse.usage, Some(0x02));

        let ble_kb = candidates
            .iter()
            .find(|c| c.instance_id == ble_kb_parent_id)
            .unwrap();
        assert_eq!(ble_kb.safety_tier, CaptureSafetyTier::Caution);
    }

    #[test]
    fn retains_physical_nodes_whose_ancestor_chain_reaches_root_acpi_hal_or_root_usb() {
        let mut usb_consumer = raw_node(r"HID\VID_046D&PID_C52B&MI_01&Col02\7&1111&0&0001");
        usb_consumer.name = "HID-compliant consumer control device".into();
        usb_consumer.usage_page = Some(0x0C);
        usb_consumer.usage = Some(0x01);
        usb_consumer.parent_chain = vec![
            r"USB\VID_046D&PID_C52B&MI_01\6&2222&0&0001".into(),
            r"USB\VID_046D&PID_C52B\5&3333&0&1".into(),
            r"USB\ROOT_HUB30\4&4444&0&0".into(),
            r"PCI\VEN_8086&DEV_A12F\3&11583659&0&A0".into(),
            r"ACPI\PNP0A08\0".into(),
            r"ACPI_HAL\PNP0C08\0".into(),
            r"ROOT\ACPI_HAL\0000".into(),
            r"HTREE\ROOT\0".into(),
        ];

        let mut usbip_hid = raw_node(r"HID\VID_1209&PID_0001\7&5555&0&0000");
        usbip_hid.name = "USBip Remote".into();
        usbip_hid.usage_page = Some(0xFF00);
        usbip_hid.usage = Some(0x01);
        usbip_hid.parent_chain = vec![
            r"USB\VID_1209&PID_0001\6&6666&0&1".into(),
            r"ROOT\USB\0000".into(),
            r"HTREE\ROOT\0".into(),
        ];

        let mut ghub_virtual = raw_node(r"HID\VID_046D&PID_C232\2&7777&0&0000");
        ghub_virtual.name = "G HUB Virtual Keyboard".into();
        ghub_virtual.parent_chain = vec![r"ROOT\SYSTEM\0002".into(), r"HTREE\ROOT\0".into()];

        let mut quarbor_child = raw_node(r"HID\QUARBOR_SYNTH\1&8888&0&0000");
        quarbor_child.parent_chain = vec![
            r"ROOT\QUARBORUNIVERSALKEYBOARDOUTPUT\0000".into(),
            r"HTREE\ROOT\0".into(),
        ];

        let candidates = classify_and_build_candidates(vec![
            usb_consumer,
            usbip_hid,
            ghub_virtual,
            quarbor_child,
        ]);
        let ids: Vec<&str> = candidates.iter().map(|c| c.instance_id.as_str()).collect();
        assert_eq!(candidates.len(), 2, "got candidates: {ids:?}");
        assert!(ids.contains(&r"HID\VID_046D&PID_C52B&MI_01&Col02\7&1111&0&0001"));
        assert!(ids.contains(&r"HID\VID_1209&PID_0001\7&5555&0&0000"));
    }

    #[test]
    fn suppresses_usb_and_bthenum_bus_wrappers_when_hid_children_exist() {
        let usb_iface_id = r"USB\VID_046D&PID_C52B&MI_00\6&2222&0&0000";
        let mut usb_wrapper = raw_node(usb_iface_id);
        usb_wrapper.name = "USB Input Device".into();
        usb_wrapper.parent_chain = vec![r"USB\VID_046D&PID_C52B\5&3333&0&1".into()];

        let mut usb_hid_child = raw_node(r"HID\VID_046D&PID_C52B&MI_00\7&1111&0&0000");
        usb_hid_child.name = "HID Keyboard Device".into();
        usb_hid_child.is_keyboard_class = true;
        usb_hid_child.usage_page = Some(0x01);
        usb_hid_child.usage = Some(0x06);
        usb_hid_child.parent_chain = vec![usb_iface_id.into()];

        let bthenum_id = r"BTHENUM\{00001124-0000-1000-8000-00805F9B34FB}_VID&0002057E_PID&2009\8&aaaa&0&AABBCCDDEEFF";
        let mut bthenum_wrapper = raw_node(bthenum_id);
        bthenum_wrapper.name = "Bluetooth HID Device".into();
        bthenum_wrapper.parent_chain = vec![r"BTH\MS_BTHBRB\7&bbbb&0&1".into()];

        let mut bt_hid_child = raw_node(
            r"HID\{00001124-0000-1000-8000-00805F9B34FB}_VID&0002057E_PID&2009\9&cccc&0&0000",
        );
        bt_hid_child.name = "HID-compliant game controller".into();
        bt_hid_child.usage_page = Some(0x01);
        bt_hid_child.usage = Some(0x05);
        bt_hid_child.parent_chain = vec![bthenum_id.into()];

        let standalone_bt_id = r"BTHENUM\{00001124-0000-1000-8000-00805F9B34FB}_VID&00021915_PID&EEEE\8&dddd&0&112233445566";
        let mut standalone_bt = raw_node(standalone_bt_id);
        standalone_bt.name = "Standalone BT Remote".into();
        standalone_bt.parent_chain = vec![r"BTH\MS_BTHBRB\7&bbbb&0&1".into()];

        let candidates = classify_and_build_candidates(vec![
            usb_wrapper,
            usb_hid_child,
            bthenum_wrapper,
            bt_hid_child,
            standalone_bt,
        ]);
        let ids: Vec<&str> = candidates.iter().map(|c| c.instance_id.as_str()).collect();
        assert_eq!(candidates.len(), 3, "got candidates: {ids:?}");
        assert!(!ids.contains(&usb_iface_id));
        assert!(!ids.contains(&bthenum_id));
        assert!(ids.contains(&r"HID\VID_046D&PID_C52B&MI_00\7&1111&0&0000"));
        assert!(ids.contains(
            &r"HID\{00001124-0000-1000-8000-00805F9B34FB}_VID&0002057E_PID&2009\9&cccc&0&0000"
        ));
        assert!(ids.contains(&standalone_bt_id));
    }

    #[test]
    fn filter_bound_quarbor_candidates_keeps_bound_and_recovery_nodes_including_registered_and_offline(
    ) {
        let mut bound_custom = raw_node(r"HID\VID_1189&PID_8890&MI_00\7&1111&0&0000");
        bound_custom.bound = true;
        bound_custom.name = "USB Macro Pad".into();

        let mut offline_recovery = raw_node(
            r"BTHLEDEVICE\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&01005D_PID&0001\sleep",
        );
        offline_recovery.present = false;
        offline_recovery.bound = false;
        offline_recovery.recovery_active = true;
        offline_recovery.name = "Sleeping Remote".into();

        let mut unbound_safe = raw_node(r"HID\VID_1209&PID_0001\7&2222&0&0000");
        unbound_safe.name = "Unbound Device".into();
        unbound_safe.usage_page = Some(0x0C);
        unbound_safe.usage = Some(0x01);

        let all = classify_and_build_candidates(vec![bound_custom, offline_recovery, unbound_safe]);
        assert_eq!(all.len(), 3);

        let bound_only = filter_bound_quarbor_candidates(all);
        assert_eq!(bound_only.len(), 2);
        let ids: Vec<&str> = bound_only.iter().map(|c| c.instance_id.as_str()).collect();
        assert!(ids.contains(&r"HID\VID_1189&PID_8890&MI_00\7&1111&0&0000"));
        assert!(ids.contains(
            &r"BTHLEDEVICE\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&01005D_PID&0001\sleep"
        ));
    }

    #[test]
    fn persists_and_clears_caution_pending_attach_marker() {
        let dir =
            std::env::temp_dir().join(format!("axonkey-caution-marker-{}", uuid::Uuid::new_v4()));
        let marker_path = dir.join(PENDING_ATTACH_MARKER_FILENAME);
        write_pending_attach_marker(
            &marker_path,
            r"HID\VID_1189&PID_8890\7&1234&0&0000",
            Some(&dir),
        );
        let read = read_pending_attach_marker(&marker_path).expect("marker persisted");
        assert_eq!(read.instance_id, r"HID\VID_1189&PID_8890\7&1234&0&0000");
        assert_eq!(
            read.resource_dir.as_deref(),
            Some(dir.to_string_lossy().as_ref())
        );
        clear_pending_attach_marker(&marker_path);
        assert!(read_pending_attach_marker(&marker_path).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
