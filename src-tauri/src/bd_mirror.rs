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

use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::project_tasks::{self, Bd, Mirrored, NotMirrored};
use crate::store::{read_json, write_json, Project};

/// How often a moved project's copy is brought up to date.
pub const EVERY: Duration = Duration::from_secs(30);

const DIR: &str = "bd-mirror";

/// Where a moved project's bd copy stands against its server.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub struct Copy {
    /// The newest server event bd has: the next pass asks from here.
    pub seq: u64,
    /// The room whose log `seq` counts in. A project moved again, to a new room, starts over.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room: Option<String>,
    /// When the latest pass ended, whether or not bd then matched, in ms.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passed: Option<u64>,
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
    /// Said instead of the rest: why Yoke can't tell whether bd here is a copy at all, or that a move
    /// shut it. Never kept in the file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unread: Option<String>,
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

/// One pass over `project`, kept in `room`: `run` brings bd up to date from the event after the
/// one it had last time, and what it found is kept, with what it put back this time. A pass that
/// failed keeps the place, so the next one asks again, and what it found before failing is kept
/// too. The file is read again after `run`, so what the host marked seen meanwhile stays seen.
pub(crate) fn pass(
    dir: &Path,
    project: &str,
    room: Option<&str>,
    now: &dyn Fn() -> u64,
    run: impl FnOnce(u64) -> std::result::Result<Mirrored, NotMirrored>,
) -> Result<(Copy, Vec<String>)> {
    let since = {
        let _files = hold(&FILES);
        let copy = read(dir, project)?;
        match (copy.room.as_deref(), room) {
            // Moved again: the new room's events count from the first.
            (Some(was), Some(now)) if was != now => 0,
            _ => copy.seq,
        }
    };
    let ran = run(since);
    let now_ms = now();
    let _files = hold(&FILES);
    let mut copy = read(dir, project)?;
    let found = match ran {
        Ok(m) => m,
        // Stopped by the person: nothing failed, and the next pass after Resume goes on from here.
        Err(NotMirrored::Stopped) => return Ok((copy, Vec::new())),
        Err(NotMirrored::Failed(e)) => {
            copy.passed = Some(now_ms);
            copy.error = Some(e);
            write_json(&path(dir, project), &copy)?;
            return Ok((copy, Vec::new()));
        }
    };
    copy.passed = Some(now_ms);
    if found.error.is_none() {
        copy.seq = found.seq;
        if let Some(room) = room {
            copy.room = Some(room.to_string());
        }
        copy.matched = Some(now_ms);
    }
    copy.error = found.error;
    for id in &found.put_back {
        if !copy.put_back.contains(id) {
            copy.put_back.push(id.clone());
        }
    }
    copy.only_in_bd = found.only_in_bd;
    copy.comments_only_in_bd = found.comments_only_in_bd;
    copy.status_bd_lacks = found.status_bd_lacks;
    copy.not_taken = found.not_taken;
    write_json(&path(dir, project), &copy)?;
    Ok((copy, found.put_back))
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
    now: &dyn Fn() -> u64,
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
    let room = project_tasks::room_of(dir, &project.id).map_err(BridgeError::Refused)?;
    let bd = Bd {
        folder: project.folder.clone().into(),
        path,
        room: room.clone().unwrap_or_default(),
    };
    let (copy, put_back) = pass(dir, &project.id, room.as_deref(), now, |since| {
        let server = server(&project.id)?;
        project_tasks::mirror_while(&bd, server.as_ref(), since, running)
    })?;
    // Each time one is put back, even one still listed from before the host's Got it.
    if !put_back.is_empty() {
        crate::applog::write(&format!(
            "bd copy of {}: put back to what the project server says: {}",
            project.name,
            put_back.join(", ")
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
/// An error, for the person, when its record can't be read: it may be one.
pub(crate) fn kept_here(dir: &Path, project: &Project) -> std::result::Result<bool, String> {
    Ok(project.is_local() && crate::server_move::moved(dir, &project.id)?.is_some())
}

/// `kept_here` for what is safe to hold back: a project whose record can't be read may have moved.
pub(crate) fn may_be_kept_here(dir: &Path, project: &Project) -> bool {
    kept_here(dir, project).unwrap_or(true)
}

/// What the Board says of `project`'s bd: what `copy` finds when it is a copy, that Yoke can't tell
/// when its record can't be read, that a move of it was cut off, and for any other project what
/// `another` finds: that another project's move shut the bd they share, if one did.
pub(crate) fn on_board(
    dir: &Path,
    project: &Project,
    copy: impl FnOnce() -> Result<Copy>,
    another: impl FnOnce() -> Option<String>,
) -> Result<Option<Copy>> {
    match kept_here(dir, project) {
        Ok(true) => copy().map(Some),
        Ok(false) => match crate::server_move::read(dir, &project.id) {
            Ok(None) => Ok(another().map(unread)),
            _ => Ok(crate::server_move::unsettled(dir, &project.id).map(|why| unread(why.into()))),
        },
        Err(why) => Ok(Some(unread(why))),
    }
}

fn unread(why: String) -> Copy {
    Copy {
        unread: Some(why),
        ..Copy::default()
    }
}

/// The server of a moved project.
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
    let mut search = || bridge.local_search_path();
    if let Err(e) = crate::server_move::open_left(dir, running, &crate::chat::now_ms, &mut search) {
        crate::applog::write(&format!("bd left read-only by a move: {e}"));
    }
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
        // One whose record can't be read has no server to ask; the Board says so.
        if !hosts(&project.id) || kept_here(dir, project) != Ok(true) {
            continue;
        }
        let path = match &path {
            Some(p) => p.clone(),
            None => path.insert(search()?).clone(),
        };
        // One project's file that can't be kept doesn't hold up the others.
        if let Err(e) = mirror_project(
            dir,
            project,
            path,
            server,
            running,
            true,
            &crate::chat::now_ms,
        ) {
            crate::applog::write(&format!("bd copy of {}: {e}", project.name));
        }
    }
    Ok(())
}

/// What the Board shows of `project`'s copy: as the loop's last pass left it, when that ended
/// within [`EVERY`], since the loop runs the next; else a pass of the Board's own, which doesn't
/// wait behind one under way.
pub(crate) fn for_board(
    dir: &Path,
    project: &Project,
    path: String,
    server: ServerOf,
    running: &dyn Fn() -> bool,
    now: &dyn Fn() -> u64,
) -> Result<Copy> {
    let saved = read(dir, &project.id)?;
    let every = u64::try_from(EVERY.as_millis()).unwrap_or(u64::MAX);
    if saved
        .passed
        // A stamp ahead of the clock (it was set back) is old, not fresh.
        .is_some_and(|t| now().checked_sub(t).is_some_and(|age| age < every))
    {
        return Ok(saved);
    }
    mirror_project(dir, project, path, server, running, false, now)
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

    /// Held by each test that runs a whole pass: those share `ONE_PASS`, and one that finds it
    /// held by another test runs none.
    static WHOLE_PASSES: Mutex<()> = Mutex::new(());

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
        let _serial = hold(&WHOLE_PASSES);
        use crate::project_tasks::tests::{tracker, Fake};
        use serde_json::json;
        use std::cell::RefCell;
        use std::rc::Rc;
        let Some((folder, bd)) = tracker() else {
            return;
        };
        // The room `keep_moved` says it went to.
        let bd = Bd {
            room: "room".into(),
            ..bd
        };
        let fake = Rc::new(Fake::default());
        let moved = project_tasks::import(&bd, fake.as_ref(), false).unwrap();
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
        for id in ["p-moved", "p-remote", "p-joined"] {
            crate::server_move::keep_moved(dir.path(), id);
        }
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
    fn the_board_says_when_yoke_cant_tell_whether_bd_is_a_copy() {
        let dir = tempfile::tempdir().unwrap();
        let project: Project = serde_json::from_value(serde_json::json!({ "id": "P",
            "name": "Site", "folder": dir.path(), "kitchen": { "host": "local", "name": "k" } }))
        .unwrap();
        let board =
            |copy: fn() -> Result<Copy>| on_board(dir.path(), &project, copy, || None).unwrap();
        assert_eq!(board(|| unreachable!()), None);
        crate::server_move::keep_moved(dir.path(), "P");
        assert_eq!(board(|| Ok(Copy::default())), Some(Copy::default()));
        std::fs::write(dir.path().join("project-server/P.json"), "{").unwrap();
        let said = board(|| unreachable!()).unwrap().unread.unwrap();
        assert!(
            said.starts_with("Yoke can't read its record of whether this project moved"),
            "{said}"
        );
    }

    #[test]
    fn a_pass_the_person_stopped_isnt_a_failure() {
        let dir = tempfile::tempdir().unwrap();
        pass(dir.path(), "p1", None, &|| 10, |_| Ok(found(7, &[], &[]))).unwrap();
        let copy = pass(dir.path(), "p1", None, &|| 20, |_| {
            Err(NotMirrored::Stopped)
        })
        .unwrap()
        .0;
        assert_eq!((copy.seq, copy.matched, copy.error), (7, Some(10), None));
        // Not stamped either, so the Board runs its own pass after Resume.
        assert_eq!(copy.passed, Some(10));
    }

    #[test]
    fn got_it_clears_only_what_the_host_was_shown() {
        let dir = tempfile::tempdir().unwrap();
        pass(dir.path(), "p1", None, &|| 10, |_| {
            Ok(found(7, &["t-1"], &[]))
        })
        .unwrap();
        // Put back after the Board last drew the note.
        pass(dir.path(), "p1", None, &|| 20, |_| {
            Ok(found(8, &["t-2"], &[]))
        })
        .unwrap();
        let copy = seen(dir.path(), "p1", &["t-1".to_string()]).unwrap();
        assert_eq!(copy.put_back, ["t-2"]);
        assert_eq!(read(dir.path(), "p1").unwrap().put_back, ["t-2"]);
    }

    #[test]
    fn the_board_doesnt_wait_behind_a_pass_or_run_one_once_stopped() {
        let _serial = hold(&WHOLE_PASSES);
        use serde_json::json;
        let dir = tempfile::tempdir().unwrap();
        pass(dir.path(), "p1", None, &|| 10, |_| {
            Ok(found(7, &["t-1"], &[]))
        })
        .unwrap();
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
            &|| 0,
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
            &|| 0,
        )
        .unwrap();
        drop(held);
        assert_eq!((copy, asked.get()), (saved, 0));
    }

    #[test]
    fn each_pass_starts_after_the_event_bd_had_last_time_even_after_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let mut asked = Vec::new();
        pass(dir.path(), "p1", None, &|| 10, |since| {
            asked.push(since);
            Ok(found(7, &[], &[]))
        })
        .unwrap();
        // Read back from its file, as after the app restarted.
        pass(dir.path(), "p1", None, &|| 20, |since| {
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
        pass(dir.path(), "p1", None, &|| 10, |_| Ok(found(7, &[], &[]))).unwrap();
        let copy = pass(dir.path(), "p1", None, &|| 20, |_| {
            Err("Yoke can't reach the project server: timed out.".into())
        })
        .unwrap()
        .0;
        assert_eq!((copy.seq, copy.matched), (7, Some(10)));
        assert_eq!(
            copy.error.as_deref(),
            Some("Yoke can't reach the project server: timed out.")
        );
        let mut asked = 0;
        let copy = pass(dir.path(), "p1", None, &|| 30, |since| {
            asked = since;
            Ok(found(8, &[], &[]))
        })
        .unwrap()
        .0;
        assert_eq!((asked, copy.error), (7, None));
    }

    #[test]
    fn what_was_put_back_stays_listed_and_what_bd_alone_has_is_the_latest() {
        let dir = tempfile::tempdir().unwrap();
        pass(dir.path(), "p1", None, &|| 10, |_| {
            Ok(found(7, &["t-1"], &["t-9"]))
        })
        .unwrap();
        let copy = pass(dir.path(), "p1", None, &|| 20, |_| {
            Ok(found(8, &["t-2"], &[]))
        })
        .unwrap()
        .0;
        // Each is put back once, so the next pass doesn't name t-1 again: it stays listed.
        assert_eq!(copy.put_back, ["t-1", "t-2"]);
        // bd no longer has anything the server lacks.
        assert!(copy.only_in_bd.is_empty());
    }

    #[test]
    fn what_a_pass_found_before_bd_failed_to_take_a_memory_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        pass(dir.path(), "p1", None, &|| 10, |_| Ok(found(7, &[], &[]))).unwrap();
        let why = "bd didn't take the project server's version of plan.";
        let (copy, put_back) = pass(dir.path(), "p1", None, &|| 20, |_| {
            Ok(Mirrored {
                error: Some(why.into()),
                ..found(9, &["t-1"], &["t-9"])
            })
        })
        .unwrap();
        assert_eq!(copy.put_back, ["t-1"]);
        assert_eq!(copy.only_in_bd, ["t-9"]);
        assert_eq!(put_back, ["t-1"]);
        // bd doesn't match yet: the place and when it last matched stay, and the error says why.
        assert_eq!(
            (copy.seq, copy.matched, copy.passed),
            (7, Some(10), Some(20))
        );
        assert_eq!(copy.error.as_deref(), Some(why));
        assert_eq!(read(dir.path(), "p1").unwrap(), copy);
    }

    #[test]
    fn a_project_moved_again_to_a_new_room_reads_that_room_from_its_first_event() {
        let dir = tempfile::tempdir().unwrap();
        let asked = std::cell::RefCell::new(Vec::new());
        let run = |room: Option<&str>, now: u64, seq: u64| {
            pass(dir.path(), "p1", room, &|| now, |since| {
                asked.borrow_mut().push(since);
                Ok(found(seq, &[], &[]))
            })
            .unwrap()
            .0
        };
        // A copy saved before rooms were kept takes the room it is in now as its own.
        run(None, 10, 40);
        let copy = run(Some("room-a"), 20, 41);
        assert_eq!(copy.room.as_deref(), Some("room-a"));
        let copy = run(Some("room-b"), 30, 3);
        assert_eq!(*asked.borrow(), [0, 40, 0]);
        assert_eq!((copy.seq, copy.room.as_deref()), (3, Some("room-b")));
        run(Some("room-b"), 40, 4);
        assert_eq!(*asked.borrow(), [0, 40, 0, 3]);
    }

    #[test]
    fn a_failed_pass_in_a_new_room_asks_that_room_from_the_start_again() {
        let dir = tempfile::tempdir().unwrap();
        pass(dir.path(), "p1", Some("room-a"), &|| 10, |_| {
            Ok(found(40, &[], &[]))
        })
        .unwrap();
        pass(dir.path(), "p1", Some("room-b"), &|| 20, |_| {
            Err(NotMirrored::Failed("offline".into()))
        })
        .unwrap();
        let mut asked = None;
        pass(dir.path(), "p1", Some("room-b"), &|| 30, |since| {
            asked = Some(since);
            Ok(found(2, &[], &[]))
        })
        .unwrap();
        assert_eq!(asked, Some(0));
    }

    #[test]
    fn something_put_back_again_before_got_it_is_said_again() {
        let dir = tempfile::tempdir().unwrap();
        let (_, first) = pass(dir.path(), "p1", None, &|| 10, |_| {
            Ok(found(7, &["t-1"], &[]))
        })
        .unwrap();
        let (copy, again) = pass(dir.path(), "p1", None, &|| 20, |_| {
            Ok(found(8, &["t-1"], &[]))
        })
        .unwrap();
        assert_eq!(
            (first, again),
            (vec!["t-1".to_string()], vec!["t-1".to_string()])
        );
        // Listed once.
        assert_eq!(copy.put_back, ["t-1"]);
    }

    #[test]
    fn the_board_reads_the_loops_recent_pass_and_runs_its_own_once_that_is_old() {
        let _serial = hold(&WHOLE_PASSES);
        use serde_json::json;
        let dir = tempfile::tempdir().unwrap();
        pass(dir.path(), "p1", None, &|| 1_000, |_| {
            Ok(found(7, &[], &[]))
        })
        .unwrap();
        let project: Project = serde_json::from_value(json!({ "id": "p1", "name": "p1",
            "folder": dir.path(), "kitchen": { "host": "local", "name": "k" } }))
        .unwrap();
        let asked = std::cell::Cell::new(0);
        let server = |_: &str| -> std::result::Result<Box<dyn project_tasks::Server>, String> {
            asked.set(asked.get() + 1);
            Err("offline".into())
        };
        let saved = read(dir.path(), "p1").unwrap();
        let copy = for_board(
            dir.path(),
            &project,
            String::new(),
            &server,
            &|| true,
            &|| 30_999,
        )
        .unwrap();
        assert_eq!((copy, asked.get()), (saved, 0));
        let copy = for_board(
            dir.path(),
            &project,
            String::new(),
            &server,
            &|| true,
            &|| 31_000,
        )
        .unwrap();
        assert_eq!(asked.get(), 1);
        assert_eq!(copy.error.as_deref(), Some("offline"));
        // Stamped when it ended, by the clock the Board asked with.
        assert_eq!(copy.passed, Some(31_000));
        // A pass that failed is recent too: the Board doesn't ask again until the loop's turn.
        let copy = for_board(
            dir.path(),
            &project,
            String::new(),
            &server,
            &|| true,
            &|| 31_001,
        )
        .unwrap();
        assert_eq!((asked.get(), copy.error.as_deref()), (1, Some("offline")));
        // A pass stamped ahead of the clock, which was set back since, is old.
        let copy = for_board(
            dir.path(),
            &project,
            String::new(),
            &server,
            &|| true,
            &|| 20_000,
        )
        .unwrap();
        assert_eq!((asked.get(), copy.passed), (2, Some(20_000)));
    }

    #[test]
    fn a_pass_in_a_new_room_that_bd_didnt_fully_take_asks_that_room_from_the_start_again() {
        let dir = tempfile::tempdir().unwrap();
        pass(dir.path(), "p1", Some("room-a"), &|| 10, |_| {
            Ok(found(40, &[], &[]))
        })
        .unwrap();
        pass(dir.path(), "p1", Some("room-b"), &|| 20, |_| {
            Ok(Mirrored {
                error: Some("bd didn't take the project server's version of plan.".into()),
                ..found(3, &[], &[])
            })
        })
        .unwrap();
        let mut asked = None;
        pass(dir.path(), "p1", Some("room-b"), &|| 30, |since| {
            asked = Some(since);
            Ok(found(3, &[], &[]))
        })
        .unwrap();
        assert_eq!(asked, Some(0));
    }

    #[test]
    fn a_pass_is_stamped_when_it_ends() {
        let dir = tempfile::tempdir().unwrap();
        let clock = std::cell::Cell::new(10);
        let (copy, _) = pass(dir.path(), "p1", None, &|| clock.get(), |_| {
            clock.set(25_000);
            Ok(found(7, &[], &[]))
        })
        .unwrap();
        assert_eq!((copy.passed, copy.matched), (Some(25_000), Some(25_000)));
    }
}
