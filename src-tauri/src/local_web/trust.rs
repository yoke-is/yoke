//! Browser profiles store a non-exportable key or a wrapped key. Only a
//! fingerprint bound to this installation is saved on the host. A challenge
//! authorizes exactly one signed request, even when two tabs reload together.
use super::{random_key, unavailable};
use crate::{
    bridge::Result,
    store::{read_json, write_json},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::{hmac, signature};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
    time::{Duration, Instant},
};

const LIMIT: usize = 32;
const LIFETIME: Duration = Duration::from_secs(90);
pub(super) struct Browsers {
    file: PathBuf,
    secret: hmac::Key,
    trusted: Vec<String>,
    challenges: VecDeque<(Instant, String, String)>,
    pending: Option<Pending>,
}

struct Pending {
    started: Instant,
    browser: String,
    answer: Arc<OnceLock<bool>>,
}

impl Browsers {
    pub(super) fn new(dir: &Path, secret: &str) -> Self {
        let file = dir.join("local-web.browsers.json");
        let trusted = read_json(&file).ok().flatten().unwrap_or_default();
        Self {
            file,
            trusted,
            secret: hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes()),
            challenges: VecDeque::new(),
            pending: None,
        }
    }

    fn fingerprint(&self, browser: &str) -> String {
        URL_SAFE_NO_PAD.encode(hmac::sign(&self.secret, browser.as_bytes()).as_ref())
    }

    // WebKit cannot always clone a CryptoKey into IndexedDB. Bind its
    // encrypted PKCS#8 blob to this installation and this browser key.
    // This separate domain never produces an enrollment fingerprint.
    pub(super) fn wrapping_key(&self, browser: &str) -> String {
        URL_SAFE_NO_PAD
            .encode(hmac::sign(&self.secret, format!("wrap-v1:{browser}").as_bytes()).as_ref())
    }

    pub(super) fn valid(browser: &str) -> bool {
        browser.len() == 87
            && URL_SAFE_NO_PAD
                .decode(browser)
                .is_ok_and(|p| p.len() == 65 && p[0] == 4)
    }

    pub(super) fn remember(&mut self, browser: &str) -> Result<()> {
        if !Self::valid(browser) {
            return Err(unavailable());
        }
        let id = self.fingerprint(browser);
        let mut next = self.trusted.clone();
        next.retain(|v| *v != id);
        next.push(id);
        if next.len() > LIMIT {
            next.remove(0);
        }
        write_json(&self.file, &next)?;
        self.trusted = next;
        Ok(())
    }

    pub(super) fn forget(&mut self, browser: &str) -> Result<()> {
        let id = self.fingerprint(browser);
        let mut next = self.trusted.clone();
        next.retain(|v| *v != id);
        write_json(&self.file, &next)?;
        self.trusted = next;
        self.challenges.retain(|(_, b, _)| b != browser);
        if self.pending.as_ref().is_some_and(|p| p.browser == browser) {
            self.pending = None;
        }
        Ok(())
    }

    pub(super) fn challenge(&mut self, browser: &str) -> Option<String> {
        if !self.trusted.contains(&self.fingerprint(browser)) {
            return None;
        }
        let nonce = random_key().ok()?;
        if self.challenges.len() >= 128 {
            self.challenges.pop_front();
        }
        self.challenges
            .push_back((Instant::now(), browser.to_owned(), nonce.clone()));
        Some(nonce)
    }

    pub(super) fn verify(&mut self, browser: &str, nonce: &str, proof: &str, body: &[u8]) -> bool {
        let Some(i) = self
            .challenges
            .iter()
            .position(|(_, b, n)| b == browser && n == nonce)
        else {
            return false;
        };
        let (when, _, _) = self.challenges.remove(i).unwrap();
        if when.elapsed() > LIFETIME || !self.trusted.contains(&self.fingerprint(browser)) {
            return false;
        }
        let (Ok(key), Ok(sig)) = (
            URL_SAFE_NO_PAD.decode(browser),
            URL_SAFE_NO_PAD.decode(proof),
        ) else {
            return false;
        };
        let signed = [nonce.as_bytes(), b"\n", body].concat();
        signature::UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_FIXED, key)
            .verify(&signed, &sig)
            .is_ok()
    }

    // The UI callback can only answer its own request. Stop drops the pending
    // request with this listener, so a late response can never grant access.
    pub(super) fn request(&mut self, browser: &str) -> Option<Arc<OnceLock<bool>>> {
        if self
            .pending
            .as_ref()
            .is_some_and(|p| p.started.elapsed() < LIFETIME && p.answer.get().is_none())
        {
            return None;
        }
        let answer = Arc::new(OnceLock::new());
        self.pending = Some(Pending {
            started: Instant::now(),
            browser: browser.into(),
            answer: answer.clone(),
        });
        Some(answer)
    }

    pub(super) fn approved(&mut self, browser: &str) -> Result<Option<bool>> {
        let Some(p) = &self.pending else {
            return Ok(Some(false));
        };
        if p.browser != browser || p.started.elapsed() >= LIFETIME {
            return Ok(Some(false));
        }
        let Some(&approved) = p.answer.get() else {
            return Ok(None);
        };
        self.pending = None;
        if approved {
            self.remember(browser)?;
        }
        Ok(Some(approved))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::{
        rand::SystemRandom,
        signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING},
    };
    #[test]
    fn approvals_persist_and_requests_are_bound_to_one_payload() {
        let dir = tempfile::tempdir().unwrap();
        let rng = SystemRandom::new();
        let kind = &ECDSA_P256_SHA256_FIXED_SIGNING;
        let pkcs = EcdsaKeyPair::generate_pkcs8(kind, &rng).unwrap();
        let pair = EcdsaKeyPair::from_pkcs8(kind, pkcs.as_ref(), &rng).unwrap();
        let key = URL_SAFE_NO_PAD.encode(pair.public_key().as_ref());
        let proof = |nonce: &str| {
            URL_SAFE_NO_PAD.encode(
                pair.sign(&rng, format!("{nonce}\nread").as_bytes())
                    .unwrap()
                    .as_ref(),
            )
        };
        let mut store = Browsers::new(dir.path(), "mac");
        assert_ne!(store.fingerprint(&key), store.wrapping_key(&key));
        assert_ne!(
            store.wrapping_key(&key),
            Browsers::new(dir.path(), "other").wrapping_key(&key)
        );
        assert!(store.challenge(&key).is_none());
        let prompt = store.request(&key).unwrap();
        assert!(store.request(&key).is_none());
        assert_eq!(store.approved(&key).unwrap(), None);
        prompt.set(true).unwrap();
        assert_eq!(store.approved("other").unwrap(), Some(false));
        assert_eq!(store.approved(&key).unwrap(), Some(true));
        assert!(Browsers::new(dir.path(), "new secret")
            .challenge(&key)
            .is_none());
        let mut restored = Browsers::new(dir.path(), "mac");
        let a = restored.challenge(&key).unwrap();
        let b = restored.challenge(&key).unwrap();
        assert!(!restored.verify(&key, &b, &proof(&b), b"write"));
        assert!(restored.verify(&key, &a, &proof(&a), b"read"));
        assert!(!restored.verify(&key, &a, &proof(&a), b"read"));
        let c = restored.challenge(&key).unwrap();
        restored.forget(&key).unwrap();
        assert!(!restored.verify(&key, &c, &proof(&c), b"read"));
        assert!(Browsers::new(dir.path(), "mac").challenge(&key).is_none());
    }
}
