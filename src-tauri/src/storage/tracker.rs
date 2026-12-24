//! Takes a Board that uses Linear back to the project's Beads folder. Nothing connects a project to
//! Linear any more. No task is copied, and the issues stay in Linear.
use super::*;

pub(crate) fn switch_to_beads(store: &Store, id: &str) -> Result<()> {
    // Do not change the destination between an answer's comment and label edit.
    let _reading = crate::readings::working();
    store.change_storage(
        id,
        |plan| {
            if plan.tasks != Tasks::Linear {
                return Err(refused(
                    "The task tracker changed. Reopen the project and try again.",
                ));
            }
            Ok(Plan {
                tasks: Tasks::Beads,
                ..plan
            })
        },
        |plan, save| {
            let keep = Plan {
                tasks: Tasks::Beads,
                ..plan
            }
            .remote();
            replace_credentials(store, id, plan, keep, save, |c| {
                c.linear.clear();
                c.team_id.clear();
                c.team.clear();
                c.linear_project = None;
            })
        },
    )
}

// Keep provider secrets in one Keychain item. Retain unrelated providers on
// each update, and restore the previous item if the atomic file write fails.
pub(super) fn replace_credentials(
    store: &Store,
    id: &str,
    plan: Plan,
    keep: bool,
    save: &dyn Fn() -> std::io::Result<()>,
    update: impl FnOnce(&mut Credentials),
) -> Result<()> {
    running(store.dir())?;
    let original = keychain::get(SERVICE, id).map_err(|_| refused(KEYCHAIN))?;
    let mut c = if plan.remote() {
        match original.as_deref() {
            Some(bytes) => {
                serde_json::from_slice::<Credentials>(bytes).map_err(|_| refused(KEYCHAIN))?
            }
            None if !keep => Credentials::default(),
            None => return Err(refused(KEYCHAIN)),
        }
    } else {
        Credentials::default()
    };
    update(&mut c);
    let updated = if keep {
        Some(serde_json::to_vec(&c).map_err(|_| refused(KEYCHAIN))?)
    } else {
        None
    };
    let replace = |value: Option<&[u8]>| {
        match value {
            Some(bytes) => keychain::set(SERVICE, id, bytes),
            None => keychain::delete(SERVICE, id),
        }
        .map_err(|_| refused(KEYCHAIN))
    };
    running(store.dir())?;
    replace(updated.as_deref())?;
    if let Err(e) = save() {
        replace(original.as_deref())?;
        return Err(e.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::KitchenRef;

    #[test]
    fn switching_back_leaves_memories_chat_and_other_keys_alone() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_owned());
        let plan = Plan {
            memories: Memories::Markdown,
            chat: Chat::Postgres,
            ..Default::default()
        };
        let linear = Plan {
            tasks: Tasks::Linear,
            ..plan
        };
        let add = |plan| {
            let kitchen = KitchenRef {
                host: "local".into(),
                name: "example".into(),
            };
            store
                .add_with_storage(crate::store::new_id(), "Example", "/repo", kitchen, plan)
                .unwrap()
        };
        let p = add(linear);
        let id = &p.id;
        let keys = r#"{"database":"private-db","linear":"private-key","team":"PR","team_id":"t","linear_project":"p"}"#;
        keychain::set(SERVICE, id, keys.as_bytes()).unwrap();
        // While Yoke is stopped nothing changes.
        let stopped = dir.path().join(crate::stop::FILE);
        std::fs::write(&stopped, "").unwrap();
        assert!(switch_to_beads(&store, id).is_err());
        assert_eq!(store.storage(id).unwrap(), linear);
        std::fs::remove_file(&stopped).unwrap();
        switch_to_beads(&store, id).unwrap();
        assert_eq!(store.storage(id).unwrap(), plan);
        assert_eq!(store.get_project(id).unwrap(), p);
        let c = credentials(store.dir(), id).unwrap();
        assert_eq!(c.database, "private-db");
        assert!(c.linear.is_empty() && c.team.is_empty() && c.team_id.is_empty());
        assert!(c.linear_project.is_none());
        let saved = std::fs::read_to_string(dir.path().join("projects.json")).unwrap();
        assert!(saved.contains("tracker_changes"));
        assert!(!saved.contains("private-key") && !saved.contains("private-db"));
        // With no other service in use, the whole saved item goes.
        let only = add(Plan {
            tasks: Tasks::Linear,
            ..Default::default()
        });
        keychain::set(SERVICE, &only.id, br#"{"linear":"private-key"}"#).unwrap();
        switch_to_beads(&store, &only.id).unwrap();
        assert!(keychain::get(SERVICE, &only.id).unwrap().is_none());
        // Only from Linear: not twice, and not from another tracker.
        assert!(switch_to_beads(&store, id).is_err());
        let postgres = Plan {
            tasks: Tasks::Postgres,
            ..Default::default()
        };
        let other = add(postgres);
        assert!(switch_to_beads(&store, &other.id).is_err());
        assert_eq!(store.storage(&other.id).unwrap(), postgres);
        assert!(switch_to_beads(&store, "missing").is_err());
    }
}
