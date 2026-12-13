use super::protocol::PairingOfferQr;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::net::IpAddr;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

const DEFAULT_OFFER_TTL_SECS: u64 = 120;
const MAX_OFFER_FAILED_ATTEMPTS: u32 = 5;
const PAIR_RATE_WINDOW: Duration = Duration::from_secs(10);
const PAIR_MAX_FAILS_PER_IP: u32 = 3;
const PAIR_GLOBAL_WINDOW: Duration = Duration::from_secs(1);
const PAIR_MAX_FAILS_GLOBAL: u32 = 10;
const MAX_TRACKED_PAIR_IPS: usize = 256;
const AUTH_FAILED_MESSAGE: &str = "设备鉴权失败，请检查配对状态或重新配对";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairedPeerRecord {
    pub peer_id: String,
    pub device_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remark: Option<String>,
    pub token_sha256: String,
    pub paired_at_ms: u64,
    pub last_seen_ms: u64,
}

impl PairedPeerRecord {
    pub fn effective_name(&self) -> &str {
        self.remark
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&self.device_name)
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairedPeerSummary {
    pub peer_id: String,
    /// Effective display name (`remark` if set on PC, otherwise phone-reported `hardware_name`).
    pub device_name: String,
    pub hardware_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remark: Option<String>,
    pub paired_at_ms: u64,
    pub last_seen_ms: u64,
}

impl From<&PairedPeerRecord> for PairedPeerSummary {
    fn from(r: &PairedPeerRecord) -> Self {
        Self {
            peer_id: r.peer_id.clone(),
            device_name: r.effective_name().to_owned(),
            hardware_name: r.device_name.clone(),
            remark: r.remark.clone(),
            paired_at_ms: r.paired_at_ms,
            last_seen_ms: r.last_seen_ms,
        }
    }
}

struct ActiveOffer {
    token_sha256: String,
    expires_at: Instant,
    failed_attempts: u32,
}

pub struct PairingStore {
    path: PathBuf,
    peers: Vec<PairedPeerRecord>,
    active_offer: Option<ActiveOffer>,
    fail_by_ip: HashMap<IpAddr, (Instant, u32)>,
    fail_global: Option<(Instant, u32)>,
}

impl PairingStore {
    pub fn load(path: PathBuf) -> Result<Self, String> {
        let peers = if path.exists() {
            let bytes =
                fs::read(&path).map_err(|e| format!("Failed to read mobile peers store: {e}"))?;
            serde_json::from_slice::<Vec<PairedPeerRecord>>(&bytes)
                .map_err(|e| format!("Corrupt mobile peers store: {e}"))?
        } else {
            Vec::new()
        };
        Ok(Self {
            path,
            peers,
            active_offer: None,
            fail_by_ip: HashMap::new(),
            fail_global: None,
        })
    }

    pub fn has_active_offer(&self) -> bool {
        self.active_offer
            .as_ref()
            .is_some_and(|offer| Instant::now() <= offer.expires_at)
    }

    pub fn active_offer_expiry(&self) -> Option<Instant> {
        self.active_offer
            .as_ref()
            .filter(|offer| Instant::now() <= offer.expires_at)
            .map(|offer| offer.expires_at)
    }

    pub fn create_offer(
        &mut self,
        host_id: &str,
        host_name: &str,
        addrs: Vec<String>,
        ca_cert_der_b64: &str,
    ) -> PairingOfferQr {
        let token = random_hex_256();
        let expires_at = Instant::now() + Duration::from_secs(DEFAULT_OFFER_TTL_SECS);
        let expires_at_ms = now_unix_ms() + DEFAULT_OFFER_TTL_SECS * 1000;
        self.active_offer = Some(ActiveOffer {
            token_sha256: sha256_hex(&token),
            expires_at,
            failed_attempts: 0,
        });
        PairingOfferQr {
            v: 1,
            host_id: host_id.to_owned(),
            host_name: host_name.to_owned(),
            addrs,
            ca_cert_der_b64: ca_cert_der_b64.to_owned(),
            pair_token: token,
            expires_at_ms,
        }
    }

    fn is_pair_throttled(&mut self, peer_ip: Option<IpAddr>, now: Instant) -> bool {
        if let Some((window_start, count)) = self.fail_global {
            if now.duration_since(window_start) < PAIR_GLOBAL_WINDOW {
                if count >= PAIR_MAX_FAILS_GLOBAL {
                    return true;
                }
            } else {
                self.fail_global = None;
            }
        }
        if let Some(ip) = peer_ip {
            if let Some(&(window_start, count)) = self.fail_by_ip.get(&ip) {
                if now.duration_since(window_start) < PAIR_RATE_WINDOW {
                    if count >= PAIR_MAX_FAILS_PER_IP {
                        return true;
                    }
                } else {
                    self.fail_by_ip.remove(&ip);
                }
            }
        }
        false
    }

    fn record_pair_failure(&mut self, peer_ip: Option<IpAddr>, now: Instant) {
        self.fail_global = match self.fail_global {
            Some((start, count)) if now.duration_since(start) < PAIR_GLOBAL_WINDOW => {
                Some((start, count.saturating_add(1)))
            }
            _ => Some((now, 1)),
        };
        if let Some(ip) = peer_ip {
            if self.fail_by_ip.len() >= MAX_TRACKED_PAIR_IPS {
                self.fail_by_ip
                    .retain(|_, (start, _)| now.duration_since(*start) < PAIR_RATE_WINDOW);
            }
            if self.fail_by_ip.len() < MAX_TRACKED_PAIR_IPS || self.fail_by_ip.contains_key(&ip) {
                let entry = self.fail_by_ip.entry(ip).or_insert((now, 0));
                if now.duration_since(entry.0) >= PAIR_RATE_WINDOW {
                    *entry = (now, 1);
                } else {
                    entry.1 = entry.1.saturating_add(1);
                }
            }
        }
    }

    /// Constant-time validates the active pairing token with per-IP/global throttling and a
    /// bounded failure budget, without immediately destroying the offer on a single bad token.
    pub fn verify_offer_token(
        &mut self,
        pair_token: &str,
        peer_ip: Option<IpAddr>,
    ) -> Result<(), String> {
        let now = Instant::now();
        if self.active_offer.is_none() {
            return Err("当前没有有效的配对请求".to_owned());
        }
        if self
            .active_offer
            .as_ref()
            .is_some_and(|offer| now > offer.expires_at)
        {
            self.active_offer = None;
            return Err("配对二维码已过期，请在桌面端重新生成".to_owned());
        }
        if self.is_pair_throttled(peer_ip, now) {
            return Err("配对尝试过于频繁，请稍后重试".to_owned());
        }

        let provided_hash = sha256_hex(pair_token.trim());
        let matched = self.active_offer.as_ref().is_some_and(|offer| {
            constant_time_eq(provided_hash.as_bytes(), offer.token_sha256.as_bytes())
        });
        if !matched {
            self.record_pair_failure(peer_ip, now);
            let exhausted = if let Some(offer) = self.active_offer.as_mut() {
                offer.failed_attempts = offer.failed_attempts.saturating_add(1);
                offer.failed_attempts >= MAX_OFFER_FAILED_ATTEMPTS
            } else {
                false
            };
            if exhausted {
                self.active_offer = None;
                return Err("配对凭据错误次数过多，二维码已失效，请重新生成".to_owned());
            }
            return Err("配对凭据无效，请重新扫码".to_owned());
        }
        Ok(())
    }

    /// Consumes a previously verified active offer and issues long-term peer credentials.
    pub fn finalize_verified_offer(
        &mut self,
        device_name: &str,
    ) -> Result<(String, String), String> {
        let offer = self
            .active_offer
            .take()
            .ok_or_else(|| "当前没有有效的配对请求".to_owned())?;
        if Instant::now() > offer.expires_at {
            return Err("配对二维码已过期，请在桌面端重新生成".to_owned());
        }

        let peer_id = Uuid::new_v4().to_string();
        let peer_token = random_hex_256();
        let now = now_unix_ms();
        let clean_name = sanitize_device_name(device_name);

        self.peers.push(PairedPeerRecord {
            peer_id: peer_id.clone(),
            device_name: clean_name,
            remark: None,
            token_sha256: sha256_hex(&peer_token),
            paired_at_ms: now,
            last_seen_ms: now,
        });
        self.save()?;
        Ok((peer_id, peer_token))
    }

    /// Atomically verifies and consumes the active one-time pairing token.
    pub fn consume_offer(
        &mut self,
        pair_token: &str,
        device_name: &str,
    ) -> Result<(String, String), String> {
        self.consume_offer_with_peer(pair_token, device_name, None)
    }

    pub fn consume_offer_with_peer(
        &mut self,
        pair_token: &str,
        device_name: &str,
        peer_ip: Option<IpAddr>,
    ) -> Result<(String, String), String> {
        self.verify_offer_token(pair_token, peer_ip)?;
        self.finalize_verified_offer(device_name)
    }

    pub fn authenticate(
        &mut self,
        peer_id: &str,
        peer_token: &str,
        device_name: &str,
    ) -> Result<PairedPeerSummary, String> {
        let candidate_hash = sha256_hex(peer_token);
        let Some(record) = self.peers.iter_mut().find(|p| p.peer_id == peer_id) else {
            // Perform dummy constant-time comparison and return unified error to prevent Peer ID enumeration.
            let _ = constant_time_eq(candidate_hash.as_bytes(), &[0u8; 64]);
            return Err(AUTH_FAILED_MESSAGE.to_owned());
        };
        if !constant_time_eq(candidate_hash.as_bytes(), record.token_sha256.as_bytes()) {
            return Err(AUTH_FAILED_MESSAGE.to_owned());
        }
        record.last_seen_ms = now_unix_ms();
        let clean_name = sanitize_device_name(device_name);
        if !clean_name.is_empty() {
            record.device_name = clean_name;
        }
        let summary = PairedPeerSummary::from(&*record);
        let _ = self.save();
        Ok(summary)
    }

    pub fn update_reported_name(
        &mut self,
        peer_id: &str,
        device_name: &str,
    ) -> Option<PairedPeerSummary> {
        let record = self.peers.iter_mut().find(|p| p.peer_id == peer_id)?;
        let clean_name = sanitize_device_name(device_name);
        let changed = !clean_name.is_empty() && record.device_name != clean_name;
        if changed {
            record.device_name = clean_name;
        }
        let summary = PairedPeerSummary::from(&*record);
        if changed {
            let _ = self.save();
        }
        Some(summary)
    }

    pub fn set_peer_remark(
        &mut self,
        peer_id: &str,
        remark: Option<String>,
    ) -> Result<PairedPeerSummary, String> {
        let Some(record) = self.peers.iter_mut().find(|p| p.peer_id == peer_id) else {
            return Err("未找到已配对设备".to_owned());
        };
        record.remark = remark
            .map(|r| r.trim().chars().take(48).collect::<String>())
            .filter(|r| !r.is_empty());
        let summary = PairedPeerSummary::from(&*record);
        self.save()?;
        Ok(summary)
    }

    pub fn list(&self) -> Vec<PairedPeerSummary> {
        self.peers.iter().map(PairedPeerSummary::from).collect()
    }

    pub fn revoke(&mut self, peer_id: &str) -> Result<bool, String> {
        let before = self.peers.len();
        self.peers.retain(|p| p.peer_id != peer_id);
        let removed = self.peers.len() != before;
        if removed {
            self.save()?;
        }
        Ok(removed)
    }

    fn save(&self) -> Result<(), String> {
        let data = serde_json::to_vec_pretty(&self.peers)
            .map_err(|e| format!("Failed to serialize peers: {e}"))?;
        super::tls::write_atomic_private(&self.path, &data)
    }
}

fn random_hex_256() -> String {
    let mut buf = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

fn sha256_hex(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn sanitize_device_name(name: &str) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        "Axonkey Mobile".to_owned()
    } else {
        trimmed.chars().take(48).collect()
    }
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_offer_is_single_use_and_peer_revocation_works() {
        let dir = std::env::temp_dir().join(format!("axonkey-pair-test-{}", Uuid::new_v4()));
        let path = dir.join("peers.json");
        let mut store = PairingStore::load(path.clone()).unwrap();

        let offer = store.create_offer("host-1", "PC", vec!["127.0.0.1:9000".into()], "CA");
        let (peer_id, peer_token) = store.consume_offer(&offer.pair_token, "Pixel 9").unwrap();

        // Second consume of the same token must fail.
        assert!(store.consume_offer(&offer.pair_token, "Replay").is_err());

        // Auth succeeds with issued credentials and persists to disk.
        let reloaded = PairingStore::load(path).unwrap();
        assert_eq!(reloaded.list().len(), 1);
        assert!(store.authenticate(&peer_id, &peer_token, "Pixel 9").is_ok());
        assert!(store
            .authenticate(&peer_id, "wrong-token", "Pixel 9")
            .is_err());

        // PC remark overrides display name across subsequent reconnects until cleared.
        let renamed = store
            .set_peer_remark(&peer_id, Some("书房遥控手机".into()))
            .unwrap();
        assert_eq!(renamed.device_name, "书房遥控手机");
        assert_eq!(renamed.hardware_name, "Pixel 9");
        let authed = store
            .authenticate(&peer_id, &peer_token, "Pixel 9 Pro")
            .unwrap();
        assert_eq!(authed.device_name, "书房遥控手机");
        assert_eq!(authed.hardware_name, "Pixel 9 Pro");

        let cleared = store.set_peer_remark(&peer_id, Some("   ".into())).unwrap();
        assert_eq!(cleared.device_name, "Pixel 9 Pro");
        assert!(cleared.remark.is_none());

        // Revoke removes peer and blocks subsequent auth.
        assert!(store.revoke(&peer_id).unwrap());
        assert!(store
            .authenticate(&peer_id, &peer_token, "Pixel 9")
            .is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bad_token_does_not_immediately_destroy_offer_and_throttles_per_ip_until_budget_exhausted() {
        use std::net::Ipv4Addr;

        let dir = std::env::temp_dir().join(format!("axonkey-pair-dos-{}", Uuid::new_v4()));
        let mut store = PairingStore::load(dir.join("peers.json")).unwrap();
        let offer = store.create_offer("host-1", "PC", vec!["127.0.0.1:9000".into()], "CA");

        // A single bad IP hitting wrong tokens is throttled after 3 failures and cannot DoS the offer.
        let attacker = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 99));
        for _ in 0..PAIR_MAX_FAILS_PER_IP {
            assert!(store
                .consume_offer_with_peer("wrong-token", "Attacker", Some(attacker))
                .is_err());
        }
        let throttled = store.consume_offer_with_peer("wrong-token", "Attacker", Some(attacker));
        assert!(throttled.unwrap_err().contains("频繁"));
        assert!(store.has_active_offer());

        // Legitimate device from another IP can still pair with the real token!
        let legit = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 10));
        let (peer_id, peer_token) = store
            .consume_offer_with_peer(&offer.pair_token, "Pixel 9", Some(legit))
            .expect("valid token still works");
        assert!(!store.has_active_offer());

        // Authentication errors for unknown peer vs wrong token are identical (no peer ID oracle).
        let err_unknown = store
            .authenticate("non-existent-peer", &peer_token, "Phone")
            .unwrap_err();
        let err_wrong_tok = store
            .authenticate(&peer_id, "wrong-token", "Phone")
            .unwrap_err();
        assert_eq!(err_unknown, err_wrong_tok);

        // Fresh offer is invalidated after MAX_OFFER_FAILED_ATTEMPTS across distinct sources.
        let offer2 = store.create_offer("host-1", "PC", vec!["127.0.0.1:9000".into()], "CA");
        for i in 0..MAX_OFFER_FAILED_ATTEMPTS {
            let ip = IpAddr::V4(Ipv4Addr::new(10, 0, 0, (i + 1) as u8));
            assert!(store
                .consume_offer_with_peer("bad", "Probe", Some(ip))
                .is_err());
        }
        assert!(!store.has_active_offer());
        assert!(store
            .consume_offer_with_peer(&offer2.pair_token, "LatePhone", Some(legit))
            .is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
