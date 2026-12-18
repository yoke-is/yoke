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
