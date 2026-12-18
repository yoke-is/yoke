//! Channels in a project's chat: General, which every project starts with, and the named ones
//! the host adds.
//!
//! A project keeps one thread (`chat.rs`). A channel is a view of it: `channels/<project>.json`
//! lists the channels the host added and the channel each message was sent in. A message the
//! file doesn't place, and everything Yoke or an agent posts unasked, is in General; a reply is
//! in the channel of the message it answers. The file is the host's, on the host's Mac: nothing
//! of it goes to the room, so invited people see the whole thread as before.
//!
//! Adding a channel, and its undo (removing it while nothing was sent in it), are lines in
//! `channels/<project>.jsonl`, deleted with the project.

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

/// Held across each read, change and write of a project's file, so two changes can't lose one.
static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Channel {
    pub id: String,
    pub name: String,
    /// When it was added; 0 for General.
    #[serde(default)]
    pub at: u64,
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

/// Add a channel named `name` to `project`, as `by`. The channels after it.
pub fn add(dir: &Path, project: &str, name: &str, by: &str) -> Result<(Channel, View)> {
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
            undo: "add a channel of the same name again",
        },
    );
    Ok(view_of(saved))
}

/// Whether `channel` is one `project` has, General included.
pub fn has(dir: &Path, project: &str, channel: &str) -> Result<bool> {
    Ok(channel == GENERAL || load(dir, project)?.channels.iter().any(|c| c.id == channel))
}

/// Record that message `message` was sent in `channel`. General needs no record.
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
        let (c, v) = add(d.path(), "p1", "  #design   reviews ", "Ana").unwrap();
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
        assert!(add(d.path(), "p1", "  # ", "Ana").is_err());
        assert!(add(d.path(), "p1", &"x".repeat(MAX_NAME + 1), "Ana").is_err());
        assert!(add(d.path(), "p1", "general", "Ana").is_err());
        add(d.path(), "p1", "Launch", "Ana").unwrap();
        assert!(add(d.path(), "p1", "LAUNCH", "Ana").is_err());
        assert!(add(d.path(), "../x", "ok", "Ana").is_err());
    }

    #[test]
    fn a_placed_message_stays_in_its_channel() {
        let d = tempfile::tempdir().unwrap();
        let (c, _) = add(d.path(), "p1", "Launch", "Ana").unwrap();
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
        let (empty, _) = add(d.path(), "p1", "Empty", "Ana").unwrap();
        let (used, _) = add(d.path(), "p1", "Used", "Ana").unwrap();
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
    fn forget_drops_the_file() {
        let d = tempfile::tempdir().unwrap();
        add(d.path(), "p1", "Launch", "Ana").unwrap();
        forget(d.path(), "p1").unwrap();
        forget(d.path(), "p1").unwrap();
        assert!(!d.path().join("channels/p1.jsonl").exists());
        assert_eq!(view(d.path(), "p1").unwrap().channels.len(), 1);
    }
}
