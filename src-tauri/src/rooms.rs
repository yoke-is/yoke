//! The rooms this Mac hosts, each kept connected on its own thread, and what
//! the host's window may do with them.

use crate::bridge::KitchenBridge;
use crate::chat::Threads;
use crate::relay::{self, Api};
use crate::room::{self, AppSous, Frame, Held, HostRoom, Member};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, OnceLock};

type Notify = Arc<dyn Fn(&str) + Send + Sync>;

/// Saved rooms to connect (their project exists) and to close (it was
/// removed). If the project list can't be read, neither: nothing is closed on
/// a bad read.
fn saved(dir: &Path, projects: std::io::Result<Option<Vec<crate::store::Project>>>) -> (Vec<HostRoom>, Vec<HostRoom>) {
    let (mut start, mut close) = (Vec::new(), Vec::new());
    let Ok(Some(projects)) = projects else { return (start, close) };
    let Ok(entries) = std::fs::read_dir(dir.join("rooms")) else { return (start, close) };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Some(project) = name.strip_suffix(".json") else { continue };
        match HostRoom::load(dir, project) {
            Ok(Some(h)) if projects.iter().any(|p| p.id == project) => start.push(h),
            Ok(Some(h)) => close.push(h),
            Ok(None) => {}
            Err(e) => eprintln!("yoke: room for {project}: {e}"),
        }
    }
    (start, close)
}

/// The error `create` gives when a saved room exists but can't be read.
pub const UNREADABLE: &str = "this project's saved room couldn't be read";

struct Live {
    room: Arc<Mutex<HostRoom>>,
    outbox: Sender<Frame>,
    stop: Arc<AtomicBool>,
    online: Arc<AtomicBool>,
}

pub struct Rooms {
    dir: PathBuf,
    bridge: Arc<KitchenBridge>,
    threads: Arc<Threads>,
    live: Mutex<HashMap<String, Live>>,
    notify: OnceLock<Notify>,
    /// Held while a room is being made, so two clicks make one room.
    creating: Mutex<()>,
}

/// A room as the host's window shows it: no token, no key.
#[derive(Serialize)]
pub struct RoomView {
    pub online: bool,
    pub hold: bool,
    pub members: Vec<Member>,
    pub held: Vec<Held>,
}

impl Rooms {
    pub fn new(dir: PathBuf, bridge: Arc<KitchenBridge>, threads: Arc<Threads>) -> Rooms {
        Rooms { dir, bridge, threads, live: Mutex::new(HashMap::new()), notify: OnceLock::new(), creating: Mutex::new(()) }
    }

    /// Connect every saved room of a known project, and finish closing the
    /// rooms of removed ones; `notify(project)` when a guest changed one.
    pub fn start_saved(&self, notify: Notify) {
        let _ = self.notify.set(notify);
        let (start, close) = saved(&self.dir, self.bridge.store().load_projects());
        for h in start {
            self.start(h);
        }
        for mut h in close {
            std::thread::spawn(move || {
                if let Err(e) = h.shut(&Api::new(&h.room), true) {
                    eprintln!("yoke: closing a removed project's room: {e}");
                }
            });
        }
    }

    fn start(&self, h: HostRoom) {
        let project = h.room.project.clone();
        let key = project.clone();
        let url = relay::socket_url(&h.room);
        let api = Api::new(&h.room);
        let (outbox, rx) = mpsc::channel();
        let live = Live { room: Arc::new(Mutex::new(h)), outbox, stop: Arc::default(), online: Arc::default() };
        let (room, stop, online) = (Arc::clone(&live.room), Arc::clone(&live.stop), Arc::clone(&live.online));
        let (bridge, threads, notify) = (Arc::clone(&self.bridge), Arc::clone(&self.threads), self.notify.get().cloned());
        std::thread::spawn(move || {
            let sous = AppSous { bridge: &bridge, threads: &threads, project: project.clone() };
            let changed = || {
                if let Some(n) = &notify {
                    n(&project)
                }
            };
            relay::run(&room, &sous, &api, &url, &rx, &stop, &online, &changed);
        });
        if let Some(old) = self.live.lock().unwrap().insert(key, live) {
            old.stop.store(true, Ordering::Relaxed);
        }
    }

    /// Open a room for `project` on the relay and connect it. The thread so far
    /// stays the host's: guests see what is said from now on.
    pub fn create(&self, project: &str) -> Result<RoomView, String> {
        let _one = self.creating.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(v) = self.view(project) {
            return Ok(v);
        }
        if room::path(&self.dir, project).exists() {
            return Err(UNREADABLE.into());
        }
        let base = relay::base();
        let shown = self.threads.load(project).map_err(|e| e.to_string())?.len();
        let (id, token) = relay::create(&base)?;
        let h = HostRoom::new(&self.dir, room::new_room(project, &base, &id, &token, shown)).map_err(|e| e.to_string())?;
        self.start(h);
        self.view(project).ok_or_else(|| "the room didn't start".into())
    }

    fn live(&self, project: &str) -> Option<(Arc<Mutex<HostRoom>>, Sender<Frame>, Arc<AtomicBool>)> {
        let live = self.live.lock().unwrap();
        live.get(project).map(|l| (Arc::clone(&l.room), l.outbox.clone(), Arc::clone(&l.online)))
    }

    pub fn view(&self, project: &str) -> Option<RoomView> {
        let (room, _, online) = self.live(project)?;
        let h = room.lock().unwrap_or_else(|e| e.into_inner());
        if h.is_closed() {
            return None;
        }
        Some(RoomView { online: online.load(Ordering::Relaxed), hold: h.room.hold, members: h.room.members.clone(), held: h.room.held.clone() })
    }

    /// Run `f` on the room with its sous and relay routes; send the frames it
    /// returns, whether or not it also failed.
    pub fn with<T>(&self, project: &str, f: impl FnOnce(&mut HostRoom, &AppSous, &Api) -> (Result<T, String>, Vec<Frame>)) -> Result<T, String> {
        let (room, outbox, _) = self.live(project).ok_or("this project has no room")?;
        let mut h = room.lock().unwrap_or_else(|e| e.into_inner());
        // Closed while this waited for the lock.
        if h.is_closed() {
            return Err("this project has no room".into());
        }
        let sous = AppSous { bridge: &self.bridge, threads: &self.threads, project: project.into() };
        let api = Api::new(&h.room);
        let (t, frames) = f(&mut h, &sous, &api);
        for fr in frames {
            let _ = outbox.send(fr);
        }
        t
    }

    /// A single-use invite link for the room (it carries the room key).
    pub fn invite(&self, project: &str) -> Result<String, String> {
        self.with(project, |h, _, api| {
            let link = api.invite().map(|(id, secret)| {
                h.add_invite(&id);
                room::invite_link(&h.room, &secret)
            });
            (link, Vec::new())
        })
    }

    /// Close the room: remove every member and unused invite on the relay
    /// (their sockets close), stop its connection and forget its record, key and
    /// token. If the relay can't be told, the room stays with its record. For a
    /// `removed` project the connection stops anyway, and the next launch
    /// finishes the close.
    pub fn close(&self, project: &str, removed: bool) -> Result<(), String> {
        let Some((room, _, _)) = self.live(project) else {
            // Not running: an unreadable record is forgotten (only the host's
            // confirmed "Forget saved room" gets here), a readable one closed.
            return match HostRoom::load(&self.dir, project) {
                Ok(Some(mut h)) => h.shut(&Api::new(&h.room), true),
                Ok(None) => Ok(()),
                Err(_) => std::fs::remove_file(room::path(&self.dir, project)).map_err(|e| e.to_string()),
            };
        };
        let mut h = room.lock().unwrap_or_else(|e| e.into_inner());
        let api = Api::new(&h.room);
        let told = h.shut(&api, removed);
        if h.is_closed() || removed {
            drop(h);
            let mut live = self.live.lock().unwrap();
            // Only this room: one made since then stays.
            if live.get(project).is_some_and(|l| Arc::ptr_eq(&l.room, &room)) {
                live.remove(project).unwrap().stop.store(true, Ordering::Relaxed);
            }
        }
        told
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{KitchenRef, Project};

    fn project(id: &str) -> Project {
        Project { id: id.into(), name: id.into(), folder: "/f".into(), kitchen: KitchenRef { host: "local".into(), name: "k".into() }, chief: String::new() }
    }

    #[test]
    fn saved_rooms_of_removed_projects_are_closed_but_never_on_a_bad_project_list() {
        let d = tempfile::tempdir().unwrap();
        for p in ["KEEP", "GONE"] {
            HostRoom::new(d.path(), room::new_room(p, "http://relay.test", "r", "t", 0)).unwrap();
        }
        let ids = |v: &[HostRoom]| v.iter().map(|h| h.room.project.clone()).collect::<Vec<_>>();
        let (start, close) = saved(d.path(), Ok(Some(vec![project("KEEP")])));
        assert_eq!((ids(&start), ids(&close)), (vec!["KEEP".to_string()], vec!["GONE".to_string()]));
        for bad in [Err(std::io::Error::other("torn")), Ok(None)] {
            let (start, close) = saved(d.path(), bad);
            assert!(start.is_empty() && close.is_empty());
        }
        assert!(room::path(d.path(), "GONE").exists());
    }
}
