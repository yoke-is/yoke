//! What each project's Concierge runs on, picked in Settings and kept in Yoke's
//! `concierge-models.json`. A project with no entry leaves it to Claude Code's own default model.

use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::store::{read_json, write_json, Project, Store};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const FILE: &str = "concierge-models.json";

/// The runtimes the swarm runtime can lead a swarm with: `kitchen open` takes a model but no
/// `--backend`, and always starts Claude Code.
const LEADS: &[&str] = &["claude"];

/// The runtime, and its model as [`crate::agent_models`] names it; no model is the runtime's own
/// default.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Choice {
    pub backend: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

/// The picker's entry that keeps nothing saved.
const DEFAULT: &str = "default";

/// The picker's entries, in order: id, runtime, model.
const PICKS: [(&str, &str, Option<&str>); 4] = [
    (DEFAULT, "claude", None),
    ("opus", "claude", Some("opus")),
    ("fable", "claude", Some("fable")),
    ("codex", "codex", None),
];

/// One entry of the picker, and why it can't be picked, if it can't.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Pick {
    pub id: &'static str,
    pub unavailable: Option<String>,
}

/// What Settings shows for one project.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Offer {
    pub picks: Vec<Pick>,
    /// The id of the pick in force.
    pub chosen: &'static str,
    /// The other projects with the same Concierge, which a change here also changes.
    pub shared_with: Vec<String>,
}

type Saved = BTreeMap<String, Choice>;

fn load(store: &Store) -> Result<Saved> {
    Ok(read_json(&store.dir().join(FILE))?.unwrap_or_default())
}

fn edit(store: &Store, change: impl FnOnce(&mut Saved)) -> Result<()> {
    let _g = store.lock();
    let mut all = load(store)?;
    let before = all.clone();
    change(&mut all);
    if all != before {
        write_json(&store.dir().join(FILE), &all)?;
    }
    Ok(())
}

/// The other projects in `project`'s swarm, whose Concierge is the same one.
fn sharing(store: &Store, project: &Project) -> Result<Vec<Project>> {
    let mut all = store.load_projects()?.unwrap_or_default();
    all.retain(|p| {
        p.id != project.id && !p.kitchen.name.is_empty() && p.kitchen == project.kitchen
    });
    Ok(all)
}

/// What `project`'s Concierge should run on; `None` leaves it to Claude Code's default. A project
/// that joined a swarm after the choice was made takes the one its swarm already has.
pub fn chosen(store: &Store, project: &Project) -> Result<Option<Choice>> {
    let saved = load(store)?;
    if let Some(c) = saved.get(&project.id) {
        return Ok(Some(c.clone()));
    }
    let others = sharing(store, project)?;
    Ok(others.iter().find_map(|p| saved.get(&p.id)).cloned())
}

/// The picks for `project` on the Mac its Concierge runs on.
pub fn offer(b: &KitchenBridge, project: &Project) -> Result<Offer> {
    let place = if project.is_local() {
        "this Mac"
    } else {
        project.kitchen.host.as_str()
    };
    let mut why = BTreeMap::new();
    for (_, backend, _) in PICKS {
        if why.contains_key(backend) {
            continue;
        }
        let reason = if LEADS.contains(&backend) {
            // A check that fails says nothing about the runtime, and saving needs no other Mac.
            crate::agents::cant_run(b, &project.kitchen.host, backend, place).unwrap_or_else(|e| {
                eprintln!("yoke: couldn't check whether {backend} can run on {place}: {e}");
                None
            })
        } else {
            Some("can't run a Concierge yet".into())
        };
        why.insert(backend, reason);
    }
    let saved = chosen(b.store(), project)?;
    // A saved model the picker no longer has reads as the default.
    let chosen = saved
        .and_then(|c| {
            PICKS
                .into_iter()
                .find(|(_, backend, model)| c.backend == *backend && c.model.as_deref() == *model)
        })
        .map_or(DEFAULT, |(id, ..)| id);
    Ok(Offer {
        picks: PICKS
            .into_iter()
            .map(|(id, backend, _)| Pick {
                id,
                unavailable: why[backend].clone(),
            })
            .collect(),
        chosen,
        shared_with: sharing(b.store(), project)?
            .into_iter()
            .map(|p| p.name)
            .collect(),
    })
}

/// Save pick `id` for `project`, and for each project that shares its Concierge.
pub fn choose(store: &Store, project: &Project, id: &str) -> Result<()> {
    let Some((_, backend, model)) = PICKS
        .into_iter()
        .find(|(pick, backend, _)| *pick == id && LEADS.contains(backend))
    else {
        return Err(BridgeError::Invalid(
            "Yoke can't run a Concierge on that. Pick another.".into(),
        ));
    };
    let mut ids = vec![project.id.clone()];
    ids.extend(sharing(store, project)?.into_iter().map(|p| p.id));
    edit(store, |all| {
        for project in ids {
            if id == DEFAULT {
                all.remove(&project);
            } else {
                let choice = Choice {
                    backend: backend.into(),
                    model: model.map(Into::into),
                };
                all.insert(project, choice);
            }
        }
    })
}

/// A removed project's choice goes with it.
pub fn forget_project(store: &Store, project: &str) -> Result<()> {
    edit(store, |all| {
        all.remove(project);
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::KitchenRef;

    fn store() -> (tempfile::TempDir, Store) {
        let d = tempfile::tempdir().unwrap();
        let s = Store::new(d.path().to_path_buf());
        (d, s)
    }

    /// A project named `name`, in swarm `swarm`.
    fn project(s: &Store, name: &str, swarm: &str) -> Project {
        let kitchen = KitchenRef {
            host: "local".into(),
            name: swarm.into(),
        };
        s.add_project(name, &format!("/{name}"), kitchen).unwrap()
    }

    fn on(backend: &str, model: Option<&str>) -> Option<Choice> {
        Some(Choice {
            backend: backend.into(),
            model: model.map(Into::into),
        })
    }

    #[test]
    fn each_project_keeps_its_own_pick_and_the_default_keeps_none() {
        let (_d, s) = store();
        let (a, b) = (project(&s, "a", "one"), project(&s, "b", "two"));
        assert_eq!(chosen(&s, &a).unwrap(), None);
        choose(&s, &a, "opus").unwrap();
        choose(&s, &b, "fable").unwrap();
        assert_eq!(chosen(&s, &a).unwrap(), on("claude", Some("opus")));
        assert_eq!(chosen(&s, &b).unwrap(), on("claude", Some("fable")));
        choose(&s, &a, "default").unwrap();
        assert_eq!(chosen(&s, &a).unwrap(), None);
        assert_eq!(chosen(&s, &b).unwrap(), on("claude", Some("fable")));
        forget_project(&s, &b.id).unwrap();
        assert_eq!(chosen(&s, &b).unwrap(), None);
    }

    #[test]
    fn a_pick_no_concierge_can_run_on_is_refused_and_changes_nothing() {
        let (_d, s) = store();
        let a = project(&s, "a", "one");
        choose(&s, &a, "opus").unwrap();
        for id in ["codex", "sonnet", "opus; rm -rf /", ""] {
            let e = choose(&s, &a, id).unwrap_err();
            assert!(matches!(e, BridgeError::Invalid(_)), "{id}");
        }
        assert_eq!(chosen(&s, &a).unwrap(), on("claude", Some("opus")));
    }

    #[test]
    fn projects_in_one_swarm_share_the_pick_of_their_one_concierge() {
        let (_d, s) = store();
        let (a, b) = (project(&s, "a", "one"), project(&s, "b", "one"));
        // Not told which swarm it is in: it shares with nobody, not even another like it.
        let (x, y) = (project(&s, "x", ""), project(&s, "y", ""));
        choose(&s, &a, "fable").unwrap();
        assert_eq!(chosen(&s, &b).unwrap(), on("claude", Some("fable")));
        // One that joins the swarm later takes its pick, and can put it back for all.
        let c = project(&s, "c", "one");
        assert_eq!(chosen(&s, &c).unwrap(), on("claude", Some("fable")));
        choose(&s, &c, "default").unwrap();
        for p in [&a, &b, &c] {
            assert_eq!(chosen(&s, p).unwrap(), None, "{}", p.name);
        }
        choose(&s, &x, "opus").unwrap();
        assert_eq!(chosen(&s, &y).unwrap(), None);
    }
}
