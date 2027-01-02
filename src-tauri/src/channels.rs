//! Channels in a project's chat: General, which every project starts with, and the named ones
//! the host adds.
//!
//! A project keeps one thread (`chat.rs`). A channel is a view of it: `channels/<project>.json`
//! lists the channels the host added and the channel each message was sent in, or posted in
//! unasked by an agent that named one. A message the file doesn't place is in General; a reply is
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
//! (`HostRoom::share_thread` in `room.rs`): everyone else invited still receives them, and can't
//! open them. What was written while it was private stays its people's once it is opened to
//! everyone (`Private`), however late the room sends it, and so does all that is written for such a
//! message after: an answer can repeat its words (`Written::through`). Each time it was private has
//! its own people and key (`Spell`), so opening it and making it private for others tells them
//! nothing of the time before. Within one such time, what is written is for the people it had then
//! and those added since. Someone taken out before the room sent a line gets it once that time is
//! over or they are back (`HostRoom::missed_now`), and no key while it is still private without them.
//! So does everyone else, of a line from before it was private that the room sent only then.
//!
//! Once the project has moved to its server, the channels are the server's (`project_channels.rs`):
//! each change is made there first, then recorded here. A channel added before the move keeps its
//! id here, and the file says which of the server's it is.
//!
//! Adding a channel, its undo (removing it while nothing was sent in it), and each change of its
//! agents or people are lines in `channels/<project>.jsonl`, deleted with the project.
//!
//! The names people gave reply threads are kept here too (`name_thread`), since a thread belongs
//! to its first message's channel: a member is handed only those of channels they can read, and only
//! once the room was sent that message (`sent_threads` in `room.rs`). A name has the readers of a message
//! written when it was given; anyone else keeps the last one they could read. The name
//! an agent gives a thread is a mark in its reply (`threadName` in `src/threadLogic.ts`).

use std::collections::{BTreeMap, BTreeSet};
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
/// A thread's name, in characters.
const MAX_THREAD_NAME: usize = 140;
/// Why a thread isn't renamed over a name the asker hadn't seen.
pub const THREAD_RENAMED: &str =
    "Someone else just renamed this thread. Look at its name now before you change it.";
/// Why nothing moves in a project on its server.
pub(crate) const MOVES_NOT_ON_SERVER: &str =
    "Yoke can't move messages yet in a project that is on its server.";
/// How many messages a project can have moved: a room member is handed each one's place, in one frame.
const MAX_MOVED: usize = 1000;
/// How many threads' names a room member is handed, the newest threads first: they go in one frame.
const MAX_SHARED_THREADS: usize = 200;

/// The time a message was written in private, when which one isn't known: nobody's but the host's.
pub const UNKNOWN: usize = usize::MAX;

/// When Yoke 0.1.36 came out, the first to keep what was written in private, in ms since the epoch.
const KEPT_SINCE: u64 = 1_798_204_528_000;

/// Held across each read, change and write of a project's file, so two changes can't lose one.
static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Each channel being removed on its project's server: the app's folder, the project and its id here.
static REMOVING: std::sync::Mutex<Vec<(PathBuf, String, String)>> =
    std::sync::Mutex::new(Vec::new());

/// Who had joined each channel in `REMOVING` that the pass took out before its removal was recorded
/// here: only this Mac knows, and an Undo puts them back.
static JOINED_LAST: std::sync::Mutex<Vec<(Removed, Option<Vec<String>>)>> =
    std::sync::Mutex::new(Vec::new());
type Removed = (PathBuf, String, String);

/// Channel `id` of `project` is being removed on its server, until this is dropped. `take` leaves
/// it as it is meanwhile: the server's answer to the removal has who was in it last, for when it
/// has to go back. When that answer is lost nothing has them any more: on the Mac of the project's
/// creator, a later pass puts a channel with messages here back as this Mac last read it.
pub(crate) struct Removing(PathBuf, String, String);

impl Removing {
    pub(crate) fn new(dir: &Path, project: &str, id: &str) -> Self {
        let one = (dir.to_path_buf(), project.to_string(), id.to_string());
        let mut all = REMOVING.lock().unwrap_or_else(|e| e.into_inner());
        all.push(one.clone());
        Removing(one.0, one.1, one.2)
    }

    fn has(dir: &Path, project: &str, id: &str) -> bool {
        let all = REMOVING.lock().unwrap_or_else(|e| e.into_inner());
        all.iter()
            .any(|(d, p, i)| d == dir && p == project && i == id)
    }

    /// The pass takes `channel` out while it is being removed.
    fn taken(dir: &Path, project: &str, channel: &Channel) {
        if Removing::has(dir, project, &channel.id) {
            let one = (dir.to_path_buf(), project.to_string(), channel.id.clone());
            let mut all = JOINED_LAST.lock().unwrap_or_else(|e| e.into_inner());
            all.push((one, channel.joined.clone()));
        }
    }

    /// Who had joined channel `id` when the pass took it out, if it did.
    fn joined_last(dir: &Path, project: &str, id: &str) -> Option<Option<Vec<String>>> {
        let all = JOINED_LAST.lock().unwrap_or_else(|e| e.into_inner());
        let of = |(d, p, i): &Removed| d == dir && p == project && i == id;
        all.iter().find(|(one, _)| of(one)).map(|(_, j)| j.clone())
    }
}

impl Drop for Removing {
    fn drop(&mut self) {
        let mut all = REMOVING.lock().unwrap_or_else(|e| e.into_inner());
        // Only this one: the same channel's removal can be asked for twice at once.
        let this = (all.iter()).position(|(d, p, i)| (d, p, i) == (&self.0, &self.1, &self.2));
        if let Some(at) = this {
            all.swap_remove(at);
        }
        let one = (self.0.clone(), self.1.clone(), self.2.clone());
        if !all.contains(&one) {
            let mut last = JOINED_LAST.lock().unwrap_or_else(|e| e.into_inner());
            last.retain(|(of, _)| *of != one);
        }
    }
}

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

/// A thread's first message → each name it was given, the newest last and blank when taken off, with
/// which time its channel was private that was and under which of that time's lists of people
/// (`private_list`): it has the readers of a message written then.
type Names = BTreeMap<String, Vec<(String, Option<(usize, usize)>)>>;

/// Whether the thread under message `root` ever had a name given while its channel was private. Not
/// only its newest: what a window sends can be from just before a new one.
pub(crate) fn named_in_private(names: &Names, root: &str) -> bool {
    (names.get(root)).is_some_and(|all| all.iter().any(|(n, nth)| !n.is_empty() && nth.is_some()))
}

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
struct Saved {
    #[serde(default)]
    channels: Vec<Channel>,
    /// Message id → the channel it was sent in.
    #[serde(default)]
    placed: BTreeMap<String, String>,
    /// Channel id → its id on the project's server, for each one that is there.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    on_server: BTreeMap<String, String>,
    /// Channel id → the id its adding to the server is asked under, until it is there. Made up for
    /// this alone: the people in the project's room know a channel's own id, and an id someone else
    /// used first is refused.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    asked: BTreeMap<String, String>,
    /// Channels the server won't take, which aren't asked about again.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    refused: BTreeSet<String>,
    /// A thread's first message → the name a person gave the thread.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    threads: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    names: Names,
    /// Whether `set_old` was done. False in a file from Yoke 0.1.58 or earlier.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    settled_old: bool,
    /// Channel id → what of it was written in private, for each one that is private or was.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    private: BTreeMap<String, Private>,
    /// Each message ever moved to another channel → which move did it last, counted from 1.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    moves: BTreeMap<String, u64>,
    /// When what a Yoke that kept nothing in `private` left out was settled (`recover`), in ms since
    /// the epoch. None in its file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    settled: Option<u64>,
}

/// What of a channel was written while it was for chosen people, by place in the project's
/// thread. Kept up by `save`. A channel private or opened by a Yoke that didn't keep this has none
/// until `recover`.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Private {
    /// Where the thread was when it became private, until where it was opened is known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    since: Option<usize>,
    /// The earlier times it was private, oldest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    ended: Vec<Ended>,
    /// Messages of the time it is private now, or was last, that count as written then wherever
    /// they are in the thread.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    coming: BTreeSet<String>,
    /// Messages written in private, no one knows which time (`UNKNOWN`).
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    lost: BTreeSet<String>,
    /// Since when messages from before `KEPT_SINCE` are nobody's but the host's, and which
    /// (`set_old`), whatever the rest here says of them: that is only as 0.1.36 or later took it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    old: Option<(u64, BTreeSet<String>)>,
    /// Who it is for, or was for last.
    #[serde(default)]
    people: Vec<String>,
    /// The lists of people it had before that one in the time it is private now.
    #[serde(default, skip_serializing_if = "Earlier::is_empty")]
    earlier: Earlier,
    /// The channel's messages the host deleted, in a `Written` that has read the thread.
    #[serde(skip)]
    deleted: BTreeSet<String>,
}

/// The lists of people a channel had in one time it was private, before the last of them.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Earlier {
    /// Oldest first, each with where the thread was when the next took its place.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    before: Vec<(usize, Vec<String>)>,
    /// The messages that reach the thread after the list they were written under was replaced:
    /// how many lists came before that one; `UNKNOWN` for those the last is for alone.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    late: BTreeMap<String, usize>,
}

/// One time a channel was private, over now.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Ended {
    /// Where in the thread it began, and where it ended.
    from: usize,
    to: usize,
    /// Who it was for when it ended. None only in a file from a Yoke that didn't keep it, until it
    /// is loaded (`Private::settle`).
    #[serde(default)]
    people: Option<Vec<String>>,
    /// Messages written then that weren't in the thread yet when it ended. In a `Written`, also
    /// those that were, once it has been `through` the thread.
    #[serde(default)]
    coming: BTreeSet<String>,
    /// The lists of people it had then before that one.
    #[serde(default, skip_serializing_if = "Earlier::is_empty")]
    earlier: Earlier,
    /// When `recover` put here what was said by then, no one knows which time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    unsure: Option<u64>,
}

impl Earlier {
    fn is_empty(&self) -> bool {
        self.before.is_empty() && self.late.is_empty()
    }
}

impl Saved {
    /// The channels open to everyone whose private time has no end noted yet.
    fn opened(&self) -> Vec<String> {
        (self.channels.iter())
            .filter(|c| c.people.is_none())
            .filter(|c| (self.private.get(&c.id)).is_some_and(|p| p.since.is_some()))
            .map(|c| c.id.clone())
            .collect()
    }

    /// The time `channel` is private now, and how many lists of people it had in it before this one.
    fn list_now(&self, channel: &str) -> Option<(usize, usize)> {
        (self.channels.iter()).find(|c| c.id == channel && c.people.is_some())?;
        let now = |p: &Private| (p.ended.len(), p.earlier.before.len());
        Some(self.private.get(channel).map_or((0, 0), now))
    }

    /// Fill in whose the names are that a Yoke that didn't keep it left: everyone's if the channel
    /// was never private, else its people's the one time it was, else nobody's but the host's.
    fn settle_names(&mut self) {
        for (root, name) in &self.threads {
            if !self.names.contains_key(root) {
                let private = self.placed.get(root).and_then(|c| self.private.get(c));
                let nth = private.map(|p| {
                    let ended = p.ended.iter().filter(|e| !e.allowed_for()).count();
                    match ended + usize::from(p.since.is_some()) {
                        1 => (p.last(), p.earlier(p.last()).map_or(0, |e| e.before.len())),
                        _ => (UNKNOWN, 0),
                    }
                });
                let now = || self.list_now(self.placed.get(root)?);
                let given = (name.clone(), nth.or_else(now));
                self.names.insert(root.clone(), vec![given]);
            }
        }
    }
}

impl Ended {
    /// No time that is known of: `save` puts it first for a channel that was open, in case a Yoke
    /// that kept no record had it private.
    fn allowed_for(&self) -> bool {
        let nobody = self.people.as_ref().is_some_and(Vec::is_empty);
        let found = self.unsure.is_some() || !self.coming.is_empty();
        nobody && !found && self.earlier.is_empty() && (self.from, self.to) == (0, 0)
    }
}

impl Private {
    /// Fill in what a Yoke that kept neither who each time was for, nor which time a message in
    /// `coming` is of, left out, before the channel is for others. Only the last time's people are
    /// known; what is left is nobody's but the host's.
    fn settle(&mut self) {
        if self.ended.iter().all(|e| e.people.is_some()) {
            return;
        }
        let last = self.last();
        if last > 0 {
            self.lost.append(&mut self.coming);
        }
        for (nth, e) in self.ended.iter_mut().enumerate() {
            let known = if nth == last { &self.people[..] } else { &[] };
            e.people.get_or_insert_with(|| known.to_vec());
        }
    }

    /// Count at least `times` over: those it lacks are nobody's.
    fn past(&mut self, times: usize) {
        while self.ended.len() < times {
            self.ended.push(Ended {
                people: Some(Vec::new()),
                ..Ended::default()
            });
        }
    }

    /// Whether it has each of the times a whole log tells of, `logged`, or without one each `keyed`.
    fn covers(&self, least: usize, logged: Option<usize>, keyed: impl Fn() -> usize) -> bool {
        let has = self.ended.len() + usize::from(self.since.is_some());
        let allowed = self.ended.iter().filter(|e| e.allowed_for()).count();
        let made = self.ended.iter().any(|e| e.unsure.is_some());
        has >= least && logged.map_or_else(|| has >= keyed(), |t| made || has - allowed >= t)
    }

    /// Whether `message` is from before `KEPT_SINCE`, and nobody's but the host's.
    fn is_old(&self, message: &str) -> bool {
        (self.old.as_ref()).is_some_and(|(_, old)| old.contains(message))
    }

    /// The one time it was private, if there was only one: a Yoke before `KEPT_SINCE` didn't say.
    fn only(&self) -> Option<usize> {
        let was = self.old.is_none() && (self.since.is_some() || !self.ended.is_empty());
        (was && self.last() == 0).then_some(0)
    }

    /// Which time it was private, counted from 0, `coming` is of.
    fn last(&self) -> usize {
        match self.since {
            Some(_) => self.ended.len(),
            None => self.ended.len().saturating_sub(1),
        }
    }

    /// Which time it was private line `at` of the thread was written in.
    fn spanned(&self, at: usize) -> Option<usize> {
        let now = self.since.is_some_and(|since| at >= since);
        (self.ended.iter())
            .position(|e| (e.from..e.to).contains(&at))
            .or(now.then_some(self.ended.len()))
    }

    /// Which time it was private message `message` is known to have been written in.
    fn wrote(&self, message: &str) -> Option<usize> {
        if self.is_old(message) {
            return Some(UNKNOWN);
        }
        self.noted(message)
    }

    /// `wrote`, by the rest of the record alone, which an older Yoke goes by.
    fn noted(&self, message: &str) -> Option<usize> {
        (self.ended.iter())
            .position(|e| e.coming.contains(message))
            .or(self.coming.contains(message).then(|| self.last()))
            .or(self.lost.contains(message).then_some(UNKNOWN))
    }

    /// Note that `message` was written the `nth` time it was private.
    fn note(&mut self, nth: usize, message: String) {
        match self.ended.get_mut(nth) {
            Some(e) => e.coming.insert(message),
            None if nth == UNKNOWN => self.lost.insert(message),
            None => self.coming.insert(message),
        };
    }

    fn people(&self, nth: usize) -> &[String] {
        match self.ended.get(nth) {
            Some(e) => e.people.as_deref().unwrap_or_default(),
            None if nth == UNKNOWN => &[],
            None => &self.people,
        }
    }

    /// The time it is private now ends at line `to` of the thread, which has the words of the
    /// messages `there`; those `placed` in it that it lacks were written by then too.
    fn end<'a>(
        &mut self,
        to: usize,
        there: &BTreeSet<&str>,
        placed: impl Iterator<Item = &'a String>,
    ) {
        let Some(from) = self.since.take() else {
            return;
        };
        let mut coming = std::mem::take(&mut self.coming);
        coming.extend(
            placed
                .filter(|m| !there.contains(m.as_str()) && self.noted(m).is_none())
                .cloned(),
        );
        self.ended.push(Ended {
            from,
            to,
            people: Some(self.people.clone()),
            coming,
            earlier: std::mem::take(&mut self.earlier),
            unsure: None,
        });
    }

    /// Note that `message`, written the `nth` time it was private, was under the list that `list`
    /// others came before then.
    fn note_list(&mut self, nth: usize, message: String, list: usize) {
        match self.ended.get_mut(nth) {
            Some(e) => e.earlier.late.insert(message, list),
            None if nth == UNKNOWN => None,
            None => self.earlier.late.insert(message, list),
        };
    }

    /// Everyone it was for from when `e`, line `at` of the thread, was written in the `nth` time it
    /// was private, until that time ended, or until now. Those added after `e` could read it then.
    fn meant(&self, nth: usize, at: usize, e: &crate::chat::Event) -> BTreeSet<&str> {
        let Some(earlier) = self.earlier(nth) else {
            return BTreeSet::new();
        };
        let list = (says(e).and_then(|m| earlier.late.get(m)).copied())
            .unwrap_or_else(|| earlier.before.iter().filter(|(to, _)| *to <= at).count());
        self.people_from(nth, list)
    }

    /// The lists of people it had the `nth` time it was private, before the last.
    fn earlier(&self, nth: usize) -> Option<&Earlier> {
        match self.ended.get(nth) {
            Some(ended) => Some(&ended.earlier),
            None => (nth != UNKNOWN).then_some(&self.earlier),
        }
    }

    /// Everyone it was for the `nth` time it was private, from the list that `list` others came
    /// before on.
    fn people_from(&self, nth: usize, list: usize) -> BTreeSet<&str> {
        let before = self.earlier(nth).into_iter().flat_map(|e| &e.before);
        (before.skip(list).flat_map(|(_, people)| people))
            .chain(self.people(nth))
            .map(String::as_str)
            .collect()
    }

    /// Make it for `people` from here on, in the time it is private now. `thread` is the project's,
    /// and `placed` the messages sent in this channel by now. If the thread can't be read, the list
    /// before isn't kept.
    fn turn_to<'a>(
        &mut self,
        people: &[String],
        thread: std::io::Result<Vec<crate::chat::Event>>,
        placed: impl Iterator<Item = &'a String>,
    ) {
        match thread {
            Ok(events) => {
                let there: BTreeSet<&str> = events.iter().filter_map(says).collect();
                let list = self.earlier.before.len();
                for m in placed.filter(|m| !there.contains(m.as_str())) {
                    self.earlier.late.entry(m.clone()).or_insert(list);
                }
                let last = std::mem::take(&mut self.people);
                self.earlier.before.push((events.len(), last));
            }
            Err(e) => eprintln!("yoke: who a channel was for before isn't noted: {e}"),
        }
        self.people = people.to_vec();
    }
}

/// A channel as the project's server lists it.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct Listed {
    pub id: String,
    pub name: String,
    pub agents: Option<Vec<String>>,
    pub people: Option<Vec<String>>,
}

/// A channel as it was when a change to it on the project's server began.
pub struct Was {
    /// As this Mac had it.
    pub here: Channel,
    /// As the server had it, which another Owner may have changed since this Mac read it. None from
    /// a server that doesn't say, or whose answer was lost.
    pub there: Option<Channel>,
}

/// What the window draws: General first, then the added channels in the order they were added,
/// and where each placed message is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct View {
    pub channels: Vec<Channel>,
    pub placed: BTreeMap<String, String>,
    /// The project moved to its server, where a private channel can't be opened to everyone again.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub moved: bool,
    /// Message id → since when what comes for it is the host's alone, in ms since the epoch: who it
    /// was for isn't known (`Private::lost`, `Private::old`, `Ended::unsure`).
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub host_only: BTreeMap<String, u64>,
    /// A thread's first message → the name a person gave the thread.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub threads: BTreeMap<String, String>,
    /// Each message ever moved to another channel → which move did it last (`move_messages`).
    #[serde(skip)]
    pub moves: BTreeMap<String, u64>,
    /// The channels with messages whose private time isn't known. For the host's window alone.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unsure: Vec<String>,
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
    /// Who it is for after the change (`null` for everyone), on an add, a remove and a change of people.
    #[serde(skip_serializing_if = "Option::is_none")]
    people: Option<Option<&'a [String]>>,
    /// Who joined or left it, on a join or a leave.
    #[serde(skip_serializing_if = "Option::is_none")]
    member: Option<&'a str>,
    /// Who is in it (`null` for everyone), when a removed channel's members are put back.
    #[serde(skip_serializing_if = "Option::is_none")]
    joined: Option<Option<&'a [String]>>,
    /// The agents or people it had before a change of them, which its Undo sets back.
    #[serde(skip_serializing_if = "Option::is_none")]
    before: Option<Option<&'a [String]>>,
    /// Set when the project's server was asked for the change and never said whether it made it.
    #[serde(skip_serializing_if = "Option::is_none")]
    unsure: Option<&'a str>,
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
    let mut saved: Saved = read_json(&file(dir, project)?)?.unwrap_or_default();
    saved.private.values_mut().for_each(Private::settle);
    saved.settle_names();
    Ok(saved)
}

/// Keep `saved`, noting what is written in private as its channels' people change. Runs with
/// `WRITING` held.
fn save(dir: &Path, project: &str, saved: &Saved) -> Result<()> {
    let path = file(dir, project)?;
    let mut before = load(dir, project)?;
    let mut saved = saved.clone();
    let found = recover(dir, project, &mut before)?;
    saved.settled = before.settled;
    for id in found {
        (saved.private).insert(id.clone(), before.private[&id].clone());
    }
    saved.settled_old = before.settled_old;
    for (id, p) in &mut saved.private {
        p.old = before.private.get(id).and_then(|p| p.old.clone());
    }
    // One opened, and private again before where it was opened was noted: that time ends first, so
    // its people stay its own.
    let again = |id: &String| (saved.channels.iter()).any(|c| &c.id == id && c.people.is_some());
    let unnoted: Vec<String> = before.opened().into_iter().filter(again).collect();
    if !unnoted.is_empty() {
        end(dir, project, &mut saved, &unnoted, &before.placed)?;
    }
    let thread = || crate::chat::Threads::new(dir).load(project);
    for c in &before.channels {
        // One private since before this was noted: from the start, as when it was isn't known.
        if let Some(people) = &c.people {
            let p = (saved.private.entry(c.id.clone())).or_insert_with(|| Private {
                people: people.clone(),
                ..Private::default()
            });
            p.since.get_or_insert(0);
        }
    }
    for c in &saved.channels {
        if let Some(people) = &c.people {
            let p = (saved.private.entry(c.id.clone())).or_insert_with(|| Private {
                people: people.clone(),
                ..Private::default()
            });
            if p.since.is_none() {
                let was_open = before.channels.iter().any(|b| b.id == c.id);
                // Unread, all of it counts as private.
                let len = || thread().map_or(0, |t| t.len());
                p.since = Some(if was_open { len() } else { 0 });
                // A Yoke that kept none of this may have had it private before.
                p.past(usize::from(was_open));
                // What is left of the last time stays that time's.
                let left = std::mem::take(&mut p.coming);
                match p.ended.last_mut() {
                    Some(last) => last.coming.extend(left),
                    None => p.coming = left,
                }
                let keyed = crate::room::keyed(dir, project)?;
                p.past(keyed.get(&c.id).copied().unwrap_or(0));
                // Nor are its people among those this time was for before.
                p.people.clone_from(people);
            }
            if &p.people != people {
                let placed = before.placed.iter().filter(|(_, id)| *id == &c.id);
                p.turn_to(people, thread(), placed.map(|(m, _)| m));
            }
        }
    }
    let channels = &saved.channels;
    (saved.private).retain(|id, _| channels.iter().any(|c| &c.id == id));
    write_json(&path, &saved)?;

    note_opened(dir, project, &mut saved, &before.placed);
    Ok(())
}

/// Make anew each channel's record that lacks times the log tells of, or without a whole log the
/// room's keys, as an older Yoke or an older copy leaves it. What was said there by then is for
/// those in it each time, by the log, or when that can't tell for nobody but the host. Which.
/// The log alone doesn't say who a channel was for before this was kept at all (`settled`): it can
/// lack a change, so one with no record, by then private or with a key, is nobody's but the host's.
fn recover(dir: &Path, project: &str, saved: &mut Saved) -> Result<Vec<String>> {
    set_old(dir, project, saved)?;
    let line = |l| serde_json::from_str::<serde_json::Value>(l).unwrap_or_default();
    let log = std::fs::read_to_string(dir.join(DIR).join(format!("{project}.jsonl")));
    let mut log: Vec<_> = log.unwrap_or_default().lines().map(line).collect();
    let whole = !log.contains(&serde_json::Value::Null);
    // A change the project's server may not have made tells nothing (`log_unsure`).
    log.retain(|l| l.get("unsure").is_none());
    let keys = std::cell::LazyCell::new(|| crate::room::keyed(dir, project));
    let thread = std::cell::LazyCell::new(|| crate::chat::Threads::new(dir).load(project));
    let mut found = Vec::new();
    let mut unread = false;
    for c in &saved.channels {
        let here = || saved.placed.iter().filter(|(_, at)| **at == c.id);
        // Whether the thread had a line by the end of then, or a message of its was made then, by its
        // id. The server's say no time, but have nothing to share until their line is there.
        let used = |from, to| {
            let made = |m: &str| Some(ulid::Ulid::from_string(m).ok()?.timestamp_ms());
            (thread.iter().flatten()).any(|e| e.at() < to)
                || (here()).any(|(m, _)| made(m).is_some_and(|at| (from..to).contains(&at)))
        };
        let had = saved.private.get(&c.id);
        let unkept = saved.settled.is_none() && had.is_none();
        let mut lines: Vec<_> = log.iter().filter(|l| l["channel"] == c.id).collect();
        lines.retain(|l| l["action"] == "channel_add" || l.get("people").is_some());
        // One that was open before it was private has an earlier time.
        let null = Some(&serde_json::Value::Null);
        let open = had.is_some_and(|p| p.since > Some(0))
            || (lines.iter()).any(|l| [l.get("people"), l.get("before")].contains(&null));
        let least = if open && c.people.is_some() { 2 } else { 0 };
        let logged = logged_times(&lines, c, used).filter(|_| whole);
        let times = logged.as_ref().map(|(times, _)| times.len());
        let keyed = || (keys.as_ref().ok()).map(|k| k.get(&c.id).map_or(least, |n| least.max(*n)));
        if had.is_some_and(|p| p.covers(least, times, || keyed().unwrap_or(0))) {
            continue;
        }
        let Some(keyed) = keyed() else {
            // The room shares nothing meanwhile, and `save` makes none private.
            if c.people.is_none() {
                unread = true;
                continue;
            }
            return crate::room::keyed(dir, project).map(|_| found);
        };
        let times = (logged.filter(|(_, most)| keyed <= *most)).map(|(times, _)| times);
        // One on the project's server isn't opened there, and may have no line in this log.
        let there = c.people.is_none() && saved.on_server.contains_key(&c.id);
        if times.is_none() && keyed == 0 && there {
            continue;
        }
        let mut p = Private {
            old: had.and_then(|p| p.old.clone()),
            ..Private::default()
        };
        match times.as_deref() {
            Some([]) if !unkept || keyed == 0 => continue,
            Some([_]) if c.people.is_some() && !unkept => p.past(keyed.saturating_sub(1)),
            _ => {
                let times = || times.iter().flatten();
                let mut people = times().next().cloned().unwrap_or_default();
                times().for_each(|t| people.retain(|m| t.contains(m) && !unkept));
                p.past(keyed);
                p.ended.push(Ended {
                    people: Some(people),
                    coming: here().map(|(m, _)| m.clone()).collect(),
                    unsure: Some(crate::chat::now_ms()),
                    ..Ended::default()
                });
            }
        }
        p.since = c.people.as_ref().map(|_| 0);
        p.people = c.people.clone().unwrap_or_default();
        saved.private.insert(c.id.clone(), p);
        found.push(c.id.clone());
    }
    if !unread {
        saved.settled.get_or_insert_with(crate::chat::now_ms);
    }
    Ok(found)
}

/// Once, leave what was said before `KEPT_SINCE` in each channel a later Yoke kept a record for to
/// nobody but the host: the Yoke it was said in kept no record of who it was for. The rest of the
/// record stays, and what was said since keeps its readers.
fn set_old(dir: &Path, project: &str, saved: &mut Saved) -> Result<()> {
    if saved.settled_old {
        return Ok(());
    }
    let from_before = saved.channels.iter().filter(|c| c.at < KEPT_SINCE);
    let kept: Vec<_> = (from_before.map(|c| &c.id))
        .filter(|id| saved.private.contains_key(*id))
        .collect();
    if !kept.is_empty() {
        // Left for the next read, so the channels can be changed meanwhile: `written` refuses.
        let Ok(events) = crate::chat::Threads::new(dir).load(project) else {
            return Ok(());
        };
        let mut first = BTreeMap::new();
        for e in &events {
            first.entry(message_of(e)).or_insert(e.at());
        }
        // By its first line or its id, whichever is earlier. With neither it may be from before.
        let old = |m: &str| {
            let made = ulid::Ulid::from_string(m).map(|id| id.timestamp_ms());
            let times = first.get(&Some(m)).copied().into_iter().chain(made);
            times.min().is_none_or(|at| at < KEPT_SINCE)
        };
        for id in kept {
            let here = (saved.placed.iter()).filter(|(m, at)| *at == id && old(m));
            let here = here.map(|(m, _)| m.clone()).collect();
            if let Some(p) = saved.private.get_mut(id) {
                p.old = Some((crate::chat::now_ms(), here));
            }
        }
    }
    saved.settled_old = true;
    Ok(())
}

/// Who channel `c` was for at the end of each time it was private, by `log`, and the most times it
/// can have keys of (`save` allows for one). One for nobody, over while the thread had nothing
/// and the channel no messages (`used`), is left out: its record looks like one allowed for. None
/// unless the log goes from the channel's adding, here or again on the server, to who it is for now.
fn logged_times(
    log: &[&serde_json::Value],
    c: &Channel,
    used: impl Fn(u64, u64) -> bool,
) -> Option<(Vec<Vec<String>>, usize)> {
    let (mut times, mut allowed, mut was, mut from) = (Vec::<Vec<String>>::new(), 0, None, 0);
    for l in log {
        // Each change says who it was for before.
        if (l.get("before")).is_some_and(|b| Some(b) != was) {
            return None;
        }
        let (at, private) = (l["at"].as_u64(), was.is_some_and(|w| w.is_array()));
        from = if private { from } else { at.unwrap_or(0) };
        if let Ok(people) = serde_json::from_value(l["people"].clone()) {
            if private {
                times.pop();
            }
            times.push(people);
        } else if l["action"] == "channel_add" {
            allowed = 1;
        } else if private && times.last() == Some(&vec![]) && !used(from, at.unwrap_or(u64::MAX)) {
            times.pop();
        }
        was = Some(&l["people"]);
    }
    let most = times.len() + allowed;
    (was == Some(&serde_json::json!(c.people))).then_some((times, most))
}

/// Note where the thread was for each channel of `saved`, as it is kept, that was just opened, and
/// which of the messages `placed` in it by then aren't there yet. Runs with `WRITING` held, and
/// only once the channel is kept as open: a line written meanwhile counts as private. If this
/// fails, so does all that follows, until the next save or `written` notes it.
fn note_opened(dir: &Path, project: &str, saved: &mut Saved, placed: &BTreeMap<String, String>) {
    let opened = saved.opened();
    if opened.is_empty() {
        return;
    }
    let noted = end(dir, project, saved, &opened, placed)
        .and_then(|()| Ok(write_json(&file(dir, project)?, saved)?));
    if let Err(e) = noted {
        eprintln!("yoke: where a channel was opened isn't noted yet: {e}");
    }
}

/// End the time each of `channels` was private where the thread is now (`Private::end`).
fn end(
    dir: &Path,
    project: &str,
    saved: &mut Saved,
    channels: &[String],
    placed: &BTreeMap<String, String>,
) -> Result<()> {
    let events = crate::chat::Threads::new(dir).load(project)?;
    let there: BTreeSet<&str> = events.iter().filter_map(says).collect();
    for id in channels {
        let theirs = placed.iter().filter(|(_, c)| *c == id).map(|(m, _)| m);
        let p = saved.private.entry(id.clone()).or_default();
        p.end(events.len(), &there, theirs);
    }
    Ok(())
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

fn view_of(dir: &Path, project: &str, saved: Saved) -> View {
    let since = saved.settled.unwrap_or_default();
    let mut host_only = BTreeMap::new();
    for p in saved.private.values() {
        host_only.extend(p.lost.iter().map(|m| (m.clone(), since)));
        for e in (p.ended.iter()).filter(|e| e.people.as_ref().is_some_and(Vec::is_empty)) {
            let Some(at) = e.unsure else { continue };
            host_only.extend(e.coming.iter().map(|m| (m.clone(), at)));
        }
        if let Some((at, old)) = &p.old {
            for m in old {
                host_only.entry(m.clone()).or_insert(*at);
            }
        }
    }
    View {
        host_only,
        moved: !saved.on_server.is_empty() || crate::project_chat::synced(dir, project),
        unsure: (saved.private.iter())
            .filter(|(_, p)| (p.ended.iter()).any(|e| e.unsure.is_some() && !e.coming.is_empty()))
            .map(|(id, _)| id.clone())
            .collect(),
        channels: std::iter::once(general()).chain(saved.channels).collect(),
        placed: saved.placed,
        threads: saved.threads,
        moves: saved.moves,
    }
}

/// The project's channels, General first.
pub fn view(dir: &Path, project: &str) -> Result<View> {
    Ok(view_of(dir, project, load(dir, project)?))
}

/// What of each of a project's channels was written in private, and the names its threads were given.
#[derive(Default)]
pub struct Written(BTreeMap<String, Private>, pub(crate) Names);

/// One time a channel was private.
pub struct Spell<'a> {
    pub channel: &'a Channel,
    /// Which time, counted from 0: each has a key of its own.
    pub nth: usize,
    /// Who it is for, or was for last, besides the host.
    pub people: &'a [String],
    /// Whether that time is over.
    over: bool,
    /// Everyone it was for from when the line asked about was written until it was over, or until
    /// now: some may have been taken out since.
    pub meant: BTreeSet<&'a str>,
    /// Whether the line asked about was in the thread before then, while the channel was open: it
    /// is everyone's again once that time is over.
    pub was_open: bool,
}

impl<'a> Spell<'a> {
    /// Who may read the line asked about, besides the host: the people it has now, or once that
    /// time is over, all it was meant for.
    pub fn readers(&self) -> BTreeSet<&'a str> {
        match self.over {
            true => self.meant.clone(),
            false => self.people.iter().map(String::as_str).collect(),
        }
    }
}

impl Written {
    /// Whether `e` is a message that was deleted, or an answer to one, which can repeat its words.
    pub fn deleted(&self, e: &crate::chat::Event) -> bool {
        let message = match e {
            crate::chat::Event::Reply { id, .. } | crate::chat::Event::Bot { id, .. } => {
                Some(id.as_str())
            }
            _ => says(e),
        };
        message.is_some_and(|m| self.0.values().any(|p| p.deleted.contains(m)))
    }

    /// Whether `e` is of a message from before `KEPT_SINCE` that is the host's alone (`set_old`).
    pub fn is_old(&self, e: &crate::chat::Event) -> bool {
        message_of(e).is_some_and(|m| self.0.values().any(|p| p.is_old(m)))
    }

    /// With the messages of the whole thread `events` that were written in private, so what
    /// belongs to one is known as private wherever it is in the thread. A message was written
    /// where its first line is: a later one, such as an answer, doesn't change whose it is.
    pub fn through(mut self, view: &View, events: &[crate::chat::Event]) -> Written {
        if self.0.is_empty() {
            return self;
        }
        let mut seen = BTreeSet::new();
        for (at, e) in events.iter().enumerate() {
            let Some(m) = message_of(e) else { continue };
            let Some(p) = view.placed.get(m).and_then(|c| self.0.get_mut(c)) else {
                continue;
            };
            if matches!(e, crate::chat::Event::Cancelled { deleted: true, .. }) {
                p.deleted.insert(m.into());
            }
            if seen.insert(m) && p.noted(m).is_none() {
                if let Some(nth) = p.spanned(at) {
                    p.note(nth, m.into());
                }
            }
        }
        self
    }

    /// The time channel `c` is private now, if it is.
    pub fn now<'a>(&'a self, c: &'a Channel) -> Option<Spell<'a>> {
        let (nth, people) = match (c.people.as_deref(), self.0.get(&c.id)) {
            (None, _) => return None,
            (Some(people), None) => (0, people),
            (_, Some(p)) => (p.since.map(|_| p.ended.len())?, p.people.as_slice()),
        };
        Some(Spell {
            channel: c,
            nth,
            people,
            over: false,
            meant: people.iter().map(String::as_str).collect(),
            was_open: false,
        })
    }

    /// The `nth` time channel `c` was private, or when that isn't known its only one; `UNKNOWN`
    /// when there was more than one. None when it never was.
    pub fn held<'a>(&'a self, c: &'a Channel, nth: Option<usize>) -> Option<Spell<'a>> {
        let Some(p) = self.0.get(&c.id) else {
            return self.now(c);
        };
        let nth = nth.or(p.only()).unwrap_or(UNKNOWN);
        Some(Spell {
            channel: c,
            nth,
            people: p.people(nth),
            over: c.people.is_none() || nth != p.ended.len(),
            meant: p.people(nth).iter().map(String::as_str).collect(),
            was_open: false,
        })
    }
}

/// What of each of the project's channels was written in private. Read after the `View` it is used
/// with: what was private stays in it, so a later one never lacks any.
pub fn written(dir: &Path, project: &str) -> Result<Written> {
    of_settled(settle(dir, project)?)
}

/// What `saved` has of what was written in private, unless `set_old` waits for the chat: who may
/// read what was said before `KEPT_SINCE` isn't known until then.
fn of_settled(saved: Saved) -> Result<Written> {
    if !saved.settled_old {
        return Err(BridgeError::Store("the chat can't be read".into()));
    }
    Ok(Written(saved.private, saved.names))
}

/// The project's channels once what `recover` and `note_opened` find is saved, as far as it can be.
fn settle(dir: &Path, project: &str) -> Result<Saved> {
    let mut saved = load(dir, project)?;
    let settled =
        |saved: &Saved| saved.settled.is_some() && saved.settled_old || saved.channels.is_empty();
    let was = settled(&saved);
    if recover(dir, project, &mut saved)?.is_empty() && saved.opened().is_empty() && was {
        return Ok(saved);
    }
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    let was = settled(&saved);
    let found = !recover(dir, project, &mut saved)?.is_empty();
    if found || (!was && settled(&saved)) {
        // Kept before any key is handed out, so that time has one number from then on.
        write_json(&file(dir, project)?, &saved)?;
    }
    let placed = saved.placed.clone();
    note_opened(dir, project, &mut saved, &placed);
    Ok(saved)
}

/// `written`, for code that must save nothing: where a channel was opened, when that isn't noted
/// yet, is taken to be where the thread is now, and is left for the app to note.
pub fn written_unsaved(dir: &Path, project: &str) -> Result<Written> {
    let mut saved = load(dir, project)?;
    recover(dir, project, &mut saved)?;
    let opened = saved.opened();
    if !opened.is_empty() {
        let placed = saved.placed.clone();
        end(dir, project, &mut saved, &opened, &placed)?;
    }
    of_settled(saved)
}

/// A name as it is kept: its words, single-spaced, without a leading `#`.
fn clean(name: &str) -> String {
    name.trim()
        .trim_start_matches('#')
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn log(dir: &Path, project: &str, line: &impl Serialize) -> Result<()> {
    let text = serde_json::to_string(line).map_err(|e| BridgeError::Failed(e.to_string()))?;
    let path = dir.join(DIR).join(format!("{project}.jsonl"));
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
    log_saved(dir, line.project, line);
}

fn log_saved(dir: &Path, project: &str, line: &impl Serialize) {
    if let Err(e) = log(dir, project, line) {
        eprintln!("yoke: a channel change was saved but not logged: {e}");
    }
}

/// The agents a channel holds, as kept: each name once, in the order given. `None` is every agent.
pub(crate) fn chosen_agents(agents: Option<Vec<String>>) -> Result<Option<Vec<String>>> {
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
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    let channel = new_in(&saved, name, agents, people)?;
    saved.channels.push(channel.clone());
    save(dir, project, &saved)?;
    log_add(dir, project, &channel, by);
    Ok((channel, view_of(dir, project, saved)))
}

/// Put those who had `joined` a removed channel, or everyone (`None`), in channel `id`, just added
/// in its place, as `by`, beside whoever joined it since. The channel, and the channels after it.
pub(crate) fn rejoin(
    dir: &Path,
    project: &str,
    id: &str,
    joined: Option<Vec<String>>,
    by: &str,
) -> Result<(Channel, View)> {
    let joined = chosen_people(joined)?;
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    let Some(channel) = saved.channels.iter_mut().find(|c| c.id == id) else {
        return Err(BridgeError::Invalid("That channel is gone.".into()));
    };
    channel.joined = joined.map(|mut all| {
        for since in channel.joined.take().unwrap_or_default() {
            if !all.contains(&since) {
                all.push(since);
            }
        }
        all
    });
    let channel = channel.clone();
    save(dir, project, &saved)?;
    logged(
        dir,
        &Logged {
            at: crate::chat::now_ms(),
            project,
            action: "channel_put_back",
            channel: &channel.id,
            name: &channel.name,
            by,
            agents: None,
            people: None,
            member: None,
            joined: Some(channel.joined.as_deref()),
            before: None,
            unsure: None,
            undo: "remove the channel while nothing was sent in it",
        },
    );
    Ok((channel, view_of(dir, project, saved)))
}

/// The channel `add` would add to `project`, or why it can't be. Nothing is kept.
pub(crate) fn draft(
    dir: &Path,
    project: &str,
    name: &str,
    agents: Option<Vec<String>>,
    people: Option<Vec<String>>,
) -> Result<Channel> {
    new_in(&load(dir, project)?, name, agents, people)
}

fn new_in(
    saved: &Saved,
    name: &str,
    agents: Option<Vec<String>>,
    people: Option<Vec<String>>,
) -> Result<Channel> {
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
    Ok(Channel {
        id: crate::store::new_id(),
        name,
        at: crate::chat::now_ms(),
        agents,
        // A new channel, once public, starts with only the host in it; the others join it.
        joined: Some(Vec::new()),
        people,
    })
}

fn log_add(dir: &Path, project: &str, channel: &Channel, by: &str) {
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
            joined: None,
            before: None,
            unsure: None,
            undo: "remove the channel while nothing was sent in it",
        },
    );
}

/// Record `channel`, just added on the project's server under its id, as `by`. The channels after
/// it.
pub(crate) fn add_made(dir: &Path, project: &str, channel: &Channel, by: &str) -> Result<View> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    // A read of the server's list may have brought it already.
    if !saved.channels.iter().any(|c| c.id == channel.id) {
        saved.channels.push(channel.clone());
    }
    saved
        .on_server
        .insert(channel.id.clone(), channel.id.clone());
    save(dir, project, &saved)?;
    log_add(dir, project, channel, by);
    Ok(view_of(dir, project, saved))
}

/// Each channel's id on the project's server, by its id here, for those that are there.
pub(crate) fn on_server(dir: &Path, project: &str) -> Result<BTreeMap<String, String>> {
    Ok(load(dir, project)?.on_server)
}

/// The channels of `project` that aren't on its server, but for those it won't take.
pub(crate) fn not_on_server(dir: &Path, project: &str) -> Result<Vec<Channel>> {
    let mut saved = load(dir, project)?;
    let (there, refused) = (saved.on_server, saved.refused);
    (saved.channels).retain(|c| !there.contains_key(&c.id) && !refused.contains(&c.id));
    Ok(saved.channels)
}

/// Channel `id` as it is now, and the id its adding to the server is asked under, kept before it is
/// asked so a try whose answer was lost, or one made at the same time, adds it once. None when
/// there is nothing to add any more: it is gone, there already, or refused. `used` is an id
/// someone else had, which another then takes the place of.
pub(crate) fn asked_as(
    dir: &Path,
    project: &str,
    id: &str,
    used: Option<&str>,
) -> Result<Option<(Channel, String)>> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    let Some(channel) = saved.channels.iter().find(|c| c.id == id).cloned() else {
        return Ok(None);
    };
    if saved.on_server.contains_key(id) || saved.refused.contains(id) {
        return Ok(None);
    }
    if let Some(asked) = saved.asked.get(id).filter(|a| used != Some(a.as_str())) {
        return Ok(Some((channel, asked.clone())));
    }
    let asked = crate::store::new_id();
    saved.asked.insert(id.into(), asked.clone());
    save(dir, project, &saved)?;
    Ok(Some((channel, asked)))
}

/// Whether any of the project's channels is on its server, or may be: one whose adding was asked
/// for and not answered.
pub(crate) fn any_there(dir: &Path, project: &str) -> Result<bool> {
    let saved = load(dir, project)?;
    Ok(!saved.on_server.is_empty() || !saved.asked.is_empty())
}

/// Record that the server won't take channel `id`.
pub(crate) fn refused_there(dir: &Path, project: &str, id: &str) -> Result<()> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    // Another add of it, made at the same time, may have been taken.
    if saved.on_server.contains_key(id) {
        return Ok(());
    }
    saved.asked.remove(id);
    saved.refused.insert(id.into());
    save(dir, project, &saved)
}

/// Whether the server won't take channel `id`.
pub(crate) fn is_refused(dir: &Path, project: &str, id: &str) -> Result<bool> {
    Ok(load(dir, project)?.refused.contains(id))
}

/// The channels whose adding to the server was asked for and isn't recorded as answered.
pub(crate) fn unanswered(dir: &Path, project: &str) -> Result<Vec<String>> {
    Ok(load(dir, project)?.asked.into_keys().collect())
}

/// Record that channel `id`, whose adding was asked under `asked`, is `server_id` on the project's
/// server. An answer to an earlier asking is left out: the channel may be there anew since.
pub(crate) fn now_on_server(
    dir: &Path,
    project: &str,
    id: &str,
    asked: &str,
    server_id: &str,
) -> Result<()> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    if saved.asked.get(id).map(String::as_str) != Some(asked) {
        return Ok(());
    }
    saved.asked.remove(id);
    // Not one the host removed meanwhile.
    if saved.channels.iter().any(|c| c.id == id) {
        saved.on_server.insert(id.into(), server_id.into());
    }
    save(dir, project, &saved)
}

/// The project's channels as they were when its server was asked for its own.
#[derive(PartialEq)]
pub(crate) struct Known(Vec<Channel>, BTreeMap<String, String>);

impl Known {
    /// Whether a channel that was on the server isn't in `listed`.
    pub(crate) fn misses(&self, listed: &[Listed]) -> bool {
        (self.1.values()).any(|there| !listed.iter().any(|l| l.id == *there))
    }
}

/// What `take` made of the server's list.
#[derive(Debug, PartialEq)]
pub(crate) enum Took {
    All,
    /// All of it, and a channel that is gone there still has messages here: it has to be added
    /// there again.
    Lost,
    /// Nothing: the channels here changed since the server was asked, one it lists may be one
    /// whose adding isn't recorded here yet, or one with messages here is being removed there.
    Stale,
}

pub(crate) fn known(dir: &Path, project: &str) -> Result<Known> {
    let saved = load(dir, project)?;
    Ok(Known(saved.channels, saved.on_server))
}

/// Make the project's channels what its server lists: names, agents and people are the server's,
/// and one added there is added here. One the server no longer has goes, unless a message here
/// is in it: that message would then read as said in General, for everyone. It is kept, as one
/// that isn't on the server when `lists_all`, that is when the server lists this person every
/// private channel. To anyone else it may still be there, made private without them.
pub(crate) fn take(
    dir: &Path,
    project: &str,
    known: &Known,
    listed: &[Listed],
    lists_all: bool,
) -> Result<Took> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let before = load(dir, project)?;
    if (&before.channels, &before.on_server) != (&known.0, &known.1) {
        return Ok(Took::Stale);
    }
    let mut saved = before.clone();
    let unknown = |l: &Listed| {
        l.id != GENERAL
            && !saved.on_server.values().any(|there| *there == l.id)
            && !saved.channels.iter().any(|c| c.id == l.id)
    };
    if !saved.asked.is_empty() && listed.iter().any(unknown) {
        return Ok(Took::Stale);
    }
    for l in listed.iter().filter(|l| l.id != GENERAL) {
        let id = (saved.on_server.iter())
            .find(|(_, there)| **there == l.id)
            .map_or_else(|| l.id.clone(), |(here, _)| here.clone());
        saved.on_server.insert(id.clone(), l.id.clone());
        let at = match saved.channels.iter().position(|c| c.id == id) {
            Some(at) => at,
            None => {
                saved.channels.push(Channel {
                    id,
                    name: String::new(),
                    at: crate::chat::now_ms(),
                    agents: None,
                    people: None,
                    // As one added here: only the host is in it until the others join.
                    joined: Some(Vec::new()),
                });
                saved.channels.len() - 1
            }
        };
        let c = &mut saved.channels[at];
        c.name.clone_from(&l.name);
        c.agents.clone_from(&l.agents);
        c.make_for(l.people.clone());
    }
    let (used, gone): (Vec<String>, Vec<String>) = (saved.on_server.iter())
        .filter(|(_, there)| !listed.iter().any(|l| l.id == **there))
        .map(|(here, _)| here.clone())
        .partition(|here| saved.placed.values().any(|c| c == here));
    let lost = if lists_all { used } else { Vec::new() };
    if lost.iter().any(|id| Removing::has(dir, project, id)) {
        return Ok(Took::Stale);
    }
    for c in saved.channels.iter().filter(|c| gone.contains(&c.id)) {
        Removing::taken(dir, project, c);
    }
    saved.channels.retain(|c| !gone.contains(&c.id));
    (saved.on_server).retain(|here, _| !gone.contains(here) && !lost.contains(here));
    if !gone.is_empty() {
        // There may be room for the others now.
        saved.refused.clear();
    }
    if saved != before {
        save(dir, project, &saved)?;
    }
    for c in saved.channels.iter().filter(|c| lost.contains(&c.id)) {
        log_add_again(dir, project, c);
    }
    Ok(if lost.is_empty() {
        Took::All
    } else {
        Took::Lost
    })
}

/// Undo of `add`: remove channel `id` from `project`, as `by`, if nothing was sent in it.
pub fn remove(dir: &Path, project: &str, id: &str, by: &str) -> Result<View> {
    Ok(remove_from(dir, project, id, by, None, None)?.0)
}

/// `remove`, with the channel as it `was` when the removal began: once the project's server has
/// removed it, as `there`, the pass may take it out before it is removed here. The channels after
/// it, and the one removed, which an Undo adds again.
pub fn remove_from(
    dir: &Path,
    project: &str,
    id: &str,
    by: &str,
    was: Option<Was>,
    there: Option<&str>,
) -> Result<(View, Channel)> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    changes_here(&saved, id, was.as_ref())?;
    let Some(at) = saved.channels.iter().position(|c| c.id == id) else {
        let Some(was) = was else {
            return Err(BridgeError::Invalid("That channel is already gone.".into()));
        };
        let mut channel = was.there.unwrap_or(was.here);
        if let Some(joined) = Removing::joined_last(dir, project, id) {
            channel.joined = joined;
        }
        log_removed(dir, project, &channel, by);
        return Ok((view_of(dir, project, saved), channel));
    };
    if saved.placed.values().any(|c| c == id) {
        // A message was sent in it while its server removed it: it is added there again. The pass
        // has left that to this (`Removing`).
        if there.is_some() && saved.on_server.get(id).map(String::as_str) == there {
            saved.on_server.remove(id);
            // As the server had it: someone taken out there isn't let back in.
            // Who joined it is known only here, so that stays.
            if let Some(there) = was.and_then(|w| w.there) {
                let channel = &mut saved.channels[at];
                channel.name = there.name;
                channel.agents = there.agents;
                channel.make_for(there.people);
            }
            save(dir, project, &saved)?;
            log_add_again(dir, project, &saved.channels[at]);
        }
        return Err(BridgeError::Invalid(format!(
            "Messages were sent in {}, so it stays.",
            saved.channels[at].name
        )));
    }
    let channel = saved.channels.remove(at);
    saved.on_server.remove(id);
    saved.asked.remove(id);
    // There may be room for the others now.
    saved.refused.clear();
    save(dir, project, &saved)?;
    let channel = match was.and_then(|w| w.there) {
        // Who joined it is known only here, and may have changed while the server was asked.
        Some(there) => Channel {
            joined: channel.joined,
            ..there
        },
        None => channel,
    };
    log_removed(dir, project, &channel, by);
    Ok((view_of(dir, project, saved), channel))
}

/// Refuses a change to channel `id` made here alone, when the pass has put it on the project's
/// server, or asked to, since the change began.
fn changes_here(saved: &Saved, id: &str, was: Option<&Was>) -> Result<()> {
    if was.is_none() && (saved.on_server.contains_key(id) || saved.asked.contains_key(id)) {
        return Err(BridgeError::Refused(
            "The channel was just put on the project server, so nothing was changed. Try again."
                .into(),
        ));
    }
    Ok(())
}

/// Refuses a change made to a channel on the project's server as `there`, when `id` isn't that one
/// any more: it was removed there since, and put back as it was here, without the change.
fn still_there(saved: &Saved, id: &str, there: Option<&str>) -> Result<()> {
    if there.is_some() && saved.on_server.get(id).map(String::as_str) != there {
        return Err(BridgeError::Refused(
            "Someone removed this channel on the project server while you changed it, so the \
             change wasn't kept. Try again."
                .into(),
        ));
    }
    Ok(())
}

/// Log that `channel`, removed on the project's server, is to be added there again for the messages
/// in it. The server may yet refuse it.
fn log_add_again(dir: &Path, project: &str, channel: &Channel) {
    logged(
        dir,
        &Logged {
            at: crate::chat::now_ms(),
            project,
            action: "channel_add_again",
            channel: &channel.id,
            name: &channel.name,
            by: "Yoke",
            agents: channel.agents.as_deref().map(Some),
            people: Some(channel.people.as_deref()),
            member: None,
            joined: None,
            before: None,
            unsure: None,
            undo:
                "none: messages were sent in the channel, so Yoke asks the server to add it again",
        },
    );
}

fn log_removed(dir: &Path, project: &str, channel: &Channel, by: &str) {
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
            people: Some(channel.people.as_deref()),
            member: None,
            joined: None,
            before: None,
            unsure: None,
            undo: UNDO_REMOVE,
        },
    );
}

const UNDO_REMOVE: &str = "add a channel of the same name for the same people and agents again";

/// A change asked of the project's server that may have been made: what `log_unsure` logs.
pub(crate) enum Asked<'a> {
    Add,
    /// The people it had before.
    People(Option<&'a [String]>),
    /// The agents it had before.
    Agents(Option<&'a [String]>),
    Remove,
}

/// Log that `by` asked the project's server for a change which would leave `channel` as it is here
/// (or remove it), and that nobody knows whether it was made.
pub(crate) fn log_unsure(dir: &Path, project: &str, channel: &Channel, asked: Asked, by: &str) {
    let chosen = channel.agents.as_deref().map(Some);
    let (action, agents, people, before, undo) = match asked {
        Asked::Add => (
            "channel_add",
            chosen,
            Some(channel.people.as_deref()),
            None,
            "if it was made: remove the channel while nothing was sent in it",
        ),
        Asked::People(before) => (
            "channel_people",
            None,
            Some(channel.people.as_deref()),
            Some(before),
            if before.is_none() && channel.people.is_some() {
                "none: a private channel on the project server stays private"
            } else {
                "if it was made: set who the channel is for back to before"
            },
        ),
        Asked::Agents(before) => (
            "channel_agents",
            Some(channel.agents.as_deref()),
            None,
            Some(before),
            "if it was made: set the agents the channel holds back to before",
        ),
        Asked::Remove => (
            "channel_remove",
            chosen,
            Some(channel.people.as_deref()),
            None,
            "if it was made: add a channel of the same name for the same people and agents again",
        ),
    };
    logged(
        dir,
        &Logged {
            at: crate::chat::now_ms(),
            project,
            action,
            channel: &channel.id,
            name: &channel.name,
            by,
            agents,
            people,
            member: None,
            joined: None,
            before,
            unsure: Some("the project server's answer was lost, so this may not have been made"),
            undo,
        },
    );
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
    set_people_from(dir, project, id, people, by, None, None)
}

/// `set_people`, with the channel as it `was` when the change began: once the project's server has
/// changed it, as `there`, the pass may read it back before it is set here.
pub fn set_people_from(
    dir: &Path,
    project: &str,
    id: &str,
    people: Option<Vec<String>>,
    by: &str,
    was: Option<Was>,
    there: Option<&str>,
) -> Result<(View, Option<Vec<String>>)> {
    if id == GENERAL {
        return Err(BridgeError::Invalid(
            "General is for everyone in the project.".into(),
        ));
    }
    let people = chosen_people(people)?;
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    changes_here(&saved, id, was.as_ref())?;
    let Some(at) = saved.channels.iter().position(|c| c.id == id) else {
        return Err(BridgeError::Invalid("That channel is gone.".into()));
    };
    still_there(&saved, id, there)?;
    let channel = &mut saved.channels[at];
    let had = channel.people.clone();
    // Read back already, as this change or as a newer one, it is left as it was read.
    if (was.as_ref()).is_none_or(|w| channel.people == w.here.people) {
        channel.make_for(people.clone());
    }
    let mut channel = channel.clone();
    save(dir, project, &saved)?;
    channel.people = people;
    let before = was.map_or(had, |w| w.there.unwrap_or(w.here).people);
    let stays = before.is_none() && channel.people.is_some() && saved.on_server.contains_key(id);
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
            joined: None,
            before: Some(before.as_deref()),
            unsure: None,
            undo: if stays {
                "none: a private channel on the project server stays private"
            } else {
                "set who the channel is for back to before"
            },
        },
    );
    Ok((view(dir, project)?, before))
}

/// Take `member`, who is out of the project, out of the lists of people that `project`'s channels
/// had before the ones they have now, so nothing from then is theirs if they come back.
pub fn forget_earlier(dir: &Path, project: &str, member: &str) -> Result<()> {
    // A record that is lost is made anew first, or it would name them again.
    settle(dir, project)?;
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    let mut found = false;
    // A list left empty stays: `late` counts them.
    let mut forget = |people: &mut Vec<String>| {
        let had = people.len();
        people.retain(|p| p != member);
        found |= people.len() < had;
    };
    for (id, p) in &mut saved.private {
        let private = (saved.channels.iter()).any(|c| &c.id == id && c.people.is_some());
        // Open with that not noted yet, its last list is an earlier one too.
        if !private {
            forget(&mut p.people);
        }
        for e in &mut p.ended {
            // Emptied, it isn't one that was only allowed for (`allowed_for`).
            if e.to == 0 && (e.people.iter().flatten()).any(|m| m == member) {
                e.earlier.before.push((0, Vec::new()));
            }
            e.people.iter_mut().for_each(&mut forget);
            (e.earlier.before.iter_mut()).for_each(|(_, people)| forget(people));
        }
        (p.earlier.before.iter_mut()).for_each(|(_, people)| forget(people));
    }
    match found {
        true => save(dir, project, &saved),
        false => Ok(()),
    }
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
    set_agents_from(dir, project, id, agents, by, None, None)
}

/// `set_agents`, with the channel as it `was` when the change began: once the project's server has
/// changed it, as `there`, the pass may read it back before it is set here.
pub fn set_agents_from(
    dir: &Path,
    project: &str,
    id: &str,
    agents: Option<Vec<String>>,
    by: &str,
    was: Option<Was>,
    there: Option<&str>,
) -> Result<(View, Option<Vec<String>>)> {
    if id == GENERAL {
        return Err(BridgeError::Invalid("General holds every agent.".into()));
    }
    let agents = chosen_agents(agents)?;
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    changes_here(&saved, id, was.as_ref())?;
    let Some(at) = saved.channels.iter().position(|c| c.id == id) else {
        return Err(BridgeError::Invalid("That channel is gone.".into()));
    };
    still_there(&saved, id, there)?;
    let channel = &mut saved.channels[at];
    let had = channel.agents.clone();
    // Read back already, as this change or as a newer one, it is left as it was read.
    if (was.as_ref()).is_none_or(|w| channel.agents == w.here.agents) {
        channel.agents.clone_from(&agents);
    }
    let mut channel = channel.clone();
    save(dir, project, &saved)?;
    channel.agents = agents;
    let before = was.map_or(had, |w| w.there.unwrap_or(w.here).agents);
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
            joined: None,
            before: Some(before.as_deref()),
            unsure: None,
            undo: "set the agents the channel holds back to before",
        },
    );
    Ok((view_of(dir, project, saved), before))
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
            Ok(view_of(dir, project, saved))
        } else {
            Err(BridgeError::Invalid(
                "Everyone in the project is in that channel.".into(),
            ))
        };
    };
    let was_in = joined.iter().any(|m| m == member);
    if was_in == join {
        return Ok(view_of(dir, project, saved));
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
            joined: None,
            before: None,
            unsure: None,
            undo: if join {
                "leave the channel"
            } else {
                "join the channel again"
            },
        },
    );
    Ok(view_of(dir, project, saved))
}

/// Name the thread under message `root` of `project`, as `by`; blank takes the given name off, so
/// the one from its answers shows again. The channels after it, and the name it had been given
/// before, which its `undo` sets back, with the readers it had.
pub fn name_thread(
    dir: &Path,
    project: &str,
    root: &str,
    name: &str,
    by: &str,
    undo: bool,
) -> Result<(View, Option<String>)> {
    name_thread_from(dir, project, root, name, by, undo, None)
}

/// A thread's name as it is kept: its words, single-spaced, without characters that don't show.
pub(crate) fn clean_thread(name: &str) -> String {
    let seen = name.replace(crate::chat::invisible, " ");
    seen.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// `name_thread`, for an invited `asker`: their member id, and what the thread's name was in their
/// window (blank for none). Their ask takes a moment to come, and must not undo a newer name, so it
/// is done only while that is still the name they can read. One that already has it changes nothing,
/// so it can be asked again and leaves nothing to undo. The name before is the one they could read:
/// neither it nor a refusal tells of one they can't.
pub fn name_thread_from(
    dir: &Path,
    project: &str,
    root: &str,
    name: &str,
    by: &str,
    undo: bool,
    asker: Option<(&str, &str)>,
) -> Result<(View, Option<String>)> {
    // Any id a reply can quote (`decodeReply` in src/replyLogic.ts), as a thread can hang from it.
    let known = |c: char| c.is_ascii_alphanumeric() || "_.-".contains(c);
    if root.is_empty() || root.len() > 128 || !root.chars().all(known) {
        return Err(BridgeError::Invalid("That thread is gone.".into()));
    }
    let name = clean_thread(name);
    if name.chars().count() > MAX_THREAD_NAME {
        return Err(BridgeError::Invalid(format!(
            "A thread's name can be at most {MAX_THREAD_NAME} characters."
        )));
    }
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    let now = saved.placed.get(root).and_then(|c| saved.list_now(c));
    let mut answer = None;
    if let Some((member, was)) = asker {
        let view = view_of(dir, project, saved.clone());
        let channels = shared_with(&view, member, |_| true);
        let mut names = saved.names.get(root).cloned().unwrap_or_default();
        let mut all = Written(saved.private.clone(), Names::new());
        let mut read = |names: &[_]| {
            all.1.insert(root.into(), names.to_vec());
            let mut shared = threads_shared(&view, &all, &channels, member);
            shared.remove(root).unwrap_or_default()
        };
        let seen = read(&names);
        let before = Some(seen.clone()).filter(|n| !n.is_empty());
        if seen == name {
            return Ok((view, before));
        }
        if undo {
            // Only the name they gave: one under it that they can't read stays the host's.
            if let Some(at) = names.iter().rposition(|(n, _)| *n == seen) {
                names.remove(at);
            }
        }
        if seen != clean_thread(was) || (undo && read(&names) != name) {
            return Err(BridgeError::Invalid(THREAD_RENAMED.into()));
        }
        saved.names.insert(root.into(), names);
        answer = Some(before);
    }
    let names = saved.names.entry(root.into()).or_default();
    if asker.is_none() && undo {
        match names.iter().rposition(|(n, _)| *n == name) {
            Some(at) => names.truncate(at + 1),
            // The first name undone: the thread had none.
            None if name.is_empty() => names.clear(),
            // Another Undo dropped it, and with it who could read it: the host's only.
            None => {
                names.pop();
                names.push((name.clone(), Some((UNKNOWN, 0))));
            }
        }
    } else if !undo {
        names.push((name.clone(), now));
    }
    let name = names.last().map_or(String::new(), |(n, _)| n.clone());
    let before = if name.is_empty() {
        saved.threads.remove(root)
    } else {
        saved.threads.insert(root.into(), name.clone())
    };
    save(dir, project, &saved)?;
    let line = serde_json::json!({
        "at": crate::chat::now_ms(),
        "project": project,
        "action": "thread_name",
        "thread": root,
        "name": name,
        "before": before,
        "by": by,
        "undo": "set the thread's name back to before",
    });
    log_saved(dir, project, &line);
    Ok((view_of(dir, project, saved), answer.unwrap_or(before)))
}

/// The last name `member` may read of each thread in General and the channels visible now; the room
/// also filters private history.
pub fn threads_shared(
    view: &View,
    written: &Written,
    channels: &[Channel],
    member: &str,
) -> BTreeMap<String, String> {
    (written.1.iter().rev())
        .filter_map(|(root, names)| {
            let at = view.placed.get(root);
            let channel = at.and_then(|at| channels.iter().find(|c| &c.id == at));
            if at.is_some() && channel.is_none() {
                return None;
            }
            let reads = |(nth, list): (usize, usize)| {
                let private = channel.and_then(|c| Some((c, written.0.get(&c.id)?)));
                private.is_some_and(|(channel, p)| {
                    if p.is_old(root) {
                        return false;
                    }
                    let (people, meant) = (p.people(nth), p.people_from(nth, list));
                    let over = channel.people.is_none() || nth != p.ended.len();
                    let spell = Spell {
                        channel,
                        nth,
                        people,
                        over,
                        meant,
                        was_open: false,
                    };
                    spell.readers().contains(member)
                })
            };
            let (name, _) = names.iter().rfind(|(_, given)| given.is_none_or(reads))?;
            (!name.is_empty()).then(|| (root.clone(), name.clone()))
        })
        .take(MAX_SHARED_THREADS)
        .collect()
}

/// Whether channel `id` may have been private with no one knowing when: its record was made anew
/// (`recover`), or the room's keys can't be read or are of more times than `saved` says, or its log
/// lacks its adding, can't be read, or has it turn private or open more often than that.
pub(crate) fn may_have_been_private(dir: &Path, project: &str, id: &str) -> bool {
    load(dir, project).map_or(true, |saved| past_unknown(dir, &saved, project, id))
}

/// `may_have_been_private`, as `saved` has it.
fn past_unknown(dir: &Path, saved: &Saved, project: &str, id: &str) -> bool {
    let p = saved.private.get(id);
    let made = p.is_some_and(|p| p.ended.iter().any(|e| e.unsure.is_some()));
    let times = p.map_or(0, |p| p.ended.len() + usize::from(p.since.is_some()));
    let keyed = crate::room::keyed(dir, project).map(|k| k.get(id).copied().unwrap_or(0));
    if made || keyed.map_or(true, |keyed| keyed > times) {
        return true;
    }
    let read = || -> Option<bool> {
        let log = std::fs::read_to_string(file(dir, project).ok()?.with_extension("jsonl")).ok()?;
        let (mut added, mut turned) = (false, 0);
        for line in log.lines() {
            let l: serde_json::Value = serde_json::from_str(line).ok()?;
            let add = l["action"] == "channel_add";
            if l["channel"] == *id && (add || l["action"] == "channel_people") {
                added |= add;
                turned += usize::from(l["people"].is_array() != l["before"].is_array());
            }
        }
        let known = saved.private.get(id).map_or(0, |p| {
            let times = p.ended.iter().filter(|e| !e.allowed_for()).count();
            2 * times + usize::from(p.since.is_some())
        });
        Some(!added || turned > known)
    };
    read().unwrap_or(true)
}

/// Move `thread`, the messages of the thread under `root` among `events`, to channel `to` of
/// `project`, as `by`: the channels after it, and the one it was in, which the Undo moves it back
/// to. Only what everyone in the project can read moves, and only to where they all still can.
/// `working` is who each message still waiting for its answer went to (`Channel::refusal`).
pub(crate) fn move_messages(
    dir: &Path,
    project: &str,
    events: &[crate::chat::Event],
    (root, thread): (&str, &BTreeSet<String>),
    to: &str,
    working: &[Option<&str>],
    by: &str,
) -> Result<(View, String)> {
    let refused = |why: String| Err(BridgeError::Invalid(why));
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    let before = view_of(dir, project, saved.clone());
    let from = (before.placed.get(root)).map_or(GENERAL.into(), String::clone);
    let Some(channel) = before.channels.iter().find(|c| c.id == to) else {
        return refused("That channel is gone. Choose another one.".into());
    };
    if from == to {
        return refused(format!("That thread is already in {}.", channel.name));
    }
    if working.iter().any(|cook| channel.refusal(*cook).is_some()) {
        return refused(format!(
            "An agent that isn't in {} is still working on this thread. Move it once it has answered.",
            channel.name
        ));
    }
    let nth = saved.moves.values().max().map_or(1, |n| n + 1);
    for m in thread {
        if to == GENERAL {
            saved.placed.remove(m);
        } else {
            saved.placed.insert(m.clone(), to.into());
        }
        saved.moves.insert(m.clone(), nth);
    }
    if saved.moves.len() > MAX_MOVED {
        return refused("Too many messages in this project have been moved to move more.".into());
    }
    let after = view_of(dir, project, saved.clone());
    // A post counts by its own id as well as its message's, until it is moved itself: from then on it
    // goes by the channel it is in.
    let own = |e| shown_by(e).filter(|m| !before.moves.contains_key(*m));
    let theirs = |m: &str| thread.contains(m);
    let moves = |e| message_of(e).is_some_and(theirs) || own(e).is_some_and(theirs);
    let private = |view: &View| {
        let written = Written(saved.private.clone(), Names::new()).through(view, events);
        (events.iter().enumerate())
            .any(|(at, e)| moves(e) && private_at(view, &written, at, e).is_some())
    };
    let unsure = |c: &Channel| {
        let private = || c.people.is_some() || past_unknown(dir, &saved, project, &c.id);
        (c.id == from || c.id == to) && c.id != GENERAL && private()
    };
    // Whose a name is goes by a time its channel was private, which means nothing in another one.
    let named = (thread.iter()).any(|m| named_in_private(&saved.names, m));
    if named || before.channels.iter().any(unsure) || private(&before) || private(&after) {
        return refused(format!(
            "Yoke can't move this to {}. It can't move messages into or out of a channel that is private or may once have been, messages written while either channel was private, or a thread that was named while its channel was private.",
            channel.name
        ));
    }
    save(dir, project, &saved)?;
    let line = serde_json::json!({
        "at": crate::chat::now_ms(),
        "project": project,
        "action": "thread_move",
        "thread": root,
        "from": from,
        "to": to,
        "by": by,
        "undo": "move the thread back to the channel it was in",
    });
    log_saved(dir, project, &line);
    Ok((after, from))
}

/// The id that says where `e` is shown: a post's own, Yoke's note about a message among them, and
/// for the rest its message's (`message_of`).
pub(crate) fn shown_by(e: &crate::chat::Event) -> Option<&str> {
    match e {
        crate::chat::Event::Posted { id, .. } => Some(id),
        _ => message_of(e),
    }
}

/// Place each of `answers`, a message about to be written and the one it answers, where that one
/// is, if it was moved: its writer may have had it in the channel it was in before. What is written
/// in a private channel stays there, for its people alone.
pub(crate) fn follow(dir: &Path, project: &str, answers: &[(&str, String)]) -> Result<()> {
    if answers.is_empty() {
        return Ok(());
    }
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(dir, project)?;
    if !answers.iter().any(|(_, of)| saved.moves.contains_key(of)) {
        return Ok(());
    }
    // Without the room's keys, a lost record can't tell what is private.
    crate::room::keyed(dir, project)?;
    recover(dir, project, &mut saved)?;
    let was = saved.placed.clone();
    for (message, of) in answers {
        let private = (saved.placed.get(*message))
            .and_then(|c| saved.private.get(c))
            .is_some_and(|p| p.since.is_some() || p.wrote(message).is_some());
        if private || !saved.moves.contains_key(of) {
            continue;
        }
        match saved.placed.get(of).cloned() {
            Some(at) => saved.placed.insert(message.to_string(), at),
            None => saved.placed.remove(*message),
        };
    }
    if saved.placed == was {
        return Ok(());
    }
    save(dir, project, &saved)
}

/// Whether `channel` is one `project` has, General included.
pub fn has(dir: &Path, project: &str, channel: &str) -> Result<bool> {
    Ok(channel == GENERAL || load(dir, project)?.channels.iter().any(|c| c.id == channel))
}

impl Channel {
    /// Make it for `people` (everyone when `None`). Turning public, its people stay in it, beside
    /// whoever had joined before it was private.
    fn make_for(&mut self, people: Option<Vec<String>>) {
        let before = std::mem::replace(&mut self.people, people);
        if let (Some(was), None, Some(joined)) = (before, &self.people, &mut self.joined) {
            for p in was {
                if !joined.contains(&p) {
                    joined.push(p);
                }
            }
        }
    }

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
    View {
        threads: BTreeMap::new(),
        channels: std::iter::once(general())
            .chain(channels.iter().cloned())
            .collect(),
        placed,
        moved: false,
        moves: BTreeMap::new(),
        host_only: BTreeMap::new(),
        unsure: Vec::new(),
    }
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
    place_in(dir, project, message, channel, None)
}

/// `place`, for a post of its own that answers message `to` of the whole thread `events`: when that
/// was written in private, the post is for who a reply to it now would be for.
pub fn place_answer(
    dir: &Path,
    project: &str,
    message: &str,
    channel: &str,
    to: &str,
    events: &[crate::chat::Event],
) -> Result<()> {
    let view = view(dir, project)?;
    let written = written(dir, project)?.through(&view, events);
    let reply = crate::chat::Event::Reply {
        id: to.into(),
        at: 0,
        file: String::new(),
        seq: None,
        is_final: true,
        text: String::new(),
        from: None,
    };
    let private = private_at(&view, &written, events.len(), &reply);
    let nth = private.filter(|s| s.channel.id == channel).map(|s| s.nth);
    place_in(dir, project, message, channel, nth)
}

/// `place`, for a message of the `nth` time `channel` was private, if of one.
fn place_in(
    dir: &Path,
    project: &str,
    message: &str,
    channel: &str,
    nth: Option<usize>,
) -> Result<()> {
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
    if let Some(nth) = nth {
        let p = saved.private.entry(channel.into()).or_default();
        p.note(nth, message.into());
    }
    save(dir, project, &saved)
}

/// The time its channel was private that `e`, line `at` of the thread, belongs to, whose people
/// alone may read it: the one its message was written in, else the one it was written in itself.
/// None when it is everyone's. Needs a `written` that has been `through` the thread.
pub fn private_at<'a>(
    view: &'a View,
    written: &'a Written,
    at: usize,
    e: &crate::chat::Event,
) -> Option<Spell<'a>> {
    let channel = added_of(view, e)?;
    let of = |p: &'a Private| {
        let m = message_of(e)?;
        // A deletion holds only the message's id, and is for those who may have the message.
        let known = match e {
            crate::chat::Event::Cancelled { deleted: true, .. } => p.noted(m),
            _ => p.wrote(m),
        };
        let mut nth = known.or_else(|| p.spanned(at))?;
        // Whose own time isn't known may be of the one that was on when that was found, which goes on
        // from line 0. An answer to it is for those of both, and of the time it was written in: under
        // the one whose people were all in the others, or for no one.
        if p.ended.get(nth).is_some_and(|t| t.unsure.is_some()) && says(e).is_none() {
            let next = (p.ended.get(nth + 1)).map_or(p.since, |t| Some(t.from));
            let on = next.filter(|from| *from == 0).map(|_| nth + 1);
            for other in on.into_iter().chain(p.spanned(at)) {
                let theirs = p.meant(nth, at, e);
                let in_other = |m: &&str| p.people(other).iter().any(|o| o == m);
                if !theirs.iter().all(in_other) {
                    let fewer = p.meant(other, at, e).is_subset(&theirs);
                    nth = if fewer { other } else { UNKNOWN };
                }
            }
        }
        Some(Spell {
            channel,
            nth,
            people: p.people(nth),
            // Open with that not noted yet, it is over too.
            over: channel.people.is_none() || nth != p.ended.len(),
            // Deleted, it goes to no one who was taken out before they were sent it.
            meant: match written.deleted(e) {
                true => p.people(nth).iter().map(String::as_str).collect(),
                false => p.meant(nth, at, e),
            },
            was_open: false,
        })
    };
    let kept = written.0.get(&channel.id);
    kept.and_then(of).or_else(|| {
        let now = written.now(channel)?;
        // With nothing kept of when it became private, no line is known to be from before.
        let was_open = kept.is_some();
        Some(Spell { was_open, ..now })
    })
}

/// The message `e` is the words of; none for an answer to one, a change of one, or Yoke's note
/// about one.
fn says(e: &crate::chat::Event) -> Option<&str> {
    use crate::chat::Event;
    match e {
        Event::Bot { role, .. } if role != "me" => None,
        Event::Reply { .. }
        | Event::Cancelled { .. }
        | Event::Reaction { .. }
        | Event::AskedAgain { .. }
        | Event::Delivery { .. }
        | Event::Model { .. } => None,
        Event::Posted { .. } if crate::chat::about_message(e).is_some() => None,
        _ => message_of(e),
    }
}

/// The added channel thread event `e` is in; none for General.
pub fn added_of<'a>(view: &'a View, e: &crate::chat::Event) -> Option<&'a Channel> {
    let placed = view.placed.get(message_of(e)?)?;
    (view.channels.iter()).find(|c| &c.id == placed)
}

/// The message thread event `e` belongs to; something posted unasked is its own, and Yoke's note
/// about a message is that message's.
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
        | Event::AskedAgain { id, .. }
        | Event::Delivery { id, .. }
        | Event::Model { id, .. }
        | Event::AgentChat { id, .. } => Some(id),
        Event::Posted { id, .. } => crate::chat::about_message(e).or(Some(id)),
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

/// `place_new`, for a message that waited since it was written; `private` when `channel` was
/// private then, the `nth` time, so it stays its people's though the channel is open, or for
/// others, by now. When that isn't known, and there was more than one, it is nobody's; one never
/// private is everyone's. Of that time's lists of people it is under the one `list_now` gives.
pub fn place_held(
    dir: &Path,
    project: &str,
    channel: Option<&str>,
    private: bool,
    nth: Option<usize>,
) -> Result<Option<String>> {
    let list = (channel.zip(nth)).and_then(|(c, nth)| list_now(dir, project, c, nth));
    place_held_under(dir, project, channel, private, nth, list)
}

/// `place_held`, under the list that `list` others came before (`private_list`). With none, which
/// one isn't known, and it is for those that time is for last.
pub fn place_held_under(
    dir: &Path,
    project: &str,
    channel: Option<&str>,
    private: bool,
    nth: Option<usize>,
    list: Option<usize>,
) -> Result<Option<String>> {
    let message = place_new(dir, project, channel)?;
    if let (Some(message), Some(channel), true) = (&message, channel, private) {
        let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
        let mut saved = load(dir, project)?;
        if let Some(p) = saved.private.get_mut(channel) {
            let nth = nth.or(p.only()).unwrap_or(UNKNOWN);
            p.note(nth, message.clone());
            p.note_list(nth, message.clone(), list.unwrap_or(UNKNOWN));
            save(dir, project, &saved)?;
        }
    }
    Ok(message)
}

/// The time `channel` is private now, and how many lists of people it had in it before the one it is
/// for; none when it is open to everyone, or gone. What `place_held_under` takes for a message that
/// waits.
pub fn private_list(dir: &Path, project: &str, channel: &str) -> Result<Option<(usize, usize)>> {
    let saved = load(dir, project)?;
    Ok(saved.list_now(channel))
}

/// How many lists of people came before the one `channel` is for now, for a message written the
/// `nth` time it was private: none unless that time still goes on, as who it was for when the
/// message was written isn't known then. Whoever is on the list now or later could read it.
pub fn list_now(dir: &Path, project: &str, channel: &str, nth: usize) -> Option<usize> {
    let (now, list) = private_list(dir, project, channel).ok().flatten()?;
    (now == nth).then_some(list)
}

/// The one time `channel` was private, if there was only one and that can be read. `keyed` when it
/// had keys the first time, so that wasn't only allowed for by `save`.
pub fn only_spell(dir: &Path, project: &str, channel: &str, keyed: bool) -> Option<usize> {
    let written = written(dir, project).ok()?;
    let p = written.0.get(channel)?;
    (p.only()).or((!keyed && p.last() == 1 && p.ended[0].allowed_for()).then_some(1))
}

/// When `channel` was last made private, by its log.
fn made_private(dir: &Path, project: &str, channel: &str) -> Option<u64> {
    let log = std::fs::read_to_string(dir.join(DIR).join(format!("{project}.jsonl"))).ok()?;
    let mut lines = (log.lines().rev()).filter_map(|l| serde_json::from_str(l).ok());
    // Only adding it or changing its people can: a removal, or adding it again on the project's
    // server, says who it was for already, and one marked `unsure` may not have been made.
    let can = |l: &serde_json::Value| {
        l["action"] == "channel_add" || l["action"] == "channel_people" && l["unsure"].is_null()
    };
    let made = |l: &serde_json::Value| can(l) && l["before"].is_null() && l["people"].is_array();
    lines.find(|l: &serde_json::Value| l["channel"] == channel && made(l))?["at"].as_u64()
}

/// Whether what was held in `channel` at `held_at` was written in private, though nothing noted it:
/// it was never known to be open, or was made anew since (`recover`). So when it can't be read.
pub fn always_private(dir: &Path, project: &str, channel: &str, held_at: Option<u64>) -> bool {
    written(dir, project).map_or(true, |w| {
        w.0.get(channel).is_some_and(|p| {
            let unsure = p.ended.iter().filter_map(|e| e.unsure).max();
            let since = || made_private(dir, project, channel);
            let then = |at| since().is_none_or(|since| at >= since);
            (p.since == Some(0) && p.ended.iter().all(Ended::allowed_for))
                && held_at.is_none_or(then)
                || unsure.is_some_and(|by| held_at.is_none_or(|at| at <= by))
        })
    })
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

/// Holds up every change to a channel until it is dropped.
#[cfg(test)]
pub(crate) fn hold_changes() -> std::sync::MutexGuard<'static, ()> {
    WRITING.lock().unwrap_or_else(|e| e.into_inner())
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
    fn a_file_kept_before_earlier_lists_were_reads_as_for_its_last_people() {
        let d = tempfile::tempdir().unwrap();
        let ids = |l: &[&str]| Some(l.iter().map(|m| m.to_string()).collect::<Vec<_>>());
        let (c, _) = add(d.path(), "p1", "Plans", None, ids(&["m1"]), "Ana").unwrap();
        place(d.path(), "p1", "s1", &c.id).unwrap();
        let kept = std::fs::read_to_string(file(d.path(), "p1").unwrap()).unwrap();
        assert!(!kept.contains("\"earlier\""));
        let line = crate::chat::Event::Cancelled {
            id: "s1".into(),
            at: 0,
            deleted: false,
        };
        let who = || {
            let v = view(d.path(), "p1").unwrap();
            let w = written(d.path(), "p1").unwrap();
            let readers = private_at(&v, &w, 0, &line).unwrap().readers();
            let who = readers.into_iter().map(String::from);
            who.collect::<Vec<_>>()
        };
        crate::chat::Threads::new(d.path())
            .add_from_server("p1", std::slice::from_ref(&line))
            .unwrap();
        set_people(d.path(), "p1", &c.id, None, "Ana").unwrap();
        assert_eq!(who(), ["m1"]);
        // Private again for others, and with them changed, it stays the first time's.
        for people in [ids(&["m2"]), ids(&["m3"]), None] {
            set_people(d.path(), "p1", &c.id, people, "Ana").unwrap();
            assert_eq!(who(), ["m1"]);
        }
    }

    #[test]
    fn each_private_time_starts_with_no_earlier_lists_and_one_unknown_is_nobodys() {
        let d = tempfile::tempdir().unwrap();
        let ids = |l: &[&str]| Some(l.iter().map(|m| m.to_string()).collect::<Vec<_>>());
        let (c, _) = add(d.path(), "p1", "Plans", None, ids(&["m1"]), "Ana").unwrap();
        let list = || private_list(d.path(), "p1", &c.id).unwrap();
        let turn = |people| set_people(d.path(), "p1", &c.id, people, "Ana").unwrap();
        assert_eq!(list(), Some((0, 0)));
        turn(ids(&["m2"]));
        assert_eq!(list(), Some((0, 1)));
        turn(None);
        assert_eq!(list(), None);
        turn(ids(&["m3"]));
        assert_eq!(list(), Some((1, 0)));

        // Held in private, no one knows which time, and in the thread as the people change.
        let held = place_held(d.path(), "p1", Some(&c.id), true, None).unwrap();
        let line = crate::chat::Event::Cancelled {
            id: held.unwrap(),
            at: 0,
            deleted: false,
        };
        crate::chat::Threads::new(d.path())
            .add_from_server("p1", std::slice::from_ref(&line))
            .unwrap();
        for people in [ids(&["m4"]), None] {
            turn(people);
            let v = view(d.path(), "p1").unwrap();
            let w = written(d.path(), "p1").unwrap();
            let who = private_at(&v, &w, 0, &line).unwrap();
            assert!(who.readers().is_empty() && who.meant.is_empty());
        }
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
    fn a_time_kept_without_its_people_is_theirs_only_when_they_are_known() {
        let of = |private: &str| {
            let d = tempfile::tempdir().unwrap();
            let file = file(d.path(), "p1").unwrap();
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, format!(r#"{{"private": {{"c": {private}}}}}"#)).unwrap();
            load(d.path(), "p1").unwrap().private["c"].clone()
        };
        let one = of(r#"{"ended": [[1, 3]], "coming": ["x"], "people": ["m1"]}"#);
        assert_eq!(
            (one.spanned(0), one.spanned(2), one.spanned(3)),
            (None, Some(0), None)
        );
        assert_eq!(one.people(0), ["m1"]);
        assert_eq!(one.people(one.wrote("x").unwrap()), ["m1"]);

        let nobody: [String; 0] = [];
        // Private twice, for whom is known only of the last.
        let two = of(r#"{"ended": [[1, 3], [5, 6]], "coming": ["x"], "people": ["m2"]}"#);
        assert_eq!(two.people(0), nobody);
        assert_eq!(two.people(1), ["m2"]);
        assert_eq!(two.people(two.wrote("x").unwrap()), nobody);
        // And private again now.
        let now = of(r#"{"since": 5, "ended": [[1, 3]], "coming": ["x"], "people": ["m2"]}"#);
        assert_eq!(now.people(0), nobody);
        assert_eq!(now.people(now.spanned(5).unwrap()), ["m2"]);
        assert_eq!(now.people(now.wrote("x").unwrap()), nobody);
    }

    #[test]
    fn a_post_that_answers_a_message_of_a_time_made_anew_is_for_no_more_than_a_reply_is() {
        let d = tempfile::tempdir().unwrap();
        let ids = |m: &[&str]| m.iter().map(|m| m.to_string()).collect::<Vec<_>>();
        let (c, _) = add(d.path(), "p1", "Plans", None, Some(ids(&["m1"])), "Ana").unwrap();
        place(d.path(), "p1", "OLD", &c.id).unwrap();
        let path = file(d.path(), "p1").unwrap();
        let mut saved: Saved = read_json(&path).unwrap().unwrap();
        let p = Private {
            since: Some(0),
            ended: vec![Ended {
                people: Some(ids(&["m1", "m2"])),
                coming: ["OLD".to_string()].into(),
                unsure: Some(1),
                ..Ended::default()
            }],
            people: ids(&["m1"]),
            ..Private::default()
        };
        saved.private.insert(c.id.clone(), p);
        write_json(&path, &saved).unwrap();
        place_answer(d.path(), "p1", "POST", &c.id, "OLD", &[]).unwrap();
        let v = view(d.path(), "p1").unwrap();
        let w = written(d.path(), "p1").unwrap();
        let post = crate::chat::Event::Posted {
            id: "POST".into(),
            at: 2,
            file: "1.md".into(),
            text: "more".into(),
            by_concierge: true,
            answers: Some("OLD".into()),
        };
        assert_eq!(private_at(&v, &w, 0, &post).unwrap().people, ["m1"]);
    }

    #[test]
    fn a_channel_opened_while_the_thread_cant_be_read_keeps_its_lines_private_until_it_can() {
        use crate::chat::Event;
        let d = tempfile::tempdir().unwrap();
        let ana = Some(vec!["m1".to_string()]);
        let (c, _) = add(d.path(), "p1", "Plans", None, ana, "Ana").unwrap();
        place(d.path(), "p1", "m1", &c.id).unwrap();
        let answer = |id: &str| Event::Reply {
            id: id.into(),
            at: 0,
            file: "f".into(),
            seq: None,
            is_final: true,
            text: String::new(),
            from: None,
        };
        let private = |at: usize, e: &Event| -> Option<Vec<String>> {
            let v = view(d.path(), "p1").unwrap();
            let w = written(d.path(), "p1").unwrap();
            let readers = private_at(&v, &w, at, e)?.readers();
            Some(readers.into_iter().map(String::from).collect())
        };
        // A folder where the thread's file goes: it can't be read.
        let thread = d.path().join("threads/p1.jsonl");
        std::fs::create_dir_all(&thread).unwrap();
        set_people(d.path(), "p1", &c.id, None, "Ana").unwrap();
        assert_eq!(view(d.path(), "p1").unwrap().channels[1].people, None);
        assert_eq!(private(7, &answer("m1")), Some(vec!["m1".to_string()]));

        // The next read notes it: what was there by then stays private.
        std::fs::remove_dir(&thread).unwrap();
        crate::chat::Threads::new(d.path())
            .add_from_server("p1", &[answer("m1")])
            .unwrap();
        // One that saves nothing says the same, and leaves it to be noted.
        let kept = || std::fs::read(file(d.path(), "p1").unwrap()).unwrap();
        let before = kept();
        let v = view(d.path(), "p1").unwrap();
        let w = written_unsaved(d.path(), "p1").unwrap();
        let people = private_at(&v, &w, 0, &answer("m1")).map(|s| s.people.to_vec());
        assert_eq!(people, Some(vec!["m1".to_string()]));
        assert!(kept() == before);
        assert!(private(0, &answer("m1")).is_some());
        assert!(kept() != before);
        place(d.path(), "p1", "m2", &c.id).unwrap();
        assert!(private(1, &answer("m1")).is_some());
        assert_eq!(private(2, &answer("m2")), None);
        // With its record lost, a late answer is for no one who isn't in the channel by then.
        let mut saved = load(d.path(), "p1").unwrap();
        saved.private.clear();
        write_json(&file(d.path(), "p1").unwrap(), &saved).unwrap();
        for then in [vec![], vec!["m2".into()], vec!["m1".into(), "m2".into()]] {
            set_people(d.path(), "p1", &c.id, Some(then.clone()), "Ana").unwrap();
            let theirs = private(7, &answer("m2")).unwrap();
            assert_eq!(theirs.contains(&"m1".into()), then.len() == 2);
        }
        // So is one that comes once the channel is open again. Those in it each time have it.
        let [sam, bo] = ["m1", "m2"].map(String::from);
        let both = vec![sam.clone(), bo.clone()];
        let [sam, bo] = [vec![sam], vec![bo]];
        for (name, was, then, has) in [
            ("One", &sam, &bo, &vec![]),
            ("Two", &both, &bo, &bo),
            ("Three", &sam, &both, &sam),
        ] {
            let (c, _) = add(d.path(), "p1", name, None, Some(was.clone()), "Ana").unwrap();
            place(d.path(), "p1", "m3", &c.id).unwrap();
            let set = |to| set_people(d.path(), "p1", &c.id, to, "Ana").unwrap();
            set(None);
            set(Some(was.clone()));
            let mut saved = load(d.path(), "p1").unwrap();
            saved.private.clear();
            write_json(&file(d.path(), "p1").unwrap(), &saved).unwrap();
            set(Some(then.clone()));
            set(None);
            assert_eq!(private(8, &answer("m3")).as_ref(), Some(has));
        }
    }

    #[test]
    fn a_message_only_yokes_note_is_there_for_when_its_channel_opens_stays_private() {
        use crate::chat::Event;
        let d = tempfile::tempdir().unwrap();
        let ana = Some(vec!["m1".to_string()]);
        let (c, _) = add(d.path(), "p1", "Plans", None, ana, "Ana").unwrap();
        place(d.path(), "p1", "s1", &c.id).unwrap();
        let note = Event::Posted {
            id: "n1".into(),
            at: 0,
            file: crate::chat::unconfirmed_file("s1"),
            text: crate::chat::unconfirmed_note("Concierge"),
            by_concierge: false,
            answers: None,
        };
        crate::chat::Threads::new(d.path())
            .add_from_server("p1", std::slice::from_ref(&note))
            .unwrap();
        set_people(d.path(), "p1", &c.id, None, "Ana").unwrap();
        let v = view(d.path(), "p1").unwrap();
        let w = written(d.path(), "p1").unwrap();
        // What comes for the message once its channel is open, its own words still not there.
        let cancel = Event::Cancelled {
            id: "s1".into(),
            at: 1,
            deleted: false,
        };
        for (at, e) in [(0, &note), (1, &cancel)] {
            assert_eq!(private_at(&v, &w, at, e).unwrap().people, ["m1"], "{e:?}");
        }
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
    fn with_no_log_only_a_channel_on_the_server_is_known_never_to_have_been_private() {
        let d = tempfile::tempdir().unwrap();
        let add = |name| add(d.path(), "p1", name, None, None, "Ana").unwrap().0.id;
        let (plans, empty) = (add("Plans"), add("Empty"));
        place(d.path(), "p1", "s1", &plans).unwrap();
        std::fs::remove_file(d.path().join("channels/p1.jsonl")).unwrap();
        let mut saved = load(d.path(), "p1").unwrap();
        saved.on_server = [&plans, &empty].map(|id| (id.clone(), id.clone())).into();
        assert!(recover(d.path(), "p1", &mut saved).unwrap().is_empty());
        // One that saves nothing holds the same back, and leaves it to be noted.
        assert_eq!(written_unsaved(d.path(), "p1").unwrap().0.len(), 2);
        assert!(load(d.path(), "p1").unwrap().private.is_empty());
        // The host is told of the one with messages. What waits in either isn't the next time's.
        for id in [&plans, &empty] {
            let (v, _) = set_people(d.path(), "p1", id, Some(vec![]), "Ana").unwrap();
            assert_eq!(v.unsure, std::slice::from_ref(&plans));
            assert_eq!(only_spell(d.path(), "p1", id, false), None);
        }
    }

    #[test]
    fn a_change_the_projects_server_may_not_have_made_leaves_a_channels_record_as_it_is() {
        let ids = |l: &[&str]| Some(l.iter().map(|m| m.to_string()).collect::<Vec<_>>());
        // Who the channel is for now, and who it was asked to be for.
        for (now, asked) in [(None, ids(&["m2"])), (ids(&["m2", "m3"]), None)] {
            let dir = tempfile::tempdir().unwrap();
            let d = dir.path();
            let (c, _) = add(d, "p1", "Plans", None, None, "Ana").unwrap();
            let turn = |people| set_people(d, "p1", &c.id, people, "Ana").unwrap();
            turn(ids(&["m1"]));
            place(d, "p1", "a", &c.id).unwrap();
            let line = crate::chat::Event::Cancelled {
                id: "a".into(),
                at: 1,
                deleted: false,
            };
            let threads = crate::chat::Threads::new(d);
            let lines = std::slice::from_ref(&line);
            threads.add_from_server("p1", lines).unwrap();
            turn(None);
            if now.is_some() {
                turn(now.clone());
            }
            let record = || load(d, "p1").unwrap().private[&c.id].clone();
            let was = record();
            let c = load(d, "p1").unwrap().channels.remove(0);
            let wanted = Channel {
                people: asked,
                ..c.clone()
            };
            log_unsure(d, "p1", &wanted, Asked::People(now.as_deref()), "Ana");
            // Put back on the server as it is, which doesn't say who it was for before.
            log_add_again(d, "p1", &c);
            let (v, w) = (view(d, "p1").unwrap(), written(d, "p1").unwrap());
            let readers = private_at(&v, &w, 0, &line).unwrap().readers();
            assert_eq!(readers, BTreeSet::from(["m1"]), "for {now:?}");
            assert_eq!(record(), was, "for {now:?}");
        }
    }

    #[test]
    fn only_adding_it_or_changing_its_people_dates_a_private_channel() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        let people = Some(vec!["m1".to_string()]);
        let (c, _) = add(d, "p1", "Plans", None, people, "Ana").unwrap();
        let held = crate::chat::now_ms();
        std::thread::sleep(std::time::Duration::from_millis(2));
        assert!(always_private(d, "p1", &c.id, Some(held)));
        log_unsure(d, "p1", &c, Asked::Remove, "Ana");
        assert!(always_private(d, "p1", &c.id, Some(held)), "a removal");
        log_unsure(d, "p1", &c, Asked::People(None), "Ana");
        assert!(always_private(d, "p1", &c.id, Some(held)), "its people");
        log_add_again(d, "p1", &c);
        assert!(always_private(d, "p1", &c.id, Some(held)), "put back");
        // Before it was added, nothing was private in it.
        assert!(!always_private(d, "p1", &c.id, Some(0)));
    }

    #[test]
    fn a_time_for_nobody_is_told_from_one_allowed_for_by_its_messages() {
        // The message said then, which the record lacks, and when its line is from: after, none yet,
        // none yet but its id is new, or before.
        for (then, at) in [("s-0", u64::MAX), ("s-1", 0), ("new", 0), ("s-2", 1)] {
            let d = tempfile::tempdir().unwrap();
            let (c, _) = add(d.path(), "p1", "Plans", None, None, "Ana").unwrap();
            for (says, people) in [("new", Some(vec![])), (then, None), ("new", None)] {
                let says = says.replace("new", &crate::store::new_id());
                place(d.path(), "p1", &says, &c.id).unwrap();
                std::thread::sleep(std::time::Duration::from_millis(2));
                set_people(d.path(), "p1", &c.id, people, "Ana").unwrap();
            }
            let line = crate::chat::Event::Cancelled {
                id: then.into(),
                at,
                deleted: false,
            };
            let threads = crate::chat::Threads::new(d.path());
            let lines = [line].into_iter().filter(|_| at > 0).collect::<Vec<_>>();
            threads.add_from_server("p1", &lines).unwrap();
            let mut saved = load(d.path(), "p1").unwrap();
            let ended = &mut saved.private.get_mut(&c.id).unwrap().ended;
            ended[1].coming.clear();
            let found = recover(d.path(), "p1", &mut saved).unwrap();
            assert_eq!(found.is_empty(), ["s-0", "s-1"].contains(&then), "{then}");
        }
    }

    #[test]
    fn a_public_channel_read_from_the_server_has_only_the_host_in_it_and_keeps_who_joins() {
        let d = tempfile::tempdir().unwrap();
        let read = |people: Option<Vec<String>>| {
            let listed = Listed {
                id: "c1".into(),
                name: "Design".into(),
                agents: None,
                people,
            };
            let now = known(d.path(), "p1").unwrap();
            let took = take(d.path(), "p1", &now, &[listed], true).unwrap();
            assert_eq!(took, Took::All);
            let v = view(d.path(), "p1").unwrap();
            v.channels.into_iter().find(|c| c.id == "c1").unwrap()
        };
        assert!(!read(None).joined_by("m1"), "not in it until they join");
        join(d.path(), "p1", "c1", "m1", "Bo").unwrap();
        // Each later read keeps who joined, through a time as a private channel too.
        assert!(read(None).joined_by("m1"));
        let private = read(Some(vec!["m2".into()]));
        assert!(private.joined_by("m2") && !private.joined_by("m1"));
        let public = read(None);
        assert!(public.joined_by("m1") && public.joined_by("m2") && !public.joined_by("m3"));
    }

    #[test]
    fn a_join_outlasts_an_older_list_and_the_channel_being_put_back_on_the_server() {
        let d = tempfile::tempdir().unwrap();
        let listed = || Listed {
            id: "c1".into(),
            name: "Design".into(),
            agents: None,
            people: None,
        };
        let now = known(d.path(), "p1").unwrap();
        take(d.path(), "p1", &now, &[listed()], true).unwrap();
        // The list was asked for before they joined: it is left, to be asked for again.
        let asked = known(d.path(), "p1").unwrap();
        join(d.path(), "p1", "c1", "m1", "Bo").unwrap();
        let took = take(d.path(), "p1", &asked, &[listed()], true).unwrap();
        assert_eq!(took, Took::Stale);
        // Gone there with a message in it here: it stays to be added again, with who joined.
        place(d.path(), "p1", "msg", "c1").unwrap();
        let now = known(d.path(), "p1").unwrap();
        assert_eq!(take(d.path(), "p1", &now, &[], true).unwrap(), Took::Lost);
        let kept = view(d.path(), "p1").unwrap().channels.pop().unwrap();
        assert_eq!(
            (kept.id.as_str(), kept.joined),
            ("c1", Some(vec!["m1".into()]))
        );
        assert!(written(d.path(), "p1").unwrap().0.is_empty());
    }

    #[test]
    fn someone_out_of_the_project_is_in_none_of_a_channels_lists_but_the_one_it_has_now() {
        let d = tempfile::tempdir().unwrap();
        let sam = |more: &[&str]| -> Vec<String> {
            ["m1"].iter().chain(more).map(|m| m.to_string()).collect()
        };
        let earlier = || Earlier {
            before: vec![(1, sam(&["m3"])), (2, sam(&[]))],
            late: BTreeMap::from([("late".to_string(), 1)]),
        };
        let private = || Private {
            since: Some(9),
            people: sam(&["m2"]),
            ended: vec![Ended {
                from: 0,
                to: 5,
                people: Some(sam(&["m4"])),
                earlier: earlier(),
                ..Ended::default()
            }],
            earlier: earlier(),
            ..Private::default()
        };
        // Plans is private now. Launch was opened, with that not noted yet.
        let (plans, _) = add(d.path(), "p1", "Plans", None, Some(sam(&["m2"])), "Ana").unwrap();
        let (launch, _) = add(d.path(), "p1", "Launch", None, None, "Ana").unwrap();
        let mut saved = load(d.path(), "p1").unwrap();
        saved.private.insert(plans.id.clone(), private());
        saved.private.insert(launch.id.clone(), private());
        let text = serde_json::to_string(&saved).unwrap();
        std::fs::write(file(d.path(), "p1").unwrap(), text).unwrap();

        forget_earlier(d.path(), "p1", "m1").unwrap();
        let saved = load(d.path(), "p1").unwrap();
        let p = &saved.private[&plans.id];
        assert_eq!(p.people, ["m1", "m2"], "it is still for them");
        assert_eq!(p.ended[0].people.as_deref(), Some(&["m4".to_string()][..]));
        for e in [&p.earlier, &p.ended[0].earlier] {
            // The emptied list keeps its place, so a late message still finds its own.
            assert_eq!(e.before, [(1, vec!["m3".to_string()]), (2, vec![])]);
            assert_eq!(e.late["late"], 1);
        }
        let l = &saved.private[&launch.id];
        let lists = (l.ended.iter().filter_map(|e| e.people.as_ref())).chain([&l.people]);
        assert!(lists.flatten().all(|m| m != "m1"));
    }

    #[test]
    fn a_channels_record_lacks_nothing_when_the_one_it_was_for_leaves_the_project() {
        let d = tempfile::tempdir().unwrap();
        let sam = Some(vec!["m1".to_string()]);
        let (c, _) = add(d.path(), "p1", "Plans", None, sam, "Ana").unwrap();
        set_people(d.path(), "p1", &c.id, None, "Ana").unwrap();
        place(d.path(), "p1", "s1", &c.id).unwrap();
        forget_earlier(d.path(), "p1", "m1").unwrap();
        written(d.path(), "p1").unwrap();
        assert!(view(d.path(), "p1").unwrap().unsure.is_empty());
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
    fn a_message_its_replies_and_its_cancel_and_a_post_are_in_their_private_channel() {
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
        let post = |id: &str| Event::Posted {
            id: id.into(),
            at: 0,
            file: "f".into(),
            text: "unasked".into(),
            by_concierge: false,
            answers: None,
        };
        let w = written(d.path(), "p1").unwrap();
        let private_of = |e: &Event| private_at(&v, &w, 0, e).map(|s| s.channel.id.clone());
        assert_eq!(private_of(&reply("m1")), Some(private.id.clone()));
        assert_eq!(private_of(&cancel), Some(private.id.clone()));
        assert_eq!(private_of(&post("m1")), Some(private.id.clone()));
        assert_eq!(private_of(&post("p1")), None, "names none: General");
        assert_eq!(private_of(&reply("m2")), None, "a channel for everyone");
        assert_eq!(private_of(&reply("m3")), None, "not placed: General");
        let note = |about: &str| Event::Posted {
            id: "n1".into(),
            at: 0,
            file: crate::chat::unconfirmed_file(about),
            text: crate::chat::unconfirmed_note("Concierge"),
            by_concierge: false,
            answers: None,
        };
        assert_eq!(
            private_of(&note("m1")),
            Some(private.id.clone()),
            "with the message it is about"
        );
        assert_eq!(added_of(&v, &note("m2")).map(|c| &c.id), Some(&open.id));
        assert_eq!(added_of(&v, &note("m3")), None, "its message is in General");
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
    fn renaming_a_thread_keeps_its_channels_private_history() {
        let d = tempfile::tempdir().unwrap();
        let (c, _) = add(d.path(), "P", "Plans", None, Some(vec!["m1".into()]), "Ana").unwrap();
        place(d.path(), "P", "M1", &c.id).unwrap();
        let before = load(d.path(), "P").unwrap().private;
        assert!(before.contains_key(&c.id));
        name_thread(d.path(), "P", "M1", "Launch plan", "Ana", false).unwrap();
        assert_eq!(load(d.path(), "P").unwrap().private, before);
        set_people(d.path(), "P", &c.id, None, "Ana").unwrap();
        assert_eq!(view(d.path(), "P").unwrap().threads["M1"], "Launch plan");
    }

    #[test]
    fn a_name_kept_with_no_readers_goes_only_to_those_sure_to_have_read_it() {
        let d = tempfile::tempdir().unwrap();
        let (c, _) = add(d.path(), "P", "Plans", None, None, "Ana").unwrap();
        place(d.path(), "P", "M1", &c.id).unwrap();
        name_thread(d.path(), "P", "M1", "Launch", "Ana", false).unwrap();
        for (turned, older, readers) in [
            (None, true, [true, true]),
            (Some("m1"), false, [true, true]),
            (Some("m1"), true, [true, false]),
            (None, true, [true, false]),
            (Some("m2"), true, [false, false]),
        ] {
            let people = turned.map(|p| vec![p.to_string()]);
            set_people(d.path(), "P", &c.id, people, "Ana").unwrap();
            if older {
                let mut saved = load(d.path(), "P").unwrap();
                saved.names.clear();
                write_json(&file(d.path(), "P").unwrap(), &saved).unwrap();
            }
            let v = view(d.path(), "P").unwrap();
            let w = written(d.path(), "P").unwrap();
            let reads = |m| !threads_shared(&v, &w, &v.channels, m).is_empty();
            assert_eq!(["m1", "m2"].map(reads), readers, "{turned:?} {older}");
        }
    }

    #[test]
    fn a_name_goes_to_all_its_channel_was_for_from_then_until_that_time_ended() {
        let d = tempfile::tempdir().unwrap();
        let turn = |c: &str, to: Option<&str>| {
            let people = to.map(|m| vec![m.to_string()]);
            set_people(d.path(), "P", c, people, "Ana").unwrap();
        };
        let name = |to| name_thread(d.path(), "P", "M1", to, "Ana", false).unwrap();
        let read = || {
            let v = view(d.path(), "P").unwrap();
            let w = written(d.path(), "P").unwrap();
            ["m1", "m2", "m3"].map(|m| {
                let channels = shared_with(&v, m, |_| true);
                threads_shared(&v, &w, &channels, m).remove("M1")
            })
        };
        let some = |n: &str| Some(n.to_string());
        let (c, _) = add(d.path(), "P", "Plans", None, None, "Ana").unwrap();
        place(d.path(), "P", "M1", &c.id).unwrap();
        name("Open");
        turn(&c.id, Some("m1"));
        name("First");
        turn(&c.id, Some("m2"));
        assert_eq!(read(), [None, some("First"), None]);
        turn(&c.id, None);
        assert_eq!(read(), [some("First"), some("First"), some("Open")]);

        turn(&c.id, Some("m1"));
        turn(&c.id, Some("m3"));
        name("Second");
        assert_eq!(read(), [None, None, some("Second")]);
        turn(&c.id, None);
        assert_eq!(read(), [some("First"), some("First"), some("Second")]);
        // Out of the project, and back.
        forget_earlier(d.path(), "P", "m1").unwrap();
        assert_eq!(read(), [some("Open"), some("First"), some("Second")]);
    }

    #[test]
    fn the_hosts_name_for_a_thread_is_kept_logged_and_taken_off_again() {
        let d = tempfile::tempdir().unwrap();
        let name = |to: &str| name_thread(d.path(), "P", "M1", to, "Dan", false).unwrap();
        let (v, before) = name("  Checkout   crash ");
        assert_eq!((v.threads["M1"].as_str(), before), ("Checkout crash", None));
        let (v, before) = name("Card payments");
        assert_eq!(v.threads["M1"], "Card payments");
        assert_eq!(before.as_deref(), Some("Checkout crash"));
        assert_eq!(view(d.path(), "P").unwrap(), v);
        let (v, before) = name(" ");
        assert_eq!(
            (v.threads.len(), before.as_deref()),
            (0, Some("Card payments"))
        );

        let long = name_thread(d.path(), "P", "M1", &"é".repeat(141), "Dan", false);
        let why = long.unwrap_err().to_string();
        assert!(why.contains("at most 140 characters"), "{why}");
        name(&"é".repeat(140));

        let post = "plow-outbox-ask_ap.md";
        let (v, _) = name_thread(d.path(), "P", post, "Asked AP", "Dan", false).unwrap();
        assert_eq!(v.threads[post], "Asked AP");
        for bad in ["", "a b", "a\n", &"a".repeat(129)] {
            assert!(
                name_thread(d.path(), "P", bad, "x", "Dan", false).is_err(),
                "{bad}"
            );
        }

        let log = std::fs::read_to_string(d.path().join("channels/P.jsonl")).unwrap();
        let line: serde_json::Value = serde_json::from_str(log.lines().nth(1).unwrap()).unwrap();
        assert_eq!(line["action"], "thread_name");
        assert_eq!(line["name"], "Card payments");
        assert_eq!(line["before"], "Checkout crash");
        assert_eq!(line["by"], "Dan");
    }

    #[test]
    fn a_thread_is_renamed_only_over_the_name_the_asker_saw() {
        let d = tempfile::tempdir().unwrap();
        let from = |was: &str, to: &str| {
            name_thread_from(d.path(), "P", "M1", to, "Sam", false, Some(("m1", was)))
                .map(|(v, before)| (v.threads.get("M1").cloned(), before))
                .map_err(|e| e.to_string())
        };
        let some = |s: &str| Some(s.to_string());
        assert_eq!(
            from("", "Checkout crash"),
            Ok((some("Checkout crash"), None))
        );
        let renamed = Err(THREAD_RENAMED.to_string());
        assert_eq!(from("", "Card payments"), renamed);
        // Asked again after its answer was lost: nothing changes, so there is nothing to undo.
        let lines = || std::fs::read_to_string(d.path().join("channels/P.jsonl")).unwrap();
        let logged = lines();
        assert_eq!(
            from("Old name", "Checkout crash"),
            Ok((some("Checkout crash"), some("Checkout crash")))
        );
        assert_eq!(lines(), logged);
        // An Undo that comes after someone else's rename leaves theirs.
        name_thread(d.path(), "P", "M1", "The host's", "Dan", false).unwrap();
        assert_eq!(from("Checkout crash", ""), renamed);
        assert_eq!(from("The host's", ""), Ok((None, some("The host's"))));
        // Characters that don't show, or turn the text around, are left out.
        assert_eq!(
            from("", "Pay\u{202E}roll\u{200B}\nplan"),
            Ok((some("Pay roll plan"), None))
        );
    }

    #[test]
    fn an_invited_persons_rename_and_its_undo_tell_and_open_no_private_name() {
        let d = tempfile::tempdir().unwrap();
        let (c, _) = add(d.path(), "P", "Plans", None, None, "Ana").unwrap();
        place(d.path(), "P", "M1", &c.id).unwrap();
        let turn = |to: Option<&str>| {
            let people = to.map(|m| vec![m.to_string()]);
            set_people(d.path(), "P", &c.id, people, "Ana").unwrap();
        };
        let host = |to: &str, undo| {
            name_thread(d.path(), "P", "M1", to, "Ana", undo).unwrap();
        };
        let ask = |who: &str, was: &str, to: &str, undo| {
            name_thread_from(d.path(), "P", "M1", to, "Sam", undo, Some((who, was)))
                .map(|(_, before)| before.unwrap_or_default())
                .map_err(|e| e.to_string())
        };
        // What the host reads, then two members.
        let read = || {
            let v = view(d.path(), "P").unwrap();
            let w = written(d.path(), "P").unwrap();
            let member = |m| {
                let channels = shared_with(&v, m, |_| true);
                threads_shared(&v, &w, &channels, m).remove("M1")
            };
            [v.threads.get("M1").cloned(), member("m1"), member("m2")]
                .map(Option::unwrap_or_default)
        };
        let done = |s: &str| Ok::<_, String>(s.to_string());
        host("Launch", false);
        turn(Some("m1"));
        host("Layoffs", false);
        turn(None);
        assert_eq!(read(), ["Layoffs", "Layoffs", "Launch"]);

        // Someone who can't read the newest name isn't told of it, and their Undo leaves it.
        assert_eq!(ask("m2", "Launch", "Go", false), done("Launch"));
        assert_eq!(read(), ["Go", "Go", "Go"]);
        assert_eq!(ask("m2", "Go", "Launch", true), done("Go"));
        assert_eq!(read(), ["Layoffs", "Layoffs", "Launch"]);

        // Someone who can read it sets it back for those who could, and no one else.
        assert_eq!(ask("m1", "Layoffs", "Go", false), done("Layoffs"));
        assert_eq!(ask("m1", "Go", "Layoffs", true), done("Go"));
        assert_eq!(read(), ["Layoffs", "Layoffs", "Launch"]);

        // The host's Undo to it, after another Undo dropped it, is the host's only.
        host("Go", false);
        host("Launch", true);
        host("Later", false);
        host("Layoffs", true);
        assert_eq!(read(), ["Layoffs", "Launch", "Launch"]);

        // An invited person's Undo to a name that is no longer under theirs is refused.
        assert_eq!(ask("m1", "Launch", "Go", false), done("Launch"));
        let renamed = Err(THREAD_RENAMED.to_string());
        assert_eq!(ask("m1", "Go", "Layoffs", true), renamed);
        assert_eq!(read(), ["Go", "Go", "Go"]);
        // As is one to no name, where theirs was the first.
        host("", false);
        assert_eq!(ask("m1", "", "First", false), done(""));
        assert_eq!(ask("m1", "First", "", true), done("First"));
        assert_eq!(read(), ["", "", ""]);

        // Past the threads whose names are handed out, one still has its own.
        host("Old", false);
        for n in 0..=MAX_SHARED_THREADS {
            name_thread(d.path(), "P", &format!("N{n}"), "Later", "Ana", false).unwrap();
        }
        assert_eq!(ask("m1", "Old", "New", false), done("Old"));
        assert_eq!(ask("m1", "New", "Old", true), done("New"));
        assert_eq!(view(d.path(), "P").unwrap().threads["M1"], "Old");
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

    /// In ms since the epoch: 0.1.35 in use, 0.1.49 after it, and 0.1.57.
    const USED: [u64; 3] = [1_798_100_000_000, 1_798_500_000_000, 1_798_800_000_000];

    fn made_at(at: u64) -> String {
        ulid::Ulid::from_parts(at, 7).to_string()
    }

    /// As 0.1.57 left a channel added in 0.1.35, for `people` now (everyone when empty), with
    /// `private` as its record, its log lost if it has one, and each message `said`, its line in the chat of then, or none yet.
    fn added_in_0_1_35(
        people: &[&str],
        private: serde_json::Value,
        said: &[(&str, Option<u64>)],
    ) -> (tempfile::TempDir, String) {
        let t = tempfile::tempdir().unwrap();
        let d = t.path();
        let (c, _) = add(d, "p1", "Plans", None, None, "Ana").unwrap();
        let mut saved = load(d, "p1").unwrap();
        let people: Vec<_> = people.iter().map(|m| m.to_string()).collect();
        saved.channels[0].at = USED[0];
        saved.channels[0].people = Some(people).filter(|p| !p.is_empty());
        if !private.is_null() {
            let private = serde_json::from_value(private).unwrap();
            saved.private.insert(c.id.clone(), private);
            std::fs::remove_file(file(d, "p1").unwrap().with_extension("jsonl")).unwrap();
        }
        for (id, at) in said {
            saved.placed.insert(id.to_string(), c.id.clone());
            if let Some(at) = at {
                line(d, "sent", id, *at);
            }
        }
        (saved.settled, saved.settled_old) = (Some(USED[2]), false);
        write_json(&file(d, "p1").unwrap(), &saved).unwrap();
        (t, c.id)
    }

    fn line(d: &Path, kind: &str, id: &str, at: u64) {
        let line = serde_json::json!({
            "type": kind, "id": id, "at": at, "to": "", "label": "", "text": "",
            "file": "", "is_final": true,
        });
        let line = serde_json::from_value(line).unwrap();
        let threads = crate::chat::Threads::new(d);
        threads.add_from_server("p1", &[line]).unwrap();
    }

    /// Who may read each line of message `id`, its words first, `-` for everyone.
    fn readers(d: &Path, id: &str) -> Vec<String> {
        let events = crate::chat::Threads::new(d).load("p1").unwrap();
        let w = written(d, "p1").unwrap();
        let v = view(d, "p1").unwrap();
        let w = w.through(&v, &events);
        let its = events.iter().enumerate();
        its.filter(|(_, e)| message_of(e) == Some(id))
            .map(|(at, e)| {
                let readers = private_at(&v, &w, at, e).map(|s| s.readers());
                readers.map_or("-".into(), |r| r.into_iter().collect::<Vec<_>>().join(" "))
            })
            .collect()
    }

    #[test]
    fn what_was_said_since_0_1_36_came_out_keeps_its_readers_in_a_channel_from_before() {
        let ids = USED.map(made_at);
        let none = || serde_json::json!({"from": 0, "to": 0, "people": []});
        let opened = serde_json::json!({
            "ended": [none(), {"from": 1, "to": 1, "people": ["m1"]}], "people": ["m1"],
        });
        let unsure = |people: &[&str]| {
            serde_json::json!({
                "from": 0, "to": 0, "people": people, "coming": &ids[..2], "unsure": USED[2],
            })
        };
        // Who it is for now, the record 0.1.49 and 0.1.57 left, and who may read what was said in
        // 0.1.35, 0.1.49 and 0.1.57.
        for (case, people, record, theirs) in [
            (
                "everyone's, then private in 0.1.49 and opened, nothing said since",
                &[][..],
                opened.clone(),
                &[""][..],
            ),
            (
                "the same, said to everyone since",
                &[],
                opened,
                &["", "-", "-"],
            ),
            (
                "private for m2 all along",
                &["m2"],
                serde_json::json!({"since": 0, "ended": [none()], "people": ["m2"]}),
                &["", "m2", "m2"],
            ),
            (
                "private in 0.1.35 and in 0.1.49, opened in 0.1.57",
                &[],
                serde_json::json!({
                    "ended": [none(), none(), unsure(&["m1"]), {"from": 0, "to": 2, "people": ["m1"]}],
                    "people": ["m1"],
                }),
                &["", "m1", "-"],
            ),
            (
                "left to the host by 0.1.57",
                &[],
                serde_json::json!({"ended": [unsure(&[])], "people": []}),
                &["", "", "-"],
            ),
            (
                "never private by then",
                &[],
                serde_json::Value::Null,
                &["-", "-", "-"],
            ),
        ] {
            let said: Vec<_> = (ids.iter().zip(USED))
                .map(|(id, at)| (id.as_str(), Some(at)))
                .collect();
            let (t, c) = added_in_0_1_35(people, record, &said[..theirs.len()]);
            let d = t.path();
            let was = load(d, "p1").unwrap().private;
            for (id, theirs) in ids.iter().zip(theirs) {
                line(d, "reply", id, USED[2] + 1);
                assert_eq!(readers(d, id), [*theirs; 2], "{case}");
            }
            // Nothing else of the record changes, and it is settled once.
            let settled = load(d, "p1").unwrap();
            let mut private = settled.private.clone();
            private.values_mut().for_each(|p| p.old = None);
            assert_eq!(private, was, "{case}");
            for people in [None, Some(vec!["m3".to_string()])] {
                set_people(d, "p1", &c, people, "Ana").unwrap();
            }
            let old = |s: &Saved| s.private.get(&c).and_then(|p| p.old.clone());
            assert_eq!(old(&load(d, "p1").unwrap()), old(&settled), "{case}");
            for (id, theirs) in ids.iter().zip(theirs) {
                // What everyone could read is for who it is for while it is private.
                let theirs = theirs.replace('-', "m3");
                assert_eq!(readers(d, id), [&*theirs; 2], "changed since, {case}");
            }
        }
    }

    #[test]
    fn a_message_is_from_before_0_1_36_came_out_by_its_line_or_its_id() {
        let [old, _, new] = USED;
        for (id, at, theirs) in [
            (made_at(new), Some(old), ""),
            (made_at(old), Some(new), ""),
            (made_at(new), None, "m2"),
            (made_at(old), None, ""),
            ("x".into(), Some(new), "m2"),
            // Still on its way, and nothing says since when.
            ("x".into(), None, ""),
        ] {
            let record = serde_json::json!({"since": 0, "people": ["m2"]});
            let (t, _) = added_in_0_1_35(&["m2"], record, &[(&id, at)]);
            written(t.path(), "p1").unwrap();
            if at.is_none() {
                line(t.path(), "sent", &id, new);
            }
            assert_eq!(readers(t.path(), &id), [theirs], "{id}, its line of {at:?}");
        }
    }

    #[test]
    fn a_name_a_thread_from_before_0_1_36_has_is_the_hosts_alone() {
        let ids = USED.map(made_at);
        let said = ids.each_ref().map(|id| (id.as_str(), Some(USED[2])));
        let record = serde_json::json!({
            "ended": [{"from": 0, "to": 3, "people": ["m1"]}], "people": ["m1"],
        });
        let (t, _) = added_in_0_1_35(&[], record, &said);
        let d = t.path();
        let mut saved = load(d, "p1").unwrap();
        for id in [&ids[0], &ids[2]] {
            let name = (format!("About {id}"), Some((0, 0)));
            saved.names.insert(id.clone(), vec![name]);
        }
        write_json(&file(d, "p1").unwrap(), &saved).unwrap();
        let (w, v) = (written(d, "p1").unwrap(), view(d, "p1").unwrap());
        let names = threads_shared(&v, &w, &v.channels, "m1");
        assert_eq!(names.keys().collect::<Vec<_>>(), [&ids[2]]);
        // The window says so of its answers, from now on.
        assert_eq!(v.host_only.keys().collect::<Vec<_>>(), [&ids[0]]);
        assert!(v.host_only[&ids[0]] > USED[2]);
    }

    #[test]
    fn a_message_from_before_0_1_36_in_an_open_channel_beside_a_private_one_stays_everyones() {
        let [id, open_id] = [7, 8].map(|n| ulid::Ulid::from_parts(USED[0], n).to_string());
        let record = serde_json::json!({"since": 0, "people": ["m1"]});
        let (t, _) = added_in_0_1_35(&["m1"], record, &[(&id, Some(USED[0]))]);
        let d = t.path();
        let (open, _) = add(d, "p1", "Launch", None, None, "Ana").unwrap();
        place(d, "p1", &open_id, &open.id).unwrap();
        line(d, "sent", &open_id, USED[0]);
        let mut saved = load(d, "p1").unwrap();
        (saved.channels.iter_mut()).for_each(|c| c.at = USED[0]);
        saved.private.values_mut().for_each(|p| p.old = None);
        saved.settled_old = false;
        write_json(&file(d, "p1").unwrap(), &saved).unwrap();
        assert_eq!(readers(d, &id), [""]);
        assert_eq!(readers(d, &open_id), ["-"]);
        let host_only = view(d, "p1").unwrap().host_only;
        assert_eq!(host_only.into_keys().collect::<Vec<_>>(), [id]);
    }

    #[test]
    fn a_channel_from_before_0_1_36_without_a_record_doesnt_wait_for_the_chat() {
        let id = made_at(USED[0]);
        let said = [(id.as_str(), Some(USED[0]))];
        let (t, _) = added_in_0_1_35(&[], serde_json::Value::Null, &said);
        let d = t.path();
        let chat = d.join("threads/p1.jsonl");
        let whole = std::fs::read(&chat).unwrap();
        std::fs::write(&chat, [&whole[..], &[0xff]].concat()).unwrap();
        assert!(written(d, "p1").is_ok());
        std::fs::write(&chat, whole).unwrap();
        assert_eq!(readers(d, &id), ["-"]);
    }

    #[test]
    fn a_message_from_before_0_1_36_stays_the_hosts_when_its_channels_record_is_made_anew() {
        let ids = USED.map(made_at);
        let said = ids.each_ref().map(|id| (id.as_str(), Some(USED[2])));
        let record = serde_json::json!({"since": 0, "people": ["m1"]});
        let (t, c) = added_in_0_1_35(&["m1"], record, &said);
        let d = t.path();
        assert_eq!(readers(d, &ids[1]), ["m1"]);
        // An older Yoke made it private twice more, and kept one of them.
        let times = [None, Some("m1"), None, Some("m1")];
        let mut before = serde_json::Value::Null;
        for (at, people) in times.into_iter().enumerate() {
            let people = people.map_or(serde_json::Value::Null, |m| serde_json::json!([m]));
            let action = ["channel_add", "channel_people"][at.min(1)];
            let mut changed = serde_json::json!({
                "at": USED[2] + at as u64, "action": action, "channel": c, "people": people,
            });
            if at > 0 {
                changed["before"] = before;
            }
            log(d, "p1", &changed).unwrap();
            before = changed["people"].clone();
        }
        assert_eq!(readers(d, &ids[1]), ["m1"]);
        let p = load(d, "p1").unwrap().private[&c].clone();
        assert!(p.ended.iter().any(|e| e.unsure.is_some()), "{p:?}");
        assert_eq!(readers(d, &ids[0]), [""]);
    }

    #[test]
    fn a_change_made_before_anything_is_read_settles_what_is_from_before_0_1_36_too() {
        let id = made_at(USED[0]);
        let said = [(id.as_str(), Some(USED[0]))];
        let record = serde_json::json!({"since": 0, "people": ["m1"]});
        // One private by then, and one never until this change, whose old messages stay everyone's.
        for (people, record, theirs) in [
            (&["m1"][..], record, ""),
            (&[], serde_json::Value::Null, "m2"),
        ] {
            let (t, c) = added_in_0_1_35(people, record, &said);
            let d = t.path();
            set_people(d, "p1", &c, Some(vec!["m2".into()]), "Ana").unwrap();
            assert_eq!(readers(d, &id), [theirs]);
        }
    }

    #[test]
    fn a_message_0_1_35_held_isnt_taken_for_a_channels_only_private_time() {
        let record = serde_json::json!({"since": 0, "people": ["m1"]});
        let (t, c) = added_in_0_1_35(&["m1"], record, &[]);
        let d = t.path();
        let (w, v) = (written(d, "p1").unwrap(), view(d, "p1").unwrap());
        let c = v.channels.iter().find(|x| x.id == c).unwrap();
        assert!(w.held(c, None).unwrap().people.is_empty());
        assert_eq!(w.held(c, Some(0)).unwrap().people, ["m1"]);
    }

    #[test]
    fn a_message_still_on_its_way_keeps_its_people_in_an_older_yoke_and_after() {
        let record = serde_json::json!({"since": 0, "people": ["m1"]});
        let (t, c) = added_in_0_1_35(&["m1"], record, &[("x", None)]);
        let d = t.path();
        written(d, "p1").unwrap();
        set_people(d, "p1", &c, None, "Ana").unwrap();
        // 0.1.57 drops what it doesn't know, and goes by the rest.
        let back = |settled_old| {
            let mut saved = load(d, "p1").unwrap();
            saved.private.values_mut().for_each(|p| p.old = None);
            saved.settled_old = settled_old;
            write_json(&file(d, "p1").unwrap(), &saved).unwrap();
        };
        back(true);
        line(d, "sent", "x", USED[2]);
        assert_eq!(readers(d, "x"), ["m1"], "in 0.1.57");
        back(false);
        assert_eq!(readers(d, "x"), ["m1"], "after it");
    }

    #[test]
    fn channels_from_before_0_1_36_can_be_changed_while_the_chat_cant_be_read() {
        let ids = USED.map(made_at);
        let said = ids.each_ref().map(|id| (id.as_str(), Some(USED[2])));
        let record = serde_json::json!({
            "since": 0, "people": ["m1", "m2"], "earlier": {"before": [[0, ["m3"]]]},
        });
        for (people, theirs) in [(Some(vec!["m2".to_string()]), "m2"), (None, "m1 m2")] {
            let (t, c) = added_in_0_1_35(&["m1", "m2"], record.clone(), &said);
            let d = t.path();
            let chat = d.join("threads/p1.jsonl");
            let whole = std::fs::read(&chat).unwrap();
            std::fs::write(&chat, [&whole[..], &[0xff]].concat()).unwrap();

            let (open, _) = add(d, "p1", "Launch", None, None, "Ana").unwrap();
            set_people(d, "p1", &c, people.clone(), "Ana").unwrap();
            set_people(d, "p1", &open.id, people, "Ana").unwrap();
            forget_earlier(d, "p1", "m3").unwrap();
            // Who may read what is from before isn't known meanwhile, so nothing says.
            assert!(written(d, "p1").is_err() && written_unsaved(d, "p1").is_err());

            std::fs::write(&chat, whole).unwrap();
            assert_eq!(readers(d, &ids[0]), [""]);
            assert_eq!(readers(d, &ids[1]), [theirs]);
            let saved = load(d, "p1").unwrap();
            assert!(saved.settled_old);
            let p = &saved.private[&c];
            let earlier = std::iter::once(&p.earlier).chain(p.ended.iter().map(|e| &e.earlier));
            let lists: Vec<_> = earlier.flat_map(|e| &e.before).collect();
            assert!(!lists.is_empty());
            assert!(!lists.iter().any(|(_, l)| l.contains(&"m3".to_string())));
        }
    }
}
