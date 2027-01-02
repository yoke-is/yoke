use super::*;
use crate::store::{KitchenRef, Store};

#[test]
fn old_projects_and_default_choices_stay_local() {
    let tmp = tempfile::tempdir().unwrap();
    let store = Store::new(tmp.path().into());
    let p = store
        .add_project(
            "Old",
            "/old",
            KitchenRef {
                host: "local".into(),
                name: "old".into(),
            },
        )
        .unwrap();
    assert_eq!(store.storage(&p.id).unwrap(), Plan::default());
    let input: Setup =
        serde_json::from_str(r#"{"tasks":"beads","memories":"beads","chat":"jsonl"}"#).unwrap();
    assert!(input.validate().is_ok());
    assert!(!input.plan.remote());
}

#[test]
fn components_are_typed_and_secrets_are_not_project_metadata() {
    for bad in ["linear", "jsonl", "unknown"] {
        assert!(serde_json::from_value::<Setup>(
            serde_json::json!({"tasks":"beads","memories":bad,"chat":"jsonl"})
        )
        .is_err());
    }
    let input: Setup = serde_json::from_str(r#"{"tasks":"linear","memories":"markdown","chat":"postgres","credentials":{"database":"secret","linear":"secret","team":"ENG"}}"#).unwrap();
    assert!(input.plan.postgres());
    let json = serde_json::to_string(&input.plan).unwrap();
    assert!(!json.contains("secret"));
    assert!(!json.contains("ENG"));
    assert!(input.validate().is_err());
}

#[test]
fn a_missing_credential_never_changes_the_selected_backend() {
    let input: Setup =
        serde_json::from_str(r#"{"tasks":"postgres","memories":"beads","chat":"jsonl"}"#).unwrap();
    assert!(input.validate().is_err());
}

#[test]
fn a_new_project_cannot_be_put_on_linear() {
    let input: Setup = serde_json::from_str(
        r#"{"tasks":"linear","memories":"beads","chat":"jsonl","credentials":{"linear":"key","team":"ENG"}}"#,
    )
    .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let err = input.prepare(dir.path(), "new").unwrap_err();
    assert!(err
        .to_string()
        .contains("no longer connects projects to Linear"));
    assert!(keychain::get(SERVICE, "new").unwrap().is_none());
}

thread_local! { static LINEAR: std::cell::RefCell<String> = const { std::cell::RefCell::new(String::new()) }; }
/// Where this test's Linear is: a local stand-in, never the real one.
pub(super) fn linear_api() -> String {
    LINEAR.with_borrow(Clone::clone)
}

/// Puts project `id` on Linear, with Markdown memories, as an earlier version saved it: the plan in
/// the projects file, the key in the Keychain.
fn on_linear(store: &Store, id: &str) {
    let file = store.dir().join("projects.json");
    let mut saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    saved["storage"][id] = serde_json::json!({"environment":"local","tasks":"linear","memories":"markdown","chat":"jsonl"});
    std::fs::write(&file, saved.to_string()).unwrap();
    keychain::set(SERVICE, id, br#"{"database":"","linear":"key","team":"ENG","team_id":"t","linear_project":"p","endpoint":"","memorystack":"","memorycloud":"","archive":"","username":"","password":""}"#).unwrap();
}

/// `on_linear`, on a stand-in that has only an issue ENG-2 with this title and description.
pub(crate) fn with_linear_issue(store: &Store, id: &str, title: &str, description: &str) {
    on_linear(store, id);
    let issue = serde_json::json!({"id":"u1","identifier":"ENG-2","title":title,"description":description,"priority":1,"team":{"id":"t"},"project":{"id":"p"},"state":{"type":"started","name":"Doing"},"labels":{"nodes":[],"pageInfo":{"hasNextPage":false}}});
    let page = serde_json::json!({"data":{"team":{"issues":{"nodes":[issue],"pageInfo":{"hasNextPage":false}}}}});
    let (api, asked) = responses(vec![("200 OK", page.to_string().leak())]);
    LINEAR.set(api);
    // The stand-in stops without anyone to tell what it was asked.
    std::mem::forget(asked);
}

#[test]
fn a_project_already_on_linear_loads_edits_syncs_and_switches_back() {
    use crate::{
        beads::{self, Write},
        bridge::KitchenBridge,
    };
    const ISSUE: &str = r#"{"id":"u1","identifier":"ENG-2","title":"Plan","priority":1,"team":{"id":"t"},"project":{"id":"p"},"state":{"type":"started","name":"Doing"},"labels":{"nodes":[],"pageInfo":{"hasNextPage":false}}}"#;
    fn reply(data: String) -> (&'static str, &'static str) {
        (
            "200 OK",
            Box::leak(format!(r#"{{"data":{data}}}"#).into_boxed_str()),
        )
    }
    let list = || {
        reply(format!(
            r#"{{"team":{{"issues":{{"nodes":[{ISSUE}],"pageInfo":{{"hasNextPage":false}}}}}}}}"#
        ))
    };
    let (api, rx) = responses(vec![
        list(),
        ("500 Internal Server Error", "{}"),
        reply(format!(r#"{{"issue":{ISSUE}}}"#)),
        reply(r#"{"issueUpdate":{"success":true}}"#.into()),
        list(),
    ]);
    LINEAR.set(api);
    let tmp = tempfile::tempdir().unwrap();
    let store = Store::new(tmp.path().into());
    let kitchen = KitchenRef {
        host: "local".into(),
        name: "example".into(),
    };
    let id = store.add_project("Old", "/example", kitchen).unwrap().id;
    on_linear(&store, &id);

    let b = KitchenBridge::open_unresolved(Store::new(tmp.path().into()));
    let p = b.store().get_project(&id).unwrap();
    assert!(brief(b.store(), &p)
        .unwrap()
        .tasks
        .unwrap()
        .contains("Linear team ENG"));
    let mut listed = beads::list(&b, &p).unwrap();
    assert_eq!(listed[0].title, "Plan");
    // As a Postgres list counts them: comments that can't be read are said so.
    listed[0].comment_count = Some(1);
    let times = beads::last_comments_in(&b, &p, &listed, &["ENG-2".into()]);
    assert_eq!(times.get("ENG-2"), Some(&None));
    let key = keychain::get(SERVICE, &id).unwrap().unwrap();
    keychain::delete(SERVICE, &id).unwrap();
    let times = beads::last_comments_in(&b, &p, &listed, &["ENG-2".into()]);
    assert_eq!(times.get("ENG-2"), Some(&None), "nor without its key");
    keychain::set(SERVICE, &id, &key).unwrap();
    let title = Write::Title {
        title: "New plan".into(),
    };
    beads::write(&b, &p, "ENG-2", &title, "Sam").unwrap();
    let synced = beads::sync_project(&b, &id, Tasks::Linear).unwrap();
    assert_eq!((synced.issues, synced.github.is_some()), (1, false));
    let sent: Vec<_> = rx.try_iter().collect();
    assert_eq!(sent.len(), 5);
    assert!(sent.iter().all(|r| r.contains("Authorization: key")));
    assert!(sent[3].contains("issueUpdate") && sent[3].contains("New plan"));

    switch_to_beads(b.store(), &id).unwrap();
    assert_eq!(b.store().storage(&id).unwrap().tasks, Tasks::Beads);
    assert!(keychain::get(SERVICE, &id).unwrap().is_none());
}

// Keep every test (including the opt-in database test) out of the user's Keychain.
pub(super) mod keychain {
    use std::{cell::RefCell, collections::BTreeMap};
    thread_local! { static ITEMS: RefCell<BTreeMap<String,Vec<u8>>> = const { RefCell::new(BTreeMap::new()) }; }
    pub fn set(_: &str, id: &str, bytes: &[u8]) -> Result<(), i32> {
        ITEMS.with_borrow_mut(|m| m.insert(id.into(), bytes.to_vec()));
        Ok(())
    }
    pub fn get(_: &str, id: &str) -> Result<Option<Vec<u8>>, i32> {
        Ok(ITEMS.with_borrow(|m| m.get(id).cloned()))
    }
    pub fn delete(_: &str, id: &str) -> Result<(), i32> {
        ITEMS.with_borrow_mut(|m| m.remove(id));
        Ok(())
    }
}

fn project(store: &Store, input: Setup) -> crate::store::Project {
    let id = crate::store::new_id();
    input.prepare(store.dir(), &id).unwrap();
    store
        .add_with_storage(
            id,
            "Project",
            "/example",
            KitchenRef {
                host: "local".into(),
                name: "example".into(),
            },
            input.plan,
        )
        .unwrap()
}

#[test]
fn markdown_round_trip_and_undo_use_the_projects_own_folder() {
    use crate::{beads, bridge::KitchenBridge};
    let tmp = tempfile::tempdir().unwrap();
    let b = KitchenBridge::open_unresolved(Store::new(tmp.path().into()));
    let input = || Setup {
        plan: Plan {
            memories: Memories::Markdown,
            ..Plan::default()
        },
        ..Setup::default()
    };
    let p = project(b.store(), input());
    let other = project(b.store(), input());
    beads::remember(&b, &p, "format", "Use **bold**", Some(1), "Sam", 60000).unwrap();
    assert!(beads::memories(&b, &other).unwrap().is_empty());
    assert!(beads::remember(&b, &p, "../escape", "No", None, "Sam", 0).is_err());
    let old = beads::forget(&b, &p, "format", "Lee").unwrap();
    assert_eq!(old.said.as_ref().unwrap().by, "Sam");
    assert_eq!(old.priority, Some(1));
    assert_eq!(old.text, "Use **bold**");
    beads::restore(&b, &p, &old, "Lee").unwrap();
    beads::remember(&b, &p, "format", "New", None, "Lee", 120000).unwrap();
    assert!(beads::restore(&b, &p, &old, "Lee").is_err());
    let opened = KitchenBridge::open_unresolved(Store::new(tmp.path().into()));
    let saved = beads::memories(&opened, &p).unwrap();
    assert_eq!(saved[0].text, "New");
    assert_eq!(saved[0].said, old.said);
}

#[test]
fn checks_postgres_tls_and_keeps_invalid_urls_private() {
    let err = pg::config("postgresql://me:secret@db.example.org/test?sslmode=disable").unwrap_err();
    assert!(!err.to_string().contains("secret"));
    let cfg = pg::config("postgresql://me:secret@db.example.org/test").unwrap();
    assert_eq!(cfg.get_ssl_mode(), postgres::config::SslMode::Require);
    assert!(!secure_url("http://example.org"));
    assert!(!secure_url("https://me:secret@example.org"));
    assert!(secure_url("https://example.org/api/v1"));
}

#[test]
#[ignore = "set YOKE_TEST_POSTGRES to a disposable database"]
fn postgres_round_trip() {
    use crate::{
        beads::{self, Write},
        bridge::KitchenBridge,
    };
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let b = KitchenBridge::open_unresolved(Store::new(dir.into()));
    let store = b.store();
    let input = || Setup {
        plan: Plan {
            tasks: Tasks::Postgres,
            memories: Memories::Postgres,
            chat: Chat::Postgres,
            ..Default::default()
        },
        credentials: Credentials {
            database: std::env::var("YOKE_TEST_POSTGRES").unwrap(),
            ..Credentials::default()
        },
    };
    let p = project(store, input());
    let other = project(store, input());
    let mut db = pg::connect(dir, &input().credentials).unwrap();
    let id = &p.id;
    let key:String=db.query_one("INSERT INTO yoke.tasks(project_id, task) VALUES ($1, '{\"title\":\"Plan\"}') RETURNING id",&[id]).unwrap().get(0);
    assert!(beads::list(&b, &other).unwrap().is_empty());
    assert!(beads::show(&b, &other, &key).is_err());
    assert_eq!(beads::list(&b, &p).unwrap()[0].title, "Plan");
    let start = Write::Status {
        status: "in_progress".into(),
    };
    assert!(beads::write(&b, &p, &key, &start, "Lee").is_err());
    beads::write(
        &b,
        &p,
        &key,
        &Write::Assignee {
            assignee: "Sam".into(),
        },
        "Lee",
    )
    .unwrap();
    beads::write(&b, &p, &key, &start, "Lee").unwrap();
    beads::set_priority(&b, &p, &key, 2).unwrap();
    beads::write(
        &b,
        &p,
        &key,
        &Write::Comment {
            text: "What's next?".into(),
        },
        "Lee",
    )
    .unwrap();
    let detail = beads::show(&b, &p, &key).unwrap();
    assert_eq!(detail.bead.status, "in_progress");
    assert_eq!(detail.bead.priority, Some(2));
    assert_eq!(detail.comments[0].text, "What's next?");
    beads::remember(&b, &p, "format", "O'Reilly", Some(2), "Sam", 120000).unwrap();
    assert!(beads::memories(&b, &other).unwrap().is_empty());
    let old = beads::forget(&b, &p, "format", "Lee").unwrap();
    beads::restore(&b, &p, &old, "Lee").unwrap();
    assert_eq!(beads::memories(&b, &p).unwrap(), [old]);
    std::fs::create_dir_all(dir.join("threads")).unwrap();
    let file = dir.join(format!("threads/{id}.jsonl"));
    std::fs::write(&file, "one\ntw").unwrap();
    archive(store, id, &|| true).unwrap();
    let checkpoint = dir.join(format!("chat-archive/{id}.json"));
    assert!(!checkpoint.exists());
    archive(store, id, &|| false).unwrap();
    std::fs::remove_file(&checkpoint).unwrap();
    std::fs::write(&file, "one\ntwo\n").unwrap();
    archive(store, id, &|| false).unwrap();
    archive(store, id, &|| false).unwrap();
    let bytes: Vec<u8> = db
        .query(
            "SELECT events FROM yoke.chat WHERE project_id=$1 ORDER BY byte_offset",
            &[id],
        )
        .unwrap()
        .into_iter()
        .flat_map(|r| r.get::<_, Vec<u8>>(0))
        .collect();
    assert_eq!(bytes, b"one\ntwo\n");
    assert!(!std::fs::read_to_string(dir.join("projects.json"))
        .unwrap()
        .contains("postgresql://"));
    std::fs::write(dir.join(crate::stop::FILE), "{}").unwrap();
    assert!(beads::list(&b, &p).is_err());
    store.remove_project(id).unwrap();
    assert!(keychain::get(SERVICE, id).unwrap().is_none());
    assert_eq!(store.storage(id).unwrap(), Plan::default());
}

#[test]
fn forgetting_a_project_unasked_removes_its_own_keychain_entry_only() {
    let rig = crate::bridge::tests::Rig::new();
    let b = &rig.bridge;
    let plan = Plan {
        chat: Chat::WebDav,
        ..Plan::default()
    };
    // As an add leaves them once `prepare` has saved the credentials.
    for id in ["NEW", "OTHER"] {
        let kitchen = KitchenRef {
            host: "local".into(),
            name: "example".into(),
        };
        b.store()
            .add_with_storage(id.into(), id, &format!("/{id}"), kitchen, plan)
            .unwrap();
        keychain::set(SERVICE, id, b"{}").unwrap();
    }
    // What an add that can't be logged runs.
    crate::project_forget::remove_unasked(b, "NEW").unwrap();
    assert!(keychain::get(SERVICE, "NEW").unwrap().is_none());
    assert!(keychain::get(SERVICE, "OTHER").unwrap().is_some());
}

fn responses(
    replies: Vec<(&'static str, &'static str)>,
) -> (String, std::sync::mpsc::Receiver<String>) {
    use std::io::Write;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let (tx, rx) = std::sync::mpsc::channel();
    // one-shot: a local stand-in with one response per expected request
    std::thread::spawn(move || {
        for (status, body) in replies {
            let (mut stream, _) = listener.accept().unwrap();
            tx.send(crate::relay::read_whole(&mut stream)).unwrap();
            stream
                .write_all(crate::relay::json_reply(status, body).as_bytes())
                .unwrap();
        }
    });
    (base, rx)
}

#[test]
fn memorystack_reads_every_page_and_rejects_a_failed_or_foreign_list() {
    let (endpoint, rx) = responses(vec![
        (
            "200 OK",
            r#"{"success":true,"results":[{"metadata":{"yoke_project":"other"}}],"next_cursor":"abc"}"#,
        ),
        (
            "200 OK",
            r#"{"success":true,"results":[{"id":"m_1","metadata":{"yoke_project":"P","yoke_key":"color"},"content":"Ink"}]}"#,
        ),
        ("200 OK", r#"{"success":false,"results":[]}"#),
    ]);
    let dir = tempfile::tempdir().unwrap();
    let c = Credentials {
        endpoint,
        memorystack: "example".into(),
        ..Default::default()
    };
    let entries = memories::list_stack(dir.path(), "P", &c).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries["color"].1, "Ink");
    let first = rx.recv().unwrap();
    assert!(first.contains("user_id=P") && first.contains("Bearer example"));
    assert!(rx.recv().unwrap().contains("cursor=abc"));
    assert!(memories::list_stack(dir.path(), "P", &c).is_err());
}

#[test]
fn webdav_does_not_checkpoint_an_unconfirmed_write() {
    let (archive_url, rx) = responses(vec![
        ("200 OK", "login"),
        (
            "207 Multi-Status",
            "<d:multistatus><d:collection/></d:multistatus>",
        ),
        ("202 Accepted", ""),
        ("207 Multi-Status", ""),
        ("200 OK", "login"),
        ("200 OK", "login"),
        ("412 Precondition Failed", ""),
        ("200 OK", "event\n"),
    ]);
    let tmp = tempfile::tempdir().unwrap();
    let store = Store::new(tmp.path().into());
    let c = Credentials {
        archive: archive_url,
        username: "sample".into(),
        password: "example".into(),
        ..Credentials::default()
    };
    assert!(chat::check_folder(tmp.path(), &c).is_err());
    chat::check_folder(tmp.path(), &c).unwrap();
    let id = "T";
    let plan = Plan {
        chat: Chat::WebDav,
        ..Plan::default()
    };
    store
        .add_with_storage(
            id.into(),
            "Project",
            "/folder",
            KitchenRef {
                host: "local".into(),
                name: "example".into(),
            },
            plan,
        )
        .unwrap();
    keychain::set(SERVICE, id, &serde_json::to_vec(&c).unwrap()).unwrap();
    std::fs::create_dir_all(tmp.path().join("threads")).unwrap();
    std::fs::write(tmp.path().join("threads/T.jsonl"), "event\n").unwrap();
    let path = tmp.path().join("chat-archive/T.json");
    for _ in 0..3 {
        assert!(archive(&store, id, &|| false).is_err());
        assert!(!path.exists());
    }
    archive(&store, id, &|| false).unwrap();
    assert_eq!(crate::store::read_json::<u64>(&path).unwrap(), Some(6));
    let sent = rx.try_iter().collect::<Vec<_>>();
    assert!(sent[2].starts_with("PUT /T-00000000000000000000.jsonl"));
    assert!(sent[2].contains("If-None-Match: *"));
    assert!(sent[2].ends_with("event\n"));
}

const LINK: &str = "https://yoke.is/support/t/#abc_DEF-123";

/// A line of a chat log, as Yoke writes one of Help's or of a person's in a bot thread.
fn bot_line(role: &str, text: &str) -> String {
    let e = serde_json::json!({"type":"bot","id":"m1","at":1,"alias":"help","role":role,"from":"Help","text":text});
    format!("{e}\n")
}

/// A line of a chat log holding one of the host's iMessages.
fn imessage_line(text: &str) -> String {
    let from = crate::chat::FromImessage {
        chat: "cht_1".into(),
        message: "msg_1".into(),
        sent: None,
    };
    let text = crate::chat::imessage_text(&from, text);
    let e = serde_json::json!({"type":"sent","id":"i","at":1,"to":"T","label":"AP","text":text});
    format!("{e}\n")
}

type Files = std::sync::Arc<std::sync::Mutex<std::collections::BTreeMap<String, String>>>;
/// A WebDAV folder that keeps what it is sent, and each request's first line. A PUT with
/// `If-None-Match` never replaces a file; one with `If-Match` replaces only the version it names.
fn folder() -> (String, Files, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
    use std::io::Write;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let (files, asked) = (Files::default(), std::sync::Arc::default());
    let (kept, seen): (Files, std::sync::Arc<std::sync::Mutex<Vec<String>>>) =
        (files.clone(), std::sync::Arc::clone(&asked));
    // one-shot: a local stand-in that ends with the test
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let request = crate::relay::read_whole(&mut stream);
            let (head, body) = request.split_once("\r\n\r\n").unwrap();
            let line = head.lines().next().unwrap().to_string();
            let name = line.split(' ').nth(1).unwrap()[1..].to_string();
            let header = |k: &str| {
                let mut all = head.lines().filter_map(|l| l.split_once(": "));
                all.find(|h| h.0.eq_ignore_ascii_case(k)).map(|h| h.1)
            };
            let mut kept = kept.lock().unwrap();
            let tag = kept
                .get(&name)
                .map(|f| format!("\"{}\"", f.replace(['"', '\n'], "")));
            let (status, reply) = if line.starts_with("GET") {
                match kept.get(&name) {
                    Some(f) => ("200 OK", f.clone()),
                    None => ("404 Not Found", String::new()),
                }
            } else if header("If-None-Match").is_some() && tag.is_some()
                || header("If-Match").is_some_and(|m| m != "*" && tag.as_deref() != Some(m))
            {
                ("412 Precondition Failed", String::new())
            } else {
                kept.insert(name, body.to_string());
                ("204 No Content", String::new())
            };
            seen.lock().unwrap().push(line);
            let tag = tag.map_or(String::new(), |t| format!("etag: {t}\r\n"));
            let len = reply.len();
            let _ = write!(
                stream,
                "HTTP/1.1 {status}\r\n{tag}content-length: {len}\r\nconnection: close\r\n\r\n{reply}"
            );
        }
    });
    (base, files, asked)
}

/// A project `T` whose chat, `log`, is archived in the folder at `url` up to `checkpoint`.
fn archived(url: String, log: &str, checkpoint: Option<usize>) -> (tempfile::TempDir, Store) {
    let tmp = tempfile::tempdir().unwrap();
    let store = Store::new(tmp.path().into());
    let c = Credentials {
        archive: url,
        username: "sample".into(),
        password: "example".into(),
        ..Credentials::default()
    };
    let kitchen = KitchenRef {
        host: "local".into(),
        name: "example".into(),
    };
    let plan = Plan {
        chat: Chat::WebDav,
        ..Plan::default()
    };
    store
        .add_with_storage("T".into(), "Project", "/folder", kitchen, plan)
        .unwrap();
    keychain::set(SERVICE, "T", &serde_json::to_vec(&c).unwrap()).unwrap();
    for dir in ["threads", "chat-archive"] {
        std::fs::create_dir_all(tmp.path().join(dir)).unwrap();
    }
    std::fs::write(tmp.path().join("threads/T.jsonl"), log).unwrap();
    if let Some(n) = checkpoint {
        std::fs::write(tmp.path().join("chat-archive/T.json"), n.to_string()).unwrap();
    }
    (tmp, store)
}

fn at(offset: usize) -> String {
    format!("T-{offset:020}.jsonl")
}

#[test]
fn ticket_links_archived_earlier_are_taken_out_in_place_once() {
    let (url, files, asked) = folder();
    let help = bot_line("bot", &format!("Filed. Open it: {LINK}"));
    let person = bot_line("user", &format!("Mine is {LINK}"));
    let first = format!("{}{help}", bot_line("user", "Caf\u{e9} is down"));
    let second = format!("{person}{help}");
    let log = format!("{first}{second}");
    let (_tmp, store) = archived(url, &log, Some(log.len()));
    let names = [at(0), at(first.len())];
    for (name, batch) in names.iter().zip([&first, &second]) {
        files.lock().unwrap().insert(name.clone(), batch.clone());
    }
    archive(&store, "T", &|| true).unwrap();
    assert!(asked.lock().unwrap().is_empty(), "nothing under Stop");
    archive(&store, "T", &|| false).unwrap();
    let kept = files.lock().unwrap().clone();
    assert_eq!(kept.keys().cloned().collect::<Vec<_>>(), names);
    for (name, was) in names.iter().zip([&first, &second]) {
        let now = &kept[name];
        assert_eq!(now.len(), was.len(), "the next batch's offset still holds");
        for (now, was) in now.lines().zip(was.lines()) {
            assert_eq!(now.len(), was.len());
            let said: serde_json::Value = serde_json::from_str(now).unwrap();
            if said["role"] == "bot" {
                assert_eq!(said["text"], "Filed. Open it: a private link");
            } else {
                assert_eq!(now, was, "a person's words stay");
            }
        }
    }
    let count = asked.lock().unwrap().len();
    archive(&store, "T", &|| false).unwrap();
    assert_eq!(asked.lock().unwrap().len(), count, "read once only");
}

#[test]
fn a_new_copy_never_carries_a_ticket_link() {
    let (url, files, asked) = folder();
    let help = bot_line("bot", &format!("Open it: {LINK}"));
    let (_tmp, store) = archived(url, &help, None);
    archive(&store, "T", &|| false).unwrap();
    let kept = files.lock().unwrap()[&at(0)].clone();
    assert!(!kept.contains("yoke.is/support"), "{kept}");
    assert_eq!(kept.len(), help.len());
    assert_eq!(asked.lock().unwrap().len(), 1, "nothing older to read");
}

#[test]
fn a_new_copy_leaves_out_the_hosts_imessages_and_the_ticket_link_and_counts_the_whole_log() {
    let (url, files, _) = folder();
    let private = imessage_line("private words");
    let help = bot_line("bot", &format!("Open it: {LINK}"));
    let log = format!("{private}{help}");
    let (tmp, store) = archived(url, &log, None);
    archive(&store, "T", &|| false).unwrap();
    let kept = files.lock().unwrap().clone();
    assert_eq!(kept.keys().cloned().collect::<Vec<_>>(), [at(0)]);
    let said: serde_json::Value = serde_json::from_str(&kept[&at(0)]).unwrap();
    assert_eq!(said["text"], "Open it: a private link");
    let checkpoint = tmp.path().join("chat-archive/T.json");
    let copied = crate::store::read_json::<usize>(&checkpoint).unwrap();
    assert_eq!(copied, Some(log.len()));
}

#[test]
fn ticket_links_are_taken_out_of_batches_saved_with_and_without_the_hosts_imessages() {
    let (url, files, asked) = folder();
    let private = imessage_line("private words");
    let help = bot_line("bot", &format!("Open it: {LINK}"));
    let both = format!("{private}{help}");
    let log = both.repeat(3);
    let (_tmp, store) = archived(url, &log, Some(log.len()));
    // The first was saved whole by an earlier Yoke, the other two without the iMessage.
    for (n, batch) in [&both, &help, &help].into_iter().enumerate() {
        let name = at(n * both.len());
        files.lock().unwrap().insert(name, batch.clone());
    }
    archive(&store, "T", &|| false).unwrap();
    let kept = files.lock().unwrap().clone();
    assert_eq!(kept.len(), 3);
    for (name, now) in &kept {
        assert!(!now.contains("yoke.is/support"), "{name}: {now}");
        assert!(now.contains("Open it: a private link"), "{name}: {now}");
    }
    assert_eq!(kept[&at(0)].len(), both.len());
    assert_eq!(kept[&at(both.len())].len(), help.len());
    let count = asked.lock().unwrap().len();
    archive(&store, "T", &|| false).unwrap();
    assert_eq!(asked.lock().unwrap().len(), count, "read once only");
}

#[test]
fn ticket_links_are_looked_for_past_a_gap_of_only_the_hosts_imessages() {
    let (url, files, _) = folder();
    let private = imessage_line("private words");
    let help = bot_line("bot", &format!("Open it: {LINK}"));
    // Nothing was saved for the first iMessage after `help`. The second went with the next batch.
    let log = format!("{help}{private}{private}{help}{private}");
    let (tmp, store) = archived(url, &log, Some(log.len()));
    let names = [at(0), at(help.len() + private.len())];
    for name in &names {
        files.lock().unwrap().insert(name.clone(), help.clone());
    }
    archive(&store, "T", &|| false).unwrap();
    let kept = files.lock().unwrap().clone();
    assert_eq!(kept.keys().cloned().collect::<Vec<_>>(), names);
    for (name, now) in &kept {
        assert!(!now.contains("yoke.is/support"), "{name}: {now}");
    }
    let looked = tmp.path().join("chat-archive/T.ticket-links.json");
    let looked: serde_json::Value = crate::store::read_json(&looked).unwrap().unwrap();
    assert_eq!(looked["at"], log.len(), "the last iMessage is passed too");
}

#[test]
fn a_copy_saved_just_before_a_crash_is_acknowledged_with_its_link_and_then_cleaned() {
    let (url, files, _) = folder();
    let help = bot_line("bot", &format!("Open it: {LINK}"));
    let (tmp, store) = archived(url, &help, None);
    files.lock().unwrap().insert(at(0), help.clone());
    archive(&store, "T", &|| false).unwrap();
    let checkpoint = tmp.path().join("chat-archive/T.json");
    let saved = crate::store::read_json::<usize>(&checkpoint).unwrap();
    assert_eq!(saved, Some(help.len()));
    assert!(!files.lock().unwrap()[&at(0)].contains("yoke.is/support"));
}

#[test]
fn an_archive_keeps_up_when_the_links_were_already_moved_out_of_this_macs_log() {
    let (url, files, _) = folder();
    let old = bot_line("bot", &format!("Open it: {LINK} {}", "x".repeat(70_000)));
    let late = bot_line("bot", &format!("And {LINK}"));
    let log = format!("{old}{late}");
    let (tmp, store) = archived(url, &log, Some(old.len()));
    // The second batch was saved just before a crash, so the checkpoint doesn't count it.
    for (offset, batch) in [(0, &old), (old.len(), &late)] {
        files.lock().unwrap().insert(at(offset), batch.clone());
    }
    crate::help_tickets::clean_threads(tmp.path());
    archive(&store, "T", &|| false).unwrap();
    let kept: String = files.lock().unwrap().values().cloned().collect();
    assert!(!kept.contains("yoke.is/support"));
    let local = std::fs::read_to_string(tmp.path().join("threads/T.jsonl")).unwrap();
    assert!(kept == local, "the archive holds what this Mac's log does");
    let checkpoint = tmp.path().join("chat-archive/T.json");
    let copied = crate::store::read_json::<usize>(&checkpoint).unwrap();
    assert_eq!(copied, Some(log.len()));
}

#[test]
fn an_archive_that_isnt_this_macs_log_is_never_written_over() {
    let (url, files, asked) = folder();
    let help = bot_line("bot", &format!("Open it: {LINK}"));
    let (_tmp, store) = archived(url, &help, Some(help.len()));
    for other in ["<html>Sign in</html>".to_string(), help.repeat(2)] {
        files.lock().unwrap().insert(at(0), other.clone());
        assert!(archive(&store, "T", &|| false).is_err());
        assert_eq!(files.lock().unwrap()[&at(0)], other);
    }
    assert!(asked.lock().unwrap().iter().all(|r| r.starts_with("GET")));
}

#[test]
fn the_hosts_imessages_and_their_answers_stay_out_of_the_chat_archive() {
    let (archive_url, rx) = responses(vec![("201 Created", ""), ("201 Created", "")]);
    let tmp = tempfile::tempdir().unwrap();
    let store = Store::new(tmp.path().into());
    let c = Credentials {
        archive: archive_url,
        username: "sample".into(),
        password: "example".into(),
        ..Credentials::default()
    };
    let id = "I";
    let plan = Plan {
        chat: Chat::WebDav,
        ..Plan::default()
    };
    store
        .add_with_storage(
            id.into(),
            "Project",
            "/folder",
            KitchenRef {
                host: "local".into(),
                name: "example".into(),
            },
            plan,
        )
        .unwrap();
    keychain::set(SERVICE, id, &serde_json::to_vec(&c).unwrap()).unwrap();
    std::fs::create_dir_all(tmp.path().join("threads")).unwrap();
    let from = crate::chat::FromImessage {
        chat: "cht_1".into(),
        message: "msg_1".into(),
        sent: None,
    };
    let line = |v: serde_json::Value| format!("{v}\n");
    let public = line(
        serde_json::json!({"type":"posted","id":"p","at":1,"file":"p.md","text":"Public update"}),
    );
    let private = line(
        serde_json::json!({"type":"sent","id":"i","at":2,"to":"I","label":"AP",
        "text": crate::chat::imessage_text(&from, "private words")}),
    );
    let answer = line(
        serde_json::json!({"type":"reply","id":"i","at":3,"file":"i.md","seq":null,
        "is_final":true,"text":"private answer"}),
    );
    // Yoke's note that one didn't reach the lead stays here too.
    let note = line(
        serde_json::json!({"type":"sent","id":"n","at":3,"to":"I","label":"",
        "author":{"name":"Yoke","role":"notice"},
        "text": crate::chat::imessage_undelivered_text(Some("2026-12-21T02:00:00Z"), None)}),
    );
    let later =
        line(serde_json::json!({"type":"posted","id":"q","at":4,"file":"q.md","text":"Later"}));
    let all = format!("{public}{private}{answer}{note}{later}");
    std::fs::write(tmp.path().join("threads/I.jsonl"), &all).unwrap();
    archive(&store, id, &|| false).unwrap();
    let path = tmp.path().join("chat-archive/I.json");
    assert_eq!(
        crate::store::read_json::<u64>(&path).unwrap(),
        Some(all.len() as u64),
        "the whole log counts as copied"
    );
    let put = rx.try_iter().collect::<Vec<_>>();
    assert_eq!(put.len(), 1, "{put:?}");
    assert!(put[0].ends_with(&format!("{public}{later}")), "{}", put[0]);
    assert!(!put[0].contains("private"), "{}", put[0]);
    assert!(!put[0].contains("reach the lead"), "{}", put[0]);
    // Only host-only lines new since: nothing goes, and the checkpoint still moves on.
    let more = line(
        serde_json::json!({"type":"reply","id":"i","at":5,"file":"i.md","seq":1,
        "is_final":false,"text":"private progress"}),
    );
    std::fs::write(tmp.path().join("threads/I.jsonl"), format!("{all}{more}")).unwrap();
    archive(&store, id, &|| false).unwrap();
    assert_eq!(
        crate::store::read_json::<u64>(&path).unwrap(),
        Some((all.len() + more.len()) as u64)
    );
    assert!(rx.try_iter().next().is_none());
    // Nor does the line that says it was asked again, Yoke's notes about it (that nobody took it,
    // that its arrival wasn't confirmed), a reaction to it or what came of sending it, each alone in
    // its batch.
    let again =
        line(serde_json::json!({"type":"asked_again","id":"i","at":6,"resent":false,"ticket":"t"}));
    let peer = |name: &str| serde_json::json!({"name":name,"project":"I"});
    let waits = line(
        serde_json::json!({"type":"agent_chat","id":"w","at":7,"from":peer("Yoke"),
        "to":peer("you"),"text":"Not picked up: private words","reply_to":"i"}),
    );
    let reacted = line(
        serde_json::json!({"type":"reaction","id":"e","at":8,"target":"reply|i|i.md","emoji":"👍",
        "on":true}),
    );
    let came = line(
        serde_json::json!({"type":"delivery","id":"i","at":9,"attempt":1,"state":"queued","ticket":"t"}),
    );
    let unsure = line(
        serde_json::json!({"type":"posted","id":"u","at":10,"file":"send-unconfirmed-i.md",
        "text":"Yoke couldn't confirm that AP got this message."}),
    );
    let mut log = format!("{all}{more}");
    for new in [again, waits, reacted, came, unsure] {
        serde_json::from_str::<crate::chat::Event>(&new).unwrap();
        log.push_str(&new);
        std::fs::write(tmp.path().join("threads/I.jsonl"), &log).unwrap();
        archive(&store, id, &|| false).unwrap();
        assert_eq!(
            crate::store::read_json::<u64>(&path).unwrap(),
            Some(log.len() as u64)
        );
        assert!(rx.try_iter().next().is_none(), "{new}");
    }
}

#[test]
fn every_environment_round_trips_cloud_providers_without_keys() {
    for env in ["local", "staging", "prod"] {
        let raw = serde_json::json!({"environment":env,"tasks":"linear","memories":"memorycloud","chat":"webdav"});
        let plan: Plan = serde_json::from_value(raw.clone()).unwrap();
        assert!(plan.remote());
        assert_eq!(serde_json::to_value(plan).unwrap(), raw);
    }
}

#[test]
fn live_stop_refuses_remote_work_without_a_marker() {
    let dir = tempfile::tempdir().unwrap();
    let stop = std::sync::Arc::new(crate::stop::Stop::load(dir.path()));
    assert!(running_with(dir.path(), Some(&stop)).is_ok());
    stop.stop("test");
    let missing = dir.path().join("no-marker");
    assert!(running_with(&missing, Some(&stop)).is_err());
}

#[test]
fn previous_memory_destination_cannot_mutate_the_new_one() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path().into());
    let p = project(&store, Setup::default());
    store
        .with_memory(&p.id, Memories::Beads, || {
            change_memory(
                &store,
                &p.id,
                serde_json::from_str(r#"{"provider":"markdown"}"#).unwrap(),
            )
        })
        .unwrap();
    assert!(store
        .with_memory::<()>(&p.id, Memories::Beads, || panic!("stale provider"))
        .is_err());
    store
        .with_memory(&p.id, Memories::Markdown, || Ok(()))
        .unwrap();
}

#[test]
fn forgetting_a_project_never_reopens_the_default_memory_store() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path().into());
    let p = project(&store, Setup::default());
    store.remove_project(&p.id).unwrap();
    assert!(store
        .with_memory::<()>(&p.id, Memories::Beads, || panic!("project was removed"))
        .is_err());
}

#[test]
fn a_local_beads_project_saves_memories_on_its_server_once_bd_says_it_moved() {
    let tmp = tempfile::tempdir().unwrap();
    let store = Store::new(tmp.path().join("app"));
    let folder = tmp.path().join("work");
    std::fs::create_dir_all(folder.join(".beads")).unwrap();
    let p = store
        .add_project(
            "Moved",
            folder.to_str().unwrap(),
            KitchenRef {
                host: "local".into(),
                name: "moved".into(),
            },
        )
        .unwrap();
    assert!(!brief(&store, &p).unwrap().server_memory);
    std::fs::write(
        folder.join(".beads/config.yaml"),
        format!("{}\n", crate::project_tasks::LOCK),
    )
    .unwrap();
    let moved = brief(&store, &p).unwrap();
    assert!(moved.server_memory);
    assert_eq!(moved.memories, None);
}

#[test]
fn claim_text_outside_beads_states_the_rule_beads_projects_follow() {
    use crate::beads::{clear_to_take, Bead};
    let tmp = tempfile::tempdir().unwrap();
    let store = Store::new(tmp.path().into());
    let p = store
        .add_with_storage(
            crate::store::new_id(),
            "Project",
            "/example",
            KitchenRef {
                host: "local".into(),
                name: "example".into(),
            },
            Plan {
                tasks: Tasks::Postgres,
                ..Default::default()
            },
        )
        .unwrap();
    let words = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
    let postgres = words(&brief(&store, &p).unwrap().tasks.unwrap());
    let linear = words(&linear_tasks("ENG"));
    assert!(
        postgres.contains(
            "priority (0 to 4), assignee and parent (the id of the task or epic it is under, if any) in the task JSON object."
        ),
        "{postgres}"
    );
    assert!(postgres.contains("Claim with a conditional update only if unassigned."));
    assert!(linear.contains("Claim an issue only if unassigned."));
    assert!(linear.ends_with("A completed or canceled issue counts as closed."));

    // Each case the rule keeps from an agent, beside the words that say so.
    let beads = |json: serde_json::Value| -> Vec<Bead> { serde_json::from_value(json).unwrap() };
    let split = |child: &str| {
        beads(serde_json::json!([
            {"id": "t", "status": "open"},
            {"id": "c", "status": child, "parent": "t"}
        ]))
    };
    let held = beads(serde_json::json!([
        {"id": "t", "status": "open", "parent": "e"},
        {"id": "e", "status": "open", "parent": "top"},
        {"id": "top", "status": "open", "labels": ["one-reading"]}
    ]));
    for open in ["open", "in_progress", "blocked"] {
        assert!(!clear_to_take(&split(open)[0], &split(open)), "{open}");
    }
    assert!(clear_to_take(&split("closed")[0], &split("closed")));
    assert!(!clear_to_take(&held[0], &held));
    assert!(!clear_to_take(&held[2], &held));
    for text in [&postgres, &linear] {
        for rule in [
            "Never claim a task that has a child task (one whose parent is it) not yet closed: what is left of it is in its children.",
            "Never claim one labelled one-reading, or one with a task or epic above it, at any level, labelled so.",
            "Only this last rule can be lifted: by a person telling you to do that task, or, for needs-access alone, by a ticket to you when you have the access.",
        ] {
            assert!(text.contains(rule), "{text}");
        }
        let skips = text
            .split_once("Never claim one labelled any of: ")
            .and_then(|(_, rest)| rest.split_once('.'))
            .map(|(labels, _)| labels.split(", ").collect::<Vec<_>>())
            .unwrap_or_default();
        for label in crate::preamble::PULL_SKIPS.split(',') {
            assert!(skips.contains(&label), "{label}: {text}");
        }
    }
}

#[test]
fn memory_stack_cannot_be_connected_and_a_project_on_it_can_go_back() {
    for provider in ["memorycloud", "memorystack"] {
        let setup: Setup = serde_json::from_value(serde_json::json!({
            "tasks": "beads", "memories": provider, "chat": "jsonl",
            "credentials": {"memorycloud": "k", "memorystack": "k", "endpoint": "https://m.test/api/v1"}
        }))
        .unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let refusal = setup.prepare(tmp.path(), "P").unwrap_err().to_string();
        assert!(refusal.contains(NO_STACK), "{refusal}");
        let store = Store::new(tmp.path().into());
        store
            .add_with_storage(
                "P".into(),
                "Project",
                "/folder",
                KitchenRef {
                    host: "local".into(),
                    name: "example".into(),
                },
                Plan::default(),
            )
            .unwrap();
        let choice = |to: &str| -> MemoryChoice {
            serde_json::from_value(serde_json::json!({ "provider": to })).unwrap()
        };
        for (to, why) in [
            (provider, NO_STACK),
            (
                "postgres",
                "Saved memories can only move to Beads or Markdown.",
            ),
        ] {
            let refusal = change_memory(&store, "P", choice(to)).unwrap_err();
            assert!(refusal.to_string().contains(why), "{refusal}");
        }
        assert_eq!(store.storage("P").unwrap().memories, Memories::Beads);
    }
    let tmp = tempfile::tempdir().unwrap();
    let store = Store::new(tmp.path().into());
    let id = "memory-stack-goes-back";
    store
        .add_with_storage(
            id.into(),
            "Project",
            "/folder",
            KitchenRef {
                host: "local".into(),
                name: "example".into(),
            },
            Plan {
                memories: Memories::MemoryCloud,
                ..Plan::default()
            },
        )
        .unwrap();
    let c = Credentials {
        memorycloud: "k".into(),
        ..Credentials::default()
    };
    keychain::set(SERVICE, id, &serde_json::to_vec(&c).unwrap()).unwrap();
    let back = serde_json::from_value(serde_json::json!({ "provider": "beads" })).unwrap();
    change_memory(&store, id, back).unwrap();
    assert_eq!(store.storage(id).unwrap().memories, Memories::Beads);
}
