//! Google Chromecast Voice Remote（G9N9N，GATT 0x2A24 上报 A0）的设备描述和语音协议。

use super::device_descriptor::DeviceDescriptor;
use std::sync::OnceLock;

pub(crate) const KIND: &str = "googleChromecast";
pub(crate) const VOICE_ENGINE: &str = "google-chromecast-atvv";

#[cfg(any(windows, test))]
pub(crate) mod voice;

pub(crate) fn descriptor() -> Option<&'static DeviceDescriptor> {
    static DESCRIPTOR: OnceLock<Option<DeviceDescriptor>> = OnceLock::new();
    super::descriptor_registry::load(
        include_str!("../../../../public/device-descriptors/google-chromecast.svg"),
        &DESCRIPTOR,
    )
}

#[cfg(test)]
mod tests;
