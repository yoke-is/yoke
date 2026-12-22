//! What forgetting a project clears on this Mac besides its record, for the routes that forget
//! one without the Remove prompt: Undo of its add, disconnecting the worker whose connection made
//! it, and an add that couldn't be logged.

use crate::bridge::KitchenBridge;

/// Turns Memory off for project `id` and deletes what was kept from it on this Mac. Sparkle keeps
/// what it was sent, and unticking the project in Settings deletes the same files.
pub fn forget_memory(b: &KitchenBridge, id: &str) {
    if let Err(e) = b.set_sparkle(id, false) {
        eprintln!("yoke: turning Memory off for a forgotten project: {e}");
    }
    crate::memory_store::forget_everywhere(b.store().dir(), id);
}

/// Deletes the tickets kept for project `id`'s lead while everything was stopped.
pub fn forget_lead_tickets(b: &KitchenBridge, id: &str) {
    if let Err(e) = crate::chat::forget_lead_tickets(b.store().dir(), id) {
        eprintln!("yoke: couldn't delete a forgotten project's held tickets: {e}");
    }
}

/// Whether project `id`'s Library holds anything, which only Remove, after asking, deletes.
pub fn library_held(b: &KitchenBridge, id: &str) -> std::io::Result<bool> {
    crate::library::held(b.store().dir(), id)
}

/// Forgets project `id` without asking: its record, its Memory as [`forget_memory`] does, the
/// tickets held for its lead, and its
/// Library only while that holds nothing, so the only copy of something is never lost. A caller
/// that could find something there checks [`library_held`] first.
pub fn remove_unasked(b: &KitchenBridge, id: &str) -> std::io::Result<()> {
    b.store().remove_project(id)?;
    forget_memory(b, id);
    forget_lead_tickets(b, id);
    match crate::library::forget_if_empty(b.store().dir(), id) {
        Ok(true) => {}
        Ok(false) => eprintln!("yoke: kept a forgotten project's Library, which holds items"),
        Err(e) => eprintln!("yoke: couldn't delete a forgotten project's empty Library: {e}"),
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use crate::bridge::KitchenBridge;
    use std::path::PathBuf;

    /// Where Memory keeps what it found and read for project `id`: in the Mac's own folder and a
    /// signed-in account's.
    fn memory_files(b: &KitchenBridge, id: &str) -> Vec<PathBuf> {
        let dir = b.store().dir();
        vec![
            dir.join("memory").join(format!("{id}.json")),
            dir.join("memory").join(format!("transcripts-{id}.json")),
            dir.join("memory-accounts/user_1/memory")
                .join(format!("{id}.json")),
        ]
    }

    /// A ticket held for project `id`'s lead.
    fn lead_ticket(b: &KitchenBridge, id: &str) -> PathBuf {
        b.store().dir().join("lead-tickets").join(id).join("m.json")
    }

    fn library(b: &KitchenBridge, id: &str) -> PathBuf {
        b.store().dir().join("library").join(id)
    }

    /// Ticks Memory for project `id`, keeps its Memory files, and gives it a Library: with a
    /// pasted text when `held`, else one whose only item was removed long ago, as that leaves it.
    pub(crate) fn seed(b: &KitchenBridge, id: &str, held: bool) {
        b.set_sparkle(id, true).unwrap();
        for f in memory_files(b, id) {
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(&f, "{}").unwrap();
        }
        if held {
            let new = crate::library::NewItem {
                kind: Some(crate::library::Kind::Text),
                title: "Notes".into(),
                mime: String::new(),
                data: None,
                text: Some("the only copy".into()),
                url: None,
                titled: true,
            };
            crate::library::Library::add_for(b.store(), id, new, "Host", 1).unwrap();
        } else {
            let lib = library(b, id);
            std::fs::create_dir_all(lib.join("files")).unwrap();
            std::fs::write(lib.join("items.json"), r#"{"items":[],"removed":[]}"#).unwrap();
            std::fs::write(lib.join("changes.jsonl"), "{}\n").unwrap();
        }
    }

    /// Memory is off for project `id`, and its Memory files and Library are gone.
    pub(crate) fn assert_forgotten(b: &KitchenBridge, id: &str) {
        assert!(
            !b.config().sparkle_projects.iter().any(|p| p == id),
            "Memory still on for {id}"
        );
        for f in memory_files(b, id) {
            assert!(!f.exists(), "left behind: {}", f.display());
        }
        assert!(!library(b, id).exists(), "Library left behind for {id}");
    }

    #[test]
    fn removing_unasked_forgets_memory_and_an_empty_library_but_keeps_one_with_items() {
        let rig = crate::bridge::tests::Rig::new();
        let b = &rig.bridge;
        let add = |name: &str| {
            b.store()
                .add_project(
                    name,
                    &format!("/Users/test/{name}"),
                    crate::store::KitchenRef {
                        host: "local".into(),
                        name: "k".into(),
                    },
                )
                .unwrap()
        };
        let (empty, held, other) = (add("empty"), add("held"), add("other"));
        seed(b, &empty.id, false);
        seed(b, &held.id, true);
        seed(b, &other.id, true);
        for p in [&empty, &other] {
            let ticket = lead_ticket(b, &p.id);
            std::fs::create_dir_all(ticket.parent().unwrap()).unwrap();
            std::fs::write(ticket, "{}").unwrap();
        }

        super::remove_unasked(b, &empty.id).unwrap();
        assert!(b.store().get_project(&empty.id).is_err());
        assert_forgotten(b, &empty.id);
        assert!(!lead_ticket(b, &empty.id).exists());
        assert!(lead_ticket(b, &other.id).exists());

        super::remove_unasked(b, &held.id).unwrap();
        assert!(b.store().get_project(&held.id).is_err());
        assert!(
            !b.config().sparkle_projects.iter().any(|p| p == &held.id),
            "Memory still on for the held project"
        );
        for f in memory_files(b, &held.id) {
            assert!(!f.exists(), "left behind: {}", f.display());
        }
        let items = crate::library::Library::of(b.store().dir(), &held.id)
            .unwrap()
            .list()
            .unwrap();
        assert_eq!(items.len(), 1, "the only copy of its pasted text");

        assert!(b.store().get_project(&other.id).is_ok());
        assert_kept(b, &other.id, true);
    }

    /// Everything [`seed`] gave project `id` is still there.
    pub(crate) fn assert_kept(b: &KitchenBridge, id: &str, held: bool) {
        assert!(
            b.config().sparkle_projects.iter().any(|p| p == id),
            "Memory turned off for {id}"
        );
        for f in memory_files(b, id) {
            assert_eq!(
                std::fs::read_to_string(&f).unwrap(),
                "{}",
                "{}",
                f.display()
            );
        }
        let items = crate::library::Library::of(b.store().dir(), id)
            .unwrap()
            .list()
            .unwrap();
        assert_eq!(items.len(), usize::from(held), "{id}'s Library");
        assert!(library(b, id).join("items.json").exists());
    }
}
