//! What a person's own reserved agent ([`crate::reserved`]) does to a shared project's tasks for
//! them: file one, comment on one, claim one, and let go of one it claimed. The agent asks its Mac's
//! node with a tool ([`crate::yoked::tasks`]), that person's Yoke checks it is theirs and passes it
//! sealed to the host's app (`guest::agent_tasks`), which checks them again and does it here with
//! the host's tracker (`room::agent_tasks`).
//!
//! The same request again does nothing twice, whatever was lost in between, as each first reads
//! what the tracker holds: a task with that title is open already, that agent's comment says the
//! same, it has the task, or it doesn't. The host's app does one at a time in a project, so no two
//! read the same state.

use crate::beads::{self, Bead, Write};
use crate::bridge::{BridgeError, KitchenBridge};
use crate::risk::{Autonomy, Level};
use crate::store::{read_json, write_json, Project};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};

/// The tools a reserved agent has for this, besides looking a task up.
pub const TOOLS: &[&str] = &[
    FIND,
    "file_task",
    "comment_task",
    "claim_task",
    "release_task",
];
pub const FIND: &str = "find_task";

const MAX_TITLE: usize = 200;
const MAX_WORDS: usize = 20_000;

/// A task nobody rated counts as this, against the risk an agent asks its person about.
const UNRATED: Level = Level::Medium;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "what", rename_all = "snake_case", deny_unknown_fields)]
pub enum TaskAsk {
    File {
        title: String,
        #[serde(default)]
        words: String,
    },
    Comment {
        task: String,
        text: String,
    },
    /// Refused for a task rated `asks_at` or riskier, as its person set the agent's level.
    Claim {
        task: String,
        asks_at: Level,
    },
    Release {
        task: String,
    },
}

/// What came of one.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Done {
    pub task: String,
    pub title: String,
    /// It was so before, and nothing changed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub already: bool,
    /// The project's own agents don't take the task until its owner says so.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub waits_for_owner: bool,
    /// A claim or release is on the owner's Mac alone until its tracker next syncs.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unsent: bool,
}

/// One for the host's app to do.
#[derive(Debug, Clone, PartialEq)]
pub struct Job {
    pub what: TaskAsk,
    pub agent: String,
    /// The person whose agent it is, as the host knows them.
    pub person: String,
    /// The names they went by before, which a task their agent claimed then is still under.
    pub before: Vec<String>,
    /// Their member id.
    pub member: String,
    /// The host approves that person's requests before the project's agents get them.
    pub held: bool,
    /// Each agent's level says whether the host approves what that person asks of it: nothing lets
    /// everyone's requests through.
    pub by_agent: bool,
    /// The host's name, and everyone let in by each name they go by or went by before.
    pub people: Vec<String>,
}

/// Why an agent at `level` may not use `tool`, if it may not. Nobody is there to press File on an
/// Intern's draft, and nothing marks the research an Apprentice may take, so both are refused.
pub fn level_refuses(level: Option<Autonomy>, tool: &str) -> Option<String> {
    let needs = match tool {
        "file_task" | "comment_task" => Autonomy::Apprentice,
        "claim_task" => Autonomy::Teammate,
        _ => return None,
    };
    if level.is_some_and(|l| l >= needs) {
        return None;
    }
    let at = level.map_or("no level", Autonomy::name);
    Some(format!(
        "At {at} you can't do that for your person. Tell them what you would do, and let them do it or raise your level."
    ))
}

impl TaskAsk {
    /// What the call of `tool` with `params` asks for, by an agent at `level`.
    pub fn of_call(
        tool: &str,
        params: &Map<String, Value>,
        level: Autonomy,
    ) -> Result<TaskAsk, String> {
        let text = |k: &str| {
            let v = params.get(k).and_then(Value::as_str).unwrap_or_default();
            v.trim().to_string()
        };
        let ask = match tool {
            "file_task" => TaskAsk::File {
                title: text("title"),
                words: text("description"),
            },
            "comment_task" => TaskAsk::Comment {
                task: text("task"),
                text: text("text"),
            },
            "claim_task" => TaskAsk::Claim {
                task: text("task"),
                asks_at: level.action_threshold(),
            },
            "release_task" => TaskAsk::Release { task: text("task") },
            _ => return Err(format!("{tool:?} isn't one of this agent's tools.")),
        };
        ask.check()?;
        Ok(ask)
    }

    /// The task it is about; none for a new one.
    pub fn task(&self) -> Option<&str> {
        match self {
            TaskAsk::File { .. } => None,
            TaskAsk::Comment { task, .. }
            | TaskAsk::Claim { task, .. }
            | TaskAsk::Release { task } => Some(task),
        }
    }

    pub fn check(&self) -> Result<(), String> {
        if self
            .task()
            .is_some_and(|t| beads::check_bead_id(t).is_err())
        {
            return Err("Name the task by its id, as find_task gives it.".into());
        }
        let (title, words) = match self {
            TaskAsk::File { title, words } => (Some(title), words),
            TaskAsk::Comment { text, .. } => (None, text),
            _ => return Ok(()),
        };
        if title.is_some_and(|t| {
            t.trim().is_empty() || t.chars().count() > MAX_TITLE || t.contains(char::is_control)
        }) {
            return Err(format!(
                "A task's title is one line of at most {MAX_TITLE} characters."
            ));
        }
        if title.is_none() && words.trim().is_empty() {
            return Err("Nothing was said. Send the comment's words in \"text\".".into());
        }
        if words.chars().count() > MAX_WORDS
            || words.contains(|c: char| c.is_control() && c != '\n' && c != '\t')
        {
            return Err(format!(
                "Send plain text of at most {MAX_WORDS} characters."
            ));
        }
        // The project takes whoever wrote a cited message for the one who asked, and answers to
        // them; here it is the agent's person, whatever the agent writes.
        let mut all = title.into_iter().chain([words]);
        if all.any(|t| crate::accountable::cited(t).next().is_some()) {
            return Err("Leave message ids (msg-...) out: the project would take the task as asked for by whoever wrote that message.".into());
        }
        Ok(())
    }

    /// As a log keeps it: a task's own words stay in the task.
    pub fn for_log(&self) -> TaskAsk {
        let mut ask = self.clone();
        if let TaskAsk::File { words: w, .. } | TaskAsk::Comment { text: w, .. } = &mut ask {
            *w = format!("[{} characters]", w.chars().count());
        }
        ask
    }

    /// What it does, after "NAME's agent AGENT".
    pub fn says(&self) -> String {
        match self {
            TaskAsk::File { title, .. } => format!("asked to file the task \"{title}\""),
            TaskAsk::Comment { task, .. } => format!("asked to comment on {task}"),
            TaskAsk::Claim { task, .. } => format!("asked to claim {task}"),
            TaskAsk::Release { task } => format!("asked to let go of {task}"),
        }
    }

    /// How to take back `done`; none when it changed nothing.
    pub fn undo(&self, done: &Done) -> Option<String> {
        let task = &done.task;
        (!done.already).then(|| match self {
            TaskAsk::File { .. } => format!("close {task}"),
            TaskAsk::Comment { .. } => format!("say on {task} that the comment no longer holds"),
            TaskAsk::Claim { .. } => format!("take the assignee off {task} and set it to open"),
            TaskAsk::Release { .. } => format!("claim {task} again"),
        })
    }
}

impl Job {
    /// The name its tasks and comments go under, as the Board shows it.
    pub fn label(&self) -> String {
        label(&self.agent, &self.person)
    }

    /// Whether `who` is this agent, under the name its person goes by or went by. Other capitals
    /// make no other name.
    fn is(&self, who: &str) -> bool {
        let who = who.to_lowercase();
        let mut names = self.before.iter().chain([&self.person]);
        names.any(|n| label(&self.agent, n).to_lowercase() == who)
    }

    /// Whether `holder`, who has a task and so reads its comments, is known to be someone that
    /// person may write to unasked: an agent of the project that takes their requests, or one of
    /// its people. An agent can claim under other names, with its Mac's in front or from another
    /// swarm, so any other name may be one the host approves their requests to.
    fn may_reach(&self, b: &KitchenBridge, project: &Project, holder: &str) -> bool {
        use crate::agent_autonomy::{decide, Decision};
        if !self.by_agent {
            return true;
        }
        let dir = b.store().dir();
        let read = || Ok::<_, BridgeError>((crate::risk::load(dir)?, b.status(project)?));
        let (defs, now) = match read() {
            Ok(read) => read,
            Err(e) => {
                eprintln!("yoke: whether someone's own agent may comment on a task: {e}");
                return false;
            }
        };
        let same = |name: &str| name.trim().eq_ignore_ascii_case(holder);
        match now.agents.iter().find(|a| same(&a.name)) {
            Some(a) => matches!(
                decide(dir, &defs, &project.id, &a.name, &self.member),
                Decision::Go(_)
            ),
            None => self.people.iter().any(|p| same(p)),
        }
    }
}

/// `agent` as the Board names it: whose it is beside it.
pub fn label(agent: &str, person: &str) -> String {
    format!("{agent} ({}'s)", one_line(person))
}

/// Whose agent each name went under here, by member id, the names in small letters. Kept apart from
/// the room: a task stays claimed under a name after its agent, its person or the sharing is gone.
type Names = BTreeMap<String, String>;

fn names_file(dir: &Path, project: &str) -> PathBuf {
    dir.join("agent-task-names").join(format!("{project}.json"))
}

pub fn names_used(dir: &Path, project: &str) -> io::Result<Names> {
    Ok(read_json(&names_file(dir, project))?.unwrap_or_default())
}

/// Keep that `name` is `member`'s agent's, before the tracker first has it.
pub fn keep_name(dir: &Path, project: &str, name: &str, member: &str) -> io::Result<()> {
    let mut names = names_used(dir, project)?;
    let was = names.insert(name.to_lowercase(), member.into());
    if was.as_deref() == Some(member) {
        return Ok(());
    }
    write_json(&names_file(dir, project), &names)
}

pub fn forget_project(dir: &Path, project: &str) -> io::Result<()> {
    match std::fs::remove_file(names_file(dir, project)) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

fn one_line(name: &str) -> String {
    let words = name.split(|c: char| c.is_control() || c.is_whitespace());
    let line: Vec<&str> = words.filter(|w| !w.is_empty()).collect();
    line.join(" ").chars().take(80).collect()
}

pub const ON_SERVER: &str =
    "This project keeps its tasks somewhere your own agent can't change them yet.";
/// Why a comment isn't taken while the host approves that person's requests.
pub const COMMENT_HELD: &str = "The owner approves requests to the project's agents, and those read a task's comments, so your agent can't comment yet. Say it in the project's chat instead.";
/// Why one isn't taken on a task someone has.
pub const HOLDER_HELD: &str = "Whoever has that task reads its comments, and the owner's Yoke can't tell that they take your person's requests without the owner's approval, so nothing was said. Say it in the project's chat instead.";
pub const STOPPED: &str =
    "The owner stopped everything, or your agent is no longer in the project, so nothing was done.";
const COULDNT: &str =
    "The owner's Yoke couldn't do that right now, and nothing was done. Try again.";
/// Nothing tells whether it was done. The same again is safe.
pub const UNSURE: &str = "It may have been done. Ask for the same again: it won't be done twice.";

/// A refusal written for a person goes as it is; anything else can name the host's machines.
fn failed(doing: &str, e: BridgeError) -> String {
    match e {
        BridgeError::Refused(why) => why,
        e => {
            eprintln!("yoke: {doing} for someone's own agent: {e}");
            match e {
                BridgeError::Unconfirmed(_)
                | BridgeError::Timeout(_)
                | BridgeError::Unreachable(_) => UNSURE.into(),
                _ => COULDNT.into(),
            }
        }
    }
}

/// Do `job` in `project`, unless `may` says no just before the tracker is changed.
pub fn run(
    b: &KitchenBridge,
    project: &Project,
    job: &Job,
    may: &dyn Fn() -> bool,
) -> Result<Done, String> {
    if crate::bd_mirror::kept_here(project) || !beads::in_bd(b, project) {
        return Err(ON_SERVER.into());
    }
    let go = || {
        if may() {
            Ok(())
        } else {
            Err(STOPPED.to_string())
        }
    };
    let read = || {
        beads::list(b, project).map_err(|e| {
            eprintln!("yoke: reading the tasks for someone's own agent: {e}");
            COULDNT.to_string()
        })
    };
    let label = job.label();
    let Some(id) = job.what.task() else {
        return file(b, project, job, &read()?, &go);
    };
    if matches!(job.what, TaskAsk::Claim { .. } | TaskAsk::Release { .. }) {
        go()?;
        // A claim is atomic in this Mac's tracker alone: who has a task on another Mac shows only
        // after a pull.
        beads::pull(b, project).map_err(|e| {
            eprintln!("yoke: pulling the tracker for someone's own agent: {e}");
            "The owner's Yoke couldn't check who has the task on other Macs, so nothing was done. Try again.".to_string()
        })?;
    }
    let all = read()?;
    let task = named(&all, id)?;
    let done = Done {
        task: task.id.clone(),
        title: task.title.clone(),
        ..Done::default()
    };
    let already = |done: Done| Done {
        already: true,
        ..done
    };
    let holds = |t: &Bead| t.status != "closed" && taken_by(t).is_some_and(|who| job.is(who));
    let unsent = || {
        let sent = beads::push(b, project);
        if let Err(e) = &sent {
            eprintln!("yoke: sending on a change by someone's own agent: {e}");
        }
        sent.is_err()
    };
    match &job.what {
        TaskAsk::File { .. } => unreachable!("it names no task"),
        TaskAsk::Comment { text, .. } => {
            // Always under this line, so none reads as the owner's word or an agent's note.
            let text = format!("From {label}: {}", text.trim());
            let said = beads::comments(b, project, id).map_err(|e| {
                eprintln!("yoke: reading a task's comments for someone's own agent: {e}");
                COULDNT.to_string()
            })?;
            if said
                .iter()
                .any(|c| c.author == label && c.text.trim() == text)
            {
                return Ok(already(done));
            }
            let reads = taken_by(task).filter(|who| !job.is(who));
            if reads.is_some_and(|who| !job.may_reach(b, project, who)) {
                return Err(HOLDER_HELD.into());
            }
            go()?;
            let w = Write::Comment { text };
            beads::write(b, project, id, &w, &label).map_err(|e| failed("a comment", e))?;
            Ok(done)
        }
        // The push may be what failed the time before.
        TaskAsk::Claim { .. } if holds(task) => {
            go()?;
            Ok(Done {
                unsent: unsent(),
                ..already(done)
            })
        }
        TaskAsk::Claim { asks_at, .. } => {
            may_take(task, &all, *asks_at)?;
            if let Some(other) = all.iter().find(|t| holds(t)) {
                return Err(format!(
                    "You have {} already, and take one task at a time. Let go of it first.",
                    other.id
                ));
            }
            let ready = beads::ready_work(b, project).map_err(|e| {
                eprintln!("yoke: reading the ready tasks for someone's own agent: {e}");
                COULDNT.to_string()
            })?;
            if !ready.iter().any(|t| t.id == *id) {
                return Err(format!("{id} isn't ready: it waits on another task or is split into smaller ones. Nothing was claimed."));
            }
            let who = crate::rule_check::guard(b, project, task, &label, &label);
            who.map_err(|e| failed("a claim", e))?;
            go()?;
            if let Err(e) = beads::claim(b, project, id, &label) {
                // bd's words aren't relied on: the task says who has it.
                let now = read().map_err(|_| UNSURE.to_string())?;
                let now = named(&now, id)?;
                if !holds(now) {
                    return Err(match taken_by(now) {
                        Some(who) => has_it(who, id),
                        None => failed("a claim", e),
                    });
                }
            }
            Ok(Done {
                unsent: unsent(),
                ..done
            })
        }
        TaskAsk::Release { .. } => match taken_by(task) {
            None => {
                go()?;
                Ok(Done {
                    unsent: unsent(),
                    ..already(done)
                })
            }
            // It is done: nobody else would take it, and letting go would open it again.
            Some(who) if job.is(who) && task.status == "closed" => Ok(already(done)),
            Some(_) if holds(task) => {
                go()?;
                beads::release(b, project, task, &label).map_err(|e| failed("a release", e))?;
                Ok(Done {
                    unsent: unsent(),
                    ..done
                })
            }
            Some(who) => Err(format!("{who} has {id}, so you can't let go of it.")),
        },
    }
}

fn file(
    b: &KitchenBridge,
    project: &Project,
    job: &Job,
    all: &[Bead],
    go: &dyn Fn() -> Result<(), String>,
) -> Result<Done, String> {
    let TaskAsk::File { title, words } = &job.what else {
        unreachable!("only a new task names none")
    };
    let same = |t: &&Bead| {
        t.status != "closed"
            && !crate::ideas::is_idea(t)
            && t.title.trim().to_lowercase() == title.trim().to_lowercase()
    };
    if let Some(t) = all.iter().find(same) {
        return Ok(Done {
            task: t.id.clone(),
            title: t.title.clone(),
            already: true,
            waits_for_owner: t.labels.iter().any(|l| l == NEEDS_YOU),
            unsent: false,
        });
    }
    go()?;
    let (label, person) = (job.label(), one_line(&job.person));
    let asked = format!(
        "Asked for by {person}, through their own agent {}.",
        job.agent
    );
    let words = format!("{}\n\n{asked}", words.trim());
    // While the host approves that person's requests, a task of theirs is one too: no agent of the
    // project takes one that waits for the host.
    let labels: &[&str] = if job.held {
        &["asked", NEEDS_YOU]
    } else {
        &["asked"]
    };
    let id = beads::add_labelled(b, project, title.trim(), words.trim(), labels, &label)
        .map_err(|e| failed("a new task", e))?;
    if job.held {
        let text = format!("Unblock: let this project's agents take this task, which {label} filed for {person}. Approve puts it in the work order; closing it turns it down.");
        // The label holds the task without it.
        if let Err(e) = beads::write(b, project, &id, &Write::Comment { text }, &label) {
            eprintln!("yoke: saying why a filed task waits for the host: {e}");
        }
    }
    Ok(Done {
        task: id,
        title: title.trim().into(),
        waits_for_owner: job.held,
        ..Done::default()
    })
}

const NEEDS_YOU: &str = "needs-you";

fn named<'a>(all: &'a [Bead], id: &str) -> Result<&'a Bead, String> {
    let task = all.iter().find(|t| t.id == id);
    task.ok_or_else(|| format!("{id} is no longer in the project."))
}

fn taken_by(t: &Bead) -> Option<&str> {
    t.assignee
        .as_deref()
        .map(str::trim)
        .filter(|a| !a.is_empty())
}

fn has_it(who: &str, id: &str) -> String {
    format!("{who} has {id}, so it wasn't claimed.")
}

/// Why `t` isn't one an agent may take, by what it says itself: the labels no agent's own claim
/// takes, and its risk against the level its person gave the agent.
fn may_take(t: &Bead, all: &[Bead], asks_at: Level) -> Result<(), String> {
    let id = &t.id;
    if t.status == "closed" {
        return Err(format!("{id} is done already."));
    }
    if let Some(who) = taken_by(t) {
        return Err(has_it(who, id));
    }
    if t.issue_type == "epic" || !beads::clear_to_take(t, all) {
        return Err(format!(
            "{id} isn't one task to take on. Nothing was claimed."
        ));
    }
    let skips = crate::preamble::PULL_SKIPS.split(',');
    let held: Vec<&str> = skips.filter(|s| t.labels.iter().any(|l| l == s)).collect();
    if let Some(label) = held.first() {
        return Err(format!(
            "{id} is marked {label}, so no agent takes it. Nothing was claimed."
        ));
    }
    let rated = Level::ALL.into_iter().rev().find(|l| {
        let name = l.name().to_lowercase().replace(' ', "-");
        t.labels.contains(&format!("risk:{name}"))
    });
    if rated.unwrap_or(UNRATED) >= asks_at {
        return Err(format!(
            "{id} is riskier than you take on at your level. Ask your person first. Nothing was claimed."
        ));
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests;
