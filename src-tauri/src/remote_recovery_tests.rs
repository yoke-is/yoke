use crate::bridge::tests::Rig;
use crate::chat::{Author, Threads};
use serde_json::json;
use std::fs;

fn waiting(rig: &Rig) {
    fs::write(rig.dir.path().join("peek.json"), json!({"agent":"sous","state":"blocked","lines":["╭─────────────────────╮","│ Bash command │","│ touch protected.txt │","│ Do you want to proceed? │","│ ❯ 1. Yes │","│   2. No, and tell Claude what to do differently (esc) │","╰─────────────────────╯"]}).to_string()).unwrap();
}

fn dismissible(rig: &Rig) {
    let tool = rig.dir.path().join("kitchen");
    let s = fs::read_to_string(&tool).unwrap();
    fs::write(
        &tool,
        s.replace(
            "  type|press) case",
            &format!(
                "  press) rm -f {}; echo '{{\"ok\":true}}' ;;\n  type|press) case",
                crate::quote::sh_quote(rig.dir.path().join("peek.json").to_str().unwrap())
            ),
        ),
    )
    .unwrap();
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
    assert!(text.contains("Declined the permission request"));
    assert!(text.contains("Message queued"));
    assert!(!text.contains("touch protected.txt"));
    if let Ok(path) = std::env::var("YOKE_RECOVERY_EVIDENCE") {
        fs::write(path, serde_json::to_vec(&reopened).unwrap()).unwrap();
    }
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
    let tool = rig.dir.path().join("kitchen");
    let original = fs::read_to_string(&tool).unwrap();
    let path = crate::quote::sh_quote(rig.dir.path().join("peek.json").to_str().unwrap());
    let replacement =
        format!("  peek) if [ -e {path} ]; then cat {path}; rm -f {path}; exit 0; fi\n");
    fs::write(
        tool,
        original.replace("  peek) [ -e", &(replacement + "    [ -e")),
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
