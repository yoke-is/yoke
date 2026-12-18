//! Each agent's autonomy, and whose requests to it its owner lets through without an approval.
//!
//! Yoke's Autonomy setting (`risk-levels.json`, [`crate::risk::Autonomy`]) is the host's one level
//! for all their agents. An agent's owner can pick another level for one agent here, from the
//! same five. An agent with no level of its own follows the host's, except that YOLO is never
//! followed: an agent is at YOLO only when its owner picked YOLO for it, saying that they stay
//! responsible for what it runs. A new agent with a name used before starts with nothing here.
//!
//! What it decides ([`decide`]): a request from someone else to an agent at YOLO, or from a person
//! its owner let through for that agent, goes ahead; every other request waits for the owner's
//! Approve. While this file can't be read, every request waits.
//!
//! Kept on the Mac where the agent's owner runs Yoke, in `agent-autonomy.json`. Each change is a
//! line in `agent-autonomy.jsonl` with the agent's setting before and after, so it can be undone.

use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::bridge::{BridgeError, Result};
use crate::risk::{Autonomy, Definitions};
use crate::store::{read_json, write_json};

const FILE: &str = "agent-autonomy.json";
pub const LOG: &str = "agent-autonomy.jsonl";

/// The highest level an agent follows from the host's own setting.
const FOLLOWS_AT_MOST: Autonomy = Autonomy::Senior;
const MAX_PEOPLE: usize = 50;
const MAX_NAME: usize = 120;

/// Why YOLO is refused without the owner's word that they stay responsible.
pub const YOLO_NOTE: &str = "At YOLO this agent runs other people's requests without asking you, and you stay responsible for what it runs. Tick that you understand to turn it on.";
/// Why Undo won't put an agent back at YOLO.
pub const UNDO_NO_YOLO: &str = "Undo can't turn YOLO back on. Pick YOLO and tick that you stay responsible to turn it on again.";
/// Why a change is refused when the agent's setting changed since the window read it.
pub const CHANGED_SINCE: &str =
    "This agent's autonomy changed since you opened it. Its current setting is shown now.";

/// Held across each read, change and write of the file, so two edits can't lose one.
static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Someone whose requests to an agent go ahead without an approval: a person's id (a room
/// member's, or a Yoke account's) and the name they were shown by.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Person {
    pub id: String,
    pub name: String,
}

/// One agent's own setting.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Setting {
    /// Its own level; none follows the host's, below YOLO.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<Autonomy>,
    /// Whose requests go ahead at any level.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub approves: Vec<Person>,
}

/// Project id → agent name → its setting.
type Saved = BTreeMap<String, BTreeMap<String, Setting>>;

/// What the agent's settings show.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct View {
    /// The level it is at.
    pub level: Autonomy,
    /// Its own pick, if any.
    pub chosen: Option<Autonomy>,
    /// What it is at without a pick of its own.
    pub follows: Autonomy,
    pub approves: Vec<Person>,
    /// How many changes it has had: what the next change or Undo expects.
    pub version: usize,
}

/// Why a request from someone else goes ahead.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case", tag = "why")]
pub enum Approved {
    /// The agent is at YOLO.
    Yolo,
    /// Its owner lets this person's requests through.
    Person { name: String },
}

/// What happens to a request from someone else to an agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    Go(Approved),
    /// It waits for the owner's Approve.
    Ask,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Logged {
    at: u64,
    project: String,
    cook: String,
    by: String,
    #[serde(default)]
    before: Option<Setting>,
    #[serde(default)]
    after: Option<Setting>,
    /// An Undo of the change before it.
    #[serde(default)]
    undo: bool,
    /// The owner ticked that they stay responsible for what it runs at YOLO.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    responsible: bool,
}

fn read(dir: &Path) -> Result<Saved> {
    Ok(read_json::<Saved>(&dir.join(FILE))
        .map_err(|e| BridgeError::Failed(format!("{FILE} can't be read: {e}")))?
        .unwrap_or_default())
}

/// The level an agent with `own` setting is at, under the host's `defs`.
fn level(own: Option<&Setting>, defs: &Definitions) -> Autonomy {
    own.and_then(|s| s.level)
        .unwrap_or_else(|| defs.profile().min(FOLLOWS_AT_MOST))
}

/// What happens to a request from `requester` (a person's id) to `cook` in `project`.
pub fn decide(
    dir: &Path,
    defs: &Definitions,
    project: &str,
    cook: &str,
    requester: &str,
) -> Decision {
    let saved = match read(dir) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("yoke: agent autonomy: {e}; asking the owner");
            return Decision::Ask;
        }
    };
    let own = saved.get(project).and_then(|p| p.get(cook));
    if level(own, defs) == Autonomy::Yolo {
        return Decision::Go(Approved::Yolo);
    }
    match own.and_then(|s| s.approves.iter().find(|p| p.id == requester)) {
        Some(p) => Decision::Go(Approved::Person {
            name: p.name.clone(),
        }),
        None => Decision::Ask,
    }
}

fn history(dir: &Path, project: &str, cook: &str) -> Result<Vec<Logged>> {
    let text = match std::fs::read_to_string(dir.join(LOG)) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    Ok(text
        .lines()
        .filter_map(|l| serde_json::from_str::<Logged>(l).ok())
        .filter(|l| l.project == project && l.cook == cook)
        .collect())
}

/// Who made the change that lets `requester`'s requests to `cook` through as `why` says: the one
/// who last put it at YOLO, or last let that person through. None when the log doesn't say.
pub fn let_through_by(
    dir: &Path,
    project: &str,
    cook: &str,
    requester: &str,
    why: &Approved,
) -> Option<String> {
    let lets = |s: &Option<Setting>| {
        s.as_ref().is_some_and(|s| match why {
            Approved::Yolo => s.level == Some(Autonomy::Yolo),
            Approved::Person { .. } => s.approves.iter().any(|p| p.id == requester),
        })
    };
    history(dir, project, cook)
        .map_err(|e| eprintln!("yoke: agent autonomy: {LOG} can't be read: {e}"))
        .ok()?
        .into_iter()
        .rfind(|l| lets(&l.after) && !lets(&l.before))
        .map(|l| l.by)
}

/// `cook`'s setting in `project` as its settings show it.
pub fn view(dir: &Path, defs: &Definitions, project: &str, cook: &str) -> Result<View> {
    let saved = read(dir)?;
    let own = saved.get(project).and_then(|p| p.get(cook));
    Ok(View {
        level: level(own, defs),
        chosen: own.and_then(|s| s.level),
        follows: level(None, defs),
        approves: own.map(|s| s.approves.clone()).unwrap_or_default(),
        version: history(dir, project, cook)?.len(),
    })
}

/// Save `after` as `cook`'s setting, as `by`, if it has had `expect` changes. Turning YOLO on
/// takes `responsible`: the owner's word that they stay responsible for what it runs.
#[allow(clippy::too_many_arguments)]
pub fn set(
    dir: &Path,
    defs: &Definitions,
    project: &str,
    cook: &str,
    after: Setting,
    by: &str,
    responsible: bool,
    expect: usize,
) -> Result<View> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    if history(dir, project, cook)?.len() != expect {
        return Err(BridgeError::Refused(CHANGED_SINCE.into()));
    }
    let after = checked(after)?;
    let before = read(dir)?.get(project).and_then(|p| p.get(cook)).cloned();
    let was_yolo = before.as_ref().and_then(|s| s.level) == Some(Autonomy::Yolo);
    if after.level == Some(Autonomy::Yolo) && !was_yolo && !responsible {
        return Err(BridgeError::Invalid(YOLO_NOTE.into()));
    }
    record(dir, project, cook, Some(after), by, false, responsible)?;
    view(dir, defs, project, cook)
}

/// Put back `cook`'s setting as it was before its last change, as `by`, if it has had `expect`
/// changes. An Undo that would turn YOLO back on is refused: the owner turns it on themselves.
pub fn undo(
    dir: &Path,
    defs: &Definitions,
    project: &str,
    cook: &str,
    by: &str,
    expect: usize,
) -> Result<View> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let log = history(dir, project, cook)?;
    if log.len() != expect {
        return Err(BridgeError::Refused(CHANGED_SINCE.into()));
    }
    let last = log
        .last()
        .ok_or_else(|| BridgeError::Refused("There's no change to undo".into()))?;
    let back = last.before.clone();
    let now_yolo = last.after.as_ref().and_then(|s| s.level) == Some(Autonomy::Yolo);
    if !now_yolo && back.as_ref().and_then(|s| s.level) == Some(Autonomy::Yolo) {
        return Err(BridgeError::Invalid(UNDO_NO_YOLO.into()));
    }
    record(dir, project, cook, back, by, true, false)?;
    view(dir, defs, project, cook)
}

/// A new agent called `cook` starts with no setting of its own, whatever an earlier agent of
/// that name had: it is below YOLO and lets no one through until its owner says so.
pub fn forget(dir: &Path, project: &str, cook: &str) -> Result<()> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    record(dir, project, cook, None, "Yoke (new agent)", false, false)
}

/// A removed project's agents lose their settings, so a project added again under its id
/// starts with none. Each is logged, as any change is.
pub fn forget_project(dir: &Path, project: &str) -> Result<()> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let cooks: Vec<String> = read(dir)?
        .get(project)
        .map(|p| p.keys().cloned().collect())
        .unwrap_or_default();
    for cook in cooks {
        record(
            dir,
            project,
            &cook,
            None,
            "Yoke (project removed)",
            false,
            false,
        )?;
    }
    Ok(())
}

fn checked(mut s: Setting) -> Result<Setting> {
    let bad = |why: &str| Err(BridgeError::Invalid(why.to_string()));
    let mut kept: Vec<Person> = Vec::new();
    for mut p in s.approves {
        p.id = p.id.trim().to_string();
        p.name = p.name.trim().to_string();
        if p.id.is_empty() || p.name.is_empty() {
            return bad("Each person needs an id and a name");
        }
        if p.id.chars().count() > MAX_NAME || p.name.chars().count() > MAX_NAME {
            return bad("A person's id and name are at most 120 characters");
        }
        if !kept.iter().any(|k| k.id == p.id) {
            kept.push(p);
        }
    }
    if kept.len() > MAX_PEOPLE {
        return bad("An agent can let at most 50 people through");
    }
    s.approves = kept;
    Ok(s)
}

fn record(
    dir: &Path,
    project: &str,
    cook: &str,
    after: Option<Setting>,
    by: &str,
    undo: bool,
    responsible: bool,
) -> Result<()> {
    let mut saved = read(dir)?;
    let agents = saved.entry(project.to_string()).or_default();
    let before = agents.get(cook).cloned();
    // No level and no one let through is the same as no setting.
    let after = after.filter(|s| *s != Setting::default());
    if before == after {
        return Ok(());
    }
    match &after {
        Some(a) => agents.insert(cook.to_string(), a.clone()),
        None => agents.remove(cook),
    };
    if agents.is_empty() {
        saved.remove(project);
    }
    let line = Logged {
        at: crate::chat::now_ms(),
        project: project.to_string(),
        cook: cook.to_string(),
        by: by.to_string(),
        before,
        after,
        undo,
        responsible,
    };
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(LOG))?;
    writeln!(
        f,
        "{}",
        serde_json::to_string(&line).map_err(std::io::Error::other)?
    )?;
    // Logged first: a change that can't be logged isn't made. One logged but not saved leaves
    // an Undo that puts back what is already there.
    write_json(&dir.join(FILE), &saved)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn defs(a: Autonomy) -> Definitions {
        Definitions {
            autonomy: Some(a),
            ..Default::default()
        }
    }

    fn megan() -> Person {
        Person {
            id: "m1".into(),
            name: "Megan".into(),
        }
    }

    fn at(level: Autonomy) -> Setting {
        Setting {
            level: Some(level),
            approves: vec![],
        }
    }

    #[test]
    fn yolo_lets_others_through_and_every_other_level_asks() {
        let d = tempfile::tempdir().unwrap();
        let host = defs(Autonomy::Teammate);
        for (version, level) in Autonomy::ALL.into_iter().enumerate() {
            let responsible = level == Autonomy::Yolo;
            set(
                d.path(),
                &host,
                "P",
                "dragon",
                at(level),
                "Dan",
                responsible,
                version,
            )
            .unwrap();
            let want = if level == Autonomy::Yolo {
                Decision::Go(Approved::Yolo)
            } else {
                Decision::Ask
            };
            assert_eq!(
                decide(d.path(), &host, "P", "dragon", "m1"),
                want,
                "{level:?}"
            );
        }
    }

    #[test]
    fn a_person_let_through_goes_ahead_below_yolo_and_no_one_else_does() {
        let d = tempfile::tempdir().unwrap();
        let host = defs(Autonomy::Intern);
        let s = Setting {
            level: None,
            approves: vec![megan()],
        };
        set(d.path(), &host, "P", "dragon", s, "Dan", false, 0).unwrap();
        assert_eq!(
            decide(d.path(), &host, "P", "dragon", "m1"),
            Decision::Go(Approved::Person {
                name: "Megan".into()
            })
        );
        // Only for that agent, in that project, and only that person.
        assert_eq!(decide(d.path(), &host, "P", "dragon", "m2"), Decision::Ask);
        assert_eq!(decide(d.path(), &host, "P", "other", "m1"), Decision::Ask);
        assert_eq!(decide(d.path(), &host, "Q", "dragon", "m1"), Decision::Ask);
    }

    #[test]
    fn an_agent_never_follows_the_hosts_yolo_and_a_new_one_starts_below_it() {
        let d = tempfile::tempdir().unwrap();
        let host = defs(Autonomy::Yolo);
        // The host's own setting is YOLO; an agent with nothing of its own is below it.
        let v = view(d.path(), &host, "P", "dragon").unwrap();
        assert_eq!((v.level, v.chosen), (Autonomy::Senior, None));
        assert_eq!(decide(d.path(), &host, "P", "dragon", "m1"), Decision::Ask);
        // An agent at YOLO that is retired and hired again under its name starts over.
        set(
            d.path(),
            &host,
            "P",
            "dragon",
            at(Autonomy::Yolo),
            "Dan",
            true,
            0,
        )
        .unwrap();
        assert_eq!(
            decide(d.path(), &host, "P", "dragon", "m1"),
            Decision::Go(Approved::Yolo)
        );
        forget(d.path(), "P", "dragon").unwrap();
        assert_eq!(decide(d.path(), &host, "P", "dragon", "m1"), Decision::Ask);
        // A removed project's agents lose theirs too.
        set(
            d.path(),
            &host,
            "P",
            "dragon",
            at(Autonomy::Yolo),
            "Dan",
            true,
            2,
        )
        .unwrap();
        forget_project(d.path(), "P").unwrap();
        assert_eq!(decide(d.path(), &host, "P", "dragon", "m1"), Decision::Ask);
        assert_eq!(view(d.path(), &host, "P", "dragon").unwrap().chosen, None);
    }

    #[test]
    fn yolo_needs_the_owners_word_and_turning_it_off_asks_again_at_once() {
        let d = tempfile::tempdir().unwrap();
        let host = defs(Autonomy::Teammate);
        let refused = set(
            d.path(),
            &host,
            "P",
            "dragon",
            at(Autonomy::Yolo),
            "Dan",
            false,
            0,
        );
        assert!(matches!(refused, Err(BridgeError::Invalid(w)) if w == YOLO_NOTE));
        assert_eq!(decide(d.path(), &host, "P", "dragon", "m1"), Decision::Ask);
        set(
            d.path(),
            &host,
            "P",
            "dragon",
            at(Autonomy::Yolo),
            "Dan",
            true,
            0,
        )
        .unwrap();
        assert_eq!(
            decide(d.path(), &host, "P", "dragon", "m1"),
            Decision::Go(Approved::Yolo)
        );
        set(
            d.path(),
            &host,
            "P",
            "dragon",
            at(Autonomy::Senior),
            "Dan",
            false,
            1,
        )
        .unwrap();
        assert_eq!(decide(d.path(), &host, "P", "dragon", "m1"), Decision::Ask);
        // Undo can't turn YOLO back on behind the owner's back.
        let back = undo(d.path(), &host, "P", "dragon", "Dan", 2);
        assert!(matches!(back, Err(BridgeError::Invalid(w)) if w == UNDO_NO_YOLO));
        assert_eq!(decide(d.path(), &host, "P", "dragon", "m1"), Decision::Ask);
        let log = std::fs::read_to_string(d.path().join(LOG)).unwrap();
        assert_eq!(log.lines().count(), 2, "{log}");
        assert!(log
            .lines()
            .next()
            .unwrap()
            .contains(r#""responsible":true"#));
    }

    #[test]
    fn a_change_is_logged_and_undone_and_a_stale_window_is_refused() {
        let d = tempfile::tempdir().unwrap();
        let host = defs(Autonomy::Teammate);
        let s = Setting {
            level: Some(Autonomy::Intern),
            approves: vec![megan(), megan()],
        };
        let v = set(d.path(), &host, "P", "dragon", s, "Dan", false, 0).unwrap();
        assert_eq!(
            (v.level, v.approves.len(), v.version),
            (Autonomy::Intern, 1, 1)
        );
        let stale = set(
            d.path(),
            &host,
            "P",
            "dragon",
            Setting::default(),
            "Dan",
            false,
            0,
        );
        assert!(matches!(stale, Err(BridgeError::Refused(w)) if w == CHANGED_SINCE));
        let v = undo(d.path(), &host, "P", "dragon", "Dan", 1).unwrap();
        assert_eq!(
            (v.level, v.chosen, v.version),
            (Autonomy::Teammate, None, 2)
        );
        assert_eq!(decide(d.path(), &host, "P", "dragon", "m1"), Decision::Ask);
    }

    #[test]
    fn an_unreadable_file_asks_the_owner_for_everything() {
        let d = tempfile::tempdir().unwrap();
        let host = defs(Autonomy::Teammate);
        set(
            d.path(),
            &host,
            "P",
            "dragon",
            at(Autonomy::Yolo),
            "Dan",
            true,
            0,
        )
        .unwrap();
        std::fs::write(d.path().join(FILE), "{not json").unwrap();
        assert_eq!(decide(d.path(), &host, "P", "dragon", "m1"), Decision::Ask);
    }
}
