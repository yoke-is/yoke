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
    // As an earlier version saved it: the plan in the projects file, the key in the Keychain.
    let file = tmp.path().join("projects.json");
    let mut saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    saved["storage"][&id] = serde_json::json!({"environment":"local","tasks":"linear","memories":"markdown","chat":"jsonl"});
    std::fs::write(&file, saved.to_string()).unwrap();
    keychain::set(SERVICE, &id, br#"{"database":"","linear":"key","team":"ENG","team_id":"t","linear_project":"p","endpoint":"","memorystack":"","memorycloud":"","archive":"","username":"","password":""}"#).unwrap();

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
        ] {
            assert!(text.contains(rule), "{text}");
        }
    }
}
