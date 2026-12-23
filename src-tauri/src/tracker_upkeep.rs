//! Keeps `bd` quick on this Mac's projects. Every `bd` command opens the project's embedded Dolt
//! store and reads its journal's index first, holding the store's lock meanwhile. The journal takes
//! every write and only `dolt gc` empties it, which `bd` never runs: at 1.8 GB, on a project with
//! 4,900 tasks, each command took 2.4 to 4.2 s, and 0.4 to 0.9 s after a `dolt gc`. With a dozen
//! agents on one lock that is the difference between no wait and minutes.
//!
//! `dolt gc` drops only what nothing refers to: every task, comment and commit stays, and one
//! that is stopped halfway leaves the store as it was, so there is nothing to undo. A `bd` command
//! that comes while it holds the lock waits its turn and then works, reads and writes alike.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::bridge::{KitchenBridge, Result};
use crate::exec::{self, Spec};
use crate::store::{Project, LOCAL};

/// How often the journals are looked at: a file size each.
pub const EVERY: Duration = Duration::from_secs(600);
/// Dolt's name for a store's journal.
const JOURNAL: &str = "vvvvvvvvvvvvvvvvvvvvvvvvvvvvvvvv";
/// A journal this big adds about a quarter of a second to each command.
const FULL: u64 = 200 * 1024 * 1024;
/// Yoke's own settings folder for `dolt`. By default Dolt notes each run to send to DoltHub later.
const DOLT_HOME: &str = "dolt";
const DOLT_SETTINGS: &str = r#"{"metrics.disabled":"true"}"#;
/// The longest one `dolt gc` may take: 16 s for a 1.8 GB journal, and 47 s on a busy Mac.
const GC_TIMEOUT: Duration = Duration::from_secs(600);
/// After a store couldn't be compacted, how long it is left alone.
const LEAVE: Duration = Duration::from_secs(6 * 3600);

/// How to wait for a store other `bd` commands are using.
struct Patience {
    tries: u32,
    pause: Duration,
}
/// `dolt gc` opens a store in use read-only: it still does its long part, copying the history
/// aside, and fails at the end, where it needs the lock. The next try finds that done and takes
/// about a second, so a busy store needs a few tries rather than a quiet minute.
const PATIENCE: Patience = Patience {
    tries: 60,
    pause: Duration::from_secs(1),
};

#[derive(Debug, PartialEq)]
enum Compacted {
    Done { tries: u32 },
    Stopped,
    Failed(String),
}

/// Stores left alone for now, and since when.
#[derive(Default)]
pub struct Upkeep(Mutex<HashMap<PathBuf, Instant>>);

impl Upkeep {
    /// Compact each full store of a project this Mac hosts, one at a time.
    pub fn tick(
        &self,
        bridge: &KitchenBridge,
        hosts: &dyn Fn(&str) -> bool,
        running: &dyn Fn() -> bool,
    ) -> Result<()> {
        let projects = bridge.store().load_projects()?.unwrap_or_default();
        let full = full_stores(&projects, hosts, FULL);
        if full.is_empty() {
            return Ok(());
        }
        let dolt = Dolt::new(bridge.store().dir(), bridge.local_search_path()?)?;
        self.compact_each(full, &dolt, running, &PATIENCE);
        Ok(())
    }

    fn compact_each(
        &self,
        stores: Vec<PathBuf>,
        dolt: &Dolt,
        running: &dyn Fn() -> bool,
        patience: &Patience,
    ) {
        for noms in stores {
            let left = |at: &Instant| at.elapsed() < LEAVE;
            if self.left_alone().get(&noms).is_some_and(left) {
                continue;
            }
            let started = Instant::now();
            let before = journal_len(&noms);
            let said = match compact(&noms, dolt, running, patience) {
                Compacted::Stopped => return,
                Compacted::Done { tries } => format!(
                    "Compacted the task store {}: journal {} MB to {} MB in {} s, {tries} tries",
                    noms.display(),
                    before / 1_000_000,
                    journal_len(&noms) / 1_000_000,
                    started.elapsed().as_secs()
                ),
                Compacted::Failed(e) => {
                    format!("Couldn't compact the task store {}: {e}", noms.display())
                }
            };
            crate::applog::write(&said);
            // One still full after a clean run waits too, rather than being compacted every look.
            if journal_len(&noms) >= FULL.min(before) {
                self.left_alone().insert(noms, Instant::now());
            }
        }
    }

    fn left_alone(&self) -> std::sync::MutexGuard<'_, HashMap<PathBuf, Instant>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn journal_len(noms: &Path) -> u64 {
    std::fs::metadata(noms.join(JOURNAL)).map_or(0, |m| m.len())
}

/// The stores on this Mac whose journal holds at least `full` bytes, each once however many
/// projects share its folder.
fn full_stores(projects: &[Project], hosts: &dyn Fn(&str) -> bool, full: u64) -> Vec<PathBuf> {
    let mut stores: Vec<PathBuf> = projects
        .iter()
        .filter(|p| p.kitchen.host == LOCAL && hosts(&p.id))
        .filter_map(|p| crate::beads::embedded_stores(Path::new(&p.folder)))
        .flatten()
        .filter_map(|noms| noms.canonicalize().ok())
        .filter(|noms| journal_len(noms) >= full)
        .collect();
    stores.sort();
    stores.dedup();
    stores
}

/// How Yoke runs `dolt`: found on `path`, with its settings in `home`.
struct Dolt {
    path: String,
    home: PathBuf,
}

impl Dolt {
    fn new(dir: &Path, path: String) -> Result<Dolt> {
        let home = dir.join(DOLT_HOME);
        let settings = home.join(".dolt");
        std::fs::create_dir_all(&settings)?;
        std::fs::write(settings.join("config_global.json"), DOLT_SETTINGS)?;
        Ok(Dolt { path, home })
    }
}

/// Run `dolt gc` on the store in `noms` until it gets the lock.
fn compact(noms: &Path, dolt: &Dolt, running: &dyn Fn() -> bool, patience: &Patience) -> Compacted {
    let Some(db) = noms.parent().and_then(Path::parent) else {
        return Compacted::Failed("it has no database folder".into());
    };
    let args = [
        format!("DOLT_ROOT_PATH={}", dolt.home.display()),
        "dolt".into(),
        "gc".into(),
        // Plain table files, which every Dolt reads: `bd` has its own, older than this one.
        "--archive-level=0".into(),
    ];
    for tries in 1..=patience.tries {
        if !running() {
            return Compacted::Stopped;
        }
        let spec = Spec {
            program: "/usr/bin/env",
            args: &args,
            cwd: db,
            path: &dolt.path,
            stdin: None,
            timeout: GC_TIMEOUT,
        };
        let out = match exec::run_until(spec, &|| !running()) {
            Ok(None) => return Compacted::Stopped,
            Ok(Some(out)) => out,
            Err(e) => return Compacted::Failed(e.to_string()),
        };
        if out.success() {
            return Compacted::Done { tries };
        }
        let said = format!("{}{}", out.stdout, out.stderr);
        if !said.contains("read only") && !said.contains("locked") {
            return Compacted::Failed(said.trim().chars().take(300).collect());
        }
        let until = Instant::now() + patience.pause;
        while running() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50).min(patience.pause));
        }
    }
    Compacted::Failed(format!("in use through {} tries", patience.tries))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    const SOON: Patience = Patience {
        tries: 4,
        pause: Duration::from_millis(1),
    };

    struct Rig {
        dir: tempfile::TempDir,
    }

    impl Rig {
        /// A project folder with an embedded store whose journal holds `journal` bytes, and a
        /// stand-in `dolt` that notes each run and its folder, then does `script`.
        fn new(journal: u64, script: &str) -> Rig {
            let dir = tempfile::tempdir().unwrap();
            let rig = Rig { dir };
            let noms = rig.noms();
            std::fs::create_dir_all(&noms).unwrap();
            std::fs::write(noms.join("manifest"), "root").unwrap();
            let file = std::fs::File::create(noms.join(JOURNAL)).unwrap();
            file.set_len(journal).unwrap();
            rig.mode("embedded");
            let dolt = rig.dir.path().join("dolt");
            let calls = rig.calls_file();
            std::fs::write(
                &dolt,
                format!(
                    "#!/bin/sh\necho \"$* in $PWD with $(cat \"$DOLT_ROOT_PATH/.dolt/config_global.json\")\" >> '{}'\nn=$(wc -l < '{}')\nj=.dolt/noms/{JOURNAL}\n{script}\n",
                    calls.display(),
                    calls.display()
                ),
            )
            .unwrap();
            std::fs::set_permissions(&dolt, std::fs::Permissions::from_mode(0o755)).unwrap();
            rig
        }
        fn mode(&self, mode: &str) {
            std::fs::write(
                self.dir.path().join(".beads/metadata.json"),
                format!(r#"{{"dolt_mode":"{mode}"}}"#),
            )
            .unwrap();
        }
        fn noms(&self) -> PathBuf {
            let dir = self.dir.path().canonicalize().unwrap();
            dir.join(".beads/embeddeddolt/p/.dolt/noms")
        }
        fn calls_file(&self) -> PathBuf {
            self.dir.path().join("calls")
        }
        fn calls(&self) -> Vec<String> {
            let said = std::fs::read_to_string(self.calls_file()).unwrap_or_default();
            said.lines().map(str::to_string).collect()
        }
        fn dolt(&self) -> Dolt {
            let path = format!("{}:/usr/bin:/bin", self.dir.path().display());
            Dolt::new(&self.dir.path().join("yoke data"), path).unwrap()
        }
        fn project(&self, id: &str, host: &str) -> Project {
            Project {
                id: id.into(),
                name: id.into(),
                folder: self.dir.path().to_str().unwrap().into(),
                kitchen: crate::store::KitchenRef {
                    host: host.into(),
                    name: String::new(),
                },
                chief: String::new(),
                subtitle: String::new(),
                remote_agent: None,
                improving: false,
            }
        }
    }

    #[test]
    fn only_a_full_embedded_store_of_a_project_this_mac_hosts_is_compacted_and_once() {
        let rig = Rig::new(1000, "");
        let two = [rig.project("a", LOCAL), rig.project("b", LOCAL)];
        let all = |_: &str| true;
        assert_eq!(full_stores(&two, &all, 1000), [rig.noms()]);
        assert_eq!(full_stores(&two, &all, 1001), [] as [PathBuf; 0], "small");
        assert_eq!(full_stores(&two, &|_| false, 1), [] as [PathBuf; 0]);
        let remote = [rig.project("a", "mini")];
        assert_eq!(full_stores(&remote, &all, 1), [] as [PathBuf; 0]);
        rig.mode("server");
        assert_eq!(full_stores(&two, &all, 1), [] as [PathBuf; 0], "server");
    }

    #[test]
    fn a_store_in_use_is_tried_again_until_the_lock_is_free() {
        let busy = "[ $n -lt 3 ] && { echo 'cannot update manifest: database is read only' >&2; exit 1; }\n: > $j";
        let rig = Rig::new(1000, busy);
        let got = compact(&rig.noms(), &rig.dolt(), &|| true, &SOON);
        assert_eq!(got, Compacted::Done { tries: 3 });
        let db = rig.noms().parent().unwrap().parent().unwrap().to_path_buf();
        assert_eq!(
            rig.calls(),
            vec![
                format!(
                    r#"gc --archive-level=0 in {} with {{"metrics.disabled":"true"}}"#,
                    db.display()
                );
                3
            ]
        );
        assert_eq!(journal_len(&rig.noms()), 0);
    }

    #[test]
    fn a_store_that_cant_be_compacted_is_left_alone_for_a_while() {
        for (script, runs) in [
            ("echo 'checksum mismatch' >&2; exit 1", 1),
            ("echo 'database is read only' >&2; exit 1", 4),
            // It said it worked, and the journal is as big as before.
            ("exit 0", 1),
        ] {
            let rig = Rig::new(1000, script);
            let upkeep = Upkeep::default();
            for _ in 0..2 {
                upkeep.compact_each(vec![rig.noms()], &rig.dolt(), &|| true, &SOON);
            }
            assert_eq!(rig.calls().len(), runs, "{script}");
        }
    }

    #[test]
    fn a_compacted_store_is_compacted_again_when_it_fills_up() {
        let rig = Rig::new(1000, ": > $j");
        let upkeep = Upkeep::default();
        for _ in 0..2 {
            upkeep.compact_each(vec![rig.noms()], &rig.dolt(), &|| true, &SOON);
            assert_eq!(journal_len(&rig.noms()), 0);
            std::fs::write(rig.noms().join(JOURNAL), [0; 1000]).unwrap();
        }
        assert_eq!(rig.calls().len(), 2);
    }

    #[test]
    fn stop_ends_a_run_under_way_and_the_store_is_taken_up_again_after_resume() {
        let rig = Rig::new(1000, "[ $n -gt 1 ] || exec sleep 30\n: > $j");
        let upkeep = Upkeep::default();
        let started = Instant::now();
        let running = || rig.calls().is_empty();
        upkeep.compact_each(vec![rig.noms()], &rig.dolt(), &running, &SOON);
        assert!(started.elapsed() < Duration::from_secs(10));
        assert_eq!(journal_len(&rig.noms()), 1000);
        upkeep.compact_each(vec![rig.noms()], &rig.dolt(), &|| false, &SOON);
        assert_eq!(rig.calls().len(), 1, "nothing runs while stopped");
        upkeep.compact_each(vec![rig.noms()], &rig.dolt(), &|| true, &SOON);
        assert_eq!(journal_len(&rig.noms()), 0);
    }

    #[test]
    fn a_mac_without_dolt_is_left_alone() {
        let rig = Rig::new(1000, "");
        std::fs::remove_file(rig.dir.path().join("dolt")).unwrap();
        let got = compact(&rig.noms(), &rig.dolt(), &|| true, &SOON);
        assert!(matches!(got, Compacted::Failed(_)), "{got:?}");
    }

    /// The real `dolt` on a copy of a real store: YOKE_UPKEEP_STORE is its project folder.
    #[test]
    #[ignore]
    fn live_compacts_a_real_store() {
        let folder = std::env::var("YOKE_UPKEEP_STORE").unwrap();
        let noms = crate::beads::embedded_stores(Path::new(&folder)).unwrap();
        let before = journal_len(&noms[0]);
        let home = tempfile::tempdir().unwrap();
        let dolt = Dolt::new(home.path(), exec::path_for(&[])).unwrap();
        let got = compact(&noms[0], &dolt, &|| true, &PATIENCE);
        println!("{got:?}: {before} to {} bytes", journal_len(&noms[0]));
        assert!(matches!(got, Compacted::Done { .. }));
        assert!(journal_len(&noms[0]) < FULL);
        // Dolt noted nothing about the run to send later.
        let noted: Vec<_> = std::fs::read_dir(dolt.home.join(".dolt/eventsData"))
            .into_iter()
            .flatten()
            .filter_map(|e| Some(e.ok()?.file_name()))
            .filter(|name| name != "dolt.lock")
            .collect();
        assert_eq!(noted, [] as [std::ffi::OsString; 0]);
    }
}
