//! Generic passwords in the macOS login Keychain, written from Yoke's own process so each
//! item's access list trusts the signed app. Errors carry only the OSStatus code, never the
//! secret. Other systems have no Keychain: there nothing is found and nothing can be saved,
//! which lets the crate build and lint on Linux.

/// `errSecItemNotFound`.
const NOT_FOUND: i32 = -25300;

/// The item's bytes, or `None` when there is no such item.
pub fn get(service: &str, account: &str) -> Result<Option<Vec<u8>>, i32> {
    match imp::get(service, account) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(NOT_FOUND) => Ok(None),
        Err(code) => Err(code),
    }
}

/// Save `secret` under `service` and `account`, replacing any item there.
pub fn set(service: &str, account: &str, secret: &[u8]) -> Result<(), i32> {
    imp::set(service, account, secret)
}

/// Delete the item; there being none already is not an error.
pub fn delete(service: &str, account: &str) -> Result<(), i32> {
    match imp::delete(service, account) {
        Err(code) if code != NOT_FOUND => Err(code),
        _ => Ok(()),
    }
}

/// Whether an item exists, without reading the secret.
pub fn exists(service: &str, account: &str) -> Result<bool, i32> {
    match imp::exists(service, account) {
        Err(NOT_FOUND) => Ok(false),
        other => other,
    }
}

/// From here on, refuse a Keychain read or write that would ask the person at the screen: a
/// process nobody is watching would wait on that window for good.
pub fn never_ask() {
    #[cfg(target_os = "macos")]
    if let Ok(lock) =
        security_framework::os::macos::keychain::SecKeychain::disable_user_interaction()
    {
        // Dropping the lock lets windows through again.
        std::mem::forget(lock);
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use security_framework::item::{ItemClass, ItemSearchOptions};
    use security_framework::passwords;

    pub fn get(service: &str, account: &str) -> Result<Vec<u8>, i32> {
        passwords::get_generic_password(service, account).map_err(|e| e.code())
    }

    pub fn set(service: &str, account: &str, secret: &[u8]) -> Result<(), i32> {
        passwords::set_generic_password(service, account, secret).map_err(|e| e.code())
    }

    pub fn delete(service: &str, account: &str) -> Result<(), i32> {
        passwords::delete_generic_password(service, account).map_err(|e| e.code())
    }

    pub fn exists(service: &str, account: &str) -> Result<bool, i32> {
        ItemSearchOptions::new()
            .class(ItemClass::generic_password())
            .service(service)
            .account(account)
            .load_attributes(true)
            .search()
            .map(|r| !r.is_empty())
            .map_err(|e| e.code())
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use super::NOT_FOUND;

    /// `errSecUnimplemented`: there is no Keychain to write to.
    const UNIMPLEMENTED: i32 = -4;

    pub fn get(_: &str, _: &str) -> Result<Vec<u8>, i32> {
        Err(NOT_FOUND)
    }

    pub fn set(_: &str, _: &str, _: &[u8]) -> Result<(), i32> {
        Err(UNIMPLEMENTED)
    }

    pub fn delete(_: &str, _: &str) -> Result<(), i32> {
        Err(NOT_FOUND)
    }

    pub fn exists(_: &str, _: &str) -> Result<bool, i32> {
        Ok(false)
    }
}
