//! Where Memory's local caches live. Each signed-in person has their own folder,
//! `memory-accounts/<user id>/`, so one person on this Mac never sees what Memory kept for
//! another. Signed out, the store folder itself holds them, as it always has.
use crate::auth::LocalUser;
use std::path::{Path, PathBuf};

const PEOPLE: &str = "memory-accounts";
/// Left in `memory-accounts/` once the caches from before per-person folders have had their
/// one chance to move, so a later signed-out cache never moves into someone's folder.
const ADOPTED: &str = ".legacy-adopted";

/// What Memory says when a saved session hasn't been loaded yet this launch.
pub const UNRESOLVED: &str =
    "Memory opens once Yoke has loaded your sign-in. Try again in a moment.";

/// Whether `user` can name a folder: a Clerk id like `user_2abc`, nothing that could climb
/// out of `memory-accounts/` or hide as a dotfile.
pub fn safe(user: &str) -> bool {
    !user.is_empty()
        && user.len() <= 128
        && !user.starts_with('.')
        && user
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// The folder holding `user`'s Memory caches (its `memory/<project>.json`), or the store
/// folder's own when nobody is signed in.
pub fn root(store: &Path, user: Option<&str>) -> Result<PathBuf, String> {
    match user {
        None => Ok(store.to_path_buf()),
        Some(u) if safe(u) => Ok(store.join(PEOPLE).join(u)),
        Some(_) => Err("Memory can't be kept for this account on this Mac.".into()),
    }
}

/// The cache folder for whoever this Mac knows is signed in. Asks Clerk nothing: an
/// identity this launch hasn't loaded yet is refused rather than looked up.
pub fn current(store: &Path) -> Result<(PathBuf, LocalUser), String> {
    current_for(store, crate::auth::local_user())
}

fn current_for(store: &Path, who: LocalUser) -> Result<(PathBuf, LocalUser), String> {
    let dir = match &who {
        LocalUser::SignedOut => root(store, None)?,
        LocalUser::Known(user) => root(store, Some(user))?,
        LocalUser::Unresolved => return Err(UNRESOLVED.into()),
    };
    Ok((dir, who))
}

/// Caches kept before Memory had per-person folders (`<store>/memory/`) move, once, into the
/// first signed-in person's folder: they keep what they already paid Sparkle to read, and
/// removing or deleting their account clears it with the rest. Call with that person's
/// identity held, so nobody else can sign in while the folder moves.
pub fn adopt_legacy(store: &Path, user: &str) -> Result<(), String> {
    let dir = root(store, Some(user))?;
    let marker = store.join(PEOPLE).join(ADOPTED);
    if marker.exists() {
        return Ok(());
    }
    let failed = |e: std::io::Error| {
        eprintln!("yoke: couldn't move the earlier Memory cache: {e}");
        "Yoke couldn't move your earlier Memory on this Mac. Try again.".to_string()
    };
    std::fs::create_dir_all(&dir).map_err(failed)?;
    let legacy = store.join("memory");
    let target = dir.join("memory");
    if legacy.is_dir() && !target.exists() {
        // Same store folder, same filesystem: a rename, never a copy left behind.
        std::fs::rename(&legacy, &target).map_err(failed)?;
    }
    std::fs::write(&marker, "").map_err(failed)
}

/// Delete everything Memory kept on this Mac for `user`, and nothing anyone else's. Earlier
/// caches still waiting to move are theirs too, when they are the first to sign in.
pub fn clear(store: &Path, user: &str) -> Result<(), String> {
    let dir = root(store, Some(user))?;
    adopt_legacy(store, user)?;
    match std::fs::remove_dir_all(&dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => {
            eprintln!("yoke: couldn't remove {}: {e}", dir.display());
            Err("Yoke couldn't remove your Memory files on this Mac. Try again.".into())
        }
    }
}

/// Forget one project's kept Memory for everyone on this Mac (when it is opted out or
/// removed): the project's switch is this Mac's, not one person's.
pub fn forget_everywhere(store: &Path, project: &str) {
    crate::sparkle::forget(store, project);
    let Ok(people) = std::fs::read_dir(store.join(PEOPLE)) else {
        return;
    };
    for person in people.flatten() {
        let name = person.file_name();
        if name.to_str().is_some_and(safe) && person.path().is_dir() {
            crate::sparkle::forget(&person.path(), project);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sparkle::MemoryState;

    fn keep(dir: &Path, project: &str, text: &str) {
        let path = dir.join("memory").join(format!("{project}.json"));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let cache = serde_json::json!({"turn_ids": [], "moments": [{
            "id": text, "kind": "memory", "title": null, "text": text,
            "speaker": {"key": "k", "name": "n"}, "at": 0, "turn_ids": []
        }]});
        std::fs::write(path, cache.to_string()).unwrap();
    }

    fn seen(dir: &Path, project: &str) -> usize {
        match crate::sparkle::cached(dir, project) {
            MemoryState::Ready { moments, .. } => moments.len(),
            _ => 0,
        }
    }

    #[test]
    fn each_person_and_the_signed_out_mac_have_their_own_folder() {
        let store = tempfile::tempdir().unwrap();
        let s = store.path();
        let (ana, _) = current_for(s, LocalUser::Known("user_ana".into())).unwrap();
        let (bo, _) = current_for(s, LocalUser::Known("user_bo".into())).unwrap();
        let (nobody, _) = current_for(s, LocalUser::SignedOut).unwrap();
        assert_eq!(ana, s.join("memory-accounts/user_ana"));
        assert_eq!(nobody, s);
        keep(&ana, "p1", "ana's");
        assert_eq!(seen(&ana, "p1"), 1);
        assert_eq!(seen(&bo, "p1"), 0, "another person sees nothing of Ana's");
        assert_eq!(seen(&nobody, "p1"), 0, "signed out sees nothing of Ana's");
        keep(&nobody, "p1", "shared");
        assert_eq!(
            seen(&bo, "p1"),
            0,
            "a person doesn't fall back to the signed-out cache"
        );
    }

    #[test]
    fn an_unloaded_session_or_an_unsafe_id_gets_no_folder() {
        let store = tempfile::tempdir().unwrap();
        assert_eq!(
            current_for(store.path(), LocalUser::Unresolved).unwrap_err(),
            UNRESOLVED
        );
        for bad in [
            "",
            "..",
            ".hidden",
            "a/b",
            "../user_1",
            "user 1",
            &"x".repeat(129),
        ] {
            assert!(!safe(bad), "{bad:?}");
            assert!(root(store.path(), Some(bad)).is_err(), "{bad:?}");
            assert!(clear(store.path(), bad).is_err(), "{bad:?}");
        }
        assert!(safe("user_2abcXYZ-9"));
    }

    #[test]
    fn clearing_a_person_removes_only_their_folder() {
        let store = tempfile::tempdir().unwrap();
        let s = store.path();
        let ana = root(s, Some("user_ana")).unwrap();
        let bo = root(s, Some("user_bo")).unwrap();
        keep(&ana, "p1", "ana's");
        keep(&bo, "p1", "bo's");
        keep(s, "p1", "shared");
        clear(s, "user_ana").unwrap();
        assert!(!ana.exists());
        assert_eq!(seen(&bo, "p1"), 1);
        assert_eq!(seen(s, "p1"), 1);
        // Clearing again, or someone with nothing kept, is not an error.
        clear(s, "user_ana").unwrap();
        clear(s, "user_new").unwrap();
    }

    #[test]
    fn earlier_caches_move_once_into_the_first_signed_in_person_only() {
        let store = tempfile::tempdir().unwrap();
        let s = store.path();
        keep(s, "p1", "from before");
        let ana = root(s, Some("user_ana")).unwrap();
        let bo = root(s, Some("user_bo")).unwrap();
        adopt_legacy(s, "user_ana").unwrap();
        assert_eq!(seen(&ana, "p1"), 1, "the upgrader keeps what Memory found");
        assert_eq!(seen(s, "p1"), 0, "moved, not copied");
        // A cache made signed out afterwards is never adopted by anyone.
        keep(s, "p1", "signed out later");
        adopt_legacy(s, "user_bo").unwrap();
        adopt_legacy(s, "user_ana").unwrap();
        assert_eq!(seen(&bo, "p1"), 0, "a second person starts empty");
        assert_eq!(seen(s, "p1"), 1);
        assert_eq!(seen(&ana, "p1"), 1);
    }

    #[test]
    fn clearing_the_first_person_also_clears_earlier_caches_not_yet_moved() {
        let store = tempfile::tempdir().unwrap();
        let s = store.path();
        keep(s, "p1", "from before");
        clear(s, "user_ana").unwrap();
        assert_eq!(seen(s, "p1"), 0, "signed out no longer shows it");
        assert!(!root(s, Some("user_ana")).unwrap().exists());
    }

    #[test]
    fn opting_a_project_out_forgets_it_for_everyone_but_keeps_other_projects() {
        let store = tempfile::tempdir().unwrap();
        let s = store.path();
        let ana = root(s, Some("user_ana")).unwrap();
        let bo = root(s, Some("user_bo")).unwrap();
        for dir in [s, ana.as_path(), bo.as_path()] {
            keep(dir, "p1", "gone");
            keep(dir, "p2", "stays");
        }
        forget_everywhere(s, "p1");
        for dir in [s, ana.as_path(), bo.as_path()] {
            assert_eq!(seen(dir, "p1"), 0);
            assert_eq!(seen(dir, "p2"), 1);
        }
    }
}
