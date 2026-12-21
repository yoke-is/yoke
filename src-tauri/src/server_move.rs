//! Moves a project on this Mac to its project server, when its creator asks, and keeps the record
//! of it: `project-server/<project>.json` names the server (relay and room), who moved it and when.
//! That record is what says a project has moved. It is written before bd is touched and marked done
//! only once the server has finished, so a move under way, or one that failed, never reads as moved.
//! `project_tasks::import` does the moving; there is no way back from it.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::audit::{self, Actor, Fact};
use crate::project_tasks::{self, Bd, Refusal, Server};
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

/// Refuses to go on with what would delete `project`'s room while its server is there, or may be: a
/// move not known to have ended, or a record that can't be read, counts.
pub fn keep_room(dir: &Path, project: &str) -> Result<(), String> {
    match read(dir, project) {
        Ok(None) => Ok(()),
        _ => Err(KEPT.into()),
    }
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
    Unfinished,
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
        Ok(_) if kept.is_some() => Ok(State::Unfinished),
        Ok(_) => Ok(State::Ready {
            people: room.people,
        }),
        Err(r) => match r.code.as_deref() {
            Some("tasks_on_server") => Ok(State::Unfinished),
            Some("host_only") => Ok(State::Hidden),
            // The person who started it is here: they are told it isn't settled, reached or not.
            _ if kept.is_some() => Ok(State::Unfinished),
            _ => Err(r.why),
        },
    }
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
    /// Starts the project's chat on its server from here, just before it counts as moved.
    pub start_chat: &'a dyn Fn() -> Result<(), String>,
}

const STOPPED: &str = "Everything was stopped, so nothing was moved.";
const UNSURE: &str = "Yoke couldn't confirm whether the project server finished the move, so bd on this Mac stays read-only until it can. Press Finish the move to check again.";

/// The server, asked nothing more once everything is stopped. From the finish on it is asked anyway:
/// half a move that Yoke then can't look into is worse than one more answer.
struct WhileRunning<'a> {
    server: &'a dyn Server,
    running: &'a dyn Fn() -> bool,
    finishing: std::cell::Cell<bool>,
}

impl Server for WhileRunning<'_> {
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        if !self.finishing.get() && !(self.running)() {
            return Err(Refusal {
                code: None,
                why: STOPPED.into(),
            });
        }
        if path == "/import/finish" {
            self.finishing.set(true);
        }
        self.server.ask(method, path, body)
    }
}

/// One move at a time on this Mac, so a second press never runs beside the first.
static ONE_MOVE: Mutex<()> = Mutex::new(());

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
        let _one = match ONE_MOVE.try_lock() {
            Ok(g) => g,
            Err(std::sync::TryLockError::Poisoned(e)) => e.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => {
                return Err("A project is already moving. Wait until it's done.".into())
            }
        };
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
        self.log("Asked to move the project's tasks and memories to its project server")
            .map_err(|e| format!("Nothing was moved: the audit log couldn't be written ({e})."))?;
        let binding = Binding {
            relay: self.room.relay.clone(),
            room: self.room.room.clone(),
            by: self.by.name.clone(),
            asked: (self.now)(),
            moved: None,
        };
        write(self.dir, id, &binding)?;

        let server = WhileRunning {
            server: self.server,
            running: self.running,
            finishing: Default::default(),
        };
        let counts = match project_tasks::import(self.bd, &server) {
            Ok(m) => format!(
                "Moved the project to its project server: {} tasks, {} comments, {} memories. This can't be undone",
                m.tasks, m.comments, m.memories
            ),
            Err(why) => {
                // Only a finish that was sent, now or in an earlier try, can have moved it.
                if before.is_some() || server.finishing.get() {
                    match self.server.ask("GET", IMPORT, None) {
                        Err(r) if r.code.as_deref() == Some("tasks_on_server") => {
                            return self.done(
                                binding,
                                "Moved the project to its project server. This can't be undone",
                            );
                        }
                        Ok(_) => {}
                        Err(_) => {
                            self.log_end("Couldn't confirm whether the move to the project server finished");
                            return Err(UNSURE.into());
                        }
                    }
                }
                return Err(self.nothing_moved(why));
            }
        };
        self.done(binding, &counts)
    }

    /// The server has it all: from here the project counts as moved.
    fn done(&self, mut binding: Binding, said: &str) -> Result<Binding, String> {
        // A bd that can't be locked is said by every pass of its mirror, which locks it first too.
        if let Err(e) = self.bd.lock() {
            crate::applog::write(&format!("bd of {}: {e}", self.project.name));
        }
        // Without it, the chat's first pass starts from what the thread holds then.
        if let Err(e) = (self.start_chat)() {
            crate::applog::write(&format!("chat of {}: {e}", self.project.name));
        }
        binding.moved = Some((self.now)());
        write(self.dir, &self.project.id, &binding).map_err(|e| format!("{UNSURE} {e}"))?;
        self.log_end(said);
        Ok(binding)
    }

    /// Nothing moved: bd takes writes again and the record goes. Returns why, for the person.
    fn nothing_moved(&self, why: String) -> String {
        self.log_end("The move to the project server didn't go through, and nothing was moved");
        // `import` opened it already, unless an earlier try left it shut. The record stays while it
        // is shut, so that running this again opens it.
        if let Err(e) = self.bd.unlock() {
            return format!("{why} bd is still read-only: {e}");
        }
        match std::fs::remove_file(path(self.dir, &self.project.id)) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => {
                format!("{why} Yoke couldn't clear its record of the move: {e}")
            }
            _ => why,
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
    };
    write(dir, project, &binding).unwrap();
}

#[cfg(test)]
mod tests;
