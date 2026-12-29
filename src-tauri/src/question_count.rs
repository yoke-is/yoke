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
//! Picks, labels, roles, channels and agents are read as they are now, not as they were when a
//! question was asked.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;

use crate::accountable::{self, MemberNames, PersonKey};
use crate::arci_lists::Entry;
use crate::beads::Bead;
use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::channels::{message_of, private_at, View, Written};
use crate::chat::{Author, Event, Role};
use crate::presence::{has_marker, NEEDS_ANSWER_MARKER, ROOM_MARKER};
use crate::room::{Member, RoomRole};
use crate::storage::Tasks;
use crate::store::{Project, Store};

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
    /// The agents a person can write to now (`writableAgents` in src/chat.ts).
    pub reachable: &'a HashSet<String>,
}

/// What `count` needs that only this Mac's own tools know.
pub struct Local {
    pub beads: Vec<Bead>,
    pub host: String,
    /// None when the project's agents couldn't be read.
    pub reachable: Option<HashSet<String>>,
}

/// Reads the project's tasks and agents without saving anything or leaving this Mac: a project on
/// another Mac, or whose tasks aren't in a store in its own folder, is refused before any tool runs.
pub fn read_local(store: Store, project: &Project) -> Result<Local> {
    let refused = |why: &str| Err(BridgeError::Refused(why.into()));
    if !project.is_local() {
        return refused("that project runs on another Mac: run this there");
    }
    if store.storage(&project.id)?.tasks != Tasks::Beads {
        return refused("that project's tasks aren't kept on this Mac, which this doesn't read");
    }
    if crate::beads::embedded_stores(Path::new(&project.folder)).is_none() {
        return refused(
            "that project's folder has no task store of its own (bd's embedded one), and this reads no other",
        );
    }
    let bridge = KitchenBridge::open_read_only(store)?;
    let beads = crate::beads::list(&bridge, project)?;
    // Finding the swarm of a project that has none recorded would record it.
    let reachable = (!project.kitchen.name.is_empty())
        .then(|| bridge.status(project).ok())
        .flatten()
        .map(|s| {
            (s.agents.into_iter().filter(|a| a.role != "sous"))
                .map(|a| a.name)
                .collect()
        });
    Ok(Local {
        beads,
        host: bridge.host_author().name,
        reachable,
    })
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

/// One question, as the chat draws it (`waitingAsks` in src/thread.ts).
pub(crate) struct Question<'a> {
    /// The message it stands at.
    pub(crate) at: usize,
    /// A reviewer's edit drawn in its place.
    edit: Option<usize>,
    /// Its words, after that edit.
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
    let recipients = recipients(look.events);
    for q in questions(look.events) {
        let e = &look.events[q.at];
        let (asked, answered) = q.waited(look.events, look.reachable, &recipients);
        if asked < since {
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
        match answered.map(|at| at.saturating_sub(asked)) {
            None => c.unanswered += 1,
            Some(w) => {
                let slot = [HOUR, 4 * HOUR, DAY].iter().position(|most| w <= *most);
                c.waited[slot.unwrap_or(3)] += 1;
            }
        }
    }
    c
}

/// The marked questions agents asked, oldest first. A reviewer's edit stands for the words it
/// corrects, so the two are one question, and none when the edit no longer asks.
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
    let deleted = deleted(events);
    // Each message with whether it was deleted. A file delivered again is drawn once, as the first.
    let mut said: Vec<(Question, bool)> = Vec::new();
    let mut place: HashMap<String, usize> = HashMap::new();
    for (at, e) in events.iter().enumerate() {
        let (key, text) = match e {
            Event::Reply {
                id,
                file,
                text,
                is_final: true,
                ..
            } => (format!("reply-{id}-{file}"), text),
            Event::Posted {
                id,
                file,
                text,
                by_concierge,
                ..
            } if (*by_concierge || at < signed_from) && !is_pause_note(file) => {
                (format!("posted-{id}"), text)
            }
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
            } if !from.person && from.name != YOKE && (file.is_some() || reply_to.is_none()) => {
                (format!("agent-{id}"), text)
            }
            _ => continue,
        };
        if place.contains_key(&key) {
            continue;
        }
        let gone = message_of(e).is_some_and(|id| deleted.contains(id))
            || matches!(e, Event::Reply { id, file, .. } if deleted.contains(format!("{id}/{file}").as_str()));
        place.insert(key, said.len());
        let edit = None;
        said.push((Question { at, edit, text }, gone));
    }
    // An edit can be recorded ahead of the message it corrects, so each is placed once all are known.
    let mut folded = HashSet::new();
    for i in 0..said.len() {
        let (at, text) = (said[i].0.at, said[i].0.text);
        let of = crate::sparkle::superseded(&events[at]).and_then(|of| place.get(&of).copied());
        let Some(of) = of.filter(|of| *of != i) else {
            continue;
        };
        let (target, gone) = &mut said[of];
        if *gone {
            folded.insert(i);
        } else if target.edit.is_none() && shown_before_review(target.text) {
            (target.edit, target.text) = (Some(at), text);
            folded.insert(i);
        }
    }
    (said.into_iter().enumerate())
        .filter(|(i, (q, gone))| !folded.contains(i) && !gone && asks(q.text))
        .map(|(_, (q, _))| q)
        .collect()
}

/// Whether `e` can add a question to a thread, or change or take back one in it.
pub(crate) fn may_ask(e: &Event) -> bool {
    match e {
        Event::Cancelled { deleted, .. } => *deleted,
        Event::Reply { text, .. } | Event::Posted { text, .. } => {
            text.contains(NEEDS_ANSWER_MARKER)
                || crate::sparkle::superseded(e).is_some()
                || shown_before_review(text)
        }
        _ => false,
    }
}

/// The messages the chat no longer shows. One to several agents goes only once every send of it is
/// deleted.
fn deleted(events: &[Event]) -> HashSet<&str> {
    let mut deleted: HashSet<&str> = (events.iter())
        .filter_map(|e| match e {
            Event::Cancelled {
                id, deleted: true, ..
            } => Some(id.as_str()),
            _ => None,
        })
        .collect();
    let sends = || {
        events.iter().filter_map(|e| match e {
            Event::Sent {
                id,
                group_id: Some(group),
                ..
            } => Some((id.as_str(), group.as_str())),
            _ => None,
        })
    };
    let shown: HashSet<&str> = (sends().filter(|(id, _)| !deleted.contains(id)))
        .map(|(_, group)| group)
        .collect();
    for (id, _) in sends().filter(|(_, group)| shown.contains(group)) {
        deleted.remove(id);
    }
    deleted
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

/// Whether a reviewer's later edit takes the place of `text`: only of words shown before review.
fn shown_before_review(text: &str) -> bool {
    static SHOWN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\A(?:\s|<!--\s*yoke:(?s:.*?)-->)*_Shown before review\._(?:\r?\n|\z)")
            .expect("valid")
    });
    SHOWN.is_match(text)
}

/// Whether `text` asks a person something. The original kept under an edit made before the message
/// was shown isn't part of it.
fn asks(text: &str) -> bool {
    static ORIGINAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\n\n_Reviewer edit: [^\n]*_\n\n\*\*Original reply\*\*\n\n").expect("valid")
    });
    let words = ORIGINAL.find(text).map_or(text, |m| &text[..m.start()]);
    has_marker(words, NEEDS_ANSWER_MARKER)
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

/// Tells whether a later message is the word of the agent that asked the question at `at`, or at
/// the edit drawn in its place, that it is settled.
fn settles<'a>(
    events: &'a [Event],
    at: usize,
    edit: Option<usize>,
    recipients: &'a Recipients<'a>,
) -> impl Fn(&Event) -> bool + 'a {
    let marks: Vec<String> = [Some(at), edit]
        .into_iter()
        .flatten()
        .filter_map(|i| message_of(&events[i]))
        .map(|id| format!("<!-- yoke:resolved msg-{id} -->"))
        .collect();
    let asker = final_word_by(&events[at], recipients);
    move |later| {
        let (Event::Reply { text, .. }
        | Event::Posted { text, .. }
        | Event::Bot { text, .. }
        | Event::AgentChat { text, .. }) = later
        else {
            return false;
        };
        (marks.iter()).any(|mark| text.contains(mark.as_str()) && has_marker(text, mark))
            && asker.is_some()
            && final_word_by(later, recipients) == asker
    }
}

/// Whether the agent that asked the question at `at`, a reply or a post, later said it is settled.
pub(crate) fn settled(events: &[Event], at: usize) -> bool {
    let (key, text) = match &events[at] {
        Event::Reply { id, file, text, .. } => (format!("reply-{id}-{file}"), text),
        Event::Posted { id, text, .. } => (format!("posted-{id}"), text),
        _ => return false,
    };
    let edit = shown_before_review(text)
        .then(|| {
            (events.iter()).position(|e| crate::sparkle::superseded(e).as_ref() == Some(&key))
        })
        .flatten();
    let recipients = recipients(events);
    let settles = settles(events, at, edit, &recipients);
    events[at + 1..].iter().any(settles)
}

impl Question<'_> {
    /// Whether a reply's or a post's question has stopped waiting. Any person's next message
    /// answers one, so which agents can still be written to doesn't matter.
    pub(crate) fn over(&self, events: &[Event]) -> bool {
        (self.waited(events, &HashSet::new(), &recipients(events)).1).is_some()
    }

    /// When it began to wait, and when it stopped: at a person's next message, or its own agent's
    /// later word that it is settled, whichever came first. It begins at the reviewer's edit when
    /// that is what made it a question, or asked it again after a person had answered.
    fn waited(
        &self,
        events: &[Event],
        reachable: &HashSet<String>,
        recipients: &Recipients,
    ) -> (u64, Option<u64>) {
        let e = &events[self.at];
        let last = self.edit.map_or(self.at, |edit| edit.max(self.at));
        let answers = |later: &Event| answers(e, later, reachable);
        let first = match e {
            Event::Reply { text, .. } | Event::Posted { text, .. } => asks(text),
            _ => true,
        };
        let asked = if first && !events[self.at..last].iter().any(answers) {
            self.at
        } else {
            last
        };

        let settles = settles(events, self.at, self.edit, recipients);
        let ended = (events.iter().enumerate().skip(self.at + 1))
            .find(|(i, later)| (*i > last && answers(later)) || settles(later))
            .map(|(i, later)| (i, later.at()));
        let asked_at = events[asked].at();
        // A mark from before the edit that asked settles it from the start.
        (
            asked_at,
            ended.map(|(i, at)| if i <= asked { asked_at } else { at }),
        )
    }
}

/// Whether `later` is a person's message that answers question `e`: any of theirs, or for one asked
/// in the agents' chat, one to that agent. An agent they can no longer write to, one since retired,
/// is answered by a message to no agent.
fn answers(e: &Event, later: &Event, reachable: &HashSet<String>) -> bool {
    let person = |a: &Author| matches!(a.role, Role::Host | Role::Guest);
    let to = |cook: Option<&str>| match e {
        Event::AgentChat { from, .. } => match cook {
            Some(cook) => cook == from.name,
            None => !reachable.contains(&from.name),
        },
        _ => true,
    };
    match later {
        Event::Sent {
            author,
            cook,
            unwatched: false,
            ..
        } => person(author) && to(cook.as_deref()),
        Event::Steered { author, cook, .. } => person(author) && to(Some(cook)),
        // The lead's handoff to a Plow chat goes under the Owner's name.
        Event::Bot {
            id, role, author, ..
        } => role == "me" && !id.starts_with("plow-outbox-") && person(author) && to(None),
        Event::AgentChat { from, to: peer, .. } if from.person => to(Some(&peer.name)),
        _ => false,
    }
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
        // A pick for the whole project is found by its name when it has no id.
        let who = match (found.from, self.chosen.get(accountable::PROJECT)) {
            (accountable::Source::Project, Some(pick)) => self.key(pick.name(), pick.id()),
            _ => found.key,
        };
        self.checked(at, Rule::Default, &who, Some(bead))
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

    /// Who `name` is, a member only by their id: a name alone never says which member.
    fn key(&self, name: &str, id: Option<&str>) -> PersonKey {
        match accountable::person_key(self.host, self.members, self.member_names, name, id) {
            PersonKey::Member(_) if id.is_none_or(str::is_empty) => PersonKey::Name(name.into()),
            who => who,
        }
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
        out += "\nPicks, labels, roles, channels and agents are read as they are now.\n";
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    const ASK: &str = "<!-- yoke:needs-answer -->\n";
    const SHOWN: &str = "_Shown before review._\n\n";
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
        reachable: HashSet<String>,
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
                reachable: HashSet::from(["finch".into()]),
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
                reachable: &self.reachable,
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

        // A pick from before picks kept an id names no member, even when only one has the name.
        let mut case = Case::new(vec![asks("task-t1: which?")]);
        case.chosen
            .insert("p-r".into(), Entry::Name("Priya".into()));
        assert_eq!(case.last(), owner);
        case.chosen.insert("p-r".into(), Entry::Name("Dana".into()));
        assert_eq!(case.last(), (Rule::Picked, "owner", false));
        case.members
            .push(member("m10", "Priya", RoomRole::Collaborator));
        case.chosen.insert(
            "p-r".into(),
            Entry::Person {
                id: "m10".into(),
                name: "Priya".into(),
            },
        );
        assert_eq!(case.last(), (Rule::Picked, "m10", false));

        // The same for the whole project's pick, which a task no one made falls back to.
        let mut case = Case::new(vec![asks("task-t5: which?")]);
        case.beads
            .push(serde_json::from_value(json!({"id": "p-t5"})).unwrap());
        let project = |pick| (accountable::PROJECT.to_string(), pick);
        case.chosen.extend([project(Entry::Person {
            id: "m7".into(),
            name: "Priya".into(),
        })]);
        assert_eq!(case.last(), (Rule::Default, "m7", false));
        case.chosen.extend([project(Entry::Name("Priya".into()))]);
        assert_eq!(case.last(), (Rule::Default, "owner", true));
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
    fn a_question_asked_in_private_stays_with_its_people_once_the_channel_is_opened() {
        use crate::channels;
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        // Priya's pick decides who is asked, and Plans is Lee's alone at first.
        let ask = |id: &str| posted(id, NOW - DAY, &format!("{ASK}task-t1: which?"));
        let mut case = Case::new(vec![sent("m", NOW - DAY, "m8", "Lee"), ask("q")]);
        let lee = Some(vec!["m8".to_string()]);
        let (plans, _) = channels::add(d, "p1", "Plans", None, lee, "Dana").unwrap();
        for id in ["m", "q"] {
            channels::place(d, "p1", id, &plans.id).unwrap();
        }
        let threads = crate::chat::Threads::new(d);
        threads.add_from_server("p1", &case.events).unwrap();
        channels::set_people(d, "p1", &plans.id, None, "Dana").unwrap();
        channels::place(d, "p1", "q2", &plans.id).unwrap();
        let read = |case: &mut Case| {
            case.view = channels::view(d, "p1").unwrap();
            let written = channels::written_unsaved(d, "p1").unwrap();
            case.written = written.through(&case.view, &case.events);
        };
        read(&mut case);
        assert_eq!(case.last(), (Rule::Picked, "owner", true));

        // So does one in an answer that comes after, to a message written in private.
        let late = reply("m", "1.md", NOW - DAY, &format!("{ASK}task-t1: which?"));
        case.events.push(serde_json::from_value(late).unwrap());
        read(&mut case);
        assert_eq!(case.last(), (Rule::Picked, "owner", true));

        // One asked there since it was opened is everyone's.
        case.events.push(serde_json::from_value(ask("q2")).unwrap());
        read(&mut case);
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
                reply("a", "1.md", NOW - DAY + 1, &format!("{ASK}{SHOWN}Which?")),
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

        // The same file delivered again, and Yoke's note that it holds the agents' thread.
        assert_eq!(of(vec![asks("Which?"), asks("Which?")]), (1, 0));
        let paused = |file: &str| json!({"type": "posted", "id": "y", "at": NOW - DAY, "file": file, "text": format!("{ASK}Agents paused.")});
        assert_eq!(
            of(vec![paused("agent-thread-paused-0a1b2c3d4e5f6071.md")]),
            (0, 0)
        );
        assert_eq!(of(vec![paused("agent-thread-paused-question.md")]), (1, 1));
        // An edit made before the message was shown keeps the original's words under its own.
        let kept = |edit: &str, original: &str| {
            posted("k", NOW - DAY, &format!("{edit}Done.\n\n_Reviewer edit: shorter_\n\n**Original reply**\n\n{original}Which?"))
        };
        assert_eq!(of(vec![kept("", ASK)]), (0, 0));
        assert_eq!(of(vec![kept(ASK, "")]), (1, 0));
    }

    /// How many whole hours each question waited, or none while it still does.
    fn hours(events: Vec<Value>, reachable: &[&str]) -> Vec<Option<u64>> {
        let events: Vec<Event> = (events.into_iter())
            .map(|e| serde_json::from_value(e).unwrap())
            .collect();
        let reachable = reachable.iter().map(|a| a.to_string()).collect();
        let to = recipients(&events);
        let all = questions(&events);
        all.iter()
            .map(|q| {
                let (asked, ended) = q.waited(&events, &reachable, &to);
                ended.map(|at| (at - asked) / HOUR)
            })
            .collect()
    }
    /// `events`, an hour apart in their order.
    fn hourly(events: Vec<Value>) -> Vec<Value> {
        let mut events = events;
        for (i, e) in events.iter_mut().enumerate() {
            e["at"] = json!(NOW - DAY + i as u64 * HOUR);
        }
        events
    }
    fn resolved(id: &str) -> String {
        format!("<!-- yoke:resolved msg-{id} -->\nSorted it myself.")
    }

    #[test]
    fn a_reviewers_edit_that_asks_is_when_the_question_began() {
        let hours = |events| hours(hourly(events), &[]);
        let shown = |text: &str| posted("t", 0, &format!("{SHOWN}{text}"));
        let asking = || {
            let text = format!(
                "{ASK}_Reviewer edit: asks first_\n\nProd or staging?\n\nReply check for msg-t."
            );
            posted("e", 0, &text)
        };
        let plain = || posted("n", 0, "Merged it.");
        let person = || sent("s", 0, "host", "Dana");
        let done = |id: &str| posted("r", 0, &resolved(id));

        // The edit made it a question, so what came before it answers nothing.
        assert_eq!(
            hours(vec![shown("Deploying."), plain(), asking(), person()]),
            [Some(1)]
        );
        assert_eq!(hours(vec![shown("Deploying."), person(), asking()]), [None]);
        // One that only rewords a question leaves it waiting since it was first asked.
        let asked = || posted("t", 0, &format!("{ASK}{SHOWN}Which?"));
        assert_eq!(hours(vec![asked(), plain(), asking(), person()]), [Some(3)]);
        // Asked again after an answer, it waits from then.
        assert_eq!(
            hours(vec![asked(), person(), plain(), asking(), person()]),
            [Some(1)]
        );
        // A mark may name either one, or come before the edit.
        for id in ["t", "e"] {
            assert_eq!(
                hours(vec![shown("Deploying."), asking(), done(id)]),
                [Some(1)]
            );
        }
        assert_eq!(
            hours(vec![shown("Deploying."), done("t"), asking()]),
            [Some(0)]
        );
        // Recorded ahead of the message it corrects, it is still that message's.
        assert_eq!(
            hours(vec![asking(), plain(), shown("Deploying."), person()]),
            [Some(1)]
        );
        // Only words shown before review are replaced: this is two questions.
        let unmarked = posted("t", 0, &format!("{ASK}Which?"));
        assert_eq!(hours(vec![unmarked, asking()]), [None, None]);
    }

    #[test]
    fn only_the_one_who_asked_settles_a_question() {
        let hours = |events| hours(hourly(events), &["finch"]);
        let ask = format!("{ASK}Which account?");
        let to_app = || {
            let mut e = sent("c", 0, "host", "Dana");
            e["cook"] = json!("app");
            e
        };
        let to_lead = |id: &str| sent(id, 0, "host", "Dana");
        let says = |id: &str, text: &str| reply(id, "1.md", 0, text);

        // Another agent's mark doesn't answer for the one that asked; its own does.
        assert_eq!(
            hours(vec![
                to_app(),
                to_lead("m"),
                says("c", &ask),
                says("m", &resolved("c"))
            ]),
            [None]
        );
        assert_eq!(
            hours(vec![
                to_lead("m"),
                to_lead("n"),
                says("m", &ask),
                says("n", &resolved("m"))
            ]),
            [Some(1)]
        );
        // The lead's posts and its answers are one voice, and not an agent's.
        let post = |text: &str| posted("o", 0, text);
        assert_eq!(
            hours(vec![to_lead("m"), says("m", &ask), post(&resolved("m"))]),
            [Some(1)]
        );
        assert_eq!(
            hours(vec![to_app(), says("c", &ask), post(&resolved("c"))]),
            [None]
        );
        // Not in room conversation, nor quoted in code.
        let room = format!("<!-- yoke:room-conversation -->\n{}", resolved("m"));
        assert_eq!(
            hours(vec![to_lead("m"), says("m", &ask), post(&room)]),
            [None]
        );
        assert_eq!(
            hours(vec![
                to_lead("m"),
                says("m", &ask),
                post("`<!-- yoke:resolved msg-m -->`")
            ]),
            [None]
        );

        // A bot marks its own.
        let bot = |id: &str, alias: &str, text: &str| json!({"type": "bot", "id": id, "at": 0, "alias": alias, "role": "bot", "from": alias, "text": text});
        assert_eq!(
            hours(vec![
                bot("b1", "grok", &ask),
                bot("b2", "grok", &resolved("b1"))
            ]),
            [Some(1)]
        );
        assert_eq!(
            hours(vec![
                bot("b1", "grok", &ask),
                bot("b2", "ops", &resolved("b1"))
            ]),
            [None]
        );

        // In the agents' chat, the same agent to the same one, in a final line.
        let line = |id: &str, from: &str, to: &str, last: bool, text: &str| json!({"type": "agent_chat", "id": id, "at": 0, "from": {"name": from, "project": "p"}, "to": {"name": to, "project": "p"}, "text": text, "is_final": last});
        let settled_by = |from: &str, to: &str, last: bool| {
            hours(vec![
                line("a1", "finch", "you", true, &ask),
                line("a2", from, to, last, &resolved("a1")),
            ])
        };
        assert_eq!(settled_by("finch", "you", true), [Some(1)]);
        assert_eq!(settled_by("finch", "AP", true), [None]);
        assert_eq!(settled_by("wren", "you", true), [None]);
        assert_eq!(settled_by("finch", "you", false), [None]);
    }

    #[test]
    fn a_retired_agents_question_is_answered_by_a_message_to_no_agent() {
        let ask = json!({"type": "agent_chat", "id": "g", "at": 0, "from": {"name": "finch", "project": "p"}, "to": {"name": "AP", "project": "p"}, "text": format!("{ASK}Which?"), "is_final": true});
        let to_lead = sent("s", 0, "host", "Dana");
        let mut to_wren = to_lead.clone();
        to_wren["cook"] = json!("wren");
        let bot = json!({"type": "bot", "id": "b", "at": 0, "alias": "ops", "role": "me", "from": "me", "text": "hi"});
        let after = |answer: &Value, reachable: &[&str]| {
            hours(hourly(vec![ask.clone(), answer.clone()]), reachable)
        };
        assert_eq!(after(&to_lead, &["finch"]), [None]);
        assert_eq!(after(&to_lead, &["wren"]), [Some(1)]);
        assert_eq!(after(&bot, &["wren"]), [Some(1)]);
        assert_eq!(after(&to_wren, &["wren"]), [None]);
    }

    /// A Mac's saved projects and settings, with a stand-in `bd` and `kitchen` that note each run.
    struct Mac {
        dir: tempfile::TempDir,
        project: Project,
    }

    impl Mac {
        fn new(host: &str, tasks: Tasks) -> Mac {
            use std::os::unix::fs::PermissionsExt;
            let dir = tempfile::tempdir().unwrap();
            let folder = dir.path().join("proj");
            let noms = folder.join(".beads/embeddeddolt/p/.dolt/noms");
            std::fs::create_dir_all(&noms).unwrap();
            std::fs::write(noms.join("manifest"), "root").unwrap();
            std::fs::write(
                folder.join(".beads/metadata.json"),
                r#"{"dolt_mode":"embedded"}"#,
            )
            .unwrap();
            let ran = dir.path().join("ran");
            let tool = |name: &str, says: &str| {
                let path = dir.path().join(name);
                let script = format!(
                    "#!/bin/sh\necho {name} >> '{}'\necho '{says}'\n",
                    ran.display()
                );
                std::fs::write(&path, script).unwrap();
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
                path
            };
            let store = Store::new(dir.path().join("support"));
            let kitchen = crate::store::KitchenRef {
                host: host.into(),
                name: "chef".into(),
            };
            let plan = crate::storage::Plan {
                tasks,
                ..Default::default()
            };
            let project = store
                .add_with_storage("p1".into(), "p", folder.to_str().unwrap(), kitchen, plan)
                .unwrap();
            // No user name yet, which the app looks up and saves.
            let config = json!({"tools": {
                "bd": tool("bd", r#"[{"id":"p-t1"}]"#),
                "kitchen": tool("kitchen", r#"{"agents":[{"name":"sous","role":"sous"},{"name":"finch","role":"cook"}]}"#),
                "plow": tool("plow", ""),
                "ssh": tool("ssh", ""),
            }});
            std::fs::write(store.dir().join("config.json"), config.to_string()).unwrap();
            Mac { dir, project }
        }

        fn read(&self) -> Result<Local> {
            read_local(Store::new(self.dir.path().join("support")), &self.project)
        }

        fn ran(&self) -> String {
            std::fs::read_to_string(self.dir.path().join("ran")).unwrap_or_default()
        }

        /// Every file Yoke keeps, with its bytes.
        fn kept(&self) -> BTreeMap<std::path::PathBuf, Vec<u8>> {
            (std::fs::read_dir(self.dir.path().join("support")).unwrap())
                .map(|f| f.unwrap().path())
                .map(|f| (f.clone(), std::fs::read(&f).unwrap()))
                .collect()
        }
    }

    #[test]
    fn reading_a_project_here_saves_nothing() {
        let mac = Mac::new("local", Tasks::Beads);
        let before = mac.kept();
        let local = mac.read().unwrap();
        assert_eq!(local.beads[0].id, "p-t1");
        assert_eq!(local.reachable, Some(HashSet::from(["finch".to_string()])));
        assert_eq!(mac.ran(), "bd\nkitchen\n");
        assert!(mac.kept() == before);

        // Settings it can't read are left where they are.
        std::fs::write(mac.dir.path().join("support/config.json"), "{").unwrap();
        let before = mac.kept();
        assert!(mac.read().is_err());
        assert!(mac.kept() == before);
    }

    #[test]
    fn a_project_or_tracker_elsewhere_is_refused_before_anything_runs() {
        let refused = |mac: &Mac, why: &str| {
            let said = mac.read().err().expect("refused").to_string();
            assert!(said.contains(why), "{said}");
            assert_eq!(mac.ran(), "");
        };
        refused(&Mac::new("box", Tasks::Beads), "runs on another Mac");
        refused(
            &Mac::new("local", Tasks::Linear),
            "tasks aren't kept on this Mac",
        );
        refused(
            &Mac::new("local", Tasks::Postgres),
            "tasks aren't kept on this Mac",
        );
        // bd itself can keep its store on a server.
        let served = Mac::new("local", Tasks::Beads);
        let metadata = served.dir.path().join("proj/.beads/metadata.json");
        std::fs::write(metadata, r#"{"dolt_mode":"server"}"#).unwrap();
        refused(&served, "no task store of its own");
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

Picks, labels, roles, channels and agents are read as they are now.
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
