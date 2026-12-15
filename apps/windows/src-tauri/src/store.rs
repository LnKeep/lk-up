//! The station node on disk (contracts §129, "Pairing and session"): the node id, the Ed25519 key,
//! the bearer token and the person, as JSON encrypted with DPAPI for the current user
//! (`CryptProtectData`) in `%LOCALAPPDATA%\LineKeeper Up\station-node.bin`. Another Windows account,
//! or a copy of the file on another PC, cannot read it.

use serde::{Deserialize, Serialize};
use std::path::Path;

pub const STATION_FILE: &str = "station-node.bin";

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

/// DPAPI for the current user; the bytes come back only for this account on this PC.
pub mod dpapi {
    use std::io;
    use std::ptr;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    fn blob(data: &[u8]) -> CRYPT_INTEGER_BLOB {
        CRYPT_INTEGER_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr() as *mut u8,
        }
    }

    /// Copies the output blob into a Vec and frees it.
    ///
    /// # Safety
    /// `out` must have been filled by `CryptProtectData` or `CryptUnprotectData`.
    unsafe fn take(out: CRYPT_INTEGER_BLOB) -> Vec<u8> {
        let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        LocalFree(out.pbData as _);
        bytes
    }

    pub fn protect(plain: &[u8]) -> io::Result<Vec<u8>> {
        let input = blob(plain);
        let mut out = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: ptr::null_mut(),
        };
        // SAFETY: the blobs point at live memory for the call; the output is freed by `take`.
        let ok = unsafe {
            CryptProtectData(
                &input,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(unsafe { take(out) })
    }

    pub fn unprotect(cipher: &[u8]) -> io::Result<Vec<u8>> {
        let input = blob(cipher);
        let mut out = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: ptr::null_mut(),
        };
        // SAFETY: as in `protect`; the description pointer is not requested (null).
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                ptr::null_mut(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(unsafe { take(out) })
    }
}

/// The stored node, None when there is no file or it cannot be read or decrypted (another
/// account's file, a damaged one): the caller then starts a fresh node.
pub fn load(dir: &Path) -> Option<StationNode> {
    let cipher = std::fs::read(dir.join(STATION_FILE)).ok()?;
    let plain = dpapi::unprotect(&cipher).ok()?;
    serde_json::from_slice(&plain).ok()
}

pub fn save(dir: &Path, node: &StationNode) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let plain = serde_json::to_vec(node).map_err(std::io::Error::other)?;
    let cipher = dpapi::protect(&plain)?;
    let tmp = dir.join(format!("{STATION_FILE}.tmp"));
    std::fs::write(&tmp, cipher)?;
    std::fs::rename(&tmp, dir.join(STATION_FILE))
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

    #[test]
    fn dpapi_round_trips_and_hides_the_plain_text() {
        let plain = b"lkup station node";
        let cipher = dpapi::protect(plain).unwrap();
        assert_ne!(cipher.as_slice(), plain);
        assert!(!cipher.windows(plain.len()).any(|w| w == plain));
        assert_eq!(dpapi::unprotect(&cipher).unwrap(), plain);
        assert!(dpapi::unprotect(b"not a dpapi blob").is_err());
    }

    #[test]
    fn node_round_trips_through_the_file() {
        let dir = std::env::temp_dir().join(format!("lkup-store-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(load(&dir), None);
        let node = sample();
        save(&dir, &node).unwrap();
        let on_disk = std::fs::read(dir.join(STATION_FILE)).unwrap();
        assert!(
            !on_disk.windows(3).any(|w| w == b"tok"),
            "the token is encrypted"
        );
        assert_eq!(load(&dir), Some(node.clone()));
        assert_eq!(node.unpaired().token, None);
        assert_eq!(node.unpaired().node_id, node.node_id);
        assert!(!node.unpaired().is_paired());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
