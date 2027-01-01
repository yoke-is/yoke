use super::*;
use crate::bridge::tests::Rig;
use crate::key_asks::{settle, time, Ask};
use crate::session_inbox::tests::inbox;
use crate::site_deploy::{log_by, Named, Outcome, Who};
use crate::store::LOCAL;

/// Made up, and nowhere else.
const KEY: &str = "zqxv9Kd2LmR7wTb4";
const LONG_NAME: &str = "Review_Bot_For_The_Web_App_Team_2";

struct Desk {
    rig: Rig,
    p: Project,
    t: Threads,
}

/// A Worker project led by AD, with two agents and the session Dragon.
fn desk() -> Desk {
    let agent = |name| format!(r#"{{"name":"{name}","role":"eng","state":"idle","active":null}}"#);
    let (fern, long) = (agent("Fern"), agent(LONG_NAME));
    let rig = Rig::with_status(&format!(
        r#"{{"kitchen_id":"i1","agents":[{fern},{long}]}}"#
    ));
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
        let why = why.strip_prefix("The owner wasn't asked for a key: ");
        Some(why.unwrap().trim_end().to_string())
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
        };
        let ask = key_asks::add(store, new, at).unwrap();
        if state != State::Open {
            assert!(settle(store, &ask.id, State::Open, state, at).unwrap());
        }
        ask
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

    /// The project's product Admin goes up, or is taken down.
    fn admin(&self, up: bool) {
        let product = Named {
            name: "Admin".into(),
            folder: "admin".into(),
        };
        let (action, outcome, product) = if up {
            let url = "https://admin.example".into();
            let skipped = vec![];
            let up = Outcome::Deployed { url, skipped };
            ("deploy", up, Some(product))
        } else {
            ("take_down", Outcome::TakenDown, None)
        };
        let who = Who {
            product,
            ..Who::default()
        };
        let id = format!("{}.ad", self.p.id);
        log_by(self.rig.bridge.store(), &id, action, &outcome, 1, &who);
    }
}

fn request_of(more: serde_json::Value) -> String {
    let mut asked = serde_json::json!({"from": "Fern", "key": "STRIPE_KEY", "service": "Stripe", "why": "It expired"});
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
    for (i, from) in ["AD", LONG_NAME, "Dragon"].into_iter().enumerate() {
        let more = serde_json::json!({"from": from, "key": format!("K{i}")});
        assert_eq!(d.refused(&format!("{i}.md"), more), None);
    }
    let from: Vec<_> = d.kept().into_iter().map(|a| a.from).collect();
    assert_eq!(from, ["AD", LONG_NAME, "Dragon"]);
    assert!(d.t.load(&d.p.id).unwrap().is_empty());
    assert!(d.tickets().is_empty());
}

#[test]
fn each_refusal_says_why_in_fixed_words() {
    use serde_json::json;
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
        settle(
            d.rig.bridge.store(),
            &ask.id,
            State::Open,
            State::Sent,
            time(),
        )
        .unwrap();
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
    use serde_json::json;
    let d = desk();
    let unreadable = format!("The owner wasn't asked for a key: {UNREADABLE}.\n");
    let value = request_of(json!({ "value": KEY }));
    let (marker, body) = value.split_once('\n').unwrap();
    let mut files = vec![
        value.clone(),
        format!("\n \u{FEFF}{value}"),
        format!("<!--yoke:KEY-->{body}"),
        format!("{marker}\n{KEY}"),
        format!("{marker}\n{}, {KEY}", body.trim_end_matches('}')),
    ];
    for (i, text) in files.iter().enumerate() {
        let why = d.post(&format!("v{i}.md"), text);
        assert_eq!(why.as_deref(), Some(unreadable.as_str()), "{text:?}");
    }
    // In a field that has other rules, too.
    for field in ["from", "app"] {
        let text = request_of(json!({ field: KEY }));
        assert!(d.post(&format!("{field}.md"), &text).is_some());
        files.push(text);
    }
    assert!(UNREADABLE.contains("takes nothing else") && !UNREADABLE.contains(KEY));
    // Only the files the agent wrote hold it: not the chat, the log, an inbox or a call.
    let mut found = holding(d.rig.dir.path(), KEY);
    found.sort();
    assert_eq!(found.len(), files.len(), "{found:?}");
    let sent = d.outbox().join("sent");
    let own = |f: &PathBuf| f.parent() == Some(&sent) && f.extension().unwrap() == "md";
    assert!(found.iter().all(own), "{found:?}");
    assert!(d.t.load(&d.p.id).unwrap().is_empty());
    assert!(d.kept().is_empty() && d.tickets().is_empty());
}

#[test]
fn a_reason_with_part_of_a_saved_key_is_answered_like_any_other() {
    let d = desk();
    let store = d.rig.bridge.store();
    crate::worker_keys::set(store, &d.p.id, "OTHER", KEY, None).unwrap();
    for (key, why) in [("A", &KEY[..8]), ("B", "abcdefgh")] {
        let more = serde_json::json!({"key": key, "why": why});
        assert_eq!(d.refused(&format!("{key}.md"), more), None);
    }
    let why: Vec<_> = d.kept().into_iter().map(|a| a.why).collect();
    assert_eq!(why, [&KEY[..8], "abcdefgh"]);
}

#[test]
fn each_answer_has_its_own_ticket_and_a_silent_end_has_none() {
    let d = desk();
    d.admin(true);
    let now = time();
    let week = 7 * 24 * 60 * 60;
    d.ask("EXPIRED", None, now - week, State::Saved);
    d.ask("OPEN", None, now, State::Open);
    d.ask("STRIPE_KEY", Some("Admin"), now, State::Saved);
    d.ask("B", None, now, State::Sent);
    d.ask_by("AD", "C", None, now, State::Declined);
    d.ask_by(LONG_NAME, "D", None, now, State::Removed);
    d.ask_by("Mary", "GONE", None, now, State::Saved);
    d.read(true);
    let expected = [
        said("Fern", "Yoke, not a person, asks: note that the owner saved STRIPE_KEY for Admin. The running app doesn't have it yet. It goes with the next deploy, which the owner starts in the Ship tab."),
        said("Fern", "Yoke, not a person, asks: check P now. A deploy just sent it the B saved in Yoke. Yoke can't tell whether the key works."),
        said("sous", "Yoke, not a person, asks: don't ask for C for P again for 24 hours. The owner chose Not now."),
        said(LONG_NAME, "Yoke, not a person, asks: note that the owner removed D for P in Yoke. The running app may still have it until the next deploy."),
    ];
    assert_eq!(d.tickets(), expected);
    // A product taken down before its answer went out ended the ask.
    d.ask("E", Some("Admin"), now, State::Saved);
    d.admin(false);
    d.read(true);
    assert_eq!(d.tickets().len(), 4);
}

#[test]
fn an_answer_goes_once_unless_it_surely_didnt_go() {
    let d = desk();
    let fails = |file: &str, error: &str| fs::write(d.rig.dir.path().join(file), error).unwrap();
    let works = |file: &str| fs::remove_file(d.rig.dir.path().join(file)).unwrap();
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
    fs::write(d.rig.dir.path().join("ticket-fails"), "no answer").unwrap();
    d.read(true);
    assert_eq!(d.tickets().len(), 4);
    fs::remove_file(d.rig.dir.path().join("ticket-fails")).unwrap();
    d.read(true);
    assert_eq!(d.tickets().len(), 4, "it may have gone");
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
    let bad = request_of(serde_json::json!({"from": "Dragon", "value": KEY}));
    fs::write(d.outbox().join("bad.md"), bad).unwrap();
    let good = request_of(serde_json::json!({}));
    fs::write(d.outbox().join("good.md"), good).unwrap();
    d.read(false);
    let sent = |file: &str| d.outbox().join("sent").join(file).exists();
    assert!(!sent("bad.md") && !sent("good.md"));
    assert_eq!((d.kept().len(), d.tickets().len()), (1, 0));
    assert!(inbox(&d.rig, &d.p, "Dragon").is_empty());
    d.read(true);
    assert!(sent("bad.md") && sent("good.md") && sent("bad.md.why"));
    assert_eq!((d.kept().len(), d.tickets().len()), (2, 1));
    assert_eq!(inbox(&d.rig, &d.p, "Dragon").len(), 1);
}

#[test]
fn only_the_newest_answer_goes_out() {
    let d = desk();
    let store = d.rig.bridge.store();
    let move_on =
        |ask: &Ask, to| assert!(settle(store, &ask.id, State::Saved, to, time()).unwrap());
    let ask = d.ask("A", None, time(), State::Saved);
    d.read(false);
    move_on(&ask, State::Sent);
    d.read(true);
    assert_eq!(d.tickets().len(), 1);
    assert!(d.tickets()[0].1.contains("check P now"));
    // One that was told of a save hears what came after it too.
    let ask = d.ask("B", None, time(), State::Saved);
    d.read(true);
    move_on(&ask, State::Removed);
    d.read(true);
    let words: Vec<_> = d.tickets().into_iter().map(|(_, w)| w).collect();
    assert!(words[1].contains("saved B for P") && words[2].contains("removed B for P"));
    assert_eq!(words.len(), 3);
}

#[test]
fn a_session_hears_through_its_inbox() {
    let d = desk();
    let more = serde_json::json!({"from": "Dragon", "value": KEY});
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
    let why = format!("The owner wasn't asked for a key: {UNREADABLE}.");
    assert_eq!(left[1].1["text"], why);
    assert!(d.tickets().is_empty());
}
