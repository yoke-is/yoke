//! When each blocked task's current block began, as this Mac saw it: bd keeps the time of a task's
//! last edit, not of its block, and the version here can't list label changes.
//!
//! `block-starts.json` holds, for each project, when its tasks were last looked at and each task
//! that was blocked then. A block seen between two looks close together began then. One first seen
//! after a longer time without a look (Yoke was closed, the Mac slept) has no known start, and
//! says so. A block that holds across such a time keeps its start.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::beads::Bead;
use crate::store::{read_json, write_json};
use crate::task_changes::{task_states, State};

const FILE: &str = "block-starts.json";
/// The longest time between two looks for a block seen at the second to count as begun then.
const GAP_MS: u64 = 3 * 60_000;
/// A look that changed nothing is saved this often, so a restart knows when the last one was.
const SAVE_MS: u64 = 60_000;

type Ledger = BTreeMap<String, Looked>;

#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize)]
struct Looked {
    at: u64,
    blocked: BTreeMap<String, Block>,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
struct Block {
    /// Milliseconds since the epoch; none when it began unseen.
    since: Option<u64>,
    /// It is labelled as needing a person.
    needs: bool,
}

/// The tasks blocked now. A block goes on through edits and comments; it begins again once cleared,
/// and when the task comes to need a person.
fn observe(was: Option<&Looked>, beads: &[Bead], now: u64) -> Looked {
    let by_id: HashMap<_, _> = beads.iter().map(|b| (b.id.as_str(), b)).collect();
    let seen = was.is_some_and(|w| now.saturating_sub(w.at) <= GAP_MS);
    let blocked = (task_states(&by_id).into_iter())
        .filter(|(_, state)| *state == Some(State::Blocked))
        .map(|(id, _)| {
            let needs = (by_id[id].labels.iter())
                .any(|l| l == crate::asks::NEEDS_YOU || l == crate::asks::ONE_READING);
            let since = match was.and_then(|w| w.blocked.get(id)) {
                Some(b) if b.needs || !needs => b.since,
                _ => seen.then_some(now),
            };
            (id.to_owned(), Block { since, needs })
        })
        .collect();
    Looked { at: now, blocked }
}

static ONE: Mutex<()> = Mutex::new(());

/// Look at `project`'s tasks, and answer each blocked one's start. `beads` is none when they are
/// as they were at the last look.
pub fn look(
    dir: &Path,
    project: &str,
    beads: Option<&[Bead]>,
    now: u64,
) -> std::io::Result<BTreeMap<String, Option<u64>>> {
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let path = dir.join(FILE);
    let mut ledger: Ledger = read_json(&path)?.unwrap_or_default();
    let was = ledger.get(project);
    let next = match (beads, was) {
        (Some(beads), was) => observe(was, beads, now),
        (None, Some(was)) => Looked {
            at: now,
            ..was.clone()
        },
        (None, None) => return Ok(BTreeMap::new()),
    };
    let starts = (next.blocked.iter())
        .map(|(id, b)| (id.clone(), b.since))
        .collect();
    let save = was.is_none_or(|w| w.blocked != next.blocked || now.saturating_sub(w.at) >= SAVE_MS);
    if save {
        ledger.insert(project.to_owned(), next);
        write_json(&path, &ledger)?;
    }
    Ok(starts)
}

/// Look at each project in `dir`'s list that `read` answers for, and forget those no longer on it.
pub fn tick(
    dir: &Path,
    projects: &[crate::store::Project],
    read: impl Fn(&crate::store::Project) -> Option<Vec<Bead>>,
) -> std::io::Result<()> {
    for p in projects {
        if let Some(beads) = read(p) {
            look(dir, &p.id, Some(&beads), crate::chat::now_ms())?;
        }
    }
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let path = dir.join(FILE);
    let mut ledger: Ledger = read_json(&path)?.unwrap_or_default();
    let had = ledger.len();
    ledger.retain(|id, _| projects.iter().any(|p| p.id == *id));
    if ledger.len() != had {
        write_json(&path, &ledger)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const MIN: u64 = 60_000;
    const HOUR: u64 = 60 * MIN;

    fn task(status: &str, labels: &[&str], updated: &str) -> Vec<Bead> {
        vec![serde_json::from_value(json!({
            "id": "t-1", "status": status, "labels": labels, "updated_at": updated
        }))
        .unwrap()]
    }

    #[test]
    fn a_block_starts_when_seen_and_only_clearing_it_starts_it_again() {
        let d = tempfile::tempdir().unwrap();
        let at = |now: u64, beads: &[Bead]| {
            let mut all = look(d.path(), "p", Some(beads), now).unwrap();
            all.remove("t-1")
        };
        for (blocked, labels) in [("blocked", &[][..]), ("open", &["needs-you"][..])] {
            let base = if labels.is_empty() { 0 } else { 100 * HOUR };
            at(base, &task("open", &[], "a"));
            assert_eq!(at(base + MIN, &task("open", &[], "a")), None);
            let began = base + 2 * MIN;
            assert_eq!(at(began, &task(blocked, labels, "b")), Some(Some(began)));
            // Commented on or edited while blocked, then hours without a look.
            let later = began + MIN;
            assert_eq!(at(later, &task(blocked, labels, "c")), Some(Some(began)));
            let later = began + 9 * HOUR;
            assert_eq!(at(later, &task(blocked, labels, "d")), Some(Some(began)));
            // Cleared, and blocked again.
            assert_eq!(at(later + MIN, &task("open", &[], "e")), None);
            let again = later + 2 * MIN;
            assert_eq!(at(again, &task(blocked, labels, "f")), Some(Some(again)));
            at(again + MIN, &task("open", &[], "g"));
        }
    }

    #[test]
    fn a_block_that_began_unseen_has_no_known_start() {
        let d = tempfile::tempdir().unwrap();
        let blocked = task("blocked", &[], "a");
        let unknown = BTreeMap::from([("t-1".to_string(), None)]);
        assert_eq!(look(d.path(), "p", Some(&blocked), 0).unwrap(), unknown);
        assert_eq!(look(d.path(), "p", Some(&blocked), MIN).unwrap(), unknown);
        look(d.path(), "q", Some(&task("open", &[], "a")), 0).unwrap();
        assert_eq!(
            look(d.path(), "q", Some(&blocked), 4 * MIN).unwrap(),
            unknown,
            "no look for longer than counts"
        );
    }

    #[test]
    fn a_blocked_task_that_comes_to_need_a_person_counts_from_then() {
        let d = tempfile::tempdir().unwrap();
        let at = |now, labels: &[&str]| {
            let beads = task("blocked", labels, "a");
            look(d.path(), "p", Some(&beads), now).unwrap()["t-1"]
        };
        at(0, &[]);
        assert_eq!(at(MIN, &["needs-you"]), Some(MIN));
        assert_eq!(at(2 * MIN, &["needs-you", "size:S"]), Some(MIN));
    }

    #[test]
    fn a_look_that_found_nothing_new_still_counts_as_one() {
        let d = tempfile::tempdir().unwrap();
        look(d.path(), "p", Some(&task("open", &[], "a")), 0).unwrap();
        look(d.path(), "p", None, 2 * MIN).unwrap();
        let blocked = task("blocked", &[], "b");
        let starts = look(d.path(), "p", Some(&blocked), 4 * MIN).unwrap();
        assert_eq!(starts["t-1"], Some(4 * MIN));
        tick(d.path(), &[], |_| None).unwrap();
        assert_eq!(look(d.path(), "p", None, 5 * MIN).unwrap().len(), 0);
    }
}
