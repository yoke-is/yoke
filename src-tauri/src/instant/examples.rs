//! Section 16.6's examples. Each is a script of what people, agents and Yoke do. It runs once
//! through, then again with Yoke stopped at every save in it: just before the save is written
//! and just after, and stopped once more while it recovers. The records and the handoff files
//! are real ones; what outlives Yoke (kitchen's queue, the thread, who may do what) is `World`.

use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::path::Path;

use super::files::{Files, Place};
use super::follow_up::{Ahead, Told};
use super::record::{Choice, DecisionState, Locked, Record, Records, State, Target, Why};
use super::said::{hear, Heard, Roster};
use super::scope::{
    Act, Approved, Counted, Epoch, Epochs, Hold, Refusal, Scope, Verdict, Writer, LEAD,
};
use super::session::{AccountId, Session};
use super::steps::{
    Hands, LeadTicket, Line, Outcome, Seat, Sent, Turn, LEAD_ANSWER, MAX_ATTEMPTS, TAKEN_QUIET,
};
use crate::audit::Approval;
use State::*;

const ID: &str = "01KD3Z9V6D2QJ8Y4R7T5W1X0AB";
const WORDS: &str = "Why is the sidebar slow?";
const FL: &str = "fl-01";

#[derive(Clone, Copy, PartialEq, Debug)]
enum Access {
    Fine,
    Removed,
    Viewer,
    NotAdmitted,
    Unchecked,
    /// The project's chat moved: the message itself is refused.
    Moved,
}

#[derive(Clone, Debug)]
struct Ticket {
    to: String,
    n: u32,
    words: bool,
}

/// Stop Yoke at save number `at`, before or after it is written, and with `twice` at the first
/// save it makes after starting again.
#[derive(Clone, Copy, Debug)]
struct Crash {
    at: usize,
    written: bool,
    twice: bool,
}

struct World {
    records: Records,
    files: Files,
    locked: Option<Locked>,
    author: Writer,
    target: Target,
    settled: bool,

    crash: Option<Crash>,
    crashed: bool,
    /// The session given the message is still there.
    session_alive: bool,
    saves: usize,
    /// Each save's handoff state, and the path they make.
    states: Vec<Option<State>>,
    path: Vec<(u32, State)>,

    now: u64,
    access: Access,
    /// Agents the channel doesn't hold.
    not_in_channel: BTreeSet<String>,
    lets_through: bool,
    full: bool,
    day: &'static str,
    stopped: bool,
    session_free: bool,
    seats: BTreeMap<String, Seat>,

    swarm_up: bool,
    says_no: BTreeSet<String>,
    reachable: bool,
    queue: Vec<Ticket>,
    /// Every ticket kitchen ever took: (agent, attempt).
    tickets: Vec<(String, u32)>,
    typed: Vec<u32>,
    /// Who was shown the person's words, by attempt.
    prints: Vec<(String, u32)>,
    turns: BTreeMap<u32, Turn>,
    posted: BTreeMap<u32, Outcome>,
    lead_asks: u32,
    lead_turn: Turn,
    stops: Vec<(String, u32)>,
    counts: BTreeSet<(String, String)>,
    thread: Vec<String>,

    /// The agent the lead passed it on to.
    passed_to: Option<String>,
    /// The researchers with nothing to do.
    free: Vec<Target>,
    ahead: Ahead,
    note: Option<(u64, String)>,
    /// The attempts the lead was told of, and those whose agent was asked for an update.
    told_lead: Vec<u32>,
    updates: Vec<u32>,
    /// The lead's turn on the findings hasn't started.
    lead_ticket: LeadTicket,
    moved_up: u32,
}

fn stop_here() -> io::Error {
    io::Error::new(io::ErrorKind::Interrupted, "Yoke stopped")
}

fn agent(name: &str) -> Target {
    Target {
        name: name.into(),
        researcher: name.starts_with("researcher"),
        words: false,
    }
}

fn with_words(name: &str) -> Target {
    Target {
        words: true,
        ..agent(name)
    }
}

fn sam() -> Writer {
    Writer::Guest {
        id: "m7".into(),
        name: "Sam".into(),
    }
}

impl World {
    fn new(dir: &Path, crash: Option<Crash>) -> World {
        World {
            records: Records::new(dir),
            files: Files::new(&dir.join("handoffs")),
            locked: None,
            author: Writer::Host,
            target: agent(LEAD),
            settled: false,
            crash,
            crashed: false,
            session_alive: false,
            saves: 0,
            states: Vec::new(),
            path: Vec::new(),
            now: 1_797_990_000_000,
            access: Access::Fine,
            not_in_channel: BTreeSet::new(),
            lets_through: true,
            full: false,
            day: "2026-12-22",
            stopped: false,
            session_free: true,
            seats: BTreeMap::new(),
            swarm_up: true,
            says_no: BTreeSet::new(),
            reachable: true,
            queue: Vec::new(),
            tickets: Vec::new(),
            typed: Vec::new(),
            prints: Vec::new(),
            turns: BTreeMap::new(),
            posted: BTreeMap::new(),
            lead_asks: 0,
            lead_turn: Turn::Unknown,
            stops: Vec::new(),
            counts: BTreeSet::new(),
            thread: Vec::new(),
            passed_to: None,
            free: Vec::new(),
            ahead: Ahead::Nothing,
            note: None,
            told_lead: Vec::new(),
            updates: Vec::new(),
            lead_ticket: LeadTicket::Queued,
            moved_up: 0,
        }
    }

    // ---- What Yoke does

    /// Run `op` on the saved record and then what follows from it. Stopped on the way, Yoke
    /// starts again. True when `op` ran to its end.
    fn attempt(&mut self, op: &dyn Fn(&mut Record, &mut World) -> io::Result<()>) -> bool {
        let locked = self.records.lock(ID).unwrap();
        let record = locked.read().unwrap();
        self.locked = Some(locked);
        let done = match record {
            Some(mut r) => op(&mut r, self).and_then(|()| r.tick(self)),
            // The receipt in the thread is all there is.
            None => self.receive_now(),
        };
        self.locked = None;
        match done {
            Ok(()) => true,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {
                self.crashed = true;
                self.session_alive = false;
                while !self.attempt(&|r, w| r.restart(w)) {}
                false
            }
            Err(e) => panic!("{e}"),
        }
    }

    fn receive_now(&mut self) -> io::Result<()> {
        let scope = Scope {
            project: "P".into(),
            channel: "general".into(),
            author: self.author.clone(),
            epoch: Epoch::default(),
        };
        let mut r = Record::receive(ID, scope, self.target.clone(), self.settled, self)?;
        r.tick(self)?;
        self.session_alive = true;
        Ok(())
    }

    fn receive(&mut self) {
        self.attempt(&|_, _| Ok(()));
    }

    /// A front-line session's step. A session doesn't outlive the Yoke that ran it.
    fn session(&mut self, op: &dyn Fn(&mut Record, &mut World) -> io::Result<()>) {
        if self.session_alive {
            self.attempt(op);
        }
    }

    fn line(&mut self, line: Line) {
        self.session(&|r, w| r.line(FL, line.clone(), w).map(|_| ()));
    }

    fn publish(&mut self) {
        self.session(&|r, w| r.publish(FL, w).map(|_| ()));
    }

    fn finish(&mut self, text: &str) {
        self.session(&|r, w| r.finish(FL, text, w));
    }

    /// A person's press. Stopped before it took, they press again.
    fn person(&mut self, op: &dyn Fn(&mut Record, &mut World) -> io::Result<()>) {
        while !self.attempt(op) {}
    }

    fn cancel(&mut self) {
        self.person(&|r, w| r.cancel(w));
    }

    fn approve(&mut self) {
        self.person(&|r, w| r.approve("host", 1, w));
    }

    fn steer(&mut self) {
        self.attempt(&|r, w| r.steer(w));
    }

    /// Yoke looks at the message again, as it does on a timer.
    fn tick(&mut self) {
        self.attempt(&|_, _| Ok(()));
    }

    fn restart(&mut self) {
        self.attempt(&|r, w| r.restart(w));
    }

    /// `ms` later, Yoke looks at it and follows it up.
    fn later(&mut self, ms: u64) {
        self.now += ms;
        self.follow_up();
    }

    fn follow_up(&mut self) {
        while !self.attempt(&|r, w| {
            r.tick(w)?;
            r.follow_up(w)
        }) {}
    }

    fn says(&self) -> Option<String> {
        self.record().follow.and_then(|f| f.line)
    }

    fn record(&self) -> Record {
        let locked = self.records.lock(ID).unwrap();
        locked.read().unwrap().expect("a record")
    }

    fn state(&self) -> Option<State> {
        self.record().state()
    }

    fn n(&self) -> u32 {
        self.record().handoff.expect("a handoff").n
    }

    fn to(&self) -> String {
        self.record().handoff.expect("a handoff").to.name
    }

    fn place(&self, n: u32) -> Place {
        let to = (self.tickets.iter()).find(|t| t.1 == n);
        let to = to.map_or_else(|| self.to(), |t| t.0.clone());
        self.files.look(&to, ID, n).unwrap()
    }

    // ---- What agents do

    /// `who` runs attempt `n`'s command. It gets the words or it doesn't.
    fn command(&mut self, who: &str, n: u32) -> bool {
        let got = self.files.take(who, ID, n).unwrap();
        if let Some(words) = &got {
            assert_eq!(words, WORDS);
            self.prints.push((who.into(), n));
            self.turns.insert(n, Turn::Running);
        }
        got.is_some()
    }

    /// The agent the message is with runs its ticket, and Yoke sees it. Stopped in `sending`,
    /// Yoke can't know whether there is a ticket: with none, the person asks again.
    fn takes(&mut self) {
        if self.state() == Some(Unconfirmed) && !self.queue.iter().any(|t| t.n == self.n()) {
            assert!(self.crashed, "no ticket, and Yoke never stopped");
            let words = self.record().handoff.unwrap().to.words;
            if words {
                // Never sent again. A reminder names it, and that is outside the record.
                let (to, n) = (self.to(), self.n());
                self.queue.push(Ticket { to, n, words });
            } else {
                self.person(&|r, w| match r.state() {
                    Some(Unconfirmed) => r.ask_again(w).map(|asked| assert!(asked)),
                    _ => Ok(()),
                });
                if self.state() == Some(Unconfirmed) {
                    return self.takes();
                }
            }
        }
        let n = self.n();
        let at = self.queue.iter().position(|t| t.n == n);
        let t = (self.queue).remove(at.unwrap_or_else(|| panic!("no ticket for attempt {n}")));
        if t.words {
            self.prints.push((t.to, t.n));
            self.turns.insert(t.n, Turn::Running);
        } else {
            assert!(self.command(&t.to.clone(), t.n), "the words for {t:?}");
        }
        self.tick();
    }

    /// Attempt `n`'s ticket runs once more, or late. It must print nothing.
    fn old_ticket_runs(&mut self, n: u32) {
        self.queue.retain(|t| t.n != n);
        let all: Vec<String> = (self.tickets.iter())
            .filter(|t| t.1 == n)
            .map(|t| t.0.clone())
            .collect();
        for who in all {
            assert!(!self.command(&who, n), "{who} got the words of attempt {n}");
        }
        self.tick();
    }

    fn posts(&mut self, what: Outcome) {
        let n = self.n();
        self.posted.insert(n, what);
        self.turns.insert(n, Turn::Over);
        self.tick();
    }

    fn lead_answers(&mut self) {
        self.lead_turn = Turn::Over;
        let n = self.n();
        self.posted.insert(n, Outcome::Answer);
        self.tick();
    }

    /// Its turn ends with nothing posted.
    fn interrupted(&mut self) {
        let n = self.n();
        self.turns.insert(n, Turn::Over);
    }

    /// From a new message to a handoff that is queued, with its reply shown.
    fn hand_over(&mut self) {
        self.receive();
        let to = self.target.clone();
        self.line(Line::Handoff(to));
        self.finish("On its way.");
    }

    // ---- What must hold

    fn ends(&self, state: State) {
        let r = self.record();
        assert_eq!(r.state(), Some(state), "{r:#?}");
        assert!(r.leftovers.is_empty() && r.returning.is_empty(), "{r:#?}");
    }

    fn ends_unanswered(&self) {
        self.ends(Ended);
        let r = self.record();
        assert_eq!(
            r.handoff.as_ref().and_then(|h| h.why),
            Some(Why::Unanswered)
        );
        assert!(r.left_unanswered());
    }

    fn tickets(&self) -> usize {
        self.tickets.len()
    }

    /// True of every message at every end, whatever stopped Yoke on the way.
    fn holds(&self) {
        let r = self.record();
        let once = |all: Vec<u32>, what: &str| {
            let set: BTreeSet<u32> = all.iter().copied().collect();
            assert_eq!(set.len(), all.len(), "{what} twice: {all:?}");
        };
        once(self.tickets.iter().map(|t| t.1).collect(), "a ticket");
        once(self.prints.iter().map(|t| t.1).collect(), "the words");
        once(self.typed.clone(), "a steer");
        let told: BTreeSet<_> = self.stops.iter().collect();
        assert_eq!(told.len(), self.stops.len(), "told to stop twice");
        assert!(self.thread.len() <= 1, "{:?}", self.thread);
        assert!(self.counts.len() <= 1, "{:?}", self.counts);
        assert_eq!(r.counted.is_some(), !self.counts.is_empty(), "{r:#?}");
        if self.state().is_some_and(State::is_final) && self.reachable {
            for n in 1..=self.n() {
                assert_eq!(self.place(n), Place::Nowhere, "attempt {n}'s file is left");
            }
        }
        for (a, b) in self.path.iter().zip(self.path.iter().skip(1)) {
            let new = b.0 == a.0 + 1 && a.1 == Withdrawn && b.1 == Saved;
            let words = r.target.words && b.0 == 1;
            assert!(new || a.1.may_become(b.1, words), "{a:?} > {b:?}");
        }
    }
}

impl Hands for World {
    fn now(&self) -> u64 {
        self.now
    }

    fn save(&mut self, record: &Record) -> io::Result<()> {
        let crash = self.crash.filter(|c| c.at == self.saves);
        self.saves += 1;
        if let Some(c) = crash {
            self.crash = c.twice.then_some(Crash {
                at: self.saves,
                twice: false,
                ..c
            });
            if !c.written {
                return Err(stop_here());
            }
        }
        self.locked.as_ref().expect("the lock").save(record)?;
        self.states.push(record.state());
        if let Some(h) = &record.handoff {
            if self.path.last() != Some(&(h.n, h.state)) {
                self.path.push((h.n, h.state));
            }
            // Tried again while the swarm is down: once in the path is enough.
            let trying = [Saved, Sending, Saved, Sending, Saved].map(|s| (h.n, s));
            if self.path.ends_with(&trying) {
                self.path.truncate(self.path.len() - 2);
            }
        }
        crash.map_or(Ok(()), |_| Err(stop_here()))
    }

    fn authorize(&mut self, record: &Record, target: &str, act: Act) -> Verdict {
        if let Err(no) = self.standing(record, target) {
            return no;
        }
        let go = |counted| Verdict::Go {
            counted,
            approval: Approval::NotRequired,
        };
        if record.scope.guest().is_none() {
            return if self.stopped {
                Verdict::Paused
            } else {
                go(None)
            };
        }
        let approved = record.approval.as_ref().is_some_and(|a| a.target == target);
        let held = |why| Verdict::Held { why, words: None };
        if !approved && !self.lets_through {
            return held(Hold::Approve);
        }
        if self.stopped {
            return Verdict::Paused;
        }
        let counted = record.counted.as_ref();
        if act == Act::Answer || counted.is_some_and(|c| c.agent == target) {
            return go(None);
        }
        if self.full {
            return Verdict::Held {
                why: Hold::Cap,
                words: Some("Over the day's limit.".into()),
            };
        }
        let counted = Counted {
            agent: target.into(),
            day: self.day.into(),
        };
        // As `request_cap::take_for`: once for a message, agent and day.
        self.counts
            .insert((counted.agent.clone(), counted.day.clone()));
        go(Some(counted))
    }

    fn standing(&mut self, _: &Record, target: &str) -> Result<(), Verdict> {
        let refused = |of, words: &str| {
            Err(Verdict::Refused {
                of,
                words: words.into(),
            })
        };
        let held = |why| Err(Verdict::Held { why, words: None });
        match self.access {
            Access::Fine if self.not_in_channel.contains(target) => {
                refused(Refusal::Target, "Not in this channel.")
            }
            Access::Fine => Ok(()),
            Access::Removed => refused(Refusal::Author, "Not in the project."),
            Access::Viewer => refused(Refusal::Author, "Viewers can't ask."),
            Access::NotAdmitted => held(Hold::Admit),
            Access::Unchecked => held(Hold::Unchecked),
            Access::Moved => refused(Refusal::Message, "The chat moved."),
        }
    }

    fn give_back(&mut self, _: &str, c: &Counted) -> bool {
        self.counts.remove(&(c.agent.clone(), c.day.clone()));
        true
    }

    fn lead(&mut self) -> Target {
        agent(LEAD)
    }

    fn session_free(&mut self) -> bool {
        self.session_free
    }

    fn show(&mut self, id: &str, text: &str) -> io::Result<()> {
        assert_eq!(id, ID);
        // One file name, so the same reply added again changes nothing.
        if self.thread.last().map(String::as_str) != Some(text) {
            self.thread.push(text.into());
        }
        Ok(())
    }

    fn put(&mut self, _: &Record, to: &str, n: u32) -> bool {
        self.reachable && self.files.put(to, ID, n, WORDS).is_ok()
    }

    fn send(&mut self, _: &Record, to: &Target, n: u32) -> Sent {
        if !self.swarm_up {
            return Sent::NotDelivered;
        }
        if self.says_no.contains(&to.name) {
            return Sent::Refused;
        }
        self.tickets.push((to.name.clone(), n));
        self.queue.push(Ticket {
            to: to.name.clone(),
            n,
            words: to.words,
        });
        Sent::Ticket(format!("t{}", self.tickets.len()))
    }

    fn look(&mut self, to: &str, id: &str, n: u32) -> Place {
        match self.reachable {
            true => self.files.look(to, id, n).unwrap(),
            false => Place::Unknown,
        }
    }

    fn taken_ago(&mut self, to: &str, id: &str, n: u32) -> Option<u64> {
        // The file's age is in real time, and `now` stands still: no time has passed since.
        self.files.taken_ago(to, id, n).map(|_| 0)
    }

    fn withdraw(&mut self, to: &str, id: &str, n: u32, after_turn: bool) -> Place {
        match self.reachable {
            true => self.files.withdraw(to, id, n, after_turn).unwrap(),
            false => Place::Unknown,
        }
    }

    fn delete(&mut self, to: &str, id: &str, n: u32) -> bool {
        self.reachable && self.files.delete(to, id, n).is_ok()
    }

    fn outcome(&mut self, _: &Record, _: &str, n: u32) -> Outcome {
        self.posted.get(&n).copied().unwrap_or(Outcome::Nothing)
    }

    fn turn(&mut self, _: &str, _: &str, n: u32) -> Turn {
        self.turns.get(&n).copied().unwrap_or(Turn::Unknown)
    }

    fn seat(&mut self, to: &str) -> Seat {
        self.seats.get(to).cloned().unwrap_or(Seat::Here)
    }

    fn ask_lead(&mut self, _: &Record) -> Sent {
        if !self.swarm_up {
            return Sent::NotDelivered;
        }
        self.lead_asks += 1;
        self.lead_turn = Turn::Running;
        Sent::Ticket("lead".into())
    }

    fn lead_turn(&mut self, _: &str) -> Turn {
        self.lead_turn
    }

    fn given_on(&mut self) -> io::Result<Option<Target>> {
        Ok(None)
    }

    fn tell_to_stop(&mut self, to: &str, _: &str, n: u32) -> Sent {
        if !self.swarm_up {
            return Sent::NotDelivered;
        }
        self.stops.push((to.into(), n));
        Sent::Ticket("stop".into())
    }

    fn type_take(&mut self, _: &str, _: &str, n: u32) -> Told {
        self.typed.push(n);
        Told::Yes
    }

    fn lead_can_be_steered(&mut self) -> bool {
        true
    }

    fn passed_to(&mut self) -> io::Result<Option<String>> {
        Ok(self.passed_to.clone())
    }

    fn has_it(&mut self, to: &str) -> String {
        to.into()
    }

    fn is_stopped(&mut self) -> bool {
        self.stopped
    }

    fn name(&mut self, agent: &str) -> String {
        match agent {
            LEAD => "Dragon".into(),
            _ => agent.into(),
        }
    }

    fn free_researcher(&mut self, not: &[String]) -> Option<Target> {
        (self.free.iter()).find(|t| !not.contains(&t.name)).cloned()
    }

    fn ahead(&mut self, _: &str) -> Ahead {
        self.ahead
    }

    fn lead_ticket(&mut self, _: &Record) -> LeadTicket {
        self.lead_ticket
    }

    fn move_up(&mut self, _: &Record) -> bool {
        self.moved_up += 1;
        true
    }

    fn tell_lead(&mut self, record: &Record) -> Told {
        if !self.swarm_up {
            return Told::No;
        }
        self.told_lead.push(record.handoff.as_ref().unwrap().n);
        Told::Yes
    }

    fn ask_update(&mut self, record: &Record) -> Told {
        if !self.swarm_up {
            return Told::No;
        }
        self.updates.push(record.handoff.as_ref().unwrap().n);
        Told::Yes
    }

    fn latest_note(&mut self, _: &Record) -> Option<(u64, String)> {
        self.note.clone()
    }
}

/// Run `script` through, checking the states it saved are `path`, then stopped at every save.
fn example(path: &[(u32, State)], script: impl Fn(&mut World)) {
    let run = |crash| {
        let d = tempfile::tempdir().unwrap();
        let mut w = World::new(d.path(), crash);
        script(&mut w);
        w.holds();
        w
    };
    let clean = run(None);
    assert_eq!(clean.path, path);
    let stops = Cell::new(0);
    for at in 0..clean.saves {
        for (written, twice) in [(false, false), (true, false), (false, true), (true, true)] {
            let crash = Crash { at, written, twice };
            let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(Some(crash))));
            match ran {
                Ok(w) => stops.set(stops.get() + usize::from(w.crashed)),
                Err(_) => panic!("stopped at {crash:?} of {} saves", clean.saves),
            }
        }
    }
    assert_eq!(stops.get(), clean.saves * 4, "every stop was reached");
}

/// `to`'s attempt `n`, from saved to queued.
fn sent(n: u32) -> Vec<(u32, State)> {
    vec![(n, Saved), (n, Sending), (n, Queued)]
}

fn then(n: u32, states: &[State]) -> Vec<(u32, State)> {
    states.iter().map(|s| (n, *s)).collect()
}

fn passing(to: &str) -> String {
    format!("I'm passing this to {to}, and the full answer will come here.")
}

#[test]
fn example_01_a_question_handed_to_a_researcher() {
    let path = [sent(1), then(1, &[Taken, FindingsIn, Answered])].concat();
    example(&path, |w| {
        w.target = agent("researcher-1");
        w.receive();
        w.line(Line::Handoff(agent("researcher-1")));
        w.finish("I'm passing the slow sidebar to a researcher now.");
        w.takes();
        assert_eq!(w.place(w.n()), Place::Taken);
        w.posts(Outcome::Findings);
        assert!(w.lead_asks <= 1);
        w.lead_answers();
        w.ends(Answered);
        assert_eq!(w.prints.len(), 1);
        if !w.crashed {
            assert_eq!(
                w.thread,
                ["I'm passing the slow sidebar to a researcher now."]
            );
            assert_eq!(w.lead_asks, 1);
        }
    });
}

#[test]
fn example_02_two_sessions_give_a_decision_line_together() {
    let d = tempfile::tempdir().unwrap();
    World::new(d.path(), None).receive();
    let start = std::sync::Barrier::new(2);
    // one-shot: two threads in a test, joined below.
    let won: Vec<bool> = std::thread::scope(|s| {
        let race = |session: &'static str, line: Line| {
            let (start, dir) = (&start, d.path());
            s.spawn(move || {
                let mut w = World::new(dir, None);
                start.wait();
                let locked = w.records.lock(ID).unwrap();
                let mut r = locked.read().unwrap().unwrap();
                w.locked = Some(locked);
                r.line(session, line, &mut w).unwrap()
            })
        };
        let both = [
            race("fl-01", Line::Answer),
            race("fl-02", Line::Handoff(agent("eng1"))),
        ];
        both.into_iter().map(|t| t.join().unwrap()).collect()
    });
    assert_eq!(won.iter().filter(|w| **w).count(), 1, "one was first");
    let (winner, loser) = match won[0] {
        true => ("fl-01", "fl-02"),
        false => ("fl-02", "fl-01"),
    };
    let mut w = World::new(d.path(), None);
    w.session_alive = true;
    assert_eq!(w.record().decision.by.as_deref(), Some(winner));
    w.session(&|r, w| r.finish(loser, "the loser's words", w));
    assert!(w.thread.is_empty(), "thrown away: {:?}", w.thread);
    w.session(&|r, w| r.finish(winner, "the winner's words", w));
    w.session(&|r, w| r.finish(loser, "the loser's words", w));
    assert_eq!(w.thread, ["the winner's words"]);
    assert_eq!(w.tickets(), usize::from(winner == "fl-02"));
    w.holds();
}

#[test]
fn example_03_the_session_dies_three_words_into_its_answer() {
    example(&[sent(1), then(1, &[Taken, Answered])].concat(), |w| {
        w.receive();
        w.line(Line::Answer);
        w.publish();
        assert!(
            w.thread.is_empty() || w.crashed,
            "streamed words aren't saved"
        );
        w.session(&|r, w| r.session_ended(FL, w));
        assert_eq!(w.thread, [passing("the lead")]);
        assert_eq!(w.to(), LEAD);
        w.takes();
        w.posts(Outcome::Answer);
        w.ends(Answered);
    });
}

/// Where in a plain handoff's saves `state` is first saved.
fn save_of(state: State) -> usize {
    let d = tempfile::tempdir().unwrap();
    let mut w = World::new(d.path(), None);
    w.hand_over();
    (w.states.iter().position(|s| *s == Some(state))).unwrap()
}

#[test]
fn example_04_the_app_stops_in_sending() {
    // Just after it was saved, so nothing went; and once kitchen has the ticket, so it did.
    for (at, written, tickets) in [(save_of(Sending), true, 0), (save_of(Queued), false, 1)] {
        let d = tempfile::tempdir().unwrap();
        let twice = false;
        let mut w = World::new(d.path(), Some(Crash { at, written, twice }));
        w.hand_over();
        assert!(w.crashed);
        assert_eq!(w.state(), Some(Unconfirmed));
        for _ in 0..3 {
            w.tick();
            w.restart();
        }
        assert_eq!((w.state(), w.tickets()), (Some(Unconfirmed), tickets));
        w.takes();
        assert_eq!(w.state(), Some(Taken));
        w.posts(Outcome::Answer);
        w.ends(Answered);
        assert_eq!(w.tickets(), 1, "asked for again only when a person said so");
        w.holds();
    }
}

#[test]
fn example_05_the_app_stops_between_saving_the_reply_and_showing_it() {
    example(&[], |w| {
        w.receive();
        w.line(Line::Answer);
        w.finish("Three agents are working.");
        w.restart();
        let text = w.record().reply.text.unwrap();
        assert_eq!(w.thread, [text]);
        assert!(w.record().reply.shown);
    });
}

#[test]
fn example_06_the_lead_is_steered_to_a_waiting_handoff() {
    for late in [false, true] {
        example(&[sent(1), then(1, &[Taken, Answered])].concat(), |w| {
            w.hand_over();
            w.now += 60_000;
            w.steer();
            if w.typed.is_empty() {
                // Stopped before it was typed: the ticket is still there.
                w.takes();
            } else {
                let n = w.n();
                assert!(w.command(LEAD, n));
                w.tick();
            }
            assert_eq!(w.state(), Some(Taken));
            if late {
                w.posts(Outcome::Answer);
                w.old_ticket_runs(1);
            } else {
                w.old_ticket_runs(1);
                w.posts(Outcome::Answer);
            }
            w.ends(Answered);
        });
    }
}

#[test]
fn example_07_nobody_can_say_whether_the_steer_was_typed() {
    example(&[sent(1), then(1, &[Taken, Answered])].concat(), |w| {
        w.hand_over();
        w.steer();
        w.now += 60_000;
        w.steer();
        assert!(w.typed.len() <= 1, "typed again");
        w.takes();
        w.posts(Outcome::Answer);
        w.ends(Answered);
    });
}

#[test]
fn example_08_a_move_while_the_agent_takes_the_file() {
    let path = [sent(1), then(1, &[Taken, Answered])].concat();
    example(&path, |w| {
        w.target = agent("eng1");
        w.hand_over();
        let n = w.n();
        // The agent is first, and Yoke hasn't seen it.
        let ticket = w.queue.iter().any(|t| t.n == n);
        if ticket {
            assert!(w.command("eng1", n));
        } else {
            w.takes();
        }
        w.person(&|r, w| r.move_to(agent("researcher-1"), w));
        assert_eq!(w.state(), Some(Taken));
        assert_eq!(w.to(), "eng1");
        w.posts(Outcome::Answer);
        w.ends(Answered);
        assert!(w.tickets.iter().all(|t| t.0 == "eng1"), "{:?}", w.tickets);
    });
}

#[test]
fn example_09_over_the_cap_and_approved() {
    example(&[sent(1), then(1, &[Taken, Answered])].concat(), |w| {
        w.author = sam();
        w.lets_through = false;
        w.full = true;
        w.receive();
        assert_eq!(w.record().decision.state, DecisionState::Held);
        w.approve();
        let r = w.record();
        assert_eq!(r.decision.state, DecisionState::Held, "still over the cap");
        let waiting = r.waiting.unwrap();
        assert_eq!(waiting.why, Hold::Cap);
        assert_eq!(waiting.line, "Over the day's limit.");
        assert!(!r.reached, "no model saw it");
        (w.full, w.day) = (false, "2026-12-23");
        w.tick();
        let r = w.record();
        assert_eq!(
            (r.decision.state, r.decision.by),
            (DecisionState::Made, None)
        );
        assert_eq!(r.scope.author, sam(), "written as Sam's");
        w.takes();
        w.posts(Outcome::Answer);
        w.ends(Answered);
        assert_eq!(
            w.counts,
            BTreeSet::from([(LEAD.into(), "2026-12-23".into())])
        );
    });
}

#[test]
fn example_10_an_agent_that_lets_them_through_and_no_session() {
    example(&sent(1), |w| {
        w.author = sam();
        w.target = agent("eng1");
        w.settled = true;
        w.session_free = false;
        w.receive();
        assert_eq!(w.to(), "eng1");
        assert_eq!(w.thread, [passing("eng1")]);
        assert_eq!(w.counts, BTreeSet::from([("eng1".into(), w.day.into())]));
    });
}

#[test]
fn example_11_removed_while_the_reply_streams() {
    example(&[sent(1), then(1, &[Withdrawn, Ended])].concat(), |w| {
        w.author = sam();
        w.receive();
        w.line(Line::Handoff(agent(LEAD)));
        w.publish();
        w.access = Access::Removed;
        w.publish();
        w.finish("More words.");
        w.tick();
        assert!(!w.thread.iter().any(|t| t == "More words."));
        w.ends_unanswered();
        w.old_ticket_runs(1);
        assert!(w.prints.is_empty());
        if !w.crashed {
            assert!(w.record().reply.closed && w.thread.is_empty());
        }
    });
}

#[test]
fn example_12_a_viewer_s_queued_handoff_isn_t_steered() {
    example(&[sent(1), then(1, &[Withdrawn, Ended])].concat(), |w| {
        w.author = sam();
        w.hand_over();
        w.access = Access::Viewer;
        w.now += 60_000;
        w.steer();
        assert!(w.typed.is_empty());
        w.ends_unanswered();
        w.old_ticket_runs(1);
    });
}

#[test]
fn example_13_a_usage_limit_stops_the_agent() {
    let path = [
        sent(1),
        then(1, &[Taken, Withdrawn]),
        sent(2),
        then(2, &[Taken, Answered]),
    ];
    example(&path.concat(), |w| {
        w.target = agent("eng1");
        w.hand_over();
        w.takes();
        let first = w.n();
        w.interrupted();
        w.tick();
        w.old_ticket_runs(first);
        assert_eq!(w.to(), "eng1");
        w.takes();
        w.posts(Outcome::Answer);
        w.ends(Answered);
    });
}

#[test]
fn example_14_the_agent_is_replaced_after_it_took_it() {
    let path = [
        sent(1),
        then(1, &[Taken, Withdrawn]),
        sent(2),
        then(2, &[Taken, Answered]),
    ];
    example(&path.concat(), |w| {
        w.target = agent("eng1");
        w.hand_over();
        w.takes();
        let first = w.n();
        // Still at work, for all Yoke can tell: nothing moves.
        (w.seats).insert("eng1".into(), Seat::Replaced(agent("eng2")));
        w.tick();
        assert_eq!(w.state(), Some(Taken));
        w.interrupted();
        w.tick();
        assert_eq!(w.to(), "eng2");
        w.takes();
        w.old_ticket_runs(first);
        w.posts(Outcome::Answer);
        w.ends(Answered);
    });
}

#[test]
fn example_15_the_swarm_is_down() {
    let path = [
        then(1, &[Saved, Sending, Saved]),
        then(1, &[Sending, Queued]),
    ];
    example(&path.concat(), |w| {
        w.swarm_up = false;
        w.hand_over();
        if !w.crashed {
            assert_eq!((w.state(), w.tickets()), (Some(Saved), 0));
        }
        w.swarm_up = true;
        w.tick();
        if w.state() == Some(Queued) {
            assert_eq!(w.tickets(), 1);
        }
    });
}

#[test]
fn example_16_an_approved_message_is_steered() {
    example(&[sent(1), then(1, &[Taken])].concat(), |w| {
        w.author = sam();
        w.lets_through = false;
        w.receive();
        assert_eq!(w.record().waiting.unwrap().why, Hold::Approve);
        w.approve();
        let before = w.counts.clone();
        assert_eq!(before.len(), 1);
        w.steer();
        let r = w.record();
        assert!(r.waiting.is_none(), "held again");
        assert_eq!(w.counts, before);
        w.takes();
    });
}

fn session(id: &str) -> Session {
    let account = AccountId::try_from("acc-2".to_string()).unwrap();
    Session::spare(id, "mac-1", "claude", "m", account)
}

#[test]
fn example_17_someone_let_in_ends_the_session_that_knew_more() {
    let d = tempfile::tempdir().unwrap();
    let scope = |epochs: &Epochs| Scope {
        project: "P".into(),
        channel: "general".into(),
        author: Writer::Host,
        epoch: epochs.now(&Writer::Host, "general"),
    };
    let alone = Epochs::load(d.path(), "P").unwrap();
    let mut s = session("fl-01");
    assert!(s.serve(&scope(&alone)));
    // Sam is admitted, so General has a new reader.
    Epochs::person_changed(d.path(), "P", "m7").unwrap();
    let now = Epochs::channel_changed(d.path(), "P", "general").unwrap();
    assert!(!s.bound().unwrap().is_current("P", &now), "it ends");
    assert!(!s.serve(&scope(&now)), "and never serves the next message");
    assert!(session("fl-02").serve(&scope(&now)));
}

#[test]
fn example_18_an_agent_that_takes_through_its_node() {
    let d = tempfile::tempdir().unwrap();
    let files = Files::new(d.path());
    files.put("eng1", ID, 1, WORDS).unwrap();
    assert_eq!(files.take("eng2", ID, 1).unwrap(), None, "another agent's");
    assert_eq!(files.take("eng1", ID, 1).unwrap().as_deref(), Some(WORDS));
    assert_eq!(files.take("eng1", ID, 1).unwrap(), None);
    assert_eq!(files.look("eng1", ID, 1).unwrap(), Place::Taken);
}

#[test]
fn example_19_a_researcher_s_old_ticket_runs_again() {
    let path = [sent(1), then(1, &[Taken, FindingsIn, Answered])].concat();
    example(&path, |w| {
        w.target = agent("researcher-1");
        w.hand_over();
        w.takes();
        w.posts(Outcome::Findings);
        let n = w.n();
        w.old_ticket_runs(n);
        assert_eq!(
            w.state(),
            Some(FindingsIn),
            "the lead still owes the answer"
        );
        w.lead_answers();
        w.ends(Answered);
    });
}

#[test]
fn example_20_the_taker_leaves_and_comes_back() {
    let path = [
        sent(1),
        then(1, &[Taken, Withdrawn]),
        sent(2),
        then(2, &[Taken, Answered]),
    ];
    example(&path.concat(), |w| {
        w.target = agent("eng1");
        w.hand_over();
        w.takes();
        let first = w.n();
        w.interrupted();
        w.seats.insert("eng1".into(), Seat::Empty);
        w.tick();
        assert_eq!(w.to(), LEAD);
        w.seats.clear();
        w.old_ticket_runs(first);
        w.takes();
        w.posts(Outcome::Answer);
        w.ends(Answered);
    });
}

#[test]
fn example_21_a_cancel_while_the_swarm_is_down() {
    example(&then(1, &[Saved, Sending, Saved, Ended]), |w| {
        w.swarm_up = false;
        w.hand_over();
        w.cancel();
        assert_eq!(w.state(), Some(Ended));
        w.swarm_up = true;
        w.tick();
        w.restart();
        w.ends(Ended);
        assert_eq!(w.tickets(), 0);
        assert!(!w.record().left_unanswered(), "the person knows");
    });
}

#[test]
fn example_22_an_agent_with_the_words_in_its_ticket() {
    example(&[sent(1), then(1, &[Answered])].concat(), |w| {
        w.target = with_words("helper");
        w.hand_over();
        w.takes();
        // It can't be withdrawn, so it is never sent again, moved or steered.
        w.person(&|r, w| r.ask_again(w).map(|asked| assert!(!asked)));
        w.person(&|r, w| r.move_to(agent("eng1"), w));
        w.steer();
        w.interrupted();
        w.seats.insert("helper".into(), Seat::Empty);
        w.tick();
        assert!(matches!(w.state(), Some(Queued | Unconfirmed)));
        w.posts(Outcome::Answer);
        w.ends(Answered);
        assert!(w.tickets() <= 1 && w.typed.is_empty());
    });
}

#[test]
fn example_23_waiting_for_admit() {
    example(&[sent(1), then(1, &[Taken, Answered])].concat(), |w| {
        w.author = sam();
        w.access = Access::NotAdmitted;
        w.receive();
        let r = w.record();
        assert_eq!(r.decision.state, DecisionState::Held);
        assert_eq!(r.waiting.unwrap().why, Hold::Admit);
        assert!(!r.reached && w.thread.is_empty());
        // Both epochs went up with this; the record doesn't ask.
        w.access = Access::Fine;
        w.tick();
        assert_eq!(w.record().decision.by, None);
        w.takes();
        w.posts(Outcome::Answer);
        w.ends(Answered);
    });
}

#[test]
fn example_24_someone_else_is_admitted_while_the_host_s_reply_streams() {
    example(&sent(1), |w| {
        w.receive();
        w.line(Line::Answer);
        w.publish();
        w.session(&|r, w| r.session_ended(FL, w));
        w.finish("What only the owner could see.");
        assert_eq!(w.thread, [passing("the lead")]);
        assert_eq!(w.record().decision.choice, Some(Choice::Handoff));
    });
}

#[test]
fn examples_25_and_26_the_agent_is_replaced_before_it_took_it() {
    let path = [
        sent(1),
        then(1, &[Withdrawn]),
        sent(2),
        then(2, &[Taken, Answered]),
    ];
    // 26 is this one, stopped between the withdrawal and the new ticket.
    example(&path.concat(), |w| {
        w.target = agent("eng1");
        w.hand_over();
        let first = w.n();
        (w.seats).insert("eng1".into(), Seat::Replaced(agent("eng2")));
        w.tick();
        w.old_ticket_runs(first);
        assert_eq!(w.to(), "eng2");
        w.takes();
        w.posts(Outcome::Answer);
        w.ends(Answered);
        assert!(w.prints.iter().all(|p| p.0 == "eng2"));
    });
}

#[test]
fn example_27_a_cancel_with_findings_in_or_the_words_in_a_ticket() {
    let path = [sent(1), then(1, &[Taken, FindingsIn, Ended])].concat();
    example(&path, |w| {
        w.target = agent("researcher-1");
        w.hand_over();
        w.takes();
        w.posts(Outcome::Findings);
        let asked = w.record().handoff.unwrap().lead_asked.is_some();
        w.cancel();
        assert_eq!(w.state(), Some(Ended));
        w.lead_answers();
        w.ends(Ended);
        assert!(w.stops.len() <= 1);
        if !w.crashed {
            assert!(asked);
            assert_eq!(
                w.stops,
                [(LEAD.to_string(), 1)],
                "the lead is the one at it"
            );
        }
    });
    example(&[sent(1), then(1, &[Ended])].concat(), |w| {
        w.target = with_words("helper");
        w.hand_over();
        w.cancel();
        assert_eq!(w.state(), Some(Ended));
        w.posts(Outcome::Answer);
        w.ends(Ended);
        if !w.crashed {
            assert_eq!(w.stops, [("helper".to_string(), 1)]);
        }
    });
}

#[test]
fn example_28_no_file_is_left_at_the_end() {
    // `holds` looks for every attempt's file after each example. This one has a file in each
    // folder when it ends.
    let path = [
        sent(1),
        then(1, &[Withdrawn]),
        sent(2),
        then(2, &[Taken, Ended]),
    ];
    example(&path.concat(), |w| {
        w.target = agent("eng1");
        w.hand_over();
        w.person(&|r, w| match r.handoff.as_ref().unwrap().to.name.as_str() {
            "eng1" => r.move_to(agent("eng2"), w),
            _ => Ok(()),
        });
        w.takes();
        w.cancel();
        w.ends(Ended);
        assert!(!w.stops.iter().any(|s| s.0 == "eng1"), "{:?}", w.stops);
        if !w.crashed {
            assert_eq!(w.stops, [("eng2".to_string(), 2)]);
        }
    });
}

#[test]
fn example_29_the_steered_lead_is_interrupted_with_the_ticket_still_queued() {
    let path = [
        sent(1),
        then(1, &[Taken, Withdrawn]),
        sent(2),
        then(2, &[Taken, Answered]),
    ];
    example(&path.concat(), |w| {
        w.hand_over();
        w.steer();
        let first = w.n();
        if w.typed.is_empty() {
            w.takes();
        } else {
            assert!(w.command(LEAD, first));
            w.tick();
        }
        let first = w.n();
        w.interrupted();
        w.tick();
        w.old_ticket_runs(first);
        w.takes();
        w.posts(Outcome::Answer);
        w.ends(Answered);
    });
}

#[test]
fn example_30_a_cancel_while_the_agent_s_mac_can_t_be_reached() {
    for taken in [false, true] {
        let path = match taken {
            true => [sent(1), then(1, &[Taken, Ended])].concat(),
            false => [sent(1), then(1, &[Ended])].concat(),
        };
        example(&path, |w| {
            w.target = agent("eng1");
            w.hand_over();
            if taken {
                w.takes();
            }
            w.reachable = false;
            w.cancel();
            assert_eq!(w.state(), Some(Ended), "at once");
            assert!(!w.record().leftovers.is_empty());
            w.restart();
            w.reachable = true;
            w.tick();
            w.ends(Ended);
            assert!(w.stops.len() <= usize::from(taken));
            if !w.crashed {
                assert_eq!(w.stops.len(), usize::from(taken));
            }
            let n = w.n();
            w.old_ticket_runs(n);
        });
    }
}

#[test]
fn example_31_removed_after_the_lead_took_it() {
    example(&[sent(1), then(1, &[Taken, Answered])].concat(), |w| {
        w.author = sam();
        w.hand_over();
        w.takes();
        w.access = Access::Removed;
        w.tick();
        assert_eq!(w.state(), Some(Taken), "that turn may finish");
        assert!(w.record().last_turn);
        w.posts(Outcome::Answer);
        w.ends(Answered);
    });
}

#[test]
fn example_32_removed_after_a_researcher_took_it() {
    let path = [sent(1), then(1, &[Taken, FindingsIn, Ended])].concat();
    example(&path, |w| {
        w.author = sam();
        w.target = agent("researcher-1");
        w.settled = true;
        w.hand_over();
        w.takes();
        w.access = Access::Removed;
        w.posts(Outcome::Findings);
        w.ends_unanswered();
        assert_eq!(w.lead_asks, 0);
    });
}

#[test]
fn example_33_replaced_while_the_swarm_is_down() {
    let path = [
        then(1, &[Saved, Sending, Saved, Withdrawn]),
        then(
            2,
            &[Saved, Sending, Saved, Sending, Queued, Taken, Answered],
        ),
    ];
    example(&path.concat(), |w| {
        w.target = agent("eng1");
        w.swarm_up = false;
        w.hand_over();
        (w.seats).insert("eng1".into(), Seat::Replaced(agent("eng2")));
        w.tick();
        w.swarm_up = true;
        w.tick();
        assert!(w.tickets.iter().all(|t| t.0 == "eng2"), "{:?}", w.tickets);
        w.takes();
        w.posts(Outcome::Answer);
        w.ends(Answered);
    });
}

#[test]
fn example_34_removed_and_then_the_agent_is_gone() {
    for seat in [Seat::Here, Seat::Replaced(agent("eng2")), Seat::Empty] {
        example(&[sent(1), then(1, &[Taken, Ended])].concat(), |w| {
            w.author = sam();
            w.target = agent("eng1");
            w.settled = true;
            w.hand_over();
            w.takes();
            let tickets = w.tickets();
            w.access = Access::Removed;
            w.tick();
            w.seats.insert("eng1".into(), seat.clone());
            w.interrupted();
            w.tick();
            w.ends_unanswered();
            assert_eq!(w.tickets(), tickets, "no new attempt");
        });
    }
}

#[test]
fn example_35_removed_while_the_agent_s_mac_can_t_be_reached() {
    for taken in [false, true] {
        let after: &[State] = match taken {
            true => &[Taken, Answered],
            false => &[Withdrawn, Ended],
        };
        example(&[sent(1), then(1, after)].concat(), |w| {
            w.author = sam();
            w.hand_over();
            let n = w.n();
            let ticket = w.queue.iter().any(|t| t.n == n);
            w.reachable = false;
            w.access = Access::Removed;
            w.tick();
            assert!(w.record().last_turn);
            assert!(matches!(w.state(), Some(Queued | Unconfirmed)));
            if taken && ticket {
                assert!(w.command(LEAD, n));
            }
            w.reachable = true;
            w.tick();
            if taken && ticket {
                assert_eq!(w.state(), Some(Taken));
                w.posts(Outcome::Answer);
                w.ends(Answered);
            } else {
                w.ends_unanswered();
            }
        });
    }
}

#[test]
fn example_36_a_ticket_with_its_words_is_refused() {
    let path = [
        then(1, &[Saved, Sending, Refused, Withdrawn]),
        sent(2),
        then(2, &[Taken, Answered]),
    ];
    example(&path.concat(), |w| {
        w.target = with_words("helper");
        w.says_no.insert("helper".into());
        w.hand_over();
        if w.n() == 1 {
            // Stopped while asking: it may have gone, so it stays as it is.
            assert!(w.crashed && w.tickets() == 0);
            return;
        }
        assert_eq!(w.to(), LEAD);
        w.takes();
        w.posts(Outcome::Answer);
        w.ends(Answered);
    });
}

#[test]
fn example_37_a_leave_that_can_t_be_checked() {
    for runs in [false, true] {
        example(&[sent(1), then(1, &[Taken, Answered])].concat(), |w| {
            w.author = sam();
            w.hand_over();
            let (tickets, state) = (w.tickets(), w.state());
            w.access = Access::Unchecked;
            w.steer();
            w.tick();
            w.restart();
            assert!(w.typed.is_empty());
            assert_eq!((w.tickets(), w.state()), (tickets, state));
            assert!(!w.record().last_turn);
            if runs && w.queue.iter().any(|t| t.n == w.n()) {
                w.takes();
                assert_eq!(w.state(), Some(Taken));
            }
            w.access = Access::Fine;
            w.tick();
            if w.state() != Some(Taken) {
                w.takes();
            }
            w.posts(Outcome::Answer);
            w.ends(Answered);
        });
    }
}

#[test]
fn example_38_removed_before_and_after_the_lead_is_asked() {
    let end = |last| [sent(1), then(1, &[Taken, FindingsIn, last])].concat();
    example(&end(Ended), |w| {
        w.author = sam();
        w.target = agent("researcher-1");
        w.settled = true;
        w.hand_over();
        w.takes();
        // Nobody can be asked yet, so the findings are in and the lead isn't.
        w.swarm_up = false;
        w.posts(Outcome::Findings);
        w.access = Access::Removed;
        w.tick();
        if !w.crashed {
            w.ends_unanswered();
        }
        w.now += LEAD_ANSWER;
        w.lead_turn = Turn::Over;
        w.tick();
        w.ends_unanswered();
        assert_eq!(w.lead_asks, 0);
    });
    example(&end(Answered), |w| {
        w.author = sam();
        w.target = agent("researcher-1");
        w.settled = true;
        w.hand_over();
        w.takes();
        w.posts(Outcome::Findings);
        assert!(w.record().handoff.unwrap().lead_asked.is_some());
        w.access = Access::Removed;
        w.tick();
        assert_eq!(w.state(), Some(FindingsIn));
        if w.lead_asks == 0 {
            // Stopped between saving `lead_asked` and the ask: never asked again.
            assert!(w.crashed);
            w.lead_turn = Turn::Over;
            w.now += LEAD_ANSWER - 1;
            w.tick();
            assert_eq!(w.state(), Some(FindingsIn));
            w.now += 1;
            w.tick();
            w.ends_unanswered();
            assert_eq!(w.lead_asks, 0);
            return;
        }
        w.lead_answers();
        w.ends(Answered);
        assert_eq!(w.lead_asks, 1);
    });
}

#[test]
fn example_39_held_while_the_reply_streams() {
    // After `ANSWER`: back to `held`, and one handoff made by Yoke.
    for unchecked in [true, false] {
        example(&sent(1), |w| {
            w.author = sam();
            w.receive();
            w.line(Line::Answer);
            w.publish();
            match unchecked {
                true => w.access = Access::Unchecked,
                false => w.lets_through = false,
            }
            w.publish();
            w.finish("More words.");
            if !w.crashed {
                let r = w.record();
                assert_eq!(r.decision.state, DecisionState::Held);
                assert!(r.waiting.is_some() && r.handoff.is_none());
                assert!(w.thread.is_empty());
            }
            w.access = Access::Fine;
            match w.record().waiting {
                Some(_) => w.approve(),
                None => w.tick(),
            }
            assert_eq!(w.thread, [passing("the lead")]);
            if !w.crashed {
                assert_eq!(w.record().decision.by, None, "made again, by Yoke");
            }
        });
    }
    // After `HANDOFF`, sent: it was allowed when it went, so it goes on as it is.
    example(&[sent(1), then(1, &[Taken, Answered])].concat(), |w| {
        w.author = sam();
        w.receive();
        w.line(Line::Handoff(agent(LEAD)));
        let sent = w.tickets() == 1;
        w.lets_through = false;
        w.publish();
        if !w.crashed {
            assert!(sent);
            assert_eq!(w.thread, [passing("the lead")], "a ticket is out");
            assert!(w.record().waiting.is_none());
        }
        w.lets_through = true;
        w.tick();
        w.takes();
        w.posts(Outcome::Answer);
        w.ends(Answered);
    });
    // After `HANDOFF`, unsent: it waits for the same target, says so, and is up for approval.
    let path = [then(1, &[Saved, Sending, Saved, Held]), sent(1)].concat();
    example(&path, |w| {
        w.author = sam();
        w.target = agent("eng1");
        w.settled = true;
        w.swarm_up = false;
        w.receive();
        w.line(Line::Handoff(agent("eng1")));
        w.lets_through = false;
        w.publish();
        w.tick();
        if !w.crashed {
            let r = w.record();
            assert_eq!(r.state(), Some(Held));
            assert_eq!(r.decision.state, DecisionState::Made);
            let waiting = r.waiting.expect("listed for approval");
            assert_eq!(
                (waiting.target.as_str(), waiting.why),
                ("eng1", Hold::Approve)
            );
            assert!(w.thread.is_empty(), "names no target yet: {:?}", w.thread);
        }
        w.swarm_up = true;
        w.tick();
        if w.record().waiting.is_some() {
            assert_eq!(w.tickets(), 0, "nothing goes before the Approve");
            w.approve();
        }
        assert_eq!(w.thread, [passing("eng1")]);
        assert_eq!((w.n(), w.to().as_str()), (1, "eng1"));
    });
}

#[test]
fn example_40_the_target_leaves_the_channel_while_the_reply_streams() {
    let path = [
        sent(1),
        then(1, &[Withdrawn]),
        sent(2),
        then(2, &[Taken, Answered]),
    ];
    example(&path.concat(), |w| {
        w.target = agent("eng1");
        w.receive();
        w.line(Line::Handoff(agent("eng1")));
        w.publish();
        w.not_in_channel.insert("eng1".into());
        w.publish();
        w.finish("More words.");
        w.tick();
        w.old_ticket_runs(1);
        assert_eq!(w.to(), LEAD);
        if !w.crashed {
            assert_eq!(w.thread, [passing("the lead")]);
        }
        assert!(!w.record().last_turn);
        w.takes();
        w.posts(Outcome::Answer);
        w.ends(Answered);
    });
    // The lead can't have it either, so that refusal is the message's.
    example(
        &[sent(1), then(1, &[Withdrawn]), then(2, &[Saved, Ended])].concat(),
        |w| {
            w.target = agent("eng1");
            w.receive();
            w.line(Line::Handoff(agent("eng1")));
            w.not_in_channel = BTreeSet::from(["eng1".into(), LEAD.into()]);
            w.publish();
            w.tick();
            w.ends_unanswered();
            assert!(w.tickets() <= 1);
            if !w.crashed {
                assert_eq!(w.thread, ["Not in this channel."]);
            }
        },
    );
}

#[test]
fn example_41_lost_access_that_reads_as_held() {
    example(&[sent(1), then(1, &[Withdrawn, Ended])].concat(), |w| {
        w.author = sam();
        w.receive();
        w.line(Line::Handoff(agent(LEAD)));
        w.publish();
        w.access = Access::NotAdmitted;
        w.publish();
        w.tick();
        let r = w.record();
        if r.was_let_in && r.handoff.is_some() {
            assert!(r.waiting.is_none() && r.last_turn);
            w.ends_unanswered();
        }
        assert!(w.prints.is_empty());
    });
}

#[test]
fn example_42_the_message_is_refused_after_it_was_taken() {
    for answers in [true, false] {
        let last = if answers { Answered } else { Ended };
        example(&[sent(1), then(1, &[Taken, last])].concat(), |w| {
            w.author = sam();
            w.hand_over();
            w.takes();
            let tickets = w.tickets();
            w.access = Access::Moved;
            w.tick();
            assert_eq!(w.state(), Some(Taken), "that turn may finish");
            if answers {
                w.posts(Outcome::Answer);
                w.ends(Answered);
            } else {
                w.interrupted();
                w.tick();
                w.ends_unanswered();
            }
            assert_eq!(w.tickets(), tickets);
        });
    }
}

#[test]
fn example_43_the_target_is_refused_after_it_took_it() {
    example(&[sent(1), then(1, &[Taken, Answered])].concat(), |w| {
        w.target = agent("eng1");
        w.hand_over();
        w.takes();
        w.not_in_channel.insert("eng1".into());
        w.tick();
        assert_eq!(w.state(), Some(Taken), "that turn may finish");
        w.posts(Outcome::Answer);
        w.ends(Answered);
    });
    let path = [
        sent(1),
        then(1, &[Taken, Withdrawn]),
        sent(2),
        then(2, &[Taken, Answered]),
    ];
    example(&path.concat(), |w| {
        w.target = agent("eng1");
        w.hand_over();
        w.takes();
        w.not_in_channel.insert("eng1".into());
        w.interrupted();
        w.tick();
        assert_eq!(w.to(), LEAD);
        w.takes();
        w.posts(Outcome::Answer);
        w.ends(Answered);
    });
}

#[test]
fn example_44_the_message_is_refused_with_findings_in() {
    let path = |last| [sent(1), then(1, &[Taken, FindingsIn, last])].concat();
    // Before the lead is asked, it isn't.
    example(&path(Ended), |w| {
        w.author = sam();
        w.target = agent("researcher-1");
        w.settled = true;
        w.hand_over();
        w.takes();
        w.access = Access::Moved;
        w.posts(Outcome::Findings);
        w.ends_unanswered();
        assert_eq!(w.lead_asks, 0);
    });
    // After, that turn may finish.
    example(&path(Answered), |w| {
        w.author = sam();
        w.target = agent("researcher-1");
        w.settled = true;
        w.hand_over();
        w.takes();
        w.posts(Outcome::Findings);
        w.access = Access::Moved;
        w.tick();
        assert_eq!(w.state(), Some(FindingsIn));
        w.lead_answers();
        w.ends(Answered);
        assert!(w.lead_asks <= 1);
    });
}

#[test]
fn example_45_the_researcher_is_refused_with_findings_in() {
    let path = [sent(1), then(1, &[Taken, FindingsIn, Answered])].concat();
    example(&path, |w| {
        w.target = agent("researcher-1");
        w.hand_over();
        w.takes();
        w.swarm_up = false;
        w.posts(Outcome::Findings);
        w.not_in_channel.insert("researcher-1".into());
        w.swarm_up = true;
        w.tick();
        // The answer is the lead's to give, and the lead may.
        assert_eq!(w.state(), Some(FindingsIn));
        assert!(w.record().handoff.unwrap().lead_asked.is_some());
        w.lead_answers();
        w.ends(Answered);
    });
}

#[test]
fn everything_stopped_sends_nothing_until_resume() {
    example(&sent(1), |w| {
        w.stopped = true;
        w.hand_over();
        w.tick();
        assert_eq!((w.state(), w.tickets()), (Some(Saved), 0));
        w.stopped = false;
        w.tick();
        assert!(w.tickets() <= 1);
    });
}

#[test]
fn a_cancel_while_the_swarm_is_down_still_tells_the_agent_to_stop() {
    example(&[sent(1), then(1, &[Taken, Ended])].concat(), |w| {
        w.target = agent("eng1");
        w.hand_over();
        w.takes();
        w.swarm_up = false;
        w.cancel();
        assert_eq!(w.state(), Some(Ended), "at once");
        assert!(w.stops.is_empty());
        w.swarm_up = true;
        w.tick();
        w.ends(Ended);
        assert!(w.stops.len() <= 1);
        if !w.crashed {
            assert_eq!(w.stops, [("eng1".to_string(), 1)]);
        }
    });
}

#[test]
fn a_taken_file_its_agent_deleted_is_sent_again_once_the_turn_is_over() {
    let path = [sent(1), then(1, &[Taken, Withdrawn]), sent(2)];
    example(&path.concat(), |w| {
        w.target = agent("eng1");
        w.hand_over();
        w.takes();
        let n = w.n();
        w.files.delete("eng1", ID, n).unwrap();
        w.tick();
        assert_eq!(w.state(), Some(Taken), "it may still be at work");
        w.interrupted();
        w.tick();
        assert_eq!(w.n(), n + 1);
        assert_eq!(w.to(), "eng1");
    });
}

#[test]
fn ask_again_sends_a_queued_handoff_whose_file_was_deleted() {
    let d = tempfile::tempdir().unwrap();
    let mut w = World::new(d.path(), None);
    w.target = agent("eng1");
    w.hand_over();
    w.files.delete("eng1", ID, 1).unwrap();
    w.tick();
    assert_eq!((w.state(), w.record().attention), (Some(Queued), true));
    w.person(&|r, w| r.ask_again(w).map(|asked| assert!(asked)));
    assert_eq!((w.state(), w.n()), (Some(Queued), 2));
    assert!(!w.record().attention);
    w.old_ticket_runs(1);
    w.takes();
    w.posts(Outcome::Answer);
    w.ends(Answered);
    w.holds();
}

#[test]
fn findings_are_counted_against_the_agent_that_found_them() {
    let path = [sent(1), then(1, &[Taken, FindingsIn, Answered])].concat();
    example(&path, |w| {
        w.author = sam();
        w.target = agent("researcher-1");
        w.settled = true;
        w.hand_over();
        w.takes();
        // The lead's own day is full, which is nothing to do with this message.
        w.full = true;
        w.posts(Outcome::Findings);
        assert!(w.record().waiting.is_none());
        w.lead_answers();
        w.ends(Answered);
        let counted = BTreeSet::from([("researcher-1".into(), w.day.into())]);
        assert_eq!(w.counts, counted);
    });
}

#[test]
fn an_agent_gone_quiet_needs_a_person_and_nothing_is_moved() {
    let d = tempfile::tempdir().unwrap();
    let mut w = World::new(d.path(), None);
    w.target = agent("eng1");
    w.hand_over();
    w.takes();
    w.now += TAKEN_QUIET;
    w.tick();
    assert!(
        !w.record().attention,
        "it is at work, as far as Yoke can see"
    );
    w.turns.insert(1, Turn::Unknown);
    w.now -= 1;
    w.tick();
    assert!(!w.record().attention, "not yet");
    w.now += 1;
    w.tick();
    assert!(w.record().attention);
    assert_eq!((w.state(), w.place(1)), (Some(Taken), Place::Taken));
    w.interrupted();
    w.tick();
    assert_eq!((w.state(), w.n()), (Some(Queued), 2), "Yoke can tell now");
    assert!(!w.record().attention);
    w.holds();
}

#[test]
fn a_saved_reply_isn_t_shown_to_someone_who_lost_access_while_yoke_was_down() {
    let shown = |change: &dyn Fn(&mut World)| {
        let d = tempfile::tempdir().unwrap();
        let mut w = World::new(d.path(), None);
        w.author = sam();
        w.receive();
        w.line(Line::Answer);
        // Saved whole, and Yoke stops before it is shown.
        let locked = w.records.lock(ID).unwrap();
        let mut r = locked.read().unwrap().unwrap();
        w.locked = Some(locked);
        r.finish(FL, "Three agents are working.", &mut w).unwrap();
        w.locked = None;
        w.session_alive = false;
        assert_eq!(w.record().reply.text.unwrap(), "Three agents are working.");
        assert!(w.thread.is_empty());
        change(&mut w);
        w.restart();
        w.holds();
        w.thread
    };
    let words = ["Three agents are working."];
    assert_eq!(shown(&|_| ()), words);
    assert_eq!(shown(&|w| w.stopped = true), words, "it starts nothing");
    let none: [&str; 0] = [];
    assert_eq!(shown(&|w| w.access = Access::Removed), none);
    assert_eq!(shown(&|w| w.access = Access::Viewer), none);
    assert_eq!(shown(&|w| w.access = Access::NotAdmitted), none);
    assert_eq!(shown(&|w| w.access = Access::Unchecked), none);
    let no_channel = shown(&|w| {
        w.not_in_channel.insert(LEAD.into());
    });
    assert_eq!(no_channel, ["Not in this channel."]);
}

#[test]
fn an_agent_gone_quiet_that_goes_on_needs_no_one() {
    let d = tempfile::tempdir().unwrap();
    let mut w = World::new(d.path(), None);
    w.target = agent("researcher-1");
    w.hand_over();
    w.takes();
    w.now += TAKEN_QUIET;
    w.turns.insert(1, Turn::Unknown);
    w.tick();
    assert!(w.record().attention);
    w.turns.insert(1, Turn::Running);
    w.tick();
    assert!(!w.record().attention, "at work again");
    w.turns.insert(1, Turn::Unknown);
    w.tick();
    assert!(w.record().attention);
    w.posts(Outcome::Findings);
    assert!(!w.record().attention);
    assert_eq!((w.state(), w.lead_asks), (Some(FindingsIn), 1));
    w.lead_answers();
    w.ends(Answered);
    w.holds();
}

#[test]
fn a_file_gone_from_the_queue_is_sent_again_only_when_a_person_asks() {
    // Its agent may have taken it and deleted it, so what it posted is looked at first.
    let gone = || {
        let d = tempfile::tempdir().unwrap();
        let mut w = World::new(d.path(), None);
        w.target = agent("eng1");
        w.hand_over();
        w.files.delete("eng1", ID, 1).unwrap();
        (d, w)
    };
    let (_d, mut w) = gone();
    w.seats.insert("eng1".into(), Seat::Replaced(agent("eng2")));
    w.tick();
    assert_eq!((w.state(), w.n()), (Some(Queued), 1));
    assert!(w.record().attention);
    w.person(&|r, w| r.ask_again(w).map(|asked| assert!(asked)));
    assert_eq!((w.state(), w.n(), w.to()), (Some(Queued), 3, "eng2".into()));
    assert_eq!(w.tickets(), 2);

    // Seen at work after all, so it needs no one.
    let (_d, mut w) = gone();
    w.tick();
    assert!(w.record().attention);
    w.turns.insert(1, Turn::Running);
    w.tick();
    assert!(!w.record().attention);

    // No word on its turn, and nothing more may be sent: it ends, and the host sees that.
    let (_d, mut w) = gone();
    w.author = sam();
    w.access = Access::Removed;
    w.tick();
    assert_eq!((w.state(), w.tickets()), (Some(Ended), 1));
    assert!(w.record().left_unanswered());

    // Its turn is running, so it may have it: that turn finishes first, whoever lost access.
    for lost in [false, true] {
        let (_d, mut w) = gone();
        w.author = sam();
        w.turns.insert(1, Turn::Running);
        if lost {
            w.access = Access::Removed;
        } else {
            w.person(&|r, w| r.ask_again(w).map(|asked| assert!(asked)));
        }
        w.tick();
        assert_eq!((w.state(), w.n()), (Some(Queued), 1));
        assert!(!w.record().attention);
        w.turns.insert(1, Turn::Over);
        w.tick();
        let (state, n) = if lost { (Ended, 1) } else { (Queued, 2) };
        assert_eq!((w.state(), w.n()), (Some(state), n));
    }

    let (_d, mut w) = gone();
    w.posted.insert(1, Outcome::Answer);
    w.person(&|r, w| r.ask_again(w).map(|_| ()));
    assert_eq!((w.state(), w.n(), w.tickets()), (Some(Answered), 1, 1));

    let (_d, mut w) = gone();
    w.posted.insert(1, Outcome::Findings);
    w.person(&|r, w| r.ask_again(w).map(|_| ()));
    assert_eq!((w.state(), w.n(), w.lead_asks), (Some(FindingsIn), 1, 1));
}

#[test]
fn an_unapproved_message_isn_t_said_to_be_passed_on_while_everything_is_stopped() {
    example(&sent(1), |w| {
        w.author = sam();
        w.lets_through = false;
        w.stopped = true;
        w.receive();
        assert!(w.thread.is_empty(), "{:?}", w.thread);
        assert_eq!(w.record().waiting.unwrap().why, Hold::Approve);
        w.approve();
        assert_eq!(w.tickets(), 0);
        w.stopped = false;
        w.tick();
        assert_eq!(w.thread, [passing("the lead")]);
    });
}

#[test]
fn an_agent_that_never_answers_isn_t_asked_for_ever() {
    let d = tempfile::tempdir().unwrap();
    let mut w = World::new(d.path(), None);
    w.hand_over();
    for _ in 0..MAX_ATTEMPTS {
        w.takes();
        w.interrupted();
        w.tick();
    }
    assert_eq!(w.tickets(), MAX_ATTEMPTS as usize);
    assert!(w.record().attention);
    w.tick();
    assert_eq!(w.state(), Some(Withdrawn));
    w.person(&|r, w| r.ask_again(w).map(|asked| assert!(asked)));
    assert_eq!((w.state(), w.n()), (Some(Queued), MAX_ATTEMPTS + 1));
    assert!(!w.record().attention);
    w.takes();
    w.interrupted();
    w.tick();
    assert_eq!(w.n(), MAX_ATTEMPTS + 2, "with as many tries again");
    w.holds();
}

#[test]
fn an_approve_covers_only_the_agent_it_was_for() {
    let d = tempfile::tempdir().unwrap();
    let mut w = World::new(d.path(), None);
    w.author = sam();
    w.target = agent("eng1");
    w.settled = true;
    w.lets_through = false;
    w.receive();
    w.approve();
    assert_eq!(w.state(), Some(Queued));
    let approved = |r: &Record| -> Approved { r.approval.clone().unwrap() };
    assert_eq!(approved(&w.record()).target, "eng1");
    (w.seats).insert("eng1".into(), Seat::Replaced(agent("eng2")));
    w.tick();
    let r = w.record();
    assert_eq!((r.state(), w.n()), (Some(Held), 2), "eng2 needs its own");
    assert_eq!(r.waiting.unwrap().target, "eng2");
    assert_eq!(w.tickets(), 1);
    w.approve();
    assert_eq!(w.state(), Some(Queued));
    assert_eq!(approved(&w.record()).target, "eng2");
    // Counted for the new agent, and the old one's count given back.
    assert_eq!(w.counts, BTreeSet::from([("eng2".into(), w.day.into())]));
    w.holds();
}

#[test]
fn a_message_that_reached_no_one_isn_t_counted() {
    example(&then(1, &[Saved, Sending, Saved, Ended]), |w| {
        w.author = sam();
        w.session_free = false;
        w.swarm_up = false;
        w.receive();
        w.cancel();
        w.ends(Ended);
        if !w.crashed {
            assert!(w.counts.is_empty(), "{:?}", w.counts);
        }
    });
}

/// What the front line does with a message, from its text to the record.
fn hears(w: &mut World, text: &str) {
    let roster = Roster {
        lead: agent(LEAD),
        concierge: "Dragon".into(),
        agents: vec![agent("eng1"), agent("researcher-1")],
        researcher: Some(agent("researcher-1")),
    };
    let heard = hear(text, true);
    w.line(roster.line(&heard).expect("a whole line"));
    if let Heard::Said(_, reply) = heard {
        w.finish(reply);
    }
}

const PASSED: &str = "I'm passing this to the lead, and the full answer will come here.";

#[test]
fn a_malformed_line_hands_the_message_to_the_lead_in_yoke_s_words() {
    for bad in [
        "It is slow because of the poll.",
        "ANSWER: it is the poll.",
        "HANDOFF\n\nPassing it on.",
        "HANDOFF agent:nobody\n\nPassing it to nobody.",
        "answer\n\nIt is the poll.",
        "",
    ] {
        example(&[(1, Saved), (1, Sending), (1, Queued)], |w| {
            w.receive();
            hears(w, bad);
            assert_eq!(w.to(), LEAD, "{bad:?}");
            assert_eq!(w.thread, [PASSED], "{bad:?}");
        });
    }
}

#[test]
fn a_settled_message_goes_to_its_agent_whatever_the_model_says() {
    for (target, author) in [(LEAD, Writer::Host), (LEAD, sam()), ("eng1", Writer::Host)] {
        for said in [
            "ANSWER",
            "HANDOFF researcher",
            "HANDOFF agent:eng1",
            "HANDOFF lead",
        ] {
            example(&[(1, Saved), (1, Sending), (1, Queued)], |w| {
                w.author = author.clone();
                w.target = agent(target);
                w.settled = true;
                w.receive();
                hears(w, &format!("{said}\n\nThe model's words."));
                assert_eq!(w.to(), target, "{said}");
                let right = said.ends_with(if target == LEAD { "lead" } else { "eng1" });
                if !right || w.crashed {
                    let line = w.thread[0].as_str();
                    let named = if target == LEAD { "the lead" } else { "eng1" };
                    if !right {
                        assert!(line.contains(named), "{line}");
                    }
                } else {
                    assert_eq!(w.thread, ["The model's words."], "{said}");
                }
            });
        }
    }
}

#[test]
fn an_invited_person_s_message_goes_to_the_lead_though_the_model_chose_another() {
    example(&[(1, Saved), (1, Sending), (1, Queued)], |w| {
        w.author = sam();
        w.receive();
        hears(w, "HANDOFF agent:eng1\n\nI'm passing this to eng1.");
        assert_eq!(w.to(), LEAD);
        assert_eq!(w.thread, [PASSED]);
    });
}

#[test]
fn a_question_no_researcher_can_take_says_that_the_lead_has_it() {
    example(&[(1, Saved), (1, Sending), (1, Queued)], |w| {
        w.receive();
        w.line(Line::Instead(agent(LEAD)));
        w.finish("I'm passing this to a researcher.");
        assert_eq!(w.to(), LEAD);
        assert_eq!(w.thread, [PASSED]);
    });
}

#[test]
fn a_changed_target_s_reply_shows_no_piece_of_the_model_s_words() {
    let dir = tempfile::tempdir().unwrap();
    let mut w = World::new(dir.path(), None);
    w.settled = true;
    w.receive();
    w.line(Line::Answer);
    w.session(&|r, w| r.publish(FL, w).map(|may| assert!(!may)));
    assert_eq!(w.thread, [PASSED]);
}

#[test]
fn an_answer_that_says_nothing_or_decides_again_becomes_a_handoff() {
    for said in ["ANSWER", "ANSWER\n\nHANDOFF lead\n\nPassing it on."] {
        example(&[(1, Saved), (1, Sending), (1, Queued)], |w| {
            w.receive();
            hears(w, said);
            assert_eq!(w.to(), LEAD);
            assert_eq!(w.thread, [PASSED]);
        });
    }
}

#[test]
fn a_held_message_is_asked_of_no_model() {
    let dir = tempfile::tempdir().unwrap();
    let mut w = World::new(dir.path(), None);
    w.author = sam();
    w.lets_through = false;
    w.receive();
    let r = w.record();
    assert_eq!(r.decision.state, DecisionState::Held);
    assert!(!r.reached);
}

// ---- Following up (section 7.3)

const MINUTE: u64 = 60_000;

/// `to`'s handoff has just gone, in a world Yoke isn't stopped in.
fn waiting_on(to: &str) -> (tempfile::TempDir, World) {
    let d = tempfile::tempdir().unwrap();
    let mut w = World::new(d.path(), None);
    w.target = agent(to);
    w.hand_over();
    w.follow_up();
    (d, w)
}

#[test]
fn a_question_not_taken_in_a_minute_goes_to_a_free_researcher_and_to_one_agent_only() {
    let path = [
        sent(1),
        then(1, &[Withdrawn]),
        sent(2),
        then(2, &[Taken, FindingsIn, Answered]),
    ]
    .concat();
    example(&path, |w| {
        w.target = agent("researcher-1");
        w.free = vec![agent("researcher-2")];
        w.hand_over();
        w.later(MINUTE - 1);
        assert!(!w.tickets.iter().any(|t| t.0 == "researcher-2"), "early");
        w.later(MINUTE);
        assert_eq!(w.to(), "researcher-2");
        w.takes();
        for n in 1..w.n() {
            w.old_ticket_runs(n);
        }
        assert_eq!(w.prints.len(), 1, "two agents have it: {:?}", w.prints);
        assert_eq!(w.prints[0].0, "researcher-2");
        w.posts(Outcome::Findings);
        w.lead_answers();
        w.ends(Answered);
    });
}

#[test]
fn a_question_moves_once_and_says_where_from() {
    let (_d, mut w) = waiting_on("researcher-1");
    assert_eq!(w.says(), None, "it has only just gone");
    w.free = vec![agent("researcher-2")];
    w.later(MINUTE);
    w.free = vec![agent("researcher-3")];
    w.later(MINUTE);
    assert_eq!((w.to(), w.n()), ("researcher-2".into(), 2));
    let from = "Yoke moved it from researcher-1, which hadn't started it.";
    let line = format!("researcher-2 hasn't picked this up yet. {from}");
    assert_eq!(w.says(), Some(line));
}

#[test]
fn nothing_moves_unless_the_first_copy_is_known_to_be_withdrawn() {
    // Its Mac doesn't say.
    let (_d, mut w) = waiting_on("researcher-1");
    w.free = vec![agent("researcher-2")];
    w.reachable = false;
    w.later(MINUTE);
    w.later(20 * MINUTE);
    assert_eq!((w.to(), w.n(), w.tickets()), ("researcher-1".into(), 1, 1));
    w.reachable = true;
    w.later(1);
    assert_eq!((w.to(), w.tickets()), ("researcher-2".into(), 2));
    assert!(!w.files.take("researcher-1", ID, 1).unwrap().is_some());

    // The researcher takes it just before.
    let (_d, mut w) = waiting_on("researcher-1");
    w.free = vec![agent("researcher-2")];
    assert!(w.command("researcher-1", 1));
    w.now += MINUTE;
    // Looked at between the check and the withdrawal: the file is already gone.
    w.attempt(&|r, w| r.follow_up(w));
    assert_eq!((w.state(), w.to()), (Some(Taken), "researcher-1".into()));
    assert_eq!(w.tickets(), 1);
    assert_eq!(w.says(), Some("researcher-1 has this.".into()));
}

#[test]
fn only_a_question_the_front_line_gave_a_researcher_is_moved() {
    let stays = |change: &dyn Fn(&mut World)| {
        let d = tempfile::tempdir().unwrap();
        let mut w = World::new(d.path(), None);
        w.target = agent("researcher-1");
        w.free = vec![agent("researcher-2")];
        change(&mut w);
        w.hand_over();
        w.later(2 * MINUTE);
        assert_eq!((w.n(), w.tickets()), (1, 1));
    };
    stays(&|w| w.settled = true);
    stays(&|w| w.free.clear());
    stays(&|w| w.target = with_words("researcher-1"));
    stays(&|w| w.target = agent("eng1"));
    stays(&|w| w.target = agent(LEAD));
    stays(&|w| {
        w.not_in_channel.insert("researcher-2".into());
    });
    stays(&|w| {
        w.author = sam();
        w.settled = true;
    });
}

#[test]
fn a_free_researcher_the_channel_doesn_t_hold_is_passed_over() {
    let (_d, mut w) = waiting_on("researcher-1");
    w.free = vec![agent("researcher-2"), agent("researcher-3")];
    w.not_in_channel.insert("researcher-2".into());
    w.later(MINUTE);
    assert_eq!((w.to(), w.n()), ("researcher-3".into(), 2));
}

#[test]
fn an_agent_with_the_words_in_its_ticket_isn_t_said_to_have_left_it() {
    let d = tempfile::tempdir().unwrap();
    let mut w = World::new(d.path(), None);
    w.target = with_words("eng1");
    w.hand_over();
    w.later(MINUTE);
    let line = "Yoke can't tell whether eng1 has started on this.";
    assert_eq!(w.says().unwrap(), line);
    w.later(14 * MINUTE);
    assert!(w.record().needs_attention());
    assert!(w.told_lead.is_empty(), "it may have it");
    w.note = Some((w.now, "Reading it.".into()));
    w.later(1);
    assert_eq!(w.says().unwrap(), "eng1 has this.");
    assert!(!w.record().needs_attention());
    assert_eq!(w.record().follow.unwrap().since, w.now - 1);
}

#[test]
fn an_agent_with_the_words_that_stopped_after_a_note_needs_a_person() {
    for (turn, quiet) in [(Turn::Unknown, TAKEN_QUIET), (Turn::Over, 0)] {
        let d = tempfile::tempdir().unwrap();
        let mut w = World::new(d.path(), None);
        w.target = with_words("eng1");
        w.hand_over();
        w.note = Some((w.now, "Reading it.".into()));
        w.turns.insert(1, Turn::Running);
        w.later(MINUTE);
        w.later(TAKEN_QUIET);
        assert!(!w.record().needs_attention(), "it is still at it");
        w.note = Some((w.now, "Found it.".into()));
        w.turns.insert(1, turn);
        if quiet > 0 {
            w.later(quiet - 1);
            assert!(!w.record().needs_attention());
        }
        w.later(1);
        assert!(w.record().needs_attention(), "{turn:?}");
        let line = "Yoke can't tell whether eng1 is still on this. Ask again or cancel it.";
        assert_eq!(w.says().unwrap(), line);
        // A newer note shows it is on it after all.
        w.turns.insert(1, Turn::Unknown);
        w.note = Some((w.now, "Nearly done.".into()));
        w.later(1);
        assert!(!w.record().needs_attention());
    }
}

#[test]
fn one_the_lead_passed_on_waits_on_the_agent_that_has_it_now() {
    let (_d, mut w) = waiting_on(LEAD);
    w.takes();
    w.turns.insert(1, Turn::Running);
    w.later(14 * MINUTE);
    assert_eq!(w.says().unwrap(), "Dragon has this.");
    w.passed_to = Some("researcher-1".into());
    w.later(MINUTE);
    assert_eq!(w.says().unwrap(), "Dragon passed this to researcher-1.");
    w.later(14 * MINUTE);
    assert!(w.updates.is_empty(), "it hasn't had it for 15 minutes");
    w.later(MINUTE);
    assert_eq!(w.updates, [1]);
    let asked = "Dragon passed this to researcher-1. Yoke asked for an update.";
    assert_eq!(w.says().unwrap(), asked);
    w.later(30 * MINUTE);
    assert_eq!(w.updates, [1], "once");
    // It came back, and the lead gets its own 15 minutes.
    w.passed_to = None;
    w.later(1);
    assert_eq!(w.says().unwrap(), "Dragon has this.");
    assert_eq!(w.updates, [1]);
    w.later(15 * MINUTE);
    assert_eq!(w.updates, [1, 1]);
}

#[test]
fn one_passed_on_is_in_hand_even_with_the_words_in_its_ticket() {
    let d = tempfile::tempdir().unwrap();
    let mut w = World::new(d.path(), None);
    w.target = with_words(LEAD);
    w.hand_over();
    w.passed_to = Some("researcher-1".into());
    w.later(MINUTE);
    assert_eq!(w.says().unwrap(), "Dragon passed this to researcher-1.");
}

#[test]
fn findings_a_lead_s_turn_ended_without_answering_say_so() {
    let (_d, mut w) = waiting_on("researcher-1");
    w.takes();
    w.posts(Outcome::Findings);
    w.lead_ticket = LeadTicket::Taken;
    w.lead_turn = Turn::Over;
    w.later(LEAD_ANSWER);
    assert!(w.record().needs_attention());
    let line = "Findings are in, but Dragon hasn't answered. Ask again or cancel it.";
    assert_eq!(w.says().unwrap(), line);
}

#[test]
fn a_handoff_nobody_takes_says_what_is_ahead_and_then_needs_attention() {
    let (_d, mut w) = waiting_on("researcher-1");
    w.ahead = Ahead::Busy(3);
    w.later(MINUTE - 1);
    assert_eq!(w.says(), None);
    w.later(1);
    let first = "researcher-1 hasn't picked this up yet.";
    assert_eq!(w.says().unwrap(), first);
    w.later(4 * MINUTE - 1);
    assert_eq!(w.says().unwrap(), first);
    w.later(1);
    let ahead = format!("{first} researcher-1 is busy, with 3 other tickets waiting.");
    assert_eq!(w.says().unwrap(), ahead);
    w.later(10 * MINUTE - 1);
    assert!(!w.record().needs_attention() && w.told_lead.is_empty());
    w.later(1);
    assert!(w.record().needs_attention());
    assert_eq!(w.says().unwrap(), format!("{ahead} Yoke told Dragon."));
    w.later(30 * MINUTE);
    assert_eq!(w.told_lead, [1], "told once");
    assert_eq!((w.n(), w.tickets()), (1, 1));
    // Picked up after all, it needs no one.
    w.takes();
    w.follow_up();
    assert!(!w.record().needs_attention());
    assert_eq!(w.says().unwrap(), "researcher-1 has this.");
}

#[test]
fn a_handoff_the_lead_leaves_says_what_yoke_did_and_tells_it_nothing_more() {
    let (_d, mut w) = waiting_on(LEAD);
    w.now += MINUTE;
    w.steer();
    w.follow_up();
    let line = "Dragon hasn't picked this up yet.";
    let did = "Yoke asked Dragon to take it now.";
    assert_eq!(w.says().unwrap(), format!("{line} {did}"));
    w.ahead = Ahead::Paused;
    w.later(14 * MINUTE);
    assert_eq!(w.says().unwrap(), format!("{line} Dragon is paused. {did}"));
    assert!(w.record().needs_attention());
    assert!(w.told_lead.is_empty(), "its ticket says it already");
}

#[test]
fn an_agent_that_has_it_shows_its_last_note_and_is_asked_once_for_an_update() {
    let (_d, mut w) = waiting_on("eng1");
    w.later(3 * MINUTE);
    w.takes();
    let taken = w.record().handoff.unwrap().taken_at.unwrap();
    w.later(MINUTE);
    let follow = w.record().follow.unwrap();
    assert_eq!(follow.since, taken, "since it was picked up");
    assert_eq!(follow.line.unwrap(), "eng1 has this.");
    w.note = Some((w.now, "Reading\nthe sidebar code.".into()));
    w.later(4 * MINUTE - 1);
    assert_eq!(w.says().unwrap(), "eng1 has this.");
    w.later(1);
    let noted = "eng1 has this. Latest note: “Reading the sidebar code.”";
    assert_eq!(w.says().unwrap(), noted);
    w.later(10 * MINUTE - 1);
    assert!(w.updates.is_empty());
    w.later(1);
    let asked = format!("{noted} Yoke asked for an update.");
    assert_eq!(w.says().unwrap(), asked);
    w.later(30 * MINUTE);
    assert_eq!(w.updates, [1], "asked once");
    assert!(!w.record().needs_attention(), "it is at work");
    w.note = Some((w.now, "It was the badge. ".repeat(20)));
    w.later(1);
    let line = w.says().unwrap();
    assert!(line.ends_with("…”"), "{line}");
    assert!(line.chars().count() < 250);
}

#[test]
fn a_note_from_an_agent_gone_quiet_shows_it_is_still_on_it() {
    let (_d, mut w) = waiting_on(LEAD);
    w.takes();
    w.turns.insert(1, Turn::Unknown);
    w.later(15 * MINUTE);
    assert!(w.record().needs_attention());
    let line = "Yoke can't tell whether Dragon is still on this. Ask again or cancel it.";
    assert_eq!(w.says().unwrap(), line);
    assert_eq!(w.updates, [1]);
    w.note = Some((w.now + 1, "Nearly there.".into()));
    w.later(MINUTE);
    assert!(!w.record().needs_attention());
    let line = "Dragon has this. Latest note: “Nearly there.”";
    assert_eq!(w.says().unwrap(), line);
    w.later(15 * MINUTE);
    assert!(w.record().needs_attention(), "quiet again");
}

#[test]
fn findings_the_lead_leaves_go_ahead_of_its_other_tickets_and_to_no_one_else() {
    let (_d, mut w) = waiting_on("researcher-1");
    w.free = vec![agent("researcher-2")];
    w.takes();
    w.posts(Outcome::Findings);
    w.follow_up();
    let waits = "Findings are in, waiting for Dragon.";
    assert_eq!(w.says().unwrap(), waits);
    w.later(MINUTE - 1);
    assert_eq!(w.moved_up, 0);
    w.ahead = Ahead::Busy(1);
    w.later(1);
    let up = "Yoke put them ahead of its other tickets.";
    assert_eq!(w.says().unwrap(), format!("{waits} {up}"));
    w.later(4 * MINUTE);
    let ahead = "Dragon is busy, with 1 other ticket waiting.";
    assert_eq!(w.says().unwrap(), format!("{waits} {ahead} {up}"));
    assert!(!w.record().needs_attention());
    w.later(10 * MINUTE);
    assert!(w.record().needs_attention());
    assert_eq!((w.moved_up, w.lead_asks, w.tickets()), (1, 1, 1));
    w.lead_ticket = LeadTicket::Running;
    w.later(1);
    assert_eq!(w.says().unwrap(), "Dragon is finishing the answer.");
    w.lead_answers();
    w.follow_up();
    w.ends(Answered);
    assert_eq!(w.record().follow, None, "nothing left to follow up");
}

#[test]
fn stopped_at_any_save_of_a_follow_up_no_one_is_told_or_asked_twice() {
    example(&[sent(1), then(1, &[Taken, Answered])].concat(), |w| {
        w.target = agent("eng1");
        w.hand_over();
        w.later(15 * MINUTE);
        w.later(MINUTE);
        w.takes();
        w.later(15 * MINUTE);
        w.later(MINUTE);
        let once = |all: &[u32]| {
            let set: BTreeSet<_> = all.iter().collect();
            set.len() == all.len()
        };
        assert!(once(&w.told_lead) && once(&w.updates), "{:?}", w.told_lead);
        if !w.crashed {
            assert_eq!((w.told_lead.len(), w.updates.len()), (1, 1));
        }
        w.posts(Outcome::Answer);
        w.ends(Answered);
    });
}

#[test]
fn a_notice_that_didn_t_go_is_sent_once_the_swarm_is_back() {
    let (_d, mut w) = waiting_on("eng1");
    w.swarm_up = false;
    w.later(15 * MINUTE);
    assert_eq!(w.says().unwrap().matches("Yoke told").count(), 0);
    w.swarm_up = true;
    w.later(1);
    assert_eq!(w.told_lead, [1]);
}

#[test]
fn time_under_stop_doesn_t_count_and_nothing_is_done_in_it() {
    let (_d, mut w) = waiting_on("researcher-1");
    w.free = vec![agent("researcher-2")];
    w.later(MINUTE / 2);
    w.stopped = true;
    w.follow_up();
    w.later(60 * MINUTE);
    assert_eq!((w.n(), w.says()), (1, None));
    w.stopped = false;
    w.follow_up();
    w.later(MINUTE / 2 - 1);
    assert_eq!((w.n(), w.says()), (1, None), "just short of a minute");
    w.later(1);
    assert_eq!(w.n(), 2);
    assert!(!w.record().needs_attention());
}

#[test]
fn asking_again_starts_the_wait_over() {
    let (_d, mut w) = waiting_on(LEAD);
    w.later(15 * MINUTE);
    assert!(w.record().needs_attention());
    w.person(&|r, w| r.ask_again(w).map(|_| ()));
    w.follow_up();
    assert!(!w.record().needs_attention());
    assert_eq!(w.says(), None);
}

#[test]
fn one_that_can_t_be_sent_says_so_and_one_held_for_the_host_chases_no_one() {
    let d = tempfile::tempdir().unwrap();
    let mut w = World::new(d.path(), None);
    w.swarm_up = false;
    w.hand_over();
    w.later(MINUTE);
    let line = "Yoke hasn't been able to send this to Dragon yet. It keeps trying.";
    assert_eq!(w.says().unwrap(), line);
    w.later(14 * MINUTE);
    assert!(w.record().needs_attention());
    assert!(w.told_lead.is_empty());

    let d = tempfile::tempdir().unwrap();
    let mut w = World::new(d.path(), None);
    w.author = sam();
    w.swarm_up = false;
    w.hand_over();
    w.lets_through = false;
    w.later(1);
    assert_eq!(w.state(), Some(Held));
    w.later(60 * MINUTE);
    assert_eq!((w.says(), w.record().needs_attention()), (None, false));
    // Let through, it starts its wait then.
    w.lets_through = true;
    w.later(1);
    assert_eq!((w.says(), w.record().needs_attention()), (None, false));
}

#[test]
fn a_mac_that_doesn_t_answer_is_said_to_and_needs_attention_after_fifteen_minutes() {
    let (_d, mut w) = waiting_on("researcher-1");
    let look = |w: &mut World, ms: u64| {
        w.now += ms;
        let locked = w.records.lock(ID).unwrap();
        let mut r = locked.read().unwrap().unwrap();
        w.locked = Some(locked);
        r.out_of_reach(w).unwrap();
        w.locked = None;
    };
    look(&mut w, MINUTE);
    let line = "Yoke can't reach the Mac researcher-1 runs on. It keeps trying.";
    assert_eq!(w.says().unwrap(), line);
    assert!(!w.record().needs_attention());
    look(&mut w, 14 * MINUTE);
    assert!(w.record().needs_attention());
    assert!(w.told_lead.is_empty());
    // An agent that had it isn't known to be on it either.
    let (_d, mut w) = waiting_on("eng1");
    w.takes();
    look(&mut w, 15 * MINUTE);
    assert!(w.record().needs_attention());
    w.follow_up();
    assert!(!w.record().needs_attention(), "its Mac answers again");
}
