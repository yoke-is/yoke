//! Following up a handoff nobody has answered, from its saved record alone and with no model: what
//! Yoke does at 60 seconds, 5 minutes and 15 minutes, and the one line that says how it stands.
//! This is the only timer a message with a record has.
//!
//! Time counts from the start of the stage it is in, and not while everything is stopped. The line
//! leaves the time out: [`FollowUp::since`] goes beside it.

use std::io;

use serde::{Deserialize, Serialize};

use super::record::{Handoff, Record, State};
use super::steps::{Hands, LeadTicket, Seat};

/// When a handoff that waits is moved up, or to an agent that is free.
pub const MOVE_AFTER: u64 = 60_000;
/// When the line says what is ahead of it, or what its agent last wrote.
pub const EXPLAIN_AFTER: u64 = 5 * 60_000;
/// When it needs attention, or its agent is asked for an update.
pub const LATE_AFTER: u64 = 15 * 60_000;
/// The most of an agent's note the line quotes, in characters.
const NOTE_CHARS: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Stage {
    /// It waits for the host, who has it to approve: nobody is chased.
    Held,
    /// No agent has picked it up.
    Waiting,
    /// An agent has it.
    Working,
    /// The findings are in, and the lead owes the answer.
    Answering,
}

/// How long a handoff has waited in its stage, what Yoke did about that, and the line that says so.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FollowUp {
    pub stage: Stage,
    /// When the stage began, in epoch ms, later by as long as everything was stopped since.
    pub since: u64,
    /// `Record::asked_at` when it began: a person who asks again starts the wait over.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    asked_at: Option<u64>,
    /// The agent that the one with it passed it on to. The wait starts over with it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passed_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stopped_at: Option<u64>,
    /// The agent Yoke took it back from, to give it to one that was free. Done once a stage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moved_from: Option<String>,
    /// The findings are known to have gone ahead of the lead's other tickets.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub moved_up: bool,
    /// Saved before the lead is told, so one that may have gone isn't sent twice.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub told_lead: bool,
    /// When its agent was asked for an update. Saved before that goes, as above.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_asked: Option<u64>,
    /// That notice or question certainly went, so the line may say so.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reached: bool,
    /// Nobody has picked it up, or answered from the findings, for too long.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub late: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<String>,
}

/// How telling an agent something went.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Told {
    Yes,
    /// It may have gone, so it isn't sent again, and nobody is told that it went.
    Maybe,
    /// It certainly didn't, so it is tried again.
    No,
}

/// What keeps an agent from a message that waits for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ahead {
    /// It is at work, with this many other tickets waiting too.
    Busy(u64),
    Blocked,
    Paused,
    /// Nothing that Yoke can see.
    Nothing,
    /// Its swarm can't be read.
    Unknown,
}

impl Ahead {
    fn words(self, name: &str) -> String {
        match self {
            Ahead::Busy(0) => format!("{name} is busy with other work."),
            Ahead::Busy(1) => format!("{name} is busy, with 1 other ticket waiting."),
            Ahead::Busy(n) => format!("{name} is busy, with {n} other tickets waiting."),
            Ahead::Blocked => format!("{name} is blocked."),
            Ahead::Paused => format!("{name} is paused."),
            Ahead::Nothing => format!("Nothing Yoke can see is ahead of it at {name}."),
            Ahead::Unknown => format!("Yoke can't see what {name} is doing."),
        }
    }
}

impl Record {
    /// It needs a person, or has waited too long.
    pub fn needs_attention(&self) -> bool {
        self.attention || self.follow.as_ref().is_some_and(|f| f.late)
    }

    /// What the handoff's age asks for now. Called after `tick`, which finds how it stands.
    pub fn follow_up(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        let Some(waited) = self.keep_time(h)? else {
            return Ok(());
        };
        if waited >= MOVE_AFTER {
            self.move_on(h)?;
        }
        // The move can have found that its agent has it after all.
        let Some(waited) = self.keep_time(h)? else {
            return Ok(());
        };
        if waited >= LATE_AFTER {
            self.speak_up(h)?;
        }
        let line = self.describe(waited, h);
        self.say(line, waited, h)
    }

    /// The Mac its agent runs on doesn't answer, so nothing is asked of it.
    pub fn out_of_reach(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        let Some(waited) = self.keep_time(h)? else {
            return Ok(());
        };
        let holder = self.holder(h);
        let line = (waited >= MOVE_AFTER).then(|| {
            let name = h.name(&holder);
            format!("Yoke can't reach the Mac {name} runs on. It keeps trying.")
        });
        self.say(line, waited, h)?;
        // Nobody can tell whether an agent that had it is still on it.
        if waited >= LATE_AFTER && !self.needs_attention() {
            if let Some(f) = self.follow.as_mut() {
                f.late = true;
            }
            h.save(self)?;
        }
        Ok(())
    }

    /// Who owes the next step.
    fn holder(&self, h: &mut dyn Hands) -> String {
        if let Some(to) = self.follow.as_ref().and_then(|f| f.passed_to.clone()) {
            return to;
        }
        match &self.handoff {
            Some(a) if a.state != State::FindingsIn => h.has_it(&a.to.name),
            _ => h.lead().name,
        }
    }

    /// How long it has been in its stage; none when there is nothing to follow up now.
    fn keep_time(&mut self, h: &mut dyn Hands) -> io::Result<Option<u64>> {
        let now = h.now();
        // A ticket that holds the words has no file to show who took it, but a note does.
        let noted = (self.handoff.as_ref())
            .filter(|a| a.to.words && is_out(a))
            .and_then(|_| h.latest_note(self))
            .map(|(at, _)| at);
        let before = self.follow.clone();
        // One passed on is in hand, whatever the ticket shows.
        let passed_to = (self.handoff.as_ref())
            .filter(|a| a.state == State::Taken || a.to.words && is_out(a))
            .and_then(|_| {
                h.passed_to().unwrap_or_else(|e| {
                    eprintln!("yoke: who has message {} can't be read: {e}", self.id);
                    before.as_ref().and_then(|f| f.passed_to.clone())
                })
            });
        let stage = self.handoff.as_ref().and_then(|a| match a.state {
            _ if self.last_turn => None,
            State::Answered | State::Ended => None,
            State::Held => Some(Stage::Held),
            State::Taken => Some(Stage::Working),
            State::FindingsIn => Some(Stage::Answering),
            _ if noted.is_some() || passed_to.is_some() => Some(Stage::Working),
            _ => Some(Stage::Waiting),
        });
        let Some(stage) = stage else {
            if self.follow.take().is_some() {
                h.save(self)?;
            }
            return Ok(None);
        };
        // It changed hands just now, there or back.
        let moved = passed_to != before.as_ref().and_then(|f| f.passed_to.clone());
        let same = |f: &&mut FollowUp| {
            f.stage == stage && f.asked_at == self.asked_at && f.passed_to == passed_to
        };
        if self.follow.as_mut().filter(same).is_none() {
            let a = self.handoff.as_ref();
            let began = match stage {
                Stage::Waiting if before.as_ref().is_none_or(|f| f.stage != Stage::Held) => {
                    a.and_then(|a| a.at)
                }
                Stage::Working if !moved => a.and_then(|a| a.taken_at).or(noted),
                _ => None,
            };
            self.follow = Some(FollowUp {
                stage,
                since: began.unwrap_or(now).max(self.asked_at.unwrap_or(0)),
                asked_at: self.asked_at,
                passed_to,
                stopped_at: None,
                moved_from: None,
                moved_up: false,
                told_lead: false,
                update_asked: None,
                reached: false,
                late: false,
                line: None,
            });
        }
        let stopped = h.is_stopped();
        let mut waited = 0;
        if let Some(f) = self.follow.as_mut() {
            match (stopped, f.stopped_at) {
                (true, None) => f.stopped_at = Some(now),
                (false, Some(at)) => {
                    f.since += now.saturating_sub(at.max(f.since));
                    f.stopped_at = None;
                }
                _ => {}
            }
            waited = now.saturating_sub(f.since);
        }
        if self.follow != before {
            h.save(self)?;
        }
        Ok((!stopped && stage != Stage::Held).then_some(waited))
    }

    /// 60 seconds: findings go ahead of the lead's other tickets, and a question its researcher
    /// hasn't taken goes to one that is free. The lead's own handoffs are [`Record::steer`]'s.
    fn move_on(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        let (Some(a), Some(f)) = (self.handoff.clone(), self.follow.clone()) else {
            return Ok(());
        };
        if f.stage == Stage::Answering {
            if !f.moved_up && h.lead_ticket(self) == LeadTicket::Queued && h.move_up(self) {
                if let Some(f) = self.follow.as_mut() {
                    f.moved_up = true;
                }
                h.save(self)?;
            }
            return Ok(());
        }
        // A person's choice of agent stands, and an invited person's words go to no one else.
        let question = a.to.researcher && !self.settled && self.scope.guest().is_none();
        if !question
            || !is_out(&a)
            || a.to.words
            || f.moved_from.is_some()
            || a.next.is_some()
            || self.attention
            || !been_out(&a, h.now())
        {
            return Ok(());
        }
        // The first that is free and may have it: its channel may not hold them all.
        let mut not = vec![a.to.name.clone()];
        let free = loop {
            let Some(free) = h.free_researcher(&not) else {
                return Ok(());
            };
            if h.standing(self, &free.name).is_ok() {
                break free;
            }
            not.push(free.name);
        };
        if let Some(f) = self.follow.as_mut() {
            f.moved_from = Some(a.to.name);
        }
        if let Some(a) = self.handoff.as_mut() {
            a.next = Some(free);
        }
        h.save(self)?;
        // It goes only once the first copy is seen to be withdrawn.
        self.tick(h)
    }

    /// 15 minutes: the lead hears of one another agent hasn't taken, and an agent that has it is
    /// asked how it stands. Each once.
    fn speak_up(&mut self, h: &mut dyn Hands) -> io::Result<()> {
        let (Some(a), Some(f)) = (self.handoff.clone(), self.follow.clone()) else {
            return Ok(());
        };
        // One whose words are in its ticket may have been picked up without a sign of it.
        let untaken = is_out(&a) && !a.to.words;
        if f.stage == Stage::Waiting && untaken && !f.told_lead && a.to.name != h.lead().name {
            // One that has just moved gets its minute first.
            if !been_out(&a, h.now()) {
                return Ok(());
            }
            self.note(|f| f.told_lead = true);
            h.save(self)?;
            let told = h.tell_lead(self);
            self.note(|f| {
                f.told_lead = told != Told::No;
                f.reached = told == Told::Yes;
            });
            h.save(self)?;
        }
        if f.stage == Stage::Working && f.update_asked.is_none() {
            let now = h.now();
            self.note(|f| f.update_asked = Some(now));
            h.save(self)?;
            let told = h.ask_update(self);
            self.note(|f| {
                f.update_asked = f.update_asked.filter(|_| told != Told::No);
                f.reached = told == Told::Yes;
            });
            h.save(self)?;
        }
        Ok(())
    }

    fn note(&mut self, what: impl FnOnce(&mut FollowUp)) {
        if let Some(f) = self.follow.as_mut() {
            what(f);
        }
    }

    fn say(&mut self, line: Option<String>, waited: u64, h: &mut dyn Hands) -> io::Result<()> {
        let before = self.follow.clone();
        self.note(|f| {
            f.late = f.stage != Stage::Working && waited >= LATE_AFTER;
            f.line = line;
        });
        if self.follow != before {
            h.save(self)?;
        }
        Ok(())
    }

    /// The line for how it stands. None while it has only just gone.
    fn describe(&self, waited: u64, h: &mut dyn Hands) -> Option<String> {
        let (a, f) = (self.handoff.as_ref()?, self.follow.as_ref()?);
        let agent = h.has_it(&a.to.name);
        let name = h.name(&agent);
        match f.stage {
            Stage::Held => None,
            Stage::Waiting => self.waiting_line(a, f, &agent, waited, h),
            Stage::Working => Some(self.working_line(a, f, &name, waited, h)),
            Stage::Answering => Some(self.answering_line(a, f, waited, h)),
        }
    }

    fn waiting_line(
        &self,
        a: &Handoff,
        f: &FollowUp,
        agent: &str,
        waited: u64,
        h: &mut dyn Hands,
    ) -> Option<String> {
        let name = &h.name(agent);
        let out = is_out(a);
        if self.attention {
            return Some(match out {
                true => format!("Yoke can't tell whether {name} has this. Ask again or cancel it."),
                false => "Nobody has this now. Ask again or cancel it.".into(),
            });
        }
        if waited < MOVE_AFTER {
            return None;
        }
        if !out {
            return Some(format!(
                "Yoke hasn't been able to send this to {name} yet. It keeps trying."
            ));
        }
        let mut line = match a.state {
            State::Unconfirmed => format!("Yoke can't confirm that {name} got this."),
            _ if a.to.words => format!("Yoke can't tell whether {name} has started on this."),
            _ => format!("{name} hasn't picked this up yet."),
        };
        if waited >= EXPLAIN_AFTER {
            add(&mut line, &h.ahead(agent).words(name));
        }
        if let Some(from) = f.moved_from.as_ref().filter(|from| **from != a.to.name) {
            let from = h.name(from);
            add(
                &mut line,
                &format!("Yoke moved it from {from}, which hadn't started it."),
            );
        }
        if a.steer_sent {
            add(&mut line, &format!("Yoke asked {name} to take it now."));
        }
        if f.told_lead && f.reached {
            let lead = h.lead().name;
            let lead = h.name(&lead);
            add(&mut line, &format!("Yoke told {lead}."));
        }
        Some(line)
    }

    fn working_line(
        &self,
        a: &Handoff,
        f: &FollowUp,
        name: &str,
        waited: u64,
        h: &mut dyn Hands,
    ) -> String {
        // Words in a ticket are never sent on, so with its agent gone there is no one to ask.
        if self.attention && a.to.words && h.seat(&a.to.name) == Seat::Empty {
            return format!("{name} left before it answered. Cancel this and send it again.");
        }
        if self.attention {
            return format!(
                "Yoke can't tell whether {name} is still on this. Ask again or cancel it."
            );
        }
        let mut line = match &f.passed_to {
            Some(to) => format!("{name} passed this to {}.", h.name(to)),
            None => format!("{name} has this."),
        };
        if waited < EXPLAIN_AFTER {
            return line;
        }
        let latest = h.latest_note(self);
        if let Some((_, note)) = &latest {
            add(&mut line, &format!("Latest note: “{}”", shorten(note)));
        }
        let answered = |asked: u64| latest.as_ref().is_some_and(|(at, _)| *at > asked);
        if f.reached && f.update_asked.is_some_and(|asked| !answered(asked)) {
            add(&mut line, "Yoke asked for an update.");
        }
        line
    }

    fn answering_line(&self, a: &Handoff, f: &FollowUp, waited: u64, h: &mut dyn Hands) -> String {
        let lead = h.lead().name;
        let name = h.name(&lead);
        if self.attention {
            return format!("Findings are in, but {name} hasn't answered. Ask again or cancel it.");
        }
        if a.lead_asked.is_none() {
            return format!("Findings are in. Yoke hasn't been able to ask {name} for the answer.");
        }
        match h.lead_ticket(self) {
            LeadTicket::Running => return format!("{name} is finishing the answer."),
            LeadTicket::Taken => {
                return format!("Findings are in. {name} has them and hasn't answered yet.")
            }
            LeadTicket::Unknown => {
                return format!("Findings are in. Yoke can't tell whether {name} has them.")
            }
            LeadTicket::Queued => {}
        }
        let mut line = format!("Findings are in, waiting for {name}.");
        if waited >= EXPLAIN_AFTER {
            add(&mut line, &h.ahead(&lead).words(&name));
        }
        if f.moved_up {
            add(&mut line, "Yoke put them ahead of its other tickets.");
        }
        line
    }
}

/// A ticket is out, or may be, and nothing shows that its agent has it.
fn is_out(a: &Handoff) -> bool {
    matches!(a.state, State::Queued | State::Unconfirmed)
}

/// Its agent has had a minute to take it.
fn been_out(a: &Handoff, now: u64) -> bool {
    let sent = a.sent_at.or(a.at).unwrap_or(now);
    now.saturating_sub(sent) >= MOVE_AFTER
}

fn add(line: &mut String, more: &str) {
    line.push(' ');
    line.push_str(more);
}

/// `note` on one line, cut to [`NOTE_CHARS`].
fn shorten(note: &str) -> String {
    let note = note.split_whitespace().collect::<Vec<_>>().join(" ");
    if note.chars().count() <= NOTE_CHARS {
        return note;
    }
    let cut: String = note.chars().take(NOTE_CHARS).collect();
    format!("{}…", cut.trim_end())
}
