//! The machine room's key and token. Pairing leaves them in `~/.yoke/yoked/handoff` (mode 0600),
//! because over SSH the login Keychain is usually locked; `yoked`, started in the person's own
//! session, moves them into the Keychain as the items' owner and deletes the file. If the
//! Keychain refuses, the file stays and `handoff.err` says why, for pairing to read.

use serde::Deserialize;
use std::fs;
use std::path::Path;

pub const SERVICE: &str = "is.yoke.yoked";
pub const KEY: &str = "room-key";
pub const TOKEN: &str = "machine-token";

/// Where the key and token live: the login Keychain, or a stand-in in tests.
pub trait Secrets {
    fn get(&self, account: &str) -> Result<Option<Vec<u8>>, i32>;
    fn set(&self, account: &str, secret: &[u8]) -> Result<(), i32>;
    fn delete(&self, account: &str) -> Result<(), i32>;
}

pub struct Keychain;

impl Secrets for Keychain {
    fn get(&self, account: &str) -> Result<Option<Vec<u8>>, i32> {
        crate::keychain::get(SERVICE, account)
    }
    fn set(&self, account: &str, secret: &[u8]) -> Result<(), i32> {
        crate::keychain::set(SERVICE, account, secret)
    }
    fn delete(&self, account: &str) -> Result<(), i32> {
        crate::keychain::delete(SERVICE, account)
    }
}

#[derive(Deserialize)]
struct Handoff {
    key: String,
    token: String,
}

/// What a start found.
#[derive(Debug, PartialEq, Eq)]
pub enum Keys {
    Ready {
        key: String,
        token: String,
    },
    /// Unpaired: no keys and no handoff file. Nothing to do, and launchd needn't try again.
    None,
    /// A handoff file the Keychain wouldn't take yet; the next start tries again.
    Waiting(String),
}

fn why(code: i32) -> String {
    match code {
        -25308 => format!(
            "The Keychain is locked (OSStatus {code}). Log in on this Mac to finish pairing."
        ),
        c => format!("The Keychain refused the pairing keys (OSStatus {c})."),
    }
}

/// Move a handoff file into `secrets` if there is one, then read the key and token.
pub fn take(dir: &Path, secrets: &dyn Secrets) -> Keys {
    let file = dir.join("handoff");
    let err = dir.join("handoff.err");
    if let Ok(bytes) = fs::read(&file) {
        let moved = match serde_json::from_slice::<Handoff>(&bytes) {
            Err(_) => Err("The pairing file isn't valid. Pair this Mac again.".to_string()),
            Ok(h) => secrets
                .set(KEY, h.key.as_bytes())
                .and_then(|()| secrets.set(TOKEN, h.token.as_bytes()))
                .map_err(why),
        };
        match moved {
            Ok(()) => {
                let _ = fs::remove_file(&file);
                let _ = fs::remove_file(&err);
            }
            Err(reason) => {
                let _ = fs::write(&err, format!("{reason}\n"));
                return Keys::Waiting(reason);
            }
        }
    }
    let read = |a| {
        secrets
            .get(a)
            .ok()
            .flatten()
            .and_then(|b| String::from_utf8(b).ok())
    };
    match (read(KEY), read(TOKEN)) {
        (Some(key), Some(token)) => Keys::Ready { key, token },
        _ => Keys::None,
    }
}

/// Unpaired by the owner (the relay closed with 4003): the key and token go.
pub fn forget(secrets: &dyn Secrets) {
    let _ = secrets.delete(KEY);
    let _ = secrets.delete(TOKEN);
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;

    /// A Keychain stand-in: refuses every write with `refuse` when set.
    #[derive(Default)]
    pub struct Fake {
        pub items: RefCell<HashMap<String, Vec<u8>>>,
        pub refuse: Option<i32>,
    }

    impl Secrets for Fake {
        fn get(&self, a: &str) -> Result<Option<Vec<u8>>, i32> {
            Ok(self.items.borrow().get(a).cloned())
        }
        fn set(&self, a: &str, s: &[u8]) -> Result<(), i32> {
            if let Some(c) = self.refuse {
                return Err(c);
            }
            self.items.borrow_mut().insert(a.into(), s.to_vec());
            Ok(())
        }
        fn delete(&self, a: &str) -> Result<(), i32> {
            self.items.borrow_mut().remove(a);
            Ok(())
        }
    }

    #[test]
    fn the_handoff_file_moves_into_the_keychain_and_is_deleted() {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join("handoff"), r#"{"key":"k","token":"t"}"#).unwrap();
        let kc = Fake::default();
        let want = Keys::Ready {
            key: "k".into(),
            token: "t".into(),
        };
        assert_eq!(take(d.path(), &kc), want);
        assert!(!d.path().join("handoff").exists());
        // The next start reads them from the Keychain.
        assert_eq!(take(d.path(), &kc), want);
    }

    #[test]
    fn a_refused_handoff_stays_with_the_reason_beside_it() {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join("handoff"), r#"{"key":"k","token":"t"}"#).unwrap();
        let kc = Fake {
            refuse: Some(-25308),
            ..Fake::default()
        };
        assert!(matches!(take(d.path(), &kc), Keys::Waiting(_)));
        assert!(d.path().join("handoff").exists());
        let err = fs::read_to_string(d.path().join("handoff.err")).unwrap();
        assert!(err.contains("Log in on this Mac"), "{err}");
    }

    #[test]
    fn unpaired_means_no_keys_and_nothing_to_wait_for() {
        let d = tempfile::tempdir().unwrap();
        let kc = Fake::default();
        kc.set(KEY, b"k").unwrap();
        kc.set(TOKEN, b"t").unwrap();
        forget(&kc);
        assert_eq!(take(d.path(), &kc), Keys::None);
    }
}
