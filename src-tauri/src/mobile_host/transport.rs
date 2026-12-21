use super::protocol::{
    parse_aka1_frame, parse_akp1_frame, ClientMessage, ClientVersionHandshake, ServerMessage,
    AKA1_MAGIC, AKP1_MAGIC, DEFAULT_IDLE_DISCONNECT_MS, DEFAULT_TICK_INTERVAL_MS,
    MAX_WS_FRAME_BYTES, MOBILE_SUBPROTOCOL,
};
use super::session::{drain_voice_stream, MobileCoordinator};
use crate::input_service::mobile::MobileInputBackend;
use futures_util::{SinkExt, StreamExt};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch, Semaphore};
use tokio_rustls::TlsAcceptor;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::{HeaderValue, StatusCode};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;

const MAX_CONCURRENT_CONNECTIONS: usize = 16;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);

pub type SnapshotProvider =
    Arc<dyn Fn() -> Option<crate::input_service::managed::Snapshot> + Send + Sync>;

fn reject_ws_handshake(status: StatusCode, body: &'static str) -> ErrorResponse {
    tokio_tungstenite::tungstenite::http::Response::builder()
        .status(status)
        .body(Some(body.to_owned()))
        .unwrap_or_else(|_| ErrorResponse::new(Some(body.to_owned())))
}

/// Validates WebSocket upgrade headers against CSWSH (`Origin`) and subprotocol rules.
/// Native mobile clients do not send an `Origin` header; browser-originated cross-site upgrades
/// are rejected. If `Sec-WebSocket-Protocol` is offered, it must include `MOBILE_SUBPROTOCOL`.
fn validate_ws_handshake(req: &Request) -> Result<Option<HeaderValue>, ErrorResponse> {
    if req.headers().contains_key("Origin") {
        return Err(reject_ws_handshake(
            StatusCode::FORBIDDEN,
            "Cross-origin WebSocket connections are not allowed",
        ));
    }
    if let Some(proto_header) = req.headers().get("Sec-WebSocket-Protocol") {
        let offered = proto_header.to_str().unwrap_or("");
        let matches = offered
            .split(',')
            .any(|p| p.trim().eq_ignore_ascii_case(MOBILE_SUBPROTOCOL));
        if !matches {
            return Err(reject_ws_handshake(
                StatusCode::BAD_REQUEST,
                "Unsupported WebSocket subprotocol",
            ));
        }
        return Ok(Some(HeaderValue::from_static(MOBILE_SUBPROTOCOL)));
    }
    Ok(None)
}

pub async fn run_wss_server<B: MobileInputBackend + 'static>(
    listener: TcpListener,
    acceptor: TlsAcceptor,
    coordinator: Arc<Mutex<MobileCoordinator<B>>>,
    snapshot_provider: Arc<Mutex<Option<SnapshotProvider>>>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let conn_semaphore = Arc::new(Semaphore::new(MAX_CONCURRENT_CONNECTIONS));
    let mut tick_interval = tokio::time::interval(Duration::from_millis(DEFAULT_TICK_INTERVAL_MS));
    let mut last_fg_gen: u64 = 0;
    let mut last_synced_sig: Option<(
        String,
        u64,
        String,
        i16,
        crate::devices::cmiot_a15::recording::RecordingMode,
    )> = None;
    #[cfg(target_os = "macos")]
    let mut last_mac_audio_enabled: Option<bool> = None;
    let host_id = coordinator
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .host_id()
        .to_owned();

    loop {
        if *shutdown_rx.borrow() {
            if let Ok(mut guard) = coordinator.lock() {
                guard.revoke_active_session("host_shutdown");
            }
            super::discovery::clear_host_gate(&host_id);
            break;
        }
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    if let Ok(mut guard) = coordinator.lock() {
                        guard.revoke_active_session("host_shutdown");
                    }
                    super::discovery::clear_host_gate(&host_id);
                    break;
                }
            }
            _ = tick_interval.tick() => {
                let fg = crate::foreground::foreground_applications().await;
                let provider = snapshot_provider
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                let maybe_dev_snapshot = provider.and_then(|f| f());

                let mut parsed_sync = None;
                let mut mobile_enabled_state: Option<bool> = None;
                if let Some(ref snap) = maybe_dev_snapshot {
                    if let Some(instance) = snap
                        .store
                        .instances
                        .iter()
                        .find(|i| i.kind == "axonkeyMobile" && i.enabled)
                    {
                        mobile_enabled_state = Some(true);
                        let active_id = snap
                            .runtime
                            .get(&instance.id)
                            .and_then(|r| r.effective_profile_id.as_deref())
                            .unwrap_or(&instance.active_profile_id)
                            .to_owned();
                        let sig = (
                            instance.id.clone(),
                            snap.store.revision,
                            active_id.clone(),
                            instance.audio_gain_db,
                            instance.cmiot_a15_recording_mode,
                        );
                        if last_synced_sig.as_ref() != Some(&sig) {
                            if let Some(profile) = instance
                                .profiles
                                .iter()
                                .find(|p| p.id == active_id)
                                .or_else(|| instance.profiles.first())
                            {
                                let raw_map: std::collections::HashMap<String, serde_json::Value> =
                                    profile
                                        .behaviors
                                        .as_object()
                                        .map(|obj| {
                                            obj.iter()
                                                .map(|(k, v)| (k.clone(), v.clone()))
                                                .collect()
                                        })
                                        .unwrap_or_default();
                                let behaviors =
                                    crate::input_service::parse_tolerant_behavior_map(&raw_map);
                                parsed_sync = Some((
                                    profile.id.clone(),
                                    profile.name.clone(),
                                    instance.audio_gain_db,
                                    instance.cmiot_a15_recording_mode,
                                    profile.mobile_deck.clone(),
                                    behaviors,
                                ));
                                last_synced_sig = Some(sig);
                            }
                        }
                    } else {
                        mobile_enabled_state = Some(false);
                        last_synced_sig = None;
                    }
                }

                #[cfg(target_os = "macos")]
                let mut pending_mac_audio_toggle: Option<(
                    Arc<crate::devices::xiaomi_remote::voice::AudioService>,
                    bool,
                    i16,
                )> = None;
                if let Ok(mut guard) = coordinator.lock() {
                    if fg.generation != last_fg_gen {
                        last_fg_gen = fg.generation;
                        let (app_id, app_name) = match fg.current {
                            Some(app) => (Some(app.id), Some(app.name)),
                            None => (None, None),
                        };
                        guard.update_foreground_context(app_id, app_name);
                    }
                    if let Some((
                        profile_id,
                        profile_name,
                        gain_db,
                        voice_trigger_mode,
                        mobile_deck,
                        behaviors,
                    )) = parsed_sync
                    {
                        guard.set_voice_trigger_mode(voice_trigger_mode);
                        guard.sync_from_managed_profile(
                            Some(profile_id),
                            profile_name,
                            gain_db,
                            mobile_deck.as_ref(),
                            &behaviors,
                        );
                    }
                    if let Some(mobile_enabled) = mobile_enabled_state {
                        super::discovery::update_host_gate(
                            guard.host_id(),
                            mobile_enabled,
                            guard.active_pairing_expiry(),
                        );
                        #[cfg(target_os = "macos")]
                        {
                            let want_audio =
                                mobile_enabled || guard.active_session_info().is_some();
                            if last_mac_audio_enabled != Some(want_audio) {
                                last_mac_audio_enabled = Some(want_audio);
                                if let Some(audio) = guard.mac_audio() {
                                    pending_mac_audio_toggle =
                                        Some((audio, want_audio, guard.audio_gain_db()));
                                }
                            }
                        }
                    }
                    guard.tick(Instant::now());
                }
                #[cfg(target_os = "macos")]
                if let Some((audio, want_audio, gain_db)) = pending_mac_audio_toggle {
                    audio.set_enabled(want_audio);
                    let _ = audio.set_gain_db(gain_db);
                }
            }
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, peer_addr)) => {
                        let Ok(permit) = Arc::clone(&conn_semaphore).try_acquire_owned() else {
                            log::warn!(
                                target: "axonkey::mobile",
                                "Mobile WSS connection cap ({MAX_CONCURRENT_CONNECTIONS}) reached; rejecting {peer_addr}"
                            );
                            drop(stream);
                            continue;
                        };
                        let acceptor = acceptor.clone();
                        let coord = Arc::clone(&coordinator);
                        tokio::spawn(async move {
                            let _permit = permit;
                            handle_connection(stream, peer_addr, acceptor, coord).await;
                        });
                    }
                    Err(err) => {
                        log::warn!(target: "axonkey::mobile", "Mobile WSS accept error: {err}");
                    }
                }
            }
        }
    }
}

async fn handle_connection<B: MobileInputBackend + 'static>(
    stream: TcpStream,
    peer_addr: SocketAddr,
    acceptor: TlsAcceptor,
    coordinator: Arc<Mutex<MobileCoordinator<B>>>,
) {
    let _ = stream.set_nodelay(true);
    let tls_stream = match tokio::time::timeout(HANDSHAKE_TIMEOUT, acceptor.accept(stream)).await {
        Ok(Ok(s)) => s,
        Ok(Err(err)) => {
            log::debug!(target: "axonkey::mobile", "TLS handshake failed from {peer_addr}: {err}");
            return;
        }
        Err(_) => {
            log::debug!(target: "axonkey::mobile", "TLS handshake timed out from {peer_addr}");
            return;
        }
    };

    let mut ws_config = WebSocketConfig::default();
    ws_config.max_message_size = Some(MAX_WS_FRAME_BYTES);
    ws_config.max_frame_size = Some(MAX_WS_FRAME_BYTES);

    let ws_stream = match tokio::time::timeout(
        HANDSHAKE_TIMEOUT,
        tokio_tungstenite::accept_hdr_async_with_config(
            tls_stream,
            |req: &Request, mut resp: Response| {
                let selected_proto = validate_ws_handshake(req)?;
                if let Some(proto) = selected_proto {
                    resp.headers_mut().insert("Sec-WebSocket-Protocol", proto);
                }
                Ok(resp)
            },
            Some(ws_config),
        ),
    )
    .await
    {
        Ok(Ok(ws)) => ws,
        Ok(Err(err)) => {
            log::debug!(target: "axonkey::mobile", "WS upgrade failed from {peer_addr}: {err}");
            return;
        }
        Err(_) => {
            log::debug!(target: "axonkey::mobile", "WS upgrade timed out from {peer_addr}");
            return;
        }
    };

    let (mut sink, mut source) = ws_stream.split();
    let (out_tx, mut out_rx) = mpsc::channel::<ServerMessage>(64);

    let writer = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            let Ok(text) = serde_json::to_string(&msg) else {
                continue;
            };
            if sink.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
        let _ = sink.close().await;
    });

    let mut authenticated_session: Option<String> = None;
    let idle_limit = Duration::from_millis(DEFAULT_IDLE_DISCONNECT_MS);

    loop {
        let next_frame = tokio::time::timeout(idle_limit, source.next()).await;
        let frame = match next_frame {
            Ok(Some(Ok(msg))) => msg,
            Ok(Some(Err(err))) => {
                if authenticated_session.is_some() {
                    log::info!(
                        target: "axonkey::mobile",
                        "Mobile WSS read error from {peer_addr}: {err}"
                    );
                }
                break;
            }
            Ok(None) => {
                if authenticated_session.is_some() {
                    log::info!(
                        target: "axonkey::mobile",
                        "Mobile WSS stream closed by {peer_addr}"
                    );
                }
                break;
            }
            Err(_) => {
                if authenticated_session.is_some() {
                    log::warn!(
                        target: "axonkey::mobile",
                        "Mobile WSS idle timeout ({DEFAULT_IDLE_DISCONNECT_MS}ms) from {peer_addr}"
                    );
                }
                break;
            }
        };

        let text = match frame {
            Message::Text(t) => t,
            Message::Close(close_frame) => {
                if authenticated_session.is_some() {
                    log::info!(
                        target: "axonkey::mobile",
                        "Mobile WSS close frame from {peer_addr}: {close_frame:?}"
                    );
                }
                break;
            }
            Message::Ping(_) | Message::Pong(_) => continue,
            Message::Binary(bin) => {
                let Some(sid) = authenticated_session.as_deref() else {
                    continue;
                };
                let now = Instant::now();
                if bin.starts_with(AKP1_MAGIC) {
                    if let Some(ptr) = parse_akp1_frame(&bin) {
                        coordinator
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .handle_binary_pointer(sid, ptr, now);
                    }
                } else if bin.starts_with(AKA1_MAGIC) {
                    if let Some(audio) = parse_aka1_frame(&bin) {
                        coordinator
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .handle_binary_audio(sid, audio, now);
                    }
                } else {
                    coordinator
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .handle_legacy_binary_pcm(sid, &bin, now);
                }
                continue;
            }
            _ => continue,
        };

        let parsed: ClientMessage = match serde_json::from_str(&text) {
            Ok(m) => m,
            Err(err) => {
                let _ = out_tx.try_send(ServerMessage::Error {
                    code: "invalid_message".into(),
                    message: format!("消息格式无效: {err}"),
                    version_notice: None,
                });
                continue;
            }
        };

        let now = Instant::now();
        match &authenticated_session {
            None => match parsed {
                ClientMessage::PairRequest {
                    pair_token,
                    device_name,
                    client_version,
                    protocol_api,
                    min_required_host_api,
                    min_recommended_host_version,
                } => {
                    let hs = ClientVersionHandshake {
                        client_version,
                        protocol_api,
                        min_required_host_api,
                        min_recommended_host_version,
                    };
                    let reply = coordinator
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .handle_pair_request_from_peer(
                            &pair_token,
                            &device_name,
                            &hs,
                            Some(peer_addr.ip()),
                        );
                    let _ = out_tx.send(reply).await;
                }
                ClientMessage::ClientAuth {
                    peer_id,
                    peer_token,
                    device_name,
                    client_version,
                    protocol_api,
                    min_required_host_api,
                    min_recommended_host_version,
                    rear_flip_enabled,
                } => {
                    let hs = ClientVersionHandshake {
                        client_version,
                        protocol_api,
                        min_required_host_api,
                        min_recommended_host_version,
                    };
                    let result = coordinator
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .claim_control_with_capabilities(
                            &peer_id,
                            &peer_token,
                            &device_name,
                            &hs,
                            rear_flip_enabled,
                            out_tx.clone(),
                            now,
                        );
                    match result {
                        Ok((sid, ready)) => {
                            authenticated_session = Some(sid);
                            let _ = out_tx.send(ready).await;
                        }
                        Err(err_msg) => {
                            let _ = out_tx.send(err_msg).await;
                            break;
                        }
                    }
                }
                _ => {
                    let _ = out_tx
                        .send(ServerMessage::Error {
                            code: "unauthenticated".into(),
                            message: "请先完成配对或设备鉴权".into(),
                            version_notice: None,
                        })
                        .await;
                    break;
                }
            },
            Some(sid) => {
                let outcome = coordinator
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .handle_session_message_with_effects(sid, parsed, now);

                if let Some((drain_sid, stream_id)) = outcome.voice_drain {
                    tokio::spawn(drain_voice_stream(
                        Arc::clone(&coordinator),
                        drain_sid,
                        stream_id,
                    ));
                }
                if let Some((flash_token, delay_ms)) = outcome.ui_flash_release {
                    let coord_flash = Arc::clone(&coordinator);
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                        coord_flash
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .finish_ui_flash(&flash_token);
                    });
                }
                if let Some(msg) = outcome.reply {
                    if out_tx.send(msg).await.is_err() {
                        break;
                    }
                }
            }
        }
    }

    if let Some(sid) = authenticated_session {
        coordinator
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .disconnect_session(&sid, "transport_closed");
    }
    drop(out_tx);
    let _ = writer.await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::tungstenite::http::Request as HttpRequest;

    fn make_req(origin: Option<&str>, subprotocol: Option<&str>) -> Request {
        let mut builder = HttpRequest::builder().uri("/ws");
        if let Some(o) = origin {
            builder = builder.header("Origin", o);
        }
        if let Some(p) = subprotocol {
            builder = builder.header("Sec-WebSocket-Protocol", p);
        }
        builder.body(()).unwrap()
    }

    #[test]
    fn ws_handshake_rejects_browser_origins_and_unknown_subprotocols() {
        // Cross-site browser Origin must be rejected with 403.
        let evil = make_req(Some("https://evil.example"), Some(MOBILE_SUBPROTOCOL));
        let err = validate_ws_handshake(&evil).unwrap_err();
        assert_eq!(err.status(), StatusCode::FORBIDDEN);

        // Even localhost Origin from browser page is rejected for native mobile endpoint.
        let browser_local = make_req(Some("http://localhost:5173"), Some(MOBILE_SUBPROTOCOL));
        assert_eq!(
            validate_ws_handshake(&browser_local).unwrap_err().status(),
            StatusCode::FORBIDDEN
        );

        // Unknown subprotocol must be rejected with 400.
        let bad_proto = make_req(None, Some("unknown.proto/9"));
        assert_eq!(
            validate_ws_handshake(&bad_proto).unwrap_err().status(),
            StatusCode::BAD_REQUEST
        );

        // Matching subprotocol (even among comma-separated list) is accepted and echoed.
        let valid_proto = make_req(None, Some("legacy/0, axonkey.mobile/1"));
        assert_eq!(
            validate_ws_handshake(&valid_proto).unwrap(),
            Some(HeaderValue::from_static(MOBILE_SUBPROTOCOL))
        );

        // Native client omitting Sec-WebSocket-Protocol and Origin stays compatible.
        let no_proto = make_req(None, None);
        assert_eq!(validate_ws_handshake(&no_proto).unwrap(), None);
    }
}
