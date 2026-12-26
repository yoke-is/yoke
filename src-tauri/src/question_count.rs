//! How many questions agents ask in a shared project's chat, whom each would go to if it went to
//! one person instead of everyone who reads it, and how long each waited. It only counts: no
//! question moves, and nothing here holds a name or a question's words.
//!
//! Who a question would go to, first match first:
//! 1. its task has `needs-you`: the Owner;
//! 2. whoever is picked as Accountable for its task, or for the nearest epic above it;
//! 3. the task's default Accountable person, as the Board shows it;
//! 4. it names no task and answers a message: whoever wrote that message;
//! 5. anything else: the Owner.
//!
//! It goes to the Owner instead when that person is a Viewer, isn't let in, can't read the
//! question's channel, or can't be told apart from someone else.
//!
//! Picks, labels, roles and channels are read as they are now, not as they were when a question
//! was asked.

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::accountable::{self, MemberNames, PersonKey};
use crate::arci_lists::Entry;
use crate::beads::Bead;
use crate::channels::{message_of, private_at, View, Written};
use crate::chat::{Author, Event, Role};
use crate::presence::{has_marker, NEEDS_ANSWER_MARKER, ROOM_MARKER};
use crate::room::{Member, RoomRole};

const HOUR: u64 = 3_600_000;
const DAY: u64 = 24 * HOUR;

/// What the Owner's Mac knows of the project.
pub struct Look<'a> {
    pub events: &'a [Event],
    pub beads: &'a [Bead],
    pub chosen: &'a BTreeMap<String, Entry>,
    pub host: &'a str,
    pub members: &'a [Member],
    pub member_names: &'a MemberNames,
    pub view: &'a View,
    /// What was written in private, `through` all of `events`.
    pub written: &'a Written,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Rule {
    NeedsOwner,
    Picked,
    Default,
    Asked,
    Else,
}

/// Where one question goes. `to` is a member's id, or none for the Owner.
pub(crate) struct Found<'a, 'b> {
    pub(crate) rule: Rule,
    pub(crate) to: Option<&'a str>,
    /// The rule found someone other than the Owner who can't be asked there.
    pub(crate) barred: bool,
    /// The task it is about, or the epic above it whose pick decided.
    pub(crate) on: Option<&'b Bead>,
}

impl Found<'_, '_> {
    /// No rule found anyone, so it goes to the Owner.
    pub(crate) fn owner() -> Self {
        Found {
            rule: Rule::Else,
            to: None,
            barred: false,
            on: None,
        }
    }
}

/// Questions one rule decided, by whom they would go to.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Split {
    pub owner: usize,
    pub other: usize,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Counts {
    pub days: u32,
    /// Whole days the chat goes back, when that is less than `days`.
    pub only_days: Option<u64>,
    pub questions: usize,
    /// Posts from before Yoke recorded whether the lead or Yoke itself wrote one.
    pub unsigned: usize,
    pub name_a_task: usize,
    pub needs_owner: Split,
    pub picked: Split,
    pub default: Split,
    pub asked: Split,
    pub anything_else: Split,
    /// Of those that would go to the Owner, how many only because the person found can't be asked.
    pub barred: usize,
    /// Answered within 1 hour, 4 hours, a day, and later.
    pub waited: [usize; 4],
    pub unanswered: usize,
}

/// One question: the event that first asked it, and its words as a reviewer last left them.
pub(crate) struct Question<'a> {
    pub(crate) at: usize,
    pub(crate) text: &'a str,
}

/// The questions in the last `days` before `now`, counted.
pub fn count(look: &Look, now: u64, days: u32) -> Counts {
    let since = now.saturating_sub(u64::from(days) * DAY);
    let oldest = look.events.first().map(Event::at);
    let mut c = Counts {
        days,
        only_days: oldest
            .filter(|at| *at > since)
            .map(|at| now.saturating_sub(at) / DAY),
        ..Counts::default()
    };
    let by_id: HashMap<&str, &Bead> = look.beads.iter().map(|b| (b.id.as_str(), b)).collect();
    let private = crate::chat::private_ids(look.events);
    for q in questions(look.events) {
        let e = &look.events[q.at];
        if e.at() < since {
            continue;
        }
        c.questions += 1;
        c.unsigned += usize::from(matches!(
            e,
            Event::Posted {
                by_concierge: false,
                ..
            }
        ));
        c.name_a_task += usize::from(accountable::names_a_bead(q.text));
        // What answers the Owner's own iMessages is never shared.
        let route = if crate::chat::host_only(e, &private) {
            Found::owner()
        } else {
            look.route(q.at, q.text, &by_id)
        };
        let split = match route.rule {
            Rule::NeedsOwner => &mut c.needs_owner,
            Rule::Picked => &mut c.picked,
            Rule::Default => &mut c.default,
            Rule::Asked => &mut c.asked,
            Rule::Else => &mut c.anything_else,
        };
        match route.to {
            Some(_) => split.other += 1,
            None => split.owner += 1,
        }
        c.barred += usize::from(route.barred);
        match answered_at(look.events, q.at).map(|at| at.saturating_sub(e.at())) {
            None => c.unanswered += 1,
            Some(w) => {
                let slot = [HOUR, 4 * HOUR, DAY].iter().position(|most| w <= *most);
                c.waited[slot.unwrap_or(3)] += 1;
            }
        }
    }
    c
}

/// The marked questions agents asked, oldest first. A reviewer's later edit stands for the words
/// it corrects, so the two are one question, and none when the edit no longer asks.
pub(crate) fn questions(events: &[Event]) -> Vec<Question<'_>> {
    // Yoke's own notes are posts too, told from the lead's only since posts say who wrote them.
    let signed_from = (events.iter())
        .position(|e| {
            matches!(
                e,
                Event::Posted {
                    by_concierge: true,
                    ..
                }
            )
        })
        .unwrap_or(events.len());
    let deleted: HashSet<&str> = (events.iter())
        .filter_map(|e| match e {
            Event::Cancelled {
                id, deleted: true, ..
            } => Some(id.as_str()),
            _ => None,
        })
        .collect();
    let mut said: Vec<Question> = Vec::new();
    let mut place: HashMap<String, usize> = HashMap::new();
    for (at, e) in events.iter().enumerate() {
        let (key, text) = match e {
            Event::Reply {
                id,
                file,
                text,
                is_final: true,
                ..
            } if !deleted.contains(format!("{id}/{file}").as_str()) => {
                (format!("reply-{id}-{file}"), text)
            }
            Event::Posted {
                id,
                text,
                by_concierge,
                ..
            } if *by_concierge || at < signed_from => (format!("posted-{id}"), text),
            Event::Bot { id, text, role, .. } if role == "bot" => (format!("bot-{id}-{at}"), text),
            // One with no file that answers something is Yoke's note about it.
            Event::AgentChat {
                id,
                from,
                file,
                reply_to,
                activity: None,
                text,
                ..
            } if !from.person && (file.is_some() || reply_to.is_none()) => {
                (format!("agent-{id}"), text)
            }
            _ => continue,
        };
        if message_of(e).is_some_and(|id| deleted.contains(id)) {
            continue;
        }
        let edited = crate::sparkle::superseded(e).and_then(|of| place.get(&of).copied());
        let i = edited.unwrap_or(said.len());
        match said.get_mut(i) {
            Some(q) => q.text = text,
            None => said.push(Question { at, text }),
        }
        place.insert(key, i);
    }
    said.retain(|q| has_marker(q.text, NEEDS_ANSWER_MARKER));
    said
}

/// Whether `e` can add a question to a thread, or change or take back one in it.
pub(crate) fn may_ask(e: &Event) -> bool {
    match e {
        Event::Cancelled { deleted, .. } => *deleted,
        Event::Reply { text, .. } | Event::Posted { text, .. } => {
            text.contains(NEEDS_ANSWER_MARKER) || crate::sparkle::superseded(e).is_some()
        }
        _ => false,
    }
}

/// The name Yoke's own notes in the agents' chat go by.
const YOKE: &str = "Yoke";

/// Whether a post's file is Yoke's own note that it holds the agents' thread, by the name only Yoke
/// gives one (`isPauseNote` in src/thread.ts).
fn is_pause_note(file: &str) -> bool {
    (file.strip_prefix("agent-thread-paused-"))
        .and_then(|f| f.strip_suffix(".md"))
        .is_some_and(|f| f.len() == 16 && f.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

/// Whose word a message is, so that only the one who asked a question can mark it settled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Voice<'a> {
    /// The agent a message went to; none for the lead.
    Agent(Option<&'a str>),
    Bot(&'a str),
    /// An agent's line to another in the agents' chat.
    Line(&'a str, &'a str),
}

/// Which agent each message went to; none for the lead.
type Recipients<'a> = HashMap<&'a str, Option<&'a str>>;

fn recipients(events: &[Event]) -> Recipients<'_> {
    let mut to = Recipients::new();
    for e in events {
        match e {
            Event::Sent { id, cook, .. } => to.entry(id).or_insert(cook.as_deref()),
            Event::AgentChat { id, to: peer, .. } => to.entry(id).or_insert(Some(&peer.name)),
            _ => continue,
        };
    }
    to
}

/// Who said `e`, when it is an agent's or a bot's final word, as `finalWordBy` in src/thread.ts
/// decides: Yoke's notes, progress and room conversation are no one's.
fn final_word_by<'a>(e: &'a Event, recipients: &Recipients<'a>) -> Option<Voice<'a>> {
    let (voice, text) = match e {
        Event::Reply {
            id,
            text,
            is_final: true,
            ..
        } => (Voice::Agent(*recipients.get(id.as_str())?), text),
        Event::Posted { file, text, .. } if !is_pause_note(file) => (Voice::Agent(None), text),
        Event::Bot {
            alias, role, text, ..
        } if role == "bot" => (Voice::Bot(alias), text),
        Event::AgentChat {
            from,
            to,
            text,
            file,
            reply_to,
            is_final: true,
            activity: None,
            ..
        } if file.is_some() || (reply_to.is_none() && from.name != YOKE) => {
            (Voice::Line(&from.name, &to.name), text)
        }
        _ => return None,
    };
    (!has_marker(text, ROOM_MARKER)).then_some(voice)
}

/// Tells whether a later message is the word of the agent that asked the question at `at` that it
/// is settled.
fn settles(events: &[Event], at: usize) -> impl Fn(&Event) -> bool + '_ {
    let id = message_of(&events[at]).unwrap_or_default();
    let marker = format!("<!-- yoke:resolved msg-{id} -->");
    let recipients = recipients(events);
    let asker = final_word_by(&events[at], &recipients);
    move |e| {
        let (Event::Reply { text, .. }
        | Event::Posted { text, .. }
        | Event::Bot { text, .. }
        | Event::AgentChat { text, .. }) = e
        else {
            return false;
        };
        text.contains(&marker)
            && has_marker(text, &marker)
            && asker.is_some()
            && final_word_by(e, &recipients) == asker
    }
}

/// When the agent that asked the question at `at` later said it is settled.
pub(crate) fn settled_at(events: &[Event], at: usize) -> Option<u64> {
    let settled = settles(events, at);
    (events[at + 1..].iter())
        .find(|e| settled(e))
        .map(Event::at)
}

/// When the question at `at` stopped waiting, as the chat has it today: a person's next message (to
/// that agent, for one asked in the agents' chat), or its own agent's later word that it is settled.
pub(crate) fn answered_at(events: &[Event], at: usize) -> Option<u64> {
    let of = match &events[at] {
        Event::AgentChat { from, .. } => Some(from.name.as_str()),
        _ => None,
    };
    let settled = settles(events, at);
    let person = |a: &Author| matches!(a.role, Role::Host | Role::Guest);
    let answers = |e: &Event| match e {
        Event::Sent {
            author,
            cook,
            unwatched: false,
            ..
        } => person(author) && (of.is_none() || cook.as_deref() == of),
        Event::Steered { author, cook, .. } => {
            person(author) && of.is_none_or(|agent| cook == agent)
        }
        // The lead's handoff to a Plow chat goes under the Owner's name.
        Event::Bot {
            id, role, author, ..
        } => role == "me" && !id.starts_with("plow-outbox-") && person(author) && of.is_none(),
        Event::AgentChat { from, to, .. } if from.person => of.is_none_or(|agent| to.name == agent),
        _ => settled(e),
    };
    events[at + 1..].iter().find(|e| answers(e)).map(Event::at)
}

impl<'a> Look<'a> {
    /// Where the question at line `at` of the thread, worded `text`, would go.
    fn route<'b>(&self, at: usize, text: &str, by_id: &HashMap<&str, &'b Bead>) -> Found<'a, 'b>
    where
        'a: 'b,
    {
        match accountable::first_named(text, self.beads) {
            Some(bead) => self.for_task(at, bead, by_id),
            None if accountable::names_a_bead(text) => Found::owner(),
            None => self.for_reply(at),
        }
    }

    /// Whom the question at line `at` about `bead` goes to: rules 1 to 3.
    pub(crate) fn for_task<'b>(
        &self,
        at: usize,
        bead: &'b Bead,
        by_id: &HashMap<&str, &'b Bead>,
    ) -> Found<'a, 'b> {
        if bead.labels.iter().any(|l| l == "needs-you") {
            return Found {
                rule: Rule::NeedsOwner,
                on: Some(bead),
                ..Found::owner()
            };
        }
        if let Some((on, pick)) = self.pick_above(bead, by_id) {
            let who = self.key(pick.name(), pick.id());
            return self.checked(at, Rule::Picked, &who, Some(on));
        }
        let (found, _) = accountable::default_for(
            bead,
            by_id,
            self.chosen,
            self.host,
            self.members,
            self.member_names,
            |id| crate::task_changes::message_author(self.events, id),
        );
        self.checked(at, Rule::Default, &found.key, Some(bead))
    }

    /// Whom the question at line `at` that names no task goes to: rules 4 and 5.
    pub(crate) fn for_reply<'b>(&self, at: usize) -> Found<'a, 'b> {
        let author = |id: &str| crate::task_changes::message_author(self.events, id);
        let to_bot = |id: &str| {
            self.events.iter().find_map(|e| match e {
                Event::Bot {
                    id: of,
                    role,
                    author,
                    ..
                } if of == id && role == "me" => Some(author),
                _ => None,
            })
        };
        let asked = match &self.events[at] {
            Event::Reply { id, .. } => author(id),
            Event::Bot { id, .. } => to_bot(id),
            // A post can answer either kind of message.
            Event::Posted {
                answers: Some(id), ..
            } => author(id).or_else(|| to_bot(id)),
            _ => None,
        };
        match asked {
            Some(by) if by.role == Role::Host => {
                self.checked(at, Rule::Asked, &PersonKey::Host, None)
            }
            Some(by) if by.role == Role::Guest => {
                let who = self.key(&by.name, Some(&by.id));
                self.checked(at, Rule::Asked, &who, None)
            }
            _ => Found::owner(),
        }
    }

    fn key(&self, name: &str, id: Option<&str>) -> PersonKey {
        accountable::person_key(self.host, self.members, self.member_names, name, id)
    }

    /// The pick on `bead`, or on the nearest epic above it that has one.
    fn pick_above<'b>(
        &self,
        bead: &'b Bead,
        by_id: &HashMap<&str, &'b Bead>,
    ) -> Option<(&'b Bead, &'a Entry)> {
        let mut seen = HashSet::new();
        let mut at = bead;
        while seen.insert(at.id.as_str()) {
            if let Some(pick) = self.chosen.get(&at.id) {
                return Some((at, pick));
            }
            at = by_id.get(at.parent.as_deref()?)?;
        }
        None
    }

    /// `who`, when they can be asked the question at line `at` of the thread; else the Owner.
    fn checked<'b>(
        &self,
        at: usize,
        rule: Rule,
        who: &PersonKey,
        on: Option<&'b Bead>,
    ) -> Found<'a, 'b> {
        let to = match who {
            PersonKey::Member(id) => (self.members.iter())
                .find(|m| m.id == *id && m.admitted && m.role != RoomRole::Viewer)
                .filter(|m| self.can_read(at, &m.id))
                .map(|m| m.id.as_str()),
            PersonKey::Host | PersonKey::Name(_) => None,
        };
        Found {
            rule,
            to,
            barred: to.is_none() && *who != PersonKey::Host,
            on,
        }
    }

    /// Whether `member` can read line `at` of the thread.
    pub(crate) fn can_read(&self, at: usize, member: &str) -> bool {
        private_at(self.view, self.written, at, &self.events[at])
            .is_none_or(|s| s.people.iter().any(|p| p == member))
    }
}

impl Counts {
    /// How many would go to someone other than the Owner.
    pub fn elsewhere(&self) -> usize {
        [
            self.needs_owner,
            self.picked,
            self.default,
            self.asked,
            self.anything_else,
        ]
        .iter()
        .map(|s| s.other)
        .sum()
    }

    pub fn text(&self) -> String {
        let mut out = format!(
            "Questions agents asked in the chat in the last {} days: {}\n",
            self.days, self.questions
        );
        if let Some(d) = self.only_days {
            let days = if d == 1 { "day" } else { "days" };
            out += &format!("  (the chat goes back only {d} {days})\n");
        }
        if self.questions == 0 {
            return out;
        }
        if self.unsigned > 0 {
            out += &format!(
                "  from before Yoke recorded who wrote a post, so some may be its own notes: {}\n",
                self.unsigned
            );
        }
        out += &format!("  name a task in their text: {}\n", self.name_a_task);
        out += "\nWhom each would go to                     Owner  Someone else\n";
        for (rule, s) in [
            ("Its task needs the Owner", self.needs_owner),
            ("Picked as Accountable, task or epic", self.picked),
            ("The task's default Accountable person", self.default),
            ("Whoever wrote the message it answers", self.asked),
            ("Anything else", self.anything_else),
        ] {
            out += &format!("  {rule:<38} {:>6} {:>13}\n", s.owner, s.other);
        }
        let other = self.elsewhere();
        out += &format!(
            "  With the Owner only because the person found can't be asked: {}\n",
            self.barred
        );
        out += &format!(
            "\nWould go to someone other than the Owner: {other} of {} ({})\n",
            self.questions,
            if other * 10 >= self.questions {
                "1 in 10 or more"
            } else {
                "fewer than 1 in 10"
            }
        );
        let [hour, four, day, later] = self.waited;
        out += &format!(
            "\nHow long each waited\n  up to 1 hour: {hour}\n  1 to 4 hours: {four}\n  4 to 24 hours: {day}\n  over 24 hours: {later}\n  not answered yet: {}\n",
            self.unanswered
        );
        out += "\nPicks, labels, roles and channels are read as they are now.\n";
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    const ASK: &str = "<!-- yoke:needs-answer -->\n";
    const NOW: u64 = 100 * DAY;

    fn member(id: &str, name: &str, role: RoomRole) -> Member {
        Member {
            id: id.into(),
            name: name.into(),
            admitted: true,
            role,
            ..Member::default()
        }
    }

    struct Case {
        events: Vec<Event>,
        beads: Vec<Bead>,
        chosen: BTreeMap<String, Entry>,
        members: Vec<Member>,
        view: View,
        written: Written,
    }

    impl Case {
        /// Dana's project: Priya and Lee work in it, Vic only looks. Epic r is Priya's by a pick;
        /// t1 is under it. t2 was made by Lee, t3 by Dana, and t4 needs the Owner though Priya is
        /// picked for it.
        fn new(events: Vec<Value>) -> Case {
            let pick = |id: &str, name: &str| Entry::Person {
                id: id.into(),
                name: name.into(),
            };
            Case {
                events: events
                    .into_iter()
                    .map(|e| serde_json::from_value(e).unwrap())
                    .collect(),
                beads: serde_json::from_value(json!([
                    {"id": "p-r", "issue_type": "epic", "created_by": "Dana"},
                    {"id": "p-t1", "parent": "p-r", "created_by": "Lee"},
                    {"id": "p-t2", "created_by": "Lee"},
                    {"id": "p-t3", "created_by": "Dana"},
                    {"id": "p-t4", "labels": ["needs-you"]},
                ]))
                .unwrap(),
                chosen: BTreeMap::from([
                    ("p-r".into(), pick("m7", "Priya")),
                    ("p-t4".into(), pick("m7", "Priya")),
                ]),
                members: vec![
                    member("m7", "Priya", RoomRole::Collaborator),
                    member("m8", "Lee", RoomRole::Owner),
                    member("m9", "Vic", RoomRole::Viewer),
                ],
                view: crate::channels::view_from(&[], BTreeMap::new()),
                written: Written::default(),
            }
        }

        fn count(&self) -> Counts {
            count(&self.look(), NOW, 30)
        }

        fn look(&self) -> Look<'_> {
            static NONE: MemberNames = MemberNames::new();
            Look {
                events: &self.events,
                beads: &self.beads,
                chosen: &self.chosen,
                host: "Dana",
                members: &self.members,
                member_names: &NONE,
                view: &self.view,
                written: &self.written,
            }
        }

        /// Whom the last event's question goes to: a member's id, or "owner".
        fn last(&self) -> (Rule, &str, bool) {
            let look = self.look();
            let by_id = self.beads.iter().map(|b| (b.id.as_str(), b)).collect();
            let q = questions(&self.events).pop().expect("a question");
            let r = look.route(q.at, q.text, &by_id);
            (r.rule, r.to.unwrap_or("owner"), r.barred)
        }
    }

    fn posted(id: &str, at: u64, text: &str) -> Value {
        json!({"type": "posted", "id": id, "at": at, "file": format!("{id}.md"), "text": text, "by_concierge": true})
    }
    fn asks(text: &str) -> Value {
        posted("q", NOW - DAY, &format!("{ASK}{text}"))
    }
    fn sent(id: &str, at: u64, who: &str, name: &str) -> Value {
        let author = if who == "host" {
            json!({"name": name, "role": "host"})
        } else {
            json!({"id": who, "name": name, "role": "guest"})
        };
        json!({"type": "sent", "id": id, "at": at, "text": "hi", "to": "p", "label": "AP", "author": author})
    }
    fn reply(id: &str, file: &str, at: u64, text: &str) -> Value {
        json!({"type": "reply", "id": id, "at": at, "file": file, "seq": null, "is_final": true, "text": text})
    }

    #[test]
    fn a_named_task_decides_who_is_asked() {
        let to = |text: &str| {
            let case = Case::new(vec![asks(text)]);
            let (rule, to, barred) = case.last();
            (rule, to.to_string(), barred)
        };
        assert_eq!(to("task-t1: which?"), (Rule::Picked, "m7".into(), false));
        assert_eq!(to("epic-r: which?"), (Rule::Picked, "m7".into(), false));
        assert_eq!(to("task-t2: which?"), (Rule::Default, "m8".into(), false));
        assert_eq!(
            to("task-t3: which?"),
            (Rule::Default, "owner".into(), false)
        );
        assert_eq!(
            to("task-t4: buy it?"),
            (Rule::NeedsOwner, "owner".into(), false)
        );
        assert_eq!(to("task-gone: which?"), (Rule::Else, "owner".into(), false));
        assert_eq!(to("Which?"), (Rule::Else, "owner".into(), false));
    }

    #[test]
    fn a_reply_that_names_no_task_goes_to_who_it_answers() {
        let asked_by = |who: &str, name: &str, text: &str| {
            let case = Case::new(vec![
                sent("a", NOW - DAY, who, name),
                reply("a", "1.md", NOW - DAY + 1, &format!("{ASK}{text}")),
            ]);
            let (rule, to, barred) = case.last();
            (rule, to.to_string(), barred)
        };
        assert_eq!(
            asked_by("m8", "Lee", "Which?"),
            (Rule::Asked, "m8".into(), false)
        );
        assert_eq!(
            asked_by("host", "Dana", "Which?"),
            (Rule::Asked, "owner".into(), false)
        );
        assert_eq!(
            asked_by("m9", "Vic", "Which?"),
            (Rule::Asked, "owner".into(), true)
        );
        assert_eq!(
            asked_by("m8", "Lee", "task-t1: which?"),
            (Rule::Picked, "m7".into(), false)
        );
        assert_eq!(
            asked_by("m8", "Lee", "task-gone: which?"),
            (Rule::Else, "owner".into(), false)
        );
    }

    #[test]
    fn a_post_that_answers_a_message_goes_to_who_wrote_it() {
        let to_bot = json!({"type": "bot", "id": "b", "at": NOW - DAY, "alias": "ops", "role": "me", "from": "me", "text": "hi", "author": {"id": "m8", "name": "Lee", "role": "guest"}});
        let case = |answers: &str, text: &str| {
            let mut post = asks(text);
            post["answers"] = json!(answers);
            Case::new(vec![
                sent("a", NOW - DAY, "m8", "Lee"),
                sent("h", NOW - DAY, "host", "Dana"),
                to_bot.clone(),
                post,
            ])
        };
        assert_eq!(case("a", "Which?").last(), (Rule::Asked, "m8", false));
        assert_eq!(case("b", "Which?").last(), (Rule::Asked, "m8", false));
        assert_eq!(case("h", "Which?").last(), (Rule::Asked, "owner", false));
        assert_eq!(case("gone", "Which?").last(), (Rule::Else, "owner", false));
        assert_eq!(
            case("a", "task-t1: which?").last(),
            (Rule::Picked, "m7", false)
        );

        // In a private channel, only when they can read it.
        let mut private = case("a", "Which?");
        let mut in_plans = |people: Value| {
            let plans = json!({"id": "c1", "name": "Plans", "people": people});
            let placed = ["a", "q"].map(|id| (id.to_string(), "c1".to_string()));
            private.view = crate::channels::view_from(
                &[serde_json::from_value(plans).unwrap()],
                BTreeMap::from(placed),
            );
            let (rule, to, barred) = private.last();
            (rule, to.to_string(), barred)
        };
        assert_eq!(in_plans(json!(["m8"])), (Rule::Asked, "m8".into(), false));
        assert_eq!(in_plans(json!(["m7"])), (Rule::Asked, "owner".into(), true));
    }

    #[test]
    fn someone_who_cant_be_asked_leaves_it_to_the_owner() {
        let owner = (Rule::Picked, "owner", true);
        let mut case = Case::new(vec![asks("task-t1: which?")]);
        case.members[0].role = RoomRole::Viewer;
        assert_eq!(case.last(), owner);
        case.members[0].role = RoomRole::Collaborator;
        case.members[0].admitted = false;
        assert_eq!(case.last(), owner);
        case.members.remove(0);
        assert_eq!(case.last(), owner);

        // Two people called Priya, and a pick from before picks kept an id.
        let mut case = Case::new(vec![asks("task-t1: which?")]);
        case.chosen
            .insert("p-r".into(), Entry::Name("Priya".into()));
        assert_eq!(case.last(), (Rule::Picked, "m7", false));
        case.members
            .push(member("m10", "Priya", RoomRole::Collaborator));
        assert_eq!(case.last(), owner);
        case.chosen.insert(
            "p-r".into(),
            Entry::Person {
                id: "m10".into(),
                name: "Priya".into(),
            },
        );
        assert_eq!(case.last(), (Rule::Picked, "m10", false));
    }

    #[test]
    fn a_private_channels_question_stays_with_its_people() {
        let mut case = Case::new(vec![asks("task-t1: which?")]);
        let mut channel: crate::channels::Channel =
            serde_json::from_value(json!({"id": "c1", "name": "Plans", "people": ["m8"]})).unwrap();
        let placed = BTreeMap::from([("q".to_string(), "c1".to_string())]);
        case.view = crate::channels::view_from(&[channel.clone()], placed.clone());
        assert_eq!(case.last(), (Rule::Picked, "owner", true));
        channel.people = Some(vec!["m7".into()]);
        case.view = crate::channels::view_from(&[channel], placed);
        assert_eq!(case.last(), (Rule::Picked, "m7", false));
    }

    #[test]
    fn only_what_an_agent_asked_counts_and_an_edit_is_the_same_question() {
        let note = |by: bool| json!({"type": "posted", "id": "n", "at": NOW - DAY, "file": "n.md", "text": format!("{ASK}Not delivered."), "by_concierge": by});
        let of = |events: Vec<Value>| {
            let c = Case::new(events).count();
            (c.questions, c.unsigned)
        };
        // Yoke's own note, once posts say who wrote them; before that it can't be told.
        let old = posted("old", NOW - 2 * DAY, "Hello");
        assert_eq!(of(vec![old, note(false)]), (0, 0));
        assert_eq!(of(vec![note(false)]), (1, 1));
        assert_eq!(of(vec![note(true)]), (1, 0));
        assert_eq!(of(vec![posted("x", NOW - DAY, "No marker?")]), (0, 0));
        assert_eq!(
            of(vec![posted("x", NOW - DAY, &format!("```\n{ASK}```"))]),
            (0, 0)
        );
        assert_eq!(
            of(vec![posted("x", NOW - 31 * DAY, &format!("{ASK}Old?"))]),
            (0, 0)
        );

        let edit = |marker: &str| {
            let text = format!(
                "{marker}_Reviewer edit: shorter_\n\ntask-t2?\n\n<!-- yoke:reviews 1.md -->"
            );
            Case::new(vec![
                sent("a", NOW - DAY, "host", "Dana"),
                reply("a", "1.md", NOW - DAY + 1, &format!("{ASK}Which?")),
                reply("a", "review-1.md", NOW - DAY + 2, &text),
            ])
            .count()
        };
        let edited = edit(ASK);
        assert_eq!((edited.questions, edited.name_a_task), (1, 1));
        assert_eq!(edited.default, Split { owner: 0, other: 1 });
        assert_eq!(edit("").questions, 0);

        let deleted = json!({"type": "cancelled", "id": "q", "at": NOW, "deleted": true});
        assert_eq!(of(vec![asks("Which?"), deleted]), (0, 0));
    }

    #[test]
    fn a_question_waits_until_a_person_writes_or_it_is_marked_settled() {
        let asked = NOW - 5 * DAY;
        let waits = |later: Vec<Value>| {
            let mut events = vec![posted("q", asked, &format!("{ASK}Which?"))];
            events.extend(later);
            let c = Case::new(events).count();
            (c.waited, c.unanswered)
        };
        let after = |ms| vec![sent("s", asked + ms, "m8", "Lee")];
        assert_eq!(waits(vec![]), ([0, 0, 0, 0], 1));
        assert_eq!(waits(after(HOUR)), ([1, 0, 0, 0], 0));
        assert_eq!(waits(after(HOUR + 1)), ([0, 1, 0, 0], 0));
        assert_eq!(waits(after(5 * HOUR)), ([0, 0, 1, 0], 0));
        assert_eq!(waits(after(2 * DAY)), ([0, 0, 0, 1], 0));
        let done = posted("d", asked + 1, "<!-- yoke:resolved msg-q -->\nPicked one.");
        assert_eq!(waits(vec![done]), ([1, 0, 0, 0], 0));
        let other = posted("d", asked + 1, "<!-- yoke:resolved msg-z -->\nPicked one.");
        assert_eq!(waits(vec![other]), ([0, 0, 0, 0], 1));
        let notice = json!({"type": "sent", "id": "s", "at": asked + 1, "text": "x", "to": "p", "label": "AP", "author": {"role": "notice"}});
        assert_eq!(waits(vec![notice]), ([0, 0, 0, 0], 1));
    }

    #[test]
    fn a_question_in_the_agents_chat_waits_for_a_word_to_that_agent() {
        let finch = json!({"name": "finch", "project": "p"});
        let ask = json!({"type": "agent_chat", "id": "g", "at": NOW - DAY, "from": finch, "to": {"name": "AP", "project": "p"}, "text": format!("{ASK}task-t1: which?"), "is_final": false});
        let mut to_finch = sent("s2", NOW - DAY + HOUR, "host", "Dana");
        let c = Case::new(vec![ask.clone(), to_finch.clone()]).count();
        assert_eq!((c.picked.other, c.unanswered), (1, 1));
        to_finch["cook"] = json!("finch");
        let c = Case::new(vec![ask, to_finch]).count();
        assert_eq!((c.waited, c.unanswered), ([1, 0, 0, 0], 0));
    }

    #[test]
    fn the_report_is_counts_only() {
        let at = NOW - DAY;
        let ask = |id: &str, text: &str| posted(id, at, &format!("{ASK}{text}"));
        let c = Case::new(vec![
            ask("1", "task-t1: Priya's secret plan?"),
            ask("2", "task-t2: which?"),
            ask("3", "task-t4: buy it?"),
            ask("4", "Which?"),
        ])
        .count();
        assert_eq!(
            c.text(),
            "\
Questions agents asked in the chat in the last 30 days: 4
  (the chat goes back only 1 day)
  name a task in their text: 3

Whom each would go to                     Owner  Someone else
  Its task needs the Owner                    1             0
  Picked as Accountable, task or epic         0             1
  The task's default Accountable person       0             1
  Whoever wrote the message it answers        0             0
  Anything else                               1             0
  With the Owner only because the person found can't be asked: 0

Would go to someone other than the Owner: 2 of 4 (1 in 10 or more)

How long each waited
  up to 1 hour: 0
  1 to 4 hours: 0
  4 to 24 hours: 0
  over 24 hours: 0
  not answered yet: 4

Picks, labels, roles and channels are read as they are now.
"
        );
        let share = |other, questions| {
            let c = Counts {
                questions,
                picked: Split { owner: 0, other },
                ..Counts::default()
            };
            c.text().contains("1 in 10 or more")
        };
        assert!(share(1, 10));
        assert!(!share(1, 11));
    }
}
