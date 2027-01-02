use super::*;
use crate::bridge::tests::Rig;
use crate::store::LOCAL;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

const URL: &str = "https://yoke.is/s/0123456789abcdef0123456789abcdef/abc#k=SECRETSECRETSECRET";

/// Stands in for the app: records what it is asked to make.
#[derive(Default)]
struct Fake {
    asks: Mutex<Vec<LinkAsk>>,
    answer: Mutex<Option<LinkRefusal>>,
    /// Whether Stop is pressed while the next item is looked up, and whether it has been.
    stop_at_find: AtomicBool,
    stopped: AtomicBool,
}

impl Links for Fake {
    fn find(&self, _: &str, kind: Kind, named: &str) -> std::result::Result<Target, String> {
        if self.stop_at_find.swap(false, SeqCst) {
            self.stopped.store(true, SeqCst);
        }
        match (kind, named) {
            (Kind::Task, "task-1") => Ok(Target {
                kind,
                id: "yoke-1".into(),
            }),
            (Kind::Epic, "epic-2") => Ok(Target {
                kind,
                id: "yoke-2".into(),
            }),
            _ => Err(format!("there is no {named:?} in this project")),
        }
    }
    fn make(&self, ask: &LinkAsk) -> std::result::Result<LinkMade, LinkRefusal> {
        self.asks.lock().unwrap().push(ask.clone());
        match self.answer.lock().unwrap().clone() {
            Some(no) => Err(no),
            None => Ok(LinkMade {
                url: URL.into(),
                existing: false,
                owner_only: false,
            }),
        }
    }
}

struct Desk {
    rig: Rig,
    p: Project,
    t: Threads,
    links: Arc<Fake>,
}

fn sent(id: &str, at: u64, text: &str, author: Author) -> Event {
    Event::Sent {
        id: id.into(),
        at,
        text: text.into(),
        to: "P".into(),
        label: "AD".into(),
        cook: None,
        context: None,
        author,
        ticket: None,
        group_id: None,
        unwatched: false,
    }
}

fn posted(id: &str, text: &str) -> Event {
    Event::Posted {
        id: id.into(),
        at: now_ms(),
        file: format!("{id}.md"),
        text: text.into(),
        by_concierge: true,
        answers: None,
    }
}

fn pat() -> Author {
    Author {
        name: "Pat".into(),
        ..Author::default()
    }
}

/// A project led by AD whose chat holds what a request can cite and name.
fn desk() -> Desk {
    let rig = Rig::new();
    let p = rig.project(LOCAL, "ad", "/work/chef");
    let p = rig.bridge.store().set_chief(&p.id, "AD").unwrap();
    let t = Threads::new(rig.bridge.store().dir());
    let links = Arc::new(Fake::default());
    t.make_links_with(Arc::clone(&links) as Arc<dyn Links>);
    let now = now_ms();
    let guest = Author::guest("g1", "Sam");
    t.append(
        &p.id,
        &[
            sent("ask", now, "Send me a secret link to that post", pat()),
            sent("wide", now, "I need a link anyone can open", pat()),
            sent(
                "bare",
                now,
                "Make a public share link, with Hide sensitive data off",
                pat(),
            ),
            sent(
                "narrow",
                now,
                "A link please, but don't make it public",
                pat(),
            ),
            sent(
                "quote",
                now,
                "> a link anyone can open?\nSend me the link",
                pat(),
            ),
            sent(
                "code",
                now,
                "    Make the link public\n    Turn off Hide sensitive data\n\nis the test's text",
                pat(),
            ),
            sent(
                "old",
                now - 25 * 60 * 60 * 1000,
                "A secret link please",
                pat(),
            ),
            sent("dropped", now, "A secret link please", pat()),
            Event::Cancelled {
                id: "dropped".into(),
                at: now,
                deleted: false,
            },
            sent("guest", now, "Make me a link anyone can open", guest),
            sent(
                "setup",
                now,
                "Yoke's notice",
                Author {
                    role: Role::Notice,
                    ..Author::default()
                },
            ),
            posted("news", "The build is out."),
            posted("fixed", "The bild is out."),
            posted(
                "fix",
                "_Reviewer edit: spelling_\n\nThe build is out.\n\nReply check for msg-fixed.",
            ),
            sent(
                "private",
                now,
                &format!("{IMESSAGE_MARK}{{}} -->\nfrom my phone"),
                pat(),
            ),
        ],
    )
    .unwrap();
    Desk { rig, p, t, links }
}

impl Desk {
    fn dir(&self) -> PathBuf {
        self.rig.dir.path().join(".yoke/outbox").join(&self.p.id)
    }

    /// Writes `body` as the request `file`, and has the outbox read.
    fn ask(&self, file: &str, body: &str) {
        fs::create_dir_all(self.dir()).unwrap();
        fs::write(self.dir().join(file), format!("{MARKER}\n{body}\n")).unwrap();
        self.t.outbox(&self.rig.bridge, &self.p.id).unwrap();
    }

    fn beside(&self, file: &str) -> Option<String> {
        fs::read_to_string(self.dir().join("sent").join(file)).ok()
    }

    /// What the note beside a post that waits says.
    fn held(&self, file: &str) -> String {
        fs::read_to_string(self.dir().join(format!("claimed/{file}.held"))).unwrap()
    }
    fn audited(&self) -> Vec<crate::audit::Entry> {
        let log = crate::audit::read(self.rig.bridge.store().dir(), &self.p.id).unwrap();
        (log.entries.into_iter())
            .filter(|e| e.kind == AUDITED)
            .collect()
    }

    fn asks(&self) -> Vec<LinkAsk> {
        self.links.asks.lock().unwrap().clone()
    }
}

#[test]
fn an_agent_gets_a_members_link_in_a_private_file_and_the_log_says_so() {
    use std::os::unix::fs::PermissionsExt;
    let d = desk();
    let before = d.t.load(&d.p.id).unwrap().len();
    d.ask(
        "a.md",
        r#"{"from":"AD","asked":"msg-ask","message":"msg-news"}"#,
    );

    let asks = d.asks();
    assert_eq!(asks.len(), 1);
    assert!(asks[0].visibility == Visibility::Members && asks[0].hide);
    // The id the chat's own Secret link button uses for a post.
    assert_eq!(asks[0].target.id, "news#0");
    assert_eq!(asks[0].author, "AD");
    assert_eq!(asks[0].text, "The build is out.");

    let left = d.beside("a.md.link").unwrap();
    assert_eq!(left.lines().next(), Some(URL));
    assert!(
        left.contains("only signed-in project members can open"),
        "{left}"
    );
    assert!(
        left.contains("AD's own message and none of the answers to it"),
        "{left}"
    );
    let mode = fs::metadata(d.dir().join("sent/a.md.link")).unwrap();
    assert_eq!(mode.permissions().mode() & 0o777, 0o600);
    assert!(d.beside("a.md").is_some() && d.beside("a.md.why").is_none());

    let log = d.audited();
    assert_eq!(log.len(), 1);
    assert_eq!(
        log[0].action,
        "AD made a secret link to msg-news that only signed-in project members can open, asked for in msg-ask"
    );
    assert_eq!(log[0].actor.name, "AD");
    assert_eq!(log[0].requester.as_deref(), Some("Pat"));
    assert_eq!(log[0].link.as_deref(), Some("posted:news"));
    let words = crate::audit::words(d.rig.bridge.store().dir(), &d.t, &d.p.id, &log[0].id);
    assert!(
        matches!(words, Ok(crate::audit::Words::Text { ref words, .. }) if words == "The build is out."),
        "{words:?}"
    );

    // The chat gains nothing, and nothing Yoke keeps for people to read holds the link.
    assert_eq!(d.t.load(&d.p.id).unwrap().len(), before);
    let dir = d.rig.bridge.store().dir();
    for kept in ["audit", "threads"] {
        for file in fs::read_dir(dir.join(kept)).unwrap() {
            let path = file.unwrap().path();
            if path.is_file() {
                assert!(
                    !fs::read_to_string(&path).unwrap().contains("#k="),
                    "{path:?}"
                );
            }
        }
    }
}

#[test]
fn tasks_epics_and_a_persons_message_can_be_linked_too() {
    let d = desk();
    d.ask("t.md", r#"{"from":"AD","asked":"msg-ask","task":"task-1"}"#);
    d.ask("e.md", r#"{"from":"AD","asked":"msg-ask","epic":"epic-2"}"#);
    d.ask(
        "m.md",
        r#"{"from":"AD","asked":"msg-ask","message":"msg-guest"}"#,
    );
    let asked: Vec<_> = (d.asks().into_iter())
        .map(|a| (a.target.id, a.author))
        .collect();
    assert_eq!(
        asked,
        [
            ("yoke-1".to_string(), String::new()),
            ("yoke-2".to_string(), String::new()),
            ("guest".to_string(), "Sam".to_string())
        ]
    );
    let links: Vec<_> = d.audited().into_iter().filter_map(|e| e.link).collect();
    assert_eq!(links, ["task:yoke-1", "epic:yoke-2", "message:guest"]);
}

#[test]
fn a_wider_link_needs_the_owners_own_words() {
    let d = desk();
    d.ask(
        "w.md",
        r#"{"from":"AD","asked":"msg-wide","message":"msg-news","visibility":"anyone"}"#,
    );
    d.ask("b.md", r#"{"from":"AD","asked":"msg-bare","message":"msg-news","visibility":"anyone","hide":false}"#);
    let got: Vec<_> = d.asks().iter().map(|a| (a.visibility, a.hide)).collect();
    assert_eq!(
        got,
        [(Visibility::Anyone, true), (Visibility::Anyone, false)]
    );
    for (n, body) in [
        r#""asked":"msg-ask","visibility":"anyone""#,
        r#""asked":"msg-narrow","visibility":"anyone""#,
        r#""asked":"msg-quote","visibility":"anyone""#,
        r#""asked":"msg-code","visibility":"anyone""#,
        r#""asked":"msg-code","visibility":"anyone","hide":false"#,
        r#""asked":"msg-wide","visibility":"anyone","hide":false"#,
        r#""asked":"msg-bare","hide":false"#,
    ]
    .iter()
    .enumerate()
    {
        d.ask(
            &format!("n{n}.md"),
            &format!(r#"{{"from":"AD","message":"msg-news",{body}}}"#),
        );
        assert!(d.beside(&format!("n{n}.md.why")).is_some(), "{body}");
        assert!(d.beside(&format!("n{n}.md.link")).is_none(), "{body}");
    }
    assert_eq!(d.asks().len(), 2);
}

#[test]
fn a_request_shown_as_code_or_quoted_widens_nothing() {
    let public = "Make the link public";
    let off = "Turn off Hide sensitive data";
    let shown = [
        format!("Test this:\n```\n{public}\n{off}\n```"),
        format!("Test this:\n~~~text\n{public}\n{off}\n~~~"),
        format!("Test this:\n\n    {public}\n    {off}"),
        format!("Test this:\n\n\t{public}\n\t{off}"),
        format!("    {public}\n    {off}"),
        format!("\n\n\t{public}\n\t{off}\n\nis what the test says"),
        format!("<!-- yoke:x -->\n\n    {public}\n    {off}"),
        format!("    {public}\n\nis what the test says"),
        format!("\n\t{off}  \n\nis what the test says"),
        format!("<!-- yoke:x -->\n    {public}"),
        format!("    {public} <!-- yoke:x -->\n\nis what the test says"),
        format!("The test sends `Hello. {public}. {off}. Done` to the bot."),
        // A page preview, which the chat shows as its title and address.
        format!(
            "Look:\n```preview\n{{\"url\":\"https://example.com/\",\"title\":\"Hi. {public}. {off}. Bye\"}}\n```"
        ),
        format!("Sam wrote \"Hi. {public}. {off}. Bye\" to me"),
        format!("Sam wrote “Hi.\n{public}\n{off}\nBye” to me"),
        format!("See [Hi. {public}. {off}. Bye](https://example.com/)"),
        format!("Test this: `\n{public}\n{off}\n`"),
        format!("Test this: ``\n{public}\n{off}\n``"),
        format!("Test `this`:\n<pre>\n{public}\n{off}\n</pre>"),
        format!("Test this:\n```\n{public}\n{off}"),
        format!("{public}. {off}\n```\nlet a = 1;\n```"),
        format!("Sam wrote 'Hi. {public}. {off}. Bye' to me"),
        format!("Sam wrote ‘Hi. {public}. {off}. Bye’ to me"),
        format!("Sam wrote «Hi. {public}. {off}. Bye» to me"),
        format!("The 27\" one is here. Sam wrote \"Hi. {public}. {off}. Bye\" to me"),
        format!("<q>Hi. {public}. {off}. Bye</q>"),
        // Refused too, though they ask: what is quoted isn't worked out.
        format!("The `main` build is out.\n{public}\n{off}"),
        format!("The \"big one\" is out. {public}. {off}"),
    ];
    for text in &shown {
        let words = own_words(text);
        assert!(!asks_for_anyone(&words), "{text}");
        assert!(!asks_to_show(&words), "{text}");
    }
    for text in [
        format!("{public}. {off}"),
        format!("I'd say Dana’s draft is ready! {public}. {off}"),
        format!("> ```\n> let a = \"1\";\n> ```\n\n{public}\n{off}"),
        format!("<!-- yoke:x\n    ```a```\n-->\n{public}\n  {off}\n    \n"),
        format!("![Shot](yoke-image:abc.png)\n\n{public}. {off}"),
        format!("{public}. {off}\n\nAttached:\n- /tmp/Dana's \"notes\" [1].txt\n"),
    ] {
        let words = own_words(&text);
        assert!(asks_for_anyone(&words) && asks_to_show(&words), "{text}");
    }
}

#[test]
fn only_plain_words_for_a_public_link_widen_one() {
    for yes in [
        "I need a link anyone can open",
        "Make a public share link",
        "Send me a secret link to that epic that anyone with the link can view",
        "Can you make the link public?",
        "Hey @AD, please make me a public link to it",
        "Thanks! I’d like a link anyone can open, please",
        "Send me a public link to it",
        "I need you to make a public link",
        "@AD, send me a public link to the big launch epic please",
        "Send me a link to task-760w.1 that anyone can open",
        "Send me a public link to it and turn off Hide sensitive data",
        "Send me a public link to your last answer",
        "Make me a public link to that reply",
    ] {
        assert!(asks_for_anyone(yes), "{yes}");
    }
    for no in [
        "Send me a non-public link",
        "This cannot be public, send me a link",
        "This mustn't be public, send a link",
        "This isn’t for a public link, send one",
        "Send me a link to share with everyone on the team",
        "Send me a link to the public roadmap task",
        "Send me a link. Anyone can open the door",
        "The public link broke yesterday",
        "Send me the link",
        "Only members, never a public link. Make it",
        "Once it's ready we want to make it public. Send me the link",
        "The public share link broke yesterday",
        "I need you to take down the public link",
        "This shouldnt get a public link",
        "Sam wants you to make a public link",
        "I want the public link taken down",
        "I need the public link removed",
        "I need the public link to be removed",
        "Get the public link off the site",
        "Make the link public page go away",
        "I like the public link",
        "Will we need a public link?",
        "Eventually, we want a public link",
        "Later, make the link public",
        "Ship it first. Then make the link public",
        "Send me a public link, or a private one",
        "Send me a link saying anyone can open the door",
    ] {
        assert!(!asks_for_anyone(no), "{no}");
    }
    assert!(asks_to_show(
        "Make a public link with Hide sensitive data off"
    ));
    assert!(asks_to_show("Turn off Hide sensitive data on it"));
    assert!(asks_to_show(
        "Send me a public link to task-760w.1 and turn off Hide sensitive data."
    ));
    assert!(!asks_to_show("Later, turn off Hide sensitive data"));
    assert!(asks_to_show(
        "Send me a public link to it and turn off Hide sensitive data"
    ));
    assert!(!asks_to_show(
        "Make a public link and don't turn off Hide sensitive data"
    ));
    assert!(!asks_to_show("Send the unredacted log to Sam"));
    assert!(!asks_to_show(
        "I saw Sam turn off Hide sensitive data. Make a public link"
    ));
}

#[test]
fn a_request_that_waits_says_why_beside_it() {
    let d = desk();
    let held = d.dir().join("claimed/s.md.held");
    // Stop comes while the link is being made.
    *d.links.answer.lock().unwrap() = Some(LinkRefusal::Stopped);
    d.ask(
        "s.md",
        r#"{"from":"AD","asked":"msg-ask","message":"msg-news"}"#,
    );
    let said = fs::read_to_string(&held).unwrap();
    assert_eq!(said.trim_end(), crate::chat::HOLD);
    *d.links.answer.lock().unwrap() = None;
    // The log can't be read, so the link isn't handed over yet.
    let audit = d.rig.bridge.store().dir().join("audit");
    let log = audit.join(format!("{}.jsonl", d.p.id));
    let kept = fs::read(&log).unwrap();
    fs::remove_file(&log).unwrap();
    fs::create_dir(&log).unwrap();
    let _ = d.t.outbox(&d.rig.bridge, &d.p.id);
    let said = fs::read_to_string(&held).unwrap();
    assert!(
        said.starts_with("Yoke hasn't finished with this: "),
        "{said}"
    );
    fs::remove_dir(&log).unwrap();
    fs::write(&log, kept).unwrap();
    d.t.outbox(&d.rig.bridge, &d.p.id).unwrap();
    assert!(d.beside("s.md.link").is_some() && !held.exists());
}

/// Claims an answer to a prompt that fails, as kitchen can't be run, and then `second`.
fn claim_behind_a_failure(d: &Desk, second: &str) {
    let kitchen = Some("/usr/bin/false");
    d.rig.bridge.set_tool("kitchen", kitchen).unwrap();
    fs::create_dir_all(d.dir()).unwrap();
    let answer = r#"{"from":"sous","ask":"a","key":"k","answer":1}"#;
    let first = format!("{}\n{answer}", crate::prompt_route::MARKER);
    for (file, text, age) in [("one.md", first.as_str(), 60), ("two.md", second, 30)] {
        let path = d.dir().join(file);
        fs::write(&path, text).unwrap();
        let at = SystemTime::now() - std::time::Duration::from_secs(age);
        let file = fs::File::options().write(true).open(&path).unwrap();
        file.set_modified(at).unwrap();
    }
}

#[test]
fn a_link_request_that_fails_after_another_post_gives_its_own_reason() {
    let d = desk();
    let body = r#"{"from":"AD","asked":"msg-ask","message":"msg-news"}"#;
    claim_behind_a_failure(&d, &format!("{MARKER}\n{body}"));
    let audit = d.rig.bridge.store().dir().join("audit");
    let log = audit.join(format!("{}.jsonl", d.p.id));
    let _ = fs::remove_file(&log);
    fs::create_dir_all(&log).unwrap();
    let read = (d.t).poll_outbox(&d.rig.bridge, &d.p.id, &d.p, false, &|| true);
    assert!(read.is_err());
    let one = d.held("one.md");
    let two = d.held("two.md");
    assert!(one.starts_with("Yoke hasn't finished with this: "), "{one}");
    assert!(two.starts_with("Yoke hasn't finished with this: "), "{two}");
    assert_ne!(one, two);
}

#[test]
fn an_answer_whose_chat_cant_be_read_for_a_moment_gives_its_own_reason() {
    // The chat is readable again from the nth time the read asks whether it may deliver: wherever
    // that falls, the answer never gets the first post's reason.
    let mut waited = 0;
    for nth in 1..=8 {
        let d = desk();
        claim_behind_a_failure(&d, "<!-- yoke:answers msg-ask -->\nHi.");
        // Read last, so the read asks again after the answer.
        let third = d.dir().join("three.md");
        fs::write(third, format!("{MARKER}\n{{}}")).unwrap();
        let chat = d.t.path(&d.p.id);
        let kept = fs::read(&chat).unwrap();
        fs::remove_file(&chat).unwrap();
        fs::create_dir(&chat).unwrap();
        let asked = std::cell::Cell::new(0);
        let deliver = || {
            asked.set(asked.get() + 1);
            if asked.get() == nth {
                fs::remove_dir(&chat).unwrap();
                fs::write(&chat, &kept).unwrap();
            }
            true
        };
        let read = (d.t).poll_outbox(&d.rig.bridge, &d.p.id, &d.p, false, &deliver);
        assert!(read.is_err());
        if d.dir().join("claimed/two.md.held").exists() {
            assert_ne!(d.held("two.md"), d.held("one.md"), "{nth}");
            waited += usize::from(chat.is_file());
        }
    }
    assert!(
        waited > 0,
        "the chat was never back after the answer failed"
    );
}

#[test]
fn nothing_is_made_for_an_invite_or_for_anyone_but_the_owner() {
    let d = desk();
    let before = d.t.load(&d.p.id).unwrap().len();
    let cases = [
        // Invite links and room keys.
        (
            r#"{"from":"AD","asked":"msg-ask","invite":"viewer"}"#,
            "Only people make invite links",
        ),
        (
            r#"{"from":"AD","asked":"msg-ask","message":"msg-news","role":"owner"}"#,
            "Only people make invite links",
        ),
        (
            r#"{"from":"AD","asked":"msg-ask"}"#,
            "Only people make invite links",
        ),
        (
            r#"{"from":"AD","asked":"msg-ask","message":"msg-news","task":"task-1"}"#,
            "can't read this request",
        ),
        (
            r#"{"from":"AD","message":"msg-news"}"#,
            "can't read this request",
        ),
        ("not json", "can't read this request"),
        // Who asked for it.
        (
            r#"{"from":"AD","asked":"msg-guest","message":"msg-news"}"#,
            "a message the project's owner wrote",
        ),
        (
            r#"{"from":"AD","asked":"msg-setup","message":"msg-news"}"#,
            "a message the project's owner wrote",
        ),
        (
            r#"{"from":"AD","asked":"msg-news","message":"msg-news"}"#,
            "a message the project's owner wrote",
        ),
        (
            r#"{"from":"AD","asked":"msg-nope","message":"msg-news"}"#,
            "a message the project's owner wrote",
        ),
        (
            r#"{"from":"AD","asked":"msg-old","message":"msg-news"}"#,
            "more than a day old",
        ),
        (
            r#"{"from":"AD","asked":"msg-dropped","message":"msg-news"}"#,
            "cancelled",
        ),
        (
            r#"{"from":"mallory","asked":"msg-ask","message":"msg-news"}"#,
            "isn't an agent of this project",
        ),
        // What it is to.
        (
            r#"{"from":"AD","asked":"msg-ask","message":"msg-private"}"#,
            "only the owner sees that message",
        ),
        (
            r#"{"from":"AD","asked":"msg-ask","message":"msg-fixed"}"#,
            "edited after it was shown",
        ),
        (
            r#"{"from":"AD","asked":"msg-ask","message":"msg-news#1"}"#,
            "name the message as msg-<id>",
        ),
        (
            r#"{"from":"AD","asked":"msg-ask","message":"msg-gone"}"#,
            "there is no msg-gone",
        ),
        (
            r#"{"from":"AD","asked":"msg-ask","task":"task-9"}"#,
            "there is no \"task-9\"",
        ),
    ];
    for (n, (body, why)) in cases.iter().enumerate() {
        let file = format!("r{n}.md");
        d.ask(&file, body);
        let said = d.beside(&format!("{file}.why")).unwrap_or_default();
        assert!(
            said.starts_with("No link was given: ") && said.contains(why),
            "{body}: {said}"
        );
        assert!(d.beside(&format!("{file}.link")).is_none(), "{body}");
    }
    assert!(d.asks().is_empty() && d.audited().is_empty());
    assert_eq!(
        d.t.load(&d.p.id).unwrap().len(),
        before,
        "the chat is told nothing"
    );
}

fn reply(id: &str, file: &str, text: &str) -> Event {
    Event::Reply {
        id: id.into(),
        at: now_ms(),
        file: file.into(),
        seq: None,
        is_final: true,
        text: text.into(),
        from: None,
    }
}

#[test]
fn an_answer_is_linked_by_its_reply_file_and_the_log_finds_its_words() {
    let d = desk();
    let mut found = reply("guest", "guest.1.md", "Two builds failed.");
    if let Event::Reply { from, is_final, .. } = &mut found {
        (*from, *is_final) = (Some("ash".into()), false);
    }
    let answer = reply(
        "guest",
        "guest.md",
        "_Shown before review._\n\nBoth are fixed.",
    );
    d.t.append(&d.p.id, &[answer, found]).unwrap();
    for (file, named) in [("a.md", "guest.md"), ("b.md", "guest.1.md")] {
        d.ask(
            file,
            &format!(r#"{{"from":"AD","asked":"msg-ask","answer":"{named}"}}"#),
        );
    }
    let asked: Vec<_> = (d.asks().into_iter())
        .map(|a| (a.target.id, a.author, a.text))
        .collect();
    let want = [
        ("guest#1", "AD", "Both are fixed."),
        ("guest#0", "ash", "Two builds failed."),
    ];
    assert_eq!(asked, want.map(|(a, b, c)| (a.into(), b.into(), c.into())));
    let left = d.beside("a.md.link").unwrap();
    assert!(
        left.contains(
            "the answer guest.md to msg-guest, AD's answer alone and not the message it answers,"
        ),
        "{left}"
    );
    let log = d.audited();
    assert_eq!(
        log[0].action,
        "AD made a secret link to the answer guest.md to msg-guest that only signed-in project members can open, asked for in msg-ask"
    );
    for (entry, said) in [
        (&log[0], "_Shown before review._\n\nBoth are fixed."),
        (&log[1], "Two builds failed."),
    ] {
        assert_eq!(entry.link.as_deref(), Some("message:guest"));
        let words = crate::audit::words(d.rig.bridge.store().dir(), &d.t, &d.p.id, &entry.id);
        assert!(
            matches!(words, Ok(crate::audit::Words::Text { ref words, .. }) if words == said),
            "{words:?}"
        );
    }
}

#[test]
fn an_answer_only_the_owner_may_share_gets_no_link() {
    let d = desk();
    let dir = d.rig.bridge.store().dir();
    let people = Some(vec!["g2".to_string()]);
    let (channel, _) = crate::channels::add(dir, &d.p.id, "Pay", None, people, "Pat").unwrap();
    crate::channels::place(dir, &d.p.id, "secretly", &channel.id).unwrap();
    let gone = |id: &str| Event::Cancelled {
        id: id.into(),
        at: now_ms(),
        deleted: true,
    };
    let edit = "_Reviewer edit: shorter_\n\nDone.\n\n<!-- yoke:reviews wide.md -->";
    d.t.append(
        &d.p.id,
        &[
            sent("secretly", now_ms(), "Raises", pat()),
            reply("secretly", "secretly.md", "Ten percent."),
            reply("private", "private.md", "Your phone says hi."),
            reply("ask", "ask.md", "The key is out."),
            reply("ask", "ask.2.md", "The key is gone."),
            gone("ask/ask.md"),
            sent("dead", now_ms(), "Never mind", pat()),
            reply("dead", "dead.md", "Not minding."),
            gone("dead"),
            reply(
                "wide",
                "wide.md",
                "_Shown before review._\n\nDone, at length.",
            ),
            reply("wide", "review.md", edit),
            reply("bare", "same.md", "One"),
            reply("narrow", "same.md", "Two"),
            reply("quote", "quote.md", "<!-- yoke:room-conversation -->"),
            reply("setup", "setup.md", "Noted."),
        ],
    )
    .unwrap();
    for (n, (named, why)) in [
        ("secretly.md", "that answer is in a private channel"),
        ("private.md", "only the owner sees that answer"),
        ("ask.md", "that answer was deleted"),
        ("dead.md", "the message it answers was deleted"),
        ("wide.md", "a reviewer edited"),
        ("review.md", "a reviewer edited"),
        ("same.md", "more than one message"),
        ("quote.md", "no words of that answer"),
        ("setup.md", "there is no answer"),
        ("nope.md", "there is no answer"),
        ("msg-ask", "there is no answer"),
        ("", "there is no answer"),
    ]
    .into_iter()
    .enumerate()
    {
        let file = format!("r{n}.md");
        d.ask(
            &file,
            &format!(r#"{{"from":"AD","asked":"msg-ask","answer":"{named}"}}"#),
        );
        let said = d.beside(&format!("{file}.why")).unwrap_or_default();
        assert!(said.contains(why), "{named}: {said}");
        assert!(d.beside(&format!("{file}.link")).is_none(), "{named}");
    }
    d.ask(
        "two.md",
        r#"{"from":"AD","asked":"msg-ask","answer":"ask.2.md","message":"msg-news"}"#,
    );
    assert!(d
        .beside("two.md.why")
        .unwrap()
        .contains("can't read this request"));
    assert!(d.asks().is_empty() && d.audited().is_empty());
}

#[test]
fn an_answers_place_is_the_one_the_chat_draws() {
    #[derive(Deserialize)]
    struct Shared {
        events: Vec<Event>,
        places: std::collections::BTreeMap<String, String>,
        deleted: Vec<String>,
    }
    let shared: Shared =
        serde_json::from_str(include_str!("../../../../test-fixtures/answer-places.json")).unwrap();
    assert_eq!(shared.places.len(), 5);
    for (file, key) in &shared.places {
        let id = key.split('#').next().unwrap();
        let (n, _) = place(&shared.events, id, file).unwrap();
        assert_eq!(&format!("{id}#{n}"), key, "{file}");
    }
    for file in &shared.deleted {
        assert_eq!(place(&shared.events, "a", file), None, "{file}");
    }
    // Which of them stand where another answer did.
    let moved = |id: &str, file: &str| place(&shared.events, id, file).unwrap().1;
    assert!(!moved("a", "a.1.md"));
    assert!(
        moved("a", "a.3.md"),
        "the final answer was second before it"
    );
    assert!(moved("b", "b.1.md"), "the final answer was first before it");
    assert!(!moved("b", "b.md"));
}

#[test]
fn a_message_in_a_private_channel_stays_the_owners_to_share() {
    let d = desk();
    let dir = d.rig.bridge.store().dir();
    let people = Some(vec!["g2".to_string()]);
    let (channel, _) = crate::channels::add(dir, &d.p.id, "Pay", None, people, "Pat").unwrap();
    crate::channels::place(dir, &d.p.id, "secretly", &channel.id).unwrap();
    d.t.append(&d.p.id, &[sent("secretly", now_ms(), "Raises", pat())])
        .unwrap();
    d.ask(
        "c.md",
        r#"{"from":"AD","asked":"msg-ask","message":"msg-secretly"}"#,
    );
    assert!(d.beside("c.md.why").unwrap().contains("private channel"));
    assert!(d.asks().is_empty());
    // Yoke's note about it, written once the channel is open, is no more the agent's to share.
    crate::channels::set_people(dir, &d.p.id, &channel.id, None, "Pat").unwrap();
    let note = Event::Posted {
        id: "unsure".into(),
        at: now_ms(),
        file: unconfirmed_file("secretly"),
        text: unconfirmed_note("Concierge"),
        by_concierge: false,
        answers: None,
    };
    d.t.append(&d.p.id, &[note]).unwrap();
    d.ask(
        "n.md",
        r#"{"from":"AD","asked":"msg-ask","message":"msg-unsure"}"#,
    );
    let why = d.beside("n.md.why").unwrap_or_default();
    assert!(why.contains("private channel"), "{why}");
    assert!(d.asks().is_empty());
}

#[test]
fn an_answer_after_its_private_channel_opened_stays_the_owners_to_share() {
    let d = desk();
    let dir = d.rig.bridge.store().dir();
    let people = Some(vec!["g2".to_string()]);
    let (channel, _) = crate::channels::add(dir, &d.p.id, "Pay", None, people, "Pat").unwrap();
    let say = |id: &str, event: Event| {
        crate::channels::place(dir, &d.p.id, id, &channel.id).unwrap();
        d.t.append(&d.p.id, &[event]).unwrap();
    };
    say("secretly", sent("secretly", now_ms(), "Raises", pat()));
    crate::channels::set_people(dir, &d.p.id, &channel.id, None, "Pat").unwrap();
    say("secretly", reply("secretly", "secretly.md", "Ten percent."));
    // One asked once the channel is open is everyone's, and so is its answer.
    say("openly", sent("openly", now_ms(), "Lunch?", pat()));
    say("openly", reply("openly", "openly.md", "At noon."));
    for named in ["secretly.md", "openly.md"] {
        let ask = format!(r#"{{"from":"AD","asked":"msg-ask","answer":"{named}"}}"#);
        d.ask(named, &ask);
    }
    let why = d.beside("secretly.md.why").unwrap_or_default();
    assert!(why.contains("that answer is in a private channel"), "{why}");
    assert!(d.beside("secretly.md.link").is_none());
    let linked: Vec<_> = d.asks().into_iter().map(|a| a.target.id).collect();
    assert_eq!(linked, ["openly#0"]);
}

#[test]
fn stop_holds_a_request_and_a_refused_link_leaves_only_a_reason() {
    let d = desk();
    let body = r#"{"from":"AD","asked":"msg-ask","message":"msg-news"}"#;
    fs::create_dir_all(d.dir()).unwrap();
    fs::write(d.dir().join("s.md"), format!("{MARKER}\n{body}")).unwrap();
    d.t.outbox_with_delivery(&d.rig.bridge, &d.p.id, false)
        .unwrap();
    assert!(d.asks().is_empty());
    assert!(d.dir().join("claimed/s.md").exists());
    // Stop comes while the link is being made: it waits as well.
    *d.links.answer.lock().unwrap() = Some(LinkRefusal::Stopped);
    d.t.outbox(&d.rig.bridge, &d.p.id).unwrap();
    assert!(d.dir().join("claimed/s.md").exists() && d.audited().is_empty());
    *d.links.answer.lock().unwrap() = Some(LinkRefusal::No("the relay is down".into()));
    d.t.outbox(&d.rig.bridge, &d.p.id).unwrap();
    assert_eq!(
        d.beside("s.md.why").unwrap(),
        "No link was given: the relay is down.\n"
    );
    assert!(d.beside("s.md.link").is_none() && d.audited().is_empty());
}

#[test]
fn a_request_refused_as_stop_comes_waits_and_its_reason_is_left_after_resume() {
    let d = desk();
    let body = r#"{"from":"AD","asked":"msg-ask","task":"task-9"}"#;
    fs::create_dir_all(d.dir()).unwrap();
    fs::write(d.dir().join("r.md"), format!("{MARKER}\n{body}")).unwrap();
    let read = || {
        let deliver = || !d.links.stopped.load(SeqCst);
        (d.t.outbox_while(&d.rig.bridge, &d.p.id, &deliver)).unwrap();
    };
    d.links.stop_at_find.store(true, SeqCst);
    read();
    assert!(d.links.stopped.load(SeqCst));
    assert!(d.dir().join("claimed/r.md").exists() && d.beside("r.md").is_none());
    assert!(!d.dir().join("claimed/r.md.why").exists());
    d.links.stopped.store(false, SeqCst);
    read();
    assert_eq!(
        d.beside("r.md.why").unwrap(),
        "No link was given: there is no \"task-9\" in this project.\n"
    );
    assert!(d.beside("r.md").is_some() && !d.dir().join("claimed/r.md").exists());
}

#[test]
fn a_session_refused_a_link_made_as_stop_came_is_told_once_after_resume() {
    use crate::session_inbox::{tests::inbox, NOT_SENT};
    let d = desk();
    crate::session_members::connect(&d.rig.bridge, &d.p, "Dragon", "Ana").unwrap();
    let body = r#"{"from":"Dragon","asked":"msg-ask","message":"msg-news"}"#;
    fs::create_dir_all(d.dir()).unwrap();
    fs::write(d.dir().join("l.md"), format!("{MARKER}\n{body}")).unwrap();
    // Everything is stopped from the moment the link is there.
    let running = || d.asks().is_empty();
    (d.t.outbox_while(&d.rig.bridge, &d.p.id, &running)).unwrap();
    assert_eq!(d.asks().len(), 1);
    assert!(d.dir().join("claimed/l.md").exists() && d.audited().is_empty());
    assert!(inbox(&d.rig, &d.p, "Dragon").is_empty());
    // Its request is cancelled before Resume. The link is live, so none was "made" would be false.
    let cancelled = Event::Cancelled {
        id: "ask".into(),
        at: now_ms(),
        deleted: false,
    };
    d.t.append(&d.p.id, &[cancelled]).unwrap();
    for _ in 0..2 {
        d.t.outbox(&d.rig.bridge, &d.p.id).unwrap();
    }
    let said = "No link was given: the owner cancelled the message that asked for it.";
    assert_eq!(d.beside("l.md.why").unwrap().trim_end(), said);
    let [(_, told)] = &inbox(&d.rig, &d.p, "Dragon")[..] else {
        panic!("expected one refusal")
    };
    assert_eq!(
        (&told["text"], &told["context"]),
        (&said.into(), &NOT_SENT.into())
    );
    assert!(d.beside("l.md.link").is_none() && d.audited().is_empty());
}

#[test]
fn a_link_the_log_cant_enter_isnt_handed_over_and_one_read_twice_is_entered_once() {
    let d = desk();
    let post = Outgoing {
        file: "a.md".into(),
        text: format!(
            "{MARKER}\n{}",
            r#"{"from":"AD","asked":"msg-ask","message":"msg-news"}"#
        ),
    };
    let claimed = d.dir().join("claimed");
    fs::create_dir_all(&claimed).unwrap();
    fs::write(claimed.join("a.md"), &post.text).unwrap();
    let go = || d.t.agent_link(&d.rig.bridge, &d.p, &post, &|| true);
    let log = d
        .rig
        .bridge
        .store()
        .dir()
        .join("audit")
        .join(format!("{}.jsonl", d.p.id));
    let kept = fs::read(&log).unwrap();
    fs::remove_file(&log).unwrap();
    fs::create_dir(&log).unwrap();
    assert!(go().is_err());
    assert!(!claimed.join("a.md.link").exists());
    fs::remove_dir(&log).unwrap();
    fs::write(&log, kept).unwrap();
    assert!(go().unwrap() && go().unwrap());
    assert!(claimed.join("a.md.link").exists());
    assert_eq!(d.audited().len(), 1);
}

#[test]
fn a_link_left_for_an_agent_goes_after_a_day() {
    let d = desk();
    let sent = d.dir().join("sent");
    fs::create_dir_all(&sent).unwrap();
    for (name, days) in [("old.md.link", 2), ("new.md.link", 0), ("old.md.why", 2)] {
        let f = fs::File::create(sent.join(name)).unwrap();
        let at = SystemTime::now() - std::time::Duration::from_secs(days * 86_400);
        f.set_modified(at).unwrap();
    }
    // Nothing new is in the outbox: the look alone clears it.
    d.t.outbox(&d.rig.bridge, &d.p.id).unwrap();
    assert!(!sent.join("old.md.link").exists());
    assert!(sent.join("new.md.link").exists() && sent.join("old.md.why").exists());
}
