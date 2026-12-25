//! Bots reached through Plow chats (`@grok` and friends): the alias → chat
//! settings in `bots.json`, and the `plow chat send|read` calls.
//!
//! Plow authenticates as this Mac's agent line from `$PLOW_HOME/agent.env`.
//! Yoke never reads that file; it only tells `plow` which home to use.

use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::exec::{self, Spec};
use crate::quote::sh_quote;
use crate::store::{read_json, write_json, Store};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

const PLOW_TIMEOUT: Duration = Duration::from_secs(30);
/// How far back one poll looks for the bot's answers.
const READ_LIMIT: &str = "50";
/// `plow` exit code: the request was sent but the answer was lost.
const OUTCOME_UNKNOWN: i32 = 5;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct BotSettings {
    /// Alias (lowercase, without `@`) → Plow chat uid (`cht_…`).
    #[serde(default)]
    pub aliases: BTreeMap<String, String>,
    /// `PLOW_HOME` for `plow`; unset means plow's own default (`~/.plow`).
    #[serde(default)]
    pub plow_home: Option<String>,
}

const FILE: &str = "bots.json";

pub fn load(store: &Store) -> Result<BotSettings> {
    let mut s: BotSettings = read_json(&store.dir().join(FILE))?.unwrap_or_default();
    // Only a Plow chat can answer an alias; any other target, such as one an older version
    // saved for an integration it no longer has, is left out and dropped at the next write.
    s.aliases.retain(|_, chat| check_chat(chat).is_ok());
    Ok(s)
}

/// Read-change-write `bots.json` under the store lock.
pub fn update(
    store: &Store,
    change: impl FnOnce(&mut BotSettings) -> Result<()>,
) -> Result<BotSettings> {
    let _g = store.lock();
    let mut s = load(store)?;
    change(&mut s)?;
    write_json(&store.dir().join(FILE), &s)?;
    Ok(s)
}

pub fn set_alias(store: &Store, alias: &str, chat: &str) -> Result<BotSettings> {
    let alias = normalize_alias(alias)?;
    let chat = chat.trim();
    check_chat(chat)?;
    update(store, |s| {
        s.aliases.insert(alias, chat.to_string());
        Ok(())
    })
}

/// Give the bot at `from` the alias `to`, keeping its chat.
pub fn rename_alias(store: &Store, from: &str, to: &str) -> Result<BotSettings> {
    let from = normalize_alias(from)?;
    let to = normalize_alias(to)?;
    update(store, |s| {
        if from != to && s.aliases.contains_key(&to) {
            return Err(BridgeError::Invalid(format!("@{to} is already taken")));
        }
        let chat = s
            .aliases
            .remove(&from)
            .ok_or_else(|| BridgeError::Invalid(format!("@{from} isn't set up")))?;
        s.aliases.insert(to, chat);
        Ok(())
    })
}

pub fn remove_alias(store: &Store, alias: &str) -> Result<BotSettings> {
    let alias = normalize_alias(alias)?;
    update(store, |s| {
        s.aliases.remove(&alias);
        Ok(())
    })
}

pub fn set_plow_home(store: &Store, home: Option<&str>) -> Result<BotSettings> {
    let home = home.map(str::trim).filter(|h| !h.is_empty());
    if let Some(h) = home {
        if !h.starts_with('/') {
            return Err(BridgeError::Invalid(
                "Plow home must be an absolute path".into(),
            ));
        }
    }
    update(store, |s| {
        s.plow_home = home.map(str::to_string);
        Ok(())
    })
}

/// `@Grok` / `grok` → `grok`. Letters, digits, `-` and `_` only.
pub fn normalize_alias(alias: &str) -> Result<String> {
    let a = alias.trim().trim_start_matches('@').to_ascii_lowercase();
    if !a.is_empty()
        && a.len() <= 32
        && a.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        Ok(a)
    } else {
        Err(BridgeError::Invalid(format!(
            "an alias is letters, digits, - or _: {alias:?}"
        )))
    }
}

fn check_chat(chat: &str) -> Result<()> {
    let ok = chat.len() > 4
        && chat.len() <= 80
        && chat.starts_with("cht_")
        && chat
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if ok {
        Ok(())
    } else {
        Err(BridgeError::Invalid(format!(
            "a Plow chat uid looks like cht_…: {chat:?}"
        )))
    }
}

/// This Mac's `plow` and the chat configured for `alias`.
pub fn for_alias(b: &KitchenBridge, alias: &str) -> Result<(Plow, String)> {
    let settings = load(b.store())?;
    let alias = normalize_alias(alias)?;
    let chat = settings.aliases.get(&alias).cloned().ok_or_else(|| {
        BridgeError::Invalid(format!(
            "@{alias} isn't set up: add its Plow chat in Settings"
        ))
    })?;
    Ok((plow(b, settings.plow_home)?, chat))
}

fn plow(b: &KitchenBridge, home: Option<String>) -> Result<Plow> {
    Ok(Plow {
        program: b.tool(crate::store::LOCAL, "plow")?,
        home,
    })
}

/// `plow ARGS` on this Mac's line, for a read (`chat list`, `chat read`): its JSON answer.
pub(crate) fn plow_json(b: &KitchenBridge, args: &[&str]) -> Result<Value> {
    let p = plow(b, load(b.store())?.plow_home)?;
    p.call(args, None).map(|(_, v)| v)
}

/// A private chat with this line's owner; never a group or another agent.
pub(crate) fn owner_line(b: &KitchenBridge, chat: &str) -> Result<Plow> {
    check_chat(chat)?;
    let p = plow(b, load(b.store())?.plow_home)?;
    let ChatList::Ready { chats } = p.chats()? else {
        return Err(BridgeError::Invalid(
            "Connect Plow on this Mac first.".into(),
        ));
    };
    if !chats
        .iter()
        .any(|c| c.uid == chat && c.kind == ChatKind::OwnLine)
    {
        return Err(BridgeError::Invalid(
            "Choose a private iMessage chat with this Mac's Plow line.".into(),
        ));
    }
    Ok(p)
}

/// The Plow-chat agents, and `plow` as a shell command, for a sous on this Mac to
/// message them itself; None with no agents, or when plow isn't found.
pub fn for_sous(b: &KitchenBridge) -> Option<crate::preamble::PlowAgents> {
    let s = load(b.store()).ok()?;
    if s.aliases.is_empty() {
        return None;
    }
    let program = sh_quote(&b.tool(crate::store::LOCAL, "plow").ok()?);
    Some(crate::preamble::PlowAgents {
        command: match s.plow_home {
            Some(home) => format!("PLOW_HOME={} {program}", sh_quote(&home)),
            None => program,
        },
        agents: s.aliases.into_iter().collect(),
    })
}

/// The chats this Mac's agent line is in, for Add agent to pick from.
pub(crate) fn web_chat(
    b: &KitchenBridge,
    chat: &str,
    text: Option<&str>,
    running: impl Fn() -> bool,
) -> Result<Value> {
    check_chat(chat)?;
    let line = plow(b, load(b.store())?.plow_home)?;
    let ChatList::Ready { chats } = line.chats()? else {
        return Err(BridgeError::Refused("Connect a Plow agent first.".into()));
    };
    if !chats.iter().any(|item| item.uid == chat) || !running() {
        return Err(BridgeError::Refused("This chat is unavailable.".into()));
    }
    if let Some(body) = text {
        if body.len() > 16000 || body.trim().is_empty() {
            return Err(BridgeError::Invalid("Enter a shorter message.".into()));
        }
        let sent = line
            .send_if(chat, body, &running)
            .map_err(|_| BridgeError::Refused("Check delivery in Plow before retrying.".into()))?;
        return Ok(serde_json::json!({"confirmed":sent.is_some_and(|s|!s.outcome_unknown)}));
    }
    let (_, page) = line.call(&["chat", "read", chat, "--limit", "50"], None)?;
    Ok(Value::Array(
        messages(&page)
            .into_iter()
            .rev()
            .map(|row| {
                serde_json::json!({
                    "body":row.msg.body,"at":row.msg.created_at,"direction":row.direction,
                    "name":row.msg.sender["name"].as_str().unwrap_or_default()
                })
            })
            .collect(),
    ))
}

pub fn chat_list(b: &KitchenBridge) -> Result<ChatList> {
    let home = load(b.store())?.plow_home;
    match plow(b, home) {
        Ok(p) => p.chats(),
        Err(BridgeError::MissingTool(_)) => Ok(ChatList::NoPlow),
        Err(e) => Err(e),
    }
}

/// Start a chat on this Mac's agent line with `handle` (a number or an email),
/// texting it `text`. Starting again with the same handle reaches the same
/// chat without a second text.
pub fn start_chat(b: &KitchenBridge, handle: &str, text: &str) -> Result<Started> {
    let home = load(b.store())?.plow_home;
    let started = plow(b, home)?.start(handle, text)?;
    // The handle stays out of the log: a report carries the log's last lines.
    eprintln!(
        "yoke: started a Plow chat {} ({})",
        started.chat.uid,
        if started.created { "new" } else { "existing" }
    );
    Ok(started)
}

/// A number in E.164 (`+14155550100`; spaces, dashes, dots and brackets are
/// dropped) or an iMessage email (lowercased); anything else is refused.
pub fn normalize_handle(handle: &str) -> Result<String> {
    let h = handle.trim();
    if h.contains('@') {
        let e = h.to_ascii_lowercase();
        let ok = match e.split_once('@') {
            Some((user, domain)) => {
                !user.is_empty()
                    && !user.starts_with('-')
                    && domain.contains('.')
                    && !domain.starts_with('.')
                    && !domain.ends_with('.')
                    && !domain.contains('@')
                    && e.len() <= 254
                    && !e.chars().any(|c| c.is_whitespace() || c.is_control())
            }
            None => false,
        };
        return if ok {
            Ok(e)
        } else {
            Err(BridgeError::Invalid(format!(
                "that isn't an email address: {h:?}"
            )))
        };
    }
    let n: String = h
        .chars()
        .filter(|c| !matches!(c, ' ' | '-' | '.' | '(' | ')'))
        .collect();
    let digits = n.strip_prefix('+').unwrap_or("");
    if (8..=15).contains(&digits.len())
        && !digits.starts_with('0')
        && digits.chars().all(|c| c.is_ascii_digit())
    {
        Ok(n)
    } else {
        Err(BridgeError::Invalid(
            "a number needs its country code, like +1 415 555 0100".into(),
        ))
    }
}

/// The idempotency key for starting a chat with `handle`: the same for the
/// same handle, so a retry or a second Add never texts twice, and short,
/// plain and different for different handles (its SHA-256, in hex).
fn start_key(handle: &str) -> String {
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(handle.as_bytes());
    let hex: String = hash[..16].iter().map(|b| format!("{b:02x}")).collect();
    format!("yoke-add-{hex}")
}

/// What starting a chat came to: the chat as Add agent lists it, and whether
/// it is new or one these people already had with this line.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Started {
    pub chat: PlowChat,
    pub created: bool,
}

/// One chat Add agent offers: its name, who is in it, and its uid to save.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PlowChat {
    pub uid: String,
    pub name: String,
    /// Everyone in the chat but this Mac's agent line; its owner is "You".
    pub members: Vec<String>,
    pub kind: ChatKind,
    /// The people other than you that a message to this chat reaches.
    pub people: Vec<String>,
}

/// Whom a message to a chat reaches besides you.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatKind {
    /// Other agents only.
    Agent,
    /// Other people: never offered as an agent.
    People,
    /// No one: just you and this Mac's own agent line.
    OwnLine,
}

/// What Add agent can show: the chats, or why there are none to show.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum ChatList {
    Ready {
        chats: Vec<PlowChat>,
    },
    /// No `plow` on this Mac.
    NoPlow,
    /// `plow` is here but has no agent line to act as.
    SignedOut {
        detail: String,
    },
}

/// `plow chat list`'s chats, sorted by whom they reach and named for a person:
/// the chat's own name when it has words in it (Plow names some chats by their
/// phone numbers), else the others in it, else "Just you".
///
/// Plow marks agent lines as participants of type `agent`; this Mac's own line is
/// the one whose relationship is `self`, and the chat's owner is you. Anyone else
/// counts as a person, so a participant Plow doesn't mark as an agent is never
/// offered as one.
fn plow_chats(v: &Value) -> Vec<PlowChat> {
    let text = |v: Option<&Value>| {
        v.and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string()
    };
    let list = v
        .get("chats")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    list.iter()
        .filter_map(|c| {
            let uid = text(c.get("uid"));
            check_chat(&uid).ok()?;
            let mut members = Vec::new();
            let mut agents = Vec::new();
            let mut people = Vec::new();
            let (mut own_line, mut owner) = (false, false);
            for p in c
                .get("participants")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let is = |k: &str, v: &str| p.get(k).and_then(Value::as_str) == Some(v);
                if is("relationship", "self") {
                    own_line = true;
                    continue;
                }
                if is("role", "owner") {
                    owner = true;
                    members.insert(0, "You".to_string());
                    continue;
                }
                let mut n = text(p.get("display_name"));
                if n.is_empty() {
                    n = text(p.pointer("/line/display_name"));
                }
                let n = if n.is_empty() {
                    "someone".to_string()
                } else {
                    n
                };
                members.push(n.clone());
                if is("type", "agent") {
                    agents.push(n);
                } else {
                    people.push(n);
                }
            }
            // Only a chat seen to hold just you and this Mac's line counts as yours
            // alone; one whose participants Plow didn't give is treated as people.
            let kind = if !people.is_empty() {
                ChatKind::People
            } else if !agents.is_empty() {
                ChatKind::Agent
            } else if own_line && owner {
                ChatKind::OwnLine
            } else {
                ChatKind::People
            };
            let own = text(c.get("display_name"));
            let name = if own.chars().any(char::is_alphabetic) {
                own
            } else if kind == ChatKind::OwnLine {
                "Just you".to_string()
            } else if agents.is_empty() && people.is_empty() {
                "Plow chat".to_string()
            } else {
                [agents.as_slice(), people.as_slice()].concat().join(", ")
            };
            Some(PlowChat {
                uid,
                name,
                members,
                kind,
                people,
            })
        })
        .collect()
}

/// One message from the bot's chat, as the thread shows it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BotMessage {
    pub uid: String,
    pub body: String,
    /// Plow's `sender`, passed through (the UI picks a display name from it).
    pub sender: Value,
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BotSent {
    pub chat: String,
    /// Newest message in the chat before ours: replies are what comes after it.
    pub baseline: Option<String>,
    /// Our message's uid, when Plow confirmed it.
    pub sent_uid: Option<String>,
    /// Plow lost the answer to the send (exit 5): it may or may not have gone.
    pub outcome_unknown: bool,
}

impl BotSent {
    /// Where replies start: after our own message, else after the baseline.
    pub fn boundaries(&self) -> Vec<String> {
        self.sent_uid
            .iter()
            .chain(self.baseline.iter())
            .cloned()
            .collect()
    }
}

/// `plow` as this Mac's agent line.
pub struct Plow {
    pub program: String,
    pub home: Option<String>,
}

/// Whether a failed call happened before the send boundary or after crossing it.
#[derive(Debug)]
pub enum SendFailure {
    Before(BridgeError),
    After(BridgeError),
}

impl Plow {
    fn call(&self, args: &[&str], stdin: Option<&str>) -> Result<(Option<i32>, Value)> {
        let mut full: Vec<String> = Vec::new();
        // The child env is scrubbed of PLOW_*; `env` hands plow its home back.
        let program = match &self.home {
            Some(h) => {
                full.push(format!("PLOW_HOME={h}"));
                full.push(self.program.clone());
                "/usr/bin/env"
            }
            None => self.program.as_str(),
        };
        full.extend(args.iter().map(|s| s.to_string()));
        let out = exec::run(Spec {
            program,
            args: &full,
            cwd: Path::new("/"),
            path: &exec::path_for(&[&self.program]),
            stdin,
            timeout: PLOW_TIMEOUT,
        })
        .map_err(|e| match e {
            exec::ExecError::Timeout { .. } => BridgeError::Timeout(format!("plow: {e}")),
            exec::ExecError::Spawn(_) => BridgeError::MissingTool(format!("plow: {e}")),
        })?;
        if out.success() {
            let v = serde_json::from_str(out.stdout.trim())
                .map_err(|e| BridgeError::Parse(format!("plow {}: {e}", args.join(" "))))?;
            return Ok((out.code, v));
        }
        if out.code == Some(OUTCOME_UNKNOWN) {
            return Ok((out.code, Value::Null));
        }
        Err(plow_error(&out.stderr, &out.stdout))
    }

    /// The chats this agent line is in, or why `plow` can't list them.
    pub fn chats(&self) -> Result<ChatList> {
        match self.call(&["chat", "list"], None) {
            Ok((_, v)) => Ok(ChatList::Ready {
                chats: plow_chats(&v),
            }),
            Err(BridgeError::MissingTool(_)) => Ok(ChatList::NoPlow),
            Err(BridgeError::Invalid(m)) if m.starts_with(NOT_SET_UP) => Ok(ChatList::SignedOut {
                detail: m[NOT_SET_UP.len()..].trim().to_string(),
            }),
            Err(e) => Err(e),
        }
    }

    /// `plow chat create` with one member; the text goes on stdin.
    pub fn start(&self, handle: &str, text: &str) -> Result<Started> {
        let handle = normalize_handle(handle)?;
        if text.trim().is_empty() {
            return Err(BridgeError::Invalid("empty message".into()));
        }
        let key = start_key(&handle);
        let (code, v) = self.call(
            &[
                "chat",
                "create",
                "--member",
                &handle,
                "--idempotency-key",
                &key,
                "-",
            ],
            Some(text),
        )?;
        if code == Some(OUTCOME_UNKNOWN) {
            return Err(BridgeError::Failed(
                "Plow lost its answer, so Yoke can't tell whether the chat started: try again (it won't text twice)".into(),
            ));
        }
        let chat = v.get("chat").cloned().unwrap_or(Value::Null);
        let chat = plow_chats(&serde_json::json!({ "chats": [chat] }))
            .pop()
            .ok_or_else(|| BridgeError::Parse("plow chat create: no chat in its answer".into()))?;
        Ok(Started {
            chat,
            // Unsaid, it isn't claimed as a new chat.
            created: v.get("created").and_then(Value::as_bool).unwrap_or(false),
        })
    }

    /// Uid of the newest message in `chat`, if any.
    pub fn newest(&self, chat: &str) -> Result<Option<String>> {
        check_chat(chat)?;
        let (_, v) = self.call(&["chat", "read", chat, "--limit", "1"], None)?;
        Ok(messages(&v).first().map(|m| m.uid.clone()))
    }

    /// Send `text` to `chat`, once (plow's own rule: never blindly resend).
    pub fn send(&self, chat: &str, text: &str) -> Result<BotSent> {
        self.send_if(chat, text, &|| true)
            .map_err(|failure| match failure {
                SendFailure::Before(e) | SendFailure::After(e) => e,
            })?
            .ok_or_else(|| BridgeError::Failed("send was stopped".into()))
    }

    /// Check the live stop again after the baseline read, immediately before sending.
    /// None means no send was attempted because the caller stopped it.
    pub fn send_if(
        &self,
        chat: &str,
        text: &str,
        can_send: &impl Fn() -> bool,
    ) -> std::result::Result<Option<BotSent>, SendFailure> {
        if !can_send() {
            return Ok(None);
        }
        check_chat(chat).map_err(SendFailure::Before)?;
        if text.trim().is_empty() {
            return Err(SendFailure::Before(BridgeError::Invalid(
                "empty message".into(),
            )));
        }
        let baseline = self.newest(chat).map_err(SendFailure::Before)?;
        if !can_send() {
            return Ok(None);
        }
        let (code, v) = self
            .call(&["chat", "send", chat, "-"], Some(text))
            .map_err(SendFailure::After)?;
        let sent_uid = v
            .pointer("/message/uid")
            .and_then(Value::as_str)
            .map(str::to_string);
        Ok(Some(BotSent {
            chat: chat.to_string(),
            baseline,
            sent_uid,
            outcome_unknown: code == Some(OUTCOME_UNKNOWN),
        }))
    }

    /// A one-way human notification. The callback persists the attempt and
    /// rechecks presence/Stop immediately before the outward send boundary.
    pub(crate) fn notify_files(
        &self,
        chat: &str,
        text: &str,
        files: &[std::path::PathBuf],
        before_send: impl FnOnce() -> Result<bool>,
    ) -> std::result::Result<Option<bool>, SendFailure> {
        check_chat(chat).map_err(SendFailure::Before)?;
        if files.len() > 4 || text.trim().is_empty() {
            return Err(SendFailure::Before(BridgeError::Invalid(
                "Invalid iMessage copy.".into(),
            )));
        }
        let mut args = vec!["chat", "send", chat, "-"];
        for file in files {
            args.push("--file");
            args.push(file.to_str().ok_or_else(|| {
                SendFailure::Before(BridgeError::Invalid("Unsupported screenshot path.".into()))
            })?);
        }
        if !before_send().map_err(SendFailure::Before)? {
            return Ok(None);
        }
        // `call` succeeds only on a zero exit or Plow's outcome-unknown code.
        let (code, _) = self.call(&args, Some(text)).map_err(SendFailure::After)?;
        Ok(Some(code != Some(OUTCOME_UNKNOWN)))
    }

    /// Messages in `chat` newer than the first of `after` found on the page
    /// (see `BotSent::boundaries`) that didn't come from this Mac's agent line,
    /// oldest first.
    pub fn replies(&self, chat: &str, after: &[String]) -> Result<Vec<BotMessage>> {
        check_chat(chat)?;
        let (_, v) = self.call(&["chat", "read", chat, "--limit", READ_LIMIT], None)?;
        let after: Vec<&str> = after.iter().map(String::as_str).collect();
        Ok(replies_after(&v, &after))
    }
}

/// Raw messages of a `plow chat read` page, newest first as plow gives them.
struct Raw {
    uid: String,
    direction: String,
    msg: BotMessage,
}

fn messages(page: &Value) -> Vec<Raw> {
    page.get("messages")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|m| {
                    let uid = m.get("uid")?.as_str()?.to_string();
                    Some(Raw {
                        uid: uid.clone(),
                        direction: m
                            .get("direction")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        msg: BotMessage {
                            uid,
                            body: m
                                .get("body")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string(),
                            sender: m.get("sender").cloned().unwrap_or(Value::Null),
                            created_at: m
                                .get("created_at")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                        },
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// With no boundary (the chat was empty) every inbound message counts. A
/// boundary that has scrolled off the page yields nothing, so old messages
/// never come back as new replies.
fn replies_after(page: &Value, after: &[&str]) -> Vec<BotMessage> {
    let all = messages(page);
    if !after.is_empty() && !all.iter().any(|m| after.contains(&m.uid.as_str())) {
        return Vec::new();
    }
    let mut out: Vec<BotMessage> = all
        .into_iter()
        .take_while(|m| !after.contains(&m.uid.as_str()))
        .filter(|m| m.direction != "outbound")
        .map(|m| m.msg)
        .collect();
    out.reverse();
    out
}

const NOT_SET_UP: &str = "Plow isn't set up on this Mac:";

/// plow prints `{"error":{"code","message",…}}` on failure.
fn plow_error(stderr: &str, stdout: &str) -> BridgeError {
    let parsed = [stderr, stdout]
        .iter()
        .find_map(|s| serde_json::from_str::<Value>(s.trim()).ok())
        .and_then(|v| v.get("error").cloned());
    let code = parsed
        .as_ref()
        .and_then(|e| e.get("code"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let msg = parsed
        .as_ref()
        .and_then(|e| e.get("message"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            let s = if stderr.trim().is_empty() {
                stdout
            } else {
                stderr
            };
            s.trim().lines().next().unwrap_or("failed").to_string()
        });
    match code {
        "no_credential" | "not_configured" | "needs_setup" | "not_an_agent" => {
            BridgeError::Invalid(format!("{NOT_SET_UP} {msg}"))
        }
        "no_such_chat" => BridgeError::Invalid(format!("Plow has no such chat: {msg}")),
        "" => BridgeError::Failed(format!("plow: {msg}")),
        c => BridgeError::Failed(format!("plow {c}: {msg}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    const CHAT: &str = "cht_test123";

    fn page() -> Value {
        json!({
            "chat_uid": CHAT,
            "messages": [
                {"uid": "msg_5", "direction": "inbound", "body": "and another thing", "sender": {"display_name": "Grok"}},
                {"uid": "msg_4", "direction": "inbound", "body": "Hi! I'm Grok.", "sender": {"display_name": "Grok"}, "created_at": "2026-12-11T07:00:02Z"},
                {"uid": "msg_3", "direction": "outbound", "body": "hello grok", "sender": null},
                {"uid": "msg_2", "direction": "inbound", "body": "old reply", "sender": "Grok"},
                {"uid": "msg_1", "direction": "outbound", "body": "old question"}
            ],
            "next_before": null
        })
    }

    #[test]
    fn replies_are_inbound_messages_after_the_baseline_oldest_first() {
        let r = replies_after(&page(), &["msg_2"]);
        let bodies: Vec<_> = r.iter().map(|m| m.body.as_str()).collect();
        assert_eq!(bodies, vec!["Hi! I'm Grok.", "and another thing"]);
        assert_eq!(r[0].created_at.as_deref(), Some("2026-12-11T07:00:02Z"));
    }

    #[test]
    fn replies_count_from_our_own_message_when_plow_confirmed_it() {
        // Someone posted between our baseline read (msg_2) and our send (msg_3).
        let p = json!({"messages": [
            {"uid": "msg_4", "direction": "inbound", "body": "the reply"},
            {"uid": "msg_3", "direction": "outbound", "body": "ours"},
            {"uid": "msg_x", "direction": "inbound", "body": "interloper"},
            {"uid": "msg_2", "direction": "inbound", "body": "baseline"}
        ]});
        let bodies = |after: &[&str]| {
            replies_after(&p, after)
                .into_iter()
                .map(|m| m.body)
                .collect::<Vec<_>>()
        };
        assert_eq!(bodies(&["msg_3", "msg_2"]), vec!["the reply"]);
        // Without a confirmed send uid, the baseline is all we have.
        assert_eq!(bodies(&["msg_2"]), vec!["interloper", "the reply"]);
    }

    #[test]
    fn a_boundary_missing_from_the_page_returns_nothing_not_old_messages() {
        assert!(replies_after(&page(), &["msg_gone"]).is_empty());
    }

    #[test]
    fn an_empty_chat_has_no_baseline_and_every_inbound_message_counts() {
        assert_eq!(replies_after(&page(), &[]).len(), 3);
        assert!(replies_after(&json!({"messages": []}), &[]).is_empty());
        assert!(replies_after(&json!({}), &["x"]).is_empty());
    }

    #[test]
    fn plow_errors_map_to_clear_states() {
        let e = plow_error(
            r#"{"error":{"code":"no_credential","exit":2,"message":"this machine has no Plow agent credential"}}"#,
            "",
        );
        assert_eq!(
            e,
            BridgeError::Invalid(
                "Plow isn't set up on this Mac: this machine has no Plow agent credential".into()
            )
        );
        let e = plow_error(
            r#"{"error":{"code":"plow_denied","exit":4,"message":"no"}}"#,
            "",
        );
        assert_eq!(e, BridgeError::Failed("plow plow_denied: no".into()));
        assert_eq!(
            plow_error("boom\nmore", ""),
            BridgeError::Failed("plow: boom".into())
        );
    }

    #[test]
    fn aliases_and_chats_are_validated() {
        assert_eq!(normalize_alias("@Grok").unwrap(), "grok");
        assert_eq!(normalize_alias(" grok-4 ").unwrap(), "grok-4");
        assert!(normalize_alias("gr ok").is_err());
        assert!(normalize_alias("@").is_err());
        assert!(check_chat("cht_abc").is_ok());
        assert!(check_chat("abc").is_err());
        assert!(check_chat("cht_a;b").is_err());
        assert!(check_chat("cht_").is_err());
    }

    #[test]
    fn settings_round_trip_through_bots_json() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        assert_eq!(load(&store).unwrap(), BotSettings::default());
        set_alias(&store, "@Grok", "cht_abc").unwrap();
        set_plow_home(&store, Some("/Users/me/.plow")).unwrap();
        assert!(set_plow_home(&store, Some("relative")).is_err());
        let s = load(&store).unwrap();
        assert_eq!(s.aliases.get("grok").map(String::as_str), Some("cht_abc"));
        assert_eq!(s.plow_home.as_deref(), Some("/Users/me/.plow"));
        remove_alias(&store, "grok").unwrap();
        set_plow_home(&store, Some("  ")).unwrap();
        assert_eq!(load(&store).unwrap(), BotSettings::default());
    }

    /// A fake `plow`: records each argv line and stdin, answers with canned JSON.
    fn stub(dir: &Path, send_exit: i32) -> String {
        let p = dir.join("plow");
        let log = dir.join("argv.log");
        let stdin_log = dir.join("stdin.log");
        let script = format!(
            r#"#!/bin/sh
printf '%s|' "PLOW_HOME=${{PLOW_HOME:-}}" "$@" >> '{log}'
printf '\n' >> '{log}'
case "$2" in
  send)
    cat > '{stdin_log}'
    if [ {send_exit} -ne 0 ]; then echo '{{"error":{{"code":"outcome_unknown","exit":5,"message":"lost"}}}}' >&2; exit {send_exit}; fi
    echo '{{"message":{{"uid":"msg_3","direction":"outbound","body":"hello grok"}}}}' ;;
  create)
    cat > '{stdin_log}'
    if [ {send_exit} -ne 0 ]; then echo '{{"error":{{"code":"outcome_unknown","exit":5,"message":"lost"}}}}' >&2; exit {send_exit}; fi
    echo '{{"chat":{{"uid":"cht_new1","display_name":"+14155550100","trusted":false,"participants":[{{"relationship":"self","type":"agent"}},{{"role":"owner","type":"person"}},{{"type":"agent","display_name":"Atlas"}}]}},"created":true}}' ;;
  read)
    if [ "$5" = 1 ]; then
      echo '{{"chat_uid":"{CHAT}","messages":[{{"uid":"msg_2","direction":"inbound","body":"old reply"}}],"next_before":"msg_2"}}'
    else
      echo '{{"chat_uid":"{CHAT}","messages":[{{"uid":"msg_4","direction":"inbound","body":"Hi! I am Grok.","sender":{{"display_name":"Grok"}}}},{{"uid":"msg_3","direction":"outbound","body":"hello grok"}},{{"uid":"msg_2","direction":"inbound","body":"old reply"}}],"next_before":null}}'
    fi ;;
  *) echo '{{"error":{{"code":"usage","exit":2,"message":"bad"}}}}' >&2; exit 2 ;;
esac
"#,
            log = log.display(),
            stdin_log = stdin_log.display(),
        );
        fs::write(&p, script).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        p.to_string_lossy().into_owned()
    }

    #[test]
    fn stopping_during_the_baseline_read_never_sends() {
        let dir = tempfile::tempdir().unwrap();
        let plow = Plow {
            program: stub(dir.path(), 0),
            home: None,
        };
        let checks = std::cell::Cell::new(0);
        let sent = plow
            .send_if(CHAT, "work", &|| {
                checks.set(checks.get() + 1);
                checks.get() == 1
            })
            .unwrap();
        assert!(sent.is_none());
        let log = fs::read_to_string(dir.path().join("argv.log")).unwrap();
        assert!(log.contains("|chat|read|"));
        assert!(!log.contains("|chat|send|"));
        assert!(!dir.path().join("stdin.log").exists());
    }

    #[test]
    fn send_then_read_the_reply_through_a_stub_plow() {
        let dir = tempfile::tempdir().unwrap();
        let plow = Plow {
            program: stub(dir.path(), 0),
            home: Some("/tmp/plow-home".into()),
        };
        let sent = plow.send(CHAT, "hello grok; it's \"$HOME\" `x`\n").unwrap();
        assert_eq!(sent.baseline.as_deref(), Some("msg_2"));
        assert_eq!(sent.sent_uid.as_deref(), Some("msg_3"));
        assert!(!sent.outcome_unknown);
        let replies = plow.replies(CHAT, &sent.boundaries()).unwrap();
        assert_eq!(replies.len(), 1);
        assert_eq!(replies[0].body, "Hi! I am Grok.");
        assert_eq!(replies[0].sender, json!({"display_name": "Grok"}));

        let log = fs::read_to_string(dir.path().join("argv.log")).unwrap();
        let lines: Vec<_> = log.lines().collect();
        assert_eq!(
            lines,
            vec![
                format!("PLOW_HOME=/tmp/plow-home|chat|read|{CHAT}|--limit|1|"),
                format!("PLOW_HOME=/tmp/plow-home|chat|send|{CHAT}|-|"),
                format!("PLOW_HOME=/tmp/plow-home|chat|read|{CHAT}|--limit|50|"),
            ]
        );
        // The text goes on stdin, byte for byte, never on the command line.
        assert_eq!(
            fs::read_to_string(dir.path().join("stdin.log")).unwrap(),
            "hello grok; it's \"$HOME\" `x`\n"
        );
    }

    #[test]
    fn starting_a_chat_texts_the_handle_once_with_a_key_named_for_it() {
        let dir = tempfile::tempdir().unwrap();
        let plow = Plow {
            program: stub(dir.path(), 0),
            home: Some("/tmp/plow-home".into()),
        };
        let started = plow
            .start(" +1 (415) 555-0100 ", "Hi from Yoke; it's \"$HOME\"")
            .unwrap();
        assert!(started.created);
        assert_eq!(started.chat.uid, "cht_new1");
        assert_eq!(started.chat.kind, ChatKind::Agent);
        assert_eq!(started.chat.name, "Atlas");
        let log = fs::read_to_string(dir.path().join("argv.log")).unwrap();
        assert_eq!(
            log.trim_end(),
            format!(
                "PLOW_HOME=/tmp/plow-home|chat|create|--member|+14155550100|--idempotency-key|{}|-|",
                start_key("+14155550100")
            )
        );
        assert_eq!(
            fs::read_to_string(dir.path().join("stdin.log")).unwrap(),
            "Hi from Yoke; it's \"$HOME\""
        );
    }

    #[test]
    fn a_lost_start_is_an_error_that_says_trying_again_is_safe() {
        let dir = tempfile::tempdir().unwrap();
        let plow = Plow {
            program: stub(dir.path(), 5),
            home: None,
        };
        let e = plow
            .start("agent@example.com", "hi")
            .unwrap_err()
            .to_string();
        assert!(e.contains("won't text twice"), "{e}");
    }

    #[test]
    fn a_handle_is_a_number_with_its_country_code_or_an_email() {
        assert_eq!(
            normalize_handle("+44 20 7946 0958").unwrap(),
            "+442079460958"
        );
        assert_eq!(
            normalize_handle(" Atlas@Example.COM ").unwrap(),
            "atlas@example.com"
        );
        for bad in [
            "415 555 0100",
            "+0123456789",
            "+1",
            "atlas@",
            "@example.com",
            "a b@example.com",
            "atlas@example",
            "+1 415 555 01OO",
            "",
        ] {
            assert!(normalize_handle(bad).is_err(), "{bad:?}");
        }
        assert!(normalize_handle("-x@example.com").is_err());
        assert_ne!(start_key("+14155550100"), start_key("atlas@example.com"));
        assert_ne!(start_key("john.smith@x.com"), start_key("john-smith@x.com"));
        assert_ne!(start_key("a@b.c.com"), start_key("a@b-c.com"));
        assert_ne!(start_key("a_2e@x.com"), start_key("a.@x.com"));
        assert_eq!(start_key("+14155550100"), start_key("+14155550100"));
        assert_eq!(start_key("atlas@example.com").len(), "yoke-add-".len() + 32);
        assert!(start_key("atlas@example.com")
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-'));
    }

    #[test]
    fn inherited_plow_env_never_reaches_plow_without_a_configured_home() {
        let dir = tempfile::tempdir().unwrap();
        let plow = Plow {
            program: stub(dir.path(), 0),
            home: None,
        };
        plow.newest(CHAT).unwrap();
        let log = fs::read_to_string(dir.path().join("argv.log")).unwrap();
        assert!(log.starts_with("PLOW_HOME=|chat|read|"), "{log}");
    }

    #[test]
    fn a_lost_send_is_reported_as_outcome_unknown_not_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let plow = Plow {
            program: stub(dir.path(), 5),
            home: None,
        };
        let sent = plow.send(CHAT, "hello").unwrap();
        assert!(sent.outcome_unknown);
        assert_eq!(sent.sent_uid, None);
        assert_eq!(sent.baseline.as_deref(), Some("msg_2"));
    }

    #[test]
    fn a_failed_read_stops_the_send_before_anything_is_posted() {
        let dir = tempfile::tempdir().unwrap();
        let plow = Plow {
            program: stub(dir.path(), 0),
            home: None,
        };
        // The stub refuses an unknown chat read the same way plow does.
        fs::write(
            dir.path().join("plow"),
            format!("#!/bin/sh\nprintf '%s|' \"$@\" >> '{}'\necho '{{\"error\":{{\"code\":\"no_credential\",\"message\":\"none\"}}}}' >&2\nexit 2\n", dir.path().join("argv.log").display()),
        )
        .unwrap();
        assert!(matches!(
            plow.send(CHAT, "hello"),
            Err(BridgeError::Invalid(_))
        ));
        let log = fs::read_to_string(dir.path().join("argv.log")).unwrap();
        assert!(!log.contains("send"), "{log}");
    }

    /// A `plow chat list` page shaped like Plow's: the agent line as `self`, its owner, others.
    fn list_page() -> Value {
        let line = |name: &str| json!({"line": {"display_name": name, "object": "line", "uid": "lin_1"}, "relationship": "self", "type": "agent"});
        let member = |name: &str, role: &str| json!({"display_name": name, "role": role, "type": "member", "uid": "cpt_x"});
        let agent = |name: &str| json!({"line": {"display_name": name, "object": "line", "uid": "lin_2"}, "type": "agent"});
        json!({"chats": [
            {"uid": "cht_solo", "display_name": null, "trusted": false, "participants": [line("Cedar"), member("Ada", "owner")]},
            {"uid": "cht_group", "display_name": "+1 555 010 0001, +1 555 010 0002", "trusted": true,
             "participants": [line("Cedar"), member("Ada", "owner"), member("Patrick", "member"), member("Sam", "member")]},
            {"uid": "cht_grok", "display_name": null, "trusted": true, "participants": [line("Cedar"), member("Ada", "owner"), agent("Grok")]},
            {"uid": "cht_mixed", "display_name": "Swarm", "trusted": true, "participants": [line("Cedar"), member("Ada", "owner"), agent("Grok"), member("+1 555 010 0003", "member")]},
            {"uid": "cht_bare", "display_name": null, "trusted": true},
            {"uid": "cht_odd", "display_name": "42", "participants": [line("Cedar"), {"role": "member"}, agent("Codex"), "junk"]},
            {"uid": "not a chat", "display_name": "Bad", "participants": []}
        ]})
    }

    #[test]
    fn chat_list_names_each_chat_and_sorts_it_by_whom_it_reaches() {
        let chats = plow_chats(&list_page());
        let shown: Vec<_> = chats
            .iter()
            .map(|c| {
                (
                    c.uid.as_str(),
                    c.name.as_str(),
                    c.members.join("|"),
                    c.kind,
                    c.people.join("|"),
                )
            })
            .collect();
        assert_eq!(
            shown,
            vec![
                // Just you and this Mac's own line: not an agent named after the line.
                (
                    "cht_solo",
                    "Just you",
                    "You".into(),
                    ChatKind::OwnLine,
                    "".into()
                ),
                // Named only by phone numbers: the people in it instead; people, not an agent.
                (
                    "cht_group",
                    "Patrick, Sam",
                    "You|Patrick|Sam".into(),
                    ChatKind::People,
                    "Patrick|Sam".into()
                ),
                // Only another agent line besides you: an agent, named after it.
                (
                    "cht_grok",
                    "Grok",
                    "You|Grok".into(),
                    ChatKind::Agent,
                    "".into()
                ),
                // An agent and a person: it still reaches the person.
                (
                    "cht_mixed",
                    "Swarm",
                    "You|Grok|+1 555 010 0003".into(),
                    ChatKind::People,
                    "+1 555 010 0003".into()
                ),
                // Participants Plow didn't give: not known to be just you, so people.
                (
                    "cht_bare",
                    "Plow chat",
                    "".into(),
                    ChatKind::People,
                    "".into()
                ),
                // A nameless entry with no type, and one that isn't an object, are people;
                // a name of only digits falls back to who's in it.
                (
                    "cht_odd",
                    "Codex, someone, someone",
                    "someone|Codex|someone".into(),
                    ChatKind::People,
                    "someone|someone".into()
                ),
            ]
        );
    }

    fn list_stub(dir: &Path, body: &str, exit: i32) -> Plow {
        let p = dir.join("plow");
        let out = if exit == 0 { "" } else { ">&2" };
        fs::write(
            &p,
            format!(
                "#!/bin/sh\nprintf '%s|' \"$@\" >> '{}'\necho '{body}' {out}\nexit {exit}\n",
                dir.join("argv.log").display()
            ),
        )
        .unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        Plow {
            program: p.to_string_lossy().into_owned(),
            home: None,
        }
    }

    #[test]
    fn chat_list_runs_plow_chat_list_and_reports_each_state() {
        let dir = tempfile::tempdir().unwrap();
        let page = list_page().to_string();
        let ready = list_stub(dir.path(), &page, 0).chats().unwrap();
        assert!(
            matches!(&ready, ChatList::Ready { chats } if chats.len() == 6),
            "{ready:?}"
        );
        assert_eq!(
            fs::read_to_string(dir.path().join("argv.log")).unwrap(),
            "chat|list|"
        );

        let empty = list_stub(dir.path(), r#"{"chats":[]}"#, 0).chats().unwrap();
        assert_eq!(empty, ChatList::Ready { chats: vec![] });

        let out = list_stub(
            dir.path(),
            r#"{"error":{"code":"no_credential","exit":2,"message":"no credential"}}"#,
            2,
        )
        .chats()
        .unwrap();
        assert_eq!(
            out,
            ChatList::SignedOut {
                detail: "no credential".into()
            }
        );

        let missing = Plow {
            program: dir.path().join("nope").to_string_lossy().into_owned(),
            home: None,
        };
        assert_eq!(missing.chats().unwrap(), ChatList::NoPlow);

        let other = list_stub(
            dir.path(),
            r#"{"error":{"code":"plow_denied","exit":4,"message":"no"}}"#,
            4,
        )
        .chats();
        assert!(matches!(other, Err(BridgeError::Failed(_))), "{other:?}");
    }

    #[test]
    fn an_alias_to_anything_but_a_plow_chat_is_left_out() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        std::fs::write(
            dir.path().join(FILE),
            r#"{"aliases":{"grok":"xai","codex":"cht_abc"},"plow_home":null}"#,
        )
        .unwrap();
        let s = load(&store).unwrap();
        assert_eq!(s.aliases.len(), 1);
        assert_eq!(s.aliases.get("codex").map(String::as_str), Some("cht_abc"));
    }

    #[test]
    fn renaming_keeps_the_chat_and_refuses_a_taken_alias() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        set_alias(&store, "cedar", "cht_a").unwrap();
        set_alias(&store, "grok", "cht_b").unwrap();
        let s = rename_alias(&store, "cedar", "@Me").unwrap();
        assert_eq!(s.aliases.get("me").map(String::as_str), Some("cht_a"));
        assert!(!s.aliases.contains_key("cedar"));
        assert!(rename_alias(&store, "me", "grok").is_err());
        assert!(rename_alias(&store, "nobody", "x").is_err());
        assert_eq!(load(&store).unwrap().aliases.len(), 2);
    }

    #[test]
    fn bad_input_never_runs_plow() {
        let dir = tempfile::tempdir().unwrap();
        let plow = Plow {
            program: stub(dir.path(), 0),
            home: None,
        };
        assert!(plow.send("--help", "x").is_err());
        assert!(plow.send(CHAT, "  ").is_err());
        assert!(!dir.path().join("argv.log").exists());
    }
}
