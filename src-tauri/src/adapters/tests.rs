use super::*;
use serde_json::{json, Value};

fn want() -> Want<'static> {
    Want {
        id: "a1",
        name: "Atlas",
        folder: Path::new("/work"),
        model: None,
        effort: None,
        resume: None,
        access: Access::Edit,
        tools: &[],
        bare: false,
        system: None,
        partial: false,
        unsaved: false,
        login: None,
    }
}

fn session(want: &Want) -> Session {
    Session::new(adapter("codex").unwrap().protocol(want))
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

/// The session once Codex has given its config, and the request that opens its thread.
fn opened(want: &Want, config: Value) -> (Session, Value) {
    let mut s = session(want);
    assert_eq!(methods(&s.open()), ["initialize"]);
    let step = s.read(r#"{"id":1,"result":{}}"#);
    assert_eq!(methods(&step.write), ["initialized", "config/read"]);
    let step = s.read(&json!({"id": 2, "result": {"config": config}}).to_string());
    let open = serde_json::from_str(&step.write[0]).unwrap();
    (s, open)
}

const THREAD: &str = r#"{"id":3,"result":{"thread":{"id":"t1"}}}"#;

fn ready() -> Session {
    let (mut s, _) = opened(&want(), json!({}));
    let step = s.read(THREAD);
    assert_eq!(step.events, [Event::Session("t1".into()), Event::Ready]);
    s
}

fn turn(method: &str, status: &str) -> String {
    json!({"method": method, "params": {"threadId": "t1", "turn": {"id": "u1", "status": status}}})
        .to_string()
}

#[test]
fn a_codex_turn_runs_from_message_to_answer() {
    let mut s = ready();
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
    let mut s = ready();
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
    let (mut s, _) = opened(&want(), json!({}));
    s.send("long work");
    assert!(s.interrupt().is_empty());
    assert_eq!(methods(&s.read(THREAD).write), ["turn/start"]);
    let step = s.read(&turn("turn/started", "inProgress"));
    assert_eq!(methods(&step.write), ["turn/interrupt"]);
}

#[test]
fn messages_wait_for_the_agent_and_for_each_other() {
    let (mut s, _) = opened(&want(), json!({}));
    assert!(s.send("one").is_empty());
    assert!(s.send("two").is_empty());
    assert!(s.read(THREAD).write[0].contains("one"));
    assert!(s.read(&turn("turn/started", "inProgress")).write.is_empty());
    let step = s.read(&turn("turn/completed", "completed"));
    assert!(step.write[0].contains("two"));
}

#[test]
fn codex_is_refused_what_only_a_person_may_allow() {
    let mut s = ready();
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
fn codex_asks_the_callers_tools_as_client_declared_ones() {
    let tools = [Tool {
        name: "report",
        description: "Tell them.",
        input: r#"{"type":"object","required":["text"]}"#,
    }];
    let want = Want {
        tools: &tools,
        ..want()
    };
    let (mut s, open) = opened(&want, json!({}));
    assert_eq!(
        open["params"]["dynamicTools"],
        json!([{"type": "function", "name": "report", "description": "Tell them.",
                "inputSchema": {"type": "object", "required": ["text"]}}])
    );
    s.read(THREAD);
    let ask = |id: Value, tool: &str| {
        json!({"id": id, "method": "item/tool/call", "params": {"threadId": "t1", "turnId": "u1",
               "callId": "c", "namespace": null, "tool": tool, "arguments": {"text": "hi"}}})
        .to_string()
    };
    let parsed = |lines: &[String]| -> Vec<Value> {
        let v = lines.iter().map(|l| serde_json::from_str(l).unwrap());
        v.collect()
    };
    // JSON-RPC ids may be numbers or text, and each answer carries its call's as it came.
    for id in [json!(7), json!("7")] {
        let step = s.read(&ask(id.clone(), "report"));
        assert!(step.write.is_empty(), "the caller answers: {step:?}");
        let [Event::Call {
            id: call,
            tool,
            args,
        }] = &step.events[..]
        else {
            panic!("no call: {step:?}");
        };
        assert_eq!((call.as_str(), tool.as_str()), ("7", "report"));
        assert_eq!(args["text"], "hi");
        assert_eq!(
            parsed(&s.answer(call, Ok("told".into()))),
            [json!({"id": id, "result": {"success": true,
                    "contentItems": [{"type": "inputText", "text": "told"}]}})]
        );
        assert!(s.answer(call, Ok("again".into())).is_empty());
    }
    // A failed call says why.
    let step = s.read(&ask(json!(8), "report"));
    let [Event::Call { id: call, .. }] = &step.events[..] else {
        panic!("no call: {step:?}");
    };
    assert_eq!(
        parsed(&s.answer(call, Err("full".into()))),
        [json!({"id": 8, "result": {"success": false,
                "contentItems": [{"type": "inputText", "text": "full"}]}})]
    );
    // A tool it wasn't offered is refused here, without the caller.
    let step = s.read(&ask(json!(9), "rm"));
    assert!(step.events.is_empty(), "{step:?}");
    assert_eq!(
        parsed(&step.write),
        [json!({"id": 9, "result": {"success": false,
                "contentItems": [{"type": "inputText", "text": "\"rm\" isn't a tool here."}]}})]
    );
}

#[test]
fn codex_says_why_it_failed_but_never_quotes_its_config() {
    let mut s = ready();
    s.send("hi");
    let step = s.read(r#"{"id":4,"error":{"code":1,"message":"busy"}}"#);
    assert_eq!(step.events, [ended(Outcome::Failed, "busy")]);
    let (mut s, _) = opened(&want(), json!({}));
    let step = s.read(r#"{"id":3,"error":{"code":5,"message":"bad token=hunter2"}}"#);
    assert_eq!(
        step.events,
        [Event::Broken("Codex refused to start (error 5)".into())]
    );
}

#[test]
fn every_codex_thread_is_limited_to_its_folder_by_a_permission_profile() {
    let back = Want {
        resume: Some("old"),
        model: Some("m"),
        ..want()
    };
    let config = json!({"mcp_servers": {"repl": {"command": "node"}, "a.b": {}}});
    for (want, method) in [(want(), "thread/start"), (back, "thread/resume")] {
        let (_, open) = opened(&want, config.clone());
        assert_eq!(open["method"], method);
        let params = &open["params"];
        assert_eq!(params["threadId"].as_str(), want.resume);
        assert_eq!(params["model"].as_str(), want.model);
        assert_eq!(params["permissions"], "yoke-folder");
        assert_eq!(params["approvalPolicy"], "never");
        // Codex takes a sandbox or a profile, and a sandbox reads the whole home folder.
        assert!(params.get("sandbox").is_none());
        let c = &params["config"];
        let files = &c["permissions.yoke-folder.filesystem"];
        assert_eq!(
            *files,
            json!({":minimal": "read", ":slash_tmp": "deny", ":tmpdir": "deny",
                ":project_roots": {".": "write"}})
        );
        // The person's tool servers run outside the sandbox.
        let off = json!({"enabled": false});
        assert_eq!(c["mcp_servers"], json!({"repl": off, "a.b": off}));
        for feature in ["apps", "plugins", "hooks"] {
            assert_eq!(c[format!("features.{feature}")], false);
        }
    }
}

#[test]
fn codex_reads_only_at_ask_and_runs_without_a_sandbox_only_at_bypass() {
    let config = json!({"mcp_servers": {"repl": {"command": "node"}}});
    let ask = Want {
        access: Access::Ask,
        ..want()
    };
    let (_, open) = opened(&ask, config.clone());
    let p = &open["params"];
    assert_eq!(p["permissions"], "yoke-folder");
    assert_eq!(
        p["config"]["permissions.yoke-folder.filesystem"][":project_roots"],
        json!({".": "read"})
    );
    assert!(p.get("sandbox").is_none());

    let bypass = Want {
        access: Access::Bypass,
        ..want()
    };
    let (_, open) = opened(&bypass, config);
    let p = &open["params"];
    assert_eq!(p["sandbox"], "danger-full-access");
    assert_eq!(p["approvalPolicy"], "never");
    assert!(p.get("permissions").is_none(), "{p}");
    let c = p["config"].as_object().unwrap();
    assert!(
        !c.keys()
            .any(|k| k.starts_with("permissions") || k == "default_permissions"),
        "{c:?}"
    );
    // The person's tool servers stay off at every level.
    assert_eq!(c["mcp_servers"], json!({"repl": {"enabled": false}}));
}

#[test]
fn codex_opens_no_thread_without_knowing_which_tool_servers_to_turn_off() {
    for answer in [r#"{"id":2,"result":{}}"#, r#"{"id":2,"error":{"code":1}}"#] {
        let mut s = session(&want());
        s.open();
        s.read(r#"{"id":1,"result":{}}"#);
        let step = s.read(answer);
        assert!(matches!(step.events[..], [Event::Broken(_)]), "{step:?}");
        assert!(step.write.is_empty());
    }
}

#[test]
fn the_sign_in_check_refuses_only_what_is_certain() {
    use std::os::unix::fs::PermissionsExt;
    let d = tempfile::tempdir().unwrap();
    let path = format!("{}:/usr/bin:/bin", d.path().display());
    let check = || adapter("codex").unwrap().check(&path);
    assert_eq!(
        check().unwrap_err(),
        "Codex isn't installed on this Mac's PATH."
    );
    let fake = |script: &str| {
        let p = d.path().join("codex");
        std::fs::write(&p, format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        check()
    };
    assert_eq!(
        fake("echo Not logged in >&2; exit 1").unwrap_err(),
        "Codex isn't signed in on this Mac."
    );
    assert_eq!(fake("echo Logged in using ChatGPT"), Ok(()));
    assert_eq!(fake("echo what; exit 3"), Ok(()));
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
    let live = Live::open(session(&want()), stdin.clone()).unwrap();
    live.send("hi").unwrap();
    let out = format!(
        "not json\n{}\n{}\n{THREAD}\n",
        r#"{"id":1,"result":{}}"#, r#"{"id":2,"result":{"config":{}}}"#
    );
    let mut events = Vec::new();
    live.pump(out.as_bytes(), |e| events.push(e)).unwrap();
    assert_eq!(events, [Event::Session("t1".into()), Event::Ready]);
    let wrote = String::from_utf8(stdin.0.lock().unwrap().clone()).unwrap();
    let wrote: Vec<String> = wrote.lines().map(String::from).collect();
    assert_eq!(
        methods(&wrote),
        [
            "initialize",
            "initialized",
            "config/read",
            "thread/start",
            "turn/start"
        ]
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

#[test]
fn claude_code_and_codex_are_driven_through_the_one_interface() {
    let names: Vec<&str> = ADAPTERS.iter().map(|a| a.name()).collect();
    assert_eq!(names, ["claude", "codex"]);
    let d = tempfile::tempdir().unwrap();
    let want = Want {
        folder: d.path(),
        ..want()
    };
    for name in names {
        let a = adapter(name).unwrap();
        let launch = a.launch(d.path(), &want).unwrap();
        assert_eq!(launch.program, name);
        // The first message goes on stdin like any other, so none is on the command line.
        assert!(!launch.args.iter().any(|x| x == "hi"), "{name}: {launch:?}");
        let mut s = Session::new(a.protocol(&want));
        assert!(!s.open().is_empty(), "{name} opens its conversation");
        assert!(s.send("hi").is_empty(), "{name} waits until it is ready");
    }
}

/// What follows `flag`, when it is there.
fn after<'a>(launch: &'a Launch, flag: &str) -> Option<&'a str> {
    let at = launch.args.iter().position(|a| a == flag)?;
    launch.args.get(at + 1).map(String::as_str)
}

#[test]
fn a_bare_claude_code_session_has_no_tools_and_loads_no_project_instructions() {
    let d = tempfile::tempdir().unwrap();
    let claude = adapter("claude").unwrap();
    let tools = [Tool {
        name: "report",
        description: "Tell them.",
        input: r#"{"type":"object"}"#,
    }];
    let bare = Want {
        bare: true,
        tools: &tools,
        ..want()
    };
    let l = claude.launch(d.path(), &bare).unwrap();
    assert_eq!(after(&l, "--tools"), Some(""));
    // Only the caller's own tools are left.
    assert_eq!(after(&l, "--allowedTools"), Some("mcp__yoke__report"));
    // The folder's instructions load only through --add-dir, and the person's only with a source.
    assert!(!l.args.iter().any(|a| a == "--add-dir" || a == "/work"));
    assert!(!l
        .env
        .contains_key("CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD"));
    assert_eq!(after(&l, "--setting-sources"), Some(""));
    // What Claude Code would read by itself: a file named as @path, and the folder's git state.
    let off = [
        "CLAUDE_CODE_DISABLE_FILE_MENTIONS",
        "CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS",
    ];
    for var in off {
        assert_eq!(l.env.get(var).map(String::as_str), Some("1"), "{var}");
    }

    let l = claude.launch(d.path(), &want()).unwrap();
    assert!(!off.iter().any(|var| l.env.contains_key(*var)));
    assert_eq!(after(&l, "--tools"), None);
    assert_eq!(after(&l, "--add-dir"), Some("/work"));
}

#[test]
fn a_claude_code_session_takes_the_callers_system_prompt_new_or_resumed() {
    let d = tempfile::tempdir().unwrap();
    let claude = adapter("claude").unwrap();
    for resume in [None, Some("s1")] {
        let want = Want {
            system: Some("--You are Marlow's front desk."),
            resume,
            ..want()
        };
        let l = claude.launch(d.path(), &want).unwrap();
        let file = after(&l, "--system-prompt-file").unwrap();
        assert_eq!(
            std::fs::read_to_string(file).unwrap(),
            "--You are Marlow's front desk."
        );
        // Without this a resumed conversation keeps the prompt it began with.
        assert_eq!(after(&l, "--system-prompt-snapshot"), Some("off"));
    }
    let l = claude.launch(d.path(), &want()).unwrap();
    assert!(!l.args.iter().any(|a| a.starts_with("--system-prompt")));
}

#[test]
fn a_claude_code_session_keeps_no_copy_of_its_conversation_when_asked() {
    let d = tempfile::tempdir().unwrap();
    let claude = adapter("claude").unwrap();
    let flag = |unsaved| {
        let want = Want { unsaved, ..want() };
        let l = claude.launch(d.path(), &want).unwrap();
        l.args.iter().any(|a| a == "--no-session-persistence")
    };
    assert!(flag(true));
    assert!(!flag(false));
}

#[test]
fn every_runtime_starts_through_the_login_it_is_given() {
    let d = tempfile::tempdir().unwrap();
    let login = Login {
        command: vec!["/bin/launcher".into(), "acc-2".into()],
        set: [("LOGIN_FOLDER".to_string(), "/accounts/2".to_string())].into(),
        clear: vec!["OTHER_LOGIN".into()],
    };
    for a in ADAPTERS {
        let own = Want {
            folder: d.path(),
            ..want()
        };
        let plain = a.launch(d.path(), &own).unwrap();
        let on = Want {
            login: Some(&login),
            ..own
        };
        let l = a.launch(d.path(), &on).unwrap();
        assert_eq!(l.program, "/bin/launcher");
        assert_eq!(l.args[..2], ["acc-2".to_string(), plain.program]);
        assert_eq!(l.args[2..], plain.args);
        assert_eq!(l.env["LOGIN_FOLDER"], "/accounts/2");
        assert!(plain.env.iter().all(|(k, v)| l.env.get(k) == Some(v)));
        assert!(l.env_remove.contains(&"OTHER_LOGIN".to_string()));
    }
}

#[test]
fn a_claude_code_session_hands_on_its_words_as_they_are_written_when_asked() {
    let d = tempfile::tempdir().unwrap();
    let claude = adapter("claude").unwrap();
    let asked = Want {
        partial: true,
        ..want()
    };
    let flag = |l: Launch| l.args.iter().any(|a| a == "--include-partial-messages");
    assert!(flag(claude.launch(d.path(), &asked).unwrap()));
    assert!(!flag(claude.launch(d.path(), &want()).unwrap()));

    let mut s = Session::new(claude.protocol(&asked));
    let piece = |parent: Value, delta: Value| {
        json!({"type": "stream_event", "session_id": "s1", "parent_tool_use_id": parent,
            "event": {"type": "content_block_delta", "index": 0, "delta": delta}})
        .to_string()
    };
    let said = |t: &str| json!({"type": "text_delta", "text": t});
    assert_eq!(
        s.read(&piece(Value::Null, said("rea"))).events,
        [Event::Delta("rea".into())]
    );
    assert_eq!(
        s.read(&piece(Value::Null, said("dy"))).events,
        [Event::Delta("dy".into())]
    );
    // Neither its thinking, a tool's arguments nor a subagent's words are what it is saying.
    for line in [
        piece(
            Value::Null,
            json!({"type": "thinking_delta", "thinking": "hm"}),
        ),
        piece(
            Value::Null,
            json!({"type": "input_json_delta", "partial_json": "{}"}),
        ),
        piece(json!("t9"), said("sub")),
    ] {
        assert_eq!(s.read(&line), Step::default(), "{line}");
    }
    let whole = r#"{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"text","text":"ready"}]}}"#;
    assert_eq!(s.read(whole).events, [Event::Text("ready".into())]);
}

#[test]
fn codex_refuses_each_thing_it_cant_do_by_name() {
    let d = tempfile::tempdir().unwrap();
    let refused = |bare, system, partial| {
        let want = Want {
            bare,
            system,
            partial,
            ..want()
        };
        adapter("codex").unwrap().launch(d.path(), &want)
    };
    assert_eq!(
        refused(true, None, false).unwrap_err(),
        "Yoke's Codex adapter can't do this yet: a bare session."
    );
    assert_eq!(
        refused(false, Some("Be brief."), false).unwrap_err(),
        "Yoke's Codex adapter can't do this yet: a system prompt."
    );
    assert_eq!(
        refused(false, None, true).unwrap_err(),
        "Yoke's Codex adapter can't do this yet: partial text."
    );
    assert_eq!(
        refused(true, Some("Be brief."), true).unwrap_err(),
        "Yoke's Codex adapter can't do this yet: a bare session, a system prompt, partial text."
    );
    assert!(refused(false, None, false).is_ok());
}

#[test]
fn a_claude_code_turn_runs_from_message_to_answer() {
    let mut s = Session::new(adapter("claude").unwrap().protocol(&want()));
    let open: Value = serde_json::from_str(&s.open()[0]).unwrap();
    assert_eq!(open["request"]["subtype"], "initialize");
    assert!(s.send("hi").is_empty(), "nothing goes before it's ready");
    let step = s.read(
        r#"{"type":"control_response","response":{"subtype":"success","request_id":"open"}}"#,
    );
    assert_eq!(step.events, [Event::Ready]);
    let sent: Value = serde_json::from_str(&step.write[0]).unwrap();
    assert_eq!(sent["message"]["content"], "hi");
    let step = s.read(r#"{"type":"system","subtype":"init","session_id":"s1"}"#);
    assert_eq!(
        step.events,
        [Event::Session("s1".into()), Event::TurnStarted]
    );
    let sub = r#"{"type":"assistant","parent_tool_use_id":"t9","message":{"content":[{"type":"text","text":"sub"}]}}"#;
    assert_eq!(s.read(sub), Step::default());
    let step = s.read(
        r#"{"type":"result","subtype":"success","is_error":false,"result":"done",
            "permission_denials":[{"tool_name":"Bash"}]}"#
            .replace('\n', "")
            .as_str(),
    );
    assert_eq!(
        step.events,
        [
            Event::Refused("Bash".into()),
            ended(Outcome::Completed, "done")
        ]
    );
    let broken = Session::new(adapter("claude").unwrap().protocol(&want())).read(
        r#"{"type":"control_response","response":{"subtype":"error","request_id":"open","error":"no"}}"#,
    );
    assert_eq!(broken.events, [Event::Broken("no".into())]);
}

#[test]
fn a_resumed_claude_code_agent_goes_on_with_its_conversation() {
    let d = tempfile::tempdir().unwrap();
    let want = Want {
        resume: Some("s1"),
        ..want()
    };
    let l = adapter("claude").unwrap().launch(d.path(), &want).unwrap();
    assert!(l.args.windows(2).any(|w| w == ["--resume", "s1"]));
    assert!(!l.args.iter().any(|a| a == "--session-id"));
}

#[test]
fn a_codex_agent_leaves_out_its_callers_session_but_keeps_its_own_home_and_sign_in() {
    let d = tempfile::tempdir().unwrap();
    let launch = adapter("codex").unwrap().launch(d.path(), &want()).unwrap();
    for var in [
        "CODEX_SESSION_ID",
        "CODEX_THREAD_ID",
        "CODEX_TOOL_CALL_ID",
        "CODEX_SANDBOX",
    ] {
        assert!(launch.env_remove.iter().any(|v| v == var), "{var}");
    }
    assert!(!launch
        .env_remove
        .iter()
        .any(|v| v == "CODEX_HOME" || v == "OPENAI_API_KEY"));
}

/// An agent's stdin that fails every write while `fail` is set.
#[derive(Clone, Default)]
struct Flaky {
    wrote: std::sync::Arc<std::sync::Mutex<Vec<u8>>>,
    fail: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl std::io::Write for Flaky {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        if self.fail.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(std::io::ErrorKind::BrokenPipe.into());
        }
        self.wrote.lock().unwrap().write(b)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// A [`Live`] Codex past its handshake, ready for a turn.
fn live_ready(stdin: &Flaky) -> Live<Flaky> {
    let live = Live::open(session(&want()), stdin.clone()).unwrap();
    let out = format!(
        "{}\n{}\n{THREAD}\n",
        r#"{"id":1,"result":{}}"#, r#"{"id":2,"result":{"config":{}}}"#
    );
    live.pump(out.as_bytes(), |_| {}).unwrap();
    live
}

#[test]
fn a_message_that_didnt_reach_the_agent_leaves_none_queued_behind_it() {
    let stdin = Flaky::default();
    let live = live_ready(&stdin);
    stdin.fail.store(true, std::sync::atomic::Ordering::SeqCst);
    assert!(live.send("hi").is_err());
    stdin.fail.store(false, std::sync::atomic::Ordering::SeqCst);
    let before = stdin.wrote.lock().unwrap().len();
    assert!(
        live.send("again").is_err(),
        "taken as sent, but it waits on a turn the agent never got"
    );
    assert_eq!(stdin.wrote.lock().unwrap().len(), before);
}

#[test]
fn a_broken_agent_takes_no_more_messages() {
    let stdin = Flaky::default();
    let live = Live::open(session(&want()), stdin.clone()).unwrap();
    let out = format!(
        "{}\n{}\n{}\n",
        r#"{"id":1,"result":{}}"#,
        r#"{"id":2,"result":{"config":{}}}"#,
        r#"{"id":3,"error":{"code":5,"message":"no"}}"#
    );
    let mut events = Vec::new();
    live.pump(out.as_bytes(), |e| events.push(e)).unwrap();
    assert!(matches!(events[..], [Event::Broken(_)]), "{events:?}");
    assert!(
        live.send("hi").is_err(),
        "queued for an agent that can't take it"
    );
    assert!(live.interrupt().is_ok(), "nothing to end is no failure");
}
