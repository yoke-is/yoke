//! The tasks this node's agents took from the project server, each leased to this node
//! (relay/src/leases.ts), and what it still has to tell the server about them. Kept in
//! `work.json`: a request is saved with its id before it is first sent, so it goes again under
//! that id until the server answers, and a Stop is told apart from one of work never started.
//!
//! An agent is told it has a task only once a ping has renewed its lease. From then on its whole
//! process tree ends when a person stops the task, the server says another Mac has it, or no ping
//! renewed it for nine tenths of the lease: by the time the server lets another Mac take the
//! task, nothing here works on it, unless this Mac slept past the lease: then the tree ends as it
//! wakes. Nor when a tree can't be ended: the lease isn't renewed, so another Mac may take the
//! task while this node goes on trying. No other agent here hears yes until it has ended. Only the
//! lease and the task come from the server; what an agent may open or run stays what it was
//! started with.

use super::agents::{Agent, Life, Outcome};
use super::contract::{valid_id, IDS_KEPT_DAYS, STILL_RUNNING};
use super::done::State;
use super::log::now_secs;
use super::pairing::write_atomic;
use super::tree;
use super::Shared;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const WORK_FILE: &str = "work.json";
/// The lease when the server's `hello` names none: relay/src/leases.ts `LEASE_MINUTES`.
const LEASE_MS: u64 = 10 * 60_000;
/// The most leases a ping may name (relay/src/nodes.ts `HELD_MAX`): one naming more renews none.
const HELD_MAX: usize = 200;
/// How long a request goes unanswered before it is sent again on the same connection...
const UNANSWERED: Duration = Duration::from_secs(15);
/// ...and after the server said it couldn't take it now.
const NOT_NOW: Duration = Duration::from_secs(1);
/// ...and after it said it can't judge the person now, which it asks Clerk about each time.
const UNJUDGED: Duration = Duration::from_secs(30);
/// How often a held task is looked at: whether its agent must end.
const TICK: Duration = Duration::from_millis(100);
/// How long before an agent that didn't end is ended again.
const END_AGAIN: Duration = Duration::from_secs(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Take,
    Finish,
    Stopped,
}

/// A request the server hasn't answered.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Ask {
    id: String,
    kind: Kind,
    /// When it goes again; at once when none.
    #[serde(skip)]
    next: Option<Instant>,
}

impl Ask {
    fn new(kind: Kind) -> Ask {
        Ask {
            id: ulid::Ulid::new().to_string(),
            kind,
            next: None,
        }
    }
}

/// One take of a task by one agent.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Held {
    /// The project's room, as the server knows it. The agent goes by the app's own id for it.
    project: String,
    task: String,
    agent: String,
    name: String,
    at: u64,
    /// The lease's number, once the server gave it.
    #[serde(default)]
    fence: Option<u64>,
    /// Whether the agent was told it has the task, so it may be working on it.
    #[serde(default)]
    told: bool,
    /// The agent as the node knew it when it was told, so it can still be ended when the roster
    /// was lost.
    #[serde(default)]
    record: Option<Agent>,
    /// When the last ping that renewed the lease was sent, by [`clock`] under boot `boot`; 0 for none.
    #[serde(default)]
    renewed: u64,
    #[serde(default)]
    boot: Option<String>,
    #[serde(default)]
    lease: u64,
    /// The agent must end, or is being ended.
    #[serde(default)]
    end: bool,
    /// A Stop of it waits for its outcome.
    #[serde(default)]
    stop: bool,
    /// The server has it as done.
    #[serde(default)]
    finished: bool,
    /// It was stopped, given out again or taken back, so nothing more of it is this Mac's to send.
    #[serde(default)]
    lost: bool,
    /// How the agent's work on it ended.
    #[serde(default)]
    outcome: Option<Outcome>,
    #[serde(default)]
    ask: Option<Ask>,
    /// The server refused the take, so it never gave this agent the task.
    #[serde(default)]
    denied: bool,
    /// The log has the finish.
    #[serde(default)]
    noted: bool,
    /// The take was sent, so the server may have run it.
    #[serde(default)]
    sent: bool,
    /// Calls of the agent waiting to hear about it.
    #[serde(skip)]
    waiting: usize,
    /// Whether a ping on this connection named it since it was last asked about.
    #[serde(skip)]
    named: bool,
    /// What the agent is told instead of yes.
    #[serde(skip)]
    refused: Option<String>,
    /// The agent is being ended now, and when to try again after it didn't end.
    #[serde(skip)]
    ending: bool,
    #[serde(skip)]
    again: Option<Instant>,
    /// An earlier try found it running: it is this node that ended it.
    #[serde(skip)]
    caught: bool,
    /// The node stopped while its agent was to end, so whether it had ended by itself isn't known.
    #[serde(skip)]
    unsure: bool,
}

impl Held {
    fn over(&self) -> bool {
        self.finished || self.outcome.is_some()
    }

    fn asks(&self, kind: Kind) -> bool {
        self.ask.as_ref().is_some_and(|a| a.kind == kind)
    }

    /// The agent never hears that it has the task.
    fn refuse(&mut self, why: &str) {
        self.refused = Some(why.into());
        self.outcome.get_or_insert(Outcome::NotFound);
        if self.asks(Kind::Take) {
            self.ask = None;
        }
    }

    /// The task is no longer this Mac's, whether or not its agent has ended.
    fn taken_back(&mut self) {
        self.lost |= self.told && !self.finished;
    }

    /// The agent can no longer count on the task.
    fn lose(&mut self, why: &str) {
        if self.told {
            (self.end, self.lost) = (true, true);
        } else {
            self.refuse(why);
        }
    }

    /// Whether the lease may run out before the next ping renews it.
    fn runs_out(&self, now: u64) -> bool {
        // Under another boot, or one that can't be told, the clock says nothing of this lease.
        tree::boot_id().is_none()
            || self.boot.as_deref() != tree::boot_id()
            || now.saturating_sub(self.renewed) >= self.lease / 10 * 9
    }

    /// Whether its agent may have to end yet: it was told it has the task, and hasn't finished it
    /// with no Stop.
    fn may_end(&self) -> bool {
        self.told && self.outcome.is_none() && (self.end || !self.finished)
    }

    /// Whether its agent must end now, or is being ended.
    fn ending(&self) -> bool {
        self.told && self.end && self.outcome.is_none()
    }
}

/// A ping sent and not answered by every project it named.
struct Ping {
    n: u64,
    at: u64,
    held: Vec<String>,
}

/// What an agent's call for a task has come to.
#[derive(Debug, PartialEq)]
pub enum Answer {
    Waiting,
    Yes,
    No(String),
}

pub struct Work {
    dir: PathBuf,
    held: BTreeMap<String, Held>,
    pings: Vec<Ping>,
    n: u64,
    lease: u64,
    /// `work.json` once didn't read, and an agent from before then may still run: which of them
    /// holds what isn't known.
    unread: bool,
    /// The agents a person stopped. One may still run for a moment, or for longer when it couldn't be
    /// ended, and gets no task, even once everything is resumed. Not saved: a node that restarts
    /// before one has ended forgets it was stopped.
    stopping: HashSet<String>,
    pub(super) clock: fn() -> u64,
}

/// `work.json`.
#[derive(Default, Serialize, Deserialize)]
struct Saved<H> {
    unread: bool,
    held: H,
}

const GONE: &str = "The task went back to the board: this Mac no longer has it.";
const NO_ROOM: &str =
    "Yoke can't find this project on the project server now, so this agent doesn't have the task.";
const BEING_ENDED: &str = "This agent is being ended.";
const AGENT_STOPPED: &str = "This agent was stopped, so it gets no task.";
const WAS_STOPPED: &str =
    "The task was stopped. It stays stopped until a person allows it to start again.";

/// Milliseconds since this Mac started, asleep or awake. Nobody can set it, so a lease can't
/// outlast the server's count of it.
pub(crate) fn clock() -> u64 {
    #[cfg(target_os = "macos")]
    const SINCE_BOOT: libc::clockid_t = libc::CLOCK_MONOTONIC_RAW;
    #[cfg(not(target_os = "macos"))]
    const SINCE_BOOT: libc::clockid_t = libc::CLOCK_BOOTTIME;
    let mut t = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: the call writes one timespec, which `t` is.
    let r = unsafe { libc::clock_gettime(SINCE_BOOT, &mut t) };
    assert_eq!(r, 0, "no clock to time leases by");
    t.tv_sec as u64 * 1000 + t.tv_nsec as u64 / 1_000_000
}

/// The server's refusal, as the agent reads it.
fn refusal(body: &Value) -> String {
    match body["error"].as_str().unwrap_or_default() {
        "leased" => "Another agent has that task.".into(),
        "stopping" | "stopped" => WAS_STOPPED.into(),
        "stale_lease" => GONE.into(),
        "done" | "not_open" => "That task isn't open.".into(),
        "viewer" => "Your person can only view this project, so its agents take no tasks.".into(),
        code => format!("The project server refused it ({code})."),
    }
}

impl Work {
    pub fn open(dir: &Path) -> io::Result<Work> {
        let file = dir.join(WORK_FILE);
        let mut saved = Saved::<BTreeMap<String, Held>>::default();
        match std::fs::read(&file) {
            Ok(b) => match serde_json::from_slice(&b) {
                Ok(s) => saved = s,
                Err(e) => {
                    let aside = dir.join(format!("{WORK_FILE}.bad-{}", ulid::Ulid::new()));
                    std::fs::rename(&file, &aside)?;
                    eprintln!(
                        "yoked: {WORK_FILE} didn't read ({e}); kept as {}",
                        aside.display()
                    );
                    saved.unread = true;
                }
            },
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        for h in saved.held.values_mut() {
            h.unsure = h.end && h.outcome.is_none();
        }
        let mut w = Work {
            dir: dir.to_path_buf(),
            held: saved.held,
            pings: Vec::new(),
            n: 0,
            lease: LEASE_MS,
            unread: saved.unread,
            stopping: HashSet::new(),
            clock,
        };
        w.prune();
        w.save()?;
        Ok(w)
    }

    /// A person's Stop ends `agents` from now on.
    pub(super) fn stopping(&mut self, agents: impl IntoIterator<Item = String>) {
        self.stopping.extend(agents);
    }

    /// A Stop of `agent` couldn't end it, for `why`, so the roster still has it running: the task it
    /// has isn't renewed any more, and it is ended again until nothing of it runs.
    pub(super) fn keep_ending(&mut self, agent: &str, why: &str) {
        let mut any = false;
        for h in self.held.values_mut() {
            if h.agent == agent && h.may_end() {
                h.caught |= why == STILL_RUNNING;
                any |= !std::mem::replace(&mut h.end, true);
            }
        }
        if any {
            if let Err(e) = self.save() {
                eprintln!("yoked: couldn't save {WORK_FILE}: {e}");
            }
        }
    }

    /// [`Work::keep_ending`] every agent a Stop has named since the node started: none of them may
    /// work on a task any more.
    pub(super) fn keep_ending_stopped(&mut self, why: &str) {
        for agent in self.stopping.clone() {
            self.keep_ending(&agent, why);
        }
    }

    /// Forget what the server no longer asks about, and the takes it refused.
    fn prune(&mut self) {
        let cutoff = now_secs().saturating_sub(IDS_KEPT_DAYS * 86_400);
        (self.held).retain(|_, h| {
            let done = h.denied && h.waiting == 0;
            h.at >= cutoff && !done || h.may_end() || h.stop
        });
    }

    /// The agents that were told they have a task and may still have to be ended.
    pub fn agents(&self) -> Vec<Agent> {
        (self.held.values().filter(|h| h.may_end()))
            .filter_map(|h| h.record.clone())
            .collect()
    }

    fn save(&self) -> io::Result<()> {
        write_atomic(
            &self.dir,
            WORK_FILE,
            &serde_json::to_vec(&Saved {
                unread: self.unread,
                held: &self.held,
            })?,
        )
    }

    fn kept(&self) -> Result<(), String> {
        self.save()
            .map_err(|e| format!("This Mac's Yoke node couldn't save its work: {e}"))
    }

    /// `agent` asks for `task`: the take to [`Work::answer`] about. It is one it already asked for
    /// when it asks again, and an agent works on one task at a time.
    pub(super) fn take(
        &mut self,
        project: &str,
        agent: &str,
        name: &str,
        task: &str,
    ) -> Result<String, String> {
        if !valid_task(task) {
            return Err("take_task names the task's id".into());
        }
        if self.stopping.contains(agent) {
            return Err(AGENT_STOPPED.into());
        }
        if self.held.values().any(|h| h.agent == agent && h.ending()) {
            return Err(BEING_ENDED.into());
        }
        let current = |h: &Held| h.agent == agent && !h.over();
        let same = |h: &Held| h.task == task && h.project == project;
        if let Some(h) =
            (self.held.values()).find(|h| current(h) && !same(h) && (h.told || h.waiting > 0))
        {
            return Err(if h.told {
                format!("Finish {} first: an agent has one task at a time.", h.task)
            } else {
                format!("This agent is already asking for {}.", h.task)
            });
        }
        let counts = |h: &&Held| h.asks(Kind::Finish) || !h.over() && (h.told || h.waiting > 0);
        let full = self.held.values().filter(counts).count() >= HELD_MAX;
        const FULL: &str = "This Mac's agents have as many tasks as one Mac may.";
        // One it gave up waiting for stays, unnamed in pings, so a lease the server gave it after
        // all runs out there, or is used if it asks again before then. One from longer ago is no
        // use: the task may be open again, or another agent's.
        let lease_s = self.lease / 1000;
        if let Some((id, h)) = (self.held.iter_mut())
            .find(|(_, h)| current(h) && same(h))
            .filter(|(_, h)| h.told || h.waiting > 0 || now_secs().saturating_sub(h.at) < lease_s)
        {
            if full && !h.told && h.waiting == 0 {
                return Err(FULL.into());
            }
            if h.asks(Kind::Finish) {
                return Err(format!("{task} is already ending."));
            }
            if !h.told {
                // Heard of long ago, perhaps: a ping sent from now on says whether it still has it.
                (h.renewed, h.named) = (0, false);
            }
            // What a finish was refused for says nothing of having the task.
            h.refused = None;
            h.waiting += 1;
            return Ok(id.clone());
        }
        if full {
            return Err(FULL.into());
        }
        for h in self.held.values_mut().filter(|h| current(h) && same(h)) {
            h.refuse(GONE);
        }
        self.prune();
        let ask = Ask::new(Kind::Take);
        let id = ask.id.clone();
        self.held.insert(
            id.clone(),
            Held {
                project: project.into(),
                task: task.into(),
                agent: agent.into(),
                name: name.into(),
                at: now_secs(),
                fence: None,
                told: false,
                record: None,
                renewed: 0,
                boot: None,
                lease: self.lease,
                end: false,
                stop: false,
                finished: false,
                lost: false,
                outcome: None,
                ask: Some(ask),
                denied: false,
                noted: false,
                sent: false,
                waiting: 1,
                named: false,
                refused: None,
                ending: false,
                again: None,
                caught: false,
                unsure: false,
            },
        );
        if let Err(e) = self.kept() {
            self.held.remove(&id);
            return Err(e);
        }
        Ok(id)
    }

    /// `agent` says `task`, which it has, is done.
    pub(super) fn finish(&mut self, agent: &str, task: &str) -> Result<String, String> {
        let mine = |h: &Held| h.agent == agent && h.task == task && h.told && !h.end;
        let has = self.held.values().any(|h| mine(h) && !h.over());
        // Asked again once the server has it as done, it is told so.
        let Some((id, h)) = (self.held.iter_mut())
            .find(|(_, h)| mine(h) && if has { !h.over() } else { h.finished })
        else {
            let ending = |h: &&Held| h.agent == agent && h.task == task && h.ending();
            return Err(match self.held.values().find(ending) {
                Some(h) if h.finished => "The task is done, but this agent is being ended.".into(),
                Some(h) if h.stop => WAS_STOPPED.into(),
                Some(h) => h.refused.clone().unwrap_or_else(|| GONE.into()),
                None => "This agent doesn't have that task.".into(),
            });
        };
        let id = id.clone();
        h.refused = None;
        let new = h.ask.is_none() && !h.finished;
        if new {
            h.ask = Some(Ask::new(Kind::Finish));
        }
        h.waiting += 1;
        if let Err(e) = self.kept() {
            let h = self.held.get_mut(&id).expect("just found");
            h.waiting -= 1;
            if new {
                h.ask = None;
            }
            return Err(e);
        }
        Ok(id)
    }

    /// The take under which `agent` has `task`.
    pub(super) fn holding(&self, agent: &str, task: &str) -> Option<String> {
        (self.held.iter())
            .find(|(_, h)| h.agent == agent && h.task == task && h.told && !h.over())
            .map(|(id, _)| id.clone())
    }

    /// Whether the task of take `id` is still this Mac's under it, its agent ended or not: no other
    /// Mac may have it yet.
    pub(super) fn holds(&self, id: &str) -> bool {
        (self.held.get(id))
            .is_some_and(|h| h.told && !h.lost && !h.finished && !h.runs_out((self.clock)()))
    }

    pub(super) fn finished(&self, id: &str) -> bool {
        self.held.get(id).is_some_and(|h| h.finished)
    }

    /// The takes that are still this Mac's.
    pub(super) fn at_work(&self) -> Vec<super::backup::Working> {
        (self.held.iter())
            .filter(|(id, _)| self.holds(id))
            .filter_map(|(id, h)| {
                Some(super::backup::Working {
                    id: id.clone(),
                    project: h.project.clone(),
                    task: h.task.clone(),
                    agent: h.record.clone()?,
                    at: h.at,
                })
            })
            .collect()
    }

    /// Whether take `id` waits only for the agent that had the task before to end.
    pub(super) fn waits_for_end(&self, id: &str) -> bool {
        (self.held.get(id)).is_some_and(|h| !h.told && !h.over() && h.renewed > 0)
    }

    /// Whether finish `id` is still to be logged; from now on it isn't. Kept with the next save, so
    /// one asked about again after a restart may be logged twice.
    pub(super) fn note_finished(&mut self, id: &str) -> bool {
        (self.held.get_mut(id)).is_some_and(|h| !std::mem::replace(&mut h.noted, true))
    }

    /// What call `id` has come to. Yes to a take is saved before the agent hears it, so a Stop
    /// after a restart still finds who works on it.
    pub(super) fn answer(&mut self, id: &str, by: &Agent, finishing: bool) -> Answer {
        let now = (self.clock)();
        // Whoever here had the task before may still be ending.
        let before = self.held.get(id).is_some_and(|h| {
            let same = |o: &Held| o.project == h.project && o.task == h.task;
            (self.held.iter()).any(|(other, o)| other != id && same(o) && o.may_end())
        });
        let Some(h) = self.held.get_mut(id) else {
            return Answer::No(GONE.into());
        };
        if let Some(why) = &h.refused {
            return Answer::No(why.clone());
        }
        if finishing && h.finished {
            return Answer::Yes;
        }
        if h.end || h.over() {
            return Answer::No(GONE.into());
        }
        if finishing || h.renewed == 0 {
            return Answer::Waiting;
        }
        // The Mac may have slept since the ping was sent.
        if h.runs_out(now) {
            h.lose(GONE);
            return Answer::No(GONE.into());
        }
        if h.told {
            return Answer::Yes;
        }
        if before {
            return Answer::Waiting;
        }
        (h.told, h.record) = (true, Some(by.clone()));
        if let Err(e) = self.kept() {
            self.held.get_mut(id).expect("just found").told = false;
            return Answer::No(e);
        }
        Answer::Yes
    }

    pub(super) fn left(&mut self, id: &str) {
        if let Some(h) = self.held.get_mut(id) {
            h.waiting = h.waiting.saturating_sub(1);
        }
    }

    /// A new connection: what wasn't answered goes again on it.
    pub fn connected(&mut self, lease_ms: Option<u64>) {
        self.lease = lease_ms.filter(|ms| *ms > 0).unwrap_or(LEASE_MS);
        self.pings.clear();
        for h in self.held.values_mut() {
            h.named = false;
            if let Some(a) = &mut h.ask {
                a.next = None;
            }
        }
    }

    /// The requests to send now, saved. A take or a finish goes only in a project that is `live`,
    /// so its Stops were heard, and once each of those has been acted on; a take only while its
    /// agent waits for it.
    pub fn to_send(&mut self, live: &dyn Fn(&str) -> bool) -> io::Result<Vec<Value>> {
        let mut new = false;
        for h in self.held.values_mut() {
            if h.stop && h.outcome.is_some() && h.ask.is_none() {
                h.ask = Some(Ask::new(Kind::Stopped));
                new = true;
            }
        }
        if new {
            self.save()?;
        }
        let acting: Vec<String> = self
            .held
            .values()
            .filter(|h| h.stop && !h.over())
            .map(|h| h.project.clone())
            .collect();
        let now = Instant::now();
        let mut out = Vec::new();
        let mut first = false;
        for h in self.held.values_mut() {
            let ready = live(&h.project) && !acting.contains(&h.project);
            let waited_for = h.waiting > 0;
            let Some(a) = &mut h.ask else { continue };
            let go = match a.kind {
                Kind::Take => ready && waited_for,
                Kind::Finish => ready,
                Kind::Stopped => true,
            };
            if !go || a.next.is_some_and(|t| now < t) {
                continue;
            }
            a.next = Some(now + UNANSWERED);
            let mut m = json!({"type": a.kind, "project": h.project, "id": a.id, "task": h.task});
            match a.kind {
                Kind::Take => {
                    m["agent"] = h.name.clone().into();
                    first |= !std::mem::replace(&mut h.sent, true);
                }
                Kind::Finish => m["fence"] = h.fence.into(),
                Kind::Stopped => {
                    m["fence"] = h.fence.into();
                    m["outcome"] = json!(h.outcome);
                }
            }
            out.push(m);
        }
        if first {
            self.save()?;
        }
        Ok(out)
    }

    /// Whether an agent waits for a lease no ping has named yet, so one should go now.
    pub fn wants_ping(&self) -> bool {
        self.held
            .values()
            .any(|h| h.fence.is_some() && !h.told && h.waiting > 0 && !h.named && !h.over())
    }

    /// The next ping, naming each lease to renew. One whose agent no longer `runs` isn't: nobody
    /// here works on it, so the task goes back to the board. One being finished is, until the
    /// server has heard.
    pub fn ping(&mut self, runs: &dyn Fn(&str) -> bool) -> Value {
        let mut held = Vec::new();
        let mut ids = Vec::new();
        // The server answers by task alone, so an older lease of one would lose the newest too.
        let mut newest: BTreeMap<(String, String), Option<u64>> = BTreeMap::new();
        for h in self.held.values() {
            let n = newest.entry((h.project.clone(), h.task.clone()));
            let n = n.or_default();
            *n = (*n).max(h.fence);
        }
        for (id, h) in &mut self.held {
            if h.finished {
                continue;
            }
            if h.told && h.outcome.is_none() && !runs(&h.agent) {
                h.end = true;
            }
            let works = !h.over() && !h.end && (h.told || h.waiting > 0);
            let newest = newest[&(h.project.clone(), h.task.clone())] == h.fence;
            let named = newest && (works || h.asks(Kind::Finish)) && held.len() < HELD_MAX;
            if let (Some(fence), true) = (h.fence, named) {
                h.named = true;
                ids.push(id.clone());
                held.push(json!({"project": h.project, "task": h.task, "fence": fence}));
            }
        }
        if held.is_empty() {
            return json!({"type": "ping"});
        }
        self.n += 1;
        self.pings.push(Ping {
            n: self.n,
            at: (self.clock)(),
            held: ids,
        });
        // One this old was never answered.
        if self.pings.len() > 20 {
            self.pings.remove(0);
        }
        json!({"type": "ping", "id": self.n, "held": held})
    }

    /// The server's answer to a take, finish or stopped, or its refusal to read one.
    pub fn answered(&mut self, v: &Value) -> io::Result<()> {
        let Some(h) = self
            .held
            .values_mut()
            .find(|h| h.ask.as_ref().is_some_and(|a| v["id"] == a.id.as_str()))
        else {
            return Ok(());
        };
        let status = v["status"].as_u64().unwrap_or(400);
        let body = if v["type"] == "answer" { &v["body"] } else { v };
        if status >= 500 || status == 429 || body["error"] == "not_live" {
            let wait = if body["error"] == "unread" {
                UNJUDGED
            } else {
                NOT_NOW
            };
            h.ask.as_mut().expect("just found").next = Some(Instant::now() + wait);
            return Ok(());
        }
        let kind = h.ask.take().expect("just found").kind;
        match kind {
            Kind::Take => {
                let fence = body["fence"]
                    .as_u64()
                    .filter(|_| body["task"] == h.task.as_str());
                match fence {
                    Some(f) if status == 200 => {
                        // The lease starts about now, however long ago it was asked for.
                        (h.fence, h.at) = (Some(f), now_secs());
                        let (project, task) = (h.project.clone(), h.task.clone());
                        // The task was given out again, so whoever here had it before doesn't.
                        // One that said it finished hears from the answer to that.
                        for old in self.held.values_mut() {
                            let same = old.project == project && old.task == task;
                            let before = old.fence.is_some_and(|o| o < f);
                            if !same || !before || old.asks(Kind::Finish) {
                                continue;
                            }
                            old.taken_back();
                            if !old.over() {
                                old.lose(GONE);
                            }
                        }
                    }
                    _ => {
                        h.denied = true;
                        h.refuse(&refusal(body));
                    }
                }
            }
            Kind::Finish if status == 200 => {
                h.finished = true;
                h.stop = false;
                // A Stop came first: what the agent does now is after it.
                h.end |= body["stopped"] == true;
            }
            Kind::Finish => {
                h.refused = Some(refusal(body));
                if body["error"] == "stale_lease" {
                    (h.end, h.lost) = (true, true);
                }
                // Whatever it was refused for, the task was given out again and this one hasn't
                // finished it.
                let (project, task, fence) = (h.project.clone(), h.task.clone(), h.fence);
                let newer = |o: &Held| o.project == project && o.task == task && o.fence > fence;
                if self.held.values().any(newer) {
                    let same = |o: &&mut Held| o.project == project && o.task == task;
                    for old in self.held.values_mut().filter(same) {
                        if old.fence == fence {
                            (old.end, old.lost) = (true, true);
                        }
                    }
                }
            }
            // Heard, or no longer asked. If it still is, the server sends the Stop again.
            Kind::Stopped => h.stop = false,
        }
        self.save()
    }

    /// What the server says of this node's leases in `project`: first the Stops, then, when it
    /// answers a ping, which of those it named are renewed. Only that ping's own answer renews,
    /// from when it was sent: the same message comes unasked when something is stopped.
    pub fn leases(&mut self, project: &str, v: &Value) -> io::Result<()> {
        for s in v["stops"].as_array().into_iter().flatten() {
            if let (Some(task), Some(fence)) = (s["task"].as_str(), s["fence"].as_u64()) {
                self.stop(project, task, fence);
            }
        }
        if let Some(p) = self.pings.iter().find(|p| v["ping"] == p.n) {
            let lost = |task: &str| {
                let all = v["lost"].as_array();
                all.is_none_or(|l| l.iter().any(|t| t == task))
            };
            for id in &p.held {
                let Some(h) = self.held.get_mut(id).filter(|h| h.project == project) else {
                    continue;
                };
                if h.over() {
                    if lost(&h.task) {
                        h.taken_back();
                    }
                    continue;
                }
                if lost(&h.task) {
                    h.lose(GONE);
                } else if h.renewed <= p.at {
                    (h.renewed, h.lease) = (p.at, self.lease);
                    h.boot = tree::boot_id().map(str::to_string);
                }
            }
        }
        self.save()
    }

    fn stop(&mut self, project: &str, task: &str, fence: u64) {
        let same = |h: &Held| h.project == project && h.task == task;
        let id = self
            .held
            .iter()
            .find(|(_, h)| same(h) && h.fence == Some(fence))
            // A take whose answer never came: the server ran it, and the agent never heard.
            .or_else(|| {
                self.held
                    .iter()
                    .rev()
                    .find(|(_, h)| same(h) && h.fence.is_none() && h.sent && !h.denied)
            })
            .map(|(id, _)| id.clone());
        let Some(id) = id else {
            // Nothing here says who took it or whether they started.
            let id = ulid::Ulid::new().to_string();
            let none = json!({"project": project, "task": task, "agent": "", "name": "", "at": now_secs(),
                              "fence": fence, "stop": true, "outcome": Outcome::Unconfirmed});
            self.held
                .insert(id, serde_json::from_value(none).expect("a whole entry"));
            return;
        };
        let agent = self.held[&id].agent.clone();
        let moved_on = (self.held.values()).any(|h| h.agent == agent && h.told && !h.over());
        let h = self.held.get_mut(&id).expect("just found");
        if h.finished {
            // Finished before the Stop reached it; the agent ends all the same, unless what it
            // works on now is another task.
            h.end |= !moved_on;
            return;
        }
        h.fence = Some(fence);
        h.stop = true;
        h.lose(WAS_STOPPED);
    }

    /// The server gave this node's work back, in `project` or, with none, in all: its key was
    /// revoked, it was unpaired, or its person left.
    pub fn end_all(&mut self, project: Option<&str>) {
        let mut any = false;
        for h in self.held.values_mut() {
            if project.is_some_and(|p| p != h.project) {
                continue;
            }
            let was = h.lost;
            h.taken_back();
            any |= h.lost != was;
            if !h.over() && !h.end {
                h.lose(GONE);
                any = true;
            }
        }
        if any {
            if let Err(e) = self.save() {
                eprintln!("yoked: couldn't save {WORK_FILE}: {e}");
            }
        }
    }

    /// Refuse each take whose agent hasn't heard it has the task, in a project the node no longer
    /// `follows`, so none of them is sent.
    pub(super) fn unfollowed(&mut self, follows: &dyn Fn(&str) -> bool) {
        let mut any = false;
        for h in self.held.values_mut() {
            if !h.told && !h.over() && !follows(&h.project) {
                h.refuse(NO_ROOM);
                any = true;
            }
        }
        if any {
            if let Err(e) = self.save() {
                eprintln!("yoked: couldn't save {WORK_FILE}: {e}");
            }
        }
    }

    /// The agents to end now, each with its take, marked as being ended.
    pub(super) fn due_to_end(&mut self, runs: &dyn Fn(&str) -> bool) -> Vec<(String, String)> {
        let (now, at) = ((self.clock)(), Instant::now());
        let mut out = Vec::new();
        for (id, h) in &mut self.held {
            if !h.may_end() || h.ending || h.again.is_some_and(|t| at < t) {
                continue;
            }
            if h.end || h.runs_out(now) || !runs(&h.agent) {
                (h.end, h.ending) = (true, true);
                out.push((id.clone(), h.agent.clone()));
            }
        }
        if !out.is_empty() {
            // They end whether or not this could be saved.
            if let Err(e) = self.save() {
                eprintln!("yoked: couldn't save {WORK_FILE}: {e}");
            }
        }
        out
    }

    /// How ending take `id`'s agent went, as `agent.stop` says it. While any of it still runs
    /// the task has no outcome, so a Stop of it isn't answered.
    pub(super) fn ended(&mut self, id: &str, (state, text): (State, String)) -> Option<Value> {
        let h = self.held.get_mut(id)?;
        h.ending = false;
        if state != State::Done {
            h.caught |= text == STILL_RUNNING;
            h.again = Some(Instant::now() + END_AGAIN);
            return None;
        }
        let how = serde_json::from_value(text.into()).unwrap_or(Outcome::Unconfirmed);
        let how = match how {
            Outcome::AlreadyFinished if h.caught => Outcome::Cancelled,
            Outcome::AlreadyFinished if h.unsure => Outcome::Unconfirmed,
            // It was told it has the task, so there was an agent.
            Outcome::NotFound => Outcome::Unconfirmed,
            how => how,
        };
        h.outcome = Some(how);
        // As its other events name it.
        let project = h.record.as_ref().map_or(&h.project, |a| &a.project);
        let said = json!({"kind": "work.ended", "agent": h.agent, "name": h.name, "project": project,
                          "task": h.task, "outcome": how, "stopped": h.stop});
        if let Err(e) = self.save() {
            eprintln!("yoked: couldn't save {WORK_FILE}: {e}");
        }
        Some(said)
    }
}

/// A task id as the server takes it (relay/src/projectLog.ts `TASK_ID`).
fn valid_task(task: &str) -> bool {
    task.starts_with(|c: char| c.is_ascii_alphanumeric()) && valid_id(&task.replace('.', "_"))
}

/// End each agent whose task was stopped or lost, or whose lease ran out, for as long as the node
/// runs. Apart from the connection, so it goes on while the server can't be reached.
pub fn work_loop(shared: &Arc<Shared>, quit: &AtomicBool) {
    // Any agent from before may hold a task whose Stop could no longer be matched to it, also one in
    // a project that isn't followed any more. A Concierge takes none.
    let mut orphans = Vec::new();
    {
        let mut s = shared.lock();
        if s.work.unread {
            orphans = s.agents.running();
            orphans.retain(|a| a.role != super::agents::Role::Concierge);
        }
        for a in &orphans {
            let _ = s.record(
                json!({"kind": "work.unread", "agent": a.id, "name": a.name, "project": a.project}),
            );
        }
    }
    let mut left = orphans.len();
    let mut due: Vec<(Instant, String)> = (orphans.into_iter())
        .map(|a| (Instant::now(), a.id))
        .collect();
    let (tx, tried) = std::sync::mpsc::channel();
    while !quit.load(Ordering::SeqCst) {
        for (id, ended) in tried.try_iter() {
            if ended {
                left -= 1;
            } else {
                due.push((Instant::now() + END_AGAIN, id));
            }
        }
        let (now, later) = (due.into_iter()).partition(|(at, _)| *at <= Instant::now());
        due = later;
        let now: Vec<(Instant, String)> = now;
        for (_, id) in now {
            let (sh, tx) = (shared.clone(), tx.clone());
            // one-shot: one try at ending one agent.
            std::thread::spawn(move || {
                let ended = super::stop_agent(&sh, &id).0 == State::Done;
                let _ = tx.send((id, ended));
            });
        }
        if left == 0 {
            let mut s = shared.lock();
            if std::mem::take(&mut s.work.unread) {
                if let Err(e) = s.work.save() {
                    eprintln!("yoked: couldn't save {WORK_FILE}: {e}");
                    s.work.unread = true;
                }
            }
        }
        let ending = {
            let mut s = shared.lock();
            let s = &mut *s;
            let agents = &s.agents;
            s.work
                .due_to_end(&|a| agents.get(a).is_some_and(|a| a.life == Life::Running))
        };
        for (id, agent) in ending {
            let sh = shared.clone();
            // one-shot: ends one agent, so one slow to exit holds up no other's Stop.
            std::thread::spawn(move || {
                let how = super::stop_agent(&sh, &agent);
                let mut s = sh.lock();
                if let Some(said) = s.work.ended(&id, how) {
                    let _ = s.record(said);
                }
            });
        }
        super::retry_stops(shared);
        std::thread::sleep(TICK);
    }
}

/// How long an agent's call waits for the server before it is told to ask again.
const WAIT: Duration = Duration::from_secs(60);
const POLL: Duration = Duration::from_millis(50);

/// `take_task`: `by` works on `task` once this returns.
pub fn take(shared: &Shared, by: &super::Agent, task: &str) -> Result<(), String> {
    let id = {
        let mut s = shared.lock();
        if s.stopped() {
            return Err(super::server::STOPPED.into());
        }
        let Some(room) = s.follow.room(&by.project).map(str::to_string) else {
            return Err(NO_ROOM.into());
        };
        s.work.take(&room, &by.id, &by.name, task)?
    };
    let late = "The project server hasn't answered yet, so this agent doesn't have the task. Don't start on it; ask again.";
    wait(shared, by, &id, false, late)?;
    let _ = shared.lock().record(json!({"kind": "work.taken", "agent": by.id, "name": by.name, "project": by.project, "task": task}));
    Ok(())
}

/// What `by` is told of earlier work on `task`, which it just took.
pub fn earlier(shared: &Arc<Shared>, by: &super::Agent, task: &str) -> Value {
    let held = {
        let s = shared.lock();
        let id = s.work.holding(&by.id, task);
        id.and_then(|id| s.work.at_work().into_iter().find(|w| w.id == id))
    };
    held.map_or(Value::Null, |w| super::backup::begin(shared, by, &w))
}

/// `finish_task`: the server has `task` as done once this returns.
pub fn finish(shared: &Shared, by: &super::Agent, task: &str) -> Result<(), String> {
    let id = shared.lock().work.finish(&by.id, task)?;
    let late = "The project server hasn't answered yet. It will be told the task is done; ask again to hear whether it took that.";
    wait(shared, by, &id, true, late)?;
    let mut s = shared.lock();
    if s.work.note_finished(&id) {
        let _ = s.record(json!({"kind": "work.finished", "agent": by.id, "name": by.name, "project": by.project, "task": task}));
    }
    Ok(())
}

fn wait(
    shared: &Shared,
    by: &super::Agent,
    id: &str,
    finishing: bool,
    late: &str,
) -> Result<(), String> {
    let until = Instant::now() + WAIT;
    loop {
        let mut s = shared.lock();
        // Under one lock with the answer, so no yes comes after a Stop or the agent's end.
        let stopped = s.stopped();
        let agent = (s.agents.get(&by.id).cloned()).filter(|a| a.life == Life::Running);
        let said = match agent {
            _ if stopped => Answer::No(super::server::STOPPED.into()),
            None => Answer::No("This agent has ended.".into()),
            _ if !finishing && s.work.stopping.contains(&by.id) => Answer::No(AGENT_STOPPED.into()),
            Some(agent) => match s.work.answer(id, &agent, finishing) {
                Answer::Waiting if Instant::now() >= until => Answer::No(
                    if !finishing && s.work.waits_for_end(id) {
                        "The agent that had the task before is still ending on this Mac, so this one doesn't have it yet. Don't start on it; ask again."
                    } else {
                        late
                    }
                    .into(),
                ),
                said => said,
            },
        };
        if said != Answer::Waiting {
            s.work.left(id);
        }
        drop(s);
        match said {
            Answer::Waiting => std::thread::sleep(POLL),
            Answer::Yes => return Ok(()),
            Answer::No(why) => return Err(why),
        }
    }
}
