//! A project's saved memories as Yoke last read them, kept on this Mac so Memory can show them
//! at once: reading them again from bd can take the better part of a minute on a busy Mac.
use crate::beads::SavedMemory;
use crate::bridge::Result;
use crate::storage::Memories;
use crate::store::{read_json, write_json, Store};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

#[derive(Serialize, Deserialize)]
struct Last {
    /// Where they were read from: a list from other storage isn't this project's any more.
    provider: Memories,
    memories: Vec<SavedMemory>,
}

fn path(dir: &Path, project: &str) -> PathBuf {
    dir.join("saved-memories").join(format!("{project}.json"))
}

/// Yoke's own changes to a project's saved memories since it opened.
#[derive(Clone, Copy, Default, PartialEq)]
struct Changes {
    done: u64,
    running: u32,
}

/// Each project's changes, by kept file. The lock also orders writing that file with deleting it.
static CHANGES: Mutex<BTreeMap<PathBuf, Changes>> = Mutex::new(BTreeMap::new());

fn changes() -> MutexGuard<'static, BTreeMap<PathBuf, Changes>> {
    CHANGES.lock().unwrap_or_else(|e| e.into_inner())
}

/// Make a change to the project's saved memories. Whether or not it says it worked, the kept
/// list may now show what was deleted, and so may one still being read: neither is kept, even
/// if Yoke quits partway.
pub fn change<T>(store: &Store, project: &str, work: impl FnOnce() -> T) -> T {
    let at = path(store.dir(), project);
    {
        let mut changes = changes();
        changes.entry(at.clone()).or_default().running += 1;
        let _ = std::fs::remove_file(&at);
    }
    let done = work();
    let mut changes = changes();
    let these = changes.entry(at).or_default();
    these.running -= 1;
    these.done += 1;
    done
}

/// Read the project's saved memories with `work` and keep them as what was last read, unless the
/// project was removed, switched storage or had a memory changed meanwhile. Not being able to
/// keep them costs only the head start.
pub fn read(
    store: &Store,
    project: &str,
    work: impl FnOnce() -> Result<Vec<SavedMemory>>,
) -> Result<Vec<SavedMemory>> {
    let provider = store.storage(project)?.memories;
    let at = path(store.dir(), project);
    let so_far = |all: &BTreeMap<PathBuf, Changes>| all.get(&at).copied().unwrap_or_default();
    let before = so_far(&changes());
    let last = Last {
        provider,
        memories: work()?,
    };
    // Not under the project's memory lock: a save holds that for all of its work.
    let keep = || -> std::io::Result<()> {
        let changes = changes();
        if before.running != 0 || so_far(&changes) != before {
            return Ok(());
        }
        // Checked under the lock `forget` takes, which a removal calls once the project is gone.
        store.get_project(project)?;
        if store.storage(project)?.memories == provider {
            write_json(&at, &last)?;
        }
        Ok(())
    };
    if let Err(e) = keep() {
        eprintln!("yoke: keeping a project's saved memories for next time: {e}");
    }
    Ok(last.memories)
}

/// What was last read for `project` from the storage it uses now.
pub fn last(store: &Store, project: &str) -> Option<Vec<SavedMemory>> {
    let now = store.storage(project).ok()?.memories;
    let last: Last = read_json(&path(store.dir(), project)).ok()??;
    (last.provider == now).then_some(last.memories)
}

pub fn forget(dir: &Path, project: &str) {
    let _changes = changes();
    let _ = std::fs::remove_file(path(dir, project));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::BridgeError;
    use crate::storage::Plan;
    use crate::store::KitchenRef;
    use std::time::Duration;

    fn project() -> (tempfile::TempDir, Store) {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::new(tmp.path().into());
        let kitchen = KitchenRef {
            host: "local".into(),
            name: "example".into(),
        };
        store
            .add_with_storage("P".into(), "P", "/folder", kitchen, Plan::default())
            .unwrap();
        (tmp, store)
    }

    fn cap() -> Vec<SavedMemory> {
        vec![SavedMemory {
            key: "cap".into(),
            text: "Cap it at 2x".into(),
            priority: Some(1),
            said: None,
        }]
    }

    #[test]
    fn what_was_read_shows_again_until_the_project_switches_storage_or_goes() {
        let (tmp, store) = project();
        assert_eq!(last(&store, "P"), None);
        assert_eq!(read(&store, "P", || Ok(cap())).unwrap(), cap());
        // Another launch reads the same file, and a read that fails leaves it.
        let again = Store::new(tmp.path().into());
        assert_eq!(last(&again, "P"), Some(cap()));
        assert!(read(&store, "P", || Err(BridgeError::Invalid("busy".into()))).is_err());
        assert_eq!(last(&store, "P"), Some(cap()));
        // A list from storage the project has left isn't shown.
        let other = Last {
            provider: Memories::Markdown,
            memories: cap(),
        };
        write_json(&path(store.dir(), "P"), &other).unwrap();
        assert_eq!(last(&store, "P"), None);
        // A read that ends after the project's removal leaves nothing behind.
        let removed = read(&store, "P", || {
            store.remove_project("P").unwrap();
            crate::memory_store::forget_everywhere(store.dir(), "P");
            assert!(!path(store.dir(), "P").exists());
            Ok(cap())
        });
        assert_eq!(removed.unwrap(), cap());
        assert!(!path(store.dir(), "P").exists());
    }

    #[test]
    fn a_read_never_waits_for_a_memory_save_to_finish() {
        let (_tmp, store) = project();
        let (done, answer) = std::sync::mpsc::channel();
        let read_during_save = std::thread::scope(|s| {
            store.with_memory("P", Memories::Beads, || {
                let store = &store;
                s.spawn(move || done.send(read(store, "P", || Ok(cap())).unwrap()));
                Ok(answer.recv_timeout(Duration::from_secs(10)).ok())
            })
        });
        assert_eq!(read_during_save.unwrap(), Some(cap()));
        assert_eq!(last(&store, "P"), Some(cap()));
    }

    #[test]
    fn a_list_read_while_the_project_switched_storage_is_not_kept() {
        let (_tmp, store) = project();
        let switched = read(&store, "P", || {
            let markdown = serde_json::from_str(r#"{"provider":"markdown"}"#).unwrap();
            crate::storage::change_memory(&store, "P", markdown)?;
            Ok(cap())
        });
        assert_eq!(switched.unwrap(), cap());
        assert!(!path(store.dir(), "P").exists());
    }

    #[test]
    fn deleting_the_kept_list_waits_for_one_being_written() {
        let (_tmp, store) = project();
        read(&store, "P", || Ok(cap())).unwrap();
        let (done, deleted) = std::sync::mpsc::channel();
        std::thread::scope(|s| {
            let writing = changes();
            let dir = store.dir();
            s.spawn(move || {
                forget(dir, "P");
                done.send(()).unwrap();
            });
            let early = deleted.recv_timeout(Duration::from_millis(200));
            drop(writing);
            assert!(early.is_err());
        });
        assert!(!path(store.dir(), "P").exists());
    }

    #[test]
    fn a_change_drops_the_kept_list_and_any_read_begun_before_it() {
        let (_tmp, store) = project();
        read(&store, "P", || Ok(cap())).unwrap();
        // One that says it failed may still have reached storage.
        let failed: std::result::Result<(), ()> = change(&store, "P", || {
            assert_eq!(last(&store, "P"), None);
            // A read that begins and ends during the change isn't kept either.
            read(&store, "P", || Ok(cap())).unwrap();
            assert_eq!(last(&store, "P"), None);
            Err(())
        });
        assert_eq!((failed, last(&store, "P")), (Err(()), None));
        read(&store, "P", || {
            let before = cap();
            change(&store, "P", || ());
            Ok(before)
        })
        .unwrap();
        assert_eq!(last(&store, "P"), None);
        read(&store, "P", || Ok(vec![])).unwrap();
        assert_eq!(last(&store, "P"), Some(vec![]));
    }
}
