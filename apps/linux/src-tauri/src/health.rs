//! The lamp from `GET /api/health` (contracts §129, Tray): green while the server answers with the
//! expected instance id and the pinned CA, grey while it does not answer, red on a TLS error, another
//! instance or another CA. No session is needed; the poll runs every few seconds for as long as the
//! app lives. Until the CA is pinned (`pin.rs`) the probe goes through the unverified client and the
//! lamp follows the pin rule instead.

use crate::pin::{self, PinDecision};
use serde::{Deserialize, Serialize};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// The server's address for a port: `127.0.0.1` is in the SAN, `localhost` is not (decision
/// 2026-09-26). The port is the setting of `settings.json` (8420 unless the service listens on
/// another), so the lamp, the pairing and the admin calls all follow it.
pub fn base_url_for(port: u16) -> String {
    format!("https://127.0.0.1:{port}")
}

/// How often the lamp is refreshed.
pub const POLL_INTERVAL: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Lamp {
    Green,
    Grey,
    Red,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    /// Before the first answer.
    Checking,
    Ok,
    /// Connection refused, timed out, or the server answered with an error status.
    Unreachable,
    /// The TLS handshake failed: with a pin, the server's chain is not signed by the pinned CA.
    Tls,
    /// The server answers, but with an instance id other than the one seen first.
    InstanceChanged,
    /// A 200 that is not the health JSON.
    BadResponse,
    /// First run: the CA on `/api/trust/ca.crt` is not the one `/api/health` names; nothing pinned.
    PinMismatch,
    /// The server names a CA other than the pinned one; the pin stays, the lamp is red.
    FingerprintChanged,
}

/// What the window and the tray show; serialized as-is to the webview (`src/health.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HealthState {
    pub lamp: Lamp,
    pub reason: Reason,
    pub version: Option<String>,
    pub instance_id: Option<String>,
    /// The CA fingerprint the server names (`/api/health`, or `/api/trust/ca.crt` on the first run).
    pub fingerprint: Option<String>,
    /// The pinned CA fingerprint, None until the first run pinned one.
    pub pinned: Option<String>,
    pub detail: Option<String>,
    pub checked_at: Option<u64>,
    /// The journal's high-water mark (`seq_high` of `/api/health`), None before an answer.
    pub seq_high: Option<u64>,
    /// How far the journal has been exported (the Overview's "Journal exported up to #N").
    pub journal_exported_seq: Option<u64>,
    /// Unix ms of the last journal export; None = never exported, or no answer yet.
    pub journal_exported_at: Option<u64>,
}

impl HealthState {
    pub fn checking() -> Self {
        Self {
            lamp: Lamp::Grey,
            reason: Reason::Checking,
            version: None,
            instance_id: None,
            fingerprint: None,
            pinned: None,
            detail: None,
            checked_at: None,
            seq_high: None,
            journal_exported_seq: None,
            journal_exported_at: None,
        }
    }
}

/// The part of `GET /api/health` the lamp reads (contracts: `HealthResponse` in apps/server).
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct HealthBody {
    pub version: String,
    pub instance_id: String,
    pub fingerprint: String,
    #[serde(default)]
    pub seq_high: Option<u64>,
    #[serde(default)]
    pub journal_exported_seq: Option<u64>,
    #[serde(default)]
    pub journal_exported_at: Option<u64>,
}

/// What one request produced, before the lamp rule is applied.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Probe {
    Answered(HealthBody),
    /// The server answered 200 with something that is not the health JSON.
    BadBody(String),
    /// An error status (503 while restoring, 404 from something else on the port).
    Status(u16),
    /// Could not connect, or the request timed out.
    Unreachable(String),
    /// The TLS handshake failed.
    Tls(String),
}

/// The lamp rule. `expected` is the instance id the CA was pinned from (`pin.rs`; the first good
/// answer before a pin exists); `pinned` is the pinned CA fingerprint. A different id or a different
/// CA afterwards is red, never a silent re-bind or re-pin.
pub fn lamp_for(
    probe: &Probe,
    expected: Option<&str>,
    pinned: Option<&str>,
    now_ms: u64,
) -> HealthState {
    let mut state = HealthState::checking();
    state.checked_at = Some(now_ms);
    state.pinned = pinned.map(str::to_string);
    match probe {
        Probe::Answered(body) => {
            state.version = Some(body.version.clone());
            state.instance_id = Some(body.instance_id.clone());
            state.fingerprint = Some(body.fingerprint.clone());
            state.seq_high = body.seq_high;
            state.journal_exported_seq = body.journal_exported_seq;
            state.journal_exported_at = body.journal_exported_at;
            // With a pin, the TLS layer already accepted the chain of the pinned CA: the CA in use
            // is the pinned one, and only the fingerprint the server names can disagree.
            let decision = pin::decide(pinned, pinned.unwrap_or(""), &body.fingerprint);
            match (expected, decision) {
                (Some(id), _) if id != body.instance_id => {
                    state.lamp = Lamp::Red;
                    state.reason = Reason::InstanceChanged;
                    state.detail = Some(format!("expected instance {id}"));
                }
                (_, PinDecision::Changed) => {
                    state.lamp = Lamp::Red;
                    state.reason = Reason::FingerprintChanged;
                    state.detail = Some(format!(
                        "pinned {}, the server names {}",
                        pinned.unwrap_or("?"),
                        body.fingerprint
                    ));
                }
                _ => {
                    state.lamp = Lamp::Green;
                    state.reason = Reason::Ok;
                }
            }
        }
        Probe::BadBody(detail) => {
            state.reason = Reason::BadResponse;
            state.detail = Some(detail.clone());
        }
        Probe::Status(code) => {
            state.reason = Reason::Unreachable;
            state.detail = Some(format!("HTTP {code}"));
        }
        Probe::Unreachable(detail) => {
            state.reason = Reason::Unreachable;
            state.detail = Some(detail.clone());
        }
        Probe::Tls(detail) => {
            state.lamp = Lamp::Red;
            state.reason = Reason::Tls;
            state.detail = Some(detail.clone());
        }
    }
    state
}

/// The first run, before a pin exists: the CA fetched from `/api/trust/ca.crt` against the
/// fingerprint `/api/health` names (`pin::decide`). Green only when the two agree; the caller then
/// pins the CA.
pub fn lamp_for_first_run(
    body: &HealthBody,
    ca_fingerprint: Result<String, String>,
    now_ms: u64,
) -> HealthState {
    let mut state = lamp_for(&Probe::Answered(body.clone()), None, None, now_ms);
    match ca_fingerprint {
        Ok(fp) => match pin::decide(None, &fp, &body.fingerprint) {
            PinDecision::Pin => {}
            _ => {
                state.lamp = Lamp::Red;
                state.reason = Reason::PinMismatch;
                state.detail = Some(format!("/api/trust/ca.crt is {fp}"));
            }
        },
        Err(detail) => {
            state.lamp = Lamp::Grey;
            state.reason = Reason::BadResponse;
            state.detail = Some(format!("/api/trust/ca.crt: {detail}"));
        }
    }
    state
}

/// Tells a TLS failure from a plain connection failure by the words in the error chain: reqwest
/// reports both as "connect" errors; rustls names the peer certificate (the native roots and the pin alike)
/// ("…issued by an authority that is not trusted", "The target principal name is incorrect").
pub fn is_tls_error(chain: &str) -> bool {
    let text = chain.to_ascii_lowercase();
    [
        "certificate",
        "tls",
        "ssl",
        "handshake",
        "schannel",
        "not trusted",
        "authority",
        "principal name",
        "unknownissuer",
        "notvalidforname",
    ]
    .iter()
    .any(|needle| text.contains(needle))
}

/// The error and every source under it, joined, for the classification and the detail text.
pub fn error_chain(error: &dyn std::error::Error) -> String {
    let mut parts = vec![error.to_string()];
    let mut source = error.source();
    while let Some(inner) = source {
        parts.push(inner.to_string());
        source = inner.source();
    }
    parts.dedup();
    parts.join(": ")
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// One `GET /api/health`, classified.
pub async fn probe(client: &reqwest::Client, base_url: &str) -> Probe {
    let url = format!("{}/api/health", base_url.trim_end_matches('/'));
    let response = match client.get(&url).send().await {
        Ok(response) => response,
        Err(error) => {
            let chain = error_chain(&error);
            return if is_tls_error(&chain) {
                Probe::Tls(chain)
            } else {
                Probe::Unreachable(chain)
            };
        }
    };
    let status = response.status();
    if !status.is_success() {
        return Probe::Status(status.as_u16());
    }
    match response.json::<HealthBody>().await {
        Ok(body) => Probe::Answered(body),
        Err(error) => Probe::BadBody(error_chain(&error)),
    }
}

/// `GET /api/trust/ca.crt`: the CA certificate, PEM. The first run reads it through the unverified
/// client; what it is worth is decided by its fingerprint against `/api/health` (`pin::decide`).
pub async fn fetch_ca(client: &reqwest::Client, base_url: &str) -> Result<String, String> {
    let url = format!("{}/api/trust/ca.crt", base_url.trim_end_matches('/'));
    let response = client
        .get(&url)
        .send()
        .await
        .map_err(|error| error_chain(&error))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("HTTP {}", status.as_u16()));
    }
    response.text().await.map_err(|error| error_chain(&error))
}

#[cfg(test)]
mod tests {
    use super::*;

    const FP: &str = "sha256:abc";

    fn body(instance: &str) -> HealthBody {
        HealthBody {
            version: "0.18.0".into(),
            instance_id: instance.into(),
            fingerprint: FP.into(),
            ..HealthBody::default()
        }
    }

    #[test]
    fn first_answer_is_green_and_binds_nothing_yet() {
        let state = lamp_for(&Probe::Answered(body("A")), None, None, 7);
        assert_eq!(state.lamp, Lamp::Green);
        assert_eq!(state.reason, Reason::Ok);
        assert_eq!(state.version.as_deref(), Some("0.18.0"));
        assert_eq!(state.instance_id.as_deref(), Some("A"));
        assert_eq!(state.fingerprint.as_deref(), Some(FP));
        assert_eq!(state.pinned, None);
        assert_eq!(state.checked_at, Some(7));
    }

    #[test]
    fn same_instance_stays_green_another_goes_red() {
        assert_eq!(
            lamp_for(&Probe::Answered(body("A")), Some("A"), Some(FP), 1).lamp,
            Lamp::Green
        );
        let other = lamp_for(&Probe::Answered(body("B")), Some("A"), Some(FP), 1);
        assert_eq!(other.lamp, Lamp::Red);
        assert_eq!(other.reason, Reason::InstanceChanged);
        assert_eq!(other.instance_id.as_deref(), Some("B"));
    }

    #[test]
    fn another_ca_than_the_pinned_one_is_red_and_the_pin_stays() {
        let state = lamp_for(
            &Probe::Answered(body("A")),
            Some("A"),
            Some("sha256:other"),
            1,
        );
        assert_eq!(
            (state.lamp, state.reason),
            (Lamp::Red, Reason::FingerprintChanged)
        );
        assert_eq!(state.pinned.as_deref(), Some("sha256:other"));
        assert_eq!(state.fingerprint.as_deref(), Some(FP));
        assert!(state.detail.unwrap().contains("sha256:other"));
    }

    #[test]
    fn first_run_pins_only_an_agreeing_ca() {
        let ok = lamp_for_first_run(&body("A"), Ok(FP.into()), 1);
        assert_eq!((ok.lamp, ok.reason), (Lamp::Green, Reason::Ok));
        let mismatch = lamp_for_first_run(&body("A"), Ok("sha256:other".into()), 1);
        assert_eq!(
            (mismatch.lamp, mismatch.reason),
            (Lamp::Red, Reason::PinMismatch)
        );
        assert_eq!(mismatch.fingerprint.as_deref(), Some(FP));
        let unreadable = lamp_for_first_run(&body("A"), Err("HTTP 404".into()), 1);
        assert_eq!(
            (unreadable.lamp, unreadable.reason),
            (Lamp::Grey, Reason::BadResponse)
        );
    }

    #[test]
    fn no_answer_is_grey_tls_is_red() {
        let down = lamp_for(
            &Probe::Unreachable("connection refused".into()),
            Some("A"),
            Some(FP),
            1,
        );
        assert_eq!((down.lamp, down.reason), (Lamp::Grey, Reason::Unreachable));
        let restoring = lamp_for(&Probe::Status(503), Some("A"), Some(FP), 1);
        assert_eq!(
            (restoring.lamp, restoring.reason),
            (Lamp::Grey, Reason::Unreachable)
        );
        assert_eq!(restoring.detail.as_deref(), Some("HTTP 503"));
        let tls = lamp_for(&Probe::Tls("not trusted".into()), None, Some(FP), 1);
        assert_eq!((tls.lamp, tls.reason), (Lamp::Red, Reason::Tls));
        let odd = lamp_for(&Probe::BadBody("missing field".into()), None, None, 1);
        assert_eq!((odd.lamp, odd.reason), (Lamp::Grey, Reason::BadResponse));
    }

    #[test]
    fn tls_errors_are_told_by_their_words() {
        assert!(is_tls_error(
            "error sending request: client error (Connect): \
             The certificate chain was issued by an authority that is not trusted."
        ));
        assert!(is_tls_error(
            "error sending request: client error (Connect): invalid peer certificate: UnknownIssuer"
        ));
        assert!(is_tls_error("TLS handshake failed"));
        // The sentences of other TLS stacks, kept so a moved error text still classifies.
        assert!(is_tls_error(
            "error sending request: client error (Connect): The certificate chain was issued by \
             an authority that is not trusted. (os error -2146893019)"
        ));
        assert!(is_tls_error(
            "client error (Connect): The target principal name is incorrect. (os error -2146893022)"
        ));
        assert_eq!(base_url_for(8420), "https://127.0.0.1:8420");
        assert_eq!(base_url_for(9443), "https://127.0.0.1:9443");
        assert!(!is_tls_error(
            "error sending request: client error (Connect): tcp connect error: \
             No connection could be made because the target machine actively refused it."
        ));
        assert!(!is_tls_error("operation timed out"));
    }

    #[test]
    fn state_serializes_for_the_webview() {
        let state = lamp_for(&Probe::Answered(body("A")), None, Some(FP), 5);
        let json = serde_json::to_value(&state).unwrap();
        assert_eq!(json["lamp"], "green");
        assert_eq!(json["reason"], "ok");
        assert_eq!(json["pinned"], FP);
        assert_eq!(json["checked_at"], 5);
        let changed = lamp_for(&Probe::Answered(body("B")), Some("A"), None, 5);
        assert_eq!(
            serde_json::to_value(&changed).unwrap()["reason"],
            "instance_changed"
        );
        let other_ca = lamp_for_first_run(&body("A"), Ok("sha256:x".into()), 5);
        assert_eq!(
            serde_json::to_value(&other_ca).unwrap()["reason"],
            "pin_mismatch"
        );
    }

    #[test]
    fn health_body_reads_the_server_json() {
        let json = r#"{"version":"0.18.0","schema_v":1,"instance_id":"01M47Q","epoch":"01M47R",
            "fingerprint":"sha256:x","mode":"authority","seq_high":5,"journal_exported_seq":5,
            "journal_exported_at":null,"log_floor_seq":0,"min_client_version":"0.2.0"}"#;
        let body: HealthBody = serde_json::from_str(json).unwrap();
        assert_eq!(body.version, "0.18.0");
        assert_eq!(body.instance_id, "01M47Q");
        assert_eq!(body.fingerprint, "sha256:x");
        assert_eq!(body.seq_high, Some(5));
        assert_eq!(body.journal_exported_seq, Some(5));
        assert_eq!(body.journal_exported_at, None);
    }

    #[test]
    fn the_journal_numbers_reach_the_window() {
        let body = HealthBody {
            seq_high: Some(9),
            journal_exported_seq: Some(7),
            journal_exported_at: Some(1_700_000_000_000),
            ..body("A")
        };
        let state = lamp_for(&Probe::Answered(body), Some("A"), Some(FP), 1);
        let json = serde_json::to_value(&state).unwrap();
        assert_eq!(json["seq_high"], 9);
        assert_eq!(json["journal_exported_seq"], 7);
        assert_eq!(json["journal_exported_at"], 1_700_000_000_000u64);
        // An older server that does not say: the fields are null, nothing else changes.
        let old: HealthBody =
            serde_json::from_str(r#"{"version":"0.2.0","instance_id":"A","fingerprint":"x"}"#)
                .unwrap();
        assert_eq!((old.seq_high, old.journal_exported_at), (None, None));
    }
}
