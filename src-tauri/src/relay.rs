use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::Manager;
use uuid::Uuid;

const MANAGED_REFRESH_TOKEN_PLACEHOLDER: &str = "__axonkey_rust_managed__";
static MANAGED_REFRESH_TOKEN: OnceLock<Mutex<Option<String>>> = OnceLock::new();

fn token_cache() -> &'static Mutex<Option<String>> {
    MANAGED_REFRESH_TOKEN.get_or_init(|| Mutex::new(None))
}

fn cache_get(cache: &Mutex<Option<String>>) -> Option<String> {
    cache.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

fn cache_set(cache: &Mutex<Option<String>>, token: Option<String>) {
    *cache.lock().unwrap_or_else(|e| e.into_inner()) = token;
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

fn write_atomic_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
        let _ = set_dir_permissions_0700(parent);
    }
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("relay-session");
    let tmp_name = format!(".{file_name}.{}.{}.tmp", std::process::id(), Uuid::new_v4());
    let temporary = path.with_file_name(tmp_name);

    let write_res = (|| -> std::io::Result<()> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&temporary)?;
        file.write_all(bytes)?;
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
        return Err(error);
    }
    if let Err(error) = fs::rename(&temporary, path) {
        let _ = fs::remove_file(&temporary);
        return Err(error);
    }
    Ok(())
}

#[cfg(windows)]
mod dpapi {
    use base64::Engine;
    use std::ffi::c_void;
    use std::ptr;

    const DPAPI_PREFIX: &str = "AXONKEY_DPAPI_V1:";
    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

    #[repr(C)]
    struct CryptDataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    unsafe extern "system" {
        fn CryptProtectData(
            p_data_in: *const CryptDataBlob,
            sz_data_descr: *const u16,
            p_optional_entropy: *const CryptDataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *const c_void,
            dw_flags: u32,
            p_data_out: *mut CryptDataBlob,
        ) -> i32;
        fn CryptUnprotectData(
            p_data_in: *const CryptDataBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *const CryptDataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *const c_void,
            dw_flags: u32,
            p_data_out: *mut CryptDataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    struct LocalAllocGuard(*mut u8);
    impl Drop for LocalAllocGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    LocalFree(self.0.cast::<c_void>());
                }
            }
        }
    }

    pub fn protect(plaintext: &[u8]) -> Result<Vec<u8>, String> {
        let cb_data =
            u32::try_from(plaintext.len()).map_err(|_| "凭据内容超出加密限制".to_owned())?;
        let in_blob = CryptDataBlob {
            cb_data,
            pb_data: plaintext.as_ptr() as *mut u8,
        };
        let mut out_blob = CryptDataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &in_blob,
                ptr::null(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pb_data.is_null() {
            return Err("无法使用系统凭据加密保护登录信息".into());
        }
        let _guard = LocalAllocGuard(out_blob.pb_data);
        let cipher =
            unsafe { std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize) };
        let encoded = base64::engine::general_purpose::STANDARD.encode(cipher);
        Ok(format!("{DPAPI_PREFIX}{encoded}").into_bytes())
    }

    /// Returns `(plaintext_bytes, was_encrypted)`. Legacy plaintext payloads are accepted for migration.
    pub fn unprotect_or_legacy(raw: &[u8]) -> Result<(Vec<u8>, bool), String> {
        let Ok(text) = std::str::from_utf8(raw) else {
            return Err("登录凭据无法读取，请重新登录".into());
        };
        let Some(b64) = text.trim().strip_prefix(DPAPI_PREFIX) else {
            return Ok((raw.to_vec(), false));
        };
        let cipher = base64::engine::general_purpose::STANDARD
            .decode(b64.trim())
            .map_err(|_| "登录凭据无法读取，请重新登录".to_owned())?;
        let cb_data =
            u32::try_from(cipher.len()).map_err(|_| "登录凭据无法读取，请重新登录".to_owned())?;
        let in_blob = CryptDataBlob {
            cb_data,
            pb_data: cipher.as_ptr() as *mut u8,
        };
        let mut out_blob = CryptDataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &in_blob,
                ptr::null_mut(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pb_data.is_null() {
            return Err("登录凭据无法读取，请重新登录".into());
        }
        let _guard = LocalAllocGuard(out_blob.pb_data);
        let plain =
            unsafe { std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize) }
                .to_vec();
        Ok((plain, true))
    }
}

#[tauri::command]
pub(crate) fn load_relay_session(app: tauri::AppHandle) -> Result<Option<Value>, String> {
    let directory = app
        .path()
        .app_data_dir()
        .map_err(|_| "无法读取软件数据目录")?;
    load_session_for_webview(&directory.join("relay-session.json"), token_cache())
        .inspect_err(|error| log::error!(target: "axonkey::relay", "session.load failed: {error}"))
}

#[tauri::command]
pub(crate) fn save_relay_session(
    app: tauri::AppHandle,
    session: Option<Value>,
) -> Result<(), String> {
    let directory = app
        .path()
        .app_data_dir()
        .map_err(|_| "无法读取软件数据目录")?;
    fs::create_dir_all(&directory).map_err(|error| {
        log::error!(target: "axonkey::relay", "session.directory failed kind={:?}", error.kind());
        "无法创建软件数据目录"
    })?;
    let _ = set_dir_permissions_0700(&directory);
    save_session_from_webview(
        &directory.join("relay-session.json"),
        token_cache(),
        session,
    )
    .inspect_err(|error| log::error!(target: "axonkey::relay", "session.save failed: {error}"))
}

fn read_session(path: &Path) -> Result<Option<Value>, String> {
    let raw = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("无法读取登录凭据文件；本地功能不受影响".into()),
    };
    #[cfg(windows)]
    let (plain_bytes, was_encrypted) = dpapi::unprotect_or_legacy(&raw)?;
    #[cfg(not(windows))]
    let (plain_bytes, was_encrypted) = (raw, true);

    let parsed: Value = serde_json::from_slice(&plain_bytes)
        .map_err(|_| "登录凭据无法读取，请重新登录".to_owned())?;

    if !was_encrypted {
        // Smoothly migrate legacy plaintext credential file to DPAPI-protected storage.
        if let Err(error) = write_session(path, Some(parsed.clone())) {
            log::warn!(
                target: "axonkey::relay",
                "session.migrate_dpapi failed: {error}"
            );
        }
    }
    Ok(Some(parsed))
}

fn write_session(path: &Path, session: Option<Value>) -> Result<(), String> {
    match session {
        Some(session) => {
            let serialized = session.to_string().into_bytes();
            #[cfg(windows)]
            let payload = dpapi::protect(&serialized)?;
            #[cfg(not(windows))]
            let payload = serialized;
            write_atomic_private(path, &payload).map_err(|_| "无法保存登录凭据文件".into())
        }
        None => match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err("无法清除登录凭据文件，请重试退出登录".into()),
        },
    }
}

fn extract_real_refresh_token(value: &Value) -> Option<String> {
    value
        .get("refresh_token")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty() && *token != MANAGED_REFRESH_TOKEN_PLACEHOLDER)
        .map(str::to_owned)
}

fn redact_refresh_token(value: &mut Value) {
    if let Some(obj) = value.as_object_mut() {
        if obj
            .get("refresh_token")
            .and_then(Value::as_str)
            .is_some_and(|token| !token.is_empty())
        {
            obj.insert(
                "refresh_token".into(),
                Value::String(MANAGED_REFRESH_TOKEN_PLACEHOLDER.into()),
            );
        }
    }
}

fn resolve_managed_refresh_token(
    session_path: &Path,
    cache: &Mutex<Option<String>>,
) -> Option<String> {
    if let Some(token) = cache_get(cache) {
        if !token.is_empty() && token != MANAGED_REFRESH_TOKEN_PLACEHOLDER {
            return Some(token);
        }
    }
    if let Ok(Some(disk_session)) = read_session(session_path) {
        if let Some(token) = extract_real_refresh_token(&disk_session) {
            cache_set(cache, Some(token.clone()));
            return Some(token);
        }
    }
    None
}

fn load_session_for_webview(
    path: &Path,
    cache: &Mutex<Option<String>>,
) -> Result<Option<Value>, String> {
    let Some(mut session) = read_session(path)? else {
        cache_set(cache, None);
        return Ok(None);
    };
    if let Some(real_token) = extract_real_refresh_token(&session) {
        cache_set(cache, Some(real_token));
        redact_refresh_token(&mut session);
    }
    Ok(Some(session))
}

fn save_session_from_webview(
    path: &Path,
    cache: &Mutex<Option<String>>,
    session: Option<Value>,
) -> Result<(), String> {
    let Some(mut value) = session else {
        cache_set(cache, None);
        return write_session(path, None);
    };
    if let Some(obj) = value.as_object_mut() {
        if let Some(token_str) = obj.get("refresh_token").and_then(Value::as_str) {
            if token_str == MANAGED_REFRESH_TOKEN_PLACEHOLDER {
                let real = resolve_managed_refresh_token(path, cache)
                    .ok_or_else(|| "登录凭据已失效，请重新登录".to_owned())?;
                obj.insert("refresh_token".into(), Value::String(real));
            } else if !token_str.is_empty() {
                cache_set(cache, Some(token_str.to_owned()));
            }
        }
    }
    write_session(path, Some(value))
}

fn prepare_relay_request_body(
    method: &str,
    path: &str,
    mut body: Option<Value>,
    session_path: &Path,
    cache: &Mutex<Option<String>>,
) -> Result<Option<Value>, String> {
    if method == "POST" && path == "/auth/refresh" {
        if let Some(obj) = body.as_mut().and_then(Value::as_object_mut) {
            if obj.get("refresh_token").and_then(Value::as_str)
                == Some(MANAGED_REFRESH_TOKEN_PLACEHOLDER)
            {
                let real = resolve_managed_refresh_token(session_path, cache)
                    .ok_or_else(|| "登录凭据已失效，请重新登录".to_owned())?;
                obj.insert("refresh_token".into(), Value::String(real));
            }
        }
    }
    Ok(body)
}

fn process_relay_response_body(
    method: &str,
    path: &str,
    status: u16,
    body: &mut Value,
    session_path: &Path,
    cache: &Mutex<Option<String>>,
) {
    if method == "POST" && path == "/auth/logout" {
        cache_set(cache, None);
        let _ = write_session(session_path, None);
        return;
    }
    if method == "POST"
        && matches!(path, "/auth/v2/verify" | "/auth/verify" | "/auth/refresh")
        && (200..300).contains(&status)
    {
        if let Some(real_token) = extract_real_refresh_token(body) {
            cache_set(cache, Some(real_token.clone()));
            let mut persisted = serde_json::Map::new();
            persisted.insert("refresh_token".into(), Value::String(real_token));
            if let Some(user) = body.get("user").cloned() {
                persisted.insert("user".into(), user);
            } else if let Ok(Some(existing)) = read_session(session_path) {
                if let Some(user) = existing.get("user").cloned() {
                    persisted.insert("user".into(), user);
                }
            }
            if let Err(error) = write_session(session_path, Some(Value::Object(persisted))) {
                log::warn!(
                    target: "axonkey::relay",
                    "session.persist_from_response failed: {error}"
                );
            }
            redact_refresh_token(body);
        }
    }
}

#[derive(Serialize)]
pub(crate) struct RelayResponse {
    status: u16,
    body: Value,
    etag: Option<String>,
    #[serde(rename = "requestId", skip_serializing_if = "Option::is_none")]
    request_id: Option<String>,
}

#[tauri::command]
pub(crate) async fn relay_request(
    app: tauri::AppHandle,
    method: String,
    path: String,
    body: Option<Value>,
    token: Option<String>,
    user_agent: String,
    if_match: Option<String>,
    if_none_match: Option<String>,
) -> Result<RelayResponse, String> {
    validate_request(&method, &path)?;
    let session_path = app
        .path()
        .app_data_dir()
        .map(|dir| dir.join("relay-session.json"))
        .ok();
    let body = if let Some(ref sp) = session_path {
        prepare_relay_request_body(&method, &path, body, sp, token_cache())?
    } else {
        body
    };
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(
            if path == "/v2/behavior-library/usage" {
                3
            } else {
                20
            },
        ))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(user_agent)
        .build()
        .map_err(|_| {
            log::error!(target: "axonkey::relay", "request.client failed");
            "无法初始化云端连接"
        })?;
    let mut request = client
        .request(
            method.parse().map_err(|_| "不支持的请求方法")?,
            format!("https://relay.wleo.cn/api{path}"),
        )
        .header("X-App-Id", "axonkey")
        .header("X-App-Version", app.package_info().version.to_string());
    if let Some(value) = if_match {
        request = request.header("If-Match", value);
    }
    if let Some(value) = if_none_match {
        request = request.header("If-None-Match", value);
    }
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request
        .send()
        .await
        .map_err(|error| {
            log::error!(target: "axonkey::relay", "request.send failed method={method} path={path} timeout={} connect={} request={}", error.is_timeout(), error.is_connect(), error.is_request());
            "无法连接云端，请检查网络后重试；本地功能不受影响"
        })?;
    let status = response.status().as_u16();
    let etag = response
        .headers()
        .get("ETag")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let request_id = response
        .headers()
        .get("X-Request-ID")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let mut body = if status == 204 {
        Value::Null
    } else {
        response
            .json::<Value>()
            .await
            .map_err(|error| {
                log::error!(target: "axonkey::relay", "request.decode failed method={method} path={path} status={status} request_id={request_id:?} timeout={} decode={}", error.is_timeout(), error.is_decode());
                "云端响应无法读取，请稍后重试"
            })?
    };
    if let Some(ref sp) = session_path {
        process_relay_response_body(&method, &path, status, &mut body, sp, token_cache());
    }
    Ok(RelayResponse {
        status,
        body,
        request_id,
        etag,
    })
}

fn validate_request(method: &str, path: &str) -> Result<(), String> {
    if valid_library_request(method, path) || valid_device_models_request(method, path) {
        return Ok(());
    }
    let resource_id = path
        .strip_prefix("/v2/device-configs/")
        .is_some_and(|id| !id.is_empty() && id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-'));
    let list = path
        .strip_prefix("/v2/device-configs?app_id=axonkey&view=full&limit=100&offset=")
        .is_some_and(|offset| !offset.is_empty() && offset.bytes().all(|c| c.is_ascii_digit()));
    if (method == "GET"
        && (resource_id || list || matches!(path, "/v2/app-settings/axonkey" | "/v2/me")))
        || (method == "POST" && path == "/v2/device-configs")
        || (method == "PUT" && (resource_id || path == "/v2/app-settings/axonkey"))
    {
        return Ok(());
    }
    let allowed = match method {
        "POST" => matches!(
            path,
            "/auth/code"
                | "/auth/verify"
                | "/auth/v2/code"
                | "/auth/v2/verify"
                | "/auth/refresh"
                | "/auth/logout"
                | "/auth/console-ticket"
                | "/device-configs"
        ),
        "GET" => matches!(
            path,
            "/auth/captcha" | "/device-configs?app_id=axonkey" | "/app-settings/axonkey"
        ),
        "PUT" => {
            path == "/app-settings/axonkey"
                || path.strip_prefix("/device-configs/").is_some_and(|id| {
                    !id.is_empty() && id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-')
                })
        }
        _ => false,
    };
    if allowed {
        Ok(())
    } else {
        Err("不支持的云端请求".into())
    }
}

fn valid_device_models_request(method: &str, path: &str) -> bool {
    if method != "GET" {
        return false;
    }
    let (route, _) = path.split_once('?').unwrap_or((path, ""));
    if !matches!(route, "/v2/device-models" | "/device-models") {
        return false;
    }
    let Ok(url) = reqwest::Url::parse(&format!("https://relay.wleo.cn{path}")) else {
        return false;
    };
    if url.fragment().is_some() {
        return false;
    }
    let pairs: Vec<_> = url.query_pairs().collect();
    let unique = pairs
        .iter()
        .enumerate()
        .all(|(index, (key, _))| !pairs[..index].iter().any(|(previous, _)| previous == key));
    if !unique
        || !pairs
            .iter()
            .all(|(key, _)| matches!(key.as_ref(), "app_id" | "include_svg"))
    {
        return false;
    }
    let value = |key: &str| {
        pairs
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.as_ref())
    };
    value("app_id") == Some("axonkey")
        && value("include_svg").is_none_or(|flag| matches!(flag, "0" | "1" | "true" | "false"))
}

fn valid_library_request(method: &str, path: &str) -> bool {
    let (route, _) = path.split_once('?').unwrap_or((path, ""));
    let Some(tail) = route.strip_prefix("/v2/behavior-library") else {
        return false;
    };
    let Ok(url) = reqwest::Url::parse(&format!("https://relay.wleo.cn{path}")) else {
        return false;
    };
    if url.fragment().is_some() {
        return false;
    }
    let pairs: Vec<_> = url.query_pairs().collect();
    let value = |key: &str| {
        pairs
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.as_ref())
    };
    let only = |keys: &[&str]| {
        pairs.iter().all(|(key, _)| keys.contains(&key.as_ref()))
            && pairs.iter().enumerate().all(|(index, (key, _))| {
                !pairs[..index].iter().any(|(previous, _)| previous == key)
            })
    };
    let id =
        |part: &str| !part.is_empty() && part.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-');
    match (method, tail) {
        ("GET", "") => {
            only(&["app_id", "platform", "view", "limit", "q", "cursor"])
                && value("app_id") == Some("axonkey")
                && matches!(value("platform"), Some("windows" | "macos"))
                && matches!(value("view"), Some("recommended" | "community"))
        }
        ("GET", "/mine") => {
            only(&["app_id", "limit", "offset"]) && value("app_id") == Some("axonkey")
        }
        ("GET", "/admin/items") => {
            only(&["app_id", "limit", "offset"]) && value("app_id") == Some("axonkey")
        }
        ("POST", "/admin/recommendations") => pairs.is_empty(),
        ("POST", "/submissions" | "/usage") => pairs.is_empty(),
        ("POST", _) => {
            let parts: Vec<_> = tail.trim_start_matches('/').split('/').collect();
            match parts.as_slice() {
                [item, "additions"] => id(item) && pairs.is_empty(),
                ["mine", item, "withdraw" | "unpublish"] => {
                    id(item) && only(&["app_id"]) && value("app_id") == Some("axonkey")
                }
                ["admin", "items", item, "recommendation"] => id(item) && pairs.is_empty(),
                _ => false,
            }
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn behavior_library_requests_use_the_app_routes_only() {
        for (method, path) in [
            ("GET", "/v2/me"),
            ("GET", "/v2/behavior-library/admin/items?app_id=axonkey&limit=100&offset=0"),
            ("POST", "/v2/behavior-library/admin/recommendations"),
            ("POST", "/v2/behavior-library/usage"),
            ("POST", "/v2/behavior-library/admin/items/019a-abcd/recommendation"),
            ("GET", "/v2/behavior-library?app_id=axonkey&platform=macos&view=recommended&limit=25"),
            ("GET", "/v2/behavior-library?app_id=axonkey&platform=windows&view=community&q=%E9%9F%B3%E9%87%8F&cursor=abc_123"),
            ("GET", "/v2/behavior-library/mine?app_id=axonkey&limit=100&offset=0"),
            ("POST", "/v2/behavior-library/submissions"),
            ("POST", "/v2/behavior-library/019a-abcd/additions"),
            ("POST", "/v2/behavior-library/mine/019a-abcd/withdraw?app_id=axonkey"),
            ("POST", "/v2/behavior-library/mine/019a-abcd/unpublish?app_id=axonkey"),
        ] {
            assert!(validate_request(method, path).is_ok(), "{method} {path}");
        }
        for (method, path) in [
            (
                "GET",
                "/v2/behavior-library?app_id=other&platform=macos&view=recommended",
            ),
            (
                "GET",
                "/v2/behavior-library?app_id=axonkey&app_id=other&platform=macos&view=recommended",
            ),
            (
                "GET",
                "/v2/behavior-library?app_id=axonkey&platform=macos&view=community#fragment",
            ),
            (
                "POST",
                "/v2/behavior-library/mine/../withdraw?app_id=axonkey",
            ),
            (
                "POST",
                "/v2/behavior-library/mine/019a-abcd/review?app_id=axonkey",
            ),
            ("GET", "/console/behavior-library/items?app_id=axonkey"),
            ("GET", "/v2/behavior-library/admin/items?app_id=other"),
            ("POST", "/v2/behavior-library/admin/items/019a-abcd/review"),
            ("DELETE", "/v2/behavior-library/019a-abcd"),
        ] {
            assert!(validate_request(method, path).is_err(), "{method} {path}");
        }
    }

    #[test]
    fn console_launch_accepts_only_url_safe_tickets() {
        let ticket = "a".repeat(43);
        assert_eq!(
            console_url(&ticket).unwrap(),
            format!("https://relay.wleo.cn/#console-ticket={ticket}")
        );
        for invalid in [
            "".to_owned(),
            "a".repeat(42),
            format!("{}&", "a".repeat(42)),
            "https://other.invalid".to_owned(),
        ] {
            assert!(console_url(&invalid).is_err());
        }
        assert!(validate_request("POST", "/auth/console-ticket").is_ok());
    }

    #[test]
    fn persists_refresh_retries_replaces_credentials_and_removes_on_logout() {
        let directory =
            std::env::temp_dir().join(format!("axonkey-relay-test-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("relay-session.json");
        write_session(&path, None).unwrap();
        assert_eq!(read_session(&path).unwrap(), None);
        let pending =
            serde_json::json!({"refresh_token": "test-only-old", "requestId": "retry-id"});
        write_session(&path, Some(pending.clone())).unwrap();
        assert_eq!(read_session(&path).unwrap(), Some(pending));
        let rotated = serde_json::json!({"refresh_token": "test-only-new"});
        write_session(&path, Some(rotated.clone())).unwrap();
        assert_eq!(read_session(&path).unwrap(), Some(rotated));
        assert!(!path.with_extension("tmp").exists());
        write_session(&path, None).unwrap();
        assert_eq!(read_session(&path).unwrap(), None);
        fs::remove_dir(&directory).unwrap();
    }

    #[test]
    fn supports_v2_etag_resources_and_bounded_pagination_routes() {
        for (method, path) in [
            ("GET", "/v2/device-models?app_id=axonkey"),
            ("GET", "/v2/device-models?app_id=axonkey&include_svg=1"),
            ("GET", "/v2/device-models?include_svg=0&app_id=axonkey"),
            ("GET", "/device-models?app_id=axonkey"),
            (
                "GET",
                "/v2/device-configs?app_id=axonkey&view=full&limit=100&offset=100",
            ),
            ("GET", "/v2/device-configs/019a-abcd"),
            ("POST", "/v2/device-configs"),
            ("PUT", "/v2/device-configs/019a-abcd"),
            ("PUT", "/v2/app-settings/axonkey"),
        ] {
            assert!(validate_request(method, path).is_ok(), "{method} {path}");
        }
        for path in [
            "/v2/device-configs/../me",
            "/v2/device-configs?app_id=axonkey&view=full&limit=100&offset=0&app_id=other",
            "/v2/console/device-configs",
            "/v2/device-models?app_id=other&include_svg=1",
            "/v2/device-models?app_id=axonkey&app_id=other",
            "/v2/device-models?app_id=axonkey&include_svg=evil",
            "/v2/device-models?app_id=axonkey&include_svg=1#frag",
        ] {
            assert!(validate_request("GET", path).is_err(), "GET {path}");
        }
        let response = RelayResponse {
            status: 200,
            body: Value::Null,
            request_id: None,
            etag: Some("\"opaque\"".into()),
        };
        assert_eq!(
            serde_json::to_value(response).unwrap()["etag"],
            "\"opaque\""
        );
    }

    #[test]
    fn only_supports_app_auth_and_config_routes() {
        assert!(validate_request("GET", "/auth/captcha").is_ok());
        assert!(validate_request("POST", "/auth/v2/code").is_ok());
        assert!(validate_request("POST", "/auth/v2/verify").is_ok());
        assert!(validate_request("POST", "/auth/refresh").is_ok());
        assert!(validate_request("PUT", "/device-configs/019a-abcd").is_ok());
        for path in [
            "//example.com",
            "/console/users",
            "/device-configs/../auth/logout",
            "/device-configs/a?x=1",
        ] {
            assert!(validate_request("PUT", path).is_err());
        }
    }

    #[test]
    fn managed_refresh_token_is_redacted_injected_preserved_and_migrated() {
        let dir = std::env::temp_dir().join(format!("axonkey-relay-sec-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("relay-session.json");
        let cache = Mutex::new(None);

        // Legacy plaintext file is readable and seamlessly upgraded on Windows (DPAPI).
        let legacy = serde_json::json!({
            "refresh_token": "real-legacy-token",
            "user": { "id": "u-1", "email": "a@example.com", "phone": null }
        });
        fs::write(&path, legacy.to_string()).unwrap();

        let loaded = load_session_for_webview(&path, &cache).unwrap().unwrap();
        assert_eq!(loaded["refresh_token"], MANAGED_REFRESH_TOKEN_PLACEHOLDER);
        assert_eq!(cache_get(&cache).as_deref(), Some("real-legacy-token"));

        #[cfg(windows)]
        {
            let on_disk = fs::read_to_string(&path).unwrap();
            assert!(on_disk.starts_with("AXONKEY_DPAPI_V1:"));
            assert!(!on_disk.contains("real-legacy-token"));
        }

        // Saving with placeholder preserves real token on disk while updating requestId.
        let pending = serde_json::json!({
            "refresh_token": MANAGED_REFRESH_TOKEN_PLACEHOLDER,
            "user": { "id": "u-1", "email": "a@example.com", "phone": null },
            "requestId": "req-retry-1"
        });
        save_session_from_webview(&path, &cache, Some(pending)).unwrap();
        let raw_disk = read_session(&path).unwrap().unwrap();
        assert_eq!(raw_disk["refresh_token"], "real-legacy-token");
        assert_eq!(raw_disk["requestId"], "req-retry-1");

        // Preparing /auth/refresh replaces placeholder with real refresh_token.
        let req_body = prepare_relay_request_body(
            "POST",
            "/auth/refresh",
            Some(serde_json::json!({
                "refresh_token": MANAGED_REFRESH_TOKEN_PLACEHOLDER,
                "request_id": "req-retry-1"
            })),
            &path,
            &cache,
        )
        .unwrap()
        .unwrap();
        assert_eq!(req_body["refresh_token"], "real-legacy-token");

        // Processing /auth/refresh 200 persists new token & redacts response for WebView.
        let mut resp_body = serde_json::json!({
            "access_token": "acc-2",
            "refresh_token": "real-rotated-token",
            "expires_at": 9_999_999_999u64,
            "user": { "id": "u-1", "email": "a@example.com", "phone": null }
        });
        process_relay_response_body("POST", "/auth/refresh", 200, &mut resp_body, &path, &cache);
        assert_eq!(
            resp_body["refresh_token"],
            MANAGED_REFRESH_TOKEN_PLACEHOLDER
        );
        assert_eq!(cache_get(&cache).as_deref(), Some("real-rotated-token"));
        assert_eq!(
            read_session(&path).unwrap().unwrap()["refresh_token"],
            "real-rotated-token"
        );

        // Logout clears both cache and disk file.
        let mut logout_body = Value::Null;
        process_relay_response_body("POST", "/auth/logout", 204, &mut logout_body, &path, &cache);
        assert!(cache_get(&cache).is_none());
        assert!(read_session(&path).unwrap().is_none());

        let _ = fs::remove_dir_all(&dir);
    }
}

// Only the fixed Relay origin and URL-safe ticket may reach the system browser launcher.
pub(crate) fn console_url(ticket: &str) -> Result<String, String> {
    if ticket.len() != 43
        || !ticket
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        return Err("控制台跳转凭据无效，请重试".into());
    }
    Ok(format!("https://relay.wleo.cn/#console-ticket={ticket}"))
}
