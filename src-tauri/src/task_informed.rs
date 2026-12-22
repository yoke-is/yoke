//! Agents the host put on a task's Informed list hear when it becomes blocked or done: one line
//! from Yoke per change, ticketed to the agent and shown in the project's chat as Yoke's.
//!
//! The host's Mac looks at each project whose Informed lists name anyone by name only (agents are
//! kept that way; people by their member id), remembers each task's state in
//! `informed-notices.json`, and queues a notice for a change it sees between two looks. Nothing
//! is looked at or sent while everything is stopped, so what changes meanwhile goes on Resume. A
//! notice leaves the queue before it is sent, so a crash mid-send never sends it twice.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::arci_lists::{Entry, Lists};
use crate::beads::{self, Bead};
use crate::bridge::{AgentState, BridgeError, KitchenBridge, Result};
use crate::chat::Threads;
use crate::room::Member;
use crate::rooms::Rooms;
use crate::store::{read_json, write_json, Project};
use crate::task_changes::{task_states, State};

pub const EVERY: Duration = Duration::from_secs(30);
const FILE: &str = "informed-notices.json";
/// Tries for a notice the swarm refused before queueing it, one a look: about two and a half minutes.
const ATTEMPTS: u8 = 6;

/// Project id → what was seen of it.
type Ledger = BTreeMap<String, Observed>;

#[derive(Default, PartialEq, Deserialize, Serialize)]
struct Observed {
    /// Each task's state at the last look.
    states: BTreeMap<String, Option<State>>,
    pending: Vec<Notice>,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
struct Notice {
    bead: String,
    title: String,
    /// The name as the Informed list has it.
    name: String,
    to: State,
    #[serde(default)]
    attempts: u8,
}

impl Notice {
    fn text(&self) -> String {
        let id = self.bead.rsplit('-').next().unwrap_or(&self.bead);
        let title: String = self.title.split_whitespace().collect::<Vec<_>>().join(" ");
        let title: String = if title.chars().count() > 80 {
            title.chars().take(79).chain(['…']).collect()
        } else {
            title
        };
        let state = match self.to {
            State::Blocked => "blocked",
            State::Done => "done",
        };
        format!("task-{id} ({title}) is {state}. You're on its Informed list.")
    }
}

/// The names on `lists`' Informed lists that aren't a member's pick: those an agent can be.
fn named(l: &Lists) -> impl Iterator<Item = &str> {
    l.informed.iter().filter_map(|e| match e {
        Entry::Name(n) => Some(n.as_str()),
        Entry::Person { .. } => None,
    })
}

/// The agent the host's `name` on an Informed list is: one of the project's agents other than its
/// Concierge, by its handle or its display name, unless a person goes by that name.
pub(crate) fn agent_named<'a>(
    name: &str,
    agents: &'a [AgentState],
    aliases: Option<&BTreeMap<String, String>>,
    host: &str,
    members: &[Member],
) -> Option<&'a str> {
    let name = name.trim();
    let person = name.eq_ignore_ascii_case(host.trim())
        || (members.iter()).any(|m| m.admitted && name.eq_ignore_ascii_case(m.name.trim()));
    if person || name.is_empty() {
        return None;
    }
    let alias = |cook: &str| aliases.and_then(|a| a.get(cook)).map(String::as_str);
    agents
        .iter()
        .filter(|a| a.role != "sous" && crate::agents::check_cook(&a.name).is_ok())
        .find(|a| {
            a.name.eq_ignore_ascii_case(name)
                || alias(&a.name).is_some_and(|alias| alias.eq_ignore_ascii_case(name))
        })
        .map(|a| a.name.as_str())
}

/// The next look: what is now blocked or done that wasn't at the last one, for each name on the
/// task's list, on top of what still waits. A task seen for the first time isn't news, and a
/// notice whose task changed back, or whose name left the list, is dropped.
fn observe(was: &Observed, beads: &[Bead], lists: &BTreeMap<String, Lists>) -> Observed {
    let by_id: HashMap<_, _> = beads.iter().map(|b| (b.id.as_str(), b)).collect();
    let states = task_states(&by_id);
    let listed = |bead: &str, name: &str| {
        (lists.get(bead).into_iter())
            .flat_map(named)
            .any(|n| n.eq_ignore_ascii_case(name))
    };
    let mut pending: Vec<Notice> = (was.pending.iter())
        .filter(|n| states.get(n.bead.as_str()) == Some(&Some(n.to)) && listed(&n.bead, &n.name))
        .cloned()
        .collect();
    let mut changed: Vec<_> = (states.iter())
        .filter_map(|(&bead, &to)| {
            let to = to?;
            let before = was.states.get(bead)?;
            (*before != Some(to) && beads::check_bead_id(bead).is_ok()).then_some((bead, to))
        })
        .collect();
    changed.sort_by_key(|(bead, _)| *bead);
    for (bead, to) in changed {
        for name in lists.get(bead).into_iter().flat_map(named) {
            pending.push(Notice {
                bead: bead.into(),
                title: by_id[bead].title.clone(),
                name: name.into(),
                to,
                attempts: 0,
            });
        }
    }
    Observed {
        states: (states.into_iter())
            .map(|(id, state)| (id.to_owned(), state))
            .collect(),
        pending,
    }
}

enum Sent {
    /// Went, or was dropped as needing no notice.
    Done,
    /// Stop came first: it waits.
    Stopped,
}

/// Send `project`'s waiting notices in order, saving the ledger before each send. A refusal is
/// tried again at later looks; a send that may have gone is never repeated, and `failed` says so.
fn deliver(
    path: &Path,
    ledger: &mut Ledger,
    project: &str,
    running: &dyn Fn() -> bool,
    mut send: impl FnMut(&Notice) -> Result<Sent>,
    mut failed: impl FnMut(&Notice, bool) -> Result<()>,
) -> Result<()> {
    let waiting = ledger.get(project).map_or(0, |p| p.pending.len());
    for _ in 0..waiting {
        if !running() {
            break;
        }
        let Some(observed) = ledger.get_mut(project) else {
            break;
        };
        let mut notice = observed.pending.remove(0);
        write_json(path, ledger)?;
        let back = |ledger: &mut Ledger, notice: Notice, first: bool| -> Result<()> {
            let pending = &mut ledger.entry(project.into()).or_default().pending;
            if first {
                pending.insert(0, notice);
            } else {
                pending.push(notice);
            }
            Ok(write_json(path, ledger)?)
        };
        match send(&notice) {
            Ok(Sent::Done) => {}
            Ok(Sent::Stopped) => {
                back(ledger, notice, true)?;
                break;
            }
            Err(error) => {
                crate::applog::write(&format!("Informed agent {}: {error}", notice.name));
                let uncertain = matches!(error, BridgeError::Unconfirmed(_));
                notice.attempts += 1;
                if uncertain || notice.attempts >= ATTEMPTS {
                    failed(&notice, uncertain)?;
                } else {
                    back(ledger, notice, false)?;
                }
            }
        }
    }
    Ok(())
}

struct Look<'a> {
    bridge: &'a KitchenBridge,
    threads: &'a Threads,
    rooms: &'a Rooms,
    running: &'a dyn Fn() -> bool,
    path: &'a Path,
}

impl Look<'_> {
    fn project(&self, project: &Project, ledger: &mut Ledger) -> Result<()> {
        let dir = self.bridge.store().dir();
        let lists = crate::arci_lists::list(dir, &project.id)?;
        if !lists.values().any(|l| named(l).next().is_some()) {
            if ledger.remove(&project.id).is_some() {
                write_json(self.path, ledger)?;
            }
            return Ok(());
        }
        let beads = beads::recent(self.bridge, project, beads::READ_TIMEOUT)?;
        let before = ledger.entry(project.id.clone()).or_default();
        let next = observe(before, &beads, &lists);
        let waiting = !next.pending.is_empty();
        if *before != next {
            *before = next;
            write_json(self.path, ledger)?;
        }
        if !waiting || !(self.running)() {
            return Ok(());
        }
        let agents = self.bridge.status(project)?.agents;
        let aliases = crate::agents::load_aliases(self.bridge.store())?;
        let aliases = aliases.projects.get(&project.id);
        let host = self.bridge.host_author().name;
        let members = (self.rooms.view(&project.id))
            .map(|r| r.members)
            .unwrap_or_default();
        let mut told = std::collections::HashSet::new();
        deliver(
            self.path,
            ledger,
            &project.id,
            self.running,
            |notice| {
                // The list as it is now: the host may have taken the name off since the look.
                let now = crate::arci_lists::list(dir, &project.id)?;
                let listed = (now.get(&notice.bead).into_iter())
                    .flat_map(named)
                    .any(|n| n.eq_ignore_ascii_case(&notice.name));
                // A person's name, or an agent no longer in the project, is no one to ticket.
                let cook = agent_named(&notice.name, &agents, aliases, &host, &members);
                let (true, Some(cook)) = (listed, cook) else {
                    return Ok(Sent::Done);
                };
                // An agent listed by both its handle and its display name hears a change once.
                if !told.insert((notice.bead.clone(), notice.to as u8, cook.to_string())) {
                    return Ok(Sent::Done);
                }
                if !(self.running)() {
                    return Ok(Sent::Stopped);
                }
                let text = notice.text();
                let ticket = self.bridge.send_notice(project, cook, &text)?;
                // It went, so it is never sent again: a chat that can't keep it is tried once more,
                // then the app log has it.
                let record = || {
                    self.threads
                        .record_notice(project, Some(cook), ticket.clone(), &text)
                };
                if let Err(e) = record().or_else(|_| record()) {
                    crate::applog::write(&format!(
                        "Informed agent {cook}: told, but the chat couldn't keep it: {e}"
                    ));
                }
                Ok(Sent::Done)
            },
            |notice, uncertain| {
                let said = if uncertain {
                    "Yoke may not have told"
                } else {
                    "Yoke couldn't tell"
                };
                let line = format!("{said} {}: {}", notice.name, notice.text());
                Ok(self.threads.record_notice(project, None, None, &line)?)
            },
        )
    }
}

/// One look at every project this Mac hosts.
pub(crate) fn tick(
    bridge: &KitchenBridge,
    threads: &Threads,
    rooms: &Rooms,
    hosts: &dyn Fn(&str) -> bool,
    running: &dyn Fn() -> bool,
) -> Result<()> {
    let path = bridge.store().dir().join(FILE);
    let mut ledger: Ledger = read_json(&path)?.unwrap_or_default();
    let look = Look {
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
        if !hosts(&project.id) {
            continue;
        }
        if let Err(error) = look.project(&project, &mut ledger) {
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
            "id": id, "status": status, "issue_type": kind, "title": format!("Title {id}")
        }))
        .unwrap()
    }

    fn informed(names: &[&str]) -> Lists {
        Lists {
            informed: names.iter().map(|n| Entry::from(*n)).collect(),
            ..Default::default()
        }
    }

    fn notice(name: &str) -> Notice {
        Notice {
            bead: "demo-1".into(),
            title: "Ship it".into(),
            name: name.into(),
            to: State::Done,
            attempts: 0,
        }
    }

    #[test]
    fn a_look_doesnt_start_a_bead_list_after_others_writes() {
        use crate::bridge::tests::{embedded_project, lists_run, shown};
        let (rig, p, manifest) = embedded_project(Duration::from_secs(3600));
        let dir = rig.bridge.store().dir().to_path_buf();
        let names = [Entry::from("fern")];
        let people = ["Dan".to_string()];
        crate::arci_lists::set(&dir, &p.id, "r-1", "informed", &names, "Dan", &people).unwrap();
        shown(&rig, &p).unwrap();
        std::fs::write(&manifest, "root-2").unwrap();
        let unused = std::sync::Arc::new(KitchenBridge::open_unresolved(crate::store::Store::new(
            dir.clone(),
        )));
        let threads = std::sync::Arc::new(Threads::new(&dir));
        let rooms = Rooms::new(dir.clone(), unused, threads.clone());
        tick(&rig.bridge, &threads, &rooms, &|_| true, &|| true).unwrap();
        let seen: Ledger = read_json(&dir.join(FILE)).unwrap().unwrap();
        assert!(seen[&p.id].states.contains_key("r-1"), "it looked");
        assert_eq!(lists_run(&rig), 1);
    }

    #[test]
    fn each_name_on_the_list_hears_each_change_once_and_a_reversed_change_is_dropped() {
        let lists = BTreeMap::from([
            ("demo-1".to_string(), informed(&["fern", "Ana"])),
            ("demo-2".to_string(), Lists::default()),
            ("demo-3".to_string(), informed(&["fern"])),
        ]);
        let first = [
            bead("demo-1", "open", "task"),
            bead("demo-2", "open", "task"),
            bead("demo-3", "open", "epic"),
        ];
        let seen = observe(&Observed::default(), &first, &lists);
        assert!(seen.pending.is_empty(), "a task seen first isn't news");
        let blocked = [
            bead("demo-1", "blocked", "task"),
            bead("demo-2", "blocked", "task"),
            bead("demo-3", "blocked", "epic"),
        ];
        let changed = observe(&seen, &blocked, &lists);
        let names: Vec<_> = changed.pending.iter().map(|n| n.name.as_str()).collect();
        assert_eq!(names, ["fern", "Ana"]);
        assert_eq!(
            changed.pending[0].text(),
            "task-1 (Title demo-1) is blocked. You're on its Informed list."
        );
        assert_eq!(observe(&changed, &blocked, &lists).pending, changed.pending);
        let open = [bead("demo-1", "open", "task")];
        assert!(observe(&changed, &open, &lists).pending.is_empty());
        let off = BTreeMap::from([("demo-1".to_string(), informed(&["Ana"]))]);
        let left: Vec<_> = (observe(&changed, &blocked, &off).pending.into_iter())
            .map(|n| n.name)
            .collect();
        assert_eq!(left, ["Ana"]);
    }

    #[test]
    fn a_member_picked_by_id_is_not_an_agent_name() {
        let lists = BTreeMap::from([(
            "demo-1".to_string(),
            Lists {
                informed: vec![Entry::Person {
                    id: "m1".into(),
                    name: "fern".into(),
                }],
                ..Default::default()
            },
        )]);
        let seen = observe(
            &Observed::default(),
            &[bead("demo-1", "open", "task")],
            &lists,
        );
        let done = observe(&seen, &[bead("demo-1", "closed", "task")], &lists);
        assert!(done.pending.is_empty());
    }

    #[test]
    fn a_name_is_an_agent_by_handle_or_display_name_but_never_a_person_or_the_concierge() {
        let agent = |name: &str, role: &str| AgentState {
            name: name.into(),
            role: role.into(),
            ..Default::default()
        };
        let agents = [
            agent("sous", "sous"),
            agent("cl-106", "cook"),
            agent("fern", "cook"),
        ];
        let aliases = BTreeMap::from([("cl-106".to_string(), "Wren".to_string())]);
        let members: [Member; 1] =
            [
                serde_json::from_value(json!({"id": "m1", "name": "Fern", "admitted": true}))
                    .unwrap(),
            ];
        let find = |name| agent_named(name, &agents, Some(&aliases), "DROdio", &members);
        assert_eq!(find("wren"), Some("cl-106"));
        assert_eq!(find("CL-106"), Some("cl-106"));
        assert_eq!(find("sous"), None);
        assert_eq!(find("fern"), None, "a person goes by that name");
        assert_eq!(find("DROdio"), None);
        assert_eq!(
            agent_named("fern", &agents, None, "DROdio", &[]),
            Some("fern")
        );
    }

    #[test]
    fn stop_keeps_a_notice_and_resume_sends_it_once_even_after_a_reload() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE);
        let mut ledger = BTreeMap::from([(
            "p".to_string(),
            Observed {
                states: BTreeMap::new(),
                pending: vec![notice("fern")],
            },
        )]);
        let never = |_: &Notice, _: bool| -> Result<()> { panic!("reported a failure") };
        deliver(
            &path,
            &mut ledger,
            "p",
            &|| false,
            |_| panic!("sent while stopped"),
            never,
        )
        .unwrap();
        deliver(
            &path,
            &mut ledger,
            "p",
            &|| true,
            |_| Ok(Sent::Stopped),
            never,
        )
        .unwrap();
        let mut ledger: Ledger = read_json(&path).unwrap().unwrap();
        assert_eq!(ledger["p"].pending, [notice("fern")]);
        let mut sent = Vec::new();
        deliver(
            &path,
            &mut ledger,
            "p",
            &|| true,
            |n| {
                sent.push(n.name.clone());
                Ok(Sent::Done)
            },
            never,
        )
        .unwrap();
        let mut reloaded: Ledger = read_json(&path).unwrap().unwrap();
        deliver(
            &path,
            &mut reloaded,
            "p",
            &|| true,
            |_| panic!("sent twice"),
            never,
        )
        .unwrap();
        assert_eq!(sent, ["fern"]);
    }

    #[test]
    fn a_refusal_is_tried_again_but_a_send_that_may_have_gone_never_is() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE);
        let mut ledger = BTreeMap::from([(
            "p".to_string(),
            Observed {
                states: BTreeMap::new(),
                pending: vec![notice("fern")],
            },
        )]);
        for _ in 1..ATTEMPTS {
            deliver(
                &path,
                &mut ledger,
                "p",
                &|| true,
                |_| Err(BridgeError::NotDelivered("no kitchen".into())),
                |_, _| panic!("gave up too soon"),
            )
            .unwrap();
        }
        assert_eq!(ledger["p"].pending[0].attempts, ATTEMPTS - 1);
        let mut failures = Vec::new();
        deliver(
            &path,
            &mut ledger,
            "p",
            &|| true,
            |_| Err(BridgeError::Unconfirmed("connection lost".into())),
            |n, uncertain| {
                failures.push((n.name.clone(), uncertain));
                Ok(())
            },
        )
        .unwrap();
        let reloaded: Ledger = read_json(&path).unwrap().unwrap();
        assert!(reloaded["p"].pending.is_empty());
        assert_eq!(failures, [("fern".to_string(), true)]);
    }
}
