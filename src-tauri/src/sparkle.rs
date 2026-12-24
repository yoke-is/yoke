//! The Memory view's source: a project's chat, sent to Sparkle's classifier (sparkle.ai)
//! only for projects the person opted in from Settings, read back as decisions, memories
//! and actions. Funded credentials live only in RAM; results are kept in plain files under
//! `memory/` so completed reads open without another call; unfinished streams can be caught up.

use crate::chat::Event;
use crate::store::{read_json, write_json};
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

const BASE: &str = "https://api.sparkle.ai/public/v1";
const KEYCHAIN_SERVICE: &str = "is.yoke.app.sparkle";
const KEYCHAIN_ACCOUNT: &str = "api-key";

/// Only the latest turns are considered: a line older than these is never sent.
pub const MAX_TURNS: usize = 300;
/// At most this many of those turns come from the agents' own conversation, so a busy
/// swarm can't push the people's lines out of what Sparkle reads.
pub const MAX_AGENT_TURNS: usize = 100;
/// At most this many come from the agents' terminal sessions (`transcripts`), on top of those.
pub const MAX_SESSION_TURNS: usize = 50;
/// Seconds between turns as sent. Chat times can span weeks; Sparkle only needs order and
/// enough quiet between turns for its timing rules, so each turn gets its own slot.
const SLOT: f64 = 20.0;
/// Longest text of one turn, in characters.
const MAX_TEXT: usize = 8000;
/// A Library item is sent whole as one turn. Its prepared text must fit the same limit.
pub const LIBRARY_MAX_TEXT: usize = MAX_TEXT;
/// How long a read that sent new lines follows the conversation for what Sparkle finds in them;
/// what comes later is collected by the next read.
pub const WAIT: Duration = Duration::from_secs(30);
/// How long a read with nothing new to send follows the conversation for moments found since.
const CATCH_UP: Duration = Duration::from_secs(3);
/// The least of it one conversation gets when several share it.
const LEAST_CATCH_UP: Duration = Duration::from_secs(1);
/// Sparkle ends a live conversation after an hour with no turn; one this quiet is taken as over.
const IDLE_MS: u64 = 55 * 60 * 1000;
/// One read per project cache at a time, so two views or a retry never send the same line twice.
/// Keyed by the cache file, so the same project name under another data directory reads freely.
static READING: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

/// Holds the read slot for the cache at `path` until dropped.
struct Reading(PathBuf);

impl Reading {
    fn take(path: &Path) -> Reading {
        loop {
            if let Some(reading) = Self::try_take(path) {
                return reading;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }

    fn try_take(path: &Path) -> Option<Reading> {
        let mut busy = READING.lock().unwrap_or_else(|e| e.into_inner());
        if busy.iter().any(|p| p == path) {
            return None;
        }
        busy.push(path.to_path_buf());
        Some(Reading(path.to_path_buf()))
    }
}

impl Drop for Reading {
    fn drop(&mut self) {
        READING
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|p| p != &self.0);
    }
}

/// The custom moment a Sparkle organization defines for memories: Sparkle has no built-in kind.
pub const MOMENT_TYPES: [&str; 5] = [
    "decision",
    "request.do",
    "work_item",
    "next_steps",
    "memory",
];

/// The kinds in `MOMENT_TYPES` that Sparkle doesn't build in: an organization finds them only
/// once it defines a live custom moment by that name.
pub const CUSTOM_KINDS: [&str; 1] = ["memory"];

/// One of an organization's custom moments, as `GET /moments` lists it.
#[derive(Debug, Clone, Deserialize)]
pub struct CustomMoment {
    pub name: String,
    /// `draft`, `live` or `disabled`; anything else, or none, counts as not live.
    #[serde(default)]
    pub status: Option<String>,
}

/// The most pages of custom moments read: 2,000 definitions, far past any real organization.
const MOMENT_PAGES: usize = 20;

/// The custom moments across Sparkle's pages, fetched by cursor. A list Yoke can't read whole
/// (past `MOMENT_PAGES`, a cursor seen before, an item it can't read) is an error, so a
/// moment it missed is never reported as undefined.
fn custom_pages(
    mut fetch: impl FnMut(Option<&str>) -> Result<serde_json::Value, String>,
) -> Result<Vec<CustomMoment>, String> {
    let mut all = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for _ in 0..MOMENT_PAGES {
        let v = fetch(seen.last().map(String::as_str))?;
        let items = v.get("items").and_then(|i| i.as_array()).cloned();
        let items = items.ok_or("Sparkle sent something unexpected (no items)")?;
        for i in items {
            all.push(
                serde_json::from_value(i)
                    .map_err(|e| format!("Sparkle sent something unexpected ({e})"))?,
            );
        }
        let next = v
            .pointer("/page_info/has_next_page")
            .and_then(|b| b.as_bool())
            .unwrap_or(false);
        if !next {
            return Ok(all);
        }
        match v.pointer("/page_info/end_cursor").and_then(|c| c.as_str()) {
            Some(c) if !seen.iter().any(|s| s == c) => seen.push(c.to_string()),
            _ => break,
        }
    }
    Err("Sparkle's list of custom moments didn't end.".into())
}

/// The kinds of `CUSTOM_KINDS` that no live custom moment in `defined` provides.
pub fn missing_kinds(defined: &[CustomMoment]) -> Vec<String> {
    CUSTOM_KINDS
        .iter()
        .filter(|k| {
            !defined
                .iter()
                .any(|d| d.name == **k && d.status.as_deref() == Some("live"))
        })
        .map(|k| k.to_string())
        .collect()
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Turn {
    pub id: String,
    #[serde(rename = "final")]
    pub is_final: bool,
    pub speaker: String,
    pub name: String,
    pub channel: &'static str,
    pub start: f64,
    pub end: f64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Speaker {
    pub key: String,
    #[serde(default)]
    pub name: Option<String>,
}

/// A moment as Sparkle sends it (the fields Yoke reads).
#[derive(Debug, Clone, Deserialize)]
pub struct RawMoment {
    pub id: String,
    pub kind: String,
    #[serde(default)]
    pub title: Option<String>,
    pub text: String,
    pub speaker: Speaker,
    #[serde(default)]
    pub turn_ids: Vec<String>,
}

/// A moment for the view, at the chat time of the turn that set it off.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Moment {
    pub id: String,
    pub kind: String,
    pub title: Option<String>,
    pub text: String,
    pub speaker: ViewSpeaker,
    /// Epoch milliseconds.
    pub at: u64,
    pub turn_ids: Vec<String>,
    /// The human behind it: who said it, or whose message the agent was answering. None for
    /// an agent speaking unasked (a finished-research note), or a read kept from before.
    #[serde(default)]
    pub human: Option<String>,
    /// The Yoke message its first line belongs to, to show it in the chat.
    #[serde(default)]
    pub message: Option<String>,
    /// The host's Library item that supplied this memory, kept only on this Mac.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub library_item: Option<String>,
    /// The file that item's words were in when they were read. An edit gives it another, so this
    /// says whether they are still what the item holds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub library_file: Option<String>,
    /// Where everything it came from was said: Sparkle was sent those lines alone. None when
    /// that isn't known, or not everyone in the project's room could have read it (`lane`), so it
    /// is shown only to those who may read all of Memory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<Source>,
}

impl Moment {
    /// Whether any of its lines belongs to chat message `message`: a turn's id names its message
    /// (`turns`), also once the line has scrolled out of the thread.
    pub fn is_from(&self, message: &str) -> bool {
        self.message.as_deref() == Some(message)
            || (self.turn_ids.iter()).any(|t| {
                t.split_once('-')
                    .and_then(|(_, rest)| rest.strip_prefix(message))
                    .is_some_and(|rest| rest.is_empty() || rest.starts_with('-'))
            })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ViewSpeaker {
    pub key: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum MemoryState {
    /// The project isn't opted in: nothing is sent.
    Off,
    Error {
        message: String,
    },
    Ready {
        moments: Vec<Moment>,
        feedback: Vec<crate::moment_noise::Feedback>,
        /// Kinds Sparkle can't find for this key's organization: it defines no live moment for them.
        missing: Vec<String>,
        /// Lines were just sent and Sparkle may find more in them than it has so far.
        reading: bool,
        notice: Option<String>,
        /// `"own"` when this read used the person's own saved Sparkle key instead of credits.
        #[serde(skip_serializing_if = "Option::is_none")]
        key: Option<&'static str>,
        /// The project was ticked before the agents' conversations with each other went to
        /// Sparkle: its chat goes without them until the host allows them, once, in Memory.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        ask_agents: bool,
        /// The project was ticked before agents' terminal-session transcripts were named: they
        /// wait for the host's yes in Memory.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        ask_transcripts: bool,
        /// The host allowed agents' terminal sessions, but this Mac can't keep them: their log
        /// can't be read or written.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        sessions_unkept: bool,
    },
}

/// One project's reading, kept in `memory/<project>.json`.
#[derive(Debug, Default, Serialize, Deserialize)]
struct Cache {
    /// The lines already sent to Sparkle, by turn id: each goes once.
    turn_ids: Vec<String>,
    /// An import from before lines were sent live, that Sparkle hadn't finished. Only read: its
    /// lines are sent again, live.
    #[serde(default, skip_serializing)]
    pending: Option<String>,
    moments: Vec<Moment>,
    #[serde(default)]
    noise: crate::moment_noise::Ledger,
    #[serde(default)]
    chat_metered: bool,
    /// The conversation lines of no known channel go to, while Sparkle keeps it open. One kept
    /// from before channels had their own holds lines of every channel.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    open: Option<Open>,
    /// Each channel's own conversation, so that what is found in one never carries words said in
    /// another.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    channels: Vec<(Source, Open)>,
    /// Explicit Library reads, keyed by item and prepared text, separate from the project's chat.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    library: HashMap<String, LibraryJob>,
}

#[derive(Debug, Serialize, Deserialize)]
enum LibraryJob {
    Pending(LibraryRead),
    Complete(usize),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct LibraryRead {
    conversation: String,
    turn: String,
    human: String,
    at: u64,
    stage: LibraryStage,
    moments: Vec<Moment>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
enum LibraryStage {
    Sending,
    Ending,
    Following { last: Option<String> },
}

/// A live conversation of the project's chat.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Open {
    id: String,
    /// The last event read from its stream, to continue after.
    last_event: Option<String>,
    /// The slot the next line takes: line times count from the conversation's start.
    next_slot: u64,
    /// When a line was last added (epoch ms).
    added_at: u64,
}

/// Where a turn came from in the chat: its time (epoch ms), its Yoke message, and the human
/// behind it (the person who said it, or whose message an agent answered).
#[derive(Debug, Clone, PartialEq)]
pub struct Origin {
    pub at: u64,
    pub message: String,
    pub human: Option<String>,
}

/// An agent's `text` without what Yoke or a reply's reviewer put around the words: Yoke's markers, a
/// notice that the reply wasn't reviewed, and a reviewer's edit note with the original it replaced.
/// Code stays as written.
fn words_said(text: &str) -> String {
    static MARKUP: OnceLock<Regex> = OnceLock::new();
    static NOTICE: OnceLock<Regex> = OnceLock::new();
    // Code comes first, so markup inside it is kept with it.
    let markup = MARKUP.get_or_init(|| {
        Regex::new(concat!(
            r"(?s)(```.*?(?:```|\z)|~~~.*?(?:~~~|\z)|``[^\n]+?``|`[^`\n]*`)",
            r"|<!--\s*yoke:[^\n]*?-->",
            r"|(?:\A|\n)_Reviewer edit: [^\n]*_\n\n\*\*Original reply\*\*\n.*\z",
            r"|(?m:^_Reviewer edit: [^\n]*_$)",
            r"|\n\nReply check for msg-\S+\.\z",
        ))
        .unwrap()
    });
    let notice = NOTICE.get_or_init(|| {
        Regex::new(r"\A\s*_(?:Unreviewed: (?:its reviewer is unavailable|reply review is paused)\.|Shown before review\.)_(?:\r?\n|\z)").unwrap()
    });
    let text = markup.replace_all(text, "$1");
    notice.replace(&text, "").trim().to_string()
}

/// The turn a reviewer's later edit replaces: the reply or post `event` names, when it is one.
fn superseded(event: &Event) -> Option<String> {
    static EDIT: OnceLock<Regex> = OnceLock::new();
    let edit = EDIT.get_or_init(|| {
        Regex::new(r"(?s)\A(?:<!-- yoke:[^\n]*? -->\s*)*_Reviewer edit: .*\n\n(?:<!-- yoke:reviews (\S+) -->|Reply check for msg-(\S+)\.)\z").unwrap()
    });
    match event {
        Event::Reply { id, text, .. } => Some(format!(
            "reply-{id}-{}",
            edit.captures(text)?.get(1)?.as_str()
        )),
        Event::Posted { text, .. } => {
            Some(format!("posted-{}", edit.captures(text)?.get(2)?.as_str()))
        }
        _ => None,
    }
}

/// A thread's turns, oldest first, keyed `person:<name>` or `agent:<name>`, with each
/// turn's origin by id. `host` names the Mac's own person.
pub fn turns(events: &[Event], host: &str) -> (Vec<Turn>, HashMap<String, Origin>) {
    let host = if host.trim().is_empty() {
        "You"
    } else {
        host.trim()
    };
    let mut cooks: HashMap<&str, &str> = HashMap::new();
    // Who sent each message, for the agents' answers to it.
    let mut asked: HashMap<&str, String> = HashMap::new();
    let mut sent_groups = HashSet::new();
    // (turn id, speaker key, text, time, message, human)
    let mut said: Vec<(String, String, String, u64, String, Option<String>)> = Vec::new();
    // A message its sender deleted before any agent replied isn't the project's to remember.
    let deleted: HashSet<&str> = (events.iter())
        .filter_map(|e| match e {
            Event::Cancelled {
                id, deleted: true, ..
            } => Some(id.as_str()),
            _ => None,
        })
        .collect();
    for e in events {
        match e {
            Event::Sent {
                id,
                at,
                text,
                cook,
                author,
                group_id,
                ..
            } => {
                // Yoke's notices to agents are a log line, not anything someone said.
                if deleted.contains(id.as_str()) || author.role == crate::chat::Role::Notice {
                    continue;
                }
                if let Some(c) = cook {
                    cooks.insert(id, c);
                }
                // A line recorded without a name is the host's.
                let who = if author.name.is_empty() {
                    host
                } else {
                    author.name.as_str()
                };
                asked.insert(id, who.to_string());
                // Each reply still knows who asked, but the group carries one authored line.
                if group_id
                    .as_deref()
                    .is_some_and(|group| !sent_groups.insert(group))
                {
                    continue;
                }
                said.push((
                    format!("sent-{id}"),
                    format!("person:{who}"),
                    text.clone(),
                    *at,
                    id.clone(),
                    Some(who.to_string()),
                ));
            }
            // A line the host typed straight into a working agent: said in the chat like a
            // sent one, though no reply answers it. One whose Enter didn't go through never
            // reached the agent and may be retyped, so it isn't sent.
            Event::Steered {
                id,
                at,
                text,
                author,
                entered: true,
                ..
            } => {
                let who = if author.name.is_empty() {
                    host
                } else {
                    author.name.as_str()
                };
                said.push((
                    format!("steered-{id}"),
                    format!("person:{who}"),
                    text.clone(),
                    *at,
                    id.clone(),
                    Some(who.to_string()),
                ));
            }
            Event::Reply {
                id,
                at,
                file,
                is_final: true,
                text,
                from,
                ..
            } => {
                let who = from
                    .as_deref()
                    .or_else(|| cooks.get(id.as_str()).copied())
                    .unwrap_or("Concierge");
                said.push((
                    format!("reply-{id}-{file}"),
                    format!("agent:{who}"),
                    words_said(text),
                    *at,
                    id.clone(),
                    asked.get(id.as_str()).cloned(),
                ));
            }
            Event::Posted { id, at, text, .. } => {
                said.push((
                    format!("posted-{id}"),
                    "agent:Concierge".into(),
                    words_said(text),
                    *at,
                    id.clone(),
                    None,
                ));
            }
            Event::Bot {
                id,
                at,
                alias,
                role,
                from,
                text,
                author,
            } => {
                let (tid, key, human) = match role.as_str() {
                    "me" => {
                        let who = if author.name.is_empty() {
                            host
                        } else {
                            &author.name
                        };
                        asked.insert(id, who.to_string());
                        (
                            format!("bot-{id}"),
                            format!("person:{who}"),
                            Some(who.to_string()),
                        )
                    }
                    "bot" => (
                        format!("bot-{id}-{at}"),
                        format!("agent:{}", if from.is_empty() { alias } else { from }),
                        asked.get(id.as_str()).cloned(),
                    ),
                    _ => continue,
                };
                let text = if role == "me" {
                    text.clone()
                } else {
                    words_said(text)
                };
                said.push((tid, key, text, *at, id.clone(), human));
            }
            // The agents' own conversation: requests, final replies, and the tickets and
            // reports Yoke records from the swarm. Progress notes and roster notes Yoke wrote
            // itself are left out.
            Event::AgentChat {
                id,
                at,
                from,
                text,
                reply_to,
                is_final,
                activity,
                ..
            } => {
                use crate::chat::AgentActivity;
                let keep = match activity {
                    Some(AgentActivity::Ticket | AgentActivity::Report) => true,
                    Some(AgentActivity::Hired | AgentActivity::ClockedOut) => false,
                    None => reply_to.is_none() || *is_final,
                };
                if keep {
                    let text = text
                        .strip_suffix(crate::chat::OBSERVED_NOTE)
                        .unwrap_or(text);
                    said.push((
                        format!("agent-{id}"),
                        format!(
                            "{}:{}",
                            if from.person { "person" } else { "agent" },
                            from.name
                        ),
                        if from.person {
                            text.to_string()
                        } else {
                            words_said(text)
                        },
                        *at,
                        id.clone(),
                        from.person.then(|| from.name.clone()),
                    ));
                }
            }
            _ => {}
        }
    }
    let replaced: HashSet<String> = events.iter().filter_map(superseded).collect();
    said.retain(|(id, _, t, ..)| !t.trim().is_empty() && !replaced.contains(id));
    let session = |id: &str| {
        id.strip_prefix("agent-")
            .is_some_and(|rest| rest.starts_with(crate::transcripts::ID_PREFIX))
    };
    let agent = |id: &str| id.starts_with("agent-") && !session(id);
    let mut older_agent_turns = said
        .iter()
        .filter(|(id, ..)| agent(id))
        .count()
        .saturating_sub(MAX_AGENT_TURNS);
    let mut older_session_turns = said
        .iter()
        .filter(|(id, ..)| session(id))
        .count()
        .saturating_sub(MAX_SESSION_TURNS);
    said.retain(|(id, ..)| {
        if older_agent_turns > 0 && agent(id) {
            older_agent_turns -= 1;
            return false;
        }
        if older_session_turns > 0 && session(id) {
            older_session_turns -= 1;
            return false;
        }
        true
    });
    let skip = said.len().saturating_sub(MAX_TURNS);
    let mut origins = HashMap::new();
    let turns = said
        .into_iter()
        .skip(skip)
        .enumerate()
        .map(|(i, (id, speaker, text, at, message, human))| {
            origins.insert(id.clone(), Origin { at, message, human });
            let start = i as f64 * SLOT;
            Turn {
                name: speaker
                    .split_once(':')
                    .map(|(_, n)| n.to_string())
                    .unwrap_or_default(),
                id,
                is_final: true,
                speaker,
                channel: "remote",
                start,
                end: start + SLOT / 2.0,
                text: crate::secrets::redact(&crate::chat::text_only(&text))
                    .chars()
                    .take(MAX_TEXT)
                    .collect(),
            }
        })
        .collect();
    (turns, origins)
}

/// The earliest of `turn_ids` Yoke knows: the line that set a moment off.
fn first_origin<'a>(
    turn_ids: &[String],
    origins: &'a HashMap<String, Origin>,
) -> Option<&'a Origin> {
    turn_ids
        .iter()
        .filter_map(|t| origins.get(t))
        .min_by_key(|o| o.at)
}

/// Sparkle's moments at the chat times of their first turn, credited to that turn's human
/// and message; one whose turns Yoke can't find is placed at the latest turn rather than at
/// 1970, with nobody credited.
pub fn place(raw: Vec<RawMoment>, origins: &HashMap<String, Origin>) -> Vec<Moment> {
    let latest = origins.values().map(|o| o.at).max().unwrap_or(0);
    raw.into_iter()
        .map(|m| {
            let first = first_origin(&m.turn_ids, origins);
            let at = first.map_or(latest, |o| o.at);
            let name = m.speaker.name.clone().unwrap_or_else(|| {
                m.speaker
                    .key
                    .split_once(':')
                    .map(|(_, n)| n.to_string())
                    .unwrap_or_default()
            });
            Moment {
                id: m.id,
                kind: m.kind,
                title: m.title,
                text: m.text,
                speaker: ViewSpeaker {
                    key: m.speaker.key,
                    name,
                },
                at,
                turn_ids: m.turn_ids,
                human: first.and_then(|o| o.human.clone()),
                message: first.map(|o| o.message.clone()),
                library_item: None,
                library_file: None,
                source: None,
            }
        })
        .collect()
}

/// Sparkle's API, as the Memory view uses it.
pub trait Api {
    fn uses_chat_metering(&self) -> bool {
        false
    }
    /// Whole new turns the funded allowance can accept.
    fn limit(&self, turns: &[Turn]) -> usize {
        turns.len()
    }
    /// Open a live conversation for `title`; its id.
    fn open(&self, title: &str) -> Result<String, String>;
    /// Add `turns` to conversation `id`.
    fn add(&self, id: &str, turns: &[Turn]) -> Result<(), String>;
    /// Conversation `id`'s moments after event `after`, following its stream for up to `wait`.
    fn follow(&self, id: &str, after: Option<&str>, wait: Duration) -> Result<Followed, String>;
}

/// The funded classifier can start a dedicated Library read and flush it before following it.
pub trait LibraryApi: Api {
    fn open_library(&self) -> Result<String, String>;
    fn end_library(&self, id: &str) -> Result<(), String>;
    fn allows_library(&self, seconds: u64) -> bool;
}

/// What a stretch of a conversation's stream brought.
#[derive(Debug, Default)]
pub struct Followed {
    pub moments: Vec<RawMoment>,
    /// The last event id seen, to continue after.
    pub last: Option<String>,
    /// The conversation ended: the next line opens another.
    pub ended: bool,
    /// Why Sparkle ended the conversation, when it reported a reason.
    pub end_reason: Option<String>,
    /// Sparkle could no longer replay every event after the requested position.
    pub reset: bool,
}

/// A project's moments, and whether Sparkle may still be reading lines this read sent.
#[derive(Debug)]
pub struct Read {
    pub feedback: Vec<crate::moment_noise::Feedback>,
    pub moments: Vec<Moment>,
    pub reading: bool,
}

/// Whether a read may still keep what it got: the person can untick the project meanwhile.
pub type StillOn<'a> = &'a dyn Fn() -> bool;

/// Runs a change to the cache folder only while it still belongs to whoever started the read,
/// and refuses it otherwise; holding that identity steady while the change is made.
pub type Holder<'a> = &'a dyn Fn(&mut dyn FnMut() -> Result<(), String>) -> Result<(), String>;

const LIBRARY_SPEAKER: &str = "Library";

/// Prepared text and local provenance for one explicitly selected Library item.
pub struct LibraryInput {
    item: String,
    key: String,
    text: String,
    at: u64,
    human: String,
}

impl LibraryInput {
    pub fn new(item: &str, text: &str, at: u64, human: &str) -> Result<Self, String> {
        let text = crate::secrets::redact(&crate::chat::text_only(text));
        let text = text.trim();
        if text.is_empty() {
            return Err("There is no readable text to find memories in.".into());
        }
        if text.chars().count() > LIBRARY_MAX_TEXT {
            return Err("This item is too long to send to Sparkle for memories.".into());
        }
        Ok(Self {
            item: item.into(),
            key: format!("{item}:{:x}", Sha256::digest(text.as_bytes())),
            text: text.into(),
            at,
            human: human.into(),
        })
    }

    pub fn seconds(&self) -> u64 {
        conservative_seconds(&self.text)
    }

    fn turn(&self, id: &str) -> Turn {
        Turn {
            id: id.into(),
            is_final: true,
            speaker: "person:Library".into(),
            name: LIBRARY_SPEAKER.into(),
            channel: "remote",
            start: 0.0,
            end: 1.0,
            text: self.text.clone(),
        }
    }
}

/// Sparkle meters chat at ten words per second. Reserve as if each character were a word.
pub(crate) fn conservative_seconds(text: &str) -> u64 {
    (text.chars().count() as u64).div_ceil(10).max(1)
}

fn library_cache(path: &Path) -> Result<Cache, String> {
    read_json(path)
        .map(Option::unwrap_or_default)
        .map_err(|_| "Couldn't read this project's local Memory history.".into())
}

#[derive(Debug, PartialEq, Eq)]
pub enum LibraryProgress {
    /// Reserve for the selected text; an earlier attempt may have lost its acknowledgement.
    Upload,
    /// The provider has the text. A credential is needed only to collect the result.
    Collect,
    /// Show the saved result without allocating a credential.
    Complete(usize),
}

pub fn library_progress(
    dir: &Path,
    project: &str,
    input: &LibraryInput,
) -> Result<LibraryProgress, String> {
    let cache = library_cache(&dir.join("memory").join(format!("{project}.json")))?;
    Ok(match cache.library.get(&input.key) {
        Some(LibraryJob::Complete(count)) => LibraryProgress::Complete(*count),
        Some(LibraryJob::Pending(job)) if !matches!(job.stage, LibraryStage::Sending) => {
            LibraryProgress::Collect
        }
        _ => LibraryProgress::Upload,
    })
}

/// Find memories in one Library item. Retain each acknowledged step so an interruption can
/// resume without opening a second conversation that carries the same content. `file` is the one
/// `input` was read from.
pub fn classify_library_held(
    api: &dyn LibraryApi,
    dir: &Path,
    project: &str,
    input: &LibraryInput,
    file: &str,
    check: &dyn Fn() -> Result<(), String>,
    hold: Holder,
) -> Result<usize, String> {
    let path = dir.join("memory").join(format!("{project}.json"));
    let _one = Reading::try_take(&path)
        .ok_or("Memory is still reading this project. Try again in a moment.")?;
    check()?;
    let mut cache = library_cache(&path)?;
    let keep = |cache: &Cache| {
        check()?;
        hold(&mut || write_json(&path, cache).map_err(|e| e.to_string()))?;
        check()
    };
    let checkpoint = |cache: &mut Cache, job: &LibraryRead| {
        cache
            .library
            .insert(input.key.clone(), LibraryJob::Pending(job.clone()));
        keep(cache)
    };
    let mut job = match cache.library.get(&input.key) {
        Some(LibraryJob::Complete(count)) => return Ok(*count),
        Some(LibraryJob::Pending(job)) => job.clone(),
        None => {
            if !api.allows_library(input.seconds()) {
                return Err("This item needs more credits before Memory can read it.".into());
            }
            check()?;
            let job = LibraryRead {
                conversation: api.open_library()?,
                turn: crate::store::new_id(),
                human: input.human.clone(),
                at: input.at,
                stage: LibraryStage::Sending,
                moments: Vec::new(),
            };
            checkpoint(&mut cache, &job)?;
            job
        }
    };
    if matches!(job.stage, LibraryStage::Sending) {
        if !api.allows_library(input.seconds()) {
            return Err("This item needs more credits before Memory can read it.".into());
        }
        check()?;
        if let Err(message) = api.add(&job.conversation, &[input.turn(&job.turn)]) {
            // A missing or closed conversation can't accept the turn. After an uncertain
            // failure, keep the same turn ID so a retry won't charge for the same text twice.
            if matches!(message.as_str(), GONE | CONVERSATION_ENDED) {
                cache.library.remove(&input.key);
                keep(&cache)?;
                return Err("Sparkle closed this read. Choose Find memories to start over.".into());
            }
            return Err(message);
        }
        job.stage = LibraryStage::Ending;
        checkpoint(&mut cache, &job)?;
    }
    if matches!(job.stage, LibraryStage::Ending) {
        check()?;
        api.end_library(&job.conversation)?;
        job.stage = LibraryStage::Following { last: None };
        checkpoint(&mut cache, &job)?;
    }
    let LibraryStage::Following { last } = &mut job.stage else {
        unreachable!("the Library conversation is ready to follow once its turn is sent and ended")
    };
    check()?;
    let got = api.follow(&job.conversation, last.as_deref(), WAIT)?;
    if got.reset {
        // Keep the moments we already have. The next read starts at the beginning of this
        // conversation and merges duplicate moment IDs without sending the item again.
        if last.take().is_some() {
            checkpoint(&mut cache, &job)?;
            return Err(
                "Sparkle lost its place. Try again to collect this item's memories.".into(),
            );
        }
        cache.library.remove(&input.key);
        keep(&cache)?;
        return Err(
            "Sparkle couldn't replay this item's complete results. Try again to start a new read."
                .into(),
        );
    }
    // A failed read can be started again after a fresh click. An idle or unrecognized end may
    // still have delivered useful findings.
    if let (true, Some(reason @ ("failed" | "plan_limit"))) = (got.ended, got.end_reason.as_deref())
    {
        cache.library.remove(&input.key);
        keep(&cache)?;
        return Err(if reason == "plan_limit" {
            "Sparkle reached a limit while reading this item. Check your Memory credits and try again."
        } else {
            "Sparkle couldn't finish reading this item. Try again to start a new read."
        }.into());
    }
    if got.last.is_some() {
        *last = got.last;
    }
    for found in got
        .moments
        .into_iter()
        .filter(|moment| moment.kind == "memory")
    {
        let title = found.title.map(|title| {
            title
                .strip_prefix("Library · ")
                .unwrap_or(&title)
                .to_owned()
        });
        let moment = Moment {
            id: found.id,
            kind: found.kind,
            title,
            text: found.text,
            speaker: ViewSpeaker {
                key: "person:Library".into(),
                name: job.human.clone(),
            },
            at: job.at,
            turn_ids: found.turn_ids,
            human: Some(job.human.clone()),
            message: None,
            library_item: Some(input.item.clone()),
            library_file: Some(file.into()),
            source: None,
        };
        if let Some(previous) = job
            .moments
            .iter_mut()
            .find(|previous| previous.id == moment.id)
        {
            *previous = moment;
        } else {
            job.moments.push(moment);
        }
    }
    if !got.ended {
        checkpoint(&mut cache, &job)?;
        return Err(
            "Sparkle is still reading this Library item. Try again to collect its memories.".into(),
        );
    }
    let count = job.moments.len();
    if count == 0 && got.end_reason.as_deref() != Some("requested") {
        cache.library.remove(&input.key);
        keep(&cache)?;
        return Err(
            "Sparkle didn't confirm that this item had no memories. Try again to start a new read."
                .into(),
        );
    }
    cache.moments.extend(job.moments);
    cache.noise.observe(
        cache
            .moments
            .iter()
            .map(|m| (m.id.as_str(), m.kind.as_str())),
    );
    cache
        .library
        .insert(input.key.clone(), LibraryJob::Complete(count));
    keep(&cache)?;
    Ok(count)
}

/// Where a line was said that a shared project's room was sent.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Source {
    /// The channel, by id.
    pub channel: String,
    /// How long the thread was when that sharing began (`room::Room::shared_from`), so what was
    /// said while an earlier room was open isn't taken as said in this one.
    pub since: usize,
    /// Whether it was for the channel's people alone. Once the channel is opened to everyone, only
    /// an Owner is given it, since those who come to read the channel then never got its words.
    pub private: bool,
}

/// Each turn a shared project's room is sent, by id, and where it was said.
pub type Sources = HashMap<String, Source>;

/// What a Memory read takes from `project`'s whole `thread`: the events its host lets Sparkle be
/// sent, whether the host is still to be asked about agents' conversations, and where each line
/// was said.
pub fn read_of(
    config: &crate::store::Config,
    app_dir: &Path,
    project: &str,
    thread: Vec<Event>,
) -> (Vec<Event>, bool, std::io::Result<Sources>) {
    let sources = sources(app_dir, project, &thread);
    let (events, ask_agents) = config.sparkle_events(project, thread);
    (events, ask_agents, sources)
}

/// The `Sources` of `project`, whose whole thread is `thread`; empty when it isn't shared. Called
/// once the thread is read, as the room does: a message is recorded in its channel before it is
/// written there.
fn sources(app_dir: &Path, project: &str, thread: &[Event]) -> std::io::Result<Sources> {
    // The channels before the room: a channel opened to everyone in between still reads as private.
    let view = crate::channels::view(app_dir, project)
        .map_err(|e| std::io::Error::other(e.to_string()))?;
    let Some(sharing) = crate::room::sharing(app_dir, project)? else {
        return Ok(Sources::new());
    };
    Ok(sources_in(thread, &sharing, &view))
}

fn sources_in(
    thread: &[Event],
    sharing: &crate::room::Sharing,
    view: &crate::channels::View,
) -> Sources {
    // Each place's own events, so one place's lines never push another's out of `turns`' window.
    // A line that window still leaves out has no source.
    let mut said: BTreeMap<Source, Vec<Event>> = BTreeMap::new();
    for (n, e) in thread.iter().enumerate().skip(sharing.from) {
        if crate::chat::stays_on_this_mac(e) {
            continue;
        }
        let placed = crate::channels::message_of(e).and_then(|m| view.placed.get(m));
        let private = placed.is_some_and(|id| {
            let channel = view.channels.iter().find(|c| &c.id == id);
            channel.is_none_or(|c| c.people.is_some())
                || sharing.sealed.get(id).is_some_and(|until| n < *until)
        });
        let source = Source {
            channel: placed
                .map_or(crate::channels::GENERAL, String::as_str)
                .into(),
            since: sharing.from,
            private,
        };
        said.entry(source).or_default().push(e.clone());
    }
    let ids = said.into_iter().flat_map(|(source, events)| {
        let (turns, _) = turns(&events, "");
        turns.into_iter().map(move |t| (t.id, source.clone()))
    });
    ids.collect()
}

/// Which of a project's Sparkle conversations a line goes to: that of where it was said, or none
/// for the one that takes every line without a source.
type Lane = Option<Source>;

/// `got`, found in `lane`'s conversation, placed in the chat and merged into `kept` by moment id.
fn merge(
    kept: &mut Vec<Moment>,
    got: Vec<RawMoment>,
    origins: &HashMap<String, Origin>,
    lane: &Lane,
) {
    for mut m in place(got, origins) {
        let known = kept.iter_mut().find(|k| k.id == m.id);
        // One found in two conversations has no one source.
        if known.as_ref().is_none_or(|k| k.source == *lane) {
            m.source.clone_from(lane);
        }
        match known {
            // One whose lines have scrolled out keeps the credit and time it was placed with.
            Some(k) if m.message.is_none() && k.message.is_some() => {
                let (human, message, at) = (k.human.take(), k.message.take(), k.at);
                *k = Moment {
                    human,
                    message,
                    at,
                    ..m
                };
            }
            Some(k) => *k = m,
            None => kept.push(m),
        }
    }
}

impl Cache {
    /// The lanes with a conversation open.
    fn lanes(&self) -> Vec<Lane> {
        let rest = self.open.iter().map(|_| None);
        rest.chain(self.channels.iter().map(|(s, _)| Some(s.clone())))
            .collect()
    }

    fn take(&mut self, lane: &Lane) -> Option<Open> {
        match lane {
            Some(source) => {
                let at = self.channels.iter().position(|(s, _)| s == source)?;
                Some(self.channels.remove(at).1)
            }
            None => self.open.take(),
        }
    }

    fn put(&mut self, lane: &Lane, open: Open) {
        match lane {
            Some(source) => {
                self.take(lane);
                self.channels.push((source.clone(), open));
            }
            None => self.open = Some(open),
        }
    }

    /// Take `lane`'s conversation if it has been quiet so long that Sparkle has ended it.
    fn take_idle(&mut self, lane: &Lane, now: u64) -> Option<Open> {
        let open = self.take(lane)?;
        if now.saturating_sub(open.added_at) > IDLE_MS {
            return Some(open);
        }
        self.put(lane, open);
        None
    }

    /// Keep what Sparkle found and count each new find for its moment's noise rate.
    fn found(&mut self, got: Vec<RawMoment>, origins: &HashMap<String, Origin>, lane: &Lane) {
        merge(&mut self.moments, got, origins, lane);
        self.noise.observe(
            self.moments
                .iter()
                .map(|m| (m.id.as_str(), m.kind.as_str())),
        );
    }
}

/// Each of `n` conversations' part of `wait`, long enough to be worth asking.
fn part_of(wait: Duration, n: usize) -> Duration {
    (wait / n.max(1) as u32).max(LEAST_CATCH_UP.min(wait))
}

/// The project's moments. Lines Sparkle hasn't been sent go to their channel's open conversation
/// (a new one when there is none, or Sparkle has ended it), each line once; then each
/// conversation's stream is followed for what Sparkle found, for `wait` in all after sending and
/// briefly otherwise. A project with nothing to send and no open conversation is served from
/// what was kept.
#[allow(clippy::too_many_arguments)]
pub fn read(
    api: &dyn Api,
    dir: &Path,
    project: &str,
    title: &str,
    events: &[Event],
    host: &str,
    wait: Duration,
    still_on: StillOn,
) -> Result<Read, String> {
    read_held(
        api,
        dir,
        project,
        title,
        events,
        host,
        &Sources::new(),
        wait,
        still_on,
        &|change| change(),
    )
}

/// `read`, with every change to `dir` made through `hold`, so nothing is written to (or
/// deleted from) a person's folder once they are no longer the one reading. `sources` is
/// where each line the project's room is sent was said; what comes of any other has no source.
#[allow(clippy::too_many_arguments)]
pub fn read_held(
    api: &dyn Api,
    dir: &Path,
    project: &str,
    title: &str,
    events: &[Event],
    host: &str,
    sources: &Sources,
    wait: Duration,
    still_on: StillOn,
    hold: Holder,
) -> Result<Read, String> {
    let path = dir.join("memory").join(format!("{project}.json"));
    let _one = Reading::take(&path);
    let (turns, origins) = turns(events, host);
    let mut cache = read_json::<Cache>(&path)
        .map_err(|_| "Couldn't read this project's local Memory history. In Settings, turn Memory off and on for this project to reset its local history. Sparkle keeps what it was sent.".to_string())?
        .unwrap_or_default();
    if api.uses_chat_metering() && !cache.chat_metered {
        cache.open = None;
        cache.channels.clear();
        cache.chat_metered = true;
    }
    if cache.pending.take().is_some() {
        cache.turn_ids.clear();
    }
    // Turned off: what was kept goes, and the read ends.
    let off = || -> Result<(), String> {
        hold(&mut || {
            forget(dir, project);
            Ok(())
        })?;
        Err("Memory was turned off for this project.".into())
    };
    let keep = |c: &Cache| -> Result<(), String> {
        hold(&mut || {
            if still_on() {
                write_json(&path, c).map_err(|e| e.to_string())?;
            }
            Ok(())
        })?;
        // Checked again after the write: an untick can land while it is being made.
        if still_on() {
            Ok(())
        } else {
            off()
        }
    };
    // A moment kept from before moments carried their human is credited now. Only when that
    // changes something: a moment whose lines have scrolled out stays untraced.
    let mut changed = cache.noise.observe(
        cache
            .moments
            .iter()
            .map(|m| (m.id.as_str(), m.kind.as_str())),
    );
    for m in cache.moments.iter_mut().filter(|m| m.message.is_none()) {
        if let Some(o) = first_origin(&m.turn_ids, &origins) {
            m.human = o.human.clone();
            m.message = Some(o.message.clone());
            changed = true;
        }
    }
    let sent: HashSet<String> = cache.turn_ids.iter().cloned().collect();
    let mut new: Vec<Turn> = turns
        .iter()
        .filter(|t| !sent.contains(&t.id))
        .cloned()
        .collect();
    let allowed = api.limit(&new);
    if !new.is_empty() && allowed == 0 {
        return Err("This chat line needs more credits before Memory can read it.".into());
    }
    new.truncate(allowed);
    // Only lines still in the chat's window are remembered: one that scrolled out never returns.
    cache.turn_ids = turns
        .iter()
        .filter(|t| sent.contains(&t.id))
        .map(|t| t.id.clone())
        .collect();
    let now = crate::chat::now_ms();
    let idle: Vec<(Lane, Open)> = (cache.lanes().into_iter())
        .filter_map(|lane| Some((lane.clone(), cache.take_idle(&lane, now)?)))
        .collect();
    let long = part_of(CATCH_UP, idle.len());
    for (lane, old) in idle {
        changed = true;
        // What Sparkle found since the last read is collected before the conversation goes. If
        // that fails, it goes anyway: those moments are not read again.
        if let Ok(got) = api.follow(&old.id, old.last_event.as_deref(), long) {
            changed |= !got.moments.is_empty();
            cache.found(got.moments, &origins, &lane);
        }
    }
    if new.is_empty() && cache.lanes().is_empty() {
        if changed {
            keep(&cache)?;
        }
        return Ok(Read {
            feedback: cache.noise.dismissed(),
            moments: cache.moments,
            reading: false,
        });
    }
    let mut lanes: BTreeMap<Lane, Vec<Turn>> = BTreeMap::new();
    for t in new {
        lanes
            .entry(sources.get(&t.id).cloned())
            .or_default()
            .push(t);
    }
    for (lane, new) in &lanes {
        // The read may have waited for the project's slot: turned off meanwhile, nothing goes.
        // An untick between this check and the send can still let one send through.
        if !still_on() {
            off()?;
        }
        // Nor once the person who started it is no longer the one signed in. Best effort: a
        // sign-out landing after this check can still let this one send through, but what
        // comes back is never kept for them.
        hold(&mut || Ok(()))?;
        let kept = cache.take(lane);
        let reused = kept.is_some();
        let mut open = match kept {
            Some(o) => o,
            None => Open {
                id: api.open(title)?,
                last_event: None,
                next_slot: 0,
                added_at: now,
            },
        };
        let lines: Vec<Turn> = new
            .iter()
            .enumerate()
            .map(|(i, t)| {
                let start = (open.next_slot + i as u64) as f64 * SLOT;
                Turn {
                    start,
                    end: start + SLOT / 2.0,
                    ..t.clone()
                }
            })
            .collect();
        let added = api.add(&open.id, &lines);
        if added.is_ok() {
            open.next_slot += lines.len() as u64;
            open.added_at = now;
            cache.turn_ids.extend(new.iter().map(|t| t.id.clone()));
        }
        // A conversation Sparkle opened is used again rather than opened twice. One that took
        // lines before and now refuses them may have been ended by Sparkle (a plan limit, say):
        // the next read opens another, and these lines, not marked sent, go there.
        if added.is_ok() || !reused {
            cache.put(lane, open);
        }
        keep(&cache)?;
        added?;
    }
    // Those just sent lines first. They share the wait, as Sparkle reads them at the same time.
    let mut open = cache.lanes();
    open.sort_by_key(|lane| !lanes.contains_key(lane));
    let quiet = open.len() - lanes.len();
    let mut reading = false;
    let mut failed = None;
    for lane in &open {
        let sent = lanes.contains_key(lane);
        let long = if sent {
            part_of(wait, lanes.len())
        } else {
            part_of(CATCH_UP, quiet)
        };
        let Some(mut open) = cache.take(lane) else {
            continue;
        };
        match api.follow(&open.id, open.last_event.as_deref(), long) {
            Ok(got) => {
                if got.last.is_some() {
                    open.last_event = got.last;
                }
                if !got.ended {
                    cache.put(lane, open);
                }
                reading |= sent && !got.ended;
                cache.found(got.moments, &origins, lane);
            }
            Err(e) => {
                // A missing stream cannot undo an acknowledged upload. Only future lines
                // open another conversation; replaying these could meter them again.
                if e != GONE {
                    cache.put(lane, open);
                }
                // Catch-up failures can still serve saved moments. A new upload's stream
                // failure is reported while its acknowledgement remains checkpointed.
                if sent {
                    failed.get_or_insert(e);
                }
            }
        }
    }
    keep(&cache)?;
    if let Some(e) = failed {
        return Err(e);
    }
    Ok(Read {
        reading,
        feedback: cache.noise.dismissed(),
        moments: cache.moments,
    })
}

#[derive(Debug, Serialize, Default)]
pub struct Noise {
    pub rates: Vec<crate::moment_noise::Rate>,
    pub unavailable: Vec<String>,
}

/// Read atomic local checkpoints without waiting for the network reader.
pub fn noise(dir: &Path, projects: &[String]) -> Noise {
    let mut rows = std::collections::BTreeMap::<String, crate::moment_noise::Rate>::new();
    let mut unavailable = Vec::new();
    for project in projects {
        let path = dir.join("memory").join(format!("{project}.json"));
        let mut cache = match read_json::<Cache>(&path) {
            Ok(Some(cache)) => cache,
            Ok(None) => continue,
            Err(_) => {
                unavailable.push(project.clone());
                continue;
            }
        };
        cache.noise.observe(
            cache
                .moments
                .iter()
                .map(|m| (m.id.as_str(), m.kind.as_str())),
        );
        for rate in cache.noise.rates() {
            let row = rows
                .entry(rate.kind.clone())
                .or_insert_with(|| crate::moment_noise::Rate {
                    kind: rate.kind.clone(),
                    ..Default::default()
                });
            row.fires += rate.fires;
            row.dismissed += rate.dismissed;
        }
    }
    Noise {
        rates: rows.into_values().collect(),
        unavailable,
    }
}

/// Serialized with reading so feedback cannot be overwritten by a stream checkpoint.
#[allow(clippy::too_many_arguments)]
pub fn feedback(
    dir: &Path,
    project: &str,
    moment: &str,
    dismissed: bool,
    expected: Option<u64>,
    actor: &str,
    still_on: StillOn,
) -> Result<Vec<crate::moment_noise::Feedback>, String> {
    feedback_held(
        dir,
        project,
        moment,
        dismissed,
        expected,
        actor,
        still_on,
        &|change| change(),
    )
}

/// `feedback`, writing to or deleting from the folder only through `hold`, so a sign-out or
/// Delete account can't clear the folder while a dismiss writes into it.
#[allow(clippy::too_many_arguments)]
pub fn feedback_held(
    dir: &Path,
    project: &str,
    moment: &str,
    dismissed: bool,
    expected: Option<u64>,
    actor: &str,
    still_on: StillOn,
    hold: Holder,
) -> Result<Vec<crate::moment_noise::Feedback>, String> {
    let path = dir.join("memory").join(format!("{project}.json"));
    let _one = Reading::try_take(&path)
        .ok_or("Memory is still reading this project. Try again in a moment.")?;
    let mut cache = read_json::<Cache>(&path)
        .map_err(|_| "Couldn't read this project's local Memory history. In Settings, turn Memory off and on for this project to reset its local history. Sparkle keeps what it was sent.".to_string())?
        .ok_or("No found moments are available yet.")?;
    cache.noise.observe(
        cache
            .moments
            .iter()
            .map(|m| (m.id.as_str(), m.kind.as_str())),
    );
    let off = || -> Result<Vec<crate::moment_noise::Feedback>, String> {
        hold(&mut || {
            forget(dir, project);
            Ok(())
        })?;
        Err("Memory is off for this project.".into())
    };
    if !still_on() {
        return off();
    }
    cache
        .noise
        .feedback(moment, dismissed, expected, actor, crate::chat::now_ms())?;
    hold(&mut || write_json(&path, &cache).map_err(|e| e.to_string()))?;
    if !still_on() {
        return off();
    }
    Ok(cache.noise.dismissed())
}

/// Conservative content seconds needed by this read. No work means the completed cache can
/// open without credentials; a still-open written conversation needs only a small catch-up lease.
pub fn needed_seconds(dir: &Path, project: &str, events: &[Event], host: &str) -> Option<u64> {
    let path = dir.join("memory").join(format!("{project}.json"));
    let cache = read_json::<Cache>(&path).ok().flatten().unwrap_or_default();
    let sent: HashSet<&str> = if cache.pending.is_some() {
        HashSet::new()
    } else {
        cache.turn_ids.iter().map(String::as_str).collect()
    };
    let (turns, _) = turns(events, host);
    let seconds: u64 = turns
        .iter()
        .filter(|t| !sent.contains(t.id.as_str()))
        .map(|t| conservative_seconds(&t.text))
        .sum();
    if seconds > 0 {
        return Some(seconds.min(2000));
    }
    // Current readers collect final moments even from an idle written stream before retiring it.
    (cache.chat_metered && !cache.lanes().is_empty()).then_some(1)
}

pub fn cached(dir: &Path, project: &str) -> MemoryState {
    let cache = read_json::<Cache>(&dir.join("memory").join(format!("{project}.json")))
        .ok()
        .flatten()
        .unwrap_or_default();
    MemoryState::Ready {
        feedback: cache.noise.dismissed(),
        moments: cache.moments,
        missing: Vec::new(),
        reading: false,
        notice: None,
        key: None,
        ask_agents: false,
        ask_transcripts: false,
        sessions_unkept: false,
    }
}

/// The chat without the agents' conversations with each other: what goes for a project whose
/// host hasn't allowed them to be sent. Replies in the project's own chat stay.
pub fn without_agent_chat(events: Vec<Event>) -> Vec<Event> {
    events
        .into_iter()
        .filter(|e| !matches!(e, Event::AgentChat { .. }))
        .collect()
}

/// A global pause preserves the project's cached moments and upload checkpoints.
pub fn paused(dir: &Path, project: &str, message: &str) -> MemoryState {
    let mut state = cached(dir, project);
    if let MemoryState::Ready { notice, .. } = &mut state {
        *notice = Some(message.into());
    }
    state
}

/// Forget a project's kept moments (when it is opted out).
pub fn forget(dir: &Path, project: &str) {
    let _ = std::fs::remove_file(dir.join("memory").join(format!("{project}.json")));
    crate::transcripts::forget(dir, project);
}

/// Whether a key is saved, without reading the secret itself.
pub fn has_key() -> bool {
    crate::keychain::exists(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).unwrap_or_else(|code| {
        eprintln!("yoke: Sparkle key lookup failed ({code})");
        false
    })
}

pub fn key() -> Result<Option<String>, String> {
    match crate::keychain::get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
        Ok(Some(b)) => String::from_utf8(b)
            .map(Some)
            .map_err(|_| "the Keychain item isn't text".into()),
        Ok(None) => Ok(None),
        Err(code) => Err(format!("Keychain read failed ({code})")),
    }
}

/// Save the key, or clear it when `key` is empty.
pub fn set_key(key: &str) -> Result<(), String> {
    let key = key.trim();
    if key.is_empty() {
        return crate::keychain::delete(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)
            .map_err(|code| format!("Keychain delete failed ({code})"));
    }
    if !(key.starts_with("spk_test_") || key.starts_with("spk_live_")) {
        return Err("That isn't a Sparkle API key: they start with spk_test_ or spk_live_.".into());
    }
    crate::keychain::set(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, key.as_bytes())
        .map_err(|code| format!("Keychain write failed ({code})"))
}

/// Sparkle over HTTPS with the caller-provided credential.
pub struct Http {
    key: String,
    agent: ureq::Agent,
    live: crate::sparkle_live::Live,
}

impl Http {
    pub(crate) fn open_library(&self) -> Result<String, String> {
        Ok(self.live.open_library()?.id)
    }

    pub(crate) fn end_library(&self, id: &str) -> Result<(), String> {
        self.live.end(id)
    }

    pub fn new(key: String) -> Http {
        Http {
            live: crate::sparkle_live::Live::new(key.clone()),
            key,
            agent: ureq::AgentBuilder::new()
                .timeout(Duration::from_secs(30))
                .redirects(0)
                .build(),
        }
    }

    fn get(&self, path: &str, query: &[(&str, &str)]) -> Result<serde_json::Value, String> {
        let mut req = self
            .agent
            .get(&format!("{BASE}{path}"))
            .set("X-API-Key", &self.key);
        for (k, v) in query {
            req = req.query(k, v);
        }
        req.call()
            .map_err(why)?
            .into_json()
            .map_err(|e| format!("Sparkle sent something unexpected ({e})"))
    }

    /// Every custom moment the key's organization defines, in any status.
    pub fn custom_moments(&self) -> Result<Vec<CustomMoment>, String> {
        self.custom_moments_if(&|| Ok(()))
    }

    pub fn custom_moments_if(
        &self,
        check: &dyn Fn() -> Result<(), String>,
    ) -> Result<Vec<CustomMoment>, String> {
        custom_pages(|cursor| {
            check()?;
            let mut query = vec![("limit", "100")];
            if let Some(c) = cursor {
                query.push(("cursor", c));
            }
            self.get("/moments", &query)
        })
    }
}

/// What `Api` reports for a 404 or 410: Sparkle doesn't have what was asked for.
pub const GONE: &str = "Sparkle couldn't find this chat's reading.";
const CONVERSATION_ENDED: &str = "Sparkle closed this conversation.";

/// A failure in words a person can act on; never the response body, which could echo the request.
pub(crate) fn why(e: ureq::Error) -> String {
    match e {
        ureq::Error::Status(404 | 410, _) => GONE.into(),
        ureq::Error::Status(401 | 403, _) => {
            "Sparkle refused this Memory allowance. Check your credits and try again.".into()
        }
        ureq::Error::Status(409, response) => {
            #[derive(Deserialize)]
            struct Conflict {
                code: String,
            }
            let body = std::io::Read::take(response.into_reader(), 4096);
            if serde_json::from_reader::<_, Conflict>(body)
                .is_ok_and(|conflict| conflict.code == "conflict.conversation_ended")
            {
                CONVERSATION_ENDED.into()
            } else {
                "Sparkle answered 409.".into()
            }
        }
        ureq::Error::Status(429, _) => {
            "Sparkle is busy for this key. Try again in a minute.".into()
        }
        ureq::Error::Status(code, _) => format!("Sparkle answered {code}."),
        ureq::Error::Transport(t) => format!("Couldn't reach Sparkle ({}).", t.kind()),
    }
}

/// A conversation id safe to put in a path, as Sparkle writes them (`cnv_…`).
pub(crate) fn conversation_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// The last upload guard, even for turns built outside `turns`; strip before clipping there
/// so clipping cannot leave part of an image payload. Names and text are screened for secrets. Turn ids stay as they
/// are, so moments still map to their lines; random ids can look like high-entropy secrets.
fn screened(turns: &[Turn]) -> Vec<Turn> {
    turns
        .iter()
        .map(|t| Turn {
            name: crate::secrets::redact(&t.name),
            speaker: crate::secrets::redact(&t.speaker),
            text: crate::secrets::redact(&crate::chat::text_only(&t.text)),
            ..t.clone()
        })
        .collect()
}

impl Api for Http {
    fn uses_chat_metering(&self) -> bool {
        true
    }
    fn open(&self, title: &str) -> Result<String, String> {
        Ok(self.live.open(&crate::secrets::redact(title))?.id)
    }

    fn add(&self, id: &str, turns: &[Turn]) -> Result<(), String> {
        self.live.add(id, &screened(turns))
    }

    fn follow(&self, id: &str, after: Option<&str>, wait: Duration) -> Result<Followed, String> {
        let mut moments = Vec::new();
        let mut reset = false;
        let mut end_reason = None;
        let stopped = self
            .live
            .follow(id, after, &mut HashSet::new(), wait, |e| match e {
                crate::sparkle_live::Event::Moment(m) => moments.push(m),
                crate::sparkle_live::Event::Reset => reset = true,
                crate::sparkle_live::Event::Ended { reason } => end_reason = reason,
            })?;
        Ok(match stopped {
            crate::sparkle_live::Stopped::Ended => Followed {
                moments,
                last: None,
                ended: true,
                end_reason,
                reset,
            },
            crate::sparkle_live::Stopped::Dropped { last } => Followed {
                moments,
                last,
                ended: false,
                end_reason: None,
                reset,
            },
        })
    }
}

/// Read `thread` as Memory does under `config`, with the project's channels and room in `dir`, from a
/// stand-in for Sparkle that repeats all a conversation was sent in each thing it finds there.
#[cfg(test)]
pub(crate) fn read_echo_of_for_test(
    dir: &Path,
    project: &str,
    thread: &[Event],
    config: &crate::store::Config,
) {
    use std::cell::RefCell;
    #[derive(Default)]
    struct Echo(RefCell<HashMap<String, Vec<Turn>>>);
    impl Api for Echo {
        fn open(&self, _: &str) -> Result<String, String> {
            Ok(crate::store::new_id())
        }
        fn add(&self, id: &str, turns: &[Turn]) -> Result<(), String> {
            let mut said = self.0.borrow_mut();
            said.entry(id.into()).or_default().extend_from_slice(turns);
            Ok(())
        }
        fn follow(&self, id: &str, _: Option<&str>, _: Duration) -> Result<Followed, String> {
            let turns = self.0.borrow().get(id).cloned().unwrap_or_default();
            let words: Vec<&str> = turns.iter().map(|t| t.text.as_str()).collect();
            let found = |t: &Turn| RawMoment {
                id: format!("{id}/{}", t.id),
                kind: "decision".into(),
                title: None,
                text: words.join(" / "),
                speaker: Speaker {
                    key: t.speaker.clone(),
                    name: None,
                },
                turn_ids: vec![t.id.clone()],
            };
            Ok(Followed {
                moments: turns.iter().map(found).collect(),
                ..Followed::default()
            })
        }
    }
    let (read, _, sources) = read_of(config, dir, project, thread.to_vec());
    let sources = sources.unwrap();
    read_held(
        &Echo::default(),
        dir,
        project,
        "P",
        &read,
        "Dan",
        &sources,
        WAIT,
        &|| true,
        &|change| change(),
    )
    .unwrap();
}

/// `read_echo_of_for_test` for a thread of `lines` (message id, words), all of it read.
#[cfg(test)]
pub(crate) fn read_echo_for_test(dir: &Path, project: &str, lines: &[(&str, &str)]) {
    let events: Vec<Event> = (lines.iter().enumerate())
        .map(|(at, (id, text))| {
            serde_json::from_value(serde_json::json!({
                "type": "sent", "id": id, "at": at, "text": text, "to": project, "label": "Concierge",
            }))
            .unwrap()
        })
        .collect();
    let config =
        serde_json::json!({"sparkle_projects": [project], "sparkle_agent_projects": [project]});
    let config = serde_json::from_value(config).unwrap();
    read_echo_of_for_test(dir, project, &events, &config);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::Author;
    use std::cell::{Cell, RefCell};
    use std::collections::VecDeque;

    #[derive(Default)]
    struct LibraryFake {
        opened: Cell<usize>,
        sent: RefCell<Vec<Turn>>,
        ended: Cell<usize>,
        followed: RefCell<Vec<Option<String>>>,
        replies: RefCell<VecDeque<Followed>>,
        send_error: Cell<Option<&'static str>>,
        seconds: Cell<u64>,
    }

    impl Api for LibraryFake {
        fn open(&self, _: &str) -> Result<String, String> {
            panic!("Library must not open a chat conversation")
        }

        fn add(&self, id: &str, turns: &[Turn]) -> Result<(), String> {
            assert!(id.starts_with("cnv_library_"));
            self.sent.borrow_mut().extend_from_slice(turns);
            if let Some(error) = self.send_error.take() {
                return Err(error.into());
            }
            Ok(())
        }

        fn follow(&self, id: &str, last: Option<&str>, _: Duration) -> Result<Followed, String> {
            assert!(id.starts_with("cnv_library_"));
            self.followed.borrow_mut().push(last.map(str::to_owned));
            Ok(self.replies.borrow_mut().pop_front().expect("stream reply"))
        }
    }

    impl LibraryApi for LibraryFake {
        fn open_library(&self) -> Result<String, String> {
            self.opened.set(self.opened.get() + 1);
            Ok(format!("cnv_library_{}", self.opened.get()))
        }

        fn end_library(&self, id: &str) -> Result<(), String> {
            assert!(id.starts_with("cnv_library_"));
            self.ended.set(self.ended.get() + 1);
            Ok(())
        }

        fn allows_library(&self, seconds: u64) -> bool {
            seconds <= self.seconds.get()
        }
    }

    fn find_library(api: &LibraryFake, dir: &Path, input: &LibraryInput) -> Result<usize, String> {
        classify_library_held(
            api,
            dir,
            "project",
            input,
            "item.txt",
            &|| Ok(()),
            &|work| work(),
        )
    }

    fn found_in_library(id: &str, kind: &str) -> RawMoment {
        RawMoment {
            id: id.into(),
            kind: kind.into(),
            title: Some("Library · Keep the captions in sync".into()),
            text: "Keep the captions in sync".into(),
            speaker: Speaker {
                key: "person:Library".into(),
                name: None,
            },
            turn_ids: vec![],
        }
    }

    fn library_finished(moments: Vec<RawMoment>) -> Followed {
        Followed {
            ended: true,
            end_reason: Some("requested".into()),
            moments,
            ..Followed::default()
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn library_pdf_uses_the_funded_text_turn_and_keeps_its_source() {
        use crate::library::{test_pdf_with_pages, Kind, Library, NewItem};
        use base64::Engine;

        let dir = tempfile::tempdir().unwrap();
        let library = Library::of(dir.path(), "project").unwrap();
        let pdf = test_pdf_with_pages(&[
            "BT /F1 12 Tf 15 30 Td (Ship on Tuesday. spk_test_exampleKey) Tj ET".into(),
        ]);
        let item = library
            .add(
                NewItem {
                    kind: Some(Kind::File),
                    title: "Private document.pdf".into(),
                    mime: "application/pdf".into(),
                    data: Some(base64::engine::general_purpose::STANDARD.encode(pdf)),
                    ..Default::default()
                },
                "Local Person",
                1,
            )
            .unwrap();
        let text = library
            .memory_text(&item.id, item.file.as_deref().unwrap(), &|| false)
            .unwrap();
        let input = LibraryInput::new(&item.id, &text, 1, "Local Person").unwrap();
        let api = LibraryFake::default();
        api.seconds.set(input.seconds() - 1);
        assert!(find_library(&api, dir.path(), &input)
            .unwrap_err()
            .contains("more credits"));
        assert_eq!(api.opened.get(), 0);
        api.seconds.set(input.seconds());
        api.replies
            .borrow_mut()
            .push_back(library_finished(vec![found_in_library("m1", "memory")]));
        assert_eq!(
            classify_library_held(
                &api,
                dir.path(),
                "project",
                &input,
                item.file.as_deref().unwrap(),
                &|| Ok(()),
                &|work| work()
            ),
            Ok(1)
        );
        let sent = api.sent.borrow();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].text, "Ship on Tuesday. [REDACTED SECRET]");
        assert_eq!(sent[0].name, LIBRARY_SPEAKER);
        let MemoryState::Ready { moments, .. } = cached(dir.path(), "project") else {
            panic!("the PDF result is available to Memory");
        };
        assert_eq!(moments[0].library_item.as_deref(), Some(item.id.as_str()));
        assert_eq!(moments[0].library_file, item.file);
    }

    #[test]
    fn library_follows_a_dropped_stream_without_sending_twice_and_keeps_the_source() {
        let dir = tempfile::tempdir().unwrap();
        let api = LibraryFake::default();
        let input = LibraryInput::new(
            "private-item-id",
            "Keep the captions in sync. ![A](data:image/png;base64,aGVsbG8=) spk_test_exampleKey",
            5,
            "Local Person",
        )
        .unwrap();
        api.seconds.set(input.seconds());
        api.replies.borrow_mut().extend([
            Followed {
                last: Some("evt_1".into()),
                moments: vec![found_in_library("m1", "memory")],
                ..Followed::default()
            },
            library_finished(vec![
                found_in_library("m1", "memory"),
                found_in_library("m2", "decision"),
            ]),
        ]);
        assert!(find_library(&api, dir.path(), &input)
            .unwrap_err()
            .contains("still reading"));
        assert_eq!(
            library_progress(dir.path(), "project", &input),
            Ok(LibraryProgress::Collect)
        );
        api.seconds.set(1);
        assert_eq!(find_library(&api, dir.path(), &input), Ok(1));
        assert_eq!(find_library(&api, dir.path(), &input), Ok(1));
        assert_eq!(
            library_progress(dir.path(), "project", &input),
            Ok(LibraryProgress::Complete(1))
        );
        assert_eq!(api.opened.get(), 1);
        assert_eq!(api.ended.get(), 1);
        assert_eq!(*api.followed.borrow(), vec![None, Some("evt_1".into())]);
        let sent = api.sent.borrow();
        assert_eq!(sent.len(), 1);
        let payload = serde_json::to_string(&sent[0]).unwrap();
        for private in [
            "private-item-id",
            "Local Person",
            "aGVsbG8=",
            "spk_test_exampleKey",
        ] {
            assert!(!payload.contains(private), "sent '{private}' to Sparkle");
        }
        assert!(payload.contains("[REDACTED SECRET]"));
        let MemoryState::Ready { moments, .. } = cached(dir.path(), "project") else {
            panic!("the completed result is available to Memory");
        };
        assert_eq!(moments.len(), 1);
        assert_eq!(moments[0].library_item.as_deref(), Some("private-item-id"));
        assert_eq!(moments[0].human.as_deref(), Some("Local Person"));
        assert_eq!(
            moments[0].title.as_deref(),
            Some("Keep the captions in sync")
        );
        assert_eq!(moments[0].message, None);
        forget(dir.path(), "project");
        assert_eq!(
            library_progress(dir.path(), "project", &input),
            Ok(LibraryProgress::Upload)
        );
    }

    #[test]
    fn library_retries_the_same_prepared_text_and_accepts_a_revised_item() {
        let dir = tempfile::tempdir().unwrap();
        let api = LibraryFake::default();
        let input = LibraryInput::new("item", "Keep the original words", 5, "Person").unwrap();
        api.seconds.set(input.seconds() - 1);
        assert!(find_library(&api, dir.path(), &input)
            .unwrap_err()
            .contains("more credits"));
        assert_eq!(api.opened.get(), 0);
        api.seconds.set(input.seconds());
        api.send_error.set(Some("lost response from Sparkle"));
        assert_eq!(
            find_library(&api, dir.path(), &input),
            Err("lost response from Sparkle".into())
        );
        assert_eq!(
            library_progress(dir.path(), "project", &input),
            Ok(LibraryProgress::Upload)
        );
        let changed = LibraryInput::new("item", "Keep the revised words", 6, "Editor").unwrap();
        api.replies.borrow_mut().extend([
            library_finished(vec![found_in_library("revised", "memory")]),
            library_finished(vec![]),
            library_finished(vec![found_in_library("newest", "memory")]),
        ]);
        assert_eq!(find_library(&api, dir.path(), &changed), Ok(1));
        assert_eq!(find_library(&api, dir.path(), &input), Ok(0));
        let newest = LibraryInput::new("item", "Keep the newest note", 7, "Writer").unwrap();
        assert_eq!(find_library(&api, dir.path(), &newest), Ok(1));
        let same = LibraryInput::new("item", " Keep the newest note \n", 8, "Other").unwrap();
        assert_eq!(find_library(&api, dir.path(), &same), Ok(1));
        assert_eq!(api.opened.get(), 3);
        let sent = api.sent.borrow();
        assert_eq!(sent.len(), 4);
        assert_eq!(sent[0], sent[2]);
        assert_ne!(sent[0].id, sent[1].id);
        assert_ne!(sent[1].id, sent[3].id);
        let MemoryState::Ready { moments, .. } = cached(dir.path(), "project") else {
            panic!("the revisions should be available to Memory");
        };
        assert_eq!(moments.len(), 2);
        assert_eq!(moments[0].human.as_deref(), Some("Editor"));
        assert_eq!(moments[1].human.as_deref(), Some("Writer"));
        assert!(moments
            .iter()
            .all(|m| m.library_item.as_deref() == Some("item")));
    }

    #[test]
    fn library_replaces_a_closed_conversation_on_the_next_click() {
        for error in [GONE, "Sparkle closed this conversation."] {
            let dir = tempfile::tempdir().unwrap();
            let api = LibraryFake::default();
            let input = LibraryInput::new("item", "Keep this", 5, "Person").unwrap();
            api.seconds.set(input.seconds());
            api.send_error.set(Some(error));

            assert!(find_library(&api, dir.path(), &input).is_err());
            assert_eq!(api.opened.get(), 1);
            assert_eq!(api.sent.borrow().len(), 1);

            api.replies.borrow_mut().push_back(library_finished(vec![]));
            assert_eq!(find_library(&api, dir.path(), &input), Ok(0));
            assert_eq!(api.opened.get(), 2);
            let sent = api.sent.borrow();
            assert_eq!(sent.len(), 2);
            assert_ne!(sent[0].id, sent[1].id);
        }
    }

    #[test]
    fn library_replays_from_the_start_when_sparkle_resets_a_stale_cursor() {
        let dir = tempfile::tempdir().unwrap();
        let api = LibraryFake::default();
        let input = LibraryInput::new("item", "Keep this", 5, "Person").unwrap();
        api.seconds.set(input.seconds());
        api.replies.borrow_mut().extend([
            Followed {
                last: Some("expired-cursor".into()),
                moments: vec![found_in_library("m1", "memory")],
                ..Followed::default()
            },
            Followed {
                reset: true,
                ..library_finished(vec![])
            },
            library_finished(vec![
                found_in_library("m1", "memory"),
                found_in_library("m2", "memory"),
            ]),
        ]);
        assert!(find_library(&api, dir.path(), &input).is_err());
        assert!(find_library(&api, dir.path(), &input).is_err());
        assert_eq!(find_library(&api, dir.path(), &input), Ok(2));
        assert_eq!(
            *api.followed.borrow(),
            vec![None, Some("expired-cursor".into()), None]
        );
        assert_eq!(api.opened.get(), 1);
        assert_eq!(api.sent.borrow().len(), 1);
        assert_eq!(api.ended.get(), 1);
    }

    #[test]
    fn library_only_reuploads_after_an_explicit_retry_of_a_confirmed_failure() {
        for reason in ["failed", "plan_limit"] {
            let dir = tempfile::tempdir().unwrap();
            let api = LibraryFake::default();
            let input = LibraryInput::new("item", "Keep this", 5, "Person").unwrap();
            api.seconds.set(input.seconds());
            api.replies.borrow_mut().push_back(Followed {
                ended: true,
                end_reason: Some(reason.to_owned()),
                ..Followed::default()
            });
            assert!(find_library(&api, dir.path(), &input).is_err());
            assert_eq!(
                library_progress(dir.path(), "project", &input),
                Ok(LibraryProgress::Upload)
            );
            assert_eq!(api.opened.get(), 1);
            assert_eq!(api.sent.borrow().len(), 1);

            api.replies.borrow_mut().push_back(library_finished(vec![]));
            assert_eq!(find_library(&api, dir.path(), &input), Ok(0));
            assert_eq!(api.opened.get(), 2);
        }
    }

    #[test]
    fn library_keeps_results_when_the_end_is_idle_or_has_no_reason() {
        for reason in [Some("idle"), None, Some("another_reason")] {
            let dir = tempfile::tempdir().unwrap();
            let api = LibraryFake::default();
            let input = LibraryInput::new("item", "Keep this", 5, "Person").unwrap();
            api.seconds.set(input.seconds());
            api.replies.borrow_mut().push_back(Followed {
                moments: vec![found_in_library("memory-1", "memory")],
                ended: true,
                end_reason: reason.map(str::to_owned),
                ..Followed::default()
            });
            assert_eq!(find_library(&api, dir.path(), &input), Ok(1));
            assert_eq!(find_library(&api, dir.path(), &input), Ok(1));
            assert_eq!(api.sent.borrow().len(), 1);
        }
    }

    #[test]
    fn library_can_repeat_a_read_that_could_not_confirm_a_complete_result() {
        let ends = [Some("idle"), None, Some("another_reason")].map(|reason| Followed {
            ended: true,
            end_reason: reason.map(str::to_owned),
            ..Followed::default()
        });
        let reset = Followed {
            reset: true,
            ..Followed::default()
        };
        for result in ends.into_iter().chain([reset]) {
            let dir = tempfile::tempdir().unwrap();
            let api = LibraryFake::default();
            let input = LibraryInput::new("item", "Keep this", 5, "Person").unwrap();
            api.seconds.set(input.seconds());
            api.replies.borrow_mut().push_back(result);
            assert!(find_library(&api, dir.path(), &input).is_err());
            assert_eq!(
                library_progress(dir.path(), "project", &input),
                Ok(LibraryProgress::Upload)
            );
            assert_eq!(api.sent.borrow().len(), 1);
        }
    }

    #[test]
    fn library_will_not_start_a_request_when_processing_is_no_longer_allowed() {
        let dir = tempfile::tempdir().unwrap();
        let api = LibraryFake::default();
        let input = LibraryInput::new("item", "Keep this", 5, "Person").unwrap();
        api.seconds.set(input.seconds());
        assert_eq!(
            classify_library_held(
                &api,
                dir.path(),
                "project",
                &input,
                "item.txt",
                &|| Err("stopped".into()),
                &|work| work()
            ),
            Err("stopped".into()),
        );
        assert_eq!(api.opened.get(), 0);
        assert!(api.sent.borrow().is_empty());
    }

    fn sent(id: &str, at: u64, text: &str, author: Author, cook: Option<&str>) -> Event {
        Event::Sent {
            ticket: None,
            group_id: None,
            unwatched: false,
            id: id.into(),
            at,
            text: text.into(),
            to: "p".into(),
            label: "AD".into(),
            cook: cook.map(String::from),
            context: None,
            author,
        }
    }
    fn reply(id: &str, at: u64, text: &str, is_final: bool) -> Event {
        Event::Reply {
            id: id.into(),
            at,
            file: format!("{id}-{at}.md"),
            seq: None,
            is_final,
            from: None,
            text: text.into(),
        }
    }

    #[test]
    fn a_grouped_message_reaches_memory_once_with_each_reply() {
        let text = "Check the importer";
        let grouped = |id, at, cook| {
            let mut event = sent(id, at, text, Author::default(), Some(cook));
            let Event::Sent { group_id, .. } = &mut event else {
                unreachable!()
            };
            *group_id = Some("same-message".into());
            event
        };
        let events = [
            grouped("m1", 1000, "Scout"),
            grouped("m2", 1001, "Builder"),
            reply("m2", 2000, "The build passes.", true),
            reply("m1", 3000, "The importer handles empty input.", true),
            sent("m3", 4000, text, Author::default(), None),
        ];

        let (out, origins) = turns(&events, "Pat");
        let said: Vec<_> = out
            .iter()
            .map(|t| (t.id.as_str(), t.speaker.as_str(), t.text.as_str()))
            .collect();
        assert_eq!(
            said,
            [
                ("sent-m1", "person:Pat", text),
                ("reply-m2-m2-2000.md", "agent:Builder", "The build passes."),
                (
                    "reply-m1-m1-3000.md",
                    "agent:Scout",
                    "The importer handles empty input."
                ),
                ("sent-m3", "person:Pat", text),
            ]
        );
        for (turn, message) in [(&out[1], "m2"), (&out[2], "m1")] {
            let origin = &origins[&turn.id];
            assert_eq!(origin.human.as_deref(), Some("Pat"));
            assert_eq!(origin.message, message);
        }
    }

    #[test]
    fn a_steered_line_is_the_hosts_turn_like_a_sent_one() {
        let steer = |id: &str, at: u64, text: &str, author: Author, entered: bool| Event::Steered {
            id: id.into(),
            at,
            text: text.into(),
            to: "p".into(),
            label: "AD".into(),
            cook: "eng1".into(),
            entered,
            author,
        };
        let marcus = Author {
            name: "Marcus".into(),
            ..Author::default()
        };
        let events = vec![
            sent(
                "m1",
                1000,
                "Build the importer",
                Author::default(),
                Some("eng1"),
            ),
            steer("s1", 2000, "use the v2 API", Author::default(), true),
            // Left in the agent's input, never entered: not said to anyone yet.
            steer("s2", 2500, "use the v3 API", Author::default(), false),
            steer("s3", 3000, "and keep the old flag", marcus, true),
        ];
        let (out, origins) = turns(&events, "Pat");
        let said: Vec<_> = out
            .iter()
            .map(|t| (t.id.as_str(), t.speaker.as_str(), t.text.as_str()))
            .collect();
        assert_eq!(
            said,
            [
                ("sent-m1", "person:Pat", "Build the importer"),
                ("steered-s1", "person:Pat", "use the v2 API"),
                ("steered-s3", "person:Marcus", "and keep the old flag"),
            ]
        );
        assert_eq!(origins["steered-s3"].human.as_deref(), Some("Marcus"));
        assert_eq!(
            origins["steered-s1"],
            Origin {
                at: 2000,
                message: "s1".into(),
                human: Some("Pat".into()),
            }
        );
    }

    #[test]
    fn lines_leave_with_names_and_text_screened_and_their_ids_unchanged() {
        let key = format!("spk_live_{}", "a".repeat(40));
        let events = vec![sent("m1", 1000, &key, Author::default(), None)];
        let (mut out, _) = turns(&events, &key);
        out[0].text = key.clone();
        out[0].id = "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0iL".into();
        let gone = screened(&out);
        assert!(!serde_json::to_string(&gone).unwrap().contains(&key));
        assert_eq!(gone[0].text, crate::secrets::MARKER);
        assert_eq!(gone[0].name, crate::secrets::MARKER);
        assert_eq!(gone[0].id, out[0].id);
        assert_eq!(
            out[0].text, key,
            "the chat's own lines are left as they are"
        );
    }

    #[test]
    fn image_bytes_never_leave_for_memory() {
        let text = "Choose A\n\n![A](data:image/png;base64,aGVsbG8=)";
        let events = vec![sent("m1", 1000, text, Author::default(), None)];
        let (mut out, _) = turns(&events, "You");
        assert!(!out[0].text.contains("base64,"));
        out[0].text = text.into();
        assert!(!screened(&out)[0].text.contains("base64,"));
        assert!(matches!(&events[0], Event::Sent { text: original, .. } if original == text));
    }

    #[test]
    fn lines_go_without_yokes_own_markup_and_one_that_is_only_markup_does_not_go() {
        for (text, goes) in [
            ("<!-- yoke:quiet -->\nShipped the relay.", vec!["Shipped the relay."]),
            (
                "Two parts.\n\n<!-- yoke:needs-answer -->\nMay I push?",
                vec!["Two parts.\n\n\nMay I push?"],
            ),
            (
                "_Shown before review._\n\nIt is live.",
                vec!["It is live."],
            ),
            (
                "<!-- yoke:urgent -->\n_Unreviewed: its reviewer is unavailable._\n\nIt is down.",
                vec!["It is down."],
            ),
            (
                "_Reviewer edit: names the wrong_file._\n\nThe fix is in relay.ts.",
                vec!["The fix is in relay.ts."],
            ),
            // The words the edit replaced were found wrong, so they aren't the project's to remember.
            (
                "The fix is in relay.ts.\n\n_Reviewer edit: wrong file._\n\n**Original reply**\n\nThe fix is in room.ts.",
                vec!["The fix is in relay.ts."],
            ),
            ("<!-- yoke:quiet -->", vec![]),
            // Someone's own comment and emphasis stay.
            ("<!-- todo --> _Reviewer_ says no", vec!["<!-- todo --> _Reviewer_ says no"]),
            // So does markup an agent shows as code, or names without closing it.
            (
                "Start with `<!-- yoke:quiet -->` or ``<!-- yoke:urgent -->``.\n\n```html\n<!-- yoke:quiet -->\n_Reviewer edit: x_\n```\n<!-- yoke:quiet -->",
                vec!["Start with `<!-- yoke:quiet -->` or ``<!-- yoke:urgent -->``.\n\n```html\n<!-- yoke:quiet -->\n_Reviewer edit: x_\n```"],
            ),
            ("A <!-- yoke: prefix marks it.", vec!["A <!-- yoke: prefix marks it."]),
        ] {
            let events = vec![reply("m1", 1000, text, true)];
            let (out, _) = turns(&events, "You");
            let said: Vec<_> = out.iter().map(|t| t.text.as_str()).collect();
            assert_eq!(said, goes, "{text}");
        }
    }

    #[test]
    fn a_persons_words_go_as_they_wrote_them() {
        let text = "<!-- yoke:quiet --> hides it.\n_Reviewer edit: x_";
        let mut posted = agent_chat("a1", 2000, "Pat", "eng1", text, None, false, None);
        let Event::AgentChat { from, .. } = &mut posted else {
            unreachable!()
        };
        from.person = true;
        let events = [sent("m1", 1000, text, Author::default(), None), posted];
        let (out, origins) = turns(&events, "Pat");
        let said: Vec<_> = (out.iter())
            .map(|t| (t.speaker.as_str(), t.text.as_str()))
            .collect();
        // The view keeps a find's markup only when a person said it.
        assert_eq!(said, [("person:Pat", text), ("person:Pat", text)]);
        assert_eq!(origins["agent-a1"].human.as_deref(), Some("Pat"));
    }

    #[test]
    fn a_reviewers_later_edit_goes_in_place_of_the_reply_or_post_it_names() {
        let answer = |file: &str, text: &str| {
            let mut event = reply("A", 5, text, true);
            let Event::Reply { file: name, .. } = &mut event else {
                unreachable!()
            };
            *name = file.into();
            event
        };
        let post = |id: &str, text: &str| Event::Posted {
            id: id.into(),
            at: 8,
            file: format!("{id}.md"),
            text: text.into(),
            by_concierge: true,
        };
        let events = [
            answer("A.md", "_Shown before review._\n\nTests pass; merged."),
            answer("B.md", "_Shown before review._\n\nDocs are up."),
            answer("review-abc.md", "<!-- yoke:quiet -->\n_Reviewer edit: the merge hasn't happened yet_\n\nTests pass; queued to merge.\n\n<!-- yoke:reviews A.md -->"),
            // Flags the reply without replacing it.
            answer("review-def.md", "<!-- yoke:urgent -->\nA reviewer flagged this reply as urgent.\n\n<!-- yoke:reviews B.md -->"),
            post("P1", "_Shown before review._\n\nDeployed."),
            post("review01", "_Reviewer edit: preview only_\n\nDeployed a preview.\n\nReply check for msg-P1."),
        ];
        let (out, _) = turns(&events, "You");
        let said: Vec<_> = out.iter().map(|t| t.text.as_str()).collect();
        assert_eq!(
            said,
            [
                "Docs are up.",
                "Tests pass; queued to merge.",
                "A reviewer flagged this reply as urgent.",
                "Deployed a preview.",
            ]
        );
    }

    #[test]
    fn turns_redact_before_clipping_and_leave_local_events_intact() {
        let token = "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0iL";
        let text = format!("{}{}", "safe ".repeat(1597), token);
        let events = vec![sent("m1", 1000, &text, Author::default(), None)];
        let (out, _) = turns(&events, "You");
        assert!(!out[0].text.contains(&token[..12]));
        assert!(matches!(&events[0], Event::Sent { text: original, .. } if original == &text));
    }

    #[allow(clippy::too_many_arguments)]
    fn agent_chat(
        id: &str,
        at: u64,
        from: &str,
        to: &str,
        text: &str,
        reply_to: Option<&str>,
        is_final: bool,
        activity: Option<crate::chat::AgentActivity>,
    ) -> Event {
        let peer = |name: &str| crate::chat::AgentPeer {
            name: name.into(),
            project: "p".into(),
            mac: None,
            session: false,
            person: false,
        };
        Event::AgentChat {
            id: id.into(),
            at,
            from: peer(from),
            to: peer(to),
            text: text.into(),
            file: None,
            reply_to: reply_to.map(String::from),
            is_final,
            request_hash: None,
            resend_of: None,
            thread: None,
            activity,
            observed: activity
                .is_some_and(|a| {
                    matches!(
                        a,
                        crate::chat::AgentActivity::Hired | crate::chat::AgentActivity::ClockedOut
                    )
                })
                .then_some(true),
        }
    }

    #[test]
    fn agent_conversations_tickets_and_reports_become_agent_turns() {
        use crate::chat::AgentActivity::{ClockedOut, Hired, Report, Ticket};
        let events = vec![
            sent("m1", 1_000, "Ship it at 5%", Author::default(), None),
            agent_chat(
                "a1",
                2_000,
                "Concierge",
                "ranker",
                "Rank fresher pages first",
                None,
                false,
                None,
            ),
            agent_chat(
                "a2",
                3_000,
                "ranker",
                "Concierge",
                "Halfway there",
                Some("a1"),
                false,
                None,
            ),
            agent_chat(
                "a3",
                4_000,
                "ranker",
                "Concierge",
                "Decided: boost is capped at 2x",
                Some("a1"),
                true,
                None,
            ),
            agent_chat(
                "t1",
                5_000,
                "Concierge",
                "tests",
                "Cover the empty query",
                None,
                true,
                Some(Ticket),
            ),
            agent_chat(
                "r1",
                6_000,
                "tests",
                "Concierge",
                "Covered; the empty query returns 400",
                None,
                true,
                Some(Report),
            ),
            agent_chat(
                "h1",
                7_000,
                "Yoke",
                "crawler",
                "A new agent execution joined the project roster.",
                None,
                true,
                Some(Hired),
            ),
            agent_chat(
                "c1",
                8_000,
                "Yoke",
                "crawler",
                "An agent execution left the project roster.",
                None,
                true,
                Some(ClockedOut),
            ),
        ];
        let (t, origins) = turns(&events, "Marcus Webb");
        let got: Vec<(&str, &str)> = t
            .iter()
            .map(|t| (t.speaker.as_str(), t.text.as_str()))
            .collect();
        assert_eq!(
            got,
            vec![
                ("person:Marcus Webb", "Ship it at 5%"),
                ("agent:Concierge", "Rank fresher pages first"),
                ("agent:ranker", "Decided: boost is capped at 2x"),
                ("agent:Concierge", "Cover the empty query"),
                ("agent:tests", "Covered; the empty query returns 400"),
            ]
        );
        let ids: HashSet<&str> = t.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids.len(), t.len(), "every turn keeps its own id");
        assert_eq!(origins[&t[2].id].message, "a3");
        assert_eq!(origins[&t[4].id].at, 6_000);
        assert_eq!(origins[&t[3].id].human, None);
    }

    #[test]
    fn without_agent_chat_sends_no_agent_to_agent_turns() {
        use crate::chat::AgentActivity::Report;
        let events = vec![
            sent("m1", 1_000, "Ship it at 5%", Author::default(), None),
            agent_chat(
                "a1",
                2_000,
                "Concierge",
                "ranker",
                "Rank fresher pages first",
                None,
                false,
                None,
            ),
            agent_chat(
                "r1",
                3_000,
                "ranker",
                "Concierge",
                "Shipped",
                None,
                false,
                Some(Report),
            ),
        ];
        let (t, _) = turns(&without_agent_chat(events), "Marcus Webb");
        let got: Vec<&str> = t.iter().map(|t| t.speaker.as_str()).collect();
        assert_eq!(got, vec!["person:Marcus Webb"]);
    }

    #[test]
    fn a_project_ticked_before_agents_were_sent_reads_only_peoples_chat_until_allowed() {
        let events = || {
            vec![
                sent("m1", 1_000, "Ship it at 5%", Author::default(), None),
                agent_chat(
                    "a1",
                    2_000,
                    "Concierge",
                    "ranker",
                    "Rank fresher pages first",
                    None,
                    false,
                    None,
                ),
            ]
        };
        let speakers = |events: &[Event]| -> Vec<String> {
            turns(events, "Marcus Webb")
                .0
                .into_iter()
                .map(|t| t.speaker)
                .collect()
        };
        let mut config: crate::store::Config =
            serde_json::from_str(r#"{"sparkle_projects":["p"]}"#).unwrap();
        let (sent_now, ask) = config.sparkle_events("p", events());
        assert!(ask);
        assert_eq!(speakers(&sent_now), vec!["person:Marcus Webb"]);
        assert!(config.allow_sparkle_agents("p"));
        let (sent_now, ask) = config.sparkle_events("p", events());
        assert!(!ask);
        assert_eq!(
            speakers(&sent_now),
            vec!["person:Marcus Webb", "agent:Concierge"]
        );
    }

    #[test]
    fn terminal_sessions_have_their_own_cap_and_leave_the_agents_conversation_alone() {
        let mut events = vec![sent("m1", 1, "Ship it", Author::default(), None)];
        for i in 0..80u64 {
            events.push(agent_chat(
                &format!("r{i}"),
                10 + 2 * i,
                "tests",
                "Concierge",
                &format!("report {i}"),
                None,
                true,
                None,
            ));
            events.push(agent_chat(
                &format!("{}{i}", crate::transcripts::ID_PREFIX),
                11 + 2 * i,
                "eng1",
                "",
                &format!("(terminal session)\nline {i}"),
                None,
                true,
                None,
            ));
        }
        let (t, _) = turns(&events, "Marcus Webb");
        let sessions: Vec<&str> = t
            .iter()
            .filter(|t| t.id.starts_with("agent-session-"))
            .map(|t| t.text.as_str())
            .collect();
        assert_eq!(sessions.len(), MAX_SESSION_TURNS);
        assert_eq!(sessions.last(), Some(&"(terminal session)\nline 79"));
        let agents = t
            .iter()
            .filter(|t| t.id.starts_with("agent-") && !t.id.starts_with("agent-session-"))
            .count();
        assert_eq!(
            agents, 80,
            "sessions don't count against the agents' own turns"
        );
        assert!(t.iter().any(|t| t.text == "Ship it"));
    }

    #[test]
    fn a_busy_swarm_keeps_the_peoples_lines_and_its_own_latest_turns() {
        use crate::chat::AgentActivity::Report;
        let mut events = vec![sent(
            "m1",
            1,
            "Keep the boost small",
            Author::default(),
            None,
        )];
        for i in 0..400u64 {
            events.push(agent_chat(
                &format!("r{i}"),
                10 + i,
                "tests",
                "Concierge",
                &format!("report {i}"),
                None,
                true,
                Some(Report),
            ));
        }
        events.push(sent("m2", 1_000, "Ship it", Author::default(), None));
        let (t, _) = turns(&events, "Marcus Webb");
        let agents: Vec<&str> = t
            .iter()
            .filter(|t| t.id.starts_with("agent-"))
            .map(|t| t.text.as_str())
            .collect();
        assert_eq!(agents.len(), MAX_AGENT_TURNS);
        assert_eq!(agents.first(), Some(&"report 300"));
        assert_eq!(agents.last(), Some(&"report 399"));
        let people: Vec<&str> = t
            .iter()
            .filter(|t| t.speaker.starts_with("person:"))
            .map(|t| t.text.as_str())
            .collect();
        assert_eq!(people, vec!["Keep the boost small", "Ship it"]);
    }

    #[test]
    fn yokes_own_note_on_a_record_isnt_sent_and_agent_lines_count_toward_the_allowance() {
        use crate::chat::AgentActivity::Ticket;
        let noted = format!("Cover the empty query{}", crate::chat::OBSERVED_NOTE);
        let events = vec![agent_chat(
            "t1",
            5_000,
            "Concierge",
            "tests",
            &noted,
            None,
            true,
            Some(Ticket),
        )];
        let (t, _) = turns(&events, "Marcus Webb");
        assert_eq!(t[0].text, "Cover the empty query");
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            needed_seconds(dir.path(), "p", &events, "Marcus Webb"),
            Some(3)
        );
    }

    #[test]
    fn a_message_its_sender_deleted_is_not_remembered_but_a_cancelled_one_is() {
        let cancel = |id: &str, deleted| Event::Cancelled {
            id: id.into(),
            at: 3_000,
            deleted,
        };
        let events = vec![
            sent("m1", 1_000, "Keep this", Author::default(), None),
            sent("m2", 2_000, "Delete this", Author::default(), None),
            cancel("m1", false),
            cancel("m2", true),
        ];
        let (t, _) = turns(&events, "Marcus Webb");
        let said: Vec<&str> = t.iter().map(|t| t.text.as_str()).collect();
        assert_eq!(said, ["Keep this"]);
    }

    #[test]
    fn turns_credit_people_and_agents_and_skip_progress_notes() {
        let events = vec![
            sent("m1", 1_000, "Ship it at 5%", Author::default(), None),
            reply("m1", 2_000, "Working on it", false),
            reply("m1", 3_000, "Done.", true),
            sent(
                "m2",
                4_000,
                "Cover the empty query",
                Author::guest("g1", "Lena Ortiz"),
                Some("tests"),
            ),
            reply("m2", 5_000, "Covered.", true),
            Event::Posted {
                id: "o1".into(),
                at: 6_000,
                file: "o1.md".into(),
                text: "Research finished".into(),
                by_concierge: false,
            },
            Event::Cancelled {
                id: "m2".into(),
                at: 7_000,
                deleted: false,
            },
        ];
        let (t, times) = turns(&events, "Marcus Webb");
        let got: Vec<(&str, &str, f64)> = t
            .iter()
            .map(|t| (t.speaker.as_str(), t.text.as_str(), t.start))
            .collect();
        assert_eq!(
            got,
            vec![
                ("person:Marcus Webb", "Ship it at 5%", 0.0),
                ("agent:Concierge", "Done.", 20.0),
                ("person:Lena Ortiz", "Cover the empty query", 40.0),
                ("agent:tests", "Covered.", 60.0),
                ("agent:Concierge", "Research finished", 80.0),
            ]
        );
        assert!(t
            .iter()
            .all(|t| t.is_final && t.channel == "remote" && t.end > t.start));
        assert_eq!(times["sent-m2"].at, 4_000);
    }

    #[test]
    fn completed_cache_needs_no_credential_and_new_content_sizes_its_hold() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(needed_seconds(dir.path(), "p1", &[], "You"), None);
        let events = vec![sent("m1", 1000, "Ten letters", Author::default(), None)];
        assert_eq!(needed_seconds(dir.path(), "p1", &events, "You"), Some(2));
        go(&fake(), dir.path(), &events).unwrap();
        // The pre-chat-metering cache is preserved locally until new input opens a written chat.
        assert_eq!(needed_seconds(dir.path(), "p1", &events, "You"), None);
        assert!(matches!(
            cached(dir.path(), "p1"),
            MemoryState::Ready { notice: None, .. }
        ));
    }

    #[test]
    fn an_idle_written_stream_still_gets_a_small_final_catch_up_lease() {
        let dir = tempfile::tempdir().unwrap();
        let events = vec![sent("m1", 1000, "Hello", Author::default(), None)];
        go(&fake(), dir.path(), &events).unwrap();
        let mut cache = kept(dir.path());
        cache["chat_metered"] = serde_json::json!(true);
        cache["open"]["added_at"] =
            serde_json::json!(crate::chat::now_ms().saturating_sub(IDLE_MS + 1));
        write_json(&dir.path().join("memory/p1.json"), &cache).unwrap();
        assert_eq!(needed_seconds(dir.path(), "p1", &events, "You"), Some(1));
        for failed in [false, true] {
            write_json(&dir.path().join("memory/p1.json"), &cache).unwrap();
            let api = fake();
            api.quiet.set(true);
            api.follow_fails.set(failed.then_some("stream unavailable"));
            go(&api, dir.path(), &events).unwrap();
            assert_eq!(api.followed.borrow().len(), 1);
            assert_eq!(needed_seconds(dir.path(), "p1", &events, "You"), None);
            assert!(kept(dir.path())["open"].is_null());
        }
    }

    #[test]
    fn funded_batches_checkpoint_only_accepted_turns_and_a_pause_preserves_cache() {
        struct Limited(Fake);
        impl Api for Limited {
            fn limit(&self, turns: &[Turn]) -> usize {
                turns.len().min(1)
            }
            fn open(&self, title: &str) -> Result<String, String> {
                self.0.open(title)
            }
            fn add(&self, id: &str, turns: &[Turn]) -> Result<(), String> {
                self.0.add(id, turns)
            }
            fn follow(
                &self,
                id: &str,
                after: Option<&str>,
                wait: Duration,
            ) -> Result<Followed, String> {
                self.0.follow(id, after, wait)
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let api = Limited(fake());
        let events = vec![
            sent("m1", 1000, "First", Author::default(), None),
            sent("m2", 2000, "Second", Author::default(), None),
        ];
        read(&api, dir.path(), "p1", "Chat", &events, "You", WAIT, ON).unwrap();
        assert_eq!(kept(dir.path())["turn_ids"], serde_json::json!(["sent-m1"]));
        let before = kept(dir.path());
        assert!(matches!(
            paused(dir.path(), "p1", "AI Enabled is off."),
            MemoryState::Ready {
                notice: Some(_),
                ..
            }
        ));
        assert_eq!(kept(dir.path()), before);
        read(&api, dir.path(), "p1", "Chat", &events, "You", WAIT, ON).unwrap();
        assert_eq!(api.0.sent_ids(), [["sent-m1"], ["sent-m2"]]);
    }

    #[test]
    fn each_line_names_its_message_and_the_human_behind_it_even_when_an_agent_said_it() {
        let events = vec![
            sent(
                "m1",
                1_000,
                "Ship it",
                Author::guest("g1", "Lena Ortiz"),
                Some("tests"),
            ),
            reply("m1", 2_000, "Shipping at 5%.", true),
            Event::Posted {
                id: "o1".into(),
                at: 3_000,
                file: "o1.md".into(),
                text: "Research finished".into(),
                by_concierge: false,
            },
            sent("m2", 4_000, "Cap it", Author::default(), None),
        ];
        let (_, o) = turns(&events, "Marcus Webb");
        let got = |id: &str| (o[id].message.as_str(), o[id].human.as_deref());
        assert_eq!(got("sent-m1"), ("m1", Some("Lena Ortiz")));
        // The agent's answer is credited to the person who asked for it.
        assert_eq!(got("reply-m1-m1-2000.md"), ("m1", Some("Lena Ortiz")));
        // An agent writing unasked has nobody behind it.
        assert_eq!(got("posted-o1"), ("o1", None));
        // A line with no name is the host's.
        assert_eq!(got("sent-m2"), ("m2", Some("Marcus Webb")));
    }

    #[test]
    fn only_the_latest_turns_are_sent() {
        let events: Vec<Event> = (0..MAX_TURNS as u64 + 5)
            .map(|i| sent(&format!("m{i}"), i, "hi", Author::default(), None))
            .collect();
        let (t, _) = turns(&events, "");
        assert_eq!(t.len(), MAX_TURNS);
        assert_eq!(t[0].id, "sent-m5");
        assert_eq!(t[0].speaker, "person:You");
        assert_eq!(t[0].start, 0.0);
    }

    /// A fake Sparkle: it records what it is sent, and each stretch of a stream brings one
    /// moment, found in line `turn`.
    struct Fake {
        opened: RefCell<u32>,
        /// Each add: the conversation and its lines.
        added: RefCell<Vec<(String, Vec<Turn>)>>,
        /// Each follow: the conversation, the event it continued after, and how long it waited.
        followed: RefCell<Vec<(String, Option<String>, Duration)>>,
        /// The stream says the conversation ended.
        ends: std::cell::Cell<bool>,
        /// Adding lines fails.
        refuses: std::cell::Cell<bool>,
        /// Following the stream fails with this.
        follow_fails: std::cell::Cell<Option<&'static str>>,
        turn: &'static str,
        /// What the moment says.
        says: &'static str,
        /// Sparkle has found nothing yet.
        quiet: std::cell::Cell<bool>,
    }
    fn defined(name: &str, status: &str) -> CustomMoment {
        CustomMoment {
            name: name.into(),
            status: Some(status.into()),
        }
    }

    #[test]
    fn a_custom_kind_counts_only_once_a_live_moment_defines_it() {
        assert_eq!(missing_kinds(&[]), ["memory"]);
        let others = [
            defined("prospective_customer", "live"),
            defined("angry_customer", "live"),
        ];
        assert_eq!(missing_kinds(&others), ["memory"]);
        assert_eq!(missing_kinds(&[defined("memory", "draft")]), ["memory"]);
        assert_eq!(missing_kinds(&[defined("memory", "disabled")]), ["memory"]);
        assert!(missing_kinds(&[defined("memory", "live")]).is_empty());
        for k in CUSTOM_KINDS {
            assert!(
                MOMENT_TYPES.contains(&k),
                "{k} is asked for when a conversation opens"
            );
        }
    }

    #[test]
    fn custom_moments_are_read_across_pages_and_an_unreadable_list_is_an_error() {
        let mut asked = Vec::new();
        let got = custom_pages(|cursor| {
            asked.push(cursor.map(String::from));
            Ok(match cursor {
                // The shape Sparkle answers with, as read from the real API.
                None => serde_json::json!({"items": [{"id": "mdef_1", "name": "angry_customer",
                    "status": "live"}], "page_info": {"end_cursor": "c1",
                    "start_cursor": "c0", "has_next_page": true, "has_previous_page": false}}),
                Some(_) => serde_json::json!({"items": [{"name": "memory", "status": "live"}],
                    "page_info": {"end_cursor": null, "has_next_page": false}}),
            })
        })
        .unwrap();
        assert_eq!(asked, [None, Some("c1".to_string())]);
        assert_eq!(got.len(), 2);
        assert!(missing_kinds(&got).is_empty());
        let no_status = custom_pages(|_| {
            Ok(serde_json::json!({"items": [{"name": "memory"}], "page_info": {}}))
        })
        .unwrap();
        assert_eq!(missing_kinds(&no_status), ["memory"]);
        assert!(custom_pages(|_| Ok(serde_json::json!({"error": "x"}))).is_err());
        let odd =
            custom_pages(|_| Ok(serde_json::json!({"items": [{"id": "mdef_2"}], "page_info": {}})));
        assert!(
            odd.is_err(),
            "a moment it can't read might be the memory one"
        );
    }

    #[test]
    fn a_page_that_keeps_pointing_on_ends_the_read() {
        let mut calls = 0;
        let same = custom_pages(|_| {
            calls += 1;
            Ok(
                serde_json::json!({"items": [], "page_info": {"end_cursor": "c1", "has_next_page": true}}),
            )
        });
        assert!(
            same.is_err(),
            "a list that didn't end can't say what's missing"
        );
        assert_eq!(calls, 2, "a repeated cursor stops it");
        let mut n = 0;
        let fresh = custom_pages(|_| {
            n += 1;
            Ok(
                serde_json::json!({"items": [], "page_info": {"end_cursor": format!("c{n}"), "has_next_page": true}}),
            )
        });
        assert!(fresh.is_err());
        assert_eq!(n, MOMENT_PAGES);
    }

    fn fake() -> Fake {
        Fake {
            opened: RefCell::new(0),
            added: RefCell::new(Vec::new()),
            followed: RefCell::new(Vec::new()),
            ends: std::cell::Cell::new(false),
            refuses: std::cell::Cell::new(false),
            follow_fails: std::cell::Cell::new(None),
            turn: "sent-m1",
            says: "Ship it at 5%",
            quiet: std::cell::Cell::new(false),
        }
    }
    impl Fake {
        fn sent_ids(&self) -> Vec<Vec<String>> {
            self.added
                .borrow()
                .iter()
                .map(|(_, t)| t.iter().map(|t| t.id.clone()).collect())
                .collect()
        }
    }
    impl Api for Fake {
        fn open(&self, _: &str) -> Result<String, String> {
            *self.opened.borrow_mut() += 1;
            Ok(format!("cnv_{}", self.opened.borrow()))
        }
        fn add(&self, id: &str, turns: &[Turn]) -> Result<(), String> {
            if self.refuses.get() {
                return Err("Sparkle answered 409.".into());
            }
            assert!(turns.iter().all(|t| !t.text.is_empty()));
            self.added.borrow_mut().push((id.into(), turns.to_vec()));
            Ok(())
        }
        fn follow(
            &self,
            id: &str,
            after: Option<&str>,
            wait: Duration,
        ) -> Result<Followed, String> {
            self.followed
                .borrow_mut()
                .push((id.into(), after.map(String::from), wait));
            if let Some(e) = self.follow_fails.get() {
                return Err(e.into());
            }
            Ok(Followed {
                moments: if self.quiet.get() {
                    vec![]
                } else {
                    vec![RawMoment {
                        id: "mom_1".into(),
                        kind: "decision".into(),
                        title: Some("Marcus Webb · Ship at 5%".into()),
                        text: self.says.into(),
                        speaker: Speaker {
                            key: "person:Marcus Webb".into(),
                            name: Some("Marcus Webb".into()),
                        },
                        turn_ids: vec![self.turn.into()],
                    }]
                },
                last: (!self.ends.get()).then(|| format!("evt_{}", self.followed.borrow().len())),
                ended: self.ends.get(),
                end_reason: None,
                reset: false,
            })
        }
    }
    #[test]
    fn feedback_survives_stream_replay_restart_and_opt_out() {
        let dir = tempfile::tempdir().unwrap();
        let api = fake();
        let events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
        read(
            &api,
            dir.path(),
            "p-feedback",
            "Search",
            &events,
            "Marcus Webb",
            WAIT,
            ON,
        )
        .unwrap();
        let actions = feedback(dir.path(), "p-feedback", "mom_1", true, None, "Ada", ON).unwrap();
        assert_eq!(actions.len(), 1);
        assert_eq!(
            read(
                &api,
                dir.path(),
                "p-feedback",
                "Search",
                &events,
                "Marcus Webb",
                WAIT,
                ON
            )
            .unwrap()
            .feedback,
            actions
        );
        for state in [
            cached(dir.path(), "p-feedback"),
            paused(dir.path(), "p-feedback", "Paused."),
        ] {
            match state {
                MemoryState::Ready { feedback, .. } => assert_eq!(feedback, actions),
                other => panic!("{other:?}"),
            }
        }
        let rates = noise(dir.path(), &["p-feedback".into()]).rates;
        assert_eq!((rates[0].fires, rates[0].dismissed), (1, 1));
        std::fs::copy(
            dir.path().join("memory/p-feedback.json"),
            dir.path().join("memory/p-feedback2.json"),
        )
        .unwrap();
        let combined = noise(dir.path(), &["p-feedback".into(), "p-feedback2".into()]).rates;
        assert_eq!(
            (combined[0].fires, combined[0].dismissed),
            (2, 2),
            "IDs are unique per project"
        );
        forget(dir.path(), "p-feedback2");
        assert!(feedback(
            dir.path(),
            "p-feedback",
            "mom_1",
            false,
            Some(actions[0].action),
            "Ada",
            ON
        )
        .unwrap()
        .is_empty());
        assert_eq!(
            noise(dir.path(), &["p-feedback".into()]).rates[0].dismissed,
            0
        );
        let kept = read_json::<Cache>(&dir.path().join("memory/p-feedback.json"))
            .unwrap()
            .unwrap();
        assert_eq!(kept.noise.rates()[0].fires, 1);
        forget(dir.path(), "p-feedback");
        assert!(noise(dir.path(), &["p-feedback".into()]).rates.is_empty());
        assert!(feedback(dir.path(), "p-feedback", "mom_1", true, None, "Ada", ON).is_err());
    }

    #[test]
    fn unreadable_history_is_not_replaced_or_reported_as_zero() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("memory/p1.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "not json").unwrap();
        assert!(go(&fake(), dir.path(), &[]).is_err());
        assert_eq!(noise(dir.path(), &["p1".into()]).unavailable, vec!["p1"]);
        assert!(feedback(dir.path(), "p1", "mom_1", true, None, "Ada", ON).is_err());
        assert_eq!(std::fs::read_to_string(path).unwrap(), "not json");
    }

    #[test]
    fn local_counts_do_not_wait_for_streams_and_feedback_is_busy_instead_of_waiting() {
        let dir = tempfile::tempdir().unwrap();
        go(
            &fake(),
            dir.path(),
            &[sent("m1", 5, "Ship it", Author::default(), None)],
        )
        .unwrap();
        std::fs::copy(
            dir.path().join("memory/p1.json"),
            dir.path().join("memory/local_busy.json"),
        )
        .unwrap();
        let held = Reading::take(&dir.path().join("memory/local_busy.json"));
        let (result_tx, result_rx) = std::sync::mpsc::channel();
        let local_dir = dir.path().to_path_buf();
        let worker = std::thread::spawn(move || {
            let rates = noise(&local_dir, &["local_busy".into()]);
            let result = feedback(&local_dir, "local_busy", "mom_1", true, None, "Ada", ON);
            let _ = result_tx.send((rates, result));
        });
        // Release even on regression/timeout, so a blocked worker can finish before asserting.
        let got = result_rx.recv_timeout(Duration::from_secs(10));
        drop(held);
        worker.join().unwrap();
        let (rates, result) = got.expect("local operations waited for the stream lock");
        assert_eq!(rates.rates[0].fires, 1);
        assert!(result.unwrap_err().contains("still reading"));
        std::fs::write(dir.path().join("memory/bad.json"), "bad cache").unwrap();
        let mixed = noise(dir.path(), &["local_busy".into(), "bad".into()]);
        assert_eq!(mixed.rates[0].fires, 1);
        assert_eq!(mixed.unavailable, vec!["bad"]);
    }

    #[test]
    fn opt_out_during_feedback_removes_both_history_and_feedback() {
        let dir = tempfile::tempdir().unwrap();
        let api = fake();
        go(
            &api,
            dir.path(),
            &[sent("m1", 5, "Ship it", Author::default(), None)],
        )
        .unwrap();
        let calls = std::cell::Cell::new(0);
        let still_on = || {
            calls.set(calls.get() + 1);
            calls.get() == 1
        };
        assert!(feedback(dir.path(), "p1", "mom_1", true, None, "Ada", &still_on).is_err());
        assert!(!dir.path().join("memory/p1.json").exists());
    }

    #[test]
    fn a_dismiss_whose_reader_changed_leaves_the_folder_alone() {
        let dir = tempfile::tempdir().unwrap();
        go(
            &fake(),
            dir.path(),
            &[sent("m1", 5, "Ship it", Author::default(), None)],
        )
        .unwrap();
        let path = dir.path().join("memory/p1.json");
        let before = std::fs::read_to_string(&path).unwrap();
        let changed: Holder = &|_| Err("changed".into());
        let r = feedback_held(dir.path(), "p1", "mom_1", true, None, "Ada", ON, changed);
        assert_eq!(r, Err("changed".into()));
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            before,
            "nothing written into the folder it left"
        );
        // Turned off as well: the other person's file still isn't deleted.
        let r = feedback_held(
            dir.path(),
            "p1",
            "mom_1",
            true,
            None,
            "Ada",
            &|| false,
            changed,
        );
        assert_eq!(r, Err("changed".into()));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), before);
        // A hold that lets it through carries the write, and the delete when turned off.
        let calls = std::cell::Cell::new(0);
        let counted: Holder = &|change| {
            calls.set(calls.get() + 1);
            change()
        };
        let r = feedback_held(dir.path(), "p1", "mom_1", true, None, "Ada", ON, counted);
        assert_eq!(r.unwrap().len(), 1);
        assert_eq!(calls.get(), 1);
        assert_ne!(std::fs::read_to_string(&path).unwrap(), before);
        let r = feedback_held(
            dir.path(),
            "p1",
            "mom_1",
            true,
            None,
            "Ada",
            &|| false,
            counted,
        );
        assert!(r.is_err());
        assert_eq!(calls.get(), 2);
        assert!(!path.exists());
    }

    const ON: StillOn = &|| true;
    fn go(api: &Fake, dir: &Path, events: &[Event]) -> Result<Read, String> {
        read(api, dir, "p1", "Search", events, "Marcus Webb", WAIT, ON)
    }
    fn kept(dir: &Path) -> serde_json::Value {
        serde_json::from_str(&std::fs::read_to_string(dir.join("memory/p1.json")).unwrap()).unwrap()
    }

    #[test]
    fn each_line_goes_once_to_the_open_conversation_and_moments_land_at_their_chat_time() {
        let dir = tempfile::tempdir().unwrap();
        let api = fake();
        let mut events = vec![sent(
            "m1",
            1_700_000_000_000,
            "Ship it at 5%",
            Author::default(),
            None,
        )];
        let r = go(&api, dir.path(), &events).unwrap();
        assert_eq!(r.moments[0].at, 1_700_000_000_000);
        assert_eq!(r.moments[0].speaker.name, "Marcus Webb");
        assert!(r.reading, "Sparkle may find more in the line just sent");
        assert_eq!(api.followed.borrow()[0], ("cnv_1".into(), None, WAIT));
        // Nothing new: nothing is sent, and the stream is read on from where it was left.
        let r = go(&api, dir.path(), &events).unwrap();
        assert!(!r.reading);
        assert_eq!(api.sent_ids(), [["sent-m1"]]);
        assert_eq!(
            api.followed.borrow()[1],
            ("cnv_1".into(), Some("evt_1".into()), CATCH_UP)
        );
        assert_eq!(r.moments.len(), 1, "a moment seen again replaces itself");
        // A new line goes alone, to the same conversation, in the next slot.
        events.push(reply("m1", 1_700_000_001_000, "Done.", true));
        go(&api, dir.path(), &events).unwrap();
        assert_eq!(*api.opened.borrow(), 1);
        let added = api.added.borrow();
        assert_eq!(added[1].0, "cnv_1");
        assert_eq!(added[1].1.len(), 1);
        assert_eq!(added[1].1[0].id, "reply-m1-m1-1700000001000.md");
        assert_eq!(added[1].1[0].start, SLOT);
        drop(added);
        forget(dir.path(), "p1");
        assert!(!dir.path().join("memory/p1.json").exists());
    }

    #[test]
    fn agent_conversations_go_once_as_live_turns_of_the_projects_conversation_once_allowed() {
        use crate::chat::AgentActivity::Report;
        let dir = tempfile::tempdir().unwrap();
        let api = fake();
        let events = vec![
            sent("m1", 1_000, "Ship it at 5%", Author::default(), None),
            agent_chat(
                "a1",
                2_000,
                "Concierge",
                "ranker",
                "Rank fresher pages first",
                None,
                false,
                None,
            ),
            agent_chat(
                "r1",
                3_000,
                "ranker",
                "Concierge",
                "Ranked",
                None,
                false,
                Some(Report),
            ),
        ];
        let mut config: crate::store::Config =
            serde_json::from_str(r#"{"sparkle_projects":["p1"]}"#).unwrap();
        let read_as_memory_does = |config: &crate::store::Config| {
            let (events, _) = config.sparkle_events("p1", events.clone());
            go(&api, dir.path(), &events).unwrap();
        };
        // Ticked before agents' conversations were sent: only the chat line goes.
        read_as_memory_does(&config);
        read_as_memory_does(&config);
        assert_eq!(api.sent_ids(), [["sent-m1"]]);
        // Allowed: the agents' lines go once, as turns of the same live conversation, after it.
        assert!(config.allow_sparkle_agents("p1"));
        read_as_memory_does(&config);
        read_as_memory_does(&config);
        assert_eq!(*api.opened.borrow(), 1, "one conversation per project");
        let added = api.added.borrow();
        assert_eq!(added.len(), 2, "each line goes once");
        assert_eq!(added[1].0, "cnv_1");
        let ids: Vec<&str> = added[1].1.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, ["agent-a1", "agent-r1"]);
        assert_eq!(added[1].1[0].speaker, "agent:Concierge");
        assert_eq!(
            added[1].1[0].start, SLOT,
            "the next slot after the chat line"
        );
        assert_eq!(added[1].1[1].start, 2.0 * SLOT);
    }

    /// Sparkle finding, in each conversation, one thing in every line it was sent.
    #[derive(Default)]
    struct Finds {
        /// (conversation, turn id, words)
        said: RefCell<Vec<(String, String, String)>>,
        opened: std::cell::Cell<usize>,
        waits: RefCell<Vec<Duration>>,
        broken: RefCell<Option<String>>,
    }
    impl Api for Finds {
        fn open(&self, _: &str) -> Result<String, String> {
            self.opened.set(self.opened.get() + 1);
            Ok(format!("cnv_{}", self.opened.get()))
        }
        fn add(&self, id: &str, turns: &[Turn]) -> Result<(), String> {
            let lines = turns
                .iter()
                .map(|t| (id.into(), t.id.clone(), t.text.clone()));
            self.said.borrow_mut().extend(lines);
            Ok(())
        }
        fn follow(&self, id: &str, _: Option<&str>, wait: Duration) -> Result<Followed, String> {
            self.waits.borrow_mut().push(wait);
            if self.broken.borrow().as_deref() == Some(id) {
                return Err("Sparkle answered 500.".into());
            }
            let said = self.said.borrow();
            let moments = said.iter().filter(|(c, ..)| c == id);
            Ok(Followed {
                moments: moments
                    .map(|(c, turn, text)| RawMoment {
                        id: format!("{c}/{turn}"),
                        kind: "decision".into(),
                        title: None,
                        text: text.clone(),
                        speaker: Speaker {
                            key: "person:Dan".into(),
                            name: None,
                        },
                        turn_ids: vec![turn.clone()],
                    })
                    .collect(),
                ..Followed::default()
            })
        }
    }
    fn found_in(
        api: &Finds,
        dir: &Path,
        events: &[Event],
        placed: Option<&[(&str, &str)]>,
    ) -> Result<BTreeMap<String, Option<String>>, String> {
        let sources = placed.map(|p| {
            let sharing = crate::room::Sharing {
                from: 0,
                sealed: BTreeMap::new(),
            };
            let view = crate::channels::View {
                channels: vec![],
                placed: (p.iter())
                    .map(|(m, c)| (m.to_string(), c.to_string()))
                    .collect(),
                moved: false,
            };
            sources_in(events, &sharing, &view)
        });
        let got = read_held(
            api,
            dir,
            "p1",
            "Search",
            events,
            "Dan",
            &sources.unwrap_or_default(),
            WAIT,
            ON,
            &|change| change(),
        )?;
        Ok((got.moments.into_iter())
            .map(|m| (m.turn_ids[0].clone(), m.source.map(|s| s.channel)))
            .collect())
    }
    fn channels_of(of: &[(&str, Option<&str>)]) -> BTreeMap<String, Option<String>> {
        (of.iter())
            .map(|(turn, c)| (turn.to_string(), c.map(String::from)))
            .collect()
    }

    #[test]
    fn each_channels_lines_go_to_a_conversation_of_their_own_and_a_find_keeps_its_channel() {
        let dir = tempfile::tempdir().unwrap();
        let api = Finds::default();
        let by = Author::default;
        let post = |id: &str, text: &str| Event::Posted {
            id: id.into(),
            at: 6,
            file: format!("{id}.md"),
            text: text.into(),
            by_concierge: true,
        };
        let events = vec![
            sent("m1", 1, "For everyone", by(), None),
            sent("m2", 2, "Private words", by(), None),
            sent("m3", 3, "Said in Design", by(), None),
            reply("m2", 4, "Private answer", true),
            // An agent's ticket holds the words of the message it is for.
            agent_chat(
                "a1",
                5,
                "Concierge",
                "app",
                "Private words",
                None,
                false,
                None,
            ),
            // An agent's own post in a channel, and one that names none.
            post("p1", "Private post"),
            post("p2", "Post for everyone"),
        ];
        let placed = [("m2", "secret"), ("m3", "design"), ("p1", "secret")];
        let got = found_in(&api, dir.path(), &events, Some(&placed)).unwrap();
        let expected = channels_of(&[
            ("sent-m1", Some("general")),
            ("sent-m2", Some("secret")),
            ("sent-m3", Some("design")),
            ("reply-m2-m2-4.md", Some("secret")),
            ("agent-a1", None),
            ("posted-p1", Some("secret")),
            ("posted-p2", Some("general")),
        ]);
        assert_eq!(got, expected);
        // No conversation holds the lines of two channels, or agents' own beside a channel's.
        let mut lines: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for (c, turn, _) in api.said.borrow().iter() {
            lines.entry(c.clone()).or_default().push(turn.clone());
        }
        let mut lines: Vec<_> = lines.into_values().collect();
        lines.sort();
        assert_eq!(
            lines,
            [
                vec!["agent-a1"],
                vec!["sent-m1", "posted-p2"],
                vec!["sent-m2", "reply-m2-m2-4.md", "posted-p1"],
                vec!["sent-m3"],
            ]
        );
        // Four conversations share the time one had.
        assert_eq!(*api.waits.borrow(), [WAIT / 4; 4]);
        // The next lines go on in their channel's conversation, and nothing goes twice.
        let mut more = events.clone();
        more.push(sent("m4", 7, "More private words", by(), None));
        let placed = [
            ("m2", "secret"),
            ("m3", "design"),
            ("p1", "secret"),
            ("m4", "secret"),
        ];
        let got = found_in(&api, dir.path(), &more, Some(&placed)).unwrap();
        assert_eq!(got["sent-m4"].as_deref(), Some("secret"));
        assert_eq!((api.opened.get(), api.said.borrow().len()), (4, 8));
    }

    #[test]
    fn a_find_in_two_channels_conversations_has_no_channel_from_then_on() {
        let raw = || RawMoment {
            id: "mom_1".into(),
            kind: "decision".into(),
            title: None,
            text: "Ship it".into(),
            speaker: Speaker {
                key: "person:Dan".into(),
                name: None,
            },
            turn_ids: vec![],
        };
        let mut cache = Cache::default();
        let mut found_by = |channel: &str| {
            let source = Source {
                channel: channel.into(),
                since: 0,
                private: false,
            };
            cache.found(vec![raw()], &HashMap::new(), &Some(source));
            cache.moments[0].source.clone().map(|s| s.channel)
        };
        assert_eq!(found_by("secret").as_deref(), Some("secret"));
        assert_eq!(found_by("secret").as_deref(), Some("secret"));
        assert_eq!(found_by("general"), None);
        assert_eq!(found_by("general"), None);
    }

    #[test]
    fn a_find_has_no_channel_when_the_channels_couldnt_be_read() {
        let dir = tempfile::tempdir().unwrap();
        let api = Finds::default();
        let mut events = vec![sent("m1", 1, "Private words", Author::default(), None)];
        let got = found_in(&api, dir.path(), &events, None).unwrap();
        assert_eq!(got, channels_of(&[("sent-m1", None)]));
        // Nor once they can be: what that conversation held is still not known.
        events.push(sent("m2", 2, "For everyone", Author::default(), None));
        let got = found_in(&api, dir.path(), &events, Some(&[("m1", "secret")])).unwrap();
        let expected = channels_of(&[("sent-m1", None), ("sent-m2", Some("general"))]);
        assert_eq!(got, expected);
    }

    #[test]
    fn what_was_found_before_channels_were_kept_apart_has_no_channel() {
        let dir = tempfile::tempdir().unwrap();
        let api = Finds::default();
        // As the version before left it: one conversation, still open, of every channel's lines.
        for turn in ["sent-m1", "sent-m2"] {
            let line = ("cnv_old".into(), turn.into(), "Private words".into());
            api.said.borrow_mut().push(line);
        }
        let old = serde_json::json!({
            "turn_ids": ["sent-m1", "sent-m2"],
            "moments": [{
                "id": "cnv_old/sent-m1", "kind": "decision", "title": null, "text": "Private words",
                "speaker": {"key": "person:Dan", "name": "Dan"}, "at": 1,
                "turn_ids": ["sent-m1"], "message": "m1",
            }],
            "open": {"id": "cnv_old", "last_event": null, "next_slot": 2,
                     "added_at": crate::chat::now_ms()},
        });
        std::fs::create_dir_all(dir.path().join("memory")).unwrap();
        std::fs::write(dir.path().join("memory/p1.json"), old.to_string()).unwrap();
        let events: Vec<Event> = (1..=3)
            .map(|n| sent(&format!("m{n}"), n, "Words", Author::default(), None))
            .collect();
        let got = found_in(&api, dir.path(), &events, Some(&[("m1", "secret")])).unwrap();
        // Its later finds have none either, though the lines they name were said in General.
        let expected = channels_of(&[
            ("sent-m1", None),
            ("sent-m2", None),
            ("sent-m3", Some("general")),
        ]);
        assert_eq!(got, expected);
    }

    #[test]
    fn one_conversation_that_cant_be_followed_loses_nothing_found_in_the_others() {
        let dir = tempfile::tempdir().unwrap();
        let api = Finds::default();
        let events = vec![
            sent("m1", 1, "One", Author::default(), None),
            sent("m2", 2, "Two", Author::default(), None),
        ];
        let placed: &[(&str, &str)] = &[("m2", "secret")];
        *api.broken.borrow_mut() = Some("cnv_1".into());
        assert!(found_in(&api, dir.path(), &events, Some(placed)).is_err());
        assert_eq!(kept(dir.path())["moments"].as_array().unwrap().len(), 1);
        // The next read collects what the other found, in its channel, and sends nothing again.
        *api.broken.borrow_mut() = None;
        let got = found_in(&api, dir.path(), &events, Some(placed)).unwrap();
        let expected = channels_of(&[("sent-m1", Some("general")), ("sent-m2", Some("secret"))]);
        assert_eq!(got, expected);
        assert_eq!(api.said.borrow().len(), 2);
    }

    #[test]
    fn quiet_conversations_share_the_time_one_had() {
        let dir = tempfile::tempdir().unwrap();
        let api = Finds::default();
        let channels = ["a", "b", "c"];
        let events: Vec<Event> = channels
            .iter()
            .map(|c| sent(c, 1, "Words", Author::default(), None))
            .collect();
        let placed = channels.map(|c| (c, c));
        found_in(&api, dir.path(), &events, Some(&placed)).unwrap();
        api.waits.borrow_mut().clear();
        // Read again while open, then once they have been quiet for an hour.
        found_in(&api, dir.path(), &events, Some(&placed)).unwrap();
        let mut old = kept(dir.path());
        for c in channels {
            let of = |o: &serde_json::Value| o[0]["channel"] == c;
            let open = old["channels"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|o| of(o));
            open.unwrap()[1]["added_at"] = (crate::chat::now_ms() - IDLE_MS - 1).into();
        }
        std::fs::write(dir.path().join("memory/p1.json"), old.to_string()).unwrap();
        found_in(&api, dir.path(), &events, Some(&placed)).unwrap();
        assert_eq!(*api.waits.borrow(), [Duration::from_secs(1); 6]);
    }

    #[test]
    fn a_channels_quiet_conversation_is_read_once_more_before_it_goes() {
        let dir = tempfile::tempdir().unwrap();
        let api = Finds::default();
        let events = vec![sent("m1", 1, "One", Author::default(), None)];
        let placed: &[(&str, &str)] = &[("m1", "secret")];
        found_in(&api, dir.path(), &events, Some(placed)).unwrap();
        let late = ("cnv_1".into(), "sent-late".into(), "Found late".into());
        api.said.borrow_mut().push(late);
        let mut old = kept(dir.path());
        old["channels"][0][1]["added_at"] = (crate::chat::now_ms() - IDLE_MS - 1).into();
        std::fs::write(dir.path().join("memory/p1.json"), old.to_string()).unwrap();
        let got = found_in(&api, dir.path(), &events, Some(placed)).unwrap();
        assert_eq!(got["sent-late"].as_deref(), Some("secret"));
        assert!(kept(dir.path()).get("channels").is_none());
    }

    #[test]
    fn a_conversation_sparkle_ended_takes_no_more_lines_and_the_next_line_opens_another() {
        let dir = tempfile::tempdir().unwrap();
        let api = fake();
        api.ends.set(true);
        let mut events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
        let r = go(&api, dir.path(), &events).unwrap();
        assert!(!r.reading, "an ended conversation has sent all it found");
        // Nothing new and nothing open: served from memory/, Sparkle isn't asked.
        assert_eq!(go(&api, dir.path(), &events).unwrap().moments.len(), 1);
        assert_eq!(api.followed.borrow().len(), 1);
        events.push(sent("m2", 9, "And the docs", Author::default(), None));
        go(&api, dir.path(), &events).unwrap();
        assert_eq!(*api.opened.borrow(), 2);
        let added = api.added.borrow();
        assert_eq!((added[1].0.as_str(), added[1].1[0].start), ("cnv_2", 0.0));
    }

    #[test]
    fn a_catch_up_that_fails_serves_what_was_kept_and_a_conversation_sparkle_lost_is_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let api = fake();
        let mut events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
        go(&api, dir.path(), &events).unwrap();
        api.follow_fails.set(Some("Couldn't reach Sparkle (Io)."));
        let r = go(&api, dir.path(), &events).unwrap();
        assert_eq!((r.moments.len(), r.reading), (1, false));
        assert!(
            kept(dir.path()).get("open").is_some(),
            "kept for the next read"
        );
        api.follow_fails.set(Some(GONE));
        assert_eq!(go(&api, dir.path(), &events).unwrap().moments.len(), 1);
        assert!(kept(dir.path()).get("open").is_none());
        api.follow_fails.set(None);
        events.push(sent("m2", 9, "And the docs", Author::default(), None));
        go(&api, dir.path(), &events).unwrap();
        assert_eq!(api.added.borrow()[1].0, "cnv_2");
    }

    #[test]
    fn acknowledged_lines_stay_checkpointed_when_the_stream_is_lost() {
        let dir = tempfile::tempdir().unwrap();
        let api = fake();
        let mut events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
        go(&api, dir.path(), &events).unwrap();
        events.push(sent("m2", 9, "And the docs", Author::default(), None));
        api.follow_fails.set(Some("Couldn't reach Sparkle (Io)."));
        assert!(go(&api, dir.path(), &events).is_err());
        assert!(kept(dir.path()).get("open").is_some());
        events.push(sent("m3", 12, "And the notes", Author::default(), None));
        api.follow_fails.set(Some(GONE));
        assert!(go(&api, dir.path(), &events).is_err());
        assert_eq!(api.sent_ids(), [["sent-m1"], ["sent-m2"], ["sent-m3"]]);
        assert!(kept(dir.path()).get("open").is_none());
        drop(api);

        // A fresh client reads only the checkpoint left on disk.
        let api = fake();
        let resumed = go(&api, dir.path(), &events).unwrap();
        assert!(!resumed.reading);
        assert_eq!(resumed.moments.len(), 1);
        assert!(
            api.sent_ids().is_empty(),
            "acknowledged turns must not be metered again"
        );
        assert_eq!(*api.opened.borrow(), 0);
        events.push(sent("m4", 15, "A new decision", Author::default(), None));
        go(&api, dir.path(), &events).unwrap();
        assert_eq!(*api.opened.borrow(), 1);
        assert_eq!(api.sent_ids(), [["sent-m4"]]);
    }

    #[test]
    fn a_moment_sent_again_after_its_lines_scrolled_out_keeps_its_credit() {
        let dir = tempfile::tempdir().unwrap();
        let mut api = fake();
        let events = vec![sent(
            "m1",
            1_000,
            "Ship it",
            Author::guest("g1", "Lena Ortiz"),
            None,
        )];
        go(&api, dir.path(), &events).unwrap();
        api.turn = "a-line-that-scrolled-out";
        api.says = "Ship it at 10%";
        let later = vec![sent("m2", 9_000, "And the docs", Author::default(), None)];
        let m = go(&api, dir.path(), &later).unwrap().moments;
        assert_eq!(
            (m[0].human.as_deref(), m[0].message.as_deref(), m[0].at),
            (Some("Lena Ortiz"), Some("m1"), 1_000)
        );
        assert_eq!(m[0].text, "Ship it at 10%", "Sparkle's revision is taken");
    }

    #[test]
    fn what_sparkle_found_after_the_last_read_is_collected_before_an_idle_conversation_goes() {
        for with_new_line in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let api = fake();
            api.quiet.set(true);
            let mut events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
            assert!(go(&api, dir.path(), &events).unwrap().moments.is_empty());
            let mut old = kept(dir.path());
            old["open"]["added_at"] = (crate::chat::now_ms() - IDLE_MS - 1).into();
            std::fs::write(dir.path().join("memory/p1.json"), old.to_string()).unwrap();
            api.quiet.set(false);
            if with_new_line {
                events.push(sent("m2", 9, "And the docs", Author::default(), None));
            }
            let r = go(&api, dir.path(), &events).unwrap();
            assert_eq!(r.moments.len(), 1, "with a new line: {with_new_line}");
            let followed = api.followed.borrow();
            assert_eq!(
                followed[1],
                ("cnv_1".into(), Some("evt_1".into()), CATCH_UP)
            );
            let sent = api.sent_ids();
            assert_eq!(sent.len(), 1 + with_new_line as usize, "no line goes twice");
        }
    }

    #[test]
    fn a_conversation_quiet_for_an_hour_is_taken_as_over() {
        let dir = tempfile::tempdir().unwrap();
        let api = fake();
        let mut events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
        go(&api, dir.path(), &events).unwrap();
        let mut old = kept(dir.path());
        old["open"]["added_at"] = (crate::chat::now_ms() - IDLE_MS - 1).into();
        std::fs::write(dir.path().join("memory/p1.json"), old.to_string()).unwrap();
        events.push(sent("m2", 9, "And the docs", Author::default(), None));
        go(&api, dir.path(), &events).unwrap();
        assert_eq!(*api.opened.borrow(), 2);
        assert_eq!(api.added.borrow()[1].0, "cnv_2");
    }

    #[test]
    fn lines_a_kept_conversation_refuses_go_to_a_new_one_next_time() {
        let dir = tempfile::tempdir().unwrap();
        let api = fake();
        let mut events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
        go(&api, dir.path(), &events).unwrap();
        api.refuses.set(true);
        events.push(sent("m2", 9, "And the docs", Author::default(), None));
        assert!(go(&api, dir.path(), &events).is_err());
        assert!(kept(dir.path()).get("open").is_none());
        api.refuses.set(false);
        go(&api, dir.path(), &events).unwrap();
        assert_eq!(*api.opened.borrow(), 2);
        assert_eq!(api.sent_ids(), [vec!["sent-m1"], vec!["sent-m2"]]);
    }

    #[test]
    fn a_new_conversation_whose_first_lines_failed_is_used_again_not_opened_twice() {
        let dir = tempfile::tempdir().unwrap();
        let api = fake();
        api.refuses.set(true);
        let events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
        assert!(go(&api, dir.path(), &events).is_err());
        api.refuses.set(false);
        go(&api, dir.path(), &events).unwrap();
        assert_eq!(*api.opened.borrow(), 1);
        assert_eq!(api.sent_ids(), [["sent-m1"]]);
    }

    #[test]
    fn a_moment_carries_its_human_and_message_and_a_read_kept_from_before_gets_them() {
        let dir = tempfile::tempdir().unwrap();
        let mut api = fake();
        api.turn = "reply-m1-m1-2000.md";
        api.ends.set(true);
        let events = vec![
            sent(
                "m1",
                1_000,
                "Ship it at 5%",
                Author::guest("g1", "Lena Ortiz"),
                Some("ranker"),
            ),
            reply("m1", 2_000, "Shipping at 5%.", true),
        ];
        let m = go(&api, dir.path(), &events).unwrap().moments;
        assert_eq!(
            (m[0].human.as_deref(), m[0].message.as_deref(), m[0].at),
            (Some("Lena Ortiz"), Some("m1"), 2_000)
        );
        // A cache written before moments carried them: credited on the next read, and kept.
        let path = dir.path().join("memory/p1.json");
        let mut old = kept(dir.path());
        for m in old["moments"].as_array_mut().unwrap() {
            m.as_object_mut().unwrap().remove("human");
            m.as_object_mut().unwrap().remove("message");
        }
        std::fs::write(&path, old.to_string()).unwrap();
        let m = go(&api, dir.path(), &events).unwrap().moments;
        assert_eq!(
            (m[0].human.as_deref(), m[0].message.as_deref()),
            (Some("Lena Ortiz"), Some("m1"))
        );
        assert_eq!(
            api.added.borrow().len(),
            1,
            "served from memory/, not sent again"
        );
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("Lena Ortiz"));
    }

    #[test]
    fn a_project_unticked_during_a_read_keeps_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let api = fake();
        let events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
        let off: StillOn = &|| false;
        assert!(read(&api, dir.path(), "p1", "Search", &events, "", WAIT, off).is_err());
        assert!(!dir.path().join("memory/p1.json").exists());
        assert!(api.added.borrow().is_empty());
    }

    #[test]
    fn a_moment_whose_turns_are_unknown_lands_at_the_latest_turn_not_1970() {
        let dir = tempfile::tempdir().unwrap();
        let api = Fake {
            turn: "a-turn-yoke-never-sent",
            ..fake()
        };
        let events = vec![
            sent("m1", 5_000, "a", Author::default(), None),
            sent("m2", 9_000, "b", Author::default(), None),
        ];
        assert_eq!(go(&api, dir.path(), &events).unwrap().moments[0].at, 9_000);
    }

    #[test]
    fn a_read_waiting_for_the_project_sends_nothing_once_the_project_is_turned_off() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        let dir = tempfile::tempdir().unwrap();
        let on = Arc::new(AtomicBool::new(true));
        // Another read of the project holds its slot, so this one waits in line.
        let busy = Reading::take(&dir.path().join("memory/p-queued.json"));
        let (d, flag) = (dir.path().to_path_buf(), Arc::clone(&on));
        let (started, waiting) = std::sync::mpsc::channel();
        let queued = std::thread::spawn(move || {
            let api = fake();
            let events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
            let still_on = || flag.load(Ordering::SeqCst);
            started.send(()).unwrap();
            let r = read(&api, &d, "p-queued", "Search", &events, "", WAIT, &still_on);
            let asked = *api.opened.borrow() as usize + api.added.borrow().len();
            (r.is_err(), asked)
        });
        // The read has started while the project was on, and is waiting in line (the slot is
        // polled every 200 ms) when the project is turned off; then the slot frees up.
        waiting.recv().unwrap();
        std::thread::sleep(Duration::from_millis(500));
        on.store(false, Ordering::SeqCst);
        drop(busy);
        let (failed, asked) = queued.join().unwrap();
        assert_eq!(
            asked, 0,
            "nothing may go to Sparkle after the project is turned off"
        );
        assert!(failed);
        assert!(!dir.path().join("memory/p-queued.json").exists());
    }

    #[test]
    fn a_read_whose_reader_changed_sends_nothing_and_leaves_the_folder_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("memory/p1.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, r#"{"turn_ids":[],"moments":[]}"#).unwrap();
        let api = fake();
        let events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
        let changed: Holder = &|_| Err("changed".into());
        let r = read_held(
            &api,
            dir.path(),
            "p1",
            "Search",
            &events,
            "",
            &Sources::new(),
            WAIT,
            &|| true,
            changed,
        );
        assert_eq!(r.map(|_| ()), Err("changed".into()));
        assert_eq!(*api.opened.borrow() as usize + api.added.borrow().len(), 0);
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            r#"{"turn_ids":[],"moments":[]}"#,
            "nothing written into, or deleted from, the folder it left"
        );
        // Turned off while changed: the other person's file still isn't touched.
        let r = read_held(
            &api,
            dir.path(),
            "p1",
            "Search",
            &events,
            "",
            &Sources::new(),
            WAIT,
            &|| false,
            changed,
        );
        assert!(r.is_err());
        assert!(path.exists());
        // Changed after the lines went but before they were kept: still nothing written.
        let calls = std::cell::Cell::new(0);
        let late: Holder = &|change| {
            calls.set(calls.get() + 1);
            if calls.get() == 1 {
                change()
            } else {
                Err("changed".into())
            }
        };
        let r = read_held(
            &api,
            dir.path(),
            "p1",
            "Search",
            &events,
            "",
            &Sources::new(),
            Duration::ZERO,
            &|| true,
            late,
        );
        assert_eq!(r.map(|_| ()), Err("changed".into()));
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            r#"{"turn_ids":[],"moments":[]}"#
        );
    }

    #[test]
    fn a_read_of_the_same_project_name_in_another_data_dir_does_not_wait() {
        let held = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        // A read of "p-shared" under one data directory holds its slot.
        let _busy = Reading::take(&held.path().join("memory/p-shared.json"));
        let d = other.path().to_path_buf();
        let (done, finished) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let api = fake();
            let events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
            let r = read(&api, &d, "p-shared", "Search", &events, "", WAIT, &|| true);
            done.send(r.is_ok()).unwrap();
        });
        let ok = finished
            .recv_timeout(Duration::from_secs(10))
            .expect("a read under another data directory must not wait for this one");
        assert!(ok);
    }

    #[test]
    fn an_untick_that_lands_during_the_write_still_keeps_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let calls = std::cell::Cell::new(0);
        let flips: StillOn = &|| {
            calls.set(calls.get() + 1);
            calls.get() == 1
        };
        let events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
        assert!(read(
            &fake(),
            dir.path(),
            "p1",
            "Search",
            &events,
            "",
            WAIT,
            flips
        )
        .is_err());
        assert!(!dir.path().join("memory/p1.json").exists());
    }

    #[test]
    fn lines_read_before_they_were_sent_live_are_not_sent_again() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("memory")).unwrap();
        std::fs::write(
            dir.path().join("memory/p1.json"),
            r#"{"turn_ids":["sent-m1"],"moments":[]}"#,
        )
        .unwrap();
        let api = fake();
        let events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
        assert!(go(&api, dir.path(), &events).unwrap().moments.is_empty());
        assert_eq!(*api.opened.borrow(), 0);
        assert!(api.followed.borrow().is_empty());
    }

    #[test]
    fn an_import_from_before_that_never_finished_sends_its_lines_again_live() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("memory")).unwrap();
        std::fs::write(
            dir.path().join("memory/p1.json"),
            r#"{"turn_ids":["sent-m1"],"pending":"cnv_old","moments":[]}"#,
        )
        .unwrap();
        let api = fake();
        let events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
        go(&api, dir.path(), &events).unwrap();
        assert_eq!(api.sent_ids(), [["sent-m1"]]);
        assert!(kept(dir.path()).get("pending").is_none());
    }

    #[test]
    fn an_empty_chat_sends_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let api = fake();
        assert!(go(&api, dir.path(), &[]).unwrap().moments.is_empty());
        assert_eq!(*api.opened.borrow(), 0);
    }

    #[test]
    fn only_sparkle_shaped_conversation_ids_go_in_a_path() {
        assert!(conversation_id("cnv_2jxsy8cc8v0348asy6t1"));
        assert!(!conversation_id("../me"));
        assert!(!conversation_id(""));
    }
}
