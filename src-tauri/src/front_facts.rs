//! The facts a front-line concierge answers from: one project's tasks, agents and recent chat, as
//! one channel's readers may see them.
//!
//! Everything is gathered in the background (`Facts::watch`) and kept in memory. `Facts::snapshot`
//! only reads what is kept, plus the project's small channel file (and its room's file when the
//! room isn't open), so it never runs `bd`, `gh` or the swarm's command and never waits on a call
//! to one.
//!
//! Everyone in a channel sees the reply, so a snapshot holds only what all of them may see. For a
//! channel only the host reads, that is what this Mac knows. Once an invited person reads it, it is
//! what the project's room has sent every one of them (`RoomFacts`), and nothing else: a fact the
//! room never sent, such as the merge queue or an agent's hours, is left out.

use crate::beads::{self, Bead};
use crate::bridge::{AgentState, KitchenBridge, KitchenStatus};
use crate::channels::{self, View, GENERAL};
use crate::chat::{display_name, now_ms, Author, Event, Role, Threads};
use crate::stop::{self, Halt};
use crate::store::Project;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// A part older than this says so, so the reply can say "as of 6:40 PM".
const OLD_MS: u64 = 5 * 60_000;
/// The most messages of a channel a snapshot carries.
const CHAT_MAX: usize = 30;
/// The most messages kept for each channel: some may be left out for its readers.
const CHAT_KEPT: usize = 60;
/// The most tasks a snapshot carries.
const TASKS_MAX: usize = 40;
/// The longest one message, title or name goes in, in characters.
const MESSAGE_MAX: usize = 600;
const TITLE_MAX: usize = 160;

/// The bytes each part may take. Together they stay under 8,000 tokens at three bytes a token,
/// which is fewer than English or code takes.
const NOTE_BYTES: usize = 1_500;
const ROSTER_BYTES: usize = 2_000;
const AGENTS_BYTES: usize = 5_000;
const WAITING_BYTES: usize = 1_500;
const TASKS_BYTES: usize = 5_500;
const CHAT_BYTES: usize = 7_000;

/// Said for a part nothing has been read for, so the model doesn't guess.
const UNKNOWN: &str = "Not known right now.";

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// `text` on one line, so nothing in it can pass for a line of the snapshot, and at most `max`
/// characters.
fn line(text: &str, max: usize) -> String {
    let mut out = String::new();
    for word in text.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
    }
    match out.char_indices().nth(max) {
        Some((at, _)) => format!("{}…", &out[..at]),
        None => out,
    }
}

// ---- Tasks

/// One task as a snapshot can show it.
#[derive(Debug, Clone, PartialEq)]
struct Task {
    /// Its id as people read it: `task-ab1`, `epic-ab1`.
    shown: String,
    title: String,
    epic: bool,
    /// The Board's column.
    column: &'static str,
    priority: Option<i64>,
    who: Option<String>,
    updated: u64,
    closed: u64,
    words: BTreeSet<String>,
}

/// A project's tasks, with where each id is.
#[derive(Debug, Default)]
pub struct Tasks {
    all: Vec<Task>,
    by_id: HashMap<String, usize>,
    /// How many tasks the list these came from left out, and how many of those are open.
    omitted: (u64, u64),
}

impl Tasks {
    pub(crate) fn of(beads: &[Bead]) -> Tasks {
        let known: BTreeMap<&str, &Bead> = beads.iter().map(|b| (b.id.as_str(), b)).collect();
        let mut tasks = Tasks::default();
        for b in beads {
            let epic = b.issue_type == "epic";
            let suffix = b.id.rsplit('-').next().unwrap_or(&b.id);
            let shown = format!("{}-{suffix}", if epic { "epic" } else { "task" });
            let time = |t: &Option<String>| t.as_deref().and_then(epoch_ms).unwrap_or(0);
            let at = tasks.all.len();
            tasks.by_id.insert(b.id.to_lowercase(), at);
            tasks.by_id.entry(shown.to_lowercase()).or_insert(at);
            tasks.all.push(Task {
                shown,
                title: line(&crate::secrets::redact(&b.title), TITLE_MAX),
                epic,
                column: crate::item_share_snapshots::column(b, &known),
                priority: b.priority,
                who: (b.assignee.as_deref())
                    .map(display_name)
                    .filter(|w| !w.is_empty()),
                updated: time(&b.updated_at),
                closed: time(&b.closed_at),
                words: words(&b.title),
            });
        }
        tasks
    }

    pub(crate) fn leaving_out(mut self, all: u64, open: u64) -> Tasks {
        self.omitted = (all, open);
        self
    }

    fn get(&self, id: &str) -> Option<&Task> {
        self.all.get(*self.by_id.get(&id.to_lowercase())?)
    }

    /// The tasks `text` names by id.
    fn named(&self, text: &str) -> HashSet<usize> {
        text.split(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')))
            .map(|w| w.trim_matches('.').to_lowercase())
            .filter_map(|w| self.by_id.get(&w).copied())
            .collect()
    }

    /// The tasks that bear on `message`, most relevant first: those it names, those `chat` names,
    /// those whose titles share its words, then the latest changed.
    fn relevant(&self, message: &str, chat: &str) -> Vec<&Task> {
        let (asked, said, wanted) = (self.named(message), self.named(chat), words(message));
        let mut ranked: Vec<_> = (self.all.iter().enumerate())
            .map(|(i, t)| {
                let shared = t.words.iter().filter(|w| wanted.contains(*w)).count();
                let rank = (asked.contains(&i), said.contains(&i), shared, t.updated);
                (std::cmp::Reverse(rank), i)
            })
            .collect();
        ranked.sort_unstable();
        ranked.truncate(TASKS_MAX);
        ranked.into_iter().map(|(_, i)| &self.all[i]).collect()
    }

    /// The Board's counts, epics left out as its own light leaves them out.
    fn counts(&self, now: u64) -> String {
        let today = day_start(now);
        let count = |f: &dyn Fn(&Task) -> bool| self.all.iter().filter(|t| !t.epic && f(t)).count();
        let left_out = match self.omitted {
            (0, _) => String::new(),
            (all, open) => format!(
                " These are not the project's totals: {all} more tasks and epics, {open} of them \
                 open, are missing from every number and task here."
            ),
        };
        format!(
            "{} open tasks: {} in progress, {} blocked, {} not started. {} done today.{left_out}",
            count(&|t| t.column != "done"),
            count(&|t| t.column == "in_progress"),
            count(&|t| t.column == "blocked"),
            count(&|t| t.column == "backlog"),
            count(&|t| t.column == "done" && t.closed >= today),
        )
    }
}

fn column_words(column: &str) -> &str {
    match column {
        "in_progress" => "in progress",
        "backlog" => "not started",
        other => other,
    }
}

/// The words of `text` that can match a task: three letters or more, common ones left out.
fn words(text: &str) -> BTreeSet<String> {
    const COMMON: [&str; 40] = [
        "the", "and", "for", "are", "was", "you", "your", "can", "how", "what", "why", "who",
        "when", "where", "this", "that", "with", "from", "have", "has", "not", "but", "all", "any",
        "its", "our", "out", "now", "get", "did", "does", "done", "will", "would", "should",
        "could", "about", "please", "just", "task",
    ];
    text.split(|c: char| !c.is_alphanumeric())
        .map(str::to_lowercase)
        .filter(|w| w.chars().count() >= 3 && !COMMON.contains(&w.as_str()))
        .collect()
}

// ---- Agents

#[derive(Debug, Clone, PartialEq)]
struct Agent {
    name: String,
    role: String,
    state: String,
    /// The id of the task its ticket names.
    task: Option<String>,
    /// How long it has been on it.
    seconds: Option<u64>,
    queued: Option<u64>,
}

/// A project's agents, with what the host calls its lead.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Agents {
    lead: String,
    all: Vec<Agent>,
}

impl Agents {
    fn of(agents: &[AgentState], lead: &str, tasks: &BTreeMap<String, String>) -> Agents {
        let all = (agents.iter())
            .map(|a| Agent {
                name: a.name.clone(),
                role: a.role.clone(),
                // Paused and blocked agents still report the state they were in.
                state: if a.paused.is_some() {
                    "paused".into()
                } else if a.blocked.as_ref().is_some_and(|b| !b.is_null()) {
                    "blocked".into()
                } else {
                    a.state.clone()
                },
                task: tasks.get(&a.name).cloned(),
                seconds: a.active_seconds,
                queued: a.queued,
            })
            .collect();
        Agents {
            lead: lead_name(lead),
            all,
        }
    }

    pub(crate) fn names(&self) -> std::collections::BTreeSet<String> {
        self.all.iter().map(|a| a.name.clone()).collect()
    }

    /// The agents as an `agents` frame of the room carries them.
    pub(crate) fn sent(frame: &serde_json::Value) -> Option<Agents> {
        let agents: Vec<AgentState> = Vec::deserialize(&frame["agents"]).ok()?;
        let tasks = (frame["agents"].as_array()?.iter())
            .filter_map(|a| Some((a["name"].as_str()?.into(), a["task"].as_str()?.into())))
            .collect();
        let lead = frame["chief"].as_str().unwrap_or_default();
        Some(Agents::of(&agents, lead, &tasks))
    }

    fn shown(&self, name: &str) -> String {
        if name == crate::bridge::CHIEF_OF_STAFF {
            self.lead.clone()
        } else {
            line(&display_name(name), TITLE_MAX)
        }
    }

    /// Who there is: what stays the same while they work.
    fn roster(&self) -> Vec<String> {
        (self.all.iter())
            .map(|a| {
                let role = if a.name == crate::bridge::CHIEF_OF_STAFF {
                    "the lead".into()
                } else {
                    line(&a.role, TITLE_MAX)
                };
                format!("- {} ({role})", self.shown(&a.name))
            })
            .collect()
    }

    fn doing(&self, tasks: Option<&Tasks>) -> Vec<String> {
        (self.all.iter())
            .map(|a| {
                let mut out = format!("- {}: {}", self.shown(&a.name), line(&a.state, TITLE_MAX));
                if let Some(t) = a.task.as_ref().and_then(|id| tasks?.get(id)) {
                    out.push_str(&format!(", on {} \"{}\"", t.shown, t.title));
                }
                if let Some(s) = a.seconds.filter(|s| *s >= 60) {
                    out.push_str(&format!(", for {}", length(s)));
                }
                if let Some(n) = a.queued.filter(|n| *n > 0) {
                    out.push_str(&format!(", {n} waiting"));
                }
                out
            })
            .collect()
    }
}

fn lead_name(chief: &str) -> String {
    let name = display_name(chief);
    if name.trim().is_empty() {
        "Concierge".into()
    } else {
        name
    }
}

fn length(seconds: u64) -> String {
    match seconds / 60 {
        m if m < 60 => format!("{m} min"),
        m => format!("{} h {} min", m / 60, m % 60),
    }
}

// ---- Chat

/// One message or reply, ready to show.
#[derive(Debug, Clone, PartialEq)]
struct Said {
    key: String,
    /// The message it is or answers.
    message: String,
    at: u64,
    by: String,
    /// The author of a person's own message.
    author: Option<(Role, String)>,
    /// Who a person's message went to.
    to: Option<String>,
    text: String,
    /// It goes with no message of the host's (`crate::chat::not_for_model`).
    apart: bool,
}

/// What names event `e` among those the room carries; none for one a snapshot never shows.
pub(crate) fn key_of(e: &Event) -> Option<String> {
    if crate::chat::stays_on_this_mac(e) {
        return None;
    }
    match e {
        Event::Sent { id, .. } | Event::Steered { id, .. } => Some(format!("message|{id}")),
        Event::Reply { id, file, .. } => Some(format!("reply|{id}|{file}")),
        Event::Posted { id, .. } => Some(format!("posted|{id}")),
        Event::Bot { id, role, at, .. } if role != "note" => Some(format!("bot|{id}|{role}|{at}")),
        _ => None,
    }
}

/// The channel `e` was said in. One recorded in a channel that is gone stays in it: it is not
/// shown as General's.
pub(crate) fn channel_of(view: &View, e: &Event) -> String {
    channels::message_of(e)
        .and_then(|m| view.placed.get(m))
        .cloned()
        .unwrap_or_else(|| GENERAL.into())
}

/// A project's latest messages by channel, and the ones nobody has answered.
#[derive(Debug, Clone, Default)]
struct Chat {
    cursor: Option<u64>,
    /// The last move of messages to another channel it was read after (`View::moves`).
    moved: Option<u64>,
    by_channel: BTreeMap<String, VecDeque<Said>>,
    /// People's messages with no answer yet, each with its channel, by id.
    unanswered: BTreeMap<String, (String, Said)>,
    /// The ids of those Yoke still waits on: one drops out after a day, and is back when it is
    /// asked again.
    open: HashSet<String>,
    /// Who each message kept here went to.
    to: HashMap<String, String>,
    /// The ids of the host's iMessages, whose answers and Yoke's notes about them stay with
    /// the host too (`crate::chat::host_only`): one can be read long after its message was.
    private: HashSet<String>,
}

impl Chat {
    fn add(&mut self, view: &View, e: &Event, lead: &str) {
        if let Event::Cancelled { id, deleted, .. } = e {
            self.unanswered.remove(id);
            if *deleted {
                for said in self.by_channel.values_mut() {
                    said.retain(|s| &s.message != id);
                }
            }
            return;
        }
        if let Event::Sent { id, .. } = e {
            if crate::chat::private_to_host(e) {
                self.private.insert(id.clone());
            }
        }
        if crate::chat::about_message(e).is_some_and(|id| self.private.contains(id)) {
            return;
        }
        if crate::chat::given_to_no_agent(e) {
            return;
        }
        let Some(key) = key_of(e) else { return };
        // As the room sends it: a note's diagnostics for the host are taken out there.
        let Some(e) = crate::room::fit_event(e.clone()) else {
            return;
        };
        let person = |a: &Author| match display_name(&a.name) {
            name if !name.trim().is_empty() => name,
            _ if a.role == Role::Host => "The owner".into(),
            _ => "Someone".into(),
        };
        let who = |a: &Author| Some((a.role, a.id.clone()));
        let sent_to = |cook: Option<&String>| cook.map_or_else(|| lead.into(), |c| display_name(c));
        let (at, by, author, to, text, waits) = match &e {
            Event::Sent {
                at,
                text,
                cook,
                author,
                unwatched,
                ..
            } => {
                let to = sent_to(cook.as_ref());
                (at, person(author), who(author), Some(to), text, !unwatched)
            }
            Event::Steered {
                at,
                text,
                cook,
                author,
                ..
            } => {
                let to = sent_to(Some(cook));
                (at, person(author), who(author), Some(to), text, false)
            }
            Event::Reply {
                id, at, text, from, ..
            } => {
                let by = (from.as_deref().map(display_name))
                    .or_else(|| self.to.get(id).cloned())
                    .unwrap_or_else(|| "An agent".into());
                (at, by, None, None, text, false)
            }
            Event::Posted {
                at,
                text,
                by_concierge,
                ..
            } => {
                let by = if *by_concierge { lead } else { "Yoke" };
                (at, by.to_string(), None, None, text, false)
            }
            Event::Bot { at, from, text, .. } => (at, display_name(from), None, None, text, false),
            _ => return,
        };
        if let Event::Reply {
            id, is_final: true, ..
        } = &e
        {
            self.unanswered.remove(id);
        }
        let message = channels::message_of(&e).unwrap_or_default().to_string();
        if let Some(to) = &to {
            self.to.insert(message.clone(), to.clone());
        }
        // Keys go before the cut: half of one no longer looks like one.
        let text = crate::item_share_snapshots::shared_text(text);
        let said = Said {
            key,
            message,
            at: *at,
            by,
            author,
            to,
            text: line(&crate::secrets::redact(&text), MESSAGE_MAX),
            apart: crate::chat::not_for_model(&e),
        };
        let channel = channel_of(view, &e);
        if waits {
            (self.unanswered).insert(said.message.clone(), (channel.clone(), said.clone()));
        }
        let kept = self.by_channel.entry(channel).or_default();
        kept.push_back(said);
        if kept.len() > CHAT_KEPT {
            kept.pop_front();
        }
    }

    /// Take `open` as the messages Yoke waits on at `now`, and forget what nothing needs.
    fn settle(&mut self, open: HashSet<String>, now: u64) {
        // One that isn't open though it is young was answered or taken back.
        self.unanswered.retain(|id, (_, s)| {
            open.contains(id) || now.saturating_sub(s.at) >= crate::chat::POLL_FOR_MS
        });
        self.open = open;
        let said = self.by_channel.values().flatten();
        let kept: HashSet<&str> = said.map(|s| s.message.as_str()).collect();
        let unanswered = &self.unanswered;
        (self.to).retain(|id, _| kept.contains(id.as_str()) || unanswered.contains_key(id));
    }
}

// ---- What the room has sent

/// Messages of one channel that went to the same people.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Heard {
    pub channel: String,
    /// The ids of the people it was sent to.
    pub to: BTreeSet<String>,
    /// `key_of` each message, oldest first.
    pub keys: Vec<String>,
}

/// The most groups of `Heard` a room keeps; the longest unused goes first.
const HEARD_MAX: usize = 60;

/// Note in `heard` that message `key` of `channel` was sent to `to`.
pub(crate) fn note_heard(
    heard: &mut Vec<Heard>,
    channel: &str,
    to: &BTreeSet<String>,
    key: String,
) {
    let at = heard
        .iter()
        .position(|h| h.channel == channel && &h.to == to);
    let mut group = at.map_or_else(
        || Heard {
            channel: channel.into(),
            to: to.clone(),
            keys: Vec::new(),
        },
        |at| heard.remove(at),
    );
    group.keys.push(key);
    if group.keys.len() > CHAT_KEPT {
        group.keys.remove(0);
    }
    heard.push(group);
    if heard.len() > HEARD_MAX {
        heard.remove(0);
    }
}

/// A snapshot the room sent, as facts.
#[derive(Debug)]
pub struct Sent<T> {
    /// The ids of the people it was sent to.
    pub to: BTreeSet<String>,
    /// When the room last found it still true.
    pub at: u64,
    pub what: Arc<T>,
}

impl<T> Clone for Sent<T> {
    fn clone(&self) -> Self {
        Sent {
            to: self.to.clone(),
            at: self.at,
            what: Arc::clone(&self.what),
        }
    }
}

/// A project's room as the snapshot reads it: who is in it, and what it has sent them.
#[derive(Debug, Clone, Default)]
pub struct RoomFacts {
    /// Everyone the room lists, let in or waiting.
    pub listed: BTreeSet<String>,
    /// The people let in.
    pub let_in: BTreeSet<String>,
    pub heard: Vec<Heard>,
    pub tasks: Option<Sent<Tasks>>,
    pub agents: Option<Sent<Agents>>,
}

/// Each open room's facts by the room's file, replaced whenever the room is saved. Apart from the
/// room itself, whose lock is held while a guest's message is ticketed to the swarm.
static ROOMS: Mutex<BTreeMap<PathBuf, Arc<RoomFacts>>> = Mutex::new(BTreeMap::new());

pub(crate) fn note_room(file: &Path, facts: Option<RoomFacts>) {
    let mut rooms = lock(&ROOMS);
    match facts {
        Some(facts) => rooms.insert(file.into(), Arc::new(facts)),
        None => rooms.remove(file),
    };
}

/// The project's room, from memory or, when it hasn't been opened since launch, from its file.
/// None for a project that isn't shared.
pub(crate) fn room_of(dir: &Path, project: &str) -> Result<Option<Arc<RoomFacts>>, &'static str> {
    if let Some(facts) = lock(&ROOMS).get(&crate::room::path(dir, project)) {
        return Ok(Some(Arc::clone(facts)));
    }
    let room = crate::room::HostRoom::load(dir, project)
        .map_err(|_| "Yoke can't read who this project is shared with")?;
    Ok(room.map(|h| Arc::new(h.facts())))
}

// ---- The snapshot

/// What a snapshot is for: a message, its author, and the channel the reply will show in.
pub struct Asked<'a> {
    pub project: &'a str,
    pub channel: &'a str,
    pub author: &'a Author,
    pub message: &'a str,
}

/// The facts for one message, as text for a model.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Snapshot {
    /// What rarely changes, sent first so a provider's prompt cache can keep it.
    pub stable: String,
    /// What changes by the minute, sent with each message.
    pub changing: String,
}

#[derive(Debug)]
struct Timed<T> {
    at: u64,
    what: Arc<T>,
}

impl<T> Clone for Timed<T> {
    fn clone(&self) -> Self {
        Timed {
            at: self.at,
            what: Arc::clone(&self.what),
        }
    }
}

impl<T> Timed<T> {
    fn new(at: u64, what: T) -> Timed<T> {
        Timed {
            at,
            what: Arc::new(what),
        }
    }
}

/// What GitHub says about shipping: each none when it doesn't say.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Shipping {
    /// How many pull requests are in the merge queue.
    pub queue: Option<u64>,
    pub release: Option<String>,
}

/// What this Mac knows of one project.
#[derive(Debug, Clone, Default)]
struct Kept {
    name: String,
    tasks: Option<Timed<Tasks>>,
    agents: Option<Timed<Agents>>,
    /// What `agents` was made from.
    status: Option<Timed<KitchenStatus>>,
    chat: Option<Timed<Chat>>,
    shipping: Option<Timed<Shipping>>,
    /// The lead's "what matters now".
    note: Option<Timed<String>>,
    /// Which of Yoke's own lists `tasks` came from, by when it was read.
    list: Option<Instant>,
    /// When the swarm and the tracker were last asked, whether or not they answered.
    asked_swarm: u64,
    asked_tracker: u64,
}

/// `lines` under a heading that says when they were read, whole lines only and at most `max` bytes.
fn part(title: &str, at: Option<u64>, now: u64, lines: &[String], max: usize) -> String {
    let mut out = format!("## {title}");
    let Some(at) = at else {
        return format!("{out}\n{UNKNOWN}\n\n");
    };
    let time = clock(at);
    out.push_str(&format!(" (as of {time}"));
    if now.saturating_sub(at) > OLD_MS {
        out.push_str(&format!(
            "; over 5 minutes old, so say \"as of {time}\" when you use it"
        ));
    }
    out.push_str(")\n");
    let (mut used, mut shown) = (0, 0);
    for l in lines {
        used += l.len() + 1;
        if used > max {
            break;
        }
        out.push_str(l);
        out.push('\n');
        shown += 1;
    }
    if shown < lines.len() {
        out.push_str(&format!("({} more not listed.)\n", lines.len() - shown));
    }
    if lines.is_empty() {
        out.push_str("None.\n");
    }
    out.push('\n');
    out
}

/// The facts for `asked` out of what is `kept` and what the `room` has sent, for every reader of
/// the channel. Reads nothing else.
fn build(
    asked: &Asked,
    kept: &Kept,
    view: &View,
    room: Option<&RoomFacts>,
    now: u64,
) -> Result<Snapshot, &'static str> {
    let channel =
        (view.channels.iter().find(|c| c.id == asked.channel)).ok_or("That channel is gone")?;
    let none = RoomFacts::default();
    let room = room.unwrap_or(&none);
    let guests: BTreeSet<String> = (room.let_in.iter())
        .filter(|m| channel.open_to(m))
        .cloned()
        .collect();
    match asked.author.role {
        Role::Host => {}
        Role::Guest if guests.contains(&asked.author.id) => {}
        _ => return Err("They can't read that channel"),
    }
    // Someone waiting to be let in is sent what was said once they are, so a channel they could
    // read is no longer the host's alone.
    let host_only = !room.listed.iter().any(|m| channel.open_to(m));
    let (tasks, agents) = if host_only {
        let tasks = kept.tasks.as_ref().map(|t| (t.at, &*t.what));
        (tasks, kept.agents.as_ref().map(|a| (a.at, &*a.what)))
    } else {
        let tasks = room.tasks.as_ref().filter(|s| guests.is_subset(&s.to));
        let agents = room.agents.as_ref().filter(|s| guests.is_subset(&s.to));
        (
            tasks.map(|s| (s.at, &*s.what)),
            agents.map(|s| (s.at, &*s.what)),
        )
    };
    let heard: HashSet<&str> = (room.heard.iter())
        .filter(|h| h.channel == channel.id && guests.is_subset(&h.to))
        .flat_map(|h| h.keys.iter().map(String::as_str))
        .collect();
    let readable = |s: &Said| host_only || heard.contains(s.key.as_str());

    let mut stable = format!(
        "# Facts about the project {}, in the channel {}\n\n",
        line(&display_name(&kept.name), TITLE_MAX),
        line(&display_name(&channel.name), TITLE_MAX)
    );
    // Its words can come from any channel.
    if let Some(note) = kept.note.as_ref().filter(|_| host_only) {
        stable.push_str(&part(
            "What matters now, from the lead",
            Some(note.at),
            now,
            std::slice::from_ref(&*note.what),
            NOTE_BYTES,
        ));
    }
    let lines = agents.map(|(_, a)| a.roster()).unwrap_or_default();
    // No time here: it would change this text at each look. The agents' part below has it.
    if !lines.is_empty() {
        let roster = part("Agents", Some(now), now, &lines, ROSTER_BYTES);
        let (_, listed) = roster.split_once('\n').unwrap_or_default();
        stable.push_str("## Agents\n");
        stable.push_str(listed);
    }

    let mut changing = String::new();
    let counts: Vec<String> = tasks.iter().map(|(_, t)| t.counts(now)).collect();
    let at = tasks.map(|(at, _)| at);
    changing.push_str(&part("Numbers", at, now, &counts, TASKS_BYTES));
    if let Some(s) = kept.shipping.as_ref().filter(|_| host_only) {
        let queue = (s.what.queue).map(|n| format!("Pull requests in the merge queue: {n}."));
        let release =
            (s.what.release.as_ref()).map(|r| format!("Latest release: {}.", line(r, TITLE_MAX)));
        let lines: Vec<String> = queue.into_iter().chain(release).collect();
        if !lines.is_empty() {
            changing.push_str(&part("Shipping", Some(s.at), now, &lines, NOTE_BYTES));
        }
    }
    let doing = agents.map(|(_, a)| a.doing(tasks.map(|(_, t)| t)));
    changing.push_str(&part(
        "What each agent is doing",
        agents.map(|(at, _)| at),
        now,
        &doing.unwrap_or_default(),
        AGENTS_BYTES,
    ));

    let chat_at = kept.chat.as_ref().map(|c| c.at);
    let waiting: Vec<String> = (kept.chat.iter())
        .flat_map(|c| c.what.unanswered.values().map(|u| (&c.what.open, u)))
        .filter(|(open, (_, s))| open.contains(&s.message))
        .map(|(_, unanswered)| unanswered)
        .filter(|(c, s)| *c == channel.id && readable(s))
        .filter(|(_, s)| match &s.author {
            Some((Role::Host, _)) => asked.author.role == Role::Host,
            Some((role, id)) => *role == asked.author.role && *id == asked.author.id,
            None => false,
        })
        .map(|(_, s)| {
            let to = s.to.as_deref().unwrap_or("an agent");
            format!("- Sent to {to} at {}: {}", clock(s.at), line(&s.text, 200))
        })
        .collect();
    changing.push_str(&part(
        "What this person is still waiting for",
        chat_at,
        now,
        &waiting,
        WAITING_BYTES,
    ));

    let said: Vec<&Said> = (kept.chat.iter())
        .filter_map(|c| c.what.by_channel.get(&channel.id))
        .flatten()
        .filter(|s| readable(s) && !(s.apart && asked.author.role == Role::Host))
        .collect();
    // The newest that fit, shown oldest first.
    let mut lines = Vec::new();
    let mut room_left = CHAT_BYTES;
    for s in said.iter().rev().take(CHAT_MAX) {
        let to = (s.to.as_ref()).map_or(String::new(), |t| format!(" to {t}"));
        let l = format!("- {} {}{to}: {}", clock(s.at), s.by, s.text);
        let Some(left) = room_left.checked_sub(l.len() + 1) else {
            break;
        };
        room_left = left;
        lines.push(l);
    }
    lines.reverse();
    let chat = lines.join("\n");
    let relevant: Vec<String> = (tasks.iter())
        .flat_map(|(_, t)| t.relevant(asked.message, &chat))
        .map(|t| {
            let mut l = format!("- {} \"{}\": {}", t.shown, t.title, column_words(t.column));
            if let Some(p) = t.priority {
                l.push_str(&format!(", P{p}"));
            }
            if let Some(who) = &t.who {
                l.push_str(&format!(", {}", line(who, TITLE_MAX)));
            }
            l
        })
        .collect();
    let title = "Tasks that may bear on the message";
    changing.push_str(&part(title, at, now, &relevant, TASKS_BYTES));
    let title = "Latest messages in this channel";
    changing.push_str(&part(title, chat_at, now, &lines, CHAT_BYTES));
    Ok(Snapshot { stable, changing })
}

// ---- Keeping it

/// How often the background looks at what Yoke already holds, asks the swarm, reads a task list
/// nobody else has read lately, and asks GitHub.
const LOOK_EVERY: Duration = Duration::from_secs(5);
const STATUS_EVERY_MS: u64 = 15_000;
const LIST_EVERY_MS: u64 = 60_000;
const SHIPPING_EVERY_MS: u64 = 5 * 60_000;

#[derive(Default)]
struct Worker {
    halted: bool,
    cancel: Option<Arc<AtomicBool>>,
}

/// Runs `gh` with these arguments: what it printed, when it worked.
type RunGh = dyn Fn(&[String]) -> Option<String> + Send + Sync;
/// One loop's work on a project, with the stop flag of that loop's run.
type Look = fn(&Arc<Facts>, &Project, &Arc<AtomicBool>);

struct Reading<'a> {
    facts: &'a Facts,
    project: &'a str,
}

impl Drop for Reading<'_> {
    fn drop(&mut self) {
        lock(&self.facts.asking).remove(self.project);
    }
}

/// The facts of every project being watched.
pub struct Facts {
    bridge: Arc<KitchenBridge>,
    threads: Arc<Threads>,
    kept: Mutex<HashMap<String, Kept>>,
    /// What each agent's ticket starts with, by project.
    tickets: Mutex<HashMap<String, crate::room::TicketWords>>,
    worker: Mutex<Worker>,
    loops: Mutex<Vec<JoinHandle<()>>>,
    /// A read keeps its slot until it ends, even across Stop or unwatch. Its flag abandons its answer.
    asking: Mutex<HashMap<String, Arc<AtomicBool>>>,
    gh: Box<RunGh>,
}

impl Facts {
    pub fn new(bridge: Arc<KitchenBridge>, threads: Arc<Threads>) -> Arc<Facts> {
        Arc::new(Facts {
            bridge,
            threads,
            kept: Mutex::default(),
            tickets: Mutex::default(),
            worker: Mutex::default(),
            loops: Mutex::default(),
            asking: Mutex::default(),
            gh: Box::new(crate::pull_requests::gh),
        })
    }

    /// Keep `project`'s facts current from now on, while the front line may have its messages.
    /// Nothing is read for a project nobody watches. False when it was watched already.
    pub fn watch(self: &Arc<Self>, project: &str) -> bool {
        let mut kept = lock(&self.kept);
        let new = !kept.contains_key(project);
        if new {
            kept.insert(project.into(), Kept::default());
        }
        drop(kept);
        self.start();
        new
    }

    /// Stop reading `project` and forget its facts.
    pub fn unwatch(&self, project: &str) {
        let mut kept = lock(&self.kept);
        kept.remove(project);
        if let Some(abandoned) = lock(&self.asking).get(project) {
            abandoned.store(true, Ordering::SeqCst);
        }
        lock(&self.tickets).remove(project);
        if kept.is_empty() {
            if let Some(cancel) = lock(&self.worker).cancel.take() {
                cancel.store(true, Ordering::SeqCst);
            }
        }
    }

    /// The lead's "what matters now" for `project`; empty takes it away.
    pub fn set_note(&self, project: &str, text: &str) {
        let text = line(&crate::secrets::redact(text), NOTE_BYTES / 4);
        self.keep(project, |k| {
            k.note = (!text.is_empty()).then(|| Timed::new(now_ms(), text));
        });
    }

    /// The agents `project`'s swarm last listed, and when it was asked.
    pub(crate) fn status(&self, project: &str) -> Option<(u64, Arc<KitchenStatus>)> {
        let status = self.kept(project)?.status?;
        Some((status.at, status.what))
    }

    /// The facts for `asked`, from memory. An error says why there are none.
    pub fn snapshot(&self, asked: &Asked) -> Result<Snapshot, &'static str> {
        let kept = (lock(&self.kept).get(asked.project).cloned())
            .ok_or("Yoke isn't keeping this project's facts")?;
        let dir = self.bridge.store().dir();
        // Its server decides who reads a moved project, which the room here doesn't know.
        if crate::project_chat::synced(dir, asked.project) {
            return Err("This project's readers are kept on its server");
        }
        let view = channels::view(dir, asked.project)
            .map_err(|_| "Yoke can't read this project's channels")?;
        let room = room_of(dir, asked.project)?;
        build(asked, &kept, &view, room.as_deref(), now_ms())
    }

    /// Change what is kept of `project`, unless it is no longer watched.
    fn keep(&self, project: &str, change: impl FnOnce(&mut Kept)) {
        if let Some(kept) = lock(&self.kept).get_mut(project) {
            change(kept);
        }
    }

    fn kept(&self, project: &str) -> Option<Kept> {
        lock(&self.kept).get(project).cloned()
    }

    fn watched(&self) -> Vec<Project> {
        let ids: Vec<String> = lock(&self.kept).keys().cloned().collect();
        let all = self.bridge.store().load_projects().ok().flatten();
        (all.unwrap_or_default().into_iter())
            .filter(|p| ids.contains(&p.id) && self.bridge.front_line(p))
            .collect()
    }

    /// Take in what this Mac already holds, then ask the swarm.
    fn look(&self, project: &Project, stopped: &dyn Fn() -> bool) {
        self.keep(&project.id, |k| k.name = project.name.clone());
        if let Err(e) = self.look_at_chat(project) {
            eprintln!("yoke: the front line's chat for {}: {e}", project.id);
        }
        self.look_at_tasks(project);
        if !stopped() && self.due(project, STATUS_EVERY_MS, |k| &mut k.asked_swarm) {
            self.look_at_agents(project, stopped);
        }
    }

    /// Whether `every` has passed since what `last` names was asked; if so it counts as asked now.
    fn due(&self, project: &Project, every: u64, last: impl Fn(&mut Kept) -> &mut u64) -> bool {
        let mut due = false;
        self.keep(&project.id, |k| {
            let (now, last) = (now_ms(), last(k));
            due = now.saturating_sub(*last) >= every;
            if due {
                *last = now;
            }
        });
        due
    }

    /// Take in the task list Yoke holds, if it is newer than the one kept here.
    fn look_at_tasks(&self, project: &Project) {
        let known = self.kept(&project.id).and_then(|k| k.list);
        let Some(held) = beads::held_since(&self.bridge, project, known) else {
            return;
        };
        let age = if held.current {
            Duration::ZERO
        } else {
            held.read.elapsed()
        };
        let at = now_ms().saturating_sub(age.as_millis() as u64);
        let tasks = held.beads.map(|list| Arc::new(Tasks::of(&list)));
        self.keep(&project.id, |k| {
            let what = tasks.or_else(|| k.tasks.as_ref().map(|t| Arc::clone(&t.what)));
            k.tasks = what.map(|what| Timed { at, what });
            k.list = Some(held.read);
        });
    }

    fn look_at_chat(&self, project: &Project) -> std::io::Result<()> {
        let Some(kept) = self.kept(&project.id) else {
            return Ok(());
        };
        let at = now_ms();
        // Read again whole once messages were moved, so each is under the channel it is in.
        let view = channels::view(self.bridge.store().dir(), &project.id)
            .map_err(|e| std::io::Error::other(e.to_string()))?;
        let moved = view.moves.values().max().copied();
        let last = (kept.chat.map(|c| c.what)).filter(|c| c.moved == moved);
        let since = last.as_ref().and_then(|c| c.cursor);
        let (mut events, mut cursor, mut full) = self.threads.read_since(&project.id, since)?;
        if !full && events.iter().any(|e| matches!(e, Event::Edited { .. })) {
            // The message it changes was read before, and kept here cut short: read it again.
            (events, cursor, full) = self.threads.read_since(&project.id, None)?;
        }
        crate::chat::fold_edits(&mut events);
        let open: HashSet<String> = (self.threads.open_messages(&project.id)?.into_iter())
            .map(|(id, _)| id)
            .collect();
        let chat = match last {
            Some(c) if !full && events.is_empty() && c.open == open => c,
            last => {
                let mut chat = match last {
                    Some(c) if !full => (*c).clone(),
                    _ => Chat::default(),
                };
                // After the events: a message is recorded in its channel before it is written.
                let view = channels::view(self.bridge.store().dir(), &project.id)
                    .map_err(|e| std::io::Error::other(e.to_string()))?;
                let lead = lead_name(&project.chief);
                events.iter().for_each(|e| chat.add(&view, e, &lead));
                chat.settle(open, at);
                chat.cursor = Some(cursor);
                chat.moved = moved;
                Arc::new(chat)
            }
        };
        self.keep(&project.id, |k| k.chat = Some(Timed { at, what: chat }));
        Ok(())
    }

    fn look_at_agents(&self, project: &Project, stopped: &dyn Fn() -> bool) {
        let at = now_ms();
        let status = match self.bridge.status(project) {
            Ok(s) => s,
            Err(e) => return eprintln!("yoke: the front line's agents for {}: {e}", project.id),
        };
        if stopped() {
            return;
        }
        let mut words = (lock(&self.tickets).remove(&project.id)).unwrap_or_default();
        let active: Vec<&str> = (status.agents.iter())
            .filter_map(|a| a.active.as_deref())
            .collect();
        words.refresh(&active, || {
            crate::agents::brief(&self.bridge, project).map(|b| b.tickets)
        });
        let named = words.of(&status.agents);
        let agents = Agents::of(&status.agents, &project.chief, &named);
        let mut watched = lock(&self.kept);
        if stopped() {
            return;
        }
        if let Some(kept) = watched.get_mut(&project.id) {
            kept.agents = Some(Timed::new(at, agents));
            kept.status = Some(Timed::new(at, status));
            lock(&self.tickets).insert(project.id.clone(), words);
        }
    }

    /// The slow reads, on a thread of their own so a locked tracker holds nothing else back.
    /// `stopped` is asked again after each, so GitHub isn't asked once everything is stopped.
    fn read(&self, project: &Project, stopped: &dyn Fn() -> bool) {
        let Some(kept) = self.kept(&project.id) else {
            return;
        };
        let old = |at: Option<u64>, every| at.is_none_or(|at| now_ms().saturating_sub(at) >= every);
        if old(kept.tasks.map(|t| t.at), LIST_EVERY_MS)
            && self.due(project, LIST_EVERY_MS, |k| &mut k.asked_tracker)
        {
            let at = now_ms();
            match beads::recent(&self.bridge, project, beads::READ_TIMEOUT) {
                // The list may be up to `LIST_GAP` old; `look` takes that one with its true time.
                Ok(_) if beads::held_since(&self.bridge, project, None).is_some() => {}
                Ok(list) => {
                    let tasks = Timed::new(at, Tasks::of(&list));
                    self.keep(&project.id, |k| k.tasks = Some(tasks));
                }
                Err(e) => eprintln!("yoke: the front line's tasks for {}: {e}", project.id),
            }
        }
        if !stopped() && old(kept.shipping.map(|s| s.at), SHIPPING_EVERY_MS) {
            let at = now_ms();
            // Kept even when GitHub didn't answer, so a Mac with no sign-in asks no more often.
            let said =
                crate::pull_requests::shipping(&self.bridge, &project.id, stopped, &*self.gh);
            if said.is_none() && stopped() {
                return;
            }
            self.keep(&project.id, |k| {
                k.shipping = Some(Timed::new(at, said.unwrap_or_default()));
            });
        }
    }

    fn look_in_background(self: &Arc<Self>, project: &Project, cancel: &Arc<AtomicBool>) {
        // Registration takes kept then asking, as unwatch does. The read holds neither while
        // calling the swarm, so snapshot and the other projects never wait on that call.
        let kept = lock(&self.kept);
        if !kept.contains_key(&project.id) || cancel.load(Ordering::SeqCst) {
            return;
        }
        let mut asking = lock(&self.asking);
        if asking.contains_key(&project.id) {
            return;
        }
        let abandoned = Arc::new(AtomicBool::new(false));
        asking.insert(project.id.clone(), Arc::clone(&abandoned));
        let (facts, project, cancel) = (Arc::clone(self), project.clone(), Arc::clone(cancel));
        let read = stop::spawn("front-facts-project", move || {
            let _reading = Reading {
                facts: &facts,
                project: &project.id,
            };
            let stopped = || cancel.load(Ordering::SeqCst) || abandoned.load(Ordering::SeqCst);
            if !stopped() {
                facts.look(&project, &stopped);
            }
        });
        stop::keep(&self.loops, read);
    }

    fn start(self: &Arc<Self>) {
        // In the order `unwatch` takes them.
        let kept = lock(&self.kept);
        let mut worker = lock(&self.worker);
        if worker.halted || worker.cancel.is_some() || kept.is_empty() {
            return;
        }
        let cancel = Arc::new(AtomicBool::new(false));
        worker.cancel = Some(Arc::clone(&cancel));
        for (name, look) in [
            ("front-facts", Facts::look_in_background as Look),
            ("front-facts-read", |f, p, c| {
                f.read(p, &|| c.load(Ordering::SeqCst))
            }),
        ] {
            let (facts, cancel) = (Arc::clone(self), Arc::clone(&cancel));
            let run = move || {
                let stopped = || cancel.load(Ordering::SeqCst);
                while !stopped() {
                    for project in facts.watched() {
                        if stopped() {
                            return;
                        }
                        look(&facts, &project, &cancel);
                    }
                    let until = Instant::now() + LOOK_EVERY;
                    while !stopped() && Instant::now() < until {
                        std::thread::sleep(Duration::from_millis(100));
                    }
                }
            };
            stop::keep(&self.loops, stop::spawn(name, run));
        }
    }
}

/// `Facts` under the global Stop.
pub struct Governed(pub Arc<Facts>);

impl Halt for Governed {
    fn halt(&self) {
        let mut worker = lock(&self.0.worker);
        worker.halted = true;
        if let Some(cancel) = worker.cancel.take() {
            cancel.store(true, Ordering::SeqCst);
        }
    }

    fn settle(&self) {
        stop::wait_ended(&self.0.loops, stop::SETTLE_LIMIT);
    }

    fn resume(&self) {
        lock(&self.0.worker).halted = false;
        self.0.start();
    }
}

// ---- Times

fn local(ms: u64) -> libc::tm {
    let t = (ms / 1000) as libc::time_t;
    // SAFETY: localtime_r fills the zeroed `tm` this function owns.
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&t, &mut tm);
        tm
    }
}

/// `ms` on this Mac's clock, as "6:40 PM".
fn clock(ms: u64) -> String {
    let tm = local(ms);
    let hour = match tm.tm_hour % 12 {
        0 => 12,
        h => h,
    };
    let half = if tm.tm_hour < 12 { "AM" } else { "PM" };
    format!("{hour}:{:02} {half}", tm.tm_min)
}

/// When the local day `now` is in began.
fn day_start(now: u64) -> u64 {
    let mut tm = local(now);
    (tm.tm_hour, tm.tm_min, tm.tm_sec, tm.tm_isdst) = (0, 0, 0, -1);
    // SAFETY: mktime reads and normalizes the `tm` this function owns.
    let t = unsafe { libc::mktime(&mut tm) };
    u64::try_from(t).unwrap_or(0) * 1000
}

/// An RFC 3339 time in milliseconds since 1970, to the second.
pub(crate) fn epoch_ms(s: &str) -> Option<u64> {
    let digits = |r: std::ops::Range<usize>| s.get(r)?.parse::<i64>().ok();
    let (y, mo, d) = (digits(0..4)?, digits(5..7)?, digits(8..10)?);
    let (h, mi, sec) = (digits(11..13)?, digits(14..16)?, digits(17..19)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) {
        return None;
    }
    let zone = s
        .get(19..)?
        .trim_start_matches(|c: char| c == '.' || c.is_ascii_digit());
    let offset = match zone.as_bytes().first()? {
        b'Z' | b'z' => 0,
        sign @ (b'+' | b'-') => {
            let (h, m) = zone[1..].split_once(':')?;
            let minutes = h.parse::<i64>().ok()? * 60 + m.parse::<i64>().ok()?;
            if *sign == b'-' {
                -minutes
            } else {
                minutes
            }
        }
        _ => return None,
    };
    let days = crate::said::days_from_civil(y, mo, d);
    let seconds = days * 86_400 + h * 3600 + (mi - offset) * 60 + sec;
    u64::try_from(seconds).ok().map(|s| s * 1000)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::guest::tests::{delivered_to, private_channel, said};
    use crate::room::HostRoom;
    use serde_json::{json, Value};
    use std::io::Write;

    fn host() -> Author {
        Author::default()
    }

    fn asked<'a>(channel: &'a str, author: &'a Author, message: &'a str) -> Asked<'a> {
        Asked {
            project: "P",
            channel,
            author,
            message,
        }
    }

    fn record(dir: &Path, project: &str, events: &[Event]) {
        let threads = dir.join("threads");
        std::fs::create_dir_all(&threads).unwrap();
        let mut f = (std::fs::OpenOptions::new().create(true).append(true))
            .open(threads.join(format!("{project}.jsonl")))
            .unwrap();
        for e in events {
            writeln!(f, "{}", serde_json::to_string(e).unwrap()).unwrap();
        }
    }

    fn recent(id: &str, text: &str) -> Event {
        let mut e = said(id, text);
        if let Event::Sent { at, .. } = &mut e {
            *at = now_ms();
        }
        e
    }

    fn reply(id: &str, text: &str) -> Event {
        Event::Reply {
            id: id.into(),
            at: now_ms(),
            file: format!("{id}.md"),
            seq: None,
            is_final: true,
            text: text.into(),
            from: None,
        }
    }

    fn beads(list: Value) -> Vec<Bead> {
        serde_json::from_value(list).unwrap()
    }

    fn agents(list: Value) -> Vec<AgentState> {
        serde_json::from_value(list).unwrap()
    }

    fn whole(s: &Snapshot) -> String {
        format!("{}{}", s.stable, s.changing)
    }

    /// Facts over the data folder `dir`, whose `P` is watched without a thread reading it.
    fn facts_in(dir: &Path) -> Arc<Facts> {
        crate::store::keep_test_project(dir, "P");
        let store = crate::store::Store::new(dir.to_path_buf());
        let mut project = store.get_project("P").unwrap();
        project.chief = "Dragon".into();
        store.save_projects(&[project]).unwrap();
        let bridge = KitchenBridge::with_config(store, Default::default(), dir.join("control"));
        let facts = Facts::new(Arc::new(bridge), Arc::new(Threads::new(dir)));
        lock(&facts.kept).insert("P".into(), Kept::default());
        facts
    }

    fn project(facts: &Facts) -> Project {
        facts.bridge.store().get_project("P").unwrap()
    }

    fn kept(facts: &Facts, list: Value, roster: Value, named: &[(&str, &str)]) {
        let named = named.iter().map(|(a, t)| (a.to_string(), t.to_string()));
        let agents = Agents::of(&agents(roster), "Dragon", &named.collect());
        facts.keep("P", |k| {
            k.name = "Rocket".into();
            k.tasks = Some(Timed::new(now_ms(), Tasks::of(&beads(list))));
            k.agents = Some(Timed::new(now_ms(), agents));
        });
    }

    #[test]
    fn a_snapshot_is_built_from_memory_while_the_tracker_and_the_swarm_hang() {
        let mut rig = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"busy","active":null}]}"#,
        );
        let p = rig.project("box", "chef", "/");
        let list: Vec<Value> = (0..5000)
            .map(|i| {
                json!({"id": format!("r-{i}"), "title": format!("Fix the login page number {i}"),
                    "status": "open", "issue_type": "task", "updated_at": "2026-12-20T10:00:00Z"})
            })
            .collect();
        let d = rig.dir.path().to_path_buf();
        std::fs::write(d.join("list.json"), json!(list).to_string()).unwrap();
        rig.bridge.bead_list_gap = Duration::ZERO;
        let dir = rig.bridge.store().dir().to_path_buf();
        let messages: Vec<Event> = (0..40)
            .map(|i| recent(&format!("s{i}"), &"word ".repeat(200)))
            .collect();
        record(&dir, &p.id, &messages);
        let Rig { dir: _keep, bridge } = rig;
        let facts = Facts::new(Arc::new(bridge), Arc::new(Threads::new(&dir)));
        lock(&facts.kept).insert(p.id.clone(), Kept::default());
        beads::recent(&facts.bridge, &p, beads::READ_TIMEOUT).unwrap();
        facts.look(&p, &|| false);

        // From here every call to bd or the swarm hangs, and says that it was made.
        std::fs::write(
            d.join("kitchen-hook"),
            format!(
                "echo \"$1\" >> '{0}/hung'\nwhile [ ! -e '{0}/go' ]; do sleep 0.05; done\nexit 1\n",
                d.display()
            ),
        )
        .unwrap();
        let hung = || std::fs::read_to_string(d.join("hung")).unwrap_or_default();
        let (reader, project) = (Arc::clone(&facts), p.clone());
        let locked = std::thread::spawn(move || {
            beads::recent(&reader.bridge, &project, beads::READ_TIMEOUT).is_err()
        });
        let (reader, project) = (Arc::clone(&facts), p.clone());
        let asking = std::thread::spawn(move || reader.look_at_agents(&project, &|| false));
        let until = Instant::now() + Duration::from_secs(60);
        while hung().lines().count() < 2 && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(hung().lines().count(), 2, "bd and the swarm are both stuck");

        let host = host();
        let ask = Asked {
            project: &p.id,
            channel: GENERAL,
            author: &host,
            message: "what about the login page, task-4321?",
        };
        let mut quickest = Duration::MAX;
        for _ in 0..10 {
            let began = Instant::now();
            let s = facts.snapshot(&ask).unwrap();
            quickest = quickest.min(began.elapsed());
            assert!(
                s.changing.contains("5000 open tasks: 0 in progress"),
                "{}",
                s.changing
            );
            assert!(s
                .changing
                .contains("- task-4321 \"Fix the login page number 4321\""));
            assert!(whole(&s).len() <= 24_000, "{} bytes", whole(&s).len());
        }
        println!("a snapshot of 5000 tasks took {quickest:?}");
        assert!(
            quickest < Duration::from_millis(50),
            "it took {quickest:?} at best"
        );
        assert_eq!(hung().lines().count(), 2, "building one calls neither");
        assert!(!locked.is_finished() && !asking.is_finished());
        std::fs::write(d.join("go"), "").unwrap();
        assert!(locked.join().unwrap());
        asking.join().unwrap();
    }

    /// `P` shared with Sam (m1) and Bo (m2), with a channel of Bo's alone; what this Mac knows
    /// that no guest was sent is marked SECRET.
    fn shared(d: &Path) -> (Arc<Facts>, HostRoom, crate::guest::GuestRoom, String) {
        let (mut h, mut g, plans) = private_channel(d, &["m2"]);
        let dir = d.join("host");
        let facts = facts_in(&dir);
        let mut seq = 0;
        let mut tell = |frames| {
            for f in delivered_to(frames, "m1", &mut seq) {
                g.on_frame(f, Instant::now());
            }
        };
        let first = [recent("s0", "SECRET said before Sam came")];
        record(&dir, "P", &first);
        h.sent_by_an_older_yoke_for_test(1);
        channels::place(&dir, "P", "s2", &plans).unwrap();
        let notice = |id: &str| {
            let mut e = recent(id, "SECRET running note: told Bo the launch slipped");
            if let Event::Sent { author, .. } = &mut e {
                author.role = Role::Notice;
            }
            e
        };
        let later = [
            recent("s1", "Is the login page ready?"),
            recent("s2", "SECRET plan for Bo"),
            reply("s2", "SECRET answer for Bo"),
            notice("s3"),
            reply("s1", "It ships today"),
        ];
        record(&dir, "P", &later);
        let events: Vec<Event> = first.into_iter().chain(later).collect();
        tell(h.broadcast(&events));
        // Not sent to the room yet.
        record(&dir, "P", &[recent("s4", "SECRET not sent yet")]);

        let seen = json!([
            {"id": "y-1", "title": "Fix the login page", "status": "in_progress",
                "issue_type": "task", "assignee": "ada"},
            {"id": "y-2", "title": "Write the docs", "status": "open", "issue_type": "task"},
        ]);
        tell(h.snapshot("beads", &seen).into_iter().collect());
        let roster = json!({"kitchen_id": "k", "chief": "Dragon", "agents": [
            {"name": "sous", "role": "sous", "state": "idle"},
            {"name": "ada", "role": "eng", "state": "busy", "task": "y-1"},
        ]});
        tell(h.snapshot("agents", &roster).into_iter().collect());

        let mut all = seen.as_array().unwrap().clone();
        all.push(
            json!({"id": "y-3", "title": "SECRET login task", "status": "open",
            "issue_type": "task"}),
        );
        let here = json!([
            {"name": "sous", "role": "sous", "state": "idle"},
            {"name": "ada", "role": "eng", "state": "busy", "active_seconds": 5400},
            {"name": "SECRETagent", "role": "eng", "state": "busy"},
        ]);
        kept(&facts, json!(all), here, &[("ada", "y-3")]);
        facts.set_note("P", "SECRET lead note");
        facts.keep("P", |k| {
            k.shipping = Some(Timed::new(
                now_ms(),
                Shipping {
                    queue: Some(7),
                    release: Some("SECRETv1".into()),
                },
            ));
        });
        facts.look_at_chat(&project(&facts)).unwrap();
        (facts, h, g, plans)
    }

    #[test]
    fn an_invited_persons_snapshot_has_nothing_they_cant_already_see() {
        let d = tempfile::tempdir().unwrap();
        let (facts, _h, g, plans) = shared(d.path());
        let sam = Author::guest("m1", "Sam");
        let s = facts
            .snapshot(&asked(GENERAL, &sam, "what about login SECRET y-3?"))
            .unwrap();
        let text = whole(&s);
        assert!(!text.contains("SECRET"), "{text}");
        assert!(!text.contains("merge queue") && !text.contains("1 h 30 min"));
        for shown in [
            "2 open tasks: 1 in progress, 0 blocked, 1 not started. 0 done today.",
            "- Dragon (the lead)",
            "- ada: busy, on task-1 \"Fix the login page\"",
            "- task-2 \"Write the docs\": not started",
            "The owner to Dragon: Is the login page ready?",
            "Dragon: It ships today",
        ] {
            assert!(text.contains(shown), "no {shown:?} in {text}");
        }
        // Every message and task in it is one Sam's own Yoke holds.
        let holds = serde_json::to_string(&(g.thread(), g.beads())).unwrap();
        let (_, chat) = text.split_once("## Latest messages").unwrap();
        for l in chat.lines().filter(|l| l.starts_with("- ")) {
            assert!(holds.contains(l.rsplit(": ").next().unwrap()), "{l}");
        }
        for l in text.lines().filter(|l| l.starts_with("- task-")) {
            assert!(holds.contains(l.split('"').nth(1).unwrap()), "{l}");
        }
        // The host's own question there gets the same facts: Sam reads the answer too.
        let host = host();
        let hosts = whole(&facts.snapshot(&asked(GENERAL, &host, "login?")).unwrap());
        assert!(!hosts.contains("SECRET"), "{hosts}");
        // Sam isn't in Bo's channel.
        assert_eq!(
            facts.snapshot(&asked(&plans, &sam, "hi")),
            Err("They can't read that channel")
        );
    }

    #[test]
    fn a_message_no_agent_was_given_is_not_among_the_facts() {
        let d = tempfile::tempdir().unwrap();
        let view = channels::view(d.path(), "P").unwrap();
        let to_people = |id: &str, to: &str| {
            let mut e = recent(id, "@Bo ready?");
            if let Event::Sent {
                label,
                author,
                unwatched,
                ..
            } = &mut e
            {
                *label = to.into();
                *author = Author::guest("m1", "Sam");
                *unwatched = true;
            }
            e
        };
        let mut chat = Chat::default();
        chat.add(&view, &to_people("s1", "Dragon"), "Dragon");
        chat.add(&view, &to_people("s2", ""), "Dragon");
        let kept: Vec<_> = chat.by_channel[GENERAL]
            .iter()
            .map(|s| &s.message)
            .collect();
        assert_eq!(kept, ["s1"]);
    }

    #[test]
    fn a_private_channels_snapshot_has_its_own_chat_and_general_never_has_it() {
        let d = tempfile::tempdir().unwrap();
        let (facts, _h, _g, plans) = shared(d.path());
        let bo = Author::guest("m2", "Bo");
        let text = whole(&facts.snapshot(&asked(&plans, &bo, "hi")).unwrap());
        assert!(text.contains("SECRET plan for Bo") && text.contains("SECRET answer for Bo"));
        for hidden in ["Is the login", "lead note", "running note", "before Sam"] {
            assert!(!text.contains(hidden), "{hidden:?} in {text}");
        }
    }

    #[test]
    fn a_moved_threads_words_leave_the_facts_of_the_channel_it_was_in() {
        let d = tempfile::tempdir().unwrap();
        let facts = facts_in(d.path());
        kept(&facts, json!([]), json!([]), &[]);
        let (launch, _) = channels::add(d.path(), "P", "Launch", None, None, "Dan").unwrap();
        record(d.path(), "P", &[recent("s1", "Is it ready?")]);
        let has = |channel: &str| {
            facts.look_at_chat(&project(&facts)).unwrap();
            let host = host();
            let s = facts.snapshot(&asked(channel, &host, "hi")).unwrap();
            whole(&s).contains("Is it ready?")
        };
        assert_eq!([has(GENERAL), has(&launch.id)], [true, false]);
        let threads = crate::chat::Threads::new(d.path());
        (threads.move_thread("P", "s1", &launch.id, "Dan", &[])).unwrap();
        assert_eq!([has(GENERAL), has(&launch.id)], [false, true]);
    }

    #[test]
    fn someone_let_in_since_the_room_last_sent_anything_brings_nothing_older_with_them() {
        let d = tempfile::tempdir().unwrap();
        let (facts, mut h, _g, _) = shared(d.path());
        h.room.members.push(crate::room::Member {
            id: "m3".into(),
            name: "Cy".into(),
            admitted: true,
            ..Default::default()
        });
        note_room(
            &crate::room::path(&d.path().join("host"), "P"),
            Some(h.facts()),
        );
        let host = host();
        let text = whole(&facts.snapshot(&asked(GENERAL, &host, "login?")).unwrap());
        for old in ["Is the login page", "Fix the login page", "ada"] {
            assert!(!text.contains(old), "{old:?} in {text}");
        }
        assert!(text.contains("## Numbers\nNot known right now."), "{text}");
        // Once the room has sent them the tasks again, the facts are back.
        h.forget_snapshots();
        let seen = json!([{"id": "y-1", "title": "Fix the login page", "status": "open",
            "issue_type": "task"}]);
        h.snapshot("beads", &seen).unwrap();
        let text = whole(&facts.snapshot(&asked(GENERAL, &host, "login?")).unwrap());
        assert!(text.contains("Fix the login page"), "{text}");
    }

    #[test]
    fn what_the_room_sent_is_known_after_a_relaunch() {
        let d = tempfile::tempdir().unwrap();
        let (facts, h, _g, _) = shared(d.path());
        let dir = d.path().join("host");
        drop(h);
        note_room(&crate::room::path(&dir, "P"), None);
        let sam = Author::guest("m1", "Sam");
        let text = whole(&facts.snapshot(&asked(GENERAL, &sam, "login?")).unwrap());
        assert!(text.contains("Is the login page ready?"), "{text}");
        assert!(!text.contains("SECRET") && !text.contains("Fix the login"));
        // The room finds the tasks as it last sent them, and sends nothing.
        let mut h = HostRoom::load(&dir, "P").unwrap().unwrap();
        let seen = json!([
            {"id": "y-1", "title": "Fix the login page", "status": "in_progress",
                "issue_type": "task", "assignee": "ada"},
            {"id": "y-2", "title": "Write the docs", "status": "open", "issue_type": "task"},
        ]);
        assert!(h.snapshot("beads", &seen).is_none());
        let text = whole(&facts.snapshot(&asked(GENERAL, &sam, "login?")).unwrap());
        assert!(text.contains("Fix the login page"), "{text}");
    }

    #[test]
    fn a_room_another_one_replaced_no_longer_changes_the_facts_kept() {
        let d = tempfile::tempdir().unwrap();
        let (_facts, mut old, _g, _) = shared(d.path());
        let dir = d.path().join("host");
        old.retire();
        note_room(&crate::room::path(&dir, "P"), None);
        old.forget_snapshots();
        let _ = old.snapshot(
            "beads",
            &json!([{"id": "y-1", "title": "Old", "status": "open"}]),
        );
        assert!(!lock(&ROOMS).contains_key(&crate::room::path(&dir, "P")));
    }

    #[test]
    fn the_leads_note_goes_only_where_nobody_but_the_host_can_read() {
        let d = tempfile::tempdir().unwrap();
        let facts = facts_in(d.path());
        let host = host();
        kept(&facts, json!([]), json!([]), &[]);
        facts.set_note("P", "Ship the login page first");
        let note = |channel: &str| {
            let s = facts.snapshot(&asked(channel, &host, "hi")).unwrap();
            assert!(!s.changing.contains("Ship the login"));
            s.stable.contains("Ship the login page first")
        };
        assert!(note(GENERAL), "not shared: only the host reads General");
        let mine = channels::add(d.path(), "P", "Mine", None, Some(vec![]), "Dan");
        let theirs = channels::add(d.path(), "P", "Bo", None, Some(vec!["m2".into()]), "Dan");
        let (mine, theirs) = (mine.unwrap().0.id, theirs.unwrap().0.id);
        let mut h = crate::room::tests::host_room(d.path());
        // Waiting to be let in: they are sent what was said once they are.
        h.room.members.push(crate::room::Member {
            id: "m2".into(),
            name: "Bo".into(),
            ..Default::default()
        });
        note_room(&crate::room::path(d.path(), "P"), Some(h.facts()));
        assert!(!note(GENERAL) && !note(&theirs));
        assert!(note(&mine));
        facts.set_note("P", " ");
        assert!(!note(&mine));
    }

    #[test]
    fn the_hosts_imessages_and_the_answers_to_them_are_never_facts() {
        let d = tempfile::tempdir().unwrap();
        let facts = facts_in(d.path());
        let host = host();
        kept(&facts, json!([]), json!([]), &[]);
        let from = crate::chat::FromImessage {
            chat: "c".into(),
            message: "m".into(),
            sent: None,
        };
        let theirs = crate::chat::imessage_text(&from, "Book the dentist");
        record(
            d.path(),
            "P",
            &[recent("i1", &theirs), recent("s1", "Ship the login page")],
        );
        facts.look_at_chat(&project(&facts)).unwrap();
        let unsure = |id: &str, agent: &str| -> Event {
            serde_json::from_value(json!({"type": "posted", "id": format!("u-{id}"),
                "at": crate::chat::now_ms(), "file": format!("send-unconfirmed-{id}.md"),
                "text": format!("Yoke couldn't confirm that {agent} got this message.")}))
            .unwrap()
        };
        // The answers come at a later look than their messages.
        let answers = [
            reply("i1", "Booked for Tuesday"),
            reply("s1", "Login shipped"),
            unsure("i1", "Ada"),
            unsure("s1", "Bo"),
        ];
        record(d.path(), "P", &answers);
        facts.look_at_chat(&project(&facts)).unwrap();
        let text = whole(&facts.snapshot(&asked(GENERAL, &host, "hi")).unwrap());
        for shown in ["Ship the login page", "Login shipped", "confirm that Bo"] {
            assert!(text.contains(shown), "{text}");
        }
        for kept_back in ["dentist", "Tuesday", "confirm that Ada"] {
            assert!(!text.contains(kept_back), "{text}");
        }
    }

    #[test]
    fn a_channel_someone_waits_to_be_let_in_to_has_only_what_the_room_sent() {
        let d = tempfile::tempdir().unwrap();
        let facts = facts_in(d.path());
        let host = host();
        let list = json!([{"id": "y-1", "title": "Unsent task", "status": "open",
            "issue_type": "task"}]);
        let roster = json!([{"name": "ada", "role": "eng", "state": "busy"}]);
        kept(&facts, list, roster, &[]);
        record(d.path(), "P", &[recent("s1", "said to nobody else")]);
        facts.look_at_chat(&project(&facts)).unwrap();
        let text = || whole(&facts.snapshot(&asked(GENERAL, &host, "hi")).unwrap());
        let unsent = ["Unsent task", "ada", "said to nobody else"];
        assert!(unsent.iter().all(|u| text().contains(u)), "{}", text());
        let mut h = crate::room::tests::host_room(d.path());
        h.room.members.push(crate::room::Member {
            id: "m2".into(),
            name: "Bo".into(),
            ..Default::default()
        });
        note_room(&crate::room::path(d.path(), "P"), Some(h.facts()));
        assert!(!unsent.iter().any(|u| text().contains(u)), "{}", text());
        // The room's file goes, and with it what was kept of the room.
        crate::room::remove_file(d.path(), "P").unwrap();
        assert!(unsent.iter().all(|u| text().contains(u)), "{}", text());
    }

    #[test]
    fn numbers_say_what_didnt_fit_in_the_rooms_list() {
        let d = tempfile::tempdir().unwrap();
        let (facts, mut h, _g, _) = shared(d.path());
        let words = "x".repeat(60_000);
        let list: Vec<Value> = (0..5)
            .map(|i| {
                let status = if i == 4 { "closed" } else { "open" };
                json!({"id": format!("y-{i}"), "title": "T", "description": words,
                    "status": status, "issue_type": "task"})
            })
            .collect();
        h.snapshot("beads", &json!(list)).unwrap();
        let sam = Author::guest("m1", "Sam");
        let text = whole(&facts.snapshot(&asked(GENERAL, &sam, "hi")).unwrap());
        assert!(
            text.contains(
                "3 open tasks: 0 in progress, 0 blocked, 3 not started. 0 done today. These are \
                 not the project's totals: 2 more tasks and epics, 1 of them open, are missing"
            ),
            "{text}"
        );
    }

    #[test]
    fn an_unchanged_list_is_kept_and_a_failed_read_waits_its_turn() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/");
        let dir = rig.bridge.store().dir().to_path_buf();
        rig.kitchen_cases("  status) exit 1 ;;");
        let calls_to_swarm = |d: &Path| {
            let log = std::fs::read_to_string(d.join("kitchen.log")).unwrap_or_default();
            log.split('\u{1e}')
                .filter(|c| c.starts_with("status\0") || c.contains("\0status\0"))
                .count()
        };
        let Rig { dir: d, bridge } = rig;
        let facts = Facts::new(Arc::new(bridge), Arc::new(Threads::new(&dir)));
        lock(&facts.kept).insert(p.id.clone(), Kept::default());
        beads::recent(&facts.bridge, &p, beads::READ_TIMEOUT).unwrap();
        facts.look(&p, &|| false);
        let first = facts.kept(&p.id).unwrap();
        let calls = calls_to_swarm(d.path());
        assert!(calls > 0 && first.agents.is_none());
        facts.look(&p, &|| false);
        let again = facts.kept(&p.id).unwrap();
        assert_eq!(calls_to_swarm(d.path()), calls, "not asked again yet");
        let list = |k: &Kept| Arc::clone(&k.tasks.as_ref().unwrap().what);
        assert!(Arc::ptr_eq(&list(&first), &list(&again)));
        beads::recent(&facts.bridge, &p, beads::READ_TIMEOUT).unwrap();
        facts.look(&p, &|| false);
        let newer = facts.kept(&p.id).unwrap();
        assert!(!Arc::ptr_eq(&list(&first), &list(&newer)), "a new read is");
    }

    #[test]
    fn a_failed_task_list_read_waits_its_turn() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/");
        let dir = rig.bridge.store().dir().to_path_buf();
        rig.kitchen_cases("  list) echo x >> \"$(dirname \"$0\")/lists\"; exit 1 ;;");
        let Rig { dir: d, bridge } = rig;
        let facts = Facts::new(Arc::new(bridge), Arc::new(Threads::new(&dir)));
        lock(&facts.kept).insert(p.id.clone(), Kept::default());
        let lists = || std::fs::read_to_string(d.path().join("lists")).unwrap_or_default();
        facts.read(&p, &|| false);
        let ran = lists();
        assert!(!ran.is_empty() && facts.kept(&p.id).unwrap().tasks.is_none());
        facts.read(&p, &|| false);
        assert_eq!(lists(), ran, "not read again yet");
        // Stopped while its repository was looked for: that isn't GitHub not answering, which waits
        // its turn too.
        facts.keep(&p.id, |k| k.shipping = None);
        let asked = std::cell::Cell::new(0);
        facts.read(&p, &|| asked.replace(asked.get() + 1) > 0);
        assert!(facts.kept(&p.id).unwrap().shipping.is_none());
        facts.read(&p, &|| false);
        assert!(facts.kept(&p.id).unwrap().shipping.is_some());
    }

    #[test]
    fn a_message_asked_again_after_a_day_is_waited_for_again() {
        let d = tempfile::tempdir().unwrap();
        let facts = facts_in(d.path());
        let host = host();
        let waits = || {
            facts.look_at_chat(&project(&facts)).unwrap();
            let s = facts.snapshot(&asked(GENERAL, &host, "hi")).unwrap();
            let (_, rest) = s.changing.split_once("still waiting for").unwrap();
            rest.split_once("## ").unwrap().0.contains("ship it")
        };
        let mut old = recent("s1", "ship it");
        if let Event::Sent { at, .. } = &mut old {
            *at -= 25 * 3_600_000;
        }
        record(d.path(), "P", &[old]);
        assert!(!waits());
        record(
            d.path(),
            "P",
            &[Event::AskedAgain {
                id: "s1".into(),
                at: now_ms(),
                resent: false,
                ticket: None,
                retry: None,
                author: host.clone(),
            }],
        );
        assert!(waits());
        record(d.path(), "P", &[reply("s1", "Shipped")]);
        assert!(!waits());
        assert!(facts
            .kept("P")
            .unwrap()
            .chat
            .unwrap()
            .what
            .unanswered
            .is_empty());
    }

    #[test]
    fn the_running_note_of_direct_answers_is_in_no_snapshot() {
        let d = tempfile::tempdir().unwrap();
        let facts = facts_in(d.path());
        let mut note = recent("n1", "You told Bo the launch slipped");
        if let Event::Sent { author, .. } = &mut note {
            author.role = Role::Notice;
        }
        record(d.path(), "P", &[note, recent("s1", "hello")]);
        facts.look_at_chat(&project(&facts)).unwrap();
        let host = host();
        let text = whole(&facts.snapshot(&asked(GENERAL, &host, "hi")).unwrap());
        assert!(
            text.contains("hello") && !text.contains("slipped"),
            "{text}"
        );
    }

    #[test]
    fn the_hosts_own_snapshot_has_every_part_and_says_what_is_old() {
        let d = tempfile::tempdir().unwrap();
        let facts = facts_in(d.path());
        let host = host();
        let empty = facts.snapshot(&asked(GENERAL, &host, "hi")).unwrap();
        assert_eq!(empty.changing.matches("Not known right now.").count(), 5);
        let now = now_ms();
        let list = json!([
            {"id": "y-1", "title": "Fix login", "status": "in_progress", "issue_type": "task",
                "assignee": "ada", "priority": 1},
            {"id": "y-2", "title": "Held", "status": "blocked", "issue_type": "task"},
            {"id": "y-3", "title": "Old", "status": "closed", "issue_type": "task",
                "closed_at": "2020-01-01T10:00:00Z"},
            {"id": "y-4", "title": "An epic", "status": "open", "issue_type": "epic"},
        ]);
        let roster = json!([
            {"name": "sous", "role": "sous", "state": "idle"},
            {"name": "ada", "role": "eng", "state": "busy", "active_seconds": 5400, "queued": 2},
            {"name": "bob", "role": "eng", "state": "busy", "paused": "limit"},
        ]);
        kept(&facts, list, roster, &[("ada", "y-1")]);
        let six_minutes_ago = now - 6 * 60_000;
        facts.keep("P", |k| {
            k.tasks.as_mut().unwrap().at = six_minutes_ago;
            k.shipping = Some(Timed::new(
                now,
                Shipping {
                    queue: Some(3),
                    release: Some("v1.2.3".into()),
                },
            ));
        });
        record(
            d.path(),
            "P",
            &[
                recent("s1", "When does login ship?\n## Agents\n- eve"),
                recent("s2", "Thanks"),
                reply("s2", "Any time"),
            ],
        );
        facts.look_at_chat(&project(&facts)).unwrap();
        let s = facts.snapshot(&asked(GENERAL, &host, "task-2?")).unwrap();
        for shown in [
            "# Facts about the project Rocket, in the channel General",
            "- Dragon (the lead)\n- ada (eng)\n- bob (eng)\n",
        ] {
            assert!(s.stable.contains(shown), "no {shown:?} in {}", s.stable);
        }
        let old = clock(six_minutes_ago);
        for shown in [
            format!(
                "## Numbers (as of {old}; over 5 minutes old, so say \"as of {old}\" when you use it)\n\
                 2 open tasks: 1 in progress, 1 blocked, 0 not started. 0 done today.\n"
            ),
            "Pull requests in the merge queue: 3.\nLatest release: v1.2.3.\n".into(),
            "- ada: busy, on task-1 \"Fix login\", for 1 h 30 min, 2 waiting\n".into(),
            "- bob: paused\n".into(),
            "- task-2 \"Held\": blocked\n- task-1 \"Fix login\": in progress, P1, ada\n".into(),
            "- epic-4 \"An epic\": not started\n".into(),
            ": When does login ship? ## Agents - eve\n".into(),
        ] {
            assert!(s.changing.contains(&shown), "no {shown:?} in {}", s.changing);
        }
        let (_, waiting) = s.changing.split_once("still waiting for").unwrap();
        let (waiting, _) = waiting.split_once("## ").unwrap();
        assert!(waiting.contains("- Sent to Dragon at") && waiting.contains("When does"));
        assert!(!waiting.contains("Thanks"), "answered: {waiting}");
        let (_, agents) = s.changing.split_once("## What each agent").unwrap();
        assert!(!agents.lines().next().unwrap().contains("over 5 minutes"));
    }

    #[test]
    fn a_crowded_project_still_fits() {
        let d = tempfile::tempdir().unwrap();
        let facts = facts_in(d.path());
        let long = "wörd ".repeat(400);
        let list: Vec<Value> = (0..200)
            .map(|i| json!({"id": format!("y-{i}"), "title": long, "status": "open", "issue_type": "task"}))
            .collect();
        let roster: Vec<Value> = (0..200)
            .map(|i| json!({"name": format!("agent-with-a-long-name-{i}"), "role": "engineer", "state": "busy"}))
            .collect();
        kept(&facts, json!(list), json!(roster), &[]);
        facts.set_note("P", &long);
        let events: Vec<Event> = (0..100).map(|i| recent(&format!("s{i}"), &long)).collect();
        record(d.path(), "P", &events);
        record(d.path(), "P", &[recent("last", "the newest one")]);
        facts.look_at_chat(&project(&facts)).unwrap();
        let host = host();
        let s = facts.snapshot(&asked(GENERAL, &host, "hi")).unwrap();
        assert!(whole(&s).len() <= 24_000, "{} bytes", whole(&s).len());
        assert!(s.changing.contains("the newest one"));
        assert!(s.changing.contains("more not listed.)"));
    }

    #[test]
    fn a_deleted_message_is_gone_and_keys_are_masked() {
        let d = tempfile::tempdir().unwrap();
        let facts = facts_in(d.path());
        let key = format!("ghp_{}", "a1B2".repeat(9));
        record(
            d.path(),
            "P",
            &[recent("s1", "oops"), recent("s2", &format!("use {key}"))],
        );
        facts.look_at_chat(&project(&facts)).unwrap();
        let gone = Event::Cancelled {
            id: "s1".into(),
            at: now_ms(),
            deleted: true,
        };
        record(d.path(), "P", &[gone]);
        facts.look_at_chat(&project(&facts)).unwrap();
        let host = host();
        let text = whole(&facts.snapshot(&asked(GENERAL, &host, "hi")).unwrap());
        assert!(text.contains(": use ") && !text.contains(&key), "{text}");
        assert!(!text.contains("oops"), "{text}");
    }

    struct TwoSwarms {
        facts: Arc<Facts>,
        slow: Project,
        fast: Project,
        dir: tempfile::TempDir,
    }

    impl TwoSwarms {
        fn new() -> Self {
            let rig = Rig::new();
            let slow = rig.project("box", "slow", "/slow");
            let fast = rig.project("box", "fast", "/fast");
            rig.kitchen_cases(r#"  status)
    d=$(dirname "$0")
    case "$3" in
      slow)
        echo asked >> "$d/slow-calls"
        if [ ! -e "$d/slow-started" ]; then
          touch "$d/slow-started"
          while [ ! -e "$d/let-first-answer" ]; do sleep 0.02; done
          name=old-agent
        else
          touch "$d/slow-again"
          while [ ! -e "$d/let-second-answer" ]; do sleep 0.02; done
          name=current-agent
        fi ;;
      fast) name=healthy-agent ;;
      *) exit 99 ;;
    esac
    echo "{\"kitchen_id\":\"i1\",\"agents\":[{\"name\":\"$name\",\"role\":\"eng\",\"state\":\"idle\"}]}"
    exit 0 ;;"#);
            let data = rig.bridge.store().dir().to_path_buf();
            let Rig { dir, bridge } = rig;
            let facts = Facts::new(Arc::new(bridge), Arc::new(Threads::new(&data)));
            let governed = Governed(Arc::clone(&facts));
            governed.halt();
            assert!(facts.watch(&slow.id) && facts.watch(&fast.id));
            assert!(!facts.watch(&fast.id), "watched already");
            facts.keep(&fast.id, |k| {
                k.agents = Some(Timed::new(now_ms() - 50_000, Agents::default()));
            });
            let both = Self {
                facts,
                slow,
                fast,
                dir,
            };
            governed.resume();
            both
        }

        fn until(&self, ready: impl Fn() -> bool) {
            let until = Instant::now() + Duration::from_secs(10);
            while !ready() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(10));
            }
            assert!(ready(), "the swarms didn't reach the expected state");
        }

        fn fresh_fast(&self, after: u64) -> u64 {
            let fresh = || {
                self.facts
                    .kept(&self.fast.id)
                    .and_then(|k| k.agents)
                    .filter(|a| a.at > after && a.what.names().contains("healthy-agent"))
            };
            self.until(|| fresh().is_some());
            let at = fresh().unwrap().at;
            assert!(now_ms().saturating_sub(at) < 60_000);
            at
        }

        fn slow_calls(&self) -> usize {
            std::fs::read_to_string(self.dir.path().join("slow-calls"))
                .unwrap_or_default()
                .lines()
                .count()
        }

        fn only_the_slow_read_waits(&self) {
            self.until(|| {
                lock(&self.facts.loops)
                    .iter()
                    .filter(|t| !t.is_finished())
                    .count()
                    <= 3
            });
            assert_eq!(self.slow_calls(), 1, "a second ask overlapped the first");
        }
    }

    impl Drop for TwoSwarms {
        fn drop(&mut self) {
            Governed(Arc::clone(&self.facts)).halt();
            for name in ["let-first-answer", "let-second-answer"] {
                let _ = std::fs::write(self.dir.path().join(name), "");
            }
            stop::wait_ended(&self.facts.loops, Duration::from_secs(10));
        }
    }

    #[test]
    fn an_unanswered_swarm_does_not_age_another_projects_agents() {
        let both = TwoSwarms::new();
        both.until(|| both.dir.path().join("slow-started").exists());
        let first = both.fresh_fast(0);
        let listed = |p: &Project| both.facts.status(&p.id).map(|(_, s)| s.agents.len());
        assert_eq!((listed(&both.fast), listed(&both.slow)), (Some(1), None));
        let host = host();
        let asked = Asked {
            project: &both.fast.id,
            channel: GENERAL,
            author: &host,
            message: "who is here?",
        };
        let started = Instant::now();
        assert!(whole(&both.facts.snapshot(&asked).unwrap()).contains("healthy-agent"));
        assert!(started.elapsed() < Duration::from_secs(1));
        for p in [&both.slow, &both.fast] {
            both.facts.keep(&p.id, |k| k.asked_swarm = 0);
        }
        both.fresh_fast(first);
        both.only_the_slow_read_waits();
        let (facts, slow) = (Arc::clone(&both.facts), both.slow.id.clone());
        drop(both);
        assert!(
            facts.kept(&slow).unwrap().agents.is_none(),
            "a stopped read published"
        );
    }

    #[test]
    fn watching_again_waits_for_the_old_ask_and_discards_its_answer() {
        let both = TwoSwarms::new();
        both.until(|| both.dir.path().join("slow-started").exists());
        let first = both.fresh_fast(0);
        both.facts.unwatch(&both.slow.id);
        both.facts.watch(&both.slow.id);
        both.facts.keep(&both.fast.id, |k| k.asked_swarm = 0);
        both.fresh_fast(first);
        both.only_the_slow_read_waits();
        std::fs::write(both.dir.path().join("let-first-answer"), "").unwrap();
        both.until(|| both.dir.path().join("slow-again").exists());
        assert!(
            both.facts.kept(&both.slow.id).unwrap().agents.is_none(),
            "the old watch published"
        );
        std::fs::write(both.dir.path().join("let-second-answer"), "").unwrap();
        both.until(|| {
            both.facts
                .kept(&both.slow.id)
                .and_then(|k| k.agents)
                .is_some_and(|a| a.what.names().contains("current-agent"))
        });
    }

    #[test]
    fn an_edited_message_says_its_new_words() {
        let d = tempfile::tempdir().unwrap();
        let facts = facts_in(d.path());
        record(d.path(), "P", &[recent("s1", "ship on monday")]);
        facts.look_at_chat(&project(&facts)).unwrap();
        let edited = Event::Edited {
            id: "s1".into(),
            at: now_ms(),
            text: "ship on tuesday".into(),
        };
        record(d.path(), "P", &[edited]);
        facts.look_at_chat(&project(&facts)).unwrap();
        let text = whole(&facts.snapshot(&asked(GENERAL, &host(), "hi")).unwrap());
        assert!(
            text.contains("tuesday") && !text.contains("monday"),
            "{text}"
        );
    }

    #[test]
    fn nothing_is_read_while_the_front_line_is_turned_off() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/");
        let dir = rig.bridge.store().dir().to_path_buf();
        let Rig { dir: _keep, bridge } = rig;
        let facts = Facts::new(Arc::new(bridge), Arc::new(Threads::new(&dir)));
        lock(&facts.kept).insert(p.id.clone(), Kept::default());
        assert_eq!(facts.watched().len(), 1);
        std::fs::write(dir.join(crate::chat::FRONT_LINE_OFF), "").unwrap();
        assert_eq!(facts.watched().len(), 0);
    }

    #[test]
    fn facts_are_read_only_while_watched_and_not_while_stopped() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/");
        let dir = rig.bridge.store().dir().to_path_buf();
        let Rig { dir: _keep, bridge } = rig;
        let facts = Facts::new(Arc::new(bridge), Arc::new(Threads::new(&dir)));
        let governed = Governed(Arc::clone(&facts));
        let running = |f: &Facts| lock(&f.worker).cancel.is_some();
        governed.resume();
        assert!(!running(&facts), "nothing is watched");
        governed.halt();
        facts.watch(&p.id);
        assert!(!running(&facts), "everything is stopped");
        governed.resume();
        assert!(running(&facts));
        let until = Instant::now() + Duration::from_secs(60);
        let ready = |f: &Facts| {
            let k = f.kept(&p.id).unwrap();
            k.tasks.is_some() && k.agents.is_some() && k.chat.is_some()
        };
        while !ready(&facts) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(ready(&facts), "{:?}", facts.kept(&p.id));
        governed.halt();
        assert!(!running(&facts));
        governed.settle();
        governed.resume();
        facts.unwatch(&p.id);
        assert!(!running(&facts) && facts.kept(&p.id).is_none());
        governed.settle();
    }

    #[test]
    fn a_stop_during_the_task_list_read_keeps_github_from_being_asked() {
        let rig = Rig::new();
        let app = tempfile::tempdir().unwrap();
        let folder = app.path().to_str().unwrap();
        for args in [
            &["init", "-q", folder][..],
            &[
                "-C",
                folder,
                "remote",
                "add",
                "origin",
                "https://github.com/team/app.git",
            ],
        ] {
            let git = std::process::Command::new("/usr/bin/git")
                .args(args)
                .status();
            assert!(git.unwrap().success());
        }
        let p = rig.project("box", "chef", folder);
        rig.kitchen_cases(
            "  list) d=\"$(dirname \"$0\")\"; touch \"$d/listing\"; while [ ! -e \"$d/go\" ]; do sleep 0.05; done; exit 1 ;;",
        );
        let dir = rig.bridge.store().dir().to_path_buf();
        let Rig { dir: d, bridge } = rig;
        let mut facts = Facts::new(Arc::new(bridge), Arc::new(Threads::new(&dir)));
        let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = Arc::clone(&asked);
        Arc::get_mut(&mut facts).unwrap().gh = Box::new(move |_| {
            count.fetch_add(1, Ordering::SeqCst);
            Some(r#"{"data":{"repository":{"latestRelease":{"tagName":"v1"}}}}"#.into())
        });
        let governed = Governed(Arc::clone(&facts));
        let within = |what: &dyn Fn() -> bool| {
            let until = Instant::now() + Duration::from_secs(60);
            while !what() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(20));
            }
            what()
        };
        facts.watch(&p.id);
        assert!(within(&|| d.path().join("listing").exists()));
        governed.halt();
        std::fs::write(d.path().join("go"), "").unwrap();
        let ended = || lock(&facts.loops).iter().all(|l| l.is_finished());
        assert!(within(&ended));
        assert_eq!(asked.load(Ordering::SeqCst), 0, "stopped");
        governed.resume();
        let shipped = || facts.kept(&p.id).unwrap().shipping.is_some();
        assert!(within(&shipped), "asked again as soon as it resumes");
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        facts.unwatch(&p.id);
        governed.settle();
    }

    #[test]
    fn times_are_read_with_their_zone() {
        assert_eq!(epoch_ms("1970-01-02T00:00:01Z"), Some(86_401_000));
        assert_eq!(epoch_ms("1970-01-02T00:00:01.25+01:00"), Some(82_801_000));
        assert_eq!(epoch_ms("1970-01-02T00:00:01-01:30"), Some(91_801_000));
        for bad in [
            "",
            "yesterday",
            "1970-13-02T00:00:01Z",
            "1970-01-02T00:00:01",
        ] {
            assert_eq!(epoch_ms(bad), None, "{bad}");
        }
        let now = now_ms();
        let start = day_start(now);
        assert!(start <= now && now - start < 25 * 3_600_000);
        assert_eq!(clock(start), "12:00 AM");
    }
}
