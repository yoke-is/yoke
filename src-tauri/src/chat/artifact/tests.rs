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
}

impl Links for Tracker {
    fn find(&self, _: &str, kind: Kind, named: &str) -> std::result::Result<Target, String> {
        if self.stops_on_find.load(Relaxed) {
            self.stopped.store(true, Relaxed);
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
    t.make_links_with(Arc::new(Tracker {
        stopped: Arc::clone(&stopped),
        stops_on_find: Arc::clone(&stops_on_find),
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
        ("secret", json!({"document": secret}), "looks like it holds"),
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
            "isn't a PNG",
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
        let mut b = b"\x89PNG\r\n\x1a\n".to_vec();
        b.resize(size, 7);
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
