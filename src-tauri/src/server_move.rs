//! Moves a project on this Mac to its project server, when its creator asks, and keeps the record
//! of it: `project-server/<project>.json` names the server (relay and room), who moved it and when.
//! That record is what says a project has moved. It is written before bd is touched and marked done
//! only once the server has finished, so a move under way, or one that failed, never reads as moved.
//! `project_tasks::import` does the moving; there is no way back from it.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::audit::{self, Actor, Fact};
use crate::project_tasks::{self, why_not, Bd, Failed, Refusal, Server};
use crate::store::{read_json, write_json, Project};

/// Whether this build offers the move. A released app must not: AGENTS.md's "What leaves the Mac"
/// has to name what a moved project's Mac sends first. Taking this away is what turns it on.
pub const OFFERED: bool = cfg!(any(test, feature = "dev-tools"));

const DIR: &str = "project-server";

const IMPORT: &str = "/import?after=0";

/// Where a project went, and who moved it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Binding {
    pub relay: String,
    pub room: String,
    /// The person who moved it, by name.
    pub by: String,
    /// When they asked, in ms since the epoch.
    pub asked: u64,
    /// When the server had it all, in ms. None while a move is under way or its end isn't known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moved: Option<u64>,
    /// The server said it holds nothing of the project, and the record is kept only until bd here
    /// takes writes again.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub nothing_there: bool,
    /// The project's folder, whose bd that is: the project may be gone from Yoke by then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<PathBuf>,
    /// How many events the project's thread held just before the server was last asked to finish. If
    /// it did, that is where its chat there starts, however long its answer took to reach this Mac.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_from: Option<usize>,
}

fn path(dir: &Path, project: &str) -> PathBuf {
    dir.join(DIR).join(format!("{project}.json"))
}

/// `project`'s record, a move not known to have ended included.
pub fn read(dir: &Path, project: &str) -> io::Result<Option<Binding>> {
    read_json(&path(dir, project))
}

/// `read`, whose error is for the person. It is asked for every few seconds, so what the system said
/// is logged only when it changes for that record.
pub fn record(dir: &Path, project: &str) -> Result<Option<Binding>, String> {
    static LOGGED: Mutex<BTreeMap<PathBuf, String>> = Mutex::new(BTreeMap::new());
    read(dir, project).map_err(|e| {
        let line = format!("{DIR}/{project}.json: {e}");
        let mut logged = LOGGED.lock().unwrap_or_else(|e| e.into_inner());
        if changed(&mut logged, path(dir, project), &line) {
            crate::applog::write(&line);
        }
        format!("Yoke can't read its record of whether this project moved to its project server ({DIR}/{project}.json in Yoke's data folder), so it can't tell whether its tasks and chat here are current. Until it can, nothing here is sent there or changed.")
    })
}

/// Whether `line` isn't what was last logged of the record at `path`, which it then is.
fn changed(logged: &mut BTreeMap<PathBuf, String>, path: PathBuf, line: &str) -> bool {
    logged.insert(path, line.into()).as_deref() != Some(line)
}

/// The server `project` lives on, once it has moved there. A record that can't be read is an error,
/// never taken for a project that hasn't moved.
pub fn moved(dir: &Path, project: &str) -> Result<Option<Binding>, String> {
    Ok(record(dir, project)?.filter(|b| b.moved.is_some()))
}

fn write(dir: &Path, project: &str, binding: &Binding) -> Result<(), String> {
    write_json(&path(dir, project), binding).map_err(|e| {
        let why = why_not("where a project moves to", &e);
        format!("Yoke couldn't save where the project moves to: {why}.")
    })
}

/// Said when something would delete, or leave behind, the room that holds a moved project.
pub const KEPT: &str = "This project is on its project server, which holds the only live copy of its tasks and chat. Yoke can't stop sharing, move or remove it yet without erasing that for everyone.";

/// Said instead while a move isn't known to have ended.
pub const MAYBE_KEPT: &str = "A move of this project to its project server isn't settled, so that server may hold the only live copy of its tasks. Finish the move in Project details first.";

/// Said when something has to wait for a move under way on this Mac.
const MOVING_NOW: &str = "A project is already moving. Wait until it's done.";

/// Said when a project's folder would change to one whose bd isn't the one its move made read-only.
pub const SAME_BD: &str = "This project is on its project server, and bd in its folder is a read-only copy of what is there. Its folder can only change to where that same folder is now, since Yoke would make bd read-only in any other.";

/// Said instead when bd in the project's folder may be shut by a move that didn't go through.
const FINISH_FIRST: &str = "bd in this project's folder may be read-only from a move to its project server that isn't settled. Press Finish the move in Project details before you change the folder.";

/// Refuses to change `project`'s folder to `new` while its move is recorded, unless its old folder's
/// bd is the one that is there now. Yoke would shut a bd of that folder's own, and lose track of the
/// one the move shut. `shut` says whether bd in `new` is shut for a room. The record then names `new`,
/// so bd is opened there once the server is known to hold nothing.
pub fn keep_folder(
    dir: &Path,
    project: &str,
    new: &Path,
    shut: &dyn Fn(&str) -> bool,
) -> Result<(), String> {
    if record(dir, project)?.is_none() {
        return Ok(());
    }
    // A move under way, or a bd being opened, writes the record or deletes it.
    let _one = no_other(&ONE_MOVE).ok_or(MOVING_NOW)?;
    let Some(mut b) = record(dir, project)? else {
        return Ok(());
    };
    let moved = b.moved.is_some();
    // Settling a move opens one bd. While the old folder is there, it is the one to open.
    let elsewhere = moved
        || b.folder
            .as_ref()
            .is_some_and(|old| old == new || !old.exists());
    if !(new.is_dir() && elsewhere && shut(&b.room)) {
        return Err(if moved { SAME_BD } else { FINISH_FIRST }.into());
    }
    if b.folder.as_deref() == Some(new) {
        return Ok(());
    }
    b.folder = Some(new.into());
    write(dir, project, &b)
}

/// Refuses to go on with what would delete `project`'s room, or lose track of it, while its server is
/// there, or may be: a move not known to have ended, or a record that can't be read, counts.
pub fn keep_room(dir: &Path, project: &str) -> Result<(), String> {
    match read(dir, project) {
        Ok(None) => Ok(()),
        Ok(Some(b)) if b.nothing_there => Ok(()),
        Ok(Some(b)) if b.moved.is_some() => Err(KEPT.into()),
        Ok(Some(_)) => Err(MAYBE_KEPT.into()),
        Err(e) => {
            let name = format!("{DIR}/{project}.json");
            why_not(&name, &e);
            Err(cant_tell(&name))
        }
    }
}

/// Said when the record in `name` can't be read, so what a room holds isn't known.
fn cant_tell(name: &str) -> String {
    format!("Yoke can't read its record of where a project moved ({name} in Yoke's data folder), so it can't tell whether this would erase that project's only live copy.")
}

/// `keep_room` for the room with id `room`, whichever project's record names it. A record that can't
/// be read could name any.
pub fn keep_room_id(dir: &Path, room: &str) -> Result<(), String> {
    let files = match std::fs::read_dir(dir.join(DIR)) {
        Ok(files) => files,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => {
            why_not(DIR, &e);
            return Err(cant_tell(DIR));
        }
    };
    for file in files.flatten() {
        let name = file.file_name().to_string_lossy().to_string();
        let Some(project) = name.strip_suffix(".json") else {
            continue;
        };
        if !matches!(read(dir, project), Ok(Some(b)) if b.room != room) {
            keep_room(dir, project)?;
        }
    }
    Ok(())
}

/// The project's room, as a server to move to.
#[derive(Debug, Clone, PartialEq)]
pub struct Room {
    pub relay: String,
    pub room: String,
    /// It is on Yoke's test server, and can move to the live one first.
    pub on_test_server: bool,
    /// How many invited people are let in.
    pub people: usize,
}

/// What Project details shows about moving a project.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum State {
    /// Nothing: this build, this project or this person can't move it.
    Hidden,
    /// It isn't shared, so it has no server to move to.
    ShareFirst,
    /// It is shared on Yoke's test server.
    LiveServerFirst,
    Ready {
        people: usize,
        /// Why it can't all the same, which the person is told when they ask.
        #[serde(skip_serializing_if = "Option::is_none")]
        refused: Option<String>,
    },
    /// A move was started and Yoke doesn't know how it ended.
    Unfinished {
        people: usize,
    },
    Moved {
        by: String,
        at: u64,
    },
    /// Yoke can't tell, for this reason.
    Unreadable {
        why: String,
    },
}

/// Why `project` can't move for the bd it uses, if so. bd becomes read-only where it is, for good, so
/// one that another of `others` uses too stays: that one has no server to write to. So does one whose
/// settings file is another's too, since that is what makes it read-only. `home` says where a
/// project's bd is, or none when it has none; one it can't say counts as shared. `others` are all the
/// projects in Yoke now, this one included, which must still have the same folder.
pub fn shared_bd(
    project: &Project,
    others: &[Project],
    home: &dyn Fn(&Project) -> Result<Option<project_tasks::Home>, String>,
) -> Option<String> {
    match others.iter().find(|o| o.id == project.id) {
        None => return Some("This project was just removed from Yoke.".into()),
        Some(now) if now.folder != project.folder => {
            return Some("This project's folder was just changed. Try again.".into())
        }
        Some(_) => {}
    }
    let mine = match home(project) {
        Ok(Some(mine)) => mine,
        Ok(None) => return Some("Yoke can't find this project's bd.".into()),
        Err(why) => return Some(why),
    };
    for other in others.iter().filter(|o| o.id != project.id && o.is_local()) {
        let name = &other.name;
        match home(other) {
            Ok(Some(at)) if at.folder == mine.folder || at.settings == mine.settings => {
                let what = match at.folder == mine.folder {
                    true => "bd",
                    false => "bd settings file",
                };
                return Some(format!("{name} uses the same {what} as this project, so moving this one would make bd read-only for {name} too, for good. Remove {name} from Yoke or give it a {what} of its own, then try again."));
            }
            Ok(_) => {}
            Err(e) => {
                crate::applog::write(&format!("bd of {name}: {e}"));
                return Some(format!("Yoke couldn't check whether {name} uses the same bd as this project, which moving this one would make read-only for {name} too, for good. Make sure the folder of {name} is there, or remove {name} from Yoke, then try again."));
            }
        }
    }
    None
}

/// Whether `project`, whose tasks are in bd when `in_bd`, can move to the server of its `room`. Its
/// server says whether the person signed in made the project: only they may move it. `refused` says
/// why it can't move whoever asks, if so.
pub fn look(
    dir: &Path,
    project: &Project,
    in_bd: bool,
    room: Option<&Room>,
    server: &dyn Fn(&Room) -> Box<dyn Server>,
    refused: &dyn Fn() -> Option<String>,
    shut: &dyn Fn(&str) -> bool,
) -> Result<State, String> {
    let kept = match record(dir, &project.id) {
        Ok(kept) => kept,
        Err(why) => return Ok(State::Unreadable { why }),
    };
    if let Some((b, at)) = kept.as_ref().and_then(|b| Some((b, b.moved?))) {
        return Ok(State::Moved {
            by: b.by.clone(),
            at,
        });
    }
    let people = room.map_or(0, |r| r.people);
    // The person who started it is here: they are told it isn't settled whatever became of its
    // folder, its room or its server since.
    if OFFERED && kept.is_some() {
        return Ok(State::Unfinished { people });
    }
    let beads = Path::new(&project.folder).join(".beads");
    if !OFFERED || !project.is_local() || !in_bd || !beads.is_dir() {
        return Ok(State::Hidden);
    }
    let Some(room) = room else {
        return Ok(State::ShareFirst);
    };
    if room.on_test_server {
        return Ok(State::LiveServerFirst);
    }
    match server(room).ask("GET", IMPORT, None) {
        // bd is shut by a move whose record is gone: finishing it is what opens bd.
        Ok(_) if shut(&room.room) => Ok(State::Unfinished { people }),
        Ok(_) => Ok(State::Ready {
            people,
            refused: refused(),
        }),
        Err(r) => match r.code.as_deref() {
            Some("tasks_on_server") => Ok(State::Unfinished { people }),
            Some("host_only") => Ok(State::Hidden),
            // Its room there is gone, though this Mac may not have heard yet.
            _ if r.gone().is_some() => Ok(State::ShareFirst),
            _ => Err(r.why),
        },
    }
}

/// The server a move of `project` goes to: the one its unfinished move went to, connected now or not,
/// since only that one can say how it ended; else that of its `live` room.
pub fn target(dir: &Path, project: &str, live: Option<Room>) -> Result<Room, String> {
    if let Some(b) = record(dir, project)? {
        // It is sent the person's sign-in.
        if !crate::relay::trusted(&b.relay, &crate::relay::base()) {
            return Err(
                "Yoke doesn't know the server this move went to, so it can't sign in there.".into(),
            );
        }
        return Ok(Room {
            relay: b.relay,
            room: b.room,
            on_test_server: false,
            people: 0,
        });
    }
    live.filter(|room| !room.on_test_server)
        .ok_or_else(|| "Share this project on Yoke's live server first.".into())
}

/// A move of `project`, whose bd is `bd`, to `server` in `room`.
pub struct Move<'a> {
    pub dir: &'a Path,
    pub project: &'a Project,
    pub bd: &'a Bd,
    pub server: &'a dyn Server,
    pub room: &'a Room,
    /// The person who asked.
    pub by: Actor,
    /// False once everything is stopped.
    pub running: &'a dyn Fn() -> bool,
    pub now: &'a dyn Fn() -> u64,
    /// Why the project can't move, if so. A move already started is settled then, and goes no
    /// further.
    pub refused: &'a dyn Fn() -> Option<String>,
    /// How many events the project's thread holds.
    pub said: &'a dyn Fn() -> Result<usize, String>,
    /// Starts the project's chat on its server just before it counts as moved: after that many of
    /// the thread's events, or from here when that isn't known.
    pub start_chat: &'a dyn Fn(Option<usize>) -> Result<(), String>,
}

const STOPPED: &str = "Everything was stopped, so nothing was moved.";
const UNSURE: &str = "Yoke couldn't confirm whether the project server finished the move, so bd on this Mac stays read-only until it can.";
const CHECK_AGAIN: &str = "Press Finish the move to check again.";
const UNSETTLED: &str = "A move of this project to its project server isn't settled, so bd on this Mac may be read-only. Press Finish the move in Project details.";
const NOTHING: &str = "The move to the project server didn't go through, and nothing was moved";
const NOT_BEGUN: &str =
    "Sent nothing to the project server: Yoke couldn't save where the project moves to";
const REOPENED: &str = "The earlier move didn't go through, and bd on this Mac takes writes again. You can try the move again.";
const OPENED: &str =
    "bd on this Mac takes writes again after a move to the project server that didn't go through";
const FOUND: &str = "Moved the project to its project server. This can't be undone";
const LEFT: &str = "Copies already sent may still be on the project server, where only you can open them. The next try deletes them first.";

/// The server, asked nothing more once everything is stopped. After the finish, which alone is asked
/// once, it is asked how that ended anyway: a move Yoke can't look into is worse than one more answer.
struct WhileRunning<'a> {
    server: &'a dyn Server,
    running: &'a dyn Fn() -> bool,
    finishing: std::cell::Cell<bool>,
    /// Run just before the finish, which isn't sent when this fails.
    before_finish: &'a dyn Fn() -> Result<(), String>,
}

impl Server for WhileRunning<'_> {
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        if !self.finishing.get() && !(self.running)() {
            return Err(Refusal {
                code: Some(project_tasks::NEVER_SENT.into()),
                why: STOPPED.into(),
            });
        }
        self.server.ask(method, path, body)
    }
    fn ask_once(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        let not_sent = |why| Refusal {
            code: Some(project_tasks::NEVER_SENT.into()),
            why,
        };
        (self.before_finish)().map_err(not_sent)?;
        // Asked last: a long thread takes a while to read, and the finish can't be taken back.
        if !(self.running)() {
            return Err(not_sent(STOPPED.into()));
        }
        self.finishing.set(true);
        self.server.ask_once(method, path, body)
    }
}

/// One move at a time on this Mac, so a second press never runs beside the first.
static ONE_MOVE: Mutex<()> = Mutex::new(());

/// The right to move or settle, unless a move is under way. One that crashed is over.
fn no_other(lock: &Mutex<()>) -> Option<std::sync::MutexGuard<'_, ()>> {
    match lock.try_lock() {
        Ok(g) => Some(g),
        Err(std::sync::TryLockError::Poisoned(e)) => Some(e.into_inner()),
        Err(std::sync::TryLockError::WouldBlock) => None,
    }
}

/// Whether a move is under way on this Mac.
static MOVING: AtomicBool = AtomicBool::new(false);

struct Moving;

impl Moving {
    fn now() -> Moving {
        MOVING.store(true, Ordering::SeqCst);
        Moving
    }
}

impl Drop for Moving {
    fn drop(&mut self) {
        MOVING.store(false, Ordering::SeqCst);
    }
}

/// What the Board says of a `project` whose move was cut off, so that whoever finds bd read-only
/// knows why. Nothing while a move is under way.
pub fn unsettled(dir: &Path, project: &str) -> Option<&'static str> {
    let cut_off = matches!(read(dir, project), Ok(Some(b)) if b.moved.is_none());
    (OFFERED && cut_off && !MOVING.load(Ordering::SeqCst)).then_some(UNSETTLED)
}

/// What the Board says of `project`, which has no record of a move, when its bd is shut for `room`.
/// `own` is the project's own room. For any other, another project's move did it, which is named when
/// it is one of `projects`; `home` says where a project's bd is, since the line that shuts bd can also
/// be in a settings file two projects share or have copies of. Whose tasks are in such a bd isn't
/// known: two folders can keep theirs in one database. Nothing while a move is under way.
pub fn shut_by(
    dir: &Path,
    project: &Project,
    room: &str,
    own: Option<&str>,
    projects: &[Project],
    home: &dyn Fn(&Project) -> Result<Option<project_tasks::Home>, String>,
) -> Option<String> {
    if MOVING.load(Ordering::SeqCst) {
        return None;
    }
    if OFFERED && own == Some(room) {
        return Some(UNSETTLED.into());
    }
    let files = std::fs::read_dir(dir.join(DIR)).into_iter().flatten();
    let by = files.flatten().find_map(|file| {
        let name = file.file_name().to_string_lossy().to_string();
        let id = name.strip_suffix(".json")?;
        let b = read(dir, id).ok()?.filter(|b| b.room == room)?;
        Some((id.to_string(), b.moved.is_some()))
    });
    let Some((id, moved)) = by else {
        return Some("bd in this project's folder is read-only: a move to a project server made it so, and Yoke can't find a record of which project moved.".into());
    };
    let Some(by) = projects.iter().find(|p| p.id == id) else {
        let settled = match moved {
            true => "",
            false => ", and that move isn't settled",
        };
        return Some(format!("bd in this project's folder is read-only: the move of another project to its project server made it so{settled}. That project isn't in Yoke on this Mac any more."));
    };
    let name = match by.name == project.name {
        true => format!("{} ({})", by.name, by.folder),
        false => by.name.clone(),
    };
    let same =
        matches!((home(project), home(by)), (Ok(Some(a)), Ok(Some(b))) if a.folder == b.folder);
    Some(match (same, moved) {
        (true, true) => format!("This project uses the same bd as {name}, which moved to its project server. bd here is a read-only copy of the tasks of {name}, so change them in {name}."),
        (true, false) => {
            let finish = match OFFERED {
                true => format!(" Press Finish the move in Project details of {name}."),
                false => String::new(),
            };
            format!("This project uses the same bd as {name}, whose move to its project server isn't settled, so bd here is read-only.{finish}")
        }
        (false, _) => format!("bd in this project's folder is read-only: the move of {name} to its project server made it so."),
    })
}

/// Whether any project here has a record of a move, or could get one in this build.
pub fn any(dir: &Path) -> bool {
    OFFERED || std::fs::read_dir(dir.join(DIR)).is_ok_and(|mut files| files.next().is_some())
}

/// Opens each bd that a move left shut though the server holds nothing, once it can be: its folder
/// was away, or couldn't be written to. Its project may be gone from Yoke since.
pub fn open_left(
    dir: &Path,
    running: &dyn Fn() -> bool,
    now: &dyn Fn() -> u64,
    search: &mut dyn FnMut() -> crate::bridge::Result<String>,
) -> crate::bridge::Result<()> {
    let files = match std::fs::read_dir(dir.join(DIR)) {
        Ok(files) => files,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    for file in files.flatten() {
        let name = file.file_name().to_string_lossy().to_string();
        let Some(project) = name.strip_suffix(".json") else {
            continue;
        };
        let left = || {
            let b = read(dir, project).ok()??;
            let folder = b.folder.filter(|f| b.nothing_there && f.exists())?;
            Some((folder, b.room))
        };
        if left().is_none() {
            continue;
        }
        let path = search()?;
        // Read again once no move is under way: one may have settled it.
        let Some(_one) = no_other(&ONE_MOVE) else {
            return Ok(());
        };
        let Some((folder, room)) = left().filter(|_| running()) else {
            continue;
        };
        if (Bd { folder, path, room }).unlock().is_err() {
            continue;
        }
        std::fs::remove_file(self::path(dir, project))?;
        let yoke = Actor {
            name: "Yoke".into(),
            kind: "yoke".into(),
            id: None,
        };
        let fact = Fact::new(now(), "server_move", OPENED.into(), yoke);
        if let Err(e) = audit::record(dir, project, &[fact]) {
            crate::applog::write(&format!(
                "audit log of {project}: {e}; not entered: {OPENED}"
            ));
        }
    }
    Ok(())
}

impl Move<'_> {
    fn log(&self, action: &str) -> io::Result<()> {
        let fact = Fact::new((self.now)(), "server_move", action.into(), self.by.clone());
        audit::record(self.dir, &self.project.id, &[fact])
    }

    /// Logs how it ended. The line that says it was asked for is there already.
    fn log_end(&self, action: &str) {
        if let Err(e) = self.log(action) {
            crate::applog::write(&format!(
                "audit log of {}: {e}; not entered: {action}",
                self.project.name
            ));
        }
    }

    /// Moves the project, or finishes a move whose end wasn't known. When it fails, everything is as
    /// it was, unless only the server knows whether it finished: then bd stays read-only, and the
    /// record stays, so this can be run again to find out.
    pub fn run(&self) -> Result<Binding, String> {
        let _one = no_other(&ONE_MOVE).ok_or(MOVING_NOW)?;
        if !OFFERED {
            return Err("This version of Yoke can't move a project to a server yet.".into());
        }
        if !(self.running)() {
            return Err(STOPPED.into());
        }
        let _moving = Moving::now();
        let id = &self.project.id;
        let before = record(self.dir, id)?;
        if before.as_ref().is_some_and(|b| b.moved.is_some()) {
            return Err("This project is already on its server.".into());
        }
        if before.as_ref().is_some_and(|b| b.nothing_there) {
            return Err(self.reopen());
        }
        let earlier = before.is_some();
        let refused = (self.refused)();
        if let Some(why) = refused.as_ref().filter(|_| !earlier) {
            if !(self.running)() {
                return Err(STOPPED.into());
            }
            // One that was started, or finished, is settled though its record here is gone.
            let there = || {
                let ask = self.server.ask("GET", IMPORT, None);
                ask.is_err_and(|r| r.code.as_deref() == Some("tasks_on_server"))
            };
            if !self.bd.shut_here().unwrap_or(false) && !there() {
                return Err(why.clone());
            }
        }
        self.log("Asked to move the project's tasks and memories to its project server")
            .map_err(|e| {
                let why = why_not("the audit log", &e);
                format!("Nothing was moved: the audit log couldn't be written: {why}.")
            })?;
        let binding = Binding {
            relay: self.room.relay.clone(),
            room: self.room.room.clone(),
            by: self.by.name.clone(),
            asked: (self.now)(),
            moved: None,
            nothing_there: false,
            folder: Some(self.bd.folder.clone()),
            // An earlier finish may turn out to have gone through.
            chat_from: before.as_ref().and_then(|b| b.chat_from),
        };
        if let Err(why) = write(self.dir, id, &binding) {
            self.log_end(NOT_BEGUN);
            return Err(why);
        }
        let binding = RefCell::new(binding);

        let server = WhileRunning {
            server: self.server,
            running: self.running,
            finishing: Default::default(),
            before_finish: &|| {
                // Another project may have been added while this one was sent.
                if let Some(why) = (self.refused)() {
                    return Err(why);
                }
                let said = (self.said)()
                    .map_err(|e| format!("Yoke couldn't read the project's chat: {e}"))?;
                let mut binding = binding.borrow_mut();
                binding.chat_from = Some(said);
                write(self.dir, id, &binding)
            },
        };
        let end = match refused {
            Some(why) => Err(project_tasks::settle(
                self.bd,
                &server,
                format!("{NOTHING}. {why}"),
            )),
            None => project_tasks::import(self.bd, &server, earlier),
        };
        let binding = binding.borrow().clone();
        match end {
            Ok(m) => self.done(
                binding,
                &format!(
                    "Moved the project to its project server: {} tasks, {} comments, {} memories. This can't be undone",
                    m.tasks, m.comments, m.memories
                ),
            ),
            Err(Failed::OnServer) => self.done(binding, FOUND),
            Err(Failed::Unknown(why)) => {
                self.log_end("Couldn't confirm whether the move to the project server finished");
                Err(match why.as_str() {
                    STOPPED => format!(
                        "{UNSURE} {CHECK_AGAIN} Everything is stopped now: press Resume first."
                    ),
                    // Pressed again as the same person, it would say the same.
                    project_tasks::NOT_THEIRS => format!("{UNSURE} {why}"),
                    _ => format!("{UNSURE} {CHECK_AGAIN} {why}"),
                })
            }
            Err(Failed::Unmoved { why, left, shut }) => {
                Err(self.nothing_moved(binding, why, left, shut))
            }
        }
    }

    /// The server has it all: from here the project counts as moved.
    fn done(&self, mut binding: Binding, said: &str) -> Result<Binding, String> {
        // A bd that can't be locked is said by every pass of its mirror, which locks it first too.
        if let Err(e) = self.bd.lock() {
            crate::applog::write(&format!("bd of {}: {e}", self.project.name));
        }
        // Without it, the chat's first pass starts from what the thread holds then.
        if let Err(e) = (self.start_chat)(binding.chat_from) {
            crate::applog::write(&format!("chat of {}: {e}", self.project.name));
        }
        binding.moved = Some((self.now)());
        write(self.dir, &self.project.id, &binding).map_err(|e| {
            format!("The project is on its project server, but not everything here knows yet. Press Finish the move. {e}")
        })?;
        self.log_end(said);
        Ok(binding)
    }

    /// Nothing moved, and the record goes unless bd is still `shut`. Returns why, for the person, with what may be `left` there.
    fn nothing_moved(&self, mut binding: Binding, why: String, left: bool, shut: bool) -> String {
        let (end, why) = match left {
            true => (format!("{NOTHING}. {LEFT}"), format!("{why} {LEFT}")),
            false => (NOTHING.to_string(), why),
        };
        self.log_end(&end);
        // The record stays while bd is shut, so that running this again opens it.
        if shut {
            binding.nothing_there = true;
            return match write(self.dir, &self.project.id, &binding) {
                Ok(()) => why,
                Err(e) => format!("{why} {e}"),
            };
        }
        self.forget(why)
    }

    /// Lets bd take writes again after a move the server is known to hold nothing of, which it
    /// needn't be asked about. Returns what to tell the person.
    fn reopen(&self) -> String {
        if let Err(e) = self.bd.unlock() {
            return match self.bd.folder.exists() {
                true => format!("bd may still be read-only: {e}"),
                false => project_tasks::NO_FOLDER.into(),
            };
        }
        self.log_end(&format!("{NOTHING}. bd on this Mac takes writes again"));
        self.forget(REOPENED.into())
    }

    /// Drops the record. Returns `said`, and why it couldn't be when it couldn't.
    fn forget(&self, said: String) -> String {
        match std::fs::remove_file(path(self.dir, &self.project.id)) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => {
                let why = why_not("the record of a move", &e);
                format!("{said} Yoke couldn't clear its record of the move: {why}.")
            }
            _ => said,
        }
    }
}

/// Keeps a record that `project` moved, for a test of what a moved project does.
#[cfg(test)]
pub(crate) fn keep_moved(dir: &Path, project: &str) {
    keep(dir, project, Some(2));
}

/// Keeps a record of a move of `project` that was cut off.
#[cfg(test)]
pub(crate) fn keep_unsettled(dir: &Path, project: &str) {
    keep(dir, project, None);
}

#[cfg(test)]
fn keep(dir: &Path, project: &str, moved: Option<u64>) {
    let binding = Binding {
        relay: crate::relay::base(),
        room: "room".into(),
        by: "Ada".into(),
        asked: 1,
        moved,
        nothing_there: false,
        folder: None,
        chat_from: None,
    };
    write(dir, project, &binding).unwrap();
}

#[cfg(test)]
pub(crate) mod tests;
