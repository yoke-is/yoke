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
/// How long the Stop follower waits before sending a state the node didn't confirm again.
const RETRY: Duration = Duration::from_secs(5);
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
            return Err(format!("This Mac's Yoke node refused: {why}"));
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
pub fn start_agent(
    home: &Path,
    project: &str,
    name: &str,
    folder: &str,
    prompt: &str,
    model: Option<&str>,
    effort: Option<&str>,
) -> Result<String, String> {
    ensure(home)?;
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
/// state is sent, and one the node didn't confirm is sent again. A Stop also goes again while the
/// node isn't running, since its agents can outlive it.
pub struct Follower {
    want: Want,
}

impl Follower {
    /// Start the follower's thread for the node in `dir`. It calls `missed` with `true` when it
    /// sends a new Stop and, after each try, with whether the node failed to take a Stop, so Stop's
    /// status can say its agents may still run.
    pub fn new(dir: std::path::PathBuf, missed: impl Fn(bool) + Send + 'static) -> Follower {
        let want: Want = Default::default();
        let w = want.clone();
        // process-lifetime: the one thread that tells the node about Stop and Resume.
        std::thread::spawn(move || follow(&dir, &w, &missed));
        Follower { want }
    }

    /// The app is now stopped (`true`) or resumed.
    pub fn set(&self, stopped: bool) {
        let (m, wake) = &*self.want;
        *m.lock().unwrap_or_else(|e| e.into_inner()) = Some(stopped);
        wake.notify_one();
    }
}

fn follow(dir: &Path, want: &Want, missed: &dyn Fn(bool)) {
    let (m, wake) = &**want;
    let mut last = false;
    loop {
        let stopped = {
            let mut w = m.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                if let Some(s) = w.take() {
                    break s;
                }
                w = wake.wait(w).unwrap_or_else(|e| e.into_inner());
            }
        };
        let method = if stopped { "stop" } else { "resume" };
        // Kitchens stay the app's to suspend and reopen: the node ends only its own agents.
        let params = if stopped {
            json!({"agents_only": true})
        } else {
            json!({})
        };
        // The node answers a Stop only once its agents have ended, so until then they may run.
        if stopped && !last {
            missed(true);
        }
        last = stopped;
        match ask(dir, method, params) {
            Ok(_) => {
                missed(false);
                continue;
            }
            // A missed Resume leaves the agents stopped. Agents can outlive a node that crashed,
            // so a Stop goes again until the node is back to take it, without naming it meanwhile.
            Err(e) if e == NOT_RUNNING => {
                missed(false);
                if !stopped {
                    continue;
                }
            }
            Err(e) => {
                missed(stopped);
                crate::applog::write(&format!("this Mac's node didn't take {method}: {e}"));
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

    /// A stand-in node for any number of connections, recording each request's method. It refuses
    /// the first stop.
    fn recording(dir: &Path) -> std::sync::Arc<std::sync::Mutex<Vec<String>>> {
        node(dir, true, Duration::ZERO)
    }

    /// A stand-in node recording each request's method, which answers each after `slow`.
    fn node(
        dir: &Path,
        refuse_first: bool,
        slow: Duration,
    ) -> std::sync::Arc<std::sync::Mutex<Vec<String>>> {
        let seen: std::sync::Arc<std::sync::Mutex<Vec<String>>> = Default::default();
        let l = UnixListener::bind(dir.join(contract::CALL_SOCKET)).unwrap();
        let s = seen.clone();
        // one-shot: a test's stand-in node, which ends with the test process.
        std::thread::spawn(move || {
            for c in l.incoming().flatten() {
                let mut out = c.try_clone().unwrap();
                for line in BufReader::new(c).lines().map_while(Result::ok) {
                    let Ok(Message::Request { id, method, params }) = Message::parse(&line) else {
                        continue;
                    };
                    if method != "connect" {
                        let only = params.get("agents_only") == Some(&Value::Bool(true));
                        let seen = if only {
                            format!("{method} agents")
                        } else {
                            method.clone()
                        };
                        s.lock().unwrap().push(seen);
                    }
                    std::thread::sleep(slow);
                    // The first stop isn't confirmed, so the follower sends it again.
                    let refused = refuse_first && method == "stop" && s.lock().unwrap().len() == 1;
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

    #[test]
    fn the_follower_sends_the_latest_state_again_until_the_node_takes_it() {
        let d = tempfile::tempdir().unwrap();
        let seen = recording(d.path());
        let f = Follower::new(d.path().to_path_buf(), |_| {});
        f.set(true);
        let until = Instant::now() + Duration::from_secs(10);
        while seen.lock().unwrap().len() < 2 && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(*seen.lock().unwrap(), ["stop agents", "stop agents"]);
        f.set(false);
        while seen.lock().unwrap().len() < 3 && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            *seen.lock().unwrap(),
            ["stop agents", "stop agents", "resume"]
        );
    }

    #[test]
    fn stops_status_names_the_node_until_it_takes_the_stop() {
        use std::sync::Arc;
        let d = tempfile::tempdir().unwrap();
        let seen = recording(d.path());
        let home = tempfile::tempdir().unwrap();
        let stop = Arc::new(crate::stop::Stop::load(home.path()));
        // Wired as the app wires it.
        let told = Arc::downgrade(&stop);
        let f = Follower::new(d.path().to_path_buf(), move |missed| {
            if let Some(stop) = told.upgrade() {
                stop.set_node_unconfirmed(missed);
            }
        });
        stop.subscribe(move |stopped| f.set(stopped));
        let shown: Arc<std::sync::Mutex<Vec<bool>>> = Default::default();
        let (w, s) = (shown.clone(), Arc::downgrade(&stop));
        stop.watch(move || {
            if let Some(s) = s.upgrade() {
                w.lock().unwrap().push(s.state().node_unconfirmed);
            }
        });
        stop.stop("key");
        let until = Instant::now() + Duration::from_secs(10);
        // The stand-in refuses the first stop: the bar is told the node's agents may still run.
        while seen.lock().unwrap().is_empty() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(stop.state().node_unconfirmed);
        assert_eq!(*seen.lock().unwrap(), ["stop agents"]);
        // It takes the next one, sent again by the follower, and the bar clears.
        while stop.state().node_unconfirmed && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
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
        let seen = node(d.path(), false, Duration::from_millis(1500));
        let home = tempfile::tempdir().unwrap();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(home.path()));
        wired(d.path(), &stop);
        stop.stop("key");
        let until = Instant::now() + Duration::from_secs(10);
        while seen.lock().unwrap().is_empty() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(10));
        }
        // The node has the Stop but hasn't answered: its agents may still run.
        assert!(stop.state().node_unconfirmed);
        while stop.state().node_unconfirmed && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!stop.state().node_unconfirmed);
        assert_eq!(*seen.lock().unwrap(), ["stop agents"]);
    }

    #[test]
    fn a_stop_reaches_a_node_that_comes_back_after_a_crash() {
        let d = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(home.path()));
        wired(d.path(), &stop);
        stop.stop("key");
        std::thread::sleep(Duration::from_millis(300));
        // While the node is down, the bar doesn't name it.
        assert!(!stop.state().node_unconfirmed);
        let seen = node(d.path(), false, Duration::ZERO);
        let until = Instant::now() + RETRY + Duration::from_secs(5);
        while seen.lock().unwrap().is_empty() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(*seen.lock().unwrap(), ["stop agents"]);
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
