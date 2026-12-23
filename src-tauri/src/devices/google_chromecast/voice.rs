use super::{KIND, VOICE_ENGINE};
use crate::audio_service::atvv::{AtvvSession, InteractionModel, SessionProfile};
use crate::devices::descriptor_registry::{matches_bluetooth_vendor_source, voice_engine};
use crate::devices::device_descriptor::{DeviceDescriptor, InputDescriptor};

pub(crate) fn matches(kind: &str) -> bool {
    if kind == KIND {
        return true;
    }
    // 早期采集工作台的 A0 文件使用共享引擎旧名，保留原设备实例和快捷键。
    matches!(voice_engine(kind), Some(VOICE_ENGINE | "tcl-rc902v-atvv"))
        && matches_bluetooth_vendor_source(kind, 0x18d1, 0x9450, Some(1))
}

pub(crate) fn input(descriptor: &DeviceDescriptor) -> Option<&InputDescriptor> {
    let voice = descriptor.voices.first()?;
    if !matches!(voice.engine.as_str(), VOICE_ENGINE | "tcl-rc902v-atvv") {
        return None;
    }
    descriptor.inputs.iter().find(|input| {
        input.id == voice.trigger_key
            && input.target.is_some()
            && input.sources.iter().any(|source| {
                source.report == "voice-control" && source.field.as_deref() == Some("audio-active")
            })
    })
}

pub(crate) fn session() -> AtvvSession {
    // A0 仅请求 16 kHz ADPCM。重复开始通知不能重置半帧，遥控器也能主动结束录音。
    AtvvSession::with_profile(SessionProfile {
        model: InteractionModel::Htt,
        caps_request: [0x0a, 1, 0, 0, 2, 3],
        ignore_duplicate_start: true,
        accept_unsolicited_stop: true,
    })
}
