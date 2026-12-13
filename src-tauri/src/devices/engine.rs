use super::device_descriptor::{
    DeviceDescriptor, ReportDescriptor, ReportEncoding, SourceDescriptor,
};
use std::collections::BTreeMap;

/// Decode one descriptor-defined report into values keyed by stable input ID.
///
/// Only inputs that reference the report selected from `bytes` are returned;
/// unrelated report groups keep their state in `DescriptorEngine`.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub(crate) fn decode_descriptor(
    descriptor: &DeviceDescriptor,
    bytes: &[u8],
) -> Option<BTreeMap<String, f64>> {
    let compiled = CompiledDescriptor::compile(descriptor);
    let report = compiled.matching_report(bytes)?;
    decode_compiled_inputs(report, bytes)
}

fn decode_compiled_inputs(report: &CompiledReport, bytes: &[u8]) -> Option<BTreeMap<String, f64>> {
    let values = decode_compiled_report_values(report, bytes)?;
    let mut decoded = BTreeMap::new();
    for input in &report.inputs {
        let mut value = 0.0_f64;
        let mut any_decoded = false;
        for source in &input.sources {
            let Some(source_value) = eval_compiled_source(source, &values, bytes) else {
                continue;
            };
            if source_value.is_finite() {
                value = value.max(source_value);
                any_decoded = true;
            }
        }
        if any_decoded {
            decoded.insert(input.id.clone(), value);
        }
    }
    if !report.inputs.is_empty() && decoded.is_empty() {
        return None;
    }
    Some(decoded)
}

/// Apply a stable input's enter/release thresholds to a normalized value.
/// Button sources use the same defaults as the existing managed reader.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn pressed(
    descriptor: &DeviceDescriptor,
    key: &str,
    value: f64,
    was_pressed: bool,
) -> bool {
    let (threshold, release_threshold) = descriptor
        .inputs
        .iter()
        .find(|input| input.id == key)
        .map(input_thresholds)
        .unwrap_or((0.55, 0.35));
    eval_pressed(value, was_pressed, threshold, release_threshold)
}

fn eval_pressed(value: f64, was_pressed: bool, threshold: f64, release_threshold: f64) -> bool {
    if !value.is_finite() {
        return false;
    }
    value
        >= if was_pressed {
            release_threshold
        } else {
            threshold
        }
}

fn input_thresholds(input: &super::device_descriptor::InputDescriptor) -> (f64, f64) {
    let (press, release) = input
        .sources
        .iter()
        .find_map(|source| {
            let press = source_attr_f64(source, "threshold");
            let release = source_attr_f64(source, "release-threshold");
            (press.is_some() || release.is_some()).then_some((press, release))
        })
        .unwrap_or((None, None));
    let threshold = press.unwrap_or(0.55).clamp(0.0, 1.0);
    let release_threshold = release.unwrap_or(0.35).clamp(0.0, threshold);
    (threshold, release_threshold)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DescriptorCacheKey {
    ptr: usize,
    id: String,
    revision: u32,
    report_count: usize,
    input_count: usize,
}

impl DescriptorCacheKey {
    fn of(descriptor: &DeviceDescriptor) -> Self {
        Self {
            ptr: descriptor as *const DeviceDescriptor as usize,
            id: descriptor.id.clone(),
            revision: descriptor.revision,
            report_count: descriptor.reports.len(),
            input_count: descriptor.inputs.len(),
        }
    }
}

#[derive(Debug, Clone)]
struct CompiledDescriptor {
    key: DescriptorCacheKey,
    reports: Vec<CompiledReport>,
    thresholds: BTreeMap<String, (f64, f64)>,
}

impl CompiledDescriptor {
    fn compile(descriptor: &DeviceDescriptor) -> Self {
        let reports = descriptor
            .reports
            .values()
            .filter_map(|report| CompiledReport::compile(descriptor, report))
            .collect();
        let thresholds = descriptor
            .inputs
            .iter()
            .map(|input| (input.id.clone(), input_thresholds(input)))
            .collect();
        Self {
            key: DescriptorCacheKey::of(descriptor),
            reports,
            thresholds,
        }
    }

    fn matching_report(&self, bytes: &[u8]) -> Option<&CompiledReport> {
        let mut matches = self.reports.iter().filter(|report| report.matches(bytes));
        let report = matches.next()?;
        matches.next().is_none().then_some(report)
    }
}

#[derive(Debug, Clone)]
struct CompiledReport {
    report_id: Option<u8>,
    length: Option<usize>,
    prefix: Option<Vec<Option<u8>>>,
    prefix_not: Option<Vec<Option<u8>>>,
    state_group: String,
    encoding: ReportEncoding,
    payload_offset: usize,
    slot_width: usize,
    slot_count: Option<usize>,
    usage_page: Option<u16>,
    state_offset: usize,
    state_max: Option<u16>,
    zero_tail_offset: Option<usize>,
    inputs: Vec<CompiledInput>,
}

impl CompiledReport {
    fn compile(descriptor: &DeviceDescriptor, report: &ReportDescriptor) -> Option<Self> {
        if report.direction != "input" || report.encoding == ReportEncoding::GattStream {
            return None;
        }
        let payload_offset = report
            .attributes
            .get("payload-offset")
            .and_then(|value| parse_integer(value))
            .unwrap_or_else(|| default_payload_offset(report));
        let slot_width = report
            .attributes
            .get("slot-width")
            .and_then(|value| parse_integer(value))
            .unwrap_or(2);
        let slot_count = report
            .attributes
            .get("slot-count")
            .and_then(|value| parse_integer(value));
        let state_offset = report
            .attributes
            .get("state-offset")
            .or_else(|| report.attributes.get("payload-offset"))
            .and_then(|value| parse_integer(value))
            .unwrap_or(payload_offset);
        let state_max = report
            .attributes
            .get("state-max")
            .and_then(|value| parse_u16(value));
        let zero_tail_offset = report
            .attributes
            .get("zero-tail-offset")
            .and_then(|value| parse_integer(value));
        let prefix = report
            .attributes
            .get("prefix")
            .map(|p| parse_prefix_bytes(p));
        let prefix_not = report
            .attributes
            .get("prefix-not")
            .map(|p| parse_prefix_bytes(p));
        let state_group = report
            .attributes
            .get("state-group")
            .unwrap_or(&report.id)
            .clone();
        let usage_page = report_page(report);

        let inputs = descriptor
            .inputs
            .iter()
            .filter_map(|input| {
                let sources: Vec<CompiledSource> = input
                    .sources
                    .iter()
                    .filter(|source| source.report == report.id)
                    .map(|source| CompiledSource::compile(source, report))
                    .collect();
                (!sources.is_empty()).then(|| CompiledInput {
                    id: input.id.clone(),
                    sources,
                })
            })
            .collect();

        Some(Self {
            report_id: report.report_id,
            length: report.length,
            prefix,
            prefix_not,
            state_group,
            encoding: report.encoding,
            payload_offset,
            slot_width,
            slot_count,
            usage_page,
            state_offset,
            state_max,
            zero_tail_offset,
            inputs,
        })
    }

    fn matches(&self, bytes: &[u8]) -> bool {
        self.length.is_none_or(|length| length == bytes.len())
            && self
                .report_id
                .is_none_or(|report_id| bytes.first() == Some(&report_id))
            && self
                .prefix
                .as_deref()
                .is_none_or(|prefix| matches_compiled_prefix(prefix, bytes))
            && self
                .prefix_not
                .as_deref()
                .is_none_or(|prefix| !matches_compiled_prefix(prefix, bytes))
    }
}

#[derive(Debug, Clone)]
struct CompiledInput {
    id: String,
    sources: Vec<CompiledSource>,
}

#[derive(Debug, Clone, Copy)]
enum AxisDirection {
    Negative,
    Positive,
    Absolute,
}

#[derive(Debug, Clone)]
enum CompiledSource {
    HidUsage {
        page: u16,
        usage: u16,
    },
    VendorState {
        expected: Option<u16>,
    },
    BitField {
        offset: usize,
        bit: usize,
        width: usize,
        equals: Option<u64>,
    },
    AxisU16 {
        offset: usize,
        big_endian: bool,
        min: f64,
        max: f64,
        deadzone: f64,
        centered: bool,
        direction: AxisDirection,
    },
    Hat8 {
        offset: usize,
        neutral: u16,
        direction_values: Option<Vec<u16>>,
    },
    Invalid,
}

impl CompiledSource {
    fn compile(source: &SourceDescriptor, report: &ReportDescriptor) -> Self {
        if let (Some(page), Some(usage)) = (source.page, source.usage) {
            return Self::HidUsage { page, usage };
        }
        if report.encoding == ReportEncoding::VendorState
            && source.field.as_deref() == Some("state")
        {
            return Self::VendorState {
                expected: source.equals.as_deref().and_then(parse_u16),
            };
        }
        match source_encoding(source, report) {
            ReportEncoding::BitField => {
                let Some(offset) = source_attr_usize(source, "offset") else {
                    return Self::Invalid;
                };
                let bit = source_attr_usize(source, "bit").unwrap_or(0);
                let width = source_attr_usize(source, "width").unwrap_or(1);
                let equals = source
                    .attributes
                    .get("equals")
                    .or(source.equals.as_ref())
                    .and_then(|expected| parse_u64(expected));
                Self::BitField {
                    offset,
                    bit,
                    width,
                    equals,
                }
            }
            ReportEncoding::AxisU16 => {
                let Some(offset) = source_attr_usize(source, "offset") else {
                    return Self::Invalid;
                };
                let endian = source
                    .attributes
                    .get("endian")
                    .or_else(|| report.attributes.get("endian"))
                    .map(String::as_str)
                    .unwrap_or("little");
                let big_endian = match endian {
                    "little" | "le" => false,
                    "big" | "be" => true,
                    _ => return Self::Invalid,
                };
                let min = source_attr_f64(source, "min").unwrap_or(0.0);
                let max = source_attr_f64(source, "max").unwrap_or(65535.0);
                if !min.is_finite() || !max.is_finite() || max <= min {
                    return Self::Invalid;
                }
                let deadzone = source_attr_f64(source, "deadzone").unwrap_or(0.0).max(0.0);
                let centered = source_attr_bool(source, "centered")
                    .or_else(|| report_attr_bool(report, "centered"))
                    .unwrap_or(min == 0.0 && max == 65535.0);
                let direction = match source
                    .attributes
                    .get("direction")
                    .map(String::as_str)
                    .unwrap_or("positive")
                {
                    "negative" | "min" | "low" => AxisDirection::Negative,
                    "positive" | "max" | "high" => AxisDirection::Positive,
                    _ => AxisDirection::Absolute,
                };
                Self::AxisU16 {
                    offset,
                    big_endian,
                    min,
                    max,
                    deadzone,
                    centered,
                    direction,
                }
            }
            ReportEncoding::Hat8 => {
                let Some(offset) = source_attr_usize(source, "offset") else {
                    return Self::Invalid;
                };
                let neutral = source_attr_u16(source, "neutral").unwrap_or(0);
                let Some(map) = source.attributes.get("direction-map") else {
                    return Self::Invalid;
                };
                let direction_values =
                    direction_values(map, source.attributes.get("direction").map(String::as_str));
                Self::Hat8 {
                    offset,
                    neutral,
                    direction_values,
                }
            }
            _ => Self::Invalid,
        }
    }
}

/// Stateful wrapper that turns descriptor values into stable-key edges.
#[derive(Debug, Default)]
pub(crate) struct DescriptorEngine {
    values_by_report: BTreeMap<String, BTreeMap<String, f64>>,
    active: BTreeMap<String, bool>,
    values: BTreeMap<String, f64>,
    dirty: bool,
    compiled: Option<CompiledDescriptor>,
}

impl DescriptorEngine {
    #[cfg(windows)]
    pub(crate) fn set_button_state(&mut self, key: &str, down: bool) {
        self.active.insert(key.to_owned(), down);
        self.values
            .insert(key.to_owned(), if down { 1.0 } else { 0.0 });
        self.dirty = true;
    }

    fn ensure_compiled(&mut self, descriptor: &DeviceDescriptor) -> &CompiledDescriptor {
        let key = DescriptorCacheKey::of(descriptor);
        let needs_compile = self
            .compiled
            .as_ref()
            .is_none_or(|cached| cached.key != key);
        if needs_compile {
            self.compiled = Some(CompiledDescriptor::compile(descriptor));
        }
        self.compiled.as_ref().expect("compiled descriptor cache")
    }

    pub(crate) fn accept(
        &mut self,
        descriptor: &DeviceDescriptor,
        bytes: &[u8],
    ) -> Vec<(String, bool)> {
        self.ensure_compiled(descriptor);
        let compiled = self.compiled.as_ref().expect("compiled descriptor cache");
        let Some(report) = compiled.matching_report(bytes) else {
            return Vec::new();
        };
        let Some(values) = decode_compiled_inputs(report, bytes) else {
            return Vec::new();
        };
        let report_id = report.state_group.clone();
        let mut affected = values.keys().cloned().collect::<Vec<_>>();
        if let Some(previous) = self.values_by_report.insert(report_id, values) {
            affected.extend(previous.into_keys());
            affected.sort();
            affected.dedup();
        }
        let thresholds = &self
            .compiled
            .as_ref()
            .expect("compiled descriptor cache")
            .thresholds;
        let mut edges = Vec::new();
        for key in affected {
            let value = self
                .values_by_report
                .values()
                .filter_map(|group| group.get(&key))
                .copied()
                .fold(0.0_f64, f64::max);
            let was_pressed = self.active.get(&key).copied().unwrap_or(false);
            let (threshold, release_threshold) =
                thresholds.get(&key).copied().unwrap_or((0.55, 0.35));
            let pressed = eval_pressed(value, was_pressed, threshold, release_threshold);
            self.dirty |= self
                .values
                .get(&key)
                .is_none_or(|old| (old - value).abs() > 0.005);
            self.values.insert(key.clone(), value);
            if was_pressed != pressed {
                self.dirty = true;
                self.active.insert(key.clone(), pressed);
                edges.push((key, pressed));
            }
        }
        edges
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn release_all(&mut self) -> Vec<(String, bool)> {
        self.release_except(&[])
    }

    pub(crate) fn release_except(&mut self, preserved: &[&str]) -> Vec<(String, bool)> {
        let mut edges = Vec::new();
        for (key, pressed) in &mut self.active {
            if *pressed && !preserved.contains(&key.as_str()) {
                edges.push((key.clone(), false));
                *pressed = false;
            }
        }
        self.dirty |= !edges.is_empty();
        for (key, value) in &mut self.values {
            if !preserved.contains(&key.as_str()) {
                self.dirty |= *value != 0.0;
                *value = 0.0;
            }
        }
        self.active.retain(|_, pressed| *pressed);
        for group in self.values_by_report.values_mut() {
            group.retain(|key, _| preserved.contains(&key.as_str()));
        }
        self.values_by_report.retain(|_, group| !group.is_empty());
        edges
    }

    pub(crate) fn take_update(&mut self) -> Option<(BTreeMap<String, f64>, Vec<String>)> {
        std::mem::take(&mut self.dirty).then(|| {
            (
                self.values.clone(),
                self.active
                    .iter()
                    .filter_map(|(key, pressed)| pressed.then(|| key.clone()))
                    .collect(),
            )
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ReportValues {
    usages: Vec<(u16, u16)>,
    state: Option<u16>,
}

fn parse_prefix_bytes(prefix: &str) -> Vec<Option<u8>> {
    prefix
        .split_whitespace()
        .map(|expected| parse_u16(expected).and_then(|value| u8::try_from(value).ok()))
        .collect()
}

fn matches_compiled_prefix(prefix: &[Option<u8>], bytes: &[u8]) -> bool {
    prefix
        .iter()
        .enumerate()
        .all(|(index, expected)| expected.is_some() && bytes.get(index).copied() == *expected)
}

fn decode_compiled_report_values(report: &CompiledReport, bytes: &[u8]) -> Option<ReportValues> {
    let payload_offset = report.payload_offset;
    match report.encoding {
        ReportEncoding::LeU16Slots => {
            let slot_count = report.slot_count?;
            if report.slot_width != 2 {
                return None;
            }
            let end = payload_offset.checked_add(report.slot_width.checked_mul(slot_count)?)?;
            if end > bytes.len() {
                return None;
            }
            let page = report.usage_page?;
            let usages = bytes[payload_offset..end]
                .chunks_exact(2)
                .map(|pair| (page, u16::from_le_bytes([pair[0], pair[1]])))
                .filter(|(_, usage)| *usage != 0)
                .collect::<Vec<_>>();
            Some(ReportValues {
                usages,
                state: None,
            })
        }
        ReportEncoding::BootKeyboard => {
            let slot_count = report.slot_count.unwrap_or(6);
            let end = payload_offset.checked_add(slot_count)?;
            if end > bytes.len() {
                return None;
            }
            // These devices use the payload as plain usage slots. Modifier
            // bytes in the slots indicate a malformed report, rather than a
            // key that should clear the current state.
            if bytes[payload_offset..end]
                .iter()
                .any(|usage| (1..=3).contains(usage))
            {
                return None;
            }
            let page = report.usage_page?;
            let usages = bytes[payload_offset..end]
                .iter()
                .copied()
                .filter(|usage| *usage != 0)
                .map(|usage| (page, u16::from(usage)))
                .collect();
            Some(ReportValues {
                usages,
                state: None,
            })
        }
        ReportEncoding::LeU16Single => {
            let end = payload_offset.checked_add(2)?;
            if end > bytes.len() {
                return None;
            }
            let page = report.usage_page?;
            Some(ReportValues {
                usages: vec![(
                    page,
                    u16::from_le_bytes([bytes[payload_offset], bytes[payload_offset + 1]]),
                )],
                state: None,
            })
        }
        ReportEncoding::VendorState => {
            let state = u16::from(*bytes.get(report.state_offset)?);
            if report.state_max.is_some_and(|max| state > max) {
                return None;
            }
            if let Some(offset) = report.zero_tail_offset {
                if bytes.get(offset..)?.iter().any(|byte| *byte != 0) {
                    return None;
                }
            }
            Some(ReportValues {
                usages: Vec::new(),
                state: Some(state),
            })
        }
        // These encodings are source-defined fields. The source carries the
        // byte/bit layout, so report decoding only needs to validate the
        // report length/ID above.
        ReportEncoding::BitField | ReportEncoding::AxisU16 | ReportEncoding::Hat8 => {
            Some(ReportValues {
                usages: Vec::new(),
                state: None,
            })
        }
        ReportEncoding::GattStream => None,
    }
}

fn eval_compiled_source(
    source: &CompiledSource,
    values: &ReportValues,
    bytes: &[u8],
) -> Option<f64> {
    match source {
        CompiledSource::HidUsage { page, usage } => {
            Some(if values.usages.contains(&(*page, *usage)) {
                1.0
            } else {
                0.0
            })
        }
        CompiledSource::VendorState { expected } => {
            Some(if expected.is_some() && values.state == *expected {
                1.0
            } else {
                0.0
            })
        }
        CompiledSource::BitField {
            offset,
            bit,
            width,
            equals,
        } => {
            let value = read_bits(bytes, *offset, *bit, *width)?;
            let active = equals.map_or(value != 0, |expected| value == expected);
            Some(if active { 1.0 } else { 0.0 })
        }
        CompiledSource::AxisU16 {
            offset,
            big_endian,
            min,
            max,
            deadzone,
            centered,
            direction,
        } => {
            let second_offset = offset.checked_add(1)?;
            let (Some(first), Some(second)) = (bytes.get(*offset), bytes.get(second_offset)) else {
                return None;
            };
            let raw = if *big_endian {
                u16::from_be_bytes([*first, *second])
            } else {
                u16::from_le_bytes([*first, *second])
            };
            if !min.is_finite() || !max.is_finite() || max <= min {
                return None;
            }
            let clamped = f64::from(raw).clamp(*min, *max);
            let normalized = (clamped - *min) / (*max - *min);
            if !normalized.is_finite() {
                return None;
            }
            if *centered {
                let signed = (normalized - 0.5) * 2.0;
                let magnitude = signed.abs();
                if magnitude <= *deadzone {
                    return Some(0.0);
                }
                let directional = match direction {
                    AxisDirection::Negative => (-signed).max(0.0),
                    AxisDirection::Positive => signed.max(0.0),
                    AxisDirection::Absolute => magnitude,
                };
                Some(directional)
            } else {
                if normalized <= *deadzone {
                    return Some(0.0);
                }
                let directional = match direction {
                    AxisDirection::Negative => (1.0 - normalized).max(0.0),
                    AxisDirection::Positive | AxisDirection::Absolute => normalized,
                };
                Some(directional)
            }
        }
        CompiledSource::Hat8 {
            offset,
            neutral,
            direction_values,
        } => {
            let value = u16::from(*bytes.get(*offset)?);
            if value == *neutral {
                return Some(0.0);
            }
            Some(
                if direction_values
                    .as_deref()
                    .is_some_and(|values| values.contains(&value))
                {
                    1.0
                } else {
                    0.0
                },
            )
        }
        CompiledSource::Invalid => None,
    }
}

fn source_encoding(source: &SourceDescriptor, report: &ReportDescriptor) -> ReportEncoding {
    // Xbox report 1 carries button bits, axes, triggers, and a hat in one
    // packet. Its report declaration provides the packet identity while each
    // source's layout attributes select the field decoder.
    if source.attributes.contains_key("direction-map") || source.attributes.contains_key("neutral")
    {
        ReportEncoding::Hat8
    } else if ["min", "max", "deadzone", "threshold"]
        .iter()
        .any(|key| source.attributes.contains_key(*key))
    {
        ReportEncoding::AxisU16
    } else if source.attributes.contains_key("bit") || source.attributes.contains_key("width") {
        ReportEncoding::BitField
    } else {
        report.encoding
    }
}

fn direction_values(value: &str, direction: Option<&str>) -> Option<Vec<u16>> {
    // Accept a compact per-source list (`8,1,2`) and a complete map
    // (`up:8,1,2;right:2,3,4`) so generated SVGs can choose either form.
    let selected = if value.contains(':') {
        let direction = direction?;
        value.split(';').find_map(|entry| {
            let (name, values) = entry.split_once(':')?;
            (name.trim() == direction).then_some(values)
        })?
    } else {
        value
    };
    selected
        .split([',', '|', ' '])
        .filter(|item| !item.trim().is_empty())
        .map(parse_u16)
        .collect()
}

fn read_bits(bytes: &[u8], offset: usize, bit: usize, width: usize) -> Option<u64> {
    if width == 0 || width > 64 {
        return None;
    }
    let mut value = 0_u64;
    for index in 0..width {
        let absolute = bit.checked_add(index)?;
        let byte = *bytes.get(offset.checked_add(absolute / 8)?)?;
        value |= u64::from((byte >> (absolute % 8)) & 1) << index;
    }
    Some(value)
}

fn source_attr_usize(source: &SourceDescriptor, key: &str) -> Option<usize> {
    source
        .attributes
        .get(key)
        .and_then(|value| parse_integer(value))
}

fn source_attr_u16(source: &SourceDescriptor, key: &str) -> Option<u16> {
    source_attr_usize(source, key).and_then(|value| u16::try_from(value).ok())
}

fn source_attr_f64(source: &SourceDescriptor, key: &str) -> Option<f64> {
    source
        .attributes
        .get(key)?
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|value| value.is_finite())
}

fn source_attr_bool(source: &SourceDescriptor, key: &str) -> Option<bool> {
    match source.attributes.get(key)?.trim() {
        "true" | "1" => Some(true),
        "false" | "0" => Some(false),
        _ => None,
    }
}

fn report_attr_bool(report: &ReportDescriptor, key: &str) -> Option<bool> {
    match report.attributes.get(key)?.trim() {
        "true" | "1" => Some(true),
        "false" | "0" => Some(false),
        _ => None,
    }
}

fn report_page(report: &ReportDescriptor) -> Option<u16> {
    report
        .attributes
        .get("usage-page")
        .and_then(|value| parse_u16(value))
}

fn default_payload_offset(report: &ReportDescriptor) -> usize {
    match report.encoding {
        ReportEncoding::BootKeyboard => report.report_id.map_or(2, |_| 3),
        _ => report.report_id.map_or(0, |_| 1),
    }
}

fn parse_u16(value: &str) -> Option<u16> {
    parse_u64(value).and_then(|value| u16::try_from(value).ok())
}

fn parse_u64(value: &str) -> Option<u64> {
    let value = value.trim();
    if let Some(hex) = value
        .strip_prefix("0x")
        .or_else(|| value.strip_prefix("0X"))
    {
        u64::from_str_radix(hex, 16).ok()
    } else {
        value.parse().ok()
    }
}

fn parse_integer(value: &str) -> Option<usize> {
    parse_u64(value).and_then(|value| usize::try_from(value).ok())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::devices::device_descriptor::parse_svg;

    const RC003: &str = include_str!("../../../docs/examples/rc003-device.svg");

    #[test]
    fn decodes_rc003_report_into_stable_keys() {
        let descriptor = parse_svg(RC003).unwrap();
        let mut engine = DescriptorEngine::default();
        assert_eq!(
            engine.accept(&descriptor, &[1, 0x28, 0, 0x52, 0, 0, 0]),
            [
                ("xiaomi.rc003.confirm".into(), true),
                ("xiaomi.rc003.up".into(), true),
            ]
        );
        assert!(engine
            .accept(&descriptor, &[1, 0x28, 0, 0x52, 0, 0, 0])
            .is_empty());
        assert_eq!(
            engine.accept(&descriptor, &[1, 0x80, 0, 0, 0, 0, 0]),
            [
                ("xiaomi.rc003.confirm".into(), false),
                ("xiaomi.rc003.up".into(), false),
                ("xiaomi.rc003.volumeUp".into(), true),
            ]
        );
    }

    #[test]
    fn invalid_report_does_not_release_active_keys() {
        let descriptor = parse_svg(RC003).unwrap();
        let mut engine = DescriptorEngine::default();
        engine.accept(&descriptor, &[1, 0x28, 0, 0, 0, 0, 0]);
        assert!(engine.accept(&descriptor, &[1, 0x28, 0]).is_empty());
        assert_eq!(
            engine.release_all(),
            [("xiaomi.rc003.confirm".into(), false)]
        );
    }

    #[test]
    fn report_groups_release_independently() {
        let svg = RC003
            .replace("\r\n", "\n")
            .replace(
            "<ak:report id=\"voice-audio\" direction=\"input\"\n                   encoding=\"gatt-stream\" transport=\"bluetooth-gatt\"\n                   engine=\"rc003-atvv\" />",
            "<ak:report id=\"media\" direction=\"input\" report-id=\"0x03\" length=\"3\"\n                   encoding=\"le-u16-single\" usage-page=\"0x0C\" />",
            )
            .replace(
                "<ak:input id=\"xiaomi.rc003.volumeUp\" label=\"音量加\" kind=\"button\"\n                  target=\"#volume-up\" legacy-key=\"volumeUp\" report=\"keyboard\" page=\"0x07\" usage=\"0x0080\" />",
                "<ak:input id=\"xiaomi.rc003.volumeUp\" label=\"音量加\" kind=\"button\"\n                  target=\"#volume-up\" legacy-key=\"volumeUp\" report=\"keyboard\" page=\"0x07\" usage=\"0x0080\">\n          <ak:source report=\"media\" page=\"0x0C\" usage=\"0x00E9\" />\n        </ak:input>",
            );
        let descriptor = parse_svg(&svg).unwrap();
        let mut engine = DescriptorEngine::default();
        assert_eq!(
            engine.accept(&descriptor, &[1, 0x52, 0, 0x80, 0, 0, 0]),
            [
                ("xiaomi.rc003.up".into(), true),
                ("xiaomi.rc003.volumeUp".into(), true)
            ]
        );
        assert_eq!(engine.accept(&descriptor, &[3, 0xe9, 0]), []);
        assert_eq!(
            engine.accept(&descriptor, &[1, 0, 0, 0, 0, 0, 0]),
            [("xiaomi.rc003.up".into(), false)]
        );
        assert_eq!(
            engine.take_update().unwrap().0["xiaomi.rc003.volumeUp"],
            1.0
        );
        assert_eq!(
            engine.accept(&descriptor, &[3, 0, 0]),
            [("xiaomi.rc003.volumeUp".into(), false)]
        );
        assert!(engine.release_all().is_empty());
    }

    const XBOX: &str = r#"<svg xmlns="http://www.w3.org/2000/svg"
        xmlns:ak="urn:axonkey:device:1"
        data-ak-schema="axonkey.device/1" data-ak-device="xbox.bluetooth"
        data-ak-revision="1">
      <metadata>
        <ak:device schema="axonkey.device/1" id="xbox.bluetooth"
                   vendor="Microsoft" model="Xbox Wireless Controller" revision="1">
          <ak:identity><ak:match transport="bluetooth-hid" vid="0x045E" pid="0x02E0" /></ak:identity>
          <ak:reports>
            <ak:report id="controller" direction="input" report-id="0x01"
                       length="16" encoding="bit-field" />
            <ak:report id="guide" direction="input" report-id="0x02"
                       length="2" encoding="bit-field" />
          </ak:reports>
          <ak:inputs>
            <ak:input id="xbox.a" label="A" kind="button" report="controller"
                      offset="14" bit="0" width="1" />
            <ak:input id="xbox.ls.left" label="Left stick left" kind="axis" report="controller"
                      offset="1" min="0" max="65535" deadzone="0.05"
                      threshold="0.55" direction="negative" />
            <ak:input id="xbox.lt" label="Left trigger" kind="trigger" report="controller"
                      offset="9" min="0" max="1023" deadzone="0.02"
                      threshold="0.55" direction="positive" />
            <ak:input id="xbox.dpad.up" label="D-pad up" kind="hat" report="controller"
                      offset="13" neutral="0" direction-map="8,1,2" direction="up" />
            <ak:input id="xbox.guide" label="Guide" kind="button" report="guide"
                      offset="1" bit="0" width="1" />
          </ak:inputs>
        </ak:device>
      </metadata>
    </svg>"#;

    #[test]
    fn decodes_xbox_mixed_fields_and_hat() {
        let descriptor = parse_svg(XBOX).expect("Xbox descriptor should parse");
        let mut report = [0_u8; 16];
        report[0] = 1;
        report[1..3].copy_from_slice(&0_u16.to_le_bytes());
        report[9..11].copy_from_slice(&600_u16.to_le_bytes());
        report[13] = 8;
        report[14] = 1;
        let values = decode_descriptor(&descriptor, &report).expect("report should decode");
        assert_eq!(values.get("xbox.a"), Some(&1.0));
        assert_eq!(values.get("xbox.ls.left"), Some(&1.0));
        assert!((values["xbox.lt"] - 600.0 / 1023.0).abs() < 0.0001);
        assert_eq!(values.get("xbox.dpad.up"), Some(&1.0));
    }

    #[test]
    fn xbox_threshold_and_report_groups_are_stable() {
        let descriptor = parse_svg(XBOX).expect("Xbox descriptor should parse");
        let mut engine = DescriptorEngine::default();
        let mut report = [0_u8; 16];
        report[0] = 1;
        report[1..3].copy_from_slice(&32768_u16.to_le_bytes());
        report[9..11].copy_from_slice(&500_u16.to_le_bytes());
        assert!(engine.accept(&descriptor, &report).is_empty());
        report[9..11].copy_from_slice(&600_u16.to_le_bytes());
        assert_eq!(
            engine.accept(&descriptor, &report),
            [("xbox.lt".into(), true)]
        );
        assert_eq!(
            engine.accept(&descriptor, &[2, 1]),
            [("xbox.guide".into(), true)]
        );
        report[9..11].copy_from_slice(&0_u16.to_le_bytes());
        assert_eq!(
            engine.accept(&descriptor, &report),
            [("xbox.lt".into(), false)]
        );
        assert_eq!(
            engine.accept(&descriptor, &[2, 0]),
            [("xbox.guide".into(), false)]
        );
    }

    #[test]
    fn malformed_custom_field_skips_bad_source_without_dropping_other_inputs() {
        let descriptor = parse_svg(XBOX).expect("Xbox descriptor should parse");
        let mut bytes = [0_u8; 16];
        bytes[0] = 1;
        bytes[13] = 8;
        let mut invalid = descriptor.clone();
        invalid.inputs[0].sources[0]
            .attributes
            .insert("offset".into(), "99".into());
        let decoded = decode_descriptor(&invalid, &bytes)
            .expect("other valid inputs in the same report should still decode");
        assert!(!decoded.contains_key("xbox.a"));
        assert_eq!(decoded.get("xbox.dpad.up"), Some(&1.0));

        // When every source on the report is malformed, the whole report is rejected.
        for input in &mut invalid.inputs {
            for source in &mut input.sources {
                if source.report == "controller" {
                    source.attributes.insert("offset".into(), "99".into());
                }
            }
        }
        assert!(decode_descriptor(&invalid, &bytes).is_none());
    }

    #[test]
    fn alternate_wire_formats_share_their_declared_state_group() {
        let mut engine = DescriptorEngine::default();
        let rc003 = crate::devices::descriptor_registry::descriptor_for_kind("rc003").unwrap();
        assert_eq!(
            engine.accept(rc003, &[1, 0x52, 0, 0, 0, 0, 0]),
            [("xiaomi.rc003.up".into(), true)]
        );
        assert_eq!(
            engine.accept(rc003, &[0; 8]),
            [("xiaomi.rc003.up".into(), false)]
        );
        assert_eq!(
            engine.accept(rc003, &[0x3e, 0, 0, 0, 0, 0]),
            [("xiaomi.rc003.voice".into(), true)]
        );
        assert_eq!(
            engine.accept(rc003, &[1, 0, 0, 0, 0, 0, 0, 0, 0]),
            [("xiaomi.rc003.voice".into(), false)]
        );
        assert!(engine.release_all().is_empty());

        assert_eq!(
            engine.accept(rc003, &[1, 0x52, 0, 0x28, 0, 0, 0, 0, 0]),
            [
                ("xiaomi.rc003.confirm".into(), true),
                ("xiaomi.rc003.up".into(), true)
            ]
        );
        assert_eq!(
            engine.accept(rc003, &[1, 0, 0, 0, 0, 0, 0]),
            [
                ("xiaomi.rc003.confirm".into(), false),
                ("xiaomi.rc003.up".into(), false)
            ]
        );

        let xm = crate::devices::descriptor_registry::descriptor_for_kind("xmBt29").unwrap();
        let mut engine = DescriptorEngine::default();
        assert_eq!(
            engine.accept(xm, &[1, 0, 0, 0x1e]),
            [("xmBt29.digit1".into(), true)]
        );
        assert_eq!(
            engine.accept(xm, &[1, 0, 0, 0, 0, 0, 0, 0, 0]),
            [("xmBt29.digit1".into(), false)]
        );
    }

    #[test]
    fn vendor_validation_and_gap_release_keep_physical_voice_edges() {
        let descriptor =
            crate::devices::descriptor_registry::descriptor_for_kind("cmiotA15").unwrap();
        let mut engine = DescriptorEngine::default();
        let mut voice = [0; 21];
        voice[..4].copy_from_slice(&[0xf8, 0x82, 3, 1]);
        assert_eq!(
            engine.accept(descriptor, &voice),
            [("cmiotA15.voice".into(), true)]
        );
        engine.accept(descriptor, &[1, 0, 0, 0x52, 0, 0, 0, 0, 0]);
        assert_eq!(
            engine.release_except(&["cmiotA15.voice"]),
            [("cmiotA15.up".into(), false)]
        );
        assert!(engine.accept(descriptor, &voice).is_empty());
        let mut invalid = voice;
        invalid[1] = 0;
        assert!(engine.accept(descriptor, &invalid).is_empty());
        invalid = voice;
        invalid[3] = 2;
        assert!(engine.accept(descriptor, &invalid).is_empty());
        invalid = voice;
        invalid[20] = 1;
        assert!(engine.accept(descriptor, &invalid).is_empty());
        voice[3] = 0;
        assert_eq!(
            engine.accept(descriptor, &voice),
            [("cmiotA15.voice".into(), false)]
        );
        assert!(engine.release_all().is_empty());
    }

    #[test]
    fn axis_out_of_range_clamps_without_dropping_other_inputs() {
        let svg = XBOX.replace("min=\"0\" max=\"1023\"", "min=\"100\" max=\"1000\"");
        let descriptor = parse_svg(&svg).expect("Xbox descriptor with tight trigger range");
        let mut report = [0_u8; 16];
        report[0] = 1;
        report[1..3].copy_from_slice(&32768_u16.to_le_bytes());
        // Slightly above max (1020 > 1000) should clamp to 1.0 instead of failing the report.
        report[9..11].copy_from_slice(&1020_u16.to_le_bytes());
        report[14] = 1;
        let values = decode_descriptor(&descriptor, &report).expect("clamped axis should decode");
        assert_eq!(values.get("xbox.lt"), Some(&1.0));
        assert_eq!(values.get("xbox.a"), Some(&1.0));

        // Slightly below min (20 < 100) should clamp to 0.0.
        report[9..11].copy_from_slice(&20_u16.to_le_bytes());
        let values =
            decode_descriptor(&descriptor, &report).expect("low clamped axis should decode");
        assert_eq!(values.get("xbox.lt"), Some(&0.0));
        assert_eq!(values.get("xbox.a"), Some(&1.0));
    }

    #[test]
    fn pressed_ignores_nan_threshold_and_non_finite_values_without_panicking() {
        let mut descriptor = parse_svg(XBOX).expect("Xbox descriptor should parse");
        descriptor.inputs[2].sources[0]
            .attributes
            .insert("threshold".into(), "NaN".into());
        descriptor.inputs[2].sources[0]
            .attributes
            .insert("release-threshold".into(), "inf".into());
        assert!(!pressed(&descriptor, "xbox.lt", f64::NAN, false));
        assert!(!pressed(&descriptor, "xbox.lt", f64::INFINITY, true));
        assert!(pressed(&descriptor, "xbox.lt", 0.9, false));
        assert!(!pressed(&descriptor, "xbox.lt", 0.2, true));
    }

    #[test]
    fn parse_u64_preserves_full_64_bit_range() {
        assert_eq!(parse_u64("0x100000001"), Some(0x1_0000_0001_u64));
        assert_eq!(parse_u64("18446744073709551615"), Some(u64::MAX));
        assert_eq!(parse_u64("0xFFFFFFFFFFFFFFFF"), Some(u64::MAX));
        assert_eq!(parse_u64("not-a-number"), None);
    }
}
