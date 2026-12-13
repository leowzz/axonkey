#include <Arduino.h>
#include <USB.h>
#include <USBCDC.h>
#include <USBHID.h>

#include <array>
#include <cstring>

#include "K18S3Engine.h"

namespace {

USBCDC usbSerial;
USBHID hid;
k18s3::K18S3Engine engine;
portMUX_TYPE engineMux = portMUX_INITIALIZER_UNLOCKED;

class K18S3HidDevice : public USBHIDDevice {
 public:
  K18S3HidDevice() {
    USBHID::addDevice(this,
                      static_cast<uint16_t>(k18s3::kHidReportDescriptor.size()));
  }

  uint16_t _onGetDescriptor(uint8_t *dst) override {
    std::memcpy(dst, k18s3::kHidReportDescriptor.data(),
                k18s3::kHidReportDescriptor.size());
    return static_cast<uint16_t>(k18s3::kHidReportDescriptor.size());
  }

  uint16_t _onGetFeature(uint8_t reportId, uint8_t *buffer, uint16_t len) override {
    if (reportId != k18s3::kReportIdInput ||
        len < k18s3::kInputPayloadBytes) {
      return 0;
    }
    std::array<std::uint8_t, k18s3::kInputPayloadBytes> payload{};
    portENTER_CRITICAL(&engineMux);
    engine.prepareInputReport(payload);
    portEXIT_CRITICAL(&engineMux);
    std::memcpy(buffer, payload.data(), payload.size());
    return static_cast<uint16_t>(payload.size());
  }
};

K18S3HidDevice k18HidDevice;

void configureKeyPins() {
  for (std::uint8_t gpio : k18s3::kKeyGpios) {
    pinMode(gpio, INPUT_PULLUP);
  }
}

std::uint32_t sampleRawKeyMask() {
  std::uint32_t mask = 0;
  for (std::size_t i = 0; i < k18s3::kKeyCount; ++i) {
    if (digitalRead(k18s3::kKeyGpios[i]) == LOW) {
      mask |= (std::uint32_t{1} << i);
    }
  }
  return mask;
}

void configureUsb() {
  USB.VID(k18s3::kUsbVid);
  USB.PID(k18s3::kUsbPid);
  USB.manufacturerName("Kivo");
  USB.productName("Kivo K18 S3");
  // Default serialNumber ("__MAC__") exposes the unique ESP32-S3 eFuse MAC.

  usbSerial.begin(115200);
  hid.begin();
  USB.begin();
}

void pollAndSendKeys() {
  const std::uint32_t rawMask = sampleRawKeyMask();
  const std::uint32_t nowUs = micros();

  bool pending = false;
  std::array<std::uint8_t, k18s3::kInputPayloadBytes> payload{};

  portENTER_CRITICAL(&engineMux);
  engine.pollKeys(rawMask, nowUs);
  pending = engine.hasPendingInputReport();
  if (pending) {
    engine.prepareInputReport(payload);
  }
  portEXIT_CRITICAL(&engineMux);

  if (!pending) return;

  if (hid.ready() &&
      hid.SendReport(k18s3::kReportIdInput, payload.data(), payload.size(), 20)) {
    portENTER_CRITICAL(&engineMux);
    engine.commitInputReportSent();
    portEXIT_CRITICAL(&engineMux);
  }
}

}  // namespace

void setup() {
  configureKeyPins();
  engine.reset(micros());
  configureUsb();
}

void loop() {
  pollAndSendKeys();
  delay(1);
}
