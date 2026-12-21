//! The tasks this node's agents took from the project server, each leased to this node
//! (relay/src/leases.ts), and what it still has to tell the server about them. Kept in
//! `work.json`: a request is saved with its id before it is first sent, so it goes again under
//! that id until the server answers, and a Stop is told apart from one of work never started.
//!
//! An agent is told it has a task only once a ping has renewed its lease. From then on its whole
//! process tree ends when a person stops the task, the server says another Mac has it, or no ping
//! renewed it for nine tenths of the lease: by the time the server lets another Mac take the
//! task, nothing here works on it. Only the lease and the task come from the server; what an agent
//! may open or run stays what it was started with.

use super::agents::{Life, Outcome};
use super::contract::{valid_id, IDS_KEPT_DAYS, STILL_RUNNING};
use super::done::State;
use super::log::now_secs;
use super::pairing::write_atomic;
use super::Shared;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

pub const WORK_FILE: &str = "work.json";
/// The lease when the server's `hello` names none: relay/src/leases.ts `LEASE_MINUTES`.
const LEASE_MS: u64 = 10 * 60_000;
/// The most leases a ping may name (relay/src/nodes.ts `HELD_MAX`): one naming more renews none.
const HELD_MAX: usize = 200;
/// How long a request goes unanswered before it is sent again on the same connection...
const UNANSWERED: Duration = Duration::from_secs(15);
/// ...and after the server said it couldn't take it now.
const NOT_NOW: Duration = Duration::from_secs(1);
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
    /// When the last ping that renewed the lease was sent, in ms since the epoch; 0 for none.
    #[serde(default)]
    renewed: u64,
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
    /// How the agent's work on it ended.
    #[serde(default)]
    outcome: Option<Outcome>,
    #[serde(default)]
    ask: Option<Ask>,
    /// As `renewed`, on a clock the person can't set but which halts while the Mac sleeps.
    #[serde(skip)]
    up: Option<Instant>,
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

    /// The agent can no longer count on the task.
    fn lose(&mut self, why: &str) {
        if self.told {
            self.end = true;
        } else {
            self.refuse(why);
        }
    }

    /// Whether the lease may run out before the next ping renews it. A wall clock set back or
    /// ahead counts as run out, and so does one that can't be told after a restart.
    fn runs_out(&self, now: u64) -> bool {
        let limit = self.lease / 10 * 9;
        now.abs_diff(self.renewed) >= limit
            || self
                .up
                .is_some_and(|t| t.elapsed() >= Duration::from_millis(limit))
    }
}

/// A ping sent and not answered by every project it named.
struct Ping {
    n: u64,
    at: u64,
    up: Instant,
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
    /// `work.json` didn't read, so which agent holds what isn't known.
    unread: bool,
}

const GONE: &str = "The task went back to the board: this Mac no longer has it.";
const WAS_STOPPED: &str =
    "The task was stopped. It stays stopped until a person allows it to start again.";

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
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
        let (mut held, mut unread) = (BTreeMap::<String, Held>::new(), false);
        match std::fs::read(&file) {
            Ok(b) => match serde_json::from_slice(&b) {
                Ok(h) => held = h,
                Err(e) => {
                    let aside = dir.join(format!("{WORK_FILE}.bad-{}", now_ms()));
                    std::fs::rename(&file, &aside)?;
                    eprintln!(
                        "yoked: {WORK_FILE} didn't read ({e}); kept as {}",
                        aside.display()
                    );
                    unread = true;
                }
            },
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        for h in held.values_mut() {
            h.unsure = h.end && h.outcome.is_none();
        }
        let cutoff = now_secs().saturating_sub(IDS_KEPT_DAYS * 86_400);
        held.retain(|_, h| h.at >= cutoff || h.told && !h.over() || h.stop);
        Ok(Work {
            dir: dir.to_path_buf(),
            held,
            pings: Vec::new(),
            n: 0,
            lease: LEASE_MS,
            unread,
        })
    }

    fn save(&self) -> io::Result<()> {
        write_atomic(&self.dir, WORK_FILE, &serde_json::to_vec(&self.held)?)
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
        let current = |h: &Held| h.agent == agent && !h.over();
        if let Some((id, h)) = self.held.iter_mut().find(|(_, h)| current(h)) {
            if h.task == task && h.project == project {
                if h.end || h.asks(Kind::Finish) {
                    return Err(format!("{task} is already ending."));
                }
                if !h.told {
                    // Heard of long ago, perhaps: a ping sent from now on says whether it still has it.
                    (h.renewed, h.up, h.named) = (0, None, false);
                }
                // What a finish was refused for says nothing of having the task.
                h.refused = None;
                h.waiting += 1;
                return Ok(id.clone());
            }
            if h.told {
                return Err(format!(
                    "Finish {} first: an agent has one task at a time.",
                    h.task
                ));
            }
            if h.waiting > 0 {
                return Err(format!("This agent is already asking for {}.", h.task));
            }
            // It was told it doesn't have that one. If the server gave it, no ping names it, so
            // it goes back to the board.
            h.refuse(GONE);
        }
        if self.held.values().filter(|h| !h.over()).count() >= HELD_MAX {
            return Err("This Mac's agents have as many tasks as one Mac may.".into());
        }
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
                renewed: 0,
                lease: self.lease,
                end: false,
                stop: false,
                finished: false,
                outcome: None,
                ask: Some(ask),
                up: None,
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
    fn finish(&mut self, agent: &str, task: &str) -> Result<String, String> {
        let Some((id, h)) = self
            .held
            .iter_mut()
            .find(|(_, h)| h.agent == agent && h.task == task && h.told && !h.over() && !h.end)
        else {
            return Err("This agent doesn't have that task.".into());
        };
        let id = id.clone();
        h.refused = None;
        let new = h.ask.is_none();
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

    /// What call `id` has come to. Yes to a take is saved before the agent hears it, so a Stop
    /// after a restart still finds who works on it.
    fn answer(&mut self, id: &str, finishing: bool) -> Answer {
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
        if h.told {
            return Answer::Yes;
        }
        h.told = true;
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

    /// The requests to send now, saved. A take goes only while its agent waits for it, in a
    /// project that is `live`, so its Stops were heard, and once each of those has been acted on.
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
        for h in self.held.values_mut() {
            let ready = h.waiting > 0 && live(&h.project) && !acting.contains(&h.project);
            let Some(a) = &mut h.ask else { continue };
            if a.next.is_some_and(|t| now < t) || a.kind == Kind::Take && !ready {
                continue;
            }
            a.next = Some(now + UNANSWERED);
            let mut m = json!({"type": a.kind, "project": h.project, "id": a.id, "task": h.task});
            match a.kind {
                Kind::Take => m["agent"] = h.name.clone().into(),
                Kind::Finish => m["fence"] = h.fence.into(),
                Kind::Stopped => {
                    m["fence"] = h.fence.into();
                    m["outcome"] = json!(h.outcome);
                }
            }
            out.push(m);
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
        for (id, h) in &mut self.held {
            if h.finished {
                continue;
            }
            if h.told && h.outcome.is_none() && !runs(&h.agent) {
                h.end = true;
            }
            let works = !h.over() && !h.end && (h.told || h.waiting > 0);
            if let (Some(fence), true) = (h.fence, works || h.asks(Kind::Finish)) {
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
            at: now_ms(),
            up: Instant::now(),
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
            h.ask.as_mut().expect("just found").next = Some(Instant::now() + NOT_NOW);
            return Ok(());
        }
        let kind = h.ask.take().expect("just found").kind;
        match kind {
            Kind::Take => {
                let fence = body["fence"]
                    .as_u64()
                    .filter(|_| body["task"] == h.task.as_str());
                match fence {
                    Some(f) if status == 200 => h.fence = Some(f),
                    _ => h.refuse(&refusal(body)),
                }
            }
            Kind::Finish if status == 200 => {
                h.finished = true;
                h.stop = false;
            }
            Kind::Finish => {
                h.refused = Some(refusal(body));
                h.end |= body["error"] == "stale_lease";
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
                    continue;
                }
                if lost(&h.task) {
                    h.lose(GONE);
                } else if h.renewed <= p.at {
                    (h.renewed, h.up, h.lease) = (p.at, Some(p.up), self.lease);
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
                    .find(|(_, h)| same(h) && h.fence.is_none())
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
        let h = self.held.get_mut(&id).expect("just found");
        if h.finished {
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
            if !h.over() && !h.end && project.is_none_or(|p| p == h.project) {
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

    /// The agents to end now, each with its take, marked as being ended.
    fn due_to_end(&mut self, runs: &dyn Fn(&str) -> bool) -> Vec<(String, String)> {
        let (now, at) = (now_ms(), Instant::now());
        let mut out = Vec::new();
        for (id, h) in &mut self.held {
            if !h.told || h.over() || h.ending || h.again.is_some_and(|t| at < t) {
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
    fn ended(&mut self, id: &str, (state, text): (State, String)) -> Option<Value> {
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
            how => how,
        };
        h.outcome = Some(how);
        let said = json!({"kind": "work.ended", "agent": h.agent, "name": h.name, "project": h.project,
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
    // Any agent from before in a project that can be on the server may hold a task whose Stop could
    // no longer be matched to it.
    let unread = std::mem::take(&mut shared.lock().work.unread);
    let mut orphans: Vec<String> = if unread {
        let mut s = shared.lock();
        let mut found = s.agents.running();
        found.retain(|a| super::uplink::valid_project(&a.project));
        for a in &found {
            let _ = s.record(
                json!({"kind": "work.unread", "agent": a.id, "name": a.name, "project": a.project}),
            );
        }
        found.into_iter().map(|a| a.id).collect()
    } else {
        Vec::new()
    };
    while !quit.load(Ordering::SeqCst) {
        orphans.retain(|a| super::stop_agent(shared, a).0 != State::Done);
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
        if !s.follow.projects.contains_key(&by.project) {
            return Err("This project's tasks aren't on the project server.".into());
        }
        s.work.take(&by.project, &by.id, &by.name, task)?
    };
    let late = "The project server hasn't answered yet, so this agent doesn't have the task. Don't start on it; ask again.";
    wait(shared, by, &id, false, late)?;
    let _ = shared.lock().record(json!({"kind": "work.taken", "agent": by.id, "name": by.name, "project": by.project, "task": task}));
    Ok(())
}

/// `finish_task`: the server has `task` as done once this returns.
pub fn finish(shared: &Shared, by: &super::Agent, task: &str) -> Result<(), String> {
    let id = shared.lock().work.finish(&by.id, task)?;
    let late = "The project server hasn't answered yet. It will be told the task is done; there's no need to ask again.";
    wait(shared, by, &id, true, late)?;
    let _ = shared.lock().record(json!({"kind": "work.finished", "agent": by.id, "name": by.name, "project": by.project, "task": task}));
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
        let runs = s
            .agents
            .get(&by.id)
            .is_some_and(|a| a.life == Life::Running);
        let said = if stopped {
            Answer::No(super::server::STOPPED.into())
        } else if !runs {
            Answer::No("This agent has ended.".into())
        } else {
            match s.work.answer(id, finishing) {
                Answer::Waiting if Instant::now() >= until => Answer::No(late.into()),
                said => said,
            }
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
