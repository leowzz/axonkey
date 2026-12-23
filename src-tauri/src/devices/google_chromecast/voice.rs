use super::VOICE_ENGINE;
use crate::devices::device_descriptor::{DeviceDescriptor, InputDescriptor};
use crate::devices::tcl_rc902v::atvv::{AtvvSession, InteractionModel, SessionProfile};

pub(crate) fn input(descriptor: &DeviceDescriptor) -> Option<&InputDescriptor> {
    let voice = descriptor.voices.first()?;
    if voice.engine != VOICE_ENGINE {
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
    // Chromecast G9N9N (GATT model A0) requests 16 kHz ADPCM HTT, may re-emit AUDIO_START on the same stream,
    // and terminates recording via unsolicited AUDIO_STOP on key release.
    AtvvSession::with_profile(SessionProfile {
        model: InteractionModel::Htt,
        caps_request: [0x0a, 1, 0, 0, 2, 3],
        ignore_duplicate_start: true,
        accept_unsolicited_stop: true,
    })
}
