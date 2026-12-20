//! This Mac's own Yoke node, as the app reaches it: started under launchd when it isn't running,
//! and asked through its local socket. Agents started here run under the node, not kitchen, and
//! the app's Stop reaches them through the node's own `stop`.

use crate::yoked::contract::{self, Message};
use serde_json::{json, Map, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::{Duration, Instant};

/// How long one request to the node may take: a Stop waits out each agent's grace period.
const ASK_TIMEOUT: Duration = Duration::from_secs(60);
/// What [`ask`] says when nothing listens on the node's socket: the one case [`ensure`] installs.
pub const NOT_RUNNING: &str = "This Mac's Yoke node isn't running.";

/// How [`ask`] begins the node's refusal of a request.
const REFUSED: &str = "This Mac's Yoke node refused: ";
/// How long the Stop follower waits before it first sends a state the node didn't confirm again.
/// Each further try waits twice as long, up to [`RETRY_CAP`].
const RETRY: Duration = Duration::from_secs(5);
/// The longest the Stop follower waits between tries of one state. A Stop waiting on a node that
/// isn't running still goes within [`RETRY`] of that node answering again: the follower looks
/// for it that often.
const RETRY_CAP: Duration = Duration::from_secs(60);
/// How long a node just loaded under launchd gets to answer.
const START_TIMEOUT: Duration = Duration::from_secs(10);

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
            return Err(format!("{REFUSED}{why}"));
        }
    }
}

/// The server and node id this Mac's node is paired as, as `node.status` reports them: the node
/// reads `server.json` with its own key and ignores a file it didn't sign, so unlike the file
/// itself, which any process of the person's can edit, this is the pairing the node saved.
/// `None` when the node holds no pairing it signed.
pub fn paired(dir: &Path) -> Result<Option<(String, String)>, String> {
    let body = ask(dir, "node.status", json!({}))?;
    Ok(body.get("paired").and_then(|p| {
        let server = p.get("server")?.as_str()?.to_string();
        let node = p.get("node")?.as_str()?.to_string();
        Some((server, node))
    }))
}

/// Make sure this Mac's node runs, from the `yoked` built beside the app: installed in
/// `~/.yoke/yoked/bin` and its launchd agent loaded. It needs no pairing.
pub fn ensure(home: &Path) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    install(
        home,
        &exe.with_file_name("yoked"),
        Path::new("/bin/launchctl"),
        START_TIMEOUT,
    )
}

/// [`ensure`] with the bundled binary, `launchctl` and the wait passed in.
fn install(home: &Path, bundled: &Path, launchctl: &Path, wait: Duration) -> Result<(), String> {
    // Two starts at once must not each install, the second unloading the node the first started.
    static INSTALLING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _held = INSTALLING.lock().unwrap_or_else(|e| e.into_inner());
    let dir = contract::dir(home);
    // Only a node that isn't there is installed: a busy or refusing one is left running.
    match ask(&dir, "node.status", json!({})) {
        Ok(_) => return Ok(()),
        Err(e) if e != NOT_RUNNING => return Err(e),
        Err(_) => {}
    }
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
#[allow(clippy::too_many_arguments)]
pub fn start_agent(
    home: &Path,
    project: &str,
    name: &str,
    folder: &str,
    prompt: &str,
    model: Option<&str>,
    effort: Option<&str>,
    autonomy: crate::risk::Autonomy,
) -> Result<String, String> {
    ensure(home)?;
    let mut params = json!({
        "name": name,
        "project": project,
        "folder": folder,
        "runtime": "claude",
        "prompt": prompt,
        "autonomy": autonomy,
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
    let body = ask(&contract::dir(home), "agent.stop", json!({"agent": agent})).map_err(|e| {
        // Processes that outlived the stop are the agent's state, not a fault of the node.
        match e.strip_prefix(REFUSED) {
            Some(why) if why == contract::STILL_RUNNING => why.to_string(),
            _ => e,
        }
    })?;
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
/// node that ran here isn't running, since its agents can outlive it.
pub struct Follower {
    want: Want,
}

impl Follower {
    /// Start the follower's thread for the node in `dir`. It calls `missed` with `true` when it
    /// sends a new Stop and, after each try, with whether the node failed to take a Stop or a node that
    /// ran here isn't running to take it, so Stop's status can say its agents may still run.
    pub fn new(dir: std::path::PathBuf, missed: impl Fn(bool) + Send + 'static) -> Follower {
        Follower::logging(dir, missed, crate::applog::write)
    }

    /// [`Follower::new`] writing its log lines with `log`.
    fn logging(
        dir: std::path::PathBuf,
        missed: impl Fn(bool) + Send + 'static,
        log: impl Fn(&str) + Send + 'static,
    ) -> Follower {
        Follower::retrying(dir, missed, log, (RETRY, RETRY_CAP))
    }

    /// [`Follower::logging`] waiting `retry.0` before its first retry and `retry.1` at most.
    fn retrying(
        dir: std::path::PathBuf,
        missed: impl Fn(bool) + Send + 'static,
        log: impl Fn(&str) + Send + 'static,
        retry: (Duration, Duration),
    ) -> Follower {
        let want: Want = Default::default();
        let w = want.clone();
        // process-lifetime: the one thread that tells the node about Stop and Resume.
        std::thread::spawn(move || follow(&dir, &w, &missed, &log, retry));
        Follower { want }
    }

    /// The app is now stopped (`true`) or resumed.
    pub fn set(&self, stopped: bool) {
        let (m, wake) = &*self.want;
        *m.lock().unwrap_or_else(|e| e.into_inner()) = Some(stopped);
        wake.notify_one();
    }
}

/// What the follower logs once when a Stop goes again to a node that isn't running.
fn stop_retry_line((first, _): (Duration, Duration)) -> String {
    format!(
        "this Mac's node isn't running; stop goes to it within {} s of its coming back",
        first.as_secs()
    )
}

/// Whether a node listens on `dir`'s socket again. Connecting costs the node nothing: a
/// connection that sends no request is closed.
fn answers(dir: &Path) -> bool {
    UnixStream::connect(dir.join(contract::CALL_SOCKET)).is_ok()
}

/// How long the follower waits after the `tries`th failed try of one state: `first`, doubling
/// each time, never more than `cap`.
fn retry_after(tries: u32, (first, cap): (Duration, Duration)) -> Duration {
    first
        .checked_mul(
            1u32.checked_shl(tries.saturating_sub(1))
                .unwrap_or(u32::MAX),
        )
        .map_or(cap, |d| d.min(cap))
}

fn follow(
    dir: &Path,
    want: &Want,
    missed: &dyn Fn(bool),
    log: &dyn Fn(&str),
    retry: (Duration, Duration),
) {
    let (m, wake) = &**want;
    let mut last = false;
    // A Stop being sent again to a node that isn't running, logged once until it is taken.
    let mut waiting = false;
    // The last refusal logged, so one the node repeats is logged once.
    let mut refused: Option<String> = None;
    // The state the node didn't confirm, how many times it was tried, and when it goes again.
    let mut again: Option<(bool, u32, Instant)> = None;
    // The last try was a Stop that found no node where one ran: the follower looks for it back.
    let mut down = false;
    loop {
        let (stopped, tries) = {
            let mut w = m.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                // A state the app set since is sent at once, and starts its own backoff.
                if let Some(s) = w.take() {
                    break (s, 1);
                }
                match again {
                    Some((s, n, at)) => {
                        let now = Instant::now();
                        if now >= at {
                            break (s, n + 1);
                        }
                        // A node that is back takes a waiting Stop now, not at the end of its wait.
                        // It is looked for without the lock, so `set` never waits on a connect.
                        if down {
                            drop(w);
                            let back = answers(dir);
                            w = m.lock().unwrap_or_else(|e| e.into_inner());
                            if w.is_some() {
                                continue;
                            }
                            if back {
                                break (s, n + 1);
                            }
                        }
                        let nap = if down {
                            (at - now).min(retry.0)
                        } else {
                            at - now
                        };
                        w = wake
                            .wait_timeout(w, nap)
                            .unwrap_or_else(|e| e.into_inner())
                            .0;
                    }
                    None => w = wake.wait(w).unwrap_or_else(|e| e.into_inner()),
                }
            }
        };
        again = None;
        down = false;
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
                refused = None;
                if std::mem::take(&mut waiting) {
                    log("this Mac's node is back and took stop");
                }
                continue;
            }
            // A missed Resume leaves the agents stopped.
            Err(e) if e == NOT_RUNNING && !stopped => {
                missed(false);
                continue;
            }
            // Until a node that ran here is back to take the Stop, its agents may run.
            Err(e) if e == NOT_RUNNING => {
                missed(ran);
                down = ran;
                // A node that comes back and refuses again says so again.
                refused = None;
                if !ran {
                    waiting = false;
                } else if !std::mem::replace(&mut waiting, true) {
                    log(&stop_retry_line(retry));
                }
            }
            Err(e) => {
                missed(stopped);
                let line = format!("this Mac's node didn't take {method}: {e}");
                if refused.as_ref() != Some(&line) {
                    log(&line);
                    refused = Some(line);
                }
            }
        }
        // Unless a newer state comes meanwhile, this one goes again, each wait twice the last.
        again = Some((stopped, tries, Instant::now() + retry_after(tries, retry)));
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
    fn a_stop_that_leaves_processes_running_says_so_in_a_plain_sentence() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(contract::dir(d.path())).unwrap();
        stand_in(&contract::dir(d.path()), |id| {
            Message::error(id, contract::STILL_RUNNING)
        });
        let e = stop_agent(d.path(), "a1").unwrap_err();
        assert_eq!(
            format!("Atlas didn't stop: {e}"),
            "Atlas didn't stop: some of its processes are still running."
        );

        // Any other refusal still says it came from the node.
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(contract::dir(d.path())).unwrap();
        stand_in(&contract::dir(d.path()), |id| {
            Message::error(id, "agent.stop names the agent")
        });
        let e = stop_agent(d.path(), "a1").unwrap_err();
        assert_eq!(
            e,
            "This Mac's Yoke node refused: agent.stop names the agent"
        );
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
    fn the_pairing_is_the_one_the_node_vouches_for_not_what_server_json_says() {
        // An agent rewrote server.json to name another of the person's Macs; the node, which
        // checks its signature, still reports its own.
        let d = tempfile::tempdir().unwrap();
        std::fs::write(
            crate::yoked::pairing::Paired::path(d.path()),
            json!({"server": "https://yoke.is", "user": "user_a", "node": "n-bbbbbbbbbbbbbbbb"})
                .to_string(),
        )
        .unwrap();
        assert_eq!(
            crate::yoked::pairing::Paired::unverified(d.path()).map(|p| p.node),
            Some("n-bbbbbbbbbbbbbbbb".into()),
            "the file names the other Mac"
        );
        stand_in(d.path(), |id| {
            Message::ok(
                id,
                json!({"paired": {"server": "https://yoke.is", "node": "n-aaaaaaaaaaaaaaaa"}}),
            )
        });
        assert_eq!(
            paired(d.path()).unwrap(),
            Some(("https://yoke.is".into(), "n-aaaaaaaaaaaaaaaa".into()))
        );

        // A node that signed no pairing has none, whatever the file says.
        let d2 = tempfile::tempdir().unwrap();
        std::fs::copy(
            crate::yoked::pairing::Paired::path(d.path()),
            crate::yoked::pairing::Paired::path(d2.path()),
        )
        .unwrap();
        stand_in(d2.path(), |id| Message::ok(id, json!({"paired": null})));
        assert_eq!(paired(d2.path()).unwrap(), None);

        // No node, no pairing to act on: nothing is revoked on the file's word.
        let d3 = tempfile::tempdir().unwrap();
        assert_eq!(paired(d3.path()).unwrap_err(), NOT_RUNNING);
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
        let f = Follower::new(d.path().to_path_buf(), |_| {});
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
        let f = Follower::new(dir.to_path_buf(), move |missed| {
            if let Some(stop) = told.upgrade() {
                stop.set_node_unconfirmed(missed);
            }
        });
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
        let f = Follower::new(d.path().to_path_buf(), move |missed| {
            t.lock().unwrap().push(missed.to_string())
        });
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
                stop_retry_line((RETRY, RETRY_CAP)),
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
    fn a_retry_waits_twice_as_long_as_the_last_up_to_a_minute() {
        let waits: Vec<u64> = (1..=8)
            .map(|n| retry_after(n, (RETRY, RETRY_CAP)).as_secs())
            .collect();
        assert_eq!(waits, [5, 10, 20, 40, 60, 60, 60, 60]);
        assert_eq!(retry_after(u32::MAX, (RETRY, RETRY_CAP)), RETRY_CAP);
    }

    /// A stand-in node that refuses every stop and takes everything else, recording each request's
    /// method and when it came.
    fn refusing_stops(dir: &Path) -> std::sync::Arc<std::sync::Mutex<Vec<(String, Instant)>>> {
        let at: std::sync::Arc<std::sync::Mutex<Vec<(String, Instant)>>> = Default::default();
        let l = UnixListener::bind(dir.join(contract::CALL_SOCKET)).unwrap();
        let a = at.clone();
        // one-shot: a test's stand-in node, which ends with the test process.
        std::thread::spawn(move || {
            for c in l.incoming().flatten() {
                let mut out = c.try_clone().unwrap();
                for line in BufReader::new(c).lines().map_while(Result::ok) {
                    let Ok(Message::Request { id, method, .. }) = Message::parse(&line) else {
                        continue;
                    };
                    let m = if method == "connect" {
                        Message::ok(&id, json!({"version": 1}))
                    } else {
                        a.lock().unwrap().push((method.clone(), Instant::now()));
                        if method == "stop" {
                            Message::error(&id, "busy")
                        } else {
                            Message::ok(&id, json!({}))
                        }
                    };
                    writeln!(out, "{}", m.to_line()).unwrap();
                }
            }
        });
        at
    }

    fn sent(
        at: &std::sync::Arc<std::sync::Mutex<Vec<(String, Instant)>>>,
        method: &str,
    ) -> Vec<Instant> {
        let at = at.lock().unwrap();
        at.iter()
            .filter(|(m, _)| m == method)
            .map(|(_, t)| *t)
            .collect()
    }

    fn wait_for(done: impl Fn() -> bool, within: Duration) {
        let end = Instant::now() + within;
        while !done() && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    #[test]
    fn a_stop_the_node_keeps_refusing_goes_again_less_and_less_often() {
        let d = tempfile::tempdir().unwrap();
        let at = refusing_stops(d.path());
        let retry = (Duration::from_millis(40), Duration::from_millis(160));
        let f = Follower::retrying(d.path().to_path_buf(), |_| {}, |_| {}, retry);
        f.set(true);
        wait_for(|| sent(&at, "stop").len() >= 6, Duration::from_secs(10));
        let tries = sent(&at, "stop");
        assert!(tries.len() >= 6, "{} tries", tries.len());
        // Each wait is at least the backoff's: 40, 80, 160 ms, then the 160 ms cap.
        let least = [40, 80, 160, 160, 160].map(Duration::from_millis);
        for (n, pair) in tries.windows(2).take(5).enumerate() {
            let waited = pair[1] - pair[0];
            assert!(
                waited >= least[n],
                "try {}: waited {waited:?}, under {:?}",
                n + 2,
                least[n]
            );
        }
        // And no wait is far past the cap.
        let longest = tries.windows(2).map(|p| p[1] - p[0]).max().unwrap();
        assert!(longest < Duration::from_secs(3), "waited {longest:?}");
    }

    #[test]
    fn a_stop_waiting_to_go_again_leaves_nothing_queued() {
        let d = tempfile::tempdir().unwrap();
        let at = refusing_stops(d.path());
        let retry = (Duration::from_secs(30), Duration::from_secs(60));
        let f = Follower::retrying(d.path().to_path_buf(), |_| {}, |_| {}, retry);
        f.set(true);
        wait_for(|| !sent(&at, "stop").is_empty(), Duration::from_secs(10));
        // The follower is between tries: whatever runs while nothing is queued (a node update)
        // isn't held back by a Stop the node hasn't taken.
        let queued = || *f.want.0.lock().unwrap();
        wait_for(|| queued().is_none(), Duration::from_secs(2));
        assert_eq!(queued(), None, "the Stop still sits in the queue");
        assert_eq!(sent(&at, "stop").len(), 1);
    }

    #[test]
    fn a_stop_reaches_a_node_that_is_back_without_waiting_out_its_backoff() {
        let d = tempfile::tempdir().unwrap();
        // A node that crashed: its socket is left, and nothing listens on it.
        drop(UnixListener::bind(d.path().join(contract::CALL_SOCKET)).unwrap());
        let tries: std::sync::Arc<std::sync::atomic::AtomicUsize> = Default::default();
        let t = tries.clone();
        let retry = (Duration::from_millis(20), Duration::from_secs(60));
        let f = Follower::retrying(
            d.path().to_path_buf(),
            move |_| {
                t.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            },
            |_| {},
            retry,
        );
        f.set(true);
        // The flag before the first try, then one per try: after 8 tries the next waits 2.56 s.
        let count = || tries.load(std::sync::atomic::Ordering::SeqCst);
        wait_for(|| count() >= 9, Duration::from_secs(20));
        let back = Instant::now();
        let seen = node(d.path(), |_, _| false, None);
        wait_for(|| !seen.lock().unwrap().is_empty(), Duration::from_secs(10));
        assert_eq!(*seen.lock().unwrap(), ["stop agents"]);
        assert!(
            back.elapsed() < Duration::from_millis(1500),
            "the node got the Stop {:?} after it was back",
            back.elapsed()
        );
    }

    #[test]
    fn a_refusal_the_node_repeats_is_logged_once() {
        let d = tempfile::tempdir().unwrap();
        let at = refusing_stops(d.path());
        let logged: Seen = Default::default();
        let l = logged.clone();
        let retry = (Duration::from_millis(10), Duration::from_millis(20));
        let f = Follower::retrying(
            d.path().to_path_buf(),
            |_| {},
            move |line| l.lock().unwrap().push(line.to_string()),
            retry,
        );
        f.set(true);
        wait_for(|| sent(&at, "stop").len() >= 4, Duration::from_secs(10));
        assert!(sent(&at, "stop").len() >= 4);
        assert_eq!(
            *logged.lock().unwrap(),
            ["this Mac's node didn't take stop: This Mac's Yoke node refused: busy"]
        );
    }

    #[test]
    fn a_new_state_goes_at_once_and_starts_its_own_backoff() {
        let d = tempfile::tempdir().unwrap();
        let at = refusing_stops(d.path());
        let retry = (Duration::from_millis(100), Duration::from_secs(60));
        let f = Follower::retrying(d.path().to_path_buf(), |_| {}, |_| {}, retry);
        f.set(true);
        // Tries after 100, 200, 400 and 800 ms: the next would wait 1.6 s.
        wait_for(|| sent(&at, "stop").len() >= 5, Duration::from_secs(10));
        assert_eq!(sent(&at, "stop").len(), 5);
        let asked = Instant::now();
        f.set(false);
        wait_for(|| !sent(&at, "resume").is_empty(), Duration::from_secs(10));
        let resumed = sent(&at, "resume")[0];
        assert!(
            resumed - asked < Duration::from_secs(1),
            "the Resume waited out the Stop's backoff: {:?}",
            resumed - asked
        );
        // A Stop after it starts again from the first wait, not from the last one's 1.6 s.
        f.set(true);
        wait_for(|| sent(&at, "stop").len() >= 7, Duration::from_secs(10));
        let stops = sent(&at, "stop");
        assert!(
            stops[6] - stops[5] < Duration::from_secs(1),
            "the new Stop's first retry waited {:?}",
            stops[6] - stops[5]
        );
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
