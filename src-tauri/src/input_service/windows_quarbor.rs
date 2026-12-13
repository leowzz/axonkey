//! Quarbor Universal Keyboard Driver v1 named-pipe client.
//!
//! The universal driver keeps physical input and synthetic Windows output in
//! one protobuf connection. The client completes the Hello/BasicInfo handshake
//! before exposing the connection, then drains reports while correlating command
//! acknowledgements with strictly increasing request IDs.
use prost::Message;
use std::{
    collections::VecDeque,
    fs::OpenOptions,
    io,
    os::windows::{fs::OpenOptionsExt, io::IntoRawHandle},
    sync::OnceLock,
    time::{Duration, Instant},
};
use tokio::{
    net::windows::named_pipe::NamedPipeClient,
    runtime::{Builder, Runtime},
};

#[allow(dead_code)]
mod proto {
    include!(concat!(env!("OUT_DIR"), "/quarbor.keyboard.v1.rs"));
}

const MAX_REPORT: usize = 65_536;
const MAX_MESSAGE: usize = 66_048;
const FRAME_TIMEOUT: Duration = Duration::from_secs(5);
const UNIVERSAL_DRIVER_NAME: &str = "QuarborUniversalKeyboardDriver";

#[derive(Clone, Debug, Default)]
pub(super) struct Metadata {
    pub sequence: u64,
    pub dropped: u64,
    pub status: u32,
}

#[derive(Clone, Debug)]
pub(super) struct Capabilities {
    pub input_report_bytes: u32,
    pub queue_capacity: u32,
    pub flags: u32,
    pub report_ids: [u8; 32],
}

#[derive(Clone, Debug)]
pub(super) enum Event {
    Hello(Metadata),
    Capabilities(Capabilities),
    Report { metadata: Metadata, bytes: Vec<u8> },
    Status(Metadata),
    CommandAccepted(u64),
}

#[derive(PartialEq)]
enum Stage {
    Hello,
    BasicInfo,
    Reports,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct NegotiatedReportIds {
    keyboard: u8,
    media: u8,
    mouse: u8,
}

pub(super) struct Client {
    pipe: Option<NamedPipeClient>,
    instance_id: String,
    stage: Stage,
    report_ids: [u8; 32],
    negotiated_report_ids: NegotiatedReportIds,
    frame: Box<[u8; MAX_MESSAGE + 4]>,
    offset: usize,
    target: usize,
    started: Option<Instant>,
    key_injection: bool,
    mouse_injection: bool,
    physical_write: bool,
    physical_write_max_bytes: u32,
    physical_output_report_bytes: u32,
    next_request: u64,
    max_payload: usize,
    outgoing: VecDeque<(Vec<u8>, usize)>,
    pending: VecDeque<(u64, Instant, String)>,
}

fn pipe_name(instance_id: &str) -> String {
    // The SDK uppercases ASCII letters only, then hashes UTF-16LE bytes.
    let mut hash = 0xcbf29ce484222325u64;
    for unit in instance_id.to_ascii_uppercase().encode_utf16() {
        for byte in unit.to_le_bytes() {
            hash ^= u64::from(byte);
            hash = hash.wrapping_mul(0x100000001b3);
        }
    }
    format!(r"\\.\pipe\Quarbor.UniversalKeyboard.v1.{hash:016X}")
}

fn physical_output_command(data: &[u8]) -> proto::client_message::Body {
    proto::client_message::Body::PhysicalWrite(proto::PhysicalWrite {
        operation: proto::physical_write::Operation::WriteOutput as i32,
        data: data.to_vec(),
    })
}

fn synthetic_usage_supported(
    page: u16,
    usage: u16,
    negotiated: NegotiatedReportIds,
    report_ids: &[u8; 32],
) -> bool {
    let report_id: u8 = match page {
        0x07 if (0x04..=0xA4).contains(&usage)
            || (0xB0..=0xDD).contains(&usage)
            || (0xE0..=0xE7).contains(&usage) =>
        {
            negotiated.keyboard
        }
        0x0C if matches!(
            usage,
            0x00B0
                | 0x00B1
                | 0x00B5
                | 0x00B6
                | 0x00B7
                | 0x00CD
                | 0x00E2
                | 0x00E9
                | 0x00EA
                | 0x0183
                | 0x018A
                | 0x0192
                | 0x0194
                | 0x0221
                | 0x0223
                | 0x0224
                | 0x0225
                | 0x0226
                | 0x0227
                | 0x022A
        ) =>
        {
            negotiated.media
        }
        0x09 if (1..=3).contains(&usage) => negotiated.mouse,
        _ => return false,
    };
    report_id != 0 && (report_ids[report_id as usize / 8] & (1 << (report_id % 8)) != 0)
}

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "invalid Quarbor Universal stream",
    )
}

fn pipe_runtime() -> io::Result<&'static Runtime> {
    static RUNTIME: OnceLock<io::Result<Runtime>> = OnceLock::new();
    RUNTIME
        .get_or_init(|| {
            Builder::new_multi_thread()
                .worker_threads(1)
                .enable_io()
                .enable_time()
                .thread_name("Axonkey Universal pipe IO")
                .build()
        })
        .as_ref()
        .map_err(|error| io::Error::new(error.kind(), error.to_string()))
}

impl Client {
    pub fn connect(instance_id: &str) -> io::Result<Self> {
        Self::connect_path(&pipe_name(instance_id), instance_id)
    }

    pub(super) fn connect_path(path: &str, instance_id: &str) -> io::Result<Self> {
        let _guard = pipe_runtime()?.enter();
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            // The driver ACL grants GENERIC_READ and FILE_WRITE_DATA, but not
            // GENERIC_WRITE (which would also request FILE_CREATE_PIPE_INSTANCE).
            .access_mode(0x8000_0000 | 0x0002)
            .share_mode(0)
            .custom_flags(0x4000_0000) // FILE_FLAG_OVERLAPPED
            .security_qos_flags(0x0011_0000) // SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION
            .open(path)?;
        let pipe = unsafe { NamedPipeClient::from_raw_handle(file.into_raw_handle()) }?;
        Ok(Self {
            pipe: Some(pipe),
            instance_id: instance_id.into(),
            stage: Stage::Hello,
            report_ids: [0; 32],
            negotiated_report_ids: NegotiatedReportIds::default(),
            frame: Box::new([0; MAX_MESSAGE + 4]),
            offset: 0,
            target: 4,
            started: None,
            key_injection: false,
            mouse_injection: false,
            physical_write: false,
            physical_write_max_bytes: 0,
            physical_output_report_bytes: 0,
            next_request: 1,
            max_payload: MAX_MESSAGE,
            outgoing: VecDeque::new(),
            pending: VecDeque::new(),
        })
    }

    pub fn ready(&self) -> bool {
        self.pipe.is_some() && self.stage == Stage::Reports
    }

    pub fn supports_key(&self, page: u16, usage: u16) -> bool {
        self.ready()
            && self.key_injection
            && synthetic_usage_supported(page, usage, self.negotiated_report_ids, &self.report_ids)
    }

    pub fn supports_mouse_move(&self) -> bool {
        self.ready()
            && self.mouse_injection
            && synthetic_usage_supported(0x09, 1, self.negotiated_report_ids, &self.report_ids)
    }

    pub fn send_key(&mut self, page: u16, usage: u16, down: bool) -> io::Result<u64> {
        if !self.key_injection {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "Quarbor driver does not support SendKey",
            ));
        }
        self.command(
            proto::client_message::Body::Keysend(proto::KeySend {
                keys: vec![proto::Key {
                    usage_page: page.into(),
                    usage: usage.into(),
                    report_id: None,
                }],
                action: if down { 1 } else { 2 },
            }),
            format!(
                "SendKey({page:#06X}, {usage:#06X}, {})",
                if down { "down" } else { "up" }
            ),
        )
    }

    pub fn tap_key(&mut self, page: u16, usage: u16) -> io::Result<u64> {
        if !self.key_injection {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "Quarbor driver does not support SendKey",
            ));
        }
        self.command(
            proto::client_message::Body::Keysend(proto::KeySend {
                keys: vec![proto::Key {
                    usage_page: page.into(),
                    usage: usage.into(),
                    report_id: None,
                }],
                action: 3,
            }),
            format!("TapKey({page:#06X}, {usage:#06X})"),
        )
    }

    pub fn move_mouse(&mut self, x: i32, y: i32, wheel: i32, pan: i32) -> io::Result<u64> {
        if !self.mouse_injection {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "Quarbor driver does not support MoveMouse",
            ));
        }
        if [x, y, wheel, pan]
            .iter()
            .any(|value| !(-127..=127).contains(value))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Quarbor MoveMouse values must be in -127..=127",
            ));
        }
        self.command(
            proto::client_message::Body::MouseMove(proto::MouseMove { x, y, wheel, pan }),
            format!("MoveMouse({x}, {y}, {wheel}, {pan})"),
        )
    }

    pub fn reset_input(&mut self) -> io::Result<u64> {
        self.command(
            proto::client_message::Body::ResetInput(proto::ResetInput {}),
            "ResetInput".into(),
        )
    }

    pub fn supports_physical_write(&self) -> bool {
        self.ready() && self.physical_write
    }

    pub fn write_physical_output(&mut self, data: &[u8]) -> io::Result<u64> {
        if !self.supports_physical_write() {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "Driver does not support physical HID output",
            ));
        }
        if !(2..=4096).contains(&data.len())
            || data.len() > self.physical_write_max_bytes as usize
            || (self.physical_output_report_bytes != 0
                && data.len() != self.physical_output_report_bytes as usize)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid physical HID output length",
            ));
        }
        self.command(
            physical_output_command(data),
            format!("PhysicalWrite({data:02X?})"),
        )
    }

    pub fn has_pending_work(&self) -> bool {
        !self.outgoing.is_empty() || !self.pending.is_empty()
    }

    /// Give shutdown commands a bounded opportunity to flush and complete.
    pub fn finish_pending(&mut self, timeout: Duration) -> io::Result<()> {
        let deadline = Instant::now() + timeout;
        while self.has_pending_work() {
            self.poll()?;
            if Instant::now() >= deadline {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "Quarbor command completion timeout",
                ));
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        Ok(())
    }

    fn command(
        &mut self,
        body: proto::client_message::Body,
        description: String,
    ) -> io::Result<u64> {
        if !self.ready() {
            return Err(io::Error::new(
                io::ErrorKind::NotConnected,
                "Quarbor handshake incomplete",
            ));
        }
        self.enqueue(body, description)
    }

    fn enqueue(
        &mut self,
        body: proto::client_message::Body,
        description: String,
    ) -> io::Result<u64> {
        if self.pending.len() >= 64 {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "Quarbor command queue full",
            ));
        }
        let request_id = self.next_request;
        self.next_request = request_id.checked_add(1).ok_or_else(invalid)?;
        let bytes = proto::ClientMessage {
            request_id,
            body: Some(body),
        }
        .encode_to_vec();
        if !(1..=self.max_payload).contains(&bytes.len()) {
            return Err(invalid());
        }
        let frame = [(bytes.len() as u32).to_le_bytes().to_vec(), bytes].concat();
        self.outgoing.push_back((frame, 0));
        self.pending
            .push_back((request_id, Instant::now(), description));
        self.flush().inspect_err(|_| {
            self.reset_transport();
        })?;
        Ok(request_id)
    }

    fn reset_transport(&mut self) {
        self.pipe = None;
        self.frame.fill(0);
        self.offset = 0;
        self.target = 4;
        self.started = None;
        self.outgoing.clear();
        self.pending.clear();
    }

    /// Flush outbound frames without reading from the pipe so shared writers
    /// never steal interleaved physical HID reports.
    pub fn flush_outgoing(&mut self) -> io::Result<()> {
        self.flush().inspect_err(|_| {
            self.reset_transport();
        })
    }

    /// Wait until the pipe becomes readable, an optional notifier fires, or `timeout` elapses.
    pub fn wait_readable(&self, timeout: Duration, wake: Option<&tokio::sync::Notify>) {
        if timeout.is_zero() {
            return;
        }
        let Some(pipe) = self.pipe.as_ref() else {
            return;
        };
        if tokio::runtime::Handle::try_current().is_ok() {
            std::thread::sleep(timeout.min(Duration::from_millis(2)));
            return;
        }
        let Ok(runtime) = pipe_runtime() else {
            std::thread::sleep(timeout.min(Duration::from_millis(8)));
            return;
        };
        runtime.block_on(async {
            match wake {
                Some(notify) => {
                    tokio::select! {
                        _ = pipe.readable() => {}
                        _ = notify.notified() => {}
                        _ = tokio::time::sleep(timeout) => {}
                    }
                }
                None => {
                    let _ = tokio::time::timeout(timeout, pipe.readable()).await;
                }
            }
        });
    }

    fn flush(&mut self) -> io::Result<()> {
        if let Some((id, started, description)) = self.pending.front() {
            if started.elapsed() >= FRAME_TIMEOUT {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    format!("Quarbor request {id} {description}: response timeout"),
                ));
            }
        }
        let pipe = self
            .pipe
            .as_ref()
            .ok_or_else(|| io::Error::from_raw_os_error(6))?;
        while let Some((frame, offset)) = self.outgoing.front_mut() {
            match pipe.try_write(&frame[*offset..]) {
                Ok(0) => {
                    return Err(io::Error::new(
                        io::ErrorKind::WriteZero,
                        "Quarbor pipe write zero",
                    ))
                }
                Ok(bytes) => {
                    *offset += bytes;
                    if *offset == frame.len() {
                        self.outgoing.pop_front();
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    pub fn poll(&mut self) -> io::Result<Option<Event>> {
        let result = self.flush().and_then(|_| self.poll_frame());
        if result.is_err() {
            self.reset_transport();
        }
        result
    }

    fn check_frame_timeout(&self) -> io::Result<()> {
        if self
            .started
            .is_some_and(|time| time.elapsed() >= FRAME_TIMEOUT)
        {
            return Err(io::Error::from_raw_os_error(1460)); // ERROR_TIMEOUT
        }
        Ok(())
    }

    fn poll_frame(&mut self) -> io::Result<Option<Event>> {
        self.check_frame_timeout()?;
        for _ in 0..8 {
            let pipe = self
                .pipe
                .as_ref()
                .ok_or_else(|| io::Error::from_raw_os_error(6))?;
            match pipe.try_read(&mut self.frame[self.offset..self.target]) {
                Ok(0) => {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "Quarbor pipe closed",
                    ))
                }
                Ok(bytes) => {
                    self.started.get_or_insert_with(Instant::now);
                    self.offset += bytes;
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => return Ok(None),
                Err(error) => return Err(error),
            }
            self.check_frame_timeout()?;
            if self.offset != self.target {
                continue;
            }
            if self.target == 4 {
                let size = u32::from_le_bytes([
                    self.frame[0],
                    self.frame[1],
                    self.frame[2],
                    self.frame[3],
                ]) as usize;
                let max = self.max_payload.min(MAX_MESSAGE);
                if !(1..=max).contains(&size) {
                    return Err(invalid());
                }
                self.target += size;
                continue;
            }
            let message =
                proto::ServerMessage::decode(&self.frame[4..self.target]).map_err(|_| invalid())?;
            self.frame[..self.target].fill(0);
            self.offset = 0;
            self.target = 4;
            self.started = None;
            return self.accept(message).map(Some);
        }
        Ok(None)
    }

    fn take_pending(&mut self, request_id: u64) -> io::Result<(u64, Instant, String)> {
        if request_id == 0 {
            return Err(invalid());
        }
        let position = self
            .pending
            .iter()
            .position(|pending| pending.0 == request_id)
            .ok_or_else(invalid)?;
        self.pending.remove(position).ok_or_else(invalid)
    }

    fn accept_result(&mut self, request_id: u64, status: u32) -> io::Result<Event> {
        let (id, _, description) = self.take_pending(request_id)?;
        if status != 0 {
            return Err(io::Error::other(format!(
                "Quarbor request {id} {description}: NTSTATUS=0x{status:08X}"
            )));
        }
        Ok(Event::CommandAccepted(id))
    }

    fn accept_basic_info(&mut self, request_id: u64, info: proto::BasicInfo) -> io::Result<Event> {
        if self.stage != Stage::BasicInfo {
            return Err(invalid());
        }
        self.take_pending(request_id)?;
        if info.driver_name != UNIVERSAL_DRIVER_NAME
            || info.device_instance_id.is_empty()
            || info.device_instance_id.contains('\0')
            || info.device_instance_id.encode_utf16().count() > 511
            || !self
                .instance_id
                .eq_ignore_ascii_case(&info.device_instance_id)
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Quarbor BasicInfo device or driver mismatch",
            ));
        }
        self.report_ids = [0; 32];
        for report_id in [
            info.keyboard_report_id,
            info.media_report_id,
            info.mouse_report_id,
        ] {
            if report_id > 255 {
                return Err(invalid());
            }
            if report_id != 0 {
                self.report_ids[report_id as usize / 8] |= 1 << (report_id % 8);
            }
        }
        self.negotiated_report_ids = NegotiatedReportIds {
            keyboard: info.keyboard_report_id as u8,
            media: info.media_report_id as u8,
            mouse: info.mouse_report_id as u8,
        };
        self.key_injection = info.supports_keysend;
        self.mouse_injection = info.supports_mouse_move;
        self.physical_write = info.supports_physical_write;
        self.physical_write_max_bytes = info.physical_write_max_bytes;
        self.physical_output_report_bytes = info.physical_output_report_bytes;
        self.stage = Stage::Reports;
        let mut flags = 0;
        if self.report_ids.iter().any(|value| *value != 0) {
            flags |= 1;
        }
        if info.supports_keysend {
            flags |= 2;
        }
        if info.supports_mouse_move {
            flags |= 8;
        }
        if info.supports_input_status {
            flags |= 4;
        }
        Ok(Event::Capabilities(Capabilities {
            input_report_bytes: info.keyboard_report_bytes,
            queue_capacity: info.input_queue_capacity,
            flags,
            report_ids: self.report_ids,
        }))
    }

    fn accept(&mut self, message: proto::ServerMessage) -> io::Result<Event> {
        use proto::server_message::Body;
        match (message.body, &self.stage) {
            (Some(Body::Hello(hello)), Stage::Hello) => {
                if message.request_id != 0
                    || hello.protocol_version != 2
                    || !(1..=MAX_MESSAGE as u32).contains(&hello.max_payload_bytes)
                {
                    return Err(invalid());
                }
                self.max_payload = hello.max_payload_bytes as usize;
                self.stage = Stage::BasicInfo;
                self.enqueue(
                    proto::client_message::Body::QueryBasicInfo(proto::QueryBasicInfo {}),
                    "QueryBasicInfo".into(),
                )?;
                Ok(Event::Hello(Metadata::default()))
            }
            (Some(Body::BasicInfo(info)), Stage::BasicInfo) => {
                self.accept_basic_info(message.request_id, info)
            }
            (Some(Body::PhysicalReport(report)), Stage::Reports) => {
                if message.request_id != 0
                    || report.sequence == 0
                    || !(1..=MAX_REPORT).contains(&report.data.len())
                {
                    return Err(invalid());
                }
                let metadata = Metadata {
                    sequence: report.sequence,
                    dropped: report
                        .queue_overwritten
                        .saturating_add(report.queue_cleared),
                    status: 0,
                };
                Ok(Event::Report {
                    metadata,
                    bytes: report.data,
                })
            }
            (Some(Body::InputResult(result)), Stage::BasicInfo | Stage::Reports) => {
                self.accept_result(message.request_id, result.ntstatus)
            }
            (Some(Body::PhysicalWriteResult(result)), Stage::Reports) => {
                self.accept_result(message.request_id, result.ntstatus)
            }
            (Some(Body::InputStatus(status)), Stage::Reports) => {
                self.take_pending(message.request_id)?;
                Ok(Event::Status(Metadata {
                    sequence: 0,
                    dropped: u64::from(status.queued_reports),
                    status: status.last_read_status,
                }))
            }
            _ => Err(invalid()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a15_control_serializes_as_physical_output_not_synthetic_input() {
        for data in [[0xfb, 1], [0xfb, 0]] {
            let bytes = proto::ClientMessage {
                request_id: 7,
                body: Some(physical_output_command(&data)),
            }
            .encode_to_vec();
            let message = proto::ClientMessage::decode(bytes.as_slice()).unwrap();
            assert_eq!(message.request_id, 7);
            let Some(proto::client_message::Body::PhysicalWrite(write)) = message.body else {
                panic!("physical write required")
            };
            assert_eq!(write.operation, 1);
            assert_eq!(write.data, data);
        }
    }

    #[test]
    fn uses_universal_pipe_hash_contract() {
        assert_eq!(
            pipe_name(
                r"BTHLEDEVICE\{00001812-0000-1000-8000-00805F9B34FB}_DEV_VID&012717_PID&32B8_REV&00A4_C05D39C2CF83\8&7CE84E7&0&0055"
            ),
            r"\\.\pipe\Quarbor.UniversalKeyboard.v1.695F9E58CAB45BEF"
        );
    }

    #[test]
    fn reports_have_the_new_frame_limit() {
        assert_eq!(MAX_MESSAGE, 66_048);
        assert_eq!(MAX_REPORT, 65_536);
    }

    #[test]
    fn encodes_the_universal_basic_info_query() {
        let payload = proto::ClientMessage {
            request_id: 1,
            body: Some(proto::client_message::Body::QueryBasicInfo(
                proto::QueryBasicInfo {},
            )),
        }
        .encode_to_vec();
        assert_eq!(payload, [0x08, 0x01, 0x52, 0x00]);
    }

    #[test]
    fn recognizes_the_independent_output_usage_ranges() {
        let negotiated = NegotiatedReportIds {
            keyboard: 1,
            media: 2,
            mouse: 3,
        };
        let mut report_ids = [0; 32];
        report_ids[0] = (1 << 1) | (1 << 2) | (1 << 3);
        assert!(synthetic_usage_supported(
            0x07,
            0x04,
            negotiated,
            &report_ids
        ));
        assert!(synthetic_usage_supported(
            0x07,
            0xE7,
            negotiated,
            &report_ids
        ));
        assert!(synthetic_usage_supported(
            0x0C,
            0x00E9,
            negotiated,
            &report_ids
        ));
        assert!(synthetic_usage_supported(
            0x09,
            0x0001,
            negotiated,
            &report_ids
        ));
        assert!(synthetic_usage_supported(
            0x09,
            0x0003,
            negotiated,
            &report_ids
        ));
        assert!(!synthetic_usage_supported(
            0x09,
            0x0004,
            negotiated,
            &report_ids
        ));
        assert!(!synthetic_usage_supported(
            0x07,
            0x00A5,
            negotiated,
            &report_ids
        ));
        assert!(!synthetic_usage_supported(
            0x07,
            0xF1,
            negotiated,
            &report_ids
        ));
        assert!(!synthetic_usage_supported(
            0x0C,
            0x0001,
            negotiated,
            &report_ids
        ));
    }

    #[test]
    fn honors_non_default_negotiated_report_ids() {
        let negotiated = NegotiatedReportIds {
            keyboard: 9,
            media: 12,
            mouse: 15,
        };
        let mut report_ids = [0; 32];
        report_ids[9 / 8] |= 1 << (9 % 8);
        report_ids[12 / 8] |= 1 << (12 % 8);
        report_ids[15 / 8] |= 1 << (15 % 8);
        assert!(synthetic_usage_supported(
            0x07,
            0x04,
            negotiated,
            &report_ids
        ));
        assert!(synthetic_usage_supported(
            0x0C,
            0x00E9,
            negotiated,
            &report_ids
        ));
        assert!(synthetic_usage_supported(
            0x09,
            0x0001,
            negotiated,
            &report_ids
        ));

        let missing_media = NegotiatedReportIds {
            keyboard: 9,
            media: 0,
            mouse: 15,
        };
        assert!(!synthetic_usage_supported(
            0x0C,
            0x00E9,
            missing_media,
            &report_ids
        ));
    }

    #[test]
    fn reset_transport_clears_pipe_frame_outgoing_and_pending() {
        let mut client = Client {
            pipe: None,
            instance_id: "test-instance".into(),
            stage: Stage::Reports,
            report_ids: [0; 32],
            negotiated_report_ids: NegotiatedReportIds::default(),
            frame: Box::new([0xAA; MAX_MESSAGE + 4]),
            offset: 12,
            target: 64,
            started: Some(Instant::now()),
            key_injection: true,
            mouse_injection: true,
            physical_write: false,
            physical_write_max_bytes: 0,
            physical_output_report_bytes: 0,
            next_request: 3,
            max_payload: MAX_MESSAGE,
            outgoing: VecDeque::from([(vec![1, 2, 3, 4], 1)]),
            pending: VecDeque::from([(2, Instant::now(), "SendKey".into())]),
        };
        assert!(client.has_pending_work());
        client.reset_transport();
        assert!(!client.ready());
        assert!(!client.has_pending_work());
        assert!(client.outgoing.is_empty());
        assert!(client.pending.is_empty());
        assert_eq!(client.offset, 0);
        assert_eq!(client.target, 4);
        assert!(client.started.is_none());
        assert!(client.frame.iter().all(|&b| b == 0));
    }

    #[test]
    fn encodes_atomic_tap_keysend_command() {
        let bytes = proto::ClientMessage {
            request_id: 9,
            body: Some(proto::client_message::Body::Keysend(proto::KeySend {
                keys: vec![proto::Key {
                    usage_page: 0x09,
                    usage: 1,
                    report_id: None,
                }],
                action: 3,
            })),
        }
        .encode_to_vec();
        let decoded = proto::ClientMessage::decode(bytes.as_slice()).unwrap();
        assert_eq!(decoded.request_id, 9);
        let Some(proto::client_message::Body::Keysend(keysend)) = decoded.body else {
            panic!("keysend required");
        };
        assert_eq!(keysend.action, 3);
        assert_eq!(keysend.keys.len(), 1);
        assert_eq!(keysend.keys[0].usage_page, 0x09);
        assert_eq!(keysend.keys[0].usage, 1);
        assert_eq!(keysend.keys[0].report_id, None);
    }
}
