//! The station node on disk (contracts §197, after §129 "Pairing and session"): the node id, the
//! Ed25519 key, the bearer token and the person, as JSON in
//! `$XDG_CONFIG_HOME/linekeeper-up/station-node.json`, mode 0600 in a 0700 folder. The account's
//! home is the boundary here, as DPAPI's "this account only" is on Windows: another account on this
//! PC cannot read it; the file is not encrypted (there is no per-account key on a plain desktop
//! without a running secret service, and the pairing is what the token is worth: revocable from the
//! web app under Settings → People).

use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;

pub const STATION_FILE: &str = "station-node.json";

/// What the app is to the server: a node of kind `station`, paired or not.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StationNode {
    /// ULID, what `POST /api/pair` registers.
    pub node_id: String,
    /// The 32-byte Ed25519 private key, standard base64.
    pub private_key: String,
    /// The bearer token of the session, None until paired (or after a refusal).
    pub token: Option<String>,
    /// The person the node is bound to, None until paired.
    pub person_id: Option<String>,
    /// Unix ms of the pairing.
    pub paired_at: Option<u64>,
}

impl StationNode {
    pub fn is_paired(&self) -> bool {
        self.token.is_some()
    }

    /// The same key and node, no session (a token the server no longer knows).
    pub fn unpaired(&self) -> StationNode {
        StationNode {
            node_id: self.node_id.clone(),
            private_key: self.private_key.clone(),
            token: None,
            person_id: None,
            paired_at: None,
        }
    }
}

/// The stored node, None when there is no file or it cannot be read (a damaged one): the caller
/// then starts a fresh node.
pub fn load(dir: &Path) -> Option<StationNode> {
    let text = fs::read_to_string(dir.join(STATION_FILE)).ok()?;
    serde_json::from_str(&text).ok()
}

/// Written beside and renamed, 0600 in a 0700 folder: a crash leaves the old file or none.
pub fn save(dir: &Path, node: &StationNode) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    let text = serde_json::to_string_pretty(node).map_err(std::io::Error::other)?;
    let tmp = dir.join(format!("{STATION_FILE}.tmp"));
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)?;
    file.write_all(text.as_bytes())?;
    file.write_all(b"\n")?;
    file.sync_all()?;
    drop(file);
    // An existing file keeps a wider mode across the rename; set it on the temporary one too.
    fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600))?;
    fs::rename(&tmp, dir.join(STATION_FILE))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> StationNode {
        StationNode {
            node_id: "01M47QHGCYZ84RQ15ANZSVSH8N".into(),
            private_key: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".into(),
            token: Some("tok".into()),
            person_id: Some("01PERSON".into()),
            paired_at: Some(7),
        }
    }

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("lkup-store-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn node_round_trips_through_the_file_as_this_accounts_own() {
        let dir = temp_dir("roundtrip");
        assert_eq!(load(&dir), None);
        let node = sample();
        save(&dir, &node).unwrap();
        assert_eq!(load(&dir), Some(node.clone()));
        let mode = fs::metadata(dir.join(STATION_FILE))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "the file is this account's only");
        let dir_mode = fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700);
        assert!(!dir.join(format!("{STATION_FILE}.tmp")).exists());
        assert_eq!(node.unpaired().token, None);
        assert_eq!(node.unpaired().node_id, node.node_id);
        assert!(!node.unpaired().is_paired());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_damaged_file_is_no_node_and_a_rewrite_narrows_the_mode() {
        let dir = temp_dir("damaged");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(STATION_FILE), "{ not json").unwrap();
        assert_eq!(load(&dir), None);
        fs::set_permissions(dir.join(STATION_FILE), fs::Permissions::from_mode(0o644)).unwrap();
        save(&dir, &sample()).unwrap();
        let mode = fs::metadata(dir.join(STATION_FILE))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
        let _ = fs::remove_dir_all(&dir);
    }
}
