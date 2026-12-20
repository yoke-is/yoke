//! A node's own key: an Ed25519 pair made the first time it is needed and kept as its PKCS#8
//! document in that Mac's login Keychain. Only the public half and signatures leave the node,
//! in `Connected`, as the `owner` in another Mac's `machine.json`, and to the project server.
//!
//! The key is this Mac's identity, not the install's: it stays in the Keychain when the node is
//! removed (its launchd agent unloaded, `~/.yoke/yoked` deleted), so a reinstall is still the
//! `owner` the Macs it paired with over SSH know. Only [`NodeKey::replace`], on unpairing,
//! changes it; nothing in Yoke deletes it. Its item is `SERVICE` / `ACCOUNT`: `is.yoke.node` /
//! `node`, or `is.yoke.node.dev` for a development build.

use crate::keychain;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::signature::{Ed25519KeyPair, KeyPair};

/// A development build keeps its key apart, so it never pairs or signs as the released node.
const SERVICE: &str = if cfg!(debug_assertions) {
    "is.yoke.node.dev"
} else {
    "is.yoke.node"
};
const ACCOUNT: &str = "node";
/// `errSecInteractionNotAllowed`: with prompts turned off, what a locked Keychain answers.
const LOCKED: i32 = -25308;

/// Why the node key couldn't be had.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeyError {
    /// The Keychain is locked: wait for the person to unlock it, never ask them.
    Locked,
    Failed(String),
}

impl std::fmt::Display for KeyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            KeyError::Locked => f.write_str("the login Keychain is locked"),
            KeyError::Failed(e) => f.write_str(e),
        }
    }
}

/// The node key, read once and held by the node to sign with.
pub struct NodeKey {
    pair: Ed25519KeyPair,
    public: String,
}

/// Held while the node reads, makes or replaces its key, so the Keychain and the node never end
/// up holding different keys.
static MAKING: std::sync::Mutex<()> = std::sync::Mutex::new(());

impl NodeKey {
    /// This Mac's node key, made the first time. Never asks the person: a locked Keychain is
    /// [`KeyError::Locked`], and a key that is there but can't be read is never replaced.
    pub fn load() -> Result<NodeKey, KeyError> {
        let _held = MAKING.lock().unwrap_or_else(|e| e.into_inner());
        let refused = |code| match code {
            LOCKED => KeyError::Locked,
            code => KeyError::Failed(format!("the Keychain refused this Mac's node key ({code})")),
        };
        let doc = match keychain::get(SERVICE, ACCOUNT).map_err(refused)? {
            Some(doc) => doc,
            None => {
                let doc = make().map_err(KeyError::Failed)?;
                keychain::set(SERVICE, ACCOUNT, &doc).map_err(refused)?;
                doc
            }
        };
        NodeKey::from_pkcs8(&doc).map_err(KeyError::Failed)
    }

    /// A new key in place of this Mac's, for a node unpaired from its server: the server never
    /// takes a revoked key again, so pairing again needs a new one.
    pub fn replace() -> Result<NodeKey, KeyError> {
        let _held = MAKING.lock().unwrap_or_else(|e| e.into_inner());
        let doc = make().map_err(KeyError::Failed)?;
        keychain::set(SERVICE, ACCOUNT, &doc).map_err(|code| match code {
            LOCKED => KeyError::Locked,
            code => KeyError::Failed(format!("the Keychain refused a new node key ({code})")),
        })?;
        NodeKey::from_pkcs8(&doc).map_err(KeyError::Failed)
    }

    fn from_pkcs8(doc: &[u8]) -> Result<NodeKey, String> {
        let pair = Ed25519KeyPair::from_pkcs8(doc)
            .map_err(|_| "this Mac's node key isn't a valid Ed25519 key".to_string())?;
        let public = URL_SAFE_NO_PAD.encode(pair.public_key().as_ref());
        Ok(NodeKey { pair, public })
    }

    /// The public half, in unpadded base64url.
    pub fn public(&self) -> &str {
        &self.public
    }

    /// The Ed25519 signature of `message`, in unpadded base64url.
    pub fn sign(&self, message: &str) -> String {
        URL_SAFE_NO_PAD.encode(self.pair.sign(message.as_bytes()).as_ref())
    }

    /// Whether `sig` is this key's signature of `message`, as [`NodeKey::sign`] gives it.
    pub fn signed(&self, message: &str, sig: &str) -> bool {
        let public = ring::signature::UnparsedPublicKey::new(
            &ring::signature::ED25519,
            self.pair.public_key().as_ref(),
        );
        URL_SAFE_NO_PAD
            .decode(sig)
            .is_ok_and(|sig| public.verify(message.as_bytes(), &sig).is_ok())
    }

    /// The server's id for this key: `n-` and the first 8 bytes of the SHA-256 of its public
    /// half as text, in hex.
    pub fn id(&self) -> String {
        node_id(&self.public)
    }
}

/// The server's id for the node whose public key is `key`.
pub fn node_id(key: &str) -> String {
    use sha2::Digest;
    let d = sha2::Sha256::digest(key.as_bytes());
    format!(
        "n-{}",
        d[..8]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    )
}

/// This Mac's node key's public half, made the first time it is asked for. A key that is there
/// but can't be read is an error, never replaced by a new one.
pub fn own() -> Result<String, String> {
    NodeKey::load().map(|k| k.public).map_err(|e| e.to_string())
}

/// A new Ed25519 key as a PKCS#8 document.
fn make() -> Result<Vec<u8>, String> {
    let rng = ring::rand::SystemRandom::new();
    ring::signature::Ed25519KeyPair::generate_pkcs8(&rng)
        .map(|doc| doc.as_ref().to_vec())
        .map_err(|_| "couldn't make a node key".to_string())
}

/// The public half of a PKCS#8 Ed25519 key, in unpadded base64url.
#[cfg(test)]
fn public_of(doc: &[u8]) -> Result<String, String> {
    NodeKey::from_pkcs8(doc).map(|k| k.public)
}

#[cfg(test)]
pub(crate) fn for_test() -> NodeKey {
    NodeKey::from_pkcs8(&make().unwrap()).unwrap()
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

    #[test]
    fn a_signature_verifies_under_the_public_half_and_the_id_is_the_servers() {
        let k = for_test();
        let sig = URL_SAFE_NO_PAD
            .decode(k.sign("yoke-node-connect/1\nu\nn\nnonce"))
            .unwrap();
        let public = URL_SAFE_NO_PAD.decode(k.public()).unwrap();
        let v = ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, public);
        assert!(v.verify(b"yoke-node-connect/1\nu\nn\nnonce", &sig).is_ok());
        assert!(v.verify(b"another message", &sig).is_err());
        // relay/src/nodes.ts `nodeId` on the same text: n- and 16 hex digits.
        assert_eq!(node_id("abc"), "n-ba7816bf8f01cfea");
    }

    #[test]
    #[cfg(debug_assertions)]
    fn a_development_build_keeps_its_key_under_its_own_service() {
        assert_eq!(
            SERVICE, "is.yoke.node.dev",
            "tests build with debug assertions"
        );
    }
}
