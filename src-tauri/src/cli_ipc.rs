//! File-backed request/response bridge for the external Axonkey CLI.
//!
//! Mappings currently live in the WebView's localStorage, so the CLI hands
//! requests to the running application instead of writing browser storage.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

pub const REQUEST_FLAG: &str = "--cli-request";
pub const REQUEST_EVENT: &str = "axonkey-cli-request";
pub const CLI_PROTOCOL: &str = "axonkey.cli/v1";
const ROOT_DIR: &str = "cli";
const REQUESTS_DIR: &str = "requests";
const PROCESSING_DIR: &str = "processing";
const RESPONSES_DIR: &str = "responses";
const MAX_CLI_REQUEST_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliRequest {
    pub protocol: String,
    pub id: String,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliError {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliResponse {
    pub protocol: String,
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<CliError>,
}

fn root_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(path) = std::env::var_os("AXONKEY_CONFIG_DIR") {
        return Ok(PathBuf::from(path).join(ROOT_DIR));
    }
    app.path()
        .app_config_dir()
        .map(|path| path.join(ROOT_DIR))
        .map_err(|error| format!("Cannot resolve CLI data directory: {error}"))
}

#[cfg(unix)]
fn set_dir_permissions_0700(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
}

#[cfg(not(unix))]
fn set_dir_permissions_0700(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

fn ensure_dirs_at(root: &Path) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let requests = root.join(REQUESTS_DIR);
    let processing = root.join(PROCESSING_DIR);
    let responses = root.join(RESPONSES_DIR);
    fs::create_dir_all(root)
        .map_err(|error| format!("Cannot create CLI data directory: {error}"))?;
    let _ = set_dir_permissions_0700(root);
    for directory in [&requests, &processing, &responses] {
        fs::create_dir_all(directory)
            .map_err(|error| format!("Cannot create CLI data directory: {error}"))?;
        let _ = set_dir_permissions_0700(directory);
    }
    Ok((requests, processing, responses))
}

fn ensure_dirs(app: &AppHandle) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let root = root_dir(app)?;
    ensure_dirs_at(&root)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && !id.starts_with('.')
        && !id.ends_with('.')
        && !id.contains("..")
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn json_path(directory: &Path, id: &str) -> PathBuf {
    directory.join(format!("{id}.json"))
}

pub fn initialize(app: &AppHandle) -> Result<(), String> {
    let _ = ensure_dirs(app)?;
    Ok(())
}

pub fn notify_request(app: &AppHandle) {
    let _ = app.emit_to("main", REQUEST_EVENT, ());
}

fn write_atomic_private(path: &Path, content: &[u8]) -> Result<(), String> {
    let file_name = path
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or("response");
    let temporary = path.with_file_name(format!(
        ".{file_name}.{}.{}.tmp",
        std::process::id(),
        Uuid::new_v4()
    ));
    let write_res = (|| -> std::io::Result<()> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&temporary)?;
        file.write_all(content)?;
        file.sync_all()?;
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&temporary, fs::Permissions::from_mode(0o600))?;
        }
        Ok(())
    })();
    if let Err(error) = write_res {
        let _ = fs::remove_file(&temporary);
        return Err(format!("Cannot write CLI response: {error}"));
    }
    if let Err(error) = fs::rename(&temporary, path) {
        let _ = fs::remove_file(&temporary);
        return Err(format!("Cannot publish CLI response: {error}"));
    }
    Ok(())
}

fn write_response_at(root: &Path, response: CliResponse) -> Result<(), String> {
    if !valid_id(&response.id) || response.protocol != CLI_PROTOCOL {
        return Err("Invalid CLI response".into());
    }
    let (_, processing, responses) = ensure_dirs_at(root)?;
    let destination = json_path(&responses, &response.id);
    let content = serde_json::to_vec(&response)
        .map_err(|error| format!("Cannot encode CLI response: {error}"))?;
    write_atomic_private(&destination, &content)?;
    let _ = fs::remove_file(json_path(&processing, &response.id));
    Ok(())
}

fn write_response_blocking(app: &AppHandle, response: CliResponse) -> Result<(), String> {
    let root = root_dir(app)?;
    write_response_at(&root, response)
}

fn read_regular_request_bounded(path: &Path) -> Result<String, String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|error| format!("Cannot inspect CLI request: {error}"))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("CLI request must be a regular file".into());
    }
    if meta.len() > MAX_CLI_REQUEST_BYTES {
        return Err(format!(
            "CLI request exceeds maximum size of {MAX_CLI_REQUEST_BYTES} bytes"
        ));
    }
    let file = fs::File::open(path).map_err(|error| format!("Cannot open CLI request: {error}"))?;
    let mut buf = Vec::with_capacity(meta.len().min(MAX_CLI_REQUEST_BYTES) as usize);
    file.take(MAX_CLI_REQUEST_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|error| format!("Cannot read CLI request: {error}"))?;
    if buf.len() as u64 > MAX_CLI_REQUEST_BYTES {
        return Err(format!(
            "CLI request exceeds maximum size of {MAX_CLI_REQUEST_BYTES} bytes"
        ));
    }
    String::from_utf8(buf).map_err(|error| format!("CLI request is not valid UTF-8: {error}"))
}

fn poll_requests_at(root: &Path) -> Result<Vec<CliRequest>, String> {
    let requests = root.join(REQUESTS_DIR);
    if !requests.exists() {
        return Ok(Vec::new());
    }
    let processing = root.join(PROCESSING_DIR);
    let mut entries = fs::read_dir(&requests)
        .map_err(|error| format!("Cannot read CLI request directory: {error}"))?
        .filter_map(Result::ok)
        .filter(|entry| entry.path().extension().and_then(|value| value.to_str()) == Some("json"))
        .collect::<Vec<_>>();
    if entries.is_empty() {
        return Ok(Vec::new());
    }
    fs::create_dir_all(&processing)
        .map_err(|error| format!("Cannot create CLI data directory: {error}"))?;
    let _ = set_dir_permissions_0700(&processing);
    entries.sort_by_key(|entry| entry.file_name());

    let mut result = Vec::new();
    for entry in entries {
        let source = entry.path();
        let Some(id) = source.file_stem().and_then(|value| value.to_str()) else {
            continue;
        };
        if !valid_id(id) {
            continue;
        }
        // Reject symlinks and non-regular files BEFORE renaming or opening.
        let Ok(source_meta) = fs::symlink_metadata(&source) else {
            continue;
        };
        if source_meta.file_type().is_symlink() || !source_meta.is_file() {
            log::warn!(
                target: "axonkey::cli_ipc",
                "Rejected non-regular or symlink CLI request file: {id}"
            );
            continue;
        }
        let claimed = json_path(&processing, id);
        if fs::rename(&source, &claimed).is_err() {
            continue;
        }
        let parsed = read_regular_request_bounded(&claimed).and_then(|text| {
            serde_json::from_str::<CliRequest>(&text)
                .map_err(|error| format!("Cannot decode CLI request: {error}"))
        });
        match parsed {
            Ok(request) if request.id == id && request.protocol == CLI_PROTOCOL => {
                result.push(request)
            }
            invalid => {
                let message = match invalid {
                    Ok(_) => "CLI request ID or protocol does not match".to_string(),
                    Err(error) => error,
                };
                write_response_at(
                    root,
                    CliResponse {
                        protocol: CLI_PROTOCOL.into(),
                        id: id.into(),
                        ok: false,
                        result: None,
                        error: Some(CliError {
                            code: "invalid_arguments".into(),
                            message,
                        }),
                    },
                )?;
            }
        }
    }
    Ok(result)
}

fn poll_requests_blocking(app: &AppHandle) -> Result<Vec<CliRequest>, String> {
    let root = root_dir(app)?;
    poll_requests_at(&root)
}

/// Atomically claims pending requests so a slow frontend cannot process one twice.
#[tauri::command]
pub async fn cli_poll_requests(app: AppHandle) -> Result<Vec<CliRequest>, String> {
    tauri::async_runtime::spawn_blocking(move || poll_requests_blocking(&app))
        .await
        .map_err(|error| format!("CLI request poll task failed: {error}"))?
}

#[tauri::command]
pub async fn cli_write_response(app: AppHandle, response: CliResponse) -> Result<(), String> {
    let recycle_app = app.clone();
    let result =
        tauri::async_runtime::spawn_blocking(move || write_response_blocking(&app, response))
            .await
            .map_err(|error| format!("CLI response write task failed: {error}"))?;
    crate::schedule_cli_window_recycle(&recycle_app);
    result
}

#[tauri::command]
pub fn cli_executable_path() -> Result<String, String> {
    let executable =
        std::env::current_exe().map_err(|error| format!("Cannot locate Axonkey: {error}"))?;
    let cli = cli_executable_for(&executable)
        .ok_or_else(|| format!("Cannot resolve CLI path from {}", executable.display()))?;
    Ok(cli.to_string_lossy().into_owned())
}

fn cli_executable_for(app_executable: &Path) -> Option<PathBuf> {
    let binary = format!("axonkey-cli{}", std::env::consts::EXE_SUFFIX);
    let candidate = app_executable.parent()?.join(binary);
    match candidate.to_str() {
        Some(text) => Some(PathBuf::from(strip_windows_verbatim_prefix(text))),
        None => Some(candidate),
    }
}

fn strip_windows_verbatim_prefix(path: &str) -> &str {
    if let Some(rest) = path.strip_prefix(r"\\?\") {
        if !rest.starts_with(r"UNC\") && rest.as_bytes().get(1) == Some(&b':') {
            return rest;
        }
    }
    path
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn request_ids_are_safe_filenames() {
        assert!(valid_id("request-2026-01"));
        assert!(valid_id("req.1_a-b"));
        assert!(!valid_id("."));
        assert!(!valid_id(".."));
        assert!(!valid_id(".hidden"));
        assert!(!valid_id("trailing."));
        assert!(!valid_id("a..b"));
        assert!(!valid_id("../request"));
        assert!(!valid_id(r"..\request"));
        assert!(!valid_id("request/child"));
        assert!(!valid_id(r"request\child"));
        assert!(!valid_id(""));
        assert!(!valid_id(&"a".repeat(129)));
    }

    #[test]
    fn claims_valid_requests_writes_responses_and_rejects_oversized_or_malformed() {
        let root = std::env::temp_dir().join(format!("axonkey-cli-ipc-test-{}", Uuid::new_v4()));
        let (requests, processing, responses) = ensure_dirs_at(&root).unwrap();

        // 1. Valid request is claimed atomically and cleaned up after writing response.
        let valid_req = CliRequest {
            protocol: CLI_PROTOCOL.into(),
            id: "req-valid-1".into(),
            method: "ping".into(),
            params: serde_json::json!({"ok": true}),
        };
        fs::write(
            json_path(&requests, &valid_req.id),
            serde_json::to_vec(&valid_req).unwrap(),
        )
        .unwrap();

        let claimed = poll_requests_at(&root).unwrap();
        assert_eq!(claimed.len(), 1);
        assert_eq!(claimed[0].id, "req-valid-1");
        assert!(!json_path(&requests, "req-valid-1").exists());
        assert!(json_path(&processing, "req-valid-1").exists());

        // Second poll must not double-claim.
        assert!(poll_requests_at(&root).unwrap().is_empty());

        write_response_at(
            &root,
            CliResponse {
                protocol: CLI_PROTOCOL.into(),
                id: "req-valid-1".into(),
                ok: true,
                result: Some(serde_json::json!({"pong": true})),
                error: None,
            },
        )
        .unwrap();
        assert!(!json_path(&processing, "req-valid-1").exists());
        let saved: CliResponse =
            serde_json::from_slice(&fs::read(json_path(&responses, "req-valid-1")).unwrap())
                .unwrap();
        assert!(saved.ok);

        // 2. Oversized request (> 1 MiB) is rejected with an error response and removed from processing.
        let huge = vec![b' '; (MAX_CLI_REQUEST_BYTES as usize) + 64];
        fs::write(json_path(&requests, "req-huge"), &huge).unwrap();
        let polled_huge = poll_requests_at(&root).unwrap();
        assert!(polled_huge.is_empty());
        assert!(!json_path(&processing, "req-huge").exists());
        let err_resp: CliResponse =
            serde_json::from_slice(&fs::read(json_path(&responses, "req-huge")).unwrap()).unwrap();
        assert!(!err_resp.ok);
        assert_eq!(
            err_resp.error.as_ref().map(|e| e.code.as_str()),
            Some("invalid_arguments")
        );

        // 3. Invalid ID / protocol in write_response_at is rejected.
        assert!(write_response_at(
            &root,
            CliResponse {
                protocol: CLI_PROTOCOL.into(),
                id: "..".into(),
                ok: true,
                result: None,
                error: None,
            }
        )
        .is_err());

        // 4. Symlink request file is ignored without moving or reading the target.
        let secret = root.join("outside-secret.json");
        fs::write(
            &secret,
            serde_json::to_vec(&CliRequest {
                protocol: CLI_PROTOCOL.into(),
                id: "req-symlink".into(),
                method: "ping".into(),
                params: Value::Null,
            })
            .unwrap(),
        )
        .unwrap();
        let link_path = json_path(&requests, "req-symlink");
        #[cfg(unix)]
        let symlink_created = std::os::unix::fs::symlink(&secret, &link_path).is_ok();
        #[cfg(windows)]
        let symlink_created = std::os::windows::fs::symlink_file(&secret, &link_path).is_ok();
        if symlink_created {
            let polled_link = poll_requests_at(&root).unwrap();
            assert!(polled_link.is_empty());
            assert!(secret.exists());
            assert!(!json_path(&processing, "req-symlink").exists());
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolves_sibling_cli_executable_and_strips_verbatim_drive_prefix() {
        let app_dir = std::env::temp_dir().join("axonkey-cli-path-test");
        let app_exe = app_dir.join(format!("axonkey{}", std::env::consts::EXE_SUFFIX));
        let expected = app_dir.join(format!("axonkey-cli{}", std::env::consts::EXE_SUFFIX));
        assert_eq!(cli_executable_for(&app_exe), Some(expected));
        assert_eq!(cli_executable_for(Path::new("")), None);

        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\E:\Tools\Axonkey\axonkey-cli.exe"),
            r"E:\Tools\Axonkey\axonkey-cli.exe"
        );
        assert_eq!(
            strip_windows_verbatim_prefix(r"\\?\UNC\server\share\axonkey-cli.exe"),
            r"\\?\UNC\server\share\axonkey-cli.exe"
        );
    }
}
