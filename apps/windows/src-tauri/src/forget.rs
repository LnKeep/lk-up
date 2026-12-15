//! Forgetting the server (contracts §134). The app pins the plant CA on its first run (`pin.rs`) and
//! keeps its pairing under DPAPI (`store.rs`); a changed CA is a red lamp and a warning, never a
//! silent re-pin (§129). After a reinstall with a fresh data folder the server is another one, and
//! the only way out is a deliberate one: the person presses "Forget this server…", or the installer's
//! Finish page starts the app with `--invite` (the person who has just run the installer is the trust
//! anchor, the same trust as a first run). This module holds the two pure parts: when the app forgets
//! by itself, and what it deletes. Resetting the running state is `forget_now` in `lib.rs`.

use crate::health::Reason;
use crate::{pin, settings, store};
use std::io;
use std::path::Path;

/// The lamp reasons that say the server answering is not the one this app was set up with: the
/// certificate is not signed by the pinned CA, the instance id is another, or the server names
/// another CA. "Forget this server…" is offered for these, and for no other state.
pub fn server_changed(reason: Reason) -> bool {
    matches!(
        reason,
        Reason::Tls | Reason::InstanceChanged | Reason::FingerprintChanged
    )
}

/// Whether the app forgets the old server by itself: only when the launch brought an invite
/// (`--invite`, from the installer's Finish page or a second launch) **and** the server is not the
/// one the app was set up with. Without an invite it never does.
pub fn should_forget_for_invite(has_invite: bool, reason: Reason) -> bool {
    has_invite && server_changed(reason)
}

/// Removes a file; one that is not there is as good as removed.
fn remove_if_present(path: &Path) -> io::Result<()> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// Deletes what the app keeps about the server it was set up with, in `dir` (the app's folder):
/// the pin (`trust.json`) and the pairing (`station-node.bin`), with a half-written `.tmp` beside
/// either, and the id of the first task in `settings.json`, which is a work order of the old server.
/// The rest of `settings.json` (the port, the autostart switch) stays. Everything is tried even when
/// one step fails; the first error is returned. Files that are not there are fine.
pub fn forget_files(dir: &Path) -> io::Result<()> {
    let mut first_error = None;
    let mut note = |result: io::Result<()>| {
        if let Err(error) = result {
            first_error.get_or_insert(error);
        }
    };
    for name in [pin::TRUST_FILE, store::STATION_FILE] {
        note(remove_if_present(&dir.join(name)));
        note(remove_if_present(&dir.join(format!("{name}.tmp"))));
    }
    note(settings::forget_setup_task(dir));
    first_error.map_or(Ok(()), Err)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL_REASONS: [Reason; 8] = [
        Reason::Checking,
        Reason::Ok,
        Reason::Unreachable,
        Reason::Tls,
        Reason::InstanceChanged,
        Reason::BadResponse,
        Reason::PinMismatch,
        Reason::FingerprintChanged,
    ];

    /// A fresh folder under the system's temp directory, never the app's own.
    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("lkup-forget-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn only_an_invite_and_a_changed_server_make_the_app_forget_by_itself() {
        for reason in ALL_REASONS {
            // Without an invite the app never forgets, whatever the lamp says.
            assert!(!should_forget_for_invite(false, reason), "{reason:?}");
        }
        let forgets: Vec<Reason> = ALL_REASONS
            .into_iter()
            .filter(|reason| should_forget_for_invite(true, *reason))
            .collect();
        assert_eq!(
            forgets,
            [
                Reason::Tls,
                Reason::InstanceChanged,
                Reason::FingerprintChanged
            ]
        );
        // The button is offered in exactly the same three states.
        for reason in ALL_REASONS {
            assert_eq!(
                server_changed(reason),
                forgets.contains(&reason),
                "{reason:?}"
            );
        }
    }

    #[test]
    fn the_files_of_the_old_server_go_and_the_settings_stay() {
        let dir = temp_dir("files");
        for name in [
            pin::TRUST_FILE,
            store::STATION_FILE,
            "trust.json.tmp",
            "station-node.bin.tmp",
            "unrelated.txt",
        ] {
            std::fs::write(dir.join(name), b"x").unwrap();
        }
        std::fs::write(
            dir.join(settings::SETTINGS_FILE),
            r#"{"port":8421,"autostart":false,"setup_task_id":"01WO","from_a_newer_version":1}"#,
        )
        .unwrap();

        forget_files(&dir).unwrap();

        for gone in [
            pin::TRUST_FILE,
            store::STATION_FILE,
            "trust.json.tmp",
            "station-node.bin.tmp",
        ] {
            assert!(!dir.join(gone).exists(), "{gone} should be deleted");
        }
        assert!(dir.join("unrelated.txt").exists());
        let kept = settings::load(&dir);
        assert_eq!(kept.port, Some(8421));
        assert_eq!(kept.autostart, Some(false));
        assert_eq!(kept.setup_task_id, None);
        assert!(kept.other.contains_key("from_a_newer_version"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn nothing_to_forget_is_fine_and_creates_nothing() {
        // A folder with none of the files, and a folder that does not exist at all.
        let dir = temp_dir("absent");
        forget_files(&dir).unwrap();
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        let missing = dir.join("never-created");
        forget_files(&missing).unwrap();
        assert!(!missing.exists());
        // A second run after the first is as quiet.
        std::fs::write(dir.join(pin::TRUST_FILE), b"{}").unwrap();
        forget_files(&dir).unwrap();
        forget_files(&dir).unwrap();
        assert!(!dir.join(pin::TRUST_FILE).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn settings_without_a_first_task_are_not_rewritten() {
        let dir = temp_dir("settings");
        let text = "{\"port\": 8421}";
        std::fs::write(dir.join(settings::SETTINGS_FILE), text).unwrap();
        forget_files(&dir).unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join(settings::SETTINGS_FILE)).unwrap(),
            text
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
