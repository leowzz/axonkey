#[cfg(test)]
mod tests {
    use crate::devices::cmiot_a15::{HidSession, ReportState};
    use crate::devices::descriptor_registry::original_usage;

    #[test]
    fn captured_delete_hash_and_digit_reports_press_and_release() {
        let mut state = ReportState::for_kind("gsR30d");
        for (usage, key) in [
            (0x1e, "gsR30d.digit1"),
            (0x55, "gsR30d.delete"),
            (0xcc, "gsR30d.hash"),
        ] {
            let press = [1, 0, 0, usage, 0, 0, 0, 0, 0];
            assert_eq!(state.accept(&press), [(key, true)]);
            assert_eq!(state.accept(&[1, 0, 0, 0, 0, 0, 0, 0, 0]), [(key, false)]);
        }
    }

    #[test]
    fn delete_and_hash_also_accept_four_byte_keyboard_reports() {
        let mut state = ReportState::for_kind("gsR30d");
        assert_eq!(state.accept(&[1, 0, 0, 0x55]), [("gsR30d.delete", true)]);
        assert_eq!(state.accept(&[1, 0, 0, 0]), [("gsR30d.delete", false)]);
        assert_eq!(state.accept(&[1, 0, 0, 0xcc]), [("gsR30d.hash", true)]);
        assert_eq!(state.accept(&[1, 0, 0, 0]), [("gsR30d.hash", false)]);
        assert_eq!(original_usage("gsR30d", "gsR30d.digit1"), Some((7, 0x1e)));
        assert_eq!(original_usage("gsR30d", "gsR30d.delete"), None);
    }

    #[test]
    fn hid_session_keeps_voice_recording_and_digit_keys() {
        let mut session = HidSession::for_kind("gsR30d");
        session.start(crate::devices::cmiot_a15::recording::RecordingMode::Hold);
        assert_eq!(
            session
                .accept(&[1, 0, 0, 0x55, 0, 0, 0, 0, 0], |_| Ok(()))
                .unwrap()
                .0,
            [("gsR30d.delete", true)]
        );
        let mut voice = [0; 21];
        voice[..4].copy_from_slice(&[0xf8, 0x82, 3, 1]);
        let mut writes = Vec::new();
        assert_eq!(
            session
                .accept(&voice, |report| {
                    writes.push(report);
                    Ok(())
                })
                .unwrap()
                .0,
            [("gsR30d.voice", true)]
        );
        assert!(session.recording());
        voice[3] = 0;
        session
            .accept(&voice, |report| {
                writes.push(report);
                Ok(())
            })
            .unwrap();
        assert!(!session.recording());
        assert_eq!(writes, [[0xfb, 1], [0xfb, 0]]);
    }
}
