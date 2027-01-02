//! Where Memory's local caches live. Each signed-in person has their own folder,
//! `memory-accounts/<user id>/`, so one person on this Mac never sees what Memory kept for
//! another. Signed out, the store folder itself holds them, as it always has.
use crate::auth::LocalUser;
use std::path::{Path, PathBuf};

const PEOPLE: &str = "memory-accounts";
/// Left in `memory-accounts/` once the caches from before per-person folders are gone, so a
/// later signed-out cache is never removed.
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

/// `current`, for `who`.
pub fn current_for(store: &Path, who: LocalUser) -> Result<(PathBuf, LocalUser), String> {
    let dir = match &who {
        LocalUser::SignedOut => root(store, None)?,
        LocalUser::Known(user) => root(store, Some(user))?,
        LocalUser::Unresolved => return Err(UNRESOLVED.into()),
    };
    Ok((dir, who))
}

/// Caches kept before Memory had per-person folders (`<store>/memory/`) are removed, once, when
/// Yoke first starts after the upgrade. They were shared by everyone on this Mac, so they
/// belong to no one person. The next read starts as a new person's does: the chat's recent
/// lines go to Sparkle again, in a new conversation.
///
/// A failure to remove it is logged, tried again next launch, and returns the folder still
/// there; clearing a person's Memory tries again and reports it. Once it is gone and recorded,
/// a later signed-out cache in the same place is never touched. If the record can't be
/// written, `memory-accounts/` is unwritable and per-person Memory fails with it; the next
/// launch removes the signed-out cache again, which Memory reads back from Sparkle.
pub fn drop_legacy(store: &Path) -> Result<(), PathBuf> {
    let marker = store.join(PEOPLE).join(LEGACY_REMOVED);
    if marker.exists() {
        return Ok(());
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
            return Err(legacy);
        }
    }
    let wrote =
        std::fs::create_dir_all(store.join(PEOPLE)).and_then(|()| std::fs::write(&marker, ""));
    if let Err(e) = wrote {
        eprintln!("yoke: couldn't record that the earlier Memory cache is gone: {e}");
    }
    Ok(())
}

/// Delete everything Memory kept on this Mac for `user`, and nothing anyone else's.
pub fn clear(store: &Path, user: &str) -> Result<(), String> {
    remove_person(store, user)?
        .map_err(|_| "Yoke couldn't remove your Memory files on this Mac. Try again.".into())
}

/// [`clear`] once `user`'s account is deleted: they are signed out by then and can't try
/// again here, so a failure says where the files are instead. `~/Library` is hidden in
/// Finder, so it says how to get there.
pub fn clear_deleted(store: &Path, user: &str) -> Result<(), String> {
    remove_person(store, user)?.map_err(|dir| {
        format!(
            "Yoke couldn't remove your Memory files from this Mac. To remove them, choose Go > Go to Folder in Finder, enter {}, and delete that folder.",
            dir.display()
        )
    })
}

/// Remove `user`'s folder and the earlier shared caches: `Err` for an id that can't name a
/// folder, `Ok(Err(folder))` when a folder is still there.
fn remove_person(store: &Path, user: &str) -> Result<Result<(), PathBuf>, String> {
    let dir = root(store, Some(user))?;
    let legacy = drop_legacy(store);
    Ok(match std::fs::remove_dir_all(&dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => {
            eprintln!("yoke: couldn't remove {}: {e}", dir.display());
            Err(dir)
        }
    }
    .and(legacy))
}

/// Forget one project's kept Memory for everyone on this Mac (when it is opted out or
/// removed): the project's switch is this Mac's, not one person's.
pub fn forget_everywhere(store: &Path, project: &str) {
    crate::saved_last::forget(store, project);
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

/// Where moves to the Trash are recorded, one JSON line each, in the store folder.
const REMOVALS: &str = "memory-removals.jsonl";

/// The accounts whose Memory folders are on this Mac but aren't `me`'s, sorted. None while
/// nobody is signed in: then every folder may be the person's own, signed out for a while.
pub fn others(store: &Path, me: Option<&str>) -> Vec<String> {
    if me.is_none() {
        return Vec::new();
    }
    let mut found = people(store).unwrap_or_default();
    found.retain(|u| Some(u.as_str()) != me);
    found
}

/// Every account with a Memory folder on this Mac, sorted.
pub fn people(store: &Path) -> std::io::Result<Vec<String>> {
    let entries = match std::fs::read_dir(store.join(PEOPLE)) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let mut found = Vec::new();
    for entry in entries {
        let entry = entry?;
        if entry.path().is_dir() {
            found.extend(entry.file_name().to_str().map(String::from));
        }
    }
    found.retain(|u| safe(u));
    found.sort();
    Ok(found)
}

/// Move the Memory folders of `users` to `trash`, inside a new `Yoke Memory <at>` folder
/// where each keeps its own name (the account id), and log each move. Only folders
/// [`others`] lists for `me` move, so the signed-in person's own Memory never does, whatever
/// the window sent. The folder is new rather than checked for first, since macOS may refuse
/// to look inside the Trash. The Trash is the undo: drag the account's folder back into
/// `memory-accounts`. A folder already gone is skipped. Returns how many moved.
pub fn trash_others(
    store: &Path,
    me: Option<&str>,
    users: &[String],
    trash: &Path,
    at: i64,
) -> Result<usize, String> {
    let fail = |user: &str, from: &Path, e: std::io::Error| {
        eprintln!("yoke: couldn't move {} to the Trash: {e}", from.display());
        format!(
            "Yoke couldn't move Memory for {user} to the Trash. To remove it, choose Go > Go to Folder in Finder, enter {}, and delete that folder.",
            from.display()
        )
    };
    let parent = trash.join(format!("Yoke Memory {at}"));
    let mut moved = 0;
    let mut made = false;
    for user in others(store, me).iter().filter(|u| users.contains(u)) {
        let from = store.join(PEOPLE).join(user);
        let to = parent.join(user);
        // Made once, before the first move: an existing one needs no look inside the Trash.
        if !made {
            match std::fs::create_dir(&parent) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(fail(user, &from, e)),
            }
            made = true;
        }
        match std::fs::rename(&from, &to) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && !from.exists() => continue,
            Err(e) => return Err(fail(user, &from, e)),
        }
        moved += 1;
        let line = serde_json::json!({
            "at": at,
            "action": "memory_to_trash",
            "user": user,
            "from": from.display().to_string(),
            "to": to.display().to_string(),
        });
        let logged = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(store.join(REMOVALS))
            .and_then(|mut f| std::io::Write::write_all(&mut f, format!("{line}\n").as_bytes()));
        if let Err(e) = logged {
            eprintln!("yoke: couldn't log a Memory move to the Trash: {e}");
        }
    }
    Ok(moved)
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
    fn other_accounts_memory_is_listed_and_moved_to_the_trash_with_a_log_but_never_mine() {
        let store = tempfile::tempdir().unwrap();
        let trash = tempfile::tempdir().unwrap();
        let s = store.path();
        for u in ["user_me", "user_gone", "user_old"] {
            keep(&root(s, Some(u)).unwrap(), "p1", u);
        }
        std::fs::write(s.join(PEOPLE).join(LEGACY_REMOVED), "").unwrap();
        std::fs::create_dir_all(s.join(PEOPLE).join(".hidden")).unwrap();
        assert_eq!(others(s, Some("user_me")), ["user_gone", "user_old"]);
        assert!(
            others(s, None).is_empty(),
            "signed out, every folder may be the person's own"
        );
        assert!(others(&s.join("nowhere"), None).is_empty());

        // A Trash item from an earlier move is kept.
        keep(
            &trash.path().join("Yoke Memory 41/user_gone"),
            "p1",
            "earlier",
        );
        let asked: Vec<String> = ["user_gone", "user_gone", "user_me", "../x", "user_none"]
            .map(String::from)
            .to_vec();
        assert_eq!(
            trash_others(s, Some("user_me"), &asked, trash.path(), 42),
            Ok(1)
        );
        assert_eq!(
            seen(&root(s, Some("user_me")).unwrap(), "p1"),
            1,
            "mine stays"
        );
        assert_eq!(
            seen(&root(s, Some("user_old")).unwrap(), "p1"),
            1,
            "not asked, stays"
        );
        assert!(!root(s, Some("user_gone")).unwrap().exists());
        assert_eq!(
            seen(&trash.path().join("Yoke Memory 42/user_gone"), "p1"),
            1
        );
        assert_eq!(
            seen(&trash.path().join("Yoke Memory 41/user_gone"), "p1"),
            1
        );
        let log = std::fs::read_to_string(s.join(REMOVALS)).unwrap();
        let line: serde_json::Value = serde_json::from_str(log.trim()).unwrap();
        assert_eq!(line["user"], "user_gone");
        assert_eq!(line["at"], 42);
        assert!(line["to"]
            .as_str()
            .unwrap()
            .ends_with("Yoke Memory 42/user_gone"));
        assert_eq!(others(s, Some("user_me")), ["user_old"]);
        assert_eq!(
            trash_others(s, None, &["user_old".into()], trash.path(), 43),
            Ok(0),
            "signed out, nothing moves"
        );

        // A move that fails says where the folder is, and it stays.
        // A Trash that is a file can't take a folder.
        std::fs::write(s.join("not-a-trash"), "").unwrap();
        let err = trash_others(
            s,
            Some("user_me"),
            &["user_old".into()],
            &s.join("not-a-trash"),
            44,
        )
        .unwrap_err();
        assert!(err.contains("Go to Folder"), "{err}");
        // A rename that fails (a full folder already in its place) says the same, and it stays.
        keep(
            &trash.path().join("Yoke Memory 44/user_old"),
            "p1",
            "in the way",
        );
        let err =
            trash_others(s, Some("user_me"), &["user_old".into()], trash.path(), 44).unwrap_err();
        assert!(
            err.contains("Go to Folder") && err.contains("user_old"),
            "{err}"
        );
        assert_eq!(seen(&root(s, Some("user_old")).unwrap(), "p1"), 1);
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
        drop_legacy(s).unwrap();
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
        drop_legacy(s).unwrap();
        assert_eq!(seen(&ana, "p1"), 0, "nobody inherits the shared cache");
        assert_eq!(seen(s, "p1"), 0, "removed from the shared place too");
        // A cache made signed out afterwards stays, and is never moved into anyone.
        keep(s, "p1", "signed out later");
        drop_legacy(s).unwrap();
        drop_legacy(s).unwrap();
        assert_eq!(seen(s, "p1"), 1);
        assert_eq!(seen(&bo, "p1"), 0);
        assert_eq!(seen(&ana, "p1"), 0);
    }

    /// `dir` read-only until dropped, so a failing test still leaves a removable tempdir.
    struct ReadOnly<'a>(&'a Path);
    impl<'a> ReadOnly<'a> {
        fn new(dir: &'a Path) -> Self {
            set_mode(dir, 0o555);
            ReadOnly(dir)
        }
    }
    impl Drop for ReadOnly<'_> {
        fn drop(&mut self) {
            set_mode(self.0, 0o755);
        }
    }
    fn set_mode(dir: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    #[test]
    fn an_earlier_cache_that_wont_go_never_stops_memory_and_goes_on_a_later_try() {
        let store = tempfile::tempdir().unwrap();
        let s = store.path();
        let legacy = s.join("memory");
        keep(s, "p1", "from before");
        {
            let _locked = ReadOnly::new(&legacy);
            assert_eq!(drop_legacy(s), Err(legacy.clone()));
            let (ana, _) = current_for(s, LocalUser::Known("user_ana".into())).unwrap();
            keep(&ana, "p1", "ana's");
            assert_eq!(seen(&ana, "p1"), 1, "the person's own folder still works");
            assert!(
                !s.join(PEOPLE).join(LEGACY_REMOVED).exists(),
                "not marked done"
            );
            // Clearing someone says what is left rather than reporting success.
            let left = clear_deleted(s, "user_bo").unwrap_err();
            assert!(left.contains(&legacy.display().to_string()), "{left}");
        }
        drop_legacy(s).unwrap();
        assert!(!legacy.exists());
    }

    #[test]
    fn a_failed_clear_after_deletion_names_the_folder_instead_of_try_again() {
        let store = tempfile::tempdir().unwrap();
        let s = store.path();
        let ana = root(s, Some("user_ana")).unwrap();
        keep(&ana, "p1", "ana's");
        let (removing, deleted) = {
            let people = s.join(PEOPLE);
            let _locked = ReadOnly::new(&people);
            (
                clear(s, "user_ana").unwrap_err(),
                clear_deleted(s, "user_ana").unwrap_err(),
            )
        };
        assert!(removing.ends_with("Try again."), "{removing}");
        assert!(!deleted.contains("Try again"), "{deleted}");
        assert!(deleted.contains(&ana.display().to_string()), "{deleted}");
        clear_deleted(s, "user_ana").unwrap();
        assert!(!ana.exists());
    }

    #[test]
    fn clearing_a_person_also_removes_earlier_caches() {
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
