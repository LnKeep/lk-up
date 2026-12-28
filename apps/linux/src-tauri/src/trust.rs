//! Step 2 of the setup (contracts §197, after §129 "Window"): do the programs on this PC trust the
//! server? The question goes to the system trust store through a second HTTP client on the native
//! roots (`client.rs`, `system_trust`), apart from the app's own pin, which works either way
//! (decision 3). The packages normally put the CA there; when that did not work out, "Trust in this
//! PC's browsers" runs `lkup trust install --data-dir /var/lib/lkup --expect <pin>` through pkexec:
//! root reads the server's own `ca.crt`, refuses it unless its SPKI fingerprint is the pinned one,
//! writes the system anchor and the Firefox policy — then, as this person and without a prompt,
//! `lkup trust install --user --from <anchor>` for Chrome's database, and the store is asked again.
//! Nothing user-writable sits between the check and the install: the file root installs is the
//! server's, and `--expect` is the pin.

use crate::elevate::{self, Elevated};
use crate::health::{self, Probe};
use crate::pin::{self, PinDecision};
use crate::{base_url, client, lock, set_os_trust};
use serde::Serialize;
use std::path::PathBuf;
use std::time::Duration;

/// The service's data directory (`installers/linux/lkup.service`); the app never reads it, root does.
pub const DATA_DIR: &str = "/var/lib/lkup";

/// The one-time first invite the server writes on its first run; root reads it for the person.
pub const FIRST_INVITE_PATH: &str = "/var/lib/lkup/first-invite.txt";

/// Where `lkup trust install` puts the anchor on Debian/Ubuntu and on Fedora/RHEL (tools/cli).
pub const ANCHORS: [&str; 2] = [
    "/usr/local/share/ca-certificates/lkup-ca.crt",
    "/etc/pki/ca-trust/source/anchors/lkup-ca.crt",
];

/// How long the elevated install may take once the prompt is answered.
const INSTALL_TIMEOUT: Duration = Duration::from_secs(90);
/// How long certutil may take for the person's database.
const USER_TIMEOUT: Duration = Duration::from_secs(30);

/// The store's answer from one request: a TLS refusal is `false`, any answer over TLS is `true`
/// (the handshake succeeded, so the store accepts the certificate), no answer is `None`.
pub fn trusted_from_probe(probe: &Probe) -> Option<bool> {
    match probe {
        Probe::Tls(_) => Some(false),
        Probe::Unreachable(_) => None,
        Probe::Answered(_) | Probe::BadBody(_) | Probe::Status(_) => Some(true),
    }
}

/// `GET /api/health` through the native roots: does this PC's system store trust the server?
pub async fn check(base_url: &str) -> Option<bool> {
    let client = client::system_trust().ok()?;
    trusted_from_probe(&health::probe(&client, base_url).await)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TrustOutcome {
    /// Added, and the system store now accepts the server.
    Trusted,
    /// Added (`lkup trust install` exit 0), and the store still does not accept the server's certificate.
    NotTrustedYet,
    /// Added, but the server stopped answering, so the store could not be asked again.
    AddedUnchecked,
    /// The polkit prompt was declined: nothing changed.
    Declined,
    /// No authorization could be obtained (no polkit agent for this session, or a refused
    /// password): nothing changed.
    NotAuthorized,
    Failed,
    TimedOut,
    /// The CA the server hands out is not the pinned one: nothing was written.
    Mismatch,
    NotPinned,
    /// The server did not hand out its certificate.
    Unreachable,
    /// No `lkup` program on this PC (the lkup-server package is not installed).
    NotInstalled,
}

/// What the window gets back from "Trust in this PC's browsers".
#[derive(Debug, Clone, Serialize)]
pub struct TrustReport {
    pub outcome: TrustOutcome,
    pub trusted_in_os: Option<bool>,
    pub exit_code: Option<i32>,
    /// Chrome's database (`--user`): true added, false failed (no certutil), None not tried.
    pub user_store: Option<bool>,
}

impl TrustReport {
    fn without_run(outcome: TrustOutcome) -> Self {
        Self {
            outcome,
            trusted_in_os: None,
            exit_code: None,
            user_store: None,
        }
    }
}

/// The decision before anything is elevated: only the pinned CA is ever installed.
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

/// What the elevated install and the second look at the store come to.
pub fn outcome_after(launch: Elevated, recheck: Option<bool>) -> (TrustOutcome, Option<i32>) {
    match launch {
        Elevated::Exited(0) => match recheck {
            Some(true) => (TrustOutcome::Trusted, None),
            Some(false) => (TrustOutcome::NotTrustedYet, None),
            None => (TrustOutcome::AddedUnchecked, None),
        },
        Elevated::Exited(code) | Elevated::LaunchFailed(code) => (TrustOutcome::Failed, Some(code)),
        Elevated::Declined => (TrustOutcome::Declined, None),
        Elevated::NotAuthorized => (TrustOutcome::NotAuthorized, None),
        Elevated::TimedOut => (TrustOutcome::TimedOut, None),
    }
}

/// The anchor `lkup trust install` wrote, for the person's own store.
pub fn installed_anchor() -> Option<PathBuf> {
    ANCHORS.iter().map(PathBuf::from).find(|p| p.is_file())
}

/// "Trust in this PC's browsers": the whole flow, one polkit prompt at most.
pub async fn run(app: &tauri::AppHandle) -> TrustReport {
    let (pin, client) = {
        let shared = lock(app);
        (shared.pin.clone(), shared.pinned_client.clone())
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
    let Some(lkup) = elevate::lkup_path() else {
        return TrustReport::without_run(TrustOutcome::NotInstalled);
    };
    let expected = pin.fingerprint.clone();
    let program = lkup.clone();
    let launch = tauri::async_runtime::spawn_blocking(move || {
        elevate::run(
            &program,
            &[
                "trust",
                "install",
                "--data-dir",
                DATA_DIR,
                "--expect",
                &expected,
            ],
            INSTALL_TIMEOUT,
        )
    })
    .await
    .unwrap_or(Elevated::LaunchFailed(0));
    // Chrome's own database, as this person, only once the anchor exists.
    let user_store = if launch == Elevated::Exited(0) {
        installed_anchor().map(|anchor| {
            let anchor = anchor.to_string_lossy().into_owned();
            elevate::run_plain(
                &lkup,
                &["trust", "install", "--user", "--from", &anchor],
                USER_TIMEOUT,
            ) == Elevated::Exited(0)
        })
    } else {
        None
    };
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
        user_store,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_store_answers_trusted_not_trusted_or_nothing() {
        let body = health::HealthBody {
            version: "0.18.1".into(),
            instance_id: "A".into(),
            fingerprint: "sha256:x".into(),
            ..Default::default()
        };
        assert_eq!(trusted_from_probe(&Probe::Answered(body)), Some(true));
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
        // `lkup trust install` exits 1 on a fingerprint mismatch or a missing tool.
        assert_eq!(
            outcome_after(Elevated::Exited(1), Some(false)),
            (Failed, Some(1))
        );
        assert_eq!(
            outcome_after(Elevated::LaunchFailed(2), None),
            (Failed, Some(2))
        );
        assert_eq!(outcome_after(Elevated::Declined, None), (Declined, None));
        assert_eq!(
            outcome_after(Elevated::NotAuthorized, None),
            (NotAuthorized, None)
        );
        assert_eq!(outcome_after(Elevated::TimedOut, None), (TimedOut, None));
    }

    #[test]
    fn the_report_serializes_as_the_window_reads_it() {
        let report = TrustReport {
            outcome: TrustOutcome::NotTrustedYet,
            trusted_in_os: Some(false),
            exit_code: None,
            user_store: Some(true),
        };
        let json = serde_json::to_value(&report).unwrap();
        assert_eq!(json["outcome"], "not_trusted_yet");
        assert_eq!(json["trusted_in_os"], false);
        assert!(json["exit_code"].is_null());
        assert_eq!(json["user_store"], true);
        let words: Vec<String> = [
            TrustOutcome::Trusted,
            TrustOutcome::AddedUnchecked,
            TrustOutcome::Declined,
            TrustOutcome::NotAuthorized,
            TrustOutcome::Failed,
            TrustOutcome::TimedOut,
            TrustOutcome::Mismatch,
            TrustOutcome::NotPinned,
            TrustOutcome::Unreachable,
            TrustOutcome::NotInstalled,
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
                "not_authorized",
                "failed",
                "timed_out",
                "mismatch",
                "not_pinned",
                "unreachable",
                "not_installed"
            ]
        );
    }

    #[test]
    fn the_data_dir_and_the_anchors_are_the_packages_paths() {
        assert_eq!(DATA_DIR, "/var/lib/lkup");
        assert!(ANCHORS[0].ends_with("lkup-ca.crt"));
    }
}
