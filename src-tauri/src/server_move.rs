//! Moves a project on this Mac to its project server, when its creator asks, and keeps the record
//! of it: `project-server/<project>.json` names the server (relay and room), who moved it and when.
//! That record is what says a project has moved. It is written before bd is touched and marked done
//! only once the server has finished, so a move under way, or one that failed, never reads as moved.
//! `project_tasks::import` does the moving; there is no way back from it.

use std::cell::RefCell;
use std::collections::BTreeSet;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, TryLockError};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::audit::{self, Actor, Fact};
use crate::auth::AuthError;
use crate::project_tasks::{self, Bd, Failed, Refusal, Server};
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
    /// The account that moved it. Deleting that account erases the project's server copy. While
    /// `moved` is none it is only who tried first; once it is set, the server confirmed them, or
    /// this is none until `confirm_owners` can ask.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    /// The server holds nothing of the project, and the record is kept only until bd here takes
    /// writes again.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub nothing_there: bool,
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

/// The server `project` lives on, once it has moved there.
pub fn moved(dir: &Path, project: &str) -> Option<Binding> {
    read(dir, project)
        .ok()
        .flatten()
        .filter(|b| b.moved.is_some())
}

fn write(dir: &Path, project: &str, binding: &Binding) -> Result<(), String> {
    write_json(&path(dir, project), binding)
        .map_err(|e| format!("Yoke couldn't save where the project moves to: {e}"))
}

/// Said when something would delete, or leave behind, the room that holds a moved project.
pub const KEPT: &str = "This project is on its project server, which holds the only live copy of its tasks and chat. Yoke can't stop sharing, move or remove it yet without erasing that for everyone.";

/// Said instead while a move isn't known to have ended.
pub const MAYBE_KEPT: &str = "A move of this project to its project server isn't settled, so that server may hold the only live copy of its tasks. Finish the move in Project details first.";

/// Said when a project with a record would take its tasks out of bd.
pub const ELSEWHERE: &str = "This project moved to its project server, or a move there isn't settled, so its tasks can't go to Linear. If Project details offers Finish the move, do that first.";

/// Refuses to go on with what would delete `project`'s room, or lose track of it, while its server is
/// there, or may be: a move not known to have ended, or a record that can't be read, counts.
pub fn keep_room(dir: &Path, project: &str) -> Result<(), String> {
    match read(dir, project) {
        Ok(None) => Ok(()),
        Ok(Some(b)) if b.nothing_there => Ok(()),
        Ok(Some(b)) if b.moved.is_some() => Err(KEPT.into()),
        Ok(Some(_)) => Err(MAYBE_KEPT.into()),
        Err(e) => Err(format!(
            "Yoke can't read {DIR}/{project}.json in its data folder, which says where a project moved, so it can't tell whether this would erase that project's only live copy: {e}"
        )),
    }
}

/// `keep_room` for the room with id `room`, whichever project's record names it. A record that can't
/// be read could name any.
pub fn keep_room_id(dir: &Path, room: &str) -> Result<(), String> {
    for project in recorded(dir)? {
        if !matches!(read(dir, &project), Ok(Some(b)) if b.room != room) {
            keep_room(dir, &project)?;
        }
    }
    Ok(())
}

/// Every project with a record.
fn recorded(dir: &Path) -> Result<Vec<String>, String> {
    let files = match std::fs::read_dir(dir.join(DIR)) {
        Ok(files) => files,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => {
            return Err(format!(
                "Yoke can't read {DIR} in its data folder, which says which projects moved: {e}"
            ))
        }
    };
    let names = files.flatten().map(|f| f.file_name());
    Ok(names
        .filter_map(|n| Some(n.to_string_lossy().strip_suffix(".json")?.to_string()))
        .collect())
}

/// Said when a project is asked to move, stop being shared or change trackers while one of those is
/// under way.
pub const BUSY: &str = "Yoke is still moving this project, or changing how it's shared or where its tasks are kept. Try again once that's done.";

/// The projects held, by Yoke's folder and project id.
static HELD: Mutex<BTreeSet<(PathBuf, String)>> = Mutex::new(BTreeSet::new());

/// A project nothing else may move, stop sharing or change the tracker of until this is dropped.
/// Each of those looks at what the others change, then acts after a while on the network.
#[derive(Debug)]
pub struct Hold(PathBuf, String);

impl Hold {
    pub fn project(&self) -> &str {
        &self.1
    }
}

impl Drop for Hold {
    fn drop(&mut self) {
        let mut held = HELD.lock().unwrap_or_else(|e| e.into_inner());
        held.remove(&(self.0.clone(), self.1.clone()));
    }
}

/// Holds `project`, or refuses while something else does.
pub fn hold(dir: &Path, project: &str) -> Result<Hold, String> {
    let mut held = HELD.lock().unwrap_or_else(|e| e.into_inner());
    if !held.insert((dir.into(), project.into())) {
        return Err(BUSY.into());
    }
    Ok(Hold(dir.into(), project.into()))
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
    },
    /// A move was started and Yoke doesn't know how it ended.
    Unfinished {
        people: usize,
    },
    Moved {
        by: String,
        at: u64,
    },
}

/// Whether `project`, whose tasks are in bd when `in_bd`, can move to the server of its `room`. Its
/// server says whether the person signed in made the project: only they may move it.
pub fn look(
    dir: &Path,
    project: &Project,
    in_bd: bool,
    room: Option<&Room>,
    server: &dyn Fn(&Room) -> Box<dyn Server>,
) -> Result<State, String> {
    let kept = read(dir, &project.id).map_err(|e| e.to_string())?;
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
        Ok(_) => Ok(State::Ready { people }),
        Err(r) => match r.code.as_deref() {
            Some("tasks_on_server") => Ok(State::Unfinished { people }),
            Some("host_only") => Ok(State::Hidden),
            _ => Err(r.why),
        },
    }
}

/// The server a move of `project` goes to: the one its unfinished move went to, connected now or not,
/// since only that one can say how it ended; else that of its `live` room.
pub fn target(dir: &Path, project: &str, live: Option<Room>) -> Result<Room, String> {
    if let Some(b) = read(dir, project).map_err(|e| e.to_string())? {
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
    /// The project's, taken before anything about it was looked at.
    pub hold: &'a Hold,
    /// The account signed in, when known.
    pub user: &'a dyn Fn() -> Option<String>,
    pub bd: &'a Bd,
    pub server: &'a dyn Server,
    pub room: &'a Room,
    /// The person who asked.
    pub by: Actor,
    /// False once everything is stopped.
    pub running: &'a dyn Fn() -> bool,
    pub now: &'a dyn Fn() -> u64,
    /// How many events the project's thread holds.
    pub said: &'a dyn Fn() -> Result<usize, String>,
    /// Starts the project's chat on its server just before it counts as moved: after that many of
    /// the thread's events, or from here when that isn't known.
    pub start_chat: &'a dyn Fn(Option<usize>) -> Result<(), String>,
}

const STOPPED: &str = "Everything was stopped, so nothing was moved.";
const UNSURE: &str = "Yoke couldn't confirm whether the project server finished the move, so bd on this Mac stays read-only until it can. Press Finish the move to check again.";
const NOTHING: &str = "The move to the project server didn't go through, and nothing was moved";
const REOPENED: &str = "This project isn't on the project server, and bd on this Mac takes writes again. The project can be moved now.";
const FOUND: &str = "Moved the project to its project server. This can't be undone";
const ERASED: &str = "The account behind the project's move was deleted, with anything the project server held of the project. bd on this Mac takes writes again";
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
                code: Some(project_tasks::NOT_SENT.into()),
                why: STOPPED.into(),
            });
        }
        self.server.ask(method, path, body)
    }
    fn ask_once(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        let not_sent = |why| Refusal {
            code: Some(project_tasks::NOT_SENT.into()),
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

/// While kept, no project on this Mac moves.
pub struct NoMoves(#[allow(dead_code)] MutexGuard<'static, ()>);

pub fn no_moves() -> Result<NoMoves, String> {
    match ONE_MOVE.try_lock() {
        Ok(g) => Ok(NoMoves(g)),
        Err(TryLockError::Poisoned(e)) => Ok(NoMoves(e.into_inner())),
        Err(TryLockError::WouldBlock) => {
            Err("A project is already moving. Wait until it's done.".into())
        }
    }
}

/// An account that was deleted, and with it the server copy of every project it moved.
pub struct Deleted<'a> {
    pub dir: &'a Path,
    pub user: &'a str,
    /// The relay it was deleted on.
    pub relay: &'a str,
    /// The rooms the person was shown as going with it.
    pub rooms: &'a [String],
    /// The projects on this Mac, or why they can't be read.
    pub projects: Result<Vec<Project>, String>,
    /// PATH for bd.
    pub path: String,
    pub by: Actor,
    pub now: u64,
}

impl Deleted<'_> {
    /// Lets each of those projects' bd take writes again, now that it is the only copy, and drops
    /// its record. Returns what couldn't be done, for the person.
    /// Once `running` says everything is stopped, the projects still to come are left as they are.
    pub fn open(&self, _still: &NoMoves, running: &dyn Fn() -> bool) -> Vec<String> {
        let recorded = match recorded(self.dir) {
            Ok(all) => all,
            Err(e) => return vec![e],
        };
        let ids = recorded.iter().take_while(|_| running());
        let left = ids.filter_map(|id| self.open_one(id).err());
        left.collect()
    }

    /// Whether what `binding` moved went with the account.
    fn erased(&self, binding: &Binding) -> bool {
        let same = |a: &str, b: &str| a.trim_end_matches('/') == b.trim_end_matches('/');
        // Who only tried a move may not be the one whose copy is there.
        let known = binding.moved.is_some() || binding.nothing_there;
        let theirs = known && binding.owner.as_deref() == Some(self.user);
        (theirs || self.rooms.contains(&binding.room)) && same(&binding.relay, self.relay)
    }

    /// Whether a record still says a project is where it was erased, or can't be read and may. One
    /// marked `nothing_there` is opened with Finish the move.
    fn unsettled(&self) -> bool {
        let Ok(all) = recorded(self.dir) else {
            return true;
        };
        all.iter().any(|id| match read(self.dir, id) {
            Ok(b) => b.is_some_and(|b| self.erased(&b) && !b.nothing_there),
            Err(_) => true,
        })
    }

    fn open_one(&self, id: &str) -> Result<(), String> {
        let mut binding = match read(self.dir, id) {
            Ok(Some(b)) => b,
            Ok(None) => return Ok(()),
            Err(e) => {
                return Err(format!(
                    "Yoke can't read {DIR}/{id}.json in its data folder, so if that project moved with this account, its bd may still be read-only: {e}"
                ))
            }
        };
        if !self.erased(&binding) {
            return Ok(());
        }
        // A pass over the copy shuts bd first, so none may run between these. The record says first
        // that nothing is there: if it then can't be cleared, no later pass shuts bd again.
        crate::bd_mirror::between_passes(|| {
            let all = self.projects.as_ref().map_err(|e| {
                format!("bd for a project that moved may still be read-only: Yoke couldn't read its list of projects ({e}). Yoke keeps trying while it's open.")
            })?;
            let listed = all.iter().find(|p| p.id == id);
            let name = listed.map_or(id, |p| p.name.as_str());
            binding.moved = None;
            binding.nothing_there = true;
            write(self.dir, id, &binding).map_err(|e| {
                format!("bd for {name} is still read-only: Yoke couldn't note that its project server's copy is gone ({e}). Yoke keeps trying while it's open.")
            })?;
            let shut = |why: &str| {
                format!("bd for {name} may still be read-only ({why}). To open it, press Finish the move in its Project details.")
            };
            // A project no longer on this Mac's list has no bd here to open.
            if let Some(p) = listed {
                let bd = Bd {
                    folder: p.folder.clone().into(),
                    path: self.path.clone(),
                    room: binding.room.clone(),
                };
                bd.unlock().map_err(|e| shut(&e))?;
                let fact = Fact::new(self.now, "server_move", ERASED.into(), self.by.clone());
                if let Err(e) = audit::record(self.dir, id, &[fact]) {
                    crate::applog::write(&format!(
                        "audit log of {name}: {e}; not entered: {ERASED}"
                    ));
                }
            }
            std::fs::remove_file(path(self.dir, id))
                .map_err(|e| format!("Yoke couldn't clear its record of moving {name}: {e}"))
        })
    }
}

/// An account whose projects' bd is to be opened once it is deleted.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Erased {
    pub user: String,
    pub relay: String,
    pub rooms: Vec<String>,
}

/// What this Mac has for `settle`.
pub struct Here {
    pub projects: Result<Vec<Project>, String>,
    pub path: String,
    pub by: Actor,
    pub now: u64,
}

/// Accounts being deleted, in Yoke's folder, and accounts that are gone with some bd perhaps still
/// shut. The first is renamed to the second, which needs no room on the disk.
const DELETING: &str = "account-deleting.json";
const DELETED: &str = "account-deleted.json";

fn deleted(dir: &Path) -> Result<Vec<Erased>, String> {
    let all = read_json(&dir.join(DELETED)).map_err(|e| {
        format!("Yoke can't read which deleted accounts had moved projects, whose bd may still be read-only: {e}")
    })?;
    Ok(all.unwrap_or_default())
}

/// Whether `settle` has anything to do.
pub fn to_settle(dir: &Path) -> bool {
    dir.join(DELETED).exists()
}

/// Opens what `Deleted::open` does for every account noted as gone, whichever run of Yoke deleted
/// it. The note stays while any record can't be settled, or when `running` ended this early, so that
/// calling this again finishes it: no Stop leaves a bd shut for good.
pub fn settle(
    dir: &Path,
    here: impl FnOnce() -> Here,
    still: &NoMoves,
    running: &dyn Fn() -> bool,
) -> Vec<String> {
    let all = match deleted(dir) {
        Ok(all) if all.is_empty() => return Vec::new(),
        Ok(all) => all,
        Err(e) => return vec![e],
    };
    let here = here();
    // A Stop ends this for good, though Resume is pressed right after it.
    let stopped = std::cell::Cell::new(false);
    let running = || {
        stopped.set(stopped.get() || !running());
        !stopped.get()
    };
    let mut said = Vec::new();
    let mut left = false;
    for gone in &all {
        let account = Deleted {
            dir,
            user: &gone.user,
            relay: &gone.relay,
            rooms: &gone.rooms,
            projects: here.projects.clone(),
            path: here.path.clone(),
            by: here.by.clone(),
            now: here.now,
        };
        said.extend(account.open(still, &running));
        left |= account.unsettled();
    }
    // One not reached may be marked `nothing_there` with its bd still shut.
    left |= stopped.get();
    if !left {
        if let Err(e) = std::fs::remove_file(dir.join(DELETED)) {
            crate::applog::write(&format!("{DELETED}: {e}"));
        }
    }
    said
}

/// Runs `delete`, which says through what it is given once the account is gone, and only then
/// `open`. The account is noted first, so that `settle` can finish should Yoke quit. `open` runs
/// after `delete` returned: a pass over a bd copy may be waiting for the sign-in `delete` holds, and
/// `open` waits for that pass.
pub fn with_account(
    dir: &Path,
    account: Erased,
    delete: impl FnOnce(&dyn Fn()) -> Result<(), AuthError>,
    open: impl FnOnce() -> Vec<String>,
) -> Result<(), AuthError> {
    let unsaved = |e| {
        AuthError::Account(format!("Your account wasn't deleted: Yoke couldn't note which projects to open bd for afterwards ({e})."))
    };
    let (asked, noted) = (dir.join(DELETING), dir.join(DELETED));
    let mut all = deleted(dir).map_err(unsaved)?;
    all.push(account);
    write_json(&asked, &all).map_err(|e| unsaved(e.to_string()))?;
    let gone = std::cell::Cell::new(None);
    let done = delete(&|| gone.set(Some(std::fs::rename(&asked, &noted))));
    let left = match gone.into_inner() {
        None => {
            let _ = std::fs::remove_file(&asked);
            return done;
        }
        Some(Ok(())) => open(),
        Some(Err(e)) => vec![format!(
            "bd for the projects it moved may still be read-only: {e}"
        )],
    };
    if left.is_empty() {
        return done;
    }
    let said = match done {
        Ok(()) => "Your account was deleted.".to_string(),
        Err(e) => e.to_string(),
    };
    Err(AuthError::Account(format!("{said} {}", left.join(" "))))
}

/// Records whose each finished move without an owner is, once the person signed in is known and its
/// server says it is theirs. `refused` holds who a server said no to, so each is asked once. Nothing
/// more is asked, or saved, once `running` says everything is stopped.
pub fn confirm_owners(
    dir: &Path,
    user: &dyn Fn() -> Option<String>,
    server: crate::bd_mirror::ServerOf,
    running: &dyn Fn() -> bool,
    refused: &mut BTreeSet<(String, String)>,
) -> Result<(), String> {
    let unowned = |id: &str| {
        let b = read(dir, id).ok().flatten();
        b.filter(|b| b.moved.is_some() && b.owner.is_none())
    };
    let mut end = Ok(());
    for id in recorded(dir)? {
        if !running() {
            return end;
        }
        let Some(asked) = unowned(&id) else { continue };
        let Some(who) = user() else { return end };
        let pair = (id.clone(), who.clone());
        if refused.contains(&pair) {
            continue;
        }
        // Only the project's creator is told that it moved.
        let said = match server(&id) {
            Ok(server) => server.ask("GET", IMPORT, None),
            Err(e) => {
                end = Err(e);
                continue;
            }
        };
        match said {
            Err(r) if r.code.as_deref() == Some("tasks_on_server") => {}
            Err(r) if r.code.as_deref() == Some("host_only") => {
                refused.insert(pair);
                continue;
            }
            // The others may still be reached.
            Err(r) => {
                end = Err(r.why);
                continue;
            }
            Ok(_) => continue,
        }
        // No account is deleted while this is held, and one deleted meanwhile isn't signed in.
        let _still = no_moves()?;
        let Some(mut now) = unowned(&id).filter(|now| *now == asked) else {
            continue;
        };
        if running() && user().as_ref() == Some(&who) {
            now.owner = Some(who);
            write(dir, &id, &now)?;
        }
    }
    end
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
        let _one = no_moves()?;
        debug_assert_eq!(self.hold.project(), self.project.id);
        if !OFFERED {
            return Err("This version of Yoke can't move a project to a server yet.".into());
        }
        if !(self.running)() {
            return Err(STOPPED.into());
        }
        let id = &self.project.id;
        let before = read(self.dir, id).map_err(|e| e.to_string())?;
        if before.as_ref().is_some_and(|b| b.moved.is_some()) {
            return Err("This project is already on its server.".into());
        }
        if before.as_ref().is_some_and(|b| b.nothing_there) {
            return Err(self.reopen());
        }
        self.log("Asked to move the project's tasks and memories to its project server")
            .map_err(|e| format!("Nothing was moved: the audit log couldn't be written ({e})."))?;
        let who = (self.user)();
        let binding = Binding {
            relay: self.room.relay.clone(),
            room: self.room.room.clone(),
            by: self.by.name.clone(),
            asked: (self.now)(),
            moved: None,
            // Someone else may be the one trying again, and what is there isn't theirs.
            owner: match &before {
                Some(earlier) => earlier.owner.clone(),
                None => who.clone(),
            },
            nothing_there: false,
            // An earlier finish may turn out to have gone through.
            chat_from: before.as_ref().and_then(|b| b.chat_from),
        };
        write(self.dir, id, &binding)?;
        let binding = RefCell::new(binding);

        let server = WhileRunning {
            server: self.server,
            running: self.running,
            finishing: Default::default(),
            before_finish: &|| {
                let said = (self.said)()
                    .map_err(|e| format!("Yoke couldn't read the project's chat: {e}"))?;
                let mut binding = binding.borrow_mut();
                binding.chat_from = Some(said);
                write(self.dir, id, &binding)
            },
        };
        let end = project_tasks::import(self.bd, &server, before.is_some());
        let binding = binding.borrow().clone();
        match end {
            Ok(m) => self.done(
                binding,
                who,
                &format!(
                    "Moved the project to its project server: {} tasks, {} comments, {} memories. This can't be undone",
                    m.tasks, m.comments, m.memories
                ),
            ),
            Err(Failed::OnServer) => self.done(binding, who, FOUND),
            Err(Failed::Unknown(why)) => {
                self.log_end("Couldn't confirm whether the move to the project server finished");
                Err(match why == STOPPED {
                    true => format!("{UNSURE} Everything is stopped now: press Resume first."),
                    false => format!("{UNSURE} {why}"),
                })
            }
            Err(Failed::Unmoved { why, left, shut }) => {
                Err(self.nothing_moved(binding, why, left, shut))
            }
        }
    }

    /// The server has it all: from here the project counts as moved.
    fn done(
        &self,
        mut binding: Binding,
        who: Option<String>,
        said: &str,
    ) -> Result<Binding, String> {
        // A bd that can't be locked is said by every pass of its mirror, which locks it first too.
        if let Err(e) = self.bd.lock() {
            crate::applog::write(&format!("bd of {}: {e}", self.project.name));
        }
        // Without it, the chat's first pass starts from what the thread holds then.
        if let Err(e) = (self.start_chat)(binding.chat_from) {
            crate::applog::write(&format!("chat of {}: {e}", self.project.name));
        }
        binding.moved = Some((self.now)());
        // The server finishes a move, or says it did, to the project's creator only: whoever tried
        // before, it is theirs. Not known for sure, it is nobody's until `confirm_owners`: a wrong
        // one would open bd when that account is deleted.
        binding.owner = who.filter(|w| (self.user)().as_ref() == Some(w));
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
        self.log_end("The project isn't on its project server. bd on this Mac takes writes again");
        self.forget(REOPENED.into())
    }

    /// Drops the record. Returns `said`, and why it couldn't be when it couldn't.
    fn forget(&self, said: String) -> String {
        match std::fs::remove_file(path(self.dir, &self.project.id)) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => {
                format!("{said} Yoke couldn't clear its record of the move: {e}")
            }
            _ => said,
        }
    }
}

/// Keeps a record that `project` moved, for a test of what a moved project does.
#[cfg(test)]
pub(crate) fn keep_moved(dir: &Path, project: &str) {
    let binding = Binding {
        relay: crate::relay::base(),
        room: "room".into(),
        by: "Ada".into(),
        asked: 1,
        moved: Some(2),
        owner: None,
        nothing_there: false,
        chat_from: None,
    };
    write(dir, project, &binding).unwrap();
}

#[cfg(test)]
pub(crate) fn forget_move(dir: &Path, project: &str) {
    std::fs::remove_file(path(dir, project)).unwrap();
}

#[cfg(test)]
mod tests;
