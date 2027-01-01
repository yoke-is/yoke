use super::*;
use crate::bridge::tests::Rig;
use crate::key_asks::{settle, tests::admin, time, Ask};
use crate::session_inbox::tests::inbox;
use crate::store::LOCAL;
use serde_json::json;

/// Made up, and nowhere else.
const KEY: &str = "zqxv9Kd2LmR7wTb4";
/// Names the screens for keys would take for one.
const TITLED: &str = "Review_Bot_For_The_Web_App_Team_2";
const LONG: &str = "github-actions-workflow-maintainer";

struct Desk {
    rig: Rig,
    p: Project,
    t: Threads,
}

/// A Worker project led by AD, with three agents and the session Dragon.
fn desk() -> Desk {
    let agent = |name| format!(r#"{{"name":"{name}","role":"eng","state":"idle","active":null}}"#);
    let agents = ["Fern", TITLED, LONG].map(agent).join(",");
    let rig = Rig::with_status(&format!(r#"{{"kitchen_id":"i1","agents":[{agents}]}}"#));
    let folder = rig.dir.path().join("shop");
    fs::create_dir_all(folder.join("admin")).unwrap();
    for at in [&folder, &folder.join("admin")] {
        fs::write(at.join("wrangler.toml"), "main = \"a.js\"").unwrap();
    }
    let p = rig.project(LOCAL, "chef", folder.to_str().unwrap());
    let p = rig.bridge.store().set_chief(&p.id, "AD").unwrap();
    crate::session_members::connect(&rig.bridge, &p, "Dragon", "Ana").unwrap();
    let t = Threads::new(rig.bridge.store().dir());
    Desk { rig, p, t }
}

impl Desk {
    fn outbox(&self) -> PathBuf {
        let yoke = self.rig.dir.path().join(".yoke");
        yoke.join("outbox").join(&self.p.id)
    }

    fn read(&self, deliver: bool) {
        let _ = (self.t).outbox_with_delivery(&self.rig.bridge, &self.p.id, deliver);
    }

    /// Writes `text` to the outbox and has it read: what its sender finds beside it.
    fn post(&self, file: &str, text: &str) -> Option<String> {
        fs::create_dir_all(self.outbox()).unwrap();
        fs::write(self.outbox().join(file), text).unwrap();
        self.read(true);
        assert!(self.outbox().join("sent").join(file).exists(), "{file}");
        fs::read_to_string(self.outbox().join(format!("sent/{file}.why"))).ok()
    }

    /// The refusal of a request with `more` over the usual fields, without the words all share.
    fn refused(&self, file: &str, more: serde_json::Value) -> Option<String> {
        let why = self.post(file, &request_of(more))?;
        let why = why.strip_prefix("Nobody saw this post, and the owner wasn't asked for a key: ");
        let why = why.unwrap().strip_suffix(&format!(" {NEVER}.\n"));
        Some(why.unwrap().to_string())
    }

    /// Fern's ask for `key`, kept at `at` and brought into `state`.
    fn ask(&self, key: &str, app: Option<&str>, at: u64, state: State) -> Ask {
        self.ask_by("Fern", key, app, at, state)
    }

    fn ask_by(&self, from: &str, key: &str, app: Option<&str>, at: u64, state: State) -> Ask {
        let store = self.rig.bridge.store();
        let new = New {
            project: self.p.id.clone(),
            from: from.into(),
            key: key.into(),
            app: app.map(Into::into),
            service: "Stripe".into(),
            why: "It expired".into(),
            file: Some("kept.md".into()),
        };
        let ask = key_asks::add(store, new, at).unwrap();
        if state != State::Open {
            assert!(settle(store, &ask.id, State::Open, state, at).unwrap());
        }
        ask
    }

    fn settle(&self, ask: &Ask, from: State, to: State) {
        assert!(settle(self.rig.bridge.store(), &ask.id, from, to, time()).unwrap());
    }

    fn kept(&self) -> Vec<Ask> {
        key_asks::current(self.rig.bridge.store(), &self.p.id, time()).unwrap()
    }

    /// Each ticket so far: who it was for, and Yoke's words in it.
    fn tickets(&self) -> Vec<(String, String)> {
        let calls = self.rig.calls().into_iter().filter(|c| c[0] == "ticket");
        calls
            .map(|c| {
                let [.., to, body] = &c[..] else {
                    panic!("{c:?}")
                };
                let ahead = format!("\n\n{}", crate::waiting::ahead(&self.p.id, to));
                let words = body.strip_suffix(&ahead).unwrap();
                (to.clone(), words.to_string())
            })
            .collect()
    }
}

fn request_of(more: serde_json::Value) -> String {
    let mut asked =
        json!({"from": "Fern", "key": "STRIPE_KEY", "service": "Stripe", "why": "It expired"});
    for (k, v) in more.as_object().unwrap() {
        asked[k] = v.clone();
    }
    format!("<!-- yoke:key -->\n{asked}")
}

fn said(to: &str, words: &str) -> (String, String) {
    (to.into(), words.into())
}

/// Every file under `dir` that holds `text`.
fn holding(dir: &Path, text: &str) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for entry in fs::read_dir(dir).unwrap().map(|e| e.unwrap().path()) {
        if entry.is_dir() {
            found.extend(holding(&entry, text));
        } else if String::from_utf8_lossy(&fs::read(&entry).unwrap_or_default()).contains(text) {
            found.push(entry);
        }
    }
    found
}

#[test]
fn a_request_is_kept_for_a_member_under_its_own_name_and_says_nothing_in_the_chat() {
    let d = desk();
    for (i, from) in [TITLED, LONG, "Dragon"].into_iter().enumerate() {
        let more = json!({"from": from, "key": format!("K{i}")});
        assert_eq!(d.refused(&format!("{i}.md"), more), None);
    }
    let from: Vec<_> = d.kept().into_iter().map(|a| a.from).collect();
    assert_eq!(from, [TITLED, LONG, "Dragon"]);
    assert!(d.t.load(&d.p.id).unwrap().is_empty());
    assert!(d.tickets().is_empty());
}

#[test]
fn each_refusal_says_why_in_fixed_words() {
    let d = desk();
    let no = |file: &str, more| d.refused(file, more).unwrap();
    for (i, from) in ["Yoke", "The owner", "fern", "Mary", "", "Fern\u{200B}"]
        .into_iter()
        .enumerate()
    {
        let why = no(&format!("from{i}.md"), json!({ "from": from }));
        assert_eq!(why, "\"from\" must be the name of an agent of this project, or of a session connected to it.");
    }
    let form = "\"key\" must be a name code can read (letters, digits and _, at most 64) and never a key itself, \"service\" at most 40 characters and \"why\" at most 200. A long name that looks like a key is refused too: use a shorter one, in capitals.";
    assert_eq!(no("form.md", json!({"key": "MY-KEY"})), form);
    assert_eq!(no("long.md", json!({"why": "w".repeat(201)})), form);
    assert_eq!(no("app.md", json!({"app": "Admin"})), "no app of this project that is up has the name in \"app\". Leave \"app\" out for the project's own.");
    assert!(d.kept().is_empty());
    d.ask("STRIPE_KEY", None, time(), State::Open);
    assert_eq!(no("again.md", json!({})), "that key was already asked for, for that app, and that request hasn't ended yet. Whoever it is from hears when it is answered.");
    d.ask("DECLINED", None, time(), State::Declined);
    assert_eq!(
        no("notnow.md", json!({"key": "DECLINED"})),
        "the owner chose Not now for that key. Ask again in 24 hours."
    );
    d.ask("B", None, time(), State::Open);
    d.ask("C", None, time(), State::Open);
    assert_eq!(no("open.md", json!({"key": "D"})), "three requests of this project already wait for the owner, the most at once. Ask again once one is answered.");
    for ask in d.kept() {
        d.settle(&ask, State::Open, State::Sent);
    }
    for i in 0..6 {
        d.ask(&format!("K{i}"), None, time(), State::Sent);
    }
    assert_eq!(
        no("today.md", json!({"key": "D"})),
        "this project made ten requests in 24 hours, the most it can. Ask again in 24 hours."
    );
    let soon = refusal(&Refused::NotNow(1_001), 1_000).unwrap();
    assert!(soon.ends_with("Ask again in an hour"), "{soon}");

    let d = desk();
    fs::write(d.rig.dir.path().join("shop/wrangler.toml"), "name = \"a\"").unwrap();
    assert_eq!(
        d.refused("static.md", json!({})).unwrap(),
        "this app's config names no Worker (\"main\"), and a static site can't use a key."
    );
    let away = refusal(&Refused::NotHere, 0).unwrap();
    assert_eq!(
        away,
        "this project isn't on the owner's Mac, where its keys are kept"
    );
}

#[test]
fn a_request_with_a_value_in_it_is_refused_and_quoted_nowhere() {
    let d = desk();
    let unreadable = format!(
        "Nobody saw this post, and the owner wasn't asked for a key: {UNREADABLE}. {NEVER}.\n"
    );
    let value = request_of(json!({ "value": KEY }));
    fs::create_dir_all(d.outbox()).unwrap();
    fs::write(d.outbox().join("v0.md"), &value).unwrap();
    assert_eq!(holding(d.rig.dir.path(), KEY).len(), 1, "the search works");
    let (marker, body) = value.split_once('\n').unwrap();
    let mut files = vec![
        value.clone(),
        format!("\n \u{FEFF}{value}"),
        format!("<!--yoke:KEY-->{body}"),
        format!("{marker}\n{KEY}"),
        format!("{marker}\n{}, {KEY}", body.trim_end_matches('}')),
        format!("yoke:key\n{KEY}"),
        format!("Yoke key, please:\n{body}"),
    ];
    // Markers that aren't it, and what can come ahead of one.
    let near = "yoke:key STRIPE_KEY|yoke:keys|yoke:key:|yoke: key|yoke:key-request|yoke:api_key|yoke-key|yo\u{200B}ke:key";
    files.extend(near.split('|').map(|near| value.replace("yoke:key", near)));
    let ahead = "```|Here it is:|<!-- yoke:quiet -->|<!-- yoke:channel keys -->";
    files.extend(ahead.split('|').map(|ahead| format!("{ahead}\n{value}")));
    // However the marker is spelled: what is under it has a request's shape.
    let odd =
        "yoke:ask key|yoke:ask.key|yoke:stripe/key|yoke:ky|yok:key|y\u{43e}ke:key|yoke:secret|key";
    let yaml = format!("key: STRIPE_KEY\nservice: Stripe\nvalue: {KEY}");
    let quoted = format!("{{'key': 'STRIPE_KEY', 'why': '{KEY}'}}");
    let pair = format!("{{\"key\": \"STRIPE_KEY\", \"value\": \"{KEY}\"}}");
    let fenced = format!("```\n{KEY}\n```");
    let bodies = [
        body,
        &yaml,
        &quoted,
        &pair,
        &fenced,
        KEY,
        &format!("STRIPE_KEY={KEY}"),
    ];
    for odd in odd.split('|') {
        for body in bodies {
            files.push(format!("<!-- {odd} -->\n{body}"));
            files.push(format!("Use this {odd}\n{body}"));
        }
    }
    files.push(format!("The credential:\n{KEY}"));
    files.extend([KEY.into(), format!("Set this:\nSTRIPE_TOKEN={KEY}")]);
    files.push("<!-- yoke:ky -->\n{\"key\": \"A\", \"value\": \"short\"}".into());
    // With its sender's name above it, as Yoke puts it, each is refused too.
    for text in &files[1..] {
        let signed = channel_post::signed(Some("Fern"), text);
        assert!(request(&signed, Some("Fern")).is_some(), "{signed:?}");
    }
    for (i, text) in files.iter().enumerate() {
        let why = d.post(&format!("v{i}.md"), text);
        assert_eq!(why.as_deref(), Some(unreadable.as_str()), "{text:?}");
    }
    // In a field that has other rules, too. As a key's name, only one that can't be a name is refused.
    let prefixed = format!("sk_live_{KEY}{KEY}");
    for (field, key) in [("from", KEY), ("app", KEY), ("key", &prefixed)] {
        let text = request_of(json!({ field: key }));
        let why = d.post(&format!("{field}.md"), &text).unwrap();
        assert!(why.ends_with(&format!(". {NEVER}.\n")), "{why}");
    }
    // Nothing holds it any more: not the chat, the log, an inbox, a call or the agent's own file.
    let found = holding(d.rig.dir.path(), KEY);
    assert!(found.is_empty(), "{found:?}");
    assert!(d.t.load(&d.p.id).unwrap().is_empty());
    assert!(d.kept().is_empty() && d.tickets().is_empty());
}

#[test]
fn a_post_that_only_mentions_keys_is_no_request() {
    for post in [
        "<!-- yoke:quiet -->\nThe Yoke keyboard shortcut works: {\"keys\": 1}",
        "<!-- yoke:channel yoke-keys -->\nDone. A request starts with `yoke:key`.",
        "See <Yoke keyboard shortcuts>",
        "```\n<yoke-keyboard>\n```\nyoke:monkey is a joke",
        "Yoke keyboard shortcuts are in the JSON: {\"key\": \"cmd+k\"}",
        "The key: fix the test first.\nWhy: it blocks the rest.",
        "<!-- yoke:attention -->\nUnderstood.",
        "Merged:\nhttps://github.com/yoke-is/yoke/pull/3892",
        "Merged:\nyoke-is/yoke#3892",
        "![After](data:image/png;base64,iVBORw0KGgoAAQIDBAUGBwgJCgsMDQ4PEBESExQVFhc=)",
        "<!-- yoke:channel yoke-keys -->\nIt went in as\n9fceb02d0ae598e95dc970b74767f19372d61af8",
        "Rename it:\n{\"key\": \"save\", \"value\": \"Save changes\"}",
    ] {
        assert_eq!(request(post, None), None, "{post}");
    }
}

/// Posts agents send every day. Some look like a key's file: an id, a picture or a file's name below
/// a line of words, settings with `key` and `value`, and sentences without spaces.
const EVERYDAY: [&str; 24] = [
    "Merged #4021 to main as 9fceb02d0a. Tests pass.",
    "Pushed the fix for the login loop.\n\nHead: 9fceb02d0ae598e95dc970b74767f19372d61af8",
    "The fix is pushed, ready for review at\n`9fceb02d0ae598e95dc970b74767f19372d61af8`",
    "Ready to merge at:\n```\n9fceb02d0ae598e95dc970b74767f19372d61af8\n```",
    "The preview is up:\nhttps://shop--acme.example/pull/4021",
    "The deploy is stuck. Its id is\n3f2b8c1e-5d47-4a90-9c36-7be1f0a2d584",
    "Deploy 3f2b8c1e-5d47-4a90-9c36-7be1f0a2d584 failed twice with a 502, so I rolled it back. Should I try again tonight?",
    "The flaky test is here:\n`src-tauri/src/chat/key_ask/tests.rs:203`",
    "To check it yourself, run:\n```sh\nnpm run test:affected -- --ui\n```",
    "The theme setting was saved twice. The fix:\n```ts\nawait db.settings.upsert({ key: 'theme', value: 'dark' });\n```\nTests pass.",
    "Three commits went in:\n- 9fceb02d0a Fix login\n- 1b7e44c210 Add a test\n- c03d9a7f55 Update the docs",
    "Which should I build first?\nA. Export to CSV\nB. Dark mode\nI'd start with A: two people asked for it.",
    "The new settings page:\n![After](data:image/png;base64,iVBORw0KGgoAAQIDBAUGBwgJCgsMDQ4PEBESExQVFhc=)",
    "The new settings page:\n![Actual after](data:image/png;base64,iVBORw0KGgoAAQIDBAUGBwgJCgsMDQ4PEBESExQVFhc=)",
    "I pushed my work to\n`alpha-1/settings-page`",
    "Opened [#4021](https://github.com/acme/shop/pull/4021) for the login loop. It's small: 12 lines.",
    "`poll_outbox` read the file twice. Now:\n```rust\nfor post in bridge.poll_outbox(project)? {\n    files.push(post.file);\n}\n```",
    "The Worker needs STRIPE_KEY and WEBHOOK_SECRET. Both are in wrangler.toml under secrets.required.",
    "yoke-1rygg.20 is done and reviewed. Next I'm taking yoke-x2ea4.",
    "CI failed because the label is missing. This fixes it:\n```yaml\ntolerations:\n  - key: dedicated\n    value: builds\n    effect: NoSchedule\n```",
    "登录问题已经修复，12个测试全部通过，请审核。",
    "已完成：设置页面\n改动共3个文件，所有测试都通过了。",
    "ログインの不具合を修正し、テスト12件がすべて通りました。",
    "แก้ไขปัญหาการเข้าสู่ระบบแล้วผ่าน12การทดสอบ",
];

#[test]
fn everyday_posts_are_shown_plain_and_signed() {
    let d = desk();
    fs::create_dir_all(d.outbox()).unwrap();
    for (i, text) in EVERYDAY.iter().enumerate() {
        let signed = json!({"from": "Fern", "text": text, "channel": "General"});
        let signed = format!("{}\n{signed}", agent::MARKER);
        fs::write(d.outbox().join(format!("plain{i}.md")), text).unwrap();
        fs::write(d.outbox().join(format!("signed{i}.md")), signed).unwrap();
    }
    d.read(true);
    for (i, text) in EVERYDAY.iter().enumerate() {
        for file in [format!("plain{i}.md"), format!("signed{i}.md")] {
            let shown = d.outbox().join(format!("sent/{file}.msg"));
            assert!(shown.exists(), "{file}: {text}");
        }
    }
}

#[test]
fn a_kept_request_is_cleared_and_a_quit_before_that_never_refuses_it() {
    let d = desk();
    let ask = request_of(json!({ "why": format!("It is {KEY} now") }));
    assert_eq!(d.post("a.md", &ask), None);
    assert!(holding(&d.outbox(), KEY).is_empty());
    assert_eq!(
        holding(&d.outbox(), CLEARED),
        [d.outbox().join("sent/a.md")]
    );
    // Quit once it was kept, before the file was cleared, and then before it was moved. By the next
    // read the agent has gone and the owner has answered.
    for (i, left) in [&ask, CLEARED].into_iter().enumerate() {
        let d = desk();
        let kept = d.ask_by("Mary", "STRIPE_KEY", None, time(), State::Open);
        d.settle(&kept, State::Open, [State::Declined, State::Sent][i]);
        assert_eq!(d.post("kept.md", left), None, "{left}");
        assert!(holding(&d.outbox(), KEY).is_empty() && d.kept().is_empty());
        // The name is free again: the next file with it is a new request.
        assert_eq!(d.refused("kept.md", json!({"key": "OTHER"})), None);
        assert_eq!(d.kept().len(), 1);
    }
    // One that was refused keeps its one reason.
    fs::write(d.outbox().join("claimed/b.md.why"), "The first reason.").unwrap();
    assert_eq!(d.post("b.md", CLEARED).unwrap(), "The first reason.");
}

#[test]
fn a_session_hears_that_its_channel_post_was_shown_to_no_one() {
    let d = desk();
    let text = "Ask with <!-- yoke:key --> on the first line.";
    let post = json!({"from": "Dragon", "text": text, "channel": "General"});
    let why = d.post("p.md", &format!("{}\n{post}", agent::MARKER));
    let left = inbox(&d.rig, &d.p, "Dragon");
    assert_eq!(left.len(), 1, "{left:?}");
    let said = left[0].1["text"].as_str().unwrap();
    assert!(said.starts_with("Nobody saw this post, and the owner wasn't asked for a key: "));
    assert!(said.contains("If it was a chat post, write it again in a new file"));
    assert_eq!(why, Some(format!("{said}\n")));
    assert!(d.t.load(&d.p.id).unwrap().is_empty());
}

#[test]
fn a_reason_with_part_of_a_saved_key_is_answered_like_any_other() {
    let d = desk();
    let store = d.rig.bridge.store();
    crate::worker_keys::set(store, &d.p.id, "OTHER", KEY, None).unwrap();
    for (key, why) in [("A", &KEY[..8]), ("B", "abcdefgh")] {
        let more = json!({"key": key, "why": why});
        assert_eq!(d.refused(&format!("{key}.md"), more), None);
    }
    let why: Vec<_> = d.kept().into_iter().map(|a| a.why).collect();
    assert_eq!(why, [&KEY[..8], "abcdefgh"]);
}

#[test]
fn each_answer_has_its_own_ticket_and_a_silent_end_has_none() {
    let d = desk();
    let admin = |action| admin(d.rig.bridge.store(), &format!("{}.ad", d.p.id), action, 1);
    admin("deploy");
    let now = time();
    d.ask("OPEN", None, now, State::Open);
    d.ask("STRIPE_KEY", Some("Admin"), now, State::Saved);
    d.ask("B", None, now, State::Sent);
    d.ask_by("AD", "C", None, now, State::Declined);
    d.ask_by(TITLED, "D", None, now, State::Removed);
    d.ask_by("Mary", "GONE", None, now, State::Saved);
    d.read(true);
    let expected = [
        said("Fern", "Yoke, not a person, asks: note that the owner saved STRIPE_KEY for Admin. The running app doesn't have it yet. It goes with the next deploy, which the owner starts in the Ship tab."),
        said("Fern", "Yoke, not a person, asks: check P now. A deploy just sent it the B saved in Yoke. Yoke can't tell whether the key works."),
        said("sous", "Yoke, not a person, asks: don't ask for C for P again for 24 hours. The owner chose Not now."),
        said(TITLED, "Yoke, not a person, asks: note that the owner removed D for P in Yoke. The running app may still have it until the next deploy."),
    ];
    assert_eq!(d.tickets(), expected);
    // Taken down before its answer went out, though up again since; and a week old.
    d.ask("E", Some("Admin"), now, State::Saved);
    admin("take_down");
    admin("deploy");
    d.ask("F", None, now - 7 * 24 * 60 * 60, State::Saved);
    d.read(true);
    assert_eq!(d.tickets().len(), 4);
}

#[test]
fn an_answer_goes_once_unless_it_surely_didnt_go() {
    let d = desk();
    let dir = d.rig.dir.path().to_path_buf();
    let fails = |file: &str, error: &str| fs::write(dir.join(file), error).unwrap();
    let works = |file: &str| fs::remove_file(dir.join(file)).unwrap();
    d.ask("A", None, time(), State::Saved);
    fails("ticket-refused", "ERR_KITCHEN unknown cook Fern");
    d.read(true);
    d.read(true);
    assert_eq!(d.tickets().len(), 2, "tried again");
    works("ticket-refused");
    d.read(true);
    assert_eq!(d.tickets().len(), 3);
    // Yoke quit and opened again.
    let d = Desk {
        t: Threads::new(d.rig.bridge.store().dir()),
        ..d
    };
    d.read(true);
    assert_eq!(d.tickets().len(), 3);
    d.ask("B", None, time(), State::Saved);
    fails("ticket-fails", "no answer");
    d.read(true);
    assert_eq!(d.tickets().len(), 4);
    works("ticket-fails");
    d.read(true);
    assert_eq!(d.tickets().len(), 4, "it may have gone");
    // The swarm shut just before the ticket went.
    d.ask("C", None, time(), State::Saved);
    let shut = "supervisor unavailable: kitchen chef is not open; run kitchen open";
    fails("ticket-fails", shut);
    d.read(true);
    works("ticket-fails");
    d.read(true);
    d.read(true);
    assert_eq!(d.tickets().len(), 6, "refused, then told once");
    // The swarm is open, and the agent isn't running.
    d.ask_by("AD", "D", None, time(), State::Saved);
    fails("ticket-fails", "The sous isn't running. Start it first.");
    d.read(true);
    works("ticket-fails");
    d.read(true);
    d.read(true);
    assert_eq!(d.tickets().len(), 8);
}

#[test]
fn an_answer_is_recorded_as_told_before_it_goes() {
    let d = desk();
    d.ask("A", None, time(), State::Saved);
    let file = d.rig.bridge.store().dir().join("key-asks.json");
    let seen = d.rig.dir.path().join("seen.json");
    let copy = format!("cp '{}' '{}'; exit 99", file.display(), seen.display());
    d.rig.kitchen_cases(&format!("  ticket) {copy} ;;"));
    d.read(true);
    let seen: serde_json::Value = serde_json::from_slice(&fs::read(seen).unwrap()).unwrap();
    assert_eq!(seen[0]["told"], "saved");
}

#[test]
fn requests_and_answers_wait_for_resume() {
    let d = desk();
    d.ask("A", None, time(), State::Saved);
    fs::create_dir_all(d.outbox()).unwrap();
    let bad = request_of(json!({"from": "Dragon", "value": KEY}));
    fs::write(d.outbox().join("bad.md"), bad).unwrap();
    let good = request_of(json!({}));
    fs::write(d.outbox().join("good.md"), &good).unwrap();
    let near = good.replace("yoke:key", "yoke:keys");
    fs::write(d.outbox().join("near.md"), near).unwrap();
    d.read(false);
    let sent = |file: &str| d.outbox().join("sent").join(file).exists();
    assert!(!sent("bad.md") && !sent("good.md") && !sent("near.md"));
    assert_eq!((d.kept().len(), d.tickets().len()), (1, 0));
    assert!(inbox(&d.rig, &d.p, "Dragon").is_empty());
    d.read(true);
    assert!(sent("bad.md") && sent("good.md") && sent("bad.md.why") && sent("near.md.why"));
    assert_eq!((d.kept().len(), d.tickets().len()), (2, 1));
    assert_eq!(inbox(&d.rig, &d.p, "Dragon").len(), 1);
}

#[test]
fn a_leads_answer_waits_until_its_swarm_has_reopened() {
    let d = desk();
    let shut = d.rig.dir.path().join("shut");
    fs::write(
        &shut,
        "supervisor unavailable: kitchen chef is not open; run kitchen open",
    )
    .unwrap();
    let refuses = format!(
        "[ ! -e '{0}' ] || {{ cat '{0}' >&2; exit 1; }}",
        shut.display()
    );
    d.rig
        .kitchen_cases(&format!("  status|ticket) {refuses}; exit 99 ;;"));
    d.ask_by("AD", "A", None, time(), State::Saved);
    d.ask_by("AD", "C", None, time(), State::Saved);
    d.ask_by("Dragon", "B", None, time(), State::Saved);
    let looks = || d.rig.calls().iter().filter(|c| c[0] == "status").count();
    let before = looks();
    key_ask::tell(&d.rig.bridge, &d.p, &|| false).unwrap();
    assert_eq!(looks(), before, "not asked while stopped");
    let _ = key_ask::tell(&d.rig.bridge, &d.p, &|| true);
    assert_eq!(looks(), before + 1, "asked once for both");
    // Resume lets answers go before the swarm is back.
    let reopens = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while std::time::Instant::now() < reopens {
        d.read(true);
    }
    assert!(d.tickets().is_empty());
    assert_eq!(
        inbox(&d.rig, &d.p, "Dragon").len(),
        1,
        "a session needs no swarm"
    );
    fs::remove_file(&shut).unwrap();
    d.read(true);
    d.read(true);
    assert_eq!(d.tickets().len(), 2);
}

#[test]
fn only_the_newest_answer_goes_out() {
    let d = desk();
    let ask = d.ask("A", None, time(), State::Saved);
    d.read(false);
    d.settle(&ask, State::Saved, State::Sent);
    d.read(true);
    assert_eq!(d.tickets().len(), 1);
    assert!(d.tickets()[0].1.contains("check P now"));
    // One that was told of a save hears what came after it too.
    let ask = d.ask("B", None, time(), State::Saved);
    d.read(true);
    d.settle(&ask, State::Saved, State::Removed);
    d.read(true);
    let words: Vec<_> = d.tickets().into_iter().map(|(_, w)| w).collect();
    assert!(words[1].contains("saved B for P") && words[2].contains("removed B for P"));
    assert_eq!(words.len(), 3);
}

#[test]
fn a_session_hears_through_its_inbox() {
    let d = desk();
    let more = json!({"from": "Dragon", "value": KEY});
    assert_eq!(d.refused("bad.md", more).unwrap(), format!("{UNREADABLE}."));
    let ask = d.ask_by("Dragon", "A", None, time(), State::Declined);
    d.read(true);
    d.read(true);
    let left = inbox(&d.rig, &d.p, "Dragon");
    assert_eq!(left.len(), 2, "{left:?}");
    assert_eq!(left[0].0, format!("{}Declined.json", ask.id));
    assert_eq!(left[0].1["type"], "key_answer");
    assert_eq!(left[0].1["text"], "Yoke, not a person, asks: don't ask for A for P again for 24 hours. The owner chose Not now.");
    assert_eq!(left[1].1["type"], "refused");
    let why = format!(
        "Nobody saw this post, and the owner wasn't asked for a key: {UNREADABLE}. {NEVER}."
    );
    assert_eq!(left[1].1["text"], why);
    let near = request_of(json!({"from": "Dragon"})).replace("yoke:key", "yoke:keys");
    d.post("near.md", &near);
    assert_eq!(inbox(&d.rig, &d.p, "Dragon").len(), 3);
    assert!(d.tickets().is_empty());
}
