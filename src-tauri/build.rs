fn main() {
    // Small, bundled Siren7 codec shared by Windows and macOS. No FFmpeg/runtime SDK.
    // `encoder.c` is only used to synthesize test vectors in `#[cfg(test)]` and is
    // excluded from release binaries unless `test-siren-encoder` is explicitly enabled.
    let siren = "../vendor/libsiren";
    let include_siren_encoder = std::env::var("PROFILE").as_deref() != Ok("release")
        || std::env::var_os("CARGO_FEATURE_TEST_SIREN_ENCODER").is_some();
    println!("cargo:rerun-if-env-changed=PROFILE");
    let mut codec = cc::Build::new();
    codec.include(siren);
    for source in ["common", "dct4", "rmlt", "huffman", "decoder"] {
        codec.file(format!("{siren}/{source}.c"));
    }
    if include_siren_encoder {
        codec.file(format!("{siren}/encoder.c"));
    }
    codec.compile("axonkey_siren7");
    println!("cargo:rerun-if-changed={siren}");
    let obe_sbc = "../vendor/obesbc";
    cc::Build::new()
        .include(obe_sbc)
        .file(format!("{obe_sbc}/sbcdec.c"))
        .compile("axonkey_obe_sbc");
    println!("cargo:rerun-if-changed={obe_sbc}");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let proto_dir = "../vendor/QuarborUniversalKeyboardDriverInstaller/SDK";
        let schema = format!("{proto_dir}/keyboard.proto");
        // Compile the schema entirely in Rust; no protoc or C/C++ SDK build.
        let descriptors = protox::compile([&schema], [proto_dir])
            .expect("parse Quarbor Universal Keyboard schema");
        prost_build::compile_fds(descriptors)
            .expect("generate Quarbor Universal Keyboard Rust types");
        println!("cargo:rerun-if-changed={schema}");
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        cc::Build::new()
            .file("native/macos_input.m")
            .file("native/macos_device_identity.m")
            .file("native/macos_device_information.m")
            .file("native/macos_foreground.m")
            .file("native/devices/xiaomi_remote/macos_audio.m")
            .file("native/macos_overlay.m")
            .file("native/macos_clipboard.m")
            .file("native/macos_oled_text.m")
            .file("native/macos_recording_overlay.m")
            .file("native/macos_app_drag.m")
            .flag("-fobjc-arc")
            .compile("axonkey_macos_native");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=QuartzCore");
        println!("cargo:rustc-link-lib=framework=ApplicationServices");
        println!("cargo:rustc-link-lib=framework=AudioToolbox");
        println!("cargo:rustc-link-lib=framework=AVFoundation");
        println!("cargo:rustc-link-lib=framework=CoreAudio");
        println!("cargo:rustc-link-lib=framework=CoreBluetooth");
        println!("cargo:rustc-link-lib=framework=CoreFoundation");
        println!("cargo:rustc-link-lib=framework=IOKit");
        println!("cargo:rerun-if-changed=native/devices/xiaomi_remote/macos_audio.m");
        println!("cargo:rerun-if-changed=native/macos_pcm_queue.h");
        println!("cargo:rerun-if-changed=native/devices/xiaomi_remote/macos_audio_trace.h");
        println!("cargo:rerun-if-changed=native/macos_input.m");
        println!("cargo:rerun-if-changed=native/macos_device_identity.m");
        println!("cargo:rerun-if-changed=native/macos_device_information.m");
        println!("cargo:rerun-if-changed=native/macos_foreground.m");
        println!("cargo:rerun-if-changed=native/macos_overlay.m");
        println!("cargo:rerun-if-changed=native/macos_clipboard.m");
        println!("cargo:rerun-if-changed=native/macos_oled_text.m");
        println!("cargo:rerun-if-changed=native/macos_recording_overlay.m");
        println!("cargo:rerun-if-changed=native/macos_app_drag.m");
    }
    tauri_build::build()
}
