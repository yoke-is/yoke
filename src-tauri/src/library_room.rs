//! A project's Library on the room wire, for its guests. A guest asks the host's app for the
//! list, an item's content, or to add an item; the host's app checks the asker's role in its
//! own member record and answers. Each message is a JSON header line, then the item's bytes
//! if it carries any, base64'd and cut into parts that each fit one relay frame. The parts are
//! sealed with the room key as `presence` frames under ids `lib-<request>-<part>`: the relay
//! passes a guest's parts only to the host. It delivers each host reply only to its admitted
//! requester as transient presence. A guest also checks the sealed recipient before using it.
//! An admitted Owner reads the project's Memory finds the same way: the host's app answers
//! with what its own Memory has found, to that Owner only. So do the agents' latest pictures. A
//! Viewer joins and leaves public channels this way too, as the relay carries no message of theirs
//! to the host.

use crate::room::Frame;
use crate::seal::{RoomKey, Sender};
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::time::{Duration, Instant};

/// The relay frame type the parts travel as.
pub const KIND: &str = "presence";
/// The host submits a separate type so an old relay cannot broadcast a reply without its target.
pub const REPLY_KIND: &str = "library-reply";
/// Every Library part's id starts with this. The relay uses it to route guest parts to the host.
pub const PREFIX: &str = "lib-";
/// Base64 characters in one part: with its JSON around it, well under a frame's plaintext.
pub const PART_CHARS: usize = 160_000;
/// The longest header: a list of many items.
const HEADER_MAX: usize = 4 * 1024 * 1024;
/// The largest message, decoded: an item at the Library's own cap and its header.
const MESSAGE_MAX: usize = crate::library::MAX_BYTES + HEADER_MAX;
/// Parts in the largest message.
pub const PARTS_MAX: u32 = (MESSAGE_MAX.div_ceil(3) * 4).div_ceil(PART_CHARS) as u32;
/// The longest request id.
const REQ_MAX: usize = 40;
/// A message missing parts for this long is dropped: a part was lost on the way.
pub const STALE: Duration = Duration::from_secs(120);

/// What a guest asks of the host's Library.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Ask {
    List {},
    Get {
        item: String,
    },
    /// Add an item; a file's, recording's or text's bytes follow the header.
    Add {
        kind: crate::library::Kind,
        #[serde(default)]
        title: String,
        #[serde(default)]
        mime: String,
        #[serde(default)]
        url: Option<String>,
        /// The task or epic it is added on. Left out when there is none: a host from before it
        /// refuses the field, and still takes an add without one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        card: Option<String>,
        /// The item it follows up. Left out when unused: an older host refuses a field it
        /// doesn't know.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        follows: Option<String>,
    },
    /// Rename an item, set its labels, and with `words` replace a text item's words with the bytes that follow.
    Edit {
        item: String,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        words: bool,
        /// Left out when unused: an older host refuses a field it doesn't know.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        labels: Option<Vec<String>>,
        #[serde(default)]
        expected: crate::library::EditVersion,
    },
    /// Take an item out, kept a day for Undo.
    Remove {
        item: String,
    },
    /// Restore a removal or the fields that an edit changed.
    Restore {
        item: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        edit: Option<crate::library::UndoEdit>,
    },
    /// What the host's Memory has found in the project's chat: an admitted Owner's only.
    Memory {},
    /// The project's GitHub merge queue: anyone's who is let in.
    Queue {},
    /// Move a queued pull request to the front, or take that back while it still waits: an
    /// admitted Owner's only.
    QueueJump {
        number: u64,
    },
    QueueUndo {
        number: u64,
    },
    /// Put the asker in public channel `channel`, or take them out. A Viewer's window asks this
    /// way; anyone else's sends `OwnerAsk::JoinChannel` or `LeaveChannel`, as older hosts know those.
    Channel {
        channel: String,
        join: bool,
    },
    /// The agents' latest pictures: an admitted Owner's only. `have` is the stamp of each one the
    /// asker's window holds, by agent.
    Pictures {
        #[serde(default)]
        have: BTreeMap<String, String>,
    },
    /// The asker has the project in front of them now. It says nothing else: not where in it.
    CheckIn {},
    /// How long ago each person checked in: an admitted Owner's only.
    CheckIns {},
}

impl Ask {
    /// The item it changes or takes out, which only an Owner may, or a Team lead for what no
    /// Owner added.
    pub fn changes(&self) -> Option<&str> {
        match self {
            Ask::Edit { item, .. } | Ask::Remove { item } | Ask::Restore { item, .. } => Some(item),
            _ => None,
        }
    }
}

/// Why a guest who isn't an Owner or Team lead can't change or remove an item.
pub const OWNERS_EDIT: &str = "Only Admins and Team leads can change or remove Library items";
/// Why a Team lead can't change or remove an item an Owner or the host added.
pub const LEAD_EDIT: &str = "A Team lead can't change or remove what an Admin or the owner added";
/// Why a guest who isn't an admitted Owner can't open the project's Memory.
pub const OWNERS_MEMORY: &str = "Only an Admin the owner let in can open the project's Memory";
/// Why a guest who isn't an admitted Owner can't see the agents' latest pictures.
pub const OWNERS_PICTURES: &str = "Only an Admin the owner let in can see the agents' pictures";
/// Why a guest who isn't an admitted Owner can't see who checked in.
pub const OWNERS_CHECK_INS: &str = "Only an Admin the owner let in can see who checked in";
/// Why the host's app can't answer with them yet.
pub const PICTURES_UNREADY: &str =
    "The owner's Yoke can't read the agents' pictures right now. Trying again.";

/// The host's answer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Reply {
    Items {
        items: Vec<crate::library::Item>,
    },
    /// An item's content: its bytes follow the header.
    Content {
        mime: String,
    },
    Added {
        item: crate::library::Item,
    },
    /// The item as it now is, after an edit, a removal or an Undo.
    Changed {
        item: crate::library::Item,
    },
    Refused {
        error: String,
    },
    /// The host's Memory finds, as [`memory_for_guest`] gives them.
    Memory {
        moments: Vec<crate::sparkle::Moment>,
    },
    /// The merge queue, as `merge_queue::View::for_members` gives it.
    Queue {
        view: crate::merge_queue::View,
    },
    /// Whether the asker is in public channel `channel` now.
    Channel {
        channel: String,
        joined: bool,
    },
    /// The agents' latest pictures follow as JSON: [`crate::progress_pictures::Picture`]s, which
    /// can take more than a header may.
    Pictures {},
    CheckedIn {},
    CheckIns {
        ages: crate::room::CheckInAges,
    },
}

impl Reply {
    /// The reply as a guest receives it: without whether an item is still the host's own or its
    /// title was typed ([`crate::library::Item::host_added`], `titled`), which only the host's
    /// agents use, who in the room added it (`room_adder`), which only the host's checks use, or
    /// whether it is a draft and which file on the host's Mac it copies (`draft`, `copied_from`).
    pub fn for_guests(mut self) -> Self {
        let hide = |item: &mut crate::library::Item| {
            (item.host_added, item.titled, item.room_adder) = (false, false, None);
            (item.draft, item.copied_from) = (false, None);
        };
        match &mut self {
            Reply::Items { items } => {
                items.iter_mut().for_each(hide);
            }
            Reply::Added { item } | Reply::Changed { item } => {
                hide(item);
            }
            Reply::Memory { moments } => {
                for moment in moments {
                    moment.library_item = None;
                }
            }
            _ => {}
        }
        self
    }
}

/// One part of a Library message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Part {
    pub req: String,
    /// Who should receive the answer. Older guests omit it from their asks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipient: Option<String>,
    /// Older hosts reject this field before acting on an ask that needs a private reply.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    private_reply: Option<bool>,
    pub part: u32,
    pub parts: u32,
    pub data: String,
}

impl Part {
    fn check(&self) -> Result<(), String> {
        if self.req.len() > REQ_MAX || !crate::seal::valid_id(&self.req) {
            return Err("bad Library request id".into());
        }
        if self.parts == 0 || self.parts > PARTS_MAX || self.part >= self.parts {
            return Err("a Library message over the size limit".into());
        }
        if self.data.len() > PART_CHARS
            || !self.data.len().is_multiple_of(4)
            || !self
                .data
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
        {
            return Err("a Library part isn't base64 of the allowed size".into());
        }
        Ok(())
    }

    fn seal_id(&self) -> String {
        format!("{PREFIX}{}-{}", self.req, self.part)
    }
}

/// What a guest's window says when the host answers with the wrong kind of reply.
pub const OTHER_REPLY: &str = "The owner's Yoke answered with something else; try again.";

/// The ask and bytes for adding `new`, from what the window sends.
pub fn add_ask(new: crate::library::NewItem) -> Result<(Ask, Vec<u8>), String> {
    use crate::library::Kind;
    let kind = new.kind.ok_or("Say what kind of item this is.")?;
    let payload = match kind {
        Kind::Url => Vec::new(),
        Kind::Text => new.text.unwrap_or_default().into_bytes(),
        Kind::File | Kind::Audio => {
            let data = new.data.unwrap_or_default();
            if data.len() > crate::library::MAX_BYTES / 3 * 4 + 4 {
                return Err("That file is too big for the Library (25 MB at most).".into());
            }
            base64::engine::general_purpose::STANDARD
                .decode(data.trim())
                .map_err(|_| "That file couldn't be read.".to_string())?
        }
    };
    let ask = Ask::Add {
        kind,
        title: new.title,
        mime: new.mime,
        url: new.url,
        card: new.card,
        follows: new.follows,
    };
    Ok((ask, payload))
}

/// What an Owner's window says when the host's app couldn't answer with the agents' pictures: the
/// words the Library uses for the same trouble would name the wrong thing.
pub fn pictures_refusal(error: String) -> String {
    if unread_ask(&error) || error == crate::guest::LIBRARY_HOST_UPDATE {
        PICTURES_HOST_UPDATE.into()
    } else if error == crate::guest::LIBRARY_OFFLINE {
        PICTURES_OFFLINE.into()
    } else {
        error
    }
}

/// What an Owner's window says when the host's Yoke predates sharing the agents' pictures.
pub const PICTURES_HOST_UPDATE: &str =
    "The owner's Yoke needs an update before it can share the agents' pictures.";
const PICTURES_OFFLINE: &str =
    "The owner's Yoke has to be open and online to share the agents' pictures.";

/// Adds `new` to the host's Library through `send`, which gives the host's answer. An older host
/// can't read an add on a card, or a follow-up, at all, which its parser's own words would only
/// confuse.
pub fn add(
    new: crate::library::NewItem,
    send: impl FnOnce(&Ask, &[u8]) -> Result<(Reply, Vec<u8>), String>,
) -> Result<crate::library::Item, String> {
    let (on_card, follows) = (new.card.is_some(), new.follows.is_some());
    let (ask, payload) = add_ask(new)?;
    match send(&ask, &payload) {
        Ok((Reply::Added { item }, _)) => Ok(item),
        Ok(_) => Err(OTHER_REPLY.into()),
        Err(e) if on_card && unread_ask(&e) => Err(CARD_HOST_UPDATE.into()),
        Err(e) if follows => Err(follows_refusal(e)),
        Err(e) => Err(e),
    }
}

/// What the window says when the host's Yoke predates adding on a card over the room.
pub const CARD_HOST_UPDATE: &str = "The owner's Yoke needs an update before you can add files on a card. You can still add them in the Library.";

/// The finds the host's Memory keeps for `project` in `dir` (its signed-in person's Memory
/// folder), as an admitted Owner sees them: none the host dismissed, and without which Library
/// item a find came from, which stays on the host's Mac. One that came even in part from a
/// message in `hidden` is left out, and so is one whose readers aren't known when the project
/// `had_private` channels. Reading sends nothing to Sparkle.
pub fn memory_for_guest(
    dir: &std::path::Path,
    project: &str,
    hidden: &std::collections::BTreeSet<String>,
    had_private: bool,
) -> Vec<crate::sparkle::Moment> {
    // A cache that is missing or can't be read gives no finds, as it does for the host.
    let (moments, feedback) = match crate::sparkle::cached(dir, project) {
        crate::sparkle::MemoryState::Ready {
            moments, feedback, ..
        } => (moments, feedback),
        _ => (Vec::new(), Vec::new()),
    };
    moments
        .into_iter()
        .filter(|m| !feedback.iter().any(|f| f.moment == m.id))
        .filter(|m| !hidden.iter().any(|h| m.is_from(h)))
        .filter(|m| !had_private || m.has_known_readers())
        .map(|mut m| {
            m.library_item = None;
            m
        })
        .collect()
}

/// What an Owner's window says when the host's app couldn't answer a Memory ask: an older host
/// can't read the ask at all, which its parser's own words would only confuse.
pub fn memory_refusal(error: String) -> String {
    // Hosts from before Memory was shared answer with this same literal.
    if unread_ask(&error) {
        return MEMORY_HOST_UPDATE.into();
    }
    error
}

/// Whether the host's app answered `error` because it can't read the ask: it predates it.
pub fn unread_ask(error: &str) -> bool {
    error
        .get(..NOT_AN_ASK.len())
        .is_some_and(|start| start.eq_ignore_ascii_case(NOT_AN_ASK))
}

/// How the host's app starts its answer to a header it can't read as an [`Ask`].
pub const NOT_AN_ASK: &str = "not a Library ask";

/// What an Owner's window says when the host's Yoke predates sharing Memory.
pub const MEMORY_HOST_UPDATE: &str =
    "The owner's Yoke needs an update before it can share the project's Memory.";

/// What an Owner's or Team lead's window says when the host's Yoke predates labels.
pub const LABELS_HOST_UPDATE: &str =
    "The owner's Yoke needs an update before an item's labels can change.";

/// What an invited person's window says when the host's Yoke predates follow-ups.
pub const FOLLOWS_HOST_UPDATE: &str =
    "The owner's Yoke needs an update before a note can link to an earlier one. Add it without the link, or ask them to update.";

/// The host's refusal of a follow-up, in words that say what to do.
pub fn follows_refusal(error: String) -> String {
    if unread_ask(&error) {
        return FOLLOWS_HOST_UPDATE.into();
    }
    error
}

/// The host's refusal of an edit that sets labels, in words that say what to do.
pub fn labels_refusal(error: String) -> String {
    if unread_ask(&error) {
        return LABELS_HOST_UPDATE.into();
    }
    error
}

/// A fresh request id.
pub fn new_req() -> String {
    crate::store::new_id()
}

/// Builds a legacy frame for testing, without a recipient.
#[cfg(test)]
pub fn seal(
    key: &RoomKey,
    sender: Sender,
    room: &str,
    req: &str,
    header: &impl Serialize,
    payload: &[u8],
) -> Result<Vec<Frame>, String> {
    seal_parts(key, sender, room, req, header, payload, None)
}

/// Carries the expected recipient of the answer. Older hosts refuse the extra field before
/// applying an ask that they couldn't confirm with an addressed reply.
pub fn seal_ask(
    key: &RoomKey,
    room: &str,
    req: &str,
    member: &str,
    ask: &Ask,
    payload: &[u8],
) -> Result<Vec<Frame>, String> {
    seal_parts(key, Sender::Guest, room, req, ask, payload, Some(member))
}

/// Uses one authenticated member for both private delivery and the sealed recipient.
pub fn seal_reply(
    key: &RoomKey,
    room: &str,
    req: &str,
    member: &str,
    addressed: bool,
    reply: &Reply,
    payload: &[u8],
) -> Result<Vec<Frame>, String> {
    let mut frames = seal_parts(
        key,
        Sender::Host,
        room,
        req,
        reply,
        payload,
        addressed.then_some(member),
    )?;
    for frame in &mut frames {
        frame.kind = REPLY_KIND.into();
        frame.to = Some(member.into());
    }
    Ok(frames)
}

fn seal_parts(
    key: &RoomKey,
    sender: Sender,
    room: &str,
    req: &str,
    header: &impl Serialize,
    payload: &[u8],
    recipient: Option<&str>,
) -> Result<Vec<Frame>, String> {
    let mut message = serde_json::to_vec(header).expect("serializable");
    if message.len() > HEADER_MAX {
        return Err("That list is too long to send.".into());
    }
    message.push(b'\n');
    message.extend_from_slice(payload);
    if message.len() > MESSAGE_MAX {
        return Err("That item is too big for the Library (25 MB at most).".into());
    }
    let data = base64::engine::general_purpose::STANDARD.encode(&message);
    let chunks: Vec<&str> = data
        .as_bytes()
        .chunks(PART_CHARS)
        .map(|c| std::str::from_utf8(c).expect("base64 is ascii"))
        .collect();
    let parts = chunks.len() as u32;
    chunks
        .into_iter()
        .enumerate()
        .map(|(i, d)| {
            let p = Part {
                req: req.into(),
                recipient: recipient.map(str::to_owned),
                private_reply: (matches!(sender, Sender::Guest) && recipient.is_some())
                    .then_some(true),
                part: i as u32,
                parts,
                data: d.into(),
            };
            p.check()?;
            let body = key.seal(
                sender,
                KIND,
                room,
                &p.seal_id(),
                &serde_json::to_vec(&p).expect("serializable"),
            );
            Ok(Frame {
                v: 1,
                kind: KIND.into(),
                body: Some(body),
                ..Frame::default()
            })
        })
        .collect()
}

/// Whether a `presence` body is a Library part, read without opening it.
pub fn is_library(body: &str) -> bool {
    body.starts_with(PREFIX)
}

/// Reads the request id from a Library part's wire id without opening it, so it is unverified.
pub fn request_id(body: &str) -> Option<&str> {
    let (id, _) = body.split_once('.')?;
    let (req, _) = id.strip_prefix(PREFIX)?.rsplit_once('-')?;
    Some(req)
}

/// Opens a sealed Library part from `sender`.
pub fn open(key: &RoomKey, sender: Sender, room: &str, body: &str) -> Result<Part, String> {
    let (id, plain) = key
        .open(sender, KIND, room, body)
        .map_err(|e| e.to_string())?;
    let p: Part = serde_json::from_slice(&plain).map_err(|e| e.to_string())?;
    p.check()?;
    if id != p.seal_id() {
        return Err("a Library part sealed under another id".into());
    }
    Ok(p)
}

/// A whole message: its header and the bytes after it.
pub type Message = (Vec<u8>, Vec<u8>);

struct Partial {
    got: Vec<Option<String>>,
    left: u32,
    at: Instant,
}

/// Messages one sender may have coming in at once: an upload and a paste, say.
const PER_SENDER: usize = 2;

/// Puts each sender's parts back together, a few messages at a time per sender: a part of
/// one more drops that sender's oldest, so no sender holds more than a few messages' worth.
#[derive(Default)]
pub struct Assembler {
    by: HashMap<(String, String), Partial>,
}

impl Assembler {
    /// Takes `p` from `who`; the whole message once its last part is in.
    pub fn take(&mut self, who: &str, p: Part, now: Instant) -> Option<Result<Message, String>> {
        self.by.retain(|_, m| now.duration_since(m.at) < STALE);
        // Whole in one part: nothing to keep, so nothing of the sender's is dropped for it.
        if p.parts == 1 {
            return Some(decode(&p.data));
        }
        let key = (who.to_string(), p.req.clone());
        if !self.by.contains_key(&key) {
            let mine: Vec<_> = self
                .by
                .iter()
                .filter(|((w, _), _)| w == who)
                .map(|(k, m)| (k.clone(), m.at))
                .collect();
            if mine.len() >= PER_SENDER {
                if let Some((oldest, _)) = mine.into_iter().min_by_key(|(_, at)| *at) {
                    self.by.remove(&oldest);
                }
            }
        }
        let m = self.by.entry(key.clone()).or_insert_with(|| Partial {
            got: vec![None; p.parts as usize],
            left: p.parts,
            at: now,
        });
        if m.got.len() != p.parts as usize {
            *m = Partial {
                got: vec![None; p.parts as usize],
                left: p.parts,
                at: now,
            };
        }
        m.at = now;
        let slot = &mut m.got[p.part as usize];
        if slot.is_none() {
            m.left -= 1;
        }
        *slot = Some(p.data);
        if m.left > 0 {
            return None;
        }
        let m = self.by.remove(&key).expect("just filled");
        let data: String = m.got.into_iter().map(Option::unwrap_or_default).collect();
        Some(decode(&data))
    }

    /// Forgets `who`'s unfinished messages.
    pub fn forget(&mut self, who: &str) {
        self.by.retain(|(w, _), _| w != who);
    }
}

/// How much of the host's Library a guest may move at once: four items at the cap, then
/// about 2 MB a second. An open costs the item's size, an add its bytes, a list a little.
pub struct Budget {
    left: f64,
    at: Instant,
}

const BURST_BYTES: f64 = 4.0 * crate::library::MAX_BYTES as f64;
const REFILL_BYTES_PER_SEC: f64 = 2.0 * 1024.0 * 1024.0;
/// What a list costs.
pub const LIST_COST: u64 = 64 * 1024;
/// What joining or leaving a channel costs, from a budget of its own: twenty at once, then one
/// about every 2.5 seconds, as each asks the relay who is in the project and adds to two logs.
pub const CHANNEL_COST: u64 = 4 * crate::library::MAX_BYTES as u64 / 20;
/// Why a join or a leave is turned down while that budget refills.
pub const TOO_MANY_JOINS: &str =
    "That's a lot of joining and leaving at once; try again in a little while";
/// Why a guest's ask is turned down while their budget refills.
pub const TOO_MUCH: &str = "That's a lot from the Library at once; try again in a little while";

impl Default for Budget {
    fn default() -> Budget {
        Budget {
            left: BURST_BYTES,
            at: Instant::now(),
        }
    }
}

impl Budget {
    /// Takes `cost` bytes if there are that many left now. Every ask costs at least a list,
    /// and at most a whole burst, so any ask can go once the budget is full again.
    pub fn spend(&mut self, now: Instant, cost: u64) -> bool {
        let cost = (cost.max(LIST_COST) as f64).min(BURST_BYTES);
        let gained = now.saturating_duration_since(self.at).as_secs_f64() * REFILL_BYTES_PER_SEC;
        self.left = (self.left + gained).min(BURST_BYTES);
        self.at = now;
        if self.left < cost {
            return false;
        }
        self.left -= cost;
        true
    }
}

/// The most a project's Library may hold for a guest to add more: past it only the host adds.
pub const GUEST_ADD_MAX_BYTES: u64 = 1024 * 1024 * 1024;
pub const GUEST_ADD_MAX_ITEMS: usize = 5_000;

/// Whether a guest may add an item of `size` bytes to a Library holding `items` and `kept` bytes
/// more for Undo (removed items' files and replaced words, which stay on disk for a day).
pub fn room_for_guest_add(
    items: &[crate::library::Item],
    kept: u64,
    size: usize,
) -> Result<(), String> {
    if items.len() >= GUEST_ADD_MAX_ITEMS {
        return Err(FULL_FOR_GUESTS.into());
    }
    room_for_guest_bytes(items, kept, size as u64)
}

/// Whether a guest may grow a Library holding `items` and `kept` bytes for Undo by `growth` bytes.
pub fn room_for_guest_bytes(
    items: &[crate::library::Item],
    kept: u64,
    growth: u64,
) -> Result<(), String> {
    let held: u64 = items.iter().map(|i| i.size).sum::<u64>() + kept;
    if growth > 0 && held + growth > GUEST_ADD_MAX_BYTES {
        return Err(FULL_FOR_GUESTS.into());
    }
    Ok(())
}

const FULL_FOR_GUESTS: &str =
    "The Library is full for invited people (1 GB or 5,000 items); ask the owner to make room.";

fn decode(data: &str) -> Result<Message, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|_| "a Library message that isn't base64".to_string())?;
    let at = bytes
        .iter()
        .position(|&b| b == b'\n')
        .ok_or("a Library message with no header")?;
    Ok((bytes[..at].to_vec(), bytes[at + 1..].to_vec()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_guests_add_carries_its_card_and_one_without_a_card_names_none() {
        let header = |card: Option<&str>| {
            let new = crate::library::NewItem {
                kind: Some(crate::library::Kind::Text),
                text: Some("words".into()),
                card: card.map(str::to_owned),
                ..Default::default()
            };
            serde_json::to_value(add_ask(new).unwrap().0).unwrap()
        };
        assert_eq!(header(Some("yoke-t1"))["card"], "yoke-t1");
        // A host from before cards refuses a field it doesn't know, even an empty one.
        assert!(header(None).get("card").is_none());
    }

    #[test]
    fn an_older_hosts_refusal_names_the_card_or_follow_up_it_cant_read() {
        let refused = |card: Option<&str>, error: &str| {
            let new = crate::library::NewItem {
                kind: Some(crate::library::Kind::Text),
                text: Some("words".into()),
                card: card.map(str::to_owned),
                ..Default::default()
            };
            add(new, |_, _| Err(error.into())).unwrap_err()
        };
        // As a guest's app hands on the host's words: with a capital and a full stop.
        let unread = "Not a Library ask: unknown field `card`.";
        assert_eq!(refused(Some("yoke-t1"), unread), CARD_HOST_UPDATE);
        assert_eq!(refused(None, unread), unread);
        assert_eq!(refused(Some("yoke-t1"), TOO_MUCH), TOO_MUCH);
        let follow_up = crate::library::NewItem {
            kind: Some(crate::library::Kind::Text),
            follows: Some("i1".into()),
            ..Default::default()
        };
        let unread = "Not a Library ask: unknown field `follows`.";
        let said = add(follow_up, |_, _| Err(unread.into())).unwrap_err();
        assert_eq!(said, FOLLOWS_HOST_UPDATE);
    }

    #[test]
    fn a_guest_never_learns_whether_an_item_is_still_the_hosts() {
        let dir = tempfile::tempdir().unwrap();
        let lib = crate::library::Library::of(dir.path(), "P1").unwrap();
        let mut item = lib
            .add(
                crate::library::NewItem {
                    kind: Some(crate::library::Kind::Url),
                    url: Some("https://example.com".into()),
                    title: "Site".into(),
                    titled: true,
                    ..Default::default()
                },
                "Pat",
                1,
            )
            .unwrap();
        assert!(item.host_added && item.titled);
        item.draft = true;
        item.copied_from = Some("/Users/pat/plan.png".into());
        for reply in [
            Reply::Items {
                items: vec![item.clone()],
            },
            Reply::Added { item: item.clone() },
            Reply::Changed { item: item.clone() },
        ] {
            let sent = serde_json::to_string(&reply.for_guests()).unwrap();
            assert!(
                !sent.contains("host_added") && !sent.contains("titled"),
                "{sent}"
            );
            assert!(
                !sent.contains("draft") && !sent.contains("/Users/pat"),
                "{sent}"
            );
            assert!(sent.contains("https://example.com"), "{sent}");
        }
    }
    use crate::seal::RoomKey;

    fn parts_of(key: &RoomKey, sender: Sender, frames: &[Frame]) -> Vec<Part> {
        frames
            .iter()
            .map(|f| open(key, sender, "r1", f.body.as_deref().unwrap()).unwrap())
            .collect()
    }

    #[test]
    fn a_big_item_travels_in_frame_sized_parts_and_comes_back_whole() {
        let key = RoomKey::random();
        let bytes: Vec<u8> = (0..1_000_000u32).map(|i| (i * 7) as u8).collect();
        let header = Reply::Content {
            mime: "image/png".into(),
        };
        let req = new_req();
        let frames = seal_reply(&key, "r1", &req, "m1", true, &header, &bytes).unwrap();
        assert!(frames.len() > 1);
        for f in &frames {
            assert_eq!(f.kind, REPLY_KIND);
            assert_eq!(f.to.as_deref(), Some("m1"));
            // The relay refuses a body over 256 KB.
            assert!(f.body.as_ref().unwrap().len() < 256 * 1024);
            assert!(is_library(f.body.as_ref().unwrap()));
            assert_eq!(request_id(f.body.as_ref().unwrap()), Some(req.as_str()));
        }
        let mut a = Assembler::default();
        let now = Instant::now();
        let mut parts = parts_of(&key, Sender::Host, &frames);
        assert!(parts.iter().all(|p| p.recipient.as_deref() == Some("m1")));
        // Out of order, and with a part repeated, it still comes back whole once.
        parts.reverse();
        let last = parts.pop().unwrap();
        for p in parts.iter().cloned().chain(parts.first().cloned()) {
            assert!(a.take("host", p, now).is_none());
        }
        let (h, payload) = a.take("host", last, now).unwrap().unwrap();
        assert_eq!(serde_json::from_slice::<Reply>(&h).unwrap(), header);
        assert_eq!(payload, bytes);

        let legacy = seal_reply(&key, "r1", "q1", "m1", false, &header, &[]).unwrap();
        assert_eq!(legacy[0].to.as_deref(), Some("m1"));
        assert!(parts_of(&key, Sender::Host, &legacy)[0].recipient.is_none());
    }

    #[test]
    fn a_part_from_the_wrong_sender_or_under_another_id_is_refused() {
        let key = RoomKey::random();
        let frames = seal(&key, Sender::Guest, "r1", "q1", &Ask::List {}, b"").unwrap();
        let body = frames[0].body.as_deref().unwrap();
        // A guest can't pass its part off as the host's, or move it to another room.
        assert!(open(&key, Sender::Host, "r1", body).is_err());
        assert!(open(&key, Sender::Guest, "r2", body).is_err());
        assert!(open(&RoomKey::random(), Sender::Guest, "r1", body).is_err());
        // Relabelled as another request's part.
        let p = Part {
            req: "q2".into(),
            recipient: None,
            private_reply: None,
            part: 0,
            parts: 1,
            data: "AAAA".into(),
        };
        let forged = key.seal(
            Sender::Guest,
            KIND,
            "r1",
            "lib-q1-0",
            &serde_json::to_vec(&p).unwrap(),
        );
        assert!(open(&key, Sender::Guest, "r1", &forged).is_err());
    }

    #[test]
    fn too_big_is_refused_before_sending_and_a_lost_part_is_dropped_later() {
        let key = RoomKey::random();
        let big = vec![0u8; crate::library::MAX_BYTES + HEADER_MAX];
        assert!(seal(&key, Sender::Guest, "r1", "q1", &Ask::List {}, &big).is_err());
        let frames = seal(
            &key,
            Sender::Guest,
            "r1",
            "q1",
            &Ask::List {},
            &[1u8; 300_000],
        )
        .unwrap();
        let parts = parts_of(&key, Sender::Guest, &frames);
        let mut a = Assembler::default();
        let t0 = Instant::now();
        assert!(a.take("g", parts[0].clone(), t0).is_none());
        // The rest arrive after the first went stale: the message starts again, unfinished.
        for p in &parts[1..] {
            assert!(a.take("g", p.clone(), t0 + STALE).is_none());
        }
        // Two of one guest's messages can come in at once; a third drops the oldest.
        let big = |req: &str| {
            let frames = seal(
                &key,
                Sender::Guest,
                "r1",
                req,
                &Ask::List {},
                &[1u8; 300_000],
            );
            parts_of(&key, Sender::Guest, &frames.unwrap())
        };
        let (q2, q3) = (big("q2"), big("q3"));
        let t1 = t0 + STALE * 2;
        let ms = Duration::from_millis(1);
        assert!(a.take("g", q2[0].clone(), t1).is_none());
        assert!(a.take("g", q3[0].clone(), t1 + ms).is_none());
        let next = seal(&key, Sender::Guest, "r1", "q4", &Ask::List {}, b"").unwrap();
        let p = parts_of(&key, Sender::Guest, &next).pop().unwrap();
        let (h, _) = a.take("g", p, t1 + ms * 2).unwrap().unwrap();
        assert_eq!(serde_json::from_slice::<Ask>(&h).unwrap(), Ask::List {});
        // A one-part ask dropped nothing; a third message in parts drops the oldest, q2.
        let q5 = big("q5");
        assert!(a.take("g", q5[0].clone(), t1 + ms * 3).is_none());
        let mut rest = |q: &[Part]| {
            q[1..]
                .iter()
                .map(|p| a.take("g", p.clone(), t1 + ms * 4))
                .last()
                .flatten()
        };
        assert!(matches!(rest(&q3), Some(Ok(_))));
        assert!(rest(&q2).is_none());
    }

    #[test]
    fn a_guest_moving_too_much_waits_and_a_full_library_takes_no_more() {
        let t0 = Instant::now();
        let mut b = Budget::default();
        let max = crate::library::MAX_BYTES as u64;
        // Four items at the cap go at once; a fifth waits for the budget to refill.
        assert!((0..4).all(|_| b.spend(t0, max)));
        assert!(!b.spend(t0, max));
        assert!(b.spend(t0 + Duration::from_secs(13), max));
        // Asks that answer nothing big still cost something; one bigger than the burst costs
        // a whole burst, so it goes once the budget is full again.
        let mut b = Budget::default();
        let free = (0..10_000).take_while(|_| b.spend(t0, 0)).count();
        assert_eq!(free, (BURST_BYTES / LIST_COST as f64) as usize);
        let mut b = Budget::default();
        assert!(b.spend(t0, u64::MAX));
        assert!(!b.spend(t0, 1));
        let item = |size: u64| crate::library::Item {
            id: "i".into(),
            kind: crate::library::Kind::File,
            title: "t".into(),
            mime: String::new(),
            size,
            excerpt: String::new(),
            url: None,
            file: None,
            added_by: "Sam".into(),
            added_at: 0,
            inline_text: false,
            host_added: false,
            titled: false,
            room_adder: None,
            lead_edit: false,
            card: None,
            follows: None,
            labels: vec![],
            sketch: false,
            draft: false,
            copied_from: None,
        };
        assert!(room_for_guest_add(&[item(GUEST_ADD_MAX_BYTES - 10)], 0, 10).is_ok());
        assert!(room_for_guest_add(&[item(GUEST_ADD_MAX_BYTES - 10)], 0, 11).is_err());
        // What's kept a day for Undo is on the host's disk too.
        assert!(room_for_guest_add(&[item(GUEST_ADD_MAX_BYTES - 10)], 1, 10).is_err());
        assert!(room_for_guest_bytes(&[], GUEST_ADD_MAX_BYTES, 1).is_err());
        let many: Vec<_> = (0..GUEST_ADD_MAX_ITEMS).map(|_| item(1)).collect();
        assert!(room_for_guest_add(&many, 0, 1).is_err());
    }

    #[test]
    fn a_header_that_names_an_unknown_op_or_field_is_refused() {
        assert!(serde_json::from_str::<Ask>(r#"{"op":"delete_all","item":"x"}"#).is_err());
        assert!(serde_json::from_str::<Ask>(r#"{"op":"remove","item":"x","as":"host"}"#).is_err());
        assert!(serde_json::from_str::<Ask>(r#"{"op":"edit","item":"x","role":"owner"}"#).is_err());
        assert!(serde_json::from_str::<Ask>(r#"{"op":"remove","item":"x"}"#).is_ok());
        assert!(serde_json::from_str::<Ask>(r#"{"op":"list","role":"owner"}"#).is_err());
        assert!(serde_json::from_str::<Ask>(r#"{"op":"memory"}"#).is_ok());
        assert!(serde_json::from_str::<Ask>(r#"{"op":"memory","role":"owner"}"#).is_err());
    }

    #[test]
    fn a_check_in_says_nothing_but_that_and_can_say_nothing_else() {
        let sent = |ask: &Ask| serde_json::to_string(ask).unwrap();
        assert_eq!(sent(&Ask::CheckIn {}), r#"{"op":"check_in"}"#);
        assert_eq!(sent(&Ask::CheckIns {}), r#"{"op":"check_ins"}"#);
        for more in [r#""channel":"c1""#, r#""draft":"hi""#, r#""at":1"#] {
            let ask = format!(r#"{{"op":"check_in",{more}}}"#);
            assert!(serde_json::from_str::<Ask>(&ask).is_err(), "{ask}");
        }
    }

    #[test]
    fn an_older_hosts_refusal_reads_as_needing_an_update_however_it_is_cased() {
        for error in [
            format!("{NOT_AN_ASK}: unknown variant `memory`."),
            format!("{}: unknown variant.", NOT_AN_ASK.to_ascii_uppercase()),
        ] {
            assert_eq!(memory_refusal(error), MEMORY_HOST_UPDATE);
        }
        assert_eq!(memory_refusal(OWNERS_MEMORY.into()), OWNERS_MEMORY);
        assert_eq!(
            pictures_refusal("Not a Library ask: unknown variant `pictures`.".into()),
            "The owner's Yoke needs an update before it can share the agents' pictures."
        );
        assert_eq!(
            pictures_refusal(crate::guest::LIBRARY_OFFLINE.into()),
            "The owner's Yoke has to be open and online to share the agents' pictures."
        );
        assert_eq!(pictures_refusal(OWNERS_PICTURES.into()), OWNERS_PICTURES);
        assert_eq!(memory_refusal("é".into()), "é");
        let old = format!("{NOT_AN_ASK}: unknown field `labels`");
        assert_eq!(labels_refusal(old), LABELS_HOST_UPDATE);
        assert_eq!(labels_refusal(OWNERS_EDIT.into()), OWNERS_EDIT);
        let old = format!("{NOT_AN_ASK}: unknown field `follows`");
        assert_eq!(follows_refusal(old), FOLLOWS_HOST_UPDATE);
        assert_eq!(follows_refusal(OWNERS_EDIT.into()), OWNERS_EDIT);
    }

    /// A host from before follow-ups refuses a field it doesn't know, so every other add must go
    /// without it.
    #[test]
    fn only_a_follow_up_names_an_earlier_item_to_the_host() {
        let ask = |follows: Option<&str>| {
            let new = crate::library::NewItem {
                kind: Some(crate::library::Kind::Text),
                text: Some("words".into()),
                follows: follows.map(Into::into),
                ..Default::default()
            };
            serde_json::to_value(add_ask(new).unwrap().0).unwrap()
        };
        assert_eq!(ask(None).get("follows"), None);
        assert_eq!(ask(Some("i1"))["follows"], "i1");
    }

    #[test]
    fn a_guest_never_learns_which_library_item_a_memory_find_came_from() {
        let find: crate::sparkle::Moment = serde_json::from_value(serde_json::json!({
            "id": "m1", "kind": "memory", "title": null, "text": "Ship behind a flag",
            "speaker": {"key": "human:AD", "name": "AD"}, "at": 1, "turn_ids": [],
            "library_item": "lib-1",
        }))
        .unwrap();
        let sent = Reply::Memory {
            moments: vec![find],
        }
        .for_guests();
        let sent = serde_json::to_string(&sent).unwrap();
        assert!(!sent.contains("lib-1"), "{sent}");
        assert!(sent.contains("Ship behind a flag"), "{sent}");
    }
}
