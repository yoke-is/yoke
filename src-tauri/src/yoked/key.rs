//! A node's own key: an Ed25519 pair made the first time it is needed and kept as its PKCS#8
//! document in that Mac's login Keychain. Only the public half leaves the Mac, in `Connected`
//! and as the `owner` in another Mac's `machine.json`.
//!
//! The key is this Mac's identity, not the install's: it stays in the Keychain when the node is
//! removed (its launchd agent unloaded, `~/.yoke/yoked` deleted), so a reinstall is still the
//! `owner` the Macs it paired with over SSH know. Nothing in Yoke deletes it; its item is
//! `is.yoke.node` / `node` (`SERVICE`, `ACCOUNT`).

use crate::keychain;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

const SERVICE: &str = "is.yoke.node";
const ACCOUNT: &str = "node";

/// This Mac's node key's public half, made the first time it is asked for. A key that is there
/// but can't be read is an error, never replaced by a new one.
pub fn own() -> Result<String, String> {
    // Two callers at once must not each make a key, the later one replacing the first.
    static MAKING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _held = MAKING.lock().unwrap_or_else(|e| e.into_inner());
    let refused = |code| format!("the Keychain refused this Mac's node key ({code})");
    let doc = match keychain::get(SERVICE, ACCOUNT).map_err(refused)? {
        Some(doc) => doc,
        None => {
            let doc = make()?;
            keychain::set(SERVICE, ACCOUNT, &doc).map_err(refused)?;
            doc
        }
    };
    public_of(&doc)
}

/// A new Ed25519 key as a PKCS#8 document.
fn make() -> Result<Vec<u8>, String> {
    let rng = ring::rand::SystemRandom::new();
    ring::signature::Ed25519KeyPair::generate_pkcs8(&rng)
        .map(|doc| doc.as_ref().to_vec())
        .map_err(|_| "couldn't make a node key".to_string())
}

/// The public half of a PKCS#8 Ed25519 key, in unpadded base64url.
fn public_of(doc: &[u8]) -> Result<String, String> {
    use ring::signature::KeyPair;
    let pair = ring::signature::Ed25519KeyPair::from_pkcs8(doc)
        .map_err(|_| "this Mac's node key isn't a valid Ed25519 key".to_string())?;
    Ok(URL_SAFE_NO_PAD.encode(pair.public_key().as_ref()))
}

/// Whether `key` is an Ed25519 public key in unpadded base64url.
pub fn valid(key: &str) -> bool {
    URL_SAFE_NO_PAD.decode(key).is_ok_and(|raw| raw.len() == 32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_node_key_is_ed25519_and_its_public_half_is_32_bytes_in_base64url() {
        let doc = make().unwrap();
        let public = public_of(&doc).unwrap();
        assert!(valid(&public));
        assert_eq!(public_of(&doc).unwrap(), public, "the same key every time");
        assert_ne!(public_of(&make().unwrap()).unwrap(), public);
        assert!(public_of(b"not a key").is_err());
        assert!(!valid("c2hvcnQ"), "5 bytes");
    }
}
