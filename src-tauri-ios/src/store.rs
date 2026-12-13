//! Where the pairing is kept: the Keychain on the phone, a fake in tests.

use crate::pairing::Paired;

/// One secret, read, written and forgotten whole.
pub trait Secret: Send + Sync {
    fn get(&self) -> Result<Option<Vec<u8>>, String>;
    fn set(&self, value: &[u8]) -> Result<(), String>;
    /// Forgetting one that isn't there is fine.
    fn delete(&self) -> Result<(), String>;
}

pub fn load(s: &dyn Secret) -> Result<Option<Paired>, String> {
    match s.get()? {
        None => Ok(None),
        Some(b) => serde_json::from_slice(&b)
            .map(Some)
            .map_err(|_| "The saved pairing couldn't be read. Pair again.".into()),
    }
}

pub fn save(s: &dyn Secret, p: &Paired) -> Result<(), String> {
    s.set(&serde_json::to_vec(p).map_err(|e| e.to_string())?)
}

pub fn forget(s: &dyn Secret) -> Result<(), String> {
    s.delete()
}

/// A generic password in the Keychain, readable only by this app, and not synced.
#[cfg(any(target_os = "ios", target_os = "macos"))]
pub struct Keychain {
    pub service: &'static str,
    pub account: &'static str,
}

/// `errSecItemNotFound`.
#[cfg(any(target_os = "ios", target_os = "macos"))]
const NOT_FOUND: i32 = -25300;

#[cfg(any(target_os = "ios", target_os = "macos"))]
impl Secret for Keychain {
    fn get(&self) -> Result<Option<Vec<u8>>, String> {
        use security_framework::passwords;
        match passwords::get_generic_password(self.service, self.account) {
            Ok(v) => Ok(Some(v)),
            Err(e) if e.code() == NOT_FOUND => Ok(None),
            Err(e) => Err(format!("The Keychain couldn't be read ({}).", e.code())),
        }
    }

    fn set(&self, value: &[u8]) -> Result<(), String> {
        security_framework::passwords::set_generic_password(self.service, self.account, value)
            .map_err(|e| format!("The Keychain couldn't save the pairing ({}).", e.code()))
    }

    fn delete(&self) -> Result<(), String> {
        use security_framework::passwords;
        match passwords::delete_generic_password(self.service, self.account) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == NOT_FOUND => Ok(()),
            Err(e) => Err(format!(
                "The Keychain couldn't forget the pairing ({}).",
                e.code()
            )),
        }
    }
}

#[cfg(test)]
pub mod fake {
    use super::Secret;
    use std::sync::Mutex;

    #[derive(Default)]
    pub struct Memory(pub Mutex<Option<Vec<u8>>>);

    impl Secret for Memory {
        fn get(&self) -> Result<Option<Vec<u8>>, String> {
            Ok(self.0.lock().unwrap().clone())
        }
        fn set(&self, value: &[u8]) -> Result<(), String> {
            *self.0.lock().unwrap() = Some(value.to_vec());
            Ok(())
        }
        fn delete(&self) -> Result<(), String> {
            *self.0.lock().unwrap() = None;
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paired() -> Paired {
        Paired {
            room: "r1".into(),
            key: "k".into(),
            relay: "https://yoke.is".into(),
        }
    }

    #[test]
    fn a_pairing_round_trips_and_unpair_forgets_it() {
        let s = fake::Memory::default();
        assert_eq!(load(&s), Ok(None));
        save(&s, &paired()).unwrap();
        assert_eq!(load(&s), Ok(Some(paired())));
        forget(&s).unwrap();
        assert_eq!(load(&s), Ok(None));
        forget(&s).unwrap();
    }

    #[test]
    fn a_damaged_saved_pairing_asks_to_pair_again() {
        let s = fake::Memory::default();
        s.set(b"not json").unwrap();
        assert!(load(&s).unwrap_err().contains("Pair again"));
    }
}
