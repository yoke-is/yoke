//! Durable before/after records for organization configuration. Undo never deletes a moment;
//! a newly created definition is disabled, and a previous live version can be restored.

use super::{moment_path, write, Api, Definition, Journal, Moment, SYNC};
use serde::{Deserialize, Serialize};
use std::fs::{File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static TEMP: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "state", content = "moment", rename_all = "snake_case")]
pub enum Original {
    Missing,
    Existing(Box<Moment>),
}

impl Original {
    fn from_before(before: Option<&Moment>) -> Self {
        before
            .cloned()
            .map(|moment| Self::Existing(Box::new(moment)))
            .unwrap_or(Self::Missing)
    }
    fn moment(&self) -> Option<&Moment> {
        match self {
            Self::Missing => None,
            Self::Existing(moment) => Some(moment),
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Entry {
    pub name: String,
    pub by: String,
    pub at: u64,
    pub before: Option<Moment>,
    #[serde(default)]
    pub original: Option<Original>,
    pub desired: Definition,
    pub after: Option<Moment>,
    pub complete: bool,
    pub undone: bool,
    pub superseded: bool,
    pub undoing: bool,
}

#[derive(Clone, Deserialize, Serialize)]
struct Preference {
    by: String,
    at: u64,
    automatic: bool,
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct SetupFailure {
    pub desired: String,
    pub observed: String,
    pub message: String,
    at: u64,
}

impl SetupFailure {
    pub fn recent(&self) -> bool {
        let current = now();
        current >= self.at && current - self.at < 5 * 60 * 1000
    }
}

#[derive(Clone, Deserialize, Serialize)]
struct History {
    version: u32,
    automatic: bool,
    entries: Vec<Entry>,
    #[serde(default)]
    preferences: Vec<Preference>,
    #[serde(default)]
    failure: Option<SetupFailure>,
}

pub struct FileJournal {
    path: PathBuf,
    actor: String,
    history: History,
    // Keep the lock file: unlinking it would let a second process lock a different inode.
    _lock: File,
}

/// A dry run has no journal writes, and cannot accidentally authorize a mutation.
pub struct Preview;
impl Journal for Preview {
    fn begin(&mut self, _: Option<&Moment>, _: &Definition) -> Result<usize, String> {
        Err("A preview cannot change moments.".into())
    }
    fn record(&mut self, _: usize, _: &Moment, _: bool) -> Result<(), String> {
        Err("A preview cannot change moments.".into())
    }
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl FileJournal {
    pub fn open(path: &Path, actor: &str) -> Result<Self, String> {
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .ok_or("Couldn't open the moment setup history.")?;
        std::fs::create_dir_all(parent).map_err(|_| "Couldn't open the moment setup history.")?;
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let lock = options
            .open(path.with_extension("lock"))
            .map_err(|_| "Couldn't lock the moment setup history.")?;
        lock.try_lock()
            .map_err(|_| "Moment setup is already running, or its history couldn't be locked.")?;
        let history = match std::fs::read(path) {
            Ok(bytes) => serde_json::from_slice::<History>(&bytes)
                .map_err(|_| "The moment setup history couldn't be read. It was left unchanged.")?,
            Err(e) if e.kind() == ErrorKind::NotFound => History {
                version: 1,
                automatic: true,
                entries: vec![],
                preferences: vec![],
                failure: None,
            },
            Err(_) => {
                return Err(
                    "The moment setup history couldn't be read. It was left unchanged.".into(),
                )
            }
        };
        if history.version != 1 {
            return Err("The moment setup history has an unsupported version.".into());
        }
        Ok(Self {
            path: path.into(),
            actor: actor.into(),
            history,
            _lock: lock,
        })
    }

    fn save(&self) -> Result<(), String> {
        let temporary = self.path.with_extension(format!(
            "{}.{}.tmp",
            std::process::id(),
            TEMP.fetch_add(1, Ordering::Relaxed)
        ));
        self.save_to(&temporary)
    }

    fn save_to(&self, temporary: &Path) -> Result<(), String> {
        let mut created = false;
        let result = (|| -> Result<(), Box<dyn std::error::Error>> {
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(temporary)?;
            created = true;
            file.write_all(&serde_json::to_vec_pretty(&self.history)?)?;
            file.write_all(b"\n")?;
            file.sync_all()?;
            std::fs::rename(temporary, &self.path)?;
            Ok(())
        })();
        if result.is_err() && created {
            let _ = std::fs::remove_file(temporary);
        }
        result.map_err(|_| "Couldn't save the moment setup history. Setup stopped.".into())
    }

    fn mutate(&mut self, edit: impl FnOnce(&mut History)) -> Result<(), String> {
        let previous = self.history.clone();
        edit(&mut self.history);
        if let Err(error) = self.save() {
            self.history = previous;
            return Err(error);
        }
        Ok(())
    }

    fn set_automatic(&mut self, automatic: bool) -> Result<(), String> {
        if self.history.automatic == automatic {
            return Ok(());
        }
        let by = self.actor.clone();
        self.mutate(|history| {
            history.automatic = automatic;
            history.preferences.push(Preference {
                by,
                at: now(),
                automatic,
            });
        })
    }

    pub fn entries(&self) -> &[Entry] {
        &self.history.entries
    }

    pub(super) fn failure(&self) -> Option<&SetupFailure> {
        self.history.failure.as_ref()
    }

    pub(super) fn record_failure(
        &mut self,
        desired: String,
        observed: String,
        message: Option<String>,
    ) -> Result<(), String> {
        if message.is_none() && self.history.failure.is_none() {
            return Ok(());
        }
        self.mutate(|history| {
            history.failure = message.map(|message| SetupFailure {
                desired,
                observed,
                message,
                at: now(),
            });
        })
    }
    pub fn automatic(&self) -> bool {
        self.history.automatic
    }
    pub fn can_undo(&self) -> bool {
        self.history
            .entries
            .iter()
            .any(|e| !e.undone && !e.superseded && e.after.is_some())
    }

    pub fn resume(&mut self) -> Result<(), String> {
        self.set_automatic(true)
    }
}

impl Journal for FileJournal {
    fn enabled(&self) -> bool {
        self.history.automatic
    }

    fn begin(&mut self, before: Option<&Moment>, desired: &Definition) -> Result<usize, String> {
        if let Some(index) = self.history.entries.iter().rposition(|e| {
            e.name == desired.name
                && e.desired == *desired
                && !e.complete
                && !e.undone
                && !e.superseded
                && !e.undoing
        }) {
            let entry = &self.history.entries[index];
            if let (Some(previous), Some(current)) =
                (entry.after.as_ref().or(entry.before.as_ref()), before)
            {
                if previous.id != current.id {
                    return Err("The moment changed since setup began. It was left alone.".into());
                }
            }
            return Ok(index);
        }
        let original = self
            .history
            .entries
            .iter()
            .rfind(|entry| {
                !entry.undone
                    && !entry.superseded
                    && entry.after.is_some()
                    && entry.after.as_ref() == before
            })
            .map(|entry| {
                entry
                    .original
                    .clone()
                    .unwrap_or_else(|| Original::from_before(entry.before.as_ref()))
            })
            .unwrap_or_else(|| Original::from_before(before));
        let actor = self.actor.clone();
        self.mutate(|history| {
            for entry in history
                .entries
                .iter_mut()
                .filter(|e| e.name == desired.name)
            {
                entry.superseded = true;
            }
            history.entries.push(Entry {
                name: desired.name.clone(),
                by: actor,
                at: now(),
                before: before.cloned(),
                original: Some(original),
                desired: desired.clone(),
                after: None,
                complete: false,
                undone: false,
                superseded: false,
                undoing: false,
            });
        })?;
        Ok(self.history.entries.len() - 1)
    }

    fn record(&mut self, index: usize, after: &Moment, complete: bool) -> Result<(), String> {
        moment_path(after)?;
        let entry = self
            .history
            .entries
            .get(index)
            .ok_or("No moment setup record exists.")?;
        if entry.name != after.definition.name
            || entry
                .after
                .as_ref()
                .or(entry.before.as_ref())
                .is_some_and(|m| m.id != after.id)
        {
            return Err("Sparkle returned a different moment. Setup stopped.".into());
        }
        self.mutate(|history| {
            history.entries[index].after = Some(after.clone());
            history.entries[index].complete = complete;
        })
    }

    fn reconcile(&mut self, current: &Moment) -> Result<(), String> {
        if let Some(index) = self.history.entries.iter().rposition(|e| {
            !e.complete
                && !e.undone
                && !e.superseded
                && !e.undoing
                && e.desired == current.definition
        }) {
            self.record(index, current, true)?;
        }
        Ok(())
    }
}

#[derive(Serialize)]
pub struct UndoOutcome {
    pub name: String,
    pub restored: bool,
    pub reason: Option<String>,
}

/// Disable automatic setup after undo so reopening Memory cannot immediately reapply it.
/// A person's newer edits are left alone; each successful step is saved before the next.
pub fn undo(
    api: &impl Api,
    journal: &mut FileJournal,
    allowed: &impl Fn() -> bool,
) -> Result<Vec<UndoOutcome>, String> {
    let _guard = SYNC
        .lock()
        .map_err(|_| "Moment setup was interrupted. Restart Yoke to retry.")?;
    if !allowed() {
        return Err("Moment setup stopped.".into());
    }
    let current = api.list().map_err(|e| e.to_string())?;
    journal.set_automatic(false)?;
    let mut results = vec![];
    for index in (0..journal.history.entries.len()).rev() {
        let entry = journal.history.entries[index].clone();
        if entry.undone || entry.superseded {
            continue;
        }
        let expected = entry.after.as_ref();
        let found = expected.and_then(|m| current.iter().find(|c| c.id == m.id));
        let mut m = match (expected, found) {
            (Some(expected), Some(m)) if m == expected => m.clone(),
            _ => {
                results.push(UndoOutcome {
                    name: entry.name,
                    restored: false,
                    reason: Some(
                        "Changed since setup, or its outcome is not yet verified; left alone."
                            .into(),
                    ),
                });
                continue;
            }
        };
        journal.mutate(|history| history.entries[index].undoing = true)?;
        let mut step = |version: u32, method: &str, path: &str, body| -> Result<Moment, String> {
            if !allowed() {
                return Err("Moment setup stopped.".into());
            }
            let after = write(api, method, path, version, body).map_err(|e| e.to_string())?;
            journal.record(index, &after, false)?;
            Ok(after)
        };
        let before = entry
            .original
            .as_ref()
            .map(Original::moment)
            .unwrap_or(entry.before.as_ref());
        if let Some(before) = before {
            if m.definition != before.definition {
                let mut body = serde_json::to_value(&before.definition).unwrap();
                body.as_object_mut().unwrap().remove("name");
                m = step(m.version, "PUT", &moment_path(&m)?, body)?;
            }
            if let Some(version) = before.live_version {
                if m.live_version != Some(version) {
                    m = step(
                        m.version,
                        "POST",
                        &format!("{}/versions/{version}/promote", moment_path(&m)?),
                        serde_json::json!({}),
                    )?;
                }
            }
            // Sparkle cannot return to never-live draft status; disabled restores non-running behavior.
            let status = if before.status == "live" {
                "live"
            } else {
                "disabled"
            };
            if m.status != status {
                m = step(
                    m.version,
                    "PUT",
                    &moment_path(&m)?,
                    serde_json::json!({"status":status}),
                )?;
            }
        } else if m.status != "disabled" {
            m = step(
                m.version,
                "PUT",
                &moment_path(&m)?,
                serde_json::json!({"status":"disabled"}),
            )?;
        }
        let restored = match before {
            Some(before) => {
                m.definition == before.definition
                    && before
                        .live_version
                        .is_none_or(|version| m.live_version == Some(version))
                    && m.status
                        == if before.status == "live" {
                            "live"
                        } else {
                            "disabled"
                        }
            }
            None => m.status == "disabled",
        };
        if !restored {
            return Err("Sparkle hasn't restored the previous moment. Undo stopped.".into());
        }
        journal.mutate(|history| {
            history.entries[index].after = Some(m);
            history.entries[index].undone = true;
            history.entries[index].undoing = false;
        })?;
        results.push(UndoOutcome {
            name: entry.name,
            restored: true,
            reason: None,
        });
    }
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::super::{self as catalog, Change, Examples, Failure};
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn a_snapshot_name_collision_does_not_remove_a_file_it_did_not_create() {
        let temporary = Temporary::new();
        let journal = FileJournal::open(&temporary.journal(), "Pat").unwrap();
        let collision = temporary.0.join("existing.tmp");
        std::fs::write(&collision, "Keep this existing file").unwrap();
        assert!(journal.save_to(&collision).is_err());
        assert_eq!(
            std::fs::read_to_string(&collision).unwrap(),
            "Keep this existing file"
        );
    }

    #[test]
    fn repeated_reads_back_off_a_verified_failure_and_explicit_retry_can_run_now() {
        struct Limited {
            inner: Sparkle,
            fails: std::cell::Cell<bool>,
            promotions: std::cell::Cell<usize>,
            scope: RefCell<String>,
        }
        impl Api for Limited {
            fn scope(&self) -> String {
                self.scope.borrow().clone()
            }
            fn list(&self) -> Result<Vec<Moment>, Failure> {
                self.inner.list()
            }
            fn write(
                &self,
                method: &str,
                path: &str,
                key: &str,
                body: serde_json::Value,
            ) -> Result<Moment, Failure> {
                if path.ends_with("/promote") {
                    self.promotions.set(self.promotions.get() + 1);
                    if self.fails.get() {
                        return Err(Failure {
                            message: "Live moment limit".into(),
                            status: Some(409),
                        });
                    }
                }
                self.inner.write(method, path, key, body)
            }
        }
        let temporary = Temporary::new();
        let api = Limited {
            inner: Sparkle {
                moments: RefCell::new(vec![]),
                writes: RefCell::new(vec![]),
                history: None,
            },
            fails: std::cell::Cell::new(true),
            promotions: std::cell::Cell::new(0),
            scope: RefCell::new("first key".into()),
        };
        let definitions = RefCell::new(vec![definition("memory", "A fact")]);
        let prepare = |action| {
            catalog::prepare_api(
                &api,
                &definitions.borrow(),
                &temporary.0,
                "Pat",
                action,
                &|| true,
            )
            .unwrap()
        };
        assert!(prepare(None).0.message.is_some());
        assert_eq!(api.promotions.get(), 1);
        let (again, _) = prepare(None);
        assert_eq!(
            api.promotions.get(),
            1,
            "a new read must not repeat the same known failing promote"
        );
        assert_eq!(again.missing, vec!["memory"]);
        assert!(again.can_undo);
        assert!(prepare(Some(catalog::Action::Preview)).0.message.is_some());
        assert_eq!(api.promotions.get(), 1);
        api.inner
            .moments
            .borrow_mut()
            .push(live("personal", "A personal rule"));
        prepare(None);
        assert_eq!(
            api.promotions.get(),
            2,
            "remote changes invalidate the failed-state memo"
        );
        *api.scope.borrow_mut() = "second key".into();
        prepare(None);
        assert_eq!(
            api.promotions.get(),
            3,
            "a different key invalidates the memo"
        );
        definitions.borrow_mut()[0].when = "A revised fact".into();
        prepare(None);
        assert_eq!(
            api.promotions.get(),
            4,
            "a catalog update retries immediately"
        );
        let path = temporary.0.join("moment-setup.json");
        let mut stored: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        stored["failure"]["at"] = serde_json::json!(0);
        std::fs::write(&path, serde_json::to_vec(&stored).unwrap()).unwrap();
        prepare(None);
        assert_eq!(
            api.promotions.get(),
            5,
            "the automatic retry delay must be bounded"
        );
        api.fails.set(false);
        let (retried, _) = prepare(Some(catalog::Action::Resume));
        assert_eq!(api.promotions.get(), 6);
        assert!(retried.message.is_none());
        assert!(retried.missing.is_empty());
    }

    fn simultaneous(ordinary: bool) {
        use std::sync::{mpsc, Arc, Mutex};
        struct Concurrent {
            inner: Mutex<Sparkle>,
            first: std::sync::atomic::AtomicBool,
            entered: mpsc::SyncSender<()>,
            release: Mutex<mpsc::Receiver<()>>,
        }
        impl Api for Concurrent {
            fn list(&self) -> Result<Vec<Moment>, Failure> {
                if !self.first.swap(true, Ordering::SeqCst) {
                    self.entered.send(()).unwrap();
                    self.release
                        .lock()
                        .unwrap()
                        .recv_timeout(std::time::Duration::from_secs(15))
                        .unwrap();
                }
                self.inner.lock().unwrap().list()
            }
            fn write(
                &self,
                method: &str,
                path: &str,
                key: &str,
                body: serde_json::Value,
            ) -> Result<Moment, Failure> {
                self.inner.lock().unwrap().write(method, path, key, body)
            }
        }
        let temporary = Temporary::new();
        let (entered, started) = mpsc::sync_channel(1);
        let (release, waiting) = mpsc::channel();
        let api = Arc::new(Concurrent {
            inner: Mutex::new(Sparkle {
                moments: RefCell::new(vec![]),
                writes: RefCell::new(vec![]),
                history: None,
            }),
            first: std::sync::atomic::AtomicBool::new(false),
            entered,
            release: Mutex::new(waiting),
        });
        let first_api = Arc::clone(&api);
        let root = temporary.0.clone();
        let first = std::thread::spawn(move || {
            catalog::prepare_api(
                first_api.as_ref(),
                &[definition("memory", "A fact")],
                &root,
                "Pat",
                None,
                &|| true,
            )
        });
        started
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        let second_api = Arc::clone(&api);
        let root = temporary.0.clone();
        let (done, result) = mpsc::channel();
        let second = std::thread::spawn(move || {
            let response = catalog::prepare_api(
                second_api.as_ref(),
                &[definition("memory", "A fact")],
                &root,
                "Pat",
                if ordinary {
                    None
                } else {
                    Some(catalog::Action::Resume)
                },
                &|| true,
            );
            done.send(response.is_ok()).unwrap();
            response
        });
        let early = result.recv_timeout(if ordinary {
            std::time::Duration::from_secs(5)
        } else {
            std::time::Duration::from_millis(200)
        });
        release.send(()).unwrap();
        let first = first.join().unwrap();
        let second = second.join().unwrap();
        assert!(first.is_ok());
        if ordinary {
            assert!(
                second.is_err(),
                "ordinary reads return a cached-state warning without waiting"
            );
            assert_eq!(
                early,
                Ok(false),
                "the warning must arrive before the running setup is released"
            );
        } else {
            assert!(
                second.is_ok(),
                "explicit actions wait rather than fail the shared lock"
            );
            assert!(!matches!(early, Ok(false)));
        }
        assert_eq!(api.inner.lock().unwrap().writes.borrow().len(), 2);
    }

    #[test]
    fn concurrent_project_setup_handles_reads_without_waiting_and_serializes_explicit_actions() {
        simultaneous(false);
        simultaneous(true);
    }

    struct Temporary(PathBuf);
    impl Temporary {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "yoke-moments-{}-{}-{}",
                std::process::id(),
                now(),
                TEMP.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn journal(&self) -> PathBuf {
            self.0.join("setup.json")
        }
    }
    impl Drop for Temporary {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn undo_after_catalog_updates_keeps_the_original_and_each_actual_before_snapshot() {
        for existed in [false, true] {
            let temporary = Temporary::new();
            let original = live("memory", "Person's original");
            let api = Sparkle {
                moments: RefCell::new(if existed {
                    vec![original.clone()]
                } else {
                    vec![]
                }),
                writes: RefCell::new(vec![]),
                history: None,
            };
            let path = temporary.journal();
            let mut history = FileJournal::open(&path, "Pat").unwrap();
            catalog::sync(
                &api,
                &[definition("memory", "Catalog first")],
                false,
                &|| true,
                &mut history,
            )
            .unwrap();
            let first = api.list().unwrap()[0].clone();
            catalog::sync(
                &api,
                &[definition("memory", "Catalog second")],
                false,
                &|| true,
                &mut history,
            )
            .unwrap();
            assert_eq!(history.entries()[1].before.as_ref(), Some(&first));
            drop(history);
            let mut history = FileJournal::open(&path, "Pat").unwrap();
            assert!(undo(&api, &mut history, &|| true)
                .unwrap()
                .iter()
                .all(|o| o.restored));
            let got = api.list().unwrap().remove(0);
            if existed {
                assert_eq!(got.definition, original.definition);
                assert_eq!(got.live_version, Some(1));
            } else {
                assert_eq!(got.status, "disabled");
            }
            assert_eq!(history.entries().len(), 2);
        }
    }

    #[test]
    fn undo_does_not_claim_success_when_sparkle_ignores_a_disable() {
        let temporary = Temporary::new();
        let api = Sparkle {
            moments: RefCell::new(vec![]),
            writes: RefCell::new(vec![]),
            history: None,
        };
        let mut history = FileJournal::open(&temporary.journal(), "Pat").unwrap();
        catalog::sync(
            &api,
            &[definition("memory", "A fact")],
            false,
            &|| true,
            &mut history,
        )
        .unwrap();
        struct Ignores<'a>(&'a Sparkle);
        impl Api for Ignores<'_> {
            fn list(&self) -> Result<Vec<Moment>, Failure> {
                self.0.list()
            }
            fn write(
                &self,
                _: &str,
                _: &str,
                _: &str,
                _: serde_json::Value,
            ) -> Result<Moment, Failure> {
                Ok(self.0.list()?.remove(0))
            }
        }
        assert!(undo(&Ignores(&api), &mut history, &|| true).is_err());
        assert!(!history.entries()[0].undone);
    }

    #[test]
    fn setup_preview_apply_restart_and_undo_use_one_durable_history() {
        let temporary = Temporary::new();
        let api = Sparkle {
            moments: RefCell::new(vec![]),
            writes: RefCell::new(vec![]),
            history: None,
        };
        let definitions = vec![definition("memory", "Remember it")];
        let prepare = |action| {
            catalog::prepare_api(&api, &definitions, &temporary.0, "Pat", action, &|| true).unwrap()
        };
        let (preview, _) = prepare(Some(catalog::Action::Preview));
        assert_eq!(preview.preview[0].change, Change::Create);
        assert!(!temporary.0.join("moment-setup.json").exists());
        assert!(api.writes.borrow().is_empty());
        let (applied, kinds) = prepare(None);
        assert!(applied.missing.is_empty());
        assert!(applied.can_undo);
        assert!(kinds.contains(&"memory".into()));
        let count = api.writes.borrow().len();
        let (restarted, _) = prepare(None);
        assert_eq!(api.writes.borrow().len(), count);
        assert_eq!(restarted.changes, vec!["memory: set up by Pat"]);
        let (undone, _) = prepare(Some(catalog::Action::Undo));
        assert_eq!(undone.automatic, Some(false));
        assert!(!undone.can_undo);
        assert_eq!(undone.missing, vec!["memory"]);
        let (preview, _) = prepare(Some(catalog::Action::Preview));
        // Explicitly disabled moments remain person-owned even after setup resumes.
        assert_eq!(preview.preview[0].change, Change::Disabled);
        assert_eq!(preview.automatic, Some(false));
    }

    #[test]
    fn failed_checkpoint_keeps_memory_and_disk_at_the_last_saved_state() {
        let temporary = Temporary::new();
        let path = temporary.journal();
        let mut journal = FileJournal::open(&path, "test person").unwrap();
        let desired = definition("memory", "Remember it");
        let index = journal.begin(None, &desired).unwrap();
        let persisted = std::fs::read(&path).unwrap();
        journal.path = temporary.0.join("absent/setup.json");
        assert!(journal
            .record(index, &live("memory", "Remember it"), true)
            .is_err());
        assert!(journal.entries()[index].after.is_none());
        assert!(!journal.entries()[index].complete);
        assert_eq!(std::fs::read(&path).unwrap(), persisted);
    }

    fn definition(name: &str, when: &str) -> Definition {
        Definition {
            name: name.into(),
            label: "Memory".into(),
            when: when.into(),
            not_when: "Not a question".into(),
            examples: Examples {
                fire: vec!["Remember this".into()],
                skip: vec!["A question".into()],
            },
            timing: "act".into(),
            min_confidence: 0.8,
        }
    }
    fn live(name: &str, when: &str) -> Moment {
        Moment {
            id: format!("mdef_{name}"),
            definition: definition(name, when),
            status: "live".into(),
            version: 1,
            live_version: Some(1),
        }
    }

    struct Sparkle {
        moments: RefCell<Vec<Moment>>,
        writes: RefCell<Vec<String>>,
        history: Option<PathBuf>,
    }
    impl Api for Sparkle {
        fn list(&self) -> Result<Vec<Moment>, Failure> {
            Ok(self.moments.borrow().clone())
        }
        fn write(
            &self,
            method: &str,
            path: &str,
            _: &str,
            mut body: serde_json::Value,
        ) -> Result<Moment, Failure> {
            assert_ne!(method, "DELETE");
            if let Some(path) = &self.history {
                let history: History =
                    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
                assert!(
                    !history.entries.is_empty(),
                    "the before record must reach disk before the first mutation"
                );
            }
            self.writes.borrow_mut().push(format!("{method} {path}"));
            let mut all = self.moments.borrow_mut();
            if path == "/moments" {
                let definition: Definition = serde_json::from_value(body).unwrap();
                assert!(!all.iter().any(|m| m.definition.name == definition.name));
                let m = Moment {
                    id: format!("mdef_{}", definition.name),
                    definition,
                    status: "draft".into(),
                    version: 1,
                    live_version: None,
                };
                all.push(m.clone());
                return Ok(m);
            }
            let parts: Vec<_> = path.split('/').collect();
            let m = all.iter_mut().find(|m| m.id == parts[2]).unwrap();
            if path.ends_with("/promote") {
                m.status = "live".into();
                m.live_version = Some(parts[4].parse().unwrap());
            } else if let Some(status) = body.get("status") {
                m.status = status.as_str().unwrap().into();
            } else {
                body["name"] = serde_json::json!(m.definition.name);
                let d: Definition = serde_json::from_value(body).unwrap();
                if d != m.definition && m.live_version.is_some() {
                    m.version += 1;
                }
                m.definition = d;
            }
            Ok(m.clone())
        }
    }
    fn sparkle(moments: Vec<Moment>, history: Option<PathBuf>) -> Sparkle {
        Sparkle {
            moments: RefCell::new(moments),
            writes: RefCell::new(vec![]),
            history,
        }
    }

    #[test]
    fn writes_before_mutation_and_undo_after_restart_restores_version_and_pauses_automatic_changes()
    {
        let temporary = Temporary::new();
        let path = temporary.journal();
        let api = sparkle(vec![live("memory", "Old rule")], Some(path.clone()));
        let desired = vec![definition("memory", "New rule")];
        {
            let mut journal = FileJournal::open(&path, "Pat").unwrap();
            catalog::sync(&api, &desired, false, &|| true, &mut journal).unwrap();
            assert_eq!(
                journal.entries()[0]
                    .before
                    .as_ref()
                    .unwrap()
                    .definition
                    .when,
                "Old rule"
            );
            assert_eq!(journal.entries()[0].by, "Pat");
            assert!(journal.entries()[0].complete);
        }
        let mut journal = FileJournal::open(&path, "Pat").unwrap();
        assert!(journal.can_undo());
        let outcomes = undo(&api, &mut journal, &|| true).unwrap();
        assert!(outcomes[0].restored);
        assert_eq!(api.moments.borrow()[0].definition.when, "Old rule");
        assert_eq!(api.moments.borrow()[0].live_version, Some(1));
        drop(journal);
        let mut journal = FileJournal::open(&path, "Pat").unwrap();
        assert!(!journal.automatic());
        assert!(!journal.can_undo());
        let count = api.writes.borrow().len();
        assert_eq!(
            catalog::sync(&api, &desired, false, &|| true, &mut journal).unwrap()[0].change,
            Change::Paused
        );
        assert_eq!(api.writes.borrow().len(), count);
        journal.resume().unwrap();
        catalog::sync(&api, &desired, false, &|| true, &mut journal).unwrap();
        assert_eq!(api.moments.borrow()[0].definition.when, "New rule");
    }

    #[test]
    fn undo_disables_new_definitions_and_never_deletes_the_persons_other_moments() {
        let temporary = Temporary::new();
        let personal = live("personal", "A personal rule");
        let api = sparkle(vec![personal.clone()], Some(temporary.journal()));
        let mut journal = FileJournal::open(&temporary.journal(), "Pat").unwrap();
        catalog::sync(
            &api,
            &[definition("memory", "A Yoke rule")],
            false,
            &|| true,
            &mut journal,
        )
        .unwrap();
        assert!(undo(&api, &mut journal, &|| true).unwrap()[0].restored);
        let all = api.moments.borrow();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0], personal);
        assert_eq!(all[1].status, "disabled");
        assert!(api.writes.borrow().iter().all(|w| !w.starts_with("DELETE")));
    }

    #[test]
    fn undo_leaves_newer_person_edits_alone() {
        let temporary = Temporary::new();
        let api = sparkle(vec![live("memory", "Old rule")], None);
        let mut journal = FileJournal::open(&temporary.journal(), "Pat").unwrap();
        catalog::sync(
            &api,
            &[definition("memory", "Catalog rule")],
            false,
            &|| true,
            &mut journal,
        )
        .unwrap();
        api.moments.borrow_mut()[0].definition.when = "A newer personal rule".into();
        let count = api.writes.borrow().len();
        let outcomes = undo(&api, &mut journal, &|| true).unwrap();
        assert!(!outcomes[0].restored);
        assert!(outcomes[0].reason.as_ref().unwrap().contains("left alone"));
        assert_eq!(api.writes.borrow().len(), count);
        assert_eq!(
            api.moments.borrow()[0].definition.when,
            "A newer personal rule"
        );
    }

    #[test]
    fn preview_has_no_journal_or_mutations_and_corrupt_history_is_not_overwritten() {
        let temporary = Temporary::new();
        let path = temporary.journal();
        let api = sparkle(vec![], None);
        let result = catalog::sync(
            &api,
            &[definition("memory", "A rule")],
            true,
            &|| true,
            &mut Preview,
        )
        .unwrap();
        assert_eq!(result[0].change, Change::Create);
        assert!(api.writes.borrow().is_empty());
        assert!(!path.exists());
        std::fs::write(&path, "not a journal").unwrap();
        assert!(FileJournal::open(&path, "Pat").is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "not a journal");
    }

    #[test]
    fn another_writer_is_refused_until_the_first_journal_closes() {
        let temporary = Temporary::new();
        let path = temporary.journal();
        let journal = FileJournal::open(&path, "Pat").unwrap();
        assert!(FileJournal::open(&path, "Pat").is_err());
        drop(journal);
        assert!(FileJournal::open(&path, "Pat").is_ok());
    }
}
