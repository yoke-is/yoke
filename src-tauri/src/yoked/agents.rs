//! The agents this node runs itself. Each starts as the leader of a session of its own, with its
//! output in `agents/<id>/output.log` and one end of a socket pair on fd 3: its per-agent
//! connection. That socket has no path, so no other process can open it; the node's end is
//! close-on-exec, so no agent started later inherits it. What arrives on it is that agent's
//! alone: the connection says who it is, and nothing an agent sends can name another.
//!
//! `agents.json` says what each agent is. An agent is written `starting` before it is spawned and
//! `running`, with its pid, after; one still `starting` when the node starts again may or may not
//! have been spawned, so it becomes `unconfirmed` and is never started again.

use super::contract::{self, Message};
use super::log::now_secs;
use super::tree;
use crate::adapters::{adapter, Access, Launch, Live, Session, Spec, Vendor};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, ChildStdout, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

/// The fd an agent finds its per-agent connection on, also named in `YOKE_NODE_FD`.
pub const AGENT_FD: i32 = 3;
/// What an agent may ask on its per-agent connection.
pub const AGENT_TOOLS: &[&str] = &["whoami", "report"];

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
    pub life: Life,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<i32>,
    /// Its runtime's id for the conversation, which outlives the process.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    pub at: u64,
}

/// How a Stop of one agent ended, as the spec names the four.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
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
}

fn claude() -> String {
    "claude".into()
}

/// A session with the runtime `s` names. Every agent gets its own folder and no more: raising what
/// an agent may do needs the person, so a request can't ask for it.
pub fn session(s: &Start) -> Result<Session, String> {
    let vendor = Vendor::named(&s.runtime)
        .ok_or_else(|| format!("This Mac's Yoke node doesn't run {:?} agents.", s.runtime))?;
    let spec = Spec {
        folder: PathBuf::from(&s.folder),
        access: Access::Folder,
        model: s.model.clone(),
        resume: None,
    };
    Ok(Session::new(adapter(vendor, spec)))
}

impl Start {
    pub fn check(&self) -> Result<(), String> {
        if !contract::valid_id(&self.name) {
            return Err("an agent's name is 1 to 64 of A-Z, a-z, 0-9, _ and -".into());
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
        session(self).map(drop)
    }
}

pub struct Agents {
    dir: PathBuf,
    by_id: BTreeMap<String, Agent>,
    /// The running agents this node can talk to: the ones it started since it started itself.
    live: BTreeMap<String, Arc<Live<ChildStdin>>>,
}

impl Agents {
    /// `dir` is `yoked`'s folder; the agents' files go in `dir/agents/`.
    pub fn open(dir: &Path) -> io::Result<Agents> {
        let dir = dir.join("agents");
        fs::create_dir_all(&dir)?;
        let mut by_id: BTreeMap<String, Agent> = match fs::read(dir.join("agents.json")) {
            Ok(b) => serde_json::from_slice(&b).unwrap_or_default(),
            Err(e) if e.kind() == io::ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => return Err(e),
        };
        for a in by_id.values_mut() {
            match a.life {
                Life::Starting => a.life = Life::Unconfirmed,
                // Still running from before the node restarted: it can still be stopped by pid,
                // as long as that pid still leads the agent's own session.
                Life::Running if !a.pid.is_some_and(still_ours) => a.life = Life::Exited,
                _ => {}
            }
        }
        let a = Agents {
            dir,
            by_id,
            live: BTreeMap::new(),
        };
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

    pub fn list(&self) -> Vec<Agent> {
        let mut all: Vec<Agent> = self.by_id.values().cloned().collect();
        // Nothing waits for the exit of an agent left from before the node restarted.
        for a in all.iter_mut().filter(|a| a.life == Life::Running) {
            if !self.live.contains_key(&a.id) && !a.pid.is_some_and(still_ours) {
                a.life = Life::Exited;
            }
        }
        all
    }

    pub fn live(&self, id: &str) -> Option<Arc<Live<ChildStdin>>> {
        self.live.get(id).cloned()
    }

    pub fn set_live(&mut self, id: &str, live: Arc<Live<ChildStdin>>) {
        self.live.insert(id.into(), live);
    }

    pub fn set_session(&mut self, id: &str, session: String) -> io::Result<()> {
        if let Some(a) = self.by_id.get_mut(id) {
            a.session = Some(session);
        }
        self.save()
    }

    /// Every agent still running.
    pub fn running(&self) -> Vec<Agent> {
        self.by_id
            .values()
            .filter(|a| a.life == Life::Running)
            .cloned()
            .collect()
    }

    pub fn output(&self, id: &str) -> PathBuf {
        self.dir.join(id).join("output.log")
    }

    /// Record `id` as `starting`, flushed, before anything is spawned.
    pub fn begin(&mut self, id: &str, s: &Start) -> io::Result<()> {
        self.by_id.insert(
            id.into(),
            Agent {
                id: id.into(),
                name: s.name.clone(),
                project: s.project.clone(),
                folder: s.folder.clone(),
                runtime: s.runtime.clone(),
                life: Life::Starting,
                pid: None,
                code: None,
                session: None,
                at: now_secs(),
            },
        );
        self.save()
    }

    pub fn set(
        &mut self,
        id: &str,
        life: Life,
        pid: Option<i32>,
        code: Option<i32>,
    ) -> io::Result<()> {
        if life != Life::Running {
            self.live.remove(id);
        }
        if let Some(a) = self.by_id.get_mut(id) {
            // A stopped agent stays stopped, whatever its exit says after.
            if a.life == Life::Stopped && life == Life::Exited {
                a.code = code;
            } else {
                a.life = life;
                a.pid = pid.or(a.pid);
                a.code = code;
            }
            a.at = now_secs();
        }
        self.save()
    }
}

/// Whether `pid` still runs and leads a session of its own, as an agent this node started does.
fn still_ours(pid: i32) -> bool {
    // SAFETY: getsid has no preconditions.
    tree::running(pid) && unsafe { libc::getsid(pid) } == pid
}

/// A spawned agent: its process and the node's end of its per-agent connection.
pub struct Spawned {
    pub child: std::process::Child,
    pub conn: UnixStream,
    pub stdin: ChildStdin,
    pub stdout: BufReader<Logged>,
}

/// An agent's stdout, with a copy of what is read from it kept in its output file.
pub struct Logged {
    from: ChildStdout,
    to: fs::File,
}

impl Read for Logged {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.from.read(buf)?;
        // The agent goes on without the copy, as on a full disk.
        let _ = self.to.write_all(&buf[..n]);
        Ok(n)
    }
}

/// Start `launch` in `folder` as the leader of a new session, its output appended to
/// `output`, its per-agent connection on fd 3, and `path` as its PATH.
pub fn spawn(
    launch: &Launch,
    folder: &Path,
    output: &Path,
    path: &str,
    agent: &str,
) -> io::Result<Spawned> {
    fs::create_dir_all(output.parent().expect("output is in a folder"))?;
    let out = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(output)?;
    let err = out.try_clone()?;
    // Both ends are close-on-exec; only the child's copy on fd 3 survives its exec.
    let (node_end, agent_end) = UnixStream::pair()?;
    let raw = {
        use std::os::fd::AsRawFd;
        agent_end.as_raw_fd()
    };
    let mut cmd = Command::new(launch.program);
    for name in launch.unset {
        cmd.env_remove(name);
    }
    cmd.args(&launch.args)
        .current_dir(folder)
        .env("PATH", path)
        .env("YOKE_NODE_FD", AGENT_FD.to_string())
        .env("YOKE_AGENT", agent)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(err);
    // SAFETY: only async-signal-safe calls (setsid, dup2, close) run between fork and exec.
    unsafe {
        cmd.pre_exec(move || {
            if libc::setsid() < 0 {
                return Err(io::Error::last_os_error());
            }
            // dup2 clears close-on-exec on the copy.
            if libc::dup2(raw, AGENT_FD) < 0 {
                return Err(io::Error::last_os_error());
            }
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
    let stdin = child.stdin.take().expect("stdin piped");
    let from = child.stdout.take().expect("stdout piped");
    Ok(Spawned {
        child,
        conn: node_end,
        stdin,
        stdout: BufReader::new(Logged { from, to: out }),
    })
}

/// One request on an agent's per-agent connection, answered as `agent` in `project` whatever
/// it names. `report` is handed to `on_report`.
pub fn answer(
    agent: &Agent,
    id: &str,
    method: &str,
    params: &Map<String, Value>,
    on_report: &mut dyn FnMut(Value),
) -> Message {
    if !AGENT_TOOLS.contains(&method) {
        return Message::error(id, &format!("{method:?} isn't one of this agent's tools."));
    }
    // Who it is comes from the connection: a request that names anyone is refused, not trusted.
    if params.contains_key("agent") || params.contains_key("project") {
        return Message::error(id, "An agent's connection speaks only for itself.");
    }
    match method {
        "whoami" => Message::ok(
            id,
            json!({"agent": agent.id, "name": agent.name, "project": agent.project}),
        ),
        _ => {
            let text = params.get("text").and_then(Value::as_str).unwrap_or("");
            on_report(json!({
                "kind": "agent.report",
                "agent": agent.id,
                "name": agent.name,
                "project": agent.project,
                "text": text,
            }));
            Message::ok(id, json!({}))
        }
    }
}

/// Serve `agent`'s per-agent connection until the agent closes it.
pub fn serve_agent(conn: UnixStream, agent: Agent, mut on_report: impl FnMut(Value)) {
    let Ok(mut out) = conn.try_clone() else {
        return;
    };
    let _ = conn.set_read_timeout(None);
    let _ = out.set_write_timeout(Some(contract::OFFLINE_AFTER));
    let mut reader = BufReader::new(conn);
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => return,
            Ok(_) if line.len() > contract::MAX_LINE => return,
            Ok(_) => {}
        }
        let reply = match Message::parse(line.trim()) {
            Ok(Message::Request { id, method, params }) => {
                answer(&agent, &id, &method, &params, &mut on_report)
            }
            Ok(_) => continue,
            Err(e) => Message::error("-", &e),
        };
        let mut l = reply.to_line();
        l.push('\n');
        if out.write_all(l.as_bytes()).is_err() {
            return;
        }
    }
}

/// End `a`'s whole process tree: its four-way outcome, and whether nothing of it runs after.
/// An agent that already exited may have left processes in its session; those end too.
pub fn stop(a: Option<&Agent>, grace: Duration) -> (Outcome, bool) {
    let Some(a) = a else {
        return (Outcome::NotFound, true);
    };
    if matches!(a.life, Life::Unconfirmed | Life::Starting) {
        return (Outcome::Unconfirmed, true);
    }
    let Some(pid) = a.pid else {
        return (Outcome::AlreadyFinished, true);
    };
    if a.life == Life::Running && still_ours(pid) {
        return (Outcome::Cancelled, tree::end(pid, grace));
    }
    // The kernel never gives out a pid still in use as a session's id, so the session `pid`
    // is still this agent's.
    let ended = !tree::session_runs(pid) || tree::end(pid, grace);
    (Outcome::AlreadyFinished, ended)
}
