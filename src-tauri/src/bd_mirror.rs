//! Keeps the bd copy of each moved project on this Mac current from its project server, until
//! this Mac's node follows the project itself. bd there is read-only: `project_tasks::mirror`
//! writes what the server says into it, and leaves what bd had that the server doesn't for a
//! person to look at. Each project's place in the server's events, and what the last passes found,
//! are kept in `bd-mirror/<project>.json`, so a restart goes on from there, and what a pass put
//! back stays listed until the host has seen it.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::bridge::{KitchenBridge, Result};
use crate::project_tasks::{self, Bd, Mirrored};
use crate::store::{read_json, write_json, Project};

/// How often a moved project's copy is brought up to date.
pub const EVERY: Duration = Duration::from_secs(30);

const DIR: &str = "bd-mirror";

/// Where a moved project's bd copy stands against its server.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub struct Copy {
    /// The newest server event bd has: the next pass asks from here.
    pub seq: u64,
    /// When bd last matched the server, in ms.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched: Option<u64>,
    /// Why the latest pass didn't bring bd up to date, if it didn't.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Tasks and memories someone changed in bd, put back to what the server says. Kept from pass
    /// to pass until the host has seen them, since each is put back only once.
    #[serde(default)]
    pub put_back: Vec<String>,
    /// What the latest pass found in bd and not on the server. bd keeps each of these.
    #[serde(default)]
    pub only_in_bd: Vec<String>,
    #[serde(default)]
    pub comments_only_in_bd: Vec<String>,
    #[serde(default)]
    pub status_bd_lacks: Vec<(String, String)>,
    #[serde(default)]
    pub not_taken: Vec<String>,
}

fn path(dir: &Path, project: &str) -> PathBuf {
    dir.join(DIR).join(format!("{project}.json"))
}

/// Where `project`'s copy stands, as the last pass left it.
pub fn read(dir: &Path, project: &str) -> Result<Copy> {
    Ok(read_json(&path(dir, project))?.unwrap_or_default())
}

/// One pass at a time on this Mac: the loop and a pass the Board asks for never write bd together.
static ONE_PASS: Mutex<()> = Mutex::new(());
/// The files in `bd-mirror/`, held only while one is read and written, never across a pass.
static FILES: Mutex<()> = Mutex::new(());

fn hold(m: &Mutex<()>) -> std::sync::MutexGuard<'_, ()> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// One pass over `project`: `run` brings bd up to date from the event after the one it had last
/// time, and what it found is kept. A failed pass keeps the place, so the next one asks again.
/// The file is read again after `run`, so what the host marked seen meanwhile stays seen.
pub(crate) fn pass(
    dir: &Path,
    project: &str,
    now_ms: u64,
    run: impl FnOnce(u64) -> std::result::Result<Mirrored, String>,
) -> Result<Copy> {
    let since = {
        let _files = hold(&FILES);
        read(dir, project)?.seq
    };
    let ran = run(since);
    let _files = hold(&FILES);
    let mut copy = read(dir, project)?;
    match ran {
        Ok(m) => {
            copy.seq = m.seq;
            copy.matched = Some(now_ms);
            copy.error = None;
            for id in m.put_back {
                if !copy.put_back.contains(&id) {
                    copy.put_back.push(id);
                }
            }
            copy.only_in_bd = m.only_in_bd;
            copy.comments_only_in_bd = m.comments_only_in_bd;
            copy.status_bd_lacks = m.status_bd_lacks;
            copy.not_taken = m.not_taken;
        }
        // Stopped by the person: nothing failed, and the next pass after Resume goes on from here.
        Err(e) if e == project_tasks::STOPPED => {}
        Err(e) => copy.error = Some(e),
    }
    write_json(&path(dir, project), &copy)?;
    Ok(copy)
}

/// Finds the server of a moved project by its id.
pub(crate) type ServerOf<'a> =
    &'a dyn Fn(&str) -> std::result::Result<Box<dyn project_tasks::Server>, String>;

/// One pass over `project`, whose bd runs with `path`, against its server, while `running`. With
/// `wait` unset and a pass already under way, or once everything is stopped, none runs and the
/// copy is as the last pass left it.
pub(crate) fn mirror_project(
    dir: &Path,
    project: &Project,
    path: String,
    server: ServerOf,
    running: &dyn Fn() -> bool,
    wait: bool,
) -> Result<Copy> {
    let _one = match ONE_PASS.try_lock() {
        Ok(g) => g,
        Err(std::sync::TryLockError::Poisoned(e)) => e.into_inner(),
        Err(std::sync::TryLockError::WouldBlock) if wait => hold(&ONE_PASS),
        Err(std::sync::TryLockError::WouldBlock) => return read(dir, &project.id),
    };
    if !running() {
        return read(dir, &project.id);
    }
    let before = read(dir, &project.id)?;
    let bd = Bd {
        folder: project.folder.clone().into(),
        path,
    };
    let copy = pass(dir, &project.id, crate::chat::now_ms(), |since| {
        let server = server(&project.id)?;
        project_tasks::mirror_while(&bd, server.as_ref(), since, running)
    })?;
    let put_back: Vec<&String> = copy
        .put_back
        .iter()
        .filter(|id| !before.put_back.contains(id))
        .collect();
    if !put_back.is_empty() {
        crate::applog::write(&format!(
            "bd copy of {}: put back to what the project server says: {}",
            project.name,
            put_back
                .iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    // Said once, not every 30 seconds while it lasts.
    if let Some(e) = copy
        .error
        .as_ref()
        .filter(|e| before.error.as_ref() != Some(e))
    {
        crate::applog::write(&format!("bd copy of {}: {e}", project.name));
    }
    Ok(copy)
}

/// Whether `project` is one whose bd is a copy this Mac keeps from the server.
pub(crate) fn kept_here(project: &Project) -> bool {
    project.is_local() && project_tasks::moved(Path::new(&project.folder))
}

/// The server of a moved project whose room this Mac keeps.
pub(crate) fn server_of(
    dir: &Path,
) -> impl Fn(&str) -> std::result::Result<Box<dyn project_tasks::Server>, String> + '_ {
    move |id| Ok(Box::new(project_tasks::server_for(dir, id)?) as Box<dyn project_tasks::Server>)
}

/// One look at every moved project on this Mac that it hosts.
pub(crate) fn tick(
    bridge: &KitchenBridge,
    hosts: &dyn Fn(&str) -> bool,
    running: &dyn Fn() -> bool,
) -> Result<()> {
    let dir = bridge.store().dir();
    let projects = bridge.store().load_projects()?.unwrap_or_default();
    tick_with(
        dir,
        &projects,
        hosts,
        running,
        &mut || bridge.local_search_path(),
        &server_of(dir),
    )
}

pub(crate) fn tick_with(
    dir: &Path,
    projects: &[Project],
    hosts: &dyn Fn(&str) -> bool,
    running: &dyn Fn() -> bool,
    search: &mut dyn FnMut() -> Result<String>,
    server: ServerOf,
) -> Result<()> {
    let mut path: Option<String> = None;
    for project in projects {
        if !running() {
            break;
        }
        if !hosts(&project.id) || !kept_here(project) {
            continue;
        }
        let path = match &path {
            Some(p) => p.clone(),
            None => path.insert(search()?).clone(),
        };
        // One project's file that can't be kept doesn't hold up the others.
        if let Err(e) = mirror_project(dir, project, path, server, running, true) {
            crate::applog::write(&format!("bd copy of {}: {e}", project.name));
        }
    }
    Ok(())
}

/// The host has seen that `ids` were put back: they leave the list, and any put back since stay.
pub fn seen(dir: &Path, project: &str, ids: &[String]) -> Result<Copy> {
    let _files = hold(&FILES);
    let mut copy = read(dir, project)?;
    copy.put_back.retain(|id| !ids.contains(id));
    write_json(&path(dir, project), &copy)?;
    Ok(copy)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(seq: u64, put_back: &[&str], only: &[&str]) -> Mirrored {
        Mirrored {
            seq,
            put_back: put_back.iter().map(|s| s.to_string()).collect(),
            only_in_bd: only.iter().map(|s| s.to_string()).collect(),
            ..Default::default()
        }
    }

    #[test]
    fn the_loop_brings_each_moved_project_this_mac_hosts_up_to_date_from_its_server() {
        use crate::project_tasks::tests::{tracker, Fake};
        use serde_json::json;
        use std::cell::RefCell;
        use std::rc::Rc;
        let Some((folder, bd)) = tracker() else {
            return;
        };
        let fake = Rc::new(Fake::default());
        let moved = project_tasks::import(&bd, fake.as_ref()).unwrap();
        assert_eq!(moved.seq, 4);
        fake.change(
            "tt-3",
            json!({ "title": "Renamed on the server", "updated_at": "2026-12-04T00:00:00Z" }),
        );
        let not_moved = tempfile::tempdir().unwrap();
        let project = |id: &str, folder: &Path, host: &str| -> Project {
            serde_json::from_value(json!({ "id": id, "name": id, "folder": folder,
                "kitchen": { "host": host, "name": "k" } }))
            .unwrap()
        };
        let projects = [
            project("p-moved", folder.path(), "local"),
            project("p-not-moved", not_moved.path(), "local"),
            // On another Mac, and one this Mac only joined: neither copy is this Mac's to keep.
            project("p-remote", folder.path(), "mini"),
            project("p-joined", folder.path(), "local"),
        ];
        let dir = tempfile::tempdir().unwrap();
        let asked = RefCell::new(Vec::new());
        let server = |id: &str| -> std::result::Result<Box<dyn project_tasks::Server>, String> {
            asked.borrow_mut().push(id.to_string());
            Ok(Box::new(Rc::clone(&fake)))
        };
        let hosts = |id: &str| id != "p-joined";
        let mut search = || Ok(bd.path.clone());

        // Stopped: nothing is read or written.
        tick_with(
            dir.path(),
            &projects,
            &hosts,
            &|| false,
            &mut search,
            &server,
        )
        .unwrap();
        assert!(asked.borrow().is_empty());
        assert_eq!(bd.title("tt-3"), "Other");

        tick_with(
            dir.path(),
            &projects,
            &hosts,
            &|| true,
            &mut search,
            &server,
        )
        .unwrap();
        assert_eq!(*asked.borrow(), ["p-moved"]);
        assert_eq!(bd.title("tt-3"), "Renamed on the server");
        let copy = read(dir.path(), "p-moved").unwrap();
        assert_eq!((copy.seq, copy.error), (5, None));
    }

    #[test]
    fn a_pass_the_person_stopped_isnt_a_failure() {
        let dir = tempfile::tempdir().unwrap();
        pass(dir.path(), "p1", 10, |_| Ok(found(7, &[], &[]))).unwrap();
        let copy = pass(dir.path(), "p1", 20, |_| Err(project_tasks::STOPPED.into())).unwrap();
        assert_eq!((copy.seq, copy.matched, copy.error), (7, Some(10), None));
    }

    #[test]
    fn got_it_clears_only_what_the_host_was_shown() {
        let dir = tempfile::tempdir().unwrap();
        pass(dir.path(), "p1", 10, |_| Ok(found(7, &["t-1"], &[]))).unwrap();
        // Put back after the Board last drew the note.
        pass(dir.path(), "p1", 20, |_| Ok(found(8, &["t-2"], &[]))).unwrap();
        let copy = seen(dir.path(), "p1", &["t-1".to_string()]).unwrap();
        assert_eq!(copy.put_back, ["t-2"]);
        assert_eq!(read(dir.path(), "p1").unwrap().put_back, ["t-2"]);
    }

    #[test]
    fn the_board_doesnt_wait_behind_a_pass_or_run_one_once_stopped() {
        use serde_json::json;
        let dir = tempfile::tempdir().unwrap();
        pass(dir.path(), "p1", 10, |_| Ok(found(7, &["t-1"], &[]))).unwrap();
        let project: Project = serde_json::from_value(json!({ "id": "p1", "name": "p1",
            "folder": dir.path(), "kitchen": { "host": "local", "name": "k" } }))
        .unwrap();
        let asked = std::cell::Cell::new(0);
        let server = |_: &str| -> std::result::Result<Box<dyn project_tasks::Server>, String> {
            asked.set(asked.get() + 1);
            Err("not asked in this test".into())
        };
        let saved = read(dir.path(), "p1").unwrap();
        // Everything is stopped: the copy is as the last pass left it.
        let copy = mirror_project(
            dir.path(),
            &project,
            String::new(),
            &server,
            &|| false,
            true,
        )
        .unwrap();
        assert_eq!((copy, asked.get()), (saved.clone(), 0));
        // Another pass holds bd: the Board gets the saved copy at once instead of waiting.
        let held = hold(&ONE_PASS);
        let copy = mirror_project(
            dir.path(),
            &project,
            String::new(),
            &server,
            &|| true,
            false,
        )
        .unwrap();
        drop(held);
        assert_eq!((copy, asked.get()), (saved, 0));
    }

    #[test]
    fn each_pass_starts_after_the_event_bd_had_last_time_even_after_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let mut asked = Vec::new();
        pass(dir.path(), "p1", 10, |since| {
            asked.push(since);
            Ok(found(7, &[], &[]))
        })
        .unwrap();
        // Read back from its file, as after the app restarted.
        pass(dir.path(), "p1", 20, |since| {
            asked.push(since);
            Ok(found(9, &[], &[]))
        })
        .unwrap();
        assert_eq!(asked, [0, 7]);
        let copy = read(dir.path(), "p1").unwrap();
        assert_eq!((copy.seq, copy.matched), (9, Some(20)));
        // Another project has its own place.
        assert_eq!(read(dir.path(), "p2").unwrap().seq, 0);
    }

    #[test]
    fn a_failed_pass_keeps_its_place_and_says_why() {
        let dir = tempfile::tempdir().unwrap();
        pass(dir.path(), "p1", 10, |_| Ok(found(7, &[], &[]))).unwrap();
        let copy = pass(dir.path(), "p1", 20, |_| {
            Err("Yoke can't reach the project server: timed out.".into())
        })
        .unwrap();
        assert_eq!((copy.seq, copy.matched), (7, Some(10)));
        assert_eq!(
            copy.error.as_deref(),
            Some("Yoke can't reach the project server: timed out.")
        );
        let mut asked = 0;
        let copy = pass(dir.path(), "p1", 30, |since| {
            asked = since;
            Ok(found(8, &[], &[]))
        })
        .unwrap();
        assert_eq!((asked, copy.error), (7, None));
    }

    #[test]
    fn what_was_put_back_stays_listed_and_what_bd_alone_has_is_the_latest() {
        let dir = tempfile::tempdir().unwrap();
        pass(dir.path(), "p1", 10, |_| Ok(found(7, &["t-1"], &["t-9"]))).unwrap();
        let copy = pass(dir.path(), "p1", 20, |_| Ok(found(8, &["t-2"], &[]))).unwrap();
        // Each is put back once, so the next pass doesn't name t-1 again: it stays listed.
        assert_eq!(copy.put_back, ["t-1", "t-2"]);
        // bd no longer has anything the server lacks.
        assert!(copy.only_in_bd.is_empty());
    }
}
