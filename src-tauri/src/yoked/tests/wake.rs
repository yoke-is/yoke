//! A message to an agent whose turn has ended: it starts again and goes on with its conversation.

use super::*;
use std::os::unix::fs::PermissionsExt;

/// A stand-in Claude Code that writes down how it was launched, answers one turn, and ends. A
/// message that says `hold` keeps it in its turn. Its sign-in check waits while `held` is there.
const CLAUDE: &str = r#"#!/bin/sh
d=$(dirname "$0")
if [ "$1" = auth ]; then
  if [ -f "$d/held" ]; then
    echo checking > "$d/checking"
    while [ -f "$d/held" ]; do sleep 0.02; done
  fi
  echo '{"loggedIn": true}'; exit 0
fi
printf '%s\n' "$*" >> args.txt
while read -r line; do
  printf '%s\n' "$line" >> in.txt
  case "$line" in
    *control_request*) echo '{"type":"control_response","response":{"subtype":"success","request_id":"open"}}' ;;
    *'"type":"user"'*)
      echo '{"type":"system","subtype":"init","session_id":"s1"}'
      case "$line" in
        *hold*) echo $$ > holding.pid ;;
        *) echo '{"type":"result","subtype":"success","is_error":false,"result":"done"}' ;;
      esac ;;
  esac
done
"#;

const CODEX: &str = r#"#!/bin/sh
[ "$1" = login ] && { echo 'Logged in'; exit 0; }
while read -r line; do
  printf '%s\n' "$line" >> in.txt
  case "$line" in
    *'"method":"initialize"'*) echo '{"id":1,"result":{}}' ;;
    *'"method":"config/read"'*) echo '{"id":2,"result":{"config":{}}}' ;;
    *'"method":"thread/'*) echo '{"id":3,"result":{"thread":{"id":"t1"}}}' ;;
    *'"method":"turn/start"'*)
      echo '{"id":4,"result":{}}'
      echo '{"method":"turn/started","params":{"threadId":"t1","turn":{"id":"u1","status":"inProgress"}}}'
      echo '{"method":"turn/completed","params":{"threadId":"t1","turn":{"id":"u1","status":"completed"}}}' ;;
  esac
done
"#;

struct Mac {
    n: Node,
    c: Client,
    bin: PathBuf,
    work: PathBuf,
    _end: EndAgents,
    _home: tempfile::TempDir,
}

impl Mac {
    fn new() -> Mac {
        let home = tempfile::tempdir().unwrap();
        let (bin, work) = (home.path().join("bin"), home.path().join("work"));
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(&work).unwrap();
        for (name, stub) in [("claude", CLAUDE), ("codex", CODEX)] {
            fs::write(bin.join(name), stub).unwrap();
            fs::set_permissions(bin.join(name), fs::Permissions::from_mode(0o755)).unwrap();
        }
        let n = node(home.path(), Arc::default(), Timing::default());
        Mac {
            c: Client::connected(&n),
            _end: EndAgents(n.shared.clone()),
            n,
            bin,
            work,
            _home: home,
        }
    }

    fn start(&mut self, id: &str, more: Value) {
        let mut params = json!({"name": "finch", "project": "p1", "folder": self.work,
                                "prompt": "first words", "autonomy": "teammate"});
        for (k, v) in more.as_object().unwrap() {
            params[k] = v.clone();
        }
        let r = self.c.ask(id, "agent.start", params);
        assert_eq!(body(&r)["ok"], true, "{r:?}");
    }

    fn message(&mut self, id: &str, agent: &str, text: &str) -> Value {
        let level = json!({"agent": agent, "text": text, "autonomy": "teammate"});
        body(&self.c.ask(id, "agent.message", level))
    }

    /// [`Mac::message`] to an agent that ended.
    fn message_ended(&mut self, id: &str, agent: &str, text: &str) -> Value {
        let level = json!({"agent": agent, "text": text, "autonomy": "teammate"});
        body(&wake(&mut self.c, id, &level))
    }

    /// Wait until run `id` said its turn ended and nothing of it runs.
    fn ended(&self, id: &str) {
        wait_for(&format!("{id} to end"), &|| {
            let s = self.n.shared.lock();
            let events = s.events_after(0).unwrap();
            let turn = |e: &Value| e["kind"] == "agent.turn" && e["agent"] == id;
            events.iter().map(body).any(|e| turn(&e)) && !s.agents.may_still_run(id)
        });
    }

    fn list(&mut self) -> Vec<Value> {
        let r = body(&self.c.ask("list", "agent.list", json!({})));
        r["agents"].as_array().unwrap().clone()
    }

    /// What its stand-ins wrote to `file` in the agent's folder, a line each.
    fn lines(&self, file: &str) -> Vec<String> {
        let all = fs::read_to_string(self.work.join(file)).unwrap_or_default();
        all.lines().map(str::to_string).collect()
    }
}

/// Send message `id`, `said`, to an agent that ended.
fn wake(c: &mut Client, id: &str, said: &Value) -> Message {
    c.ask_once_ended(id, "agent.message", said, &|r| r["busy"] == true)
}

#[test]
fn a_message_wakes_an_ended_agent_which_goes_on_with_its_conversation() {
    let mut m = Mac::new();
    m.start("a1", json!({"model": "opus", "effort": "high"}));
    m.ended("a1");

    // At the level its person has it at now, not the one it ran at.
    let said = json!({"agent": "a1", "text": "second words", "autonomy": "intern"});
    let r = body(&wake(&mut m.c, "m1", &said));
    assert_eq!(
        (&r["ok"], &r["result"]),
        (&json!(true), &json!("m1")),
        "{r}"
    );
    m.ended("m1");
    let args = m.lines("args.txt");
    assert!(
        args[0].contains("--permission-mode acceptEdits"),
        "{args:?}"
    );
    assert!(!args[0].contains("--resume"), "{args:?}");
    for want in [
        "--resume s1",
        "--permission-mode default",
        "--model opus",
        "--effort high",
        "--name finch",
    ] {
        assert!(args[1].contains(want), "no {want}: {args:?}");
    }
    assert!(m.lines("in.txt").last().unwrap().contains("second words"));

    // One agent, under its new id, not two.
    let list = m.list();
    assert_eq!(list.len(), 1, "{list:?}");
    assert_eq!(
        (&list[0]["id"], &list[0]["name"]),
        (&json!("m1"), &json!("finch"))
    );

    // The same request again is the same run, even now that it ended.
    assert_eq!(body(&m.c.ask("m1", "agent.message", said)), r);
    assert_eq!(m.lines("args.txt").len(), 2);

    // Its first id still finds it, and only its first and latest runs keep files.
    assert_eq!(m.message_ended("m2", "a1", "third words")["result"], "m2");
    m.ended("m2");
    assert!(m.lines("args.txt")[2].contains("--resume s1"));
    let kept = |id: &str| m.n.dir.join("agents").join(id).exists();
    assert_eq!((kept("a1"), kept("m1"), kept("m2")), (true, false, true));
    // `messaged` in scripts/worktree-cleanup.py reads the file by these names.
    let saved = fs::read(m.n.dir.join("agents/agents.json")).unwrap();
    let a = serde_json::from_slice::<Value>(&saved).unwrap()["m2"].take();
    assert_eq!(
        (&a["was"], &a["folder"]),
        // The node keeps a folder by its real path.
        (
            &json!(["a1", "m1"]),
            &json!(fs::canonicalize(&m.work).unwrap())
        )
    );
}

#[test]
fn a_message_resumes_a_codex_agents_thread() {
    let mut m = Mac::new();
    m.start("a1", json!({"runtime": "codex"}));
    m.ended("a1");
    assert_eq!(m.message_ended("m1", "a1", "second words")["ok"], true);
    m.ended("m1");
    let sent = m.lines("in.txt");
    let threads: Vec<_> = (sent.iter())
        .filter(|l| l.contains(r#""method":"thread/"#))
        .collect();
    assert!(threads[0].contains("thread/start"), "{threads:?}");
    assert!(threads[1].contains("thread/resume"), "{threads:?}");
    assert!(threads[1].contains(r#""threadId":"t1""#), "{threads:?}");
    assert!(sent.last().unwrap().contains("second words"), "{sent:?}");
}

#[test]
fn a_message_to_an_agent_at_work_does_nothing_and_can_be_sent_again() {
    let mut m = Mac::new();
    m.start("a1", json!({"prompt": "hold"}));
    file_when_written(&m.work.join("holding.pid"));
    let r = m.message("m1", "a1", "hello");
    assert_eq!((&r["ok"], &r["busy"]), (&json!(false), &json!(true)), "{r}");
    assert_eq!(m.lines("args.txt").len(), 1);
    let r = m.c.ask("s1", "agent.stop", json!({"agent": "a1"}));
    assert_eq!(body(&r)["result"], "cancelled", "{r:?}");
    let r = m.message_ended("m1", "a1", "hello");
    assert_eq!(r["ok"], true, "{r}");
    m.ended("m1");
}

#[test]
fn stop_with_an_earlier_id_ends_the_run_a_message_started() {
    let mut m = Mac::new();
    m.start("a1", json!({}));
    m.ended("a1");
    assert_eq!(m.message_ended("m1", "a1", "hold")["ok"], true);
    let pid = pid_in(&m.work.join("holding.pid"));
    let r = m.c.ask("s1", "agent.stop", json!({"agent": "a1"}));
    assert_eq!(body(&r)["result"], "cancelled", "{r:?}");
    assert!(!super::super::tree::running(pid));
    assert_eq!(m.list()[0]["life"], "stopped");
}

/// A Stop of the agent, or of everything, while its sign-in is still being checked.
#[test]
fn a_stop_before_a_message_has_woken_its_agent_starts_nothing() {
    use super::super::{ALL_STOPPED, CANCELLED};
    for (method, params, why) in [
        ("agent.stop", json!({"agent": "a1"}), CANCELLED),
        ("agent.stop", json!({"agent": "m1"}), CANCELLED),
        ("stop", json!({"agents_only": true}), ALL_STOPPED),
    ] {
        let mut m = Mac::new();
        m.start("a1", json!({}));
        m.ended("a1");
        fs::write(m.bin.join("held"), "").unwrap();
        let mut other = Client::connected(&m.n);
        let said = json!({"agent": "a1", "text": "hello", "autonomy": "teammate"});
        let again = said.clone();
        // one-shot: a test's message, joined below.
        let woken = std::thread::spawn(move || wake(&mut other, "m1", &said));
        file_when_written(&m.bin.join("checking"));
        // Another message finds it already being woken.
        assert_eq!(m.message("m2", "a1", "me too")["busy"], true);
        // The same one sent again waits for the one answer.
        let mut resent = Client::connected(&m.n);
        resent.send(&Message::request("m1", "agent.message", again));
        let r = body(&m.c.ask("s1", method, params.clone()));
        assert_eq!(r["ok"], true, "{method} {params}: {r}");
        fs::remove_file(m.bin.join("held")).unwrap();
        let r = body(&woken.join().unwrap());
        assert_eq!(r["error"], why, "{method} {params}: {r}");
        let r = resent.next(&|m| matches!(m, Message::Response { id, .. } if id == "m1"));
        assert_eq!(body(&r)["error"], why, "{method} {params}: {r:?}");
        assert_eq!(m.lines("args.txt").len(), 1, "{method} {params}");
        assert_eq!(m.list()[0]["id"], "a1");
    }
}

#[test]
fn a_message_after_a_stop_waits_for_the_run_that_stop_caught_starting() {
    let mut m = Mac::new();
    m.start("a1", json!({}));
    m.ended("a1");
    // The start writes its settings here before spawning: a pipe holds it there until read.
    let held = m.n.dir.join("agents/m1");
    fs::create_dir_all(&held).unwrap();
    let fifo = std::ffi::CString::new(held.join("settings.json").to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    let mut other = Client::connected(&m.n);
    let said = json!({"agent": "a1", "text": "hello", "autonomy": "teammate"});
    // one-shot: a test's message, joined below.
    let woken = std::thread::spawn(move || wake(&mut other, "m1", &said));
    wait_for("m1 to be starting", &|| {
        m.n.shared.lock().agents.get("m1").is_some()
    });
    let r = m.c.ask("s1", "agent.stop", json!({"agent": "a1"}));
    assert_eq!(body(&r)["result"], "cancelled", "{r:?}");
    let r = m.message("m2", "a1", "me too");
    assert_eq!(r["busy"], true, "{r}");
    drop(fs::read(held.join("settings.json")).unwrap());
    let r = body(&woken.join().unwrap());
    assert_eq!(r["error"], super::super::CANCELLED, "{r}");
    let r = m.message_ended("m2", "a1", "me too");
    assert_eq!(r["ok"], true, "{r}");
    m.ended("m2");
}

/// A run a message started, stopped while it started, that the Stop couldn't end.
#[test]
fn a_message_waits_until_a_run_stopped_while_starting_has_ended() {
    let mut m = Mac::new();
    m.start("a1", json!({}));
    m.ended("a1");
    // The start writes its settings here before spawning: a pipe holds it there until read.
    let held = m.n.dir.join("agents/m1");
    fs::create_dir_all(&held).unwrap();
    let fifo = std::ffi::CString::new(held.join("settings.json").to_str().unwrap()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    let mut other = Client::connected(&m.n);
    let said = json!({"agent": "a1", "text": "hello", "autonomy": "teammate"});
    // one-shot: a test's message, joined below.
    let woken = std::thread::spawn(move || other.ask("m1", "agent.message", said.clone()));
    wait_for("m1 to be starting", &|| {
        m.n.shared.lock().agents.get("m1").is_some()
    });
    m.c.ask("s1", "agent.stop", json!({"agent": "a1"}));
    m.n.shared.lock().agents.set_listing(unlisted);
    drop(fs::read(held.join("settings.json")).unwrap());
    let r = body(&woken.join().unwrap());
    assert_eq!(r["error"], super::super::agents::UNLISTED, "{r}");
    let root = m.n.shared.lock().agents.get("m1").unwrap().pid.unwrap();
    let _end = EndSession(root);
    {
        // A listing that leaves it out has it saved as ended while it runs.
        let mut s = m.n.shared.lock();
        s.agents.set_listing(only_this_process);
        s.agents.set("m1", Life::Exited, None, None).unwrap();
        let said = json!({"agent": "m1", "text": "me too", "autonomy": "teammate"});
        let step = s.handle("m2", "agent.message", said.as_object().unwrap());
        let Ok(Step::Reply(r)) = step else {
            panic!("a message took the place of a run still being ended: {step:?}");
        };
        assert_eq!(body(&r)["busy"], true, "{r:?}");
        s.agents.set_listing(super::super::tree::listed);
    }
    // Nobody presses Stop again.
    // SAFETY: signal 0 only checks that the process exists.
    let gone = || unsafe { libc::kill(root, 0) } != 0;
    wait_for("it to be ended and reaped", &gone);
    let mut r = m.message("m2", "a1", "me too");
    for _ in 0..200 {
        if r["busy"] != true {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
        r = m.message("m2", "a1", "me too");
    }
    assert_eq!(r["ok"], true, "{r}");
    m.ended("m2");
}

#[test]
fn an_agent_on_a_saved_account_starts_and_wakes_on_it_and_never_on_another_login() {
    let mut m = Mac::new();
    let home = m._home.path().to_path_buf();
    // Each runtime writes down the login it was given, and says this Mac's own is signed out.
    for (name, stub) in [("claude", CLAUDE), ("codex", CODEX)] {
        let stub = stub
            .replace(r#"{"loggedIn": true}"#, r#"{"loggedIn": false}"#)
            .replace("echo 'Logged in'; exit 0", "echo 'Not logged in'; exit 1")
            .replacen(
                "\nwhile read",
                "\necho \"$CODEX_HOME$CLAUDE_CONFIG_DIR\" >> login.txt\nwhile read",
                1,
            );
        fs::write(m.bin.join(name), stub).unwrap();
    }
    let (claude, codex) = (home.join("login-claude"), home.join("login-codex"));
    for dir in [&claude, &codex, &home.join("app")] {
        fs::create_dir_all(dir).unwrap();
    }
    let email = r#"{"oauthAccount":{"emailAddress":"sam@example.com"}}"#;
    fs::write(claude.join(".claude.json"), email).unwrap();
    fs::write(codex.join("auth.json"), "{}").unwrap();
    let account = |id: &str, provider: &str, dir: &Path| json!({"id": id, "provider": provider, "label": id, "dir": dir, "expected_email": null});
    let accounts = json!({"accounts": [account("acc-c", "claude", &claude), account("acc-x", "codex", &codex)]});
    let store = m.n.shared.accounts.dir().to_path_buf();
    fs::create_dir_all(&store).unwrap();
    fs::write(store.join("accounts.json"), accounts.to_string()).unwrap();

    for (runtime, account, dir) in [("claude", "acc-c", &claude), ("codex", "acc-x", &codex)] {
        let _ = fs::remove_file(m.work.join("login.txt"));
        let (first, next) = (format!("{runtime}-1"), format!("{runtime}-2"));
        m.start(
            &first,
            json!({"name": runtime, "runtime": runtime, "account": account}),
        );
        m.ended(&first);
        let r = m.message_ended(&next, &first, "go on");
        assert_eq!(r["ok"], true, "{r:?}");
        m.ended(&next);
        let used = fs::read_to_string(m.work.join("login.txt")).unwrap();
        assert_eq!(used, format!("{0}\n{0}\n", dir.display()), "{runtime}");
    }

    // Which account it is stays in the node's own list: no event says it.
    let events = m.n.shared.lock().events_after(0).unwrap();
    let told = |w: &str| events.iter().any(|e| body(e).to_string().contains(w));
    assert!(told("codex-2") && !told("acc-c") && !told("acc-x") && !told("sam@example.com"));

    // Signed out since, one it doesn't know, one of another vendor, and none: each is refused.
    fs::remove_file(codex.join("auth.json")).unwrap();
    let r = m.message_ended("late", "codex-2", "go on");
    assert_eq!(
        r["error"],
        "That account is signed out. Sign in to it again in Settings."
    );
    let unknown = "That account isn't in Yoke any more. Choose another one.";
    for (id, more, why) in [
        ("g1", json!({"account": "gone"}), unknown),
        (
            "g2",
            json!({"account": "acc-c", "runtime": "codex"}),
            unknown,
        ),
        (
            "g3",
            json!({"runtime": "codex"}),
            "Codex isn't signed in on this Mac.",
        ),
    ] {
        let mut params = json!({"name": "finch", "project": "p1", "folder": m.work, "prompt": "go", "autonomy": "teammate"});
        for (k, v) in more.as_object().unwrap() {
            params[k] = v.clone();
        }
        let r = body(&m.c.ask(id, "agent.start", params));
        assert_eq!(r["error"], why, "{id}");
    }
}

#[test]
fn a_message_is_refused_with_why_when_it_can_wake_nothing() {
    let mut m = Mac::new();
    m.start("a1", json!({}));
    m.ended("a1");
    m.start("con", json!({"role": "concierge"}));
    m.ended("con");
    let refused = |r: Value, why: &str| {
        assert_eq!(r["ok"], false, "{r}");
        assert!(r["error"].as_str().unwrap().contains(why), "{r}");
        assert!(r["busy"].is_null(), "{r}");
    };
    refused(m.message("m1", "nobody", "hi"), "No agent by that id");
    refused(m.message("m2", "con", "hi"), "Concierge");
    refused(m.message("m3", "a1", "  "), "something to do");
    let r =
        m.c.ask("m4", "agent.message", json!({"agent": "a1", "text": "hi"}));
    refused(body(&r), "autonomy level");
    // One an older node started: it never kept the conversation.
    {
        let mut s = m.n.shared.lock();
        let mut old = s.agents.get("a1").unwrap().clone();
        (old.id, old.session, old.pid) = ("old".into(), None, None);
        s.agents.restore(vec![old]).unwrap();
    }
    refused(m.message_ended("m5", "old", "hi"), "Start it again");
    // Nor may a message take the id of an agent whose own request the node has forgotten.
    refused(m.message("old", "a1", "hi"), "under another");
    m.c.ask("s1", "stop", json!({"agents_only": true}));
    refused(m.message("m6", "a1", "hi"), STOPPED);
    assert_eq!(m.lines("args.txt").len(), 2);
}

#[test]
fn an_agent_woken_many_times_keeps_its_first_id_and_its_latest_ones() {
    let d = tempfile::tempdir().unwrap();
    let mut agents = agents::Agents::open(d.path()).unwrap();
    let start: agents::Start = serde_json::from_value(
        json!({"name": "finch", "project": "p1", "folder": "/", "prompt": "x", "autonomy": "intern"}),
    )
    .unwrap();
    agents.begin("r0", &start).unwrap();
    let last = agents::WAS_KEPT + 5;
    for i in 0..last {
        let from = agents.get(&format!("r{i}")).unwrap().clone();
        agents.wake(&format!("r{}", i + 1), &start, &from).unwrap();
    }
    let now = format!("r{last}");
    assert_eq!(agents.saved().count(), 1);
    assert_eq!(agents.get(&now).unwrap().was.len(), agents::WAS_KEPT + 1);
    assert_eq!(agents.now("r0"), Some(now.as_str()));
    assert_eq!(agents.now(&format!("r{}", last - 1)), Some(now.as_str()));
    assert_eq!(agents.now("r1"), None);
}

#[test]
fn what_a_run_answered_can_be_asked_by_its_id() {
    let mut m = Mac::new();
    m.start("a1", json!({}));
    m.ended("a1");
    assert_eq!(m.message_ended("m1", "a1", "second words")["ok"], true);
    m.ended("m1");
    let answer = |m: &mut Mac, run: &str| {
        let of = json!({"agent": run});
        let working = |r: &Value| r["state"] == "working";
        body(&m.c.ask_once_ended("q", "agent.answer", &of, &working))
    };
    let (first, second) = (answer(&mut m, "a1"), answer(&mut m, "m1"));
    assert_eq!(first["state"], "done", "{first}");
    assert_eq!(second["outcome"], "completed", "{second}");
    assert!(second["text"].as_str().is_some_and(|t| !t.is_empty()));
    assert_eq!(answer(&mut m, "none")["state"], "ended");
    // One stopped while it started, until the node has ended all of it.
    m.n.shared.lock().ending.insert("none".into());
    let r = body(&m.c.ask("q-ending", "agent.answer", json!({"agent": "none"})));
    assert_eq!(r["state"], "working", "{r}");
}

/// An agent `a1` that ran and ended.
fn ended() -> Mac {
    let mut m = Mac::new();
    m.start("a1", json!({}));
    m.ended("a1");
    m
}

#[test]
fn yolo_from_each_kind_of_request_asks_nobody() {
    let mut m = Mac::new();
    // Anyone asked would say no.
    m.n.confirm.answer(false);
    // The person's own click.
    m.start("a1", json!({"autonomy": "yolo"}));
    m.ended("a1");
    // A message from someone in a shared project, which wakes an agent that ended.
    let said = json!({"agent": "a1", "text": "more", "autonomy": "yolo"});
    let r = body(&wake(&mut m.c, "m1", &said));
    assert_eq!(r["ok"], true, "{r}");
    m.ended("m1");
    // Another agent on the Mac: a Concierge.
    m.start("con", json!({"role": "concierge", "autonomy": "yolo"}));
    let folder = fs::canonicalize(&m.work).unwrap();
    let start = json!({"name": "helper", "project": "p1", "folder": folder, "prompt": "help",
                       "autonomy": "yolo"});
    let start = start.as_object().unwrap();
    let (state, why) = super::super::start_agent(&m.n.shared, "h1", start, Some("con"));
    assert_eq!(state, super::super::done::State::Done, "{why}");
    m.ended("h1");
    assert_eq!(m.n.confirm.asked(), 0);
    let bypassed = |l: &String| l.contains("bypassPermissions");
    let ran = m.lines("args.txt");
    assert_eq!(ran.iter().filter(|l| bypassed(l)).count(), 4, "{ran:?}");
}

#[test]
fn a_folder_swapped_while_a_message_wakes_an_agent_wakes_nothing_there() {
    let mut m = ended();
    fs::write(m.bin.join("held"), "").unwrap();
    let elsewhere = m.work.with_file_name("elsewhere");
    fs::create_dir_all(&elsewhere).unwrap();
    let said = json!({"agent": "a1", "text": "more", "autonomy": "teammate"});
    m.c.send(&Message::request("m1", "agent.message", said));
    wait_for("the runtime's check", &|| m.bin.join("checking").exists());
    fs::rename(&m.work, m.work.with_file_name("moved")).unwrap();
    std::os::unix::fs::symlink(&elsewhere, &m.work).unwrap();
    fs::remove_file(m.bin.join("held")).unwrap();
    let r =
        m.c.next(&|m| matches!(m, Message::Response { id, .. } if id == "m1"));
    assert_eq!(body(&r)["error"], agents::FOLDER_MOVED, "{r:?}");
    assert!(!elsewhere.join("args.txt").exists(), "it was woken there");
    assert_eq!(m.list()[0]["id"], "a1");
}

#[test]
fn a_message_doesnt_follow_a_link_put_at_an_ended_agents_folder() {
    let mut m = ended();
    let elsewhere = m.work.with_file_name("elsewhere");
    fs::create_dir_all(&elsewhere).unwrap();
    fs::rename(&m.work, m.work.with_file_name("moved")).unwrap();
    std::os::unix::fs::symlink(&elsewhere, &m.work).unwrap();
    let r = m.message("m1", "a1", "more");
    assert_eq!(r["error"], agents::FOLDER_MOVED, "{r}");
    assert_eq!(m.list()[0]["id"], "a1");
    assert!(!elsewhere.join("args.txt").exists(), "it was woken there");
}
