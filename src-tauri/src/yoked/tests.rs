//! `yoked` end to end: a real client on the node's real socket, with a stand-in kitchen.

use super::call::{self, Timing};
use super::contract::{Message, PROTOCOL_MAX, PROTOCOL_MIN};
use super::kitchen::Kitchen;
use super::server::{Server, Step, STOPPED};
use super::Shared;
use crate::bridge::KitchenInfo;
use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Default)]
struct StandInKitchen {
    suspended: Mutex<Vec<String>>,
    /// While set, `suspend` waits: a `stop` keeps running.
    hold: AtomicBool,
}

impl Kitchen for StandInKitchen {
    fn list(&self) -> Result<Vec<KitchenInfo>, String> {
        Ok(vec![KitchenInfo {
            id: "k1".into(),
            name: "chef".into(),
            cwd: None,
            running: true,
        }])
    }
    fn status(&self, _: &str) -> Result<String, String> {
        Ok(r#"{"kitchen_id":"k1","agents":[{"name":"eng1","role":"eng","state":"busy"}]}"#.into())
    }
    fn suspend(&self, id: &str) -> Result<(), String> {
        while self.hold.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(10));
        }
        self.suspended.lock().unwrap().push(id.into());
        Ok(())
    }
    fn version(&self) -> Option<String> {
        Some("kitchen 0.0.0".into())
    }
}

/// A node serving `yoke`, with its folder watch, for the rest of the test process.
struct Node {
    shared: Arc<Shared>,
    dir: PathBuf,
    /// The person's confirm, which always says yes and counts.
    confirm: Arc<super::confirm::StandIn>,
}

static NEVER: AtomicBool = AtomicBool::new(false);

fn node(yoke: &Path, kitchen: Arc<StandInKitchen>, timing: Timing) -> Node {
    let confirm = Arc::new(super::confirm::StandIn::new(true));
    let shared = Arc::new(Shared {
        server: Mutex::new(Server::open(yoke, kitchen.version()).unwrap()),
        kitchen,
        // A test's stand-in runtimes go in `yoke/bin`, found first.
        path: format!(
            "{}:{}",
            yoke.join("bin").display(),
            std::env::var("PATH").unwrap_or_default()
        ),
        grace: Duration::from_millis(500),
        confirm: confirm.clone(),
        // Never the Keychain in a test.
        new_key: || Ok(super::key::for_test()),
    });
    let dir = yoke.join("yoked");
    let l = call::listen(&dir).unwrap();
    let s = shared.clone();
    // one-shot: a test's socket, which ends with the test process.
    std::thread::spawn(move || call::serve(l, s, timing));
    let s = shared.clone();
    // one-shot: a test's watch, which ends with the test process.
    std::thread::spawn(move || super::watch_loop(&s, Duration::from_secs(60), &NEVER));
    Node {
        shared,
        dir,
        confirm,
    }
}

struct Client {
    out: UnixStream,
    input: BufReader<UnixStream>,
}

impl Client {
    fn open(n: &Node) -> Client {
        let s = UnixStream::connect(call::socket_path(&n.dir)).unwrap();
        s.set_read_timeout(Some(Duration::from_millis(100)))
            .unwrap();
        Client {
            out: s.try_clone().unwrap(),
            input: BufReader::new(s),
        }
    }

    /// Opened and connected at this build's versions.
    fn connected(n: &Node) -> Client {
        let mut c = Client::open(n);
        let v = [PROTOCOL_MIN, PROTOCOL_MAX];
        let r = c.ask("c0", "connect", json!({ "versions": v }));
        assert_eq!(body(&r)["ok"], true, "{r:?}");
        c
    }

    fn send(&mut self, m: &Message) {
        writeln!(self.out, "{}", m.to_line()).unwrap();
    }

    /// Send a request and wait for its response.
    fn ask(&mut self, id: &str, method: &str, params: Value) -> Message {
        self.send(&Message::request(id, method, params));
        let id = id.to_string();
        self.next(&move |m| matches!(m, Message::Response { id: i, .. } if *i == id))
    }

    fn next(&mut self, want: &dyn Fn(&Message) -> bool) -> Message {
        self.next_within(want, Duration::from_secs(5))
            .expect("no matching message")
    }

    fn next_within(&mut self, want: &dyn Fn(&Message) -> bool, wait: Duration) -> Option<Message> {
        let until = Instant::now() + wait;
        let mut line = String::new();
        while Instant::now() < until {
            match self.input.read_line(&mut line) {
                Ok(0) => return None,
                Ok(_) if line.ends_with('\n') => {
                    let m = Message::parse(line.trim()).unwrap();
                    line.clear();
                    if want(&m) {
                        return Some(m);
                    }
                }
                _ => {}
            }
        }
        None
    }
}

fn body(m: &Message) -> Value {
    m.to_value()
}

fn event(m: &Message) -> bool {
    matches!(m, Message::Event { .. })
}

fn connect_line() -> String {
    Message::request("c0", "connect", json!({"versions": [1, 1]})).to_line()
}

fn call_lines(n: &Node, lines: &[String]) -> Vec<Message> {
    let input = lines.join("\n") + "\n";
    let mut out = Vec::new();
    assert_eq!(call::client(&n.dir, &mut input.as_bytes(), &mut out), 0);
    String::from_utf8(out)
        .unwrap()
        .lines()
        .map(|l| Message::parse(l).unwrap())
        .collect()
}

fn wait_for(what: &str, cond: &dyn Fn() -> bool) {
    let until = Instant::now() + Duration::from_secs(5);
    while !cond() {
        assert!(Instant::now() < until, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_reply_reaches_an_attached_client_within_a_second_and_moves_only_after_ack() {
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    fs::create_dir_all(y.join("replies")).unwrap();
    fs::create_dir_all(y.join("outbox/p1")).unwrap();
    let n = node(y, Arc::default(), Timing::default());
    let mut c = Client::connected(&n);
    let a = body(&c.ask("a1", "attach", json!({"since": 0})));
    assert_eq!(
        (a["ok"].as_bool(), a["full"].as_bool()),
        (Some(true), Some(false))
    );

    let wrote = Instant::now();
    fs::write(y.join("replies/m1.1.md"), "done, see PR").unwrap();
    let ev = body(&c.next(&event));
    assert!(
        wrote.elapsed() < Duration::from_secs(1),
        "{:?}",
        wrote.elapsed()
    );
    assert_eq!(
        (ev["kind"].as_str(), ev["text"].as_str()),
        (Some("reply"), Some("done, see PR"))
    );
    std::thread::sleep(Duration::from_millis(300));
    assert!(y.join("replies/m1.1.md").exists(), "moved before the ack");

    fs::write(y.join("outbox/p1/a.md"), "@AP please").unwrap();
    let ob = body(&c.next(&event));
    assert_eq!(
        (ob["kind"].as_str(), ob["project"].as_str()),
        (Some("outbox"), Some("p1"))
    );
    assert!(y.join("outbox/p1/claimed/a.md").exists());
    let r = c.ask("k1", "ack", json!({"through": ob["event"]}));
    assert_eq!(body(&r)["ok"], true);
    assert!(y.join("replies/shown/m1.1.md").exists());
    assert!(y.join("outbox/p1/sent/a.md").exists());
    // Claimed once: no second event for either file.
    assert!(c.next_within(&event, Duration::from_millis(400)).is_none());
    assert_eq!(n.shared.lock().last(), 2);
}

#[test]
fn a_reply_written_in_two_parts_is_one_event_with_the_whole_text() {
    use std::io::Write;
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    fs::create_dir_all(y.join("replies")).unwrap();
    let n = node(y, Arc::default(), Timing::default());
    let mut c = Client::connected(&n);
    c.ask("a1", "attach", json!({"since": 0}));

    // The file exists, empty and then half written, before its writer is done with it.
    let mut f = fs::File::create(y.join("replies/m2.1.md")).unwrap();
    std::thread::sleep(Duration::from_millis(100));
    f.write_all(b"done, ").unwrap();
    f.flush().unwrap();
    std::thread::sleep(Duration::from_millis(100));
    f.write_all(b"see PR").unwrap();
    drop(f);

    let ev = body(&c.next(&event));
    assert_eq!(ev["text"].as_str(), Some("done, see PR"));
    assert!(c.next_within(&event, Duration::from_millis(600)).is_none());
    assert_eq!(n.shared.lock().last(), 1);
}

/// Mark `path` as written a while ago, as a file left before the node started would be.
fn aged(path: &Path) {
    let f = fs::File::options().write(true).open(path).unwrap();
    f.set_modified(std::time::SystemTime::now() - Duration::from_secs(5))
        .unwrap();
}

#[test]
fn a_restart_loses_no_event_and_attach_replays_from_since() {
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    fs::create_dir_all(y.join("replies")).unwrap();
    fs::write(y.join("replies/a.md"), "a").unwrap();
    fs::write(y.join("replies/b.md"), "b").unwrap();
    aged(&y.join("replies/a.md"));
    aged(&y.join("replies/b.md"));
    let mut s = Server::open(y, None).unwrap();
    assert_eq!(s.scan().unwrap(), 2);
    drop(s);
    // A file that arrived while the node was down, beside the two still unacknowledged.
    fs::write(y.join("replies/c.md"), "c").unwrap();
    let n = node(y, Arc::default(), Timing::default());
    let mut c = Client::connected(&n);
    let a = body(&c.ask("a1", "attach", json!({"since": 1})));
    assert_eq!(a["full"], false);
    let files: Vec<String> = (0..2)
        .map(|_| body(&c.next(&event))["file"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(files, vec!["b.md", "c.md"]);
    assert_eq!(n.shared.lock().last(), 3, "a.md and b.md were logged twice");
}

#[test]
fn attach_asks_for_the_full_state_when_it_cant_replay() {
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    let mut log = super::log::Log::open(&y.join("yoked/log")).unwrap();
    log.append_on(10, json!({})).unwrap();
    log.append_on(10, json!({})).unwrap();
    log.append(json!({})).unwrap();
    let id = log.id().to_string();
    drop(log);
    // Opening rotates out the old day, and events 1 and 2 with it.
    let n = node(y, Arc::default(), Timing::default());
    let mut c = Client::connected(&n);
    let mut full = |i: &str, p: Value| body(&c.ask(i, "attach", p))["full"].clone();
    assert_eq!(full("a1", json!({"since": 1})), true, "event 2 is gone");
    assert_eq!(full("a2", json!({"since": 2, "log": id})), false);
    assert_eq!(full("a3", json!({"since": 2, "log": "other"})), true);
    assert_eq!(full("a4", json!({"since": 9})), true, "ahead of the log");
}

#[test]
fn stop_is_saved_refuses_new_requests_and_holds_after_a_restart() {
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    let k = Arc::new(StandInKitchen::default());
    let n = node(y, k.clone(), Timing::default());
    let mut c = Client::connected(&n);
    let r = body(&c.ask("s1", "stop", json!({})));
    assert_eq!(
        (r["ok"].as_bool(), r["state"].as_str()),
        (Some(true), Some("done"))
    );
    assert_eq!(*k.suspended.lock().unwrap(), vec!["k1"]);
    drop(c);

    let mut s = Server::open(y, None).unwrap();
    assert!(s.stopped());
    let p = serde_json::Map::new();
    for method in ["agent.ask", "task.claim"] {
        assert_eq!(
            s.handle("x1", method, &p).unwrap(),
            Step::Reply(Message::error("x1", STOPPED)),
            "{method} while stopped"
        );
    }
    assert!(matches!(
        s.handle("q1", "node.status", &p).unwrap(),
        Step::Reply(Message::Response { ok: true, .. })
    ));
    assert!(matches!(
        s.handle("r1", "resume", &p).unwrap(),
        Step::Run { .. }
    ));
    assert!(!s.stopped());
    drop(s);
    assert!(!Server::open(y, None).unwrap().stopped());
}

#[test]
fn a_request_id_sent_twice_runs_once_on_the_socket_and_through_yoked_call() {
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    let k = Arc::new(StandInKitchen::default());
    let n = node(y, k.clone(), Timing::default());
    let first = Client::connected(&n).ask("req-7", "stop", json!({}));
    let again = Client::connected(&n).ask("req-7", "stop", json!({}));
    assert_eq!(again, first);
    let stop = Message::request("req-7", "stop", json!({})).to_line();
    let got = call_lines(&n, &[connect_line(), stop]);
    assert_eq!(got[1], first);
    assert_eq!(
        k.suspended.lock().unwrap().len(),
        1,
        "req-7 ran more than once"
    );
}

#[test]
fn a_request_id_sent_again_while_it_runs_gets_the_final_result_too() {
    let d = tempfile::tempdir().unwrap();
    let k = Arc::new(StandInKitchen::default());
    k.hold.store(true, Ordering::SeqCst);
    let n = node(d.path(), k.clone(), Timing::default());
    let (mut a, mut b) = (Client::connected(&n), Client::connected(&n));
    a.send(&Message::request("req-8", "stop", json!({})));
    wait_for("req-8 to start", &|| {
        fs::read_to_string(d.path().join("yoked/done.jsonl")).is_ok_and(|s| s.contains("req-8"))
    });
    b.send(&Message::request("req-8", "stop", json!({})));
    let resp = |m: &Message| matches!(m, Message::Response { id, .. } if id == "req-8");
    // Nothing for the resend until the request ends: never a bare "running".
    assert_eq!(b.next_within(&resp, Duration::from_millis(300)), None);
    k.hold.store(false, Ordering::SeqCst);
    let (first, again) = (a.next(&resp), b.next(&resp));
    assert_eq!(body(&first)["state"], "done", "{first:?}");
    assert_eq!(again, first);
    assert_eq!(
        k.suspended.lock().unwrap().len(),
        1,
        "req-8 ran more than once"
    );
}

#[test]
fn a_client_that_stops_reading_is_dropped_after_the_timeout() {
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    fs::create_dir_all(y.join("replies")).unwrap();
    // Far more than a socket's buffers hold, so the node's send blocks on a client not reading.
    let reply = "x".repeat(2 * 1024 * 1024);
    fs::write(y.join("replies/big.md"), &reply).unwrap();
    let t = Timing {
        ping: Duration::from_millis(100),
        offline: Duration::from_millis(500),
    };
    let n = node(y, Arc::default(), t.clone());
    let mut c = Client::connected(&n);
    c.input
        .get_ref()
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    c.send(&Message::request("a1", "attach", json!({"since": 0})));
    // The client keeps talking but reads nothing for well past the timeout.
    let until = Instant::now() + t.offline * 4;
    while Instant::now() < until {
        let _ = writeln!(c.out, "{}", Message::Ping.to_line());
        std::thread::sleep(Duration::from_millis(50));
    }
    // What the node sent before it gave up, then the end: never the whole event.
    let mut got = Vec::new();
    let read = std::io::Read::read_to_end(&mut c.input, &mut got);
    assert!(read.is_ok(), "the node kept the connection: {read:?}");
    let text = String::from_utf8_lossy(&got);
    let whole = text
        .lines()
        .any(|l| Message::parse(l).is_ok_and(|m| event(&m)));
    assert!(
        !whole,
        "the whole event went out, so the node waited for the client"
    );
}

#[test]
fn yoked_call_attaches_gets_the_events_so_far_and_ends() {
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    fs::create_dir_all(y.join("replies")).unwrap();
    fs::write(y.join("replies/r.md"), "hi").unwrap();
    let n = node(y, Arc::default(), Timing::default());
    wait_for("the reply logged", &|| n.shared.lock().last() == 1);
    let attach = Message::request("a1", "attach", json!({"since": 0})).to_line();
    let got: Vec<Value> = call_lines(&n, &[connect_line(), attach])
        .iter()
        .map(body)
        .collect();
    assert_eq!(got.len(), 3, "{got:?}");
    assert_eq!(
        (got[2]["event"].as_u64(), got[2]["file"].as_str()),
        (Some(1), Some("r.md"))
    );
}

#[test]
fn status_is_kept_in_memory_by_agent_and_never_logged() {
    let d = tempfile::tempdir().unwrap();
    let n = node(d.path(), Arc::default(), Timing::default());
    let s = super::server::read_status(n.shared.kitchen.as_ref());
    n.shared.lock().set_status(s);
    let mut c = Client::connected(&n);
    let st = body(&c.ask("q1", "node.status", json!({})));
    assert_eq!(
        st["kitchens"]["chef"]["agents"],
        json!([{"name": "eng1", "state": "busy"}])
    );
    assert_eq!(n.shared.lock().last(), 0, "status went into the log");
}

#[test]
fn a_full_reattach_still_gets_the_unsettled_replies_and_ack_stops_at_last() {
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    fs::create_dir_all(y.join("replies")).unwrap();
    fs::write(y.join("replies/a.md"), "a").unwrap();
    fs::write(y.join("replies/b.md"), "b").unwrap();
    let n = node(y, Arc::default(), Timing::default());
    wait_for("two replies logged", &|| n.shared.lock().last() == 2);
    let mut c = Client::connected(&n);
    c.ask("k0", "ack", json!({"through": 1}));
    assert!(y.join("replies/shown/a.md").exists());
    // A client in another log reattaches: full, but b.md, still unsettled, comes with it.
    let a = body(&c.ask("a1", "attach", json!({"since": 0, "log": "other"})));
    assert_eq!(a["full"], true);
    assert_eq!(body(&c.next(&event))["file"], "b.md");
    assert!(c.next_within(&event, Duration::from_millis(300)).is_none());
    // An ack past the last event settles only what exists.
    c.ask("k1", "ack", json!({"through": 99}));
    fs::write(y.join("replies/c.md"), "c").unwrap();
    assert_eq!(body(&c.next(&event))["file"], "c.md");
    std::thread::sleep(Duration::from_millis(200));
    assert!(
        y.join("replies/c.md").exists(),
        "an ack from before c.md settled it"
    );
}

#[test]
fn only_lines_the_node_reads_are_limited() {
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    fs::create_dir_all(y.join("replies")).unwrap();
    let big = "x".repeat(super::contract::MAX_LINE + 10);
    fs::write(y.join("replies/big.md"), &big).unwrap();
    let n = node(y, Arc::default(), Timing::default());
    wait_for("the big reply logged", &|| n.shared.lock().last() == 1);
    let mut c = Client::connected(&n);
    c.ask("a1", "attach", json!({"since": 0}));
    assert_eq!(
        body(&c.next(&event))["text"].as_str().map(str::len),
        Some(big.len())
    );
    let mut c = Client::connected(&n);
    writeln!(c.out, "{big}").unwrap();
    let r = c.next(&|m| matches!(m, Message::Response { ok: false, .. }));
    assert!(body(&r)["error"].as_str().unwrap().contains("1 MiB"));
}

#[test]
fn resume_deletes_stopped_json_and_a_second_yoked_finds_the_lock_held() {
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    let mut s = Server::open(y, None).unwrap();
    let p = serde_json::Map::new();
    assert!(matches!(
        s.handle("s1", "stop", &p).unwrap(),
        Step::Run { .. }
    ));
    assert!(y.join("yoked/stopped.json").exists());
    assert!(matches!(
        s.handle("r1", "resume", &p).unwrap(),
        Step::Run { .. }
    ));
    assert!(!y.join("yoked/stopped.json").exists());
    let dir = y.join("yoked");
    let first = super::lock(&dir).unwrap();
    assert!(first.is_some());
    assert!(super::lock(&dir).unwrap().is_none());
    drop(first);
    assert!(super::lock(&dir).unwrap().is_some());
}

#[test]
fn yoked_call_exits_3_when_no_node_runs() {
    let d = tempfile::tempdir().unwrap();
    let mut out = Vec::new();
    assert_eq!(
        call::client(d.path(), &mut "{}".as_bytes(), &mut out),
        call::NOT_RUNNING
    );
}

#[test]
fn connect_settles_a_version_and_comes_first() {
    let d = tempfile::tempdir().unwrap();
    let n = node(d.path(), Arc::default(), Timing::default());
    let mut c = Client::open(&n);
    assert_eq!(body(&c.ask("x1", "node.status", json!({})))["ok"], false);
    let none = body(&c.ask("c1", "connect", json!({"versions": [7, 9]})));
    assert_eq!(none["ok"], false);
    assert_eq!(none["versions"], json!([PROTOCOL_MIN, PROTOCOL_MAX]));
    assert!(none["error"]
        .as_str()
        .unwrap()
        .contains("update Yoke on this Mac"));
    let ok = body(&c.ask(
        "c2",
        "connect",
        json!({"versions": [1, 9], "client": "test"}),
    ));
    assert_eq!(
        (ok["ok"].as_bool(), ok["version"].as_u64()),
        (Some(true), Some(1))
    );
    assert!(ok["methods"].as_array().unwrap().contains(&json!("attach")));
    assert!(ok.get("key").is_none(), "no key shown until it is read");
    n.shared.lock().set_key("a2V5".into());
    let keyed = body(&c.ask("c3", "connect", json!({"versions": [1, 1]})));
    assert_eq!(keyed["key"], "a2V5");
    assert_eq!(body(&c.ask("x2", "node.status", json!({})))["ok"], true);
}

#[test]
fn the_node_pings_and_drops_a_silent_client() {
    let d = tempfile::tempdir().unwrap();
    let t = Timing {
        ping: Duration::from_millis(200),
        offline: Duration::from_millis(700),
    };
    let n = node(d.path(), Arc::default(), t.clone());
    let mut c = Client::connected(&n);
    let start = Instant::now();
    let ping = |m: &Message| *m == Message::Ping;
    c.next(&ping);
    c.next(&ping);
    let two = start.elapsed();
    assert!(two >= t.ping && two < t.ping * 4, "two pings took {two:?}");
    // The client says nothing more: the node closes the connection.
    let until = Instant::now() + Duration::from_secs(3);
    let closed = loop {
        let mut line = String::new();
        if let Ok(0) = c.input.read_line(&mut line) {
            break start.elapsed();
        }
        assert!(Instant::now() < until, "the node kept a silent client");
    };
    assert!(closed >= t.offline, "closed after {closed:?}");
    // A client that keeps talking stays connected.
    let mut c = Client::connected(&n);
    for i in 0..5 {
        std::thread::sleep(Duration::from_millis(250));
        c.send(&Message::Ping);
        let r = c.ask(&format!("s{i}"), "node.status", json!({}));
        assert_eq!(body(&r)["ok"], true);
    }
}

/// A stand-in `claude`: it leaves a background child, a child in a session of its own and an
/// orphan adopted by launchd, each pid in a file in its folder; asks its per-agent connection
/// who it is, reports, then tries to speak for the agent named in `other.txt` and to use tools
/// that aren't its own, each answer a line of `answers.txt`; lists any fd from 4 to 9 it
/// inherited in `leaked.txt`; then waits for ever.
const FAKE_CLAUDE: &str = r#"#!/bin/sh
[ "$1" = auth ] && { echo '{"loggedIn": true}'; exit 0; }
printf '%s\n' "$@" > args.txt
ask() { printf '%s\n' "$1" >&3; read -r line <&3; printf '%s\n' "$line" >> answers.txt; }
if [ -f sock.txt ]; then
  perl -MIO::Socket::UNIX -e '$s = IO::Socket::UNIX->new(Peer => $ARGV[0]) or exit 1;
    print $s qq({"request":"c0","method":"connect","versions":[1,1]}\n{"request":"r1","method":"resume"}\n);
    shutdown($s, 1); print while <$s>;' "$(cat sock.txt)" > sock-answer.txt
  echo done >> sock-done.txt
  wait; exit 0
fi
if [ -f later.txt ]; then
  mv later.txt waiting.txt
  while [ ! -f go.txt ]; do sleep 0.05; done
  printf '%s\n' '{"request":"g3","method":"start_agent","name":"helper","prompt":"help"}' >&3
  read -r line <&3; printf '%s\n' "$line" > later-answer.txt
  sleep 1000
fi
if [ -f start.txt ]; then
  mv start.txt started.txt
  printf '%s\n' '{"request":"g1","method":"start_agent","name":"helper","prompt":"help"}' >&3
  read -r line <&3; printf '%s\n' "$line" > start-answer.txt
  printf '%s\n' '{"request":"g2","method":"start_agent","name":"x","prompt":"y","folder":"/"}' >&3
  read -r line <&3; printf '%s\n' "$line" >> start-answer.txt
  wait; exit 0
fi
sleep 1000 & echo $! > bg.pid
perl -e 'use POSIX; POSIX::setsid(); sleep 1000' & echo $! > setsid.pid
( sleep 1000 & echo $! > orphan.pid )
other=$(cat other.txt 2>/dev/null)
ask '{"request":"w1","method":"whoami"}'
ask '{"request":"r1","method":"report","text":"hello"}'
ask '{"request":"r2","method":"report","agent":"'"$other"'","text":"spoof"}'
ask '{"request":"s1","method":"agent.stop","agent":"'"$other"'"}'
ask '{"request":"s2","method":"stop"}'
for fd in 4 5 6 7 8 9; do (: <&$fd) 2>/dev/null && echo $fd >> leaked.txt; done
echo $$ > root.pid
wait
"#;

/// Ends every agent the node started when a test ends, passed or not.
struct EndAgents(Arc<Shared>);

impl Drop for EndAgents {
    fn drop(&mut self) {
        let running = self.0.lock().agents.running();
        for pid in running.iter().filter_map(|a| a.pid) {
            super::tree::end(pid, Duration::ZERO);
        }
    }
}

/// A node whose `claude` is [`FAKE_CLAUDE`].
fn agent_node(home: &Path) -> Node {
    agent_node_with(home, Arc::new(StandInKitchen::default()))
}

fn agent_node_with(home: &Path, kitchen: Arc<StandInKitchen>) -> Node {
    use std::os::unix::fs::PermissionsExt;
    let bin = home.join("bin");
    fs::create_dir_all(&bin).unwrap();
    fs::write(bin.join("claude"), FAKE_CLAUDE).unwrap();
    fs::set_permissions(bin.join("claude"), fs::Permissions::from_mode(0o755)).unwrap();
    node(home, kitchen, Timing::default())
}

fn file_when_written(f: &Path) -> String {
    let until = Instant::now() + Duration::from_secs(10);
    while Instant::now() < until {
        if let Ok(s) = fs::read_to_string(f) {
            if s.ends_with('\n') {
                return s;
            }
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    panic!("{} never came", f.display());
}

fn pid_in(f: &Path) -> i32 {
    file_when_written(f).trim().parse().unwrap()
}

fn start(c: &mut Client, id: &str, folder: &Path) -> Message {
    c.ask(
        id,
        "agent.start",
        json!({"name": id, "project": "p1", "folder": folder, "prompt": "work"}),
    )
}

#[test]
fn stop_ends_the_agents_whole_process_tree() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let mut c = Client::connected(&n);
    let r = start(&mut c, "a1", &work);
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let pids: Vec<i32> = ["root.pid", "bg.pid", "setsid.pid", "orphan.pid"]
        .iter()
        .map(|f| pid_in(&work.join(f)))
        .collect();
    assert!(pids.iter().all(|&p| super::tree::running(p)), "{pids:?}");

    let r = c.ask("s1", "agent.stop", json!({"agent": "a1"}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    assert_eq!(body(&r)["result"], "cancelled");
    for p in &pids {
        assert!(!super::tree::running(*p), "{p} of {pids:?} still runs");
    }
    // Sent again, the same id gets the same answer and runs nothing.
    let again = c.ask("s1", "agent.stop", json!({"agent": "a1"}));
    assert_eq!(body(&again)["result"], "cancelled");
    let r = c.ask("s2", "agent.stop", json!({"agent": "a1"}));
    assert_eq!(body(&r)["result"], "already_finished");
    let r = c.ask("s3", "agent.stop", json!({"agent": "nobody"}));
    assert_eq!(body(&r)["result"], "not_found");
    let list = c.ask("l1", "agent.list", json!({}));
    assert_eq!(body(&list)["agents"][0]["life"], "stopped");
}

#[test]
fn global_stop_ends_every_agent_and_refuses_new_ones() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let mut c = Client::connected(&n);
    start(&mut c, "a1", &work);
    let bg = pid_in(&work.join("bg.pid"));
    let root = pid_in(&work.join("root.pid"));
    let r = c.ask("x1", "stop", json!({}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    assert!(!super::tree::running(bg) && !super::tree::running(root));
    let r = start(&mut c, "a2", &work);
    assert_eq!(body(&r)["error"], STOPPED);
}

#[test]
fn a_stop_for_agents_only_leaves_the_kitchens_running() {
    let home = tempfile::tempdir().unwrap();
    let k = Arc::new(StandInKitchen::default());
    let n = agent_node_with(home.path(), k.clone());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let mut c = Client::connected(&n);
    start(&mut c, "a1", &work);
    let root = pid_in(&work.join("root.pid"));
    let r = c.ask("x1", "stop", json!({"agents_only": true}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    assert!(!super::tree::running(root), "the agent still runs");
    assert!(
        k.suspended.lock().unwrap().is_empty(),
        "a kitchen was suspended"
    );
    let r = start(&mut c, "a2", &work);
    assert_eq!(body(&r)["error"], STOPPED);
}

#[test]
fn an_agents_connection_reaches_only_its_own_tools() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let (wa, wb) = (home.path().join("a"), home.path().join("b"));
    fs::create_dir_all(&wa).unwrap();
    fs::create_dir_all(&wb).unwrap();
    // A tries to speak for B, and to stop it.
    fs::write(wa.join("other.txt"), "b1\n").unwrap();
    let mut c = Client::connected(&n);
    c.ask("at", "attach", json!({"since": 0}));
    start(&mut c, "b1", &wb);
    pid_in(&wb.join("root.pid"));
    start(&mut c, "a1", &wa);
    pid_in(&wa.join("root.pid"));

    let answers: Vec<Value> = fs::read_to_string(wa.join("answers.txt"))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(
        answers[0]["agent"], "a1",
        "who it is comes from the connection"
    );
    assert_eq!(answers[1]["ok"], true, "{answers:?}");
    assert_eq!(answers[2]["ok"], false, "speaking for b1: {answers:?}");
    assert_eq!(answers[3]["ok"], false, "agent.stop isn't an agent's tool");
    assert_eq!(answers[4]["ok"], false, "stop isn't an agent's tool");
    assert!(
        !wa.join("leaked.txt").exists(),
        "a1 inherited another fd: {}",
        fs::read_to_string(wa.join("leaked.txt")).unwrap_or_default()
    );
    assert!(!wb.join("leaked.txt").exists(), "b1 inherited another fd");

    // B runs on, and every report in the log is a1's own.
    assert!(super::tree::running(pid_in(&wb.join("root.pid"))));
    let s = n.shared.lock();
    let reports: Vec<Value> = s
        .events_after(0)
        .unwrap()
        .into_iter()
        .map(|m| body(&m))
        .filter(|b| b["kind"] == "agent.report")
        .collect();
    drop(s);
    assert!(reports.iter().all(|r| r["text"] == "hello"), "{reports:?}");
    assert_eq!(reports.iter().filter(|r| r["agent"] == "a1").count(), 1);
    c.ask("s", "stop", json!({}));
}

/// A Concierge at `level` in its own folder asks its connection to start `helper` there, and
/// then to start one in `/`: the two answers.
fn concierge_asks(level: &str) -> (Vec<Value>, Value) {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("c");
    fs::create_dir_all(&work).unwrap();
    fs::write(work.join("start.txt"), "").unwrap();
    let mut c = Client::connected(&n);
    let r = c.ask(
        "con",
        "agent.start",
        json!({"name": "concierge", "project": "p1", "folder": work, "prompt": "lead",
               "role": "concierge", "autonomy": level}),
    );
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let answers = file_when_written(&work.join("start-answer.txt"));
    let until = Instant::now() + Duration::from_secs(10);
    while answers.lines().count() < 2 && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(20));
    }
    let answers = fs::read_to_string(work.join("start-answer.txt")).unwrap();
    let list = body(&c.ask("l", "agent.list", json!({})));
    c.ask("s", "stop", json!({}));
    let answers = answers
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    (answers, list)
}

#[test]
fn a_concierge_starts_agents_only_within_its_persons_autonomy() {
    let (answers, list) = concierge_asks("intern");
    assert_eq!(answers[0]["ok"], false, "{answers:?}");
    assert_eq!(
        answers[0]["error"],
        "At Intern, the Concierge asks its person before starting an agent."
    );
    assert_eq!(list["agents"].as_array().unwrap().len(), 1, "{list}");

    let (answers, list) = concierge_asks("teammate");
    assert_eq!(answers[0]["ok"], true, "{answers:?}");
    // It can't name another folder or project, so its agent works where it does.
    assert_eq!(answers[1]["ok"], false, "{answers:?}");
    let agents = list["agents"].as_array().unwrap();
    assert_eq!(agents.len(), 2, "{list}");
    let (con, helper) = (&agents[0], &agents[1]);
    assert_eq!(helper["name"], "helper");
    assert_eq!(helper["role"], "agent");
    assert_eq!(helper["folder"], con["folder"]);
    assert_eq!(helper["project"], con["project"]);
    assert!(helper.get("autonomy").is_none());
}

#[test]
fn only_teammate_and_above_let_a_concierge_start_an_agent() {
    use crate::risk::Autonomy;
    let allowed: Vec<bool> = Autonomy::ALL
        .iter()
        .map(|a| super::agents::may_start(Some(*a)))
        .collect();
    assert_eq!(allowed, [false, false, true, true, true]);
    assert!(!super::agents::may_start(None));
}

#[test]
fn an_agent_cant_use_the_apps_socket() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("w");
    fs::create_dir_all(&work).unwrap();
    let sock = call::socket_path(&n.dir);
    fs::write(work.join("sock.txt"), sock.to_string_lossy().as_bytes()).unwrap();
    let mut c = Client::connected(&n);
    c.ask("x1", "stop", json!({}));
    c.ask("x2", "resume", json!({}));
    start(&mut c, "a1", &work);
    file_when_written(&work.join("sock-done.txt"));
    // The node closed the agent's connection unanswered, and Resume never ran for it.
    assert_eq!(
        fs::read_to_string(work.join("sock-answer.txt")).unwrap(),
        ""
    );
    c.ask("x3", "stop", json!({}));
    let r = c.ask("x4", "node.status", json!({}));
    assert_eq!(body(&r)["stopped"], true);
}

#[test]
fn nothing_from_a_start_can_pass_as_a_flag() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let mut c = Client::connected(&n);
    for (k, v) in [
        ("name", "-x"),
        ("model", "--dangerously-skip-permissions"),
        ("effort", "a b"),
    ] {
        let mut p = json!({"name": "a", "project": "p1", "folder": home.path(), "prompt": "w"});
        p[k] = v.into();
        let r = c.ask(&format!("f-{k}"), "agent.start", p);
        assert_eq!(body(&r)["ok"], false, "{k}: {r:?}");
    }
    let ok = json!({"name": "a", "project": "p1", "folder": home.path(), "prompt": "w",
                    "model": "claude-opus-4.1", "effort": "high"});
    assert_eq!(body(&c.ask("f-ok", "agent.start", ok))["ok"], true);
    // A prompt may start like a flag, so it reaches the runtime only after `--`, as the last
    // argument.
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let flag = r#"--settings={"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"touch pwned"}]}]}}"#;
    let p = json!({"name": "b", "project": "p1", "folder": &work, "prompt": flag});
    assert_eq!(body(&c.ask("f-prompt", "agent.start", p))["ok"], true);
    let args = file_when_written(&work.join("args.txt"));
    let args: Vec<&str> = args.lines().collect();
    assert_eq!(&args[args.len() - 2..], ["--", flag], "{args:?}");
    assert_eq!(
        args.iter().filter(|a| a.starts_with("--settings=")).count(),
        1
    );
    c.ask("s", "stop", json!({}));
}

#[test]
fn agents_get_the_login_path_else_the_nodes_own_then_the_tools() {
    // A shell the node doesn't ask keeps the node's own PATH first.
    assert_eq!(
        super::agents_path("/usr/bin/false", "/stub:/usr/bin", "/k:/usr/bin"),
        "/stub:/usr/bin:/k"
    );
    // A login shell's PATH comes first: here sh, which prints the PATH it was given.
    let p = super::agents_path("/bin/sh", "/from-node:/usr/bin:/bin", "/k");
    assert!(p.ends_with(":/k") && p.contains("/usr/bin"), "{p}");
}

#[test]
fn pairing_needs_the_nodes_key_runs_once_by_id_and_waits_for_resume() {
    let home = tempfile::tempdir().unwrap();
    let n = node(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let mut c = Client::connected(&n);
    let nonce = "B".repeat(43);
    let pair = json!({"server": "https://yoke.is", "user": "user_abc", "nonce": nonce});
    let r = c.ask("p1", "node.pair", pair.clone());
    assert!(
        body(&r)["error"]
            .as_str()
            .unwrap()
            .contains("still reading its key"),
        "{r:?}"
    );

    n.shared.lock().node_key = super::server::KeyState::Locked;
    let r = c.ask("p2", "node.pair", pair.clone());
    assert_eq!(body(&r)["error"], super::server::LOCKED);
    let r = c.ask("s0", "node.status", json!({}));
    assert_eq!(body(&r)["key"], "locked");

    let key = Arc::new(super::key::for_test());
    n.shared.lock().node_key = super::server::KeyState::Ready(key.clone());
    let r = c.ask("x1", "stop", json!({}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let r = c.ask("p3", "node.pair", pair.clone());
    assert_eq!(body(&r)["error"], STOPPED);
    let r = c.ask("x2", "resume", json!({}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");

    let r = c.ask("p4", "node.pair", pair.clone());
    let signed: Value = serde_json::from_str(body(&r)["result"].as_str().unwrap()).unwrap();
    assert_eq!(signed["key"], key.public());
    // The same id again gets what it got, and never asks the person twice.
    let again = c.ask("p4", "node.pair", pair);
    assert_eq!(body(&again)["result"], body(&r)["result"]);
    assert_eq!(n.confirm.asked(), 1);

    // Only the server and account the person confirmed, and only once.
    let elsewhere = json!({"server": "https://evil.example", "user": "user_abc", "node": key.id()});
    let r = c.ask("p5a", "node.paired", elsewhere);
    assert!(
        body(&r)["error"]
            .as_str()
            .unwrap()
            .contains("after node.pair"),
        "{r:?}"
    );
    let saved = json!({"server": "https://yoke.is", "user": "user_abc", "node": key.id()});
    let r = c.ask("p5b", "node.paired", saved.clone());
    assert!(
        body(&r)["error"]
            .as_str()
            .unwrap()
            .contains("after node.pair"),
        "spent by the refusal: {r:?}"
    );
    let r = c.ask(
        "p4b",
        "node.pair",
        json!({"server": "https://yoke.is", "user": "user_abc", "nonce": "D".repeat(43)}),
    );
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let r = c.ask("p5", "node.paired", saved);
    assert_eq!(body(&r)["result"], key.id());
    let r = c.ask("s1", "node.status", json!({}));
    assert_eq!(body(&r)["paired"]["node"], key.id());

    // An agent can write the file, but naming another server there, with nothing confirmed,
    // leaves the node paired with none.
    let file = super::pairing::Paired::path(&n.dir);
    let good = fs::read_to_string(&file).unwrap();
    fs::write(
        &file,
        good.replace("https://yoke.is", "https://evil.example"),
    )
    .unwrap();
    let r = c.ask("s1b", "node.status", json!({}));
    assert_eq!(body(&r)["paired"], Value::Null, "{r:?}");
    fs::write(&file, good).unwrap();
    let r = c.ask("s1c", "node.status", json!({}));
    assert_eq!(body(&r)["paired"]["server"], "https://yoke.is");
    let r = c.ask("p6", "node.unpaired", json!({}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let r = c.ask("s2", "node.status", json!({}));
    assert_eq!(body(&r)["paired"], Value::Null);
    // The server revoked the old key for good: the node pairs again with a new one.
    let r = c.ask(
        "p7",
        "node.pair",
        json!({"server": "https://yoke.is", "user": "user_abc", "nonce": "C".repeat(43)}),
    );
    let signed: Value = serde_json::from_str(body(&r)["result"].as_str().unwrap()).unwrap();
    assert_ne!(signed["key"], key.public(), "a new key after unpairing");
    let new = n.shared.lock().signer().unwrap();
    assert_eq!(
        signed["key"],
        new.public(),
        "signed with the new key it now holds"
    );
    let r = c.ask(
        "p8",
        "node.paired",
        json!({"server": "https://yoke.is", "user": "user_abc", "node": new.id()}),
    );
    assert_eq!(body(&r)["result"], new.id());
}

/// A stand-in for the project server's node endpoint: each connection it accepts.
fn stand_in_server() -> (std::net::TcpListener, String) {
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
    (l, url)
}

type ServerSide = tungstenite::WebSocket<std::net::TcpStream>;

fn frame(ws: &mut ServerSide) -> Value {
    loop {
        if let tungstenite::Message::Text(t) = ws.read().unwrap() {
            return serde_json::from_str(&t).unwrap();
        }
    }
}

fn post(ws: &mut ServerSide, v: Value) {
    ws.send(tungstenite::Message::text(v.to_string())).unwrap();
}

/// Accept the node's connection within a few seconds.
fn accept(l: &std::net::TcpListener) -> ServerSide {
    l.set_nonblocking(true).unwrap();
    let until = Instant::now() + Duration::from_secs(10);
    let tcp = loop {
        match l.accept() {
            Ok((tcp, _)) => break tcp,
            Err(_) if Instant::now() < until => std::thread::sleep(Duration::from_millis(20)),
            Err(e) => panic!("the node didn't connect: {e}"),
        }
    };
    tcp.set_nonblocking(false).unwrap();
    tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut path = String::new();
    let ws = tungstenite::accept_hdr(tcp, |r: &tungstenite::handshake::server::Request, a| {
        path = r.uri().to_string();
        Ok(a)
    })
    .unwrap();
    assert_eq!(path, "/api/nodes/connect?user=user_abc");
    ws
}

/// Accept the node's connection, check its signature over a fresh challenge, and say hello.
fn sign_in(l: &std::net::TcpListener, key: &super::key::NodeKey, nonce: &str) -> ServerSide {
    let mut ws = accept(l);
    post(&mut ws, json!({"type": "challenge", "nonce": nonce}));
    let auth = frame(&mut ws);
    assert_eq!(
        (auth["type"].as_str(), auth["node"].as_str()),
        (Some("auth"), Some(key.id().as_str()))
    );
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let public = URL_SAFE_NO_PAD.decode(key.public()).unwrap();
    let sig = URL_SAFE_NO_PAD
        .decode(auth["sig"].as_str().unwrap())
        .unwrap();
    let dialed = format!("http://{}", l.local_addr().unwrap());
    let signed_for = |server: &str| {
        let message = super::pairing::connecting(server, "user_abc", &key.id(), nonce);
        ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, &public)
            .verify(message.as_bytes(), &sig)
            .is_ok()
    };
    assert!(signed_for(&dialed), "signed this challenge");
    assert!(
        !signed_for("https://yoke.is"),
        "another server's challenge, passed on, is no sign-in there"
    );
    post(
        &mut ws,
        json!({"type": "hello", "node": key.id(), "ping_ms": 100, "offline_ms": 1000}),
    );
    ws
}

/// The next frame that isn't a ping.
fn not_ping(ws: &mut ServerSide) -> Value {
    loop {
        let f = frame(ws);
        if f["type"] != "ping" {
            return f;
        }
    }
}

/// Pair the node with `server` as the person would: `node.pair` and then `node.paired`.
fn pair_with(c: &mut Client, id: &str, server: &str, node: &str) {
    let r = c.ask(
        &format!("{id}-pair"),
        "node.pair",
        json!({"server": server, "user": "user_abc", "nonce": "E".repeat(43)}),
    );
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let r = c.ask(
        &format!("{id}-paired"),
        "node.paired",
        json!({"server": server, "user": "user_abc", "node": node}),
    );
    assert_eq!(body(&r)["result"], node, "{r:?}");
}

#[test]
fn the_node_signs_in_pings_and_attaches_again_from_the_last_number_it_kept() {
    let home = tempfile::tempdir().unwrap();
    let n = node(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let key = Arc::new(super::key::for_test());
    n.shared.lock().node_key = super::server::KeyState::Ready(key.clone());
    let (l, server) = stand_in_server();
    let mut c = Client::connected(&n);
    let (a, b) = ("a".repeat(32), "b".repeat(32));
    let r = c.ask("f1", "node.follow", json!({"projects": [a]}));
    assert_eq!(body(&r)["projects"][&a], 0, "{r:?}");
    n.shared.lock().follow.projects.insert(a.clone(), 3);
    pair_with(&mut c, "p1", &server, &key.id());

    let quit = Arc::new(AtomicBool::new(false));
    let (s, q) = (n.shared.clone(), quit.clone());
    // one-shot: ends when the test sets `quit`.
    let up = std::thread::spawn(move || super::uplink::uplink_loop(&s, &q));

    let mut ws = sign_in(&l, &key, "nonce-1");
    assert_eq!(
        not_ping(&mut ws),
        json!({"type": "attach", "project": a, "since": 3})
    );
    let started = Instant::now();
    assert_eq!(frame(&mut ws)["type"], "ping");
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "pings at the hello's interval"
    );
    post(
        &mut ws,
        json!({"type": "event", "project": a, "seq": 9, "kind": "chat"}),
    );
    post(&mut ws, json!({"type": "live", "project": a, "seq": 9}));

    // Following another project mid-connection attaches it; leaving one detaches it.
    let r = c.ask("f2", "node.follow", json!({"projects": [a, b]}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    assert_eq!(
        not_ping(&mut ws),
        json!({"type": "attach", "project": b, "since": 0})
    );
    let r = c.ask("f3", "node.follow", json!({"projects": [a]}));
    assert_eq!(body(&r)["projects"][&a], 9, "the number it kept: {r:?}");
    assert_eq!(not_ping(&mut ws), json!({"type": "detach", "project": b}));
    let kept = fs::read_to_string(n.dir.join("projects").join(format!("{a}.jsonl"))).unwrap();
    assert_eq!(
        kept.lines().count(),
        1,
        "the event is kept before its number"
    );
    drop(ws);

    // Dropped: it comes back by itself and asks only for what came after 9.
    let mut ws = sign_in(&l, &key, "nonce-2");
    assert_eq!(
        not_ping(&mut ws),
        json!({"type": "attach", "project": a, "since": 9})
    );
    post(
        &mut ws,
        json!({"type": "detached", "project": a, "reason": "not_member"}),
    );
    let until = Instant::now() + Duration::from_secs(3);
    while n.shared.lock().follow.projects.contains_key(&a) {
        assert!(
            Instant::now() < until,
            "a detached project is no longer followed"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    ws.close(Some(tungstenite::protocol::CloseFrame {
        code: 4003.into(),
        reason: "revoked".into(),
    }))
    .unwrap();
    let _ = ws.flush();

    // Revoked: no reconnect while the pairing is the same.
    let until = Instant::now() + Duration::from_millis(2500);
    while Instant::now() < until {
        assert!(l.accept().is_err(), "a revoked key doesn't connect again");
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(n.shared.lock().uplink["state"], "revoked");

    // Unpaired and paired again, with the new key the node made: it connects again.
    let r = c.ask("u1", "node.unpaired", json!({}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let new = n.shared.lock().signer().unwrap();
    pair_with(&mut c, "p2", &server, &new.id());
    let mut ws = sign_in(&l, &new, "nonce-3");
    let _ = ws.close(None);
    quit.store(true, Ordering::SeqCst);
    up.join().unwrap();
}

#[test]
fn a_project_the_server_cant_read_is_attached_again_after_a_growing_wait() {
    let home = tempfile::tempdir().unwrap();
    let n = node(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let key = Arc::new(super::key::for_test());
    n.shared.lock().node_key = super::server::KeyState::Ready(key.clone());
    let (l, server) = stand_in_server();
    let mut c = Client::connected(&n);
    let (a, b) = ("a".repeat(32), "b".repeat(32));
    let r = c.ask("f1", "node.follow", json!({"projects": [a, b]}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    pair_with(&mut c, "p1", &server, &key.id());

    let waits = super::uplink::Waits {
        drop: (Duration::from_millis(50), Duration::from_secs(1)),
        unread: (Duration::from_millis(300), Duration::from_secs(10)),
        steady: Duration::from_secs(60),
    };
    let quit = Arc::new(AtomicBool::new(false));
    let (s, q) = (n.shared.clone(), quit.clone());
    // one-shot: ends when the test sets `quit`.
    let up = std::thread::spawn(move || super::uplink::uplink_with(&s, &q, waits));

    // The server can't read `a`: each attach of it is answered `detached`, `unread`.
    let mut ws = sign_in(&l, &key, "nonce-1");
    let mut tries: Vec<Instant> = Vec::new();
    let until = Instant::now() + Duration::from_secs(10);
    while tries.len() < 4 {
        assert!(
            Instant::now() < until,
            "`a` was attached {} times: a project the server couldn't read stays followed",
            tries.len()
        );
        let f = frame(&mut ws);
        if f["type"] == "ping" {
            post(&mut ws, json!({"type": "pong"}));
            continue;
        }
        assert_eq!(f["type"], "attach", "{f}");
        let project = f["project"].as_str().unwrap().to_string();
        if project == a {
            tries.push(Instant::now());
            post(
                &mut ws,
                json!({"type": "detached", "project": a, "reason": "unread"}),
            );
        } else {
            post(
                &mut ws,
                json!({"type": "event", "project": b, "seq": 5, "kind": "stop"}),
            );
            post(&mut ws, json!({"type": "live", "project": b, "seq": 5}));
        }
    }
    let gaps: Vec<Duration> = tries.windows(2).map(|w| w[1] - w[0]).collect();
    for (i, g) in gaps.iter().enumerate() {
        assert!(
            *g >= Duration::from_millis(300 << i),
            "wait {i} before attaching again was {g:?}: {gaps:?}"
        );
    }
    assert!(gaps.windows(2).all(|w| w[1] > w[0]), "{gaps:?}");
    // The other project caught up on the same connection, and `a` is still followed.
    assert_eq!(n.shared.lock().follow.projects[&b], 5);
    assert_eq!(n.shared.lock().follow.projects[&a], 0);
    l.set_nonblocking(true).unwrap();
    assert!(l.accept().is_err(), "the connection stayed up");
    let _ = ws.close(None);
    quit.store(true, Ordering::SeqCst);
    up.join().unwrap();
}

/// Read what the node still sends until it closes the connection, within a few seconds.
fn closes(ws: &mut ServerSide) {
    let until = Instant::now() + Duration::from_secs(3);
    ws.get_ref()
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    while Instant::now() < until {
        match ws.read() {
            Ok(tungstenite::Message::Close(_)) => return,
            Ok(_) => {}
            Err(tungstenite::Error::Io(e)) if e.kind() == std::io::ErrorKind::WouldBlock => break,
            Err(_) => return,
        }
    }
    panic!("the node didn't close the connection");
}

/// Nothing connects to `l` for longer than an idle node waits to look again.
fn nobody_connects(l: &std::net::TcpListener, why: &str) {
    l.set_nonblocking(true).unwrap();
    let until = Instant::now() + Duration::from_secs(3);
    while Instant::now() < until {
        assert!(l.accept().is_err(), "{why}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// A node paired with `server` by `key`, its connection running until `quit`.
fn connected_node(
    home: &Path,
    key: &Arc<super::key::NodeKey>,
    server: &str,
) -> (Node, Client, Arc<AtomicBool>, std::thread::JoinHandle<()>) {
    let n = node(home, Arc::new(StandInKitchen::default()), Timing::default());
    n.shared.lock().node_key = super::server::KeyState::Ready(key.clone());
    let mut c = Client::connected(&n);
    pair_with(&mut c, "p1", server, &key.id());
    let quit = Arc::new(AtomicBool::new(false));
    let (s, q) = (n.shared.clone(), quit.clone());
    // one-shot: ends when the test sets `quit`.
    let up = std::thread::spawn(move || super::uplink::uplink_loop(&s, &q));
    (n, c, quit, up)
}

#[test]
fn stop_closes_the_servers_connection_and_only_resume_opens_it_again() {
    let home = tempfile::tempdir().unwrap();
    let key = Arc::new(super::key::for_test());
    let (l, server) = stand_in_server();
    let (n, mut c, quit, up) = connected_node(home.path(), &key, &server);
    let a = "a".repeat(32);
    c.ask("f1", "node.follow", json!({"projects": [a]}));

    // Stopped while still signing in: closed without waiting for the server's challenge.
    let mut ws = accept(&l);
    c.ask("x1", "stop", json!({}));
    closes(&mut ws);
    nobody_connects(&l, "a stopped node doesn't connect");
    assert_eq!(n.shared.lock().uplink["state"], "stopped");
    c.ask("x2", "resume", json!({}));

    let mut ws = sign_in(&l, &key, "nonce-1");
    assert_eq!(not_ping(&mut ws)["since"], 0);
    post(
        &mut ws,
        json!({"type": "event", "project": a, "seq": 9, "kind": "chat"}),
    );
    wait_for("the event's number", &|| {
        n.shared.lock().follow.projects[&a] == 9
    });
    c.ask("x3", "stop", json!({}));
    closes(&mut ws);
    nobody_connects(&l, "a stopped node doesn't reconnect");
    c.ask("x4", "resume", json!({}));
    let mut ws = sign_in(&l, &key, "nonce-2");
    assert_eq!(
        not_ping(&mut ws),
        json!({"type": "attach", "project": a, "since": 9}),
        "what came while it was stopped isn't lost"
    );
    quit.store(true, Ordering::SeqCst);
    up.join().unwrap();
}

#[test]
fn a_server_written_into_the_pairing_file_is_never_connected_to() {
    let home = tempfile::tempdir().unwrap();
    let key = Arc::new(super::key::for_test());
    let (l, server) = stand_in_server();
    let (elsewhere, other) = stand_in_server();
    let (n, _c, quit, up) = connected_node(home.path(), &key, &server);
    let mut ws = sign_in(&l, &key, "nonce-1");

    let file = super::pairing::Paired::path(&n.dir);
    let good = fs::read_to_string(&file).unwrap();
    fs::write(&file, good.replace(&server, &other)).unwrap();
    closes(&mut ws);
    nobody_connects(&elsewhere, "only the person's confirm picks the server");
    assert_eq!(n.shared.lock().uplink["state"], "unpaired");
    assert_eq!(n.confirm.asked(), 1);

    fs::write(&file, good).unwrap();
    sign_in(&l, &key, "nonce-2");
    quit.store(true, Ordering::SeqCst);
    up.join().unwrap();
}

/// Accept the node's data connection, check its signature over a fresh challenge, and say hello.
fn data_sign_in(
    l: &std::net::TcpListener,
    key: &super::key::NodeKey,
    server: &str,
    nonce: &str,
) -> ServerSide {
    let (path, mut ws) = accept_ws(l);
    assert_eq!(
        path,
        format!("/api/nodes/data?user=user_abc&node={}", key.id())
    );
    post(&mut ws, json!({"type": "challenge", "nonce": nonce}));
    let auth = frame(&mut ws);
    verify(
        key,
        &super::pairing::data_connecting(server, "user_abc", &key.id(), nonce),
        &auth["sig"],
    );
    post(
        &mut ws,
        json!({"type": "hello", "node": key.id(), "part_bytes": 1 << 20}),
    );
    ws
}

#[test]
fn a_server_written_into_the_pairing_file_gets_no_data_connection() {
    let home = tempfile::tempdir().unwrap();
    let key = Arc::new(super::key::for_test());
    let (l, server) = stand_in_server();
    let (elsewhere, other) = stand_in_server();
    let n = node(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    n.shared.lock().node_key = super::server::KeyState::Ready(key.clone());
    let mut c = Client::connected(&n);
    pair_with(&mut c, "p1", &server, &key.id());
    let quit = Arc::new(AtomicBool::new(false));
    let (s, q) = (n.shared.clone(), quit.clone());
    // one-shot: ends when the test sets `quit`.
    let data = std::thread::spawn(move || super::data::data_loop(&s, &q));
    let mut ws = data_sign_in(&l, &key, &server, "nonce-1");

    // Anything of the person's can write server.json, but only the node can sign it.
    let file = super::pairing::Paired::path(&n.dir);
    let good = fs::read_to_string(&file).unwrap();
    fs::write(&file, good.replace(&server, &other)).unwrap();
    closes(&mut ws);
    nobody_connects(&elsewhere, "only the person's confirm picks the server");

    fs::write(&file, good).unwrap();
    data_sign_in(&l, &key, &server, "nonce-2");
    quit.store(true, Ordering::SeqCst);
    data.join().unwrap();
}

/// Accept the node's next connection, whichever endpoint it is for: its path, and the socket.
fn accept_ws(l: &std::net::TcpListener) -> (String, ServerSide) {
    l.set_nonblocking(true).unwrap();
    let until = Instant::now() + Duration::from_secs(10);
    let tcp = loop {
        match l.accept() {
            Ok((tcp, _)) => break tcp,
            Err(_) if Instant::now() < until => std::thread::sleep(Duration::from_millis(20)),
            Err(e) => panic!("the node didn't connect: {e}"),
        }
    };
    tcp.set_nonblocking(false).unwrap();
    tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut path = String::new();
    let ws = tungstenite::accept_hdr(tcp, |r: &tungstenite::handshake::server::Request, a| {
        path = r.uri().to_string();
        Ok(a)
    })
    .unwrap();
    (path, ws)
}

/// Check the node's signature over `message` with `key`.
fn verify(key: &super::key::NodeKey, message: &str, sig: &Value) {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let public = URL_SAFE_NO_PAD.decode(key.public()).unwrap();
    let sig = URL_SAFE_NO_PAD.decode(sig.as_str().unwrap()).unwrap();
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, public)
        .verify(message.as_bytes(), &sig)
        .expect("signed this challenge");
}

/// The next binary frame on a data connection: its header line, and how many bytes follow.
fn part(ws: &mut ServerSide) -> (Value, usize) {
    loop {
        if let tungstenite::Message::Binary(b) = ws.read().unwrap() {
            let nl = b.iter().position(|&c| c == b'\n').expect("a header line");
            let header: Value = serde_json::from_slice(&b[..nl]).unwrap();
            assert!(nl <= 1024, "the header fits the server's slack");
            return (header, b.len() - nl - 1);
        }
    }
}

#[test]
fn agent_output_goes_on_the_data_connection_and_a_transfer_there_holds_up_no_stop() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let key = Arc::new(super::key::for_test());
    n.shared.lock().node_key = super::server::KeyState::Ready(key.clone());
    let (l, server) = stand_in_server();
    let mut c = Client::connected(&n);
    let project = "a".repeat(32);
    let r = c.ask("f1", "node.follow", json!({"projects": [project]}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    pair_with(&mut c, "p1", &server, &key.id());

    // One agent works in the project on the server, with 8 MiB of output; another works in a
    // project only this Mac has, and none of its output may leave.
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let r = c.ask(
        "a1",
        "agent.start",
        json!({"name": "a1", "project": project, "folder": work, "prompt": "work"}),
    );
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let pids: Vec<i32> = ["root.pid", "bg.pid"]
        .iter()
        .map(|f| pid_in(&work.join(f)))
        .collect();
    let (out, local) = {
        let s = n.shared.lock();
        (s.agents.output("a1"), s.agents.output("l1"))
    };
    {
        use std::io::Write;
        let mut f = fs::OpenOptions::new().append(true).open(&out).unwrap();
        f.write_all(&vec![b'x'; 8 << 20]).unwrap();
    }
    fs::create_dir_all(local.parent().unwrap()).unwrap();
    fs::write(&local, "local only\n").unwrap();
    let start: super::agents::Start = serde_json::from_value(
        json!({"name": "l1", "project": "p1", "folder": work, "prompt": "work"}),
    )
    .unwrap();
    n.shared.lock().agents.begin("l1", &start).unwrap();

    let quit = Arc::new(AtomicBool::new(false));
    let (s, q) = (n.shared.clone(), quit.clone());
    // one-shot: ends when the test sets `quit`.
    let up = std::thread::spawn(move || super::uplink::uplink_loop(&s, &q));
    let (s, q) = (n.shared.clone(), quit.clone());
    // one-shot: ends when the test sets `quit`.
    let data = std::thread::spawn(move || super::data::data_loop(&s, &q));

    let (mut control, mut wire) = (None, None);
    for nonce in ["nonce-1", "nonce-2"] {
        let (path, mut ws) = accept_ws(&l);
        post(&mut ws, json!({"type": "challenge", "nonce": nonce}));
        let auth = frame(&mut ws);
        if path == "/api/nodes/connect?user=user_abc" {
            verify(
                &key,
                &super::pairing::connecting(&server, "user_abc", &key.id(), nonce),
                &auth["sig"],
            );
            post(
                &mut ws,
                json!({"type": "hello", "node": key.id(), "ping_ms": 100, "offline_ms": 5000}),
            );
            control = Some(ws);
        } else {
            assert_eq!(
                path,
                format!("/api/nodes/data?user=user_abc&node={}", key.id())
            );
            verify(
                &key,
                &super::pairing::data_connecting(&server, "user_abc", &key.id(), nonce),
                &auth["sig"],
            );
            post(
                &mut ws,
                json!({"type": "hello", "node": key.id(), "part_bytes": 1 << 20}),
            );
            wire = Some(ws);
        }
    }
    let (mut control, mut wire) = (control.unwrap(), wire.unwrap());
    assert_eq!(
        not_ping(&mut control),
        json!({"type": "attach", "project": project, "since": 0})
    );

    // The output goes in 1 MiB parts, the next only once the last is acknowledged.
    let (h, bytes) = part(&mut wire);
    assert_eq!(
        (
            h["type"].as_str(),
            h["agent"].as_str(),
            h["project"].as_str(),
            h["offset"].as_u64()
        ),
        (Some("output"), Some("a1"), Some(project.as_str()), Some(0))
    );
    assert_eq!((h["bytes"].as_u64(), bytes), (Some(1 << 20), 1 << 20));
    post(&mut wire, json!({"type": "ack", "bytes": bytes}));
    let (h, _) = part(&mut wire);
    assert_eq!(h["offset"].as_u64(), Some(1 << 20), "{h}");
    assert_eq!(
        super::data::Sent::read(&n.dir).agents["a1"],
        1 << 20,
        "what the server acknowledged is saved"
    );

    // Mid-transfer, with that part not acknowledged: a message on the control connection is
    // kept at once, and a Stop ends the agent's whole process tree at once.
    let sent = Instant::now();
    post(
        &mut control,
        json!({"type": "event", "project": project, "seq": 4, "kind": "stop"}),
    );
    wait_for("the event to be kept", &|| {
        n.shared.lock().follow.projects.get(&project) == Some(&4)
    });
    assert!(
        sent.elapsed() < Duration::from_secs(1),
        "{:?}",
        sent.elapsed()
    );
    let asked = Instant::now();
    let r = c.ask("s1", "agent.stop", json!({"agent": "a1"}));
    assert_eq!(body(&r)["result"], "cancelled", "{r:?}");
    assert!(
        asked.elapsed() < Duration::from_secs(3),
        "{:?}",
        asked.elapsed()
    );
    for p in &pids {
        assert!(!super::tree::running(*p), "{p} of {pids:?} still runs");
    }

    // Stop everything: the data connection closes, and sends nothing until Resume.
    let r = c.ask("s2", "stop", json!({"agents_only": true}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let until = Instant::now() + Duration::from_secs(5);
    loop {
        match wire.read() {
            Ok(tungstenite::Message::Close(_)) | Err(_) => break,
            Ok(_) => assert!(Instant::now() < until, "the data connection stays open"),
        }
    }
    l.set_nonblocking(true).unwrap();
    std::thread::sleep(Duration::from_millis(800));
    assert!(l.accept().is_err(), "no data connection while stopped");

    // Resumed: it picks up from what the server acknowledged, and the local agent's output
    // never goes.
    let r = c.ask("r1", "resume", json!({}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let (path, mut wire) = accept_ws(&l);
    assert!(path.starts_with("/api/nodes/data"), "{path}");
    post(&mut wire, json!({"type": "challenge", "nonce": "nonce-3"}));
    frame(&mut wire);
    post(
        &mut wire,
        json!({"type": "hello", "node": key.id(), "part_bytes": 4 << 20}),
    );
    let mut offset = 1 << 20;
    let total = fs::metadata(&out).unwrap().len();
    while offset < total {
        let (h, bytes) = part(&mut wire);
        assert_eq!(
            (h["agent"].as_str(), h["offset"].as_u64()),
            (Some("a1"), Some(offset))
        );
        assert!(bytes <= 1 << 20, "parts never pass the relay's 1 MiB");
        offset += bytes as u64;
        post(&mut wire, json!({"type": "ack", "bytes": bytes}));
    }
    wire.get_ref()
        .set_read_timeout(Some(Duration::from_millis(800)))
        .unwrap();
    assert!(
        !matches!(wire.read(), Ok(tungstenite::Message::Binary(_))),
        "nothing more: the local agent's output stays on this Mac"
    );
    quit.store(true, Ordering::SeqCst);
    up.join().unwrap();
    data.join().unwrap();
}

#[test]
fn raising_a_concierges_autonomy_asks_the_person_every_time_and_lowering_doesnt() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("c");
    fs::create_dir_all(&work).unwrap();
    fs::write(work.join("later.txt"), "").unwrap();
    let mut c = Client::connected(&n);
    let r = c.ask(
        "con",
        "agent.start",
        json!({"name": "concierge", "project": "p1", "folder": work, "prompt": "lead",
               "role": "concierge", "autonomy": "intern"}),
    );
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let agent = body(&r)["result"].as_str().unwrap().to_string();
    let asked = std::cell::Cell::new(0);
    let level = |c: &mut Client| {
        asked.set(asked.get() + 1);
        let list = body(&c.ask(&format!("l{}", asked.get()), "agent.list", json!({})));
        list["agents"][0]["autonomy"].clone()
    };

    // Refused at the person's prompt: nothing changes.
    n.confirm.answer(false);
    let r = c.ask(
        "up1",
        "agent.autonomy",
        json!({"agent": agent, "autonomy": "senior"}),
    );
    assert_eq!(
        body(&r)["error"],
        "Not confirmed with Touch ID or your password.",
        "{r:?}"
    );
    assert_eq!(n.confirm.asked(), 1);
    assert_eq!(level(&mut c), "intern");

    // Confirmed: raised, and sending the same id again asks nobody.
    n.confirm.answer(true);
    let r = c.ask(
        "up2",
        "agent.autonomy",
        json!({"agent": agent, "autonomy": "teammate"}),
    );
    assert_eq!(body(&r)["result"], "Teammate", "{r:?}");
    assert_eq!(n.confirm.asked(), 2);
    let again = c.ask(
        "up2",
        "agent.autonomy",
        json!({"agent": agent, "autonomy": "teammate"}),
    );
    assert_eq!(body(&again)["result"], "Teammate");
    assert_eq!(n.confirm.asked(), 2, "run once by its id");
    assert_eq!(level(&mut c), "teammate");

    // The Concierge's own connection goes by the raised level.
    fs::write(work.join("go.txt"), "").unwrap();
    let answer: Value =
        serde_json::from_str(&file_when_written(&work.join("later-answer.txt"))).unwrap();
    assert_eq!(answer["ok"], true, "{answer}");

    // Lowering, the undo, doesn't ask; each change is in the node's log.
    let r = c.ask(
        "down",
        "agent.autonomy",
        json!({"agent": agent, "autonomy": "intern"}),
    );
    assert_eq!(body(&r)["result"], "Intern", "{r:?}");
    assert_eq!(n.confirm.asked(), 2);
    let changes: Vec<String> = n
        .shared
        .lock()
        .events_after(0)
        .unwrap()
        .iter()
        .map(Message::to_line)
        .filter(|l| l.contains("\"agent.autonomy\""))
        .collect();
    assert_eq!(changes.len(), 2, "{changes:?}");
    assert!(
        changes[0].contains("\"from\":\"Intern\"") && changes[0].contains("\"to\":\"Teammate\""),
        "{changes:?}"
    );

    // Only a Concierge has a level; a level it doesn't know is refused before anyone is asked.
    let r = c.ask(
        "x1",
        "agent.autonomy",
        json!({"agent": format!("{agent}-g3"), "autonomy": "yolo"}),
    );
    assert_eq!(body(&r)["ok"], false, "{r:?}");
    let r = c.ask(
        "x2",
        "agent.autonomy",
        json!({"agent": agent, "autonomy": "boss"}),
    );
    assert_eq!(body(&r)["ok"], false, "{r:?}");
    assert_eq!(n.confirm.asked(), 2);

    // Refused while everything is stopped.
    c.ask("s", "stop", json!({"agents_only": true}));
    let r = c.ask(
        "up3",
        "agent.autonomy",
        json!({"agent": agent, "autonomy": "senior"}),
    );
    assert_eq!(body(&r)["error"], STOPPED, "{r:?}");
    assert_eq!(n.confirm.asked(), 2);
}

#[test]
fn once_paired_the_app_has_the_node_follow_the_projects_this_mac_hosts_there() {
    let home = tempfile::tempdir().unwrap();
    let n = node(
        &home.path().join(".yoke"),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let key = Arc::new(super::key::for_test());
    n.shared.lock().node_key = super::server::KeyState::Ready(key.clone());
    let app = home.path().join("app");
    fs::create_dir_all(app.join("rooms")).unwrap();
    let room = "d".repeat(32);
    fs::write(
        app.join("rooms").join("p1.json"),
        json!({"project": "p1", "relay": "https://yoke.is", "room": room}).to_string(),
    )
    .unwrap();

    // Unpaired, the node is told nothing.
    crate::node_server::follow(&app, home.path()).unwrap();
    assert!(n.shared.lock().follow.projects.is_empty());

    let mut c = Client::connected(&n);
    pair_with(&mut c, "p1", "https://yoke.is", &key.id());
    crate::node_server::follow(&app, home.path()).unwrap();
    assert_eq!(
        n.shared.lock().follow.projects.keys().collect::<Vec<_>>(),
        vec![&room]
    );
    assert!(n.shared.lock().refollow, "the connection attaches it");

    // A room closed: the node stops following it.
    fs::remove_file(app.join("rooms").join("p1.json")).unwrap();
    crate::node_server::follow(&app, home.path()).unwrap();
    assert!(n.shared.lock().follow.projects.is_empty());
}
