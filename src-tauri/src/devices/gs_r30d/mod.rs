#[cfg(test)]
mod tests {
    use crate::devices::cmiot_a15::ReportState;

    #[test]
    fn captured_delete_hash_and_digit_reports_press_and_release() {
        let mut state = ReportState::for_kind("chinaMobile4bf6ee");
        for (usage, key) in [
            (0x1e, "china-mobile-4bf6ee.digit1"),
            (0x55, "china-mobile-4bf6ee.delete"),
            (0xcc, "china-mobile-4bf6ee.hash"),
        ] {
            let press = [1, 0, 0, usage, 0, 0, 0, 0, 0];
            assert_eq!(state.accept(&press), [(key, true)]);
            assert_eq!(state.accept(&[1, 0, 0, 0, 0, 0, 0, 0, 0]), [(key, false)]);
        }
    }
}
