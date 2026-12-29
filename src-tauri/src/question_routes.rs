//! Whom an agent's question in a shared project's chat waits on: one person, instead of everyone
//! who reads it.
//!
//! Each move is a `route` line in the thread that carries the whole state, so the newest one for a
//! question is where it stands and the thread is the only record. The Owner's app writes them all.
//! A question goes to its task's Accountable person, or to whoever wrote the message it answers,
//! and to the Owner when neither can be asked there. It comes back to the Owner when that person
//! can no longer answer, when their answer didn't reach the agent, and, beside that person, after
//! [`RETURN_AFTER`] without an answer. The Owner can take it at any time.
//!
//! An agent names the question's task with `<!-- yoke:about task-ab12 -->` on a line of its own.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::beads::Bead;
use crate::bridge::Result;
use crate::channels;
use crate::chat::{Delivered, Event};
use crate::question_count::{self, Found, Look, Rule};
use crate::room::RoomRole;

/// How long a question waits on someone before the Owner can answer it too.
pub const RETURN_AFTER: u64 = 4 * 3_600_000;

/// The Owner's id in a route.
pub const OWNER: &str = "host";

/// Who `ended` names when the agent closed its own question.
const AGENT: &str = "agent";

pub mod why {
    pub const ACCOUNTABLE: &str = "accountable";
    pub const ASKED: &str = "asked";
    pub const NEEDS_YOU: &str = "needs_you";
    pub const OWNER: &str = "owner";
    pub const NO_ACCESS: &str = "no_access";
    pub const LEFT: &str = "left";
    pub const TIMEOUT: &str = "timeout";
    pub const TAKEN: &str = "taken";
    pub const DENIED: &str = "denied";
    pub const WITHDRAWN: &str = "withdrawn";
    pub const NOT_SENT: &str = "not_sent";
}

/// A question: the message an agent's reply answers and that reply's file, or a post alone.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Question {
    pub id: String,
    #[serde(default)]
    pub file: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Person {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Why {
    /// One of [`why`]. A later version may add more.
    pub rule: String,
    /// The task or epic it comes from.
    #[serde(default, rename = "ref", skip_serializing_if = "Option::is_none")]
    pub on: Option<String>,
}

/// An answer waiting for the Owner's approval, and since when.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Approval {
    pub by: String,
    pub since: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ended {
    pub by: String,
    /// `answered`, or `resolved` when the agent closed it.
    pub how: String,
}

/// Where a question stands, as of `rev`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Route {
    #[serde(flatten)]
    pub question: Question,
    pub at: u64,
    pub rev: u32,
    pub waiting_on: Vec<Person>,
    pub why: Why,
    /// When it began to wait on them.
    pub since: u64,
    /// When the Owner can answer it too; none while that clock isn't running.
    #[serde(default)]
    pub returns_at: Option<u64>,
    #[serde(default)]
    pub approval: Option<Approval>,
    #[serde(default)]
    pub ended: Option<Ended>,
}

impl Route {
    pub fn open(&self) -> bool {
        self.ended.is_none()
    }

    pub fn waits_on(&self, id: &str) -> bool {
        self.waiting_on.iter().any(|p| p.id == id)
    }

    /// The next state, with no clock running and no answer waiting.
    fn next(&self, now: u64) -> Route {
        Route {
            at: now,
            rev: self.rev + 1,
            returns_at: None,
            approval: None,
            ..self.clone()
        }
    }

    fn to_owner(&self, owner: &str, rule: &str, now: u64) -> Route {
        Route {
            waiting_on: vec![owner_as(owner)],
            why: because(rule),
            since: now,
            ..self.next(now)
        }
    }

    fn end(&self, by: &str, how: &str, now: u64) -> Route {
        Route {
            waiting_on: Vec::new(),
            ended: Some(Ended {
                by: by.into(),
                how: how.into(),
            }),
            ..self.next(now)
        }
    }
}

fn owner_as(name: &str) -> Person {
    Person {
        id: OWNER.into(),
        name: name.into(),
    }
}

fn because(rule: &str) -> Why {
    Why {
        rule: rule.into(),
        on: None,
    }
}

/// The newest state of every question that has one.
pub fn latest(events: &[Event]) -> BTreeMap<&Question, &Route> {
    let mut out: BTreeMap<&Question, &Route> = BTreeMap::new();
    for e in events {
        if let Event::Route(r) = e {
            let kept = out.entry(&r.question).or_insert(r);
            if r.rev >= kept.rev {
                *kept = r;
            }
        }
    }
    out
}

fn open_one(events: &[Event], q: &Question) -> Option<Route> {
    let r = *latest(events).get(q)?;
    r.open().then(|| r.clone())
}

/// The question event `e` would be, when it is one of the kinds that go to one person: an agent's
/// final reply or the lead's post.
fn question_of(e: &Event) -> Option<Question> {
    match e {
        Event::Reply {
            id,
            file,
            is_final: true,
            ..
        } => Some(Question {
            id: id.clone(),
            file: Some(file.clone()),
        }),
        Event::Posted {
            id,
            by_concierge: true,
            ..
        } => Some(Question {
            id: id.clone(),
            file: None,
        }),
        _ => None,
    }
}

/// The task or epic the agent says its question is about, as it wrote it.
fn about(text: &str) -> Option<&str> {
    text.lines().find_map(|line| {
        let line = line.trim();
        let id = line.strip_prefix("<!-- yoke:about ")?.strip_suffix("-->")?;
        crate::presence::has_marker(text, line).then(|| id.trim())
    })
}

/// Whether a question in `events` names its task, so the tasks are worth reading.
pub fn names_a_task(events: &[Event]) -> bool {
    events.iter().any(|e| match e {
        Event::Reply { text, .. } | Event::Posted { text, .. } => {
            text.contains(crate::presence::NEEDS_ANSWER_MARKER) && about(text).is_some()
        }
        _ => false,
    })
}

/// An answer given to a question, and the id its sender's Yoke sent it under.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Answer {
    pub question: Question,
    /// The member who gave it, or [`OWNER`].
    pub by: String,
    pub message: String,
}

/// What became of an [`Answer`].
#[derive(Debug, Clone, PartialEq)]
pub enum Became {
    /// Waiting for the Owner's approval since then.
    Held(u64),
    /// Sent to the agent as this message of the thread.
    Sent(String),
    /// It won't reach the agent: one of [`why`].
    Gone(&'static str),
    /// Dropped with no word on it, as when its sender is removed.
    Lost,
}

/// The project's tasks, for a question that names one.
#[derive(Clone, Copy)]
pub enum Tasks<'a> {
    /// Not read this time: a question that names one waits for the next look.
    NotRead,
    /// They couldn't be read: such a question goes to the Owner.
    Unreadable,
    Read(&'a [Bead]),
}

pub struct Now<'a> {
    /// `beads` is empty unless `tasks` were read.
    pub look: &'a Look<'a>,
    pub tasks: Tasks<'a>,
    /// Questions before this place in the thread keep waiting on everyone who reads them.
    pub from: usize,
    /// Events before this place were looked at already.
    pub seen: usize,
    pub answers: &'a [(Answer, Became)],
    pub at: u64,
    /// Everything is stopped: nothing moves, except away from someone who lost access.
    pub stopped: bool,
}

/// What a look found: the lines to add to the thread, and how far it got, for the next `seen`.
#[derive(Debug, Default, PartialEq)]
pub struct Moves {
    pub lines: Vec<Route>,
    pub seen: usize,
}

/// Each question's next move, at most one each: a later look finds what follows.
pub fn moves(n: &Now) -> Moves {
    let events = n.look.events;
    let seen = n.seen.min(events.len());
    let latest = latest(events);
    let mut out = Moves {
        lines: Vec::new(),
        seen: events.len(),
    };
    // Reading every message for questions is worth it only when something new may be one.
    let asked = (events[seen..].iter())
        .any(question_count::may_ask)
        .then(|| question_count::questions(events));
    // With no one else let in, there is no one to tell apart.
    let alone = !n.look.members.iter().any(|m| m.admitted);
    if n.stopped {
        out.seen = seen;
    } else if !alone {
        let private = crate::chat::private_ids(events);
        for q in asked.iter().flatten().filter(|q| q.at >= n.from) {
            let e = &events[q.at];
            let Some(question) = question_of(e).filter(|x| !latest.contains_key(x)) else {
                continue;
            };
            if crate::chat::host_only(e, &private) || q.over(events) {
                continue;
            }
            match first(n, question, q.at, q.text) {
                Some(r) => out.lines.push(r),
                None => out.seen = out.seen.min(q.at),
            }
        }
    }
    for (q, r) in latest.iter().filter(|(_, r)| r.open()) {
        let unasked = asked.as_ref().is_some_and(|all| {
            !(all.iter()).any(|x| question_of(&events[x.at]).as_ref() == Some(*q))
        });
        out.lines.extend(next(n, r, unasked && !n.stopped));
    }
    out
}

/// Whom a new question, at line `at` of the thread, goes to; none while its task isn't read yet.
fn first(n: &Now, question: Question, at: usize, text: &str) -> Option<Route> {
    let look = n.look;
    let found = match (about(text), n.tasks) {
        (Some(_), Tasks::NotRead) => return None,
        (Some(_), Tasks::Unreadable) => Found::owner(),
        (Some(name), Tasks::Read(beads)) => {
            let by_id: HashMap<&str, &Bead> = beads.iter().map(|b| (b.id.as_str(), b)).collect();
            match crate::accountable::first_named(name, beads) {
                Some(bead) => look.for_task(at, bead, &by_id),
                None => Found::owner(),
            }
        }
        (None, _) => look.for_reply(at),
    };
    let on = found.on.map(shown_id);
    let member = found
        .to
        .and_then(|id| look.members.iter().find(|m| m.id == id));
    let rule = match found.rule {
        _ if found.barred => why::NO_ACCESS,
        Rule::NeedsOwner => why::NEEDS_YOU,
        Rule::Picked | Rule::Default => why::ACCOUNTABLE,
        Rule::Asked => why::ASKED,
        Rule::Else => why::OWNER,
    };
    Some(Route {
        question,
        at: n.at,
        rev: 1,
        waiting_on: vec![match member {
            Some(m) => Person {
                id: m.id.clone(),
                name: m.name.clone(),
            },
            None => owner_as(look.host),
        }],
        why: Why {
            rule: rule.into(),
            on,
        },
        since: n.at,
        returns_at: member.map(|_| n.at + RETURN_AFTER),
        approval: None,
        ended: None,
    })
}

/// A task or epic's id as people write it.
fn shown_id(b: &Bead) -> String {
    let kind = if b.issue_type == "epic" {
        "epic"
    } else {
        "task"
    };
    let tail = b.id.rsplit_once('-').map_or(b.id.as_str(), |(_, t)| t);
    format!("{kind}-{tail}")
}

fn next(n: &Now, r: &Route, unasked: bool) -> Option<Route> {
    let (look, now) = (n.look, n.at);
    let owner = look.host;
    let place = look
        .events
        .iter()
        .position(|e| question_of(e).as_ref() == Some(&r.question));
    let answers = || {
        (n.answers.iter())
            .filter(|(a, _)| a.question == r.question && (a.by == OWNER || r.waits_on(&a.by)))
    };
    if !n.stopped {
        if unasked || place.is_some_and(|at| question_count::settled(look.events, at)) {
            return Some(r.end(AGENT, "resolved", now));
        }
        for (a, became) in answers() {
            if matches!(became, Became::Sent(m) if reached(look.events, m) == Some(true)) {
                return Some(r.end(&a.by, "answered", now));
            }
        }
    }
    // Someone who can't answer it any more loses it whatever else is true, a Stop included.
    for p in r.waiting_on.iter().filter(|p| p.id != OWNER) {
        let member = (look.members.iter())
            .find(|m| m.id == p.id && m.admitted && m.role != RoomRole::Viewer);
        if member.is_none() {
            return Some(r.to_owner(owner, why::LEFT, now));
        }
        if place.is_some_and(|at| !look.can_read(at, &p.id)) {
            return Some(r.to_owner(owner, why::NO_ACCESS, now));
        }
    }
    if n.stopped {
        return None;
    }
    let mut coming = false;
    for (a, became) in answers().filter(|(a, _)| a.by != OWNER) {
        match became {
            Became::Gone(rule) => return Some(r.to_owner(owner, rule, now)),
            Became::Sent(m) if reached(look.events, m) == Some(false) => {
                return Some(r.to_owner(owner, why::NOT_SENT, now))
            }
            Became::Held(since) if r.approval.is_none() => {
                return Some(Route {
                    approval: Some(Approval {
                        by: a.by.clone(),
                        since: *since,
                    }),
                    ..r.next(now)
                })
            }
            Became::Held(_) | Became::Sent(_) => coming = true,
            Became::Lost => {}
        }
    }
    if r.approval.is_some() && !coming {
        return Some(r.to_owner(owner, why::WITHDRAWN, now));
    }
    if r.returns_at.is_some_and(|at| at <= now) && !coming {
        let mut waiting_on = r.waiting_on.clone();
        waiting_on.push(owner_as(owner));
        return Some(Route {
            waiting_on,
            why: because(why::TIMEOUT),
            ..r.next(now)
        });
    }
    None
}

/// Whether message `id` reached its agent; none while that isn't known.
fn reached(events: &[Event], id: &str) -> Option<bool> {
    let state = events.iter().rev().find_map(|e| match e {
        Event::Delivery { id: i, state, .. } if i == id => Some(*state),
        _ => None,
    });
    match state {
        Some(Delivered::Queued) => Some(true),
        Some(Delivered::Unconfirmed | Delivered::Refused) => Some(false),
        Some(Delivered::Saved | Delivered::Sending) => None,
        None => crate::chat::ticket_of(events, id).map(|_| true),
    }
}

/// Whether `a` can still settle or move its question, so it is worth keeping. One given before
/// the Owner took the question counts again if the Owner hands it back.
pub fn still_counts(events: &[Event], a: &Answer) -> bool {
    open_one(events, &a.question)
        .is_some_and(|r| a.by == OWNER || r.waits_on(&a.by) || r.why.rule == why::TAKEN)
}

/// The Owner takes question `q` over from whoever it waits on.
pub fn take(events: &[Event], q: &Question, owner: &str, now: u64) -> Option<Route> {
    let r = open_one(events, q)?;
    (r.waiting_on.iter().any(|p| p.id != OWNER)).then(|| r.to_owner(owner, why::TAKEN, now))
}

/// Undo of [`take`], while nothing has happened to the question since: it waits as it did, with
/// what was left of its clock.
pub fn give_back(events: &[Event], q: &Question, now: u64) -> Option<Route> {
    let taken = open_one(events, q).filter(|r| r.why.rule == why::TAKEN)?;
    let before = events.iter().rev().find_map(|e| match e {
        Event::Route(r) if r.question == *q && r.rev + 1 == taken.rev => Some(r),
        _ => None,
    })?;
    let left = match before.returns_at {
        Some(at) => Some(at.saturating_sub(taken.at)),
        // An answer was waiting for approval, which stopped the clock.
        None => (!before.waits_on(OWNER)).then_some(RETURN_AFTER),
    };
    Some(Route {
        at: now,
        rev: taken.rev + 1,
        returns_at: left.map(|ms| now + ms),
        approval: None,
        ..before.clone()
    })
}

/// The clocks that ran while everything was stopped from `stopped_at` until `now`, put back to
/// what they had left.
pub fn resumed(events: &[Event], stopped_at: u64, now: u64) -> Vec<Route> {
    (latest(events).into_values())
        .filter(|r| r.open())
        .filter_map(|r| {
            let left = r.returns_at?.saturating_sub(stopped_at.max(r.at));
            Some(Route {
                returns_at: Some(now + left),
                ..r.next(now)
            })
        })
        .collect()
}

/// Every question that waits on someone else, back with the Owner: the project is no longer shared.
pub fn unshared(events: &[Event], owner: &str, now: u64) -> Vec<Route> {
    (latest(events).into_values())
        .filter(|r| r.open() && r.waiting_on.iter().any(|p| p.id != OWNER))
        .map(|r| r.to_owner(owner, why::LEFT, now))
        .collect()
}

/// The Owner's message `message` answers `q`, in a project that isn't shared now.
pub fn answered_alone(events: &[Event], q: &Question, message: &str, now: u64) -> Option<Route> {
    let r = open_one(events, q)?;
    (reached(events, message) == Some(true)).then(|| r.end(OWNER, "answered", now))
}

/// The time its channel was private that a question was asked in.
pub struct AskedIn {
    pub channel: String,
    /// Which time, counted from 0.
    pub nth: usize,
    /// Who could read it then, besides the Owner.
    pub people: Vec<String>,
}

impl AskedIn {
    /// Record `message` (a new id when none) as written then too, before it is sent: the id to
    /// send it under.
    pub fn place(&self, dir: &Path, project: &str, message: Option<String>) -> Result<String> {
        let message = message.unwrap_or_else(crate::store::new_id);
        channels::place_private(dir, project, &message, &self.channel, Some(self.nth))?;
        Ok(message)
    }
}

/// Where a message that answers `answers`, or whose `context` names a routed question, open or
/// not, belongs: it can repeat the question's words, so it stays with whoever could read them
/// though the channel has been opened since. None when that is everyone.
pub fn asked_in_private(
    dir: &Path,
    project: &str,
    events: &[Event],
    answers: Option<&Question>,
    context: Option<&str>,
) -> Result<Option<AskedIn>> {
    let quoted = || Some(named(events, context?)?.first()?.question.clone());
    let Some(q) = answers.cloned().or_else(quoted) else {
        return Ok(None);
    };
    let Some(at) = (events.iter()).position(|e| question_of(e).as_ref() == Some(&q)) else {
        return Ok(None);
    };
    let view = channels::view(dir, project)?;
    let written = channels::written(dir, project)?.through(&view, events);
    Ok(
        channels::private_at(&view, &written, at, &events[at]).map(|s| AskedIn {
            channel: s.channel.id.clone(),
            nth: s.nth,
            people: s.people.to_vec(),
        }),
    )
}

/// The channel a message is filed in, where a second copy of it is looked for: its question's
/// when that was asked in private, else the `channel` it was sent in.
pub fn filed_in<'a>(asked: Option<&'a AskedIn>, channel: Option<&'a str>) -> Option<&'a str> {
    asked.map(|asked| asked.channel.as_str()).or(channel)
}

/// The open question a message's context names.
fn answered(events: &[Event], context: &str) -> Option<Route> {
    let mut named = named(events, context)?.into_iter().rev();
    named.find(|r| r.open()).cloned()
}

/// Where each question a message's quote names, or whose Inbox card it was typed in, stands, as
/// the window writes them.
fn named<'a>(events: &'a [Event], context: &str) -> Option<Vec<&'a Route>> {
    let start = context.find('{')?;
    let end = context.rfind('}')?;
    let v: serde_json::Value = serde_json::from_str(context.get(start..=end)?).ok()?;
    if let Some(card) = v["card"].as_str() {
        let id = card.strip_prefix("ask:")?.split_once(':')?.1;
        let of = latest(events).into_values();
        return Some(of.filter(|r| r.question.id == id).collect());
    }
    let mut source = v["source"].as_str()?.splitn(3, '|');
    let q = match (source.next()?, source.next()?, source.next()) {
        ("reply", id, Some(file)) => Some(Question {
            id: id.into(),
            file: Some(file.into()),
        }),
        ("posted", id, None) => Some(Question {
            id: id.into(),
            file: None,
        }),
        _ => None,
    };
    Some(vec![*latest(events).get(&q?)?])
}

/// For an invited person's message that answers a question waiting on them: why it was theirs to
/// answer, for the agent that asked. The answer settles that choice and nothing more.
pub fn answer_line(events: &[Event], by: &str, context: Option<&str>) -> Option<String> {
    let r = answered(events, context?).filter(|r| r.waits_on(by))?;
    let as_what = match (r.why.rule.as_str(), &r.why.on) {
        (why::ACCOUNTABLE, Some(on)) => format!("as the person Accountable for {on}"),
        _ => "as the person it was waiting on".into(),
    };
    Some(format!(
        "This message answers a question of yours, {as_what}. It settles that choice alone: it approves no merge, spending or access."
    ))
}

/// What the audit log says of a move.
pub fn said(r: &Route) -> String {
    let names = |to: &[Person]| {
        let names: Vec<_> = to.iter().map(|p| p.name.as_str()).collect();
        names.join(" and ")
    };
    let to = names(&r.waiting_on);
    if let Some(e) = &r.ended {
        return match e.how.as_str() {
            "resolved" => "The agent settled its question".into(),
            _ => "A question was answered".into(),
        };
    }
    if r.approval.is_some() {
        return format!("An answer to a question waits for approval, asked of {to}");
    }
    let on = r.why.on.as_deref();
    match (r.why.rule.as_str(), on) {
        (why::ACCOUNTABLE, Some(on)) => format!("Asked {to}: Accountable for {on}"),
        (why::ASKED, _) => format!("Asked {to}: it answers their message"),
        (why::NEEDS_YOU, Some(on)) => format!("Asked {to}: {on} needs the Owner"),
        (why::TIMEOUT, _) => format!("Asked {to}: no answer in 4 hours"),
        (why::TAKEN, _) => format!("{to} took a question over"),
        (why::LEFT, _) => format!("Back to {to}: the person asked can't answer here any more"),
        (why::NO_ACCESS, _) => format!("Asked {to}: the person it would go to can't answer it"),
        (why::DENIED, _) => format!("Back to {to}: the answer was denied"),
        (why::WITHDRAWN, _) => format!("Back to {to}: the answer was withdrawn"),
        (why::NOT_SENT, _) => format!("Back to {to}: the answer didn't reach the agent"),
        _ => format!("Asked {to}"),
    }
}

/// Whether `e` is a question that first went to someone other than the Owner.
pub fn began_elsewhere(events: &[Event], e: &Event) -> bool {
    question_of(e).is_some_and(|q| {
        events.iter().any(
            |x| matches!(x, Event::Route(r) if r.question == q && r.rev == 1 && !r.waits_on(OWNER)),
        )
    })
}

/// The question's words when `r` is the move that brought it to the Owner from someone else, not
/// by the Owner's own choice, and it still waits on them.
pub fn came_back<'a>(events: &'a [Event], r: &Route) -> Option<&'a str> {
    let before = events.iter().find_map(|e| match e {
        Event::Route(x) if x.question == r.question && x.rev + 1 == r.rev => Some(x),
        _ => None,
    })?;
    if before.waits_on(OWNER) || !r.waits_on(OWNER) || r.why.rule == why::TAKEN {
        return None;
    }
    open_one(events, &r.question).filter(|now| now.waits_on(OWNER))?;
    events.iter().find_map(|e| match e {
        Event::Reply { text, .. } | Event::Posted { text, .. }
            if question_of(e).as_ref() == Some(&r.question) =>
        {
            Some(text.as_str())
        }
        _ => None,
    })
}

/// The place in the thread that says who may read line `at`: a `route` line's is its question's,
/// so it stays with that question's readers though its channel has been opened since.
pub fn read_as(events: &[Event], at: usize) -> usize {
    let Event::Route(r) = &events[at] else {
        return at;
    };
    (events[..at].iter())
        .position(|e| question_of(e).as_ref() == Some(&r.question))
        .unwrap_or(at)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accountable::MemberNames;
    use crate::arci_lists::Entry;
    use crate::channels::{self, view_from, Channel, View, Written};
    use crate::room::Member;
    use serde_json::{json, Value};

    const HOUR: u64 = 3_600_000;
    const ASK: &str = "<!-- yoke:needs-answer -->\n";
    const T0: u64 = 1_798_200_000_000;

    fn member(id: &str, name: &str, role: RoomRole) -> Member {
        Member {
            id: id.into(),
            name: name.into(),
            admitted: true,
            role,
            ..Member::default()
        }
    }

    /// Dana's project, as its app looks at it again and again. Epic ab12 is Priya's by a pick and
    /// t1 is under it; t4 needs the Owner.
    struct Desk {
        events: Vec<Event>,
        beads: Vec<Bead>,
        chosen: BTreeMap<String, Entry>,
        members: Vec<Member>,
        view: View,
        written: Written,
        answers: Vec<(Answer, Became)>,
        at: u64,
        seen: usize,
        stopped: bool,
        read: bool,
    }

    impl Desk {
        fn new() -> Desk {
            let pick = || Entry::Person {
                id: "m7".into(),
                name: "Priya".into(),
            };
            Desk {
                events: Vec::new(),
                beads: serde_json::from_value(json!([
                    {"id": "p-ab12", "issue_type": "epic", "created_by": "Dana"},
                    {"id": "p-t1", "parent": "p-ab12", "created_by": "Lee"},
                    {"id": "p-t4", "labels": ["needs-you"]},
                ]))
                .unwrap(),
                chosen: BTreeMap::from([("p-ab12".into(), pick()), ("p-t4".into(), pick())]),
                members: vec![
                    member("m7", "Priya", RoomRole::Collaborator),
                    member("m8", "Lee", RoomRole::Owner),
                ],
                view: view_from(&[], BTreeMap::new()),
                written: Written::default(),
                answers: Vec::new(),
                at: T0,
                seen: 0,
                stopped: false,
                read: true,
            }
        }

        /// One with a question about epic ab12 already waiting on Priya.
        fn asked() -> Desk {
            let mut d = Desk::new();
            d.post("q", "<!-- yoke:about epic-ab12 -->\nWhich?");
            d.look();
            assert_eq!(d.on(), "m7: accountable");
            d
        }

        fn add(&mut self, e: Value) {
            self.events.push(serde_json::from_value(e).unwrap());
        }

        fn post(&mut self, id: &str, text: &str) {
            let at = self.at;
            self.add(
                json!({"type": "posted", "id": id, "at": at, "file": format!("{id}.md"),
                "text": format!("{ASK}{text}"), "by_concierge": true}),
            );
        }

        fn says(&mut self, id: &str, who: &str, state: Option<&str>) {
            let author = match who {
                "host" => json!({"name": "Dana", "role": "host"}),
                m => json!({"id": m, "name": m, "role": "guest"}),
            };
            let at = self.at;
            self.add(json!({"type": "sent", "id": id, "at": at, "text": "The first.", "to": "p", "label": "AP", "author": author}));
            if let Some(state) = state {
                self.add(
                    json!({"type": "delivery", "id": id, "at": at, "attempt": 1, "state": state}),
                );
            }
        }

        fn answer(&mut self, by: &str, became: Became) {
            let a = Answer {
                question: q("q"),
                by: by.into(),
                message: format!("{by}-c1"),
            };
            self.answers.retain(|(x, _)| *x != a);
            self.answers.push((a, became));
        }

        /// The app looks once; how many lines it added.
        fn look(&mut self) -> usize {
            static NONE: MemberNames = MemberNames::new();
            let found = moves(&Now {
                look: &Look {
                    events: &self.events,
                    beads: &[],
                    chosen: &self.chosen,
                    host: "Dana",
                    members: &self.members,
                    member_names: &NONE,
                    view: &self.view,
                    written: &self.written,
                    reachable: &std::collections::HashSet::new(),
                },
                tasks: match self.read {
                    true => Tasks::Read(&self.beads),
                    false => Tasks::NotRead,
                },
                from: 0,
                seen: self.seen,
                answers: &self.answers,
                at: self.at,
                stopped: self.stopped,
            });
            self.seen = found.seen;
            let n = found.lines.len();
            self.events
                .extend(found.lines.into_iter().map(Event::Route));
            n
        }

        fn after(&mut self, ms: u64) -> usize {
            self.at += ms;
            self.look()
        }

        fn now(&self) -> &Route {
            latest(&self.events)[&q("q")]
        }

        /// Whom question `q` waits on, and why.
        fn on(&self) -> String {
            let r = self.now();
            if let Some(e) = &r.ended {
                return format!("{} by {}", e.how, e.by);
            }
            let ids: Vec<_> = r.waiting_on.iter().map(|p| p.id.as_str()).collect();
            format!("{}: {}", ids.join("+"), r.why.rule)
        }
    }

    fn q(id: &str) -> Question {
        Question {
            id: id.into(),
            file: None,
        }
    }

    #[test]
    fn a_question_goes_to_its_tasks_accountable_person_in_the_agreed_words() {
        let d = Desk::asked();
        assert_eq!(
            serde_json::to_value(&d.events[1]).unwrap(),
            json!({"type": "route", "id": "q", "file": null, "at": T0, "rev": 1,
                "waiting_on": [{"id": "m7", "name": "Priya"}],
                "why": {"rule": "accountable", "ref": "epic-ab12"},
                "since": T0, "returns_at": T0 + 14_400_000, "approval": null, "ended": null})
        );
    }

    #[test]
    fn each_rule_picks_one_person() {
        let on = |text: &str, change: &dyn Fn(&mut Desk)| {
            let mut d = Desk::new();
            change(&mut d);
            d.post("q", text);
            assert_eq!(d.look(), 1);
            assert_eq!(d.look(), 0, "nothing more to say");
            d.on()
        };
        let as_is = |_: &mut Desk| {};
        // A task under the epic is its Accountable person's too.
        assert_eq!(
            on("<!-- yoke:about task-t1 -->\nWhich?", &as_is),
            "m7: accountable"
        );
        assert_eq!(
            on("<!-- yoke:about task-t4 -->\nBuy it?", &as_is),
            "host: needs_you"
        );
        assert_eq!(
            on("<!-- yoke:about task-gone -->\nWhich?", &as_is),
            "host: owner"
        );
        assert_eq!(on("Which?", &as_is), "host: owner");
        // Words that only mention a task don't choose anyone.
        assert_eq!(on("Is epic-ab12 next?", &as_is), "host: owner");
        assert_eq!(
            on("<!-- yoke:about epic-ab12 -->\nWhich?", &|d| d.members[0]
                .role =
                RoomRole::Viewer),
            "host: no_access"
        );
        assert_eq!(
            on("<!-- yoke:about epic-ab12 -->\nWhich?", &|d| {
                d.members.remove(0);
            }),
            "host: no_access"
        );
    }

    #[test]
    fn two_people_with_one_name_are_told_apart_by_id() {
        let mut d = Desk::new();
        d.members
            .insert(0, member("m3", "Priya", RoomRole::Collaborator));
        d.post("q", "<!-- yoke:about epic-ab12 -->\nWhich?");
        d.look();
        assert_eq!(d.on(), "m7: accountable");
        // The other Priya's answer settles nothing.
        d.says("s", "m3", Some("queued"));
        d.answer("m3", Became::Sent("s".into()));
        assert_eq!(d.look(), 0);
        // A pick that kept only the name fits both, so neither is asked.
        let mut d = Desk::new();
        d.members
            .push(member("m3", "Priya", RoomRole::Collaborator));
        d.chosen
            .insert("p-ab12".into(), Entry::Name("Priya".into()));
        d.post("q", "<!-- yoke:about epic-ab12 -->\nWhich?");
        d.look();
        assert_eq!(d.on(), "host: no_access");
    }

    #[test]
    fn a_question_that_names_a_task_waits_until_the_tasks_are_read() {
        let mut d = Desk::new();
        d.read = false;
        d.post("q", "<!-- yoke:about epic-ab12 -->\nWhich?");
        assert_eq!((d.look(), d.seen), (0, 0));
        d.read = true;
        d.look();
        assert_eq!(d.on(), "m7: accountable");
    }

    #[test]
    fn no_question_is_routed_with_no_one_else_let_in() {
        let mut d = Desk::new();
        d.members.iter_mut().for_each(|m| m.admitted = false);
        d.post("q", "<!-- yoke:about epic-ab12 -->\nWhich?");
        assert_eq!(d.look(), 0);
    }

    #[test]
    fn a_question_in_a_private_channel_goes_only_to_someone_in_it() {
        let channel = |people: &[&str]| -> Vec<Channel> {
            vec![
                serde_json::from_value(json!({"id": "c1", "name": "Plans", "people": people}))
                    .unwrap(),
            ]
        };
        let placed = || BTreeMap::from([("q".to_string(), "c1".to_string())]);
        let mut d = Desk::new();
        d.view = view_from(&channel(&["m8"]), placed());
        d.post("q", "<!-- yoke:about epic-ab12 -->\nWhich?");
        d.look();
        assert_eq!(d.on(), "host: no_access");

        // Taken out of it after being asked: gone at once, while stopped too, and the answer they
        // had given settles nothing.
        for stopped in [false, true] {
            let mut d = Desk::new();
            d.view = view_from(&channel(&["m7"]), placed());
            d.post("q", "<!-- yoke:about epic-ab12 -->\nWhich?");
            d.look();
            assert_eq!(d.on(), "m7: accountable");
            d.answer("m7", Became::Held(d.at));
            d.look();
            d.view = view_from(&channel(&["m8"]), placed());
            d.stopped = stopped;
            d.look();
            assert_eq!(d.on(), "host: no_access");
            d.stopped = false;
            d.says("s", "m7", Some("queued"));
            d.answer("m7", Became::Sent("s".into()));
            assert_eq!(d.look(), 0);
            assert_eq!(d.on(), "host: no_access");
            assert!(!still_counts(&d.events, &d.answers[0].0));
        }
    }

    #[test]
    fn a_question_asked_in_private_stays_with_its_people_once_the_channel_is_opened() {
        // Epic ab12 is Priya's (m7). Whom the question goes to, by whom the channel was for.
        let on = |people: &str| {
            let dir = tempfile::tempdir().unwrap();
            let d = dir.path();
            let mut desk = Desk::new();
            desk.post("q", "<!-- yoke:about epic-ab12 -->\nWhich?");
            let threads = crate::chat::Threads::new(d);
            threads.add_from_server("p1", &desk.events).unwrap();
            let people = Some(vec![people.to_string()]);
            let (c, _) = channels::add(d, "p1", "Plans", None, people, "Dana").unwrap();
            channels::place(d, "p1", "q", &c.id).unwrap();
            let read = |desk: &mut Desk| {
                desk.view = channels::view(d, "p1").unwrap();
                let written = channels::written(d, "p1").unwrap();
                desk.written = written.through(&desk.view, &desk.events);
            };
            channels::set_people(d, "p1", &c.id, None, "Dana").unwrap();
            read(&mut desk);
            assert_eq!(desk.view.channels[1].people, None);
            desk.look();
            let first = desk.on();
            // Private again, for someone else: the question is still the first people's.
            channels::set_people(d, "p1", &c.id, Some(vec!["m8".into()]), "Dana").unwrap();
            read(&mut desk);
            desk.look();
            (first, desk.on())
        };
        let both = |on: &str| (on.to_string(), on.to_string());
        assert_eq!(on("m8"), both("host: no_access"));
        assert_eq!(on("m7"), both("m7: accountable"));
    }

    #[test]
    fn a_second_copy_of_an_answer_is_dropped_where_its_question_is_filed() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        let (plans, _) =
            channels::add(d, "p1", "Plans", None, Some(vec!["m7".into()]), "Dana").unwrap();
        let threads = crate::chat::Threads::new(d);
        // Typed in the question's Inbox card, which names General once its channel is open.
        let send = |asked: Option<&AskedIn>, id: &str| {
            let sent = threads.send_host_once(
                "p1",
                "p1",
                None,
                "The first",
                None,
                filed_in(asked, None),
                None,
                || {
                    if let Some(asked) = asked {
                        asked.place(d, "p1", Some(id.into())).unwrap();
                    }
                    let now = crate::chat::now_ms();
                    let e: Event = serde_json::from_value(
                        json!({"type": "sent", "id": id, "at": now, "to": "p1", "label": "AP", "text": "The first"}),
                    )
                    .unwrap();
                    threads
                        .add_from_server("p1", std::slice::from_ref(&e))
                        .unwrap();
                    Ok(e)
                },
            );
            match sent.unwrap() {
                Event::Sent { id, .. } => id,
                e => panic!("{e:?}"),
            }
        };
        let asked = AskedIn {
            channel: plans.id,
            nth: 0,
            people: vec!["m7".into()],
        };
        assert_eq!(send(Some(&asked), "a1"), "a1");
        assert_eq!(send(Some(&asked), "a2"), "a1");
        // The same words that answer nothing private are another message, once.
        assert_eq!(send(None, "g1"), "g1");
        assert_eq!(send(None, "g2"), "g1");
    }

    #[test]
    fn only_an_answer_that_reached_the_agent_settles_it() {
        let mut d = Desk::asked();
        // Anyone's other message, the person asked included, leaves it open.
        d.says("chat", "m7", Some("queued"));
        d.says("chat2", "host", Some("queued"));
        assert_eq!(d.look(), 0);
        d.says("s", "m7", None);
        d.answer("m7", Became::Sent("s".into()));
        assert_eq!(d.look(), 0, "not known to have reached the agent yet");
        d.add(json!({"type": "delivery", "id": "s", "at": T0, "attempt": 1, "state": "queued"}));
        d.look();
        assert_eq!(d.on(), "answered by m7");
        assert_eq!(d.now().waiting_on, []);
        assert_eq!(d.after(9 * HOUR), 0);

        for state in ["refused", "unconfirmed"] {
            let mut d = Desk::asked();
            d.says("s", "m7", Some(state));
            d.answer("m7", Became::Sent("s".into()));
            d.look();
            assert_eq!(d.on(), "host: not_sent");
        }
    }

    #[test]
    fn a_held_answer_leaves_it_open_with_its_clock_stopped() {
        let held = || {
            let mut d = Desk::asked();
            d.at += HOUR;
            d.answer("m7", Became::Held(d.at));
            d.look();
            let approval = Approval {
                by: "m7".into(),
                since: T0 + HOUR,
            };
            assert_eq!(d.now().approval, Some(approval));
            assert_eq!(d.now().returns_at, None);
            assert_eq!(d.after(9 * HOUR), 0, "it waits on the Owner's approval");
            assert_eq!(d.on(), "m7: accountable");
            d
        };
        let mut d = held();
        d.says("s", "m7", Some("queued"));
        d.answer("m7", Became::Sent("s".into()));
        d.look();
        assert_eq!(d.on(), "answered by m7");
        for (became, on) in [
            (Became::Gone(why::DENIED), "host: denied"),
            (Became::Gone(why::WITHDRAWN), "host: withdrawn"),
            (Became::Gone(why::NOT_SENT), "host: not_sent"),
            (Became::Lost, "host: withdrawn"),
        ] {
            let mut d = held();
            d.answer("m7", became);
            d.look();
            assert_eq!(d.on(), on);
        }
    }

    #[test]
    fn after_four_hours_the_owner_can_answer_it_too() {
        let mut d = Desk::asked();
        assert_eq!(d.after(4 * HOUR - 1), 0);
        assert_eq!(d.after(1), 1);
        assert_eq!(d.on(), "m7+host: timeout");
        assert_eq!(d.now().since, T0);
        assert_eq!(d.after(9 * HOUR), 0, "it comes back once");
        let mut other = Desk::asked();
        other.after(4 * HOUR);
        // Either one's answer settles it then.
        for (d, by) in [(&mut d, "host"), (&mut other, "m7")] {
            d.says("s", by, Some("queued"));
            d.answer(by, Became::Sent("s".into()));
            d.look();
            assert_eq!(d.on(), format!("answered by {by}"));
        }
    }

    #[test]
    fn someone_who_leaves_loses_it_at_once() {
        for change in [
            |d: &mut Desk| {
                d.members.remove(0);
            },
            |d: &mut Desk| d.members[0].admitted = false,
            |d: &mut Desk| d.members[0].role = RoomRole::Viewer,
        ] {
            for stopped in [false, true] {
                let mut d = Desk::asked();
                change(&mut d);
                d.stopped = stopped;
                d.look();
                assert_eq!(d.on(), "host: left");
            }
        }
    }

    #[test]
    fn the_owner_takes_it_and_hands_it_back_with_what_its_clock_had_left() {
        let mut d = Desk::asked();
        d.at += HOUR;
        let taken = take(&d.events, &q("q"), "Dana", d.at).unwrap();
        d.events.push(Event::Route(taken));
        assert_eq!(d.on(), "host: taken");
        assert_eq!(take(&d.events, &q("q"), "Dana", d.at), None);
        // The person it was taken from no longer settles it.
        d.says("s", "m7", Some("queued"));
        d.answer("m7", Became::Sent("s".into()));
        assert_eq!(d.after(9 * HOUR), 0);
        assert!(still_counts(&d.events, &d.answers[0].0));
        d.answers.clear();
        let back = give_back(&d.events, &q("q"), d.at).unwrap();
        d.events.push(Event::Route(back));
        assert_eq!(d.on(), "m7: accountable");
        assert_eq!(d.now().returns_at, Some(d.at + 3 * HOUR));
        assert_eq!(give_back(&d.events, &q("q"), d.at), None);
        // The Owner may take it while an answer waits, and after it came back too.
        d.after(3 * HOUR);
        assert_eq!(d.on(), "m7+host: timeout");
        assert!(take(&d.events, &q("q"), "Dana", d.at).is_some());
        // One that was the Owner's all along has no one to take it from.
        let mut d = Desk::new();
        d.post("q", "Which?");
        d.look();
        assert_eq!(take(&d.events, &q("q"), "Dana", d.at), None);
    }

    #[test]
    fn the_agent_closes_its_own_question() {
        let mut d = Desk::asked();
        let at = d.at;
        d.add(
            json!({"type": "posted", "id": "d", "at": at, "file": "d.md", "by_concierge": true,
            "text": "<!-- yoke:resolved msg-q -->\nPicked one."}),
        );
        d.look();
        assert_eq!(d.on(), "resolved by agent");
    }

    #[test]
    fn another_agents_word_that_it_is_settled_leaves_it_open() {
        let mut d = Desk::asked();
        let at = d.at;
        let done = "<!-- yoke:resolved msg-q -->\nPicked one.";
        let reply = |id: &str| {
            json!({"type": "reply", "id": id, "at": at, "file": format!("{id}.md"), "seq": null,
            "is_final": true, "text": done})
        };
        // The lead asked it. Finch, another agent, says it is settled: in the chat, then to wren.
        d.add(json!({"type": "sent", "id": "f", "at": at, "text": "Go on.", "to": "p", "label": "finch", "cook": "finch"}));
        d.add(reply("f"));
        d.add(
            json!({"type": "agent_chat", "id": "l", "at": at, "from": {"name": "finch", "project": "p"},
            "to": {"name": "wren", "project": "p"}, "text": done, "is_final": true}),
        );
        assert_eq!(d.look(), 0);
        assert_eq!(d.on(), "m7: accountable");
        // The lead says so, answering another message.
        d.says("s", "host", None);
        d.add(reply("s"));
        d.look();
        assert_eq!(d.on(), "resolved by agent");
    }

    #[test]
    fn it_is_always_with_one_person_or_that_person_and_the_owner_after_four_hours() {
        let check = |d: &Desk, step: &str| {
            let open: u64 = d.now().since;
            match d.on().as_str() {
                "m7: accountable" => {}
                "m7+host: timeout" => assert!(d.at - open >= 4 * HOUR, "{step}"),
                on => panic!("{step}: {on}"),
            }
        };
        let mut d = Desk::asked();
        for half in 1..=3 {
            d.after(HOUR / 2);
            check(&d, &format!("half hour {half}"));
        }
        // A restart: nothing was looked at yet, and the thread alone says where it stands.
        d.seen = 0;
        assert_eq!(d.look(), 0);
        check(&d, "restart");
        // Stopped with 2.5 h left, for 10 h: no line is written, and none of it counts.
        let stopped_at = d.at;
        d.stopped = true;
        for _ in 0..10 {
            assert_eq!(d.after(HOUR), 0);
            assert_eq!(d.on(), "m7: accountable");
        }
        let lines = resumed(&d.events, stopped_at, d.at);
        assert_eq!(lines.len(), 1);
        d.events.extend(lines.into_iter().map(Event::Route));
        d.stopped = false;
        assert_eq!(d.look(), 0);
        check(&d, "resumed");
        assert_eq!(d.now().returns_at, Some(T0 + 14 * HOUR));
        assert_eq!(d.after(5 * HOUR / 2 - 1), 0);
        assert_eq!(d.on(), "m7: accountable");
        d.after(1);
        assert_eq!(d.on(), "m7+host: timeout");
        d.seen = 0;
        assert_eq!(d.look(), 0);
        check(&d, "restart after it came back");
        assert_eq!(resumed(&d.events, d.at, d.at + HOUR), []);
    }

    #[test]
    fn an_unshared_project_has_them_all_back_with_the_owner() {
        let mut d = Desk::asked();
        d.post("own", "Which?");
        d.look();
        let lines = unshared(&d.events, "Dana", d.at);
        assert_eq!(lines.len(), 1);
        d.events.extend(lines.into_iter().map(Event::Route));
        assert_eq!(d.on(), "host: left");
        d.says("s", "host", Some("queued"));
        let end = answered_alone(&d.events, &q("q"), "s", d.at).unwrap();
        assert_eq!(end.ended.unwrap().by, "host");
    }

    #[test]
    fn it_comes_back_to_the_owner_once_and_not_by_their_own_choice() {
        let mut d = Desk::asked();
        assert!(began_elsewhere(&d.events, &d.events[0]));
        let back = |d: &Desk| came_back(&d.events, d.now()).map(String::from);
        assert_eq!(back(&d), None);
        let taken = take(&d.events, &q("q"), "Dana", d.at).unwrap();
        d.events.push(Event::Route(taken));
        assert_eq!(back(&d), None);
        let mut d = Desk::asked();
        d.after(4 * HOUR);
        let came = d.now().clone();
        assert!(back(&d).unwrap().ends_with("Which?"));
        d.says("s", "m7", Some("queued"));
        d.answer("m7", Became::Sent("s".into()));
        d.look();
        assert_eq!(came_back(&d.events, &came), None, "settled since");
    }

    #[test]
    fn the_agent_is_told_what_an_answer_to_its_question_settles() {
        let d = Desk::asked();
        let quote = |source: &str| format!("[Replying to]\n{{\"source\":\"{source}\"}}\n");
        assert_eq!(
            answer_line(&d.events, "m7", Some(&quote("posted|q"))).unwrap(),
            "This message answers a question of yours, as the person Accountable for epic-ab12. It settles that choice alone: it approves no merge, spending or access."
        );
        assert_eq!(answer_line(&d.events, "m8", Some(&quote("posted|q"))), None);
        assert_eq!(answer_line(&d.events, "m7", Some(&quote("posted|z"))), None);
        assert_eq!(answer_line(&d.events, "m7", None), None);
        let card = |card: &str| format!("[Inbox card]\n{{\"card\":\"{card}\"}}\n");
        assert!(answer_line(&d.events, "m7", Some(&card("ask:p:q"))).is_some());
        assert_eq!(answer_line(&d.events, "m7", Some(&card("ask:p:z"))), None);
        assert_eq!(answer_line(&d.events, "m7", Some(&card("task:p:q"))), None);
    }
}
