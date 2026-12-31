//! What `yoked` does with a request, whichever connection it came on: the local socket and
//! `yoked call` both hand requests here, so the two give the same answer.

use super::agents::{Agents, AGAIN};
use super::contract::{self, Attach, Attached, Connect, Connected, Message};
use super::done::{Done, Entry, State};
use super::key::NodeKey;
use super::kitchen::Kitchen;
use super::log::{now_secs, Log};
use super::watch;
use crate::risk::Autonomy;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::mpsc::Sender;
use std::time::{Duration, Instant, SystemTime};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
/// Requests that change something: each runs once by id.
const EFFECTS: &[&str] = &[
    "stop",
    "resume",
    "agent.start",
    "agent.message",
    "agent.stop",
    "agent.autonomy",
    "node.pair",
    "node.paired",
    "node.unpaired",
];
/// Everything else this node takes.
const OTHERS: &[&str] = &[
    "connect",
    "attach",
    "ack",
    "node.status",
    "node.replace",
    "agent.list",
    "agent.answer",
    "node.follow",
];
/// What a stopped node still takes.
const WHILE_STOPPED: &[&str] = &[
    "stop",
    "resume",
    "connect",
    "attach",
    "ack",
    "node.status",
    "node.replace",
    "agent.stop",
    "agent.list",
    "agent.answer",
    "node.unpaired",
    "node.follow",
];
/// What the node says while the login Keychain is locked: it waits, never asking.
pub const LOCKED: &str =
    "This Mac's login Keychain is locked. Yoke's node waits until you unlock it.";

/// What stopped a start under way.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Halt {
    /// `agent.stop` for it alone.
    One,
    /// A Stop of everything.
    All,
}

/// Where the node's key is.
pub enum KeyState {
    Waiting,
    Locked,
    Ready(std::sync::Arc<NodeKey>),
    Failed(String),
}

impl KeyState {
    fn name(&self) -> &'static str {
        match self {
            KeyState::Waiting => "waiting",
            KeyState::Locked => "locked",
            KeyState::Ready(_) => "ready",
            KeyState::Failed(_) => "failed",
        }
    }
}

pub const STOPPED: &str = "Everything is stopped on this Mac. Resume to send again.";
pub const REPLACING: &str =
    "Yoke is being updated on this Mac, so the agent wasn't started. Try again in a minute.";

pub struct Server {
    yoke: PathBuf,
    dir: PathBuf,
    log: Log,
    done: Done,
    stopped: bool,
    /// How many Stops this node took: a start that sees another since it was asked for is off.
    pub(super) stops: u64,
    /// Files already in the log and not yet settled.
    seen: HashSet<String>,
    /// Whether the last scan left a file for later because it was still being written.
    unsettled: bool,
    acked: u64,
    started: Instant,
    status: Option<Value>,
    kitchen_version: Option<String>,
    key: Option<String>,
    /// The node's own key, once the Keychain gave it.
    pub node_key: KeyState,
    /// The connection to the project server, as `node.status` shows it.
    pub uplink: Value,
    /// Set when the followed projects changed: the connection attaches and detaches.
    pub refollow: bool,
    /// The projects the node follows, each with the last event number it saved. Read and
    /// written only under this lock, by `node.follow` and the connection.
    pub follow: super::uplink::Follow,
    /// Set once the app has said what to follow since the node started, and cleared by any
    /// `node.follow` that fails. Until then no output goes: the list the node has may name a project
    /// the app removed meanwhile.
    follow_told: bool,
    /// While the connection is up: its pairing, and the followed projects the server said it has.
    pub live: Option<(super::pairing::Paired, std::collections::BTreeSet<String>)>,
    /// The server and account the person last confirmed pairing for, until `node.paired`.
    pub pending_pair: Option<super::pairing::Pending>,
    /// The levels the person confirmed starting agents at.
    pub confirmed: super::confirm::Levels,
    /// Connections that sent a request id again while it ran: each gets its final response.
    waiting: HashMap<String, Vec<Sender<Message>>>,
    /// The starts under way, each with the Stop that came since it was asked for, if any: Resume
    /// doesn't bring those back.
    starting: HashMap<String, Option<Halt>>,
    /// The ended agents a message is waking, each with the request that does.
    waking: HashMap<String, String>,
    /// What each run was last told, until its runtime says it began a turn on it: a lower that ends
    /// the run before that sends it again.
    pub(super) untaken: HashMap<String, String>,
    /// The starts each Concierge asked for over stdio, by the id of its first run: a lower can
    /// start it again.
    pub(super) called: HashMap<String, super::agents::Calls>,
    /// The agents stopped while they started that the node is still ending: a message doesn't take
    /// the place of one, since ending it needs its record.
    pub(super) ending: HashSet<String>,
    /// While a newer node is being installed in this one's place: until when starts are refused.
    pub(super) replacing: Option<Instant>,
    /// The agents this node started.
    pub agents: Agents,
    /// The tasks they took from the project server.
    pub work: super::work::Work,
}

/// What a request needs.
#[derive(Debug, PartialEq)]
pub enum Step {
    /// This response, now.
    Reply(Message),
    /// This response, then `unsettled` (on a full reattach), then the events after `from`,
    /// then every new one.
    Attach {
        response: Message,
        unsettled: Vec<Message>,
        from: u64,
    },
    /// A request with an effect, taken and saved as running: run it without the server held,
    /// then [`Server::finish`] it.
    Run {
        id: String,
        method: String,
        params: Map<String, Value>,
    },
    /// A request id sent again while it still runs: [`Server::wait`] for its final response.
    Wait { id: String },
}

/// How long a file must go unchanged before it is read: its writer may not be done sooner.
pub const SETTLE: Duration = Duration::from_millis(250);

/// Whether `path` changed within [`SETTLE`]. A change time ahead of the clock counts as done,
/// so a clock set back can't hold a file forever.
fn still_written(path: &Path) -> bool {
    let Ok(changed) = fs::metadata(path).and_then(|m| m.modified()) else {
        return false;
    };
    SystemTime::now()
        .duration_since(changed)
        .is_ok_and(|age| age < SETTLE)
}

fn response(e: &Entry) -> Message {
    let mut body = Map::new();
    body.insert("state".into(), json!(e.state));
    let ok = matches!(e.state, State::Done | State::Running);
    if let Some(a) = &e.answer {
        body.insert(
            (if ok { "result" } else { "error" }).into(),
            a.clone().into(),
        );
    }
    Message::Response {
        id: e.id.clone(),
        ok,
        body,
    }
}

impl Server {
    /// `yoke` is `~/.yoke`; `yoked`'s own files go in `yoke/yoked/`.
    pub fn open(yoke: &Path, kitchen_version: Option<String>) -> io::Result<Server> {
        let dir = yoke.join("yoked");
        fs::create_dir_all(&dir)?;
        let follow = super::uplink::Follow::read(&dir);
        let log = Log::open(&dir.join("log"))?;
        log.rotate(now_secs() / 86_400)?;
        let done = Done::open(&dir.join("done.jsonl"))?;
        let stopped = dir.join("stopped.json").exists();
        let mut agents = Agents::open(&dir)?;
        let work = super::work::Work::open(&dir)?;
        agents.restore(work.agents())?;
        let mut s = Server {
            yoke: yoke.to_path_buf(),
            dir,
            log,
            done,
            stopped,
            stops: 0,
            seen: HashSet::new(),
            unsettled: false,
            acked: 0,
            started: Instant::now(),
            status: None,
            kitchen_version,
            key: None,
            node_key: KeyState::Waiting,
            uplink: json!({"state": "unpaired"}),
            live: None,
            follow_told: false,
            refollow: false,
            follow,
            pending_pair: None,
            confirmed: Default::default(),
            waiting: HashMap::new(),
            starting: HashMap::new(),
            waking: HashMap::new(),
            untaken: HashMap::new(),
            called: HashMap::new(),
            ending: HashSet::new(),
            replacing: None,
            agents,
            work,
        };
        let present: HashSet<String> = watch::scan(yoke)?.iter().map(|f| f.key()).collect();
        for (_, ev) in s.log.since(0)? {
            let k = event_key(&ev);
            if present.contains(&k) {
                s.seen.insert(k);
            }
        }
        Ok(s)
    }

    /// `~/.yoke`, whose files it watches.
    pub fn yoke(&self) -> &Path {
        &self.yoke
    }

    /// The node's public key, shown to each client that connects.
    pub fn set_key(&mut self, key: String) {
        self.key = Some(key);
    }

    /// Add `event` to the log, for every attached client.
    pub fn record(&mut self, event: Value) -> io::Result<u64> {
        self.log.append(event)
    }

    pub fn last(&self) -> u64 {
        self.log.last()
    }

    pub fn stopped(&self) -> bool {
        self.stopped
    }

    /// Whether everything was stopped since start `id` was asked for, resumed or not.
    pub fn start_stopped(&self, id: &str) -> bool {
        self.stopped || self.starting.get(id) == Some(&Some(Halt::All))
    }

    /// Whether the start or message `id` is still under way.
    pub fn is_starting(&self, id: &str) -> bool {
        self.starting.contains_key(id)
    }

    /// Take a start of the node's own in place of agent `from`, before `from` is ended: from here
    /// on no message starts it too, and a Stop of it stops this. Gives this start's id.
    pub(super) fn begin_again(&mut self, from: &str) -> String {
        let id = format!("{AGAIN}{}", &ulid::Ulid::new().to_string()[10..]);
        self.starting.insert(id.clone(), None);
        self.waking.insert(from.into(), id.clone());
        id
    }

    /// Run `id` has the conversation of the agent it takes the place of.
    pub(super) fn went_on(&mut self, id: &str) {
        self.waking.retain(|_, by| by != id);
    }

    /// Whether run `id` still waits for that conversation.
    pub(super) fn waits(&self, id: &str) -> bool {
        self.waking.values().any(|by| by == id)
    }

    /// Whether a lower is ending agent `id`, or has, to start it again.
    pub(super) fn starts_again(&self, id: &str) -> bool {
        (self.waking.get(id)).is_some_and(|by| by.starts_with(AGAIN))
    }

    /// Run `id` was spawned, or won't be: a further lower brings it down itself from here on.
    pub(super) fn spawned(&mut self, id: &str) {
        self.starting.remove(id);
    }

    /// Start `id` is over, however it ended.
    pub(super) fn started(&mut self, id: &str) {
        self.spawned(id);
        self.went_on(id);
    }

    /// Whether run `agent` said its turn ended.
    pub(super) fn turn_ended(&self, agent: &str) -> bool {
        let ended = |e: &Value| e["kind"] == "agent.turn" && e["agent"] == agent;
        (self.log.since(0)).is_ok_and(|log| log.iter().any(|(_, e)| ended(e)))
    }

    /// Stop start `id` alone, before its agent is saved. Whether it was under way.
    pub fn cancel_start(&mut self, id: &str) -> bool {
        match self.starting.get_mut(id) {
            Some(halt) => {
                halt.get_or_insert(Halt::One);
                true
            }
            None => false,
        }
    }

    /// Whether start `id` alone was stopped, by [`Server::cancel_start`].
    pub fn start_cancelled(&self, id: &str) -> bool {
        self.starting.get(id) == Some(&Some(Halt::One))
    }

    /// Log every new reply and outbox file; how many there were. Old log days and request ids
    /// go first, so a node that runs for weeks keeps 7 days of log and 14 of ids. A file
    /// changed in the last [`SETTLE`] may still be being written, so it waits for a later scan.
    pub fn scan(&mut self) -> io::Result<usize> {
        self.log.rotate(now_secs() / 86_400)?;
        self.done.prune(now_secs())?;
        self.unsettled = false;
        let mut n = 0;
        for f in watch::scan(&self.yoke)? {
            let k = f.key();
            if self.seen.contains(&k) {
                continue;
            }
            if still_written(&f.path) {
                self.unsettled = true;
                continue;
            }
            let Ok(bytes) = fs::read(&f.path) else {
                continue;
            };
            self.log.append(json!({
                "kind": f.kind,
                "project": f.project,
                "file": f.name,
                "text": String::from_utf8_lossy(&bytes),
            }))?;
            self.seen.insert(k);
            n += 1;
        }
        Ok(n)
    }

    /// Whether the last scan left a file that was still being written, so another should
    /// follow soon rather than wait for the next change in the folders.
    pub fn unsettled(&self) -> bool {
        self.unsettled
    }

    /// Events after `cursor`, oldest first.
    pub fn events_after(&self, cursor: u64) -> io::Result<Vec<Message>> {
        Ok(self
            .log
            .since(cursor)?
            .into_iter()
            .map(|(seq, ev)| Message::Event {
                seq,
                body: match ev {
                    Value::Object(m) => m,
                    _ => Map::new(),
                },
            })
            .collect())
    }

    /// The latest status read, kept in memory only and served by `node.status`.
    pub fn set_status(&mut self, s: Value) {
        self.status = Some(s);
    }

    fn status_body(&self) -> Value {
        json!({
            "kitchens": self.status.clone().unwrap_or(Value::Null),
            "stopped": self.stopped,
            "key": self.node_key.name(),
            "server": self.uplink,
            "paired": self.signer().ok().and_then(|k| super::pairing::Paired::read(&self.dir, &k)).map(|p| json!({"server": p.server, "node": p.node, "user": p.user})),
        })
    }

    /// The node's own folder.
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The room `agent`'s output goes to in the pairing `to`, and from where in it: only while the
    /// server has said, on this pairing's connection, that it has that project, never while
    /// everything is stopped, and never before the app has said what to follow since the node
    /// started.
    pub fn sends(
        &self,
        to: &super::pairing::Paired,
        agent: &super::agents::Agent,
    ) -> Option<(String, u64)> {
        if self.stopped || !self.follow_told {
            return None;
        }
        let (room, from) = self.follow.output(to, agent)?;
        let (paired, live) = self.live.as_ref()?;
        (paired == to && live.contains(room)).then(|| (room.to_string(), from))
    }

    /// The node's key to sign with, or why there is none yet.
    pub fn signer(&self) -> Result<std::sync::Arc<NodeKey>, String> {
        match &self.node_key {
            KeyState::Ready(k) => Ok(k.clone()),
            KeyState::Waiting => Err("This Mac's Yoke node is still reading its key.".into()),
            KeyState::Locked => Err(LOCKED.into()),
            KeyState::Failed(e) => Err(format!("This Mac's Yoke node has no key: {e}")),
        }
    }

    fn methods() -> Vec<String> {
        EFFECTS
            .iter()
            .chain(OTHERS)
            .chain(super::front::METHODS)
            .map(|m| m.to_string())
            .collect()
    }

    /// `connect`: the newest version both sides speak, or why there is none.
    pub fn connect(&self, id: &str, params: &Map<String, Value>) -> (Message, Option<u64>) {
        let ours = [contract::PROTOCOL_MIN, contract::PROTOCOL_MAX];
        let Ok(c) = serde_json::from_value::<Connect>(Value::Object(params.clone())) else {
            return (
                Message::error(id, "connect sends versions: [oldest, newest]"),
                None,
            );
        };
        match contract::negotiate(ours, c.versions) {
            None => {
                let mut m = Message::error(id, &no_common_version(ours, c.versions));
                if let Message::Response { body, .. } = &mut m {
                    body.insert("versions".into(), json!(ours));
                }
                (m, None)
            }
            Some(v) => {
                let c = Connected {
                    version: v,
                    versions: ours,
                    node: VERSION.into(),
                    mac: mac_name(),
                    methods: Self::methods(),
                    key: self.key.clone(),
                };
                (
                    Message::ok(id, serde_json::to_value(c).expect("serializable")),
                    Some(v),
                )
            }
        }
    }

    /// `attach`: replay from `since` when every event after it is still held, in this log and
    /// at most [`contract::MAX_REPLAY`] of them; otherwise the client reads the state afresh.
    fn attach(&self, id: &str, a: Attach) -> io::Result<Step> {
        let (oldest, last) = (self.log.oldest()?, self.log.last());
        let other_log = a.log.as_deref().is_some_and(|l| l != self.log.id());
        let full = other_log
            || a.since > last
            || a.since + 1 < oldest
            || last - a.since > contract::MAX_REPLAY;
        let r = Attached {
            log: self.log.id().into(),
            oldest,
            last,
            full,
            stopped: self.stopped,
        };
        // A full reattach still gets the reply and outbox events not yet settled, so an ack
        // through `last` can't file a reply the client never saw.
        let unsettled = if full {
            self.events_after(0)?
                .into_iter()
                .filter(|m| match m {
                    Message::Event { body, .. } => {
                        self.seen.contains(&event_key(&Value::Object(body.clone())))
                    }
                    _ => false,
                })
                .collect()
        } else {
            Vec::new()
        };
        Ok(Step::Attach {
            response: Message::ok(id, serde_json::to_value(r).expect("serializable")),
            unsettled,
            from: if full { last } else { a.since },
        })
    }

    /// Stopped while `stopped.json` exists: Stop writes it, Resume deletes it.
    fn set_stopped(&mut self, on: bool) -> io::Result<()> {
        let file = self.dir.join("stopped.json");
        if on {
            let tmp = self.dir.join("stopped.json.tmp");
            fs::write(&tmp, json!({"stopped": true, "at": now_secs()}).to_string())?;
            fs::File::open(&tmp)?.sync_all()?;
            fs::rename(tmp, file)?;
        } else if let Err(e) = fs::remove_file(file) {
            if e.kind() != io::ErrorKind::NotFound {
                return Err(e);
            }
        }
        fs::File::open(&self.dir)?.sync_all()?;
        self.stopped = on;
        Ok(())
    }

    /// Settle every reply and outbox file through `through`, as the app's acks do.
    fn ack(&mut self, through: u64) -> io::Result<()> {
        // An ack can't reach past what was sent, so a future event is never settled unseen.
        let through = through.min(self.log.last());
        if through <= self.acked {
            return Ok(());
        }
        for (seq, ev) in self.log.since(self.acked)? {
            if seq > through {
                break;
            }
            let (kind, project, file) = (
                ev["kind"].as_str().unwrap_or(""),
                ev["project"].as_str(),
                ev["file"].as_str().unwrap_or(""),
            );
            watch::settle(&self.yoke, kind, project, file)?;
            self.seen.remove(&event_key(&ev));
        }
        self.acked = through;
        Ok(())
    }

    /// A request from a connected client. `connect` is the connection's own business.
    pub fn handle(
        &mut self,
        id: &str,
        method: &str,
        params: &Map<String, Value>,
    ) -> io::Result<Step> {
        let reply = |m| Ok(Step::Reply(m));
        // A seen id gets what it got, stopped or not: resending never runs it twice.
        if EFFECTS.contains(&method) {
            if let Some(e) = self.done.get(id) {
                if e.state == State::Running {
                    return Ok(Step::Wait { id: id.into() });
                }
                return reply(response(e));
            }
        }
        if self.stopped && !WHILE_STOPPED.contains(&method) {
            return reply(Message::error(id, STOPPED));
        }
        if matches!(method, "agent.start" | "agent.message")
            && self.replacing.is_some_and(|until| Instant::now() < until)
        {
            let mut m = Message::error(id, REPLACING);
            if let Message::Response { body, .. } = &mut m {
                body.insert("retry".into(), true.into());
            }
            return reply(m);
        }
        match method {
            "attach" => match serde_json::from_value(Value::Object(params.clone())) {
                Ok(a) => self.attach(id, a),
                Err(_) => reply(Message::error(id, "attach sends since: <event number>")),
            },
            "ack" => {
                self.ack(params.get("through").and_then(Value::as_u64).unwrap_or(0))?;
                reply(Message::ok(id, json!({})))
            }
            "node.status" => {
                let mut b = self.status_body();
                b["node"] = VERSION.into();
                b["kitchen"] = json!(self.kitchen_version);
                b["uptime"] = self.started.elapsed().as_secs().into();
                // A node before this asked nobody, so the app sends that one no start that must ask.
                b["confirms_starts"] = true.into();
                b["development"] = super::confirm::DEVELOPMENT.into();
                reply(Message::ok(id, b))
            }
            // The app gave up on the install it asked for: starts are taken again at once.
            "node.replace" if params.get("cancel") == Some(&Value::Bool(true)) => {
                self.replacing = None;
                reply(Message::ok(id, json!({"replacing": false})))
            }
            // Decided with the server held, so no start can come between this and the refusals.
            "node.replace" => {
                let idle = !self.done.any_running() && self.agents.idle();
                self.replacing = idle.then(|| Instant::now() + contract::REPLACING_FOR);
                reply(Message::ok(id, json!({"replacing": idle})))
            }
            "agent.list" => reply(Message::ok(id, json!({"agents": self.agents.list()}))),
            "agent.answer" => {
                let agent = params.get("agent").and_then(Value::as_str).unwrap_or("");
                reply(Message::ok(id, self.answer_of(agent)?))
            }
            "node.follow" => {
                let projects: Option<Vec<String>> = params
                    .get("projects")
                    .and_then(|v| serde_json::from_value(v.clone()).ok());
                let Some(projects) = projects else {
                    self.follow_told = false;
                    return reply(Message::error(id, "node.follow sends projects: [room ids]"));
                };
                let ids = match params.get("project_ids") {
                    None => Default::default(),
                    Some(v) => match serde_json::from_value(v.clone()) {
                        Ok(ids) => ids,
                        Err(_) => {
                            let e =
                                "node.follow sends project_ids: {room id: the app's project id}";
                            self.follow_told = false;
                            return reply(Message::error(id, e));
                        }
                    },
                };
                // Only compared: output goes only in a pairing the node's key signed.
                let to = super::pairing::Paired::unverified(&self.dir);
                let agents = self.agents.list();
                let agents: Vec<_> = (agents.iter())
                    .map(|a| {
                        let out = fs::metadata(self.agents.output(&a.id));
                        (a, out.map_or(0, |m| m.len()))
                    })
                    .collect();
                match self.follow.set(&self.dir, &projects, &ids, to, &agents) {
                    Ok(()) => {
                        let followed = &self.follow.projects;
                        self.work.unfollowed(&|p| followed.contains_key(p));
                        self.refollow = true;
                        self.follow_told = true;
                        reply(Message::ok(id, json!({"projects": self.follow.projects})))
                    }
                    Err(e) => {
                        // What it follows may have changed: no output goes until a follow saves.
                        self.follow_told = false;
                        reply(Message::error(id, &e))
                    }
                }
            }
            "stop" | "resume" | "agent.start" | "agent.message" | "agent.stop"
            | "agent.autonomy" | "node.pair" | "node.paired" | "node.unpaired" => {
                let mut params = params.clone();
                if method == "agent.message" {
                    match self.may_wake(id, &params) {
                        Ok(agent) => params.insert("agent".into(), agent.into()),
                        Err(m) => return reply(m),
                    };
                }
                if method == "agent.start" {
                    let start = serde_json::from_value::<super::agents::Start>(Value::Object(
                        params.clone(),
                    ))
                    .map_err(|_| "agent.start sends name, project, folder and prompt".to_string())
                    .and_then(|s| {
                        s.check()?;
                        // Not in `check`, which an agent already running under it wakes through.
                        crate::preamble::refuse_help(&s.name).map_err(|e| e.to_string())
                    });
                    if let Err(e) = start {
                        return reply(Message::error(id, &e));
                    }
                    // Its request is forgotten after IDS_KEPT_DAYS, but the agent can outlive it:
                    // starting again under its id would take over its record, and Stop couldn't
                    // find it any more.
                    if self.agents.may_still_run(id) {
                        return reply(Message::error(
                            id,
                            "An agent with this id may still be running. Start it under another id.",
                        ));
                    }
                }
                if method == "agent.stop" && !params.get("agent").is_some_and(Value::is_string) {
                    return reply(Message::error(id, "agent.stop names the agent"));
                }
                if method == "agent.autonomy"
                    && (!params.get("agent").is_some_and(Value::is_string)
                        || params
                            .get("autonomy")
                            .and_then(|a| serde_json::from_value::<Autonomy>(a.clone()).ok())
                            .is_none())
                {
                    return reply(Message::error(
                        id,
                        "agent.autonomy names the agent and its autonomy level",
                    ));
                }
                // First, so what a Stop names counts as stopped even when nothing can be saved, and
                // under the lock that takes it, so no Resume comes between.
                if method == "stop" {
                    self.stops += 1;
                    self.starting
                        .values_mut()
                        .for_each(|halt| *halt = Some(Halt::All));
                    let live: Vec<String> =
                        self.agents.live().iter().map(|a| a.id.clone()).collect();
                    self.work.stopping(live);
                } else if method == "agent.stop" {
                    // A message may have started it again since the caller read its id.
                    let named = params["agent"].as_str().unwrap_or_default();
                    let agent = self.agents.now(named).unwrap_or(named).to_string();
                    // One a message is about to wake isn't running yet: its start sees this.
                    let waking = self.waking.get(&agent).cloned();
                    self.cancel_start(waking.as_deref().unwrap_or(&agent));
                    self.work.stopping([agent.clone()]);
                    // Nor does an agent it was starting come up without it; one that ran before
                    // and starts again does.
                    let by = |a: &&super::agents::Agent| {
                        a.by.as_ref() == Some(&agent) && !self.waits(&a.id)
                    };
                    let its: Vec<_> = self
                        .agents
                        .saved()
                        .filter(by)
                        .map(|a| a.id.clone())
                        .collect();
                    its.iter().for_each(|a| _ = self.cancel_start(a));
                    params.insert("agent".into(), agent.into());
                }
                if let Some(e) = self.done.begin(id)? {
                    return reply(response(&e));
                }
                if matches!(method, "stop" | "resume") {
                    self.set_stopped(method == "stop")?;
                }
                if matches!(method, "agent.start" | "agent.message") {
                    self.starting.insert(id.into(), None);
                }
                if method == "agent.message" {
                    let agent = params["agent"].as_str().unwrap_or_default();
                    self.waking.insert(agent.into(), id.into());
                }
                Ok(Step::Run {
                    id: id.into(),
                    method: method.into(),
                    params,
                })
            }
            other => reply(Message::error(id, &contract::not_taken(other))),
        }
    }

    /// The agent `agent.message` with `params` may wake now, by its id now, or the answer that says
    /// why not. One that is still at work is `busy`: nothing was done, and the same request can be
    /// sent again.
    fn may_wake(&self, id: &str, params: &Map<String, Value>) -> Result<String, Message> {
        let no = |why: &str| Err(Message::error(id, why));
        let Ok(wake) = serde_json::from_value::<super::agents::Wake>(Value::Object(params.clone()))
        else {
            return no("agent.message sends agent, text and autonomy");
        };
        let Some(a) = (self.agents.now(&wake.agent)).and_then(|now| self.agents.get(now)) else {
            return no("No agent by that id is on this Mac.");
        };
        if a.role == super::agents::Role::Concierge {
            return no("A Concierge takes messages from its own project only.");
        }
        if self.agents.get(id).is_some() {
            return no("An agent already has this request's id. Send the message under another.");
        }
        if let Err(e) = wake.start(a).check() {
            return no(&e);
        }
        // One it was told it has isn't over until the node has ended its work on it.
        let has_task = self.work.agents().iter().any(|b| b.id == a.id);
        // Its own start may still be spawning it, though a Stop has it as stopped already.
        let starting = self.starting.contains_key(&a.id) || self.waking.contains_key(&a.id);
        let ending = self.ending.contains(&a.id);
        if has_task || starting || ending || self.agents.may_still_run(&a.id) {
            let mut m = Message::error(id, &format!("{} is still at work.", a.name));
            if let Message::Response { body, .. } = &mut m {
                body.insert("busy".into(), true.into());
            }
            return Err(m);
        }
        if a.session.is_none() {
            let why = format!(
                "{} has no conversation to go on with. Start it again.",
                a.name
            );
            return no(&why);
        }
        Ok(a.id.clone())
    }

    /// What the run `agent` (the id of the request that started or woke it) answered: `working`
    /// until it ended, then `done` with its turn's outcome and words, or `ended` when it has none.
    fn answer_of(&self, agent: &str) -> io::Result<Value> {
        let agent = self.agents.went_on_as(agent);
        let starting =
            self.starts_again(agent) || self.starting.contains_key(agent) || self.waits(agent);
        if starting || self.agents.may_still_run(agent) {
            return Ok(json!({"state": "working"}));
        }
        let log = self.log.since(0)?;
        let said = |kind: &str| {
            (log.iter().rev().map(|(_, e)| e)).find(|e| e["kind"] == kind && e["agent"] == agent)
        };
        Ok(match (said("agent.turn"), said("agent.broken")) {
            (Some(t), _) => json!({"state": "done", "outcome": t["outcome"], "text": t["text"]}),
            (None, Some(b)) => json!({"state": "ended", "text": b["text"]}),
            (None, None) => json!({"state": "ended"}),
        })
    }

    /// Record how a request ended; its response, which also goes to each connection waiting
    /// on its id.
    pub fn finish(&mut self, id: &str, state: State, text: String) -> io::Result<Message> {
        self.started(id);
        let m = response(&self.done.finish(id, state, text)?);
        for tx in self.waiting.remove(id).unwrap_or_default() {
            let _ = tx.send(m.clone());
        }
        Ok(m)
    }

    /// Whether the node remembers a request `id`.
    pub fn has_request(&self, id: &str) -> bool {
        self.done.get(id).is_some()
    }

    /// After [`Step::Wait`]: `None` while `id` still runs, and its final response goes to `tx`
    /// when it ends; else its response now.
    pub fn wait(&mut self, id: &str, tx: Sender<Message>) -> Option<Message> {
        match self.done.get(id) {
            Some(e) if e.state == State::Running => {
                self.waiting.entry(id.to_string()).or_default().push(tx);
                None
            }
            Some(e) => Some(response(e)),
            None => Some(Message::error(
                id,
                "This Mac's Yoke node has no request by that id.",
            )),
        }
    }
}

fn no_common_version(ours: [u64; 2], theirs: [u64; 2]) -> String {
    let which = if theirs[1] < ours[0] {
        "the app or CLI that connected"
    } else {
        "Yoke on this Mac"
    };
    format!(
        "No protocol version in common (this Mac speaks {} to {}, the caller {} to {}): update {which}.",
        ours[0], ours[1], theirs[0], theirs[1]
    )
}

fn event_key(ev: &Value) -> String {
    watch::key(
        ev["kind"].as_str().unwrap_or(""),
        ev["project"].as_str(),
        ev["file"].as_str().unwrap_or(""),
    )
}

/// Run a kitchen request [`Server::handle`] took, without the server held: how it ended.
pub fn run(method: &str, kitchen: &dyn Kitchen) -> (State, String) {
    match method {
        "stop" => match kitchen.list() {
            Err(e) => (State::Failed, e),
            Ok(all) => {
                let mut failed = Vec::new();
                let running: Vec<_> = all.into_iter().filter(|k| k.running).collect();
                for k in &running {
                    if let Err(e) = kitchen.suspend(&k.id) {
                        failed.push(format!("{}: {e}", k.name));
                    }
                }
                if failed.is_empty() {
                    (State::Done, format!("Stopped {} swarms.", running.len()))
                } else {
                    (State::Failed, failed.join("; "))
                }
            }
        },
        "resume" => (State::Done, "Requests are taken again.".into()),
        other => (State::Failed, format!("nothing runs {other:?}")),
    }
}

/// Each running kitchen's agents, by kitchen name: each agent's name and state.
pub fn read_status(kitchen: &dyn Kitchen) -> Value {
    let Ok(all) = kitchen.list() else {
        return Value::Null;
    };
    let mut out = serde_json::Map::new();
    for k in all.into_iter().filter(|k| k.running) {
        let v = match kitchen
            .status(&k.id)
            .and_then(|s| crate::bridge::parse_status(&s).map_err(|e| e.to_string()))
        {
            Ok(st) => json!({"agents": st.agents.iter()
                .map(|a| json!({"name": a.name, "state": a.state}))
                .collect::<Vec<_>>()}),
            Err(e) => json!({"error": e}),
        };
        out.insert(k.name, v);
    }
    Value::Object(out)
}

pub(super) fn mac_name() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: gethostname writes at most `buf.len()` bytes into `buf`.
    let ok = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0;
    let end = buf.iter().position(|&b| b == 0).unwrap_or(0);
    let name = if ok {
        String::from_utf8_lossy(&buf[..end]).into_owned()
    } else {
        String::new()
    };
    name.trim_end_matches(".local").to_string()
}
