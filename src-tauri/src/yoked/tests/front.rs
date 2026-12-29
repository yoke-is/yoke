//! Front-line sessions on a real node and socket, with a stand-in Claude Code.

use super::*;
use crate::instant::node::{FrontLine, Piece};
use crate::instant::pool::{self, Pool};
use crate::instant::scope::{Epoch, Epochs, Scope, Switches, Writer};
use crate::instant::session::AccountId;
use crate::yoked::front::{self, Reason, Say, Start};

/// A stand-in Claude Code that stays up and answers each message by its words: `slow` starts and
/// never ends, `crash` starts and exits, `limit` fails its turn, anything else is answered in two
/// pieces. It leaves a child in a session of its own, notes what it was given in `$FRONT_NOTES`,
/// and takes no message while `$FRONT_NOTES/hold` is there.
const FRONT_CLAUDE: &str = r#"#!/bin/sh
notes=NOTES
echo $$ >> "$notes/pids"
printf '%s\n' "$@" > "$notes/args.$$"
env > "$notes/env.$$"
pwd > "$notes/pwd.$$"
ls -A > "$notes/ls.$$"
perl -e 'use POSIX; POSIX::setsid(); exec "SLEEP", "1000"' >/dev/null 2>&1 </dev/null &
echo $! >> "$notes/pids"
[ -f "$notes/no-token" ] && { echo 'This account has no token.' >&2; exit 78; }
while read -r line; do
  printf '%s\n' "$line" >> "$notes/in"
  case "$line" in
    *control_request*)
      while [ -f "$notes/hold" ]; do sleep 0.05; done
      echo '{"type":"control_response","response":{"subtype":"success","request_id":"open"}}'; continue ;;
  esac
  echo '{"type":"system","subtype":"init","session_id":"s1"}'
  delta() { echo '{"type":"stream_event","parent_tool_use_id":null,"event":{"delta":{"type":"text_delta","text":"'"$1"'"}}}'; }
  case "$line" in
    *slow*) delta 'Let me' ;;
    *crash*) delta 'Let me'; exit 1 ;;
    *limit*) echo '{"type":"result","subtype":"error","is_error":true,"errors":["You hit your limit"]}' ;;
    *)
      delta 'I have '; delta 'it.'
      echo '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"text","text":"I have it."}]}}'
      echo '{"type":"result","subtype":"success","is_error":false,"result":"I have it."}' ;;
  esac
done
"#;

struct Stage {
    n: Node,
    notes: PathBuf,
    _d: tempfile::TempDir,
}

impl Drop for Stage {
    fn drop(&mut self) {
        front::stop(&self.n.shared);
    }
}

/// Ends every session when an assertion fails, so a thread still waiting for one's answer gets it
/// and the test fails at once.
struct EndIfFailing<'a>(&'a Shared);

impl Drop for EndIfFailing<'_> {
    fn drop(&mut self) {
        if std::thread::panicking() {
            front::stop(self.0);
        }
    }
}

fn runtime(yoke: &Path, notes: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let bin = yoke.join("bin");
    fs::create_dir_all(&bin).unwrap();
    fs::create_dir_all(notes).unwrap();
    let claude = bin.join("claude");
    // A copy of its own: macOS hides whose child one of Apple's programs is.
    let sleep = own_sleep(yoke).display().to_string();
    let script = FRONT_CLAUDE
        .replace("NOTES", &format!("'{}'", notes.display()))
        .replace("SLEEP", &sleep);
    fs::write(&claude, script).unwrap();
    fs::set_permissions(&claude, fs::Permissions::from_mode(0o755)).unwrap();
}

/// A node with one signed-in account, `acc-2`, kept as a folder.
fn stage() -> Stage {
    staged(Timing::default())
}

fn staged(timing: Timing) -> Stage {
    let d = tempfile::tempdir().unwrap();
    let y = d.path();
    let notes = y.join("notes");
    runtime(y, &notes);
    let folder = y.join("login-2");
    fs::create_dir_all(&folder).unwrap();
    fs::write(
        folder.join(".claude.json"),
        r#"{"oauthAccount":{"emailAddress":"sam@example.com"}}"#,
    )
    .unwrap();
    fs::create_dir_all(y.join("app")).unwrap();
    let account = |id: &str, dir: &Path| json!({"id": id, "provider": "claude", "label": id, "dir": dir, "expected_email": null});
    let accounts =
        json!({"accounts": [account("acc-2", &folder), account("acc-3", &y.join("none"))]});
    fs::write(y.join("app/accounts.json"), accounts.to_string()).unwrap();
    Stage {
        n: node(y, Arc::default(), timing),
        notes,
        _d: d,
    }
}

impl Stage {
    fn app(&self) -> FrontLine {
        FrontLine::connect(&self.n.dir).unwrap()
    }

    /// Every process the stand-ins noted: each one's own and its child's.
    fn pids(&self) -> Vec<i32> {
        let pids = fs::read_to_string(self.notes.join("pids")).unwrap_or_default();
        pids.lines().map(|l| l.parse().unwrap()).collect()
    }

    fn all_ended(&self) -> bool {
        self.pids()
            .iter()
            .all(|&p| !crate::yoked::tree::running(p) || crate::yoked::tree::zombie(p))
    }

    /// What the one stand-in noted as `what`.
    fn noted(&self, what: &str) -> String {
        fs::read_to_string(self.notes.join(format!("{what}.{}", self.pids()[0]))).unwrap()
    }
}

fn wanted(account: &str) -> Start {
    serde_json::from_value(json!({
        "model": "claude-sonnet-5-6", "effort": "low", "account": account,
        "system": "You are Marlow. Reply shortly.",
    }))
    .unwrap()
}

fn say(session: &str, channel: &str, text: &str) -> Say {
    Say {
        session: session.into(),
        scope: Scope {
            project: "p1".into(),
            channel: channel.into(),
            author: Writer::Host,
            epoch: Epoch::default(),
        },
        text: text.into(),
    }
}

fn reason<T: std::fmt::Debug>(r: Result<T, crate::instant::node::Failed>) -> Reason {
    r.unwrap_err().reason
}

fn wait_for_words(rx: &std::sync::mpsc::Receiver<Piece>) {
    assert_eq!(
        rx.recv_timeout(HANG).unwrap(),
        Piece::Delta("Let me".into())
    );
}

#[test]
fn a_session_answers_in_pieces_and_then_whole_on_the_account_it_was_started_on() {
    let s = stage();
    let app = s.app();
    let got = app.start(&wanted("acc-2")).unwrap();
    assert_eq!(got.account().as_str(), "acc-2");
    assert!(got.bound().is_none(), "a spare is nobody's");
    assert_eq!(
        (got.runtime.as_str(), got.model.as_str()),
        ("claude", "claude-sonnet-5-6")
    );

    let mut pieces = Vec::new();
    let text = app
        .send(&say(&got.session, "general", "Hello?"), |p| pieces.push(p))
        .unwrap();
    assert_eq!(text, "I have it.");
    assert_eq!(
        pieces,
        [
            Piece::Delta("I have ".into()),
            Piece::Delta("it.".into()),
            Piece::Text("I have it.".into())
        ]
    );
    let row = &app.list().unwrap()[0];
    assert_eq!(
        (
            row["state"].as_str(),
            row["messages"].as_u64(),
            row["bound"]["channel"].as_str()
        ),
        (Some("ready"), Some(1), Some("general"))
    );

    let login = format!("CLAUDE_CONFIG_DIR={}/login-2", s._d.path().display());
    assert!(s.noted("env").lines().any(|l| l == login));
    let args = s.noted("args");
    for flag in [
        "--no-session-persistence",
        "--include-partial-messages",
        "--system-prompt-file",
    ] {
        assert!(args.lines().any(|a| a == flag), "{flag}: {args}");
    }
    assert!(
        !args.contains("Marlow"),
        "every process can read a command line"
    );
    assert_eq!(s.noted("ls"), "", "it runs in an empty folder");
}

#[test]
fn a_new_session_sees_only_the_warm_up_before_it_is_ready() {
    let s = stage();
    let app = s.app();
    app.start(&wanted("acc-2")).unwrap();
    let given = fs::read_to_string(s.notes.join("in")).unwrap();
    let said: Vec<&str> = given
        .lines()
        .filter(|l| l.contains(r#""type":"user""#))
        .collect();
    assert_eq!(said.len(), 1, "{given}");
    assert!(
        said[0].contains("This is a check that you are ready."),
        "{given}"
    );
}

#[test]
fn a_session_never_takes_another_conversation_s_message() {
    let s = stage();
    let app = s.app();
    let id = app.start(&wanted("acc-2")).unwrap().session;
    app.send(&say(&id, "general", "Hello?"), |_| {}).unwrap();
    assert_eq!(
        reason(app.send(&say(&id, "design", "zqxv"), |_| {})),
        Reason::Bound
    );
    let mut newer = say(&id, "general", "zqxv");
    newer.scope.epoch.person = 1;
    assert_eq!(reason(app.send(&newer, |_| {})), Reason::Bound);
    assert!(!fs::read_to_string(s.notes.join("in"))
        .unwrap()
        .contains("zqxv"));
}

#[test]
fn a_session_takes_one_message_at_a_time_and_ending_it_throws_its_words_away() {
    let s = stage();
    let app = s.app();
    let id = app.start(&wanted("acc-2")).unwrap().session;
    let (tx, rx) = std::sync::mpsc::channel();
    // one-shot: joined before the scope ends.
    std::thread::scope(|scope| {
        let _end = EndIfFailing(&s.n.shared);
        let slow = scope.spawn(|| app.send(&say(&id, "general", "slow"), |p| tx.send(p).unwrap()));
        wait_for_words(&rx);
        assert_eq!(
            reason(app.send(&say(&id, "general", "Hello?"), |_| {})),
            Reason::Busy
        );
        app.end(&id).unwrap();
        assert_eq!(reason(slow.join().unwrap()), Reason::Gone);
    });
    assert!(s.all_ended());
    assert_eq!(app.list().unwrap(), Vec::<Value>::new());
    assert_eq!(
        reason(app.send(&say(&id, "general", "Hello?"), |_| {})),
        Reason::Gone
    );
    app.end(&id).unwrap();
}

#[test]
fn a_crash_or_a_failed_turn_answers_the_message_at_once() {
    let s = stage();
    let app = s.app();
    let id = app.start(&wanted("acc-2")).unwrap().session;
    let limit = app.send(&say(&id, "general", "limit"), |_| {}).unwrap_err();
    assert_eq!(
        (limit.reason, limit.why.as_str()),
        (Reason::Failed, "You hit your limit")
    );
    // Its process still runs, so it can be tried again.
    app.send(&say(&id, "general", "Hello?"), |_| {}).unwrap();
    assert_eq!(
        reason(app.send(&say(&id, "general", "crash"), |_| {})),
        Reason::Gone
    );
    // What it had started goes too.
    wait_for("the crashed session's child", &|| s.all_ended());
    wait_for("the session to be forgotten", &|| {
        app.list().unwrap().is_empty()
    });
}

#[test]
fn a_session_that_ends_as_it_starts_says_what_it_printed() {
    let s = stage();
    let app = s.app();
    fs::write(s.notes.join("no-token"), "").unwrap();
    let e = app.start(&wanted("acc-2")).unwrap_err();
    assert_eq!(e.reason, Reason::Gone);
    assert_eq!(
        e.why,
        "It ended before it answered. This account has no token."
    );
    assert!(s.all_ended());
    assert_eq!(app.list().unwrap(), Vec::<Value>::new());
}

#[test]
fn a_message_that_begins_with_a_slash_isn_t_a_command() {
    let s = stage();
    let app = s.app();
    let id = app.start(&wanted("acc-2")).unwrap().session;
    app.send(&say(&id, "general", " /context please"), |_| {})
        .unwrap();
    let given = fs::read_to_string(s.notes.join("in")).unwrap();
    let last: Value = serde_json::from_str(given.lines().last().unwrap()).unwrap();
    assert_eq!(
        last["message"]["content"],
        "The message is:\n /context please"
    );
}

#[test]
fn stop_ends_every_session_s_whole_tree_and_none_starts_until_resume() {
    let s = stage();
    let app = s.app();
    let (a, b) = (
        app.start(&wanted("acc-2")).unwrap().session,
        app.start(&wanted("acc-2")).unwrap().session,
    );
    let mut c = Client::connected(&s.n);
    let (tx, rx) = std::sync::mpsc::channel();
    // one-shot: joined before the scope ends.
    std::thread::scope(|scope| {
        let _end = EndIfFailing(&s.n.shared);
        let slow = scope.spawn(|| app.send(&say(&a, "general", "slow"), |p| tx.send(p).unwrap()));
        wait_for_words(&rx);
        // As the app's own Stop asks.
        let stop = body(&c.ask("s1", "stop", json!({"agents_only": true})));
        assert_eq!(stop["ok"], true, "{stop}");
        assert_eq!(s.pids().len(), 4, "two sessions, each with a child");
        assert!(s.all_ended(), "Stop answered before they had ended");
        assert_eq!(reason(slow.join().unwrap()), Reason::Stopped);
    });
    assert_eq!(reason(app.start(&wanted("acc-2"))), Reason::Stopped);
    assert_eq!(
        reason(app.send(&say(&b, "general", "Hello?"), |_| {})),
        Reason::Stopped
    );
    assert_eq!(s.pids().len(), 4, "nothing started while stopped");
    assert_eq!(app.list().unwrap(), Vec::<Value>::new());

    assert_eq!(body(&c.ask("r1", "resume", json!({})))["ok"], true);
    app.start(&wanted("acc-2")).unwrap();
}

#[test]
fn a_stop_ends_a_session_still_starting_though_resume_came_at_once() {
    let s = stage();
    let app = s.app();
    fs::write(s.notes.join("hold"), "").unwrap();
    let mut c = Client::connected(&s.n);
    // one-shot: joined before the scope ends.
    std::thread::scope(|scope| {
        let _end = EndIfFailing(&s.n.shared);
        let start = scope.spawn(|| app.start(&wanted("acc-2")));
        wait_for("the session's process", &|| s.pids().len() == 2);
        assert_eq!(
            body(&c.ask("s1", "stop", json!({"agents_only": true})))["ok"],
            true
        );
        assert!(s.all_ended());
        c.ask("r1", "resume", json!({}));
        fs::remove_file(s.notes.join("hold")).unwrap();
        assert_eq!(reason(start.join().unwrap()), Reason::Stopped);
    });
    assert_eq!(app.list().unwrap(), Vec::<Value>::new());
}

#[test]
fn a_stop_and_resume_before_a_session_is_spawned_call_it_off() {
    let s = stage();
    let app = s.app();
    // The start reads its account from a pipe, so it waits here until it is written to.
    let login = s._d.path().join("login-2/.claude.json");
    let kept = fs::read(&login).unwrap();
    fs::remove_file(&login).unwrap();
    let made = std::process::Command::new("mkfifo").arg(&login).status();
    assert!(made.unwrap().success());
    // No session can be saved, so one that got that far would answer that it failed.
    fs::create_dir(s.n.dir.join("front/agents/agents.json.tmp")).unwrap();
    let mut c = Client::connected(&s.n);
    // one-shot: joined before the scope ends.
    std::thread::scope(|scope| {
        let start = scope.spawn(|| app.start(&wanted("acc-2")));
        // Opens once the start reads it.
        let mut pipe = fs::OpenOptions::new().write(true).open(&login).unwrap();
        let stop = body(&c.ask("s1", "stop", json!({"agents_only": true})));
        assert_eq!(stop["ok"], true);
        assert_eq!(body(&c.ask("r1", "resume", json!({})))["ok"], true);
        pipe.write_all(&kept).unwrap();
        drop(pipe);
        assert_eq!(reason(start.join().unwrap()), Reason::Stopped);
    });
    assert_eq!(app.list().unwrap(), Vec::<Value>::new());
}

#[test]
fn a_stop_that_can_t_be_saved_still_ends_a_session_being_spawned() {
    let s = stage();
    let app = s.app();
    // Its start writes its settings here before spawning it: a pipe holds it there until read.
    let held = s.n.dir.join("front/agents/f1");
    fs::create_dir_all(&held).unwrap();
    let pipe = held.join("settings.json");
    let made = std::process::Command::new("mkfifo").arg(&pipe).status();
    assert!(made.unwrap().success());
    let mut starter = Client::connected(&s.n);
    let asked = json!(wanted("acc-2"));
    // one-shot: a test's start, joined below.
    let start = std::thread::spawn(move || starter.ask("f1", "front.start", asked));
    wait_for("the start", &|| {
        app.list().unwrap().iter().any(|r| r["state"] == "starting")
    });
    // A folder in its place: no request can be saved.
    let done = s.n.dir.join("done.jsonl");
    fs::remove_file(&done).unwrap();
    fs::create_dir(&done).unwrap();
    let mut c = Client::connected(&s.n);
    assert_eq!(body(&c.ask("s1", "stop", json!({})))["ok"], false);
    assert!(!s.n.shared.lock().stopped());
    drop(fs::read(&pipe).unwrap());
    let r = start.join().unwrap();
    assert_eq!(body(&r)["reason"], "stopped", "{r:?}");
    assert!(s.all_ended());
    assert_eq!(app.list().unwrap(), Vec::<Value>::new());
}

#[test]
fn a_session_ends_with_the_connection_that_started_it() {
    let s = stage();
    let (app, other) = (s.app(), s.app());
    app.start(&wanted("acc-2")).unwrap();
    let kept = other.start(&wanted("acc-2")).unwrap().session;
    drop(app);
    wait_for("the first app's session to end", &|| {
        other.list().unwrap().len() == 1
    });
    assert_eq!(other.list().unwrap()[0]["session"], *kept);
    let ended = |p: &&i32| !crate::yoked::tree::running(**p);
    assert_eq!(s.pids().iter().filter(ended).count(), 2);
}

#[test]
fn what_a_crashed_node_left_running_is_ended_by_the_next() {
    let s = stage();
    let app = s.app();
    app.start(&wanted("acc-2")).unwrap();
    // A second node on the same files, as after a crash: it knows them only from what was saved.
    let next = node(s._d.path(), Arc::default(), Timing::default());
    assert!(!s.all_ended());
    front::clear(&next.shared);
    assert!(s.all_ended());
    assert_eq!(next.shared.front().pids(), Vec::<i32>::new());
}

#[test]
fn sessions_have_a_limit_of_their_own_and_are_no_agents_of_the_node() {
    let s = stage();
    let app = s.app();
    // one-shot: joined before the scope ends.
    let ids: Vec<String> = std::thread::scope(|scope| {
        let all: Vec<_> = (0..front::MOST)
            .map(|_| scope.spawn(|| app.start(&wanted("acc-2")).unwrap().session))
            .collect();
        all.into_iter().map(|h| h.join().unwrap()).collect()
    });
    assert_eq!(ids.len(), 8);
    assert_eq!(reason(app.start(&wanted("acc-2"))), Reason::Full);
    let mut c = Client::connected(&s.n);
    assert_eq!(
        body(&c.ask("l1", "agent.list", json!({})))["agents"],
        json!([])
    );
    assert_eq!(s.n.shared.lock().agents.live().len(), 0);
    // Spares are always up, so they mustn't hold back an update of the node.
    let replace = body(&c.ask("n1", "node.replace", json!({})));
    assert_eq!(replace["replacing"], true);
    app.end(&ids[0]).unwrap();
    assert_eq!(reason(app.start(&wanted("acc-2"))), Reason::Replacing);
    c.ask("n2", "node.replace", json!({"cancel": true}));
    app.start(&wanted("acc-2")).unwrap();
}

#[test]
fn a_session_that_couldn_t_be_saved_leaves_nothing_behind() {
    let s = stage();
    let app = s.app();
    // The roster is written here first, so no save goes through.
    let block = s.n.dir.join("front/agents/agents.json.tmp");
    fs::create_dir(&block).unwrap();
    assert_eq!(reason(app.start(&wanted("acc-2"))), Reason::Failed);
    assert_eq!(s.pids(), Vec::<i32>::new());
    assert_eq!(app.list().unwrap(), Vec::<Value>::new());
    fs::remove_dir(&block).unwrap();
    app.start(&wanted("acc-2")).unwrap();
}

/// The app beside the staged node, with one account that has room.
struct AppDesk {
    node: PathBuf,
    dir: PathBuf,
    ai: Arc<AtomicBool>,
}

impl pool::Desk for AppDesk {
    fn connect(&self) -> Result<Arc<dyn pool::Node>, String> {
        Ok(Arc::new(FrontLine::connect(&self.node)?))
    }

    fn switches(&self) -> Switches {
        Switches {
            stopped: false,
            ai: self.ai.load(Ordering::SeqCst),
        }
    }

    fn epochs(&self, project: &str) -> std::io::Result<Epochs> {
        Epochs::load(&self.dir, project)
    }

    fn accounts(&self) -> Result<Vec<AccountId>, String> {
        Ok(vec![AccountId::try_from("acc-2".to_string()).unwrap()])
    }

    fn memory_low(&self) -> bool {
        false
    }
}

#[test]
fn the_pool_keeps_two_spares_on_the_node_and_each_conversation_apart() {
    let s = stage();
    let pool = Pool::with(Box::new(AppDesk {
        node: s.n.dir.clone(),
        dir: s._d.path().join("app"),
        ai: Arc::new(AtomicBool::new(true)),
    }));
    let count = |state: &str, bound: bool| {
        let all = s.n.shared.front().listed();
        let is = |v: &&Value| v["state"] == state && v["bound"].is_object() == bound;
        all.iter().filter(is).count()
    };
    wait_for("two spares", &|| count("ready", false) == 2);
    let ask = |channel: &str, text: &str| {
        let taken = pool.take(&say("", channel, "").scope, HANG).unwrap();
        let id = taken.session().session.clone();
        assert_eq!(taken.send(text, |_| {}).unwrap(), "I have it.");
        id
    };
    let private = ask("private", "zqxv");
    let general = ask("general", "Hello?");
    assert_ne!(private, general);
    assert_eq!(ask("private", "And now?"), private);
    wait_for("the spares' replacements", &|| {
        count("ready", false) >= 2 && count("ready", true) == 2
    });
    drop(pool);
    wait_for("the end of all", &|| s.all_ended());
}

#[test]
fn the_pool_ends_sessions_still_warming_up_once_ai_is_off() {
    // No ping finds the connection closed within the test.
    let s = staged(Timing {
        ping: HANG * 10,
        ..Timing::default()
    });
    let hold = s.notes.join("hold");
    fs::write(&hold, "").unwrap();
    let ai = Arc::new(AtomicBool::new(true));
    let _pool = Pool::with(Box::new(AppDesk {
        node: s.n.dir.clone(),
        dir: s._d.path().join("app"),
        ai: ai.clone(),
    }));
    wait_for("two processes and a child of each", &|| s.pids().len() == 4);
    assert!(!s.all_ended());
    ai.store(false, Ordering::SeqCst);
    wait_for("the end of all", &|| s.all_ended());
    wait_for("the node to forget them", &|| {
        s.n.shared.front().listed().is_empty()
    });
}

#[test]
fn a_node_without_these_methods_is_said_to_be_too_old() {
    let d = tempfile::tempdir().unwrap();
    let sock = std::os::unix::net::UnixListener::bind(d.path().join("call.sock")).unwrap();
    // one-shot: answers one connect.
    let old = std::thread::spawn(move || {
        let mut conn = sock.accept().unwrap().0;
        let mut line = String::new();
        BufReader::new(conn.try_clone().unwrap())
            .read_line(&mut line)
            .unwrap();
        let asked: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(asked["method"], "connect");
        let methods = json!([
            "agent.start",
            "stop",
            "front.start",
            "front.send",
            "front.end"
        ]);
        let answer = json!({"response": asked["request"], "ok": true, "methods": methods});
        writeln!(conn, "{answer}").unwrap();
    });
    let why = FrontLine::connect(d.path()).err().unwrap();
    assert_eq!(
        why,
        "This Mac's Yoke node is too old for instant replies. Yoke updates it once no agent runs on it."
    );
    old.join().unwrap();
}

#[test]
fn an_account_that_can_t_run_one_is_an_error_and_never_this_mac_s_own_login() {
    let s = stage();
    let app = s.app();
    for account in ["acc-3", "gone", "codex-default"] {
        assert_eq!(
            reason(app.start(&wanted(account))),
            Reason::Account,
            "{account}"
        );
    }
    assert_eq!(s.pids(), Vec::<i32>::new());
}

#[test]
fn nothing_said_to_or_by_a_session_is_kept_by_the_node() {
    let s = stage();
    let app = s.app();
    let id = app.start(&wanted("acc-2")).unwrap().session;
    app.send(&say(&id, "general", "zqxv"), |_| {}).unwrap();
    let mut files = vec![s.n.dir.clone()];
    while let Some(f) = files.pop() {
        if f.is_dir() {
            files.extend(fs::read_dir(f).unwrap().map(|e| e.unwrap().path()));
        } else if let Ok(text) = fs::read_to_string(&f) {
            assert!(
                !text.contains("zqxv") && !text.contains("I have it."),
                "{}",
                f.display()
            );
        }
    }
}

#[test]
fn a_session_can_t_reach_the_node_s_own_socket() {
    let s = stage();
    let app = s.app();
    app.start(&wanted("acc-2")).unwrap();
    let pids = s.n.shared.front().pids();
    assert_eq!(pids, [s.pids()[0]]);
    assert!(
        crate::yoked::tree::in_any(s.pids()[1], &pids),
        "its child is known as its own"
    );
}

#[test]
#[ignore = "runs this Mac's real Claude Code on its own login, for three short replies"]
fn a_real_session_answers_and_stop_ends_it() {
    let d = tempfile::tempdir().unwrap();
    let n = node(d.path(), Arc::default(), Timing::default());
    let app = FrontLine::connect(&n.dir).unwrap();
    let mut start = wanted("claude-default");
    start.system = "You are Marlow, a receptionist. Answer in one short sentence.".into();
    let at = Instant::now();
    let id = app.start(&start).unwrap().session;
    println!("ready after {:?}", at.elapsed());
    for text in ["Hello, who are you?", "/context"] {
        let (at, mut first) = (Instant::now(), None);
        let answer = app.send(&say(&id, "general", text), |_| {
            first.get_or_insert(at.elapsed());
        });
        println!(
            "{text}: first words {first:?}, all {:?}: {answer:?}",
            at.elapsed()
        );
        assert!(
            !answer.unwrap().contains("Context Usage"),
            "a command's own answer"
        );
    }
    let pid = n.shared.front().pids()[0];
    let mut c = Client::connected(&n);
    assert_eq!(
        body(&c.ask("s1", "stop", json!({"agents_only": true})))["ok"],
        true
    );
    assert!(!crate::yoked::tree::running(pid) || crate::yoked::tree::zombie(pid));
}
