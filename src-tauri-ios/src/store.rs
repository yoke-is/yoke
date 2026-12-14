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

/// A generic password in the Keychain, readable only by this app, kept on this
/// device only (no iCloud Keychain, no move to a new phone), and readable after
/// the first unlock. Like any Keychain item it outlives deleting the app, so the
/// first launch after a reinstall forgets it (`reinstall.rs`).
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
            Err(_) => Err("The Keychain couldn't be read.".into()),
        }
    }

    fn set(&self, value: &[u8]) -> Result<(), String> {
        use security_framework::access_control::{ProtectionMode, SecAccessControl};
        use security_framework::passwords::{self, PasswordOptions};
        let failed = |_| "The Keychain couldn't save the pairing.".to_string();
        let mut o = PasswordOptions::new_generic_password(self.service, self.account);
        o.set_access_control(
            SecAccessControl::create_with_protection(
                Some(ProtectionMode::AccessibleAfterFirstUnlockThisDeviceOnly),
                0,
            )
            .map_err(failed)?,
        );
        // Added fresh, so the item always carries this protection.
        self.delete()?;
        passwords::set_generic_password_options(value, o).map_err(failed)
    }

    fn delete(&self) -> Result<(), String> {
        use security_framework::passwords;
        match passwords::delete_generic_password(self.service, self.account) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == NOT_FOUND => Ok(()),
            Err(_) => Err("The Keychain couldn't forget the pairing.".into()),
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
            mac: Some("imac".into()),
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
    fn a_pairing_saved_before_macs_had_names_still_loads() {
        let s = fake::Memory::default();
        s.set(br#"{"room":"r1","key":"k","relay":"https://yoke.is"}"#)
            .unwrap();
        assert_eq!(load(&s).unwrap().unwrap().mac, None);
    }

    #[test]
    fn a_damaged_saved_pairing_asks_to_pair_again() {
        let s = fake::Memory::default();
        s.set(b"not json").unwrap();
        assert!(load(&s).unwrap_err().contains("Pair again"));
    }
}
