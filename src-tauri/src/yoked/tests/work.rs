//! An agent's tasks, from its own tools to the project server and back, against a stand-in server.

use super::*;
use crate::node_local::{resend, Sent};
use crate::yoked::contract::CALL_NOT_RUNNING;
use crate::yoked::done::State;
use crate::yoked::{tree, uplink, work};

mod backup;

/// A stand-in `claude` that leaves a background child, then sends its node each request a test
/// puts in `ask1`, `ask2`... of its folder, with each answer in `answer1`, `answer2`...
pub(super) const ASKER: &str = r#"#!/bin/sh
[ "$1" = auth ] && { echo '{"loggedIn": true}'; exit 0; }
printf '%s\n' "$@" > args.tmp && mv args.tmp args.txt
sleep 1000 & echo $! > bg.pid
echo $$ > root.pid
n=1
while :; do
  until [ -f ask$n ]; do sleep 0.05; done
  cat ask$n >&3; read -r line <&3
  printf '%s\n' "$line" > answer.tmp; mv answer.tmp answer$n
  n=$((n + 1))
done
"#;

const LEASE: u64 = 600_000;

/// A paired node whose agents run [`ASKER`], following one project.
struct Rig {
    home: tempfile::TempDir,
    n: Node,
    c: Client,
    key: Arc<crate::yoked::key::NodeKey>,
    l: std::net::TcpListener,
    room: String,
    quit: Arc<AtomicBool>,
    loops: Vec<std::thread::JoinHandle<()>>,
    _end: EndAgents,
}

impl Drop for Rig {
    fn drop(&mut self) {
        self.quit.store(true, Ordering::SeqCst);
    }
}

fn rig() -> Rig {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node(home.path());
    fs::write(home.path().join("bin/claude"), ASKER).unwrap();
    let key = Arc::new(crate::yoked::key::for_test());
    n.shared.lock().node_key = crate::yoked::server::KeyState::Ready(key.clone());
    let (l, server) = stand_in_server();
    let mut c = Client::connected(&n);
    let room = "a".repeat(32);
    c.ask("f1", "node.follow", json!({"projects": [room]}));
    pair_with(&mut c, "p1", &server, &key.id());
    let quit = Arc::new(AtomicBool::new(false));
    let fast = (Duration::from_millis(50), Duration::from_millis(100));
    let (s, q) = (n.shared.clone(), quit.clone());
    // one-shot: ends when the test sets `quit`.
    let up = std::thread::spawn(move || {
        let waits = uplink::Waits {
            drop: fast,
            unread: fast,
            ..Default::default()
        };
        uplink::uplink_with(&s, &q, waits)
    });
    let (s, q) = (n.shared.clone(), quit.clone());
    // one-shot: ends when the test sets `quit`.
    let ends = std::thread::spawn(move || work::work_loop(&s, &q));
    Rig {
        loops: vec![up, ends],
        _end: EndAgents(n.shared.clone()),
        home,
        n,
        c,
        key,
        l,
        room,
        quit,
    }
}

/// One agent of a [`Rig`], in a folder of its own.
pub(super) struct Asker {
    pub(super) folder: PathBuf,
    root: i32,
    child: i32,
    asked: usize,
}

/// Start [`ASKER`] as `id` in `project`, in a folder of its own under `home`.
pub(super) fn asker(c: &mut Client, home: &Path, project: &str, id: &str) -> Asker {
    asker_as(c, home, project, id, "agent")
}

fn asker_as(c: &mut Client, home: &Path, project: &str, id: &str, role: &str) -> Asker {
    let folder = home.join(id);
    fs::create_dir_all(&folder).unwrap();
    let start = json!({"name": id, "project": project, "folder": folder, "prompt": "work", "role": role, "autonomy": "teammate"});
    let r = c.ask(id, "agent.start", start);
    assert_eq!(body(&r)["ok"], true, "{r:?}");
    Asker {
        root: pid_in(&folder.join("root.pid")),
        child: pid_in(&folder.join("bg.pid")),
        folder,
        asked: 0,
    }
}

impl Rig {
    fn agent(&mut self, id: &str) -> Asker {
        let room = self.room.clone();
        self.agent_in(&room, id)
    }

    fn agent_in(&mut self, project: &str, id: &str) -> Asker {
        asker(&mut self.c, self.home.path(), project, id)
    }

    /// Follow the project again as the app does, by its own id for it.
    fn follow_as(&mut self, request: &str, project: &str) {
        let ids = json!({&self.room: project});
        let follow = json!({"projects": [self.room], "project_ids": ids});
        let r = self.c.ask(request, "node.follow", follow);
        assert_eq!(body(&r)["ok"], true, "{r:?}");
    }

    /// What the node's log says of tasks, each with the project it names.
    fn logged(&self) -> Vec<(String, String)> {
        let said = self.n.shared.lock().events_after(0).unwrap();
        (said.iter().map(body))
            .filter_map(|e| {
                let text = |k: &str| e[k].as_str().map(str::to_string);
                Some((text("kind")?, text("project")?))
            })
            .filter(|(kind, _)| kind.starts_with("work."))
            .collect()
    }
}

impl Rig {
    /// Accept the node's connection, attach its project and send it `stops` before `live`.
    fn server(&self, lease_ms: u64, stops: Value) -> Srv {
        let ws = sign_in_leasing(&self.l, &self.key, "nonce", lease_ms);
        let mut s = Srv {
            ws,
            renews: true,
            seen: Vec::new(),
        };
        s.until("attach");
        if stops != json!([]) {
            s.send(json!({"type": "leases", "project": self.room, "lost": [], "stops": stops}));
        }
        s.send(json!({"type": "live", "project": self.room, "seq": 0}));
        s
    }
}

impl Asker {
    /// Have the agent send a request, without waiting for the answer.
    pub(super) fn ask(&mut self, method: &str, mut params: Value) {
        self.asked += 1;
        params["request"] = format!("t{}", self.asked).into();
        params["method"] = method.into();
        let tmp = self.folder.join("ask.tmp");
        fs::write(&tmp, format!("{params}\n")).unwrap();
        fs::rename(tmp, self.folder.join(format!("ask{}", self.asked))).unwrap();
    }

    /// The answer to the last request it sent.
    pub(super) fn answer(&self) -> Value {
        let f = self.folder.join(format!("answer{}", self.asked));
        serde_json::from_str(&file_when_written(&f)).unwrap()
    }

    fn runs(&self) -> bool {
        tree::running(self.root) || tree::running(self.child)
    }

    pub(super) fn ends(&self) {
        wait_for("the agent's processes to end", &|| !self.runs());
    }
}

/// The server's side of one connection.
struct Srv {
    ws: ServerSide,
    /// Whether it answers pings that name leases, renewing each.
    renews: bool,
    /// Every frame but pings, by type.
    seen: Vec<String>,
}

impl Srv {
    fn send(&mut self, v: Value) {
        post(&mut self.ws, v);
    }

    fn next(&mut self) -> Value {
        let f = frame(&mut self.ws);
        if f["type"] != "ping" {
            self.seen.push(f["type"].as_str().unwrap().to_string());
            return f;
        }
        self.send(json!({"type": "pong", "at": 0}));
        if let Some(held) = f["held"].as_array().filter(|_| self.renews) {
            let project = held[0]["project"].clone();
            self.send(json!({"type": "leases", "project": project, "lost": [], "stops": [], "ping": f["id"]}));
        }
        f
    }

    /// The next frame of type `kind`, pings answered meanwhile.
    fn until(&mut self, kind: &str) -> Value {
        self.find(kind, &|f| f["type"] == kind)
    }

    fn find(&mut self, what: &str, want: &dyn Fn(&Value) -> bool) -> Value {
        let until = Instant::now() + HANG;
        while Instant::now() < until {
            let f = self.next();
            if want(&f) {
                return f;
            }
        }
        panic!("the node never sent {what}; it sent {:?}", self.seen)
    }

    fn answer(&mut self, to: &Value, status: u16, body: Value) {
        self.send(json!({"type": "answer", "project": to["project"], "id": to["id"], "status": status, "body": body}));
    }

    /// Give the next take its lease, numbered `fence`.
    fn give(&mut self, fence: u64) -> Value {
        let take = self.until("take");
        self.answer(
            &take,
            200,
            json!({"task": take["task"], "fence": fence, "expires": 0}),
        );
        take
    }

    /// What `a` hears, pings answered meanwhile.
    fn hears(&mut self, a: &Asker) -> Value {
        let f = a.folder.join(format!("answer{}", a.asked));
        self.serve_until("the agent's answer", &|| f.exists());
        a.answer()
    }

    /// [`Rig::agent`], answering pings meanwhile.
    fn starts(&mut self, r: &mut Rig, id: &str) -> Asker {
        let (c, home, room) = (&mut r.c, r.home.path(), r.room.as_str());
        // one-shot: one start, joined before the scope ends.
        std::thread::scope(|scope| {
            let started = scope.spawn(move || asker(c, home, room, id));
            self.serve_until("the agent to start", &|| started.is_finished());
            started.join().unwrap()
        })
    }

    /// Keep answering until none of `a` runs.
    fn sees_end(&mut self, a: &Asker) {
        self.serve_until("the agent's processes to end", &|| !a.runs());
    }

    /// Keep answering until `done`.
    fn serve_until(&mut self, what: &str, done: &dyn Fn() -> bool) {
        let until = Instant::now() + HANG;
        while !done() {
            assert!(Instant::now() < until, "timed out waiting for {what}");
            self.next();
        }
    }
}

/// `a` holding `task` at fence 1, told so.
fn holds(s: &mut Srv, a: &mut Asker, task: &str) {
    a.ask("take_task", json!({"task": task}));
    s.give(1);
    let f = a.folder.join(format!("answer{}", a.asked));
    s.serve_until("the agent's yes", &|| f.exists());
    assert_eq!(a.answer()["ok"], true, "{}", a.answer());
}

/// Answer pings on `ws` until the node closes it, within a few seconds: it sent no `kind`.
fn closes_without(ws: &mut ServerSide, kind: &str) {
    let until = Instant::now() + Duration::from_secs(3);
    while Instant::now() < until {
        match ws.read() {
            Ok(tungstenite::Message::Text(t)) => {
                let f: Value = serde_json::from_str(&t).unwrap();
                assert_ne!(f["type"], kind);
                let _ = ws.send(tungstenite::Message::text(r#"{"type":"pong","at":0}"#));
            }
            Ok(tungstenite::Message::Close(_)) => return,
            Ok(_) => {}
            Err(tungstenite::Error::Io(e)) if e.kind() == std::io::ErrorKind::WouldBlock => break,
            Err(_) => return,
        }
    }
    panic!("the node didn't close the connection");
}

fn held(f: &Value) -> bool {
    f["held"].as_array().is_some_and(|h| !h.is_empty())
}

#[test]
fn an_agent_takes_and_finishes_a_task_through_its_own_tools() {
    let mut r = rig();
    let mut a = r.agent("a1");
    let mut s = r.server(LEASE, json!([]));
    a.ask("take_task", json!({"task": "t-1"}));
    let take = s.give(4);
    assert_eq!(
        (&take["project"], &take["task"], &take["agent"]),
        (&json!(r.room), &json!("t-1"), &json!("a1"))
    );
    // Not before a ping has renewed the lease, which the server hasn't answered yet.
    s.renews = false;
    let ping = s.find("a ping naming it", &held);
    assert_eq!(
        ping["held"],
        json!([{"project": r.room, "task": "t-1", "fence": 4}])
    );
    assert!(!a.folder.join("answer1").exists());
    s.renews = true;
    s.serve_until("the agent's yes", &|| a.folder.join("answer1").exists());
    assert_eq!(a.answer()["ok"], true);

    a.ask("take_task", json!({"task": "t-2"}));
    let no = s.hears(&a)["error"].to_string();
    assert!(no.contains("Finish t-1 first"), "{no}");

    a.ask("finish_task", json!({"task": "t-1"}));
    let finish = s.until("finish");
    assert_eq!(
        (&finish["task"], &finish["fence"]),
        (&json!("t-1"), &json!(4))
    );
    assert_ne!(finish["id"], take["id"]);
    s.answer(&finish, 200, json!({"task": "t-1"}));
    assert_eq!(a.answer()["ok"], true);
    // Done: no ping names it, and the agent goes on.
    s.find("a ping without it", &|f| f["type"] == "ping" && !held(f));
    for _ in 0..5 {
        assert!(!held(&s.next()));
    }
    assert!(a.runs());
}

#[test]
fn an_agent_the_app_started_takes_renews_and_finishes_a_task_under_its_projects_room() {
    let mut r = rig();
    r.follow_as("f2", "p1");
    let mut a = r.agent_in("p1", "a1");
    let mut s = r.server(LEASE, json!([]));
    a.ask("take_task", json!({"task": "t-1"}));
    let take = s.give(4);
    assert_eq!(take["project"], json!(r.room));
    let ping = s.find("a ping naming it", &held);
    assert_eq!(
        ping["held"],
        json!([{"project": r.room, "task": "t-1", "fence": 4}])
    );
    assert_eq!(s.hears(&a)["ok"], true);
    a.ask("finish_task", json!({"task": "t-1"}));
    let finish = s.until("finish");
    assert_eq!(
        (&finish["project"], &finish["task"], &finish["fence"]),
        (&json!(r.room), &json!("t-1"), &json!(4))
    );
    s.answer(&finish, 200, json!({"task": "t-1"}));
    assert_eq!(s.hears(&a)["ok"], true);

    // A Stop names the room, and still finds the agent.
    holds(&mut s, &mut a, "t-2");
    s.send(json!({"type": "leases", "project": r.room, "lost": [], "stops": [{"task": "t-2", "fence": 1}]}));
    s.sees_end(&a);
    s.serve_until("the log to say it ended", &|| r.logged().len() == 4);
    let p1 = |kind: &str| (kind.to_string(), "p1".to_string());
    assert_eq!(
        r.logged(),
        [
            p1("work.taken"),
            p1("work.finished"),
            p1("work.taken"),
            p1("work.ended")
        ],
        "the log names the project as the app does"
    );
}

#[test]
fn an_agent_whose_project_isnt_a_followed_room_gets_no_task() {
    let mut r = rig();
    r.follow_as("f2", "p1");
    let (mut a, mut b) = (r.agent_in("p1", "a1"), r.agent_in("p2", "b1"));
    let mut s = r.server(LEASE, json!([]));
    let refused = json!("Yoke can't find this project on the project server now, so this agent doesn't have the task.");
    b.ask("take_task", json!({"task": "t-1"}));
    assert_eq!(s.hears(&b)["error"], refused);
    // The app can't say for now which of its projects the room is.
    let follow = json!({"projects": [r.room]});
    let ok = r.c.ask("unnamed", "node.follow", follow);
    assert_eq!(body(&ok)["ok"], true, "{ok:?}");
    a.ask("take_task", json!({"task": "t-2"}));
    assert_eq!(s.hears(&a)["error"], refused);

    r.follow_as("f3", "p1");
    holds(&mut s, &mut a, "t-3");
    let takes = s.seen.iter().filter(|kind| *kind == "take").count();
    assert_eq!(takes, 1, "nothing was sent for those refused");
}

#[test]
fn a_take_still_waiting_when_its_project_is_unfollowed_is_refused_and_never_sent() {
    let mut r = rig();
    r.follow_as("f2", "p1");
    let (mut a, mut b) = (r.agent_in("p1", "a1"), r.agent_in("p1", "b1"));
    let ws = sign_in_leasing(&r.l, &r.key, "nonce", LEASE);
    let mut s = Srv {
        ws,
        renews: true,
        seen: Vec::new(),
    };
    s.until("attach");
    // Not live yet, so the take waits.
    a.ask("take_task", json!({"task": "t-1"}));
    let saved = r.n.dir.join(work::WORK_FILE);
    let waits = || fs::read_to_string(&saved).is_ok_and(|w| w.contains("t-1"));
    s.serve_until("the take to wait", &waits);
    r.c.ask("f3", "node.follow", json!({"projects": []}));
    let refused = json!("Yoke can't find this project on the project server now, so this agent doesn't have the task.");
    assert_eq!(s.hears(&a)["error"], refused);
    // The wait for the answer may have read it.
    if !s.seen.iter().any(|kind| kind == "detach") {
        s.until("detach");
    }

    // Followed again, it is still not sent, and another agent's take is.
    r.follow_as("f4", "p1");
    s.until("attach");
    s.send(json!({"type": "live", "project": r.room, "seq": 0}));
    b.ask("take_task", json!({"task": "t-2"}));
    assert_eq!(s.give(1)["task"], "t-2");
    assert_eq!(s.hears(&b)["ok"], true);
    let takes = s.seen.iter().filter(|kind| *kind == "take").count();
    assert_eq!(takes, 1, "{:?}", s.seen);
}

#[test]
fn the_agent_of_a_lost_lease_ends_and_one_that_never_heard_starts_nothing() {
    let mut r = rig();
    let (mut a, mut b) = (r.agent("a1"), r.agent("b1"));
    let mut s = r.server(LEASE, json!([]));
    holds(&mut s, &mut a, "t-1");
    s.renews = false;
    b.ask("take_task", json!({"task": "t-2"}));
    s.give(1);
    let ping = s.find("a ping naming both", &|f| {
        f["held"].as_array().is_some_and(|h| h.len() == 2)
    });
    s.send(json!({"type": "leases", "project": r.room, "lost": ["t-1", "t-2"], "stops": [], "ping": ping["id"]}));
    a.ends();
    let no = b.answer();
    assert_eq!(no["ok"], false, "{no}");
    assert!(b.runs(), "it never had the task");
    s.find("a ping without them", &|f| f["type"] == "ping" && !held(f));
}

#[test]
fn an_agent_whose_lease_cant_be_renewed_ends_before_the_lease_does() {
    // The server's own lease, its minutes passed by hand: the agent has the seconds a real one has.
    static NOW: Now = Now::new(5_000);
    let mut r = rig();
    r.n.shared.lock().work.clock = || NOW.load(Ordering::SeqCst);
    let mut a = r.agent("a1");
    let mut s = r.server(LEASE, json!([]));
    holds(&mut s, &mut a, "t-1");
    // Renewed for longer than one lease, it runs on.
    let file = r.n.dir.join(work::WORK_FILE);
    for _ in 0..2 {
        let now = NOW.fetch_add(LEASE / 10 * 8, Ordering::SeqCst) + LEASE / 10 * 8;
        s.serve_until("the lease to be renewed", &|| {
            let v: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
            let mut held = v["held"].as_object().unwrap().values();
            held.any(|h| h["renewed"] == now)
        });
    }
    for _ in 0..5 {
        s.next();
    }
    assert!(a.runs());

    // The server is gone, and nine tenths of the lease with it. What is left of it is real time,
    // less what a real node gives an agent to exit beyond what this one does.
    drop(s);
    let grace = Duration::from_secs(crate::yoked::contract::STOP_GRACE_SECS);
    let left = Duration::from_millis(LEASE / 10) - (grace - r.n.shared.grace);
    let from = Instant::now();
    NOW.fetch_add(LEASE / 10 * 9, Ordering::SeqCst);
    while a.runs() {
        assert!(from.elapsed() < left, "it still runs as its lease ends");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_leases_message_that_answers_no_ping_renews_nothing() {
    let mut r = rig();
    let mut a = r.agent("a1");
    let mut s = r.server(3000, json!([]));
    holds(&mut s, &mut a, "t-1");
    s.renews = false;
    // Renewed, it would run for good.
    let until = Instant::now() + HANG;
    while a.runs() {
        assert!(Instant::now() < until, "it still runs");
        let _ = s.next();
        s.send(json!({"type": "leases", "project": r.room, "lost": [], "stops": []}));
    }
}

#[test]
fn stops_are_acted_on_and_answered_before_anything_starts_after_reconnecting() {
    let mut r = rig();
    let (mut a, mut b) = (r.agent("a1"), r.agent("b1"));
    let mut s = r.server(LEASE, json!([]));
    holds(&mut s, &mut a, "t-1");
    drop(s);
    b.ask("take_task", json!({"task": "t-2"}));
    let mut s = r.server(LEASE, json!([{"task": "t-1", "fence": 1}]));
    let stopped = s.until("stopped");
    assert!(!a.runs(), "answered while the agent runs");
    assert_eq!(s.seen, ["attach", "stopped"], "nothing was taken before it");
    assert_eq!(
        (&stopped["task"], &stopped["fence"], &stopped["outcome"]),
        (&json!("t-1"), &json!(1), &json!("cancelled"))
    );
    s.answer(&stopped, 200, json!({}));
    s.give(1);
    s.serve_until("b1's yes", &|| b.folder.join("answer1").exists());
    assert_eq!(b.answer()["ok"], true);
    assert!(
        !s.seen[2..].contains(&"stopped".to_string()),
        "{:?}",
        s.seen
    );

    // One it knows nothing of can't be vouched for.
    s.send(json!({"type": "leases", "project": r.room, "lost": [], "stops": [{"task": "t-9", "fence": 3}]}));
    let stopped = s.until("stopped");
    assert_eq!(
        (&stopped["task"], &stopped["outcome"]),
        (&json!("t-9"), &json!("unconfirmed"))
    );
}

#[test]
fn a_stop_after_the_agent_ended_says_it_had_already_finished() {
    let mut r = rig();
    let mut a = r.agent("a1");
    let mut s = r.server(LEASE, json!([]));
    holds(&mut s, &mut a, "t-1");
    // SAFETY: a plain kill of this test's own processes.
    unsafe {
        libc::kill(a.child, libc::SIGKILL);
        libc::kill(a.root, libc::SIGKILL);
    }
    a.ends();
    s.find("a ping without it", &|f| f["type"] == "ping" && !held(f));
    s.send(json!({"type": "leases", "project": r.room, "lost": [], "stops": [{"task": "t-1", "fence": 1}]}));
    assert_eq!(s.until("stopped")["outcome"], "already_finished");
}

#[test]
fn a_take_with_no_answer_goes_again_under_its_id_and_a_stop_of_it_starts_nothing() {
    let mut r = rig();
    let mut a = r.agent("a1");
    let mut s = r.server(LEASE, json!([]));
    a.ask("take_task", json!({"task": "t-1"}));
    let first = s.until("take");
    drop(s);
    let mut s = r.server(LEASE, json!([]));
    let again = s.until("take");
    assert_eq!(again, first, "after a drop");
    s.answer(&again, 503, json!({"error": "unavailable"}));
    let again = s.until("take");
    assert_eq!(again, first, "after 503");
    s.answer(&again, 409, json!({"error": "not_live"}));
    let again = s.until("take");
    assert_eq!(again, first, "after not_live");
    drop(s);
    // The server ran it, and a person stopped it before the node heard.
    let mut s = r.server(LEASE, json!([{"task": "t-1", "fence": 1}]));
    assert_eq!(s.until("stopped")["outcome"], "not_found");
    let no = a.answer();
    assert_eq!(no["ok"], false, "{no}");
    assert!(no["error"].as_str().unwrap().contains("stopped"), "{no}");
    assert!(!s.seen.contains(&"take".to_string()), "{:?}", s.seen);
}

/// The server asks who the person is each time, so it isn't asked every second for as long as it
/// can't tell. A new connection asks at once.
#[test]
fn what_the_server_cant_judge_the_person_for_goes_again_after_a_longer_wait() {
    let r = rig();
    let mut s = r.server(LEASE, json!([{"task": "t-1", "fence": 1}]));
    let first = s.until("stopped");
    s.answer(&first, 503, json!({"error": "unread"}));
    let quiet = Instant::now() + Duration::from_secs(3);
    s.find("a ping three seconds on", &|f| {
        f["type"] == "ping" && Instant::now() > quiet
    });
    assert_eq!(s.seen, ["attach", "stopped"]);
    drop(s);
    let mut s = r.server(LEASE, json!([]));
    assert_eq!(s.until("stopped"), first);
}

#[test]
fn a_global_stop_ends_the_agent_and_its_take_isnt_sent_after_resume() {
    let mut r = rig();
    let mut a = r.agent("a1");
    // Connected, but the project isn't live yet, so the take waits.
    let mut before = sign_in(&r.l, &r.key, "nonce-0");
    a.ask("take_task", json!({"task": "t-1"}));
    let f = r.n.dir.join(work::WORK_FILE);
    wait_for("the take to be saved", &|| {
        fs::read_to_string(&f).unwrap().contains("t-1")
    });
    let stop = r.c.ask("x1", "stop", json!({"agents_only": true}));
    assert_eq!(body(&stop)["ok"], true, "{stop:?}");
    a.ends();
    closes_without(&mut before, "take");
    r.c.ask("x2", "resume", json!({}));
    let mut s = r.server(LEASE, json!([]));
    for _ in 0..10 {
        s.next();
    }
    assert_eq!(s.seen, ["attach"]);
}

#[test]
fn an_agent_a_stop_is_ending_gets_no_task_though_all_is_resumed_at_once() {
    for (method, params) in [
        ("stop", json!({"agents_only": true})),
        ("agent.stop", json!({"agent": "a1"})),
    ] {
        let mut r = rig();
        let mut a = r.agent("a1");
        let mut s = r.server(LEASE, json!([]));
        a.ask("take_task", json!({"task": "t-1"}));
        let take = s.until("take");
        {
            // Taken but not carried out, as while the agent is slow to exit.
            let mut n = r.n.shared.lock();
            let Value::Object(params) = params else {
                unreachable!()
            };
            for (id, method, params) in [("x1", method, &params), ("x2", "resume", &params)] {
                let step = n.handle(id, method, params).unwrap();
                assert!(matches!(step, Step::Run { .. }), "{step:?}");
            }
        }
        s.answer(&take, 200, json!({"task": "t-1", "fence": 1, "expires": 0}));
        assert_eq!(
            s.hears(&a)["error"],
            "This agent was stopped, so it gets no task."
        );
        a.ask("take_task", json!({"task": "t-2"}));
        assert_eq!(
            s.hears(&a)["error"],
            "This agent was stopped, so it gets no task."
        );
        let saved = fs::read_to_string(r.n.dir.join(work::WORK_FILE)).unwrap();
        assert!(!saved.contains("t-2"), "the server is never asked for it");
        assert!(a.runs());
        // Another agent isn't kept from work.
        let mut b = s.starts(&mut r, "b1");
        b.ask("take_task", json!({"task": "t-3"}));
        s.give(1);
        assert_eq!(s.hears(&b)["ok"], true);
    }
}

/// Put before [`ASKER`]: its sign-in check says it began, then waits for `go` beside it.
const HELD_SIGN_IN: &str = r#"#!/bin/sh
d=$(dirname "$0")
if [ "$1" = auth ]; then
  : > "$d/checking"
  n=0
  while [ ! -f "$d/go" ] && [ $n -lt 1500 ]; do sleep 0.02; n=$((n + 1)); done
fi
"#;

#[test]
fn a_stop_resumed_at_once_leaves_no_work_to_an_agent_at_work_or_one_still_starting() {
    let mut r = rig();
    let mut a = r.agent("a1");
    let mut s = r.server(LEASE, json!([]));
    // Moved into place: the agent's shell still reads the one it was started from.
    let bin = r.home.path().join("bin");
    fs::copy(bin.join("claude"), bin.join("held")).unwrap();
    fs::write(bin.join("held"), format!("{HELD_SIGN_IN}{ASKER}")).unwrap();
    fs::rename(bin.join("held"), bin.join("claude")).unwrap();
    let folder = r.home.path().join("b1");
    fs::create_dir_all(&folder).unwrap();
    let mut starter = Client::connected(&r.n);
    let f = folder.clone();
    // one-shot: a test's start, joined below.
    let started = std::thread::spawn(move || start(&mut starter, "b1", &f));
    s.serve_until("the sign-in check to begin", &|| {
        bin.join("checking").exists()
    });
    {
        // Taken but not carried out, as while an agent is slow to exit.
        let mut n = r.n.shared.lock();
        for (id, method) in [("x1", "stop"), ("x2", "resume")] {
            let step = n.handle(id, method, &serde_json::Map::new()).unwrap();
            assert!(matches!(step, Step::Run { .. }), "{step:?}");
        }
    }
    fs::write(bin.join("go"), "").unwrap();
    s.serve_until("the start's answer", &|| started.is_finished());
    let no = started.join().unwrap();
    assert_eq!(
        body(&no)["error"],
        "Everything was stopped while this agent was starting, so it isn't running.",
        "{no:?}"
    );
    assert!(r.n.shared.lock().agents.get("b1").is_none());
    assert!(!folder.join("root.pid").exists(), "it never ran");
    a.ask("take_task", json!({"task": "t-1"}));
    assert_eq!(
        s.hears(&a)["error"],
        "This agent was stopped, so it gets no task."
    );
    // One asked for after the Resume starts and works.
    let mut c = s.starts(&mut r, "c1");
    c.ask("take_task", json!({"task": "t-1"}));
    s.give(1);
    assert_eq!(s.hears(&c)["ok"], true);
}

#[test]
fn a_stop_that_cant_be_saved_still_keeps_its_agents_from_tasks() {
    for (method, params) in [
        ("stop", json!({"agents_only": true})),
        ("agent.stop", json!({"agent": "a1"})),
    ] {
        let mut r = rig();
        let mut a = r.agent("a1");
        let mut s = r.server(LEASE, json!([]));
        // A folder in its place: no request can be saved.
        let (done, kept) = (r.n.dir.join("done.jsonl"), r.n.dir.join("done.kept"));
        fs::rename(&done, &kept).unwrap();
        fs::create_dir(&done).unwrap();
        let no = r.c.ask("x1", method, params);
        assert_eq!(body(&no)["ok"], false, "{no:?}");
        fs::remove_dir(&done).unwrap();
        fs::rename(&kept, &done).unwrap();
        a.ask("take_task", json!({"task": "t-1"}));
        assert_eq!(
            s.hears(&a)["error"],
            "This agent was stopped, so it gets no task."
        );
    }
}

#[test]
fn an_agent_a_stop_couldnt_end_is_ended_again_and_gives_its_task_back() {
    let mut r = rig();
    let mut a = r.agent("a1");
    let mut s = r.server(LEASE, json!([]));
    holds(&mut s, &mut a, "t-1");
    r.n.shared.lock().agents.set_listing(|| None);
    let no = r.c.ask("x1", "agent.stop", json!({"agent": "a1"}));
    assert_eq!(body(&no)["error"], agents::UNLISTED, "{no:?}");
    s.find("a ping without it", &|f| f["type"] == "ping" && !held(f));
    assert!(a.runs(), "nothing could end it yet");
    r.n.shared.lock().agents.set_listing(tree::listed);
    s.sees_end(&a);
}

#[test]
fn an_agent_with_a_task_is_ended_after_a_global_stop_that_couldnt_list_what_runs() {
    let mut r = rig();
    let mut a = r.agent("a1");
    let mut s = r.server(LEASE, json!([]));
    holds(&mut s, &mut a, "t-1");
    r.n.shared.lock().agents.set_listing(|| None);
    let no = r.c.ask("x1", "stop", json!({"agents_only": true}));
    assert_eq!(body(&no)["error"], agents::UNLISTED_ALL, "{no:?}");
    r.n.shared.lock().agents.set_listing(tree::listed);
    a.ends();
}

/// Processes that outlive a kill can't be made here, so this starts from what a Stop says of them.
#[test]
fn a_task_whose_agent_a_stop_left_running_says_the_node_ended_it() {
    for (why, outcome) in [
        (crate::yoked::contract::STILL_RUNNING, "cancelled"),
        (agents::UNLISTED, "already_finished"),
    ] {
        let d = tempfile::tempdir().unwrap();
        let (mut w, id, a, ping) = waiting(d.path(), || 1);
        renew(&mut w, &ping);
        assert_eq!(w.answer(&id, &a, false), work::Answer::Yes);
        w.keep_ending("b1", why);
        assert!(w.due_to_end(&|_| true).is_empty(), "another agent's Stop");
        w.keep_ending("a1", why);
        assert_eq!(w.due_to_end(&|_| true), [(id.clone(), "a1".to_string())]);
        let said = w.ended(&id, (State::Done, "already_finished".into()));
        assert_eq!(said.unwrap()["outcome"], outcome);
    }
}

#[test]
fn an_agent_put_back_while_processes_cant_be_listed_still_counts_as_running() {
    let d = tempfile::tempdir().unwrap();
    let known = Agent {
        // Any process will do: the listing says nothing of it.
        pid: Some(std::process::id() as i32),
        ..an_agent("a1")
    };
    let mut roster = agents::Agents::open_listing(d.path(), || None).unwrap();
    roster.restore(vec![known]).unwrap();
    assert_eq!(roster.get("a1").unwrap().life, Life::Running);
}

#[test]
fn a_node_started_again_still_answers_for_the_work_it_had() {
    let mut r = rig();
    let mut a = r.agent("a1");
    let mut s = r.server(LEASE, json!([]));
    holds(&mut s, &mut a, "t-1");
    a.ask("finish_task", json!({"task": "t-1"}));
    let finish = s.until("finish");
    let mut again = work::Work::open(&r.n.dir).unwrap();
    again.connected(Some(LEASE));
    let sent = again.to_send(&|_| true).unwrap();
    assert_eq!(sent, [finish], "the same request, id and all");
    let ping = again.ping(&|_| true);
    assert_eq!(ping["held"][0]["task"], "t-1");
}

#[test]
fn whoever_takes_over_a_task_gets_only_its_own_folder_and_tools() {
    let mut r = rig();
    let (mut a, mut b) = (r.agent("a1"), r.agent("b1"));
    let mut s = r.server(LEASE, json!([]));
    holds(&mut s, &mut a, "t-1");
    let started = fs::read_to_string(b.folder.join("args.txt")).unwrap();
    let before = r.n.shared.lock().agents.get("b1").unwrap().clone();
    s.renews = false;
    let ping = s.find("a ping naming it", &held);
    s.send(json!({"type": "leases", "project": r.room, "lost": ["t-1"], "stops": [], "ping": ping["id"]}));
    s.sees_end(&a);
    s.renews = true;

    // It can't ask to work as A, or where A did.
    for extra in ["agent", "folder", "project", "autonomy"] {
        let mut p = json!({"task": "t-1"});
        p[extra] = a.folder.to_str().into();
        b.ask("take_task", p);
        assert_eq!(s.hears(&b)["ok"], false, "{extra}");
    }
    b.ask("take_task", json!({"task": "t-1"}));
    let take = s.give(2);
    assert_eq!(take["agent"], "b1");
    let f = b.folder.join(format!("answer{}", b.asked));
    s.serve_until("b1's yes", &|| f.exists());
    let yes = s.hears(&b);
    let mut keys: Vec<&String> = yes.as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(
        keys,
        ["earlier_work", "ok", "response", "task"],
        "nothing of A's comes with it"
    );
    // The node wasn't told where the project is, so it can't look for A's branch, and says only that.
    let note = yes["earlier_work"].as_object().unwrap();
    assert_eq!(note.keys().collect::<Vec<_>>(), ["note"]);
    assert!(note["note"].as_str().unwrap().contains("couldn't be read"));
    assert_eq!(r.n.shared.lock().agents.get("b1").unwrap(), &before);
    assert_eq!(
        fs::read_to_string(b.folder.join("args.txt")).unwrap(),
        started,
        "started once, with its own grants"
    );
    b.ask("start_agent", json!({"name": "x", "prompt": "y"}));
    assert_eq!(s.hears(&b)["ok"], false, "still not its tool");
}

/// `agent.start` as `yoked call` would carry it to `dir`'s node: what came of it.
fn through_call(dir: &Path, m: &Message) -> Sent {
    let input = format!("{}\n{}\n", connect_line(), m.to_line());
    let mut out = Vec::new();
    match call::client(dir, &mut input.as_bytes(), &mut out) {
        0 => {}
        CALL_NOT_RUNNING => return Sent::NotTaken("exit 3".into()),
        code => return Sent::Unanswered(format!("exit {code}")),
    }
    let out = String::from_utf8(out).unwrap();
    let answer = out.lines().find_map(|l| match Message::parse(l) {
        Ok(Message::Response { id, ok, body }) if id == "s1" => Some(Sent::Answer { ok, body }),
        _ => None,
    });
    answer.unwrap_or(Sent::Unanswered("no answer".into()))
}

#[test]
fn a_start_sent_again_after_retry_exit_3_or_no_answer_runs_once() {
    let home = tempfile::tempdir().unwrap();
    let folder = home.path().join("work");
    fs::create_dir_all(&folder).unwrap();
    let start = Message::request(
        "s1",
        "agent.start",
        json!({"name": "a1", "project": "p1", "folder": folder, "prompt": "work", "autonomy": "teammate"}),
    );
    let dir = home.path().join("yoked");
    let mut n: Option<Node> = None;
    let mut said = Vec::new();
    let fast = (Duration::from_millis(10), Duration::from_secs(20));
    let body = resend(&start, fast, &|| true, &mut |m| {
        // Between two nodes, then on one being replaced, then one whose answer is lost.
        match said.len() {
            1 => {
                let node = agent_node(home.path());
                node.shared.lock().replacing = Some(Instant::now() + Duration::from_secs(60));
                n = Some(node);
            }
            2 => n.as_ref().unwrap().shared.lock().replacing = None,
            _ => {}
        }
        let sent = through_call(&dir, m);
        said.push(match &sent {
            Sent::Answer { ok, body } => format!("{ok} retry {}", body.contains_key("retry")),
            Sent::NotTaken(why) | Sent::Unanswered(why) => why.clone(),
        });
        if said.len() == 3 {
            return Sent::Unanswered("lost".into());
        }
        sent
    })
    .unwrap();
    let n = n.unwrap();
    let _end = EndAgents(n.shared.clone());
    assert_eq!(
        said,
        [
            "exit 3",
            "false retry true",
            "true retry false",
            "true retry false"
        ]
    );
    let agents = n.shared.lock().agents.list();
    assert_eq!(agents.len(), 1, "{agents:?}");
    assert_eq!(body["result"], agents[0].id.as_str());
}

#[test]
fn a_start_isnt_sent_again_after_a_stop_or_a_refusal() {
    let d = tempfile::tempdir().unwrap();
    let stop = Arc::new(crate::stop::Stop::load(d.path()));
    let start = Message::request("s1", "agent.start", json!({}));
    let wait = (Duration::from_millis(1), Duration::from_secs(5));
    let unstopped = stop.unstopped_since();
    let mut sent = 0;
    let r = resend(&start, wait, &unstopped, &mut |_| {
        sent += 1;
        // Resumed before the next try, which is still one asked for before the Stop.
        stop.stop("test");
        stop.resume(&[]).unwrap();
        Sent::NotTaken("exit 3".into())
    });
    assert_eq!((r.is_err(), sent), (true, 1), "{r:?}");
    assert!(stop.unstopped_since()(), "a new one goes");

    let mut sent = 0;
    let r = resend(&start, wait, &|| true, &mut |_| {
        sent += 1;
        let body = json!({"error": "no"}).as_object().unwrap().clone();
        Sent::Answer { ok: false, body }
    });
    assert_eq!(sent, 1);
    assert!(r.unwrap_err().ends_with("no"));
}

#[test]
fn work_ends_when_the_server_drops_the_project_or_the_node_but_not_while_it_cant_read() {
    let mut r = rig();
    let (mut a, mut b) = (r.agent("a1"), r.agent("b1"));
    let mut s = r.server(LEASE, json!([]));
    holds(&mut s, &mut a, "t-1");
    s.send(json!({"type": "detached", "project": r.room, "reason": "unread"}));
    s.until("attach");
    s.send(json!({"type": "live", "project": r.room, "seq": 0}));
    s.find("a ping still naming it", &held);
    assert!(a.runs(), "ended over a read that failed");
    s.send(json!({"type": "detached", "project": r.room, "reason": "no_project"}));
    a.ends();

    let follow = json!({"projects": [r.room]});
    r.c.ask("f2", "node.follow", follow);
    s.until("attach");
    s.send(json!({"type": "live", "project": r.room, "seq": 0}));
    holds(&mut s, &mut b, "t-2");
    let _ = s.ws.close(Some(tungstenite::protocol::CloseFrame {
        code: 4003.into(),
        reason: "revoked".into(),
    }));
    b.ends();
}

#[test]
fn an_agent_told_its_take_got_no_answer_can_take_another_task() {
    let d = tempfile::tempdir().unwrap();
    let room = "a".repeat(32);
    let mut w = work::Work::open(d.path()).unwrap();
    let first = w.take(&room, "a1", "a1", "t-1").unwrap();
    assert_eq!(w.to_send(&|_| true).unwrap()[0]["task"], "t-1");
    let busy = w.take(&room, "a1", "a1", "t-2").unwrap_err();
    assert!(busy.contains("already asking for t-1"), "{busy}");
    w.left(&first);
    let second = w.take(&room, "a1", "a1", "t-2").unwrap();
    let sent = w.to_send(&|_| true).unwrap();
    assert_eq!(sent.len(), 1, "{sent:?}");
    assert_eq!(sent[0]["task"], "t-2");
    // The server gave it the first after all: no ping keeps that, and asking again uses it.
    let yes =
        json!({"type": "answer", "id": first, "status": 200, "body": {"task": "t-1", "fence": 1}});
    w.answered(&yes).unwrap();
    assert!(!held(&w.ping(&|_| true)));
    w.left(&second);
    assert_eq!(w.take(&room, "a1", "a1", "t-1").unwrap(), first);
    assert_eq!(w.ping(&|_| true)["held"][0]["task"], "t-1");
    // A person stopped it.
    let stops = json!({"lost": [], "stops": [{"task": "t-1", "fence": 1}]});
    w.leases(&room, &stops).unwrap();
    let sent = w.to_send(&|_| true).unwrap();
    assert_eq!(sent.len(), 1, "{sent:?}");
    assert_eq!(sent[0]["outcome"], "not_found");
}

#[test]
fn unreadable_work_ends_every_agent_that_may_hold_some() {
    let home = tempfile::tempdir().unwrap();
    fs::create_dir_all(home.path().join("yoked")).unwrap();
    fs::write(home.path().join("yoked").join(work::WORK_FILE), "{half").unwrap();
    // Started once more before any agent was ended: it still counts as unread.
    drop(work::Work::open(&home.path().join("yoked")).unwrap());
    let n = agent_node(home.path());
    let _end = EndAgents(n.shared.clone());
    fs::write(home.path().join("bin/claude"), ASKER).unwrap();
    let mut c = Client::connected(&n);
    // Under a room's id, and as the app names a project, though the node follows neither now.
    let (by_room, by_app) = (
        asker(&mut c, home.path(), &"a".repeat(32), "a1"),
        asker(&mut c, home.path(), "p1", "b1"),
    );
    let lead = asker_as(&mut c, home.path(), "p1", "c1", "concierge");
    let quit = Arc::new(AtomicBool::new(false));
    let (s, q) = (n.shared.clone(), quit.clone());
    // one-shot: ends when the test sets `quit`.
    let t = std::thread::spawn(move || work::work_loop(&s, &q));
    by_room.ends();
    by_app.ends();
    quit.store(true, Ordering::SeqCst);
    t.join().unwrap();
    assert!(lead.runs(), "a Concierge takes no task");
    let said = n.shared.lock().events_after(0).unwrap();
    let mut named: Vec<Value> = (said.iter().map(body))
        .filter(|e| e["kind"] == "work.unread")
        .map(|e| e["agent"].clone())
        .collect();
    named.sort_by_key(Value::to_string);
    assert_eq!(named, ["a1", "b1"]);
}

#[test]
fn an_agent_missing_from_an_unreadable_roster_is_still_found_and_ended() {
    let mut r = rig();
    let mut a = r.agent("a1");
    let mut s = r.server(LEASE, json!([]));
    holds(&mut s, &mut a, "t-1");
    r.quit.store(true, Ordering::SeqCst);
    fs::write(r.n.dir.join("agents/agents.json"), "{half").unwrap();
    let again = Server::open(r.home.path(), None).unwrap();
    let known = again.agents.get("a1").expect("known from its task");
    assert_eq!(known.life, Life::Running);
    let how = agents::stop(Some(known), Duration::from_millis(500)).unwrap();
    assert_eq!(how, (agents::Outcome::Cancelled, true));
    assert!(!a.runs());
}

#[test]
fn a_process_left_by_an_agent_that_ended_works_on_nothing() {
    let mut r = rig();
    let a = r.agent("a1");
    let roster = r.n.dir.join("agents/agents.json");
    let running = fs::read(&roster).unwrap();
    // SAFETY: a plain kill of this test's own process.
    unsafe { libc::kill(a.root, libc::SIGKILL) };
    wait_for("its exit", &|| {
        r.n.shared.lock().agents.get("a1").unwrap().life == Life::Exited
    });
    // As a node that wasn't running when it ended finds it.
    fs::write(&roster, running).unwrap();
    let again = agents::Agents::open(&r.n.dir).unwrap();
    assert!(tree::running(a.child));
    assert_eq!(again.running().len(), 1, "Stop still ends what it left");
    assert_eq!(again.working(), []);
    assert_eq!(again.working_in(None).len(), 1, "nothing is known of it");
}

#[test]
fn a_stop_that_meets_a_finish_still_ends_the_agent() {
    let mut r = rig();
    let (mut a, mut b) = (r.agent("a1"), r.agent("b1"));
    let mut s = r.server(LEASE, json!([]));
    holds(&mut s, &mut a, "t-1");
    holds(&mut s, &mut b, "t-2");
    a.ask("finish_task", json!({"task": "t-1"}));
    let finish = s.until("finish");
    s.answer(&finish, 200, json!({"task": "t-1", "stopped": true}));
    a.ends();

    // Finished while away, and stopped meanwhile: the Stop is acted on first.
    drop(s);
    b.ask("finish_task", json!({"task": "t-2"}));
    let f = r.n.dir.join(work::WORK_FILE);
    wait_for("the node to have the finish", &|| {
        fs::read_to_string(&f).is_ok_and(|t| t.contains(r#""kind":"finish""#))
    });
    let mut s = r.server(LEASE, json!([{"task": "t-2", "fence": 1}]));
    let finish = s.until("finish");
    assert!(!b.runs(), "sent while the agent runs");
    s.answer(&finish, 200, json!({"task": "t-2", "stopped": true}));
    for _ in 0..5 {
        s.next();
    }
    assert_eq!(s.seen, ["attach", "finish"]);
}

/// What a test's clock says.
type Now = std::sync::atomic::AtomicU64;

/// A [`work::Work`] on `clock` whose agent a1 waits to hear of t-1, its first ping sent.
fn waiting(dir: &Path, clock: fn() -> u64) -> (work::Work, String, Agent, Value) {
    let mut w = work::Work::open(dir).unwrap();
    w.clock = clock;
    w.connected(Some(LEASE));
    let id = w.take(&"a".repeat(32), "a1", "a1", "t-1").unwrap();
    let take = w.to_send(&|_| true).unwrap().remove(0);
    let yes = json!({"type": "answer", "id": take["id"], "status": 200, "body": {"task": "t-1", "fence": 1}});
    w.answered(&yes).unwrap();
    let ping = w.ping(&|_| true);
    (w, id, an_agent("a1"), ping)
}

fn renew(w: &mut work::Work, ping: &Value) {
    let yes = json!({"lost": [], "stops": [], "ping": ping["id"]});
    w.leases(&"a".repeat(32), &yes).unwrap();
}

#[test]
fn a_lease_runs_out_by_a_clock_that_goes_on_through_sleep_and_restarts() {
    static NOW: Now = Now::new(5_000);
    let clock = || NOW.load(Ordering::SeqCst);
    let d = tempfile::tempdir().unwrap();
    let (mut w, id, a, ping) = waiting(d.path(), clock);
    renew(&mut w, &ping);
    assert_eq!(w.answer(&id, &a, false), work::Answer::Yes);
    NOW.store(5_000 + 539_000, Ordering::SeqCst);
    assert!(w.due_to_end(&|_| true).is_empty());

    let mut again = work::Work::open(d.path()).unwrap();
    again.clock = clock;
    assert!(again.due_to_end(&|_| true).is_empty(), "still in time");
    NOW.store(5_000 + 540_000, Ordering::SeqCst);
    assert_eq!(again.due_to_end(&|_| true).len(), 1);

    // Another boot: that clock started over, so it says nothing of this lease.
    let f = d.path().join(work::WORK_FILE);
    let mut v: Value = serde_json::from_slice(&fs::read(&f).unwrap()).unwrap();
    v["held"][&id]["end"] = false.into();
    v["held"][&id]["boot"] = "another".into();
    fs::write(&f, v.to_string()).unwrap();
    NOW.store(5_000, Ordering::SeqCst);
    let mut again = work::Work::open(d.path()).unwrap();
    again.clock = clock;
    assert_eq!(again.due_to_end(&|_| true).len(), 1);
}

#[test]
fn an_answer_read_after_the_lease_ran_out_gives_the_agent_nothing() {
    static NOW: Now = Now::new(5_000);
    let d = tempfile::tempdir().unwrap();
    let (mut w, id, a, ping) = waiting(d.path(), || NOW.load(Ordering::SeqCst));
    // The Mac slept before it read the answer.
    NOW.store(5_000 + 660_000, Ordering::SeqCst);
    renew(&mut w, &ping);
    assert!(matches!(w.answer(&id, &a, false), work::Answer::No(_)));
    assert!(w.due_to_end(&|_| true).is_empty(), "it never had the task");
}

#[test]
fn a_stop_nobody_here_can_place_isnt_put_on_a_take_the_server_refused() {
    let d = tempfile::tempdir().unwrap();
    let room = "a".repeat(32);
    let mut w = work::Work::open(d.path()).unwrap();
    w.take(&room, "b1", "b1", "t-1").unwrap();
    let take = w.to_send(&|_| true).unwrap().remove(0);
    let no =
        json!({"type": "answer", "id": take["id"], "status": 409, "body": {"error": "leased"}});
    w.answered(&no).unwrap();
    let stops = json!({"lost": [], "stops": [{"task": "t-1", "fence": 4}]});
    w.leases(&room, &stops).unwrap();
    let sent = w.to_send(&|_| true).unwrap();
    assert_eq!(
        (&sent[0]["fence"], &sent[0]["outcome"]),
        (&json!(4), &json!("unconfirmed"))
    );
}

#[test]
fn only_tasks_agents_have_or_wait_for_count_toward_what_one_ping_can_name() {
    let d = tempfile::tempdir().unwrap();
    let room = "a".repeat(32);
    let mut w = work::Work::open(d.path()).unwrap();
    for i in 0..205 {
        let a = format!("gone{i}");
        let id = w.take(&room, &a, &a, "t-1").unwrap();
        w.left(&id);
    }
    for i in 0..200 {
        let a = format!("a{i}");
        w.take(&room, &a, &a, "t-1").unwrap();
    }
    assert!(w.take(&room, "one-more", "one-more", "t-1").is_err());
}

#[test]
fn a_finished_task_is_forgotten_and_a_late_stop_of_it_spares_the_agents_next_task() {
    let d = tempfile::tempdir().unwrap();
    let room = "a".repeat(32);
    let (mut w, id, a, ping) = waiting(d.path(), || 5_000);
    renew(&mut w, &ping);
    assert_eq!(w.answer(&id, &a, false), work::Answer::Yes);
    let yes = |w: &mut work::Work, body: Value| {
        let ask = w.to_send(&|_| true).unwrap().remove(0);
        let yes = json!({"type": "answer", "id": ask["id"], "status": 200, "body": body});
        w.answered(&yes).unwrap();
    };
    w.finish("a1", "t-1").unwrap();
    yes(&mut w, json!({"task": "t-1"}));
    let next = w.take(&room, "a1", "a1", "t-2").unwrap();
    yes(&mut w, json!({"task": "t-2", "fence": 1}));
    let ping = w.ping(&|_| true);
    renew(&mut w, &ping);
    assert_eq!(w.answer(&next, &a, false), work::Answer::Yes);
    let stop = json!({"lost": [], "stops": [{"task": "t-1", "fence": 1}]});
    w.leases(&room, &stop).unwrap();
    assert!(w.due_to_end(&|_| true).is_empty(), "it works on t-2 now");
    w.finish("a1", "t-2").unwrap();
    yes(&mut w, json!({"task": "t-2"}));
    w.leases(&room, &stop).unwrap();
    assert_eq!(w.due_to_end(&|_| true).len(), 1, "it works on nothing else");

    // Long finished, one nobody stopped goes and one whose agent must end stays.
    let f = d.path().join(work::WORK_FILE);
    let mut v: Value = serde_json::from_slice(&fs::read(&f).unwrap()).unwrap();
    for h in v["held"].as_object_mut().unwrap().values_mut() {
        h["at"] = 0.into();
    }
    fs::write(&f, v.to_string()).unwrap();
    drop(work::Work::open(d.path()).unwrap());
    let v: Value = serde_json::from_slice(&fs::read(&f).unwrap()).unwrap();
    let held = v["held"].as_object().unwrap().values();
    let kept: Vec<&Value> = held.map(|h| &h["task"]).collect();
    assert_eq!(kept, ["t-1"]);
}

#[test]
fn a_concierge_takes_no_task() {
    let mut r = rig();
    let folder = r.home.path().join("con");
    fs::create_dir_all(&folder).unwrap();
    let p = json!({"name": "con", "project": r.room, "folder": folder, "prompt": "lead", "role": "concierge", "autonomy": "teammate"});
    let ok = r.c.ask("con", "agent.start", p);
    assert_eq!(body(&ok)["ok"], true, "{ok:?}");
    let mut a = Asker {
        root: pid_in(&folder.join("root.pid")),
        child: pid_in(&folder.join("bg.pid")),
        folder,
        asked: 0,
    };
    for tool in ["take_task", "finish_task"] {
        a.ask(tool, json!({"task": "t-1"}));
        let no = a.answer()["error"].to_string();
        assert!(no.contains("isn't one of this agent's tools"), "{no}");
    }
}

#[test]
fn a_finish_in_a_project_no_longer_followed_still_reaches_the_server() {
    let mut r = rig();
    let mut a = r.agent("a1");
    let mut s = r.server(LEASE, json!([]));
    holds(&mut s, &mut a, "t-1");
    r.c.ask("f9", "node.follow", json!({"projects": []}));
    s.until("detach");
    a.ask("finish_task", json!({"task": "t-1"}));
    let finish = s.until("finish");
    s.answer(&finish, 200, json!({"task": "t-1", "stopped": true}));
    s.sees_end(&a);
}

/// The node stopped with `a1` holding t-1, its work and roster changed by `edit`: opened again.
fn reopened(r: &mut Rig, a: &mut Asker, edit: &dyn Fn(&Path)) -> Server {
    let mut s = r.server(LEASE, json!([]));
    holds(&mut s, a, "t-1");
    r.quit.store(true, Ordering::SeqCst);
    // Both save the files.
    for l in r.loops.drain(..) {
        l.join().unwrap();
    }
    edit(&r.n.dir);
    Server::open(r.home.path(), None).unwrap()
}

#[test]
fn an_agent_to_end_after_its_finish_is_found_without_the_roster() {
    let mut r = rig();
    let mut a = r.agent("a1");
    let mut again = reopened(&mut r, &mut a, &|dir| {
        let f = dir.join(work::WORK_FILE);
        let mut v: Value = serde_json::from_slice(&fs::read(&f).unwrap()).unwrap();
        for h in v["held"].as_object_mut().unwrap().values_mut() {
            h["finished"] = true.into();
            h["end"] = true.into();
        }
        fs::write(&f, v.to_string()).unwrap();
        fs::write(dir.join("agents/agents.json"), "{half").unwrap();
    });
    assert_eq!(again.work.due_to_end(&|_| false).len(), 1);
    agents::stop(again.agents.get("a1"), Duration::from_millis(500)).unwrap();
    assert!(!a.runs());
}

#[test]
fn an_agent_the_roster_has_only_as_starting_is_still_ended() {
    let mut r = rig();
    let mut a = r.agent("a1");
    let again = reopened(&mut r, &mut a, &|dir| {
        let f = dir.join("agents/agents.json");
        let mut v: Value = serde_json::from_slice(&fs::read(&f).unwrap()).unwrap();
        v["a1"]["life"] = "starting".into();
        v["a1"].as_object_mut().unwrap().remove("pid");
        fs::write(&f, v.to_string()).unwrap();
    });
    agents::stop(again.agents.get("a1"), Duration::from_millis(500)).unwrap();
    assert!(!a.runs());
}

/// Send the one take waiting and give it `fence`.
fn given(w: &mut work::Work, fence: u64) {
    let t = w.to_send(&|_| true).unwrap().remove(0);
    assert_eq!(t["type"], "take");
    let yes = json!({"type": "answer", "id": t["id"], "status": 200, "body": {"task": t["task"], "fence": fence}});
    w.answered(&yes).unwrap();
}

#[test]
fn refused_takes_are_not_kept() {
    let d = tempfile::tempdir().unwrap();
    let room = "a".repeat(32);
    let mut w = work::Work::open(d.path()).unwrap();
    for _ in 0..20 {
        let id = w.take(&room, "a1", "a1", "t-1").unwrap();
        let take = w.to_send(&|_| true).unwrap().remove(0);
        let no =
            json!({"type": "answer", "id": take["id"], "status": 409, "body": {"error": "leased"}});
        w.answered(&no).unwrap();
        w.left(&id);
    }
    let v: Value =
        serde_json::from_slice(&fs::read(d.path().join(work::WORK_FILE)).unwrap()).unwrap();
    assert_eq!(v["held"].as_object().unwrap().len(), 1, "the last alone");
}

#[test]
fn a_stop_is_never_matched_to_a_take_that_wasnt_sent() {
    let d = tempfile::tempdir().unwrap();
    let room = "a".repeat(32);
    fs::write(d.path().join(work::WORK_FILE), "{half").unwrap();
    let mut w = work::Work::open(d.path()).unwrap();
    w.take(&room, "b1", "b1", "t-1").unwrap();
    assert!(w.to_send(&|_| false).unwrap().is_empty());
    let stop = json!({"lost": [], "stops": [{"task": "t-1", "fence": 4}]});
    w.leases(&room, &stop).unwrap();
    let sent = w.to_send(&|_| false).unwrap();
    assert_eq!(sent[0]["outcome"], "unconfirmed", "{sent:?}");

    // One that was sent may have been given its lease, though a restart came before the answer.
    let d = tempfile::tempdir().unwrap();
    let mut w = work::Work::open(d.path()).unwrap();
    w.take(&room, "b1", "b1", "t-1").unwrap();
    assert_eq!(w.to_send(&|_| true).unwrap().len(), 1);
    drop(w);
    let mut w = work::Work::open(d.path()).unwrap();
    w.leases(&room, &stop).unwrap();
    let sent = w.to_send(&|_| false).unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["outcome"], "not_found", "the agent never heard");
}

#[test]
fn asking_again_keeps_to_what_one_mac_may_hold() {
    let d = tempfile::tempdir().unwrap();
    let room = "a".repeat(32);
    let mut w = work::Work::open(d.path()).unwrap();
    let first = w.take(&room, "a", "a", "t-a").unwrap();
    given(&mut w, 1);
    w.left(&first);
    for i in 0..200 {
        let a = format!("b{i}");
        w.take(&room, &a, &a, &format!("t-{i}")).unwrap();
    }
    let no = w.take(&room, "a", "a", "t-a").unwrap_err();
    assert!(no.contains("as many tasks as one Mac may"), "{no}");
}

#[test]
fn a_take_given_up_on_longer_ago_than_a_lease_is_asked_for_anew() {
    let d = tempfile::tempdir().unwrap();
    let room = "a".repeat(32);
    let mut w = work::Work::open(d.path()).unwrap();
    let first = w.take(&room, "a1", "a1", "t-1").unwrap();
    given(&mut w, 1);
    drop(w);
    let f = d.path().join(work::WORK_FILE);
    let mut v: Value = serde_json::from_slice(&fs::read(&f).unwrap()).unwrap();
    let at = v["held"][&first]["at"].as_u64().unwrap();
    v["held"][&first]["at"] = (at - 700).into();
    fs::write(&f, v.to_string()).unwrap();
    let mut w = work::Work::open(d.path()).unwrap();
    let second = w.take(&room, "a1", "a1", "t-1").unwrap();
    assert_ne!(second, first);
    given(&mut w, 2);
    assert_eq!(w.ping(&|_| true)["held"][0]["fence"], 2);
}

#[test]
fn an_older_lease_of_a_task_never_costs_the_agent_that_has_it_now() {
    let d = tempfile::tempdir().unwrap();
    let room = "a".repeat(32);
    let mut w = work::Work::open(d.path()).unwrap();
    // The server gave a1 the task after it stopped waiting, then gave the task to b1.
    let first = w.take(&room, "a1", "a1", "t-1").unwrap();
    given(&mut w, 1);
    w.left(&first);
    let second = w.take(&room, "b1", "b1", "t-1").unwrap();
    given(&mut w, 2);
    let ping = w.ping(&|_| true);
    renew(&mut w, &ping);
    assert_eq!(w.answer(&second, &an_agent("b1"), false), work::Answer::Yes);
    // a1 asks once more: a take of its own, and no ping names what it had.
    assert_ne!(w.take(&room, "a1", "a1", "t-1").unwrap(), first);
    let ping = w.ping(&|_| true);
    assert_eq!(
        ping["held"],
        json!([{"project": room, "task": "t-1", "fence": 2}])
    );
    assert!(w.due_to_end(&|_| true).is_empty());
}

#[test]
fn a_finish_refused_as_stale_leaves_the_task_no_longer_this_macs() {
    let d = tempfile::tempdir().unwrap();
    let (mut w, id, a, ping) = waiting(d.path(), || 5_000);
    renew(&mut w, &ping);
    assert_eq!(w.answer(&id, &a, false), work::Answer::Yes);
    w.finish("a1", "t-1").unwrap();
    let sent = w.to_send(&|_| true).unwrap().remove(0);
    assert!(w.holds(&id));
    let answer = json!({"type": "answer", "id": sent["id"], "status": 409,
                        "body": {"error": "stale_lease"}});
    w.answered(&answer).unwrap();
    assert!(!w.holds(&id), "it could still save work there");
}

#[test]
fn a_finish_whose_task_is_given_out_again_ends_its_agent_only_when_refused() {
    let room = "a".repeat(32);
    let refused = |why: &str| (409, json!({"error": why}));
    let answers = [
        ((200, json!({"task": "t-1"})), false),
        (refused("stale_lease"), true),
        (refused("id_used"), true),
    ];
    let hears = |status: i32, why: &Value| match why["error"].as_str() {
        Some("stale_lease") => "The task went back to the board: this Mac no longer has it.",
        Some("id_used") => "The project server refused it (id_used).",
        _ => panic!("{status} is no refusal"),
    };
    for ((status, said), ends) in answers {
        let d = tempfile::tempdir().unwrap();
        let (mut w, id, a, ping) = waiting(d.path(), || 5_000);
        renew(&mut w, &ping);
        assert_eq!(w.answer(&id, &a, false), work::Answer::Yes);
        w.finish("a1", "t-1").unwrap();
        let sent = w.to_send(&|_| true).unwrap().remove(0);
        assert_eq!(sent["type"], "finish");
        let next = w.take(&room, "b1", "b1", "t-1").unwrap();
        given(&mut w, 9);
        let ping = w.ping(&|_| true);
        assert_eq!(
            ping["held"],
            json!([{"project": room, "task": "t-1", "fence": 9}])
        );
        // b1 waits to hear of a1.
        renew(&mut w, &ping);
        assert_eq!(
            w.answer(&next, &an_agent("b1"), false),
            work::Answer::Waiting
        );
        assert!(w.due_to_end(&|_| true).is_empty());
        assert!(w.holds(&id));
        let answer = json!({"type": "answer", "id": sent["id"], "status": status, "body": said});
        w.answered(&answer).unwrap();
        assert!(!w.holds(&id), "{said}: it could still save work there");
        let due = w.due_to_end(&|_| true);
        let who: Vec<&str> = due.iter().map(|(_, a)| a.as_str()).collect();
        assert_eq!(who, if ends { vec!["a1"] } else { vec![] }, "{said}");
        // a1 is told how it went, and b1 starts only once a1 no longer works on it.
        let b1 = w.answer(&next, &an_agent("b1"), false);
        if ends {
            assert_eq!(b1, work::Answer::Waiting);
            let no = w.finish("a1", "t-1").unwrap_err();
            assert_eq!(no, hears(status, &said));
            assert!(w.waits_for_end(&next), "not for the server");
            let how = (crate::yoked::done::State::Done, "cancelled".to_string());
            assert!(w.ended(&due[0].0, how).is_some());
            let b1 = w.answer(&next, &an_agent("b1"), false);
            assert_eq!(b1, work::Answer::Yes);
        } else {
            assert_eq!(b1, work::Answer::Yes);
            let again = w.finish("a1", "t-1").unwrap();
            assert_eq!(w.answer(&again, &a, true), work::Answer::Yes);
            assert_eq!(
                (w.note_finished(&again), w.note_finished(&again)),
                (true, false)
            );
        }
    }
}

#[test]
fn a_lost_lease_ends_the_agent_even_while_its_finish_is_out() {
    let d = tempfile::tempdir().unwrap();
    let (mut w, id, a, ping) = waiting(d.path(), || 5_000);
    renew(&mut w, &ping);
    assert_eq!(w.answer(&id, &a, false), work::Answer::Yes);
    w.finish("a1", "t-1").unwrap();
    let sent = w.to_send(&|_| true).unwrap().remove(0);
    let ping = w.ping(&|_| true);
    let lost = json!({"lost": ["t-1"], "stops": [], "ping": ping["id"]});
    w.leases(&"a".repeat(32), &lost).unwrap();
    let yes = json!({"type": "answer", "id": sent["id"], "status": 200, "body": {"task": "t-1"}});
    w.answered(&yes).unwrap();
    let other = w.take("p1", "a1", "a1", "t-2").unwrap_err();
    assert_eq!(other, "This agent is being ended.");
    let no = w.finish("a1", "t-1").unwrap_err();
    assert_eq!(no, "The task is done, but this agent is being ended.");
    assert_eq!(w.due_to_end(&|_| true).len(), 1);
}

#[test]
fn a_task_taken_back_after_its_agent_ended_is_no_longer_this_macs() {
    let room = "a".repeat(32);
    for given_again in [false, true] {
        let d = tempfile::tempdir().unwrap();
        let (mut w, id, a, ping) = waiting(d.path(), || 5_000);
        renew(&mut w, &ping);
        assert_eq!(w.answer(&id, &a, false), work::Answer::Yes);
        let ping = w.ping(&|_| true);
        assert!(held(&ping));
        let due = w.due_to_end(&|_| false);
        let how = (
            crate::yoked::done::State::Done,
            "already_finished".to_string(),
        );
        assert!(w.ended(&due[0].0, how).is_some());
        assert!(w.holds(&id), "until the server says otherwise");
        if given_again {
            w.take(&room, "b1", "b1", "t-1").unwrap();
            given(&mut w, 9);
        } else {
            let lost = json!({"lost": ["t-1"], "stops": [], "ping": ping["id"]});
            w.leases(&room, &lost).unwrap();
        }
        assert!(!w.holds(&id), "given again: {given_again}");
    }
}

#[test]
fn a_finish_refused_while_the_agent_still_has_the_task_ends_nobody() {
    let d = tempfile::tempdir().unwrap();
    let (mut w, id, a, ping) = waiting(d.path(), || 5_000);
    renew(&mut w, &ping);
    assert_eq!(w.answer(&id, &a, false), work::Answer::Yes);
    w.finish("a1", "t-1").unwrap();
    let sent = w.to_send(&|_| true).unwrap().remove(0);
    let no =
        json!({"type": "answer", "id": sent["id"], "status": 409, "body": {"error": "id_used"}});
    w.answered(&no).unwrap();
    assert!(w.due_to_end(&|_| true).is_empty());
    assert!(held(&w.ping(&|_| true)), "it goes on having it");
}

#[test]
fn a_start_whose_node_died_says_it_may_have_run() {
    let home = tempfile::tempdir().unwrap();
    let dir = home.path().join("yoked");
    fs::create_dir_all(&dir).unwrap();
    let at = crate::yoked::log::now_secs();
    let done = json!({"id": "s1", "state": "running", "at": at});
    fs::write(dir.join("done.jsonl"), format!("{done}\n")).unwrap();
    let _n = agent_node(home.path());
    let folder = home.path().join("work");
    fs::create_dir_all(&folder).unwrap();
    let p = json!({"name": "a1", "project": "p1", "folder": folder, "prompt": "work", "autonomy": "teammate"});
    let start = Message::request("s1", "agent.start", p);
    let fast = (Duration::from_millis(10), Duration::from_secs(5));
    let e = resend(&start, fast, &|| true, &mut |m| through_call(&dir, m)).unwrap_err();
    assert!(e.contains("it may have been done"), "{e}");
}
