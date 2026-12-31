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
[ -f "$d/gone" ] && exit 1
while read -r line; do
  printf '%s\n' "$line" >> in.txt
  case "$line" in
    *control_request*) echo '{"type":"control_response","response":{"subtype":"success","request_id":"open"}}' ;;
    *'"type":"user"'*)
      echo '{"type":"system","subtype":"init","session_id":"s1"}'
      case "$line" in
        *hold*|*'so you were stopped'*) echo $$ > holding.pid ;;
        *linger*) echo '{"type":"result","subtype":"success","is_error":false,"result":"done"}'; sleep 30 ;;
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
        // one-shot: a test's message, joined below.
        let woken = std::thread::spawn(move || wake(&mut other, "m1", &said));
        file_when_written(&m.bin.join("checking"));
        // Another message finds it already being woken.
        assert_eq!(m.message("m2", "a1", "me too")["busy"], true);
        m.c.ask("s1", method, params.clone());
        fs::remove_file(m.bin.join("held")).unwrap();
        let r = body(&woken.join().unwrap());
        assert_eq!(r["error"], why, "{method} {params}: {r}");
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
    m.message_ended("m2", "a1", "hold");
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
}

/// An agent `a1` that ran at Intern, which asks nobody, and ended.
fn ended_intern() -> Mac {
    let mut m = Mac::new();
    m.start("a1", json!({"autonomy": "intern"}));
    m.ended("a1");
    assert_eq!(m.n.confirm.asked(), 0);
    m
}

#[test]
fn a_message_above_the_level_the_person_confirmed_asks_them_first() {
    let mut m = ended_intern();
    // Each message's level, and how often the person has been asked once it is answered.
    for (id, level, asked) in [
        ("m1", "intern", 0),
        ("m2", "teammate", 1),
        ("m3", "teammate", 1),
        ("m4", "apprentice", 1),
        ("m5", "senior", 2),
    ] {
        let said = json!({"agent": "a1", "text": "more", "autonomy": level});
        let r = body(&m.c.ask(id, "agent.message", said));
        assert_eq!(r["result"], id, "{r}");
        assert_eq!(m.n.confirm.asked(), asked, "{id}");
        m.ended(id);
    }
    // A yes to a message covers a start in the same project and folder, as a start's covers it.
    m.start("b1", json!({"autonomy": "senior"}));
    assert_eq!(m.n.confirm.asked(), 2);
}

#[test]
fn a_message_the_person_doesnt_confirm_wakes_nothing_and_is_asked_again() {
    let mut m = ended_intern();
    m.n.confirm.answer(false);
    let r = m.message("m1", "a1", "more");
    assert_eq!(r["error"], super::super::confirm::NOT_CONFIRMED, "{r}");
    assert_eq!(m.n.confirm.asked(), 1);
    assert_eq!(m.lines("args.txt").len(), 1, "it was woken");
    assert_eq!(m.list()[0]["id"], "a1");

    m.n.confirm.answer(true);
    let r = m.message("m2", "a1", "more");
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(m.n.confirm.asked(), 2);
}

#[test]
fn a_stop_while_the_person_is_asked_about_a_message_wakes_nothing() {
    use super::super::{ALL_STOPPED, CANCELLED};
    for (method, params, why) in [
        ("agent.stop", json!({"agent": "a1"}), CANCELLED),
        ("agent.stop", json!({"agent": "m1"}), CANCELLED),
        ("stop", json!({"agents_only": true}), ALL_STOPPED),
    ] {
        let mut m = ended_intern();
        m.n.confirm.leave_open(true);
        let mut other = Client::connected(&m.n);
        let said = json!({"agent": "a1", "text": "more", "autonomy": "teammate"});
        other.send(&Message::request("m1", "agent.message", said.clone()));
        wait_for("the prompt", &|| m.n.confirm.asked() == 1);
        // Another message meanwhile asks nobody.
        assert_eq!(m.message("m2", "a1", "me too")["busy"], true);
        // The same one sent again waits for the one answer.
        let mut again = Client::connected(&m.n);
        again.send(&Message::request("m1", "agent.message", said));

        let r = body(&m.c.ask("s1", method, params.clone()));
        assert_eq!(r["ok"], true, "{method} {params}: {r}");
        // The prompt is still unanswered: the Stop alone ends the message.
        for c in [&mut other, &mut again] {
            let r = c.next(&|m| matches!(m, Message::Response { id, .. } if id == "m1"));
            assert_eq!(body(&r)["error"], why, "{method} {params}: {r:?}");
        }
        assert_eq!(m.n.confirm.asked(), 1, "{method} {params}");
        assert_eq!(m.lines("args.txt").len(), 1, "{method} {params}");
        assert_eq!(m.list()[0]["id"], "a1");

        // Nothing was confirmed, so the next message asks.
        m.n.confirm.leave_open(false);
        m.c.ask("s2", "resume", json!({}));
        let r = m.message("m3", "a1", "more");
        assert_eq!(r["ok"], true, "{method} {params}: {r}");
        assert_eq!(m.n.confirm.asked(), 2, "{method} {params}");
    }
}

#[test]
fn a_folder_swapped_while_the_person_is_asked_about_a_message_wakes_nothing_there() {
    let mut m = ended_intern();
    let elsewhere = m.work.with_file_name("elsewhere");
    fs::create_dir_all(&elsewhere).unwrap();
    let (from, away, to) = (
        m.work.clone(),
        m.work.with_file_name("moved"),
        elsewhere.clone(),
    );
    *m.n.confirm.during.lock().unwrap() = Some(Box::new(move || {
        fs::rename(&from, &away).unwrap();
        std::os::unix::fs::symlink(&to, &from).unwrap();
    }));
    let r = m.message("m1", "a1", "more");
    assert_eq!(r["error"], agents::FOLDER_MOVED, "{r}");
    assert_eq!(m.n.confirm.asked(), 1);
    assert!(!elsewhere.join("args.txt").exists(), "it was woken there");
    assert_eq!(m.list()[0]["id"], "a1");
}

#[test]
fn a_message_doesnt_follow_a_link_put_at_an_ended_agents_folder() {
    let mut m = ended_intern();
    let elsewhere = m.work.with_file_name("elsewhere");
    fs::create_dir_all(&elsewhere).unwrap();
    fs::rename(&m.work, m.work.with_file_name("moved")).unwrap();
    std::os::unix::fs::symlink(&elsewhere, &m.work).unwrap();
    // At Intern, which asks nobody, so no prompt would name the other folder.
    let said = json!({"agent": "a1", "text": "more", "autonomy": "intern"});
    let r = body(&m.c.ask("m1", "agent.message", said));
    assert_eq!(r["error"], agents::FOLDER_MOVED, "{r}");
    assert_eq!(m.list()[0]["id"], "a1");
    assert!(!elsewhere.join("args.txt").exists(), "it was woken there");
}

#[test]
fn a_concierge_whose_turn_ended_is_lowered_and_a_message_wakes_none_of_its_agents_above_it() {
    let mut m = Mac::new();
    m.start("con", json!({"role": "concierge", "autonomy": "yolo"}));
    let h1 = started_by(&m.n, "con", "h1", "claude");
    ["con", &h1].iter().for_each(|id| m.ended(id));
    // Its Concierge's start asked nobody; a person's message above what they confirmed does.
    assert_eq!(m.n.confirm.asked(), 1);
    assert_eq!(m.message_ended("h2", &h1, "more")["ok"], true);
    assert_eq!(m.n.confirm.asked(), 2);
    let h1 = "h2";
    m.start("own", json!({"autonomy": "yolo"}));
    ["own", h1].iter().for_each(|id| m.ended(id));
    let asked = m.n.confirm.asked();
    let mut set = |id: &str, to: &str| {
        let to = json!({"agent": "con", "autonomy": to});
        body(&m.c.ask(id, "agent.autonomy", to))
    };
    let says = "Intern. The agents it started were set to Intern too: h1.";
    assert_eq!(set("down", "intern")["result"], says);
    assert_eq!(set("up", "yolo")["error"], "finch isn't running.");
    let shared = m.n.shared.clone();
    let level = |id: &str| shared.lock().agents.get(id).unwrap().autonomy;
    assert_eq!(level("own"), Some(crate::risk::Autonomy::Yolo));
    // Woken twice: each run is still that Concierge's.
    for (run, agent) in [("m1", h1), ("m2", "m1")] {
        let r = m.message_ended(run, agent, "again");
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(level(run), Some(crate::risk::Autonomy::Intern));
        m.ended(run);
    }
    assert_eq!(m.n.confirm.asked(), asked, "a lower level needs no yes");
}

#[test]
fn what_comes_while_a_lowered_agent_starts_again_holds() {
    let cant = "its runtime can't drop to Apprentice while it works.";
    let again = |who: &str, to: &str| {
        let on = "It goes on with its conversation, without the step it was on.";
        format!("{who} was stopped and started again at {to}: {cant} {on}")
    };
    let h1 = format!("Apprentice. {}", again("h1", "Apprentice"));
    let ended = |why: &str| {
        format!("Apprentice. h1 was stopped: {cant}{why} Its conversation so far is saved.")
    };
    let cancelled = ended(" It couldn't start again: It was stopped while it was starting.");
    let all = ended(" It couldn't start again: Everything was stopped while this agent was starting, so it isn't running.");
    let gone = ended(" It couldn't start again: it ended before it had its conversation back.");
    let of = |agent: &str| json!({"agent": agent, "text": "more", "autonomy": "intern"});
    let raise = json!({"agent": "con", "autonomy": "yolo"});
    let con = |to: &str| again("con", to);
    // Which one is at work, what comes, what the lower then says, and how often it ran.
    for (old, method, params, says, runs) in [
        ("con-h1", "agent.message", of("con-h1"), &h1, 2),
        ("con-h1", "agent.answer", of("con-h1"), &h1, 2),
        // It ran before its Concierge was stopped, and runs on.
        ("con-h1", "agent.stop", of("con"), &h1, 2),
        ("con-h1", "agent.stop", of("con-h1"), &cancelled, 1),
        ("con-h1", "stop", json!({"agents_only": true}), &all, 1),
        ("con-h1", "gone", json!({}), &gone, 2),
        // A person's Stop of it had come first, and hadn't ended it yet.
        ("con-h1", "stopped", json!({}), &ended(""), 1),
        // Its turn was over: only what it left still ran.
        ("con-h1", "agent.list", json!({}), &ended(""), 1),
        ("con", "agent.autonomy", raise, &con("Apprentice"), 2),
        ("con", "agent.autonomy", of("con"), &con("Intern"), 2),
    ] {
        let prompt = if method == "agent.list" {
            "linger"
        } else {
            "hold"
        };
        let mut m = Mac::new();
        let first = if old == "con" { prompt } else { "first words" };
        m.start(
            "con",
            json!({"name": "con", "role": "concierge", "prompt": first}),
        );
        if old != "con" {
            m.ended("con");
            let con = m.n.shared.lock().agents.get("con").cloned().unwrap();
            let tools = super::super::NodeTools(m.n.shared.clone());
            agents::Tools::start(&tools, &con, "h1", "h1", prompt).unwrap();
        }
        let shared = m.n.shared.clone();
        let now = || shared.lock().agents.latest(old).cloned().unwrap();
        let ready = || prompt == "hold" || shared.lock().turn_ended(old);
        wait_for("it to work", &|| now().session.is_some() && ready());
        // As in a node that started since, which knows of nothing the person confirmed.
        shared.lock().confirmed = Default::default();
        if method == "stopped" {
            shared.lock().work.stopping([old.to_string()]);
        }
        fs::write(m.bin.join("held"), "").unwrap();
        let ask = |id, method, to| body(&Client::connected(&m.n).ask(id, method, to));
        // one-shot: a lower and what comes meanwhile, joined here.
        let (says_now, other) = std::thread::scope(|threads| {
            let down = json!({"agent": "con", "autonomy": "apprentice"});
            let lower = threads.spawn(|| ask("down", "agent.autonomy", down));
            let checking = || m.bin.join("checking").exists() || lower.is_finished();
            wait_for("its new start", &checking);
            if method == "gone" {
                fs::write(m.bin.join("gone"), "").unwrap();
            }
            let other = threads.spawn(|| ask("other", method, params));
            let lowered = || now().autonomy == Some(crate::risk::Autonomy::Intern);
            wait_for("the other", &|| other.is_finished() || lowered());
            fs::remove_file(m.bin.join("held")).unwrap();
            (lower.join().unwrap(), other.join().unwrap())
        });
        assert_eq!(says_now["result"], *says, "{method}");
        assert_eq!(other["busy"] == true, method == "agent.message", "{other}");
        assert_eq!(other["state"] == "working", method == "agent.answer");
        let up = *says == con("Apprentice");
        assert_eq!(other["error"] == "con isn't running.", up, "{other}");
        let ran = m.lines("args.txt").len() - usize::from(old != "con");
        assert_eq!(ran, runs, "{method}: {says}");
        assert_eq!(
            now().life == Life::Running,
            says.contains("goes on"),
            "{method}"
        );
        assert_eq!(m.n.confirm.asked(), 1, "a lower asked the person: {method}");
    }
}

#[test]
fn a_concierge_started_again_keeps_the_agents_it_started() {
    let mut m = Mac::new();
    m.start("con", json!({"role": "concierge", "prompt": "hold"}));
    let shared = m.n.shared.clone();
    let agent = |id: &str| shared.lock().agents.get(id).cloned().unwrap();
    wait_for("it to work", &|| agent("con").session.is_some());
    started_by(&m.n, "con", "h1", "claude");
    m.ended("con-h1");
    let mut ask = |id: &str, method: &str, of: Value| body(&m.c.ask(id, method, of));
    // Started again by the first, it still brings its agent down with it.
    for to in ["Apprentice", "Intern"] {
        let down = json!({"agent": "con", "autonomy": to.to_lowercase()});
        let r = ask(to, "agent.autonomy", down)["result"].to_string();
        let set = format!("The agents it started were set to {to} too: h1.");
        assert!(r.contains(&set), "{r}");
    }
    // Stopping it leaves alone one that is just being started again.
    let h1 = agent("con-h1");
    let said = json!({"agent": "con-h1", "text": "more", "autonomy": "intern"});
    let wake: agents::Wake = serde_json::from_value(said).unwrap();
    let again = shared.lock().begin_again("con-h1");
    let saved = shared.lock().agents.wake(&again, &wake.start(&h1), &h1);
    saved.unwrap();
    ask("s", "agent.stop", json!({"agent": "con"}));
    assert!(!shared.lock().start_cancelled(&again));
}

#[test]
fn an_agent_started_again_twice_answers_by_its_first_id() {
    let home = tempfile::tempdir().unwrap();
    let (n, con, _) = busy_concierge(home.path(), "c", "yolo");
    let _end = EndAgents(n.shared.clone());
    let codex = home.path().join("bin/codex");
    fs::write(&codex, BUSY_CODEX).unwrap();
    fs::set_permissions(&codex, fs::Permissions::from_mode(0o755)).unwrap();
    let h1 = started_by(&n, &con, "h1", "codex");
    let now = || n.shared.lock().agents.latest(&h1).cloned().unwrap();
    let mut c = Client::connected(&n);
    let mut state = |id: &str, method: &str, of: Value| {
        body(&c.ask(id, method, of));
        body(&c.ask("q", "agent.answer", json!({"agent": h1})))["state"].clone()
    };
    for (runs, to) in [(1, "teammate"), (2, "intern")] {
        wait_for("its conversation", &|| now().session.is_some());
        let down = json!({"agent": con, "autonomy": to});
        assert_eq!(state(to, "agent.autonomy", down), "working");
        assert_eq!(now().was.len(), runs);
    }
    assert_eq!(state("s", "agent.stop", json!({"agent": h1})), "ended");
}

const GOES_ON: &str = "It goes on with its conversation, without the step it was on.";

impl Mac {
    /// A Mac whose Concierge `con` ended, with an agent of its for each of `ids`, in its turn, whose
    /// runtime can't be lowered in place.
    fn with_agents(ids: &[&str]) -> Mac {
        let mut m = Mac::new();
        m.start("con", json!({"role": "concierge"}));
        m.ended("con");
        for id in ids {
            let con = m.n.shared.lock().agents.get("con").cloned().unwrap();
            let tools = super::super::NodeTools(m.n.shared.clone());
            let id = agents::Tools::start(&tools, &con, id, id, "hold").unwrap();
            wait_for("its turn", &|| m.agent(&id).session.is_some());
        }
        m
    }

    fn agent(&self, id: &str) -> agents::Agent {
        self.n.shared.lock().agents.latest(id).cloned().unwrap()
    }

    fn stub(&self, name: &str, stub: &str) {
        fs::write(self.bin.join("new"), stub).unwrap();
        fs::set_permissions(self.bin.join("new"), fs::Permissions::from_mode(0o755)).unwrap();
        fs::rename(self.bin.join("new"), self.bin.join(name)).unwrap();
    }

    /// Lower `con` to `to`: what the node says of it.
    fn lower(&self, to: &str) -> (super::super::State, String) {
        let down = json!({"agent": "con", "autonomy": to});
        super::super::run(
            &self.n.shared,
            "down",
            "agent.autonomy",
            down.as_object().unwrap(),
        )
    }
}

#[test]
fn a_message_an_agent_hadnt_begun_on_when_it_was_lowered_is_sent_again() {
    let mut m = Mac::new();
    m.start("con", json!({"role": "concierge", "autonomy": "yolo"}));
    let h1 = started_by(&m.n, "con", "h1", "codex");
    ["con", &h1].iter().for_each(|id| m.ended(id));
    // Its thread opens only once `slow` is gone from the start on: it takes that file away.
    let opens = "*'\"method\":\"thread/'*)";
    let slow = format!("{opens} [ -f slow ] && rm slow && sleep 30;");
    m.stub("codex", &CODEX.replace(opens, &slow));
    let slow = m.work.join("slow");
    let hold = || fs::write(&slow, "").unwrap();
    let held = || wait_for("its thread to be opened", &|| !slow.exists());
    hold();
    let said = json!({"agent": h1, "text": "PERSON", "autonomy": "yolo"});
    assert_eq!(body(&wake(&mut m.c, "m1", &said))["ok"], true);
    held();
    // Lowered before it took the message, and once more before its new run did.
    hold();
    // one-shot: a lower, joined here.
    let (first, second) = std::thread::scope(|threads| {
        let first = threads.spawn(|| m.lower("teammate"));
        held();
        let second = m.lower("intern");
        (first.join().unwrap().1, second.1)
    });
    let sent = "What it was last told may not have reached it, so that was sent again.";
    for (said, to) in [(first, "Teammate"), (second, "Intern")] {
        let why = format!("its runtime can't drop to {to} while it works");
        let again = format!("h1 was stopped and started again at Intern: {why}. {GOES_ON} {sent}");
        assert_eq!(said, format!("{to}. {again}"));
    }
    let now = m.agent("m1").id;
    m.ended(&now);
    let turns = m.lines("in.txt");
    assert_eq!(turns.iter().filter(|l| l.contains("PERSON")).count(), 1);
    let r = m.c.ask("q", "agent.answer", json!({"agent": "m1"}));
    assert_eq!(body(&r)["state"], "done", "{r:?}");
}

#[test]
fn a_concierge_started_again_that_repeats_a_start_gets_the_agent_it_had() {
    let mut m = Mac::new();
    m.stub("codex", BUSY_CODEX);
    let con = json!({"role": "concierge", "autonomy": "yolo", "runtime": "codex"});
    m.start("con", con);
    let begun = |id: &str| {
        let taken = || !m.n.shared.lock().untaken.contains_key(id);
        wait_for("its turn", &|| m.agent(id).session.is_some() && taken());
    };
    let ask = || {
        let tools = Arc::new(super::super::NodeTools(m.n.shared.clone()));
        call_start(&agents::Served::new(m.agent("con"), tools), "h1", "help")
    };
    begun("con");
    assert_eq!(ask(), started("con-h1"));
    begun("con-h1");
    assert_eq!(m.lower("teammate").1.matches(GOES_ON).count(), 2);
    assert_ne!(m.agent("con").id, "con");
    assert_eq!(ask(), started("con-h1"));
    assert_eq!(m.n.shared.lock().agents.saved().count(), 2);
}

#[test]
fn every_agent_a_lower_ends_is_down_before_any_starts_again() {
    let m = Mac::with_agents(&["h1", "h2"]);
    // No sign-in check ends, so none has started again yet.
    fs::write(m.bin.join("held"), "").unwrap();
    // one-shot: a lower, joined here.
    let said = std::thread::scope(|threads| {
        let lower = threads.spawn(|| m.lower("apprentice"));
        let down = |id| m.agent(id).life == Life::Stopped;
        wait_for("both", &|| down("con-h1") && down("con-h2"));
        fs::remove_file(m.bin.join("held")).unwrap();
        lower.join().unwrap().1
    });
    assert_eq!(said.matches(GOES_ON).count(), 2, "{said}");
}

#[test]
fn a_lower_waits_until_the_one_before_it_has_brought_its_agents_down() {
    static LOOKS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    // The first lower looks at what runs, and goes on once a second one has too, or after 2 s.
    fn looked() -> Option<Vec<super::super::tree::Proc>> {
        let listed = super::super::tree::listed();
        if std::thread::current().name() == Some("lower") {
            LOOKS.fetch_add(1, Ordering::SeqCst);
            let until = Instant::now() + Duration::from_secs(2);
            while LOOKS.load(Ordering::SeqCst) < 2 && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        listed
    }
    let m = &Mac::with_agents(&["h1"]);
    m.n.shared.lock().agents.set_listing(looked);
    // one-shot: two lowers, joined here.
    let (first, second) = std::thread::scope(|threads| {
        // one-shot: one lower each, by a name `looked` knows it by.
        let named = || std::thread::Builder::new().name("lower".into());
        let lower = |to| named().spawn_scoped(threads, move || m.lower(to)).unwrap();
        let first = lower("apprentice");
        wait_for("its look", &|| LOOKS.load(Ordering::SeqCst) > 0);
        let second = lower("intern");
        (first.join().unwrap().1, second.join().unwrap().1)
    });
    assert!(first.contains("h1 was stopped and started again at Intern"));
    let set = "Intern. The agents it started were set to Intern too: h1.";
    assert_eq!(second, set, "it ended what the first was ending");
}

#[test]
fn an_agent_lowered_once_more_as_it_starts_again_that_cant_be_ended_fails_the_lower() {
    let m = Mac::with_agents(&["h1"]);
    let shared = &m.n.shared;
    fs::write(m.bin.join("held"), "").unwrap();
    // one-shot: a lower, joined here.
    let said = std::thread::scope(|threads| {
        let lower = threads.spawn(|| m.lower("apprentice"));
        file_when_written(&m.bin.join("checking"));
        // The node can't reach its new run until this goes.
        let reach = shared.talks();
        fs::remove_file(m.bin.join("held")).unwrap();
        let runs = || m.agent("con-h1").id != "con-h1" && m.agent("con-h1").life == Life::Running;
        wait_for("its new run", &runs);
        let intern = crate::risk::Autonomy::Intern;
        shared.lock().agents.set_autonomy("con", intern).unwrap();
        shared.lock().agents.set_listing(unlisted);
        drop(reach);
        lower.join().unwrap()
    });
    assert_eq!(said.0, super::super::State::Failed, "{said:?}");
    assert!(said.1.contains(super::super::LOWERED), "{said:?}");
    shared.lock().agents.set_listing(super::super::tree::listed);
    let ended = || m.agent("con-h1").life == Life::Stopped;
    wait_for("it to be ended", &ended);
}
