//! The rooms this Mac hosts, each kept connected on its own thread, and what
//! the host's window may do with them.

use crate::bridge::KitchenBridge;
use crate::chat::Threads;
use crate::relay::{self, Api, RoomError, RoomErrorKind};
use crate::room::{self, AppSous, Frame, Held, HostRoom, Member};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, OnceLock};

type Notify = Arc<dyn Fn(&str) + Send + Sync>;

/// Every secret link the host made or revoked, and every invite Yoke asked the relay to email or
/// withdrew, one JSON line each, with its undo. Never the link itself, nor an address.
pub const LINK_LOG: &str = "room-links.jsonl";

/// One such line, in `room-links.jsonl` in `dir`: `id` is the link's or invite's, with its role
/// when that is known; `by` is the Owner guest it was done for, when it wasn't the host.
pub fn log_link(
    dir: &Path,
    project: &str,
    action: &str,
    id: &str,
    role: Option<room::RoomRole>,
    undo: &str,
    by: Option<&str>,
) {
    use std::io::Write;
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64);
    let mut line = serde_json::json!({
        "at": at, "project": project, "action": action, "link": id, "role": role, "undo": undo,
    });
    if let Some(by) = by {
        line["by"] = by.into();
    }
    let written = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(LINK_LOG))
        .and_then(|mut f| writeln!(f, "{line}"));
    if let Err(e) = written {
        eprintln!("yoke: logging a link for {project}: {e}");
    }
}

/// One live stream's start, change of who can open it, or stop, in `room-links.jsonl` with its undo:
/// who it was for and whether it hid sensitive data, never its link, key or publish secret.
pub fn log_stream(
    dir: &Path,
    project: &str,
    action: &str,
    id: &str,
    visibility: crate::item_shares::Visibility,
    hide: bool,
    undo: &str,
) {
    use std::io::Write;
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64);
    let line = serde_json::json!({
        "at": at, "project": project, "action": action, "stream": id,
        "visibility": visibility, "hide": hide, "undo": undo,
    });
    let written = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(LINK_LOG))
        .and_then(|mut f| writeln!(f, "{line}"));
    if let Err(e) = written {
        eprintln!("yoke: logging a live stream for {project}: {e}");
    }
}

/// Opening a project on the project server to an email domain, or closing it, in
/// `room-links.jsonl` with its undo: the domain and its role, never a token or an address.
pub fn log_domain(
    dir: &Path,
    project: &str,
    action: &str,
    domain: &str,
    role: Option<room::RoomRole>,
    undo: &str,
) {
    use std::io::Write;
    let line = serde_json::json!({
        "at": crate::chat::now_ms(), "project": project, "action": action, "domain": domain,
        "role": role, "undo": undo,
    });
    let written = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(LINK_LOG))
        .and_then(|mut f| writeln!(f, "{line}"));
    if let Err(e) = written {
        eprintln!("yoke: logging a sharing domain for {project}: {e}");
    }
}

/// Every answer the host gave a request to join, and each Admit that went through by itself when
/// the person who asked used the invite, one JSON line each, with its undo. Never an address
/// or a link.
pub const REQUEST_LOG: &str = "room-join-requests.jsonl";

/// One line of `room-join-requests.jsonl`: `member` is who asked, `invite` the invite Admit made.
pub struct RequestLine<'a> {
    pub action: &'a str,
    pub member: &'a str,
    pub invite: Option<&'a str>,
    pub undo: &'a str,
    pub error: Option<&'a str>,
}

/// Write one such line in `dir`.
pub fn log_request(dir: &Path, project: &str, l: &RequestLine) {
    use std::io::Write;
    let line = serde_json::json!({
        "at": crate::chat::now_ms(), "project": project, "action": l.action,
        "member": l.member, "invite": l.invite, "undo": l.undo, "error": l.error,
    });
    let written = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(REQUEST_LOG))
        .and_then(|mut f| writeln!(f, "{line}"));
    if let Err(e) = written {
        eprintln!("yoke: logging a request to join for {project}: {e}");
    }
}

/// Saved rooms to connect (their project exists) and to close (it was
/// removed). If the project list can't be read, neither: nothing is closed on
/// a bad read. A live project's room on a relay other than `relay` and Yoke's
/// own is set aside: connecting would send it the person's sign-in.
fn saved(
    dir: &Path,
    projects: std::io::Result<Option<Vec<crate::store::Project>>>,
    relay: &str,
) -> (Vec<HostRoom>, Vec<HostRoom>) {
    let (mut start, mut close) = (Vec::new(), Vec::new());
    let Ok(Some(projects)) = projects else {
        return (start, close);
    };
    let Ok(entries) = std::fs::read_dir(dir.join("rooms")) else {
        return (start, close);
    };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Some(project) = name.strip_suffix(".json") else {
            continue;
        };
        match HostRoom::load(dir, project) {
            Ok(Some(h)) if projects.iter().any(|p| p.id == project) => {
                if relay::trusted(&h.room.relay, relay) {
                    start.push(h)
                } else {
                    eprintln!("yoke: the room for {project} is on a relay this app no longer uses; not connecting")
                }
            }
            Ok(Some(h)) => close.push(h),
            Ok(None) => {}
            Err(e) => eprintln!("yoke: room for {project}: {e}"),
        }
    }
    (start, close)
}

/// The error `create` gives when a saved room exists but can't be read.
pub const UNREADABLE: &str = "this project's saved sharing couldn't be read";
/// The undo logged for an item link turned off because its project's saved room was forgotten.
const FORGOT_ROOM: &str = "none: share the item again for a new link";
/// The error `create` gives when a saved room is on a relay this app no longer uses.
pub const UNTRUSTED: &str =
    "this project's sharing is on a server Yoke no longer uses, so it can't reopen";

/// A live room's state, outbox and online flag.
type LiveHandles = (Arc<Mutex<HostRoom>>, Sender<Frame>, Arc<AtomicBool>);

struct Live {
    room: Arc<Mutex<HostRoom>>,
    outbox: Sender<Frame>,
    stop: Arc<AtomicBool>,
    online: Arc<AtomicBool>,
    /// What the room's links room last listed, shared by its poll and the host's answers.
    links_seen: LinksSeen,
    /// Shares the connection the room's loop keeps for its reads, so signing out can drop it.
    reads: Api,
}

/// A single-use invite. Its `id` withdraws it.
#[derive(serde::Serialize)]
pub struct Invite {
    pub id: String,
    pub link: String,
}

/// The error for an email invite the relay didn't say it sent, now withdrawn.
pub const INVITE_NOT_EMAILED: &str =
    "Yoke couldn't email the invite, so its link was turned off. You can send a new one yourself.";
/// The same, when the invite couldn't be withdrawn either.
pub const INVITE_NOT_WITHDRAWN: &str =
    "Yoke couldn't email the invite, or turn off its link, which works for up to 7 days. Revoke all links, under Invite history, turns it off.";
/// The error for an Admit whose invite the relay didn't say it sent, now withdrawn.
pub const REQUESTER_NOT_EMAILED: &str =
    "Yoke couldn't email them the invite, so its link was turned off and their request is open again. You can send a new one yourself.";
/// The same, when the invite couldn't be withdrawn or the request opened again.
pub const REQUESTER_NOT_REOPENED: &str =
    "Yoke couldn't email them the invite, or open their request again. Press Undo beside their name to try again.";
/// The same, when the host answered the request again before the send failed, which withdrew it.
pub const REQUESTER_ANSWERED_SINCE: &str =
    "Yoke couldn't email them the first invite, and its link is off. What you answered since stands.";

/// A new single-use invite's link, for `h` to keep: without the room key, opening on `bead`'s card
/// (and that card's `canvas`) when given, and telling the join page the role and the project's `name`.
fn keyless_link(
    h: &mut HostRoom,
    id: &str,
    secret: &str,
    bead: Option<&str>,
    canvas: Option<&str>,
    role: room::RoomRole,
    name: &str,
) -> Result<String, String> {
    let link = room::invite_link_on(h.keyless_invite(id, secret), bead, canvas)?;
    Ok(room::invite_link_named(
        room::invite_link_role(link, role),
        name,
    ))
}

pub struct Rooms {
    dir: PathBuf,
    /// The relay this app is configured for; saved rooms elsewhere get no sign-in.
    relay: String,
    /// What signs the calls `with` makes: the signed-in session, or a stand-in in tests.
    token: relay::Token,
    /// Yoke's servers besides `relay` that the host's rooms may be on: listed and deleted
    /// from Settings when a project here is shared there.
    servers: Vec<String>,
    bridge: Arc<KitchenBridge>,
    threads: Arc<Threads>,
    live: Mutex<HashMap<String, Live>>,
    notify: OnceLock<Notify>,
    /// Told `project` when a guest's canvas part arrives.
    canvas_notify: OnceLock<Notify>,
    /// Held while a room is being made, so two clicks make one room.
    creating: Mutex<()>,
    /// The projects a Stop sharing is ending now, once for each. A move changes a project's room
    /// under this lock, and only while the project isn't here: a Stop sees the room before the
    /// move or the one after it, whole.
    ending: Arc<Mutex<Vec<String>>>,
    /// Set by the global stop: rooms keep their place in `live` (the window still reads
    /// them) but no connection runs until Resume.
    halted: AtomicBool,
    /// The host's device key and room numbers, once handed over (`use_device_keys`): every room
    /// started after changes its key, and its number goes when it does. Nothing in the app hands
    /// them over yet (see `room::key_change`).
    keys: OnceLock<Arc<room::HostKeys>>,
    /// Each room's connection thread, so Resume waits for a halted one to end first.
    loops: Mutex<Vec<std::thread::JoinHandle<()>>>,
}

/// A room as the host's window shows it: no token, no key.
#[derive(Serialize)]
pub struct RoomView {
    pub online: bool,
    /// The room is on another of Yoke's relays than this app's own (Yoke's test server), so
    /// the host can move it here.
    pub movable: bool,
    /// The room was moved here from another relay, whose secret links may still let people in.
    pub moved: bool,
    /// The host is no longer in the room's organization: the room stays offline until Yoke starts again.
    pub cut_off: bool,
    pub members: Vec<Member>,
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub member_names: std::collections::BTreeMap<String, Vec<String>>,
    /// How each member with no name came in, by id.
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub came: std::collections::BTreeMap<String, room::Came>,
    /// The members whose Yoke has said it can read private channels. Anyone else's is older, or
    /// hasn't opened the project since it was updated. None while the relay can't carry it.
    pub channel_readers: Option<Vec<String>>,
    pub held: Vec<Held>,
    /// New agents added on the host's Approve within the last minute.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub added: Vec<room::AddedHire>,
    /// Owners' own agents, each under its person: those the host approved, and those waiting
    /// for Approve.
    pub owner_agents: Vec<room::SharedOwnerAgent>,
    /// People a domain let in whom the relay took out when their mailbox there lapsed.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub left_domain: Vec<room::LeftDomain>,
    /// Requests to join from shared items that wait on the host or were answered with an invite.
    pub requests: Vec<RequestView>,
    /// Where its key change and room number stand. None while rooms here don't change their key.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<room::KeyState>,
}

/// A request to join, and the item whose shared link they asked from, when this Mac has it.
#[derive(Serialize)]
pub struct RequestView {
    #[serde(flatten)]
    pub request: room::JoinRequest,
    pub item: Option<crate::item_shares::Target>,
}

/// What a Stop sharing ended.
#[derive(Debug, PartialEq)]
pub struct Ended {
    pub rooms: Vec<String>,
    /// Only the room the project moved from: the server still keeps and shares the project.
    pub still_shared: bool,
}

/// One of the host's project rooms on the relay, and the project on this Mac it serves, if any.
#[derive(Debug, Serialize, PartialEq)]
pub struct OwnedRoomView {
    pub room: String,
    /// The server it is on, which its Stop sharing names back.
    pub relay: String,
    /// On Yoke's test server rather than this app's own: not counted against `quota`.
    pub test_server: bool,
    /// Milliseconds since the epoch.
    pub created: u64,
    pub project: Option<String>,
    /// The project's name, when it is still on this Mac or kept on the server.
    pub name: Option<String>,
    /// Its project is kept on the server: Stop sharing would erase it, so the server refuses.
    pub on_server: bool,
    /// The room its project moved from, while the server keeps the project in the new one:
    /// ending it leaves the project shared.
    pub old_room: bool,
}

/// A server whose rooms couldn't be read, and why.
#[derive(Debug, Serialize)]
pub struct Unlisted {
    pub relay: String,
    /// What a person calls it.
    pub server: &'static str,
    pub kind: relay::RoomErrorKind,
    pub message: String,
}

/// The host's project rooms, oldest first, and how many they may have on this app's server
/// (none when it couldn't be read). `account` is whose sign-in every server was asked with, none
/// when no server has one. `asked` is every server the list covers, `unlisted` those of them that couldn't
/// be read.
#[derive(Debug, Serialize)]
pub struct OwnedRoomsView {
    pub rooms: Vec<OwnedRoomView>,
    pub account: Option<String>,
    pub quota: Option<u32>,
    pub asked: Vec<String>,
    pub unlisted: Vec<Unlisted>,
}

/// A Stop sharing under way for a project (`Rooms::ending`), until dropped.
struct Ending(Arc<Mutex<Vec<String>>>, String);

impl Drop for Ending {
    fn drop(&mut self) {
        let mut ending = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(at) = ending.iter().position(|p| *p == self.1) {
            ending.swap_remove(at);
        }
    }
}

impl Rooms {
    pub fn new(dir: PathBuf, bridge: Arc<KitchenBridge>, threads: Arc<Threads>) -> Rooms {
        Rooms {
            dir,
            relay: relay::base(),
            token: relay::clerk_token(),
            servers: relay::KNOWN_RELAYS.map(String::from).to_vec(),
            bridge,
            threads,
            live: Mutex::new(HashMap::new()),
            notify: OnceLock::new(),
            canvas_notify: OnceLock::new(),
            creating: Mutex::new(()),
            ending: Arc::default(),
            halted: AtomicBool::new(false),
            keys: OnceLock::new(),
            loops: Mutex::new(Vec::new()),
        }
    }

    /// Hand every room this Mac hosts the host's device keys. Call it before `start_saved`: a room
    /// already running doesn't get them.
    pub fn use_device_keys(&self, keys: Arc<room::HostKeys>) {
        let _ = self.keys.set(keys);
    }

    /// Connect every saved room of a known project, and finish closing the
    /// rooms of removed ones; `notify(project)` when a guest changed one.
    pub fn start_saved(&self, notify: Notify, canvas: Notify) {
        let _ = self.notify.set(notify);
        let _ = self.canvas_notify.set(canvas);
        self.connect_saved();
    }

    fn connect_saved(&self) {
        // Read, checked and started under one lock, so a close or resume can't interleave.
        let _one = self.creating.lock().unwrap_or_else(|e| e.into_inner());
        let projects = self.bridge.store().load_projects();
        if let Err(e) = &projects {
            eprintln!("yoke: the project list couldn't be read ({e}), so no room was connected; opening one resumes it");
        }
        let known: Option<Vec<String>> = match &projects {
            Ok(Some(list)) => Some(list.iter().map(|p| p.id.clone()).collect()),
            _ => None,
        };
        self.drop_old_numbers();
        let (start, close) = saved(&self.dir, projects, &self.relay);
        // While stopped this waits for Resume, which runs it again.
        let entries = match self.halted.load(Ordering::SeqCst) {
            true => None,
            false => std::fs::read_dir(self.dir.join("item-rooms")).ok(),
        };
        for e in entries.into_iter().flatten().flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let Some(project) = name.strip_suffix(".json").map(str::to_string) else {
                continue;
            };
            if known.as_ref().is_none_or(|k| k.contains(&project)) {
                continue;
            }
            let (dir, relay, token) = (self.dir.clone(), self.relay.clone(), self.token.clone());
            // one-shot: finishes closing a removed project's item room
            std::thread::spawn(move || {
                if let Err(e) = close_item_room(&dir, &relay, &token, &project) {
                    eprintln!("yoke: closing a removed project's item room: {e}");
                }
            });
        }
        for h in start {
            // One `create` resumed meanwhile stays; a halted one starts again.
            if !h.room.item_shares_only && !self.running(&h.room.project) {
                let project = h.room.project.clone();
                self.start(h);
                self.forward_later(&project);
            }
        }
        for h in close {
            let (dir, relay, token) = (self.dir.clone(), self.relay.clone(), self.token.clone());
            let keys = self.keys.get().cloned();
            // one-shot: finishes closing a removed project's room
            std::thread::spawn(move || {
                if let Err(e) = shut_saved(&relay, &token, keys.as_deref(), h) {
                    eprintln!("yoke: closing a removed project's room: {e}");
                }
                crate::node_server::follow_later(dir);
            });
        }
        crate::node_server::follow_later(self.dir.clone());
    }

    /// At launch, drop the numbers of rooms this Mac no longer lists. While a saved room can't be
    /// read, which one it is can't be told, so every number stays.
    fn drop_old_numbers(&self) {
        let Some(keys) = self.keys.get() else {
            return;
        };
        let files = match std::fs::read_dir(self.dir.join("rooms")) {
            Ok(files) => files.collect::<Result<Vec<_>, _>>(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(e) => Err(e),
        };
        let saved = files.is_ok_and(|files| {
            files.iter().all(|f| {
                let name = f.file_name().to_string_lossy().to_string();
                (name.strip_suffix(".json")).is_none_or(|p| HostRoom::load(&self.dir, p).is_ok())
            })
        });
        if !saved {
            eprintln!("yoke: a saved room couldn't be read, so no old room's number was dropped");
            return;
        }
        let here = self.here();
        let listed: Vec<&str> = here.keys().map(String::as_str).collect();
        if let Err(e) = keys.numbers.keep_only(&listed) {
            eprintln!("yoke: dropping the numbers of rooms no longer here: {e}");
        }
    }

    fn start(&self, mut h: HostRoom) {
        if let Some(keys) = self.keys.get() {
            h.use_device_keys(Arc::clone(keys), crate::chat::now_ms() / 1000);
        }
        let project = h.room.project.clone();
        if let Some(n) = self.canvas_notify.get().cloned() {
            let p = project.clone();
            h.set_canvas_notify(Arc::new(move || n(&p)));
        }
        let waiting = h.waits_for_window();
        let key = project.clone();
        let url = relay::socket_url(&h.room);
        let token = relay::clerk_token();
        let links_seen = LinksSeen::default();
        let reads = Api::new(&h.room);
        let api = JoinRooms::new(
            reads.clone(),
            &self.dir,
            &project,
            &self.relay,
            token.clone(),
            Arc::clone(&links_seen),
        );
        h.keep_private();
        let (outbox, rx) = mpsc::channel();
        let live = Live {
            room: Arc::new(Mutex::new(h)),
            outbox,
            stop: Arc::default(),
            online: Arc::default(),
            links_seen,
            reads,
        };
        let (room, stop, online) = (
            Arc::clone(&live.room),
            Arc::clone(&live.stop),
            Arc::clone(&live.online),
        );
        let (bridge, threads, notify) = (
            Arc::clone(&self.bridge),
            Arc::clone(&self.threads),
            self.notify.get().cloned(),
        );
        let mut all = self.live.lock().unwrap();
        // Under the lock `halt` takes, so a room starting as the stop lands stays stopped.
        let halted = self.halted.load(Ordering::SeqCst);
        live.stop.store(halted, Ordering::Relaxed);
        let run = move || {
            let sous = AppSous {
                bridge: &bridge,
                threads: &threads,
                project: project.clone(),
                tickets: Default::default(),
                read: Default::default(),
                shared: Some(Arc::clone(&bridge)),
            };
            let changed = || {
                if let Some(n) = &notify {
                    n(&project)
                }
            };
            relay::run(
                &room,
                &sous,
                Some(&sous),
                &api,
                &token,
                &url,
                &rx,
                &stop,
                &online,
                &changed,
            );
        };
        if !halted {
            crate::stop::keep(&self.loops, crate::stop::spawn("room", run));
        }
        if let Some(old) = all.insert(key.clone(), live) {
            old.stop.store(true, Ordering::Relaxed);
        }
        drop(all);
        // A guest's Send to agents from before a restart: the window comes for it now the room is
        // there. Not while stopped, when it could only refuse it: Resume starts the room again.
        if let Some(n) = self.canvas_notify.get().filter(|_| waiting && !halted) {
            n(&key);
        }
    }

    /// While a moved room runs, and for `MOVED_FORWARD_MS` after the move, send the people let
    /// in to its old room on to it every `FORWARD_EVERY`: members not back since, and anyone the
    /// old room's links let in meanwhile.
    fn forward_later(&self, project: &str) {
        let (room, stop) = {
            let live = self.live.lock().unwrap();
            let Some(l) = live.get(project) else {
                return;
            };
            (Arc::clone(&l.room), Arc::clone(&l.stop))
        };
        let recent = |room: &Mutex<HostRoom>| {
            room.lock()
                .unwrap_or_else(|e| e.into_inner())
                .room
                .moved_from
                .as_ref()
                .is_some_and(|f| {
                    crate::chat::now_ms().saturating_sub(f.at) < room::MOVED_FORWARD_MS
                })
        };
        if !recent(&room) || stop.load(Ordering::Relaxed) {
            return;
        }
        let (dir, base, token, project) = (
            self.dir.clone(),
            self.relay.clone(),
            self.token.clone(),
            project.to_string(),
        );
        let t = crate::stop::spawn("room-forward", move || {
            while !stop.load(Ordering::Relaxed) && recent(&room) {
                match forward(&room, &base, &token) {
                    Ok(0) => {}
                    // `link` here counts the people sent on.
                    Ok(n) => log_link(
                        &dir,
                        &project,
                        "move-forwarded",
                        &n.to_string(),
                        None,
                        "",
                        None,
                    ),
                    Err(e) => {
                        eprintln!("yoke: sending {project}'s members on to its new room: {e}")
                    }
                }
                let until = std::time::Instant::now() + FORWARD_EVERY;
                while std::time::Instant::now() < until && !stop.load(Ordering::Relaxed) {
                    std::thread::sleep(std::time::Duration::from_millis(500));
                }
            }
        });
        crate::stop::keep(&self.loops, t);
    }

    /// Move `project`'s room from the relay it was shared on (Yoke's test server) to this app's
    /// own: a new room here with the same key, members and records, and each person let in to
    /// the old one sent on with their own role's reusable link, so they keep their access with
    /// no new invite. The old room stays, sending on anyone who arrives there late or through
    /// one of its links, until Stop sharing deletes both.
    pub fn move_room(&self, project: &str) -> Result<RoomView, String> {
        self.move_into(project, || {
            let picked = signed_in_org()?;
            relay::share_project(&self.relay, &self.token, picked.as_deref())
        })
    }

    /// `move_room` into the room `make` opens on this app's relay: its id and organization.
    fn move_into(
        &self,
        project: &str,
        make: impl FnOnce() -> Result<(String, String), String>,
    ) -> Result<RoomView, String> {
        if self.halted.load(Ordering::SeqCst) {
            return Err("Everything is stopped. Resume to move sharing.".into());
        }
        let _one = self.creating.lock().unwrap_or_else(|e| e.into_inner());
        let (room, _, _) = self.live(project).ok_or("this project isn't shared")?;
        let me = {
            let h = room.lock().unwrap_or_else(|e| e.into_inner());
            if h.is_closed() || h.is_cut_off() {
                return Err("this project isn't shared".into());
            }
            if let Some(why) = h.halted() {
                return Err(why.into());
            }
            if !movable(&h.room, &self.relay) {
                return Err(NOT_MOVABLE.into());
            }
            h.me().ok_or(MOVE_OFFLINE)?.to_string()
        };
        let (id, org) = make()?;
        if let Err(e) = self.swap(project, &room, (&id, &org), &me) {
            if relay::delete_room(&self.relay, &self.token, &id).is_err() {
                eprintln!("yoke: couldn't remove a new room that wasn't used");
            }
            return Err(e);
        }
        crate::node_server::follow_later(self.dir.clone());
        self.forward_later(project);
        self.view(project)
            .ok_or_else(|| "sharing didn't start".into())
    }

    /// Retire `project`'s room `old` and start the one it moves to, `to` (its id and organization)
    /// on this app's relay, unless sharing ended or is ending: nothing holds a Stop sharing back
    /// while the relay makes the new room.
    fn swap(
        &self,
        project: &str,
        old: &Mutex<HostRoom>,
        to: (&str, &str),
        me: &str,
    ) -> Result<(), String> {
        let ending = self.ending.lock().unwrap_or_else(|e| e.into_inner());
        if ending.iter().any(|p| p == project) {
            return Err(MOVE_STOPPING.into());
        }
        // The old room's connection stops saving before the new room's record takes its file.
        let (moved, retired) = {
            let mut live = self.live.lock().unwrap();
            let mut old = old.lock().unwrap_or_else(|e| e.into_inner());
            let ended = old.is_closed() || old.is_cut_off();
            let l = if ended { None } else { live.remove(project) };
            let l = l.ok_or("this project isn't shared")?;
            l.stop.store(true, Ordering::Relaxed);
            let at = crate::chat::now_ms();
            (old.retire_into(&self.relay, to.0, to.1, me, at), l)
        };
        let h = match HostRoom::new(&self.dir, moved) {
            Ok(h) => h,
            Err(e) => {
                drop(retired);
                if let Ok(Some(back)) = HostRoom::load(&self.dir, project) {
                    self.start(back);
                }
                return Err(e.to_string());
            }
        };
        log_link(&self.dir, project, "moved", to.0, None, MOVE_UNDO, None);
        self.start(h);
        Ok(())
    }

    /// Say that sharing of `project` is ending, once any swap of its room is done: call it before
    /// reading which room that is.
    fn end(&self, project: &str) -> Ending {
        let ending = Ending(Arc::clone(&self.ending), project.into());
        let mut all = self.ending.lock().unwrap_or_else(|e| e.into_inner());
        all.push(project.into());
        drop(all);
        ending
    }

    /// Whether `project`'s room is connected or connecting (not halted or closed).
    fn running(&self, project: &str) -> bool {
        let live = self.live.lock().unwrap();
        live.get(project)
            .is_some_and(|l| !l.stop.load(Ordering::Relaxed))
    }

    /// Open a room for `project` on the relay and connect it. The thread so far
    /// stays the host's: guests see what is said from now on.
    pub fn create(&self, project: &str) -> Result<RoomView, String> {
        let _one = self.creating.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(v) = self.view(project) {
            return Ok(v);
        }
        // A saved room not running (the project list was unreadable at launch): resume it.
        match HostRoom::load(&self.dir, project) {
            Ok(Some(h)) if !relay::trusted(&h.room.relay, &self.relay) => {
                return Err(UNTRUSTED.into())
            }
            Ok(Some(mut h)) => {
                if h.room.item_shares_only {
                    let shown = self.threads.load(project).map_err(|e| e.to_string())?.len();
                    h.enable_project_sharing(shown).map_err(|e| e.to_string())?;
                }
                self.start(h);
                crate::node_server::follow_later(self.dir.clone());
                return self
                    .view(project)
                    .ok_or_else(|| "sharing didn't start".into());
            }
            Ok(None) => {}
            Err(e) => {
                eprintln!("yoke: saved room for {project}: {e}");
                return Err(UNREADABLE.into());
            }
        }
        let base = self.relay.clone();
        let shown = self.threads.load(project).map_err(|e| e.to_string())?.len();
        let picked = signed_in_org()?;
        let (id, org) = relay::share_project(&base, &relay::clerk_token(), picked.as_deref())?;
        let h = HostRoom::new(&self.dir, room::new_room(project, &base, &id, &org, shown))
            .map_err(|e| e.to_string())?;
        self.start(h);
        crate::node_server::follow_later(self.dir.clone());
        self.view(project)
            .ok_or_else(|| "sharing didn't start".into())
    }

    /// Resolve the item's room without starting project sync. A dormant room starts
    /// sending project frames only if the host later chooses Share this Project.
    pub(crate) fn item_share_room(
        &self,
        project: &str,
        create: bool,
        may_start: &dyn Fn() -> bool,
    ) -> Result<Option<(room::Room, Api)>, String> {
        self.item_share_room_with(project, create, may_start, signed_in_org)
    }

    fn item_share_room_with(
        &self,
        project: &str,
        create: bool,
        may_start: &dyn Fn() -> bool,
        pick_org: impl FnOnce() -> Result<Option<String>, String>,
    ) -> Result<Option<(room::Room, Api)>, String> {
        self.bridge
            .store()
            .get_project(project)
            .map_err(|e| e.to_string())?;
        let _one = self.creating.lock().unwrap_or_else(|e| e.into_inner());
        if create {
            self.host_can_act(project)?;
        }
        let host = if let Some(room) = load_item_room(&self.dir, project)? {
            room
        } else {
            let project_room = if let Some((room, _, _)) = self.live(project) {
                let h = room.lock().unwrap_or_else(|e| e.into_inner());
                if (h.is_closed() || h.is_cut_off()) && same_relay(&h.room.relay, &self.relay) {
                    return Err("This project’s sharing is unavailable.".into());
                }
                Some(h.room.clone())
            } else {
                HostRoom::load(&self.dir, project)
                    .map_err(|_| UNREADABLE.to_string())?
                    .map(|h| h.room)
            };
            match project_room {
                Some(room) if same_relay(&room.relay, &self.relay) => room,
                None | Some(_) if !create => return Ok(None),
                // The project's room is on another relay (one shared before Yoke moved to
                // yoke.is): its links would name that relay. They get a room of their own here.
                Some(_) => self.new_item_room(project, may_start, pick_org, |room| {
                    save_item_room(&self.dir, &room).map(|()| room)
                })?,
                None => self.new_item_room(project, may_start, pick_org, |room| {
                    HostRoom::new(&self.dir, room).map(|h| h.room)
                })?,
            }
        };
        if !relay::trusted(&host.relay, &self.relay) {
            return Err(UNTRUSTED.into());
        }
        let api = Api::with_token(&host, self.token.clone());
        Ok(Some((host, api)))
    }

    /// Refuses, in the words to show, while the project's own room lets the host do nothing in it
    /// (`HostRoom::halted`), running or only saved. What shares more of the project without going
    /// through `with` asks this; what ends sharing (a revoke, Stop) doesn't.
    pub(crate) fn host_can_act(&self, project: &str) -> Result<(), String> {
        let Some(keys) = self.keys.get() else {
            return Ok(());
        };
        let why = if let Some((room, _, _)) = self.live(project) {
            room.lock().unwrap_or_else(|e| e.into_inner()).halted()
        } else {
            let saved = HostRoom::load(&self.dir, project).map_err(|_| UNREADABLE.to_string())?;
            // One kept only for links never changes its key, so it has no number to be out of step.
            let saved = saved.filter(|h| !h.room.item_shares_only);
            saved.and_then(|mut h| {
                h.use_device_keys(Arc::clone(keys), crate::chat::now_ms() / 1000);
                h.halted()
            })
        };
        why.map_or(Ok(()), |why| Err(why.into()))
    }

    /// Whether a live stream of the project may be shown to `who`: only to its members while the
    /// host can do nothing else in its room, which never shows it to more people.
    pub(crate) fn may_show_to(
        &self,
        project: &str,
        who: crate::item_shares::Visibility,
    ) -> Result<(), String> {
        match who {
            crate::item_shares::Visibility::Members => Ok(()),
            crate::item_shares::Visibility::Anyone => self.host_can_act(project),
        }
    }

    /// Make an item-only room on this app's relay and keep it with `save`.
    fn new_item_room(
        &self,
        project: &str,
        may_start: &dyn Fn() -> bool,
        pick_org: impl FnOnce() -> Result<Option<String>, String>,
        save: impl FnOnce(room::Room) -> std::io::Result<room::Room>,
    ) -> Result<room::Room, String> {
        let can_create = || !self.halted.load(Ordering::SeqCst) && may_start();
        if !can_create() {
            return Err("Everything is stopped. Resume to share this item.".into());
        }
        let picked = pick_org()?;
        if !can_create() {
            return Err("Everything is stopped. Resume to share this item.".into());
        }
        let (id, org) = relay::share_project(&self.relay, &self.token, picked.as_deref())?;
        let mut room = room::new_room(project, &self.relay, &id, &org, 0);
        room.item_shares_only = true;
        save(room).map_err(|error| {
            if relay::delete_room(&self.relay, &self.token, &id).is_err() {
                eprintln!("yoke: couldn't remove an item-sharing room that wasn't saved");
            }
            error.to_string()
        })
    }

    /// The project's room members: the open room's, or before it connects the saved room's, so
    /// who was picked from among them still reads as picked. Empty for a closed room.
    pub fn members(&self, project: &str) -> Vec<Member> {
        match self.live(project) {
            Some((room, _, _)) => {
                let h = room.lock().unwrap_or_else(|e| e.into_inner());
                if h.is_closed() {
                    Vec::new()
                } else {
                    h.room.members.clone()
                }
            }
            None => (HostRoom::load(&self.dir, project).ok().flatten())
                .map(|h| h.room.members)
                .unwrap_or_default(),
        }
    }

    /// Rooms on the relay at `relay`, asked with a stand-in sign-in.
    #[cfg(test)]
    pub(crate) fn at(dir: &Path, bridge: Arc<KitchenBridge>, relay: &str) -> Rooms {
        let mut r = Rooms::new(dir.to_path_buf(), bridge, Arc::new(Threads::new(dir)));
        r.relay = relay.into();
        r.token = Arc::new(|_| Ok("host-token".into()));
        r
    }

    /// The project's own room when it is on another relay, so its new links go elsewhere.
    /// Links made there earlier still work: they are refreshed and revoked there too.
    pub(crate) fn earlier_item_share_room(&self, project: &str) -> Option<(room::Room, Api)> {
        let _one = self.creating.lock().unwrap_or_else(|e| e.into_inner());
        let room = match self.live(project) {
            Some((room, _, _)) => room.lock().unwrap_or_else(|e| e.into_inner()).room.clone(),
            None => HostRoom::load(&self.dir, project).ok()??.room,
        };
        if same_relay(&room.relay, &self.relay) || !relay::trusted(&room.relay, &self.relay) {
            return None;
        }
        let api = Api::with_token(&room, self.token.clone());
        Some((room, api))
    }

    /// Whether the project's links go to a room apart from its own (see `item_share_room`). Only
    /// the owner can sign in to that room, so a members-only link there admits no one else.
    pub(crate) fn item_links_apart(&self, project: &str) -> Result<bool, String> {
        if load_item_room(&self.dir, project)?.is_some() {
            return Ok(true);
        }
        let relay = match self.live(project) {
            Some((room, _, _)) => Some(
                room.lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .room
                    .relay
                    .clone(),
            ),
            None => HostRoom::load(&self.dir, project)
                .map_err(|_| UNREADABLE.to_string())?
                .map(|h| h.room.relay),
        };
        Ok(relay.is_some_and(|relay| !same_relay(&relay, &self.relay)))
    }

    /// The signed-in person's project rooms (phone links aren't listed: they don't count against
    /// the limit) on this app's server and on each Yoke server a project here is shared on, each
    /// with the project here it serves. A moved project's old room is left out while its new one
    /// is listed: that row's Stop sharing ends both, unless the server keeps the project. A server that can't be read is named in
    /// `unlisted`, and the others are listed still.
    pub fn owned(&self) -> OwnedRoomsView {
        let here = self.here();
        let shared = self.shared_here();
        let mut servers = vec![self.relay.clone()];
        for (_, relay, _, from) in &shared {
            for r in std::iter::once(relay).chain(from.as_ref().map(|f| &f.relay)) {
                if self.trusts(r) && !servers.iter().any(|s| same_relay(s, r)) {
                    servers.push(r.trim_end_matches('/').to_string());
                }
            }
        }
        // Each server is sent only the sign-in given for it, and all of them are read first: when
        // the account changes meanwhile, a server whose sign-in is another account's isn't asked.
        let tokens: Vec<_> = servers.iter().map(|s| (self.token)(s)).collect();
        let account = (tokens.iter().flatten().next()).and_then(|t| crate::auth::sub_claim(t));
        let (mut listed, mut quota, mut unlisted) = (Vec::new(), None, Vec::new());
        for (server, signed_in) in servers.iter().zip(tokens) {
            let other = (signed_in.as_deref()).is_ok_and(|t| crate::auth::sub_claim(t) != account);
            let token: relay::Token = Arc::new(move |_| signed_in.clone());
            let list = if other {
                let kind = relay::RoomErrorKind::Passing;
                Err(RoomError::new(kind, relay::SHARING_FAILED))
            } else {
                relay::owned_rooms(server, &token)
            };
            match list {
                Ok(list) => {
                    quota = quota.or((server == &self.relay).then_some(list.quota));
                    let project = list.rooms.into_iter().filter(|r| r.kind == "project");
                    listed.extend(project.map(|r| (server.clone(), r)));
                }
                Err(e) => unlisted.push(Unlisted {
                    relay: server.clone(),
                    server: self.server_name(server),
                    kind: e.kind,
                    message: e.message,
                }),
            }
        }
        // One kept on the server has no Stop sharing, so the room it moved from keeps its own.
        let (kept, ids): (Vec<_>, Vec<_>) = (listed.iter())
            .map(|(_, r)| (r.on_server, r.room.clone()))
            .partition(|(on_server, _)| *on_server);
        let has = |rooms: &[(bool, String)], id: &String| rooms.iter().any(|(_, r)| r == id);
        let old_of = |room: &str| {
            shared
                .iter()
                .find(|(_, _, _, f)| f.as_ref().is_some_and(|f| f.room == room))
        };
        listed.retain(|(_, r)| !old_of(&r.room).is_some_and(|(_, _, now, _)| has(&ids, now)));
        listed.sort_by_key(|(_, r)| r.created);
        let projects = self
            .bridge
            .store()
            .load_projects()
            .ok()
            .flatten()
            .unwrap_or_default();
        let rooms = listed
            .into_iter()
            .map(|(relay, r)| {
                let project = (here.get(&r.room).cloned())
                    .or_else(|| old_of(&r.room).map(|(p, _, _, _)| p.clone()));
                let name = project
                    .as_ref()
                    .and_then(|p| projects.iter().find(|x| x.id == *p))
                    .map(|p| p.name.clone())
                    .or(r.name);
                OwnedRoomView {
                    old_room: old_of(&r.room).is_some_and(|(_, _, now, _)| has(&kept, now)),
                    room: r.room,
                    test_server: !same_relay(&relay, &self.relay)
                        && same_relay(&relay, relay::STAGING_RELAY),
                    relay,
                    created: r.created,
                    project,
                    name,
                    on_server: r.on_server,
                }
            })
            .collect();
        OwnedRoomsView {
            rooms,
            account,
            quota,
            asked: servers,
            unlisted,
        }
    }

    /// Stop sharing through the host's room `room` on `server` for good (its guests are cut off
    /// and its links stop working), then forget it here: its project can open a new room. For a
    /// moved project, either of its rooms ends both, the old one first, so nothing still lets
    /// people in when the new one can't be deleted. What ended: only the old one when the server
    /// keeps the project in the new one.
    pub fn delete(&self, room: &str, server: &str) -> Result<Ended, RoomError> {
        if !self.trusts(server) {
            return Err(RoomError::refused(
                "That project is shared on a server Yoke doesn't know.",
            ));
        }
        let find = || {
            (self.shared_here().into_iter()).find_map(|(project, relay, now, from)| {
                let on = match &from {
                    _ if now == room => relay.clone(),
                    Some(f) if f.room == room => f.relay.clone(),
                    _ => return None,
                };
                Some((project, on, relay, now, from))
            })
        };
        let _ending = find().map(|(project, ..)| self.end(&project));
        // Again, since a move can have finished before that.
        let Some((_, on, relay, now, from)) = find() else {
            relay::delete_room(server, &self.token, room)?;
            self.forget(room);
            return Ok(Ended {
                rooms: vec![room.to_string()],
                still_shared: false,
            });
        };
        if !same_relay(&on, server) || !self.trusts(&relay) {
            return Err(RoomError::refused(
                "That project is no longer shared on that server.",
            ));
        }
        let old = from.as_ref().filter(|f| self.trusts(&f.relay));
        if let Some(f) = old {
            relay::delete_room(&f.relay, &self.token, &f.room).map_err(|e| match e.kind {
                // Never sent, so why the sign-in failed is all there is to say.
                RoomErrorKind::SignedOut | RoomErrorKind::SignInUnreachable => e,
                _ => {
                    eprintln!("yoke: deleting the room a project moved from: {e}");
                    RoomError::new(RoomErrorKind::OldRoomKept, OLD_ROOM_KEPT)
                }
            })?;
        }
        match relay::delete_room(&relay, &self.token, &now) {
            Err(e) if e.message == relay::KEPT_ON_SERVER && old.is_some() => {
                return Ok(Ended {
                    rooms: old.map(|f| f.room.clone()).into_iter().collect(),
                    still_shared: true,
                });
            }
            r => r?,
        }
        self.forget(&now);
        Ok(Ended {
            rooms: from.map(|f| f.room).into_iter().chain([now]).collect(),
            still_shared: false,
        })
    }

    /// Whether the host's rooms on `server` may be listed and deleted with their sign-in.
    fn trusts(&self, server: &str) -> bool {
        same_relay(server, &self.relay) || self.servers.iter().any(|s| same_relay(s, server))
    }

    fn server_name(&self, server: &str) -> &'static str {
        if same_relay(server, relay::STAGING_RELAY) {
            "Yoke's test server"
        } else if same_relay(server, &self.relay) {
            "Yoke's server"
        } else {
            "another of Yoke's servers"
        }
    }

    /// Each project shared from this Mac: its server, its room there and where it moved from.
    fn shared_here(&self) -> Vec<(String, String, String, Option<room::MovedFrom>)> {
        let mut projects: Vec<String> = self.here().into_values().collect();
        projects.sort();
        projects.dedup();
        (projects.into_iter())
            .filter_map(|p| {
                let (relay, room, from) = self.where_shared(&p)?;
                Some((p, relay, room, from))
            })
            .collect()
    }

    /// Stop and forget the room with relay id `room`, live or saved, on this Mac.
    fn forget(&self, room: &str) {
        let _one = self.creating.lock().unwrap_or_else(|e| e.into_inner());
        let project = self.here().remove(room);
        let ours = |l: &Live| l.room.lock().unwrap_or_else(|e| e.into_inner()).room.room == room;
        // Closed or not: the room's own thread may have taken the 4005 and closed it first.
        let mut live = self.live.lock().unwrap();
        let held: Vec<String> = live
            .iter()
            .filter(|(_, l)| ours(l))
            .map(|(p, _)| p.clone())
            .collect();
        let stopped: Vec<Live> = held.iter().filter_map(|p| live.remove(p)).collect();
        drop(live);
        for l in &stopped {
            l.stop.store(true, Ordering::Relaxed);
            let closed = l.room.lock().unwrap_or_else(|e| e.into_inner()).close();
            if let Err(e) = closed {
                eprintln!("yoke: forgetting a deleted room: {e}");
            }
        }
        if let Some(p) = &project {
            if load_item_room(&self.dir, p).is_ok_and(|r| r.is_some_and(|r| r.room == room)) {
                if let Err(e) = std::fs::remove_file(item_room_path(&self.dir, p)) {
                    eprintln!("yoke: forgetting a deleted room: {e}");
                }
            }
        }
        if stopped.is_empty() {
            if let Some(p) = &project {
                if let Ok(Some(mut h)) = HostRoom::load(&self.dir, p) {
                    if h.room.room == room {
                        if let Err(e) = h.close() {
                            eprintln!("yoke: forgetting a deleted room: {e}");
                        }
                    }
                }
            }
        }
        // Last, and only once no file here holds the room: a file without its number would be
        // trusted however old it is.
        if let Some(keys) = self.keys.get().filter(|_| !self.here().contains_key(room)) {
            drop_number(keys, room);
        }
        crate::node_server::follow_later(self.dir.clone());
        if let Some(n) = self.notify.get() {
            for p in project.iter().chain(&held) {
                n(p);
            }
        }
    }

    /// The rooms this Mac holds, live or saved, by relay id: the project each serves.
    fn here(&self) -> HashMap<String, String> {
        let mut here = HashMap::new();
        if let Ok(entries) = std::fs::read_dir(self.dir.join("rooms")) {
            for e in entries.flatten() {
                let name = e.file_name().to_string_lossy().to_string();
                if let Some(project) = name.strip_suffix(".json") {
                    if let Ok(Some(h)) = HostRoom::load(&self.dir, project) {
                        here.insert(h.room.room.clone(), project.to_string());
                    }
                }
            }
        }
        if let Ok(entries) = std::fs::read_dir(self.dir.join("item-rooms")) {
            for e in entries.flatten() {
                let name = e.file_name().to_string_lossy().to_string();
                if let Some(project) = name.strip_suffix(".json") {
                    if let Ok(Some(room)) = load_item_room(&self.dir, project) {
                        here.insert(room.room, project.to_string());
                    }
                }
            }
        }
        for (project, l) in self.live.lock().unwrap().iter() {
            let h = l.room.lock().unwrap_or_else(|e| e.into_inner());
            if !h.is_closed() {
                here.insert(h.room.room.clone(), project.clone());
            }
        }
        here
    }

    fn live(&self, project: &str) -> Option<LiveHandles> {
        let live = self.live.lock().unwrap();
        live.get(project)
            .map(|l| (Arc::clone(&l.room), l.outbox.clone(), Arc::clone(&l.online)))
    }

    /// Resolve a relay room id to the project already here, even before its socket starts.
    pub(crate) fn project_for_shared_item(&self, room: &str) -> Option<String> {
        let projects = self.bridge.store().load_projects().ok()??;
        let matches = |h: &HostRoom| {
            h.room.room == room
                && relay::trusted(&h.room.relay, &self.relay)
                && !h.is_closed()
                && !h.is_cut_off()
        };
        let item_room = |p: &str| {
            load_item_room(&self.dir, p).is_ok_and(|r| {
                r.is_some_and(|r| r.room == room && relay::trusted(&r.relay, &self.relay))
            })
        };
        projects
            .into_iter()
            .find(|p| {
                item_room(&p.id)
                    || match self.live(&p.id) {
                        Some((live, _, _)) => {
                            matches(&live.lock().unwrap_or_else(|e| e.into_inner()))
                        }
                        None => HostRoom::load(&self.dir, &p.id)
                            .ok()
                            .flatten()
                            .as_ref()
                            .is_some_and(matches),
                    }
            })
            .map(|p| p.id)
    }

    pub fn view(&self, project: &str) -> Option<RoomView> {
        let (room, _, online) = self.live(project)?;
        let h = room.lock().unwrap_or_else(|e| e.into_inner());
        if h.is_closed() {
            return None;
        }
        Some(RoomView {
            online: online.load(Ordering::Relaxed),
            movable: movable(&h.room, &self.relay),
            moved: h.room.moved_from.is_some(),
            cut_off: h.is_cut_off(),
            key: h.has_device_keys().then(|| h.key_state()),
            members: h.room.members.clone(),
            member_names: h.room.member_names.clone(),
            came: h.room.came.clone(),
            channel_readers: h.channel_readers(),
            held: h.room.held.iter().map(Held::for_window).collect(),
            added: h.added_hires(),
            owner_agents: h.shared_owner_agents(true),
            left_domain: h.room.left_domain.clone(),
            requests: shown_requests(&h)
                .map(|r| RequestView {
                    item: crate::item_shares::shared_item(&self.dir, &r.share),
                    request: r.clone(),
                })
                .collect(),
        })
    }

    /// Send `text` from the host to `to`, an invited person let in to `project`.
    pub fn dm_send(
        &self,
        project: &str,
        to: &str,
        text: &str,
        picture: Option<String>,
    ) -> Result<(), String> {
        self.with(project, |h, _, _| match h.dm(to, text, picture) {
            Ok(f) => (Ok(()), vec![f]),
            Err(e) => (Err(e), Vec::new()),
        })
    }

    /// Send the host's message `id` to `to` again, for one not delivered.
    pub fn dm_again(&self, project: &str, to: &str, id: &str) -> Result<(), String> {
        self.with(project, |h, _, _| match h.dm_again(to, id) {
            Ok(f) => (Ok(()), vec![f]),
            Err(e) => (Err(e), Vec::new()),
        })
    }

    /// Send the host's `text` to the invited Owner's own agent `to`, in `channel` of `project`.
    pub fn ask_owner_agent(
        &self,
        project: &str,
        to: &crate::room::OwnerAgentRef,
        text: &str,
        channel: Option<&str>,
    ) -> Result<(), String> {
        let author = self.bridge.host_author();
        self.with(project, |h, sous, _| {
            match h.ask_owner_agent(&author, None, to, text, None, channel, sous) {
                Ok((_, frames)) => (Ok(()), frames),
                Err(e) => (Err(e), Vec::new()),
            }
        })
    }

    /// The project's direct messages on this Mac, and the host's member id once the relay said it.
    pub fn dms(&self, project: &str) -> Option<(crate::dm::Store, Option<String>)> {
        let (room, _, _) = self.live(project)?;
        let h = room.lock().unwrap_or_else(|e| e.into_inner());
        Some((h.dms(), h.me().map(str::to_string)))
    }

    /// Run `f` on the room with its sous and relay routes; send the frames it
    /// returns, whether or not it also failed.
    pub fn with<T>(
        &self,
        project: &str,
        f: impl FnOnce(&mut HostRoom, &AppSous, &Api) -> (Result<T, String>, Vec<Frame>),
    ) -> Result<T, String> {
        let (room, outbox, _) = self.live(project).ok_or("this project isn't shared")?;
        let mut h = room.lock().unwrap_or_else(|e| e.into_inner());
        // Closed while this waited for the lock.
        if h.is_closed() {
            return Err("this project isn't shared".into());
        }
        // Everything the host does in a room but stop sharing it comes through here.
        if let Some(why) = h.halted() {
            return Err(why.into());
        }
        let sous = AppSous {
            bridge: &self.bridge,
            threads: &self.threads,
            project: project.into(),
            tickets: Default::default(),
            read: Default::default(),
            shared: Some(Arc::clone(&self.bridge)),
        };
        let api = Api::with_token(&h.room, self.token.clone());
        let (t, frames) = f(&mut h, &sous, &api);
        for fr in frames {
            let _ = outbox.send(fr);
        }
        t
    }

    /// `project_channels::remove`, refused while a guest's message waits in the channel for the
    /// host's Admit or Approve: it would have nowhere to go.
    pub fn remove_channel(
        &self,
        project: &str,
        server: Option<&dyn crate::project_tasks::Server>,
        id: &str,
        by: &str,
    ) -> crate::bridge::Result<(crate::channels::View, crate::channels::Channel)> {
        let live = self.live(project).map(|(room, _, _)| room);
        let room = (live.as_ref()).map(|r| r.lock().unwrap_or_else(|e| e.into_inner()));
        let waits = match &room {
            Some(h) => h.waits_in(id),
            // Not connected yet, or never shared: what it has saved.
            None => HostRoom::load(&self.dir, project)
                .map_err(|e| {
                    eprintln!("yoke: reading a room before removing a channel: {e}");
                    crate::bridge::BridgeError::Refused(
                        "Yoke couldn't read who this project is shared with, so it can't tell \
                         whether a message waits there. Nothing was removed."
                            .into(),
                    )
                })?
                .is_some_and(|h| h.waits_in(id)),
        };
        if waits {
            let all = crate::channels::view(&self.dir, project)?.channels;
            let name = all.into_iter().find(|c| c.id == id).map(|c| c.name);
            let name = name.as_deref().unwrap_or("it");
            return Err(crate::bridge::BridgeError::Invalid(if room.is_some() {
                format!("A message sent in {name} is waiting in your Inbox, so it stays for now.")
            } else {
                // The Inbox lists what waits only in a room that is connected, and one on a relay
                // this app doesn't trust never is.
                format!(
                    "A message someone sent in {name} is waiting for you, so it stays for now. \
                     Sharing isn't connected, so the message isn't in your Inbox: it shows there \
                     once sharing connects."
                )
            }));
        }
        // Held until the channel is gone, so none comes to wait in it meanwhile. Not over a
        // server's answer: one held meanwhile is refused as moved, and one delivered puts the
        // channel back.
        let _room = room.filter(|_| server.is_none());
        crate::project_channels::remove(&self.dir, project, server, id, by)
    }

    /// A single-use invite link for the room (without the room key), opening on
    /// `bead`'s card when given, and naming the project `name` for the join page. Logged.
    pub fn invite(
        &self,
        project: &str,
        bead: Option<&str>,
        canvas: Option<&str>,
        role: crate::room::RoomRole,
        name: Option<&str>,
    ) -> Result<Invite, String> {
        let (i, _) = self.new_invite(project, bead, canvas, role, name.unwrap_or_default())?;
        self.log_link(project, "invite", &i.id, Some(role), "withdraw the invite");
        Ok(i)
    }

    /// `invite`, with its link emailed to `to` by the relay: the invite's id. The address goes to
    /// the relay only once it has said it can email, and not when everything was `stopped` by
    /// then. Asking it is logged, with whether it said the email went. An invite it didn't say it
    /// sent is withdrawn, as it may have gone out all the same. That goes ahead while everything
    /// is stopped, as `room_link_revoke` does: it only cuts people off.
    #[allow(clippy::too_many_arguments)]
    pub fn invite_by_email(
        &self,
        project: &str,
        to: &str,
        bead: Option<&str>,
        canvas: Option<&str>,
        role: crate::room::RoomRole,
        name: &str,
        stopped: impl Fn() -> bool,
    ) -> Result<String, String> {
        let (i, mailer) = self.new_invite(project, bead, canvas, role, name)?;
        let mailer = mailer.filter(|_| !stopped());
        if self.emailed(project, mailer, to, &i, role, name) {
            return Ok(i.id);
        }
        Err(match self.revoke_link(project, &i.id) {
            // Someone used it already, so it did go out.
            Ok(true) => return Ok(i.id),
            Ok(false) => INVITE_NOT_EMAILED.into(),
            Err(e) => {
                eprintln!("yoke: couldn't withdraw an invite that wasn't emailed: {e}");
                INVITE_NOT_WITHDRAWN.into()
            }
        })
    }

    /// Ask `mailer`, the relay when it can email, to send invite `i` to `to`, and log that with
    /// whether it said the email went. Called off the room's lock, which a slow send would hold.
    fn emailed(
        &self,
        project: &str,
        mailer: Option<Api>,
        to: &str,
        i: &Invite,
        role: room::RoomRole,
        name: &str,
    ) -> bool {
        let Some(api) = mailer else {
            return false;
        };
        let sent = api.email_invite(to, &i.link, name);
        let done = if sent { "email" } else { "email_unconfirmed" };
        self.log_link(project, done, &i.id, Some(role), "withdraw the invite");
        sent
    }

    /// A single-use invite, not sent yet, and the room's relay when it says it can email it.
    fn new_invite(
        &self,
        project: &str,
        bead: Option<&str>,
        canvas: Option<&str>,
        role: crate::room::RoomRole,
        name: &str,
    ) -> Result<(Invite, Option<Api>), String> {
        if let Some(b) = bead {
            crate::beads::check_bead_id(b).map_err(|e| e.to_string())?;
        }
        self.with(project, |h, _, api| {
            let made = api.new_invite(role).and_then(|(id, secret, emails)| {
                let link = keyless_link(h, &id, &secret, bead, canvas, role, name)?;
                Ok((Invite { id, link }, emails.then(|| api.clone())))
            });
            (made, Vec::new())
        })
    }

    /// The project room's reusable secret link for `role`, made now, working for `lasts` (None:
    /// until revoked), if it has no live one (the link carries the room key: show it, never log
    /// it). A new link is logged.
    pub fn link(
        &self,
        project: &str,
        role: room::RoomRole,
        lasts: Option<u64>,
    ) -> Result<room::LinkView, String> {
        let now = crate::chat::now_ms();
        let (view, made) = self.with(project, |h, _, api| {
            (h.link_lasting(role, lasts, api, now), Vec::new())
        })?;
        if made {
            self.log_link(project, "create", &view.id, Some(role), "revoke the link");
        }
        Ok(view)
    }

    /// Make the project room's secret link `id` work for `lasts` from now (None: until revoked),
    /// renewing one that ran out, and log it with the length it had. Its new expiry.
    pub fn link_lasts(
        &self,
        project: &str,
        id: &str,
        lasts: Option<u64>,
    ) -> Result<Option<u64>, String> {
        let now = crate::chat::now_ms();
        let (was, expires) = self.with(project, |h, _, api| {
            (h.set_link_lasts(id, lasts, api, now), Vec::new())
        })?;
        let undo = format!("set it to {} again", room::lasts_words(was.lasts));
        self.log_link(project, "lasts", id, Some(was.role), &undo);
        Ok(expires)
    }

    /// The project room's secret links and invite history, from one read of the relay's
    /// invites; each link names the project `name` for the join page.
    pub fn sharing(&self, project: &str, name: &str) -> Result<room::SharingView, String> {
        let now = crate::chat::now_ms();
        let mut view = self.with(project, |h, _, api| (h.sharing(api, now), Vec::new()))?;
        view.links = view.links.into_iter().map(|l| l.named(name)).collect();
        Ok(view)
    }

    /// Revoke one of the project room's secret links, or withdraw an invite to it, and log it.
    /// True for an invite someone had already used: this doesn't take them out.
    pub fn revoke_link(&self, project: &str, id: &str) -> Result<bool, String> {
        let (link, withdrew, dropped) = self.with(project, |h, _, api| {
            let gone = h.revoke_link(id, api).and_then(|link| {
                let withdrew = h.withdraw(id, api)?;
                // The history lists every invite the relay holds, one this room has no record of
                // too: that one is dropped on the relay, or it would still let people in.
                let unknown = link.is_none() && withdrew.is_none();
                Ok((link, withdrew, unknown && !api.drop_invite(id)?))
            });
            (gone, Vec::new())
        })?;
        if dropped {
            self.log_link(project, "revoke", id, None, "create a new link");
        }
        if withdrew.is_some() {
            self.log_link(project, "withdraw", id, None, "invite them again");
        }
        if let Some(l) = link {
            self.log_link(
                project,
                "revoke",
                &l.id,
                Some(l.role),
                "create a new link for this role",
            );
        }
        Ok(withdrew == Some(true))
    }

    /// Revoke every secret link of the project room and withdraw every single-use invite still
    /// open, each logged as `revoke_link` logs it. How many of each closed; an error once any
    /// failed, after trying the rest and logging those that closed.
    pub fn revoke_all_links(&self, project: &str) -> Result<RevokedAll, String> {
        let now = crate::chat::now_ms();
        let (closed, failed) = self.with(project, |h, _, api| {
            (h.revoke_all_links(api, api, now), Vec::new())
        })?;
        let mut n = RevokedAll::default();
        for v in &closed {
            if v.reusable {
                n.links += 1;
                let undo = "create a new link for this role";
                self.log_link(project, "revoke", &v.id, Some(v.role), undo);
            } else {
                n.invites += 1;
                self.log_link(project, "withdraw", &v.id, None, "invite them again");
            }
        }
        failed.map_or(Ok(n), Err)
    }

    /// Admit on `member`'s request to join: a single-use Viewer invite, emailed to them by the
    /// relay when it says it can and nothing was `stopped` by then. Their ask for the room key
    /// under it admits them. An invite the relay didn't say it sent is withdrawn and the request
    /// opened again, while everything is stopped too.
    pub fn admit_request(
        &self,
        project: &str,
        member: &str,
        name: &str,
        stopped: impl Fn() -> bool,
    ) -> Result<(), String> {
        let seen = self.links_seen(project);
        let (made, mailer) = self.with(project, |h, _, api| {
            let rooms = self.join_rooms(project, api, seen);
            let made = h.invite_requester(member, name, &rooms, || {
                api.new_invite(room::RoomRole::Viewer)
            });
            let made = made.map(|i| {
                let mailer = i.emails.then(|| api.clone());
                (i, mailer)
            });
            (made, Vec::new())
        })?;
        self.log_request(project, "admit", member, Some(&made.id), None);
        let mailer = mailer.filter(|_| !stopped());
        let (id, link) = (made.id, made.link);
        let invite = Invite { id, link };
        let role = room::RoomRole::Viewer;
        if self.emailed(project, mailer, &made.email, &invite, role, name) {
            return Ok(());
        }
        let undone = self.answer_unless_since(project, member, "uninvite", Some(&invite.id));
        Err(match undone {
            Ok(()) => REQUESTER_NOT_EMAILED.into(),
            Err(e) if e == REQUESTER_ANSWERED_SINCE => e,
            // They used it already, so it did reach them.
            Err(e) if e == room::REQUESTER_JOINED => return Ok(()),
            Err(e) => {
                eprintln!("yoke: couldn't withdraw an invite that wasn't emailed: {e}");
                REQUESTER_NOT_REOPENED.into()
            }
        })
    }

    /// Dismiss `member`'s request to join, open it again, or undo Admit on it (`act` is
    /// `dismiss`, `reopen` or `uninvite`), and log it, with the invite Undo withdrew.
    pub fn answer_request(&self, project: &str, member: &str, act: &str) -> Result<(), String> {
        self.answer_unless_since(project, member, act, None)
    }

    /// `answer_request`, but with the invite `made` by an Admit, nothing changes once the host has
    /// answered that request again: `REQUESTER_ANSWERED_SINCE`.
    fn answer_unless_since(
        &self,
        project: &str,
        member: &str,
        act: &str,
        made: Option<&str>,
    ) -> Result<(), String> {
        let seen = self.links_seen(project);
        let (done, withdrew) = self.with(project, |h, _, api| {
            if made.is_some_and(|id| h.answered_since(member, id)) {
                return (Err(REQUESTER_ANSWERED_SINCE.into()), Vec::new());
            }
            let invite = h.requester_invite(member);
            let rooms = self.join_rooms(project, api, seen);
            let done = match act {
                "dismiss" => h.answer_request(member, room::JoinStatus::Dismissed, &rooms),
                "reopen" => h.answer_request(member, room::JoinStatus::Open, &rooms),
                "uninvite" => h.uninvite_requester(member, &rooms),
                other => {
                    return (
                        Err(format!("unknown answer to a request to join {other:?}")),
                        Vec::new(),
                    )
                }
            };
            let withdrew = invite.filter(|_| h.requester_invite(member).is_none());
            (Ok((done, withdrew)), Vec::new())
        })?;
        if let Some(id) = &withdrew {
            self.log_link(project, "withdraw", id, None, "invite them again");
        }
        let error = done.as_ref().err().map(String::as_str);
        self.log_request(project, act, member, withdrew.as_deref(), error);
        done
    }

    /// The project room's routes `own`, answering requests to join from its links room too.
    fn join_rooms(&self, project: &str, own: &Api, seen: LinksSeen) -> JoinRooms {
        JoinRooms::new(
            own.clone(),
            &self.dir,
            project,
            &self.relay,
            self.token.clone(),
            seen,
        )
    }

    /// Run `leave`, which signs this Mac out, then drop the connection each room keeps to the
    /// relay. Also when it fails: the sign-in can be gone here though the server never heard.
    pub fn signing_out<T>(&self, leave: impl FnOnce() -> T) -> T {
        let left = leave();
        for l in self.live.lock().unwrap().values() {
            room::Members::fresh_connection(&l.reads);
        }
        left
    }

    /// The live room's record of its links room's requests. Read before taking the room's lock:
    /// `here` takes the rooms' map, then a room.
    fn links_seen(&self, project: &str) -> LinksSeen {
        let live = self.live.lock().unwrap();
        live.get(project)
            .map(|l| Arc::clone(&l.links_seen))
            .unwrap_or_default()
    }

    fn log_request(
        &self,
        project: &str,
        action: &str,
        member: &str,
        invite: Option<&str>,
        error: Option<&str>,
    ) {
        let undo = match action {
            "admit" => "withdraw the invite and reopen the request",
            "dismiss" => "reopen the request",
            "uninvite" => "admit them again",
            _ => "dismiss the request",
        };
        let l = RequestLine {
            action,
            member,
            invite,
            undo,
            error,
        };
        log_request(&self.dir, project, &l);
    }

    fn log_link(
        &self,
        project: &str,
        action: &str,
        id: &str,
        role: Option<room::RoomRole>,
        undo: &str,
    ) {
        log_link(&self.dir, project, action, id, role, undo, None);
    }

    /// Where `project`'s room moved from, as its live or saved record says.
    fn moved_from(&self, project: &str) -> Option<room::MovedFrom> {
        self.where_shared(project).and_then(|(_, _, from)| from)
    }

    /// `project`'s room as its live or saved record says: its server, its id there and where
    /// it moved from.
    fn where_shared(&self, project: &str) -> Option<(String, String, Option<room::MovedFrom>)> {
        let of = |r: &room::Room| (r.relay.clone(), r.room.clone(), r.moved_from.clone());
        match self.live(project) {
            Some((room, _, _)) => Some(of(&room.lock().unwrap_or_else(|e| e.into_inner()).room)),
            None => HostRoom::load(&self.dir, project)
                .ok()
                .flatten()
                .map(|h| of(&h.room)),
        }
    }

    /// The old room's relay routes, for a project moved from one of Yoke's relays.
    fn old_room(&self, project: &str) -> Result<Api, String> {
        let f = self.moved_from(project).ok_or(NOT_MOVED)?;
        if !relay::trusted(&f.relay, &self.relay) {
            return Err("This project moved from a server Yoke doesn't know.".into());
        }
        Ok(Api::at(&f.relay, &f.room, self.token.clone()))
    }

    /// The secret links of the room `project` moved from that still let people in there (and
    /// so, for 30 days, on into this one). Never the links themselves.
    pub fn old_links(&self, project: &str) -> Result<Vec<OldLink>, String> {
        old_links_from(&self.old_room(project)?)
    }

    /// Revoke the old room's secret link `id`: nobody joins through it there any more. Logged
    /// in `room-links.jsonl` like a revoke of the project's own links.
    pub fn revoke_old_link(&self, project: &str, id: &str) -> Result<(), String> {
        self.revoke_old_in(project, id, &self.old_room(project)?)
    }

    /// `revoke_old_link` on `old`, the old room's relay routes.
    fn revoke_old_in(&self, project: &str, id: &str, old: &dyn OldRoom) -> Result<(), String> {
        let link = (old_links_from(old)?.into_iter())
            .find(|l| l.id == id)
            .ok_or(OLD_LINK_GONE)?;
        old.drop_invite(id)?;
        self.log_link(
            project,
            "revoke-old",
            id,
            Some(link.role),
            "send the people it was for a link to this project",
        );
        Ok(())
    }

    /// Close the room: remove every member and unused invite on the relay
    /// (their sockets close), stop its connection and forget its record, key and
    /// token. If the relay can't be told, the room stays with its record. For a
    /// `removed` project the connection stops anyway, and the next launch
    /// finishes the close.
    pub fn close(
        &self,
        project: &str,
        removed: bool,
        shares: &crate::item_shares::Shares,
    ) -> Result<(), String> {
        // A removed project is off the list by now, so the node stops following it at once: the
        // relay calls below can be slow, and quitting Yoke ends them.
        if removed {
            crate::node_server::follow_later(self.dir.clone());
        }
        let _ending = self.end(project);
        let items = close_item_room(&self.dir, &self.relay, &self.token, project);
        let moved_from = self.moved_from(project);
        // The room it moved from goes first, so its links let no one in anywhere: while it can't
        // be deleted, sharing stays and says so, and Stop sharing tries both again. A removed
        // project's connection stops anyway.
        let old_gone = match moved_from.filter(|f| relay::trusted(&f.relay, &self.relay)) {
            Some(f) => relay::delete_room(&f.relay, &self.token, &f.room).map_err(|e| {
                eprintln!("yoke: deleting the room {project} moved from: {e}");
                OLD_ROOM_KEPT.to_string()
            }),
            None => Ok(()),
        };
        if old_gone.is_err() && !removed {
            return old_gone.and(items);
        }
        // A removed project's record goes with it, so nothing can try its old room again: that
        // stays logged, not promised.
        let closed = self.close_project_room(project, removed, shares);
        crate::node_server::follow_later(self.dir.clone());
        closed.and(items)
    }

    fn close_project_room(
        &self,
        project: &str,
        removed: bool,
        shares: &crate::item_shares::Shares,
    ) -> Result<(), String> {
        // A live room closes without waiting on another project's create.
        let room = match self.live(project) {
            Some((room, _, _)) => room,
            None => {
                // Held throughout, so a `create` can't resume this record meanwhile.
                let _one = self.creating.lock().unwrap_or_else(|e| e.into_inner());
                match self.live(project) {
                    Some((room, _, _)) => room,
                    // Not running: a readable record is closed on the relay. An
                    // unreadable one is forgotten only on the host's confirmed
                    // "Forget saved room"; a removed project's is kept for a later try.
                    None => {
                        return match HostRoom::load(&self.dir, project) {
                            Ok(Some(h)) => {
                                let keys = self.keys.get().map(Arc::as_ref);
                                shut_saved(&self.relay, &self.token, keys, h)
                            }
                            Ok(None) => Ok(()),
                            Err(e) if removed => {
                                Err(format!("its saved sharing details couldn't be read: {e}"))
                            }
                            Err(_) => {
                                // Its item links name the room being forgotten, so no later
                                // share finds them to revoke: turn them off first, keeping the
                                // record to retry. An unreadable room refuses new shares, so
                                // every link of the project here was made before it broke.
                                // `forget_project` covers the links room too, which `close`
                                // has already deleted: its relay's 404 no_room counts as gone.
                                shares.forget_project(
                                    project,
                                    &self.relay,
                                    &self.token,
                                    FORGOT_ROOM,
                                )?;
                                room::forget_members(&self.dir, project);
                                room::remove_file(&self.dir, project).map_err(|e| e.to_string())
                            }
                        };
                    }
                }
            }
        };
        let mut h = room.lock().unwrap_or_else(|e| e.into_inner());
        let told = match self.keys.get().filter(|_| h.has_device_keys()) {
            Some(keys) => end_room(&self.relay, &self.token, keys, &mut h),
            None => {
                let api = Api::new(&h.room);
                h.shut(&api, removed)
            }
        };
        if h.is_closed() || removed {
            drop(h);
            let mut live = self.live.lock().unwrap();
            // Only this room: one made since then stays.
            if live
                .get(project)
                .is_some_and(|l| Arc::ptr_eq(&l.room, &room))
            {
                live.remove(project)
                    .unwrap()
                    .stop
                    .store(true, Ordering::Relaxed);
            }
        }
        told
    }
}

/// A project's own room's routes, with its requests to join gathered from the room kept for its
/// links alone (`item-rooms/`) too, which the host's app never connects to. Invites and members
/// stay the project room's: Admit on a request from either room invites into the project's own.
struct JoinRooms {
    own: Api,
    dir: PathBuf,
    project: String,
    relay: String,
    token: relay::Token,
    links_seen: LinksSeen,
}

/// A links room's requests to join as last read, kept through a failed read of it and updated by
/// each answer there.
type LinksSeen = Arc<Mutex<Seen>>;

#[derive(Default)]
struct Seen {
    /// The links room they were read from.
    room: String,
    requests: Vec<room::JoinRequest>,
    /// Answers made there, so a read an answer overtook isn't kept.
    answers: u64,
    /// Reads of it that failed since the last one that went through.
    failures: u32,
}

impl JoinRooms {
    fn new(
        own: Api,
        dir: &Path,
        project: &str,
        relay: &str,
        token: relay::Token,
        links_seen: LinksSeen,
    ) -> Self {
        JoinRooms {
            own,
            dir: dir.to_path_buf(),
            project: project.into(),
            relay: relay.into(),
            token,
            links_seen,
        }
    }

    /// The links room's id and routes, read each time: it can be made after the project room
    /// connects. Without one, what was seen of an earlier one is forgotten.
    fn links_room(&self) -> Option<(String, Api)> {
        let room = load_item_room(&self.dir, &self.project)
            .inspect_err(|e| eprintln!("yoke: reading a project's links room: {e}"))
            .ok()
            .flatten()
            .filter(|r| relay::trusted(&r.relay, &self.relay));
        let mut seen = self.seen();
        match room {
            Some(r) => {
                if seen.room != r.room {
                    *seen = Seen {
                        room: r.room.clone(),
                        ..Seen::default()
                    };
                }
                Some((r.room.clone(), self.own.alongside(&r, self.token.clone())))
            }
            None => {
                *seen = Default::default();
                None
            }
        }
    }

    fn seen(&self) -> std::sync::MutexGuard<'_, Seen> {
        self.links_seen.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Record an answer made in links room `room`, so a failed read after it can't show it open.
    fn answered(&self, room: &str, member: &str, status: room::JoinStatus) {
        let mut seen = self.seen();
        if seen.room == room {
            seen.answers += 1;
            if let Some(r) = seen.requests.iter_mut().find(|r| r.member == member) {
                r.status = status;
            }
        }
    }
}

impl room::Members for JoinRooms {
    fn list(&self) -> Result<Vec<Member>, String> {
        room::Members::list(&self.own)
    }
    fn admit(&self, member: &str) -> Result<(), String> {
        room::Members::admit(&self.own, member)
    }
    fn revoke(&self, member: &str) -> Result<bool, String> {
        room::Members::revoke(&self.own, member)
    }
    fn drop_invite(&self, invite: &str) -> Result<bool, String> {
        room::Members::drop_invite(&self.own, invite)
    }
    fn invite(&self, role: room::RoomRole) -> Result<(String, String), String> {
        room::Members::invite(&self.own, role)
    }
    fn links(&self) -> Option<&dyn room::Links> {
        room::Members::links(&self.own)
    }
    fn set_name(&self, name: &str) -> Result<bool, String> {
        room::Members::set_name(&self.own, name)
    }
    fn fresh_connection(&self) {
        room::Members::fresh_connection(&self.own)
    }
    /// Both rooms' requests, oldest first; someone who asked in both shows once, as the project
    /// room has them. A failed read of the project room keeps the last list; of the links room,
    /// its last requests, so a links room that stays unreadable can't hold up the project's own.
    fn join_requests(&self) -> Result<Vec<room::JoinRequest>, String> {
        let mut all = room::Members::join_requests(&self.own)?;
        if let Some((id, links)) = self.links_room() {
            let before = self.seen().answers;
            let read = room::Members::join_requests(&links);
            let mut seen = self.seen();
            match read {
                Ok(list) => {
                    seen.failures = 0;
                    // Unless the room changed or an answer landed while it was read.
                    if seen.room == id && seen.answers == before {
                        seen.requests = list;
                    }
                }
                // As for the project room's: said only when the read before failed too.
                Err(e) => {
                    seen.failures += 1;
                    if seen.failures >= 2 {
                        eprintln!(
                            "yoke: reading the requests to join of a links room failed twice in a row: {e}"
                        );
                    }
                }
            }
            for r in seen.requests.iter().cloned() {
                if !all.iter().any(|o| o.member == r.member) {
                    all.push(r);
                }
            }
            all.sort_by_key(|r| r.created);
        }
        Ok(all)
    }
    /// Answered in the project room; in the links room when the project room has no such request,
    /// and there as well when both have one, so it can't come back from there. That second answer
    /// failing is only logged: the project room's copy, which the host sees, was answered.
    fn set_join_request(&self, member: &str, status: room::JoinStatus) -> Result<(), String> {
        let own = room::Members::set_join_request(&self.own, member, status);
        let Some((id, links)) = self.links_room() else {
            return own;
        };
        let there = || {
            let r = room::Members::set_join_request(&links, member, status);
            if r.is_ok() {
                self.answered(&id, member, status);
            }
            r
        };
        match own {
            Err(e) if e == room::NO_REQUEST || e == room::NO_JOIN_REQUESTS => there(),
            Ok(()) => {
                match there() {
                    Err(e) if e != room::NO_REQUEST => {
                        eprintln!("yoke: answering a request to join in the links room: {e}")
                    }
                    _ => {}
                }
                Ok(())
            }
            Err(e) => Err(e),
        }
    }
}

/// The requests to join Share shows: open or invited ones, from someone not let in yet. The links
/// room keeps a request its invite answered after the person joined the project's own room. One
/// the host removed is not let in, even while a lost answer leaves them listed as admitted.
fn shown_requests(h: &HostRoom) -> impl Iterator<Item = &room::JoinRequest> {
    h.requests().iter().filter(|r| {
        r.status != room::JoinStatus::Dismissed
            && (h.room.revoked.contains(&r.member)
                || !h
                    .room
                    .members
                    .iter()
                    .any(|m| m.id == r.member && m.admitted))
    })
}

fn same_relay(a: &str, b: &str) -> bool {
    let norm = |s: &str| s.trim_end_matches('/').to_ascii_lowercase();
    norm(a) == norm(b)
}

/// The item-only room of a project whose own room is on another relay. It never connects.
fn item_room_path(dir: &Path, project: &str) -> PathBuf {
    dir.join("item-rooms").join(format!("{project}.json"))
}

fn load_item_room(dir: &Path, project: &str) -> Result<Option<room::Room>, String> {
    match std::fs::read_to_string(item_room_path(dir, project)) {
        Ok(s) => serde_json::from_str(&s)
            .map(Some)
            .map_err(|_| UNREADABLE.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(UNREADABLE.into()),
    }
}

/// Written as the project's room file is: owner-only, through a temporary file.
fn save_item_room(dir: &Path, room: &room::Room) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let path = item_room_path(dir, &room.project);
    std::fs::create_dir_all(path.parent().unwrap())?;
    let tmp = path.with_extension("tmp");
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)?;
    std::io::Write::write_all(
        &mut f,
        serde_json::to_string(room)
            .map_err(std::io::Error::other)?
            .as_bytes(),
    )?;
    std::fs::rename(tmp, path)
}

/// Delete a project's separate item room on its relay, then forget it here.
fn close_item_room(
    dir: &Path,
    relay: &str,
    token: &relay::Token,
    project: &str,
) -> Result<(), String> {
    let Some(room) = load_item_room(dir, project)? else {
        return Ok(());
    };
    if relay::trusted(&room.relay, relay) {
        relay::delete_room(&room.relay, token, &room.room)?;
    }
    match std::fs::remove_file(item_room_path(dir, project)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

/// End a room that has a number: delete it at the relay, then its file here, then its number, so a
/// stop part-way leaves a room that still knows it is there. A relay this app no longer trusts
/// isn't called.
fn end_room(
    relay: &str,
    token: &relay::Token,
    keys: &room::HostKeys,
    h: &mut HostRoom,
) -> Result<(), String> {
    if h.is_closed() {
        return Ok(());
    }
    if relay::trusted(&h.room.relay, relay) {
        relay::delete_room(&h.room.relay, token, &h.room.room)
            .map_err(|e| format!("sharing is still on: {e}"))?;
    }
    h.deleted().map_err(|e| e.to_string())?;
    drop_number(keys, &h.room.room);
    Ok(())
}

/// Forget an ended room's number. One the Keychain keeps goes at the next launch
/// (`drop_old_numbers`).
fn drop_number(keys: &room::HostKeys, room: &str) {
    if let Err(e) = keys.numbers.forget(room) {
        eprintln!("yoke: forgetting an ended room's number: {e}");
    }
}

/// Close a saved room that isn't running. One on a relay this app no longer
/// trusts is only forgotten here: telling that relay would send it a sign-in.
fn shut_saved(
    relay: &str,
    token: &relay::Token,
    keys: Option<&room::HostKeys>,
    mut h: HostRoom,
) -> Result<(), String> {
    if let Some(keys) = keys {
        return end_room(relay, token, keys, &mut h);
    }
    if relay::trusted(&h.room.relay, relay) {
        h.shut(&Api::new(&h.room), true)
    } else {
        h.close().map_err(|e| e.to_string())
    }
}

/// Moving a room that isn't on Yoke's test server while this app uses the live one.
pub const NOT_MOVABLE: &str = "Only sharing on Yoke's test server can move to the live server.";
/// Stop sharing a moved project when its old room can't be deleted.
pub const OLD_ROOM_KEPT: &str = "Sharing didn't stop: sharing for this project on Yoke's test server couldn't be deleted, so its links would still let people in. Try again in a minute.";

/// Whether `room` can move to this app's relay `base`: a project's room on Yoke's test server,
/// while this app uses the live one.
fn movable(room: &room::Room, base: &str) -> bool {
    !room.item_shares_only
        && same_relay(&room.relay, relay::STAGING_RELAY)
        && same_relay(base, relay::PRODUCTION_RELAY)
}
/// Moving a room before its connection has said who the host is.
pub const MOVE_OFFLINE: &str =
    "Wait until this project's sharing is connected, then move it again.";
/// Moving a room while Stop sharing, or removing the project, is under way.
pub const MOVE_STOPPING: &str = "Sharing is being stopped, so it wasn't moved.";
/// How often a moved room's old room sends people on.
const FORWARD_EVERY: std::time::Duration = std::time::Duration::from_secs(10 * 60);
/// What undoes a move, for its log line: there is no going back to the old room.
const MOVE_UNDO: &str = "Stop sharing in Settings ends sharing on both servers";

/// Send the people let in to a moved room's old room on to the new one, each with a sealed
/// notice routed to them alone on the old relay; how many were sent.
fn forward(room: &Mutex<HostRoom>, base: &str, token: &relay::Token) -> Result<usize, String> {
    let lock = || room.lock().unwrap_or_else(|e| e.into_inner());
    let (from, here) = {
        let h = lock();
        let f = h
            .room
            .moved_from
            .clone()
            .ok_or("sharing for this project didn't move")?;
        (f, h.room.clone())
    };
    if !relay::trusted(&from.relay, base) {
        return Err("the old server is one Yoke doesn't know".into());
    }
    use room::Members as _;
    let old = Api::at(&from.relay, &from.room, token.clone()).list()?;
    let api = Api::with_token(&here, token.clone());
    let new = api.list()?;
    let now = crate::chat::now_ms();
    let (people, frames, links) = {
        let mut h = lock();
        if h.is_closed() {
            return Ok(0);
        }
        let people = h.to_forward(&old, &new, now);
        let frames = h.moved_notices(&people, &api)?;
        (people, frames, h.room.links.clone())
    };
    if frames.is_empty() {
        return Ok(0);
    }
    relay::post_frames(&from.relay, &from.room, token, &frames)?;
    lock().told(&people, &links, now);
    Ok(frames.len())
}

/// The old room's routes Share uses: what it still lets people in through, and revoking one.
trait OldRoom {
    fn invites(&self) -> Result<room::InviteList, String>;
    fn drop_invite(&self, id: &str) -> Result<bool, String>;
}

impl OldRoom for Api {
    fn invites(&self) -> Result<room::InviteList, String> {
        room::Links::invites(self)
    }
    fn drop_invite(&self, id: &str) -> Result<bool, String> {
        room::Members::drop_invite(self, id)
    }
}

/// The old room's live secret links; none once the relay no longer has that room (Stop sharing
/// deleted it, or the server was cleared), since then nothing lets anyone in through it.
fn old_links_from(old: &dyn OldRoom) -> Result<Vec<OldLink>, String> {
    match old.invites() {
        Ok(list) => Ok(old_links_in(list)),
        Err(e) if e == room::ROOM_GONE => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

/// Asked to revoke an old link the old room no longer holds.
const OLD_LINK_GONE: &str = "That link no longer lets anyone in.";

/// Asked for the old links of a project whose room never moved.
const NOT_MOVED: &str = "This project's sharing didn't move from another server.";

/// How many secret links and single-use invites Revoke all links closed.
#[derive(Debug, Default, PartialEq, Serialize)]
pub struct RevokedAll {
    pub links: usize,
    pub invites: usize,
}

/// A secret link of the room a project moved from. Never the link itself.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct OldLink {
    pub id: String,
    pub role: room::RoomRole,
    pub created: Option<u64>,
}

/// The reusable links among what the old room's relay still holds, oldest first: a single-use
/// invite there was sent before the move and is the person's own.
fn old_links_in(list: room::InviteList) -> Vec<OldLink> {
    let mut links: Vec<OldLink> = (list.invites.into_iter())
        .filter(|i| i.reusable)
        .map(|i| OldLink {
            id: i.id,
            role: i.role,
            created: i.created,
        })
        .collect();
    links.sort_by_key(|l| l.created);
    links
}

/// Sharing found no signed-in person (a saved session that stopped working reads as none).
pub const SIGN_IN_FIRST: &str = "Sign up or log in first to share this project.";

/// The organization the signed-in person picked at sign-in, if any; sharing makes them one otherwise.
fn signed_in_org() -> Result<Option<String>, String> {
    org_of(crate::auth::person().map_err(|e| e.to_string())?)
}

fn org_of(p: Option<crate::auth::Person>) -> Result<Option<String>, String> {
    match p {
        None => Err(SIGN_IN_FIRST.into()),
        Some(p) => Ok(p.org.filter(|o| !o.is_empty())),
    }
}

impl crate::stop::Halt for Rooms {
    /// Each room's connection ends within a tick; rooms, keys and members are kept, and guests
    /// see the host away.
    fn halt(&self) {
        let all = self.live.lock().unwrap();
        self.halted.store(true, Ordering::SeqCst);
        for l in all.values() {
            l.stop.store(true, Ordering::Relaxed);
        }
    }

    /// Waits for the halted connections to end, so two never run for one room.
    fn settle(&self) {
        crate::stop::wait_ended(&self.loops, crate::stop::SETTLE_LIMIT);
    }

    /// Connect the saved rooms again, as at launch.
    fn resume(&self) {
        self.halted.store(false, Ordering::SeqCst);
        self.connect_saved();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::relay::{json_reply, read_whole};
    use crate::room::RoomRole;
    use crate::store::{KitchenRef, Project};
    use std::net::TcpListener;

    fn person(org: Option<&str>) -> crate::auth::Person {
        crate::auth::Person {
            user_id: "user_1".into(),
            name: "Ada".into(),
            email: "ada@example.com".into(),
            email_verified: false,
            photo: None,
            org: org.map(String::from),
            org_name: None,
            username: None,
        }
    }

    #[test]
    fn sharing_needs_a_sign_in_but_not_an_organization() {
        assert_eq!(
            org_of(Some(person(Some("org_1")))).unwrap().as_deref(),
            Some("org_1")
        );
        for org in [None, Some("")] {
            assert_eq!(org_of(Some(person(org))).unwrap(), None);
        }
        assert_eq!(org_of(None).unwrap_err(), SIGN_IN_FIRST);
    }

    fn project(id: &str) -> Project {
        Project {
            id: id.into(),
            name: id.into(),
            folder: "/f".into(),
            kitchen: KitchenRef {
                host: "local".into(),
                name: "k".into(),
            },
            chief: String::new(),
            subtitle: String::new(),
            remote_agent: None,
            improving: false,
        }
    }

    fn rooms(dir: &Path) -> Rooms {
        let bridge = Arc::new(KitchenBridge::open_unresolved(crate::store::Store::new(
            dir.to_path_buf(),
        )));
        let mut r = Rooms::new(dir.to_path_buf(), bridge, Arc::new(Threads::new(dir)));
        r.relay = NOWHERE.into();
        r
    }

    /// A relay address nothing listens on: every call fails at once.
    const NOWHERE: &str = "http://127.0.0.1:9";

    const ROOM: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn shared_item_link_resolves_to_an_existing_local_project_with_a_trusted_room() {
        let d = tempfile::tempdir().unwrap();
        let r = rooms(d.path());
        r.halted.store(true, Ordering::SeqCst);
        r.bridge
            .store()
            .save_projects(&[project("local-project"), project("other")])
            .unwrap();
        let host = HostRoom::new(
            d.path(),
            room::new_room("local-project", NOWHERE, ROOM, "org_1", 0),
        )
        .unwrap();
        HostRoom::new(
            d.path(),
            room::new_room("other", "https://other.example", "untrusted", "org_1", 0),
        )
        .unwrap();
        HostRoom::new(
            d.path(),
            room::new_room("gone", NOWHERE, "deleted-project", "org_1", 0),
        )
        .unwrap();

        assert_eq!(
            r.project_for_shared_item(ROOM).as_deref(),
            Some("local-project")
        );
        assert_eq!(r.project_for_shared_item("local-project"), None);
        assert_eq!(r.project_for_shared_item("untrusted"), None);
        assert_eq!(r.project_for_shared_item("deleted-project"), None);
        r.start(host);
        let (live, _, _) = r.live("local-project").unwrap();
        live.lock().unwrap().cut_off();
        assert_eq!(r.project_for_shared_item(ROOM), None);
    }

    #[test]
    fn a_moved_projects_old_links_are_its_reusable_ones_oldest_first() {
        let list: room::InviteList = serde_json::from_value(serde_json::json!({"invites": [
            {"id": "l2", "role": "collaborator", "created": 20, "reusable": true},
            {"id": "e1", "role": "viewer", "created": 5, "reusable": false, "expires": 99},
            {"id": "l1", "role": "viewer", "created": 10, "reusable": true, "joined": 3},
        ]}))
        .unwrap();
        let ids: Vec<_> = old_links_in(list)
            .into_iter()
            .map(|l| (l.id, l.role))
            .collect();
        assert_eq!(
            ids,
            [
                ("l1".to_string(), room::RoomRole::Viewer),
                ("l2".to_string(), room::RoomRole::Collaborator)
            ]
        );
    }

    /// An old room on a relay: the invites it holds, and what was dropped.
    struct FakeOld {
        invites: Result<serde_json::Value, String>,
        dropped: std::cell::RefCell<Vec<String>>,
    }

    impl OldRoom for FakeOld {
        fn invites(&self) -> Result<room::InviteList, String> {
            self.invites
                .clone()
                .map(|v| serde_json::from_value(serde_json::json!({ "invites": v })).unwrap())
        }
        fn drop_invite(&self, id: &str) -> Result<bool, String> {
            self.dropped.borrow_mut().push(id.into());
            Ok(false)
        }
    }

    #[test]
    fn revoking_an_old_link_drops_it_there_and_logs_it_and_refuses_one_it_no_longer_holds() {
        let d = tempfile::tempdir().unwrap();
        let r = rooms(d.path());
        let old = FakeOld {
            invites: Ok(serde_json::json!([{"id": "l1", "role": "viewer", "reusable": true}])),
            dropped: Default::default(),
        };
        assert_eq!(r.revoke_old_in("p", "l9", &old).unwrap_err(), OLD_LINK_GONE);
        assert!(old.dropped.borrow().is_empty());
        r.revoke_old_in("p", "l1", &old).unwrap();
        assert_eq!(*old.dropped.borrow(), ["l1"]);
        let log = std::fs::read_to_string(d.path().join(LINK_LOG)).unwrap();
        let line: serde_json::Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
        assert_eq!(
            (
                line["action"].as_str(),
                line["link"].as_str(),
                line["role"].as_str()
            ),
            (Some("revoke-old"), Some("l1"), Some("viewer"))
        );
        assert!(line["undo"].as_str().is_some_and(|u| !u.is_empty()));
    }

    #[test]
    fn an_old_room_the_relay_no_longer_has_has_no_links_left() {
        let gone = FakeOld {
            invites: Err(room::ROOM_GONE.into()),
            dropped: Default::default(),
        };
        assert_eq!(old_links_from(&gone).unwrap(), Vec::<OldLink>::new());
        let down = FakeOld {
            invites: Err("timed out".into()),
            dropped: Default::default(),
        };
        assert_eq!(old_links_from(&down).unwrap_err(), "timed out");
    }

    #[test]
    fn a_project_that_never_moved_has_no_old_room_to_read() {
        let d = tempfile::tempdir().unwrap();
        let r = rooms(d.path());
        HostRoom::new(d.path(), room::new_room("p", NOWHERE, ROOM, "org_1", 0)).unwrap();
        assert_eq!(r.old_links("p").unwrap_err(), NOT_MOVED);
        assert_eq!(r.revoke_old_link("p", "l1").unwrap_err(), NOT_MOVED);
        assert!(r.moved_from("p").is_none());
    }

    #[test]
    fn a_saved_rooms_members_are_read_before_it_connects() {
        let d = tempfile::tempdir().unwrap();
        let r = rooms(d.path());
        assert!(r.members("p").is_empty());
        let mut room = room::new_room("p", NOWHERE, ROOM, "org_1", 0);
        room.members.push(Member {
            id: "m1".into(),
            name: "Sam".into(),
            admitted: true,
            ..Default::default()
        });
        HostRoom::new(d.path(), room).unwrap();
        assert!(r.view("p").is_none());
        let names: Vec<_> = r.members("p").into_iter().map(|m| m.name).collect();
        assert_eq!(names, ["Sam"]);
    }

    /// A live room, never connected, whose admitted guest m1 needs the host's Approve, and the id
    /// of the project's channel "ideas".
    fn room_with_ideas(d: &Path) -> (Rooms, Arc<Mutex<HostRoom>>, String) {
        let r = rooms(d);
        r.halted.store(true, Ordering::SeqCst);
        let mut h = room::tests::host_room(d);
        h.room.auto_approve = false;
        h.room.members = room::tests::sam().0;
        r.start(h);
        let (live, _, _) = r.live("P").unwrap();
        let (ideas, _) = crate::channels::add(d, "P", "ideas", None, None, "Ada").unwrap();
        (r, live, ideas.id)
    }

    /// Guest m1 sends message `id` in `channel`: what they are told.
    fn guest_says(live: &Mutex<HostRoom>, seq: u64, id: &str, channel: &str) -> Vec<room::Ack> {
        use room::tests::{acks, sam, send, FakeSous};
        let mut h = live.lock().unwrap();
        let said = serde_json::json!({"text": "my idea", "channel": channel});
        let frame = send(&h, seq, "m1", id, said);
        let out = h.on_frame(frame, &FakeSous::default(), &sam());
        acks(&h, &out)
    }

    #[test]
    fn a_channel_stays_while_a_guests_message_in_it_waits_for_approve() {
        let d = tempfile::tempdir().unwrap();
        let (r, live, ideas) = room_with_ideas(d.path());
        let sous = room::tests::FakeSous::default();
        let held = room::Ack::Held { error: None };
        let told = guest_says(&live, 1, "c1", &ideas);
        assert_eq!(told, std::slice::from_ref(&held));
        let why = r.remove_channel("P", None, &ideas, "Ada").unwrap_err();
        assert!(why.to_string().contains("waiting in your Inbox"), "{why}");
        // Denied, nothing waits in it any more.
        live.lock().unwrap().discard("m1", "c1", &sous).1.unwrap();
        r.remove_channel("P", None, &ideas, "Ada").unwrap();

        // Approved, it is in the channel, which stays for good.
        let (plans, _) = crate::channels::add(d.path(), "P", "plans", None, None, "Ada").unwrap();
        assert_eq!(guest_says(&live, 2, "c2", &plans.id), [held]);
        r.remove_channel("P", None, &plans.id, "Ada").unwrap_err();
        live.lock().unwrap().approve("m1", "c2", &sous).1.unwrap();
        let why = r.remove_channel("P", None, &plans.id, "Ada").unwrap_err();
        assert!(why.to_string().contains("Messages were sent in"), "{why}");
    }

    #[test]
    fn a_message_waiting_elsewhere_keeps_no_other_channel() {
        let d = tempfile::tempdir().unwrap();
        let (r, live, ideas) = room_with_ideas(d.path());
        guest_says(&live, 1, "c1", crate::channels::GENERAL);
        r.remove_channel("P", None, &ideas, "Ada").unwrap();
        assert_eq!(live.lock().unwrap().room.held.len(), 1);
        // A project that isn't shared has nothing waiting.
        let (own, _) = crate::channels::add(d.path(), "Q", "own", None, None, "Ada").unwrap();
        r.remove_channel("Q", None, &own.id, "Ada").unwrap();
    }

    #[test]
    fn a_channel_stays_for_a_waiting_message_while_its_room_isnt_running() {
        let d = tempfile::tempdir().unwrap();
        let (_, live, ideas) = room_with_ideas(d.path());
        guest_says(&live, 1, "c1", &ideas);
        // As after a restart, before the saved rooms are connected.
        let again = rooms(d.path());
        assert!(again.view("P").is_none());
        let why = again.remove_channel("P", None, &ideas, "Ada").unwrap_err();
        assert_eq!(
            why.to_string(),
            "A message someone sent in ideas is waiting for you, so it stays for now. Sharing \
             isn't connected, so the message isn't in your Inbox: it shows there once sharing \
             connects."
        );
        // Nor is it removed when what waits can't be read.
        std::fs::write(d.path().join("rooms").join("P.json"), "{").unwrap();
        let why = again.remove_channel("P", None, &ideas, "Ada").unwrap_err();
        assert!(why.to_string().contains("Nothing was removed"), "{why}");
        assert!(crate::channels::has(d.path(), "P", &ideas).unwrap());
    }

    #[test]
    fn a_message_that_comes_to_wait_as_its_channel_is_removed_keeps_it() {
        let d = tempfile::tempdir().unwrap();
        let (r, live, ideas) = room_with_ideas(d.path());
        std::thread::scope(|s| {
            // The room is taking a message in when Remove is pressed.
            let mut h = live.lock().unwrap();
            let removal = s.spawn(|| r.remove_channel("P", None, &ideas, "Ada"));
            std::thread::sleep(std::time::Duration::from_millis(200));
            let frame = room::tests::send(
                &h,
                1,
                "m1",
                "c1",
                serde_json::json!({"text": "my idea", "channel": ideas}),
            );
            let out = h.on_frame(
                frame,
                &room::tests::FakeSous::default(),
                &room::tests::sam(),
            );
            let told = room::tests::acks(&h, &out);
            assert_eq!(told, [room::Ack::Held { error: None }]);
            drop(h);
            removal.join().unwrap().unwrap_err();
        });
    }

    #[test]
    fn nothing_comes_to_wait_in_a_channel_until_it_is_gone() {
        let d = tempfile::tempdir().unwrap();
        let (r, live, ideas) = room_with_ideas(d.path());
        std::thread::scope(|s| {
            let changing = crate::channels::hold_changes();
            let removal = s.spawn(|| r.remove_channel("P", None, &ideas, "Ada"));
            // The removal has the room, and waits to take the channel out.
            let until = std::time::Instant::now() + std::time::Duration::from_secs(20);
            while live.try_lock().is_ok() && std::time::Instant::now() < until {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            for _ in 0..40 {
                std::thread::sleep(std::time::Duration::from_millis(5));
                assert!(live.try_lock().is_err(), "the room was let go too soon");
            }
            drop(changing);
            removal.join().unwrap().unwrap();
        });
        assert!(live.try_lock().is_ok());
    }

    #[test]
    fn a_message_that_arrives_after_its_channel_was_removed_is_refused_not_held() {
        let d = tempfile::tempdir().unwrap();
        let (r, live, ideas) = room_with_ideas(d.path());
        r.remove_channel("P", None, &ideas, "Ada").unwrap();
        let error = room::CHANNEL_GONE.to_string();
        assert_eq!(
            guest_says(&live, 1, "c1", &ideas),
            [room::Ack::Refused { error }]
        );
        assert!(live.lock().unwrap().room.held.is_empty());
    }

    #[test]
    fn a_saved_item_room_stays_dormant_until_the_host_shares_the_project() {
        let d = tempfile::tempdir().unwrap();
        let r = rooms(d.path());
        r.bridge.store().save_projects(&[project("p")]).unwrap();
        let mut room = room::new_room("p", NOWHERE, ROOM, "org_1", 0);
        room.item_shares_only = true;
        HostRoom::new(d.path(), room).unwrap();

        r.connect_saved();
        let (room, _) = r.item_share_room("p", false, &|| false).unwrap().unwrap();
        assert_eq!(room.room, ROOM);
        assert!(room.item_shares_only);
        assert!(
            r.view("p").is_none(),
            "opening an item link does not share the project"
        );

        r.threads
            .record(
                "p",
                &crate::chat::Event::Bot {
                    id: "m1".into(),
                    at: 1,
                    alias: "fixture".into(),
                    role: "me".into(),
                    from: "Host".into(),
                    text: "A message before project sharing".into(),
                    author: Default::default(),
                },
            )
            .unwrap();
        r.halted.store(true, Ordering::SeqCst);
        let told = || crate::node_server::told(d.path());
        let before = told();
        r.create("p").unwrap();
        assert_eq!(told(), before + 1, "the node is told to follow the project");
        let promoted = HostRoom::load(d.path(), "p").unwrap().unwrap();
        assert_eq!(
            promoted.room.room, ROOM,
            "the existing item link retains its room"
        );
        assert!(!promoted.room.item_shares_only);
        assert_eq!(promoted.shown(), 1, "pre-share chat stays on the host");
    }

    /// Leaves project `p`'s saved room with Sam's Send to agents waiting for the window, or none.
    fn save_room_asking(dir: &Path, waiting: bool) {
        let mut room = room::new_room("p", NOWHERE, ROOM, "org_1", 0);
        room.members.push(Member {
            id: "m1".into(),
            name: "Sam".into(),
            admitted: true,
            ..Default::default()
        });
        HostRoom::new(dir, room).unwrap();
        if waiting {
            let file = room::path(dir, "p");
            let mut saved: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
            saved["asking"] = serde_json::json!([
                {"member": "m1", "id": "a1", "text": "", "canvas": {"bead": "b-1", "canvas": "c1"}}
            ]);
            std::fs::write(&file, saved.to_string()).unwrap();
        }
    }

    #[test]
    fn a_canvas_send_still_waiting_at_launch_wakes_the_window_and_is_offered_without_a_resend() {
        for waiting in [true, false] {
            let d = tempfile::tempdir().unwrap();
            let r = Arc::new(rooms(d.path()));
            r.bridge.store().save_projects(&[project("p")]).unwrap();
            save_room_asking(d.path(), waiting);
            let (tell, woken) = mpsc::channel();
            let at = Arc::downgrade(&r);
            r.start_saved(
                Arc::new(|_| {}),
                Arc::new(move |p| {
                    // The window comes for it at once, so the room has to be there by now.
                    let r = at.upgrade().unwrap();
                    let there = r.live.try_lock().is_ok_and(|l| l.contains_key(p));
                    tell.send((p.to_string(), there)).unwrap();
                }),
            );
            let woke: Vec<_> = woken.try_iter().collect();
            let offered = r.with("p", |h, _, _| (Ok(h.take_canvas()), Vec::new()));
            let offered: Vec<_> = offered.unwrap().asks.into_iter().map(|a| a.id).collect();
            crate::stop::Halt::halt(&*r);
            if waiting {
                assert_eq!(woke, [("p".to_string(), true)]);
                assert_eq!(offered, ["a1"]);
            } else {
                assert!(woke.is_empty() && offered.is_empty());
            }
        }
    }

    #[test]
    fn a_canvas_send_waiting_while_everything_is_stopped_wakes_the_window_at_resume() {
        let d = tempfile::tempdir().unwrap();
        let r = rooms(d.path());
        r.bridge.store().save_projects(&[project("p")]).unwrap();
        save_room_asking(d.path(), true);
        crate::stop::Halt::halt(&r);
        let (tell, woken) = mpsc::channel();
        r.start_saved(
            Arc::new(|_| {}),
            Arc::new(move |p| drop(tell.send(p.to_string()))),
        );
        // Taken now, it would be refused: nothing may be sent to agents.
        assert_eq!(woken.try_iter().count(), 0);
        crate::stop::Halt::resume(&r);
        assert_eq!(woken.try_iter().collect::<Vec<_>>(), ["p"]);
        let offered = || {
            let taken = r.with("p", |h, _, _| (Ok(h.take_canvas()), Vec::new()));
            taken.unwrap().asks.len()
        };
        assert_eq!((offered(), offered()), (1, 0));
        // Stopped before the window could send it: the next Resume offers it again at once.
        crate::stop::Halt::halt(&r);
        crate::stop::Halt::resume(&r);
        assert_eq!(woken.try_iter().count(), 1);
        assert_eq!(offered(), 1);
        crate::stop::Halt::halt(&r);
    }

    #[test]
    fn item_links_of_a_project_shared_on_staging_name_this_apps_relay() {
        use crate::item_shares::{Kind, Shares, Snapshot, Target, Visibility};
        use std::io::Write;
        const ITEM_ROOM: &str = "fedcba9876543210fedcba9876543210";

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (seen, requests) = mpsc::channel();
        std::thread::spawn(move || {
            for socket in listener.incoming() {
                let mut socket = socket.unwrap();
                let request = read_whole(&mut socket);
                let line = request.lines().next().unwrap_or_default().to_string();
                let reply = if line.starts_with("POST /api/rooms ") {
                    json_reply(
                        "200 OK",
                        &format!(
                            r#"{{"room":"{ITEM_ROOM}","org":"org_1","guest_scope":"project"}}"#
                        ),
                    )
                } else if line.starts_with(&format!("POST /api/rooms/{ITEM_ROOM}/shares/")) {
                    json_reply("201 Created", "")
                } else {
                    json_reply("204 No Content", "")
                };
                let _ = socket.write_all(reply.as_bytes());
                if seen.send(line).is_err() {
                    return;
                }
            }
        });

        let d = tempfile::tempdir().unwrap();
        let mut r = rooms(d.path());
        r.relay = base.clone();
        r.token = Arc::new(|_| Ok("host-token".into()));
        r.bridge.store().save_projects(&[project("p")]).unwrap();
        HostRoom::new(
            d.path(),
            room::new_room("p", relay::STAGING_RELAY, ROOM, "org_1", 0),
        )
        .unwrap();

        assert!(
            r.item_share_room("p", false, &|| true).unwrap().is_none(),
            "looking for a link makes no room"
        );
        assert!(
            r.item_links_apart("p").unwrap(),
            "a staging project's links will go to a room only its owner is in"
        );
        let (earlier, _) = r.earlier_item_share_room("p").unwrap();
        assert_eq!(
            earlier.room, ROOM,
            "links made on staging before stay revocable and refreshed"
        );
        let (room, api) = r
            .item_share_room_with("p", true, &|| true, || Ok(Some("org_1".into())))
            .unwrap()
            .unwrap();
        assert_eq!(
            (room.relay.as_str(), room.room.as_str()),
            (base.as_str(), ITEM_ROOM)
        );
        assert!(room.item_shares_only);
        assert_eq!(
            requests
                .recv_timeout(std::time::Duration::from_secs(4))
                .unwrap(),
            "POST /api/rooms HTTP/1.1"
        );

        let target = Target {
            kind: Kind::Message,
            id: "m1".into(),
        };
        let snapshot = Snapshot {
            kind: Kind::Message,
            id: "m1".into(),
            title: "A message".into(),
            text: "Only this message".into(),
            who: Vec::new(),
            preview: None,
            host: None,
            names: Vec::new(),
            more: Default::default(),
        };
        let link = Shares::new(d.path().into())
            .create(
                "p",
                &target,
                &snapshot,
                Visibility::Anyone,
                false,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        assert!(
            link.url.starts_with(&format!("{base}/s/{ITEM_ROOM}/")),
            "the link names this app's relay"
        );

        let project_room = HostRoom::load(d.path(), "p").unwrap().unwrap().room;
        assert_eq!(
            (project_room.relay.as_str(), project_room.room.as_str()),
            (relay::STAGING_RELAY, ROOM),
            "the shared project keeps its room"
        );
        let (again, _) = r.item_share_room("p", false, &|| true).unwrap().unwrap();
        assert_eq!(again.room, ITEM_ROOM, "later reads find the same item room");
        let (earlier, _) = r.earlier_item_share_room("p").unwrap();
        assert_eq!(earlier.room, ROOM);
        assert_eq!(r.project_for_shared_item(ITEM_ROOM).as_deref(), Some("p"));
        HostRoom::new(d.path(), room::new_room("q", &base, ROOM, "org_1", 0)).unwrap();
        assert!(
            r.earlier_item_share_room("q").is_none(),
            "a room on this app's relay has no earlier links elsewhere"
        );
        assert!(r.item_links_apart("p").unwrap(), "and once it exists");
        assert!(
            !r.item_links_apart("q").unwrap(),
            "a project shared on this app's relay keeps its links with its members"
        );
        assert!(
            !r.item_links_apart("never-shared").unwrap(),
            "an unshared project's links go to its own new room"
        );

        r.forget(ITEM_ROOM);
        assert!(load_item_room(d.path(), "p").unwrap().is_none());
        assert!(HostRoom::load(d.path(), "p").unwrap().is_some());
    }

    /// A relay stand-in answering by request line with `route`; yields each request line it got.
    fn relay_routes(
        route: impl Fn(&str) -> String + Send + 'static,
    ) -> (String, mpsc::Receiver<String>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for tcp in l.incoming() {
                let Ok(mut tcp) = tcp else { return };
                let line = read_whole(&mut tcp)
                    .lines()
                    .next()
                    .unwrap_or_default()
                    .to_string();
                let reply = route(&line);
                // Before the reply, so a caller that has its answer finds the line already here.
                if tx.send(line).is_err() {
                    return;
                }
                let _ = std::io::Write::write_all(&mut tcp, reply.as_bytes());
            }
        });
        (base, rx)
    }

    type Kept = Arc<Mutex<Vec<&'static str>>>;
    /// A Yoke server stand-in holding the host's project rooms: it lists them and deletes one
    /// (`no_room` once it is gone), and answers 503 to everything while `down`.
    fn server(rooms: &[&'static str], down: &Arc<AtomicBool>) -> (String, Kept) {
        let held: Kept = Arc::new(Mutex::new(rooms.to_vec()));
        let (rooms, down) = (Arc::clone(&held), Arc::clone(down));
        let (base, seen) = relay_routes(move |line| {
            if down.load(Ordering::SeqCst) {
                return json_reply("503 Service Unavailable", "{}");
            }
            let mut rooms = rooms.lock().unwrap();
            match line.split(' ').take(2).collect::<Vec<_>>()[..] {
                ["GET", "/api/rooms"] => {
                    let listed: Vec<String> = (rooms.iter().enumerate())
                        .map(|(i, r)| {
                            format!(
                                r#"{{"room":"{r}","org":"org_1","kind":"project","created":{i}}}"#
                            )
                        })
                        .collect();
                    let body = format!(r#"{{"rooms":[{}],"quota":50}}"#, listed.join(","));
                    json_reply("200 OK", &body)
                }
                ["DELETE", p] => {
                    let at = p.strip_prefix("/api/rooms/");
                    match at.and_then(|id| rooms.iter().position(|r| *r == id)) {
                        Some(at) => {
                            rooms.remove(at);
                            json_reply("200 OK", "{}")
                        }
                        None => json_reply("404 Not Found", r#"{"error":"no_room"}"#),
                    }
                }
                _ => json_reply("404 Not Found", r#"{"error":"unexpected"}"#),
            }
        });
        // The stand-in answers only while someone takes its request lines.
        std::thread::spawn(move || seen.into_iter().for_each(drop));
        (base, held)
    }

    const TEST_ROOM: &str = "33333333333333333333333333333333";
    const OLD_ROOM: &str = "22222222222222222222222222222222";

    /// Rooms whose own server is `own` and whose other Yoke server is `test`, signed in.
    fn on_servers(dir: &Path, own: &str, test: &str) -> Rooms {
        let mut r = rooms(dir);
        r.relay = own.into();
        r.servers = vec![test.into()];
        r.token = Arc::new(|_| Ok("fake-clerk-token".into()));
        r.bridge
            .store()
            .save_projects(&[project("Here"), project("Test"), project("Moved")])
            .unwrap();
        r
    }

    fn ended(rooms: &[&str], still_shared: bool) -> Ended {
        Ended {
            rooms: rooms.iter().map(|r| r.to_string()).collect(),
            still_shared,
        }
    }

    fn listed(r: &Rooms) -> Vec<(String, String, Option<String>)> {
        let v = r.owned();
        (v.rooms.into_iter())
            .map(|o| (o.room, o.relay, o.name))
            .collect()
    }

    #[test]
    fn settings_says_which_account_every_server_was_asked_with() {
        let d = tempfile::tempdir().unwrap();
        let down: Arc<AtomicBool> = Arc::default();
        let (own, _) = server(&[ROOM], &Arc::default());
        let (test, _) = server(&[TEST_ROOM], &down);
        let mut r = on_servers(d.path(), &own, &test);
        HostRoom::new(
            d.path(),
            room::new_room("Test", &test, TEST_ROOM, "org_1", 0),
        )
        .unwrap();
        let user = |name: &'static str| crate::site_deploy::tests::token_for(name, 1);
        r.token = Arc::new(move |_| Ok(user("user_1")));
        let v = r.owned();
        assert_eq!((v.asked.len(), v.rooms.len()), (2, 2));
        assert_eq!(v.account.as_deref(), Some("user_1"));
        // The account is named also when a server can't be read.
        down.store(true, Ordering::SeqCst);
        let v = r.owned();
        assert_eq!(v.unlisted.len(), 1);
        assert_eq!(v.account.as_deref(), Some("user_1"));
        down.store(false, Ordering::SeqCst);

        // Another account signs in between the two servers: its sign-in isn't used.
        let at = own.clone();
        r.token = Arc::new(move |s| Ok(user(if s == at { "user_1" } else { "user_2" })));
        let v = r.owned();
        assert_eq!(v.account.as_deref(), Some("user_1"));
        assert_eq!((v.rooms.len(), v.unlisted.len()), (1, 1));
        assert_eq!((&v.rooms[0].relay, &v.unlisted[0].relay), (&own, &test));

        // A server the sign-in isn't for is named, and the other's is still used.
        let at = own.clone();
        r.token = Arc::new(move |s| match s == at {
            true => Err(crate::auth::AuthError::NotCovered(s.into()).to_string()),
            false => Ok(user("user_1")),
        });
        let v = r.owned();
        assert_eq!(v.account.as_deref(), Some("user_1"));
        assert_eq!((v.rooms.len(), v.unlisted.len()), (1, 1));
        assert!(v.unlisted[0].message.contains(&own), "{:?}", v.unlisted[0]);

        r.token = Arc::new(|_| Err("signed out; sign in again".into()));
        let v = r.owned();
        assert_eq!((v.account, v.unlisted.len()), (None, 2));
    }

    #[test]
    fn settings_lists_projects_shared_on_each_yoke_server_and_names_one_it_cant_read() {
        let d = tempfile::tempdir().unwrap();
        let (own_down, test_down) = (Arc::default(), Arc::default());
        let (own, _) = server(&[ROOM], &own_down);
        let (test, _) = server(&[TEST_ROOM], &test_down);
        let r = on_servers(d.path(), &own, &test);
        HostRoom::new(d.path(), room::new_room("Here", &own, ROOM, "org_1", 0)).unwrap();
        assert_eq!(
            listed(&r),
            [(ROOM.to_string(), own.clone(), Some("Here".to_string()))],
            "no project here is on the test server, so it isn't asked"
        );

        HostRoom::new(
            d.path(),
            room::new_room("Test", &test, TEST_ROOM, "org_1", 0),
        )
        .unwrap();
        let (unknown, l) = old_relay();
        HostRoom::new(
            d.path(),
            room::new_room("Moved", &unknown, OLD_ROOM, "org_1", 0),
        )
        .unwrap();
        let both = r.owned();
        assert_eq!(both.quota, Some(50));
        assert!(both.unlisted.is_empty());
        assert_eq!(both.asked, [own.clone(), test.clone()]);
        assert_eq!(
            listed(&r),
            [
                (ROOM.to_string(), own.clone(), Some("Here".to_string())),
                (
                    TEST_ROOM.to_string(),
                    test.clone(),
                    Some("Test".to_string())
                ),
            ]
        );
        assert!(
            untouched(&l),
            "a server Yoke doesn't know is never sent the sign-in"
        );

        test_down.store(true, Ordering::SeqCst);
        let v = r.owned();
        assert_eq!(v.rooms.len(), 1);
        assert_eq!(v.rooms[0].room, ROOM);
        assert_eq!(v.unlisted.len(), 1);
        assert_eq!(v.unlisted[0].relay, test);
        assert_eq!(v.unlisted[0].server, "another of Yoke's servers");
        assert_eq!(v.unlisted[0].kind, RoomErrorKind::Passing);

        test_down.store(false, Ordering::SeqCst);
        own_down.store(true, Ordering::SeqCst);
        let v = r.owned();
        assert_eq!(v.rooms.len(), 1);
        assert_eq!(v.rooms[0].room, TEST_ROOM);
        assert_eq!(v.quota, None);
        assert_eq!(v.unlisted[0].relay, own);
        assert_eq!(v.unlisted[0].server, "Yoke's server");

        test_down.store(true, Ordering::SeqCst);
        let v = r.owned();
        assert_eq!((v.rooms.len(), v.unlisted.len(), v.asked.len()), (0, 2, 2));
    }

    #[test]
    fn a_project_kept_on_the_server_is_listed_as_one_and_a_refused_stop_says_so() {
        let d = tempfile::tempdir().unwrap();
        let (own, seen) = relay_routes(|line| {
            if line.starts_with("GET /api/rooms ") {
                let body = format!(
                    r#"{{"rooms":[{{"room":"{ROOM}","org":"o","kind":"project","created":1,"on_server":true,"name":"Launch plan"}},{{"room":"{TEST_ROOM}","org":"o","kind":"project","created":2}}],"quota":50}}"#
                );
                return json_reply("200 OK", &body);
            }
            json_reply("409 Conflict", r#"{"error":"tasks_on_server"}"#)
        });
        std::thread::spawn(move || seen.into_iter().for_each(drop));
        let r = on_servers(d.path(), &own, NOWHERE);
        let rooms = r.owned().rooms;
        let shown: Vec<_> = (rooms.iter())
            .map(|o| (o.name.as_deref(), o.on_server))
            .collect();
        assert_eq!(shown, [(Some("Launch plan"), true), (None, false)]);
        let refused = r.delete(ROOM, &own).unwrap_err();
        assert_eq!(refused, RoomError::refused(relay::KEPT_ON_SERVER));
    }

    #[test]
    fn the_room_a_server_kept_project_moved_from_can_still_be_ended() {
        let d = tempfile::tempdir().unwrap();
        let (own, seen) = relay_routes(|line| {
            if line.starts_with("GET /api/rooms ") {
                let body = format!(
                    r#"{{"rooms":[{{"room":"{ROOM}","org":"o","kind":"project","created":9,"on_server":true}}],"quota":50}}"#
                );
                return json_reply("200 OK", &body);
            }
            json_reply("409 Conflict", r#"{"error":"tasks_on_server"}"#)
        });
        std::thread::spawn(move || seen.into_iter().for_each(drop));
        let (test, test_held) = server(&[OLD_ROOM], &Arc::default());
        let r = on_servers(d.path(), &own, &test);
        let old = room::new_room("Moved", &test, OLD_ROOM, "org_1", 0);
        HostRoom::new(d.path(), old.moved_to(&own, ROOM, "org_1", "host", 0)).unwrap();

        let name = Some("Moved".to_string());
        assert_eq!(
            listed(&r),
            [
                (OLD_ROOM.to_string(), test.clone(), name.clone()),
                (ROOM.to_string(), own.clone(), name),
            ]
        );
        let old: Vec<bool> = (r.owned().rooms.iter()).map(|o| o.old_room).collect();
        assert_eq!(old, [true, false], "ending the old one leaves it shared");
        assert_eq!(r.delete(OLD_ROOM, &test).unwrap(), ended(&[OLD_ROOM], true));
        assert!(test_held.lock().unwrap().is_empty());
        assert!(
            room::path(d.path(), "Moved").exists(),
            "still shared from the server"
        );
        assert_eq!(listed(&r).len(), 1);
    }

    #[test]
    fn stop_sharing_a_server_kept_project_says_its_old_room_ended() {
        let d = tempfile::tempdir().unwrap();
        let (own, seen) = relay_routes(|line| {
            if line.starts_with("GET /api/rooms ") {
                let body = format!(
                    r#"{{"rooms":[{{"room":"{ROOM}","org":"o","kind":"project","created":9,"on_server":true}}],"quota":50}}"#
                );
                return json_reply("200 OK", &body);
            }
            json_reply("409 Conflict", r#"{"error":"tasks_on_server"}"#)
        });
        std::thread::spawn(move || seen.into_iter().for_each(drop));
        let (test, test_held) = server(&[OLD_ROOM], &Arc::default());
        let r = on_servers(d.path(), &own, &test);
        let old = room::new_room("Moved", &test, OLD_ROOM, "org_1", 0);
        HostRoom::new(d.path(), old.moved_to(&own, ROOM, "org_1", "host", 0)).unwrap();

        // The new room was listed before the server kept the project, so it still had the button.
        assert_eq!(r.delete(ROOM, &own).unwrap(), ended(&[OLD_ROOM], true));
        assert!(test_held.lock().unwrap().is_empty());
        assert!(room::path(d.path(), "Moved").exists());
    }

    #[test]
    fn stop_sharing_a_project_on_the_test_server_deletes_it_there() {
        let d = tempfile::tempdir().unwrap();
        let up = Arc::default();
        let (own, own_held) = server(&[ROOM], &up);
        let (test, test_held) = server(&[TEST_ROOM], &up);
        let r = on_servers(d.path(), &own, &test);
        HostRoom::new(
            d.path(),
            room::new_room("Test", &test, TEST_ROOM, "org_1", 0),
        )
        .unwrap();

        assert_eq!(
            r.delete(TEST_ROOM, &own).unwrap_err(),
            RoomError::refused("That project is no longer shared on that server.")
        );
        let (unknown, l) = old_relay();
        assert!(r.delete(TEST_ROOM, &unknown).is_err());
        assert!(untouched(&l));
        assert_eq!(
            *test_held.lock().unwrap(),
            [TEST_ROOM],
            "nothing deleted yet"
        );
        assert!(room::path(d.path(), "Test").exists());

        assert_eq!(
            r.delete(TEST_ROOM, &test).unwrap(),
            ended(&[TEST_ROOM], false)
        );
        assert!(test_held.lock().unwrap().is_empty());
        assert_eq!(
            *own_held.lock().unwrap(),
            [ROOM],
            "the other server's room stays"
        );
        assert!(!room::path(d.path(), "Test").exists(), "forgotten here");
    }

    /// A Keychain item every clone shares.
    #[derive(Clone, Default)]
    struct Kc(Arc<Mutex<Option<Vec<u8>>>>);
    impl crate::device::Vault for Kc {
        fn get(&self) -> Result<Option<Vec<u8>>, String> {
            Ok(self.0.lock().unwrap().clone())
        }
        fn set(&self, b: &[u8]) -> Result<(), String> {
            *self.0.lock().unwrap() = Some(b.to_vec());
            Ok(())
        }
    }
    impl Kc {
        fn numbers(&self) -> crate::device::numbers::RoomNumbers<Kc> {
            crate::device::numbers::RoomNumbers::new(self.clone())
        }
        fn kept(&self) -> Vec<String> {
            self.numbers().read().unwrap().into_keys().collect()
        }
    }

    /// Hand `r` device keys whose room numbers are in the item returned, as the app will.
    fn keyed(r: &Rooms) -> Kc {
        let kc = Kc::default();
        r.use_device_keys(Arc::new(room::HostKeys {
            key: crate::device::DeviceKey::random(),
            numbers: crate::device::numbers::RoomNumbers::new(Box::new(kc.clone())),
        }));
        kc
    }

    const OUT_OF_STEP: &str =
        "This project's sharing record is older than this Mac's. Stop sharing, then share it again.";

    #[test]
    fn a_room_out_of_step_allows_only_stop_sharing_which_ends_it_everywhere() {
        let d = tempfile::tempdir().unwrap();
        let down = Arc::default();
        let (own, held) = server(&[ROOM], &down);
        let r = on_servers(d.path(), &own, NOWHERE);
        let kc = keyed(&r);
        // Its file has no number: a copy from before this Mac's Keychain had one.
        kc.numbers().raise(ROOM, 5).unwrap();
        HostRoom::new(d.path(), room::new_room("Here", &own, ROOM, "org_1", 0)).unwrap();
        r.start_saved(Arc::new(|_: &str| {}), Arc::new(|_: &str| {}));

        let key = r.view("Here").unwrap().key.unwrap();
        assert_eq!((key.halt, key.stop_only), (Some(OUT_OF_STEP), true));
        let refused = |e: Result<(), String>| assert_eq!(e.unwrap_err(), OUT_OF_STEP);
        refused(r.dm_send("Here", "user_ann", "hi", None));
        refused(r.link("Here", RoomRole::Viewer, None).map(drop));
        refused(r.link_lasts("Here", "lk_1", None).map(drop));
        refused(r.sharing("Here", "Here").map(drop));
        refused(r.move_room("Here").map(drop));

        // While the relay can't delete it, everything stays, its number too.
        down.store(true, Ordering::SeqCst);
        assert!(r.close("Here", false, &shares(d.path())).is_err());
        assert!(room::path(d.path(), "Here").exists());
        assert_eq!(kc.kept(), [ROOM]);
        assert!(r.view("Here").is_some());

        down.store(false, Ordering::SeqCst);
        r.close("Here", false, &shares(d.path())).unwrap();
        assert!(held.lock().unwrap().is_empty(), "deleted at the relay");
        assert!(!room::path(d.path(), "Here").exists());
        assert!(kc.kept().is_empty());
        assert!(r.view("Here").is_none());
    }

    #[test]
    fn a_room_out_of_step_takes_no_new_item_link_running_or_not_but_its_links_can_be_revoked() {
        let d = tempfile::tempdir().unwrap();
        let r = on_servers(d.path(), NOWHERE, NOWHERE);
        r.bridge
            .store()
            .save_projects(&[project("Here"), project("Well")])
            .unwrap();
        let kc = keyed(&r);
        kc.numbers().raise(ROOM, 5).unwrap();
        HostRoom::new(d.path(), room::new_room("Here", NOWHERE, ROOM, "org_1", 0)).unwrap();
        HostRoom::new(
            d.path(),
            room::new_room("Well", NOWHERE, TEST_ROOM, "org_1", 0),
        )
        .unwrap();
        let link = |p: &str, create| r.item_share_room(p, create, &|| true).map(|x| x.is_some());
        let check = || {
            assert_eq!(link("Here", true), Err(OUT_OF_STEP.to_string()));
            assert_eq!(link("Here", false), Ok(true), "a revoke still reaches it");
            assert_eq!(link("Well", true), Ok(true));
            assert_eq!(r.host_can_act("Here"), Err(OUT_OF_STEP.to_string()));
            assert_eq!(r.host_can_act("Well"), Ok(()));
            use crate::item_shares::{Kind, Target, Visibility};
            let out = Err(OUT_OF_STEP.to_string());
            assert_eq!(r.may_show_to("Here", Visibility::Anyone), out);
            assert_eq!(r.may_show_to("Here", Visibility::Members), Ok(()));
            assert_eq!(r.may_show_to("Well", Visibility::Anyone), Ok(()));
            let task = |p: &str| {
                let id = "t-1".to_string();
                let kind = Kind::Task;
                (p.to_string(), Target { kind, id })
            };
            let live = vec![task("Here"), task("Well")];
            let fresh = crate::item_share_snapshots::to_refresh(&r, live);
            assert_eq!(fresh.map(|(p, _)| p).collect::<Vec<_>>(), ["Well"]);
        };
        assert!(r.view("Here").is_none());
        check();
        r.start_saved(Arc::new(|_: &str| {}), Arc::new(|_: &str| {}));
        assert!(r.view("Here").is_some());
        check();
        // Links kept in a room of their own are the project's all the same.
        let own = room::new_room("Here", NOWHERE, OLD_ROOM, "org_1", 0);
        save_item_room(d.path(), &own).unwrap();
        check();
    }

    #[test]
    fn a_room_that_halts_during_a_refresh_pass_is_left_out_of_the_rest_of_it() {
        use crate::item_shares::{Kind, Target};
        let d = tempfile::tempdir().unwrap();
        let r = on_servers(d.path(), NOWHERE, NOWHERE);
        let kc = keyed(&r);
        let mut live = Vec::new();
        for (p, id) in [("A", ROOM), ("B", TEST_ROOM)] {
            HostRoom::new(d.path(), room::new_room(p, NOWHERE, id, "org_1", 0)).unwrap();
            let id = "t-1".to_string();
            let kind = Kind::Task;
            live.push((p.to_string(), Target { kind, id }));
        }
        let mut pass = crate::item_share_snapshots::to_refresh(&r, live);
        assert_eq!(pass.next().map(|(p, _)| p).as_deref(), Some("A"));
        kc.numbers().raise(TEST_ROOM, 5).unwrap();
        assert!(pass.next().is_none());
    }

    #[test]
    fn a_link_given_out_before_its_room_halted_isnt_sent_from_it() {
        use crate::item_shares::{Kind, Target, Visibility};
        use crate::stop::Halt;
        let d = tempfile::tempdir().unwrap();
        let (own, seen) = relay_routes(|_| json_reply("201 Created", "{}"));
        let r = Arc::new(on_servers(d.path(), &own, NOWHERE));
        (r.bridge.store())
            .save_projects(&[project("Here"), project("Well")])
            .unwrap();
        let kc = keyed(&r);
        let shares = Arc::new(shares(d.path()));
        let target = Target {
            kind: Kind::Message,
            id: "msg-1".into(),
        };
        let snapshot = crate::item_share_snapshots::message_snapshot(
            &target,
            "A message".into(),
            "Its words".into(),
        )
        .unwrap();
        for (p, id) in [("Here", ROOM), ("Well", TEST_ROOM)] {
            HostRoom::new(d.path(), room::new_room(p, &own, id, "org_1", 0)).unwrap();
            let (room, api) = r.item_share_room(p, true, &|| true).unwrap().unwrap();
            let who = Visibility::Members;
            (shares.address(p, &target, &snapshot, who, true, &room, &api, &|| true)).unwrap();
        }
        // Long enough ago that the refresh loop sends them.
        let file = d.path().join("item-shares.json");
        let mut saved: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        let mut aged = 0;
        for share in saved.as_array_mut().unwrap() {
            for part in share.as_object_mut().unwrap().values_mut() {
                if let Some(given) = part.get_mut("given") {
                    *given = 1.into();
                    aged += 1;
                }
            }
        }
        assert_eq!(aged, 2);
        std::fs::write(&file, saved.to_string()).unwrap();
        kc.numbers().raise(ROOM, 5).unwrap();

        let loops = crate::item_share_snapshots::Refresh::new(
            Arc::clone(&shares),
            Arc::clone(&r),
            Arc::clone(&r.bridge),
            Arc::new(|| true),
        );
        loops.start();
        // A pass takes them in the order they were made, so Here's turn came before this.
        let first = seen.recv_timeout(std::time::Duration::from_secs(30));
        loops.halt();
        loops.settle();
        let first = first.unwrap();
        assert!(
            first.starts_with("POST ") && first.contains(TEST_ROOM),
            "{first}"
        );
        assert!(seen.try_iter().all(|line| !line.contains(ROOM)));
        let waiting = shares.unsent().unwrap();
        let waiting: Vec<_> = waiting.iter().map(|(p, _)| p.as_str()).collect();
        assert_eq!(waiting, ["Here"], "kept for when the host can act again");
    }

    #[test]
    fn stop_sharing_in_settings_forgets_the_rooms_number_last() {
        let d = tempfile::tempdir().unwrap();
        let (own, _) = server(&[ROOM], &Arc::default());
        let r = on_servers(d.path(), &own, NOWHERE);
        let kc = keyed(&r);
        kc.numbers().raise(ROOM, 1).unwrap();
        kc.numbers().raise(TEST_ROOM, 1).unwrap();
        HostRoom::new(d.path(), room::new_room("Here", &own, ROOM, "org_1", 0)).unwrap();
        r.delete(ROOM, &own).unwrap();
        assert!(!room::path(d.path(), "Here").exists());
        assert_eq!(kc.kept(), [TEST_ROOM], "another room keeps its own");

        // A file that can't be removed is still the room: its number stays with it.
        HostRoom::new(d.path(), room::new_room("Here", &own, ROOM, "org_1", 0)).unwrap();
        kc.numbers().raise(ROOM, 2).unwrap();
        let dir = d.path().join("rooms");
        let mode = |m| {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(m)).unwrap()
        };
        mode(0o500);
        r.forget(ROOM);
        mode(0o700);
        assert!(room::path(d.path(), "Here").exists());
        assert!(kc.kept().contains(&ROOM.to_string()));
    }

    #[test]
    fn a_removed_projects_room_goes_at_the_relay_then_here_then_its_number() {
        let d = tempfile::tempdir().unwrap();
        let down = Arc::default();
        let (own, held) = server(&[ROOM], &down);
        let r = on_servers(d.path(), &own, NOWHERE);
        let kc = keyed(&r);
        kc.numbers().raise(ROOM, 1).unwrap();
        // Not on the project list, and never connected.
        HostRoom::new(d.path(), room::new_room("GONE", &own, ROOM, "org_1", 0)).unwrap();
        down.store(true, Ordering::SeqCst);
        assert!(r.close("GONE", true, &shares(d.path())).is_err());
        assert!(
            room::path(d.path(), "GONE").exists(),
            "the next launch tries again"
        );
        assert_eq!(kc.kept(), [ROOM]);
        down.store(false, Ordering::SeqCst);
        r.start_saved(Arc::new(|_: &str| {}), Arc::new(|_: &str| {}));
        for _ in 0..250 {
            if kc.kept().is_empty() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(kc.kept().is_empty());
        assert!(held.lock().unwrap().is_empty());
        assert!(!room::path(d.path(), "GONE").exists());
    }

    #[test]
    fn launch_drops_the_numbers_of_rooms_no_longer_here_unless_a_saved_room_cant_be_read() {
        let d = tempfile::tempdir().unwrap();
        let r = rooms(d.path());
        let kc = keyed(&r);
        for n in [ROOM, OLD_ROOM] {
            kc.numbers().raise(n, 3).unwrap();
        }
        HostRoom::new(d.path(), room::new_room("P", NOWHERE, ROOM, "org_1", 0)).unwrap();
        let torn = room::path(d.path(), "Q");
        std::fs::write(&torn, "{ torn").unwrap();
        let launch = || r.start_saved(Arc::new(|_: &str| {}), Arc::new(|_: &str| {}));
        launch();
        assert_eq!(kc.kept(), [ROOM, OLD_ROOM], "it may be the torn file's");
        std::fs::remove_file(torn).unwrap();
        launch();
        assert_eq!(kc.kept(), [ROOM]);
    }

    #[test]
    fn a_room_without_device_keys_says_nothing_of_its_key() {
        let d = tempfile::tempdir().unwrap();
        let r = on_servers(d.path(), NOWHERE, NOWHERE);
        HostRoom::new(d.path(), room::new_room("Here", NOWHERE, ROOM, "org_1", 0)).unwrap();
        r.start_saved(Arc::new(|_: &str| {}), Arc::new(|_: &str| {}));
        let view = serde_json::to_value(r.view("Here").unwrap()).unwrap();
        assert!(view.get("members").is_some() && view.get("key").is_none());
    }

    #[test]
    fn stop_sharing_a_moved_project_ends_the_room_it_moved_from_first() {
        let d = tempfile::tempdir().unwrap();
        let (own_down, test_down) = (Arc::default(), Arc::default());
        let (own, own_held) = server(&[ROOM], &own_down);
        let (test, test_held) = server(&[OLD_ROOM, TEST_ROOM], &test_down);
        let r = on_servers(d.path(), &own, &test);
        let old = room::new_room("Moved", &test, OLD_ROOM, "org_1", 0);
        HostRoom::new(d.path(), old.moved_to(&own, ROOM, "org_1", "host", 0)).unwrap();

        assert_eq!(
            listed(&r),
            [
                (ROOM.to_string(), own.clone(), Some("Moved".to_string())),
                (TEST_ROOM.to_string(), test.clone(), None),
            ],
            "one row for the moved project, its new room"
        );
        own_down.store(true, Ordering::SeqCst);
        assert_eq!(
            listed(&r),
            [
                (
                    OLD_ROOM.to_string(),
                    test.clone(),
                    Some("Moved".to_string())
                ),
                (TEST_ROOM.to_string(), test.clone(), None),
            ],
            "its old room shows while the new one can't be read"
        );
        own_down.store(false, Ordering::SeqCst);

        test_down.store(true, Ordering::SeqCst);
        assert_eq!(
            r.delete(ROOM, &own).unwrap_err(),
            RoomError::new(RoomErrorKind::OldRoomKept, OLD_ROOM_KEPT)
        );
        let mut out = on_servers(d.path(), &own, &test);
        out.token = Arc::new(|_| Err(crate::auth::SIGNED_OUT.into()));
        assert_eq!(
            out.delete(ROOM, &own).unwrap_err().kind,
            RoomErrorKind::SignedOut
        );
        assert_eq!(
            *own_held.lock().unwrap(),
            [ROOM],
            "the new room isn't touched first"
        );
        assert!(room::path(d.path(), "Moved").exists());

        test_down.store(false, Ordering::SeqCst);
        own_down.store(true, Ordering::SeqCst);
        assert!(
            r.delete(OLD_ROOM, &test).is_err(),
            "the new room couldn't be deleted"
        );
        assert_eq!(*test_held.lock().unwrap(), [TEST_ROOM]);
        assert!(
            room::path(d.path(), "Moved").exists(),
            "still shared, so still here"
        );

        own_down.store(false, Ordering::SeqCst);
        assert_eq!(
            r.delete(OLD_ROOM, &test).unwrap(),
            ended(&[OLD_ROOM, ROOM], false)
        );
        assert!(own_held.lock().unwrap().is_empty());
        assert_eq!(
            *test_held.lock().unwrap(),
            [TEST_ROOM],
            "only the project's own room"
        );
        assert!(!room::path(d.path(), "Moved").exists());
    }

    /// Rooms on the live server, everything stopped so nothing connects, with "Test" running on
    /// Yoke's test server and its host known. No sign-in is given, so no server is ever called;
    /// yields the servers one was asked for.
    fn about_to_move(dir: &Path) -> (Rooms, Arc<Mutex<Vec<String>>>) {
        let mut r = on_servers(dir, relay::PRODUCTION_RELAY, relay::STAGING_RELAY);
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let seen = Arc::clone(&asked);
        r.token = Arc::new(move |server| {
            seen.lock().unwrap().push(server.into());
            Err("signed out".into())
        });
        let on = room::new_room("Test", relay::STAGING_RELAY, TEST_ROOM, "org_1", 0);
        let mut h = HostRoom::new(dir, on).unwrap();
        let hello = room::Frame {
            v: 1,
            seq: Some(0),
            kind: "hello".into(),
            member: Some("user_host".into()),
            ..Default::default()
        };
        let sous = AppSous {
            bridge: &r.bridge,
            threads: &r.threads,
            project: "Test".into(),
            tickets: Default::default(),
            read: Default::default(),
            shared: None,
        };
        h.on_frame(hello, &sous, &Api::at(NOWHERE, TEST_ROOM, r.token.clone()));
        r.halted.store(true, Ordering::SeqCst);
        r.start(h);
        r.halted.store(false, Ordering::SeqCst);
        (r, asked)
    }

    #[test]
    fn sharing_that_ends_while_its_new_room_is_made_stays_ended() {
        type End = fn(&Rooms);
        const ENDED: &str = "this project isn't shared";
        let ways: [(&str, End, bool, &str); 4] = [
            (
                "stopped",
                |r| r.live("Test").unwrap().0.lock().unwrap().close().unwrap(),
                false,
                ENDED,
            ),
            (
                "cut off",
                |r| r.live("Test").unwrap().0.lock().unwrap().cut_off(),
                true,
                ENDED,
            ),
            // A removed project whose members couldn't be told: its record waits for a later try.
            (
                "removed",
                |r| drop(r.live.lock().unwrap().remove("Test")),
                true,
                ENDED,
            ),
            (
                "still stopping",
                |r| std::mem::forget(r.end("Test")),
                true,
                MOVE_STOPPING,
            ),
        ];
        for (name, end, kept, why) in ways {
            let d = tempfile::tempdir().unwrap();
            let (r, asked) = about_to_move(d.path());
            let moved = r.move_into("Test", || {
                end(&r);
                // Were a new room started, it mustn't connect from a test.
                r.halted.store(true, Ordering::SeqCst);
                Ok((ROOM.into(), "org_1".into()))
            });
            assert_eq!(moved.err().as_deref(), Some(why), "{name}");
            let live = r
                .live("Test")
                .map(|l| l.0.lock().unwrap().room.room.clone());
            assert_ne!(live.as_deref(), Some(ROOM), "{name}: no new room started");
            let saved = HostRoom::load(d.path(), "Test").unwrap();
            let saved = saved.map(|h| h.room.room.clone());
            assert_eq!(saved.as_deref(), kept.then_some(TEST_ROOM), "{name}");
            assert_eq!(
                *asked.lock().unwrap(),
                [relay::PRODUCTION_RELAY],
                "{name}: the new room is deleted again"
            );
        }
    }

    #[test]
    fn a_room_still_shared_once_its_new_one_is_made_moves_there() {
        let d = tempfile::tempdir().unwrap();
        let (r, asked) = about_to_move(d.path());
        let (old, _, _) = r.live("Test").unwrap();
        let view = r.move_into("Test", || {
            r.halted.store(true, Ordering::SeqCst);
            Ok((ROOM.into(), "org_1".into()))
        });
        assert!(view.unwrap().moved);
        assert!(old.lock().unwrap().is_closed());
        assert_eq!(r.live("Test").unwrap().0.lock().unwrap().room.room, ROOM);
        assert!(asked.lock().unwrap().is_empty(), "the new room is kept");
    }

    #[test]
    fn a_stop_waits_until_the_new_room_has_taken_the_old_ones_place() {
        let d = tempfile::tempdir().unwrap();
        let (r, _) = about_to_move(d.path());
        r.halted.store(true, Ordering::SeqCst);
        let (old, _, _) = r.live("Test").unwrap();
        std::thread::scope(|s| {
            let busy = old.lock().unwrap();
            let moving = s.spawn(|| r.swap("Test", &old, (ROOM, "org_1"), "user_host"));
            // Until the change waits for the old room.
            while r.live.try_lock().is_ok() && !moving.is_finished() {
                std::thread::yield_now();
            }
            assert!(r.ending.try_lock().is_err());
            drop(busy);
            // The first moment a Stop could go on.
            drop(r.end("Test"));
            let now = r
                .live("Test")
                .map(|l| l.0.lock().unwrap().room.room.clone());
            assert_eq!(now.as_deref(), Some(ROOM));
            moving.join().unwrap().unwrap();
        });
    }

    #[test]
    fn a_stop_that_ends_leaves_another_of_the_same_project_under_way() {
        let d = tempfile::tempdir().unwrap();
        let r = rooms(d.path());
        let one = r.end("P");
        let two = r.end("P");
        drop(one);
        assert_eq!(*r.ending.lock().unwrap(), ["P"]);
        drop(two);
        assert!(r.ending.lock().unwrap().is_empty());
    }

    /// "Test" running, stopped from connecting, on the server `test`, where it is shared.
    fn on_test_server(dir: &Path, own: &str, test: &str) -> Rooms {
        let r = on_servers(dir, own, test);
        r.halted.store(true, Ordering::SeqCst);
        let on = room::new_room("Test", test, TEST_ROOM, "org_1", 0);
        r.start(HostRoom::new(dir, on).unwrap());
        r
    }

    #[test]
    fn a_move_is_refused_from_before_stop_sharing_reaches_a_server_until_it_ends() {
        type Stop = fn(&Rooms, &str, &Path);
        let ways: [(&str, Stop); 2] = [
            ("Settings", |r, test, _| {
                r.delete(TEST_ROOM, test).unwrap();
            }),
            // Its old room is what the server is asked to delete.
            ("Share", |r, _, dir| {
                let _ = r.close("Moved", true, &shares(dir));
            }),
        ];
        for (name, stop) in ways {
            let d = tempfile::tempdir().unwrap();
            let (own, _) = server(&[ROOM, OLD_ROOM], &Arc::default());
            let (test, _) = server(&[TEST_ROOM], &Arc::default());
            let mut r = on_test_server(d.path(), &own, &test);
            // Moved between rooms of one server: Share asks no stand-in for the test server.
            let old = room::new_room("Moved", &own, OLD_ROOM, "org_1", 0);
            HostRoom::new(d.path(), old.moved_to(&own, ROOM, "org_1", "host", 0)).unwrap();
            let during: Arc<Mutex<Vec<usize>>> = Arc::default();
            let (ending, seen) = (Arc::clone(&r.ending), Arc::clone(&during));
            r.token = Arc::new(move |_| {
                seen.lock().unwrap().push(ending.lock().unwrap().len());
                Ok("fake-clerk-token".into())
            });
            stop(&r, &test, d.path());
            assert_eq!(*during.lock().unwrap(), [1], "{name}");
            assert!(r.ending.lock().unwrap().is_empty(), "{name}: it is over");
        }
    }

    #[test]
    fn a_stop_that_comes_while_the_rooms_change_ends_both() {
        for settings in [true, false] {
            let d = tempfile::tempdir().unwrap();
            // One server has both rooms: Share asks no stand-in for the test server.
            let (own, held) = server(&[ROOM, TEST_ROOM], &Arc::default());
            let test = own.clone();
            let r = on_test_server(d.path(), &own, &test);
            let (old, _, _) = r.live("Test").unwrap();
            let shares = shares(d.path());
            std::thread::scope(|s| {
                let changing = r.ending.lock().unwrap();
                let before = Arc::strong_count(&r.ending);
                let stop = s.spawn(|| match settings {
                    true => r.delete(TEST_ROOM, &test).map(Some).map_err(|e| e.message),
                    false => r.close("Test", false, &shares).map(|()| None),
                });
                // Until Stop waits for the change to finish.
                while Arc::strong_count(&r.ending) == before && !stop.is_finished() {
                    std::thread::yield_now();
                }
                r.live.lock().unwrap().remove("Test");
                let mut old = old.lock().unwrap();
                let moved = old.retire_into(&own, ROOM, "org_1", "host", 0);
                r.start(HostRoom::new(d.path(), moved).unwrap());
                drop(changing);
                match stop.join().unwrap() {
                    Ok(told) => {
                        assert_eq!(told, Some(ended(&[TEST_ROOM, ROOM], false)));
                        assert!(held.lock().unwrap().is_empty());
                        assert!(!room::path(d.path(), "Test").exists());
                    }
                    // No one is signed in to end the new room here, and Stop says so.
                    Err(told) => {
                        assert!(!settings, "{told}");
                        assert!(told.starts_with("sharing is still on"), "{told}");
                    }
                }
            });
            let left = held.lock().unwrap().contains(&TEST_ROOM);
            assert!(!left, "the old room is gone");
        }
    }

    fn join_request(member: &str, share: &str, created: u64) -> String {
        format!(
            r#"{{"member":"{member}","name":"Vera","email":"{member}@example.com","photo":null,"share":"{share}","status":"open","created":{created}}}"#
        )
    }

    #[test]
    fn the_links_room_is_read_over_the_project_rooms_connection() {
        use std::sync::atomic::Ordering;
        const ITEM_ROOM: &str = "fedcba9876543210fedcba9876543210";
        let (base, opened, rx) = relay::keep_alive_relay();
        let d = tempfile::tempdir().unwrap();
        let token: relay::Token = Arc::new(|_| Ok("host-token".into()));
        let own = room::new_room("p", &base, ROOM, "org_1", 0);
        let mut item = room::new_room("p", &base, ITEM_ROOM, "org_1", 0);
        item.item_shares_only = true;
        save_item_room(d.path(), &item).unwrap();
        let rooms = JoinRooms::new(
            Api::with_token(&own, token.clone()),
            d.path(),
            "p",
            &base,
            token,
            LinksSeen::default(),
        );
        let members = &rooms as &dyn room::Members;
        assert_eq!(members.join_requests(), Ok(Vec::new()));
        assert_eq!(members.join_requests(), Ok(Vec::new()));
        let lines: Vec<String> = rx.try_iter().collect();
        assert_eq!(lines.len(), 4, "both rooms, read twice: {lines:?}");
        assert!(lines.iter().any(|l| l.contains(ITEM_ROOM)));
        assert_eq!(
            opened.load(Ordering::SeqCst),
            1,
            "a read opened a new connection"
        );
        // A new socket: both rooms' next reads go over one new connection.
        members.fresh_connection();
        assert_eq!(members.join_requests(), Ok(Vec::new()));
        assert_eq!(opened.load(Ordering::SeqCst), 2);
    }

    /// A stand-in relay that answers one request, keeps the connection open, and says when the
    /// other end closes it.
    fn relay_that_hears_the_close() -> (String, mpsc::Receiver<()>) {
        use std::io::{BufRead, BufReader, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let (tx, closed) = mpsc::channel();
        // one-shot: one connection of a test's stand-in relay
        std::thread::spawn(move || {
            let (mut conn, _) = l.accept().unwrap();
            let mut lines = BufReader::new(conn.try_clone().unwrap());
            let mut line = String::new();
            while lines.read_line(&mut line).unwrap_or(0) > 0 && line != "\r\n" {
                line.clear();
            }
            let body = r#"{"requests":[]}"#;
            write!(
                conn,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
            line.clear();
            if lines.read_line(&mut line).unwrap_or(0) == 0 {
                let _ = tx.send(());
            }
        });
        (base, closed)
    }

    #[test]
    fn signing_out_closes_each_rooms_kept_connection_even_when_it_reports_an_error() {
        for left in [Ok(()), Err("the server couldn't be reached")] {
            let (base, closed) = relay_that_hears_the_close();
            let d = tempfile::tempdir().unwrap();
            let r = rooms(d.path());
            let room = room::new_room("p", &base, ROOM, "org_1", 0);
            // Halted, so the room's own loop makes no reads: this one stands in, over its connection.
            r.halted.store(true, Ordering::SeqCst);
            r.start(HostRoom::new(d.path(), room.clone()).unwrap());
            let token: relay::Token = Arc::new(|_| Ok("host-token".into()));
            let reads = r.live.lock().unwrap()["p"].reads.alongside(&room, token);
            assert_eq!(room::Members::join_requests(&reads), Ok(Vec::new()));
            assert!(
                closed
                    .recv_timeout(std::time::Duration::from_millis(200))
                    .is_err(),
                "the connection is kept after a read"
            );
            assert_eq!(r.signing_out(|| left), left);
            assert_eq!(
                closed.recv_timeout(std::time::Duration::from_secs(5)),
                Ok(()),
                "signing out left the connection open"
            );
        }
    }

    #[test]
    fn requests_to_join_from_a_projects_links_room_reach_the_host_and_admit_invites_to_its_own_room(
    ) {
        const ITEM_ROOM: &str = "fedcba9876543210fedcba9876543210";
        let links_down = Arc::new(AtomicBool::new(false));
        let down = Arc::clone(&links_down);
        let (base, seen) = relay_routes(move |line| {
            let own = format!("/api/rooms/{ROOM}/");
            let links = format!("/api/rooms/{ITEM_ROOM}/");
            let list = |rs: &[String]| {
                json_reply("200 OK", &format!(r#"{{"requests":[{}]}}"#, rs.join(",")))
            };
            match line.split(' ').take(2).collect::<Vec<_>>()[..] {
                ["GET", p] if p == format!("{own}join-requests") => {
                    list(&[join_request("user_both", "s_own", 3)])
                }
                ["GET", p]
                    if p == format!("{links}join-requests") && down.load(Ordering::SeqCst) =>
                {
                    json_reply("503 Service Unavailable", "{}")
                }
                ["GET", p] if p == format!("{links}join-requests") => list(&[
                    join_request("user_links", "s_links", 1),
                    join_request("user_both", "s_links", 2),
                ]),
                ["PATCH", p] if p == format!("{own}join-requests/user_links") => {
                    json_reply("404 Not Found", r#"{"error":"no_request"}"#)
                }
                ["PATCH", p] if p.contains("/join-requests/") => json_reply("200 OK", "{}"),
                ["POST", p] if p == format!("{own}invites") => json_reply(
                    "201 Created",
                    r#"{"id":"inv_1","secret":"s3cr3t","role":"viewer"}"#,
                ),
                _ => json_reply("404 Not Found", r#"{"error":"unexpected"}"#),
            }
        });
        let d = tempfile::tempdir().unwrap();
        let token: relay::Token = Arc::new(|_| Ok("host-token".into()));
        let own = room::new_room("p", &base, ROOM, "org_1", 0);
        let mut h = HostRoom::new(d.path(), own.clone()).unwrap();
        let rooms = JoinRooms::new(
            Api::with_token(&own, token.clone()),
            d.path(),
            "p",
            &base,
            token,
            LinksSeen::default(),
        );
        let members = &rooms as &dyn room::Members;

        // No links room yet: the project room's requests alone.
        let listed = members.join_requests().unwrap();
        assert_eq!(
            listed.iter().map(|r| r.member.as_str()).collect::<Vec<_>>(),
            ["user_both"]
        );

        let mut item = room::new_room("p", &base, ITEM_ROOM, "org_1", 0);
        item.item_shares_only = true;
        save_item_room(d.path(), &item).unwrap();
        links_down.store(true, Ordering::SeqCst);
        let listed = members.join_requests().unwrap();
        assert_eq!(
            listed.iter().map(|r| r.member.as_str()).collect::<Vec<_>>(),
            ["user_both"],
            "a links room that can't be read holds up none of the project room's requests"
        );
        assert_eq!(
            rooms.seen().failures,
            1,
            "one failed read of the links room is counted"
        );
        links_down.store(false, Ordering::SeqCst);
        let listed = members.join_requests().unwrap();
        assert_eq!(
            listed
                .iter()
                .map(|r| (r.member.as_str(), r.share.as_str()))
                .collect::<Vec<_>>(),
            [("user_links", "s_links"), ("user_both", "s_own")],
            "both rooms' requests, oldest first, and one who asked in both shows once"
        );
        assert_eq!(
            rooms.seen().failures,
            0,
            "a read that went through starts the count again"
        );
        let before = h.answers();
        assert!(h.set_requests(listed, before));

        let _: Vec<String> = seen.try_iter().collect();
        let made = h
            .invite_requester("user_links", "Project", members, || {
                rooms.own.new_invite(RoomRole::Viewer)
            })
            .unwrap();
        assert_eq!(made.email, "user_links@example.com");
        assert_eq!(h.requester_invite("user_links").as_deref(), Some("inv_1"));
        let lines: Vec<String> = seen.try_iter().collect();
        assert_eq!(
            lines,
            [
                format!("POST /api/rooms/{ROOM}/invites HTTP/1.1"),
                format!("PATCH /api/rooms/{ROOM}/join-requests/user_links HTTP/1.1"),
                format!("PATCH /api/rooms/{ITEM_ROOM}/join-requests/user_links HTTP/1.1"),
            ],
            "the invite is to the project's own room; the request is marked where it was made"
        );

        h.answer_request("user_both", room::JoinStatus::Dismissed, members)
            .unwrap();
        let tail: Vec<String> = seen.try_iter().collect();
        assert_eq!(
            tail,
            [
                format!("PATCH /api/rooms/{ROOM}/join-requests/user_both HTTP/1.1"),
                format!("PATCH /api/rooms/{ITEM_ROOM}/join-requests/user_both HTTP/1.1"),
            ],
            "one who asked in both is answered in both, so it can't come back from either"
        );

        links_down.store(true, Ordering::SeqCst);
        let listed = members.join_requests().unwrap();
        assert_eq!(
            listed
                .iter()
                .map(|r| (r.member.as_str(), r.status))
                .collect::<Vec<_>>(),
            [
                ("user_links", room::JoinStatus::Invited),
                ("user_both", room::JoinStatus::Open)
            ],
            "a links room that can't be read keeps its last requests, as the host answered them"
        );
    }

    #[test]
    fn share_hides_a_request_once_that_person_is_let_in() {
        let d = tempfile::tempdir().unwrap();
        let mut h =
            HostRoom::new(d.path(), room::new_room("p", NOWHERE, ROOM, "org_1", 0)).unwrap();
        let read: Vec<room::JoinRequest> = ["user_in", "user_waiting", "user_new", "user_removed"]
            .iter()
            .map(|m| serde_json::from_str(&join_request(m, "s_links", 1)).unwrap())
            .collect();
        let before = h.answers();
        assert!(h.set_requests(read, before));
        // A removal whose answer was lost leaves user_removed listed as admitted.
        h.room.revoked.push("user_removed".into());
        for (id, admitted) in [
            ("user_in", true),
            ("user_waiting", false),
            ("user_removed", true),
        ] {
            h.room.members.push(Member {
                id: id.into(),
                admitted,
                ..Member::default()
            });
        }
        let shown: Vec<&str> = shown_requests(&h).map(|r| r.member.as_str()).collect();
        assert_eq!(shown, ["user_waiting", "user_new", "user_removed"]);
    }

    #[test]
    fn closing_a_projects_sharing_deletes_its_separate_item_room() {
        use std::io::Write;
        const ITEM_ROOM: &str = "fedcba9876543210fedcba9876543210";
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (seen, requests) = mpsc::channel();
        let d = tempfile::tempdir().unwrap();
        let app = d.path().to_path_buf();
        std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let request = read_whole(&mut socket);
            let told = crate::node_server::told(&app);
            let _ = socket.write_all(json_reply("204 No Content", "").as_bytes());
            let line = request.lines().next().unwrap_or_default().to_string();
            seen.send((line, told)).unwrap();
        });
        let mut r = rooms(d.path());
        r.relay = base.clone();
        r.token = Arc::new(|_| Ok("host-token".into()));
        let mut item = room::new_room("p", &base, ITEM_ROOM, "org_1", 0);
        item.item_shares_only = true;
        save_item_room(d.path(), &item).unwrap();

        r.close("p", true, &shares(d.path())).unwrap();
        let (line, told_first) = requests
            .recv_timeout(std::time::Duration::from_secs(4))
            .unwrap();
        assert_eq!(line, format!("DELETE /api/rooms/{ITEM_ROOM} HTTP/1.1"));
        // The project is off the list already, and the relay can be slow or away.
        assert_eq!(told_first, 1, "the node is told before the relay is asked");
        assert!(load_item_room(d.path(), "p").unwrap().is_none());
        let told = crate::node_server::told(d.path());
        assert_eq!(told, 2, "and again, what this Mac still hosts");
    }

    /// Local Wrangler uses the fake-Clerk fixture directory and exact loopback origin.
    /// Run with cargo test -- --ignored a_mac_publisher_through_a_live_relay.
    #[test]
    #[ignore]
    fn a_mac_publisher_through_a_live_relay() {
        use crate::item_shares::{Kind, Shares, Snapshot, Target, Visibility};
        use crate::room::Members;

        let base = std::env::var("YOKE_TEST_RELAY").expect("local relay");
        let local = tauri::Url::parse(&base).unwrap();
        assert_eq!(local.scheme(), "http");
        assert_eq!(local.host_str(), Some("127.0.0.1"));
        let fixtures = PathBuf::from(
            std::env::var_os("YOKE_ITEM_SHARE_FIXTURES").expect("fake Clerk fixtures"),
        );
        let host: serde_json::Value =
            serde_json::from_slice(&std::fs::read(fixtures.join("host.json")).unwrap()).unwrap();
        let host_token = host["token"].as_str().unwrap().to_string();
        let org = host["org"].as_str().unwrap().to_string();
        let guest_env = std::fs::read_to_string(fixtures.join("app.env")).unwrap();
        let guest_token = guest_env
            .lines()
            .find_map(|line| line.strip_prefix("export YOKE_TEST_GUEST_TOKEN="))
            .expect("fake guest token");

        let d = tempfile::tempdir().unwrap();
        let mut r = rooms(d.path());
        r.relay = base.clone();
        r.token = Arc::new(move |_| Ok(host_token.clone()));
        r.bridge.store().save_projects(&[project("p")]).unwrap();
        let (room, api) = r
            .item_share_room_with("p", true, &|| true, || Ok(Some(org)))
            .unwrap()
            .unwrap();
        assert!(room.item_shares_only);
        assert!(r.view("p").is_none());

        struct Cleanup<'a>(&'a Rooms, &'a room::Room);
        impl Drop for Cleanup<'_> {
            fn drop(&mut self) {
                let _ = relay::delete_room(&self.1.relay, &self.0.token, &self.1.room);
            }
        }
        let _cleanup = Cleanup(&r, &room);
        let (_, invite) = api.invite(RoomRole::Viewer).unwrap();
        let joined: serde_json::Value =
            ureq::post(&format!("{base}/api/rooms/{}/redeem", room.room))
                .set("Authorization", &format!("Bearer {guest_token}"))
                .send_json(serde_json::json!({"invite": invite}))
                .unwrap()
                .into_json()
                .unwrap();
        api.admit(joined["member"].as_str().unwrap()).unwrap();

        let shares = Shares::new(d.path().to_path_buf());
        let task = Target {
            kind: Kind::Task,
            id: "task-1".into(),
        };
        let reply = Target {
            kind: Kind::Message,
            id: "turn#1".into(),
        };
        let mut snapshot = Snapshot {
            kind: task.kind,
            id: task.id.clone(),
            title: "One task".into(),
            text: "First task sample.".into(),
            who: Vec::new(),
            preview: None,
            host: None,
            names: Vec::new(),
            more: Default::default(),
        };
        let mut message = Snapshot {
            kind: reply.kind,
            id: reply.id.clone(),
            title: "One reply".into(),
            text: "Members-only reply sample.".into(),
            who: Vec::new(),
            preview: None,
            host: None,
            names: Vec::new(),
            more: Default::default(),
        };
        let public = shares
            .create(
                "p",
                &task,
                &snapshot,
                Visibility::Anyone,
                false,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let private = shares
            .create(
                "p",
                &reply,
                &message,
                Visibility::Members,
                false,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        let browser = |expected_task: Option<&str>| {
            let manifest = d.path().join("browser-links.json");
            crate::setup::write_private(&manifest, &serde_json::json!({
                "origin": base, "publicLink": public.url, "memberLink": private.url, "expectedTask": expected_task,
            })).unwrap();
            let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
            assert!(
                std::process::Command::new("node")
                    .arg(root.join("dev/itemShareNative.check.mjs"))
                    .arg(manifest)
                    .arg(&fixtures)
                    .current_dir(root)
                    .status()
                    .unwrap()
                    .success(),
                "Chromium read the expected state"
            );
        };
        browser(Some(&snapshot.text));
        snapshot.text = "Updated task sample.".into();
        assert!(shares
            .refresh("p", &task, &snapshot, &[], &room, &api, &|| true)
            .unwrap());
        message.text = "A later edit".into();
        assert!(!shares
            .refresh("p", &reply, &message, &[], &room, &api, &|| true)
            .unwrap());
        browser(Some(&snapshot.text));
        shares.revoke("p", &task, &room, &api).unwrap();
        shares.revoke("p", &reply, &room, &api).unwrap();
        browser(None);
    }

    /// Use a fresh test-mode desktop session from scripts/clerk-sign-in-e2e.mjs.
    #[test]
    #[ignore = "requires a disposable staging Clerk session and headless Chromium"]
    fn a_mac_message_opens_signed_out_on_staging() {
        use crate::item_shares::{Kind, Shares, Target, Visibility};

        #[derive(serde::Deserialize)]
        struct StagingHost {
            org: String,
            token: String,
        }
        let credentials = PathBuf::from(
            std::env::var_os("YOKE_STAGING_SHARE_HOST_FILE").expect("private test-mode host file"),
        );
        let screenshot = PathBuf::from(
            std::env::var_os("YOKE_STAGING_SHARE_SCREENSHOT").expect("screenshot output path"),
        );
        let StagingHost { org, token } =
            serde_json::from_slice(&std::fs::read(credentials).unwrap()).unwrap();
        let d = tempfile::tempdir().unwrap();
        let mut r = rooms(d.path());
        r.relay = relay::STAGING_RELAY.into();
        r.token = Arc::new(move |_| Ok(token.clone()));
        r.bridge.store().save_projects(&[project("p")]).unwrap();
        let (room, api) = r
            .item_share_room_with("p", true, &|| true, || Ok(Some(org)))
            .expect("create disposable staging item-share room")
            .unwrap();

        struct Cleanup<'a>(&'a Rooms, &'a room::Room);
        impl Drop for Cleanup<'_> {
            fn drop(&mut self) {
                let removed = relay::delete_room(&self.1.relay, &self.0.token, &self.1.room);
                if let Err(error) = removed {
                    if std::thread::panicking() {
                        eprintln!("Could not remove the disposable staging room: {error}");
                    } else {
                        panic!("Could not remove the disposable staging room: {error}");
                    }
                }
            }
        }
        let cleanup = Cleanup(&r, &room);
        assert!(room.item_shares_only);
        assert!(r.view("p").is_none());
        let target = Target {
            kind: Kind::Message,
            id: "staging-message".into(),
        };
        let snapshot = crate::item_share_snapshots::message_snapshot(
            &target,
            "One shared chat message".into(),
            "This is one chat message from a disposable Yoke staging project.".into(),
        )
        .unwrap();
        let shares = Shares::new(d.path().to_path_buf());
        let link = shares
            .create(
                "p",
                &target,
                &snapshot,
                Visibility::Anyone,
                false,
                &room,
                &api,
                &|| true,
            )
            .expect("publish the synthetic message via the Mac item publisher");
        let manifest = d.path().join("browser-link.json");
        crate::setup::write_private(
            &manifest,
            &serde_json::json!({"link": link.url, "title": snapshot.title, "text": snapshot.text}),
        )
        .unwrap();
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let browser = std::process::Command::new("node")
            .arg(root.join("dev/itemShareStaging.check.mjs"))
            .arg(manifest)
            .arg(screenshot)
            .current_dir(root)
            .status()
            .expect("run signed-out Chromium");
        shares
            .revoke("p", &target, &room, &api)
            .expect("revoke the disposable staging link");
        drop(cleanup);
        assert!(
            browser.success(),
            "signed-out Chromium opened the staging share"
        );
    }

    /// Both visibilities and Revoke through the staging relay, with two Clerk test-mode
    /// accounts: a host and a person who redeems an invite and is admitted only partway.
    /// Run by the kitchen's staging-item-links.sh, which signs both in and deletes the tokens.
    #[test]
    #[ignore = "requires two disposable staging Clerk sessions and headless Chromium"]
    fn mac_item_links_both_visibilities_and_revoke_on_staging() {
        use crate::item_shares::{Kind, Shares, Snapshot, Target, Visibility};
        use crate::room::Members;

        #[derive(serde::Deserialize)]
        struct StagingAccount {
            org: String,
            token: String,
        }
        let account = |var: &str| -> StagingAccount {
            let path = std::env::var_os(var).expect("private test-mode account file");
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
        };
        let host = account("YOKE_STAGING_SHARE_HOST_FILE");
        let reader = account("YOKE_STAGING_SHARE_READER_FILE").token;
        let shots = PathBuf::from(
            std::env::var_os("YOKE_STAGING_SHARE_SCREENSHOTS").expect("screenshot folder"),
        );
        let base = relay::STAGING_RELAY;
        let http = ureq::AgentBuilder::new()
            .timeout(std::time::Duration::from_secs(30))
            .build();
        let d = tempfile::tempdir().unwrap();
        let mut r = rooms(d.path());
        r.relay = base.into();
        let host_token = host.token.clone();
        r.token = Arc::new(move |_| Ok(host_token.clone()));
        r.bridge.store().save_projects(&[project("p")]).unwrap();
        let (room, api) = r
            .item_share_room_with("p", true, &|| true, || Ok(Some(host.org)))
            .expect("create disposable staging item-share room")
            .unwrap();

        struct Cleanup<'a>(&'a Rooms, &'a room::Room);
        impl Drop for Cleanup<'_> {
            fn drop(&mut self) {
                let removed = relay::delete_room(&self.1.relay, &self.0.token, &self.1.room);
                if let Err(error) = removed {
                    if std::thread::panicking() {
                        eprintln!("Could not remove the disposable staging room: {error}");
                    } else {
                        panic!("Could not remove the disposable staging room: {error}");
                    }
                }
            }
        }
        let cleanup = Cleanup(&r, &room);
        assert!(room.item_shares_only);

        let shares = Shares::new(d.path().to_path_buf());
        let task = Target {
            kind: Kind::Task,
            id: "staging-task".into(),
        };
        let reply = Target {
            kind: Kind::Message,
            id: "staging-reply".into(),
        };
        let task_snapshot = Snapshot {
            kind: task.kind,
            id: task.id.clone(),
            title: "One shared task".into(),
            text: "Anyone with this link can read this staging task.".into(),
            who: Vec::new(),
            preview: None,
            host: None,
            names: Vec::new(),
            more: Default::default(),
        };
        let reply_snapshot = Snapshot {
            kind: reply.kind,
            id: reply.id.clone(),
            title: "One members-only reply".into(),
            text: "Only admitted project members can read this staging reply.".into(),
            who: Vec::new(),
            preview: None,
            host: None,
            names: Vec::new(),
            more: Default::default(),
        };
        let public = shares
            .create(
                "p",
                &task,
                &task_snapshot,
                Visibility::Anyone,
                false,
                &room,
                &api,
                &|| true,
            )
            .expect("publish the public task");
        let members = shares
            .create(
                "p",
                &reply,
                &reply_snapshot,
                Visibility::Members,
                false,
                &room,
                &api,
                &|| true,
            )
            .expect("publish the members-only reply");

        // The relay's read of a link, as the shared page makes it, with an optional sign-in.
        let read = |link: &str, token: Option<&str>| -> (u16, serde_json::Value) {
            let url = tauri::Url::parse(link).unwrap();
            let parts: Vec<&str> = url.path().trim_matches('/').split('/').collect();
            assert_eq!(parts.len(), 3, "a /s/ROOM/ITEM link");
            let mut request = http.get(&format!(
                "{base}/api/rooms/{}/shares/{}",
                parts[1], parts[2]
            ));
            if let Some(token) = token {
                request = request.set("Authorization", &format!("Bearer {token}"));
            }
            match request.call() {
                Ok(response) => (response.status(), response.into_json().unwrap()),
                Err(ureq::Error::Status(code, response)) => {
                    (code, response.into_json().unwrap_or_default())
                }
                Err(error) => panic!("staging relay unreachable: {error}"),
            }
        };
        let status = |link: &str, token: Option<&str>| read(link, token).0;
        let error = |link: &str, token: Option<&str>| read(link, token).1["error"].clone();

        assert_eq!(
            status(&public.url, None),
            200,
            "anyone reads the public link"
        );
        assert_eq!(
            status(&members.url, None),
            401,
            "a members link needs sign-in"
        );
        let (code, body) = read(&members.url, Some(&host.token));
        assert_eq!(
            (code, body["member"].as_bool()),
            (200, Some(true)),
            "the host reads it"
        );

        // Before the host admits them, a signed-in person is not a member.
        let (_, invite) = api.invite(RoomRole::Viewer).unwrap();
        let joined: serde_json::Value = http
            .post(&format!("{base}/api/rooms/{}/redeem", room.room))
            .set("Authorization", &format!("Bearer {reader}"))
            .send_json(serde_json::json!({"invite": invite}))
            .expect("redeem the invite")
            .into_json()
            .unwrap();
        assert_eq!(status(&members.url, Some(&reader)), 403);
        assert_eq!(error(&members.url, Some(&reader)), "not_member");
        let (code, body) = read(&public.url, Some(&reader));
        assert_eq!(code, 200, "outsiders still read public links");
        assert_ne!(body["member"].as_bool(), Some(true), "as outsiders");

        api.admit(joined["member"].as_str().unwrap()).unwrap();
        let (code, body) = read(&members.url, Some(&reader));
        assert_eq!(
            (code, body["member"].as_bool()),
            (200, Some(true)),
            "an admitted member reads it"
        );

        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let browser = |state: &str| {
            let manifest = d.path().join("browser-links.json");
            crate::setup::write_private(
                &manifest,
                &serde_json::json!({
                    "state": state, "origin": base,
                    "publicLink": public.url, "publicTitle": task_snapshot.title, "publicText": task_snapshot.text,
                    "memberLink": members.url, "memberText": reply_snapshot.text,
                }),
            )
            .unwrap();
            std::process::Command::new("node")
                .arg(root.join("dev/itemShareStagingLinks.check.mjs"))
                .arg(&manifest)
                .arg(&shots)
                .current_dir(root)
                .status()
                .expect("run signed-out Chromium")
                .success()
        };
        let live = browser("live");

        shares
            .revoke("p", &task, &room, &api)
            .expect("revoke the public link");
        shares
            .revoke("p", &reply, &room, &api)
            .expect("revoke the members link");
        for link in [&public.url, &members.url] {
            assert_eq!(status(link, None), 404, "a revoked link reads nothing");
            assert_eq!(status(link, Some(&host.token)), 404);
            assert_eq!(status(link, Some(&reader)), 404);
        }
        let revoked = browser("revoked");
        assert!(
            live,
            "signed-out Chromium saw the public item and the members sign-in"
        );
        assert!(
            revoked,
            "signed-out Chromium saw both links unavailable after Revoke"
        );
        drop(cleanup);
    }

    /// A relay stand-in that makes invite `i1`, answering `email` with it, and answers being asked
    /// to email it with `sent`. Its address, and each request it got, whole.
    fn mailing_relay(
        email: serde_json::Value,
        sent: &'static str,
    ) -> (String, Arc<Mutex<Vec<String>>>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let kept = Arc::clone(&asked);
        std::thread::spawn(move || {
            for tcp in l.incoming() {
                let mut tcp = tcp.unwrap();
                let request = read_whole(&mut tcp);
                let reply = if request.contains("/invites HTTP") {
                    let role = if request.contains(r#""viewer""#) {
                        "viewer"
                    } else {
                        "owner"
                    };
                    let made = serde_json::json!({"id": "i1", "secret": "s3cret", "role": role, "email": email});
                    json_reply("201 Created", &made.to_string())
                } else if request.starts_with("DELETE ")
                    && kept.lock().unwrap().iter().any(|q| {
                        q.starts_with("DELETE ") && q.lines().next() == request.lines().next()
                    })
                {
                    json_reply("404 Not Found", r#"{"error":"no_invite"}"#)
                } else if !request.contains("/invite-email HTTP") {
                    json_reply("200 OK", "{}")
                } else {
                    json_reply(sent, &format!(r#"{{"sent":{}}}"#, sent == SENT))
                };
                kept.lock().unwrap().push(request);
                let _ = std::io::Write::write_all(&mut tcp, reply.as_bytes());
            }
        });
        (base, asked)
    }

    /// Rooms hosting project `p` on the relay at `base`, with no connection running.
    fn hosting(dir: &Path, base: &str) -> Rooms {
        let mut r = rooms(dir);
        r.relay = base.into();
        r.token = Arc::new(|_| Ok("fake-clerk-token".into()));
        r.halted.store(true, Ordering::SeqCst);
        HostRoom::new(dir, room::new_room("p", base, ROOM, "org_1", 0)).unwrap();
        r.create("p").unwrap();
        r
    }

    /// The lines of the link log in `dir`, and its whole text.
    fn link_log(dir: &Path) -> (Vec<serde_json::Value>, String) {
        let text = std::fs::read_to_string(dir.join(LINK_LOG)).unwrap_or_default();
        let lines = text.lines().map(|l| serde_json::from_str(l).unwrap());
        (lines.collect(), text)
    }

    const ADA: &str = "ada@example.com";
    const SENT: &str = "200 OK";
    const NOT_EMAILED: &str = "Yoke couldn't email the invite, so its link was turned off. You can send a new one yourself.";

    /// What the link log in `dir` says was done, in order.
    fn link_actions(dir: &Path) -> Vec<String> {
        let lines = link_log(dir).0;
        let action = |l: &serde_json::Value| l["action"].as_str().unwrap().to_string();
        lines.iter().map(action).collect()
    }

    #[test]
    fn an_emailed_invite_hands_the_relay_no_key_and_is_logged_without_address_or_link() {
        let d = tempfile::tempdir().unwrap();
        let (base, asked) = mailing_relay(true.into(), SENT);
        let r = hosting(d.path(), &base);
        let id = r
            .invite_by_email(
                "p",
                ADA,
                Some("yoke-7k2.6"),
                Some("login-flow-2"),
                RoomRole::Owner,
                "Site",
                || false,
            )
            .unwrap();
        assert_eq!(id, "i1");
        let asked = asked.lock().unwrap();
        assert_eq!(asked.len(), 2);
        assert!(asked[0].starts_with(&format!("POST /api/rooms/{ROOM}/invites HTTP")));
        assert!(
            !asked[0].contains("ada"),
            "the relay hasn't said it can email yet"
        );
        assert!(asked[1].starts_with(&format!("POST /api/rooms/{ROOM}/invite-email HTTP")));
        let body: serde_json::Value =
            serde_json::from_str(asked[1].split_once("\r\n\r\n").unwrap().1).unwrap();
        let link = body["link"].as_str().unwrap();
        assert!(link.contains("i=s3cret") && link.contains("b=yoke-7k2.6&c=login-flow-2"));
        assert_eq!(
            body,
            serde_json::json!({"to": ADA, "link": link, "project": "Site"})
        );
        let key = r
            .with("p", |h, _, _| (Ok(h.room.key.clone()), Vec::new()))
            .unwrap();
        assert!(!key.is_empty() && asked.iter().all(|a| !a.contains(&key)));
        let (lines, text) = link_log(d.path());
        assert_eq!(lines.len(), 1);
        for (field, is) in [
            ("project", "p"),
            ("action", "email"),
            ("link", "i1"),
            ("role", "owner"),
            ("undo", "withdraw the invite"),
        ] {
            assert_eq!(lines[0][field], is, "{field}");
        }
        for never in ["ada", "s3cret", "join/"] {
            assert!(!text.contains(never), "{never}");
        }
    }

    #[test]
    fn no_address_goes_to_a_relay_that_cant_email_or_once_everything_stopped_and_the_invite_is_withdrawn(
    ) {
        for (email, stopped) in [
            (false.into(), false),
            // A relay from before it could say so.
            (serde_json::Value::Null, false),
            (true.into(), true),
        ] {
            let d = tempfile::tempdir().unwrap();
            let (base, asked) = mailing_relay(email, SENT);
            let r = hosting(d.path(), &base);
            let refused =
                r.invite_by_email("p", ADA, None, None, RoomRole::Owner, "Site", || stopped);
            assert_eq!(refused.err().as_deref(), Some(NOT_EMAILED));
            let asked = asked.lock().unwrap();
            assert_eq!(asked.len(), 2, "the invite, then its withdrawal");
            assert!(asked[1].starts_with(&format!("DELETE /api/rooms/{ROOM}/invites/i1 HTTP")));
            assert!(asked.iter().all(|a| !a.contains("ada")));
            assert_eq!(link_actions(d.path()), ["withdraw"]);
        }
    }

    #[test]
    fn an_email_the_relay_didnt_confirm_is_logged_as_that_and_its_invite_withdrawn() {
        let d = tempfile::tempdir().unwrap();
        let (base, asked) = mailing_relay(true.into(), "502 Bad Gateway");
        let r = hosting(d.path(), &base);
        let refused = r.invite_by_email("p", ADA, None, None, RoomRole::Owner, "Site", || false);
        assert_eq!(refused.err().as_deref(), Some(NOT_EMAILED));
        let asked = asked.lock().unwrap();
        assert_eq!(asked.len(), 3);
        assert!(asked[2].starts_with(&format!("DELETE /api/rooms/{ROOM}/invites/i1 HTTP")));
        assert_eq!(link_actions(d.path()), ["email_unconfirmed", "withdraw"]);
        assert_eq!(link_log(d.path()).0[0]["undo"], "withdraw the invite");
    }

    #[test]
    fn an_invite_that_was_neither_emailed_nor_withdrawn_says_its_link_still_works() {
        let d = tempfile::tempdir().unwrap();
        let (base, _seen) = relay_routes(|line| match line {
            l if l.contains("/invites HTTP") => json_reply(
                "201 Created",
                r#"{"id":"i1","secret":"s3cret","role":"owner"}"#,
            ),
            _ => json_reply("500 Internal Server Error", "{}"),
        });
        let r = hosting(d.path(), &base);
        let refused = r.invite_by_email("p", ADA, None, None, RoomRole::Owner, "Site", || false);
        assert_eq!(
            refused.err().as_deref(),
            Some("Yoke couldn't email the invite, or turn off its link, which works for up to 7 days. Revoke all links, under Invite history, turns it off.")
        );
        assert!(link_actions(d.path()).is_empty(), "nothing was withdrawn");
    }

    #[test]
    fn an_unconfirmed_email_whose_invite_was_used_all_the_same_counts_as_sent() {
        let d = tempfile::tempdir().unwrap();
        let (base, _) = mailing_relay(true.into(), "502 Bad Gateway");
        let r = hosting(d.path(), &base);
        // Asked just before the send: by the time the relay answers, someone used the invite.
        let used = || {
            let used = r.with("p", |h, _, _| {
                (Ok(crate::room::tests::use_link_token(h, "i1")), Vec::new())
            });
            assert_eq!(used, Ok(true));
            false
        };
        let sent = r.invite_by_email("p", ADA, None, None, RoomRole::Owner, "Site", used);
        assert_eq!(sent.as_deref(), Ok("i1"));

        r.with("p", |h, _, _| {
            let asked = serde_json::from_str(&join_request("user_x", "s_own", 1)).unwrap();
            let before = h.answers();
            assert!(h.set_requests(vec![asked], before));
            (Ok(()), Vec::new())
        })
        .unwrap();
        let joined = || {
            let member = Member {
                id: "user_x".into(),
                ..Member::default()
            };
            r.with("p", |h, _, _| {
                h.room.members.push(member);
                // Joining used the invite up, and the relay lists the request no more.
                crate::room::tests::use_requester_invite(h, "i1");
                let before = h.answers();
                assert!(h.set_requests(Vec::new(), before));
                (Ok(()), Vec::new())
            })
            .unwrap();
            false
        };
        assert_eq!(r.admit_request("p", "user_x", "Site", joined), Ok(()));
    }

    /// Admit user_x on a relay that says it can email, answering the send with `email` and the
    /// invite's withdrawal with `drop`: Admit's answer, whether the request waits on the host
    /// again, and what was asked of the relay after the invite was made.
    fn admit(email: &'static str, drop: &'static str) -> (Option<String>, bool, Vec<String>) {
        let d = tempfile::tempdir().unwrap();
        let (base, seen) = relay_routes(move |line| match line {
            l if l.contains("/invites HTTP") => json_reply(
                "201 Created",
                r#"{"id":"i1","secret":"s3cret","role":"viewer","email":true}"#,
            ),
            l if l.contains("/invite-email HTTP") => {
                json_reply(email, &format!(r#"{{"sent":{}}}"#, email == SENT))
            }
            l if l.starts_with("DELETE ") => json_reply(drop, "{}"),
            _ => json_reply("200 OK", "{}"),
        });
        let r = hosting(d.path(), &base);
        r.with("p", |h, _, _| {
            let asked = serde_json::from_str(&join_request("user_x", "s_own", 1)).unwrap();
            let before = h.answers();
            assert!(h.set_requests(vec![asked], before));
            (Ok(()), Vec::new())
        })
        .unwrap();
        let refused = r.admit_request("p", "user_x", "Site", || false).err();
        let open = r
            .with("p", |h, _, _| {
                (Ok(h.requester_invite("user_x").is_none()), Vec::new())
            })
            .unwrap();
        (refused, open, seen.try_iter().skip(2).collect())
    }

    #[test]
    fn an_admit_whose_invite_isnt_emailed_withdraws_it_and_opens_the_request_again() {
        let send = format!("POST /api/rooms/{ROOM}/invite-email HTTP/1.1");
        let withdraw = format!("DELETE /api/rooms/{ROOM}/invites/i1 HTTP/1.1");
        let reopen = format!("PATCH /api/rooms/{ROOM}/join-requests/user_x HTTP/1.1");
        assert_eq!(admit(SENT, SENT), (None, false, vec![send.clone()]));
        let words = "Yoke couldn't email them the invite, so its link was turned off and their request is open again. You can send a new one yourself.";
        assert_eq!(
            admit("502 Bad Gateway", SENT),
            (
                Some(words.into()),
                true,
                vec![send.clone(), withdraw.clone(), reopen]
            )
        );
        let words = "Yoke couldn't email them the invite, or open their request again. Press Undo beside their name to try again.";
        assert_eq!(
            admit("502 Bad Gateway", "500 Internal Server Error"),
            (Some(words.into()), false, vec![send, withdraw])
        );
    }

    #[test]
    fn a_failed_admit_leaves_what_the_host_answered_while_it_was_sending() {
        use room::JoinStatus::{Dismissed, Invited, Open};
        let since: [(&[&str], _, _); 3] = [
            (&["dismiss"], Dismissed, None),
            (&["uninvite"], Open, None),
            (&["uninvite", "admit"], Invited, Some("i2")),
        ];
        for (acts, status, invite) in since {
            let d = tempfile::tempdir().unwrap();
            let sends = std::sync::atomic::AtomicUsize::new(0);
            let made = std::sync::atomic::AtomicUsize::new(0);
            let (base, _seen) = relay_routes(move |line| match line {
                l if l.contains("/invites HTTP") => {
                    let n = made.fetch_add(1, Ordering::SeqCst) + 1;
                    let i = format!(
                        r#"{{"id":"i{n}","secret":"s3cret{n}","role":"viewer","email":true}}"#
                    );
                    json_reply("201 Created", &i)
                }
                // The newer Admit's email goes first; the older one's then fails.
                l if l.contains("/invite-email HTTP") => {
                    if acts.contains(&"admit") && sends.fetch_add(1, Ordering::SeqCst) == 0 {
                        json_reply("200 OK", r#"{"sent":true}"#)
                    } else {
                        json_reply("502 Bad Gateway", "{}")
                    }
                }
                _ => json_reply("200 OK", "{}"),
            });
            let r = hosting(d.path(), &base);
            r.with("p", |h, _, _| {
                let asked = serde_json::from_str(&join_request("user_x", "s_own", 1)).unwrap();
                let before = h.answers();
                assert!(h.set_requests(vec![asked], before));
                (Ok(()), Vec::new())
            })
            .unwrap();
            // Asked once the invite is made and the room is free, before its email is answered.
            let answered = || {
                for act in acts {
                    match *act {
                        "admit" => r.admit_request("p", "user_x", "Site", || false),
                        act => r.answer_request("p", "user_x", act),
                    }
                    .unwrap();
                }
                false
            };
            let refused = r.admit_request("p", "user_x", "Site", answered).err();
            let now = r
                .with("p", |h, _, _| {
                    let status = h.requests()[0].status;
                    (Ok((status, h.requester_invite("user_x"))), Vec::new())
                })
                .unwrap();
            assert_eq!(now, (status, invite.map(String::from)), "{acts:?}");
            assert_eq!(
                refused.as_deref(),
                Some("Yoke couldn't email them the first invite, and its link is off. What you answered since stands."),
                "{acts:?}"
            );
            let log = std::fs::read_to_string(d.path().join(REQUEST_LOG)).unwrap();
            assert_eq!(log.lines().count(), 1 + acts.len(), "{acts:?}: {log}");
        }
    }

    #[test]
    fn a_failed_admit_whose_invite_someone_else_used_opens_the_request_again() {
        let d = tempfile::tempdir().unwrap();
        let (base, _) = mailing_relay(true.into(), "502 Bad Gateway");
        let r = hosting(d.path(), &base);
        r.with("p", |h, _, _| {
            let asked = serde_json::from_str(&join_request("user_x", "s_own", 1)).unwrap();
            let before = h.answers();
            assert!(h.set_requests(vec![asked], before));
            (Ok(()), Vec::new())
        })
        .unwrap();
        let used = || {
            r.with("p", |h, _, _| {
                crate::room::tests::use_requester_invite(h, "i1");
                (Ok(()), Vec::new())
            })
            .unwrap();
            false
        };
        let refused = r.admit_request("p", "user_x", "Site", used).err();
        assert_eq!(refused.as_deref(), Some(REQUESTER_NOT_EMAILED));
        let status = r.with("p", |h, _, _| (Ok(h.requests()[0].status), Vec::new()));
        assert_eq!(status, Ok(room::JoinStatus::Open));
    }

    #[test]
    fn a_links_length_goes_to_the_relay_and_each_change_is_logged_with_the_length_it_had() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let kept = Arc::clone(&asked);
        std::thread::spawn(move || {
            for tcp in l.incoming() {
                let mut tcp = tcp.unwrap();
                let request = read_whole(&mut tcp);
                let reply = if request.starts_with("POST ") {
                    let made = serde_json::json!({"id": "l1", "secret": "s3cret", "role": "viewer", "reusable": true, "created": 4_000_000_000_000u64 - 604_800_000, "expires": 4_000_000_000_000u64});
                    json_reply("201 Created", &made.to_string())
                } else if request.starts_with("PATCH ") && request.contains(r#""lasts":null"#) {
                    json_reply("200 OK", r#"{"id":"l1","expires":null}"#)
                } else if request.starts_with("PATCH ") {
                    json_reply("200 OK", r#"{"id":"l1","expires":4000000000001}"#)
                } else {
                    json_reply("200 OK", r#"{"invites":[]}"#)
                };
                kept.lock().unwrap().push(request);
                let _ = std::io::Write::write_all(&mut tcp, reply.as_bytes());
            }
        });
        let d = tempfile::tempdir().unwrap();
        let r = hosting(d.path(), &base);
        let week = 604_800_000;
        let made = r.link("p", RoomRole::Viewer, Some(week)).unwrap();
        assert_eq!(made.expires, Some(4_000_000_000_000));
        assert_eq!(
            r.link_lasts("p", "l1", Some(86_400_000)).unwrap(),
            Some(4_000_000_000_001)
        );
        assert_eq!(r.link_lasts("p", "l1", None).unwrap(), None);
        let asked = asked.lock().unwrap();
        let body = |q: &String| q.split("\r\n\r\n").nth(1).unwrap_or_default().to_string();
        assert!(
            body(&asked[0]).contains(r#""lasts":604800000"#),
            "{}",
            asked[0]
        );
        assert!(asked[1].starts_with(&format!("PATCH /api/rooms/{ROOM}/invites/l1 HTTP")));
        assert!(body(&asked[1]).contains(r#""lasts":86400000"#));
        let lines = link_log(d.path()).0;
        let undo: Vec<_> = lines
            .iter()
            .map(|l| (l["action"].as_str(), l["undo"].as_str()))
            .collect();
        assert_eq!(
            undo,
            [
                (Some("create"), Some("revoke the link")),
                (Some("lasts"), Some("set it to last 1 week again")),
                (Some("lasts"), Some("set it to last 1 day again")),
            ]
        );
        assert!(lines
            .iter()
            .all(|l| l["link"] == "l1" && l["role"] == "viewer"));
        assert!(!link_log(d.path()).1.contains("s3cret"));
    }

    #[test]
    fn revoking_all_links_logs_each_one_closed_and_says_when_one_could_not_be() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let kept = Arc::clone(&asked);
        let refused = Arc::new(AtomicBool::new(false));
        let refuse = Arc::clone(&refused);
        std::thread::spawn(move || {
            for tcp in l.incoming() {
                let mut tcp = tcp.unwrap();
                let request = read_whole(&mut tcp);
                let invite = |id: &str, reusable: bool, used: bool| serde_json::json!({"id": id, "role": "viewer", "reusable": reusable, "used": used});
                let reply = if request.starts_with("POST ") {
                    let made = serde_json::json!({"id": "i1", "secret": "s3cret", "role": "viewer", "email": false});
                    json_reply("201 Created", &made.to_string())
                } else if request.starts_with("GET ") {
                    let list = serde_json::json!({"invites": [
                        invite("i1", false, false),
                        invite("stray", true, false),
                        invite("bad", false, false),
                        invite("used", false, true),
                    ]});
                    json_reply("200 OK", &list.to_string())
                } else if request.contains("/invites/bad ") && !refuse.swap(true, Ordering::SeqCst)
                {
                    json_reply("500 Internal Server Error", "{}")
                } else {
                    json_reply("200 OK", "{}")
                };
                kept.lock().unwrap().push(request);
                let _ = std::io::Write::write_all(&mut tcp, reply.as_bytes());
            }
        });
        let d = tempfile::tempdir().unwrap();
        let r = hosting(d.path(), &base);
        r.invite("p", None, None, RoomRole::Viewer, None).unwrap();
        let failed = r.revoke_all_links("p").unwrap_err();
        // The relay's failure, in plain words: no raw status on screen.
        assert!(
            failed.starts_with("Sharing didn't work just now."),
            "{failed}"
        );
        assert!(refused.load(Ordering::SeqCst));
        let deleted: Vec<String> = asked
            .lock()
            .unwrap()
            .iter()
            .filter(|q| q.starts_with("DELETE "))
            .map(|q| {
                q.split_whitespace()
                    .nth(1)
                    .unwrap()
                    .rsplit('/')
                    .next()
                    .unwrap()
                    .into()
            })
            .collect();
        let mut deleted = deleted;
        deleted.sort_unstable();
        assert_eq!(
            deleted,
            ["bad", "i1", "stray"],
            "it tried the rest after one failed"
        );
        let lines = link_log(d.path()).0;
        let mut logged: Vec<_> = lines
            .iter()
            .map(|x| {
                let s = |k: &str| x[k].as_str().unwrap().to_string();
                (s("link"), s("action"), s("undo"))
            })
            .collect();
        logged.sort_unstable();
        let line = |l: &str, a: &str, u: &str| (l.to_string(), a.to_string(), u.to_string());
        assert_eq!(
            logged,
            [
                line("i1", "invite", "withdraw the invite"),
                line("i1", "withdraw", "invite them again"),
                line("stray", "revoke", "create a new link for this role"),
            ]
        );
        // This relay keeps listing all three and now takes every close: each is dropped there
        // again and counted by kind.
        let again = r.revoke_all_links("p").unwrap();
        assert_eq!(
            again,
            RevokedAll {
                links: 1,
                invites: 2
            }
        );
    }

    #[test]
    fn withdrawing_an_invite_drops_it_on_the_relay_and_logs_it_once() {
        let d = tempfile::tempdir().unwrap();
        let (base, asked) = mailing_relay(true.into(), SENT);
        let r = hosting(d.path(), &base);
        let id = r
            .invite_by_email("p", ADA, None, None, RoomRole::Owner, "Site", || false)
            .unwrap();
        assert!(!r.revoke_link("p", &id).unwrap(), "nobody had used it");
        // One already withdrawn: the relay says it's gone, and there is nothing to log.
        r.revoke_link("p", &id).unwrap();
        let asked = asked.lock().unwrap();
        assert_eq!(asked.len(), 4);
        assert!(asked[2].starts_with(&format!("DELETE /api/rooms/{ROOM}/invites/i1 HTTP")));
        let lines = link_log(d.path()).0;
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[1]["action"], "withdraw");
        assert_eq!(lines[1]["link"], "i1");
        assert_eq!(lines[1]["undo"], "invite them again");
        let tokens = r
            .with("p", |h, _, _| {
                (Ok(crate::room::tests::link_token_count(h)), Vec::new())
            })
            .unwrap();
        assert_eq!(tokens, 0, "its link's token is forgotten");
    }

    #[test]
    fn revoking_a_listed_link_the_room_has_no_record_of_drops_it_on_the_relay() {
        let d = tempfile::tempdir().unwrap();
        let (base, asked) = mailing_relay(true.into(), SENT);
        let r = hosting(d.path(), &base);
        assert!(!r.revoke_link("p", "stray").unwrap());
        let asked = asked.lock().unwrap();
        assert_eq!(asked.len(), 1);
        assert!(asked[0].starts_with(&format!("DELETE /api/rooms/{ROOM}/invites/stray HTTP")));
        let lines = link_log(d.path()).0;
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0]["action"], "revoke");
        assert_eq!(lines[0]["link"], "stray");
    }

    #[test]
    fn an_emailed_link_is_shaped_as_the_relay_takes_it() {
        #[derive(serde::Deserialize)]
        struct Emailed {
            relay: String,
            bead: Option<String>,
            canvas: Option<String>,
            role: String,
            project: String,
            link: String,
        }
        let links: Vec<Emailed> =
            serde_json::from_str(include_str!("../../test-fixtures/emailed-links.json")).unwrap();
        for l in links {
            let d = tempfile::tempdir().unwrap();
            let room = room::new_room("p", &l.relay, ROOM, "org_1", 0);
            let mut h = HostRoom::new(d.path(), room).unwrap();
            let role = RoomRole::parse(&l.role).unwrap();
            let (bead, canvas) = (l.bead.as_deref(), l.canvas.as_deref());
            let made = keyless_link(&mut h, "i1", "abc_-1", bead, canvas, role, &l.project);
            let made = made.unwrap();
            let token = crate::guest::parse_link(&made, "").unwrap().token.unwrap();
            assert_eq!(
                made,
                l.link.replace("{room}", ROOM).replace("{token}", &token)
            );
        }
    }

    #[test]
    fn the_stop_halts_rooms_keeps_them_readable_and_resume_connects_them_again() {
        use crate::stop::Halt;
        let d = tempfile::tempdir().unwrap();
        let r = rooms(d.path());
        let p = r
            .bridge
            .store()
            .add_project(
                "P",
                "/f",
                KitchenRef {
                    host: "local".into(),
                    name: "k".into(),
                },
            )
            .unwrap();
        HostRoom::new(d.path(), room::new_room(&p.id, NOWHERE, "r", "t", 0)).unwrap();
        r.create(&p.id).unwrap();
        assert!(r.running(&p.id));
        r.halt();
        assert!(!r.running(&p.id), "its connection's stop flag is set");
        let v = r.view(&p.id).expect("the room is kept and still readable");
        assert!(!v.online);
        // A launch while stopped, or a start racing the stop, connects nothing.
        r.connect_saved();
        assert!(!r.running(&p.id));
        r.settle();
        r.resume();
        assert!(r.running(&p.id), "Resume connects the saved room again");
        assert!(
            room::path(d.path(), &p.id).exists(),
            "the room was never deleted"
        );
        r.halt();
    }

    #[test]
    fn a_deleted_room_is_forgotten_here_whether_live_or_saved() {
        let d = tempfile::tempdir().unwrap();
        let r = rooms(d.path());
        let p = r
            .bridge
            .store()
            .add_project(
                "P",
                "/f",
                KitchenRef {
                    host: "local".into(),
                    name: "k".into(),
                },
            )
            .unwrap();
        HostRoom::new(
            d.path(),
            room::new_room(&p.id, NOWHERE, "live-room", "t", 0),
        )
        .unwrap();
        r.create(&p.id).unwrap();
        HostRoom::new(d.path(), room::new_room("Q", NOWHERE, "saved-room", "t", 0)).unwrap();
        HostRoom::new(d.path(), room::new_room("K", NOWHERE, "kept-room", "t", 0)).unwrap();
        assert_eq!(r.here().len(), 3);
        let (q_members, k_members) = (kept_members(d.path(), "Q"), kept_members(d.path(), "K"));

        r.forget("live-room");
        assert!(!r.running(&p.id), "its connection stops");
        assert!(r.view(&p.id).is_none());
        assert!(!room::path(d.path(), &p.id).exists());
        let told = crate::node_server::told(d.path());
        r.forget("saved-room");
        assert_eq!(crate::node_server::told(d.path()), told + 1);
        assert!(!room::path(d.path(), "Q").exists());
        assert!(!q_members.exists(), "its member-list read goes with it");
        r.forget("no-such-room");
        assert!(room::path(d.path(), "K").exists(), "another room is kept");
        assert!(k_members.exists(), "and its member-list read");
        // Its project can open a new room.
        assert_eq!(r.here().into_values().collect::<Vec<_>>(), ["K"]);

        // The room's own thread took the 4005 first and closed it: the delete still stops it.
        HostRoom::new(
            d.path(),
            room::new_room(&p.id, NOWHERE, "second-room", "t", 0),
        )
        .unwrap();
        r.create(&p.id).unwrap();
        let (old, _, _) = r.live(&p.id).unwrap();
        old.lock().unwrap().close().unwrap();
        r.forget("second-room");
        assert!(
            !r.running(&p.id),
            "a room closed by its thread is stopped too"
        );
        // A late second close of that room leaves the project's next room alone.
        HostRoom::new(
            d.path(),
            room::new_room(&p.id, NOWHERE, "third-room", "t", 0),
        )
        .unwrap();
        old.lock().unwrap().close().unwrap();
        assert!(
            room::path(d.path(), &p.id).exists(),
            "the newer room's record is kept"
        );
    }

    #[test]
    fn closing_a_room_that_isnt_running_keeps_any_token_it_couldnt_use() {
        let d = tempfile::tempdir().unwrap();
        let r = rooms(d.path());
        HostRoom::new(d.path(), room::new_room("P", NOWHERE, "r", "t", 0)).unwrap();
        assert!(r.close("P", true, &shares(d.path())).is_err());
        assert!(room::path(d.path(), "P").exists(), "the relay wasn't told");
        std::fs::write(room::path(d.path(), "P"), "{ torn").unwrap();
        assert!(r.close("P", true, &shares(d.path())).is_err());
        assert!(
            room::path(d.path(), "P").exists(),
            "a removed project's unreadable record waits"
        );
        r.close("P", false, &shares(d.path())).unwrap();
        assert!(
            !room::path(d.path(), "P").exists(),
            "the host's confirmed forget"
        );
        r.close("P", false, &shares(d.path())).unwrap();
    }

    /// A member-list read kept for `project`, as the host's app writes one.
    fn kept_members(dir: &Path, project: &str) -> PathBuf {
        let file = room::members_path(dir, project);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "{}").unwrap();
        file
    }

    fn shares(dir: &Path) -> crate::item_shares::Shares {
        crate::item_shares::Shares::new(dir.to_path_buf())
    }

    #[test]
    fn forgetting_an_unreadable_room_turns_off_its_item_links_first() {
        use crate::item_shares::{Kind, Snapshot, Target, Visibility};
        let d = tempfile::tempdir().unwrap();
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let asked: Arc<Mutex<Vec<String>>> = Arc::default();
        let kept = Arc::clone(&asked);
        std::thread::spawn(move || {
            for (at, tcp) in l.incoming().enumerate() {
                let mut tcp = tcp.unwrap();
                let request = read_whole(&mut tcp);
                // The link is made, then the first revoke fails and the second lands.
                let status = ["201 Created", "503 Service Unavailable"]
                    .get(at)
                    .unwrap_or(&"204 No Content");
                kept.lock().unwrap().push(request);
                let reply = json_reply(status, "{}");
                let _ = std::io::Write::write_all(&mut tcp, reply.as_bytes());
            }
        });
        let mut r = rooms(d.path());
        r.relay = base.clone();
        r.token = Arc::new(|_| Ok("fake-clerk-token".into()));
        let room = room::new_room("P", &base, ROOM, "org_1", 0);
        let task = Target {
            kind: Kind::Task,
            id: "task-1".into(),
        };
        let snapshot = Snapshot {
            kind: task.kind,
            id: task.id.clone(),
            title: "One task".into(),
            text: "Shared before the room's file broke.".into(),
            who: Vec::new(),
            preview: None,
            host: None,
            names: Vec::new(),
            more: Default::default(),
        };
        let api = relay::Api::with_token(&room, Arc::clone(&r.token));
        shares(d.path())
            .create(
                "P",
                &task,
                &snapshot,
                Visibility::Anyone,
                false,
                &room,
                &api,
                &|| true,
            )
            .unwrap();
        std::fs::create_dir_all(d.path().join("rooms")).unwrap();
        std::fs::write(room::path(d.path(), "P"), "{ torn").unwrap();

        assert!(r.close("P", false, &shares(d.path())).is_err());
        assert!(
            room::path(d.path(), "P").exists(),
            "kept, so Forget can try again"
        );
        assert!(shares(d.path()).get("P", &task, &room).unwrap().is_some());

        let members = kept_members(d.path(), "P");
        r.close("P", false, &shares(d.path())).unwrap();
        assert!(!room::path(d.path(), "P").exists());
        assert!(!members.exists());
        assert!(shares(d.path()).get("P", &task, &room).unwrap().is_none());
        let asked = asked.lock().unwrap();
        assert_eq!(asked.len(), 3);
        assert!(asked[2].starts_with(&format!("DELETE /api/rooms/{ROOM}/shares/")));
        assert!(asked[2].contains("Bearer fake-clerk-token"));
        let (lines, _) = link_log(d.path());
        let revoked = lines.iter().find(|l| l["action"] == "item_revoke").unwrap();
        assert_eq!(revoked["undo"], FORGOT_ROOM);
    }

    #[test]
    fn opening_a_room_resumes_a_saved_one_and_refuses_over_an_unreadable_one() {
        let d = tempfile::tempdir().unwrap();
        let r = rooms(d.path());
        std::fs::create_dir_all(d.path().join("rooms")).unwrap();
        std::fs::write(room::path(d.path(), "BAD"), "{ torn").unwrap();
        assert_eq!(r.create("BAD").err().as_deref(), Some(UNREADABLE));
        // A room saved before Clerk sign-in (a host token, no org) can never reconnect.
        let mut old =
            serde_json::to_value(room::new_room("OLD", NOWHERE, "r", "org_1", 0)).unwrap();
        old.as_object_mut().unwrap().remove("org");
        old["host_token"] = "t".into();
        std::fs::write(room::path(d.path(), "OLD"), old.to_string()).unwrap();
        assert_eq!(r.create("OLD").err().as_deref(), Some(UNREADABLE));
        HostRoom::new(d.path(), room::new_room("P", NOWHERE, "r", "t", 0)).unwrap();
        let v = r.create("P").unwrap();
        assert!(!v.online);
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(room::path(d.path(), "P")).unwrap())
                .unwrap();
        assert_eq!(saved["room"], "r", "the same room, not a new one");
        let stop = r.live.lock().unwrap().get("P").map(|l| Arc::clone(&l.stop));
        stop.unwrap().store(true, Ordering::Relaxed);
    }

    #[test]
    fn launch_leaves_a_room_already_resumed_in_place() {
        let d = tempfile::tempdir().unwrap();
        let r = rooms(d.path());
        let p = r
            .bridge
            .store()
            .add_project(
                "P",
                "/f",
                KitchenRef {
                    host: "local".into(),
                    name: "k".into(),
                },
            )
            .unwrap();
        HostRoom::new(d.path(), room::new_room(&p.id, NOWHERE, "r", "t", 0)).unwrap();
        r.create(&p.id).unwrap();
        let first = r.live(&p.id).unwrap().0;
        r.start_saved(Arc::new(|_: &str| {}), Arc::new(|_: &str| {}));
        let (now, _, _) = r.live(&p.id).unwrap();
        assert!(Arc::ptr_eq(&first, &now));
        r.close(&p.id, true, &shares(d.path())).unwrap_err();
    }

    /// A relay that records whether anything connected to it.
    fn old_relay() -> (String, TcpListener) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        l.set_nonblocking(true).unwrap();
        (format!("http://{}", l.local_addr().unwrap()), l)
    }

    fn untouched(l: &TcpListener) -> bool {
        matches!(l.accept(), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock)
    }

    #[test]
    fn what_an_older_yoke_held_in_private_is_known_for_good_once_its_room_starts() {
        use crate::stop::Halt;
        // Started at launch, or opened later, as when the project list couldn't be read then.
        // And whether that Yoke kept a record of what was private, though not of what it held.
        for (at_launch, kept) in [(true, true), (false, true), (true, false), (false, false)] {
            let d = tempfile::tempdir().unwrap();
            let r = rooms(d.path());
            r.bridge.store().save_projects(&[project("P")]).unwrap();
            let people = Some(vec!["m1".to_string()]);
            let (c, _) = crate::channels::add(d.path(), "P", "Plans", None, people, "Dan").unwrap();
            // As such a Yoke left both files.
            let file = d.path().join("channels/P.json");
            let read = std::fs::read(&file).unwrap();
            let mut channels: serde_json::Value = serde_json::from_slice(&read).unwrap();
            if !kept {
                channels.as_object_mut().unwrap().remove("private");
            }
            channels.as_object_mut().unwrap().remove("settled");
            std::fs::write(&file, channels.to_string()).unwrap();
            let mut room = room::new_room("P", NOWHERE, ROOM, "org_1", 0);
            let held = serde_json::json!({"member": "m1", "id": "a", "text": "x", "channel": c.id});
            room.held.push(serde_json::from_value(held).unwrap());
            std::fs::create_dir_all(d.path().join("rooms")).unwrap();
            let file = room::path(d.path(), "P");
            std::fs::write(&file, serde_json::to_string(&room).unwrap()).unwrap();

            if at_launch {
                r.connect_saved();
            } else {
                r.create("P").unwrap();
            }
            assert!(r.running("P"));
            // Opened, and the app quits before anything else of the room is saved.
            crate::channels::set_people(d.path(), "P", &c.id, None, "Dan").unwrap();
            let again = HostRoom::load(d.path(), "P").unwrap().unwrap();
            let held = &again.room.held[0];
            let known = (held.in_private, held.spell);
            assert_eq!(
                known,
                (true, kept.then_some(0)),
                "at launch {at_launch}, kept {kept}"
            );
            let placed = crate::channels::place_held(
                d.path(),
                "P",
                Some(&c.id),
                held.in_private,
                held.spell,
            );
            let view = crate::channels::view(d.path(), "P").unwrap();
            let host_only = view.host_only.contains_key(&placed.unwrap().unwrap());
            assert_eq!(host_only, !kept, "the host's alone when nothing was kept");

            // The file of a room that runs is its own to write.
            let mut own = std::fs::read(&file).unwrap();
            own.push(b'\n');
            std::fs::write(&file, &own).unwrap();
            r.connect_saved();
            assert_eq!(std::fs::read(&file).unwrap(), own);
            r.halt();
        }
    }

    #[test]
    fn a_saved_room_on_a_relay_this_app_no_longer_uses_is_never_reconnected() {
        let d = tempfile::tempdir().unwrap();
        let (old, l) = old_relay();
        HostRoom::new(d.path(), room::new_room("P", &old, "r", "org_1", 0)).unwrap();
        let (start, close) = saved(d.path(), Ok(Some(vec![project("P")])), NOWHERE);
        assert!(
            start.is_empty() && close.is_empty(),
            "set aside, not started"
        );
        let r = rooms(d.path());
        r.start_saved(Arc::new(|_: &str| {}), Arc::new(|_: &str| {}));
        assert!(r.live("P").is_none());
        assert_eq!(r.create("P").err().as_deref(), Some(UNTRUSTED));
        assert!(r.live("P").is_none(), "opening it doesn't resume it either");
        assert!(
            room::path(d.path(), "P").exists(),
            "kept until the host forgets it"
        );
        let members = kept_members(d.path(), "P");
        r.close("P", false, &shares(d.path())).unwrap();
        assert!(!room::path(d.path(), "P").exists(), "the host's forget");
        assert!(!members.exists());
        assert!(untouched(&l), "the old relay was never called");
    }

    #[test]
    fn a_removed_projects_room_on_an_untrusted_relay_is_forgotten_without_calling_it() {
        let d = tempfile::tempdir().unwrap();
        let (old, l) = old_relay();
        HostRoom::new(d.path(), room::new_room("GONE", &old, "r", "org_1", 0)).unwrap();
        let r = rooms(d.path());
        r.close("GONE", true, &shares(d.path())).unwrap();
        assert!(!room::path(d.path(), "GONE").exists());
        HostRoom::new(d.path(), room::new_room("GONE", &old, "r", "org_1", 0)).unwrap();
        // At launch: the project list no longer has it.
        let k = KitchenRef {
            host: "local".into(),
            name: "k".into(),
        };
        r.bridge.store().add_project("Other", "/f", k).unwrap();
        r.start_saved(Arc::new(|_: &str| {}), Arc::new(|_: &str| {}));
        for _ in 0..50 {
            if !room::path(d.path(), "GONE").exists() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(!room::path(d.path(), "GONE").exists());
        assert!(untouched(&l), "the old relay was never called");
        // Forgotten meanwhile (the host's forget raced the launch close): still fine.
        let h = HostRoom::new(d.path(), room::new_room("GONE", &old, "r", "org_1", 0)).unwrap();
        std::fs::remove_file(room::path(d.path(), "GONE")).unwrap();
        let token: relay::Token = Arc::new(|_| Ok("t".into()));
        shut_saved(NOWHERE, &token, None, h).unwrap();
    }

    #[test]
    fn saved_rooms_of_removed_projects_are_closed_but_never_on_a_bad_project_list() {
        let d = tempfile::tempdir().unwrap();
        for p in ["KEEP", "GONE"] {
            HostRoom::new(
                d.path(),
                room::new_room(p, "http://relay.test", "r", "t", 0),
            )
            .unwrap();
        }
        let ids = |v: &[HostRoom]| v.iter().map(|h| h.room.project.clone()).collect::<Vec<_>>();
        let (start, close) = saved(
            d.path(),
            Ok(Some(vec![project("KEEP")])),
            "http://relay.test",
        );
        assert_eq!(
            (ids(&start), ids(&close)),
            (vec!["KEEP".to_string()], vec!["GONE".to_string()])
        );
        for bad in [Err(std::io::Error::other("torn")), Ok(None)] {
            let (start, close) = saved(d.path(), bad, "http://relay.test");
            assert!(start.is_empty() && close.is_empty());
        }
        assert!(room::path(d.path(), "GONE").exists());
    }
}
