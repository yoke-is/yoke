//! Each agent's autonomy, and whose requests to it its owner lets through without an approval.
//!
//! Yoke's Autonomy setting (`risk-levels.json`, [`crate::risk::Autonomy`]) is the host's one level
//! for all their agents. An agent's owner can pick another level for one agent here, from the
//! same five. An agent with no level of its own follows the host's, read at each request, so a
//! change there reaches every agent that follows it at once. YOLO is followed only when the host
//! picked it: an older install whose saved merge threshold merely works out to YOLO doesn't let
//! others' requests through. The Concierge has no level of its own, so it always follows. A new
//! agent with a name used before starts with nothing here.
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
    /// Its own level; none follows the host's.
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
    /// Its owner put the agent at YOLO.
    Yolo,
    /// The agent follows the host's own setting, which is YOLO.
    HostYolo,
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

/// `cook`'s own setting. The Concierge has none, whatever the file says.
fn own_setting<'a>(saved: &'a Saved, project: &str, cook: &str) -> Option<&'a Setting> {
    saved.get(project)?.get(cook).filter(|_| cook != "sous")
}

/// `cook`'s own level in `project`, if it has one.
pub(crate) fn own_level(dir: &Path, project: &str, cook: &str) -> Result<Option<Autonomy>> {
    Ok(own_setting(&read(dir)?, project, cook).and_then(|s| s.level))
}

/// Each agent in `project` with a level of its own.
pub(crate) fn own_levels(dir: &Path, project: &str) -> Result<Vec<(String, Autonomy)>> {
    let agents = read(dir)?.remove(project).unwrap_or_default();
    Ok(agents
        .into_iter()
        .filter(|(cook, _)| cook != "sous")
        .filter_map(|(cook, s)| Some((cook, s.level?)))
        .collect())
}

/// The level an agent with `own` setting is at, under the host's `defs`.
fn level(own: Option<&Setting>, defs: &Definitions) -> Autonomy {
    own.and_then(|s| s.level).unwrap_or_else(|| followed(defs))
}

/// The level an agent with none of its own is at: the host's, which is YOLO only when they
/// picked it.
fn followed(defs: &Definitions) -> Autonomy {
    match defs.autonomy {
        Some(Autonomy::Yolo) => Autonomy::Yolo,
        _ => defs.profile().min(Autonomy::Senior),
    }
}

/// What happens to a request from `requester` (a person's id) to `cook` (`sous` for the
/// Concierge) in `project`.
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
    let own = own_setting(&saved, project, cook);
    if level(own, defs) == Autonomy::Yolo {
        return Decision::Go(match own.and_then(|s| s.level) {
            Some(_) => Approved::Yolo,
            None => Approved::HostYolo,
        });
    }
    match own.and_then(|s| s.approves.iter().find(|p| p.id == requester)) {
        Some(p) => Decision::Go(Approved::Person {
            name: p.name.clone(),
        }),
        None => Decision::Ask,
    }
}

/// Whether a message from `requester`, in a project someone else hosts, goes to this person's own
/// agent `cook` (of their project `project`) without their Approve: when they let that person
/// through for it, or as their Fine-tune says, and with that left alone only at YOLO. A Fine-tune
/// that asks holds for every agent; one that doesn't leaves an agent given a level of its own at
/// what that level does.
pub fn lets_others_task(
    dir: &Path,
    defs: &Definitions,
    project: &str,
    cook: &str,
    requester: &str,
) -> bool {
    let saved = match read(dir) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("yoke: agent autonomy: {e}; asking the owner");
            return false;
        }
    };
    let own = own_setting(&saved, project, cook);
    if own.is_some_and(|s| s.approves.iter().any(|p| p.id == requester)) {
        return true;
    }
    match (defs.others_task, own.and_then(|s| s.level)) {
        (Some(false), _) => false,
        (Some(true), None) => true,
        _ => level(own, defs) == Autonomy::Yolo,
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
/// who last put it at YOLO, or last let that person through. None when the log doesn't say, as
/// for an agent that follows the host's YOLO.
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
            Approved::HostYolo => false,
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

/// The level `cook` in `project` starts at on a Mac's node, which chooses what it may do there
/// without asking: its own or the host's, held to what the host's fine-tune in Settings →
/// Autonomy lets act without asking, so a fine-tune can only lower it. Only one that asks sooner
/// than the host's level does holds an agent: Settings saves every level with its own threshold
/// spelled out, and asking later than that must not lower an agent given a higher level.
pub fn node_level(dir: &Path, defs: &Definitions, project: &str, cook: &str) -> Result<Autonomy> {
    let level = view(dir, defs, project, cook)?.level;
    let own = defs.profile().action_threshold();
    let Some(allowed) = defs.ask_before_acting_at.filter(|at| *at < own) else {
        return Ok(level);
    };
    Ok(Autonomy::ALL
        .into_iter()
        .rev()
        .find(|a| *a <= level && a.action_threshold() <= allowed)
        .unwrap_or(Autonomy::Intern))
}

/// [`node_level`] for a new agent called `cook`, which starts with nothing an earlier agent of that
/// name was set to. A name in `on_node` or `in_swarm`, the project's agents now, is refused: its
/// setting is that agent's. A swarm that can't be read refuses only a name with a setting. A
/// setting that can't be cleared starts nothing.
pub fn new_node_level(
    dir: &Path,
    defs: &Definitions,
    project: &str,
    cook: &str,
    on_node: &[String],
    in_swarm: Result<Vec<String>>,
) -> Result<Autonomy> {
    let set = read(dir)?
        .get(project)
        .is_some_and(|p| p.contains_key(cook));
    if let Err(e) = &in_swarm {
        crate::applog::write(&format!("{cook}: the swarm's names weren't checked: {e}"));
    }
    let in_swarm = match in_swarm {
        Err(_) if set => {
            return Err(BridgeError::Invalid(format!(
                "Yoke couldn't check whether {cook} is still used here. Try again, or choose another name."
            )));
        }
        // With no swarm to read, the node's agents are the ones there.
        read => read.unwrap_or_default(),
    };
    if (on_node.iter().chain(&in_swarm)).any(|n| n.eq_ignore_ascii_case(cook)) {
        return Err(BridgeError::Invalid(format!(
            "{cook} is already used here: choose another name."
        )));
    }
    forget(dir, project, cook)?;
    node_level(dir, defs, project, cook)
}

/// Add each agent's level, and whether it follows the host's, to a project's `status` for its row.
pub fn stamp(dir: &Path, defs: &Definitions, project: &str, status: &mut serde_json::Value) {
    let saved = match read(dir) {
        Ok(s) => s,
        Err(e) => return eprintln!("yoke: agent autonomy: {e}; not shown in the agents panel"),
    };
    for a in status["agents"].as_array_mut().into_iter().flatten() {
        let own = own_setting(&saved, project, a["name"].as_str().unwrap_or_default());
        let inherited = own.and_then(|s| s.level).is_none();
        a["autonomy"] = serde_json::json!({"level": level(own, defs), "inherited": inherited});
    }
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
/// that name had: it follows the host's and lets no one through by name.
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
    fn others_task_an_owners_agent_at_yolo_unless_their_fine_tune_or_its_level_says_otherwise() {
        let d = tempfile::tempdir().unwrap();
        let tuned = |a, others_task| Definitions {
            others_task,
            ..defs(a)
        };
        let lets = |defs: &Definitions, cook: &str, who: &str| {
            lets_others_task(d.path(), defs, "P", cook, who)
        };
        let (yolo, below) = (Autonomy::Yolo, Autonomy::Teammate);
        assert!(lets(&tuned(yolo, None), "scout", "m2"));
        assert!(!lets(&tuned(yolo, Some(false)), "scout", "m2"));
        assert!(!lets(&tuned(below, None), "scout", "m2"));
        assert!(lets(&tuned(below, Some(true)), "scout", "m2"));
        assert!(!lets(&Definitions::default(), "scout", "m2"), "none picked");

        // An agent with a level of its own keeps to it; one person can be let through.
        set(
            d.path(),
            &defs(yolo),
            "P",
            "scout",
            at(below),
            "Sam",
            false,
            0,
        )
        .unwrap();
        assert!(!lets(&tuned(yolo, None), "scout", "m2"));
        assert!(!lets(&tuned(below, Some(true)), "scout", "m2"));
        let megan = Setting {
            level: Some(below),
            approves: vec![megan()],
        };
        set(d.path(), &defs(yolo), "P", "scout", megan, "Sam", false, 1).unwrap();
        assert!(lets(&tuned(yolo, None), "scout", "m1"));
        assert!(!lets(&tuned(yolo, None), "scout", "m2"));

        // What can't be read asks.
        std::fs::write(d.path().join(FILE), "{").unwrap();
        assert!(!lets(&tuned(yolo, None), "scout", "m2"));
    }

    #[test]
    fn a_node_agent_starts_at_its_level_and_a_fine_tune_only_lowers_it() {
        use crate::risk::Level;
        let d = tempfile::tempdir().unwrap();
        let at_level = |host: &Definitions| node_level(d.path(), host, "P", "dragon").unwrap();
        assert_eq!(at_level(&defs(Autonomy::Yolo)), Autonomy::Yolo);
        assert_eq!(at_level(&defs(Autonomy::Apprentice)), Autonomy::Apprentice);
        // YOLO, but asking before acting at High: as far as Teammate goes.
        let tuned = Definitions {
            ask_before_acting_at: Some(Level::High),
            ..defs(Autonomy::Yolo)
        };
        assert_eq!(at_level(&tuned), Autonomy::Teammate);
        // A fine-tune that asks later than the level does raises nothing.
        let looser = Definitions {
            ask_before_acting_at: Some(Level::VeryHigh),
            ..defs(Autonomy::Apprentice)
        };
        assert_eq!(at_level(&looser), Autonomy::Apprentice);
        // An agent's own level is held to the fine-tune too.
        set(
            d.path(),
            &tuned,
            "P",
            "dragon",
            at(Autonomy::Yolo),
            "Dan",
            true,
            0,
        )
        .unwrap();
        assert_eq!(at_level(&tuned), Autonomy::Teammate);
        assert_eq!(at_level(&defs(Autonomy::Intern)), Autonomy::Yolo);
    }

    #[test]
    fn a_level_saved_with_its_own_threshold_holds_no_agent_given_a_higher_one() {
        // What Save in Settings writes: the level, with every threshold spelled out.
        let saved = |level: &str, act: &str| -> Definitions {
            serde_json::from_value(serde_json::json!({
                "low": "l", "medium": "m", "high": "h", "very_high": "v",
                "autonomy": level, "ask_before_merging_at": "medium",
                "ask_before_acting_at": act, "automatic_deploys": false,
            }))
            .unwrap()
        };
        let d = tempfile::tempdir().unwrap();
        let teammate = saved("teammate", "high");
        let own = at(Autonomy::Yolo);
        set(d.path(), &teammate, "P", "raised", own, "Dan", true, 0).unwrap();
        let starts =
            |host: &Definitions, cook: &str| node_level(d.path(), host, "P", cook).unwrap();
        for (level, act) in [
            ("intern", "low"),
            ("apprentice", "medium"),
            ("teammate", "high"),
            ("senior", "very-high"),
        ] {
            assert_eq!(
                starts(&saved(level, act), "raised"),
                Autonomy::Yolo,
                "{level}"
            );
        }
        assert_eq!(starts(&teammate, "other"), Autonomy::Teammate);
        // Asking later than the level does lowers no one, and raises no one who follows it.
        let looser = saved("apprentice", "high");
        assert_eq!(starts(&looser, "raised"), Autonomy::Yolo);
        assert_eq!(starts(&looser, "other"), Autonomy::Apprentice);
        // Asking sooner holds every agent.
        let tuned = saved("teammate", "medium");
        assert_eq!(starts(&tuned, "raised"), Autonomy::Apprentice);
        assert_eq!(starts(&tuned, "other"), Autonomy::Apprentice);
    }

    #[test]
    fn a_new_node_agent_starts_with_nothing_an_earlier_one_of_its_name_was_set_to() {
        let d = tempfile::tempdir().unwrap();
        let host = Definitions {
            ask_before_acting_at: Some(crate::risk::Level::High),
            ..defs(Autonomy::Teammate)
        };
        let left = Setting {
            level: Some(Autonomy::Yolo),
            approves: vec![megan()],
        };
        set(d.path(), &host, "P", "scout", left, "Dan", true, 0).unwrap();
        let names = |n: &[&str]| n.iter().map(|n| n.to_string()).collect::<Vec<_>>();
        let start = |cook: &str, on_node: &[&str], in_swarm: Result<Vec<String>>| {
            new_node_level(d.path(), &host, "P", cook, &names(on_node), in_swarm)
        };
        let unread = || Err(BridgeError::Failed("ssh: no route".into()));
        let says = |r: Result<Autonomy>| r.unwrap_err().to_string();
        let lets = |who: &str| lets_others_task(d.path(), &host, "P", "scout", who);

        // One that still has the name keeps its setting, also when nobody can say.
        let used = "scout is already used here: choose another name.";
        assert_eq!(says(start("scout", &["Scout"], Ok(vec![]))), used);
        assert_eq!(
            says(start("scout", &[], Ok(names(&["app", "SCOUT"])))),
            used
        );
        assert_eq!(
            says(start("scout", &[], unread())),
            "Yoke couldn't check whether scout is still used here. Try again, or choose another name."
        );
        assert_eq!(
            own_level(d.path(), "P", "scout").unwrap(),
            Some(Autonomy::Yolo)
        );
        assert!(lets("m1") && lets("m2"));
        // A used name with no setting is refused too; a free one needs no swarm.
        assert!(start("app", &[], Ok(names(&["App"]))).is_err());
        assert!(start("app", &["app"], unread()).is_err());
        assert_eq!(
            start("app", &["scout"], unread()).unwrap(),
            Autonomy::Teammate
        );

        // A clear that can't be logged isn't made, and nothing starts.
        let log = d.path().join(LOG);
        let writable = std::fs::metadata(&log).unwrap().permissions();
        let mut read_only = writable.clone();
        read_only.set_readonly(true);
        std::fs::set_permissions(&log, read_only).unwrap();
        assert!(start("scout", &[], Ok(vec![])).is_err());
        std::fs::set_permissions(&log, writable).unwrap();

        assert_eq!(start("scout", &[], Ok(vec![])).unwrap(), Autonomy::Teammate);
        assert!(!lets("m1") && !lets("m2"));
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
    fn an_agent_with_no_level_follows_the_hosts_yolo_as_it_changes_and_its_own_level_wins() {
        let d = tempfile::tempdir().unwrap();
        let (yolo, below) = (defs(Autonomy::Yolo), defs(Autonomy::Teammate));
        let says = |host: &Definitions, cook: &str| decide(d.path(), host, "P", cook, "m1");
        let follows = Decision::Go(Approved::HostYolo);
        // The Concierge is asked as `sous`.
        for cook in ["dragon", "app", "sous"] {
            assert_eq!(says(&yolo, cook), follows, "{cook}");
            assert_eq!(says(&below, cook), Decision::Ask, "{cook}");
        }
        let v = view(d.path(), &yolo, "P", "dragon").unwrap();
        let at_yolo = (Autonomy::Yolo, None, Autonomy::Yolo);
        assert_eq!((v.level, v.chosen, v.follows), at_yolo);

        // One set to ask first still asks; the others follow on.
        let asks = at(Autonomy::Teammate);
        set(d.path(), &yolo, "P", "dragon", asks, "Dan", false, 0).unwrap();
        assert_eq!(says(&yolo, "dragon"), Decision::Ask);
        assert_eq!(says(&yolo, "app"), follows);

        let mut status = serde_json::json!({"agents": [{"name": "dragon"}, {"name": "app"}]});
        stamp(d.path(), &yolo, "P", &mut status);
        assert_eq!(
            status["agents"],
            serde_json::json!([
                {"name": "dragon", "autonomy": {"level": "teammate", "inherited": false}},
                {"name": "app", "autonomy": {"level": "yolo", "inherited": true}},
            ])
        );
    }

    #[test]
    fn a_merge_threshold_that_works_out_to_yolo_isnt_the_hosts_yolo() {
        let d = tempfile::tempdir().unwrap();
        let old = Definitions {
            autonomy: None,
            ask_before_merging_at: crate::risk::Level::VeryHigh,
            ..Default::default()
        };
        assert_eq!(old.profile(), Autonomy::Yolo);
        assert_eq!(decide(d.path(), &old, "P", "dragon", "m1"), Decision::Ask);
        let v = view(d.path(), &old, "P", "dragon").unwrap();
        assert_eq!(v.level, Autonomy::Senior);
    }

    #[test]
    fn a_new_agent_of_a_used_name_starts_with_no_setting() {
        let d = tempfile::tempdir().unwrap();
        let host = defs(Autonomy::Teammate);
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
        let host = defs(Autonomy::Yolo);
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
