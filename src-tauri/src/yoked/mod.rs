//! `yoked`: the seed of a Yoke node (Alex's "Yoke nodes" design), one per account on a Mac, run
//! by launchd. It keeps a numbered log of what agents leave for the app, runs requests once each
//! by id, remembers Stop, and is reached through its local socket, or over SSH through
//! `yoked call` ([`call`]). It starts and stops agents itself ([`agents`]): `agent.start`,
//! `agent.stop` (the agent's whole process tree, [`tree`]) and `agent.list`, and global `stop`
//! ends every agent it runs. Claude Code and Codex are both driven through one interface
//! ([`crate::adapters`]): each agent is given its first message, and once that turn ends its stdin
//! is closed, so the runtime ends. Its kitchen and file-watch handlers are interim: they do what the
//! app's SSH scripts do today, for agents still run by kitchen.

pub mod agents;
pub mod budget;
pub mod call;
pub mod confirm;
pub mod contract;
pub mod data;
pub mod done;
pub mod key;
pub mod kitchen;
pub mod log;
pub mod pairing;
pub mod server;
pub mod tree;
pub mod uplink;
pub mod watch;
pub mod wip;

use crate::adapters::{self, Event, Live, Session};
use crate::risk::Autonomy;
use agents::{Agent, Life, Outcome, Start};
use contract::Message;
use done::State;
use serde_json::{json, Map, Value};
use server::Server;
use server::Step;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// The full scan that backs up the folder watch.
pub const SCAN_EVERY: Duration = Duration::from_secs(60);
/// How often `kitchen status` is read.
pub const STATUS_EVERY: Duration = Duration::from_secs(10);

/// How often the node tries its locked Keychain again.
pub const KEY_RETRY: Duration = Duration::from_secs(15);

pub use contract::Machine;

/// What every connection to `yoked` shares.
pub struct Shared {
    pub server: Mutex<Server>,
    pub kitchen: Arc<dyn kitchen::Kitchen>,
    /// The PATH agents start with: where `claude` and the tools it runs are found.
    pub path: String,
    /// How long a stopped agent's processes get to exit before they are killed.
    pub grace: Duration,
    /// The person's Touch ID or password confirm, asked before pairing, raising an agent and
    /// starting one above the level they confirmed.
    pub confirm: Arc<dyn confirm::Confirm>,
    /// Makes and keeps a new node key in place of the old: [`key::NodeKey::replace`].
    pub new_key: fn() -> Result<key::NodeKey, key::KeyError>,
    /// What a Concierge may still start.
    pub budget: Mutex<budget::Budget>,
}

impl Shared {
    pub fn lock(&self) -> MutexGuard<'_, Server> {
        self.server.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// The login shell whose PATH agents get: `shell` (the node's `SHELL`) when set, else the one in
/// the account's password entry, since launchd starts the node without `SHELL`.
pub fn agents_shell(shell: Option<String>) -> String {
    shell
        .filter(|s| !s.is_empty())
        .or_else(|| crate::terminal::account_shell().map(|p| p.to_string_lossy().into_owned()))
        .unwrap_or_default()
}

/// Printed before the login shell's PATH, so what its profile prints (a banner, an nvm notice)
/// isn't taken for it.
const PATH_MARK: &str = "__YOKE_AGENT_PATH__=";

/// The PATH agents start with: the person's login shell's PATH, as Kitchen's agents get it, so
/// the runtime and the tools its commands run are found where the person installed them; else
/// `inherited`. Either way followed by `tools`' folders it doesn't already have, and with only
/// absolute folders kept. A shell other than sh, bash, zsh or ksh isn't asked.
pub fn agents_path(shell: &str, inherited: &str, tools: &str) -> String {
    let known = matches!(
        Path::new(shell).file_name().and_then(|n| n.to_str()),
        Some("sh" | "bash" | "zsh" | "ksh")
    );
    let login = known
        .then(|| {
            let args = [
                "-lc".to_string(),
                format!(r#"printf '\n{PATH_MARK}%s\n' "$PATH""#),
            ];
            crate::exec::run(crate::exec::Spec {
                program: shell,
                args: &args,
                cwd: Path::new("/"),
                path: inherited,
                stdin: None,
                timeout: Duration::from_secs(10),
            })
            .ok()
            .filter(|o| o.success())
            .and_then(|o| {
                o.stdout
                    .lines()
                    .rev()
                    .find_map(|l| l.strip_prefix(PATH_MARK))
                    .map(str::trim)
                    .filter(|p| !p.is_empty())
                    .map(str::to_string)
            })
        })
        .flatten();
    let mut dirs: Vec<&str> = Vec::new();
    for d in login
        .as_deref()
        .unwrap_or(inherited)
        .split(':')
        .chain(tools.split(':'))
    {
        // Only absolute folders: '.' or a relative one would resolve against each agent's own folder.
        if d.starts_with('/') && !dirs.contains(&d) {
            dirs.push(d);
        }
    }
    dirs.join(":")
}

/// Run a request [`Server::handle`] took, without the server held: how it ended.
pub fn run(
    shared: &Arc<Shared>,
    id: &str,
    method: &str,
    params: &Map<String, Value>,
) -> (State, String) {
    match method {
        "agent.start" => start_agent(shared, id, params, None),
        "node.pair" | "node.paired" | "node.unpaired" => {
            match node_pairing(shared, method, params) {
                Ok(text) => (State::Done, text),
                Err(e) => (State::Failed, e),
            }
        }
        "agent.stop" => {
            let agent = params.get("agent").and_then(Value::as_str).unwrap_or("");
            stop_agent(shared, agent)
        }
        "agent.autonomy" => match agent_autonomy(shared, params) {
            Ok(text) => (State::Done, text),
            Err(e) => (State::Failed, e),
        },
        "stop" => {
            // A start not saved yet is stopped too, whatever the person then answers.
            let mut s = shared.lock();
            s.pending_starts
                .values_mut()
                .for_each(|stopped| *stopped = true);
            drop(s);
            // The node's own agents first, all at once, so one slow to exit holds up no other.
            // Without a listing no agent can be told running or ended, so none is stopped.
            let (running, unlisted) = match shared.lock().agents.running_listed() {
                Ok(running) => (running, None),
                Err(why) => (Vec::new(), Some(why)),
            };
            // one-shot: one scoped thread per agent, all joined before the scope ends.
            let left: Vec<String> = std::thread::scope(|scope| {
                let ending: Vec<_> = running
                    .iter()
                    .map(|a| (a, scope.spawn(|| stop_agent(shared, &a.id).0)))
                    .collect();
                ending
                    .into_iter()
                    .filter_map(|(a, h)| {
                        (!matches!(h.join(), Ok(State::Done))).then(|| a.name.clone())
                    })
                    .collect()
            });
            // The Mac app suspends and reopens its own kitchens, so its Stop asks for agents only.
            let (state, text) = if params.get("agents_only") == Some(&Value::Bool(true)) {
                (State::Done, String::new())
            } else {
                server::run("stop", shared.kitchen.as_ref())
            };
            if let Some(why) = unlisted {
                (
                    State::Failed,
                    format!("{text} {why}").trim_start().to_string(),
                )
            } else if left.is_empty() {
                let text = format!("{text} Stopped {} agents.", running.len())
                    .trim_start()
                    .to_string();
                (state, text)
            } else {
                (
                    State::Failed,
                    format!("{text} Still running: {}.", left.join(", ")),
                )
            }
        }
        other => server::run(other, shared.kitchen.as_ref()),
    }
}

/// `node.pair`, `node.paired` and `node.unpaired`, with the server unlocked while the person
/// answers the confirm.
fn node_pairing(
    shared: &Arc<Shared>,
    method: &str,
    params: &Map<String, Value>,
) -> Result<String, String> {
    let (key, dir) = {
        let s = shared.lock();
        (s.signer(), s.dir().to_path_buf())
    };
    match method {
        "node.pair" => {
            let key = key?;
            let (signed, pending) = pairing::pair(
                &key,
                shared.confirm.as_ref(),
                &pairing::hardware_uuid,
                params,
            )?;
            shared.lock().pending_pair = Some(pending);
            Ok(signed)
        }
        "node.paired" => {
            let key = key?;
            // Each confirmed pairing is saved at most once, whatever the answer.
            let pending = shared.lock().pending_pair.take();
            pairing::paired(&key, &dir, pending, params).map(|p| p.node)
        }
        _ => {
            // The server revoked the old key, and never takes it again: pairing again needs a
            // new one. It is made first, outside the lock, as the Keychain can be slow: if that
            // fails, the pairing stays, so Unpair can be pressed again. A signature made with the
            // old key meanwhile is one the server already refuses. Once the key is swapped, a
            // server.json left behind is one the new key didn't sign, which counts as none.
            let new = (shared.new_key)().map_err(|e| e.to_string())?;
            let mut s = shared.lock();
            s.set_key(new.public().to_string());
            s.node_key = server::KeyState::Ready(Arc::new(new));
            // A confirm given for the old key pairs nothing now.
            s.pending_pair = None;
            pairing::unpaired(&dir)?;
            Ok(String::new())
        }
    }
}

/// Read the node's key from the login Keychain, never asking the person: while it is locked,
/// wait and say so, and try again every `every`. Any other failure (a Keychain not yet ready
/// at boot) is tried again too, less often.
pub fn key_loop(shared: &Shared, every: Duration, quit: &AtomicBool) {
    let mut said = false;
    let mut last_failure = String::new();
    while !quit.load(Ordering::SeqCst) {
        match key::NodeKey::load() {
            Ok(k) => {
                let mut s = shared.lock();
                s.set_key(k.public().to_string());
                s.node_key = server::KeyState::Ready(Arc::new(k));
                return;
            }
            Err(key::KeyError::Locked) => {
                if !said {
                    eprintln!("yoked: {}", server::LOCKED);
                    said = true;
                }
                shared.lock().node_key = server::KeyState::Locked;
                std::thread::sleep(every);
            }
            Err(key::KeyError::Failed(e)) => {
                if e != last_failure {
                    eprintln!("yoked: {e}");
                    last_failure = e.clone();
                }
                shared.lock().node_key = server::KeyState::Failed(e);
                std::thread::sleep(every * 4);
            }
        }
    }
}

/// `agent.autonomy {agent, autonomy}`: set a running Concierge's autonomy level. Raising it asks
/// the person's Touch ID or password every time, with the node unlocked while they answer, so an
/// agent can never raise itself (and no agent can reach the node's app socket); lowering it,
/// its undo, doesn't ask. Each change is in the node's log.
fn agent_autonomy(shared: &Arc<Shared>, params: &Map<String, Value>) -> Result<String, String> {
    let id = params.get("agent").and_then(Value::as_str).unwrap_or("");
    let to: Autonomy = params
        .get("autonomy")
        .and_then(|a| serde_json::from_value(a.clone()).ok())
        .ok_or("agent.autonomy names the agent and its autonomy level")?;
    let a = shared
        .lock()
        .agents
        .get(id)
        .cloned()
        .ok_or("No agent by that id runs on this Mac.")?;
    if a.role != agents::Role::Concierge {
        return Err("Only a Concierge has an autonomy level.".into());
    }
    if a.life != Life::Running {
        return Err(format!("{} isn't running.", a.name));
    }
    if Some(to) > a.autonomy {
        shared.confirm.confirm(&format!(
            "let {} act at {} in its project, with less asking you first",
            a.name,
            to.name()
        ))?;
    }
    // The prompt can stay open a long time: read again what it asked about before changing it.
    let mut s = shared.lock();
    if s.stopped() {
        return Err(server::STOPPED.into());
    }
    let now = match s.agents.get(id) {
        Some(n) if n.life == Life::Running => n.autonomy,
        _ => return Err(format!("{} isn't running.", a.name)),
    };
    if Some(to) > now && Some(to) <= a.autonomy {
        return Err("Its level changed meanwhile. Send it again.".into());
    }
    s.agents
        .set_autonomy(id, to)
        .map_err(|e| format!("couldn't save the agent: {e}"))?;
    if Some(to) < now {
        let scope = confirm::Scope::new(&a.project, &a.folder, a.role);
        s.confirmed.lower(&scope, to);
    }
    let from = now.map(Autonomy::name);
    let _ = s.record(
        json!({"kind": "agent.autonomy", "agent": id, "name": a.name,
        "project": a.project, "from": from, "to": to.name()}),
    );
    Ok(to.name().to_string())
}

/// `agent.stop`: end the agent's whole process tree. The outcome is the response's result; it
/// fails only when some process of the agent still runs.
fn stop_agent(shared: &Arc<Shared>, id: &str) -> (State, String) {
    let found = {
        let mut s = shared.lock();
        // Its start isn't saved yet: it starts nothing, whatever the person then answers.
        if let Some(stopped) = s.pending_starts.get_mut(id) {
            *stopped = true;
            return (State::Done, "cancelled".into());
        }
        let found = s.agents.get(id).cloned();
        // Not spawned yet: its start sees it stopped once it has spawned it, and ends it then.
        if found.as_ref().is_some_and(|a| a.life == Life::Starting) {
            if let Err(e) = s.agents.set(id, Life::Stopped, None, None) {
                return (State::Failed, format!("couldn't save the stop: {e}"));
            }
            return (State::Done, "cancelled".into());
        }
        found
    };
    let (outcome, ended) = match agents::stop(found.as_ref(), shared.grace) {
        Ok(stopped) => stopped,
        Err(why) => return (State::Failed, why.into()),
    };
    let name = serde_json::to_value(outcome).expect("serializable");
    let name = name.as_str().unwrap_or("");
    // One that may not have started is stopped too once nothing carrying its tag is left, so its
    // Stop isn't offered again for nothing.
    let stopped = |a: &Agent| {
        outcome == Outcome::Cancelled
            || (outcome == Outcome::Unconfirmed && a.life == Life::Unconfirmed && a.tag.is_some())
    };
    if let Some(a) = found.filter(stopped) {
        let mut s = shared.lock();
        let _ = s.agents.set(id, Life::Stopped, None, None);
        let _ = s.record(json!({"kind": "agent.stopped", "agent": id, "name": a.name, "project": a.project, "ended": ended}));
    }
    if ended {
        (State::Done, name.to_string())
    } else {
        (State::Failed, contract::STILL_RUNNING.into())
    }
}

/// Why a start fails whose agent was stopped while it started.
const CANCELLED: &str = "It was stopped while it was starting.";

/// Why a Concierge's start fails above the level its person confirmed for it.
const ABOVE_CONCIERGE: &str =
    "A Concierge can't start an agent above the autonomy level its person confirmed for it.";

/// Whether start `id`, which a person asked for, may go on: no Stop came since they did, even one
/// followed by a Resume.
fn not_stopped(s: &Server, id: &str) -> Result<(), String> {
    if s.stopped() {
        return Err(server::STOPPED.into());
    }
    match s.pending_starts.get(id) {
        Some(false) => Ok(()),
        _ => Err(CANCELLED.into()),
    }
}

/// Save the agent `start` asks for as starting, as request `id`, once its level is allowed: where
/// its output goes, and its tag. One a person starts above the level they have confirmed asks
/// them, with the node unlocked while they answer; no yes, or a Stop meanwhile, saves nothing. One
/// the Concierge `by` starts never asks, and may not be above that Concierge's own level now.
fn begin_start(
    shared: &Shared,
    id: &str,
    start: &Start,
    by: Option<&str>,
) -> Result<(std::path::PathBuf, String), String> {
    let level = start.autonomy.ok_or("An agent starts with a level.")?;
    let scope = confirm::Scope::new(&start.project, &start.folder, start.role);
    let ask = by.is_none() && {
        let s = shared.lock();
        // Stopped while the runtime was checked: nobody is asked.
        not_stopped(&s, id)?;
        !s.confirmed.cover(&scope, level)
    };
    if ask {
        let reason = confirm::start_reason(start, level);
        shared.confirm.confirm(&reason)?;
    }
    agents::folder_stays(&start.folder)?;
    let mut s = shared.lock();
    if by.is_none() {
        not_stopped(&s, id)?;
        // From here a Stop finds its row.
        s.pending_starts.remove(id);
    }
    if ask {
        s.confirmed.raise(scope, level);
    }
    if let Some(by) = by {
        // Read here, as the person may have lowered it since the Concierge asked.
        let upto = s.agents.get(by).and_then(|c| c.autonomy);
        if upto.is_none_or(|upto| level > upto) {
            return Err(ABOVE_CONCIERGE.into());
        }
    }
    let tag = s
        .agents
        .begin(id, start)
        .map_err(|e| format!("couldn't save the agent: {e}"))?;
    Ok((s.agents.output(id), tag))
}

/// `agent.start`: spawn the agent as its request `id`, with its per-agent connection served on a
/// thread of its own and its exit recorded when it comes. `by` is the Concierge that asked for it,
/// none when a person did.
fn start_agent(
    shared: &Arc<Shared>,
    id: &str,
    params: &Map<String, Value>,
    by: Option<&str>,
) -> (State, String) {
    if by.is_none() {
        let mut s = shared.lock();
        s.pending_starts.insert(id.into(), false);
    }
    let ended = start_checked(shared, id, params, by);
    // One that failed before it was saved is still here.
    shared.lock().pending_starts.remove(id);
    ended
}

/// [`start_agent`], with a person's start already in [`Server::pending_starts`].
fn start_checked(
    shared: &Arc<Shared>,
    id: &str,
    params: &Map<String, Value>,
    by: Option<&str>,
) -> (State, String) {
    let mut start: Start = match serde_json::from_value(Value::Object(params.clone())) {
        Ok(s) => s,
        Err(_) => {
            return (
                State::Failed,
                "agent.start sends name, project, folder and prompt".into(),
            )
        }
    };
    let folder = match agents::real_folder(&start.folder) {
        // A Concierge's folder was a real path when it started; one that is a link now isn't it.
        Ok(f) if by.is_some() && f != start.folder => {
            return (State::Failed, agents::FOLDER_MOVED.into())
        }
        Ok(f) => f,
        Err(e) => return (State::Failed, e),
    };
    start.folder = folder;
    let Some(adapter) = adapters::adapter(&start.runtime) else {
        return (
            State::Failed,
            format!("no adapter runs {:?}", start.runtime),
        );
    };
    if let Err(e) = adapter.check(&shared.path) {
        return (State::Failed, e);
    }
    let (output, tag) = match begin_start(shared, id, &start, by) {
        Ok(begun) => begun,
        Err(why) => return (State::Failed, why),
    };
    let want = start.want(id);
    let launch = match adapter.launch(output.parent().expect("in a folder"), &want) {
        Ok(l) => l,
        Err(e) => {
            let _ = shared.lock().agents.set(id, Life::Exited, None, None);
            return (State::Failed, e);
        }
    };
    if let Err(e) = agents::folder_stays(&start.folder) {
        let _ = shared.lock().agents.set(id, Life::Exited, None, None);
        return (State::Failed, e);
    }
    let spawned = agents::spawn(
        &launch,
        Path::new(&start.folder),
        &output,
        &shared.path,
        &tag,
    );
    let mut s = shared.lock();
    let mut sp = match spawned {
        Ok(sp) => sp,
        Err(e) => {
            let _ = s.agents.set(id, Life::Exited, None, None);
            return (
                State::Failed,
                format!("couldn't start {}: {e}", launch.program),
            );
        }
    };
    let pid = sp.child.id() as i32;
    let cancelled = s.agents.get(id).is_some_and(|a| a.life == Life::Stopped);
    if let Err(e) = s.agents.set(id, Life::Running, Some(pid), None) {
        eprintln!("yoked: couldn't save agent {id}: {e}");
    }
    let agent = s.agents.get(id).cloned().expect("just saved");
    let _ = s.record(
        json!({"kind": "agent.started", "agent": id, "name": agent.name, "project": agent.project}),
    );
    // A Stop that came while it was being spawned didn't see it running: it ends now.
    let late = s.stopped();
    drop(s);
    if late || cancelled {
        stop_agent(shared, id);
        // No thread waits for this one: reaped here, so it isn't left a zombie.
        let _ = sp.child.kill();
        let _ = sp.child.wait();
        let why = if late { server::STOPPED } else { CANCELLED };
        return (State::Failed, why.into());
    }
    // An agent already gone fails this write; its exit is recorded below all the same.
    if let Ok(live) = Live::open(Session::new(adapter.protocol(&want)), sp.stdin.clone()) {
        let _ = live.send(&start.prompt);
        let (sh, who, stdin, stdout) = (shared.clone(), agent.clone(), sp.stdin, sp.stdout);
        // one-shot: reads one agent's output until its last process closes it.
        std::thread::spawn(move || {
            let _ = live.pump(stdout, |event| heard(&sh, &who, &stdin, event));
        });
    }
    let sh = shared.clone();
    let conn = sp.conn;
    let who = agent.clone();
    // one-shot: serves one agent's connection until the agent closes it.
    std::thread::spawn(move || agents::serve_agent(conn, who, Arc::new(NodeTools(sh))));
    let sh = shared.clone();
    let id2 = id.to_string();
    // one-shot: waits for one agent's exit.
    std::thread::spawn(move || {
        let code = sp.child.wait().ok().and_then(|st| st.code());
        let mut s = sh.lock();
        let _ = s.agents.set(&id2, Life::Exited, None, code);
        let _ = s.record(json!({"kind": "agent.exited", "agent": id2, "name": agent.name, "project": agent.project, "code": code}));
    });
    (State::Done, id.to_string())
}

/// Record what an agent's runtime said, for every attached client, with any secret it quotes
/// hidden: a refused command line or a runtime's error can carry a token. Once its turn has
/// ended, or it can't take one, its stdin closes and the runtime ends.
fn heard(shared: &Shared, a: &Agent, stdin: &agents::Stdin, event: Event) {
    let (kind, mut body) = match event {
        Event::TurnEnded { outcome, text } => {
            stdin.close();
            let outcome = format!("{outcome:?}").to_lowercase();
            ("agent.turn", json!({"outcome": outcome, "text": text}))
        }
        Event::Broken(why) => {
            stdin.close();
            ("agent.broken", json!({"text": why}))
        }
        Event::Refused(what) => ("agent.refused", json!({"text": what})),
        Event::Session(_) | Event::Ready | Event::TurnStarted | Event::Text(_) => return,
    };
    body["text"] = crate::secrets::redact(body["text"].as_str().unwrap_or_default()).into();
    body["kind"] = kind.into();
    body["agent"] = a.id.clone().into();
    body["name"] = a.name.clone().into();
    body["project"] = a.project.clone().into();
    let _ = shared.lock().record(body);
}

/// An agent's tools, done by the node that started it.
struct NodeTools(Arc<Shared>);

impl agents::Tools for NodeTools {
    fn report(&self, event: Value) {
        let _ = self.0.lock().record(event);
    }

    fn autonomy(&self, id: &str) -> Option<Autonomy> {
        self.0.lock().agents.get(id).and_then(|a| a.autonomy)
    }

    /// A Concierge's start runs as `agent.start` does, once by its id, refused while everything
    /// is stopped, in the Concierge's own project and folder as a plain agent; only within the
    /// start budget.
    fn start(&self, by: &Agent, id: &str, name: &str, prompt: &str) -> Result<String, String> {
        let id = format!("{}-{id}", by.id);
        let taken = {
            let s = self.0.lock();
            if s.agents.get(&id).is_some() {
                // Sent again: answered as before, below, without spending the budget again.
                None
            } else {
                let live = s.agents.live();
                let here = live.iter().filter(|a| a.project == by.project).count();
                Some(budget::Taken::take(
                    &self.0.budget,
                    &by.project,
                    &id,
                    here,
                    live.len(),
                )?)
            }
        };
        let params = json!({
            "name": name,
            "project": by.project,
            "folder": by.folder,
            "runtime": by.runtime,
            "prompt": prompt,
            // At the Concierge's own level, so its agent can do no more than it: a raise since it
            // started doesn't change what the Concierge itself runs with, and a lowering holds.
            "autonomy": by.autonomy.min(self.autonomy(&by.id)),
        });
        let Value::Object(params) = params else {
            unreachable!()
        };
        let step = match self.0.lock().handle(&id, "agent.start", &params) {
            Ok(step) => step,
            Err(e) => {
                if let Some(t) = taken {
                    t.failed();
                }
                return Err(e.to_string());
            }
        };
        let answer = match step {
            Step::Run { id, params, .. } => {
                let (state, text) = start_agent(&self.0, &id, &params, Some(&by.id));
                self.0
                    .lock()
                    .finish(&id, state, text)
                    .map_err(|e| e.to_string())?
            }
            Step::Reply(m) => m,
            _ => return Err("That start is still running.".into()),
        };
        match answer {
            Message::Response { ok: true, .. } => Ok(id),
            Message::Response { body, .. } => {
                if let Some(t) = taken {
                    t.failed();
                }
                Err(body
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("The agent didn't start.")
                    .to_string())
            }
            _ => Err("The agent didn't start.".into()),
        }
    }
}

/// Log new reply and outbox files as they arrive, with a full scan at least every `every`.
pub fn watch_loop(shared: &Shared, every: Duration, quit: &AtomicBool) {
    while !quit.load(Ordering::Relaxed) {
        let folders = watch::folders(shared.lock().yoke());
        // Watch first, then scan, so a file written during the scan still wakes the wait.
        let w = watch::Watcher::new(&folders);
        let mut server = shared.lock();
        if let Err(e) = server.scan() {
            eprintln!("yoked: reading ~/.yoke: {e}");
        }
        // Writing into a file already there doesn't wake the wait, so one still being written
        // is looked at again once it has had time to settle.
        let wait = if server.unsettled() {
            server::SETTLE.min(every)
        } else {
            every
        };
        drop(server);
        w.wait(wait);
    }
}

/// Read the kitchens' status every `every`, for `node.status`.
pub fn status_loop(shared: &Shared, every: Duration, quit: &AtomicBool) {
    while !quit.load(Ordering::Relaxed) {
        let s = server::read_status(shared.kitchen.as_ref());
        shared.lock().set_status(s);
        let until = Instant::now() + every;
        while Instant::now() < until && !quit.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

/// Hold `dir/lock` for as long as the returned file is open: `None` when another `yoked`
/// already holds it.
pub fn lock(dir: &std::path::Path) -> std::io::Result<Option<std::fs::File>> {
    use std::os::fd::AsRawFd;
    let f = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("lock"))?;
    // SAFETY: flock on a descriptor this function owns.
    let r = unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    Ok((r == 0).then_some(f))
}

#[cfg(test)]
mod tests;
