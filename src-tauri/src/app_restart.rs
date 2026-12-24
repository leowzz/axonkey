#[cfg(any(target_os = "macos", test))]
use std::ffi::OsStr;
#[cfg(any(target_os = "macos", test))]
use std::path::{Path, PathBuf};

#[cfg(target_os = "macos")]
const MACOS_RELAUNCH_AFTER_EXIT_SCRIPT: &str = r#"
pid="$1"
opener="$2"
bundle="$3"
i=0
while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 200 ]; do
  sleep 0.05
  i=$((i + 1))
done
sleep 0.2
exec "$opener" "$bundle"
"#;

pub async fn restart_after_shutdown(
    shutdown: impl FnOnce() + Send + 'static,
    restart: impl FnOnce() + Send + 'static,
) -> Result<(), String> {
    // The device worker synchronously queries macOS audio on the main thread.
    // Join it before requesting exit, while that thread still processes tasks.
    tauri::async_runtime::spawn_blocking(move || {
        shutdown();
        restart();
    })
    .await
    .map_err(|error| format!("无法关闭设备服务并重启：{error}"))
}

pub fn trigger_restart(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    {
        use tauri::Manager;

        if let Ok(executable) = tauri::process::current_binary(&app.env()) {
            if let Some(bundle) = macos_app_bundle_for_executable(&executable) {
                match spawn_macos_relaunch_after_exit(
                    std::process::id(),
                    Path::new("/usr/bin/open"),
                    &bundle,
                ) {
                    Ok(()) => {
                        app.exit(0);
                        return;
                    }
                    Err(error) => {
                        log::warn!(
                            target: "axonkey::runtime",
                            "Failed to schedule deferred macOS relaunch, falling back to Tauri restart: {error}"
                        );
                    }
                }
            }
        }
    }

    app.request_restart();
}

#[cfg(any(target_os = "macos", test))]
fn macos_app_bundle_for_executable(executable: &Path) -> Option<PathBuf> {
    let macos_dir = executable.parent()?;
    if macos_dir.file_name() != Some(OsStr::new("MacOS")) {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name() != Some(OsStr::new("Contents")) {
        return None;
    }
    let bundle = contents_dir.parent()?;
    if bundle.extension() != Some(OsStr::new("app")) {
        return None;
    }
    Some(bundle.to_path_buf())
}

/// Wait for the current macOS process to exit before invoking `open <bundle>` without `-n`.
/// Tauri's built-in `request_restart` runs `open -n` synchronously while the old process still
/// occupies the pinned Dock tile, causing macOS Dock to spawn a duplicate icon in recent-apps.
#[cfg(target_os = "macos")]
fn spawn_macos_relaunch_after_exit(pid: u32, opener: &Path, bundle: &Path) -> std::io::Result<()> {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    Command::new("/bin/sh")
        .arg("-c")
        .arg(MACOS_RELAUNCH_AFTER_EXIT_SCRIPT)
        .arg("axonkey-relaunch")
        .arg(pid.to_string())
        .arg(opener)
        .arg(bundle)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{macos_app_bundle_for_executable, restart_after_shutdown};
    use std::{
        future::Future,
        path::{Path, PathBuf},
        sync::mpsc,
        task::{Context, Poll, Waker},
        thread,
        time::Duration,
    };

    #[test]
    fn resolves_macos_app_bundle_only_from_contents_macos_executable() {
        assert_eq!(
            macos_app_bundle_for_executable(Path::new(
                "/Applications/Axonkey.app/Contents/MacOS/axonkey"
            )),
            Some(PathBuf::from("/Applications/Axonkey.app"))
        );
        assert_eq!(
            macos_app_bundle_for_executable(Path::new(
                "/Applications/Axonkey Beta.app/Contents/MacOS/axonkey"
            )),
            Some(PathBuf::from("/Applications/Axonkey Beta.app"))
        );
        assert_eq!(
            macos_app_bundle_for_executable(Path::new("/tmp/target/debug/axonkey")),
            None
        );
        assert_eq!(
            macos_app_bundle_for_executable(Path::new("/tmp/Axonkey.app/axonkey")),
            None
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_relaunch_waits_for_pid_exit_and_invokes_opener_without_new_instance_flag() {
        use std::os::unix::fs::PermissionsExt;
        use std::process::Command;
        use std::time::{Instant, SystemTime, UNIX_EPOCH};

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temp_dir = std::env::temp_dir().join(format!("axonkey-relaunch-test-{unique}"));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let marker = temp_dir.join("opened-args.txt");
        let opener = temp_dir.join("mock-open.sh");
        let bundle = temp_dir.join("Axonkey Test.app");

        std::fs::write(
            &opener,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{}'\n",
                marker.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&opener, std::fs::Permissions::from_mode(0o755)).unwrap();

        let mut dummy = Command::new("/bin/sleep").arg("0.25").spawn().unwrap();
        let dummy_pid = dummy.id();

        super::spawn_macos_relaunch_after_exit(dummy_pid, &opener, &bundle).unwrap();

        // Must not invoke opener while the target process is still alive.
        thread::sleep(Duration::from_millis(100));
        assert!(!marker.exists(), "opener ran before target PID exited");

        assert!(dummy.wait().unwrap().success());

        let deadline = Instant::now() + Duration::from_secs(3);
        while !marker.exists() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(25));
        }

        let recorded = std::fs::read_to_string(&marker).expect("opener should run after PID exits");
        let args: Vec<&str> = recorded.lines().collect();
        assert_eq!(args, vec![bundle.to_str().unwrap()]);

        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn restart_keeps_the_calling_thread_free_until_device_shutdown_finishes() {
        let main_thread = thread::current().id();
        let (request, requests) = mpsc::channel();
        let (reply, replies) = mpsc::channel();
        let (restart, restarted) = mpsc::channel();
        let mut task = Box::pin(restart_after_shutdown(
            move || {
                assert_ne!(thread::current().id(), main_thread);
                request.send(()).unwrap();
                replies.recv_timeout(Duration::from_secs(2)).unwrap();
            },
            move || restart.send(()).unwrap(),
        ));

        let mut context = Context::from_waker(Waker::noop());
        assert!(matches!(task.as_mut().poll(&mut context), Poll::Pending));
        requests.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(restarted.try_recv().is_err());
        // Service the native worker's main-thread request before it can exit.
        reply.send(()).unwrap();
        tauri::async_runtime::block_on(task).unwrap();
        restarted.recv_timeout(Duration::from_secs(2)).unwrap();
    }

    #[test]
    fn shutdown_failure_does_not_restart_the_app() {
        let (restart, restarted) = mpsc::channel();
        let result = tauri::async_runtime::block_on(restart_after_shutdown(
            || panic!("shutdown failed"),
            move || restart.send(()).unwrap(),
        ));
        assert!(result.is_err());
        assert!(restarted.try_recv().is_err());
    }
}
