//! 键盘麦克风 → Axonkey 虚拟麦克风。
//!
//! 一台 reader 一个实例：把厂商集合里的 mSBC 音频流解成 PCM，推进
//! `windows_vmic` 的混音器。虚拟麦克风是系统级设备，所以推上去之后
//! **任何应用都能把它当普通麦克风用** —— 微信输入法的语音、会议软件、
//! 录音工具都不需要知道键盘的存在。
//!
//! 生命周期约定：
//!
//! - reader 一打开就发校验挑战 + `App_Open`，之后每秒一次心跳维持“应用在线”
//!   （不做这套，语音打字 / 翻译 / 截图三颗键固件根本不转发）
//! - 语音键按下时立刻开麦，和输入法开始录音同时进行，少丢开头的字
//! - 每 2 秒收不到音频就重发一次开麦命令，蓝牙链路静默断流时会自动救回来
//! - 驱动没装时不开麦，避免白耗电

use hidapi::HidDevice;
use std::time::{Duration, Instant};

use super::msbc::MsbcDecoder;
use super::{
    audio_payload, command_frame, is_voice_key_down, verify_frame, CMD_APP_OPEN, CMD_ASK_VOICE,
    CMD_HEARTBEAT, CMD_STOP_VOICE,
};
use crate::windows_vmic::{self, AudioSource};

/// 超过这么久没收到音频就重发开麦命令。
const KEEPALIVE: Duration = Duration::from_secs(2);
/// 开麦命令之后的固件启动时间，实测约 375ms（这段时间收不到音频是正常的）。
const DEVICE_WARMUP: Duration = Duration::from_millis(900);
/// 心跳间隔：官方是 1000ms，这里留一点余量提前发。
const HEARTBEAT: Duration = Duration::from_millis(900);
/// 开麦后超过这么久都没人录虚拟麦克风，就把麦关掉（省电，避免蓝牙一直传音频）。
const IDLE_CLOSE: Duration = Duration::from_millis(2500);

pub(crate) struct VoiceCapture {
    decoder: MsbcDecoder,
    source: AudioSource,
    open: bool,
    session: bool,
    last_beat: Instant,
    last_audio: Instant,
    last_try: Instant,
    opened_at: Instant,
    samples: u64,
}

impl VoiceCapture {
    pub(crate) fn new() -> Self {
        let now = Instant::now();
        Self {
            decoder: MsbcDecoder::new(),
            source: windows_vmic::source(),
            open: false,
            session: false,
            last_beat: now,
            last_audio: now,
            last_try: now,
            opened_at: now,
            samples: 0,
        }
    }

    /// 打开应用会话：发校验挑战 + `App_Open`。
    ///
    /// 只发 `App_Open` 是不够的。固件要看到一次 `App_Verify_HidType` 挑战
    /// （32 字节随机数，通道 1）才肯把「语音打字 / 翻译 / 截图」三颗键转发给主机，
    /// 之后还要靠每秒一次的心跳维持；静默 3 秒就判掉线、退回自己处理。
    /// 之前只握手不心跳，所以这三颗键一条帧都不上报。
    pub(crate) fn begin_session(device: &HidDevice) {
        let challenge = challenge_bytes();
        let verified = device.write(&verify_frame(&challenge)).is_ok();
        let opened = device.write(&command_frame(CMD_APP_OPEN)).is_ok();
        if verified && opened {
            log::info!(target: "axonkey::mimouse", "keyboard app session opened");
        } else {
            log::warn!(
                target: "axonkey::mimouse",
                "keyboard app session failed: verify={verified} open={opened}"
            );
        }
    }

    /// 开麦（受"有程序正在录虚拟麦克风"门控）。
    ///
    /// 驱动还没就绪时什么都不做：设备连上往往早于虚拟麦克风控制通道建立，
    /// 这里让 `tick` 反复重试，而不是一次错过就永久放弃。
    pub(crate) fn open(&mut self, device: &HidDevice) {
        if self.open || !windows_vmic::snapshot().ready() {
            return;
        }
        self.open_mic(device);
    }

    /// 绕过门控立刻开麦：语音键按下的瞬间就要开始，等驱动状态回读就晚了。
    fn open_mic(&mut self, device: &HidDevice) {
        let _ = device.write(&command_frame(CMD_ASK_VOICE));
        self.source.clear();
        self.open = true;
        let now = Instant::now();
        self.opened_at = now;
        self.last_audio = now - DEVICE_WARMUP; // 启动窗口内不触发保活
        self.last_try = now;
        log::info!(target: "axonkey::mimouse", "keyboard microphone opened");
    }

    /// 处理一条原始 report。是音频帧就解码后推给虚拟麦克风并返回 `true`，
    /// 调用方据此跳过 descriptor 解码。
    pub(crate) fn feed(&mut self, report: &[u8]) -> bool {
        let Some(payload) = audio_payload(report) else {
            return false;
        };
        let pcm = self.decoder.decode_payload(payload);
        if !pcm.is_empty() {
            self.samples += pcm.len() as u64;
            self.source.push_pcm(&pcm);
        }
        self.last_audio = Instant::now();
        true
    }

    /// 非音频 report 路过时调一次：语音键按下就立刻开麦。
    pub(crate) fn note_report(&mut self, report: &[u8], device: &HidDevice) {
        if is_voice_key_down(report) {
            self.open_mic(device);
        }
    }

    /// 会话维持 + 保活。读循环每个 tick 调一次。
    pub(crate) fn tick(&mut self, device: &HidDevice) {
        let now = Instant::now();
        if !self.session {
            Self::begin_session(device);
            self.session = true;
            self.last_beat = now;
        } else if now.duration_since(self.last_beat) >= HEARTBEAT {
            self.last_beat = now;
            let _ = device.write(&command_frame(CMD_HEARTBEAT));
            // 预开麦之后一直没人录虚拟麦克风，就关掉：蓝牙不需要白白传音频。
            if self.open
                && now.duration_since(self.opened_at) > IDLE_CLOSE
                && !windows_vmic::snapshot().ready()
            {
                self.close(device);
            }
        }
        if !self.open {
            self.open(device); // 驱动可能晚于设备就绪，这里反复重试
            return;
        }
        if now.duration_since(self.last_audio) > KEEPALIVE
            && now.duration_since(self.last_try) > KEEPALIVE
        {
            self.last_try = now;
            let _ = device.write(&command_frame(CMD_ASK_VOICE));
            log::debug!(target: "axonkey::mimouse", "keyboard microphone keepalive");
        }
    }

    pub(crate) fn close(&mut self, device: &HidDevice) {
        if !self.open {
            return;
        }
        let _ = device.write(&command_frame(CMD_STOP_VOICE));
        self.open = false;
        self.source.clear();
        log::info!(
            target: "axonkey::mimouse",
            "keyboard microphone closed after {} samples",
            self.samples
        );
    }
}

/// 32 字节校验挑战。只是给固件看的随机数，不需要密码学强度。
fn challenge_bytes() -> [u8; 32] {
    let mut seed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos() as u64)
        .unwrap_or(0x9E37_79B9_7F4A_7C15)
        | 1;
    let mut out = [0u8; 32];
    for slot in &mut out {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        *slot = (seed >> 24) as u8;
    }
    out
}
