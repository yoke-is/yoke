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

/// Forgets what Yoke keeps of project `id`'s agents and channels: the agents' names, accounts,
/// autonomy, model choices and ticket routes, the project's autonomy policy, its links to other
/// projects, the connected sessions and the channels. Its agents' owners move to the past. The project is gone either way, so what
/// couldn't be cleared is logged.
pub fn forget_records(b: &KitchenBridge, id: &str) {
    let (store, dir) = (b.store(), b.store().dir());
    let by = b.host_author().name;
    for (what, done) in [
        ("agents' names", crate::agents::forget_project(store, id)),
        ("channels", crate::channels::forget(dir, id)),
        (
            "merge queue jump",
            crate::merge_queue::forget(dir, id).map_err(Into::into),
        ),
        (
            "connected sessions",
            crate::session_members::forget_project(store, id, &by),
        ),
        ("agents' owners", crate::owners::forget_project(store, id)),
        (
            "commits' sessions",
            crate::commit_sessions::forget_project(dir, id).map_err(Into::into),
        ),
        (
            "agents' accounts",
            crate::hired_on::forget_project(store, id),
        ),
        (
            "agents' autonomy",
            crate::agent_autonomy::forget_project(dir, id),
        ),
        (
            "autonomy policy",
            crate::autonomy_policy::forget_project(dir, id).map_err(Into::into),
        ),
        (
            "ticket routes",
            crate::limit_move::forget_ticket_routes(store, id),
        ),
        (
            "model choices",
            crate::agent_models::forget_project(store, id),
        ),
        (
            "Concierge's model",
            crate::concierge_model::forget_project(store, id),
        ),
        (
            "names their agents' tasks are under",
            crate::agent_tasks::forget_project(dir, id).map_err(Into::into),
        ),
        (
            "links to other projects",
            crate::project_links::project_removed(dir).map_err(Into::into),
        ),
    ] {
        if let Err(e) = done {
            eprintln!("yoke: couldn't clear a forgotten project's {what}: {e}");
        }
    }
}

/// What project `id` has that only Remove, after asking, deletes, in words that follow "it has";
/// None when it has nothing like that. A route that doesn't ask keeps the project then, since the
/// app opens these only through it.
pub fn held(b: &KitchenBridge, id: &str) -> crate::bridge::Result<Option<&'static str>> {
    let dir = b.store().dir();
    let library = crate::library::held(dir, id)?;
    let sketches = crate::sketch_history::held(dir, id)?;
    Ok(match (library, sketches) {
        (true, true) => Some("items in its Library and past sketches"),
        (true, false) => Some("items in its Library"),
        (false, true) => Some("past sketches"),
        (false, false) => None,
    })
}

/// Forgets project `id` without asking: its record, its Memory as [`forget_memory`] does, what is
/// kept of its agents and channels ([`forget_records`]), and its Library only while that holds
/// nothing, so the only copy of something is never lost. Its sketch history stays for the same
/// reason: only Remove deletes it. A caller that could find either checks
/// [`held`] first. A local project's preview sites are queued for takedown as Remove queues
/// them; the caller starts `crate::preview_cleanup::start` when the project may have deployed, and
/// otherwise the next launch or Resume runs the queue.
pub fn remove_unasked(b: &KitchenBridge, id: &str) -> std::io::Result<()> {
    crate::project_links::ProjectLinks::new(b).change(|_| {
        b.store()
            .remove_project_with_preview_cleanup(id, &crate::relay::base())
    })?;
    forget_memory(b, id);
    forget_records(b, id);
    match crate::library::forget_if_empty(b.store().dir(), id) {
        Ok(true) => {}
        Ok(false) => eprintln!("yoke: kept a forgotten project's Library, which holds items"),
        Err(e) => eprintln!("yoke: couldn't delete a forgotten project's empty Library: {e}"),
    }
    if let Err(e) = crate::epic_deploy::forget_project(b.store().dir(), id) {
        eprintln!("yoke: couldn't forget where a forgotten project's epics deploy: {e}");
    }
    if let Err(e) = crate::urgent::forget_project(b.store().dir(), id) {
        eprintln!("yoke: couldn't forget a forgotten project's Urgent list: {e}");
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

    fn library(b: &KitchenBridge, id: &str) -> PathBuf {
        b.store().dir().join("library").join(id)
    }

    /// What Yoke keeps of project `id`'s agents and channels, one of each.
    fn seed_records(b: &KitchenBridge, id: &str) {
        let (store, dir) = (b.store(), b.store().dir());
        crate::agents::set_alias(store, id, "dev", "Ada").unwrap();
        crate::channels::add(dir, id, "Plans", None, None, "Host").unwrap();
        let sessions = dir.join("session-members.json");
        let mut all: serde_json::Value = crate::store::read_json(&sessions)
            .unwrap()
            .unwrap_or_else(|| serde_json::json!({}));
        all[id] = serde_json::json!([{ "name": "laptop", "by": "Host", "at": 1 }]);
        crate::store::write_json(&sessions, &all).unwrap();
        let ana = crate::owners::Who {
            name: "Ana".into(),
            user_id: None,
        };
        crate::owners::hired(store, id, "dev", Some(ana)).unwrap();
        crate::hired_on::hired(store, id, "dev", Some("work")).unwrap();
        let level = crate::agent_autonomy::Setting {
            level: Some(crate::risk::Autonomy::Intern),
            ..Default::default()
        };
        crate::agent_autonomy::set(
            dir,
            &crate::risk::Definitions::default(),
            id,
            "dev",
            level,
            "Host",
            false,
            0,
        )
        .unwrap();
        std::fs::create_dir_all(dir.join("autonomy-policy")).unwrap();
        std::fs::write(dir.join(format!("autonomy-policy/{id}.json")), "{}").unwrap();
        let route = crate::limit_move::TicketRoute {
            ticket: "t-2".into(),
            cook: "dev-2".into(),
            at: 1,
        };
        crate::limit_move::record_ticket_move(store, id, "t-1", route).unwrap();
        let opus = crate::agents::Profile {
            model: Some("opus".into()),
            ..Default::default()
        };
        crate::agent_models::remember(store, id, "claude", &opus).unwrap();
        let project = store.get_project(id).unwrap();
        crate::concierge_model::choose(store, &project, "opus").unwrap();
        crate::agent_tasks::keep_name(dir, id, "scout (Ana's)", "m1").unwrap();
        std::fs::create_dir_all(dir.join("commits")).unwrap();
        std::fs::write(dir.join(format!("commits/{id}.jsonl")), "{}\n").unwrap();
    }

    /// Which of the records [`seed_records`] made still name project `id`.
    fn records(b: &KitchenBridge, id: &str) -> Vec<&'static str> {
        let dir = b.store().dir();
        let names = |file: &str, under: Option<&str>| {
            let all: serde_json::Value = crate::store::read_json(&dir.join(file))
                .unwrap()
                .unwrap_or_default();
            !under.map_or(&all, |k| &all[k])[id].is_null()
        };
        [
            ("agents' names", names("agents.json", Some("projects"))),
            ("channels", dir.join(format!("channels/{id}.json")).exists()),
            (
                "channels' log",
                dir.join(format!("channels/{id}.jsonl")).exists(),
            ),
            ("sessions", names("session-members.json", None)),
            ("owners", names("owners.json", Some("projects"))),
            ("agents' accounts", names("hired-on.json", None)),
            ("autonomy", names("agent-autonomy.json", None)),
            (
                "autonomy policy",
                dir.join(format!("autonomy-policy/{id}.json")).exists(),
            ),
            ("ticket routes", names("limit-move-tickets.json", None)),
            ("model choices", names("agent-models.json", None)),
            ("Concierge's model", names("concierge-models.json", None)),
            (
                "commits' sessions",
                dir.join(format!("commits/{id}.jsonl")).exists(),
            ),
            (
                "names their agents' tasks are under",
                dir.join(format!("agent-task-names/{id}.json")).exists(),
            ),
        ]
        .into_iter()
        .filter_map(|(what, kept)| kept.then_some(what))
        .collect()
    }

    /// Keeps one past sketch in project `id`'s history.
    pub(crate) fn seed_sketch(b: &KitchenBridge, id: &str) {
        let keep = crate::sketch_history::Keep {
            id: None,
            name: "Bigger logo".into(),
            kind: crate::sketch_history::Kind::Draft,
            scene: r#"{"type":"excalidraw","elements":[{"id":"a"}],"files":{}}"#.into(),
            channel: None,
        };
        let thumb = b"\x89PNG\r\n\x1a\nthumb";
        crate::sketch_history::put(b.store().dir(), id, keep, thumb, 1).unwrap();
    }

    /// The sketch [`seed_sketch`] kept is still listed and still opens.
    pub(crate) fn assert_sketch_kept(b: &KitchenBridge, id: &str) {
        let dir = b.store().dir();
        let kept = crate::sketch_history::list(dir, id).unwrap();
        assert_eq!(kept.len(), 1, "{id}'s past sketch");
        crate::sketch_history::scene(dir, id, &kept[0].entry.id).unwrap();
    }

    /// Ticks Memory for project `id`, keeps its Memory files, and gives it a Library: with a
    /// pasted text when `held`, else one whose only item was removed long ago, as that leaves it.
    /// It gets one of each record of its agents and channels too.
    pub(crate) fn seed(b: &KitchenBridge, id: &str, held: bool) {
        seed_records(b, id);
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
                card: None,
                follows: None,
            };
            crate::library::Library::add_for(b.store(), id, new, "Host", 1).unwrap();
        } else {
            let lib = library(b, id);
            std::fs::create_dir_all(lib.join("files")).unwrap();
            std::fs::write(lib.join("items.json"), r#"{"items":[],"removed":[]}"#).unwrap();
            std::fs::write(lib.join("changes.jsonl"), "{}\n").unwrap();
        }
    }

    /// Memory is off for project `id`, and its Memory files, Library and records are gone.
    pub(crate) fn assert_forgotten(b: &KitchenBridge, id: &str) {
        assert!(
            !b.config().sparkle_projects.iter().any(|p| p == id),
            "Memory still on for {id}"
        );
        for f in memory_files(b, id) {
            assert!(!f.exists(), "left behind: {}", f.display());
        }
        assert!(!library(b, id).exists(), "Library left behind for {id}");
        assert_eq!(records(b, id), Vec::<&str>::new(), "left behind for {id}");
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
        seed_sketch(b, &held.id);
        seed(b, &other.id, true);
        seed_sketch(b, &other.id);

        super::remove_unasked(b, &empty.id).unwrap();
        assert!(b.store().get_project(&empty.id).is_err());
        assert_forgotten(b, &empty.id);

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
        assert_sketch_kept(b, &held.id);

        assert!(b.store().get_project(&other.id).is_ok());
        assert_kept(b, &other.id, true);
    }

    #[test]
    fn what_a_project_holds_is_named_for_a_library_sketches_or_both() {
        let rig = crate::bridge::tests::Rig::new();
        let b = &rig.bridge;
        let swarm = crate::store::KitchenRef {
            host: "local".into(),
            name: "k".into(),
        };
        for (name, library, sketch, words) in [
            ("neither", false, false, None),
            ("library", true, false, Some("items in its Library")),
            ("sketch", false, true, Some("past sketches")),
            (
                "both",
                true,
                true,
                Some("items in its Library and past sketches"),
            ),
        ] {
            let id = b
                .store()
                .add_project(name, &format!("/w/{name}"), swarm.clone())
                .unwrap()
                .id;
            seed(b, &id, library);
            if sketch {
                seed_sketch(b, &id);
            }
            assert_eq!(super::held(b, &id).unwrap(), words, "{name}");
        }
    }

    /// Everything [`seed`] and [`seed_sketch`] gave project `id` is still there.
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
        assert_eq!(records(b, id).len(), 13, "{id}: {:?}", records(b, id));
        assert_sketch_kept(b, id);
    }
}
