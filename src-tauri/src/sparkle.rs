//! The Memory view's source: a project's chat, sent to Sparkle's classifier (sparkle.ai)
//! only for projects the person opted in from Settings, read back as decisions, memories
//! and actions. The API key lives in the Keychain; results are kept in plain files under
//! `memory/` so the view opens without another call until the chat changes.

use crate::chat::Event;
use crate::store::{read_json, write_json};
use security_framework::passwords;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const BASE: &str = "https://api.sparkle.ai/public/v1";
const KEYCHAIN_SERVICE: &str = "is.yoke.app.sparkle";
const KEYCHAIN_ACCOUNT: &str = "api-key";
/// errSecItemNotFound.
const NOT_FOUND: i32 = -25300;

/// Only the latest turns go: Sparkle meters an import by the span of its turn times.
pub const MAX_TURNS: usize = 300;
/// Seconds between turns as sent. Chat times can span weeks; Sparkle only needs order and
/// enough quiet between turns for its timing rules, so each turn gets its own slot.
const SLOT: f64 = 20.0;
/// Longest text of one turn, in characters.
const MAX_TEXT: usize = 8000;
/// How long one read waits for Sparkle to finish an import; a later read picks the same import up.
pub const WAIT: Duration = Duration::from_secs(90);
/// One read per project at a time, so two views or a retry never import the same chat twice.
static READING: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// Holds `project`'s read slot until dropped.
pub(crate) struct Reading<'a>(&'a str);

impl<'a> Reading<'a> {
    pub(crate) fn take(project: &'a str) -> Reading<'a> {
        loop {
            let mut busy = READING.lock().unwrap_or_else(|e| e.into_inner());
            if !busy.iter().any(|p| p == project) {
                busy.push(project.to_string());
                return Reading(project);
            }
            drop(busy);
            std::thread::sleep(Duration::from_millis(200));
        }
    }
}

impl Drop for Reading<'_> {
    fn drop(&mut self) {
        READING
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|p| p != self.0);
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Turn {
    pub id: String,
    #[serde(rename = "final")]
    pub is_final: bool,
    pub speaker: String,
    pub name: String,
    pub channel: String,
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
    /// Opted in, but no API key is saved.
    NoKey,
    Error {
        message: String,
    },
    Ready {
        moments: Vec<Moment>,
        /// Kinds Sparkle can't find for this key's organization: it defines no live moment for them.
        missing: Vec<String>,
    },
}

/// One project's last read, kept in `memory/<project>.json`.
#[derive(Debug, Default, Serialize, Deserialize)]
struct Cache {
    /// The turns it was read from, by id, so a changed chat is read again.
    turn_ids: Vec<String>,
    /// An import of these turns Sparkle hadn't finished, to wait on instead of importing again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending: Option<String>,
    moments: Vec<Moment>,
}

/// Where a turn came from in the chat: its time (epoch ms), its Yoke message, and the human
/// behind it (the person who said it, or whose message an agent answered).
#[derive(Debug, Clone, PartialEq)]
pub struct Origin {
    pub at: u64,
    pub message: String,
    pub human: Option<String>,
}

/// A thread's turns, oldest first, keyed `person:<name>` or `agent:<name>`, with each
/// turn's origin by id. `host` names the Mac's own person.
pub fn turns(events: &[Event], host: &str) -> (Vec<Turn>, HashMap<String, Origin>) {
    all_turns(events, host, MAX_TURNS)
}

pub(crate) fn all_turns(
    events: &[Event],
    host: &str,
    limit: usize,
) -> (Vec<Turn>, HashMap<String, Origin>) {
    let host = if host.trim().is_empty() {
        "You"
    } else {
        host.trim()
    };
    let mut cooks: HashMap<&str, &str> = HashMap::new();
    // Who sent each message, for the agents' answers to it.
    let mut asked: HashMap<&str, String> = HashMap::new();
    // (turn id, speaker key, text, time, message, human)
    let mut said: Vec<(String, String, String, u64, String, Option<String>)> = Vec::new();
    for e in events {
        match e {
            Event::Sent {
                id,
                at,
                text,
                cook,
                author,
                ..
            } => {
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
                said.push((
                    format!("sent-{id}"),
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
                ..
            } => {
                let who = cooks.get(id.as_str()).copied().unwrap_or("Concierge");
                said.push((
                    format!("reply-{id}-{file}"),
                    format!("agent:{who}"),
                    text.clone(),
                    *at,
                    id.clone(),
                    asked.get(id.as_str()).cloned(),
                ));
            }
            Event::Posted { id, at, text, .. } => {
                said.push((
                    format!("posted-{id}"),
                    "agent:Concierge".into(),
                    text.clone(),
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
                said.push((tid, key, text.clone(), *at, id.clone(), human));
            }
            _ => {}
        }
    }
    said.retain(|(_, _, t, ..)| !t.trim().is_empty());
    let skip = said.len().saturating_sub(limit);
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
                channel: "remote".into(),
                start,
                end: start + SLOT / 2.0,
                text: crate::secrets::redact(&text)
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
            }
        })
        .collect()
}

/// Sparkle's API, as the Memory view uses it.
pub trait Api {
    /// Import `turns`; the new conversation's id.
    fn import(&self, title: &str, turns: &[Turn]) -> Result<String, String>;
    /// Whether the conversation has been read to the end.
    fn ended(&self, conversation: &str) -> Result<bool, String>;
    fn moments(&self, conversation: &str) -> Result<Vec<RawMoment>, String>;
}

/// Whether a read may still keep what it got: the person can untick the project meanwhile.
pub type StillOn<'a> = &'a dyn Fn() -> bool;

/// The project's moments: from the cache while the chat is unchanged, else read again. An
/// import that outlasts `wait` is kept as pending, and the next read waits on it instead.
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
) -> Result<Vec<Moment>, String> {
    let _one = Reading::take(project);
    let (turns, origins) = turns(events, host);
    let path = dir.join("memory").join(format!("{project}.json"));
    let ids: Vec<String> = turns.iter().map(|t| t.id.clone()).collect();
    let cached = read_json::<Cache>(&path)
        .ok()
        .flatten()
        .filter(|c| c.turn_ids == ids);
    // Turned off: what was kept goes, and the read ends.
    let off = || -> Result<(), String> {
        forget(dir, project);
        Err("Memory was turned off for this project.".into())
    };
    let keep = |c: &Cache| -> Result<(), String> {
        if still_on() {
            write_json(&path, c).map_err(|e| e.to_string())?;
        }
        // Checked again after the write: an untick can land while it is being made.
        if still_on() {
            Ok(())
        } else {
            off()
        }
    };
    let resumed = matches!(
        cached,
        Some(Cache {
            pending: Some(_),
            ..
        })
    );
    let conv = match cached {
        Some(Cache {
            pending: None,
            mut moments,
            ..
        }) => {
            // A read kept from before moments carried their human is credited now, and kept so.
            // Only when that changes something: a moment whose lines have scrolled out stays untraced.
            let mut changed = false;
            for m in moments.iter_mut().filter(|m| m.message.is_none()) {
                if let Some(o) = first_origin(&m.turn_ids, &origins) {
                    m.human = o.human.clone();
                    m.message = Some(o.message.clone());
                    changed = true;
                }
            }
            if changed {
                keep(&Cache {
                    turn_ids: ids,
                    pending: None,
                    moments: moments.clone(),
                })?;
            }
            return Ok(moments);
        }
        Some(Cache {
            pending: Some(conv),
            ..
        }) => conv,
        None if turns.is_empty() => return Ok(Vec::new()),
        None => {
            // The read may have waited for the project's slot: turned off meanwhile, nothing goes.
            // An untick between this check and the upload can still let one upload through.
            if !still_on() {
                off()?;
            }
            let conv = api.import(title, &turns)?;
            keep(&Cache {
                turn_ids: ids.clone(),
                pending: Some(conv.clone()),
                moments: Vec::new(),
            })?;
            conv
        }
    };
    let finish = || -> Result<Vec<RawMoment>, String> {
        let started = Instant::now();
        while !api.ended(&conv)? {
            if started.elapsed() >= wait {
                return Err("Sparkle is still reading this chat. Try again in a minute.".into());
            }
            std::thread::sleep(Duration::from_secs(2));
        }
        api.moments(&conv)
    };
    let raw = finish().inspect_err(|e| {
        // A kept import Sparkle no longer has is dropped, so the next read sends the chat again;
        // any other failure keeps it, to be waited on again.
        if resumed && e == GONE {
            let _ = std::fs::remove_file(&path);
        }
    })?;
    let moments = place(raw, &origins);
    keep(&Cache {
        turn_ids: ids,
        pending: None,
        moments: moments.clone(),
    })?;
    Ok(moments)
}

/// Forget a project's kept moments (when it is opted out).
pub fn forget(dir: &Path, project: &str) {
    let _ = std::fs::remove_file(dir.join("memory").join(format!("{project}.json")));
    let _ = std::fs::remove_file(dir.join("memory").join(format!("{project}.live.json")));
}

/// Whether a key is saved, without reading the secret itself.
pub fn has_key() -> bool {
    use security_framework::item::{ItemClass, ItemSearchOptions};
    match ItemSearchOptions::new()
        .class(ItemClass::generic_password())
        .service(KEYCHAIN_SERVICE)
        .account(KEYCHAIN_ACCOUNT)
        .load_attributes(true)
        .search()
    {
        Ok(r) => !r.is_empty(),
        Err(e) if e.code() == NOT_FOUND => false,
        Err(e) => {
            eprintln!("yoke: Sparkle key lookup failed ({})", e.code());
            false
        }
    }
}

pub fn key() -> Result<Option<String>, String> {
    match passwords::get_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
        Ok(b) => String::from_utf8(b)
            .map(Some)
            .map_err(|_| "the Keychain item isn't text".into()),
        Err(e) if e.code() == NOT_FOUND => Ok(None),
        Err(e) => Err(format!("Keychain read failed ({})", e.code())),
    }
}

/// Save the key, or clear it when `key` is empty.
pub fn set_key(key: &str) -> Result<(), String> {
    let key = key.trim();
    if key.is_empty() {
        return match passwords::delete_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT) {
            Err(e) if e.code() != NOT_FOUND => {
                Err(format!("Keychain delete failed ({})", e.code()))
            }
            _ => Ok(()),
        };
    }
    if !(key.starts_with("spk_test_") || key.starts_with("spk_live_")) {
        return Err("That isn't a Sparkle API key: they start with spk_test_ or spk_live_.".into());
    }
    passwords::set_generic_password(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, key.as_bytes())
        .map_err(|e| format!("Keychain write failed ({})", e.code()))
}

/// Sparkle over HTTPS with the saved key.
pub struct Http {
    key: String,
    agent: ureq::Agent,
}

impl Http {
    pub fn new(key: String) -> Http {
        Http {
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
        custom_pages(|cursor| {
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

/// A failure in words a person can act on; never the response body, which could echo the request.
pub(crate) fn why(e: ureq::Error) -> String {
    match e {
        ureq::Error::Status(404 | 410, _) => GONE.into(),
        ureq::Error::Status(401 | 403, _) => {
            "Sparkle refused the API key. Check it in Settings.".into()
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

// Screen user-authored fields. Protocol IDs must stay stable so returned moments
// still map to their local turns; random IDs can resemble high-entropy secrets.
pub(crate) fn import_body(title: &str, turns: &[Turn]) -> serde_json::Value {
    let safe_turns: Vec<serde_json::Value> = turns
        .iter()
        .map(|turn| {
            let mut value = serde_json::to_value(turn).expect("a turn serializes");
            for field in ["text", "name", "speaker"] {
                if let Some(text) = value[field].as_str() {
                    value[field] = crate::secrets::redact(text).into();
                }
            }
            value
        })
        .collect();
    serde_json::json!({ "title": crate::secrets::redact(title), "turns": safe_turns, "moment_types": MOMENT_TYPES, "metadata": { "source": "yoke" } })
}

impl Api for Http {
    fn import(&self, title: &str, turns: &[Turn]) -> Result<String, String> {
        let body = import_body(title, turns);
        let v: serde_json::Value = self
            .agent
            .post(&format!("{BASE}/conversations/import"))
            .set("X-API-Key", &self.key)
            .set("Idempotency-Key", &crate::store::new_id())
            .send_json(body)
            .map_err(why)?
            .into_json()
            .map_err(|e| format!("Sparkle sent something unexpected ({e})"))?;
        v.pointer("/conversation/id")
            .and_then(|i| i.as_str())
            .filter(|i| conversation_id(i))
            .map(String::from)
            .ok_or_else(|| "Sparkle didn't return a conversation.".into())
    }

    fn ended(&self, conversation: &str) -> Result<bool, String> {
        Ok(ended(
            &self.get(&format!("/conversations/{conversation}"), &[])?,
        ))
    }

    fn moments(&self, conversation: &str) -> Result<Vec<RawMoment>, String> {
        let mut all = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let mut query = vec![("limit", "100")];
            if let Some(c) = &cursor {
                query.push(("cursor", c));
            }
            let (items, next) =
                page(&self.get(&format!("/conversations/{conversation}/moments"), &query)?)?;
            all.extend(items);
            match next {
                Some(c) => cursor = Some(c),
                None => return Ok(all),
            }
        }
    }
}

/// Whether a conversation Sparkle sent (`GET /conversations/{id}`) has been read to the end.
/// Sparkle puts `status` at the top; an object under `conversation` is read too.
fn ended(v: &serde_json::Value) -> bool {
    v.get("status")
        .or_else(|| v.pointer("/conversation/status"))
        .and_then(|s| s.as_str())
        == Some("ended")
}

/// One page of moments, and the cursor for the next page when there is one.
fn page(v: &serde_json::Value) -> Result<(Vec<RawMoment>, Option<String>), String> {
    let items: Vec<RawMoment> = serde_json::from_value(v.get("items").cloned().unwrap_or_default())
        .map_err(|e| format!("Sparkle sent something unexpected ({e})"))?;
    let more = v
        .pointer("/page_info/has_next_page")
        .and_then(|b| b.as_bool())
        .unwrap_or(false);
    let cursor = v
        .pointer("/page_info/end_cursor")
        .and_then(|c| c.as_str())
        .map(String::from);
    Ok((items, cursor.filter(|_| more)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::Author;
    use std::cell::RefCell;

    fn sent(id: &str, at: u64, text: &str, author: Author, cook: Option<&str>) -> Event {
        Event::Sent {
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
            text: text.into(),
        }
    }

    #[test]
    fn import_payload_screens_names_and_text_without_changing_local_turns() {
        let key = format!("spk_live_{}", "a".repeat(40));
        let events = vec![sent("m1", 1000, &key, Author::default(), None)];
        let (mut out, _) = turns(&events, &key);
        out[0].text = key.clone();
        out[0].id = "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0iL".into();
        let body = import_body(&key, &out);
        assert!(!body.to_string().contains(&key));
        assert_eq!(body["title"], crate::secrets::MARKER);
        assert_eq!(body["turns"][0]["id"], out[0].id);
        assert_eq!(body["turns"][0]["text"], crate::secrets::MARKER);
        assert_eq!(out[0].text, key);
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
            },
            Event::Cancelled {
                id: "m2".into(),
                at: 7_000,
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

    struct Fake {
        imports: RefCell<u32>,
        done: std::cell::Cell<bool>,
        turn: &'static str,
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
            assert!(MOMENT_TYPES.contains(&k), "{k} is asked for on import");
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
            imports: RefCell::new(0),
            done: std::cell::Cell::new(true),
            turn: "sent-m1",
        }
    }
    impl Api for Fake {
        fn import(&self, _: &str, turns: &[Turn]) -> Result<String, String> {
            *self.imports.borrow_mut() += 1;
            assert!(turns.iter().all(|t| !t.text.is_empty()));
            Ok("cnv_1".into())
        }
        fn ended(&self, _: &str) -> Result<bool, String> {
            Ok(self.done.get())
        }
        fn moments(&self, _: &str) -> Result<Vec<RawMoment>, String> {
            Ok(vec![RawMoment {
                id: "mom_1".into(),
                kind: "decision".into(),
                title: Some("Marcus Webb · Ship at 5%".into()),
                text: "Ship it at 5%".into(),
                speaker: Speaker {
                    key: "person:Marcus Webb".into(),
                    name: Some("Marcus Webb".into()),
                },
                turn_ids: vec![self.turn.into()],
            }])
        }
    }
    const ON: StillOn = &|| true;
    fn go(api: &Fake, dir: &Path, events: &[Event]) -> Result<Vec<Moment>, String> {
        read(api, dir, "p1", "Search", events, "Marcus Webb", WAIT, ON)
    }

    #[test]
    fn moments_land_at_their_turns_chat_time_and_are_read_again_only_when_the_chat_changes() {
        let dir = tempfile::tempdir().unwrap();
        let api = fake();
        let mut events = vec![sent(
            "m1",
            1_700_000_000_000,
            "Ship it at 5%",
            Author::default(),
            None,
        )];
        let m = go(&api, dir.path(), &events).unwrap();
        assert_eq!(m[0].at, 1_700_000_000_000);
        assert_eq!(m[0].speaker.name, "Marcus Webb");
        go(&api, dir.path(), &events).unwrap();
        assert_eq!(
            *api.imports.borrow(),
            1,
            "an unchanged chat is served from memory/"
        );
        events.push(reply("m1", 1_700_000_001_000, "Done.", true));
        go(&api, dir.path(), &events).unwrap();
        assert_eq!(*api.imports.borrow(), 2);
        forget(dir.path(), "p1");
        assert!(!dir.path().join("memory/p1.json").exists());
    }

    #[test]
    fn a_moment_carries_its_human_and_message_and_a_read_kept_from_before_gets_them() {
        let dir = tempfile::tempdir().unwrap();
        let mut api = fake();
        api.turn = "reply-m1-m1-2000.md";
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
        let m = go(&api, dir.path(), &events).unwrap();
        assert_eq!(
            (m[0].human.as_deref(), m[0].message.as_deref(), m[0].at),
            (Some("Lena Ortiz"), Some("m1"), 2_000)
        );
        // A cache written before moments carried them: credited on the next read, and kept.
        let path = dir.path().join("memory/p1.json");
        let mut old: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        for m in old["moments"].as_array_mut().unwrap() {
            m.as_object_mut().unwrap().remove("human");
            m.as_object_mut().unwrap().remove("message");
        }
        std::fs::write(&path, old.to_string()).unwrap();
        let m = go(&api, dir.path(), &events).unwrap();
        assert_eq!(
            (m[0].human.as_deref(), m[0].message.as_deref()),
            (Some("Lena Ortiz"), Some("m1"))
        );
        assert_eq!(
            *api.imports.borrow(),
            1,
            "served from memory/, not sent again"
        );
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("Lena Ortiz"));
    }

    #[test]
    fn an_import_still_running_is_waited_on_next_time_not_sent_again() {
        let dir = tempfile::tempdir().unwrap();
        let api = fake();
        api.done.set(false);
        let events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
        let e = read(
            &api,
            dir.path(),
            "p1",
            "Search",
            &events,
            "",
            Duration::ZERO,
            ON,
        )
        .unwrap_err();
        assert!(e.contains("still reading"), "{e}");
        api.done.set(true);
        assert_eq!(go(&api, dir.path(), &events).unwrap().len(), 1);
        assert_eq!(*api.imports.borrow(), 1);
    }

    #[test]
    fn a_project_unticked_during_a_read_keeps_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let api = fake();
        let events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
        let off: StillOn = &|| false;
        assert!(read(&api, dir.path(), "p1", "Search", &events, "", WAIT, off).is_err());
        assert!(!dir.path().join("memory/p1.json").exists());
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
        assert_eq!(go(&api, dir.path(), &events).unwrap()[0].at, 9_000);
    }

    struct Gone;
    impl Api for Gone {
        fn import(&self, _: &str, _: &[Turn]) -> Result<String, String> {
            unreachable!("the kept import is tried first")
        }
        fn ended(&self, _: &str) -> Result<bool, String> {
            Err(GONE.into())
        }
        fn moments(&self, _: &str) -> Result<Vec<RawMoment>, String> {
            unreachable!()
        }
    }

    #[test]
    fn a_kept_import_sparkle_no_longer_has_is_dropped_so_the_next_read_sends_again() {
        let dir = tempfile::tempdir().unwrap();
        let api = fake();
        api.done.set(false);
        let events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
        assert!(read(
            &api,
            dir.path(),
            "p1",
            "Search",
            &events,
            "",
            Duration::ZERO,
            ON
        )
        .is_err());
        assert!(dir.path().join("memory/p1.json").exists());
        assert!(read(&Gone, dir.path(), "p1", "Search", &events, "", WAIT, ON).is_err());
        assert!(!dir.path().join("memory/p1.json").exists());
        api.done.set(true);
        assert_eq!(go(&api, dir.path(), &events).unwrap().len(), 1);
        assert_eq!(*api.imports.borrow(), 2);
    }

    struct Offline;
    impl Api for Offline {
        fn import(&self, _: &str, _: &[Turn]) -> Result<String, String> {
            unreachable!("the kept import is tried first")
        }
        fn ended(&self, _: &str) -> Result<bool, String> {
            Err("Couldn't reach Sparkle (Dns).".into())
        }
        fn moments(&self, _: &str) -> Result<Vec<RawMoment>, String> {
            unreachable!()
        }
    }

    #[test]
    fn a_kept_import_survives_a_failure_that_isnt_sparkle_losing_it() {
        let dir = tempfile::tempdir().unwrap();
        let api = fake();
        api.done.set(false);
        let events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
        assert!(read(
            &api,
            dir.path(),
            "p1",
            "Search",
            &events,
            "",
            Duration::ZERO,
            ON
        )
        .is_err());
        assert!(read(&Offline, dir.path(), "p1", "Search", &events, "", WAIT, ON).is_err());
        api.done.set(true);
        assert_eq!(go(&api, dir.path(), &events).unwrap().len(), 1);
        assert_eq!(*api.imports.borrow(), 1, "no second import");
    }

    #[test]
    fn a_read_waiting_for_the_project_sends_nothing_once_the_project_is_turned_off() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        let dir = tempfile::tempdir().unwrap();
        let on = Arc::new(AtomicBool::new(true));
        // Another read of the project holds its slot, so this one waits in line.
        let busy = Reading::take("p-queued");
        let (d, flag) = (dir.path().to_path_buf(), Arc::clone(&on));
        let (started, waiting) = std::sync::mpsc::channel();
        let queued = std::thread::spawn(move || {
            let api = fake();
            let events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
            let still_on = || flag.load(Ordering::SeqCst);
            started.send(()).unwrap();
            let r = read(&api, &d, "p-queued", "Search", &events, "", WAIT, &still_on);
            let imports = *api.imports.borrow();
            (r.is_err(), imports)
        });
        // The read has started while the project was on, and is waiting in line (the slot is
        // polled every 200 ms) when the project is turned off; then the slot frees up.
        waiting.recv().unwrap();
        std::thread::sleep(Duration::from_millis(500));
        on.store(false, Ordering::SeqCst);
        drop(busy);
        let (failed, imports) = queued.join().unwrap();
        assert_eq!(
            imports, 0,
            "nothing may go to Sparkle after the project is turned off"
        );
        assert!(failed);
        assert!(!dir.path().join("memory/p-queued.json").exists());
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
    fn a_cache_written_before_pending_existed_still_serves() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("memory")).unwrap();
        std::fs::write(
            dir.path().join("memory/p1.json"),
            r#"{"turn_ids":["sent-m1"],"moments":[]}"#,
        )
        .unwrap();
        let api = fake();
        let events = vec![sent("m1", 5, "Ship it", Author::default(), None)];
        assert!(go(&api, dir.path(), &events).unwrap().is_empty());
        assert_eq!(*api.imports.borrow(), 0);
    }

    #[test]
    fn an_empty_chat_sends_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let api = fake();
        assert!(go(&api, dir.path(), &[]).unwrap().is_empty());
        assert_eq!(*api.imports.borrow(), 0);
    }

    /// A moment as api.sparkle.ai sends it: its keys as seen on a real read (the values made up).
    fn real_moment(kind: &str, title: Option<&str>) -> serde_json::Value {
        serde_json::json!({
            "id": "mom_01", "object": "moment", "conversation_id": "cnv_01", "kind": kind,
            "title": title, "text": "We're going with Postgres.",
            "speaker": { "key": "person:Host", "name": "Host" },
            "at": 12, "confidence": 1, "turn_ids": ["sent-m1"], "settled_ms": 900,
            "classifier": "llm", "definition": null, "created_at": "2026-12-13T06:00:00Z"
        })
    }

    #[test]
    fn a_moments_page_as_sparkle_sends_it_reads_with_or_without_a_title() {
        let v = serde_json::json!({
            "items": [real_moment("decision", None), real_moment("request.do", Some("Host · Plan by Thursday"))],
            "page_info": { "end_cursor": null, "start_cursor": "c0", "has_next_page": false, "has_previous_page": false }
        });
        let (items, next) = page(&v).unwrap();
        assert_eq!(next, None);
        assert_eq!(items.len(), 2);
        assert_eq!(
            (items[0].kind.as_str(), items[0].title.as_deref()),
            ("decision", None)
        );
        assert_eq!(items[1].title.as_deref(), Some("Host · Plan by Thursday"));
        assert_eq!(items[0].turn_ids, ["sent-m1"]);
        assert_eq!(items[0].speaker.name.as_deref(), Some("Host"));
    }

    #[test]
    fn a_moments_page_names_the_next_page_only_when_sparkle_says_there_is_one() {
        let at = |more: bool, cursor: Option<&str>| {
            page(&serde_json::json!({ "items": [], "page_info": { "end_cursor": cursor, "has_next_page": more } }))
                .unwrap()
                .1
        };
        assert_eq!(at(true, Some("c1")), Some("c1".into()));
        assert_eq!(at(false, Some("c1")), None);
        assert_eq!(at(true, None), None);
    }

    #[test]
    fn a_conversation_is_ended_by_its_top_level_status_as_sparkle_sends_it() {
        let conv = |status: &str| {
            serde_json::json!({
                "id": "cnv_01", "environment": "test", "origin": "import", "status": status,
                "progress": { "turns_done": 8, "turns_total": 8 }, "moments_count": 6
            })
        };
        assert!(ended(&conv("ended")));
        assert!(!ended(&conv("processing")));
        assert!(ended(
            &serde_json::json!({ "conversation": { "status": "ended" } })
        ));
        assert!(!ended(&serde_json::json!({})));
    }

    #[test]
    fn only_sparkle_shaped_conversation_ids_go_in_a_path() {
        assert!(conversation_id("cnv_2jxsy8cc8v0348asy6t1"));
        assert!(!conversation_id("../me"));
        assert!(!conversation_id(""));
    }
}
