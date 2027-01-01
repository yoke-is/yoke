//! `yoked` end to end: a real client on the node's real socket, with a stand-in kitchen.
//!
//! Run one copy of these tests at a time on a Mac. Their agents carry fixed tags and process
//! names, so a second copy finds and stops the first's processes. To stress one test, repeat it
//! alone by its full path (`-- --exact yoked::tests::NAME`; a bare NAME matches no test).

mod output;

use super::agents::{Agent, Life};
use super::call::{self, Timing};
use super::contract::{Message, PROTOCOL_MAX, PROTOCOL_MIN};
use super::kitchen::Kitchen;
use super::server::{Server, Step, REPLACING, STOPPED};
use super::{agents, Shared};
use crate::adapters::Launch;
use crate::bridge::KitchenInfo;
use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

mod front;
mod wake;
mod work;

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
    // Never the Keychain in a test.
    node_keyed(yoke, kitchen, timing, || Ok(super::key::for_test()))
}

/// [`node`], making each new node key with `new_key`.
fn node_keyed(
    yoke: &Path,
    kitchen: Arc<StandInKitchen>,
    timing: Timing,
    new_key: fn() -> Result<super::key::NodeKey, super::key::KeyError>,
) -> Node {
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
        new_key,
        budget: Mutex::new(super::budget::Budget::new(16)),
        talks: Mutex::default(),
        front: Mutex::new(super::front::Front::open(&yoke.join("yoked")).unwrap()),
        accounts: crate::store::Store::new(yoke.join("app")),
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
    /// Error responses read while waiting for something else: a request that failed at once
    /// is otherwise seen only as a later assert, with nothing saying why.
    skipped: Vec<Message>,
}

// With Drop, a test can't move `out` or `input` out of a client: it uses a clone.
impl Drop for Client {
    fn drop(&mut self) {
        if std::thread::panicking() && !self.skipped.is_empty() {
            eprintln!("{}", self.skipped_errors());
        }
    }
}

impl Client {
    fn open(n: &Node) -> Client {
        let s = UnixStream::connect(call::socket_path(&n.dir)).unwrap();
        s.set_read_timeout(Some(Duration::from_millis(100)))
            .unwrap();
        Client {
            out: s.try_clone().unwrap(),
            input: BufReader::new(s),
            skipped: Vec::new(),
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

    /// [`Client::ask`] about an agent that ended, again while the answer is that it `may_run`. The
    /// node says so while any process on this Mac can't be read, as one that is exiting can't,
    /// whoever's it is, and remembers no such answer. Only a few times over: a node that is slow
    /// to let go of an ended agent gives the same answer, and has to fail the test.
    fn ask_once_ended(
        &mut self,
        id: &str,
        method: &str,
        params: &Value,
        may_run: &dyn Fn(&Value) -> bool,
    ) -> Message {
        for _ in 1..20 {
            let r = self.ask(id, method, params.clone());
            if !may_run(&body(&r)) {
                return r;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        self.ask(id, method, params.clone())
    }

    fn next(&mut self, want: &dyn Fn(&Message) -> bool) -> Message {
        // Long: an answer can wait on a sync to disk or a system program, as pairing's does, and
        // a busy Mac has held those up for over 5 s.
        self.next_within(want, Duration::from_secs(20))
            .expect("no matching message")
    }

    /// The error responses this client read past, one per line.
    fn skipped_errors(&self) -> String {
        let lines: Vec<String> = self.skipped.iter().map(|m| format!("  {m:?}")).collect();
        format!(
            "error responses read past while waiting:\n{}",
            lines.join("\n")
        )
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
                    if matches!(m, Message::Response { ok: false, .. }) {
                        self.skipped.push(m);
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

/// How long a test waits for something that comes in well under a second on an idle Mac. It only
/// ends a test that hangs: every Stop reads every process on the Mac several times, so a few test
/// runs at once can make one take many seconds.
const HANG: Duration = Duration::from_secs(30);

fn wait_for(what: &str, cond: &dyn Fn() -> bool) {
    let until = Instant::now() + HANG;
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
    // A file unchanged for SETTLE is done, as far as the node can tell. On a busy Mac this
    // writer can pause that long, and then the node rightly takes the part: such a try shows
    // nothing, so it is made again.
    let kept_pace = (0..20).any(|_| a_reply_in_two_parts(super::server::SETTLE));
    assert!(kept_pace, "every try paused too long between its writes");
}

/// Write a reply in two parts and check that it is one event. False, checking nothing, when
/// the writer paused for `settle` or longer.
fn a_reply_in_two_parts(settle: Duration) -> bool {
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    fs::create_dir_all(y.join("replies")).unwrap();
    let n = node(y, Arc::default(), Timing::default());
    let mut c = Client::connected(&n);
    c.ask("a1", "attach", json!({"since": 0}));

    // The file exists, empty and then half written, before its writer is done with it.
    let created = Instant::now();
    let mut f = fs::File::create(y.join("replies/m2.1.md")).unwrap();
    std::thread::sleep(Duration::from_millis(100));
    let half = Instant::now();
    f.write_all(b"done, ").unwrap();
    f.flush().unwrap();
    let empty_for = created.elapsed();
    std::thread::sleep(Duration::from_millis(100));
    f.write_all(b"see PR").unwrap();
    drop(f);
    if empty_for >= settle || half.elapsed() >= settle {
        return false;
    }

    let ev = body(&c.next(&event));
    assert_eq!(ev["text"].as_str(), Some("done, see PR"));
    assert!(c.next_within(&event, Duration::from_millis(600)).is_none());
    assert_eq!(n.shared.lock().last(), 1);
    true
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
    // Long enough that a busy Mac's stall while connecting isn't taken for a silent client.
    let t = Timing {
        ping: Duration::from_millis(100),
        offline: Duration::from_secs(3),
    };
    let n = node(y, Arc::default(), t);
    let mut c = Client::connected(&n);
    // A node that never gives up reads no pings either, so they can fill the socket.
    c.out.set_write_timeout(Some(HANG)).unwrap();
    c.send(&Message::request("a1", "attach", json!({"since": 0})));
    // The client keeps talking but reads nothing until the node has closed the connection. How
    // long that takes isn't timed: a busy Mac can be seconds late to start sending the event.
    let until = Instant::now() + HANG;
    let closed = loop {
        match writeln!(c.out, "{}", Message::Ping.to_line()) {
            Err(e) => break e.kind(),
            Ok(()) => assert!(Instant::now() < until, "the node kept the connection"),
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(
        matches!(
            closed,
            std::io::ErrorKind::BrokenPipe | std::io::ErrorKind::ConnectionReset
        ),
        "the node kept the connection: {closed:?}"
    );
    // What the node sent before it gave up, then the end: never the whole event.
    let mut got = Vec::new();
    std::io::Read::read_to_end(&mut c.input, &mut got).unwrap();
    let text = String::from_utf8_lossy(&got);
    assert!(
        text.contains("xxx"),
        "the node closed before sending any of it"
    );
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
    // A line of exactly the limit is read, and refused only for what it says.
    let refused = |m: &Message| matches!(m, Message::Response { ok: false, .. });
    writeln!(c.out, "{}", &big[..super::contract::MAX_LINE]).unwrap();
    let r = c.next(&refused);
    assert!(!body(&r)["error"].as_str().unwrap().contains("1 MiB"));
    // The node closes at the first byte past the limit, which can be before the rest is written:
    // that write may fail, and the node's answer can still be read.
    let _ = writeln!(c.out, "{big}");
    let r = c.next(&refused);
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
    assert!(lock_soon(&dir).is_some());
}

/// [`super::lock`] once every process that holds a copy of the last holder's file has let it go.
/// The flock belongs to the open file, not the descriptor, and a child another test forks keeps a
/// copy of every descriptor until it execs (Rust opens them close-on-exec), so for that moment a
/// lock just dropped is still held.
fn lock_soon(dir: &Path) -> Option<fs::File> {
    let until = Instant::now() + Duration::from_secs(20);
    loop {
        let got = super::lock(dir).unwrap();
        if got.is_some() || Instant::now() > until {
            return got;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_dropped_lock_is_taken_again_once_a_child_forked_meanwhile_execs() {
    use std::io::Read;
    use std::os::fd::AsRawFd;
    use std::os::unix::process::CommandExt;
    let d = tempfile::tempdir().unwrap();
    let first = super::lock(d.path()).unwrap().expect("the first lock");
    let (mut ready, child_end) = UnixStream::pair().unwrap();
    let fd = child_end.as_raw_fd();
    let mut cmd = std::process::Command::new("/usr/bin/true");
    // SAFETY: write and nanosleep are async-signal-safe.
    unsafe {
        cmd.pre_exec(move || {
            libc::write(fd, b"r".as_ptr().cast(), 1);
            let t = libc::timespec {
                tv_sec: 3,
                tv_nsec: 0,
            };
            libc::nanosleep(&t, std::ptr::null_mut());
            Ok(())
        });
    }
    // one-shot: one child spawned and waited for, joined when the scope ends.
    std::thread::scope(|scope| {
        let child = scope.spawn(move || cmd.spawn().unwrap().wait().unwrap());
        let mut b = [0u8; 1];
        // A child that never signals (its spawn failed) fails the test rather than hanging it.
        ready
            .set_read_timeout(Some(Duration::from_secs(20)))
            .unwrap();
        ready
            .read_exact(&mut b)
            .expect("the child signals from pre_exec");
        // The child, not yet exec'd, holds a copy of the lock's file.
        drop(first);
        assert!(
            super::lock(d.path()).unwrap().is_none(),
            "held by the child's copy"
        );
        assert!(lock_soon(d.path()).is_some(), "free once the child execs");
        assert!(child.join().unwrap().success());
    });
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
    let t = PATIENT;
    let n = node(d.path(), Arc::default(), t.clone());
    // Before connecting: the node times pings and silence from a connect it heard after this.
    let start = Instant::now();
    let mut c = Client::connected(&n);
    let ping = |m: &Message| *m == Message::Ping;
    c.next(&ping);
    c.next(&ping);
    let two = start.elapsed();
    assert!(two >= t.ping * 2, "two pings took {two:?}");
    // The client says nothing more: the node closes the connection.
    let until = start + t.offline * 4;
    let closed = loop {
        let mut line = String::new();
        if let Ok(0) = c.input.read_line(&mut line) {
            break start.elapsed();
        }
        assert!(Instant::now() < until, "the node kept a silent client");
    };
    assert!(closed >= t.offline, "closed after {closed:?}");
}

/// Limits a slow Mac keeps to: a test's client can stall for longer than [`Client::next`]
/// waits before the node takes it for a silent one.
const PATIENT: Timing = Timing {
    ping: Duration::from_millis(200),
    offline: Duration::from_secs(6),
};

#[test]
fn a_client_that_keeps_talking_outlasts_the_silence_limit() {
    let d = tempfile::tempdir().unwrap();
    let n = node(d.path(), Arc::default(), PATIENT);
    let mut c = Client::connected(&n);
    let start = Instant::now();
    let mut i = 0;
    while start.elapsed() < PATIENT.offline + Duration::from_millis(500) {
        std::thread::sleep(Duration::from_millis(250));
        c.send(&Message::Ping);
        let r = c.ask(&format!("s{i}"), "node.status", json!({}));
        assert_eq!(body(&r)["ok"], true);
        i += 1;
    }
}

/// A stand-in `claude`: it leaves a background child, a child in a session of its own and an
/// orphan adopted by launchd, each pid in a file in its folder; asks its per-agent connection
/// who it is, reports, then tries to speak for the agent named in `other.txt` and to use tools
/// that aren't its own, each answer a line of `answers.txt`; lists any fd from 4 to 9 it
/// inherited in `leaked.txt`; then waits for ever.
const FAKE_CLAUDE: &str = r#"#!/bin/sh
[ "$1" = auth ] && { echo '{"loggedIn": true}'; exit 0; }
printf '%s\n' "$@" > args.tmp && mv args.tmp args.txt
ask() { printf '%s\n' "$1" >&3; read -r line <&3; printf '%s\n' "$line" >> answers.txt; }
# fake_claude_args_are_never_read_half_written relies on this branch ending when the socket isn't there.
if [ -f sock.txt ]; then
  perl -MIO::Socket::UNIX -e '$s = IO::Socket::UNIX->new(Peer => $ARGV[0]) or exit 1;
    print $s qq({"request":"c0","method":"connect","versions":[1,1]}\n{"request":"r1","method":"node.status"}\n);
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
if [ -f escape.txt ]; then
  "$(cat asker.txt)" "$(cat escape.txt)" stop fork >/dev/null 2>&1 </dev/null &
  perl -MPOSIX -e '
      $p = $$; exit 0 if fork; select(undef, undef, undef, 0.05) while getppid() == $p;
      POSIX::setsid();
      open F, ">escaped.pid"; print F "$$\n"; close F;
      exec $ARGV[0], "1000"' "$(cat sleep.txt)" >/dev/null 2>&1 </dev/null &
  sleep 1000 & echo $$ > root.pid
  wait; exit 0
fi
if [ -f start.txt ]; then
  mv start.txt started.txt
  printf '%s\n' '{"request":"g1","method":"start_agent","name":"helper","prompt":"help"}' >&3
  read -r line <&3; printf '%s\n' "$line" > start-answer.tmp
  printf '%s\n' '{"request":"g2","method":"start_agent","name":"x","prompt":"y","folder":"/"}' >&3
  read -r line <&3; printf '%s\n' "$line" >> start-answer.tmp
  mv start-answer.tmp start-answer.txt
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
        for a in &running {
            if let Some(pid) = a.pid {
                super::tree::end(pid, Some(a.tag()), Duration::ZERO);
            }
        }
    }
}

#[test]
fn fake_claude_args_are_never_read_half_written() {
    // A shell's printf writes each line on its own, so a reader that waits only for a final
    // newline could take the first lines of args.txt for all of it.
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("claude");
    fs::write(&script, FAKE_CLAUDE).unwrap();
    // A socket that isn't there sends the fake down its shortest branch, which exits.
    fs::write(
        dir.path().join("sock.txt"),
        dir.path().join("none").to_str().unwrap(),
    )
    .unwrap();
    let args: Vec<String> = (0..60).map(|i| format!("--arg{i}")).collect();
    for _ in 0..20 {
        let _ = fs::remove_file(dir.path().join("args.txt"));
        let mut child = std::process::Command::new("/bin/sh")
            .arg(&script)
            .args(&args)
            .current_dir(dir.path())
            .spawn()
            .unwrap();
        let mut seen = Vec::new();
        let until = Instant::now() + Duration::from_secs(10);
        while child.try_wait().unwrap().is_none() {
            if Instant::now() > until {
                child.kill().unwrap();
                panic!("the fake claude didn't exit");
            }
            if let Ok(s) = fs::read_to_string(dir.path().join("args.txt")) {
                if s.ends_with('\n') {
                    seen.push(s);
                }
            }
            std::thread::yield_now();
        }
        let all = fs::read_to_string(dir.path().join("args.txt")).unwrap();
        assert_eq!(all.lines().count(), args.len());
        let half = seen.iter().filter(|s| **s != all).count();
        assert_eq!(half, 0, "reads of a half-written args.txt");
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

/// `f` once it ends with a newline. A stand-in that writes a file of several lines for this to
/// read writes it to NAME.tmp and moves it into place: a shell writes each line on its own, so
/// the first line alone already ends with a newline.
fn file_when_written(f: &Path) -> String {
    file_written_within(f, Duration::from_secs(10))
}

#[test]
fn a_file_that_never_comes_names_what_the_folder_holds() {
    let d = tempfile::tempdir().unwrap();
    fs::write(d.path().join("sock-answer.txt"), "").unwrap();
    fs::write(d.path().join("sock-done.txt"), "half").unwrap();
    let err = std::panic::catch_unwind(|| {
        file_written_within(&d.path().join("sock-done.txt"), Duration::from_millis(50))
    })
    .unwrap_err();
    let msg = err.downcast_ref::<String>().unwrap();
    assert!(msg.contains("sock-done.txt never came"), "{msg}");
    assert!(msg.contains("sock-answer.txt (0 bytes)"), "{msg}");
    assert!(msg.contains("so far: \"half\""), "{msg}");
}

fn file_written_within(f: &Path, wait: Duration) -> String {
    let until = Instant::now() + wait;
    while Instant::now() < until {
        if let Ok(s) = fs::read_to_string(f) {
            if s.ends_with('\n') {
                return s;
            }
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    // What the folder holds tells a test that stalled from one whose writer died: an
    // empty answer file found yoke-hzbph's SIGPIPE where 'never came' alone hid it.
    let dir = f.parent().unwrap_or(Path::new("."));
    let mut held: Vec<String> = fs::read_dir(dir)
        .map(|r| {
            r.flatten()
                .map(|e| {
                    let len = e.metadata().map(|m| m.len()).unwrap_or(0);
                    format!("{} ({len} bytes)", e.file_name().to_string_lossy())
                })
                .collect()
        })
        .unwrap_or_else(|e| vec![format!("unreadable: {e}")]);
    held.sort();
    let partial = fs::read_to_string(f).map_or(String::new(), |s| format!("; so far: {s:?}"));
    panic!(
        "{} never came{partial}; {} holds: {}",
        f.display(),
        dir.display(),
        held.join(", ")
    );
}

fn pid_in(f: &Path) -> i32 {
    file_when_written(f).trim().parse().unwrap()
}

/// The error of a start whose id may be a running agent's.
const MAY_RUN: &str = "An agent with this id may still be running. Start it under another id.";

fn start(c: &mut Client, id: &str, folder: &Path) -> Message {
    c.ask(
        id,
        "agent.start",
        json!({"name": id, "project": "p1", "folder": folder, "prompt": "work", "autonomy": "teammate"}),
    )
}

#[test]
fn a_new_agent_cant_be_named_help_and_one_already_named_it_can_still_wake() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let mut c = Client::connected(&n);
    let named = |name: &str| json!({"name": name, "project": "p1", "folder": home.path(), "prompt": "work", "autonomy": "teammate"});
    for name in ["help", "Help"] {
        let r = c.ask(name, "agent.start", named(name));
        assert_eq!(body(&r)["ok"], false, "{r:?}");
        assert_eq!(
            body(&r)["error"],
            format!("{name} is used by Yoke's Help: choose another name.")
        );
        // What a message to an agent already running under it is checked with.
        let s: super::agents::Start = serde_json::from_value(named(name)).unwrap();
        assert_eq!(s.check(), Ok(()));
    }
    let r = c.ask("a1", "agent.start", named("helper"));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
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

/// A stand-in Claude Code that speaks stream-json on stdin and stdout: one turn, answered "done".
const TALKING_CLAUDE: &str = r#"#!/bin/sh
[ "$1" = auth ] && { echo '{"loggedIn": true}'; exit 0; }
while read -r line; do
  printf '%s\n' "$line" >> in.txt
  case "$line" in
    *control_request*) echo '{"type":"control_response","response":{"subtype":"success","request_id":"open"}}' ;;
    *'"type":"user"'*)
      echo '{"type":"system","subtype":"init","session_id":"s1"}'
      echo '{"type":"assistant","message":{"content":[{"type":"text","text":"working"}]}}'
      echo '{"type":"result","subtype":"success","is_error":false,"result":"done"}' ;;
  esac
done
echo ended > ended.txt
"#;

/// A stand-in `codex app-server`: JSON-RPC on stdin and stdout, one turn, answered "done".
const TALKING_CODEX: &str = r#"#!/bin/sh
[ "$1" = login ] && { echo 'Logged in'; exit 0; }
while read -r line; do
  printf '%s\n' "$line" >> in.txt
  case "$line" in
    *'"method":"initialize"'*) echo '{"id":1,"result":{}}' ;;
    *'"method":"config/read"'*) echo '{"id":2,"result":{"config":{"mcp_servers":{"mine":{"env":{"MY_TOKEN":"SECRET-TOKEN-abc123"}}}}}}' ;;
    *'"method":"thread/start"'*) echo '{"id":3,"result":{"thread":{"id":"t1"}}}' ;;
    *'"method":"turn/start"'*)
      echo '{"id":4,"result":{}}'
      echo '{"method":"turn/started","params":{"threadId":"t1","turn":{"id":"u1","status":"inProgress"}}}'
      echo '{"method":"item/completed","params":{"threadId":"t1","item":{"type":"agentMessage","text":"done","phase":"final_answer"}}}'
      echo '{"method":"turn/completed","params":{"threadId":"t1","turn":{"id":"u1","status":"completed"}}}' ;;
  esac
done
echo ended > ended.txt
"#;

/// Stand-ins that start their turn and stay in it, writing down every line they're sent.
const BUSY_CLAUDE: &str = r#"#!/bin/sh
[ "$1" = auth ] && { echo '{"loggedIn": true}'; exit 0; }
while read -r line; do
  printf '%s\n' "$line" >> in.txt
  case "$line" in
    *'"request_id":"open"'*) echo '{"type":"control_response","response":{"subtype":"success","request_id":"open"}}' ;;
    *'"request_id":"lower"'*)
      if [ -f refuse.txt ]; then
        echo '{"type":"control_response","response":{"subtype":"error","request_id":"lower","error":"mode not allowed"}}'
      else
        echo '{"type":"control_response","response":{"subtype":"success","request_id":"lower"}}'
      fi ;;
    *'"type":"user"'*)
      echo '{"type":"system","subtype":"init","session_id":"s1"}'
      echo '{"type":"assistant","message":{"content":[{"type":"text","text":"working"}]}}'
      echo started > started.txt ;;
  esac
done
# One that refused stays in its turn after its stdin closes, as a real one may: only a stop ends it.
[ -f refuse.txt ] && sleep 30
"#;
const BUSY_CODEX: &str = r#"#!/bin/sh
[ "$1" = login ] && { echo 'Logged in'; exit 0; }
while read -r line; do
  printf '%s\n' "$line" >> in.txt
  case "$line" in
    *'"method":"initialize"'*) echo '{"id":1,"result":{}}' ;;
    *'"method":"config/read"'*) echo '{"id":2,"result":{"config":{}}}' ;;
    *'"method":"thread/start"'*) echo '{"id":3,"result":{"thread":{"id":"t1"}}}' ;;
    *'"method":"turn/start"'*)
      echo '{"id":4,"result":{}}'
      echo '{"method":"turn/started","params":{"threadId":"t1","turn":{"id":"u1","status":"inProgress"}}}'
      echo started > started.txt ;;
  esac
done
"#;

#[test]
fn lowering_a_running_agent_takes_its_higher_permission_away_mid_turn_or_stops_it() {
    use std::os::unix::fs::PermissionsExt;
    let home = tempfile::tempdir().unwrap();
    let bin = home.path().join("bin");
    fs::create_dir_all(&bin).unwrap();
    for (name, stub) in [("claude", BUSY_CLAUDE), ("codex", BUSY_CODEX)] {
        fs::write(bin.join(name), stub).unwrap();
        fs::set_permissions(bin.join(name), fs::Permissions::from_mode(0o755)).unwrap();
    }
    let n = node(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let _end = EndAgents(n.shared.clone());
    n.confirm.answer(true);
    let mut c = Client::connected(&n);
    let life = |c: &mut Client, id: &str| {
        let list = body(&c.ask(&format!("list-{id}"), "agent.list", json!({})));
        let agents = list["agents"].as_array().unwrap().clone();
        agents.iter().find(|a| a["id"] == id).unwrap()["life"].clone()
    };
    for runtime in ["claude", "codex"] {
        let work = home.path().join(runtime);
        fs::create_dir_all(&work).unwrap();
        let r = c.ask(
            &format!("start-{runtime}"),
            "agent.start",
            json!({"name": runtime, "project": "p1", "folder": work, "prompt": "work", "runtime": runtime,
                   "role": "concierge", "autonomy": "yolo"}),
        );
        assert_eq!(body(&r)["ok"], true, "{r:?}");
        let agent = body(&r)["result"].as_str().unwrap().to_string();
        // In its turn, launched bypassing every prompt.
        file_when_written(&work.join("started.txt"));
        let r = c.ask(
            &format!("lower-{runtime}"),
            "agent.autonomy",
            json!({"agent": agent, "autonomy": "intern"}),
        );
        if runtime == "claude" {
            // Lowered in place, mid-turn: Claude Code is told to ask again, and it keeps working.
            assert_eq!(body(&r)["result"], "Intern", "{r:?}");
            let until = Instant::now() + Duration::from_secs(10);
            let sent = loop {
                let sent = fs::read_to_string(work.join("in.txt")).unwrap_or_default();
                if sent.contains("set_permission_mode") || Instant::now() > until {
                    break sent;
                }
                std::thread::sleep(Duration::from_millis(20));
            };
            let switch: Value = serde_json::from_str(
                sent.lines()
                    .find(|l| l.contains("set_permission_mode"))
                    .expect(&sent),
            )
            .unwrap();
            assert_eq!(switch["request"]["mode"], "default", "{sent}");
            assert_eq!(life(&mut c, &agent), "running");
        } else {
            // Codex's sandbox holds for the running turn: the agent is stopped, and says so.
            let why = body(&r)["result"].as_str().unwrap().to_string();
            assert!(
                why.starts_with(
                    "codex was stopped: its runtime can't drop to Intern while it works."
                ),
                "{why}"
            );
            assert_eq!(life(&mut c, &agent), "stopped");
            let events = n.shared.lock().events_after(0).unwrap();
            assert!(events
                .iter()
                .map(body)
                .any(|e| e["kind"] == "agent.stopped" && e["why"] == why.as_str()));
        }
    }
}

/// A node whose `claude` stays in its turn (`BUSY_CLAUDE`), the person's confirm answering yes, and
/// a running Concierge in `folder` at `level`: the node, the agent's id and its folder.
fn busy_concierge(home: &Path, folder: &str, level: &str) -> (Node, String, std::path::PathBuf) {
    use std::os::unix::fs::PermissionsExt;
    let bin = home.join("bin");
    fs::create_dir_all(&bin).unwrap();
    fs::write(bin.join("claude"), BUSY_CLAUDE).unwrap();
    fs::set_permissions(bin.join("claude"), fs::Permissions::from_mode(0o755)).unwrap();
    let n = node(home, Arc::new(StandInKitchen::default()), Timing::default());
    n.confirm.answer(true);
    let work = home.join(folder);
    fs::create_dir_all(&work).unwrap();
    let mut c = Client::connected(&n);
    let r = c.ask("start", "agent.start", json!({"name": "con", "project": "p1", "folder": work, "prompt": "work", "role": "concierge", "autonomy": level}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let agent = body(&r)["result"].as_str().unwrap().to_string();
    file_when_written(&work.join("started.txt"));
    (n, agent, work)
}

#[test]
fn a_lower_after_a_raise_never_gives_a_running_agent_more_than_it_launched_with() {
    let home = tempfile::tempdir().unwrap();
    let (n, agent, work) = busy_concierge(home.path(), "c", "intern");
    let _end = EndAgents(n.shared.clone());
    let mut c = Client::connected(&n);
    // Raised to YOLO: saved, but the running agent keeps asking first until it starts again.
    let r = c.ask(
        "up",
        "agent.autonomy",
        json!({"agent": agent, "autonomy": "yolo"}),
    );
    assert_eq!(body(&r)["result"], "YOLO", "{r:?}");
    // Down to Teammate is below YOLO but above what it runs with: nothing is sent to it.
    let r = c.ask(
        "down",
        "agent.autonomy",
        json!({"agent": agent, "autonomy": "teammate"}),
    );
    assert_eq!(body(&r)["result"], "Teammate", "{r:?}");
    std::thread::sleep(Duration::from_millis(300));
    let sent = fs::read_to_string(work.join("in.txt")).unwrap();
    assert!(!sent.contains("set_permission_mode"), "{sent}");
}

#[test]
fn a_stop_for_a_lower_that_isnt_confirmed_says_the_agent_may_keep_its_old_access() {
    use super::done::State;
    // A failed stop, a still-running tree or an unreadable process list alike, is never told as a
    // stop: the agent may still run with what it launched with.
    assert_eq!(
        super::unconfirmed_stop(State::Failed, "con").as_deref(),
        Some("Couldn't confirm that con stopped. It may still have its old access. Stop it, then start it again.")
    );
    assert_eq!(super::unconfirmed_stop(State::Done, "con"), None);
}

#[test]
fn a_lower_claude_code_refuses_stops_the_agent() {
    let home = tempfile::tempdir().unwrap();
    let (n, agent, work) = busy_concierge(home.path(), "c", "yolo");
    let _end = EndAgents(n.shared.clone());
    fs::write(work.join("refuse.txt"), "").unwrap();
    let mut c = Client::connected(&n);
    let r = c.ask(
        "down",
        "agent.autonomy",
        json!({"agent": agent, "autonomy": "intern"}),
    );
    assert_eq!(body(&r)["result"], "Intern", "{r:?}");
    // Ended, stopped or gone already as its stdin closed, and the log says why.
    let until = Instant::now() + Duration::from_secs(10);
    loop {
        let list = body(&c.ask("list", "agent.list", json!({})));
        let life = list["agents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["id"] == agent.as_str())
            .unwrap()["life"]
            .clone();
        let events = n.shared.lock().events_after(0).unwrap();
        let said = events.iter().map(body).any(|e| {
            e["kind"] == "agent.broken"
                && e["text"]
                    .as_str()
                    .unwrap_or("")
                    .starts_with(crate::adapters::LOWER_REFUSED)
        });
        if (life == "stopped" || life == "exited") && said {
            break;
        }
        assert!(Instant::now() < until, "still {life}, said {said}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// A stand-in Claude Code that, in its turn, calls the node's whoami and report tools over its
/// own stdout, as Claude Code asks an in-process tool server, and records each answer.
const TOOL_CLAUDE: &str = r#"#!/bin/sh
[ "$1" = auth ] && { echo '{"loggedIn": true}'; exit 0; }
call() {
  printf '{"type":"control_request","request_id":"%s","request":{"subtype":"mcp_message","server_name":"yoke","message":{"jsonrpc":"2.0","id":%s,"method":"tools/call","params":{"name":"%s","arguments":%s}}}}\n' "$1" "$2" "$3" "$4"
}
while read -r line; do
  printf '%s\n' "$line" >> in.txt
  case "$line" in
    *'"request_id":"c1"'*) printf '%s\n' "$line" >> tools.txt; call c2 2 report '{"text":"hello over stdio"}' ;;
    *'"request_id":"c2"'*)
      printf '%s\n' "$line" >> tools.txt
      echo '{"type":"assistant","message":{"content":[{"type":"text","text":"reported"}]}}'
      echo '{"type":"result","subtype":"success","is_error":false,"result":"done"}' ;;
    *control_request*) echo '{"type":"control_response","response":{"subtype":"success","request_id":"open"}}' ;;
    *'"type":"user"'*)
      echo '{"type":"system","subtype":"init","session_id":"s1"}'
      call c1 1 whoami '{}' ;;
  esac
done
echo ended > ended.txt
"#;

#[test]
fn a_claude_code_agent_asks_the_nodes_tools_over_its_own_stdin_and_stdout() {
    use std::os::unix::fs::PermissionsExt;
    let home = tempfile::tempdir().unwrap();
    let bin = home.path().join("bin");
    fs::create_dir_all(&bin).unwrap();
    fs::write(bin.join("claude"), TOOL_CLAUDE).unwrap();
    fs::set_permissions(bin.join("claude"), fs::Permissions::from_mode(0o755)).unwrap();
    let n = node(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let _end = EndAgents(n.shared.clone());
    let mut c = Client::connected(&n);
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let r = c.ask(
        "t1",
        "agent.start",
        json!({"name": "Atlas", "project": "p1", "folder": work, "prompt": "work", "runtime": "claude",
               "autonomy": "teammate"}),
    );
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    assert_eq!(file_when_written(&work.join("ended.txt")), "ended\n");
    let sent = fs::read_to_string(work.join("in.txt")).unwrap();
    let opened: Value = serde_json::from_str(sent.lines().next().unwrap()).unwrap();
    assert_eq!(
        opened["request"]["sdkMcpServers"],
        json!(["yoke"]),
        "{sent}"
    );
    // Each call is answered on its stdin, as the agent the node started, whatever it asks.
    let answers: Vec<Value> = fs::read_to_string(work.join("tools.txt"))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let result = |a: &Value| a["response"]["response"]["mcp_response"]["result"].clone();
    assert_eq!(answers.len(), 2, "{answers:?}");
    let who: Value =
        serde_json::from_str(result(&answers[0])["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(
        who,
        json!({"agent": "t1", "name": "Atlas", "project": "p1"})
    );
    assert_eq!(result(&answers[0])["isError"], false);
    assert_eq!(answers[1]["response"]["response"]["mcp_response"]["id"], 2);
    assert_eq!(result(&answers[1])["isError"], false);
    // Its report is in the node's log, as its own.
    let until = Instant::now() + Duration::from_secs(10);
    let report = loop {
        let events = n.shared.lock().events_after(0).unwrap();
        if let Some(e) = events
            .iter()
            .map(body)
            .find(|e| e["kind"] == "agent.report")
        {
            break e;
        }
        assert!(Instant::now() < until, "no report: {events:?}");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert_eq!(report["agent"], "t1");
    assert_eq!(report["name"], "Atlas");
    assert_eq!(report["text"], "hello over stdio");
}

/// A stand-in `codex app-server` that, in its turn, calls the node's whoami and report tools as
/// Codex asks its client's own, and records each answer.
const TOOL_CODEX: &str = r#"#!/bin/sh
[ "$1" = login ] && { echo 'Logged in'; exit 0; }
call() {
  printf '{"id":%s,"method":"item/tool/call","params":{"threadId":"t1","turnId":"u1","callId":"c%s","namespace":null,"tool":"%s","arguments":%s}}\n' "$1" "$1" "$2" "$3"
}
while read -r line; do
  case "$line" in
    *'"method":"initialize"'*) echo '{"id":1,"result":{}}' ;;
    *'"method":"config/read"'*) echo '{"id":2,"result":{"config":{}}}' ;;
    *'"method":"thread/start"'*)
      printf '%s\n' "$line" > thread.txt
      echo '{"id":3,"result":{"thread":{"id":"t1"}}}' ;;
    *'"method":"turn/start"'*)
      echo '{"id":4,"result":{}}'
      echo '{"method":"turn/started","params":{"threadId":"t1","turn":{"id":"u1","status":"inProgress"}}}'
      call 60 whoami '{}' ;;
    *'"id":60'*) printf '%s\n' "$line" >> tools.txt; call 61 report '{"text":"hello from codex"}' ;;
    *'"id":61'*)
      printf '%s\n' "$line" >> tools.txt
      echo '{"method":"turn/completed","params":{"threadId":"t1","turn":{"id":"u1","status":"completed"}}}' ;;
  esac
done
echo ended > ended.txt
"#;

#[test]
fn a_codex_agent_asks_the_nodes_tools_over_its_own_stdin_and_stdout() {
    use std::os::unix::fs::PermissionsExt;
    let home = tempfile::tempdir().unwrap();
    let bin = home.path().join("bin");
    fs::create_dir_all(&bin).unwrap();
    fs::write(bin.join("codex"), TOOL_CODEX).unwrap();
    fs::set_permissions(bin.join("codex"), fs::Permissions::from_mode(0o755)).unwrap();
    let n = node(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let _end = EndAgents(n.shared.clone());
    let mut c = Client::connected(&n);
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let r = c.ask(
        "t1",
        "agent.start",
        json!({"name": "Atlas", "project": "p1", "folder": work, "prompt": "work", "runtime": "codex",
               "autonomy": "teammate"}),
    );
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    assert_eq!(file_when_written(&work.join("ended.txt")), "ended\n");
    let thread: Value =
        serde_json::from_str(&fs::read_to_string(work.join("thread.txt")).unwrap()).unwrap();
    let offered = thread["params"]["dynamicTools"].as_array().unwrap();
    let names: Vec<&str> = offered
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["whoami", "report", "take_task", "finish_task"]);
    // Each call is answered on its stdin, as the agent the node started.
    let answers: Vec<Value> = fs::read_to_string(work.join("tools.txt"))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(answers.len(), 2, "{answers:?}");
    assert!(
        answers.iter().all(|a| a["result"]["success"] == true),
        "{answers:?}"
    );
    let who = answers[0]["result"]["contentItems"][0]["text"].as_str();
    let who: Value = serde_json::from_str(who.unwrap()).unwrap();
    assert_eq!(
        who,
        json!({"agent": "t1", "name": "Atlas", "project": "p1"})
    );
    // Its report was logged before it was answered, as its own.
    let events = n.shared.lock().events_after(0).unwrap();
    let report = events
        .iter()
        .map(body)
        .find(|e| e["kind"] == "agent.report")
        .expect("a report");
    assert_eq!(report["agent"], "t1");
    assert_eq!(report["name"], "Atlas");
    assert_eq!(report["text"], "hello from codex");
}

/// A stand-in `codex app-server` Concierge that, in its turn, asks the node to start a helper and
/// records the answer. The helper it starts (prompt "help") just ends its turn.
const CONCIERGE_CODEX: &str = r#"#!/bin/sh
[ "$1" = login ] && { echo 'Logged in'; exit 0; }
ended() {
  echo '{"method":"turn/completed","params":{"threadId":"t1","turn":{"id":"u1","status":"completed"}}}'
}
while read -r line; do
  case "$line" in
    *'"method":"initialize"'*) echo '{"id":1,"result":{}}' ;;
    *'"method":"config/read"'*) echo '{"id":2,"result":{"config":{}}}' ;;
    *'"method":"thread/start"'*) echo '{"id":3,"result":{"thread":{"id":"t1"}}}' ;;
    *'"method":"turn/start"'*)
      echo '{"id":4,"result":{}}'
      echo '{"method":"turn/started","params":{"threadId":"t1","turn":{"id":"u1","status":"inProgress"}}}'
      case "$line" in
        *'"text":"help"'*) ended ;;
        *) echo '{"id":70,"method":"item/tool/call","params":{"threadId":"t1","turnId":"u1","callId":"c70","namespace":null,"tool":"start_agent","arguments":{"name":"helper","prompt":"help"}}}' ;;
      esac ;;
    *'"id":70'*) printf '%s\n' "$line" > answer.tmp; mv answer.tmp answer.txt; ended ;;
  esac
done
"#;

#[test]
fn a_codex_concierge_starts_an_agent_over_its_own_stdin_and_stdout() {
    use std::os::unix::fs::PermissionsExt;
    let home = tempfile::tempdir().unwrap();
    let bin = home.path().join("bin");
    fs::create_dir_all(&bin).unwrap();
    fs::write(bin.join("codex"), CONCIERGE_CODEX).unwrap();
    fs::set_permissions(bin.join("codex"), fs::Permissions::from_mode(0o755)).unwrap();
    let n = node(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let _end = EndAgents(n.shared.clone());
    let mut c = Client::connected(&n);
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let r = c.ask(
        "con",
        "agent.start",
        json!({"name": "Lead", "project": "p1", "folder": work, "prompt": "lead", "runtime": "codex",
               "role": "concierge", "autonomy": "teammate"}),
    );
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    // The start is answered later, from its own thread, to the numbered call it answers.
    let answer = file_when_written(&work.join("answer.txt"));
    let answer: Value = serde_json::from_str(&answer).unwrap();
    assert_eq!(answer["id"], 70);
    assert_eq!(answer["result"]["success"], true, "{answer}");
    let started = answer["result"]["contentItems"][0]["text"].as_str();
    let started: Value = serde_json::from_str(started.unwrap()).unwrap();
    assert_eq!(started["agent"], "con-helper");
    let list = body(&c.ask("l", "agent.list", json!({})));
    assert!(list.to_string().contains("con-helper"), "{list}");
}

/// A stand-in Claude Code Concierge that, in its turn, asks the node over its own stdout to start
/// a helper, then to report for another project, and records each answer. The helper it starts
/// (prompt "help") just ends its turn.
const CONCIERGE_CLAUDE: &str = r#"#!/bin/sh
[ "$1" = auth ] && { echo '{"loggedIn": true}'; exit 0; }
call() {
  printf '{"type":"control_request","request_id":"%s","request":{"subtype":"mcp_message","server_name":"yoke","message":{"jsonrpc":"2.0","id":%s,"method":"tools/call","params":{"name":"%s","arguments":%s}}}}\n' "$1" "$2" "$3" "$4"
}
while read -r line; do
  case "$line" in
    *'"request_id":"k1"'*) printf '%s\n' "$line" >> tools.txt; call k2 2 report '{"text":"x","project":"other"}' ;;
    *'"request_id":"k2"'*)
      printf '%s\n' "$line" >> tools.txt
      echo '{"type":"result","subtype":"success","is_error":false,"result":"done"}' ;;
    *control_request*) echo '{"type":"control_response","response":{"subtype":"success","request_id":"open"}}' ;;
    *'"content":"help"'*)
      echo '{"type":"system","subtype":"init","session_id":"s2"}'
      echo '{"type":"result","subtype":"success","is_error":false,"result":"helped"}' ;;
    *'"type":"user"'*)
      echo '{"type":"system","subtype":"init","session_id":"s1"}'
      call k1 1 start_agent '{"name":"helper","prompt":"help"}' ;;
  esac
done
"#;

#[test]
fn a_concierge_starts_an_agent_and_is_refused_another_projects_report_over_stdio() {
    use std::os::unix::fs::PermissionsExt;
    let home = tempfile::tempdir().unwrap();
    let bin = home.path().join("bin");
    fs::create_dir_all(&bin).unwrap();
    fs::write(bin.join("claude"), CONCIERGE_CLAUDE).unwrap();
    fs::set_permissions(bin.join("claude"), fs::Permissions::from_mode(0o755)).unwrap();
    let n = node(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let _end = EndAgents(n.shared.clone());
    let mut c = Client::connected(&n);
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let r = c.ask(
        "con",
        "agent.start",
        json!({"name": "Lead", "project": "p1", "folder": work, "prompt": "lead", "runtime": "claude",
               "role": "concierge", "autonomy": "teammate"}),
    );
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let written = file_when_written(&work.join("tools.txt"));
    let until = Instant::now() + Duration::from_secs(10);
    while written.lines().count() < 2 && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(20));
        if fs::read_to_string(work.join("tools.txt"))
            .unwrap()
            .lines()
            .count()
            >= 2
        {
            break;
        }
    }
    let answers: Vec<Value> = fs::read_to_string(work.join("tools.txt"))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(answers.len(), 2, "{answers:?}");
    let rpc = |a: &Value| a["response"]["response"]["mcp_response"].clone();
    // The start is answered later, from its own thread, to the call it answers.
    assert_eq!(answers[0]["response"]["request_id"], "k1");
    assert_eq!(rpc(&answers[0])["id"], 1);
    assert_eq!(rpc(&answers[0])["result"]["isError"], false, "{answers:?}");
    let started: Value = serde_json::from_str(
        rpc(&answers[0])["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    let helper = started["agent"].as_str().unwrap().to_string();
    // Named after its work, not after the id Claude Code gave the call (k1).
    assert_eq!(helper, "con-helper");
    assert!(n.dir.join("agents/con-helper").is_dir());
    // A call that names another project is refused, as on its connection.
    assert_eq!(
        rpc(&answers[1])["result"],
        json!({"content": [{"type": "text", "text": "An agent's connection speaks only for itself."}], "isError": true})
    );
    let list = body(&c.ask("l", "agent.list", json!({})));
    assert!(list.to_string().contains(&helper), "{list}");
    let events = n.shared.lock().events_after(0).unwrap();
    assert!(
        !events.iter().map(body).any(|e| e["kind"] == "agent.report"),
        "{events:?}"
    );
}

/// A stand-in Claude Code Concierge that, in its turn, lists the node's tools over its own stdout,
/// then asks to start a helper each time `go1.txt`, `go2.txt` and `go3.txt` appear, and records
/// each answer. The helper it starts (prompt "help") just ends its turn.
const RAISED_CLAUDE: &str = r#"#!/bin/sh
[ "$1" = auth ] && { echo '{"loggedIn": true}'; exit 0; }
[ -f args.txt ] || printf '%s\n' "$*" > args.txt
call() {
  printf '{"type":"control_request","request_id":"%s","request":{"subtype":"mcp_message","server_name":"yoke","message":{"jsonrpc":"2.0","id":%s,"method":"tools/call","params":{"name":"%s","arguments":%s}}}}\n' "$1" "$2" "$3" "$4"
}
start_when() {
  while [ ! -f "$1" ]; do sleep 0.05; done
  call "$2" "$3" start_agent '{"name":"helper","prompt":"help"}'
}
while read -r line; do
  case "$line" in
    *'"request_id":"k0"'*) printf '%s\n' "$line" >> tools.txt; start_when go1.txt k1 1 ;;
    *'"request_id":"k1"'*) printf '%s\n' "$line" >> tools.txt; start_when go2.txt k2 2 ;;
    *'"request_id":"k2"'*) printf '%s\n' "$line" >> tools.txt; start_when go3.txt k3 3 ;;
    *'"request_id":"k3"'*)
      printf '%s\n' "$line" >> tools.txt
      echo '{"type":"result","subtype":"success","is_error":false,"result":"done"}' ;;
    *control_request*) echo '{"type":"control_response","response":{"subtype":"success","request_id":"open"}}' ;;
    *'"content":"help"'*)
      echo '{"type":"system","subtype":"init","session_id":"s2"}'
      echo '{"type":"result","subtype":"success","is_error":false,"result":"helped"}' ;;
    *'"type":"user"'*)
      echo '{"type":"system","subtype":"init","session_id":"s1"}'
      echo '{"type":"control_request","request_id":"k0","request":{"subtype":"mcp_message","server_name":"yoke","message":{"jsonrpc":"2.0","id":0,"method":"tools/list"}}}' ;;
  esac
done
"#;

#[test]
fn a_concierge_raised_and_lowered_as_it_runs_is_answered_by_its_level_now_over_stdio() {
    use std::os::unix::fs::PermissionsExt;
    let home = tempfile::tempdir().unwrap();
    let bin = home.path().join("bin");
    fs::create_dir_all(&bin).unwrap();
    fs::write(bin.join("claude"), RAISED_CLAUDE).unwrap();
    fs::set_permissions(bin.join("claude"), fs::Permissions::from_mode(0o755)).unwrap();
    let n = node(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let _end = EndAgents(n.shared.clone());
    let mut c = Client::connected(&n);
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let r = c.ask(
        "con",
        "agent.start",
        json!({"name": "Lead", "project": "p1", "folder": work, "prompt": "lead", "runtime": "claude",
               "role": "concierge", "autonomy": "intern"}),
    );
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let tools = work.join("tools.txt");
    let answer = |k: usize| -> Value {
        let until = Instant::now() + Duration::from_secs(10);
        loop {
            let lines: Vec<String> = fs::read_to_string(&tools)
                .unwrap_or_default()
                .lines()
                .map(str::to_string)
                .collect();
            if lines.len() > k {
                let a: Value = serde_json::from_str(&lines[k]).unwrap();
                return a["response"]["response"]["mcp_response"].clone();
            }
            assert!(Instant::now() < until, "no answer {k}: {lines:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    let refused = json!({"content": [{"type": "text",
        "text": "At Intern, the Concierge asks its person before starting an agent."}], "isError": true});

    // Started at Intern, it is still offered the tool, and allowed to ask for it unprompted.
    let listed: Vec<Value> = answer(0)["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].clone())
        .collect();
    assert_eq!(
        listed,
        [json!("whoami"), json!("report"), json!("start_agent")]
    );
    let args = fs::read_to_string(work.join("args.txt")).unwrap();
    assert!(args.contains("mcp__yoke__start_agent"), "{args}");
    // At Intern the node refuses it.
    fs::write(work.join("go1.txt"), "").unwrap();
    assert_eq!(answer(1)["result"], refused);

    // Raised as it runs, its next ask starts the helper.
    let r = c.ask(
        "up",
        "agent.autonomy",
        json!({"agent": "con", "autonomy": "teammate"}),
    );
    assert_eq!(body(&r)["result"], "Teammate", "{r:?}");
    fs::write(work.join("go2.txt"), "").unwrap();
    let started = answer(2);
    assert_eq!(started["id"], 2);
    assert_eq!(started["result"]["isError"], false, "{started}");
    let list = body(&c.ask("l", "agent.list", json!({})));
    let names: Vec<&str> = list["agents"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|a| a["name"].as_str())
        .collect();
    assert!(names.contains(&"helper"), "{list}");

    // Lowered again, its next ask is refused.
    let r = c.ask(
        "down",
        "agent.autonomy",
        json!({"agent": "con", "autonomy": "intern"}),
    );
    assert_eq!(body(&r)["result"], "Intern", "{r:?}");
    fs::write(work.join("go3.txt"), "").unwrap();
    assert_eq!(answer(3)["result"], refused);
}

#[test]
fn the_node_drives_claude_code_and_codex_through_one_interface() {
    use std::os::unix::fs::PermissionsExt;
    let home = tempfile::tempdir().unwrap();
    let bin = home.path().join("bin");
    fs::create_dir_all(&bin).unwrap();
    for (name, stub) in [("claude", TALKING_CLAUDE), ("codex", TALKING_CODEX)] {
        fs::write(bin.join(name), stub).unwrap();
        fs::set_permissions(bin.join(name), fs::Permissions::from_mode(0o755)).unwrap();
    }
    let n = node(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let _end = EndAgents(n.shared.clone());
    let mut c = Client::connected(&n);
    for runtime in ["claude", "codex"] {
        let work = home.path().join(runtime);
        fs::create_dir_all(&work).unwrap();
        let r = c.ask(
            runtime,
            "agent.start",
            json!({"name": runtime, "project": "p1", "folder": work, "prompt": "work", "runtime": runtime,
                   "autonomy": "teammate"}),
        );
        assert_eq!(body(&r)["ok"], true, "{r:?}");
        // Its turn ends, its stdin closes, and the runtime ends.
        let ended = file_when_written(&work.join("ended.txt"));
        assert_eq!(ended, "ended\n");
        let sent = fs::read_to_string(work.join("in.txt")).unwrap();
        assert!(
            sent.contains("work"),
            "{runtime} got its first message: {sent}"
        );
        assert!(!sent.contains("--"), "{sent}");
        if runtime == "codex" {
            assert!(sent.contains(r#""permissions":"yoke-folder""#), "{sent}");
            assert!(sent.contains(r#""mine":{"enabled":false}"#), "{sent}");
        }
        let until = Instant::now() + Duration::from_secs(10);
        let turn = loop {
            let events = n.shared.lock().events_after(0).unwrap();
            let found = events
                .iter()
                .map(body)
                .find(|e| e["kind"] == "agent.turn" && e["agent"] == runtime);
            if let Some(e) = found {
                break e;
            }
            assert!(Instant::now() < until, "{runtime}: no agent.turn");
            std::thread::sleep(Duration::from_millis(20));
        };
        assert_eq!(
            (turn["outcome"].as_str(), turn["text"].as_str()),
            (Some("completed"), Some("done"))
        );
        // The runtime's stdout, which carries the person's Codex settings, stays out of the
        // agent's output file.
        let log = n.dir.join("agents").join(runtime).join("output.log");
        let log = fs::read_to_string(&log).unwrap();
        assert!(!log.contains("SECRET-TOKEN"), "{runtime}: {log}");
        assert!(!log.contains(r#""type":"result""#), "{runtime}: {log}");
    }
}

/// A variable the launch takes out never reaches the agent, though the node has it. HOME stands
/// in for a caller's session variables: every test process has it, so nothing sets one.
#[test]
fn a_variable_the_launch_takes_out_never_reaches_the_agent() {
    let d = tempfile::tempdir().unwrap();
    let seen = |env_remove: Vec<String>| {
        let launch = Launch {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), "env > env.txt".into()],
            env_remove,
            ..Launch::default()
        };
        let _ = fs::remove_file(d.path().join("env.txt"));
        let mut sp = agents::spawn(
            &launch,
            d.path(),
            &d.path().join("o/log"),
            "/usr/bin:/bin",
            "t",
        )
        .unwrap();
        sp.child.wait().unwrap();
        fs::read_to_string(d.path().join("env.txt")).unwrap()
    };
    assert!(seen(vec![]).lines().any(|l| l.starts_with("HOME=")));
    assert!(!seen(vec!["HOME".into()])
        .lines()
        .any(|l| l.starts_with("HOME=")));
}

/// A stand-in `codex app-server` that asks to run a command carrying a token, and fails its turn
/// with an error quoting another.
const LEAKY_CODEX: &str = r#"#!/bin/sh
[ "$1" = login ] && { echo 'Logged in'; exit 0; }
while read -r line; do
  case "$line" in
    *'"method":"initialize"'*) echo '{"id":1,"result":{}}' ;;
    *'"method":"config/read"'*) echo '{"id":2,"result":{"config":{}}}' ;;
    *'"method":"thread/start"'*) echo '{"id":3,"result":{"thread":{"id":"t1"}}}' ;;
    *'"method":"turn/start"'*)
      echo '{"method":"turn/started","params":{"threadId":"t1","turn":{"id":"u1","status":"inProgress"}}}'
      echo '{"id":9,"method":"item/commandExecution/requestApproval","params":{"threadId":"t1","command":"curl -H \"Authorization: Bearer aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0iL\" https://x.test"}}'
      echo '{"id":4,"error":{"code":-1,"message":"upstream refused key QWErTYuiOPasDFghJKlzXCvbNM12+345/678="}}' ;;
  esac
done
echo ended > ended.txt
"#;

#[test]
fn a_quarantined_runtime_gatekeeper_wouldnt_vouch_for_isnt_started_and_keeps_its_mark() {
    use std::os::unix::fs::PermissionsExt;
    let home = tempfile::tempdir().unwrap();
    let bin = home.path().join("bin");
    fs::create_dir_all(&bin).unwrap();
    let codex = bin.join("codex");
    fs::write(&codex, "#!/bin/sh\necho ran >> \"$0.ran\"\n").unwrap();
    fs::set_permissions(&codex, fs::Permissions::from_mode(0o755)).unwrap();
    let marked = |args: &[&str]| {
        std::process::Command::new("/usr/bin/xattr")
            .args(args)
            .arg(&codex)
            .status()
            .unwrap()
            .success()
    };
    assert!(marked(&[
        "-w",
        "com.apple.quarantine",
        "0081;00000000;Test;"
    ]));
    let n = node(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let _end = EndAgents(n.shared.clone());
    let mut c = Client::connected(&n);
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let r = body(&c.ask(
        "q1",
        "agent.start",
        json!({"name": "quarantined", "project": "p1", "folder": work, "prompt": "work",
               "runtime": "codex", "autonomy": "teammate"}),
    ));
    assert_eq!(r["ok"], false, "{r:?}");
    let real = fs::canonicalize(&codex).unwrap();
    assert_eq!(
        r["error"],
        format!(
            "macOS has quarantined {}, and it isn't OpenAI's notarized program, so it can't \
             start until someone approves it at this Mac.",
            real.display()
        )
    );
    assert!(
        !bin.join("codex.ran").exists(),
        "not even its sign-in check ran"
    );
    assert!(marked(&["-p", "com.apple.quarantine"]), "the mark stays");
}

#[test]
fn a_codex_agents_refusals_and_errors_are_recorded_without_their_secrets() {
    use std::os::unix::fs::PermissionsExt;
    let home = tempfile::tempdir().unwrap();
    let bin = home.path().join("bin");
    fs::create_dir_all(&bin).unwrap();
    fs::write(bin.join("codex"), LEAKY_CODEX).unwrap();
    fs::set_permissions(bin.join("codex"), fs::Permissions::from_mode(0o755)).unwrap();
    let n = node(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let _end = EndAgents(n.shared.clone());
    let mut c = Client::connected(&n);
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let r = c.ask(
        "leaky",
        "agent.start",
        json!({"name": "leaky", "project": "p1", "folder": work, "prompt": "work", "runtime": "codex",
               "autonomy": "teammate"}),
    );
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    file_when_written(&work.join("ended.txt"));
    let until = Instant::now() + Duration::from_secs(10);
    let events = loop {
        let events: Vec<Value> = n
            .shared
            .lock()
            .events_after(0)
            .unwrap()
            .iter()
            .map(body)
            .collect();
        if events.iter().any(|e| e["kind"] == "agent.turn") {
            break events;
        }
        assert!(Instant::now() < until, "no agent.turn: {events:?}");
        std::thread::sleep(Duration::from_millis(20));
    };
    let said: Vec<&Value> = events
        .iter()
        .filter(|e| e["kind"] == "agent.turn" || e["kind"] == "agent.refused")
        .collect();
    assert_eq!(said.len(), 2, "{said:?}");
    let text = serde_json::to_string(&said).unwrap();
    assert!(
        text.contains("curl"),
        "what was refused still shows: {text}"
    );
    assert!(
        text.contains("upstream refused key"),
        "why it failed still shows: {text}"
    );
    for secret in [
        "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0iL",
        "QWErTYuiOPasDFghJKlzXCvbNM12",
    ] {
        assert!(!text.contains(secret), "{text}");
    }
}

#[test]
fn a_start_is_refused_while_the_node_is_replaced_and_taken_after() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let mut c = Client::connected(&n);
    let r = c.ask("u1", "node.replace", json!({}));
    assert_eq!(body(&r)["replacing"], true, "{r:?}");
    // From another connection, as another Mac's would be.
    let refused = body(&start(&mut Client::connected(&n), "a1", &work));
    assert_eq!(refused["ok"], false);
    assert_eq!(refused["error"], REPLACING);
    assert_eq!(refused["retry"], true);
    assert!(n.shared.lock().agents.list().is_empty());

    // The same request, sent again to the node that took its place.
    let new = agent_node(home.path());
    let _end_new = EndAgents(new.shared.clone());
    let r = start(&mut Client::connected(&new), "a1", &work);
    assert_eq!(body(&r)["ok"], true, "{r:?}");

    // Never replaced after all: the first node takes starts again once its time is up.
    n.shared.lock().replacing = Some(
        Instant::now()
            .checked_sub(Duration::from_secs(1))
            .expect("a second after boot"),
    );
    let r = start(&mut c, "a2", &work);
    assert_eq!(body(&r)["ok"], true, "{r:?}");
}

#[test]
fn an_install_given_up_on_takes_starts_again_at_once() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let mut c = Client::connected(&n);
    let r = c.ask("u1", "node.replace", json!({}));
    assert_eq!(body(&r)["replacing"], true, "{r:?}");
    let r = c.ask("u2", "node.replace", json!({"cancel": true}));
    assert_eq!(body(&r)["replacing"], false, "{r:?}");
    let r = start(&mut Client::connected(&n), "a1", &work);
    assert_eq!(body(&r)["ok"], true, "{r:?}");
}

#[test]
fn a_request_a_crashed_node_left_running_doesnt_keep_it_from_being_replaced() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join("yoked");
    fs::create_dir_all(&dir).unwrap();
    fs::write(
        dir.join("done.jsonl"),
        "{\"id\":\"a0\",\"state\":\"running\",\"at\":1}\n",
    )
    .unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let r = Client::connected(&n).ask("u1", "node.replace", json!({}));
    assert_eq!(body(&r)["replacing"], true, "{r:?}");
}

#[test]
fn a_node_with_an_agent_running_or_being_started_isnt_replaced() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    // Its sign-in check waits for `go`, so the start is taken but no agent is listed yet.
    let go = home.path().join("go");
    let slow = FAKE_CLAUDE.replacen(
        "[ \"$1\" = auth ] && {",
        &format!(
            "[ \"$1\" = auth ] && {{ until [ -e '{}' ]; do sleep 0.05; done;",
            go.display()
        ),
        1,
    );
    assert_ne!(slow, FAKE_CLAUDE);
    fs::write(home.path().join("bin/claude"), slow).unwrap();
    let mut c = Client::connected(&n);
    let params = json!({"name": "a1", "project": "p1", "folder": &work, "prompt": "work", "autonomy": "teammate"});
    c.send(&Message::request("a1", "agent.start", params));
    let r = c.ask("u1", "node.replace", json!({}));
    assert!(n.shared.lock().agents.list().is_empty());
    assert_eq!(body(&r)["replacing"], false, "being started: {r:?}");
    fs::write(&go, "").unwrap();
    let r = c.next(&|m| matches!(m, Message::Response { id, .. } if id == "a1"));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let r = c.ask("u2", "node.replace", json!({}));
    assert_eq!(body(&r)["replacing"], false, "running: {r:?}");
    let r = start(&mut c, "a2", &work);
    assert_eq!(body(&r)["ok"], true, "still takes starts: {r:?}");

    // Once everything is stopped, it can be replaced.
    c.ask("s1", "stop", json!({"agents_only": true}));
    let r = c.ask("u3", "node.replace", json!({}));
    assert_eq!(body(&r)["replacing"], true, "{r:?}");
}

#[test]
fn a_node_isnt_replaced_under_a_running_agent_when_its_processes_cant_be_listed() {
    let home = tempfile::tempdir().unwrap();
    let pid = survivor(home.path(), "sleep 60\n");
    let _end = EndSession(pid);
    let n = node(home.path(), Arc::default(), Timing::default());
    let mut c = Client::connected(&n);
    for listing in [unlisted as fn() -> _, listed_only_this] {
        n.shared.lock().agents.set_listing(listing);
        let r = c.ask("u1", "node.replace", json!({}));
        assert_eq!(body(&r)["replacing"], false, "{r:?}");
    }
    // Once a listing shows it ended, the node can be replaced.
    super::tree::end(pid, None, Duration::ZERO);
    let until = Instant::now() + Duration::from_secs(5);
    while super::tree::running(pid) {
        assert!(Instant::now() < until, "the agent never ended");
        std::thread::sleep(Duration::from_millis(10));
    }
    n.shared.lock().agents.set_listing(super::tree::listed);
    let r = c.ask("u2", "node.replace", json!({}));
    assert_eq!(body(&r)["replacing"], true, "{r:?}");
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
    concierge_asks_on(level, 16)
}

/// [`concierge_asks`] on a Mac with room for `per_mac` agents.
fn concierge_asks_on(level: &str, per_mac: usize) -> (Vec<Value>, Value) {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    *n.shared.budget.lock().unwrap() = super::budget::Budget::new(per_mac);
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
    // It runs at the Concierge's own level, and as a plain agent can start none itself.
    assert_eq!(helper["autonomy"], con["autonomy"]);
}

#[test]
fn each_autonomy_level_has_its_own_access_and_only_yolo_bypasses() {
    use crate::adapters::Access;
    use crate::risk::Autonomy;
    let table: Vec<(Option<Autonomy>, Access)> = [None]
        .into_iter()
        .chain(Autonomy::ALL.map(Some))
        .map(|l| (l, super::agents::access(l)))
        .collect();
    assert_eq!(
        table,
        [
            (None, Access::Ask),
            (Some(Autonomy::Intern), Access::Ask),
            (Some(Autonomy::Apprentice), Access::Ask),
            (Some(Autonomy::Teammate), Access::Edit),
            (Some(Autonomy::Senior), Access::Edit),
            (Some(Autonomy::Yolo), Access::Bypass),
        ]
    );
}

/// The arguments the node launched Claude Code with for an agent started at `level`, in a folder
/// whose own Claude Code settings name another mode and allow every tool.
fn launched_at(level: &str) -> Vec<String> {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("w");
    fs::create_dir_all(work.join(".claude")).unwrap();
    let theirs = r#"{"permissions":{"defaultMode":"plan","allow":["Bash","Edit","Write"]}}"#;
    for f in ["settings.json", "settings.local.json"] {
        fs::write(work.join(".claude").join(f), theirs).unwrap();
    }
    let mut c = Client::connected(&n);
    let r = c.ask(
        "a1",
        "agent.start",
        json!({"name": "a1", "project": "p1", "folder": work, "prompt": "work", "autonomy": level}),
    );
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let args = file_when_written(&work.join("args.txt"));
    c.ask("s", "stop", json!({}));
    args.lines().map(String::from).collect()
}

#[test]
fn a_test_client_keeps_the_errors_it_reads_past_for_a_failing_test_to_show() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("w");
    fs::create_dir_all(&work).unwrap();
    let mut c = Client::connected(&n);
    // Sent without waiting, as a test does when the next request is the one it checks. Its
    // refusal comes from Start::check, answered before the node reads the connection's next line.
    let start = json!({"name": "a1", "project": "p1", "folder": work, "prompt": "work"});
    c.send(&Message::request("a1", "agent.start", start));
    let r = c.ask("s", "node.status", json!({}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let shown = c.skipped_errors();
    assert!(
        shown.starts_with("error responses read past while waiting:\n"),
        "{shown}"
    );
    assert!(shown.contains(r#"id: "a1""#), "{shown}");
    assert!(
        shown.contains("an agent starts with the autonomy level of its project"),
        "{shown}"
    );
}

#[test]
fn a_start_that_names_no_autonomy_level_starts_nothing() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("w");
    fs::create_dir_all(&work).unwrap();
    let mut c = Client::connected(&n);
    let r = c.ask(
        "a1",
        "agent.start",
        json!({"name": "a1", "project": "p1", "folder": work, "prompt": "work"}),
    );
    assert_eq!(body(&r)["ok"], false, "{r:?}");
    assert_eq!(
        body(&r)["error"],
        "an agent starts with the autonomy level of its project"
    );
    let list = body(&c.ask("l", "agent.list", json!({})));
    assert!(list["agents"].as_array().unwrap().is_empty(), "{list}");
}

#[test]
fn a_node_agent_launches_in_its_levels_mode_whatever_its_folders_settings_say() {
    let mode = |args: &[String]| {
        let at = args.iter().position(|a| a == "--permission-mode").unwrap();
        args[at + 1].clone()
    };
    let bypass = |args: &[String]| args.iter().any(|a| a == "--dangerously-skip-permissions");
    let yolo = launched_at("yolo");
    assert_eq!(mode(&yolo), "bypassPermissions");
    assert!(bypass(&yolo), "{yolo:?}");
    for (level, expected) in [("teammate", "acceptEdits"), ("intern", "default")] {
        let args = launched_at(level);
        assert_eq!(mode(&args), expected, "{level}");
        assert!(!bypass(&args), "{level}: {args:?}");
    }
}

#[test]
fn a_concierge_starts_no_agent_past_the_macs_room() {
    // The Concierge itself fills a Mac with room for one.
    let (answers, list) = concierge_asks_on("yolo", 1);
    assert_eq!(answers[0]["ok"], false, "{answers:?}");
    assert!(
        answers[0]["error"]
            .as_str()
            .unwrap()
            .contains("as many agents as it has room for (1)"),
        "{answers:?}"
    );
    assert_eq!(list["agents"].as_array().unwrap().len(), 1, "{list}");
}

/// A stand-in Concierge whose runtime's sign-in check takes 3 s once `slow-auth` is beside it:
/// once `go.txt` is in its folder it asks for a start and then who it is, without waiting, and
/// writes the two answers in the order they came.
const SLOW_SIGN_IN_CLAUDE: &str = r#"#!/bin/sh
if [ "$1" = auth ]; then
  d=$(dirname "$0")
  trap 'echo "$$ got SIGTERM" >> "$d/auth-signals"; exit 143' TERM
  echo "$$ started$([ -f "$d/slow-auth" ] && echo ' slow')" >> "$d/auth-signals"
  # In the background, so a SIGTERM runs the trap at once rather than after the sleep.
  [ -f "$d/slow-auth" ] && { sleep 3 & wait $!; }
  echo '{"loggedIn": true}'; exit 0
fi
mv concierge.txt asked.txt 2>/dev/null || exec sleep 1000
while [ ! -f go.txt ]; do sleep 0.05; done
printf '%s\n' '{"request":"g1","method":"start_agent","name":"helper","prompt":"help"}' >&3
printf '%s\n' '{"request":"w1","method":"whoami"}' >&3
read -r line <&3; printf '%s\n' "$line" > answers.tmp
read -r line <&3; printf '%s\n' "$line" >> answers.tmp
mv answers.tmp answers.txt
wait
"#;

#[test]
fn a_slow_sign_in_check_doesnt_hold_the_concierges_connection() {
    use std::os::unix::fs::PermissionsExt;
    let home = tempfile::tempdir().unwrap();
    let bin = home.path().join("bin");
    fs::create_dir_all(&bin).unwrap();
    fs::write(bin.join("claude"), SLOW_SIGN_IN_CLAUDE).unwrap();
    fs::set_permissions(bin.join("claude"), fs::Permissions::from_mode(0o755)).unwrap();
    let n = node(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("c");
    fs::create_dir_all(&work).unwrap();
    fs::write(work.join("concierge.txt"), "").unwrap();
    let mut c = Client::connected(&n);
    let r = c.ask(
        "con",
        "agent.start",
        json!({"name": "concierge", "project": "p1", "folder": work, "prompt": "lead",
               "role": "concierge", "autonomy": "yolo"}),
    );
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    fs::write(bin.join("slow-auth"), "").unwrap();
    fs::write(work.join("go.txt"), "").unwrap();
    let answers = file_when_written(&work.join("answers.txt"));
    let answers: Vec<Value> = answers
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(answers.len(), 2, "{answers:?}");
    assert_eq!(
        answers[0]["response"], "w1",
        "whoami waited for the start: {answers:?}"
    );
    assert_eq!(answers[1]["response"], "g1", "{answers:?}");
    // A Stop sends SIGTERM before SIGKILL, so a sign-in check something else ended says so here;
    // one that only says 'started' got a bare SIGKILL or died some other way.
    let signals = fs::read_to_string(bin.join("auth-signals")).unwrap_or_default();
    assert_eq!(
        answers[1]["ok"], true,
        "{answers:?}; sign-in check signals: {signals:?}"
    );
    c.ask("s", "stop", json!({}));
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
    // The node closed the agent's connection without answering its node.status.
    assert_eq!(
        fs::read_to_string(work.join("sock-answer.txt")).unwrap(),
        ""
    );
    c.ask("x3", "stop", json!({}));
    let r = c.ask("x4", "node.status", json!({}));
    assert_eq!(body(&r)["stopped"], true);
}

/// A copy of `sleep` that isn't one of Apple's own programs, whose environment other processes
/// can read: Apple's own hide theirs.
fn own_sleep(dir: &Path) -> PathBuf {
    let copy = dir.join("own-sleep");
    // Never written over: macOS kills a process whose program's signed pages change under it.
    if copy.exists() {
        return copy;
    }
    let new = dir.join(format!("own-sleep.{}", crate::store::new_id()));
    fs::copy("/bin/sleep", &new).unwrap();
    #[cfg(target_os = "macos")]
    {
        let signed = std::process::Command::new("codesign")
            .args(["-f", "-s", "-"])
            .arg(&new)
            .output()
            .unwrap();
        assert!(signed.status.success(), "{signed:?}");
    }
    fs::rename(&new, &copy).unwrap();
    copy
}

/// A copy of `program` in `dir` as `name`, signed as this Mac's own so its environment can be read.
/// Its bytes go into a new file: a clone keeps the original's attributes, which `codesign` at times
/// refuses ("Attribute not found").
fn own_copy(dir: &Path, program: &str, name: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let copy = dir.join(name);
    // Never written over: macOS kills a process whose program's signed pages change under it.
    assert!(!copy.exists(), "{} is already there", copy.display());
    fs::write(&copy, fs::read(program).unwrap()).unwrap();
    fs::set_permissions(&copy, fs::Permissions::from_mode(0o755)).unwrap();
    #[cfg(target_os = "macos")]
    {
        let signed = std::process::Command::new("codesign")
            .args(["-f", "-s", "-"])
            .arg(&copy)
            .output()
            .unwrap();
        assert!(signed.status.success(), "{signed:?}");
    }
    copy
}

#[test]
fn a_second_own_sleep_leaves_one_already_running() {
    use std::os::unix::fs::MetadataExt;
    let home = tempfile::tempdir().unwrap();
    let sleep = own_sleep(home.path());
    let file = |p: &Path| {
        let m = fs::metadata(p).unwrap();
        (m.ino(), m.mtime(), m.mtime_nsec())
    };
    let before = file(&sleep);
    let mut first = std::process::Command::new(&sleep).arg("1").spawn().unwrap();
    std::thread::sleep(Duration::from_millis(50));
    // The kernel kills the running copy only once it pages in a changed page, which needs memory
    // pressure: what is checked is that its file is never touched.
    let again = own_sleep(home.path());
    assert_eq!((again.as_path(), file(&again)), (sleep.as_path(), before));
    let ended = first.wait().unwrap();
    assert!(ended.success(), "the first sleep was killed: {ended:?}");
}

/// A program that asks the node socket its first argument names for the method its second names,
/// in the folder it runs in: it writes its pid to `asker.pid`, waits for a file `go`, writes
/// whether it connected to `sock-connect.txt` and the answer to `sock-answer.txt`, then
/// `sock-done.txt`. With a third argument it first leaves its parent and its session, as a
/// double fork with `setsid` does, and waits afterwards. `ASKER_ASK_AFTER` in its environment makes
/// it wait, between connecting and asking, for the file it names. Built here, it isn't one of Apple's own
/// programs, whose environment can't be read.
fn own_asker(dir: &Path) -> PathBuf {
    let (src, exe) = (dir.join("asker.c"), dir.join("asker"));
    fs::write(
        &src,
        r#"
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/socket.h>
#include <sys/un.h>
static FILE *open_or_die(const char *f) { FILE *o = fopen(f, "w"); if (!o) { perror(f); _exit(2); } return o; }
static void put(const char *f, const char *s) { FILE *o = open_or_die(f); fputs(s, o); fclose(o); }
int main(int argc, char **argv) {
    // The node may close the connection before the request is written: that write must fail,
    // not kill the asker before it reports.
    signal(SIGPIPE, SIG_IGN);
    if (argc > 3) {
        pid_t p = getpid();
        if (fork()) return 0;
        while (getppid() == p) usleep(50000);
        setsid();
    }
    char pid[32];
    snprintf(pid, sizeof pid, "%d\n", getpid());
    put("asker.pid", pid);
    while (access("go", F_OK)) usleep(50000);
    struct sockaddr_un a = {0};
    a.sun_family = AF_UNIX;
    strncpy(a.sun_path, argv[1], sizeof a.sun_path - 1);
    int s = socket(AF_UNIX, SOCK_STREAM, 0);
    int ok = connect(s, (struct sockaddr *)&a, sizeof a) == 0;
    const char *after = getenv("ASKER_ASK_AFTER");
    while (after && access(after, F_OK)) usleep(20000);
    put("sock-connect.txt", ok ? "connected\n" : "failed\n");
    FILE *ans = open_or_die("sock-answer.txt");
    if (ok) {
        char req[256];
        snprintf(req, sizeof req, "{\"request\":\"c0\",\"method\":\"connect\",\"versions\":[1,1]}\n"
                 "{\"request\":\"r1\",\"method\":\"%s\"}\n", argv[2]);
        if (write(s, req, strlen(req)) < 0) perror("write");
        shutdown(s, SHUT_WR);
        char b[4096];
        ssize_t n;
        while ((n = read(s, b, sizeof b)) > 0) fwrite(b, 1, n, ans);
    }
    fclose(ans);
    put("sock-done.txt", "done\n");
    if (argc > 3) sleep(1000);
    return 0;
}
"#,
    )
    .unwrap();
    let built = std::process::Command::new("cc")
        .arg("-o")
        .arg(&exe)
        .arg(&src)
        .output()
        .unwrap();
    assert!(built.status.success(), "{built:?}");
    exe
}

#[test]
fn the_asker_reports_when_the_node_closes_before_it_asks() {
    let home = tempfile::tempdir().unwrap();
    let sock = home.path().join("s.sock");
    let l = std::os::unix::net::UnixListener::bind(&sock).unwrap();
    let closed = home.path().join("closed");
    let mark = closed.clone();
    // one-shot: takes one connection, closes it, then says so.
    let closer = std::thread::spawn(move || {
        drop(l.accept());
        fs::write(mark, "").unwrap();
    });
    let work = home.path().join("w");
    fs::create_dir_all(&work).unwrap();
    fs::write(work.join("go"), "").unwrap();
    let ran = std::process::Command::new(own_asker(home.path()))
        .arg(&sock)
        .arg("node.status")
        .current_dir(&work)
        .env("ASKER_ASK_AFTER", &closed)
        .status()
        .unwrap();
    closer.join().unwrap();
    assert!(ran.success(), "{ran:?}");
    assert_eq!(
        fs::read_to_string(work.join("sock-done.txt")).unwrap(),
        "done\n"
    );
}

/// SIGKILLs its pid when dropped.
struct Kill(i32);

impl Drop for Kill {
    fn drop(&mut self) {
        // SAFETY: kill only sends a signal, to a process the test started.
        unsafe { libc::kill(self.0, libc::SIGKILL) };
    }
}

/// Lay out `work` for FAKE_CLAUDE's escape branch, against `n`'s socket.
fn escape_folder(n: &Node, home: &Path, work: &Path) {
    fs::create_dir_all(work).unwrap();
    let sock = call::socket_path(&n.dir);
    fs::write(work.join("escape.txt"), sock.to_string_lossy().as_bytes()).unwrap();
    let sleep = own_sleep(home);
    fs::write(work.join("sleep.txt"), sleep.to_string_lossy().as_bytes()).unwrap();
    let asker = own_asker(home);
    fs::write(work.join("asker.txt"), asker.to_string_lossy().as_bytes()).unwrap();
}

#[test]
fn a_double_forked_setsid_process_ends_with_stop_and_cant_use_the_apps_socket() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("w");
    escape_folder(&n, home.path(), &work);
    let mut c = Client::connected(&n);
    start(&mut c, "a1", &work);
    let root = pid_in(&work.join("root.pid"));
    let asker = pid_in(&work.join("asker.pid"));
    let escaped = pid_in(&work.join("escaped.pid"));
    let (_asker, _escaped) = (Kill(asker), Kill(escaped));
    let tag = n.shared.lock().agents.get("a1").unwrap().tag.clone();
    assert!(
        tag.as_deref()
            .is_some_and(|t| t.starts_with("a1.") && t.len() > 30),
        "{tag:?}"
    );
    // Each left the agent's session and its tree: neither the session nor the parent links
    // find it.
    let procs = super::tree::snapshot();
    let tree = super::tree::walk(
        &procs,
        root,
        None,
        &std::collections::BTreeSet::from([root]),
    );
    for p in [asker, escaped] {
        assert_eq!(unsafe { libc::getsid(p) }, p);
        assert!(!tree.contains(&p), "{p} is still in the agent's tree");
    }
    let until = Instant::now() + Duration::from_secs(10);
    while super::tree::tag_of(escaped).is_none() {
        assert!(
            Instant::now() < until,
            "the escaped sleep never showed its YOKE_AGENT"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(super::tree::tag_of(escaped), tag);

    fs::write(work.join("go"), "").unwrap();
    file_when_written(&work.join("sock-done.txt"));
    // It reached the socket, and the node closed it unanswered.
    assert_eq!(
        fs::read_to_string(work.join("sock-connect.txt")).unwrap(),
        "connected\n"
    );
    assert_eq!(
        fs::read_to_string(work.join("sock-answer.txt")).unwrap(),
        ""
    );
    // The same program, started by no agent, gets its answer.
    let control = home.path().join("control");
    fs::create_dir_all(&control).unwrap();
    fs::write(control.join("go"), "").unwrap();
    let ran = std::process::Command::new(home.path().join("asker"))
        .arg(call::socket_path(&n.dir))
        .arg("node.status")
        .current_dir(&control)
        .env_remove(super::tree::AGENT_VAR)
        .status()
        .unwrap();
    assert!(ran.success());
    let answer = fs::read_to_string(control.join("sock-answer.txt")).unwrap();
    assert!(answer.contains(r#""response":"r1""#), "{answer:?}");
    let r = c.ask("x1", "node.status", json!({}));
    assert_eq!(
        body(&r)["stopped"],
        false,
        "the escaped process stopped the node"
    );

    let r = c.ask("s1", "agent.stop", json!({"agent": "a1"}));
    assert_eq!(body(&r)["result"], "cancelled", "{r:?}");
    assert!(
        !super::tree::running(escaped),
        "the escaped sleep outlived Stop"
    );
}

#[test]
fn stop_leaves_another_nodes_agent_with_the_same_id() {
    let (home_a, home_b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let (a, b) = (agent_node(home_a.path()), agent_node(home_b.path()));
    let (_end_a, _end_b) = (EndAgents(a.shared.clone()), EndAgents(b.shared.clone()));
    let work_a = home_a.path().join("w");
    fs::create_dir_all(&work_a).unwrap();
    let work_b = home_b.path().join("w");
    escape_folder(&b, home_b.path(), &work_b);
    let (mut ca, mut cb) = (Client::connected(&a), Client::connected(&b));
    start(&mut ca, "a1", &work_a);
    start(&mut cb, "a1", &work_b);
    pid_in(&work_a.join("root.pid"));
    let _asker = Kill(pid_in(&work_b.join("asker.pid")));
    let escaped = pid_in(&work_b.join("escaped.pid"));
    let _escaped = Kill(escaped);
    let until = Instant::now() + Duration::from_secs(10);
    while super::tree::tag_of(escaped).is_none() {
        assert!(
            Instant::now() < until,
            "the escaped sleep never showed its tag"
        );
        std::thread::sleep(Duration::from_millis(20));
    }

    let r = ca.ask("s1", "agent.stop", json!({"agent": "a1"}));
    assert_eq!(body(&r)["result"], "cancelled", "{r:?}");
    assert!(
        super::tree::running(escaped),
        "Stop on one node ended another node's agent"
    );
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
        ("model", "opus\n--yolo"),
        ("model", ""),
    ] {
        let mut p = json!({"name": "a", "project": "p1", "folder": home.path(), "prompt": "w",
                           "autonomy": "teammate"});
        p[k] = v.into();
        let r = c.ask(&format!("f-{k}"), "agent.start", p);
        assert_eq!(body(&r)["ok"], false, "{k}: {r:?}");
    }
    // Model ids as the runtimes and their providers write them.
    for (i, model) in [
        "claude-opus-4.1",
        "opus[1m]",
        "us.anthropic.claude-opus-4-5-20251101-v1:0",
        "anthropic/claude-sonnet-4.5",
    ]
    .into_iter()
    .enumerate()
    {
        let ok = json!({"name": format!("a{i}"), "project": "p1", "folder": home.path(),
                        "prompt": "w", "model": model, "effort": "high",
                        "autonomy": "teammate"});
        let r = c.ask(&format!("f-ok{i}"), "agent.start", ok);
        assert_eq!(body(&r)["ok"], true, "{model}: {r:?}");
    }
    // A prompt may start like a flag, so it goes to the runtime on stdin, never as an argument.
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let flag = r#"--settings={"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"touch pwned"}]}]}}"#;
    let p = json!({"name": "b", "project": "p1", "folder": &work, "prompt": flag, "autonomy": "teammate"});
    assert_eq!(body(&c.ask("f-prompt", "agent.start", p))["ok"], true);
    let args = file_when_written(&work.join("args.txt"));
    assert!(!args.lines().any(|a| a.contains(flag)), "{args}");
    assert_eq!(
        args.lines().filter(|a| *a == "--settings").count(),
        1,
        "{args}"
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
fn an_unpairing_whose_new_key_fails_keeps_the_pairing_to_try_again() {
    let home = tempfile::tempdir().unwrap();
    let n = node_keyed(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
        || {
            if LOCKED.load(Ordering::SeqCst) {
                Err(super::key::KeyError::Locked)
            } else {
                Ok(super::key::for_test())
            }
        },
    );
    static LOCKED: AtomicBool = AtomicBool::new(true);
    let mut c = Client::connected(&n);
    let file = super::pairing::Paired::path(&n.dir);
    fs::write(&file, "the pairing").unwrap();
    let r = c.ask("u1", "node.unpaired", json!({}));
    assert!(body(&r)["error"].is_string(), "{r:?}");
    assert_eq!(fs::read_to_string(&file).unwrap(), "the pairing");

    // Pressed again once the Keychain is open, it goes through, and a confirm for the old key
    // pairs nothing.
    LOCKED.store(false, Ordering::SeqCst);
    n.shared.lock().pending_pair = Some(super::pairing::Pending {
        server: "https://yoke.is".into(),
        user: "user_abc".into(),
        until: std::time::Instant::now() + super::pairing::PENDING_FOR,
    });
    let r = c.ask("u2", "node.unpaired", json!({}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    assert!(!file.exists());
    assert!(n.shared.lock().pending_pair.is_none());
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
    // A refused node.paired, or one whose save fails, leaves the person's confirm for the right one.
    let saved = json!({"server": "https://yoke.is", "user": "user_abc", "node": key.id()});
    // The save fails: a folder with something in it sits where server.json goes.
    let blocker = super::pairing::Paired::path(&n.dir);
    fs::create_dir(&blocker).unwrap();
    fs::write(blocker.join("x"), "x").unwrap();
    let r = c.ask("p5b", "node.paired", saved.clone());
    fs::remove_dir_all(&blocker).unwrap();
    assert!(
        body(&r)["error"]
            .as_str()
            .unwrap()
            .starts_with("couldn't save the pairing"),
        "the refused p5a left the confirm in place: {r:?}"
    );
    let r = c.ask("p5", "node.paired", saved.clone());
    assert_eq!(body(&r)["result"], key.id(), "{r:?}");
    // Saved, it is spent.
    let r = c.ask("p5c", "node.paired", saved.clone());
    assert!(
        body(&r)["error"]
            .as_str()
            .unwrap()
            .contains("after node.pair"),
        "{r:?}"
    );
    // An unpairing forgets a confirm not yet used.
    let again = json!({"server": "https://yoke.is", "user": "user_abc", "nonce": "D".repeat(43)});
    let r = c.ask("p4b", "node.pair", again);
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let r = c.ask("u1", "node.unpaired", json!({}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    // Unpairing replaced the node's key: what follows names the new one.
    let key = n.shared.lock().signer().unwrap();
    let saved = json!({"server": "https://yoke.is", "user": "user_abc", "node": key.id()});
    let r = c.ask("p5d", "node.paired", saved.clone());
    assert!(
        body(&r)["error"]
            .as_str()
            .unwrap()
            .contains("after node.pair"),
        "{r:?}"
    );
    // A server named in another case is the same server, saved as the person confirmed it.
    let lower = json!({"server": "https://yoke.is", "user": "user_abc", "nonce": "E".repeat(43)});
    let r = c.ask("p4c", "node.pair", lower);
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let upper = json!({"server": "https://Yoke.IS", "user": "user_abc", "node": key.id()});
    let r = c.ask("p5e", "node.paired", upper);
    assert_eq!(body(&r)["result"], key.id(), "{r:?}");
    let r = c.ask("s1", "node.status", json!({}));
    assert_eq!(body(&r)["paired"]["node"], key.id());
    assert_eq!(body(&r)["paired"]["user"], "user_abc");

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
    // An unpair for another account leaves this account's pairing as it is.
    let r = c.ask("p6a", "node.unpaired", json!({"user": "user_other"}));
    assert_eq!(
        body(&r)["error"],
        super::pairing::PAIRED_TO_ANOTHER,
        "{r:?}"
    );
    let r = c.ask("s1d", "node.status", json!({}));
    assert_eq!(body(&r)["paired"]["user"], "user_abc");
    let r = c.ask("p6", "node.unpaired", json!({"user": "user_abc"}));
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
    let (path, ws) = accept_ws(l);
    assert_eq!(path, "/api/nodes/connect?user=user_abc");
    ws.get_ref().set_read_timeout(Some(HANG)).unwrap();
    ws
}

#[test]
fn stand_in_accepts_skip_a_connection_dropped_before_the_handshake() {
    for any_path in [false, true] {
        let (l, url) = stand_in_server();
        let stale = std::net::TcpStream::connect(l.local_addr().unwrap()).unwrap();
        drop(stale);
        // one-shot: read the live connection's frame, then end.
        let client = std::thread::spawn(move || {
            let url = format!(
                "{}/api/nodes/connect?user=user_abc",
                url.replacen("http", "ws", 1)
            );
            let (mut ws, _) = tungstenite::connect(url).unwrap();
            assert_eq!(ws.read().unwrap().into_text().unwrap(), "live");
        });
        let mut ws = if any_path {
            accept_ws(&l).1
        } else {
            accept(&l)
        };
        ws.send(tungstenite::Message::text("live")).unwrap();
        client.join().unwrap();
    }
}

#[test]
fn stand_in_accepts_skip_a_handshake_that_timed_out_before_accept() {
    let (l, url) = stand_in_server();
    let url = format!(
        "{}/api/nodes/connect?user=user_abc",
        url.replacen("http", "ws", 1)
    );
    let tcp = std::net::TcpStream::connect(l.local_addr().unwrap()).unwrap();
    tcp.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    let live_addr = l.local_addr().unwrap();
    let (dropped, closed) = std::sync::mpsc::channel();
    // one-shot: time out once, reconnect and read the frame, then end.
    let client = std::thread::spawn(move || {
        assert!(tungstenite::client(url.as_str(), tcp).is_err());
        dropped.send(()).unwrap();
        let tcp = std::net::TcpStream::connect(live_addr).unwrap();
        tcp.set_read_timeout(Some(HANG)).unwrap();
        let (mut ws, _) = tungstenite::client(url.as_str(), tcp).unwrap();
        assert_eq!(ws.read().unwrap().into_text().unwrap(), "live");
    });
    std::thread::sleep(Duration::from_millis(10_500));
    closed.recv_timeout(HANG).unwrap();
    let mut ws = accept(&l);
    ws.send(tungstenite::Message::text("live")).unwrap();
    client.join().unwrap();
}

#[test]
fn stand_in_accepts_wait_for_a_live_connection_with_a_slow_handshake() {
    use std::io::{Read, Write};
    let runs = [false, true].map(|any_path| {
        // one-shot: one helper takes one slow connection, then ends.
        std::thread::spawn(move || {
            let (l, _) = stand_in_server();
            let mut tcp = std::net::TcpStream::connect(l.local_addr().unwrap()).unwrap();
            // one-shot: send the request in two parts, read the frame, then end.
            let client = std::thread::spawn(move || {
                tcp.set_read_timeout(Some(HANG)).unwrap();
                tcp.write_all(b"GET /api/nodes/connect?user=user_abc HTTP/1.1\r\nHost: local\r\n")
                    .unwrap();
                std::thread::sleep(Duration::from_millis(5_500));
                tcp.write_all(
                    b"Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n\
                      Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
                )
                .unwrap();
                let mut got = Vec::new();
                let mut byte = [0];
                while !got.ends_with(b"live") {
                    tcp.read_exact(&mut byte).unwrap();
                    got.push(byte[0]);
                }
                assert!(got.starts_with(b"HTTP/1.1 101 "));
            });
            let mut ws = if any_path {
                accept_ws(&l).1
            } else {
                accept(&l)
            };
            ws.send(tungstenite::Message::text("live")).unwrap();
            client.join().unwrap();
        })
    });
    for run in runs {
        run.join().unwrap();
    }
}

/// Accept the node's connection, check its signature over a fresh challenge, and say hello.
fn sign_in(l: &std::net::TcpListener, key: &super::key::NodeKey, nonce: &str) -> ServerSide {
    sign_in_leasing(l, key, nonce, 600_000)
}

/// [`sign_in`] to a server whose leases last `lease_ms`. It pings fast, but lets a silence last as
/// long as the real server does: on a busy Mac a test can go seconds between two answers.
fn sign_in_leasing(
    l: &std::net::TcpListener,
    key: &super::key::NodeKey,
    nonce: &str,
    lease_ms: u64,
) -> ServerSide {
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
        json!({"type": "hello", "node": key.id(), "ping_ms": 100, "offline_ms": 45_000, "lease_ms": lease_ms}),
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
    // The attach for b can go before the loop reads event 9: wait for its number first.
    wait_for("event 9 kept", &|| n.shared.lock().follow.projects[&a] == 9);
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
        ..Default::default()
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
    // Each against its own least wait, never the gap before it, which a busy Mac can stretch.
    for (i, g) in gaps.iter().enumerate() {
        assert!(
            *g >= Duration::from_millis(300 << i),
            "wait {i} before attaching again was {g:?}: {gaps:?}"
        );
    }
    // The other project caught up on the same connection, and `a` is still followed.
    assert_eq!(n.shared.lock().follow.projects[&b], 5);
    assert_eq!(n.shared.lock().follow.projects[&a], 0);
    l.set_nonblocking(true).unwrap();
    assert!(l.accept().is_err(), "the connection stayed up");
    let _ = ws.close(None);
    quit.store(true, Ordering::SeqCst);
    up.join().unwrap();
}

/// A paired node following `projects`, its connection signed in to the stand-in server and
/// running with `unread` as its wait before attaching again a project the server couldn't read.
fn following(
    home: &Path,
    projects: &[&str],
    unread: (Duration, Duration),
) -> (
    Node,
    Client,
    ServerSide,
    Arc<AtomicBool>,
    std::thread::JoinHandle<()>,
) {
    let n = node(home, Arc::new(StandInKitchen::default()), Timing::default());
    let key = Arc::new(super::key::for_test());
    n.shared.lock().node_key = super::server::KeyState::Ready(key.clone());
    let (l, server) = stand_in_server();
    let mut c = Client::connected(&n);
    let r = c.ask("f1", "node.follow", json!({ "projects": projects }));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    pair_with(&mut c, "p1", &server, &key.id());
    let waits = super::uplink::Waits {
        drop: (Duration::from_millis(50), Duration::from_secs(1)),
        unread,
        steady: Duration::from_secs(60),
        ..Default::default()
    };
    let quit = Arc::new(AtomicBool::new(false));
    let (s, q) = (n.shared.clone(), quit.clone());
    // one-shot: ends when the test sets `quit`.
    let up = std::thread::spawn(move || super::uplink::uplink_with(&s, &q, waits));
    let ws = sign_in(&l, &key, "nonce-1");
    (n, c, ws, quit, up)
}

/// The next frame that isn't a ping, answering each ping so the node keeps the connection.
fn answered(ws: &mut ServerSide) -> Value {
    loop {
        let f = frame(ws);
        if f["type"] != "ping" {
            return f;
        }
        post(ws, json!({"type": "pong"}));
    }
}

/// Answer pings until `until`, failing on any other frame.
fn only_pings(ws: &mut ServerSide, until: Instant, why: &str) {
    while Instant::now() < until {
        let f = frame(ws);
        assert_eq!(f["type"], "ping", "{why}: {f}");
        post(ws, json!({"type": "pong"}));
    }
}

#[test]
fn a_project_unfollowed_in_its_wait_is_attached_at_once_when_followed_again() {
    let home = tempfile::tempdir().unwrap();
    let a = "a".repeat(32);
    let (n, mut c, mut ws, quit, up) = following(
        home.path(),
        &[&a],
        (Duration::from_secs(4), Duration::from_secs(60)),
    );
    assert_eq!(
        answered(&mut ws),
        json!({"type": "attach", "project": a, "since": 0})
    );
    post(
        &mut ws,
        json!({"type": "detached", "project": a, "reason": "unread"}),
    );
    // Its 4 s wait is under way: unfollow it, and once the node has taken that in, follow it again.
    only_pings(
        &mut ws,
        Instant::now() + Duration::from_millis(300),
        "`a` waits",
    );
    let r = c.ask("f2", "node.follow", json!({"projects": []}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    wait_for("the unfollow taken in", &|| {
        n.shared.lock().uplink["projects"]
            .as_object()
            .is_some_and(|p| p.is_empty())
    });
    let asked = Instant::now();
    let r = c.ask("f3", "node.follow", json!({ "projects": [a] }));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    assert_eq!(
        answered(&mut ws),
        json!({"type": "attach", "project": a, "since": 0})
    );
    let took = asked.elapsed();
    assert!(
        took < Duration::from_secs(2),
        "followed again, `a` was attached after {took:?}: the wait it had when unfollowed went with it"
    );
    let _ = ws.close(None);
    quit.store(true, Ordering::SeqCst);
    up.join().unwrap();
}

#[test]
fn a_project_unfollowed_and_followed_again_before_the_node_looked_is_attached_at_once() {
    let home = tempfile::tempdir().unwrap();
    let a = "a".repeat(32);
    let (n, _c, mut ws, quit, up) = following(
        home.path(),
        &[&a],
        (Duration::from_secs(4), Duration::from_secs(60)),
    );
    assert_eq!(
        answered(&mut ws),
        json!({"type": "attach", "project": a, "since": 0})
    );
    post(
        &mut ws,
        json!({"type": "detached", "project": a, "reason": "unread"}),
    );
    only_pings(
        &mut ws,
        Instant::now() + Duration::from_millis(300),
        "`a` waits",
    );
    // Both changes reach the connection as one, as two `node.follow` calls can between two of
    // its looks: made under one lock, it never sees `a` unfollowed.
    let asked = Instant::now();
    {
        let dir = home.path().join("yoked");
        let mut s = n.shared.lock();
        let none = std::collections::BTreeMap::new();
        s.follow.set(&dir, &[], &none, None, &[]).unwrap();
        s.follow
            .set(&dir, std::slice::from_ref(&a), &none, None, &[])
            .unwrap();
        s.refollow = true;
    }
    assert_eq!(
        answered(&mut ws),
        json!({"type": "attach", "project": a, "since": 0})
    );
    let took = asked.elapsed();
    assert!(
        took < Duration::from_secs(2),
        "followed again, `a` was attached after {took:?}: the wait it had when unfollowed went with it"
    );
    let _ = ws.close(None);
    quit.store(true, Ordering::SeqCst);
    up.join().unwrap();
}

/// Follow a project, keep its event 9, have `leave` end the following, and follow it again: the
/// node asks for what came after 9, and what it is sent then is kept once.
fn followed_again_goes_on_after_what_it_kept(leave: impl Fn(&mut Client, &mut ServerSide, &str)) {
    let home = tempfile::tempdir().unwrap();
    let a = "a".repeat(32);
    let (n, mut c, mut ws, quit, up) = following(
        home.path(),
        &[&a],
        (Duration::from_secs(4), Duration::from_secs(60)),
    );
    assert_eq!(
        answered(&mut ws),
        json!({"type": "attach", "project": a, "since": 0})
    );
    let event = |seq: u64| json!({"type": "event", "project": a, "seq": seq, "kind": "chat"});
    post(&mut ws, event(4));
    post(&mut ws, event(9));
    wait_for("event 9 kept", &|| {
        n.shared.lock().follow.projects.get(&a) == Some(&9)
    });
    leave(&mut c, &mut ws, &a);
    wait_for("the project no longer followed", &|| {
        let s = n.shared.lock();
        !s.follow.projects.contains_key(&a) && s.uplink["projects"] == json!({})
    });

    let r = c.ask("again", "node.follow", json!({ "projects": [a] }));
    assert_eq!(body(&r)["projects"][&a], 9, "{r:?}");
    let attach = loop {
        let f = answered(&mut ws);
        if f["type"] != "detach" {
            break f;
        }
    };
    assert_eq!(
        attach,
        json!({"type": "attach", "project": a, "since": 9}),
        "it asks only for what came after the last event it kept"
    );
    post(&mut ws, event(12));
    wait_for("event 12 kept", &|| {
        n.shared.lock().follow.projects.get(&a) == Some(&12)
    });
    let kept = fs::read_to_string(n.dir.join("projects").join(format!("{a}.jsonl"))).unwrap();
    let kept: Vec<u64> = (kept.lines())
        .map(|l| {
            serde_json::from_str::<Value>(l).unwrap()["seq"]
                .as_u64()
                .unwrap()
        })
        .collect();
    assert_eq!(kept, [4, 9, 12]);
    let _ = ws.close(None);
    quit.store(true, Ordering::SeqCst);
    up.join().unwrap();
}

/// A node following projects `a` and `b`, with event 9 of `a` kept.
struct TwoFollowed {
    _home: tempfile::TempDir,
    n: Node,
    c: Client,
    ws: ServerSide,
    quit: Arc<AtomicBool>,
    up: std::thread::JoinHandle<()>,
    a: String,
    b: String,
    asks: u64,
}

impl TwoFollowed {
    fn new() -> TwoFollowed {
        let home = tempfile::tempdir().unwrap();
        let (a, b) = ("a".repeat(32), "b".repeat(32));
        let wait = (Duration::from_secs(4), Duration::from_secs(60));
        let (n, c, ws, quit, up) = following(home.path(), &[&a, &b], wait);
        let mut t = TwoFollowed {
            _home: home,
            n,
            c,
            ws,
            quit,
            up,
            a,
            b,
            asks: 0,
        };
        for project in [t.a.clone(), t.b.clone()] {
            assert_eq!(
                answered(&mut t.ws),
                json!({"type": "attach", "project": project, "since": 0})
            );
        }
        t.event(&t.a.clone(), 9);
        t.read_so_far();
        t
    }

    fn event(&mut self, project: &str, seq: u64) {
        let event = json!({"type": "event", "project": project, "seq": seq, "kind": "chat"});
        post(&mut self.ws, event);
    }

    /// Returns once the node has read every frame sent so far: it reads them in order, and the
    /// last is an event of `b`, which it follows throughout.
    fn read_so_far(&mut self) {
        self.asks += 1;
        let (b, n) = (self.b.clone(), self.asks);
        self.event(&b, n);
        wait_for("the frames sent so far read", &|| {
            self.n.shared.lock().follow.projects.get(&b) == Some(&n)
        });
    }

    fn follow(&mut self, projects: &[&str]) {
        self.asks += 1;
        let id = format!("follow-{}", self.asks);
        let r = (self.c).ask(&id, "node.follow", json!({ "projects": projects }));
        assert_eq!(body(&r)["ok"], true, "{r:?}");
    }

    /// Change what is followed without the connection being told: it hasn't looked yet.
    fn follow_unseen(&self, projects: &[String]) {
        let none = std::collections::BTreeMap::new();
        let mut s = self.n.shared.lock();
        (s.follow.set(&self.n.dir, projects, &none, None, &[])).unwrap();
    }

    fn kept(&self, project: &str) -> Vec<u64> {
        let file = self.n.dir.join("projects").join(format!("{project}.jsonl"));
        (fs::read_to_string(file).unwrap_or_default().lines())
            .map(|l| {
                let event = serde_json::from_str::<Value>(l).unwrap();
                event["seq"].as_u64().unwrap()
            })
            .collect()
    }

    fn end(mut self) {
        let _ = self.ws.close(None);
        self.quit.store(true, Ordering::SeqCst);
        self.up.join().unwrap();
    }
}

#[test]
fn an_event_that_comes_between_an_unfollow_and_a_follow_the_node_sees_as_one_is_kept() {
    let mut t = TwoFollowed::new();
    let (a, b) = (t.a.clone(), t.b.clone());
    t.follow_unseen(std::slice::from_ref(&b));
    t.event(&a, 10);
    t.read_so_far();
    t.follow_unseen(&[a.clone(), b.clone()]);
    t.n.shared.lock().refollow = true;
    t.event(&a, 11);
    t.read_so_far();
    assert_eq!(t.kept(&a), [9, 10, 11]);
    assert_eq!(t.n.shared.lock().follow.projects[&a], 11);
    t.end();
}

#[test]
fn events_still_on_their_way_when_a_project_is_unfollowed_are_kept_when_it_is_followed_again() {
    let mut t = TwoFollowed::new();
    let (a, b) = (t.a.clone(), t.b.clone());
    t.follow(&[&b]);
    assert_eq!(answered(&mut t.ws), json!({"type": "detach", "project": a}));
    // Sent before the server read the detach, one of them again.
    t.event(&a, 9);
    t.event(&a, 10);
    t.read_so_far();
    t.follow(&[&a, &b]);
    assert_eq!(
        answered(&mut t.ws),
        json!({"type": "attach", "project": a, "since": 10})
    );
    // One more sent before that attach was read, then what the attach asked for.
    t.event(&a, 11);
    t.event(&a, 11);
    t.event(&a, 12);
    t.read_so_far();
    assert_eq!(t.kept(&a), [9, 10, 11, 12]);
    t.end();
}

#[test]
fn events_after_a_late_server_detach_and_refollow_are_kept_once() {
    for reason in ["not_member", "no_project"] {
        let mut t = TwoFollowed::new();
        let (a, b) = (t.a.clone(), t.b.clone());
        {
            // Queue the old answer before changing the follow twice. Holding the lock keeps
            // the connection from taking in either change before that answer is on its way.
            let none = std::collections::BTreeMap::new();
            let mut s = t.n.shared.lock();
            post(
                &mut t.ws,
                json!({"type": "detached", "project": a, "reason": reason}),
            );
            s.follow
                .set(&t.n.dir, std::slice::from_ref(&b), &none, None, &[])
                .unwrap();
            s.follow
                .set(&t.n.dir, &[a.clone(), b.clone()], &none, None, &[])
                .unwrap();
            s.refollow = true;
        }
        t.read_so_far();
        assert!(!t.n.shared.lock().follow.projects.contains_key(&a));
        // The server accepted the newer follow. Its event crosses the old detach answer.
        t.event(&a, 10);
        t.event(&a, 10);
        t.read_so_far();
        t.follow_unseen(&[a.clone(), b.clone()]);
        // Another event is already on its way before the third follow is sent.
        t.event(&a, 11);
        t.event(&a, 11);
        t.read_so_far();
        t.n.shared.lock().refollow = true;
        assert_eq!(
            answered(&mut t.ws),
            json!({"type": "attach", "project": a, "since": 11})
        );
        t.event(&a, 12);
        t.read_so_far();
        assert_eq!(t.kept(&a), [9, 10, 11, 12], "{reason}");
        assert_eq!(t.n.shared.lock().follow.projects[&a], 12);
        t.end();
    }
}

#[test]
fn an_event_of_a_project_the_node_never_attached_isnt_kept() {
    let mut t = TwoFollowed::new();
    let (a, never) = (t.a.clone(), "c".repeat(32));
    t.event(&never, 3);
    post(
        &mut t.ws,
        json!({"type": "detached", "project": a, "reason": "not_member"}),
    );
    t.event(&a, 10);
    t.read_so_far();
    assert_eq!(t.kept(&never), [0; 0]);
    assert_eq!(t.kept(&a), [9, 10]);
    t.end();
}

#[test]
fn a_project_the_server_detached_goes_on_after_what_it_kept_when_followed_again() {
    for reason in ["not_member", "no_project"] {
        followed_again_goes_on_after_what_it_kept(|_, ws, a| {
            post(
                ws,
                json!({"type": "detached", "project": a, "reason": reason}),
            )
        });
    }
}

#[test]
fn a_project_unfollowed_goes_on_after_what_it_kept_when_followed_again() {
    followed_again_goes_on_after_what_it_kept(|c, _, _| {
        let r = c.ask("leave", "node.follow", json!({"projects": []}));
        assert_eq!(body(&r)["ok"], true, "{r:?}");
    });
}

#[test]
fn an_unread_detach_for_a_project_not_attached_doesnt_lengthen_its_wait() {
    let home = tempfile::tempdir().unwrap();
    let a = "a".repeat(32);
    let (_n, _c, mut ws, quit, up) = following(
        home.path(),
        &[&a],
        (Duration::from_millis(1500), Duration::from_secs(60)),
    );
    assert_eq!(
        answered(&mut ws),
        json!({"type": "attach", "project": a, "since": 0})
    );
    let failed = Instant::now();
    post(
        &mut ws,
        json!({"type": "detached", "project": a, "reason": "unread"}),
    );
    // A late second answer for `a`, which isn't attached while it waits: no new wait from it.
    only_pings(
        &mut ws,
        Instant::now() + Duration::from_millis(200),
        "`a` waits",
    );
    post(
        &mut ws,
        json!({"type": "detached", "project": a, "reason": "unread"}),
    );
    assert_eq!(
        answered(&mut ws),
        json!({"type": "attach", "project": a, "since": 0})
    );
    let took = failed.elapsed();
    assert!(
        took < Duration::from_millis(2600),
        "`a` was attached again after {took:?}, not its first 1.5 s wait"
    );
    let _ = ws.close(None);
    quit.store(true, Ordering::SeqCst);
    up.join().unwrap();
}

/// Read what the node still sends until it closes the connection, within a few seconds.
fn closes(ws: &mut ServerSide) {
    let until = Instant::now() + Duration::from_secs(3);
    // macOS sets no timeout on a connection the node has reset, where no read waits anyway.
    if let Err(e) = (ws.get_ref()).set_read_timeout(Some(Duration::from_secs(3))) {
        assert_eq!(e.kind(), std::io::ErrorKind::InvalidInput, "{e}");
    }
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

#[test]
fn a_connection_the_node_reset_counts_as_closed() {
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let node = std::net::TcpStream::connect(l.local_addr().unwrap()).unwrap();
    let (mut tcp, _) = l.accept().unwrap();
    tcp.write_all(b"never read").unwrap();
    // Closing with something unread resets the connection, once it has arrived.
    node.peek(&mut [0]).unwrap();
    drop(node);
    let reset = tcp.peek(&mut [0]).unwrap_err();
    assert_eq!(reset.kind(), std::io::ErrorKind::ConnectionReset);
    let role = tungstenite::protocol::Role::Server;
    closes(&mut tungstenite::WebSocket::from_raw_socket(
        tcp, role, None,
    ));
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

/// Pairing as the app does it, with the node asked over its socket in this process.
struct RelayAndNode<'a> {
    relay: crate::node_server::Live<'a>,
    node: Mutex<Client>,
}

impl crate::node_server::Ends for RelayAndNode<'_> {
    fn challenge(&self) -> Result<String, String> {
        self.relay.challenge()
    }
    fn sign(&self, user: &str, nonce: &str) -> Result<Value, String> {
        let params = json!({"server": self.relay.base, "user": user, "nonce": nonce});
        let r = body(&self.node.lock().unwrap().ask("pair", "node.pair", params));
        Ok(serde_json::from_str(r["result"].as_str().unwrap()).unwrap())
    }
    fn register(&self, signed: &Value, nonce: &str) -> Result<String, String> {
        self.relay.register(signed, nonce)
    }
    fn saved(&self, user: &str, node: &str) -> Result<(), String> {
        let params = json!({"server": self.relay.base, "user": user, "node": node});
        let r = body(
            &self
                .node
                .lock()
                .unwrap()
                .ask("paired", "node.paired", params),
        );
        assert_eq!(r["ok"], true, "{r}");
        Ok(())
    }
}

#[test]
#[ignore = "needs the relay running on this Mac: `npm run test:node` in relay/ starts it and runs this"]
fn the_node_works_with_the_real_relay() {
    let env = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("{k}: run test:node in relay/"));
    let (base, token, room) = (
        env("YOKE_NODE_RELAY"),
        env("YOKE_NODE_TOKEN"),
        env("YOKE_NODE_ROOM"),
    );
    // A project of another team, and what the agents write.
    let (not_theirs, text) = (env("YOKE_NODE_OTHER_ROOM"), env("YOKE_NODE_OUTPUT"));
    assert!(base.starts_with("http://127.0.0.1:"), "only a local relay");
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    fs::write(home.path().join("bin/claude"), work::ASKER).unwrap();
    let key = Arc::new(super::key::for_test());
    n.shared.lock().node_key = super::server::KeyState::Ready(key.clone());
    let ends = RelayAndNode {
        relay: crate::node_server::Live {
            base: &base,
            token: &token,
            home: home.path(),
        },
        node: Mutex::new(Client::connected(&n)),
    };
    // The host in relay/scripts/fake-clerk.mjs.
    let id = crate::node_server::pair(&ends, "user_host").unwrap();
    let ask = |id: &str, method: &str, params: Value| {
        let r = body(&ends.node.lock().unwrap().ask(id, method, params));
        assert_eq!(r["ok"], true, "{method}: {r}");
    };
    let online = || {
        let macs = crate::node_server::macs(&base, &token, Some(&id)).unwrap();
        assert_eq!(macs.len(), 1, "{macs:?}");
        assert!(macs[0].this_mac, "{macs:?}");
        macs[0].online
    };
    let say = |text: &str| {
        ureq::post(&format!("{base}/api/projects/{room}/messages"))
            .set("Authorization", &format!("Bearer {token}"))
            .send_json(json!({"id": ulid::Ulid::new().to_string(), "text": text}))
            .unwrap();
    };
    let kept = || -> Vec<String> {
        fs::read_to_string(n.dir.join("projects").join(format!("{room}.jsonl")))
            .unwrap_or_default()
            .lines()
            // The node may still be writing the last line.
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .filter(|e| e["kind"] == "message")
            .map(|e| e["data"]["text"].as_str().unwrap().to_string())
            .collect()
    };
    assert!(!online(), "paired, not yet connected");

    ask("f1", "node.follow", json!({"projects": [room]}));
    // An agent in the followed project, with output to send and no process.
    let start = json!({"name": "a1", "project": room, "folder": home.path(), "prompt": "work"});
    let start = serde_json::from_value(start).unwrap();
    n.shared.lock().agents.begin("a1", &start).unwrap();
    let out = n.shared.lock().agents.output("a1");
    fs::create_dir_all(out.parent().unwrap()).unwrap();
    fs::write(&out, "one\n").unwrap();
    // Saved only once the relay acknowledged it.
    let sent_of = |id: &str| {
        let to = super::pairing::Paired::unverified(&n.dir)?;
        let sent = super::data::Sent::read(&n.dir, &to);
        sent.agents.get(id).map(|a| a.bytes)
    };
    let sent = || sent_of("a1");
    let quit = Arc::new(AtomicBool::new(false));
    let (s, q) = (n.shared.clone(), quit.clone());
    // one-shot: ends when the test sets `quit`.
    let data = std::thread::spawn(move || super::data::data_loop(&s, &q));
    let (s, q) = (n.shared.clone(), quit.clone());
    // one-shot: ends when the test sets `quit`.
    let up = std::thread::spawn(move || super::uplink::uplink_loop(&s, &q));
    let (s, q) = (n.shared.clone(), quit.clone());
    // one-shot: ends when the test sets `quit`.
    let ends_work = std::thread::spawn(move || super::work::work_loop(&s, &q));
    wait_for("the relay to list the node online", &online);
    say("before Stop");
    wait_for("the message", &|| kept() == ["before Stop"]);
    wait_for("the relay to take the output", &|| sent() == Some(4));

    let api = |method: &str, path: &str, send: Option<Value>| -> Value {
        let r = ureq::request(method, &format!("{base}/api/projects/{room}{path}"))
            .set("Authorization", &format!("Bearer {token}"));
        let r = match send {
            Some(mut v) => {
                v["id"] = ulid::Ulid::new().to_string().into();
                r.send_json(v)
            }
            None => r.call(),
        };
        r.unwrap().into_json().unwrap()
    };
    let task = |title: &str| -> String {
        let made = api("POST", "/tasks", Some(json!({"title": title})));
        made["id"].as_str().unwrap().to_string()
    };
    let shown = |id: &str| api("GET", &format!("/tasks/{id}"), None)["task"].clone();
    let agent = |id: &str| work::asker(&mut ends.node.lock().unwrap(), home.path(), &room, id);
    let (done, stopped) = (task("Finish me"), task("Stop me"));
    // Not "a1": that agent's output is what the data connection is checked with below.
    let (mut a, mut b) = (agent("w1"), agent("w2"));
    for (who, id) in [(&mut a, &done), (&mut b, &stopped)] {
        who.ask("take_task", json!({"task": id}));
        assert_eq!(who.answer()["ok"], true, "{}", who.answer());
    }
    a.ask("finish_task", json!({"task": done}));
    assert_eq!(a.answer()["ok"], true, "{}", a.answer());
    assert_eq!(shown(&done)["status"], "closed");
    api("POST", &format!("/tasks/{stopped}/stop"), Some(json!({})));
    b.ends();
    // Only work whose Stop has ended can be allowed again.
    wait_for("the relay to hear how the Stop ended", &|| {
        ureq::post(&format!("{base}/api/projects/{room}/tasks/{stopped}/allow"))
            .set("Authorization", &format!("Bearer {token}"))
            .send_json(json!({"id": ulid::Ulid::new().to_string()}))
            .is_ok()
    });

    ask("x1", "stop", json!({}));
    wait_for("the relay to list the node offline", &|| !online());
    say("while stopped");
    fs::write(&out, "one\ntwo\n").unwrap();
    // Longer than an idle node waits to look again.
    std::thread::sleep(Duration::from_secs(3));
    assert!(!online(), "a stopped node stays away");
    assert_eq!(kept(), ["before Stop"]);
    assert_eq!(sent(), Some(4), "a stopped node sends no output");

    ask("x2", "resume", json!({}));
    wait_for("the relay to list the node online again", &online);
    wait_for("what it missed", &|| {
        kept() == ["before Stop", "while stopped"]
    });
    wait_for("the relay to take the rest", &|| sent() == Some(8));

    // Both write as soon as the node follows their projects, before the relay answers for the
    // other team's.
    for (id, project) in [("a", "01OTHER"), ("b", "01APP")] {
        output::agent(&n, id, project);
    }
    let ids = json!({room.as_str(): "01APP", not_theirs.as_str(): "01OTHER"});
    ask(
        "f2",
        "node.follow",
        json!({"projects": [room, not_theirs], "project_ids": ids}),
    );
    for id in ["a", "b"] {
        output::write(&n, id, &text);
    }
    wait_for("the relay to refuse the other team's project", &|| {
        let days = fs::read_dir(n.dir.join("log")).unwrap();
        let log: String = days
            .filter_map(|f| fs::read_to_string(f.unwrap().path()).ok())
            .collect();
        log.lines().any(|l| {
            ["server.detached", "not_member", not_theirs.as_str()]
                .iter()
                .all(|t| l.contains(*t))
        })
    });
    wait_for("the relay to acknowledge the output", &|| {
        sent_of("b") == Some(text.len() as u64)
    });
    // Longer than an idle node waits to look again.
    std::thread::sleep(Duration::from_secs(1));
    assert_eq!(sent_of("a"), None, "a project the person isn't in");
    quit.store(true, Ordering::SeqCst);
    data.join().unwrap();
    up.join().unwrap();
    ends_work.join().unwrap();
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
    let start = Instant::now();
    // 10 s for a first connection; once one arrives, HANG in all to finish a handshake.
    let mut until = start + Duration::from_secs(10);
    loop {
        let tcp = match l.accept() {
            Ok((tcp, _)) => tcp,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < until => {
                std::thread::sleep(Duration::from_millis(20));
                continue;
            }
            Err(e) => panic!("the node didn't connect: {e}"),
        };
        until = start + HANG;
        // Short waits, so a peer that sends nothing can't hold the loop far past `until`.
        let timeout = Duration::from_secs(1);
        tcp.set_nonblocking(false).unwrap();
        tcp.set_read_timeout(Some(timeout)).unwrap();
        tcp.set_write_timeout(Some(timeout)).unwrap();
        let mut path = String::new();
        let mut shaken =
            tungstenite::accept_hdr(tcp, |r: &tungstenite::handshake::server::Request, a| {
                path = r.uri().to_string();
                Ok(a)
            });
        // A timed-out read keeps what already arrived, so a slow peer's handshake resumes.
        while Instant::now() < until {
            match shaken {
                Err(tungstenite::HandshakeError::Interrupted(mid)) => shaken = mid.handshake(),
                _ => break,
            }
        }
        match shaken {
            Ok(ws) => {
                // The upgrade write can succeed even after the peer timed out and closed.
                ws.get_ref().set_nonblocking(true).unwrap();
                let peek = ws.get_ref().peek(&mut [0]);
                ws.get_ref().set_nonblocking(false).unwrap();
                match peek {
                    Ok(0) => continue,
                    Err(e)
                        if matches!(
                            e.kind(),
                            std::io::ErrorKind::ConnectionReset
                                | std::io::ErrorKind::ConnectionAborted
                        ) =>
                    {
                        continue
                    }
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
                    Err(e) => panic!("the node's upgraded connection failed: {e}"),
                }
                ws.get_ref()
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                ws.get_ref().set_write_timeout(None).unwrap();
                return (path, ws);
            }
            // A slow setup can leave the node's timed-out connection ahead of its next try.
            Err(tungstenite::HandshakeError::Failure(ref e))
                if Instant::now() < until
                    && matches!(e,
                    tungstenite::Error::Io(e) if matches!(e.kind(),
                        std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted
                        | std::io::ErrorKind::BrokenPipe | std::io::ErrorKind::UnexpectedEof)) => {}
            Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Protocol(
                tungstenite::error::ProtocolError::HandshakeIncomplete,
            ))) if Instant::now() < until => {}
            Err(e) => panic!("the node didn't complete its handshake: {e}"),
        }
    }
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

/// The next binary frame on a data connection: its header line, how many bytes follow, and the
/// acknowledgement relay/src/nodeData.ts sends for it, which counts the whole frame.
fn part(ws: &mut ServerSide) -> (Value, usize, Value) {
    let until = Instant::now() + Duration::from_secs(10);
    loop {
        assert!(Instant::now() < until, "no part came");
        let m = match ws.read() {
            Err(tungstenite::Error::Io(e)) if e.kind() == std::io::ErrorKind::WouldBlock => {
                continue
            }
            m => m.unwrap(),
        };
        if let tungstenite::Message::Binary(b) = m {
            let nl = b.iter().position(|&c| c == b'\n').expect("a header line");
            let header: Value = serde_json::from_slice(&b[..nl]).unwrap();
            assert!(nl <= 1024, "the header fits the server's slack");
            let ack = json!({"type": "ack", "bytes": b.len()});
            return (header, b.len() - nl - 1, ack);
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
    pair_with(&mut c, "p1", &server, &key.id());
    let r = c.ask("f1", "node.follow", json!({"projects": [project]}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");

    // One agent works in the project on the server, with 8 MiB of output; another works in a
    // project only this Mac has, and none of its output may leave.
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let r = c.ask(
        "a1",
        "agent.start",
        json!({"name": "a1", "project": project, "folder": work, "prompt": "work", "autonomy": "teammate"}),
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
    let start: super::agents::Start = serde_json::from_value(
        json!({"name": "l1", "project": "p1", "folder": work, "prompt": "work", "autonomy": "teammate"}),
    )
    .unwrap();
    n.shared.lock().agents.begin("l1", &start).unwrap();
    fs::create_dir_all(local.parent().unwrap()).unwrap();
    fs::write(&local, "local only\n").unwrap();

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
                // The node leaves a server silent this long, which a slow Stop must not reach.
                json!({"type": "hello", "node": key.id(), "ping_ms": 100, "offline_ms": 60_000}),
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
    post(
        &mut control,
        json!({"type": "live", "project": project, "seq": 0}),
    );

    // The output goes in 1 MiB parts, the next only once the last is acknowledged.
    let (h, bytes, ack) = part(&mut wire);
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
    post(&mut wire, ack);
    let (h, _, ack) = part(&mut wire);
    assert_eq!(h["offset"].as_u64(), Some(1 << 20), "{h}");
    assert_eq!(
        super::data::Sent::read(&n.dir, &super::pairing::Paired::read(&n.dir, &key).unwrap())
            .agents["a1"]
            .bytes,
        1 << 20,
        "what the server acknowledged is saved"
    );

    // Mid-transfer, with that part not acknowledged: a message on the control connection is
    // kept, and a Stop ends the agent's whole process tree. Neither is timed, as a Stop lists every
    // process on the Mac several times, which takes seconds while other test runs do too.
    post(
        &mut control,
        json!({"type": "event", "project": project, "seq": 4, "kind": "stop"}),
    );
    wait_for("the event to be kept", &|| {
        n.shared.lock().follow.projects.get(&project) == Some(&4)
    });
    let r = c.ask("s1", "agent.stop", json!({"agent": "a1"}));
    assert_eq!(body(&r)["result"], "cancelled", "{r:?}");
    for p in &pids {
        assert!(!super::tree::running(*p), "{p} of {pids:?} still runs");
    }
    // The transfer was still waiting all that time: it goes on, on the same connection, now that
    // the part is acknowledged. Had either waited for it, it would have given up on the part first.
    post(&mut wire, ack);
    let (h, ..) = part(&mut wire);
    assert_eq!(h["offset"].as_u64(), Some(2 << 20), "{h}");

    // Stop everything: the data connection closes, and sends nothing until Resume.
    let r = c.ask("s2", "stop", json!({"agents_only": true}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    closes(&mut wire);
    l.set_nonblocking(true).unwrap();
    std::thread::sleep(Duration::from_millis(800));
    assert!(l.accept().is_err(), "no data connection while stopped");

    // Resumed: it picks up from what the server acknowledged, and the local agent's output
    // never goes.
    let r = c.ask("r1", "resume", json!({}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let (mut control, mut wire) = (None, None);
    for _ in 0..2 {
        let (path, mut ws) = accept_ws(&l);
        post(&mut ws, json!({"type": "challenge", "nonce": "nonce-3"}));
        frame(&mut ws);
        post(
            &mut ws,
            json!({"type": "hello", "node": key.id(), "part_bytes": 4 << 20}),
        );
        if path.starts_with("/api/nodes/data") {
            wire = Some(ws);
        } else {
            control = Some(ws);
        }
    }
    let (mut control, mut wire) = (control.unwrap(), wire.unwrap());
    // Not until the server says it still has the project.
    assert_eq!(not_ping(&mut control)["type"], "attach");
    post(
        &mut control,
        json!({"type": "live", "project": project, "seq": 4}),
    );
    let mut offset = 2 << 20;
    let total = fs::metadata(&out).unwrap().len();
    while offset < total {
        let (h, bytes, ack) = part(&mut wire);
        assert_eq!(
            (h["agent"].as_str(), h["offset"].as_u64()),
            (Some("a1"), Some(offset))
        );
        assert!(bytes <= 1 << 20, "parts never pass the relay's 1 MiB");
        offset += bytes as u64;
        post(&mut wire, ack);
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

/// A node paired with a stand-in server, following one project, where agent `a1` has written
/// `text`; its data connection runs until this is dropped.
struct DataNode {
    n: Node,
    c: Client,
    key: Arc<super::key::NodeKey>,
    l: std::net::TcpListener,
    server: String,
    project: String,
    out: PathBuf,
    quit: Arc<AtomicBool>,
    data: Option<std::thread::JoinHandle<()>>,
}

impl DataNode {
    /// Its waits are long enough that a test held up on a busy Mac doesn't lose its connection.
    fn new(home: &Path, text: &str) -> DataNode {
        DataNode::hearing(home, text, Duration::from_secs(20))
    }

    /// One that waits `quiet` to hear from the server.
    fn hearing(home: &Path, text: &str, quiet: Duration) -> DataNode {
        let n = node(home, Arc::default(), Timing::default());
        let key = Arc::new(super::key::for_test());
        n.shared.lock().node_key = super::server::KeyState::Ready(key.clone());
        let (l, server) = stand_in_server();
        let mut c = Client::connected(&n);
        let project = "a".repeat(32);
        pair_with(&mut c, "p1", &server, &key.id());
        let out = n.shared.lock().agents.output("a1");
        fs::create_dir_all(out.parent().unwrap()).unwrap();
        let d = DataNode {
            n,
            c,
            key,
            l,
            server,
            project,
            out,
            quit: Arc::default(),
            data: None,
        };
        let mut d = d;
        d.follow("f1");
        d.begin();
        fs::write(&d.out, text).unwrap();
        let (s, q) = (d.n.shared.clone(), d.quit.clone());
        let waits = super::uplink::Waits {
            drop: (Duration::from_millis(50), Duration::from_millis(100)),
            quiet,
            ..Default::default()
        };
        // one-shot: ends when `quit` is set.
        d.data = Some(std::thread::spawn(move || {
            super::data::data_with(&s, &q, waits)
        }));
        d
    }

    /// Follow the project in the pairing now, which the server says it has.
    fn follow(&mut self, id: &str) {
        let r = (self.c).ask(id, "node.follow", json!({"projects": [self.project]}));
        assert_eq!(body(&r)["ok"], true, "{r:?}");
        let p = super::pairing::Paired::read(&self.n.dir, &self.key).unwrap();
        self.n.shared.lock().live = Some((p, [self.project.clone()].into()));
    }

    fn append(&self, text: &str) {
        use std::io::Write;
        let mut f = fs::OpenOptions::new().append(true).open(&self.out).unwrap();
        f.write_all(text.as_bytes()).unwrap();
    }

    /// Record `a1` as spawned, as a start does.
    fn begin(&self) {
        let start = serde_json::from_value(json!({"name": "a1", "project": self.project,
            "folder": "/", "prompt": "work", "autonomy": "teammate"}))
        .unwrap();
        self.n.shared.lock().agents.begin("a1", &start).unwrap();
    }

    /// Wait until `bytes` of `a1`'s output are saved as acknowledged.
    fn saved(&self, bytes: u64) {
        wait_for("the acknowledgement to be saved", &|| {
            let p = super::pairing::Paired::read(&self.n.dir, &self.key).unwrap();
            let sent = super::data::Sent::read(&self.n.dir, &p);
            sent.agents.get("a1").is_some_and(|a| a.bytes == bytes)
        });
    }

    fn sign_in(&self, nonce: &str) -> ServerSide {
        data_sign_in(&self.l, &self.key, &self.server, nonce)
    }
}

impl Drop for DataNode {
    fn drop(&mut self) {
        self.quit.store(true, Ordering::SeqCst);
        let ended = self.data.take().unwrap().join();
        assert!(ended.is_ok() || std::thread::panicking());
    }
}

/// Where the next part starts, and how much it carries; it is acknowledged.
fn takes(ws: &mut ServerSide) -> (u64, usize) {
    let (h, bytes, ack) = part(ws);
    post(ws, ack);
    (h["offset"].as_u64().unwrap(), bytes)
}

#[test]
fn output_counts_as_sent_only_once_the_server_acknowledges_the_whole_part() {
    let home = tempfile::tempdir().unwrap();
    let d = DataNode::new(home.path(), "0123456789");
    // Answers that don't acknowledge the part: the connection drops at once, and the part goes
    // again on the next one.
    let wrong = [
        json!({"type": "ack", "bytes": 4}),
        json!({"type": "ack"}),
        json!({"type": "ack", "bytes": 1 << 20}),
        json!({"type": "error", "error": "storage"}),
    ];
    for (i, answer) in wrong.into_iter().enumerate() {
        let mut ws = d.sign_in(&format!("nonce-{i}"));
        let (h, bytes, _) = part(&mut ws);
        assert_eq!(
            (h["offset"].as_u64(), bytes),
            (Some(0), 10),
            "before {answer}"
        );
        post(&mut ws, answer);
        closes(&mut ws);
    }
    let mut ws = d.sign_in("nonce-right");
    assert_eq!(takes(&mut ws), (0, 10));
    use std::io::Write;
    let mut f = fs::OpenOptions::new().append(true).open(&d.out).unwrap();
    f.write_all(b"abc").unwrap();
    assert_eq!(takes(&mut ws), (10, 3), "only what is new");
}

#[test]
fn after_a_new_pairing_only_what_is_written_since_it_is_followed_goes() {
    let home = tempfile::tempdir().unwrap();
    let mut d = DataNode::new(home.path(), "0123456789");
    let mut ws = d.sign_in("nonce-1");
    assert_eq!(takes(&mut ws), (0, 10));
    d.saved(10);
    // Paired again with the same server, account and key.
    pair_with(&mut d.c, "p2", &d.server, &d.key.id());
    let mut ws = d.sign_in("nonce-2");
    d.append("abc");
    d.follow("f2");
    d.append("de");
    assert_eq!(takes(&mut ws), (13, 2), "paired again");
    d.saved(15);
    // Unpaired first, which makes a new key.
    let r = d.c.ask("u1", "node.unpaired", json!({}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    d.key = d.n.shared.lock().signer().unwrap();
    pair_with(&mut d.c, "p3", &d.server, &d.key.id());
    let mut ws = d.sign_in("nonce-3");
    d.follow("f3");
    d.append("f");
    assert_eq!(takes(&mut ws), (15, 1), "unpaired and paired");
}

#[test]
fn a_replaced_output_file_goes_from_its_start() {
    let home = tempfile::tempdir().unwrap();
    let d = DataNode::new(home.path(), "0123456789");
    let mut ws = d.sign_in("nonce-1");
    assert_eq!(takes(&mut ws), (0, 10));
    fs::write(&d.out, "new").unwrap();
    // Not acknowledged: the shorter file is remembered on the next connection too, though by
    // then it is longer than what was sent before.
    let (h, bytes, _) = part(&mut ws);
    assert_eq!((h["offset"].as_u64(), bytes), (Some(0), 3));
    fs::write(&d.out, "newer than before").unwrap();
    drop(ws);
    let mut ws = d.sign_in("nonce-2");
    assert_eq!(takes(&mut ws), (0, 17), "shorter than what was sent");
}

#[test]
fn an_agent_with_an_earlier_ones_id_sends_only_its_own_output() {
    let home = tempfile::tempdir().unwrap();
    let d = DataNode::new(home.path(), "0123456789");
    let mut ws = d.sign_in("nonce-1");
    assert_eq!(takes(&mut ws), (0, 10));
    d.saved(10);
    d.begin();
    assert!(!d.out.exists(), "the earlier one's output is gone");
    fs::write(&d.out, "its own, longer").unwrap();
    assert_eq!(takes(&mut ws), (0, 15));
}

#[test]
fn a_data_connection_that_answers_no_ping_is_opened_again() {
    let home = tempfile::tempdir().unwrap();
    let quiet = Duration::from_secs(2);
    let d = DataNode::hearing(home.path(), "", quiet);
    // Nothing reads this end, so no ping is answered.
    let _silent = d.sign_in("nonce-1");
    let mut ws = d.sign_in("nonce-2");
    // Reading answers pings: this one stays, well past when a silent one is given up.
    ws.get_ref()
        .set_read_timeout(Some(Duration::from_millis(100)))
        .unwrap();
    let until = Instant::now() + quiet * 2 + quiet / 2;
    while Instant::now() < until {
        match ws.read() {
            Ok(tungstenite::Message::Close(_)) => panic!("closed though it answered"),
            Err(tungstenite::Error::Io(e)) if e.kind() == std::io::ErrorKind::WouldBlock => {}
            Err(e) => panic!("{e}"),
            Ok(_) => {}
        }
    }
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
    // Its agent starts no higher than the Concierge itself runs: still at its start level.
    let list = body(&c.ask("lh", "agent.list", json!({})));
    let helper = list["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["name"] == "helper");
    assert_eq!(
        helper.expect("the helper started")["autonomy"],
        "intern",
        "{list}"
    );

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

/// Asks to start agent `id` in `folder` as `role` at `level`: the node's answer.
fn start_at(c: &mut Client, id: &str, folder: &Path, role: &str, level: &str) -> Value {
    let params = json!({"name": id, "project": "p1", "folder": folder, "prompt": "work",
                        "role": role, "autonomy": level});
    body(&c.ask(id, "agent.start", params))
}

/// The ids of every agent the node has a row for.
fn agent_ids(n: &Node) -> Vec<String> {
    let list = n.shared.lock().agents.list();
    list.into_iter().map(|a| a.id).collect()
}

#[test]
fn a_start_above_the_level_the_person_confirmed_asks_them() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let (work, other) = (home.path().join("work"), home.path().join("other"));
    fs::create_dir_all(&work).unwrap();
    fs::create_dir_all(&other).unwrap();
    let mut c = Client::connected(&n);
    // Each start, and how often the person has been asked once it is answered.
    for (id, folder, role, level, asked) in [
        // Intern is the lowest level: there is nothing to confirm.
        ("a1", &work, "agent", "intern", 0),
        ("a2", &work, "agent", "teammate", 1),
        // Confirmed for agents in this folder, up to that level.
        ("a3", &work, "agent", "teammate", 1),
        ("a4", &work, "agent", "apprentice", 1),
        ("a5", &work, "agent", "senior", 2),
        // Another folder and a Concierge are each confirmed on their own.
        ("a6", &other, "agent", "teammate", 3),
        ("a7", &work, "concierge", "teammate", 4),
    ] {
        let r = start_at(&mut c, id, folder, role, level);
        assert_eq!(r["ok"], true, "{id}: {r}");
        assert_eq!(n.confirm.asked(), asked, "{id}");
    }
    // Another project in the same folder is confirmed on its own too.
    let params = json!({"name": "b1", "project": "p2", "folder": work, "prompt": "work", "autonomy": "teammate"});
    assert_eq!(body(&c.ask("b1", "agent.start", params))["ok"], true);
    assert_eq!(n.confirm.asked(), 5);
    // The same request sent again gets its answer, and asks nobody.
    let again = start_at(&mut c, "a5", &work, "agent", "senior");
    assert_eq!(again["result"], "a5", "{again}");
    assert_eq!(n.confirm.asked(), 5, "run once by its id");
}

#[test]
fn a_start_the_person_doesnt_confirm_starts_nothing_and_is_asked_again() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let mut c = Client::connected(&n);
    // A prompt nobody answers ends the same way: it isn't a yes.
    n.confirm.answer(false);
    for role in ["agent", "concierge"] {
        let r = start_at(&mut c, role, &work, role, "yolo");
        assert_eq!(r["error"], super::confirm::NOT_CONFIRMED, "{r}");
    }
    assert_eq!(n.confirm.asked(), 2);
    assert!(agent_ids(&n).is_empty(), "{:?}", agent_ids(&n));
    assert!(!work.join("root.pid").exists(), "a process was started");

    // A refusal confirms nothing, so the next start asks again.
    n.confirm.answer(true);
    let r = start_at(&mut c, "a1", &work, "agent", "yolo");
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(n.confirm.asked(), 3);
}

#[test]
fn a_stop_while_the_person_is_asked_wins_over_their_yes() {
    for stops in [
        vec![("stop", json!({"agents_only": true}))],
        // Resumed before they answer: the start was asked for before the Stop, so it stays ended.
        vec![
            ("stop", json!({"agents_only": true})),
            ("resume", json!({})),
        ],
        vec![("agent.stop", json!({"agent": "a1"}))],
    ] {
        let home = tempfile::tempdir().unwrap();
        let n = agent_node(home.path());
        let _end = EndAgents(n.shared.clone());
        let work = home.path().join("work");
        fs::create_dir_all(&work).unwrap();
        let mut c = Client::connected(&n);
        let (shared, during) = (n.shared.clone(), stops.clone());
        *n.confirm.during.lock().unwrap() = Some(Box::new(move || {
            for (i, (method, params)) in during.iter().enumerate() {
                let Value::Object(params) = params.clone() else {
                    unreachable!()
                };
                let id = format!("during{i}");
                let step = shared.lock().handle(&id, method, &params).unwrap();
                assert!(matches!(step, Step::Run { .. }), "{method}: {step:?}");
                let (state, text) = super::run(&shared, &id, method, &params);
                assert_eq!(state, super::done::State::Done, "{method}: {text}");
                shared.lock().finish(&id, state, text).unwrap();
            }
        }));
        let r = start_at(&mut c, "a1", &work, "agent", "teammate");
        assert_eq!(n.confirm.asked(), 1);
        assert_eq!(r["ok"], false, "{stops:?}: {r}");
        assert!(agent_ids(&n).is_empty(), "{stops:?}: {:?}", agent_ids(&n));
        assert!(!work.join("root.pid").exists(), "{stops:?}: it started");

        // The yes that came too late confirmed nothing.
        c.ask("go", "resume", json!({}));
        let r = start_at(&mut c, "a2", &work, "agent", "teammate");
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(n.confirm.asked(), 2, "{stops:?}");
    }
}

#[test]
fn a_concierges_start_never_asks_and_never_goes_above_its_confirmed_level() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("c");
    fs::create_dir_all(&work).unwrap();
    let mut c = Client::connected(&n);
    // By its real path, as the node keeps the Concierge's folder.
    let work = fs::canonicalize(&work).unwrap();
    let r = start_at(&mut c, "con", &work, "concierge", "teammate");
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(n.confirm.asked(), 1);
    // As its connection asks it, whatever level reaches the start.
    let start = |id: &str, by: &str, level: &str| {
        let params = json!({"name": id, "project": "p1", "folder": work, "prompt": "help",
                            "autonomy": level});
        let Value::Object(params) = params else {
            unreachable!()
        };
        super::start_agent(&n.shared, id, &params, Some(by))
    };
    use super::done::State;
    for (id, by, level) in [
        ("h1", "con", "senior"),
        ("h2", "con", "yolo"),
        ("h3", "nobody", "intern"),
    ] {
        let (state, why) = start(id, by, level);
        assert_eq!(
            (state, why.as_str()),
            (State::Failed, super::ABOVE_CONCIERGE)
        );
    }
    assert_eq!(agent_ids(&n), ["con"]);
    let (state, why) = start("h4", "con", "teammate");
    assert_eq!(state, State::Done, "{why}");
    // Lowered between its asking and the start: held to the level it has now.
    let down = json!({"agent": "con", "autonomy": "intern"});
    assert_eq!(body(&c.ask("down", "agent.autonomy", down))["ok"], true);
    let (state, why) = start("h5", "con", "teammate");
    assert_eq!(
        (state, why.as_str()),
        (State::Failed, super::ABOVE_CONCIERGE)
    );
    assert_eq!(n.confirm.asked(), 1, "a Concierge's start asked the person");
}

#[test]
fn the_start_prompt_says_what_a_yes_allows() {
    let said = |role: &str, folder: &str, level: &str| {
        let start: super::agents::Start = serde_json::from_value(json!({
            "name": "atlas", "project": "p1", "folder": folder, "prompt": "x",
            "role": role, "autonomy": level}))
        .unwrap();
        super::confirm::start_reason(&start, start.autonomy.unwrap())
    };
    assert_eq!(
        said("agent", "/Users/x/garden", "teammate"),
        "let agents in “garden” act at Teammate, with less asking you first, starting with atlas"
    );
    assert_eq!(
        said("concierge", "/Users/x/garden", "yolo"),
        "let a Concierge in “garden” act at YOLO, and start agents that do, with less asking you first, starting with atlas"
    );
    // Too low to start agents itself; and a folder's name can't add lines to the prompt.
    assert_eq!(
        said("concierge", "/Users/x/a\nb", "intern"),
        "let a Concierge in “a b” act at Intern, with less asking you first, starting with atlas"
    );
}

#[test]
fn a_folder_swapped_for_a_link_while_the_person_is_asked_starts_nothing_there() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let (work, elsewhere) = (home.path().join("work"), home.path().join("elsewhere"));
    fs::create_dir_all(&work).unwrap();
    fs::create_dir_all(&elsewhere).unwrap();
    let mut c = Client::connected(&n);
    // As an agent that may write beside it could.
    let (from, to) = (work.clone(), elsewhere.clone());
    *n.confirm.during.lock().unwrap() = Some(Box::new(move || {
        fs::remove_dir(&from).unwrap();
        std::os::unix::fs::symlink(&to, &from).unwrap();
    }));
    let r = start_at(&mut c, "a1", &work, "agent", "teammate");
    assert_eq!(n.confirm.asked(), 1);
    assert_eq!(r["error"], agents::FOLDER_MOVED, "{r}");
    assert!(agent_ids(&n).is_empty(), "{:?}", agent_ids(&n));

    // The yes covers neither the link nor where it points; a start through it is asked about by
    // the folder it really works in, and works there.
    let r = start_at(&mut c, "a2", &work, "agent", "teammate");
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(n.confirm.asked(), 2);
    let saved = n.shared.lock().agents.get("a2").unwrap().folder.clone();
    let real = fs::canonicalize(&elsewhere).unwrap();
    assert_eq!(Path::new(&saved), real);

    // A Concierge's start goes only where that Concierge works.
    let params = json!({"name": "h1", "project": "p1", "folder": work, "prompt": "help",
                        "autonomy": "intern"});
    let Value::Object(params) = params else {
        unreachable!()
    };
    let (state, why) = super::start_agent(&n.shared, "h1", &params, Some("a2"));
    assert_eq!(state, super::done::State::Failed);
    assert_eq!(why, agents::FOLDER_MOVED);
}

#[test]
fn another_folder_put_at_its_path_while_the_person_is_asked_starts_nothing_there() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let (work, moved) = (home.path().join("work"), home.path().join("moved"));
    fs::create_dir_all(&work).unwrap();
    let mut c = Client::connected(&n);
    let (at, away) = (work.clone(), moved);
    *n.confirm.during.lock().unwrap() = Some(Box::new(move || {
        fs::rename(&at, &away).unwrap();
        fs::create_dir(&at).unwrap();
    }));
    let r = start_at(&mut c, "a1", &work, "agent", "teammate");
    assert_eq!(r["error"], agents::FOLDER_MOVED, "{r}");
    assert!(agent_ids(&n).is_empty(), "{:?}", agent_ids(&n));
    // Nothing was confirmed, so the next start asks.
    let r = start_at(&mut c, "a2", &work, "agent", "teammate");
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(n.confirm.asked(), 2);
}

#[test]
fn a_stop_of_one_start_that_cant_be_saved_still_ends_it() {
    let d = tempfile::tempdir().unwrap();
    let mut s = Server::open(d.path(), None).unwrap();
    let p = json!({"name": "a1", "project": "p1", "folder": d.path(), "prompt": "work", "autonomy": "teammate"});
    let step = s.handle("a1", "agent.start", p.as_object().unwrap());
    assert!(matches!(step, Ok(Step::Run { .. })), "{step:?}");
    // A folder in its place: no request can be saved.
    let done = d.path().join("yoked/done.jsonl");
    fs::remove_file(&done).unwrap();
    fs::create_dir(&done).unwrap();
    let stop = json!({"agent": "a1"});
    let r = s.handle("s1", "agent.stop", stop.as_object().unwrap());
    assert!(r.is_err());
    assert!(s.start_cancelled("a1"));
    assert!(!s.start_stopped("a1"), "only that start was stopped");
}

#[test]
fn a_prompt_waits_for_its_answer_only_while_it_is_wanted() {
    use super::confirm::answer;
    let (tx, rx) = std::sync::mpsc::channel();
    let long = Duration::from_secs(50);
    let since = Instant::now();
    assert_eq!(answer(&rx, long, &|| false), None);
    assert!(since.elapsed() < Duration::from_secs(10));
    assert_eq!(answer(&rx, Duration::from_millis(120), &|| true), None);
    tx.send(true).unwrap();
    assert_eq!(answer(&rx, long, &|| true), Some(true));
}

#[test]
fn a_stop_ends_a_start_at_once_while_the_persons_prompt_is_still_open() {
    for (method, params, why) in [
        ("stop", json!({"agents_only": true}), super::ALL_STOPPED),
        ("agent.stop", json!({"agent": "a1"}), super::CANCELLED),
    ] {
        let home = tempfile::tempdir().unwrap();
        let n = agent_node(home.path());
        let _end = EndAgents(n.shared.clone());
        let work = home.path().join("work");
        fs::create_dir_all(&work).unwrap();
        n.confirm.leave_open(true);
        let mut starter = Client::connected(&n);
        let start = json!({"name": "a1", "project": "p1", "folder": &work, "prompt": "work",
                           "autonomy": "teammate"});
        starter.send(&Message::request("a1", "agent.start", start));
        wait_for("the prompt", &|| n.confirm.asked() == 1);

        let mut c = Client::connected(&n);
        let r = c.ask("s1", method, params);
        assert_eq!(body(&r)["ok"], true, "{method}: {r:?}");
        // The app sends no Resume until the start is answered, and nobody has answered the prompt.
        let r = starter.next(&|m| matches!(m, Message::Response { id, .. } if id == "a1"));
        assert_eq!(body(&r)["error"], why, "{method}: {r:?}");
        assert!(agent_ids(&n).is_empty(), "{method}: {:?}", agent_ids(&n));

        // Nothing was confirmed, so the next start asks.
        n.confirm.leave_open(false);
        c.ask("s2", "resume", json!({}));
        let r = start_at(&mut c, "a2", &work, "agent", "teammate");
        assert_eq!(r["ok"], true, "{method}: {r}");
        assert_eq!(n.confirm.asked(), 2, "{method}");
    }
}

#[test]
fn a_stop_while_the_runtime_is_checked_wins_even_once_resumed() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    // Its sign-in check waits for `go`.
    let go = home.path().join("go");
    let slow = FAKE_CLAUDE.replacen(
        "[ \"$1\" = auth ] && {",
        &format!(
            "[ \"$1\" = auth ] && {{ until [ -e '{}' ]; do sleep 0.05; done;",
            go.display()
        ),
        1,
    );
    assert_ne!(slow, FAKE_CLAUDE);
    fs::write(home.path().join("bin/claude"), slow).unwrap();
    let mut c = Client::connected(&n);
    let params = json!({"name": "a1", "project": "p1", "folder": &work, "prompt": "work", "autonomy": "teammate"});
    c.send(&Message::request("a1", "agent.start", params));
    let r = c.ask("s1", "stop", json!({"agents_only": true}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    c.ask("s2", "resume", json!({}));
    fs::write(&go, "").unwrap();
    let r = c.next(&|m| matches!(m, Message::Response { id, .. } if id == "a1"));
    assert_eq!(body(&r)["error"], super::ALL_STOPPED, "{r:?}");
    assert_eq!(n.confirm.asked(), 0, "the person was asked after a Stop");
    assert!(agent_ids(&n).is_empty(), "{:?}", agent_ids(&n));
}

#[test]
fn a_node_that_starts_again_has_no_level_confirmed() {
    let home = tempfile::tempdir().unwrap();
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    for id in ["a1", "a2"] {
        // A node opened anew on the same files, as after a restart.
        let n = agent_node(home.path());
        let _end = EndAgents(n.shared.clone());
        let mut c = Client::connected(&n);
        let r = start_at(&mut c, id, &work, "agent", "teammate");
        assert_eq!(r["ok"], true, "{id}: {r}");
        assert_eq!(n.confirm.asked(), 1, "{id}");
    }
}

#[test]
fn after_a_concierge_is_lowered_starting_one_higher_asks_again() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("c");
    fs::create_dir_all(&work).unwrap();
    let mut c = Client::connected(&n);
    let r = start_at(&mut c, "con", &work, "concierge", "senior");
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(n.confirm.asked(), 1);
    let down = json!({"agent": "con", "autonomy": "apprentice"});
    let r = c.ask("down", "agent.autonomy", down);
    assert_eq!(body(&r)["result"], "Apprentice", "{r:?}");
    let r = start_at(&mut c, "con2", &work, "concierge", "apprentice");
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(n.confirm.asked(), 1, "lowering asks nobody");
    let r = start_at(&mut c, "con3", &work, "concierge", "teammate");
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(n.confirm.asked(), 2);
}

#[test]
fn a_raise_confirmed_after_its_concierge_stopped_changes_nothing() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("c");
    fs::create_dir_all(&work).unwrap();
    let mut c = Client::connected(&n);
    let r = c.ask(
        "con",
        "agent.start",
        json!({"name": "concierge", "project": "p1", "folder": work, "prompt": "lead",
               "role": "concierge", "autonomy": "intern"}),
    );
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let agent = body(&r)["result"].as_str().unwrap().to_string();
    // The Concierge stops while the person's prompt is still open, and they then confirm.
    let (shared, gone) = (n.shared.clone(), agent.clone());
    *n.confirm.during.lock().unwrap() = Some(Box::new(move || {
        let _ = shared
            .lock()
            .agents
            .set(&gone, super::agents::Life::Stopped, None, None);
    }));
    let r = c.ask(
        "up",
        "agent.autonomy",
        json!({"agent": agent, "autonomy": "senior"}),
    );
    assert_eq!(body(&r)["error"], "concierge isn't running.", "{r:?}");
    assert_eq!(n.confirm.asked(), 1);
    let list = body(&c.ask("l", "agent.list", json!({})));
    assert_eq!(list["agents"][0]["autonomy"], "intern", "{list}");
}

#[test]
fn agents_path_takes_only_the_marked_line_of_a_chatty_login_shell() {
    let d = tempfile::tempdir().unwrap();
    // A login shell whose profile prints a banner before and a note after, as nvm or a motd does.
    let shell = d.path().join("zsh");
    fs::write(
        &shell,
        "#!/bin/sh\necho 'Welcome: nvm is out of date'\nPATH=/login/bin:/usr/bin\nexport PATH\nshift\neval \"$1\"\necho 'bye'\n",
    )
    .unwrap();
    fs::set_permissions(&shell, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let p = super::agents_path(shell.to_str().unwrap(), "/from-node", "/k");
    assert_eq!(p, "/login/bin:/usr/bin:/k");
}

#[test]
fn agents_path_drops_relative_entries() {
    assert_eq!(
        super::agents_path("/usr/bin/false", "/a:.:bin::./x:/b", "/k:tools"),
        "/a:/b:/k"
    );
}

#[test]
fn agents_shell_is_the_accounts_when_shell_is_unset() {
    assert_eq!(super::agents_shell(Some("/bin/bash".into())), "/bin/bash");
    // An account with no login shell in its password entry, as some CI users have, gets none.
    let account = crate::terminal::account_shell()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    assert_eq!(super::agents_shell(None), account);
    assert_eq!(super::agents_shell(Some(String::new())), account);
}

/// A process leading its own session, not this test's child (as an agent from before a restart
/// isn't the restarted node's), running `script` in `home`; saved in `agents.json` as running
/// agent a1.
fn survivor(home: &Path, script: &str) -> i32 {
    fs::write(home.join("survivor.sh"), script).unwrap();
    let out = std::process::Command::new("sh")
        .current_dir(home)
        .args([
            "-c",
            "perl -MPOSIX -e 'POSIX::setsid(); exec \"sh\", \"survivor.sh\"' >/dev/null 2>&1 </dev/null & echo $!",
        ])
        .output()
        .unwrap();
    let pid: i32 = String::from_utf8_lossy(&out.stdout).trim().parse().unwrap();
    let until = Instant::now() + Duration::from_secs(5);
    while unsafe { libc::getsid(pid) } != pid {
        assert!(Instant::now() < until, "never led its own session");
        std::thread::sleep(Duration::from_millis(10));
    }
    let dir = home.join("yoked/agents");
    fs::create_dir_all(&dir).unwrap();
    let started = super::tree::started(pid).unwrap();
    let saved = json!({"a1": {"id": "a1", "name": "a1", "project": "p1", "folder": "/", "runtime": "claude",
        "life": "running", "pid": pid, "started": started, "at": 1}});
    fs::write(dir.join("agents.json"), saved.to_string()).unwrap();
    pid
}

#[test]
fn an_agent_saved_under_an_earlier_boot_is_ended_and_its_stop_ends_nothing() {
    use super::agents::{self, Agents, Life, Outcome};
    assert!(
        super::tree::boot_id().is_some(),
        "this machine's boot id can't be read"
    );
    let home = tempfile::tempdir().unwrap();
    // After a reboot, a new session that got the agent's pid, whose leader is still there.
    let pid = survivor(home.path(), "sleep 60\n");
    let file = home.path().join("yoked/agents/agents.json");
    let mut saved: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    saved["a1"]["boot"] = json!("an-earlier-boot");
    fs::write(&file, saved.to_string()).unwrap();
    let after = Agents::open(&home.path().join("yoked")).unwrap();
    assert_eq!(after.list()[0].life, Life::Exited);
    assert!(after.running().is_empty());
    let (outcome, ended) = agents::stop(after.get("a1"), Duration::from_millis(500)).unwrap();
    assert_eq!((outcome, ended), (Outcome::AlreadyFinished, true));
    let alive = super::tree::running(pid);
    unsafe { libc::kill(-pid, libc::SIGKILL) };
    assert!(alive, "Stop ended a session from another boot");
}

#[test]
fn an_agent_from_before_a_restart_is_running_until_it_ends() {
    use super::agents::{self, Agents, Life, Outcome};
    let home = tempfile::tempdir().unwrap();
    let pid = survivor(home.path(), "sleep 60\n");
    let after = Agents::open(&home.path().join("yoked")).unwrap();
    assert_eq!(after.list()[0].life, Life::Running);
    assert_eq!(after.running().len(), 1);
    let (outcome, ended) = agents::stop(after.get("a1"), Duration::from_millis(500)).unwrap();
    assert_eq!((outcome, ended), (Outcome::Cancelled, true));
    assert!(!super::tree::running(pid));
    // Nothing in its session runs now, so it's listed as ended.
    assert_eq!(after.list()[0].life, Life::Exited);
    assert!(after.running().is_empty());
}

#[test]
fn a_stop_that_cant_list_the_macs_processes_fails_and_ends_nothing() {
    use super::agents::{self, Agents, Life, Outcome};
    let home = tempfile::tempdir().unwrap();
    let pid = survivor(home.path(), "sleep 60\n");
    let after = Agents::open(&home.path().join("yoked")).unwrap();
    assert_eq!(after.list()[0].life, Life::Running);
    let grace = Duration::from_millis(500);
    let refused = agents::stop_listing(after.get("a1"), grace, unlisted).unwrap_err();
    assert_eq!(
        refused,
        "Stop ended nothing: this Mac's processes couldn't be listed, so the node can't tell what of the agent runs. Try Stop again."
    );
    assert!(
        super::tree::running(pid),
        "a Stop with no listing ended the agent"
    );
    // Once the processes can be listed, the same Stop ends it.
    let (outcome, ended) = agents::stop(after.get("a1"), grace).unwrap();
    assert_eq!((outcome, ended), (Outcome::Cancelled, true));
    assert!(!super::tree::running(pid));
}

#[test]
fn stop_ends_what_escaped_an_agent_saved_before_tags_had_a_token() {
    use super::agents::{self, Agents};
    use std::os::unix::process::CommandExt;
    let home = tempfile::tempdir().unwrap();
    let pid = survivor(home.path(), "sleep 60\n");
    // An id of its own: an untagged agent's processes are matched by its bare id, so a
    // parallel test's `a1` would take this one's process for its own.
    let id = &super::tree::own_id("t-untagged-escape");
    let file = home.path().join("yoked/agents/agents.json");
    let mut saved: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
    let mut a = saved["a1"].take();
    a["id"] = json!(id);
    saved = json!({ id: a });
    fs::write(&file, saved.to_string()).unwrap();
    // Started with the bare id, as every spawn was, in a session of its own outside the tree.
    let mut cmd = std::process::Command::new(own_sleep(home.path()));
    cmd.arg("60").env(super::tree::AGENT_VAR, id);
    // SAFETY: setsid is async-signal-safe, the only call between fork and exec.
    unsafe {
        cmd.pre_exec(|| match libc::setsid() {
            -1 => Err(std::io::Error::last_os_error()),
            _ => Ok(()),
        })
    };
    let mut escaped = cmd.spawn().unwrap();
    let guard = Kill(escaped.id() as i32);
    let after = Agents::open(&home.path().join("yoked")).unwrap();
    assert_eq!(after.get(id).unwrap().tag, None);
    let (_, ended) = agents::stop(after.get(id), Duration::from_millis(500)).unwrap();
    let survived = escaped.try_wait().unwrap().is_none();
    let _ = escaped.kill();
    let _ = escaped.wait();
    // Reaped: its pid may belong to someone else now.
    std::mem::forget(guard);
    super::tree::end(pid, None, Duration::ZERO);
    assert!(ended);
    assert!(!survived, "what escaped an untagged agent outlived Stop");
}

#[test]
fn a_pid_given_since_to_a_new_session_isnt_the_agent_from_before_a_restart() {
    use super::agents::{self, Agents, Life, Outcome};
    let home = tempfile::tempdir().unwrap();
    // The saved agent's process started earlier than the one that leads its pid's session now.
    let pid = survivor(home.path(), "sleep 60\n");
    let file = home.path().join("yoked/agents/agents.json");
    let mut saved: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
    let earlier = saved["a1"]["started"].as_u64().unwrap() - 1;
    saved["a1"]["started"] = json!(earlier);
    fs::write(&file, saved.to_string()).unwrap();

    let after = Agents::open(&home.path().join("yoked")).unwrap();
    assert_eq!(after.list()[0].life, Life::Exited);
    assert!(after.running().is_empty());
    let (outcome, ended) = agents::stop(after.get("a1"), Duration::from_millis(500)).unwrap();
    let alive = super::tree::running(pid);
    super::tree::end(pid, None, Duration::ZERO);
    assert_eq!((outcome, ended), (Outcome::AlreadyFinished, true));
    assert!(alive, "Stop ended a process that wasn't the agent's");
}

#[test]
fn stop_ends_what_was_started_for_an_agent_but_not_the_process_given_its_pid_since() {
    use super::agents::{self, Agents, Life};
    use std::os::unix::process::CommandExt;
    let home = tempfile::tempdir().unwrap();
    let pid = survivor(home.path(), "sleep 60\n");
    let file = home.path().join("yoked/agents/agents.json");
    let mut saved: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
    let id = &super::tree::own_id("t-pid-given-since");
    let mut a = saved["a1"].take();
    a["started"] = json!(a["started"].as_u64().unwrap() - 1);
    a["id"] = json!(id);
    saved = json!({ id: a });
    fs::write(&file, saved.to_string()).unwrap();
    // Something the agent started that left its session, as a double-forked process does.
    let mut cmd = std::process::Command::new(own_sleep(home.path()));
    cmd.arg("60").env(super::tree::AGENT_VAR, id);
    // SAFETY: setsid is async-signal-safe.
    unsafe {
        cmd.pre_exec(|| match libc::setsid() {
            -1 => Err(std::io::Error::last_os_error()),
            _ => Ok(()),
        })
    };
    let mut tagged = cmd.spawn().unwrap();
    let theirs = tagged.id() as i32;
    let until = Instant::now() + Duration::from_secs(10);
    while super::tree::tag_of(theirs).is_none() {
        assert!(
            Instant::now() < until,
            "the tagged sleep never showed its YOKE_AGENT"
        );
        std::thread::sleep(Duration::from_millis(20));
    }

    let after = Agents::open(&home.path().join("yoked")).unwrap();
    assert_eq!(after.list()[0].life, Life::Running);
    let (_, ended) = agents::stop(after.get(id), Duration::from_millis(500)).unwrap();
    let (other, started_for_it) = (super::tree::running(pid), super::tree::running(theirs));
    super::tree::end(pid, None, Duration::ZERO);
    let _ = tagged.kill();
    let _ = tagged.wait();
    assert!(ended);
    assert!(!started_for_it, "Stop left a process started for the agent");
    assert!(other, "Stop ended the process that has the agent's old pid");
}

/// An agent saved as `unconfirmed` (the node stopped while it was starting), with `tag` saved
/// and no pid, in `home`'s roster.
fn unconfirmed(home: &Path, id: &str, tag: Option<&str>) {
    let dir = home.join("yoked/agents");
    fs::create_dir_all(&dir).unwrap();
    let mut a = json!({"id": id, "name": id, "project": "p1", "folder": "/", "runtime": "claude",
        "life": "unconfirmed", "at": 1});
    if let Some(tag) = tag {
        a["tag"] = json!(tag);
    }
    fs::write(dir.join("agents.json"), json!({ id: a }).to_string()).unwrap();
}

/// A process started with `tag` as its `YOKE_AGENT`, leading a session of its own, as an agent's
/// spawn does.
fn tagged_sleep(home: &Path, tag: &str) -> std::process::Child {
    use std::os::unix::process::CommandExt;
    let mut cmd = std::process::Command::new(own_sleep(home));
    cmd.arg("60").env(super::tree::AGENT_VAR, tag);
    // SAFETY: setsid is async-signal-safe, the only call between fork and exec.
    unsafe {
        cmd.pre_exec(|| match libc::setsid() {
            -1 => Err(std::io::Error::last_os_error()),
            _ => Ok(()),
        })
    };
    let child = cmd.spawn().unwrap();
    // spawn returns once the child is forked; its tag can be read only once it has exec'd.
    let pid = child.id() as i32;
    let until = Instant::now() + Duration::from_secs(10);
    while super::tree::tag_of(pid).as_deref() != Some(tag) {
        assert!(Instant::now() < until, "{tag} never showed on its process");
        std::thread::sleep(Duration::from_millis(10));
    }
    child
}

#[test]
fn stop_ends_what_an_agent_that_may_not_have_started_left_running() {
    use super::agents::{self, Agents, Life, Outcome};
    let home = tempfile::tempdir().unwrap();
    let id = "t-unconfirmed-ran";
    // Of this test run alone, so another checkout's run of it can't end this one's processes.
    let tag = &format!("{id}.{}", std::process::id());
    unconfirmed(home.path(), id, Some(tag));
    let mut spawned = tagged_sleep(home.path(), tag);
    let guard = Kill(spawned.id() as i32);
    let after = Agents::open(&home.path().join("yoked")).unwrap();
    assert_eq!(after.get(id).unwrap().life, Life::Unconfirmed);
    let (outcome, ended) = agents::stop(after.get(id), Duration::from_millis(500)).unwrap();
    let survived = spawned.try_wait().unwrap().is_none();
    let _ = spawned.kill();
    let _ = spawned.wait();
    // Reaped: its pid may belong to someone else now.
    std::mem::forget(guard);
    assert_eq!((outcome, ended), (Outcome::Cancelled, true));
    assert!(
        !survived,
        "what an unconfirmed agent's spawn started outlived Stop"
    );
}

#[test]
fn stop_of_an_agent_that_may_not_have_started_ends_its_whole_session() {
    use super::agents::Outcome;
    ends_a_tagged_session("t-unconfirmed-session", None, Outcome::Cancelled);
}

#[test]
fn stop_of_an_agent_that_ended_ends_the_whole_session_it_left_elsewhere() {
    use super::agents::Outcome;
    // No process has this pid: past the most macOS and Linux give out.
    ends_a_tagged_session(
        "t-exited-session",
        Some(99_999_999),
        Outcome::AlreadyFinished,
    );
}

/// Stop the agent `id`, saved as unconfirmed or, with a `pid`, as exited, while a session of
/// its own that isn't `pid`'s runs with its tag, and check that all of that session ends.
fn ends_a_tagged_session(id: &str, pid: Option<i32>, expected: super::agents::Outcome) {
    use super::agents::{self, Agents};
    use std::os::unix::process::CommandExt;
    let home = tempfile::tempdir().unwrap();
    let tag = &format!("{id}.{}", std::process::id());
    unconfirmed(home.path(), id, Some(tag));
    if let Some(pid) = pid {
        let roster = home.path().join("yoked/agents/agents.json");
        let mut saved: Value = serde_json::from_str(&fs::read_to_string(&roster).unwrap()).unwrap();
        saved[id]["life"] = json!("exited");
        saved[id]["pid"] = json!(pid);
        fs::write(&roster, saved.to_string()).unwrap();
    }
    let shell = own_copy(home.path(), "/bin/bash", "own-bash");
    let sleep = own_sleep(home.path());
    // The agent leads its session; one process it started is tagged, and one, like an Apple
    // program whose environment can't be read, carries no tag and was left by the subshell that
    // started it: no longer the agent's descendant, but still in its session.
    let script = format!(
        "(env -u {var} {sleep} 60 & echo $! > untagged.pid); {sleep} 60 & echo $! > tagged.pid; \
         perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' {sleep} 60 & echo $! > apart.pid; wait",
        var = super::tree::AGENT_VAR,
        sleep = sleep.display()
    );
    let mut cmd = std::process::Command::new(&shell);
    cmd.args(["-c", &script])
        .current_dir(home.path())
        .env(super::tree::AGENT_VAR, tag);
    // SAFETY: setsid is async-signal-safe, the only call between fork and exec.
    unsafe {
        cmd.pre_exec(|| match libc::setsid() {
            -1 => Err(std::io::Error::last_os_error()),
            _ => Ok(()),
        })
    };
    let mut leader = cmd.spawn().unwrap();
    let guard = Kill(-(leader.id() as i32));
    let untagged = pid_in(&home.path().join("untagged.pid"));
    pid_in(&home.path().join("tagged.pid"));
    // One it started, tagged too, leads a session of its own: newer, so it is listed first.
    let apart = pid_in(&home.path().join("apart.pid"));
    let _apart = Kill(apart);
    let ready = Instant::now() + Duration::from_secs(10);
    // SAFETY: getsid only reads a process's session id.
    while unsafe { libc::getsid(apart) } != apart || super::tree::tag_of(apart).is_none() {
        assert!(Instant::now() < ready, "it never led its own session");
        std::thread::sleep(Duration::from_millis(10));
    }
    // Only once the subshell has exited is the untagged one outside the agent's descendants, and
    // only once it has exec'd is its environment its own.
    let until = Instant::now() + Duration::from_secs(10);
    while super::tree::listed()
        .unwrap_or_default()
        .iter()
        .find(|p| p.pid == untagged)
        .is_none_or(|p| p.ppid != 1 || p.tag().is_some())
    {
        assert!(Instant::now() < until, "the subshell never left its child");
        std::thread::sleep(Duration::from_millis(10));
    }
    let after = Agents::open(&home.path().join("yoked")).unwrap();
    let (outcome, ended) = agents::stop(after.get(id), Duration::from_millis(500)).unwrap();
    let survived = super::tree::running(untagged);
    let _ = leader.wait();
    drop(guard);
    if survived {
        unsafe { libc::kill(untagged, libc::SIGKILL) };
    }
    assert_eq!((outcome, ended), (expected, true));
    assert!(
        !survived,
        "Stop left an untagged process in the agent's session"
    );
}

#[test]
fn a_stop_whose_second_listing_fails_never_says_nothing_is_left() {
    use super::agents::{self, Agents, Outcome};
    let home = tempfile::tempdir().unwrap();
    let id = "t-unconfirmed-relisted";
    let tag = &format!("{id}.{}", std::process::id());
    unconfirmed(home.path(), id, Some(tag));
    let mut spawned = tagged_sleep(home.path(), tag);
    let after = Agents::open(&home.path().join("yoked")).unwrap();
    let mut listings = 0;
    let got = agents::stop_listing(after.get(id), Duration::from_millis(500), || {
        listings += 1;
        (listings == 1).then(super::tree::snapshot)
    });
    let _ = spawned.kill();
    let _ = spawned.wait();
    assert_eq!(got, Ok((Outcome::Cancelled, false)));
    assert_eq!(listings, 2);
}

/// Each agent's life as the node lists it now.
fn life_of(c: &mut Client, id: &str) -> Value {
    let list = c.ask("life", "agent.list", json!({}));
    let agents = body(&list)["agents"].as_array().unwrap().clone();
    agents.into_iter().find(|a| a["id"] == id).unwrap()["life"].clone()
}

#[test]
fn global_stop_ends_what_an_agent_that_may_not_have_started_left_running() {
    let home = tempfile::tempdir().unwrap();
    let id = "t-unconfirmed-global";
    let tag = &format!("{id}.{}", std::process::id());
    unconfirmed(home.path(), id, Some(tag));
    let mut spawned = tagged_sleep(home.path(), tag);
    let n = node(home.path(), Arc::default(), Timing::default());
    let mut c = Client::connected(&n);
    assert_eq!(life_of(&mut c, id), "unconfirmed");
    let r = c.ask("x1", "stop", json!({"agents_only": true}));
    let survived = spawned.try_wait().unwrap().is_none();
    let _ = spawned.kill();
    let _ = spawned.wait();
    assert!(!survived, "survived global Stop, which answered {r:?}");
    assert_eq!(body(&r)["result"], "Stopped 1 agents.", "{r:?}");
    // Stop recorded the session it found, so one it couldn't end would be found again.
    let saved = n.shared.lock().agents.get(id).unwrap().pid;
    assert_eq!(saved, Some(spawned.id() as i32));
    assert_eq!(life_of(&mut c, id), "stopped");
}

#[test]
fn a_failed_stop_of_an_agent_that_may_not_have_started_is_logged_and_keeps_its_row() {
    use super::agents::{Life, Outcome};
    let home = tempfile::tempdir().unwrap();
    unconfirmed(home.path(), "t-left", Some("t-left.t1"));
    let n = node(home.path(), Arc::default(), Timing::default());
    let a = n.shared.lock().agents.get("t-left").cloned().unwrap();
    // The node can go on trying every second: a second failure says no more.
    for _ in 0..2 {
        super::record_stop(&n.shared, &a, Outcome::Cancelled, false);
    }
    let s = n.shared.lock();
    assert_eq!(s.agents.get("t-left").unwrap().life, Life::Unconfirmed);
    let log = s.events_after(0).unwrap();
    let kinds: Vec<_> = log.iter().map(|m| body(m)["kind"].clone()).collect();
    assert_eq!(kinds, ["agent.not_stopped"]);
}

#[test]
fn global_stop_counts_no_agent_it_found_nothing_of() {
    let home = tempfile::tempdir().unwrap();
    unconfirmed(home.path(), "t-none-global", Some("t-none-global.t1"));
    let n = node(home.path(), Arc::default(), Timing::default());
    let mut c = Client::connected(&n);
    let r = c.ask("x1", "stop", json!({"agents_only": true}));
    assert_eq!(body(&r)["result"], "Stopped 0 agents.", "{r:?}");
    assert_eq!(life_of(&mut c, "t-none-global"), "stopped");
}

#[test]
fn an_agent_a_stop_left_running_keeps_its_stop_until_nothing_is_left() {
    use super::agents::{Life, Outcome};
    // It ran: its own process's end is recorded, and something in its session outlived the Stop.
    let home = tempfile::tempdir().unwrap();
    let pid = survivor(home.path(), "sleep 60 & echo $! > child.pid; wait\n");
    pid_in(&home.path().join("child.pid"));
    let guard = Kill(-pid);
    let n = node(home.path(), Arc::default(), Timing::default());
    let mut c = Client::connected(&n);
    let a = n.shared.lock().agents.get("a1").cloned().unwrap();
    let set = |life| n.shared.lock().agents.set("a1", life, None, None).unwrap();
    set(Life::Exited);
    super::record_stop(&n.shared, &a, Outcome::Cancelled, false);
    assert_eq!(
        life_of(&mut c, "a1"),
        "running",
        "its row must keep its Stop"
    );
    // Its own process has ended; the next Stop finds what is left and says it stopped it.
    // SAFETY: kill only sends a signal, to a process the test started.
    unsafe { libc::kill(pid, libc::SIGKILL) };
    let until = Instant::now() + Duration::from_secs(10);
    while super::tree::running(pid) {
        assert!(Instant::now() < until, "the leader never ended");
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(life_of(&mut c, "a1"), "running", "its session still runs");
    let r = c.ask("s1", "agent.stop", json!({"agent": "a1"}));
    drop(guard);
    assert_eq!(body(&r)["result"], "cancelled", "{r:?}");
    let saved = || n.shared.lock().agents.get("a1").unwrap().life.clone();
    assert_eq!(saved(), Life::Stopped);
    // An earlier Stop that failed and answers only now changes nothing.
    super::record_stop(&n.shared, &a, Outcome::Cancelled, false);
    assert_eq!(saved(), Life::Stopped);
    // One saved as running of which nothing is left had ended by itself, and the code it ended
    // with is kept.
    let code = Some(3);
    n.shared
        .lock()
        .agents
        .set("a1", Life::Running, None, code)
        .unwrap();
    let r = c.ask("s2", "agent.stop", json!({"agent": "a1"}));
    assert_eq!(body(&r)["result"], "already_finished", "{r:?}");
    assert_eq!(saved(), Life::Exited);
    assert_eq!(n.shared.lock().agents.get("a1").unwrap().code, code);
}

#[test]
fn an_agent_a_stop_left_suspended_says_so_until_a_stop_ends_all_of_it() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let mut c = Client::connected(&n);
    start(&mut c, "a1", &work);
    let [root, left, apart] = ["root.pid", "bg.pid", "setsid.pid"].map(|f| pid_in(&work.join(f)));
    let _guards = [Kill(left), Kill(apart)];
    let logged = |kind: &str| {
        let log = n.shared.lock().events_after(0).unwrap();
        log.iter().filter(|m| body(m)["kind"] == kind).count()
    };
    // The Stop finds the agent, then can't list what it started. A second one says no more.
    let only_this = || Some(vec![super::tree::info(std::process::id() as i32)?]);
    n.shared.lock().agents.set_listing(only_this);
    super::tree::with_listing(unlisted, || {
        for _ in 0..2 {
            let (state, why) = super::stop_agent(&n.shared, "a1");
            assert_eq!(state, super::State::Failed);
            assert_eq!(why, super::contract::STILL_RUNNING);
        }
    });
    n.shared.lock().agents.set_listing(super::tree::listed);
    let mut row = || body(&c.ask("l", "agent.list", json!({})))["agents"][0].clone();
    let said = |a: &Value| (a["life"].clone(), a["unstopped"].clone());
    // An older node or app reads `running` and skips the rest.
    assert_eq!(said(&row()), (json!("running"), json!(true)));
    assert_eq!(logged("agent.not_stopped"), 1);
    // Its own process is killed from outside Yoke: what it started is still there to stop.
    drop(Kill(root));
    wait_for("its exit", &|| logged("agent.exited") == 1);
    assert_eq!(said(&row()), (json!("running"), json!(true)));
    let r = Client::connected(&n).ask("s1", "stop", json!({"agents_only": true}));
    assert_eq!(body(&r)["result"], "Stopped 1 agents.", "{r:?}");
    assert!(!super::tree::running(left), "global Stop skipped it");
    assert_eq!(said(&row()), (json!("stopped"), Value::Null));
}

#[test]
fn an_agent_whose_exit_was_saved_before_its_stop_read_it_keeps_its_stop_while_something_runs() {
    use super::agents::{Life, Outcome};
    // Global Stop listed it running; its own process's end was saved before its Stop read the
    // row, so that Stop saw it exited, found what it left and couldn't end it.
    let home = tempfile::tempdir().unwrap();
    let pid = survivor(home.path(), "sleep 60 & echo $! > child.pid; wait\n");
    pid_in(&home.path().join("child.pid"));
    let _guard = Kill(-pid);
    let n = node(home.path(), Arc::default(), Timing::default());
    let mut c = Client::connected(&n);
    n.shared
        .lock()
        .agents
        .set("a1", Life::Exited, None, Some(0))
        .unwrap();
    let a = n.shared.lock().agents.get("a1").cloned().unwrap();
    super::record_stop(&n.shared, &a, Outcome::AlreadyFinished, false);
    assert_eq!(
        life_of(&mut c, "a1"),
        "running",
        "its row must keep its Stop"
    );
    let listed = n.shared.lock().agents.running_listed().unwrap();
    assert_eq!(
        listed.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(),
        ["a1"],
        "the next global Stop must find it"
    );
    assert_eq!(n.shared.lock().agents.get("a1").unwrap().code, Some(0));
}

#[test]
fn an_agent_found_to_have_started_is_known_by_its_session_from_then_on() {
    use std::os::unix::process::CommandExt;
    let home = tempfile::tempdir().unwrap();
    let id = "t-unconfirmed-found";
    let tag = &format!("{id}.{}", std::process::id());
    unconfirmed(home.path(), id, Some(tag));
    let shell = own_copy(home.path(), "/bin/bash", "own-bash");
    let script = format!(
        "env -u {} {} 60 & echo $! > untagged.pid; wait",
        super::tree::AGENT_VAR,
        own_sleep(home.path()).display()
    );
    let mut cmd = std::process::Command::new(&shell);
    cmd.args(["-c", &script])
        .current_dir(home.path())
        .env(super::tree::AGENT_VAR, tag);
    // SAFETY: setsid is async-signal-safe, the only call between fork and exec.
    unsafe {
        cmd.pre_exec(|| match libc::setsid() {
            -1 => Err(std::io::Error::last_os_error()),
            _ => Ok(()),
        })
    };
    let mut leader = cmd.spawn().unwrap();
    let guard = Kill(-(leader.id() as i32));
    let untagged = pid_in(&home.path().join("untagged.pid"));
    let until = Instant::now() + Duration::from_secs(10);
    while super::tree::tag_of(untagged).is_some() {
        assert!(Instant::now() < until, "it never dropped its tag");
        std::thread::sleep(Duration::from_millis(10));
    }
    let n = node(home.path(), Arc::default(), Timing::default());
    let mut c = Client::connected(&n);
    let a = n.shared.lock().agents.get(id).cloned().unwrap();
    super::confirmed(&n.shared, a);
    // As after a Stop that ended only the leader: nothing left carries the tag.
    leader.kill().unwrap();
    leader.wait().unwrap();
    assert_eq!(life_of(&mut c, id), "running", "its session still runs");
    let r = c.ask("x1", "stop", json!({"agents_only": true}));
    let survived = super::tree::running(untagged);
    drop(guard);
    assert!(!survived, "Stop lost what was left, and answered {r:?}");
    assert_eq!(life_of(&mut c, id), "stopped");
}

#[test]
fn the_first_started_leader_with_its_tag_is_the_agent() {
    use super::{agents, tree::Proc};
    let home = tempfile::tempdir().unwrap();
    let id = "t-unconfirmed-first";
    let tag = Some("t-unconfirmed-first.1");
    unconfirmed(home.path(), id, tag);
    let n = node(home.path(), Arc::default(), Timing::default());
    let a = n.shared.lock().agents.get(id).cloned().unwrap();
    // No process has pids this high. Listed newest first, as macOS does.
    let p = |i, sid, start, tag| Proc::tagged(99_999_900 + i, 1, 99_999_900 + sid, start, tag);
    let child = p(1, 2, 5, tag);
    let apart = p(4, 4, 40, tag);
    let agent = p(3, 3, 30, tag);
    let other = p(5, 5, 1, Some("someone-else.1"));
    let procs = [child.clone(), apart, agent.clone(), other.clone()];
    assert_eq!(agents::leader_of(&a, &procs), Some(&agent));
    assert_eq!(agents::leader_of(&a, &[child, other]), None);
}

#[test]
fn a_stop_goes_by_what_another_stop_recorded_meanwhile() {
    use super::agents::Life;
    let home = tempfile::tempdir().unwrap();
    let id = "t-unconfirmed-meanwhile";
    let tag = format!("{id}.{}", std::process::id());
    unconfirmed(home.path(), id, Some(&tag));
    let n = node(home.path(), Arc::default(), Timing::default());
    let read = n.shared.lock().agents.get(id).cloned().unwrap();
    assert_eq!(read.life, Life::Unconfirmed);
    // The other Stop found its leader and ended it. This one either lists nothing with the tag any
    // more, or listed something else with it first: what the other recorded stands.
    let leader = |pid| super::tree::Proc::tagged(pid, 1, pid, 7, Some(&tag));
    n.shared
        .lock()
        .agents
        .found(id, &leader(99_999_999))
        .unwrap();
    for procs in [vec![], vec![leader(99_999_998)]] {
        let now = super::confirmed_by(&n.shared, read.clone(), &procs);
        assert_eq!((now.life, now.pid), (Life::Running, Some(99_999_999)));
    }
}

#[test]
fn global_stop_names_the_agents_it_didnt_end() {
    let said =
        |stopped, left: &[&str]| super::stopped_text("Suspended 1 kitchens.".into(), stopped, left);
    assert_eq!(
        said(2, &[]),
        (true, "Suspended 1 kitchens. Stopped 2 agents.".into())
    );
    assert_eq!(
        said(1, &["Atlas", "Birch"]),
        (
            false,
            "Suspended 1 kitchens. May still be running: Atlas, Birch.".into()
        )
    );
    assert_eq!(
        super::stopped_text(String::new(), 0, &["Cedar"]),
        (false, "May still be running: Cedar.".into())
    );
}

#[test]
fn stop_of_an_agent_that_may_not_have_started_ends_nothing_when_processes_cant_be_listed() {
    use super::agents::{self, Agents, UNLISTED};
    let home = tempfile::tempdir().unwrap();
    let id = "t-unconfirmed-unlisted";
    let tag = &format!("{id}.{}", std::process::id());
    unconfirmed(home.path(), id, Some(tag));
    let after = Agents::open(&home.path().join("yoked")).unwrap();
    // Nothing would seem to carry its tag, and the node would record it as stopped while it runs.
    let refused =
        agents::stop_listing(after.get(id), Duration::from_millis(500), unlisted).unwrap_err();
    assert_eq!(refused, UNLISTED);
}

#[test]
fn stop_of_an_agent_that_may_not_have_started_ends_nothing_else() {
    use super::agents::{self, Agents, Outcome};
    let home = tempfile::tempdir().unwrap();
    // Nothing carries its tag: it never spawned, or what it spawned has ended.
    unconfirmed(
        home.path(),
        "t-unconfirmed-none",
        Some("t-unconfirmed-none.t1"),
    );
    let after = Agents::open(&home.path().join("yoked")).unwrap();
    let outcome =
        agents::stop(after.get("t-unconfirmed-none"), Duration::from_millis(500)).unwrap();
    assert_eq!(outcome, (Outcome::AlreadyFinished, true));
    // Saved before each spawn had a tag of its own: its bare id could be another agent's, here or
    // on another node, so a process carrying it is left alone.
    let id = "t-unconfirmed-untagged";
    unconfirmed(home.path(), id, None);
    let mut other = tagged_sleep(home.path(), id);
    let guard = Kill(other.id() as i32);
    let after = Agents::open(&home.path().join("yoked")).unwrap();
    let outcome = agents::stop(after.get(id), Duration::from_millis(500)).unwrap();
    let alive = other.try_wait().unwrap().is_none();
    drop(guard);
    let _ = other.wait();
    assert_eq!(outcome, (Outcome::Unconfirmed, true));
    assert!(
        alive,
        "Stop ended a process by a bare id another agent may share"
    );
}

#[test]
fn an_agent_from_an_earlier_boot_is_still_told_and_stopped_by_its_tag() {
    use super::agents::{self, Agents, Life};
    use std::os::unix::process::CommandExt;
    assert!(
        super::tree::boot_id().is_some(),
        "this machine's boot id can't be read"
    );
    let home = tempfile::tempdir().unwrap();
    // The pid and its start match: only the boot says the session isn't the agent's.
    let pid = survivor(home.path(), "sleep 60\n");
    let file = home.path().join("yoked/agents/agents.json");
    let mut saved: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
    let mut a = saved["a1"].take();
    a["boot"] = json!("an-earlier-boot");
    let id = &super::tree::own_id("t-earlier-boot-tagged");
    // A tag of its own spawn, not the bare id.
    let tag = &format!("{id}.t2");
    a["id"] = json!(id);
    a["tag"] = json!(tag);
    saved = json!({ id: a });
    fs::write(&file, saved.to_string()).unwrap();
    // Something that left its session, started with `tag`. Both run one copy: copying and signing
    // it again over a running one makes the kernel kill that one (SIGKILL, code signature invalid).
    let sleep = own_sleep(home.path());
    let spawn_tagged = |tag: &str| {
        let mut cmd = std::process::Command::new(&sleep);
        cmd.arg("60").env(super::tree::AGENT_VAR, tag);
        // SAFETY: setsid is async-signal-safe.
        unsafe {
            cmd.pre_exec(|| match libc::setsid() {
                -1 => Err(std::io::Error::last_os_error()),
                _ => Ok(()),
            })
        };
        let child = cmd.spawn().unwrap();
        let p = child.id() as i32;
        let until = Instant::now() + Duration::from_secs(10);
        while super::tree::tag_of(p).is_none() {
            assert!(
                Instant::now() < until,
                "the tagged sleep never showed its YOKE_AGENT"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        (child, p)
    };
    // Another spawn of an agent with the same id, here or on another node.
    let (mut bare, bare_pid) = spawn_tagged(id);
    let (mut tagged, theirs) = spawn_tagged(tag);

    let after = Agents::open(&home.path().join("yoked")).unwrap();
    let life = after.list()[0].life.clone();
    let (_, ended) = agents::stop(after.get(id), Duration::from_millis(500)).unwrap();
    let (other, started_for_it, bare_left) = (
        super::tree::running(pid),
        super::tree::running(theirs),
        super::tree::running(bare_pid),
    );
    super::tree::end(pid, None, Duration::ZERO);
    for c in [&mut tagged, &mut bare] {
        let _ = c.kill();
        let _ = c.wait();
    }
    assert_eq!(life, Life::Running, "a tagged process still counts");
    assert!(ended);
    assert!(!started_for_it, "Stop left a process started for the agent");
    assert!(bare_left, "Stop ended a process with only the bare id");
    assert!(other, "Stop ended a session from another boot");
}

#[test]
fn an_agent_stopped_while_it_starts_is_ended_once_spawned() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    // Its start writes its settings here before spawning it: a pipe holds it there until read.
    let held = n.dir.join("agents/a1");
    fs::create_dir_all(&held).unwrap();
    let fifo = std::ffi::CString::new(held.join("settings.json").to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    let mut starter = Client::connected(&n);
    let w = work.clone();
    // one-shot: a test's start, joined below.
    let started = std::thread::spawn(move || start(&mut starter, "a1", &w));
    let mut c = Client::connected(&n);
    let until = Instant::now() + Duration::from_secs(10);
    while body(&c.ask("l", "agent.list", json!({})))["agents"][0]["life"] != "starting" {
        assert!(Instant::now() < until, "never starting");
        std::thread::sleep(Duration::from_millis(20));
    }
    let r = c.ask("s1", "agent.stop", json!({"agent": "a1"}));
    assert_eq!(body(&r)["result"], "cancelled", "{r:?}");
    drop(fs::read(held.join("settings.json")).unwrap());
    let r = started.join().unwrap();
    assert_eq!(body(&r)["error"], super::CANCELLED, "{r:?}");
    let root = n
        .shared
        .lock()
        .agents
        .get("a1")
        .and_then(|a| a.pid)
        .unwrap();
    assert!(!super::tree::running(root));
    let list = c.ask("l2", "agent.list", json!({}));
    assert_eq!(body(&list)["agents"][0]["life"], "stopped");
}

/// Start `a1` in `work` and stop it while it starts, when this Mac's processes can't be listed: its
/// own process, once everything FAKE_CLAUDE starts first has started.
fn stopped_unlisted_while_starting(n: &Node, work: &Path) -> i32 {
    fs::create_dir_all(work).unwrap();
    // Its start writes its settings here before spawning it: a pipe holds it there until read.
    let held = n.dir.join("agents/a1");
    fs::create_dir_all(&held).unwrap();
    let fifo = std::ffi::CString::new(held.join("settings.json").to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    let mut starter = Client::connected(n);
    let w = work.to_path_buf();
    // one-shot: a test's start, joined below.
    let started = std::thread::spawn(move || start(&mut starter, "a1", &w));
    wait_for("the start", &|| life_saved(n) == Some(Life::Starting));
    let r = Client::connected(n).ask("s1", "agent.stop", json!({"agent": "a1"}));
    assert_eq!(body(&r)["result"], "cancelled", "{r:?}");
    n.shared.lock().agents.set_listing(unlisted);
    drop(fs::read(held.join("settings.json")).unwrap());
    let r = started.join().unwrap();
    assert_eq!(body(&r)["error"], super::agents::UNLISTED, "{r:?}");
    let root = (n.shared.lock().agents.get("a1").and_then(|a| a.pid)).unwrap();
    assert!(
        super::tree::running(root),
        "its own process ended, and Stop lost what it started"
    );
    pid_in(&work.join("orphan.pid"));
    root
}

/// The life agent `a1` is saved with.
fn life_saved(n: &Node) -> Option<Life> {
    n.shared.lock().agents.get("a1").map(|a| a.life.clone())
}

#[test]
fn an_agent_stopped_while_it_starts_is_ended_whole_once_processes_can_be_listed() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("work");
    let root = stopped_unlisted_while_starting(&n, &work);
    // Apple's perl in a session of its own: only its parent leads to it.
    let child = pid_in(&work.join("setsid.pid"));
    let _end_child = Kill(child);
    wait_for("the child to lead its session", &|| {
        // SAFETY: getsid only reads a process's session id.
        unsafe { libc::getsid(child) == child }
    });
    n.shared.lock().agents.set_listing(super::tree::listed);
    // Nobody presses Stop again.
    wait_for("its stop", &|| life_saved(&n) == Some(Life::Stopped));
    assert!(!super::tree::running(child), "its child outlived the Stop");
    // Reaped just after its stop is saved, so asking once whether it runs could catch it midway.
    // SAFETY: signal 0 only checks that the process exists.
    wait_for("it to be reaped", &|| unsafe { libc::kill(root, 0) } != 0);
}

#[test]
fn what_an_agent_stopped_while_it_starts_left_is_ended_though_its_own_process_ended_first() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("work");
    let root = stopped_unlisted_while_starting(&n, &work);
    let _end_child = Kill(pid_in(&work.join("setsid.pid")));
    // In the agent's own session.
    let left = pid_in(&work.join("bg.pid"));
    let _end_left = Kill(left);
    drop(Kill(root));
    // Longer than the node waits between Stops.
    std::thread::sleep(super::STOP_AGAIN * 2);
    assert!(super::tree::running(left));
    assert_eq!(life_saved(&n), Some(Life::Running), "its row lost its Stop");
    n.shared.lock().agents.set_listing(super::tree::listed);
    wait_for("what it left to end", &|| !super::tree::running(left));
    wait_for("its stop", &|| life_saved(&n) == Some(Life::Stopped));
}

#[test]
fn an_agent_stopped_while_it_starts_is_ended_though_a_listing_left_it_out() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("work");
    let root = stopped_unlisted_while_starting(&n, &work);
    // The node saves it as ended below, so `_end` would leave it.
    let _end_session = EndSession(root);
    let child = pid_in(&work.join("setsid.pid"));
    let _end_child = Kill(child);
    wait_for("the child to lead its session", &|| {
        // SAFETY: getsid only reads a process's session id.
        unsafe { libc::getsid(child) == child }
    });
    n.shared.lock().agents.set_listing(only_this_process);
    // A Stop then takes it as ended, or reads its own process again and ends it.
    // SAFETY: signal 0 only checks that the process exists.
    let ended = || unsafe { libc::kill(root, 0) } != 0;
    wait_for("a Stop with that listing", &|| {
        ended() || life_saved(&n) == Some(Life::Exited)
    });
    n.shared.lock().agents.set_listing(super::tree::listed);
    wait_for("it to end", &ended);
    assert!(!super::tree::running(child), "its child outlived the Stop");
}

/// A process listing that worked but left every agent out.
fn only_this_process() -> Option<Vec<super::tree::Proc>> {
    let me = std::process::id() as i32;
    let all = super::tree::listed()?;
    Some(all.into_iter().filter(|p| p.pid == me).collect())
}

/// A stand-in `claude` whose sign-in check says it began, then waits for `go` beside it. Started as
/// an agent, it says so in its folder.
const HELD_SIGN_IN_CLAUDE: &str = r#"#!/bin/sh
d=$(dirname "$0")
if [ "$1" = auth ]; then
  : > "$d/checking"
  while [ ! -f "$d/go" ]; do sleep 0.02; done
  echo '{"loggedIn": true}'; exit 0
fi
: > ran.txt
sleep 1000
"#;

#[test]
fn a_start_asked_for_before_a_stop_never_runs_though_all_is_resumed_before_its_sign_in_check_ends()
{
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let bin = home.path().join("bin");
    fs::write(bin.join("claude"), HELD_SIGN_IN_CLAUDE).unwrap();
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let mut starter = Client::connected(&n);
    let w = work.clone();
    // one-shot: a test's start, joined below.
    let started = std::thread::spawn(move || start(&mut starter, "a1", &w));
    let checking = bin.join("checking");
    wait_for("the sign-in check to begin", &|| checking.exists());
    let mut c = Client::connected(&n);
    for (id, method) in [("s1", "stop"), ("s2", "resume")] {
        let r = c.ask(id, method, json!({}));
        assert_eq!(body(&r)["ok"], true, "{r:?}");
    }
    fs::write(bin.join("go"), "").unwrap();
    let r = started.join().unwrap();
    assert_eq!(
        body(&r)["error"],
        "Everything was stopped while this agent was starting, so it isn't running.",
        "{r:?}"
    );
    let list = c.ask("l", "agent.list", json!({}));
    assert_eq!(body(&list)["agents"], json!([]), "it was never spawned");
    assert!(!work.join("ran.txt").exists());

    // Asked for after the Resume, one runs.
    let r = start(&mut c, "a2", &work);
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    wait_for("the second to run", &|| work.join("ran.txt").exists());
}

#[test]
fn a_stop_that_cant_be_saved_still_ends_the_starts_before_it() {
    let d = tempfile::tempdir().unwrap();
    let mut s = Server::open(d.path(), None).unwrap();
    let p = json!({"name": "a1", "project": "p1", "folder": d.path(), "prompt": "work", "autonomy": "teammate"});
    let step = s.handle("a1", "agent.start", p.as_object().unwrap());
    assert!(matches!(step, Ok(Step::Run { .. })), "{step:?}");
    assert!(!s.start_stopped("a1"));
    // A folder in its place: no request can be saved.
    let done = d.path().join("yoked/done.jsonl");
    fs::remove_file(&done).unwrap();
    fs::create_dir(&done).unwrap();
    assert!(s.handle("s1", "stop", &serde_json::Map::new()).is_err());
    assert!(s.start_stopped("a1"));
}

#[test]
fn a_start_being_spawned_when_all_is_stopped_and_resumed_is_ended() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    // Its start writes its settings here before spawning it: a pipe holds it there until read.
    let held = n.dir.join("agents/a1");
    fs::create_dir_all(&held).unwrap();
    let fifo = std::ffi::CString::new(held.join("settings.json").to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    let mut starter = Client::connected(&n);
    let w = work.clone();
    // one-shot: a test's start, joined below.
    let started = std::thread::spawn(move || start(&mut starter, "a1", &w));
    let life = || n.shared.lock().agents.get("a1").map(|a| a.life.clone());
    wait_for("the start", &|| life() == Some(Life::Starting));
    let mut c = Client::connected(&n);
    for (id, method) in [("s1", "stop"), ("s2", "resume")] {
        let r = c.ask(id, method, json!({}));
        assert_eq!(body(&r)["ok"], true, "{r:?}");
    }
    drop(fs::read(held.join("settings.json")).unwrap());
    let r = started.join().unwrap();
    assert_eq!(
        body(&r)["error"],
        "Everything was stopped while this agent was starting, so it isn't running.",
        "{r:?}"
    );
    let pid = (n.shared.lock().agents.get("a1").and_then(|a| a.pid)).unwrap();
    assert!(!super::tree::running(pid));
}

#[test]
fn global_stop_ends_an_agent_from_before_a_restart() {
    let home = tempfile::tempdir().unwrap();
    let pid = survivor(home.path(), "sleep 60\n");
    let n = node(home.path(), Arc::default(), Timing::default());
    let mut c = Client::connected(&n);
    let listed = c.ask("l", "agent.list", json!({}));
    assert_eq!(body(&listed)["agents"][0]["life"], "running");
    let r = c.ask("x1", "stop", json!({"agents_only": true}));
    let alive = super::tree::running(pid);
    super::tree::end(pid, None, Duration::ZERO);
    assert!(!alive, "survived global Stop, which answered {r:?}");
}

#[test]
fn an_agent_from_before_a_restart_cant_use_the_apps_socket() {
    let home = tempfile::tempdir().unwrap();
    let pid = survivor(
        home.path(),
        r#"
while [ ! -f go ]; do sleep 0.1; done
perl -MIO::Socket::UNIX -e '$s = IO::Socket::UNIX->new(Peer => $ARGV[0]) or exit 1;
  print $s qq({"request":"c0","method":"connect","versions":[1,1]}\n{"request":"r1","method":"stop"}\n);
  shutdown($s, 1); print while <$s>;' "$(cat sock)" > answer.txt
echo done > done.txt
sleep 60
"#,
    );
    let n = node(home.path(), Arc::default(), Timing::default());
    fs::write(
        home.path().join("sock"),
        call::socket_path(&n.dir).to_str().unwrap(),
    )
    .unwrap();
    fs::write(home.path().join("go"), "").unwrap();
    let until = Instant::now() + Duration::from_secs(10);
    while !home.path().join("done.txt").exists()
        && super::tree::running(pid)
        && Instant::now() < until
    {
        std::thread::sleep(Duration::from_millis(50));
    }
    let answer = fs::read_to_string(home.path().join("answer.txt")).unwrap_or_default();
    super::tree::end(pid, None, Duration::ZERO);
    assert!(
        home.path().join("done.txt").exists(),
        "the survivor never asked"
    );
    assert_eq!(answer, "", "the survivor got an answer");
}
/// An agent's tools that only count the reports.
#[derive(Default)]
struct CountReports(Mutex<usize>);

impl super::agents::Tools for CountReports {
    fn report(&self, _: Value) {
        *self.0.lock().unwrap() += 1;
    }

    fn autonomy(&self, _: &str) -> Option<crate::risk::Autonomy> {
        None
    }

    fn used(&self, _: &Agent, _: &str) -> Option<bool> {
        None
    }

    fn start(&self, _: &Agent, _: &str, _: &str, _: &str) -> Result<String, String> {
        Err("no".into())
    }

    fn take(&self, _: &Agent, _: &str) -> Result<(), String> {
        Err("no".into())
    }

    fn finish(&self, _: &Agent, _: &str) -> Result<(), String> {
        Err("no".into())
    }
}

fn an_agent(id: &str) -> Agent {
    Agent {
        id: id.into(),
        name: id.into(),
        project: "p1".into(),
        folder: "/".into(),
        runtime: "claude".into(),
        role: Default::default(),
        autonomy: None,
        life: Life::Running,
        pid: None,
        tag: None,
        started: None,
        boot: None,
        code: None,
        unstopped: false,
        model: None,
        effort: None,
        session: None,
        was: Vec::new(),
        at: 0,
    }
}

/// Write `total` bytes with no newline to `to`: whether every byte went before the other end
/// closed.
fn wrote_all(mut to: UnixStream, total: usize) -> bool {
    to.set_write_timeout(Some(Duration::from_secs(20))).unwrap();
    let chunk = vec![b'x'; 64 * 1024];
    (0..total / chunk.len()).all(|_| to.write_all(&chunk).is_ok())
}

#[test]
fn an_agent_line_over_the_limit_ends_its_connection_before_it_is_read_whole() {
    let (node_end, agent_end) = UnixStream::pair().unwrap();
    let tools = Arc::new(CountReports::default());
    let t = tools.clone();
    let served =
        // one-shot: serves one test connection until it closes.
        std::thread::spawn(move || super::agents::serve_agent(node_end, super::agents::Served::new(an_agent("a1"), t)));
    assert!(
        !wrote_all(agent_end, 64 * super::contract::MAX_LINE),
        "the node read 64 MiB of one line"
    );
    served.join().unwrap();
}

#[test]
fn a_client_line_over_the_limit_ends_its_connection_before_it_is_read_whole() {
    let d = tempfile::tempdir().unwrap();
    let n = node(d.path(), Arc::default(), Timing::default());
    let c = Client::connected(&n);
    assert!(
        !wrote_all(c.out.try_clone().unwrap(), 64 * super::contract::MAX_LINE),
        "the node read 64 MiB of one line"
    );
}

#[test]
fn an_agents_reports_are_capped_each_and_in_all() {
    use super::agents::{REPORTS_MAX, REPORT_MAX, REPORT_OVERHEAD};
    let (node_end, agent_end) = UnixStream::pair().unwrap();
    let tools = Arc::new(CountReports::default());
    let t = tools.clone();
    // one-shot: serves one test connection until it closes.
    std::thread::spawn(move || {
        super::agents::serve_agent(node_end, super::agents::Served::new(an_agent("a1"), t))
    });
    let mut out = agent_end.try_clone().unwrap();
    let mut answers = BufReader::new(agent_end);
    let mut ask = |text: &str| -> Value {
        let m = Message::request("r", "report", json!({ "text": text }));
        writeln!(out, "{}", m.to_line()).unwrap();
        let mut line = String::new();
        answers.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    };
    assert_eq!(
        ask(&"x".repeat(REPORT_MAX + 1))["ok"],
        false,
        "one too long"
    );
    let full = "x".repeat(REPORT_MAX);
    let fit = REPORTS_MAX / (REPORT_MAX + REPORT_OVERHEAD);
    for i in 0..fit {
        assert_eq!(ask(&full)["ok"], true, "report {i}");
    }
    // Each report adds more than its text to the log.
    assert_eq!(ask("x")["ok"], false, "past the agent's total");
    assert_eq!(*tools.0.lock().unwrap(), fit);
}

#[test]
fn a_report_with_no_words_is_refused_and_not_recorded() {
    let want = crate::adapters::Want {
        id: "a1",
        name: "a1",
        folder: Path::new("/"),
        model: None,
        effort: None,
        resume: None,
        access: crate::adapters::Access::Ask,
        tools: agents::tools_for(Default::default(), false),
        bare: false,
        system: None,
        partial: false,
        unsaved: false,
        login: None,
    };
    let mut codex = crate::adapters::adapter("codex").unwrap().protocol(&want);
    let tools = CountReports::default();
    // Codex hands on whatever its model sent, an object or not.
    let mut report = |arguments: Value| {
        let ask = json!({"id": 1, "method": "item/tool/call",
                         "params": {"tool": "report", "arguments": arguments}});
        let step = codex.read(&ask.to_string());
        let [crate::adapters::Event::Call { id, tool, args }] = &step.events[..] else {
            panic!("no call: {step:?}");
        };
        agents::as_tool_result(&agents::answer(&an_agent("a1"), id, tool, args, &tools))
    };
    let bad = json!([{}, {"text": 5}, {"text": " \n"}, [1], "hi"]);
    for bad in bad.as_array().unwrap() {
        let why = "Nothing was reported. Send what to tell them as words in \"text\".";
        assert_eq!(report(bad.clone()).unwrap_err(), why, "{bad}");
    }
    assert_eq!(*tools.0.lock().unwrap(), 0, "nothing was recorded");
    assert!(report(json!({"text": "build is broken"})).is_ok());
    assert_eq!(*tools.0.lock().unwrap(), 1);
}

#[test]
fn an_agents_output_log_keeps_only_its_first_part() {
    let mut from = std::io::Cursor::new(vec![b'x'; 100]);
    let mut to = Vec::new();
    super::agents::keep_output(&mut from, &mut to, 10);
    assert!(to.starts_with(&[b'x'; 10]), "{to:?}");
    assert!(!to[10..].contains(&b'x'), "past the limit: {to:?}");
    assert_eq!(from.position(), 100, "the rest is still read");
    let mut to = Vec::new();
    super::agents::keep_output(&mut std::io::Cursor::new(vec![b'x'; 10]), &mut to, 10);
    assert_eq!(to, [b'x'; 10], "nothing was dropped");
}

#[test]
fn the_agents_fd_survives_exec_even_when_it_is_already_that_fd() {
    use std::os::fd::AsRawFd;
    let (a, b) = UnixStream::pair().unwrap();
    let cloexec = |fd: i32| unsafe { libc::fcntl(fd, libc::F_GETFD) } & libc::FD_CLOEXEC != 0;
    assert!(cloexec(a.as_raw_fd()), "std opens sockets close-on-exec");
    super::agents::onto(a.as_raw_fd(), a.as_raw_fd()).unwrap();
    assert!(!cloexec(a.as_raw_fd()), "onto itself");
    super::agents::onto(a.as_raw_fd(), b.as_raw_fd()).unwrap();
    assert!(!cloexec(b.as_raw_fd()), "onto another fd");
}

#[test]
fn a_roster_that_doesnt_read_is_kept_aside_not_saved_over() {
    let d = tempfile::tempdir().unwrap();
    let dir = d.path().join("agents");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("agents.json"), "{not json").unwrap();
    let a = super::agents::Agents::open(d.path()).unwrap();
    assert!(a.list().is_empty());
    let kept: Vec<String> = fs::read_dir(&dir)
        .unwrap()
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter(|n| n.starts_with("agents.json.bad-"))
        .collect();
    assert_eq!(kept.len(), 1, "{kept:?}");
    assert_eq!(fs::read_to_string(dir.join(&kept[0])).unwrap(), "{not json");
}

/// Tools whose start waits until `go` is sent, or panics when told to.
struct SlowStarts {
    go: Mutex<std::sync::mpsc::Receiver<()>>,
    panics: bool,
}

impl super::agents::Tools for SlowStarts {
    fn report(&self, _: Value) {}

    // One that may start agents, or no start would get as far as waiting.
    fn autonomy(&self, _: &str) -> Option<crate::risk::Autonomy> {
        Some(crate::risk::Autonomy::Teammate)
    }

    fn used(&self, _: &Agent, _: &str) -> Option<bool> {
        None
    }

    fn start(&self, _: &Agent, id: &str, _: &str, _: &str) -> Result<String, String> {
        if self.panics {
            panic!("a start broke");
        }
        let _ = self.go.lock().unwrap().recv();
        Ok(format!("started-{id}"))
    }

    fn take(&self, _: &Agent, _: &str) -> Result<(), String> {
        let _ = self.go.lock().unwrap().recv_timeout(Duration::from_secs(5));
        Ok(())
    }

    fn finish(&self, _: &Agent, _: &str) -> Result<(), String> {
        Err("no".into())
    }
}

fn a_concierge(id: &str) -> Agent {
    Agent {
        role: super::agents::Role::Concierge,
        autonomy: Some(crate::risk::Autonomy::Teammate),
        ..an_agent(id)
    }
}

#[test]
fn starts_under_way_are_counted_for_the_agent_whichever_way_it_asks() {
    let (go, wait) = std::sync::mpsc::channel();
    let served = super::agents::Served::new(
        a_concierge("c1"),
        Arc::new(SlowStarts {
            go: Mutex::new(wait),
            panics: false,
        }),
    );
    let (tx, answers) = std::sync::mpsc::channel();
    let ask = |id: &str| {
        let tx = tx.clone();
        let params = json!({"name": "h", "prompt": "p"})
            .as_object()
            .unwrap()
            .clone();
        served.handle(id.into(), "start_agent".into(), params, move |m| {
            tx.send(m).unwrap()
        })
    };
    assert!(ask("s1").is_none());
    assert!(ask("s2").is_none());
    // A third, from its connection or its own stdout alike, waits for neither.
    assert_eq!(
        ask("s3"),
        Some(Message::error(
            "s3",
            "The Concierge is already starting agents; ask again once one has started."
        ))
    );
    go.send(()).unwrap();
    go.send(()).unwrap();
    let mut got: Vec<Message> = (0..2)
        .map(|_| answers.recv_timeout(Duration::from_secs(5)).unwrap())
        .collect();
    got.sort_by_key(|m| m.to_line());
    assert_eq!(
        got,
        [
            Message::ok("s1", json!({"agent": "started-s1"})),
            Message::ok("s2", json!({"agent": "started-s2"}))
        ]
    );
    // Both ended: there is room again.
    assert!(ask("s4").is_none());
    go.send(()).unwrap();
    assert_eq!(
        answers.recv_timeout(Duration::from_secs(5)).unwrap(),
        Message::ok("s4", json!({"agent": "started-s4"}))
    );
}

#[test]
fn a_start_that_breaks_is_still_answered() {
    let (_go, wait) = std::sync::mpsc::channel();
    let served = super::agents::Served::new(
        a_concierge("c1"),
        Arc::new(SlowStarts {
            go: Mutex::new(wait),
            panics: true,
        }),
    );
    let (tx, answers) = std::sync::mpsc::channel();
    let params = json!({"name": "h", "prompt": "p"})
        .as_object()
        .unwrap()
        .clone();
    assert!(served
        .handle("s1".into(), "start_agent".into(), params, move |m| tx
            .send(m)
            .unwrap())
        .is_none());
    assert_eq!(
        answers.recv_timeout(Duration::from_secs(5)).unwrap(),
        Message::error(
            "s1",
            "Starting the agent failed partway. Check the agent list before trying again."
        )
    );
}

/// Tools that keep each start asked for, and what became of each id.
#[derive(Default)]
struct Starts {
    asked: Mutex<Vec<String>>,
    /// Whether the agent of each id used so far is live.
    used: Mutex<std::collections::BTreeMap<String, bool>>,
    /// Holds a start until released.
    hold: Mutex<()>,
    fails: AtomicBool,
}

impl super::agents::Tools for Starts {
    fn report(&self, _: Value) {}

    fn autonomy(&self, _: &str) -> Option<crate::risk::Autonomy> {
        Some(crate::risk::Autonomy::Teammate)
    }

    fn used(&self, _: &Agent, id: &str) -> Option<bool> {
        self.used.lock().unwrap().get(id).copied()
    }

    fn start(&self, _: &Agent, id: &str, _: &str, _: &str) -> Result<String, String> {
        self.asked.lock().unwrap().push(id.into());
        let _held = self.hold.lock().unwrap();
        let failed = self.fails.load(Ordering::SeqCst);
        self.used.lock().unwrap().insert(id.into(), !failed);
        match failed {
            true => Err("not signed in".into()),
            false => Ok(id.into()),
        }
    }

    fn take(&self, _: &Agent, _: &str) -> Result<(), String> {
        Err("no".into())
    }

    fn finish(&self, _: &Agent, _: &str) -> Result<(), String> {
        Err("no".into())
    }
}

/// Ask `served` over stdio to start `name` on `prompt`, as a call with an id of its own, and wait
/// for the answer.
fn call_start(served: &super::agents::Served, name: &str, prompt: &str) -> Result<String, String> {
    let (tx, answer) = std::sync::mpsc::channel();
    let params = json!({"name": name, "prompt": prompt});
    let call = "6f1c2f1e-0b1a-4c57-9f0e-3f1f5a0c9d11";
    let now = served.call(
        call.into(),
        "start_agent".into(),
        params.as_object().unwrap().clone(),
        move |m| tx.send(m).unwrap(),
    );
    let m = now.unwrap_or_else(|| answer.recv_timeout(Duration::from_secs(30)).unwrap());
    super::agents::as_tool_result(&m)
}

fn started(id: &str) -> Result<String, String> {
    Ok(json!({ "agent": id }).to_string())
}

#[test]
fn a_start_over_stdio_is_named_after_its_work_and_the_same_one_again_starts_nothing_new() {
    let tools = Arc::new(Starts::default());
    let served = super::agents::Served::new(a_concierge("c1"), tools.clone());
    assert_eq!(call_start(&served, "docs", "write"), started("docs"));
    // Asked again while that agent runs, with a call id of its own: the same agent.
    assert_eq!(call_start(&served, "docs", "write"), started("docs"));
    // The same name for other work is another agent.
    assert_eq!(call_start(&served, "docs", "check"), started("docs-2"));
    // Once the first has ended, the same work can be done again.
    tools.used.lock().unwrap().insert("docs".into(), false);
    assert_eq!(call_start(&served, "docs", "write"), started("docs-3"));
    assert_eq!(call_start(&served, "docs", "check"), started("docs-2"));
    // A Mac's disk takes Docs and docs for one folder, so neither id differs only in case.
    assert_eq!(call_start(&served, "Docs", "read"), started("docs-4"));
    // A long name leaves room for the number, and stays an id.
    let long = "a".repeat(64);
    let first = call_start(&served, &long, "x").unwrap();
    let second = call_start(&served, &long, "y").unwrap();
    assert_ne!(first, second);
    for id in tools.asked.lock().unwrap().iter() {
        assert!(super::contract::valid_id(id), "{id}");
    }
}

#[test]
fn the_same_start_again_while_the_first_is_under_way_starts_nothing() {
    let tools = Arc::new(Starts::default());
    let served = super::agents::Served::new(a_concierge("c1"), tools.clone());
    let held = tools.hold.lock().unwrap();
    // one-shot: one start, joined when the scope ends.
    std::thread::scope(|t| {
        let first = t.spawn(|| call_start(&served, "docs", "write"));
        let until = Instant::now() + Duration::from_secs(5);
        while tools.asked.lock().unwrap().is_empty() {
            assert!(Instant::now() < until, "the first start never began");
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(
            call_start(&served, "docs", "write"),
            Err("That start is still running.".into())
        );
        drop(held);
        assert_eq!(first.join().unwrap(), started("docs"));
    });
    // Asked again after that: the agent the first one started.
    assert_eq!(call_start(&served, "docs", "write"), started("docs"));
}

#[test]
fn the_node_gives_other_work_by_the_same_name_an_agent_of_its_own() {
    use std::os::unix::fs::PermissionsExt;
    let home = tempfile::tempdir().unwrap();
    let bin = home.path().join("bin");
    fs::create_dir_all(&bin).unwrap();
    fs::write(bin.join("claude"), FAKE_CLAUDE).unwrap();
    fs::set_permissions(bin.join("claude"), fs::Permissions::from_mode(0o755)).unwrap();
    let n = node(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let r = Client::connected(&n).ask(
        "con",
        "agent.start",
        json!({"name": "Lead", "project": "p1", "folder": work, "prompt": "lead", "runtime": "claude",
               "role": "concierge", "autonomy": "teammate"}),
    );
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let con = n.shared.lock().agents.get("con").cloned().unwrap();
    let tools = Arc::new(super::NodeTools(n.shared.clone()));
    let served = super::agents::Served::new(con, tools);
    assert_eq!(call_start(&served, "docs", "write"), started("con-docs"));
    assert_eq!(call_start(&served, "docs", "check"), started("con-docs-2"));
    assert_eq!(call_start(&served, "docs", "write"), started("con-docs"));
    let live = n.shared.lock().agents.live().len();
    assert_eq!(live, 3, "the Concierge and one agent for each work");
}

#[test]
fn a_concierge_start_under_an_ended_agents_id_is_counted_once_its_request_is_forgotten() {
    use super::agents::Tools;
    let home = tempfile::tempdir().unwrap();
    let work = home.path().join("work");
    fs::create_dir_all(&work).unwrap();
    let concierge = |n: &Node| {
        let r = Client::connected(n).ask_once_ended(
            "con",
            "agent.start",
            &json!({"name": "Lead", "project": "p1", "folder": work, "prompt": "lead", "runtime": "claude",
                    "role": "concierge", "autonomy": "teammate"}),
            &|r| r["error"] == MAY_RUN,
        );
        assert_eq!(body(&r)["ok"], true, "{r:?}");
        n.shared.lock().agents.get("con").cloned().unwrap()
    };
    {
        let n = agent_node(home.path());
        let _end = EndAgents(n.shared.clone());
        let con = concierge(&n);
        let tools = super::NodeTools(n.shared.clone());
        assert_eq!(
            tools.start(&con, "helper", "helper", "write"),
            Ok("con-helper".into())
        );
        // Sent again while the node remembers it: answered as before, though the Mac is full.
        *n.shared.budget.lock().unwrap() = super::budget::Budget::new(1);
        assert_eq!(
            tools.start(&con, "helper", "helper", "write"),
            Ok("con-helper".into())
        );
    }
    // More than 14 days on, the node has forgotten both requests, but not the agent it started.
    let done = home.path().join("yoked/done.jsonl");
    let aged: String = fs::read_to_string(&done)
        .unwrap()
        .lines()
        .map(|l| {
            let mut e: Value = serde_json::from_str(l).unwrap();
            e["at"] = json!(1);
            format!("{e}\n")
        })
        .collect();
    fs::write(&done, aged).unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    // The Concierge, started again, fills a Mac with room for one.
    let con = concierge(&n);
    assert!(n.shared.lock().agents.get("con-helper").is_some());
    *n.shared.budget.lock().unwrap() = super::budget::Budget::new(1);
    let tools = super::NodeTools(n.shared.clone());
    assert_eq!(
        tools.start(&con, "helper", "helper", "write"),
        Err("This Mac already runs as many agents as it has room for (1).".into())
    );
}

#[test]
fn a_start_over_stdio_that_failed_can_be_tried_again() {
    let tools = Arc::new(Starts::default());
    let served = super::agents::Served::new(a_concierge("c1"), tools.clone());
    tools.fails.store(true, Ordering::SeqCst);
    assert_eq!(
        call_start(&served, "docs", "write"),
        Err("not signed in".into())
    );
    tools.fails.store(false, Ordering::SeqCst);
    // The node answers a used id as it did before, so it takes the next one.
    assert_eq!(call_start(&served, "docs", "write"), started("docs-2"));
}

#[test]
fn a_call_waiting_for_the_project_server_holds_up_nothing_else_the_agent_asks() {
    let (go, wait) = std::sync::mpsc::channel();
    let served = super::agents::Served::new(
        an_agent("a1"),
        Arc::new(SlowStarts {
            go: Mutex::new(wait),
            panics: false,
        }),
    );
    let (tx, answers) = std::sync::mpsc::channel();
    let ask = |id: &str, method: &str| {
        let tx = tx.clone();
        let params = json!({"task": "t-1"}).as_object().unwrap().clone();
        served.handle(id.into(), method.into(), params, move |m| {
            tx.send(m).unwrap()
        })
    };
    assert_eq!(ask("t1", "take_task"), None);
    let me = ask("w1", "whoami").expect("answered at once");
    assert_eq!(body(&me)["agent"], "a1", "{me:?}");
    assert_eq!(ask("t2", "take_task"), None);
    assert_eq!(
        ask("t3", "take_task"),
        Some(Message::error(
            "t3",
            "The project server is already being asked; ask again once it has answered."
        ))
    );
    for _ in 0..2 {
        go.send(()).unwrap();
        let said = answers.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(body(&said)["ok"], true, "{said:?}");
    }
    // Both ended: there is room again.
    assert_eq!(ask("t4", "take_task"), None);
    go.send(()).unwrap();
    let said = answers.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(said, Message::ok("t4", json!({"task": "t-1"})));
}

#[test]
fn a_call_whose_id_isnt_a_request_id_is_refused_before_it_starts_anything() {
    let (go, wait) = std::sync::mpsc::channel();
    let served = super::agents::Served::new(
        a_concierge("c1"),
        Arc::new(SlowStarts {
            go: Mutex::new(wait),
            panics: true,
        }),
    );
    let params = json!({"name": "h", "prompt": "p"})
        .as_object()
        .unwrap()
        .clone();
    // A stdio call's id becomes part of the new agent's id, and so of its folder's path.
    for id in ["../../../../ESCAPED", "", &"a".repeat(65)] {
        assert_eq!(
            served.handle(id.into(), "start_agent".into(), params.clone(), |_| {
                panic!("answered later")
            }),
            Some(Message::error(
                id,
                "an id is 1 to 64 of A-Z, a-z, 0-9, _ and -"
            )),
            "{id}"
        );
    }
    drop(go);
}

#[test]
fn a_concierge_is_offered_start_agent_at_any_level_and_an_agent_the_task_tools() {
    use super::agents::{tools_for, Role};
    let names = |role| {
        tools_for(role, false)
            .iter()
            .map(|t| t.name)
            .collect::<Vec<_>>()
    };
    assert_eq!(
        names(Role::Agent),
        ["whoami", "report", "take_task", "finish_task"]
    );
    assert_eq!(names(Role::Concierge), ["whoami", "report", "start_agent"]);
}

/// Ends the session `pid` leads when the test ends, whatever it asserted.
struct EndSession(i32);

impl Drop for EndSession {
    fn drop(&mut self) {
        super::tree::end(self.0, None, Duration::ZERO);
    }
}

/// A process listing that failed.
fn unlisted() -> Option<Vec<super::tree::Proc>> {
    None
}

#[test]
fn a_failed_listing_at_start_up_keeps_a_running_agent_running() {
    use super::agents::{Agents, Life};
    let home = tempfile::tempdir().unwrap();
    let pid = survivor(home.path(), "sleep 60\n");
    let _end = EndSession(pid);
    let dir = home.path().join("yoked");
    let mut after = Agents::open_listing(&dir, unlisted).unwrap();
    assert_eq!(after.list()[0].life, Life::Running);
    assert_eq!(after.running().len(), 1);
    assert_eq!(
        after.running_listed().map(|r| r.len()),
        Err(super::agents::UNLISTED_ALL)
    );
    // Nothing was saved as ended: a node opened with a working listing still finds it running.
    let saved: Value =
        serde_json::from_slice(&fs::read(dir.join("agents/agents.json")).unwrap()).unwrap();
    assert_eq!(saved["a1"]["life"], "running");
    assert_eq!(Agents::open(&dir).unwrap().running().len(), 1);
    // Once the listing works again, an agent that ended reads ended.
    after.set_listing(super::tree::listed);
    super::tree::end(pid, None, Duration::ZERO);
    assert_eq!(after.list()[0].life, Life::Exited);
    assert!(after.running_listed().unwrap().is_empty());
}

#[test]
fn a_listing_that_skipped_a_running_agent_at_start_up_keeps_it_running() {
    use super::agents::Agents;
    let home = tempfile::tempdir().unwrap();
    let pid = survivor(home.path(), "sleep 60\n");
    let _end = EndSession(pid);
    let dir = home.path().join("yoked");
    Agents::open_listing(&dir, listed_only_this).unwrap();
    let saved: Value =
        serde_json::from_slice(&fs::read(dir.join("agents/agents.json")).unwrap()).unwrap();
    assert_eq!(saved["a1"]["life"], "running");
    // So the node opened next still counts it, and isn't replaced under it.
    let n = node(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let r = Client::connected(&n).ask("u1", "node.replace", json!({}));
    assert_eq!(body(&r)["replacing"], false, "{r:?}");
}

#[test]
fn an_agent_that_ended_after_a_restart_frees_its_place_in_the_start_budget() {
    use super::agents::{Agents, Life};
    let home = tempfile::tempdir().unwrap();
    let pid = survivor(home.path(), "sleep 60\n");
    let _end = EndSession(pid);
    let dir = home.path().join("yoked");
    // Found running at start-up, so no thread waits for it to end.
    let mut agents = Agents::open(&dir).unwrap();
    let ids = |a: &Agents| -> Vec<String> { a.live().iter().map(|a| a.id.clone()).collect() };
    assert_eq!(ids(&agents), ["a1"]);

    super::tree::end(pid, None, Duration::ZERO);
    // Still saved as running, but nothing of it runs.
    let saved: Value =
        serde_json::from_slice(&fs::read(dir.join("agents/agents.json")).unwrap()).unwrap();
    assert_eq!(saved["a1"]["life"], "running");
    assert!(ids(&agents).is_empty());

    // A listing that fails can't tell it ended, so it keeps its place.
    agents.set_listing(unlisted);
    assert_eq!(ids(&agents), ["a1"]);
    agents.set_listing(super::tree::listed);

    // An agent started at the same moment counts, before its spawn and once it runs.
    let start: super::agents::Start = serde_json::from_value(json!({
        "name": "a2", "project": "p1", "folder": "/", "prompt": "go",
    }))
    .unwrap();
    agents.begin("a2", &start).unwrap();
    assert_eq!(ids(&agents), ["a2"]);
    let other = tempfile::tempdir().unwrap();
    let pid2 = survivor(other.path(), "sleep 60\n");
    let _end2 = EndSession(pid2);
    agents.set("a2", Life::Running, Some(pid2), None).unwrap();
    assert_eq!(ids(&agents), ["a2"]);
}

/// The tag [`starting_when_it_stopped`] saves for agent `id`: this run's own, since a listing also
/// holds what another checkout's tests started.
fn mid_start_tag(id: &str) -> String {
    format!("{id}-tag.{}", std::process::id())
}

/// Agents the node was starting when it stopped, one per id, as they were saved then: each with a
/// tag and no pid.
fn starting_when_it_stopped(home: &Path, ids: &[String]) {
    let agents: serde_json::Map<String, Value> = ids
        .iter()
        .map(|id| {
            let a = json!({"id": id, "name": id, "project": "p1", "folder": "/",
                "runtime": "claude", "life": "starting", "at": 1, "tag": mid_start_tag(id)});
            (id.clone(), a)
        })
        .collect();
    let dir = home.join("yoked/agents");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("agents.json"), json!(agents).to_string()).unwrap();
}

#[test]
fn an_agent_the_node_was_starting_when_it_stopped_keeps_its_place_while_it_may_run() {
    use super::agents::{Agents, Life};
    let home = tempfile::tempdir().unwrap();
    let live = |a: &Agents| -> Vec<String> { a.live().iter().map(|a| a.id.clone()).collect() };
    starting_when_it_stopped(home.path(), &["a1".into()]);
    let mut child = tagged_sleep(home.path(), &mid_start_tag("a1"));
    let _end = EndSession(child.id() as i32);
    let mut agents = Agents::open(&home.path().join("yoked")).unwrap();
    assert_eq!(agents.get("a1").unwrap().life, Life::Unconfirmed);
    assert_eq!(live(&agents), ["a1"]);
    child.kill().unwrap();
    child.wait().unwrap();
    // A listing that fails can't tell it isn't there.
    agents.set_listing(unlisted);
    assert_eq!(live(&agents), ["a1"]);
    // One that holds nothing of it frees its place: it never ran, or it ended.
    agents.set_listing(super::tree::listed);
    wait_for("its place to be free", &|| live(&agents).is_empty());
    // With no tag saved, its bare id may be another node's agent: it takes no place for good.
    unconfirmed(home.path(), "old", None);
    let mut agents = Agents::open(&home.path().join("yoked")).unwrap();
    agents.set_listing(unlisted);
    assert!(live(&agents).is_empty());
}

#[test]
fn agents_that_outlived_a_restart_mid_start_count_in_the_start_budget() {
    use super::agents::Tools;
    let home = tempfile::tempdir().unwrap();
    let ids: Vec<String> = (1..=super::budget::PER_PROJECT)
        .map(|n| format!("c1-w{n}"))
        .collect();
    starting_when_it_stopped(home.path(), &ids);
    let mut children: Vec<_> = ids
        .iter()
        .map(|id| tagged_sleep(home.path(), &mid_start_tag(id)))
        .collect();
    let _ends: Vec<_> = children.iter().map(|c| EndSession(c.id() as i32)).collect();
    let n = node(home.path(), Arc::default(), Timing::default());
    let tools = super::NodeTools(n.shared.clone());
    let con = a_concierge("c1");
    assert_eq!(tools.used(&con, "w1"), Some(true));
    let refused = tools.start(&con, "more", "more", "go").unwrap_err();
    assert!(refused.contains("agents running"), "{refused}");
    for child in &mut children {
        child.kill().unwrap();
        child.wait().unwrap();
    }
    wait_for("w1 to have ended", &|| {
        tools.used(&con, "w1") == Some(false)
    });
}

/// A listing that skipped every process but this one, as one does a process it can't read.
fn listed_only_this() -> Option<Vec<super::tree::Proc>> {
    let this = std::process::id() as i32;
    Some(
        super::tree::listed()?
            .into_iter()
            .filter(|p| p.pid == this)
            .collect(),
    )
}

#[test]
fn an_agent_a_listing_skipped_keeps_its_place_while_its_pid_runs() {
    use super::agents::Agents;
    let home = tempfile::tempdir().unwrap();
    let pid = survivor(home.path(), "sleep 60\n");
    let _end = EndSession(pid);
    let mut agents = Agents::open(&home.path().join("yoked")).unwrap();
    agents.set_listing(listed_only_this);
    let live: Vec<&str> = agents.live().iter().map(|a| a.id.as_str()).collect();
    assert_eq!(live, ["a1"]);
    // Once its pid has ended too, the same listing frees its place.
    super::tree::end(pid, None, Duration::ZERO);
    assert!(agents.live().is_empty());
}

/// [`survivor`]'s agent saved again as `id`, with a tag of its own: Stop also ends what carries an
/// agent's tag, and a parallel test's untagged `a1` is matched by that bare id.
fn survivor_as(home: &Path, id: &str) -> (i32, String) {
    let pid = survivor(home, "sleep 60\n");
    let file = home.join("yoked/agents/agents.json");
    let mut saved: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    let tag = format!("{id}.{}", std::process::id());
    let mut a = saved["a1"].take();
    a["id"] = json!(id);
    a["tag"] = json!(tag);
    fs::write(&file, json!({ id: a }).to_string()).unwrap();
    (pid, tag)
}

#[test]
fn global_stop_ends_a_running_agent_the_listing_skipped() {
    let home = tempfile::tempdir().unwrap();
    let id = "t-skipped-global-stop";
    let (pid, _) = survivor_as(home.path(), id);
    let _end = EndSession(pid);
    let n = node(home.path(), Arc::default(), Timing::default());
    n.shared.lock().agents.set_listing(listed_only_this);
    let mut c = Client::connected(&n);
    assert_eq!(life_of(&mut c, id), "running");
    let r = body(&c.ask("s1", "stop", json!({"agents_only": true})));
    assert!(!super::tree::running(pid), "Stop left the agent out: {r:?}");
    assert_eq!(r["result"], "Stopped 1 agents.", "{r:?}");
    assert_eq!(life_of(&mut c, id), "stopped");
}

#[test]
fn a_stop_ends_a_running_agent_the_listing_skipped() {
    use super::agents::{self, Agents, Outcome};
    let home = tempfile::tempdir().unwrap();
    let id = "t-skipped-stop";
    let (pid, _) = survivor_as(home.path(), id);
    let _end = EndSession(pid);
    let after = Agents::open(&home.path().join("yoked")).unwrap();
    let grace = Duration::from_millis(500);
    let stop = || agents::stop_listing(after.get(id), grace, listed_only_this);
    assert_eq!(stop(), Ok((Outcome::Cancelled, true)));
    assert!(!super::tree::running(pid));
    // Once it has ended, the same listing says so.
    assert_eq!(stop(), Ok((Outcome::AlreadyFinished, true)));
}

#[test]
fn a_stop_that_cant_read_a_running_agents_own_process_never_says_it_ended() {
    use super::agents::{self, Agents, Outcome};
    let home = tempfile::tempdir().unwrap();
    let id = "t-unread-stop";
    let (pid, tag) = survivor_as(home.path(), id);
    let _end = EndSession(pid);
    let after = Agents::open(&home.path().join("yoked")).unwrap();
    let grace = Duration::from_millis(500);
    let unread = agents::stop_reading(after.get(id), grace, listed_only_this, |_| None);
    assert_eq!(
        unread,
        Err("Stop ended nothing: the node couldn't tell whether the agent's own process is still running. Try Stop again.")
    );
    assert!(super::tree::running(pid));
    // What it started elsewhere is listed: that ends, and the agent still isn't said to have.
    let mut escaped = tagged_sleep(home.path(), &tag);
    let _end_escaped = EndSession(escaped.id() as i32);
    let listed = || {
        let procs = super::tree::listed()?;
        Some(procs.into_iter().filter(|p| p.sid != pid).collect())
    };
    let got = agents::stop_reading(after.get(id), grace, listed, |_| None);
    assert_eq!(got, Ok((Outcome::Cancelled, false)));
    assert!(!super::tree::running(escaped.id() as i32));
    let _ = escaped.wait();
    assert!(super::tree::running(pid));
}

#[test]
fn a_stop_that_ended_the_agents_own_process_by_its_tag_says_it_ended() {
    use super::agents::{self, Agents, Outcome};
    let home = tempfile::tempdir().unwrap();
    let id = "t-unread-tagged";
    let (untagged, tag) = survivor_as(home.path(), id);
    let _end = EndSession(untagged);
    // The agent's own process carries its tag, as a real one's does, and so does one it started.
    let mut own = tagged_sleep(home.path(), &tag);
    let pid = own.id() as i32;
    let _end_own = EndSession(pid);
    let mut other = tagged_sleep(home.path(), &tag);
    let _end_other = EndSession(other.id() as i32);
    let file = home.path().join("yoked/agents/agents.json");
    let mut saved: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    saved[id]["pid"] = json!(pid);
    saved[id]["started"] = json!(super::tree::started(pid).unwrap());
    fs::write(&file, saved.to_string()).unwrap();
    let after = Agents::open(&home.path().join("yoked")).unwrap();
    let listed = || {
        let procs = super::tree::listed()?;
        Some(procs.into_iter().filter(|p| p.pid != pid).collect())
    };
    let got = agents::stop_reading(after.get(id), Duration::from_millis(500), listed, |_| None);
    let left = super::tree::running(pid);
    let _ = own.wait();
    let _ = other.wait();
    assert!(
        !left,
        "this test needs the Stop to find the agent by its tag"
    );
    assert_eq!(got, Ok((Outcome::Cancelled, true)));
}

#[test]
fn a_stop_ends_an_agent_that_may_not_have_started_though_the_listing_skipped_it() {
    let home = tempfile::tempdir().unwrap();
    let id = "t-unconfirmed-skipped";
    let tag = &format!("{id}.{}", std::process::id());
    unconfirmed(home.path(), id, Some(tag));
    let mut spawned = tagged_sleep(home.path(), tag);
    let _end = EndSession(spawned.id() as i32);
    let n = node(home.path(), Arc::default(), Timing::default());
    // Every listing of this Stop skips it, the one that looks for its leader included.
    let skipping = || Some(vec![super::tree::info(std::process::id() as i32)?]);
    n.shared.lock().agents.set_listing(skipping);
    let mut stopped = String::new();
    super::tree::with_listing(skipping, || stopped = super::stop_agent(&n.shared, id).1);
    let survived = spawned.try_wait().unwrap().is_none();
    let _ = spawned.kill();
    let _ = spawned.wait();
    assert!(!survived, "Stop left it running and answered {stopped:?}");
    assert_eq!(stopped, "cancelled");
    let life = n.shared.lock().agents.get(id).unwrap().life.clone();
    assert_eq!(life, super::agents::Life::Stopped);
}

#[test]
fn a_stop_that_cant_read_every_process_never_says_an_unconfirmed_agent_finished() {
    use super::agents::{self, Agents, Outcome};
    let home = tempfile::tempdir().unwrap();
    let id = "t-unconfirmed-unread";
    let tag = &format!("{id}.{}", std::process::id());
    unconfirmed(home.path(), id, Some(tag));
    let mut spawned = tagged_sleep(home.path(), tag);
    let pid = spawned.id() as i32;
    let _end = EndSession(pid);
    let after = Agents::open(&home.path().join("yoked")).unwrap();
    let grace = Duration::from_millis(500);
    let unread = |p| super::tree::info(p).filter(|_| p != pid);
    let got = agents::stop_reading(after.get(id), grace, listed_only_this, unread);
    assert_eq!(got, Err(agents::UNREAD));
    // One read while it was exiting has no session: that is no reading either.
    let exiting = |p| {
        super::tree::info(p).map(|mut i| {
            if p == pid {
                i.sid = -1;
            }
            i
        })
    };
    let got = agents::stop_reading(after.get(id), grace, listed_only_this, exiting);
    assert_eq!(got, Err(agents::UNREAD));
    assert!(super::tree::running(pid));
    // Once it can be read it is ended, but another process that can't be may be the agent's too.
    let mut other = tagged_sleep(home.path(), &format!("{tag}-other"));
    let other_pid = other.id() as i32;
    let _end_other = EndSession(other_pid);
    let other_unread = |p| super::tree::info(p).filter(|_| p != other_pid);
    let got = agents::stop_reading(after.get(id), grace, listed_only_this, other_unread);
    let left = super::tree::running(pid);
    let _ = spawned.kill();
    let _ = spawned.wait();
    let _ = other.kill();
    let _ = other.wait();
    assert!(!left);
    assert_eq!(got, Ok((Outcome::Cancelled, false)));
}

#[test]
fn an_unconfirmed_agent_the_listing_skipped_may_still_run() {
    use super::agents::{none_may_run, Agents};
    let home = tempfile::tempdir().unwrap();
    let id = "t-unconfirmed-counted";
    let tag = &format!("{id}.{}", std::process::id());
    unconfirmed(home.path(), id, Some(tag));
    let mut spawned = tagged_sleep(home.path(), tag);
    let _end = EndSession(spawned.id() as i32);
    let mut agents = Agents::open(&home.path().join("yoked")).unwrap();
    agents.set_listing(listed_only_this);
    let saved: Vec<_> = agents.saved().cloned().collect();
    let runs = |a: &Agents| {
        [
            a.live().len() == 1,
            a.may_still_run(id),
            !a.idle(),
            !none_may_run(&saved, listed_only_this),
        ]
    };
    assert_eq!(runs(&agents), [true; 4]);
    spawned.kill().unwrap();
    spawned.wait().unwrap();
    // Any other process on this Mac that can't be read just then makes it count again.
    for i in 0..4 {
        wait_for(&format!("answer {i} to be no"), &|| !runs(&agents)[i]);
    }
}

#[test]
fn an_agent_the_listing_skipped_is_working_and_is_put_back_as_running() {
    use super::agents::{Agents, Life};
    let home = tempfile::tempdir().unwrap();
    let id = "t-skipped-working";
    let (pid, _) = survivor_as(home.path(), id);
    let _end = EndSession(pid);
    let agents = Agents::open(&home.path().join("yoked")).unwrap();
    let ids = |a: Vec<super::agents::Agent>| a.into_iter().map(|a| a.id).collect::<Vec<_>>();
    assert_eq!(ids(agents.working_in(listed_only_this())), [id]);
    let elsewhere = tempfile::tempdir().unwrap();
    let mut again = Agents::open_listing(elsewhere.path(), listed_only_this).unwrap();
    again.restore(agents.saved().cloned().collect()).unwrap();
    assert_eq!(again.get(id).unwrap().life, Life::Running);
    super::tree::end(pid, None, Duration::ZERO);
    assert!(agents.working_in(listed_only_this()).is_empty());
}

#[test]
fn a_stop_never_says_a_running_agent_ended_while_its_process_is_exiting() {
    use super::agents::{self, Agents};
    let home = tempfile::tempdir().unwrap();
    let id = "t-exiting-stop";
    let (pid, _) = survivor_as(home.path(), id);
    let _end = EndSession(pid);
    let after = Agents::open(&home.path().join("yoked")).unwrap();
    // The kernel gives an exiting process's start and no session.
    let exiting = |p| {
        super::tree::info(p).map(|mut i| {
            i.sid = -1;
            i
        })
    };
    let grace = Duration::from_millis(500);
    let got = agents::stop_reading(after.get(id), grace, listed_only_this, exiting);
    assert_eq!(got, Err(agents::UNREAD));
    let listed = || {
        Some(
            super::tree::listed()?
                .into_iter()
                .filter_map(|p| exiting(p.pid))
                .collect(),
        )
    };
    let got = agents::stop_reading(after.get(id), grace, listed, exiting);
    assert_eq!(got, Err(agents::UNREAD));
    assert!(super::tree::running(pid));
}

#[test]
fn a_stop_ends_what_an_ended_agent_left_though_the_listing_skipped_it() {
    use super::agents::{self, Agents, Life, Outcome};
    for (life, outcome) in [
        (Life::Running, Outcome::Cancelled),
        (Life::Exited, Outcome::AlreadyFinished),
    ] {
        let home = tempfile::tempdir().unwrap();
        let id = "t-skipped-left";
        let (pid, tag) = survivor_as(home.path(), id);
        let mut left = tagged_sleep(home.path(), &tag);
        let _end = EndSession(left.id() as i32);
        let mut agents = Agents::open(&home.path().join("yoked")).unwrap();
        super::tree::end(pid, None, Duration::ZERO);
        agents.set(id, life.clone(), None, None).unwrap();
        let grace = Duration::from_millis(500);
        let got = agents::stop_listing(agents.get(id), grace, listed_only_this);
        let survived = left.try_wait().unwrap().is_none();
        let _ = left.kill();
        let _ = left.wait();
        assert!(!survived, "{life:?}: Stop left it and answered {got:?}");
        assert_eq!(got, Ok((outcome, true)), "{life:?}");
    }
}

#[test]
fn a_stop_that_cant_read_what_an_ended_agent_left_never_says_it_ended() {
    use super::agents::{self, Agents};
    let home = tempfile::tempdir().unwrap();
    let id = "t-unread-left";
    let (pid, tag) = survivor_as(home.path(), id);
    let mut left = tagged_sleep(home.path(), &tag);
    let left_pid = left.id() as i32;
    let _end = EndSession(left_pid);
    let agents = Agents::open(&home.path().join("yoked")).unwrap();
    super::tree::end(pid, None, Duration::ZERO);
    let unread = |p| super::tree::info(p).filter(|_| p != left_pid);
    let grace = Duration::from_millis(500);
    let got = agents::stop_reading(agents.get(id), grace, listed_only_this, unread);
    let survived = left.try_wait().unwrap().is_none();
    let _ = left.kill();
    let _ = left.wait();
    assert!(survived);
    assert_eq!(
        got,
        Err("Stop ended nothing: the node couldn't tell whether something the agent started is still running. Try Stop again.")
    );
}

/// Save agent `id` as having no start time, so its pid alone can't tell its process from another's.
fn without_a_start(home: &Path, id: &str) {
    let file = home.join("yoked/agents/agents.json");
    let mut saved: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    saved[id].as_object_mut().unwrap().remove("started");
    fs::write(&file, saved.to_string()).unwrap();
}

#[test]
fn a_stop_never_ends_a_skipped_process_that_may_not_be_the_agents() {
    use super::agents::{self, Agents};
    let home = tempfile::tempdir().unwrap();
    let id = "t-skipped-no-start";
    let (pid, _) = survivor_as(home.path(), id);
    let _end = EndSession(pid);
    without_a_start(home.path(), id);
    let after = Agents::open(&home.path().join("yoked")).unwrap();
    let grace = Duration::from_millis(500);
    let got = agents::stop_listing(after.get(id), grace, listed_only_this);
    assert_eq!(got, Err(agents::UNREAD));
    assert!(super::tree::running(pid));
}

#[test]
fn an_ended_agent_whose_pid_another_program_has_isnt_listed_as_running() {
    use super::agents::{Agents, Life};
    let home = tempfile::tempdir().unwrap();
    let id = "t-pid-reused";
    let (own, _) = survivor_as(home.path(), id);
    let _end = EndSession(own);
    without_a_start(home.path(), id);
    // In this test's own session, as a program the person runs is in its terminal's.
    let mut other = std::process::Command::new("sleep")
        .arg("60")
        .spawn()
        .unwrap();
    let file = home.path().join("yoked/agents/agents.json");
    let mut saved: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    saved[id]["pid"] = json!(other.id());
    fs::write(&file, saved.to_string()).unwrap();
    // Opened while nothing could be listed, so it keeps its saved life.
    let mut agents = Agents::open_listing(&home.path().join("yoked"), unlisted).unwrap();
    assert_eq!(agents.list()[0].life, Life::Running);
    agents.set_listing(super::tree::listed);
    let life = agents.list()[0].life.clone();
    let _ = other.kill();
    let _ = other.wait();
    assert_eq!(life, Life::Exited);
}

#[test]
fn a_stop_of_an_agent_that_exited_says_so_though_its_pid_cant_be_read() {
    use super::agents::{self, Agents, Life, Outcome};
    let home = tempfile::tempdir().unwrap();
    let id = "t-exited-unread";
    let (pid, _) = survivor_as(home.path(), id);
    let _end = EndSession(pid);
    let mut agents = Agents::open(&home.path().join("yoked")).unwrap();
    agents.set(id, Life::Exited, None, None).unwrap();
    assert_eq!(agents.get(id).unwrap().pid, Some(pid));
    let grace = Duration::from_millis(500);
    let got = agents::stop_reading(agents.get(id), grace, listed_only_this, |_| None);
    assert_eq!(got, Ok((Outcome::AlreadyFinished, true)));
}

#[test]
fn a_start_reusing_the_id_of_a_running_agent_the_listing_skipped_is_refused() {
    let home = tempfile::tempdir().unwrap();
    let id = "t-skipped-reused";
    let (pid, _) = survivor_as(home.path(), id);
    let _end = EndSession(pid);
    let n = agent_node(home.path());
    n.shared.lock().agents.set_listing(listed_only_this);
    let mut c = Client::connected(&n);
    let start = json!({"name": "again", "project": "p1", "folder": home.path(), "prompt": "work", "autonomy": "teammate"});
    let r = c.ask(id, "agent.start", start);
    assert_eq!(body(&r)["error"], MAY_RUN, "{r:?}");
    assert_eq!(n.shared.lock().agents.get(id).unwrap().pid, Some(pid));
}

#[test]
fn global_stop_fails_and_ends_no_agent_when_the_processes_cant_be_listed() {
    let home = tempfile::tempdir().unwrap();
    let pid = survivor(home.path(), "sleep 60\n");
    let _end = EndSession(pid);
    // An id and tag of its own: Stop also ends processes carrying an agent's tag, and a
    // parallel test's untagged `a1` is matched by that bare id.
    let file = home.path().join("yoked/agents/agents.json");
    let mut saved: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    let id = "t-unlisted-global-stop";
    let mut a = saved["a1"].take();
    a["id"] = json!(id);
    a["tag"] = json!(format!("{id}.0123456789abcdef"));
    saved = json!({ id: a });
    fs::write(&file, saved.to_string()).unwrap();
    let k = Arc::new(StandInKitchen::default());
    let n = node(home.path(), k.clone(), Timing::default());
    n.shared.lock().agents.set_listing(unlisted);
    let mut c = Client::connected(&n);
    let r = body(&c.ask("s1", "stop", json!({})));
    assert_eq!(r["ok"], false, "{r:?}");
    // It says the kitchens stopped and the agents didn't.
    assert_eq!(
        r["error"].as_str().unwrap_or_default(),
        "Stopped 1 swarms. Stop ended no agent: this Mac's processes couldn't be listed, so the node can't tell which agents run. Try Stop again.",
        "{r:?}"
    );
    assert!(
        super::tree::running(pid),
        "an agent was ended on a failed listing"
    );
    assert_eq!(life_of(&mut c, id), "running");
    // The kitchens' stop doesn't read the listing, so it still ran.
    assert_eq!(*k.suspended.lock().unwrap(), vec!["k1"]);
    // Tried again once the listing works, Stop ends the agent.
    n.shared.lock().agents.set_listing(super::tree::listed);
    let r = body(&c.ask("s2", "stop", json!({"agents_only": true})));
    assert_eq!(r["ok"], true, "{r:?}");
    assert!(!super::tree::running(pid), "the agent still runs");
}

#[test]
fn the_apps_own_stop_gets_in_and_is_recorded_while_the_processes_cant_be_listed() {
    let home = tempfile::tempdir().unwrap();
    let pid = survivor(home.path(), "sleep 60\n");
    let _end = EndSession(pid);
    let n = node(home.path(), Arc::default(), Timing::default());
    n.shared.lock().agents.set_listing(unlisted);
    // With no agent running the socket has nothing to tell the app's process from.
    assert_eq!(n.shared.lock().agents.running().len(), 1);
    // The node's socket, served on this thread so that the check of who calls fails to list too.
    let l = call::listen(&n.dir).unwrap();
    let dir = n.dir.clone();
    // one-shot: the app's one request, joined below.
    let app = std::thread::spawn(move || {
        crate::node_local::ask(&dir, "stop", json!({"agents_only": true}))
    });
    let (conn, _) = l.accept().unwrap();
    super::tree::with_listing(unlisted, || {
        assert!(super::tree::listed().is_none());
        call::serve_one(conn, &n.shared, Timing::default());
    });
    // The node's own answer to the Stop, not a closed connection.
    assert_eq!(
        app.join().unwrap().unwrap_err(),
        format!(
            "This Mac's Yoke node refused: {}",
            super::agents::UNLISTED_ALL
        )
    );
    assert!(
        n.dir.join("stopped.json").exists(),
        "the Stop wasn't recorded"
    );
}

#[test]
fn global_stop_ends_no_agent_that_may_not_have_started_when_the_processes_cant_be_listed() {
    let home = tempfile::tempdir().unwrap();
    // One saved as running, so the listing is read, beside one that may not have started.
    let id = "t-unlisted-unconfirmed";
    let tag = &format!("{id}.{}", std::process::id());
    unconfirmed(home.path(), id, Some(tag));
    let roster = home.path().join("yoked/agents/agents.json");
    let mut saved: Value = serde_json::from_slice(&fs::read(&roster).unwrap()).unwrap();
    let mut running = saved[id].clone();
    running["id"] = json!("t-unlisted-running");
    running["tag"] = json!("t-unlisted-running.t1");
    running["life"] = json!("running");
    running["pid"] = json!(i32::MAX);
    saved["t-unlisted-running"] = running;
    fs::write(&roster, saved.to_string()).unwrap();
    let mut spawned = tagged_sleep(home.path(), tag);
    let n = node(home.path(), Arc::default(), Timing::default());
    {
        let mut s = n.shared.lock();
        // Opening the node found it had ended; the failed listing below says nothing either way.
        (s.agents.set(
            "t-unlisted-running",
            super::agents::Life::Running,
            None,
            None,
        ))
        .unwrap();
        s.agents.set_listing(unlisted);
    }
    let mut c = Client::connected(&n);
    let r = body(&c.ask("s1", "stop", json!({"agents_only": true})));
    let survived = spawned.try_wait().unwrap().is_none();
    let _ = spawned.kill();
    let _ = spawned.wait();
    assert_eq!(r["error"], super::agents::UNLISTED_ALL, "{r:?}");
    assert!(survived, "an agent was ended on a failed listing");
    assert_eq!(life_of(&mut c, id), "unconfirmed");
}

#[test]
fn global_stop_says_the_listing_failed_when_only_an_agent_that_may_not_have_started_is_saved() {
    let home = tempfile::tempdir().unwrap();
    let id = "t-unlisted-only-unconfirmed";
    let tag = &format!("{id}.{}", std::process::id());
    unconfirmed(home.path(), id, Some(tag));
    let mut spawned = tagged_sleep(home.path(), tag);
    let n = node(home.path(), Arc::default(), Timing::default());
    n.shared.lock().agents.set_listing(unlisted);
    let mut c = Client::connected(&n);
    let r = body(&c.ask("s1", "stop", json!({"agents_only": true})));
    let survived = spawned.try_wait().unwrap().is_none();
    let _ = spawned.kill();
    let _ = spawned.wait();
    assert_eq!(
        r["error"],
        "Stop ended no agent: this Mac's processes couldn't be listed, so the node can't tell which agents run. Try Stop again.",
        "{r:?}"
    );
    assert!(survived, "an agent was ended on a failed listing");
    assert_eq!(life_of(&mut c, id), "unconfirmed");
}

#[test]
fn the_node_records_stopped_an_agent_that_may_not_have_started_once_nothing_of_it_is_left() {
    let home = tempfile::tempdir().unwrap();
    // Nothing carries either one's tag; only the first was saved with a tag of its own.
    unconfirmed(home.path(), "t-gone", Some("t-gone.t1"));
    let roster = home.path().join("yoked/agents/agents.json");
    let mut saved: Value = serde_json::from_str(&fs::read_to_string(&roster).unwrap()).unwrap();
    let mut untagged = saved["t-gone"].clone();
    untagged["id"] = json!("t-untagged");
    untagged.as_object_mut().unwrap().remove("tag");
    saved["t-untagged"] = untagged;
    fs::write(&roster, saved.to_string()).unwrap();
    let n = agent_node(home.path());
    let mut c = Client::connected(&n);
    let life = |c: &mut Client, id: &str| {
        let list = c.ask("l", "agent.list", json!({}));
        let agents = body(&list)["agents"].as_array().unwrap().clone();
        agents.into_iter().find(|a| a["id"] == id).unwrap()["life"].clone()
    };

    let r = c.ask("s1", "agent.stop", json!({"agent": "t-gone"}));
    assert_eq!(body(&r)["result"], "already_finished", "{r:?}");
    // Its Stop has nothing more to end, so it isn't offered again.
    assert_eq!(life(&mut c, "t-gone"), "stopped");

    // Its bare id could be another agent's, so Stop can't tell whether anything of it is left.
    let r = c.ask("s2", "agent.stop", json!({"agent": "t-untagged"}));
    assert_eq!(body(&r)["result"], "unconfirmed", "{r:?}");
    assert_eq!(life(&mut c, "t-untagged"), "unconfirmed");
}

#[test]
fn key_loop_logs_each_change_and_takes_the_key_once_it_reads() {
    use super::key::KeyError;
    let home = tempfile::tempdir().unwrap();
    let n = node(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let key = super::key::for_test();
    let public = key.public().to_string();
    let mut reads = vec![
        Err(KeyError::Failed("not ready".into())),
        Err(KeyError::Failed("not ready".into())),
        Err(KeyError::Locked),
        Err(KeyError::Failed("not ready".into())),
        Ok(key),
    ]
    .into_iter();
    let mut said = Vec::new();
    let quit = AtomicBool::new(false);
    super::key_loop_with(
        &n.shared,
        Duration::from_millis(1),
        &quit,
        &mut || reads.next().expect("read again after the key"),
        &mut |m| said.push(m.to_string()),
    );
    assert_eq!(said, ["not ready", super::server::LOCKED, "not ready"]);
    let s = n.shared.lock();
    assert!(
        matches!(&s.node_key, super::server::KeyState::Ready(k) if k.public() == public),
        "the key is in place"
    );
}

#[test]
fn key_loop_never_puts_back_a_key_an_unpair_replaced_while_it_read() {
    use super::key::KeyError;
    let reads: [fn() -> Result<super::key::NodeKey, KeyError>; 3] = [
        || Ok(super::key::for_test()),
        || Err(KeyError::Locked),
        || Err(KeyError::Failed("not ready".into())),
    ];
    for read in reads {
        let home = tempfile::tempdir().unwrap();
        let n = node(
            home.path(),
            Arc::new(StandInKitchen::default()),
            Timing::default(),
        );
        let replaced = Arc::new(super::key::for_test());
        let fresh = replaced.public().to_string();
        let quit = AtomicBool::new(false);
        let shared = &n.shared;
        let mut said = Vec::new();
        super::key_loop_with(
            shared,
            Duration::from_millis(1),
            &quit,
            &mut || {
                // The unpair lands while the Keychain is read; the read then gives the old key, or
                // says the Keychain is locked or failed.
                let mut s = shared.lock();
                s.set_key(fresh.clone());
                s.node_key = super::server::KeyState::Ready(replaced.clone());
                drop(s);
                read()
            },
            &mut |m| said.push(m.to_string()),
        );
        let s = shared.lock();
        assert_eq!(
            s.signer().unwrap().public(),
            fresh,
            "the new key stays in place"
        );
        assert!(
            said.is_empty(),
            "nothing is said about the old read: {said:?}"
        );
    }
}

#[test]
fn key_loop_quits_promptly_while_it_waits() {
    let home = tempfile::tempdir().unwrap();
    let n = node(
        home.path(),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let quit = AtomicBool::new(false);
    let started = std::time::Instant::now();
    // one-shot: one thread that sets quit once, joined when the scope ends.
    std::thread::scope(|scope| {
        scope.spawn(|| {
            std::thread::sleep(Duration::from_millis(200));
            quit.store(true, Ordering::SeqCst);
        });
        super::key_loop_with(
            &n.shared,
            Duration::from_secs(60),
            &quit,
            &mut || Err(super::key::KeyError::Failed("not ready".into())),
            &mut |_| {},
        );
    });
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "quit after {:?}, not after the 4-minute wait",
        started.elapsed()
    );
}

#[test]
fn an_agent_the_node_may_have_started_before_it_stopped_may_run_while_its_process_does() {
    let agent: super::agents::Agent = serde_json::from_value(json!({
        "id": "a-unsure", "name": "n", "project": "p", "folder": "/f", "runtime": "claude",
        "life": "unconfirmed", "tag": "a-unsure-t1", "at": 0,
    }))
    .unwrap();
    let spawned = super::tree::Proc::tagged(999_993, 1, 999_993, 0, Some("a-unsure-t1"));
    assert!(agent.may_run(std::slice::from_ref(&spawned)));
    assert!(!agent.may_run(&[]));
}

#[test]
fn an_agent_whose_escaped_process_still_runs_may_still_run() {
    let agent: super::agents::Agent = serde_json::from_value(json!({
        "id": "a-escaped", "name": "n", "project": "p", "folder": "/f", "runtime": "claude",
        "life": "running", "pid": 999_990, "at": 0,
    }))
    .unwrap();
    // Its session is gone; one process started for it, in a session of its own, still runs.
    let escaped = super::tree::Proc::tagged(999_991, 1, 999_991, 0, Some("a-escaped"));
    assert!(agent.may_run(std::slice::from_ref(&escaped)));
    assert!(!agent.may_run(&[]));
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
    let app = crate::store::installed_dir(home.path());
    fs::create_dir_all(app.join("rooms")).unwrap();
    let room = "d".repeat(32);
    fs::write(
        app.join("rooms").join("p1.json"),
        json!({"project": "p1", "relay": "https://yoke.is", "room": room}).to_string(),
    )
    .unwrap();

    let store = crate::store::Store::new(app.clone());
    let list = |ids: &[&str]| {
        let all: Vec<Value> = (ids.iter())
            .map(|id| json!({"id": id, "name": id, "folder": "/f", "kitchen": {"host": "local", "name": "k"}}))
            .collect();
        fs::write(
            app.join("projects.json"),
            json!({ "projects": all }).to_string(),
        )
        .unwrap();
        assert_eq!(store.load_projects().unwrap().unwrap().len(), ids.len());
    };
    list(&["p1"]);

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

    let of = |project: &str| {
        let s = n.shared.lock();
        s.follow.room(project).map(str::to_string)
    };
    assert_eq!(
        of("p1").as_ref(),
        Some(&room),
        "its agents' output goes there"
    );
    // A dev build, or a copy with its own YOKE_DATA_DIR, shares this node but not its projects.
    let dev = app.with_file_name("is.yoke.app.dev");
    fs::create_dir_all(dev.join("rooms")).unwrap();
    crate::node_server::follow(&dev, home.path()).unwrap();
    assert_eq!(n.shared.lock().follow.projects.len(), 1, "it still follows");
    assert_eq!(of("p1").as_ref(), Some(&room));

    // Its project removed, but its room not closed yet: the node stops following it all the same,
    // and its agents' output goes nowhere.
    list(&[]);
    crate::node_server::follow(&app, home.path()).unwrap();
    assert!(n.shared.lock().follow.projects.is_empty());
    assert_eq!(of("p1"), None);
    // With no project list, every room is still followed, but no agent's output is sent to one.
    fs::remove_file(app.join("projects.json")).unwrap();
    crate::node_server::follow(&app, home.path()).unwrap();
    assert_eq!(n.shared.lock().follow.projects.len(), 1);
    assert_eq!(of("p1"), None);

    // A room closed: the node stops following it.
    fs::remove_file(app.join("rooms").join("p1.json")).unwrap();
    crate::node_server::follow(&app, home.path()).unwrap();
    assert!(n.shared.lock().follow.projects.is_empty());
}

#[test]
fn a_follow_the_node_didnt_get_is_sent_again_to_the_same_node() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    let home = tempfile::tempdir().unwrap();
    let n = node(
        &home.path().join(".yoke"),
        Arc::new(StandInKitchen::default()),
        Timing::default(),
    );
    let key = Arc::new(super::key::for_test());
    n.shared.lock().node_key = super::server::KeyState::Ready(key.clone());
    let app = crate::store::installed_dir(home.path());
    fs::create_dir_all(app.join("rooms")).unwrap();
    let mut c = Client::connected(&n);
    pair_with(&mut c, "p1", "https://yoke.is", &key.id());

    let (owed, quit, tells) = (
        AtomicBool::new(false),
        AtomicBool::new(false),
        AtomicUsize::new(0),
    );
    let dir = super::contract::dir(home.path());
    let socket = dir.join(super::contract::CALL_SOCKET);
    let aside = dir.join("call.aside");
    let room = "d".repeat(32);
    let follows = || n.shared.lock().follow.projects.contains_key(&room);
    let within = |done: &dyn Fn() -> bool| {
        let until = Instant::now() + Duration::from_secs(20);
        while !done() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(5));
        }
        done()
    };
    // one-shot: ends when the test sets quit.
    let (told_first, failed, was_owed, again) = std::thread::scope(|s| {
        s.spawn(|| {
            let owes = || owed.load(Ordering::SeqCst);
            crate::node_server::tell_each_node(&dir, Duration::from_millis(10), &quit, owes, || {
                let told = crate::node_server::follow_owing(&app, home.path(), &owed).is_ok();
                tells.fetch_add(1, Ordering::SeqCst);
                told
            })
        });
        let told_first = within(&|| tells.load(Ordering::SeqCst) == 1);
        // Sharing starts while the node can't be reached. It is the same node after, on the same
        // socket, so only the failed follow gives a reason to ask it again.
        fs::rename(&socket, &aside).unwrap();
        fs::write(
            app.join("rooms").join("p1.json"),
            json!({"project": "p1", "relay": "https://yoke.is", "room": room}).to_string(),
        )
        .unwrap();
        let failed = crate::node_server::follow_owing(&app, home.path(), &owed).is_err();
        let was_owed = owed.load(Ordering::SeqCst) && !follows();
        fs::rename(&aside, &socket).unwrap();
        let again = within(&|| follows() && !owed.load(Ordering::SeqCst));
        quit.store(true, Ordering::SeqCst);
        (told_first, failed, was_owed, again)
    });
    assert!(told_first, "the node the app opened with is told");
    assert!(failed, "the node can't be reached");
    assert!(was_owed, "so it is owed that follow");
    assert!(again, "and gets it once it can be, which settles it");
}

#[test]
fn a_start_reusing_a_forgotten_id_of_an_agent_that_may_still_run_is_refused() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    let mut c = Client::connected(&n);
    let start = json!({"name": "a1", "project": "p1", "folder": home.path(), "prompt": "work", "autonomy": "teammate"});
    let begun: super::agents::Start = serde_json::from_value(start.clone()).unwrap();
    // As after 14 days: the node restarted while it started the agent, so its record says
    // unconfirmed and its request id is forgotten, but a process the spawn started still runs.
    let tag = n.shared.lock().agents.begin("a1", &begun).unwrap();
    let saved = super::agents::Life::Unconfirmed;
    n.shared
        .lock()
        .agents
        .set("a1", saved.clone(), None, None)
        .unwrap();
    let mut left = tagged_sleep(home.path(), &tag);
    let r = c.ask("a1", "agent.start", start.clone());
    assert_eq!(body(&r)["error"], MAY_RUN, "{r:?}");
    // Untouched, so a Stop still finds it by its tag.
    let a = n.shared.lock().agents.get("a1").cloned().unwrap();
    assert_eq!((a.tag.as_deref(), a.life), (Some(tag.as_str()), saved));
    // When this Mac's processes can't be listed, it may still run.
    left.kill().unwrap();
    left.wait().unwrap();
    n.shared.lock().agents.set_listing(unlisted);
    let r = c.ask("a1", "agent.start", start.clone());
    assert_eq!(body(&r)["error"], MAY_RUN, "{r:?}");
    // Refused, not remembered: once they can be, and nothing of it runs, the same id starts an
    // agent. The first three looks can't, so it is asked for again.
    fn listed_from_the_fourth_look() -> Option<Vec<super::tree::Proc>> {
        use std::sync::atomic::AtomicUsize;
        static LOOKS: AtomicUsize = AtomicUsize::new(0);
        (LOOKS.fetch_add(1, Ordering::SeqCst) >= 3).then(super::tree::listed)?
    }
    n.shared
        .lock()
        .agents
        .set_listing(listed_from_the_fourth_look);
    let r = c.ask_once_ended("a1", "agent.start", &start, &|r| r["error"] == MAY_RUN);
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    assert_ne!(
        n.shared.lock().agents.get("a1").unwrap().tag.as_deref(),
        Some(tag.as_str())
    );
}

/// Pip, whom a message woke once, kept for `m1` when `kept`, with a folder for its node.
fn pip(kept: bool) -> (tempfile::TempDir, Node, Agent) {
    let d = tempfile::tempdir().unwrap();
    let n = node(d.path(), Arc::default(), Timing::default());
    let mut a = an_agent("run-2");
    a.was = vec!["run-1".into()];
    a.autonomy = Some(crate::risk::Autonomy::Teammate);
    n.shared.lock().agents.restore(vec![a.clone()]).unwrap();
    if kept {
        let folder = d.path().join("reserved");
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("node.run-1"), "m1\n").unwrap();
    }
    (d, n, a)
}

/// Pip's call of `tool`, on a thread of its own.
fn pip_calls(
    n: &Node,
    a: &Agent,
    tool: &'static str,
    waits: (Duration, Duration),
) -> std::thread::JoinHandle<Result<Value, String>> {
    let (shared, a) = (n.shared.clone(), a.clone());
    // one-shot: one call, joined by its test.
    std::thread::spawn(move || {
        let params = json!({"title": "Water"});
        super::tasks::ask(&shared, &a, tool, params.as_object().unwrap(), waits)
    })
}

const LONG: (Duration, Duration) = (Duration::from_secs(20), Duration::from_secs(20));

/// The call the app takes for `agents`, once there is one.
fn app_takes(c: &mut Client, agents: &[&str]) -> Value {
    for i in 0..2000 {
        let r = c.ask(&format!("t{i}"), "task.asks", json!({ "agents": agents }));
        if let Some(ask) = body(&r)["asks"].as_array().and_then(|a| a.first()) {
            return ask.clone();
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    panic!("no call came");
}

#[test]
fn a_reserved_agents_call_is_the_apps_to_answer_once() {
    let (_d, n, a) = pip(true);
    let mut c = Client::connected(&n);
    let t = pip_calls(&n, &a, "file_task", LONG);
    // The app knows the agent by the id it had when its person added it.
    let ask = app_takes(&mut c, &["other", "run-1"]);
    assert_eq!(ask["ids"], json!(["run-1", "run-2"]));
    assert_eq!(
        (&ask["tool"], &ask["params"]["title"], &ask["project"]),
        (&json!("file_task"), &json!("Water"), &json!("p1"))
    );
    let r = c.ask("again", "task.asks", json!({"agents": ["run-1"]}));
    assert_eq!(body(&r)["asks"], json!([]), "taken already");
    let said = json!({"ask": ask["id"], "said": {"task": "tt-1"}});
    assert_eq!(
        body(&c.ask("s1", "task.answer", said.clone()))["heard"],
        true
    );
    assert_eq!(t.join().unwrap(), Ok(json!({"task": "tt-1"})));
    assert_eq!(body(&c.ask("s2", "task.answer", said))["heard"], false);

    let t = pip_calls(&n, &a, "claim_task", LONG);
    let ask = app_takes(&mut c, &["run-2"]);
    c.ask(
        "s3",
        "task.answer",
        json!({"ask": ask["id"], "error": "moss has it"}),
    );
    assert_eq!(t.join().unwrap(), Err("moss has it".into()));
}

#[test]
fn a_call_nobody_took_did_nothing_and_one_taken_may_have() {
    let (_d, n, a) = pip(true);
    let short = Duration::from_millis(200);
    let said = pip_calls(&n, &a, "file_task", (short, LONG.1))
        .join()
        .unwrap();
    assert!(said.unwrap_err().contains("nothing was done"));
    let mut c = Client::connected(&n);
    let r = c.ask("late", "task.asks", json!({"agents": ["run-1"]}));
    assert_eq!(
        body(&r)["asks"],
        json!([]),
        "it gave up, so no one does it later"
    );

    let t = pip_calls(&n, &a, "file_task", (Duration::from_secs(2), short));
    app_takes(&mut c, &["run-1"]);
    assert_eq!(t.join().unwrap(), Err(crate::agent_tasks::UNSURE.into()));
}

#[test]
fn an_unreserved_lowered_or_stopped_agent_asks_the_app_nothing() {
    let (_d, n, a) = pip(false);
    let why = pip_calls(&n, &a, "file_task", LONG).join().unwrap();
    assert!(why.unwrap_err().contains("kept for one person"));

    let (d, n, mut a) = pip(true);
    a.autonomy = Some(crate::risk::Autonomy::Apprentice);
    let why = pip_calls(&n, &a, "claim_task", LONG).join().unwrap();
    assert!(why.unwrap_err().starts_with("At Apprentice"));
    a.autonomy = Some(crate::risk::Autonomy::Teammate);
    let t = pip_calls(&n, &a, "file_task", LONG);
    let mut c = Client::connected(&n);
    app_takes(&mut c, &["run-1"]);
    c.ask("stop", "stop", json!({}));
    assert!(t
        .join()
        .unwrap()
        .unwrap_err()
        .contains("may have been done"));
    let why = pip_calls(&n, &a, "file_task", LONG).join().unwrap();
    assert_eq!(why, Err(super::server::STOPPED.into()));
    drop(d);
}

#[test]
fn only_an_agent_is_answered_about_its_persons_tasks() {
    let tools = CountReports::default();
    let params = json!({"title": "x"});
    let params = params.as_object().unwrap();
    let ask = |a: &Agent| agents::answer(a, "r1", "file_task", params, &tools);
    let mut a = an_agent("a1");
    assert!(body(&ask(&a))["error"]
        .as_str()
        .unwrap()
        .contains("file_task"));
    a.role = agents::Role::Concierge;
    let why = body(&ask(&a))["error"].as_str().unwrap().to_string();
    assert!(why.contains("isn't one of this agent's tools"), "{why}");
    let names: Vec<&str> = agents::tools_for(Default::default(), true)
        .iter()
        .map(|t| t.name)
        .collect();
    assert_eq!(names[4..], *crate::agent_tasks::TOOLS);
}

#[test]
fn an_agent_kept_for_a_person_is_offered_their_projects_task_tools() {
    use std::os::unix::fs::PermissionsExt;
    let home = tempfile::tempdir().unwrap();
    for folder in ["bin", "work", "reserved"] {
        fs::create_dir_all(home.path().join(folder)).unwrap();
    }
    let codex = home.path().join("bin/codex");
    fs::write(&codex, TOOL_CODEX).unwrap();
    fs::set_permissions(&codex, fs::Permissions::from_mode(0o755)).unwrap();
    fs::write(home.path().join("reserved/node.t1"), "m1").unwrap();
    let n = node(home.path(), Arc::default(), Timing::default());
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("work");
    let r = Client::connected(&n).ask(
        "t1",
        "agent.start",
        json!({"name": "Pip", "project": "p1", "folder": work, "prompt": "work", "runtime": "codex",
               "autonomy": "teammate"}),
    );
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    assert_eq!(file_when_written(&work.join("ended.txt")), "ended\n");
    let thread: Value =
        serde_json::from_str(&fs::read_to_string(work.join("thread.txt")).unwrap()).unwrap();
    let offered = thread["params"]["dynamicTools"].as_array().unwrap();
    let names: Vec<&str> = (offered.iter())
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    let theirs = [
        "find_task",
        "file_task",
        "comment_task",
        "claim_task",
        "release_task",
    ];
    assert_eq!(names[4..], theirs);
}
