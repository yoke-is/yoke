//! Fix with Claude: a Claude Code session that helps the person bring one project's agents back.
//! It runs in Yoke's terminal drawer, or in Terminal.
//!
//! - It is started as an exact program with exact arguments, in a folder made for it and with an
//!   environment written here ([`Launch`]). No shell, nothing the person or their agents set up,
//!   and nothing of Yoke's own environment.
//! - It can read that folder and call the tools of `repair_tools`, over a socket in that folder.
//! - That Claude Code keeps to this isn't taken from its flags: `check` tries it on this Mac, with
//!   the very program that would run, and only one that passed is ever started.
//! - One at a time for each project's agents, and none while everything is stopped. A Stop, a
//!   cancel and quitting Yoke end it and everything it started.

mod check;

use crate::agents_start::{self, Progress};
use crate::bridge::KitchenBridge;
use crate::quote::{sh_join, sh_quote};
use crate::repair_tools::{Repairs, Tools};
use crate::stop::Stop;
use crate::store::{KitchenRef, LOCAL};
use crate::terminal::{Event, Sink, Terminals};
use crate::yoked::tree;
use serde::Serialize;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::net::Shutdown;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// How long the session has to leave by itself before it is killed.
const GRACE: Duration = Duration::from_millis(800);
/// How often a session's own threads look whether it is over.
const LOOK_AGAIN: Duration = Duration::from_millis(100);
/// How long Terminal has to open and run the session's file.
const TERMINAL_OPENS: Duration = Duration::from_secs(120);

const PROBLEM: &str = "problem.md";
const RULES: &str = "rules.md";
const TOOLS: &str = "tools.json";
const SOCKET: &str = "tools.sock";
const COMMAND: &str = "fix-with-claude.command";
const PID: &str = "pid";

/// The name of Yoke's tools in the session.
const SERVER: &str = "yoke";
const ASK: &str = "Read problem.md in this folder and run Yoke's checks. Then tell me in plain words what keeps this project's agents from starting, and help me fix it.";

/// Everything a session is started with.
#[derive(Debug, Clone, PartialEq)]
pub struct Launch {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub folder: PathBuf,
}

impl Launch {
    /// `claude` in the repair folder `folder`, with the sign-in kept under `home`. `tag` marks
    /// every process it starts, so that all of them can be ended.
    fn new(claude: &Path, folder: &Path, home: &Path, tag: &str) -> Launch {
        let text = |p: &Path| p.display().to_string();
        let mut allowed = vec!["Read".to_string()];
        let tools = crate::repair_tools::specs();
        allowed.extend(tools.iter().map(|t| format!("mcp__{SERVER}__{}", t.name)));
        let args = [
            "--mcp-config",
            &text(&folder.join(TOOLS)),
            "--strict-mcp-config",
            "--restricted",
            "--setting-sources",
            "",
            "--disable-slash-commands",
            "--no-chrome",
            // Explicit, as the restricted mode still offers tools that write and start agents.
            "--tools",
            "Read",
            "--allowedTools",
            &allowed.join(","),
            "--permission-mode",
            "default",
            "--append-system-prompt-file",
            &text(&folder.join(RULES)),
            ASK,
        ];
        let user = user();
        let env = [
            ("HOME", text(home)),
            ("USER", user.clone()),
            ("LOGNAME", user),
            ("PATH", "/usr/bin:/bin:/usr/sbin:/sbin".into()),
            ("LANG", "en_US.UTF-8".into()),
            ("TERM", "xterm-256color".into()),
            // One key there opens a new session without any of these limits.
            ("CLAUDE_CODE_DISABLE_AGENT_VIEW", "1".into()),
            ("CLAUDE_CODE_DISABLE_FILE_MENTIONS", "1".into()),
            ("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1".into()),
            // It stays the version that was checked.
            ("DISABLE_AUTOUPDATER", "1".into()),
            (tree::AGENT_VAR, tag.into()),
        ];
        Launch {
            program: claude.into(),
            args: args.map(String::from).to_vec(),
            env: env.map(|(k, v)| (k.to_string(), v)).to_vec(),
            folder: folder.into(),
        }
    }

    /// The same as a file that Terminal runs. It says its process id first, and starts nothing
    /// once the session was ended, which takes the file away.
    fn command_file(&self) -> String {
        let env = self.env.iter().map(|(k, v)| format!("{k}={v}"));
        let mut line = vec!["/usr/bin/env".to_string(), "-i".into()];
        line.extend(env);
        line.push(self.program.display().to_string());
        line.extend(self.args.iter().cloned());
        format!(
            "#!/bin/sh\ncd {} || exit 1\necho $$ > {PID}\n[ -e {COMMAND} ] || exit 1\nexec {}\n",
            sh_quote(&self.folder.display().to_string()),
            sh_join(&line)
        )
    }
}

/// The name this process's user signs in to the Mac with.
fn user() -> String {
    // SAFETY: getpwuid returns a pointer into static storage or null; it is read at once.
    unsafe {
        let pw = libc::getpwuid(libc::getuid());
        if pw.is_null() || (*pw).pw_name.is_null() {
            return String::new();
        }
        std::ffi::CStr::from_ptr((*pw).pw_name)
            .to_string_lossy()
            .into_owned()
    }
}

/// Write `text` to a new file `name` in `folder` that only this user can open.
fn write_private(folder: &Path, name: &str, mode: u32, text: &str) -> std::io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    let mut file = (options.write(true).create_new(true).mode(mode)).open(folder.join(name))?;
    // Whatever this process's umask took away.
    file.set_permissions(std::fs::Permissions::from_mode(mode))?;
    file.write_all(text.as_bytes())
}

/// What answers the session's calls: a tool's name and its arguments in, its answer out.
type Answer = Arc<dyn Fn(&str, &Value) -> Value + Send + Sync>;

/// Yoke's tools as an MCP server on a socket in the repair folder, until it is dropped. The
/// session reaches it through `nc`, which every Mac has.
struct Served {
    over: Arc<AtomicBool>,
    streams: Arc<Mutex<Vec<UnixStream>>>,
    socket: PathBuf,
}

/// Listen at `SOCKET` in `folder`, reached through a short link: macOS refuses a socket path over
/// 103 bytes, which a person's folder can be.
fn bind(folder: &Path) -> std::io::Result<UnixListener> {
    let short = tempfile::Builder::new().prefix("yoke").tempdir_in("/tmp")?;
    let link = short.path().join("f");
    std::os::unix::fs::symlink(folder, &link)?;
    UnixListener::bind(link.join(SOCKET))
}

fn serve(folder: &Path, answer: Answer) -> std::io::Result<Served> {
    // Found from the session's own folder, as a socket's whole path has a short limit.
    let server = json!({"command": "/usr/bin/nc", "args": ["-U", SOCKET]});
    let config = json!({"mcpServers": {SERVER: server}});
    write_private(folder, TOOLS, 0o600, &config.to_string())?;
    let socket = folder.join(SOCKET);
    let listener = bind(folder)?;
    listener.set_nonblocking(true)?;
    let served = Served {
        over: Arc::default(),
        streams: Arc::default(),
        socket,
    };
    let (over, streams) = (Arc::clone(&served.over), Arc::clone(&served.streams));
    // one-shot: ends with its session
    std::thread::spawn(move || {
        while !over.load(Ordering::SeqCst) {
            let Ok((stream, _)) = listener.accept() else {
                std::thread::sleep(LOOK_AGAIN);
                continue;
            };
            let (Ok(()), Ok(kept)) = (stream.set_nonblocking(false), stream.try_clone()) else {
                continue;
            };
            {
                let mut streams = streams.lock().unwrap_or_else(|e| e.into_inner());
                streams.push(kept);
            }
            // Ended between the accept and the push.
            if over.load(Ordering::SeqCst) {
                let _ = stream.shutdown(Shutdown::Both);
            }
            let answer = Arc::clone(&answer);
            // one-shot: ends with its session
            std::thread::spawn(move || talk(stream, &answer));
        }
    });
    Ok(served)
}

impl Drop for Served {
    fn drop(&mut self) {
        self.over.store(true, Ordering::SeqCst);
        let streams = self.streams.lock().unwrap_or_else(|e| e.into_inner());
        for stream in streams.iter() {
            let _ = stream.shutdown(Shutdown::Both);
        }
        let _ = std::fs::remove_file(&self.socket);
    }
}

/// Answer one connection's JSON-RPC lines until it ends.
fn talk(stream: UnixStream, answer: &Answer) {
    let Ok(out) = stream.try_clone() else {
        return;
    };
    let out = Arc::new(Mutex::new(out));
    let say = |out: &Mutex<UnixStream>, reply: Value| {
        let mut out = out.lock().unwrap_or_else(|e| e.into_inner());
        let _ = writeln!(out, "{reply}");
    };
    for line in BufReader::new(stream).lines().map_while(Result::ok) {
        let asked: Value = serde_json::from_str(&line).unwrap_or_default();
        // A notification wants no answer.
        let Some(id) = asked.get("id").cloned() else {
            continue;
        };
        let reply = |result: Value| json!({"jsonrpc": "2.0", "id": id, "result": result});
        match asked["method"].as_str().unwrap_or_default() {
            "initialize" => {
                let version = asked["params"]["protocolVersion"].as_str();
                let started = json!({
                    "protocolVersion": version.unwrap_or("2025-06-18"),
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": SERVER, "version": env!("CARGO_PKG_VERSION")},
                });
                say(&out, reply(started));
            }
            "ping" => say(&out, reply(json!({}))),
            "tools/list" => {
                say(&out, reply(json!({"tools": crate::repair_tools::specs()})));
            }
            "tools/call" => {
                let (answer, out) = (Arc::clone(answer), Arc::clone(&out));
                let params = asked["params"].clone();
                // one-shot: a call can wait for the person, and others are answered meanwhile
                std::thread::spawn(move || {
                    let name = params["name"].as_str().unwrap_or_default();
                    let said = answer(name, &params["arguments"]).to_string();
                    let result = json!({"content": [{"type": "text", "text": said}]});
                    let reply = json!({"jsonrpc": "2.0", "id": id, "result": result});
                    let mut out = out.lock().unwrap_or_else(|e| e.into_inner());
                    let _ = writeln!(out, "{reply}");
                });
            }
            _ => {
                let error = json!({"code": -32601, "message": "method not found"});
                say(&out, json!({"jsonrpc": "2.0", "id": id, "error": error}));
            }
        }
    }
}

/// Where a session runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Place {
    /// In the terminal drawer, as this terminal.
    Drawer {
        terminal: u32,
    },
    Terminal,
}

/// An open session, as the window shows it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Shown {
    pub id: String,
    pub project: String,
    pub place: Place,
}

struct Open {
    shown: Shown,
    window: String,
    tag: String,
    folder: PathBuf,
    /// The session's own process, once it is known.
    pid: Option<i32>,
    tools: Arc<Tools>,
    _served: Served,
    _claim: Claim,
}

/// The kitchens whose agents a session is open for: (Yoke's folder, kitchen).
static OPEN: Mutex<Vec<(PathBuf, KitchenRef)>> = Mutex::new(Vec::new());

fn claims() -> MutexGuard<'static, Vec<(PathBuf, KitchenRef)>> {
    OPEN.lock().unwrap_or_else(|e| e.into_inner())
}

/// Whether a session is open for kitchen `k`: Yoke starts its agents only when that session asks.
pub fn open_for(b: &KitchenBridge, k: &KitchenRef) -> bool {
    let dir = b.store().dir();
    claims().iter().any(|(d, open)| d == dir && open == k)
}

/// One kitchen's place in `OPEN`, until it is dropped.
pub(crate) struct Claim((PathBuf, KitchenRef));

impl Claim {
    pub(crate) fn take(b: &KitchenBridge, k: &KitchenRef) -> Option<Claim> {
        let claim = (b.store().dir().to_path_buf(), k.clone());
        let mut all = claims();
        if all.contains(&claim) {
            return None;
        }
        all.push(claim.clone());
        Some(Claim(claim))
    }
}

impl Drop for Claim {
    fn drop(&mut self) {
        claims().retain(|c| *c != self.0);
    }
}

/// How a session is asked for.
pub enum At {
    Drawer {
        window: String,
        cols: u16,
        rows: u16,
        sink: Sink,
    },
    Terminal,
}

/// Runs the `.command` file at a path in Terminal.
type Opener = Box<dyn Fn(&Path) -> std::io::Result<()> + Send + Sync>;
/// The Claude Code to run, when one on this Mac passed its check.
type Claude = Box<dyn Fn() -> Option<PathBuf> + Send + Sync>;

fn in_terminal(file: &Path) -> std::io::Result<()> {
    let opened = std::process::Command::new("/usr/bin/open")
        .arg(file)
        .status()?;
    (opened.success().then_some(()))
        .ok_or_else(|| std::io::Error::other("macOS couldn't open Terminal"))
}

/// Every open session.
pub struct Sessions {
    b: Arc<KitchenBridge>,
    stop: Arc<Stop>,
    repairs: Arc<Repairs>,
    terminals: Arc<Terminals>,
    home: PathBuf,
    claude: Claude,
    opener: Opener,
    open: Mutex<Vec<Open>>,
    changed: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
}

impl Sessions {
    pub fn new(
        b: Arc<KitchenBridge>,
        stop: Arc<Stop>,
        repairs: Arc<Repairs>,
        terminals: Arc<Terminals>,
    ) -> Arc<Sessions> {
        Arc::new(Sessions {
            b,
            stop,
            repairs,
            terminals,
            home: crate::store::home(),
            claude: Box::new(check::passed_here),
            opener: Box::new(in_terminal),
            open: Mutex::default(),
            changed: Mutex::default(),
        })
    }

    /// `f()` whenever a session opens or ends.
    pub fn on_change(&self, f: impl Fn() + Send + Sync + 'static) {
        *self.changed.lock().unwrap_or_else(|e| e.into_inner()) = Some(Box::new(f));
    }

    fn tell(&self) {
        if let Some(f) = &*self.changed.lock().unwrap_or_else(|e| e.into_inner()) {
            f();
        }
    }

    /// End every session whenever everything is stopped.
    pub fn follow(self: &Arc<Self>) {
        let me = Arc::downgrade(self);
        self.stop.subscribe(move |stopped| {
            let Some(me) = me.upgrade().filter(|_| stopped) else {
                return;
            };
            // one-shot: ends the sessions there are; a stop doesn't wait for them
            std::thread::spawn(move || me.close_all());
        });
    }

    fn lock(&self) -> MutexGuard<'_, Vec<Open>> {
        self.open.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn shown(&self) -> Vec<Shown> {
        self.lock().iter().map(|o| o.shown.clone()).collect()
    }

    /// Whether the button can be offered for project `id`: its agents are on this Mac, and the
    /// Claude Code here is signed in and passed its check. Takes some seconds the first time.
    pub fn offered(&self, id: &str) -> bool {
        let project = self.b.store().get_project(id);
        project.is_ok_and(|p| p.kitchen.host == LOCAL)
            && !self.stop.is_stopped()
            && (self.claude)().is_some_and(|claude| check::signed_in(&claude, &self.home))
    }

    /// Open a session for project `id`, or say in words why not.
    pub fn open(self: &Arc<Self>, id: &str, at: At) -> Result<Shown, String> {
        let unstopped = self.stop.unstopped_since();
        const STOPPED: &str = "Everything is stopped. Resume first.";
        const UNSAFE: &str = "Yoke couldn't check that Claude Code keeps to the limits of Fix with Claude on this Mac, so it didn't open it.";
        if !unstopped() {
            return Err(STOPPED.into());
        }
        let project = (self.b.store().get_project(id)).map_err(failed)?;
        let claim = Claim::take(&self.b, &project.kitchen)
            .ok_or("Fix with Claude is already open for these agents.")?;
        let up = matches!(
            agents_start::progress(&self.b, id),
            Ok(Progress::Up { .. } | Progress::Starting)
        );
        if up || agents_start::under_way(&self.b, &project.kitchen) {
            return Err("These agents are running or starting, so there is nothing to fix.".into());
        }
        let claude = (self.claude)().ok_or(UNSAFE)?;
        let (b, stop) = (Arc::clone(&self.b), Arc::clone(&self.stop));
        let tools = Tools::open(b, stop, Arc::clone(&self.repairs), id).map_err(refused)?;
        let tools = Arc::new(tools);
        let facts = agents_start::facts(&self.b, id, env!("CARGO_PKG_VERSION"));
        let files = crate::repair_context::write(&self.home, &facts).map_err(failed)?;
        let called = Arc::clone(&tools);
        let answer: Answer = Arc::new(move |name, arguments| called.call(name, arguments));
        let served = serve(&files.folder, answer).map_err(failed)?;
        let session = crate::store::new_id();
        let tag = format!("repair-{session}");
        let launch = Launch::new(&claude, &files.folder, &self.home, &tag);
        // Held while it starts, so whatever ends it finds it here.
        let mut open = self.lock();
        if !unstopped() {
            return Err(STOPPED.into());
        }
        let (window, place, pid) = match at {
            At::Drawer {
                window,
                cols,
                rows,
                sink,
            } => {
                let (me, ended) = (Arc::downgrade(self), session.clone());
                let sink: Sink = Arc::new(move |e: Event| {
                    let over = matches!(e, Event::Exit { .. });
                    sink(e);
                    if let Some(me) = me.upgrade().filter(|_| over) {
                        me.close(&ended);
                    }
                });
                let terminal = (self.terminals)
                    .open_exact(&window, &launch, cols, rows, sink)
                    .map_err(failed)?;
                let pid = self.terminals.pid(terminal).map(|p| p as i32);
                (window, Place::Drawer { terminal }, pid)
            }
            At::Terminal => {
                let file = files.folder.join(COMMAND);
                write_private(&files.folder, COMMAND, 0o700, &launch.command_file())
                    .and_then(|()| (self.opener)(&file))
                    .map_err(|e| {
                        let _ = std::fs::remove_file(&file);
                        failed(e)
                    })?;
                (String::new(), Place::Terminal, None)
            }
        };
        let shown = Shown {
            id: session,
            project: project.id,
            place,
        };
        open.push(Open {
            shown: shown.clone(),
            window,
            tag,
            folder: files.folder,
            pid,
            tools,
            _served: served,
            _claim: claim,
        });
        drop(open);
        let place = match place {
            Place::Drawer { .. } => "in Yoke",
            Place::Terminal => "in Terminal",
        };
        agents_start::log(
            &self.b,
            id,
            "repair_session",
            &format!(
                "Opened Fix with Claude {place} for this project's agents; closing it ends it"
            ),
        );
        if shown.place == Place::Terminal {
            self.watch_terminal(&shown.id);
        }
        self.tell();
        Ok(shown)
    }

    /// Follow a session in Terminal: learn its process, and end it here once that is gone.
    fn watch_terminal(self: &Arc<Self>, session: &str) {
        let (me, session) = (Arc::clone(self), session.to_string());
        let until = Instant::now() + TERMINAL_OPENS;
        // one-shot: ends with its session
        std::thread::spawn(move || loop {
            {
                let mut open = me.lock();
                let Some(o) = open.iter_mut().find(|o| o.shown.id == session) else {
                    return;
                };
                let ours = |pid: &i32| tree::tag_of(*pid).as_deref() == Some(o.tag.as_str());
                let gone = match o.pid {
                    Some(pid) => !ours(&pid),
                    None => {
                        o.pid = said_pid(&o.folder).filter(ours);
                        o.pid.is_none() && Instant::now() > until
                    }
                };
                if gone {
                    drop(open);
                    me.close(&session);
                    return;
                }
            }
            std::thread::sleep(LOOK_AGAIN);
        });
    }

    /// End session `id` and everything it started. False when it is over already.
    pub fn close(&self, id: &str) -> bool {
        let ended = {
            let mut open = self.lock();
            let Some(at) = open.iter().position(|o| o.shown.id == id) else {
                return false;
            };
            open.remove(at)
        };
        self.end(ended);
        self.tell();
        true
    }

    /// End every session, as a Stop and quitting do.
    pub fn close_all(&self) {
        let ended = std::mem::take(&mut *self.lock());
        if ended.is_empty() {
            return;
        }
        for o in ended {
            self.end(o);
        }
        self.tell();
    }

    /// End every session `window` shows, as it closes.
    pub fn close_window(&self, window: &str) {
        let here = |o: &&Open| !window.is_empty() && o.window == window;
        let ids: Vec<String> = (self.lock().iter().filter(here))
            .map(|o| o.shown.id.clone())
            .collect();
        for id in ids {
            self.close(&id);
        }
    }

    fn end(&self, mut o: Open) {
        // First, so nothing it still asks for happens.
        o.tools.close();
        let _ = std::fs::remove_file(o.folder.join(COMMAND));
        if o.shown.place == Place::Terminal && o.pid.is_none() {
            // Its file may be running and not have started Claude Code yet.
            let until = Instant::now() + Duration::from_secs(2);
            while let Some(pid) = said_pid(&o.folder).filter(|p| tree::running(*p)) {
                if tree::tag_of(pid).as_deref() == Some(o.tag.as_str()) {
                    o.pid = Some(pid);
                    break;
                }
                if Instant::now() > until {
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        // In Terminal the session's process doesn't lead its own terminal session, so it is found
        // by its tag alone, which is on everything it started.
        let ended = match (o.shown.place, o.pid) {
            (Place::Drawer { .. }, Some(pid)) => tree::end_own(pid, Some(&o.tag), GRACE),
            (Place::Terminal, Some(pid)) => tree::end(pid, Some(&o.tag), GRACE),
            (_, None) => true,
        };
        if !ended {
            crate::applog::write("Fix with Claude: some of what it started may still run");
        }
        if let Place::Drawer { terminal } = o.shown.place {
            self.terminals.close(terminal);
        }
    }
}

/// The process id the session's file in Terminal wrote down.
fn said_pid(folder: &Path) -> Option<i32> {
    let said = std::fs::read_to_string(folder.join(PID)).ok()?;
    said.trim().parse().ok().filter(|pid| *pid > 1)
}

/// What the person reads when it couldn't open; `why` is for the log alone.
fn failed(why: impl std::fmt::Display) -> String {
    crate::applog::write(&format!("Fix with Claude couldn't open: {why}"));
    "Yoke couldn't open Fix with Claude. Try again, or file a ticket.".into()
}

/// Why the tools wouldn't open, in words.
fn refused(code: &'static str) -> String {
    match code {
        "other_mac" => "Fix with Claude only works for agents on this Mac.".into(),
        "other_agents" => {
            "Yoke can't be sure which agents are this project's, so it didn't open Fix with Claude."
                .into()
        }
        _ => failed(code),
    }
}

#[cfg(test)]
#[path = "repair_session/tests.rs"]
mod tests;
