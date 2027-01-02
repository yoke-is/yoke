//! The agents this node runs itself, each through its runtime's adapter ([`crate::adapters`]).
//! Each starts as the leader of a session of its own, its stdin, stdout and stderr held by the
//! node, which keeps the start of its stderr in `agents/<id>/output.log`, and one end of a socket
//! pair on fd 3: its per-agent connection. That socket has no path, so no other process can open it; the node's end is
//! close-on-exec, so no agent started later inherits it. What arrives on it is that agent's
//! alone: the connection says who it is, and nothing an agent sends can name another.
//!
//! `agents.json` says what each agent is. An agent is written `starting` before it is spawned and
//! `running`, with its pid, after; one still `starting` when the node starts again may or may not
//! have been spawned, so it becomes `unconfirmed` and is never started again.

use super::contract::{self, Message};
use super::log::now_secs;
use super::tree;
use crate::adapters::{self, Launch};
use crate::instant::session::AccountId;
use crate::risk::{Autonomy, Level};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, ChildStdout, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// The fd an agent finds its per-agent connection on, also named in `YOKE_NODE_FD`.
pub const AGENT_FD: i32 = 3;
/// What an agent may ask on its per-agent connection.
pub const AGENT_TOOLS: &[&str] = &["whoami", "report"];
/// What any agent but a Concierge may ask besides. A Concierge takes no task: ending it with the
/// task would leave the agents it started for it at work.
pub const TASK_TOOLS: &[&str] = &["take_task", "finish_task"];
/// What a Concierge may ask besides: starting an agent in its own project, within its autonomy.
pub const CONCIERGE_TOOLS: &[&str] = &["start_agent"];

const WHOAMI: adapters::Tool = adapters::Tool {
    name: "whoami",
    description: "Which agent you are on this Mac's Yoke node: your id, name and project.",
    input: r#"{"type":"object","properties":{}}"#,
};
const REPORT: adapters::Tool = adapters::Tool {
    name: "report",
    description: "Tell the people on this project something, in Yoke's log of your work.",
    input: r#"{"type":"object","properties":{"text":{"type":"string","description":"What to tell them."}},"required":["text"]}"#,
};
const TAKE_TASK: adapters::Tool = adapters::Tool {
    name: "take_task",
    description: "Take an open task of your project, before you start on it. Work on it only once this says you have it. You can have one task at a time, and you are ended if a person stops it.",
    input: r#"{"type":"object","properties":{"task":{"type":"string","description":"The task's id."}},"required":["task"]}"#,
};
const FINISH_TASK: adapters::Tool = adapters::Tool {
    name: "finish_task",
    description: "Mark the task you took as done, once it is.",
    input: r#"{"type":"object","properties":{"task":{"type":"string","description":"The task's id."}},"required":["task"]}"#,
};
const START_AGENT: adapters::Tool = adapters::Tool {
    name: "start_agent",
    description:
        "Start an agent in your own project and folder, within your autonomy and this Mac's budget.",
    input: r#"{"type":"object","properties":{"name":{"type":"string","description":"The new agent's name."},"prompt":{"type":"string","description":"What it is to do first."}},"required":["name","prompt"]}"#,
};

/// What an agent kept for one person ([`crate::reserved`]) may ask besides. Whether it is kept for
/// one is read at each ask, so an agent offered these may be refused them, and the other way round.
const RESERVED: &[adapters::Tool] = &[
    WHOAMI,
    REPORT,
    TAKE_TASK,
    FINISH_TASK,
    adapters::Tool {
        name: "find_task",
        description: "Look up tasks in the project your person shares, by words or an id. Do this before you file one: when it is there already, comment on it instead.",
        input: r#"{"type":"object","properties":{"words":{"type":"string","description":"Words in the task, or its id."}},"required":["words"]}"#,
    },
    adapters::Tool {
        name: "file_task",
        description: "File a task in the project for your person, only when they asked for it. Put in only what they want the project to read: everyone there sees it, and nothing else of your conversation goes. Then show them exactly what was filed. It is left for the project's agents.",
        input: r#"{"type":"object","properties":{"title":{"type":"string","description":"One line."},"description":{"type":"string","description":"What is wanted, and how to tell it is done."}},"required":["title"]}"#,
    },
    adapters::Tool {
        name: "comment_task",
        description: "Comment on a task in the project for your person, only when they asked for it. Everyone there reads it, under your name and theirs.",
        input: r#"{"type":"object","properties":{"task":{"type":"string","description":"The task's id."},"text":{"type":"string","description":"The comment."}},"required":["task","text"]}"#,
    },
    adapters::Tool {
        name: "claim_task",
        description: "Claim one task in the project to do yourself: only one your person named, or one you just filed because they asked. Start only once this says you have it. One at a time, and never the next one by yourself. When someone else has it, say who and stop. When the answer says unsent, others may not see your claim yet: ask again before you start, and if it still does, tell your person.",
        input: r#"{"type":"object","properties":{"task":{"type":"string","description":"The task's id."}},"required":["task"]}"#,
    },
    adapters::Tool {
        name: "release_task",
        description: "Let go of a task you claimed, so others can take it. When the answer says unsent, others may still see it as yours: ask again, and if it still does, tell your person.",
        input: r#"{"type":"object","properties":{"task":{"type":"string","description":"The task's id."}},"required":["task"]}"#,
    },
];

/// The tools an agent in `role` is offered over its own stdin and stdout: those its per-agent
/// connection answers, [`AGENT_TOOLS`], and [`CONCIERGE_TOOLS`] for a Concierge or [`TASK_TOOLS`]
/// for any other. They are fixed at launch, while a Concierge's level can change as it runs, so a
/// Concierge is offered `start_agent` at any level and [`answer`] refuses it by the level at the
/// time of each ask. One `reserved` for a person as it starts has those tools too.
pub fn tools_for(role: Role, reserved: bool) -> &'static [adapters::Tool] {
    match role {
        Role::Concierge => &[WHOAMI, REPORT, START_AGENT],
        Role::Agent if reserved => RESERVED,
        Role::Agent => &[WHOAMI, REPORT, TAKE_TASK, FINISH_TASK],
    }
}

/// The most of an agent's stderr kept in its `output.log`; the rest is read and dropped.
pub const OUTPUT_MAX: u64 = 8 * 1024 * 1024;
/// The most text one report carries into the node's log.
pub const REPORT_MAX: usize = 16 * 1024;
/// The most one agent's reports add to the node's log, all together: each one's text and
/// [`REPORT_OVERHEAD`].
pub const REPORTS_MAX: usize = 1024 * 1024;
/// What a report adds to the node's log besides its text, as [`REPORTS_MAX`] counts it.
pub const REPORT_OVERHEAD: usize = 256;

/// An agent's place in its project.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    #[default]
    Agent,
    Concierge,
}

/// How risky starting an agent is, against an autonomy level's action threshold: it spends the
/// person's model usage on work no person asked for.
pub const START_RISK: Level = Level::Medium;

/// What an agent at `level` may do without asking: nobody is there to answer, so Intern and
/// Apprentice (and an agent given no level) only read and propose, Teammate and Senior may also
/// edit files in their folder, and YOLO runs with every permission prompt bypassed. It comes from
/// the level the agent was started at, never from the person's own runtime settings.
pub fn access(level: Option<Autonomy>) -> adapters::Access {
    match level {
        None | Some(Autonomy::Intern | Autonomy::Apprentice) => adapters::Access::Ask,
        Some(Autonomy::Teammate | Autonomy::Senior) => adapters::Access::Edit,
        Some(Autonomy::Yolo) => adapters::Access::Bypass,
    }
}

/// Whether a Concierge at `autonomy` may start an agent without the person: only when its level
/// asks before acting at a risk above [`START_RISK`]. With no level set it may not.
pub fn may_start(autonomy: Option<Autonomy>) -> bool {
    autonomy.is_some_and(|a| a.action_threshold() > START_RISK)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Life {
    Starting,
    Running,
    Exited,
    Stopped,
    /// The node stopped between taking the start and saving that it had spawned it.
    Unconfirmed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Agent {
    pub id: String,
    pub name: String,
    pub project: String,
    pub folder: String,
    pub runtime: String,
    #[serde(default)]
    pub role: Role,
    /// The autonomy it was started at, which chose its [`access`]; a Concierge's also says
    /// whether it may start agents, and at what level they start. The person may change a
    /// Concierge's since with `agent.autonomy`, which asks their Touch ID or password to raise it.
    /// Whether it may start agents follows its current level from its next ask, on its connection or
    /// over its stdin and stdout alike; they start at the lower of that and the level it was started
    /// at. A raise changes its [`access`] at its next start; a lower brings its running
    /// access down now, or stops it when its runtime can't (`agent_autonomy`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub autonomy: Option<Autonomy>,
    pub life: Life,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<i32>,
    /// This spawn's own `YOKE_AGENT` value: the id and a random token, so no other node's agent
    /// and no earlier agent with this id carries it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    /// When the process `pid` names started, read when the pid was saved, so a later process
    /// given the same pid isn't taken for it. One saved before this was kept has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started: Option<u64>,
    /// The machine's boot id when the pid was saved: after a reboot a new session can have the same
    /// pid, so nothing under another boot is taken for this agent. One saved before this was kept
    /// has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub boot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<i32>,
    /// Its last Stop failed and left something of it, perhaps suspended. Its `life` stays `running`,
    /// which an older node or app can read: a word it doesn't know would cost it the whole roster.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unstopped: bool,
    /// The model and effort it was started with, for a message that wakes it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// Yoke's id of the saved account it runs on, for a message that wakes it too. None: this Mac's
    /// own login.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<AccountId>,
    /// Its conversation, as its runtime names it, which a message that wakes it goes on with.
    /// One started before this was kept, or that never began its first turn, has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    /// The ids its earlier runs had, oldest first: a message starts it again under a new id
    /// ([`Agents::wake`]), in place of the run before.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub was: Vec<String>,
    pub at: u64,
}

/// How many of an agent's earlier ids are kept, after its first.
pub const WAS_KEPT: usize = 100;

impl Agent {
    /// Whether it is starting or may still run, in `procs` (a [`tree::listed`]). `running`
    /// alone may be out of date: a node that restarted isn't told when an agent it finds still
    /// running exits, so this asks, as [`Agents::list`] does, whether anything in its session, or
    /// started for it wherever it went, still runs, or its own pid does, which a listing can
    /// skip as it does a process it can't read. An unconfirmed one has no pid to ask for, so
    /// `procs` is filled in first ([`tree::fill_in`]).
    pub fn may_run(&self, procs: &[tree::Proc]) -> bool {
        match self.life {
            // A node that stops mid-start saves it as unconfirmed when it loads again, so a
            // start listed by a running node is one under way.
            Life::Starting => true,
            Life::Running => self.runs(procs) || self.leader_may_run(),
            // Spawned, perhaps, before the node stopped: what carries its tag is its process.
            Life::Unconfirmed => tree::tagged_runs(procs, self.tag()),
            Life::Exited | Life::Stopped => false,
        }
    }
}

/// Whether none of `agents` may run, by this Mac's processes as `listed` reads them. With one
/// saved as running, or whose spawn wasn't confirmed, a listing that fails can't tell nothing of it
/// runs, so it may. Nor can one that leaves out a process that runs, for an agent whose spawn
/// wasn't confirmed.
pub fn none_may_run(agents: &[Agent], listed: impl FnOnce() -> Option<Vec<tree::Proc>>) -> bool {
    let read = |a: &Agent| matches!(a.life, Life::Running | Life::Unconfirmed);
    let procs = if agents.iter().any(read) {
        let Some(mut procs) = listed() else {
            return false;
        };
        let unsure = agents.iter().any(|a| a.life == Life::Unconfirmed);
        if unsure && !tree::fill_in(&mut procs, tree::info) {
            return false;
        }
        procs
    } else {
        Vec::new()
    };
    !agents.iter().any(|a| a.may_run(&procs))
}

/// How a Stop of one agent ended, as the spec names the four.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Cancelled,
    AlreadyFinished,
    NotFound,
    Unconfirmed,
}

/// What `agent.start` asks for.
#[derive(Clone, Debug, Deserialize)]
pub struct Start {
    pub name: String,
    pub project: String,
    pub folder: String,
    #[serde(default = "claude")]
    pub runtime: String,
    pub prompt: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    /// The saved account to run it on; none for this Mac's own login.
    #[serde(default)]
    pub account: Option<AccountId>,
    #[serde(default)]
    pub role: Role,
    #[serde(default)]
    pub autonomy: Option<Autonomy>,
}

/// A model or effort as runtimes and providers write them (`opus[1m]`, `provider/model`, a
/// Bedrock id ending `:0`): 1 to 128 of letters, digits and `._-:/[]@`, not starting like a flag.
pub(super) fn runtime_word(v: &str) -> bool {
    let allowed = |b: u8| b.is_ascii_alphanumeric() || b"._-:/[]@".contains(&b);
    (1..=128).contains(&v.len()) && !v.starts_with('-') && v.bytes().all(allowed)
}

fn claude() -> String {
    "claude".into()
}

/// What `agent.message` asks for: the agent's next turn.
#[derive(Clone, Debug, Deserialize)]
pub struct Wake {
    /// The agent, by its id now or any earlier run's.
    pub agent: String,
    pub text: String,
    /// The level its person has it at now: it wakes at this one, not the one it last ran at.
    pub autonomy: Option<Autonomy>,
}

impl Wake {
    /// The start that wakes `a`: `a` as it was started, with the message as what it does next.
    pub fn start(self, a: &Agent) -> Start {
        Start {
            name: a.name.clone(),
            project: a.project.clone(),
            folder: a.folder.clone(),
            runtime: a.runtime.clone(),
            prompt: self.text,
            model: a.model.clone(),
            effort: a.effort.clone(),
            account: a.account.clone(),
            role: a.role,
            autonomy: self.autonomy,
        }
    }
}

impl Start {
    pub fn check(&self) -> Result<(), String> {
        // Each of these goes on the runtime's command line: none may start like a flag.
        if !contract::valid_id(&self.name) || self.name.starts_with('-') {
            return Err(
                "an agent's name is 1 to 64 of A-Z, a-z, 0-9, _ and -, not starting with -".into(),
            );
        }
        for v in [&self.model, &self.effort].into_iter().flatten() {
            if !runtime_word(v) {
                return Err(format!("{v:?} isn't a model or effort the node takes"));
            }
        }
        if !contract::valid_id(&self.project) {
            return Err("a project id is 1 to 64 of A-Z, a-z, 0-9, _ and -".into());
        }
        if !self.folder.starts_with('/') || !Path::new(&self.folder).is_dir() {
            return Err(format!("{} isn't a folder on this Mac.", self.folder));
        }
        if self.prompt.trim().is_empty() {
            return Err("an agent starts with something to do".into());
        }
        if adapters::adapter(&self.runtime).is_none() {
            return Err(format!(
                "This Mac's Yoke node doesn't run {:?} agents yet.",
                self.runtime
            ));
        }
        // Its level chooses what it may do without asking, so a start that names none is
        // refused rather than given one nobody chose.
        if self.autonomy.is_none() {
            return Err(match self.role {
                Role::Concierge => "a Concierge starts with the autonomy its person chose",
                Role::Agent => "an agent starts with the autonomy level of its project",
            }
            .into());
        }
        Ok(())
    }

    /// What the runtime's adapter is asked to start, as agent `id`, going on with the
    /// conversation `resume` when there is one.
    pub fn want<'a>(&'a self, id: &'a str, resume: Option<&'a str>) -> adapters::Want<'a> {
        adapters::Want {
            id,
            name: &self.name,
            folder: Path::new(&self.folder),
            model: self.model.as_deref(),
            effort: self.effort.as_deref(),
            resume,
            access: access(self.autonomy),
            tools: tools_for(self.role, false),
            bare: false,
            system: None,
            partial: false,
            unsaved: false,
            login: None,
        }
    }
}

/// A folder as it was when a start asked for it.
pub struct Place {
    /// Its real path, with no link in it.
    pub path: String,
    /// Its device and inode, which another folder put at that path doesn't have.
    id: (u64, u64),
}

/// The folder at `folder` by its real path: what the person is asked about is then where the agent
/// works. An agent that may write near it could put a link or another folder there meanwhile.
pub fn real_folder(folder: &str) -> Result<Place, String> {
    use std::os::unix::fs::MetadataExt;
    fs::canonicalize(folder)
        .and_then(|f| Ok((fs::symlink_metadata(&f)?, f)))
        .ok()
        .filter(|(m, _)| m.is_dir())
        .and_then(|(m, f)| {
            Some(Place {
                path: f.into_os_string().into_string().ok()?,
                id: (m.dev(), m.ino()),
            })
        })
        .ok_or_else(|| format!("{folder} isn't a folder on this Mac."))
}

/// Why a start fails whose folder was swapped for a link or another folder after it was asked for.
pub const FOLDER_MOVED: &str =
    "The agent's folder changed while it was starting, so it wasn't started. Start it again.";

/// Whether the folder at `place`'s path is still that one.
pub fn folder_stays(place: &Place) -> Result<(), String> {
    match real_folder(&place.path) {
        Ok(now) if now.path == place.path && now.id == place.id => Ok(()),
        _ => Err(FOLDER_MOVED.into()),
    }
}

/// Why global Stop fails when this Mac's processes couldn't be listed.
pub const UNLISTED_ALL: &str =
    "Stop ended no agent: this Mac's processes couldn't be listed, so the node can't tell which agents run. Try Stop again.";

pub struct Agents {
    dir: PathBuf,
    by_id: BTreeMap<String, Agent>,
    /// This Mac's processes, or None when they can't be listed: [`tree::listed`].
    listed: fn() -> Option<Vec<tree::Proc>>,
}

impl Agents {
    /// `dir` is `yoked`'s folder; the agents' files go in `dir/agents/`.
    pub fn open(dir: &Path) -> io::Result<Agents> {
        Agents::open_listing(dir, tree::listed)
    }

    /// [`Agents::open`], with the processes read from `listed`.
    pub(super) fn open_listing(
        dir: &Path,
        listed: fn() -> Option<Vec<tree::Proc>>,
    ) -> io::Result<Agents> {
        let dir = dir.join("agents");
        fs::create_dir_all(&dir)?;
        let file = dir.join("agents.json");
        let mut by_id: BTreeMap<String, Agent> = match fs::read(&file) {
            Ok(b) => match serde_json::from_slice(&b) {
                Ok(by_id) => by_id,
                // Kept aside, so the agents it names can still be found and ended by hand.
                Err(e) => {
                    let at = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map_or(0, |d| d.as_nanos());
                    let aside = dir.join(format!("agents.json.bad-{at}"));
                    // A roster that can't be kept aside isn't saved over: the node doesn't start.
                    fs::rename(&file, &aside)?;
                    eprintln!(
                        "yoked: {} didn't read ({e}); kept as {}",
                        file.display(),
                        aside.display()
                    );
                    BTreeMap::new()
                }
            },
            Err(e) if e.kind() == io::ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => return Err(e),
        };
        // Without a listing nothing seems to run, so a running agent keeps its saved life:
        // marking it exited here would be saved for good.
        let procs = listed();
        for a in by_id.values_mut() {
            if a.life == Life::Starting {
                a.life = Life::Unconfirmed;
            } else if a.life == Life::Running
                && procs.as_ref().is_some_and(|p| !a.runs(p))
                // A listing skips a process it can't read: its own pid still running keeps it.
                && !a.leader_may_run()
            {
                a.life = Life::Exited;
                a.unstopped = false;
            }
        }
        let a = Agents { dir, by_id, listed };
        a.save()?;
        Ok(a)
    }

    fn save(&self) -> io::Result<()> {
        let tmp = self.dir.join("agents.json.tmp");
        let mut f = fs::File::create(&tmp)?;
        f.write_all(&serde_json::to_vec_pretty(&self.by_id).expect("serializable"))?;
        f.sync_all()?;
        fs::rename(tmp, self.dir.join("agents.json"))
    }

    pub fn get(&self, id: &str) -> Option<&Agent> {
        self.by_id.get(id)
    }

    /// The id agent `id` has now: its own, or its latest run's when `id` is an earlier run's.
    pub fn now(&self, id: &str) -> Option<&str> {
        let own = self.by_id.get(id);
        own.or_else(|| self.by_id.values().find(|a| a.was.iter().any(|w| w == id)))
            .map(|a| a.id.as_str())
    }

    /// Every agent as it is saved, without looking at what runs.
    pub fn saved(&self) -> impl Iterator<Item = &Agent> {
        self.by_id.values()
    }

    /// Every agent, one `running` shown as `exited` once nothing of it may run. One still
    /// running from before the node restarted stays `running`, with Stop, until it ends: the node
    /// can't talk to it, but global Stop and the socket's agent check still count it.
    /// When this Mac's processes can't be listed, each agent is shown as it was saved.
    pub fn list(&self) -> Vec<Agent> {
        self.list_read(false).0
    }

    /// [`Agents::list`], and whether the processes were listed. With no running agent there
    /// is nothing to check, so no listing is read, unless `unsure` asks for one also when an agent
    /// that may not have started has a tag to look for.
    fn list_read(&self, unsure: bool) -> (Vec<Agent>, bool) {
        let any = self.by_id.values().any(|a| {
            a.life == Life::Running || (unsure && a.life == Life::Unconfirmed && a.tag.is_some())
        });
        let procs = if any {
            (self.listed)()
        } else {
            Some(Vec::new())
        };
        let listed = procs.is_some();
        let agents = self
            .by_id
            .values()
            .cloned()
            .map(|mut a| {
                if let Some(procs) = &procs {
                    if a.life == Life::Running && !a.may_run(procs) {
                        a.life = Life::Exited;
                    }
                }
                a
            })
            .collect();
        (agents, listed)
    }

    /// Every agent still running; every one saved as running when the processes can't be listed.
    pub fn running(&self) -> Vec<Agent> {
        only_running(self.list())
    }

    /// Every agent still running, or why none can be told running or ended when this Mac's
    /// processes can't be listed, as for one that may not have started.
    pub fn running_listed(&self) -> Result<Vec<Agent>, &'static str> {
        match self.list_read(true) {
            (agents, true) => Ok(only_running(agents)),
            (_, false) => Err(UNLISTED_ALL),
        }
    }

    /// What reads this Mac's processes for this roster.
    pub(super) fn listing(&self) -> fn() -> Option<Vec<tree::Proc>> {
        self.listed
    }

    /// Whether no agent here may run, as [`none_may_run`] tells it from this node's listing. It
    /// reads the agents as saved, not by [`Agents::list`], which takes a listing of its own.
    pub fn idle(&self) -> bool {
        let saved: Vec<Agent> = self.saved().cloned().collect();
        none_may_run(&saved, self.listed)
    }

    /// Whether anything agent `id` started may still run, whatever its saved life: its session, a
    /// process carrying its tag wherever it went, or a spawn not yet confirmed; for one saved as
    /// running, its own pid too, which a listing can skip. When this Mac's processes can't be
    /// listed, or one that runs can't be read for its tag, it may.
    pub fn may_still_run(&self, id: &str) -> bool {
        let Some(a) = self.by_id.get(id) else {
            return false;
        };
        if a.life == Life::Starting {
            return true;
        }
        let Some(mut procs) = (self.listed)() else {
            return true;
        };
        let all_read = tree::fill_in(&mut procs, tree::info);
        a.session_runs(&procs)
            || a.tag.is_some() && (!all_read || tree::tagged_runs(&procs, a.tag()))
            || a.life == Life::Running && a.leader_may_run()
    }

    /// Read this Mac's processes from `listed` from now on.
    #[cfg(test)]
    pub(super) fn set_listing(&mut self, listed: fn() -> Option<Vec<tree::Proc>>) {
        self.listed = listed;
    }

    /// Every agent that may not have started and has a tag of its own, by which Stop finds what
    /// its spawn may have left running.
    pub fn unconfirmed(&self) -> Vec<Agent> {
        self.by_id
            .values()
            .filter(|a| a.life == Life::Unconfirmed && a.tag.is_some())
            .cloned()
            .collect()
    }

    /// Every agent starting or running: what the start budget counts. A saved `running` one that
    /// the node isn't waiting on (it ran from before a restart, or outlived a failed Stop) is left
    /// out only once a listing shows nothing of it runs and its own pid has ended; when the
    /// listing fails, it still counts. An unconfirmed one, which may have been spawned before the
    /// node stopped, counts by the tag its processes carry, and while a process that runs can't be
    /// read, since that one may be its own; one saved with no tag never does, as its bare id may be
    /// another node's agent. The caller holds the node's lock, so an agent started meanwhile is
    /// already `starting`. Known limit: a pid taken by another process whose start can't be read
    /// keeps the agent's place.
    pub fn live(&self) -> Vec<&Agent> {
        let unsure = |a: &Agent| a.life == Life::Unconfirmed && a.tag.is_some();
        let any = self
            .by_id
            .values()
            .any(|a| a.life == Life::Running || unsure(a));
        let mut procs = if any { (self.listed)() } else { None };
        let all_read = !self.by_id.values().any(unsure)
            || (procs.as_mut()).is_some_and(|p| tree::fill_in(p, tree::info));
        self.by_id
            .values()
            .filter(|a| match a.life {
                Life::Starting => true,
                Life::Running => procs
                    .as_ref()
                    .is_none_or(|p| a.runs(p) || a.leader_may_run()),
                Life::Unconfirmed => {
                    unsure(a)
                        && (!all_read
                            || procs.as_ref().is_none_or(|p| tree::tagged_runs(p, a.tag())))
                }
                Life::Exited | Life::Stopped => false,
            })
            .collect()
    }

    /// Every agent whose own process still runs. One found running when the node started again
    /// may have ended since and left a process behind, which works on nothing.
    pub fn working(&self) -> Vec<Agent> {
        self.working_in((self.listed)())
    }

    /// [`Agents::working`] by the processes in `listed`, and by an agent's own pid when they leave
    /// it out; each `running` one when they can't be listed, since that says nothing of any agent.
    pub(super) fn working_in(&self, listed: Option<Vec<tree::Proc>>) -> Vec<Agent> {
        let leads = |a: &&Agent| {
            a.life == Life::Running
                && (listed.as_ref()).is_none_or(|procs| a.leads(procs) || a.leader_may_run())
        };
        self.by_id.values().filter(leads).cloned().collect()
    }

    /// Put back each of `known` the roster doesn't have, or has without its process, so what still
    /// runs of it can be ended.
    pub fn restore(&mut self, known: Vec<Agent>) -> io::Result<()> {
        // Without a listing nothing seems to run, so each keeps the life it had.
        let procs = (self.listed)();
        for mut a in known {
            if self.by_id.get(&a.id).is_none_or(|a| a.pid.is_none()) {
                if (procs.as_ref()).is_some_and(|procs| !a.runs(procs) && !a.leader_may_run()) {
                    a.life = Life::Exited;
                }
                self.by_id.insert(a.id.clone(), a);
            }
        }
        self.save()
    }

    pub fn output(&self, id: &str) -> PathBuf {
        self.dir.join(id).join("output.log")
    }

    /// Record `id` as `starting`, flushed, before anything is spawned, with the tag its spawn
    /// is started with, which this returns. Output an earlier agent left under this id goes: it
    /// may be of another project, and would be taken for this agent's.
    pub fn begin(&mut self, id: &str, s: &Start) -> io::Result<String> {
        self.put(id, s, None)
    }

    /// [`Agents::begin`] for an agent that ended, `from`, started again as `id` to go on with its
    /// conversation: it takes `from`'s place, so the agent is listed once. The files of a run that
    /// a message started go with it; its first run's stay.
    pub fn wake(&mut self, id: &str, s: &Start, from: &Agent) -> io::Result<String> {
        let tag = self.put(id, s, Some(from))?;
        if !from.was.is_empty() {
            let _ = fs::remove_dir_all(self.dir.join(&from.id));
        }
        Ok(tag)
    }

    fn put(&mut self, id: &str, s: &Start, from: Option<&Agent>) -> io::Result<String> {
        match fs::remove_file(self.output(id)) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
        let mut b = [0u8; 16];
        getrandom::getrandom(&mut b).map_err(io::Error::other)?;
        let token: String = b.iter().map(|x| format!("{x:02x}")).collect();
        let tag = format!("{id}.{token}");
        let mut was = Vec::new();
        if let Some(from) = from {
            was.extend(from.was.iter().cloned());
            was.push(from.id.clone());
            if was.len() > WAS_KEPT + 1 {
                was.drain(1..was.len() - WAS_KEPT);
            }
        }
        let before = from.and_then(|from| self.by_id.remove(&from.id));
        self.by_id.insert(
            id.into(),
            Agent {
                id: id.into(),
                name: s.name.clone(),
                project: s.project.clone(),
                folder: s.folder.clone(),
                runtime: s.runtime.clone(),
                role: s.role,
                autonomy: s.autonomy,
                life: Life::Starting,
                pid: None,
                tag: Some(tag.clone()),
                started: None,
                boot: None,
                code: None,
                unstopped: false,
                model: s.model.clone(),
                effort: s.effort.clone(),
                account: s.account.clone(),
                session: from.and_then(|from| from.session.clone()),
                was,
                at: now_secs(),
            },
        );
        if let Err(e) = self.save() {
            // Nothing is started then, so it has no row, and the run before keeps its place.
            self.by_id.remove(id);
            if let Some(before) = before {
                self.by_id.insert(before.id.clone(), before);
            }
            return Err(e);
        }
        Ok(tag)
    }

    /// Record that an unconfirmed agent did start: `leader`, which carries its tag and leads a
    /// session, runs. From then on it is known by that session as well as by its tag, so a Stop
    /// that leaves part of the session running isn't followed by one that finds nothing.
    pub fn found(&mut self, id: &str, leader: &tree::Proc) -> io::Result<()> {
        if let Some(a) = self.by_id.get_mut(id) {
            a.life = Life::Running;
            a.pid = Some(leader.pid);
            a.started = Some(leader.start);
            a.boot = tree::boot_id().map(str::to_owned);
            a.at = now_secs();
        }
        self.save()
    }

    /// Keep the name agent `id`'s runtime gives its conversation.
    pub fn set_session(&mut self, id: &str, session: &str) -> io::Result<()> {
        match self.by_id.get_mut(id) {
            Some(a) if a.session.as_deref() != Some(session) => a.session = Some(session.into()),
            _ => return Ok(()),
        }
        self.save()
    }

    /// Take `id`, of which nothing runs, out of the roster with all its files.
    pub(super) fn forget(&mut self, id: &str) -> io::Result<()> {
        if self.by_id.remove(id).is_none() {
            return Ok(());
        }
        let _ = fs::remove_dir_all(self.dir.join(id));
        self.save()
    }

    /// Set agent `id`'s autonomy.
    pub fn set_autonomy(&mut self, id: &str, autonomy: Autonomy) -> io::Result<()> {
        if let Some(a) = self.by_id.get_mut(id) {
            a.autonomy = Some(autonomy);
            a.at = now_secs();
        }
        self.save()
    }

    /// Mark that a Stop of agent `id` left something of it; the caller's [`Agents::set`] saves it.
    /// Whether the Stop before it hadn't.
    pub fn mark_unstopped(&mut self, id: &str) -> bool {
        (self.by_id.get_mut(id)).is_some_and(|a| !std::mem::replace(&mut a.unstopped, true))
    }

    /// Whether what a failed Stop left of agent `id` may still run, now that its own process ended.
    pub fn left_by_stop(&self, id: &str) -> bool {
        (self.by_id.get(id))
            .is_some_and(|a| a.unstopped && (self.listed)().is_none_or(|procs| a.runs(&procs)))
    }

    pub fn set(
        &mut self,
        id: &str,
        life: Life,
        pid: Option<i32>,
        code: Option<i32>,
    ) -> io::Result<()> {
        if let Some(a) = self.by_id.get_mut(id) {
            // A stopped agent stays stopped, whatever its exit says after.
            if a.life == Life::Stopped && life == Life::Exited {
                a.code = code;
            } else {
                a.unstopped &= matches!(life, Life::Running | Life::Unconfirmed);
                a.life = life;
                if let Some(p) = pid {
                    a.pid = Some(p);
                    a.started = tree::started(p);
                    a.boot = tree::boot_id().map(str::to_owned);
                }
                a.code = code;
            }
            a.at = now_secs();
        }
        self.save()
    }
}

fn only_running(agents: Vec<Agent>) -> Vec<Agent> {
    agents
        .into_iter()
        .filter(|a| a.life == Life::Running)
        .collect()
}

impl Agent {
    /// Whether anything in the session its pid leads, or started for it, still runs, in `procs`.
    /// A process started for it carries its tag, so the boot it was saved under doesn't matter:
    /// nothing tagged survives a reboot.
    fn runs(&self, procs: &[tree::Proc]) -> bool {
        self.pid.is_some() && (self.session_runs(procs) || tree::tagged_runs(procs, self.tag()))
    }

    /// Whether anything in the session its pid leads still runs, in `procs`. After a reboot a
    /// new session can have that pid, so none saved under an earlier boot does.
    fn session_runs(&self, procs: &[tree::Proc]) -> bool {
        !self.earlier_boot()
            && self
                .pid
                .is_some_and(|p| tree::session_runs(procs, p, self.started))
    }

    /// The `YOKE_AGENT` its spawn was started with. Only an agent saved before each spawn had a
    /// token of its own has none, and it was started with its bare id, which another node's agent
    /// of that era with the same id shares; that mix-up ends with those agents.
    pub fn tag(&self) -> &str {
        self.tag.as_deref().unwrap_or(&self.id)
    }

    /// Whether its own process still runs and leads its session, as one this node started does.
    fn leads(&self, procs: &[tree::Proc]) -> bool {
        !self.earlier_boot()
            && self
                .pid
                .is_some_and(|p| tree::leads(procs, p, self.started))
    }

    /// Whether its pid was saved before the machine last started, so nothing of it can run.
    fn earlier_boot(&self) -> bool {
        tree::earlier_boot(self.boot.as_deref(), tree::boot_id())
    }

    /// Whether its own pid may still be its leader, asked of the kernel directly: a listing skips a
    /// process it can't read. It leads its own session, as every agent's does, so a pid that
    /// another program has now and that leads none isn't. One that can't be read may be, and so may
    /// one that leads a session when no start was saved to compare, or one read with no session,
    /// as an exiting process is.
    fn leader_may_run(&self) -> bool {
        self.leader_may_run_by(tree::info)
    }

    /// [`Agent::leader_may_run`], with its own process read by `info`.
    fn leader_may_run_by(&self, info: impl Fn(i32) -> Option<tree::Proc>) -> bool {
        !self.earlier_boot()
            && self.pid.is_some_and(|pid| {
                tree::running(pid)
                    && info(pid).is_none_or(|now| {
                        (now.sid == pid || now.sid < 0)
                            && self.started.is_none_or(|s| s == now.start)
                    })
            })
    }
}

/// A spawned agent: its process, the node's end of its per-agent connection, and its stdin and
/// stdout.
pub struct Spawned {
    pub child: std::process::Child,
    pub conn: UnixStream,
    pub stdin: Stdin,
    pub stdout: BufReader<ChildStdout>,
}

/// An agent's stdin, which the node closes once it has nothing more to say, so the runtime ends.
#[derive(Clone)]
pub struct Stdin(Arc<Mutex<Option<ChildStdin>>>);

impl Stdin {
    pub fn close(&self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).take();
    }
}

impl Write for Stdin {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        match self.0.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            Some(s) => s.write(b),
            None => Err(io::ErrorKind::BrokenPipe.into()),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self.0.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            Some(s) => s.flush(),
            None => Ok(()),
        }
    }
}

/// Start `launch` in `folder` as the leader of a new session, with its stdin and stdout piped to
/// the node, the first [`OUTPUT_MAX`] of its stderr appended to `output`, its per-agent connection
/// on fd 3, `path` as its PATH, and `tag` as its `YOKE_AGENT`.
pub fn spawn(
    launch: &Launch,
    folder: &Path,
    output: &Path,
    path: &str,
    tag: &str,
) -> io::Result<Spawned> {
    fs::create_dir_all(output.parent().expect("output is in a folder"))?;
    let out = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(output)?;
    // Both ends are close-on-exec; only the child's copy on fd 3 survives its exec.
    let (node_end, agent_end) = UnixStream::pair()?;
    let raw = {
        use std::os::fd::AsRawFd;
        agent_end.as_raw_fd()
    };
    let mut cmd = launch.command();
    cmd.current_dir(folder)
        .env("PATH", path)
        .env("YOKE_NODE_FD", AGENT_FD.to_string())
        .env(tree::AGENT_VAR, tag)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // SAFETY: only async-signal-safe calls (setsid, dup2, close) run between fork and exec.
    unsafe {
        cmd.pre_exec(move || {
            if libc::setsid() < 0 {
                return Err(io::Error::last_os_error());
            }
            onto(raw, AGENT_FD)?;
            // Nothing else the node holds reaches the agent, whether or not it was opened
            // close-on-exec (the folder watch's are not).
            for fd in AGENT_FD + 1..libc::getdtablesize().min(65_536) {
                libc::close(fd);
            }
            Ok(())
        });
    }
    let mut child = cmd.spawn()?;
    drop(agent_end);
    let stdin = child.stdin.take().expect("stdin is piped");
    let from = child.stdout.take().expect("stdout is piped");
    let mut err = child.stderr.take().expect("stderr is piped");
    // one-shot: copies one agent's stderr until its last process closes it.
    std::thread::spawn(move || keep_output(&mut err, out, OUTPUT_MAX));

    Ok(Spawned {
        child,
        conn: node_end,
        stdin: Stdin(Arc::new(Mutex::new(Some(stdin)))),
        stdout: BufReader::new(from),
    })
}

/// `fd` as a copy of `raw` that survives exec. Async-signal-safe, for `pre_exec`.
pub(super) fn onto(raw: i32, fd: i32) -> io::Result<()> {
    // dup2 clears close-on-exec on a new copy, but onto itself it makes none and clears nothing.
    let r = if raw == fd {
        // SAFETY: fcntl on a descriptor the caller holds.
        unsafe { libc::fcntl(fd, libc::F_SETFD, 0) }
    } else {
        // SAFETY: dup2 on a descriptor the caller holds.
        unsafe { libc::dup2(raw, fd) }
    };
    if r < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Copy `from` into `to` up to `max` bytes, then read the rest and drop it, so the agent never
/// blocks on a full pipe.
pub(super) fn keep_output(from: &mut impl io::Read, mut to: impl Write, max: u64) {
    let kept = io::copy(&mut from.take(max), &mut to).unwrap_or(0);
    if kept == max && from.read(&mut [0]).is_ok_and(|n| n > 0) {
        let _ = writeln!(to, "\n[yoked: output past {max} bytes isn't kept]");
    }
    let _ = io::copy(from, &mut io::sink());
}

/// What an agent's tools do in the node.
pub trait Tools {
    /// Add `event` to the node's log.
    fn report(&self, event: Value);
    /// Agent `id`'s autonomy now, which the person may have changed since it started.
    fn autonomy(&self, id: &str) -> Option<Autonomy>;
    /// Start an agent in `by`'s own project and folder as request `id`, within the node's start
    /// budget: the new agent's id.
    fn start(&self, by: &Agent, id: &str, name: &str, prompt: &str) -> Result<String, String>;
    /// Take `task` in `by`'s project from the project server, for `by` to work on.
    fn take(&self, by: &Agent, task: &str) -> Result<(), String>;
    /// Say `by` has finished `task`, which it took.
    fn finish(&self, by: &Agent, task: &str) -> Result<(), String>;
    /// Do the call `tool` of `by`, an agent kept for one person, in that person's shared project.
    fn for_person(
        &self,
        by: &Agent,
        tool: &str,
        params: &Map<String, Value>,
    ) -> Result<Value, String> {
        let _ = (by, params);
        Err(format!("{tool:?} isn't one of this agent's tools."))
    }
    /// Whether the agent `by` started as request `id` is live, or `None` when it never used `id`.
    fn used(&self, by: &Agent, id: &str) -> Option<bool>;
}

/// One request on an agent's per-agent connection, answered as `agent` in `project` whatever
/// it names.
pub fn answer(
    agent: &Agent,
    id: &str,
    method: &str,
    params: &Map<String, Value>,
    tools: &dyn Tools,
) -> Message {
    let own = match agent.role {
        Role::Concierge => CONCIERGE_TOOLS,
        Role::Agent => TASK_TOOLS,
    };
    let for_person = agent.role == Role::Agent && crate::agent_tasks::TOOLS.contains(&method);
    if !AGENT_TOOLS.contains(&method) && !own.contains(&method) && !for_person {
        return Message::error(id, &format!("{method:?} isn't one of this agent's tools."));
    }
    // Who it is and where it works come from the connection: a request that names anyone or
    // anywhere is refused, not trusted.
    if ["agent", "project", "folder", "autonomy", "role"]
        .iter()
        .any(|k| params.contains_key(*k))
    {
        return Message::error(id, "An agent's connection speaks only for itself.");
    }
    let text = |k: &str| params.get(k).and_then(Value::as_str).unwrap_or("");
    if method == "report" && text("text").len() > REPORT_MAX {
        return Message::error(
            id,
            &format!("A report is at most {} KiB.", REPORT_MAX / 1024),
        );
    }
    if method == "report" && text("text").trim().is_empty() {
        let why = "Nothing was reported. Send what to tell them as words in \"text\".";
        return Message::error(id, why);
    }
    if for_person {
        return match tools.for_person(agent, method, params) {
            Ok(said) => Message::ok(id, said),
            Err(e) => Message::error(id, &e),
        };
    }
    match method {
        "whoami" => Message::ok(
            id,
            json!({"agent": agent.id, "name": agent.name, "project": agent.project}),
        ),
        "start_agent" => {
            let autonomy = tools.autonomy(&agent.id);
            if !may_start(autonomy) {
                let level = autonomy.map_or("no level", |a| a.name());
                return Message::error(
                    id,
                    &format!("At {level}, the Concierge asks its person before starting an agent."),
                );
            }
            match tools.start(agent, id, text("name"), text("prompt")) {
                Ok(started) => Message::ok(id, json!({"agent": started})),
                Err(e) => Message::error(id, &e),
            }
        }
        "take_task" | "finish_task" => {
            let done = if method == "take_task" {
                tools.take(agent, text("task"))
            } else {
                tools.finish(agent, text("task"))
            };
            match done {
                Ok(()) => Message::ok(id, json!({"task": text("task")})),
                Err(e) => Message::error(id, &e),
            }
        }
        _ => {
            tools.report(json!({
                "kind": "agent.report",
                "agent": agent.id,
                "name": agent.name,
                "project": agent.project,
                "text": text("text"),
            }));
            Message::ok(id, json!({}))
        }
    }
}

/// Starts one agent's connection may have under way at once, and as many calls about its task;
/// each runs on a thread of its own.
pub const STARTS_AT_ONCE: usize = 2;

/// One agent's requests, from its per-agent connection or over its own stdin and stdout: each
/// answered as that agent, with its starts, calls about its task and reports counted across both.
pub struct Served {
    agent: Arc<Agent>,
    tools: Arc<dyn Tools + Send + Sync>,
    starting: Arc<std::sync::atomic::AtomicUsize>,
    working: Arc<std::sync::atomic::AtomicUsize>,
    reported: Mutex<usize>,
    /// The starts asked for over stdio that are under way or whose agent is live.
    called: Arc<Mutex<Vec<Called>>>,
}

/// One start asked for over stdio.
struct Called {
    name: String,
    prompt: String,
    /// The request id it was given.
    id: String,
    under_way: bool,
}

impl Served {
    pub fn new(agent: Agent, tools: Arc<dyn Tools + Send + Sync>) -> Arc<Served> {
        Arc::new(Served {
            agent: Arc::new(agent),
            tools,
            starting: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            working: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            reported: Mutex::new(0),
            called: Arc::default(),
        })
    }

    /// Answer tool call `id` over the agent's own stdin and stdout, as [`Served::handle`] does.
    /// The runtime makes up a new id for every call, so a start goes under the new agent's name
    /// instead: in lower case, as a Mac's disk ignores case in its folder, and numbered when that
    /// is used. The same start again (its name and prompt) while the first is under way or its
    /// agent is live is that one, not another.
    pub fn call(
        &self,
        id: String,
        method: String,
        params: Map<String, Value>,
        later: impl FnOnce(Message) + Send + 'static,
    ) -> Option<Message> {
        let text = |k: &str| params.get(k).and_then(Value::as_str).unwrap_or("");
        let (name, prompt) = (text("name").to_string(), text("prompt").to_string());
        // A name that can't be an id is refused by the start itself, which says why.
        if method != "start_agent" || !contract::valid_id(&name) {
            return self.handle(id, method, params, later);
        }
        let start = {
            let mut called = self.called.lock().unwrap_or_else(|e| e.into_inner());
            let used = |id: &str| self.tools.used(&self.agent, id);
            called.retain(|c| c.under_way || used(&c.id) == Some(true));
            let before = called.iter().find(|c| c.name == name && c.prompt == prompt);
            if before.is_some_and(|c| c.under_way) {
                return Some(Message::error(&id, "That start is still running."));
            }
            if let Some(c) = before {
                let start = c.id.clone();
                drop(called);
                return self.handle(start, method, params, later);
            }
            let start = (1..)
                .map(|n| numbered(&name.to_ascii_lowercase(), n))
                .find(|id| called.iter().all(|c| c.id != *id) && used(id).is_none())
                .expect("numbers don't run out");
            called.push(Called {
                name,
                prompt,
                id: start.clone(),
                under_way: true,
            });
            start
        };
        let (called, ended) = (self.called.clone(), start.clone());
        let end = move || {
            let mut called = called.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(c) = called.iter_mut().find(|c| c.id == ended) {
                c.under_way = false;
            }
        };
        let end_later = end.clone();
        let now = self.handle(start, method, params, move |m| {
            end_later();
            later(m);
        });
        if now.is_some() {
            end();
        }
        now
    }

    /// Answer request `id`. A start, which checks the runtime's sign-in first, and a call about a
    /// task, which waits for the project server, are each answered on a thread of their own through
    /// `later`, so the agent's other requests go on meanwhile; anything else is answered here.
    pub fn handle(
        &self,
        id: String,
        method: String,
        params: Map<String, Value>,
        later: impl FnOnce(Message) + Send + 'static,
    ) -> Option<Message> {
        // fd 3 checks this when it parses a request; a call over stdio can come with the id
        // Claude Code gave it. A start's becomes part of its agent's id and so of its folder's path.
        if !contract::valid_id(&id) {
            return Some(Message::error(
                &id,
                "an id is 1 to 64 of A-Z, a-z, 0-9, _ and -",
            ));
        }
        let slow = match method.as_str() {
            "start_agent" => Some((
                &self.starting,
                "The Concierge is already starting agents; ask again once one has started.",
                "Starting the agent failed partway. Check the agent list before trying again.",
            )),
            "take_task" | "finish_task" => Some((
                &self.working,
                "The project server is already being asked; ask again once it has answered.",
                "Asking the project server failed partway. Ask again.",
            )),
            tool if crate::agent_tasks::TOOLS.contains(&tool) => Some((
                &self.working,
                "Your last calls about tasks are still under way; ask again once one has answered.",
                crate::agent_tasks::UNSURE,
            )),
            _ => None,
        };
        if let Some((count, busy, broke)) = slow {
            use std::sync::atomic::Ordering;
            if count.fetch_add(1, Ordering::SeqCst) >= STARTS_AT_ONCE {
                count.fetch_sub(1, Ordering::SeqCst);
                return Some(Message::error(&id, busy));
            }
            let (agent, tools, count) = (self.agent.clone(), self.tools.clone(), count.clone());
            // one-shot: answers one request, then ends.
            std::thread::spawn(move || {
                // Answered whatever happens: an agent waits on its call until it is.
                let reply = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let _under_way = UnderWay(count);
                    answer(&agent, &id, &method, &params, tools.as_ref())
                }))
                .unwrap_or_else(|_| Message::error(&id, broke));
                later(reply);
            });
            return None;
        }
        let text = params
            .get("text")
            .and_then(Value::as_str)
            .map_or(0, str::len)
            + REPORT_OVERHEAD;
        let mut reported = self.reported.lock().unwrap_or_else(|e| e.into_inner());
        if method == "report" && *reported + text > REPORTS_MAX {
            return Some(Message::error(
                &id,
                "This agent has reported all the node keeps of it.",
            ));
        }
        let reply = answer(&self.agent, &id, &method, &params, self.tools.as_ref());
        if method == "report" && matches!(reply, Message::Response { ok: true, .. }) {
            *reported += text;
        }
        Some(reply)
    }
}

/// `name` as an id, with `n` after it from the second on; a long name is cut to leave room.
fn numbered(name: &str, n: usize) -> String {
    if n == 1 {
        return name.to_string();
    }
    let n = format!("-{n}");
    format!("{}{n}", &name[..name.len().min(64 - n.len())])
}

/// A node answer as a tool's: its result as JSON text, or its error.
pub fn as_tool_result(reply: &Message) -> Result<String, String> {
    match reply {
        Message::Response { ok: true, body, .. } => Ok(Value::Object(body.clone()).to_string()),
        Message::Response { body, .. } => Err(body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("It failed.")
            .to_string()),
        _ => Err("It failed.".into()),
    }
}

/// Serve `agent`'s per-agent connection until the agent closes it.
pub fn serve_agent(conn: UnixStream, served: Arc<Served>) {
    let Ok(out) = conn.try_clone() else {
        return;
    };
    let _ = conn.set_read_timeout(None);
    let _ = out.set_write_timeout(Some(contract::OFFLINE_AFTER));
    let out = Arc::new(Mutex::new(out));
    let mut reader = BufReader::new(conn);
    let mut line = String::new();
    loop {
        line.clear();
        // A line over the limit is never read whole: the connection ends at its first byte past.
        match (&mut reader)
            .take(contract::MAX_LINE as u64 + 2)
            .read_line(&mut line)
        {
            Ok(0) | Err(_) => return,
            // The newline doesn't count, as on the app's socket.
            Ok(_) if line.trim_end_matches('\n').len() > contract::MAX_LINE => return,
            Ok(_) => {}
        }
        let reply = match Message::parse(line.trim()) {
            Ok(Message::Request { id, method, params }) => {
                let later = out.clone();
                match served.handle(id, method, params, move |m| {
                    let _ = send(&later, &m);
                }) {
                    Some(reply) => reply,
                    None => continue,
                }
            }
            Ok(_) => continue,
            Err(e) => Message::error("-", &e),
        };
        if send(&out, &reply).is_err() {
            return;
        }
    }
}

/// One start or call about a task under way on a connection, counted until it ends, however it ends.
struct UnderWay(Arc<std::sync::atomic::AtomicUsize>);

impl Drop for UnderWay {
    fn drop(&mut self) {
        self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

fn send(out: &Mutex<UnixStream>, reply: &Message) -> io::Result<()> {
    let mut l = reply.to_line();
    l.push('\n');
    out.lock()
        .unwrap_or_else(|e| e.into_inner())
        .write_all(l.as_bytes())
}

/// Why a Stop fails when this Mac's processes couldn't be listed.
pub const UNLISTED: &str =
    "Stop ended nothing: this Mac's processes couldn't be listed, so the node can't tell what of the agent runs. Try Stop again.";

/// Why a Stop fails when nothing of the agent was found, yet its own process may run: its pid
/// can't be read, or was read with no saved start to know it by, or, for one that may not have
/// started, some process that runs can't be read for its tag.
pub const UNREAD: &str =
    "Stop ended nothing: the node couldn't tell whether the agent's own process is still running. Try Stop again.";

/// Why a Stop fails when a running agent's own process has ended, and some process that runs can't
/// be read for its tag.
pub const UNREAD_LEFT: &str =
    "Stop ended nothing: the node couldn't tell whether something the agent started is still running. Try Stop again.";

/// End `a`'s whole process tree: its four-way outcome, and whether nothing of it runs after.
/// An agent that already exited may have left processes in its session; those end too.
/// Errs, ending nothing, when this Mac's processes can't be listed.
#[cfg(test)]
pub fn stop(a: Option<&Agent>, grace: Duration) -> Result<(Outcome, bool), &'static str> {
    stop_listing(a, grace, tree::listed)
}

/// [`stop`], with the processes read from `listed`.
pub(super) fn stop_listing(
    a: Option<&Agent>,
    grace: Duration,
    listed: impl FnMut() -> Option<Vec<tree::Proc>>,
) -> Result<(Outcome, bool), &'static str> {
    stop_reading(a, grace, listed, tree::info)
}

/// [`stop_listing`], with what the listing skipped read from `info`: the agent's own process, or
/// any, for one that may not have started. Errs too, ending nothing, when nothing of the agent is
/// found but its own process may still run ([`UNREAD`]), or something a running one started may
/// ([`UNREAD_LEFT`]).
pub(super) fn stop_reading(
    a: Option<&Agent>,
    grace: Duration,
    mut listed: impl FnMut() -> Option<Vec<tree::Proc>>,
    info: impl Fn(i32) -> Option<tree::Proc>,
) -> Result<(Outcome, bool), &'static str> {
    let Some(a) = a else {
        return Ok((Outcome::NotFound, true));
    };
    match a.life {
        Life::Starting => return Ok((Outcome::Unconfirmed, true)),
        Life::Unconfirmed => return stop_unconfirmed(a, grace, listed, info),
        _ => {}
    }
    let Some(pid) = a.pid else {
        return Ok((Outcome::AlreadyFinished, true));
    };
    // With no listing every check below reads "nothing runs", which would answer
    // already_finished while the agent still runs.
    let mut procs = listed().ok_or(UNLISTED)?;
    // A listing skips a process it couldn't read just then, so the agent's own is read again. With
    // no start saved, nothing would tell it from another program given the same pid since. One read
    // with no session is exiting, and hasn't ended yet.
    procs.retain(|p| p.pid != pid || p.sid >= 0);
    let mut skipped = !procs.iter().any(|p| p.pid == pid);
    if skipped {
        if let Some(p) = info(pid).filter(|p| a.started.is_some() && p.sid >= 0) {
            procs.push(p);
            skipped = false;
        }
    }
    if a.life == Life::Running && a.leads(&procs) {
        return Ok((Outcome::Cancelled, tree::end_own(pid, Some(a.tag()), grace)));
    }
    // The kernel never gives out a pid still in use as a session's id, so while anything of
    // the session runs it is still this agent's; a pid given out since is told by its start.
    // Once it isn't, what was started for the agent is ended from one of those processes, never
    // from the old pid, whose process and session are someone else's now.
    let root = if a.session_runs(&procs) {
        Some(pid)
    } else {
        tagged_root(&procs, a.tag()).map(|p| p.pid)
    };
    // The listing may have skipped what the agent left. With no start saved, a session with the old
    // pid read only now may be another program's, so only the tag tells then.
    let mut all_read = true;
    let root = root.or_else(|| {
        all_read = tree::fill_in(&mut procs, &info);
        if a.started.is_some() && a.session_runs(&procs) {
            Some(pid)
        } else {
            tagged_root(&procs, a.tag()).map(|p| p.pid)
        }
    });
    // Its own process may run, yet nothing shows that the pid is still this agent's, so it isn't
    // signalled, and the agent isn't said to have ended.
    let unsure =
        skipped && a.life == Life::Running && root != Some(pid) && a.leader_may_run_by(&info);
    let Some(root) = root else {
        return if unsure {
            Err(UNREAD)
        } else if a.life == Life::Running && !all_read {
            Err(UNREAD_LEFT)
        } else {
            Ok((Outcome::AlreadyFinished, true))
        };
    };
    // One still listed as running is by what it left, though its own process has ended.
    let outcome = if a.life == Life::Running {
        Outcome::Cancelled
    } else {
        Outcome::AlreadyFinished
    };
    let ended = tree::end(root, Some(a.tag()), grace);
    // Ending the rest may have found its own process by its tag, or it may have ended meanwhile.
    Ok((outcome, ended && !(unsure && a.leader_may_run_by(&info))))
}

/// The process that shows the unconfirmed agent `a` did start, in `procs`: it carries `a`'s own
/// tag and leads its session.
pub fn leader_of<'a>(a: &Agent, procs: &'a [tree::Proc]) -> Option<&'a tree::Proc> {
    let tag = a.tag.as_deref().filter(|_| a.life == Life::Unconfirmed)?;
    tagged_root(procs, tag).filter(|p| p.pid == p.sid)
}

/// The process to end what carries `tag` from, in `procs`, if any runs: the first started of those
/// that carry it and lead a session, as the agent's own process does, so what is still in its session
/// goes with it, as for a running agent. One it started may lead a session of its own too, later.
/// Once the agent's own process has ended, what it left without the tag can't be found from here.
fn tagged_root<'a>(procs: &'a [tree::Proc], tag: &str) -> Option<&'a tree::Proc> {
    procs
        .iter()
        .filter(|p| p.tag() == Some(tag) && !tree::zombie(p.pid))
        .min_by_key(|p| (p.pid != p.sid, p.start))
}

/// Stop an agent the node may have spawned just before it stopped: no pid was saved, but the tag
/// its spawn was started with was, so whatever carries that tag is ended. Cancelled when anything
/// did, already finished when nothing does and every process that runs could be read. An agent
/// saved before each spawn had a tag of its own is left alone and stays unconfirmed, since its
/// bare id could be another agent's.
fn stop_unconfirmed(
    a: &Agent,
    grace: Duration,
    mut listed: impl FnMut() -> Option<Vec<tree::Proc>>,
    info: impl Fn(i32) -> Option<tree::Proc>,
) -> Result<(Outcome, bool), &'static str> {
    let Some(tag) = a.tag.as_deref() else {
        return Ok((Outcome::Unconfirmed, true));
    };
    // With no listing nothing would seem to carry the tag, and the agent would be recorded as
    // stopped while it runs.
    let mut procs = listed().ok_or(UNLISTED)?;
    // One end takes every process carrying the tag; another pass catches one that started
    // between the snapshot and the freeze. One that outlives its end isn't tried again.
    let mut tried = std::collections::BTreeSet::new();
    // What an end left running, untagged ones in the session included, which no later listing
    // by tag would see.
    let mut all_ended = true;
    loop {
        // No pid was saved to read again, so one the listing skipped could be the agent's.
        let all_read = tree::fill_in(&mut procs, &info);
        let Some(root) = tagged_root(&procs, tag).map(|p| p.pid) else {
            return match (tried.is_empty(), all_read) {
                (true, true) => Ok((Outcome::AlreadyFinished, true)),
                (true, false) => Err(UNREAD),
                (false, _) => Ok((Outcome::Cancelled, all_ended && all_read)),
            };
        };
        if !tried.insert(root) || tried.len() > 50 {
            return Ok((Outcome::Cancelled, false));
        }
        all_ended &= tree::end(root, Some(tag), grace);
        // Something was ended, so a listing that fails now can't say nothing of it is left.
        match listed() {
            Some(next) => procs = next,
            None => return Ok((Outcome::Cancelled, false)),
        }
    }
}
