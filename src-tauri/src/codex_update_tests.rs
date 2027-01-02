use crate::agents::prompts;
use crate::bridge::tests::Rig;
use crate::control::Host;
use crate::quote::sh_quote;
use crate::store::{Project, LOCAL};
use serde_json::json;
use std::fs;

/// Codex 0.177.4's own menu, as it draws it.
const MENU: &[&str] = &[
    "",
    "  Update available · 0.177.4 → 0.179.0",
    "  Release notes: https://github.com/openai/codex/releases/latest",
    "",
    "› 1. Update now (runs `npm install -g @openai/codex`)",
    "  2. Skip",
    "  3. Skip until next version",
    "",
    "  enter continue · esc skip",
    "",
];
/// Codex 0.177.4's sign-in, where 2 would start a sign-in with a device code.
const SIGN_IN: &[&str] = &[
    "  Welcome to Codex, OpenAI's command-line coding agent",
    "",
    "  Choose how you want to use Codex.",
    "",
    "> 1. Sign in with ChatGPT",
    "     Usage included with Plus, Pro, Business, and Enterprise plans",
    "",
    "  2. Sign in with Device Code",
    "     Sign in from another device with a one-time code",
    "",
    "  Press enter to continue",
];
const PERMISSION: &[&str] = &[
    "  Would you like to run the following command?",
    "",
    "  $ npm install -g @openai/codex",
    "",
    "› 1. Yes, proceed (y)",
    "  2. No, and tell Codex what to do differently (esc)",
];

/// A rig with `sable` held as `blocked`, run by `backend`.
fn held(backend: &str, blocked: &str) -> Rig {
    Rig::with_status(
        &json!({"kitchen_id":"i1","agents":[{"name":"sable","role":"eng","state":"blocked",
            "backend":backend,"blocked":{"id":blocked,"reason":"No startup check-in","since":5}}]})
        .to_string(),
    )
}

fn show(rig: &Rig, file: &str, state: &str, lines: &[&str]) {
    let screen = json!({"agent":"sable","state":state,"lines":lines});
    fs::write(rig.dir.path().join(file), screen.to_string()).unwrap();
}

/// Kitchen holds sable at startup anew, as when Codex starts again and stops at the menu.
fn held_again(rig: &Rig, cases: &str) {
    let status = json!({"kitchen_id":"i1","agents":[{"name":"sable","role":"eng","state":"blocked",
        "backend":"codex","blocked":{"id":"startup","reason":"No startup check-in","since":900}}]});
    let status = sh_quote(&status.to_string());
    rig.kitchen_cases(&format!(
        "  status) printf '%s\\n' {status}; exit 0 ;;\n{cases}"
    ));
    show(rig, "peek.json", "blocked", MENU);
}

/// Any key pressed puts the screen in `next.json` up.
fn key_shows_next(rig: &Rig) -> String {
    let d = sh_quote(rig.dir.path().to_str().unwrap());
    format!("  press) cp {d}/next.json {d}/peek.json; exit 0 ;;")
}

/// The questions of the prompts Yoke would show for sable.
fn asks(rig: &Rig, p: &Project) -> Vec<String> {
    let read = prompts(&rig.bridge, p, &["sable".into()]).unwrap();
    assert!(read.unread.is_empty());
    read.prompts.into_iter().map(|a| a.question).collect()
}

fn presses(rig: &Rig) -> Vec<Vec<String>> {
    let calls = rig.calls().into_iter();
    calls.filter(|c| c[0] == "press").collect()
}

#[test]
fn the_update_menu_is_skipped_once_each_time_it_comes_up_on_any_mac() {
    for host in [LOCAL, "box"] {
        let rig = held("codex", "startup");
        let p = rig.project(host, "chef", "/work/chef");
        show(&rig, "peek.json", "blocked", MENU);
        show(&rig, "next.json", "idle", &["› Ask Codex to do anything"]);
        rig.kitchen_cases(&key_shows_next(&rig));
        for _ in 0..3 {
            assert!(asks(&rig, &p).is_empty(), "{host}");
        }
        assert_eq!(
            presses(&rig),
            [[
                "press",
                "--kitchen",
                "chef",
                "--expect=3. Skip until next version",
                "--",
                "sable",
                "2"
            ]],
            "{host}"
        );
        // It started again later, and Codex offered the update again.
        held_again(&rig, &key_shows_next(&rig));
        assert!(asks(&rig, &p).is_empty(), "{host}");
        assert_eq!(presses(&rig).len(), 2, "{host}");
    }
}

#[test]
fn a_menu_that_stays_up_is_shown_to_the_person_and_not_pressed_again() {
    let rig = held("codex", "startup");
    let p = rig.project(LOCAL, "chef", "/work/chef");
    show(&rig, "peek.json", "blocked", MENU);
    for _ in 0..3 {
        assert_eq!(asks(&rig, &p).len(), 1);
    }
    assert_eq!(presses(&rig).len(), 1);
    // The next start's menu is a new one.
    held_again(&rig, "");
    assert_eq!(asks(&rig, &p).len(), 1);
    assert_eq!(presses(&rig).len(), 2);
}

#[test]
fn the_phones_look_skips_the_menu_but_its_answer_does_not() {
    let rig = held("codex", "startup");
    let p = rig.project(LOCAL, "chef", "/work/chef");
    show(&rig, "peek.json", "blocked", MENU);
    show(&rig, "next.json", "idle", &["› Ask Codex to do anything"]);
    rig.kitchen_cases(&key_shows_next(&rig));
    let store = rig.bridge.store().dir().to_path_buf();
    let Rig { dir, bridge } = rig;
    let host = crate::control::AppHost {
        inbox: Default::default(),
        bridge: std::sync::Arc::new(bridge),
        threads: std::sync::Arc::new(crate::chat::Threads::new(&store)),
        stop: std::sync::Arc::new(crate::stop::Stop::load(&store)),
    };
    let pressed = || {
        let log = fs::read_to_string(dir.path().join("kitchen.log")).unwrap();
        log.split('\x1e').any(|c| c.starts_with("press"))
    };
    // The read that checks a person's answer leaves the menu for that answer.
    assert_eq!(host.screen(&p.id, "sable").unwrap(), MENU);
    assert!(!pressed());
    crate::control::look(&host).unwrap();
    assert!(pressed());
    let after = host.screen(&p.id, "sable").unwrap();
    assert_eq!(after, ["› Ask Codex to do anything"]);
}

#[test]
fn a_skip_that_fails_is_not_tried_again() {
    let rig = held("codex", "startup");
    let p = rig.project(LOCAL, "chef", "/work/chef");
    show(&rig, "peek.json", "blocked", MENU);
    rig.kitchen_cases("  press) echo 'expected text not found' >&2; exit 1 ;;");
    for _ in 0..2 {
        assert_eq!(asks(&rig, &p).len(), 1);
    }
    assert_eq!(presses(&rig).len(), 1);
}

#[test]
fn a_sign_in_behind_the_menu_is_left_for_the_person() {
    let rig = held("codex", "startup");
    let p = rig.project(LOCAL, "chef", "/work/chef");
    show(&rig, "peek.json", "blocked", MENU);
    show(&rig, "next.json", "blocked", SIGN_IN);
    rig.kitchen_cases(&key_shows_next(&rig));
    for _ in 0..3 {
        asks(&rig, &p);
    }
    assert_eq!(presses(&rig).len(), 1, "only the menu's own Skip");
}

#[test]
fn any_other_screen_is_never_pressed() {
    let changed = |from: &str, to: &str| -> Vec<String> {
        assert!(MENU.iter().any(|l| l.contains(from)), "{from}");
        MENU.iter().map(|l| l.replace(from, to)).collect()
    };
    let with = |extra: &str| -> Vec<String> {
        let mut m: Vec<String> = MENU.iter().map(|l| l.to_string()).collect();
        m.push(extra.into());
        m
    };
    let plain = |s: &[&str]| -> Vec<String> { s.iter().map(|l| l.to_string()).collect() };
    let screens = [
        plain(SIGN_IN),
        plain(PERMISSION),
        changed("Update available", "Update required"),
        changed("0.179.0", "0.179.0 (security fix)"),
        changed("openai/codex/releases", "someone/codex/releases"),
        changed("2. Skip", "2. Update later"),
        changed("3. Skip until next version", "3. Never update"),
        changed("enter continue · esc skip", "enter continue"),
        // Its cursor moved: someone is answering it.
        changed("› 1.", "  1."),
        // Quoted in a conversation, with Codex's own prompt under it.
        with("› Ask Codex to do anything"),
    ];
    for screen in screens {
        let rig = held("codex", "startup");
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let lines: Vec<&str> = screen.iter().map(String::as_str).collect();
        show(&rig, "peek.json", "blocked", &lines);
        asks(&rig, &p);
        assert!(presses(&rig).is_empty(), "{screen:#?}");
    }
}

#[test]
fn the_menu_is_pressed_only_for_a_codex_agent_held_at_startup() {
    for (backend, blocked) in [("claude", "startup"), ("codex", "approval-1")] {
        let rig = held(backend, blocked);
        let p = rig.project(LOCAL, "chef", "/work/chef");
        show(&rig, "peek.json", "blocked", MENU);
        assert_eq!(asks(&rig, &p).len(), 1);
        assert!(presses(&rig).is_empty(), "{backend} {blocked}");
    }
}

#[test]
fn a_menu_gone_by_the_second_look_is_not_pressed() {
    let rig = held("codex", "startup");
    let p = rig.project(LOCAL, "chef", "/work/chef");
    show(&rig, "peek.json", "blocked", MENU);
    show(&rig, "next.json", "blocked", SIGN_IN);
    let d = sh_quote(rig.dir.path().to_str().unwrap());
    rig.kitchen_cases(&format!(
        "  peek) cat {d}/peek.json; cp {d}/next.json {d}/peek.json; exit 0 ;;"
    ));
    asks(&rig, &p);
    assert!(presses(&rig).is_empty());
}

#[test]
fn nothing_is_pressed_while_everything_is_stopped() {
    let rig = held("codex", "startup");
    let p = rig.project(LOCAL, "chef", "/work/chef");
    show(&rig, "peek.json", "blocked", MENU);
    // Stop lands while kitchen is being asked about the agent, the last read before the key.
    let stop = rig.bridge.store().dir().join(crate::stop::FILE);
    let stop_file = sh_quote(stop.to_str().unwrap());
    rig.kitchen_cases(&format!("  status) echo '{{}}' > {stop_file}; exit 99 ;;"));
    assert_eq!(asks(&rig, &p).len(), 1);
    assert!(stop.exists() && presses(&rig).is_empty());
    // It wasn't tried, so it is skipped after Resume.
    fs::remove_file(&stop).unwrap();
    rig.kitchen_cases("  none) ;;");
    asks(&rig, &p);
    assert_eq!(presses(&rig).len(), 1);
}
