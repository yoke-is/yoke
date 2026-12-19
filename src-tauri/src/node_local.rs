//! This Mac's own Yoke node, as the app reaches it: started under launchd when it isn't running,
//! and asked through its local socket. Agents started here run under the node, not kitchen, and
//! the app's Stop reaches them through the node's own `stop`.
//!
//! A running node older than the one this app carries is replaced only while no agent runs on it:
//! the node holds its agents' connections, so a restart would end them. Until then the older one
//! keeps working, and takes new agents.

use crate::yoked::agents::Agent;
use crate::yoked::contract::{self, Message};
use crate::yoked::server::VERSION;
use serde_json::{json, Map, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

/// How long one request to the node may take: a Stop waits out each agent's grace period.
const ASK_TIMEOUT: Duration = Duration::from_secs(60);
/// What [`ask`] says when nothing listens on the node's socket: [`ensure`] then installs it.
pub const NOT_RUNNING: &str = "This Mac's Yoke node isn't running.";
/// How long the Stop follower waits before sending a state the node didn't confirm again.
const RETRY: Duration = Duration::from_secs(5);
/// How long a node just loaded under launchd gets to answer.
const START_TIMEOUT: Duration = Duration::from_secs(10);
/// How often the app looks again whether an older node can be replaced.
const UPDATE_EVERY: Duration = Duration::from_secs(60);

/// Held while the app starts an agent or installs the node, so neither an install nor an update
/// takes the node away from under a start.
static NODE: Mutex<()> = Mutex::new(());

/// [`NODE`], unless it's held now.
fn node_free() -> Option<MutexGuard<'static, ()>> {
    match NODE.try_lock() {
        Ok(held) => Some(held),
        Err(TryLockError::Poisoned(e)) => Some(e.into_inner()),
        Err(TryLockError::WouldBlock) => None,
    }
}

/// A request id no earlier request used.
fn new_id(what: &str) -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!(
        "app-{what}-{ms}-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::Relaxed)
    )
    .replace('.', "-")
}

/// Ask the node listening in `dir` one request: its response body when it answers `ok`, else its
/// error in the node's words.
pub fn ask(dir: &Path, method: &str, params: Value) -> Result<Map<String, Value>, String> {
    use std::io::ErrorKind::{ConnectionRefused, NotFound};
    let conn = UnixStream::connect(dir.join(contract::CALL_SOCKET)).map_err(|e| {
        if matches!(e.kind(), NotFound | ConnectionRefused) {
            NOT_RUNNING.to_string()
        } else {
            format!("Can't reach this Mac's Yoke node: {e}")
        }
    })?;
    // One deadline for the whole answer: the node's pings don't extend it.
    let until = Instant::now() + ASK_TIMEOUT;
    let mut out = conn.try_clone().map_err(|e| e.to_string())?;
    let id = new_id(method.split('.').next_back().unwrap_or("ask"));
    let lines = [
        Message::request(
            "c0",
            "connect",
            json!({"versions": [contract::PROTOCOL_MIN, contract::PROTOCOL_MAX], "client": "app"}),
        ),
        Message::request(&id, method, params),
    ];
    for m in &lines {
        writeln!(out, "{}", m.to_line()).map_err(|e| e.to_string())?;
    }
    let mut input = BufReader::new(conn);
    let mut line = String::new();
    loop {
        line.clear();
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err("This Mac's Yoke node didn't answer in time.".into());
        }
        let _ = input.get_ref().set_read_timeout(Some(left));
        match input.read_line(&mut line) {
            Ok(0) => return Err("This Mac's Yoke node closed the connection.".into()),
            Ok(_) => {}
            Err(_) => return Err("This Mac's Yoke node didn't answer in time.".into()),
        }
        let Ok(Message::Response { id: rid, ok, body }) = Message::parse(line.trim()) else {
            continue;
        };
        if rid == "c0" && !ok || rid == id {
            if ok {
                return Ok(body);
            }
            let why = body.get("error").and_then(Value::as_str).unwrap_or("");
            return Err(format!("This Mac's Yoke node refused: {why}"));
        }
    }
}

/// The node this Mac runs, against the one the app carries.
#[derive(Debug, PartialEq)]
enum Found {
    Missing,
    /// As new as the app's, or the app carries none to replace it with.
    Current,
    /// Older, and no agent runs on it.
    Older,
    /// Older, and an agent may run on it.
    OlderBusy,
}

fn find(dir: &Path, bundled: &Path) -> Result<Found, String> {
    let status = match ask(dir, "node.status", json!({})) {
        Ok(s) => s,
        Err(e) if e == NOT_RUNNING => return Ok(Found::Missing),
        Err(e) => return Err(e),
    };
    let version = status.get("node").and_then(Value::as_str).unwrap_or("");
    if !crate::machines::older(version, VERSION) || !bundled.is_file() {
        return Ok(Found::Current);
    }
    // A list that can't be read may hold a running agent.
    let idle = ask(dir, "agent.list", json!({}))
        .ok()
        .and_then(|mut b| serde_json::from_value::<Vec<Agent>>(b.remove("agents")?).ok())
        .is_some_and(|agents| !agents.iter().any(Agent::may_run));
    Ok(if idle { Found::Older } else { Found::OlderBusy })
}

/// The `yoked` built beside the app.
fn bundled() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    Ok(exe.with_file_name("yoked"))
}

/// Make sure this Mac's node runs, and is the app's own version unless agents run on an older
/// one. It needs no pairing. The caller holds [`NODE`].
fn ensure(home: &Path, bundled: &Path, launchctl: &Path, wait: Duration) -> Result<(), String> {
    match find(&contract::dir(home), bundled)? {
        Found::Current | Found::OlderBusy => Ok(()),
        Found::Missing | Found::Older => install(home, bundled, launchctl, wait),
    }
}

/// Replace this Mac's node if it's older than the app's and no agent runs on it. Whether there
/// is nothing more to do: `false` asks to be called again later.
pub fn update(home: &Path) -> bool {
    let Some(_held) = node_free() else {
        return false;
    };
    match bundled() {
        Ok(b) => update_from(home, &b, Path::new("/bin/launchctl"), START_TIMEOUT),
        Err(_) => true,
    }
}

/// [`update`] with the bundled binary, `launchctl` and the wait passed in. The caller holds
/// [`NODE`].
fn update_from(home: &Path, bundled: &Path, launchctl: &Path, wait: Duration) -> bool {
    let dir = contract::dir(home);
    match find(&dir, bundled) {
        Ok(Found::Current) => true,
        // One that was installed may still be starting, as at login.
        Ok(Found::Missing) => !contract::binary(home).is_file(),
        Ok(Found::OlderBusy) => {
            static SAID: std::sync::Once = std::sync::Once::new();
            SAID.call_once(|| {
                crate::applog::write("this Mac's older node is updated once no agent runs on it")
            });
            false
        }
        Err(_) => false,
        Ok(Found::Older) => {
            let done =
                install(home, bundled, launchctl, wait).and_then(|()| match find(&dir, bundled)? {
                    Found::Current => Ok(()),
                    _ => Err("the older one still answers".into()),
                });
            crate::applog::write(&match done {
                Ok(()) => format!("this Mac's node updated to {VERSION}"),
                Err(e) => format!("this Mac's node wasn't updated to {VERSION}: {e}"),
            });
            true
        }
    }
}

/// Install `bundled` in `~/.yoke/yoked/bin` and load its launchd agent, in place of any node
/// already there. The caller holds [`NODE`].
fn install(home: &Path, bundled: &Path, launchctl: &Path, wait: Duration) -> Result<(), String> {
    let dir = contract::dir(home);
    if !bundled.is_file() {
        return Err("This build of Yoke has no node to run agents with.".into());
    }
    let fail = |what: &str, e: std::io::Error| format!("couldn't {what}: {e}");
    let bin = contract::binary(home);
    std::fs::create_dir_all(bin.parent().expect("in a folder"))
        .map_err(|e| fail("make the node's folder", e))?;
    let tmp = bin.with_extension(format!("new-{}", std::process::id()));
    std::fs::copy(bundled, &tmp).map_err(|e| fail("copy the node", e))?;
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))
            .map_err(|e| fail("make the node runnable", e))?;
    }
    std::fs::rename(&tmp, &bin).map_err(|e| fail("install the node", e))?;
    let agents = home.join("Library/LaunchAgents");
    std::fs::create_dir_all(&agents).map_err(|e| fail("make LaunchAgents", e))?;
    let plist = agents.join(format!("{}.plist", contract::LAUNCHD_LABEL));
    std::fs::write(&plist, contract::launchd_plist(home))
        .map_err(|e| fail("write the node's launchd agent", e))?;
    // SAFETY: getuid has no preconditions.
    let domain = format!("gui/{}", unsafe { libc::getuid() });
    let launchctl = |args: &[&str]| {
        std::process::Command::new(launchctl)
            .args(args)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    };
    let label = format!("{domain}/{}", contract::LAUNCHD_LABEL);
    launchctl(&["bootout", &label]);
    let plist = plist.to_string_lossy();
    if !launchctl(&["bootstrap", &domain, &plist]) {
        // A bootout finishes after it returns.
        std::thread::sleep(Duration::from_secs(1));
        if !launchctl(&["bootstrap", &domain, &plist]) {
            return Err("launchd didn't start this Mac's Yoke node.".into());
        }
    }
    let until = Instant::now() + wait;
    while Instant::now() < until {
        if ask(&dir, "node.status", json!({})).is_ok() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Err("This Mac's Yoke node didn't start.".into())
}

/// Start a Claude Code agent `name` in `folder` through this Mac's node: its agent id.
pub fn start_agent(
    home: &Path,
    project: &str,
    name: &str,
    folder: &str,
    prompt: &str,
    model: Option<&str>,
    effort: Option<&str>,
) -> Result<String, String> {
    let _held = NODE.lock().unwrap_or_else(|e| e.into_inner());
    ensure(
        home,
        &bundled()?,
        Path::new("/bin/launchctl"),
        START_TIMEOUT,
    )?;
    let mut params = json!({
        "name": name,
        "project": project,
        "folder": folder,
        "runtime": "claude",
        "prompt": prompt,
    });
    if let Some(m) = model {
        params["model"] = m.into();
    }
    if let Some(e) = effort {
        params["effort"] = e.into();
    }
    let body = ask(&contract::dir(home), "agent.start", params)?;
    body.get("result")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| "This Mac's Yoke node didn't say which agent it started.".into())
}

/// Whether `folder` is `project` or inside it, by their real paths: an agent started for a
/// project works there, never elsewhere.
pub fn inside(folder: &Path, project: &Path) -> bool {
    match (
        std::fs::canonicalize(folder),
        std::fs::canonicalize(project),
    ) {
        (Ok(f), Ok(p)) => f.starts_with(p),
        _ => false,
    }
}

/// End the node agent `agent`'s whole process tree: the node's outcome.
pub fn stop_agent(home: &Path, agent: &str) -> Result<String, String> {
    let body = ask(&contract::dir(home), "agent.stop", json!({"agent": agent}))?;
    Ok(body
        .get("result")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string())
}

/// How many of a project's ended node agents the app lists, newest first, after every one that
/// may still run.
const ENDED_SHOWN: usize = 5;

/// This Mac's node agents in `project`, as `agent.list` gives them: each that may still run, then
/// the latest that ended, newest first. A node that isn't running runs none, and isn't started to
/// say so.
pub fn list_agents(home: &Path, project: &str) -> Result<Vec<Value>, String> {
    match ask(&contract::dir(home), "agent.list", json!({})) {
        Ok(body) => Ok(shown(&body["agents"], project)),
        Err(e) if e == NOT_RUNNING => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

fn shown(agents: &Value, project: &str) -> Vec<Value> {
    let mut mine: Vec<Value> = agents
        .as_array()
        .into_iter()
        .flatten()
        .filter(|a| a["project"] == project)
        .cloned()
        .collect();
    mine.sort_by_key(|a| std::cmp::Reverse(a["at"].as_u64().unwrap_or(0)));
    let ended = |a: &Value| matches!(a["life"].as_str(), Some("exited" | "stopped"));
    let (gone, live): (Vec<Value>, Vec<Value>) = mine.into_iter().partition(ended);
    live.into_iter()
        .chain(gone.into_iter().take(ENDED_SHOWN))
        .collect()
}

type Want = std::sync::Arc<(std::sync::Mutex<Option<bool>>, std::sync::Condvar)>;

/// Carries the app's Stop and Resume to this Mac's node, in order, one at a time: only the latest
/// state is sent, and one the node didn't confirm is sent again. A Stop also goes again while a
/// node that ran here isn't running, since its agents can outlive it. Between those it updates an
/// older node, on the same thread, so a Stop that comes meanwhile goes to the new one.
pub struct Follower {
    want: Want,
}

impl Follower {
    /// Start the follower's thread for the node in `dir`. `update` is called at once, then every
    /// [`UPDATE_EVERY`] until it answers `true`. It calls `missed` with `true` when it sends a new
    /// Stop and, after each try, with whether the node failed to take a Stop or a node that ran
    /// here isn't running to take it, so Stop's status can say its agents may still run.
    pub fn new(
        dir: PathBuf,
        update: impl FnMut() -> bool + Send + 'static,
        missed: impl Fn(bool) + Send + 'static,
    ) -> Follower {
        Follower::logging(dir, update, missed, crate::applog::write)
    }

    /// [`Follower::new`] writing its log lines with `log`.
    fn logging(
        dir: PathBuf,
        update: impl FnMut() -> bool + Send + 'static,
        missed: impl Fn(bool) + Send + 'static,
        log: impl Fn(&str) + Send + 'static,
    ) -> Follower {
        let want: Want = Default::default();
        let w = want.clone();
        // process-lifetime: the one thread that tells the node about Stop and Resume, and updates it.
        std::thread::spawn(move || follow(&dir, &w, update, &missed, &log));
        Follower { want }
    }

    /// The app is now stopped (`true`) or resumed.
    pub fn set(&self, stopped: bool) {
        let (m, wake) = &*self.want;
        *m.lock().unwrap_or_else(|e| e.into_inner()) = Some(stopped);
        wake.notify_one();
    }
}

/// Which socket file the node in `dir` serves on, if any.
fn socket_of(dir: &Path) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let m = std::fs::metadata(dir.join(contract::CALL_SOCKET)).ok()?;
    Some((m.dev(), m.ino()))
}

fn follow(
    dir: &Path,
    want: &Want,
    mut update: impl FnMut() -> bool,
    missed: &dyn Fn(bool),
    log: &dyn Fn(&str),
) {
    let (m, wake) = &**want;
    let mut updated = false;
    let mut last = false;
    // A Stop being sent again to a node that isn't running, logged once until it is taken.
    let mut waiting = false;
    loop {
        let stopped = {
            let mut w = m.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                if let Some(s) = w.take() {
                    break s;
                }
                if updated {
                    w = wake.wait(w).unwrap_or_else(|e| e.into_inner());
                    continue;
                }
                drop(w);
                let before = socket_of(dir);
                updated = update();
                w = m.lock().unwrap_or_else(|e| e.into_inner());
                // A node an update installed starts unstopped, so a Stop the old one took goes
                // again. Each node binds a socket of its own, so a new one means a new node.
                if last && w.is_none() && socket_of(dir).is_some_and(|s| Some(s) != before) {
                    *w = Some(true);
                }
                if w.is_none() && !updated {
                    let waited = wake.wait_timeout(w, UPDATE_EVERY);
                    w = waited.unwrap_or_else(|e| e.into_inner()).0;
                }
            }
        };
        let method = if stopped { "stop" } else { "resume" };
        // Kitchens stay the app's to suspend and reopen: the node ends only its own agents.
        let params = if stopped {
            json!({"agents_only": true})
        } else {
            json!({})
        };
        // A node that ran here leaves its socket behind: yoked serves until it dies, so it never
        // removes it. Agents can outlive one that crashed. With no socket no node ever ran here,
        // so there are no agents of its own to stop.
        let ran = dir.join(contract::CALL_SOCKET).exists();
        // The node answers a Stop only once its agents have ended, so until then they may run.
        if stopped && !last && ran {
            missed(true);
        }
        if !stopped {
            waiting = false;
        }
        last = stopped;
        match ask(dir, method, params) {
            Ok(_) => {
                missed(false);
                if std::mem::take(&mut waiting) {
                    log("this Mac's node is back and took stop");
                }
                continue;
            }
            // A missed Resume leaves the agents stopped. While an install may be bringing the node
            // up, it goes again: the new node is told once it is.
            Err(e) if e == NOT_RUNNING && !stopped => {
                missed(false);
                if node_free().is_some() {
                    continue;
                }
            }
            // Until a node that ran here is back to take the Stop, its agents may run.
            Err(e) if e == NOT_RUNNING => {
                missed(ran);
                if !ran {
                    waiting = false;
                } else if !std::mem::replace(&mut waiting, true) {
                    log(&format!(
                        "this Mac's node isn't running; stop goes again every {} s until it is",
                        RETRY.as_secs()
                    ));
                }
            }
            Err(e) => {
                missed(stopped);
                log(&format!("this Mac's node didn't take {method}: {e}"));
            }
        }
        let mut w = m.lock().unwrap_or_else(|e| e.into_inner());
        // Unless a newer state came meanwhile, this one goes again.
        w.get_or_insert(stopped);
        let _ = wake.wait_timeout(w, RETRY);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixListener;

    /// A stand-in node that answers `connect`, then answers each other request with `answer`.
    fn stand_in(dir: &Path, answer: fn(&str) -> Message) {
        let l = UnixListener::bind(dir.join(contract::CALL_SOCKET)).unwrap();
        // one-shot: a test's stand-in node, for one connection.
        std::thread::spawn(move || {
            let (c, _) = l.accept().unwrap();
            let mut out = c.try_clone().unwrap();
            for line in BufReader::new(c).lines() {
                let Ok(Message::Request { id, method, .. }) = Message::parse(&line.unwrap()) else {
                    continue;
                };
                writeln!(out, "{}", Message::Ping.to_line()).unwrap();
                let m = if method == "connect" {
                    Message::ok(&id, json!({"version": 1}))
                } else {
                    answer(&id)
                };
                writeln!(out, "{}", m.to_line()).unwrap();
            }
        });
    }

    #[test]
    fn ask_returns_the_answer_to_its_own_request_and_the_nodes_refusal() {
        let d = tempfile::tempdir().unwrap();
        stand_in(d.path(), |id| Message::ok(id, json!({"result": "a1"})));
        let body = ask(d.path(), "agent.start", json!({})).unwrap();
        assert_eq!(body["result"], "a1");

        let d = tempfile::tempdir().unwrap();
        stand_in(d.path(), |id| Message::error(id, "Everything is stopped."));
        let e = ask(d.path(), "agent.start", json!({})).unwrap_err();
        assert!(e.ends_with("Everything is stopped."), "{e}");

        let d = tempfile::tempdir().unwrap();
        assert!(ask(d.path(), "node.status", json!({}))
            .unwrap_err()
            .contains("isn't running"));
    }

    #[test]
    fn install_copies_the_node_and_loads_its_launchd_agent_with_no_pairing() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let bundled = h.join("bundled-yoked");
        std::fs::write(&bundled, "the node").unwrap();
        let launchctl = h.join("launchctl");
        let log = h.join("launchctl.log");
        std::fs::write(
            &launchctl,
            format!("#!/bin/sh\necho \"$@\" >> '{}'\n", log.display()),
        )
        .unwrap();
        std::fs::set_permissions(&launchctl, std::fs::Permissions::from_mode(0o755)).unwrap();
        // The stand-in loads nothing, so no node answers: install says so after its wait.
        let e = install(h, &bundled, &launchctl, Duration::from_millis(300)).unwrap_err();
        assert_eq!(e, "This Mac's Yoke node didn't start.");
        let bin = contract::binary(h);
        assert_eq!(std::fs::read_to_string(&bin).unwrap(), "the node");
        assert_eq!(
            std::fs::metadata(&bin).unwrap().permissions().mode() & 0o777,
            0o755
        );
        let plist = h.join("Library/LaunchAgents/is.yoke.yoked.plist");
        assert_eq!(
            std::fs::read_to_string(&plist).unwrap(),
            contract::launchd_plist(h)
        );
        // SAFETY: getuid has no preconditions.
        let uid = unsafe { libc::getuid() };
        assert_eq!(
            std::fs::read_to_string(&log).unwrap(),
            format!(
                "bootout gui/{uid}/is.yoke.yoked\nbootstrap gui/{uid} {}\n",
                plist.display()
            )
        );
        assert!(!contract::dir(h).join(contract::MACHINE_FILE).exists());
    }

    /// A home with version `node` of the node running, its agents as `agents.json` says, and a
    /// `launchctl` that logs its calls and, on `bootstrap`, has the app's own version run.
    struct Mac {
        home: tempfile::TempDir,
        bundled: PathBuf,
        launchctl: PathBuf,
    }

    impl Mac {
        fn running(node: &str, agents: Value) -> Mac {
            use std::os::unix::fs::PermissionsExt;
            let home = tempfile::tempdir().unwrap();
            let h = home.path().to_path_buf();
            std::fs::create_dir_all(contract::dir(&h)).unwrap();
            std::fs::write(h.join("version"), node).unwrap();
            let (bundled, launchctl) = (h.join("bundled-yoked"), h.join("launchctl"));
            std::fs::write(&bundled, "the new node").unwrap();
            std::fs::write(
                &launchctl,
                format!(
                    "#!/bin/sh\necho \"$1\" >> '{0}/log'\n[ \"$1\" = bootstrap ] && printf {VERSION} > '{0}/version'\nexit 0\n",
                    h.display()
                ),
            )
            .unwrap();
            std::fs::set_permissions(&launchctl, std::fs::Permissions::from_mode(0o755)).unwrap();
            let l = UnixListener::bind(contract::dir(&h).join(contract::CALL_SOCKET)).unwrap();
            let mac = Mac {
                home,
                bundled,
                launchctl,
            };
            mac.set_agents(agents);
            // one-shot: a test's stand-in node, which ends with the test process.
            std::thread::spawn(move || {
                for c in l.incoming().flatten() {
                    let mut out = c.try_clone().unwrap();
                    for line in BufReader::new(c).lines().map_while(Result::ok) {
                        let Ok(Message::Request { id, method, .. }) = Message::parse(&line) else {
                            continue;
                        };
                        let read = |f: &str| std::fs::read_to_string(h.join(f)).unwrap();
                        let body = match method.as_str() {
                            "node.status" => json!({"node": read("version")}),
                            "agent.list" => {
                                json!({"agents": serde_json::from_str::<Value>(&read("agents")).unwrap()})
                            }
                            _ => json!({}),
                        };
                        let _ = writeln!(out, "{}", Message::ok(&id, body).to_line());
                    }
                }
            });
            mac
        }

        fn set_agents(&self, agents: Value) {
            std::fs::write(self.home.path().join("agents"), agents.to_string()).unwrap();
        }

        fn update(&self) -> bool {
            let wait = Duration::from_secs(5);
            update_from(self.home.path(), &self.bundled, &self.launchctl, wait)
        }

        fn ensure(&self) -> Result<(), String> {
            let wait = Duration::from_secs(5);
            ensure(self.home.path(), &self.bundled, &self.launchctl, wait)
        }

        /// What was asked of launchd, and whether the app's node is the one installed.
        fn did(&self) -> (String, bool) {
            let log = std::fs::read_to_string(self.home.path().join("log")).unwrap_or_default();
            let bin = std::fs::read_to_string(contract::binary(self.home.path()));
            (log, bin.is_ok_and(|b| b == "the new node"))
        }
    }

    fn agent(life: &str, pid: Option<u32>) -> Value {
        json!({"id": "a1", "name": "a", "project": "p", "folder": "/", "runtime": "claude",
               "life": life, "pid": pid, "at": 1})
    }

    const REPLACED: &str = "bootout\nbootstrap\n";

    #[test]
    fn an_older_node_no_agent_runs_on_is_replaced_at_launch_or_by_a_start() {
        let ended = json!([agent("exited", Some(1)), agent("unconfirmed", None)]);
        let mac = Mac::running("0.1.2", ended.clone());
        assert!(mac.update());
        assert_eq!(mac.did(), (REPLACED.into(), true));
        assert!(mac.update(), "the new one is current");
        assert_eq!(mac.did(), (REPLACED.into(), true));

        let mac = Mac::running("0.1.2", ended);
        mac.ensure().unwrap();
        assert_eq!(mac.did(), (REPLACED.into(), true));
    }

    #[test]
    fn a_node_of_the_apps_version_or_newer_is_left_alone() {
        for version in [VERSION, "999.0.0"] {
            let mac = Mac::running(version, json!([]));
            assert!(mac.update());
            mac.ensure().unwrap();
            assert_eq!(mac.did(), (String::new(), false), "{version}");
        }
    }

    #[test]
    fn an_older_node_waits_until_no_agent_runs_on_it() {
        use std::os::unix::process::CommandExt;
        let mut cmd = std::process::Command::new("/bin/sleep");
        cmd.arg("60");
        // SAFETY: setsid is async-signal-safe.
        unsafe {
            cmd.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
        let mut child = cmd.spawn().unwrap();
        let running = json!([agent("running", Some(child.id()))]);
        let mac = Mac::running("0.1.2", running.clone());
        // One starting, and a list the app can't read, may each be a running agent too.
        for agents in [
            running.clone(),
            json!([agent("starting", None)]),
            json!("?"),
        ] {
            mac.set_agents(agents.clone());
            assert!(!mac.update(), "{agents}");
            mac.ensure().unwrap();
            assert_eq!(mac.did(), (String::new(), false), "{agents}");
        }
        // Its process is gone, though the node still lists it as running.
        child.kill().unwrap();
        child.wait().unwrap();
        mac.set_agents(running);
        assert!(mac.update());
        assert_eq!(mac.did(), (REPLACED.into(), true));
    }

    #[test]
    fn the_follower_updates_again_until_done_and_still_sends_stop() {
        let d = tempfile::tempdir().unwrap();
        let seen = recording(d.path());
        let (tx, calls) = std::sync::mpsc::channel();
        let mut left = 2;
        let f = Follower::new(
            d.path().to_path_buf(),
            move || {
                left -= 1;
                tx.send(()).unwrap();
                left == 0
            },
            |_| {},
        );
        let soon = Duration::from_secs(10);
        calls.recv_timeout(soon).unwrap();
        f.set(false);
        calls.recv_timeout(soon).unwrap();
        assert_eq!(*seen.lock().unwrap(), ["resume"]);
        f.set(false);
        let until = Instant::now() + soon;
        while seen.lock().unwrap().len() < 2 && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(*seen.lock().unwrap(), ["resume", "resume"]);
        assert!(calls.try_recv().is_err(), "done is done");
    }

    #[test]
    fn a_stop_the_old_node_took_goes_again_to_the_node_an_update_installs() {
        let d = tempfile::tempdir().unwrap();
        let old = node(d.path(), |_, _| false, None);
        let (tx, calls) = std::sync::mpsc::channel();
        let dir = d.path().to_path_buf();
        let mut n = 0;
        // The first update finds the old node busy; the second replaces it.
        let f = Follower::new(
            d.path().to_path_buf(),
            move || {
                n += 1;
                let new = (n == 2).then(|| node(&dir, |_, _| false, None));
                tx.send(new).unwrap();
                n == 2
            },
            |_| {},
        );
        let soon = Duration::from_secs(10);
        assert!(calls.recv_timeout(soon).unwrap().is_none());
        f.set(true);
        let new = calls.recv_timeout(soon).unwrap().unwrap();
        let until = Instant::now() + soon;
        while new.lock().unwrap().is_empty() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(*old.lock().unwrap(), ["stop agents"]);
        assert_eq!(
            *new.lock().unwrap(),
            ["stop agents"],
            "the new node never took the Stop"
        );
    }

    #[test]
    fn an_agents_folder_is_the_projects_or_inside_it() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("p");
        std::fs::create_dir_all(p.join("sub")).unwrap();
        std::fs::create_dir_all(d.path().join("other")).unwrap();
        assert!(inside(&p, &p));
        assert!(inside(&p.join("sub"), &p));
        assert!(!inside(&p.join("sub/../.."), &p));
        assert!(!inside(&d.path().join("other"), &p));
        assert!(!inside(&p.join("missing"), &p));
    }

    type Seen = std::sync::Arc<std::sync::Mutex<Vec<String>>>;

    /// A stand-in node for any number of connections, recording each request's method. It refuses
    /// the first stop.
    fn recording(dir: &Path) -> Seen {
        node(dir, |method, before| method == "stop" && before == 0, None)
    }

    /// A stand-in node recording each request's method. `refuse` says whether it refuses a request,
    /// from its method and how many came before it; with a `gate`, each answer waits for a send on
    /// it. It takes the socket a node that crashed left behind.
    fn node(
        dir: &Path,
        refuse: fn(&str, usize) -> bool,
        gate: Option<std::sync::mpsc::Receiver<()>>,
    ) -> Seen {
        let seen: Seen = Default::default();
        let sock = dir.join(contract::CALL_SOCKET);
        let _ = std::fs::remove_file(&sock);
        let l = UnixListener::bind(sock).unwrap();
        let s = seen.clone();
        // one-shot: a test's stand-in node, which ends with the test process.
        std::thread::spawn(move || {
            for c in l.incoming().flatten() {
                let mut out = c.try_clone().unwrap();
                for line in BufReader::new(c).lines().map_while(Result::ok) {
                    let Ok(Message::Request { id, method, params }) = Message::parse(&line) else {
                        continue;
                    };
                    let refused = if method == "connect" {
                        false
                    } else {
                        let only = params.get("agents_only") == Some(&Value::Bool(true));
                        let seen = if only {
                            format!("{method} agents")
                        } else {
                            method.clone()
                        };
                        let mut s = s.lock().unwrap();
                        let refused = refuse(&method, s.len());
                        s.push(seen);
                        drop(s);
                        if let Some(g) = &gate {
                            let _ = g.recv();
                        }
                        refused
                    };
                    let m = if refused {
                        Message::error(&id, "busy")
                    } else {
                        Message::ok(&id, json!({}))
                    };
                    writeln!(out, "{}", m.to_line()).unwrap();
                }
            }
        });
        seen
    }

    /// Wait up to 20 s, four retries, for `done`.
    fn until(done: impl Fn() -> bool) {
        let end = Instant::now() + 4 * RETRY;
        while !done() && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn the_follower_sends_the_latest_state_again_until_the_node_takes_it() {
        let d = tempfile::tempdir().unwrap();
        let seen = recording(d.path());
        let f = Follower::new(d.path().to_path_buf(), || true, |_| {});
        f.set(true);
        until(|| seen.lock().unwrap().len() >= 2);
        assert_eq!(*seen.lock().unwrap(), ["stop agents", "stop agents"]);
        f.set(false);
        until(|| seen.lock().unwrap().len() >= 3);
        assert_eq!(
            *seen.lock().unwrap(),
            ["stop agents", "stop agents", "resume"]
        );
    }

    #[test]
    fn stops_status_names_the_node_until_it_takes_the_stop() {
        use std::sync::Arc;
        let d = tempfile::tempdir().unwrap();
        let (open, gate) = std::sync::mpsc::channel();
        let seen = node(
            d.path(),
            |method, before| method == "stop" && before == 0,
            Some(gate),
        );
        let home = tempfile::tempdir().unwrap();
        let stop = Arc::new(crate::stop::Stop::load(home.path()));
        wired(d.path(), &stop);
        let shown: Arc<std::sync::Mutex<Vec<bool>>> = Default::default();
        let (w, s) = (shown.clone(), Arc::downgrade(&stop));
        stop.watch(move || {
            if let Some(s) = s.upgrade() {
                w.lock().unwrap().push(s.state().node_unconfirmed);
            }
        });
        stop.stop("key");
        until(|| !seen.lock().unwrap().is_empty());
        // The stand-in refuses the first stop; the second, sent again, waits at the gate, so the
        // bar is read after the refusal and before anything was taken.
        open.send(()).unwrap();
        until(|| seen.lock().unwrap().len() >= 2);
        assert!(
            stop.state().node_unconfirmed,
            "a refused stop keeps the bar naming the node"
        );
        open.send(()).unwrap();
        until(|| !stop.state().node_unconfirmed);
        assert!(!stop.state().node_unconfirmed);
        assert_eq!(*seen.lock().unwrap(), ["stop agents", "stop agents"]);
        assert!(stop.state().stopped);
        assert!(shown.lock().unwrap().contains(&true));
        assert_eq!(shown.lock().unwrap().last(), Some(&false));
    }

    /// A follower wired to `stop` as the app wires it.
    fn wired(dir: &Path, stop: &std::sync::Arc<crate::stop::Stop>) {
        let told = std::sync::Arc::downgrade(stop);
        let f = Follower::new(
            dir.to_path_buf(),
            || true,
            move |missed| {
                if let Some(stop) = told.upgrade() {
                    stop.set_node_unconfirmed(missed);
                }
            },
        );
        stop.subscribe(move |stopped| f.set(stopped));
    }

    #[test]
    fn stops_status_names_the_node_while_it_is_still_ending_its_agents() {
        let d = tempfile::tempdir().unwrap();
        let (open, gate) = std::sync::mpsc::channel();
        let seen = node(d.path(), |_, _| false, Some(gate));
        let home = tempfile::tempdir().unwrap();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(home.path()));
        wired(d.path(), &stop);
        stop.stop("key");
        until(|| !seen.lock().unwrap().is_empty());
        // The node has the Stop but hasn't answered: its agents may still run.
        assert!(stop.state().node_unconfirmed);
        open.send(()).unwrap();
        until(|| !stop.state().node_unconfirmed);
        assert!(!stop.state().node_unconfirmed);
        assert_eq!(*seen.lock().unwrap(), ["stop agents"]);
    }

    #[test]
    fn a_failed_resume_names_no_node() {
        let d = tempfile::tempdir().unwrap();
        let seen = node(d.path(), |method, _| method == "resume", None);
        let told: Seen = Default::default();
        let t = told.clone();
        let f = Follower::new(
            d.path().to_path_buf(),
            || true,
            move |missed| t.lock().unwrap().push(missed.to_string()),
        );
        f.set(true);
        until(|| told.lock().unwrap().len() >= 2);
        f.set(false);
        until(|| told.lock().unwrap().len() >= 3);
        assert_eq!(*seen.lock().unwrap(), ["stop agents", "resume"]);
        assert_eq!(*told.lock().unwrap(), ["true", "false", "false"]);
    }

    #[test]
    fn a_stop_names_a_node_that_crashed_logs_once_and_reaches_it_when_it_is_back() {
        let d = tempfile::tempdir().unwrap();
        // A node that crashed: its socket is left, and nothing listens on it.
        drop(UnixListener::bind(d.path().join(contract::CALL_SOCKET)).unwrap());
        let home = tempfile::tempdir().unwrap();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(home.path()));
        let logged: Seen = Default::default();
        let (l, told) = (logged.clone(), std::sync::Arc::downgrade(&stop));
        let f = Follower::logging(
            d.path().to_path_buf(),
            || true,
            move |missed| {
                if let Some(stop) = told.upgrade() {
                    stop.set_node_unconfirmed(missed);
                }
            },
            move |line| l.lock().unwrap().push(line.to_string()),
        );
        stop.subscribe(move |stopped| f.set(stopped));
        stop.stop("key");
        until(|| !logged.lock().unwrap().is_empty());
        std::thread::sleep(Duration::from_millis(200));
        // While the node is down, the bar names it: its agents may have outlived it.
        assert!(stop.state().node_unconfirmed);
        let seen = node(d.path(), |_, _| false, None);
        until(|| !stop.state().node_unconfirmed);
        assert!(!stop.state().node_unconfirmed);
        assert_eq!(*seen.lock().unwrap(), ["stop agents"]);
        assert_eq!(
            *logged.lock().unwrap(),
            [
                format!(
                    "this Mac's node isn't running; stop goes again every {} s until it is",
                    RETRY.as_secs()
                ),
                "this Mac's node is back and took stop".to_string()
            ],
            "one line while it retries, one when it is taken"
        );
    }

    #[test]
    fn a_stop_names_no_node_where_none_ever_ran() {
        let d = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(home.path()));
        let (told, logged): (Seen, Seen) = Default::default();
        let (t, l, s) = (
            told.clone(),
            logged.clone(),
            std::sync::Arc::downgrade(&stop),
        );
        let f = Follower::logging(
            d.path().to_path_buf(),
            || true,
            move |missed| {
                t.lock().unwrap().push(missed.to_string());
                if let Some(stop) = s.upgrade() {
                    stop.set_node_unconfirmed(missed);
                }
            },
            move |line| l.lock().unwrap().push(line.to_string()),
        );
        stop.subscribe(move |stopped| f.set(stopped));
        stop.stop("key");
        // The first try, then the one RETRY later: neither names the node, even for a moment.
        until(|| told.lock().unwrap().len() >= 2);
        assert_eq!(*told.lock().unwrap(), ["false", "false"]);
        assert!(!stop.state().node_unconfirmed);
        assert!(logged.lock().unwrap().is_empty());
    }

    #[test]
    fn the_app_lists_every_agent_that_may_run_and_the_latest_that_ended() {
        let agent = |id: &str, project: &str, life: &str, at: u64| json!({"id": id, "project": project, "life": life, "at": at});
        let mut all = vec![
            agent("old-run", "p1", "running", 1),
            agent("other", "p2", "running", 50),
            agent("unsure", "p1", "unconfirmed", 2),
        ];
        all.extend((0..7).map(|i| agent(&format!("e{i}"), "p1", "exited", 10 + i)));
        let ids: Vec<String> = shown(&Value::Array(all), "p1")
            .iter()
            .map(|a| a["id"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(ids, ["unsure", "old-run", "e6", "e5", "e4", "e3", "e2"]);
    }

    #[test]
    fn request_ids_are_valid_and_never_repeat() {
        let (a, b) = (new_id("start"), new_id("start"));
        assert_ne!(a, b);
        assert!(contract::valid_id(&a), "{a}");
    }
}
