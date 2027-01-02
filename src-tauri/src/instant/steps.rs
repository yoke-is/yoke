//! What Yoke does for a message, from its saved record alone. Every step saves the record before
//! it acts and again once it knows how that went, so whatever stops the app, [`Record::restart`]
//! and then [`Record::tick`] go on from the last save: an uncertain send is never repeated, and
//! each answer comes once.
//!
//! What the steps act on (kitchen, the agent's Mac, the thread) is behind [`Hands`].

use std::io;

use super::files::Place;
use super::follow_up::{Ahead, Told, MOVE_AFTER};
use super::record::{
    Choice, Decision, DecisionState, Handoff, Leftover, Record, Reply, State, Target, Tell,
    Waiting, Why, GIVEN_ON,
};
use super::scope::{Act, Approved, Counted, Hold, Refusal, Scope, Verdict, LEAD};

/// How long the lead has, once asked to answer from the findings, before the question is settled
/// when Yoke can't see it working on it.
pub const LEAD_ANSWER: u64 = 15 * 60_000;
/// How long an agent may have a message, with nothing posted and no word on whether its turn is
/// over, before a person is needed.
pub const TAKEN_QUIET: u64 = 15 * 60_000;
/// Attempts at one message before a person is needed: an agent whose turns keep ending without
/// an answer isn't asked for ever.
pub const MAX_ATTEMPTS: u32 = 5;
/// How long after a person last asked for it a message is still sent. Later, what it asks for may
/// be done or no longer wanted, so the person says.
pub const SEND_WITHIN: u64 = 24 * 60 * 60_000;

/// How asking for a ticket went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Sent {
    Ticket(String),
    /// It certainly didn't go (`BridgeError::NotDelivered`): the swarm is down, say.
    NotDelivered,
    /// Kitchen said no.
    Refused,
    /// It may have gone.
    Unknown,
}

/// What an agent's work on an attempt came to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Nothing,
    Findings,
    Answer,
}

/// Whether an agent is still on it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Turn {
    Running,
    /// Known to be over.
    Over,
    Unknown,
}

/// How the ticket that asks the lead to answer from the findings stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeadTicket {
    Queued,
    /// The lead is on it now.
    Running,
    /// The lead got it. Nothing shows whether it is still on it.
    Taken,
    /// It can't be read, or never reached the lead.
    Unknown,
}

/// Whether an attempt's agent is still the one to have it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Seat {
    Here,
    Replaced(Target),
    /// It left, and no one took its place.
    Empty,
    Unknown,
}

/// What the steps act on. Nothing here is asked to undo or repeat an uncertain send.
pub trait Hands {
    /// Epoch ms.
    fn now(&self) -> u64;
    /// Save the record whole. Nothing the record describes is done before this returns.
    fn save(&mut self, record: &Record) -> io::Result<()>;
    /// `scope::authorize` for this message.
    fn authorize(&mut self, record: &Record, target: &str, act: Act) -> Verdict;
    /// `scope::standing`: `authorize` without approval, the switches or the cap; counts nothing.
    fn standing(&mut self, record: &Record, target: &str) -> Result<(), Verdict>;
    /// Give back a count. Fine to repeat for the same message. False: try again later.
    fn give_back(&mut self, id: &str, counted: &Counted) -> bool;
    /// The project's lead.
    fn lead(&mut self) -> Target;
    /// Whether a front-line session can take the message now.
    fn session_free(&mut self) -> bool;
    /// Add the reply to the thread as `reply_file(id)`. Adding it again changes nothing.
    fn show(&mut self, id: &str, text: &str) -> io::Result<()>;
    /// Write the attempt's file (`Files::put`). False: that Mac can't be reached.
    fn put(&mut self, record: &Record, to: &str, n: u32) -> bool;
    /// Ask kitchen for the attempt's ticket.
    fn send(&mut self, record: &Record, to: &Target, n: u32) -> Sent;
    fn look(&mut self, to: &str, id: &str, n: u32) -> Place;
    /// How long before `now`, in ms, the file last seen `Taken` was taken. None when nothing says.
    fn taken_ago(&mut self, to: &str, id: &str, n: u32) -> Option<u64>;
    /// `Files::withdraw`.
    fn withdraw(&mut self, to: &str, id: &str, n: u32, after_turn: bool) -> Place;
    /// `Files::delete`. False: try again later.
    fn delete(&mut self, to: &str, id: &str, n: u32) -> bool;
    /// What was posted for the attempt: the lead's answer once there is one, else findings.
    fn outcome(&mut self, record: &Record, to: &str, n: u32) -> Outcome;
    /// Whether `to`'s turn on the attempt is over. Only `Over` lets its file be taken back.
    fn turn(&mut self, to: &str, id: &str, n: u32) -> Turn;
    fn seat(&mut self, to: &str) -> Seat;
    /// Ask the lead to answer from the findings.
    fn ask_lead(&mut self, record: &Record) -> Sent;
    /// Whether the lead is working on the answer it was asked for.
    fn lead_turn(&mut self, id: &str) -> Turn;
    /// The agent that the message's agent gave it on to by itself, outside this record.
    fn given_on(&mut self) -> io::Result<Option<Target>>;
    /// Tell an agent to stop, naming the message and attempt. Asked again only after
    /// `NotDelivered`, which is also the answer while everything is stopped.
    fn tell_to_stop(&mut self, to: &str, id: &str, n: u32) -> Sent;
    /// Type the take command into the lead's session. Whether the lead has the message, only the
    /// file in `taken` says: the answer here is for the line a person reads.
    fn type_take(&mut self, to: &str, id: &str, n: u32) -> Told;
    /// The lead isn't blocked or at a question.
    fn lead_can_be_steered(&mut self) -> bool;

    // What following up asks (`Record::follow_up`).

    /// Everything is stopped.
    fn is_stopped(&mut self) -> bool;
    /// The agent that has what went to `to`: a move off a usage limit can have given it to another.
    fn has_it(&mut self, to: &str) -> String;
    /// What a person calls `agent`.
    fn name(&mut self, agent: &str) -> String;
    /// A researcher that isn't in `not`, with nothing in hand or waiting.
    fn free_researcher(&mut self, not: &[String]) -> Option<Target>;
    /// What keeps `agent` from a message in its queue.
    fn ahead(&mut self, agent: &str) -> Ahead;
    /// The agent the message's agent passed it on to by itself, by name. Unlike `given_on`, one on
    /// its way out may be missed: the next look sees it.
    fn passed_to(&mut self) -> io::Result<Option<String>>;
    /// How the ticket that asked the lead to answer from the findings stands.
    fn lead_ticket(&mut self, record: &Record) -> LeadTicket;
    /// Put the findings the lead was asked to answer from ahead of its other tickets. Fine to
    /// repeat. True once they are known to be there.
    fn move_up(&mut self, record: &Record) -> bool;
    /// Tell the lead that another agent hasn't taken it, and that it is still that agent's.
    fn tell_lead(&mut self, record: &Record) -> Told;
    /// Ask the agent that has it for a line on how it stands.
    fn ask_update(&mut self, record: &Record) -> Told;
    /// The last note the attempt's agent wrote on its way to the answer, and when.
    fn latest_note(&mut self, record: &Record) -> Option<(u64, String)>;
}

/// A session's first line, read and checked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Line {
    Answer,
    Handoff(Target),
    /// It chose one that can't have the message, so this one gets it.
    Instead(Target),
    /// No first line the instructions allow.
    Unusable,
}

/// Where the message stands with `authorize`, for the steps after a handoff is saved.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Standing {
    Fine,
    /// Nothing is sent, and nothing is ended.
    Unsure,
    /// Only this target can't have it.
    NotThisTarget,
}

impl Record {
    fn new(id: &str, scope: Scope, target: Target, settled: bool) -> Record {
        Record {
            id: id.into(),
            scope,
            target,
            settled,
            decision: Decision {
                state: DecisionState::Open,
                by: None,
                choice: None,
            },
            reply: Reply::default(),
            waiting: None,
            handoff: None,
            approval: None,
            counted: None,
            returning: Vec::new(),
            was_let_in: false,
            reached: false,
            last_turn: false,
            attention: false,
            had: false,
            asked_again_at: 0,
            asked_at: None,
            leftovers: Vec::new(),
            follow: None,
        }
    }

    /// A message just saved in the thread: every check runs against its settled target before a
    /// model sees a word of it. Its decision is left open only when a session is on it.
    pub fn receive(
        id: &str,
        scope: Scope,
        target: Target,
        settled: bool,
        h: &mut dyn Hands,
    ) -> io::Result<Record> {
        let mut r = Record::new(id, scope, target, settled);
        r.asked_at = Some(h.now());
        h.save(&r)?;
        let to = r.target.name.clone();
        match h.authorize(&r, &to, Act::Infer) {
            Verdict::Go { counted, .. } if h.session_free() => {
                r.passed(counted);
                r.reached = true;
                h.save(&r)?;
            }
            // Counted here already, for the same message and target: asked again, it adds nothing.
            Verdict::Go { counted, .. } => {
                r.passed(counted);
                r.decide(h)?;
            }
            _ => r.decide(h)?,
        }
        Ok(r)
    }

    /// Go on after the app stopped: whatever was under way without a saved result is uncertain.
    pub fn restart(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        let mut changed = false;
        if let Some(a) = self.handoff.as_mut().filter(|a| a.state == State::Sending) {
            a.go(State::Unconfirmed)?;
            self.reached = true;
            changed = true;
        }
        for l in &mut self.leftovers {
            if l.tell == Tell::Sending {
                l.tell = Tell::No;
                changed = true;
            }
        }
        if changed {
            h.save(self)?;
        }
        self.go_on_without_session(h)
    }

    /// Whether a front-line session still has to decide, or to finish the reply.
    pub fn waits_on_session(&self) -> bool {
        match self.decision.state {
            DecisionState::Open => true,
            DecisionState::Made => self.unanswered_reply(),
            DecisionState::Held | DecisionState::Refused => false,
        }
    }

    /// The session on the message is gone, or said nothing for too long: Yoke does its part.
    pub fn go_on_without_session(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        match self.decision.state {
            DecisionState::Open => self.decide(h),
            DecisionState::Made if self.unanswered_reply() => self.winner_failed(h),
            _ => Ok(()),
        }
    }

    /// The decision is made, and its reply is neither saved nor given up.
    fn unanswered_reply(&self) -> bool {
        self.reply.text.is_none() && !self.reply.closed && self.waiting.is_none()
    }

    // ---- The decision

    /// `session`'s decision line. False: its output is thrown away, because another was first or
    /// the line is unusable, in which case Yoke decides.
    pub fn line(&mut self, session: &str, line: Line, h: &mut dyn Hands) -> io::Result<bool> {
        if self.decision.state != DecisionState::Open {
            return Ok(false);
        }
        let chose = match &line {
            Line::Handoff(to) => Some(to.name.clone()),
            _ => None,
        };
        let to = match line {
            Line::Unusable => return self.decide(h).map(|()| false),
            // A target Yoke settled always gets the message itself.
            Line::Answer if !self.settled => None,
            _ if self.settled => Some(self.target.clone()),
            // An invited person's words go to the lead, whatever a model says.
            _ if self.scope.guest().is_some() => Some(h.lead()),
            Line::Handoff(to) | Line::Instead(to) => Some(to),
            Line::Answer => None,
        };
        let changed = to
            .as_ref()
            .is_some_and(|to| chose.as_ref() != Some(&to.name));
        self.decision = Decision {
            state: DecisionState::Made,
            by: Some(session.into()),
            choice: Some(match to {
                None => Choice::Answer,
                Some(_) => Choice::Handoff,
            }),
        };
        if let Some(to) = to {
            self.attempt(to, h.now());
        }
        h.save(self)?;
        // Its words are about another target than the real one, so none of them are shown.
        if changed && self.publish(session, h)? {
            self.reply.text = Some(passing_line(&self.current_target()));
            h.save(self)?;
        }
        Ok(true)
    }

    /// Yoke decides: no usable line in 8 s, no session, a restart, or a message that was held.
    /// It is a handoff to the settled target once every check passes.
    pub fn decide(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        use DecisionState::*;
        if !matches!(self.decision.state, Open | Held) {
            return Ok(());
        }
        let mut to = self.target.clone();
        loop {
            match h.authorize(self, &to.name, Act::Handoff) {
                Verdict::Go { counted, .. } => self.passed(counted),
                // It waits in `saved` until Resume. The rest is asked again then.
                Verdict::Paused => {}
                no if self.is_lost(&no) => return self.lose_access(&no, h),
                Verdict::Held { why, words } => {
                    let waiting = Some(waits(&to.name, why, words));
                    if self.decision.state != Held || self.waiting != waiting {
                        self.decision.state = Held;
                        self.waiting = waiting;
                        h.save(self)?;
                    }
                    return Ok(());
                }
                Verdict::Refused {
                    of: Refusal::Target,
                    words,
                } => {
                    let lead = h.lead();
                    if to.name != lead.name {
                        to = lead;
                        continue;
                    }
                    return self.refuse(words, h);
                }
                Verdict::Refused { words, .. } => return self.refuse(words, h),
            }
            break;
        }
        self.decision = Decision {
            state: Made,
            by: None,
            choice: Some(Choice::Handoff),
        };
        self.waiting = None;
        self.reply.text = Some(passing_line(&to.name));
        self.attempt(to, h.now());
        h.save(self)
    }

    /// It passed: remember what it was counted against, and give back a count it replaces.
    fn passed(&mut self, counted: Option<Counted>) {
        self.was_let_in = true;
        if let Some(new) = counted {
            if let Some(old) = self.counted.replace(new) {
                self.returning.push(old);
            }
        }
    }

    // ---- The reply

    /// Whether `session` may show the next piece of its text. False: show nothing more and take
    /// away what was shown.
    pub fn publish(&mut self, session: &str, h: &mut dyn Hands) -> io::Result<bool> {
        if !self.is_writing(session) {
            return Ok(false);
        }
        let to = self.current_target();
        match h.authorize(self, &to, Act::Publish) {
            Verdict::Go { counted, .. } => {
                if counted.is_some() {
                    self.passed(counted);
                    h.save(self)?;
                }
                Ok(true)
            }
            no => self.cut_off(no, h).map(|()| false),
        }
    }

    /// `session`'s whole reply. It is shown only if it may still be.
    pub fn finish(&mut self, session: &str, text: &str, h: &mut dyn Hands) -> io::Result<()> {
        if !self.publish(session, h)? {
            return Ok(());
        }
        let Some(text) = super::said::shown(text) else {
            return self.winner_failed(h);
        };
        // The model wrote about the target it chose; if another has it by now, say who.
        let moved = self.handoff.as_ref().filter(|a| a.n > 1);
        self.reply.written = moved.is_none();
        self.reply.text = Some(moved.map_or(text, |a| passing_line(&a.to.name)));
        h.save(self)
    }

    /// `session` crashed, hit its account's limit or was ended.
    pub fn session_ended(&mut self, session: &str, h: &mut dyn Hands) -> io::Result<()> {
        if self.is_writing(session) {
            return self.winner_failed(h);
        }
        Ok(())
    }

    fn is_writing(&self, session: &str) -> bool {
        self.decision.state == DecisionState::Made
            && self.decision.by.as_deref() == Some(session)
            && self.unanswered_reply()
    }

    fn current_target(&self) -> String {
        let to = self.handoff.as_ref().map(|a| &a.to);
        to.unwrap_or(&self.target).name.clone()
    }

    /// The winner is gone: Yoke finishes the reply. No second race.
    fn winner_failed(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        if self.state().is_some_and(State::is_final) {
            // Its agent answered first, so there is nothing left to pass on.
            self.reply.closed = true;
            return h.save(self);
        }
        if self.handoff.is_none() {
            self.decision.choice = Some(Choice::Handoff);
            self.attempt(self.target.clone(), h.now());
        }
        self.reply.text = Some(passing_line(&self.current_target()));
        h.save(self)
    }

    /// `authorize` said `no` while the reply was being written, so the partial text goes.
    fn cut_off(&mut self, no: Verdict, h: &mut dyn Hands) -> io::Result<()> {
        if self.is_lost(&no) {
            return self.lose_access(&no, h);
        }
        match no {
            Verdict::Go { .. } | Verdict::Paused => self.winner_failed(h),
            Verdict::Held { why, words } => match self.state() {
                None => {
                    self.decision.state = DecisionState::Held;
                    self.waiting = Some(waits(&self.target.name, why, words));
                    h.save(self)
                }
                Some(State::Saved) => self.hold(why, words, h),
                // It was allowed when it went, so it goes on.
                Some(_) => self.winner_failed(h),
            },
            // The message itself is fine, so the lead gets it, once `authorize` agrees.
            Verdict::Refused {
                of: Refusal::Target,
                words,
            } => {
                let lead = h.lead();
                if self.current_target() == lead.name {
                    return self.refuse(words, h);
                }
                match self.state() {
                    None => {
                        self.decision.choice = Some(Choice::Handoff);
                        self.attempt(lead, h.now());
                        h.save(self)?;
                    }
                    Some(State::Saved | State::Queued | State::Unconfirmed | State::Refused) => {
                        self.move_to(lead, h)?
                    }
                    Some(_) => {}
                }
                self.tick(h)?;
                if self.unanswered_reply() {
                    self.winner_failed(h)?;
                }
                Ok(())
            }
            Verdict::Refused { words, .. } => self.refuse(words, h),
        }
    }

    // ---- Refused, held and lost

    /// The author lost access, whatever `authorize` calls it. Someone never let in only waits.
    fn is_lost(&self, no: &Verdict) -> bool {
        match no {
            Verdict::Refused { of, .. } => *of == Refusal::Author,
            Verdict::Held { why, .. } => *why == Hold::Admit && self.was_let_in,
            Verdict::Go { .. } | Verdict::Paused => false,
        }
    }

    /// No reply is shown, and only a turn already under way may finish.
    fn lose_access(&mut self, no: &Verdict, h: &mut dyn Hands) -> io::Result<()> {
        if matches!(
            self.decision.state,
            DecisionState::Open | DecisionState::Held
        ) {
            self.decision.state = DecisionState::Refused;
            // A Viewer's own message: the room's words for why it can't be asked.
            if let (Verdict::Refused { words, .. }, false) = (no, self.was_let_in) {
                self.reply.text = Some(words.clone());
            }
        }
        if self.decision.state == DecisionState::Made && !self.reply.shown {
            self.reply.text = None;
        }
        if self.reply.text.is_none() {
            self.reply.closed = true;
        }
        self.last_turn(h)
    }

    /// The message can go to no one: say so in the refusal's own words.
    fn refuse(&mut self, words: String, h: &mut dyn Hands) -> io::Result<()> {
        self.decision.state = DecisionState::Refused;
        if self.reply.text.is_none() && !self.reply.closed {
            self.reply.text = Some(words);
        }
        self.last_turn(h)
    }

    fn last_turn(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        self.waiting = None;
        self.last_turn = true;
        if self.handoff.is_none() {
            self.unreached();
        }
        h.save(self)
    }

    /// An unsent handoff its target may not have now: it waits, for the same target, and the
    /// host is asked. The line that names the target comes once it goes.
    fn hold(&mut self, why: Hold, words: Option<String>, h: &mut dyn Hands) -> io::Result<()> {
        let Some(a) = self.handoff.as_mut() else {
            return Ok(());
        };
        let waiting = Some(waits(&a.to.name, why, words));
        if a.state == State::Held && self.waiting == waiting {
            return Ok(());
        }
        if a.state != State::Held {
            a.go(State::Held)?;
        }
        self.waiting = waiting;
        h.save(self)
    }

    /// The host's Approve, for the target it waits for and no other.
    pub fn approve(&mut self, by: &str, at: u64, h: &mut dyn Hands) -> io::Result<()> {
        let Some(waiting) = &self.waiting else {
            return Ok(());
        };
        self.approval = Some(Approved {
            by: by.into(),
            target: waiting.target.clone(),
            at,
        });
        h.save(self)
    }

    /// The host takes an Approve back. What already went is left as it is.
    pub fn withdraw_approval(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        if self.approval.take().is_some() {
            h.save(self)?;
        }
        Ok(())
    }

    // ---- Ending

    /// The person cancelled it.
    pub fn cancel(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        self.stop(Why::Cancelled, h)
    }

    /// The host said no.
    pub fn deny(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        self.stop(Why::Denied, h)
    }

    fn stop(&mut self, why: Why, h: &mut dyn Hands) -> io::Result<()> {
        if self.state().is_some_and(State::is_final) {
            return Ok(());
        }
        if matches!(
            self.decision.state,
            DecisionState::Open | DecisionState::Held
        ) {
            self.decision.state = DecisionState::Refused;
        }
        if self.reply.text.is_none() {
            self.reply.closed = true;
        }
        self.waiting = None;
        if self.handoff.is_some() {
            return self.end(why, h);
        }
        self.unreached();
        h.save(self)
    }

    /// End the handoff. The same save lists what is left to do.
    fn end(&mut self, why: Why, h: &mut dyn Hands) -> io::Result<()> {
        let given_on = match why {
            Why::Unanswered => None,
            Why::Cancelled | Why::Denied => h.given_on()?,
        };
        if let Some(a) = self.handoff.as_mut() {
            let tell = match a.state.is_out() && why != Why::Unanswered {
                true => Tell::Due,
                false => Tell::No,
            };
            // Asked to answer from findings, the lead is the one still at work.
            let lead = (a.lead_asked.is_some() && tell == Tell::Due).then(|| h.lead());
            a.go(State::Ended)?;
            a.why = Some(why);
            self.leftovers.push(Leftover {
                n: a.n,
                to: a.to.clone(),
                tell: if lead.is_some() { Tell::No } else { tell },
            });
            if let Some(lead) = lead {
                self.leftovers.push(Leftover {
                    n: a.n,
                    to: Target {
                        words: true,
                        ..lead
                    },
                    tell: Tell::Due,
                });
            }
            self.leftovers.extend(given_on.map(|to| Leftover {
                n: GIVEN_ON,
                to,
                tell: Tell::Due,
            }));
        }
        self.waiting = None;
        self.attention = false;
        self.unreached();
        h.save(self)
    }

    /// A message that reached no one, model included, isn't counted.
    fn unreached(&mut self) {
        if !self.reached {
            self.returning.extend(self.counted.take());
        }
    }

    /// The host sees that no one answered: what was under way ended without an answer.
    pub fn left_unanswered(&self) -> bool {
        self.handoff.as_ref().and_then(|a| a.why) == Some(Why::Unanswered)
    }

    // ---- Moving on

    /// A new attempt, unsent. What `authorize` says of its target is asked before it goes.
    fn attempt(&mut self, to: Target, now: u64) {
        let n = self.handoff.as_ref().map_or(1, |a| a.n + 1);
        self.handoff = Some(Handoff {
            n,
            state: State::Saved,
            at: Some(now),
            sent_at: None,
            slot: to.researcher.then(crate::store::new_id),
            to,
            ticket: None,
            reminded: None,
            steered: false,
            steer_sent: false,
            taken_at: None,
            next: None,
            lead_asked: None,
            lead_ticket: None,
            why: None,
        });
    }

    /// Give it to `to` instead, once the attempt it is in is withdrawn. If its agent has it, it
    /// stays there.
    pub fn move_to(&mut self, to: Target, h: &mut dyn Hands) -> io::Result<()> {
        if self.last_turn {
            return Ok(());
        }
        let Some(a) = self.handoff.as_mut() else {
            return Ok(());
        };
        let sent_words = a.to.words && matches!(a.state, State::Queued | State::Unconfirmed);
        let movable = matches!(
            a.state,
            State::Saved | State::Held | State::Queued | State::Unconfirmed | State::Refused
        );
        if !movable || sent_words || a.next.as_ref() == Some(&to) {
            return Ok(());
        }
        a.next = Some(to);
        h.save(self)
    }

    /// The person pressed Ask again. False: it can't be withdrawn (its words are in a ticket, or
    /// an agent has it), so nothing is sent again.
    pub fn ask_again(&mut self, h: &mut dyn Hands) -> io::Result<bool> {
        let Some(a) = self.handoff.as_mut().filter(|a| !a.state.is_final()) else {
            return Ok(false);
        };
        if self.last_turn {
            return Ok(false);
        }
        let asked = match a.state {
            State::Queued | State::Unconfirmed if a.to.words => false,
            State::Queued | State::Unconfirmed | State::Refused => {
                a.next = Some(a.to.clone());
                true
            }
            State::FindingsIn => {
                a.lead_asked = None;
                a.lead_ticket = None;
                true
            }
            State::Withdrawn => true,
            _ => false,
        };
        let n = a.n;
        if asked || self.attention {
            self.attention = false;
            self.asked_again_at = n;
        }
        self.asked_at = Some(h.now());
        h.save(self)?;
        Ok(asked)
    }

    /// Have the lead take a waiting handoff in its running session. The command is the ticket's
    /// own, for the same file, so whichever runs second gets no words.
    pub fn steer(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        let Some(a) = self.handoff.as_ref() else {
            return Ok(());
        };
        let waiting = matches!(a.state, State::Queued | State::Unconfirmed);
        let (to, n) = (a.to.clone(), a.n);
        if !waiting || a.steered || to.words || a.next.is_some() || self.last_turn {
            return Ok(());
        }
        if to.name != h.lead().name {
            return Ok(());
        }
        match h.authorize(self, &to.name, Act::Steer) {
            Verdict::Go { counted, .. } => self.passed(counted),
            // `tick` settles a message that may not go on.
            _ => return Ok(()),
        }
        if !h.lead_can_be_steered() {
            return h.save(self);
        }
        if let Some(a) = self.handoff.as_mut() {
            a.steered = true;
        }
        h.save(self)?;
        if h.type_take(&to.name, &self.id, n) == Told::Yes {
            if let Some(a) = self.handoff.as_mut() {
                a.steer_sent = true;
            }
            h.save(self)?;
        }
        Ok(())
    }

    // ---- Going on

    /// Do what is next for the message until nothing more can be done now. Safe to call at any
    /// time; following up calls it on each open message.
    pub fn tick(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        loop {
            let before = self.clone();
            self.clear_leftovers(h)?;
            self.give_back(h)?;
            if self.decision.state == DecisionState::Held {
                self.decide(h)?;
            }
            self.show(h)?;
            self.follow(h)?;
            if *self == before {
                return Ok(());
            }
        }
    }

    /// Show the saved reply: with its handoff saved, and before that is sent. Asked again first,
    /// as access can have changed since the text was saved.
    fn show(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        if self.reply.text.is_none() || self.reply.shown {
            return Ok(());
        }
        if self.reply.written {
            match h.authorize(self, &self.current_target(), Act::Publish) {
                // Finished before everything was stopped: showing it starts nothing.
                Verdict::Go { .. } | Verdict::Paused => {}
                no => {
                    self.reply = Reply::default();
                    return self.cut_off(no, h);
                }
            }
        } else if self.decision.state == DecisionState::Made {
            self.stands(h)?;
        }
        if let Some(text) = self.reply.text.clone() {
            h.show(&self.id, &text)?;
            self.reply.shown = true;
            h.save(self)?;
        }
        Ok(())
    }

    fn give_back(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        let before = self.returning.len();
        let id = self.id.clone();
        self.returning.retain(|c| !h.give_back(&id, c));
        if self.returning.len() != before {
            h.save(self)?;
        }
        Ok(())
    }

    fn clear_leftovers(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        let mut i = 0;
        while i < self.leftovers.len() {
            let l = self.leftovers[i].clone();
            let to = l.to.name.as_str();
            let place = match l.to.words {
                true => Place::Taken,
                false => h.withdraw(to, &self.id, l.n, false),
            };
            if place == Place::Unknown {
                i += 1;
                continue;
            }
            if place == Place::Taken && l.tell == Tell::Due {
                self.leftovers[i].tell = Tell::Sending;
                h.save(self)?;
                if h.tell_to_stop(to, &self.id, l.n) == Sent::NotDelivered {
                    self.leftovers[i].tell = Tell::Due;
                    h.save(self)?;
                    i += 1;
                    continue;
                }
            }
            if l.to.words || h.delete(to, &self.id, l.n) {
                self.leftovers.remove(i);
            } else {
                self.leftovers[i].tell = Tell::No;
                i += 1;
            }
            h.save(self)?;
        }
        Ok(())
    }

    /// Where the message stands now. A refusal of its author or of the message settles it here.
    fn stands(&mut self, h: &mut dyn Hands) -> io::Result<Standing> {
        let to = self.current_target();
        let no = match h.standing(self, &to) {
            Ok(()) => return Ok(Standing::Fine),
            Err(no) => no,
        };
        if self.last_turn {
            return Ok(Standing::Fine);
        }
        if self.is_lost(&no) {
            self.lose_access(&no, h)?;
            return Ok(Standing::Fine);
        }
        match no {
            Verdict::Refused {
                of: Refusal::Target,
                ..
            } if to != h.lead().name => Ok(Standing::NotThisTarget),
            // Refused for the lead too, or whoever it goes to.
            Verdict::Refused { words, .. } => {
                if self.reply.text.is_none() {
                    self.refuse(words, h)?;
                } else {
                    self.last_turn(h)?;
                }
                Ok(Standing::Fine)
            }
            _ => Ok(Standing::Unsure),
        }
    }

    /// No copy is out, and it is too long since a person asked for it to send one.
    fn is_too_late(&self, now: u64) -> bool {
        let approved = self.approval.as_ref().map(|a| a.at);
        let asked = self.asked_at.max(approved);
        matches!(self.state(), Some(State::Saved | State::Withdrawn))
            && !self.last_turn
            && asked.is_some_and(|at| now.saturating_sub(at) >= SEND_WITHIN)
    }

    /// The next step of the handoff.
    fn follow(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        if self.state().is_none_or(State::is_final) {
            return Ok(());
        }
        if self.is_too_late(h.now()) {
            if !self.attention {
                self.attention = true;
                h.save(self)?;
            }
            return Ok(());
        }
        let stands = self.stands(h)?;
        let Some(a) = self.handoff.clone() else {
            return Ok(());
        };
        match a.state {
            State::Saved | State::Held => self.send_on(&a, stands, h),
            // Found so only by a caller that skipped `restart`.
            State::Sending => self.to(State::Unconfirmed, h),
            State::Queued | State::Unconfirmed if a.to.words => self.watch_words(&a, h),
            State::Queued | State::Unconfirmed => self.watch_queue(&a, stands, h),
            State::Refused => self.after_no(&a, h),
            State::Taken => self.watch_turn(&a, stands, h),
            State::FindingsIn => self.watch_lead(&a, stands, h),
            State::Withdrawn => self.go_again(&a, stands, h),
            State::Answered | State::Ended => Ok(()),
        }
    }

    fn to(&mut self, state: State, h: &mut dyn Hands) -> io::Result<()> {
        self.had |= state == State::Taken;
        if let Some(a) = self.handoff.as_mut() {
            a.go(state)?;
        }
        h.save(self)
    }

    /// Someone else should have it: its agent was replaced or left, or may not have it.
    fn elsewhere(&self, a: &Handoff, stands: Standing, h: &mut dyn Hands) -> Option<Target> {
        if a.next.is_some() {
            return a.next.clone();
        }
        let lead = h.lead();
        match h.seat(&a.to.name) {
            Seat::Replaced(new) => Some(new),
            Seat::Empty if a.to.name != lead.name => Some(lead),
            _ if stands == Standing::NotThisTarget && a.to.name != lead.name => Some(lead),
            _ => None,
        }
    }

    /// `saved` or `held`: nothing was sent.
    fn send_on(&mut self, a: &Handoff, stands: Standing, h: &mut dyn Hands) -> io::Result<()> {
        if self.last_turn {
            return self.end(Why::Unanswered, h);
        }
        if stands != Standing::Unsure {
            if let Some(next) = self.elsewhere(a, stands, h) {
                return self.withdrawn(next, h);
            }
        }
        let act = match (a.n, a.to.name == self.target.name) {
            (1, _) => Act::Handoff,
            (_, true) => Act::Retry,
            (_, false) => Act::Fallback,
        };
        match h.authorize(self, &a.to.name, act) {
            Verdict::Go { counted, .. } => self.passed(counted),
            Verdict::Paused => return Ok(()),
            Verdict::Held { why, words } => return self.hold(why, words, h),
            Verdict::Refused {
                of: Refusal::Target,
                words,
            } => {
                let lead = h.lead();
                if a.to.name != lead.name {
                    return self.withdrawn(lead, h);
                }
                return self.refuse(words, h);
            }
            Verdict::Refused { words, .. } => return self.refuse(words, h),
        }
        if a.state == State::Held {
            self.waiting = None;
            if self.reply.text.is_none() && !self.reply.closed {
                self.reply.text = Some(passing_line(&a.to.name));
            }
            // The reply is shown before it is sent.
            return self.to(State::Saved, h);
        }
        if !a.to.words && !h.put(self, &a.to.name, a.n) {
            return h.save(self);
        }
        self.to(State::Sending, h)?;
        let sent = h.send(self, &a.to, a.n);
        self.reached |= matches!(sent, Sent::Ticket(_) | Sent::Unknown);
        let state = match sent {
            Sent::Ticket(id) => {
                if let Some(a) = self.handoff.as_mut() {
                    a.ticket = Some(id);
                }
                State::Queued
            }
            Sent::NotDelivered => State::Saved,
            Sent::Refused => State::Refused,
            Sent::Unknown => State::Unconfirmed,
        };
        if let Some(a) = self.handoff.as_mut().filter(|_| state != State::Saved) {
            a.sent_at = Some(h.now());
        }
        self.to(state, h)
    }

    /// The attempt is withdrawn; the next one goes to `next`.
    fn withdrawn(&mut self, next: Target, h: &mut dyn Hands) -> io::Result<()> {
        self.waiting = None;
        if let Some(a) = self.handoff.as_mut() {
            a.next = Some(next);
        }
        self.to(State::Withdrawn, h)
    }

    fn go_again(&mut self, a: &Handoff, stands: Standing, h: &mut dyn Hands) -> io::Result<()> {
        if self.last_turn {
            return self.end(Why::Unanswered, h);
        }
        if stands == Standing::Unsure {
            return Ok(());
        }
        if a.n >= self.asked_again_at + MAX_ATTEMPTS && !self.attention {
            self.attention = true;
            return h.save(self);
        }
        if self.attention {
            return Ok(());
        }
        self.leftovers.push(Leftover {
            n: a.n,
            to: a.to.clone(),
            tell: Tell::No,
        });
        let next = a.next.clone().unwrap_or_else(|| h.lead());
        self.attempt(next, h.now());
        h.save(self)
    }

    /// A ticket is out that names a file: whether the agent moved it says who has it.
    fn watch_queue(&mut self, a: &Handoff, stands: Standing, h: &mut dyn Hands) -> io::Result<()> {
        let next = match stands {
            Standing::Unsure => None,
            _ => self.elsewhere(a, stands, h),
        };
        let place = if self.last_turn {
            h.withdraw(&a.to.name, &self.id, a.n, false)
        } else if let Some(next) = next {
            // Saved first, so a withdrawal the app stopped after goes on to the same agent.
            if a.next.as_ref() != Some(&next) {
                if let Some(a) = self.handoff.as_mut() {
                    a.next = Some(next);
                }
                h.save(self)?;
            }
            h.withdraw(&a.to.name, &self.id, a.n, false)
        } else {
            h.look(&a.to.name, &self.id, a.n)
        };
        // Its agent can take the file and delete it between two looks: then only its turn and
        // what it posted, read in that order, show that it had it.
        let mut turn = Turn::Unknown;
        let place = if place == Place::Nowhere {
            turn = h.turn(&a.to.name, &self.id, a.n);
            match h.outcome(self, &a.to.name, a.n) {
                Outcome::Nothing => Place::Nowhere,
                _ => Place::Taken,
            }
        } else {
            place
        };
        let asked = a.next.is_some() && self.asked_again_at == a.n;
        match place {
            Place::Taken => {
                self.attention = false;
                let ago = h.taken_ago(&a.to.name, &self.id, a.n).unwrap_or(0);
                if let Some(a) = self.handoff.as_mut() {
                    a.next = None;
                    let sent = a.sent_at.unwrap_or(0);
                    a.taken_at = Some(h.now().saturating_sub(ago).max(sent));
                }
                self.to(State::Taken, h)
            }
            Place::Withdrawn => self.to(State::Withdrawn, h),
            // It may be at work on it, so that turn finishes first.
            Place::Nowhere if turn == Turn::Running => {
                if self.attention {
                    self.attention = false;
                    h.save(self)?;
                }
                Ok(())
            }
            // Nobody can take it now, and a person asked for it again.
            Place::Nowhere if asked && !self.last_turn => self.to(State::Withdrawn, h),
            Place::Nowhere if self.last_turn => self.end(Why::Unanswered, h),
            Place::Nowhere if !self.attention => {
                // Someone deleted it: no agent can get the words, so a person has to say.
                self.attention = true;
                h.save(self)
            }
            _ => Ok(()),
        }
    }

    /// The words are in the ticket: only what the agent posts shows that it had them.
    fn watch_words(&mut self, a: &Handoff, h: &mut dyn Hands) -> io::Result<()> {
        let turn = h.turn(&a.to.name, &self.id, a.n);
        match h.outcome(self, &a.to.name, a.n) {
            Outcome::Answer => self.answered(h),
            Outcome::Findings => self.found(h),
            Outcome::Nothing if self.last_turn && turn == Turn::Over => {
                self.end(Why::Unanswered, h)
            }
            Outcome::Nothing => {
                // Only a note shows that it started, and so that it may have stopped.
                let Some((posted, _)) = h.latest_note(self).filter(|_| !self.last_turn) else {
                    return Ok(());
                };
                // A person who asked again had it reminded, and that takes a moment to start.
                let asked = self.asked_at.unwrap_or(0);
                let quiet = match turn {
                    Turn::Running => false,
                    Turn::Unknown => h.now() >= posted.max(asked).saturating_add(TAKEN_QUIET),
                    Turn::Over => h.now() >= asked.saturating_add(MOVE_AFTER),
                };
                if quiet != self.attention {
                    self.attention = quiet;
                    h.save(self)?;
                }
                Ok(())
            }
        }
    }

    fn watch_turn(&mut self, a: &Handoff, stands: Standing, h: &mut dyn Hands) -> io::Result<()> {
        // Read before what it posted: a turn seen over here can't post after that look.
        let turn = h.turn(&a.to.name, &self.id, a.n);
        match h.outcome(self, &a.to.name, a.n) {
            Outcome::Answer => return self.answered(h),
            Outcome::Findings => return self.found(h),
            Outcome::Nothing => {}
        }
        if turn != Turn::Over {
            // A note on its way to the answer shows it was on it then.
            let posted = h.latest_note(self).map(|(at, _)| at);
            let since = a.taken_at.max(posted).unwrap_or(0);
            let quiet = turn == Turn::Unknown && h.now() >= since.saturating_add(TAKEN_QUIET);
            if quiet && !self.last_turn && !self.attention {
                self.attention = true;
                return h.save(self);
            }
            if !quiet && self.attention {
                self.attention = false;
                return h.save(self);
            }
            return Ok(());
        }
        if self.last_turn {
            return self.end(Why::Unanswered, h);
        }
        if stands == Standing::Unsure {
            return Ok(());
        }
        // Yoke can tell now, so it goes on by itself.
        self.attention = false;
        let next = self.elsewhere(a, stands, h);
        let next = next.unwrap_or_else(|| a.to.clone());
        if a.next.as_ref() != Some(&next) {
            if let Some(a) = self.handoff.as_mut() {
                a.next = Some(next);
            }
            h.save(self)?;
        }
        match h.withdraw(&a.to.name, &self.id, a.n, true) {
            // Deleted by its agent, whose turn is over: no one can take it either.
            Place::Withdrawn | Place::Nowhere => self.to(State::Withdrawn, h),
            _ => Ok(()),
        }
    }

    /// Kitchen refused it, so nothing went out: the lead gets it, once.
    fn after_no(&mut self, a: &Handoff, h: &mut dyn Hands) -> io::Result<()> {
        if self.last_turn {
            return self.end(Why::Unanswered, h);
        }
        if self.attention {
            return Ok(());
        }
        let lead = h.lead();
        match a.next.clone() {
            Some(next) => self.withdrawn(next, h),
            None if a.to.name != lead.name => self.withdrawn(lead, h),
            None => {
                self.attention = true;
                h.save(self)
            }
        }
    }

    fn found(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        self.attention = false;
        self.to(State::FindingsIn, h)
    }

    /// The findings are in, and the lead owes the answer.
    fn watch_lead(&mut self, a: &Handoff, stands: Standing, h: &mut dyn Hands) -> io::Result<()> {
        let now = h.now();
        let turn = h.lead_turn(&self.id);
        if h.outcome(self, &a.to.name, a.n) == Outcome::Answer {
            return self.answered(h);
        }
        let Some(asked) = a.lead_asked else {
            if self.last_turn {
                return self.end(Why::Unanswered, h);
            }
            if stands == Standing::Unsure || self.attention {
                return Ok(());
            }
            let lead = h.lead();
            match h.authorize(self, &lead.name, Act::Answer) {
                Verdict::Go { .. } => {}
                Verdict::Paused => return Ok(()),
                Verdict::Held { why, words } => {
                    let waiting = Some(waits(&lead.name, why, words));
                    if self.waiting != waiting {
                        self.waiting = waiting;
                        h.save(self)?;
                    }
                    return Ok(());
                }
                Verdict::Refused { .. } => return self.last_turn(h),
            }
            self.waiting = None;
            self.lead_asked(Some(now));
            h.save(self)?;
            match h.ask_lead(self) {
                Sent::Ticket(ticket) => {
                    if let Some(a) = self.handoff.as_mut() {
                        a.lead_ticket = Some(ticket);
                    }
                    h.save(self)?;
                }
                Sent::Unknown => {}
                Sent::NotDelivered => {
                    self.lead_asked(None);
                    h.save(self)?;
                }
                Sent::Refused => {
                    self.lead_asked(None);
                    self.attention = true;
                    h.save(self)?;
                }
            }
            return Ok(());
        };
        if now < asked.saturating_add(LEAD_ANSWER) || turn != Turn::Over {
            return Ok(());
        }
        if self.last_turn {
            return self.end(Why::Unanswered, h);
        }
        if !self.attention {
            self.attention = true;
            h.save(self)?;
        }
        Ok(())
    }

    fn lead_asked(&mut self, at: Option<u64>) {
        if let Some(a) = self.handoff.as_mut() {
            a.lead_asked = at;
            a.lead_ticket = None;
        }
    }

    fn answered(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        if let Some(a) = self.handoff.as_mut() {
            a.go(State::Answered)?;
            self.leftovers.push(Leftover {
                n: a.n,
                to: a.to.clone(),
                tell: Tell::No,
            });
        }
        self.attention = false;
        h.save(self)
    }
}

fn passing_line(to: &str) -> String {
    let to = if to == LEAD { "the lead" } else { to };
    format!("I'm passing this to {to}, and the full answer will come here.")
}

fn waits(target: &str, why: Hold, words: Option<String>) -> Waiting {
    let line = words.unwrap_or_else(|| {
        match why {
            Hold::Unchecked => "This waits until Yoke can check who may ask here.",
            Hold::Admit => "This waits until the owner lets you in.",
            Hold::Approve | Hold::Cap => "This waits for the owner's Approve.",
        }
        .into()
    });
    Waiting {
        target: target.into(),
        why,
        line,
    }
}
