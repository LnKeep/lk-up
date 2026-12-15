//! Step 2 of the setup (contracts §129, Window): are this PC's browsers going to trust the server?
//! The question goes to the OS trust store through a second HTTP client on schannel (`client.rs`,
//! `system_trust`), apart from the app's own pin, which works either way (decision 3). The installer
//! normally puts the CA into Trusted Root; when that did not work out, "Trust in this PC's browsers"
//! does it with one elevated `certutil -addstore Root`: the CA comes from `/api/trust/ca.crt`
//! through the pinned client (never from `%ProgramData%`), is checked against the pinned
//! fingerprint, is written to `%LOCALAPPDATA%\LineKeeper Up\ca.crt` and held there, unwritable,
//! for as long as the elevated program reads it, then the store is asked again.

use crate::elevate::{self, Elevated};
use crate::health::{self, Probe};
use crate::pin::{self, PinDecision};
use crate::{base_url, client, lock, set_os_trust};
use serde::Serialize;
use std::fs::File;
use std::io::Read;
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::AppHandle;

pub const CA_FILE: &str = "ca.crt";

/// How long `certutil` may take once the prompt is answered.
const CERTUTIL_TIMEOUT: Duration = Duration::from_secs(60);

/// `FILE_SHARE_READ`: others may read the file, nobody may write or delete it.
const FILE_SHARE_READ: u32 = 1;

/// The OS store's answer from one request: a TLS refusal is `false`, any answer over TLS is
/// `true` (the handshake succeeded, so the store accepts the certificate), no answer is `None`.
pub fn trusted_from_probe(probe: &Probe) -> Option<bool> {
    match probe {
        Probe::Tls(_) => Some(false),
        Probe::Unreachable(_) => None,
        Probe::Answered(_) | Probe::BadBody(_) | Probe::Status(_) => Some(true),
    }
}

/// `GET /api/health` through schannel: does Windows trust the server as a browser would?
pub async fn check(base_url: &str) -> Option<bool> {
    let client = client::system_trust().ok()?;
    trusted_from_probe(&health::probe(&client, base_url).await)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TrustOutcome {
    /// Added, and Windows now accepts the server.
    Trusted,
    /// Added (`certutil` exit 0), and Windows still does not accept the server's certificate.
    NotTrustedYet,
    /// Added, but the server stopped answering, so the store could not be asked again.
    AddedUnchecked,
    /// The UAC prompt was declined: nothing changed.
    Declined,
    Failed,
    TimedOut,
    /// The CA the server hands out is not the pinned one: nothing was written.
    Mismatch,
    NotPinned,
    /// The server did not hand out its certificate.
    Unreachable,
    /// `ca.crt` could not be written or held.
    WriteFailed,
}

/// What the window gets back from "Trust in this PC's browsers".
#[derive(Debug, Clone, Serialize)]
pub struct TrustReport {
    pub outcome: TrustOutcome,
    pub trusted_in_os: Option<bool>,
    pub exit_code: Option<u32>,
}

impl TrustReport {
    fn without_run(outcome: TrustOutcome) -> Self {
        Self {
            outcome,
            trusted_in_os: None,
            exit_code: None,
        }
    }
}

/// The decision before anything is written or elevated: only the pinned CA is ever installed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Precheck {
    Proceed,
    NotPinned,
    Mismatch,
}

pub fn precheck(pinned: Option<&str>, ca_fingerprint: &str, health_fingerprint: &str) -> Precheck {
    match pin::decide(pinned, ca_fingerprint, health_fingerprint) {
        PinDecision::Ok => Precheck::Proceed,
        _ if pinned.is_none() => Precheck::NotPinned,
        _ => Precheck::Mismatch,
    }
}

/// What the elevated `certutil` and the second look at the store come to.
pub fn outcome_after(launch: Elevated, recheck: Option<bool>) -> (TrustOutcome, Option<u32>) {
    match launch {
        Elevated::Exited(0) => match recheck {
            Some(true) => (TrustOutcome::Trusted, None),
            Some(false) => (TrustOutcome::NotTrustedYet, None),
            None => (TrustOutcome::AddedUnchecked, None),
        },
        Elevated::Exited(code) | Elevated::LaunchFailed(code) => (TrustOutcome::Failed, Some(code)),
        Elevated::Declined => (TrustOutcome::Declined, None),
        Elevated::TimedOut => (TrustOutcome::TimedOut, None),
    }
}

/// `ca.crt` as the elevated program will read it. The handle denies writes and deletes while it
/// lives, so what was checked is what `certutil` installs: a program of the same person cannot
/// swap the file between the check and the UAC prompt.
pub struct HeldCa {
    pub path: PathBuf,
    _file: File,
}

/// Writes the CA, reopens it with writes denied, and checks what is read back through that handle
/// against the pinned fingerprint.
pub fn hold_ca(dir: &Path, pem: &str, pinned: &str) -> Result<HeldCa, String> {
    std::fs::create_dir_all(dir).map_err(|error| error.to_string())?;
    let path = dir.join(CA_FILE);
    std::fs::write(&path, pem).map_err(|error| error.to_string())?;
    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(&path)
        .map_err(|error| error.to_string())?;
    let mut text = String::new();
    file.read_to_string(&mut text)
        .map_err(|error| error.to_string())?;
    match pin::spki_fingerprint(&text) {
        Ok(fingerprint) if fingerprint == pinned => Ok(HeldCa { path, _file: file }),
        Ok(_) => Err("the file on disk is not the pinned CA".into()),
        Err(error) => Err(error),
    }
}

/// "Trust in this PC's browsers": the whole flow, one UAC prompt at most.
pub async fn run(app: &AppHandle) -> TrustReport {
    let (pin, client, dir) = {
        let shared = lock(app);
        (
            shared.pin.clone(),
            shared.pinned_client.clone(),
            shared.app_dir.clone(),
        )
    };
    let base = base_url(app);
    let (Some(pin), Some(client)) = (pin, client) else {
        return TrustReport::without_run(TrustOutcome::NotPinned);
    };
    // The server's own word and its own CA file, both through the pinned client.
    let Probe::Answered(body) = health::probe(&client, &base).await else {
        return TrustReport::without_run(TrustOutcome::Unreachable);
    };
    let Ok(ca_pem) = health::fetch_ca(&client, &base).await else {
        return TrustReport::without_run(TrustOutcome::Unreachable);
    };
    let ca_fingerprint = pin::spki_fingerprint(&ca_pem).unwrap_or_default();
    match precheck(Some(&pin.fingerprint), &ca_fingerprint, &body.fingerprint) {
        Precheck::Proceed => {}
        Precheck::NotPinned => return TrustReport::without_run(TrustOutcome::NotPinned),
        Precheck::Mismatch => return TrustReport::without_run(TrustOutcome::Mismatch),
    }
    let Some(dir) = dir else {
        return TrustReport::without_run(TrustOutcome::WriteFailed);
    };
    let held = match hold_ca(&dir, &ca_pem, &pin.fingerprint) {
        Ok(held) => held,
        Err(error) => {
            eprintln!("could not hold ca.crt in {}: {error}", dir.display());
            return TrustReport::without_run(TrustOutcome::WriteFailed);
        }
    };
    let Some(args) = elevate::certutil_args(&held.path) else {
        return TrustReport::without_run(TrustOutcome::WriteFailed);
    };
    let certutil = elevate::system_tool("certutil.exe");
    let launch = tauri::async_runtime::spawn_blocking(move || {
        elevate::run(&certutil, &args, CERTUTIL_TIMEOUT)
    })
    .await
    .unwrap_or(Elevated::LaunchFailed(0));
    drop(held);
    let recheck = match launch {
        Elevated::Exited(_) => check(&base).await,
        _ => None,
    };
    set_os_trust(app, &base, recheck);
    let (outcome, exit_code) = outcome_after(launch, recheck);
    TrustReport {
        outcome,
        trusted_in_os: recheck,
        exit_code,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_ca::{CA_FINGERPRINT, CA_PEM};

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("lkup-trust-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn the_store_answers_trusted_not_trusted_or_nothing() {
        let body = health::HealthBody {
            version: "0.18.0".into(),
            instance_id: "A".into(),
            fingerprint: "sha256:x".into(),
            ..Default::default()
        };
        assert_eq!(trusted_from_probe(&Probe::Answered(body)), Some(true));
        // A 503 or a stray page still came over a handshake the store accepted.
        assert_eq!(trusted_from_probe(&Probe::Status(503)), Some(true));
        assert_eq!(trusted_from_probe(&Probe::BadBody("x".into())), Some(true));
        assert_eq!(
            trusted_from_probe(&Probe::Tls("not trusted".into())),
            Some(false)
        );
        assert_eq!(
            trusted_from_probe(&Probe::Unreachable("refused".into())),
            None
        );
    }

    #[test]
    fn only_the_pinned_ca_is_ever_installed() {
        let a = "sha256:aaaa";
        let b = "sha256:bbbb";
        assert_eq!(precheck(Some(a), a, a), Precheck::Proceed);
        assert_eq!(precheck(Some(a), b, a), Precheck::Mismatch);
        assert_eq!(precheck(Some(a), a, b), Precheck::Mismatch);
        assert_eq!(precheck(Some(a), b, b), Precheck::Mismatch);
        assert_eq!(precheck(None, a, a), Precheck::NotPinned);
    }

    #[test]
    fn every_way_the_elevated_run_can_end_has_an_outcome() {
        use TrustOutcome::*;
        assert_eq!(
            outcome_after(Elevated::Exited(0), Some(true)),
            (Trusted, None)
        );
        assert_eq!(
            outcome_after(Elevated::Exited(0), Some(false)),
            (NotTrustedYet, None)
        );
        assert_eq!(
            outcome_after(Elevated::Exited(0), None),
            (AddedUnchecked, None)
        );
        // certutil's exit code is an HRESULT: 0x80070005, access denied.
        assert_eq!(
            outcome_after(Elevated::Exited(0x8007_0005), Some(false)),
            (Failed, Some(0x8007_0005))
        );
        assert_eq!(
            outcome_after(Elevated::LaunchFailed(2), None),
            (Failed, Some(2))
        );
        assert_eq!(outcome_after(Elevated::Declined, None), (Declined, None));
        assert_eq!(outcome_after(Elevated::TimedOut, None), (TimedOut, None));
    }

    #[test]
    fn the_report_serializes_as_the_window_reads_it() {
        let report = TrustReport {
            outcome: TrustOutcome::NotTrustedYet,
            trusted_in_os: Some(false),
            exit_code: None,
        };
        let json = serde_json::to_value(&report).unwrap();
        assert_eq!(json["outcome"], "not_trusted_yet");
        assert_eq!(json["trusted_in_os"], false);
        assert!(json["exit_code"].is_null());
        let words: Vec<String> = [
            TrustOutcome::Trusted,
            TrustOutcome::AddedUnchecked,
            TrustOutcome::Declined,
            TrustOutcome::Failed,
            TrustOutcome::TimedOut,
            TrustOutcome::Mismatch,
            TrustOutcome::NotPinned,
            TrustOutcome::Unreachable,
            TrustOutcome::WriteFailed,
        ]
        .iter()
        .map(|o| {
            serde_json::to_value(o)
                .unwrap()
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect();
        assert_eq!(
            words,
            [
                "trusted",
                "added_unchecked",
                "declined",
                "failed",
                "timed_out",
                "mismatch",
                "not_pinned",
                "unreachable",
                "write_failed"
            ]
        );
    }

    #[test]
    fn the_held_file_is_the_pinned_ca_and_cannot_be_swapped() {
        let dir = temp_dir("hold");
        let held = hold_ca(&dir, CA_PEM, CA_FINGERPRINT).unwrap();
        assert_eq!(held.path, dir.join(CA_FILE));
        // Nobody can write or replace it while the elevated program may be reading it…
        assert!(std::fs::write(&held.path, "something else").is_err());
        assert!(std::fs::remove_file(&held.path).is_err());
        let other = dir.join("other.crt");
        std::fs::write(&other, CA_PEM).unwrap();
        assert!(std::fs::rename(&other, &held.path).is_err());
        // …and a reader can: Windows' own certutil, as a plain read (-dump changes nothing).
        let status = std::process::Command::new(elevate::system_tool("certutil.exe"))
            .arg("-dump")
            .arg(&held.path)
            .output()
            .unwrap();
        assert!(
            status.status.success(),
            "certutil -dump could not read the held file: {}",
            String::from_utf8_lossy(&status.stdout)
        );
        drop(held);
        assert!(std::fs::write(dir.join(CA_FILE), CA_PEM).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_file_that_is_not_the_pinned_ca_is_refused() {
        let dir = temp_dir("refuse");
        assert!(hold_ca(&dir, CA_PEM, "sha256:other").is_err());
        assert!(hold_ca(&dir, "not a certificate", CA_FINGERPRINT).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
