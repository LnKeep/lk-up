//! The node identity (contracts §129, as `NodeIdentity` in LKUpKit): an Ed25519 key, a ULID node id,
//! the public key as `/api/pair` wants it and the proof of the key (contracts §128.3) that every
//! pairing carries.

use crate::store::StationNode;
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

/// The kind the app registers as.
pub const NODE_KIND: &str = "station";

/// A fresh key and node id, no session.
pub fn generate() -> StationNode {
    let key = SigningKey::generate(&mut rand_core::OsRng);
    StationNode {
        node_id: ulid::Ulid::new().to_string(),
        private_key: B64.encode(key.to_bytes()),
        token: None,
        person_id: None,
        paired_at: None,
    }
}

fn signing_key(node: &StationNode) -> Option<SigningKey> {
    let bytes = B64.decode(&node.private_key).ok()?;
    let bytes: [u8; 32] = bytes.try_into().ok()?;
    Some(SigningKey::from_bytes(&bytes))
}

/// Raw 32-byte public key, standard base64 — what `/api/pair` expects. None for a damaged key.
pub fn public_key_b64(node: &StationNode) -> Option<String> {
    signing_key(node).map(|key| B64.encode(key.verifying_key().to_bytes()))
}

/// The bytes a node signs to prove it holds its key (`nodeProofMessage` of packages/sync).
pub fn proof_message(node_id: &str, at: u64) -> String {
    format!("lkup-node-proof/1\n{node_id}\n{at}")
}

/// `{ at, sig }` for the `node_proof` of `/api/pair`: the server wants it when the invite re-binds
/// a node it already knows to another person; harmless otherwise.
pub fn proof(node: &StationNode, at: u64) -> Option<(u64, String)> {
    let key = signing_key(node)?;
    let sig = key.sign(proof_message(&node.node_id, at).as_bytes());
    Some((at, B64.encode(sig.to_bytes())))
}

/// This PC's name as the kernel knows it (`/proc/sys/kernel/hostname`), else `$HOSTNAME`, else "Linux".
pub fn hostname() -> String {
    let from_kernel = std::fs::read_to_string("/proc/sys/kernel/hostname")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    from_kernel
        .or_else(|| std::env::var("HOSTNAME").ok().filter(|s| !s.is_empty()))
        .unwrap_or_else(|| "Linux".into())
}

/// "Linux PC · <hostname>", the label the server shows for this node (the terminal setup uses the same).
pub fn label() -> String {
    format!("Linux PC · {}", hostname())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};

    #[test]
    fn a_fresh_node_has_a_ulid_and_a_32_byte_key_pair() {
        let node = generate();
        assert_eq!(node.node_id.len(), 26);
        assert!(node
            .node_id
            .chars()
            .all(|c| c.is_ascii_digit() || (c.is_ascii_uppercase() && !"ILOU".contains(c))));
        assert_eq!(B64.decode(&node.private_key).unwrap().len(), 32);
        let public = public_key_b64(&node).unwrap();
        assert_eq!(B64.decode(&public).unwrap().len(), 32);
        assert!(!node.is_paired());
        assert_ne!(generate().node_id, node.node_id);
    }

    #[test]
    fn proof_is_the_sync_message_signed_by_the_node_key() {
        let node = generate();
        let (at, sig) = proof(&node, 1_791_300_000_000).unwrap();
        assert_eq!(at, 1_791_300_000_000);
        let public: [u8; 32] = B64
            .decode(public_key_b64(&node).unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let verifying = VerifyingKey::from_bytes(&public).unwrap();
        let signature = Signature::from_slice(&B64.decode(sig).unwrap()).unwrap();
        let message = proof_message(&node.node_id, at);
        assert_eq!(
            message,
            format!("lkup-node-proof/1\n{}\n1791300000000", node.node_id)
        );
        assert!(verifying.verify(message.as_bytes(), &signature).is_ok());
        assert!(verifying.verify(b"something else", &signature).is_err());
    }

    #[test]
    fn a_damaged_key_yields_no_public_key_or_proof() {
        let mut node = generate();
        node.private_key = "short".into();
        assert_eq!(public_key_b64(&node), None);
        assert_eq!(proof(&node, 1), None);
    }

    #[test]
    fn label_names_the_pc() {
        assert!(label().starts_with("Linux PC · "));
        assert!(label().len() > "Linux PC · ".len());
        assert!(!hostname().contains('\n'));
    }
}
