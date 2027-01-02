//! What both Macs of a hand-over transfer share
//! (docs/superpowers/specs/2026-12-16-device-sealed-room-key-design.md, §12).
//!
//! The new Mac ([`super::new`]) asks and the old Mac ([`super::old`]) answers, one thing at a time,
//! through a place on the relay both name by the confirmed code's transfer id. Every record is
//! signed by the key the code covered, under a prefix of its own kind, and names the transfer and
//! both Macs' keys. One that names others, or whose signature fails, is treated as if it never came.
//!
//! Each side is driven by its `tick`, about once a second while a link is open and again at once
//! while it says it has more to do. Nothing of a link is kept on disk, so a restart ends it.

use super::rooms::LinkedRooms;
use crate::device::code::{Compared, Count, Refused, Shown};
use crate::device::{hash, DeviceKey, DevicePublic, B64};
use base64::Engine;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

/// How long each Mac takes Confirm for, from when it shows the code, and how long the old Mac tries
/// to send its Open after that.
pub const CONFIRM_MS: u64 = 5 * 60 * 1000;
/// How long the new Mac waits for an Open after its own Confirm. One comes within 15 minutes.
pub const OPEN_WAIT_MS: u64 = 20 * 60 * 1000;
/// How long a transfer lasts, whatever happens in it.
pub const TRANSFER_MS: u64 = 30 * 60 * 1000;
pub const PROJECTS_MAX: usize = 10_000;
/// Every page of the list but the last holds exactly this many.
pub const PAGE: usize = 50;
pub const CHUNK_MAX: usize = 65_536;
pub const CHUNKS_MAX: usize = 32;
/// Shown as "Waiting for your other Mac" once it has said nothing for this long.
pub const QUIET_MS: u64 = 5_000;

/// What each record names, so none can be taken for another link's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Names {
    pub transfer: String,
    pub new: DevicePublic,
    pub old: DevicePublic,
}

/// A kind of record, with the prefix only its signatures have.
pub trait Record: Serialize + DeserializeOwned {
    const PREFIX: &'static [u8];
    fn names(&self) -> &Names;
}

macro_rules! record {
    ($kind:ty, $prefix:literal) => {
        impl Record for $kind {
            const PREFIX: &'static [u8] = $prefix;
            fn names(&self) -> &Names {
                &self.names
            }
        }
    };
}

/// The old Mac's: how much there is to list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Open {
    pub names: Names,
    pub pages: usize,
    pub projects: usize,
}
record!(Open, b"yoke-link-open-v1\0");

/// What the new Mac asks for: a page of the list or a project, each counted from 0.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Want {
    Page(usize),
    Project(usize),
    Nothing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ask {
    pub names: Names,
    pub n: u64,
    /// One character for each project of the list, in its order ([`State::mark`]).
    pub states: String,
    pub want: Want,
}
record!(Ask, b"yoke-link-ask-v1\0");

/// Why the old Mac has nothing to hand over for a project.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Without {
    /// It couldn't check the project just now: another try may work.
    Unchecked,
    /// It has no key it can pass on, or too much to send.
    Host,
    /// The new Mac was removed from the project, or is being removed.
    Removed,
    /// The relay says the person isn't in the room, or it is gone.
    NotMember,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Given {
    Content {
        /// Characters in all, over `chunks` chunks.
        length: usize,
        chunks: usize,
        sha256: String,
    },
    Without(Without),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Answer {
    pub names: Names,
    pub n: u64,
    pub want: Want,
    pub given: Given,
}
record!(Answer, b"yoke-link-answer-v1\0");

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct End {
    pub names: Names,
    /// Else cancelled.
    pub finished: bool,
    /// The new Mac's, as an ask has them.
    pub states: Option<String>,
}
record!(End, b"yoke-link-end-v1\0");

/// A record as the relay keeps it: base64url of the signature and the very bytes it signs.
pub fn sign<R: Record>(me: &DeviceKey, r: &R) -> String {
    let body = serde_json::to_vec(r).expect("a record serializes");
    let sig = B64.decode(me.sign(R::PREFIX, &body)).expect("base64url");
    B64.encode([sig, body].concat())
}

/// `record`, when `by` signed it as this kind and it names this link.
pub fn read<R: Record>(record: &str, by: &DevicePublic, names: &Names) -> Option<R> {
    let bytes = B64.decode(record).ok()?;
    let (sig, body) = bytes.split_at_checked(64)?;
    if !by.verify(R::PREFIX, body, &B64.encode(sig)) {
        return None;
    }
    let r: R = serde_json::from_slice(body).ok()?;
    (r.names() == names).then_some(r)
}

pub fn sha256(text: &str) -> String {
    B64.encode(hash(&[text.as_bytes()]))
}

/// A project in the list. It has no name, so the relay learns none.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entry {
    pub room: String,
    pub relay: String,
}

/// How a project stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    /// Its page hasn't been read, so nothing is known of it yet.
    Unlisted,
    Waiting,
    Copying,
    Copied,
    /// Already on this Mac.
    Held,
    /// Didn't finish: 3 tries failed.
    Failed,
    /// Didn't finish: it couldn't be saved on the new Mac.
    Unsaved,
    /// Can't be copied: ask the host to confirm this Mac.
    AskHost,
    /// Can't be copied: this Mac was removed from the project.
    Removed,
    /// Can't be copied: the relay says the person is no longer in it.
    NotMember,
    /// Can't be copied: it is on a server this Mac doesn't use.
    OtherServer,
}

impl State {
    const ALL: [(State, char); 11] = [
        (State::Unlisted, '-'),
        (State::Waiting, 'w'),
        (State::Copying, 'c'),
        (State::Copied, 'd'),
        (State::Held, 'a'),
        (State::Failed, 'f'),
        (State::Unsaved, 's'),
        (State::AskHost, 'h'),
        (State::Removed, 'r'),
        (State::NotMember, 'm'),
        (State::OtherServer, 'o'),
    ];

    /// The character it goes by in an ask.
    pub fn mark(self) -> char {
        let all = Self::ALL.iter().find(|(s, _)| *s == self);
        all.expect("every state has a mark").1
    }

    fn from_mark(c: char) -> Option<State> {
        Self::ALL.iter().find(|(_, m)| *m == c).map(|(s, _)| *s)
    }

    /// Nothing more to do for it, now or in another link.
    pub fn settled(self) -> bool {
        use State::*;
        !matches!(self, Unlisted | Waiting | Copying | Failed | Unsaved)
    }
}

/// The states an ask or End gives, when there is one for each of `projects`.
pub fn states(marks: &str, projects: usize) -> Option<Vec<State>> {
    let all: Option<Vec<State>> = marks.chars().map(State::from_mark).collect();
    all.filter(|s| s.len() == projects)
}

/// How a link ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Over {
    Finished,
    /// This Mac's person cancelled, quit or signed out, or removed the other Mac.
    Cancelled,
    /// They said the codes don't match.
    Mismatch,
    /// The code wasn't confirmed in time.
    NotConfirmed,
    /// The code can't be confirmed now ([`Refused::Locked`]).
    Refused(Refused),
    /// The other Mac ended it.
    ByOther,
    /// The new Mac found no Open in time, or the old one couldn't send it.
    NoOpen,
    /// The transfer's 30 minutes are up, or the relay no longer has it.
    Expired,
    /// The relay takes no new transfer for half an hour.
    TooManyTries,
    /// More projects than a list can hold.
    TooManyProjects,
    /// The old Mac couldn't read which projects it has.
    Unreadable,
}

/// One row of the list both Macs show.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    /// `None` on the new Mac until its page has been read.
    pub room: Option<String>,
    pub state: State,
    /// Chunks received, of how many: only on the new Mac.
    pub chunks: Option<(usize, usize)>,
}

/// What a Mac shows of a link.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct View {
    pub rows: Vec<Row>,
    pub copied: usize,
    /// "Couldn't get the whole list": a page of it couldn't be read, with Try again, or the link
    /// ended before all of it was.
    pub list_failed: bool,
    /// The list isn't known yet: the old Mac fixes it at Confirm, and the new one reads the Open.
    pub no_list: bool,
    /// The other Mac has confirmed too: the old one took an ask, or the new one read the Open.
    pub met: bool,
    /// The other Mac hasn't said anything for a while.
    pub waiting: bool,
    pub over: Option<Over>,
}

impl View {
    /// Whether an ended link left something for another one to copy.
    pub fn link_again(&self) -> bool {
        let too_many = self.over == Some(Over::TooManyProjects);
        self.over.is_some()
            && !too_many
            && (self.no_list || self.list_failed || self.rows.iter().any(|r| !r.state.settled()))
    }
}

/// Why the relay didn't take or give something.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fail {
    /// The transfer's id has ended.
    Ended,
    /// The relay holds no such transfer.
    Gone,
    /// It is for an ask that isn't the current one.
    Stale,
    /// The relay keeps as many ended links as it will.
    TooMany,
    /// No answer, a rate limit, a refused sign-in or a Stop: the same thing again later.
    Later,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct Filed {
    pub n: u64,
    pub record: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct Ended {
    pub new: Option<String>,
    pub old: Option<String>,
}

/// What the relay holds for a transfer.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct Held {
    pub open: Option<String>,
    pub ask: Option<Filed>,
    pub answer: Option<Filed>,
    pub chunk: Option<String>,
    pub ended: Option<Ended>,
}

/// Why a room's device chain couldn't be read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoChain {
    /// The relay says the person isn't in the room, or it is gone.
    NotMember,
    Later,
}

/// The relays, with this Mac's sign-in. Each call checks the global Stop first.
pub trait Wire {
    fn stopped(&self) -> bool;
    /// The relay this app is configured with.
    fn base(&self) -> String;
    /// What is held for `id`: the ask and answer only when numbered above `after`, and the chunk at
    /// `place` of that answer.
    fn read(&self, id: &str, after: u64, place: usize) -> Result<Held, Fail>;
    /// `kind` is `open`, `ask`, `answer`, `chunk` or `end`.
    fn write(&self, id: &str, kind: &str, body: Value) -> Result<(), Fail>;
    /// This person's device chain in a room, revocations that wait for the host included.
    fn chain(&self, relay: &str, room: &str) -> Result<Value, NoChain>;
    /// Posts one row to it. True once the relay has it, or never will take it.
    fn post(&self, relay: &str, room: &str, row: Value) -> bool;
}

/// What a tick works with.
pub struct Ctx<'a> {
    pub me: &'a DeviceKey,
    pub wire: &'a dyn Wire,
    pub rooms: &'a LinkedRooms,
    pub count: &'a mut dyn Count,
    /// This Mac's wall clock, in ms.
    pub now: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Side {
    New,
    Old,
}

enum Step {
    Showing(Shown, u64),
    Confirmed(Compared, u64),
    /// The End still to send, and until when. The code and keys are forgotten.
    Over(Over, Option<(String, u64)>),
}

/// A link from the code on screen to its end, the same on both Macs.
pub(super) struct Link {
    side: Side,
    pub names: Names,
    /// What the code was for: one account ([`super::context`]).
    made_for: String,
    step: Step,
}

impl Link {
    pub fn new(side: Side, shown: Shown, now: u64) -> Link {
        let c = shown.unconfirmed();
        let names = Names {
            transfer: c.transfer.clone(),
            new: c.new.clone(),
            old: c.other.clone(),
        };
        Link {
            side,
            names,
            made_for: c.context.clone(),
            step: Step::Showing(shown, now),
        }
    }

    pub fn over(&self) -> Option<&Over> {
        match &self.step {
            Step::Over(over, _) => Some(over),
            _ => None,
        }
    }

    /// What the person confirmed, and when.
    pub fn confirmed(&self) -> Option<(&Compared, u64)> {
        match &self.step {
            Step::Confirmed(c, at) => Some((c, *at)),
            _ => None,
        }
    }

    /// Whether the account the code was made for is still the one signed in. Once it isn't, each
    /// side stops with nothing to tell: the End would go under the other account.
    pub fn same_account(&self, c: &Ctx) -> bool {
        self.made_for == super::context(c.rooms.user())
    }

    pub fn confirm(&mut self, c: &mut Ctx) -> bool {
        let Step::Showing(shown, at) = &self.step else {
            return false;
        };
        if c.now >= at.saturating_add(CONFIRM_MS) {
            self.end(c, Over::NotConfirmed, None);
            return false;
        }
        match shown.clone().confirmed(c.count, c.now) {
            Ok(compared) => {
                self.step = Step::Confirmed(compared, c.now);
                true
            }
            Err(e) => {
                self.end(c, Over::Refused(e), None);
                false
            }
        }
    }

    /// Ends the link and tells the other Mac.
    pub fn end(&mut self, c: &mut Ctx, over: Over, states: Option<String>) {
        if self.over().is_some() {
            return;
        }
        let end = End {
            names: self.names.clone(),
            finished: over == Over::Finished,
            states,
        };
        let send = Some((sign(c.me, &end), c.now.saturating_add(TRANSFER_MS)));
        self.finish(c, over, send);
    }

    /// Ends the link with nothing to tell.
    pub fn stop(&mut self, c: &mut Ctx, over: Over) {
        if self.over().is_none() {
            self.finish(c, over, None);
        }
    }

    /// A code nobody confirmed counts as a mismatch however its link ended, the other side's End
    /// included: a relay that guessed wrong could otherwise end it unseen and guess again. One the
    /// person confirmed doesn't, though it was refused.
    fn finish(&mut self, c: &mut Ctx, over: Over, send: Option<(String, u64)>) {
        let refused = matches!(over, Over::Refused(_));
        let step = std::mem::replace(&mut self.step, Step::Over(over, send));
        if let (Step::Showing(shown, _), false) = (step, refused) {
            // A count that couldn't be saved is kept, and closes every exchange until it can be.
            let _ = shown.mismatched(c.count, c.now);
        }
    }

    /// Whether the link still runs. Sends an End that is still to send.
    pub fn runs(&mut self, c: &mut Ctx) -> bool {
        if let Step::Showing(_, at) = &self.step {
            if c.now >= at.saturating_add(CONFIRM_MS) {
                self.end(c, Over::NotConfirmed, None);
            }
        }
        let same_account = self.same_account(c);
        let Step::Over(_, send) = &mut self.step else {
            return true;
        };
        if !same_account {
            *send = None;
        }
        if let Some((record, until)) = send {
            let side = match self.side {
                Side::New => "new",
                Side::Old => "old",
            };
            let body = json!({ "side": side, "record": record });
            if c.now >= *until
                || c.wire.write(&self.names.transfer, "end", body) != Err(Fail::Later)
            {
                *send = None;
            }
        }
        false
    }

    /// Whether everything this Mac had to say is said.
    pub fn done(&self) -> bool {
        matches!(self.step, Step::Over(_, None))
    }

    /// The other Mac's End, if it sent one.
    pub fn other_end(&self, held: &Held) -> Option<End> {
        let ended = held.ended.as_ref()?;
        let (record, by) = match self.side {
            Side::New => (&ended.old, &self.names.old),
            Side::Old => (&ended.new, &self.names.new),
        };
        read(record.as_ref()?, by, &self.names)
    }
}

/// [`Wire`] over HTTPS, to Yoke's own relays only.
pub struct Relays {
    /// The relay this app is configured with, which holds the transfer.
    pub base: String,
    pub token: crate::relay::Token,
    pub stopped: std::sync::Arc<dyn Fn() -> bool + Send + Sync>,
}

/// The most of an answer read: a whole device chain with its waiting revocations fits.
const ANSWER_MAX: u64 = 4 * 1024 * 1024;

impl Relays {
    /// The status and JSON of an answer, or `None` when none came.
    pub(super) fn call(
        &self,
        method: &str,
        relay: &str,
        path: &str,
        body: Option<Value>,
    ) -> Option<(u16, Value)> {
        if (self.stopped)() || !crate::relay::trusted(relay, &self.base) {
            return None;
        }
        let url = crate::ai::endpoint_for(relay, path).ok()?;
        let ask = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(20))
            .redirects(0)
            .build()
            .request(method, &url)
            .set(
                "Authorization",
                &format!("Bearer {}", (self.token)(relay).ok()?),
            );
        let answer = match body {
            Some(body) => ask.send_json(body),
            None => ask.call(),
        };
        let r = match answer {
            Ok(r) | Err(ureq::Error::Status(_, r)) => r,
            Err(ureq::Error::Transport(_)) => return None,
        };
        let status = r.status();
        let read = std::io::Read::take(r.into_reader(), ANSWER_MAX);
        Some((status, serde_json::from_reader(read).unwrap_or_default()))
    }
}

impl Wire for Relays {
    fn stopped(&self) -> bool {
        (self.stopped)()
    }

    fn base(&self) -> String {
        self.base.clone()
    }

    fn read(&self, id: &str, after: u64, place: usize) -> Result<Held, Fail> {
        let path = format!("/api/link/transfer/{id}?after={after}&place={place}");
        match self.call("GET", &self.base, &path, None) {
            Some((200, held)) => serde_json::from_value(held).map_err(|_| Fail::Later),
            _ => Err(Fail::Later),
        }
    }

    fn write(&self, id: &str, kind: &str, body: Value) -> Result<(), Fail> {
        let path = format!("/api/link/transfer/{id}/{kind}");
        let Some((status, said)) = self.call("POST", &self.base, &path, Some(body)) else {
            return Err(Fail::Later);
        };
        match (status, said["error"].as_str()) {
            (200, _) => Ok(()),
            (410, Some("ended")) => Err(Fail::Ended),
            (404, Some("gone")) => Err(Fail::Gone),
            (409, Some("stale" | "conflict")) => Err(Fail::Stale),
            (409, Some("too_many")) => Err(Fail::TooMany),
            _ => Err(Fail::Later),
        }
    }

    fn chain(&self, relay: &str, room: &str) -> Result<Value, NoChain> {
        let path = format!("/api/rooms/{room}/chain");
        let Some((status, mut said)) = self.call("GET", relay, &path, None) else {
            return Err(NoChain::Later);
        };
        match (status, said["error"].as_str()) {
            (200, _) if said["rows"].is_array() => Ok(said["rows"].take()),
            (403, Some("not_member")) | (404, Some("no_room")) => Err(NoChain::NotMember),
            _ => Err(NoChain::Later),
        }
    }

    fn post(&self, relay: &str, room: &str, row: Value) -> bool {
        let path = format!("/api/rooms/{room}/chain");
        let said = self.call("PUT", relay, &path, Some(json!({ "rows": [row] })));
        match said {
            Some((204, _)) => true,
            // The host has countersigned it already, or has revoked this Mac.
            Some((409, v)) => matches!(v["error"].as_str(), Some("row_held" | "chain_revoked")),
            _ => false,
        }
    }
}

/// Posts each addition of this Mac that its room's relay doesn't have yet, for the host to
/// countersign: after an import, and at each connect.
pub fn post_additions(wire: &dyn Wire, rooms: &LinkedRooms) {
    for id in rooms.ids().unwrap_or_default() {
        post_addition(wire, rooms, &id);
    }
}

pub(super) fn post_addition(wire: &dyn Wire, rooms: &LinkedRooms, room: &str) {
    let Ok(Some(held)) = rooms.load(room) else {
        return;
    };
    let Some(add) = held.add else {
        return;
    };
    let Some(row) = super::rooms::addition_row(&add) else {
        return;
    };
    if wire.post(&held.relay, room, row) {
        rooms.posted(&add);
    }
}

#[cfg(test)]
mod tests;
