//! `yoked` end to end: against a stand-in relay (a local WebSocket server playing the owner's
//! app through the machine room) and a stand-in kitchen.

use super::frames::{self, Joiner};
use super::kitchen::Kitchen;
use super::server::{Server, Step, STOPPED};
use super::{call, link, Shared};
use crate::bridge::KitchenInfo;
use crate::seal::{RoomKey, Sender};
use serde_json::{json, Value};
use std::fs;
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use tungstenite::{Message, WebSocket};

const ROOM: &str = "m1";
const TOKEN: &str = "test-machine-token";

#[derive(Default)]
struct StandInKitchen {
    suspended: Mutex<Vec<String>>,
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
        Ok(r#"{"agents":[]}"#.into())
    }
    fn suspend(&self, id: &str) -> Result<(), String> {
        self.suspended.lock().unwrap().push(id.into());
        Ok(())
    }
    fn version(&self) -> Option<String> {
        Some("kitchen 0.0.0".into())
    }
}

fn shared(yoke: &Path, kitchen: Arc<StandInKitchen>) -> Arc<Shared> {
    Arc::new(Shared {
        server: Mutex::new(Server::open(yoke, kitchen.version()).unwrap()),
        kitchen,
        key: RoomKey::random(),
        room: ROOM.into(),
    })
}

fn fast() -> link::Timing {
    link::Timing {
        beat: Duration::from_millis(200),
        silence: Duration::from_millis(800),
        first_backoff: Duration::from_millis(50),
        max_backoff: Duration::from_millis(200),
    }
}

type Ws = WebSocket<TcpStream>;

/// The relay's side of one machine socket: checks the auth, says hello.
fn accept(l: &TcpListener) -> Ws {
    let (s, _) = l.accept().unwrap();
    s.set_read_timeout(Some(Duration::from_millis(100)))
        .unwrap();
    let mut ws = tungstenite::accept(s).unwrap();
    let auth = loop {
        match ws.read() {
            Ok(Message::Text(t)) => break serde_json::from_str::<Value>(&t).unwrap(),
            Ok(_) => {}
            Err(tungstenite::Error::Io(_)) => {}
            Err(e) => panic!("{e}"),
        }
    };
    assert_eq!(
        auth,
        json!({"type": "auth", "token": TOKEN, "device": "machine"})
    );
    ws.send(Message::text(json!({"type": "hello"}).to_string()))
        .unwrap();
    ws
}

/// The app's frame, sealed as host, passed through.
fn send(ws: &mut Ws, key: &RoomKey, f: &Value) {
    for body in frames::seal(key, Sender::Host, ROOM, f) {
        ws.send(Message::text(
            json!({"type": "machine", "body": body}).to_string(),
        ))
        .unwrap();
    }
}

/// The next frame from `yoked` that `want` matches, within `wait`.
fn recv(ws: &mut Ws, key: &RoomKey, want: &dyn Fn(&Value) -> bool, wait: Duration) -> Value {
    let until = Instant::now() + wait;
    let mut j = Joiner::default();
    while Instant::now() < until {
        match ws.read() {
            Ok(Message::Text(t)) => {
                let f: Value = serde_json::from_str(&t).unwrap();
                let body = f["body"].as_str().unwrap();
                if let Some(f) = j.add(frames::open(key, Sender::Remote, ROOM, body).unwrap()) {
                    if want(&f) {
                        return f;
                    }
                }
            }
            Ok(_) | Err(tungstenite::Error::Io(_)) => {}
            Err(e) => panic!("{e}"),
        }
    }
    panic!("no matching frame within {wait:?}");
}

fn is(t: &'static str) -> impl Fn(&Value) -> bool {
    move |f| f["t"] == t
}

struct Running {
    quit: Arc<AtomicBool>,
    link: std::thread::JoinHandle<link::End>,
}

/// `yoked`'s watch and link, against the stand-in relay on `l`.
fn start(sh: &Arc<Shared>, l: &TcpListener, timing: link::Timing) -> Running {
    let quit = Arc::new(AtomicBool::new(false));
    let url = format!(
        "ws://127.0.0.1:{}/api/rooms/{ROOM}/ws",
        l.local_addr().unwrap().port()
    );
    let (s, q) = (sh.clone(), quit.clone());
    // one-shot: a test's watch, ended by `quit`.
    std::thread::spawn(move || super::watch_loop(&s, Duration::from_secs(60), &q));
    let (s, q) = (sh.clone(), quit.clone());
    let (_tx, status) = mpsc::channel::<Value>();
    // one-shot: a test's link, ended by `quit`.
    let link = std::thread::spawn(move || {
        let _tx = _tx;
        link::run(s, &url, TOKEN, &timing, &status, &q)
    });
    Running { quit, link }
}

impl Running {
    fn stop(self) -> link::End {
        self.quit.store(true, Ordering::Relaxed);
        self.link.join().unwrap()
    }
}

fn wait_for(what: &str, cond: &dyn Fn() -> bool) {
    let until = Instant::now() + Duration::from_secs(5);
    while !cond() {
        assert!(Instant::now() < until, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_reply_reaches_the_app_within_a_second_and_moves_to_shown_only_after_ack() {
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    fs::create_dir_all(y.join("replies")).unwrap();
    fs::create_dir_all(y.join("outbox/p1")).unwrap();
    let sh = shared(y, Arc::default());
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let run = start(&sh, &l, link::Timing::default());
    let mut ws = accept(&l);
    let key = sh.key.clone();
    send(
        &mut ws,
        &key,
        &json!({"t": "hello", "app": "test", "cursor": 0}),
    );
    let w = recv(&mut ws, &key, &is("welcome"), Duration::from_secs(5));
    assert_eq!(
        (w["protocol"].as_u64(), w["full_read"].as_bool()),
        (Some(1), Some(false))
    );
    assert!(w["kinds"].as_array().unwrap().contains(&json!("stop")));

    let wrote = Instant::now();
    fs::write(y.join("replies/m1.1.md"), "done, see PR").unwrap();
    let ev = recv(&mut ws, &key, &is("event"), Duration::from_secs(2));
    assert!(
        wrote.elapsed() < Duration::from_secs(1),
        "{:?}",
        wrote.elapsed()
    );
    assert_eq!(ev["ev"]["kind"], "reply");
    assert_eq!(ev["ev"]["text"], "done, see PR");
    std::thread::sleep(Duration::from_millis(300));
    assert!(y.join("replies/m1.1.md").exists(), "moved before the ack");

    fs::write(y.join("outbox/p1/a.md"), "@AP please").unwrap();
    let ob = recv(&mut ws, &key, &is("event"), Duration::from_secs(2));
    assert_eq!(
        (ob["ev"]["kind"].as_str(), ob["ev"]["project"].as_str()),
        (Some("outbox"), Some("p1"))
    );
    assert!(y.join("outbox/p1/claimed/a.md").exists());
    send(&mut ws, &key, &json!({"t": "ack", "through": ob["seq"]}));
    wait_for("the ack's moves", &|| {
        y.join("replies/shown/m1.1.md").exists() && y.join("outbox/p1/sent/a.md").exists()
    });
    // Claimed once: no second event for either file.
    assert_eq!(sh.lock().last(), 2);
    assert_eq!(run.stop(), link::End::Quit);
}

#[test]
fn a_restart_loses_no_event_and_replays_from_the_apps_cursor() {
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    fs::create_dir_all(y.join("replies")).unwrap();
    fs::write(y.join("replies/a.md"), "a").unwrap();
    fs::write(y.join("replies/b.md"), "b").unwrap();
    let mut s = Server::open(y, None).unwrap();
    assert_eq!(s.scan().unwrap(), 2);
    drop(s);
    // A file that arrived while yoked was down, and the two still unacked.
    fs::write(y.join("replies/c.md"), "c").unwrap();
    let mut s = Server::open(y, None).unwrap();
    assert_eq!(s.scan().unwrap(), 1, "only the new file is logged");
    let w = s.welcome(1).unwrap();
    assert_eq!(w["full_read"], false);
    let replay: Vec<Value> = s.events_after(1).unwrap();
    let files: Vec<&str> = replay
        .iter()
        .map(|e| e["ev"]["file"].as_str().unwrap())
        .collect();
    assert_eq!(files, vec!["b.md", "c.md"]);
}

#[test]
fn a_cursor_older_than_the_log_needs_a_full_read() {
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    let mut log = super::log::Log::open(&y.join("yoked/log")).unwrap();
    log.append_on(10, json!({})).unwrap();
    log.append_on(10, json!({})).unwrap();
    log.append(json!({})).unwrap();
    drop(log);
    // Opening rotates out the old day.
    let s = Server::open(y, None).unwrap();
    assert_eq!(s.welcome(0).unwrap()["full_read"], true);
    assert_eq!(s.welcome(1).unwrap()["full_read"], true);
    assert_eq!(s.welcome(2).unwrap()["full_read"], false);
}

#[test]
fn stop_refuses_all_but_unstop_peek_and_status_and_survives_a_restart() {
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    let k = Arc::new(StandInKitchen::default());
    let sh = shared(y, k.clone());
    let out = sh.answer(&json!({"t": "req", "kind": "stop", "id": "s1"}));
    assert_eq!(out[0], json!({"t": "accepted", "id": "s1"}));
    assert_eq!(out[1]["state"], "done");
    assert_eq!(*k.suspended.lock().unwrap(), vec!["k1"]);
    drop(sh);

    let mut s = Server::open(y, None).unwrap();
    assert!(s.stopped());
    for kind in ["ticket", "presence", "bd"] {
        let Step::Reply(r) = s
            .handle(&json!({"t": "req", "kind": kind, "id": "x1"}))
            .unwrap()
        else {
            panic!("{kind} ran while stopped");
        };
        assert_eq!(
            (r[0]["state"].as_str(), r[0]["answer"].as_str()),
            (Some("refused"), Some(STOPPED))
        );
    }
    let Step::Reply(r) = s
        .handle(&json!({"t": "req", "kind": "status", "id": "q1"}))
        .unwrap()
    else {
        panic!("status is a read");
    };
    assert_eq!(r[0]["t"], "status");
    // A resent stop gets its stored answer, not a second run.
    let Step::Reply(r) = s
        .handle(&json!({"t": "req", "kind": "stop", "id": "s1"}))
        .unwrap()
    else {
        panic!("s1 ran twice");
    };
    assert_eq!(r[0]["state"], "done");
    assert!(matches!(
        s.handle(&json!({"t": "req", "kind": "unstop", "id": "u1"}))
            .unwrap(),
        Step::Run { .. }
    ));
    assert!(!s.stopped());
    drop(s);
    assert!(!Server::open(y, None).unwrap().stopped());
}

#[test]
fn the_same_frame_over_yoked_call_and_the_relay_gets_the_same_answer_and_runs_once() {
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    let k = Arc::new(StandInKitchen::default());
    let sh = shared(y, k.clone());
    let dir = y.join("yoked");
    let l = call::listen(&dir).unwrap();
    let s = sh.clone();
    // one-shot: a test's call socket, which ends with the process.
    std::thread::spawn(move || call::serve(l, s));
    let relay = TcpListener::bind("127.0.0.1:0").unwrap();
    let run = start(&sh, &relay, link::Timing::default());
    let mut ws = accept(&relay);
    let key = sh.key.clone();

    let stop = json!({"t": "req", "kind": "stop", "id": "req-7"});
    send(&mut ws, &key, &stop);
    let over_relay = recv(&mut ws, &key, &is("answer"), Duration::from_secs(5));

    let body = frames::seal(&key, Sender::Host, ROOM, &stop).remove(0);
    let mut out = Vec::new();
    let code = call::client(&dir, &mut body.as_bytes(), &mut out);
    assert_eq!(code, 0);
    let over_call: Vec<Value> = String::from_utf8(out)
        .unwrap()
        .lines()
        .map(|b| frames::open(&key, Sender::Remote, ROOM, b).unwrap())
        .collect();
    assert_eq!(over_call, vec![over_relay.clone()]);
    assert_eq!(over_relay["state"], "done");
    assert_eq!(k.suspended.lock().unwrap().len(), 1, "req-7 ran twice");

    // A hello over yoked call gets the welcome and the events since its cursor.
    fs::create_dir_all(y.join("replies")).unwrap();
    fs::write(y.join("replies/r.md"), "hi").unwrap();
    wait_for("the reply logged", &|| sh.lock().last() == 1);
    let hello = frames::seal(
        &key,
        Sender::Host,
        ROOM,
        &json!({"t": "hello", "cursor": 0}),
    )
    .remove(0);
    let mut out = Vec::new();
    assert_eq!(call::client(&dir, &mut hello.as_bytes(), &mut out), 0);
    let got: Vec<Value> = String::from_utf8(out)
        .unwrap()
        .lines()
        .map(|b| frames::open(&key, Sender::Remote, ROOM, b).unwrap())
        .collect();
    assert_eq!(got[0]["t"], "welcome");
    assert_eq!(got[1]["ev"]["file"], "r.md");
    run.stop();
}

#[test]
fn yoked_call_refuses_frames_not_sealed_by_the_owners_app() {
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    let k = Arc::new(StandInKitchen::default());
    let sh = shared(y, k.clone());
    let dir = y.join("yoked");
    let l = call::listen(&dir).unwrap();
    let s = sh.clone();
    // one-shot: a test's call socket, which ends with the process.
    std::thread::spawn(move || call::serve(l, s));
    let mode = fs::metadata(call::socket_path(&dir)).unwrap();
    assert_eq!(
        std::os::unix::fs::PermissionsExt::mode(&mode.permissions()) & 0o777,
        0o600
    );

    let ticket = json!({"t": "req", "kind": "unstop", "id": "u9"});
    // Unsealed, and sealed as the machine side (an agent on that Mac replaying yoked's frames).
    let machine = frames::seal(&sh.key, Sender::Remote, ROOM, &ticket).remove(0);
    for frame in [ticket.to_string(), machine] {
        let mut out = Vec::new();
        assert_eq!(
            call::client(&dir, &mut frame.as_bytes(), &mut out),
            call::REFUSED
        );
        assert!(out.is_empty());
    }
    assert!(
        sh.lock()
            .handle(&json!({"t": "req", "kind": "unstop", "id": "u9"}))
            .is_ok_and(|s| matches!(s, Step::Run { .. })),
        "a refused frame must not have taken the id"
    );
}

#[test]
fn yoked_call_exits_3_when_no_yoked_runs() {
    let d = tempfile::tempdir().unwrap();
    let mut out = Vec::new();
    assert_eq!(
        call::client(d.path(), &mut "frame".as_bytes(), &mut out),
        call::NOT_RUNNING
    );
}

#[test]
fn beats_go_out_and_a_silent_link_is_dropped_and_dialled_again() {
    let d = tempfile::tempdir().unwrap();
    let sh = shared(d.path(), Arc::default());
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let t = fast();
    let run = start(&sh, &l, t.clone());
    let mut ws = accept(&l);
    let key = sh.key.clone();
    let first = Instant::now();
    recv(&mut ws, &key, &is("beat"), Duration::from_secs(2));
    recv(&mut ws, &key, &is("beat"), Duration::from_secs(2));
    let two = first.elapsed();
    assert!(two >= t.beat && two < t.beat * 4, "two beats took {two:?}");
    // The relay stops answering (no pongs, no frames): yoked gives the link up and dials again.
    let silent = Instant::now();
    let again = accept(&l);
    let gap = silent.elapsed();
    assert!(
        gap >= t.silence - Duration::from_millis(100),
        "redialled after {gap:?}"
    );
    assert!(
        gap < t.silence + Duration::from_secs(2),
        "redialled after {gap:?}"
    );
    drop((ws, again));
    run.stop();
}

#[test]
fn a_revoked_token_ends_the_link() {
    let d = tempfile::tempdir().unwrap();
    let sh = shared(d.path(), Arc::default());
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let run = start(&sh, &l, fast());
    let mut ws = accept(&l);
    ws.close(Some(tungstenite::protocol::CloseFrame {
        code: link::CLOSE_REVOKED.into(),
        reason: "".into(),
    }))
    .unwrap();
    let until = Instant::now() + Duration::from_secs(5);
    while !run.link.is_finished() {
        let _ = ws.read();
        assert!(Instant::now() < until, "the link didn't end");
    }
    assert_eq!(run.link.join().unwrap(), link::End::Revoked);
}
