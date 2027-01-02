use super::*;
use crate::bridge::tests::Rig;
use crate::item_shares::Target;
use crate::library::Item;
use crate::store::LOCAL;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};

const FRAMEWORK: &str = "# Capture, shape, build\n\n1. **Capture** the moment as people talk.\n2. **Shape** it into a framework.\n3. **Build** products from it.\n";
/// A 1x1 PNG.
const PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

/// Stands in for the app, which looks tasks up in the tracker. Stop can be pressed meanwhile.
struct Tracker {
    stopped: Arc<AtomicBool>,
    stops_on_find: Arc<AtomicBool>,
    unread: Arc<AtomicBool>,
}

impl Links for Tracker {
    fn find(&self, _: &str, kind: Kind, named: &str) -> std::result::Result<Target, String> {
        if self.stops_on_find.load(Relaxed) {
            self.stopped.store(true, Relaxed);
        }
        if self.unread.load(Relaxed) {
            return Err(TASKS_UNREAD.into());
        }
        let id = match (kind, named) {
            (Kind::Task, "task-1") => "yoke-1",
            (Kind::Epic, "epic-2") => "yoke-2",
            _ => return Err(format!("there is no {named:?} in this project")),
        };
        Ok(Target {
            kind,
            id: id.into(),
        })
    }
    fn make(&self, _: &LinkAsk) -> std::result::Result<LinkMade, LinkRefusal> {
        panic!("an artifact makes no link")
    }
}

struct Desk {
    rig: Rig,
    p: Project,
    t: Threads,
    told: Arc<Mutex<Vec<String>>>,
    stopped: Arc<AtomicBool>,
    stops_on_find: Arc<AtomicBool>,
    unread: Arc<AtomicBool>,
}

fn said(id: &str, text: &str, author: Author) -> Event {
    Event::Sent {
        id: id.into(),
        at: now_ms(),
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

fn pat() -> Author {
    Author {
        name: "Pat".into(),
        ..Author::default()
    }
}

/// A project led by AD, whose chat holds a conversation between the host and an invited person.
fn desk() -> Desk {
    let rig = Rig::new();
    let p = rig.project(LOCAL, "ad", "/work/chef");
    let p = rig.bridge.store().set_chief(&p.id, "AD").unwrap();
    let t = Threads::new(rig.bridge.store().dir());
    let stopped = Arc::new(AtomicBool::new(false));
    let stops_on_find = Arc::new(AtomicBool::new(false));
    let unread = Arc::new(AtomicBool::new(false));
    t.make_links_with(Arc::new(Tracker {
        stopped: Arc::clone(&stopped),
        stops_on_find: Arc::clone(&stops_on_find),
        unread: Arc::clone(&unread),
    }));
    let told = Arc::new(Mutex::new(Vec::new()));
    let tell = Arc::clone(&told);
    t.on_kept(move |id| tell.lock().unwrap().push(id.into()));
    let sam = Author::guest("g1", "Sam");
    let notice = Author {
        role: Role::Notice,
        ..Author::default()
    };
    let phone = format!("{IMESSAGE_MARK}{{}} -->\nfrom my phone");
    t.append(
        &p.id,
        &[
            said(
                "idea",
                "First you capture the moment, then you shape it",
                pat(),
            ),
            said(
                "agree",
                "And only then build. Can we see that as a framework?",
                sam,
            ),
            said("notice", "Yoke's notice", notice),
            said("phone", &phone, pat()),
            said("gone", "never mind", pat()),
            Event::Cancelled {
                id: "gone".into(),
                at: now_ms(),
                deleted: true,
            },
        ],
    )
    .unwrap();
    Desk {
        rig,
        p,
        t,
        told,
        stopped,
        stops_on_find,
        unread,
    }
}

/// A request for the framework, with `more` in place of, or beside, its own fields.
fn framework(more: serde_json::Value) -> serde_json::Value {
    let mut ask = serde_json::json!({
        "from": "AD", "said": "msg-agree", "epic": "epic-2",
        "title": "Capture, shape, build", "document": FRAMEWORK,
    });
    for (k, v) in more.as_object().unwrap() {
        match v {
            serde_json::Value::Null => drop(ask.as_object_mut().unwrap().remove(k)),
            v => ask[k] = v.clone(),
        }
    }
    ask
}

impl Desk {
    fn dir(&self) -> PathBuf {
        self.rig.dir.path().join(".yoke/outbox").join(&self.p.id)
    }

    fn write(&self, file: &str, body: &str) {
        fs::create_dir_all(self.dir()).unwrap();
        fs::write(self.dir().join(file), format!("{MARKER}\n{body}\n")).unwrap();
    }

    /// Reads the outbox as the app does, unless everything is stopped.
    fn read(&self) {
        let deliver = || !self.stopped.load(Relaxed);
        self.t
            .outbox_while(&self.rig.bridge, &self.p.id, &deliver)
            .unwrap();
    }

    /// Writes `ask` as the request `file`, and has the outbox read.
    fn hand(&self, file: &str, ask: serde_json::Value) {
        self.write(file, &ask.to_string());
        self.read();
    }

    fn beside(&self, file: &str) -> Option<String> {
        fs::read_to_string(self.dir().join("sent").join(file)).ok()
    }

    fn library(&self) -> Library {
        Library::of(self.rig.bridge.store().dir(), &self.p.id).unwrap()
    }

    fn items(&self) -> Vec<Item> {
        self.library().list().unwrap()
    }

    fn audited(&self) -> Vec<crate::audit::Entry> {
        let log = crate::audit::read(self.rig.bridge.store().dir(), &self.p.id).unwrap();
        (log.entries.into_iter())
            .filter(|e| e.kind == AUDITED)
            .collect()
    }
}

#[test]
fn a_conversation_becomes_a_framework_document_and_a_sketch_on_its_cards() {
    let d = desk();
    let before = d.t.load(&d.p.id).unwrap().len();
    d.hand("framework.md", framework(serde_json::json!({})));
    d.hand(
        "sketch.md",
        serde_json::json!({
            "from": "AD", "said": "msg-idea", "task": "task-1",
            "title": "The three steps", "sketch": PNG,
        }),
    );

    let items = d.items();
    let named = |title: &str| items.iter().find(|i| i.title == title).unwrap();
    let doc = named("Capture, shape, build");
    assert_eq!(doc.card.as_deref(), Some("yoke-2"));
    assert_eq!(
        (doc.mime.as_str(), doc.added_by.as_str()),
        ("text/markdown", "AD")
    );
    assert!(doc.file.as_deref().unwrap().ends_with(".md"));
    assert!(doc.excerpt.starts_with("# Capture, shape, build"));
    let (_, bytes) = d.library().bytes(&doc.id).unwrap();
    assert_eq!(bytes, FRAMEWORK.as_bytes());
    let sketch = named("The three steps");
    assert_eq!(sketch.card.as_deref(), Some("yoke-1"));
    assert_eq!((sketch.mime.as_str(), sketch.sketch), ("image/png", true));
    assert_eq!(items.len(), 2);
    assert!(
        items.iter().all(|i| !i.inline_text),
        "an agent's words aren't quoted into a prompt as the host's"
    );

    // Each agent hears the reference it can link, the window hears of each, the chat gets no post.
    let note = d.beside("framework.md.kept").unwrap();
    assert!(note.starts_with(&format!("lib-{}\n", doc.id)), "{note}");
    assert!(note.contains("on epic-2"), "{note}");
    assert_eq!(*d.told.lock().unwrap(), [d.p.id.clone(), d.p.id.clone()]);
    assert_eq!(d.t.load(&d.p.id).unwrap().len(), before);

    let log = d.audited();
    assert_eq!(log[0].action, "AD made the document \"Capture, shape, build\" from msg-agree and put it on epic-2. Remove it in the Library to undo");
    assert_eq!(log[0].link.as_deref(), Some("epic:yoke-2"));
    assert_eq!(log[1].link.as_deref(), Some("task:yoke-1"));
    assert_eq!(log.len(), 2);

    // Its undo.
    d.library().remove(&doc.id, "Pat", now_ms()).unwrap();
    assert_eq!(d.items().len(), 1);
}

#[test]
fn nothing_is_kept_of_a_request_yoke_refuses_and_its_agent_reads_why() {
    use serde_json::{json, Value::Null};
    let d = desk();
    let secret = "Use sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefghij for it";
    let big = "x".repeat(MAX_DOCUMENT + 1);
    let cases = [
        ("stranger", json!({"from": "nobody"}), "isn't an agent"),
        (
            "missing",
            json!({"said": "msg-none"}),
            "a message a person wrote",
        ),
        (
            "notice",
            json!({"said": "msg-notice"}),
            "a message a person wrote",
        ),
        ("gone", json!({"said": "msg-gone"}), "was deleted"),
        ("phone", json!({"said": "msg-phone"}), "only the owner sees"),
        ("nocard", json!({"epic": Null}), "can't read this request"),
        ("two", json!({"task": "task-1"}), "can't read this request"),
        (
            "unknown",
            json!({"epic": "epic-9"}),
            "there is no \"epic-9\"",
        ),
        ("untitled", json!({"title": " \n"}), "needs a title"),
        ("empty", json!({"document": "  "}), "is empty"),
        ("big", json!({"document": big}), "over 256 KB"),
        (
            "secret",
            json!({"document": secret}),
            "line 1 of the document looks like it holds",
        ),
        (
            "labelled",
            json!({"document": "# Setup\n\nDB_PASSWORD=Spring2026!"}),
            "line 3 of the document looks like it holds",
        ),
        (
            "address",
            json!({"document": "Read postgres://admin:zqxv7Rt@db.example.com/shop"}),
            "looks like it holds",
        ),
        ("title", json!({"title": secret}), "the title looks like"),
        ("both", json!({"sketch": PNG}), "can't read this request"),
        (
            "neither",
            json!({"document": Null}),
            "can't read this request",
        ),
        (
            "jpeg",
            json!({"document": Null, "sketch": "/9j/4AAQ"}),
            "isn't a whole PNG",
        ),
        (
            "cut",
            json!({"document": Null, "sketch": &PNG[..PNG.len() - 8]}),
            "isn't a whole PNG",
        ),
        (
            "extra",
            json!({"path": "/etc/passwd"}),
            "can't read this request",
        ),
    ];
    for (name, more, why) in cases {
        d.hand(&format!("{name}.md"), framework(more));
        let note = d.beside(&format!("{name}.md.why")).unwrap_or_default();
        assert!(note.starts_with("Nothing was kept: "), "{name}: {note}");
        assert!(note.contains(why), "{name}: {note}");
        assert!(!note.contains("sk-ant"), "{name}: {note}");
        assert!(!note.contains("zqxv"), "{name}: {note}");
        assert!(!note.contains("Spring"), "{name}: {note}");
    }
    assert!(d.items().is_empty());
    assert!(d.audited().is_empty());
    assert!(d.told.lock().unwrap().is_empty());
}

/// A sketch at the limit gets through the outbox whole; one byte more is refused.
#[test]
fn a_sketch_is_kept_up_to_its_limit() {
    let d = desk();
    let png = |size: usize| {
        // A small picture, with a chunk of filler before its last.
        let mut b = base64::engine::general_purpose::STANDARD
            .decode(PNG)
            .unwrap();
        let end = b.split_off(b.len() - 12);
        let filler = size - b.len() - end.len() - 12;
        b.extend((filler as u32).to_be_bytes());
        b.extend(b"teSt");
        b.resize(size - end.len(), 7);
        b.extend(end);
        let data = base64::engine::general_purpose::STANDARD.encode(b);
        framework(serde_json::json!({"document": null, "sketch": data}))
    };
    d.hand("over.md", png(4 * 1024 * 1024 + 1));
    let note = d.beside("over.md.why").unwrap();
    assert!(note.contains("the sketch is over 4 MB"), "{note}");
    assert!(d.items().is_empty());
    d.hand("most.md", png(4 * 1024 * 1024));
    assert_eq!(d.items()[0].size, 4 * 1024 * 1024);
}

/// A Stop while the task is looked up, for a request that will be refused.
#[test]
fn a_refusal_waits_out_a_stop_so_its_reason_is_left() {
    let d = desk();
    d.stops_on_find.store(true, Relaxed);
    d.hand("no.md", framework(serde_json::json!({"epic": "epic-9"})));
    assert!(d.stopped.load(Relaxed), "the lookup ran");
    assert!(d.dir().join("claimed/no.md").exists());
    let held = fs::read_to_string(d.dir().join("claimed/no.md.held")).unwrap();
    assert_eq!(held.trim_end(), crate::chat::HOLD);
    d.stops_on_find.store(false, Relaxed);
    d.stopped.store(false, Relaxed);
    d.read();
    let why = d.beside("no.md.why").unwrap_or_default();
    assert!(why.contains("there is no \"epic-9\""), "{why}");
}

#[test]
fn an_agent_hears_to_send_it_again_when_the_tasks_cant_be_read() {
    let d = desk();
    d.unread.store(true, Relaxed);
    d.hand("wait.md", framework(serde_json::json!({})));
    let why = d.beside("wait.md.why").unwrap_or_default();
    assert!(
        why.contains("Send it again in a few minutes under a new file name"),
        "{why}"
    );
    assert!(d.items().is_empty());
}

#[test]
fn a_file_name_used_again_leaves_only_its_newest_answer() {
    let d = desk();
    d.hand("same.md", framework(serde_json::json!({})));
    assert!(d.beside("same.md.kept").is_some());
    d.hand("same.md", framework(serde_json::json!({"title": " "})));
    assert!(d.beside("same.md.why").is_some());
    assert_eq!(d.beside("same.md.kept"), None);
}

/// As when the move to sent/ failed after a refusal, and the next read keeps what it hands over.
#[test]
fn a_request_kept_on_a_later_read_loses_the_reason_it_was_refused_before() {
    let d = desk();
    d.write("again.md", &framework(serde_json::json!({})).to_string());
    d.stopped.store(true, Relaxed);
    d.read();
    fs::write(d.dir().join("claimed/again.md.why"), "Nothing was kept").unwrap();
    d.stopped.store(false, Relaxed);
    d.read();
    assert!(d.beside("again.md.kept").is_some());
    assert_eq!(d.beside("again.md.why"), None);
}

/// What quotes the host's iMessage stays with the host; a message taken back before an agent
/// answered is still in the chat for everyone.
#[test]
fn a_quoted_imessage_is_refused_and_a_cancelled_message_is_not() {
    let d = desk();
    let quoted = format!("{IMESSAGE_QUOTED} -->\nabout my text");
    let cancel = Event::Cancelled {
        id: "back".into(),
        at: now_ms(),
        deleted: false,
    };
    d.t.append(
        &d.p.id,
        &[
            said("quoted", &quoted, pat()),
            said("back", "Steps, then", pat()),
            cancel,
        ],
    )
    .unwrap();
    d.hand(
        "quoted.md",
        framework(serde_json::json!({"said": "msg-quoted"})),
    );
    let why = d.beside("quoted.md.why").unwrap_or_default();
    assert!(why.contains("only the owner sees"), "{why}");
    d.hand(
        "back.md",
        framework(serde_json::json!({"said": "msg-back"})),
    );
    assert!(d.beside("back.md.kept").is_some());
}

#[test]
fn a_document_may_name_files_and_links() {
    let d = desk();
    let text = "# Where it is\n\nSee docs/superpowers/specs/2026-12-22-instant-concierge-design.md, commit 2c7bf30a57b7540faf1f2724beddce11fb7b1a0a and https://example.com/guides/repair-evenings-2026?part=2#kitchen-table";
    d.hand("paths.md", framework(serde_json::json!({"document": text})));
    assert_eq!(d.beside("paths.md.why"), None);
    assert_eq!(
        d.library().bytes(&d.items()[0].id).unwrap().1,
        text.as_bytes()
    );
}

/// The agents' list of the Library holds nothing an invited person wrote.
#[test]
fn agents_are_told_of_what_came_from_the_hosts_message_only() {
    let d = desk();
    d.hand(
        "guest.md",
        framework(serde_json::json!({"said": "msg-agree", "title": "From Sam's words"})),
    );
    assert_eq!(d.items().len(), 1);
    assert_eq!(d.library().agents_brief(), None);
    d.hand(
        "host.md",
        framework(serde_json::json!({"said": "msg-idea", "title": "From Pat's words"})),
    );
    let brief = d.library().agents_brief().unwrap();
    assert!(brief.contains("From Pat's words"), "{brief}");
    assert!(!brief.contains("From Sam's words"), "{brief}");
}

/// Its audit entry failed after it was kept, and the message was deleted before the next read.
#[test]
fn one_already_kept_is_finished_whatever_became_of_its_message() {
    let d = desk();
    d.hand(
        "late.md",
        framework(serde_json::json!({"said": "msg-idea"})),
    );
    let id = d.items()[0].id.clone();
    fs::remove_file(crate::audit::path(d.rig.bridge.store().dir(), &d.p.id).unwrap()).unwrap();
    let gone = Event::Cancelled {
        id: "idea".into(),
        at: now_ms(),
        deleted: true,
    };
    d.t.append(&d.p.id, &[gone]).unwrap();
    fs::rename(
        d.dir().join("sent/late.md"),
        d.dir().join("claimed/late.md"),
    )
    .unwrap();
    d.read();
    let note = d.beside("late.md.kept").unwrap_or_default();
    assert!(note.starts_with(&format!("lib-{id}\n")), "{note}");
    assert_eq!(d.beside("late.md.why"), None);
    let log = d.audited();
    assert_eq!(log.len(), 1);
    assert_eq!(log[0].link.as_deref(), Some("epic:yoke-2"));
}

#[test]
fn what_was_said_in_a_private_channel_stays_out_of_the_library() {
    let d = desk();
    let dir = d.rig.bridge.store().dir();
    let people = Some(Vec::new());
    let (room, _) = crate::channels::add(dir, &d.p.id, "plans", None, people, "Pat").unwrap();
    d.t.append(&d.p.id, &[said("hush", "Between us: a framework", pat())])
        .unwrap();
    crate::channels::place(dir, &d.p.id, "hush", &room.id).unwrap();
    d.hand(
        "hush.md",
        framework(serde_json::json!({"said": "msg-hush"})),
    );
    let why = d.beside("hush.md.why").unwrap();
    assert!(why.contains("in a private channel"), "{why}");
    assert!(d.items().is_empty());
}

#[test]
fn a_request_waits_out_a_stop_and_one_read_twice_is_kept_once() {
    let d = desk();
    d.write("once.md", &framework(serde_json::json!({})).to_string());
    d.stopped.store(true, Relaxed);
    d.read();
    assert!(d.items().is_empty(), "everything is stopped");
    assert!(d.dir().join("claimed/once.md").exists());
    let held = fs::read_to_string(d.dir().join("claimed/once.md.held")).unwrap();
    assert_eq!(held.trim_end(), crate::chat::HOLD);

    // A Stop that comes while Yoke looks the task up holds it too.
    d.stopped.store(false, Relaxed);
    d.stops_on_find.store(true, Relaxed);
    d.read();
    assert!(d.stopped.load(Relaxed), "the lookup ran");
    assert!(d.items().is_empty(), "stopped while it was checked");
    assert!(d.dir().join("claimed/once.md").exists());

    d.stops_on_find.store(false, Relaxed);
    d.stopped.store(false, Relaxed);
    d.read();
    let id = d.items()[0].id.clone();

    // As when its move to sent/ failed: the file is read again.
    let again = || {
        fs::rename(
            d.dir().join("sent/once.md"),
            d.dir().join("claimed/once.md"),
        )
        .unwrap();
        d.read();
        d.beside("once.md.kept").unwrap()
    };
    let note = again();
    assert!(note.starts_with(&format!("lib-{id}\n")), "{note}");
    assert_eq!((d.items().len(), d.audited().len()), (1, 1));

    // Nor does it bring back what a person has removed since.
    d.library().remove(&id, "Pat", now_ms()).unwrap();
    assert!(again().contains("has since been removed"));
    assert!(d.items().is_empty());
}
