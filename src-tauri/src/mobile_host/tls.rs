use base64::Engine;
use rcgen::{
    BasicConstraints, CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, IsCa,
    KeyIdMethod, KeyPair, KeyUsagePurpose, SanType,
};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use std::fs;
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr};
use std::path::Path;
use std::sync::Arc;
use uuid::Uuid;

#[cfg(unix)]
pub(super) fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    fs::create_dir_all(dir).map_err(|e| format!("Failed to create dir {}: {e}", dir.display()))?;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
        .map_err(|e| format!("Failed to set dir permissions {}: {e}", dir.display()))?;
    Ok(())
}

#[cfg(not(unix))]
pub(super) fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("Failed to create dir {}: {e}", dir.display()))
}

pub(super) fn write_atomic_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        ensure_private_dir(parent)?;
    }
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("mobile-host");
    let tmp = path.with_file_name(format!(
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
        let mut file = opts.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))?;
        }
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Failed to write {}: {err}", path.display()));
    }
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Failed to commit {}: {err}", path.display()));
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
            u32::try_from(plaintext.len()).map_err(|_| "CA key exceeds DPAPI size limit")?;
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
            return Err("DPAPI CryptProtectData failed for CA key".into());
        }
        let _guard = LocalAllocGuard(out_blob.pb_data);
        let cipher =
            unsafe { std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize) };
        let encoded = base64::engine::general_purpose::STANDARD.encode(cipher);
        Ok(format!("{DPAPI_PREFIX}{encoded}").into_bytes())
    }

    pub fn unprotect_or_legacy(raw: &[u8]) -> Result<(Vec<u8>, bool), String> {
        let text = std::str::from_utf8(raw).map_err(|_| "Invalid UTF-8 in CA key file")?;
        let Some(b64) = text.trim().strip_prefix(DPAPI_PREFIX) else {
            return Ok((raw.to_vec(), false));
        };
        let cipher = base64::engine::general_purpose::STANDARD
            .decode(b64.trim())
            .map_err(|_| "Corrupt DPAPI CA key encoding")?;
        let cb_data = u32::try_from(cipher.len()).map_err(|_| "Corrupt DPAPI CA key length")?;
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
            return Err("DPAPI CryptUnprotectData failed for CA key".into());
        }
        let _guard = LocalAllocGuard(out_blob.pb_data);
        let plain =
            unsafe { std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize) }
                .to_vec();
        Ok((plain, true))
    }
}

fn write_protected_ca_key(path: &Path, pem: &str) -> Result<(), String> {
    #[cfg(windows)]
    let bytes = dpapi::protect(pem.as_bytes())?;
    #[cfg(not(windows))]
    let bytes = pem.as_bytes().to_vec();
    write_atomic_private(path, &bytes)
}

fn read_protected_ca_key(path: &Path) -> Result<(KeyPair, bool), String> {
    let raw = fs::read(path).map_err(|e| format!("Failed to read CA key: {e}"))?;
    #[cfg(windows)]
    let (plain_bytes, was_encrypted) = dpapi::unprotect_or_legacy(&raw)?;
    #[cfg(not(windows))]
    let (plain_bytes, was_encrypted) = (raw, true);
    let key_pem =
        String::from_utf8(plain_bytes).map_err(|_| "Invalid UTF-8 in persisted CA key")?;
    let key_pair =
        KeyPair::from_pem(&key_pem).map_err(|e| format!("Invalid persisted CA key: {e}"))?;
    Ok((key_pair, was_encrypted))
}

fn validate_ca_cert_matches_key(ca_cert_der: &[u8], ca_key: &KeyPair) -> Result<(), String> {
    if ca_cert_der.is_empty() {
        return Err("Persisted CA cert is empty".into());
    }
    let mut store = rustls::RootCertStore::empty();
    store
        .add(CertificateDer::from(ca_cert_der.to_vec()))
        .map_err(|e| format!("Persisted CA cert is not a valid X.509 DER certificate: {e}"))?;
    let spki = ca_key.public_key_der();
    if spki.is_empty()
        || !ca_cert_der
            .windows(spki.len())
            .any(|window| window == spki.as_slice())
    {
        return Err("Persisted CA cert does not match persisted CA private key".into());
    }
    Ok(())
}

pub struct HostTlsIdentity {
    pub host_id: String,
    pub host_name: String,
    #[cfg(test)]
    pub ca_cert_der: Vec<u8>,
    pub ca_cert_der_b64: String,
    pub server_config: Arc<rustls::ServerConfig>,
}

fn ensure_rustls_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

fn is_clash_or_benchmark_ip(ip: Ipv4Addr) -> bool {
    // 198.18.0.0/15 is used by Clash / Mihomo / Sing-box TUN virtual adapters.
    let [a, b, _, _] = ip.octets();
    a == 198 && (b == 18 || b == 19)
}

fn is_cgnat_vpn_ip(ip: Ipv4Addr) -> bool {
    // 100.64.0.0/10 (Tailscale / CGNAT)
    let [a, b, _, _] = ip.octets();
    a == 100 && (64..=127).contains(&b)
}

fn is_virtual_interface_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [
        "vethernet",
        "wsl",
        "hyper-v",
        "vmware",
        "vmnet",
        "virtualbox",
        "vbox",
        "docker",
        "meta",
        "clash",
        "mihomo",
        "sing-box",
        "utun",
        "loopback",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
}

fn interface_priority(name: &str, ip: Ipv4Addr) -> Option<u8> {
    if ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_link_local()
        || ip.is_multicast()
        || is_clash_or_benchmark_ip(ip)
    {
        return None;
    }
    let lower = name.to_ascii_lowercase();
    if is_virtual_interface_name(name) {
        return None;
    }
    // Prefer physical Wi-Fi / Ethernet RFC1918 LAN interfaces first.
    if ip.is_private() {
        if lower.contains("wi-fi")
            || lower.contains("wlan")
            || lower.contains("ethernet")
            || lower.contains("以太网")
            || lower.starts_with("en")
        {
            return Some(0);
        }
        return Some(1);
    }
    // Tailscale / overlay VPN as secondary reachable address.
    if is_cgnat_vpn_ip(ip) {
        return Some(2);
    }
    Some(3)
}

pub fn discover_lan_ipv4s() -> Vec<Ipv4Addr> {
    let mut ranked: Vec<(u8, Ipv4Addr)> = Vec::new();
    if let Ok(ifaces) = if_addrs::get_if_addrs() {
        for iface in ifaces {
            if let IpAddr::V4(v4) = iface.ip() {
                if let Some(prio) = interface_priority(&iface.name, v4) {
                    if !ranked.iter().any(|(_, existing)| *existing == v4) {
                        ranked.push((prio, v4));
                    }
                }
            }
        }
    }
    ranked.sort_by_key(|(prio, _)| *prio);
    ranked.into_iter().map(|(_, ip)| ip).collect()
}

pub fn host_display_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "Axonkey Desktop".to_owned())
}

pub fn load_or_create_identity(dir: &Path) -> Result<HostTlsIdentity, String> {
    ensure_rustls_provider();
    ensure_private_dir(dir)?;

    let host_id_path = dir.join("host-id.txt");
    let ca_key_path = dir.join("ca-key.pem");
    let ca_cert_path = dir.join("ca-cert.der");

    let host_id = if host_id_path.exists() {
        fs::read_to_string(&host_id_path)
            .map_err(|e| format!("Failed to read host-id: {e}"))?
            .trim()
            .to_owned()
    } else {
        let id = Uuid::new_v4().to_string();
        write_atomic_private(&host_id_path, id.as_bytes())?;
        id
    };

    let (ca_key, issuer_cert, ca_cert_der) = if ca_key_path.exists() && ca_cert_path.exists() {
        let (key_pair, was_encrypted) = read_protected_ca_key(&ca_key_path)?;
        let cert_der =
            fs::read(&ca_cert_path).map_err(|e| format!("Failed to read CA cert: {e}"))?;
        validate_ca_cert_matches_key(&cert_der, &key_pair)?;
        if !was_encrypted {
            // Smoothly upgrade legacy plaintext CA key to DPAPI-protected storage on Windows.
            if let Err(err) = write_protected_ca_key(&ca_key_path, &key_pair.serialize_pem()) {
                log::warn!(target: "axonkey::mobile", "Failed to upgrade CA key protection: {err}");
            }
        }
        // Build issuer metadata carrier (Subject DN + SHA-256 SKI + key usages) for leaf signing
        // while keeping the exact persisted `ca-cert.der` bytes stable across restarts.
        let params = build_ca_params(&host_id)?;
        let issuer_cert = params
            .self_signed(&key_pair)
            .map_err(|e| format!("CA issuer carrier construction failed: {e}"))?;
        (key_pair, issuer_cert, cert_der)
    } else {
        let key_pair = KeyPair::generate().map_err(|e| format!("CA keygen failed: {e}"))?;
        let params = build_ca_params(&host_id)?;
        let ca_cert = params
            .self_signed(&key_pair)
            .map_err(|e| format!("CA self-sign failed: {e}"))?;
        let cert_der = ca_cert.der().to_vec();
        write_protected_ca_key(&ca_key_path, &key_pair.serialize_pem())?;
        write_atomic_private(&ca_cert_path, &cert_der)?;
        (key_pair, ca_cert, cert_der)
    };

    // Sign leaf cert for `<host_id>.axonkey.local`, `localhost`, `127.0.0.1`, and LAN IPv4s.
    let leaf_key = KeyPair::generate().map_err(|e| format!("Leaf keygen failed: {e}"))?;
    let mut leaf_params = CertificateParams::default();
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, format!("{host_id}.axonkey.local"));
    leaf_params.distinguished_name = dn;
    leaf_params.is_ca = IsCa::NoCa;
    leaf_params.key_usages = vec![
        KeyUsagePurpose::DigitalSignature,
        KeyUsagePurpose::KeyEncipherment,
    ];
    leaf_params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];

    let mut sans = vec![
        SanType::DnsName(
            format!("{host_id}.axonkey.local")
                .try_into()
                .map_err(|e| format!("Invalid host SAN: {e}"))?,
        ),
        SanType::DnsName(
            "localhost"
                .to_owned()
                .try_into()
                .map_err(|e| format!("Invalid localhost SAN: {e}"))?,
        ),
        SanType::IpAddress(IpAddr::V4(Ipv4Addr::LOCALHOST)),
    ];
    for ip in discover_lan_ipv4s() {
        sans.push(SanType::IpAddress(IpAddr::V4(ip)));
    }
    leaf_params.subject_alt_names = sans;

    let leaf_cert = leaf_params
        .signed_by(&leaf_key, &issuer_cert, &ca_key)
        .map_err(|e| format!("Leaf cert signing failed: {e}"))?;

    let cert_chain = vec![
        CertificateDer::from(leaf_cert.der().to_vec()),
        CertificateDer::from(ca_cert_der.clone()),
    ];
    let key_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(leaf_key.serialize_der()));

    let mut server_config = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(cert_chain, key_der)
        .map_err(|e| format!("rustls ServerConfig failed: {e}"))?;
    // Disable TLS 0-RTT early data so control frames cannot be replayed.
    server_config.max_early_data_size = 0;

    let ca_b64 = base64::engine::general_purpose::STANDARD.encode(&ca_cert_der);

    Ok(HostTlsIdentity {
        host_id,
        host_name: host_display_name(),
        #[cfg(test)]
        ca_cert_der,
        ca_cert_der_b64: ca_b64,
        server_config: Arc::new(server_config),
    })
}

fn build_ca_params(host_id: &str) -> Result<CertificateParams, String> {
    let mut params = CertificateParams::default();
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, format!("Axonkey Mobile CA ({host_id})"));
    params.distinguished_name = dn;
    params.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    params.key_identifier_method = KeyIdMethod::Sha256;
    params.key_usages = vec![
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
        KeyUsagePurpose::DigitalSignature,
    ];
    Ok(params)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_and_persists_install_scoped_ca_identity() {
        let dir = std::env::temp_dir().join(format!("axonkey-tls-test-{}", Uuid::new_v4()));
        let first = load_or_create_identity(&dir).expect("create identity");
        let second = load_or_create_identity(&dir).expect("reload identity");
        assert_eq!(first.host_id, second.host_id);
        assert!(!first.ca_cert_der.is_empty());
        assert_eq!(first.ca_cert_der, second.ca_cert_der);
        assert_eq!(first.ca_cert_der_b64, second.ca_cert_der_b64);
        assert_eq!(first.server_config.max_early_data_size, 0);

        // Verify a client trusting the FIRST persisted CA DER completes TLS handshake with RELOADED leaf cert.
        let mut roots = rustls::RootCertStore::empty();
        roots
            .add(CertificateDer::from(first.ca_cert_der.clone()))
            .expect("add persisted CA");
        let client_cfg = Arc::new(
            rustls::ClientConfig::builder()
                .with_root_certificates(roots)
                .with_no_client_auth(),
        );
        let server_name =
            rustls::pki_types::ServerName::try_from(format!("{}.axonkey.local", first.host_id))
                .unwrap();
        let mut client = rustls::ClientConnection::new(client_cfg, server_name).unwrap();
        let mut server = rustls::ServerConnection::new(Arc::clone(&second.server_config)).unwrap();
        let mut buf = Vec::new();
        for _ in 0..8 {
            buf.clear();
            let _ = client.write_tls(&mut buf);
            if !buf.is_empty() {
                server.read_tls(&mut buf.as_slice()).unwrap();
                server.process_new_packets().unwrap();
            }
            buf.clear();
            let _ = server.write_tls(&mut buf);
            if !buf.is_empty() {
                client.read_tls(&mut buf.as_slice()).unwrap();
                client.process_new_packets().unwrap();
            }
            if !client.is_handshaking() && !server.is_handshaking() {
                break;
            }
        }
        assert!(!client.is_handshaking());
        assert!(!server.is_handshaking());

        #[cfg(windows)]
        {
            let on_disk_key = fs::read_to_string(dir.join("ca-key.pem")).unwrap();
            assert!(on_disk_key.starts_with("AXONKEY_DPAPI_V1:"));
            assert!(!on_disk_key.contains("BEGIN PRIVATE KEY"));

            // Legacy plaintext PEM migrates smoothly on reload.
            let (kp, _) = read_protected_ca_key(&dir.join("ca-key.pem")).unwrap();
            fs::write(dir.join("ca-key.pem"), kp.serialize_pem()).unwrap();
            let third = load_or_create_identity(&dir).expect("reload legacy plaintext CA key");
            assert_eq!(third.ca_cert_der, first.ca_cert_der);
            let upgraded = fs::read_to_string(dir.join("ca-key.pem")).unwrap();
            assert!(upgraded.starts_with("AXONKEY_DPAPI_V1:"));
        }

        // Mismatched CA cert and key must fail validation.
        let rogue_key = KeyPair::generate().unwrap();
        let rogue_cert = build_ca_params("other")
            .unwrap()
            .self_signed(&rogue_key)
            .unwrap();
        fs::write(dir.join("ca-cert.der"), rogue_cert.der().as_ref()).unwrap();
        assert!(load_or_create_identity(&dir).is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
