//! RC003 keeps its original macOS capture, hardware remapping and gesture engine.
use super::super::{
    macos::{InputService, RemoteActionGuard, RemoteInstance},
    NativeSettings, ProfileDirection,
};
use std::{
    ffi::CString,
    sync::{
        mpsc::{channel, Receiver, TryRecvError},
        Mutex,
    },
    time::{Duration, Instant},
};

const OPEN_READY_TIMEOUT: Duration = Duration::from_secs(2);

pub(super) struct RemoteReader {
    service: InputService,
    reports: Receiver<Vec<u8>>,
    opened_at: Instant,
    ready: bool,
}
impl RemoteReader {
    pub fn open(
        serial: &str,
        instance_id: &str,
        settings: NativeSettings,
        action_guard: RemoteActionGuard,
        switch_profile: Box<dyn Fn(ProfileDirection, bool) + Send + Sync>,
    ) -> Result<Self, String> {
        let serial = CString::new(serial).map_err(|e| e.to_string())?;
        let (tx, reports) = channel();
        let service = InputService::start_bound(
            settings,
            RemoteInstance {
                id: instance_id.to_owned(),
                serial,
                action_guard: Mutex::new(action_guard),
                pending_settings: Mutex::new(None),
                switch_profile,
                on_report: Box::new(move |_, bytes| {
                    let _ = tx.send(bytes.to_vec());
                }),
            },
        );
        // Do not block the 8 ms managed HID loop waiting for macOS capture readiness;
        // `read()` polls startup readiness non-blockingly and enforces the 2 s timeout.
        let status = service.status();
        if let Some(error) = status.error {
            return Err(error);
        }
        Ok(Self {
            service,
            reports,
            opened_at: Instant::now(),
            ready: status.capture_active,
        })
    }

    pub fn update_settings(&self, settings: NativeSettings, guard: RemoteActionGuard) -> bool {
        self.service.update_bound_settings(settings, guard)
    }

    pub fn read(&mut self, buffer: &mut [u8]) -> Result<usize, String> {
        if !self.ready {
            let status = self.service.cached_status();
            if let Some(error) = status.error {
                return Err(error);
            }
            if status.capture_active {
                self.ready = true;
            } else if self.opened_at.elapsed() >= OPEN_READY_TIMEOUT {
                return Err("遥控器拦截未就绪，请检查连接和系统权限".into());
            } else {
                return Ok(0);
            }
        }
        match self.reports.try_recv() {
            Ok(report) => {
                let len = report.len().min(buffer.len());
                buffer[..len].copy_from_slice(&report[..len]);
                Ok(len)
            }
            Err(TryRecvError::Empty) => {
                let status = self.service.cached_status();
                if let Some(error) = status.error {
                    return Err(error);
                }
                if !status.device_connected {
                    return Err("遥控器已断开连接".into());
                }
                if !status.capture_active {
                    return Err("遥控器拦截已停止".into());
                }
                Ok(0)
            }
            Err(TryRecvError::Disconnected) => Err("遥控器监听已停止".into()),
        }
    }
}
