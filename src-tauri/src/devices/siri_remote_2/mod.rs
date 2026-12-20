//! Apple Siri Remote (2nd Gen A2540 / 3rd Gen A2854) descriptor entry.
//! Supports both raw BLE 0xFB 16-bit button bitmasks and Consumer / Keyboard HID usages.

use super::device_descriptor::DeviceDescriptor;
use std::sync::OnceLock;

pub(crate) fn descriptor() -> Option<&'static DeviceDescriptor> {
    static DESCRIPTOR: OnceLock<Option<DeviceDescriptor>> = OnceLock::new();
    super::descriptor_registry::load(
        include_str!("../../../../public/device-descriptors/siri-remote-2.svg"),
        &DESCRIPTOR,
    )
}

#[cfg(test)]
mod tests {
    use crate::devices::{
        descriptor_registry::{
            derive_kind_from_device_id, descriptor_for_kind, matches_bluetooth_vendor_source,
            matches_hardware, matches_hardware_for_transport, matches_instance,
        },
        device_descriptor::parse_svg,
        engine::DescriptorEngine,
    };
    use quick_xml::{events::Event, Reader, XmlVersion};
    use std::collections::HashMap;

    const KIND: &str = "siriRemote2";
    const DESCRIPTOR_ID: &str = "siri-remote-2";

    #[test]
    fn siri_remote_2_svg_passes_strict_runtime_parser_and_derives_kind() {
        let svg = include_str!("../../../../public/device-descriptors/siri-remote-2.svg");
        let parsed = parse_svg(svg).expect("siri-remote-2.svg must pass strict parse_svg");
        assert_eq!(parsed.id, DESCRIPTOR_ID);
        assert_eq!(parsed.vendor, "Apple");
        assert_eq!(parsed.model, "A2540 / A2854");
        assert_eq!(parsed.inputs.len(), 13);
        assert_eq!(
            derive_kind_from_device_id(DESCRIPTOR_ID).as_deref(),
            Some(KIND)
        );
    }

    #[test]
    fn ble_0xfb_bitmask_reports_drive_all_13_buttons_and_chords() {
        let descriptor = descriptor_for_kind(KIND).unwrap();
        let svg = include_str!("../../../../public/device-descriptors/siri-remote-2.svg");
        let mut reader = Reader::from_str(svg);
        let mut key = String::new();
        let mut tested = 0;
        loop {
            match reader.read_event().unwrap() {
                Event::Start(element) if element.name().as_ref() == b"ak:input" => {
                    key = element
                        .attributes()
                        .map(Result::unwrap)
                        .find(|attr| attr.key.as_ref() == b"id")
                        .unwrap()
                        .normalized_value(XmlVersion::Implicit1_0)
                        .unwrap()
                        .into_owned();
                }
                Event::Empty(element) if element.name().as_ref() == b"ak:hid-capture" => {
                    let attributes = element
                        .attributes()
                        .map(Result::unwrap)
                        .map(|attr| {
                            (
                                String::from_utf8(attr.key.as_ref().to_vec()).unwrap(),
                                attr.normalized_value(XmlVersion::Implicit1_0)
                                    .unwrap()
                                    .into_owned(),
                            )
                        })
                        .collect::<HashMap<_, _>>();
                    let bytes = |value: &str| {
                        value
                            .split_whitespace()
                            .map(|byte| u8::from_str_radix(byte, 16).unwrap())
                            .collect::<Vec<_>>()
                    };
                    let mut engine = DescriptorEngine::default();
                    let press = bytes(&attributes["press"]);
                    let release = bytes(&attributes["release"]);
                    assert_eq!(
                        engine.accept(descriptor, &press),
                        [(key.clone(), true)],
                        "{KIND}: {key}"
                    );
                    assert!(engine.accept(descriptor, &press).is_empty());
                    assert_eq!(engine.accept(descriptor, &release), [(key.clone(), false)]);
                    tested += 1;
                }
                Event::Eof => break,
                _ => {}
            }
        }
        assert_eq!(tested, 13);
        assert!(descriptor.inputs.iter().all(|input| !input.original));
        assert!(descriptor.voices.is_empty());

        // Multi-key chord: Select (0x0800) + Siri (0x2000) + Up (0x0002)
        let mut engine = DescriptorEngine::default();
        assert_eq!(
            engine.accept(descriptor, &[0xFB, 0x28, 0x02]),
            [
                ("siri-remote-2.select".into(), true),
                ("siri-remote-2.siri".into(), true),
                ("siri-remote-2.up".into(), true),
            ]
        );
        // Touchpad (0xFC, 11/18 bytes) and Audio (0xFA, 100 bytes) streams must not clear held buttons
        let mut touch_1 = [0u8; 11];
        touch_1[0] = 0xFC;
        assert!(engine.accept(descriptor, &touch_1).is_empty());
        let mut touch_2 = [0u8; 18];
        touch_2[0] = 0xFC;
        assert!(engine.accept(descriptor, &touch_2).is_empty());
        let mut opus_audio = [0u8; 100];
        opus_audio[0] = 0xFA;
        assert!(engine.accept(descriptor, &opus_audio).is_empty());

        // Release Up while keeping Select and Siri held
        assert_eq!(
            engine.accept(descriptor, &[0xFB, 0x28, 0x00]),
            [("siri-remote-2.up".into(), false)]
        );
        assert_eq!(
            engine.accept(descriptor, &[0xFB, 0x00, 0x00]),
            [
                ("siri-remote-2.select".into(), false),
                ("siri-remote-2.siri".into(), false),
            ]
        );
    }

    #[test]
    fn viberemote_consumer_and_keyboard_usages_decode_across_report_variants() {
        let descriptor = descriptor_for_kind(KIND).unwrap();
        for (usage, expected_key) in [
            (0x0030u16, "siri-remote-2.power"),
            (0x0042, "siri-remote-2.up"),
            (0x0045, "siri-remote-2.right"),
            (0x0043, "siri-remote-2.down"),
            (0x0044, "siri-remote-2.left"),
            (0x0041, "siri-remote-2.select"),
            (0x0080, "siri-remote-2.select"),
            (0x0224, "siri-remote-2.back"),
            (0x0040, "siri-remote-2.back"),
            (0x0060, "siri-remote-2.tv"),
            (0x0223, "siri-remote-2.tv"),
            (0x00CD, "siri-remote-2.play-pause"),
            (0x00B0, "siri-remote-2.play-pause"),
            (0x00B1, "siri-remote-2.play-pause"),
            (0x00E2, "siri-remote-2.mute"),
            (0x00E9, "siri-remote-2.volume-up"),
            (0x00EA, "siri-remote-2.volume-down"),
            (0x0004, "siri-remote-2.siri"),
            (0x0221, "siri-remote-2.siri"),
        ] {
            let [lo, hi] = usage.to_le_bytes();
            for (press, release) in [
                (vec![0x01, lo, hi], vec![0x01, 0x00, 0x00]),
                (vec![0x02, lo, hi], vec![0x02, 0x00, 0x00]),
                (vec![0x03, lo, hi], vec![0x03, 0x00, 0x00]),
                (vec![lo, hi], vec![0x00, 0x00]),
            ] {
                let mut engine = DescriptorEngine::default();
                assert_eq!(
                    engine.accept(descriptor, &press),
                    [(expected_key.into(), true)],
                    "consumer usage {usage:#06x} in {press:02x?}"
                );
                assert_eq!(
                    engine.accept(descriptor, &release),
                    [(expected_key.into(), false)]
                );
            }
        }

        for (usage, expected_key) in [
            (0x66u8, "siri-remote-2.power"),
            (0x52, "siri-remote-2.up"),
            (0x4F, "siri-remote-2.right"),
            (0x51, "siri-remote-2.down"),
            (0x50, "siri-remote-2.left"),
            (0x2C, "siri-remote-2.select"),
            (0x29, "siri-remote-2.back"),
            (0x28, "siri-remote-2.tv"),
        ] {
            let mut engine = DescriptorEngine::default();
            assert_eq!(
                engine.accept(descriptor, &[0, 0, usage, 0, 0, 0, 0, 0]),
                [(expected_key.into(), true)]
            );
            assert_eq!(
                engine.accept(descriptor, &[0; 8]),
                [(expected_key.into(), false)]
            );
            assert_eq!(
                engine.accept(descriptor, &[1, 0, 0, usage, 0, 0, 0, 0, 0]),
                [(expected_key.into(), true)]
            );
            assert_eq!(
                engine.accept(descriptor, &[1, 0, 0, 0, 0, 0, 0, 0, 0]),
                [(expected_key.into(), false)]
            );
        }
    }

    #[test]
    fn hardware_identity_matches_a2540_and_a2854_over_ble_and_usb_while_rejecting_magic_mouse() {
        for pid in [0x0314, 0x0315] {
            assert!(matches_hardware_for_transport(
                KIND,
                0x004c,
                pid,
                Some(0x0c),
                Some(0x01),
                Some("bluetooth-hid")
            ));
            assert!(matches_hardware_for_transport(
                KIND,
                0x004c,
                pid,
                Some(0xff00),
                Some(0x0b),
                Some("bluetooth-hid")
            ));
            assert!(matches_hardware_for_transport(
                KIND,
                0x05ac,
                pid,
                Some(0x0c),
                Some(0x01),
                Some("usb-hid")
            ));
            assert!(matches_bluetooth_vendor_source(KIND, 0x004c, pid, Some(1)));
            assert!(matches_bluetooth_vendor_source(KIND, 0x004c, pid, Some(2)));
        }

        assert!(matches_instance(
            KIND,
            r"BTHLEDEVICE\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&01004C_PID&0314\instance"
        ));
        assert!(matches_instance(
            KIND,
            r"BTHLEDEVICE\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&02004C_PID&0315\instance"
        ));
        assert!(matches_instance(KIND, r"HID\VID_05AC&PID_0314\instance"));
        assert!(matches_instance(KIND, r"USB\VID_05AC&PID_0315\instance"));

        // Reject Magic Mouse (0x0269), Gen 1 Siri Remote (0x0266 / 0x026D), Sensor collection (0x20), and Classic BT on USB VID
        assert!(!matches_hardware(
            KIND,
            0x004c,
            0x0269,
            Some(0x0c),
            Some(0x01)
        ));
        assert!(!matches_hardware(
            KIND,
            0x004c,
            0x0266,
            Some(0x0c),
            Some(0x01)
        ));
        assert!(!matches_hardware(
            KIND,
            0x004c,
            0x0314,
            Some(0x20),
            Some(0xe0)
        ));
        assert!(!matches_instance(
            KIND,
            r"BTHENUM\VID_05AC&PID_0314\instance"
        ));
    }
}
