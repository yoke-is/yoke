//! The control room: one per Mac, joined only by its owner's phone (paired by
//! a QR code that carries the room key). The Mac sends every project's agents,
//! board and thread, and what waits on the person (asks); the phone sends back
//! a few commands, which the Mac carries out as the host. The Mac is the
//! authority: it acts only on a `control` frame from its owner's `remote`
//! device, only on the commands below, and on each command id at most once.
//! `stop` stops everything on the Mac, as its own key does; only the Mac resumes.

use crate::agents::PromptRead;
use crate::asks::{self, Ask, Kind, Picked};
use crate::bridge::{AgentState, BridgeError, KitchenBridge};
use crate::channels::{self, View, Written};
use crate::chat::{Event, Role, Threads};
use crate::mention::{handles, mention_key};
use crate::seal::{valid_id, RoomKey, Sender};
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::hash::{Hash, Hasher};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use tungstenite::Message;
use unicode_normalization::char::is_combining_mark;

/// Commands remembered with their answer, so a resent or replayed one is answered, not redone.
const DONE_MAX: usize = 500;
/// Thread events a newly seen project sends; older ones stay on the Mac.
const HISTORY: usize = 30;
/// Events sent on each side of an older message the phone asks for.
const AROUND: usize = 15;
/// The most those come to, in bytes of JSON: sealed they grow by a third, and the relay refuses a
/// frame whose body is over 256 KB.
const AROUND_BYTES: usize = 160 * 1024;
const TICK: Duration = Duration::from_secs(4);
const BACKOFF_MAX: Duration = Duration::from_secs(60);
/// What the phone is told when an agent's screen can't be read before an answer goes.
const UNREAD: &str = "Yoke couldn't read the agent's screen, so nothing was pressed. Try again.";
const DEAD_AFTER: Duration = Duration::from_secs(60);
const PING_EVERY: Duration = Duration::from_secs(20);
/// Looks (about 4 s each) an answered prompt may stay on screen before it is asked again.
const ANSWERED_LOOKS: u8 = 5;
/// Looks (about 4 s each) an answer waits for its ask's project to be read.
const HELD_LOOKS: u8 = 15;
/// The longest the phone's stop waits for the kitchens to answer before it reports.
pub const STOP_REPORT_WAIT: Duration = Duration::from_secs(10);
// The stop waits inside the pump, which pings and watches for a dead relay meanwhile.
const _: () = assert!(STOP_REPORT_WAIT.as_secs() < PING_EVERY.as_secs());
const _: () = assert!(PING_EVERY.as_secs() < DEAD_AFTER.as_secs());

/// The board columns a card can be moved to, and the status each one writes.
const COLUMNS: [(&str, &str, &str); 4] = [
    ("backlog", "open", "Backlog"),
    ("blocked", "blocked", "Blocked"),
    ("in_progress", "in_progress", "In progress"),
    ("done", "closed", "Done"),
];

/// What the control room needs from the Mac. `AppHost` is the real one.
pub trait Host {
    fn inbox(&self) -> Option<serde_json::Value> {
        None
    }
    fn begin_inbox(
        &self,
        _action: crate::phone_inbox::Action,
    ) -> Result<crate::phone_inbox::Pending, String> {
        Err("Update Yoke on the Mac to use its Inbox from this phone.".into())
    }
    /// Refresh an existing window read from the owner's unstored heartbeat.
    fn renew_inbox(&self, _item: &str, _view: &str) {}
    /// Project ids and names.
    fn projects(&self) -> Result<Vec<(String, String)>, String>;
    /// The host's own name, to notice a person @-mentioning them.
    fn name(&self) -> String;
    /// The agents of the project's swarm: the ones `held_prompts` and `press` can reach.
    fn agents(&self, project: &str) -> Result<Vec<AgentState>, String>;
    /// The agents this Mac's own node may be running in each of `projects` that can have one, or
    /// why they couldn't be read. One read answers for them all.
    fn node_agents(
        &self,
        _projects: &[(String, String)],
    ) -> BTreeMap<String, Result<Vec<AgentState>, String>> {
        BTreeMap::new()
    }
    /// The tasks to show: they can be `beads::LIST_GAP` behind what others changed.
    fn beads(&self, project: &str) -> Result<Vec<crate::beads::Bead>, String>;
    /// The tasks as they are now, for a command that decides a write from one.
    fn beads_now(&self, project: &str) -> Result<Vec<crate::beads::Bead>, String>;
    fn thread(&self, project: &str) -> Result<Vec<Event>, String>;
    /// The thread as last recorded, asking no agent for news. Only for a project in `projects`:
    /// its id names the file.
    fn saved_thread(&self, project: &str) -> Result<Vec<Event>, String>;
    /// The project's channels, which one each message is in, and what was written in private.
    fn channels(&self, project: &str) -> Result<(View, Written), String>;
    /// A message from the host to the project's Concierge, `id` being the command's: the same
    /// command again sends nothing more.
    fn send(&self, project: &str, text: &str, id: &str) -> Result<(), String>;
    /// The desktop board's move: status, a comment, and a ticket to the Concierge.
    fn move_card(&self, project: &str, bead: &str, column: &str) -> Result<(), String>;
    /// The desktop board's comment: on the bead, and passed to the Concierge.
    fn comment(&self, project: &str, bead: &str, text: &str) -> Result<(), String>;
    fn screen(&self, project: &str, agent: &str) -> Result<Vec<String>, String>;
    /// The prompts `agents` are held at, past what Yoke clears by itself, each with whether the
    /// project's lead has it (`prompt_route::read`). An answer is checked against `screen`, so it
    /// never meets a key of Yoke's own.
    fn held_prompts(&self, project: &str, agents: &[String]) -> Result<PromptRead, String>;
    /// Press `key` in `agent`'s pane while `expect` is on its screen.
    fn press(&self, project: &str, agent: &str, expect: &str, key: &str) -> Result<(), String>;
    /// Whether everything is stopped.
    fn stopped(&self) -> bool;
    /// The global stop, as the phone asked for it, and where it got within
    /// `STOP_REPORT_WAIT`. It halts this control room too.
    fn stop_all(&self) -> crate::stop::StopState;
}

/// A relay frame as the control room reads and writes it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Wire {
    #[serde(default)]
    pub v: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// `hello`'s room creator: the only person whose phone may send commands.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
}

/// A command from the phone. Any other op, or any other field, is refused.
#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Op {
    Inbox {
        item: String,
        revision: String,
        action: String,
        #[serde(default)]
        text: Option<String>,
        #[serde(default)]
        view: Option<String>,
    },
    Send {
        project: String,
        text: String,
    },
    Move {
        project: String,
        bead: String,
        to: String,
    },
    Answer {
        ask: String,
        #[serde(default)]
        option: Option<usize>,
        #[serde(default)]
        text: Option<String>,
    },
    /// Read one message and what surrounds it. Changes nothing.
    Message {
        project: String,
        message: String,
    },
    /// Stop everything, once its `done` ack has gone out. Braced, so a field is refused.
    Stop {},
}

/// What the Mac tells the phone about one command.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "status")]
pub enum Ack {
    Done,
    /// The ask was answered or went away before this answer arrived.
    AlreadyHandled,
    Refused {
        error: String,
    },
    /// It may have partly happened; final for this id, so it is never done twice.
    Failed {
        error: String,
    },
    /// The message asked for and what surrounds it, oldest first, as `event` frames carry them.
    Found {
        events: Vec<serde_json::Value>,
    },
    /// This Mac doesn't have the message, or keeps it to itself: the phone isn't told which.
    NotHere,
}

/// The control room as kept in app support (`control.json`): the room key is
/// in it, so it is written owner-only and never logged.
#[derive(Clone, Serialize, Deserialize)]
pub struct Record {
    pub relay: String,
    pub room: String,
    pub key: String,
    #[serde(default)]
    pub last_seq: u64,
    #[serde(default)]
    done: VecDeque<(String, Ack)>,
    /// Asks already announced (id, project), so a restart doesn't notify them again.
    #[serde(default)]
    announced: Vec<(String, String)>,
    /// Thread events already looked at, per project.
    #[serde(default)]
    seen: BTreeMap<String, usize>,
    /// The phone asked to stop everything and its ack is recorded; cleared once the stop has
    /// run, so a quit in between still stops at the next launch.
    #[serde(default)]
    stop_pending: bool,
    /// The ids of the phone's stop commands, kept until their report has reached the relay.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    stop_ids: Vec<String>,
    /// Where the stop left the swarms, once it has run and until it reaches the relay: a
    /// dropped socket keeps it for the next connection and for the phone's retry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stop_report: Option<serde_json::Value>,
}

pub fn path(app_dir: &Path) -> PathBuf {
    app_dir.join("control.json")
}

/// Every command the phone had this Mac carry out, one JSON line each, with
/// how to undo it where it can be undone.
pub fn log_path(app_dir: &Path) -> PathBuf {
    app_dir.join("phone-actions.jsonl")
}

pub struct Control {
    pub rec: Record,
    key: RoomKey,
    path: PathBuf,
    /// The room creator, from `hello`.
    owner: Option<String>,
    asks: Vec<Ask>,
    snapshots: BTreeMap<String, u64>,
    inbox_manifest: Option<serde_json::Value>,
    inbox_parts: Vec<String>,
    inbox_jobs: VecDeque<InboxJob>,
    /// Asks sent as open on this connection.
    sent: BTreeSet<String>,
    /// Prompts answered from the phone (id, project, looks left), until their
    /// screen changes: the agent may not have redrawn yet. One still up after
    /// `ANSWERED_LOOKS` looks didn't take the answer, and is asked again.
    answered: Vec<(String, String, u8)>,
    log: PathBuf,
    /// What the log should add about the command being carried out.
    note: Option<serde_json::Value>,
    /// Whether a look has run since launch; until then `asks` is empty, not known.
    looked: bool,
    /// Projects the last look couldn't read.
    unread: Vec<String>,
    /// Answers to asks not seen yet, held until a look could know them (relay
    /// seq, command id, sealed body, looks left); carried out after the commands
    /// that came in meanwhile. `last_seq` stays below them, so a relaunch replays them.
    held: Vec<(Option<u64>, String, String, u8)>,
    /// The highest relay seq handled, which `last_seq` catches up to once nothing is held.
    high: u64,
    /// Unpaired: this room and key are forgotten, and nothing saves them again.
    retired: bool,
}

struct InboxJob {
    seq: Option<u64>,
    id: String,
    plain: Vec<u8>,
    action: crate::phone_inbox::Action,
    running: bool,
    reply: Option<crate::phone_inbox::Pending>,
}

/// One read of every project, taken without holding the control room.
pub struct Look {
    me: String,
    projects: Vec<ProjectLook>,
}

struct ProjectLook {
    id: String,
    name: String,
    agents: Result<Vec<AgentState>, String>,
    /// Every prompt on its agents' screens, those its lead has included.
    prompts: Vec<Ask>,
    beads: Result<Vec<crate::beads::Bead>, String>,
    thread: Option<Vec<Event>>,
    /// Some of its asks couldn't be read, so it keeps the ones it had.
    unread: bool,
}

/// Read every project: agents, the prompt on each blocked agent's screen, the
/// board and the thread. This is the slow part (kitchen, bd, ssh).
pub fn look(host: &dyn Host) -> Option<Look> {
    look_while(host, &|| true)
}

/// `look`, giving up between projects once `go` turns false.
fn look_while(host: &dyn Host, go: &dyn Fn() -> bool) -> Option<Look> {
    let projects = match host.projects() {
        Ok(p) => p,
        Err(e) => {
            eprintln!("yoke: the control room couldn't read the projects: {e}");
            return None;
        }
    };
    let me = host.name().trim().to_string();
    let mut on_node = host.node_agents(&projects);
    let projects = projects
        .into_iter()
        .take_while(|_| go())
        .map(|(id, name)| {
            let agents = host.agents(&id);
            let mut prompts = Vec::new();
            let mut unread = agents.is_err();
            let held = (agents.iter().flatten()).filter(|a| a.blocked.is_some());
            let held: Vec<String> = held.map(|a| a.name.clone()).collect();
            if !held.is_empty() {
                match host.held_prompts(&id, &held) {
                    Ok(read) => {
                        unread |= !read.unread.is_empty();
                        prompts = read.prompts;
                    }
                    Err(_) => unread = true,
                }
            }
            // Both lists or neither: part of them would be a wrong count. A prompt above is the
            // swarm's alone, so a node that can't be read hides no question.
            let agents = agents.and_then(|mut all| {
                all.extend(on_node.remove(&id).unwrap_or_else(|| Ok(Vec::new()))?);
                Ok(all)
            });
            let beads = host.beads(&id);
            unread |= beads.is_err();
            let thread = host.thread(&id).ok();
            ProjectLook {
                id,
                name,
                agents,
                prompts,
                beads,
                thread,
                unread,
            }
        })
        .collect();
    Some(Look { me, projects })
}

/// Whether `text` @-mentions the person named `name` by a handle the app gives them, as a whole
/// name (`@dan`, not `@danielle`), compared as `mentionKey` in src/thread.ts compares them.
fn mentions(text: &str, name: &str) -> bool {
    let text = mention_key(text);
    let part = |c: char| {
        c.is_alphanumeric()
            || is_combining_mark(c)
            || matches!(c, '_' | '-' | '\u{200C}' | '\u{200D}')
    };
    handles(name).iter().any(|h| {
        let tag = format!("@{h}");
        text.match_indices(&tag).any(|(i, _)| {
            !text[..i].chars().next_back().is_some_and(part)
                && !text[i + tag.len()..]
                    .trim_start_matches(['\u{200C}', '\u{200D}'])
                    .chars()
                    .next()
                    .is_some_and(part)
        })
    })
}

/// Where an undo puts a card back: its column, read as the Board does, so a task bd marks in
/// progress with nobody Responsible goes back to Backlog (In progress would be refused).
fn undo_column(card: &crate::beads::Bead) -> &str {
    if card.status == "in_progress" && crate::beads::start_refusal(card).is_some() {
        return "backlog";
    }
    column_of(&card.status)
}

/// The board column a card in `status` sits in, so a move can be undone.
fn column_of(status: &str) -> &str {
    COLUMNS
        .iter()
        .find(|(_, st, _)| *st == status)
        .map(|(c, _, _)| *c)
        .unwrap_or(status)
}

fn digest(v: &serde_json::Value) -> u64 {
    let mut h = DefaultHasher::new();
    v.to_string().hash(&mut h);
    h.finish()
}

/// Every byte but the URL's unreserved ones as `%XX`, so a name can't end
/// or split the fragment.
pub(crate) fn percent_encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// This Mac's name as its owner set it (System Settings, General, About).
fn computer_name() -> String {
    std::process::Command::new("/usr/sbin/scutil")
        .args(["--get", "ComputerName"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

/// `text` as it goes to the phone: secret-looking words hidden, wrapped ones included
/// (`secrets::redact_lines`), except on a line the chat draws as an image, whose base64 would
/// otherwise read as a key; its alt text is still screened, with the marker's brackets dropped so
/// the line stays a picture. An image line also breaks the wrap: the lines around it aren't glued.
fn phone_text(text: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut run: Vec<&str> = Vec::new();
    for line in text.split('\n') {
        let bare = line.strip_suffix('\r').unwrap_or(line);
        if let Some((alt, _)) = crate::chat::image_line(bare) {
            out.extend(crate::secrets::redact_lines(&run));
            run.clear();
            let words = crate::secrets::redact(&line[alt.clone()]).replace(
                crate::secrets::MARKER,
                crate::secrets::MARKER.trim_matches(['[', ']']),
            );
            out.push(format!("{}{words}{}", &line[..alt.start], &line[alt.end..]));
        } else {
            run.push(line);
        }
    }
    out.extend(crate::secrets::redact_lines(&run));
    out.join("\n")
}

/// A thread event as it goes to the phone: the words of a message, reply or post can quote an
/// agent's screen, so each is passed through `phone_text`. Ids, names and files go as they are.
fn phone_event(e: &Event) -> Event {
    let mut e = e.clone();
    match &mut e {
        Event::Sent { text, context, .. } => {
            *text = phone_text(text);
            if let Some(c) = context {
                *c = phone_text(c);
            }
        }
        Event::AgentChat { text, .. }
        | Event::Reply { text, .. }
        | Event::Posted { text, .. }
        | Event::Bot { text, .. }
        | Event::Steered { text, .. } => *text = phone_text(text),
        Event::Interrupted { .. }
        | Event::Cancelled { .. }
        | Event::Reaction { .. }
        | Event::AskedAgain { .. }
        | Event::Delivery { .. }
        | Event::Model { .. } => {}
    }
    e
}

/// Whether an older message's search passes over `e`, line `at` of the thread: the phone's chat
/// never draws it, it was written while its channel was private, or it was sent in a channel the
/// list no longer has, which may have been one.
fn passed_over(view: &View, written: &Written, at: usize, e: &Event) -> bool {
    let stray = channels::message_of(e).is_some_and(|m| view.placed.contains_key(m))
        && channels::added_of(view, e).is_none();
    let undrawn = match e {
        Event::Interrupted { .. } => true,
        Event::Reply { text, .. } | Event::Posted { text, .. } => crate::presence::unshown(text),
        Event::Bot { role, text, .. } => role != "me" && crate::presence::unshown(text),
        _ => false,
    };
    stray
        || undrawn
        || channels::private_at(view, written, at, e).is_some()
        || crate::chat::stays_on_this_mac(e)
}

/// Message `id` for the phone: its newest answer, or itself, with the events next to it. One
/// unbroken run of what the phone may show (`passed_over`), cut short on a side where the next
/// event wouldn't fit. A message that stays on this Mac or was deleted counts as absent, and its
/// answers with it. Needs a `written` that has been `through` the thread.
fn around(events: &[Event], view: &View, written: &Written, id: &str) -> Ack {
    let hidden: BTreeSet<&str> = events
        .iter()
        .filter_map(|e| match e {
            Event::Cancelled {
                id, deleted: true, ..
            }
            | Event::AgentChat { id, .. } => Some(id.as_str()),
            Event::Sent { id, .. } if crate::chat::stays_on_this_mac(e) => Some(id.as_str()),
            _ => None,
        })
        .collect();
    let private = crate::chat::private_ids(events);
    let shown: Vec<&Event> = events
        .iter()
        .enumerate()
        .filter(|(at, e)| !passed_over(view, written, *at, e))
        .map(|(_, e)| e)
        .filter(|e| !crate::chat::host_only(e, &private))
        .filter(|e| !channels::message_of(e).is_some_and(|m| hidden.contains(m)))
        .collect();
    let is_it =
        |e: &&Event| !matches!(e, Event::Cancelled { .. }) && channels::message_of(e) == Some(id);
    let Some(at) = shown.iter().rposition(is_it) else {
        return Ack::NotHere;
    };
    let mut left = AROUND_BYTES;
    let mut fit = |e: &Event| {
        let v = serde_json::to_value(phone_event(e)).ok()?;
        left = left.checked_sub(v.to_string().len() + 1)?;
        Some(v)
    };
    let Some(it) = fit(shown[at]) else {
        return Ack::Failed {
            error: "That message is too long to send to the phone.".into(),
        };
    };
    let mut run = VecDeque::from([it]);
    let mut before = shown[..at].iter().rev().take(AROUND);
    let mut after = shown[at + 1..].iter().take(AROUND);
    let (mut back, mut on) = (true, true);
    while back || on {
        if back {
            match before.next().and_then(|e| fit(e)) {
                Some(v) => run.push_front(v),
                None => back = false,
            }
        }
        if on {
            match after.next().and_then(|e| fit(e)) {
                Some(v) => run.push_back(v),
                None => on = false,
            }
        }
    }
    Ack::Found { events: run.into() }
}

/// A value as it goes to the phone: each text in it through `phone_text`, since kitchen's
/// `blocked` reason can carry a failed command's output and a task's title or description can
/// quote a pasted key. Its ids (`id`, a task's `parent` and `depends_on_id`) stay, for matching.
fn phone_value(v: &serde_json::Value) -> serde_json::Value {
    match v {
        serde_json::Value::String(s) => phone_text(s).into(),
        serde_json::Value::Array(a) => a.iter().map(phone_value).collect(),
        serde_json::Value::Object(o) => o
            .iter()
            .map(|(k, v)| {
                (
                    k.clone(),
                    if matches!(k.as_str(), "id" | "parent" | "depends_on_id") {
                        v.clone()
                    } else {
                        phone_value(v)
                    },
                )
            })
            .collect(),
        v => v.clone(),
    }
}

/// The agents as the roster sends them to the phone: kitchen's `blocked` and `paused` reasons,
/// the two texts it fills from what went wrong, with keys hidden.
fn phone_agents(agents: &[AgentState]) -> Vec<AgentState> {
    agents
        .iter()
        .map(|a| AgentState {
            blocked: a.blocked.as_ref().map(phone_value),
            paused: a.paused.as_deref().map(phone_text),
            ..a.clone()
        })
        .collect()
}

/// One of the node's agents as the roster lists it. Its state is the node's own word for it, such
/// as `running` or `unconfirmed`; the node doesn't say whether it is busy.
fn node_agent(a: &serde_json::Value) -> AgentState {
    let word = |k: &str| a[k].as_str().unwrap_or_default().to_string();
    AgentState {
        name: word("name"),
        role: word("role"),
        state: word("life"),
        backend: a["runtime"].as_str().map(str::to_string),
        ..AgentState::default()
    }
}

pub(crate) fn fresh_id() -> String {
    ulid::Ulid::new().to_string()
}

impl Control {
    pub fn new(app_dir: &Path, rec: Record) -> io::Result<Control> {
        let key = RoomKey::decode(&rec.key)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "unreadable key"))?;
        Ok(Control {
            key,
            path: path(app_dir),
            owner: None,
            asks: Vec::new(),
            snapshots: BTreeMap::new(),
            inbox_manifest: None,
            inbox_parts: Vec::new(),
            inbox_jobs: VecDeque::new(),
            sent: BTreeSet::new(),
            answered: Vec::new(),
            log: log_path(app_dir),
            note: None,
            looked: false,
            unread: Vec::new(),
            held: Vec::new(),
            high: rec.last_seq,
            retired: false,
            rec,
        })
    }

    pub fn load(app_dir: &Path) -> io::Result<Option<Control>> {
        match std::fs::read_to_string(path(app_dir)) {
            Ok(s) => Ok(Some(Control::new(
                app_dir,
                serde_json::from_str(&s).map_err(|e| crate::seal::unreadable("control.json", e))?,
            )?)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    pub fn save(&self) -> io::Result<()> {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::create_dir_all(self.path.parent().unwrap())?;
        let tmp = self.path.with_extension("tmp");
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        io::Write::write_all(
            &mut f,
            serde_json::to_string(&self.rec)
                .map_err(io::Error::other)?
                .as_bytes(),
        )?;
        std::fs::rename(tmp, &self.path)
    }

    fn persist(&self) {
        if self.retired {
            return;
        }
        if let Err(e) = self.save() {
            eprintln!("yoke: saving the control room: {e}");
        }
    }

    /// The link the QR code carries: the room, and in the fragment its key,
    /// its relay and this Mac's name (for the phone to show).
    pub fn pair_link(&self, mac: &str) -> String {
        let mut link = format!(
            "yoke://pair/{}#k={}&r={}",
            self.rec.room, self.rec.key, self.rec.relay
        );
        // The phone keeps at most 64 characters of the name.
        let mac: String = mac.trim().chars().take(64).collect();
        if !mac.trim().is_empty() {
            link.push_str("&n=");
            link.push_str(&percent_encode(mac.trim()));
        }
        link
    }

    /// The first frame on a socket: the host's app, and where to resume.
    pub fn auth(&self, token: &str) -> String {
        serde_json::json!({"type": "auth", "token": token, "device": "host", "since": self.rec.last_seq})
            .to_string()
    }

    fn out(&self, kind: &str, id: &str, plain: &serde_json::Value) -> Wire {
        Wire {
            v: 1,
            kind: kind.into(),
            body: Some(self.key.seal(
                Sender::Host,
                kind,
                &self.rec.room,
                id,
                plain.to_string().as_bytes(),
            )),
            ..Wire::default()
        }
    }

    /// The owner's phone asking whether the Mac is there. The answer echoes the phone's
    /// nonce, so a recorded answer can't pass for a fresh one.
    fn answer_presence(&mut self, f: &Wire, host: &dyn Host) -> Option<Vec<Wire>> {
        let ours =
            f.device.as_deref() == Some("remote") && self.owner.is_some() && f.from == self.owner;
        if !ours {
            return None;
        }
        let (_, plain) = self
            .key
            .open(
                Sender::Remote,
                "presence",
                &self.rec.room,
                f.body.as_deref()?,
            )
            .ok()?;
        let asked: serde_json::Value = serde_json::from_slice(&plain).ok()?;
        // Sealed, so the relay can't change it: this Mac's own answer, relabelled as the
        // phone's, says `host`.
        if asked["remote"] != "online" {
            return None;
        }
        let n = asked["n"].as_u64()?;
        if let (Some(item), Some(view)) = (
            asked["inbox_view"]["item"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 512),
            asked["inbox_view"]["view"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 128),
        ) {
            host.renew_inbox(item, view);
        }
        let mut out = vec![self.out(
            "presence",
            "host",
            &serde_json::json!({"host": "online", "n": n}),
        )];
        if asked.get("inbox_version").is_some() {
            self.update_inbox(host.inbox());
            let version = self
                .inbox_manifest
                .as_ref()
                .and_then(|m| m["version"].as_str());
            let after = asked["inbox_after"].as_str().filter(|s| s.len() <= 128);
            if (asked["inbox_version"].as_str() != version || after.is_some())
                && self.inbox_manifest.is_some()
            {
                let mut manifest = self.inbox_manifest.clone().unwrap();
                manifest["after"] = serde_json::json!(after);
                for (index, text) in self.inbox_parts.iter().enumerate() {
                    out.push(self.out("presence", &fresh_id(), &serde_json::json!({
                        "inbox":manifest, "inbox_part":{"version":manifest["version"], "index":index, "text":text}
                    })));
                }
            }
        }
        Some(out)
    }

    /// A new connection: resend every snapshot and open ask on the next tick.
    pub fn new_connection(&mut self) {
        self.snapshots.clear();
        self.sent.clear();
    }

    fn write_log(&self, command: &[u8], ack: &Ack, note: Option<serde_json::Value>) {
        use std::os::unix::fs::OpenOptionsExt;
        let command = serde_json::from_slice::<serde_json::Value>(command)
            .unwrap_or_else(|_| String::from_utf8_lossy(command).into());
        let inbox = command["op"] == "inbox";
        let command = if inbox {
            serde_json::json!({"op":"inbox", "item":command["item"], "revision":command["revision"], "action":command["action"], "view":command["view"]})
        } else {
            command
        };
        let mut logged_ack = serde_json::to_value(ack).unwrap_or_default();
        if inbox {
            if let Some(fields) = logged_ack.as_object_mut() {
                fields.remove("error");
            }
        }
        let mut line = serde_json::json!({
            "at": std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0),
            "command": command,
            "ack": logged_ack,
        });
        if !inbox {
            if let (Some(serde_json::Value::Object(n)), Some(l)) = (note, line.as_object_mut()) {
                l.extend(n);
            }
        }
        let wrote = std::fs::OpenOptions::new()
            .append(true)
            .create(true)
            .mode(0o600)
            .open(&self.log)
            .and_then(|mut f| io::Write::write_all(&mut f, format!("{line}\n").as_bytes()));
        if let Err(e) = wrote {
            eprintln!("yoke: writing the phone's action log: {e}");
        }
    }

    /// Handle one frame from the relay; returns the frames to send back.
    pub fn on_frame(&mut self, f: Wire, host: &dyn Host) -> Vec<Wire> {
        if self.retired {
            return Vec::new();
        }
        match f.kind.as_str() {
            "hello" => {
                self.owner = f.host;
                return Vec::new();
            }
            // Not stored by the relay, so never replayed: nothing to catch up on or save.
            "presence" => return self.answer_presence(&f, host).unwrap_or_default(),
            "error" => {
                eprintln!(
                    "yoke: the relay refused a control frame: {}",
                    f.error.as_deref().unwrap_or("?")
                );
                return Vec::new();
            }
            _ => {}
        }
        if f.seq.is_some_and(|s| s <= self.rec.last_seq) {
            return Vec::new();
        }
        let out = match f.kind.as_str() {
            "control"
                if f.device.as_deref() == Some("remote")
                    && self.owner.is_some()
                    && f.from == self.owner =>
            {
                self.on_control(f.seq, f.body.as_deref().unwrap_or(""), HELD_LOOKS, host)
            }
            other => {
                eprintln!("yoke: the control room ignored a {other:?} frame");
                Vec::new()
            }
        };
        if let Some(seq) = f.seq {
            self.high = self.high.max(seq);
        }
        self.catch_up();
        self.persist();
        out
    }

    /// Move `last_seq` up to the highest seq handled, but never past a held command.
    fn catch_up(&mut self) {
        let floor = self
            .held
            .iter()
            .filter_map(|(seq, _, _, _)| *seq)
            .chain(self.inbox_jobs.iter().filter_map(|job| job.seq))
            .min()
            .map(|s| s.saturating_sub(1));
        let to = floor.map_or(self.high, |f| f.min(self.high));
        self.rec.last_seq = self.rec.last_seq.max(to);
    }

    /// Carry out one command; an answer to an ask no look has seen yet waits
    /// up to `wait` more looks.
    fn on_control(&mut self, seq: Option<u64>, body: &str, wait: u8, host: &dyn Host) -> Vec<Wire> {
        let (id, plain) = match self
            .key
            .open(Sender::Remote, "control", &self.rec.room, body)
        {
            Ok(x) => x,
            Err(e) => {
                eprintln!("yoke: a control frame didn't open: {e}");
                return Vec::new();
            }
        };
        if let Some((_, ack)) = self.rec.done.iter().find(|(d, _)| *d == id) {
            // A retried stop whose report hasn't reached the relay gets the report.
            if let Some(r) = self
                .rec
                .stop_report
                .as_ref()
                .filter(|_| self.rec.stop_ids.contains(&id))
            {
                return vec![self.report_wire(&id, r)];
            }
            let ack = ack.clone();
            return vec![self.ack(&id, &ack)];
        }
        let op = serde_json::from_slice::<Op>(&plain);
        if let Ok(Op::Inbox {
            item,
            revision,
            action,
            text,
            view,
        }) = &op
        {
            if !self.inbox_jobs.iter().any(|job| job.id == id) {
                self.inbox_jobs.push_back(InboxJob {
                    seq,
                    id,
                    plain,
                    action: crate::phone_inbox::Action {
                        item: item.clone(),
                        revision: revision.clone(),
                        action: action.clone(),
                        text: text.clone(),
                        view: view.clone(),
                    },
                    running: false,
                    reply: None,
                });
            }
            return Vec::new();
        }
        let stopping = matches!(op, Ok(Op::Stop {}));
        let reading = matches!(op, Ok(Op::Message { .. }));
        let unknown = matches!(&op, Ok(Op::Answer { ask, .. }) if self.unknown(ask));
        if unknown && wait > 0 {
            if !self.held.iter().any(|(_, h, _, _)| *h == id) {
                self.held.push((seq, id, body.to_string(), wait));
            }
            return Vec::new();
        }
        // An ask's id doesn't say whose it is once it is answered.
        self.note = match &op {
            Ok(Op::Answer { ask, .. }) => (self.rec.announced.iter())
                .find(|(id, _)| id == ask)
                .map(|(_, project)| serde_json::json!({ "project": project })),
            _ => None,
        };
        let (ack, mut out) = match op {
            _ if unknown => (
                Ack::Refused {
                    error: "This Mac couldn't read that project, so nothing was answered. Try again once it's back.".into(),
                },
                Vec::new(),
            ),
            Ok(op) => self.apply(op, &id, host),
            Err(e) => (
                Ack::Refused {
                    error: format!("not a command this Mac takes: {e}"),
                },
                Vec::new(),
            ),
        };
        let note = self.note.take();
        // The log says a message was read, not what it said.
        let logged = match &ack {
            Ack::Found { .. } => &Ack::Done,
            ack => ack,
        };
        self.write_log(&plain, logged, note);
        // Asked again, it is read again: what it found is never kept with the answered commands.
        if reading {
            out.insert(0, self.ack(&id, &ack));
            return out;
        }
        // Asked again (the phone never saw this ack), a stop has already been handled: the Mac
        // only gets the message once it has resumed.
        if stopping && ack == Ack::Done && !self.rec.stop_ids.contains(&id) {
            self.rec.stop_ids.push(id.clone());
            // An unsent report is from an earlier stop: this one's report replaces it.
            self.rec.stop_report = None;
        }
        let remembered = if stopping && ack == Ack::Done {
            Ack::AlreadyHandled
        } else {
            ack.clone()
        };
        self.rec.done.push_back((id.clone(), remembered));
        while self.rec.done.len() > DONE_MAX {
            self.rec.done.pop_front();
        }
        out.insert(0, self.ack(&id, &ack));
        out
    }

    /// An ask no look has been able to see yet: none has run since launch, or
    /// the last applied one (not one still in flight) couldn't read the
    /// project it was announced in.
    fn unknown(&self, ask: &str) -> bool {
        if self.asks.iter().any(|a| a.id == ask) {
            return false;
        }
        !self.looked
            || self
                .rec
                .announced
                .iter()
                .any(|(id, p)| id == ask && self.unread.contains(p))
    }

    /// The phone's ack for command `id`. A command's error can quote what kitchen or bd printed,
    /// so its secret-looking strings are replaced before it leaves the Mac.
    fn ack(&self, id: &str, ack: &Ack) -> Wire {
        let ack = match ack {
            Ack::Refused { error } => Ack::Refused {
                error: crate::secrets::redact(error),
            },
            Ack::Failed { error } => Ack::Failed {
                error: crate::secrets::redact(error),
            },
            other => other.clone(),
        };
        self.out("ack", id, &serde_json::json!({"id": id, "ack": ack}))
    }

    fn next_inbox(&mut self) -> Option<(String, crate::phone_inbox::Action)> {
        if self.retired || self.stop_pending() {
            return None;
        }
        let job = self.inbox_jobs.iter_mut().find(|job| !job.running)?;
        job.running = true;
        Some((job.id.clone(), job.action.clone()))
    }

    fn finish_inbox(&mut self, id: &str, result: Result<(), String>) -> Vec<Wire> {
        if self.retired {
            return Vec::new();
        }
        let Some(at) = self.inbox_jobs.iter().position(|job| job.id == id) else {
            return Vec::new();
        };
        let job = self.inbox_jobs.remove(at).unwrap();
        let ack = match result {
            Ok(()) => Ack::Done,
            Err(error) => Ack::Failed { error },
        };
        self.write_log(&job.plain, &ack, None);
        let kept = match &ack {
            Ack::Failed { .. } => Ack::Failed { error: "This Inbox action wasn't confirmed. Check the item on the Mac before trying again.".into() },
            other => other.clone(),
        };
        self.rec.done.push_back((job.id.clone(), kept));
        while self.rec.done.len() > DONE_MAX {
            self.rec.done.pop_front();
        }
        let out = vec![self.ack(&job.id, &ack)];
        self.catch_up();
        self.persist();
        out
    }

    /// Presence isn't kept by the relay. A joining phone asks for the version it
    /// lacks, so Inbox parts never replace the relay's one retained roster frame.
    fn update_inbox(&mut self, value: Option<serde_json::Value>) {
        let value = value.filter(|v| v.is_array()).map(|v| phone_value(&v));
        let version = value
            .as_ref()
            .map(|v| format!("{}:{}", self.owner.as_deref().unwrap_or(""), digest(v)));
        if self
            .inbox_manifest
            .as_ref()
            .and_then(|m| m["version"].as_str())
            == version.as_deref()
        {
            return;
        }
        self.inbox_manifest = None;
        self.inbox_parts.clear();
        if let Some(value) = value {
            let parts = inbox_parts(&value);
            let manifest = serde_json::json!({"version":version.unwrap(), "parts":parts.len(), "owner":self.owner});
            self.inbox_parts = parts;
            self.inbox_manifest = Some(manifest);
        }
    }

    fn apply(&mut self, op: Op, id: &str, host: &dyn Host) -> (Ack, Vec<Wire>) {
        let refuse = |e: &str| {
            (
                Ack::Refused {
                    error: e.to_string(),
                },
                Vec::new(),
            )
        };
        let done = |r: Result<(), String>| match r {
            Ok(()) => (Ack::Done, Vec::new()),
            Err(error) => (Ack::Failed { error }, Vec::new()),
        };
        let known = |p: &str| {
            host.projects()
                .map(|ps| ps.iter().any(|(id, _)| id == p))
                .unwrap_or(false)
        };
        match op {
            Op::Inbox { .. } => refuse("Inbox actions wait for the Mac's window."),
            Op::Send { project, text } => {
                if text.trim().is_empty() {
                    return refuse("Nothing to send.");
                }
                if !known(&project) {
                    return refuse("No such project on this Mac.");
                }
                done(host.send(&project, text.trim(), id))
            }
            Op::Move { project, bead, to } => {
                if !COLUMNS.iter().any(|(c, _, _)| *c == to) {
                    return refuse("No such column.");
                }
                if !known(&project) {
                    return refuse("No such project on this Mac.");
                }
                let Some(card) = host
                    .beads_now(&project)
                    .ok()
                    .and_then(|bs| bs.into_iter().find(|b| b.id == bead))
                else {
                    return refuse("No such card on that board.");
                };
                if to == "in_progress" {
                    if let Some(why) = crate::beads::start_refusal(&card) {
                        return refuse(&why);
                    }
                }
                let r = host.move_card(&project, &bead, &to);
                if r.is_ok() {
                    self.note = Some(serde_json::json!({
                        "undo": {"op": "move", "project": project, "bead": bead, "to": undo_column(&card)}
                    }));
                }
                done(r)
            }
            Op::Message { project, message } => {
                if !known(&project) {
                    return (Ack::NotHere, Vec::new());
                }
                // The thread first: a message is placed in its channel before it is written there.
                let read = host
                    .saved_thread(&project)
                    .and_then(|events| Ok((events, host.channels(&project)?)));
                let ack = match read {
                    Ok((events, (view, written))) => {
                        let written = written.through(&view, &events);
                        around(&events, &view, &written, &message)
                    }
                    Err(error) => Ack::Failed { error },
                };
                (ack, Vec::new())
            }
            Op::Stop {} => {
                self.rec.stop_pending = true;
                (Ack::Done, Vec::new())
            }
            Op::Answer { ask, option, text } => {
                let Some(a) = self.asks.iter().find(|a| a.id == ask).cloned() else {
                    return (Ack::AlreadyHandled, Vec::new());
                };
                match a.kind {
                    Kind::Prompt => {
                        if a.multi_select {
                            return refuse("This question takes several answers. Answer it on the Mac, in the agent's own terminal.");
                        }
                        if a.options.is_empty() {
                            return refuse("The start of this prompt is off the agent's screen. Answer it on the Mac, in the agent's own terminal.");
                        }
                        let Some(n) = option.filter(|n| *n >= 1 && *n <= a.options.len()) else {
                            return refuse("Pick one of the options.");
                        };
                        let agent = a.agent.clone();
                        // The screen is read again: an answer only ever goes to the prompt it was for.
                        let unread = |why: String| {
                            let why = crate::secrets::redact(&why);
                            crate::report::record(&format!(
                                "yoke: couldn't read {agent}'s prompt: {why}"
                            ));
                            let error = UNREAD.into();
                            (Ack::Failed { error }, Vec::new())
                        };
                        let screen = match host.screen(&a.project, &agent) {
                            Ok(screen) => screen,
                            Err(e) => return unread(e),
                        };
                        let mut missed = None;
                        let is_it =
                            |p: &asks::Prompt| asks::prompt_ask(&a.project, &agent, p).id == a.id;
                        let now = asks::prompt(&screen).map(|p| {
                            p.answerable(|| {
                                let agents = host.agents(&a.project);
                                let agents = agents.map_err(|e| missed = Some(e)).ok()?;
                                agents.into_iter().find(|x| x.name == agent)?.backend
                            })
                        });
                        if let Some(e) = missed {
                            return unread(e);
                        }
                        let Some(p) = now.filter(is_it) else {
                            self.asks.retain(|x| x.id != a.id);
                            let gone = self.resolved(&a.id);
                            return (Ack::AlreadyHandled, vec![gone]);
                        };
                        let expect: String = p.anchor.chars().take(asks::EXPECT_CHARS).collect();
                        self.note = Some(serde_json::json!({
                            "project": a.project, "agent": agent, "question": p.question,
                            "pressed": p.options[n - 1],
                        }));
                        let read = || host.screen(&a.project, &agent);
                        let press =
                            |expect: &str, key: &str| host.press(&a.project, &agent, expect, key);
                        let running = || !host.stopped();
                        let whose = format!(
                            "{agent}'s prompt in {}, from the phone: {n}. {}",
                            a.project,
                            p.options[n - 1]
                        );
                        match asks::pick(
                            &whose, &screen, n, &expect, &is_it, &read, &press, &running,
                        ) {
                            Ok(Picked::Done) => {
                                self.asks.retain(|x| x.id != a.id);
                                self.answered.push((
                                    a.id.clone(),
                                    a.project.clone(),
                                    ANSWERED_LOOKS,
                                ));
                                let gone = self.resolved(&a.id);
                                (Ack::Done, vec![gone])
                            }
                            Ok(Picked::Stopped) => {
                                let error = "Everything was stopped before the answer went.".into();
                                (Ack::Failed { error }, Vec::new())
                            }
                            Ok(Picked::Still) => {
                                let error = asks::STILL_UP.into();
                                (Ack::Failed { error }, Vec::new())
                            }
                            // The cause is in Yoke's log.
                            Ok(Picked::Unseen) | Err(_) => {
                                let error = asks::UNSEEN.into();
                                (Ack::Failed { error }, Vec::new())
                            }
                        }
                    }
                    Kind::Task => {
                        let text = text.unwrap_or_default();
                        if text.trim().is_empty() {
                            return refuse("Write an answer.");
                        }
                        done(host.comment(
                            &a.project,
                            a.bead.as_deref().unwrap_or_default(),
                            text.trim(),
                        ))
                    }
                }
            }
        }
    }

    fn resolved(&mut self, id: &str) -> Wire {
        self.rec.announced.retain(|(x, _)| x != id);
        self.sent.remove(id);
        self.out(
            "ask",
            &fresh_id(),
            &serde_json::json!({"id": id, "open": false}),
        )
    }

    /// A snapshot frame, or nothing when it hasn't changed since it was last sent.
    fn snapshot(&mut self, kind: &str, key: String, v: serde_json::Value) -> Option<Wire> {
        let d = digest(&v);
        if self.snapshots.get(&key) == Some(&d) {
            return None;
        }
        self.snapshots.insert(key, d);
        Some(self.out(kind, &fresh_id(), &v))
    }

    /// Read every project and send what changed (tests; the socket loop
    /// takes its look off the lock).
    pub fn tick(&mut self, host: &dyn Host) -> Vec<Wire> {
        look(host)
            .map(|l| {
                let mut out = self.take(l);
                out.extend(self.release(host));
                out
            })
            .unwrap_or_default()
    }

    /// Carry out the held answers whose asks a look has now seen; the rest wait on.
    fn release(&mut self, host: &dyn Host) -> Vec<Wire> {
        if self.retired {
            return Vec::new();
        }
        if self.held.is_empty() {
            return Vec::new();
        }
        let mut out = Vec::new();
        for (seq, _, body, wait) in std::mem::take(&mut self.held) {
            out.extend(self.on_control(seq, &body, wait.saturating_sub(1), host));
        }
        self.catch_up();
        self.persist();
        out
    }

    /// Send what changed since the last look: the roster, each board, new
    /// thread events, and asks that opened (with a `notify`) or closed.
    pub fn take(&mut self, look: Look) -> Vec<Wire> {
        if self.retired {
            return Vec::new();
        }
        let mut out = Vec::new();
        let mut roster = Vec::new();
        let mut found: Vec<Ask> = Vec::new();
        let mut unread: Vec<String> = Vec::new();
        for p in look.projects {
            roster.push(serde_json::json!({
                "id": p.id,
                "name": p.name,
                "agents": p.agents.as_ref().ok().map(|a| phone_agents(a)),
                // A failed read's message can quote the command's output.
                "error": p.agents.as_ref().err().map(|e| phone_text(e)),
            }));
            found.extend(p.prompts);
            if p.unread {
                unread.push(p.id.clone());
            }
            if let Ok(beads) = &p.beads {
                found.extend(
                    beads
                        .iter()
                        .filter(|b| b.status != "closed" && asks::waits_on_person(&b.labels))
                        .map(|b| asks::task_ask(&p.id, &b.id, &phone_text(&b.title))),
                );
                // Screened before it is fitted: a hidden key can change a task's size.
                let v = phone_value(&serde_json::to_value(beads).unwrap_or_default());
                let mut fitted = crate::room::fit_beads(&v);
                fitted["project"] = p.id.clone().into();
                out.extend(self.snapshot("beads", format!("beads:{}", p.id), fitted));
            }
            if let Some(events) = &p.thread {
                out.extend(self.events(&p.id, events, &look.me));
            }
        }
        out.extend(self.reconcile(found, &unread));
        // The asks still open ride with the roster: a phone that missed an ask's close (it aged
        // out of the relay's backlog) drops it on the next roster.
        let open: Vec<String> = self.asks.iter().map(|a| a.id.clone()).collect();
        out.extend(self.snapshot(
            "agents",
            "agents".into(),
            serde_json::json!({"projects": roster, "asks": open, "inbox_stream": true}),
        ));
        self.looked = true;
        self.unread = unread;
        self.persist();
        out
    }

    /// New thread events as `event` frames. The first look at a project sends
    /// only its recent history and notifies nothing; after that, a person's
    /// message naming the host with `@` notifies.
    fn events(&mut self, project: &str, events: &[Event], me: &str) -> Vec<Wire> {
        let first = !self.rec.seen.contains_key(project);
        let seen = self
            .rec
            .seen
            .get(project)
            .copied()
            .unwrap_or(0)
            .min(events.len());
        let from = if first {
            events.len().saturating_sub(HISTORY)
        } else {
            seen
        };
        let mut out = Vec::new();
        let private = crate::chat::private_ids(events);
        for e in &events[from..] {
            if crate::chat::stays_on_this_mac(e) || crate::chat::host_only(e, &private) {
                continue;
            }
            out.push(self.out(
                "event",
                &fresh_id(),
                &serde_json::json!({"project": project, "event": phone_event(e)}),
            ));
            if first || me.is_empty() {
                continue;
            }
            if let Event::Sent {
                id, text, author, ..
            } = e
            {
                if author.role == Role::Guest && mentions(text, me) && valid_id(id) {
                    out.push(self.out(
                        "notify",
                        &fresh_id(),
                        &serde_json::json!({"project": project, "mention": id}),
                    ));
                }
            }
        }
        self.rec.seen.insert(project.into(), events.len());
        out
    }

    fn reconcile(&mut self, found: Vec<Ask>, unread: &[String]) -> Vec<Wire> {
        let read = |p: &str| !unread.iter().any(|u| u == p);
        // An answered prompt stays answered until its screen changes, for a few looks.
        for t in self.answered.iter_mut() {
            if read(&t.1) && found.iter().any(|f| f.id == t.0) {
                t.2 = t.2.saturating_sub(1);
            }
        }
        self.answered
            .retain(|(id, p, left)| !read(p) || (*left > 0 && found.iter().any(|f| &f.id == id)));
        let found: Vec<Ask> = found
            .into_iter()
            .filter(|f| !self.answered.iter().any(|(id, _, _)| *id == f.id))
            .collect();
        let kept: Vec<Ask> = self
            .asks
            .iter()
            .filter(|a| !read(&a.project) && !found.iter().any(|f| f.id == a.id))
            .cloned()
            .collect();
        // One known to be the lead's is closed here even when the rest of its project couldn't be
        // read, so the phone is notified afresh if the lead passes it on.
        let (theirs, others): (Vec<Ask>, Vec<Ask>) = found.into_iter().partition(Ask::for_person);
        let mut now: Vec<Ask> = theirs.into_iter().chain(kept).collect();
        // The lead's words about a prompt stay on this Mac.
        now.iter_mut().for_each(|a| a.route = None);
        let mut out = Vec::new();
        for a in &now {
            if self.sent.insert(a.id.clone()) {
                out.push(self.out(
                    "ask",
                    &fresh_id(),
                    &serde_json::json!({"ask": a, "open": true}),
                ));
            }
            if !self.rec.announced.iter().any(|(id, _)| *id == a.id) {
                self.rec.announced.push((a.id.clone(), a.project.clone()));
                out.push(self.out(
                    "notify",
                    &fresh_id(),
                    &serde_json::json!({"project": a.project, "ask": a.id}),
                ));
            }
        }
        // An ask in a project that couldn't be read isn't known to be closed.
        let closed: Vec<String> = self
            .rec
            .announced
            .iter()
            .filter(|(id, p)| read(p) || others.iter().any(|a| &a.id == id))
            .filter(|(id, _)| !now.iter().any(|a| &a.id == id))
            .map(|(id, _)| id.clone())
            .collect();
        for id in closed {
            out.push(self.resolved(&id));
        }
        self.asks = now;
        out
    }

    /// Whether the phone asked to stop everything and the stop hasn't run yet.
    pub fn stop_pending(&self) -> bool {
        self.rec.stop_pending
    }

    /// The phone's stop has run: saved, so a relaunch doesn't run it again.
    pub fn stop_done(&mut self) {
        self.rec.stop_pending = false;
        self.persist();
    }

    /// The stop has run with `st` as its outcome: kept for every stop id until it is sent.
    fn stop_ran(&mut self, st: &crate::stop::StopState) {
        if !self.rec.stop_ids.is_empty() {
            self.rec.stop_report = Some(stopped(st));
        }
        self.stop_done();
    }

    /// The reports not yet sent, one per stop id.
    fn unsent_reports(&self) -> Vec<Wire> {
        match &self.rec.stop_report {
            Some(r) => self
                .rec
                .stop_ids
                .iter()
                .map(|id| self.report_wire(id, r))
                .collect(),
            None => Vec::new(),
        }
    }

    /// The reports reached the relay: nothing left to tell the phone.
    fn reports_sent(&mut self) {
        self.rec.stop_ids.clear();
        self.rec.stop_report = None;
        self.persist();
    }

    /// A second ack for the phone's stop `id`, saying where the stop left the kitchens, so the
    /// phone can say "stopped" only once every one is, and name any that isn't. An ack, not a
    /// new frame type: the relay carries only the types it knows, and a phone that already
    /// settled `id` ignores another ack for it.
    fn report_wire(&self, id: &str, stopped: &serde_json::Value) -> Wire {
        self.out(
            "ack",
            &fresh_id(),
            &serde_json::json!({"id": id, "ack": Ack::Done, "stopped": stopped}),
        )
    }

    /// The open asks, as the Mac's own window could show them.
    pub fn asks(&self) -> &[Ask] {
        &self.asks
    }
}

fn inbox_parts(value: &serde_json::Value) -> Vec<String> {
    let text = value.to_string();
    let chars = text.chars().collect::<Vec<_>>();
    chars.chunks(16_000).map(|c| c.iter().collect()).collect()
}

/// The control room's relay routes, signed with the owner's Clerk access token.
pub mod api {
    use crate::relay::Token;
    use serde::{Deserialize, Serialize};
    use std::time::Duration;

    fn agent() -> ureq::Agent {
        ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(15))
            .build()
    }

    fn bearer(token: &Token, base: &str) -> Result<String, String> {
        Ok(format!("Bearer {}", token(base)?))
    }

    fn why(e: ureq::Error) -> String {
        match e {
            ureq::Error::Status(401, _) => "Yoke's server didn't accept your sign-in".into(),
            ureq::Error::Status(403, _) => {
                "Yoke's server refused: you're not in that organization".into()
            }
            // The relay answered, but the phones' room on it failed: not a sign-in problem.
            ureq::Error::Status(503, r) if r.header("x-yoke-error") == Some("room_unavailable") => {
                "Yoke's server can't open your phone pairing right now. Try again in a minute."
                    .into()
            }
            ureq::Error::Status(503, _) => {
                "Yoke's server can't reach Yoke's sign-in service".into()
            }
            ureq::Error::Status(c, _) => format!("Yoke's server answered {c}"),
            ureq::Error::Transport(t) => format!("couldn't reach Yoke's server: {t}"),
        }
    }

    /// A new control room in `org`; its creator is the signed-in person.
    pub fn create(base: &str, token: &Token, org: &str) -> Result<String, String> {
        #[derive(Deserialize)]
        struct Made {
            room: String,
        }
        let made: Made = agent()
            .post(&format!("{base}/api/rooms"))
            .set("Authorization", &bearer(token, base)?)
            .send_json(serde_json::json!({ "org": org, "kind": "control" }))
            .map_err(why)?
            .into_json()
            .map_err(|e| e.to_string())?;
        Ok(made.room)
    }

    /// A phone registered for pushes.
    #[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
    pub struct Device {
        pub id: String,
        pub name: String,
        pub env: String,
        pub created: u64,
    }

    pub fn devices(base: &str, room: &str, token: &Token) -> Result<Vec<Device>, String> {
        #[derive(Deserialize)]
        struct List {
            devices: Vec<Device>,
        }
        let l: List = agent()
            .get(&format!("{base}/api/rooms/{room}/devices"))
            .set("Authorization", &bearer(token, base)?)
            .call()
            .map_err(why)?
            .into_json()
            .map_err(|e| e.to_string())?;
        Ok(l.devices)
    }
}

/// The pairing link as an SVG QR code.
pub fn qr_svg(link: &str) -> Result<String, String> {
    let code = qrcode::QrCode::new(link.as_bytes()).map_err(|e| e.to_string())?;
    Ok(code
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(220, 220)
        .quiet_zone(true)
        .build())
}

/// What the phone is told of a command whose message, already in the thread, didn't go.
const NOT_SENT: &str = "That message didn't go. Send it again.";

/// The real Mac: kitchen, bd and the project threads.
pub struct AppHost {
    pub bridge: Arc<KitchenBridge>,
    pub threads: Arc<Threads>,
    pub stop: Arc<crate::stop::Stop>,
    pub inbox: Arc<crate::phone_inbox::Inbox>,
}

impl AppHost {
    fn project(&self, id: &str) -> Result<crate::store::Project, String> {
        self.bridge
            .store()
            .get_project(id)
            .map_err(|e| e.to_string())
    }

    /// Tell the Concierge of a change already made. A project without agents has none to tell, so
    /// the change alone is what was asked.
    fn tell(&self, p: &crate::store::Project, text: &str) -> Result<(), String> {
        if p.without_agents() {
            return Ok(());
        }
        self.threads
            .send_with(
                &self.bridge,
                &p.id,
                p,
                text,
                None,
                &self.bridge.host_author(),
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    fn title(&self, p: &crate::store::Project, bead: &str) -> String {
        let title = crate::beads::list(&self.bridge, p)
            .ok()
            .and_then(|l| l.into_iter().find(|b| b.id == bead))
            .map(|b| b.title)
            .unwrap_or_default();
        format!("{bead} “{}”", if title.is_empty() { bead } else { &title })
    }
}

/// Why a write to a task didn't go through, or may not have, in words for the phone.
fn unwritten(e: BridgeError) -> String {
    match e {
        BridgeError::Unconfirmed(why) => why,
        e => e.to_string(),
    }
}

/// Why a comment sent from the phone wasn't added, or may have been.
fn uncommented(e: BridgeError) -> String {
    match e {
        BridgeError::Unconfirmed(_) | BridgeError::Timeout(_) => "Yoke can't tell whether that comment was added, so no agent was told. Look at the task's comments before sending it again.".into(),
        e => unwritten(e),
    }
}

/// Said when a card moved to the column `title` and the comment about it is what went wrong.
fn moved_without_its_comment(title: &str, e: BridgeError) -> String {
    let comment = match &e {
        BridgeError::Unconfirmed(_) | BridgeError::Timeout(_) => {
            "Yoke can't tell whether the comment about it was added"
        }
        _ => "the comment about it wasn't added",
    };
    format!(
        "The card moved to {title}, but {comment}, so no agent was told. {}",
        unwritten(e)
    )
}

impl Host for AppHost {
    fn inbox(&self) -> Option<serde_json::Value> {
        self.inbox.snapshot()
    }

    fn begin_inbox(
        &self,
        action: crate::phone_inbox::Action,
    ) -> Result<crate::phone_inbox::Pending, String> {
        if self.stop.is_stopped() {
            return Err("Yoke is stopped on the Mac. Resume there before acting.".into());
        }
        self.inbox.start(action)
    }
    fn renew_inbox(&self, item: &str, view: &str) {
        if !self.stop.is_stopped() {
            self.inbox.renew(item, view);
        }
    }
    fn stop_all(&self) -> crate::stop::StopState {
        self.stop.stop_and_wait("phone", STOP_REPORT_WAIT)
    }
    fn projects(&self) -> Result<Vec<(String, String)>, String> {
        Ok(self
            .bridge
            .store()
            .load_projects()
            .map_err(|e| e.to_string())?
            .unwrap_or_default()
            .into_iter()
            .map(|p| (p.id, p.name))
            .collect())
    }
    fn name(&self) -> String {
        self.bridge.host_author().name
    }
    fn agents(&self, project: &str) -> Result<Vec<AgentState>, String> {
        let p = self.project(project)?;
        match self.bridge.status(&p) {
            Ok(s) => Ok(s.agents),
            // A swarm that isn't running has no agents.
            Err(e)
                if crate::kitchen_revive::not_open(&e).is_some()
                    || crate::bridge::unknown_kitchen(&e) =>
            {
                Ok(Vec::new())
            }
            Err(e) => Err(e.to_string()),
        }
    }
    fn node_agents(
        &self,
        projects: &[(String, String)],
    ) -> BTreeMap<String, Result<Vec<AgentState>, String>> {
        // Only a project on this Mac runs agents on its node.
        let here: Vec<&String> = projects
            .iter()
            .map(|(id, _)| id)
            .filter(|id| self.project(id).is_ok_and(|p| p.is_local()))
            .collect();
        if here.is_empty() {
            return BTreeMap::new();
        }
        let live = crate::node_local::live_agents(&self.bridge.home());
        here.into_iter()
            .map(|id| {
                let mine = live.as_ref().map_err(Clone::clone).map(|all| {
                    all.iter()
                        .filter(|a| a["project"] == id.as_str())
                        .map(node_agent)
                        .collect()
                });
                (id.clone(), mine)
            })
            .collect()
    }
    fn beads_now(&self, project: &str) -> Result<Vec<crate::beads::Bead>, String> {
        crate::beads::list(&self.bridge, &self.project(project)?).map_err(|e| e.to_string())
    }
    fn beads(&self, project: &str) -> Result<Vec<crate::beads::Bead>, String> {
        crate::beads::recent(
            &self.bridge,
            &self.project(project)?,
            crate::beads::READ_TIMEOUT,
        )
        .map(crate::ideas::without)
        .map_err(|e| e.to_string())
    }
    fn thread(&self, project: &str) -> Result<Vec<Event>, String> {
        self.threads
            .poll(&self.bridge, project)
            .map(|p| p.events)
            .map_err(|e| e.to_string())
    }
    fn saved_thread(&self, project: &str) -> Result<Vec<Event>, String> {
        self.threads.load(project).map_err(|e| e.to_string())
    }
    fn channels(&self, project: &str) -> Result<(View, Written), String> {
        let dir = self.bridge.store().dir();
        let view = channels::view(dir, project).map_err(|e| e.to_string())?;
        let written = channels::written(dir, project).map_err(|e| e.to_string())?;
        Ok((view, written))
    }
    fn send(&self, project: &str, text: &str, id: &str) -> Result<(), String> {
        // Yoke quit after the thread had it and before the phone was told.
        let id = Some(id).filter(|id| crate::bridge::check_id(id).is_ok());
        match id.and_then(|id| self.threads.fate(project, id)) {
            Some(crate::chat::Fate::Sent) => return Ok(()),
            Some(crate::chat::Fate::NotSent) => return Err(NOT_SENT.into()),
            None => {}
        }
        // Or after it failed: under this id its answer would stay hidden with it.
        if let Some(id) = id {
            let gone = self.threads.taken_back(project, id);
            if gone.map_err(|e| e.to_string())? {
                return Err(NOT_SENT.into());
            }
        }
        self.threads
            .send_from_room(
                &self.bridge,
                project,
                &self.project(project)?,
                None,
                text,
                None,
                &self.bridge.host_author(),
                true,
                id.map(str::to_string),
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    fn move_card(&self, project: &str, bead: &str, column: &str) -> Result<(), String> {
        let p = self.project(project)?;
        let (_, status, title) = COLUMNS
            .iter()
            .find(|(c, _, _)| *c == column)
            .ok_or("No such column.")?;
        let actor = self.bridge.host_author().name;
        let write =
            |w: crate::beads::Write| crate::beads::write(&self.bridge, &p, bead, &w, &actor);
        write(crate::beads::Write::Status {
            status: (*status).into(),
        })
        .map_err(unwritten)?;
        write(crate::beads::Write::Comment {
            text: format!("Moved to {title} by {actor}"),
        })
        .map_err(|e| moved_without_its_comment(title, e))?;
        let ask = match column {
            "backlog" => "Tell whichever agent holds it to stop work on it.",
            "blocked" => "Tell whichever agent holds it to stop.",
            "in_progress" => "Start it, or have the agent that holds it resume.",
            _ => "It's closed. Tell whichever agent holds it to stop.",
        };
        self.tell(
            &p,
            &format!(
                "Moved {} to {title} on the board. {ask}",
                self.title(&p, bead)
            ),
        )
    }
    fn comment(&self, project: &str, bead: &str, text: &str) -> Result<(), String> {
        let p = self.project(project)?;
        let actor = self.bridge.host_author().name;
        crate::beads::write(
            &self.bridge,
            &p,
            bead,
            &crate::beads::Write::Comment { text: text.into() },
            &actor,
        )
        .map_err(uncommented)?;
        self.tell(
            &p,
            &format!(
                "{actor} commented on {}:\n\n{text}\n\nPass it to whichever agent holds {bead}. Ask them to reply in a comment on that task in the project’s tracker.",
                self.title(&p, bead)
            ),
        )
    }
    fn screen(&self, project: &str, agent: &str) -> Result<Vec<String>, String> {
        crate::agents::peek(&self.bridge, &self.project(project)?, agent, false)
            .map(|s| s.lines)
            .map_err(|e| e.to_string())
    }
    fn held_prompts(&self, project: &str, agents: &[String]) -> Result<PromptRead, String> {
        let stopped = || self.stop.is_stopped();
        crate::prompt_route::read(&self.bridge, &self.project(project)?, agents, &stopped)
            .map_err(|e| e.to_string())
    }
    fn press(&self, project: &str, agent: &str, expect: &str, key: &str) -> Result<(), String> {
        let p = self.project(project)?;
        let k = self.bridge.kitchen_of(&p).map_err(|e| e.to_string())?;
        self.bridge
            .kitchen_call(
                &k.host,
                &k.name,
                &["press", &format!("--expect={expect}"), "--", agent, key],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    fn stopped(&self) -> bool {
        self.stop.is_stopped()
    }
}

/// The organization the signed-in person picked at sign-in: a room belongs to one.
fn signed_in_org() -> Result<String, String> {
    match crate::auth::person().map_err(|e| e.to_string())? {
        None => Err("Sign up or log in first to pair a phone.".into()),
        Some(p) => p.org.filter(|o| !o.is_empty()).ok_or_else(|| {
            "Your sign-in has no organization. Sign out, log in again and pick your team's organization.".into()
        }),
    }
}

fn socket_url(rec: &Record) -> String {
    let base = rec
        .relay
        .replacen("https://", "wss://", 1)
        .replacen("http://", "ws://", 1);
    format!("{base}/api/rooms/{}/ws", rec.room)
}

/// What "Pair iPhone" shows: the link and its QR code (both carry the room key).
#[derive(Serialize)]
pub struct Pairing {
    pub link: String,
    pub svg: String,
}

/// The running control room and its stop flag.
type Running = (Arc<Mutex<Control>>, Arc<AtomicBool>);

/// What Settings shows about phones.
#[derive(Debug, Serialize)]
pub struct Phones {
    pub paired: bool,
    pub devices: Vec<api::Device>,
    /// Why the list couldn't be read; unpairing works without it.
    pub error: Option<String>,
}

/// Why the phones of a pairing on a relay this app doesn't trust aren't listed.
const OTHER_SERVER: &str =
    "this pairing is on a server Yoke doesn't use. Unpair, then pair your iPhone again";

/// This Mac's control room, kept connected on its own thread once it exists.
pub struct Controls {
    pub inbox: Arc<crate::phone_inbox::Inbox>,
    dir: PathBuf,
    bridge: Arc<KitchenBridge>,
    threads: Arc<Threads>,
    stop: Arc<crate::stop::Stop>,
    live: Mutex<Option<Running>>,
    /// Held while the room is being made, so two clicks make one room.
    creating: Mutex<()>,
    /// Set by the global stop: no connection runs until Resume. The pairing is kept.
    halted: AtomicBool,
    /// The connection thread, so Resume waits for a halted one to end first.
    loops: Mutex<Vec<std::thread::JoinHandle<()>>>,
}

impl Controls {
    pub fn new(
        dir: PathBuf,
        bridge: Arc<KitchenBridge>,
        threads: Arc<Threads>,
        stop: Arc<crate::stop::Stop>,
    ) -> Controls {
        Controls {
            inbox: Arc::new(crate::phone_inbox::Inbox::default()),
            dir,
            bridge,
            threads,
            stop,
            live: Mutex::new(None),
            creating: Mutex::new(()),
            halted: AtomicBool::new(false),
            loops: Mutex::new(Vec::new()),
        }
    }

    /// The control room while its connection runs; not while halted.
    fn running(&self) -> Option<Arc<Mutex<Control>>> {
        self.live
            .lock()
            .unwrap()
            .as_ref()
            .filter(|(_, stop)| !stop.load(Ordering::Relaxed))
            .map(|(c, _)| Arc::clone(c))
    }

    fn start(&self, c: Control) -> Arc<Mutex<Control>> {
        let url = socket_url(&c.rec);
        let mut live = self.live.lock().unwrap();
        let kept = live.as_ref().and_then(|(old, stopped)| {
            let previous = old.lock().unwrap_or_else(|e| e.into_inner());
            if !stopped.load(Ordering::Relaxed)
                || previous.retired
                || previous.rec.room != c.rec.room
                || previous.rec.key != c.rec.key
                || previous.inbox_jobs.is_empty()
            {
                return None;
            }
            // Resume keeps replies already requested from the window.
            Some(Arc::clone(old))
        });
        let ctl = kept.unwrap_or_else(|| Arc::new(Mutex::new(c)));
        let stop = Arc::new(AtomicBool::new(false));
        let (run_ctl, run_stop) = (Arc::clone(&ctl), Arc::clone(&stop));
        let host = AppHost {
            inbox: Arc::clone(&self.inbox),
            bridge: Arc::clone(&self.bridge),
            threads: Arc::clone(&self.threads),
            stop: Arc::clone(&self.stop),
        };
        // Under the lock `halt` takes, so a start racing the stop stays stopped.
        let halted = self.halted.load(Ordering::SeqCst);
        stop.store(halted, Ordering::Relaxed);
        if !halted {
            let t = crate::stop::spawn("control-room", move || {
                run(
                    &run_ctl,
                    &host,
                    &crate::relay::clerk_token(),
                    &url,
                    &run_stop,
                )
            });
            crate::stop::keep(&self.loops, t);
        }
        if let Some((_, old)) = live.replace((Arc::clone(&ctl), stop)) {
            old.store(true, Ordering::Relaxed);
        }
        ctl
    }

    /// Carry out a stop the phone was told is done but that isn't saved as run, or connect the
    /// saved control room.
    pub fn start_saved(&self) {
        // Nothing connects after the stop: Resume starts the room again through `Halt::resume`.
        if !self.run_pending_stop() {
            self.connect_saved();
        }
    }

    /// Run the phone's stop if it was acked but Yoke quit before it ran, or couldn't save that it
    /// did; whether there was one. Stopping while stopped changes nothing, so one that did run is
    /// harmless. Never called from `Halt::resume`: the stop halts every governed piece, which
    /// waits for the lock a resuming piece holds.
    fn run_pending_stop(&self) -> bool {
        let pending = || {
            let saved = Control::load(&self.dir).ok().flatten();
            saved.filter(Control::stop_pending)
        };
        if pending().is_none() {
            return false;
        }
        // Not under `creating`, which a resuming piece takes while the stop waits for it.
        let st = self.stop.stop("phone");
        let _one = self.creating.lock().unwrap_or_else(|e| e.into_inner());
        // Read again: the room may have been unpaired meanwhile.
        if let Some(mut c) = pending() {
            c.stop_ran(&st);
        }
        true
    }

    /// Connect the saved control room, if this Mac has one on a relay it trusts.
    fn connect_saved(&self) {
        let _one = self.creating.lock().unwrap_or_else(|e| e.into_inner());
        match Control::load(&self.dir) {
            Ok(Some(c)) if crate::relay::trusted(&c.rec.relay, &crate::relay::base()) => {
                if self.running().is_none() {
                    self.start(c);
                }
            }
            Ok(Some(_)) => eprintln!(
                "yoke: the control room is on a relay this app doesn't use; not connecting it"
            ),
            Ok(None) => {}
            Err(e) => eprintln!("yoke: the control room couldn't be read: {e}"),
        }
    }

    /// The pairing link and QR code, making the control room first if there is none.
    pub fn pair(&self) -> Result<Pairing, String> {
        let _one = self.creating.lock().unwrap_or_else(|e| e.into_inner());
        let ctl = match self.running() {
            Some(c) => c,
            None => match Control::load(&self.dir).map_err(|e| e.to_string())? {
                Some(c) if crate::relay::trusted(&c.rec.relay, &crate::relay::base()) => {
                    self.start(c)
                }
                _ => {
                    let base = crate::relay::base();
                    let room = api::create(&base, &crate::relay::clerk_token(), &signed_in_org()?)?;
                    let c = Control::new(
                        &self.dir,
                        Record {
                            relay: base,
                            room,
                            key: RoomKey::random().encode(),
                            last_seq: 0,
                            done: VecDeque::new(),
                            announced: Vec::new(),
                            seen: BTreeMap::new(),
                            stop_pending: false,
                            stop_ids: Vec::new(),
                            stop_report: None,
                        },
                    )
                    .map_err(|e| e.to_string())?;
                    c.save().map_err(|e| e.to_string())?;
                    self.start(c)
                }
            },
        };
        // Read before taking the control room: scutil is a process call.
        let mac = computer_name();
        let link = ctl
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pair_link(&mac);
        Ok(Pairing {
            svg: qr_svg(&link)?,
            link,
        })
    }

    /// Whether a pairing code has been made since the last unpair, and the phones that get alerts.
    /// A phone that turned alerts off holds the key too, so `paired` doesn't wait on the list.
    pub fn phones(&self) -> Result<Phones, String> {
        self.phones_with(&crate::relay::base(), &crate::relay::clerk_token())
    }

    /// `phones`, for an app that uses the relay `base` and signs in with `token`.
    fn phones_with(&self, base: &str, token: &crate::relay::Token) -> Result<Phones, String> {
        let (relay, room) = match Control::load(&self.dir) {
            Ok(Some(c)) => (c.rec.relay, c.rec.room),
            Ok(None) => {
                return Ok(Phones {
                    paired: false,
                    devices: Vec::new(),
                    error: None,
                })
            }
            // The key may still be on disk: keep Unpair on offer, which removes it.
            // Not the error itself: a parse error can quote the file, which holds the key.
            Err(_) => {
                eprintln!("yoke: the saved control room couldn't be read");
                return Ok(Phones {
                    paired: true,
                    devices: Vec::new(),
                    error: Some("the saved pairing couldn't be read. Unpair to clear it".into()),
                });
            }
        };
        // The sign-in goes only to a relay this app trusts, never to one a file names.
        let listed = if crate::relay::trusted(&relay, base) {
            api::devices(&relay, &room, token)
        } else {
            Err(OTHER_SERVER.into())
        };
        let (devices, error) = match listed {
            Ok(d) => (d, None),
            Err(e) => (Vec::new(), Some(e)),
        };
        Ok(Phones {
            paired: true,
            devices,
            error,
        })
    }

    /// Cut off every paired phone. They all hold the one room key and sign in as this
    /// Mac's owner, so the relay can't tell them apart: the room and key are forgotten,
    /// and the next Pair iPhone makes new ones. A phone with the old key reaches a room
    /// this Mac never joins again.
    pub fn unpair(&self) -> Result<(), String> {
        let _one = self.creating.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((ctl, stop)) = self.live.lock().unwrap().take() {
            stop.store(true, Ordering::Relaxed);
            // Under the room's own lock: once retired, the old connection carries out no
            // command and sends nothing, even if it outlives the wait below, and can't save
            // the room back.
            ctl.lock().unwrap_or_else(|e| e.into_inner()).retired = true;
        }
        crate::stop::wait_ended(&self.loops, crate::stop::SETTLE_LIMIT);
        self.inbox.clear();
        match std::fs::remove_file(path(&self.dir)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("The pairing couldn't be forgotten: {e}")),
        }
    }
}

impl crate::stop::Halt for Controls {
    /// The phone's connection ends within a tick; its pairing is kept.
    fn halt(&self) {
        let live = self.live.lock().unwrap();
        self.halted.store(true, Ordering::SeqCst);
        if let Some((_, stop)) = live.as_ref() {
            stop.store(true, Ordering::Relaxed);
        }
    }

    /// Waits for the halted connection to end, so two never handle one command. Then a phone's
    /// stop still saved as not run runs, and `resume` finds the Mac stopped again.
    fn settle(&self) {
        crate::stop::wait_ended(&self.loops, crate::stop::SETTLE_LIMIT);
        self.run_pending_stop();
    }

    fn resume(&self) {
        self.halted.store(false, Ordering::SeqCst);
        self.connect_saved();
    }
}

/// Keep the control room connected until `stop`: reconnect with backoff,
/// handle the phone's commands, and send what changed every few seconds.
pub fn run(
    ctl: &Mutex<Control>,
    host: &(dyn Host + Sync),
    token: &crate::relay::Token,
    url: &str,
    stop: &AtomicBool,
) {
    let mut queue: VecDeque<Wire> = VecDeque::new();
    let mut backoff = Duration::from_secs(1);
    while !stop.load(Ordering::Relaxed) {
        let (greeted, r) = session(ctl, host, token, url, stop, &mut queue);
        // A stop whose ack or report couldn't be sent still stops; its report is kept for the
        // next connection and the phone's retry.
        stop_if_asked(ctl, host);
        if let Err(e) = r {
            eprintln!("yoke: control room connection: {e}");
        }
        backoff = if greeted {
            Duration::from_secs(1)
        } else {
            (backoff * 2).min(BACKOFF_MAX)
        };
        let until = Instant::now() + backoff;
        while Instant::now() < until && !stop.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

/// One connection. The projects are read on a second thread, holding the
/// control room only to turn a finished look into frames, so a slow kitchen
/// never holds up the phone's commands or the socket's pings.
fn session(
    ctl: &Mutex<Control>,
    host: &(dyn Host + Sync),
    token: &crate::relay::Token,
    url: &str,
    stop: &AtomicBool,
    queue: &mut VecDeque<Wire>,
) -> (bool, Result<(), String>) {
    let lock = || ctl.lock().unwrap_or_else(|e| e.into_inner());
    let token = match token(&crate::relay::socket_server(url)) {
        Ok(t) => t,
        Err(e) => return (false, Err(format!("not signed in: {e}"))),
    };
    let mut ws = match crate::relay::connect(url) {
        Ok(ws) => ws,
        Err(e) => return (false, Err(e)),
    };
    if let Err(e) = ws.send(Message::text(lock().auth(&token))) {
        return (false, Err(e.to_string()));
    }
    let (live, greeted) = (AtomicBool::new(true), AtomicBool::new(false));
    let (tx, rx) = mpsc::channel::<Vec<Wire>>();
    // one-shot: one connection's sender, ended with it (it checks the stop)
    let result = std::thread::scope(|scope| {
        let (live, greeted_ref) = (&live, &greeted);
        let look_tx = tx;
        scope.spawn(move || {
            let mut last: Option<Instant> = None;
            while live.load(Ordering::Relaxed) && !stop.load(Ordering::Relaxed) {
                if greeted_ref.load(Ordering::Relaxed) && last.is_none_or(|t| t.elapsed() >= TICK) {
                    last = Some(Instant::now());
                    let go = || live.load(Ordering::Relaxed) && !stop.load(Ordering::Relaxed);
                    if let Some(l) = look_while(host, &go).filter(|_| go()) {
                        let out = {
                            let mut c = lock();
                            let mut out = c.take(l);
                            out.extend(c.release(host));
                            out
                        };
                        if look_tx.send(out).is_err() {
                            return;
                        }
                    }
                } else {
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        });
        let r = pump(&mut ws, ctl, host, stop, queue, &greeted, &rx);
        live.store(false, Ordering::Relaxed);
        (greeted.load(Ordering::Relaxed), r)
    });
    // Keep frames prepared while the socket closed for the next connection.
    queue.extend(rx.try_iter().flatten());
    result
}

/// Where a stop left the swarms, as the phone reads it. Each swarm is `{"name", "host"}`, with
/// no `host` for this Mac's own.
fn stopped(st: &crate::stop::StopState) -> serde_json::Value {
    use crate::stop::Outcome;
    let with = |f: &dyn Fn(Outcome) -> bool| -> Vec<serde_json::Value> {
        st.kitchens
            .iter()
            .filter(|k| f(k.result))
            .map(|k| {
                let mut named = serde_json::json!({"name": k.name});
                // This Mac's own kitchens need no host to tell them apart.
                if k.host != crate::store::LOCAL {
                    named["host"] = k.host.clone().into();
                }
                named
            })
            .collect()
    };
    let mut report = serde_json::json!({
        // Of the swarms alone: what else the stop waits for is in `finishing`, which a phone from
        // before it doesn't read.
        "settled": st.swept,
        "checked": st.checked && st.kitchens_problem.is_none(),
        "stopping": with(&|r| r == Outcome::Pending),
        "not_stopped": with(&|r| matches!(r, Outcome::Running | Outcome::Unreachable)),
    });
    if !st.finishing.is_empty() {
        report["finishing"] = st.finishing.clone().into();
    }
    report
}

/// Carry out a stop the phone asked for, outside the control room's lock (the stop halts it),
/// and keep its report until it is sent.
fn stop_if_asked(ctl: &Mutex<Control>, host: &(dyn Host + Sync)) {
    let lock = || ctl.lock().unwrap_or_else(|e| e.into_inner());
    if !lock().stop_pending() {
        return;
    }
    let st = host.stop_all();
    lock().stop_ran(&st);
}

/// Start window requests without waiting; replies stay in the room across sockets.
fn advance_inbox(ctl: &Mutex<Control>, host: &dyn Host) -> Vec<Wire> {
    let lock = || ctl.lock().unwrap_or_else(|e| e.into_inner());
    let mut out = Vec::new();
    loop {
        let Some((id, action)) = lock().next_inbox() else {
            break;
        };
        match host.begin_inbox(action) {
            Ok(reply) => {
                if let Some(job) = lock().inbox_jobs.iter_mut().find(|job| job.id == id) {
                    job.reply = Some(reply);
                }
            }
            Err(error) => out.extend(lock().finish_inbox(&id, Err(error))),
        }
    }
    let finished: Vec<_> = lock()
        .inbox_jobs
        .iter()
        .filter_map(|job| {
            job.reply
                .as_ref()?
                .poll()
                .map(|result| (job.id.clone(), result))
        })
        .collect();
    for (id, result) in finished {
        out.extend(lock().finish_inbox(&id, result));
    }
    out
}

fn pump(
    ws: &mut crate::relay::Socket,
    ctl: &Mutex<Control>,
    host: &(dyn Host + Sync),
    stop: &AtomicBool,
    queue: &mut VecDeque<Wire>,
    greeted: &AtomicBool,
    looked: &mpsc::Receiver<Vec<Wire>>,
) -> Result<(), String> {
    let lock = || ctl.lock().unwrap_or_else(|e| e.into_inner());
    let (mut heard, mut pinged) = (Instant::now(), Instant::now());
    loop {
        if stop.load(Ordering::Relaxed) {
            let _ = ws.close(None);
            return Ok(());
        }
        if heard.elapsed() >= DEAD_AFTER {
            return Err("no word from the relay; reconnecting".into());
        }
        while let Ok(frames) = looked.try_recv() {
            queue.extend(frames);
        }
        if pinged.elapsed() >= PING_EVERY {
            pinged = Instant::now();
            ws.send(Message::Ping(Vec::new()))
                .map_err(|e| e.to_string())?;
        }
        match ws.read() {
            Ok(Message::Text(t)) => {
                heard = Instant::now();
                match serde_json::from_str::<Wire>(&t) {
                    Ok(f) => {
                        if f.kind == "hello" {
                            lock().new_connection();
                            greeted.store(true, Ordering::Relaxed);
                        }
                        queue.extend(lock().on_frame(f, host));
                    }
                    Err(e) => eprintln!("yoke: an unreadable control frame: {e}"),
                }
            }
            Ok(Message::Close(c)) => {
                let code = c.map(|c| u16::from(c.code));
                return Err(format!(
                    "the relay closed the phone's connection ({code:?})"
                ));
            }
            Ok(_) => heard = Instant::now(),
            Err(tungstenite::Error::Io(e))
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) => {}
            Err(e) => return Err(e.to_string()),
        }
        if greeted.load(Ordering::Relaxed) {
            queue.extend(advance_inbox(ctl, host));
            // Checked per frame: an unpair may stop the room during the read or the sends.
            while let Some(f) = queue.front().filter(|_| !stop.load(Ordering::Relaxed)) {
                ws.send(Message::text(
                    serde_json::to_string(f).expect("serializable"),
                ))
                .map_err(|e| e.to_string())?;
                queue.pop_front();
            }
            // After its ack went out: the stop halts this room, which closes the socket once
            // the report is sent (the stop flag is already set, so it goes past the queue).
            // A report a dropped socket kept goes out on the next connection.
            stop_if_asked(ctl, host);
            let reports = lock().unsent_reports();
            if !reports.is_empty() {
                for r in &reports {
                    ws.send(Message::text(
                        serde_json::to_string(r).expect("serializable"),
                    ))
                    .map_err(|e| e.to_string())?;
                }
                lock().reports_sent();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reflected_host_ciphertext_cannot_become_a_phone_command() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, host) = (control(d.path()), Fake::new());
        let mut reflected = c.out("control", "reflect", &serde_json::json!({"op": "stop"}));
        reflected.seq = Some(1);
        reflected.from = Some(OWNER.into());
        reflected.device = Some("remote".into());
        assert!(c.on_frame(reflected, &host).is_empty());
        assert!(!c.rec.stop_pending);
        assert!(c.rec.done.is_empty());
    }

    #[test]
    fn a_card_that_moved_isnt_said_to_have_failed_when_its_comment_did() {
        let unread = || BridgeError::Unconfirmed("The answer couldn't be read.".into());
        assert_eq!(
            moved_without_its_comment("Done", unread()),
            "The card moved to Done, but Yoke can't tell whether the comment about it was added, so no agent was told. The answer couldn't be read."
        );
        assert_eq!(
            moved_without_its_comment("Done", BridgeError::Refused("Nobody was asked.".into())),
            "The card moved to Done, but the comment about it wasn't added, so no agent was told. Nobody was asked."
        );
        // bd can have added the comment before its time ran out.
        let late = moved_without_its_comment("Done", BridgeError::Timeout("bd".into()));
        assert!(late.contains("can't tell whether the comment"), "{late}");
        // The phone shows these words as they are, with none of the error's own in front.
        assert_eq!(unwritten(unread()), "The answer couldn't be read.");
    }

    #[test]
    fn a_comment_that_may_have_been_added_says_to_look_before_sending_it_again() {
        assert_eq!(
            uncommented(BridgeError::Unconfirmed("The answer couldn't be read.".into())),
            "Yoke can't tell whether that comment was added, so no agent was told. Look at the task's comments before sending it again."
        );
        assert_eq!(
            uncommented(BridgeError::Timeout("bd".into())),
            uncommented(BridgeError::Unconfirmed("bd".into()))
        );
        let refused = BridgeError::Refused("Viewers can't change this project's tasks.".into());
        assert_eq!(
            uncommented(refused),
            "Viewers can't change this project's tasks."
        );
    }

    #[test]
    fn a_control_file_that_wont_parse_never_echoes_its_values() {
        let d = tempfile::tempdir().unwrap();
        let secret = "s3cr3t-room-key-AAAA";
        for body in [
            format!(r#"{{"relay":"r","room":"x","key":"{secret}","last_seq":"{secret}"}}"#),
            format!(r#"{{"relay":"r","room":"x","key":{{"{secret}":1}}}}"#),
            format!(r#"{{"relay":"r","room":"x","key":"{secret}""#),
        ] {
            std::fs::write(path(d.path()), body).unwrap();
            let e = Control::load(d.path()).err().expect("unreadable");
            assert!(!format!("{e} {e:?}").contains(secret), "leaked in: {e:?}");
        }
    }

    #[test]
    fn the_stop_disconnects_the_phone_and_keeps_its_pairing() {
        use crate::stop::Halt;
        let d = tempfile::tempdir().unwrap();
        let bridge = Arc::new(KitchenBridge::open_unresolved(crate::store::Store::new(
            d.path().to_path_buf(),
        )));
        let cs = Controls::new(
            d.path().to_path_buf(),
            bridge,
            Arc::new(Threads::new(d.path())),
            Arc::new(crate::stop::Stop::load(d.path())),
        );
        let rec = || Record {
            // Nothing listens here, so the test reaches no relay.
            relay: "http://127.0.0.1:9".into(),
            room: "r".into(),
            key: RoomKey::random().encode(),
            last_seq: 0,
            done: VecDeque::new(),
            announced: Vec::new(),
            seen: BTreeMap::new(),
            stop_pending: false,
            stop_ids: Vec::new(),
            stop_report: None,
        };
        cs.start(Control::new(d.path(), rec()).unwrap());
        assert!(cs.running().is_some());
        cs.halt();
        assert!(cs.running().is_none(), "disconnected");
        cs.start(Control::new(d.path(), rec()).unwrap());
        assert!(
            cs.running().is_none(),
            "a start while stopped doesn't connect"
        );
        cs.halt();
    }
    #[test]
    fn unpairing_forgets_the_room_key_so_no_phone_keeps_control() {
        let d = tempfile::tempdir().unwrap();
        let bridge = Arc::new(KitchenBridge::open_unresolved(crate::store::Store::new(
            d.path().to_path_buf(),
        )));
        let cs = Controls::new(
            d.path().to_path_buf(),
            bridge,
            Arc::new(Threads::new(d.path())),
            Arc::new(crate::stop::Stop::load(d.path())),
        );
        let c = Control::new(
            d.path(),
            Record {
                // Nothing listens here, so the test reaches no relay.
                relay: "http://127.0.0.1:9".into(),
                room: "r".into(),
                key: RoomKey::random().encode(),
                last_seq: 0,
                done: VecDeque::new(),
                announced: Vec::new(),
                seen: BTreeMap::new(),
                stop_pending: false,
                stop_ids: Vec::new(),
                stop_report: None,
            },
        )
        .unwrap();
        c.save().unwrap();
        let old = cs.start(c);
        assert!(cs.phones().unwrap().paired);

        cs.unpair().unwrap();
        assert!(cs.running().is_none(), "the old room's connection ends");
        assert!(Control::load(d.path()).unwrap().is_none(), "key forgotten");
        old.lock().unwrap().persist();
        assert!(
            Control::load(d.path()).unwrap().is_none(),
            "the old connection can't save the key back"
        );
        assert!(!cs.phones().unwrap().paired);
        cs.unpair().unwrap();

        std::fs::write(path(d.path()), "not json").unwrap();
        let p = cs.phones().unwrap();
        assert!(
            p.paired && p.error.is_some(),
            "an unreadable pairing can still be unpaired"
        );
        cs.unpair().unwrap();
        assert!(!path(d.path()).exists());
    }

    /// The owner's phone's beat with nonce `n`, as the relay passes it on.
    fn phone_beat(c: &Control, from: &str, device: &str, n: u64) -> Wire {
        let plain = serde_json::json!({"remote": "online", "n": n}).to_string();
        Wire {
            v: 1,
            from: Some(from.into()),
            device: Some(device.into()),
            kind: "presence".into(),
            body: Some(c.key.seal(
                Sender::Remote,
                "presence",
                &c.rec.room,
                "remote",
                plain.as_bytes(),
            )),
            ..Wire::default()
        }
    }

    #[test]
    fn presence_renews_only_the_owners_view_without_logging_a_command() {
        let d = tempfile::tempdir().unwrap();
        let mut c = control(d.path());
        let inbox = Arc::new(crate::phone_inbox::Inbox::default());
        inbox.publish(serde_json::json!([]));
        let (tx, rx) = mpsc::channel();
        inbox.attach(Box::new(move |request| {
            tx.send(serde_json::to_value(request).unwrap()).unwrap();
            Ok(())
        }));
        let host = AppHost {
            inbox,
            bridge: Arc::new(KitchenBridge::open_unresolved(crate::store::Store::new(
                d.path().to_path_buf(),
            ))),
            threads: Arc::new(Threads::new(d.path())),
            stop: Arc::new(crate::stop::Stop::load(d.path())),
        };
        let mut beat = phone_beat(&c, OWNER, "remote", 1);
        beat.body = Some(c.key.seal(Sender::Remote, "presence", &c.rec.room, "remote", serde_json::json!({"remote":"online", "n":1, "inbox_version":null, "inbox_view":{"item":"task", "view":"phone"}}).to_string().as_bytes()));
        let out = c.on_frame(beat.clone(), &host);
        assert!(out.iter().all(|f| f.kind == "presence"));
        assert!(
            rx.try_iter()
                .any(|r| r["kind"] == "renew" && r["item"] == "task" && r["view"] == "phone"),
            "the owners heartbeat renews its displayed view"
        );
        assert!(c.rec.done.is_empty());
        assert!(!c.log.exists());
        beat.from = Some("another-person".into());
        c.on_frame(beat, &host);
        assert!(rx.try_iter().all(|r| r["kind"] != "renew"));
    }

    #[test]
    fn the_mac_answers_its_owners_phone_with_the_phones_own_nonce() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let out = c.on_frame(phone_beat(&c, OWNER, "remote", 41), &h);
        assert_eq!(kinds(&out), ["presence"]);
        assert_eq!(
            open(&c, &out[0]),
            serde_json::json!({"host": "online", "n": 41})
        );
        assert!(c
            .on_frame(phone_beat(&c, "user_other", "remote", 42), &h)
            .is_empty());
        assert!(c.on_frame(phone_beat(&c, OWNER, "host", 43), &h).is_empty());
        let mut bare = phone_beat(&c, OWNER, "remote", 0);
        bare.body = Some(c.key.seal(
            Sender::Remote,
            "presence",
            &c.rec.room,
            "remote",
            br#"{"remote":"online"}"#,
        ));
        assert!(c.on_frame(bare, &h).is_empty(), "nothing to echo");
        let mut mine = phone_beat(&c, OWNER, "remote", 45);
        mine.body = Some(c.key.seal(
            Sender::Host,
            "presence",
            &c.rec.room,
            "host",
            br#"{"host":"online","n":45}"#,
        ));
        assert!(
            c.on_frame(mine, &h).is_empty(),
            "its own answer, relabelled, isn't the phone"
        );
        c.retired = true;
        assert!(c
            .on_frame(phone_beat(&c, OWNER, "remote", 44), &h)
            .is_empty());
    }

    #[test]
    fn the_answer_to_the_phones_beat_goes_out_at_once() {
        let d = tempfile::tempdir().unwrap();
        let ctl = Mutex::new(control(d.path()));
        let halt = Arc::new(AtomicBool::new(false));
        let h = StopHost {
            inbox_gate: None,
            stop: Arc::new(crate::stop::Stop::load(d.path())),
            halt: Arc::clone(&halt),
            wait: STOP_REPORT_WAIT,
        };
        let token: crate::relay::Token = Arc::new(|_| Ok("t".into()));
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/api/rooms/r1/ws", l.local_addr().unwrap());
        let phone = phone_beat(&ctl.lock().unwrap(), OWNER, "remote", 7);
        let (answer, took) = std::thread::scope(|s| {
            let relay = s.spawn(|| {
                // Ends the Mac's loop however this ends, a failed read included.
                struct Halt<'a>(&'a AtomicBool);
                impl Drop for Halt<'_> {
                    fn drop(&mut self) {
                        self.0.store(true, Ordering::Relaxed);
                    }
                }
                let _halt = Halt(&halt);
                let (tcp, _) = l.accept().unwrap();
                tcp.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
                let mut ws = tungstenite::accept(tcp).unwrap();
                let _auth = ws.read().unwrap();
                ws.send(Message::text(serde_json::to_string(&hello()).unwrap()))
                    .unwrap();
                let asked = Instant::now();
                ws.send(Message::text(serde_json::to_string(&phone).unwrap()))
                    .unwrap();
                loop {
                    if let Message::Text(t) = ws.read().unwrap() {
                        let f: Wire = serde_json::from_str(&t).unwrap();
                        if f.kind == "presence" {
                            return (f, asked.elapsed());
                        }
                    }
                }
            });
            run(&ctl, &h, &token, &url, &halt);
            relay.join().unwrap()
        });
        assert_eq!(open(&ctl.lock().unwrap(), &answer)["n"], 7);
        assert!(took < TICK / 2, "answered on arrival: {took:?}");
    }

    #[test]
    fn phones_paired_on_an_untrusted_relay_are_not_asked_for_and_can_still_be_unpaired() {
        let d = tempfile::tempdir().unwrap();
        let cs = Controls::new(
            d.path().to_path_buf(),
            Arc::new(KitchenBridge::open_unresolved(crate::store::Store::new(
                d.path().to_path_buf(),
            ))),
            Arc::new(Threads::new(d.path())),
            Arc::new(crate::stop::Stop::load(d.path())),
        );
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.set_nonblocking(true).unwrap();
        let relay = format!("http://{}", l.local_addr().unwrap());
        let rec = serde_json::json!({
            "relay": relay, "room": "r", "key": RoomKey::random().encode(), "last_seq": 0,
        });
        std::fs::write(path(d.path()), rec.to_string()).unwrap();
        let asked = Arc::new(AtomicBool::new(false));
        let token: crate::relay::Token = {
            let asked = Arc::clone(&asked);
            Arc::new(move |_| {
                asked.store(true, Ordering::SeqCst);
                Ok("tok".into())
            })
        };
        let phones = cs.phones_with("https://yoke.is", &token).unwrap();
        assert_eq!(
            l.accept().unwrap_err().kind(),
            io::ErrorKind::WouldBlock,
            "nothing reached the relay"
        );
        assert!(!asked.load(Ordering::SeqCst), "the sign-in wasn't read");
        assert!(phones.paired, "Unpair stays on offer");
        assert!(phones.devices.is_empty());
        assert_eq!(
            phones.error.as_deref(),
            Some(
                "this pairing is on a server Yoke doesn't use. Unpair, then pair your iPhone again"
            )
        );
        assert_eq!(
            cs.phones().unwrap().error,
            phones.error,
            "with this app's own relay"
        );
        cs.unpair().unwrap();
        assert!(!cs.phones_with("https://yoke.is", &token).unwrap().paired);
    }

    #[test]
    fn a_phone_list_the_room_failed_is_not_blamed_on_sign_in() {
        let listed = |header: &'static str| {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let base = format!("http://{}", l.local_addr().unwrap());
            let relay = std::thread::spawn(move || {
                use std::io::{BufRead, Write};
                let (tcp, _) = l.accept().unwrap();
                let mut lines = std::io::BufReader::new(&tcp).lines();
                let asked = lines.next().unwrap().unwrap();
                while !lines.next().unwrap().unwrap().is_empty() {}
                write!(
                    &tcp,
                    "HTTP/1.1 503 Service Unavailable\r\n{header}content-length: 2\r\nconnection: close\r\n\r\n{{}}"
                )
                .unwrap();
                asked
            });
            let token: crate::relay::Token = Arc::new(|_| Ok("tok".into()));
            let got = api::devices(&base, "r1", &token).unwrap_err();
            assert_eq!(relay.join().unwrap(), "GET /api/rooms/r1/devices HTTP/1.1");
            got
        };
        assert_eq!(
            listed("x-yoke-error: room_unavailable\r\n"),
            "Yoke's server can't open your phone pairing right now. Try again in a minute."
        );
        assert_eq!(
            listed(""),
            "Yoke's server can't reach Yoke's sign-in service"
        );
    }

    #[test]
    fn a_retired_room_carries_out_nothing_its_phones_send() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        c.retired = true;
        let out = c.on_frame(
            cmd(
                &c,
                1,
                "c1",
                serde_json::json!({"op": "send", "project": "P", "text": "@eng1 ship it"}),
            ),
            &h,
        );
        assert!(out.is_empty());
        assert!(h.calls().is_empty());
        assert!(c.tick(&h).is_empty(), "and sends nothing");
    }

    use crate::chat::Author;
    use std::cell::RefCell;

    const OWNER: &str = "user_owner";
    const PROMPT: &str = "\
⏺ Bash(rm -rf target)
╭──────────────────────────────╮
│ Do you want to run this?     │
│ ❯ 1. Yes                     │
│   2. No, and tell Claude what to do differently (esc)│
╰──────────────────────────────╯";

    #[derive(Default)]
    struct Fake {
        inbox: RefCell<Option<serde_json::Value>>,
        agents: RefCell<serde_json::Value>,
        node_error: RefCell<Option<String>>,
        beads: RefCell<serde_json::Value>,
        /// The tasks as an agent has since changed them, which `beads` doesn't show yet.
        changed: RefCell<Option<serde_json::Value>>,
        screen: RefCell<String>,
        /// Reads to find a held agent's prompt, which can press a key of Yoke's own.
        held_reads: RefCell<usize>,
        thread: RefCell<Vec<Event>>,
        calls: RefCell<Vec<String>>,
        fail_beads: RefCell<bool>,
        fail_screen: RefCell<bool>,
        /// An agent whose screen alone can't be read.
        unread_agent: RefCell<Option<&'static str>>,
        /// Where eng1's prompt is, when its project has a lead.
        route: RefCell<Option<crate::prompt_route::Route>>,
        fail_press: RefCell<bool>,
        /// The screen each key leaves, for a menu that changes as it is pressed.
        after: Vec<(&'static str, String)>,
        stopped: RefCell<bool>,
        /// The key someone stops everything just after.
        stops_on: Option<String>,
        /// The key after which its screen can't be read.
        unread_after: Option<String>,
        fail_move: RefCell<bool>,
        move_error: RefCell<Option<String>>,
        agents_error: RefCell<Option<String>>,
        /// The added channels, and which one each message is in.
        channels: RefCell<(Vec<channels::Channel>, BTreeMap<String, String>)>,
        fail_channels: RefCell<bool>,
    }

    impl Fake {
        fn new() -> Fake {
            let f = Fake::default();
            *f.agents.borrow_mut() = serde_json::json!([{"name": "eng1", "state": "busy"}]);
            *f.beads.borrow_mut() = serde_json::json!(
                [{"id": "yoke-1", "title": "Ship", "status": "in_progress", "labels": []}]
            );
            f
        }
        fn blocked(&self, screen: &str) {
            *self.agents.borrow_mut() = serde_json::json!([{"name": "eng1", "state": "busy", "blocked": {"reason": "permission prompt"}}]);
            *self.screen.borrow_mut() = screen.into();
        }
        fn calls(&self) -> Vec<String> {
            self.calls.borrow().clone()
        }
    }

    impl Host for Fake {
        fn inbox(&self) -> Option<serde_json::Value> {
            self.inbox.borrow().clone()
        }
        fn begin_inbox(
            &self,
            action: crate::phone_inbox::Action,
        ) -> Result<crate::phone_inbox::Pending, String> {
            self.calls
                .borrow_mut()
                .push(format!("inbox:{}:{}", action.item, action.action));
            Ok(crate::phone_inbox::Pending::ready(Ok(())))
        }
        fn projects(&self) -> Result<Vec<(String, String)>, String> {
            Ok(vec![("P".into(), "Yoke".into())])
        }
        fn name(&self) -> String {
            "Dan Rodio".into()
        }
        fn agents(&self, _: &str) -> Result<Vec<AgentState>, String> {
            if let Some(e) = self.agents_error.borrow().clone() {
                return Err(e);
            }
            Ok(serde_json::from_value(self.agents.borrow().clone()).unwrap())
        }
        fn node_agents(
            &self,
            projects: &[(String, String)],
        ) -> BTreeMap<String, Result<Vec<AgentState>, String>> {
            let Some(e) = self.node_error.borrow().clone() else {
                return BTreeMap::new();
            };
            let failed = projects.iter().map(|(id, _)| (id.clone(), Err(e.clone())));
            failed.collect()
        }
        fn beads(&self, _: &str) -> Result<Vec<crate::beads::Bead>, String> {
            if *self.fail_beads.borrow() {
                return Err("bd failed".into());
            }
            Ok(serde_json::from_value(self.beads.borrow().clone()).unwrap())
        }
        fn beads_now(&self, project: &str) -> Result<Vec<crate::beads::Bead>, String> {
            match self.changed.borrow().clone() {
                Some(now) => Ok(serde_json::from_value(now).unwrap()),
                None => self.beads(project),
            }
        }
        fn thread(&self, _: &str) -> Result<Vec<Event>, String> {
            Ok(self.thread.borrow().clone())
        }
        fn saved_thread(&self, p: &str) -> Result<Vec<Event>, String> {
            self.thread(p)
        }
        fn channels(&self, _: &str) -> Result<(View, Written), String> {
            if *self.fail_channels.borrow() {
                return Err("channels/P.json: expected value".into());
            }
            let (added, placed) = self.channels.borrow().clone();
            Ok((channels::view_from(&added, placed), Written::default()))
        }
        fn send(&self, p: &str, text: &str, _: &str) -> Result<(), String> {
            self.calls.borrow_mut().push(format!("send {p} {text}"));
            Ok(())
        }
        fn move_card(&self, p: &str, bead: &str, column: &str) -> Result<(), String> {
            if let Some(e) = self.move_error.borrow().clone() {
                return Err(e);
            }
            if *self.fail_move.borrow() {
                return Err("bd failed".into());
            }
            self.calls
                .borrow_mut()
                .push(format!("move {p} {bead} {column}"));
            Ok(())
        }
        fn comment(&self, p: &str, bead: &str, text: &str) -> Result<(), String> {
            self.calls
                .borrow_mut()
                .push(format!("comment {p} {bead} {text}"));
            Ok(())
        }
        fn screen(&self, _: &str, agent: &str) -> Result<Vec<String>, String> {
            if *self.fail_screen.borrow() || *self.unread_agent.borrow() == Some(agent) {
                return Err("kitchen peek failed".into());
            }
            Ok(self.screen.borrow().lines().map(String::from).collect())
        }
        fn held_prompts(&self, p: &str, agents: &[String]) -> Result<PromptRead, String> {
            *self.held_reads.borrow_mut() += 1;
            let roster = self.agents(p)?;
            let (mut prompts, mut unread) = (Vec::new(), Vec::new());
            for name in agents {
                let Ok(s) = self.screen(p, name) else {
                    unread.push(name.clone());
                    continue;
                };
                let backend = || roster.iter().find(|a| a.name == *name)?.backend.clone();
                let found = asks::prompt(&s).map(|x| x.answerable(backend));
                prompts.extend(found.map(|x| asks::prompt_ask(p, name, &x)));
            }
            for a in prompts.iter_mut().filter(|a: &&mut Ask| a.agent == "eng1") {
                a.route = self.route.borrow().clone();
            }
            Ok(PromptRead { prompts, unread })
        }
        fn press(&self, p: &str, agent: &str, expect: &str, key: &str) -> Result<(), String> {
            if *self.fail_press.borrow() {
                return Err("the pane changed".into());
            }
            self.calls
                .borrow_mut()
                .push(format!("press {p} {agent} {key} expect={expect}"));
            if let Some((_, next)) = self.after.iter().find(|(k, _)| *k == key) {
                *self.screen.borrow_mut() = next.clone();
            }
            *self.fail_screen.borrow_mut() |= self.unread_after == Some(key.to_string());
            *self.stopped.borrow_mut() |= self.stops_on == Some(key.to_string());
            Ok(())
        }
        fn stopped(&self) -> bool {
            *self.stopped.borrow()
        }
        fn stop_all(&self) -> crate::stop::StopState {
            self.calls.borrow_mut().push("stop".into());
            crate::stop::StopState::default()
        }
    }

    fn control(dir: &Path) -> Control {
        let mut c = Control::new(
            dir,
            Record {
                relay: "https://relay.test".into(),
                room: "r1".into(),
                key: RoomKey::random().encode(),
                last_seq: 0,
                done: VecDeque::new(),
                announced: Vec::new(),
                seen: BTreeMap::new(),
                stop_pending: false,
                stop_ids: Vec::new(),
                stop_report: None,
            },
        )
        .unwrap();
        c.on_frame(hello(), &Fake::new());
        c
    }

    fn hello() -> Wire {
        Wire {
            kind: "hello".into(),
            host: Some(OWNER.into()),
            ..Wire::default()
        }
    }

    #[test]
    fn inbox_replay_keeps_the_roster_and_a_late_phone_can_request_every_part() {
        let dir = tempfile::tempdir().unwrap();
        let mut c = control(dir.path());
        let host = Fake::new();
        let value = serde_json::json!([{ "id":"long", "body":"🦉".repeat(100_000) }]);
        *host.inbox.borrow_mut() = Some(value.clone());
        let sent = c.tick(&host);
        // The live relay retains only the newest agents frame.
        let roster = sent.iter().rev().find(|f| f.kind == "agents").unwrap();
        assert!(
            open(&c, roster)["projects"].is_array(),
            "the retained roster still lists projects"
        );
        let request = Wire {
            kind: "presence".into(),
            device: Some("remote".into()),
            from: Some(OWNER.into()),
            body: Some(c.key.seal(
                Sender::Remote,
                "presence",
                "r1",
                "phone",
                br#"{"remote":"online","n":1,"inbox_version":null}"#,
            )),
            ..Wire::default()
        };
        let replay = c.on_frame(request, &host);
        let joined: String = replay
            .iter()
            .filter_map(|f| {
                open(&c, f)["inbox_part"]["text"]
                    .as_str()
                    .map(str::to_owned)
            })
            .collect();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&joined).unwrap(),
            value
        );
    }

    #[test]
    fn inbox_work_waits_off_the_socket_so_stop_can_be_received_first() {
        let dir = tempfile::tempdir().unwrap();
        let mut c = control(dir.path());
        let host = Fake::new();
        let action = cmd(
            &c,
            1,
            "inbox-action",
            serde_json::json!({"op":"inbox", "item":"ask", "revision":"v1", "action":"open", "view":"phone"}),
        );
        assert!(
            c.on_frame(action, &host).is_empty(),
            "a window reply is pending, not acknowledged on the socket"
        );
        assert!(
            host.calls().is_empty(),
            "the socket has not waited on the window"
        );
        let stop = cmd(&c, 2, "stop-now", serde_json::json!({"op":"stop"}));
        assert!(!c.on_frame(stop, &host).is_empty());
        assert!(c.stop_pending());
        assert_eq!(c.rec.last_seq, 0, "a restart replays the unfinished action");
    }

    #[test]
    fn an_inbox_window_held_open_leaves_the_room_free_for_presence_and_stop() {
        let dir = tempfile::tempdir().unwrap();
        let mut c = control(dir.path());
        let fake = Fake::new();
        let request = cmd(
            &c,
            1,
            "open",
            serde_json::json!({"op":"inbox", "item":"ask", "revision":"v1", "action":"open", "view":"phone"}),
        );
        c.on_frame(request, &fake);
        let ctl = Mutex::new(c);
        let gate = Arc::new(Gate::default());
        let _release = Release(Arc::clone(&gate));
        let host = StopHost {
            stop: Arc::new(crate::stop::Stop::load(dir.path())),
            halt: Arc::new(AtomicBool::new(false)),
            wait: STOP_REPORT_WAIT,
            inbox_gate: Some(Arc::clone(&gate)),
        };
        assert!(advance_inbox(&ctl, &host).is_empty());
        let mut c = ctl
            .try_lock()
            .expect("a window wait must not hold the room lock");
        let beat = phone_beat(&c, OWNER, "remote", 17);
        assert_eq!(kinds(&c.on_frame(beat, &fake)), ["presence"]);
        let stop = cmd(&c, 2, "stop", serde_json::json!({"op":"stop"}));
        let stopped = c.on_frame(stop, &fake);
        assert_eq!(open(&c, &stopped[0])["ack"]["status"], "done");
        assert!(c.stop_pending());
        drop(c);
        gate.open();
        let deadline = Instant::now() + Duration::from_secs(5);
        while advance_inbox(&ctl, &host).is_empty() {
            assert!(
                Instant::now() < deadline,
                "the window reply reaches the room"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn inbox_actions_use_the_owner_remote_path_and_a_retried_id_acts_once() {
        let dir = tempfile::tempdir().unwrap();
        let mut c = control(dir.path());
        let host = Fake::new();
        let body =
            serde_json::json!({"op":"inbox", "item":"ask", "revision":"v1", "action":"approve"});
        let command = cmd(&c, 1, "inbox-action", body.clone());
        c.on_frame(command.clone(), &host);
        c.on_frame(command, &host);
        assert!(host.calls().is_empty());
        let (id, action) = c.next_inbox().unwrap();
        let result = host.begin_inbox(action).and_then(|pending| pending.wait());
        let out = c.finish_inbox(&id, result);
        assert_eq!(
            open(&c, out.last().unwrap())["ack"],
            serde_json::json!({"status":"done"})
        );
        assert_eq!(host.calls(), ["inbox:ask:approve"]);
        let mut other = cmd(&c, 2, "other-person", body.clone());
        other.from = Some("not-the-owner".into());
        c.on_frame(other, &host);
        let mut extra = body;
        extra["command"] = "shell".into();
        c.on_frame(cmd(&c, 3, "extra-fields", extra), &host);
        assert_eq!(host.calls(), ["inbox:ask:approve"]);
    }

    #[test]
    fn a_long_inbox_keeps_every_item_and_each_sealed_part_fits_the_relay() {
        let dir = tempfile::tempdir().unwrap();
        let mut c = control(dir.path());
        let host = Fake::new();
        let value = serde_json::json!([
            {"id":"long", "body":"🦉".repeat(100_000)},
            {"id":"last", "body":"No row is dropped"}
        ]);
        *host.inbox.borrow_mut() = Some(value.clone());
        c.tick(&host);
        let request = inbox_beat(&c, None, None);
        let frames = c.on_frame(request, &host);
        let mut joined = String::new();
        for f in frames.iter().filter(|f| f.kind == "presence") {
            assert!(f.body.as_ref().unwrap().len() < 256 * 1024);
            let plain = open(&c, f);
            if let Some(text) = plain["inbox_part"]["text"].as_str() {
                joined.push_str(text);
            }
        }
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&joined).unwrap(),
            value
        );
        assert!(c.tick(&host).is_empty());
    }

    /// A heartbeat asks for the Inbox version or completed action it lacks.
    fn inbox_beat(c: &Control, version: Option<&str>, after: Option<&str>) -> Wire {
        let plain = serde_json::json!({"remote":"online", "n":1, "inbox_version":version, "inbox_after":after});
        Wire {
            kind: "presence".into(),
            device: Some("remote".into()),
            from: Some(OWNER.into()),
            body: Some(c.key.seal(
                Sender::Remote,
                "presence",
                "r1",
                "phone",
                plain.to_string().as_bytes(),
            )),
            ..Wire::default()
        }
    }

    #[test]
    fn inbox_audit_keeps_metadata_without_copying_comment_words() {
        let dir = tempfile::tempdir().unwrap();
        let mut c = control(dir.path());
        let host = Fake::new();
        let words = "Words kept in the conversation";
        let request = cmd(
            &c,
            1,
            "comment",
            serde_json::json!({"op":"inbox", "item":"ask", "revision":"v1", "action":"comment", "text":words}),
        );
        c.on_frame(request, &host);
        let (id, _) = c.next_inbox().unwrap();
        c.finish_inbox(
            &id,
            Err(format!("The comment couldn't be confirmed: {words}")),
        );
        let audit = std::fs::read_to_string(log_path(dir.path())).unwrap();
        assert!(
            !audit.contains(words),
            "the Inbox audit records metadata without comment words"
        );
        let record = std::fs::read_to_string(path(dir.path())).unwrap();
        assert!(
            !record.contains(words),
            "kept Inbox receipts contain no comment words"
        );
        let line: serde_json::Value = serde_json::from_str(audit.trim()).unwrap();
        assert_eq!(line["command"]["item"], "ask");
        assert_eq!(line["command"]["action"], "comment");
        assert_eq!(line["ack"]["status"], "failed");
    }

    #[test]
    fn inbox_receipt_catchup_reads_after_the_action_even_when_the_content_did_not_change() {
        let dir = tempfile::tempdir().unwrap();
        let mut c = control(dir.path());
        let host = Fake::new();
        *host.inbox.borrow_mut() =
            Some(serde_json::json!([{"id":"ask", "body":"The saved comment"}]));
        let beat = inbox_beat(&c, None, None);
        let initial = c.on_frame(beat, &host);
        let version = open(&c, &initial[1])["inbox"]["version"]
            .as_str()
            .unwrap()
            .to_owned();
        let beat = inbox_beat(&c, Some(&version), None);
        assert_eq!(kinds(&c.on_frame(beat, &host)), ["presence"]);
        let beat = inbox_beat(&c, Some(&version), Some("finished-command"));
        let catchup = c.on_frame(beat, &host);
        assert_eq!(open(&c, &catchup[1])["inbox"]["after"], "finished-command");
        assert!(
            host.calls().is_empty(),
            "a receipt catchup reads without doing the action again"
        );
    }

    /// A command as the owner's phone seals it, at relay seq `seq`.
    fn cmd(c: &Control, seq: u64, id: &str, op: serde_json::Value) -> Wire {
        Wire {
            v: 1,
            seq: Some(seq),
            from: Some(OWNER.into()),
            device: Some("remote".into()),
            kind: "control".into(),
            body: Some(c.key.seal(
                Sender::Remote,
                "control",
                &c.rec.room,
                id,
                op.to_string().as_bytes(),
            )),
            ..Wire::default()
        }
    }

    fn open(c: &Control, f: &Wire) -> serde_json::Value {
        let (_, plain) = c
            .key
            .open(
                Sender::Host,
                &f.kind,
                &c.rec.room,
                f.body.as_deref().unwrap(),
            )
            .unwrap();
        serde_json::from_slice(&plain).unwrap()
    }

    fn acks(c: &Control, out: &[Wire]) -> Vec<serde_json::Value> {
        out.iter()
            .filter(|f| f.kind == "ack")
            .map(|f| open(c, f)["ack"].clone())
            .collect()
    }

    fn kinds(out: &[Wire]) -> Vec<&str> {
        out.iter().map(|f| f.kind.as_str()).collect()
    }

    #[test]
    fn a_stop_from_the_phone_is_acked_done_then_stops_and_a_retry_is_already_handled() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let out = c.on_frame(cmd(&c, 1, "s1", serde_json::json!({"op": "stop"})), &h);
        assert_eq!(acks(&c, &out), [serde_json::json!({"status": "done"})]);
        assert!(
            !h.calls().contains(&"stop".to_string()),
            "not while handling the frame: the ack goes out first"
        );
        assert!(
            c.stop_pending(),
            "the connection stops once the ack is sent"
        );
        c.stop_done();
        // After Resume the phone retries the same id.
        let again = c.on_frame(cmd(&c, 2, "s1", serde_json::json!({"op": "stop"})), &h);
        assert_eq!(
            acks(&c, &again),
            [serde_json::json!({"status": "already_handled"})]
        );
        assert!(!c.stop_pending(), "a retry stops nothing");
        // Kept across a relaunch, like every other command.
        c.save().unwrap();
        let mut back = Control::load(d.path()).unwrap().unwrap();
        back.on_frame(hello(), &h);
        let replay = back.on_frame(cmd(&back, 3, "s1", serde_json::json!({"op": "stop"})), &h);
        assert_eq!(
            acks(&back, &replay),
            [serde_json::json!({"status": "already_handled"})]
        );
    }

    #[test]
    fn a_stop_with_anything_else_in_it_is_refused() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let out = c.on_frame(
            cmd(
                &c,
                1,
                "s2",
                serde_json::json!({"op": "stop", "resume": true}),
            ),
            &h,
        );
        assert_eq!(acks(&c, &out)[0]["status"], "refused");
        assert!(!c.stop_pending());
    }

    #[test]
    fn a_phone_stop_acked_just_before_a_quit_still_stops_at_the_next_launch() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        c.on_frame(cmd(&c, 1, "s1", serde_json::json!({"op": "stop"})), &h);
        // Yoke quits here: the ack is recorded and saved, the stop never ran.
        drop(c);
        let stop = Arc::new(crate::stop::Stop::load(d.path()));
        let cs = Controls::new(
            d.path().to_path_buf(),
            Arc::new(KitchenBridge::open_unresolved(crate::store::Store::new(
                d.path().to_path_buf(),
            ))),
            Arc::new(Threads::new(d.path())),
            Arc::clone(&stop),
        );
        cs.start_saved();
        assert_eq!(stop.state().by.as_deref(), Some("phone"));
        assert!(
            !Control::load(d.path()).unwrap().unwrap().stop_pending(),
            "once"
        );
        // After Resume the next launch doesn't stop again.
        stop.resume(&[]).unwrap();
        cs.start_saved();
        assert!(!stop.is_stopped());
    }

    #[test]
    fn a_phone_stop_left_pending_runs_on_resume_without_blocking_the_next_stop() {
        fn until(what: &str, f: impl Fn() -> bool) {
            let end = Instant::now() + Duration::from_secs(10);
            while !f() {
                assert!(Instant::now() < end, "timed out waiting: {what}");
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        let d = tempfile::tempdir().unwrap();
        let stop = Arc::new(crate::stop::Stop::load(d.path()));
        let cs = Arc::new(Controls::new(
            d.path().to_path_buf(),
            Arc::new(KitchenBridge::open_unresolved(crate::store::Store::new(
                d.path().to_path_buf(),
            ))),
            Arc::new(Threads::new(d.path())),
            Arc::clone(&stop),
        ));
        stop.govern(Arc::clone(&cs) as Arc<dyn crate::stop::Halt>);
        stop.stop("key");
        // The phone's stop is acked and saved, and that it ran never is.
        let (mut c, h) = (control(d.path()), Fake::new());
        c.on_frame(cmd(&c, 1, "s1", serde_json::json!({"op": "stop"})), &h);
        drop(c);
        stop.resume(&[]).unwrap();
        until("the phone's stop is saved as run", || {
            !Control::load(d.path()).unwrap().unwrap().stop_pending()
        });
        assert_eq!(stop.state().by.as_deref(), Some("phone"));
        assert!(cs.halted.load(Ordering::SeqCst));
        // The next Resume starts the room, and a stop after it still halts it.
        stop.resume(&[]).unwrap();
        until("the control room resumed", || {
            !cs.halted.load(Ordering::SeqCst)
        });
        assert!(!stop.is_stopped());
        let again = Arc::clone(&stop);
        let stopping = std::thread::spawn(move || again.stop("key"));
        until("the next stop finished", || stopping.is_finished());
        assert!(cs.halted.load(Ordering::SeqCst));
    }

    /// The Mac as the control loop sees it: no projects, and a stop that is the real one,
    /// halting this loop the way `Controls::halt` does.
    struct StopHost {
        stop: Arc<crate::stop::Stop>,
        halt: Arc<AtomicBool>,
        wait: Duration,
        inbox_gate: Option<Arc<Gate>>,
    }

    impl Host for StopHost {
        fn begin_inbox(
            &self,
            _: crate::phone_inbox::Action,
        ) -> Result<crate::phone_inbox::Pending, String> {
            let (tx, rx) = mpsc::channel();
            if let Some(gate) = &self.inbox_gate {
                let gate = Arc::clone(gate);
                std::thread::spawn(move || {
                    gate.wait();
                    let _ = tx.send(Ok(()));
                });
            } else {
                let _ = tx.send(Ok(()));
            }
            Ok(crate::phone_inbox::Pending::from_receiver(rx))
        }
        fn projects(&self) -> Result<Vec<(String, String)>, String> {
            Ok(Vec::new())
        }
        fn name(&self) -> String {
            "Pat".into()
        }
        fn agents(&self, _: &str) -> Result<Vec<AgentState>, String> {
            Ok(Vec::new())
        }
        fn beads(&self, _: &str) -> Result<Vec<crate::beads::Bead>, String> {
            Ok(Vec::new())
        }
        fn beads_now(&self, _: &str) -> Result<Vec<crate::beads::Bead>, String> {
            Ok(Vec::new())
        }
        fn thread(&self, _: &str) -> Result<Vec<Event>, String> {
            Ok(Vec::new())
        }
        fn saved_thread(&self, _: &str) -> Result<Vec<Event>, String> {
            Ok(Vec::new())
        }
        fn channels(&self, _: &str) -> Result<(View, Written), String> {
            Err("no channels here".into())
        }
        fn send(&self, _: &str, _: &str, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn move_card(&self, _: &str, _: &str, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn comment(&self, _: &str, _: &str, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn screen(&self, _: &str, _: &str) -> Result<Vec<String>, String> {
            Ok(Vec::new())
        }
        fn held_prompts(&self, _: &str, _: &[String]) -> Result<PromptRead, String> {
            Err("no project here".into())
        }
        fn press(&self, _: &str, _: &str, _: &str, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn stopped(&self) -> bool {
            self.stop.is_stopped()
        }
        fn stop_all(&self) -> crate::stop::StopState {
            let st = self.stop.stop_and_wait("phone", self.wait);
            self.halt.store(true, Ordering::Relaxed);
            st
        }
    }

    /// A relay stand-in: greets as the owner's room, sends `frame`, and returns every frame
    /// the Mac sent until the socket closed. With `end`, it ends the Mac's loop itself once
    /// an ack has arrived, as nothing else would.
    fn relay_once(l: &std::net::TcpListener, frame: Wire, end: Option<&AtomicBool>) -> Vec<Wire> {
        let (tcp, _) = l.accept().unwrap();
        tcp.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let mut ws = tungstenite::accept(tcp).unwrap();
        let _auth = ws.read().unwrap();
        ws.send(Message::text(serde_json::to_string(&hello()).unwrap()))
            .unwrap();
        ws.send(Message::text(serde_json::to_string(&frame).unwrap()))
            .unwrap();
        let mut got: Vec<Wire> = Vec::new();
        loop {
            match ws.read() {
                Ok(Message::Text(t)) => {
                    got.push(serde_json::from_str(&t).unwrap());
                    if let (Some(e), true) = (end, got.iter().any(|f| f.kind == "ack")) {
                        e.store(true, Ordering::Relaxed);
                    }
                }
                Ok(Message::Close(_)) | Err(_) => return got,
                Ok(_) => {}
            }
        }
    }

    #[test]
    fn the_phones_stop_is_acked_before_the_control_room_disconnects_and_the_mac_stops() {
        let d = tempfile::tempdir().unwrap();
        let ctl = Mutex::new(control(d.path()));
        let stop = Arc::new(crate::stop::Stop::load(d.path()));
        let halt = Arc::new(AtomicBool::new(false));
        let host = StopHost {
            inbox_gate: None,
            stop: Arc::clone(&stop),
            halt: Arc::clone(&halt),
            wait: STOP_REPORT_WAIT,
        };
        let token: crate::relay::Token = Arc::new(|_| Ok("t".into()));
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/api/rooms/r1/ws", l.local_addr().unwrap());
        let frame = cmd(
            &ctl.lock().unwrap(),
            1,
            "s1",
            serde_json::json!({"op": "stop"}),
        );
        // Only the stop itself can end this loop: the stand-in never does.
        let got = std::thread::scope(|s| {
            let relay = s.spawn(|| relay_once(&l, frame, None));
            run(&ctl, &host, &token, &url, &halt);
            relay.join().unwrap()
        });
        assert_eq!(
            acks(&ctl.lock().unwrap(), &got),
            vec![serde_json::json!({"status": "done"}); 2],
            "the ack, then the report, reached the phone before the socket closed"
        );
        let st = stop.state();
        assert!(st.stopped);
        assert_eq!(st.by.as_deref(), Some("phone"));
        assert!(
            !Control::load(d.path()).unwrap().unwrap().stop_pending(),
            "saved as done, so the next launch doesn't stop again"
        );

        // Resume reconnects; the phone retries the same id and hears it was handled.
        stop.resume(&[]).unwrap();
        halt.store(false, Ordering::Relaxed);
        let retry = cmd(
            &ctl.lock().unwrap(),
            2,
            "s1",
            serde_json::json!({"op": "stop"}),
        );
        let got = std::thread::scope(|s| {
            let relay = s.spawn(|| relay_once(&l, retry, Some(&halt)));
            run(&ctl, &host, &token, &url, &halt);
            relay.join().unwrap()
        });
        assert_eq!(
            acks(&ctl.lock().unwrap(), &got),
            [serde_json::json!({"status": "already_handled"})]
        );
        assert!(
            reports(&ctl.lock().unwrap(), &got).is_empty(),
            "nothing ran, so nothing to report"
        );
        assert!(!stop.is_stopped(), "a retry doesn't stop the Mac again");
    }

    /// Kitchens for the stop: `a` on this Mac suspends, `b` on box refuses, and `c` on slow
    /// answers only once `gate` is passed. Never runs `kitchen`.
    struct Swarms {
        targets: Vec<crate::store::KitchenRef>,
        gate: Option<Arc<Gate>>,
        /// The project list can't be read, so the pass checks nothing.
        broken: bool,
    }

    /// Holds the slow kitchen's suspend until opened; opening needs no waiter.
    #[derive(Default)]
    struct Gate {
        open: Mutex<bool>,
        changed: std::sync::Condvar,
    }

    impl Gate {
        fn open(&self) {
            *self.open.lock().unwrap() = true;
            self.changed.notify_all();
        }
        fn wait(&self) {
            let mut open = self.open.lock().unwrap();
            while !*open {
                open = self.changed.wait(open).unwrap();
            }
        }
    }

    /// Opens the gate when the test ends, even one that panicked first.
    struct Release(Arc<Gate>);

    impl Drop for Release {
        fn drop(&mut self) {
            self.0.open();
        }
    }

    use crate::bridge::BridgeError;

    impl crate::stop::Kitchens for Swarms {
        fn targets(&self) -> Result<Vec<crate::store::KitchenRef>, String> {
            if self.broken {
                return Err("projects.json: unreadable".into());
            }
            Ok(self.targets.clone())
        }
        fn list(&self, host: &str) -> Result<Vec<crate::bridge::KitchenInfo>, BridgeError> {
            if host == "gone" {
                return Err(BridgeError::Unreachable("gone: no route".into()));
            }
            let name = match host {
                crate::store::LOCAL => "a",
                "box" => "b",
                _ => "c",
            };
            Ok(vec![crate::bridge::KitchenInfo {
                id: format!("id-{name}"),
                name: name.into(),
                cwd: None,
                running: true,
            }])
        }
        fn suspend(&self, host: &str, _: &str) -> Result<(), BridgeError> {
            match host {
                "box" => Err(BridgeError::Failed("kitchen suspend: busy".into())),
                "slow" => {
                    if let Some(g) = &self.gate {
                        g.wait();
                    }
                    Ok(())
                }
                _ => Ok(()),
            }
        }
        fn reopen(&self, _: &crate::store::KitchenRef, _: Option<&str>) -> Result<(), BridgeError> {
            Ok(())
        }
    }

    fn swarms(hosts: &[(&str, &str)], gate: Option<Arc<Gate>>) -> Arc<Swarms> {
        Arc::new(Swarms {
            targets: hosts
                .iter()
                .map(|(h, n)| crate::store::KitchenRef {
                    host: h.to_string(),
                    name: n.to_string(),
                })
                .collect(),
            gate,
            broken: false,
        })
    }

    /// Runs the phone's stop `s1` through the control loop against a relay stand-in; the
    /// frames the relay got.
    fn phone_stop(d: &Path, stop: &Arc<crate::stop::Stop>, wait: Duration) -> (Control, Vec<Wire>) {
        let ctl = Mutex::new(control(d));
        let halt = Arc::new(AtomicBool::new(false));
        let host = StopHost {
            inbox_gate: None,
            stop: Arc::clone(stop),
            halt: Arc::clone(&halt),
            wait,
        };
        let token: crate::relay::Token = Arc::new(|_| Ok("t".into()));
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/api/rooms/r1/ws", l.local_addr().unwrap());
        let frame = cmd(
            &ctl.lock().unwrap(),
            1,
            "s1",
            serde_json::json!({"op": "stop"}),
        );
        let got = std::thread::scope(|s| {
            let relay = s.spawn(|| relay_once(&l, frame, None));
            run(&ctl, &host, &token, &url, &halt);
            relay.join().unwrap()
        });
        (ctl.into_inner().unwrap(), got)
    }

    /// The stop's report: the ack that says where it got.
    fn reports(c: &Control, got: &[Wire]) -> Vec<serde_json::Value> {
        got.iter()
            .filter(|f| f.kind == "ack")
            .map(|f| open(c, f))
            .filter(|b| b.get("stopped").is_some())
            .collect()
    }

    fn report(c: &Control, got: &[Wire]) -> serde_json::Value {
        let r = reports(c, got);
        assert_eq!(r.len(), 1, "one report: {r:?}");
        assert_eq!(r[0]["id"], "s1");
        assert_eq!(r[0]["ack"], serde_json::json!({"status": "done"}));
        r[0]["stopped"].clone()
    }

    #[test]
    fn after_the_ack_the_phone_hears_which_swarms_stopped_then_the_room_closes() {
        let d = tempfile::tempdir().unwrap();
        let stop = Arc::new(crate::stop::Stop::load(d.path()));
        stop.set_kitchens(swarms(&[(crate::store::LOCAL, "a"), ("box", "b")], None));
        let (c, got) = phone_stop(d.path(), &stop, STOP_REPORT_WAIT);
        let acks: Vec<_> = got
            .iter()
            .filter(|f| f.kind == "ack")
            .map(|f| open(&c, f))
            .collect();
        assert_eq!(acks.len(), 2, "{acks:?}");
        assert!(
            acks[0].get("stopped").is_none(),
            "the plain ack first: {acks:?}"
        );
        assert_eq!(
            report(&c, &got),
            serde_json::json!({
                "settled": true,
                "checked": true,
                "stopping": [],
                "not_stopped": [{"name": "b", "host": "box"}],
            })
        );
        assert!(!c.stop_pending());
        assert!(
            c.rec.stop_ids.is_empty() && c.rec.stop_report.is_none(),
            "reported once"
        );
    }

    #[test]
    fn a_stop_where_every_swarm_stopped_reports_none_left() {
        let d = tempfile::tempdir().unwrap();
        let stop = Arc::new(crate::stop::Stop::load(d.path()));
        stop.set_kitchens(swarms(&[(crate::store::LOCAL, "a")], None));
        let (c, got) = phone_stop(d.path(), &stop, STOP_REPORT_WAIT);
        let r = report(&c, &got);
        assert_eq!(r["settled"], true);
        assert_eq!(r["checked"], true);
        assert_eq!(r["not_stopped"], serde_json::json!([]));
        assert_eq!(r["stopping"], serde_json::json!([]));
    }

    #[test]
    fn a_swarm_still_stopping_when_the_wait_runs_out_is_reported_as_stopping() {
        let d = tempfile::tempdir().unwrap();
        let gate = Arc::new(Gate::default());
        let _release = Release(Arc::clone(&gate));
        let stop = Arc::new(crate::stop::Stop::load(d.path()));
        stop.set_kitchens(swarms(
            &[(crate::store::LOCAL, "a"), ("slow", "c")],
            Some(Arc::clone(&gate)),
        ));
        let started = Instant::now();
        let (c, got) = phone_stop(d.path(), &stop, Duration::from_millis(300));
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "the wait is bounded"
        );
        let r = report(&c, &got);
        assert_eq!(r["settled"], false);
        assert_eq!(
            r["stopping"],
            serde_json::json!([{"name": "c", "host": "slow"}])
        );
        assert_eq!(r["not_stopped"], serde_json::json!([]));
    }

    #[test]
    fn a_queue_jump_the_stop_waits_for_is_named_and_not_blamed_on_the_swarms() {
        let d = tempfile::tempdir().unwrap();
        let stop = Arc::new(crate::stop::Stop::load(d.path()));
        stop.set_kitchens(swarms(&[(crate::store::LOCAL, "a")], None));
        let _jump = stop.under_way(crate::merge_queue::MOVE);
        let (c, got) = phone_stop(d.path(), &stop, Duration::from_millis(300));
        assert_eq!(
            report(&c, &got),
            serde_json::json!({
                "settled": true,
                "checked": true,
                "stopping": [],
                "not_stopped": [],
                "finishing": [crate::merge_queue::MOVE],
            })
        );
    }

    /// Like `relay_once`, but once an ack arrives it resets the socket, as a dropped
    /// connection does, so the Mac's next send fails; then it opens `gate`.
    fn relay_reset_after_ack(l: &std::net::TcpListener, frame: Wire, gate: &Gate) -> Vec<Wire> {
        use std::os::fd::AsRawFd;
        let (tcp, _) = l.accept().unwrap();
        tcp.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let fd = tcp.as_raw_fd();
        let mut ws = tungstenite::accept(tcp).unwrap();
        let _auth = ws.read().unwrap();
        ws.send(Message::text(serde_json::to_string(&hello()).unwrap()))
            .unwrap();
        ws.send(Message::text(serde_json::to_string(&frame).unwrap()))
            .unwrap();
        let mut got: Vec<Wire> = Vec::new();
        while !got.iter().any(|f| f.kind == "ack") {
            if let Ok(Message::Text(t)) = ws.read() {
                got.push(serde_json::from_str(&t).unwrap());
            }
        }
        // A zero linger makes the close a reset rather than an orderly goodbye.
        let linger = libc::linger {
            l_onoff: 1,
            l_linger: 0,
        };
        // SAFETY: `fd` is the socket `ws` still owns, and `linger` outlives the call.
        let set = unsafe {
            libc::setsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_LINGER,
                (&linger as *const libc::linger).cast(),
                std::mem::size_of::<libc::linger>() as libc::socklen_t,
            )
        };
        assert_eq!(set, 0);
        drop(ws);
        // Give the reset a moment to reach the Mac's side before its report can go.
        std::thread::sleep(Duration::from_millis(100));
        gate.open();
        got
    }

    #[test]
    fn restarting_a_halted_room_keeps_the_window_reply_without_repeating_the_write() {
        let d = tempfile::tempdir().unwrap();
        let cs = Controls::new(
            d.path().to_path_buf(),
            Arc::new(KitchenBridge::open_unresolved(crate::store::Store::new(
                d.path().to_path_buf(),
            ))),
            Arc::new(Threads::new(d.path())),
            Arc::new(crate::stop::Stop::load(d.path())),
        );
        cs.halted.store(true, Ordering::SeqCst);
        let mut c = control(d.path());
        let fake = Fake::new();
        let request = cmd(
            &c,
            1,
            "write",
            serde_json::json!({"op":"inbox", "item":"ask", "revision":"v1", "action":"comment", "text":"A note"}),
        );
        c.on_frame(request, &fake);
        let ctl = cs.start(c);
        let (tx, rx) = mpsc::channel();
        {
            let mut c = ctl.lock().unwrap();
            c.next_inbox().unwrap();
            c.inbox_jobs.front_mut().unwrap().reply =
                Some(crate::phone_inbox::Pending::from_receiver(rx));
        }
        let saved = Control::load(d.path()).unwrap().unwrap();
        ctl.lock().unwrap().rec.stop_pending = true;
        let restarted = cs.start(saved);
        assert!(
            restarted.lock().unwrap().stop_pending(),
            "a disk copy cannot erase a newer Stop"
        );
        tx.send(Ok(())).unwrap();
        let frames = advance_inbox(&restarted, &fake);
        assert_eq!(
            acks(&restarted.lock().unwrap(), &frames),
            [serde_json::json!({"status":"done"})],
            "a completed write keeps its receipt after Resume"
        );
        assert!(
            fake.calls().is_empty(),
            "the write was already started before the halt"
        );
    }

    #[test]
    fn view_bookkeeping_can_start_while_a_window_write_is_pending() {
        let d = tempfile::tempdir().unwrap();
        let mut c = control(d.path());
        let host = Fake::new();
        for (seq, id, action) in [(1, "write", "comment"), (2, "renew", "keep")] {
            let mut body = serde_json::json!({"op":"inbox", "item":"ask", "revision":"v1", "action":action, "view":"phone"});
            if action == "comment" {
                body["text"] = serde_json::json!("A note");
            }
            let frame = cmd(&c, seq, id, body);
            c.on_frame(frame, &host);
        }
        assert_eq!(c.next_inbox().unwrap().0, "write");
        assert_eq!(
            c.next_inbox().map(|x| x.0),
            Some("renew".into()),
            "a held write must not hold view bookkeeping"
        );
    }

    #[test]
    fn a_socket_can_end_while_a_window_write_is_still_pending() {
        let d = tempfile::tempdir().unwrap();
        let ctl = Mutex::new(control(d.path()));
        let gate = Arc::new(Gate::default());
        let _release = Release(Arc::clone(&gate));
        let halt = Arc::new(AtomicBool::new(false));
        let host = StopHost {
            stop: Arc::new(crate::stop::Stop::load(d.path())),
            halt: Arc::clone(&halt),
            wait: STOP_REPORT_WAIT,
            inbox_gate: Some(Arc::clone(&gate)),
        };
        let token: crate::relay::Token = Arc::new(|_| Ok("t".into()));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/api/rooms/r1/ws", listener.local_addr().unwrap());
        let request = cmd(
            &ctl.lock().unwrap(),
            1,
            "held-write",
            serde_json::json!({"op":"inbox", "item":"ask", "revision":"v1", "action":"comment", "text":"A note"}),
        );
        let (ended, done) = mpsc::channel();
        let returned_before_reply = std::thread::scope(|scope| {
            scope.spawn(|| {
                let (_, result) = session(&ctl, &host, &token, &url, &halt, &mut VecDeque::new());
                ended.send(result.is_err()).unwrap();
            });
            let (tcp, _) = listener.accept().unwrap();
            tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut ws = tungstenite::accept(tcp).unwrap();
            ws.read().unwrap();
            ws.send(Message::text(serde_json::to_string(&hello()).unwrap()))
                .unwrap();
            ws.send(Message::text(serde_json::to_string(&request).unwrap()))
                .unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            while !ctl
                .lock()
                .unwrap()
                .inbox_jobs
                .front()
                .is_some_and(|j| j.running)
            {
                assert!(Instant::now() < deadline, "the write reached the window");
                std::thread::sleep(Duration::from_millis(10));
            }
            ws.get_mut().shutdown(std::net::Shutdown::Both).unwrap();
            let returned = done.recv_timeout(Duration::from_secs(2)).unwrap_or(false);
            gate.open();
            returned
        });
        assert!(
            returned_before_reply,
            "socket teardown must not wait for a pending window reply"
        );
    }

    #[test]
    fn an_inbox_receipt_finished_after_disconnect_is_queued_for_the_next_socket() {
        let d = tempfile::tempdir().unwrap();
        let ctl = Mutex::new(control(d.path()));
        let gate = Arc::new(Gate::default());
        let halt = Arc::new(AtomicBool::new(false));
        let host = StopHost {
            stop: Arc::new(crate::stop::Stop::load(d.path())),
            halt: Arc::clone(&halt),
            wait: STOP_REPORT_WAIT,
            inbox_gate: Some(Arc::clone(&gate)),
        };
        let token: crate::relay::Token = Arc::new(|_| Ok("t".into()));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/api/rooms/r1/ws", listener.local_addr().unwrap());
        let request = cmd(
            &ctl.lock().unwrap(),
            1,
            "held-action",
            serde_json::json!({"op":"inbox", "item":"ask", "revision":"v1", "action":"comment", "text":"A note"}),
        );
        let mut queue = VecDeque::new();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let _release = Release(Arc::clone(&gate));
                let (tcp, _) = listener.accept().unwrap();
                tcp.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut ws = tungstenite::accept(tcp).unwrap();
                ws.read().unwrap();
                ws.send(Message::text(serde_json::to_string(&hello()).unwrap()))
                    .unwrap();
                ws.send(Message::text(serde_json::to_string(&request).unwrap()))
                    .unwrap();
                let deadline = Instant::now() + Duration::from_secs(5);
                while !ctl
                    .lock()
                    .unwrap()
                    .inbox_jobs
                    .front()
                    .is_some_and(|j| j.running)
                {
                    if Instant::now() >= deadline {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                ws.get_mut().shutdown(std::net::Shutdown::Both).unwrap();
                std::thread::sleep(Duration::from_millis(200));
            });
            let (_, result) = session(&ctl, &host, &token, &url, &halt, &mut queue);
            assert!(result.is_err(), "the stand-in closed the socket");
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        while queue.iter().all(|f| f.kind != "ack") {
            queue.extend(advance_inbox(&ctl, &host));
            assert!(
                Instant::now() < deadline,
                "the room keeps the reply across sockets"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(
            queue
                .iter()
                .any(|f| f.kind == "ack" && open(&ctl.lock().unwrap(), f)["id"] == "held-action"),
            "a receipt completed after the socket ends must reach the next connection"
        );
    }

    #[test]
    fn a_report_lost_with_the_socket_reaches_the_phone_on_the_next_connection() {
        let d = tempfile::tempdir().unwrap();
        let gate = Arc::new(Gate::default());
        let _release = Release(Arc::clone(&gate));
        let stop = Arc::new(crate::stop::Stop::load(d.path()));
        // The slow swarm holds the stop, and so its report, until the relay has reset the socket.
        stop.set_kitchens(swarms(
            &[(crate::store::LOCAL, "a"), ("slow", "c")],
            Some(Arc::clone(&gate)),
        ));
        let ctl = Mutex::new(control(d.path()));
        let halt = Arc::new(AtomicBool::new(false));
        let host = StopHost {
            inbox_gate: None,
            stop: Arc::clone(&stop),
            halt: Arc::clone(&halt),
            wait: STOP_REPORT_WAIT,
        };
        let token: crate::relay::Token = Arc::new(|_| Ok("t".into()));
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/api/rooms/r1/ws", l.local_addr().unwrap());
        let frame = cmd(
            &ctl.lock().unwrap(),
            1,
            "s1",
            serde_json::json!({"op": "stop"}),
        );
        let got = std::thread::scope(|s| {
            let relay = s.spawn(|| relay_reset_after_ack(&l, frame, &gate));
            run(&ctl, &host, &token, &url, &halt);
            relay.join().unwrap()
        });
        assert!(
            reports(&ctl.lock().unwrap(), &got).is_empty(),
            "the socket was gone before the report"
        );
        assert!(stop.is_stopped());
        assert!(
            Control::load(d.path())
                .unwrap()
                .unwrap()
                .rec
                .stop_report
                .is_some(),
            "kept across a relaunch until sent"
        );

        // After Resume the phone retries the same id: it hears where the stop got.
        stop.resume(&[]).unwrap();
        halt.store(false, Ordering::Relaxed);
        let retry = cmd(
            &ctl.lock().unwrap(),
            2,
            "s1",
            serde_json::json!({"op": "stop"}),
        );
        let got = std::thread::scope(|s| {
            let relay = s.spawn(|| relay_once(&l, retry, Some(&halt)));
            run(&ctl, &host, &token, &url, &halt);
            relay.join().unwrap()
        });
        let c = ctl.lock().unwrap();
        let r = report(&c, &got);
        assert_eq!(r["settled"], true);
        assert_eq!(r["not_stopped"], serde_json::json!([]));
        assert!(c.rec.stop_report.is_none(), "sent, so forgotten");
        assert!(c.rec.stop_ids.is_empty());
    }

    /// A stop host that needs no relay: the control room's own steps, in order.
    fn stop_host(d: &Path, kitchens: Arc<Swarms>) -> (Arc<crate::stop::Stop>, StopHost) {
        let stop = Arc::new(crate::stop::Stop::load(d));
        stop.set_kitchens(kitchens);
        let host = StopHost {
            inbox_gate: None,
            stop: Arc::clone(&stop),
            halt: Arc::new(AtomicBool::new(false)),
            wait: STOP_REPORT_WAIT,
        };
        (stop, host)
    }

    fn report_ids(c: &Control, out: &[Wire]) -> Vec<String> {
        reports(c, out)
            .iter()
            .map(|r| r["id"].as_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn a_second_stop_before_the_first_ran_gets_its_own_report_and_a_retry_gets_it_until_sent() {
        let d = tempfile::tempdir().unwrap();
        let (_stop, host) = stop_host(d.path(), swarms(&[(crate::store::LOCAL, "a")], None));
        let ctl = Mutex::new(control(d.path()));
        for (seq, id) in [(1, "s1"), (2, "s2")] {
            let mut c = ctl.lock().unwrap();
            let f = cmd(&c, seq, id, serde_json::json!({"op": "stop"}));
            let out = c.on_frame(f, &host);
            assert_eq!(acks(&c, &out), [serde_json::json!({"status": "done"})]);
        }
        stop_if_asked(&ctl, &host);
        let mut c = ctl.into_inner().unwrap();
        assert!(!c.stop_pending());
        assert_eq!(report_ids(&c, &c.unsent_reports()), ["s1", "s2"]);
        // Not sent yet: the phone's retry of either id gets the report, not a bare ack.
        let again = c.on_frame(cmd(&c, 3, "s2", serde_json::json!({"op": "stop"})), &host);
        assert_eq!(report_ids(&c, &again), ["s2"]);
        // A new stop drops the old outcome: a retry hears nothing stale before it runs.
        let f = cmd(&c, 5, "s3", serde_json::json!({"op": "stop"}));
        c.on_frame(f, &host);
        assert!(c.unsent_reports().is_empty());
        let again = c.on_frame(cmd(&c, 6, "s2", serde_json::json!({"op": "stop"})), &host);
        assert_eq!(
            acks(&c, &again),
            [serde_json::json!({"status": "already_handled"})]
        );
        c.reports_sent();
        let again = c.on_frame(cmd(&c, 7, "s1", serde_json::json!({"op": "stop"})), &host);
        assert_eq!(
            acks(&c, &again),
            [serde_json::json!({"status": "already_handled"})]
        );
        assert!(Control::load(d.path())
            .unwrap()
            .unwrap()
            .rec
            .stop_ids
            .is_empty());
    }

    #[test]
    fn an_unreachable_swarm_is_reported_not_stopped_with_its_host() {
        let d = tempfile::tempdir().unwrap();
        let (_stop, host) = stop_host(
            d.path(),
            swarms(&[(crate::store::LOCAL, "a"), ("gone", "g")], None),
        );
        let ctl = Mutex::new(control(d.path()));
        {
            let mut c = ctl.lock().unwrap();
            let f = cmd(&c, 1, "s1", serde_json::json!({"op": "stop"}));
            c.on_frame(f, &host);
        }
        stop_if_asked(&ctl, &host);
        let c = ctl.into_inner().unwrap();
        let r = report(&c, &c.unsent_reports());
        assert_eq!(
            r["not_stopped"],
            serde_json::json!([{"name": "g", "host": "gone"}])
        );
        assert_eq!(r["checked"], true);
    }

    #[test]
    fn a_stop_that_couldnt_read_the_projects_reports_unchecked() {
        let d = tempfile::tempdir().unwrap();
        let mut k = swarms(&[(crate::store::LOCAL, "a")], None);
        Arc::get_mut(&mut k).unwrap().broken = true;
        let (_stop, host) = stop_host(d.path(), k);
        let ctl = Mutex::new(control(d.path()));
        {
            let mut c = ctl.lock().unwrap();
            let f = cmd(&c, 1, "s1", serde_json::json!({"op": "stop"}));
            c.on_frame(f, &host);
        }
        stop_if_asked(&ctl, &host);
        let c = ctl.into_inner().unwrap();
        assert_eq!(report(&c, &c.unsent_reports())["checked"], false);
    }

    #[test]
    fn a_local_swarm_is_named_without_a_host() {
        let st = crate::stop::StopState {
            kitchens: vec![crate::stop::KitchenStop {
                host: crate::store::LOCAL.into(),
                name: "a".into(),
                id: None,
                before: None,
                result: crate::stop::Outcome::Running,
                problem: None,
                failed_at: None,
                called: None,
            }],
            ..Default::default()
        };
        assert_eq!(
            stopped(&st)["not_stopped"],
            serde_json::json!([{"name": "a"}])
        );
    }

    #[test]
    fn a_send_from_the_owners_phone_goes_to_the_concierge_as_the_host() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let out = c.on_frame(
            cmd(
                &c,
                1,
                "c1",
                serde_json::json!({"op": "send", "project": "P", "text": "@eng1 ship it"}),
            ),
            &h,
        );
        assert_eq!(acks(&c, &out), [serde_json::json!({"status": "done"})]);
        assert_eq!(h.calls(), ["send P @eng1 ship it"]);
    }

    #[test]
    fn a_move_runs_the_boards_move_and_a_bad_column_or_project_is_refused() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let out = c.on_frame(
            cmd(
                &c,
                1,
                "m1",
                serde_json::json!({"op": "move", "project": "P", "bead": "yoke-1", "to": "done"}),
            ),
            &h,
        );
        assert_eq!(acks(&c, &out)[0]["status"], "done");
        for (i, op) in [
            serde_json::json!({"op": "move", "project": "P", "bead": "yoke-1", "to": "trash"}),
            serde_json::json!({"op": "move", "project": "Q", "bead": "yoke-1", "to": "done"}),
            serde_json::json!({"op": "send", "project": "P", "text": "  "}),
        ]
        .into_iter()
        .enumerate()
        {
            let out = c.on_frame(cmd(&c, 2 + i as u64, &format!("x{i}"), op), &h);
            assert_eq!(acks(&c, &out)[0]["status"], "refused");
        }
        assert_eq!(h.calls(), ["move P yoke-1 done"]);
    }

    #[test]
    fn anything_but_the_three_commands_is_refused() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        for (i, op) in [
            serde_json::json!({"op": "type", "project": "P", "agent": "eng1", "text": "rm -rf /"}),
            serde_json::json!({"op": "press", "project": "P", "agent": "eng1", "key": "1"}),
            serde_json::json!({"op": "send", "project": "P", "text": "hi", "as": "guest"}),
            serde_json::json!({"op": "add_project", "folder": "/"}),
        ]
        .into_iter()
        .enumerate()
        {
            let out = c.on_frame(cmd(&c, 1 + i as u64, &format!("x{i}"), op), &h);
            assert_eq!(acks(&c, &out)[0]["status"], "refused");
        }
        assert!(h.calls().is_empty());
    }

    #[test]
    fn only_the_owners_remote_device_is_heard() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let op = serde_json::json!({"op": "send", "project": "P", "text": "hi"});
        let mut host_device = cmd(&c, 1, "a", op.clone());
        host_device.device = Some("host".into());
        let mut someone = cmd(&c, 2, "b", op.clone());
        someone.from = Some("user_eve".into());
        let mut unstamped = cmd(&c, 3, "c", op.clone());
        unstamped.device = None;
        for f in [host_device, someone, unstamped] {
            assert!(c.on_frame(f, &h).is_empty());
        }
        // Before hello, no one is the owner yet.
        let mut fresh = control(d.path());
        fresh.owner = None;
        assert!(fresh.on_frame(cmd(&fresh, 9, "d", op), &h).is_empty());
        assert!(h.calls().is_empty());
    }

    #[test]
    fn a_replayed_or_resent_command_acts_once_even_after_a_relaunch() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let op = serde_json::json!({"op": "send", "project": "P", "text": "once"});
        c.on_frame(cmd(&c, 5, "c1", op.clone()), &h);
        // The relay replays it (a low `since`): the seq is already handled.
        assert!(c.on_frame(cmd(&c, 5, "c1", op.clone()), &h).is_empty());
        // The phone resends it under a new seq: answered again, not done again.
        let out = c.on_frame(cmd(&c, 6, "c1", op.clone()), &h);
        assert_eq!(acks(&c, &out)[0]["status"], "done");
        // A relaunched Mac that lost its place in the backlog still knows the command.
        let mut again = Control::load(d.path()).unwrap().unwrap();
        again.on_frame(hello(), &h);
        again.rec.last_seq = 0;
        let out = again.on_frame(cmd(&again, 5, "c1", op), &h);
        assert_eq!(acks(&again, &out)[0]["status"], "done");
        assert_eq!(h.calls(), ["send P once"]);
    }

    #[test]
    fn a_prompt_becomes_one_ask_and_one_notify_and_a_tap_presses_its_number() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        h.blocked(PROMPT);
        let out = c.tick(&h);
        let ask = out
            .iter()
            .find(|f| f.kind == "ask")
            .map(|f| open(&c, f))
            .unwrap();
        assert_eq!(ask["open"], true);
        assert_eq!(ask["ask"]["question"], "Do you want to run this?");
        assert_eq!(
            ask["ask"]["options"][1],
            "No, and tell Claude what to do differently (esc)"
        );
        assert_eq!(kinds(&out).iter().filter(|k| **k == "notify").count(), 1);
        let id = ask["ask"]["id"].as_str().unwrap().to_string();
        // Still up on the next read: no second ask, no second notify.
        let again = c.tick(&h);
        assert!(!kinds(&again).contains(&"ask") && !kinds(&again).contains(&"notify"));
        assert_eq!(*h.held_reads.borrow(), 2);

        let out = c.on_frame(
            cmd(
                &c,
                1,
                "a1",
                serde_json::json!({"op": "answer", "ask": id, "option": 1}),
            ),
            &h,
        );
        assert_eq!(acks(&c, &out)[0]["status"], "done");
        assert_eq!(
            h.calls(),
            ["press P eng1 1 expect=Do you want to run this?"]
        );
        // The answer's own look at the screen presses nothing but the answer.
        assert_eq!(*h.held_reads.borrow(), 2);
        let closed = out
            .iter()
            .find(|f| f.kind == "ask")
            .map(|f| open(&c, f))
            .unwrap();
        assert_eq!(closed, serde_json::json!({"id": id, "open": false}));
    }

    #[test]
    fn a_tap_on_a_menu_that_says_enter_confirm_is_done_once_the_menu_has_left() {
        let menu = |at: usize| {
            let row = |n: usize, label: &str| {
                format!("{} {n}. {label}\n", if n == at { "›" } else { " " })
            };
            format!(
                "  Hooks need review\n  4 hooks are new or changed.\n\n{}{}{}\n  enter confirm · esc skip",
                row(1, "Review hooks"),
                row(2, "Trust all and continue"),
                row(3, "Continue without trusting (hooks won't run)")
            )
        };
        let tap_with =
            |after: Vec<(&'static str, String)>, stops_on: Option<&str>, breaks: &str| {
                let d = tempfile::tempdir().unwrap();
                let (mut c, mut h) = (control(d.path()), Fake::new());
                (h.after, h.stops_on) = (after, stops_on.map(String::from));
                *h.agents.borrow_mut() = serde_json::json!([{"name": "eng1", "state": "busy",
                "backend": "codex", "blocked": {"reason": "permission prompt"}}]);
                *h.screen.borrow_mut() = menu(1);
                let out = c.tick(&h);
                let ask = out.iter().find(|f| f.kind == "ask").unwrap();
                let id = open(&c, ask)["ask"]["id"].clone();
                match breaks {
                    "screen" => *h.fail_screen.borrow_mut() = true,
                    "agents" => *h.agents_error.borrow_mut() = Some("kitchen status failed".into()),
                    key => h.unread_after = Some(key.into()),
                }
                let op = serde_json::json!({"op": "answer", "ask": id, "option": 2});
                let out = c.on_frame(cmd(&c, 1, "a1", op), &h);
                let keys: Vec<String> = h
                    .calls()
                    .iter()
                    .map(|c| c.split(' ').nth(3).unwrap().to_string())
                    .collect();
                let closed = out.iter().any(|f| f.kind == "ask");
                let ack = &acks(&c, &out)[0];
                let said = ack["error"].as_str().or(ack["status"].as_str());
                (said.unwrap().to_string(), keys, closed)
            };
        let tap = |after, stops_on| tap_with(after, stops_on, "");
        // What it shows, or whose it is, can't be read: that isn't the prompt having gone.
        for breaks in ["screen", "agents"] {
            assert_eq!(
                tap_with(Vec::new(), None, breaks),
                (UNREAD.into(), Vec::new(), false)
            );
        }
        let gone = || ("Enter", "› Ask Codex".to_string());
        let (two, enter) = (|| ("2", menu(2)), || vec!["2".to_string(), "Enter".into()]);
        assert_eq!(
            tap(vec![two(), gone()], None),
            ("done".into(), enter(), true)
        );
        // Return did nothing: the question stays open on the phone.
        assert_eq!(
            tap(vec![two()], None),
            (asks::STILL_UP.into(), enter(), false)
        );
        let said = "Everything was stopped before the answer went.";
        assert_eq!(
            tap(vec![two(), gone()], Some("2")),
            (said.into(), vec!["2".into()], false)
        );
        // A key went and nothing could be read since: it may have been the answer.
        for (key, keys) in [("2", vec!["2".into()]), ("Enter", enter())] {
            assert_eq!(
                tap_with(vec![two(), gone()], None, key),
                (asks::UNSEEN.into(), keys, false)
            );
        }
    }

    #[test]
    fn an_answer_to_a_prompt_that_changed_or_went_away_presses_nothing() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        h.blocked(PROMPT);
        let out = c.tick(&h);
        let id = out
            .iter()
            .find(|f| f.kind == "ask")
            .map(|f| open(&c, f)["ask"]["id"].clone())
            .unwrap();
        *h.screen.borrow_mut() = PROMPT.replace("run this?", "delete the database?");
        let out = c.on_frame(
            cmd(
                &c,
                1,
                "a1",
                serde_json::json!({"op": "answer", "ask": id, "option": 1}),
            ),
            &h,
        );
        assert_eq!(acks(&c, &out)[0]["status"], "already_handled");
        let out = c.on_frame(
            cmd(
                &c,
                2,
                "a2",
                serde_json::json!({"op": "answer", "ask": "pnope", "option": 1}),
            ),
            &h,
        );
        assert_eq!(acks(&c, &out)[0]["status"], "already_handled");
        assert!(h.calls().is_empty());
    }

    fn open_ask(c: &mut Control, h: &Fake) -> serde_json::Value {
        h.blocked(PROMPT);
        let out = c.tick(h);
        out.iter()
            .find(|f| f.kind == "ask")
            .map(|f| open(c, f)["ask"]["id"].clone())
            .unwrap()
    }

    #[test]
    fn the_same_question_about_another_command_presses_nothing() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let id = open_ask(&mut c, &h);
        *h.screen.borrow_mut() = PROMPT.replace("rm -rf target", "rm -rf ~");
        let out = c.on_frame(
            cmd(
                &c,
                1,
                "a1",
                serde_json::json!({"op": "answer", "ask": id, "option": 1}),
            ),
            &h,
        );
        assert_eq!(acks(&c, &out)[0]["status"], "already_handled");
        assert!(h.calls().is_empty());
    }

    #[test]
    fn a_tap_presses_only_while_the_prompts_own_command_is_on_screen() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        h.blocked(
            "\
╭──────────────────────────────╮
│ Bash command                 │
│                              │
│   git push origin main       │
│ Do you want to proceed?      │
│ ❯ 1. Yes                     │
│   2. No                      │
╰──────────────────────────────╯",
        );
        let out = c.tick(&h);
        let id = out
            .iter()
            .find(|f| f.kind == "ask")
            .map(|f| open(&c, f)["ask"]["id"].clone())
            .unwrap();
        let op = serde_json::json!({"op": "answer", "ask": id, "option": 1});
        let out = c.on_frame(cmd(&c, 1, "g1", op), &h);
        assert_eq!(acks(&c, &out)[0]["status"], "done");
        assert_eq!(h.calls(), ["press P eng1 1 expect=git push origin main"]);
    }

    #[test]
    fn a_prompt_whose_top_is_off_screen_reaches_the_phone_without_options() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        // No `backend` in this status: only a known Codex agent keeps its options.
        h.blocked(" && git push origin main\n Do you want to proceed?\n ❯ 1. Yes\n   2. No");
        let out = c.tick(&h);
        let ask = out
            .iter()
            .find(|f| f.kind == "ask")
            .map(|f| open(&c, f)["ask"].clone())
            .unwrap();
        assert_eq!(ask["question"], "Do you want to proceed?");
        assert!(ask.get("options").is_none(), "{ask}");
        let op = serde_json::json!({"op": "answer", "ask": ask["id"], "option": 1});
        let out = c.on_frame(cmd(&c, 1, "c1", op), &h);
        assert_eq!(acks(&c, &out)[0]["status"], "refused");
        assert!(h.calls().is_empty());
        assert_eq!(c.asks().len(), 1);
    }

    #[test]
    fn a_multi_select_question_reaches_the_phone_without_options() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        h.blocked(&format!(
            "{}\n  Which colours do you like?\n  ❯ 1. [ ] Red\n    2. [ ] Blue",
            "─".repeat(60)
        ));
        let out = c.tick(&h);
        let ask = out
            .iter()
            .find(|f| f.kind == "ask")
            .map(|f| open(&c, f)["ask"].clone())
            .unwrap();
        assert!(ask.get("options").is_none(), "{ask}");
        assert_eq!(ask["multi_select"], true);
        let op = serde_json::json!({"op": "answer", "ask": ask["id"], "option": 1});
        let out = c.on_frame(cmd(&c, 1, "m1", op), &h);
        let ack = &acks(&c, &out)[0];
        assert_eq!(ack["status"], "refused");
        assert!(ack.to_string().contains("several answers"), "{ack}");
        assert!(h.calls().is_empty());
    }

    #[test]
    fn an_optional_offer_on_a_blocked_agent_is_not_an_ask() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        h.blocked(&format!(
            "{}\n Teach auto mode about your environment?\n\n ❯ 1. Yes\n   2. Not now\n   3. Don't show again",
            "─".repeat(40)
        ));
        let out = c.tick(&h);
        assert!(!kinds(&out).contains(&"ask") && !kinds(&out).contains(&"notify"));
        assert!(c.asks().is_empty());
    }

    /// A roster of `others`, then willow at a permission prompt.
    fn with_willow(others: &str) -> String {
        format!(
            r#"{{"kitchen_id":"i1","agents":[{others}{{"name":"willow","role":"eng","state":"busy","active":null,"blocked":{{"reason":"permission prompt"}}}}]}}"#
        )
    }

    /// The app over `rig`, whose agents' screens show `PROMPT`, with its folder and its store's.
    fn prompt_host(
        rig: crate::bridge::tests::Rig,
    ) -> (tempfile::TempDir, AppHost, std::path::PathBuf) {
        rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let lines: Vec<&str> = PROMPT.lines().collect();
        let screen = serde_json::json!({"agent": "x", "state": "busy", "lines": lines});
        std::fs::write(rig.dir.path().join("peek.json"), screen.to_string()).unwrap();
        let store = rig.bridge.store().dir().to_path_buf();
        let crate::bridge::tests::Rig { dir, bridge } = rig;
        let host = AppHost {
            bridge: Arc::new(bridge),
            threads: Arc::new(Threads::new(&store)),
            stop: Arc::new(crate::stop::Stop::load(&store)),
            inbox: Default::default(),
        };
        (dir, host, store)
    }

    /// What the phone is sent of a permission prompt on willow's screen, look by look: the roster
    /// `others` run beside it, and `then` changes what Yoke kept of the prompt after the first look.
    fn prompt_looks(others: &str, then: impl Fn(&mut serde_json::Value)) -> [Vec<Wire>; 2] {
        use crate::bridge::tests::Rig;
        let (dir, host, store) = prompt_host(Rig::with_status(&with_willow(others)));
        let mut c = control(dir.path());
        let first = c.tick(&host);
        let kept = store.join("prompt-routes.json");
        if let Ok(text) = std::fs::read_to_string(&kept) {
            let mut routes: serde_json::Value = serde_json::from_str(&text).unwrap();
            routes.as_object_mut().unwrap().values_mut().for_each(then);
            std::fs::write(&kept, routes.to_string()).unwrap();
        }
        let second = c.tick(&host);
        let asked = |out: Vec<Wire>| -> Vec<Wire> {
            let of = |f: &Wire| f.kind == "ask" || f.kind == "notify";
            let mut out: Vec<Wire> = out.into_iter().filter(of).collect();
            for f in &mut out {
                f.body = Some(open(&c, f).to_string());
            }
            out
        };
        [asked(first), asked(second)]
    }

    #[test]
    fn a_prompt_on_the_phone_stays_while_its_projects_lead_cant_be_read() {
        // A lead then takes it as the phone looks, or between two looks, with the status unreadable
        // again at the second.
        for between in [false, true] {
            stays_until_a_lead_has_it(between);
        }
    }

    fn stays_until_a_lead_has_it(between: bool) {
        use crate::bridge::tests::Rig;
        let rig = Rig::with_status(&with_willow(""));
        // Each look reads the agents, then the lead. In the look named `unread` only the first
        // status read works; in the one named `led` a lead runs.
        let dir = rig.dir.path().to_path_buf();
        let led = with_willow(r#"{"name":"sous","role":"sous","state":"idle","active":null},"#);
        rig.kitchen_cases(&format!(
            "  status) case \"$(cat {d}/look)\" in\n\
             unread) [ ! -e {d}/agents-read ] || {{ echo broken >&2; exit 1; }}; : > {d}/agents-read ;;\n\
             led) printf '%s\\n' '{led}'; exit 0 ;;\n\
             esac; exit 99 ;;",
            d = dir.display()
        ));
        let (_dir, host, store) = prompt_host(rig);
        let mut c = control(&dir);
        let mut look = |named: &str| -> Vec<(String, serde_json::Value)> {
            std::fs::write(dir.join("look"), named).unwrap();
            let out = c.tick(&host);
            let of = |f: &&Wire| f.kind == "ask" || f.kind == "notify";
            (out.iter().filter(of))
                .map(|f| (f.kind.to_string(), open(&c, f)["open"].clone()))
                .collect()
        };
        let none = serde_json::Value::Null;
        let shown = [
            ("ask".to_string(), true.into()),
            ("notify".to_string(), none),
        ];
        assert_eq!(look("none"), shown, "no lead runs");
        assert_eq!(look("unread"), [], "whether one runs isn't known");
        assert!(
            dir.join("agents-read").exists(),
            "that look read the agents"
        );
        assert_eq!(look("none"), [], "still none");
        let closed = [("ask".to_string(), false.into())];
        if !between {
            assert_eq!(look("led"), closed, "a lead took it");
            return;
        }
        std::fs::write(dir.join("look"), "led").unwrap();
        let project = host.project(&host.projects().unwrap()[0].0).unwrap();
        let read = crate::prompt_route::read(&host.bridge, &project, &["willow".into()], &|| false);
        let route = read.unwrap().prompts[0].route.clone();
        assert_eq!(route, Some(crate::prompt_route::Route::Lead));
        // Due to be sent to the lead again, so the next look asks who the lead is.
        let file = store.join("prompt-routes.json");
        let kept = || -> serde_json::Map<String, serde_json::Value> {
            serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap()
        };
        let mut due = kept();
        assert_eq!(due.len(), 1);
        for k in due.values_mut() {
            assert!(k["again"].as_u64().unwrap() > 1, "it was sent");
            k["again"] = 1.into();
        }
        std::fs::write(&file, serde_json::to_string(&due).unwrap()).unwrap();
        std::fs::remove_file(dir.join("agents-read")).unwrap();
        assert_eq!(look("unread"), closed, "a lead has it");
        assert!(dir.join("agents-read").exists());
        assert_eq!(
            kept(),
            due,
            "the lead couldn't be read, so nothing was sent"
        );
    }

    #[test]
    fn a_prompt_the_projects_lead_has_reaches_the_phone_only_once_it_is_the_persons() {
        let lead = r#"{"name":"sous","role":"sous","state":"idle","active":null},"#;
        // From the first look, before anything was kept of it.
        let [first, second] = prompt_looks(lead, |_| {});
        assert!(
            first.is_empty() && second.is_empty(),
            "{first:?} {second:?}"
        );

        let words = serde_json::json!({"at": "escalated", "doing": "Clear the build", "why": "It deletes", "recommendation": "Yes"});
        let [first, second] = prompt_looks(lead, |k| k["route"] = words.clone());
        assert!(first.is_empty(), "{first:?}");
        assert_eq!(kinds(&second), ["ask", "notify"], "passed on");
        let ask = second[0].body.as_deref().unwrap();
        assert!(ask.contains("Do you want to run this?"), "{ask}");
        assert!(!ask.contains("route"), "{ask}");

        let [first, second] = prompt_looks("", |_| {});
        assert_eq!(kinds(&first), ["ask", "notify"], "no lead runs");
        assert!(second.is_empty(), "{second:?}");
    }

    #[test]
    fn a_prompt_a_new_lead_takes_leaves_the_phone_though_the_rest_of_its_project_cant_be_read() {
        use crate::prompt_route::{Escalation, Route};
        for board in [true, false] {
            let d = tempfile::tempdir().unwrap();
            let (mut c, h) = (control(d.path()), Fake::new());
            h.blocked(PROMPT);
            let held = |name: &str| serde_json::json!({"name": name, "state": "busy", "blocked": {"reason": "permission prompt"}});
            *h.agents.borrow_mut() = serde_json::json!([held("eng1"), held("eng2")]);
            c.tick(&h);
            let id = |c: &Control, agent: &str| {
                let mut asks = c.asks().iter().filter(|a| a.agent == agent);
                asks.next().map(|a| a.id.clone())
            };
            let (taken, other) = (id(&c, "eng1").unwrap(), id(&c, "eng2").unwrap());

            *h.route.borrow_mut() = Some(Route::Lead);
            *h.fail_beads.borrow_mut() = board;
            *h.unread_agent.borrow_mut() = (!board).then_some("eng2");
            let out = c.tick(&h);
            let sent = |c: &Control, out: &[Wire], kind: &str| -> Vec<serde_json::Value> {
                let of = out.iter().filter(|f| f.kind == kind);
                of.map(|f| open(c, f)).collect()
            };
            assert_eq!(
                sent(&c, &out, "ask"),
                [serde_json::json!({"id": taken, "open": false})],
                "board unread: {board}"
            );
            assert_eq!(id(&c, "eng2"), Some(other), "the other one stays");

            *h.fail_beads.borrow_mut() = false;
            *h.unread_agent.borrow_mut() = None;
            *h.route.borrow_mut() = Some(Route::Escalated(Escalation {
                doing: "Clear the build".into(),
                why: "It deletes".into(),
                recommendation: "Yes".into(),
            }));
            let out = c.tick(&h);
            assert_eq!(
                sent(&c, &out, "notify"),
                [serde_json::json!({"project": "P", "ask": taken})],
                "passed on, board unread: {board}"
            );
            let asks = sent(&c, &out, "ask");
            assert_eq!((asks.len(), &asks[0]["open"]), (1, &true.into()));
            assert!(asks[0]["ask"].get("route").is_none(), "{asks:?}");
        }
    }

    #[test]
    fn a_prompt_cut_off_after_it_was_offered_is_not_pressed() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        // The lines in view are the same before and after the rule scrolls off.
        let cut = " && git push origin main\n Do you want to proceed?\n ❯ 1. Yes\n   2. No";
        h.blocked(&format!("{}\n{cut}", "─".repeat(40)));
        let out = c.tick(&h);
        let id = out
            .iter()
            .find(|f| f.kind == "ask")
            .map(|f| open(&c, f)["ask"]["id"].clone())
            .unwrap();
        *h.screen.borrow_mut() = cut.into();
        let op = serde_json::json!({"op": "answer", "ask": id, "option": 1});
        let out = c.on_frame(cmd(&c, 1, "c2", op), &h);
        assert_eq!(acks(&c, &out)[0]["status"], "already_handled");
        assert!(h.calls().is_empty());
    }

    #[test]
    fn an_option_that_isnt_offered_is_refused_and_the_ask_stays_open() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let id = open_ask(&mut c, &h);
        for (i, option) in [0, 3, 9].into_iter().enumerate() {
            let op = serde_json::json!({"op": "answer", "ask": id, "option": option});
            let out = c.on_frame(cmd(&c, 1 + i as u64, &format!("o{i}"), op), &h);
            assert_eq!(acks(&c, &out)[0]["status"], "refused");
        }
        assert!(h.calls().is_empty());
        assert_eq!(c.asks().len(), 1);
    }

    #[test]
    fn a_press_that_fails_is_final_for_that_command_and_leaves_the_ask_open() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let id = open_ask(&mut c, &h);
        *h.fail_press.borrow_mut() = true;
        let op = serde_json::json!({"op": "answer", "ask": id, "option": 1});
        let out = c.on_frame(cmd(&c, 1, "f1", op.clone()), &h);
        assert_eq!(acks(&c, &out)[0]["status"], "failed");
        // Its cause goes to Yoke's log, not the phone.
        assert_eq!(acks(&c, &out)[0]["error"], asks::UNSEEN);
        assert!(!kinds(&out).contains(&"ask"));
        *h.fail_press.borrow_mut() = false;
        let out = c.on_frame(cmd(&c, 2, "f1", op), &h);
        assert_eq!(acks(&c, &out)[0]["status"], "failed", "never tried twice");
        assert!(h.calls().is_empty());
        assert_eq!(c.asks().len(), 1);
    }

    #[test]
    fn an_answered_prompt_still_on_screen_is_not_asked_again() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let id = open_ask(&mut c, &h);
        c.on_frame(
            cmd(
                &c,
                1,
                "a1",
                serde_json::json!({"op": "answer", "ask": id, "option": 1}),
            ),
            &h,
        );
        // The agent hasn't redrawn yet.
        let out = c.tick(&h);
        assert!(!kinds(&out).contains(&"ask") && !kinds(&out).contains(&"notify"));
        // It moves on, and later asks the very same thing again: that is a new ask.
        *h.screen.borrow_mut() = "working...".into();
        c.tick(&h);
        *h.screen.borrow_mut() = PROMPT.into();
        assert_eq!(
            kinds(&c.tick(&h))
                .iter()
                .filter(|k| **k == "notify")
                .count(),
            1
        );
    }

    #[test]
    fn a_relaunch_that_cant_read_a_project_doesnt_close_or_renotify_its_asks() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        open_ask(&mut c, &h);
        let mut again = Control::load(d.path()).unwrap().unwrap();
        *h.fail_screen.borrow_mut() = true;
        let out = again.tick(&h);
        assert!(
            !kinds(&out).contains(&"ask"),
            "not closed: {:?}",
            kinds(&out)
        );
        *h.fail_screen.borrow_mut() = false;
        let out = again.tick(&h);
        assert!(kinds(&out).contains(&"ask"), "sent open to this connection");
        assert!(!kinds(&out).contains(&"notify"));
    }

    #[test]
    fn a_new_connection_gets_the_open_asks_again_without_a_notify() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        open_ask(&mut c, &h);
        assert!(!kinds(&c.tick(&h)).contains(&"ask"));
        c.new_connection();
        let out = c.tick(&h);
        assert_eq!(
            open(&c, out.iter().find(|f| f.kind == "ask").unwrap())["open"],
            true
        );
        assert!(!kinds(&out).contains(&"notify"));
    }

    #[test]
    fn the_phone_cant_move_a_task_nobody_holds_to_in_progress() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        *h.beads.borrow_mut() = serde_json::json!([
            {"id": "yoke-1", "title": "Ship", "status": "open", "issue_type": "task", "labels": []},
            {"id": "yoke-2", "title": "Held", "status": "open", "issue_type": "task", "assignee": "eng1", "labels": []}
        ]);
        let start = |b: &str| serde_json::json!({"op": "move", "project": "P", "bead": b, "to": "in_progress"});
        let out = c.on_frame(cmd(&c, 1, "s1", start("yoke-1")), &h);
        let ack = &acks(&c, &out)[0];
        assert_eq!(ack["status"], "refused");
        assert!(
            ack["error"].as_str().unwrap().contains("Responsible"),
            "{ack}"
        );
        let out = c.on_frame(cmd(&c, 2, "s2", start("yoke-2")), &h);
        assert_eq!(acks(&c, &out)[0]["status"], "done");
        assert_eq!(h.calls(), ["move P yoke-2 in_progress"]);
    }

    #[test]
    fn the_phone_moves_a_task_from_where_it_is_now_not_where_it_was_shown() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let task = |id: &str, status: &str, who: Option<&str>| serde_json::json!({"id": id, "title": "T", "status": status, "issue_type": "task", "assignee": who, "labels": []});
        *h.beads.borrow_mut() =
            serde_json::json!([task("yoke-1", "open", None), task("yoke-2", "open", None)]);
        *h.changed.borrow_mut() = Some(serde_json::json!([
            task("yoke-1", "open", Some("eng1")),
            task("yoke-2", "closed", None)
        ]));
        let mv = |b: &str, to: &str| serde_json::json!({"op": "move", "project": "P", "bead": b, "to": to});
        let out = c.on_frame(cmd(&c, 1, "m1", mv("yoke-1", "in_progress")), &h);
        assert_eq!(
            acks(&c, &out)[0]["status"],
            "done",
            "eng1 has just taken it"
        );
        c.on_frame(cmd(&c, 2, "m2", mv("yoke-2", "backlog")), &h);
        let log = std::fs::read_to_string(log_path(d.path())).unwrap();
        let last: serde_json::Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
        assert_eq!(last["undo"]["to"], "done", "it was closed since");
    }

    #[test]
    fn every_command_is_logged_and_a_move_says_how_to_undo_it() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let mv =
            |b: &str| serde_json::json!({"op": "move", "project": "P", "bead": b, "to": "done"});
        c.on_frame(cmd(&c, 1, "m1", mv("yoke-1")), &h);
        c.on_frame(cmd(&c, 2, "m2", mv("nope")), &h);
        let log = std::fs::read_to_string(log_path(d.path())).unwrap();
        let lines: Vec<serde_json::Value> = log
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["command"]["to"], "done");
        assert_eq!(lines[0]["ack"]["status"], "done");
        // yoke-1 is in progress with nobody on it, which the Board shows in Backlog: the undo
        // puts it back there, since a move to In progress would be refused.
        assert_eq!(
            lines[0]["undo"],
            serde_json::json!({"op": "move", "project": "P", "bead": "yoke-1", "to": "backlog"})
        );
        assert_eq!(lines[1]["ack"]["status"], "refused");
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(log_path(d.path()))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
        assert_eq!(h.calls(), ["move P yoke-1 done"]);
    }

    #[test]
    fn a_prompt_still_up_well_after_its_answer_is_asked_again() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let id = open_ask(&mut c, &h);
        let op = serde_json::json!({"op": "answer", "ask": id, "option": 1});
        c.on_frame(cmd(&c, 1, "a1", op), &h);
        for _ in 0..ANSWERED_LOOKS - 1 {
            assert!(!kinds(&c.tick(&h)).contains(&"notify"));
        }
        assert!(kinds(&c.tick(&h)).contains(&"notify"));
    }

    #[test]
    fn an_answer_waits_out_a_project_that_cant_be_read() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let id = open_ask(&mut c, &h);
        let op = serde_json::json!({"op": "answer", "ask": id, "option": 1});
        c.on_frame(cmd(&c, 1, "a1", op), &h);
        *h.fail_screen.borrow_mut() = true;
        for _ in 0..ANSWERED_LOOKS * 2 {
            c.tick(&h);
        }
        *h.fail_screen.borrow_mut() = false;
        for _ in 0..ANSWERED_LOOKS - 1 {
            assert!(
                !kinds(&c.tick(&h)).contains(&"notify"),
                "the countdown paused"
            );
        }
        assert!(kinds(&c.tick(&h)).contains(&"notify"), "and then ran out");
    }

    #[test]
    fn a_failed_command_s_error_reaches_the_phone_with_its_key_redacted() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let key = format!("sk-ant-api03-{}", "a1B2c3D4e5F6g7H8i9J0".repeat(4));
        *h.move_error.borrow_mut() = Some(format!("bd update: auth failed for {key}"));
        let op = serde_json::json!({"op": "move", "project": "P", "bead": "yoke-1", "to": "done"});
        let out = c.on_frame(cmd(&c, 1, "m1", op), &h);
        let ack = &acks(&c, &out)[0];
        assert_eq!(ack["status"], "failed");
        let error = ack["error"].as_str().unwrap();
        assert!(!error.contains(&key), "{error}");
        assert!(error.contains(crate::secrets::MARKER), "{error}");
        assert!(error.starts_with("bd update: auth failed for"), "{error}");
    }

    #[test]
    fn a_refused_command_s_error_is_redacted_on_its_retry_too() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let key = format!("sk-ant-api03-{}", "a1B2c3D4e5F6g7H8i9J0".repeat(4));
        let op = serde_json::json!({"op": key});
        for seq in [1, 2] {
            let out = c.on_frame(cmd(&c, seq, "r1", op.clone()), &h);
            let ack = &acks(&c, &out)[0];
            assert_eq!(ack["status"], "refused", "{seq}");
            let error = ack["error"].as_str().unwrap();
            assert!(!error.contains(&key), "{seq}: {error}");
            assert!(error.contains(crate::secrets::MARKER), "{seq}: {error}");
        }
    }

    #[test]
    fn a_failed_move_logs_no_undo() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        *h.fail_move.borrow_mut() = true;
        let op = serde_json::json!({"op": "move", "project": "P", "bead": "yoke-1", "to": "done"});
        c.on_frame(cmd(&c, 1, "m1", op), &h);
        let log = std::fs::read_to_string(log_path(d.path())).unwrap();
        let line: serde_json::Value = serde_json::from_str(log.trim()).unwrap();
        assert_eq!(line["ack"]["status"], "failed");
        assert!(line.get("undo").is_none());
    }

    #[test]
    fn a_look_stops_between_projects_once_the_session_ends() {
        let h = Fake::new();
        assert_eq!(look_while(&h, &|| true).unwrap().projects.len(), 1);
        assert!(look_while(&h, &|| false).unwrap().projects.is_empty());
    }

    #[test]
    fn a_mention_of_the_host_is_one_the_app_shows() {
        // src/hostMentions.test.ts reads the same cases through the app's own handles, so a handle
        // rule changed on one side fails the other side's test.
        #[derive(Deserialize)]
        struct Case {
            name: String,
            host: String,
            text: String,
            mentions: bool,
        }
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../../test-fixtures/host-mentions.json")).unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            assert_eq!(
                mentions(&case.text, &case.host),
                case.mentions,
                "{}",
                case.name
            );
        }
        assert!(!mentions("@ can you look?", ""));
    }

    #[test]
    fn a_mention_key_drops_only_latin_accents() {
        assert_eq!(
            mention_key("Zoë ĐORĐE Łódź Søren ΟΔΥΣ"),
            "zoe dorde lodz soren οδυσ"
        );
        assert_eq!(mention_key("प्रिया"), "प्रिया");
    }

    #[test]
    fn a_task_held_for_one_reading_waits_on_the_person_too() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        *h.beads.borrow_mut() = serde_json::json!([
            {"id": "yoke-6", "title": "Export format", "status": "in_progress", "labels": ["one-reading"]},
            {"id": "yoke-5", "title": "Settled", "status": "closed", "labels": ["one-reading"]}
        ]);
        let out = c.tick(&h);
        let asks: Vec<_> = out
            .iter()
            .filter(|f| f.kind == "ask")
            .map(|f| open(&c, f))
            .collect();
        assert_eq!(asks.len(), 1);
        assert_eq!(asks[0]["ask"]["bead"], "yoke-6");
    }

    #[test]
    fn a_needs_you_task_is_an_ask_answered_with_a_comment() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        *h.beads.borrow_mut() = serde_json::json!([
            {"id": "yoke-9", "title": "Log in to App Store Connect", "status": "open", "labels": ["needs-you"]},
            {"id": "yoke-8", "title": "Done thing", "status": "closed", "labels": ["needs-you"]},
            {"id": "yoke-7", "title": "Other", "status": "open", "labels": []}
        ]);
        let out = c.tick(&h);
        let asks: Vec<_> = out
            .iter()
            .filter(|f| f.kind == "ask")
            .map(|f| open(&c, f))
            .collect();
        assert_eq!(asks.len(), 1);
        assert_eq!(asks[0]["ask"]["kind"], "task");
        assert_eq!(asks[0]["ask"]["question"], "Log in to App Store Connect");
        let id = asks[0]["ask"]["id"].clone();
        let out = c.on_frame(
            cmd(
                &c,
                1,
                "t0",
                serde_json::json!({"op": "answer", "ask": id, "option": 1}),
            ),
            &h,
        );
        assert_eq!(acks(&c, &out)[0]["status"], "refused", "a task needs words");
        let out = c.on_frame(
            cmd(
                &c,
                2,
                "t1",
                serde_json::json!({"op": "answer", "ask": id, "text": "Done, I logged in"}),
            ),
            &h,
        );
        assert_eq!(acks(&c, &out)[0]["status"], "done");
        assert_eq!(h.calls(), ["comment P yoke-9 Done, I logged in"]);
        let log = std::fs::read_to_string(log_path(d.path())).unwrap();
        let last: serde_json::Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
        assert_eq!(
            last["project"], "P",
            "the ask's id alone doesn't say whose it was"
        );
        // The label comes off: the ask closes.
        *h.beads.borrow_mut() = serde_json::json!([]);
        let out = c.tick(&h);
        assert_eq!(
            open(&c, out.iter().find(|f| f.kind == "ask").unwrap())["open"],
            false
        );
    }

    #[test]
    fn a_board_that_couldnt_be_read_keeps_its_asks_open() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        *h.beads.borrow_mut() = serde_json::json!([{"id": "yoke-9", "title": "T", "status": "open", "labels": ["needs-you"]}]);
        c.tick(&h);
        *h.fail_beads.borrow_mut() = true;
        let out = c.tick(&h);
        assert!(!kinds(&out).contains(&"ask"));
        assert_eq!(c.asks().len(), 1);
    }

    #[test]
    fn a_relaunch_doesnt_notify_an_ask_already_announced() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        h.blocked(PROMPT);
        c.tick(&h);
        let mut again = Control::load(d.path()).unwrap().unwrap();
        let out = again.tick(&h);
        assert!(!kinds(&out).contains(&"notify"));
        assert_eq!(again.asks().len(), 1, "but it is open, and answerable");
    }

    fn sent(id: &str, text: &str, author: Author) -> Event {
        Event::Sent {
            ticket: None,
            group_id: None,
            unwatched: false,
            id: id.into(),
            at: 1,
            text: text.into(),
            to: "P".into(),
            label: "Concierge".into(),
            cook: None,
            context: None,
            author,
        }
    }

    #[test]
    fn private_agent_chat_is_not_sent_to_older_phone_clients() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        h.thread.borrow_mut().push(
            serde_json::from_value(serde_json::json!({
                "type":"agent_chat", "id":"a", "at":1,
                "from":{"name":"AD","project":"P"}, "to":{"name":"AP","project":"R"},
                "text":"private agent task"
            }))
            .unwrap(),
        );
        assert!(!kinds(&c.tick(&h)).contains(&"event"));
        h.thread
            .borrow_mut()
            .push(sent("human", "Public update", Author::default()));
        assert_eq!(
            kinds(&c.tick(&h))
                .iter()
                .filter(|kind| **kind == "event")
                .count(),
            1
        );
    }

    #[test]
    fn reactions_are_not_sent_to_older_phone_clients() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        h.thread.borrow_mut().push(
            serde_json::from_value(serde_json::json!({
                "type":"reaction", "id":"r", "at":1, "target":"message|m0",
                "emoji":"👍", "on":true, "author":{"name":"atlas","role":"agent"}
            }))
            .unwrap(),
        );
        h.thread
            .borrow_mut()
            .push(sent("human", "Public update", Author::default()));
        let out = c.tick(&h);
        let events: Vec<_> = out.iter().filter(|f| f.kind == "event").collect();
        assert_eq!(events.len(), 1, "the message goes, the reaction doesn't");
        assert_eq!(open(&c, events[0])["event"]["type"], "sent");
    }

    /// A key split over two lines the way a terminal wraps it. Built here so no raw text in the
    /// file matches a provider's key pattern.
    fn wrapped_key() -> (String, &'static str) {
        (format!("sk{}ant", '-'), "-api03-Q7xZ9kLm")
    }

    #[test]
    fn a_key_in_a_thread_event_is_hidden_from_the_phone_even_wrapped_over_two_lines() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let (head, tail) = wrapped_key();
        let image = "![chart](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==)";
        let screen = format!(
            "I ran it:\n  curl -H 'x-api-key: {head}\n  {tail}' https://api.example.com\n{image}"
        );
        let mut with_context = sent("m2", &screen, Author::default());
        if let Event::Sent { context, .. } = &mut with_context {
            *context = Some(screen.clone());
        }
        h.thread.borrow_mut().extend([
            serde_json::from_value(serde_json::json!({
                "type": "reply", "id": "m1", "at": 2, "file": "r1.md", "seq": null,
                "is_final": true, "text": screen
            }))
            .unwrap(),
            serde_json::from_value(serde_json::json!({
                "type": "posted", "id": "p1", "at": 3, "file": "o1.md", "text": screen
            }))
            .unwrap(),
            with_context,
        ]);
        let out = c.tick(&h);
        let events: Vec<_> = out
            .iter()
            .filter(|f| f.kind == "event")
            .map(|f| open(&c, f)["event"].clone())
            .collect();
        assert_eq!(events.len(), 3);
        let texts = events
            .iter()
            .flat_map(|e| [&e["text"], &e["context"]])
            .filter_map(|t| t.as_str());
        for text in texts {
            assert!(!text.contains(&head), "{text}");
            assert!(!text.contains("Q7xZ9kLm"), "{text}");
            assert!(text.contains(crate::secrets::MARKER), "{text}");
            assert!(text.contains("https://api.example.com"), "{text}");
            assert!(text.contains(image), "an image still shows: {text}");
        }
        // Only the phone's copy is hidden: the thread keeps the text as written.
        assert!(h
            .thread
            .borrow()
            .iter()
            .any(|e| matches!(e, Event::Reply { text, .. } if *text == screen)));
    }

    fn ev(v: serde_json::Value) -> Event {
        serde_json::from_value(v).unwrap()
    }

    /// What the phone gets for message `id` of project `p`.
    fn asked(c: &mut Control, h: &Fake, seq: u64, p: &str, id: &str) -> serde_json::Value {
        let op = serde_json::json!({"op": "message", "project": p, "message": id});
        let out = c.on_frame(cmd(c, seq, &format!("r{seq}"), op), h);
        assert_eq!(kinds(&out), ["ack"]);
        acks(c, &out).remove(0)
    }

    fn ids(ack: &serde_json::Value) -> Vec<&str> {
        let events = ack["events"].as_array().unwrap();
        events.iter().map(|e| e["id"].as_str().unwrap()).collect()
    }

    #[test]
    fn a_message_older_than_the_phone_holds_is_sent_with_what_surrounds_it() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let (head, _) = wrapped_key();
        let secret = format!("{head}-api03-Q7xZ9kLmP2wR8tY4uV6bN1cD");
        for n in 0..100 {
            let text = if n == 20 {
                format!("use {secret}")
            } else {
                format!("line {n}")
            };
            h.thread
                .borrow_mut()
                .push(sent(&format!("m{n}"), &text, Author::default()));
        }
        let first: Vec<String> = c
            .tick(&h)
            .iter()
            .filter(|f| f.kind == "event")
            .map(|f| open(&c, f)["event"]["id"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(first.len(), 30);
        assert!(!first.contains(&"m20".to_string()));

        let ack = asked(&mut c, &h, 1, "P", "m20");
        assert_eq!(ack["status"], "found");
        let got = ids(&ack);
        assert_eq!(
            (got.len(), got[0], got[15], got[30]),
            (31, "m5", "m20", "m35")
        );
        assert!(!ack.to_string().contains(&secret), "keys stay hidden");
        // Neither the answered commands nor the log keeps the thread's words.
        let kept = std::fs::read_to_string(path(d.path())).unwrap();
        let log = std::fs::read_to_string(log_path(d.path())).unwrap();
        assert!(!kept.contains("line 19") && !log.contains("line 19"));
        assert!(log.contains("\"message\":\"m20\"") && log.contains("\"status\":\"done\""));
        assert!(h.calls().is_empty(), "nothing was done");

        // The phone sends the same id again when it missed the answer.
        let op = serde_json::json!({"op": "message", "project": "P", "message": "m20"});
        let again = c.on_frame(cmd(&c, 2, "r1", op), &h);
        assert_eq!(acks(&c, &again), [ack]);
    }

    #[test]
    fn an_answered_message_is_found_at_its_newest_answer() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let reply = |n: u32| {
            ev(
                serde_json::json!({"type": "reply", "id": "m1", "at": 2, "file": format!("m1.{n}.md"), "seq": n, "is_final": true, "text": "Done."}),
            )
        };
        let mut events = vec![sent("m1", "Dig?", Author::default()), reply(1)];
        events.extend((0..40).map(|n| sent(&format!("x{n}"), "hm", Author::default())));
        events.push(reply(2));
        *h.thread.borrow_mut() = events;
        let ack = asked(&mut c, &h, 1, "P", "m1");
        let got = ids(&ack);
        assert_eq!((got.len(), got[0], got[15]), (16, "x25", "m1"));
        assert_eq!(ack["events"][15]["file"], "m1.2.md");
    }

    #[test]
    fn a_message_that_stays_on_the_mac_answers_as_one_it_never_had() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let notice = Author {
            role: Role::Notice,
            ..Author::default()
        };
        let peer = |n: &str| serde_json::json!({"project": "P", "name": n});
        *h.thread.borrow_mut() = vec![
            sent("a", "Before", Author::default()),
            sent("notice", "Kept: task done", notice),
            ev(
                serde_json::json!({"type": "reply", "id": "notice", "at": 2, "file": "n.md", "seq": 1, "is_final": true, "text": "Kept: noted"}),
            ),
            ev(
                serde_json::json!({"type": "agent_chat", "id": "peer", "at": 3, "from": peer("eng1"), "to": peer("eng2"), "text": "Kept: between agents"}),
            ),
            ev(
                serde_json::json!({"type": "reaction", "id": "thumb", "at": 4, "target": "message|a", "emoji": "+1", "on": true}),
            ),
            sent("gone", "Kept: oops", Author::default()),
            ev(serde_json::json!({"type": "cancelled", "id": "gone", "at": 5, "deleted": true})),
            sent("b", "After", Author::default()),
            ev(serde_json::json!({"type": "asked_again", "id": "b", "at": 6, "resent": false})),
        ];
        let absent = serde_json::json!({"status": "not_here"});
        for (n, (project, id)) in [
            ("P", "never-was"),
            ("P", "notice"),
            ("P", "peer"),
            ("P", "thumb"),
            ("P", "gone"),
            ("another-project", "a"),
            ("../P", "a"),
        ]
        .into_iter()
        .enumerate()
        {
            assert_eq!(
                asked(&mut c, &h, n as u64 + 1, project, id),
                absent,
                "{project} {id}"
            );
        }
        // Nor do they come along with a neighbour.
        let ack = asked(&mut c, &h, 20, "P", "a");
        assert_eq!(ids(&ack), ["a", "b"]);
        assert!(!ack.to_string().contains("Kept"));
    }

    #[test]
    fn the_hosts_imessages_and_what_is_about_them_are_neither_found_nor_a_neighbour() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let from = crate::chat::FromImessage {
            chat: "cht_1".into(),
            message: "msg_1".into(),
            sent: None,
        };
        let text = crate::chat::imessage_text(&from, "Kept: from the phone line");
        *h.thread.borrow_mut() = vec![
            sent("a", "Before", Author::default()),
            sent("i", &text, Author::default()),
            answer_to("i", 1, "Kept: its answer"),
            ev(
                serde_json::json!({"type": "posted", "id": "note", "at": 3, "file": "send-unconfirmed-i.md", "text": "Kept: not confirmed"}),
            ),
            sent("b", "After", Author::default()),
        ];
        let absent = serde_json::json!({"status": "not_here"});
        for (n, id) in ["i", "note"].into_iter().enumerate() {
            assert_eq!(asked(&mut c, &h, n as u64 + 1, "P", id), absent, "{id}");
        }
        let ack = asked(&mut c, &h, 3, "P", "a");
        assert_eq!(ids(&ack), ["a", "b"]);
        assert!(!ack.to_string().contains("Kept"));
    }

    fn answer_to(id: &str, n: u32, text: &str) -> Event {
        ev(
            serde_json::json!({"type": "reply", "id": id, "at": 2, "file": format!("{id}.{n}.md"), "seq": n, "is_final": true, "text": text}),
        )
    }

    fn channel(id: &str, people: Option<Vec<String>>) -> channels::Channel {
        channels::Channel {
            id: id.into(),
            name: id.into(),
            at: 1,
            agents: None,
            people,
            joined: None,
        }
    }

    #[test]
    fn a_private_channels_messages_are_never_fetched_nor_come_with_a_neighbour() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let post = |id: &str, text: &str| {
            ev(
                serde_json::json!({"type": "posted", "id": id, "at": 3, "file": format!("{id}.md"), "text": text}),
            )
        };
        *h.thread.borrow_mut() = vec![
            sent("before", "Before", Author::default()),
            sent("private", "Kept: the offer", Author::default()),
            answer_to("private", 1, "Kept: noted"),
            post("private-post", "Kept: signed"),
            sent("stray", "Kept: whose channel is gone", Author::default()),
            sent("open", "In a channel for everyone", Author::default()),
            ev(serde_json::json!({"type": "cancelled", "id": "private", "at": 4})),
            post("after", "After"),
        ];
        let placed = [
            ("private", "deal"),
            ("private-post", "deal"),
            ("stray", "gone"),
            ("open", "launch"),
        ];
        *h.channels.borrow_mut() = (
            vec![
                channel("deal", Some(vec!["m1".into()])),
                channel("launch", None),
            ],
            placed.map(|(m, c)| (m.into(), c.into())).into(),
        );
        let absent = serde_json::json!({"status": "not_here"});
        for (n, id) in ["private", "private-post", "stray"].into_iter().enumerate() {
            assert_eq!(asked(&mut c, &h, n as u64 + 1, "P", id), absent, "{id}");
        }
        let ack = asked(&mut c, &h, 10, "P", "before");
        assert_eq!(ids(&ack), ["before", "open", "after"]);
        assert!(!ack.to_string().contains("Kept"));

        // Which messages are private can't be read: none is sent.
        *h.fail_channels.borrow_mut() = true;
        let ack = asked(&mut c, &h, 11, "P", "before");
        assert_eq!(ack["status"], "failed");
        assert!(!ack.to_string().contains("Before"));
    }

    #[test]
    fn what_the_phones_chat_never_draws_is_neither_found_nor_a_neighbour() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let room = "<!-- yoke:room-conversation -->";
        let mut events = vec![
            sent("first", "First", Author::default()),
            sent("m1", "Lunch?", Author::default()),
            answer_to("m1", 1, "Noon."),
            answer_to("m1", 2, &format!("{room}\nKept: between people")),
            answer_to("m1", 3, "<!-- yoke:quiet -->"),
            answer_to(
                "m1",
                4,
                &format!(
                    "{room}\nKept\n\n_Reviewer edit: not for them_\n\n**Original reply**\n\nKept"
                ),
            ),
            ev(
                serde_json::json!({"type": "posted", "id": "aside", "at": 3, "file": "a.md", "text": format!("_Unreviewed: reply review is paused._\n\n{room}\nKept: aside")}),
            ),
        ];
        // More than fit on one side, so any of them counted would push out what is drawn.
        events.extend((0..20).map(|n| {
            ev(
                serde_json::json!({"type": "interrupted", "id": format!("i{n}"), "at": 3, "to": "P", "label": "eng1", "cook": "eng1"}),
            )
        }));
        events.push(sent("last", "Last", Author::default()));
        *h.thread.borrow_mut() = events;

        let ack = asked(&mut c, &h, 1, "P", "m1");
        assert_eq!(ids(&ack), ["first", "m1", "m1", "last"]);
        assert_eq!(ack["events"][2]["text"], "Noon.");
        assert!(!ack.to_string().contains("Kept"));
        for (n, id) in ["aside", "i0"].into_iter().enumerate() {
            let ack = asked(&mut c, &h, n as u64 + 2, "P", id);
            assert_eq!(ack, serde_json::json!({"status": "not_here"}), "{id}");
        }
    }

    #[test]
    fn a_reply_that_quotes_the_marker_or_was_edited_out_of_it_is_still_found() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let room = "<!-- yoke:room-conversation -->";
        let quoted = format!("Start with `{room}`.");
        let edited = format!(
            "For you.\n\n_Reviewer edit: they asked_\n\n**Original reply**\n\n{room}\nNot you."
        );
        for (n, text) in [quoted, edited].iter().enumerate() {
            *h.thread.borrow_mut() = vec![
                sent("m1", "Which?", Author::default()),
                answer_to("m1", 1, text),
            ];
            let ack = asked(&mut c, &h, n as u64 + 1, "P", "m1");
            assert_eq!(ack["events"][1]["text"], *text);
        }
    }

    /// The Mac's own files: a private channel's placement, and the room's held messages.
    #[test]
    fn a_held_message_and_a_private_one_are_not_sent_from_the_macs_own_files() {
        let rig = crate::bridge::tests::Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        let crate::bridge::tests::Rig { dir: _dir, bridge } = rig;
        let store = bridge.store().dir().to_path_buf();
        let host = AppHost {
            inbox: Default::default(),
            bridge: Arc::new(bridge),
            threads: Arc::new(Threads::new(&store)),
            stop: Arc::new(crate::stop::Stop::load(&store)),
        };
        let private = channels::add(&store, &p.id, "Deal", None, Some(vec!["m1".into()]), "Pat")
            .unwrap()
            .0;
        channels::place(&store, &p.id, "private", &private.id).unwrap();
        let people = Some(vec!["m1".into()]);
        let opened = channels::add(&store, &p.id, "Opened", None, people, "Pat")
            .unwrap()
            .0;
        channels::place(&store, &p.id, "earlier", &opened.id).unwrap();
        let thread = [
            sent("open", "Hello", Author::default()),
            sent("private", "Kept: the offer", Author::default()),
            sent(
                "earlier",
                "Kept: said before it was opened",
                Author::default(),
            ),
        ]
        .map(|e| serde_json::to_string(&e).unwrap() + "\n");
        std::fs::create_dir_all(store.join("threads")).unwrap();
        std::fs::write(
            store.join("threads").join(format!("{}.jsonl", p.id)),
            thread.concat(),
        )
        .unwrap();
        channels::set_people(&store, &p.id, &opened.id, None, "Pat").unwrap();
        std::fs::create_dir_all(store.join("rooms")).unwrap();
        std::fs::write(
            store.join("rooms").join(format!("{}.json", p.id)),
            serde_json::json!({"held": [{"member": "m1", "id": "held", "text": "Kept: waiting"}]})
                .to_string(),
        )
        .unwrap();

        let d = tempfile::tempdir().unwrap();
        let mut c = control(d.path());
        for (n, id) in ["held", "private", "earlier", "open"]
            .into_iter()
            .enumerate()
        {
            let op = serde_json::json!({"op": "message", "project": p.id, "message": id});
            let out = c.on_frame(cmd(&c, n as u64 + 1, id, op), &host);
            let ack = acks(&c, &out).remove(0);
            assert!(!ack.to_string().contains("Kept"), "{id}: {ack}");
            let status = if id == "open" { "found" } else { "not_here" };
            assert_eq!(ack["status"], status, "{id}");
        }
    }

    #[test]
    fn what_surrounds_a_message_stops_where_the_relay_would_refuse_the_frame() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let long = "word ".repeat(10_000);
        *h.thread.borrow_mut() = (0..20)
            .map(|n| sent(&format!("m{n}"), &long, Author::default()))
            .collect();
        let op = serde_json::json!({"op": "message", "project": "P", "message": "m10"});
        let out = c.on_frame(cmd(&c, 1, "r1", op), &h);
        assert!(out[0].body.as_ref().unwrap().len() < 256 * 1024);
        assert_eq!(ids(&acks(&c, &out)[0]), ["m9", "m10", "m11"]);
        *h.thread.borrow_mut() = vec![sent("big", &long.repeat(4), Author::default())];
        assert_eq!(asked(&mut c, &h, 2, "P", "big")["status"], "failed");
    }

    #[test]
    fn an_image_line_passes_to_the_phone_as_is_and_breaks_a_wrap() {
        let image = "![chart](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==)";
        // Each half alone looks like nothing; glued across the image they would read as a key.
        let (head, tail) = (format!("gh{}_Q7xZ", 'p'), "9kLmP2wR8tY4");
        assert_eq!(
            phone_text(&format!("{head}\n{image}\n{tail}")),
            format!("{head}\n{image}\n{tail}")
        );
        assert_eq!(
            phone_text(&format!("{head}\n{tail}")),
            "[REDACTED SECRET]\n[REDACTED SECRET]"
        );
    }

    #[test]
    fn a_key_in_an_images_alt_text_is_hidden_and_the_picture_still_shows() {
        let data = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
        // Built here so no raw text in the file matches a provider's key pattern.
        let key = format!("gh{}_Q7xZ9kLmP2wR8tY4uN6v", 'p');
        let shown = phone_text(&format!("![token {key}]({data})"));
        assert_eq!(shown, format!("![token REDACTED SECRET]({data})"));
        assert!(
            crate::chat::image_line(&shown).is_some(),
            "still a picture: {shown}"
        );
        // A CRLF line ending keeps the line a picture, its base64 untouched.
        assert_eq!(
            phone_text(&format!("![chart]({data})\r")),
            format!("![chart]({data})\r")
        );
        assert_eq!(
            phone_text(&format!("![token {key}]({data})\r")),
            format!("![token REDACTED SECRET]({data})\r")
        );
    }

    #[test]
    fn a_key_in_kitchens_blocked_or_paused_reason_is_hidden_from_the_phone() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let (head, tail) = wrapped_key();
        let reason = format!("restart failed: curl -H 'x-api-key: {head}\n{tail}' exited 1");
        *h.agents.borrow_mut() = serde_json::json!([
            {"name": "eng1", "state": "busy", "blocked": {"id": "startup", "reason": reason, "since": 5}},
            {"name": "eng2", "state": "paused", "paused": reason},
        ]);
        let out = c.tick(&h);
        let f = out.iter().find(|f| f.kind == "agents").expect("a roster");
        let agents = open(&c, f)["projects"][0]["agents"].clone();
        let text = agents.to_string();
        assert!(!text.contains(&head), "{text}");
        assert!(!text.contains("Q7xZ9kLm"), "{text}");
        assert_eq!(agents[0]["blocked"]["id"], "startup");
        assert_eq!(agents[0]["blocked"]["since"], 5);
        let shown = agents[0]["blocked"]["reason"].as_str().unwrap();
        assert!(
            shown.starts_with("restart failed: curl") && shown.ends_with("exited 1"),
            "{shown}"
        );
        assert!(shown.contains(crate::secrets::MARKER), "{shown}");
        let paused = agents[1]["paused"].as_str().unwrap();
        assert!(paused.contains(crate::secrets::MARKER), "{paused}");
        // The prompt card still comes from the screen: the agent stays blocked.
        assert!(agents[0]["blocked"].is_object());
    }

    #[test]
    fn a_key_in_a_task_its_ask_or_the_rosters_error_is_hidden_from_the_phone() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let (head, tail) = wrapped_key();
        let key = format!("{head}{tail}");
        *h.beads.borrow_mut() = serde_json::json!([{
            "id": "yoke-9", "title": format!("Rotate {key} today"), "status": "open",
            "labels": ["needs-you"], "description": format!("The old key was {key}, pasted here.")
        }]);
        *h.agents_error.borrow_mut() = Some(format!("kitchen status: token {key} refused"));
        let out = c.tick(&h);
        let frames: Vec<(String, serde_json::Value)> =
            out.iter().map(|f| (f.kind.clone(), open(&c, f))).collect();
        for (kind, v) in &frames {
            let text = v.to_string();
            assert!(!text.contains("Q7xZ9kLm"), "{kind}: {text}");
        }
        let beads = &frames
            .iter()
            .find(|(k, _)| k == "beads")
            .expect("a board")
            .1["beads"];
        assert_eq!(beads[0]["id"], "yoke-9");
        assert_eq!(beads[0]["title"], "Rotate [REDACTED SECRET] today");
        assert_eq!(
            beads[0]["description"],
            "The old key was [REDACTED SECRET], pasted here."
        );
        let ask = &frames
            .iter()
            .find(|(k, _)| k == "ask")
            .expect("the task's ask")
            .1["ask"];
        assert_eq!(ask["bead"], "yoke-9");
        assert_eq!(ask["question"], "Rotate [REDACTED SECRET] today");
        let roster = &frames
            .iter()
            .find(|(k, _)| k == "agents")
            .expect("a roster")
            .1;
        assert_eq!(
            roster["projects"][0]["error"],
            "kitchen status: token [REDACTED SECRET] refused"
        );
        // Only the phone's copy is hidden: the task keeps its words as written.
        assert!(h.beads.borrow().to_string().contains(&key));
    }

    #[test]
    fn a_help_tickets_link_doesnt_reach_the_phone() {
        let secret = "0123456789abcdef0123456789abcdef0123456789abcdef";
        let sent = phone_text(&format!(
            "Filed. Your ticket is at https://yoke.is/support/t/#{secret}. The Yoke team replies."
        ));
        assert!(!sent.contains(secret), "{sent}");
    }

    #[test]
    fn a_coloured_key_in_the_chat_never_reaches_the_phone() {
        let sent =
            phone_text("It printed:\n\u{1b}[31mAKIAABCD\u{1b}[1mEFGHIJKLMNOP\u{1b}[0m\n(ok)");
        assert_eq!(
            sent,
            format!(
                "It printed:\n\u{1b}[31m{}\u{1b}[0m\n(ok)",
                crate::secrets::MARKER
            )
        );
    }

    #[test]
    fn a_tasks_ids_reach_the_phone_as_they_are_however_long() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        // Long and varied enough that the screen would hide them as words.
        let (id, parent, dep) = (
            "proj-Q7xZ9kLmP2wR8tY4uN6vB3cD5eF1gH0j",
            "proj-A1bC2dE3fG4hI5jK6lM7nO8pQ9rS0tUv",
            "proj-Zy9Xw8Vu7Ts6Rq5Po4Nm3Lk2Ji1Hg0Fe",
        );
        assert!(phone_text(id).contains(crate::secrets::MARKER));
        *h.beads.borrow_mut() = serde_json::json!([{
            "id": id, "title": "Ship", "status": "open", "parent": parent,
            "dependencies": [{"depends_on_id": dep, "type": "blocks"}],
            "labels": ["needs-you", "risk:very-high", "size:XS"], "issue_type": "feature",
            "assignee": "imac-ph-42-researcher-2", "created_by": "Dan Rodio",
            "created_at": "2026-12-20T14:28:41.123456789-08:00", "defer_until": "2026-12-21T09:00:00Z"
        }]);
        let out = c.tick(&h);
        let f = out.iter().find(|f| f.kind == "beads").expect("a board");
        let b = open(&c, f)["beads"][0].clone();
        assert_eq!(b["id"], "proj-Q7xZ9kLmP2wR8tY4uN6vB3cD5eF1gH0j");
        assert_eq!(b["parent"], "proj-A1bC2dE3fG4hI5jK6lM7nO8pQ9rS0tUv");
        assert_eq!(
            b["dependencies"][0]["depends_on_id"],
            "proj-Zy9Xw8Vu7Ts6Rq5Po4Nm3Lk2Ji1Hg0Fe"
        );
        // The board's other fields are short words the screen leaves alone.
        assert_eq!(
            b["labels"],
            serde_json::json!(["needs-you", "risk:very-high", "size:XS"])
        );
        assert_eq!(b["issue_type"], "feature");
        assert_eq!(b["assignee"], "imac-ph-42-researcher-2");
        assert_eq!(b["created_by"], "Dan Rodio");
        assert_eq!(b["created_at"], "2026-12-20T14:28:41.123456789-08:00");
        assert_eq!(b["defer_until"], "2026-12-21T09:00:00Z");
    }

    #[test]
    fn yokes_notices_to_agents_are_not_sent_to_the_phone() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        h.thread.borrow_mut().push(sent(
            "n",
            "@fern task-1 (Ship it) is done.",
            Author {
                role: Role::Notice,
                name: "Yoke".into(),
                ..Author::default()
            },
        ));
        h.thread
            .borrow_mut()
            .push(sent("human", "Public update", Author::default()));
        let out = c.tick(&h);
        let events: Vec<_> = out.iter().filter(|f| f.kind == "event").collect();
        assert_eq!(events.len(), 1, "the message goes, the notice doesn't");
        assert_eq!(open(&c, events[0])["event"]["id"], "human");
    }

    #[test]
    fn the_hosts_imessages_and_their_answers_are_not_sent_to_the_phone() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let from = crate::chat::FromImessage {
            chat: "cht_1".into(),
            message: "msg_1".into(),
            sent: None,
        };
        let text = crate::chat::imessage_text(&from, "private words");
        h.thread
            .borrow_mut()
            .push(sent("i", &text, Author::default()));
        h.thread.borrow_mut().push(
            serde_json::from_value(
                serde_json::json!({"type":"reply","id":"i","at":2,"file":"i.md",
                "seq":null,"is_final":true,"text":"private answer"}),
            )
            .unwrap(),
        );
        h.thread.borrow_mut().push(
            serde_json::from_value(serde_json::json!({"type":"posted","id":"u","at":3,
                "file":"send-unconfirmed-i.md",
                "text":"Yoke couldn't confirm that AP got this message."}))
            .unwrap(),
        );
        h.thread
            .borrow_mut()
            .push(sent("human", "Public update", Author::default()));
        let out = c.tick(&h);
        let events: Vec<_> = out.iter().filter(|f| f.kind == "event").collect();
        assert_eq!(
            events.len(),
            1,
            "the message goes, the iMessage, its answer and the note about it don't"
        );
        assert_eq!(open(&c, events[0])["event"]["id"], "human");
    }

    #[test]
    fn a_person_mentioning_the_host_notifies_once_and_history_never_does() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        h.thread.borrow_mut().push(sent(
            "m0",
            "@dan old news",
            Author::guest("user_ada", "Ada"),
        ));
        let out = c.tick(&h);
        assert!(kinds(&out).contains(&"event"), "history goes to the phone");
        assert!(!kinds(&out).contains(&"notify"), "but notifies nothing");
        h.thread.borrow_mut().extend([
            sent("m1", "@Dan can you look?", Author::guest("user_ada", "Ada")),
            sent("m2", "@dan note to self", Author::default()),
            sent("m3", "no mention here", Author::guest("user_ada", "Ada")),
        ]);
        let out = c.tick(&h);
        let notes: Vec<_> = out
            .iter()
            .filter(|f| f.kind == "notify")
            .map(|f| open(&c, f))
            .collect();
        assert_eq!(
            notes,
            [serde_json::json!({"project": "P", "mention": "m1"})]
        );
        assert_eq!(kinds(&out).iter().filter(|k| **k == "event").count(), 3);
        assert!(!kinds(&c.tick(&h)).contains(&"notify"));
    }

    #[test]
    fn the_roster_names_the_asks_still_open_so_a_missed_close_heals() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let roster = |c: &Control, out: &[Wire]| {
            let f = out.iter().find(|f| f.kind == "agents").expect("a roster");
            open(c, f)["asks"].clone()
        };
        *h.beads.borrow_mut() = serde_json::json!([{"id": "yoke-9", "title": "T", "status": "open", "labels": ["needs-you"]}]);
        let out = c.tick(&h);
        let id = c.asks()[0].id.clone();
        assert_eq!(roster(&c, &out), serde_json::json!([id]));
        *h.beads.borrow_mut() = serde_json::json!([{"id": "yoke-9", "title": "T", "status": "closed", "labels": ["needs-you"]}]);
        let out = c.tick(&h);
        assert_eq!(
            roster(&c, &out),
            serde_json::json!([]),
            "a new roster goes with the close"
        );
    }

    #[test]
    fn unchanged_snapshots_are_not_sent_again_until_a_new_connection() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        assert_eq!(kinds(&c.tick(&h)), ["beads", "agents"]);
        assert!(c.tick(&h).is_empty());
        c.new_connection();
        assert_eq!(kinds(&c.tick(&h)), ["beads", "agents"]);
    }

    #[test]
    fn an_answer_replayed_before_the_first_look_after_a_relaunch_is_carried_out() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        *h.beads.borrow_mut() = serde_json::json!([{"id": "yoke-9", "title": "T", "status": "open", "labels": ["needs-you"]}]);
        h.blocked(PROMPT);
        c.tick(&h);
        let ids: Vec<String> = c.asks().iter().map(|a| a.id.clone()).collect();
        let (prompt, task) = (&ids[0], &ids[1]);
        // Yoke quits; the phone answers both; the relay replays them right after hello.
        let mut again = Control::load(d.path()).unwrap().unwrap();
        again.on_frame(hello(), &h);
        let replay = |c: &mut Control| {
            let mut out = c.on_frame(
                cmd(
                    c,
                    1,
                    "a1",
                    serde_json::json!({"op": "answer", "ask": prompt, "option": 1}),
                ),
                &h,
            );
            out.extend(c.on_frame(
                cmd(
                    c,
                    2,
                    "a2",
                    serde_json::json!({"op": "answer", "ask": task, "text": "Done"}),
                ),
                &h,
            ));
            out
        };
        let out = replay(&mut again);
        assert!(acks(&again, &out).is_empty(), "held, not answered");
        assert!(
            h.calls().is_empty(),
            "nothing carried out before the first look"
        );
        // Quit again before that look: the relay still has them to replay.
        let mut third = Control::load(d.path()).unwrap().unwrap();
        assert_eq!(third.rec.last_seq, 0);
        third.on_frame(hello(), &h);
        replay(&mut third);
        // A resend of a held command while it waits isn't carried out twice.
        third.on_frame(
            cmd(
                &third,
                3,
                "a2",
                serde_json::json!({"op": "answer", "ask": task, "text": "Done"}),
            ),
            &h,
        );
        let out = third.tick(&h);
        let acked: Vec<_> = acks(&third, &out)
            .iter()
            .map(|a| a["status"].clone())
            .collect();
        assert_eq!(acked, ["done", "done"]);
        assert_eq!(h.calls().len(), 2);
        assert!(h.calls()[0].starts_with("press P eng1 1"));
        assert_eq!(h.calls()[1], "comment P yoke-9 Done");
        assert_eq!(
            third.rec.last_seq, 3,
            "the backlog is caught up once they ran"
        );
        // After the look, an answer to an ask that is gone is already handled.
        let out = third.on_frame(
            cmd(
                &third,
                4,
                "a4",
                serde_json::json!({"op": "answer", "ask": "pnope", "option": 1}),
            ),
            &h,
        );
        assert_eq!(acks(&third, &out)[0]["status"], "already_handled");
    }

    #[test]
    fn a_held_answer_waits_out_a_first_look_that_cant_read_its_project() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let id = open_ask(&mut c, &h);
        let mut again = Control::load(d.path()).unwrap().unwrap();
        again.on_frame(hello(), &h);
        let op = serde_json::json!({"op": "answer", "ask": id, "option": 1});
        assert!(again.on_frame(cmd(&again, 1, "a1", op), &h).is_empty());
        *h.fail_screen.borrow_mut() = true;
        let out = again.tick(&h);
        assert!(acks(&again, &out).is_empty(), "still held");
        assert_eq!(again.rec.last_seq, 0);
        *h.fail_screen.borrow_mut() = false;
        let out = again.tick(&h);
        assert_eq!(acks(&again, &out), [serde_json::json!({"status": "done"})]);
        assert_eq!(h.calls().len(), 1);
    }

    #[test]
    fn a_held_answer_to_a_project_that_stays_unreadable_is_refused_after_a_while() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let id = open_ask(&mut c, &h);
        let mut again = Control::load(d.path()).unwrap().unwrap();
        again.on_frame(hello(), &h);
        let op = serde_json::json!({"op": "answer", "ask": id, "option": 1});
        again.on_frame(cmd(&again, 1, "a1", op), &h);
        *h.fail_screen.borrow_mut() = true;
        for _ in 0..HELD_LOOKS - 1 {
            let out = again.tick(&h);
            assert!(acks(&again, &out).is_empty());
            assert_eq!(again.rec.last_seq, 0);
        }
        let out = again.tick(&h);
        assert_eq!(acks(&again, &out)[0]["status"], "refused");
        let log = std::fs::read_to_string(log_path(d.path())).unwrap();
        let last: serde_json::Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
        assert_eq!(last["project"], "P");
        assert_eq!(again.rec.last_seq, 1);
        assert!(h.calls().is_empty());
    }

    #[test]
    fn other_commands_run_while_an_answer_is_held_and_the_backlog_waits_for_it() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let id = open_ask(&mut c, &h);
        let mut again = Control::load(d.path()).unwrap().unwrap();
        again.on_frame(hello(), &h);
        let answer = serde_json::json!({"op": "answer", "ask": id, "option": 1});
        assert!(again.on_frame(cmd(&again, 1, "a1", answer), &h).is_empty());
        let send = serde_json::json!({"op": "send", "project": "P", "text": "hi"});
        let out = again.on_frame(cmd(&again, 2, "s1", send), &h);
        assert_eq!(acks(&again, &out), [serde_json::json!({"status": "done"})]);
        assert_eq!(
            again.rec.last_seq, 0,
            "a relaunch now replays the held answer"
        );
        again.tick(&h);
        assert_eq!(again.rec.last_seq, 2);
        assert_eq!(h.calls().len(), 2);
    }

    #[test]
    fn an_answer_held_for_the_first_look_to_an_ask_that_is_gone_is_already_handled() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let out = c.on_frame(
            cmd(
                &c,
                1,
                "a1",
                serde_json::json!({"op": "answer", "ask": "pnope", "option": 1}),
            ),
            &h,
        );
        assert!(out.is_empty());
        let out = c.tick(&h);
        assert_eq!(
            acks(&c, &out),
            [serde_json::json!({"status": "already_handled"})]
        );
        assert!(h.calls().is_empty());
    }

    #[test]
    fn the_pair_link_names_the_mac_so_no_character_can_end_the_fragment() {
        let d = tempfile::tempdir().unwrap();
        let c = control(d.path());
        let link = c.pair_link(" Dan\u{2019}s MacBook & Co #2=~ ");
        assert!(
            link.ends_with("&n=Dan%E2%80%99s%20MacBook%20%26%20Co%20%232%3D~"),
            "{link}"
        );
        let long = c.pair_link(&"\u{e9}".repeat(70));
        assert_eq!(long.split("&n=").nth(1).unwrap(), "%C3%A9".repeat(64));
    }

    #[test]
    fn the_pair_link_carries_the_room_key_only_in_its_fragment() {
        let d = tempfile::tempdir().unwrap();
        let c = control(d.path());
        let link = c.pair_link("");
        let (before, frag) = link.split_once('#').unwrap();
        assert_eq!(before, "yoke://pair/r1");
        assert_eq!(frag, format!("k={}&r=https://relay.test", c.rec.key));
        assert!(qr_svg(&link).unwrap().starts_with("<?xml"));
        use std::os::unix::fs::PermissionsExt;
        c.save().unwrap();
        let mode = std::fs::metadata(path(d.path()))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    /// The phone's roster entry for a project on `host` whose `kitchen status` fails with `said`,
    /// while this Mac's node lists `node` as its agents, if a node runs.
    fn roster_of(host: &str, said: &str, node: Option<serde_json::Value>) -> serde_json::Value {
        roster_when(host, Err(said), node)
    }

    /// [`roster_of`], with what `kitchen status` prints when it works or fails. An agent of the
    /// node's that names no project is in this one.
    fn roster_when(
        host: &str,
        status: Result<&str, &str>,
        node: Option<serde_json::Value>,
    ) -> serde_json::Value {
        let rig = crate::bridge::tests::Rig::new();
        let (Ok(said) | Err(said)) = status;
        std::fs::write(rig.dir.path().join("said"), said).unwrap();
        rig.kitchen_cases(if status.is_ok() {
            "  status) cat \"$(dirname \"$0\")/said\" ;;"
        } else {
            "  status) cat \"$(dirname \"$0\")/said\" >&2; exit 1 ;;"
        });
        let p = rig.project(host, "chef", "/work/chef");
        if let Some(mut agents) = node {
            for a in agents.as_array_mut().into_iter().flatten() {
                if a["project"].is_null() {
                    a["project"] = p.id.clone().into();
                }
            }
            answer_as_node(rig.dir.path(), agents);
        }
        let crate::bridge::tests::Rig { dir: _dir, bridge } = rig;
        let store = bridge.store().dir().to_path_buf();
        let host = AppHost {
            inbox: Default::default(),
            bridge: Arc::new(bridge),
            threads: Arc::new(Threads::new(&store)),
            stop: Arc::new(crate::stop::Stop::load(&store)),
        };
        let mut c = control(&store);
        let out = c.tick(&host);
        let roster = out.iter().find(|f| f.kind == "agents").expect("a roster");
        open(&c, roster)["projects"][0].clone()
    }

    #[test]
    fn a_phones_move_and_comment_go_through_where_there_are_no_agents_to_tell() {
        let rig = crate::bridge::tests::Rig::new();
        let folder = rig.dir.path().join("proj");
        std::fs::create_dir_all(&folder).unwrap();
        let mut p = rig.project(crate::store::LOCAL, "", folder.to_str().unwrap());
        p.kitchen = crate::store::KitchenRef::no_swarm(&p.id);
        rig.bridge.store().save_projects(&[p.clone()]).unwrap();
        std::fs::write(
            rig.dir.path().join("show.json"),
            r#"[{"id":"r-1","title":"T","status":"open","issue_type":"task","assignee":"Pat"}]"#,
        )
        .unwrap();
        let crate::bridge::tests::Rig { dir, bridge } = rig;
        let store = bridge.store().dir().to_path_buf();
        // Each call the stand-in bd got is its arguments, each ended by a NUL.
        let wrote = |start: &str| {
            let log = std::fs::read_to_string(dir.path().join("kitchen.log")).unwrap();
            log.split('\u{1e}').filter(|c| c.starts_with(start)).count()
        };
        let threads = Arc::new(Threads::new(&store));
        let host = AppHost {
            inbox: Default::default(),
            bridge: Arc::new(bridge),
            threads: Arc::clone(&threads),
            stop: Arc::new(crate::stop::Stop::load(&store)),
        };
        host.move_card(&p.id, "r-1", "in_progress").unwrap();
        assert_eq!(wrote("update\0"), 1, "moved");
        host.comment(&p.id, "r-1", "Looks good").unwrap();
        assert!(
            threads.load(&p.id).unwrap().is_empty(),
            "nothing in the chat"
        );
    }

    /// A stand-in for the node of the Mac whose home is `home`, running `agents`.
    fn answer_as_node(home: &Path, agents: serde_json::Value) {
        use crate::yoked::contract::{self, Message};
        use std::io::{BufRead, BufReader, Write};
        let dir = contract::dir(home);
        std::fs::create_dir_all(&dir).unwrap();
        let l = std::os::unix::net::UnixListener::bind(dir.join(contract::CALL_SOCKET)).unwrap();
        // one-shot: a test's stand-in node, which ends with the test process.
        std::thread::spawn(move || {
            for conn in l.incoming().flatten() {
                let mut out = conn.try_clone().unwrap();
                for line in BufReader::new(conn).lines().map_while(Result::ok) {
                    if let Ok(Message::Request { id, .. }) = Message::parse(&line) {
                        let m = Message::ok(&id, serde_json::json!({"agents": agents}));
                        let _ = writeln!(out, "{}", m.to_line());
                    }
                }
            }
        });
    }

    const CLOSED: &str = "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open in /work/chef";
    const SUSPENDED: &str = "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume in /work/chef";
    const UNKNOWN: &str =
        "ERR_KITCHEN unknown kitchen: chef; run kitchen open from that project folder first";

    #[test]
    fn a_project_whose_swarm_isnt_running_has_no_agents_on_the_phone() {
        for host in [crate::store::LOCAL, "box"] {
            for said in [CLOSED, SUSPENDED, UNKNOWN] {
                let p = roster_of(host, said, None);
                assert_eq!(p["agents"], serde_json::json!([]), "{host}: {said}");
                assert_eq!(p["error"], serde_json::Value::Null, "{host}: {said}");
            }
        }
        let ended = serde_json::json!([{"name": "sam", "life": "stopped"}, {"name": "kit", "life": "exited"}]);
        assert_eq!(
            roster_of("local", CLOSED, Some(ended))["agents"],
            serde_json::json!([])
        );
    }

    #[test]
    fn a_failed_read_of_a_projects_agents_still_shows_as_one_on_the_phone() {
        for (host, said) in [
            ("local", "ERR_KITCHEN supervisor unavailable: os error 35"),
            (
                "local",
                "ERR_KITCHEN UNSUPPORTED: supervisor response uses kitchen format version 8",
            ),
            ("down", ""),
        ] {
            let p = roster_of(host, said, None);
            assert_eq!(p["agents"], serde_json::Value::Null, "{host}: {said}");
            assert!(p["error"].is_string(), "{host}: {said}");
        }
    }

    const RUNNING: &str =
        r#"{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle"}]}"#;

    #[test]
    fn the_phone_never_gets_an_agents_limits() {
        let limits = r#""rate_limits":{"seven_day":{"used_percentage":61.7319,"resets_at":1999888777}},"state""#;
        let p = roster_when("box", Ok(&RUNNING.replace(r#""state""#, limits)), None);
        assert_eq!(named(&p), ["sous idle"]);
        assert!(!p.to_string().contains("limits") && !p.to_string().contains("61.7319"));
    }

    /// Each agent in a roster entry as "name state".
    fn named(p: &serde_json::Value) -> Vec<String> {
        let agents = p["agents"].as_array();
        agents
            .unwrap_or_else(|| panic!("no agents: {p}"))
            .iter()
            .map(|a| {
                format!(
                    "{} {}",
                    a["name"].as_str().unwrap(),
                    a["state"].as_str().unwrap()
                )
            })
            .collect()
    }

    #[test]
    fn the_phone_lists_the_nodes_agents_that_may_still_run_beside_the_swarms() {
        let node = serde_json::json!([
            {"name": "sam", "life": "running", "runtime": "claude", "role": "worker"},
            {"name": "kit", "life": "starting", "runtime": "claude"},
            {"name": "lee", "life": "unconfirmed", "runtime": "claude"},
            {"name": "old", "life": "exited", "runtime": "claude"},
            {"name": "off", "life": "stopped", "runtime": "claude"},
            {"name": "far", "life": "running", "runtime": "claude", "project": "another"},
        ]);
        let on_node = ["sam running", "kit starting", "lee unconfirmed"];
        let p = roster_when("local", Ok(RUNNING), Some(node.clone()));
        assert_eq!(named(&p), [&["sous idle"][..], &on_node].concat());
        assert_eq!(p["agents"][1]["backend"], "claude");
        assert_eq!(p["agents"][1]["role"], "worker");
        assert_eq!(p["error"], serde_json::Value::Null);
        // With no swarm running, the node's are all there is.
        for said in [CLOSED, UNKNOWN] {
            let p = roster_of("local", said, Some(node.clone()));
            assert_eq!(named(&p), on_node, "{said}");
            assert_eq!(p["error"], serde_json::Value::Null, "{said}");
        }
        // No node, so only the swarm's.
        assert_eq!(
            named(&roster_when("local", Ok(RUNNING), None)),
            ["sous idle"]
        );
    }

    #[test]
    fn a_node_that_cant_say_what_it_runs_shows_as_a_failed_read_on_the_phone() {
        for status in [Ok(RUNNING), Err(CLOSED)] {
            let p = roster_when("local", status, Some("not a list".into()));
            assert_eq!(p["agents"], serde_json::Value::Null, "{status:?}");
            assert!(p["error"].as_str().unwrap().contains("node"), "{p}");
            // This Mac's node runs nothing for a project on another Mac.
            let p = roster_when("box", status, Some("not a list".into()));
            assert!(p["agents"].is_array(), "{status:?}: {p}");
        }
    }

    #[test]
    fn a_swarm_that_cant_be_read_shows_as_a_failed_read_whatever_the_node_runs() {
        let node = serde_json::json!([{"name": "sam", "life": "running"}]);
        let p = roster_of(
            "local",
            "ERR_KITCHEN supervisor unavailable: os error 35",
            Some(node),
        );
        assert_eq!(p["agents"], serde_json::Value::Null);
        assert!(p["error"].as_str().unwrap().contains("os error 35"), "{p}");
    }

    #[test]
    fn a_node_that_cant_be_read_neither_hides_nor_closes_an_agents_question() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        *h.node_error.borrow_mut() = Some("the node didn't answer".into());
        h.blocked(PROMPT);
        let asks = |c: &Control, out: &[Wire]| -> Vec<serde_json::Value> {
            let asks = out.iter().filter(|f| f.kind == "ask");
            asks.map(|f| open(c, f)["open"].clone()).collect()
        };
        let out = c.tick(&h);
        assert_eq!(asks(&c, &out), [true]);
        let roster = out.iter().find(|f| f.kind == "agents").expect("a roster");
        let p = open(&c, roster)["projects"][0].clone();
        assert_eq!(p["agents"], serde_json::Value::Null);
        assert_eq!(p["error"], "the node didn't answer");
        // Answered on the Mac: its close still reaches the phone.
        *h.agents.borrow_mut() = serde_json::json!([{"name": "eng1", "state": "busy"}]);
        *h.screen.borrow_mut() = String::new();
        let out = c.tick(&h);
        assert_eq!(asks(&c, &out), [false]);
    }
}
