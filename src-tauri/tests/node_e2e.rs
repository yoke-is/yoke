//! `yoked` end to end as launchd runs it: the built binary's `run` and `call`, with no Claude or
//! Codex credentials. A stand-in `claude` answers `auth status`, speaks Claude Code's stream-json,
//! reports on its per-agent connection and starts children (one in a session of its own), then
//! works until stopped. A stand-in `codex` answers `login status` and speaks `codex app-server`'s
//! JSON-RPC for one turn. The node runs in a scratch HOME with no machine.json (no pairing) and no
//! `kitchen` on its PATH.
//!
//! This is the real node, with no stand-in for the person's Touch ID or password: agents here
//! start at any level without asking, and raising a running Concierge, which asks, is refused.
#![cfg(all(unix, feature = "dev-tools"))]

use serde_json::Value;
use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use yoke_lib::yoked::confirm::{REAL_PROMPT, REFUSED};

const YOKED: &str = env!("CARGO_BIN_EXE_yoked");
/// How long any one wait or `yoked call` may take before the test fails.
const WAIT: Duration = Duration::from_secs(30);

const CLAUDE: &str = r#"#!/bin/sh
[ "$1" = auth ] && { echo '{"loggedIn": true}'; exit 0; }
while read -r line; do
  case "$line" in
    *control_request*) echo '{"type":"control_response","response":{"subtype":"success","request_id":"open"}}' ;;
    *'"type":"user"'*)
      echo '{"type":"system","subtype":"init","session_id":"stub","model":"stub","tools":[]}'
      echo '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"working"}]}}'
      printf '%s\n' '{"request":"r1","method":"report","text":"stub reporting"}' >&3
      read -r answer <&3
      sleep 1000 & echo $! > child.pid
      perl -e 'use POSIX; POSIX::setsid(); sleep 1000' & echo $! > own-session.pid
      echo $$ > root.pid
      echo '{"type":"result","subtype":"success","is_error":false,"result":"still working"}' ;;
  esac
done
wait
"#;

const CODEX: &str = r#"#!/bin/sh
[ "$1" = login ] && { echo 'Logged in'; exit 0; }
while read -r line; do
  printf '%s\n' "$line" >> codex-in.txt
  case "$line" in
    *'"method":"initialize"'*) echo '{"id":1,"result":{}}' ;;
    *'"method":"config/read"'*) echo '{"id":2,"result":{"config":{}}}' ;;
    *'"method":"thread/start"'*) echo '{"id":3,"result":{"thread":{"id":"t1"}}}' ;;
    *'"method":"turn/start"'*)
      echo '{"id":4,"result":{}}'
      echo '{"method":"turn/started","params":{"threadId":"t1","turn":{"id":"u1","status":"inProgress"}}}'
      echo '{"method":"item/completed","params":{"threadId":"t1","item":{"type":"agentMessage","text":"codex stub answered","phase":"final_answer"}}}'
      echo '{"method":"turn/completed","params":{"threadId":"t1","turn":{"id":"u1","status":"completed"}}}' ;;
  esac
done
"#;

/// The node's PATH: the stand-ins first, then only the system's folders.
fn node_path(home: &Path) -> String {
    format!(
        "{}:/usr/bin:/bin:/usr/sbin:/sbin",
        home.join("bin").display()
    )
}

/// A running `yoked run`, ended with every process it named in `work` when the test ends.
struct Node {
    home: tempfile::TempDir,
    child: Child,
}

impl Drop for Node {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        for dir in ["work", "codex-work", "yolo", "raise"] {
            for f in fs::read_dir(self.home.path().join(dir))
                .into_iter()
                .flatten()
                .flatten()
            {
                if f.path().extension().is_some_and(|e| e == "pid") {
                    if let Some(pid) = fs::read_to_string(f.path())
                        .ok()
                        .and_then(|s| s.trim().parse::<i32>().ok())
                    {
                        // Only one that still runs: an ended one's pid may be another's now.
                        if running(pid) {
                            // SAFETY: kill only sends a signal, to a pid the stand-in wrote.
                            unsafe { libc::kill(pid, libc::SIGKILL) };
                        }
                    }
                }
            }
        }
    }
}

impl Node {
    fn start() -> Node {
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join("bin");
        fs::create_dir_all(&bin).unwrap();
        for (name, stub) in [("claude", CLAUDE), ("codex", CODEX)] {
            fs::write(bin.join(name), stub).unwrap();
            fs::set_permissions(bin.join(name), fs::Permissions::from_mode(0o755)).unwrap();
        }
        let log = fs::File::create(home.path().join("yoked.log")).unwrap();
        // A shell yoked doesn't read a login PATH from, so it keeps this PATH and finds the
        // stand-ins, not the claude on this Mac's login PATH.
        let child = Command::new(YOKED)
            .arg("run")
            .env("HOME", home.path())
            .env("SHELL", "/usr/bin/false")
            .env("PATH", node_path(home.path()))
            // Someone who lets their own development node ask doesn't mean a test's.
            .env_remove(REAL_PROMPT)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(log)
            .spawn()
            .unwrap();
        let node = Node { home, child };
        // Its socket can be there a moment before it listens: ready once a call is answered.
        node.wait_for("answer on its socket", || {
            let ask = serde_json::json!({"request": "ready", "method": "agent.list"});
            node.dir().join("call.sock").exists()
                && node.call(ask).iter().any(|m| m["response"] == "ready")
        });
        node
    }

    fn dir(&self) -> PathBuf {
        self.home.path().join(".yoke/yoked")
    }

    fn work(&self, dir: &str) -> PathBuf {
        let w = self.home.path().join(dir);
        fs::create_dir_all(&w).unwrap();
        w
    }

    fn wait_for(&self, what: &str, mut done: impl FnMut() -> bool) {
        let until = Instant::now() + WAIT;
        while !done() {
            let log = fs::read_to_string(self.home.path().join("yoked.log")).unwrap_or_default();
            assert!(
                Instant::now() < until,
                "no {what} in {WAIT:?}; yoked said: {log}"
            );
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// `yoked call` with `connect` and then `request`: every message it printed but pings and
    /// the answer to `connect`. It fails the test when it takes longer than [`WAIT`].
    fn call(&self, request: Value) -> Vec<Value> {
        let mut c = Command::new(YOKED)
            .arg("call")
            .env("HOME", self.home.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut stdin = c.stdin.take().unwrap();
        // A call that ended early fails its write; what it printed says why.
        let connect = r#"{"request":"c0","method":"connect","versions":[1,1]}"#;
        let _ = writeln!(stdin, "{connect}\n{request}");
        drop(stdin);
        let mut stdout = c.stdout.take().unwrap();
        // one-shot: reads one call's output until it ends.
        let reader = std::thread::spawn(move || {
            let mut out = String::new();
            let _ = stdout.read_to_string(&mut out);
            out
        });
        let until = Instant::now() + WAIT;
        while c.try_wait().unwrap().is_none() {
            if Instant::now() >= until {
                let _ = c.kill();
                let _ = c.wait();
                panic!("yoked call didn't end in {WAIT:?}: {request}");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        reader
            .join()
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap_or_else(|e| panic!("{e}: {l}")))
            .filter(|m: &Value| m.get("ping").is_none() && m["response"] != "c0")
            .collect()
    }

    /// The answer to the request `id` in a call's output.
    fn answer(&self, request: Value) -> Value {
        let id = request["request"].clone();
        let out = self.call(request);
        out.iter()
            .find(|m| m["response"] == id)
            .cloned()
            .unwrap_or_else(|| panic!("no answer to {id} in {out:?}"))
    }

    /// The events since the node started.
    fn events(&self, id: &str) -> Vec<Value> {
        self.call(serde_json::json!({"request": id, "method": "attach", "since": 0}))
    }
}

/// Whether `pid` runs and isn't a zombie; never panics, since `Drop` asks it too.
fn running(pid: i32) -> bool {
    Command::new("ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .output()
        .is_ok_and(|out| {
            let stat = String::from_utf8_lossy(&out.stdout);
            !stat.trim().is_empty() && !stat.contains('Z')
        })
}

fn pid_in(f: &Path) -> i32 {
    let s = fs::read_to_string(f).unwrap_or_else(|e| panic!("{}: {e}", f.display()));
    s.trim()
        .parse()
        .unwrap_or_else(|e| panic!("{}: {e}: {s:?}", f.display()))
}

#[test]
fn a_claude_agent_starts_reports_and_its_whole_tree_stops() {
    let n = Node::start();
    assert!(!n.dir().join("machine.json").exists());
    let kitchen = Command::new("/bin/sh")
        .args(["-c", "command -v kitchen"])
        .env("PATH", node_path(n.home.path()))
        .status()
        .unwrap();
    assert!(!kitchen.success(), "kitchen is on the node's PATH");

    let work = n.work("work");
    let r = n.answer(
        serde_json::json!({"request": "e2e-1", "method": "agent.start",
        "name": "stub", "project": "e2e", "folder": work, "prompt": "work",
        "autonomy": "intern"}),
    );
    assert_eq!(r["state"], "done", "{r}");
    let files = ["root.pid", "child.pid", "own-session.pid"];
    n.wait_for("pid files", || {
        files
            .iter()
            .all(|f| fs::read_to_string(work.join(f)).is_ok_and(|s| s.ends_with('\n')))
    });
    let pids: Vec<i32> = files.iter().map(|f| pid_in(&work.join(f))).collect();
    for &p in &pids {
        assert!(running(p), "{p} of {pids:?} isn't running");
    }

    let output = n.dir().join("agents/e2e-1/output.log");
    let log = fs::read_to_string(&output).unwrap_or_else(|e| panic!("{output:?}: {e}"));
    assert!(
        !log.contains(r#""type":"#),
        "the agent's stdout is in {output:?}: {log}"
    );

    let reported = n.events("a1").into_iter().any(|e| {
        e["kind"] == "agent.report" && e["agent"] == "e2e-1" && e["text"] == "stub reporting"
    });
    assert!(reported, "no report from e2e-1 on its own connection");

    let r = n.answer(
        serde_json::json!({"request": "e2e-stop-1", "method": "agent.stop",
        "agent": "e2e-1"}),
    );
    assert_eq!(r["result"], "cancelled", "{r}");
    n.wait_for("end of every process of the agent", || {
        pids.iter().all(|&p| !running(p))
    });
}

#[test]
fn a_codex_agent_answers_its_turn_and_ends() {
    let n = Node::start();
    let work = n.work("codex-work");
    let r = n.answer(
        serde_json::json!({"request": "e2e-2", "method": "agent.start",
        "name": "stub-codex", "project": "e2e", "folder": work, "prompt": "work",
        "runtime": "codex", "autonomy": "intern"}),
    );
    assert_eq!(r["state"], "done", "{r}");
    let of = |kind: &str, e: &Value| e["kind"] == kind && e["agent"] == "e2e-2";
    n.wait_for("agent.exited for e2e-2", || {
        n.events("a2").iter().any(|e| of("agent.exited", e))
    });
    let turn = n.events("a3").into_iter().find(|e| of("agent.turn", e));
    let turn = turn.expect("no agent.turn for e2e-2");
    assert_eq!(turn["text"], "codex stub answered", "{turn}");
    let sent = fs::read_to_string(work.join("codex-in.txt")).unwrap();
    assert!(sent.contains(r#""permissions":"yoke-folder""#), "{sent}");
}

#[test]
fn a_yolo_start_asks_nobody_and_a_raise_is_refused_and_opens_no_window() {
    let n = Node::start();
    let r = n.answer(
        serde_json::json!({"request": "e2e-3", "method": "agent.start",
        "name": "stub", "project": "e2e", "folder": n.work("yolo"), "prompt": "work",
        "autonomy": "yolo"}),
    );
    assert_eq!(r["state"], "done", "{r}");
    let r = n.answer(
        serde_json::json!({"request": "e2e-5", "method": "agent.start",
        "name": "lead", "project": "e2e", "folder": n.work("raise"), "prompt": "work",
        "role": "concierge", "autonomy": "intern"}),
    );
    assert_eq!(r["state"], "done", "{r}");
    let r = n.answer(
        serde_json::json!({"request": "e2e-6", "method": "agent.autonomy",
        "agent": "e2e-5", "autonomy": "yolo"}),
    );
    assert_eq!(r["state"], "failed", "{r}");
    assert_eq!(r["error"], REFUSED, "{r}");
    // The stand-ins work until they are stopped.
    for (stop, agent) in [("s3", "e2e-3"), ("s5", "e2e-5")] {
        let r =
            n.answer(serde_json::json!({"request": stop, "method": "agent.stop", "agent": agent}));
        assert_eq!(r["result"], "cancelled", "{r}");
    }
    let r = n.answer(serde_json::json!({"request": "e2e-4", "method": "node.status"}));
    assert_eq!(r["development"], true, "a released app replaces it: {r}");
}
