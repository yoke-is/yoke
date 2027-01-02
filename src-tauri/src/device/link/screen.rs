//! What runs behind the Link a device window (K3 in
//! docs/superpowers/specs/2026-12-16-device-sealed-room-key-design.md).
//!
//! A [`Session`] is one open window: it takes the code exchange ([`crate::device::code::ends`])
//! through the relay's pairing mailbox (`relay/src/link.ts`), and hands the code it ends in to the
//! transfer ([`super::new`], [`super::old`]), which tells it every project's state. [`Links`] runs
//! one on a thread of its own, so the window never waits for the relay.
//!
//! The new Mac shows its code only once the relay has taken its reveal, and each Mac drops an
//! exchange once its mailbox is gone. A reveal that went out with no code shown after it counts as a
//! mismatch, as a code nobody confirmed does: the relay may have dropped it for being a wrong guess.

use super::new::NewMac;
use super::old::OldMac;
use super::rooms::LinkedRooms;
use super::transfer::{Ctx, Over, Relays, State, View, Wire};
use crate::device::code::ends::{Named, NewEnd, OldEnd};
use crate::device::code::{Answer, Commit, Count, Refused, Reveal, Shown};
use crate::device::{DeviceKey, B64};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeMap;
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

/// Off until a joined project's room is kept in `linked-rooms/` and opens from there: until then an
/// old Mac has nothing to hand over.
pub const ON: bool = false;

/// How long the relay keeps a mailbox after its first frame.
const MAILBOX_MS: u64 = 5 * 60 * 1000;
/// How long until a frame the relay didn't take goes again: it takes 10 a minute.
const AGAIN_MS: u64 = 6_000;
/// How long until the projects' names are asked for again.
const NAMES_AGAIN_MS: u64 = 30_000;
/// The longest name the person can give the new Mac.
pub const NAME_MAX: usize = 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Side {
    New,
    Old,
}

/// What the pairing mailbox carries, as base64url of its JSON.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Frame {
    Commit(Commit),
    Answer(Named<Answer>),
    Reveal(Named<Reveal>),
}

impl Frame {
    fn text(&self) -> String {
        B64.encode(serde_json::to_vec(self).expect("a frame serializes"))
    }

    fn read(text: &str) -> Option<Frame> {
        serde_json::from_slice(&B64.decode(text).ok()?).ok()
    }
}

/// Why the relay didn't take a frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotPut {
    Full,
    Later,
}

/// What the mailbox holds for one side.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Mail {
    /// The other side's frames, each with its number.
    pub frames: Vec<(u64, String)>,
    /// Whether there is a mailbox at all.
    pub open: bool,
}

/// The relay as a session uses it: the transfer's calls and the pairing mailbox's.
pub trait Line: Wire {
    fn put(&self, side: Side, frame: String) -> Result<(), NotPut>;
    /// The other side's frames after number `after`; `None` when the relay can't be asked.
    fn mail(&self, side: Side, after: u64) -> Option<Mail>;
    /// Empties the mailbox. True once the relay has.
    fn clear(&self) -> bool;
    /// The names of the person's projects, by room id.
    fn names(&self) -> Option<BTreeMap<String, String>>;
}

fn side_name(side: Side) -> &'static str {
    match side {
        Side::New => "new",
        Side::Old => "old",
    }
}

impl Line for Relays {
    fn put(&self, side: Side, frame: String) -> Result<(), NotPut> {
        let body = json!({ "side": side_name(side), "frame": frame });
        match self.call("POST", &self.base, "/api/link", Some(body)) {
            Some((201, _)) => Ok(()),
            Some((409, _)) => Err(NotPut::Full),
            _ => Err(NotPut::Later),
        }
    }

    fn mail(&self, side: Side, after: u64) -> Option<Mail> {
        let path = format!("/api/link?side={}&after={after}", side_name(side));
        let (200, said) = self.call("GET", &self.base, &path, None)? else {
            return None;
        };
        let frame = |f: &serde_json::Value| Some((f["n"].as_u64()?, f["frame"].as_str()?.into()));
        Some(Mail {
            frames: said["frames"]
                .as_array()?
                .iter()
                .filter_map(frame)
                .collect(),
            open: !said["expires"].is_null(),
        })
    }

    fn clear(&self) -> bool {
        matches!(
            self.call("DELETE", &self.base, "/api/link", None),
            Some((204, _))
        )
    }

    fn names(&self) -> Option<BTreeMap<String, String>> {
        let (200, said) = self.call("GET", &self.base, "/api/projects", None)? else {
            return None;
        };
        let name = |p: &serde_json::Value| {
            let name = p["name"]
                .as_str()
                .map(str::trim)
                .filter(|n| !n.is_empty())?;
            Some((p["project"].as_str()?.into(), name.into()))
        };
        Some(
            said["projects"]
                .as_array()?
                .iter()
                .filter_map(name)
                .collect(),
        )
    }
}

/// Why a link ended before either Mac's transfer began.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Early {
    Cancelled,
    /// No code came of it while its mailbox was there.
    NoAnswer,
    /// A newer exchange ended the one whose code was on the old Mac's screen.
    Replaced,
    Refused(Refused),
}

/// The transfer, from the code on.
enum Mac {
    New(NewMac),
    Old(OldMac),
}

impl Mac {
    fn view(&self, now: u64) -> View {
        match self {
            Mac::New(m) => m.view(now),
            Mac::Old(m) => m.view(now),
        }
    }

    fn tick(&mut self, c: &mut Ctx) -> bool {
        match self {
            Mac::New(m) => m.tick(c),
            Mac::Old(m) => m.tick(c),
        }
    }

    fn cancel(&mut self, c: &mut Ctx) {
        match self {
            Mac::New(m) => m.cancel(c),
            Mac::Old(m) => m.cancel(c),
        }
    }

    fn done(&self) -> bool {
        match self {
            Mac::New(m) => m.done(),
            Mac::Old(m) => m.done(),
        }
    }
}

struct Linking {
    mac: Mac,
    code: String,
    confirmed: bool,
}

/// The new Mac's exchange.
struct Newcomer {
    end: NewEnd,
    commit: Commit,
    cleared: bool,
    /// When the relay took the commit.
    sent: Option<u64>,
    reveal: Option<(Named<Reveal>, Shown)>,
}

/// The old Mac's exchanges: one of these for as long as its window is open.
struct Answering {
    end: OldEnd,
    answer: Option<Named<Answer>>,
    /// When the exchange still open began.
    since: Option<u64>,
}

enum Pair {
    New(Newcomer),
    Old(Answering),
}

/// What the person pressed. A press on a code names it, so it can't count for one that replaced it
/// on screen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Press {
    /// `name` is the new Mac's, given on the old one.
    Confirm {
        code: String,
        name: String,
    },
    Mismatch {
        code: String,
    },
    /// Try again beside a project, by its place in the list.
    TryProject(usize),
    TryList,
    /// Link again, after one that ended.
    Again,
    /// Cancel, closing the window, quitting and signing out.
    Close,
}

/// One row of the list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ShownRow {
    pub name: Option<String>,
    pub state: State,
    pub chunks: Option<(usize, usize)>,
}

/// What the window draws.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Shows {
    pub side: Side,
    /// The code to compare, until both Macs have confirmed or the link ends: a Mac confirmed first
    /// keeps it up for the other to be compared with.
    pub code: Option<String>,
    pub confirmed: bool,
    pub rows: Vec<ShownRow>,
    pub copied: usize,
    pub no_list: bool,
    /// The other Mac has confirmed too.
    pub met: bool,
    pub list_failed: bool,
    /// The other Mac hasn't been heard from.
    pub waiting: bool,
    /// The relay couldn't be reached the last time.
    pub unreached: bool,
    /// How it ended, if it has.
    pub over: Option<&'static str>,
    /// When a refused link can be tried again, in ms.
    pub until: Option<u64>,
    pub link_again: bool,
}

/// What a step works with.
pub struct World<'a> {
    pub line: &'a dyn Line,
    pub count: &'a mut dyn Count,
    pub now: u64,
}

/// One open Link a device window.
pub struct Session {
    user: String,
    me: DeviceKey,
    rooms: LinkedRooms,
    pair: Pair,
    link: Option<Linking>,
    early: Option<Early>,
    /// Links that ended here, until the other Mac has been told.
    ending: Vec<Mac>,
    /// The last frame read.
    after: u64,
    rest_until: u64,
    unreached: bool,
    names: BTreeMap<String, String>,
    names_at: Option<u64>,
    closed: bool,
}

impl Session {
    pub fn new(side: Side, me: DeviceKey, rooms: LinkedRooms) -> Session {
        let user = rooms.user().to_string();
        let pair = match side {
            Side::New => Pair::New(Newcomer::new(&user, &me)),
            Side::Old => Pair::Old(Answering {
                end: OldEnd::new(&super::context(&user), &user, me.public()),
                answer: None,
                since: None,
            }),
        };
        Session {
            user,
            me,
            rooms,
            pair,
            link: None,
            early: None,
            ending: Vec::new(),
            after: 0,
            rest_until: 0,
            unreached: false,
            names: BTreeMap::new(),
            names_at: None,
            closed: false,
        }
    }

    fn side(&self) -> Side {
        match self.pair {
            Pair::New(_) => Side::New,
            Pair::Old(_) => Side::Old,
        }
    }

    /// This Mac's key, for a window opened after this one.
    #[cfg(test)]
    pub fn key_again(&self) -> DeviceKey {
        self.me.copy()
    }

    /// Closed, with nothing left to tell the other Mac.
    pub fn finished(&self) -> bool {
        self.closed && self.ending.is_empty()
    }

    /// One step. True when there is more to do at once.
    pub fn step(&mut self, w: &mut World) -> bool {
        if w.line.stopped() {
            return false;
        }
        let mut c = Ctx {
            me: &self.me,
            wire: w.line,
            rooms: &self.rooms,
            count: &mut *w.count,
            now: w.now,
        };
        self.ending.retain_mut(|m| {
            m.tick(&mut c);
            !m.done()
        });
        if self.closed || self.early.is_some() {
            return false;
        }
        if self.link.as_ref().is_none_or(|l| {
            // An old Mac still showing a code hears of a newer commit, which ends that code.
            self.side() == Side::Old && !l.confirmed && l.mac.view(w.now).over.is_none()
        }) {
            self.exchange(w);
        }
        let Some(l) = &mut self.link else {
            return false;
        };
        let mut c = Ctx {
            me: &self.me,
            wire: w.line,
            rooms: &self.rooms,
            count: &mut *w.count,
            now: w.now,
        };
        let more = l.mac.tick(&mut c);
        self.name(w);
        more
    }

    /// Asks what the projects in the list are called.
    fn name(&mut self, w: &World) {
        let Some(l) = &self.link else {
            return;
        };
        let rows = l.mac.view(w.now).rows;
        let known = |r: &str| self.names.contains_key(r);
        let unnamed = (rows.iter()).any(|r| r.room.as_deref().is_some_and(|r| !known(r)));
        let due = self.names_at.is_none_or(|at| w.now >= at + NAMES_AGAIN_MS);
        if unnamed && due {
            self.names_at = Some(w.now);
            self.names.extend(w.line.names().unwrap_or_default());
        }
    }

    /// One step of the code exchange.
    fn exchange(&mut self, w: &mut World) {
        let ended = match self.pair {
            Pair::New(_) => self.new_exchange(w),
            Pair::Old(_) => self.old_exchange(w),
        };
        if let Err(why) = ended {
            // Also so that the other Mac needn't wait for the mailbox to run out.
            w.line.clear();
            self.link = None;
            self.early = Some(why);
        }
    }

    fn new_exchange(&mut self, w: &mut World) -> Result<(), Early> {
        let Pair::New(p) = &mut self.pair else {
            return Ok(());
        };
        if !p.cleared {
            let closed = w.count.closed_until(&self.user, w.now);
            if let Some(until) = closed.map_err(Early::Refused)? {
                return Err(Early::Refused(Refused::Locked { until }));
            }
            p.cleared = w.line.clear();
            self.unreached = !p.cleared;
            if !p.cleared {
                return Ok(());
            }
        }
        let Some(sent) = p.sent else {
            if w.now < self.rest_until {
                return Ok(());
            }
            match w
                .line
                .put(Side::New, Frame::Commit(p.commit.clone()).text())
            {
                Ok(()) => p.sent = Some(w.now),
                Err(NotPut::Full) => return Err(Early::NoAnswer),
                Err(NotPut::Later) => self.rest_until = w.now + AGAIN_MS,
            }
            self.unreached = p.sent.is_none();
            return Ok(());
        };
        if w.now >= sent + MAILBOX_MS {
            return Err(p.dropped(w));
        }
        if p.reveal.is_none() {
            let mail = w.line.mail(Side::New, self.after);
            self.unreached = mail.is_none();
            let Some(mail) = mail else {
                return Ok(());
            };
            for (n, text) in &mail.frames {
                self.after = self.after.max(*n);
                if let Some(Frame::Answer(a)) = Frame::read(text) {
                    if let Some(r) = p.end.answer(&a).map_err(Early::Refused)? {
                        p.reveal = Some(r);
                    }
                }
            }
            if !mail.open {
                return Err(p.dropped(w));
            }
        }
        if w.now < self.rest_until {
            return Ok(());
        }
        let Some((reveal, _)) = &p.reveal else {
            return Ok(());
        };
        let put = w.line.put(Side::New, Frame::Reveal(reveal.clone()).text());
        self.unreached = put == Err(NotPut::Later);
        match put {
            Ok(()) => {
                let (_, shown) = p.reveal.take().expect("just sent");
                self.link = Some(Linking {
                    code: shown.code().into(),
                    mac: Mac::New(NewMac::new(shown, w.now)),
                    confirmed: false,
                });
            }
            Err(NotPut::Full) => return Err(p.dropped(w)),
            Err(NotPut::Later) => self.rest_until = w.now + AGAIN_MS,
        }
        Ok(())
    }

    fn old_exchange(&mut self, w: &mut World) -> Result<(), Early> {
        let Pair::Old(p) = &mut self.pair else {
            return Ok(());
        };
        let mail = w.line.mail(Side::Old, self.after);
        self.unreached = mail.is_none();
        if p.since.is_some_and(|at| w.now >= at + MAILBOX_MS)
            || mail.as_ref().is_some_and(|m| !m.open)
        {
            (p.since, p.answer) = (None, None);
        }
        // A reveal follows this Mac's answer, so one read along with a commit not yet answered is an
        // older exchange's.
        let mut stale = false;
        for (n, text) in mail.unwrap_or_default().frames {
            self.after = self.after.max(n);
            match Frame::read(&text) {
                Some(Frame::Commit(commit)) => {
                    let answer = p.end.commit(&commit, w.count, w.now);
                    if let Some(answer) = answer.map_err(Early::Refused)? {
                        stale = true;
                        // The code on screen was for the exchange this one ends (§6).
                        if self.link.take().is_some() {
                            self.early = Some(Early::Replaced);
                        }
                        (p.since, p.answer) = (Some(w.now), Some(answer));
                        self.rest_until = 0;
                    }
                }
                Some(Frame::Reveal(reveal)) if p.since.is_some() && !stale => {
                    let code = p.end.reveal(&reveal).map_err(Early::Refused)?;
                    let code = code.map(str::to_string);
                    if let Some((code, shown)) =
                        code.and_then(|c| p.end.take_shown(&c).map(|s| (c, s)))
                    {
                        (p.since, p.answer) = (None, None);
                        self.link = Some(Linking {
                            code,
                            mac: Mac::Old(OldMac::new(shown, w.now)),
                            confirmed: false,
                        });
                    }
                }
                _ => {}
            }
        }
        if self.early.is_some() {
            // The answer, and so the next code, waits for Link again: the person is told first.
            return Ok(());
        }
        if let Some(answer) = p.answer.clone().filter(|_| w.now >= self.rest_until) {
            let put = w.line.put(Side::Old, Frame::Answer(answer).text());
            self.unreached = put == Err(NotPut::Later);
            match put {
                Ok(()) => p.answer = None,
                // The new Mac hears nothing, and starts again once its mailbox is gone.
                Err(NotPut::Full) => (p.since, p.answer) = (None, None),
                Err(NotPut::Later) => self.rest_until = w.now + AGAIN_MS,
            }
        }
        Ok(())
    }

    /// Takes a press.
    pub fn press(&mut self, press: Press, w: &mut World) {
        let mut c = Ctx {
            me: &self.me,
            wire: w.line,
            rooms: &self.rooms,
            count: &mut *w.count,
            now: w.now,
        };
        match (press, &mut self.link) {
            (Press::Confirm { code, name }, Some(l)) if l.code == code && !l.confirmed => {
                let name: String = name.trim().chars().take(NAME_MAX).collect();
                l.confirmed = match &mut l.mac {
                    Mac::New(m) => m.confirm(&mut c),
                    Mac::Old(m) => m.confirm(&mut c, &name),
                };
            }
            (Press::Mismatch { code }, Some(l)) if l.code == code && !l.confirmed => {
                match &mut l.mac {
                    Mac::New(m) => m.mismatch(&mut c),
                    Mac::Old(m) => m.mismatch(&mut c),
                }
            }
            (
                Press::TryProject(i),
                Some(Linking {
                    mac: Mac::New(m), ..
                }),
            ) => {
                m.try_again(i);
            }
            (
                Press::TryList,
                Some(Linking {
                    mac: Mac::New(m), ..
                }),
            ) => {
                m.try_list_again();
            }
            (Press::Again, link) => {
                let over = link
                    .as_ref()
                    .is_some_and(|l| l.mac.view(w.now).over.is_some());
                if self.closed || !(over || self.early.is_some()) {
                    return;
                }
                self.ending.extend(self.link.take().map(|l| l.mac));
                self.early = None;
                self.rest_until = 0;
                if let Pair::New(p) = &mut self.pair {
                    *p = Newcomer::new(&self.user, &self.me);
                }
            }
            (Press::Close, link) => {
                if self.closed {
                    return;
                }
                self.closed = true;
                if let Some(mut l) = link.take() {
                    l.mac.cancel(&mut c);
                    self.ending.push(l.mac);
                } else if matches!(self.early, None | Some(Early::Replaced)) {
                    let begun = match &mut self.pair {
                        Pair::New(p) => {
                            p.dropped(w);
                            p.cleared
                        }
                        Pair::Old(p) => p.since.is_some(),
                    };
                    if begun && !w.line.stopped() {
                        w.line.clear();
                    }
                }
                self.early = Some(Early::Cancelled);
            }
            _ => {}
        }
    }

    /// Someone else is signed in now, or no one: the link ends here with nothing sent, which would
    /// go under the other account.
    pub fn abandon(&mut self, w: &mut World) {
        if let Some(l) = &mut self.link {
            l.mac.cancel(&mut Ctx {
                me: &self.me,
                wire: w.line,
                rooms: &self.rooms,
                count: &mut *w.count,
                now: w.now,
            });
        } else if let Pair::New(p) = &mut self.pair {
            p.dropped(w);
        }
        self.ending.clear();
        self.link = None;
        self.early = Some(Early::Cancelled);
        self.closed = true;
    }

    pub fn shows(&self, now: u64) -> Shows {
        let view = self.link.as_ref().map(|l| l.mac.view(now));
        let over = view.as_ref().and_then(|v| v.over.clone());
        let confirmed = self.link.as_ref().is_some_and(|l| l.confirmed);
        let refused = match (&over, &self.early) {
            (Some(Over::Refused(r)), _) | (_, Some(Early::Refused(r))) => Some(r),
            _ => None,
        };
        let link = self.link.as_ref();
        Shows {
            side: self.side(),
            code: link
                .filter(|l| {
                    over.is_none() && !(l.confirmed && view.as_ref().is_some_and(|v| v.met))
                })
                .map(|l| l.code.clone()),
            confirmed,
            unreached: self.unreached && link.is_none(),
            until: refused.and_then(|r| match r {
                Refused::Locked { until } => Some(*until),
                _ => None,
            }),
            over: match (&over, &self.early) {
                (Some(over), _) => Some(over_name(over)),
                (None, Some(Early::Cancelled)) => Some("cancelled"),
                (None, Some(Early::NoAnswer)) => Some("no_answer"),
                (None, Some(Early::Replaced)) => Some("replaced"),
                (None, Some(Early::Refused(r))) => Some(refused_name(r)),
                (None, None) => None,
            },
            link_again: match &view {
                Some(v) => v.link_again(),
                // One this window closed, or of an account that left, takes no more presses.
                None => self.early.is_some() && !self.closed,
            } && !refused.is_some_and(|r| {
                // A window that has answered all it will is opened again for more.
                matches!(r, Refused::Locked { .. } | Refused::TooMany)
            }),
            copied: view.as_ref().map_or(0, |v| v.copied),
            no_list: view.as_ref().is_none_or(|v| v.no_list),
            met: view.as_ref().is_some_and(|v| v.met),
            list_failed: view.as_ref().is_some_and(|v| v.list_failed),
            waiting: view.as_ref().is_some_and(|v| v.waiting),
            rows: (view.map(|v| v.rows).unwrap_or_default().into_iter())
                .map(|r| ShownRow {
                    name: r.room.and_then(|r| self.names.get(&r).cloned()),
                    state: r.state,
                    chunks: r.chunks,
                })
                .collect(),
        }
    }
}

impl Newcomer {
    fn new(user: &str, me: &DeviceKey) -> Newcomer {
        let (end, commit) = NewEnd::start(&super::context(user), user, me.public());
        Newcomer {
            end,
            commit,
            cleared: false,
            sent: None,
            reveal: None,
        }
    }

    /// The exchange ends with no code shown. One whose reveal went out counts as a mismatch.
    fn dropped(&mut self, w: &mut World) -> Early {
        if let Some((_, shown)) = self.reveal.take() {
            // A count that couldn't be saved is kept, and closes every exchange until it can be.
            let _ = shown.mismatched(w.count, w.now);
        }
        Early::NoAnswer
    }
}

fn over_name(over: &Over) -> &'static str {
    match over {
        Over::Finished => "finished",
        Over::Cancelled => "cancelled",
        Over::Mismatch => "mismatch",
        Over::NotConfirmed => "not_confirmed",
        Over::Refused(r) => refused_name(r),
        Over::ByOther => "by_other",
        Over::NoOpen => "no_open",
        Over::Expired => "expired",
        Over::TooManyTries => "too_many_tries",
        Over::TooManyProjects => "too_many_projects",
        Over::Unreadable => "unreadable",
    }
}

fn refused_name(r: &Refused) -> &'static str {
    match r {
        Refused::Locked { .. } => "locked",
        Refused::Unreadable => "count_unreadable",
        Refused::Malformed | Refused::NotCommitted => "broken",
        Refused::TooMany => "too_many_codes",
    }
}

/// The app's one mismatch count, shared by every session: a mismatch that couldn't be saved is only
/// in that value.
#[derive(Clone)]
pub struct Shared(Arc<Mutex<dyn Count + Send>>);

impl Shared {
    pub fn new(count: impl Count + Send + 'static) -> Shared {
        Shared(Arc::new(Mutex::new(count)))
    }
}

impl Count for Shared {
    fn closed_until(&self, subject: &str, now: u64) -> Result<Option<u64>, Refused> {
        locked(&self.0).closed_until(subject, now)
    }
    fn note(&mut self, subject: &str, now: u64) -> Result<(), Refused> {
        locked(&self.0).note(subject, now)
    }
}

fn locked<T: ?Sized>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// How often a session steps while it has nothing to do at once.
const STEP: Duration = Duration::from_secs(1);
/// How long a press waits to be taken: the session may be in the middle of a request.
const PRESS_WAIT: Duration = Duration::from_secs(3);
/// How long quitting and signing out wait for the other Mac to be told.
const LEAVE_WAIT: Duration = Duration::from_secs(4);

/// The session's side of a press: `taken` is told once the press, and for one that closes the
/// session the step after it, is done.
struct Pressed {
    press: Press,
    taken: Sender<()>,
}

struct Running {
    window: String,
    presses: Sender<Pressed>,
    shows: Arc<Mutex<Shows>>,
}

impl Running {
    /// Sends a press, and gives what says it was taken.
    fn press(&self, press: Press) -> Receiver<()> {
        let (taken, wait) = channel();
        // A session that has ended takes none.
        let _ = self.presses.send(Pressed { press, taken });
        wait
    }
}

/// The Link a device window of this app, one at a time.
pub struct Links {
    count: Shared,
    open: Mutex<Option<Running>>,
    /// Closed ones that may still be telling the other Mac.
    closing: Mutex<Vec<Running>>,
}

/// How a session's thread reaches the world outside it.
pub struct Outside {
    pub line: Box<dyn Line + Send>,
    /// Whether the person who opened it is still the one signed in.
    pub here: Box<dyn Fn() -> bool + Send>,
    pub now: fn() -> u64,
    /// Told once of each link the person confirmed, when it ends.
    pub note: Box<dyn Fn(&Shows) + Send>,
}

/// Notes a link that ended in `device-links.jsonl` in the app's folder: when, whose, which side
/// this Mac was, how it ended and how much was copied. Never a code, a key or a project.
pub fn record(dir: &std::path::Path, user: &str, s: &Shows) -> std::io::Result<()> {
    use std::io::Write;
    let line = json!({
        "at": crate::yoked::log::now_secs(), "user": user, "side": s.side,
        "ended": s.over, "copied": s.copied, "projects": s.rows.len(),
    });
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("device-links.jsonl"))?;
    writeln!(f, "{line}")
}

/// Tells `note` of the confirmed link that `s` is no longer, or no longer running.
pub(super) fn note_end(running: &mut Option<Shows>, s: &Shows, note: &dyn Fn(&Shows)) {
    if s.confirmed && s.over.is_none() {
        *running = Some(s.clone());
    } else if let Some(mut was) = running.take() {
        if s.confirmed {
            note(s);
        } else {
            was.over = Some("cancelled");
            note(&was);
        }
    }
}

impl Links {
    pub fn new(count: Shared) -> Links {
        Links {
            count,
            open: Mutex::new(None),
            closing: Mutex::new(Vec::new()),
        }
    }

    /// Opens `session` for `window`, closing the one before it.
    pub fn open(&self, window: &str, session: Session, outside: Outside) -> Shows {
        let mut open = locked(&self.open);
        self.shut(&mut open);
        let shows = session.shows((outside.now)());
        let kept = Arc::new(Mutex::new(shows.clone()));
        let (presses, taken) = channel();
        let (count, drawn) = (self.count.clone(), Arc::clone(&kept));
        crate::stop::spawn("link-device", move || {
            run(session, outside, count, taken, &drawn)
        });
        *open = Some(Running {
            window: window.into(),
            presses,
            shows: kept,
        });
        shows
    }

    fn shut(&self, open: &mut Option<Running>) -> Option<Receiver<()>> {
        let r = open.take()?;
        let wait = r.press(Press::Close);
        let mut closing = locked(&self.closing);
        closing.push(r);
        Some(wait)
    }

    /// What the open window draws, or `None` when there is none.
    pub fn shows(&self) -> Option<Shows> {
        locked(&self.open)
            .as_ref()
            .map(|r| locked(&r.shows).clone())
    }

    /// Takes a press on the open window, and gives what it then draws.
    pub fn press(&self, press: Press) -> Option<Shows> {
        let wait = locked(&self.open).as_ref().map(|r| r.press(press))?;
        let _ = wait.recv_timeout(PRESS_WAIT);
        self.shows()
    }

    /// The person closed or cancelled it.
    pub fn close(&self) {
        self.shut(&mut locked(&self.open));
    }

    /// An app window has gone, and with it the Link a device window in it.
    pub fn window_closed(&self, window: &str) {
        let mut open = locked(&self.open);
        if open.as_ref().is_some_and(|r| r.window == window) {
            self.shut(&mut open);
        }
    }

    /// Yoke is quitting or the person is signing out: every session ends, and the other Mac is told
    /// before this returns, when the relay answers in time.
    pub fn leave(&self) {
        let until = std::time::Instant::now() + LEAVE_WAIT;
        self.close();
        let closing = std::mem::take(&mut *locked(&self.closing));
        // A second Close changes nothing, and is taken once the step after the first is done.
        let waits: Vec<_> = closing.iter().map(|r| r.press(Press::Close)).collect();
        for w in waits {
            let left = until.saturating_duration_since(std::time::Instant::now());
            let _ = w.recv_timeout(left);
        }
    }
}

fn run(
    mut s: Session,
    out: Outside,
    mut count: Shared,
    presses: Receiver<Pressed>,
    drawn: &Mutex<Shows>,
) {
    let mut taken: Option<Sender<()>> = None;
    let mut running = None;
    loop {
        let mut w = World {
            line: &*out.line,
            count: &mut count,
            now: (out.now)(),
        };
        let more = if (out.here)() {
            s.step(&mut w)
        } else {
            s.abandon(&mut w);
            false
        };
        let shows = s.shows(w.now);
        note_end(&mut running, &shows, &*out.note);
        *locked(drawn) = shows;
        if let Some(t) = taken.take() {
            let _ = t.send(());
        }
        if s.finished() {
            return;
        }
        let wait = if more { Duration::ZERO } else { STEP };
        let pressed = match presses.recv_timeout(wait) {
            Ok(p) => p,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) if s.closed => {
                std::thread::sleep(wait);
                continue;
            }
            Err(RecvTimeoutError::Disconnected) => return,
        };
        w.now = (out.now)();
        let closes = pressed.press == Press::Close;
        s.press(pressed.press, &mut w);
        let shows = s.shows(w.now);
        note_end(&mut running, &shows, &*out.note);
        *locked(drawn) = shows;
        if closes {
            taken = Some(pressed.taken);
        } else {
            let _ = pressed.taken.send(());
        }
    }
}
