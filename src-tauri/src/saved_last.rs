//! A project's saved memories as Yoke last read them, kept on this Mac so Memory can show them
//! at once: reading them again from bd can take the better part of a minute on a busy Mac.
use crate::beads::SavedMemory;
use crate::storage::Memories;
use crate::store::{read_json, write_json, Store};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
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

/// How many times Yoke has changed each project's saved memories since it opened, by kept file.
static CHANGES: Mutex<Option<HashMap<PathBuf, u64>>> = Mutex::new(None);

fn changes() -> MutexGuard<'static, Option<HashMap<PathBuf, u64>>> {
    CHANGES.lock().unwrap_or_else(|e| e.into_inner())
}

/// Where the project's changes stand: take it before reading, and hand it to `keep`.
pub fn mark(store: &Store, project: &str) -> u64 {
    let at = path(store.dir(), project);
    changes()
        .as_ref()
        .and_then(|c| c.get(&at))
        .map_or(0, |n| *n)
}

/// Yoke has just changed the project's saved memories, or tried to: the kept list may show what
/// was deleted, and so may one still being read. Call it inside the change's `with_memory`.
pub fn changed(store: &Store, project: &str) {
    let at = path(store.dir(), project);
    *changes()
        .get_or_insert_with(HashMap::new)
        .entry(at)
        .or_default() += 1;
    forget(store.dir(), project);
}

/// Keep `memories` as what was last read, unless the project was removed, switched storage or
/// had a memory changed since `mark`. Not being able to costs only the head start.
pub fn keep(
    store: &Store,
    project: &str,
    provider: Memories,
    memories: &[SavedMemory],
    marked: u64,
) {
    let last = Last {
        provider,
        memories: memories.to_vec(),
    };
    let kept = store.with_memory(project, provider, || {
        if mark(store, project) != marked {
            return Ok(());
        }
        Ok(write_json(&path(store.dir(), project), &last)?)
    });
    if let Err(e) = kept {
        eprintln!("yoke: keeping a project's saved memories for next time: {e}");
    }
}

/// What was last read for `project` from the storage it uses now.
pub fn last(store: &Store, project: &str) -> Option<Vec<SavedMemory>> {
    let now = store.storage(project).ok()?.memories;
    let last: Last = read_json(&path(store.dir(), project)).ok()??;
    (last.provider == now).then_some(last.memories)
}

pub fn forget(dir: &Path, project: &str) {
    let _ = std::fs::remove_file(path(dir, project));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::Plan;
    use crate::store::KitchenRef;

    #[test]
    fn what_was_read_shows_again_until_the_project_switches_storage_or_goes() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::new(tmp.path().into());
        let kitchen = KitchenRef {
            host: "local".into(),
            name: "example".into(),
        };
        store
            .add_with_storage("P".into(), "P", "/folder", kitchen, Plan::default())
            .unwrap();
        assert_eq!(last(&store, "P"), None);
        let read = [SavedMemory {
            key: "cap".into(),
            text: "Cap it at 2x".into(),
            priority: Some(1),
            said: None,
        }];
        keep(&store, "P", Memories::Beads, &read, 0);
        // Another launch reads the same file.
        let again = Store::new(tmp.path().into());
        assert_eq!(last(&again, "P").as_deref(), Some(&read[..]));
        // A read from storage the project has left is neither kept nor shown.
        keep(&store, "P", Memories::Markdown, &[], 0);
        assert_eq!(last(&store, "P").as_deref(), Some(&read[..]));
        let other = Last {
            provider: Memories::Markdown,
            memories: read.to_vec(),
        };
        write_json(&path(store.dir(), "P"), &other).unwrap();
        assert_eq!(last(&store, "P"), None);
        store.remove_project("P").unwrap();
        crate::memory_store::forget_everywhere(store.dir(), "P");
        assert!(!path(store.dir(), "P").exists());
        // A read that ends after the removal leaves nothing behind.
        keep(&store, "P", Memories::Beads, &read, 0);
        assert!(!path(store.dir(), "P").exists());
    }

    #[test]
    fn a_change_drops_the_kept_list_and_any_read_begun_before_it() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::new(tmp.path().into());
        let kitchen = KitchenRef {
            host: "local".into(),
            name: "example".into(),
        };
        store
            .add_with_storage("P".into(), "P", "/folder", kitchen, Plan::default())
            .unwrap();
        let read = [SavedMemory {
            key: "gone".into(),
            text: "Deleted since".into(),
            priority: None,
            said: None,
        }];
        let before = mark(&store, "P");
        keep(&store, "P", Memories::Beads, &read, before);
        changed(&store, "P");
        assert_eq!(last(&store, "P"), None);
        keep(&store, "P", Memories::Beads, &read, before);
        assert_eq!(last(&store, "P"), None);
        keep(&store, "P", Memories::Beads, &[], mark(&store, "P"));
        assert_eq!(last(&store, "P"), Some(vec![]));
    }
}
