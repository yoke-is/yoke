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
    pub consulted: Vec<Entry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub informed: Vec<Entry>,
}

/// Person selections have a stable ID and a display name to show when the person is away.
/// Agent selections and older files use the original name-only representation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Entry {
    Person { id: String, name: String },
    Name(String),
}

impl Entry {
    pub fn name(&self) -> &str {
        match self {
            Self::Person { name, .. } | Self::Name(name) => name,
        }
    }

    pub fn id(&self) -> Option<&str> {
        match self {
            Self::Person { id, .. } => Some(id),
            Self::Name(_) => None,
        }
    }
}

impl From<&str> for Entry {
    fn from(name: &str) -> Self {
        Self::Name(name.into())
    }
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
    before: &'a [Entry],
    after: &'a [Entry],
}

/// Trim display names and retain each ID (or, for legacy entries, each name) once.
fn clean(entries: &[Entry]) -> Result<Vec<Entry>> {
    let mut out = Vec::new();
    for entry in entries {
        let (id, name) = match entry {
            Entry::Person { id, name } => (Some(id.as_str()), name),
            Entry::Name(name) => (None, name),
        };
        let name = name.trim();
        if name.contains(['\n', '\r']) {
            return Err(BridgeError::Invalid("a name is one line".into()));
        }
        if let Some(id) = id {
            if id.trim().is_empty() || id.contains(char::is_whitespace) || name.is_empty() {
                return Err(BridgeError::Invalid(
                    "a person needs an ID and a name".into(),
                ));
            }
            if !out
                .iter()
                .any(|previous| matches!(previous, Entry::Person { id: seen, .. } if seen == id))
            {
                out.push(Entry::Person {
                    id: id.into(),
                    name: name.into(),
                });
            }
        } else if !name.is_empty()
            && !out.iter().any(
                |previous| matches!(previous, Entry::Name(seen) if seen.eq_ignore_ascii_case(name)),
            )
        {
            out.push(Entry::Name(name.into()));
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
pub fn set(
    dir: &Path,
    project: &str,
    bead: &str,
    which: &str,
    names: &[Entry],
    by: &str,
    people: &[String],
) -> Result<()> {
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
    if *slot == after {
        return Ok(());
    }
    let before = std::mem::replace(slot, after.clone());
    if *lists == Lists::default() {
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
    })
    .map_err(|e| BridgeError::Failed(e.to_string()))?;
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(LOG))
        .and_then(|mut f| writeln!(f, "{line}"))?;
    Ok(())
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

    fn entries(v: &[&str]) -> Vec<Entry> {
        v.iter().map(|s| Entry::from(*s)).collect()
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
            &entries(&[" Ana ", "fern", "ana", ""]),
            "DROdio",
            &p,
        )
        .unwrap();
        set(
            dir.path(),
            "p",
            "demo-1",
            "informed",
            &entries(&["cl-106"]),
            "ana",
            &p,
        )
        .unwrap();
        let got = list(dir.path(), "p").unwrap();
        assert_eq!(got["demo-1"].consulted, entries(&["Ana", "fern"]));
        assert_eq!(got["demo-1"].informed, entries(&["cl-106"]));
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
    fn an_agent_cant_change_a_list_and_bad_input_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let p = people();
        assert!(set(
            dir.path(),
            "p",
            "demo-1",
            "informed",
            &entries(&["Ana"]),
            "cl-106",
            &p
        )
        .is_err());
        assert!(set(
            dir.path(),
            "p",
            "demo-1",
            "watchers",
            &entries(&["Ana"]),
            "DROdio",
            &p
        )
        .is_err());
        assert!(set(
            dir.path(),
            "p",
            "demo-1",
            "informed",
            &entries(&["a\nb"]),
            "DROdio",
            &p
        )
        .is_err());
        assert!(set(
            dir.path(),
            "p",
            "--all",
            "informed",
            &entries(&["Ana"]),
            "DROdio",
            &p
        )
        .is_err());
        let many: Vec<_> = (0..=MOST).map(|i| Entry::Name(format!("a{i}"))).collect();
        assert!(set(dir.path(), "p", "demo-1", "informed", &many, "DROdio", &p).is_err());
        assert!(list(dir.path(), "p").unwrap().is_empty());
        assert!(!dir.path().join(LOG).exists());
    }

    #[test]
    fn existing_names_and_people_with_the_same_name_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join(FILE),
            r#"{"p":{"demo-1":{"consulted":["fern"]}}}"#,
        )
        .unwrap();
        let person = |id: &str| Entry::Person {
            id: id.into(),
            name: "Ana".into(),
        };
        let picks = [person("a"), person("b"), person("a")];
        set(
            dir.path(),
            "p",
            "demo-1",
            "informed",
            &picks,
            "DROdio",
            &people(),
        )
        .unwrap();
        let saved = list(dir.path(), "p").unwrap();
        assert_eq!(saved["demo-1"].consulted, entries(&["fern"]));
        assert_eq!(saved["demo-1"].informed, picks[..2]);
    }
}
