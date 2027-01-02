//! `yoked`: the seed of a Yoke node (Alex's "Yoke nodes" design), one per account on a Mac, run
//! by launchd. It keeps a numbered log of what agents leave for the app, runs requests once each
//! by id, remembers Stop, and is reached through its local socket, or over SSH through
//! `yoked call` ([`call`]). It starts and stops agents itself ([`agents`]): `agent.start`,
//! `agent.stop` (the agent's whole process tree, [`tree`]) and `agent.list`, and global `stop`
//! ends every agent it runs. Claude Code and Codex are both driven through one interface
//! ([`crate::adapters`]): each agent is given its first message, and once that turn ends its stdin
//! is closed, so the runtime ends. `agent.message` starts one that ended again, for one more turn of
//! the same conversation. Its kitchen and file-watch handlers are interim: they do what the
//! app's SSH scripts do today, for agents still run by kitchen. Beside its agents it runs the
//! sessions that only talk, for a person's first reply ([`front`]), which global `stop` ends too.

pub mod agents;
pub mod budget;
pub mod call;
pub mod caller;
pub mod confirm;
pub mod contract;
pub mod data;
pub mod done;
pub mod front;
pub mod key;
pub mod kitchen;
pub mod log;
pub mod outgoing;
pub mod pairing;
pub mod quarantine;
mod raise;
pub mod server;
pub mod tasks;
pub mod tree;
pub mod uplink;
pub mod watch;
pub mod wip;
pub mod work;

use crate::adapters::{self, Event, Live, Session};
use crate::instant::session::{self, AccountId};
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
    /// The person's Touch ID or password confirm, asked before pairing and raising an agent.
    pub confirm: Arc<dyn confirm::Confirm>,
    /// Whether the caller on a connection to the app socket may start an agent or send one a
    /// message: [`caller::allowed`].
    pub may_start: fn(&std::os::unix::net::UnixStream) -> bool,
    /// Makes and keeps a new node key in place of the old: [`key::NodeKey::replace`].
    pub new_key: fn() -> Result<key::NodeKey, key::KeyError>,
    /// What a Concierge may still start.
    pub budget: Mutex<budget::Budget>,
    /// Each running agent's conversation, by agent id, while its output is read, with the access
    /// it runs with now (its launch's, until a lower): how a lower reaches it. Its own lock, so a
    /// write to an agent never waits on the server's.
    pub talks: Mutex<std::collections::HashMap<String, Talking>>,
    /// The front-line sessions. Its own lock, taken after the server's when both are held.
    pub front: Mutex<front::Front>,
    /// The app's data folder, where the accounts a front-line session can run on are kept.
    pub accounts: crate::store::Store,
}

/// A running agent's conversation, and the access it runs with now.
pub type Talking = (Arc<dyn Lowers>, adapters::Access);

/// A running agent whose access can be brought down while it works.
pub trait Lowers: Send + Sync {
    /// Bring it down to `to` now: true once done in place, false when its runtime can't.
    fn lower(&self, to: adapters::Access) -> std::io::Result<bool>;
}

impl<W: std::io::Write + Send> Lowers for Live<W> {
    fn lower(&self, to: adapters::Access) -> std::io::Result<bool> {
        Live::lower(self, to)
    }
}

impl Shared {
    pub fn lock(&self) -> MutexGuard<'_, Server> {
        self.server.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn talks(&self) -> MutexGuard<'_, std::collections::HashMap<String, Talking>> {
        self.talks.lock().unwrap_or_else(|e| e.into_inner())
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
        "agent.message" => wake_agent(shared, id, params),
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
            // The node's own agents first, all at once, so one slow to exit holds up no other.
            // One that may not have started can have left processes running too. Without a listing no
            // agent can be told running or ended, so none is stopped.
            let (running, unsure, unlisted) = {
                let s = shared.lock();
                match s.agents.running_listed() {
                    Ok(running) => (running, s.agents.unconfirmed(), None),
                    Err(why) => (Vec::new(), Vec::new(), Some(why)),
                }
            };
            // Before the kitchens, which can take a while.
            if let Some(why) = unlisted {
                shared.lock().work.keep_ending_stopped(why);
            }
            type Ended<'a> = Vec<(&'a Agent, Option<String>)>;
            // one-shot: one scoped thread per agent, all joined before the scope ends.
            let (ended, front): (Ended, bool) = std::thread::scope(|scope| {
                let front = scope.spawn(|| front::stop(shared));
                let ending: Vec<_> = running
                    .iter()
                    .chain(&unsure)
                    .map(|a| (a, scope.spawn(|| stop_agent(shared, &a.id))))
                    .collect();
                let ended = ending
                    .into_iter()
                    .map(|(a, h)| match h.join() {
                        Ok((State::Done, outcome)) => (a, Some(outcome)),
                        _ => (a, None),
                    })
                    .collect();
                (ended, front.join().unwrap_or(false))
            });
            // Seen running still, or not known to have ended.
            let left: Vec<&str> = ended
                .iter()
                .filter(|(_, outcome)| outcome.is_none())
                .map(|(a, _)| a.name.as_str())
                .chain((!front).then_some("an instant-reply session"))
                .collect();
            // The Mac app suspends and reopens its own kitchens, so its Stop asks for agents only.
            let (state, text) = if params.get("agents_only") == Some(&Value::Bool(true)) {
                (State::Done, String::new())
            } else {
                server::run("stop", shared.kitchen.as_ref())
            };
            if let Some(why) = unlisted {
                return (
                    State::Failed,
                    format!("{text} {why}").trim_start().to_string(),
                );
            }
            // An agent counts only when Stop found something of it to end.
            let stopped = ended
                .iter()
                .filter(|(_, outcome)| outcome.as_deref() == Some("cancelled"))
                .count();
            let (all, text) = stopped_text(text, stopped, &left);
            (if all { state } else { State::Failed }, text)
        }
        other => server::run(other, shared.kitchen.as_ref()),
    }
}

/// Held while the node saves or forgets a pairing, so an unpair's check of whose pairing it is
/// and its change can't have another account's pairing saved in between.
static PAIRING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// `node.pair`, `node.paired` and `node.unpaired`, with the server unlocked while the person
/// answers the confirm.
fn node_pairing(
    shared: &Arc<Shared>,
    method: &str,
    params: &Map<String, Value>,
) -> Result<String, String> {
    let _one = (method != "node.pair").then(|| PAIRING.lock().unwrap_or_else(|e| e.into_inner()));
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
            // Each confirmed pairing is saved at most once. Only its own save spends it: a request
            // for another server, account or node, or a save that fails, leaves it for the right
            // one. Held across the check and the save, so two at once can't both save it.
            let mut s = shared.lock();
            let p = pairing::paired(&key, &dir, s.pending_pair.as_ref(), params)?;
            s.pending_pair = None;
            Ok(p.node)
        }
        _ => {
            // Only the account the app unpaired: one that paired this node since keeps it. The
            // pairing read is the one this key signed, which the node alone can write.
            let mine = |p: &pairing::Paired| {
                params
                    .get("user")
                    .and_then(Value::as_str)
                    .is_none_or(|u| u == p.user)
            };
            if let Some(saved) = key
                .as_ref()
                .ok()
                .and_then(|k| pairing::Paired::read(&dir, k))
            {
                if !mine(&saved) {
                    return Err(pairing::PAIRED_TO_ANOTHER.into());
                }
            }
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
    key_loop_with(shared, every, quit, &mut key::NodeKey::load, &mut |m| {
        eprintln!("yoked: {m}")
    });
}

/// [`key_loop`] with the read and the log passed in. Each change of what the read says is
/// logged once, so a failure that comes back after the Keychain was locked is logged again.
/// `quit` is seen within [`QUIT_CHECK`] of being set, however long the wait.
pub fn key_loop_with(
    shared: &Shared,
    every: Duration,
    quit: &AtomicBool,
    load: &mut dyn FnMut() -> Result<key::NodeKey, key::KeyError>,
    say: &mut dyn FnMut(&str),
) {
    let mut last_said = String::new();
    let mut tell = |m: &str| {
        if m != last_said {
            say(m);
            last_said = m.to_string();
        }
    };
    while !quit.load(Ordering::SeqCst) {
        let read = load();
        let mut s = shared.lock();
        // An unpair while the Keychain was read put a new key in place: the one read is the old,
        // revoked key, and nothing here replaces the new one.
        if matches!(s.node_key, server::KeyState::Ready(_)) {
            return;
        }
        let (wait, said) = match read {
            Ok(k) => {
                s.set_key(k.public().to_string());
                s.node_key = server::KeyState::Ready(Arc::new(k));
                return;
            }
            Err(key::KeyError::Locked) => {
                s.node_key = server::KeyState::Locked;
                (every, server::LOCKED.to_string())
            }
            Err(key::KeyError::Failed(e)) => {
                s.node_key = server::KeyState::Failed(e.clone());
                (every * 4, e)
            }
        };
        // Said off the lock, which a slow stderr would otherwise hold.
        drop(s);
        tell(&said);
        let until = std::time::Instant::now() + wait;
        while !quit.load(Ordering::SeqCst) {
            let left = until.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                break;
            }
            std::thread::sleep(left.min(QUIT_CHECK));
        }
    }
}

/// How often [`key_loop`]'s wait looks at `quit`.
pub const QUIT_CHECK: Duration = Duration::from_millis(100);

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
        raise::ask(&*shared.confirm, shared.accounts.dir(), &a, to)?;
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
    let from = now.map(Autonomy::name);
    let _ = s.record(
        json!({"kind": "agent.autonomy", "agent": id, "name": a.name,
        "project": a.project, "from": from, "to": to.name()}),
    );
    drop(s);
    // Its runtime took its permission mode at launch: a lower reaches the running agent now, its
    // running turn included. One whose runtime can't be lowered in place is stopped, and the log
    // says so; a raise waits for its next start.
    // Compared with the access it runs with, not its saved level, which a raise changed without
    // touching the running agent: a lower must never raise it.
    let lower = agents::access(Some(to));
    // One lower at a time per node, held from reading the running access to recording the new
    // one, so two can't both pass on the old value or reach the runtime out of order.
    let mut talks = shared.talks();
    let was = talks
        .get(id)
        .map_or(agents::access(now), |(_, running)| *running);
    if lower < was {
        let done = talks.get(id).map(|(t, _)| t.lower(lower));
        if matches!(done, Some(Ok(true))) {
            if let Some(entry) = talks.get_mut(id) {
                entry.1 = entry.1.min(lower);
            }
        } else {
            drop(talks);
            // A stop that didn't end it leaves it with its old access: said, not reported as a stop.
            if let Some(left) = unconfirmed_stop(stop_agent(shared, id).0, &a.name) {
                return Err(left);
            }
            let why = format!("{} was stopped: its runtime can't drop to {} while it works. Start it again to go on at {}.", a.name, to.name(), to.name());
            let _ = shared.lock().record(json!({"kind": "agent.stopped", "agent": id, "name": a.name, "project": a.project, "why": why}));
            return Ok(why);
        }
    }
    Ok(to.name().to_string())
}

/// What a stop that ended a lower's agent says when it couldn't confirm the agent ended: nothing
/// when it did. A stop also fails when the processes couldn't be listed, so it may have ended.
fn unconfirmed_stop(stopped: State, name: &str) -> Option<String> {
    (stopped != State::Done).then(|| {
        format!("Couldn't confirm that {name} stopped. It may still have its old access. Stop it, then start it again.")
    })
}

/// `agent.stop`: end the agent's whole process tree. The outcome is the response's result; it
/// fails when some process of the agent still runs, when the node can't tell, or when it can't
/// save the stop of one still starting.
fn stop_agent(shared: &Arc<Shared>, id: &str) -> (State, String) {
    let found = {
        let mut s = shared.lock();
        let found = s.agents.get(id).cloned();
        // Its start isn't saved yet: it starts nothing.
        if found.is_none() && s.cancel_start(id) {
            return (State::Done, "cancelled".into());
        }
        // Not spawned yet: its start sees it stopped once it has spawned it, and ends it then.
        if found.as_ref().is_some_and(|a| a.life == Life::Starting) {
            if let Err(e) = s.agents.set(id, Life::Stopped, None, None) {
                return (State::Failed, format!("couldn't save the stop: {e}"));
            }
            return (State::Done, "cancelled".into());
        }
        found
    };
    let found = found.map(|a| confirmed(shared, a));
    // One that fails too is gone on with anew.
    if let Some(tag) = found.as_ref().and_then(|a| a.tag.as_ref()) {
        shared.lock().retries.remove(tag);
    }
    let listed = shared.lock().agents.listing();
    let (outcome, ended) = match agents::stop_listing(found.as_ref(), shared.grace, listed) {
        Ok(stopped) => stopped,
        Err(why) => return not_ended(shared, id, why),
    };
    let name = serde_json::to_value(outcome).expect("serializable");
    let name = name.as_str().unwrap_or("");
    if let Some(a) = found {
        record_stop(shared, &a, outcome, ended);
    }
    if ended {
        (State::Done, name.to_string())
    } else {
        not_ended(shared, id, contract::STILL_RUNNING)
    }
}

/// A Stop of agent `id` that couldn't end it, for `why`: a task it has goes on being ended.
fn not_ended(shared: &Shared, id: &str, why: &str) -> (State, String) {
    shared.lock().work.keep_ending(id, why);
    (State::Failed, why.into())
}

/// How often the node goes on by itself with a Stop that failed partway, each wait twice the last,
/// from [`Shared::grace`]: over 75 seconds, at the usual 5.
const RETRIES: u32 = 4;

/// Go on with each Stop that failed partway, as saved, so also after a restart. What it suspended
/// stays so between tries, and can't end and take with it what leads to the rest. One with no start
/// or tag saved is left to a person: nothing tells its processes from another program's.
fn retry_stops(shared: &Arc<Shared>) {
    let (mut s, now) = (shared.lock(), Instant::now());
    let left = |a: &&Agent| a.unstopped && a.life == Life::Running && a.started.is_some();
    let left: Vec<Agent> = s.agents.saved().filter(left).cloned().collect();
    for a in left {
        let Some(tag) = a.tag.clone() else { continue };
        let first = (0, now + shared.grace);
        let (tries, at) = s.retries.entry(tag).or_insert(first);
        if *tries < RETRIES && *at <= now {
            *tries += 1;
            *at = now + shared.grace * 2u32.pow(*tries);
            let sh = shared.clone();
            // one-shot: one more try at one Stop.
            std::thread::spawn(move || retry_stop(&sh, &a));
        }
    }
}

/// End `a` as it was saved, never by its id, which an agent started since can have.
fn retry_stop(shared: &Shared, a: &Agent) {
    let listed = shared.lock().agents.listing();
    if let Ok((outcome, ended)) = agents::stop_listing(Some(a), shared.grace, listed) {
        record_stop(shared, a, outcome, ended);
    }
}

/// `a`, recorded as running first when it was unconfirmed and a process shows it did start.
fn confirmed(shared: &Shared, a: Agent) -> Agent {
    if a.life != Life::Unconfirmed {
        return a;
    }
    confirmed_by(shared, a, &tree::snapshot())
}

/// [`confirmed`], by the processes in `procs`.
fn confirmed_by(shared: &Shared, a: Agent, procs: &[tree::Proc]) -> Agent {
    let leader = agents::leader_of(&a, procs);
    let mut s = shared.lock();
    // Another Stop may have recorded it, and ended its leader, meanwhile: then what it recorded
    // stands, and says what to look for.
    let unsure = s
        .agents
        .get(&a.id)
        .is_some_and(|now| now.life == Life::Unconfirmed);
    if let Some(leader) = leader.filter(|_| unsure) {
        if let Err(e) = s.agents.found(&a.id, leader) {
            eprintln!("yoked: couldn't save agent {}: {e}", a.id);
        }
    }
    s.agents.get(&a.id).cloned().unwrap_or(a)
}

/// Record what a Stop of `a` did. It is stopped only once nothing of it is left: until then its row
/// keeps its Stop. One that may not have started is stopped too once nothing carries its tag, so
/// its Stop isn't offered again for nothing.
fn record_stop(shared: &Shared, a: &Agent, outcome: Outcome, ended: bool) {
    let mut s = shared.lock();
    let now = s.agents.get(&a.id).map(|now| now.life.clone());
    // Another Stop ended all of it meanwhile, or an agent started since has its id.
    let since = |now: &Agent| now.life == Life::Stopped || now.tag != a.tag;
    if s.agents.get(&a.id).is_some_and(since) {
        return;
    }
    let life = match (outcome, &a.life, ended) {
        (Outcome::Cancelled, _, true) => Life::Stopped,
        (Outcome::AlreadyFinished, Life::Unconfirmed, true) => Life::Stopped,
        // Nothing of it was left to end: it had ended by itself.
        (Outcome::AlreadyFinished, Life::Running, true) => Life::Exited,
        // Its own process's end may have been recorded meanwhile, or before this Stop read it,
        // while something it started runs.
        (Outcome::Cancelled, Life::Running, false)
        | (Outcome::AlreadyFinished, Life::Exited, false) => Life::Running,
        // Still known by its tag alone, its row stays as it was: only the log says more.
        (Outcome::Cancelled, Life::Unconfirmed, false) if now == Some(Life::Unconfirmed) => {
            Life::Unconfirmed
        }
        _ => return,
    };
    let stopped = life == Life::Stopped;
    // Said once, as the node itself can go on trying every second.
    let unstopped = !ended && s.agents.mark_unstopped(&a.id);
    // The code its own process ended with may have been saved meanwhile.
    let code = s.agents.get(&a.id).and_then(|now| now.code);
    if let Err(e) = s.agents.set(&a.id, life, None, code) {
        eprintln!("yoked: couldn't save agent {}: {e}", a.id);
    }
    if stopped {
        let _ = s.record(
            json!({"kind": "agent.stopped", "agent": a.id, "name": a.name, "project": a.project}),
        );
    }
    if unstopped {
        let _ = s.record(json!({"kind": "agent.not_stopped", "agent": a.id, "name": a.name, "project": a.project, "why": contract::STILL_RUNNING}));
    }
}

/// What global Stop answers about the node's agents, after `text` about the kitchens: how many it
/// stopped, or, failing, which in `left` may still run.
fn stopped_text(text: String, stopped: usize, left: &[&str]) -> (bool, String) {
    let mut text = text;
    let all = left.is_empty();
    if all {
        text.push_str(&format!(" Stopped {stopped} agents."));
    } else {
        text.push_str(&format!(" May still be running: {}.", left.join(", ")));
    }
    (all, text.trim_start().to_string())
}

/// Why a start fails whose agent was stopped while it started.
pub(crate) const CANCELLED: &str = "It was stopped while it was starting.";
/// Why a start fails when everything was stopped after it was asked for, resumed since or not.
pub(crate) const ALL_STOPPED: &str =
    "Everything was stopped while this agent was starting, so it isn't running.";

/// Why a Concierge's start fails above its own level.
const ABOVE_CONCIERGE: &str =
    "A Concierge can't start an agent above the autonomy level its person chose for it.";

/// Whether start `id` may go on: it wasn't stopped since it was asked for, even if everything was
/// resumed.
fn not_stopped(s: &Server, id: &str) -> Result<(), String> {
    if s.start_stopped(id) {
        Err(ALL_STOPPED.into())
    } else if s.start_cancelled(id) {
        Err(CANCELLED.into())
    } else {
        Ok(())
    }
}

/// Save the agent `start` asks for as starting, as request `id`, once its level is allowed: where
/// its output goes, and its tag. No start asks the person to confirm it, at any level. One the
/// Concierge `by` starts may not be above that Concierge's own level now. A Stop since it was asked
/// for saves nothing. With `from`, an agent that ended, it is that agent woken by a message.
fn begin_start(
    shared: &Shared,
    id: &str,
    start: &Start,
    place: &agents::Place,
    by: Option<&str>,
    from: Option<&Agent>,
) -> Result<(std::path::PathBuf, String), String> {
    let level = start.autonomy.ok_or("An agent starts with a level.")?;
    agents::folder_stays(place)?;
    let mut s = shared.lock();
    not_stopped(&s, id)?;
    if let Some(by) = by {
        // Read here, as the person may have lowered it since the Concierge asked.
        let upto = s.agents.get(by).and_then(|c| c.autonomy);
        if upto.is_none_or(|upto| level > upto) {
            return Err(ABOVE_CONCIERGE.into());
        }
    }
    let tag = match from {
        Some(from) => s.agents.wake(id, start, from),
        None => s.agents.begin(id, start),
    }
    .map_err(|e| format!("couldn't save the agent: {e}"))?;
    Ok((s.agents.output(id), tag))
}

/// Clear the quarantine mark of `adapter`'s program when it is its publisher's own, or say why it
/// can't run. Before anything runs the program, which would wait on Gatekeeper while it is marked.
fn approve_runtime(shared: &Shared, adapter: &dyn adapters::Adapter) -> Result<(), String> {
    if let quarantine::Approved::Cleared(file) = quarantine::approve(adapter.name(), &shared.path)?
    {
        let _ = shared.lock().record(
            json!({"kind": "runtime.unquarantined", "runtime": adapter.name(), "file": file.to_string_lossy()}),
        );
    }
    Ok(())
}

/// What `adapter`'s agent runs on: the saved `account`, or None for this Mac's own login. An
/// account that can't run it is an error, never another login.
fn login_for(
    shared: &Shared,
    adapter: &dyn adapters::Adapter,
    account: Option<&AccountId>,
) -> Result<Option<adapters::Login>, String> {
    let Some(account) = account else {
        return adapter.check(&shared.path).map(|()| None);
    };
    // The runtime's own check is of this Mac's login, so only that it is installed is asked.
    let on = |d: &str| Path::new(d).join(adapter.name()).is_file();
    if !shared.path.split(':').any(on) {
        return Err(format!("{} isn't installed on this Mac.", adapter.name()));
    }
    session::agent_login(&shared.accounts, account, adapter.name())
        .map(Some)
        .map_err(|e| e.to_string())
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
    match serde_json::from_value(Value::Object(params.clone())) {
        Ok(start) => run_agent(shared, id, start, by, None),
        Err(_) => (
            State::Failed,
            "agent.start sends name, project, folder and prompt".into(),
        ),
    }
}

/// [`start_agent`], once its request is read. With `from`, an agent that ended, it is that agent
/// started again, going on with its conversation.
fn run_agent(
    shared: &Arc<Shared>,
    id: &str,
    mut start: Start,
    by: Option<&str>,
    from: Option<Agent>,
) -> (State, String) {
    let place = match agents::real_folder(&start.folder) {
        // A saved agent's folder was a real path when it started; one that is a link now isn't it.
        Ok(f) if (by.is_some() || from.is_some()) && f.path != start.folder => {
            return (State::Failed, agents::FOLDER_MOVED.into())
        }
        Ok(f) => f,
        Err(e) => return (State::Failed, e),
    };
    start.folder = place.path.clone();
    let Some(adapter) = adapters::adapter(&start.runtime) else {
        return (
            State::Failed,
            format!("no adapter runs {:?}", start.runtime),
        );
    };
    if let Err(e) = approve_runtime(shared, adapter) {
        return (State::Failed, e);
    }
    let login = match login_for(shared, adapter, start.account.as_ref()) {
        Ok(l) => l,
        Err(e) => return (State::Failed, e),
    };
    let (output, tag) = match begin_start(shared, id, &start, &place, by, from.as_ref()) {
        Ok(begun) => begun,
        Err(why) => return (State::Failed, why),
    };
    let resume = from.as_ref().and_then(|from| from.session.as_deref());
    let first = from.as_ref().map_or(id, tasks::first_id);
    // One that can't be read counts as reserved, and is refused at each call until it can.
    let kept = crate::reserved::kept_for(shared.lock().yoke(), first);
    let want = adapters::Want {
        login: login.as_ref(),
        tools: agents::tools_for(start.role, !matches!(kept, Ok(None))),
        ..start.want(id, resume)
    };
    let launch = match adapter.launch(output.parent().expect("in a folder"), &want) {
        Ok(l) => l,
        Err(e) => {
            let _ = shared.lock().agents.set(id, Life::Exited, None, None);
            return (State::Failed, e);
        }
    };
    if let Err(e) = agents::folder_stays(&place) {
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
    let cancelled =
        s.start_cancelled(id) || s.agents.get(id).is_some_and(|a| a.life == Life::Stopped);
    if let Err(e) = s.agents.set(id, Life::Running, Some(pid), None) {
        eprintln!("yoked: couldn't save agent {id}: {e}");
    }
    let agent = s.agents.get(id).cloned().expect("just saved");
    let _ = s.record(
        json!({"kind": "agent.started", "agent": id, "name": agent.name, "project": agent.project}),
    );
    // A Stop that came while it was being spawned didn't see it running: it ends now.
    let late = s.start_stopped(id);
    drop(s);
    if late || cancelled {
        let (ended, left) = stop_agent(shared, id);
        if ended == State::Failed {
            stop_again(shared, id.to_string(), sp);
        } else {
            // No thread waits for this one: reaped here, so it isn't left a zombie.
            let _ = sp.child.kill();
            let _ = sp.child.wait();
        }
        let why = match ended {
            State::Failed => return (State::Failed, left),
            _ if late => ALL_STOPPED,
            _ => CANCELLED,
        };
        return (State::Failed, why.into());
    }
    // Its tools answer the same, asked on its connection or over its own stdin and stdout, each by
    // its level at the time of the ask.
    let served = agents::Served::new(agent.clone(), Arc::new(NodeTools(shared.clone())));
    // An agent already gone fails this write; its exit is recorded below all the same.
    if let Ok(live) = Live::open(Session::new(adapter.protocol(&want)), sp.stdin.clone()) {
        let live = Arc::new(live);
        let _ = live.send(&start.prompt);
        let mine: Arc<dyn Lowers> = live.clone();
        shared
            .talks()
            .insert(id.to_string(), (mine.clone(), want.access));
        let (sh, who, stdin, stdout) = (shared.clone(), agent.clone(), sp.stdin, sp.stdout);
        let served = served.clone();
        // one-shot: reads one agent's output until its last process closes it.
        std::thread::spawn(move || {
            let _ = live.pump(stdout, |event| match event {
                Event::Call { id, tool, args } => {
                    let (to, call) = (live.clone(), id.clone());
                    let later = move |m: Message| {
                        let _ = to.answer(&call, agents::as_tool_result(&m));
                    };
                    if let Some(m) = served.call(id.clone(), tool, args, later) {
                        let _ = live.answer(&id, agents::as_tool_result(&m));
                    }
                }
                event => heard(&sh, &who, &stdin, event),
            });
            // Only its own: a later start of this id may have put its own in place.
            let mut talks = sh.talks();
            if talks
                .get(&who.id)
                .is_some_and(|(t, _)| Arc::ptr_eq(t, &mine))
            {
                talks.remove(&who.id);
            }
        });
    }
    let conn = sp.conn;
    // one-shot: serves one agent's connection until the agent closes it.
    std::thread::spawn(move || agents::serve_agent(conn, served));
    let sh = shared.clone();
    let id2 = id.to_string();
    // one-shot: waits for one agent's exit.
    std::thread::spawn(move || {
        let code = sp.child.wait().ok().and_then(|st| st.code());
        let mut s = sh.lock();
        // What a failed Stop left keeps the row's Stop, and global Stop, until nothing of it runs.
        let life = if s.agents.left_by_stop(&id2) {
            Life::Running
        } else {
            Life::Exited
        };
        let _ = s.agents.set(&id2, life, None, code);
        let _ = s.record(json!({"kind": "agent.exited", "agent": id2, "name": agent.name, "project": agent.project, "code": code}));
    });
    (State::Done, id.to_string())
}

/// How long [`stop_again`] waits between Stops.
const STOP_AGAIN: Duration = Duration::from_secs(1);

/// Go on stopping agent `id`, which was stopped while it started, after a Stop that failed, until
/// one ends all of it. Its own process may be all that leads to something else it started, so it
/// isn't killed alone. It was sent nothing to do, and `sp` keeps its pipes open, so it doesn't end by
/// itself for want of them and leave that behind.
fn stop_again(shared: &Arc<Shared>, id: String, sp: agents::Spawned) {
    let shared = shared.clone();
    shared.lock().ending.insert(id.clone());
    // one-shot: ends one agent, and with it.
    std::thread::spawn(move || {
        // All of it: a closure takes only the fields it names, and the pipes would close.
        let mut sp = sp;
        loop {
            std::thread::sleep(STOP_AGAIN);
            // One can find nothing, as when a listing leaves the agent out, while it still runs. Its
            // own process is reaped only after a Stop that didn't fail: until then no other can be
            // given its pid.
            if stop_agent(&shared, &id).0 != State::Failed
                && !matches!(sp.child.try_wait(), Ok(None))
            {
                break;
            }
        }
        shared.lock().ending.remove(&id);
    });
}

/// `agent.message`: start an agent that ended again, as request `id`, with the message as its next
/// turn. It runs as any agent does: one turn, then it ends.
fn wake_agent(shared: &Arc<Shared>, id: &str, params: &Map<String, Value>) -> (State, String) {
    let gone = || (State::Failed, "That agent is gone.".to_string());
    let Ok(wake) = serde_json::from_value::<agents::Wake>(Value::Object(params.clone())) else {
        return gone();
    };
    let Some(from) = shared.lock().agents.get(&wake.agent).cloned() else {
        return gone();
    };
    run_agent(shared, id, wake.start(&from), None, Some(from))
}

/// Record what an agent's runtime said, for every attached client, with any secret it quotes
/// hidden: a refused command line or a runtime's error can carry a token. Once its turn has
/// ended, or it can't take one, its stdin closes and the runtime ends.
fn heard(shared: &Arc<Shared>, a: &Agent, stdin: &agents::Stdin, event: Event) {
    let (kind, mut body) = match event {
        Event::TurnEnded { outcome, text } => {
            stdin.close();
            let outcome = format!("{outcome:?}").to_lowercase();
            ("agent.turn", json!({"outcome": outcome, "text": text}))
        }
        Event::Broken(mut why) => {
            stdin.close();
            // Closing its stdin lets the running turn finish: one that kept more access than its
            // level allows is ended now, and the log says when that isn't certain.
            if why.starts_with(adapters::LOWER_REFUSED) {
                if let Some(left) = unconfirmed_stop(stop_agent(shared, &a.id).0, &a.name) {
                    why = format!("{why} {left}");
                }
            }
            ("agent.broken", json!({"text": why}))
        }
        Event::Refused(what) => ("agent.refused", json!({"text": what})),
        Event::Session(session) => {
            if let Err(e) = shared.lock().agents.set_session(&a.id, &session) {
                eprintln!("yoked: couldn't save agent {}: {e}", a.id);
            }
            return;
        }
        // A tool call is answered where it is read, not logged.
        Event::Ready
        | Event::TurnStarted
        | Event::Delta(_)
        | Event::Text(_)
        | Event::Call { .. } => return,
    };
    body["text"] = crate::secrets::redact(body["text"].as_str().unwrap_or_default()).into();
    body["kind"] = kind.into();
    body["agent"] = a.id.clone().into();
    body["name"] = a.name.clone().into();
    body["project"] = a.project.clone().into();
    let _ = shared.lock().record(body);
}

/// The id of the agent `by` starts as request `id`.
fn started_id(by: &Agent, id: &str) -> String {
    format!("{}-{id}", by.id)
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

    fn take(&self, by: &Agent, task: &str) -> Result<(), String> {
        work::take(&self.0, by, task)
    }

    fn finish(&self, by: &Agent, task: &str) -> Result<(), String> {
        work::finish(&self.0, by, task)
    }

    fn for_person(
        &self,
        by: &Agent,
        tool: &str,
        params: &Map<String, Value>,
    ) -> Result<Value, String> {
        let waits = (tasks::TAKEN_WITHIN, tasks::ANSWERED_WITHIN);
        tasks::ask(&self.0, by, tool, params, waits)
    }

    fn used(&self, by: &Agent, id: &str) -> Option<bool> {
        let id = started_id(by, id);
        let s = self.0.lock();
        let live = s.agents.live().iter().any(|a| a.id == id);
        (live || s.agents.get(&id).is_some() || s.has_request(&id)).then_some(live)
    }

    /// A Concierge's start runs as `agent.start` does, once by its id, refused while everything
    /// is stopped, in the Concierge's own project and folder as a plain agent; only within the
    /// start budget.
    fn start(&self, by: &Agent, id: &str, name: &str, prompt: &str) -> Result<String, String> {
        let id = started_id(by, id);
        let taken = {
            let s = self.0.lock();
            if s.has_request(&id) {
                // Sent again: answered as before, below, without spending the budget again. Once
                // the node has forgotten the request, an agent left under that id doesn't make
                // this the same start, so it is counted.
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
