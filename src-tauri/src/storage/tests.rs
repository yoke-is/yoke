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
    let input: Setup =
        serde_json::from_str(r#"{"tasks":"linear","memories":"beads","chat":"jsonl"}"#).unwrap();
    assert!(input.validate().is_err());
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

fn project(store: &Store, mut input: Setup) -> crate::store::Project {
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
fn memorystack_imports_edits_and_deletes_only_verified_records() {
    let empty = ("200 OK", r#"{"success":true,"results":[]}"#);
    let one = (
        "200 OK",
        r#"{"success":true,"results":[{"id":"m_1","metadata":{"yoke_project":"P","yoke_key":"color"},"content":"Ink"}]}"#,
    );
    let (endpoint, rx) = responses(vec![
        empty,
        ("200 OK", r#"{"success":true,"imported":1,"failed":0}"#),
        empty,
        ("200 OK", r#"{"success":true,"imported":0,"failed":1}"#),
        one,
        ("200 OK", r#"{"success":true}"#),
        one, // a restore conflict stops before any write
        one,
        ("200 OK", r#"{"success":true}"#),
        empty, // deleting a missing key stops before any write
    ]);
    let tmp = tempfile::tempdir().unwrap();
    let store = Store::new(tmp.path().into());
    let id = "P";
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
                memories: Memories::MemoryStack,
                ..Plan::default()
            },
        )
        .unwrap();
    let c = Credentials {
        endpoint,
        memorystack: "example".into(),
        ..Default::default()
    };
    keychain::set(SERVICE, id, &serde_json::to_vec(&c).unwrap()).unwrap();
    assert!(save_memory(&store, id, "color", "Ink", false).unwrap());
    assert!(save_memory(&store, id, "color", "Ink", false).is_err());
    assert!(save_memory(&store, id, "color", "Blue", false).unwrap());
    assert!(save_memory(&store, id, "color", "Blue", true).is_err());
    assert!(delete_memory(&store, id, "color").unwrap());
    assert!(delete_memory(&store, id, "color").is_err());
    let sent: Vec<String> = rx.try_iter().collect();
    assert_eq!(sent.len(), 10);
    assert!(sent[1].starts_with("POST /memories/import"));
    for needle in [
        r#""user_id":"P""#,
        r#""yoke_key":"color""#,
        "Bearer example",
    ] {
        assert!(sent[1].contains(needle), "{needle}");
    }
    assert!(sent[5].starts_with("PATCH /memories/m_1"));
    assert!(sent[8].starts_with("DELETE /memories/m_1"));
    for listed in [0, 2, 4, 6, 7, 9] {
        assert!(sent[listed].starts_with("GET /memories?"), "{listed}");
    }
}

#[test]
fn memory_provider_matrix_guards_connect_rekey_and_disconnect() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path().into());
    let choice = |s: &str| serde_json::from_str::<MemoryChoice>(s).unwrap();
    let hosted = |id: &str, memories, credentials: &Credentials| {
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
                    memories,
                    tasks: Tasks::Postgres,
                    ..Plan::default()
                },
            )
            .unwrap();
        keychain::set(SERVICE, id, &serde_json::to_vec(credentials).unwrap()).unwrap();
    };
    let p = project(&store, Setup::default());
    assert!(change_memory(&store, &p.id, choice(r#"{"provider":"postgres"}"#)).is_err());
    hosted(
        "stacked",
        Memories::MemoryStack,
        &Credentials {
            database: "postgresql://localhost/x".into(),
            endpoint: "https://ms.example/api/v1".into(),
            memorystack: "sk\u{5f}fixture".into(),
            ..Default::default()
        },
    );
    hosted(
        "clouded",
        Memories::MemoryCloud,
        &Credentials {
            memorycloud: "fixture".into(),
            ..Default::default()
        },
    );
    // Hosted-to-hosted moves and the hosted re-key are refused whatever is supplied.
    for (id, to) in [
        ("clouded", "memorycloud"),
        ("clouded", "memorystack"),
        ("stacked", "memorycloud"),
    ] {
        let full = format!(
            r#"{{"provider":"{to}","memorycloud":"k","endpoint":"https://ms.example/api/v1","memorystack":"k"}}"#
        );
        let err = change_memory(&store, id, choice(&full)).unwrap_err();
        assert!(
            err.to_string().contains("remote memory provider"),
            "{id} -> {to}"
        );
    }
    // Validation precedes any network call; an empty re-key cannot wipe a working connection.
    for body in [
        r#"{"provider":"memorystack"}"#,
        r#"{"provider":"memorystack","endpoint":"http://127.0.0.1:9","memorystack":"k"}"#,
    ] {
        let err = change_memory(&store, &p.id, choice(body)).unwrap_err();
        assert!(err.to_string().contains("HTTPS"));
        assert!(change_memory(&store, "stacked", choice(body)).is_err());
    }
    // A failed probe leaves the plan and Keychain untouched.
    let probe = r#"{"provider":"memorystack","endpoint":"https://127.0.0.1:9","memorystack":"k"}"#;
    assert!(change_memory(&store, &p.id, choice(probe)).is_err());
    assert_eq!(store.storage(&p.id).unwrap().memories, Memories::Beads);
    assert!(keychain::get(SERVICE, &p.id).unwrap().is_none());
    assert!(change_memory(&store, "stacked", choice(probe)).is_err());
    let kept: Credentials =
        serde_json::from_slice(&keychain::get(SERVICE, "stacked").unwrap().unwrap()).unwrap();
    assert_eq!(kept.endpoint, "https://ms.example/api/v1");
    // Disconnecting clears only MemoryStack's fields and logs the change without the key.
    change_memory(&store, "stacked", choice(r#"{"provider":"beads"}"#)).unwrap();
    assert_eq!(store.storage("stacked").unwrap().memories, Memories::Beads);
    let left: Credentials =
        serde_json::from_slice(&keychain::get(SERVICE, "stacked").unwrap().unwrap()).unwrap();
    assert_eq!(left.database, "postgresql://localhost/x");
    assert!(left.endpoint.is_empty() && left.memorystack.is_empty());
    let file = std::fs::read_to_string(dir.path().join("projects.json")).unwrap();
    assert!(file.contains("memory_changes"));
    assert!(file.contains("memorystack"));
    assert!(!file.contains("fixture"));
    // A re-key logs its own entry even though the provider enum is unchanged.
    store.change_storage("stacked", Ok, |_, save| Ok(save()?), true).unwrap();
    let text = std::fs::read_to_string(dir.path().join("projects.json")).unwrap();
    let logged: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(logged["memory_changes"]["stacked"].as_array().unwrap().len(), 2);
    // A window that still believes the old provider is refused.
    assert!(store
        .with_memory::<()>("stacked", Memories::MemoryStack, || panic!(
            "stale provider"
        ))
        .is_err());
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
