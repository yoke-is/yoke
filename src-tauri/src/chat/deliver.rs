//! Sending a person's message. It is saved in the thread before anything is asked of the swarm, so
//! a crash or a swarm that is down can't lose it, and each step of handing it over is saved as an
//! [`Event::Delivery`] before it is taken:
//!
//! 1. `saved`, with the message itself, in one write. Nothing has gone.
//! 2. `sending`, just before its ticket is asked for. From here it may have gone.
//! 3. `queued`, `unconfirmed` or `refused`, once the swarm has answered.
//!
//! A message whose sender is gone (Yoke quit or crashed) is taken on by the next poll of the app:
//! one still `saved` is sent, and one left at `sending` becomes `unconfirmed`, never sent again on
//! its own. Yoke's own retries leave both alone, so a retry and a restart never both send one.
//!
//! A send that fails for certain while its sender waits is taken back out of the thread, and the
//! error says why: the words stay with whoever sent them. Nobody waits on one a restart took on,
//! so that one stays in the thread, to go later or with a note that it couldn't.

use std::fs::{File, TryLockError};
use std::os::unix::fs::MetadataExt;

use super::agent_control::Active;
use super::*;

/// What the thread says of handing a message over: its latest [`Event::Delivery`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Handoff {
    pub state: Delivered,
    pub attempt: u32,
}

/// `id`'s latest delivery; none for a message sent before those were recorded.
pub(super) fn handoff_of(events: &[Event], id: &str) -> Option<Handoff> {
    events.iter().rev().find_map(|e| match e {
        Event::Delivery {
            id: i,
            state,
            attempt,
            ..
        } if i == id => Some(Handoff {
            state: *state,
            attempt: *attempt,
        }),
        _ => None,
    })
}

/// Whether message `id` went to its swarm, or may have.
pub(super) fn went(events: &[Event], id: &str) -> bool {
    !sent_with_id(events, id).is_some_and(given_to_no_agent)
        && handoff_of(events, id)
            .is_none_or(|h| matches!(h.state, Delivered::Queued | Delivered::Unconfirmed))
}

/// A message an agent that had left was meant for went to the lead: its `Sent` line, written
/// before that was known, then reads as sent to the lead.
pub(super) fn name_who_took_it(events: &mut [Event]) {
    let took: Vec<(String, String)> = events
        .iter()
        .filter_map(|e| match e {
            Event::Delivery {
                id, lead: Some(l), ..
            } => Some((id.clone(), l.clone())),
            _ => None,
        })
        .collect();
    if took.is_empty() {
        return;
    }
    for e in events {
        if let Event::Sent {
            id, cook, label, ..
        } = e
        {
            if let Some((_, lead)) = took.iter().find(|(i, _)| i == id) {
                *cook = None;
                label.clone_from(lead);
            }
        }
    }
}

pub(super) fn delivery(id: &str, attempt: u32, state: Delivered, ticket: Option<String>) -> Event {
    Event::Delivery {
        id: id.into(),
        at: now_ms(),
        attempt,
        state,
        ticket,
        lead: None,
    }
}

/// The right to send, cancel or ask again for one message, in this process and any other on this Mac. The lock file is
/// free again when its holder dies, which is how a restart knows nobody is sending the message.
pub(super) struct Turn<'a> {
    _active: Active<'a>,
    _lock: File,
    path: PathBuf,
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        // Before the lock goes, so no one else's file is removed.
        let _ = fs::remove_file(&self.path);
    }
}

/// How a message that is in the thread stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fate {
    /// Sent, or saved and about to be. One to people is, once it is in the thread they read, and
    /// counts against its sender's day as any other when an agent is given it too.
    Sent,
    /// It couldn't be sent after a restart, and the thread says so.
    NotSent,
}

/// Why a message didn't go.
struct Undelivered {
    error: BridgeError,
    /// Its ticket was asked for, or was about to be.
    asked: bool,
}

/// Where tests end a send as a crash there would.
#[cfg(test)]
pub(super) mod crash {
    use std::cell::Cell;

    thread_local! {
        pub static AT: Cell<Option<&'static str>> = const { Cell::new(None) };
    }

    pub fn here(step: &'static str) {
        if AT.get() == Some(step) {
            AT.set(None);
            std::panic::resume_unwind(Box::new(step));
        }
    }
}
#[cfg(not(test))]
mod crash {
    pub fn here(_: &'static str) {}
}
pub(super) use crash::here as step;

impl Threads {
    /// The right to send, cancel or ask again for `id`, or none while something else, in this
    /// process or another, is doing one of those.
    pub(super) fn take_turn(&self, thread: &str, id: &str) -> Result<Option<Turn<'_>>> {
        check_name(id)?;
        let Ok(active) = self.agent_enter(thread, id) else {
            return Ok(None);
        };
        let dir = self.dir.join("sending");
        fs::create_dir_all(&dir)?;
        let path = dir.join(format!("{id}.lock"));
        loop {
            let lock = OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .open(&path)?;
            match lock.try_lock() {
                Ok(()) => {}
                Err(TryLockError::WouldBlock) => return Ok(None),
                Err(TryLockError::Error(e)) => return Err(e.into()),
            }
            // Its last holder may have removed the file since it was opened: only the one at
            // `path` keeps others out.
            let mine = lock.metadata()?;
            if fs::metadata(&path).is_ok_and(|m| (m.dev(), m.ino()) == (mine.dev(), mine.ino())) {
                return Ok(Some(Turn {
                    _active: active,
                    _lock: lock,
                    path,
                }));
            }
        }
    }

    pub(super) fn note(&self, thread: &str, events: &[Event]) -> io::Result<()> {
        let _w = self.write.lock().unwrap_or_else(|e| e.into_inner());
        self.append(thread, events)
    }

    /// Record that the copy of message `id` that went before `attempt` is again the one that counts,
    /// since that attempt sent nothing it can name: how that copy stood, and its ticket.
    pub(super) fn restore(
        &self,
        thread: &str,
        id: &str,
        attempt: u32,
        state: Delivered,
        ticket: Option<String>,
    ) -> io::Result<()> {
        let _w = self.write.lock().unwrap_or_else(|e| e.into_inner());
        self.append_unaudited(thread, &[delivery(id, attempt, state, ticket)])
    }

    /// Whether message `id` of `thread` was taken back out of it because it certainly didn't go.
    /// The same press sent again then goes under a new id: that one stays hidden.
    pub(crate) fn taken_back(&self, thread: &str, id: &str) -> io::Result<bool> {
        let events = self.load(thread)?;
        Ok(
            handoff_of(&events, id).is_some_and(|h| h.state == Delivered::Refused)
                && (events.iter()).any(|e| matches!(e, Event::Cancelled { id: i, .. } if i == id)),
        )
    }

    /// How message `id` of `thread` stands, for one that asks to send it again; none when it isn't
    /// there or was taken back out. A thread that can't be read counts as having sent it, so nothing
    /// is sent twice.
    pub(crate) fn fate(&self, thread: &str, id: &str) -> Option<Fate> {
        let Ok(events) = self.load(thread) else {
            return Some(Fate::Sent);
        };
        let sent = sent_with_id(&events, id)?;
        if !handoff_of(&events, id).is_some_and(|h| h.state == Delivered::Refused) {
            return Some(Fate::Sent);
        }
        let over = (events.iter()).any(|e| matches!(e, Event::Cancelled { id: i, .. } if i == id));
        // One to people reached them in the chat, whether or not the lead got it too.
        (!over).then_some(match people::to_people(sent) {
            true => Fate::Sent,
            false => Fate::NotSent,
        })
    }

    /// Keep `text` in the thread for the project's people, asking no agent, now or later. As
    /// `send_ticket` keeps a message in a project without agents, for a caller that must know no
    /// agent can get it.
    pub(crate) fn keep_for_people(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        text: &str,
        context: Option<&str>,
        author: &Author,
        id: Option<String>,
    ) -> Result<Event> {
        let began = now_ms();
        if text.trim().is_empty() {
            return Err(BridgeError::Invalid("empty message".into()));
        }
        let e = Event::Sent {
            id: id.unwrap_or_else(crate::store::new_id),
            at: began,
            text: text.to_string(),
            to: thread.to_string(),
            label: String::new(),
            cook: None,
            context: (context.map(str::trim).filter(|c| !c.is_empty())).map(str::to_string),
            author: Author {
                name: display_name(&author.name),
                ..author.clone()
            },
            ticket: None,
            group_id: None,
            unwatched: true,
        };
        self.note(thread, std::slice::from_ref(&e))?;
        self.time_sent(bridge, thread, &e, began, true);
        Ok(e)
    }

    /// Whether message `id` of `thread` went to its swarm, or may have; `None` while it is saved and
    /// nobody knows yet, or the thread can't be read.
    pub(crate) fn sent_yet(&self, thread: &str, id: &str) -> Option<bool> {
        let left = self.open_index(thread, |index| index.undelivered()).ok()?;
        if left.iter().any(|(i, _)| i == id) {
            return None;
        }
        let events = self.load(thread).ok()?;
        if sent_with_id(&events, id).is_none() {
            return Some(false);
        }
        let mut states = (events.iter()).filter_map(|e| match e {
            Event::Delivery { id: i, state, .. } if i == id => Some(*state),
            _ => None,
        });
        // Every step of one that never went: saved, tried and put back, refused, or cancelled first.
        let last = states.clone().next_back();
        let never = matches!(last, Some(Delivered::Saved | Delivered::Refused))
            && !states.any(|s| matches!(s, Delivered::Queued | Delivered::Unconfirmed));
        Some(!never)
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn send_ticket(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        to: &Project,
        cook: Option<&str>,
        text: &str,
        context: Option<&str>,
        author: &Author,
        group_id: Option<String>,
        sketches: &[String],
        intake: bool,
        unwatched: bool,
        id: Option<String>,
    ) -> Result<Event> {
        let began = now_ms();
        if text.trim().is_empty() {
            return Err(BridgeError::Invalid("empty message".into()));
        }
        let desk = if intake && matches!(author.role, Role::Host | Role::Guest) {
            bridge
                .front_desk(to)
                .filter(|desk| cook.is_none_or(|cook| cook == desk))
        } else {
            None
        };
        // The host's message that names no agent is the lead's to answer, however busy it is. Only
        // the lead may have a researcher look into it. An invited person's message was admitted
        // by the lead's autonomy, so the lead isn't offered that for it.
        let may_hand_off = intake && desk.is_none() && cook.is_none() && author.role == Role::Host;
        // With no agents in the project a person's message is for its people, who read it in the
        // chat: nothing is handed over, and an agent that comes later isn't sent it. One meant for
        // an agent (`intake` false names the lead) isn't theirs, so it is refused.
        let agentless = desk.is_none() && to.without_agents();
        let people_alone = agentless
            && matches!(author.role, Role::Host | Role::Guest)
            && intake
            && !unwatched
            && cook.is_none()
            && thread == to.id;
        if agentless && !people_alone {
            return Err(BridgeError::Refused(match author.role {
                Role::Guest => "This project has no agents yet.".into(),
                _ => crate::bridge::NO_AGENTS_YET.into(),
            }));
        }
        let label = match (&desk, cook) {
            _ if people_alone => String::new(),
            (Some(_), _) => desk_label(to),
            (None, Some(cook)) => {
                crate::agents::check_cook(cook)?;
                crate::agents::cook_label(bridge, to, cook)?
            }
            (None, None) => lead_label(to),
        };
        // `cook` can be an agent the person didn't name: one of the channel's, or the last to ask
        // something, which the window puts in the lead's place.
        let named =
            cook.is_some_and(|c| people::says_name(text, c) || people::says_name(text, &label));
        let unwatched = unwatched
            || people_alone
            || (intake
                && !named
                && group_id.is_none()
                && people::only_people(bridge, to, text, context, author));
        let id = id.unwrap_or_else(crate::store::new_id);
        let at = now_ms();
        let mut e = Event::Sent {
            id: id.clone(),
            at,
            text: text.to_string(),
            to: to.id.clone(),
            label,
            cook: desk.as_deref().or(cook).map(str::to_string),
            context: (context.map(str::trim).filter(|c| !c.is_empty())).map(str::to_string),
            author: Author {
                name: display_name(&author.name),
                ..author.clone()
            },
            ticket: None,
            group_id,
            unwatched,
        };
        // An invited sender is told whether it may have gone, and before its swarm is asked it hasn't.
        let unasked = |e: BridgeError| match (author.role, e) {
            (_, refused @ BridgeError::Refused(_)) => refused,
            (Role::Guest, e) => BridgeError::NotDelivered(e.to_string()),
            (_, e) => e,
        };
        let turn = self.take_turn(thread, &id).map_err(unasked)?;
        let Some(_turn) = turn else {
            return Err(BridgeError::Invalid(BEING_UPDATED.into()));
        };
        let mut lines = vec![e.clone()];
        // Only a message on its way to an agent has a delivery to finish after a restart.
        if !people_alone {
            lines.push(delivery(&id, 1, Delivered::Saved, None));
        }
        self.note(thread, &lines).map_err(|e| unasked(e.into()))?;
        step("saved");
        let handed = match people_alone {
            true => Ok(true),
            false => self.hand_over(bridge, thread, to, &mut e, 1, desk.as_deref(), may_hand_off),
        };
        let confirmed = match handed {
            Ok(confirmed) => confirmed,
            Err(failed) => {
                step("failed");
                self.take_back(thread, &id);
                return Err(match failed.asked {
                    true => failed.error,
                    false => unasked(failed.error),
                });
            }
        };
        self.time_sent(bridge, thread, &e, began, confirmed);
        // The Library is everyone's: what is said in a private channel isn't kept there, nor when
        // Yoke can't tell.
        let kept = || {
            let events = self.load(thread)?;
            crate::channels::is_private(bridge.store().dir(), thread, &events, &id).map(|p| !p)
        };
        if confirmed
            && author.role == Role::Host
            && !sketches.is_empty()
            && kept().unwrap_or_else(|e| {
                eprintln!("yoke: a sent sketch isn't kept in the Library: {e}");
                false
            })
        {
            let store = bridge.store();
            // One the Library took when it was attached isn't added again.
            for path in crate::sketch::sent_pictures(store.dir(), sketches) {
                let name = {
                    let names = self.sketch_names.lock().unwrap_or_else(|e| e.into_inner());
                    names.get(&path).cloned().unwrap_or_default()
                };
                if let Err(err) =
                    crate::sketch::keep_in_library(store, thread, &path, &name, &author.name, at)
                {
                    eprintln!("yoke: couldn't keep a sent sketch in the Library: {err}");
                }
            }
        }
        Ok(e)
    }

    /// Take message `id`, which certainly didn't go, back out of the thread: its sender has the
    /// words and is told why.
    fn take_back(&self, thread: &str, id: &str) {
        let gone = [
            delivery(id, 1, Delivered::Refused, None),
            Event::Cancelled {
                id: id.into(),
                at: now_ms(),
                deleted: true,
            },
        ];
        if let Err(e) = self.note(thread, &gone) {
            eprintln!("yoke: a message that didn't go stays in {thread}: {e}");
        }
    }

    /// Hand the saved message `e` to `to`'s swarm: to `desk` when it is routed there, else to the
    /// agent it names or the lead. Saves each step, fills in `e`'s ticket, and says whether the
    /// swarm confirmed it, or it is for people, who have it. `may_hand_off`: the lead is told it can
    /// have a researcher look into it.
    #[allow(clippy::too_many_arguments)]
    fn hand_over(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        to: &Project,
        e: &mut Event,
        attempt: u32,
        desk: Option<&str>,
        may_hand_off: bool,
    ) -> std::result::Result<bool, Undelivered> {
        let before = |error: BridgeError| Undelivered {
            error,
            asked: false,
        };
        let after = |error: BridgeError| Undelivered { error, asked: true };
        let private = private_to_host(e);
        let Event::Sent {
            id,
            text,
            context,
            author,
            cook,
            label,
            ..
        } = e.clone()
        else {
            unreachable!("only a sent message is handed over")
        };
        // The host's iMessage, and what quotes one, goes only to a swarm whose screens Memory
        // never reads, saved as such first.
        let held;
        let to = if private && !to.kitchen.name.starts_with(crate::store::BY_KITCHEN_ID) {
            held = bridge.hold_imessage_session(to).map_err(before)?;
            &held
        } else {
            to
        };
        if let Some(cook) = cook.as_deref().filter(|_| desk.is_none()) {
            let here = bridge.status(to).map_err(before)?;
            if !here
                .agents
                .iter()
                .any(|a| a.name == cook && a.role != "sous")
            {
                return Err(before(BridgeError::Refused(format!(
                    "{cook} isn't an agent in {} any more.",
                    to.name
                ))));
            }
        }
        let to_people = people::to_people(e);
        let words = people::words_for_agent(e, &text);
        let hand_off = may_hand_off && !to_people && front_desk::has_researcher(bridge, to);
        self.note(thread, &[delivery(&id, attempt, Delivered::Sending, None)])
            .map_err(|e| before(e.into()))?;
        step("sending");
        let ticket = |agent: &str, hand_off: bool| {
            bridge.send_ticket_in_thread(
                to,
                agent,
                &words,
                context.as_deref(),
                &author,
                &id,
                thread,
                self,
                hand_off,
                crate::preamble::in_card_discussion(own_words(&text)),
            )
        };
        let mut left = None;
        let sent = match desk {
            None => ticket(cook.as_deref().unwrap_or("sous"), hand_off),
            Some(desk) => {
                front_desk::record_route(bridge, thread, to, desk, &id).map_err(after)?;
                let sent = front_desk::desk_prompt(bridge, thread, to, e)
                    .and_then(|prompt| bridge.send_desk_prompt(to, desk, &id, &prompt));
                if !matches!(sent, Ok(_) | Err(BridgeError::Unconfirmed(_))) {
                    front_desk::forget_route(bridge, &id);
                }
                match sent {
                    // The chosen desk left the swarm; nothing was queued, so the lead takes it.
                    Err(e) if crate::bridge::unknown_cook(&e) => {
                        left = Some(desk);
                        ticket("sous", false)
                    }
                    sent => sent,
                }
            }
        };
        let lead = left.map(|_| lead_label(to));
        let label = lead.clone().unwrap_or(label);
        let (state, ticket) = match sent {
            Ok(sent) => (Delivered::Queued, sent.ticket_id()),
            Err(BridgeError::Unconfirmed(detail)) => {
                eprintln!("yoke: message to {label} was unconfirmed: {detail}");
                (Delivered::Unconfirmed, None)
            }
            Err(error) => return Err(after(error)),
        };
        step("ticketed");
        let mut came = vec![Event::Delivery {
            id: id.clone(),
            at: now_ms(),
            attempt,
            state,
            ticket: ticket.clone(),
            lead: lead.clone(),
        }];
        // The people it names read it in the chat, whether or not the lead got it too.
        if state == Delivered::Unconfirmed && !to_people {
            came.push(maybe_sent_note(&id, &label));
        }
        // It went, or may have: failing to record that mustn't invite sending it twice. The next
        // look finds it still `sending`, and says it may have gone.
        if let Err(err) = self.note(thread, &came) {
            crate::report::record(&format!(
                "yoke: a message to {label} went out, but its delivery wasn't recorded: {err}"
            ));
        }
        step("recorded");
        if let Event::Sent {
            ticket: t,
            cook: c,
            label: l,
            ..
        } = e
        {
            *t = ticket;
            if let Some(lead) = lead {
                (*c, *l) = (None, lead);
            }
        }
        if let Some(desk) = left {
            self.note_desk_left(bridge, thread, to, desk);
        }
        Ok(state == Delivered::Queued || to_people)
    }

    /// Say in `thread`, once, that `desk` has left the swarm and the lead takes its messages.
    fn note_desk_left(&self, bridge: &KitchenBridge, thread: &str, to: &Project, desk: &str) {
        let shown =
            crate::agents::cook_label(bridge, to, desk).unwrap_or_else(|_| desk.to_string());
        let _w = self.write.lock().unwrap_or_else(|e| e.into_inner());
        let noted = self.load(thread).and_then(|events| {
            match front_desk::away_note(&events, desk, &shown) {
                Some(note) => self.append(thread, &[note]),
                None => Ok(()),
            }
        });
        if let Err(err) = noted {
            eprintln!("yoke: couldn't note that the front desk left: {err}");
        }
    }

    /// Time a person's message `e`, sent from `began` on and handed over now.
    fn time_sent(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        e: &Event,
        began: u64,
        confirmed: bool,
    ) {
        use crate::message_timing::{pressed, record, Stage, Who};
        let Event::Sent {
            id,
            at,
            to,
            author,
            ticket,
            unwatched: false,
            ..
        } = e
        else {
            return;
        };
        if !matches!(author.role, Role::Host | Role::Guest) {
            return;
        }
        let app_dir = self.app_dir();
        let sent = pressed(id, author.role == Role::Host, began);
        record(app_dir, thread, id, Stage::Sent, sent, Who::default());
        if confirmed {
            record(app_dir, thread, id, Stage::Received, *at, Who::default());
        }
        if let Some(t) = ticket {
            let joined = crate::waiting::ticket_of(bridge.store().dir(), id).is_some();
            self.timing
                .sent(app_dir, thread, to, id, t.clone(), now_ms(), joined);
        }
    }

    /// Take on the messages of `thread` whose sender is gone. One that may have gone is said to be
    /// unconfirmed. One nothing was sent of goes now, unless everything is stopped or its Mac can't
    /// be reached (`unanswered`), oldest first: none passes an earlier one to the same project.
    /// Only the process that sends Yoke's retries does this.
    pub(super) fn resume_deliveries(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        unanswered: &HashSet<String>,
        now: u64,
    ) {
        if !self.retrying.load(std::sync::atomic::Ordering::Relaxed) {
            return;
        }
        let Ok(left) = self.open_index(thread, |index| index.undelivered()) else {
            return;
        };
        let mut behind = unanswered.clone();
        for (id, to) in left {
            let key = format!("{thread}/{id}");
            let waits = {
                let all = self.retry_held.lock().unwrap_or_else(|e| e.into_inner());
                behind.contains(&to) || all.get(&key).is_some_and(|held| held.waits(now))
            };
            match self.resume(bridge, thread, &id, waits, now) {
                Ok(true) => {}
                Ok(false) => {
                    behind.insert(to);
                    if !waits {
                        let mut all = self.retry_held.lock().unwrap_or_else(|e| e.into_inner());
                        all.entry(key).or_default().hold(now);
                    }
                }
                Err(e) => {
                    eprintln!("yoke: message {id} in {thread} waits to be sent: {e}");
                    behind.insert(to);
                    let mut all = self.retry_held.lock().unwrap_or_else(|e| e.into_inner());
                    let held = all.entry(key).or_default();
                    // Each failed send leaves lines in the thread; not reaching its Mac doesn't.
                    match e {
                        BridgeError::NotDelivered(_) => held.back_off(now),
                        _ => held.hold(now),
                    }
                }
            }
        }
    }

    /// `resume_deliveries` for one message; false when it still waits. `waits`: it isn't sent now.
    fn resume(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        id: &str,
        waits: bool,
        now: u64,
    ) -> Result<bool> {
        let Some(_turn) = self.take_turn(thread, id)? else {
            return Ok(false);
        };
        // Its sender saved a handoff before it let the turn go: that sends it.
        if self.handoff_records().has(id) {
            return Ok(true);
        }
        let events = self.load(thread)?;
        let over = (events.iter()).any(|e| matches!(e, Event::Cancelled { id: i, .. } if i == id));
        let Some(mut e) = sent_with_id(&events, id).filter(|_| !over).cloned() else {
            return Ok(true);
        };
        let Event::Sent {
            to,
            label,
            cook,
            author,
            ..
        } = e.clone()
        else {
            return Ok(true);
        };
        let attempt = match handoff_of(&events, id) {
            Some(Handoff {
                state: Delivered::Sending,
                attempt,
            }) => {
                self.unconfirmed(thread, &events, id, &label, attempt)?;
                return Ok(true);
            }
            Some(Handoff {
                state: Delivered::Saved,
                attempt,
            }) => attempt,
            _ => return Ok(true),
        };
        // A day on, what it asks for may be done or no longer wanted: the person says.
        if now.saturating_sub(e.at()) >= POLL_FOR_MS {
            self.not_sent(thread, id, &label, attempt, &author, people::to_people(&e))?;
            return Ok(true);
        }
        if waits || crate::remote_recovery::running(bridge).is_err() {
            return Ok(false);
        }
        let project = match bridge.store().get_project(&to) {
            Ok(project) => project,
            // Its project was removed from Yoke: there is nowhere to send it.
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(true),
            Err(e) => return Err(e.into()),
        };
        if author.role == Role::Guest {
            let room = crate::room::HostRoom::load(bridge.store().dir(), thread)?;
            if !room.is_some_and(|r| r.may_send(&author.id, id, cook.as_deref())) {
                self.not_sent(thread, id, &label, attempt, &author, people::to_people(&e))?;
                return Ok(true);
            }
        }
        // Asked first, while nothing has gone: past here, a Mac that stops answering leaves it
        // unknown whether the message went.
        bridge.status(&project)?;
        let desk = (bridge.front_desk(&project)).filter(|desk| {
            cook.as_deref() == Some(desk) && matches!(author.role, Role::Host | Role::Guest)
        });
        // Sending may decline a permission prompt an agent on another Mac is at. That is for a
        // message the person just sent; this one waits until the prompt is answered.
        if desk.is_none()
            && author.role != Role::Guest
            && crate::remote_recovery::at_prompt(
                bridge,
                &project,
                cook.as_deref().unwrap_or("sous"),
            )?
        {
            return Ok(false);
        }
        match self.hand_over(
            bridge,
            thread,
            &project,
            &mut e,
            attempt,
            desk.as_deref(),
            false,
        ) {
            Ok(confirmed) => {
                self.time_sent(bridge, thread, &e, e.at(), confirmed);
                Ok(true)
            }
            // It didn't go, and may later.
            Err(Undelivered {
                error: error @ (BridgeError::NotDelivered(_) | BridgeError::Unreachable(_)),
                asked: true,
            }) => {
                self.note(thread, &[delivery(id, attempt, Delivered::Saved, None)])?;
                Err(error)
            }
            Err(Undelivered {
                error: BridgeError::Timeout(_),
                asked: true,
            }) => {
                self.unconfirmed(thread, &events, id, &label, attempt)?;
                Ok(true)
            }
            Err(Undelivered { error, asked })
                if asked || matches!(error, BridgeError::Refused(_)) =>
            {
                eprintln!("yoke: message {id} in {thread} couldn't be sent: {error}");
                self.not_sent(thread, id, &label, attempt, &author, people::to_people(&e))?;
                Ok(true)
            }
            Err(Undelivered { error, .. }) => Err(error),
        }
    }

    /// Record that nobody knows whether message `id` went, with the note saying so, once. One for
    /// people gets no note: they read it in the chat.
    pub(super) fn unconfirmed(
        &self,
        thread: &str,
        events: &[Event],
        id: &str,
        label: &str,
        attempt: u32,
    ) -> io::Result<()> {
        let file = unconfirmed_file(id);
        let said =
            (events.iter()).any(|e| matches!(e, Event::Posted { file: f, .. } if *f == file));
        let mut lines = vec![delivery(id, attempt, Delivered::Unconfirmed, None)];
        if !said && !sent_with_id(events, id).is_some_and(people::to_people) {
            lines.push(maybe_sent_note(id, label));
        }
        self.note(thread, &lines)
    }

    /// Record that message `id`, whose sender is gone, couldn't be sent, and tell the person. The
    /// room reads the note, so it holds neither the words nor why, which can name the host's Macs.
    fn not_sent(
        &self,
        thread: &str,
        id: &str,
        label: &str,
        attempt: u32,
        author: &Author,
        to_people: bool,
    ) -> io::Result<()> {
        let refused = delivery(id, attempt, Delivered::Refused, None);
        // They read it in the chat: there is nothing for its sender to do.
        if to_people {
            return self.note(thread, &[refused]);
        }
        // Only the host's own can be asked again.
        let (what, next) = match author.role {
            Role::Guest => ("an invited person's message", "They can send it again."),
            _ => ("a message", "Ask again on that message, or send it again."),
        };
        self.note(
            thread,
            &[
                refused,
                Event::Posted {
                    id: crate::store::new_id(),
                    at: now_ms(),
                    file: refused_file(id),
                    text: format!(
                        "{}Yoke stopped before it sent {what} to {label}, and couldn't send it since. {next}",
                        crate::reply_review::URGENT_MARKER,
                    ),
                    by_concierge: false,
                    answers: None,
                },
            ],
        )
    }
}

/// The note that message `id` to `label` may not have arrived.
fn maybe_sent_note(id: &str, label: &str) -> Event {
    Event::Posted {
        id: crate::store::new_id(),
        at: now_ms(),
        file: unconfirmed_file(id),
        text: unconfirmed_note(label),
        by_concierge: false,
        answers: None,
    }
}

/// `events` as a person sees them: no delivery lines, nor a message taken back because it didn't go,
/// and each message with the ticket its words went with.
#[cfg(test)]
pub(crate) fn shown(events: &[Event]) -> Vec<Event> {
    let back = |id: &str| {
        handoff_of(events, id).is_some_and(|h| h.state == Delivered::Refused)
            && (events.iter()).any(|e| matches!(e, Event::Cancelled { id: i, .. } if i == id))
    };
    let mut seen: Vec<Event> = (events.iter())
        .filter(|e| match e {
            Event::Delivery { .. } => false,
            Event::Sent { id, .. } | Event::Cancelled { id, .. } => !back(id),
            _ => true,
        })
        .cloned()
        .collect();
    for e in &mut seen {
        if let Event::Sent { id, ticket, .. } = e {
            *ticket = ticket_of(events, id).map(str::to_owned);
        }
    }
    seen
}

#[cfg(test)]
mod tests {
    use super::super::pickup::tests::{idle, Swarm};
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::store::LOCAL;
    use std::panic::{catch_unwind, AssertUnwindSafe};

    /// Runs `f` until `step`, where it ends as Yoke quitting there would.
    fn quits_at<T>(at: &'static str, f: impl FnOnce() -> T) {
        crash::AT.set(Some(at));
        let ended = catch_unwind(AssertUnwindSafe(f));
        crash::AT.set(None);
        assert!(ended.is_err(), "never reached {at:?}");
    }

    /// The app started again on the same files.
    fn restarted(rig: &Rig) -> Threads {
        let t = Threads::new(rig.bridge.store().dir());
        t.ask_again_on_its_own();
        t
    }

    fn tickets(rig: &Rig) -> usize {
        rig.calls().iter().filter(|c| c[0] == "ticket").count()
    }

    fn state(events: &[Event], id: &str) -> Option<Delivered> {
        handoff_of(events, id).map(|h| h.state)
    }

    fn notes(events: &[Event], start: &str) -> usize {
        (events.iter())
            .filter(|e| matches!(e, Event::Posted { file, .. } if file.starts_with(start)))
            .count()
    }

    fn only_sent(events: &[Event]) -> (String, String) {
        let sent: Vec<_> = (events.iter())
            .filter_map(|e| match e {
                Event::Sent { id, text, .. } => Some((id.clone(), text.clone())),
                _ => None,
            })
            .collect();
        assert_eq!(sent.len(), 1, "{events:?}");
        sent[0].clone()
    }

    #[test]
    fn quitting_between_any_two_steps_loses_nothing_and_sends_nothing_twice() {
        // Where it quits, the tickets there were by then, those after the restart, and how it ends.
        let steps = [
            ("saved", 0, 1, Delivered::Queued),
            ("sending", 0, 0, Delivered::Unconfirmed),
            ("ticketed", 1, 1, Delivered::Unconfirmed),
            ("recorded", 1, 1, Delivered::Queued),
        ];
        for (at, before, after, ends) in steps {
            let rig = Rig::new();
            let p = rig.project(LOCAL, "chef", "/work/chef");
            quits_at(at, || {
                Threads::new(rig.bridge.store().dir()).send(&rig.bridge, &p.id, &p, "Ship it")
            });
            assert_eq!(tickets(&rig), before, "{at}");
            for restart in 0..3 {
                let t = restarted(&rig);
                t.poll(&rig.bridge, &p.id).unwrap();
                t.poll(&rig.bridge, &p.id).unwrap();
                let events = t.load(&p.id).unwrap();
                let (id, text) = only_sent(&events);
                assert_eq!(text, "Ship it", "{at}");
                assert_eq!(tickets(&rig), after, "{at}, restart {restart}");
                assert_eq!(state(&events, &id), Some(ends), "{at}");
                let maybe = usize::from(ends == Delivered::Unconfirmed);
                assert_eq!(notes(&events, "send-unconfirmed-"), maybe, "{at}");
                assert_eq!(t.open_messages(&p.id).unwrap().len(), 1, "{at}");
            }
        }
    }

    #[test]
    fn quitting_before_a_failed_send_is_taken_back_keeps_the_message() {
        let rig = Rig::new();
        let p = rig.project("down", "chef", "/work/chef");
        quits_at("failed", || {
            Threads::new(rig.bridge.store().dir()).send(&rig.bridge, &p.id, &p, "Ship it")
        });
        let t = restarted(&rig);
        t.poll(&rig.bridge, &p.id).unwrap();
        let events = t.load(&p.id).unwrap();
        assert_eq!(only_sent(&events).1, "Ship it");
        assert!(!events.iter().any(|e| matches!(e, Event::Cancelled { .. })));
        assert_eq!(tickets(&rig), 0);
    }

    #[test]
    fn a_message_saved_before_its_swarm_is_asked_anything() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let t = Threads::new(rig.bridge.store().dir());
        quits_at("saved", || t.send(&rig.bridge, &p.id, &p, "Ship it"));
        assert!(rig.calls().is_empty(), "{:?}", rig.calls());
        // To an agent by name, whose swarm is asked whether it is still there.
        quits_at("saved", || {
            t.send_from_host(
                &rig.bridge,
                &p.id,
                &p,
                Some("eng1"),
                "Ship it",
                None,
                None,
                &[],
                true,
                None,
            )
        });
        assert!(rig.calls().is_empty(), "{:?}", rig.calls());
    }

    #[test]
    fn a_message_that_can_t_be_saved_isn_t_sent() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let t = Threads::new(rig.bridge.store().dir());
        // A folder where the thread's file goes.
        fs::create_dir_all(t.path(&p.id)).unwrap();
        assert!(t.send(&rig.bridge, &p.id, &p, "Ship it").is_err());
        assert!(rig.calls().is_empty(), "{:?}", rig.calls());
    }

    #[test]
    fn an_invited_person_s_message_that_can_t_be_saved_is_said_not_sent() {
        for blocked in ["the thread", "its turn"] {
            let rig = Rig::new();
            let p = rig.project(LOCAL, "chef", "/work/chef");
            let t = Threads::new(rig.bridge.store().dir());
            match blocked {
                "the thread" => fs::create_dir_all(t.path(&p.id)).unwrap(),
                _ => {
                    fs::create_dir_all(&t.dir).unwrap();
                    fs::write(t.dir.join("sending"), "").unwrap();
                }
            }
            let sam = Author::guest("m1", "Sam");
            let e =
                (t.send_intake_with(&rig.bridge, &p.id, &p, "Ship it", None, &sam)).unwrap_err();
            assert!(
                matches!(e, BridgeError::NotDelivered(_)),
                "{blocked}: {e:?}"
            );
            assert!(rig.calls().is_empty(), "{blocked}: {:?}", rig.calls());
        }
    }

    #[test]
    fn a_message_that_didn_t_go_is_taken_back_and_its_id_not_used_again() {
        let rig = Rig::new();
        let p = rig.project("down", "chef", "/work/chef");
        let t = Threads::new(rig.bridge.store().dir());
        let id = crate::store::new_id();
        let author = rig.bridge.host_author();
        let sent = t.send_from_room(
            &rig.bridge,
            &p.id,
            &p,
            None,
            "Ship it",
            None,
            &author,
            true,
            Some(id.clone()),
        );
        assert!(sent.is_err());
        assert!(t.taken_back(&p.id, &id).unwrap());
        assert_eq!(t.fate(&p.id, &id), None);
        assert!(t.open_messages(&p.id).unwrap().is_empty());
        let events = t.load(&p.id).unwrap();
        assert!(matches!(
            events.last(),
            Some(Event::Cancelled { deleted: true, .. })
        ));
        // Not sent later either: its words went back to whoever wrote them.
        let t = restarted(&rig);
        t.poll(&rig.bridge, &p.id).unwrap();
        assert_eq!(t.load(&p.id).unwrap(), events);
        // Nobody cancelled it, so the audit log doesn't say so.
        let log = fs::read_to_string(
            (rig.bridge.store().dir().join("audit")).join(format!("{}.jsonl", p.id)),
        )
        .unwrap();
        assert!(!log.contains("cancelled"), "{log}");
        assert!(log.contains("couldn't be queued"), "{log}");
    }

    #[test]
    fn a_message_someone_is_still_sending_is_left_to_them() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        // Another process of Yoke's, which has saved it and goes on.
        let other = Threads::new(rig.bridge.store().dir());
        for (step, state_then) in [("saved", Delivered::Saved), ("sending", Delivered::Sending)] {
            quits_at(step, || other.send(&rig.bridge, &p.id, &p, step));
            let events = other.load(&p.id).unwrap();
            let Some(Event::Sent { id, .. }) =
                (events.iter().rev()).find(|e| matches!(e, Event::Sent { .. }))
            else {
                panic!("{events:?}")
            };
            let turn = other.take_turn(&p.id, id).unwrap().unwrap();
            let before = tickets(&rig);
            let t = restarted(&rig);
            t.poll(&rig.bridge, &p.id).unwrap();
            assert_eq!(state(&t.load(&p.id).unwrap(), id), Some(state_then));
            assert_eq!(tickets(&rig), before);
            // Nor can it be cancelled or asked again under them, as the message would still go.
            let busy = BridgeError::Invalid(BEING_UPDATED.into()).to_string();
            let cancelled = t.cancel(&rig.bridge, &p.id, id).unwrap_err();
            assert_eq!(cancelled.to_string(), busy);
            let asked = t.ask_again(&rig.bridge, &p.id, id, step, None).unwrap_err();
            assert_eq!(asked.to_string(), busy);
            assert_eq!(t.load(&p.id).unwrap().len(), events.len());
            assert_eq!(tickets(&rig), before);
            drop(turn);
            restarted(&rig).poll(&rig.bridge, &p.id).unwrap();
            assert_ne!(state(&t.load(&p.id).unwrap(), id), Some(state_then));
        }
    }

    #[test]
    fn a_saved_message_cancelled_once_its_sender_is_gone_is_never_sent() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let other = Threads::new(rig.bridge.store().dir());
        quits_at("saved", || other.send(&rig.bridge, &p.id, &p, "Ship it"));
        let (id, _) = only_sent(&other.load(&p.id).unwrap());
        restarted(&rig).cancel(&rig.bridge, &p.id, &id).unwrap();
        restarted(&rig).poll(&rig.bridge, &p.id).unwrap();
        assert_eq!(tickets(&rig), 0);
    }

    #[test]
    fn yoke_s_own_retry_leaves_a_message_another_process_is_at() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.says(&[("sous", idle())], &[("t0", "sous", "failed")]);
        let other = Threads::new(s.rig.bridge.store().dir());
        let turn = other.take_turn(&s.project.id, "m1").unwrap().unwrap();
        let t = restarted(&s.rig);
        let retry = |hours: u64| {
            let later = now_ms() + hours * 3_600_000;
            t.retry_unanswered(&s.rig.bridge, &s.project.id, &HashSet::new(), later)
        };
        retry(1);
        assert_eq!(tickets(&s.rig), 0);
        drop(turn);
        retry(2);
        assert_eq!(tickets(&s.rig), 1);
    }

    #[test]
    fn only_one_process_at_a_time_has_a_message() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let d = tempfile::tempdir().unwrap();
        let holders = AtomicUsize::new(0);
        std::thread::scope(|s| {
            for _ in 0..8 {
                s.spawn(|| {
                    // Each its own, as another process has.
                    let t = Threads::new(d.path());
                    let mut turns = 0;
                    while turns < 100 {
                        let Some(turn) = t.take_turn("p", "m1").unwrap() else {
                            std::thread::yield_now();
                            continue;
                        };
                        assert_eq!(holders.fetch_add(1, Ordering::SeqCst), 0);
                        std::thread::yield_now();
                        holders.fetch_sub(1, Ordering::SeqCst);
                        turns += 1;
                        drop(turn);
                    }
                });
            }
        });
    }

    #[test]
    fn a_process_that_sends_no_retries_takes_nothing_on() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let t = Threads::new(rig.bridge.store().dir());
        quits_at("saved", || t.send(&rig.bridge, &p.id, &p, "Ship it"));
        t.poll(&rig.bridge, &p.id).unwrap();
        assert_eq!(tickets(&rig), 0);
    }

    #[test]
    fn a_message_an_older_yoke_sent_without_a_ticket_is_never_sent_again() {
        let s = Swarm::on(LOCAL);
        s.says(&[("sous", idle())], &[]);
        s.add(Event::Sent {
            id: "m1".into(),
            at: now_ms(),
            text: "Fix the login page".into(),
            to: s.project.id.clone(),
            label: "AP".into(),
            cook: None,
            context: None,
            author: Author::default(),
            ticket: None,
            group_id: None,
            unwatched: false,
        });
        let t = restarted(&s.rig);
        t.poll(&s.rig.bridge, &s.project.id).unwrap();
        assert_eq!(tickets(&s.rig), 0);
        assert_eq!(t.load(&s.project.id).unwrap().len(), 1);
    }

    #[test]
    fn a_saved_message_waits_while_everything_is_stopped_and_can_be_cancelled_then() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let t = Threads::new(rig.bridge.store().dir());
        quits_at("saved", || t.send(&rig.bridge, &p.id, &p, "First"));
        let stop = rig.bridge.store().dir().join(crate::stop::FILE);
        fs::write(&stop, "{}").unwrap();
        let t = restarted(&rig);
        t.poll(&rig.bridge, &p.id).unwrap();
        let (id, _) = only_sent(&t.load(&p.id).unwrap());
        assert_eq!(state(&t.load(&p.id).unwrap(), &id), Some(Delivered::Saved));
        assert_eq!(tickets(&rig), 0);
        // No agent has it, so none is told.
        t.cancel(&rig.bridge, &p.id, &id).unwrap();
        fs::remove_file(&stop).unwrap();
        restarted(&rig).poll(&rig.bridge, &p.id).unwrap();
        assert_eq!(tickets(&rig), 0);
    }

    #[test]
    fn saved_messages_go_in_the_order_they_were_written_once_their_mac_is_back() {
        let s = Swarm::on("box");
        let t = &s.threads;
        for text in ["First", "Second"] {
            quits_at("saved", || {
                t.send(&s.rig.bridge, &s.project.id, &s.project, text)
            });
        }
        s.unreadable(true);
        let t = restarted(&s.rig);
        t.poll(&s.rig.bridge, &s.project.id).unwrap();
        assert_eq!(tickets(&s.rig), 0);
        assert_eq!(
            t.open_index(&s.project.id, |i| i.undelivered())
                .unwrap()
                .len(),
            2
        );
        s.unreadable(false);
        // Not looked at again at every poll, so one that keeps failing isn't tried every few seconds.
        t.poll(&s.rig.bridge, &s.project.id).unwrap();
        assert_eq!(tickets(&s.rig), 0);
        t.resume_deliveries(
            &s.rig.bridge,
            &s.project.id,
            &HashSet::new(),
            now_ms() + 60_000,
        );
        let went: Vec<_> = (s.rig.calls().into_iter())
            .filter(|c| c[0] == "ticket")
            .map(|c| c.join(" "))
            .collect();
        assert_eq!(went.len(), 2, "{went:?}");
        assert!(went[0].contains("First") && went[1].contains("Second"));
    }

    #[test]
    fn a_saved_message_whose_agent_has_left_says_it_couldn_t_be_sent_and_stays() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let t = Threads::new(rig.bridge.store().dir());
        quits_at("saved", || {
            t.send_from_host(
                &rig.bridge,
                &p.id,
                &p,
                Some("gone"),
                "Secret words",
                None,
                None,
                &[],
                true,
                None,
            )
        });
        let t = restarted(&rig);
        t.poll(&rig.bridge, &p.id).unwrap();
        t.poll(&rig.bridge, &p.id).unwrap();
        let events = t.load(&p.id).unwrap();
        let (id, _) = only_sent(&events);
        assert_eq!(state(&events, &id), Some(Delivered::Refused));
        assert_eq!(notes(&events, "send-refused-"), 1);
        // The room reads the note, which may be in another channel than the message.
        assert!(events
            .iter()
            .all(|e| !matches!(e, Event::Posted { text, .. } if text.contains("Secret words"))));
        assert_eq!(t.open_messages(&p.id).unwrap().len(), 1);
        assert_eq!(tickets(&rig), 0);
    }

    #[test]
    fn a_saved_message_from_someone_no_longer_let_in_isn_t_sent() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let t = Threads::new(rig.bridge.store().dir());
        let sam = Author::guest("m1", "Sam");
        quits_at("saved", || {
            t.send_with(&rig.bridge, &p.id, &p, "Ship it", None, &sam)
        });
        let t = restarted(&rig);
        t.poll(&rig.bridge, &p.id).unwrap();
        assert_eq!(tickets(&rig), 0);
        let events = t.load(&p.id).unwrap();
        assert_eq!(
            state(&events, &only_sent(&events).0),
            Some(Delivered::Refused)
        );
    }

    /// Sam (m1) let in to `rig`'s project, with the message they sent the lead saved in
    /// `channel` when Yoke quit.
    fn saved_from_sam(rig: &Rig, p: &Project, channel: Option<&str>) -> String {
        let dir = rig.bridge.store().dir();
        crate::room::tests::sam_in(dir, &p.id);
        let id = match crate::channels::place_new(dir, &p.id, channel).unwrap() {
            Some(id) => id,
            None => crate::store::new_id(),
        };
        let sam = Author::guest("m1", "Sam");
        quits_at("saved", || {
            Threads::new(dir).send_from_room(
                &rig.bridge,
                &p.id,
                p,
                None,
                "Ship it",
                None,
                &sam,
                true,
                Some(id.clone()),
            )
        });
        id
    }

    #[test]
    fn a_saved_message_from_someone_let_in_goes_only_where_they_may_still_write() {
        for (private, taken_out, tickets_sent) in
            [(false, false, 1), (true, false, 1), (true, true, 0)]
        {
            let rig = Rig::new();
            let p = rig.project(LOCAL, "chef", "/work/chef");
            let dir = rig.bridge.store().dir();
            let channel = private.then(|| {
                let people = Some(vec!["m1".to_string()]);
                let added = crate::channels::add(dir, &p.id, "plans", None, people, "Pat");
                added.unwrap().0.id
            });
            let id = saved_from_sam(&rig, &p, channel.as_deref());
            if taken_out {
                let nobody = Some(Vec::new());
                crate::channels::set_people(dir, &p.id, channel.as_deref().unwrap(), nobody, "Pat")
                    .unwrap();
            }
            let t = restarted(&rig);
            t.poll(&rig.bridge, &p.id).unwrap();
            assert_eq!(tickets(&rig), tickets_sent, "{private} {taken_out}");
            let ends = [Delivered::Refused, Delivered::Queued][tickets_sent];
            assert_eq!(state(&t.load(&p.id).unwrap(), &id), Some(ends));
        }
    }

    #[test]
    fn whether_a_saved_message_went_is_known_only_once_it_is_settled() {
        for (ends, went) in [("sent", true), ("refused", false), ("cancelled", false)] {
            let rig = Rig::new();
            let p = rig.project(LOCAL, "chef", "/work/chef");
            let dir = rig.bridge.store().dir();
            let id = saved_from_sam(&rig, &p, None);
            let t = restarted(&rig);
            assert_eq!(t.sent_yet(&p.id, "not-there"), Some(false));
            assert_eq!(t.sent_yet(&p.id, &id), None, "{ends}");
            match ends {
                "refused" => std::fs::remove_dir_all(dir.join("rooms")).unwrap(),
                "cancelled" => t.cancel_by(&rig.bridge, &p.id, &id, "m1").unwrap(),
                _ => {}
            }
            t.poll(&rig.bridge, &p.id).unwrap();
            assert_eq!(tickets(&rig), usize::from(went), "{ends}");
            assert_eq!(t.sent_yet(&p.id, &id), Some(went), "{ends}");
        }
        // Yoke quit just as its ticket was asked for: it may have gone.
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let first = Threads::new(rig.bridge.store().dir());
        quits_at("sending", || first.send(&rig.bridge, &p.id, &p, "Ship it"));
        let t = restarted(&rig);
        let (id, _) = only_sent(&t.load(&p.id).unwrap());
        assert_eq!(t.sent_yet(&p.id, &id), None);
        t.poll(&rig.bridge, &p.id).unwrap();
        assert_eq!(t.sent_yet(&p.id, &id), Some(true));
    }

    #[test]
    fn a_message_saved_a_day_ago_is_said_not_to_have_gone_rather_than_sent() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let sam = saved_from_sam(&rig, &p, None);
        let first = Threads::new(rig.bridge.store().dir());
        quits_at("saved", || first.send(&rig.bridge, &p.id, &p, "Ship it"));
        let t = restarted(&rig);
        // Even while its Mac doesn't answer.
        let away = HashSet::from([p.id.clone()]);
        let hours = |n: u64| now_ms() + n * 3_600_000;
        t.resume_deliveries(&rig.bridge, &p.id, &away, hours(23));
        assert_eq!(notes(&t.load(&p.id).unwrap(), "send-refused-"), 0);
        t.resume_deliveries(&rig.bridge, &p.id, &away, hours(25));
        let events = t.load(&p.id).unwrap();
        assert_eq!(state(&events, &sam), Some(Delivered::Refused));
        assert_eq!(t.fate(&p.id, &sam), Some(Fate::NotSent));
        let said: Vec<_> = (events.iter())
            .filter_map(|e| match e {
                Event::Posted { text, .. } => text.lines().last(),
                _ => None,
            })
            .collect();
        assert_eq!(
            said,
            [
                "Yoke stopped before it sent an invited person's message to P, and couldn't send it since. They can send it again.",
                "Yoke stopped before it sent a message to P, and couldn't send it since. Ask again on that message, or send it again.",
            ]
        );
        assert_eq!(tickets(&rig), 0);
    }

    #[test]
    fn a_connection_lost_once_the_ticket_ran_may_have_sent_it_and_one_never_made_did_not() {
        let denied = "/etc/zprofile:3: Permission denied";
        let unknown = "ssh: Could not resolve hostname box: not known";
        for (author, printed) in [
            (Author::default(), denied),
            (Author::guest("m1", "Sam"), denied),
            (Author::default(), "Host key verification failed."),
            (Author::default(), unknown),
        ] {
            let rig = Rig::new();
            let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
            let ssh = rig.dir.path().join("ssh");
            let run = r#"exec /bin/sh -c "$1""#;
            let script = fs::read_to_string(&ssh).unwrap();
            assert!(script.contains(run));
            // The log parts its calls with \x1e, which no line starts after.
            let log = rig.dir.path().join("kitchen.log");
            let lost = format!(
                r#"/bin/sh -c "$1"; rc=$?
if tr '\036' '\n' < '{}' | grep -aq '^ticket'; then
  echo '{printed}' >&2
  echo 'Connection to box closed by remote host.' >&2; exit 255
fi
exit $rc"#,
                log.display()
            );
            fs::write(&ssh, script.replace(run, &lost)).unwrap();
            let t = Threads::new(rig.bridge.store().dir());
            t.send_with(&rig.bridge, &p.id, &p, "Ship it", None, &author)
                .unwrap();
            let events = t.load(&p.id).unwrap();
            let (id, _) = only_sent(&events);
            assert_eq!(state(&events, &id), Some(Delivered::Unconfirmed));
            assert_eq!(notes(&events, "send-unconfirmed-"), 1);
            assert_eq!(tickets(&rig), 1);

            let down = rig.project("down", "chef", "/work/chef");
            let sent = t.send_with(&rig.bridge, &down.id, &down, "Ship it", None, &author);
            assert!(sent.is_err());
            assert!(shown(&t.load(&down.id).unwrap()).is_empty());
            let desk = rig.bridge.send_desk_prompt(&down, "desk", "m1", "Ship it");
            assert!(matches!(desk, Err(BridgeError::Unreachable(_))), "{desk:?}");
        }
    }

    #[test]
    fn a_ticket_that_never_reached_its_mac_leaves_the_message_as_it_was() {
        let s = Swarm::on("box");
        let id = saved_and_quit(&s);
        let wake = s.rig.unreachable_for_tickets();
        let (t, project) = (restarted(&s.rig), &s.project.id);
        let resume = |hours: u64| {
            let now = now_ms() + hours * 3_600_000;
            t.resume_deliveries(&s.rig.bridge, project, &HashSet::new(), now)
        };
        resume(0);
        let events = t.load(project).unwrap();
        assert_eq!(state(&events, &id), Some(Delivered::Saved));
        assert!(events.len() > 2, "it was tried");
        assert_eq!(notes(&events, "send-"), 0);

        // Told not to have gone, then asked again while its Mac still sleeps.
        resume(25);
        let ask = || t.ask_again(&s.rig.bridge, project, &id, "Ship it", None);
        ask().unwrap_err();
        let events = t.load(project).unwrap();
        assert_eq!(state(&events, &id), Some(Delivered::Refused));
        assert_eq!(notes(&events, "send-unconfirmed-"), 0);

        wake();
        ask().unwrap();
        assert_eq!(
            state(&t.load(project).unwrap(), &id),
            Some(Delivered::Queued)
        );
        assert_eq!(tickets(&s.rig), 1);
    }

    #[test]
    fn a_message_that_never_went_and_may_have_when_asked_again_says_so_once() {
        let s = Swarm::on(LOCAL);
        let id = saved_and_quit(&s);
        let (t, project) = (restarted(&s.rig), &s.project.id);
        let tomorrow = now_ms() + 25 * 3_600_000;
        t.resume_deliveries(&s.rig.bridge, project, &HashSet::new(), tomorrow);
        assert_eq!(
            state(&t.load(project).unwrap(), &id),
            Some(Delivered::Refused)
        );
        fs::write(s.rig.dir.path().join("ticket-reply-unreadable"), "").unwrap();
        for _ in 0..2 {
            t.ask_again(&s.rig.bridge, project, &id, "Ship it", None)
                .unwrap_err();
            let events = t.load(project).unwrap();
            assert_eq!(state(&events, &id), Some(Delivered::Unconfirmed));
            assert_eq!(notes(&events, "send-unconfirmed-"), 1);
        }
    }

    /// The host's "Ship it", saved when Yoke quit.
    fn saved_and_quit(s: &Swarm) -> String {
        quits_at("saved", || {
            (s.threads).send(&s.rig.bridge, &s.project.id, &s.project, "Ship it")
        });
        only_sent(&s.threads.load(&s.project.id).unwrap()).0
    }

    #[test]
    fn yoke_s_own_retry_leaves_a_message_still_to_be_sent_to_its_sender() {
        for at in ["saved", "sending"] {
            let s = Swarm::on(LOCAL);
            s.says(&[("sous", idle())], &[]);
            let t = &s.threads;
            quits_at(at, || {
                t.send(&s.rig.bridge, &s.project.id, &s.project, "Ship it")
            });
            let t = restarted(&s.rig);
            for minute in [11, 31, 71] {
                let later = now_ms() + minute * 60_000;
                t.retry_unanswered(&s.rig.bridge, &s.project.id, &HashSet::new(), later);
            }
            assert_eq!(tickets(&s.rig), 0, "{at}");
            let waiting = t.open_index(&s.project.id, |i| i.retries_left(now_ms()).count());
            assert_eq!(waiting.unwrap(), 0, "{at}");
        }
    }

    #[test]
    fn a_saved_message_that_keeps_failing_is_tried_less_and_less_often() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", rig.dir.path().to_str().unwrap());
        quits_at("saved", || {
            Threads::new(rig.bridge.store().dir()).send(&rig.bridge, &p.id, &p, "Ship it")
        });
        // Its agent's screen is clear when looked at, and blocked by the time the message goes.
        let looked = rig.dir.path().join("looked");
        let screen = |state: &str| {
            format!(
                r#"echo '{{"agent":"sous","state":"{state}","lines":["Permission required"]}}'"#
            )
        };
        rig.kitchen_cases(&format!(
            "  peek) if [ -e '{0}' ]; then rm '{0}'; {1}; else touch '{0}'; {2}; fi ;;",
            looked.display(),
            screen("blocked"),
            screen("idle"),
        ));
        let t = restarted(&rig);
        let from = now_ms();
        let resume = |at| t.resume_deliveries(&rig.bridge, &p.id, &HashSet::new(), at);
        // Every 30 s for two hours: after 30 s, 1 min, 2 min and so on, then about an hour apart.
        for tick in 0..240 {
            resume(from + tick * 30_000);
        }
        let events = t.load(&p.id).unwrap();
        let sending = |e: &&Event| {
            matches!(
                e,
                Event::Delivery {
                    state: Delivered::Sending,
                    ..
                }
            )
        };
        assert_eq!(events.iter().filter(sending).count(), 8);
        let (id, _) = only_sent(&events);
        assert_eq!(state(&events, &id), Some(Delivered::Saved));
        assert_eq!(tickets(&rig), 0);
        rig.kitchen_cases(&format!("  peek) {} ;;", screen("idle")));
        resume(from + 4 * 3_600_000);
        assert_eq!(tickets(&rig), 1);
    }

    #[test]
    fn a_resend_that_didn_t_go_leaves_the_earlier_ticket_and_no_audit_line() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.says(&[("sous", idle())], &[("t0", "sous", "failed")]);
        let log =
            (s.rig.bridge.store().dir().join("audit")).join(format!("{}.jsonl", s.project.id));
        let queued = || {
            let log = fs::read_to_string(&log).unwrap_or_default();
            log.matches("was queued for its agent").count()
        };
        let ask = || {
            s.threads
                .ask_again(&s.rig.bridge, &s.project.id, "m1", "Fix it", None)
        };
        let fails = s.rig.dir.path().join("ticket-fails");
        fs::write(&fails, "ERR_KITCHEN unknown cook sous").unwrap();
        ask().unwrap_err();
        let events = s.threads.load(&s.project.id).unwrap();
        assert_eq!(state(&events, "m1"), Some(Delivered::Queued));
        assert_eq!(ticket_of(&events, "m1"), Some("t0"));
        assert_eq!(queued(), 0);
        fs::remove_file(&fails).unwrap();
        ask().unwrap();
        assert_eq!(queued(), 1);
    }

    /// The host's message m1, whose ticket t0 failed, asked again until it quits at `at`.
    fn asked_again_until(at: &'static str) -> Swarm {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.says(&[("sous", idle())], &[("t0", "sous", "failed")]);
        quits_at(at, || {
            s.threads
                .ask_again(&s.rig.bridge, &s.project.id, "m1", "Fix it", None)
        });
        s
    }

    #[test]
    fn quitting_while_words_go_again_never_sends_them_a_third_time() {
        for (at, sent) in [("resending", 0), ("resent", 1)] {
            let s = asked_again_until(at);
            let t = restarted(&s.rig);
            for _ in 0..2 {
                t.poll(&s.rig.bridge, &s.project.id).unwrap();
                let later = now_ms() + 60 * 60_000;
                t.retry_unanswered(&s.rig.bridge, &s.project.id, &HashSet::new(), later);
            }
            assert_eq!(tickets(&s.rig), sent, "{at}");
            let events = t.load(&s.project.id).unwrap();
            assert_eq!(state(&events, "m1"), Some(Delivered::Unconfirmed), "{at}");
            assert_eq!(notes(&events, "send-unconfirmed-"), 1, "{at}");
        }
    }

    #[test]
    fn a_saved_message_asked_again_by_hand_isn_t_sent_by_the_restart_too() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let t = Threads::new(rig.bridge.store().dir());
        quits_at("saved", || t.send(&rig.bridge, &p.id, &p, "Ship it"));
        let (id, text) = only_sent(&t.load(&p.id).unwrap());
        t.ask_again(&rig.bridge, &p.id, &id, &text, None).unwrap();
        restarted(&rig).poll(&rig.bridge, &p.id).unwrap();
        let calls = rig.calls();
        let went: Vec<_> = calls.iter().filter(|c| c[0] == "ticket").collect();
        assert_eq!(went.len(), 1);
        // It never went before, so it isn't called a possible second copy.
        assert!(!went[0].join(" ").contains("may have reached you before"));
        assert_eq!(
            ticket_of(&t.load(&p.id).unwrap(), &id),
            Some("t1"),
            "the ticket its words went with"
        );
    }

    #[test]
    fn an_imessage_is_saved_before_its_swarm_is_found_and_goes_only_to_that_one() {
        let rig = Rig::new();
        rig.kitchen_cases(
            r#"  ls) echo '{"kitchens":[{"id":"i9","name":"chef","running":true}]}' ;;"#,
        );
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let t = Threads::new(rig.bridge.store().dir());
        let from = FromImessage {
            chat: "c1".into(),
            message: "i1".into(),
            sent: None,
        };
        let text = imessage_text(&from, "Book the clinic");
        quits_at("saved", || t.send(&rig.bridge, &p.id, &p, &text));
        assert!(rig.calls().is_empty(), "{:?}", rig.calls());
        restarted(&rig).poll(&rig.bridge, &p.id).unwrap();
        assert_eq!(rig.bridge.config().imessage_swarms, ["i9"]);
        let calls = rig.calls();
        let went: Vec<_> = calls.iter().filter(|c| c[0] == "ticket").collect();
        assert_eq!(went.len(), 1);
        assert_eq!(went[0][1..3], ["--kitchen-id", "i9"]);
    }

    #[test]
    fn a_phone_s_message_brought_again_after_yoke_quit_goes_once() {
        use crate::control::Host;
        for (at, tickets) in [("saved", 0), ("ticketed", 1)] {
            let rig = Rig::new();
            let p = rig.project(LOCAL, "chef", "/work/chef");
            let Rig { dir, bridge } = rig;
            let store = bridge.store().dir().to_path_buf();
            let host = crate::control::AppHost {
                bridge: std::sync::Arc::new(bridge),
                threads: std::sync::Arc::new(Threads::new(&store)),
                stop: std::sync::Arc::new(crate::stop::Stop::load(&store)),
            };
            let id = crate::store::new_id();
            quits_at(at, || host.send(&p.id, "Ship it", &id));
            host.send(&p.id, "Ship it", &id).unwrap();
            // One that didn't go was taken back under its id: sent under it again, it would be
            // hidden while its agent answers it.
            let gone = crate::store::new_id();
            let line = |json| serde_json::from_value::<Event>(json).unwrap();
            let taken_back = [
                line(
                    serde_json::json!({"type": "sent", "id": gone, "at": 1, "text": "No", "to": p.id, "label": "AD"}),
                ),
                delivery(&gone, 1, Delivered::Refused, None),
                line(
                    serde_json::json!({"type": "cancelled", "id": gone, "at": 2, "deleted": true}),
                ),
            ];
            let events = host.threads.load(&p.id).unwrap();
            host.threads.append(&p.id, &taken_back).unwrap();
            assert!(host.send(&p.id, "No", &gone).is_err());
            assert_eq!(host.threads.load(&p.id).unwrap().len(), events.len() + 3);
            // One that couldn't be sent after a restart stays, and isn't said to have gone.
            let unsent = crate::store::new_id();
            let stays = [
                line(
                    serde_json::json!({"type": "sent", "id": unsent, "at": 1, "text": "No", "to": p.id, "label": "AD"}),
                ),
                delivery(&unsent, 1, Delivered::Refused, None),
            ];
            host.threads.append(&p.id, &stays).unwrap();
            assert!(host.send(&p.id, "No", &unsent).is_err());
            let log = fs::read_to_string(dir.path().join("kitchen.log")).unwrap_or_default();
            let sent = log
                .split('\x1e')
                .filter(|c| c.starts_with("ticket"))
                .count();
            assert_eq!(sent, tickets, "{at}");
            assert_eq!(only_sent(&events).0, id);
        }
    }

    #[test]
    fn a_message_the_desk_never_got_doesn_t_make_yoke_say_again_that_it_left() {
        let sent = |id: &str| Event::Sent {
            id: id.into(),
            at: 1,
            text: "hi".into(),
            to: "P".into(),
            label: "Desk".into(),
            cook: Some("desk".into()),
            context: None,
            author: Author::default(),
            ticket: None,
            group_id: None,
            unwatched: false,
        };
        let told = front_desk::away_note(&[], "desk", "Desk").unwrap();
        let mut events = vec![
            told,
            sent("m1"),
            delivery("m1", 1, Delivered::Refused, None),
        ];
        assert!(front_desk::away_note(&events, "desk", "Desk").is_none());
        events.extend([sent("m2"), delivery("m2", 1, Delivered::Queued, None)]);
        assert!(front_desk::away_note(&events, "desk", "Desk").is_some());
    }

    #[test]
    fn a_message_its_desk_left_to_the_lead_reads_as_the_lead_s() {
        let mut events = vec![
            Event::Sent {
                id: "m1".into(),
                at: 1,
                text: "hi".into(),
                to: "P".into(),
                label: "Desk".into(),
                cook: Some("desk".into()),
                context: None,
                author: Author::default(),
                ticket: None,
                group_id: None,
                unwatched: false,
            },
            Event::Delivery {
                id: "m1".into(),
                at: 2,
                attempt: 1,
                state: Delivered::Queued,
                ticket: Some("t1".into()),
                lead: Some("AP".into()),
            },
        ];
        name_who_took_it(&mut events);
        assert!(matches!(&events[0], Event::Sent { cook: None, label, .. } if label == "AP"));
    }
}
