//! Who is Consulted on a task and who is Informed of it: lists of people and
//! agents beside the task's Accountable person and Responsible owner.
//!
//! Like Accountable, the lists live in Yoke's own folder, not bd, and only the
//! host's window changes them, through `set`, which refuses a setter who isn't
//! one of the project's people. Each change is a line in `arci-lists.jsonl`
//! with the list before it, so it can be undone.

use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::bridge::{BridgeError, Result};
use crate::store::{read_json, write_json};

const FILE: &str = "arci-lists.json";
pub const LOG: &str = "arci-lists.jsonl";

/// The most names one list holds.
const MOST: usize = 40;

/// Held across each read, change and write of the file, so two edits can't lose one.
static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Lists {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub consulted: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub informed: Vec<String>,
    /// Display names explicitly picked as agents by the host, mapped to swarm handles.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub informed_agents: BTreeMap<String, String>,
    /// State when the first agent was picked, before the background watcher has seen the task.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) informed_baseline: Option<crate::task_informed::Baseline>,
}

/// Project id → bead id → its lists.
type Saved = BTreeMap<String, BTreeMap<String, Lists>>;

/// Bead id → its Consulted and Informed lists, in `project`; tasks with neither aren't listed.
pub fn list(dir: &Path, project: &str) -> Result<BTreeMap<String, Lists>> {
    let saved: Saved = read_json(&dir.join(FILE))?.unwrap_or_default();
    Ok(saved.get(project).cloned().unwrap_or_default())
}

#[derive(Serialize)]
struct Line<'a> {
    at: u64,
    project: &'a str,
    bead: &'a str,
    by: &'a str,
    list: &'a str,
    before: &'a [String],
    after: &'a [String],
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    agents_before: &'a BTreeMap<String, String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    agents_after: &'a BTreeMap<String, String>,
}

/// Names as a list keeps them: trimmed, one line each, once each (case aside), in order.
fn clean(names: &[String]) -> Result<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for n in names {
        let n = n.trim();
        if n.contains(['\n', '\r']) {
            return Err(BridgeError::Invalid("a name is one line".into()));
        }
        if !n.is_empty() && !out.iter().any(|o| o.eq_ignore_ascii_case(n)) {
            out.push(n.to_string());
        }
    }
    if out.len() > MOST {
        return Err(BridgeError::Invalid(format!(
            "a list holds at most {MOST} names"
        )));
    }
    Ok(out)
}

/// Replace `bead`'s `which` list ("consulted" or "informed") with `names`, as
/// `by`, who must be among `people`.
#[cfg(test)]
pub fn set(
    dir: &Path,
    project: &str,
    bead: &str,
    which: &str,
    names: &[String],
    by: &str,
    people: &[String],
) -> Result<()> {
    set_with_agents(
        dir,
        project,
        bead,
        which,
        names,
        by,
        people,
        &BTreeMap::new(),
        None,
    )
    .map(|_| ())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn set_with_agents(
    dir: &Path,
    project: &str,
    bead: &str,
    which: &str,
    names: &[String],
    by: &str,
    people: &[String],
    agents: &BTreeMap<String, String>,
    baseline: Option<crate::task_informed::Baseline>,
) -> Result<Lists> {
    crate::beads::check_bead_id(bead)?;
    let by = people
        .iter()
        .find(|p| p.eq_ignore_ascii_case(by.trim()))
        .ok_or_else(|| {
            BridgeError::Invalid(
                "only an Owner or Collaborator can change who is Consulted or Informed".into(),
            )
        })?;
    let after = clean(names)?;
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let path = dir.join(FILE);
    let mut saved: Saved = read_json(&path)?.unwrap_or_default();
    let beads = saved.entry(project.to_string()).or_default();
    let lists = beads.entry(bead.to_string()).or_default();
    let slot = match which {
        "consulted" => &mut lists.consulted,
        "informed" => &mut lists.informed,
        _ => return Err(BridgeError::Invalid(format!("no such list: {which:?}"))),
    };
    let agents_before = lists.informed_agents.clone();
    let agents_after = if which == "informed" {
        after
            .iter()
            .filter_map(|name| {
                agents_before
                    .iter()
                    .chain(agents)
                    .find(|(a, _)| a.eq_ignore_ascii_case(name))
                    .map(|(_, handle)| (name.clone(), handle.clone()))
            })
            .collect()
    } else {
        agents_before.clone()
    };
    if *slot == after && agents_before == agents_after {
        return Ok(lists.clone());
    }
    let before = std::mem::replace(slot, after.clone());
    if agents_after.is_empty() {
        lists.informed_baseline = None;
    } else if agents_before.is_empty() {
        lists.informed_baseline = baseline;
    }
    lists.informed_agents.clone_from(&agents_after);
    let updated = lists.clone();
    if updated == Lists::default() {
        beads.remove(bead);
    }
    if beads.is_empty() {
        saved.remove(project);
    }
    write_json(&path, &saved)?;
    let line = serde_json::to_string(&Line {
        at: crate::chat::now_ms(),
        project,
        bead,
        by,
        list: which,
        before: &before,
        after: &after,
        agents_before: &agents_before,
        agents_after: &agents_after,
    })
    .map_err(|e| BridgeError::Failed(e.to_string()))?;
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(LOG))
        .and_then(|mut f| writeln!(f, "{line}"))?;
    Ok(updated)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    fn people() -> Vec<String> {
        names(&["DROdio", "Ana"])
    }

    #[test]
    fn a_person_sets_each_list_with_people_and_agents_and_each_change_is_logged() {
        let dir = tempfile::tempdir().unwrap();
        let p = people();
        set(
            dir.path(),
            "p",
            "demo-1",
            "consulted",
            &names(&[" Ana ", "fern", "ana", ""]),
            "DROdio",
            &p,
        )
        .unwrap();
        set(
            dir.path(),
            "p",
            "demo-1",
            "informed",
            &names(&["cl-106"]),
            "ana",
            &p,
        )
        .unwrap();
        let got = list(dir.path(), "p").unwrap();
        assert_eq!(got["demo-1"].consulted, ["Ana", "fern"]);
        assert_eq!(got["demo-1"].informed, ["cl-106"]);
        set(dir.path(), "p", "demo-1", "consulted", &[], "DROdio", &p).unwrap();
        set(dir.path(), "p", "demo-1", "informed", &[], "DROdio", &p).unwrap();
        assert!(list(dir.path(), "p").unwrap().is_empty());
        let log = std::fs::read_to_string(dir.path().join(LOG)).unwrap();
        let lines: Vec<serde_json::Value> = log
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[1]["by"], "Ana");
        assert_eq!(lines[2]["list"], "consulted");
        assert_eq!(lines[2]["before"], serde_json::json!(["Ana", "fern"]));
        assert_eq!(lines[2]["after"], serde_json::json!([]));
    }

    #[test]
    fn only_explicit_agent_picks_survive_reloads_and_edits() {
        let dir = tempfile::tempdir().unwrap();
        let p = people();
        let names = names(&["Ana", "fern"]);
        set(dir.path(), "p", "demo-1", "informed", &names, "DROdio", &p).unwrap();
        assert!(list(dir.path(), "p").unwrap()["demo-1"]
            .informed_agents
            .is_empty());
        let updated = set_with_agents(
            dir.path(),
            "p",
            "demo-1",
            "informed",
            &names,
            "DROdio",
            &p,
            &BTreeMap::from([("fern".into(), "fern-1".into())]),
            None,
        )
        .unwrap();
        assert_eq!(
            updated.informed_agents,
            BTreeMap::from([("fern".into(), "fern-1".into())])
        );
        assert_eq!(list(dir.path(), "p").unwrap()["demo-1"], updated);
        set(
            dir.path(),
            "p",
            "demo-1",
            "informed",
            &names[..1],
            "DROdio",
            &p,
        )
        .unwrap();
        assert!(list(dir.path(), "p").unwrap()["demo-1"]
            .informed_agents
            .is_empty());
    }

    #[test]
    fn an_agent_cant_change_a_list_and_bad_input_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let p = people();
        assert!(set(
            dir.path(),
            "p",
            "demo-1",
            "informed",
            &names(&["Ana"]),
            "cl-106",
            &p
        )
        .is_err());
        assert!(set(
            dir.path(),
            "p",
            "demo-1",
            "watchers",
            &names(&["Ana"]),
            "DROdio",
            &p
        )
        .is_err());
        assert!(set(
            dir.path(),
            "p",
            "demo-1",
            "informed",
            &names(&["a\nb"]),
            "DROdio",
            &p
        )
        .is_err());
        assert!(set(
            dir.path(),
            "p",
            "--all",
            "informed",
            &names(&["Ana"]),
            "DROdio",
            &p
        )
        .is_err());
        let many: Vec<String> = (0..=MOST).map(|i| format!("a{i}")).collect();
        assert!(set(dir.path(), "p", "demo-1", "informed", &many, "DROdio", &p).is_err());
        assert!(list(dir.path(), "p").unwrap().is_empty());
        assert!(!dir.path().join(LOG).exists());
    }
}
