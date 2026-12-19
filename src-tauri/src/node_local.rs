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
    let not_running = |_| "This Mac's Yoke node isn't running.".to_string();
    let conn = UnixStream::connect(dir.join(contract::CALL_SOCKET)).map_err(not_running)?;
    conn.set_read_timeout(Some(ASK_TIMEOUT))
        .map_err(|e| e.to_string())?;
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
    let dir = contract::dir(home);
    if ask(&dir, "node.status", json!({})).is_ok() {
        return Ok(());
    }
    if !bundled.is_file() {
        return Err("This build of Yoke has no node to run agents with.".into());
    }
    let fail = |what: &str, e: std::io::Error| format!("couldn't {what}: {e}");
    let bin = contract::binary(home);
    std::fs::create_dir_all(bin.parent().expect("in a folder"))
        .map_err(|e| fail("make the node's folder", e))?;
    let tmp = bin.with_extension("new");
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
    let body = ask(&contract::dir(home), "agent.start", params)?;
    body.get("result")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| "This Mac's Yoke node didn't say which agent it started.".into())
}

/// Tell this Mac's node about the app's Stop or Resume, when it runs. A node that isn't running
/// runs no agents, so there's nothing to tell it.
pub fn follow_stop(home: &Path, stopped: bool) {
    let dir = contract::dir(home);
    if !dir.join(contract::CALL_SOCKET).exists() {
        return;
    }
    let method = if stopped { "stop" } else { "resume" };
    if let Err(e) = ask(&dir, method, json!({})) {
        if !e.contains("isn't running") {
            eprintln!("yoke: this Mac's node didn't take {method}: {e}");
        }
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

    #[test]
    fn request_ids_are_valid_and_never_repeat() {
        let (a, b) = (new_id("start"), new_id("start"));
        assert_ne!(a, b);
        assert!(contract::valid_id(&a), "{a}");
    }
}
