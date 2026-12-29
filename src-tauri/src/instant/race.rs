//! One message on the front line, from its first session to its reply (sections 6.8 and 6.9 of
//! `docs/superpowers/specs/2026-12-22-instant-concierge-design.md`). A session that is slow to
//! say anything gets company from one on another account, the first with a usable decision line
//! wins, and Yoke says or decides something itself when neither is in time.
//!
//! [`Race`] goes by the events and the time it is given, and starts nothing itself. [`run`] gives
//! it both, with the sessions of a [`Pool`]. What is decided and shown goes through the message's
//! record ([`Side`]), which takes one decision whoever asks.

use std::io;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use super::node::{Failed, Piece};
use super::pool::{NoSession, Pool, Taken};
use super::record::Record;
use super::said::{self, Heard, Roster, Said};
use super::scope::Scope;
use super::session::{AccountId, Session};
use super::steps::{Hands, Line};
use crate::bridge::KitchenBridge;
use crate::chat::Threads;
use crate::message_timing::{self, Stage, Who};
use crate::yoked::front::Reason;

/// What the window shows while no words have come. It is never saved in the thread.
pub const READING: &str = "I'm reading this now and will reply here.";

/// When Yoke does what about a message, from when it was saved.
#[derive(Debug, Clone, Copy)]
pub struct Times {
    /// No decision yet: a second session gets the message too.
    pub race: Duration,
    /// No words shown yet: [`READING`] shows.
    pub reading: Duration,
    /// No decision yet: Yoke makes it.
    pub decide: Duration,
    /// The reply isn't whole yet: Yoke finishes it. Well before `saved_handoff` takes it that nobody
    /// runs the session any more.
    pub finish: Duration,
}

pub const TIMES: Times = Times {
    race: Duration::from_millis(1_200),
    reading: Duration::from_millis(1_800),
    decide: Duration::from_secs(8),
    finish: Duration::from_secs(30),
};

/// Sessions one message may use, so that a fault they share doesn't use up every spare.
const SESSIONS: usize = 3;

/// The message's own side: its words, its record and the window.
pub trait Side: Send + Sync {
    /// The message as a session is given it. Asked once a session is taken, so that the facts in
    /// it are what its readers may see by then. `first`: the session has seen nothing yet.
    fn turn(&self, first: bool) -> Result<String, String>;
    /// `Roster::line`.
    fn line(&self, heard: &Heard) -> Option<Line>;
    /// `Record::line`. False too when it was taken but none of the session's words may show, as
    /// when Yoke gave the message to another agent than it chose.
    fn decide(&self, session: &str, line: Line) -> io::Result<bool>;
    /// Show `text`, all of the reply so far, if `Record::publish` lets it. False: no more of it
    /// may show.
    fn write(&self, session: &str, text: &str) -> io::Result<bool>;
    /// `Record::finish`. Whether the reply is `text`, and not a line of Yoke's in its place.
    fn finish(&self, session: &str, text: &str) -> io::Result<bool>;
    /// `Record::session_ended`.
    fn ended(&self, session: &str) -> io::Result<()>;
    /// `Record::go_on_without_session`.
    fn go_on(&self) -> io::Result<()>;
    /// Show [`READING`].
    fn reading(&self);
    /// Take back whatever the window shows that isn't in the thread.
    fn clear(&self);
    fn reached(&self, stage: Stage, by: Option<&Session>);
}

/// The sessions a race runs on.
trait Lanes {
    /// Give the message to another session, on another account than `than` if one is ready,
    /// within `within`. What comes of it is an [`Event`].
    fn start(&self, than: &AccountId, within: Duration);
    fn end(&self, session: &str);
    /// End every session but `keep`, those still being started too.
    fn close(&self, keep: Option<&str>);
}

enum Event {
    /// A session has been given the message.
    Began(Session),
    NoSession(NoSession),
    /// All a session has written so far.
    Wrote(String, String),
    Done(String, Result<String, Failed>),
}

struct Race<'a> {
    side: &'a dyn Side,
    lanes: &'a dyn Lanes,
    times: Times,
    /// Those that may still decide, or the one that did.
    running: Vec<Session>,
    /// How many are being started.
    coming: usize,
    /// How many were ever asked for.
    asked: usize,
    /// The account of the latest one.
    last: AccountId,
    raced: bool,
    /// The one whose decision was taken, and what it was.
    winner: Option<(String, Said)>,
    /// What the winner has written that isn't shown yet.
    unshown: Option<String>,
    /// The winner's words show.
    words: bool,
    reading: bool,
    over: bool,
}

impl<'a> Race<'a> {
    fn new(side: &'a dyn Side, lanes: &'a dyn Lanes, times: Times, first: Session) -> Race<'a> {
        side.reached(Stage::Given, Some(&first));
        Race {
            side,
            lanes,
            times,
            last: first.account().clone(),
            running: vec![first],
            coming: 0,
            asked: 1,
            raced: false,
            winner: None,
            unshown: None,
            words: false,
            reading: false,
            over: false,
        }
    }

    /// When the next thing is due that [`Race::tick`] does.
    fn due(&self) -> Duration {
        let t = &self.times;
        let undecided = self.winner.is_none();
        let last = if undecided { t.decide } else { t.finish };
        [
            (undecided && !self.raced).then_some(t.race),
            (!self.words && !self.reading).then_some(t.reading),
        ]
        .into_iter()
        .flatten()
        .fold(last, Duration::min)
    }

    /// It is `at` since the message was saved.
    fn tick(&mut self, at: Duration) {
        if self.over {
            return;
        }
        let t = self.times;
        let done = match &self.winner {
            None if at >= t.decide => self.yoke_decides(),
            Some((id, _)) if at >= t.finish => {
                self.lanes.end(id);
                self.winner_gone()
            }
            _ => Ok(()),
        };
        self.check(done);
        if self.over {
            return;
        }
        if self.winner.is_none() && !self.raced && at >= t.race {
            self.raced = true;
            self.another(at);
        }
        if !self.words && !self.reading && at >= t.reading {
            self.reading = true;
            self.side.reading();
            self.side.reached(Stage::StandIn, None);
        }
    }

    fn event(&mut self, event: Event, at: Duration) {
        if self.over {
            return;
        }
        let done = match event {
            Event::Began(session) => {
                self.coming -= 1;
                self.last = session.account().clone();
                if self.winner.is_none() {
                    let second = !self.running.is_empty();
                    let stage = if second { Stage::Raced } else { Stage::Given };
                    self.side.reached(stage, Some(&session));
                    self.running.push(session);
                }
                Ok(())
            }
            Event::NoSession(why) => {
                self.coming -= 1;
                eprintln!("yoke: no other session for a message: {why}");
                self.unless_alone(at)
            }
            Event::Wrote(id, text) => self.wrote(&id, text),
            Event::Done(id, got) => self.done(&id, got, at),
        };
        self.check(done);
    }

    /// Show what the winner has written since the last time. Apart from [`Race::event`], so that
    /// many small pieces at once ask only once whether they may show.
    fn show(&mut self) {
        let Some(text) = self.unshown.take().filter(|_| !self.over) else {
            return;
        };
        let Some((id, _)) = self.winner.clone() else {
            return;
        };
        let done = self.side.write(&id, &text).map(|may| {
            if !may {
                self.lanes.end(&id);
                self.finished(false);
            } else if !std::mem::replace(&mut self.words, true) {
                let by = self.running.iter().find(|s| s.session == id);
                self.side.reached(Stage::FirstWords, by);
            }
        });
        self.check(done);
    }

    fn wrote(&mut self, id: &str, text: String) -> io::Result<()> {
        if !self.won(id) {
            self.hear(id, &said::hear(&text, false))?;
        }
        if self.won(id) {
            if let Heard::Said(_, reply) = said::hear(&text, false) {
                if !reply.is_empty() {
                    self.unshown = Some(reply.into());
                }
            }
        }
        Ok(())
    }

    fn done(&mut self, id: &str, got: Result<String, Failed>, at: Duration) -> io::Result<()> {
        match got {
            Ok(text) => {
                let heard = said::hear(&text, true);
                if !self.won(id) {
                    self.hear(id, &heard)?;
                }
                match (&self.winner, heard) {
                    // One that began again can end on another decision than was acted on.
                    (Some((by, took)), Heard::Said(said, reply)) if by == id && *took == said => {
                        let whole = self.side.finish(id, reply)?;
                        self.finished(whole);
                    }
                    (Some((by, _)), _) if by == id => return self.winner_gone(),
                    _ => {}
                }
                Ok(())
            }
            Err(e) if self.won(id) => {
                eprintln!("yoke: a session failed during its reply: {}", e.why);
                self.winner_gone()
            }
            Err(e) if self.runs(id) => {
                eprintln!("yoke: a session failed before its decision: {}", e.why);
                self.running.retain(|s| s.session != id);
                self.unless_alone(at)
            }
            Err(_) => Ok(()),
        }
    }

    /// The decision in what session `id` has written, if there is one and it is still wanted.
    fn hear(&mut self, id: &str, heard: &Heard) -> io::Result<()> {
        if self.winner.is_some() || !self.runs(id) {
            return Ok(());
        }
        let Some(line) = self.side.line(heard) else {
            return Ok(());
        };
        if line == Line::Unusable && self.running.len() + self.coming > 1 {
            // The other may do better.
            self.running.retain(|s| s.session != id);
            self.lanes.end(id);
            return Ok(());
        }
        let took = self.side.decide(id, line)?;
        self.side.reached(Stage::Decided, None);
        match heard {
            Heard::Said(said, _) if took => {
                self.winner = Some((id.into(), said.clone()));
                self.running.retain(|s| s.session == id);
                self.lanes.close(Some(id));
            }
            // The thread has Yoke's words, or the message was cancelled or refused meanwhile.
            _ => {
                self.lanes.close(None);
                self.finished(false);
            }
        }
        Ok(())
    }

    /// With nobody left on the message, give it to another session, or decide.
    fn unless_alone(&mut self, at: Duration) -> io::Result<()> {
        let alone = self.running.is_empty() && self.coming == 0 && self.winner.is_none();
        if alone && !self.another(at) {
            return self.yoke_decides();
        }
        Ok(())
    }

    fn another(&mut self, at: Duration) -> bool {
        let within = self.times.decide.saturating_sub(at);
        if self.asked == SESSIONS || within.is_zero() {
            return false;
        }
        self.asked += 1;
        self.coming += 1;
        self.lanes.start(&self.last, within);
        true
    }

    fn yoke_decides(&mut self) -> io::Result<()> {
        // First, so that nothing they still say costs anything.
        self.lanes.close(None);
        self.side.go_on()?;
        self.side.reached(Stage::Decided, None);
        self.finished(false);
        Ok(())
    }

    fn winner_gone(&mut self) -> io::Result<()> {
        if let Some((id, _)) = &self.winner {
            self.side.ended(id)?;
        }
        self.finished(false);
        Ok(())
    }

    /// `whole`: the thread has the words the window shows.
    fn finished(&mut self, whole: bool) {
        if !whole && (self.words || self.reading) {
            self.side.clear();
        }
        self.over = true;
    }

    /// A record that can't be read or saved: Yoke goes on from it later, as after a restart.
    fn check(&mut self, done: io::Result<()>) {
        if let Err(e) = done {
            eprintln!("yoke: a message's instant reply stopped: {e}");
            self.lanes.close(None);
            self.finished(false);
        }
    }

    fn won(&self, id: &str) -> bool {
        self.winner.as_ref().is_some_and(|(by, _)| by == id)
    }

    fn runs(&self, id: &str) -> bool {
        self.running.iter().any(|s| s.session == id)
    }
}

/// Which sessions a race has given the message, and whether it wants no more.
#[derive(Default)]
struct Gate {
    closed: bool,
    on: Vec<String>,
}

struct InPool {
    pool: Arc<Pool>,
    side: Arc<dyn Side>,
    scope: Scope,
    gate: Arc<Mutex<Gate>>,
    tell: Sender<Event>,
}

fn lock(gate: &Mutex<Gate>) -> MutexGuard<'_, Gate> {
    gate.lock().unwrap_or_else(|e| e.into_inner())
}

/// Give `taken` the message and tell `tell` what comes of it, unless the race is over by now.
fn give(
    pool: &Pool,
    taken: Taken,
    side: &dyn Side,
    gate: &Mutex<Gate>,
    tell: &Sender<Event>,
    began: bool,
) {
    let session = taken.session().clone();
    let id = session.session.clone();
    {
        let mut gate = lock(gate);
        if gate.closed {
            // One nobody has written to would only take up a place in the pool.
            if taken.first() {
                pool.end(&id);
            }
            return;
        }
        gate.on.push(id.clone());
    }
    // The race may be over whenever this tells it something: then nobody listens.
    if began {
        let _ = tell.send(Event::Began(session));
    }
    let got = match side.turn(taken.first()) {
        Ok(turn) => {
            let mut text = String::new();
            taken.send(&turn, |piece| {
                match piece {
                    Piece::Delta(more) => text.push_str(&more),
                    Piece::Text(all) => text = all,
                }
                let _ = tell.send(Event::Wrote(id.clone(), text.clone()));
            })
        }
        Err(why) => Err(Failed {
            reason: Reason::Bad,
            why,
        }),
    };
    let _ = tell.send(Event::Done(id, got));
}

impl InPool {
    fn give(
        &self,
        taken: impl FnOnce(&Pool, &Scope) -> Result<Taken, NoSession> + Send + 'static,
        began: bool,
    ) {
        let (pool, side, scope) = (self.pool.clone(), self.side.clone(), self.scope.clone());
        let (gate, tell) = (self.gate.clone(), self.tell.clone());
        // one-shot: gives one session one message. It ends with the session.
        std::thread::spawn(move || match taken(&pool, &scope) {
            Ok(taken) => give(&pool, taken, &*side, &gate, &tell, began),
            Err(why) => drop(tell.send(Event::NoSession(why))),
        });
    }
}

impl Lanes for InPool {
    fn start(&self, than: &AccountId, within: Duration) {
        let than = than.clone();
        self.give(
            move |pool, scope| pool.take_beside(scope, within, &than),
            true,
        );
    }

    fn end(&self, session: &str) {
        self.pool.end(session);
    }

    fn close(&self, keep: Option<&str>) {
        let on = {
            let mut gate = lock(&self.gate);
            gate.closed = true;
            std::mem::take(&mut gate.on)
        };
        for id in on.iter().filter(|id| Some(id.as_str()) != keep) {
            self.pool.end(id);
        }
    }
}

/// See a message of `scope` through to its reply, `first` being the session it goes to. It was
/// saved at `saved`, with its record left open for a session (`Record::receive`). It returns once
/// the reply is in the record, or Yoke has done its part.
pub fn run(pool: &Arc<Pool>, side: Arc<dyn Side>, scope: &Scope, first: Taken, saved: Instant) {
    run_by(TIMES, pool, side, scope, first, saved)
}

pub(crate) fn run_by(
    times: Times,
    pool: &Arc<Pool>,
    side: Arc<dyn Side>,
    scope: &Scope,
    first: Taken,
    saved: Instant,
) {
    let (tell, events) = mpsc::channel();
    let lanes = InPool {
        pool: pool.clone(),
        side: side.clone(),
        scope: scope.clone(),
        gate: Arc::default(),
        tell,
    };
    let mut race = Race::new(&*side, &lanes, times, first.session().clone());
    lanes.give(move |_, _| Ok(first), false);
    while !race.over {
        match events.recv_timeout(race.due().saturating_sub(saved.elapsed())) {
            Ok(event) => {
                race.event(event, saved.elapsed());
                while let Ok(event) = events.try_recv() {
                    race.event(event, saved.elapsed());
                }
                race.show();
            }
            Err(RecvTimeoutError::Timeout) => {}
            // `lanes` holds a sender.
            Err(RecvTimeoutError::Disconnected) => return,
        }
        race.tick(saved.elapsed());
    }
}

type Turn = Box<dyn Fn(bool) -> Result<String, String> + Send + Sync>;
type Write = Box<dyn Fn(&str, &str) -> io::Result<bool> + Send + Sync>;
type Window = Box<dyn Fn(Option<&str>) + Send + Sync>;

/// The [`Side`] of a message in the app: its record is `Threads`', and the times are kept.
pub struct InApp {
    pub threads: Arc<Threads>,
    pub bridge: Arc<KitchenBridge>,
    pub project: String,
    pub id: String,
    pub roster: Roster,
    /// [`Side::turn`].
    pub turn: Turn,
    /// [`Side::write`].
    pub write: Write,
    /// What shows under the message until the thread has a reply; None takes it back.
    pub window: Window,
}

impl InApp {
    fn record<T>(
        &self,
        word: impl FnOnce(&mut Record, &mut dyn Hands) -> io::Result<T>,
    ) -> io::Result<T> {
        let done = (self.threads).front_line(&self.bridge, &self.project, &self.id, word);
        done.map_err(|e| io::Error::other(e.to_string()))?
            .ok_or_else(|| io::Error::other("that message has no record"))
    }
}

impl Side for InApp {
    fn turn(&self, first: bool) -> Result<String, String> {
        (self.turn)(first)
    }

    fn line(&self, heard: &Heard) -> Option<Line> {
        self.roster.line(heard)
    }

    fn decide(&self, session: &str, line: Line) -> io::Result<bool> {
        self.record(|r, h| Ok(r.line(session, line, h)? && r.waits_on_session()))
    }

    fn write(&self, session: &str, text: &str) -> io::Result<bool> {
        (self.write)(session, text)
    }

    fn finish(&self, session: &str, text: &str) -> io::Result<bool> {
        self.record(|r, h| {
            r.finish(session, text, h)?;
            Ok(r.reply.written)
        })
    }

    fn ended(&self, session: &str) -> io::Result<()> {
        self.record(|r, h| r.session_ended(session, h))
    }

    fn go_on(&self) -> io::Result<()> {
        self.record(|r, h| r.go_on_without_session(h))
    }

    fn reading(&self) {
        (self.window)(Some(READING));
    }

    fn clear(&self) {
        (self.window)(None);
    }

    fn reached(&self, stage: Stage, by: Option<&Session>) {
        let who = by.map_or_else(Who::default, |s| Who {
            agent: None,
            model: Some(s.model.clone()),
            account: Some(s.account().as_str().into()),
        });
        let (dir, now) = (self.bridge.store().dir(), crate::chat::now_ms());
        message_timing::record(dir, &self.project, &self.id, stage, now, who);
    }
}

#[cfg(test)]
mod tests;
