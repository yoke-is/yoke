//! Direct messages: one person's words to one other person in a shared project, the host
//! included. Each travels as one `dm` frame sealed with the room key; the relay routes it by
//! member id to the recipient's Mac alone and keeps it a day for one who is offline. The
//! recipient's app answers with a sealed receipt, so the sender can say "Delivered" rather than
//! guess. Each Mac keeps its own copy in plain files, `dm/<project>/<other member>.jsonl`, apart
//! from the project's thread: no agent, Memory, preamble or Away copy ever reads them.
//! Deleting a conversation moves this Mac's copy into `deleted/` for [`KEEP_DELETED_MS`] so Undo
//! can bring it back, and notes each delete and Undo in `deleted/changes.jsonl`.

use crate::room::Frame;
use crate::seal::{RoomKey, Sender};
use serde::{Deserialize, Serialize};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

pub const KIND: &str = "dm";
/// The longest message, in characters: a chat line, not a file.
pub const MAX_TEXT: usize = 8_000;
pub const TOO_LONG: &str =
    "That message is too long to send directly; keep it under 8,000 characters";
pub const EMPTY: &str = "Type a message first";
/// The longest picture, as a data URL. With [`MAX_PICTURE_TEXT`] it fits the relay's 256 KiB
/// frame once sealed and base64-encoded.
pub const MAX_PICTURE: usize = 160 * 1024;
/// The longest message a picture goes with, in characters.
pub const MAX_PICTURE_TEXT: usize = 1_000;
pub const BAD_PICTURE: &str = "That picture can't be sent directly";
pub const VIEWER_STARTS: &str = "A Viewer can answer a direct message but can't start one";
pub const NOT_MEMBER: &str = "That person isn't let in to this project";
pub const NO_RELAY: &str =
    "This project's server can't carry direct messages yet; try again after it's updated";
pub const NOT_IN: &str = "Wait for the owner to let you in first.";
pub const NO_SUCH: &str = "That message isn't one you sent here";
pub const NOTHING_TO_DELETE: &str = "There's no conversation with them here to delete";

/// How long a deleted conversation can still be brought back.
pub const KEEP_DELETED_MS: u64 = 24 * 60 * 60 * 1000;

/// What a sealed `dm` frame carries.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Sealed {
    Message(Message),
    /// The recipient's app has message `of` and kept it.
    Receipt {
        of: String,
        from: String,
        to: String,
        /// The copy it kept has the picture. An older app says nothing of it here, whether it
        /// kept the picture (v0.1.48) or dropped it (before that).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        picture: bool,
    },
    /// From the host's app: the project moved to room `room` on `relay`, and `secret` is the
    /// reusable link of this person's role there. The room key stays the same.
    Moved {
        from: String,
        to: String,
        relay: String,
        room: String,
        secret: String,
    },
    /// From the host's app: the keys of each private channel this person is in, by channel id,
    /// one per epoch, oldest first, and the channels they can read. The whole set each time, so
    /// it replaces the last one.
    Channels {
        from: String,
        to: String,
        keys: std::collections::BTreeMap<String, Vec<String>>,
        /// None from a host whose Yoke doesn't share its channels.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        shared: Option<SharedChannels>,
    },
    /// From the app that made a video call's key: that key, for one generation of the call.
    CallKey(crate::calls::Key),
    /// To the host's app, from an invited person's: it can read private channels. One that can't
    /// is older and says nothing, so silence is what tells the host.
    Reads {
        from: String,
        to: String,
        /// It also takes messages for that person's own agents (`Ask`).
        #[serde(default)]
        asks: bool,
        /// It is a browser, which runs no agents: its `asks` says nothing of that person's Mac.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        browser: bool,
    },
    /// From the host's app, to the person whose own agent it names: a message for that agent.
    Ask(Ask),
    /// Back to the host's app: how message `id` to their agent `agent` stands.
    Stands {
        from: String,
        to: String,
        id: String,
        agent: String,
        state: AskState,
    },
    /// The host's app has recorded what `Stands` said of message `id`; `ended`: its last word.
    Heard {
        from: String,
        to: String,
        id: String,
        ended: bool,
    },
    /// From the host's app: message `id` is over there. End the run it has their agent in, or
    /// drop it if it waits.
    Halt {
        from: String,
        to: String,
        id: String,
    },
}

/// Someone's message to a person's own agent, as the host's app passes it to that person's.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Ask {
    /// The message's id in the project's thread.
    pub id: String,
    pub from: String,
    pub to: String,
    pub agent: String,
    pub text: String,
    /// Who wrote it: their member id and the name the project shows.
    pub sender: String,
    pub name: String,
}

/// How a message to a person's own agent stands on that person's Mac.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "is", rename_all = "snake_case")]
pub enum AskState {
    /// Kept for that person's Approve.
    Waiting,
    Working,
    Declined,
    /// Stopped before it answered, by the project's owner or with the agent's place there.
    Stopped,
    Failed {
        error: String,
    },
    Answered {
        text: String,
    },
}

impl AskState {
    pub fn ended(&self) -> bool {
        !matches!(self, AskState::Waiting | AskState::Working)
    }
}

/// The longest message to someone's own agent, in characters: words, not pictures.
pub const MAX_ASK: usize = 20_000;
/// The longest answer of theirs one frame carries, in bytes; a longer one is cut.
pub const MAX_ANSWER: usize = 100_000;
/// The longest reason why one didn't answer, in characters.
pub const MAX_WHY: usize = 500;

/// The project's channels as one invited person may see them: never one they can't read.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub struct SharedChannels {
    /// The added ones, in the order they were added.
    pub channels: Vec<crate::channels::Channel>,
    /// The names of the people those channels are for, by member id.
    #[serde(default)]
    pub names: std::collections::BTreeMap<String, String>,
    /// Message id → channel, for messages the room was sent before each said its own.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub placed: std::collections::BTreeMap<String, String>,
    /// Messages moved to another channel since they were sent: where they are is what `placed`
    /// says, General when it says nothing, whatever channel they came with.
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    pub moved: std::collections::BTreeSet<String>,
    /// A thread's first message → the name the host gave it, for threads in General and in those
    /// channels.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub threads: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Message {
    pub id: String,
    pub from: String,
    pub to: String,
    pub text: String,
    /// Milliseconds since the epoch, by the sender's clock.
    pub at: u64,
    /// For a message from the other person: when this Mac took it in, by its own clock. What
    /// orders a conversation and counts as unread, so a sender's clock can't.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub got: Option<u64>,
    /// A picture sent with the words, as a data URL. An app from before pictures shows the words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub picture: Option<String>,
}

impl Message {
    /// This message with `picture`, checked for what fits one frame.
    pub fn with_picture(mut self, picture: Option<String>) -> Result<Message, String> {
        self.picture = picture;
        if !self.picture_ok() {
            return Err(BAD_PICTURE.into());
        }
        Ok(self)
    }

    /// Only a PNG or JPEG data URL, so a window drawing it never fetches anything.
    fn picture_ok(&self) -> bool {
        let Some(p) = &self.picture else { return true };
        let data = ["png", "jpeg"]
            .iter()
            .find_map(|t| p.strip_prefix(&format!("data:image/{t};base64,")));
        p.len() <= MAX_PICTURE
            && self.text.chars().count() <= MAX_PICTURE_TEXT
            && data.is_some_and(|d| {
                !d.is_empty()
                    && d.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
            })
    }

    /// When this message happened, as this Mac counts it.
    pub fn when(&self) -> u64 {
        self.got.unwrap_or(self.at)
    }
}

impl Sealed {
    fn ends(&self) -> (&str, &str) {
        match self {
            Sealed::Message(m) => (&m.from, &m.to),
            Sealed::CallKey(k) => (&k.from, &k.to),
            Sealed::Receipt { from, to, .. }
            | Sealed::Moved { from, to, .. }
            | Sealed::Channels { from, to, .. }
            | Sealed::Reads { from, to, .. }
            | Sealed::Stands { from, to, .. }
            | Sealed::Heard { from, to, .. }
            | Sealed::Halt { from, to, .. } => (from, to),
            Sealed::Ask(a) => (&a.from, &a.to),
        }
    }
}

pub fn new_id(prefix: &str) -> String {
    let mut b = [0u8; 12];
    getrandom::getrandom(&mut b).expect("the system random source failed");
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{prefix}{hex}")
}

/// A new message from `from` to `to`, checked for what any sender must keep to.
pub fn compose(from: &str, to: &str, text: &str, at: u64) -> Result<Message, String> {
    let m = message(from, to, text, at)?;
    if to.is_empty() || to == from {
        return Err(NOT_MEMBER.into());
    }
    Ok(m)
}

fn message(from: &str, to: &str, text: &str, at: u64) -> Result<Message, String> {
    let text = text.trim();
    if text.is_empty() {
        return Err(EMPTY.into());
    }
    if text.chars().count() > MAX_TEXT {
        return Err(TOO_LONG.into());
    }
    Ok(Message {
        id: new_id("dm-"),
        from: from.into(),
        to: to.into(),
        text: text.into(),
        at,
        got: None,
        picture: None,
    })
}

/// What the id of a frame with a call's key starts with, which the relay reads too: it passes such a
/// frame on and never keeps it.
const CALL_KEY: &str = "dl-";

/// Whether `f` carries a call's key: of no use once the connection it was for is gone.
pub fn is_call_key(f: &Frame) -> bool {
    f.kind == KIND && f.body.as_deref().is_some_and(|b| b.starts_with(CALL_KEY))
}

/// Where a person's notes to themselves are kept: `dm/self/<their account id>.jsonl`. Project ids
/// are generated, so none is this word.
const SELF: &str = "self";

/// The frame that carries `s` to its recipient, sealed by `sender` for `room`.
pub fn seal(key: &RoomKey, sender: Sender, room: &str, s: &Sealed) -> Frame {
    let id = match s {
        Sealed::Message(m) => m.id.clone(),
        Sealed::Receipt { .. } => new_id("dr-"),
        Sealed::Moved { .. } => new_id("dv-"),
        Sealed::Channels { .. } => new_id("dk-"),
        Sealed::Reads { .. } => new_id("dc-"),
        Sealed::CallKey(_) => new_id(CALL_KEY),
        Sealed::Ask(_) => new_id("da-"),
        Sealed::Stands { .. } => new_id("ds-"),
        Sealed::Heard { .. } => new_id("dg-"),
        Sealed::Halt { .. } => new_id("dh-"),
    };
    let plain = serde_json::to_vec(s).expect("a direct message serializes");
    Frame {
        v: 1,
        kind: KIND.into(),
        to: Some(s.ends().1.to_string()),
        body: Some(key.seal(sender, KIND, room, &id, &plain)),
        ..Frame::default()
    }
}

/// What a `dm` frame from `from` (as the relay stamped it) says, if it is for `me`. `sender` is
/// whom this Mac expects it from: the host's app, or an invited person's.
pub fn open(
    key: &RoomKey,
    sender: Sender,
    room: &str,
    from: &str,
    me: &str,
    body: &str,
) -> Result<Sealed, String> {
    let (id, plain) = key
        .open(sender, KIND, room, body)
        .map_err(|e| e.to_string())?;
    let mut s: Sealed =
        serde_json::from_slice(&plain).map_err(|e| format!("not a direct message: {e}"))?;
    if let Sealed::Message(m) = &mut s {
        m.got = None;
    }
    let (f, t) = s.ends();
    if f != from || t != me {
        return Err("a direct message that isn't from its sender to this person".into());
    }
    match &s {
        Sealed::Message(m)
            if m.id != id
                || m.text.trim().is_empty()
                || m.text.chars().count() > MAX_TEXT
                || !m.picture_ok() =>
        {
            Err("a direct message that doesn't match its seal".into())
        }
        Sealed::Moved { room, secret, .. }
            if !crate::seal::valid_id(room) || !crate::seal::valid_id(secret) =>
        {
            Err("a move notice that doesn't name where the project moved".into())
        }
        Sealed::Channels { keys, .. }
            if keys.iter().any(|(channel, keys)| {
                !crate::seal::valid_id(channel)
                    || keys.is_empty()
                    || keys.iter().any(|k| RoomKey::decode(k).is_none())
            }) =>
        {
            Err("channel keys that aren't keys".into())
        }
        Sealed::CallKey(k) if !k.is_key() => Err("a call key that isn't a key".into()),
        Sealed::Ask(a)
            if !crate::seal::valid_id(&a.id)
                || a.text.trim().is_empty()
                || a.text.chars().count() > MAX_ASK =>
        {
            Err("a message for an agent that isn't one".into())
        }
        Sealed::Stands {
            state: AskState::Failed { error },
            ..
        } if error.chars().count() > MAX_WHY => Err("a reason longer than any app writes".into()),
        Sealed::Stands {
            state: AskState::Answered { text },
            ..
        } if text.len() > MAX_ANSWER => Err("an answer longer than any app sends".into()),
        _ => Ok(s),
    }
}

/// One line of a conversation's file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
enum Line {
    Message(Message),
    Receipt {
        delivered: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        picture: bool,
    },
    /// The picture of message `picture_of`, which this Mac first kept without it.
    Picture {
        picture_of: String,
        picture: String,
    },
}

/// A message as a conversation shows it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Shown {
    #[serde(flatten)]
    pub message: Message,
    /// For one this person sent: the other person's app has it.
    pub delivered: bool,
    /// For one this person sent with a picture: the other person's app has the words, and hasn't
    /// said it has the picture.
    pub picture_unconfirmed: bool,
    /// When it happened as this Mac counts it: what `mark_read` takes.
    pub when: u64,
}

/// One conversation in a project, for a list of them.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Conversation {
    pub with: String,
    pub last: Shown,
    /// Messages from the other person newer than what this person last read.
    pub unread: usize,
}

/// This Mac's copy of one project's direct messages, for the person signed in to it.
pub struct Store {
    dir: PathBuf,
}

/// The accounts this Mac's direct messages were sent or received as: who each note to self is by, its
/// deletes included, and in each project the one of a message's two people its file isn't named for.
/// Only the ids are taken from a line. Anything that can't be read fails it.
pub fn accounts(app_dir: &Path) -> io::Result<std::collections::BTreeSet<String>> {
    #[derive(Deserialize)]
    struct Between {
        from: Option<String>,
        to: Option<String>,
    }
    let list = |dir: &Path| match std::fs::read_dir(dir) {
        Ok(entries) => entries
            .map(|e| e.map(|e| e.path()))
            .collect::<io::Result<Vec<_>>>(),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e),
    };
    let mut found = std::collections::BTreeSet::new();
    for project in list(&app_dir.join("dm"))? {
        // A stray file, such as Finder's .DS_Store, holds no conversation.
        if !project.is_dir() {
            continue;
        }
        let to_self = project.file_name().is_some_and(|n| n == SELF);
        let deleted = list(&project.join("deleted"))?;
        for path in list(&project)?.into_iter().chain(deleted) {
            let name = path.file_name().and_then(|n| n.to_str());
            let Some(name) = name.and_then(|n| n.strip_suffix(".jsonl")) else {
                continue;
            };
            let changes = name == "changes";
            // A deleted copy is named for the person and when: `user_2abc.1700000000000`.
            let other = name.split('.').next().unwrap_or(name);
            if to_self && !changes {
                found.insert(other.to_string());
                continue;
            }
            // A project's own log of deletes names only the other person.
            if changes && !to_self {
                continue;
            }
            for line in std::fs::read_to_string(&path)?.lines() {
                if changes {
                    found.insert(serde_json::from_str::<Change>(line)?.with);
                    continue;
                }
                let Between { from, to } = serde_json::from_str(line)?;
                let mine = [from, to].into_iter().flatten().filter(|id| id != other);
                found.extend(mine.filter(|id| id.starts_with("user_")));
            }
        }
    }
    Ok(found)
}

fn file_name_ok(id: &str) -> bool {
    crate::seal::valid_id(id)
}

impl Store {
    /// `app_dir` is the app's data folder; `project` the project's id on this Mac.
    pub fn new(app_dir: &Path, project: &str) -> Store {
        Store {
            dir: app_dir.join("dm").join(project),
        }
    }

    /// The notes people signed in on this Mac write to themselves, a file each.
    pub fn to_self(app_dir: &Path) -> Store {
        Store::new(app_dir, SELF)
    }

    /// Keeps `text` as a note from `me` to themselves on this Mac. Nothing is sent.
    pub fn keep_note(&self, me: &str, text: &str, now: u64) -> Result<(), String> {
        let m = message(me, me, text, now)?;
        self.keep(me, &m, now)
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    fn file(&self, other: &str) -> io::Result<PathBuf> {
        if !file_name_ok(other) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "not a member id",
            ));
        }
        Ok(self.dir.join(format!("{other}.jsonl")))
    }

    fn append(&self, other: &str, line: &Line) -> io::Result<()> {
        std::fs::create_dir_all(&self.dir)?;
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.file(other)?)?;
        let mut text = serde_json::to_string(line).map_err(io::Error::other)?;
        text.push('\n');
        f.write_all(text.as_bytes())
    }

    fn lines(&self, other: &str) -> io::Result<Vec<Line>> {
        match std::fs::read_to_string(self.file(other)?) {
            // A line cut short by a crash is skipped, not the whole conversation.
            Ok(s) => Ok(s
                .lines()
                .filter_map(|l| serde_json::from_str(l).ok())
                .collect()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(e) => Err(e),
        }
    }

    /// Keeps `m`, unless it is already kept, stamping one from the other person with `now`.
    /// True when it is new.
    pub fn keep(&self, me: &str, m: &Message, now: u64) -> io::Result<bool> {
        let other = if m.from == me { &m.to } else { &m.from };
        let had = self
            .lines(other)?
            .iter()
            .any(|l| matches!(l, Line::Message(x) if x.id == m.id));
        if !had {
            let mut m = m.clone();
            m.got = (m.from != me).then_some(now);
            self.append(other, &Line::Message(m))?;
        }
        Ok(!had)
    }

    /// Keeps `m` from the other person as [`Store::keep`] does, and the receipt to send back,
    /// also for one already kept: the sender asks again when no receipt came, or when this Mac's
    /// Yoke was too old to keep the picture, which is then added to the message kept.
    pub fn take(&self, me: &str, m: &Message, now: u64) -> io::Result<Sealed> {
        self.keep(me, m, now)?;
        if let Some(picture) = &m.picture {
            let bare = self
                .conversation(me, &m.from)?
                .iter()
                .any(|s| s.message.id == m.id && s.message.picture.is_none());
            if bare {
                self.append(
                    &m.from,
                    &Line::Picture {
                        picture_of: m.id.clone(),
                        picture: picture.clone(),
                    },
                )?;
            }
        }
        Ok(Sealed::Receipt {
            of: m.id.clone(),
            from: me.into(),
            to: m.from.clone(),
            picture: m.picture.is_some(),
        })
    }

    /// This person's own message `id` to `other`, to send again.
    pub fn sent(&self, me: &str, other: &str, id: &str) -> io::Result<Option<Message>> {
        Ok(self.lines(other)?.into_iter().find_map(|l| match l {
            Line::Message(m) if m.id == id && m.from == me => Some(m),
            _ => None,
        }))
    }

    /// Whether this person has written to `other`: what lets a Viewer's first message in.
    /// A copy deleted from this Mac counts when it held a message this person wrote.
    pub fn wrote_to(&self, me: &str, other: &str) -> io::Result<bool> {
        Ok(self
            .lines(other)?
            .iter()
            .any(|l| matches!(l, Line::Message(m) if m.from == me))
            || self
                .changes()
                .iter()
                .any(|c| c.what == "delete" && c.with == other && c.wrote))
    }

    /// Notes that `other`'s app has this person's message `of`, and whether with its `picture`.
    pub fn delivered(&self, me: &str, other: &str, of: &str, picture: bool) -> io::Result<()> {
        let lines = self.lines(other)?;
        let mine = lines
            .iter()
            .any(|l| matches!(l, Line::Message(m) if m.id == of && m.from == me));
        let noted = lines
            .iter()
            .any(|l| matches!(l, Line::Receipt { delivered, picture: had } if delivered == of && (*had || !picture)));
        if mine && !noted {
            self.append(
                other,
                &Line::Receipt {
                    delivered: of.into(),
                    picture,
                },
            )?;
        }
        Ok(())
    }

    /// The conversation with `other`, oldest first.
    pub fn conversation(&self, me: &str, other: &str) -> io::Result<Vec<Shown>> {
        let lines = self.lines(other)?;
        // Message id → whether a receipt said its picture was kept.
        let mut delivered = std::collections::HashMap::<&str, bool>::new();
        let mut pictures = std::collections::HashMap::<&str, &String>::new();
        for l in &lines {
            match l {
                Line::Receipt {
                    delivered: of,
                    picture,
                } => *delivered.entry(of).or_default() |= picture,
                Line::Picture {
                    picture_of,
                    picture,
                } => {
                    pictures.insert(picture_of, picture);
                }
                Line::Message(_) => {}
            }
        }
        let mut out: Vec<Shown> = lines
            .iter()
            .filter_map(|l| match l {
                Line::Message(m) => {
                    let receipt = delivered.get(m.id.as_str()).filter(|_| m.from == me);
                    let mut message = m.clone();
                    if message.from != me && message.picture.is_none() {
                        message.picture = pictures.get(m.id.as_str()).map(|p| p.to_string());
                    }
                    Some(Shown {
                        delivered: receipt.is_some(),
                        picture_unconfirmed: m.picture.is_some() && receipt == Some(&false),
                        when: m.when(),
                        message,
                    })
                }
                _ => None,
            })
            .collect();
        out.sort_by_key(|s| s.message.when());
        Ok(out)
    }

    /// [`Self::conversation`] without the picture of each message in `have`: the asker has those,
    /// and a kept message never changes.
    pub fn conversation_beyond(
        &self,
        me: &str,
        other: &str,
        have: &[String],
    ) -> io::Result<Vec<Shown>> {
        let mut shown = self.conversation(me, other)?;
        for s in shown.iter_mut().filter(|s| have.contains(&s.message.id)) {
            s.message.picture = None;
        }
        Ok(shown)
    }

    /// Whether `other` has written to this person: what lets a Viewer answer.
    pub fn heard_from(&self, other: &str) -> io::Result<bool> {
        Ok(self
            .lines(other)?
            .iter()
            .any(|l| matches!(l, Line::Message(m) if m.from == other)))
    }

    fn read_marks(&self) -> std::collections::BTreeMap<String, u64> {
        std::fs::read_to_string(self.dir.join("read.json"))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    /// This person has read the conversation with `other` up to `at`: a message's `when`, by
    /// this Mac's clock, never the sender's `at`.
    pub fn mark_read(&self, other: &str, at: u64) -> io::Result<()> {
        self.file(other)?;
        let mut marks = self.read_marks();
        let mark = marks.entry(other.to_string()).or_default();
        if *mark >= at {
            return Ok(());
        }
        *mark = at;
        self.write_marks(&marks)
    }

    /// Every conversation in the project, newest first.
    pub fn conversations(&self, me: &str) -> io::Result<Vec<Conversation>> {
        let marks = self.read_marks();
        let entries = match std::fs::read_dir(&self.dir) {
            Ok(e) => e,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        let mut out = Vec::new();
        for e in entries {
            let name = e?.file_name();
            let Some(other) = name.to_str().and_then(|n| n.strip_suffix(".jsonl")) else {
                continue;
            };
            if !file_name_ok(other) {
                continue;
            }
            let shown = self.conversation(me, other)?;
            let read = marks.get(other).copied().unwrap_or(0);
            let unread = shown
                .iter()
                .filter(|s| s.message.from == other && s.message.when() > read)
                .count();
            if let Some(mut last) = shown.last().cloned() {
                // The list shows words alone and is read every few seconds.
                last.message.picture = None;
                out.push(Conversation {
                    with: other.into(),
                    last,
                    unread,
                });
            }
        }
        out.sort_by_key(|c| std::cmp::Reverse(c.last.message.when()));
        Ok(out)
    }
}

/// One line of `deleted/changes.jsonl`: a delete or its Undo.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Change {
    at: u64,
    /// `delete` or `undo`.
    what: String,
    with: String,
    /// For a delete: the read mark it took away, which Undo puts back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    read: Option<u64>,
    /// For an Undo: the `at` of the delete it undid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    undid: Option<u64>,
    /// For a delete: the copy held a message this person wrote.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    wrote: bool,
}

impl Store {
    fn deleted_dir(&self) -> PathBuf {
        self.dir.join("deleted")
    }

    fn kept(&self, other: &str, at: u64) -> PathBuf {
        self.deleted_dir().join(format!("{other}.{at}.jsonl"))
    }

    fn changes(&self) -> Vec<Change> {
        std::fs::read_to_string(self.deleted_dir().join("changes.jsonl"))
            .map(|s| {
                s.lines()
                    .filter_map(|l| serde_json::from_str(l).ok())
                    .collect()
            })
            .unwrap_or_default()
    }

    fn note(&self, c: &Change) -> io::Result<()> {
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.deleted_dir().join("changes.jsonl"))?;
        let mut text = serde_json::to_string(c).map_err(io::Error::other)?;
        text.push('\n');
        f.write_all(text.as_bytes())
    }

    fn write_marks(&self, marks: &std::collections::BTreeMap<String, u64>) -> io::Result<()> {
        std::fs::create_dir_all(&self.dir)?;
        let path = self.dir.join("read.json");
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec(marks).map_err(io::Error::other)?)?;
        std::fs::rename(tmp, path)
    }

    /// Deletes kept copies older than [`KEEP_DELETED_MS`] at `now`.
    fn prune(&self, now: u64) {
        let Ok(entries) = std::fs::read_dir(self.deleted_dir()) else {
            return;
        };
        for e in entries.flatten() {
            let name = e.file_name();
            let Some(at) = name
                .to_str()
                .and_then(|n| n.strip_suffix(".jsonl"))
                .and_then(|n| n.rsplit_once('.'))
                .and_then(|(_, at)| at.parse::<u64>().ok())
            else {
                continue;
            };
            if now.saturating_sub(at) >= KEEP_DELETED_MS {
                if let Err(e) = std::fs::remove_file(e.path()) {
                    eprintln!("yoke: couldn't delete an old direct-message copy: {e}");
                }
            }
        }
    }

    /// Deletes this Mac's copy of the conversation with `other` and its read mark, keeping both
    /// a day for [`Store::unforget`]. The other person's copy is on their Mac and stays. False
    /// when there was no conversation to delete.
    pub fn forget(&self, other: &str, now: u64) -> io::Result<bool> {
        let file = self.file(other)?;
        self.prune(now);
        if !file.exists() {
            return Ok(false);
        }
        let wrote = self
            .lines(other)?
            .iter()
            .any(|l| matches!(l, Line::Message(m) if m.from != other));
        std::fs::create_dir_all(self.deleted_dir())?;
        let mut marks = self.read_marks();
        let read = marks.remove(other);
        // Logged before the copy moves: a delete that stops between the two leaves a line whose
        // copy is still in place, which Undo answers with nothing to bring back.
        self.note(&Change {
            at: now,
            what: "delete".into(),
            with: other.into(),
            read,
            undid: None,
            wrote,
        })?;
        std::fs::rename(&file, self.kept(other, now))?;
        // A stale read mark only miscounts unread; the delete itself is done and logged.
        if read.is_some() {
            if let Err(e) = self.write_marks(&marks) {
                eprintln!("yoke: couldn't save direct-message read marks: {e}");
            }
        }
        Ok(true)
    }

    /// Writes the copy kept at `kept` back as the conversation with `other`, with anything that
    /// arrived since after it, each message once, with its picture if either copy has it.
    fn merge_back(&self, other: &str, kept: &Path) -> io::Result<()> {
        let mut lines: Vec<Line> = std::fs::read_to_string(kept)?
            .lines()
            .filter_map(|l| serde_json::from_str(l).ok())
            .collect();
        for mut l in self.lines(other)? {
            if let Line::Message(Message {
                id,
                picture: Some(picture),
                ..
            }) = &l
            {
                let bare = lines
                    .iter()
                    .any(|x| matches!(x, Line::Message(m) if m.id == *id && m.picture.is_none()));
                if bare {
                    l = Line::Picture {
                        picture_of: id.clone(),
                        picture: picture.clone(),
                    };
                }
            }
            let dup = lines.iter().any(|x| match (x, &l) {
                (Line::Message(a), Line::Message(b)) => a.id == b.id,
                (a, b) => a == b,
            });
            if !dup {
                lines.push(l);
            }
        }
        let mut text = String::new();
        for l in &lines {
            text.push_str(&serde_json::to_string(l).map_err(io::Error::other)?);
            text.push('\n');
        }
        let file = self.file(other)?;
        let tmp = file.with_extension("jsonl.tmp");
        std::fs::write(&tmp, text)?;
        std::fs::rename(&tmp, &file)
    }

    /// Adds everything `from` holds to this copy: its conversations, each message once, its read
    /// marks, and what was deleted there with its day to undo. `from` is left as it is, so one
    /// that failed can be tried again.
    pub fn take_in(&self, from: &Store) -> io::Result<()> {
        let entries = match std::fs::read_dir(&from.dir) {
            Ok(e) => e,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        std::fs::create_dir_all(&self.dir)?;
        for e in entries {
            let e = e?;
            let name = e.file_name();
            let other = name.to_str().and_then(|n| n.strip_suffix(".jsonl"));
            if let Some(other) = other.filter(|o| file_name_ok(o)) {
                self.merge_back(other, &e.path())?;
            }
        }
        let mut marks = self.read_marks();
        for (other, at) in from.read_marks() {
            let mark = marks.entry(other).or_default();
            *mark = (*mark).max(at);
        }
        self.write_marks(&marks)?;
        if from.deleted_dir().exists() {
            std::fs::create_dir_all(self.deleted_dir())?;
            let had = self.changes();
            for c in from.changes() {
                let (kept, to) = (from.kept(&c.with, c.at), self.kept(&c.with, c.at));
                if c.what == "delete" && kept.exists() && !to.exists() {
                    std::fs::copy(kept, to)?;
                }
                if !had.contains(&c) {
                    self.note(&c)?;
                }
            }
        }
        Ok(())
    }

    /// Deletes everything this Mac keeps here, once another copy has taken it in.
    pub fn discard(&self) -> io::Result<()> {
        match std::fs::remove_dir_all(&self.dir) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }

    /// Whether this Mac keeps any direct messages of the room.
    #[cfg(test)]
    pub fn exists(&self) -> bool {
        self.dir.exists()
    }

    /// Brings back the latest copy of the conversation with `other` deleted within the day at
    /// `now`, beside anything that arrived since, with its read mark. False when there is none.
    pub fn unforget(&self, other: &str, now: u64) -> io::Result<bool> {
        self.file(other)?;
        self.prune(now);
        let changes = self.changes();
        // By time, not place: deletes taken in from another copy come after this one's.
        let left = changes.iter().filter(|c| {
            c.what == "delete"
                && c.with == other
                && now.saturating_sub(c.at) < KEEP_DELETED_MS
                && self.kept(other, c.at).exists()
                && !changes
                    .iter()
                    .any(|u| u.undid == Some(c.at) && u.with == other)
        });
        let Some(del) = left.max_by_key(|c| c.at) else {
            return Ok(false);
        };
        let kept = self.kept(other, del.at);
        self.merge_back(other, &kept)?;
        if let Some(read) = del.read {
            let mut marks = self.read_marks();
            let mark = marks.entry(other.to_string()).or_default();
            *mark = (*mark).max(read);
            if let Err(e) = self.write_marks(&marks) {
                eprintln!("yoke: couldn't save direct-message read marks: {e}");
            }
        }
        self.note(&Change {
            at: now,
            what: "undo".into(),
            with: other.into(),
            read: None,
            undid: Some(del.at),
            wrote: false,
        })?;
        // The conversation is back and the Undo logged; a copy left behind goes at the next prune.
        if let Err(e) = std::fs::remove_file(&kept) {
            eprintln!("yoke: couldn't delete a restored direct-message copy: {e}");
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    #[test]
    fn taking_in_another_copy_keeps_each_message_once_with_its_read_marks_and_deletes() {
        let d = tmp();
        let (a, b) = (Store::new(d.path(), "a"), Store::new(d.path(), "b"));
        let said = |text: &str, at| compose("me", "bo", text, at).unwrap();
        let both = said("in both", 1);
        a.keep("me", &both, 1).unwrap();
        b.keep("me", &both, 1).unwrap();
        a.keep("me", &said("only there", 2), 2).unwrap();
        b.keep("me", &said("only here", 3), 3).unwrap();
        a.mark_read("bo", 9).unwrap();
        b.mark_read("bo", 4).unwrap();
        a.keep("me", &compose("me", "cy", "deleted there", 5).unwrap(), 5)
            .unwrap();
        a.forget("cy", 6).unwrap();
        b.take_in(&a).unwrap();
        let texts = |with: &str| -> Vec<String> {
            let c = b.conversation("me", with).unwrap();
            c.into_iter().map(|s| s.message.text).collect()
        };
        assert_eq!(texts("bo"), ["in both", "only there", "only here"]);
        assert_eq!(b.read_marks()["bo"], 9);
        assert!(texts("cy").is_empty(), "still deleted");
        assert!(b.wrote_to("me", "cy").unwrap());
        assert!(b.unforget("cy", 7).unwrap());
        assert_eq!(texts("cy"), ["deleted there"]);
        // Taking it in again changes nothing.
        b.take_in(&a).unwrap();
        assert_eq!(texts("bo").len(), 3);
    }

    #[test]
    fn undo_after_taking_in_another_copy_brings_back_the_latest_delete_first() {
        let d = tmp();
        let (a, b) = (Store::new(d.path(), "a"), Store::new(d.path(), "b"));
        for (store, text, at) in [(&a, "deleted first", 1), (&b, "deleted last", 3)] {
            let m = compose("me", "bo", text, at).unwrap();
            store.keep("me", &m, at).unwrap();
            store.forget("bo", at + 1).unwrap();
        }
        b.take_in(&a).unwrap();
        let texts = || -> Vec<String> {
            let c = b.conversation("me", "bo").unwrap();
            c.into_iter().map(|s| s.message.text).collect()
        };
        assert!(b.unforget("bo", 5).unwrap());
        assert_eq!(texts(), ["deleted last"]);
        assert!(b.unforget("bo", 6).unwrap());
        assert_eq!(texts().len(), 2);
    }

    #[test]
    fn channel_keys_open_only_when_each_is_a_key_for_a_channel() {
        let key = RoomKey::random();
        let one = |channel: &str, keys: Vec<String>| {
            let handed = Sealed::Channels {
                from: "host-me".into(),
                to: "bo".into(),
                keys: [(channel.to_string(), keys)].into(),
                shared: None,
            };
            let f = seal(&key, Sender::Host, "r1", &handed);
            open(
                &key,
                Sender::Host,
                "r1",
                "host-me",
                "bo",
                f.body.as_deref().unwrap(),
            )
        };
        let good = RoomKey::random().encode();
        assert!(one("c1", vec![good.clone()]).is_ok());
        assert!(
            one("../c1", vec![good.clone()]).is_err(),
            "not a channel id"
        );
        assert!(one("c1", vec![]).is_err(), "no key");
        assert!(one("c1", vec![good, "short".into()]).is_err(), "not a key");
    }

    #[test]
    fn a_call_key_opens_only_when_it_is_a_key() {
        let key = RoomKey::random();
        let one = |bytes: String| {
            let handed = Sealed::CallKey(crate::calls::Key {
                from: "ada".into(),
                to: "bo".into(),
                id: "c_1".into(),
                gen: 1,
                bytes,
            });
            let f = seal(&key, Sender::Guest, "r1", &handed);
            assert_eq!(f.to.as_deref(), Some("bo"));
            let body = f.body.unwrap();
            open(&key, Sender::Guest, "r1", "ada", "bo", &body).map(|got| got == handed)
        };
        assert_eq!(one(RoomKey::random().encode()), Ok(true));
        assert!(one("short".into()).is_err());
    }

    #[test]
    fn a_message_opens_only_for_its_recipient_from_its_sender() {
        let key = RoomKey::random();
        let m = compose("ada", "bo", "hi Bo", 1).unwrap();
        let f = seal(&key, Sender::Guest, "r1", &Sealed::Message(m.clone()));
        assert_eq!(f.kind, KIND);
        assert_eq!(f.to.as_deref(), Some("bo"));
        let body = f.body.unwrap();
        assert!(!body.contains("hi Bo"), "the relay sees only ciphertext");
        assert_eq!(
            open(&key, Sender::Guest, "r1", "ada", "bo", &body),
            Ok(Sealed::Message(m))
        );
        // Another member who somehow got it, a relay that relabels its sender, another room,
        // or the wrong sender role: none opens it.
        assert!(open(&key, Sender::Guest, "r1", "ada", "cy", &body).is_err());
        assert!(open(&key, Sender::Guest, "r1", "cy", "bo", &body).is_err());
        assert!(open(&key, Sender::Guest, "r2", "ada", "bo", &body).is_err());
        assert!(open(&key, Sender::Host, "r1", "ada", "bo", &body).is_err());
        assert!(open(&RoomKey::random(), Sender::Guest, "r1", "ada", "bo", &body).is_err());
    }

    #[test]
    fn undo_keeps_a_picture_that_was_sent_again_while_the_words_were_deleted() {
        let d = tmp();
        let (_, m) = sent_by_ada(d.path(), Some(PICTURE));
        let bo = Store::new(d.path(), "bo");
        let mut bare = m.clone();
        bare.picture = None;
        bo.keep("bo", &bare, 2).unwrap();
        assert!(bo.forget("ada", 3).unwrap());
        bo.take("bo", &m, 4).unwrap();
        assert!(bo.unforget("ada", 5).unwrap());
        let c = bo.conversation("bo", "ada").unwrap();
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].when, 2);
        assert_eq!(c[0].message.picture.as_deref(), Some(PICTURE));
    }

    const PICTURE: &str = "data:image/png;base64,AAAA";

    /// Ada's Mac with one message to Bo on it, with a picture or not.
    fn sent_by_ada(dir: &Path, picture: Option<&str>) -> (Store, Message) {
        let ada = Store::new(dir, "ada");
        let m = compose("ada", "bo", "look", 1)
            .unwrap()
            .with_picture(picture.map(Into::into))
            .unwrap();
        ada.keep("ada", &m, 1).unwrap();
        (ada, m)
    }

    /// (delivered, picture_unconfirmed) on Ada's Mac after `receipt`, sealed and opened on the way.
    fn after_receipt(ada: &Store, receipt: &Sealed) -> (bool, bool) {
        let key = RoomKey::random();
        let body = seal(&key, Sender::Guest, "r1", receipt).body.unwrap();
        let Ok(Sealed::Receipt { of, picture, .. }) =
            open(&key, Sender::Guest, "r1", "bo", "ada", &body)
        else {
            panic!("not a receipt")
        };
        ada.delivered("ada", "bo", &of, picture).unwrap();
        let c = ada.conversation("ada", "bo").unwrap();
        assert_eq!(c.len(), 1);
        (c[0].delivered, c[0].picture_unconfirmed)
    }

    /// What an app up to v0.1.48 answers, with or without the picture.
    fn old_receipt(of: &str) -> Sealed {
        serde_json::from_value(
            serde_json::json!({"kind": "receipt", "of": of, "from": "bo", "to": "ada"}),
        )
        .unwrap()
    }

    #[test]
    fn a_picture_the_other_app_kept_is_delivered() {
        let d = tmp();
        let (ada, m) = sent_by_ada(d.path(), Some(PICTURE));
        let bo = Store::new(d.path(), "bo");
        let receipt = bo.take("bo", &m, 2).unwrap();
        assert_eq!(after_receipt(&ada, &receipt), (true, false));
        assert_eq!(bo.take("bo", &m, 3).unwrap(), receipt, "sent again");
        let c = bo.conversation("bo", "ada").unwrap();
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].message.picture.as_deref(), Some(PICTURE));
        let file = std::fs::read_to_string(d.path().join("dm/bo/ada.jsonl")).unwrap();
        assert_eq!(file.lines().count(), 1, "the picture is kept once");
    }

    #[test]
    fn a_picture_v0_1_48_kept_is_unconfirmed_until_sent_again_to_an_updated_app() {
        let d = tmp();
        let (ada, m) = sent_by_ada(d.path(), Some(PICTURE));
        let bo = Store::new(d.path(), "bo");
        bo.keep("bo", &m, 2).unwrap();
        assert_eq!(after_receipt(&ada, &old_receipt(&m.id)), (true, true));
        let receipt = bo.take("bo", &m, 3).unwrap();
        assert_eq!(after_receipt(&ada, &receipt), (true, false));
        let file = std::fs::read_to_string(d.path().join("dm/bo/ada.jsonl")).unwrap();
        assert_eq!(file.lines().count(), 1, "the picture is kept once");
    }

    #[test]
    fn an_older_apps_receipt_for_words_alone_is_delivered() {
        let d = tmp();
        let (ada, m) = sent_by_ada(d.path(), None);
        assert_eq!(after_receipt(&ada, &old_receipt(&m.id)), (true, false));
    }

    #[test]
    fn a_picture_an_older_app_dropped_is_unconfirmed_until_sent_again_to_an_updated_one() {
        let d = tmp();
        let (ada, m) = sent_by_ada(d.path(), Some(PICTURE));
        // The older app kept the words alone.
        let bo = Store::new(d.path(), "bo");
        let mut bare = m.clone();
        bare.picture = None;
        bo.keep("bo", &bare, 2).unwrap();
        assert_eq!(after_receipt(&ada, &old_receipt(&m.id)), (true, true));
        // Updated, it adds the picture to the message it has.
        let again = ada.sent("ada", "bo", &m.id).unwrap().unwrap();
        let receipt = bo.take("bo", &again, 3).unwrap();
        let c = bo.conversation("bo", "ada").unwrap();
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].message.picture.as_deref(), Some(PICTURE));
        assert_eq!(c[0].when, 2, "it stays where it was");
        assert_eq!(after_receipt(&ada, &receipt), (true, false));
        // A late receipt from before the update takes nothing back.
        assert_eq!(after_receipt(&ada, &old_receipt(&m.id)), (true, false));
        // Deleted and brought back, it still has its picture.
        assert!(bo.forget("ada", 4).unwrap());
        assert!(bo.unforget("ada", 5).unwrap());
        let c = bo.conversation("bo", "ada").unwrap();
        assert_eq!(c[0].message.picture.as_deref(), Some(PICTURE));
    }

    #[test]
    fn compose_refuses_empty_long_and_self() {
        assert_eq!(compose("a", "b", "  ", 1), Err(EMPTY.into()));
        assert_eq!(
            compose("a", "b", &"x".repeat(MAX_TEXT + 1), 1),
            Err(TOO_LONG.into())
        );
        assert_eq!(compose("a", "a", "hi", 1), Err(NOT_MEMBER.into()));
        assert_eq!(compose("a", "b", " hi ", 1).unwrap().text, "hi");
    }

    #[test]
    fn both_ends_keep_a_conversation_and_receipts_mark_it_delivered() {
        let d = tmp();
        let ada = Store::new(d.path(), "p1");
        let m = compose("ada", "bo", "hi", 5).unwrap();
        assert!(ada.keep("ada", &m, 6).unwrap());
        assert!(
            !ada.keep("ada", &m, 6).unwrap(),
            "a replay isn't kept twice"
        );
        assert!(!ada.conversation("ada", "bo").unwrap()[0].delivered);
        ada.delivered("ada", "bo", &m.id, false).unwrap();
        ada.delivered("ada", "bo", &m.id, false).unwrap();
        // A receipt for a message this person didn't send changes nothing.
        ada.delivered("ada", "bo", "dm-other", false).unwrap();
        let c = ada.conversation("ada", "bo").unwrap();
        assert_eq!(c.len(), 1);
        assert!(c[0].delivered);
        let file = std::fs::read_to_string(d.path().join("dm/p1/bo.jsonl")).unwrap();
        assert_eq!(file.lines().count(), 2, "{file}");
    }

    #[test]
    fn a_note_to_yourself_stays_in_your_own_file_on_this_mac() {
        let d = tmp();
        let notes = Store::to_self(d.path());
        notes.keep_note("user_ada", "  buy milk ", 10).unwrap();
        notes.keep_note("user_bo", "bo's own", 11).unwrap();
        let texts = |who: &str| -> Vec<String> {
            let c = notes.conversation(who, who).unwrap();
            c.into_iter().map(|s| s.message.text).collect()
        };
        assert_eq!(texts("user_ada"), ["buy milk"]);
        assert_eq!(texts("user_bo"), ["bo's own"]);
        assert!(d.path().join("dm/self/user_ada.jsonl").is_file());
        assert_eq!(notes.keep_note("user_ada", " ", 12).unwrap_err(), EMPTY);
        assert_eq!(
            notes
                .keep_note("user_ada", &"x".repeat(MAX_TEXT + 1), 12)
                .unwrap_err(),
            TOO_LONG
        );
        assert!(notes.keep_note("../user_ada", "out", 12).is_err());
        // Deleting is this person's alone, and Undo brings the notes back beside a newer one.
        assert!(notes.forget("user_ada", 20).unwrap());
        assert!(texts("user_ada").is_empty());
        assert_eq!(texts("user_bo"), ["bo's own"]);
        notes.keep_note("user_ada", "after", 21).unwrap();
        assert!(notes.unforget("user_ada", 22).unwrap());
        assert_eq!(texts("user_ada"), ["buy milk", "after"]);
    }

    #[test]
    fn this_macs_clock_orders_and_counts_what_the_other_person_sent() {
        let d = tmp();
        let bo = Store::new(d.path(), "p1");
        // A sender whose clock is far ahead can't pin itself on top or hide what follows.
        let ahead = compose("ada", "bo", "from the future", u64::MAX / 2).unwrap();
        bo.keep("bo", &ahead, 10).unwrap();
        bo.mark_read("ada", 10).unwrap();
        bo.keep("bo", &compose("ada", "bo", "later", 1).unwrap(), 20)
            .unwrap();
        let c = bo.conversation("bo", "ada").unwrap();
        assert_eq!(
            c.iter()
                .map(|s| s.message.text.as_str())
                .collect::<Vec<_>>(),
            ["from the future", "later"]
        );
        assert_eq!(bo.conversations("bo").unwrap()[0].unread, 1);
        // What a sender sealed as `got` is never taken.
        let key = RoomKey::random();
        let mut forged = compose("ada", "bo", "hi", 1).unwrap();
        forged.got = Some(99);
        let f = seal(&key, Sender::Guest, "r1", &Sealed::Message(forged));
        match open(&key, Sender::Guest, "r1", "ada", "bo", &f.body.unwrap()) {
            Ok(Sealed::Message(m)) => assert_eq!(m.got, None),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn the_length_limit_counts_characters_and_an_empty_one_is_refused_on_arrival() {
        assert!(compose("a", "b", &"\u{1F600}".repeat(MAX_TEXT), 1).is_ok());
        let key = RoomKey::random();
        let mut empty = compose("a", "b", "x", 1).unwrap();
        empty.text = " ".into();
        let f = seal(&key, Sender::Guest, "r1", &Sealed::Message(empty));
        assert!(open(&key, Sender::Guest, "r1", "a", "b", &f.body.unwrap()).is_err());
    }

    #[test]
    fn a_picture_travels_with_its_words_and_stays_out_of_the_list() {
        let d = tmp();
        let key = RoomKey::random();
        let picture = format!("data:image/png;base64,{}", "A".repeat(MAX_PICTURE - 22));
        // Control characters take the most room in JSON.
        let words = format!("x{}x", "\u{1}".repeat(MAX_PICTURE_TEXT - 2));
        let m = compose("ada", "bo", &words, 1)
            .unwrap()
            .with_picture(Some(picture.clone()))
            .unwrap();
        let body = seal(&key, Sender::Guest, "r1", &Sealed::Message(m))
            .body
            .unwrap();
        assert!(
            body.len() <= 256 * 1024,
            "{} is over the relay's limit",
            body.len()
        );
        let Ok(Sealed::Message(got)) = open(&key, Sender::Guest, "r1", "ada", "bo", &body) else {
            panic!("the picture didn't open")
        };
        let bo = Store::new(d.path(), "p1");
        bo.keep("bo", &got, 10).unwrap();
        assert_eq!(
            bo.conversation("bo", "ada").unwrap()[0].message.picture,
            Some(picture)
        );
        assert_eq!(
            bo.conversations("bo").unwrap()[0].last.message.picture,
            None
        );
    }

    #[test]
    fn a_picture_the_window_has_isnt_read_to_it_again() {
        let d = tmp();
        let bo = Store::new(d.path(), "p1");
        let send = |n: u64| {
            let m = compose("ada", "bo", &format!("sketch {n}"), n)
                .unwrap()
                .with_picture(Some(format!("data:image/png;base64,AAA{n}")))
                .unwrap();
            bo.keep("bo", &m, n).unwrap();
            m.id
        };
        let have: Vec<String> = (0..30).map(send).collect();
        let pictures = |have: &[String]| -> Vec<String> {
            let shown = bo.conversation_beyond("bo", "ada", have).unwrap();
            assert!(shown.iter().all(|s| s.message.text.starts_with("sketch ")));
            shown
                .into_iter()
                .filter_map(|s| s.message.picture)
                .collect()
        };
        assert_eq!(pictures(&[]).len(), 30);
        assert_eq!(pictures(&have), Vec::<String>::new());
        send(30);
        assert_eq!(pictures(&have), ["data:image/png;base64,AAA30"]);
    }

    #[test]
    fn only_a_small_enough_png_or_jpeg_is_a_picture_when_sent_and_on_arrival() {
        let key = RoomKey::random();
        let hi = || compose("a", "b", "hi", 1).unwrap();
        for bad in [
            "https://example.com/a.png".to_string(),
            "data:image/svg+xml;base64,AAAA".into(),
            "data:image/png;base64,".into(),
            "data:image/png;base64,AA\" onerror=\"x".into(),
            format!("data:image/png;base64,{}", "A".repeat(MAX_PICTURE)),
        ] {
            assert_eq!(
                hi().with_picture(Some(bad.clone())),
                Err(BAD_PICTURE.into())
            );
            let mut forged = hi();
            forged.picture = Some(bad);
            let f = seal(&key, Sender::Guest, "r1", &Sealed::Message(forged));
            assert!(open(&key, Sender::Guest, "r1", "a", "b", &f.body.unwrap()).is_err());
        }
        let long = compose("a", "b", &"x".repeat(MAX_PICTURE_TEXT + 1), 1).unwrap();
        assert!(long
            .with_picture(Some("data:image/png;base64,AAAA".into()))
            .is_err());
    }

    #[test]
    fn conversations_count_unread_until_read() {
        let d = tmp();
        let bo = Store::new(d.path(), "p1");
        assert!(bo.conversations("bo").unwrap().is_empty());
        bo.keep("bo", &compose("ada", "bo", "one", 10).unwrap(), 10)
            .unwrap();
        bo.keep("bo", &compose("ada", "bo", "two", 20).unwrap(), 20)
            .unwrap();
        bo.keep("bo", &compose("bo", "cy", "mine", 30).unwrap(), 30)
            .unwrap();
        let c = bo.conversations("bo").unwrap();
        assert_eq!(
            c.iter()
                .map(|c| (c.with.as_str(), c.unread))
                .collect::<Vec<_>>(),
            [("cy", 0), ("ada", 2)]
        );
        assert!(bo.heard_from("ada").unwrap());
        assert!(!bo.heard_from("cy").unwrap());
        bo.mark_read("ada", 10).unwrap();
        assert_eq!(bo.conversations("bo").unwrap()[1].unread, 1);
        bo.mark_read("ada", 5).unwrap();
        assert_eq!(
            bo.conversations("bo").unwrap()[1].unread,
            1,
            "a mark never goes back"
        );
        assert!(bo.mark_read("../x", 5).is_err());
    }

    #[test]
    fn deleting_a_conversation_removes_only_this_macs_copy_until_undo() {
        let d = tmp();
        let (ada, bo) = (
            Store::new(&d.path().join("a"), "p1"),
            Store::new(&d.path().join("b"), "p1"),
        );
        let m = compose("ada", "bo", "hello", 10).unwrap();
        ada.keep("ada", &m, 10).unwrap();
        bo.keep("bo", &m, 11).unwrap();
        bo.mark_read("ada", 11).unwrap();
        assert!(bo.forget("ada", 100).unwrap());
        assert!(bo.conversations("bo").unwrap().is_empty());
        assert!(bo.conversation("bo", "ada").unwrap().is_empty());
        assert_eq!(
            ada.conversation("ada", "bo").unwrap().len(),
            1,
            "the other copy stays"
        );
        assert!(!bo.forget("ada", 101).unwrap(), "nothing left to delete");
        let log = std::fs::read_to_string(bo.dir.join("deleted/changes.jsonl")).unwrap();
        assert!(log.contains(r#""what":"delete","with":"ada""#), "{log}");

        // Something that arrives after the delete starts a new copy, and Undo keeps both.
        let later = compose("ada", "bo", "again", 200).unwrap();
        bo.keep("bo", &later, 200).unwrap();
        assert!(bo.unforget("ada", 300).unwrap());
        let back = bo.conversation("bo", "ada").unwrap();
        assert_eq!(
            back.iter()
                .map(|s| s.message.text.as_str())
                .collect::<Vec<_>>(),
            ["hello", "again"]
        );
        assert_eq!(
            bo.conversations("bo").unwrap()[0].unread,
            1,
            "its read mark came back"
        );
        assert!(!bo.unforget("ada", 301).unwrap(), "undone once");
        assert!(
            std::fs::read_to_string(bo.dir.join("deleted/changes.jsonl"))
                .unwrap()
                .contains(r#""what":"undo""#)
        );
    }

    #[test]
    fn a_deleted_conversation_still_counts_as_one_this_person_wrote_in() {
        let d = tmp();
        let host = Store::new(d.path(), "p1");
        host.keep("host", &compose("host", "vi", "welcome", 10).unwrap(), 10)
            .unwrap();
        assert!(host.forget("vi", 20).unwrap());
        // What lets a Viewer's answer in: the host wrote first, then deleted their copy.
        assert!(host.wrote_to("host", "vi").unwrap());
        assert!(!host.wrote_to("host", "cy").unwrap());
        // A copy that held only their messages doesn't count, as when they wrote first and were
        // made a Viewer later.
        host.keep("host", &compose("cy", "host", "hello", 30).unwrap(), 30)
            .unwrap();
        assert!(host.forget("cy", 40).unwrap());
        assert!(!host.wrote_to("host", "cy").unwrap());
    }

    #[test]
    fn undo_skips_a_logged_delete_whose_copy_never_moved() {
        let d = tmp();
        let bo = Store::new(d.path(), "p1");
        bo.keep("bo", &compose("ada", "bo", "first", 10).unwrap(), 10)
            .unwrap();
        assert!(bo.forget("ada", 100).unwrap());
        bo.keep("bo", &compose("ada", "bo", "second", 110).unwrap(), 110)
            .unwrap();
        // A second delete logged, then stopped before its copy moved.
        std::fs::create_dir_all(bo.deleted_dir()).unwrap();
        bo.note(&Change {
            at: 120,
            what: "delete".into(),
            with: "ada".into(),
            read: None,
            undid: None,
            wrote: false,
        })
        .unwrap();
        assert!(bo.unforget("ada", 130).unwrap());
        let texts: Vec<String> = bo
            .conversation("bo", "ada")
            .unwrap()
            .into_iter()
            .map(|s| s.message.text)
            .collect();
        assert_eq!(texts, ["first", "second"]);
    }

    #[test]
    fn a_deleted_conversation_is_gone_after_a_day() {
        let d = tmp();
        let bo = Store::new(d.path(), "p1");
        bo.keep("bo", &compose("ada", "bo", "hello", 10).unwrap(), 10)
            .unwrap();
        bo.keep("bo", &compose("cy", "bo", "hi", 10).unwrap(), 10)
            .unwrap();
        assert!(bo.forget("ada", 100).unwrap());
        assert!(!bo.unforget("ada", 100 + KEEP_DELETED_MS).unwrap());
        // The next delete clears what is past its day.
        assert!(bo.forget("cy", 100 + KEEP_DELETED_MS).unwrap());
        assert!(!bo.kept("ada", 100).exists());
        assert!(bo.kept("cy", 100 + KEEP_DELETED_MS).exists());
        assert!(bo.forget("../x", 5).is_err());
    }
}
