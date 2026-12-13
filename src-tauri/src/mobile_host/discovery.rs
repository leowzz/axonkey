use super::tls;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};
use tokio::net::UdpSocket;
use tokio::sync::watch;

const MAX_DISCOVERY_PACKET_BYTES: usize = 2048;
const ADDR_CACHE_TTL: Duration = Duration::from_secs(10);
const RATE_LIMIT_WINDOW: Duration = Duration::from_secs(1);
const MAX_REPLIES_PER_IP_PER_SEC: u32 = 2;
const MAX_PACKETS_PER_IP_PER_SEC: u32 = 6;
const MAX_TRACKED_IPS: usize = 1024;

#[derive(Clone, Copy, Debug)]
struct DiscoveryGate {
    mobile_enabled: bool,
    pairing_until: Option<Instant>,
}

impl DiscoveryGate {
    fn allows(&self, now: Instant) -> bool {
        self.mobile_enabled || self.pairing_until.is_some_and(|until| now <= until)
    }
}

static HOST_GATES: LazyLock<Mutex<HashMap<String, DiscoveryGate>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) fn update_host_gate(
    host_id: &str,
    mobile_enabled: bool,
    pairing_until: Option<Instant>,
) {
    let mut gates = HOST_GATES.lock().unwrap_or_else(|e| e.into_inner());
    gates.insert(
        host_id.to_owned(),
        DiscoveryGate {
            mobile_enabled,
            pairing_until,
        },
    );
}

pub(crate) fn set_pairing_until(host_id: &str, pairing_until: Option<Instant>) {
    let mut gates = HOST_GATES.lock().unwrap_or_else(|e| e.into_inner());
    gates
        .entry(host_id.to_owned())
        .and_modify(|gate| gate.pairing_until = pairing_until)
        .or_insert(DiscoveryGate {
            mobile_enabled: false,
            pairing_until,
        });
}

pub(crate) fn clear_host_gate(host_id: &str) {
    let mut gates = HOST_GATES.lock().unwrap_or_else(|e| e.into_inner());
    gates.remove(host_id);
}

fn is_host_discoverable(host_id: &str, now: Instant) -> bool {
    let gates = HOST_GATES.lock().unwrap_or_else(|e| e.into_inner());
    match gates.get(host_id) {
        Some(gate) => gate.allows(now),
        // Standalone responder (e.g. unit tests without WSS host snapshot) stays discoverable.
        None => true,
    }
}

struct CachedAddrs {
    refreshed_at: Instant,
    addrs: Vec<String>,
}

struct IpWindow {
    started_at: Instant,
    packets: u32,
    replies: u32,
}

#[derive(Default)]
struct IpRateLimiter {
    entries: HashMap<IpAddr, IpWindow>,
}

impl IpRateLimiter {
    fn allow_packet(&mut self, ip: IpAddr, now: Instant) -> bool {
        if self.entries.len() >= MAX_TRACKED_IPS && !self.entries.contains_key(&ip) {
            self.entries
                .retain(|_, w| now.duration_since(w.started_at) < RATE_LIMIT_WINDOW);
            if self.entries.len() >= MAX_TRACKED_IPS {
                return false;
            }
        }
        let window = self.entries.entry(ip).or_insert(IpWindow {
            started_at: now,
            packets: 0,
            replies: 0,
        });
        if now.duration_since(window.started_at) >= RATE_LIMIT_WINDOW {
            *window = IpWindow {
                started_at: now,
                packets: 1,
                replies: 0,
            };
            return true;
        }
        if window.packets >= MAX_PACKETS_PER_IP_PER_SEC {
            return false;
        }
        window.packets += 1;
        true
    }

    fn allow_reply(&mut self, ip: IpAddr, now: Instant) -> bool {
        let Some(window) = self.entries.get_mut(&ip) else {
            return false;
        };
        if now.duration_since(window.started_at) >= RATE_LIMIT_WINDOW {
            window.started_at = now;
            window.packets = 1;
            window.replies = 1;
            return true;
        }
        if window.replies >= MAX_REPLIES_PER_IP_PER_SEC {
            return false;
        }
        window.replies += 1;
        true
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiscoverRequest {
    #[serde(rename = "type")]
    msg_type: String,
    #[serde(default)]
    v: Option<u32>,
    #[serde(default)]
    host_id: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AnnounceResponse {
    #[serde(rename = "type")]
    pub msg_type: String,
    pub v: u32,
    pub host_id: String,
    pub host_name: String,
    pub port: u16,
    pub addrs: Vec<String>,
}

pub fn compute_announce_addrs(wss_port: u16) -> Vec<String> {
    let mut addrs: Vec<String> = tls::discover_lan_ipv4s()
        .into_iter()
        .map(|ip| format!("{ip}:{wss_port}"))
        .collect();
    if addrs.is_empty() {
        addrs.push(format!("127.0.0.1:{wss_port}"));
    }
    addrs
}

pub fn build_announce_reply(
    raw_request: &[u8],
    host_id: &str,
    host_name: &str,
    wss_port: u16,
    addrs: Vec<String>,
) -> Option<Vec<u8>> {
    if raw_request.is_empty() || raw_request.len() > MAX_DISCOVERY_PACKET_BYTES {
        return None;
    }
    let req: DiscoverRequest = serde_json::from_slice(raw_request).ok()?;
    if req.msg_type != "axonkey.discover" {
        return None;
    }
    if req.v.is_some_and(|v| v == 0 || v > 2) {
        return None;
    }
    if let Some(target_id) = req.host_id.as_deref().map(str::trim) {
        if !target_id.is_empty() && target_id != host_id {
            return None;
        }
    }
    let reply = AnnounceResponse {
        msg_type: "axonkey.announce".into(),
        v: 1,
        host_id: host_id.to_owned(),
        host_name: host_name.to_owned(),
        port: wss_port,
        addrs,
    };
    serde_json::to_vec(&reply).ok()
}

pub async fn run_udp_discovery_responder(
    socket: UdpSocket,
    host_id: String,
    host_name: String,
    wss_port: u16,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut buf = [0u8; MAX_DISCOVERY_PACKET_BYTES];
    let mut addr_cache: Option<CachedAddrs> = None;
    let mut rate_limiter = IpRateLimiter::default();
    loop {
        if *shutdown_rx.borrow() {
            break;
        }
        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    break;
                }
            }
            recv_res = socket.recv_from(&mut buf) => {
                let Ok((len, peer)): Result<(usize, SocketAddr), _> = recv_res else {
                    continue;
                };
                let now = Instant::now();
                if !is_host_discoverable(&host_id, now) {
                    continue;
                }
                if !rate_limiter.allow_packet(peer.ip(), now) {
                    continue;
                }
                let addrs = match addr_cache.as_ref() {
                    Some(cached) if now.duration_since(cached.refreshed_at) < ADDR_CACHE_TTL => {
                        cached.addrs.clone()
                    }
                    _ => {
                        let fresh = compute_announce_addrs(wss_port);
                        addr_cache = Some(CachedAddrs {
                            refreshed_at: now,
                            addrs: fresh.clone(),
                        });
                        fresh
                    }
                };
                if let Some(payload) = build_announce_reply(&buf[..len], &host_id, &host_name, wss_port, addrs) {
                    if rate_limiter.allow_reply(peer.ip(), now) {
                        let _ = socket.send_to(&payload, peer).await;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn udp_discovery_replies_to_broadcast_and_matching_host_id_only() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let server_sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let server_addr = server_sock.local_addr().unwrap();
            let (shutdown_tx, shutdown_rx) = watch::channel(false);

            let task = tokio::spawn(run_udp_discovery_responder(
                server_sock,
                "host-abc-123".into(),
                "StudioPC".into(),
                54321,
                shutdown_rx,
            ));

            let client = UdpSocket::bind("127.0.0.1:0").await.unwrap();

            // 1. Non-matching hostId must be ignored
            client
                .send_to(
                    br#"{"type":"axonkey.discover","v":1,"hostId":"other-host"}"#,
                    server_addr,
                )
                .await
                .unwrap();

            // 2. Wildcard null hostId must receive axonkey.announce
            client
                .send_to(
                    br#"{"type":"axonkey.discover","v":1,"hostId":null}"#,
                    server_addr,
                )
                .await
                .unwrap();

            let mut recv_buf = [0u8; 2048];
            let (n, _) =
                tokio::time::timeout(Duration::from_secs(2), client.recv_from(&mut recv_buf))
                    .await
                    .expect("UDP announce timeout")
                    .unwrap();
            let announce: AnnounceResponse = serde_json::from_slice(&recv_buf[..n]).unwrap();
            assert_eq!(announce.msg_type, "axonkey.announce");
            assert_eq!(announce.v, 1);
            assert_eq!(announce.host_id, "host-abc-123");
            assert_eq!(announce.host_name, "StudioPC");
            assert_eq!(announce.port, 54321);
            assert!(!announce.addrs.is_empty());
            assert!(announce.addrs.iter().all(|a| a.ends_with(":54321")));

            // 3. Matching hostId also succeeds
            client
                .send_to(
                    br#"{"type":"axonkey.discover","v":1,"hostId":"host-abc-123"}"#,
                    server_addr,
                )
                .await
                .unwrap();
            let (n2, _) =
                tokio::time::timeout(Duration::from_secs(2), client.recv_from(&mut recv_buf))
                    .await
                    .unwrap()
                    .unwrap();
            let announce2: AnnounceResponse = serde_json::from_slice(&recv_buf[..n2]).unwrap();
            assert_eq!(announce2.host_id, "host-abc-123");

            let _ = shutdown_tx.send(true);
            let _ = task.await;
        });
    }

    #[test]
    fn udp_discovery_enforces_host_gate_and_per_ip_rate_limit() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let host_id = format!("host-gated-{}", uuid::Uuid::new_v4());
            update_host_gate(&host_id, false, None);

            let server_sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let server_addr = server_sock.local_addr().unwrap();
            let (shutdown_tx, shutdown_rx) = watch::channel(false);

            let task = tokio::spawn(run_udp_discovery_responder(
                server_sock,
                host_id.clone(),
                "StudioPC".into(),
                54322,
                shutdown_rx,
            ));

            let client = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let probe = br#"{"type":"axonkey.discover","v":1,"hostId":null}"#;
            let mut recv_buf = [0u8; 2048];

            // 1. Mobile disabled and not pairing -> must silently drop discovery probe.
            client.send_to(probe, server_addr).await.unwrap();
            assert!(
                tokio::time::timeout(Duration::from_millis(120), client.recv_from(&mut recv_buf))
                    .await
                    .is_err(),
                "discovery must not respond when mobile is disabled and not pairing"
            );

            // 2. Active pairing window opens discovery -> allows up to 2 replies/sec per IP, drops 3rd.
            set_pairing_until(&host_id, Some(Instant::now() + Duration::from_secs(30)));
            for _ in 0..2 {
                client.send_to(probe, server_addr).await.unwrap();
                let (n, _) =
                    tokio::time::timeout(Duration::from_secs(1), client.recv_from(&mut recv_buf))
                        .await
                        .expect("expected reply under rate limit")
                        .unwrap();
                let announce: AnnounceResponse = serde_json::from_slice(&recv_buf[..n]).unwrap();
                assert_eq!(announce.host_id, host_id);
            }
            client.send_to(probe, server_addr).await.unwrap();
            assert!(
                tokio::time::timeout(Duration::from_millis(120), client.recv_from(&mut recv_buf))
                    .await
                    .is_err(),
                "3rd discovery reply within 1 second for same IP must be rate-limited"
            );

            clear_host_gate(&host_id);
            let _ = shutdown_tx.send(true);
            let _ = task.await;
        });
    }
}
