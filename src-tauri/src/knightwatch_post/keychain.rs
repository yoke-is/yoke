//! A credential imported by the operator's helper must also be readable by signed Yoke.
//! Only the installed Yoke executable may read it; the importing helper needs no read access.
use super::{Result, ACCOUNT, SERVICE};
use core_foundation::{
    array::{CFArray, CFArrayRef},
    base::{CFType, CFTypeRef, TCFType},
    boolean::CFBoolean,
    data::CFData,
    dictionary::CFDictionary,
    string::{CFString, CFStringRef},
};
#[cfg(not(test))]
use security_framework_sys::keychain_item::SecItemAdd;
use security_framework_sys::{
    base::{errSecDuplicateItem, errSecItemNotFound},
    item::{
        kSecAttrAccount, kSecAttrService, kSecClass, kSecClassGenericPassword, kSecReturnData,
        kSecUseAuthenticationUI, kSecValueData,
    },
    keychain_item::SecItemCopyMatching,
};
use std::{ffi::CString, os::unix::ffi::OsStrExt, path::Path};
#[cfg(test)]
use tests::duplicate_item as SecItemAdd;

// The legacy login-Keychain access-list functions aren't wrapped by security-framework.
// The returned Security objects are owned CFTypes; no password is passed to these functions.
#[link(name = "Security", kind = "framework")]
unsafe extern "C" {
    fn SecTrustedApplicationCreateFromPath(
        path: *const std::ffi::c_char,
        result: *mut CFTypeRef,
    ) -> i32;
    fn SecAccessCreate(
        description: CFStringRef,
        applications: CFArrayRef,
        result: *mut CFTypeRef,
    ) -> i32;
    static kSecAttrAccess: CFStringRef;
    static kSecUseAuthenticationUIFail: CFStringRef;
}

fn trusted(path: &Path) -> Result<CFType> {
    let path = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| "The Yoke executable path is invalid.")?;
    let mut result = std::ptr::null();
    // SAFETY: CString lives through the call. A successful create returns a new owned
    // Security CFType in result.
    let status = unsafe { SecTrustedApplicationCreateFromPath(path.as_ptr(), &mut result) };
    if status != 0 || result.is_null() {
        return Err("The Keychain could not identify the trusted executable.");
    }
    // SAFETY: the successful create transferred exactly one retained reference.
    Ok(unsafe { CFType::wrap_under_create_rule(result) })
}

pub(super) fn access(yoke: &Path) -> Result<CFType> {
    if !yoke.is_absolute() || !yoke.is_file() {
        return Err("Choose the installed Yoke executable before provisioning.");
    }
    let applications = CFArray::from_CFTypes(&[trusted(yoke)?]);
    let label = CFString::new("Yoke Knightwatch GitHub App");
    let mut result = std::ptr::null();
    // SAFETY: the label and array of live SecTrustedApplication objects outlive this call;
    // result receives a retained SecAccess object on success.
    let status = unsafe {
        SecAccessCreate(
            label.as_concrete_TypeRef(),
            applications.as_concrete_TypeRef(),
            &mut result,
        )
    };
    if status != 0 || result.is_null() {
        return Err("The Keychain access list could not be created.");
    }
    // SAFETY: the successful create transferred exactly one retained reference.
    Ok(unsafe { CFType::wrap_under_create_rule(result) })
}

fn query() -> Vec<(CFString, CFType)> {
    // SAFETY: all keys and the class value are constant CFStrings exported by Security.
    unsafe {
        vec![
            (
                CFString::wrap_under_get_rule(kSecClass),
                CFString::wrap_under_get_rule(kSecClassGenericPassword).into_CFType(),
            ),
            (
                CFString::wrap_under_get_rule(kSecAttrService),
                CFString::new(SERVICE).into_CFType(),
            ),
            (
                CFString::wrap_under_get_rule(kSecAttrAccount),
                CFString::new(ACCOUNT).into_CFType(),
            ),
        ]
    }
}

pub(super) fn load() -> Result<Option<Vec<u8>>> {
    let mut query = query();
    // SAFETY: constant Security keys and values are retained by the CF wrappers. Background
    // reads fail rather than opening a password/authorization dialog over the person's work.
    unsafe {
        query.extend([
            (
                CFString::wrap_under_get_rule(kSecReturnData),
                CFBoolean::from(true).into_CFType(),
            ),
            (
                CFString::wrap_under_get_rule(kSecUseAuthenticationUI),
                CFString::wrap_under_get_rule(kSecUseAuthenticationUIFail).into_CFType(),
            ),
        ]);
    }
    let query = CFDictionary::from_CFType_pairs(&query);
    let mut result = std::ptr::null();
    // SAFETY: the query asks only for one generic-password data value. A successful call
    // returns a retained CF object; the expected type is checked before its bytes are read.
    let status = unsafe { SecItemCopyMatching(query.as_concrete_TypeRef(), &mut result) };
    if status == errSecItemNotFound {
        return Ok(None);
    }
    if status != 0 || result.is_null() {
        return Err("The GitHub App credential is unavailable in the Keychain.");
    }
    // SAFETY: the successful copy transferred exactly one retained reference.
    let object = unsafe { CFType::wrap_under_create_rule(result) };
    let data = object
        .downcast::<CFData>()
        .ok_or("The GitHub App credential has an unexpected type.")?;
    Ok(Some(data.bytes().to_vec()))
}

pub(super) fn store(bytes: &[u8], access: CFType) -> Result<()> {
    let query = query();
    // SAFETY: both keys are constant CFStrings exported by Security; the get-rule wrappers
    // retain them, while the owned access/data values stay alive in attributes.
    let attributes = unsafe {
        vec![
            (CFString::wrap_under_get_rule(kSecAttrAccess), access),
            (
                CFString::wrap_under_get_rule(kSecValueData),
                CFData::from_buffer(bytes).into_CFType(),
            ),
        ]
    };
    let mut adding = query.clone();
    adding.extend(attributes.clone());
    let adding = CFDictionary::from_CFType_pairs(&adding);
    // SAFETY: the dictionary contains valid generic-password attributes; no result is asked
    // for. The operation atomically saves credential data and its explicit access list.
    let status = unsafe { SecItemAdd(adding.as_concrete_TypeRef(), std::ptr::null_mut()) };
    if status == errSecDuplicateItem {
        return Err("Delete the existing Keychain item first, then provision again.");
    }
    if status == 0 {
        Ok(())
    } else {
        Err("The GitHub App credential could not be saved in the Keychain.")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    // Replace only the write entry point: regression tests never touch a Keychain item.
    pub(super) unsafe fn duplicate_item(
        _: core_foundation::dictionary::CFDictionaryRef,
        _: *mut CFTypeRef,
    ) -> i32 {
        errSecDuplicateItem
    }

    #[test]
    fn duplicate_item_is_refused_without_updating_it() {
        let result = store(
            b"dummy credential",
            CFString::new("dummy access").into_CFType(),
        );
        assert_eq!(
            result,
            Err("Delete the existing Keychain item first, then provision again.")
        );
    }

    #[test]
    fn builds_a_scoped_access_object_without_touching_any_keychain_item() {
        assert!(access(Path::new("/usr/bin/true")).is_ok());
        assert!(access(Path::new("relative-app")).is_err());
        assert!(access(Path::new("/does-not-exist/yoke")).is_err());
    }
}
