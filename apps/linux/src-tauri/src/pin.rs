//! The app's own trust (contracts §129, "Trust for the app's own calls", decision 3; §197): on the
//! first run it fetches `/api/trust/ca.crt` without verification, compares the CA's fingerprint
//! with the one `/api/health` reports and, when the two agree, pins that CA (TOFU, as the phone
//! does). From then on every request is verified against that CA only. A changed fingerprint is a
//! red lamp and a plain warning, never a silent re-pin. The pin and the instance id live beside the
//! station file in `$XDG_CONFIG_HOME/linekeeper-up/trust.json` (`~/.config/linekeeper-up` by default).

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

/// The folder of everything the app keeps for the signed-in person, under the XDG config home.
pub const APP_FOLDER: &str = "linekeeper-up";
pub const TRUST_FILE: &str = "trust.json";

/// What the first run pinned: the CA certificate, its fingerprint and the server's instance id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrustPin {
    /// `sha256:<base64>` over the CA's SubjectPublicKeyInfo, what `/api/health` reports.
    pub fingerprint: String,
    /// The CA certificate, PEM, the one root the HTTP client accepts.
    pub ca_pem: String,
    /// The instance id of the server the CA was pinned from; another id afterwards is red.
    pub instance_id: String,
    /// Unix ms of the pinning.
    pub pinned_at: u64,
}

/// The pin rule, pure so that `cargo test` covers it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PinDecision {
    /// No pin yet and the two fingerprints agree: pin this CA.
    Pin,
    /// No pin yet and the CA on `/api/trust/ca.crt` is not the one `/api/health` names: do not
    /// pin, warn.
    Mismatch,
    /// The pinned CA is the one the server names.
    Ok,
    /// A pin exists and the server names another CA: red lamp, warning, the pin stays.
    Changed,
}

pub fn decide(pinned: Option<&str>, ca_fingerprint: &str, health_fingerprint: &str) -> PinDecision {
    match pinned {
        None if ca_fingerprint == health_fingerprint => PinDecision::Pin,
        None => PinDecision::Mismatch,
        Some(pin) if pin == health_fingerprint && pin == ca_fingerprint => PinDecision::Ok,
        Some(_) => PinDecision::Changed,
    }
}

/// `sha256:<base64>` over a DER SubjectPublicKeyInfo (apps/server `spkiFingerprint`).
pub fn fingerprint_of_spki(spki_der: &[u8]) -> String {
    let digest = Sha256::digest(spki_der);
    format!(
        "sha256:{}",
        base64::engine::general_purpose::STANDARD.encode(digest)
    )
}

/// The SPKI fingerprint of the first certificate in a PEM text, or why it could not be read.
pub fn spki_fingerprint(ca_pem: &str) -> Result<String, String> {
    let (_, pem) = x509_parser::pem::parse_x509_pem(ca_pem.as_bytes())
        .map_err(|error| format!("not a PEM certificate: {error}"))?;
    let certificate = pem
        .parse_x509()
        .map_err(|error| format!("not an X.509 certificate: {error}"))?;
    Ok(fingerprint_of_spki(
        certificate.tbs_certificate.subject_pki.raw,
    ))
}

/// `$XDG_CONFIG_HOME/linekeeper-up`, else `$HOME/.config/linekeeper-up`; None without a home (a
/// service account): the same folder `lkup setup` uses for its station node.
pub fn app_dir() -> Option<PathBuf> {
    app_dir_from(
        std::env::var_os("XDG_CONFIG_HOME").as_deref(),
        std::env::var_os("HOME").as_deref(),
    )
}

pub fn app_dir_from(
    xdg_config_home: Option<&std::ffi::OsStr>,
    home: Option<&std::ffi::OsStr>,
) -> Option<PathBuf> {
    if let Some(base) = xdg_config_home.filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(base).join(APP_FOLDER));
    }
    let home = home.filter(|v| !v.is_empty())?;
    Some(PathBuf::from(home).join(".config").join(APP_FOLDER))
}

pub fn load(dir: &Path) -> Option<TrustPin> {
    let text = std::fs::read_to_string(dir.join(TRUST_FILE)).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn save(dir: &Path, pin: &TrustPin) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let text = serde_json::to_string_pretty(pin).map_err(std::io::Error::other)?;
    // Write beside, then rename: a crash leaves the old pin or none, never half a file.
    let tmp = dir.join(format!("{TRUST_FILE}.tmp"));
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, dir.join(TRUST_FILE))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    const A: &str = "sha256:aaaa";
    const B: &str = "sha256:bbbb";

    #[test]
    fn first_run_pins_only_when_the_two_fingerprints_agree() {
        assert_eq!(decide(None, A, A), PinDecision::Pin);
        assert_eq!(decide(None, A, B), PinDecision::Mismatch);
    }

    #[test]
    fn a_pin_holds_and_never_moves_by_itself() {
        assert_eq!(decide(Some(A), A, A), PinDecision::Ok);
        assert_eq!(decide(Some(A), B, B), PinDecision::Changed);
        // The server names the pinned CA but serves another certificate file: red as well.
        assert_eq!(decide(Some(A), B, A), PinDecision::Changed);
        assert_eq!(decide(Some(A), A, B), PinDecision::Changed);
    }

    #[test]
    fn fingerprint_is_sha256_base64_as_the_server_writes_it() {
        // SHA-256 of nothing, standard base64 with padding (Buffer.toString("base64")).
        assert_eq!(
            fingerprint_of_spki(&[]),
            "sha256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU="
        );
        assert!(spki_fingerprint("not a certificate").is_err());
        assert!(
            spki_fingerprint("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n")
                .is_err()
        );
    }

    #[test]
    fn a_real_ca_gets_the_fingerprint_openssl_computes() {
        // `test_ca`: the SPKI hash worked out with openssl, independently of this code.
        assert_eq!(
            spki_fingerprint(crate::test_ca::CA_PEM).as_deref(),
            Ok(crate::test_ca::CA_FINGERPRINT)
        );
    }

    #[test]
    fn the_app_folder_follows_xdg_then_home() {
        assert_eq!(
            app_dir_from(Some(OsStr::new("/tmp/cfg")), Some(OsStr::new("/home/op"))),
            Some(PathBuf::from("/tmp/cfg/linekeeper-up"))
        );
        assert_eq!(
            app_dir_from(Some(OsStr::new("")), Some(OsStr::new("/home/op"))),
            Some(PathBuf::from("/home/op/.config/linekeeper-up"))
        );
        assert_eq!(
            app_dir_from(None, Some(OsStr::new("/home/op"))),
            Some(PathBuf::from("/home/op/.config/linekeeper-up"))
        );
        assert_eq!(app_dir_from(None, None), None);
        assert_eq!(app_dir_from(None, Some(OsStr::new(""))), None);
    }

    #[test]
    fn pin_round_trips_through_the_file() {
        let dir = std::env::temp_dir().join(format!("lkup-pin-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(load(&dir), None);
        let pin = TrustPin {
            fingerprint: A.into(),
            ca_pem: "-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----\n".into(),
            instance_id: "01M47Q".into(),
            pinned_at: 7,
        };
        save(&dir, &pin).unwrap();
        assert_eq!(load(&dir), Some(pin));
        assert!(!dir.join(format!("{TRUST_FILE}.tmp")).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
