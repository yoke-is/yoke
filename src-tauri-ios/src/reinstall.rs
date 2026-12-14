//! Keychain items outlive deleting the app, but its own files don't. A marker file in the
//! app's storage tells a first launch after a reinstall apart from any later one, so a
//! reinstalled phone forgets the pairing and sign-in the deleted app left behind.

use crate::store::Secret;
use std::path::Path;

/// On the first launch of this install, forgets every secret in `secrets` and returns true.
/// Later launches find the marker and touch nothing. The marker is written before anything is
/// forgotten, so a marker that can't be written leaves everything in place instead of forgetting
/// it again at every launch; a secret that can't be forgotten removes the marker, so the next
/// launch tries again.
pub fn forget_previous_install(marker: &Path, secrets: &[&dyn Secret]) -> Result<bool, String> {
    if marker.exists() {
        return Ok(false);
    }
    let unwritable = |_| "This install couldn't be recorded.".to_string();
    if let Some(dir) = marker.parent() {
        std::fs::create_dir_all(dir).map_err(unwritable)?;
    }
    std::fs::write(marker, b"").map_err(unwritable)?;
    for s in secrets {
        if let Err(e) = s.delete() {
            let _ = std::fs::remove_file(marker);
            return Err(e);
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::fake::Memory;
    use std::path::PathBuf;

    fn dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("yoke-reinstall-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    fn saved(v: &[u8]) -> Memory {
        let m = Memory::default();
        m.set(v).unwrap();
        m
    }

    #[test]
    fn the_first_launch_after_a_reinstall_forgets_the_pairing_and_sign_in() {
        let d = dir("first");
        let marker = d.join("Application Support/installed");
        let (pairing, refresh) = (saved(b"pairing"), saved(b"refresh"));
        assert_eq!(
            forget_previous_install(&marker, &[&pairing, &refresh]),
            Ok(true)
        );
        assert_eq!(pairing.get().unwrap(), None);
        assert_eq!(refresh.get().unwrap(), None);
        assert!(marker.exists());
    }

    #[test]
    fn later_launches_keep_what_this_install_saved() {
        let d = dir("later");
        let marker = d.join("installed");
        let (pairing, refresh) = (Memory::default(), Memory::default());
        assert_eq!(
            forget_previous_install(&marker, &[&pairing, &refresh]),
            Ok(true)
        );
        pairing.set(b"paired now").unwrap();
        refresh.set(b"signed in now").unwrap();
        assert_eq!(
            forget_previous_install(&marker, &[&pairing, &refresh]),
            Ok(false)
        );
        assert_eq!(pairing.get().unwrap().as_deref(), Some(&b"paired now"[..]));
        assert_eq!(
            refresh.get().unwrap().as_deref(),
            Some(&b"signed in now"[..])
        );
    }

    #[test]
    fn a_marker_that_cannot_be_written_forgets_nothing() {
        let d = dir("unwritable");
        use std::os::unix::fs::PermissionsExt;
        // The marker's folder exists but is read-only, so writing the marker fails.
        std::fs::create_dir_all(&d).unwrap();
        std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o555)).unwrap();
        let marker = d.join("installed");
        let pairing = saved(b"pairing");
        assert_eq!(
            forget_previous_install(&marker, &[&pairing]),
            Err("This install couldn't be recorded.".into())
        );
        std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(pairing.get().unwrap().as_deref(), Some(&b"pairing"[..]));
    }

    /// A Keychain that refuses to delete.
    struct Stuck;
    impl Secret for Stuck {
        fn get(&self) -> Result<Option<Vec<u8>>, String> {
            Ok(Some(b"left".to_vec()))
        }
        fn set(&self, _: &[u8]) -> Result<(), String> {
            Ok(())
        }
        fn delete(&self) -> Result<(), String> {
            Err("The Keychain couldn't forget the pairing.".into())
        }
    }

    #[test]
    fn a_secret_that_cannot_be_forgotten_is_tried_again_next_launch() {
        let d = dir("stuck");
        let marker = d.join("installed");
        let pairing = saved(b"pairing");
        assert_eq!(
            forget_previous_install(&marker, &[&pairing, &Stuck]),
            Err("The Keychain couldn't forget the pairing.".into())
        );
        assert!(!marker.exists());
        let refresh = saved(b"refresh");
        assert_eq!(forget_previous_install(&marker, &[&refresh]), Ok(true));
        assert_eq!(refresh.get().unwrap(), None);
    }
}
