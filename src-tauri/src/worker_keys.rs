//! The keys a deployed Worker calls outside services with. The person saves each one by name for a
//! preview in its Ship tab. The values stay in this Mac's Keychain, one item for each project, and
//! go only to the relay with a deploy of that preview's Worker, as Worker secrets
//! (`site_deploy::Ready::with_keys`). The window gets names, never a value, and
//! `worker-keys.jsonl` records each change by name, with its undo.

use crate::site_deploy::project_of;
use crate::store::Store;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::sync::{Mutex, MutexGuard};

/// Cloudflare's limit for one secret, and the relay's (`MAX_SECRET_BYTES` in `relay/src/deploy.ts`).
const MAX_BYTES: usize = 5 * 1024;
const LOG: &str = "worker-keys.jsonl";
const UNREADABLE: &str = "Couldn't read this Worker's keys from the Keychain.";
pub const NOT_AS_SHOWN: &str = "This changed while the box was open. Check it and save again.";
const UNSAVED: &str = "Couldn't save this Worker's keys to the Keychain.";

/// A project's item is read, changed and written one at a time.
static CHANGING: Mutex<()> = Mutex::new(());

/// Held while a key is changed. `key_asks::decline` takes it too, so Not now and a save can't both win.
pub fn changing() -> MutexGuard<'static, ()> {
    CHANGING.lock().unwrap_or_else(|e| e.into_inner())
}

/// A preview's keys, name → value. It has no `Debug`, so no message can print a value.
#[derive(Default)]
pub struct Keys(pub(crate) BTreeMap<String, String>);

impl Keys {
    pub fn names(&self) -> Vec<String> {
        self.0.keys().cloned().collect()
    }
}

/// Every key value one deploy of preview `id` has read, so what it says can be checked for a key
/// that was removed or replaced while it ran. In memory only, and gone with the deploy.
pub struct Seen {
    id: String,
    values: RefCell<BTreeSet<String>>,
    unreadable: RefCell<Option<String>>,
}

impl Seen {
    /// Starts with the keys saved now. Ones that can't be read are `unreadable`.
    pub fn from_now(id: &str) -> Seen {
        let seen = Seen {
            id: id.into(),
            values: RefCell::default(),
            unreadable: RefCell::default(),
        };
        let _ = seen.read();
        seen
    }

    /// The keys saved now, which are kept with those read before.
    pub fn read(&self) -> Result<Keys, String> {
        let keys = read(&self.id).inspect_err(|why| {
            *self.unreadable.borrow_mut() = Some(why.clone());
        })?;
        self.values.borrow_mut().extend(keys.0.values().cloned());
        Ok(keys)
    }

    /// Why some of the keys couldn't be read, if a read failed.
    pub fn unreadable(&self) -> Option<String> {
        self.unreadable.borrow().clone()
    }

    /// Whether `text` holds any key read, or enough of one to matter.
    pub fn show_in(&self, text: &str) -> bool {
        self.values.borrow().iter().any(|value| shows(value, text))
    }
}

/// The shortest key, or piece of one, looked for: a shorter one could turn up by chance.
pub const FINDABLE: usize = 8;

/// Whether `text` holds `value` or any `FINDABLE` bytes of it in a row, as a cut-off copy would.
/// The `https://` a key can start with is in any link, so alone it doesn't count.
fn shows(value: &str, text: &str) -> bool {
    if value.len() >= FINDABLE && text.contains(value) {
        return true;
    }
    let rest = ["https://", "http://"]
        .iter()
        .find_map(|scheme| value.strip_prefix(scheme))
        .unwrap_or(value);
    let mut parts = rest.as_bytes().windows(FINDABLE);
    parts.any(|part| text.as_bytes().windows(FINDABLE).any(|t| t == part))
}

/// Preview id → its keys: what a project's Keychain item holds, as JSON.
type Project = BTreeMap<String, BTreeMap<String, String>>;

#[cfg(not(test))]
mod vault {
    const SERVICE: &str = "is.yoke.app.worker-keys";

    pub fn get(project: &str) -> Result<Option<Vec<u8>>, i32> {
        crate::keychain::get(SERVICE, project)
    }
    pub fn set(project: &str, bytes: &[u8]) -> Result<(), i32> {
        crate::keychain::set(SERVICE, project, bytes)
    }
    pub fn delete(project: &str) -> Result<(), i32> {
        crate::keychain::delete(SERVICE, project)
    }
}

/// Tests keep items in memory: they never touch the Keychain of whoever runs them.
#[cfg(test)]
pub(crate) mod vault {
    use std::collections::HashMap;
    use std::sync::Mutex;

    static ITEMS: Mutex<Option<HashMap<String, Vec<u8>>>> = Mutex::new(None);

    pub fn get(project: &str) -> Result<Option<Vec<u8>>, i32> {
        let items = ITEMS.lock().unwrap();
        Ok(items.as_ref().and_then(|m| m.get(project).cloned()))
    }
    pub fn set(project: &str, bytes: &[u8]) -> Result<(), i32> {
        let mut items = ITEMS.lock().unwrap();
        items
            .get_or_insert_default()
            .insert(project.into(), bytes.into());
        Ok(())
    }
    pub fn delete(project: &str) -> Result<(), i32> {
        ITEMS
            .lock()
            .unwrap()
            .get_or_insert_default()
            .remove(project);
        Ok(())
    }
}

fn load(project: &str) -> Result<Project, String> {
    match vault::get(project).map_err(|_| UNREADABLE)? {
        // The parser's own error could quote the item, so it is never passed on.
        Some(bytes) => serde_json::from_slice(&bytes).map_err(|_| UNREADABLE.to_string()),
        None => Ok(Project::new()),
    }
}

fn save(project: &str, all: &Project) -> Result<(), String> {
    if all.is_empty() {
        return vault::delete(project).map_err(|_| UNSAVED.into());
    }
    let bytes = serde_json::to_vec(all).map_err(|_| UNSAVED)?;
    vault::set(project, &bytes).map_err(|_| UNSAVED.into())
}

/// The keys saved for preview `id`, with their values: for a deploy only.
pub fn read(id: &str) -> Result<Keys, String> {
    Ok(Keys(load(project_of(id))?.remove(id).unwrap_or_default()))
}

/// The names of the keys saved for preview `id`.
pub fn names(id: &str) -> Result<Vec<String>, String> {
    Ok(read(id)?.names())
}

/// What a change to a preview's keys did, for the owner's window alone.
#[derive(serde::Serialize)]
pub struct Changed {
    pub names: Vec<String>,
    /// The key saved is the one it had. Never logged, nor told to an agent.
    pub same: bool,
    /// Whether an agent's ask for the key was marked.
    pub recorded: bool,
}

/// Save `value` as preview `id`'s key `name`, replacing the one it had. The Worker gets it with
/// the next deploy.
pub fn set(
    store: &Store,
    id: &str,
    name: &str,
    value: &str,
    by: Option<String>,
) -> Result<Vec<String>, String> {
    set_if(store, id, name, value, by, &|_| Ok(())).map(|done| done.names)
}

/// `set`, unless `check` refuses it. It is told whether there is a key to replace, and runs under the
/// lock the key is changed in.
pub fn set_if(
    store: &Store,
    id: &str,
    name: &str,
    value: &str,
    by: Option<String>,
    check: &dyn Fn(bool) -> Result<(), String>,
) -> Result<Changed, String> {
    if !crate::worker_deploy::identifier(name) {
        return Err("Name a key with letters, digits and underscores, starting with a letter or underscore, as the Worker's code reads it (API_KEY).".into());
    }
    let value = value.trim();
    if value.is_empty() {
        return Err("Paste the key first.".into());
    }
    if value.len() > MAX_BYTES {
        return Err("That key is too long: a Worker's key holds at most 5 KB.".into());
    }
    // The name is logged and shown, so a key pasted there too would be.
    if shows(value, name) {
        return Err("The name holds part of the key. Give it a name that doesn't.".into());
    }
    change(store, id, name, Some(value.to_string()), by, check)
}

/// Delete preview `id`'s key `name` from this Mac. The live Worker keeps it until the next deploy.
pub fn remove(
    store: &Store,
    id: &str,
    name: &str,
    by: Option<String>,
) -> Result<Vec<String>, String> {
    change(store, id, name, None, by, &|_| Ok(())).map(|done| done.names)
}

fn change(
    store: &Store,
    id: &str,
    name: &str,
    value: Option<String>,
    by: Option<String>,
    check: &dyn Fn(bool) -> Result<(), String>,
) -> Result<Changed, String> {
    let _changing = changing();
    let project = project_of(id);
    // Asked under the lock `forget_project` takes, so a key never outlives its project.
    store
        .get_project(project)
        .map_err(|_| "This project was removed from Yoke, so its keys weren't changed.")?;
    let mut all = load(project)?;
    let keys = all.entry(id.to_string()).or_default();
    check(keys.contains_key(name))?;
    let adding = value.is_some();
    let same = adding && keys.get(name) == value.as_ref();
    let had = match value {
        Some(value) => keys.insert(name.to_string(), value),
        None => keys.remove(name),
    };
    let names = keys.keys().cloned().collect();
    let (action, undo) = match (adding, had.is_some()) {
        (true, false) => ("added", "remove the key, then deploy again"),
        (true, true) => (
            "replaced",
            "paste the key it had before, then deploy again; Yoke keeps no copy of it",
        ),
        (false, true) => (
            "removed",
            "add the key again, then deploy again; Yoke keeps no copy of it",
        ),
        // Nothing to remove.
        (false, false) => {
            return Ok(Changed {
                names,
                same,
                recorded: false,
            })
        }
    };
    all.retain(|_, keys| !keys.is_empty());
    save(project, &all)?;
    let line = serde_json::json!({
        "at": crate::limit_move::now_secs(), "project": id, "name": name,
        "action": action, "by": by, "undo": undo,
    });
    if log(store, &line).is_err() {
        // Every change is logged, so one that can't be is taken back.
        let keys = all.entry(id.to_string()).or_default();
        match had {
            Some(value) => keys.insert(name.to_string(), value),
            None => keys.remove(name),
        };
        all.retain(|_, keys| !keys.is_empty());
        save(project, &all)?;
        return Err("Couldn't write the log of key changes, so nothing was changed.".into());
    }
    // The key is changed either way. An ask that couldn't be marked stays as it was.
    Ok(Changed {
        names,
        same,
        recorded: crate::key_asks::key_changed(store, id, name, !adding),
    })
}

fn log(store: &Store, line: &serde_json::Value) -> std::io::Result<()> {
    let _guard = store.lock();
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(store.dir().join(LOG))?;
    writeln!(file, "{line}")
}

/// Delete every key of a project Yoke no longer has.
pub fn forget_project(project: &str) -> Result<(), String> {
    let _changing = changing();
    vault::delete(project).map_err(|_| UNSAVED.into())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    const VALUE: &str = "sk_test_only-the-worker-reads-this";

    fn store(id: &str) -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        crate::store::write_json(
            &dir.path().join("projects.json"),
            &serde_json::json!({ "projects": [{
                "id": id, "name": "Shop", "folder": "/tmp/shop", "kitchen": { "host": "local" }
            }] }),
        )
        .unwrap();
        let store = Store::new(dir.path().to_owned());
        assert!(store.get_project(id).is_ok());
        (dir, store)
    }

    /// Every file under `dir` and its name, as one text.
    pub(crate) fn written(dir: &std::path::Path) -> String {
        std::fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|e| match e.path() {
                p if p.is_dir() => format!("{p:?}\n{}", written(&p)),
                p => format!(
                    "{p:?}\n{}",
                    String::from_utf8_lossy(&std::fs::read(&p).unwrap())
                ),
            })
            .collect()
    }

    #[test]
    fn saves_replaces_and_removes_a_key_and_logs_each_by_name_alone() {
        let (dir, store) = store("01KEYSLOG");
        let set = |name: &str, value: &str| set(&store, "01KEYSLOG", name, value, None);
        assert_eq!(set("API_KEY", "old-value-1234").unwrap(), ["API_KEY"]);
        assert_eq!(set("API_KEY", &format!(" {VALUE}\n")).unwrap(), ["API_KEY"]);
        assert_eq!(read("01KEYSLOG").unwrap().0["API_KEY"], VALUE);
        assert_eq!(names("01KEYSLOG").unwrap(), ["API_KEY"]);
        let left = remove(&store, "01KEYSLOG", "API_KEY", Some("Noor Aziz".into())).unwrap();
        assert!(left.is_empty());
        assert_eq!(vault::get("01KEYSLOG"), Ok(None));
        let log = std::fs::read_to_string(dir.path().join("worker-keys.jsonl")).unwrap();
        let actions: Vec<String> = log
            .lines()
            .map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap())
            .map(|l| {
                assert!(l["undo"].as_str().unwrap().contains("deploy again"));
                format!("{} {}", l["action"].as_str().unwrap(), l["name"])
            })
            .collect();
        assert_eq!(
            actions,
            [
                "added \"API_KEY\"",
                "replaced \"API_KEY\"",
                "removed \"API_KEY\""
            ]
        );
        let all = written(dir.path());
        assert!(!all.contains(VALUE) && !all.contains("old-value-1234"));
    }

    #[test]
    fn keeps_each_previews_keys_apart_and_forgets_them_all_with_the_project() {
        let (_dir, store) = store("01KEYSAPART");
        set(&store, "01KEYSAPART", "A", "one", None).unwrap();
        set(&store, "01KEYSAPART.admin", "B", "two", None).unwrap();
        assert_eq!(names("01KEYSAPART").unwrap(), ["A"]);
        assert_eq!(names("01KEYSAPART.admin").unwrap(), ["B"]);
        store
            .remove_project_with_preview_cleanup("01KEYSAPART", "https://relay.example")
            .unwrap();
        assert_eq!(vault::get("01KEYSAPART"), Ok(None));
        // A Save that was on its way when the project went leaves nothing behind.
        assert!(set(&store, "01KEYSAPART", "A", "one", None).is_err());
        assert_eq!(vault::get("01KEYSAPART"), Ok(None));
    }

    #[test]
    fn finds_a_key_or_a_piece_of_it_but_not_any_link() {
        let hook = "https://hooks.example/abc123";
        for text in [hook, "see https://hooks.exa", "at /abc123, or ple/abc123"] {
            assert!(shows(hook, text), "{text}");
        }
        assert!(!shows(
            hook,
            "see https://developers.cloudflare.com/workers"
        ));
        assert!(shows("https://a.co", "see https://a.co"));
        // Only a leading one is set aside: a key with a link inside it counts from its start.
        let json = r#"{"private_key":"MIIEvQIBADANBg","auth_uri":"https://accounts.example"}"#;
        assert!(shows(json, "unexpected MIIEvQIBAD"));
        // Too short to look for: it could be in any text.
        assert!(!shows("abc", "abc"));
    }

    #[test]
    fn refuses_a_name_code_cant_read_and_a_value_cloudflare_wont_take() {
        let (_dir, store) = store("01KEYSBAD");
        for name in ["", "MY-KEY", "1KEY", "A B"] {
            assert!(
                set(&store, "01KEYSBAD", name, VALUE, None).is_err(),
                "{name}"
            );
        }
        assert!(set(&store, "01KEYSBAD", "A", " \n", None).is_err());
        let said = set(
            &store,
            "01KEYSBAD",
            "sk_test_123456",
            "sk_test_123456",
            None,
        )
        .unwrap_err();
        assert!(!said.contains("sk_test_"));
        let long = "x".repeat(5 * 1024 + 1);
        let said = set(&store, "01KEYSBAD", "A", &long, None).unwrap_err();
        assert!(!said.contains("xxx"));
        assert!(set(&store, "01KEYSBAD", "A", &long[1..], None).is_ok());
    }

    #[test]
    fn a_change_that_cant_be_logged_is_taken_back() {
        let (dir, store) = store("01KEYSNOLOG");
        set(&store, "01KEYSNOLOG", "A", "first", None).unwrap();
        std::fs::remove_file(dir.path().join(LOG)).unwrap();
        std::fs::create_dir(dir.path().join(LOG)).unwrap();
        assert!(set(&store, "01KEYSNOLOG", "A", "second", None).is_err());
        assert!(set(&store, "01KEYSNOLOG", "B", "third", None).is_err());
        assert!(remove(&store, "01KEYSNOLOG", "A", None).is_err());
        let kept = read("01KEYSNOLOG").unwrap();
        assert_eq!(kept.names(), ["A"]);
        assert_eq!(kept.0["A"], "first");
    }

    #[test]
    fn an_item_that_cant_be_read_is_an_error_that_quotes_nothing() {
        vault::set(
            "01KEYSTORN",
            format!("{{\"01KEYSTORN\":\"{VALUE}\"").as_bytes(),
        )
        .unwrap();
        let said = names("01KEYSTORN").unwrap_err();
        assert_eq!(said, "Couldn't read this Worker's keys from the Keychain.");
    }
}
