//! The macOS Keychain's generic passwords, under the `security-framework` names the callers use.
//! Yoke runs on macOS; the crate also builds on Linux so CI can run clippy on every PR, and there
//! the Keychain holds nothing: a read finds no item and a write fails.

#[cfg(target_os = "macos")]
pub use security_framework::passwords;

#[cfg(not(target_os = "macos"))]
pub mod passwords {
    /// `errSecItemNotFound`, which callers treat as "nothing saved".
    const NOT_FOUND: i32 = -25300;
    /// `errSecUnimplemented`.
    const UNIMPLEMENTED: i32 = -4;

    /// A Keychain call's failure, by its OSStatus code.
    #[derive(Debug)]
    pub struct Error(i32);

    impl Error {
        pub fn code(&self) -> i32 {
            self.0
        }
    }

    pub fn get_generic_password(_service: &str, _account: &str) -> Result<Vec<u8>, Error> {
        Err(Error(NOT_FOUND))
    }

    pub fn set_generic_password(
        _service: &str,
        _account: &str,
        _password: &[u8],
    ) -> Result<(), Error> {
        Err(Error(UNIMPLEMENTED))
    }

    pub fn delete_generic_password(_service: &str, _account: &str) -> Result<(), Error> {
        Err(Error(NOT_FOUND))
    }
}

#[cfg(all(test, not(target_os = "macos")))]
mod tests {
    use super::passwords;

    #[test]
    fn off_macos_a_read_finds_nothing_and_a_write_fails() {
        assert_eq!(
            passwords::get_generic_password("s", "a")
                .unwrap_err()
                .code(),
            -25300
        );
        assert_eq!(
            passwords::delete_generic_password("s", "a")
                .unwrap_err()
                .code(),
            -25300
        );
        assert!(passwords::set_generic_password("s", "a", b"x").is_err());
    }
}
