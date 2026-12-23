//! A project's saved memories as Yoke last read them, kept on this Mac so Memory can show them
//! at once: reading them again from bd can take the better part of a minute on a busy Mac.
use crate::beads::SavedMemory;
use crate::storage::Memories;
use crate::store::{read_json, write_json, Store};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize)]
struct Last {
    /// Where they were read from: a list from other storage isn't this project's any more.
    provider: Memories,
    memories: Vec<SavedMemory>,
}

fn path(dir: &Path, project: &str) -> PathBuf {
    dir.join("saved-memories").join(format!("{project}.json"))
}

/// Keep `memories` as what was last read, unless the project was removed or switched storage
/// while they were being read. Not being able to costs only the head start.
pub fn keep(store: &Store, project: &str, provider: Memories, memories: &[SavedMemory]) {
    let last = Last {
        provider,
        memories: memories.to_vec(),
    };
    let kept = store.with_memory(project, provider, || {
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
        keep(&store, "P", Memories::Beads, &read);
        // Another launch reads the same file.
        let again = Store::new(tmp.path().into());
        assert_eq!(last(&again, "P").as_deref(), Some(&read[..]));
        // A read from storage the project has left is neither kept nor shown.
        keep(&store, "P", Memories::Markdown, &[]);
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
        keep(&store, "P", Memories::Beads, &read);
        assert!(!path(store.dir(), "P").exists());
    }
}
