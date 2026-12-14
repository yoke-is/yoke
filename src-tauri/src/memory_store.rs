//! Where Memory's local caches live. Each signed-in person has their own folder,
//! `memory-accounts/<user id>/`, so one person on this Mac never sees what Memory kept for
//! another. Signed out, the store folder itself holds them, as it always has.
use crate::auth::LocalUser;
use std::path::{Path, PathBuf};

const PEOPLE: &str = "memory-accounts";
/// Left in `memory-accounts/` once the caches from before per-person folders are gone, so a
/// later signed-out cache is never removed by someone signing in.
const LEGACY_REMOVED: &str = ".legacy-removed";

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

/// Caches kept before Memory had per-person folders (`<store>/memory/`) are removed, once,
/// the first time anyone signed in reads or clears Memory. They were shared by everyone on
/// this Mac, so they belong to no one person; Memory reads them again from Sparkle. A failure
/// is logged and left for the next try: it never stops a Memory read.
pub fn drop_legacy(store: &Path) {
    let marker = store.join(PEOPLE).join(LEGACY_REMOVED);
    if marker.exists() {
        return;
    }
    let legacy = store.join("memory");
    match std::fs::remove_dir_all(&legacy) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            eprintln!(
                "yoke: couldn't remove the earlier Memory cache {}: {e}",
                legacy.display()
            );
            return;
        }
    }
    let wrote =
        std::fs::create_dir_all(store.join(PEOPLE)).and_then(|()| std::fs::write(&marker, ""));
    if let Err(e) = wrote {
        eprintln!("yoke: couldn't record that the earlier Memory cache is gone: {e}");
    }
}

/// Delete everything Memory kept on this Mac for `user`, and nothing anyone else's.
pub fn clear(store: &Path, user: &str) -> Result<(), String> {
    remove_person(store, user)?
        .map_err(|_| "Yoke couldn't remove your Memory files on this Mac. Try again.".into())
}

/// [`clear`] once `user`'s account is deleted: they are signed out by then and can't try
/// again here, so a failure says where the files are instead.
pub fn clear_deleted(store: &Path, user: &str) -> Result<(), String> {
    remove_person(store, user)?.map_err(|dir| {
        format!(
            "Yoke couldn't remove your Memory files from this Mac. To remove them, delete the folder {} in Finder.",
            dir.display()
        )
    })
}

/// Remove `user`'s folder: `Err` for an id that can't name one, `Ok(Err(folder))` when the
/// folder is still there.
fn remove_person(store: &Path, user: &str) -> Result<Result<(), PathBuf>, String> {
    let dir = root(store, Some(user))?;
    drop_legacy(store);
    Ok(match std::fs::remove_dir_all(&dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => {
            eprintln!("yoke: couldn't remove {}: {e}", dir.display());
            Err(dir)
        }
    })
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
        // A Mac whose earlier caches are already gone: its signed-out cache is no one's.
        drop_legacy(s);
        keep(s, "p1", "signed out");
        clear(s, "user_ana").unwrap();
        assert!(!ana.exists());
        assert_eq!(seen(&bo, "p1"), 1);
        assert_eq!(seen(s, "p1"), 1);
        // Clearing again, or someone with nothing kept, is not an error.
        clear(s, "user_ana").unwrap();
        clear(s, "user_new").unwrap();
    }

    #[test]
    fn earlier_caches_are_removed_once_not_moved_into_anyone() {
        let store = tempfile::tempdir().unwrap();
        let s = store.path();
        keep(s, "p1", "from before");
        let ana = root(s, Some("user_ana")).unwrap();
        let bo = root(s, Some("user_bo")).unwrap();
        drop_legacy(s);
        assert_eq!(seen(&ana, "p1"), 0, "nobody inherits the shared cache");
        assert_eq!(seen(s, "p1"), 0, "removed from the shared place too");
        // A cache made signed out afterwards stays, and is never moved into anyone.
        keep(s, "p1", "signed out later");
        drop_legacy(s);
        drop_legacy(s);
        assert_eq!(seen(s, "p1"), 1);
        assert_eq!(seen(&bo, "p1"), 0);
        assert_eq!(seen(&ana, "p1"), 0);
    }

    fn read_only(dir: &Path, on: bool) {
        use std::os::unix::fs::PermissionsExt;
        let mode = if on { 0o555 } else { 0o755 };
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    #[test]
    fn an_earlier_cache_that_wont_go_never_stops_memory_and_goes_on_a_later_try() {
        let store = tempfile::tempdir().unwrap();
        let s = store.path();
        keep(s, "p1", "from before");
        read_only(&s.join("memory"), true);
        drop_legacy(s);
        let (ana, _) = current_for(s, LocalUser::Known("user_ana".into())).unwrap();
        keep(&ana, "p1", "ana's");
        assert_eq!(
            seen(&ana, "p1"),
            1,
            "Memory still reads and writes the person's own folder"
        );
        assert!(
            !s.join(PEOPLE).join(LEGACY_REMOVED).exists(),
            "not marked done"
        );
        read_only(&s.join("memory"), false);
        drop_legacy(s);
        assert!(!s.join("memory").exists());
        assert_eq!(seen(&ana, "p1"), 1);
    }

    #[test]
    fn a_failed_clear_after_deletion_names_the_folder_instead_of_try_again() {
        let store = tempfile::tempdir().unwrap();
        let s = store.path();
        let ana = root(s, Some("user_ana")).unwrap();
        keep(&ana, "p1", "ana's");
        read_only(&s.join(PEOPLE), true);
        let removing = clear(s, "user_ana").unwrap_err();
        let deleted = clear_deleted(s, "user_ana").unwrap_err();
        read_only(&s.join(PEOPLE), false);
        assert!(removing.ends_with("Try again."), "{removing}");
        assert!(!deleted.contains("Try again"), "{deleted}");
        assert!(deleted.contains(&ana.display().to_string()), "{deleted}");
        clear_deleted(s, "user_ana").unwrap();
        assert!(!ana.exists());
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
