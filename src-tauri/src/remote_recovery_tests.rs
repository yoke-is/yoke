use crate::bridge::tests::Rig;
use crate::chat::{Author, Threads};
use serde_json::json;
use std::fs;

fn waiting(rig: &Rig) {
    fs::write(rig.dir.path().join("peek.json"), json!({"agent":"sous","state":"blocked","lines":["╭─────────────────────╮","│ Bash command │","│ touch protected.txt │","│ Do you want to proceed? │","│ ❯ 1. Yes │","│   2. No, and tell Claude what to do differently (esc) │","╰─────────────────────╯"]}).to_string()).unwrap();
}

fn dismissible(rig: &Rig) {
    rig.kitchen_cases(&format!(
        "  press) rm -f {}; echo '{{\"ok\":true}}' ;;",
        crate::quote::sh_quote(rig.dir.path().join("peek.json").to_str().unwrap())
    ));
}

#[test]
fn remote_message_declines_permission_before_delivery_and_persists_activity() {
    let rig = Rig::new();
    let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
    let p = rig.bridge.store().set_chief(&p.id, "AP").unwrap();
    waiting(&rig);
    dismissible(&rig);
    let t = Threads::new(rig.bridge.store().dir());
    t.send_with(
        &rig.bridge,
        &p.id,
        &p,
        "leave the protected file alone",
        None,
        &Author::default(),
    )
    .unwrap();
    let calls = rig.calls();
    let press = calls
        .iter()
        .position(|c| c[0] == "press")
        .expect("permission must be declined");
    let ticket = calls.iter().position(|c| c[0] == "ticket").unwrap();
    assert!(press < ticket);
    assert_eq!(calls[press].last().unwrap(), "Escape");
    assert!(calls[press]
        .iter()
        .any(|a| a.contains("--expect=No, and tell Claude")));
    let reopened = Threads::new(rig.bridge.store().dir()).load(&p.id).unwrap();
    let text = serde_json::to_string(&reopened).unwrap();
    assert!(text.contains("permission prompt cleared after Escape"));
    assert!(text.contains("Message queued"));
    assert!(!text.contains("touch protected.txt"));
}

#[test]
fn unrecognized_remote_choice_never_presses_or_delivers() {
    let rig = Rig::new();
    let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
    fs::write(rig.dir.path().join("peek.json"), json!({"agent":"sous","state":"blocked","lines":["Pick an account?","❯ 1. Work","  2. Personal"]}).to_string()).unwrap();
    let t = Threads::new(rig.bridge.store().dir());
    assert!(t.send(&rig.bridge, &p.id, &p, "continue").is_err());
    assert!(rig
        .calls()
        .iter()
        .all(|c| c[0] != "press" && c[0] != "ticket"));
    assert!(serde_json::to_string(&t.load(&p.id).unwrap())
        .unwrap()
        .contains("needs-answer"));
}

#[test]
fn permission_that_does_not_clear_never_receives_a_ticket() {
    let rig = Rig::new();
    let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
    waiting(&rig);
    let t = Threads::new(rig.bridge.store().dir());
    assert!(t.send(&rig.bridge, &p.id, &p, "continue").is_err());
    assert_eq!(rig.calls().iter().filter(|c| c[0] == "press").count(), 1);
    assert!(rig.calls().iter().all(|c| c[0] != "ticket"));
    assert!(!serde_json::to_string(&t.load(&p.id).unwrap())
        .unwrap()
        .contains("Message queued"));
}

#[test]
fn stopped_remote_delivery_never_reads_or_presses_the_agent() {
    let rig = Rig::new();
    let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
    waiting(&rig);
    fs::create_dir_all(rig.bridge.store().dir()).unwrap();
    fs::write(rig.bridge.store().dir().join(crate::stop::FILE), "{}").unwrap();
    let t = Threads::new(rig.bridge.store().dir());
    assert!(t.send(&rig.bridge, &p.id, &p, "continue").is_err());
    assert!(rig
        .calls()
        .iter()
        .all(|c| !["peek", "press", "ticket"].contains(&c[0].as_str())));
}

#[test]
fn local_permission_is_left_to_the_person() {
    let rig = Rig::new();
    let p = rig.project("local", "chef", rig.dir.path().to_str().unwrap());
    waiting(&rig);
    Threads::new(rig.bridge.store().dir())
        .send(&rig.bridge, &p.id, &p, "continue")
        .unwrap();
    assert!(rig
        .calls()
        .iter()
        .all(|c| c[0] != "press" && c[0] != "peek"));
}

#[test]
fn changed_prompt_is_not_pressed() {
    let rig = Rig::new();
    let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
    waiting(&rig);
    let path = crate::quote::sh_quote(rig.dir.path().join("peek.json").to_str().unwrap());
    rig.kitchen_cases(&format!(
        "  peek) if [ -e {path} ]; then cat {path}; rm -f {path}; exit 0; fi; exit 99 ;;"
    ));
    assert!(Threads::new(rig.bridge.store().dir())
        .send(&rig.bridge, &p.id, &p, "continue")
        .is_err());
    assert!(rig
        .calls()
        .iter()
        .all(|c| c[0] != "press" && c[0] != "ticket"));
}

#[test]
fn a_prompt_that_only_counted_down_is_declined_and_another_command_is_not() {
    for (command, declined) in [("touch protected.txt", true), ("touch other.txt", false)] {
        let rig = Rig::new();
        let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
        let screen = |file: &str, command: &str, left: &str| {
            let countdown = format!("⚠ Claude Code will automatically block this request in {left}, to avoid holding up an unattended session");
            let path = rig.dir.path().join(file);
            let lines = json!([
                "─────────────────────",
                "Bash command",
                command,
                countdown,
                "Do you want to proceed?",
                "❯ 1. Yes",
                "  2. No, and tell Claude what to do differently (esc)"
            ]);
            let read = json!({"agent": "sous", "state": "blocked", "lines": lines});
            fs::write(&path, read.to_string()).unwrap();
            crate::quote::sh_quote(path.to_str().unwrap())
        };
        let first = screen("first.json", "touch protected.txt", "1:58");
        let then = screen("then.json", command, "1:57");
        // The first read shows one screen, the reads after it the other, until Escape.
        rig.kitchen_cases(&format!(
            "  peek) if [ -e {first} ]; then cat {first}; rm -f {first}; exit 0; fi; [ -e {then} ] && exec cat {then}; echo '{{\"agent\":\"sous\",\"state\":\"idle\",\"lines\":[\"ready\"]}}' ;;\n  press) rm -f {then}; echo '{{\"ok\":true}}' ;;"
        ));
        let sent = Threads::new(rig.bridge.store().dir()).send(&rig.bridge, &p.id, &p, "continue");
        assert_eq!(sent.is_ok(), declined, "{command}: {sent:?}");
        for call in ["press", "ticket"] {
            let made = rig.calls().iter().any(|c| c[0] == call);
            assert_eq!(made, declined, "{command}: {call}");
        }
    }
}

#[test]
fn an_unrecognized_blocked_screen_is_not_treated_as_clear() {
    let rig = Rig::new();
    let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
    fs::write(
        rig.dir.path().join("peek.json"),
        json!({"agent":"sous","state":"blocked","lines":["Permission required"]}).to_string(),
    )
    .unwrap();
    assert!(Threads::new(rig.bridge.store().dir())
        .send(&rig.bridge, &p.id, &p, "continue")
        .is_err());
    assert!(rig
        .calls()
        .iter()
        .all(|c| c[0] != "press" && c[0] != "ticket"));
}

#[test]
fn codex_permission_uses_the_same_decline_only_path() {
    let rig = Rig::new();
    let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
    waiting(&rig);
    let path = rig.dir.path().join("peek.json");
    fs::write(
        &path,
        fs::read_to_string(&path)
            .unwrap()
            .replace("Claude", "Codex"),
    )
    .unwrap();
    dismissible(&rig);
    Threads::new(rig.bridge.store().dir())
        .send(&rig.bridge, &p.id, &p, "continue safely")
        .unwrap();
    let presses: Vec<_> = rig
        .calls()
        .into_iter()
        .filter(|c| c[0] == "press")
        .collect();
    assert_eq!(presses.len(), 1);
    assert_eq!(presses[0].last().unwrap(), "Escape");
}

#[test]
fn a_stop_arriving_during_ssh_prevents_the_key_and_ticket() {
    let rig = Rig::new();
    let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
    waiting(&rig);
    fs::create_dir_all(rig.bridge.store().dir()).unwrap();
    let tool = rig.dir.path().join("kitchen");
    let source = fs::read_to_string(&tool).unwrap();
    let stop = crate::quote::sh_quote(
        rig.bridge
            .store()
            .dir()
            .join(crate::stop::FILE)
            .to_str()
            .unwrap(),
    );
    fs::write(
        tool,
        source.replace("  peek) [ -e", &format!("  peek) touch {stop}\n    [ -e")),
    )
    .unwrap();
    assert!(Threads::new(rig.bridge.store().dir())
        .send(&rig.bridge, &p.id, &p, "continue")
        .is_err());
    assert!(rig
        .calls()
        .iter()
        .all(|c| c[0] != "press" && c[0] != "ticket"));
}

#[test]
fn stop_does_not_create_attention_rows() {
    let rig = Rig::new();
    let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
    fs::create_dir_all(rig.bridge.store().dir()).unwrap();
    fs::write(rig.bridge.store().dir().join(crate::stop::FILE), "{}").unwrap();
    let t = Threads::new(rig.bridge.store().dir());
    assert!(t.send(&rig.bridge, &p.id, &p, "continue").is_err());
    assert!(crate::chat::shown(&t.load(&p.id).unwrap()).is_empty());
}

#[test]
fn repeated_recovery_failure_does_not_duplicate_attention() {
    let rig = Rig::new();
    let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
    fs::write(
        rig.dir.path().join("peek.json"),
        json!({"agent":"sous","state":"blocked","lines":["Permission required"]}).to_string(),
    )
    .unwrap();
    let t = Threads::new(rig.bridge.store().dir());
    for _ in 0..2 {
        assert!(t.send(&rig.bridge, &p.id, &p, "continue").is_err());
    }
    assert_eq!(crate::chat::shown(&t.load(&p.id).unwrap()).len(), 1);
}

#[test]
fn one_slow_remote_agent_does_not_hold_up_another() {
    let rig = Rig::new();
    let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
    let tool = rig.dir.path().join("kitchen");
    let original = fs::read_to_string(&tool).unwrap();
    let marker = rig.dir.path().join("slow-started");
    let release = rig.dir.path().join("slow-release");
    let path = crate::quote::sh_quote(marker.to_str().unwrap());
    let gate = crate::quote::sh_quote(release.to_str().unwrap());
    // The slow agent's peek holds until the test releases it (bounded, so a failure can't hang).
    fs::write(
        tool,
        original.replace(
            "  peek) [ -e",
            &format!(
                "  peek) case \"$*\" in *slow*) touch {path}; i=0; while [ ! -e {gate} ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done ;; esac\n    [ -e"
            ),
        ),
    )
    .unwrap();
    let wait = std::time::Duration::from_secs(30);
    // one-shot: join two bounded fake deliveries before the test returns.
    std::thread::scope(|scope| {
        // one-shot: each fake delivery finishes after a bounded SSH call.
        let slow = scope.spawn(|| {
            rig.bridge
                .send_ticket_with(&p, "slow", "hello", None, &Author::default())
        });
        let until = std::time::Instant::now() + wait;
        while !marker.exists() && std::time::Instant::now() < until {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert!(marker.exists());
        let (tx, rx) = std::sync::mpsc::channel();
        let bridge = &rig.bridge;
        let project = &p;
        // one-shot: send one fake ticket, then return its result.
        let fast = scope.spawn(move || {
            tx.send(bridge.send_ticket_with(project, "fast", "hello", None, &Author::default()))
                .unwrap();
        });
        // The slow agent can't finish until released, so a reply here means fast didn't wait on it.
        let timely = rx.recv_timeout(wait);
        fs::write(&release, "").unwrap();
        slow.join().unwrap().unwrap();
        fast.join().unwrap();
        assert!(
            timely.is_ok_and(|r| r.is_ok()),
            "another remote agent's ticket was held up"
        );
    });
}

#[test]
fn agent_recovery_failure_is_definite_terminal_and_not_resent() {
    let rig = Rig::new();
    let source = rig.project("box", "ad", "/");
    let source = rig.bridge.store().set_chief(&source.id, "AD").unwrap();
    let target = rig.project("box", "ap", "/");
    rig.bridge.store().set_chief(&target.id, "AP").unwrap();
    fs::write(
        rig.dir.path().join("peek.json"),
        json!({"agent":"sous","state":"blocked","lines":["Permission required"]}).to_string(),
    )
    .unwrap();
    let outbox = rig.dir.path().join(".yoke/outbox").join(&source.id);
    fs::create_dir_all(&outbox).unwrap();
    let payload = "<!-- yoke:agent-chat -->\n{\"from\":\"AD\",\"text\":\"@AP continue\"}";
    fs::write(outbox.join("request.md"), payload).unwrap();
    let t = Threads::new(rig.bridge.store().dir());
    let first = t.outbox(&rig.bridge, &source.id).unwrap().events;
    let text = serde_json::to_string(&first).unwrap();
    assert!(text.contains("was not delivered"));
    assert!(!text.contains("could not confirm delivery"));
    assert!(crate::chat::open_messages(&first, crate::chat::now_ms()).is_empty());
    // The sender is a Concierge, not a connected session: its outbox says why, the chat doesn't.
    let why = fs::read_to_string(outbox.join("sent/request.md.why")).unwrap();
    assert!(
        why.starts_with("Agent message was not delivered to AP: it is blocked at a prompt Yoke doesn't recognize."),
        "{why}"
    );
    assert!(!text.contains("a prompt Yoke doesn't recognize"), "{text}");
    let request = first
        .iter()
        .find_map(|event| match event {
            crate::chat::Event::AgentChat {
                id, reply_to: None, ..
            } => Some(id),
            _ => None,
        })
        .unwrap();
    fs::remove_file(
        rig.bridge
            .store()
            .dir()
            .join("threads/agent-dispatches")
            .join(format!("{request}.json")),
    )
    .unwrap();
    fs::write(outbox.join("request.md"), payload).unwrap();
    assert_eq!(t.outbox(&rig.bridge, &source.id).unwrap().events, first);
    let calls = rig.calls();
    assert!(calls.iter().all(|c| c[0] != "press"));
    // Nothing goes to AP again; only the sender's swarm is told, once.
    let tickets: Vec<_> = calls
        .iter()
        .filter(|c| c[0] == "ticket")
        .map(|c| (c[2].as_str(), c[4].as_str()))
        .collect();
    assert_eq!(tickets, [("ad", "sous")]);
}

#[test]
fn guest_message_never_declines_a_remote_prompt() {
    let rig = Rig::new();
    let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
    waiting(&rig);
    let author = Author::guest("guest", "Guest");
    Threads::new(rig.bridge.store().dir())
        .send_with(&rig.bridge, &p.id, &p, "hello", None, &author)
        .unwrap();
    assert!(rig
        .calls()
        .iter()
        .all(|c| c[0] != "press" && c[0] != "peek"));
}

#[test]
fn a_stuck_prompt_does_not_repeat_attention_after_each_escape() {
    let rig = Rig::new();
    let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
    waiting(&rig);
    let t = Threads::new(rig.bridge.store().dir());
    for _ in 0..2 {
        assert!(t.send(&rig.bridge, &p.id, &p, "continue").is_err());
    }
    let events = t.load(&p.id).unwrap();
    assert_eq!(events.iter().filter(|e| matches!(e, crate::chat::Event::AgentChat { text, .. } if text.starts_with("<!-- yoke:needs-answer -->"))).count(), 1);
    assert_eq!(
        rig.calls().iter().filter(|c| c[0] == "press").count(),
        2,
        "each actual Escape remains logged"
    );
}

#[test]
fn successful_delivery_allows_a_later_failure_to_get_attention() {
    let rig = Rig::new();
    let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
    let path = rig.dir.path().join("peek.json");
    let blocked =
        json!({"agent":"sous","state":"blocked","lines":["Permission required"]}).to_string();
    fs::write(&path, &blocked).unwrap();
    let t = Threads::new(rig.bridge.store().dir());
    assert!(t.send(&rig.bridge, &p.id, &p, "first").is_err());
    fs::remove_file(&path).unwrap();
    t.send(&rig.bridge, &p.id, &p, "second").unwrap();
    fs::write(&path, &blocked).unwrap();
    assert!(t.send(&rig.bridge, &p.id, &p, "third").is_err());
    assert_eq!(t.load(&p.id).unwrap().iter().filter(|e| matches!(e, crate::chat::Event::AgentChat { text, .. } if text.starts_with("<!-- yoke:needs-answer -->"))).count(), 2);
}

#[test]
fn different_attention_and_expiry_remain_visible() {
    use crate::chat::{AgentPeer, Event};
    let rig = Rig::new();
    let p = rig.project("box", "chef", "/");
    let t = Threads::new(rig.bridge.store().dir());
    let event = |at: u64, action: &str| Event::AgentChat {
        id: format!("attention-{at}"),
        at,
        from: AgentPeer {
            name: "Yoke".into(),
            project: p.id.clone(),
            mac: None,
            session: false,
            person: false,
        },
        to: AgentPeer {
            name: "AP".into(),
            project: p.id.clone(),
            mac: None,
            session: false,
            person: false,
        },
        text: format!("<!-- yoke:needs-answer -->\n{action}"),
        file: None,
        reply_to: Some("recovery".into()),
        is_final: true,
        request_hash: None,
        activity: None,
        observed: None,
        resend_of: None,
        thread: None,
    };
    t.recovery_activity(&p.id, &event(1, "Review the prompt"))
        .unwrap();
    t.recovery_activity(&p.id, &event(2, "Reconnect the worker"))
        .unwrap();
    assert_eq!(
        t.load(&p.id).unwrap().len(),
        2,
        "a different action cannot be hidden"
    );
    t.recovery_activity(&p.id, &event(60_001, "Review the prompt"))
        .unwrap();
    assert_eq!(
        t.load(&p.id).unwrap().len(),
        3,
        "suppression expires after one minute"
    );
    t.recovery_activity(&p.id, &event(0, "Review the prompt"))
        .unwrap();
    assert_eq!(
        t.load(&p.id).unwrap().len(),
        4,
        "a clock moving backward cannot hide attention indefinitely"
    );
}

#[test]
fn agent_request_recovery_is_recorded_in_the_sending_project() {
    let rig = Rig::new();
    let source = rig.project("box", "ad", "/");
    let source = rig.bridge.store().set_chief(&source.id, "AD").unwrap();
    let target = rig.project("box", "ap", "/");
    let target = rig.bridge.store().set_chief(&target.id, "AP").unwrap();
    waiting(&rig);
    dismissible(&rig);
    let outbox = rig.dir.path().join(".yoke/outbox").join(&source.id);
    fs::create_dir_all(&outbox).unwrap();
    fs::write(
        outbox.join("request.md"),
        "<!-- yoke:agent-chat -->\n{\"from\":\"AD\",\"text\":\"@AP continue\"}",
    )
    .unwrap();
    let t = Threads::new(rig.bridge.store().dir());
    t.outbox(&rig.bridge, &source.id).unwrap();
    assert!(rig.calls().iter().any(|c| c[0] == "ticket"));
    let sent = serde_json::to_string(&t.load(&source.id).unwrap()).unwrap();
    assert!(sent.contains("permission prompt cleared after Escape"));
    let received = serde_json::to_string(&t.load(&target.id).unwrap()).unwrap();
    assert!(!received.contains("permission prompt cleared after Escape"));
}

#[test]
fn a_failed_automatic_review_asks_the_person_nothing() {
    let rig = Rig::new();
    let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
    fs::write(
        rig.dir.path().join("peek.json"),
        json!({"agent":"sous","state":"blocked","lines":["Permission required"]}).to_string(),
    )
    .unwrap();
    let t = Threads::new(rig.bridge.store().dir());
    let id = crate::store::new_id();
    rig.bridge
        .send_background_review(&p, &id, "Review blocked tasks", &t)
        .unwrap();
    assert!(rig.calls().iter().all(|c| c[0] != "press"));
    let events = t.load(&p.id).unwrap();
    assert!(
        !serde_json::to_string(&events)
            .unwrap()
            .contains("needs-answer"),
        "{events:?}"
    );
}

#[test]
fn automatic_review_never_declines_a_remote_prompt() {
    let rig = Rig::new();
    let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
    waiting(&rig);
    dismissible(&rig);
    let t = Threads::new(rig.bridge.store().dir());
    let id = crate::store::new_id();
    rig.bridge
        .send_background_review(&p, &id, "Review blocked tasks", &t)
        .unwrap();
    let calls = rig.calls();
    assert!(calls.iter().all(|c| c[0] != "press"), "{calls:?}");
    assert!(calls.iter().any(|c| c[0] == "ticket"), "{calls:?}");
}

#[test]
fn an_offline_remote_mac_adds_no_recovery_attention_row() {
    let rig = Rig::new();
    let p = rig.project("down", "chef", rig.dir.path().to_str().unwrap());
    let t = Threads::new(rig.bridge.store().dir());
    let error = t.send(&rig.bridge, &p.id, &p, "continue").unwrap_err();
    assert!(error.to_string().contains("can't reach down"), "{error:?}");
    let text = serde_json::to_string(&t.load(&p.id).unwrap()).unwrap();
    assert!(!text.contains("needs-answer"), "{text}");
    assert!(!text.contains("Remote recovery could not finish"), "{text}");
}
