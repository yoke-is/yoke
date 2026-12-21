//! Channels in a project's chat: General, which every project starts with, and the named ones
//! the host adds.
//!
//! A project keeps one thread (`chat.rs`). A channel is a view of it: `channels/<project>.json`
//! lists the channels the host added and the channel each message was sent in. A message the
//! file doesn't place, and everything Yoke or an agent posts unasked, is in General; a reply is
//! in the channel of the message it answers. The file is the host's, on the host's Mac: each
//! person let in to the project's room is sent only the channels they can read (`shared_with`),
//! sealed and routed to them alone.
//!
//! A channel the host adds can hold only some of the project's agents: a message the host sends
//! there goes only to one of them, never to the Concierge or another agent (`refusal`). Which ones
//! can change later (`set_agents`, whose Undo sets the earlier list back).
//!
//! A channel can also be for chosen people of the project's room, by member id, instead of
//! everyone in it (`set_people`, whose Undo sets the earlier list back). The room seals such a
//! private channel's messages with that channel's own key, which only its people are handed
//! (`HostRoom::broadcast` in `room.rs`): everyone else invited still receives them, and can't
//! open them.
//!
//! Adding a channel, its undo (removing it while nothing was sent in it), and each change of its
//! agents or people are lines in `channels/<project>.jsonl`, deleted with the project.

use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::bridge::{BridgeError, Result};
use crate::store::{read_json, write_json};

/// The channel every project starts with. Not stored: a message no channel claims is in it.
pub const GENERAL: &str = "general";
const GENERAL_NAME: &str = "General";
const DIR: &str = "channels";
/// A channel's name, in characters.
const MAX_NAME: usize = 40;
const MAX_CHANNELS: usize = 50;
/// How many agents a channel can hold by name.
const MAX_AGENTS: usize = 50;
/// How many people a channel can hold by member id.
const MAX_PEOPLE: usize = 200;

/// Held across each read, change and write of a project's file, so two changes can't lose one.
static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Channel {
    pub id: String,
    pub name: String,
    /// When it was added; 0 for General.
    #[serde(default)]
    pub at: u64,
    /// The agents it holds, by kitchen name; none for every agent (General's way).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agents: Option<Vec<String>>,
    /// The room members it is meant for, by member id, besides the host; none for everyone in the
    /// project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub people: Option<Vec<String>>,
    /// Of a public channel (one with no `people`), the room members who joined it, by member id,
    /// besides the host, who is in every channel; none for everyone in the project, as every
    /// channel added before joining was. Everyone can read a public channel; joining it puts it
    /// among theirs, and the others are offered with Join. A private channel keeps it unused, for
    /// when it is public (again).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub joined: Option<Vec<String>>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Saved {
    #[serde(default)]
    channels: Vec<Channel>,
    /// Message id → the channel it was sent in.
    #[serde(default)]
    placed: BTreeMap<String, String>,
}

/// What the window draws: General first, then the added channels in the order they were added,
/// and where each placed message is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct View {
    pub channels: Vec<Channel>,
    pub placed: BTreeMap<String, String>,
}

#[derive(Serialize)]
struct Logged<'a> {
    at: u64,
    project: &'a str,
    action: &'a str,
    channel: &'a str,
    name: &'a str,
    by: &'a str,
    /// The agents it holds after the change (`null` for every agent), on a change of them, and on
    /// an add or a remove of a channel of chosen agents.
    #[serde(skip_serializing_if = "Option::is_none")]
    agents: Option<Option<&'a [String]>>,
    /// Who it is for after the change (`null` for everyone), on an add and a change of people.
    #[serde(skip_serializing_if = "Option::is_none")]
    people: Option<Option<&'a [String]>>,
    /// Who joined or left it, on a join or a leave.
    #[serde(skip_serializing_if = "Option::is_none")]
    member: Option<&'a str>,
    /// The agents or people it had before a change of them, which its Undo sets back.
    #[serde(skip_serializing_if = "Option::is_none")]
    before: Option<Option<&'a [String]>>,
    undo: &'a str,
}

fn file(dir: &Path, project: &str) -> Result<PathBuf> {
    check_project(project)?;
    Ok(dir.join(DIR).join(format!("{project}.json")))
}

fn check_project(project: &str) -> Result<()> {
    if project.is_empty()
        || !project
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(BridgeError::Invalid("unknown project".into()));
    }
    Ok(())
}

fn load(dir: &Path, project: &str) -> Result<Saved> {
    Ok(read_json(&file(dir, project)?)?.unwrap_or_default())
}

fn save(dir: &Path, project: &str, saved: &Saved) -> Result<()> {
    Ok(write_json(&file(dir, project)?, saved)?)
}

fn general() -> Channel {
    Channel {
        id: GENERAL.into(),
        name: GENERAL_NAME.into(),
        at: 0,
        agents: None,
        people: None,
        joined: None,
    }
}

fn view_of(saved: Saved) -> View {
    View {
        channels: std::iter::once(general()).chain(saved.channels).collect(),
        placed: saved.placed,
    }
}

/// The project's channels, General first.
pub fn view(dir: &Path, project: &str) -> Result<View> {
    Ok(view_of(load(dir, project)?))
}

/// A name as it is kept: its words, single-spaced, without a leading `#`.
fn clean(name: &str) -> String {
    name.trim()
        .trim_start_matches('#')
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn log(dir: &Path, line: &Logged) -> Result<()> {
    let text = serde_json::to_string(line).map_err(|e| BridgeError::Failed(e.to_string()))?;
    let path = dir.join(DIR).join(format!("{}.jsonl", line.project));
    std::fs::create_dir_all(dir.join(DIR))?;
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut f| writeln!(f, "{text}"))?;
    Ok(())
}

/// Log a change already saved. A failed line doesn't turn the saved change into an error.
fn logged(dir: &Path, line: &Logged) {
    if let Err(e) = log(dir, line) {
        eprintln!("yoke: a channel change was saved but not logged: {e}");
    }
}

/// The agents a channel holds, as kept: each name once, in the order given. `None` is every agent.
fn chosen_agents(agents: Option<Vec<String>>) -> Result<Option<Vec<String>>> {
    let Some(agents) = agents else {
        return Ok(None);
    };
    let mut kept: Vec<String> = Vec::new();
    for a in agents.iter().map(|a| a.trim()) {
        let named = !a.is_empty()
            && a.len() <= 64
            && a.chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
        // The Concierge isn't one of a channel's chosen agents: choosing it would be every message.
        if !named || a == "sous" {
            return Err(BridgeError::Invalid(format!(
                "{a:?} isn't an agent's name."
            )));
        }
        if !kept.iter().any(|k| k == a) {
            kept.push(a.to_string());
        }
    }
    if kept.is_empty() {
        return Err(BridgeError::Invalid(
            "Choose at least one agent, or let every agent in.".into(),
        ));
    }
    if kept.len() > MAX_AGENTS {
        return Err(BridgeError::Invalid(format!(
            "A channel can hold at most {MAX_AGENTS} agents by name."
        )));
    }
    Ok(Some(kept))
}

/// The people a channel is for, as kept: each member id once, in the order given. `None` is
/// everyone in the project. An empty list is the host alone.
fn chosen_people(people: Option<Vec<String>>) -> Result<Option<Vec<String>>> {
    let Some(people) = people else {
        return Ok(None);
    };
    let mut kept: Vec<String> = Vec::new();
    for p in people.iter().map(|p| p.trim()) {
        let id = !p.is_empty()
            && p.len() <= 128
            && p.chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_".contains(c));
        if !id {
            return Err(BridgeError::Invalid(
                "Someone chosen has an id Yoke doesn't recognize.".into(),
            ));
        }
        if !kept.iter().any(|k| k == p) {
            kept.push(p.to_string());
        }
    }
    if kept.len() > MAX_PEOPLE {
        return Err(BridgeError::Invalid(format!(
            "A channel can be meant for at most {MAX_PEOPLE} chosen people."
        )));
    }
    Ok(Some(kept))
}

/// Add a channel named `name` to `project`, as `by`, holding `agents` (every agent when `None`)
/// and for `people` (everyone in the project when `None`). The channels after it.
pub fn add(
    dir: &Path,
    project: &str,
    name: &str,
    agents: Option<Vec<String>>,
    people: Option<Vec<String>>,
    by: &str,
) -> Result<(Channel, View)> {
    let agents = chosen_agents(agents)?;
    let people = chosen_people(people)?;
    let name = clean(name);
    if name.is_empty() {
        return Err(BridgeError::Invalid("Give the channel a name.".into()));
    }
    if name.chars().count() > MAX_NAME {
        return Err(BridgeError::Invalid(format!(
            "A channel's name can be at most {MAX_NAME} characters."
        )));
    }
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    let taken = |n: &str| n.to_lowercase() == name.to_lowercase();
    if taken(GENERAL_NAME) || saved.channels.iter().any(|c| taken(&c.name)) {
        return Err(BridgeError::Invalid(format!(
            "There's already a channel named {name}."
        )));
    }
    if saved.channels.len() >= MAX_CHANNELS {
        return Err(BridgeError::Invalid(format!(
            "A project can have at most {MAX_CHANNELS} channels."
        )));
    }
    let channel = Channel {
        id: crate::store::new_id(),
        name,
        at: crate::chat::now_ms(),
        agents,
        // A new channel, once public, starts with only the host in it; the others join it.
        joined: Some(Vec::new()),
        people,
    };
    saved.channels.push(channel.clone());
    save(dir, project, &saved)?;
    logged(
        dir,
        &Logged {
            at: channel.at,
            project,
            action: "channel_add",
            channel: &channel.id,
            name: &channel.name,
            by,
            agents: channel.agents.as_deref().map(Some),
            people: Some(channel.people.as_deref()),
            member: None,
            before: None,
            undo: "remove the channel while nothing was sent in it",
        },
    );
    Ok((channel, view_of(saved)))
}

/// Undo of `add`: remove channel `id` from `project`, as `by`, if nothing was sent in it.
pub fn remove(dir: &Path, project: &str, id: &str, by: &str) -> Result<View> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    let Some(at) = saved.channels.iter().position(|c| c.id == id) else {
        return Err(BridgeError::Invalid("That channel is already gone.".into()));
    };
    if saved.placed.values().any(|c| c == id) {
        return Err(BridgeError::Invalid(format!(
            "Messages were sent in {}, so it stays.",
            saved.channels[at].name
        )));
    }
    let channel = saved.channels.remove(at);
    save(dir, project, &saved)?;
    logged(
        dir,
        &Logged {
            at: crate::chat::now_ms(),
            project,
            action: "channel_remove",
            channel: &channel.id,
            name: &channel.name,
            by,
            agents: channel.agents.as_deref().map(Some),
            people: None,
            member: None,
            before: None,
            undo: "add a channel of the same name again",
        },
    );
    Ok(view_of(saved))
}

/// Make channel `id` of `project` for `people` (everyone in the project when `None`), as `by`.
/// The channels after it, and who it was for before, which the Undo sets back. General is always
/// everyone's.
pub fn set_people(
    dir: &Path,
    project: &str,
    id: &str,
    people: Option<Vec<String>>,
    by: &str,
) -> Result<(View, Option<Vec<String>>)> {
    if id == GENERAL {
        return Err(BridgeError::Invalid(
            "General is for everyone in the project.".into(),
        ));
    }
    let people = chosen_people(people)?;
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    let Some(channel) = saved.channels.iter_mut().find(|c| c.id == id) else {
        return Err(BridgeError::Invalid("That channel is gone.".into()));
    };
    let before = std::mem::replace(&mut channel.people, people);
    // Turning public, its people stay in it, beside whoever had joined before it was private.
    if let (Some(was), None, Some(joined)) = (&before, &channel.people, &mut channel.joined) {
        for p in was {
            if !joined.contains(p) {
                joined.push(p.clone());
            }
        }
    }
    let channel = channel.clone();
    save(dir, project, &saved)?;
    logged(
        dir,
        &Logged {
            at: crate::chat::now_ms(),
            project,
            action: "channel_people",
            channel: &channel.id,
            name: &channel.name,
            by,
            agents: None,
            people: Some(channel.people.as_deref()),
            member: None,
            before: Some(before.as_deref()),
            undo: "set who the channel is for back to before",
        },
    );
    Ok((view_of(saved), before))
}

/// Make channel `id` of `project` hold `agents` (every agent when `None`), as `by`. The channels
/// after it, and the agents it held before, which the Undo sets back. General always holds every
/// agent. What was already sent in the channel stays there.
pub fn set_agents(
    dir: &Path,
    project: &str,
    id: &str,
    agents: Option<Vec<String>>,
    by: &str,
) -> Result<(View, Option<Vec<String>>)> {
    if id == GENERAL {
        return Err(BridgeError::Invalid("General holds every agent.".into()));
    }
    let agents = chosen_agents(agents)?;
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    let Some(channel) = saved.channels.iter_mut().find(|c| c.id == id) else {
        return Err(BridgeError::Invalid("That channel is gone.".into()));
    };
    let before = std::mem::replace(&mut channel.agents, agents);
    let channel = channel.clone();
    save(dir, project, &saved)?;
    logged(
        dir,
        &Logged {
            at: crate::chat::now_ms(),
            project,
            action: "channel_agents",
            channel: &channel.id,
            name: &channel.name,
            by,
            agents: Some(channel.agents.as_deref()),
            people: None,
            member: None,
            before: Some(before.as_deref()),
            undo: "set the agents the channel holds back to before",
        },
    );
    Ok((view_of(saved), before))
}

/// Put room member `member` in public channel `id` of `project` (`leave` is its undo), as `by`.
/// Joining one they are already in changes nothing and logs nothing.
pub fn join(dir: &Path, project: &str, id: &str, member: &str, by: &str) -> Result<View> {
    membership(dir, project, id, member, by, true)
}

/// Take room member `member` out of public channel `id` of `project` (`join` is its undo), as
/// `by`. A channel everyone in the project is in (one added before joining) has no one to take
/// out; leaving one they aren't in changes nothing.
pub fn leave(dir: &Path, project: &str, id: &str, member: &str, by: &str) -> Result<View> {
    membership(dir, project, id, member, by, false)
}

fn membership(
    dir: &Path,
    project: &str,
    id: &str,
    member: &str,
    by: &str,
    join: bool,
) -> Result<View> {
    if id == GENERAL {
        return Err(BridgeError::Invalid(
            "Everyone in the project is in General.".into(),
        ));
    }
    if member.is_empty() {
        return Err(BridgeError::Invalid("No one to join the channel.".into()));
    }
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    let Some(channel) = saved.channels.iter_mut().find(|c| c.id == id) else {
        return Err(BridgeError::Invalid("That channel is gone.".into()));
    };
    if channel.people.is_some() {
        return Err(BridgeError::Invalid(
            "That channel is private: only the people chosen for it are in it.".into(),
        ));
    }
    let Some(joined) = channel.joined.as_mut() else {
        return if join {
            Ok(view_of(saved))
        } else {
            Err(BridgeError::Invalid(
                "Everyone in the project is in that channel.".into(),
            ))
        };
    };
    let was_in = joined.iter().any(|m| m == member);
    if was_in == join {
        return Ok(view_of(saved));
    }
    if join {
        if joined.len() >= MAX_PEOPLE {
            return Err(BridgeError::Invalid(format!(
                "A channel can have at most {MAX_PEOPLE} people."
            )));
        }
        joined.push(member.to_string());
    } else {
        joined.retain(|m| m != member);
    }
    let channel = channel.clone();
    save(dir, project, &saved)?;
    logged(
        dir,
        &Logged {
            at: crate::chat::now_ms(),
            project,
            action: if join {
                "channel_join"
            } else {
                "channel_leave"
            },
            channel: &channel.id,
            name: &channel.name,
            by,
            agents: None,
            people: None,
            member: Some(member),
            before: None,
            undo: if join {
                "leave the channel"
            } else {
                "join the channel again"
            },
        },
    );
    Ok(view_of(saved))
}

/// Whether `channel` is one `project` has, General included.
pub fn has(dir: &Path, project: &str, channel: &str) -> Result<bool> {
    Ok(channel == GENERAL || load(dir, project)?.channels.iter().any(|c| c.id == channel))
}

impl Channel {
    /// Whether the room member `member` can read it.
    pub fn open_to(&self, member: &str) -> bool {
        (self.people.as_ref()).is_none_or(|p| p.iter().any(|x| x == member))
    }

    /// Whether the room member `member` is in it: a private channel's people, a public channel's
    /// who joined it, and everyone in one added before joining.
    pub fn joined_by(&self, member: &str) -> bool {
        match (&self.people, &self.joined) {
            (Some(people), _) => people.iter().any(|x| x == member),
            (None, Some(joined)) => joined.iter().any(|x| x == member),
            (None, None) => true,
        }
    }

    /// Why a message to `cook` (the Concierge when `None` or `sous`) can't be sent in it: it
    /// holds only some agents and `cook` isn't one of them. `None` when it can go.
    pub fn refusal(&self, cook: Option<&str>) -> Option<String> {
        let agents = self.agents.as_deref()?;
        let cook = cook.filter(|c| *c != "sous");
        if cook.is_some_and(|cook| agents.iter().any(|a| a == cook)) {
            return None;
        }
        let names = agents
            .iter()
            .map(|a| format!("@{a}"))
            .collect::<Vec<_>>()
            .join(", ");
        Some(format!(
            "Only {names} can be asked in {}. Write to one of them, or send this in General.",
            self.name
        ))
    }
}

/// The added channels of `view` that the room member `member` can read, each with only those of
/// its people who are still `let_in`. Of who joined a public one, it says only whether they did.
pub fn shared_with(view: &View, member: &str, let_in: impl Fn(&str) -> bool) -> Vec<Channel> {
    (view.channels.iter())
        .filter(|c| c.id != GENERAL && c.open_to(member))
        .cloned()
        .map(|mut c| {
            if let Some(people) = &mut c.people {
                people.retain(|p| let_in(p));
            }
            if let Some(joined) = &mut c.joined {
                joined.retain(|p| p == member);
            }
            c
        })
        .collect()
}

/// What an invited person's window draws: General, then the channels shared with them.
pub fn view_from(channels: &[Channel], placed: BTreeMap<String, String>) -> View {
    view_of(Saved {
        channels: channels.to_vec(),
        placed,
    })
}

/// Why a message to `cook` can't be sent in `channel` (`Channel::refusal`).
pub fn refusal(
    dir: &Path,
    project: &str,
    channel: &str,
    cook: Option<&str>,
) -> Result<Option<String>> {
    if channel == GENERAL {
        return Ok(None);
    }
    let saved = load(dir, project)?;
    let channel = saved.channels.iter().find(|c| c.id == channel);
    Ok(channel.and_then(|c| c.refusal(cook)))
}

/// Record that message `message` is sent in `channel`, before it is (`send_placed`). General
/// needs no record.
pub fn place(dir: &Path, project: &str, message: &str, channel: &str) -> Result<()> {
    if channel == GENERAL {
        return Ok(());
    }
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    if !saved.channels.iter().any(|c| c.id == channel) {
        return Err(BridgeError::Invalid("That channel is gone.".into()));
    }
    saved
        .placed
        .insert(message.to_string(), channel.to_string());
    save(dir, project, &saved)
}

/// The private channel (one for chosen people) thread event `e` is in, if any: by the message
/// it belongs to, as `channelOf` in `src/channelsLogic.ts` places it. What was posted unasked is
/// in General.
pub fn private_of<'a>(view: &'a View, e: &crate::chat::Event) -> Option<&'a Channel> {
    added_of(view, e).filter(|c| c.people.is_some())
}

/// The added channel thread event `e` is in; none for General.
pub fn added_of<'a>(view: &'a View, e: &crate::chat::Event) -> Option<&'a Channel> {
    let placed = view.placed.get(message_of(e)?)?;
    (view.channels.iter()).find(|c| &c.id == placed)
}

/// The message thread event `e` belongs to; none for something posted unasked.
pub fn message_of(e: &crate::chat::Event) -> Option<&str> {
    use crate::chat::Event;
    match e {
        Event::Sent { id, .. }
        | Event::Reply { id, .. }
        | Event::Bot { id, .. }
        | Event::Steered { id, .. }
        | Event::Interrupted { id, .. }
        | Event::Cancelled { id, .. }
        | Event::Reaction { id, .. }
        | Event::AgentChat { id, .. } => Some(id),
        Event::Posted { .. } => None,
    }
}

/// Send a message in `channel` of `project` (General when `None`): `send` sends it under the id
/// it is given. The message is recorded in its channel under that id before `send` runs, so the
/// room never finds it in the thread unplaced and shares a private channel's as everyone's.
/// One that can't be recorded isn't sent. One whose send fails stays recorded: the agent may
/// have it even so (a steer is typed before it is written down; a ticket can be queued before a
/// connection fails), and its reply belongs in the same channel.
pub fn send_placed<T>(
    dir: &Path,
    project: &str,
    channel: Option<&str>,
    send: impl FnOnce(Option<String>) -> Result<T>,
) -> Result<T> {
    send(place_new(dir, project, channel)?)
}

/// The id to send a new message in `channel` under, recorded there; none for General, which
/// needs no record.
pub fn place_new(dir: &Path, project: &str, channel: Option<&str>) -> Result<Option<String>> {
    let Some(channel) = channel.filter(|c| *c != GENERAL) else {
        return Ok(None);
    };
    let message = crate::store::new_id();
    place(dir, project, &message, channel)?;
    Ok(Some(message))
}

/// Forget the project's channels, and their log, with the project.
pub fn forget(dir: &Path, project: &str) -> Result<()> {
    let saved = file(dir, project)?;
    for path in [saved.with_extension("jsonl"), saved] {
        match std::fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_project_starts_with_general_alone() {
        let d = tempfile::tempdir().unwrap();
        let v = view(d.path(), "p1").unwrap();
        assert_eq!(v.channels, vec![general()]);
        assert!(v.placed.is_empty());
    }

    #[test]
    fn add_keeps_the_name_after_general_and_logs_it() {
        let d = tempfile::tempdir().unwrap();
        let (c, v) = add(d.path(), "p1", "  #design   reviews ", None, None, "Ana").unwrap();
        assert_eq!(c.name, "design reviews");
        assert_eq!(
            v.channels
                .iter()
                .map(|c| c.name.as_str())
                .collect::<Vec<_>>(),
            ["General", "design reviews"]
        );
        assert_eq!(view(d.path(), "p1").unwrap(), v);
        let log = std::fs::read_to_string(d.path().join("channels/p1.jsonl")).unwrap();
        assert!(
            log.contains("\"action\":\"channel_add\"") && log.contains("\"by\":\"Ana\""),
            "{log}"
        );
        // Another project has its own.
        assert_eq!(view(d.path(), "p2").unwrap().channels.len(), 1);
    }

    #[test]
    fn add_refuses_an_empty_long_or_taken_name() {
        let d = tempfile::tempdir().unwrap();
        assert!(add(d.path(), "p1", "  # ", None, None, "Ana").is_err());
        assert!(add(d.path(), "p1", &"x".repeat(MAX_NAME + 1), None, None, "Ana").is_err());
        assert!(add(d.path(), "p1", "general", None, None, "Ana").is_err());
        add(d.path(), "p1", "Launch", None, None, "Ana").unwrap();
        assert!(add(d.path(), "p1", "LAUNCH", None, None, "Ana").is_err());
        assert!(add(d.path(), "../x", "ok", None, None, "Ana").is_err());
    }

    #[test]
    fn a_placed_message_stays_in_its_channel() {
        let d = tempfile::tempdir().unwrap();
        let (c, _) = add(d.path(), "p1", "Launch", None, None, "Ana").unwrap();
        place(d.path(), "p1", "m1", &c.id).unwrap();
        place(d.path(), "p1", "m2", GENERAL).unwrap();
        let v = view(d.path(), "p1").unwrap();
        assert_eq!(v.placed.get("m1"), Some(&c.id));
        assert_eq!(v.placed.get("m2"), None, "General needs no record");
        assert!(place(d.path(), "p1", "m3", "nope").is_err());
        assert!(has(d.path(), "p1", &c.id).unwrap() && has(d.path(), "p1", GENERAL).unwrap());
    }

    #[test]
    fn undo_removes_only_an_unused_channel() {
        let d = tempfile::tempdir().unwrap();
        let (empty, _) = add(d.path(), "p1", "Empty", None, None, "Ana").unwrap();
        let (used, _) = add(d.path(), "p1", "Used", None, None, "Ana").unwrap();
        place(d.path(), "p1", "m1", &used.id).unwrap();
        let v = remove(d.path(), "p1", &empty.id, "Ana").unwrap();
        assert_eq!(
            v.channels
                .iter()
                .map(|c| c.name.as_str())
                .collect::<Vec<_>>(),
            ["General", "Used"]
        );
        assert!(remove(d.path(), "p1", &used.id, "Ana").is_err());
        assert!(
            remove(d.path(), "p1", &empty.id, "Ana").is_err(),
            "already gone"
        );
        let log = std::fs::read_to_string(d.path().join("channels/p1.jsonl")).unwrap();
        assert!(log.contains("channel_remove"), "{log}");
    }

    #[test]
    fn a_channel_with_chosen_agents_takes_messages_only_to_them() {
        let d = tempfile::tempdir().unwrap();
        let mark = Some(vec!["app".to_string(), " rev ".into(), "app".into()]);
        let (c, v) = add(d.path(), "p1", "Mark's room", mark, None, "Ana").unwrap();
        assert_eq!(
            c.agents.as_deref(),
            Some(&["app".to_string(), "rev".into()][..])
        );
        assert_eq!(v.channels[1], c);
        assert_eq!(view(d.path(), "p1").unwrap().channels[1], c, "kept");
        let no = |cook| refusal(d.path(), "p1", &c.id, cook).unwrap();
        assert_eq!(no(Some("app")), None);
        assert_eq!(no(Some("rev")), None);
        let why = no(Some("ops")).expect("an agent not in it");
        assert!(
            why.contains("@app, @rev") && why.contains("Mark's room"),
            "{why}"
        );
        assert!(no(None).is_some(), "the Concierge isn't in it");
        assert!(no(Some("sous")).is_some(), "nor by name");
        // A channel for every agent, and General, take a message to anyone.
        let (all, _) = add(d.path(), "p1", "Launch", None, None, "Ana").unwrap();
        assert_eq!(refusal(d.path(), "p1", &all.id, None).unwrap(), None);
        assert_eq!(refusal(d.path(), "p1", GENERAL, Some("ops")).unwrap(), None);
        let log = std::fs::read_to_string(d.path().join("channels/p1.jsonl")).unwrap();
        assert!(log.contains("\"agents\":[\"app\",\"rev\"]"), "{log}");
        // Saved without the field, an older file reads as every agent.
        assert!(!serde_json::to_string(&all).unwrap().contains("agents"));
    }

    #[test]
    fn add_refuses_no_agents_the_concierge_or_a_bad_name() {
        let d = tempfile::tempdir().unwrap();
        for agents in [
            vec![],
            vec!["sous".to_string()],
            vec!["a b".into()],
            vec!["  ".into()],
        ] {
            assert!(add(d.path(), "p1", "Room", Some(agents), None, "Ana").is_err());
        }
        assert_eq!(view(d.path(), "p1").unwrap().channels.len(), 1);
    }

    #[test]
    fn changing_a_channels_agents_is_logged_and_undo_sets_the_earlier_list_back() {
        let d = tempfile::tempdir().unwrap();
        let names = |l: &[&str]| Some(l.iter().map(|a| a.to_string()).collect::<Vec<_>>());
        let (c, _) = add(
            d.path(),
            "p1",
            "Room",
            names(&["app", "rev"]),
            Some(vec!["m1".into()]),
            "Ana",
        )
        .unwrap();
        let asks = |cook| refusal(d.path(), "p1", &c.id, cook).unwrap().is_none();
        let (v, before) = set_agents(d.path(), "p1", &c.id, names(&["ops"]), "Bo").unwrap();
        assert_eq!(v.channels[1].agents, names(&["ops"]));
        assert_eq!(v.channels[1].people, c.people, "who it is for stays");
        assert_eq!(before, names(&["app", "rev"]));
        assert!(asks(Some("ops")) && !asks(Some("app")), "used from now on");
        // Undo sets the earlier list back, and is a change of its own.
        let (v, undone) = set_agents(d.path(), "p1", &c.id, before, "Bo").unwrap();
        assert_eq!(v.channels[1], c);
        assert_eq!(view(d.path(), "p1").unwrap().channels[1], c, "kept");
        assert_eq!(undone, names(&["ops"]));
        assert!(asks(Some("app")) && !asks(Some("ops")));
        // Every agent lets a message go to the Concierge too.
        let (v, _) = set_agents(d.path(), "p1", &c.id, None, "Bo").unwrap();
        assert_eq!(v.channels[1].agents, None);
        assert!(asks(None));
        let log = std::fs::read_to_string(d.path().join("channels/p1.jsonl")).unwrap();
        let changes: Vec<serde_json::Value> = log
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .filter(|l: &serde_json::Value| l["action"] == "channel_agents")
            .collect();
        assert_eq!(changes.len(), 3, "{log}");
        assert_eq!(changes[0]["agents"], serde_json::json!(["ops"]));
        assert_eq!(changes[0]["before"], serde_json::json!(["app", "rev"]));
        assert_eq!(changes[0]["by"], "Bo");
        assert_eq!(changes[1]["agents"], serde_json::json!(["app", "rev"]));
        assert_eq!(changes[2].get("agents"), Some(&serde_json::Value::Null));
    }

    #[test]
    fn set_agents_refuses_general_a_gone_channel_no_agents_or_the_concierge() {
        let d = tempfile::tempdir().unwrap();
        let (c, _) = add(d.path(), "p1", "Room", None, None, "Ana").unwrap();
        let set = |id: &str, agents: &[&str]| {
            let agents = agents.iter().map(|a| a.to_string()).collect();
            set_agents(d.path(), "p1", id, Some(agents), "Ana")
        };
        assert!(set(GENERAL, &["app"]).is_err());
        assert!(set("nope", &["app"]).is_err());
        assert!(set(&c.id, &[]).is_err());
        assert!(set(&c.id, &["sous"]).is_err());
        assert_eq!(view(d.path(), "p1").unwrap().channels[1].agents, None);
        let log = std::fs::read_to_string(d.path().join("channels/p1.jsonl")).unwrap();
        assert!(!log.contains("channel_agents"), "{log}");
    }

    #[test]
    fn a_channel_for_chosen_people_lists_only_them_and_undo_sets_the_list_back() {
        let d = tempfile::tempdir().unwrap();
        let (c, _) = add(
            d.path(),
            "p1",
            "Plans",
            None,
            Some(vec!["m1".into(), " m2".into(), "m1".into()]),
            "Ana",
        )
        .unwrap();
        assert_eq!(
            c.people.as_deref(),
            Some(&["m1".to_string(), "m2".into()][..])
        );
        let added = std::fs::read_to_string(d.path().join("channels/p1.jsonl")).unwrap();
        assert!(added.contains("\"people\":[\"m1\",\"m2\"]"), "{added}");
        // Changed to Bo alone: the view lists only Bo, and the change says who it was for before.
        let (v, before) =
            set_people(d.path(), "p1", &c.id, Some(vec!["m2".into()]), "Ana").unwrap();
        assert_eq!(
            v.channels[1].people.as_deref(),
            Some(&["m2".to_string()][..])
        );
        assert_eq!(
            before.as_deref(),
            Some(&["m1".to_string(), "m2".into()][..])
        );
        assert_eq!(
            view(d.path(), "p1").unwrap().channels[1].people,
            v.channels[1].people,
            "kept"
        );
        // Undo sets the earlier list back, and is a change of its own.
        let (v, undone) = set_people(d.path(), "p1", &c.id, before, "Ana").unwrap();
        assert_eq!(
            v.channels[1].people.as_deref(),
            Some(&["m1".to_string(), "m2".into()][..])
        );
        assert_eq!(undone.as_deref(), Some(&["m2".to_string()][..]));
        // Everyone again, and the host alone (an empty list) are both kept as chosen.
        let (v, _) = set_people(d.path(), "p1", &c.id, None, "Ana").unwrap();
        assert_eq!(v.channels[1].people, None);
        let (v, _) = set_people(d.path(), "p1", &c.id, Some(vec![]), "Ana").unwrap();
        assert_eq!(v.channels[1].people, Some(vec![]));
        let log = std::fs::read_to_string(d.path().join("channels/p1.jsonl")).unwrap();
        let changes: Vec<serde_json::Value> = log
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .filter(|l: &serde_json::Value| l["action"] == "channel_people")
            .collect();
        assert_eq!(changes.len(), 4, "{log}");
        assert_eq!(changes[0]["people"], serde_json::json!(["m2"]));
        assert_eq!(changes[0]["before"], serde_json::json!(["m1", "m2"]));
        assert_eq!(changes[2]["people"], serde_json::Value::Null);
        assert_eq!(changes[0]["by"], "Ana");
    }

    #[test]
    fn a_new_public_channel_starts_with_only_the_host_and_a_member_joins_and_leaves_it() {
        let d = tempfile::tempdir().unwrap();
        let (c, _) = add(d.path(), "p1", "Engineering", None, None, "Ana").unwrap();
        assert_eq!(c.joined, Some(vec![]));
        assert!(!c.joined_by("m1"), "not in it until they join");
        assert!(c.open_to("m1"), "a public channel is everyone's to read");

        let v = join(d.path(), "p1", &c.id, "m1", "Bo").unwrap();
        let got = |v: &View| v.channels.iter().find(|x| x.id == c.id).unwrap().clone();
        assert_eq!(got(&v).joined, Some(vec!["m1".to_string()]));
        assert!(got(&v).joined_by("m1"));
        // Joining again changes nothing and logs nothing more.
        join(d.path(), "p1", &c.id, "m1", "Bo").unwrap();
        let log = || std::fs::read_to_string(d.path().join("channels/p1.jsonl")).unwrap();
        assert_eq!(
            log().matches("\"action\":\"channel_join\"").count(),
            1,
            "{}",
            log()
        );
        assert!(log().contains("\"member\":\"m1\"") && log().contains("\"by\":\"Bo\""));

        // Leave is Join's undo.
        let v = leave(d.path(), "p1", &c.id, "m1", "Bo").unwrap();
        assert_eq!(got(&v).joined, Some(vec![]));
        assert!(log().contains("\"action\":\"channel_leave\""), "{}", log());
        assert_eq!(view(d.path(), "p1").unwrap(), v);
    }

    #[test]
    fn someone_is_told_only_whether_they_joined_never_who_else_did() {
        let d = tempfile::tempdir().unwrap();
        let (c, _) = add(d.path(), "p1", "Engineering", None, None, "Ana").unwrap();
        join(d.path(), "p1", &c.id, "m1", "Bo").unwrap();
        let v = join(d.path(), "p1", &c.id, "m2", "Cy").unwrap();
        let told = |member: &str| shared_with(&v, member, |_| true)[0].joined.clone();
        assert_eq!(told("m1"), Some(vec!["m1".to_string()]));
        assert_eq!(told("m3"), Some(vec![]));
    }

    #[test]
    fn join_refuses_general_a_private_channel_and_a_gone_one_and_everyone_is_in_an_old_one() {
        let d = tempfile::tempdir().unwrap();
        let (private, _) = add(
            d.path(),
            "p1",
            "plans",
            None,
            Some(vec!["m1".into()]),
            "Ana",
        )
        .unwrap();
        assert!(
            private.joined_by("m1") && !private.joined_by("m2"),
            "a private channel goes by its people"
        );
        for id in [GENERAL, private.id.as_str(), "gone"] {
            assert!(join(d.path(), "p1", id, "m2", "Bo").is_err(), "{id}");
        }
        // A channel added before joining is everyone's: joining it changes nothing, leaving it can't.
        let mut saved = load(d.path(), "p1").unwrap();
        saved.channels.push(Channel {
            id: "old".into(),
            name: "old".into(),
            at: 1,
            agents: None,
            people: None,
            joined: None,
        });
        save(d.path(), "p1", &saved).unwrap();
        let v = join(d.path(), "p1", "old", "m2", "Bo").unwrap();
        assert_eq!(
            v.channels.iter().find(|c| c.id == "old").unwrap().joined,
            None
        );
        assert!(v
            .channels
            .iter()
            .find(|c| c.id == "old")
            .unwrap()
            .joined_by("m2"));
        assert!(leave(d.path(), "p1", "old", "m2", "Bo").is_err());
    }

    #[test]
    fn a_private_channel_made_public_keeps_its_people_in_it() {
        let d = tempfile::tempdir().unwrap();
        let (c, _) = add(
            d.path(),
            "p1",
            "plans",
            None,
            Some(vec!["m1".into()]),
            "Ana",
        )
        .unwrap();
        let (v, _) = set_people(d.path(), "p1", &c.id, None, "Ana").unwrap();
        let now = v.channels.iter().find(|x| x.id == c.id).unwrap();
        assert_eq!(now.joined, Some(vec!["m1".to_string()]));
        let (v, _) = set_people(d.path(), "p1", &c.id, Some(vec!["m2".into()]), "Ana").unwrap();
        let now = v.channels.iter().find(|x| x.id == c.id).unwrap();
        assert!(now.joined_by("m2") && !now.joined_by("m1"));
    }

    #[test]
    fn undoing_a_change_to_private_keeps_who_was_in_the_public_channel() {
        let d = tempfile::tempdir().unwrap();
        let (new, _) = add(d.path(), "p1", "Engineering", None, None, "Ana").unwrap();
        join(d.path(), "p1", &new.id, "m1", "Bo").unwrap();
        let mut saved = load(d.path(), "p1").unwrap();
        saved.channels.push(Channel {
            id: "old".into(),
            name: "old".into(),
            joined: None,
            ..new.clone()
        });
        save(d.path(), "p1", &saved).unwrap();
        for id in [new.id.as_str(), "old"] {
            set_people(d.path(), "p1", id, Some(vec!["m2".into()]), "Ana").unwrap();
            let (v, _) = set_people(d.path(), "p1", id, None, "Ana").unwrap();
            let now = v.channels.iter().find(|c| c.id == id).unwrap();
            assert!(now.joined_by("m1") && now.joined_by("m2"), "{now:?}");
            // Everyone is still in the old one; no one else came into the new one.
            assert_eq!(now.joined_by("m3"), id == "old");
        }
    }

    #[test]
    fn set_people_refuses_general_a_gone_channel_or_a_bad_id() {
        let d = tempfile::tempdir().unwrap();
        let (c, _) = add(d.path(), "p1", "Plans", None, None, "Ana").unwrap();
        assert!(set_people(d.path(), "p1", GENERAL, Some(vec![]), "Ana").is_err());
        assert!(set_people(d.path(), "p1", "nope", Some(vec![]), "Ana").is_err());
        assert!(set_people(d.path(), "p1", &c.id, Some(vec!["../x".into()]), "Ana").is_err());
        assert_eq!(view(d.path(), "p1").unwrap().channels[1].people, None);
    }

    #[test]
    fn a_message_its_replies_and_its_cancel_are_in_its_private_channel_and_a_post_is_not() {
        use crate::chat::Event;
        let d = tempfile::tempdir().unwrap();
        let (private, _) = add(
            d.path(),
            "p1",
            "Plans",
            None,
            Some(vec!["m1".into()]),
            "Ana",
        )
        .unwrap();
        let (open, _) = add(d.path(), "p1", "Launch", None, None, "Ana").unwrap();
        place(d.path(), "p1", "m1", &private.id).unwrap();
        place(d.path(), "p1", "m2", &open.id).unwrap();
        let v = view(d.path(), "p1").unwrap();
        let reply = |id: &str| Event::Reply {
            id: id.into(),
            at: 0,
            file: "f".into(),
            seq: None,
            from: None,
            is_final: true,
            text: "done".into(),
        };
        let cancel = Event::Cancelled {
            id: "m1".into(),
            at: 0,
            deleted: false,
        };
        let post = Event::Posted {
            id: "m1".into(),
            at: 0,
            file: "f".into(),
            text: "unasked".into(),
        };
        assert_eq!(
            private_of(&v, &reply("m1")).map(|c| &c.id),
            Some(&private.id)
        );
        assert_eq!(private_of(&v, &cancel).map(|c| &c.id), Some(&private.id));
        assert_eq!(private_of(&v, &post), None, "posted unasked: General");
        assert_eq!(private_of(&v, &reply("m2")), None, "a channel for everyone");
        assert_eq!(private_of(&v, &reply("m3")), None, "not placed: General");
    }

    #[test]
    fn a_message_is_recorded_in_its_channel_before_it_is_sent() {
        let d = tempfile::tempdir().unwrap();
        let (c, _) = add(d.path(), "p1", "Plans", None, Some(vec![]), "Ana").unwrap();
        let sent = send_placed(d.path(), "p1", Some(&c.id), |id| {
            let id = id.expect("an id chosen for it");
            // What the room reads while the message goes out already places it.
            assert_eq!(view(d.path(), "p1").unwrap().placed.get(&id), Some(&c.id));
            Ok(id)
        })
        .unwrap();
        assert_eq!(view(d.path(), "p1").unwrap().placed.get(&sent), Some(&c.id));
        // General needs no id chosen and no record.
        assert_eq!(
            send_placed(d.path(), "p1", Some(GENERAL), Ok).unwrap(),
            None
        );
        assert_eq!(send_placed(d.path(), "p1", None, Ok).unwrap(), None);
    }

    #[test]
    fn a_message_that_cant_be_recorded_in_its_channel_isnt_sent() {
        let d = tempfile::tempdir().unwrap();
        let mut sent = false;
        let r = send_placed(d.path(), "p1", Some("gone"), |_| {
            sent = true;
            Ok(())
        });
        assert!(r.is_err());
        assert!(!sent);
    }

    #[test]
    fn a_message_whose_send_fails_stays_in_its_channel() {
        let d = tempfile::tempdir().unwrap();
        let (c, _) = add(d.path(), "p1", "Plans", None, Some(vec![]), "Ana").unwrap();
        let mut tried = None;
        let r = send_placed(d.path(), "p1", Some(&c.id), |id| -> Result<()> {
            tried = id;
            Err(BridgeError::Failed(
                "the connection dropped after the ticket went".into(),
            ))
        });
        assert!(r.is_err());
        // The agent may have it: its reply, under the same id, stays private too.
        let tried = tried.unwrap();
        assert_eq!(
            view(d.path(), "p1").unwrap().placed.get(&tried),
            Some(&c.id)
        );
    }

    #[test]
    fn forget_drops_the_file() {
        let d = tempfile::tempdir().unwrap();
        add(d.path(), "p1", "Launch", None, None, "Ana").unwrap();
        forget(d.path(), "p1").unwrap();
        forget(d.path(), "p1").unwrap();
        assert!(!d.path().join("channels/p1.jsonl").exists());
        assert_eq!(view(d.path(), "p1").unwrap().channels.len(), 1);
    }
}
