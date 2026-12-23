use super::{voice, KIND, VOICE_ENGINE};
use crate::devices::descriptor_registry::{
    bundled_descriptor_for_kind, derive_kind_from_device_id, matches_bluetooth_vendor_source,
    matches_information, voice_engine, voice_key,
};
use crate::devices::engine::DescriptorEngine;

#[test]
fn chromecast_a0_matches_and_decodes_physical_buttons() {
    let kind = KIND;
    assert_eq!(voice_engine(kind), Some(VOICE_ENGINE));
    let descriptor = bundled_descriptor_for_kind(kind).unwrap();
    assert_eq!(
        derive_kind_from_device_id(&descriptor.id).as_deref(),
        Some(kind)
    );
    assert!(matches_information(
        kind,
        0x18d1,
        0x9450,
        Some("A0"),
        Some("Google Inc."),
        None
    ));
    assert!(!matches_information(
        kind,
        0x18d1,
        0x9450,
        Some("A3"),
        Some("Google Inc."),
        None
    ));
    assert!(matches_bluetooth_vendor_source(
        kind,
        0x18d1,
        0x9450,
        Some(1)
    ));
    assert!(!matches_bluetooth_vendor_source(
        kind,
        0x18d1,
        0x9450,
        Some(2)
    ));
    assert_eq!(voice_key(kind), Some("google-chromecast.voice"));
    let mut engine = DescriptorEngine::default();
    for (key, code) in [
        ("power", 1),
        ("up", 3),
        ("down", 4),
        ("left", 5),
        ("right", 6),
        ("center", 7),
        ("mute", 8),
        ("home", 10),
        ("back", 11),
        ("volumeUp", 12),
        ("volumeDown", 13),
        ("youtube", 14),
        ("netflix", 15),
        ("input", 17),
    ] {
        let id = format!("google-chromecast.{key}");
        assert_eq!(
            engine.accept(descriptor, &[1, code, 0]),
            [(id.clone(), true)]
        );
        assert_eq!(engine.accept(descriptor, &[1, 0, 0]), [(id, false)]);
    }
    assert!(engine.accept(descriptor, &[4, 3, 2, 26]).is_empty());
}

#[test]
fn chromecast_uses_its_own_control_input() {
    let descriptor = super::descriptor().unwrap();
    assert!(voice::matches(KIND));
    assert_eq!(
        voice::input(descriptor).unwrap().id,
        "google-chromecast.voice"
    );
    for other in ["rc003", "tclRc902n", "tclRc902v"] {
        assert!(!voice::matches(other));
        assert!(voice::input(bundled_descriptor_for_kind(other).unwrap()).is_none());
    }
}

#[test]
fn chromecast_remote_stop_ends_the_stream_without_a_host_close() {
    use crate::audio_service::atvv::SessionEvent;
    let now = std::time::Instant::now();
    let mut session = voice::session();
    assert_eq!(
        session.begin_negotiation(now).tx_commands,
        [vec![0x0a, 1, 0, 0, 2, 3]]
    );
    session.handle_control(&[0x0b, 1, 0, 2, 3, 0, 128, 0, 0], now);
    let start = [4, 3, 2, 129];
    let opened = session.handle_control(&start, now);
    assert!(matches!(
        opened.events.as_slice(),
        [SessionEvent::SessionStarted {
            stream_id: 129,
            sample_rate: 16000
        }]
    ));
    assert!(session.handle_audio(&[0x11; 64], now).events.is_empty());
    assert!(session.handle_control(&start, now).events.is_empty());
    let decoded = session.handle_audio(&[0x11; 64], now);
    assert!(
        matches!(decoded.events.as_slice(), [SessionEvent::PcmChunk { samples, .. }] if samples.len()==256)
    );
    let stop = session.handle_control(&[0, 0], now);
    assert!(matches!(
        stop.events.as_slice(),
        [SessionEvent::SessionStopped {
            stream_id: 129,
            reason: 0
        }]
    ));
    assert_eq!(session.active_stream_id(), None);
}
