//! Agent sessions from outside the swarm that the host connected to a project, such as a Claude
//! Code or Codex session running in someone's own terminal. A connected name may send requests
//! through the project's outbox and be addressed as `@name`, as an agent in the swarm can. What it
//! is sent goes to its inbox (`session_inbox.rs`).
//!
//! A name here becomes a sender's identity, so only the host's window changes the list. The names
//! live in `session-members.json`, and each change is a line in `session-members.jsonl`.
//! Disconnecting undoes connecting, and connecting again undoes disconnecting.

use crate::agents;
use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::chat::{now_ms, NAME_MAX};
use crate::store::{read_json, write_json, Project, Store};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Write as _;

const FILE: &str = "session-members.json";
pub const LOG: &str = "session-members.jsonl";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Session {
    pub name: String,
    /// Who connected it, and when, in milliseconds since the epoch.
    pub by: String,
    pub at: u64,
}

/// Project id → its connected sessions, oldest first.
type Saved = BTreeMap<String, Vec<Session>>;

#[derive(Serialize)]
struct Line<'a> {
    at: u64,
    project: &'a str,
    name: &'a str,
    change: &'a str,
    by: &'a str,
}

fn load(store: &Store) -> Result<Saved> {
    Ok(read_json(&store.dir().join(FILE))?.unwrap_or_default())
}

/// The sessions connected to `project`, oldest first.
pub fn list(store: &Store, project: &str) -> Result<Vec<Session>> {
    Ok(load(store)?.remove(project).unwrap_or_default())
}

/// The names of the sessions connected to `project`. None when the list can't be read, so a
/// damaged file holds up only sessions, never the swarm's own agents.
pub fn names(store: &Store, project: &str) -> Vec<String> {
    let sessions = list(store, project).unwrap_or_else(|e| {
        eprintln!("yoke: couldn't read the connected sessions: {e}");
        Vec::new()
    });
    sessions.into_iter().map(|s| s.name).collect()
}

/// Whether `name`, spelled exactly so, is a session connected to `project`.
pub fn connected(store: &Store, project: &str, name: &str) -> bool {
    names(store, project).iter().any(|n| n == name)
}

/// An agent's name, kept to what a request may give as its sender and `@name` can address.
fn check_name(name: &str) -> Result<()> {
    if name.len() <= NAME_MAX && !name.ends_with('-') && agents::check_cook(name).is_ok() {
        return Ok(());
    }
    Err(BridgeError::Invalid(format!(
        "A name is up to {NAME_MAX} letters, digits, - or _, and can't end with -."
    )))
}

/// Connect the session `name` to `project`, as `by`.
pub fn connect(b: &KitchenBridge, project: &Project, name: &str, by: &str) -> Result<Session> {
    let name = name.trim();
    check_name(name)?;
    // Read before the store is locked: the swarm may be on another Mac.
    let roster = b.status(project)?.agents;
    let store = b.store();
    let _g = store.lock();
    if agents::name_taken(store, project, &roster, name)? {
        return Err(BridgeError::Invalid(agents::name_taken_text(name)));
    }
    let session = Session {
        name: name.to_string(),
        by: by.to_string(),
        at: now_ms(),
    };
    let mut saved = load(store)?;
    saved
        .entry(project.id.clone())
        .or_default()
        .push(session.clone());
    save(store, &saved, &project.id, name, "connected", by)?;
    Ok(session)
}

/// Disconnect the session `name` from `project`, as `by`. One that isn't connected is left so.
pub fn disconnect(store: &Store, project: &str, name: &str, by: &str) -> Result<()> {
    let _g = store.lock();
    let mut saved = load(store)?;
    let Some(sessions) = saved.get_mut(project) else {
        return Ok(());
    };
    let before = sessions.len();
    sessions.retain(|s| s.name != name);
    if sessions.len() == before {
        return Ok(());
    }
    if sessions.is_empty() {
        saved.remove(project);
    }
    save(store, &saved, project, name, "disconnected", by)
}

/// Disconnect every session of a project being removed from Yoke.
pub fn forget_project(store: &Store, project: &str, by: &str) -> Result<()> {
    for session in list(store, project)? {
        disconnect(store, project, &session.name, by)?;
    }
    Ok(())
}

/// Log a change, then keep the list it leaves: one that can't be logged isn't made.
fn save(
    store: &Store,
    saved: &Saved,
    project: &str,
    name: &str,
    change: &str,
    by: &str,
) -> Result<()> {
    let line = serde_json::to_string(&Line {
        at: now_ms(),
        project,
        name,
        change,
        by,
    })
    .map_err(|e| BridgeError::Failed(e.to_string()))?;
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(store.dir().join(LOG))
        .and_then(|mut f| writeln!(f, "{line}"))?;
    Ok(write_json(&store.dir().join(FILE), saved)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;

    fn names(rig: &Rig, project: &str) -> Vec<String> {
        super::names(rig.bridge.store(), project)
    }

    /// What the log says was done to which name, and by whom.
    fn logged(rig: &Rig) -> Vec<(String, String, String)> {
        std::fs::read_to_string(rig.bridge.store().dir().join(LOG))
            .unwrap_or_default()
            .lines()
            .map(|l| {
                let v: serde_json::Value = serde_json::from_str(l).unwrap();
                let s = |k: &str| v[k].as_str().unwrap().to_string();
                (s("change"), s("name"), s("by"))
            })
            .collect()
    }

    fn line(change: &str, name: &str) -> (String, String, String) {
        (change.into(), name.into(), "Ana".into())
    }

    #[test]
    fn connecting_and_disconnecting_undo_each_other_and_are_logged() {
        let rig = Rig::new();
        let p = rig.project("box", "ad", "/");
        let other = rig.project("box", "ap", "/");
        let store = rig.bridge.store();
        let added = connect(&rig.bridge, &p, " Dragon ", "Ana").unwrap();
        assert_eq!((added.name.as_str(), added.by.as_str()), ("Dragon", "Ana"));
        assert!(connected(store, &p.id, "Dragon"));
        // It belongs to the one project it was connected to.
        assert!(names(&rig, &other.id).is_empty());
        disconnect(store, &p.id, "Dragon", "Ana").unwrap();
        assert!(names(&rig, &p.id).is_empty());
        // Again, as a second click on Undo does: nothing to do, so nothing to log.
        disconnect(store, &p.id, "Dragon", "Ana").unwrap();
        connect(&rig.bridge, &p, "Dragon", "Ana").unwrap();
        assert_eq!(names(&rig, &p.id), ["Dragon"]);
        assert_eq!(
            logged(&rig),
            [
                line("connected", "Dragon"),
                line("disconnected", "Dragon"),
                line("connected", "Dragon"),
            ]
        );
    }

    #[test]
    fn a_name_in_use_or_unusable_is_refused_and_nothing_is_written() {
        let rig = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle"},{"name":"Atlas","role":"eng","state":"idle"}]}"#,
        );
        let p = rig.project("box", "ad", "/");
        let store = rig.bridge.store();
        let p = store.set_chief(&p.id, "AD").unwrap();
        agents::set_alias(store, &p.id, "Atlas", "Maple").unwrap();
        let other = rig.project("box", "other", "/");
        store.rename_project(&other.id, "Cedar 2", None).unwrap();
        connect(&rig.bridge, &p, "Dragon", "Ana").unwrap();
        for name in [
            "atlas",
            "maple",
            "ad",
            "Concierge",
            "sous",
            "cedar-2",
            "DRAGON",
        ] {
            let e = connect(&rig.bridge, &p, name, "Ana").unwrap_err();
            assert!(e.to_string().contains("already used"), "{name}: {e}");
        }
        let long = "a".repeat(NAME_MAX + 1);
        for name in ["", "two words", "a/b", "..", "Dragon-", "é", long.as_str()] {
            let e = connect(&rig.bridge, &p, name, "Ana").unwrap_err();
            assert!(e.to_string().starts_with("A name is"), "{name}: {e}");
        }
        assert_eq!(names(&rig, &p.id), ["Dragon"]);
        assert_eq!(logged(&rig), [line("connected", "Dragon")]);
    }

    #[test]
    fn a_damaged_list_holds_up_no_one_else_and_is_never_written_over() {
        let rig = Rig::new();
        let p = rig.project("box", "ad", "/");
        let file = rig.bridge.store().dir().join(FILE);
        std::fs::write(&file, "{").unwrap();
        // Adding an agent still works.
        assert!(!agents::name_taken(rig.bridge.store(), &p, &[], "Dragon").unwrap());
        assert!(connect(&rig.bridge, &p, "Dragon", "Ana").is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{");
        assert!(logged(&rig).is_empty());
    }

    #[test]
    fn a_change_that_cant_be_logged_isnt_made() {
        let rig = Rig::new();
        let p = rig.project("box", "ad", "/");
        std::fs::create_dir(rig.bridge.store().dir().join(LOG)).unwrap();
        assert!(connect(&rig.bridge, &p, "Dragon", "Ana").is_err());
        assert!(names(&rig, &p.id).is_empty());
    }

    #[test]
    fn a_removed_projects_sessions_are_disconnected() {
        let rig = Rig::new();
        let p = rig.project("box", "ad", "/");
        let other = rig.project("box", "ap", "/");
        for (project, name) in [(&p, "Dragon"), (&p, "Finch"), (&other, "Dragon")] {
            connect(&rig.bridge, project, name, "Ana").unwrap();
        }
        forget_project(rig.bridge.store(), &p.id, "Ana").unwrap();
        assert!(names(&rig, &p.id).is_empty());
        assert_eq!(names(&rig, &other.id), ["Dragon"]);
        assert_eq!(
            logged(&rig)[3..],
            [
                line("disconnected", "Dragon"),
                line("disconnected", "Finch")
            ]
        );
    }
}
