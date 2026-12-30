//! Always having a front-line session ready (section 6.6, 6.7 and 15, rules 5 and 8, of
//! `docs/superpowers/specs/2026-12-22-instant-concierge-design.md`): sessions nobody has used yet
//! are kept started, each conversation takes one and keeps it, and one taken is replaced at once.
//!
//! [`Book`] decides, from what it is told, and starts nothing itself. [`Pool`] does what it says
//! through this Mac's node. A message [`Pool::take`]s a session and gives it one message:
//!
//! - The session is bound to the message's project, channel and person, as their access is then,
//!   and never serves another. It isn't a spare again, whatever becomes of it.
//! - A message its session is slow with takes a second one ([`Pool::take_beside`]).
//! - It ends after [`IDLE`], [`MESSAGES`] or [`TOKENS`], when a message to it fails, when its
//!   account has no room left, or when who may read its channel changes.
//! - With AI Enabled off, or everything stopped, all of them end and none starts.

use std::collections::{BTreeMap, VecDeque};
use std::io;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use super::node::{Failed, FrontLine, Piece};
use super::readers::Readers;
use super::said;
use super::scope::{Epochs, Scope, Switches};
use super::session::{AccountId, Session};
use crate::bridge::KitchenBridge;
use crate::preamble::ROOM_MIN_MEMORY;
use crate::stop::{self, Halt, Stop};
use crate::yoked::front::{Reason, Say, Start, MOST};

/// Spares kept ready, shared by every project.
pub const SPARES: usize = 2;
/// Spares kept ready for [`BURST_FOR`] after [`BURST_OF`] messages came within [`BURST_WITHIN`].
pub const BURST_SPARES: usize = 4;
pub const BURST_FOR: Duration = Duration::from_secs(10 * 60);
pub const BURST_OF: usize = 3;
pub const BURST_WITHIN: Duration = Duration::from_secs(60);
/// Spares kept ready while memory is short: never none.
pub const LOW_MEMORY_SPARES: usize = 1;

/// When a conversation's session ends: this long after its last answer, or once it has had this
/// many messages or about this many tokens. A spare takes over.
pub const IDLE: Duration = Duration::from_secs(10 * 60);
pub const MESSAGES: u64 = 40;
pub const TOKENS: u64 = 60_000;

/// Memory counts as short for this long after it last was, so that a Mac near the line doesn't
/// end and start a spare over and over.
const LOW_FOR: Duration = Duration::from_secs(60);
/// How long an account waits after a session couldn't start on it: this, doubled for each more in
/// a row, up to [`REST_MOST`].
const REST: Duration = Duration::from_secs(30);
const REST_MOST: Duration = Duration::from_secs(30 * 60);
/// How long nothing starts after the node refused for a reason that is no account's.
const PAUSE: Duration = Duration::from_secs(5);

/// What a person reads when a session won't start on any account.
const NOT_STARTED: &str = "This Mac's Yoke node couldn't start an instant-reply session.";
const NOT_READY: &str = "This Mac's Yoke node isn't ready yet.";

/// How often the pool looks at the settings, memory and the sessions' ages.
const LOOK: Duration = Duration::from_secs(1);
/// How often it asks the node which sessions still run.
const COUNT: Duration = Duration::from_secs(5);
/// How often it reads which accounts have room.
const ACCOUNTS: Duration = Duration::from_secs(60);
/// How long it waits before trying again to reach a node it couldn't.
const RECONNECT: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 30 });

/// About how many tokens `text` is. The node doesn't say what a session has used. A token is
/// rarely under 3 bytes, so this errs towards ending a session early.
fn tokens(text: &str) -> u64 {
    text.len().div_ceil(3) as u64
}

struct Held {
    session: Session,
    /// It is taken, or answering.
    busy: bool,
    messages: u64,
    tokens: u64,
    /// When it was started, taken or done answering, whichever came last.
    used: Instant,
}

impl Held {
    fn spare(&self) -> bool {
        self.session.bound().is_none()
    }

    /// Whether it has had all it may, or waited too long.
    fn spent(&self, now: Instant) -> bool {
        !self.spare()
            && (now.saturating_duration_since(self.used) >= IDLE
                || self.messages >= MESSAGES
                || self.tokens >= TOKENS)
    }
}

/// What [`Book::plan`] wants done. The book already counts it as under way.
#[derive(Debug, Default, PartialEq, Eq)]
struct Steps {
    end: Vec<String>,
    start: Vec<AccountId>,
}

/// Every session there is and what each is for. At most [`MOST`], those starting and ending
/// included, since each has a process.
#[derive(Default)]
struct Book {
    held: Vec<Held>,
    /// The account of each one starting.
    starting: Vec<AccountId>,
    /// Those ending, and whether the node is being asked now.
    ending: BTreeMap<String, bool>,
    /// When the latest messages came.
    asked: VecDeque<Instant>,
    burst_until: Option<Instant>,
    /// Accounts a session couldn't start on or failed a message on: until when, and how many times
    /// in a row.
    resting: BTreeMap<AccountId, (Instant, u32)>,
    paused_until: Option<Instant>,
    /// What the node said when it refused, for [`Book::paused_until`].
    refused: String,
}

fn before(until: Option<Instant>, now: Instant) -> bool {
    until.is_some_and(|u| now < u)
}

/// Whether `account` has room, as far as is known: `rooms` is None until they are first read.
fn has_room(rooms: Option<&[AccountId]>, account: &AccountId) -> bool {
    rooms.is_none_or(|r| r.contains(account))
}

impl Book {
    fn total(&self) -> usize {
        self.held.len() + self.starting.len() + self.ending.len()
    }

    /// A message came.
    fn note(&mut self, now: Instant) {
        self.asked.push_back(now);
        while self
            .asked
            .front()
            .is_some_and(|t| now.saturating_duration_since(*t) > BURST_WITHIN)
        {
            self.asked.pop_front();
        }
        if self.asked.len() >= BURST_OF {
            self.burst_until = Some(now + BURST_FOR);
        }
    }

    /// The session for a message of `scope`: the one its conversation has, if that is free, else
    /// the spare whose account has the most room. It is `scope`'s from here on. One on the account
    /// `than`, or on one that rests, only when there is no other.
    fn take(
        &mut self,
        scope: &Scope,
        rooms: Option<&[AccountId]>,
        than: Option<&AccountId>,
        now: Instant,
    ) -> Option<&mut Held> {
        let mut best = None;
        for (i, h) in self.held.iter_mut().enumerate() {
            let account = h.session.account();
            if h.busy || h.spent(now) || !has_room(rooms, account) {
                continue;
            }
            let same = than == Some(account);
            let rests = (self.resting.get(account)).is_some_and(|(until, _)| now < *until);
            let room = (rooms.unwrap_or_default().iter()).position(|a| a == account);
            let spare = h.spare();
            if !spare && !h.session.serve(scope) {
                continue;
            }
            let rank = (rests, same, spare, room.filter(|_| spare), i);
            if best.is_none_or(|b| rank < b) {
                best = Some(rank);
            }
        }
        let h = &mut self.held[best?.4];
        if !h.session.serve(scope) {
            return None;
        }
        h.busy = true;
        h.used = now;
        Some(h)
    }

    /// The accounts a session may start on, the one with the most room first.
    fn open<'a>(&'a self, rooms: &'a [AccountId], now: Instant) -> Vec<&'a AccountId> {
        let rests = |a: &&AccountId| self.resting.get(*a).is_some_and(|(until, _)| now < *until);
        rooms.iter().filter(|a| !rests(a)).collect()
    }

    /// Whether a spare may come within seconds, for a message that found none.
    fn coming(&self, rooms: &[AccountId], now: Instant) -> bool {
        let room = self.total() < MOST
            || !self.ending.is_empty()
            || self.held.iter().any(|h| !h.busy && !h.spare());
        !self.starting.is_empty()
            || (room && !before(self.paused_until, now) && !self.open(rooms, now).is_empty())
    }

    fn end(&mut self, at: usize) -> String {
        let id = self.held.remove(at).session.session;
        self.ending.insert(id.clone(), true);
        id
    }

    /// Those the node couldn't end when it was last asked, to ask again.
    fn unended(&mut self) -> Vec<String> {
        let asks = self.ending.iter_mut().filter(|(_, asking)| !**asking);
        asks.map(|(id, asking)| {
            *asking = true;
            id.clone()
        })
        .collect()
    }

    fn end_where(&mut self, which: impl Fn(&Held) -> bool) -> Vec<String> {
        let mut ended = Vec::new();
        while let Some(i) = self.held.iter().position(&which) {
            ended.push(self.end(i));
        }
        ended
    }

    /// How many spares run or are starting on `account`.
    fn spares_on(&self, account: &AccountId) -> usize {
        let held = self.held.iter().filter(|h| h.spare());
        held.map(|h| h.session.account())
            .chain(&self.starting)
            .filter(|a| *a == account)
            .count()
    }

    /// What to end and start now, so that the right number of spares are ready.
    fn plan(&mut self, rooms: Option<&[AccountId]>, low: bool, now: Instant) -> Steps {
        let mut steps = Steps {
            end: self
                .end_where(|h| !h.busy && (h.spent(now) || !has_room(rooms, h.session.account()))),
            start: Vec::new(),
        };
        steps.end.extend(self.unended());
        let want = if low {
            LOW_MEMORY_SPARES
        } else if before(self.burst_until, now) {
            BURST_SPARES
        } else {
            SPARES
        };
        // Only ready ones count here, so one is never ended for another still starting.
        while self.held.iter().filter(|h| h.spare()).count() > want {
            let spares = self.held.iter().enumerate().filter(|(_, h)| h.spare());
            let crowded = spares.max_by_key(|(_, h)| self.spares_on(h.session.account()));
            let at = crowded.expect("there is one").0;
            steps.end.push(self.end(at));
        }
        if before(self.paused_until, now) {
            return steps;
        }
        let rooms = rooms.unwrap_or_default();
        loop {
            let open = self.open(rooms, now);
            let Some(account) = open.into_iter().min_by_key(|a| self.spares_on(a)).cloned() else {
                break;
            };
            let spares = self.held.iter().filter(|h| h.spare()).count() + self.starting.len();
            // Two spares on one account fail together, so one more starts on another account that
            // has room, and the crowded one ends once that is ready.
            let apart = want > 1
                && spares == want
                && self.spares_on(&account) == 0
                && rooms.iter().filter(|a| self.spares_on(a) > 0).count() == 1;
            if spares >= want && !apart {
                break;
            }
            if self.total() < MOST {
                self.starting.push(account.clone());
                steps.start.push(account);
                continue;
            }
            // Only the usual spares are worth ending a conversation's session for.
            let short = want.min(SPARES).saturating_sub(spares + self.ending.len());
            let idle = self.held.iter().enumerate();
            let longest = idle
                .filter(|(_, h)| !h.busy && !h.spare())
                .min_by_key(|(_, h)| h.used)
                .map(|(i, _)| i);
            match longest {
                Some(at) if short > 0 => steps.end.push(self.end(at)),
                _ => break,
            }
        }
        steps
    }

    /// `account` is left alone for a while, longer each time in a row.
    fn rest(&mut self, account: &AccountId, now: Instant) {
        let (until, times) = self.resting.entry(account.clone()).or_insert((now, 0));
        *until = now + REST.saturating_mul(1 << (*times).min(10)).min(REST_MOST);
        *times += 1;
    }

    /// A message failed on `account`, as when it hit its limit. Its spares would fail the next one
    /// too, so they are to end, unless no other account can take their place.
    fn failed(&mut self, account: &AccountId, rooms: &[AccountId], now: Instant) -> Vec<String> {
        self.rest(account, now);
        if self.open(rooms, now).is_empty() {
            return Vec::new();
        }
        self.end_where(|h| h.spare() && h.session.account() == account)
    }

    /// One that was starting on `account` is ready, or why it isn't.
    fn started(&mut self, account: &AccountId, got: Result<Session, &Failed>, now: Instant) {
        if let Some(i) = self.starting.iter().position(|a| a == account) {
            self.starting.remove(i);
        }
        match got {
            Ok(session) => {
                self.resting.remove(account);
                self.held.push(Held {
                    session,
                    busy: false,
                    messages: 0,
                    tokens: tokens(said::INSTRUCTIONS),
                    used: now,
                });
            }
            Err(Failed {
                reason: Reason::Stopped | Reason::Replacing | Reason::Full,
                why,
            }) => {
                self.refused = why.clone();
                self.paused_until = Some(now + PAUSE);
            }
            Err(_) => self.rest(account, now),
        }
    }
}

/// What the pool asks of a node: [`FrontLine`], but for tests.
pub trait Node: Send + Sync {
    fn start(&self, start: &Start) -> Result<Session, Failed>;
    fn send(&self, say: &Say, on: &mut dyn FnMut(Piece)) -> Result<String, Failed>;
    fn end(&self, session: &str) -> Result<(), Failed>;
    /// The ids of every session that runs.
    fn running(&self) -> Result<Vec<String>, Failed>;
    /// Whether the connection is lost, and every session with it.
    fn lost(&self) -> bool;
    /// Drop the connection, which ends every session.
    fn close(&self);
}

impl Node for FrontLine {
    fn start(&self, start: &Start) -> Result<Session, Failed> {
        FrontLine::start(self, start)
    }

    fn send(&self, say: &Say, on: &mut dyn FnMut(Piece)) -> Result<String, Failed> {
        FrontLine::send(self, say, on)
    }

    fn end(&self, session: &str) -> Result<(), Failed> {
        FrontLine::end(self, session)
    }

    fn running(&self) -> Result<Vec<String>, Failed> {
        let id = |s: &serde_json::Value| s["session"].as_str().map(String::from);
        Ok(self.list()?.iter().filter_map(id).collect())
    }

    fn lost(&self) -> bool {
        FrontLine::lost(self)
    }

    fn close(&self) {
        FrontLine::close(self)
    }
}

/// What the pool reads of the app and this Mac.
pub trait Desk: Send + Sync {
    fn connect(&self) -> Result<Arc<dyn Node>, String>;
    /// Read as each message comes, so it is quick.
    fn switches(&self) -> Switches;
    /// `project`'s access as it is now. Read as each message comes too.
    fn epochs(&self, project: &str) -> io::Result<Epochs>;
    /// The accounts with room for a session, the one with the most first. One login that has two
    /// accounts here is there once. It may take seconds.
    fn accounts(&self) -> Result<Vec<AccountId>, String>;
    /// Whether this Mac is short of memory.
    fn memory_low(&self) -> bool;
}

/// Why a message gets no session: it goes the way it went before there was a front line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NoSession {
    /// AI Enabled is off, everything is stopped, or no project has Instant replies on.
    Off,
    /// This Mac's node can't be used, or starts no session now: why, in words for a person.
    Node(String),
    /// No account has room.
    Accounts,
    /// Every session is answering someone, and there can be no more.
    Full,
    /// One was coming but wasn't ready in time.
    Late,
    /// Who can read the channel can't be told now.
    Unchecked,
}

impl std::fmt::Display for NoSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            NoSession::Off => "Instant replies are off.",
            NoSession::Node(why) => why,
            NoSession::Accounts => "No Claude account has room for an instant reply.",
            NoSession::Full => "Every instant-reply session is busy.",
            NoSession::Late => "No instant-reply session was ready in time.",
            NoSession::Unchecked => "Who can read this channel can't be checked now.",
        })
    }
}

struct State {
    book: Book,
    node: Option<Arc<dyn Node>>,
    /// Why there is no `node`.
    unreachable: String,
    /// When it last tried to reach one, unless its sessions were ended on purpose since.
    tried: Option<Instant>,
    rooms: Option<Vec<AccountId>>,
    /// As last looked at: some project has Instant replies on, AI Enabled is on and nothing is
    /// stopped.
    ai: bool,
    /// Between [`Halt::halt`] and [`Halt::resume`].
    halted: bool,
    low_until: Option<Instant>,
    closed: bool,
}

impl State {
    fn on(&self) -> bool {
        self.ai && !self.halted && !self.closed
    }

    /// Whether `node` is the one its sessions run on still.
    fn is_on(&self, node: &Arc<dyn Node>) -> bool {
        self.node.as_ref().is_some_and(|n| Arc::ptr_eq(n, node))
    }
}

struct Inner {
    desk: Box<dyn Desk>,
    state: Mutex<State>,
    /// Something changed in `state`.
    changed: Condvar,
}

/// The sessions of this Mac's front line. They all end when it is dropped.
pub struct Pool(Arc<Inner>);

/// A session that is one message's to use. Dropped without a message, the session is free for
/// its conversation's next one.
pub struct Taken {
    inner: Arc<Inner>,
    session: Session,
    scope: Scope,
    first: bool,
}

/// How each session starts.
fn start_on(account: AccountId) -> Start {
    Start {
        runtime: "claude".into(),
        model: said::MODEL.into(),
        effort: Some(said::EFFORT.into()),
        account,
        system: said::INSTRUCTIONS.into(),
    }
}

impl Pool {
    /// The pool of this Mac, from here on ready for messages. It ends its sessions on a Stop.
    pub fn open(bridge: Arc<KitchenBridge>, stop: &Arc<Stop>) -> Arc<Pool> {
        let desk = Mac {
            bridge,
            readers: Readers::default(),
            stop: stop.clone(),
        };
        let pool = Arc::new(Pool::with(Box::new(desk)));
        stop.govern(Arc::new(Halts(Arc::downgrade(&pool.0))));
        pool
    }

    pub fn with(desk: Box<dyn Desk>) -> Pool {
        let inner = Arc::new(Inner {
            desk,
            state: Mutex::new(State {
                book: Book::default(),
                node: None,
                unreachable: NOT_READY.into(),
                tried: None,
                rooms: None,
                ai: false,
                halted: false,
                low_until: None,
                closed: false,
            }),
            changed: Condvar::new(),
        });
        let (looks, reads) = (inner.clone(), inner.clone());
        stop::spawn("front-line", move || looks.keep());
        stop::spawn("front-line-accounts", move || reads.keep_accounts());
        Pool(inner)
    }

    /// A session for a message of `scope`, now or within `within` if one is on its way. It is
    /// bound to the access its author and channel have now, whatever the message was saved under,
    /// so build what it is told after this returns.
    pub fn take(&self, scope: &Scope, within: Duration) -> Result<Taken, NoSession> {
        self.take_one(scope, within, None)
    }

    /// Another session for a message that has had one on the account `than`: on a different one if
    /// that is ready now. Each account here is a login of its own (`limit_move::with_room`), so
    /// the two share no limit. It is no new message, so it doesn't count towards a burst.
    pub fn take_beside(
        &self,
        scope: &Scope,
        within: Duration,
        than: &AccountId,
    ) -> Result<Taken, NoSession> {
        self.take_one(scope, within, Some(than))
    }

    fn take_one(
        &self,
        scope: &Scope,
        within: Duration,
        than: Option<&AccountId>,
    ) -> Result<Taken, NoSession> {
        let inner = &self.0;
        let until = Instant::now() + within;
        let mut noted = than.is_some();
        loop {
            let switches = inner.desk.switches();
            // Before the lock and read again each time round: it may change while this waits.
            let epochs = inner.desk.epochs(&scope.project);
            let mut s = inner.lock();
            inner.switch(&mut s, switches);
            if !s.on() {
                inner.tend(&mut s);
                return Err(NoSession::Off);
            }
            let epochs = epochs.map_err(|e| {
                eprintln!("yoke: an instant reply waits on who can read its channel: {e}");
                NoSession::Unchecked
            })?;
            let now = Instant::now();
            if !std::mem::replace(&mut noted, true) {
                s.book.note(now);
            }
            inner.end_stale(&mut s, &scope.project, &epochs);
            let scope = Scope {
                epoch: epochs.now(&scope.author, &scope.channel),
                ..scope.clone()
            };
            let State {
                book, rooms, node, ..
            } = &mut *s;
            if node.is_none() {
                return Err(NoSession::Node(s.unreachable.clone()));
            }
            if let Some(h) = book.take(&scope, rooms.as_deref(), than, now) {
                let taken = Taken {
                    inner: inner.clone(),
                    session: h.session.clone(),
                    first: h.messages == 0,
                    scope,
                };
                // Its replacement starts now, not at the next look.
                inner.tend(&mut s);
                return Ok(taken);
            }
            inner.tend(&mut s);
            let known = s.rooms.as_deref();
            if known.is_some_and(|r| !s.book.coming(r, now)) {
                return Err(if known.is_some_and(<[_]>::is_empty) {
                    NoSession::Accounts
                } else if s.book.total() >= MOST {
                    NoSession::Full
                } else if before(s.book.paused_until, now) {
                    NoSession::Node(s.book.refused.clone())
                } else {
                    // What the node said can be a program's raw error: it is in the log.
                    NoSession::Node(NOT_STARTED.into())
                });
            }
            let left = until.saturating_duration_since(now);
            if left.is_zero() {
                return Err(NoSession::Late);
            }
            drop(inner.wait(s, left));
        }
    }

    /// End a session, as when its answer took too long: [`Taken::send`] then fails with
    /// [`Reason::Gone`].
    pub fn end(&self, session: &str) {
        let mut s = self.0.lock();
        let ids = s.book.end_where(|h| h.session.session == session);
        self.0.end_each(&s, ids);
        self.0.tend(&mut s);
    }

    /// End every session of `project`, those answering too: its Instant replies went off.
    pub fn leave(&self, project: &str) {
        self.0.leave(project);
    }

    /// Why no message can have a session now, in words for a person. None while one can or may
    /// soon, and while instant replies are off or everything is stopped.
    pub fn trouble(&self) -> Option<String> {
        let s = self.0.lock();
        if !s.on() {
            return None;
        }
        if s.node.is_none() {
            return Some(s.unreachable.clone()).filter(|why| why != NOT_READY);
        }
        let rooms = s.rooms.as_deref()?;
        if rooms.is_empty() {
            return Some(NoSession::Accounts.to_string());
        }
        let none = s.book.held.is_empty() && !s.book.coming(rooms, Instant::now());
        none.then(|| NOT_STARTED.into())
    }

    /// Someone's access in `project`, or a channel's readers or agents, changed, and the new
    /// epoch is saved: end the sessions that knew what was allowed before. The pool notices by
    /// itself too, within seconds.
    pub fn access_changed(&self, project: &str, epochs: &Epochs) {
        let mut s = self.0.lock();
        self.0.end_stale(&mut s, project, epochs);
        self.0.tend(&mut s);
    }
}

impl Drop for Pool {
    fn drop(&mut self) {
        let mut s = self.0.lock();
        s.closed = true;
        if let Some(node) = s.node.take() {
            node.close();
        }
        self.0.changed.notify_all();
    }
}

impl Taken {
    pub fn session(&self) -> &Session {
        &self.session
    }

    /// Whether it has seen nothing of this conversation yet: it needs the facts that don't
    /// change, and the recent chat.
    pub fn first(&self) -> bool {
        self.first
    }

    /// Give it the message, as [`FrontLine::send`] does. A session that fails one is ended.
    pub fn send(self, text: &str, mut on: impl FnMut(Piece)) -> Result<String, Failed> {
        let gone = |why: &str| Failed {
            reason: Reason::Gone,
            why: why.into(),
        };
        let id = &self.session.session;
        let node = {
            let s = self.inner.lock();
            let held = s.book.held.iter().any(|h| h.session.session == *id);
            let node = s.node.clone().filter(|_| held);
            node.ok_or_else(|| gone("That session has ended."))?
        };
        let current = || {
            if !self.inner.still_on() {
                return Err(gone(&NoSession::Off.to_string()));
            }
            match self.inner.desk.epochs(&self.scope.project) {
                Ok(e) => {
                    let bound = self.session.bound();
                    let same = bound.is_some_and(|b| b.is_current(&self.scope.project, &e));
                    same.then_some(())
                        .ok_or_else(|| gone("Who can read this channel changed."))
                }
                Err(e) => {
                    eprintln!("yoke: couldn't check who an instant reply is for: {e}");
                    Err(gone(&NoSession::Unchecked.to_string()))
                }
            }
        };
        let answer = current().and_then(|()| {
            let say = Say {
                session: id.clone(),
                scope: self.scope.clone(),
                text: text.into(),
            };
            let said = node.send(&say, &mut on).map_err(|e| {
                // Off ends the session, which the node can't tell from its being lost.
                if self.inner.still_on() {
                    e
                } else {
                    gone(&NoSession::Off.to_string())
                }
            })?;
            // It may have changed while the session wrote, before anyone ended it.
            current().map(|()| said)
        });
        let mut s = self.inner.lock();
        match &answer {
            Ok(said) => {
                let mut held = s.book.held.iter_mut();
                if let Some(h) = held.find(|h| h.session.session == *id) {
                    h.messages += 1;
                    h.tokens += tokens(text) + tokens(said);
                }
            }
            Err(e) => {
                let mut ids = s.book.end_where(|h| h.session.session == *id);
                if e.reason == Reason::Failed {
                    let State { book, rooms, .. } = &mut *s;
                    let rooms = rooms.as_deref().unwrap_or_default();
                    ids.extend(book.failed(self.session.account(), rooms, Instant::now()));
                }
                self.inner.end_each(&s, ids);
            }
        }
        drop(s);
        answer
    }
}

impl Drop for Taken {
    fn drop(&mut self) {
        let mut s = self.inner.lock();
        let id = &self.session.session;
        if let Some(h) = s.book.held.iter_mut().find(|h| h.session.session == *id) {
            h.busy = false;
            h.used = Instant::now();
        }
        self.inner.tend(&mut s);
        // A message of the same conversation may be waiting for it.
        self.inner.changed.notify_all();
    }
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn wait<'a>(&self, s: MutexGuard<'a, State>, most: Duration) -> MutexGuard<'a, State> {
        let waited = self.changed.wait_timeout(s, most);
        waited.unwrap_or_else(|e| e.into_inner()).0
    }

    /// Note the app's switches. Whatever waited for instant replies to be on is told.
    fn switch(&self, s: &mut State, now: Switches) {
        let was = std::mem::replace(&mut s.ai, now.ai && !now.stopped);
        if s.ai && !was {
            self.changed.notify_all();
        }
    }

    /// Read the app's switches now: whether a message may still be given and answered.
    fn still_on(self: &Arc<Self>) -> bool {
        let switches = self.desk.switches();
        let mut s = self.lock();
        self.switch(&mut s, switches);
        if !s.on() {
            self.tend(&mut s);
        }
        s.on()
    }

    /// Do what the book says is due.
    fn tend(self: &Arc<Self>, s: &mut State) {
        let Some(node) = s.node.clone() else {
            return;
        };
        if !s.on() {
            // The node ends all this connection started, even those not ready yet, whose ids
            // nobody here knows. A start still waiting fails, and is no part of the next book.
            // The node counts one towards its own limit until nothing of it runs.
            s.node = None;
            s.unreachable = NOT_READY.into();
            s.tried = None;
            s.book = Book::default();
            node.close();
            // A message waiting for a session gets none.
            self.changed.notify_all();
            return;
        }
        let now = Instant::now();
        let low = before(s.low_until, now);
        let steps = s.book.plan(s.rooms.as_deref(), low, now);
        self.end_each(s, steps.end);
        for account in steps.start {
            let (inner, node) = (self.clone(), node.clone());
            // one-shot: starts one session.
            std::thread::spawn(move || {
                let got = node.start(&start_on(account.clone()));
                let mut s = inner.lock();
                if !s.is_on(&node) {
                    return;
                }
                if let Err(e) = &got {
                    eprintln!("yoke: an instant-reply session didn't start: {}", e.why);
                }
                s.book
                    .started(&account, got.as_ref().cloned(), Instant::now());
                inner.tend(&mut s);
                inner.changed.notify_all();
            });
        }
    }

    /// Ask the node to end `ids`, which the book has as ending.
    fn end_each(self: &Arc<Self>, s: &State, ids: Vec<String>) {
        let Some(node) = &s.node else {
            return;
        };
        for id in ids {
            let (inner, node) = (self.clone(), node.clone());
            // one-shot: ends one session.
            std::thread::spawn(move || {
                let ended = node.end(&id);
                let mut s = inner.lock();
                if !s.is_on(&node) {
                    return;
                }
                match ended {
                    Ok(()) => {
                        s.book.ending.remove(&id);
                        inner.tend(&mut s);
                    }
                    // Some of it may still run, so it counts until a later look ends it.
                    Err(e) => {
                        eprintln!("yoke: an instant-reply session didn't end: {}", e.why);
                        if let Some(asking) = s.book.ending.get_mut(&id) {
                            *asking = false;
                        }
                    }
                }
                inner.changed.notify_all();
            });
        }
    }

    /// End the sessions of `project` bound under access that has changed.
    fn end_stale(self: &Arc<Self>, s: &mut State, project: &str, epochs: &Epochs) {
        let ids = s.book.end_where(|h| {
            let bound = h.session.bound().filter(|b| b.project == project);
            bound.is_some_and(|b| !b.is_current(project, epochs))
        });
        self.end_each(s, ids);
    }

    fn leave(self: &Arc<Self>, project: &str) {
        let mut s = self.lock();
        let of = |h: &Held| h.session.bound().is_some_and(|b| b.project == project);
        let ids = s.book.end_where(of);
        self.end_each(&s, ids);
        self.tend(&mut s);
    }

    /// Look at everything the book goes by, every [`LOOK`], until the pool is dropped.
    fn keep(self: Arc<Self>) {
        let mut counted = Instant::now();
        loop {
            let low = self.desk.memory_low();
            let switches = self.desk.switches();
            let (node, projects) = {
                let mut s = self.lock();
                if s.closed {
                    return;
                }
                self.switch(&mut s, switches);
                if low {
                    s.low_until = Some(Instant::now() + LOW_FOR);
                }
                if s.node.as_ref().is_some_and(|n| n.lost()) {
                    // Every session ended with it.
                    s.node = None;
                    s.unreachable = "This Mac's Yoke node closed the connection.".into();
                    s.book = Book::default();
                }
                let due = s.tried.is_none_or(|t| t.elapsed() >= RECONNECT);
                if s.on() && s.node.is_none() && due {
                    s.tried = Some(Instant::now());
                    drop(s);
                    self.connect();
                    s = self.lock();
                }
                self.tend(&mut s);
                let bound = s.book.held.iter().filter_map(|h| h.session.bound());
                let projects: std::collections::BTreeSet<String> =
                    bound.map(|b| b.project.clone()).collect();
                (s.node.clone(), projects)
            };
            for project in projects {
                match self.desk.epochs(&project) {
                    Ok(epochs) => self.end_stale(&mut self.lock(), &project, &epochs),
                    // What a session knows may no longer be its channel's to read.
                    Err(e) => {
                        eprintln!("yoke: couldn't check who instant replies are for: {e}");
                        self.leave(&project);
                    }
                }
            }
            if let Some(node) = node.filter(|_| counted.elapsed() >= COUNT) {
                counted = Instant::now();
                self.count(&node);
            }
            let s = self.lock();
            if s.closed {
                return;
            }
            drop(self.wait(s, LOOK));
        }
    }

    fn connect(self: &Arc<Self>) {
        let got = self.desk.connect();
        let mut s = self.lock();
        match got {
            Ok(node) if s.closed => node.close(),
            Ok(node) => s.node = Some(node),
            Err(why) => s.unreachable = why,
        }
    }

    /// Forget the sessions that ended by themselves, so a spare that crashed is replaced before
    /// anyone needs it. One in use tells whoever uses it.
    fn count(self: &Arc<Self>, node: &Arc<dyn Node>) {
        let idle = |s: &State| -> Vec<String> {
            let idle = s.book.held.iter().filter(|h| !h.busy);
            idle.map(|h| h.session.session.clone()).collect()
        };
        // Taken first, so one started meanwhile isn't thought gone.
        let had = idle(&self.lock());
        let Ok(running) = node.running() else {
            return;
        };
        let mut s = self.lock();
        if !s.is_on(node) {
            return;
        }
        let gone = |h: &Held| {
            let id = &h.session.session;
            !h.busy && had.contains(id) && !running.contains(id)
        };
        s.book.held.retain(|h| !gone(h));
        self.tend(&mut s);
    }

    /// Read which accounts have room every [`ACCOUNTS`], while instant replies are on.
    fn keep_accounts(self: Arc<Self>) {
        loop {
            let mut s = self.lock();
            while !s.on() {
                if s.closed {
                    return;
                }
                s = self.wait(s, ACCOUNTS);
            }
            drop(s);
            let got = self.desk.accounts();
            let mut s = self.lock();
            match got {
                Ok(rooms) => s.rooms = Some(rooms),
                // What was read before still stands.
                Err(e) => eprintln!("yoke: couldn't read which accounts have room: {e}"),
            }
            self.tend(&mut s);
            self.changed.notify_all();
            let next = Instant::now() + ACCOUNTS;
            while !s.closed && Instant::now() < next {
                s = self.wait(s, next.saturating_duration_since(Instant::now()));
            }
        }
    }
}

/// The pool as global Stop halts it.
struct Halts(std::sync::Weak<Inner>);

impl Halts {
    fn set(&self, halted: bool) {
        if let Some(inner) = self.0.upgrade() {
            let mut s = inner.lock();
            s.halted = halted;
            inner.tend(&mut s);
            inner.changed.notify_all();
        }
    }
}

impl Halt for Halts {
    fn halt(&self) {
        self.set(true);
    }

    fn settle(&self) {
        // Halting closed their connection: whatever the node still ends is no part of the pool,
        // and what starts next has a connection of its own.
    }

    fn resume(&self) {
        self.set(false);
    }
}

/// This Mac and its app.
struct Mac {
    bridge: Arc<KitchenBridge>,
    readers: Readers,
    stop: Arc<Stop>,
}

impl Desk for Mac {
    fn connect(&self) -> Result<Arc<dyn Node>, String> {
        let home: PathBuf = crate::store::home();
        Ok(Arc::new(FrontLine::open(&home)?))
    }

    fn switches(&self) -> Switches {
        let config = self.bridge.config();
        let mut on = config.instant_replies.iter();
        let works = on.any(|p| self.bridge.instant_replies_work(p));
        Switches {
            stopped: self.stop.is_stopped(),
            ai: !config.no_ai_enabled && works,
        }
    }

    fn epochs(&self, project: &str) -> io::Result<Epochs> {
        // A message already under way is given to no other session, and no answer to it counts.
        if !self.bridge.instant_replies_work(project) {
            return Err(io::Error::other(NoSession::Off.to_string()));
        }
        self.readers.epochs(self.bridge.store().dir(), project)
    }

    fn accounts(&self) -> Result<Vec<AccountId>, String> {
        let ids = crate::limit_move::with_room(&self.bridge).map_err(|e| e.to_string())?;
        Ok(ids
            .into_iter()
            .filter_map(|id| AccountId::try_from(id).ok())
            .collect())
    }

    fn memory_low(&self) -> bool {
        free_memory().is_some_and(|free| f64::from(free) < ROOM_MIN_MEMORY)
    }
}

/// The share of memory macOS could still hand out, 0 to 100.
#[cfg(target_os = "macos")]
fn free_memory() -> Option<i32> {
    let mut level: i32 = 0;
    let mut len = std::mem::size_of::<i32>();
    // SAFETY: the name is NUL-terminated, and the call writes at most `len` bytes into `level`.
    let r = unsafe {
        libc::sysctlbyname(
            c"kern.memorystatus_level".as_ptr(),
            (&raw mut level).cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    (r == 0 && len == std::mem::size_of::<i32>()).then_some(level)
}

#[cfg(not(target_os = "macos"))]
fn free_memory() -> Option<i32> {
    None
}

#[cfg(test)]
pub(crate) mod tests;
