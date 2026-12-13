use std::{
    collections::hash_map::DefaultHasher,
    hash::{Hash, Hasher},
    marker::PhantomData,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex, MutexGuard, OnceLock, TryLockError,
    },
    thread,
    time::{Duration, Instant},
};
use windows::{
    core::{Error, Result, RuntimeType, HRESULT},
    Win32::System::Com::{
        CoIncrementMTAUsage, CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED,
    },
};
use windows_future::{AsyncOperationCompletedHandler, AsyncStatus, IAsyncOperation};

const BLUETOOTH_LOCK_SHARDS: usize = 16;

pub(crate) struct MtaApartment(PhantomData<*mut ()>);

fn bluetooth_call_shards() -> &'static [Mutex<()>; BLUETOOTH_LOCK_SHARDS] {
    static BLUETOOTH_CALLS: OnceLock<[Mutex<()>; BLUETOOTH_LOCK_SHARDS]> = OnceLock::new();
    BLUETOOTH_CALLS.get_or_init(|| std::array::from_fn(|_| Mutex::new(())))
}

fn bluetooth_calls_shard(shard: usize) -> &'static Mutex<()> {
    &bluetooth_call_shards()[shard % BLUETOOTH_LOCK_SHARDS]
}

fn address_shard(address: u64) -> usize {
    let mixed = address ^ (address >> 17) ^ (address >> 33);
    (mixed as usize) % BLUETOOTH_LOCK_SHARDS
}

fn current_thread_shard() -> usize {
    let mut hasher = DefaultHasher::new();
    thread::current().id().hash(&mut hasher);
    (hasher.finish() as usize) % BLUETOOTH_LOCK_SHARDS
}

struct OperationGuard<T: RuntimeType + 'static>(IAsyncOperation<T>);

impl<T: RuntimeType + 'static> Drop for OperationGuard<T> {
    fn drop(&mut self) {
        let _ = self.0.Close();
    }
}

pub(crate) struct BluetoothRequest<'a> {
    deadline: Instant,
    stop: Option<&'a AtomicBool>,
    shard: usize,
}

#[derive(Debug)]
pub(crate) enum BluetoothRequestError {
    Windows(Error),
    OperationTimeout(Error),
}

impl From<Error> for BluetoothRequestError {
    fn from(error: Error) -> Self {
        Self::Windows(error)
    }
}

impl<'a> BluetoothRequest<'a> {
    pub(crate) fn new(timeout: Duration, stop: Option<&'a AtomicBool>) -> Self {
        Self {
            deadline: Instant::now() + timeout,
            stop,
            shard: current_thread_shard(),
        }
    }

    pub(crate) fn for_address(
        address: u64,
        timeout: Duration,
        stop: Option<&'a AtomicBool>,
    ) -> Self {
        Self {
            deadline: Instant::now() + timeout,
            stop,
            shard: address_shard(address),
        }
    }

    pub(crate) fn run<T: RuntimeType + 'static>(
        &self,
        stage: &str,
        start: impl FnOnce() -> Result<IAsyncOperation<T>>,
    ) -> Result<T> {
        self.run_until(stage, self.deadline, start)
            .map_err(|error| match error {
                BluetoothRequestError::Windows(error)
                | BluetoothRequestError::OperationTimeout(error) => error,
            })
    }

    pub(crate) fn run_with_timeout<T: RuntimeType + 'static>(
        &self,
        stage: &str,
        timeout: Duration,
        start: impl FnOnce() -> Result<IAsyncOperation<T>>,
    ) -> std::result::Result<T, BluetoothRequestError> {
        self.run_until(stage, (Instant::now() + timeout).min(self.deadline), start)
    }

    fn run_until<T: RuntimeType + 'static>(
        &self,
        stage: &str,
        deadline: Instant,
        start: impl FnOnce() -> Result<IAsyncOperation<T>>,
    ) -> std::result::Result<T, BluetoothRequestError> {
        let started = Instant::now();
        let mut lock_wait = Duration::ZERO;
        let mut initiation = Duration::ZERO;
        let result = (|| {
            let guard = self.acquire(stage, deadline);
            lock_wait = started.elapsed();
            let guard = guard?;
            self.check(stage, deadline)?;
            let initiating = Instant::now();
            let operation = start();
            initiation = initiating.elapsed();
            // Only WinRT operation creation is serialized per shard. Bluetooth I/O
            // releases this guard so other devices make progress concurrently.
            drop(guard);
            let operation = OperationGuard(operation?);
            let signal = Arc::new((Mutex::new(false), Condvar::new()));
            let callback_signal = Arc::clone(&signal);
            let handler = AsyncOperationCompletedHandler::new(move |_, _| {
                let (lock, cvar) = &*callback_signal;
                let mut done = lock.lock().unwrap_or_else(|e| e.into_inner());
                *done = true;
                cvar.notify_all();
                Ok(())
            });
            let event_registered = operation.0.SetCompleted(&handler).is_ok();
            loop {
                if let Err(error) = self.check(stage, deadline) {
                    let _ = operation.0.Cancel();
                    return Err(error);
                }
                match operation.0.Status() {
                    Ok(AsyncStatus::Started) => {
                        if event_registered {
                            let remaining = deadline.saturating_duration_since(Instant::now());
                            if remaining.is_zero() {
                                continue;
                            }
                            let slice = if self.stop.is_some() {
                                remaining.min(Duration::from_millis(20))
                            } else {
                                remaining.min(Duration::from_millis(100))
                            };
                            let (lock, cvar) = &*signal;
                            let mut done = lock.lock().unwrap_or_else(|e| e.into_inner());
                            if !*done {
                                let (guard, _) = cvar
                                    .wait_timeout(done, slice)
                                    .unwrap_or_else(|e| e.into_inner());
                                done = guard;
                            }
                            if *done {
                                // Reset flag before re-checking status so a no-op
                                // SetCompleted implementation cannot busy-spin.
                                *done = false;
                            }
                        } else {
                            Self::wait(deadline);
                        }
                    }
                    Ok(AsyncStatus::Completed) => {
                        return operation.0.GetResults().map_err(Into::into);
                    }
                    Ok(AsyncStatus::Error) => {
                        let error = match operation.0.ErrorCode() {
                            Ok(hr) if hr.is_err() => Error::from_hresult(hr),
                            _ => match operation.0.GetResults() {
                                Err(err) => err,
                                Ok(_) => Error::from_hresult(HRESULT(0x80004005u32 as i32)),
                            },
                        };
                        return Err(error.into());
                    }
                    Ok(AsyncStatus::Canceled) => {
                        return Err(Error::new(
                            HRESULT(0x800704c7u32 as i32),
                            format!("{stage} 已取消"),
                        )
                        .into());
                    }
                    Ok(_) => return operation.0.GetResults().map_err(Into::into),
                    Err(error) => {
                        let _ = operation.0.Cancel();
                        return Err(error.into());
                    }
                }
            }
        })();
        let elapsed = started.elapsed();
        let operation_wait = elapsed.saturating_sub(lock_wait + initiation);
        if let Err(error) = &result {
            let (error, scope) = match error {
                BluetoothRequestError::Windows(error) => (error, "request"),
                BluetoothRequestError::OperationTimeout(error) => (error, "operation"),
            };
            if error.code() == HRESULT(0x800705b4u32 as i32) {
                log::warn!(target: "axonkey::bluetooth",
                    "{stage}: Bluetooth {scope} timed out; lock_wait_ms={}, initiation_ms={}, operation_ms={}, total_ms={}",
                    lock_wait.as_millis(), initiation.as_millis(),
                    operation_wait.as_millis(), elapsed.as_millis());
            }
        }
        log::debug!(target: "axonkey::bluetooth",
            "{stage}: lock_wait_ms={}, initiation_ms={}, operation_ms={}, total_ms={}",
            lock_wait.as_millis(), initiation.as_millis(),
            operation_wait.as_millis(), elapsed.as_millis());
        result
    }

    fn acquire(
        &self,
        stage: &str,
        deadline: Instant,
    ) -> std::result::Result<MutexGuard<'static, ()>, BluetoothRequestError> {
        let lock = bluetooth_calls_shard(self.shard);
        loop {
            self.check(stage, deadline)?;
            match lock.try_lock() {
                Ok(guard) => return Ok(guard),
                Err(TryLockError::Poisoned(poisoned)) => return Ok(poisoned.into_inner()),
                Err(TryLockError::WouldBlock) => Self::wait(deadline),
            }
        }
    }

    fn check(
        &self,
        stage: &str,
        deadline: Instant,
    ) -> std::result::Result<(), BluetoothRequestError> {
        if self.stop.is_some_and(|stop| stop.load(Ordering::Acquire)) {
            return Err(
                Error::new(HRESULT(0x800704c7u32 as i32), format!("{stage} 已取消")).into(),
            );
        }
        let now = Instant::now();
        if now >= self.deadline {
            return Err(Error::new(HRESULT(0x800705b4u32 as i32), format!("{stage} 超时")).into());
        }
        if now >= deadline {
            return Err(BluetoothRequestError::OperationTimeout(Error::new(
                HRESULT(0x800705b4u32 as i32),
                format!("{stage} 单次操作超时"),
            )));
        }
        Ok(())
    }

    fn wait(deadline: Instant) {
        thread::sleep(
            Duration::from_millis(10).min(deadline.saturating_duration_since(Instant::now())),
        );
    }
}

fn ensure_mta_once(
    ready: &AtomicBool,
    init_lock: &Mutex<()>,
    init: impl FnOnce() -> Result<()>,
) -> Result<()> {
    if !ready.load(Ordering::Acquire) {
        let _guard = init_lock.lock().unwrap_or_else(|e| e.into_inner());
        if !ready.load(Ordering::Acquire) {
            init()?;
            ready.store(true, Ordering::Release);
        }
    }
    Ok(())
}

pub(crate) fn initialize_mta() -> Result<MtaApartment> {
    static MTA_READY: AtomicBool = AtomicBool::new(false);
    static MTA_INIT: Mutex<()> = Mutex::new(());
    // windows-rs caches WinRT factories for the process. Keep their MTA alive
    // when the last Bluetooth worker uninitializes COM between queries, but do
    // not permanently cache a transient failure.
    ensure_mta_once(&MTA_READY, &MTA_INIT, || {
        unsafe { CoIncrementMTAUsage() }.map(|_| ())
    })?;
    unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok()? };
    Ok(MtaApartment(PhantomData))
}

impl Drop for MtaApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{atomic::AtomicUsize, Arc};
    use windows::core::{implement, Ref};
    use windows_future::{
        AsyncOperationCompletedHandler, IAsyncInfo, IAsyncInfo_Impl, IAsyncOperation_Impl,
    };

    #[implement(IAsyncOperation<u32>, IAsyncInfo)]
    struct PendingOperation {
        canceled: Arc<AtomicBool>,
        closed: Arc<AtomicBool>,
        results: Arc<AtomicUsize>,
    }

    impl IAsyncInfo_Impl for PendingOperation_Impl {
        fn Id(&self) -> Result<u32> {
            Ok(1)
        }
        fn Status(&self) -> Result<AsyncStatus> {
            Ok(if self.canceled.load(Ordering::Acquire) {
                AsyncStatus::Canceled
            } else {
                AsyncStatus::Started
            })
        }
        fn ErrorCode(&self) -> Result<HRESULT> {
            Ok(HRESULT(0))
        }
        fn Cancel(&self) -> Result<()> {
            self.canceled.store(true, Ordering::Release);
            Ok(())
        }
        fn Close(&self) -> Result<()> {
            self.closed.store(true, Ordering::Release);
            Ok(())
        }
    }

    impl IAsyncOperation_Impl<u32> for PendingOperation_Impl {
        fn SetCompleted(&self, _: Ref<'_, AsyncOperationCompletedHandler<u32>>) -> Result<()> {
            Ok(())
        }
        fn Completed(&self) -> Result<AsyncOperationCompletedHandler<u32>> {
            Err(Error::empty())
        }
        fn GetResults(&self) -> Result<u32> {
            self.results.fetch_add(1, Ordering::Relaxed);
            Err(Error::from_hresult(HRESULT(0x8000000eu32 as i32)))
        }
    }

    #[implement(IAsyncOperation<u32>, IAsyncInfo)]
    struct ErroredOperation {
        error_code: HRESULT,
        closed: Arc<AtomicBool>,
    }

    impl IAsyncInfo_Impl for ErroredOperation_Impl {
        fn Id(&self) -> Result<u32> {
            Ok(2)
        }
        fn Status(&self) -> Result<AsyncStatus> {
            Ok(AsyncStatus::Error)
        }
        fn ErrorCode(&self) -> Result<HRESULT> {
            Ok(self.error_code)
        }
        fn Cancel(&self) -> Result<()> {
            Ok(())
        }
        fn Close(&self) -> Result<()> {
            self.closed.store(true, Ordering::Release);
            Ok(())
        }
    }

    impl IAsyncOperation_Impl<u32> for ErroredOperation_Impl {
        fn SetCompleted(&self, _: Ref<'_, AsyncOperationCompletedHandler<u32>>) -> Result<()> {
            Ok(())
        }
        fn Completed(&self) -> Result<AsyncOperationCompletedHandler<u32>> {
            Err(Error::empty())
        }
        fn GetResults(&self) -> Result<u32> {
            // Simulate a WinRT provider that masks the real error in GetResults.
            Err(Error::from_hresult(HRESULT(0x8000000eu32 as i32)))
        }
    }

    #[test]
    fn ready_operations_return_values_and_original_errors() {
        let request = BluetoothRequest::new(Duration::from_secs(1), None);
        assert_eq!(
            request
                .run("ready", || Ok(IAsyncOperation::ready(Ok(42))))
                .unwrap(),
            42
        );
        let code = HRESULT(0x80070005u32 as i32);
        let result = request.run::<u32>("error", || {
            Ok(IAsyncOperation::ready(Err(Error::from_hresult(code))))
        });
        assert_eq!(result.unwrap_err().code(), code);
    }

    #[test]
    fn operation_wait_releases_the_bluetooth_guard() {
        let request = BluetoothRequest::new(Duration::from_secs(2), None);
        let shard = request.shard;
        let result = request.run("spawn", || {
            Ok(IAsyncOperation::spawn(move || {
                let _guard = bluetooth_calls_shard(shard).lock().unwrap();
                Ok(54u32)
            }))
        });
        assert_eq!(result.unwrap(), 54);
    }

    #[test]
    fn timeout_cancels_pending_operation_without_reading_its_results() {
        let canceled = Arc::new(AtomicBool::new(false));
        let closed = Arc::new(AtomicBool::new(false));
        let results = Arc::new(AtomicUsize::new(0));
        let operation: IAsyncOperation<u32> = PendingOperation {
            canceled: canceled.clone(),
            closed: closed.clone(),
            results: results.clone(),
        }
        .into();
        let request = BluetoothRequest::new(Duration::from_millis(30), None);
        let result = request.run("pending", || Ok(operation));
        assert_eq!(result.unwrap_err().code(), HRESULT(0x800705b4u32 as i32));
        assert!(canceled.load(Ordering::Acquire));
        assert!(closed.load(Ordering::Acquire));
        assert_eq!(results.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn operation_timeout_cancels_only_that_operation_and_allows_the_next_call() {
        let canceled = Arc::new(AtomicBool::new(false));
        let closed = Arc::new(AtomicBool::new(false));
        let results = Arc::new(AtomicUsize::new(0));
        let operation: IAsyncOperation<u32> = PendingOperation {
            canceled: canceled.clone(),
            closed: closed.clone(),
            results: results.clone(),
        }
        .into();
        let request = BluetoothRequest::new(Duration::from_secs(2), None);
        let result =
            request.run_with_timeout("slow field", Duration::from_millis(30), || Ok(operation));
        assert!(matches!(
            result,
            Err(BluetoothRequestError::OperationTimeout(_))
        ));
        assert!(canceled.load(Ordering::Acquire));
        assert!(closed.load(Ordering::Acquire));
        assert_eq!(results.load(Ordering::Relaxed), 0);
        assert_eq!(
            request
                .run_with_timeout("next field", Duration::from_millis(100), || {
                    Ok(IAsyncOperation::ready(Ok(54u32)))
                })
                .unwrap(),
            54
        );
    }

    #[test]
    fn healthy_operations_get_separate_limits_within_the_request_budget() {
        let request = BluetoothRequest::new(Duration::from_secs(3), None);
        for value in 0..4u32 {
            let result = request.run_with_timeout("field", Duration::from_millis(300), || {
                Ok(IAsyncOperation::spawn(move || {
                    thread::sleep(Duration::from_millis(100));
                    Ok(value)
                }))
            });
            assert_eq!(result.unwrap(), value);
        }
    }

    #[test]
    fn operation_limits_do_not_extend_the_request_deadline() {
        let request = BluetoothRequest::new(Duration::from_millis(100), None);
        request
            .run_with_timeout("first field", Duration::from_secs(1), || {
                Ok(IAsyncOperation::ready(Ok(54u32)))
            })
            .unwrap();
        let canceled = Arc::new(AtomicBool::new(false));
        let closed = Arc::new(AtomicBool::new(false));
        let results = Arc::new(AtomicUsize::new(0));
        let operation: IAsyncOperation<u32> = PendingOperation {
            canceled: canceled.clone(),
            closed: closed.clone(),
            results: results.clone(),
        }
        .into();
        let result =
            request.run_with_timeout("pending field", Duration::from_secs(1), || Ok(operation));
        assert!(matches!(
            result,
            Err(BluetoothRequestError::Windows(ref error))
                if error.code() == HRESULT(0x800705b4u32 as i32)
        ));
        assert!(canceled.load(Ordering::Acquire));
        assert!(closed.load(Ordering::Acquire));
        assert_eq!(results.load(Ordering::Relaxed), 0);
        let result =
            request.run_with_timeout::<u32>("expired request", Duration::from_secs(1), || {
                panic!("must not initiate after the request deadline")
            });
        assert!(matches!(
            result,
            Err(BluetoothRequestError::Windows(ref error))
                if error.code() == HRESULT(0x800705b4u32 as i32)
        ));
    }

    #[test]
    fn stop_cancels_an_inflight_operation_and_prevents_later_initiation() {
        let stop = Arc::new(AtomicBool::new(false));
        let canceled = Arc::new(AtomicBool::new(false));
        let closed = Arc::new(AtomicBool::new(false));
        let operation: IAsyncOperation<u32> = PendingOperation {
            canceled: canceled.clone(),
            closed: closed.clone(),
            results: Arc::new(AtomicUsize::new(0)),
        }
        .into();
        let request = BluetoothRequest::new(Duration::from_secs(2), Some(&stop));
        let result = request.run("stopping", || {
            stop.store(true, Ordering::Release);
            Ok(operation)
        });
        assert_eq!(result.unwrap_err().code(), HRESULT(0x800704c7u32 as i32));
        assert!(canceled.load(Ordering::Acquire));
        assert!(closed.load(Ordering::Acquire));
        assert!(request
            .run::<u32>("stopped", || panic!("must not initiate"))
            .is_err());
    }

    #[test]
    fn consecutive_operations_share_the_same_deadline() {
        let request = BluetoothRequest::new(Duration::from_millis(30), None);
        request
            .run("first", || Ok(IAsyncOperation::ready(Ok(1u32))))
            .unwrap();
        thread::sleep(Duration::from_millis(40));
        let result = request.run::<u32>("expired", || panic!("must not initiate"));
        assert_eq!(result.unwrap_err().code(), HRESULT(0x800705b4u32 as i32));
    }

    #[test]
    fn canceled_request_does_not_wait_for_another_call_to_release_the_guard() {
        let stop = AtomicBool::new(true);
        let request = BluetoothRequest::new(Duration::from_secs(1), Some(&stop));
        let _guard = bluetooth_calls_shard(request.shard).lock().unwrap();
        let result =
            request.run::<u32>("canceled before initiation", || panic!("must not initiate"));
        assert_eq!(result.unwrap_err().code(), HRESULT(0x800704c7u32 as i32));
    }

    #[test]
    fn errored_operation_prefers_async_error_code_and_closes_operation() {
        let closed = Arc::new(AtomicBool::new(false));
        let expected = HRESULT(0x80070490u32 as i32); // ERROR_NOT_FOUND
        let operation: IAsyncOperation<u32> = ErroredOperation {
            error_code: expected,
            closed: closed.clone(),
        }
        .into();
        let request = BluetoothRequest::new(Duration::from_secs(1), None);
        let err = request.run("errored", || Ok(operation)).unwrap_err();
        assert_eq!(err.code(), expected);
        assert!(closed.load(Ordering::Acquire));
    }

    #[test]
    fn different_bluetooth_addresses_use_independent_shards() {
        let addr_a = 0x1122_3344_5566u64;
        let addr_b = 0x1122_3344_5567u64;
        assert_ne!(address_shard(addr_a), address_shard(addr_b));
        let _guard_a = bluetooth_calls_shard(address_shard(addr_a)).lock().unwrap();
        let request_b = BluetoothRequest::for_address(addr_b, Duration::from_secs(1), None);
        let value = request_b
            .run("independent device", || {
                Ok(IAsyncOperation::ready(Ok(7u32)))
            })
            .unwrap();
        assert_eq!(value, 7);
    }

    #[test]
    fn mta_initialization_retries_after_failure_and_caches_only_success() {
        let ready = AtomicBool::new(false);
        let lock = Mutex::new(());
        let mut attempts = 0usize;

        let first = ensure_mta_once(&ready, &lock, || {
            attempts += 1;
            Err(Error::from_hresult(HRESULT(0x80004005u32 as i32)))
        });
        assert!(first.is_err());
        assert!(!ready.load(Ordering::Acquire));

        let second = ensure_mta_once(&ready, &lock, || {
            attempts += 1;
            Ok(())
        });
        assert!(second.is_ok());
        assert!(ready.load(Ordering::Acquire));

        let third = ensure_mta_once(&ready, &lock, || {
            attempts += 1;
            Ok(())
        });
        assert!(third.is_ok());
        assert_eq!(attempts, 2);
    }
}
