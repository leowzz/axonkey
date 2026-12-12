//! 咪鼠键盘麦克风：把厂商 HID 里的 mSBC 音频流解成 PCM。
//!
//! 这台键盘的麦克风不暴露成系统录音设备（USB / 蓝牙都没有 Audio class 接口），
//! 音频只走 Usage Page `0xFF12` 的私有集合：主机写 `0x03` 开麦，设备用 report
//! `0x1B` 连推 mSBC 压缩帧，主机写 `0x04` 停麦。
//!
//! 解出来的 PCM 与官方客户端同源，可以直接推给 `windows_vmic` 的虚拟麦克风，
//! 于是系统里任何应用（微信输入法、会议软件、录音工具）都能把它当麦克风用。

pub(crate) mod msbc;
mod tables;

#[cfg(target_os = "windows")]
pub(crate) mod capture;

pub(crate) use msbc::{MsbcDecoder, MSBC_SAMPLE_RATE, PAYLOAD_LEN, SAMPLES_PER_PAYLOAD};

/// 设备描述符里这台键盘的 kind 标识
pub(crate) const KIND: &str = "mimouseMk17";

/// 厂商集合里的音频 report id
pub(crate) const AUDIO_REPORT_ID: u8 = 0x1B;

/// 开麦命令：`05 FF F1 FE C0 03 00 EF`（官方 `EncodeHid_Normal(cmd=App_Ask_Voice)`）
pub(crate) const CMD_ASK_VOICE: u8 = 0x03;
/// 停麦命令
pub(crate) const CMD_STOP_VOICE: u8 = 0x04;
/// 应用握手：让设备从零售模式进应用模式（官方启动时先发这个）
pub(crate) const CMD_APP_OPEN: u8 = 0x01;
/// 校验挑战：官方 `App_Verify_HidType`，带 32 字节随机数，**必须走通道 1**
pub(crate) const CMD_VERIFY: u8 = 0x0F;
/// 心跳：官方每 1000ms 发一次，固件连续 3 秒收不到就认为应用掉线
pub(crate) const CMD_HEARTBEAT: u8 = 0x05;

/// 语音打字键的按下码。松开码是 `0x39`（不是其它键常见的 `+0x0F`）。
pub(crate) const VOICE_KEY_DOWN: u8 = 0x30;

/// 拼一条厂商命令帧。
pub(crate) fn command_frame(cmd: u8) -> [u8; 8] {
    [0x05, 0xFF, 0xF1, 0xFE, 0xC0, cmd, 0x00, 0xEF]
}

/// 拼一条校验挑战帧（40 字节：帧头 7 + 32 字节随机数 + 帧尾）。
pub(crate) fn verify_frame(challenge: &[u8; 32]) -> [u8; 40] {
    let mut frame = [0u8; 40];
    frame[..7].copy_from_slice(&[0x05, 0xFF, 0xF1, 0xFE, 0xC0, CMD_VERIFY, 0x20]);
    frame[7..39].copy_from_slice(challenge);
    frame[39] = 0xEF;
    frame
}

/// 这一帧是不是「语音打字"键按下」：`05 FF F1 FE C0 9F 01 30 EF …`。
///
/// 三颗官方键（语音 / 翻译 / 截图）只有在主机做完校验挑战、并且用心跳维持
/// 会话之后才会被固件转发；否则固件自己吞掉（离线时甚至会代替主机打开官网）。
pub(crate) fn is_voice_key_down(report: &[u8]) -> bool {
    report.len() >= 9
        && report[..7] == [0x05, 0xFF, 0xF1, 0xFE, 0xC0, 0x9F, 0x01]
        && report[7] == VOICE_KEY_DOWN
}

/// 从一条原始 report 里取出音频负载（60 字节）。
///
/// 真实帧是 `[0x1B][序号][60 字节]`，共 62 字节，固定以 report id 开头。
///
/// 这里**只认 `0x1B`**：厂商集合里的按键帧是 `05 FF F1 FE C0 9F 01 …`，
/// 长度同样是 60 多字节。曾经为了兼容"驱动去掉了 report id"的猜测，加过
/// 一条"长度 60~67 就当音频"的兜底，结果把每一条按键帧都当音频吃掉，
/// 单击/长按全部失效。宁可漏音频，也不能误吞按键。
pub(crate) fn audio_payload(report: &[u8]) -> Option<&[u8]> {
    if report.first() != Some(&AUDIO_REPORT_ID) || report.len() < 2 + PAYLOAD_LEN {
        return None;
    }
    Some(&report[2..2 + PAYLOAD_LEN])
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 62 字节的音频帧：report id 0x1B + 序号 + 60 字节负载。
    #[test]
    fn audio_frame_is_recognised() {
        let mut frame = vec![AUDIO_REPORT_ID, 0x2A];
        frame.extend([0x11u8; PAYLOAD_LEN]);
        let payload = audio_payload(&frame).expect("audio frame must decode");
        assert_eq!(payload.len(), PAYLOAD_LEN);
        assert_eq!(payload[0], 0x11);
    }

    /// 按键帧 `05 FF F1 FE C0 9F 01 <state> EF 00…EF` 与音频帧**长度完全相同**（都是 62），
    /// 只是首字节不是 0x1B。回归用例取自真实采集（`mimouse-capture-stream.json`）。
    #[test]
    fn vendor_key_frame_is_not_audio() {
        let mut frame = vec![0x05u8, 0xFF, 0xF1, 0xFE, 0xC0, 0x9F, 0x01, 0x38, 0xEF];
        while frame.len() < 62 {
            frame.push(0);
        }
        *frame.last_mut().unwrap() = 0xEF;
        assert_eq!(frame.len(), 62);
        assert!(audio_payload(&frame).is_none());
    }

    #[test]
    fn short_or_idless_reports_are_ignored() {
        assert!(audio_payload(&[]).is_none());
        assert!(audio_payload(&[AUDIO_REPORT_ID]).is_none());
        let mut tiny = vec![AUDIO_REPORT_ID, 0x01];
        tiny.extend([0u8; 8]);
        assert!(audio_payload(&tiny).is_none());
    }

    /// 校验挑战帧：`05 FF F1 FE C0 0F 20 <32 字节> EF`，共 40 字节。
    /// 通道字节必须是 `FF F1`（通道 1），实测通道 0 设备不回包。
    #[test]
    fn verify_frame_carries_the_challenge_on_channel_one() {
        let challenge = [0xA5u8; 32];
        let frame = verify_frame(&challenge);
        assert_eq!(frame.len(), 40);
        assert_eq!(
            &frame[..7],
            &[0x05, 0xFF, 0xF1, 0xFE, 0xC0, CMD_VERIFY, 0x20]
        );
        assert_eq!(&frame[7..39], &challenge[..]);
        assert_eq!(frame[39], 0xEF);
    }

    /// 语音键按下帧来自真实采集（`session-probe.json`，20:20）。
    #[test]
    fn voice_key_down_is_recognised() {
        let mut frame = vec![0x05u8, 0xFF, 0xF1, 0xFE, 0xC0, 0x9F, 0x01, 0x30, 0xEF];
        while frame.len() < 62 {
            frame.push(0);
        }
        assert!(is_voice_key_down(&frame));
        // 松开码 0x39、AI 键 0x33 都不能算语音键按下
        frame[7] = 0x39;
        assert!(!is_voice_key_down(&frame));
        frame[7] = 0x33;
        assert!(!is_voice_key_down(&frame));
        // 音频帧更不能命中
        assert!(!is_voice_key_down(&[0x1B, 0x01, 0xAD, 0x31, 0x0C]));
    }
}
