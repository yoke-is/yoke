//! What of an agent's output leaves this Mac, and from where in it: only that of a project the
//! node follows and the server has, and only what was written since the node began to follow it.

use super::*;
use std::collections::BTreeMap;
use std::sync::Mutex;

/// A part the server received: whose, for which project, from where, and the text.
type Got = (String, String, u64, String);

/// A stand-in server, on a thread that ends with this. It takes every part, and answers an attach
/// with what `answers` holds for the project: `live`, or why it is refused. Without one, nothing.
struct Relay {
    url: String,
    answers: Arc<Mutex<BTreeMap<String, &'static str>>>,
    /// Frames to send on the control connection.
    say: Arc<Mutex<Vec<Value>>>,
    /// Set while no control connection is taken.
    away: Arc<AtomicBool>,
    got: Arc<Mutex<Vec<Got>>>,
    quit: Arc<AtomicBool>,
}

impl Relay {
    fn new(key: &str) -> Relay {
        let (l, url) = stand_in_server();
        let r = Relay {
            url,
            answers: Arc::default(),
            say: Arc::default(),
            away: Arc::default(),
            got: Arc::default(),
            quit: Arc::default(),
        };
        let (answers, say, away) = (r.answers.clone(), r.say.clone(), r.away.clone());
        let (got, quit, node) = (r.got.clone(), r.quit.clone(), key.to_string());
        l.set_nonblocking(true).unwrap();
        // one-shot: ends when the test drops the server.
        std::thread::spawn(move || {
            while !quit.load(Ordering::SeqCst) {
                let Ok((tcp, _)) = l.accept() else {
                    std::thread::sleep(Duration::from_millis(10));
                    continue;
                };
                let (answers, say, away) = (answers.clone(), say.clone(), away.clone());
                let (got, quit, node) = (got.clone(), quit.clone(), node.clone());
                // one-shot: ends with its connection.
                std::thread::spawn(move || {
                    let _ = serve(tcp, &node, &answers, &say, &away, &got, &quit);
                });
            }
        });
        r
    }

    fn answer(&self, room: &str, answer: &'static str) {
        self.answers.lock().unwrap().insert(room.into(), answer);
    }

    fn of(&self, agent: &str) -> Vec<(String, u64, String)> {
        let got = self.got.lock().unwrap();
        let theirs = got.iter().filter(|g| g.0 == agent);
        theirs.map(|g| (g.1.clone(), g.2, g.3.clone())).collect()
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.quit.store(true, Ordering::SeqCst);
    }
}

fn serve(
    tcp: std::net::TcpStream,
    node: &str,
    answers: &Mutex<BTreeMap<String, &'static str>>,
    say: &Mutex<Vec<Value>>,
    away: &AtomicBool,
    got: &Mutex<Vec<Got>>,
    quit: &AtomicBool,
) -> Option<()> {
    tcp.set_nonblocking(false).ok()?;
    tcp.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
    let mut path = String::new();
    let mut ws = tungstenite::accept_hdr(tcp, |r: &tungstenite::handshake::server::Request, a| {
        path = r.uri().to_string();
        Ok(a)
    })
    .ok()?;
    let control = path.starts_with("/api/nodes/connect");
    if control && away.load(Ordering::SeqCst) {
        return None;
    }
    let post =
        |ws: &mut ServerSide, v: Value| ws.send(tungstenite::Message::text(v.to_string())).ok();
    post(&mut ws, json!({"type": "challenge", "nonce": "nonce-1"}))?;
    ws.read().ok()?;
    post(
        &mut ws,
        json!({"type": "hello", "node": node, "ping_ms": 100, "offline_ms": 5000, "part_bytes": 1 << 20}),
    )?;
    ws.get_ref()
        .set_read_timeout(Some(Duration::from_millis(20)))
        .ok()?;
    while !quit.load(Ordering::SeqCst) && !(control && away.load(Ordering::SeqCst)) {
        if control {
            for v in std::mem::take(&mut *say.lock().unwrap()) {
                post(&mut ws, v)?;
            }
        }
        match ws.read() {
            Ok(tungstenite::Message::Binary(b)) => {
                let nl = b.iter().position(|&c| c == b'\n')?;
                let h: Value = serde_json::from_slice(&b[..nl]).ok()?;
                let text = |k: &str| h[k].as_str().unwrap_or_default().to_string();
                got.lock().unwrap().push((
                    text("agent"),
                    text("project"),
                    h["offset"].as_u64()?,
                    String::from_utf8_lossy(&b[nl + 1..]).into(),
                ));
                post(&mut ws, json!({"type": "ack", "bytes": b.len()}))?;
            }
            Ok(tungstenite::Message::Text(t)) => {
                let v: Value = serde_json::from_str(&t).ok()?;
                let project = v["project"].as_str().unwrap_or_default();
                let answer = answers.lock().unwrap().get(project).copied();
                match answer.filter(|_| v["type"] == "attach") {
                    Some("live") => post(
                        &mut ws,
                        json!({"type": "live", "project": project, "seq": 0}),
                    )?,
                    Some(reason) => post(
                        &mut ws,
                        json!({"type": "detached", "project": project, "reason": reason}),
                    )?,
                    None => {}
                }
            }
            Err(tungstenite::Error::Io(e)) if e.kind() == std::io::ErrorKind::WouldBlock => {}
            Err(_) => return None,
            Ok(_) => {}
        }
    }
    Some(())
}

/// A paired node with both its connections up, whose agents only write to their output files.
struct Sender {
    n: Node,
    c: Client,
    relay: Relay,
    quit: Arc<AtomicBool>,
    asked: u32,
    _home: tempfile::TempDir,
}

/// The project whose agent `z` is always sent: once a part of it arrives, everything before it in
/// the node's list was passed over, as the node looks at its agents in the order of their ids.
const SEEN: (&str, &str) = ("seen", "ffffffffffffffffffffffffffffffff");

impl Sender {
    fn new() -> Sender {
        let home = tempfile::tempdir().unwrap();
        let n = node(home.path(), Arc::default(), Timing::default());
        let key = Arc::new(super::super::key::for_test());
        n.shared.lock().node_key = super::super::server::KeyState::Ready(key.clone());
        let relay = Relay::new(&key.id());
        relay.answer(SEEN.1, "live");
        let mut c = Client::connected(&n);
        pair_with(&mut c, "p1", &relay.url, &key.id());
        let quit = Arc::new(AtomicBool::new(false));
        let waits = super::super::uplink::Waits {
            drop: (Duration::from_millis(50), Duration::from_millis(100)),
            ..Default::default()
        };
        let (s, q) = (n.shared.clone(), quit.clone());
        // one-shot: ends when the test drops this.
        std::thread::spawn(move || super::super::uplink::uplink_with(&s, &q, waits));
        let (s, q) = (n.shared.clone(), quit.clone());
        // one-shot: ends when the test drops this.
        std::thread::spawn(move || super::super::data::data_with(&s, &q, waits));
        let mut d = Sender {
            n,
            c,
            relay,
            quit,
            asked: 0,
            _home: home,
        };
        d.agent("z", SEEN.0);
        d
    }

    /// The app tells the node to follow exactly these: each project's id in the app, and its room.
    fn follow(&mut self, projects: &[(&str, &str)]) {
        self.asked += 1;
        let all: Vec<_> = projects.iter().chain([&SEEN]).collect();
        let rooms: Vec<&str> = all.iter().map(|p| p.1).collect();
        let ids: BTreeMap<&str, &str> = all.iter().map(|p| (p.1, p.0)).collect();
        let r = self.c.ask(
            &format!("f{}", self.asked),
            "node.follow",
            json!({"projects": rooms, "project_ids": ids}),
        );
        assert_eq!(body(&r)["ok"], true, "{r:?}");
    }

    fn agent(&mut self, id: &str, project: &str) {
        agent(&self.n, id, project);
    }

    fn write(&self, id: &str, text: &str) {
        write(&self.n, id, text);
    }

    /// The node stops and starts again on its own folder, while the app stays open and isn't told.
    fn restart(&mut self) {
        self.cut();
        let key = match &self.n.shared.lock().node_key {
            super::super::server::KeyState::Ready(k) => k.clone(),
            _ => panic!("the node had its key"),
        };
        let n = node(self._home.path(), Arc::default(), Timing::default());
        n.shared.lock().node_key = super::super::server::KeyState::Ready(key);
        self.c = Client::connected(&n);
        self.n = n;
        self.quit = Arc::new(AtomicBool::new(false));
        let waits = super::super::uplink::Waits {
            drop: (Duration::from_millis(50), Duration::from_millis(100)),
            ..Default::default()
        };
        let (s, q) = (self.n.shared.clone(), self.quit.clone());
        // one-shot: ends when the test drops this.
        std::thread::spawn(move || super::super::uplink::uplink_with(&s, &q, waits));
        let (s, q) = (self.n.shared.clone(), self.quit.clone());
        // one-shot: ends when the test drops this.
        std::thread::spawn(move || super::super::data::data_with(&s, &q, waits));
    }

    /// End both connections. From here the server has only what the test says it has.
    fn cut(&self) -> super::super::pairing::Paired {
        let shared = &self.n.shared;
        // Up first, so neither is still connecting and says otherwise later.
        wait_for("the connection", &|| shared.lock().live.is_some());
        self.quit.store(true, Ordering::SeqCst);
        wait_for("the connection to end", &|| shared.lock().live.is_none());
        super::super::pairing::Paired::unverified(&self.n.dir).unwrap()
    }

    /// Wait until the node has looked at every agent's output again, and sent what it would.
    fn looked(&self) {
        // Twice: it may have listed the agents just before this was called.
        for _ in 0..2 {
            let had = self.relay.of("z").len();
            self.write("z", ".");
            wait_for("the node to look at every agent", &|| {
                self.relay.of("z").len() > had
            });
        }
    }

    /// Everything the server had of `id`, each part's room, offset and text.
    fn sent(&self, id: &str, all: &[(&str, u64, &str)]) {
        let all: Vec<_> = (all.iter())
            .map(|(room, offset, text)| (room.to_string(), *offset, text.to_string()))
            .collect();
        assert_eq!(self.relay.of(id), all);
    }

    fn arrives(&self, id: &str, room: &str, offset: u64, text: &str) {
        wait_for(&format!("{text:?} of {id}"), &|| {
            self.relay.of(id).last() == Some(&(room.to_string(), offset, text.to_string()))
        });
    }
}

/// An agent of the app's project `project`, with no output yet.
pub(super) fn agent(n: &Node, id: &str, project: &str) {
    let start: super::super::agents::Start = serde_json::from_value(
        json!({"name": id, "project": project, "folder": "/f", "prompt": "work", "autonomy": "teammate"}),
    )
    .unwrap();
    let mut s = n.shared.lock();
    let out = s.agents.output(id);
    s.agents.begin(id, &start).unwrap();
    fs::create_dir_all(out.parent().unwrap()).unwrap();
    // As a start opens it: what is there stays.
    let mut f = fs::OpenOptions::new();
    f.create(true).append(true).open(out).unwrap();
}

pub(super) fn write(n: &Node, id: &str, text: &str) {
    use std::io::Write;
    let out = n.shared.lock().agents.output(id);
    let mut f = fs::OpenOptions::new().append(true).open(out).unwrap();
    f.write_all(text.as_bytes()).unwrap();
}

impl Drop for Sender {
    fn drop(&mut self) {
        self.quit.store(true, Ordering::SeqCst);
    }
}

fn room(c: char) -> String {
    c.to_string().repeat(32)
}

#[test]
fn an_agent_the_app_starts_sends_its_output_as_its_projects_room() {
    let mut d = Sender::new();
    let a = room('a');
    d.relay.answer(&a, "live");
    d.follow(&[("01APP", &a)]);
    d.agent("a-local", "01LOCAL");
    d.agent("b", "01APP");
    d.write("a-local", "stays here");
    d.write("b", "goes");
    d.arrives("b", &a, 0, "goes");
    d.looked();
    assert_eq!(d.relay.of("a-local"), [], "a project only this Mac has");
}

#[test]
fn only_what_is_written_since_the_node_began_to_follow_goes() {
    let mut d = Sender::new();
    let a = room('a');
    d.relay.answer(&a, "live");
    d.agent("b", "01APP");
    d.write("b", "before,");
    d.follow(&[("01APP", &a)]);
    d.looked();
    assert_eq!(d.relay.of("b"), []);
    d.write("b", "after");
    d.arrives("b", &a, 7, "after");
    // A restarted node starts from what is saved.
    let saved = super::super::uplink::Follow::read(&d.n.dir);
    assert_eq!(saved, d.n.shared.lock().follow);
}

#[test]
fn an_agent_with_an_earlier_ones_id_sends_none_of_the_earlier_ones_output() {
    let mut d = Sender::new();
    let a = room('a');
    d.relay.answer(&a, "live");
    d.agent("b", "01APP");
    d.write("b", "the earlier one's");
    d.follow(&[("01APP", &a)]);
    d.agent("b", "01APP");
    d.write("b", "new");
    d.arrives("b", &a, 0, "new");
    d.sent("b", &[(&a, 0, "new")]);
}

/// The message can come from another project, whose people alone may read the answer.
#[test]
fn an_agent_a_message_woke_sends_none_of_its_output() {
    let mut d = Sender::new();
    let a = room('a');
    d.follow(&[("01APP", &a)]);
    d.agent("b", "01APP");
    let mut s = d.n.shared.lock();
    let now = super::super::pairing::Paired::unverified(&d.n.dir).unwrap();
    s.live = Some((now.clone(), [a.clone()].into()));
    let mut b = s.agents.get("b").unwrap().clone();
    assert_eq!(s.sends(&now, &b), Some((a, 0)));
    b.was.push("earlier".into());
    assert_eq!(s.sends(&now, &b), None);
}

#[test]
fn what_the_server_said_in_another_pairing_sends_nothing() {
    let mut d = Sender::new();
    let a = room('a');
    d.follow(&[("01APP", &a)]);
    d.agent("b", "01APP");
    let mut s = d.n.shared.lock();
    let b = s.agents.get("b").unwrap().clone();
    let now = super::super::pairing::Paired::unverified(&d.n.dir).unwrap();
    let mut other = now.clone();
    other.user = "user_other".into();
    s.live = Some((other, [a.clone()].into()));
    assert_eq!(s.sends(&now, &b), None);
    s.live = Some((now.clone(), [a.clone()].into()));
    assert_eq!(s.sends(&now, &b), Some((a, 0)));
}

#[test]
fn nothing_goes_until_the_server_has_the_project() {
    let mut d = Sender::new();
    let (a, b) = (room('a'), room('b'));
    d.relay.answer(&b, "no_project");
    d.follow(&[("01SLOW", &a), ("01NOT", &b)]);
    d.agent("a", "01SLOW");
    d.agent("b", "01NOT");
    d.write("a", "waits");
    d.write("b", "stays,");
    d.looked();
    // Told again, as at every launch: what it has yet to send isn't lost.
    d.follow(&[("01SLOW", &a)]);
    d.looked();
    assert_eq!(d.relay.of("a"), [], "the server hasn't answered");
    assert_eq!(d.relay.of("b"), [], "the server has no such project");
    let live = json!({"type": "live", "project": a, "seq": 0});
    d.relay.say.lock().unwrap().push(live);
    d.arrives("a", &a, 0, "waits");
    // The server has it by now: what was written while it didn't stays.
    d.relay.answer(&b, "live");
    d.follow(&[("01SLOW", &a), ("01NOT", &b)]);
    d.looked();
    d.write("b", "goes");
    d.arrives("b", &b, 6, "goes");
    d.sent("b", &[(&b, 6, "goes")]);
}

#[test]
fn nothing_goes_once_the_server_takes_the_project_away_or_cant_be_asked() {
    let mut d = Sender::new();
    let a = room('a');
    d.relay.answer(&a, "live");
    d.follow(&[("01APP", &a)]);
    d.agent("b", "01APP");
    d.write("b", "one,");
    d.arrives("b", &a, 0, "one,");

    // The control connection is down, so whether the server still has it isn't known.
    d.relay.away.store(true, Ordering::SeqCst);
    wait_for("the node to notice", &|| {
        d.n.shared.lock().uplink["state"] == "offline"
    });
    d.write("b", "two,");
    std::thread::sleep(Duration::from_millis(600));
    assert_eq!(d.relay.of("b").len(), 1);
    d.relay.away.store(false, Ordering::SeqCst);
    d.arrives("b", &a, 4, "two,");

    d.relay
        .say
        .lock()
        .unwrap()
        .push(json!({"type": "detached", "project": a, "reason": "not_member"}));
    wait_for("the node to stop following", &|| {
        !d.n.shared.lock().follow.projects.contains_key(&a)
    });
    d.write("b", "three,");
    d.looked();
    // Let in again, and followed again as at the next launch.
    d.follow(&[("01APP", &a)]);
    d.looked();
    assert_eq!(d.relay.of("b").len(), 2);
    d.write("b", "four");
    d.arrives("b", &a, 14, "four");
    d.sent("b", &[(&a, 0, "one,"), (&a, 4, "two,"), (&a, 14, "four")]);
}

#[test]
fn what_is_written_while_a_project_isnt_followed_never_goes() {
    let mut d = Sender::new();
    let a = room('a');
    d.relay.answer(&a, "live");
    d.follow(&[("01APP", &a)]);
    d.agent("b", "01APP");
    d.write("b", "one,");
    d.arrives("b", &a, 0, "one,");
    d.follow(&[]);
    d.write("b", "two,");
    d.looked();
    d.follow(&[("01APP", &a)]);
    d.looked();
    assert_eq!(d.relay.of("b").len(), 1, "nor once it is followed again");
    d.write("b", "three");
    d.arrives("b", &a, 8, "three");
    d.sent("b", &[(&a, 0, "one,"), (&a, 8, "three")]);
}

#[test]
fn a_project_that_moves_sends_its_new_room_only_what_is_written_since() {
    let mut d = Sender::new();
    let (a, b) = (room('a'), room('b'));
    d.relay.answer(&b, "live");
    d.follow(&[("01APP", &a)]);
    d.agent("b", "01APP");
    // The old room never answers, so this is still to be sent when the project moves.
    d.write("b", "old,");
    d.looked();
    d.follow(&[("01APP", &b)]);
    d.looked();
    assert_eq!(d.relay.of("b"), []);
    d.write("b", "new");
    d.arrives("b", &b, 4, "new");
    // The room now serves another project: this one's agents have none.
    d.follow(&[("01OTHER", &b)]);
    d.write("b", ",later");
    d.looked();
    d.sent("b", &[(&b, 4, "new")]);
}

#[test]
fn another_account_gets_nothing_until_followed_and_nothing_from_before() {
    let mut d = Sender::new();
    let a = room('a');
    d.follow(&[("01APP", &a)]);
    d.agent("b", "01APP");
    d.write("b", "the first person's,");
    d.looked();
    d.relay.answer(&a, "live");

    let r = d.c.ask("u1", "node.unpaired", json!({}));
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    let node = d.n.shared.lock().signer().unwrap().id();
    for (method, params) in [
        (
            "node.pair",
            json!({"server": d.relay.url, "user": "user_xyz", "nonce": "E".repeat(43)}),
        ),
        (
            "node.paired",
            json!({"server": d.relay.url, "user": "user_xyz", "node": node}),
        ),
    ] {
        let r = d.c.ask(&method.replace('.', "-"), method, params);
        assert_eq!(body(&r)["ok"], true, "{r:?}");
    }
    wait_for("the project to be live for the second person", &|| {
        d.n.shared.lock().uplink["projects"][&a]["live"] == true
    });
    d.write("b", "between,");
    std::thread::sleep(Duration::from_millis(600));
    assert_eq!(d.relay.of("b"), [], "not followed in this pairing yet");
    d.follow(&[("01APP", &a)]);
    d.looked();
    assert_eq!(d.relay.of("b"), []);
    d.write("b", "the second's");
    d.arrives("b", &a, 27, "the second's");
    d.sent("b", &[(&a, 27, "the second's")]);
}

#[test]
fn what_is_written_while_the_apps_project_list_cant_be_read_goes_once_it_can() {
    let mut d = Sender::new();
    let a = room('a');
    d.relay.answer(&a, "live");
    let app = tempfile::tempdir().unwrap();
    let store = crate::store::Store::new(app.path().to_path_buf());
    let kitchen = crate::store::KitchenRef {
        host: "local".into(),
        name: "alpha".into(),
    };
    let id = store.add_project("Demo", "/f", kitchen).unwrap().id;
    let saved = crate::room::path(app.path(), &id);
    fs::create_dir_all(saved.parent().unwrap()).unwrap();
    let server = "https://yoke.is";
    fs::write(&saved, json!({"room": a, "relay": server}).to_string()).unwrap();
    // As the app tells the node, from its own files. `z` has a project apart from the list.
    let mut asked = 0;
    let mut tell = |d: &mut Sender| {
        let mut rooms = crate::node_server::hosted_rooms(app.path(), server);
        assert_eq!(rooms, [a.as_str()], "followed all along");
        let mut ids = crate::node_server::project_ids(app.path(), &rooms);
        rooms.push(SEEN.1.into());
        ids.insert(SEEN.1.into(), SEEN.0.into());
        asked += 1;
        let r = d.c.ask(
            &format!("t{asked}"),
            "node.follow",
            json!({"projects": rooms, "project_ids": ids}),
        );
        assert_eq!(body(&r)["ok"], true, "{r:?}");
    };
    d.agent("b", &id);
    d.write("b", "before,");
    tell(&mut d);
    d.write("b", "one,");
    d.arrives("b", &a, 7, "one,");

    let list = app.path().join("projects.json");
    let whole = fs::read(&list).unwrap();
    fs::remove_file(&list).unwrap();
    tell(&mut d);
    d.write("b", "two,");
    d.agent("c", &id);
    d.write("c", "began meanwhile");
    d.looked();
    // Cut short, and told again: still nothing goes, and no place is lost.
    fs::write(&list, &whole[..whole.len() / 2]).unwrap();
    tell(&mut d);
    d.looked();
    d.sent("b", &[(&a, 7, "one,")]);
    d.sent("c", &[]);
    // A node that restarts now has it saved.
    let kept = super::super::uplink::Follow::read(&d.n.dir);
    assert_eq!(kept, d.n.shared.lock().follow);

    fs::write(&list, &whole).unwrap();
    tell(&mut d);
    d.arrives("b", &a, 11, "two,");
    d.arrives("c", &a, 0, "began meanwhile");
    d.sent("b", &[(&a, 7, "one,"), (&a, 11, "two,")]);
}

#[test]
fn a_room_that_comes_back_as_another_project_sends_only_what_is_written_since() {
    let mut d = Sender::new();
    let a = room('a');
    d.relay.answer(&a, "live");
    d.follow(&[("01APP", &a)]);
    d.agent("b", "01APP");
    d.agent("c", "01OTHER");
    d.write("c", "before,");
    let r = d.c.ask(
        "unnamed",
        "node.follow",
        json!({"projects": [&a, SEEN.1], "project_ids": {SEEN.1: SEEN.0}}),
    );
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    d.write("b", "stays,");
    d.write("c", "meanwhile,");
    d.follow(&[("01OTHER", &a)]);
    d.looked();
    d.sent("c", &[]);
    d.write("c", "after");
    d.arrives("c", &a, 17, "after");
    d.sent("b", &[]);
}

/// Agent `b`, as the node lists it before reading its output.
fn listed(shared: &Shared, p: &super::super::pairing::Paired) -> super::super::data::Sending {
    let mut all = super::super::data::sending(shared, p);
    all.retain(|(agent, ..)| agent.id == "b");
    assert_eq!(all.len(), 1);
    all.remove(0)
}

#[test]
fn a_part_read_as_its_project_stops_going_there_isnt_sent() {
    use super::super::data::{read_part, Part, Sent};
    let mut d = Sender::new();
    let (a, b) = (room('a'), room('b'));
    d.follow(&[("01APP", &a)]);
    d.agent("b", "01APP");
    d.write("b", "text");
    let p = d.cut();
    let shared = d.n.shared.clone();
    let live = || shared.lock().live = Some((p.clone(), [a.clone(), b.clone()].into()));
    let listed = || listed(&shared, &p);
    let none = d.n.dir.join("nothing sent");
    let read = |next| {
        let mut sent = Sent::read(&none, &p);
        read_part(&shared, &none, &p, &mut sent, 1 << 20, next).unwrap()
    };
    live();
    let part = Part {
        agent: "b".into(),
        tag: listed().0.tag,
        project: a.clone(),
        channel: None,
        offset: 0,
        bytes: b"text".to_vec(),
    };
    assert_eq!(read(listed()), Some(part), "nothing changed");

    // Each of these comes after the agent was listed.
    let next = listed();
    shared.lock().live = None;
    assert_eq!(read(next), None, "the server can't be asked");
    live();
    let next = listed();
    d.follow(&[("01APP", &b)]);
    assert_eq!(read(next), None, "moved");
    d.write("b", "more");
    let next = listed();
    d.follow(&[]);
    assert_eq!(read(next), None, "unfollowed");
    d.follow(&[("01APP", &a)]);
    d.write("b", "last");
    let next = listed();
    d.agent("b", "01APP");
    d.write("b", "another agent's, and longer");
    assert_eq!(read(next), None, "another agent has its id");
}

#[test]
fn a_part_listed_for_an_agent_isnt_read_from_a_later_one_with_its_id() {
    use super::super::data::{read_part, Sent};
    let mut d = Sender::new();
    let a = room('a');
    d.follow(&[("01APP", &a)]);
    let p = d.cut();
    let shared = d.n.shared.clone();
    shared.lock().live = Some((p.clone(), [a.clone()].into()));
    let listed = || listed(&shared, &p);
    // Both began after the node followed the project, so both go to one room, from 0: only
    // their tags tell them apart.
    d.agent("b", "01APP");
    let earlier = listed();
    d.agent("b", "01APP");
    d.write("b", "the later one's");
    let later = listed();
    assert_eq!(earlier.1, later.1);
    let none = d.n.dir.join("nothing sent");
    let read = |next| {
        let mut sent = Sent::read(&none, &p);
        read_part(&shared, &none, &p, &mut sent, 1 << 20, next).unwrap()
    };
    assert_eq!(read(earlier), None, "listed for the earlier agent");
    assert_eq!(read(later).unwrap().bytes, b"the later one's");
}

#[test]
fn a_part_read_as_everything_stops_isnt_sent() {
    use super::super::data::{read_part, Sent};
    let mut d = Sender::new();
    let a = room('a');
    d.follow(&[("01APP", &a)]);
    d.agent("b", "01APP");
    d.write("b", "text");
    let p = d.cut();
    let shared = d.n.shared.clone();
    shared.lock().live = Some((p.clone(), [a.clone()].into()));
    let none = d.n.dir.join("nothing sent");
    let read = |next| {
        let mut sent = Sent::read(&none, &p);
        read_part(&shared, &none, &p, &mut sent, 1 << 20, next).unwrap()
    };

    let next = listed(&shared, &p);
    d.c.ask("s1", "stop", json!({}));
    assert!(shared.lock().stopped());
    assert_eq!(read(next), None, "stopped after the agent was listed");
    d.c.ask("s2", "resume", json!({}));
    assert_eq!(read(listed(&shared, &p)).unwrap().bytes, b"text");
}

#[test]
fn a_restarted_node_sends_nothing_until_the_app_says_again_what_it_follows() {
    let mut d = Sender::new();
    let a = room('a');
    d.relay.answer(&a, "live");
    d.follow(&[("01APP", &a)]);
    d.agent("b", "01APP");
    d.write("b", "one,");
    d.arrives("b", &a, 0, "one,");
    // The project is removed from the app while the node is down, so the node isn't told.
    d.restart();
    d.write("b", "two,");
    let shared = &d.n.shared;
    wait_for("the server to have the project again", &|| {
        (shared.lock().live.as_ref()).is_some_and(|(_, live)| live.contains(&a))
    });
    let paired = super::super::pairing::Paired::unverified(&d.n.dir).unwrap();
    let b = shared.lock().agents.get("b").cloned().unwrap();
    assert_eq!(shared.lock().sends(&paired, &b), None);
    // Told again, without the project: none of what was written since goes.
    d.follow(&[]);
    d.looked();
    d.sent("b", &[(&a, 0, "one,")]);
}

#[test]
fn a_restarted_node_told_its_projects_again_sends_what_was_written_meanwhile() {
    let mut d = Sender::new();
    let a = room('a');
    d.relay.answer(&a, "live");
    d.follow(&[("01APP", &a)]);
    d.agent("b", "01APP");
    d.write("b", "one,");
    d.arrives("b", &a, 0, "one,");
    d.restart();
    d.write("b", "two");
    d.follow(&[("01APP", &a)]);
    d.arrives("b", &a, 4, "two");
}

#[test]
fn a_follow_that_fails_sends_nothing_until_one_is_saved() {
    let mut d = Sender::new();
    let a = room('a');
    d.relay.answer(&a, "live");
    d.follow(&[("01APP", &a)]);
    d.agent("b", "01APP");
    d.write("b", "one,");
    d.arrives("b", &a, 0, "one,");
    // The app drops the project, but what the node follows can't be saved.
    let path = super::super::uplink::Follow::path(&d.n.dir);
    fs::remove_file(&path).unwrap();
    fs::create_dir_all(path.join("in-the-way")).unwrap();
    let r = d.c.ask(
        "f-unsaved",
        "node.follow",
        json!({"projects": [SEEN.1], "project_ids": {}}),
    );
    assert_eq!(body(&r)["ok"], false, "{r:?}");
    d.write("b", "two,");
    let paired = super::super::pairing::Paired::unverified(&d.n.dir).unwrap();
    let b = d.n.shared.lock().agents.get("b").cloned().unwrap();
    assert_eq!(d.n.shared.lock().sends(&paired, &b), None);
    fs::remove_dir_all(&path).unwrap();
    d.follow(&[]);
    d.looked();
    d.sent("b", &[(&a, 0, "one,")]);
}

#[test]
fn a_follow_the_node_cant_read_sends_nothing() {
    let mut d = Sender::new();
    let a = room('a');
    d.relay.answer(&a, "live");
    d.follow(&[("01APP", &a)]);
    d.agent("b", "01APP");
    d.write("b", "one,");
    d.arrives("b", &a, 0, "one,");
    let paired = super::super::pairing::Paired::unverified(&d.n.dir).unwrap();
    let b = d.n.shared.lock().agents.get("b").cloned().unwrap();
    for (n, params) in [
        json!({"projects": "not a list"}),
        json!({"projects": [&a], "project_ids": ["not", "a", "map"]}),
    ]
    .into_iter()
    .enumerate()
    {
        d.follow(&[("01APP", &a)]);
        assert!(d.n.shared.lock().sends(&paired, &b).is_some());
        let r = d.c.ask(&format!("f-bad{n}"), "node.follow", params);
        assert_eq!(body(&r)["ok"], false, "{r:?}");
        assert_eq!(d.n.shared.lock().sends(&paired, &b), None, "{r:?}");
    }
}
