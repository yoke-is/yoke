//! Whether the agent a message went to has taken it up, by its swarm's own record. A message with
//! nothing ahead of it and nobody on it after `PICKUP_MS` gets one note, which needs the person only
//! when a person sent the message. If its agent takes it up after all, another line takes the note
//! back. A connected session is in no swarm: a request to one waits for as long as it is in the
//! session's inbox.

use super::*;
use crate::preamble::MAYBE_SENT;
use std::collections::BTreeMap;
use std::sync::TryLockError;

/// How long a message may wait with nothing ahead of it.
const PICKUP_MS: u64 = 5 * 60 * 1000;
/// How often a thread's waiting messages, and each ticket kept messages wait on, are looked up;
/// polls in between ask the swarm nothing: each look is a `kitchen` process, and polls run every
/// few seconds.
const LOOK_MS: u64 = 30 * 1000;

/// What the ids of Yoke's lines about a message start with; the message's id follows. A note whose
/// ticket is over stands until the message is answered: nothing the swarm says later can show that
/// an agent went back to it.
const NOT_PICKED_UP: &str = "not-picked-up-";
const CUT_SHORT: &str = "cut-short-";
const PICKED_UP: &str = "picked-up-";
/// A cut-short note of its own, so another reason noted earlier doesn't stand in for it.
const AGENT_LEFT: &str = "cut-short-left-";
/// What every note that a message's agent is gone says.
const LEFT: &str = "has left the swarm";

/// Whether the person was told that the agent of `message` is gone, with
/// nothing since to say otherwise: a pickup, or the person asking again.
pub(super) fn told_left(events: &[Event], message: &str) -> bool {
    // A note quotes the message after saying what became of it, and the message may say anything.
    let says = |note: &str| note.split('“').next().is_some_and(|s| s.contains(LEFT));
    let last = events.iter().rev().find_map(|e| match e {
        Event::AskedAgain { id, .. } if id == message => Some(false),
        // Yoke took the note back.
        Event::AgentChat { id, .. } if id.strip_prefix(PICKED_UP) == Some(message) => Some(false),
        Event::AgentChat {
            from,
            reply_to: Some(about),
            text,
            file: None,
            ..
        } if about == message && from.name == "Yoke" && says(text) => Some(true),
        _ => None,
    });
    last.unwrap_or(false)
}

/// Whether `line`, the id of one of Yoke's lines, says that its message isn't known to be picked up.
pub(crate) fn is_pickup_note(line: &str) -> bool {
    line.starts_with(NOT_PICKED_UP) || line.starts_with(CUT_SHORT)
}

pub(super) fn can_be_taken_back(line: &str) -> bool {
    line.starts_with(NOT_PICKED_UP)
}

#[derive(Default)]
pub(super) struct Looks {
    last: u64,
    /// When Stop was last seen on. Agents take nothing up under it, so no wait counts from before.
    stopped: u64,
    waits: HashMap<String, Wait>,
    /// Kept waiting messages whose ticket was seen over, and since when.
    over: HashMap<String, u64>,
    /// Those the swarm refuses because their agent is gone, and since when.
    gone: HashMap<String, u64>,
    /// When the swarm was last asked about each ticket kept messages wait on, by project.
    asked: HashMap<(String, String), u64>,
    /// Kept messages with a ticket of their own that weren't open in the thread at the last poll:
    /// not there yet, or answered, which are forgotten without a look.
    early: HashSet<String>,
}

#[derive(Default)]
struct Wait {
    /// The current kitchen ticket for this message.
    ticket: String,
    /// When other work was last ahead of it, or it was sent.
    since: u64,
    /// Nobody was on it at the last look either: a single look can fall between two tickets.
    stuck: bool,
    /// When its swarm stopped answering.
    unread: Option<u64>,
    taken: bool,
}

/// An open message old enough to look up, with nothing in the thread to show its agent has it.
struct Waiting {
    id: String,
    at: u64,
    to: String,
    ticket: Option<String>,
    /// The connected session it went to.
    session: Option<String>,
    replacement: Option<String>,
    noted: bool,
    /// Yoke's own setup message: a paused agent takes it once it runs again, so only a ticket
    /// the swarm dropped or an agent that can't take it is worth the person's attention.
    unwatched: bool,
    /// The agent it was sent to by name, if any: the lead's messages stay the lead's.
    named: Option<String>,
}

impl OpenIndex {
    fn waiting(&self, now: u64) -> Vec<Waiting> {
        self.asked
            .iter()
            .filter(|m| {
                // One look early, so that the second can fall on the five minutes.
                let age = now.saturating_sub(m.at);
                (PICKUP_MS - LOOK_MS..POLL_FOR_MS).contains(&age)
                    && !self.answered.contains(&m.id)
                    && !self.settled.contains(&m.id)
                    && !m.to_people
                    && !m.recorded
            })
            .map(|m| Waiting {
                id: m.id.clone(),
                at: m.at,
                to: m.to.clone(),
                ticket: m.ticket.clone(),
                session: m.session.clone(),
                replacement: None,
                noted: self.noted.contains(&m.id),
                unwatched: m.unwatched,
                named: m.cook.clone(),
            })
            .collect()
    }
}

/// `kitchen status --full` for some tickets: those, and every agent.
#[derive(Default, Deserialize)]
struct Record {
    agents: Vec<View>,
    tickets: Vec<Ticket>,
}
#[derive(Deserialize)]
struct View {
    agent: Agent,
}
#[derive(Deserialize)]
struct Agent {
    name: String,
    #[serde(default)]
    active: Option<String>,
    #[serde(default)]
    busy: bool,
    #[serde(default)]
    blocked: Option<serde_json::Value>,
    #[serde(default)]
    paused: Option<serde_json::Value>,
}
#[derive(Deserialize)]
struct Ticket {
    id: String,
    cook: String,
    status: String,
}

enum Pickup {
    /// Its agent has it.
    Taken,
    /// Other work is ahead of it.
    Behind,
    /// Nobody is known to be on it. `over`: its ticket ended, so it won't start by itself.
    Stuck { why: Why, over: bool },
}

enum Why {
    /// Its agent is free and hasn't taken it.
    Idle,
    /// Its agent is in a turn that names no ticket, so nothing shows when that turn will end.
    Busy,
    /// Its agent is "blocked" or "paused".
    Held(&'static str),
    /// Its agent is paused on a usage limit, with the limit's own words when its runtime gave some.
    Limit(Option<String>),
    /// Its agent is no longer in the swarm.
    Left,
    /// Its session hasn't taken it from the inbox.
    InInbox,
    /// Its session was disconnected before taking it.
    Disconnected,
    /// The swarm or the inbox can't be read, or the swarm doesn't say whether the agent took it.
    Unclear,
}

/// Why a paused agent isn't on a message: a usage limit, in its CLI's words after the error type
/// (`rate_limit: You've hit your weekly limit · resets …`, first line only, at most
/// [`LIMIT_WORDS`] characters), or else just paused. A reason without that prefix gives no words.
fn paused_why(reason: Option<&serde_json::Value>) -> Why {
    let text = match reason {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
        None => String::new(),
    };
    if !crate::limit_move::is_limit_pause(&text) {
        return Why::Held("paused");
    }
    let says = ["rate_limit", "billing_error"]
        .iter()
        .find_map(|t| text.strip_prefix(t)?.strip_prefix(':'))
        .and_then(|rest| rest.lines().find(|l| !l.trim().is_empty()))
        .map(|line| {
            let line = line.split_whitespace().collect::<Vec<_>>().join(" ");
            let line = line.trim_end_matches('.');
            match line.char_indices().nth(LIMIT_WORDS) {
                Some((cut, _)) => format!("{}…", &line[..cut]),
                None => line.to_string(),
            }
        })
        .filter(|says| !says.is_empty());
    Why::Limit(says)
}

/// The most of a limit's own words a note quotes.
const LIMIT_WORDS: usize = 200;

/// What the recipients' Mac says of their messages.
enum Found {
    Swarm(Record),
    /// The messages still in an inbox, and the sessions connected now.
    Inboxes(HashSet<String>, Vec<String>),
}

impl Found {
    fn pickup(&self, m: &Waiting, ticket: &str) -> Pickup {
        let (unread, connected) = match self {
            Found::Swarm(record) => return record.pickup(ticket, m.replacement.as_deref()),
            Found::Inboxes(unread, connected) => (unread, connected),
        };
        if !unread.contains(&m.id) {
            return Pickup::Taken;
        }
        let here = m.session.as_ref().is_some_and(|s| connected.contains(s));
        Pickup::Stuck {
            why: if here {
                Why::InInbox
            } else {
                Why::Disconnected
            },
            over: false,
        }
    }
}

impl Record {
    /// Whether the agent of `ticket` has it, or `replacement`, the one that has its work now: the
    /// agent of a ticket that ended before a move is gone, which says nothing of its replacement.
    fn pickup(&self, ticket: &str, replacement: Option<&str>) -> Pickup {
        let unclear = |over| Pickup::Stuck {
            why: Why::Unclear,
            over,
        };
        let Some(t) = self.tickets.iter().find(|t| t.id == ticket) else {
            return unclear(true);
        };
        let agent = self
            .agents
            .iter()
            .map(|v| &v.agent)
            .find(|a| a.name == replacement.unwrap_or(&t.cook));
        let hindered = match agent {
            None => Some(Why::Left),
            Some(a) if a.blocked.is_some() => Some(Why::Held("blocked")),
            Some(a) if a.paused.is_some() => Some(paused_why(a.paused.as_ref())),
            _ => None,
        };
        // Being handed this very ticket isn't other work.
        let elsewhere = agent.is_some_and(|a| a.active.as_ref().is_some_and(|a| *a != t.id));
        // A turn that names no ticket, as the lead agent's always do, isn't work the message can
        // be behind: such turns can follow one another for hours, and the swarm may go on calling
        // the agent busy when it isn't. The message has waited since it was sent.
        let unnamed = agent.is_some_and(|a| a.active.is_none() && a.busy);
        match (t.status.as_str(), hindered) {
            ("queued" | "delivering", None) if elsewhere => Pickup::Behind,
            ("queued" | "delivering", None) if unnamed => Pickup::Stuck {
                why: Why::Busy,
                over: false,
            },
            // Held because nothing confirmed the delivery: the message may have gone through.
            ("delivering", Some(_)) => unclear(false),
            ("queued" | "delivering", why) => Pickup::Stuck {
                why: why.unwrap_or(Why::Idle),
                over: false,
            },
            // The lead agent's ticket completes when its turn starts, so a turn that then failed,
            // as a signed-out one does, shows only as the pause.
            ("completed", Some(why)) if t.cook == "sous" => Pickup::Stuck { why, over: true },
            ("delivered" | "completed", _) => Pickup::Taken,
            // The swarm doesn't try these again.
            ("paused" | "failed" | "interrupted", Some(why)) => Pickup::Stuck { why, over: true },
            _ => unclear(true),
        }
    }
}

/// What `project`'s swarm says of `ticket`.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Holding {
    /// The agent holding it has it now: queued, being delivered, or delivered or completed (taken
    /// up, answered or not).
    Has,
    /// This read of the swarm failed, so what an earlier one said may still hold. Never given as
    /// `Unknown`, which would end that; nothing goes on its own for either.
    Unread,
    /// The swarm says its delivery failed, and its agent is there and neither blocked nor paused.
    Failed,
    /// The swarm says a pause cut off its turn, and its agent is there and neither blocked nor
    /// paused now. The agent had it, and may have done some of it; the swarm won't hand it out again.
    CutOff,
    /// Anything else: a ticket interrupted or gone; one that failed, was cut off by a pause or was
    /// being delivered, or the lead's once its turn started, while its agent is paused or held; its
    /// agent left; or the swarm can't be read or doesn't say. It may have arrived, or its agent may
    /// not be free to take it, so nothing goes on its own.
    Unknown,
}

pub(super) fn holding(bridge: &KitchenBridge, project: &Project, ticket: &str) -> Holding {
    let record = match record(bridge, project, vec![ticket.to_string()]) {
        Ok(record) => record,
        Err(e) => {
            eprintln!("yoke: reading ticket {ticket} in {}: {e}", project.id);
            return Holding::Unread;
        }
    };
    let pickup = record.pickup(ticket, None);
    if held(&pickup) {
        return Holding::Has;
    }
    let ended = record.tickets.iter().find(|t| {
        t.id == ticket
            && (record.agents.iter()).any(|v| {
                v.agent.name == t.cook && v.agent.blocked.is_none() && v.agent.paused.is_none()
            })
    });
    match ended.map(|t| t.status.as_str()) {
        Some("failed") => Holding::Failed,
        Some("paused") => Holding::CutOff,
        _ => Holding::Unknown,
    }
}

/// An agent's turn on a ticket it took up.
pub(super) struct Turn {
    /// Which of the tickets asked about, by place.
    pub(super) ticket: usize,
    pub(super) busy: bool,
    /// Its swarm says the turn is on that ticket. The lead agent's turns name none, so its being
    /// busy may be with something later.
    pub(super) named: bool,
}

/// The turn on the first of `tickets` that its agent took up and isn't known to have ended. `None`
/// when there is none, or when that agent is blocked or paused.
pub(super) fn turn(
    bridge: &KitchenBridge,
    project: &Project,
    tickets: &[String],
) -> Result<Option<Turn>> {
    let record = record(bridge, project, tickets.to_vec())
        .inspect_err(|e| eprintln!("yoke: reading who is at work in {}: {e}", project.id))?;
    Ok(tickets.iter().enumerate().find_map(|(ticket, id)| {
        let t = record.tickets.iter().find(|t| t.id == *id)?;
        let agent = (record.agents.iter().map(|v| &v.agent)).find(|a| a.name == t.cook)?;
        if agent.blocked.is_some() || agent.paused.is_some() {
            return None;
        }
        let named = agent.active.as_deref() == Some(id);
        // The lead agent's ticket completes when its turn starts, a cook's when its turn is over.
        let taken = match t.status.as_str() {
            "delivered" => named || t.cook == "sous",
            "completed" => t.cook == "sous",
            _ => false,
        };
        // The lead agent on another ticket by name isn't on this one.
        let elsewhere = !named && agent.active.is_some();
        (taken && !elsewhere).then_some(Turn {
            ticket,
            busy: agent.busy,
            named,
        })
    }))
}

fn held(pickup: &Pickup) -> bool {
    match pickup {
        Pickup::Taken | Pickup::Behind => true,
        Pickup::Stuck { over: true, .. }
        | Pickup::Stuck {
            why: Why::Unclear | Why::Left | Why::Disconnected,
            ..
        } => false,
        Pickup::Stuck { .. } => true,
    }
}

/// Asks `project`'s Mac about `messages`, which all went to its swarm or all to its sessions.
fn look_up(
    bridge: &KitchenBridge,
    project: &Project,
    messages: &[(Waiting, String)],
) -> Result<Found> {
    let sessions = messages
        .iter()
        .filter_map(|(m, _)| Some((m.session.as_deref()?, m.id.as_str())))
        .collect::<Vec<_>>();
    if sessions.is_empty() {
        let tickets = messages.iter().map(|(_, ticket)| ticket.clone()).collect();
        return record(bridge, project, tickets).map(Found::Swarm);
    }
    let unread = crate::session_inbox::unread(bridge, project, &sessions)?;
    let connected = crate::session_members::list(bridge.store(), &project.id)?;
    let connected = connected.into_iter().map(|s| s.name).collect();
    Ok(Found::Inboxes(unread, connected))
}

/// What the project's swarm says of `tickets`, less any it doesn't have.
fn record(bridge: &KitchenBridge, project: &Project, mut tickets: Vec<String>) -> Result<Record> {
    let k = bridge.kitchen_of(project)?;
    while !tickets.is_empty() {
        let args = ["status", "--full", "--tickets", &tickets.join(",")];
        match bridge.kitchen_call(&k.host, &k.name, &args) {
            Ok(text) => {
                return serde_json::from_str(&text)
                    .map_err(|e| BridgeError::Parse(format!("kitchen status --tickets: {e}")))
            }
            Err(e) => {
                // One ticket it doesn't have fails the whole read: ask again without that one.
                let why = e.to_string();
                let unknown = |id: &String| why.contains(&format!("No ticket with ID {id} "));
                let Some(i) = tickets.iter().position(unknown) else {
                    return Err(e);
                };
                tickets.remove(i);
            }
        }
    }
    Ok(Record::default())
}

/// Whether the project `other` runs in `project`'s swarm, which one may name by its id and the
/// other by its name. One that can't be asked may.
fn in_swarm_of(bridge: &KitchenBridge, project: &Project, other: &str) -> bool {
    if other == project.id {
        return true;
    }
    let other = match bridge.store().get_project(other) {
        Ok(other) => other,
        // Removed from Yoke: its messages go nowhere any more.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return false,
        Err(_) => return true,
    };
    if other.kitchen.host != project.kitchen.host {
        return false;
    }
    other.kitchen == project.kitchen
        || match (bridge.status(&other), bridge.status(project)) {
            (Ok(theirs), Ok(ours)) => theirs.kitchen_id == ours.kitchen_id,
            _ => true,
        }
}

impl Threads {
    /// Looks up the thread's messages that nobody seems to be on, and says so in the thread when
    /// that has lasted. `unanswered`: projects whose Mac didn't answer this poll already, so it
    /// isn't waited for a second time.
    pub(super) fn check_picked_up(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        unanswered: &HashSet<String>,
        now: u64,
    ) -> Result<()> {
        let looks = {
            let mut all = self.looks.lock().unwrap_or_else(|e| e.into_inner());
            Arc::clone(all.entry(thread.to_string()).or_default())
        };
        // The window, a phone and a shared room each poll the thread. One look at a time is enough.
        let mut looks = match looks.try_lock() {
            Ok(looks) => looks,
            Err(TryLockError::WouldBlock) => return Ok(()),
            Err(TryLockError::Poisoned(e)) => e.into_inner(),
        };
        let looks = &mut *looks;
        if crate::remote_recovery::running(bridge).is_err() {
            looks.stopped = now;
            return Ok(());
        }
        let waiting = self.open_index(thread, |index| index.waiting(now))?;
        looks
            .waits
            .retain(|id, _| waiting.iter().any(|m| m.id == *id));
        if waiting.is_empty() || now.saturating_sub(looks.last) < LOOK_MS {
            return Ok(());
        }
        looks.last = now;
        // By project, and whether to its connected sessions or its swarm.
        let mut sent: BTreeMap<(String, bool), Vec<(Waiting, String)>> = BTreeMap::new();
        for mut m in waiting {
            let ticket = if m.session.is_some() {
                // A session has no ticket. One that Yoke couldn't confirm leaving has its own note.
                self.dispatch_confirmed(&m.id).then(String::new)
            } else {
                // Without a ticket (sent before Yoke kept them) there is nothing to look up.
                // One that joined a person's queued message is answered in that ticket, or in its
                // own once it went again.
                crate::waiting::ticket_of(bridge.store().dir(), &m.id)
                    .or_else(|| m.ticket.take())
                    .or_else(|| self.dispatch_ticket(&m.id))
            };
            let Some(mut ticket) = ticket else {
                continue;
            };
            let sent_to = m.named.as_deref().unwrap_or("sous");
            m.replacement = (m.session.is_none())
                .then(|| {
                    let store = bridge.store();
                    crate::limit_move::replacement(store, &m.to, sent_to, Some(&ticket), m.at)
                })
                .flatten();
            if let Some(route) = crate::limit_move::ticket_route(bridge.store(), &m.to, &ticket) {
                ticket = route.ticket;
                m.at = m.at.max(route.at);
            }
            let wait = looks.waits.entry(m.id.clone()).or_insert_with(|| Wait {
                since: m.at,
                ..Default::default()
            });
            if wait.ticket != ticket {
                *wait = Wait {
                    ticket: ticket.clone(),
                    since: m.at,
                    ..Default::default()
                };
            }
            if !wait.taken {
                let to = (m.to.clone(), m.session.is_some());
                sent.entry(to).or_default().push((m, ticket));
            }
        }
        for ((to, _), messages) in sent {
            // Removed from Yoke: its swarm is no longer Yoke's to ask.
            let Ok(project) = bridge.store().get_project(&to) else {
                continue;
            };
            let found = if unanswered.contains(&to) {
                None
            } else {
                look_up(bridge, &project, &messages)
                    .inspect_err(|e| eprintln!("yoke: checking what {to} picked up: {e}"))
                    .ok()
            };
            for (mut m, ticket) in messages {
                let Some(wait) = looks.waits.get_mut(&m.id) else {
                    continue;
                };
                let lasting = |from: u64| now.saturating_sub(from.max(looks.stopped)) >= PICKUP_MS;
                let Some(found) = &found else {
                    if lasting(*wait.unread.get_or_insert(now)) && !m.noted {
                        self.not_picked_up(thread, &m, now, Why::Unclear, false)?;
                    }
                    continue;
                };
                wait.unread = None;
                // Asked again after a move, its words went to the replacement with a ticket of
                // their own, which no move handed over: the swarm says whose it is. That agent can
                // have moved since, too.
                if let (Found::Swarm(record), Some(named)) = (found, &m.named) {
                    if let Some(t) = record.tickets.iter().find(|t| t.id == ticket) {
                        if t.cook != *named {
                            let store = bridge.store();
                            let (cook, ticket) = (&t.cook, Some(ticket.as_str()));
                            m.replacement =
                                crate::limit_move::replacement(store, &m.to, cook, ticket, m.at)
                                    .or_else(|| Some(cook.clone()));
                        }
                    }
                }
                match found.pickup(&m, &ticket) {
                    Pickup::Taken => {
                        wait.taken = true;
                        if m.noted {
                            self.pickup_line(thread, &m, now, PICKED_UP, |agent, message, _| {
                                format!("{agent} has now picked up {message}.")
                            })?;
                        }
                    }
                    Pickup::Behind => {
                        wait.since = now;
                        wait.stuck = false;
                    }
                    Pickup::Stuck { why, over } => {
                        let again = std::mem::replace(&mut wait.stuck, true);
                        let waits_its_turn = m.unwatched
                            && !over
                            && matches!(why, Why::Held("paused") | Why::Limit(_));
                        // Kept, it goes again shortly and is looked for there. A note now would
                        // end that, so it's made only once sending it has failed for as long.
                        let goes_again = matches!(why, Why::Unclear)
                            && looks.over.get(&m.id).is_some_and(|at| !lasting(*at));
                        let held_back = waits_its_turn || goes_again;
                        if again && lasting(wait.since) && !m.noted && !held_back {
                            self.not_picked_up(thread, &m, now, why, over)?;
                        }
                    }
                }
            }
        }
        Ok(())
    }

    /// [`crate::waiting`]: forgets a message that joined a person's queued one once it is answered
    /// or cancelled, and sends it again as a ticket of its own once the ticket it joined is over
    /// without an answer to it, so a turn cut short or a restart never loses it. Nothing goes
    /// while everything is stopped: kept messages stay kept until Resume, also one a Stop cut off on
    /// its way, which then says it may be a second copy.
    pub(crate) fn settle_waiting(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        unanswered: &HashSet<String>,
        now: u64,
    ) {
        use crate::waiting::{self, Copied, Next};
        let dir = bridge.store().dir();
        let kept = waiting::in_thread(dir, thread);
        if kept.is_empty() || crate::remote_recovery::running(bridge).is_err() {
            return;
        }
        let looks = {
            let mut all = self.looks.lock().unwrap_or_else(|e| e.into_inner());
            Arc::clone(all.entry(thread.to_string()).or_default())
        };
        let mut looks = match looks.try_lock() {
            Ok(looks) => looks,
            Err(TryLockError::WouldBlock) => return,
            Err(TryLockError::Poisoned(e)) => e.into_inner(),
        };
        let Ok(answered) = self.open_index(thread, |index| {
            kept.iter()
                .map(|e| {
                    let shown = index.asked.iter().rev().any(|a| a.id == e.id);
                    (index.answered.contains(&e.id), shown)
                })
                .collect::<Vec<_>>()
        }) else {
            return;
        };
        // A move hands the ticket a message joined to a replacement, whose copy names the same
        // folder, so it may still be answered there. A first message's copy is only for its own
        // agent.
        let followed: Vec<_> = (kept.iter())
            .map(|e| match e.first {
                true => None,
                false => crate::limit_move::ticket_route(bridge.store(), &e.project, &e.ticket),
            })
            .map(|route| route.map(|r| r.ticket))
            .collect();
        looks.asked.retain(|(project, ticket), _| {
            (kept.iter().zip(&followed))
                .any(|(e, to)| e.project == *project && to.as_ref().unwrap_or(&e.ticket) == ticket)
        });
        looks.early.retain(|id| kept.iter().any(|e| e.id == *id));
        // Messages that joined one ticket share one read of it.
        let mut statuses: HashMap<(String, String), Option<String>> = HashMap::new();
        let note = |e: &waiting::Entry, what: &str| {
            crate::report::record(&format!("waiting message {}: {what}", e.id));
        };
        for ((e, to), (answered, shown)) in kept.iter().zip(&followed).zip(answered) {
            let project = match bridge.store().get_project(&e.project) {
                Ok(project) => project,
                // Its project was removed from Yoke.
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    let _ = waiting::forget(dir, e);
                    continue;
                }
                Err(_) => continue,
            };
            let Ok(k) = bridge.kitchen_of(&project) else {
                continue;
            };
            // Its Mac didn't answer this poll.
            if unanswered.contains(&e.project) {
                continue;
            }
            let ticket = to.as_ref().unwrap_or(&e.ticket);
            let mut queued = false;
            let key = (e.project.clone(), ticket.clone());
            // A cancel took its copy away and then didn't go.
            if (self.uncancelled.lock().unwrap_or_else(|e| e.into_inner())).remove(&e.id) {
                looks.asked.remove(&key);
            }
            // A message is kept just before it is in the thread, where its copy waits for it: a
            // look in between doesn't make it wait for another.
            if e.own_ticket() && !shown {
                looks.early.insert(e.id.clone());
            } else if looks.early.remove(&e.id) {
                looks.asked.remove(&key);
            }
            let live = if answered {
                false
            } else {
                let status = match statuses.get(&key) {
                    Some(status) => status.clone(),
                    None => {
                        // Left as it is until the next look, so nothing is sent on an old answer.
                        if (looks.asked.get(&key))
                            .is_some_and(|last| now.saturating_sub(*last) < LOOK_MS)
                        {
                            continue;
                        }
                        looks.asked.insert(key.clone(), now);
                        match bridge.ticket_status(&k, ticket) {
                            Ok(status) => statuses.entry(key.clone()).or_insert(status).clone(),
                            Err(_) => {
                                // Cut short by Stop: due again at once after Resume.
                                if crate::remote_recovery::running(bridge).is_err() {
                                    looks.asked.remove(&key);
                                }
                                continue;
                            }
                        }
                    }
                };
                queued = status.as_deref() == Some(waiting::QUEUED);
                if e.first {
                    queued
                } else {
                    !waiting::is_over(status.as_deref())
                }
            };
            // Cancelled or sent again since this pass read it: the next one sees what it is now.
            let Some(e) = &waiting::current(dir, e) else {
                continue;
            };
            let over_for = if live {
                looks.over.remove(&e.id);
                looks.gone.remove(&e.id);
                0
            } else {
                now.saturating_sub(*looks.over.entry(e.id.clone()).or_insert(now))
            };
            let next = waiting::next(e, answered, live, over_for);
            let copies = e.own_ticket() && to.is_none() && queued && shown && e.copy != Copied::Yes;
            let clears = e.resent && e.copy != Copied::No && !queued;
            if next == Next::Wait && !copies && !clears {
                continue;
            }
            // Held until its file and what is kept are settled, so a cancel or Ask again never
            // falls between: one would be sent beside the other, or lose or leave its file. One
            // going on now is left to finish, and the next pass sees what it left.
            let Ok(Some(_turn)) = self.take_turn(thread, &e.id) else {
                looks.asked.remove(&key);
                continue;
            };
            let same = self.open_index(thread, |i| i.answered.contains(&e.id) == answered);
            if waiting::current(dir, e).is_none() || !same.unwrap_or(false) {
                continue;
            }
            if copies {
                // Stop may have been pressed while its ticket was looked up.
                if crate::remote_recovery::running(bridge).is_ok() {
                    bridge.copy_waiting(&k, e);
                }
                // Or while the copy was written: due again at once after Resume.
                if crate::remote_recovery::running(bridge).is_err() {
                    looks.asked.remove(&key);
                }
            } else if clears {
                match bridge.delete_waiting(&k, e) {
                    Ok(()) => drop(waiting::set_copied(dir, e, Copied::No)),
                    Err(err) => {
                        note(e, &format!("its copy stays: {err}"));
                        continue;
                    }
                }
            }
            match next {
                Next::Wait => continue,
                Next::Done => {
                    if let Err(err) = bridge.delete_waiting(&k, e) {
                        note(e, &format!("its answered file stays: {err}"));
                        continue;
                    }
                    let _ = waiting::forget(dir, e);
                }
                Next::Release => {
                    let _ = waiting::forget(dir, e);
                }
                Next::Resend => {
                    let Ok(events) = self.load(thread) else {
                        continue;
                    };
                    // Told that its agent is gone, the person may have sent it elsewhere.
                    if told_left(&events, &e.id) {
                        if let Err(err) = bridge.delete_waiting(&k, e) {
                            note(e, &format!("its file stays: {err}"));
                            continue;
                        }
                        let _ = waiting::forget(dir, e);
                        looks.over.remove(&e.id);
                        looks.gone.remove(&e.id);
                        continue;
                    }
                    // Saved as going again before it is, both here and in the thread, so a restart
                    // in between never sends a third: neither this pass nor Yoke's own retries.
                    let earlier = super::deliver::handoff_of(&events, &e.id);
                    let attempt = earlier.map_or(1, |h| h.attempt) + 1;
                    let went_with = ticket_of(&events, &e.id).map(str::to_owned);
                    let recorded = |done: std::io::Result<()>| {
                        if let Err(err) = &done {
                            note(e, &format!("its delivery wasn't recorded: {err}"));
                        }
                        done.is_ok()
                    };
                    let line = |state, ticket| {
                        let line = super::deliver::delivery(&e.id, attempt, state, ticket);
                        recorded(self.note(thread, &[line]))
                    };
                    let sending = waiting::Entry {
                        resent: true,
                        ..e.clone()
                    };
                    if let Err(err) = waiting::keep(dir, sending) {
                        note(e, &format!("not sent again, that couldn't be kept: {err}"));
                        continue;
                    }
                    let back = |e: &waiting::Entry| {
                        if let Err(err) = waiting::keep(dir, e.clone()) {
                            note(e, &format!("not sent again, and not kept to be: {err}"));
                        }
                    };
                    let restore = || {
                        let state = earlier.map_or(Delivered::Queued, |h| h.state);
                        let ticket = went_with.clone();
                        recorded(self.restore(thread, &e.id, attempt, state, ticket));
                    };
                    if !line(Delivered::Sending, None) {
                        back(e);
                        continue;
                    }
                    let mut may_have_gone = true;
                    // Its file goes first, so the agent never has two copies to answer.
                    if let Err(err) = bridge.delete_waiting(&k, e) {
                        note(
                            e,
                            &format!("not sent again, its file couldn't be removed: {err}"),
                        );
                        restore();
                        back(e);
                        continue;
                    }
                    let replacement = crate::limit_move::replacement(
                        bridge.store(),
                        &e.project,
                        &e.agent,
                        Some(&e.ticket),
                        e.at,
                    );
                    let again = (replacement.as_deref())
                        .map_or_else(|| e.clone(), |agent| e.for_replacement(agent));
                    let ticket = match bridge.resend_waiting(&project, &again) {
                        Ok(ticket) => ticket,
                        // Not queued: kept as it was, to go again at the next look at its ticket.
                        Err(err @ (BridgeError::NotDelivered(_) | BridgeError::Unreachable(_))) => {
                            note(e, &format!("not sent again yet: {err}"));
                            restore();
                            back(e);
                            // A move under way names its replacement well before this. The next
                            // look finds the note and stops trying.
                            if crate::bridge::unknown_cook(&err) {
                                let since = *looks.gone.entry(e.id.clone()).or_insert(now);
                                if now.saturating_sub(since.max(looks.stopped)) >= PICKUP_MS {
                                    if let Err(err) = self.say_agent_left(
                                        thread,
                                        &e.id,
                                        replacement.as_deref(),
                                        now,
                                    ) {
                                        note(e, &format!("its person wasn't told: {err}"));
                                    }
                                }
                            }
                            continue;
                        }
                        // Cut off by a Stop, it may have arrived. The ticket it joined can count
                        // as delivered, so Yoke's own retry could be only a reminder of words its
                        // agent never got: it stays kept, to go again whole.
                        Err(BridgeError::Unconfirmed(err))
                            if crate::remote_recovery::running(bridge).is_err() =>
                        {
                            note(e, &format!("cut off by Stop, to be sent again: {err}"));
                            restore();
                            let mut again = e.clone();
                            if !again.body.starts_with(MAYBE_SENT) {
                                again.body = format!("{MAYBE_SENT}\n\n{}", e.body);
                            }
                            back(&again);
                            continue;
                        }
                        // It may have been queued, so it isn't sent a second time. One the swarm
                        // refused wasn't, and is left to Yoke's own retries.
                        Err(err) => {
                            may_have_gone = matches!(
                                err,
                                BridgeError::Unconfirmed(_) | BridgeError::Timeout(_)
                            );
                            note(e, &format!("sent again, unconfirmed: {err}"));
                            None
                        }
                    };
                    super::deliver::step("waiting resent");
                    match &ticket {
                        Some(_) => _ = line(Delivered::Queued, ticket.clone()),
                        None => restore(),
                    }
                    // Its agent may have read the file it joined with, or got a copy nothing
                    // confirmed, so any later one has to say so.
                    self.may_have_arrived(thread, &e.id);
                    if may_have_gone {
                        if let Err(err) = self.sent_from_list(thread, &e.id, ticket.clone(), now) {
                            note(e, &format!("the thread doesn't say it went again: {err}"));
                        }
                    }
                    let again = waiting::Entry {
                        ticket: ticket.unwrap_or_else(|| e.ticket.clone()),
                        resent: true,
                        ..again
                    };
                    if let Err(err) = waiting::keep(dir, again) {
                        note(e, &format!("sent again, not kept: {err}"));
                    }
                }
            }
            looks.over.remove(&e.id);
            looks.gone.remove(&e.id);
        }
    }

    /// Tells the person that the agent kept message `id` is for, `replacement` when it was
    /// replaced, has left. The ticket it joined may
    /// have ended well, so the pickup check has nothing to say about it.
    pub(super) fn say_agent_left(
        &self,
        thread: &str,
        id: &str,
        replacement: Option<&str>,
        now: u64,
    ) -> Result<()> {
        let _write = self.write.lock().unwrap_or_else(|e| e.into_inner());
        // Asked again, it can lose another agent: each note is its own line.
        let line = format!("{AGENT_LEFT}{now}-");
        self.line_about(thread, id, replacement, now, &line, |agent, message, _| {
            format!("{NEEDS_ANSWER}\n{agent} {LEFT}, so it isn't working on {message}. Send it to another agent.")
        })
    }

    /// Whether a person's message kept for `cook` of `project`'s swarm ([`crate::waiting`]), or for
    /// the agent it replaced, still waits for its answer, sent from this project or another that
    /// shares the swarm. The swarm shows no ticket for one that joined another, so an agent it
    /// calls idle can hold one. Asked after the swarm says the agent is idle: a message joins only
    /// a queued ticket, so none can join after that. What is kept can outlast the wait, since only
    /// a poll clears it, so the thread says whether it is over; so does its age, once Yoke no
    /// longer looks for a reply.
    pub(crate) fn holds_message(
        &self,
        bridge: &KitchenBridge,
        project: &Project,
        cook: &str,
    ) -> bool {
        let kept = match crate::waiting::all(bridge.store().dir()) {
            Ok(kept) => kept,
            Err(e) => {
                // Every look at an idle agent comes here, so it is said once.
                static SAID: std::sync::Once = std::sync::Once::new();
                SAID.call_once(|| {
                    crate::report::record(&format!(
                        "waiting messages can't be read, so no idle agent is retired: {e}"
                    ))
                });
                return true;
            }
        };
        let now = now_ms();
        let waits = |e: &crate::waiting::Entry| {
            self.open_index(&e.thread, |index| {
                let asked = index.asked.iter().find(|m| m.id == e.id);
                let at = asked.map_or(e.at, |m| m.at);
                !index.answered.contains(&e.id) && now.saturating_sub(at) < POLL_FOR_MS
            })
            // Its thread can't be read, so only its age says whether it is over.
            .unwrap_or_else(|_| now.saturating_sub(e.at) < POLL_FOR_MS)
        };
        // Until it is sent again, one whose agent was replaced is kept under the old name.
        let has = |e: &crate::waiting::Entry| {
            let (store, ticket) = (bridge.store(), Some(e.ticket.as_str()));
            crate::limit_move::replacement(store, &e.project, &e.agent, ticket, e.at)
                .map_or(e.agent == cook, |agent| agent == cook)
        };
        (kept.iter()).any(|e| has(e) && waits(e) && in_swarm_of(bridge, project, &e.project))
    }

    /// Adds the note that message `m` isn't known to be picked up: for the person to act on when a
    /// person sent it, and only a line in the agent-to-agent log when an agent did.
    fn not_picked_up(
        &self,
        thread: &str,
        m: &Waiting,
        now: u64,
        why: Why,
        over: bool,
    ) -> Result<()> {
        let (id, label) = if over {
            // Its agent may have started on it before the ticket ended.
            (CUT_SHORT, "")
        } else {
            (NOT_PICKED_UP, "Not picked up: ")
        };
        self.pickup_line(thread, m, now, id, |agent, message, from_agent| {
            // Yoke has no screen of a session.
            let screen = match m.session {
                Some(_) => format!("Check {agent}'s session."),
                None => format!("Check {agent}'s live screen."),
            };
            let text = match why {
                Why::Idle => format!("{label}{agent} isn't working on {message}. {screen}"),
                Why::Busy => format!("{label}{agent} is busy and hasn't started on {message}. {screen}"),
                Why::Held(held) => format!("{label}{agent} is {held}, so it isn't working on {message}. {screen}"),
                Why::Limit(None) => format!("{label}{agent} is paused on a usage limit, so it isn't working on {message}."),
                Why::Limit(Some(says)) => format!("{label}{agent} is paused on a usage limit, so it isn't working on {message}. The limit says: {says}."),
                Why::Left => format!("{label}{agent} {LEFT}, so it isn't working on {message}. Send it to another agent."),
                Why::InInbox => format!("{label}{message} is still in {agent}'s inbox. {screen}"),
                Why::Disconnected => format!("{label}{agent} was disconnected with {message} still in its inbox. Send it to another agent."),
                Why::Unclear => format!("Can't tell whether {agent} picked up {message}. {screen}"),
            };
            if from_agent {
                text
            } else {
                format!("{NEEDS_ANSWER}\n{text}")
            }
        })
    }

    /// Records that message `id` went again from the waiting list as `ticket`, which its delivery
    /// line says too. With none, nothing confirmed that it went, and the ticket it had still counts.
    /// This line also starts the wait for Yoke's next retry over, tells a later copy, after a
    /// restart, to say the message may have reached its agent before, and is what the audit log
    /// calls sent again.
    fn sent_from_list(
        &self,
        thread: &str,
        id: &str,
        ticket: Option<String>,
        now: u64,
    ) -> Result<()> {
        let _write = self.write.lock().unwrap_or_else(|e| e.into_inner());
        self.append(
            thread,
            &[Event::AskedAgain {
                id: id.into(),
                at: now,
                resent: true,
                ticket,
                retry: Some(FROM_LIST),
                author: ask_again::yoke(),
            }],
        )?;
        Ok(())
    }

    /// Adds Yoke's line about message `m`, in the words `say` gives for its agent, the message
    /// and whether an agent sent it.
    /// It is addressed to the agent that sent the message, or else to the person reading.
    fn pickup_line(
        &self,
        thread: &str,
        m: &Waiting,
        now: u64,
        id: &str,
        say: impl FnOnce(&str, &str, bool) -> String,
    ) -> Result<()> {
        let _write = self.write.lock().unwrap_or_else(|e| e.into_inner());
        // Cancelled, or noted by another process, since the swarm was asked.
        let still = self.open_index(thread, |index| index.waiting(now))?;
        if !still.iter().any(|w| w.id == m.id && w.noted == m.noted) {
            return Ok(());
        }
        self.line_about(thread, &m.id, m.replacement.as_deref(), now, id, say)
    }

    /// Adds Yoke's line about message `about_id`, which `replacement` has if its agent was
    /// replaced, in the words `say` gives as for [`Self::pickup_line`]. The caller holds the write
    /// lock.
    fn line_about(
        &self,
        thread: &str,
        about_id: &str,
        replacement: Option<&str>,
        now: u64,
        id: &str,
        say: impl FnOnce(&str, &str, bool) -> String,
    ) -> Result<()> {
        let events = self.load(thread)?;
        let about = events.iter().find_map(|e| match e {
            Event::Sent {
                id,
                text,
                label,
                author,
                ..
            } if *id == about_id => {
                let text = imessage_words(text);
                let peer = AgentPeer {
                    name: "you".into(),
                    project: thread.into(),
                    mac: None,
                    session: false,
                    person: false,
                };
                let whose = match (author.role, author.name.as_str()) {
                    (Role::Host, _) => "your message".into(),
                    (_, "") => "an invited person's message".into(),
                    (_, name) => format!("{name}'s message"),
                };
                Some((label, whose, text, peer, false))
            }
            Event::AgentChat {
                id, from, to, text, ..
            } if *id == about_id => {
                let whose = format!("{}'s request", from.name);
                Some((&to.name, whose, text.as_str(), from.clone(), !from.person))
            }
            _ => None,
        });
        let Some((agent, whose, text, to, from_agent)) = about else {
            return Ok(());
        };
        let cut = if text.chars().nth(NAME_MAX).is_some() {
            "…"
        } else {
            ""
        };
        let message = format!("{whose} “{}{cut}”", display_name(text));
        self.append(
            thread,
            &[Event::AgentChat {
                id: format!("{id}{about_id}"),
                at: now,
                from: AgentPeer {
                    name: "Yoke".into(),
                    project: thread.into(),
                    mac: None,
                    session: false,
                    person: false,
                },
                to,
                text: say(replacement.unwrap_or(agent), &message, from_agent),
                file: None,
                reply_to: Some(about_id.into()),
                // The message still waits for its answer.
                is_final: false,
                request_hash: None,
                activity: None,
                observed: None,
                resend_of: None,
                thread: None,
            }],
        )?;
        Ok(())
    }
}

/// Marks a line as waiting on the person (`NEEDS_ANSWER_MARKER` in src/thread.ts).
const NEEDS_ANSWER: &str = "<!-- yoke:needs-answer -->";

/// `note` as a text to the person's phone, when it is Yoke's own line in `thread`, needs them, and
/// is the last word on the message it's about (as `waitingAsks` in src/thread.ts has it). What that
/// message said stays in Yoke.
pub(crate) fn phone_text(thread: &str, events: &[Event], note: &Event) -> Option<String> {
    // Only Yoke's own lines about a message name no file. An agent can be called Yoke too.
    let Event::AgentChat {
        id,
        from,
        text,
        reply_to: Some(about),
        file: None,
        activity: None,
        ..
    } = note
    else {
        return None;
    };
    let text = text.strip_prefix(NEEDS_ANSWER)?.trim_start();
    let last = events.iter().rev().find(|e| match e {
        Event::Reply { id, .. }
        | Event::Cancelled { id, .. }
        | Event::AgentChat {
            reply_to: Some(id), ..
        } => id == about,
        _ => false,
    });
    if from.name != "Yoke"
        || from.project != thread
        || from.mac.is_some()
        || !matches!(last, Some(Event::AgentChat { id: last, .. }) if last == id)
    {
        return None;
    }
    Some(match text.split_once(" “") {
        Some((before, quoted)) => {
            let after = quoted.rsplit_once('”').map_or("", |(_, after)| after);
            format!("{before}{after}")
        }
        None => text.into(),
    })
}

/// Whether `agent` is still in the turn `ticket` started, as its swarm has it. Over only when that
/// is known: an agent that is busy, held or can't be read may be on it still. `ticket` is none when
/// the swarm never said which it was.
pub(super) fn turn_of(
    bridge: &KitchenBridge,
    project: &Project,
    agent: &str,
    ticket: Option<&str>,
) -> crate::instant::steps::Turn {
    use crate::instant::steps::Turn;
    let read = record(
        bridge,
        project,
        ticket.map(String::from).into_iter().collect(),
    );
    let record = match read {
        // No ticket to ask about, or none it still has. The roster says less, and is small.
        Ok(record) if record.agents.is_empty() => return turn_in_roster(bridge, project, agent),
        Ok(record) => record,
        Err(_) => return Turn::Unknown,
    };
    let status = (record.tickets.iter())
        .find(|t| Some(t.id.as_str()) == ticket)
        .map(|t| t.status.as_str());
    let Some(a) = record
        .agents
        .iter()
        .map(|v| &v.agent)
        .find(|a| a.name == agent)
    else {
        // It left the swarm, and its turn with it.
        return Turn::Over;
    };
    let resting = a.active.is_none() && !a.busy && a.blocked.is_none();
    match status {
        Some("queued" | "delivering") => Turn::Unknown,
        Some("delivered") if a.blocked.is_none() && a.paused.is_none() => Turn::Running,
        Some("paused" | "failed" | "interrupted") => Turn::Over,
        // The lead's ticket completes as its turn starts.
        Some("completed") if agent != crate::bridge::CHIEF_OF_STAFF => Turn::Over,
        _ if resting => Turn::Over,
        _ => Turn::Unknown,
    }
}

/// [`turn_of`] with no ticket to go by: over once the agent has nothing in hand.
fn turn_in_roster(
    bridge: &KitchenBridge,
    project: &Project,
    agent: &str,
) -> crate::instant::steps::Turn {
    use crate::instant::steps::Turn;
    let Ok(roster) = bridge.status(project) else {
        return Turn::Unknown;
    };
    let resting = |a: &crate::bridge::AgentState| {
        a.active.is_none() && a.blocked.is_none() && (a.state == "idle" || a.paused.is_some())
    };
    match roster.agents.iter().find(|a| a.name == agent) {
        None if !roster.agents.is_empty() => Turn::Over,
        Some(a) if resting(a) => Turn::Over,
        _ => Turn::Unknown,
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::store::LOCAL;
    use std::os::unix::fs::PermissionsExt;

    const MINUTE: u64 = 60_000;

    /// A thread whose project AP leads, in a swarm that answers `status` from a file the test
    /// rewrites. Like the real runtime, it refuses a read that names a ticket it doesn't have.
    pub(crate) struct Swarm {
        pub(crate) rig: Rig,
        pub(crate) project: Project,
        pub(crate) threads: Threads,
        /// When the first message was sent.
        pub(crate) sent: u64,
    }

    impl Swarm {
        pub(crate) fn on(host: &str) -> Swarm {
            let rig = Rig::new();
            let script = rig.dir.path().join("kitchen");
            let text = fs::read_to_string(&script).unwrap();
            let dir = rig.dir.path().display();
            let live = text.replace(
                "  status) ",
                &format!(
                    r#"  status)
    [ -e {dir}/on-status ] && sh {dir}/on-status
    [ -e {dir}/status-fails ] && {{ cat {dir}/status-fails >&2; exit 1; }}
    ids=; for a; do [ "$ids" = next ] && ids=$a; [ "$a" = --tickets ] && ids=next; done
    for id in $(echo "$ids" | tr , ' '); do
      grep -q "\"id\":\"$id\"" {dir}/status.json || {{ echo "ERR_KITCHEN No ticket with ID $id in this kitchen. Run \`kitchen status --full\` to find ticket IDs." >&2; exit 1; }}
    done
    exec cat {dir}/status.json; "#
                ),
            );
            assert_ne!(live, text);
            fs::write(&script, live).unwrap();
            let project = rig.project(host, "k", "/");
            let project = rig.bridge.store().set_chief(&project.id, "AP").unwrap();
            let threads = Threads::new(rig.bridge.store().dir());
            let swarm = Swarm {
                rig,
                project,
                threads,
                sent: now_ms() - 60 * MINUTE,
            };
            swarm.says(&[], &[]);
            swarm
        }

        /// What `status` prints: each agent as (name, its fields), each ticket as (id, agent, status).
        pub(crate) fn says(
            &self,
            agents: &[(&str, serde_json::Value)],
            tickets: &[(&str, &str, &str)],
        ) {
            let agents: Vec<_> = agents
                .iter()
                .map(|(name, fields)| {
                    let mut agent = serde_json::json!({"name": name, "role": name, "ready": true,
                        "busy": false, "active": null, "blocked": null, "paused": null});
                    for (key, value) in fields.as_object().unwrap() {
                        agent[key] = value.clone();
                    }
                    serde_json::json!({"name": name, "agent": agent, "alive": true,
                        "delivering_seconds": null})
                })
                .collect();
            let tickets: Vec<_> = tickets
                .iter()
                .map(|(id, cook, status)| {
                    serde_json::json!({"id": id, "full_id": id, "cook": cook, "status": status,
                        "text": "x", "from": null, "origin": null, "reply_to": null, "queued_at": 1})
                })
                .collect();
            let status = serde_json::json!({"kitchen_id": "i1", "agents": agents,
                "tickets": tickets, "reports": []});
            fs::write(self.rig.dir.path().join("status.json"), status.to_string()).unwrap();
        }

        pub(crate) fn unreadable(&self, yes: bool) {
            let path = self.rig.dir.path().join("status-fails");
            if yes {
                fs::write(path, "supervisor did not answer").unwrap();
            } else {
                fs::remove_file(path).unwrap();
            }
        }

        pub(crate) fn add(&self, event: Event) {
            self.threads.append(&self.project.id, &[event]).unwrap();
        }

        /// The person's message `id`, which the swarm holds as `ticket`.
        pub(crate) fn message(&self, id: &str, ticket: &str) {
            self.message_to(&self.project, id, ticket);
        }

        fn message_to(&self, to: &Project, id: &str, ticket: &str) {
            self.sent_to(to, id, ticket, false);
        }

        /// Yoke's own setup message `id` for a switch the host turned, held as `ticket`.
        fn setup(&self, id: &str, ticket: &str) {
            self.sent_to(&self.project, id, ticket, true);
        }

        fn sent_to(&self, to: &Project, id: &str, ticket: &str, unwatched: bool) {
            self.add(Event::Sent {
                id: id.into(),
                at: self.sent,
                text: "Fix the login page".into(),
                to: to.id.clone(),
                label: "AP".into(),
                cook: None,
                context: None,
                author: Author::default(),
                ticket: Some(ticket.into()),
                group_id: None,
                unwatched,
            });
        }

        /// AP's request `id` to the connected session Dragon, left in its inbox when its Mac is up.
        fn ask_session(&self, id: &str) {
            let peer = |name: &str, session: bool| AgentPeer {
                name: name.into(),
                project: self.project.id.clone(),
                mac: None,
                session,
                person: false,
            };
            let request = Event::AgentChat {
                id: id.into(),
                at: self.sent,
                from: peer("AP", false),
                to: peer("Dragon", true),
                text: "@Dragon Review the relay".into(),
                file: Some(format!("{id}.md")),
                reply_to: None,
                is_final: false,
                request_hash: Some("h".into()),
                activity: None,
                observed: None,
                resend_of: None,
                thread: None,
            };
            self.connect_dragon(true);
            if self.project.kitchen.host != "down" {
                let message = request.clone().try_into().unwrap();
                crate::session_inbox::leave_request(&self.rig.bridge, &self.project, &message)
                    .unwrap();
            }
            crate::store::write_json(&self.threads.dispatch_path(id), &true).unwrap();
            self.add(request);
        }

        fn connect_dragon(&self, yes: bool) {
            let dragon = serde_json::json!([{"name": "Dragon", "by": "Ana", "at": 1}]);
            let list = if yes { dragon } else { serde_json::json!([]) };
            let file = self.rig.bridge.store().dir().join("session-members.json");
            crate::store::write_json(&file, &serde_json::json!({ &self.project.id: list }))
                .unwrap();
        }

        /// Dragon takes request `id`.
        fn session_takes(&self, id: &str) {
            let file = format!("{id}.json");
            crate::session_inbox::tests::take(&self.rig, &self.project, "Dragon", &file);
        }

        /// Looks `seconds` after the first message was sent.
        fn look(&self, seconds: u64) {
            self.look_unanswered(seconds, &HashSet::new());
        }

        fn look_unanswered(&self, seconds: u64, unanswered: &HashSet<String>) {
            self.threads
                .check_picked_up(
                    &self.rig.bridge,
                    &self.project.id,
                    unanswered,
                    self.sent + seconds * 1000,
                )
                .unwrap();
        }

        /// A look every 30 s from `from` through `to` seconds after the message was sent.
        pub(crate) fn looks(&self, from: u64, to: u64) {
            (from..=to).step_by(30).for_each(|s| self.look(s));
        }

        fn restart(&mut self) {
            self.threads = Threads::new(self.rig.bridge.store().dir());
        }

        /// The text of each line Yoke itself added, oldest first.
        pub(crate) fn notes(&self) -> Vec<String> {
            self.threads
                .load(&self.project.id)
                .unwrap()
                .into_iter()
                .filter_map(|e| match e {
                    Event::AgentChat { from, text, .. } if from.name == "Yoke" => Some(text),
                    _ => None,
                })
                .collect()
        }

        fn status_reads(&self) -> usize {
            self.rig.calls().iter().filter(|c| c[0] == "status").count()
        }
    }

    pub(crate) fn idle() -> serde_json::Value {
        serde_json::json!({})
    }
    fn paused() -> serde_json::Value {
        serde_json::json!({"paused": "authentication_failed: Please run /login"})
    }
    fn blocked() -> serde_json::Value {
        serde_json::json!({"blocked": {"id": "b", "reason": "Needs approval: Bash", "since": 1, "reported": true}})
    }

    #[test]
    fn a_requeued_message_waits_for_the_replacement_and_cancels_to_it() {
        let s = Swarm::on(LOCAL);
        s.add(Event::Sent {
            id: "m1".into(),
            at: s.sent,
            text: "Fix the login page".into(),
            to: s.project.id.clone(),
            label: "eng".into(),
            cook: Some("eng".into()),
            context: None,
            author: Author::default(),
            ticket: Some("t1".into()),
            group_id: None,
            unwatched: false,
        });
        s.says(&[("eng", idle())], &[("t1", "eng", "delivered")]);
        s.look(270);
        assert_eq!(s.status_reads(), 1);

        crate::limit_move::record_ticket_move(
            s.rig.bridge.store(),
            &s.project.id,
            "t1",
            crate::limit_move::TicketRoute {
                ticket: "t2".into(),
                cook: "eng-moved".into(),
                at: s.sent + 6 * MINUTE,
            },
        )
        .unwrap();
        s.says(
            &[("eng-moved", idle())],
            &[("t1", "eng", "interrupted"), ("t2", "eng-moved", "queued")],
        );
        s.looks(360, 630);
        assert!(s.notes().is_empty());
        s.look(660);
        let notes = s.notes();
        assert_eq!(notes.len(), 1);
        assert!(notes[0].contains("eng-moved isn't working"), "{notes:?}");
        s.threads
            .cancel(&s.rig.bridge, &s.project.id, "m1")
            .unwrap();
        let calls = s.rig.calls();
        let notice = calls.last().unwrap().last().unwrap();
        assert!(notice.contains("to your cook eng-moved"), "{notice}");
    }

    fn from_imessage(words: &str) -> String {
        let from = FromImessage {
            chat: "c1".into(),
            message: "i1".into(),
            sent: None,
        };
        imessage_text(&from, words)
    }

    #[test]
    fn a_note_that_an_imessage_waits_quotes_its_words_without_the_mark_and_stays_with_the_host() {
        let s = Swarm::on(LOCAL);
        s.add(Event::Sent {
            id: "m1".into(),
            at: s.sent,
            text: from_imessage("Book the clinic"),
            to: s.project.id.clone(),
            label: "AP".into(),
            cook: None,
            context: None,
            author: Author::default(),
            ticket: Some("t1".into()),
            group_id: None,
            unwatched: false,
        });
        s.says(&[("sous", idle())], &[("t1", "sous", "queued")]);
        s.looks(0, 330);
        let events = s.threads.load(&s.project.id).unwrap();
        let note = events.last().unwrap();
        assert!(
            matches!(note, Event::AgentChat { text, .. } if text.contains("“Book the clinic”")),
            "{note:?}"
        );
        assert!(host_only(note, &private_ids(&events)));
        assert!(!host_only(note, &Default::default()));
    }

    #[test]
    fn a_message_left_waiting_by_an_idle_agent_is_called_out_once_after_five_minutes() {
        for host in [LOCAL, "box"] {
            let mut s = Swarm::on(host);
            s.message("m1", "t1");
            s.says(&[("sous", idle())], &[("t1", "sous", "queued")]);
            s.looks(0, 299);
            assert_eq!(s.notes(), Vec::<String>::new(), "{host}");
            s.looks(300, 600);
            s.restart();
            s.looks(630, 900);
            let events = s.threads.load(&s.project.id).unwrap();
            let [Event::Sent { .. }, Event::AgentChat {
                at,
                from,
                to,
                text,
                reply_to,
                is_final,
                ..
            }] = &events[..]
            else {
                panic!("one message and one note on {host}: {events:?}")
            };
            assert_eq!(
                (from.name.as_str(), to.name.as_str(), reply_to.as_deref()),
                ("Yoke", "you", Some("m1"))
            );
            assert!((s.sent + 5 * MINUTE..s.sent + 6 * MINUTE).contains(at));
            assert!(text.starts_with("<!-- yoke:needs-answer -->\nNot picked up: AP"));
            assert!(text.contains("“Fix the login page”"), "{text}");
            assert_eq!(crate::preamble::kitchen_words(text), Vec::<String>::new());
            // The message still waits for its answer.
            assert!(!is_final);
        }
    }

    #[test]
    fn a_message_behind_other_work_is_left_alone_until_that_work_is_five_minutes_past() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t1");
        let other = serde_json::json!({"busy": true, "active": "t0"});
        s.says(&[("basil", other)], &[("t1", "basil", "queued")]);
        s.looks(270, 2400);
        s.says(&[("basil", idle())], &[("t1", "basil", "queued")]);
        s.looks(2430, 2670);
        assert_eq!(s.notes(), Vec::<String>::new());
        s.looks(2700, 2730);
        assert_eq!(s.notes().len(), 1);
    }

    #[test]
    fn a_message_waiting_on_an_agent_busy_with_no_ticket_is_called_out_after_five_minutes() {
        // The lead agent's turns name no ticket, and its turns for cooks' reports and other
        // prompts can follow one another for hours, or the swarm can go on showing it busy when it
        // isn't. Either way the message has waited, so the five minutes count from when it was sent.
        for cook in ["sous", "basil"] {
            let s = Swarm::on(LOCAL);
            s.message("m1", "t1");
            s.says(
                &[(cook, serde_json::json!({"busy": true}))],
                &[("t1", cook, "queued")],
            );
            s.looks(270, 299);
            assert_eq!(s.notes(), Vec::<String>::new(), "{cook}");
            s.looks(300, 900);
            let notes = s.notes();
            assert_eq!(notes.len(), 1, "{cook}: {notes:?}");
            assert!(
                notes[0].starts_with(
                    "<!-- yoke:needs-answer -->\nNot picked up: AP is busy and hasn't started on your message “Fix the login page”"
                ),
                "{cook}: {notes:?}"
            );
            assert_eq!(
                crate::preamble::kitchen_words(&notes[0]),
                Vec::<String>::new()
            );
            // Once the agent gets to it, the note is taken back.
            s.says(
                &[(cook, serde_json::json!({"busy": true}))],
                &[("t1", cook, "completed")],
            );
            s.looks(930, 960);
            let notes = s.notes();
            assert_eq!(notes.len(), 2, "{cook}: {notes:?}");
            assert!(
                notes[1].starts_with("AP has now picked up your message"),
                "{notes:?}"
            );
        }
    }

    #[test]
    fn one_look_between_two_tickets_is_not_taken_for_a_stuck_message() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t1");
        // The work ahead ended a moment ago and the message goes out next.
        s.says(&[("basil", idle())], &[("t1", "basil", "queued")]);
        s.look(400);
        s.says(
            &[("basil", serde_json::json!({"busy": true, "active": "t1"}))],
            &[("t1", "basil", "delivered")],
        );
        s.looks(430, 900);
        assert_eq!(s.notes(), Vec::<String>::new());
    }

    #[test]
    fn an_agent_paused_on_a_usage_limit_is_called_out_with_the_limit_s_words() {
        let weekly = "You've hit your weekly limit · resets Dec 22 at 8pm (America/Los_Angeles)";
        for (agent, status, says) in [
            (
                serde_json::json!({"paused": format!("rate_limit: {weekly}")}),
                "queued",
                format!("Not picked up: AP is paused on a usage limit, so it isn't working on your message “Fix the login page”. The limit says: {weekly}."),
            ),
            (
                serde_json::json!({"paused": format!("rate_limit: {weekly}")}),
                "completed",
                format!("AP is paused on a usage limit, so it isn't working on your message “Fix the login page”. The limit says: {weekly}."),
            ),
            // A reason that is only JSON, or that doesn't lead with the limit's type, has no words
            // to quote: whatever follows its first colon could be anything.
            (
                serde_json::json!({"paused": {"kind": "rate_limit"}}),
                "queued",
                "Not picked up: AP is paused on a usage limit, so it isn't working on your message “Fix the login page”.".to_string(),
            ),
            (
                serde_json::json!({"paused": "API Error: 429 {\"type\":\"rate_limit\"} resets 8:00pm"}),
                "queued",
                "Not picked up: AP is paused on a usage limit, so it isn't working on your message “Fix the login page”.".to_string(),
            ),
            // Only the first line, its spaces collapsed, and no more than 200 characters of it.
            (
                serde_json::json!({"paused": format!("rate_limit:\n  resets   8:00pm.\n{}", "trace ".repeat(50))}),
                "queued",
                "Not picked up: AP is paused on a usage limit, so it isn't working on your message “Fix the login page”. The limit says: resets 8:00pm.".to_string(),
            ),
            (
                serde_json::json!({"paused": format!("rate_limit: {}", "x".repeat(300))}),
                "queued",
                format!("Not picked up: AP is paused on a usage limit, so it isn't working on your message “Fix the login page”. The limit says: {}….", "x".repeat(200)),
            ),
            (
                serde_json::json!({"paused": "rate_limit: ..."}),
                "queued",
                "Not picked up: AP is paused on a usage limit, so it isn't working on your message “Fix the login page”.".to_string(),
            ),
            // Any other pause, as text or JSON, is only a pause.
            (
                serde_json::json!({"paused": {"kind": "authentication_failed"}}),
                "queued",
                "Not picked up: AP is paused, so it isn't working on your message “Fix the login page”. Check AP's live screen.".to_string(),
            ),
        ] {
            let s = Swarm::on(LOCAL);
            s.message("m1", "t1");
            s.says(&[("sous", agent)], &[("t1", "sous", status)]);
            s.looks(270, 600);
            let notes = s.notes();
            assert_eq!(
                notes,
                vec![format!("<!-- yoke:needs-answer -->\n{says}")],
                "{status}"
            );
            assert_eq!(
                crate::preamble::kitchen_words(&notes[0]),
                Vec::<String>::new()
            );
        }
    }

    #[test]
    fn a_held_agent_is_called_out_whatever_became_of_the_ticket() {
        let on_another =
            serde_json::json!({"busy": true, "active": "t0", "blocked": blocked()["blocked"]});
        for (cook, agent, status, says) in [
            ("sous", paused(), "queued", "Not picked up: AP is paused"),
            ("basil", blocked(), "queued", "Not picked up: AP is blocked"),
            (
                "basil",
                on_another,
                "queued",
                "Not picked up: AP is blocked",
            ),
            // The lead agent's ticket is over once its turn starts, so a turn that fails at once,
            // as a signed-out one does, shows only as the pause. One that failed later looks the
            // same, so the note can't say the message wasn't picked up.
            ("sous", paused(), "completed", "AP is paused"),
            ("basil", paused(), "paused", "AP is paused"),
            ("basil", paused(), "failed", "AP is paused"),
        ] {
            let s = Swarm::on(LOCAL);
            s.message("m1", "t1");
            s.says(&[(cook, agent)], &[("t1", cook, status)]);
            s.looks(270, 600);
            let notes = s.notes();
            assert_eq!(notes.len(), 1, "{cook} {status}: {notes:?}");
            let says =
                format!("<!-- yoke:needs-answer -->\n{says}, so it isn't working on your message");
            assert!(notes[0].starts_with(&says), "{cook} {status}: {notes:?}");
            assert_eq!(
                crate::preamble::kitchen_words(&notes[0]),
                Vec::<String>::new()
            );
        }
    }

    #[test]
    fn a_message_handed_over_again_and_again_counts_as_waiting() {
        // An agent at a sign-in screen never takes the ticket: it goes back to the queue every
        // two minutes, and in between the agent looks busy, with that same ticket.
        let s = Swarm::on(LOCAL);
        s.message("m1", "t1");
        for seconds in (270..=330).step_by(30) {
            if seconds == 300 {
                s.says(&[("sous", idle())], &[("t1", "sous", "queued")]);
            } else {
                s.says(
                    &[("sous", serde_json::json!({"busy": true, "active": "t1"}))],
                    &[("t1", "sous", "delivering")],
                );
            }
            s.look(seconds);
        }
        assert_eq!(s.notes().len(), 1);
    }

    #[test]
    fn a_message_its_agent_took_up_is_not_looked_up_again() {
        for (cook, agent, status) in [
            ("sous", serde_json::json!({"busy": true}), "completed"),
            ("sous", idle(), "completed"),
            (
                "basil",
                serde_json::json!({"busy": true, "active": "t1"}),
                "delivered",
            ),
            // Waiting for an approval in the middle of it: it was picked up.
            (
                "basil",
                serde_json::json!({"busy": true, "active": "t1", "blocked": blocked()["blocked"]}),
                "delivered",
            ),
            ("basil", paused(), "completed"),
        ] {
            let s = Swarm::on(LOCAL);
            s.message("m1", "t1");
            s.says(&[(cook, agent)], &[("t1", cook, status)]);
            s.looks(270, 1200);
            assert_eq!(s.notes(), Vec::<String>::new(), "{cook} {status}");
            assert_eq!(s.status_reads(), 1, "{cook} {status}");
        }
    }

    #[test]
    fn a_reply_of_any_kind_shows_the_message_was_picked_up() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t1");
        s.says(&[("sous", paused())], &[("t1", "sous", "completed")]);
        s.add(Event::Reply {
            id: "m1".into(),
            at: s.sent + MINUTE,
            file: "m1.1.md".into(),
            seq: Some(1),
            is_final: false,
            from: None,
            text: "On it".into(),
        });
        s.looks(270, 900);
        assert_eq!((s.notes().len(), s.status_reads()), (0, 0));
    }

    #[test]
    fn a_note_reaches_the_phone_without_the_message_until_something_more_is_said_on_it() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t1");
        s.says(&[("basil", idle())], &[("t1", "basil", "queued")]);
        s.looks(270, 600);
        let texts = || {
            let events = s.threads.load(&s.project.id).unwrap();
            let text = |e| phone_text(&s.project.id, &events, e);
            events.iter().filter_map(text).collect::<Vec<_>>()
        };
        assert!(s.notes()[0].contains("“Fix the login page”"));
        assert_eq!(
            texts(),
            ["Not picked up: AP isn't working on your message. Check AP's live screen."]
        );
        s.says(
            &[("basil", serde_json::json!({"busy": true, "active": "t1"}))],
            &[("t1", "basil", "delivered")],
        );
        s.looks(630, 700);
        assert_eq!(s.notes().len(), 2, "it has been picked up");
        assert!(texts().is_empty());
    }

    #[test]
    fn a_note_is_taken_back_once_the_agent_picks_the_message_up() {
        let mut s = Swarm::on(LOCAL);
        s.message("m1", "t1");
        s.says(&[("sous", paused())], &[("t1", "sous", "queued")]);
        s.looks(270, 600);
        s.restart();
        s.says(
            &[("sous", serde_json::json!({"busy": true}))],
            &[("t1", "sous", "completed")],
        );
        s.looks(630, 900);
        s.restart();
        let reads = s.status_reads();
        s.looks(930, 1200);
        let notes = s.notes();
        assert_eq!(notes.len(), 2, "{notes:?}");
        assert!(
            notes[1].starts_with("AP has now picked up your message"),
            "{notes:?}"
        );
        assert_eq!(
            crate::preamble::kitchen_words(&notes[1]),
            Vec::<String>::new()
        );
        assert_eq!(s.status_reads(), reads, "nothing is left to look up");
    }

    #[test]
    fn a_setup_message_to_a_paused_agent_asks_nothing_of_the_person_and_waits_for_its_reply() {
        let on_limit = serde_json::json!({"paused": "rate_limit: You've hit your weekly limit"});
        for agent in [paused(), on_limit] {
            let s = Swarm::on(LOCAL);
            s.setup("m1", "t1");
            s.says(&[("sous", agent.clone())], &[("t1", "sous", "queued")]);
            s.looks(270, 900);
            assert_eq!(s.notes(), Vec::<String>::new(), "{agent}");
            let open = s.threads.open_messages(&s.project.id).unwrap();
            assert_eq!(open, vec![("m1".to_string(), s.project.id.clone())]);
        }
    }

    #[test]
    fn a_setup_message_lost_or_with_nobody_to_take_it_is_still_called_out() {
        for (agents, status, note) in [
            (vec![("sous", paused())], "completed", "AP is paused"),
            (vec![], "queued", "Not picked up: AP has left the swarm"),
            (
                vec![("sous", idle())],
                "queued",
                "Not picked up: AP isn't working",
            ),
            (
                vec![("sous", blocked())],
                "queued",
                "Not picked up: AP is blocked",
            ),
        ] {
            let s = Swarm::on(LOCAL);
            s.setup("m1", "t1");
            s.says(&agents, &[("t1", "sous", status)]);
            s.looks(270, 900);
            let notes = s.notes();
            assert_eq!(notes.len(), 1, "{status}: {notes:?}");
            assert!(notes[0].contains(note), "{status}: {notes:?}");
        }
    }

    #[test]
    fn a_message_a_paused_agent_dropped_is_never_said_to_be_picked_up() {
        // Its ticket was over before the note, so the agent running again proves nothing.
        let mut s = Swarm::on(LOCAL);
        s.message("m1", "t1");
        s.says(&[("sous", paused())], &[("t1", "sous", "completed")]);
        s.looks(270, 600);
        s.says(&[("sous", idle())], &[("t1", "sous", "completed")]);
        s.looks(630, 900);
        s.restart();
        s.looks(930, 1200);
        assert_eq!(s.notes().len(), 1);
    }

    #[test]
    fn a_swarm_that_stays_unreadable_is_said_to_be_unknown() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t1");
        s.says(&[("sous", idle())], &[("t1", "sous", "queued")]);
        s.unreadable(true);
        s.looks(270, 540);
        assert_eq!(s.notes(), Vec::<String>::new(), "a short outage isn't news");
        s.looks(570, 900);
        let notes = s.notes();
        assert_eq!(notes.len(), 1, "{notes:?}");
        assert!(notes[0].starts_with(
            "<!-- yoke:needs-answer -->\nCan't tell whether AP picked up your message"
        ));
        assert_eq!(
            crate::preamble::kitchen_words(&notes[0]),
            Vec::<String>::new()
        );
        s.unreadable(false);
        s.says(&[("sous", idle())], &[("t1", "sous", "completed")]);
        s.looks(930, 1200);
        assert_eq!(s.notes().len(), 2, "taken back once it can be read");
    }

    #[test]
    fn a_ticket_that_does_not_show_whether_it_was_taken_up_is_unknown() {
        let unconfirmed = serde_json::json!({"busy": true, "active": "t1", "blocked": {"id": "t1",
            "reason": "Kitchen could not confirm delivery of ticket t1 after two minutes.", "since": 1, "reported": true}});
        for (cook, agent, status) in [
            ("sous", idle(), "interrupted"),
            ("basil", idle(), "interrupted"),
            ("basil", idle(), "paused"),
            ("basil", idle(), "failed"),
            ("basil", unconfirmed, "delivering"),
            ("basil", idle(), "a status newer than this Yoke"),
        ] {
            let s = Swarm::on(LOCAL);
            s.message("m1", "t1");
            s.says(&[(cook, agent)], &[("t1", cook, status)]);
            s.looks(270, 900);
            let notes = s.notes();
            assert_eq!(notes.len(), 1, "{cook} {status}: {notes:?}");
            assert!(
                notes[0].contains("Can't tell whether AP picked up your message"),
                "{status}: {notes:?}"
            );
        }
    }

    #[test]
    fn a_message_to_an_agent_that_left_says_so_and_is_never_said_to_be_picked_up() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t1");
        s.says(&[("sous", idle())], &[("t1", "basil", "interrupted")]);
        s.looks(270, 600);
        let notes = s.notes();
        assert!(
            notes[0].starts_with("<!-- yoke:needs-answer -->\nAP has left the swarm"),
            "{notes:?}"
        );
        assert!(
            !notes[0].contains("live screen"),
            "it has none now: {notes:?}"
        );
        assert_eq!(
            crate::preamble::kitchen_words(&notes[0]),
            Vec::<String>::new()
        );

        // One that was called out first, and then left: its ticket ending isn't it being taken up.
        let s = Swarm::on(LOCAL);
        s.message("m1", "t1");
        s.says(&[("basil", blocked())], &[("t1", "basil", "queued")]);
        s.looks(270, 600);
        s.says(&[("sous", idle())], &[("t1", "basil", "interrupted")]);
        s.looks(630, 1200);
        assert_eq!(s.notes().len(), 1);
    }

    #[test]
    fn a_guests_message_is_named_as_theirs() {
        for (name, whose) in [
            ("Sam", "Sam's message"),
            ("", "an invited person's message"),
        ] {
            let s = Swarm::on(LOCAL);
            s.add(Event::Sent {
                id: "m1".into(),
                at: s.sent,
                text: "Fix the login page, then tell the whole team about it".into(),
                to: s.project.id.clone(),
                label: "AP".into(),
                cook: None,
                context: None,
                author: Author {
                    id: "u1".into(),
                    name: name.into(),
                    role: Role::Guest,
                },
                ticket: Some("t1".into()),
                group_id: None,
                unwatched: false,
            });
            s.says(&[("sous", idle())], &[("t1", "sous", "queued")]);
            s.looks(270, 330);
            let notes = s.notes();
            // A long message is quoted by its opening words.
            let quoted = format!("working on {whose} “Fix the login page, then tell the whole…”.");
            assert!(notes[0].contains(&quoted), "{notes:?}");
        }
    }

    #[test]
    fn short_outages_do_not_add_up() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t1");
        let on_another = serde_json::json!({"busy": true, "active": "t0"});
        s.says(&[("basil", on_another)], &[("t1", "basil", "queued")]);
        for start in [270, 600] {
            s.unreadable(true);
            s.looks(start, start + 270);
            s.unreadable(false);
            s.look(start + 300);
        }
        assert_eq!(s.notes(), Vec::<String>::new());
    }

    #[test]
    fn a_message_cancelled_while_its_swarm_is_asked_gets_no_note() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t1");
        s.says(&[("sous", idle())], &[("t1", "sous", "queued")]);
        s.look(270);
        let thread = s.threads.path(&s.project.id);
        let line = serde_json::to_string(&Event::Cancelled {
            id: "m1".into(),
            at: s.sent,
            deleted: false,
        })
        .unwrap();
        let cancels = format!("echo '{line}' >> {}", thread.display());
        fs::write(s.rig.dir.path().join("on-status"), cancels).unwrap();
        s.look(300);
        assert_eq!((s.status_reads(), s.notes().len()), (2, 0));
    }

    #[test]
    fn a_message_to_a_project_removed_from_yoke_is_left_alone() {
        let s = Swarm::on(LOCAL);
        let other = s.rig.project("box", "k2", "/other");
        s.message_to(&other, "m1", "t1");
        s.rig.bridge.store().remove_project(&other.id).unwrap();
        s.looks(270, 900);
        assert_eq!((s.notes().len(), s.status_reads()), (0, 0));
    }

    #[test]
    fn a_mac_that_did_not_answer_for_replies_counts_as_unreadable_without_being_asked_again() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t1");
        let unanswered = HashSet::from([s.project.id.clone()]);
        (270..=600)
            .step_by(30)
            .for_each(|at| s.look_unanswered(at, &unanswered));
        assert_eq!(s.status_reads(), 0);
        assert!(
            s.notes()[0].contains("Can't tell whether"),
            "{:?}",
            s.notes()
        );
    }

    #[test]
    fn a_ticket_the_swarm_does_not_have_hides_no_other() {
        let s = Swarm::on("box");
        for (id, ticket) in [("m1", "gone1"), ("m2", "t2"), ("m3", "gone3")] {
            s.message(id, ticket);
        }
        s.says(&[("sous", idle())], &[("t2", "sous", "queued")]);
        s.looks(270, 330);
        let about: Vec<_> = s
            .threads
            .load(&s.project.id)
            .unwrap()
            .into_iter()
            .filter_map(|e| match e {
                Event::AgentChat {
                    reply_to: Some(m),
                    text,
                    ..
                } => Some((m, text.contains("Not picked up"))),
                _ => None,
            })
            .collect();
        let want = [("m1", false), ("m2", true), ("m3", false)];
        assert_eq!(about, want.map(|(m, known)| (m.to_string(), known)));
    }

    #[test]
    fn time_under_stop_does_not_count() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t1");
        s.says(&[("sous", idle())], &[("t1", "sous", "queued")]);
        let stop = s.rig.bridge.store().dir().join(crate::stop::FILE);
        fs::write(&stop, "{}").unwrap();
        s.looks(60, 1800);
        assert_eq!((s.notes().len(), s.status_reads()), (0, 0));
        fs::remove_file(&stop).unwrap();
        s.looks(1830, 2070);
        assert_eq!(s.notes(), Vec::<String>::new());
        s.looks(2100, 2130);
        assert_eq!(s.notes().len(), 1);
    }

    #[test]
    fn an_agents_request_is_noted_to_its_sender_and_stays_open() {
        let s = Swarm::on(LOCAL);
        let peer = |name: &str| AgentPeer {
            name: name.into(),
            project: s.project.id.clone(),
            mac: None,
            session: false,
            person: false,
        };
        s.add(Event::AgentChat {
            id: "r1".into(),
            at: s.sent,
            from: peer("basil"),
            to: peer("AP"),
            text: "@AP Review the relay".into(),
            file: Some("ask.md".into()),
            reply_to: None,
            is_final: false,
            request_hash: Some("h".into()),
            activity: None,
            observed: None,
            resend_of: None,
            thread: None,
        });
        crate::store::write_json(
            &s.threads.dispatch_path("r1"),
            &serde_json::json!({"ticket": "t1"}),
        )
        .unwrap();
        s.says(&[("sous", paused())], &[("t1", "sous", "queued")]);
        s.looks(270, 600);
        let events = s.threads.load(&s.project.id).unwrap();
        let Some(Event::AgentChat {
            to, text, reply_to, ..
        }) = events.last()
        else {
            panic!("expected the note")
        };
        assert_eq!(
            (to.name.as_str(), reply_to.as_deref()),
            ("basil", Some("r1"))
        );
        assert!(text.starts_with("Not picked up: AP is paused"), "{text}");
        assert!(
            text.contains("basil's request “@AP Review the relay”"),
            "{text}"
        );
        let request = &s.threads.agent_requests(&s.project.id).unwrap()[0];
        assert_eq!((request.id.as_str(), request.state), ("r1", "open"));
    }

    #[test]
    fn a_request_nobody_took_up_needs_the_person_only_when_the_person_sent_it() {
        for (person, status, says) in [
            (
                false,
                "queued",
                "Not picked up: AP is busy and hasn't started on ",
            ),
            (
                true,
                "queued",
                "Not picked up: AP is busy and hasn't started on ",
            ),
            (false, "interrupted", "Can't tell whether AP picked up "),
            (true, "interrupted", "Can't tell whether AP picked up "),
        ] {
            let s = Swarm::on(LOCAL);
            let request = serde_json::json!({
                "type": "agent_chat", "id": "r1", "at": s.sent, "file": "ask.md",
                "from": {"name": "Sam", "project": s.project.id, "person": person},
                "to": {"name": "AP", "project": s.project.id},
                "text": "@AP Review the relay", "is_final": false, "request_hash": "h",
            });
            s.add(serde_json::from_value(request).unwrap());
            let path = s.threads.dispatch_path("r1");
            crate::store::write_json(&path, &serde_json::json!({"ticket": "t1"})).unwrap();
            let busy = serde_json::json!({"busy": true});
            s.says(&[("sous", busy)], &[("t1", "sous", status)]);
            s.looks(270, 600);
            let notes = s.notes();
            assert_eq!(notes.len(), 1, "{notes:?}");
            let text = notes[0].strip_prefix("<!-- yoke:needs-answer -->\n");
            assert_eq!(text.is_some(), person, "{notes:?}");
            assert!(text.unwrap_or(&notes[0]).starts_with(says), "{notes:?}");
        }
    }

    #[test]
    fn a_request_left_in_a_sessions_inbox_is_called_out_once_and_taken_back() {
        let s = Swarm::on("box");
        s.ask_session("r1");
        s.looks(60, 270);
        assert_eq!(s.notes(), Vec::<String>::new());
        s.looks(300, 900);
        assert_eq!(s.notes(), ["Not picked up: AP's request “@Dragon Review the relay” is still in Dragon's inbox. Check Dragon's session."]);
        s.session_takes("r1");
        s.looks(930, 1200);
        assert_eq!(
            s.notes()[1..],
            ["Dragon has now picked up AP's request “@Dragon Review the relay”."]
        );
        // Its own project's swarm has nothing to say about it.
        assert_eq!(s.status_reads(), 0);
        let request = &s.threads.agent_requests(&s.project.id).unwrap()[0];
        assert_eq!((request.id.as_str(), request.state), ("r1", "open"));
    }

    #[test]
    fn a_session_and_an_agent_are_each_looked_up_where_their_message_went() {
        let s = Swarm::on("box");
        s.message("m1", "t1");
        s.ask_session("r1");
        s.ask_session("r2");
        s.says(&[("sous", idle())], &[("t1", "sous", "delivered")]);
        s.look(240);
        s.session_takes("r1");
        s.looks(270, 600);
        let notes = s.notes();
        assert_eq!(notes.len(), 1, "only r2 was left waiting: {notes:?}");
        assert!(notes[0].contains("Dragon's inbox"), "{notes:?}");
    }

    #[test]
    fn time_under_stop_does_not_count_for_a_session_either() {
        let s = Swarm::on("box");
        s.ask_session("r1");
        let stop = s.rig.bridge.store().dir().join(crate::stop::FILE);
        fs::write(&stop, "{}").unwrap();
        s.looks(60, 1800);
        fs::remove_file(&stop).unwrap();
        s.looks(1830, 2070);
        assert_eq!(s.notes(), Vec::<String>::new());
        s.looks(2100, 2130);
        assert_eq!(s.notes().len(), 1);
    }

    #[test]
    fn a_request_to_a_session_disconnected_since_says_so() {
        let s = Swarm::on("box");
        s.ask_session("r1");
        s.connect_dragon(false);
        s.looks(270, 600);
        assert_eq!(s.notes(), ["Not picked up: Dragon was disconnected with AP's request “@Dragon Review the relay” still in its inbox. Send it to another agent."]);
    }

    #[test]
    fn a_sessions_inbox_that_stays_unreadable_is_said_to_be_unknown() {
        let s = Swarm::on("down");
        s.ask_session("r1");
        s.looks(270, 540);
        assert_eq!(s.notes(), Vec::<String>::new(), "a short outage isn't news");
        s.looks(570, 900);
        assert_eq!(s.notes(), ["Can't tell whether Dragon picked up AP's request “@Dragon Review the relay”. Check Dragon's session."]);
    }

    #[test]
    fn a_session_is_not_said_to_be_disconnected_when_the_list_of_them_cant_be_read() {
        let s = Swarm::on("box");
        s.ask_session("r1");
        let list = s.rig.bridge.store().dir().join("session-members.json");
        fs::write(list, "{").unwrap();
        s.looks(270, 900);
        assert_eq!(s.notes(), ["Can't tell whether Dragon picked up AP's request “@Dragon Review the relay”. Check Dragon's session."]);
    }

    #[test]
    fn a_request_that_may_not_have_reached_its_session_is_not_said_to_be_picked_up() {
        let s = Swarm::on("box");
        s.ask_session("r1");
        s.looks(270, 300);
        assert_eq!(s.notes().len(), 1);
        // Yoke has already said that it couldn't confirm this one, and its file isn't there.
        crate::store::write_json(&s.threads.dispatch_path("r1"), &false).unwrap();
        s.session_takes("r1");
        s.looks(330, 900);
        assert_eq!(s.notes().len(), 1, "{:?}", s.notes());
    }

    #[test]
    fn a_message_without_a_ticket_or_no_longer_open_is_not_looked_up() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t1");
        s.add(Event::Cancelled {
            id: "m1".into(),
            at: s.sent + MINUTE,
            deleted: false,
        });
        s.add(Event::Sent {
            id: "m2".into(),
            at: s.sent,
            text: "Sent before Yoke kept tickets".into(),
            to: s.project.id.clone(),
            label: "AP".into(),
            cook: None,
            context: None,
            author: Author::default(),
            ticket: None,
            group_id: None,
            unwatched: false,
        });
        s.looks(270, 900);
        assert_eq!((s.notes().len(), s.status_reads()), (0, 0));
    }

    #[test]
    fn looks_that_overlap_ask_once_and_lose_nothing() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t1");
        let busy = serde_json::json!({"busy": true, "active": "t0"});
        s.says(&[("basil", busy)], &[("t1", "basil", "queued")]);
        s.looks(270, 570);
        s.says(&[("basil", idle())], &[("t1", "basil", "queued")]);
        let before = s.status_reads();
        // Hold each read of the swarm until the test lets it go on.
        let dir = s.rig.dir.path();
        let hold = "cd \"$(dirname \"$0\")\"; mkdir a 2>/dev/null && n=a || n=b
            touch asking-$n; until [ -e go-$n ]; do sleep 0.02; done";
        fs::write(dir.join("on-status"), hold).unwrap();
        let wait = |done: &dyn Fn() -> bool| {
            while !done() {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        };
        std::thread::scope(|scope| {
            let window = scope.spawn(|| s.look(600));
            wait(&|| dir.join("asking-a").exists());
            let phone = scope.spawn(|| s.look(600));
            wait(&|| phone.is_finished() || dir.join("asking-b").exists());
            fs::write(dir.join("go-a"), "").unwrap();
            window.join().unwrap();
            fs::write(dir.join("go-b"), "").unwrap();
        });
        s.look(630);
        // Both looks fell within five minutes of the work ahead of it.
        assert_eq!((s.status_reads() - before, s.notes()), (2, vec![]));
    }

    #[test]
    fn a_poll_makes_the_check_and_asks_the_swarm_no_more_than_every_thirty_seconds() {
        let mut s = Swarm::on(LOCAL);
        s.sent = now_ms() - 5 * MINUTE;
        s.message("m1", "t1");
        s.says(&[("sous", idle())], &[("t1", "sous", "queued")]);
        s.look(270);
        let polled = s.threads.poll(&s.rig.bridge, &s.project.id).unwrap();
        assert!(polled.errors.is_empty(), "{:?}", polled.errors);
        assert!(
            matches!(polled.events.last(), Some(Event::AgentChat { text, .. }) if text.contains("Not picked up")),
            "{:?}",
            polled.events
        );
        for _ in 0..3 {
            s.threads.poll(&s.rig.bridge, &s.project.id).unwrap();
        }
        let asked: Vec<_> = s
            .rig
            .calls()
            .into_iter()
            .filter(|c| c[0] == "status")
            .collect();
        assert_eq!(asked.len(), 2);
        assert_eq!(
            asked[0],
            ["status", "--kitchen", "k", "--full", "--tickets", "t1"]
        );
    }

    #[test]
    fn a_poll_does_not_wait_twice_for_a_mac_that_does_not_answer() {
        let mut s = Swarm::on("down");
        s.sent = now_ms() - 5 * MINUTE;
        s.message("m1", "t1");
        let dir = s.rig.dir.path();
        let ssh = fs::read_to_string(dir.join("ssh")).unwrap();
        let counts = format!("= down ]; then echo >> {}/tries; ", dir.display());
        let counted = ssh.replace("= down ]; then ", &counts);
        assert_ne!(counted, ssh);
        fs::write(dir.join("ssh"), counted).unwrap();
        let tries = || fs::read(dir.join("tries")).unwrap().len();
        s.rig.bridge.poll_replies(&s.project, "m1").unwrap_err();
        let once = tries();
        s.threads.poll(&s.rig.bridge, &s.project.id).unwrap();
        assert_eq!(tries() - once, once);
    }

    #[test]
    fn unreadable_autonomy_instructions_do_not_affect_replies_or_pickup_checks() {
        let mut s = Swarm::on("box");
        s.sent = now_ms() - 5 * MINUTE;
        s.message("m1", "t1");
        s.message("m2", "t2");
        s.says(
            &[("sous", idle())],
            &[("t1", "sous", "completed"), ("t2", "sous", "completed")],
        );
        let replies = s.rig.dir.path().join(".yoke/replies");
        fs::create_dir_all(&replies).unwrap();
        fs::write(replies.join("m1.1.md"), "On it").unwrap();
        let settings = s
            .rig
            .bridge
            .store()
            .dir()
            .join("autonomy-instructions.json");
        fs::write(settings, "not JSON").unwrap();
        s.rig.review_replies();
        let polled = s.threads.poll(&s.rig.bridge, &s.project.id).unwrap();
        assert!(polled.errors.is_empty(), "{:?}", polled.errors);
        assert!(polled.events.iter().any(|event| {
            matches!(event, Event::Reply { id, text, .. } if id == "m1" && text == "On it")
        }));
        let asked: Vec<_> = s
            .rig
            .calls()
            .into_iter()
            .filter(|call| call[0] == "status")
            .collect();
        assert_eq!(
            asked,
            [["status", "--kitchen", "k", "--full", "--tickets", "t2"]]
        );
    }

    /// The person's messages "first" and "second" to the Concierge while the first is still queued as t1.
    fn two_sent(s: &Swarm) -> crate::bridge::Sent {
        s.says(&[("sous", idle())], &[("t1", "sous", "queued")]);
        let author = s.rig.bridge.host_author();
        let first = s
            .rig
            .bridge
            .send_to_sous_with(&s.project, "first", None, &author);
        assert_eq!(first.unwrap().ticket_id().as_deref(), Some("t1"));
        s.rig
            .bridge
            .send_ticket_with_id(&s.project, "sous", "second", None, &author, "m2")
            .unwrap()
    }

    /// Message `id`'s file in the Concierge's waiting folder, or a path that isn't there.
    fn waiting_file_of(s: &Swarm, id: &str) -> std::path::PathBuf {
        let folder = s
            .rig
            .dir
            .path()
            .join(crate::waiting::folder(&s.project.id, "sous"));
        let files: Vec<_> = fs::read_dir(&folder)
            .map(|d| d.flatten().map(|e| e.path()).collect())
            .unwrap_or_default();
        let mut of: Vec<_> = (files.into_iter())
            .filter(|f| f.to_string_lossy().ends_with(&format!("-{id}.md")))
            .collect();
        assert!(of.len() <= 1, "{of:?}");
        of.pop().unwrap_or(folder.join("none"))
    }

    /// The file of `two_sent`'s second message.
    fn waiting_file(s: &Swarm) -> std::path::PathBuf {
        waiting_file_of(s, "m2")
    }

    fn tickets_sent(s: &Swarm) -> Vec<String> {
        s.rig
            .calls()
            .into_iter()
            .filter(|c| c[0] == "ticket")
            .map(|c| c.last().unwrap().clone())
            .collect()
    }

    #[test]
    fn a_persons_message_joins_their_queued_one_instead_of_queuing_behind_everything() {
        let s = Swarm::on("box");
        let second = two_sent(&s);
        // It is answered in the first one's turn: one ticket, and a file that turn reads.
        assert_eq!(second.ticket_id().as_deref(), Some("t1"));
        let sent = tickets_sent(&s);
        assert_eq!(sent.len(), 1);
        assert!(
            sent[0].contains(&format!("~/.yoke/waiting/{}/sous/", s.project.id)),
            "{}",
            sent[0]
        );
        let path = waiting_file(&s);
        // Moved into place under its own name once whole.
        assert!(
            path.file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .ends_with("-m2.md"),
            "{path:?}"
        );
        let file = fs::read_to_string(path).unwrap();
        // Its own preamble, so its own reply file.
        assert!(
            file.contains("second") && file.contains("~/.yoke/replies/m2.md"),
            "{file}"
        );
        // Once the first one's turn has started, the next goes as its own ticket.
        s.says(&[("sous", idle())], &[("t1", "sous", "active")]);
        let author = s.rig.bridge.host_author();
        let third = s
            .rig
            .bridge
            .send_ticket_with_id(&s.project, "sous", "third", None, &author, "m3")
            .unwrap();
        assert_eq!(tickets_sent(&s).len(), 2);
        assert!(crate::waiting::ticket_of(s.rig.bridge.store().dir(), &third.message_id).is_none());
    }

    #[test]
    fn a_joined_message_goes_again_on_its_own_when_its_turn_ended_without_it_even_after_a_restart()
    {
        let s = Swarm::on("box");
        two_sent(&s);
        s.message("m2", "t1");
        s.rig
            .kitchen_cases(r#"  ticket) echo '{"status":"queued","ticket":"t2"}' ;;"#);
        s.says(&[("sous", idle())], &[("t1", "sous", "completed")]);
        let now = now_ms();
        let nobody = HashSet::new();
        s.threads
            .settle_waiting(&s.rig.bridge, &s.project.id, &nobody, now);
        // A reply written as the turn ends gets its minute.
        assert_eq!(tickets_sent(&s).len(), 1);
        // Yoke restarts: only what's on disk is left.
        let threads = Threads::new(s.rig.bridge.store().dir());
        threads.settle_waiting(&s.rig.bridge, &s.project.id, &nobody, now);
        threads.settle_waiting(&s.rig.bridge, &s.project.id, &nobody, now + MINUTE);
        let sent = tickets_sent(&s);
        assert_eq!(sent.len(), 2);
        assert!(sent[1].contains("second") && sent[1].contains("~/.yoke/replies/m2.md"));
        // Its file went first, so the agent can't answer it twice.
        assert!(!waiting_file(&s).exists());
        assert_eq!(
            crate::waiting::ticket_of(s.rig.bridge.store().dir(), "m2").as_deref(),
            Some("t2")
        );
        // Its own ticket is the pickup check's from here on, as any message's is.
        s.says(&[("sous", idle())], &[("t2", "sous", "completed")]);
        threads.settle_waiting(&s.rig.bridge, &s.project.id, &nobody, now + 2 * MINUTE);
        threads.settle_waiting(&s.rig.bridge, &s.project.id, &nobody, now + 4 * MINUTE);
        assert_eq!(tickets_sent(&s).len(), 2);
        assert!(crate::waiting::in_thread(s.rig.bridge.store().dir(), &s.project.id).is_empty());
    }

    #[test]
    fn a_joined_message_whose_own_ticket_failed_is_retried_with_its_words_not_a_reminder() {
        let s = Swarm::on(LOCAL);
        two_sent(&s);
        s.message("m2", "t1");
        s.rig.kitchen_cases(
            r#"  ticket) for t in 2 3; do [ -e "$0.t$t" ] || { touch "$0.t$t"; echo "{\"status\":\"queued\",\"ticket\":\"t$t\"}"; break; }; done ;;"#,
        );
        s.says(&[("sous", idle())], &[("t1", "sous", "completed")]);
        let now = now_ms();
        settle(&s, now);
        settle(&s, now + MINUTE);
        let list = s.rig.bridge.store().dir();
        assert_eq!(crate::waiting::ticket_of(list, "m2").as_deref(), Some("t2"));
        s.says(
            &[("sous", idle())],
            &[("t1", "sous", "completed"), ("t2", "sous", "failed")],
        );
        settle(&s, now + 2 * MINUTE);
        settle(&s, now + 4 * MINUTE);
        assert!(crate::waiting::in_thread(list, &s.project.id).is_empty());
        // Yoke restarts: only what's on disk is left.
        let threads = Threads::new(list);
        threads.ask_again_on_its_own();
        let nobody = HashSet::new();
        threads.retry_unanswered(&s.rig.bridge, &s.project.id, &nobody, now + 5 * MINUTE);
        let sent = tickets_sent(&s);
        assert_eq!(sent.len(), 3, "the message, its own ticket, and the retry");
        assert!(sent[2].contains("Fix the login page"), "{}", sent[2]);
        assert!(!sent[2].contains("Reminder:"), "{}", sent[2]);
        // The agent may have read the file it joined with, also from before the restart.
        assert!(sent[2].contains("this message may have reached you before"));
        // The retry is Yoke's first: sending it again from the list used none up.
        let asked = threads.load(&s.project.id).unwrap();
        let retries: Vec<_> = (asked.iter())
            .filter_map(|e| match e {
                Event::AskedAgain { ticket, retry, .. } => Some((ticket.as_deref(), *retry)),
                _ => None,
            })
            .collect();
        assert_eq!(retries, [(Some("t2"), Some(0)), (Some("t3"), Some(1))]);
    }

    /// The copy of m2 that Yoke sends by itself after a restart, and the one a person's Ask again
    /// sends, once its second send met `answer` and the ticket it had joined ended `became`.
    fn sent_again_then_restarted(answer: &str, became: &str) -> [String; 2] {
        [true, false].map(|by_itself| {
            let s = Swarm::on(LOCAL);
            let at = about_to_go_again(&s);
            s.rig.kitchen_cases(answer);
            settle(&s, at);
            assert_eq!(tickets_sent(&s).len(), 2, "it was sent again once");
            s.says(&[("sous", idle())], &[("t1", "sous", became)]);
            s.rig
                .kitchen_cases(r#"  ticket) echo '{"status":"queued","ticket":"t3"}' ;;"#);
            // Yoke restarts: only what's on disk is left.
            let t = Threads::new(s.rig.bridge.store().dir());
            let thread = t.load(&s.project.id).unwrap();
            assert_eq!(ticket_of(&thread, "m2"), Some("t1"));
            if by_itself {
                // The waiting list lets go of it first.
                let nobody = HashSet::new();
                for later in [at + 2 * MINUTE, at + 4 * MINUTE] {
                    t.settle_waiting(&s.rig.bridge, &s.project.id, &nobody, later);
                }
                t.ask_again_on_its_own();
                t.retry_unanswered(&s.rig.bridge, &s.project.id, &nobody, at + 4 * MINUTE);
            } else {
                t.ask_again(&s.rig.bridge, &s.project.id, "m2", "second", None)
                    .unwrap();
            }
            let sent = tickets_sent(&s);
            assert_eq!(sent.len(), 3, "by itself: {by_itself}");
            sent[2].clone()
        })
    }

    #[test]
    fn after_a_restart_a_copy_says_that_an_unconfirmed_second_send_may_have_arrived() {
        use crate::preamble::MAYBE_SENT;
        // Lost on the way, or taken by a swarm that named no ticket.
        for answer in [LOST, "  ticket) echo ok ;;"] {
            for sent in sent_again_then_restarted(answer, "failed") {
                assert!(sent.contains(MAYBE_SENT), "{answer}: {sent}");
                assert!(!sent.contains("Reminder:"), "{answer}: {sent}");
            }
            // The ticket it joined still says whether its agent has it.
            for sent in sent_again_then_restarted(answer, "completed") {
                assert!(sent.contains("Reminder: msg-m2"), "{answer}: {sent}");
            }
        }
        // It certainly didn't go, so there is no other copy to speak of.
        for sent in sent_again_then_restarted(REFUSED, "failed") {
            assert!(!sent.contains(MAYBE_SENT), "{sent}");
            assert!(!sent.contains("Reminder:"), "{sent}");
        }
    }

    #[test]
    fn a_joined_message_sent_again_after_an_interrupt_still_waits_for_the_person_to_ask() {
        let s = Swarm::on(LOCAL);
        s.message("m2", "t1");
        s.add(Event::Interrupted {
            id: "i1".into(),
            at: s.sent + 1000,
            to: s.project.id.clone(),
            label: "AP".into(),
            cook: "sous".into(),
            author: Author::default(),
        });
        let due = |s: &Swarm| {
            let due = |i: &mut OpenIndex| i.retries_due(s.sent + 30 * MINUTE).len();
            s.threads.open_index(&s.project.id, due).unwrap()
        };
        assert_eq!(due(&s), 0);
        let ticket_now = |s: &Swarm| {
            let of = |i: &mut OpenIndex| {
                let m = i.asked.iter().find(|m| m.id == "m2").unwrap();
                m.ticket.clone()
            };
            s.threads.open_index(&s.project.id, of).unwrap()
        };
        // Confirmed or not. The ticket it joined counts until there is a new one.
        for (ticket, now) in [(None, "t1"), (Some("t2".into()), "t2")] {
            s.add(Event::AskedAgain {
                id: "m2".into(),
                at: s.sent + 2000,
                resent: true,
                ticket,
                retry: Some(0),
                author: Author::default(),
            });
            assert_eq!(due(&s), 0);
            assert_eq!(ticket_now(&s).as_deref(), Some(now));
        }
    }

    #[test]
    fn after_a_move_and_ask_again_the_note_names_the_replacement() {
        let s = Swarm::on(LOCAL);
        s.add(Event::Sent {
            id: "m1".into(),
            at: s.sent,
            text: "Fix the login page".into(),
            to: s.project.id.clone(),
            label: "eng".into(),
            cook: Some("eng".into()),
            context: None,
            author: Author::default(),
            ticket: Some("t1".into()),
            group_id: None,
            unwatched: false,
        });
        let route = crate::limit_move::TicketRoute {
            ticket: "t2".into(),
            cook: "eng-moved".into(),
            at: s.sent + MINUTE,
        };
        crate::limit_move::record_ticket_move(s.rig.bridge.store(), &s.project.id, "t1", route)
            .unwrap();
        s.rig
            .kitchen_cases(r#"  ticket) echo '{"status":"queued","ticket":"t3"}' ;;"#);
        s.says(
            &[("eng-moved", idle())],
            &[("t1", "eng", "interrupted"), ("t2", "eng-moved", "failed")],
        );
        (s.threads)
            .ask_again(
                &s.rig.bridge,
                &s.project.id,
                "m1",
                "Fix the login page",
                None,
            )
            .unwrap();
        s.says(&[("eng-moved", idle())], &[("t3", "eng-moved", "queued")]);
        // Asking again started the wait over.
        let asked = (now_ms() - s.sent) / 1000;
        s.looks(asked + 270, asked + 420);
        let notes = s.notes();
        assert_eq!(notes.len(), 1, "{notes:?}");
        assert!(notes[0].contains("eng-moved isn't working"), "{notes:?}");
    }

    #[test]
    fn polls_seconds_apart_ask_once_about_the_ticket_a_joined_message_waits_on() {
        let s = Swarm::on("box");
        two_sent(&s);
        s.message("m2", "t1");
        s.says(&[("sous", idle())], &[("t1", "sous", "active")]);
        let (now, before) = (now_ms(), s.status_reads());
        let settle = |at: u64| {
            s.threads
                .settle_waiting(&s.rig.bridge, &s.project.id, &HashSet::new(), at)
        };
        for poll in 0..7 {
            settle(now + poll * 4_000);
        }
        assert_eq!(s.status_reads() - before, 1);
        settle(now + LOOK_MS);
        assert_eq!(s.status_reads() - before, 2);
        // Answered between two looks: settled at once, with nothing asked.
        s.add(Event::Reply {
            id: "m2".into(),
            at: now + LOOK_MS,
            file: "m2.md".into(),
            seq: None,
            is_final: true,
            from: None,
            text: "Done".into(),
        });
        settle(now + LOOK_MS + 4_000);
        assert_eq!(s.status_reads() - before, 2);
        assert!(!waiting_file(&s).exists());
        assert!(crate::waiting::in_thread(s.rig.bridge.store().dir(), &s.project.id).is_empty());
    }

    #[test]
    fn an_imessage_or_a_reminder_of_one_never_waits_in_the_agents_folder() {
        let reminder = format!("It began: “Book the clinic”\n\n{IMESSAGE_PRIVATE}");
        let quoting = format!("It began: “Go ahead”\n\n{IMESSAGE_QUOTES_PRIVATE}");
        for text in [from_imessage("Book the clinic"), reminder, quoting] {
            let s = Swarm::on("box");
            s.says(&[("sous", idle())], &[("t1", "sous", "queued")]);
            let author = s.rig.bridge.host_author();
            let send = |text: &str, id: &str| {
                s.rig
                    .bridge
                    .send_ticket_with_id(&s.project, "sous", text, None, &author, id)
                    .unwrap()
            };
            send("first", "m1");
            send(&text, "m2");
            assert_eq!(tickets_sent(&s).len(), 2);
            assert!(!waiting_file(&s).exists());
            let kept = || {
                let dir = s.rig.bridge.store().dir();
                let entries = crate::waiting::in_thread(dir, &s.project.id).into_iter();
                entries.map(|e| e.id).collect::<Vec<_>>()
            };
            assert_eq!(kept(), ["m1"]);
            // Nor does a copy go there while its own ticket is queued.
            s.message("m1", "t1");
            s.message("m2", "t1");
            settle(&s, now_ms());
            assert!(waiting_file_of(&s, "m1").exists());
            assert!(!waiting_file(&s).exists());
            assert_eq!(kept(), ["m1"]);
        }
    }

    #[test]
    fn an_answered_joined_message_is_forgotten_and_its_file_deleted() {
        let s = Swarm::on("box");
        two_sent(&s);
        s.message("m2", "t1");
        s.add(Event::Reply {
            id: "m2".into(),
            at: s.sent + MINUTE,
            file: "m2.md".into(),
            seq: None,
            is_final: true,
            from: None,
            text: "Done".into(),
        });
        s.threads
            .settle_waiting(&s.rig.bridge, &s.project.id, &HashSet::new(), now_ms());
        assert!(!waiting_file(&s).exists());
        assert!(!kept(&s).contains(&"m2".to_string()));
        assert_eq!(tickets_sent(&s).len(), 1);
    }

    #[test]
    fn a_joined_message_outlasts_a_project_list_that_cant_be_read_but_not_its_project() {
        let s = Swarm::on("box");
        two_sent(&s);
        s.message("m2", "t1");
        let list = s.rig.bridge.store().dir().join("projects.json");
        let saved = fs::read(&list).unwrap();
        fs::write(&list, "not json").unwrap();
        settle(&s, now_ms());
        assert!(kept(&s).contains(&"m2".to_string()));
        fs::write(&list, saved).unwrap();
        s.rig.bridge.store().save_projects(&[]).unwrap();
        settle(&s, now_ms());
        assert!(kept(&s).is_empty());
    }

    #[test]
    fn a_joined_message_waits_for_a_paused_ticket_rather_than_going_beside_it() {
        let s = Swarm::on("box");
        two_sent(&s);
        s.message("m2", "t1");
        // Paused on a limit, it can still run and answer the file.
        s.says(&[("sous", idle())], &[("t1", "sous", "paused")]);
        let now = now_ms();
        for at in [now, now + 2 * MINUTE] {
            s.threads
                .settle_waiting(&s.rig.bridge, &s.project.id, &HashSet::new(), at);
        }
        assert_eq!(tickets_sent(&s).len(), 1);
        assert!(waiting_file(&s).exists());
    }

    #[test]
    fn nothing_goes_again_while_everything_is_stopped() {
        let s = Swarm::on("box");
        two_sent(&s);
        s.message("m2", "t1");
        s.says(&[("sous", idle())], &[("t1", "sous", "completed")]);
        fs::write(s.rig.bridge.store().dir().join(crate::stop::FILE), "").unwrap();
        let now = now_ms();
        for at in [now, now + 2 * MINUTE] {
            s.threads
                .settle_waiting(&s.rig.bridge, &s.project.id, &HashSet::new(), at);
        }
        assert_eq!(tickets_sent(&s).len(), 1);
        assert!(waiting_file(&s).exists());
        assert!(kept(&s).contains(&"m2".to_string()));
    }

    /// The ids kept for the project's thread, oldest first.
    fn kept(s: &Swarm) -> Vec<String> {
        crate::waiting::in_thread(s.rig.bridge.store().dir(), &s.project.id)
            .into_iter()
            .map(|e| e.id)
            .collect()
    }

    /// The person's message `id` to the Concierge, sent as ticket t1 which is now `status`.
    fn first_sent(s: &Swarm, id: &str, status: &str) {
        s.says(&[("sous", idle())], &[("t1", "sous", status)]);
        let author = s.rig.bridge.host_author();
        s.rig
            .bridge
            .send_ticket_with_id(&s.project, "sous", "first words", None, &author, id)
            .unwrap();
        s.message(id, "t1");
    }

    pub(crate) fn settle(s: &Swarm, at: u64) {
        s.threads
            .settle_waiting(&s.rig.bridge, &s.project.id, &HashSet::new(), at);
    }

    #[test]
    fn a_persons_first_message_waits_where_every_ticket_yoke_sends_says_to_look_first() {
        let s = Swarm::on("box");
        let folder = format!("~/.yoke/waiting/{}/sous/", s.project.id);
        let b = &s.rig.bridge;
        // Queued before the person writes, so its words can't change once they do.
        b.send_background_review(&s.project, "r1", "Review the open tasks", &s.threads)
            .unwrap();
        first_sent(&s, "m1", "queued");
        settle(&s, now_ms());
        let file = fs::read_to_string(waiting_file_of(&s, "m1")).unwrap();
        assert!(
            file.contains("first words") && file.contains("~/.yoke/replies/m1.md"),
            "{file}"
        );
        b.send_notice(&s.project, "sous", "A task changed.")
            .unwrap();
        b.send_yoke_ask(&s.project, "sous", "answer it.").unwrap();
        b.cancel_background_review(&s.project, "r1").unwrap();
        b.cancel_to_sous(&s.project, "m0", "old words", None, None)
            .unwrap();
        let agent = Author {
            role: Role::Agent,
            name: "eng".into(),
            ..Author::default()
        };
        b.send_ticket_with_id(&s.project, "sous", "My report", None, &agent, "a1")
            .unwrap();
        let sent = tickets_sent(&s);
        assert_eq!(sent.len(), 7);
        for (i, text) in sent.iter().enumerate() {
            assert!(text.contains(&folder), "{text}");
            // The person's own ticket is the only one that isn't told to answer others first.
            assert_eq!(text.contains(crate::waiting::FIRST), i != 1, "{text}");
        }
        // Ahead of the review's own rules, and after the line its message id is read from.
        assert!(sent[0].starts_with("[Yoke preamble v2 · message r1]\n"));
        assert!(
            sent[0].find(crate::waiting::FIRST) < sent[0].find("This message is from"),
            "{}",
            sent[0]
        );
        // Its own ticket, reached after an earlier turn answered it, doesn't answer it again.
        assert!(
            sent[1].contains("already answered this message"),
            "{}",
            sent[1]
        );
    }

    #[test]
    fn a_first_message_leaves_the_folder_once_its_ticket_starts_and_never_goes_twice() {
        for (host, started) in [
            ("box", "completed"),
            ("box", "delivered"),
            ("local", "failed"),
        ] {
            let s = Swarm::on(host);
            first_sent(&s, "m1", "queued");
            let now = now_ms();
            settle(&s, now);
            assert!(waiting_file_of(&s, "m1").exists());
            s.says(&[("sous", idle())], &[("t1", "sous", started)]);
            settle(&s, now + MINUTE);
            assert!(!waiting_file_of(&s, "m1").exists(), "{started}");
            assert!(kept(&s).is_empty());
            settle(&s, now + 3 * MINUTE);
            // One that ended unanswered is the pickup check's, as it was.
            assert_eq!(tickets_sent(&s).len(), 1, "{started}");
        }
    }

    #[test]
    fn a_first_message_answered_in_an_earlier_turn_leaves_the_folder_at_once() {
        let s = Swarm::on("box");
        first_sent(&s, "m1", "queued");
        s.threads
            .settle_waiting(&s.rig.bridge, &s.project.id, &HashSet::new(), now_ms());
        assert!(waiting_file_of(&s, "m1").exists());
        s.add(Event::Reply {
            id: "m1".into(),
            at: s.sent + MINUTE,
            file: "m1.md".into(),
            seq: None,
            is_final: true,
            from: None,
            text: "Done".into(),
        });
        s.threads
            .settle_waiting(&s.rig.bridge, &s.project.id, &HashSet::new(), now_ms());
        assert!(!waiting_file_of(&s, "m1").exists());
        assert!(kept(&s).is_empty());
        assert_eq!(tickets_sent(&s).len(), 1);
    }

    #[test]
    fn a_message_its_agent_takes_up_at_once_never_reaches_the_folder() {
        let s = Swarm::on("box");
        first_sent(&s, "m1", "completed");
        settle(&s, now_ms());
        assert!(!waiting_file_of(&s, "m1").exists());
        assert!(kept(&s).is_empty());
    }

    #[test]
    fn people_are_answered_in_the_order_they_wrote_and_a_message_sent_again_has_one_file() {
        let s = Swarm::on("box");
        first_sent(&s, "m9", "queued");
        std::thread::sleep(std::time::Duration::from_millis(3));
        let author = s.rig.bridge.host_author();
        let send = |id: &str, text: &str| {
            s.rig
                .bridge
                .send_ticket_with_id(&s.project, "sous", text, None, &author, id)
                .unwrap()
        };
        send("m2", "second words");
        settle(&s, now_ms());
        std::thread::sleep(std::time::Duration::from_millis(3));
        // Asked again under its own id, it keeps its place.
        send("m9", "first words again");
        settle(&s, now_ms());
        let (first, second) = (waiting_file_of(&s, "m9"), waiting_file_of(&s, "m2"));
        assert!(first.file_name() < second.file_name());
        assert!(fs::read_to_string(first)
            .unwrap()
            .contains("first words again"));
        assert_eq!(kept(&s), ["m9", "m2"]);
    }

    #[test]
    fn a_first_message_sent_again_as_a_new_ticket_keeps_its_one_file() {
        let s = Swarm::on("box");
        first_sent(&s, "m1", "queued");
        settle(&s, now_ms());
        let before = waiting_file_of(&s, "m1");
        std::thread::sleep(std::time::Duration::from_millis(3));
        s.rig
            .kitchen_cases(r#"  ticket) echo '{"status":"queued","ticket":"t2"}' ;;"#);
        s.says(
            &[("sous", idle())],
            &[("t1", "sous", "failed"), ("t2", "sous", "queued")],
        );
        let author = s.rig.bridge.host_author();
        s.rig
            .bridge
            .send_ticket_with_id(&s.project, "sous", "first again", None, &author, "m1")
            .unwrap();
        assert_eq!(tickets_sent(&s).len(), 2);
        settle(&s, now_ms());
        assert_eq!(waiting_file_of(&s, "m1"), before);
        assert!(fs::read_to_string(before).unwrap().contains("first again"));
        // It stands for the new ticket now.
        s.threads
            .settle_waiting(&s.rig.bridge, &s.project.id, &HashSet::new(), now_ms());
        assert_eq!(kept(&s), ["m1"]);
    }

    /// Runs `during` while the poll's next call to the swarm that `on` (a shell test of the
    /// script it sends, in file `$in`) picks is held there.
    fn while_settling(s: &Swarm, on: &str, during: impl FnOnce()) {
        while_settling_at(s, now_ms(), on, during);
    }

    /// [`while_settling`] for a poll at `at`.
    fn while_settling_at(s: &Swarm, at: u64, on: &str, during: impl FnOnce()) {
        while_held(s, on, || settle(s, at), during);
    }

    /// Runs `during` while the call to the swarm that `on` picks is held in `run`.
    fn while_held(s: &Swarm, on: &str, run: impl FnOnce() + Send, during: impl FnOnce()) {
        let dir = s.rig.dir.path();
        let d = dir.display();
        let ssh = fs::read_to_string(dir.join("ssh")).unwrap();
        let held = ssh.replacen("shift\n", &format!("shift\nin={d}/in.$$; cat > $in; if {on} && mkdir {d}/held 2>/dev/null; then while [ ! -e {d}/go ]; do sleep 0.05; done; fi; exec < $in\n"), 1);
        assert_ne!(held, ssh);
        fs::write(dir.join("ssh"), held).unwrap();
        std::thread::scope(|scope| {
            let running = scope.spawn(run);
            let from = std::time::Instant::now();
            while !dir.join("held").exists() {
                assert!(from.elapsed().as_secs() < 20, "never held");
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            during();
            fs::write(dir.join("go"), "").unwrap();
            running.join().unwrap();
        });
        fs::write(dir.join("ssh"), ssh).unwrap();
    }

    const WRITES: &str = "grep -q '^mkdir -p.*waiting' $in";

    #[test]
    fn a_cancelled_message_leaves_the_folder_before_its_agent_is_told() {
        let s = Swarm::on("box");
        first_sent(&s, "m1", "queued");
        settle(&s, now_ms());
        let file = waiting_file_of(&s, "m1");
        assert!(file.exists());
        // The swarm takes the notice only when the file is gone.
        s.rig.kitchen_cases(&format!(
            "  ticket) if [ -e '{}' ]; then echo still there >&2; exit 1; fi; exit 99 ;;",
            file.display()
        ));
        s.threads
            .cancel(&s.rig.bridge, &s.project.id, "m1")
            .unwrap();
        assert!(!waiting_file_of(&s, "m1").exists());
        assert!(kept(&s).is_empty());
        let notice = tickets_sent(&s).pop().unwrap();
        assert!(notice.contains("Message m1 is cancelled: skip its file"));
    }

    #[test]
    fn a_message_whose_file_cant_be_deleted_isnt_cancelled() {
        let s = Swarm::on("box");
        first_sent(&s, "m1", "queued");
        settle(&s, now_ms());
        let folder = waiting_file_of(&s, "m1").parent().unwrap().to_path_buf();
        let may = |mode| fs::set_permissions(&folder, fs::Permissions::from_mode(mode)).unwrap();
        may(0o500);
        let cancelled = s.threads.cancel(&s.rig.bridge, &s.project.id, "m1");
        may(0o700);
        // Its file would tell the agent to answer it, with nothing left open to have it removed.
        assert_eq!(
            cancelled.unwrap_err().to_string(),
            crate::bridge::NOT_WITHDRAWN
        );
        assert_eq!(tickets_sent(&s).len(), 1);
        assert_eq!(kept(&s), ["m1"]);
        let events = s.threads.load(&s.project.id).unwrap();
        assert_eq!(open_messages(&events, now_ms()).len(), 1);
        s.threads
            .cancel(&s.rig.bridge, &s.project.id, "m1")
            .unwrap();
        assert!(!waiting_file_of(&s, "m1").exists());
        assert!(kept(&s).is_empty());
    }

    #[test]
    fn a_joined_message_whose_cancel_didnt_go_is_still_kept() {
        let s = Swarm::on("box");
        two_sent(&s);
        s.message("m2", "t1");
        s.rig.kitchen_cases("  ticket) echo no >&2; exit 1 ;;");
        s.threads
            .cancel(&s.rig.bridge, &s.project.id, "m2")
            .unwrap_err();
        assert!(kept(&s).contains(&"m2".to_string()));
        // Still there for the turn it is to be answered in.
        assert!(fs::read_to_string(waiting_file(&s))
            .unwrap()
            .contains("second"));
    }

    /// `two_sent`'s second message, about to go again: the ticket it joined ended without it.
    /// Returns when it goes.
    fn about_to_go_again(s: &Swarm) -> u64 {
        two_sent(s);
        s.message("m2", "t1");
        s.rig
            .kitchen_cases(r#"  ticket) echo '{"status":"queued","ticket":"t2"}' ;;"#);
        s.says(
            &[("sous", idle())],
            &[("t1", "sous", "completed"), ("t2", "sous", "queued")],
        );
        let now = now_ms();
        settle(s, now);
        now + 2 * MINUTE
    }

    #[test]
    fn a_message_being_sent_again_is_cancelled_only_once_that_is_done() {
        let s = Swarm::on("box");
        let at = about_to_go_again(&s);
        let cancel = || s.threads.cancel(&s.rig.bridge, &s.project.id, "m2");
        while_settling_at(&s, at, "grep -q '^rm -f.*waiting' $in", || {
            let refused = cancel().unwrap_err().to_string();
            assert_eq!(refused, BEING_UPDATED);
        });
        // It went once, and the cancel that follows is the last word on it.
        assert_eq!(tickets_sent(&s).len(), 2);
        cancel().unwrap();
        settle(&s, at + 2 * MINUTE);
        let sent = tickets_sent(&s);
        assert_eq!(sent.len(), 3);
        assert!(sent[2].contains("Message m2 is cancelled"));
        assert!(!kept(&s).contains(&"m2".to_string()));
        assert!(!waiting_file(&s).exists());
    }

    #[test]
    fn a_joined_message_sent_again_as_yoke_quits_isn_t_sent_a_third_time() {
        let s = Swarm::on("box");
        let at = about_to_go_again(&s);
        crate::chat::deliver::crash::AT.set(Some("waiting resent"));
        let quit = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| settle(&s, at)));
        assert!(quit.is_err());
        assert_eq!(tickets_sent(&s).len(), 2);
        // Started again: the ticket it went with isn't known, and the one it joined is over.
        let t = Threads::new(s.rig.bridge.store().dir());
        for later in [at + MINUTE, at + 3 * MINUTE, at + 6 * MINUTE] {
            t.settle_waiting(&s.rig.bridge, &s.project.id, &HashSet::new(), later);
        }
        // Nor by Yoke's own retries, though the swarm says the ticket it joined failed.
        s.says(&[("sous", idle())], &[("t1", "sous", "failed")]);
        t.ask_again_on_its_own();
        let later = at + 60 * MINUTE;
        t.resume_deliveries(&s.rig.bridge, &s.project.id, &HashSet::new(), later);
        t.retry_unanswered(&s.rig.bridge, &s.project.id, &HashSet::new(), later);
        assert_eq!(tickets_sent(&s).len(), 2);
    }

    #[test]
    fn a_joined_message_goes_again_once_its_mac_is_back_but_not_after_one_that_may_have_gone() {
        let s = Swarm::on("box");
        let at = about_to_go_again(&s);
        let wake = s.rig.unreachable_for_tickets();
        settle(&s, at);
        assert_eq!(tickets_sent(&s).len(), 1);
        assert!(kept(&s).contains(&"m2".to_string()));
        wake();
        // This time the swarm takes it, and its answer can't be read.
        s.rig
            .kitchen_cases("  ticket) echo 'ERR_KITCHEN UNSUPPORTED: response' >&2; exit 1 ;;");
        for later in [2, 4, 6] {
            settle(&s, at + later * MINUTE);
            let sent = tickets_sent(&s);
            assert_eq!(sent.len(), 2);
            assert!(sent[1].contains("second"), "{}", sent[1]);
        }
    }

    #[test]
    fn a_message_being_cancelled_or_asked_again_is_not_sent_again_beside_that() {
        let s = Swarm::on("box");
        let at = about_to_go_again(&s);
        // By another process of Yoke's.
        let other = Threads::new(s.rig.bridge.store().dir());
        let held = other.take_turn(&s.project.id, "m2").unwrap().unwrap();
        settle(&s, at);
        assert_eq!(tickets_sent(&s).len(), 1);
        assert!(waiting_file(&s).exists());
        drop(held);
        settle(&s, at);
        assert_eq!(tickets_sent(&s).len(), 2);
    }

    #[test]
    fn a_message_answered_while_the_poll_looks_is_not_sent_again() {
        let s = Swarm::on("box");
        let at = about_to_go_again(&s);
        while_settling_at(&s, at, "true", || {
            s.add(Event::Reply {
                id: "m2".into(),
                at,
                file: "m2.md".into(),
                seq: None,
                is_final: true,
                from: None,
                text: "Done".into(),
            });
        });
        assert_eq!(tickets_sent(&s).len(), 1);
        settle(&s, at);
        assert!(!waiting_file(&s).exists());
        assert!(!kept(&s).contains(&"m2".to_string()));
    }

    #[test]
    fn asking_again_never_loses_its_file_to_the_poll_that_clears_the_old_copy() {
        let s = Swarm::on("box");
        first_sent(&s, "m1", "failed");
        while_settling(&s, "grep -q '^rm -f.*waiting' $in", || {
            let again =
                s.threads
                    .ask_again(&s.rig.bridge, &s.project.id, "m1", "first words", None);
            assert_eq!(again.unwrap_err().to_string(), BEING_UPDATED);
        });
        assert!(kept(&s).is_empty());
    }

    #[test]
    fn a_copy_isnt_written_once_stop_is_pressed() {
        let s = Swarm::on("box");
        first_sent(&s, "m1", "queued");
        let stop = s.rig.bridge.store().dir().join(crate::stop::FILE);
        while_settling(&s, "true", || fs::write(&stop, "").unwrap());
        assert!(!waiting_file_of(&s, "m1").exists());
        fs::remove_file(stop).unwrap();
        settle(&s, now_ms());
        assert!(waiting_file_of(&s, "m1").exists());
    }

    #[test]
    fn a_message_looked_at_before_it_is_in_the_thread_is_copied_as_soon_as_it_is() {
        let s = Swarm::on("box");
        s.says(&[("sous", idle())], &[("t1", "sous", "queued")]);
        let author = s.rig.bridge.host_author();
        s.rig
            .bridge
            .send_ticket_with_id(&s.project, "sous", "first words", None, &author, "m1")
            .unwrap();
        let (now, before) = (now_ms(), s.status_reads());
        settle(&s, now);
        settle(&s, now + 4_000);
        assert_eq!(s.status_reads() - before, 1);
        assert!(!waiting_file_of(&s, "m1").exists());
        s.message("m1", "t1");
        settle(&s, now + 8_000);
        assert!(waiting_file_of(&s, "m1").exists());
        settle(&s, now + 12_000);
        assert_eq!(s.status_reads() - before, 2);
    }

    #[test]
    fn a_copy_that_couldnt_be_written_is_written_by_the_next_look() {
        let s = Swarm::on("box");
        first_sent(&s, "m1", "queued");
        // A file where the folder goes.
        let folder = crate::waiting::folder(&s.project.id, "sous");
        let folder = s.rig.dir.path().join(folder);
        fs::create_dir_all(folder.parent().unwrap()).unwrap();
        fs::write(&folder, "").unwrap();
        let (now, before) = (now_ms(), s.status_reads());
        settle(&s, now);
        assert!(!waiting_file_of(&s, "m1").exists());
        // While it can't be, the polls in between ask the swarm nothing.
        settle(&s, now + 4_000);
        assert_eq!(s.status_reads() - before, 1);
        fs::remove_file(&folder).unwrap();
        settle(&s, now + LOOK_MS);
        assert!(waiting_file_of(&s, "m1").exists());
    }

    #[test]
    fn a_copy_that_a_failed_cancel_left_goes_once_its_ticket_starts() {
        let s = Swarm::on("box");
        let at = about_to_go_again(&s);
        settle(&s, at);
        settle(&s, at);
        let file = waiting_file(&s);
        assert!(file.exists());
        // Its Mac takes neither the delete nor the notice.
        s.rig.kitchen_cases("  ticket) echo no >&2; exit 1 ;;");
        let folder = file.parent().unwrap();
        let may = |mode| fs::set_permissions(folder, fs::Permissions::from_mode(mode)).unwrap();
        may(0o500);
        let cancelled = s.threads.cancel(&s.rig.bridge, &s.project.id, "m2");
        may(0o700);
        cancelled.unwrap_err();
        assert!(file.exists());
        s.says(&[("sous", idle())], &[("t2", "sous", "completed")]);
        settle(&s, at + MINUTE);
        assert!(!file.exists());
    }

    #[test]
    fn a_message_is_cancelled_only_once_its_copy_is_written() {
        let s = Swarm::on("box");
        first_sent(&s, "m1", "queued");
        let cancel = || s.threads.cancel(&s.rig.bridge, &s.project.id, "m1");
        while_settling(&s, WRITES, || {
            assert_eq!(cancel().unwrap_err().to_string(), BEING_UPDATED);
        });
        assert!(waiting_file_of(&s, "m1").exists());
        cancel().unwrap();
        assert!(!waiting_file_of(&s, "m1").exists());
        assert!(kept(&s).is_empty());
    }

    #[test]
    fn a_look_with_nothing_to_write_or_delete_refuses_no_cancel() {
        let s = Swarm::on("box");
        first_sent(&s, "m1", "queued");
        let now = now_ms();
        settle(&s, now);
        while_settling_at(&s, now + LOOK_MS, "true", || {
            s.threads
                .cancel(&s.rig.bridge, &s.project.id, "m1")
                .unwrap();
        });
        assert!(!waiting_file_of(&s, "m1").exists());
        assert!(kept(&s).is_empty());
    }

    #[test]
    fn asking_again_never_loses_its_file_to_the_poll_that_clears_a_resent_copy() {
        let s = Swarm::on("box");
        let at = about_to_go_again(&s);
        settle(&s, at);
        settle(&s, at);
        assert!(waiting_file(&s).exists());
        // Its own ticket failed, and a later message of the person's is queued.
        s.says(
            &[("sous", idle())],
            &[
                ("t1", "sous", "failed"),
                ("t2", "sous", "failed"),
                ("t3", "sous", "queued"),
            ],
        );
        let dir = s.rig.bridge.store().dir();
        crate::waiting::set_last_ticket(dir, &s.project.id, "sous", "t3").unwrap();
        let again = || {
            s.threads
                .ask_again(&s.rig.bridge, &s.project.id, "m2", "second", None)
        };
        while_settling_at(&s, at + LOOK_MS, "grep -q '^rm -f.*waiting' $in", || {
            assert_eq!(again().unwrap_err().to_string(), BEING_UPDATED);
        });
        again().unwrap();
        assert_eq!(crate::waiting::kept(dir, "m2").unwrap().ticket, "t3");
        assert!(waiting_file(&s).exists());
    }

    /// m1, with a copy and a failed ticket, asked again while a later message is queued and its
    /// folder takes no writes. `ticket`: what the swarm says to the ticket it goes as instead.
    fn asked_again_with_no_copy_written(s: &Swarm, ticket: &str) -> crate::bridge::Result<()> {
        first_sent(s, "m1", "queued");
        settle(s, now_ms());
        let file = waiting_file_of(s, "m1");
        assert!(file.exists());
        s.says(
            &[("sous", idle())],
            &[
                ("t1", "sous", "failed"),
                ("t3", "sous", "queued"),
                ("t4", "sous", "queued"),
            ],
        );
        let dir = s.rig.bridge.store().dir();
        crate::waiting::set_last_ticket(dir, &s.project.id, "sous", "t3").unwrap();
        s.rig.kitchen_cases(ticket);
        let folder = file.parent().unwrap();
        let may = |mode| fs::set_permissions(folder, fs::Permissions::from_mode(mode)).unwrap();
        may(0o500);
        let again = s
            .threads
            .ask_again(&s.rig.bridge, &s.project.id, "m1", "first words", None);
        may(0o700);
        again.map(drop)
    }

    #[test]
    fn a_message_asked_again_whose_copy_cant_be_written_leaves_none_once_cancelled() {
        let s = Swarm::on("box");
        let queued = r#"  ticket) echo '{"status":"queued","ticket":"t4"}' ;;"#;
        asked_again_with_no_copy_written(&s, queued).unwrap();
        // It went as its own ticket, not in the queued one.
        assert_eq!(tickets_sent(&s).len(), 2);
        assert_eq!(
            crate::waiting::kept(s.rig.bridge.store().dir(), "m1")
                .unwrap()
                .ticket,
            "t4"
        );
        s.threads
            .cancel(&s.rig.bridge, &s.project.id, "m1")
            .unwrap();
        assert!(!waiting_file_of(&s, "m1").exists());
        assert!(kept(&s).is_empty());
    }

    #[test]
    fn a_message_asked_again_that_couldnt_go_at_all_still_has_its_old_copy_removed() {
        let s = Swarm::on("box");
        asked_again_with_no_copy_written(&s, REFUSED).unwrap_err();
        assert!(waiting_file_of(&s, "m1").exists());
        // Its first ticket is over, so the next look takes the copy away.
        settle(&s, now_ms() + LOOK_MS);
        assert!(!waiting_file_of(&s, "m1").exists());
        assert!(kept(&s).is_empty());
    }

    const LOST: &str = "  ticket) echo 'connection lost' >&2; exit 1 ;;";
    const REFUSED: &str = "  ticket) echo 'ERR_KITCHEN unknown cook sous' >&2; exit 1 ;;";

    /// How many tickets there are after m2, which joined t1, is asked again once t1 failed, the
    /// swarm says `ticket` to it, and two minutes pass. `queued`: a later message of the person's
    /// is queued for it to join, with a folder that takes no writes.
    fn tickets_after_a_joined_one_is_asked_again(ticket: &str, queued: bool) -> usize {
        let s = Swarm::on("box");
        two_sent(&s);
        s.message("m2", "t1");
        let folder = waiting_file(&s).parent().unwrap().to_path_buf();
        s.says(
            &[("sous", idle())],
            &[("t1", "sous", "failed"), ("t3", "sous", "queued")],
        );
        if queued {
            let dir = s.rig.bridge.store().dir();
            crate::waiting::set_last_ticket(dir, &s.project.id, "sous", "t3").unwrap();
        }
        s.rig.kitchen_cases(ticket);
        let may = |mode| fs::set_permissions(&folder, fs::Permissions::from_mode(mode)).unwrap();
        may(0o500);
        let _ = (s.threads).ask_again(&s.rig.bridge, &s.project.id, "m2", "second", None);
        may(0o700);
        assert_eq!(tickets_sent(&s).len(), 2);
        let now = now_ms();
        for minutes in 0..3 {
            settle(&s, now + minutes * MINUTE);
        }
        assert!(!waiting_file(&s).exists());
        tickets_sent(&s).len()
    }

    #[test]
    fn a_joined_message_asked_again_isnt_sent_once_more_when_that_may_have_gone() {
        for queued in [true, false] {
            let after = |ticket| tickets_after_a_joined_one_is_asked_again(ticket, queued);
            assert_eq!(after(LOST), 2, "queued: {queued}");
            // One the swarm took but named no ticket for.
            assert_eq!(after("  ticket) echo ok ;;"), 2, "queued: {queued}");
            // Refused before it was queued, it still goes again on its own, at each look.
            assert_eq!(after(REFUSED), 4, "queued: {queued}");
        }
    }

    #[test]
    fn a_joined_message_that_may_have_gone_again_keeps_its_file_until_the_ticket_it_joined_ends() {
        let s = Swarm::on("box");
        two_sent(&s);
        s.message("m2", "t1");
        // The Mac's connection drops for the read and the ticket.
        s.unreadable(true);
        s.rig.kitchen_cases(LOST);
        (s.threads)
            .ask_again(&s.rig.bridge, &s.project.id, "m2", "second", None)
            .unwrap_err();
        assert_eq!(tickets_sent(&s).len(), 2);
        s.unreadable(false);
        let now = now_ms();
        for (minutes, status, there) in [
            (0, "queued", true),
            (2, "delivered", true),
            (4, "paused", true),
            (6, "completed", true),
            (8, "completed", false),
        ] {
            s.says(&[("sous", idle())], &[("t1", "sous", status)]);
            settle(&s, now + minutes * MINUTE);
            assert_eq!(waiting_file(&s).exists(), there, "{status} at {minutes}");
        }
        assert!(!kept(&s).contains(&"m2".to_string()));
        assert_eq!(tickets_sent(&s).len(), 2);
    }

    /// From here on, a file written to the waiting folder lands and the write says it failed.
    fn writes_land_but_fail(s: &Swarm) {
        let d = s.rig.dir.path();
        fs::rename(d.join("ssh"), d.join("ssh-real")).unwrap();
        fs::write(
            d.join("ssh"),
            format!(
                "#!/bin/sh\nin={0}/in.$$; cat > $in; {0}/ssh-real \"$@\" < $in; code=$?\nif {WRITES}; then exit 1; fi\nexit $code\n",
                d.display()
            ),
        )
        .unwrap();
        fs::set_permissions(d.join("ssh"), fs::Permissions::from_mode(0o755)).unwrap();
    }

    /// m2, new, sent while the person's m1 is queued as t1: its copy lands though the write fails,
    /// and the swarm says `ticket` to the ticket it goes as instead.
    fn new_one_whose_copy_landed(s: &Swarm, ticket: &str) -> crate::bridge::Result<()> {
        first_sent(s, "m1", "queued");
        writes_land_but_fail(s);
        s.rig.kitchen_cases(ticket);
        let author = s.rig.bridge.host_author();
        (s.rig.bridge)
            .send_ticket_with_id(&s.project, "sous", "second", None, &author, "m2")
            .map(drop)
    }

    #[test]
    fn a_new_message_whose_copy_landed_though_its_write_failed_leaves_none_once_cancelled() {
        let s = Swarm::on("box");
        let queued = r#"  ticket) echo '{"status":"queued","ticket":"t2"}' ;;"#;
        new_one_whose_copy_landed(&s, queued).unwrap();
        // It went as its own ticket.
        assert_eq!(tickets_sent(&s).len(), 2);
        let landed = waiting_file(&s);
        assert!(landed.exists());
        s.message("m2", "t2");
        s.says(
            &[("sous", idle())],
            &[("t1", "sous", "queued"), ("t2", "sous", "queued")],
        );
        // The copy its own ticket waits with is that same file.
        settle(&s, now_ms());
        assert_eq!(waiting_file(&s), landed);
        (s.threads)
            .cancel(&s.rig.bridge, &s.project.id, "m2")
            .unwrap();
        assert!(!waiting_file(&s).exists());
        assert!(!kept(&s).contains(&"m2".to_string()));
    }

    #[test]
    fn a_new_message_that_was_refused_leaves_no_copy_for_the_agent_to_answer() {
        let s = Swarm::on("box");
        new_one_whose_copy_landed(&s, REFUSED).unwrap_err();
        assert!(!waiting_file(&s).exists());
        assert!(!kept(&s).contains(&"m2".to_string()));
    }

    #[test]
    fn a_new_message_that_may_have_gone_loses_its_copy_when_the_one_ahead_starts() {
        let s = Swarm::on("box");
        new_one_whose_copy_landed(&s, LOST).unwrap_err();
        assert!(waiting_file(&s).exists());
        s.says(&[("sous", idle())], &[("t1", "sous", "delivered")]);
        settle(&s, now_ms());
        assert!(!waiting_file(&s).exists());
        assert!(!kept(&s).contains(&"m2".to_string()));
        assert_eq!(tickets_sent(&s).len(), 2);
    }

    #[test]
    fn a_message_sent_after_a_restart_leaves_one_copy_at_most_when_its_write_landed_but_failed() {
        use crate::chat::deliver::{delivery, handoff_of};
        let taken = r#"  ticket) echo '{"status":"queued","ticket":"t2"}' ;;"#;
        for (ticket, copies) in [(taken, true), (REFUSED, false)] {
            let s = Swarm::on("box");
            first_sent(&s, "m1", "queued");
            // Yoke quit once m2 was saved, before anything of it went out.
            s.add(Event::Sent {
                id: "m2".into(),
                at: now_ms(),
                text: "second".into(),
                to: s.project.id.clone(),
                label: "AP".into(),
                cook: None,
                context: None,
                author: s.rig.bridge.host_author(),
                ticket: None,
                group_id: None,
                unwatched: false,
            });
            s.add(delivery("m2", 1, Delivered::Saved, None));
            writes_land_but_fail(&s);
            s.rig.kitchen_cases(ticket);
            let t = Threads::new(s.rig.bridge.store().dir());
            t.ask_again_on_its_own();
            t.resume_deliveries(&s.rig.bridge, &s.project.id, &HashSet::new(), now_ms());
            // m1's ticket, and the one try at m2's.
            assert_eq!(tickets_sent(&s).len(), 2, "{ticket}");
            let events = t.load(&s.project.id).unwrap();
            let state = handoff_of(&events, "m2").unwrap().state;
            assert_eq!(state == Delivered::Queued, copies, "{state:?}");
            assert_eq!(waiting_file(&s).exists(), copies, "{ticket}");
            assert_eq!(kept(&s).contains(&"m2".to_string()), copies, "{ticket}");
        }
    }

    #[test]
    fn a_copy_that_landed_though_its_write_failed_goes_with_a_message_sent_again_before() {
        let s = Swarm::on("box");
        let at = about_to_go_again(&s);
        settle(&s, at);
        // Its own ticket has started, so it has no copy.
        s.says(
            &[("sous", idle())],
            &[("t2", "sous", "failed"), ("t3", "sous", "queued")],
        );
        settle(&s, at + LOOK_MS);
        let dir = s.rig.bridge.store().dir();
        assert_eq!(
            crate::waiting::kept(dir, "m2").unwrap().copy,
            crate::waiting::Copied::No
        );
        assert!(!waiting_file(&s).exists());
        crate::waiting::set_last_ticket(dir, &s.project.id, "sous", "t3").unwrap();
        s.rig.kitchen_cases(REFUSED);
        writes_land_but_fail(&s);
        (s.threads)
            .ask_again(&s.rig.bridge, &s.project.id, "m2", "second", None)
            .unwrap_err();
        assert!(waiting_file(&s).exists());
        for minutes in 1..4 {
            settle(&s, at + LOOK_MS + minutes * MINUTE);
        }
        assert!(!waiting_file(&s).exists());
    }

    #[test]
    fn a_message_isnt_cancelled_while_what_is_kept_cant_be_read() {
        let s = Swarm::on("box");
        first_sent(&s, "m1", "queued");
        settle(&s, now_ms());
        let file = s.rig.bridge.store().dir().join("waiting-messages.json");
        let was = fs::read(&file).unwrap();
        fs::write(&file, "{").unwrap();
        let cancel = || s.threads.cancel(&s.rig.bridge, &s.project.id, "m1");
        assert_eq!(
            cancel().unwrap_err().to_string(),
            crate::bridge::NOT_WITHDRAWN
        );
        assert_eq!(tickets_sent(&s).len(), 1);
        fs::write(&file, was).unwrap();
        cancel().unwrap();
        assert!(!waiting_file_of(&s, "m1").exists());
    }

    /// A cancel of m1 that deletes its copy, and whose notice the swarm then refuses.
    fn cancel_refused(s: &Swarm) {
        s.rig.kitchen_cases("  ticket) echo no >&2; exit 1 ;;");
        s.threads
            .cancel(&s.rig.bridge, &s.project.id, "m1")
            .unwrap_err();
        assert!(!waiting_file_of(s, "m1").exists());
    }

    #[test]
    fn a_message_whose_cancel_didnt_go_has_its_copy_again_at_the_next_poll() {
        let s = Swarm::on("box");
        first_sent(&s, "m1", "queued");
        let now = now_ms();
        settle(&s, now);
        cancel_refused(&s);
        settle(&s, now + 4_000);
        assert!(waiting_file_of(&s, "m1").exists());
        // Once: the polls after it wait for the next look, as before.
        let before = s.status_reads();
        settle(&s, now + 8_000);
        assert_eq!(s.status_reads(), before);
    }

    #[test]
    fn a_cancel_that_didnt_go_while_the_poll_looks_leaves_the_copy_to_the_next_poll() {
        let s = Swarm::on("box");
        first_sent(&s, "m1", "queued");
        let now = now_ms();
        settle(&s, now);
        while_settling_at(&s, now + LOOK_MS, "true", || cancel_refused(&s));
        settle(&s, now + LOOK_MS + 4_000);
        assert!(waiting_file_of(&s, "m1").exists());
    }

    #[test]
    fn a_cancel_that_didnt_go_while_the_poll_looks_at_another_message_leaves_the_copy_to_it() {
        let s = Swarm::on("box");
        first_sent(&s, "m0", "delivered");
        s.rig
            .kitchen_cases(r#"  ticket) echo '{"status":"queued","ticket":"t2"}' ;;"#);
        let author = s.rig.bridge.host_author();
        s.rig
            .bridge
            .send_ticket_with_id(&s.project, "sous", "later words", None, &author, "m1")
            .unwrap();
        s.message("m1", "t2");
        s.says(
            &[("sous", idle())],
            &[("t1", "sous", "queued"), ("t2", "sous", "queued")],
        );
        let now = now_ms();
        settle(&s, now);
        assert!(waiting_file_of(&s, "m1").exists());
        // Held at m0's ticket, with m1's still to be looked up.
        while_settling_at(&s, now + LOOK_MS, "true", || cancel_refused(&s));
        settle(&s, now + LOOK_MS + 4_000);
        assert!(waiting_file_of(&s, "m1").exists());
    }

    #[test]
    fn a_copy_that_stop_cut_short_is_written_right_after_resume() {
        let s = Swarm::on("box");
        first_sent(&s, "m1", "queued");
        let stop = s.rig.bridge.store().dir().join(crate::stop::FILE);
        // A file where the folder goes, so the write fails.
        let folder = crate::waiting::folder(&s.project.id, "sous");
        let folder = s.rig.dir.path().join(folder);
        fs::create_dir_all(folder.parent().unwrap()).unwrap();
        fs::write(&folder, "").unwrap();
        let now = now_ms();
        while_settling_at(&s, now, WRITES, || fs::write(&stop, "").unwrap());
        assert!(!waiting_file_of(&s, "m1").exists());
        fs::remove_file(&folder).unwrap();
        fs::remove_file(stop).unwrap();
        settle(&s, now + 4_000);
        assert!(waiting_file_of(&s, "m1").exists());
    }

    #[test]
    fn a_message_is_kept_until_its_cancel_is_done_so_a_quit_in_between_loses_no_file() {
        let mut s = Swarm::on("box");
        first_sent(&s, "m1", "queued");
        let now = now_ms();
        settle(&s, now);
        let file = s.rig.bridge.store().dir().join("waiting-messages.json");
        let mut then = Vec::new();
        while_held(
            &s,
            "grep -q '^rm -f.*waiting' $in",
            || {
                s.rig.kitchen_cases("  ticket) echo no >&2; exit 1 ;;");
                let cancelled = s.threads.cancel(&s.rig.bridge, &s.project.id, "m1");
                cancelled.unwrap_err();
            },
            || then = fs::read(&file).unwrap(),
        );
        assert!(!waiting_file_of(&s, "m1").exists());
        // As a quit just after the delete leaves it.
        fs::write(&file, then).unwrap();
        s.restart();
        settle(&s, now + 4_000);
        assert!(waiting_file_of(&s, "m1").exists());
        s.says(&[("sous", idle())], &[("t1", "sous", "delivered")]);
        settle(&s, now + 2 * LOOK_MS);
        assert!(!waiting_file_of(&s, "m1").exists());
    }

    #[test]
    fn a_look_that_stop_cut_short_is_made_again_after_resume() {
        let s = Swarm::on("box");
        first_sent(&s, "m1", "queued");
        let stop = s.rig.bridge.store().dir().join(crate::stop::FILE);
        let now = now_ms();
        while_settling_at(&s, now, "true", || {
            fs::write(&stop, "").unwrap();
            s.unreadable(true);
        });
        assert!(!waiting_file_of(&s, "m1").exists());
        s.unreadable(false);
        fs::remove_file(stop).unwrap();
        settle(&s, now + 4_000);
        assert!(waiting_file_of(&s, "m1").exists());
    }

    #[test]
    fn a_message_sent_again_while_the_poll_looks_stays_kept() {
        let s = Swarm::on("box");
        first_sent(&s, "m1", "failed");
        // Someone else's later message is the queued ticket it joins.
        let dir = s.rig.bridge.store().dir();
        crate::waiting::set_last_ticket(dir, &s.project.id, "sous", "t5").unwrap();
        s.says(
            &[("sous", idle())],
            &[("t1", "sous", "failed"), ("t5", "sous", "queued")],
        );
        while_settling(&s, "true", || {
            let entry = crate::waiting::kept(dir, "m1").unwrap();
            let again = crate::waiting::Entry {
                ticket: "t5".into(),
                first: false,
                ..entry
            };
            // The file it joined with, under the same name as its copy.
            let folder = crate::waiting::folder(&s.project.id, "sous");
            let folder = s.rig.dir.path().join(folder);
            fs::create_dir_all(&folder).unwrap();
            let name = crate::waiting::file_name(again.at, "m1");
            fs::write(folder.join(name), "again").unwrap();
            crate::waiting::keep(dir, again).unwrap();
        });
        assert_eq!(kept(&s), ["m1"]);
        assert!(waiting_file_of(&s, "m1").exists());
    }

    #[test]
    fn a_joined_message_sent_again_has_a_copy_only_while_its_own_ticket_waits() {
        let s = Swarm::on("box");
        two_sent(&s);
        s.message("m2", "t1");
        s.rig
            .kitchen_cases(r#"  ticket) echo '{"status":"queued","ticket":"t2"}' ;;"#);
        s.says(
            &[("sous", idle())],
            &[("t1", "sous", "completed"), ("t2", "sous", "queued")],
        );
        let now = now_ms();
        for minutes in 0..3 {
            settle(&s, now + minutes * MINUTE);
        }
        assert_eq!(tickets_sent(&s).len(), 2);
        assert!(waiting_file(&s).exists());
        s.says(&[("sous", idle())], &[("t2", "sous", "delivered")]);
        settle(&s, now + 3 * MINUTE);
        assert!(!waiting_file(&s).exists());
        assert!(kept(&s).contains(&"m2".to_string()));
    }

    #[test]
    fn a_ticket_the_thread_doesnt_show_is_never_put_in_the_folder() {
        let s = Swarm::on("box");
        s.says(&[("eng", idle())], &[("t1", "eng", "queued")]);
        // As automatic staffing briefs an agent.
        let author = s.rig.bridge.host_author();
        s.rig
            .bridge
            .send_ticket_with(&s.project, "eng", "Run bd prime.", None, &author)
            .unwrap();
        settle(&s, now_ms());
        let folder = crate::waiting::folder(&s.project.id, "eng");
        assert!(!s.rig.dir.path().join(folder).exists());
    }

    #[test]
    fn sending_waits_on_nothing_once_the_ticket_is_queued() {
        let s = Swarm::on("box");
        let read = s.rig.dir.path().join("status-read");
        let hook = format!("touch {}", read.display());
        fs::write(s.rig.dir.path().join("on-status"), hook).unwrap();
        first_sent(&s, "m1", "queued");
        assert!(!read.exists());
        settle(&s, now_ms());
        assert!(read.exists() && waiting_file_of(&s, "m1").exists());
    }

    /// Messages "m1" and "m2" to the agent eng, m2 joined to m1's ticket t1. The swarm then
    /// queues tickets as t2 and refuses one for eng, which is about to leave it.
    pub(crate) fn sent_to_eng(s: &Swarm) {
        s.says(&[("eng", idle())], &[("t1", "eng", "queued")]);
        let author = s.rig.bridge.host_author();
        for id in ["m1", "m2"] {
            let sent = s
                .rig
                .bridge
                .send_ticket_with_id(&s.project, "eng", id, None, &author, id)
                .unwrap();
            assert_eq!(sent.ticket_id().as_deref(), Some("t1"));
        }
        s.add(Event::Sent {
            id: "m2".into(),
            at: s.sent,
            text: "Fix the login page".into(),
            to: s.project.id.clone(),
            label: "eng".into(),
            cook: Some("eng".into()),
            context: None,
            author: Author::default(),
            ticket: Some("t1".into()),
            group_id: None,
            unwatched: false,
        });
        s.rig.kitchen_cases(
            r#"  ticket) case " $* " in *" -- eng "*) to_eng=1 ;; esac
    if [ -n "$to_eng" ]; then echo "ERR_KITCHEN unknown cook eng; available: eng-2" >&2; exit 1; fi
    echo '{"status":"queued","ticket":"t2"}' ;;"#,
        );
    }

    /// What the move of eng to another account records: its replacement is eng-2.
    pub(crate) fn eng_moved(s: &Swarm) {
        moved(s, "eng", "eng-2");
    }

    fn moved(s: &Swarm, cook: &str, renamed: &str) {
        let moved = crate::limit_move::Move {
            project: s.project.id.clone(),
            cook: cook.into(),
            from: "a".into(),
            from_label: "a".into(),
            to: "b".into(),
            to_label: "b".into(),
            active: None,
            renamed: Some(renamed.into()),
            at_percent: None,
        };
        let store = s.rig.bridge.store();
        crate::limit_move::log_move(store, &moved, "auto", crate::limit_move::now_secs()).unwrap();
    }

    /// The tickets sent after the first, as (agent, text).
    pub(crate) fn sent_again(s: &Swarm) -> Vec<(String, String)> {
        let calls = s.rig.calls().into_iter().filter(|c| c[0] == "ticket");
        calls
            .skip(1)
            .map(|c| (c[c.len() - 2].clone(), c.last().unwrap().clone()))
            .collect()
    }

    #[test]
    fn a_joined_message_goes_again_once_to_the_agent_its_ticket_was_handed_to() {
        let s = Swarm::on("box");
        sent_to_eng(&s);
        crate::limit_move::record_ticket_move(
            s.rig.bridge.store(),
            &s.project.id,
            "t1",
            crate::limit_move::TicketRoute {
                ticket: "t9".into(),
                cook: "eng-2".into(),
                at: now_ms(),
            },
        )
        .unwrap();
        eng_moved(&s);
        let team = [("eng-2", idle())];
        let now = now_ms();
        // The replacement has the ticket it joined, so it may still answer it there.
        s.says(
            &team,
            &[("t1", "eng", "interrupted"), ("t9", "eng-2", "queued")],
        );
        for minutes in 0..3 {
            settle(&s, now + minutes * MINUTE);
        }
        assert!(sent_again(&s).is_empty());
        // Its new ticket is looked at no more often than any other.
        let reads = s.status_reads();
        settle(&s, now + 2 * MINUTE + 4_000);
        assert_eq!(s.status_reads(), reads);
        s.says(
            &team,
            &[
                ("t1", "eng", "interrupted"),
                ("t9", "eng-2", "completed"),
                ("t2", "eng-2", "delivered"),
            ],
        );
        for minutes in 3..8 {
            settle(&s, now + minutes * MINUTE);
        }
        let again = sent_again(&s);
        assert_eq!(again.len(), 1, "{again:?}");
        assert_eq!(again[0].0, "eng-2");
        assert!(again[0].1.contains("~/.yoke/replies/m2.md"));
    }

    #[test]
    fn a_joined_message_whose_ticket_ended_before_the_move_goes_to_the_replacement() {
        let s = Swarm::on("box");
        sent_to_eng(&s);
        eng_moved(&s);
        s.says(
            &[("eng-2", idle())],
            &[("t1", "eng", "completed"), ("t2", "eng-2", "delivered")],
        );
        let now = now_ms();
        for minutes in 0..4 {
            settle(&s, now + minutes * MINUTE);
        }
        let again = sent_again(&s);
        assert_eq!(again.len(), 1, "{again:?}");
        assert_eq!(again[0].0, "eng-2");
        // It is told to look in its own folder, where later messages to it are left.
        let folder = |agent| format!("~/.yoke/waiting/{}/{agent}/", s.project.id);
        assert!(again[0].1.contains(&folder("eng-2")), "{}", again[0].1);
        assert!(!again[0].1.contains(&folder("eng")), "{}", again[0].1);
        // A note that nobody took it up, and a cancel, name the agent that has it.
        s.says(&[("eng-2", idle())], &[("t2", "eng-2", "queued")]);
        s.looks(270, 600);
        let notes = s.notes();
        assert!(notes[0].contains("eng-2 isn't working"), "{notes:?}");
        s.threads
            .cancel(&s.rig.bridge, &s.project.id, "m2")
            .unwrap();
        let calls = s.rig.calls();
        let notice = calls.last().unwrap().last().unwrap();
        assert!(notice.contains("to your cook eng-2"), "{notice}");
    }

    #[test]
    fn a_replacement_holds_the_message_that_waited_for_the_agent_it_replaced() {
        let s = Swarm::on(LOCAL);
        sent_to_eng(&s);
        let holds = |cook| s.threads.holds_message(&s.rig.bridge, &s.project, cook);
        assert!(holds("eng") && !holds("eng-2"));
        eng_moved(&s);
        assert!(holds("eng-2") && !holds("eng"));
        // Each message holds it until answered.
        for (id, still) in [("m1", true), ("m2", false)] {
            s.add(Event::Reply {
                id: id.into(),
                at: now_ms(),
                file: format!("{id}.md"),
                seq: None,
                is_final: true,
                from: None,
                text: "Done".into(),
            });
            assert_eq!(holds("eng-2"), still, "{id}");
        }
    }

    #[test]
    fn a_joined_message_whose_ticket_failed_before_the_move_goes_to_a_replacement_that_is_there() {
        for (team, there) in [("eng-2", true), ("sous", false)] {
            let s = Swarm::on("box");
            sent_to_eng(&s);
            eng_moved(&s);
            s.says(
                &[(team, idle())],
                &[("t1", "eng", "failed"), ("t2", "eng-2", "delivered")],
            );
            // Yoke starts when the message has waited for ten minutes, and polls as it does.
            for seconds in [600, 630, 660, 690, 720] {
                s.look(seconds);
                settle(&s, s.sent + seconds * 1000);
            }
            let again: Vec<_> = sent_again(&s).into_iter().map(|(to, _)| to).collect();
            let expected: &[&str] = if there { &["eng-2"] } else { &[] };
            assert_eq!(again, expected, "{:?}", s.notes());
            assert_eq!(left_notes(&s), usize::from(!there), "{:?}", s.notes());
            assert_eq!(kept(&s).contains(&"m2".to_string()), there);
            // Sent on without a word to the person, it is still looked for where it went.
            if there {
                assert_eq!(s.notes(), Vec::<String>::new());
                s.says(&[("eng-2", idle())], &[("t2", "eng-2", "queued")]);
                s.threads.looks.lock().unwrap().clear();
                s.looks(750, 780);
                let notes = s.notes();
                assert!(notes[0].contains("eng-2 isn't working"), "{notes:?}");
            }
        }
    }

    #[test]
    fn a_joined_message_that_cant_be_sent_on_for_five_minutes_is_noted() {
        let s = Swarm::on("box");
        sent_to_eng(&s);
        eng_moved(&s);
        s.rig
            .kitchen_cases(r#"  ticket) echo "ERR_KITCHEN unknown kitchen k" >&2; exit 1 ;;"#);
        s.says(&[("eng-2", idle())], &[("t1", "eng", "failed")]);
        let poll = |seconds| {
            s.look(seconds);
            settle(&s, s.sent + seconds * 1000);
        };
        (600..900).step_by(30).for_each(poll);
        assert!(sent_again(&s).len() > 1);
        assert_eq!(s.notes(), Vec::<String>::new());
        poll(900);
        let notes = s.notes();
        assert!(
            notes.len() == 1 && notes[0].contains("Can't tell whether eng-2"),
            "{notes:?}"
        );
    }

    #[test]
    fn a_joined_message_refused_because_its_agent_is_gone_is_kept_and_tried_again() {
        let s = Swarm::on("box");
        sent_to_eng(&s);
        s.says(&[("sous", idle())], &[("t1", "eng", "completed")]);
        let now = now_ms();
        settle(&s, now);
        settle(&s, now + MINUTE);
        assert_eq!(sent_again(&s).len(), 1);
        let dir = s.rig.bridge.store().dir();
        assert!(!crate::waiting::kept(dir, "m2").unwrap().resent);
        // At the next look at its ticket, not at every poll.
        settle(&s, now + MINUTE + 4_000);
        assert_eq!(sent_again(&s).len(), 1);
        settle(&s, now + 2 * MINUTE);
        assert_eq!(sent_again(&s).len(), 2);
        // The swarm takes it once a replacement is known.
        eng_moved(&s);
        settle(&s, now + 3 * MINUTE);
        let again = sent_again(&s);
        assert_eq!(again.len(), 3);
        assert_eq!(again[2].0, "eng-2");
        assert!(crate::waiting::kept(dir, "m2").unwrap().resent);
    }

    /// "m2" kept for eng, which left with no replacement, and refused at `at` for the first time.
    fn refused_since(s: &Swarm, at: u64) {
        s.says(&[("sous", idle())], &[("t1", "eng", "completed")]);
        settle(s, at - MINUTE);
        settle(s, at);
        assert_eq!(sent_again(s).len(), 1);
    }

    fn left_notes(s: &Swarm) -> usize {
        (s.notes().iter())
            .filter(|n| n.contains("has left the swarm") && n.contains("Send it to another agent"))
            .count()
    }

    #[test]
    fn a_joined_message_whose_agent_is_gone_for_five_minutes_is_left_to_the_person() {
        let s = Swarm::on("box");
        sent_to_eng(&s);
        let at = now_ms();
        refused_since(&s, at);
        settle(&s, at + 4 * MINUTE);
        assert_eq!(left_notes(&s), 0);
        // The person is told, though the ticket it joined ended well.
        settle(&s, at + 5 * MINUTE);
        assert_eq!(left_notes(&s), 1);
        // They may have sent it elsewhere, so it goes to nobody after that.
        let tries = sent_again(&s).len();
        eng_moved(&s);
        settle(&s, at + 6 * MINUTE);
        settle(&s, at + 8 * MINUTE);
        assert_eq!(sent_again(&s).len(), tries);
        assert_eq!(left_notes(&s), 1);
        let dir = s.rig.bridge.store().dir();
        assert!(crate::waiting::kept(dir, "m2").is_none());
    }

    #[test]
    fn a_joined_message_already_noted_replied_on_or_a_day_old_is_still_said_to_have_lost_its_agent()
    {
        let day = 24 * 60 * MINUTE;
        for (case, wait) in [("noted", 0), ("progress", 0), ("old", day)] {
            let s = Swarm::on("box");
            sent_to_eng(&s);
            if case == "noted" {
                let waiting = s
                    .threads
                    .open_index(&s.project.id, |i| i.waiting(now_ms()))
                    .unwrap();
                let m = waiting.iter().find(|m| m.id == "m2").unwrap();
                s.threads
                    .not_picked_up(&s.project.id, m, now_ms(), Why::Idle, true)
                    .unwrap();
            } else if case == "progress" {
                s.add(Event::Reply {
                    id: "m2".into(),
                    at: s.sent + MINUTE,
                    file: "m2.md".into(),
                    seq: Some(1),
                    is_final: false,
                    from: None,
                    text: "On it".into(),
                });
            }
            let at = now_ms() + wait;
            refused_since(&s, at);
            settle(&s, at + 5 * MINUTE);
            assert_eq!(left_notes(&s), 1, "{case}: {:?}", s.notes());
        }
    }

    #[test]
    fn the_five_minutes_an_agent_is_gone_do_not_count_time_under_stop() {
        let s = Swarm::on("box");
        sent_to_eng(&s);
        let at = now_ms();
        refused_since(&s, at);
        let stop = s.rig.bridge.store().dir().join(crate::stop::FILE);
        fs::write(&stop, "").unwrap();
        let resumed = at + 60 * MINUTE;
        s.look((resumed - s.sent) / 1000);
        fs::remove_file(&stop).unwrap();
        settle(&s, resumed + MINUTE);
        assert_eq!(left_notes(&s), 0);
        settle(&s, resumed + 6 * MINUTE);
        assert_eq!(left_notes(&s), 1);
    }

    #[test]
    fn a_joined_message_the_pickup_check_said_lost_its_agent_goes_to_no_replacement() {
        let s = Swarm::on("box");
        sent_to_eng(&s);
        s.says(&[("sous", idle())], &[("t1", "eng", "interrupted")]);
        s.looks(270, 600);
        assert_eq!(left_notes(&s), 1);
        eng_moved(&s);
        let now = now_ms();
        for minutes in 0..3 {
            settle(&s, now + minutes * MINUTE);
        }
        assert!(sent_again(&s).is_empty());
        assert!(!kept(&s).contains(&"m2".to_string()));
    }

    #[test]
    fn a_joined_message_asked_again_after_its_agent_was_said_to_be_gone_still_goes() {
        let s = Swarm::on("box");
        sent_to_eng(&s);
        s.says(&[("sous", idle())], &[("t1", "eng", "interrupted")]);
        s.looks(270, 600);
        assert_eq!(left_notes(&s), 1);
        eng_moved(&s);
        s.says(&[("eng-2", idle())], &[("t1", "eng", "interrupted")]);
        // It joined eng-2's queued ticket, which then ends without an answer to it.
        let dir = s.rig.bridge.store().dir();
        s.threads
            .ask_again(&s.rig.bridge, &s.project.id, "m2", "m2", None)
            .unwrap();
        let entry = crate::waiting::kept(dir, "m2").unwrap();
        let joined = crate::waiting::Entry {
            ticket: "t1".into(),
            first: false,
            ..entry
        };
        crate::waiting::keep(dir, joined).unwrap();
        let before = sent_again(&s).len();
        let now = now_ms();
        settle(&s, now);
        settle(&s, now + MINUTE);
        assert_eq!(sent_again(&s).len(), before + 1);
    }

    #[test]
    fn a_joined_message_sent_to_a_replacement_is_asked_again_there_once_that_ticket_ends() {
        let s = Swarm::on("box");
        sent_to_eng(&s);
        eng_moved(&s);
        let team = [("eng-2", idle())];
        let now = now_ms();
        s.says(&team, &[("t1", "eng", "completed")]);
        settle(&s, now);
        settle(&s, now + MINUTE);
        assert_eq!(sent_again(&s).len(), 1);
        s.says(
            &team,
            &[("t1", "eng", "completed"), ("t2", "eng-2", "completed")],
        );
        for minutes in 2..5 {
            settle(&s, now + minutes * MINUTE);
        }
        s.threads
            .ask_again(&s.rig.bridge, &s.project.id, "m2", "m2", None)
            .unwrap();
        let again = sent_again(&s);
        assert_eq!(again.len(), 2, "{again:?}");
        assert_eq!(again[1].0, "eng-2");
    }

    #[test]
    fn a_message_sent_on_to_a_replacement_that_then_moved_too_follows_it() {
        let s = Swarm::on("box");
        sent_to_eng(&s);
        eng_moved(&s);
        s.says(&[("eng-2", idle())], &[("t1", "eng", "completed")]);
        let sent_on = now_ms() - MINUTE;
        settle(&s, sent_on - MINUTE);
        settle(&s, sent_on);
        assert_eq!(sent_again(&s).len(), 1);
        moved(&s, "eng-2", "eng-3");
        s.says(&[("eng-3", idle())], &[("t2", "eng-2", "failed")]);
        // Sending it on started the wait over.
        let from = (sent_on - s.sent) / 1000;
        s.looks(from + 270, from + 420);
        let notes = s.notes();
        assert_eq!(left_notes(&s), 0, "{notes:?}");
        assert!(
            notes.len() == 1 && notes[0].contains("Can't tell whether eng-3"),
            "{notes:?}"
        );
        s.threads
            .ask_again(&s.rig.bridge, &s.project.id, "m2", "m2", None)
            .unwrap();
        assert_eq!(sent_again(&s).last().unwrap().0, "eng-3");
    }

    #[test]
    fn a_note_counts_as_told_only_for_what_yoke_says_not_for_the_words_it_quotes() {
        let note = |text: &str| Event::AgentChat {
            id: "cut-short-m2".into(),
            at: 1,
            from: AgentPeer {
                name: "Yoke".into(),
                project: "p".into(),
                mac: None,
                session: false,
                person: false,
            },
            to: AgentPeer {
                name: "you".into(),
                project: "p".into(),
                mac: None,
                session: false,
                person: false,
            },
            text: text.into(),
            file: None,
            reply_to: Some("m2".into()),
            is_final: false,
            request_hash: None,
            activity: None,
            observed: None,
            resend_of: None,
            thread: None,
        };
        let quoted = "eng isn't working on your message “Why has it said eng has left the swarm?”.";
        assert!(!told_left(&[note(quoted)], "m2"));
        let left = "eng has left the swarm, so it isn't working on your message “Hi”.";
        assert!(told_left(&[note(left)], "m2"));
        assert!(!told_left(&[note(left)], "m3"));
        let mut taken = note("eng has now picked up your message “Hi”.");
        if let Event::AgentChat { id, .. } = &mut taken {
            *id = "picked-up-m2".into();
        }
        assert!(!told_left(&[note(left), taken], "m2"));
    }

    #[test]
    fn the_note_that_a_replacement_left_too_names_the_replacement() {
        let s = Swarm::on("box");
        sent_to_eng(&s);
        eng_moved(&s);
        s.rig.kitchen_cases(
            r#"  ticket) echo "ERR_KITCHEN unknown cook eng-2; available: sous" >&2; exit 1 ;;"#,
        );
        let at = now_ms();
        refused_since(&s, at);
        settle(&s, at + 5 * MINUTE);
        let notes = s.notes();
        assert!(
            notes.len() == 1 && notes[0].contains("eng-2 has left the swarm"),
            "{notes:?}"
        );
    }

    #[test]
    fn a_joined_message_whose_replacement_failed_is_retried_there_on_its_own() {
        let s = Swarm::on("box");
        sent_to_eng(&s);
        eng_moved(&s);
        let team = [("eng-2", idle())];
        s.says(&team, &[("t1", "eng", "completed")]);
        s.threads.ask_again_on_its_own();
        let retry = |at| {
            let nobody = HashSet::new();
            (s.threads).retry_unanswered(&s.rig.bridge, &s.project.id, &nobody, at);
        };
        let now = now_ms();
        settle(&s, now);
        settle(&s, now + MINUTE);
        assert_eq!(sent_again(&s).len(), 1);
        let t2 = |status| {
            s.says(
                &team,
                &[("t1", "eng", "completed"), ("t2", "eng-2", status)],
            )
        };
        // Not beside the ticket it has.
        t2("queued");
        retry(now + 2 * MINUTE);
        assert_eq!(sent_again(&s).len(), 1);
        t2("failed");
        settle(&s, now + 3 * MINUTE);
        settle(&s, now + 4 * MINUTE);
        retry(now + 5 * MINUTE);
        let again = sent_again(&s);
        assert_eq!(again.len(), 2, "{again:?}");
        assert_eq!(again[1].0, "eng-2");
    }

    #[test]
    fn a_joined_message_whose_agent_came_back_is_sent_again_as_any_other() {
        let s = Swarm::on("box");
        sent_to_eng(&s);
        s.says(&[("sous", idle())], &[("t1", "eng", "queued")]);
        s.looks(270, 600);
        assert_eq!(left_notes(&s), 1);
        s.says(&[("eng", idle())], &[("t1", "eng", "delivered")]);
        s.look(630);
        assert!(s.notes().last().unwrap().contains("has now picked up"));
        // Its turn ends without an answer to the message that joined it.
        s.says(&[("eng", idle())], &[("t1", "eng", "completed")]);
        let now = now_ms();
        settle(&s, now);
        settle(&s, now + MINUTE);
        assert_eq!(sent_again(&s).len(), 1);
        assert!(kept(&s).contains(&"m2".to_string()));
    }
}
