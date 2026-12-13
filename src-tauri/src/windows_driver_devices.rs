use std::collections::{HashMap, HashSet};
use std::path::Path;
use windows::core::{GUID, PCWSTR};
use windows::Win32::Devices::DeviceAndDriverInstallation::*;
use windows::Win32::Devices::Properties::{DEVPKEY_Device_IsPresent, DEVPROPTYPE};
use windows::Win32::Foundation::{
    ERROR_INSUFFICIENT_BUFFER, ERROR_INVALID_DATA, ERROR_NO_MORE_ITEMS,
};
use winreg::{enums::HKEY_LOCAL_MACHINE, RegKey};

use crate::quarbor_installer::Device;

const HID_CLASS: GUID = GUID::from_u128(0x745a17a0_74d3_11d0_b6fe_00a0c90f57da);
const KEYBOARD_CLASS: GUID = GUID::from_u128(0x4d36e96b_e325_11ce_bfc1_08002be10318);
const MOUSE_CLASS: GUID = GUID::from_u128(0x4d36e96f_e325_11ce_bfc1_08002be10318);
const BINDINGS: &str = r"SOFTWARE\Quarbor\UniversalKeyboard\Bindings";

const MAX_PNP_PARENT_HOPS: usize = 32;
const MAX_BUFFER_RETRIES: usize = 3;

struct DeviceSet(HDEVINFO);
impl Drop for DeviceSet {
    fn drop(&mut self) {
        unsafe {
            let _ = SetupDiDestroyDeviceInfoList(self.0);
        }
    }
}

pub(crate) fn list() -> Result<Vec<Device>, String> {
    enumerate(DIGCF_ALLCLASSES)
}

pub(crate) fn list_present() -> Result<Vec<Device>, String> {
    enumerate(DIGCF_ALLCLASSES | DIGCF_PRESENT)
}

fn enumerate(flags: SETUP_DI_GET_CLASS_DEVS_FLAGS) -> Result<Vec<Device>, String> {
    let set = DeviceSet(
        unsafe { SetupDiGetClassDevsW(None, PCWSTR::null(), None, flags) }
            .map_err(|e| format!("无法枚举 Windows 设备：{e}"))?,
    );
    let recovery = match active_recovery_bindings() {
        Ok(map) => map,
        Err(error) => {
            log::warn!(
                target: "axonkey::driver",
                "Cannot read Quarbor recovery bindings registry; continuing with empty recovery set: {error}"
            );
            HashSet::new()
        }
    };
    let root = std::env::var_os("SystemRoot").ok_or("无法定位 Windows INF 目录。")?;
    let inf_dir = Path::new(&root).join("INF");
    let mut packages = HashMap::new();
    let mut devices = Vec::new();
    for index in 0.. {
        let mut info = SP_DEVINFO_DATA {
            cbSize: std::mem::size_of::<SP_DEVINFO_DATA>() as u32,
            ..Default::default()
        };
        match unsafe { SetupDiEnumDeviceInfo(set.0, index, &mut info) } {
            Ok(()) => {}
            Err(e) if e.code() == ERROR_NO_MORE_ITEMS.to_hresult() => break,
            Err(e) => {
                log::warn!(
                    target: "axonkey::driver",
                    "Skipping PnP device at index {index} due to SetupDiEnumDeviceInfo error: {e}"
                );
                continue;
            }
        }
        let instance_id = match instance_id(&set, &info) {
            Ok(id) if !id.is_empty() => id,
            Ok(_) => continue,
            Err(error) => {
                log::warn!(
                    target: "axonkey::driver",
                    "Skipping PnP device at index {index}: {error}"
                );
                continue;
            }
        };
        if !is_input_node(&instance_id, info.ClassGuid) {
            continue;
        }
        let driver_key = match property(&set, &info, SPDRP_DRIVER) {
            Ok(key) => key,
            Err(error) => {
                log::warn!(
                    target: "axonkey::driver",
                    "Cannot read SPDRP_DRIVER for {instance_id}: {error}"
                );
                String::new()
            }
        };
        let (inf, section) = match driver_binding(&driver_key) {
            Ok(binding) => binding,
            Err(error) => {
                log::warn!(
                    target: "axonkey::driver",
                    "Cannot read driver registry key for {instance_id}: {error}"
                );
                (String::new(), String::new())
            }
        };
        let bound = if inf.is_empty() {
            false
        } else if let Some(bound) = packages.get(&inf) {
            *bound
        } else {
            let bound = match std::fs::read(inf_dir.join(&inf)) {
                Ok(bytes) => universal_package(&bytes),
                Err(error) => {
                    log::warn!(
                        target: "axonkey::driver",
                        "Cannot read INF package {inf} for {instance_id}; treating as unbound: {error}"
                    );
                    false
                }
            };
            packages.insert(inf.clone(), bound);
            bound
        };
        let mut name = property(&set, &info, SPDRP_FRIENDLYNAME).unwrap_or_default();
        if name.is_empty() {
            name = property(&set, &info, SPDRP_DEVICEDESC).unwrap_or_default();
        }
        let hardware_id = property(&set, &info, SPDRP_HARDWAREID).unwrap_or_default();
        let is_present = match present(&set, &info) {
            Ok(value) => value,
            Err(error) => {
                log::warn!(
                    target: "axonkey::driver",
                    "Cannot read presence flag for {instance_id}: {error}"
                );
                false
            }
        };
        devices.push(Device {
            bluetooth_address: bluetooth_parent_address(info.DevInst),
            recovery_active: recovery.contains(&instance_id.to_ascii_uppercase()),
            instance_id,
            hardware_id,
            present: is_present,
            bound,
            name,
            inf,
            section,
        });
    }
    // Prefer live nodes when a paired device also has an older, offline instance.
    devices.sort_by(|a, b| {
        b.present
            .cmp(&a.present)
            .then_with(|| a.instance_id.cmp(&b.instance_id))
    });
    Ok(devices)
}

fn walk_parent_chain<F>(start: u32, max_hops: usize, mut inspect_and_parent: F) -> Option<String>
where
    F: FnMut(u32) -> (Option<String>, Option<u32>),
{
    let mut node = start;
    let mut visited = HashSet::with_capacity(max_hops.min(32));
    for _ in 0..max_hops {
        if node == 0 || !visited.insert(node) {
            return None;
        }
        let (found_address, parent) = inspect_and_parent(node);
        if found_address.is_some() {
            return found_address;
        }
        let next = parent?;
        if next == 0 || next == node {
            return None;
        }
        node = next;
    }
    None
}

fn bluetooth_parent_address(node: u32) -> Option<String> {
    walk_parent_chain(node, MAX_PNP_PARENT_HOPS, |current| {
        let mut id = [0u16; 512];
        if unsafe { CM_Get_Device_IDW(current, &mut id, 0) } != CR_SUCCESS {
            return (None, None);
        }
        let id = String::from_utf16_lossy(&id);
        if let Some(address) = classic_bluetooth_address(id.trim_end_matches('\0')) {
            return (Some(address), None);
        }
        let mut parent = 0;
        if unsafe { CM_Get_Parent(&mut parent, current, 0) } != CR_SUCCESS {
            return (None, None);
        }
        (None, Some(parent))
    })
}

fn classic_bluetooth_address(id: &str) -> Option<String> {
    let id = id.to_ascii_uppercase();
    let address = if let Some(rest) = id.strip_prefix(r"BTHENUM\DEV_") {
        rest.split('\\').next()?
    } else if id.starts_with(r"BTHENUM\{00001124-0000-1000-8000-00805F9B34FB}_") {
        id.rsplit('\\')
            .next()?
            .rsplit('&')
            .next()?
            .split('_')
            .next()?
    } else {
        return None;
    };
    (address.len() == 12 && address.bytes().all(|c| c.is_ascii_hexdigit()))
        .then(|| address.to_string())
}

fn is_input_node(id: &str, class: GUID) -> bool {
    let id = id.to_ascii_uppercase();
    !id.starts_with("ROOT\\QUARBORUNIVERSALKEYBOARDOUTPUT")
        && !id.starts_with("QUARBOR\\")
        && (matches!(class, HID_CLASS | KEYBOARD_CLASS | MOUSE_CLASS)
            || id.starts_with("HID\\")
            || crate::devices::shared::bluetooth_hid_service(&id).is_some())
}

fn instance_id(set: &DeviceSet, info: &SP_DEVINFO_DATA) -> Result<String, String> {
    let mut size = 0u32;
    for _ in 0..MAX_BUFFER_RETRIES {
        match unsafe { SetupDiGetDeviceInstanceIdW(set.0, info, None, Some(&mut size)) } {
            Ok(()) => {}
            Err(e) if e.code() == ERROR_INSUFFICIENT_BUFFER.to_hresult() => {}
            Err(e) => return Err(format!("无法读取设备实例 ID：{e}")),
        }
        if size == 0 {
            return Err("无法读取设备实例 ID：返回空缓冲区长度".into());
        }
        let mut buffer = vec![0u16; size as usize];
        match unsafe {
            SetupDiGetDeviceInstanceIdW(set.0, info, Some(&mut buffer), Some(&mut size))
        } {
            Ok(()) => {
                return Ok(String::from_utf16_lossy(&buffer)
                    .trim_end_matches('\0')
                    .into());
            }
            Err(e) if e.code() == ERROR_INSUFFICIENT_BUFFER.to_hresult() => continue,
            Err(e) => return Err(format!("无法读取设备实例 ID：{e}")),
        }
    }
    Err("无法读取设备实例 ID：缓冲区大小持续变化".into())
}

fn property(
    set: &DeviceSet,
    info: &SP_DEVINFO_DATA,
    key: SETUP_DI_REGISTRY_PROPERTY,
) -> Result<String, String> {
    let mut size = 0u32;
    for _ in 0..MAX_BUFFER_RETRIES {
        match unsafe {
            SetupDiGetDeviceRegistryPropertyW(set.0, info, key, None, None, Some(&mut size))
        } {
            Ok(()) => {}
            Err(e) if e.code() == ERROR_INVALID_DATA.to_hresult() => return Ok(String::new()),
            Err(e) if e.code() == ERROR_INSUFFICIENT_BUFFER.to_hresult() => {}
            Err(e) => return Err(format!("无法读取设备属性：{e}")),
        }
        if size == 0 {
            return Ok(String::new());
        }
        let mut bytes = vec![0u8; size as usize];
        match unsafe {
            SetupDiGetDeviceRegistryPropertyW(
                set.0,
                info,
                key,
                None,
                Some(&mut bytes),
                Some(&mut size),
            )
        } {
            Ok(()) => {
                let units: Vec<_> = bytes
                    .chunks_exact(2)
                    .map(|b| u16::from_le_bytes([b[0], b[1]]))
                    .collect();
                // HardwareID is REG_MULTI_SZ; expose its first (most specific) ID, as --list did.
                return Ok(String::from_utf16_lossy(&units)
                    .split('\0')
                    .next()
                    .unwrap_or_default()
                    .into());
            }
            Err(e) if e.code() == ERROR_INVALID_DATA.to_hresult() => return Ok(String::new()),
            Err(e) if e.code() == ERROR_INSUFFICIENT_BUFFER.to_hresult() => continue,
            Err(e) => return Err(format!("无法读取设备属性：{e}")),
        }
    }
    Err("无法读取设备属性：缓冲区大小持续变化".into())
}

fn present(set: &DeviceSet, info: &SP_DEVINFO_DATA) -> Result<bool, String> {
    let mut value = [0u8];
    let mut kind = DEVPROPTYPE::default();
    unsafe {
        SetupDiGetDevicePropertyW(
            set.0,
            info,
            &DEVPKEY_Device_IsPresent,
            &mut kind,
            Some(&mut value),
            None,
            0,
        )
    }
    .map_err(|e| format!("无法读取设备在线状态：{e}"))?;
    Ok(value[0] != 0)
}

fn driver_binding(driver: &str) -> std::io::Result<(String, String)> {
    if driver.is_empty() {
        return Ok((String::new(), String::new()));
    }
    let key = RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey(format!(r"SYSTEM\CurrentControlSet\Control\Class\{driver}"))?;
    Ok((
        optional_value(&key, "InfPath")?,
        optional_value(&key, "InfSection")?,
    ))
}

fn optional_value<T: winreg::types::FromRegValue + Default>(
    key: &RegKey,
    name: &str,
) -> std::io::Result<T> {
    match key.get_value(name) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        result => result,
    }
}

fn active_recovery_bindings() -> std::io::Result<HashSet<String>> {
    let root = match RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(BINDINGS) {
        Ok(key) => key,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(HashSet::new()),
        Err(e) => return Err(e),
    };
    let mut active = HashSet::new();
    for name_res in root.enum_keys() {
        let name = match name_res {
            Ok(name) => name,
            Err(error) => {
                log::warn!(
                    target: "axonkey::driver",
                    "Skipping unreadable Quarbor binding registry entry: {error}"
                );
                continue;
            }
        };
        let key = match root.open_subkey(&name) {
            Ok(key) => key,
            Err(error) => {
                log::warn!(
                    target: "axonkey::driver",
                    "Skipping Quarbor binding subkey {name}: {error}"
                );
                continue;
            }
        };
        let valid: u32 = optional_value(&key, "Valid").unwrap_or(0);
        let enabled: u32 = optional_value(&key, "Active").unwrap_or(0);
        if valid != 0 && enabled != 0 {
            if let Ok(id) = key.get_value::<String, _>("InstanceId") {
                if !id.trim().is_empty() {
                    active.insert(id.to_ascii_uppercase());
                }
            }
        }
    }
    Ok(active)
}

fn universal_package(bytes: &[u8]) -> bool {
    let text = if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
        let little = bytes[0] == 0xff;
        let units: Vec<_> = bytes[2..]
            .chunks_exact(2)
            .map(|b| {
                if little {
                    u16::from_le_bytes([b[0], b[1]])
                } else {
                    u16::from_be_bytes([b[0], b[1]])
                }
            })
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    };
    text.lines().any(|line| {
        line.split(';')
            .next()
            .unwrap_or_default()
            .split(['=', ',', ' ', '\t', '"', '\\', '/'])
            .any(|token| token.eq_ignore_ascii_case("QuarborUniversalKeyboardDriver.dll"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "read-only enumeration of live Windows PnP nodes"]
    fn present_inventory_excludes_historical_nodes() {
        let expected: HashSet<_> = list()
            .unwrap()
            .into_iter()
            .filter(|device| device.present)
            .map(|device| device.instance_id)
            .collect();
        let actual = list_present().unwrap();
        assert!(actual.iter().all(|device| device.present));
        assert_eq!(
            actual
                .into_iter()
                .map(|device| device.instance_id)
                .collect::<HashSet<_>>(),
            expected
        );
    }

    #[test]
    fn recognizes_package_identity_not_generic_umdf_service_or_section() {
        assert!(universal_package(
            b"[SourceDisksFiles]\nQuarborUniversalKeyboardDriver.dll=1"
        ));
        assert!(!universal_package(
            b"[BleKeyboard.NT.Services]\nAddService=mshidumdf\n;QuarborUniversalKeyboardDriver.dll"
        ));
        assert!(!universal_package(b"QuarborHIDFilterUserDriver.dll=1"));
        assert!(!universal_package(
            b"OtherQuarborUniversalKeyboardDriver.dll=1"
        ));
        let wide: Vec<_> = [0xff, 0xfe]
            .into_iter()
            .chain(
                "quarboruniversalkeyboarddriver.dll=1"
                    .encode_utf16()
                    .flat_map(u16::to_le_bytes),
            )
            .collect();
        assert!(universal_package(&wide));
    }
    #[test]
    fn includes_hid_children_and_ble_parents_but_not_generated_output_nodes() {
        assert!(is_input_node(
            r"HID\VID_2717&PID_32B8\child",
            KEYBOARD_CLASS
        ));
        assert!(is_input_node(
            r"BTHLEDEVICE\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&012717_PID&32B8\parent",
            GUID::zeroed()
        ));
        assert!(is_input_node(
            r"BTHLEDEVICE{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&050416_PID&0300_REV&0505_0CF3CE7F241E\8&11237C06&0&0025",
            GUID::zeroed()
        ));
        assert!(!is_input_node(
            r"ROOT\QUARBORUNIVERSALKEYBOARDOUTPUT\0000",
            HID_CLASS
        ));
        assert!(!is_input_node(r"PCI\unrelated", GUID::zeroed()));
    }
    #[test]
    fn reads_classic_bluetooth_address_from_device_and_hid_service_nodes() {
        for id in [
            r"BTHENUM\Dev_98B6E7D1E25C\B&6329654&0&BLUETOOTHDEVICE_98B6E7D1E25C",
            r"BTHENUM\{00001124-0000-1000-8000-00805F9B34FB}_VID&0002045e_PID&02e0\B&6329654&0&98B6E7D1E25C_C00000000",
        ] {
            assert_eq!(
                classic_bluetooth_address(id).as_deref(),
                Some("98B6E7D1E25C")
            );
        }
        assert_eq!(
            classic_bluetooth_address(r"HID\VID_045E&PID_02E0\C&1B61B8A0&0&0000"),
            None
        );
        assert_eq!(
            classic_bluetooth_address(r"BTHENUM\DEV_invalid\instance"),
            None
        );
    }

    #[test]
    fn walk_parent_chain_stops_on_self_loops_cycles_zero_and_hop_limit() {
        // Self-loop: node 7 -> parent 7
        let mut calls = 0;
        let res = walk_parent_chain(7, MAX_PNP_PARENT_HOPS, |n| {
            calls += 1;
            (None, Some(n))
        });
        assert_eq!(res, None);
        assert_eq!(calls, 1);

        // 2-cycle: 10 -> 20 -> 10
        let mut cycle_calls = 0;
        let res = walk_parent_chain(10, MAX_PNP_PARENT_HOPS, |n| {
            cycle_calls += 1;
            (None, Some(if n == 10 { 20 } else { 10 }))
        });
        assert_eq!(res, None);
        assert_eq!(cycle_calls, 2);

        // Zero parent terminates immediately
        let mut zero_calls = 0;
        let res = walk_parent_chain(5, MAX_PNP_PARENT_HOPS, |_| {
            zero_calls += 1;
            (None, Some(0))
        });
        assert_eq!(res, None);
        assert_eq!(zero_calls, 1);

        // Deep chain bounded at MAX_PNP_PARENT_HOPS
        let mut hop_calls = 0;
        let res = walk_parent_chain(1, MAX_PNP_PARENT_HOPS, |n| {
            hop_calls += 1;
            (None, Some(n + 1))
        });
        assert_eq!(res, None);
        assert_eq!(hop_calls, MAX_PNP_PARENT_HOPS);

        // Succeeds when ancestor matches within hop limit
        let found = walk_parent_chain(1, MAX_PNP_PARENT_HOPS, |n| {
            if n == 4 {
                (Some("98B6E7D1E25C".into()), None)
            } else {
                (None, Some(n + 1))
            }
        });
        assert_eq!(found.as_deref(), Some("98B6E7D1E25C"));
    }

    #[test]
    #[ignore = "read-only inventory of connected Windows Xbox nodes"]
    fn connected_xbox_inventory() {
        let devices = list_present().unwrap();
        for device in &devices {
            if device.instance_id.to_ascii_uppercase().contains("02E0") {
                eprintln!("XBOX_NODE={device:?}");
            }
        }
        let api = hidapi::HidApi::new().unwrap();
        for device in api
            .device_list()
            .filter(|d| d.vendor_id() == 0x045e && d.product_id() == 0x02e0)
        {
            eprintln!(
                "XBOX_HID path={:?} serial={:?}",
                device.path(),
                device.serial_number()
            );
            let node = devices
                .iter()
                .find(|d| d.matches_kind("xboxBluetooth") && d.present)
                .expect("connected Xbox must have a matching driver node");
            assert!(
                node.bluetooth_address().is_some(),
                "Xbox driver node must retain Bluetooth identity"
            );
        }
    }

    #[test]
    #[ignore = "read-only comparison with the bundled installer and live Windows PnP"]
    fn native_inventory_matches_installer() {
        let resources = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let exe = crate::quarbor_installer::find(resources).unwrap();
        let expected = crate::quarbor_installer::invoke(&exe, "list", None, None)
            .unwrap()
            .devices;
        let actual = list().unwrap();
        for device in &expected {
            let found = actual
                .iter()
                .find(|d| d.instance_id.eq_ignore_ascii_case(&device.instance_id))
                .unwrap_or_else(|| panic!("missing {}", device.instance_id));
            assert_eq!(
                (found.present, found.bound, found.recovery_active),
                (device.present, device.bound, device.recovery_active),
                "{}",
                device.instance_id
            );
            assert!(
                found.inf.eq_ignore_ascii_case(&device.inf),
                "{} INF",
                device.instance_id
            );
            assert!(
                found.section.eq_ignore_ascii_case(&device.section),
                "{} section",
                device.instance_id
            );
        }
        eprintln!(
            "Verified {} installer devices against {} native devices",
            expected.len(),
            actual.len()
        );
    }
}
