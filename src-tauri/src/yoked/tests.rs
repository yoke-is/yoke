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
}

static NEVER: AtomicBool = AtomicBool::new(false);

fn node(yoke: &Path, kitchen: Arc<StandInKitchen>, timing: Timing) -> Node {
    let shared = Arc::new(Shared {
        server: Mutex::new(Server::open(yoke, kitchen.version()).unwrap()),
        kitchen,
    });
    let dir = yoke.join("yoked");
    let l = call::listen(&dir).unwrap();
    let s = shared.clone();
    // one-shot: a test's socket, which ends with the test process.
    std::thread::spawn(move || call::serve(l, s, timing));
    let s = shared.clone();
    // one-shot: a test's watch, which ends with the test process.
    std::thread::spawn(move || super::watch_loop(&s, Duration::from_secs(60), &NEVER));
    Node { shared, dir }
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
