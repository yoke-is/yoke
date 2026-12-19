//! `yoked`: the seed of a Yoke node (Alex's "Yoke nodes" design), one per account on a Mac, run
//! by launchd. It keeps a numbered log of what agents leave for the app, runs requests once each
//! by id, remembers Stop, and is reached through its local socket, or over SSH through
//! `yoked call` ([`call`]). It starts and stops agents itself ([`agents`]): `agent.start`,
//! `agent.stop` (the agent's whole process tree, [`tree`]) and `agent.list`, and global `stop`
//! ends every agent it runs. Its kitchen and file-watch handlers are interim: they do what the
//! app's SSH scripts do today, for agents still run by kitchen.

pub mod agents;
pub mod call;
pub mod contract;
pub mod done;
pub mod key;
pub mod kitchen;
pub mod log;
pub mod server;
pub mod tree;
pub mod watch;

use crate::adapters::{Event, Live};
use agents::{Agent, Life, Outcome, Start};
use done::State;
use serde_json::{json, Map, Value};
use server::Server;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// The full scan that backs up the folder watch.
pub const SCAN_EVERY: Duration = Duration::from_secs(60);
/// How often `kitchen status` is read.
pub const STATUS_EVERY: Duration = Duration::from_secs(10);

pub use contract::Machine;

/// What every connection to `yoked` shares.
pub struct Shared {
    pub server: Mutex<Server>,
    pub kitchen: Arc<dyn kitchen::Kitchen>,
    /// The PATH agents start with: where `claude` and the tools it runs are found.
    pub path: String,
    /// How long a stopped agent's processes get to exit before they are killed.
    pub grace: Duration,
}

impl Shared {
    pub fn lock(&self) -> MutexGuard<'_, Server> {
        self.server.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Run a request [`Server::handle`] took, without the server held: how it ended.
pub fn run(
    shared: &Arc<Shared>,
    id: &str,
    method: &str,
    params: &Map<String, Value>,
) -> (State, String) {
    match method {
        "agent.start" => start_agent(shared, id, params),
        "agent.send" => {
            let field = |name| params.get(name).and_then(Value::as_str).unwrap_or("");
            send_to_agent(shared, field("agent"), field("text"))
        }
        "agent.stop" => {
            let agent = params.get("agent").and_then(Value::as_str).unwrap_or("");
            stop_agent(shared, agent)
        }
        "stop" => {
            let (state, text) = server::run("stop", shared.kitchen.as_ref());
            let running = shared.lock().agents.running();
            let mut left = Vec::new();
            for a in &running {
                if let (State::Failed, _) = stop_agent(shared, &a.id) {
                    left.push(a.name.clone());
                }
            }
            if left.is_empty() {
                let text = format!("{text} Stopped {} agents.", running.len());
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

/// `agent.stop`: end the agent's whole process tree. The outcome is the response's result; it
/// fails only when some process of the agent still runs.
fn stop_agent(shared: &Arc<Shared>, id: &str) -> (State, String) {
    let found = shared.lock().agents.get(id).cloned();
    let (outcome, ended) = agents::stop(found.as_ref(), shared.grace);
    let name = serde_json::to_value(outcome).expect("serializable");
    let name = name.as_str().unwrap_or("");
    if let Some(a) = found.filter(|_| outcome == Outcome::Cancelled) {
        let mut s = shared.lock();
        let _ = s.agents.set(id, Life::Stopped, None, None);
        let _ = s.record(json!({"kind": "agent.stopped", "agent": id, "name": a.name, "project": a.project, "ended": ended}));
    }
    if ended {
        (State::Done, name.to_string())
    } else {
        (
            State::Failed,
            format!("{name}: some of its processes didn't end"),
        )
    }
}

/// `agent.send`: give a running agent another message. Done means the agent's runtime has it or
/// that it waits behind the turn running now; `agent.turn` says how its turn ended.
fn send_to_agent(shared: &Shared, id: &str, text: &str) -> (State, String) {
    let live = shared.lock().agents.live(id);
    match live.map(|l| l.send(text)) {
        Some(Ok(())) => (State::Done, "queued".into()),
        Some(Err(e)) => (State::Failed, format!("couldn't reach the agent: {e}")),
        None => (State::Failed, "That agent isn't running here.".into()),
    }
}

/// Record what an agent's runtime said, for every attached client.
fn heard(shared: &Shared, a: &Agent, pid: i32, event: Event) {
    let (kind, mut body) = match event {
        Event::Session(session) => {
            if let Err(e) = shared.lock().agents.set_session(&a.id, session) {
                eprintln!("yoked: couldn't save agent {}: {e}", a.id);
            }
            return;
        }
        Event::TurnEnded { outcome, text } => {
            let outcome = format!("{outcome:?}").to_lowercase();
            ("agent.turn", json!({"outcome": outcome, "text": text}))
        }
        Event::Refused(what) => ("agent.refused", json!({"text": what})),
        Event::Broken(why) => ("agent.broken", json!({"text": why})),
        Event::Ready | Event::TurnStarted | Event::Text(_) => return,
    };
    body["kind"] = kind.into();
    body["agent"] = a.id.clone().into();
    body["name"] = a.name.clone().into();
    body["project"] = a.project.clone().into();
    let _ = shared.lock().record(body);
    // It can never take a message, so it doesn't stay up looking like it might.
    if kind == "agent.broken" {
        tree::end(pid, shared.grace);
    }
}

/// `agent.start`: spawn the agent as its request `id`, with its per-agent connection served on a
/// thread of its own and its exit recorded when it comes.
fn start_agent(shared: &Arc<Shared>, id: &str, params: &Map<String, Value>) -> (State, String) {
    let start: Start = match serde_json::from_value(Value::Object(params.clone())) {
        Ok(s) => s,
        Err(_) => {
            return (
                State::Failed,
                "agent.start sends name, project, folder and prompt".into(),
            )
        }
    };
    let session = match agents::session(&start) {
        Ok(s) => s,
        Err(e) => return (State::Failed, e),
    };
    let launch = session.launch();
    let output = {
        let mut s = shared.lock();
        if let Err(e) = s.agents.begin(id, &start) {
            return (State::Failed, format!("couldn't save the agent: {e}"));
        }
        s.agents.output(id)
    };
    let spawned = agents::spawn(&launch, Path::new(&start.folder), &output, &shared.path, id);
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
    if late {
        stop_agent(shared, id);
        return (State::Failed, server::STOPPED.into());
    }
    // An agent that is already gone fails these writes, and its exit is recorded below.
    if let Ok(live) = Live::open(session, sp.stdin) {
        let live = Arc::new(live);
        let _ = live.send(&start.prompt);
        shared.lock().agents.set_live(id, live.clone());
        let (sh, who, stdout) = (shared.clone(), agent.clone(), sp.stdout);
        // one-shot: reads one agent's output until it exits.
        std::thread::spawn(move || {
            let _ = live.pump(stdout, |event| heard(&sh, &who, pid, event));
        });
    }
    let sh = shared.clone();
    let conn = sp.conn;
    let who = agent.clone();
    // one-shot: serves one agent's connection until the agent closes it.
    std::thread::spawn(move || {
        agents::serve_agent(conn, who, |ev| {
            let _ = sh.lock().record(ev);
        })
    });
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
