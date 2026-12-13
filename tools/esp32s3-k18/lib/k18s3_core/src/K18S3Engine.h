#pragma once

#include <array>
#include <cstddef>
#include <cstdint>

namespace k18s3 {

constexpr std::uint16_t kUsbVid = 0x303A;
constexpr std::uint16_t kUsbPid = 0xA018;
constexpr std::uint16_t kHidUsagePage = 0xFF60;
constexpr std::uint8_t kHidUsage = 0x01;
constexpr std::uint8_t kProtocolVersion = 1;

constexpr std::size_t kKeyCount = 18;
constexpr std::uint32_t kAllKeysMask = (std::uint32_t{1} << kKeyCount) - 1U;
constexpr std::uint32_t kDebounceUs = 10000U;

constexpr std::uint8_t kReportIdInput = 0x01;
constexpr std::size_t kInputPayloadBytes = 7;

// Physical GPIO map for YD-ESP32-S3 3-zone 18-key direct-wired keypad (K01..K18):
// Row 2 (rear, Zone A/B/C): K01..K06
// Row 1 (mid,  Zone A/B/C): K07..K12
// Row 0 (front,Zone A/B/C): K13..K18
inline constexpr std::array<std::uint8_t, kKeyCount> kKeyGpios = {
    12, 11, 10, 38, 47, 21,  // K01..K06 (Row 2)
    17, 16, 15, 41, 40, 39,  // K07..K12 (Row 1)
    6,  5,  4,  1,  2,  42,  // K13..K18 (Row 0)
};

// Single Top-Level Application Collection (Usage Page 0xFF60, Usage 0x01)
// following ESP32-S3 Arduino USBHIDVendor's esp_hid_parse_report_map-safe layout.
inline constexpr std::array<std::uint8_t, 49> kHidReportDescriptor = {
    0x06, 0x60, 0xFF,  // Usage Page (Vendor Defined 0xFF60)
    0x09, 0x01,        // Usage (0x01)
    0xA1, 0x01,        // Collection (Application)
    0x85, 0x01,        //   Report ID (0x01)
    0x09, 0x02,        //   Usage (0x02)
    0x15, 0x00,        //   Logical Minimum (0)
    0x26, 0xFF, 0x00,  //   Logical Maximum (255)
    0x75, 0x08,        //   Report Size (8)
    0x95, 0x07,        //   Report Count (7)
    0x81, 0x02,        //   Input (Data, Var, Abs)
    0x09, 0x03,        //   Usage (0x03)
    0x15, 0x00,        //   Logical Minimum (0)
    0x26, 0xFF, 0x00,  //   Logical Maximum (255)
    0x75, 0x08,        //   Report Size (8)
    0x95, 0x07,        //   Report Count (7)
    0x91, 0x02,        //   Output (Data, Var, Abs)
    0x09, 0x04,        //   Usage (0x04)
    0x15, 0x00,        //   Logical Minimum (0)
    0x26, 0xFF, 0x00,  //   Logical Maximum (255)
    0x75, 0x08,        //   Report Size (8)
    0x95, 0x07,        //   Report Count (7)
    0xB1, 0x02,        //   Feature (Data, Var, Abs)
    0xC0,              // End Collection
};

class K18S3Engine {
 public:
  void reset(std::uint32_t nowUs = 0) {
    for (auto &k : keys_) {
      k.pressed = false;
      k.lastEdgeUs = nowUs;
    }
    keyBitmap_ = 0;
    seq_ = 0;
    reportPending_ = false;
  }

  // Asymmetric per-key debounce: instant press trigger, bounce-immune hold
  // extension, delayed release confirmation (10 ms).
  bool pollKeys(std::uint32_t rawDownMask, std::uint32_t nowUs) {
    rawDownMask &= kAllKeysMask;
    std::uint32_t nextBitmap = keyBitmap_;
    bool changed = false;

    for (std::size_t i = 0; i < kKeyCount; ++i) {
      const std::uint32_t bit = std::uint32_t{1} << i;
      const bool rawDown = (rawDownMask & bit) != 0U;
      KeyState &ks = keys_[i];

      if (rawDown) {
        if (!ks.pressed) {
          if ((nowUs - ks.lastEdgeUs) >= kDebounceUs || ks.lastEdgeUs == 0U) {
            ks.pressed = true;
            ks.lastEdgeUs = nowUs;
            nextBitmap |= bit;
            changed = true;
          }
        } else {
          ks.lastEdgeUs = nowUs;
        }
      } else if (ks.pressed) {
        if ((nowUs - ks.lastEdgeUs) >= kDebounceUs) {
          ks.pressed = false;
          ks.lastEdgeUs = nowUs;
          nextBitmap &= ~bit;
          changed = true;
        }
      }
    }

    if (changed) {
      keyBitmap_ = nextBitmap;
      ++seq_;
      reportPending_ = true;
    }
    return changed;
  }

  bool hasPendingInputReport() const { return reportPending_; }

  void prepareInputReport(std::array<std::uint8_t, kInputPayloadBytes> &out) const {
    out[0] = static_cast<std::uint8_t>(keyBitmap_ & 0xFFU);
    out[1] = static_cast<std::uint8_t>((keyBitmap_ >> 8) & 0xFFU);
    out[2] = static_cast<std::uint8_t>((keyBitmap_ >> 16) & 0xFFU);
    out[3] = static_cast<std::uint8_t>((keyBitmap_ >> 24) & 0xFFU);
    out[4] = 0x00;  // enc_delta (reserved)
    out[5] = 0x00;  // flags (no OLED)
    out[6] = seq_;
  }

  void commitInputReportSent() { reportPending_ = false; }

  std::uint32_t keyBitmap() const { return keyBitmap_; }
  std::uint8_t sequence() const { return seq_; }

 private:
  struct KeyState {
    bool pressed = false;
    std::uint32_t lastEdgeUs = 0;
  };

  std::array<KeyState, kKeyCount> keys_{};
  std::uint32_t keyBitmap_ = 0;
  std::uint8_t seq_ = 0;
  bool reportPending_ = false;
};

}  // namespace k18s3
