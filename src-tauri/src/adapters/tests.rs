use super::*;
use serde_json::{json, Value};

fn spec(access: Access) -> Spec {
    Spec {
        folder: "/work".into(),
        access,
        model: None,
        resume: None,
    }
}

fn session(vendor: Vendor, spec: Spec) -> Session {
    Session::new(adapter(vendor, spec))
}

fn ended(outcome: Outcome, text: &str) -> Event {
    Event::TurnEnded {
        outcome,
        text: text.into(),
    }
}

fn methods(lines: &[String]) -> Vec<String> {
    let v = lines.iter().map(|l| serde_json::from_str(l).unwrap());
    v.map(|v: Value| v["method"].as_str().unwrap_or("answer").into())
        .collect()
}

const INIT: &str = r#"{"type":"system","subtype":"init","session_id":"s1"}"#;
const OPENED: &str =
    r#"{"type":"control_response","response":{"subtype":"success","request_id":"open"}}"#;

fn claude_ready() -> Session {
    let mut s = session(Vendor::Claude, spec(Access::Auto));
    s.open();
    assert_eq!(s.read(OPENED).events, [Event::Ready]);
    s
}

fn codex_ready() -> Session {
    let mut s = session(Vendor::Codex, spec(Access::Auto));
    assert_eq!(methods(&s.open()), ["initialize"]);
    let step = s.read(r#"{"id":1,"result":{}}"#);
    assert_eq!(methods(&step.write), ["initialized", "thread/start"]);
    let step = s.read(r#"{"id":2,"result":{"thread":{"id":"t1"}}}"#);
    assert_eq!(step.events, [Event::Session("t1".into()), Event::Ready]);
    s
}

fn turn(method: &str, status: &str) -> String {
    json!({"method": method, "params": {"threadId": "t1", "turn": {"id": "u1", "status": status}}})
        .to_string()
}

#[test]
fn a_claude_turn_runs_from_message_to_answer() {
    let mut s = claude_ready();
    assert!(s.send("hi")[0].contains(r#""content":"hi""#));
    assert_eq!(
        s.read(INIT).events,
        [Event::Session("s1".into()), Event::TurnStarted]
    );
    let said = r#"{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"text","text":"hello"}]}}"#;
    assert_eq!(s.read(said).events, [Event::Text("hello".into())]);
    let subagent = said.replace("null", r#""toolu_1""#);
    assert_eq!(s.read(&subagent), Step::default());
    let done = r#"{"type":"result","subtype":"success","is_error":false,"result":"hello","permission_denials":[{"tool_name":"Bash"}]}"#;
    assert_eq!(
        s.read(done).events,
        [
            Event::Refused("Bash".into()),
            ended(Outcome::Completed, "hello")
        ]
    );
    s.send("more");
    assert_eq!(s.read(INIT).events, [Event::TurnStarted]);
}

#[test]
fn a_claude_error_is_a_failure_unless_it_was_interrupted() {
    let failed = r#"{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["no network"]}"#;
    let mut s = claude_ready();
    s.send("a");
    s.read(INIT);
    assert_eq!(
        s.read(failed).events,
        [ended(Outcome::Failed, "no network")]
    );
    s.send("b");
    s.read(INIT);
    assert!(s.interrupt()[0].contains("interrupt"));
    assert_eq!(
        s.read(failed).events,
        [ended(Outcome::Interrupted, "no network")]
    );
    // A usage limit arrives as a "success" whose text is the error.
    s.send("c");
    s.read(INIT);
    let limit = r#"{"type":"result","subtype":"success","is_error":true,"result":"limit"}"#;
    assert_eq!(s.read(limit).events, [ended(Outcome::Failed, "limit")]);
}

#[test]
fn a_codex_turn_runs_from_message_to_answer() {
    let mut s = codex_ready();
    assert_eq!(methods(&s.send("hi")), ["turn/start"]);
    s.read(&turn("turn/started", "inProgress"));
    let say = |thread: &str, text: &str, phase: &str| {
        json!({"method": "item/completed", "params": {"threadId": thread,
            "item": {"type": "agentMessage", "text": text, "phase": phase}}})
        .to_string()
    };
    assert_eq!(
        s.read(&say("t1", "done", "final_answer")).events,
        [Event::Text("done".into())]
    );
    s.read(&say("t1", "by the way", "commentary"));
    assert_eq!(s.read(&say("sub", "not mine", "")), Step::default());
    assert_eq!(
        s.read(&turn("turn/completed", "completed")).events,
        [ended(Outcome::Completed, "done")]
    );
}

#[test]
fn an_interrupt_before_the_turn_starts_waits_for_it() {
    let mut s = codex_ready();
    assert_eq!(s.interrupt(), Vec::<String>::new());
    s.send("long work");
    assert_eq!(s.interrupt(), Vec::<String>::new());
    let step = s.read(&turn("turn/started", "inProgress"));
    assert_eq!(methods(&step.write), ["turn/interrupt"]);
    assert!(step.write[0].contains(r#""turnId":"u1""#));
    assert_eq!(
        s.read(&turn("turn/completed", "interrupted")).events,
        [ended(Outcome::Interrupted, "")]
    );
}

#[test]
fn an_interrupt_before_the_agent_is_ready_ends_the_message_it_followed() {
    let mut s = session(Vendor::Claude, spec(Access::Auto));
    s.open();
    s.send("long work");
    assert!(s.interrupt().is_empty());
    assert!(s.read(OPENED).write[0].contains("long work"));
    assert!(s.read(INIT).write[0].contains("interrupt"));
}

#[test]
fn messages_wait_for_the_agent_and_for_each_other() {
    let mut s = session(Vendor::Claude, spec(Access::Auto));
    s.open();
    assert!(s.send("one").is_empty());
    assert!(s.send("two").is_empty());
    assert!(s.read(OPENED).write[0].contains("one"));
    assert!(s.read(INIT).write.is_empty());
    let done = r#"{"type":"result","subtype":"success","is_error":false,"result":""}"#;
    assert!(s.read(done).write[0].contains("two"));
}

#[test]
fn codex_is_refused_what_only_a_person_may_allow() {
    let mut s = codex_ready();
    let step = s.read(r#"{"id":"a","method":"item/commandExecution/requestApproval","params":{"command":"rm x"}}"#);
    assert_eq!(step.events, [Event::Refused("rm x".into())]);
    let answer: Value = serde_json::from_str(&step.write[0]).unwrap();
    assert_eq!(
        answer,
        json!({"id": "a", "result": {"decision": "decline"}})
    );
    let step = s.read(r#"{"id":7,"method":"item/tool/requestUserInput","params":{}}"#);
    let answer: Value = serde_json::from_str(&step.write[0]).unwrap();
    assert!(answer["error"].is_object() && answer["id"] == 7);
}

#[test]
fn codex_says_why_it_failed_but_never_quotes_its_config() {
    let mut s = codex_ready();
    s.send("hi");
    let step = s.read(r#"{"id":3,"error":{"code":1,"message":"busy"}}"#);
    assert_eq!(step.events, [ended(Outcome::Failed, "busy")]);
    let mut s = session(Vendor::Codex, spec(Access::Auto));
    s.open();
    s.read(r#"{"id":1,"result":{}}"#);
    let step = s.read(r#"{"id":2,"error":{"code":5,"message":"bad token=hunter2"}}"#);
    assert_eq!(
        step.events,
        [Event::Broken("Codex refused to start (error 5)".into())]
    );
}

#[test]
fn each_access_level_and_a_resume_reach_the_vendor() {
    let args = |access| {
        adapter(Vendor::Claude, spec(access))
            .launch()
            .args
            .join(" ")
    };
    assert!(args(Access::Folder).contains("--restricted --strict-mcp-config"));
    assert!(args(Access::Auto).contains("--permission-mode auto"));
    assert!(!args(Access::Auto).contains("dangerously"));
    assert!(args(Access::Full).contains("--dangerously-skip-permissions"));

    let opened = |spec| {
        let mut s = session(Vendor::Codex, spec);
        s.open();
        let step = s.read(r#"{"id":1,"result":{}}"#);
        serde_json::from_str::<Value>(&step.write[1]).unwrap()
    };
    let folder = opened(spec(Access::Folder));
    assert_eq!(folder["params"]["permissions"], "yoke-folder");
    // Codex refuses a thread given both a profile and a sandbox.
    assert!(folder["params"].get("sandbox").is_none());
    assert_eq!(
        opened(spec(Access::Full))["params"]["sandbox"],
        "danger-full-access"
    );

    let back = Spec {
        resume: Some("old".into()),
        model: Some("m".into()),
        ..spec(Access::Auto)
    };
    let resumed = opened(back.clone());
    assert_eq!(resumed["method"], "thread/resume");
    assert_eq!(resumed["params"]["threadId"], "old");
    let args = adapter(Vendor::Claude, back).launch().args.join(" ");
    assert!(args.ends_with("--model m --resume old"));
}

#[test]
fn live_answers_the_agent_and_hands_on_its_events() {
    #[derive(Clone, Default)]
    struct Pipe(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);
    impl std::io::Write for Pipe {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().write(b)
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let stdin = Pipe::default();
    let live = Live::open(session(Vendor::Codex, spec(Access::Auto)), stdin.clone()).unwrap();
    live.send("hi").unwrap();
    let out =
        "not json\n{\"id\":1,\"result\":{}}\n{\"id\":2,\"result\":{\"thread\":{\"id\":\"t1\"}}}\n";
    let mut events = Vec::new();
    live.pump(out.as_bytes(), |e| events.push(e)).unwrap();
    assert_eq!(events, [Event::Session("t1".into()), Event::Ready]);
    let wrote = String::from_utf8(stdin.0.lock().unwrap().clone()).unwrap();
    let wrote: Vec<String> = wrote.lines().map(String::from).collect();
    assert_eq!(
        methods(&wrote),
        ["initialize", "initialized", "thread/start", "turn/start"]
    );
}

/// The folder moves to Kitchen as it is, so it may not lean on the rest of Yoke.
#[test]
fn the_library_uses_nothing_else_of_yokes() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/adapters");
    for file in std::fs::read_dir(dir).unwrap() {
        let path = file.unwrap().path();
        if path.ends_with("tests.rs") {
            continue;
        }
        let text = std::fs::read_to_string(&path).unwrap();
        for word in ["crate::", "super::super", "yoke_lib"] {
            assert!(!text.contains(word), "{} uses {word}", path.display());
        }
    }
}
