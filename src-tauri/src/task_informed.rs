//! Deliver blocked and done notices to agents the host put on a task's Informed list.
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::arci_lists::Lists;
use crate::beads::{self, Bead};
use crate::bridge::{AgentState, KitchenBridge, Result};
use crate::chat::Threads;
use crate::room::Member;
use crate::rooms::Rooms;
use crate::store::{read_json, write_json, Project};
use crate::task_changes::{task_states, State};

pub const EVERY: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub(crate) struct Baseline {
    state: Option<State>,
}

pub(crate) fn baseline(beads: &[Bead], bead: &str) -> Option<Baseline> {
    let by_id = beads.iter().map(|b| (b.id.as_str(), b)).collect();
    task_states(&by_id)
        .get(bead)
        .map(|&state| Baseline { state })
}

type Ledger = BTreeMap<String, Observed>;

#[derive(Default, PartialEq, Deserialize, Serialize)]
struct Observed {
    states: BTreeMap<String, Option<State>>,
    pending: Vec<Notice>,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
struct Notice {
    bead: String,
    cook: String,
    to: State,
}

impl Notice {
    fn text(&self) -> String {
        let id = self
            .bead
            .rsplit_once('-')
            .map_or(self.bead.as_str(), |(_, id)| id);
        let state = match self.to {
            State::Blocked => "blocked",
            State::Done => "done",
        };
        format!("task-{id} is {state}.")
    }
}

/// A person and an agent can share a name. The person's entry takes precedence.
pub(crate) fn person(name: &str, host: &str, members: &[Member]) -> bool {
    name.eq_ignore_ascii_case(host.trim())
        || members
            .iter()
            .any(|m| m.admitted && name.eq_ignore_ascii_case(m.name.trim()))
}

pub(crate) fn available<'a>(
    agents: &'a [AgentState],
    host: &'a str,
    members: &'a [Member],
) -> impl Iterator<Item = &'a str> {
    agents.iter().filter_map(move |a| {
        let name = a.name.as_str();
        (a.role != "sous"
            && crate::agents::check_cook(name).is_ok()
            && !person(name, host, members))
        .then_some(name)
    })
}

fn observe(was: &Observed, beads: &[Bead], lists: &BTreeMap<String, Lists>) -> Observed {
    let by_id: HashMap<_, _> = beads.iter().map(|b| (b.id.as_str(), b)).collect();
    let states = task_states(&by_id);
    let informed = |id: &str| {
        lists
            .get(id)
            .map_or(&[][..], |l| l.informed_agents.as_slice())
    };
    // An agent removed from the list or a change that has been reversed no longer needs a notice.
    let mut pending: Vec<_> = was
        .pending
        .iter()
        .filter(|n| {
            states.get(n.bead.as_str()) == Some(&Some(n.to)) && informed(&n.bead).contains(&n.cook)
        })
        .cloned()
        .collect();
    for (bead, to) in &states {
        let before = was.states.get(*bead).or_else(|| {
            lists
                .get(*bead)?
                .informed_baseline
                .as_ref()
                .map(|b| &b.state)
        });
        let (Some(to), Some(before)) = (to, before) else {
            continue;
        };
        if *before != Some(*to) && beads::check_bead_id(bead).is_ok() {
            pending.extend(informed(bead).iter().map(|cook| Notice {
                bead: (*bead).into(),
                cook: cook.clone(),
                to: *to,
            }));
        }
    }
    Observed {
        states: states
            .into_iter()
            .map(|(id, state)| (id.to_owned(), state))
            .collect(),
        pending,
    }
}

fn deliver(
    path: &Path,
    ledger: &mut Ledger,
    project: &str,
    running: &dyn Fn() -> bool,
    mut send: impl FnMut(&Notice) -> Result<bool>,
) -> Result<()> {
    while running() {
        let Some(first) = ledger.get_mut(project).filter(|p| !p.pending.is_empty()) else {
            break;
        };
        let notice = first.pending.remove(0);
        // If we crash after dispatch, the runtime may have accepted the notice already.
        write_json(path, ledger)?;
        match send(&notice) {
            Ok(true) => {}
            Ok(false) => {
                // Stop took effect before dispatch. Keep the notice for Resume.
                ledger.get_mut(project).unwrap().pending.insert(0, notice);
                write_json(path, ledger)?;
                break;
            }
            Err(error) => crate::applog::write(&format!("Informed agent {}: {error}", notice.cook)),
        }
    }
    Ok(())
}

struct Delivery<'a> {
    bridge: &'a KitchenBridge,
    threads: &'a Threads,
    rooms: &'a Rooms,
    running: &'a dyn Fn() -> bool,
    path: &'a Path,
}

impl Delivery<'_> {
    fn project(&self, project: &Project, ledger: &mut Ledger) -> Result<()> {
        let lists = crate::arci_lists::list(self.bridge.store().dir(), &project.id)?;
        if !lists.values().any(|l| !l.informed_agents.is_empty()) {
            if ledger.remove(&project.id).is_some() {
                write_json(self.path, ledger)?;
            }
            return Ok(());
        }
        let before = ledger.entry(project.id.clone()).or_default();
        let next = observe(before, &beads::list(self.bridge, project)?, &lists);
        let pending = !next.pending.is_empty();
        if *before != next {
            *before = next;
            write_json(self.path, ledger)?;
        }
        if !pending || !(self.running)() {
            return Ok(());
        }
        let status = self.bridge.status(project)?;
        let host = self.bridge.host_author().name;
        let members = self
            .rooms
            .view(&project.id)
            .map(|r| r.members)
            .unwrap_or_default();
        deliver(self.path, ledger, &project.id, self.running, |notice| {
            let Some(cook) = available(&status.agents, &host, &members)
                .find(|n| n.eq_ignore_ascii_case(&notice.cook))
            else {
                return Ok(true);
            };
            self.threads.send_informed_notice(
                self.bridge,
                project,
                cook,
                &notice.text(),
                self.running,
            )
        })
    }
}

pub(crate) fn tick(
    bridge: &KitchenBridge,
    threads: &Threads,
    rooms: &Rooms,
    running: &dyn Fn() -> bool,
) -> Result<()> {
    let path = bridge.store().dir().join("informed-notices.json");
    let mut ledger: Ledger = read_json(&path)?.unwrap_or_default();
    let delivery = Delivery {
        bridge,
        threads,
        rooms,
        running,
        path: &path,
    };
    for project in bridge.store().load_projects()?.unwrap_or_default() {
        if !running() {
            break;
        }
        if let Err(error) = delivery.project(&project, &mut ledger) {
            crate::applog::write(&format!("Informed agents in {}: {error}", project.name));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn bead(id: &str, status: &str, kind: &str) -> Bead {
        serde_json::from_value(json!({
            "id": id, "status": status, "issue_type": kind, "title": id
        }))
        .unwrap()
    }

    #[test]
    fn only_explicitly_picked_agents_hear_observed_task_changes() {
        let lists = BTreeMap::from([
            (
                "demo-1".into(),
                Lists {
                    informed: vec!["fern".into(), "Ana".into()],
                    informed_agents: vec!["fern".into()],
                    ..Default::default()
                },
            ),
            (
                "demo-2".into(),
                Lists {
                    informed: vec!["old-agent".into()],
                    ..Default::default()
                },
            ),
            (
                "demo-3".into(),
                Lists {
                    informed: vec!["fern".into()],
                    informed_agents: vec!["fern".into()],
                    ..Default::default()
                },
            ),
        ]);
        let first = [
            bead("demo-1", "open", "task"),
            bead("demo-2", "open", "task"),
            bead("demo-3", "open", "epic"),
        ];
        let seen = observe(&Observed::default(), &first, &lists);
        assert!(seen.pending.is_empty());
        let blocked = [
            bead("demo-1", "blocked", "task"),
            bead("demo-2", "blocked", "task"),
            bead("demo-3", "blocked", "epic"),
        ];
        let changes = observe(&seen, &blocked, &lists);
        assert_eq!(changes.pending.len(), 1);
        assert_eq!(changes.pending[0].cook, "fern");
        assert_eq!(changes.pending[0].text(), "task-1 is blocked.");
        assert_eq!(observe(&changes, &blocked, &lists).pending, changes.pending);
        let done = [bead("demo-1", "closed", "task")];
        let changes = observe(&changes, &done, &lists);
        assert_eq!(changes.pending.len(), 1);
        assert_eq!(changes.pending[0].text(), "task-1 is done.");
        assert!(observe(&changes, &done, &BTreeMap::new())
            .pending
            .is_empty());
    }

    #[test]
    fn the_first_poll_can_find_a_change_that_happened_since_the_host_picked_the_agent() {
        let open = [bead("demo-1", "open", "task")];
        let blocked = [bead("demo-1", "blocked", "task")];
        let lists = BTreeMap::from([(
            "demo-1".into(),
            Lists {
                informed: vec!["fern".into()],
                informed_agents: vec!["fern".into()],
                informed_baseline: baseline(&open, "demo-1"),
                ..Default::default()
            },
        )]);
        let changed = observe(&Observed::default(), &blocked, &lists);
        assert_eq!(changed.pending.len(), 1);
        assert_eq!(changed.pending[0].text(), "task-1 is blocked.");
    }

    #[test]
    fn stop_keeps_a_notice_and_resume_dispatches_it_once_after_reload() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("notices.json");
        let mut ledger = BTreeMap::from([(
            "p".into(),
            Observed {
                states: BTreeMap::new(),
                pending: vec![Notice {
                    bead: "demo-1".into(),
                    cook: "fern".into(),
                    to: State::Done,
                }],
            },
        )]);
        deliver(&path, &mut ledger, "p", &|| false, |_| {
            panic!("dispatched during Stop")
        })
        .unwrap();
        deliver(&path, &mut ledger, "p", &|| true, |_| Ok(false)).unwrap();
        let mut ledger: Ledger = read_json(&path).unwrap().unwrap();
        let mut sent = Vec::new();
        deliver(&path, &mut ledger, "p", &|| true, |n| {
            sent.push(n.text());
            Ok(true)
        })
        .unwrap();
        let mut reloaded: Ledger = read_json(&path).unwrap().unwrap();
        deliver(&path, &mut reloaded, "p", &|| true, |_| {
            panic!("dispatched twice")
        })
        .unwrap();
        assert_eq!(sent, ["task-1 is done."]);
    }
}
