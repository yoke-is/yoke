//! Runs the saved handoffs of `crate::instant`: one record for each message the front line takes,
//! from its decision to the answer. [`Reach`] is what the record's steps act on: the swarm, the
//! agent's Mac and the thread. The record is saved before each step, so a restart goes on from it.
//!
//! A message with a record goes by it alone: Yoke's older ways to send, resume and ask again skip
//! it. Its `Delivery` lines still say in the thread how sending it went, for every reader of those,
//! and are written after the record, which is what counts.
//!
//! Lock order: the message's turn (`take_turn`), then its record, then the front desk's route, then
//! `Threads::write`.

use super::live_line::HandoffLine;
use super::*;
use crate::bridge::{KitchenStatus, CHIEF_OF_STAFF};
use crate::instant::files::{self, Files, Place};
use crate::instant::follow_up::{Ahead, Told};
use crate::instant::notes::{self, Note};
use crate::instant::record::{
    reply_file, Choice, DecisionState, Handoff, Locked, Record, Records, State, Target, Why,
    GIVEN_ON,
};
use crate::instant::scope::{
    self, Act, Ask, Counted, Desk, Epochs, Scope, Switches, Verdict, Writer, LEAD,
};
use crate::instant::steps::{Hands, LeadTicket, Outcome, Seat, Sent, Turn};
use crate::reserved::{Reserved, MESSAGE_WAITS};
use crate::store::LOCAL;

/// How often a handoff that waits on an agent is looked at.
const LOOK_MS: u64 = 5_000;
/// How often at most, once it has waited long.
const LOOK_LATER_MS: u64 = 60_000;
/// How long until one that couldn't be sent, or whose Mac didn't answer, is tried again.
const AGAIN_MS: u64 = 30_000;
/// How long the lead may leave a handoff waiting before Yoke types its command into the lead's
/// running session.
const STEER_AFTER_MS: u64 = 60_000;
/// How long after a message a session may still be at its decision or its reply. Whoever runs the
/// session gives up on it long before; this is for one that nobody runs any more.
const SESSION_MS: u64 = 60_000;
/// How long after an agent took a message its rest can count as the end of its turn: the swarm can
/// show it at rest just before the turn starts.
const SETTLE_MS: u64 = 60_000;

/// A message on its way whose record isn't settled.
pub(super) struct Open {
    thread: String,
    /// When it is looked at next.
    due: u64,
    /// This process made the record or has gone on from it, so nothing in it is left from a run
    /// that stopped.
    known: bool,
}

/// A person's message as the front line takes it.
pub struct NewMessage<'a> {
    pub text: &'a str,
    pub context: Option<&'a str>,
    /// The channel it is in, by id; General for none. The caller has placed `id` there.
    pub channel: Option<&'a str>,
    /// Whom Yoke settled on (`instant::settle`), and whether the model has no say in it.
    pub target: Target,
    pub settled: bool,
    pub id: Option<String>,
}

/// The researchers handed a message since `since`.
pub(super) fn given_since(dir: &Path, since: u64) -> Vec<String> {
    let records = Records::new(dir);
    // An older message can have been handed on again since, and its record was saved then.
    (records.saved_since(since).unwrap_or_default().into_iter())
        .filter_map(|id| records.peek(&id).ok().flatten()?.handoff)
        .filter(|h| h.to.researcher && !h.state.is_final() && h.at.is_some_and(|at| at >= since))
        .map(|h| h.to.name)
        .collect()
}

/// When message `id` was made: its id says.
fn sent_at(id: &str) -> u64 {
    id.parse::<ulid::Ulid>().map_or(0, |id| id.timestamp_ms())
}

fn io_error(e: BridgeError) -> io::Error {
    io::Error::other(e.to_string())
}

impl Threads {
    pub(super) fn handoff_records(&self) -> Records {
        Records::new(self.app_dir())
    }

    /// Take the host's message on the front line's path: it is saved in the thread, then its record
    /// is made. `session`: a front-line session is ready for it; without one Yoke hands it on at
    /// once. Its decision and reply come through [`Threads::front_line`].
    ///
    /// One that @-mentions only people (`people::only_people`) goes as it does without a front line,
    /// with no record: the agent it would go to gets it too, but nobody waits for an answer, so no
    /// session gives one. As there, one that certainly didn't go is taken back out and is an error.
    ///
    /// Stopped before the record is saved, the message is an ordinary one that never went, which
    /// `resume_deliveries` sends: either way it goes once.
    pub fn send_to_front_line(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        to: &Project,
        m: NewMessage,
        session: bool,
    ) -> Result<Event> {
        if m.text.trim().is_empty() {
            return Err(BridgeError::Invalid("empty message".into()));
        }
        // The front line knows one project's chat, and the host's iMessages go only to the lead.
        let events = self.load(thread)?;
        if thread != to.id
            || m.text.starts_with(IMESSAGE_MARK)
            || quotes_private(&events, m.text, m.context)
        {
            return Err(BridgeError::Invalid(
                "that message doesn't go to the front line".into(),
            ));
        }
        let author = bridge.host_author();
        let named = (m.settled && m.target.name != LEAD).then(|| m.target.name.clone());
        if people::only_people(bridge, to, m.text, m.context, &author) {
            let again = m.id.as_deref();
            if again.is_some_and(|id| sent_with_id(&events, id).is_some()) {
                return Err(BridgeError::Invalid("that message was already sent".into()));
            }
            let cook = named.as_deref();
            return self.send_from_host(
                bridge,
                thread,
                to,
                cook,
                m.text,
                m.context,
                None,
                &[],
                true,
                m.id,
            );
        }
        let id = m.id.unwrap_or_else(crate::store::new_id);
        let label = match &named {
            Some(cook) => crate::agents::cook_label(bridge, to, cook)?,
            None => lead_label(to),
        };
        let channel = m.channel.unwrap_or(crate::channels::GENERAL).to_string();
        let epochs = Epochs::load(self.app_dir(), &to.id)?;
        let scope = Scope {
            project: to.id.clone(),
            epoch: epochs.now(&Writer::Host, &channel),
            channel,
            author: Writer::Host,
        };
        let e = Event::Sent {
            id: id.clone(),
            at: now_ms(),
            text: m.text.to_string(),
            to: to.id.clone(),
            label,
            cook: named,
            context: (m.context.map(str::trim).filter(|c| !c.is_empty())).map(str::to_string),
            author: Author {
                name: display_name(&author.name),
                ..author
            },
            ticket: None,
            group_id: None,
            unwatched: false,
        };
        let turn = self.take_turn(thread, &id)?;
        let Some(_turn) = turn else {
            return Err(BridgeError::Invalid(BEING_UPDATED.into()));
        };
        let locked = self.handoff_records().lock(&id)?;
        if locked.read()?.is_some() || sent_with_id(&self.load(thread)?, &id).is_some() {
            return Err(BridgeError::Invalid("that message was already sent".into()));
        }
        self.note(
            thread,
            &[e.clone(), deliver::delivery(&id, 1, Delivered::Saved, None)],
        )?;
        let now = now_ms();
        self.open_handoffs(|all| {
            let open = Open {
                thread: thread.into(),
                due: now,
                known: true,
            };
            all.insert(id.clone(), open);
        })?;
        let mut reach = Reach::new(self, bridge, to, thread, &id, &locked, now);
        reach.session = session;
        let made = Record::receive(&id, scope, m.target, m.settled, &mut reach);
        let done = made.and_then(|mut r| self.go_on(&mut r, &mut reach));
        // The message is safe in the thread: what stopped here goes on at the next poll.
        if let Err(e) = done {
            eprintln!("yoke: message {id} in {thread} waits to be handed on: {e}");
            self.leave_handoff(&id, now + AGAIN_MS);
        }
        Ok(e)
    }

    /// A front-line session's word on message `id`: its decision line, the next piece of its text,
    /// its whole reply, or that it ended (`Record::line`, `publish`, `finish`, `session_ended`).
    /// None when the message has no record.
    pub fn front_line<T>(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        id: &str,
        word: impl FnOnce(&mut Record, &mut dyn Hands) -> io::Result<T>,
    ) -> Result<Option<T>> {
        self.on_handoff(bridge, thread, id, now_ms(), false, word)
    }

    /// Do `op` on message `id`'s record, and then what follows from it. `asked`: a person is asking
    /// again for it.
    fn on_handoff<T>(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        id: &str,
        now: u64,
        asked: bool,
        op: impl FnOnce(&mut Record, &mut dyn Hands) -> io::Result<T>,
    ) -> Result<Option<T>> {
        let locked = self.handoff_records().lock(id)?;
        let Some(mut r) = locked.read()? else {
            return Ok(None);
        };
        if r.scope.project != thread {
            return Ok(None);
        }
        let project = bridge.store().get_project(&r.scope.project)?;
        let mut reach = Reach::new(self, bridge, &project, thread, id, &locked, now);
        reach.last = Some(r.clone());
        reach.asked = asked;
        let known = self.open_handoffs(|all| all.get(id).is_some_and(|o| o.known))?;
        if !known && !r.is_settled() {
            r.restart(&mut reach)?;
            self.open_handoffs(|all| {
                let open = Open {
                    thread: thread.into(),
                    due: now,
                    known: true,
                };
                all.insert(id.into(), open);
            })?;
        }
        let out = op(&mut r, &mut reach)?;
        self.go_on(&mut r, &mut reach)?;
        Ok(Some(out))
    }

    /// Bring a record as far as it goes now, and the thread's `Delivery` line with it.
    fn go_on(&self, r: &mut Record, reach: &mut Reach) -> io::Result<()> {
        let (id, now) = (r.id.clone(), reach.now);
        let waited = now.saturating_sub(sent_at(&id));
        // Asked for each piece of streamed text, so the thread isn't read for it.
        if r.waits_on_session() && waited < SESSION_MS {
            return Ok(());
        }
        let cancelled = front_desk::cancelled(&reach.events()?, &id);
        // The person's Cancel is saved in the thread first.
        if cancelled && !r.is_settled() && r.state() != Some(State::Ended) {
            r.cancel(reach)?;
        }
        r.go_on_without_session(reach)?;
        // The handoff goes once the reply that promises it shows, and the lead is told that reply.
        reach.take_in_findings(r)?;
        let had = r.state();
        r.tick(reach)?;
        // Only one that was already waiting at the last look: a ticket that went just now, however
        // late, may be about to run.
        let waiting = |state| matches!(state, Some(State::Queued | State::Unconfirmed));
        let since = r.handoff.as_ref().and_then(|a| a.at);
        if waiting(had)
            && waiting(r.state())
            && since.is_some_and(|at| now.saturating_sub(at) >= STEER_AFTER_MS)
        {
            r.steer(reach)?;
        }
        // The lead can take it and answer between two looks.
        let had_by_agent = |state: Option<State>| {
            matches!(
                state,
                Some(State::Taken | State::FindingsIn | State::Answered)
            )
        };
        // Whether the whole reply may show is asked once more just before it does.
        self.front_text_over(reach.thread, &id, r.reply.shown && r.reply.written);
        let read = (r.handoff.as_ref())
            .filter(|a| a.to.name == LEAD && had_by_agent(Some(a.state)) && !had_by_agent(had));
        if let Some(at) = read.and_then(|a| a.at) {
            notes::told(self.app_dir(), &r.scope.project, at)?;
        }
        r.follow_up(reach)?;
        self.show_delivery(r, reach)?;
        if r.is_settled() {
            self.open_handoffs(|all| all.remove(&id))?;
        } else {
            // Nothing takes a saved one meanwhile but Yoke, and each try asks its swarm.
            let gap = match r.state() {
                Some(State::Saved) => AGAIN_MS,
                // Less often the longer it has been out: an agent's Mac is asked each time.
                _ => (waited / 20).clamp(LOOK_MS, LOOK_LATER_MS),
            };
            self.leave_handoff(&id, now + gap);
        }
        Ok(())
    }

    /// Say in the thread how sending `r`'s message stands, unless its last line says so.
    fn show_delivery(&self, r: &Record, reach: &Reach) -> io::Result<()> {
        let Some(a) = &r.handoff else {
            return Ok(());
        };
        let state = match a.state {
            // Nothing goes again until the person asks: it never went, or its agents had it and
            // didn't answer, and the thread offers to ask again either way.
            State::Saved | State::Withdrawn if r.attention && !r.had => Delivered::Refused,
            State::Saved | State::Withdrawn if r.attention => Delivered::Queued,
            State::Saved | State::Held | State::Withdrawn => Delivered::Saved,
            State::Refused => Delivered::Refused,
            State::Sending => Delivered::Sending,
            State::Queued | State::Taken | State::FindingsIn | State::Answered => Delivered::Queued,
            State::Unconfirmed => Delivered::Unconfirmed,
            // It says how it ended by itself.
            State::Ended => return Ok(()),
        };
        let events = reach.events()?;
        let shown = deliver::handoff_of(&events, &r.id);
        if shown.is_some_and(|h| (h.state, h.attempt) == (state, a.n)) {
            return Ok(());
        }
        let label = reach.label(&a.to.name);
        let named = matches!(
            sent_with_id(&events, &r.id),
            Some(Event::Sent { cook: Some(_), .. })
        );
        // The lead has one meant for an agent that left, and the thread then names the lead.
        let lead = (a.to.name == LEAD && named).then(|| label.clone());
        let line = |state: Delivered| Event::Delivery {
            id: r.id.clone(),
            at: now_ms(),
            attempt: a.n,
            state,
            ticket: a.ticket.clone(),
            lead: lead.clone(),
        };
        match state {
            Delivered::Unconfirmed => {
                if lead.is_some() {
                    self.note(reach.thread, &[line(Delivered::Saved)])?;
                }
                self.unconfirmed(reach.thread, &events, &r.id, &label, a.n)
            }
            Delivered::Refused if a.state != State::Refused => {
                let note = Event::Posted {
                    id: crate::store::new_id(),
                    at: now_ms(),
                    file: refused_file(&r.id),
                    text: format!(
                        "{}Yoke couldn't send a message to {label} for a day, so it stopped trying. Ask again on that message, or send it again.",
                        crate::reply_review::URGENT_MARKER,
                    ),
                    by_concierge: false,
                    answers: None,
                };
                self.note(reach.thread, &[line(state), note])
            }
            _ => self.note(reach.thread, &[line(state)]),
        }
    }

    /// The handoffs that aren't settled, read from their records the first time.
    fn open_handoffs<T>(
        &self,
        with: impl FnOnce(&mut HashMap<String, Open>) -> T,
    ) -> io::Result<T> {
        let mut all = self.handoffs.lock().unwrap_or_else(|e| e.into_inner());
        if all.is_none() {
            let records = self.handoff_records();
            let mut open = HashMap::new();
            for id in records.ids()? {
                match records.peek(&id) {
                    Ok(Some(r)) if !r.is_settled() => {
                        let left = Open {
                            thread: r.scope.project,
                            due: 0,
                            known: false,
                        };
                        open.insert(id, left);
                    }
                    Ok(_) => {}
                    // Never taken for a new message. It is looked at again at the next start.
                    Err(e) => crate::report::record(&format!(
                        "yoke: the saved handoff of message {id} can't be read: {e}"
                    )),
                }
            }
            *all = Some(open);
        }
        Ok(with(all.get_or_insert_with(HashMap::new)))
    }

    /// `thread`'s messages whose handoff isn't settled, oldest first.
    pub(super) fn open_in(&self, thread: &str) -> io::Result<Vec<String>> {
        self.open_handoffs(|all| {
            let mut ids: Vec<String> = (all.iter())
                .filter(|(_, o)| o.thread == thread)
                .map(|(id, _)| id.clone())
                .collect();
            ids.sort();
            ids
        })
    }

    fn leave_handoff(&self, id: &str, until: u64) {
        let left = self.open_handoffs(|all| {
            if let Some(open) = all.get_mut(id) {
                open.due = until;
            }
        });
        if let Err(e) = left {
            eprintln!("yoke: the saved handoffs can't be read: {e}");
        }
    }

    /// Go on with `thread`'s handoffs that are due, oldest first. As with `resume_deliveries`, only
    /// the app does this, so a second process never takes the first one's for left behind.
    pub(super) fn follow_handoffs(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        unanswered: &HashSet<String>,
        now: u64,
    ) {
        if !self.retrying.load(std::sync::atomic::Ordering::Relaxed) {
            return;
        }
        let due = self.open_handoffs(|all| {
            let mut due: Vec<String> = (all.iter())
                .filter(|(_, o)| o.thread == thread && o.due <= now)
                .map(|(id, _)| id.clone())
                .collect();
            due.sort();
            due
        });
        let due = match due {
            Ok(due) => due,
            Err(e) => return eprintln!("yoke: the saved handoffs can't be read: {e}"),
        };
        for id in due {
            if unanswered.contains(thread) {
                if let Err(e) = self.out_of_reach(bridge, thread, &id, now) {
                    eprintln!("yoke: the handoff of {id} in {thread} waits: {e}");
                }
                self.leave_handoff(&id, now + AGAIN_MS);
                continue;
            }
            let gone = match self.on_handoff(bridge, thread, &id, now, false, |_, _| Ok(())) {
                Ok(done) => done.is_none(),
                Err(e) => {
                    eprintln!("yoke: the handoff of {id} in {thread} waits: {e}");
                    self.leave_handoff(&id, now + AGAIN_MS);
                    false
                }
            };
            // Its record couldn't be saved, so `resume_deliveries` sends it.
            if gone {
                let _ = self.open_handoffs(|all| all.remove(&id));
            }
        }
    }

    /// Say how long message `id` has waited while its Mac doesn't answer, asking that Mac nothing.
    fn out_of_reach(&self, bridge: &KitchenBridge, thread: &str, id: &str, now: u64) -> Result<()> {
        let locked = self.handoff_records().lock(id)?;
        let Some(mut r) = locked.read()? else {
            return Ok(());
        };
        let project = bridge.store().get_project(&r.scope.project)?;
        let mut reach = Reach::new(self, bridge, &project, thread, id, &locked, now);
        reach.roster = Some(None);
        reach.last = Some(r.clone());
        Ok(r.out_of_reach(&mut reach)?)
    }

    /// The agent recorded message `id` is with in `project`, its ticket and when it went, as moves
    /// off a usage limit have left it. None for a message with no record, or that no agent was given.
    pub(super) fn handoff_now(
        &self,
        bridge: &KitchenBridge,
        project: &str,
        id: &str,
    ) -> Result<Option<(String, Option<String>, u64)>> {
        let Some(a) = (self.handoff_records().peek(id)?).and_then(|r| r.handoff) else {
            return Ok(None);
        };
        if !a.state.is_out() {
            return Ok(None);
        }
        let at = a.sent_at.or(a.at).unwrap_or(0);
        let route = (a.ticket.as_deref())
            .and_then(|t| crate::limit_move::ticket_route(bridge.store(), project, t));
        Ok(Some(match route {
            Some(route) => (route.cook, Some(route.ticket), at),
            None => (a.reminded.unwrap_or(a.to.name), a.ticket, at),
        }))
    }

    /// Message `id` is cancelled, and the thread says so, which is what counts: its record follows,
    /// now or at a later look. The caller holds the message's turn.
    pub(super) fn cancel_handoff(&self, bridge: &KitchenBridge, thread: &str, id: &str) {
        let done = self.on_handoff(bridge, thread, id, now_ms(), false, |r, h| r.cancel(h));
        if let Err(e) = done {
            eprintln!("yoke: cancelling the handoff of {id} in {thread} goes on later: {e}");
        }
        // The lead's copy of findings that were moved up goes now, before it reads it. One that
        // stays goes with the next poll (`settle_waiting`).
        let dir = bridge.store().dir();
        if let Some(copy) = crate::waiting::kept(dir, id) {
            let gone = (bridge.store().get_project(&copy.project))
                .map_err(BridgeError::from)
                .and_then(|p| bridge.delete_waiting(&bridge.kitchen_of(&p)?, &copy));
            match gone {
                Ok(()) => drop(crate::waiting::forget(dir, &copy)),
                Err(e) => eprintln!("yoke: the lead's copy of {id} goes later: {e}"),
            }
        }
    }

    /// The person asks again for message `id`, whose turn the caller holds. It goes again only once
    /// the copy that is out is taken back; an agent that has it is reminded of it.
    pub(super) fn ask_handoff_again(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        id: &str,
    ) -> Result<Event> {
        crate::remote_recovery::running(bridge)?;
        let no = |why: &str| Err(BridgeError::Invalid(why.into()));
        let attempt =
            || -> io::Result<_> { Ok((self.handoff_records().peek(id)?).and_then(|r| r.handoff)) };
        let before = attempt()?;
        // The words are in its ticket, and a note shows that its agent started on them.
        let mut started = false;
        let mut left = false;
        let asked = self.on_handoff(bridge, thread, id, now_ms(), true, |r, h| {
            let open = !r.last_turn && r.state().is_some_and(|s| !s.is_final());
            let out = matches!(r.state(), Some(State::Queued | State::Unconfirmed));
            if let Some(a) = r.handoff.as_ref().filter(|a| open && out && a.to.words) {
                started = h.latest_note(r).is_some();
                left = h.seat(&a.to.name) == Seat::Empty;
            }
            // A started one is only reminded, and `remind` saves that once it has gone.
            if open && !started {
                r.ask_again(h)?;
            }
            Ok(open)
        })?;
        let Some(now) = attempt()?.filter(|_| asked == Some(true)) else {
            return no("That message is over, so there is nothing to ask again.");
        };
        // One that was still to go went with this ask.
        let again = before.is_none_or(|b| {
            let unsent = matches!(
                b.state,
                State::Saved | State::Held | State::Withdrawn | State::Refused
            );
            unsent || (b.n, &b.ticket) != (now.n, &now.ticket)
        });
        let (resent, ticket) = match now.state {
            State::Queued | State::Unconfirmed | State::Taken if again => (true, now.ticket),
            State::Queued | State::Unconfirmed if started && left => {
                return no("That agent has left, so it can't be asked again. Cancel the message and send it again.");
            }
            State::Queued | State::Unconfirmed if started => {
                let ticket = self.remind(bridge, thread, id, &now)?;
                // Its line offered this ask, so it is written again. The next look does it too.
                let looked = self.on_handoff(bridge, thread, id, now_ms(), true, |_, _| Ok(()));
                if let Err(e) = looked {
                    eprintln!("yoke: the line for {id} changes later: {e}");
                }
                (false, ticket)
            }
            State::Taken => (false, self.remind(bridge, thread, id, &now)?),
            // Nothing says when words in a ticket are read, and they can't be taken back.
            State::Queued if now.to.words => (false, self.remind(bridge, thread, id, &now)?),
            State::Unconfirmed if now.to.words => {
                (true, self.send_words_again(bridge, thread, id, &now)?)
            }
            // The lead was asked for the answer once more.
            State::FindingsIn if now.lead_asked.is_some() => (false, None),
            State::Queued | State::Unconfirmed => {
                return no("Yoke can't tell yet whether an agent has that message. It sends it again once it can.");
            }
            State::Refused => return no("That agent's swarm didn't accept the message."),
            State::Answered | State::Ended => {
                return no("That message is over, so there is nothing to ask again.");
            }
            _ => return no("Yoke couldn't send that message just now. It sends it once it can."),
        };
        let me = bridge.host_author();
        let e = Event::AskedAgain {
            id: id.into(),
            at: now_ms(),
            resent,
            ticket,
            retry: None,
            author: Author {
                name: display_name(&me.name),
                ..me
            },
        };
        self.note(thread, std::slice::from_ref(&e))?;
        Ok(e)
    }

    /// Remind the agent that has attempt `a` of message `id`. The attempt goes by the reminder's
    /// turn from then on.
    fn remind(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        id: &str,
        a: &Handoff,
    ) -> Result<Option<String>> {
        let events = self.load(thread)?;
        let Some(Event::Sent { at, text, to, .. }) = sent_with_id(&events, id) else {
            return Err(BridgeError::Invalid(
                "no such message in this thread".into(),
            ));
        };
        let project = bridge.store().get_project(to)?;
        let moved = (a.ticket.as_deref())
            .and_then(|t| crate::limit_move::ticket_route(bridge.store(), to, t));
        let agent = (moved.map(|route| route.cook))
            .or_else(|| a.reminded.clone())
            .unwrap_or_else(|| a.to.name.clone());
        let ticket = match &a.slot {
            Some(slot) => {
                let words = format!(
                    "Reminder: your findings on msg-{id}, which the project lead handed you, are still waited for. This is that same message, not a new request. Write them to ~/.yoke/replies/{slot}.md, as the message said, and leave any work it asks for, staffing, reviews and merges to the lead. If you have already written them, there is nothing to do."
                );
                bridge.send_yoke_ask(&project, &agent, &words)?
            }
            None => {
                let words = ask_again::reminder(id, *at, now_ms(), text);
                let yoke = ask_again::yoke();
                let sent = bridge.send_ticket_in_thread(
                    &project, &agent, &words, None, &yoke, id, thread, self, false, false,
                )?;
                sent.ticket_id()
            }
        };
        self.goes_by(id, a.n, &agent, &ticket)?;
        Ok(ticket)
    }

    /// Send all of message `id` once more to the agent of attempt `a`, whose ticket held the words
    /// and may never have come. It says so, so an agent that has both does the work once.
    fn send_words_again(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        id: &str,
        a: &Handoff,
    ) -> Result<Option<String>> {
        let ticket = {
            let locked = self.handoff_records().lock(id)?;
            let Some(r) = locked.read()? else {
                return Ok(None);
            };
            let project = bridge.store().get_project(&r.scope.project)?;
            let reach = Reach::new(self, bridge, &project, thread, id, &locked, now_ms());
            let body = under_top(
                &reach.words(&r, &a.to.name)?,
                &format!("(Note from Yoke: msg-{id} may have reached you before. If it did, this is that same message: do its work once.)"),
            );
            (bridge.send_desk_prompt(&project, &a.to.name, id, &body)?).ticket_id()
        };
        self.goes_by(id, a.n, &a.to.name, &ticket)?;
        Ok(ticket)
    }

    /// `agent` was sent `ticket`: attempt `n` of message `id` goes by its turn from now on, and is known to have gone
    /// once there is one.
    fn goes_by(&self, id: &str, n: u32, agent: &str, ticket: &Option<String>) -> Result<()> {
        let locked = self.handoff_records().lock(id)?;
        if let Some(mut r) = locked.read()? {
            if let Some(now) = r.handoff.as_mut().filter(|now| now.n == n) {
                now.ticket.clone_from(ticket);
                now.reminded = Some(agent.into());
                if ticket.is_some() && now.state.may_become(State::Queued, now.to.words) {
                    now.state = State::Queued;
                    now.sent_at = Some(now_ms());
                }
                if now.to.words {
                    r.attention = false;
                    r.asked_at = Some(now_ms());
                }
                locked.save(&r)?;
            }
        }
        Ok(())
    }
}

/// What the steps of one message's record act on, for as long as its lock is held.
struct Reach<'a> {
    threads: &'a Threads,
    bridge: &'a KitchenBridge,
    project: &'a Project,
    thread: &'a str,
    id: &'a str,
    locked: &'a Locked,
    now: u64,
    /// When this began to act, for what takes longer than a moment.
    began: std::time::Instant,
    session: bool,
    /// A person is asking again for it, so what they or its agent did before holds nothing back.
    asked: bool,
    /// The record as last saved.
    last: Option<Record>,
    /// The swarm's agents, read once; none when it can't be read.
    roster: Option<Option<KitchenStatus>>,
    /// How long ago the file last looked at on another Mac was taken.
    taken_ago: std::cell::Cell<Option<u64>>,
}

impl<'a> Reach<'a> {
    fn new(
        threads: &'a Threads,
        bridge: &'a KitchenBridge,
        project: &'a Project,
        thread: &'a str,
        id: &'a str,
        locked: &'a Locked,
        now: u64,
    ) -> Reach<'a> {
        Reach {
            threads,
            bridge,
            project,
            thread,
            id,
            locked,
            now,
            began: std::time::Instant::now(),
            session: false,
            asked: false,
            last: None,
            roster: None,
            taken_ago: Default::default(),
        }
    }

    /// The thread's lines about the message, which says its newest words.
    fn events(&self) -> io::Result<Vec<Event>> {
        let lines = self.threads.naming(self.thread, self.id)?;
        let mut events: Vec<Event> = lines.into_iter().map(|(_, e)| e).collect();
        fold_edits(&mut events);
        Ok(events)
    }

    fn roster(&mut self) -> Option<&KitchenStatus> {
        if self.roster.is_none() {
            let read = self.bridge.status(self.project);
            self.roster = Some(read.map_err(|e| eprintln!("yoke: {e}")).ok());
        }
        self.roster.as_ref()?.as_ref()
    }

    /// Whether `to`, or whoever a usage limit moved its work to, isn't among the swarm's `listed`
    /// agents, so there is no one to stop. A swarm that is starting may list none.
    fn has_left(&self, to: &str, listed: &[String]) -> bool {
        // Read before the move: an agent leaves the swarm before its move is recorded.
        let (store, now) = (self.bridge.store(), self.now / 1000);
        let Ok(moving) = crate::limit_move::handing_over(store, &self.project.id, now) else {
            return false;
        };
        let its =
            (self.last.as_ref().and_then(|r| r.handoff.as_ref())).is_some_and(|a| a.to.name == to);
        let has = (self.ticket().1.filter(|_| its)).unwrap_or_else(|| to.into());
        has != LEAD && !listed.is_empty() && !listed.contains(&has) && !moving.contains(&has)
    }

    fn stopped(&self) -> bool {
        crate::remote_recovery::running(self.bridge).is_err()
    }

    /// Ask `scope` about the message. The app's front line takes only the host's, so no room is
    /// needed: an invited person's would wait as one that can't be checked.
    fn ask<T>(&self, with: impl FnOnce(&mut Desk) -> T) -> T {
        let sous = crate::room::AppSous {
            bridge: self.bridge,
            threads: self.threads,
            project: self.project.id.clone(),
            tickets: Default::default(),
            read: Default::default(),
            shared: None,
        };
        with(&mut Desk {
            dir: self.bridge.store().dir(),
            switches: Switches {
                stopped: self.stopped(),
                ai: !self.bridge.config().no_ai_enabled,
            },
            sous: &sous,
            room: None,
        })
    }

    fn local(&self) -> Option<Files> {
        (self.project.kitchen.host == LOCAL)
            .then(|| Files::new(&self.bridge.home().join(".yoke/handoffs")))
    }

    /// Run `files::REMOTE` on the agent's Mac.
    fn remote(&self, op: &str, to: &str, n: u32) -> Place {
        let Ok(name) = files::name(self.id, n) else {
            return Place::Unknown;
        };
        if files::check_agent(to).is_err() {
            return Place::Unknown;
        }
        let script = format!("set -- {op} {to} {name}\n{}", files::REMOTE);
        match self.bridge.run_script(&self.project.kitchen.host, &script) {
            Ok(out) if out.success() => {
                self.taken_ago.set(files::taken_ago(&out.stdout));
                files::place(&out.stdout)
            }
            Ok(out) => {
                eprintln!("yoke: {op} of {name}: {}", out.stderr.trim());
                Place::Unknown
            }
            Err(e) => {
                eprintln!("yoke: {op} of {name}: {e}");
                Place::Unknown
            }
        }
    }

    fn put_remote(&self, to: &str, n: u32, words: &str) -> Result<bool> {
        let name = files::name(self.id, n)?;
        files::check_agent(to)?;
        // An attempt that is in any of the folders is never written again.
        match self.remote("look", to, n) {
            Place::Nowhere => {}
            Place::Unknown => return Ok(false),
            _ => return Ok(true),
        }
        let host = &self.project.kitchen.host;
        let place = |folder: &str, name: &str, mode: &str, bytes: &[u8]| {
            // Whole before it can be taken or run.
            let script = crate::bridge::file_script(
                &format!(
                    "umask 077; d=\"$HOME/.yoke/handoffs\"{folder}; mkdir -p \"$d\" && f=\"$d\""
                ),
                &format!(".{name}.tmp"),
                bytes,
                Some(&format!(
                    "chmod {mode} \"$f\" && mv -f \"$f\" \"$d\"/{name}"
                )),
            );
            self.bridge.run_script(host, &script)
        };
        Ok(place("", "take", "700", files::TAKE.as_bytes())?.success()
            && place(&format!("/waiting/{to}"), &name, "600", words.as_bytes())?.success())
    }

    /// The message as `to` reads it once it has it.
    fn words(&self, record: &Record, to: &str) -> Result<String> {
        let events = self.events()?;
        let Some(Event::Sent {
            text,
            context,
            author,
            ..
        }) = sent_with_id(&events, self.id)
        else {
            return Err(BridgeError::Invalid(
                "no such message in this thread".into(),
            ));
        };
        let slot = record.handoff.as_ref().and_then(|a| a.slot.as_deref());
        if let Some(slot) = slot {
            let original = crate::bridge::with_library(
                self.bridge.store().dir(),
                self.project,
                self.thread,
                author,
                text,
            );
            return front_desk::handed_on(
                self.bridge,
                self.thread,
                self.project,
                self.id,
                slot,
                author,
                context.as_deref(),
                front_desk::FIND_FOR_LEAD,
                &original,
                false,
            );
        }
        let hand_off =
            to == CHIEF_OF_STAFF && front_desk::has_researcher(self.bridge, self.project);
        Ok(self.own_words(record, to, hand_off)?.0)
    }

    /// The message as `to` reads it to answer it, as `KitchenBridge::message_body` gives it. The
    /// lead's says what the person has been told.
    fn own_words(
        &self,
        record: &Record,
        to: &str,
        hand_off: bool,
    ) -> Result<(String, Option<u64>)> {
        let events = self.events()?;
        let Some(Event::Sent {
            text,
            context,
            author,
            ..
        }) = sent_with_id(&events, self.id)
        else {
            return Err(BridgeError::Invalid(
                "no such message in this thread".into(),
            ));
        };
        let (body, read) = self.bridge.message_body(
            self.project,
            to,
            self.id,
            text,
            context.as_deref(),
            author,
            self.thread,
            self.threads,
            hand_off,
            crate::preamble::in_card_discussion(super::own_words(text)),
        )?;
        let said = record.reply.text.as_deref().filter(|_| to == LEAD);
        let body = match said {
            Some(said) => under_top(
                &body,
                &format!(
                    "(Note from Yoke: they have already been told this in your name: “{}”. Don't say it again.)",
                    said.split_whitespace().collect::<Vec<_>>().join(" ")
                ),
            ),
            None => body,
        };
        Ok((body, read))
    }

    /// What asks the lead to answer from the attempt's findings. The message went to the researcher
    /// alone, so the lead reads it here for the first time. None without findings to answer from.
    fn answer_ask(&self, record: &Record) -> Option<Result<(String, Option<u64>)>> {
        let a = record.handoff.as_ref()?;
        let findings = format!("{}.md", a.slot.as_ref()?);
        let from = self.label(&self.now_with(&a.to.name));
        let words = self.own_words(record, LEAD, false);
        Some(words.and_then(|(body, read)| {
            let posted = front_desk::posted_in_discussion(&self.events()?, self.id);
            let ask = front_desk::ask_to_answer(self.id, &from, &findings, self.id, posted);
            let ask = format!("Yoke, not a person, asks: {ask}");
            Ok((under_top(&body, &ask), read))
        }))
    }

    /// The label a person knows agent `name` by.
    fn label(&self, name: &str) -> String {
        if name == LEAD {
            return lead_label(self.project);
        }
        crate::agents::cook_label(self.bridge, self.project, name).unwrap_or_else(|_| name.into())
    }

    /// Show what a researcher wrote for `record`'s attempt, under the message, which stays open for
    /// the lead's answer. Of one the lead passed it on to, only the notes: `Threads::poll_helper`
    /// shows its findings and asks the lead.
    fn take_in_findings(&mut self, record: &Record) -> io::Result<()> {
        let Some(a) = record.handoff.as_ref() else {
            return Ok(());
        };
        let (slot, name, notes_only) = match &a.slot {
            Some(slot) => (slot.clone(), self.now_with(&a.to.name), false),
            None => match self.passed_on()? {
                Some((name, slot)) => (slot, name, true),
                None => return Ok(()),
            },
        };
        if !matches!(
            a.state,
            State::Queued | State::Unconfirmed | State::Taken | State::FindingsIn
        ) {
            return Ok(());
        }
        let marker = format!("{}{slot} -->", front_desk::REPLY_LINE);
        let replies = (self.bridge.poll_replies(self.project, &slot)).map_err(io_error)?;
        // Notes on its way there come first, as it wrote them.
        let found: Vec<(String, String)> = (replies.into_iter())
            .filter(|r| !(notes_only && r.is_final))
            .filter_map(|r| {
                let text = match r.is_final {
                    true => front_desk::helper_answer(&r.text, &marker)?,
                    false => r.text,
                };
                Some((r.file, text))
            })
            .collect();
        if found.is_empty() {
            return Ok(());
        }
        let from = Some(self.label(&name));
        {
            let _w = (self.threads.write.lock()).unwrap_or_else(|e| e.into_inner());
            let events = self.events()?;
            if front_desk::ended(&events, self.id) {
                return Ok(());
            }
            let fresh: Vec<Event> = (found.iter())
                .filter(|(file, _)| !shows(&events, file))
                .map(|(file, text)| Event::Reply {
                    id: self.id.into(),
                    at: now_ms(),
                    file: file.clone(),
                    seq: None,
                    is_final: false,
                    text: crate::reply_review::without_attention_markers(text),
                    from: from.clone(),
                })
                .collect();
            if !fresh.is_empty() {
                self.threads.append(self.thread, &fresh)?;
            }
        }
        let files: Vec<String> = found.into_iter().map(|(file, _)| file).collect();
        // Left there, it is known to be shown already.
        if let Err(e) = (self.bridge).ack_replies_for(self.project, &slot, Some(self.id), &files) {
            eprintln!("yoke: moving the findings on {}: {e}", self.id);
        }
        Ok(())
    }

    /// The agent the lead passed the message on to, and its reply file without the ending, until
    /// the thread shows what it found.
    fn passed_on(&self) -> io::Result<Option<(String, String)>> {
        let helper = front_desk::helper_and_slot(self.bridge, &self.project.id, self.id);
        let Some((name, slot)) = helper.map_err(io_error)? else {
            return Ok(None);
        };
        let slot = slot.unwrap_or_else(|| self.id.into());
        let found = slot != self.id && shows(&self.events()?, &format!("{slot}.md"));
        Ok((!found).then_some((name, slot)))
    }

    /// What the thread shows that agents wrote for the attempt.
    fn shown(&self, record: &Record) -> io::Result<Outcome> {
        let front = reply_file(self.id);
        let events = self.events()?;
        let answered = events.iter().any(|e| {
            matches!(e, Event::Reply { id, file, is_final: true, .. } if id == self.id && *file != front)
        });
        let slot = record.handoff.as_ref().and_then(|a| a.slot.as_ref());
        Ok(match slot {
            _ if answered => Outcome::Answer,
            Some(slot) if shows(&events, &format!("{slot}.md")) => Outcome::Findings,
            _ => Outcome::Nothing,
        })
    }

    /// The last note the agent of `record`'s current attempt wrote on its way to an answer, and
    /// when. One from an attempt before says nothing about this one.
    fn progress(&self, record: &Record) -> Option<(u64, String)> {
        let front = reply_file(self.id);
        let a = record.handoff.as_ref()?;
        let passed = (record.follow.as_ref()).is_some_and(|f| f.passed_to.is_some());
        let slot = match passed {
            true => self.passed_on().ok()?.map(|(_, slot)| slot),
            false => a.slot.clone(),
        };
        let from_now = |at: u64, file: &str| match &slot {
            Some(slot) => file.starts_with(slot.as_str()),
            // Not those of an agent it was passed on to, which has a file of its own.
            None => file.starts_with(self.id) && (a.n == 1 || a.at.is_none_or(|since| at >= since)),
        };
        self.events().ok()?.into_iter().rev().find_map(|e| match e {
            Event::Reply {
                id,
                at,
                file,
                is_final: false,
                text,
                ..
            } if id == self.id
                && file != front
                && from_now(at, &file)
                && !text.starts_with(front_desk::RECEIPT) =>
            {
                Some((at, text))
            }
            _ => None,
        })
    }

    /// The person interrupted its agent since it was last asked for.
    fn interrupted(&self) -> bool {
        if self.asked {
            return false;
        }
        let index = self.threads.open_index(self.thread, |index| {
            (index.asked.iter()).any(|m| m.id == self.id && m.interrupted)
        });
        index.unwrap_or(true)
    }

    /// The current attempt's ticket, as moves off a usage limit have left it, and who has it.
    fn ticket(&self) -> (Option<String>, Option<String>) {
        let Some(a) = self.last.as_ref().and_then(|r| r.handoff.as_ref()) else {
            return (None, None);
        };
        let route = (a.ticket.as_deref()).and_then(|t| {
            crate::limit_move::ticket_route(self.bridge.store(), &self.project.id, t)
        });
        match route {
            Some(route) => (Some(route.ticket), Some(route.cook)),
            None => (a.ticket.clone(), a.reminded.clone()),
        }
    }

    /// The agent that has what went to `to`, as moves off a usage limit have left it.
    fn now_with(&self, to: &str) -> String {
        self.ticket().1.unwrap_or_else(|| to.into())
    }

    /// How a ticket that Yoke itself wrote went.
    fn asked(&self, sent: Result<Option<String>>, what: &str) -> Sent {
        match sent {
            Ok(Some(ticket)) => Sent::Ticket(ticket),
            Ok(None) | Err(BridgeError::Unconfirmed(_) | BridgeError::Timeout(_)) => Sent::Unknown,
            Err(e) => {
                eprintln!("yoke: {what} for {}: {e}", self.id);
                Sent::NotDelivered
            }
        }
    }
}

/// `body` with `line` after its first line, which names the message.
fn under_top(body: &str, line: &str) -> String {
    match body.split_once('\n') {
        Some((top, rest)) => format!("{top}\n{line}\n{rest}"),
        None => format!("{body}\n{line}"),
    }
}

/// Whether `events` hold a reply from `file`.
fn shows(events: &[Event], file: &str) -> bool {
    (events.iter()).any(|e| matches!(e, Event::Reply { file: f, .. } if f == file))
}

impl Hands for Reach<'_> {
    fn now(&self) -> u64 {
        self.now
    }

    fn save(&mut self, record: &Record) -> io::Result<()> {
        crash::at_save(false);
        self.locked.save(record)?;
        let line = HandoffLine::of(record);
        let told = self.last.as_ref().and_then(HandoffLine::of) == line;
        self.last = Some(record.clone());
        // Nothing may be added to the thread for it, so the window is told to look here too.
        if !told {
            self.threads.tell_changed(self.thread);
        }
        crash::at_save(true);
        Ok(())
    }

    fn authorize(&mut self, record: &Record, target: &str, act: Act) -> Verdict {
        let ask = Ask {
            id: &record.id,
            scope: &record.scope,
            target,
            act,
            approval: record.approval.as_ref(),
            counted: record.counted.as_ref(),
        };
        self.ask(|desk| scope::authorize(&ask, desk))
    }

    fn standing(&mut self, record: &Record, target: &str) -> std::result::Result<(), Verdict> {
        self.ask(|desk| scope::standing(&record.scope, &record.id, target, desk))
    }

    fn give_back(&mut self, id: &str, counted: &Counted) -> bool {
        let dir = self.bridge.store().dir();
        let (agent, day) = (&counted.agent, &counted.day);
        crate::request_cap::give_back_for(dir, &self.project.id, agent, day, id).is_ok()
    }

    fn lead(&mut self) -> Target {
        Target {
            name: LEAD.into(),
            researcher: false,
            words: false,
        }
    }

    fn session_free(&mut self) -> bool {
        self.session
    }

    fn show(&mut self, id: &str, text: &str) -> io::Result<()> {
        let file = reply_file(id);
        let r = self.last.as_ref();
        // The whole answer: with a handoff, the agent's is still to come.
        let ends = r.is_some_and(|r| {
            r.handoff.is_none()
                && (r.decision.state == DecisionState::Refused
                    || r.decision.choice == Some(Choice::Answer))
        });
        let by_itself = ends && r.is_some_and(|r| r.reply.written);
        // It speaks as the lead, also on a message the person sent to another agent.
        let from = r
            .filter(|r| r.settled && r.target.name != LEAD)
            .map(|_| desk_label(self.project));
        let channel = r.map(|r| r.scope.channel.clone()).unwrap_or_default();
        let dir = self.bridge.store().dir();
        let name = (by_itself.then(|| crate::channels::view(dir, &self.project.id).ok()))
            .flatten()
            .and_then(|v| v.channels.into_iter().find(|c| c.id == channel))
            .map(|c| c.name);
        let _w = (self.threads.write.lock()).unwrap_or_else(|e| e.into_inner());
        let events = self.events()?;
        // Cancelled since it was saved: a late reply isn't shown, or told to the lead.
        if shows(&events, &file) || front_desk::cancelled(&events, id) {
            return Ok(());
        }
        if by_itself {
            let (asked, who) = match sent_with_id(&events, id) {
                Some(Event::Sent { text, author, .. }) => (text.clone(), author.name.clone()),
                _ => Default::default(),
            };
            // Kept first: an answer the lead never hears of is worse than one it hears of early.
            notes::add(
                dir,
                &self.project.id,
                Note {
                    id: id.into(),
                    at: self.now,
                    channel: name.unwrap_or(channel),
                    who,
                    asked,
                    said: text.into(),
                },
            )?;
        }
        let e = Event::Reply {
            id: id.into(),
            at: now_ms(),
            file,
            seq: None,
            is_final: ends,
            text: text.into(),
            from,
        };
        self.threads.append(self.thread, &[e])
    }

    fn put(&mut self, record: &Record, to: &str, n: u32) -> bool {
        // Asked while nothing has gone: past here, a swarm that is down leaves it unknown whether
        // the ticket went.
        if self.roster().is_none() {
            return false;
        }
        let put = self.words(record, to).and_then(|words| match self.local() {
            Some(files) => {
                files.install_take()?;
                files.put(to, self.id, n, &words)?;
                Ok(true)
            }
            None => self.put_remote(to, n, &words),
        });
        put.unwrap_or_else(|e| {
            eprintln!("yoke: writing the handoff of {}: {e}", self.id);
            false
        })
    }

    fn send(&mut self, record: &Record, to: &Target, n: u32) -> Sent {
        if self.stopped() || self.roster().is_none() {
            return Sent::NotDelivered;
        }
        let body = if to.words {
            match self.words(record, &to.name) {
                Ok(words) => words,
                Err(e) => {
                    eprintln!("yoke: the words of {}: {e}", self.id);
                    return Sent::NotDelivered;
                }
            }
        } else {
            ticket_text(&self.project.id, &to.name, self.id, n)
        };
        let sent = (self.bridge).send_desk_prompt(self.project, &to.name, self.id, &body);
        match sent {
            Ok(sent) => sent.ticket_id().map_or(Sent::Unknown, Sent::Ticket),
            Err(BridgeError::Unconfirmed(_) | BridgeError::Timeout(_)) => Sent::Unknown,
            Err(e) if crate::bridge::unknown_kitchen(&e) => Sent::NotDelivered,
            Err(BridgeError::Failed(e) | BridgeError::Refused(e)) => {
                eprintln!("yoke: {} wasn't given {}: {e}", to.name, self.id);
                Sent::Refused
            }
            // Each comes only before the ticket is asked for.
            Err(e) => {
                eprintln!("yoke: {} waits to go to {}: {e}", self.id, to.name);
                Sent::NotDelivered
            }
        }
    }

    fn look(&mut self, to: &str, id: &str, n: u32) -> Place {
        match self.local() {
            Some(files) => files.look(to, id, n).unwrap_or(Place::Unknown),
            None => self.remote("look", to, n),
        }
    }

    fn taken_ago(&mut self, to: &str, id: &str, n: u32) -> Option<u64> {
        let ago = match self.local() {
            Some(files) => files.taken_ago(to, id, n),
            None => self.taken_ago.get(),
        };
        // The looks before this one can take a while, and `now` is from before them.
        let since = u64::try_from(self.began.elapsed().as_millis()).unwrap_or(u64::MAX);
        ago.map(|ago| ago.saturating_sub(since))
    }

    fn withdraw(&mut self, to: &str, id: &str, n: u32, after_turn: bool) -> Place {
        let op = match after_turn {
            true => "withdraw-taken",
            false => "withdraw",
        };
        match self.local() {
            Some(files) => (files.withdraw(to, id, n, after_turn)).unwrap_or(Place::Unknown),
            None => self.remote(op, to, n),
        }
    }

    fn delete(&mut self, to: &str, id: &str, n: u32) -> bool {
        match self.local() {
            Some(files) => files.delete(to, id, n).is_ok(),
            None => self.remote("delete", to, n) == Place::Nowhere,
        }
    }

    fn outcome(&mut self, record: &Record, _: &str, _: u32) -> Outcome {
        let shown = self.shown(record).unwrap_or(Outcome::Nothing);
        if shown != Outcome::Nothing || self.stopped() {
            return shown;
        }
        // Read once more: the turn was looked at since the thread's last poll.
        let to = &self.project.id;
        let read = self.take_in_findings(record).and_then(|()| {
            (self
                .threads
                .poll_message(self.bridge, self.thread, self.id, to))
            .map_err(io_error)
        });
        if let Err(e) = read {
            eprintln!("yoke: the replies to {}: {e}", self.id);
        }
        self.shown(record).unwrap_or(Outcome::Nothing)
    }

    fn turn(&mut self, to: &str, id: &str, _: u32) -> Turn {
        // The lead gave it to a researcher itself: the message is in hand until its answer.
        if !matches!(front_desk::queued_helper(self.bridge, id), Ok(None)) {
            return Turn::Running;
        }
        if self.stopped() || self.interrupted() {
            return Turn::Unknown;
        }
        let (ticket, moved) = self.ticket();
        let agent = moved.unwrap_or_else(|| to.into());
        let mut turn = pickup::turn_of(self.bridge, self.project, &agent, ticket.as_deref());
        // A steered lead can have the message while its ticket still waits, so that ticket doesn't
        // say how the turn goes. The lead's own state does.
        let steered =
            (self.last.as_ref()).is_some_and(|r| r.handoff.as_ref().is_some_and(|a| a.steered));
        if steered && turn == Turn::Unknown {
            turn = pickup::turn_of(self.bridge, self.project, &agent, None);
        }
        if turn != Turn::Over {
            return turn;
        }
        let a = self.last.as_ref().and_then(|r| r.handoff.as_ref());
        let since = a.and_then(|a| a.taken_at.or(a.at)).unwrap_or(self.now);
        let last_turn = self.last.as_ref().is_some_and(|r| r.last_turn);
        let left = (self.roster())
            .is_some_and(|r| !r.agents.is_empty() && !r.agents.iter().any(|a| a.name == agent));
        let noted = (self.last.as_ref()).is_some_and(|r| self.progress(r).is_some());
        // One that said how it was getting on may go on in a later turn, while it is here.
        if self.now.saturating_sub(since) < SETTLE_MS
            || (!left && !last_turn && !self.asked && noted)
        {
            return Turn::Unknown;
        }
        Turn::Over
    }

    fn seat(&mut self, to: &str) -> Seat {
        let (_, moved) = self.ticket();
        let researcher = (self.last.as_ref())
            .and_then(|r| r.handoff.as_ref())
            .is_some_and(|a| a.to.researcher);
        let Some(roster) = self.roster().filter(|r| !r.agents.is_empty()) else {
            return Seat::Unknown;
        };
        let here = |name: &str| roster.agents.iter().any(|a| a.name == name);
        match moved.filter(|m| m != to && here(m)) {
            Some(name) => Seat::Replaced(Target {
                name,
                researcher,
                words: false,
            }),
            None if to == LEAD || here(to) => Seat::Here,
            None => Seat::Empty,
        }
    }

    fn ask_lead(&mut self, record: &Record) -> Sent {
        if self.stopped() || self.roster().is_none() {
            return Sent::NotDelivered;
        }
        let Some(asked) = self.answer_ask(record) else {
            return Sent::Refused;
        };
        let sent = asked.and_then(|(body, read)| {
            let sent = (self.bridge).send_desk_prompt(self.project, LEAD, self.id, &body)?;
            let ticket = sent.ticket_id();
            if let Some(upto) = read.filter(|_| ticket.is_some()) {
                // It has gone: this may only make the lead read them twice.
                let told = notes::told(self.bridge.store().dir(), &self.project.id, upto);
                if let Err(e) = told {
                    eprintln!("yoke: the lead read what the front line answered: {e}");
                }
            }
            Ok(ticket)
        });
        self.asked(sent, "asking the lead to answer")
    }

    fn lead_turn(&mut self, _: &str) -> Turn {
        if self.stopped() {
            return Turn::Unknown;
        }
        pickup::turn_of(self.bridge, self.project, LEAD, None)
    }

    fn has_it(&mut self, to: &str) -> String {
        self.now_with(to)
    }

    fn is_stopped(&mut self) -> bool {
        self.stopped()
    }

    fn name(&mut self, agent: &str) -> String {
        self.label(agent)
    }

    fn free_researcher(&mut self, not: &[String]) -> Option<Target> {
        let mut taken = front_desk::recently_given(self.bridge);
        taken.extend_from_slice(not);
        front_desk::idle_researcher(self.roster()?, &taken)?;
        // One kept for one person takes no one else's question; nor does any while that can't be read.
        let host = &self.project.kitchen.host;
        let kept = Reserved::read_within(self.bridge, host, MESSAGE_WAITS);
        let kept = kept.map_err(|e| {
            crate::applog::write(&format!("Moving msg-{} to a free researcher: {e}", self.id));
        });
        let roster = self.roster()?;
        taken.extend(kept.ok()?.names(&roster.kitchen_id).map(String::from));
        let name = front_desk::idle_researcher(roster, &taken)?;
        Some(Target {
            name,
            researcher: true,
            words: false,
        })
    }

    fn ahead(&mut self, agent: &str) -> Ahead {
        let found = (self.roster()).and_then(|r| r.agents.iter().find(|a| a.name == agent));
        let Some(a) = found else {
            return Ahead::Unknown;
        };
        if a.paused.is_some() {
            return Ahead::Paused;
        }
        if a.blocked.is_some() {
            return Ahead::Blocked;
        }
        // The queue holds the message's own ticket too.
        let others = a.queued.unwrap_or(0).saturating_sub(1);
        match a.active.is_some() || a.state != "idle" || others > 0 {
            true => Ahead::Busy(others),
            false => Ahead::Nothing,
        }
    }

    fn lead_ticket(&mut self, record: &Record) -> LeadTicket {
        let ticket = record.handoff.as_ref().and_then(|a| a.lead_ticket.clone());
        let status = ticket.and_then(|ticket| {
            let k = self.bridge.kitchen_of(self.project).ok()?;
            self.bridge.ticket_status(&k, &ticket).ok()?
        });
        let held = (self.roster())
            .and_then(|r| r.agents.iter().find(|a| a.name == LEAD))
            .is_none_or(|a| a.paused.is_some() || a.blocked.is_some());
        match status.as_deref() {
            Some("queued" | "delivering") => LeadTicket::Queued,
            Some("delivered") if !held => LeadTicket::Running,
            // The lead's ticket completes as its turn starts, and its turns name no ticket.
            Some("delivered" | "completed") => LeadTicket::Taken,
            _ => LeadTicket::Unknown,
        }
    }

    fn move_up(&mut self, record: &Record) -> bool {
        let ticket = record.handoff.as_ref().and_then(|a| a.lead_ticket.clone());
        let (Some(ticket), Some(Ok((body, _)))) = (ticket, self.answer_ask(record)) else {
            return false;
        };
        let (project, thread) = (self.project, self.thread);
        // The chat's poll writes the copy the lead reads first, and tries again until it is there.
        let kept = crate::waiting::kept(self.bridge.store().dir(), self.id);
        if let Some(e) = kept.filter(|e| e.first && e.ticket == ticket) {
            return e.copy == crate::waiting::Copied::Yes;
        }
        (self.bridge).wait_first(project, LEAD, self.id, &body, thread, &ticket);
        false
    }

    fn tell_lead(&mut self, record: &Record) -> Told {
        let Some(a) = record.handoff.as_ref() else {
            return Told::Maybe;
        };
        if self.stopped() || self.roster().is_none() {
            return Told::No;
        }
        let notice = format!(
            "msg-{}, a person's message, has waited 15 minutes for @{}, which hasn't picked it up. It is still that agent's: don't answer it or give it to anyone else. Look at what keeps that agent from it.",
            self.id,
            self.label(&self.now_with(&a.to.name))
        );
        let sent = self.bridge.send_notice(self.project, LEAD, &notice);
        match self.asked(sent, "telling the lead it waits") {
            Sent::Ticket(_) => Told::Yes,
            Sent::NotDelivered => Told::No,
            Sent::Refused | Sent::Unknown => Told::Maybe,
        }
    }

    fn ask_update(&mut self, record: &Record) -> Told {
        let Some(a) = record.handoff.as_ref() else {
            return Told::Maybe;
        };
        if self.stopped() {
            return Told::No;
        }
        // One the lead passed on is asked of the agent that has it, in that agent's own file.
        let (passed, slot) = match self.passed_on() {
            Ok(Some((name, slot))) => (Some(name), Some(slot)),
            Ok(None) => (None, a.slot.clone()),
            Err(e) => {
                eprintln!("yoke: who has message {} can't be read: {e}", self.id);
                return Told::No;
            }
        };
        // A ticket would wait until the turn it asks about is over.
        let line = format!(
            "[Yoke] msg-{} has had no answer for 15 minutes. Write one line on where it stands to ~/.yoke/replies/{}.N.md, with N the next number you haven't used (temporary file, then rename), and go on with it. If you have answered it, there is nothing to do.",
            self.id,
            slot.as_deref().unwrap_or(self.id)
        );
        let agent = passed.unwrap_or_else(|| self.now_with(&a.to.name));
        let typing = crate::agents::Typing::Unseen;
        match crate::agents::type_line(self.bridge, self.project, &agent, &line, typing) {
            Ok(typed) if typed.sent => Told::Yes,
            // The line is in its input, and Enter may not have been pressed.
            Ok(_) => Told::Maybe,
            // Before any key: at a question, say.
            Err(BridgeError::Refused(e)) => {
                eprintln!("yoke: {agent} wasn't asked about {}: {e}", self.id);
                Told::No
            }
            Err(e) => {
                eprintln!(
                    "yoke: {agent} may not have been asked about {}: {e}",
                    self.id
                );
                Told::Maybe
            }
        }
    }

    fn latest_note(&mut self, record: &Record) -> Option<(u64, String)> {
        self.progress(record)
    }

    fn given_on(&mut self) -> io::Result<Option<Target>> {
        // Held while the lead's request is carried out, so one on its way out is known.
        let _route = front_desk::lock_route(self.bridge, self.id).map_err(io_error)?;
        let helper = front_desk::queued_helper(self.bridge, self.id).map_err(io_error)?;
        Ok(helper.map(|name| Target {
            name,
            researcher: false,
            words: true,
        }))
    }

    fn passed_to(&mut self) -> io::Result<Option<String>> {
        Ok(self.passed_on()?.map(|(name, _)| name))
    }

    fn tell_to_stop(&mut self, to: &str, id: &str, n: u32) -> Sent {
        if self.stopped() {
            return Sent::NotDelivered;
        }
        // Its work can have moved since the cancel was saved, and it can have left the swarm.
        let helper = (n == GIVEN_ON)
            .then(|| front_desk::helper_now(self.bridge, &self.project.id, id).ok()?)
            .flatten();
        let to = helper.as_deref().unwrap_or(to);
        let Some(roster) = self.roster() else {
            return Sent::NotDelivered;
        };
        let listed: Vec<_> = roster.agents.iter().map(|a| a.name.clone()).collect();
        if self.has_left(to, &listed) {
            return Sent::Refused;
        }
        // A move off a usage limit can have given its work to another agent since.
        let its =
            (self.last.as_ref().and_then(|r| r.handoff.as_ref())).is_some_and(|a| a.to.name == to);
        let moved = self.ticket().1.filter(|_| its);
        let to = moved.as_deref().unwrap_or(to);
        let why = match self.last.as_ref().and_then(|r| r.handoff.as_ref()?.why) {
            Some(Why::Denied) => "The project's owner turned down",
            _ => "The person cancelled",
        };
        let took = match n {
            GIVEN_ON => String::new(),
            _ => format!(", which you took as {id}.{n}"),
        };
        let notice = format!(
            "{why} msg-{id}{took}. Stop work on it and write no answer. If you have finished with it, there is nothing to do."
        );
        let sent = self.bridge.send_notice(self.project, to, &notice);
        self.asked(sent, "saying it is cancelled")
    }

    fn type_take(&mut self, to: &str, id: &str, n: u32) -> Told {
        let line = take_line(to, id, n);
        let typing = crate::agents::Typing::Unseen;
        match crate::agents::type_line(self.bridge, self.project, to, &line, typing) {
            Ok(typed) if typed.sent => return Told::Yes,
            // Never typed again: the queued ticket still has the command.
            Ok(typed) => eprintln!(
                "yoke: {id} was typed to {to}, but Enter wasn't pressed: {}",
                typed.detail.unwrap_or_default()
            ),
            Err(e) => eprintln!("yoke: {id} may not have been typed to {to}: {e}"),
        }
        Told::Maybe
    }

    /// Looked at before the one try is used up, so a lead at a question now is steered once it has
    /// been answered. [`crate::agents::type_line`] looks once more just before it types.
    fn lead_can_be_steered(&mut self) -> bool {
        let Some(roster) = self.roster() else {
            return false;
        };
        let ready = (roster.agents.iter())
            .find(|a| a.name == LEAD)
            .is_some_and(|a| !blocked(a) && a.paused.is_none());
        if !ready {
            return false;
        }
        match crate::agents::peek(self.bridge, self.project, LEAD, false) {
            Ok(screen) => screen.state != "blocked" && !crate::agents::at_question(&screen.lines),
            Err(e) => {
                eprintln!("yoke: the lead's screen can't be read for {}: {e}", self.id);
                false
            }
        }
    }
}

/// The command that gives `agent` attempt `n`'s message.
fn take_command(agent: &str, id: &str, n: u32) -> String {
    format!("\"$HOME/.yoke/handoffs/take\" {agent} {id}.{n}")
}

/// What is typed into the lead's running session for attempt `n`: one line, and none of the
/// person's words.
fn take_line(agent: &str, id: &str, n: u32) -> String {
    format!(
        "[Yoke] A person's message has waited over a minute for you. Run this command now, answer the message it gives you, then go on with what you were doing: {}",
        take_command(agent, id, n)
    )
}

/// The ticket for attempt `n`: how to take the message, and none of its words.
fn ticket_text(project: &str, agent: &str, id: &str, n: u32) -> String {
    format!(
        "[Yoke · message {id}]\n{}\nA person's message is waiting for you. Run this command now. It gives you the message, and how to answer it, once:\n\n{}\n\nIf it says the message is already in hand, or isn't yours, there is nothing to do for it.",
        crate::waiting::ahead(project, agent),
        take_command(agent, id, n)
    )
}

/// Where tests stop Yoke: at one save of a record, just before or just after it is written.
#[cfg(test)]
mod crash {
    use std::cell::Cell;

    thread_local! {
        /// Saves so far, and which to stop at (written or not).
        pub static SAVES: Cell<usize> = const { Cell::new(0) };
        pub static AT: Cell<Option<(usize, bool)>> = const { Cell::new(None) };
    }

    pub fn at_save(written: bool) {
        if AT.get() == Some((SAVES.get(), written)) {
            AT.set(None);
            std::panic::resume_unwind(Box::new("Yoke stopped"));
        }
        if written {
            SAVES.set(SAVES.get() + 1);
        }
    }
}
#[cfg(not(test))]
mod crash {
    pub fn at_save(_: bool) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::chat::live_line::Stage;
    use crate::instant::record::Progress;
    use crate::instant::steps::{Line, MAX_ATTEMPTS, SEND_WITHIN};
    use std::panic::{catch_unwind, AssertUnwindSafe};

    mod instant;
    mod race;

    const WORDS: &str = "Why is the sidebar slow?";
    const PROMISE: &str = "I'm passing this on now.";
    const FL: &str = "fl-01";
    const MINUTE: u64 = 60_000;

    /// A project whose swarm answers from files a test rewrites, on this Mac or over the fake ssh.
    /// Its agents run the command a ticket gives, as real ones do.
    struct World {
        rig: Rig,
        project: Project,
        threads: Threads,
        id: String,
        /// How far past the real clock the test is.
        ahead: u64,
        session: bool,
        crashed: bool,
        /// Tickets the agents have run, and what each printed of the person's words.
        ran: usize,
        read: Vec<String>,
    }

    fn target(name: &str) -> Target {
        Target {
            name: name.into(),
            researcher: name.starts_with("researcher"),
            words: false,
        }
    }

    impl World {
        fn on(host: &str) -> World {
            let rig = Rig::new();
            rig.kitchen_cases(
                r#"  status) d=$(dirname "$0")
    [ -e "$d/down" ] && { echo "supervisor did not answer" >&2; exit 1; }
    case "$*" in *--full*) exec cat "$d/full.json" ;; *) exec cat "$d/plain.json" ;; esac ;;
  ticket) d=$(dirname "$0"); echo x >> "$d/count"
    [ -e "$d/closed" ] && { echo "ERR_KITCHEN unknown kitchen k" >&2; exit 1; }
    [ -e "$d/unsure" ] && { echo "connection lost" >&2; exit 1; }
    echo "{\"status\":\"queued\",\"ticket\":\"t$(wc -l < "$d/count" | tr -d ' ')\"}" ;;"#,
            );
            let project = rig.project(host, "k", "/");
            let threads = Threads::new(rig.bridge.store().dir());
            threads.ask_again_on_its_own();
            let w = World {
                rig,
                project,
                threads,
                id: crate::store::new_id(),
                ahead: 0,
                session: false,
                crashed: false,
                ran: 0,
                read: Vec::new(),
            };
            w.says(&["sous", "researcher-1", "eng1"], &[]);
            w
        }

        /// The swarm has `agents`, all at rest, and `tickets` as (id, agent, status).
        fn says(&self, agents: &[&str], tickets: &[(&str, &str, &str)]) {
            let role = |name: &str| match name.starts_with(RESEARCHER) {
                true => RESEARCHER.to_string(),
                false => name.to_string(),
            };
            let plain: Vec<_> = (agents.iter())
                .map(|n| serde_json::json!({"name": n, "role": role(n), "state": "idle", "active": null}))
                .collect();
            let full: Vec<_> = (agents.iter())
                .map(|n| serde_json::json!({"agent": {"name": n, "busy": false, "active": null}}))
                .collect();
            let tickets: Vec<_> = (tickets.iter())
                .map(|(id, cook, status)| serde_json::json!({"id": id, "cook": cook, "status": status}))
                .collect();
            let write = |file: &str, v: serde_json::Value| {
                fs::write(self.rig.dir.path().join(file), v.to_string()).unwrap()
            };
            write(
                "plain.json",
                serde_json::json!({"kitchen_id": "i1", "agents": plain}),
            );
            write(
                "full.json",
                serde_json::json!({"agents": full, "tickets": tickets}),
            );
        }

        fn flag(&self, name: &str, on: bool) {
            let path = self.rig.dir.path().join(name);
            match on {
                true => fs::write(path, "").unwrap(),
                false => fs::remove_file(path).unwrap(),
            }
        }

        /// `op`, after which Yoke may have been stopped and started again.
        fn go(&mut self, op: impl FnOnce(&World)) {
            let stopped = catch_unwind(AssertUnwindSafe(|| op(self))).is_err();
            if stopped {
                assert!(
                    crash::AT.get().is_none(),
                    "a failure, not the stop asked for"
                );
                (self.crashed, self.session) = (true, false);
                self.in_order();
                self.restart();
                self.poll();
            }
        }

        fn restart(&mut self) {
            self.threads = Threads::new(self.rig.bridge.store().dir());
            self.threads.ask_again_on_its_own();
        }

        fn message(&self, to: &str, session: bool) {
            self.message_saying(WORDS, to, session);
        }

        fn message_saying(&self, text: &str, to: &str, session: bool) {
            self.message_named(text, to, session, false);
        }

        /// `named`: the person named `to`.
        fn message_named(&self, text: &str, to: &str, session: bool, named: bool) {
            let m = NewMessage {
                text,
                context: None,
                channel: None,
                target: target(to),
                settled: named,
                id: Some(self.id.clone()),
            };
            self.threads
                .send_to_front_line(
                    &self.rig.bridge,
                    &self.project.id,
                    &self.project,
                    m,
                    session,
                )
                .unwrap();
        }

        /// The front line takes the message, decides on `line` and writes `said`.
        fn answers_first(&mut self, line: Line, said: &str) {
            self.session = true;
            self.go(|w| w.message("sous", true));
            if self.session {
                self.go(|w| w.word(|r, h| r.line(FL, line, h).map(|_| ())));
            }
            if self.session {
                self.go(|w| w.word(|r, h| r.finish(FL, said, h)));
            }
        }

        fn hand_to(&mut self, name: &str) {
            self.answers_first(Line::Handoff(target(name)), PROMISE);
        }

        fn word(&self, word: impl FnOnce(&mut Record, &mut dyn Hands) -> io::Result<()>) {
            let done = self
                .threads
                .front_line(&self.rig.bridge, &self.project.id, &self.id, word);
            assert_eq!(done.unwrap(), Some(()));
        }

        /// A usage limit moves ticket `from` to `cook`, as its ticket `to`.
        fn moves(&self, from: &str, to: &str, cook: &str) {
            let route = crate::limit_move::TicketRoute {
                ticket: to.into(),
                cook: cook.into(),
                at: now_ms(),
            };
            let store = self.rig.bridge.store();
            crate::limit_move::record_ticket_move(store, &self.project.id, from, route).unwrap();
        }

        fn ask_again(&self) -> Result<Event> {
            let (b, thread) = (&self.rig.bridge, &self.project.id);
            self.threads.ask_again(b, thread, &self.id, WORDS, None)
        }

        /// What the app's poll does for the thread's messages.
        fn poll(&self) {
            let (b, t, now) = (&self.rig.bridge, &self.project.id, now_ms() + self.ahead);
            for (id, to) in self.threads.open_messages(t).unwrap() {
                let _ = self.threads.poll_message(b, t, &id, &to);
            }
            let none = HashSet::new();
            self.threads.follow_handoffs(b, t, &none, now);
            self.threads.resume_deliveries(b, t, &none, now);
            self.threads.retry_unanswered(b, t, &none, now);
        }

        fn later(&mut self, ms: u64) {
            self.ahead += ms;
            self.go(|w| w.poll());
        }

        /// Each ticket the swarm was given, with its agent.
        fn tickets(&self) -> Vec<(String, String)> {
            (self.rig.calls().into_iter())
                .filter(|c| c[0] == "ticket")
                .map(|c| {
                    let at = c.iter().position(|a| a == "--").unwrap();
                    (c[at + 1].clone(), c[at + 2].clone())
                })
                .collect()
        }

        /// Run what ticket number `i` says. Whether it gave the person's words.
        fn run(&mut self, i: usize) -> bool {
            let (agent, text) = self.tickets().swap_remove(i);
            let said = match text.lines().find(|l| l.contains("/handoffs/take\"")) {
                Some(command) => {
                    assert!(!text.contains(WORDS), "the words are in the ticket: {text}");
                    self.shell(command)
                }
                None => text,
            };
            let got = said.contains(WORDS);
            if got {
                self.read.push(format!("{agent}: {said}"));
            }
            got
        }

        /// Each line typed into an agent, with that agent.
        fn typed(&self) -> Vec<(String, String)> {
            (self.rig.calls().into_iter())
                .filter(|c| c[0] == "type")
                .map(|c| {
                    let at = c.iter().position(|a| a == "--").unwrap();
                    (c[at + 1].clone(), c[at + 2].clone())
                })
                .collect()
        }

        /// The lead's screen.
        fn screen(&self, state: &str, lines: &[&str]) {
            let screen = serde_json::json!({"agent": "sous", "state": state, "lines": lines});
            fs::write(self.rig.dir.path().join("peek.json"), screen.to_string()).unwrap();
        }

        /// The lead is in a long turn, with the message's ticket behind it.
        fn lead_is_busy(&self) {
            self.says(&["sous", "researcher-1"], &[("t1", "sous", "queued")]);
            self.at_work();
            self.screen("busy", &["Working (esc to interrupt)", "  k/sous | sous"]);
        }

        /// The lead runs the command typed into it. Whether it gave the person's words.
        fn runs_typed(&mut self, i: usize) -> bool {
            let (agent, line) = self.typed().swap_remove(i);
            assert!(!line.contains(WORDS), "the words are typed: {line}");
            assert!(!line.contains('\n') && line.chars().count() <= crate::agents::MAX_LINE);
            let command = &line[line.find("\"$HOME").unwrap()..];
            let said = self.shell(command);
            let got = said.contains(WORDS);
            if got {
                self.read.push(format!("{agent}: {said}"));
            }
            got
        }

        fn shell(&self, command: &str) -> String {
            let out = std::process::Command::new("/bin/sh")
                .args(["-c", command])
                .env("HOME", self.rig.dir.path())
                .output()
                .unwrap();
            String::from_utf8(out.stdout).unwrap()
        }

        /// The agents run every ticket they haven't, and work on what it gave them.
        fn agents_run(&mut self) {
            while self.ran < self.tickets().len() {
                self.ran += 1;
                if self.run(self.ran - 1) {
                    self.at_work();
                }
            }
        }

        /// Every agent is in a turn that names no ticket.
        fn at_work(&self) {
            for file in ["plain.json", "full.json"] {
                let path = self.rig.dir.path().join(file);
                let text = fs::read_to_string(&path).unwrap();
                let text = text.replace("\"idle\"", "\"busy\"");
                fs::write(path, text.replace("\"busy\":false", "\"busy\":true")).unwrap();
            }
        }

        /// An agent writes `text` in reply file `slot`.
        fn writes(&self, slot: &str, text: &str) {
            let dir = self.rig.dir.path().join(".yoke/replies");
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join(format!("{slot}.md")), text).unwrap();
        }

        fn events(&self) -> Vec<Event> {
            self.threads.load(&self.project.id).unwrap()
        }

        fn record(&self) -> Option<Record> {
            self.threads.handoff_records().peek(&self.id).unwrap()
        }

        fn progress(&self) -> Option<Progress> {
            self.record().and_then(|r| r.progress())
        }

        fn delivered(&self) -> Option<Delivered> {
            deliver::handoff_of(&self.events(), &self.id).map(|h| h.state)
        }

        /// The replies in the thread: who from, the words, and whether it ends the message.
        fn replies(&self) -> Vec<(Option<String>, String, bool)> {
            (self.events().into_iter())
                .filter_map(|e| match e {
                    Event::Reply {
                        from,
                        text,
                        is_final,
                        ..
                    } => Some((from, text, is_final)),
                    _ => None,
                })
                .collect()
        }

        /// The handoff is saved before the reply that promises it shows, and that before it goes.
        fn in_order(&self) {
            let handoff = self.record().and_then(|r| r.handoff);
            let shown = !self.replies().is_empty();
            assert!(!shown || handoff.is_some(), "promised, and not saved");
            let sent = (self.tickets().iter()).any(|(_, t)| t.contains("/handoffs/take\""));
            assert!(!sent || shown, "sent before the reply showed");
        }

        /// The agent with it answers, however far Yoke got: a person asks again for one that may
        /// not have gone, as the thread tells them to.
        fn finish(&mut self) {
            for _ in 0..4 {
                self.agents_run();
                self.later(AGAIN_MS);
                if self.tickets().is_empty() && self.delivered() == Some(Delivered::Unconfirmed) {
                    let (b, t) = (&self.rig.bridge, self.project.id.clone());
                    let (threads, id) = (&self.threads, self.id.clone());
                    threads.ask_again(b, &t, &id, WORDS, None).unwrap();
                }
            }
            assert_eq!(self.read.len(), 1, "read once: {:?}", self.read);
            self.writes(&self.id.clone(), "It was the badge.");
            self.later(AGAIN_MS);
            self.later(AGAIN_MS);
            let last = self.replies().pop().unwrap();
            assert_eq!((last.1.as_str(), last.2), ("It was the badge.", true));
        }

        fn no_files_left(&self) {
            for folder in ["waiting/sous", "taken/sous", "withdrawn"] {
                let dir = self.rig.dir.path().join(".yoke/handoffs").join(folder);
                let left = fs::read_dir(&dir).map_or(0, |d| d.count());
                assert_eq!(left, 0, "{folder}");
            }
        }
    }

    #[test]
    fn a_card_s_discussion_post_keeps_its_brief_for_whoever_answers_the_person() {
        let post = format!("re: task-x1 grill this plan. {WORDS}");
        for (to, text, briefed) in [
            ("sous", post.as_str(), true),
            ("eng1", &post, true),
            // It finds things out for the lead, who holds the discussion.
            ("researcher-1", &post, false),
            ("sous", WORDS, false),
        ] {
            let mut w = World::on(LOCAL);
            w.message_saying(text, "sous", true);
            w.word(|r, h| r.line(FL, Line::Handoff(target(to)), h).map(|_| ()));
            w.word(|r, h| r.finish(FL, PROMISE, h));
            w.agents_run();
            assert_eq!(w.read.len(), 1, "{to}: {text}");
            assert!(w.read[0].starts_with(&format!("{to}: ")), "{}", w.read[0]);
            assert_eq!(
                w.read[0].contains("posted in a card's Discussion"),
                briefed,
                "{to}: {}",
                w.read[0]
            );
        }
    }

    #[test]
    fn each_state_shows_as_what_it_is_on_this_mac_and_another() {
        for host in [LOCAL, "box"] {
            let mut w = World::on(host);
            w.message("sous", true);
            w.word(|r, h| r.line(FL, Line::Handoff(target("sous")), h).map(|_| ()));
            // Saved, and nothing said or sent while the reply is written.
            assert_eq!(w.progress(), Some(Progress::Saved), "{host}");
            assert!(w.replies().is_empty() && w.tickets().is_empty(), "{host}");
            w.word(|r, h| r.finish(FL, PROMISE, h));
            assert_eq!(w.progress(), Some(Progress::Sent), "{host}");
            assert_eq!(w.replies(), [(None, PROMISE.to_string(), false)]);
            assert_eq!(w.delivered(), Some(Delivered::Queued));
            assert_eq!(ticket_of(&w.events(), &w.id), Some("t1"));
            w.agents_run();
            w.later(LOOK_MS);
            assert_eq!(w.progress(), Some(Progress::PickedUp), "{host}");
            assert!(w.read[0].contains(PROMISE), "the lead knows what was said");
            assert!(
                w.read[0].contains(&format!("{}.md", w.id)),
                "and how to answer"
            );
            w.writes(&w.id, "It was the badge.");
            w.later(LOOK_MS);
            assert_eq!(w.progress(), Some(Progress::Answered), "{host}");
            assert!(w.record().unwrap().is_settled());
            assert_eq!(w.tickets().len(), 1);
            assert!(!w.run(0), "an old ticket gives no words");
            w.no_files_left();
        }
    }

    #[test]
    fn stopped_at_any_save_there_is_one_handoff_and_one_answer() {
        crash::SAVES.set(0);
        let mut w = World::on(LOCAL);
        w.hand_to("sous");
        w.finish();
        let saves = crash::SAVES.get();
        assert!(saves >= 8, "{saves}");
        assert_eq!(w.tickets().len(), 1);
        for at in 0..saves {
            for written in [false, true] {
                crash::SAVES.set(0);
                crash::AT.set(Some((at, written)));
                let mut w = World::on(LOCAL);
                w.hand_to("sous");
                w.finish();
                assert!(w.crashed, "save {at} was reached");
                // A ticket that may have gone is never followed by another by itself.
                assert_eq!(w.tickets().len(), 1, "stopped at {at}, written: {written}");
                let promises = (w.replies().iter()).filter(|(_, _, end)| !end).count();
                assert!(promises <= 1, "stopped at {at}, written: {written}");
                assert!(w.record().is_none_or(|r| r.is_settled()), "{at} {written}");
                w.no_files_left();
            }
        }
    }

    #[test]
    fn a_ticket_that_may_have_gone_is_said_to_be_unconfirmed_and_not_sent_again() {
        let mut w = World::on(LOCAL);
        w.flag("unsure", true);
        w.hand_to("sous");
        assert_eq!(w.progress(), Some(Progress::Unconfirmed));
        assert_eq!(w.delivered(), Some(Delivered::Unconfirmed));
        let notes = |w: &World| {
            let file = unconfirmed_file(&w.id);
            (w.events().iter())
                .filter(|e| matches!(e, Event::Posted { file: f, .. } if *f == file))
                .count()
        };
        assert_eq!(notes(&w), 1);
        w.flag("unsure", false);
        w.restart();
        for _ in 0..30 {
            w.later(MINUTE);
        }
        assert_eq!(
            w.tickets().len(),
            1,
            "Yoke's timed retries leave it alone too"
        );
        assert_eq!(notes(&w), 1);
        // It had gone: the agent takes it, and that is what shows.
        w.agents_run();
        w.later(MINUTE);
        assert_eq!(w.progress(), Some(Progress::PickedUp));
        assert_eq!(w.delivered(), Some(Delivered::Queued));
    }

    #[test]
    fn editing_holds_the_agent_the_message_was_handed_to_and_gives_it_the_new_words() {
        let mut w = World::on(LOCAL);
        w.hand_to("eng1");
        w.agents_run();
        let dir = w.rig.dir.path().to_path_buf();
        let agent = |name: &str| serde_json::json!({"name": name, "role": name, "state": "busy", "busy": true, "active": (name == "eng1").then_some("t1")});
        let agents = [agent("sous"), agent("eng1")];
        let plain = serde_json::json!({"kitchen_id": "i1", "agents": agents});
        let views = agents.map(|a| serde_json::json!({"agent": a}));
        let tickets = [serde_json::json!({"id": "t1", "cook": "eng1", "status": "delivered"})];
        let full = serde_json::json!({"agents": views, "tickets": tickets});
        fs::write(dir.join("plain.json"), plain.to_string()).unwrap();
        fs::write(dir.join("full.json"), full.to_string()).unwrap();
        w.screen("busy", &["✻ Working… (12s · esc to interrupt)", "  k/eng1"]);
        let (b, thread) = (&w.rig.bridge, &w.project.id);
        assert_eq!(
            w.threads.pause_for_edit(b, thread, &w.id).unwrap(),
            ["eng1"]
        );
        let pressed: Vec<_> = (w.rig.calls().into_iter())
            .filter(|c| c[0] == "press")
            .collect();
        assert_eq!(pressed.len(), 1);
        assert!(pressed[0].contains(&"eng1".to_string()), "{pressed:?}");
        w.screen("busy", &["> "]);
        w.threads
            .edit(b, thread, &w.id, "Why is the footer slow?")
            .unwrap();
        let typed = w.typed();
        assert_eq!(typed.len(), 1);
        assert!(typed[0].0 == "eng1" && typed[0].1.ends_with("Why is the footer slow?"));
        assert_eq!(w.tickets().len(), 1, "no notice to the lead");
    }

    #[test]
    fn a_message_sent_again_after_an_edit_says_the_new_words_and_names_who_had_it() {
        let mut w = World::on(LOCAL);
        w.flag("unsure", true);
        w.hand_to("eng1");
        w.flag("unsure", false);
        let (b, thread) = (&w.rig.bridge, &w.project.id);
        w.threads
            .edit(b, thread, &w.id, "Why is the footer slow?")
            .unwrap();
        let (agent, notice) = w.tickets().pop().unwrap();
        assert!(
            agent == "sous" && notice.contains("It went to eng1 as a ticket"),
            "{notice}"
        );
        w.ask_again().unwrap();
        let (_, text) = w.tickets().pop().unwrap();
        let said = w.shell(
            text.lines()
                .find(|l| l.contains("/handoffs/take\""))
                .unwrap(),
        );
        assert!(
            said.contains("Why is the footer slow?") && !said.contains(WORDS),
            "{said}"
        );
    }

    #[test]
    fn a_message_the_front_line_answered_itself_can_be_edited() {
        let mut w = World::on(LOCAL);
        w.answers_first(Line::Answer, "The badge redraws it.");
        let (b, thread) = (&w.rig.bridge, &w.project.id);
        assert!(w
            .threads
            .pause_for_edit(b, thread, &w.id)
            .unwrap()
            .is_empty());
        w.threads
            .edit(b, thread, &w.id, "Why is the footer slow?")
            .unwrap();
        let (agent, notice) = w.tickets().pop().unwrap();
        assert!(
            agent == "sous" && notice.contains("It is already answered"),
            "{notice}"
        );
    }

    #[test]
    fn asking_again_takes_the_first_copy_back() {
        let mut w = World::on(LOCAL);
        w.flag("unsure", true);
        w.hand_to("sous");
        w.flag("unsure", false);
        let asked = w.ask_again().unwrap();
        assert!(
            matches!(asked, Event::AskedAgain { resent: true, ticket: Some(t), .. } if t == "t2")
        );
        assert!(!w.run(0), "the first ticket's file is gone");
        assert!(w.run(1));
        w.says(&["sous", "eng1"], &[("t2", "sous", "delivered")]);
        w.later(LOOK_MS);
        let asked = w.ask_again().unwrap();
        assert!(
            matches!(asked, Event::AskedAgain { resent: false, .. }),
            "its agent has it"
        );
        assert_eq!(w.tickets().len(), 3);
        assert!(w.tickets()[2].1.contains("Reminder: msg-"));
        w.writes(&w.id, "It was the badge.");
        w.later(MINUTE);
        assert_eq!(w.progress(), Some(Progress::Answered));
        assert!(w.ask_again().is_err());
        assert_eq!(w.tickets().len(), 3);
    }

    #[test]
    fn asking_again_reaches_an_agent_the_person_interrupted() {
        let mut w = World::on(LOCAL);
        w.hand_to("eng1");
        w.agents_run();
        w.later(LOOK_MS);
        w.writes(&format!("{}.1", w.id), "Looking into it.");
        w.says(&["sous", "eng1"], &[("t1", "eng1", "interrupted")]);
        w.later(2 * MINUTE);
        assert_eq!(w.tickets().len(), 1, "it said it is on it");
        let asked = w.ask_again().unwrap();
        // Its agent took it just now by the real clock, so it can still be starting.
        assert!(
            matches!(asked, Event::AskedAgain { resent: false, ticket: Some(t), .. } if t == "t2")
        );
        let (agent, text) = w.tickets().pop().unwrap();
        assert!(agent == "eng1" && text.contains("Reminder: msg-"), "{text}");
        let ticket = w.record().unwrap().handoff.unwrap().ticket;
        assert_eq!(
            ticket.as_deref(),
            Some("t2"),
            "its turn is the one that counts"
        );
    }

    #[test]
    fn asking_again_twice_after_a_move_reaches_the_agent_that_has_it_now() {
        let mut w = World::on(LOCAL);
        w.hand_to("eng1");
        w.agents_run();
        w.later(LOOK_MS);
        w.moves("t1", "m1", "eng1-moved");
        let on_it = |ticket| {
            w.says(
                &["sous", "eng1-moved"],
                &[(ticket, "eng1-moved", "delivered")],
            )
        };
        on_it("m1");
        w.ask_again().unwrap();
        on_it("t2");
        w.ask_again().unwrap();
        on_it("t3");
        let to: Vec<_> = w.tickets().into_iter().map(|(agent, _)| agent).collect();
        assert_eq!(to, ["eng1", "eng1-moved", "eng1-moved"]);
        w.later(2 * MINUTE);
        let a = w.record().unwrap().handoff.unwrap();
        assert_eq!((a.state, a.n), (State::Taken, 1), "its new agent is on it");
        assert_eq!(w.tickets().len(), 3);
    }

    #[test]
    fn one_not_sent_for_a_day_waits_for_the_person_who_can_ask_again_or_cancel() {
        for cancel in [false, true] {
            let mut w = World::on(LOCAL);
            w.flag("down", true);
            w.message("sous", false);
            assert_eq!(w.delivered(), Some(Delivered::Saved));
            w.later(2 * SEND_WITHIN);
            assert_eq!(w.delivered(), Some(Delivered::Refused));
            w.flag("down", false);
            w.later(MINUTE);
            w.later(MINUTE);
            assert!(w.tickets().is_empty());
            let notes = (w.events().iter())
                .filter(|e| matches!(e, Event::Posted { text, .. } if text.contains("for a day")))
                .count();
            assert_eq!(notes, 1);
            if cancel {
                // Two days old by its own date too.
                let file = w.threads.dir.join(format!("{}.jsonl", w.project.id));
                let at = sent_with_id(&w.events(), &w.id).unwrap().at();
                let text = fs::read_to_string(&file).unwrap();
                let old = format!("\"at\":{}", at - 2 * SEND_WITHIN);
                fs::write(&file, text.replace(&format!("\"at\":{at}"), &old)).unwrap();
                w.restart();
                w.threads
                    .cancel(&w.rig.bridge, &w.project.id, &w.id)
                    .unwrap();
                assert!(w.record().unwrap().is_settled());
            } else {
                let asked = w.ask_again().unwrap();
                assert!(matches!(asked, Event::AskedAgain { resent: true, .. }));
                assert_eq!(w.delivered(), Some(Delivered::Queued));
            }
            assert_eq!(w.tickets().len(), usize::from(!cancel));
        }
    }

    #[test]
    fn one_no_agent_had_shows_as_not_sent_after_a_day_though_it_moved_to_the_lead() {
        let mut w = World::on(LOCAL);
        w.hand_to("eng1");
        // Its next attempt is the lead's, and that ticket certainly doesn't go.
        w.says(&["sous"], &[]);
        w.flag("closed", true);
        w.later(MINUTE);
        let r = w.record().unwrap();
        assert_eq!((r.state(), r.handoff.unwrap().n), (Some(State::Saved), 2));
        assert_eq!(w.delivered(), Some(Delivered::Saved));
        w.later(2 * SEND_WITHIN);
        assert!(w.record().unwrap().attention);
        assert_eq!(w.delivered(), Some(Delivered::Refused));
    }

    #[test]
    fn asking_again_for_an_old_one_that_may_then_have_gone_says_it_went() {
        let mut w = World::on(LOCAL);
        w.flag("down", true);
        w.message("sous", false);
        w.later(2 * SEND_WITHIN);
        w.flag("down", false);
        w.flag("unsure", true);
        let asked = w.ask_again().unwrap();
        assert!(matches!(
            asked,
            Event::AskedAgain {
                resent: true,
                ticket: None,
                ..
            }
        ));
        assert_eq!(w.delivered(), Some(Delivered::Unconfirmed));
        assert_eq!(w.tickets().len(), 1);
    }

    /// The line under the message, as the window gets it.
    fn line(w: &World) -> serde_json::Value {
        let polled = w.threads.history_from(&w.project.id, None).unwrap();
        serde_json::to_value(polled.handoffs.first()).unwrap()
    }

    #[test]
    fn the_window_is_told_of_each_step_even_when_the_thread_gets_no_line_for_it() {
        let mut w = World::on(LOCAL);
        let (tell, told) = std::sync::mpsc::channel();
        w.threads
            .on_change(move |t| tell.send(t.to_string()).unwrap());
        w.message("sous", true);
        assert_eq!(line(&w)["stage"], "replying");
        w.word(|r, h| {
            r.line(FL, Line::Handoff(target("researcher-1")), h)
                .map(|_| ())
        });
        assert_eq!(line(&w)["stage"], "replying", "its reply isn't whole yet");
        w.word(|r, h| r.finish(FL, PROMISE, h));
        let sent = line(&w);
        let since = w.record().unwrap().handoff.unwrap().sent_at;
        assert!(since.is_some());
        assert_eq!(
            sent,
            serde_json::json!({"id": w.id, "stage": "sent", "to": "researcher-1", "since": since, "ask": false})
        );
        w.agents_run();
        let lines = w.events().len();
        told.try_iter().for_each(drop);
        w.later(LOOK_MS);
        assert_eq!(w.events().len(), lines, "the thread says nothing new");
        assert_eq!(told.try_iter().next(), Some(w.project.id.clone()));
        let picked = line(&w);
        assert_eq!(
            (&picked["stage"], &picked["to"]),
            (&"picked_up".into(), &"researcher-1".into())
        );
        assert_eq!(
            picked["at"].as_u64(),
            w.record().unwrap().handoff.unwrap().taken_at
        );
        assert!(picked["at"].is_u64());
        w.later(LOOK_MS);
        assert_eq!(told.try_iter().count(), 0, "nothing moved");
        let slot = w.record().unwrap().handoff.unwrap().slot.unwrap();
        w.writes(
            &slot,
            &format!("<!-- yoke:helper-reply {slot} -->\nThe badge redraws."),
        );
        w.later(LOOK_MS);
        let found = line(&w);
        assert_eq!(
            (&found["stage"], &found["lead_ticket"]),
            (&"findings_in".into(), &"t2".into())
        );
        let asked = w.record().unwrap().handoff.unwrap().lead_asked.unwrap();
        assert_eq!(found["since"], asked, "the lead's own wait");
        w.writes(&w.id, "It was the badge.");
        w.later(LOOK_MS);
        assert!(line(&w).is_null(), "answered");
    }

    #[test]
    fn a_ticket_that_may_have_gone_can_be_asked_again_from_the_line() {
        let mut w = World::on(LOCAL);
        w.flag("unsure", true);
        w.hand_to("sous");
        let line = line(&w);
        assert_eq!(
            (&line["stage"], &line["ask"]),
            (&"unconfirmed".into(), &true.into())
        );
    }

    /// What the window is given of a reply as it is written.
    fn pieces(w: &World) -> std::sync::mpsc::Receiver<Option<String>> {
        let (tell, told) = std::sync::mpsc::channel();
        w.threads
            .on_front_text(move |p: FrontText| tell.send(p.text).unwrap());
        told
    }

    fn writes_so_far(w: &World, text: &str) -> bool {
        w.threads
            .front_line_text(&w.rig.bridge, &w.project.id, &w.id, FL, text)
            .unwrap()
    }

    #[test]
    fn a_reply_shows_as_it_is_written_and_only_the_whole_one_is_saved() {
        let w = World::on(LOCAL);
        let told = pieces(&w);
        w.message("sous", true);
        assert!(
            !writes_so_far(&w, "Too early"),
            "nothing before its decision"
        );
        w.word(|r, h| r.line(FL, Line::Handoff(target("sous")), h).map(|_| ()));
        assert!(writes_so_far(&w, "I'm passing"));
        assert!(writes_so_far(&w, PROMISE));
        assert!(w.replies().is_empty(), "the thread has none of it");
        w.word(|r, h| r.finish(FL, PROMISE, h));
        assert_eq!(w.replies(), [(None, PROMISE.to_string(), false)]);
        let shown: Vec<_> = told.try_iter().collect();
        // Nothing is taken back: the thread's own copy takes its place.
        assert_eq!(shown, [Some("I'm passing".into()), Some(PROMISE.into())]);
    }

    #[test]
    fn a_reply_cut_off_is_taken_back() {
        for how in ["ended", "cancelled", "stopped"] {
            let w = World::on(LOCAL);
            let told = pieces(&w);
            w.message("sous", true);
            w.word(|r, h| r.line(FL, Line::Handoff(target("sous")), h).map(|_| ()));
            assert!(writes_so_far(&w, "Half a rep"));
            match how {
                "ended" => w.word(|r, h| r.session_ended(FL, h)),
                "cancelled" => {
                    let (b, t) = (&w.rig.bridge, &w.project.id);
                    w.threads.cancel(b, t, &w.id).unwrap();
                }
                _ => {
                    fs::write(w.rig.bridge.store().dir().join(crate::stop::FILE), "{}").unwrap();
                    assert!(!writes_so_far(&w, "Half a reply"));
                }
            }
            let shown: Vec<_> = told.try_iter().collect();
            assert_eq!(shown, [Some("Half a rep".into()), None], "{how}");
            assert!(!writes_so_far(&w, "Half a reply"), "{how}");
            assert_eq!(told.try_iter().count(), 0, "{how}");
        }
    }

    #[test]
    fn a_reply_that_may_not_show_after_all_is_taken_back() {
        let w = World::on(LOCAL);
        let told = pieces(&w);
        w.message("sous", true);
        w.word(|r, h| r.line(FL, Line::Handoff(target("sous")), h).map(|_| ()));
        assert!(writes_so_far(&w, PROMISE));
        w.word(|r, h| {
            r.finish(FL, PROMISE, h)?;
            // Whoever wrote the message has lost access since.
            r.scope.author = crate::instant::scope::Writer::Guest {
                id: "gone".into(),
                name: "Sam".into(),
            };
            Ok(())
        });
        assert!(w.replies().iter().all(|(_, text, _)| text != PROMISE));
        assert_eq!(told.try_iter().last(), Some(None));
    }

    #[test]
    fn a_piece_that_may_not_show_or_fails_leaves_nothing_wrong_on_screen() {
        let w = World::on(LOCAL);
        let told = pieces(&w);
        w.message("sous", true);
        w.word(|r, h| r.line(FL, Line::Handoff(target("sous")), h).map(|_| ()));
        // Nothing said yet, and a second decision.
        assert!(writes_so_far(&w, " \n"));
        assert!(writes_so_far(&w, "I'm passing\nHANDOFF lead"));
        // A mark is Yoke's to act on, and goes from the finished reply too.
        for so_far in ["<", "<!-", "<!--", "<!-- yoke:urg", "<!-- yoke:urgent -->"] {
            assert!(writes_so_far(&w, so_far));
        }
        assert_eq!(told.try_iter().count(), 0);
        assert!(writes_so_far(&w, "<!-- yoke:urgent -->\nI'm passing"));
        let record = (w.rig.bridge.store().dir()).join(format!("front-line/{}.json", w.id));
        fs::write(record, "{").unwrap();
        let (b, t) = (&w.rig.bridge, &w.project.id);
        assert!((w.threads.front_line_text(b, t, &w.id, FL, "I'm passing it")).is_err());
        let shown: Vec<_> = told.try_iter().collect();
        assert_eq!(shown, [Some("I'm passing".into()), None]);
    }

    /// Every state of the attempt under the line, with what else it depends on.
    #[test]
    fn the_line_claims_only_what_the_record_shows() {
        let mut w = World::on(LOCAL);
        w.hand_to("sous");
        let sent = w.record().unwrap();
        // state, attention, had before, this agent took it, its ticket holds the words
        let says = |state, attention, had, took: bool, words| {
            let mut r = sent.clone();
            (r.attention, r.had) = (attention, had || took);
            let a = r.handoff.as_mut().unwrap();
            (a.state, a.taken_at, a.to.words) = (state, took.then_some(5), words);
            HandoffLine::of(&r).map(|l| (l.stage, l.to.is_some(), l.unseen, l.ask))
        };
        use Stage::*;
        let (n, y) = (false, true);
        for state in [
            State::Saved,
            State::Sending,
            State::Refused,
            State::Withdrawn,
        ] {
            assert_eq!(says(state, n, n, n, n), Some((Saved, y, n, n)), "{state:?}");
            assert_eq!(says(state, n, y, n, n), Some((Saved, y, n, n)), "{state:?}");
            // The thread says that it wasn't sent.
            assert_eq!(says(state, y, n, n, n), None, "{state:?}");
            assert_eq!(says(state, y, n, y, n), Some((Unanswered, y, n, y)));
            // The agent before had it, so this one isn't named.
            assert_eq!(says(state, y, y, n, n), Some((Unanswered, n, n, y)));
        }
        assert_eq!(says(State::Held, n, n, n, n), Some((Held, y, n, n)));
        assert_eq!(says(State::Queued, n, n, n, n), Some((Sent, y, n, n)));
        assert_eq!(says(State::Queued, n, n, n, y), Some((Sent, y, y, n)));
        assert_eq!(says(State::Queued, y, n, n, y), Some((Sent, y, y, y)));
        assert_eq!(
            says(State::Unconfirmed, n, n, n, n),
            Some((Unconfirmed, y, n, y))
        );
        assert_eq!(
            says(State::Unconfirmed, n, n, n, y),
            Some((Unconfirmed, y, y, y))
        );
        let mut unsure = sent.clone();
        unsure.handoff.as_mut().unwrap().state = State::Unconfirmed;
        assert!(HandoffLine::of(&unsure).unwrap().since.is_some());
        assert_eq!(says(State::Taken, n, n, y, n), Some((PickedUp, y, n, n)));
        assert_eq!(says(State::Taken, y, n, y, n), Some((PickedUp, y, n, y)));
        assert_eq!(
            says(State::FindingsIn, n, n, y, n),
            Some((FindingsIn, y, n, n))
        );
        assert_eq!(
            says(State::FindingsIn, y, n, y, n),
            Some((FindingsIn, y, n, y))
        );
        for state in [State::Answered, State::Ended] {
            assert_eq!(says(state, n, y, y, n), None, "{state:?}");
        }
    }

    #[test]
    fn asking_again_gives_a_message_another_day() {
        let mut w = World::on(LOCAL);
        w.hand_to("eng1");
        w.agents_run();
        w.later(LOOK_MS);
        let day_old = || w.record().unwrap().asked_at.unwrap();
        let sent = day_old();
        std::thread::sleep(std::time::Duration::from_millis(5));
        assert!(matches!(
            w.ask_again(),
            Ok(Event::AskedAgain { resent: false, .. })
        ));
        assert!(day_old() > sent, "a reminder counts as asking");
    }

    #[test]
    fn a_researcher_is_reminded_of_its_findings_alone() {
        let mut w = World::on(LOCAL);
        w.hand_to("researcher-1");
        w.agents_run();
        w.later(LOOK_MS);
        let slot = w.record().unwrap().handoff.unwrap().slot.unwrap();
        assert!(matches!(
            w.ask_again(),
            Ok(Event::AskedAgain { resent: false, .. })
        ));
        let (agent, text) = w.tickets().pop().unwrap();
        assert_eq!(agent, "researcher-1");
        assert!(text.contains(&format!("{slot}.md")) && text.contains("to the lead"));
        assert!(!text.contains("do its work once"), "{text}");
    }

    #[test]
    fn asking_again_for_words_in_a_ticket_sends_them_again_only_if_they_may_not_have_come() {
        for state in [State::Queued, State::Unconfirmed] {
            let mut w = World::on(LOCAL);
            w.hand_to("researcher-1");
            w.word(|r, h| {
                let a = r.handoff.as_mut().unwrap();
                (a.to.words, a.state) = (true, state);
                // Nothing said that an unconfirmed one went.
                a.sent_at = a.sent_at.filter(|_| state == State::Queued);
                h.save(r)
            });
            let (before, asked) = (w.tickets().len(), now_ms());
            let Event::AskedAgain { resent, .. } = w.ask_again().unwrap() else {
                panic!("{state:?}");
            };
            // One that may never have come goes whole.
            assert_eq!(resent, state == State::Unconfirmed);
            let sent = w.tickets().split_off(before);
            assert_eq!(sent.len(), 1, "{state:?}: {sent:?}");
            assert_eq!(sent[0].0, "researcher-1");
            assert!(sent[0].1.contains(&w.id), "{state:?}: {}", sent[0].1);
            assert_eq!(sent[0].1.contains(WORDS), resent, "{}", sent[0].1);
            assert_eq!(sent[0].1.contains("do its work once"), resent);
            // A copy went for certain, so the next press only reminds.
            assert_eq!(line(&w)["stage"], "sent");
            let since = line(&w)["since"].as_u64().unwrap();
            assert!(!resent || since >= asked, "that copy's wait begins now");
            let again = w.ask_again().unwrap();
            assert!(matches!(again, Event::AskedAgain { resent: false, .. }));
            assert!(!w.tickets().last().unwrap().1.contains(WORDS));
        }
    }

    /// The lead took the message and gave it to a researcher itself.
    fn given_on_by_the_lead() -> World {
        let mut w = World::on(LOCAL);
        w.hand_to("sous");
        w.agents_run();
        w.later(LOOK_MS);
        let desk = w.rig.bridge.store().dir().join("front-desk");
        fs::create_dir_all(&desk).unwrap();
        let given = serde_json::json!({"file": "x.md", "helper": "researcher-1", "label": "researcher-1", "outcome": {"queued": {"ticket": "t9"}}, "lead": true, "at": 7});
        fs::write(
            desk.join(format!("{}.handoff.json", w.id)),
            given.to_string(),
        )
        .unwrap();
        w
    }

    #[test]
    fn the_line_names_the_agent_the_lead_gave_it_on_to_only_once_that_went() {
        let w = given_on_by_the_lead();
        let (l, path) = (line(&w), {
            let desk = w.rig.bridge.store().dir().join("front-desk");
            desk.join(format!("{}.handoff.json", w.id))
        });
        assert_eq!(
            (&l["to"], &l["given"]),
            (
                &"sous".into(),
                &serde_json::json!({"to": "researcher-1", "since": 7})
            )
        );
        let refused = fs::read_to_string(&path).unwrap();
        let refused = refused.replace(r#"{"queued":{"ticket":"t9"}}"#, r#""refused""#);
        fs::write(&path, &refused).unwrap();
        assert!(refused.contains("refused"));
        assert!(line(&w)["given"].is_null() && line(&w)["to"] == "sous");
    }

    /// A usage limit moved ticket `from` to `cook`, as `to`.
    fn moves(w: &World, from: &str, to: &str, cook: &str, at: u64) {
        let route = crate::limit_move::TicketRoute {
            ticket: to.into(),
            cook: cook.into(),
            at,
        };
        crate::limit_move::record_ticket_move(w.rig.bridge.store(), &w.project.id, from, route)
            .unwrap();
    }

    #[test]
    fn the_line_follows_a_message_a_usage_limit_moved() {
        let mut w = World::on(LOCAL);
        w.hand_to("eng1");
        let shows = |w: &World| {
            let l = line(w);
            serde_json::json!([l["stage"], l["to"], l["at"], l["since"]])
        };
        let handoff = |w: &World| w.record().unwrap().handoff.unwrap();
        let soon = now_ms() + 60 * MINUTE;
        moves(&w, "t1", "t7", "eng2", soon);
        assert_eq!(shows(&w), serde_json::json!(["sent", "eng2", null, soon]));

        let mut w = World::on(LOCAL);
        w.hand_to("eng1");
        w.agents_run();
        w.later(LOOK_MS);
        let taken = handoff(&w).taken_at.unwrap();
        assert_eq!(
            shows(&w),
            serde_json::json!(["picked_up", "eng1", taken, taken])
        );
        // Its own ticket came back to it: it did pick the message up then.
        moves(&w, "t1", "t6", "eng1", soon);
        assert_eq!(
            shows(&w),
            serde_json::json!(["picked_up", "eng1", taken, soon])
        );
        // Moved twice, it is with the last one, whose own pickup Yoke hasn't seen.
        moves(&w, "t6", "t7", "eng2", soon + 1);
        moves(&w, "t7", "t8", "eng3", soon + 2);
        assert_eq!(
            shows(&w),
            serde_json::json!(["picked_up", "eng3", null, (soon + 2)])
        );
    }

    #[test]
    fn the_line_still_names_the_agent_it_moved_to_once_that_one_is_asked_again() {
        let mut w = World::on(LOCAL);
        w.hand_to("eng1");
        w.agents_run();
        w.later(LOOK_MS);
        moves(&w, "t1", "t7", "eng2", now_ms());
        w.says(&["sous", "eng2"], &[("t7", "eng2", "delivered")]);
        w.ask_again().unwrap();
        // The reminder's own ticket says nothing of the move.
        assert_eq!(w.record().unwrap().handoff.unwrap().ticket.unwrap(), "t2");
        let l = line(&w);
        assert_eq!(
            (&l["stage"], &l["to"], &l["at"]),
            (
                &"picked_up".into(),
                &"eng2".into(),
                &serde_json::Value::Null
            )
        );
    }

    fn handoff_of(w: &World) -> Handoff {
        w.record().unwrap().handoff.unwrap()
    }

    #[test]
    fn a_pickup_before_a_usage_limit_moved_the_ticket_is_not_the_new_agents() {
        for host in [LOCAL, "box"] {
            let mut w = World::on(host);
            w.hand_to("eng1");
            w.agents_run();
            let taken = now_ms();
            // Yoke first looks after the move.
            std::thread::sleep(std::time::Duration::from_millis(20));
            let moved = now_ms();
            moves(&w, "t1", "t7", "eng2", moved);
            w.says(&["sous", "eng1", "eng2"], &[("t7", "eng2", "queued")]);
            w.word(|r, h| r.tick(h));
            let a = handoff_of(&w);
            assert!(a.taken_at.unwrap() <= taken, "{host}");
            assert!(a.taken_at >= a.sent_at, "{host}: not before it was sent");
            let l = line(&w);
            assert_eq!(
                serde_json::json!([l["stage"], l["to"], l["at"], l["since"]]),
                serde_json::json!(["picked_up", "eng2", null, moved]),
                "{host}"
            );
        }
    }

    #[test]
    fn a_pickup_is_counted_back_from_when_yoke_began_to_look() {
        let mut w = World::on(LOCAL);
        w.hand_to("eng1");
        w.agents_run();
        std::thread::sleep(std::time::Duration::from_millis(30));
        let locked = w.threads.handoff_records().lock(&w.id).unwrap();
        let (b, thread) = (&w.rig.bridge, &w.project.id);
        let mut reach = Reach::new(&w.threads, b, &w.project, thread, &w.id, &locked, now_ms());
        assert!(reach.taken_ago("eng1", &w.id, 1).unwrap() >= 20);
        // The looks before this one took a minute.
        reach.began -= std::time::Duration::from_secs(60);
        assert_eq!(reach.taken_ago("eng1", &w.id, 1), Some(0));
    }

    #[test]
    fn the_front_line_writes_as_the_lead_on_a_message_to_another_agent() {
        let lead = Some("Concierge");
        for (to, named, from) in [
            ("eng1", true, lead),
            ("eng1", false, None),
            ("sous", true, None),
        ] {
            let w = World::on(LOCAL);
            w.message_named(WORDS, to, true, named);
            w.word(|r, h| r.line(FL, Line::Handoff(target("eng1")), h).map(|_| ()));
            w.word(|r, h| r.finish(FL, PROMISE, h));
            let said = w.events().into_iter().find_map(|e| match e {
                Event::Reply { file, from, .. } if file == reply_file(&w.id) => Some(from),
                _ => None,
            });
            assert_eq!(said, Some(from.map(String::from)), "{to}");
        }
    }

    #[test]
    fn a_pickup_after_a_usage_limit_moved_the_ticket_is_when_the_wait_began() {
        // Its own agent again, or another that takes it before Yoke withdraws it.
        for cook in ["eng1", "eng2"] {
            let mut w = World::on(LOCAL);
            w.hand_to("eng1");
            let sent = w.record().unwrap().handoff.unwrap().sent_at.unwrap();
            w.says(&["sous", "eng1", "eng2"], &[("t7", cook, "delivered")]);
            moves(&w, "t1", "t7", cook, sent + 1);
            w.agents_run();
            w.later(15 * MINUTE);
            let taken = w.record().unwrap().handoff.unwrap().taken_at.unwrap();
            assert!(taken > sent + 14 * MINUTE);
            let l = line(&w);
            assert_eq!(
                serde_json::json!([l["stage"], l["to"], l["at"], l["since"]]),
                serde_json::json!(["picked_up", cook, taken, taken])
            );
        }
    }

    #[test]
    fn the_line_follows_what_the_lead_gave_on_and_its_own_answer_through_a_usage_limit() {
        let w = given_on_by_the_lead();
        moves(&w, "t9", "t10", "researcher-2", 50);
        let l = line(&w);
        assert_eq!(l["to"], "sous");
        assert_eq!(
            l["given"],
            serde_json::json!({"to": "researcher-2", "since": 50, "moved": true})
        );

        let mut w = World::on(LOCAL);
        w.hand_to("researcher-1");
        w.agents_run();
        w.later(LOOK_MS);
        let slot = w.record().unwrap().handoff.unwrap().slot.unwrap();
        w.writes(
            &slot,
            &format!("<!-- yoke:helper-reply {slot} -->\nThe badge redraws."),
        );
        w.later(LOOK_MS);
        assert_eq!(line(&w)["lead_ticket"], "t2");
        moves(&w, "t2", "t3", "sous", 60);
        let l = line(&w);
        assert_eq!((&l["lead_ticket"], &l["since"]), (&"t3".into(), &60.into()));
    }

    #[test]
    fn a_wait_counts_from_when_the_message_went_not_from_when_it_was_written() {
        let mut w = World::on(LOCAL);
        let stop = w.rig.bridge.store().dir().join(crate::stop::FILE);
        fs::write(&stop, "{}").unwrap();
        w.message("eng1", false);
        w.later(60 * MINUTE);
        let l = line(&w);
        assert_eq!(
            (&l["stage"], &l["since"]),
            (&"saved".into(), &serde_json::Value::Null)
        );
        fs::remove_file(&stop).unwrap();
        w.later(MINUTE);
        let l = line(&w);
        assert_eq!(l["stage"], "sent");
        let written = w.record().unwrap().handoff.unwrap().at.unwrap();
        assert!(l["since"].as_u64().unwrap() > written + 59 * MINUTE, "{l}");
    }

    #[test]
    fn a_second_decision_is_not_shown_half_written() {
        let w = World::on(LOCAL);
        let told = pieces(&w);
        w.message("sous", true);
        w.word(|r, h| r.line(FL, Line::Handoff(target("sous")), h).map(|_| ()));
        for second in ["HANDOFF lead", "HANDOFF agent: birch", " ANSWER"] {
            let all = format!("I'm passing\n{second}");
            for n in 1..=all.len() {
                assert!(writes_so_far(&w, &all[..n]));
            }
            let shown: Vec<_> = told.try_iter().flatten().collect();
            assert_eq!(shown.last().unwrap().trim_end(), "I'm passing", "{second}");
            let half = |s: &String| s.contains("HAND") || s.contains("\nA") || s.contains(" A");
            assert!(!shown.iter().any(half), "{shown:?}");
        }
        // Words that only begin like one show as soon as they differ.
        assert!(writes_so_far(&w, "I'm passing\nHANDOFFS"));
        assert_eq!(
            told.try_iter().last(),
            Some(Some("I'm passing\nHANDOFFS".into()))
        );
    }

    #[test]
    fn a_held_message_says_what_the_host_can_do() {
        use crate::instant::record::{DecisionState, Waiting};
        use crate::instant::scope::{Hold, Writer};
        let mut w = World::on(LOCAL);
        w.hand_to("eng1");
        let mut r = w.record().unwrap();
        r.scope.author = Writer::Guest {
            id: "m7".into(),
            name: "Sam".into(),
        };
        let says = |why, decided| {
            let mut r = r.clone();
            r.waiting = Some(Waiting {
                target: "eng1".into(),
                why,
                line: "The record's own line.".into(),
            });
            match decided {
                true => r.handoff.as_mut().unwrap().state = State::Held,
                false => r.decision.state = DecisionState::Held,
            }
            let l = HandoffLine::of(&r).unwrap();
            assert_eq!(l.stage, Stage::Held);
            l.words.unwrap()
        };
        for decided in [false, true] {
            assert_eq!(
                says(Hold::Admit, decided),
                "This waits until you let Sam in."
            );
            assert_eq!(says(Hold::Approve, decided), "This waits for your Approve.");
            for own in [Hold::Cap, Hold::Unchecked] {
                assert_eq!(says(own, decided), "The record's own line.");
            }
        }
    }

    impl World {
        fn cancel(&self) -> Result<()> {
            (self.threads)
                .cancel(&self.rig.bridge, &self.project.id, &self.id)
                .map(drop)
        }

        fn cancelled(&self) -> bool {
            (self.events().iter()).any(|e| matches!(e, Event::Cancelled { .. }))
        }

        /// Who was told that the message is cancelled.
        fn told(&self) -> Vec<String> {
            (self.tickets().into_iter())
                .filter(|(_, text)| text.contains("cancelled"))
                .map(|(agent, _)| agent)
                .collect()
        }
    }

    /// Attempt 1's ticket moves to `to`, which is all that is left of its agent.
    fn moved(w: &World, to: &str, status: &str) {
        let route = crate::limit_move::TicketRoute {
            ticket: "m1".into(),
            cook: to.into(),
            at: now_ms(),
        };
        let store = w.rig.bridge.store();
        crate::limit_move::record_ticket_move(store, &w.project.id, "t1", route).unwrap();
        w.says(&["sous", to], &[("m1", to, status)]);
    }

    #[test]
    fn one_moved_off_a_usage_limit_is_followed_up_with_the_agent_that_has_it_now() {
        let mut w = World::on(LOCAL);
        w.hand_to("eng1");
        w.agents_run();
        w.later(LOOK_MS);
        moved(&w, "eng1-moved", "delivered");
        w.later(MINUTE);
        assert_eq!(w.status_line().unwrap(), "eng1-moved has this.");
        w.later(15 * MINUTE);
        let to: Vec<_> = w.typed_to().into_iter().map(|(agent, _)| agent).collect();
        assert_eq!(to, ["eng1-moved"]);
        // Its Mac stops answering, so there is no roster to go by.
        let now = now_ms() + w.ahead;
        w.threads
            .out_of_reach(&w.rig.bridge, &w.project.id, &w.id, now)
            .unwrap();
        let line = w.status_line().unwrap();
        assert!(line.contains("the Mac eng1-moved runs on"), "{line}");
    }

    #[test]
    fn one_moved_before_it_was_picked_up_names_the_agent_it_waits_for() {
        let mut w = World::on(LOCAL);
        let words = Target {
            words: true,
            ..target("eng1")
        };
        w.answers_first(Line::Handoff(words), PROMISE);
        moved(&w, "eng1-moved", "queued");
        w.later(5 * MINUTE);
        let line = w.status_line().unwrap();
        let waits = "Yoke can't tell whether eng1-moved has started on this. ";
        assert!(line.starts_with(waits), "{line}");
        assert!(line[waits.len()..].contains("eng1-moved"), "{line}");
    }

    #[test]
    fn findings_from_a_researcher_it_was_moved_to_carry_its_name() {
        let mut w = World::on(LOCAL);
        w.hand_to("researcher-1");
        w.agents_run();
        w.later(LOOK_MS);
        let slot = w.record().unwrap().handoff.unwrap().slot.unwrap();
        moved(&w, "researcher-2", "delivered");
        w.writes(
            &slot,
            &format!("<!-- yoke:helper-reply {slot} -->\nThe badge redraws."),
        );
        w.later(LOOK_MS);
        let from = w.replies().pop().unwrap().0;
        assert_eq!(from.as_deref(), Some("researcher-2"));
        let ask = w.tickets().pop().unwrap().1;
        assert!(
            ask.contains("researcher-2") && !ask.contains("researcher-1"),
            "{ask}"
        );
    }

    #[test]
    fn an_update_on_one_the_lead_passed_on_is_asked_of_who_has_it() {
        let mut w = given_on_by_the_lead();
        let file = (w.rig.bridge.store().dir())
            .join("front-desk")
            .join(format!("{}.handoff.json", w.id));
        let mut given: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        given["completion"] = serde_json::json!({"reply_id": "HELPERSLOT", "requester": {"name": "Sam", "role": "host"}, "receipt_seq": null});
        fs::write(&file, given.to_string()).unwrap();
        w.later(LOOK_MS);
        assert_eq!(w.status_line().unwrap(), "P passed this to researcher-1.");
        w.later(15 * MINUTE);
        let typed = w.typed_to();
        assert_eq!(typed.len(), 1);
        assert_eq!(typed[0].0, "researcher-1");
        assert!(
            typed[0].1.contains("replies/HELPERSLOT.N.md"),
            "{}",
            typed[0].1
        );
        // What it writes shows under the message, and in the line.
        w.writes("HELPERSLOT.1", "Reading the sidebar code.");
        w.later(MINUTE);
        let note = w.replies().pop().unwrap();
        let from = Some("researcher-1".to_string());
        assert_eq!(note, (from, "Reading the sidebar code.".into(), false));
        let line = w.status_line().unwrap();
        assert!(line.starts_with("P passed this to researcher-1."), "{line}");
        assert!(line.contains("Reading the sidebar code."), "{line}");
        // With its findings shown, the lead has it again.
        let shown = Event::Reply {
            id: w.id.clone(),
            at: now_ms(),
            file: "HELPERSLOT.md".into(),
            seq: None,
            is_final: false,
            text: "The badge redraws.".into(),
            from: Some("researcher-1".into()),
        };
        w.threads.append(&w.project.id, &[shown]).unwrap();
        w.later(MINUTE);
        assert_eq!(w.status_line().unwrap(), "P has this.");
        assert_eq!(w.typed_to().len(), 1);
        w.later(6 * MINUTE);
        assert_eq!(w.status_line().unwrap(), "P has this.", "it wrote no note");
    }

    #[test]
    fn one_the_lead_passed_on_is_followed_through_a_usage_limit_move() {
        let mut w = given_on_by_the_lead();
        w.later(LOOK_MS);
        let route = crate::limit_move::TicketRoute {
            ticket: "m9".into(),
            cook: "researcher-2".into(),
            at: now_ms(),
        };
        let store = w.rig.bridge.store();
        crate::limit_move::record_ticket_move(store, &w.project.id, "t9", route).unwrap();
        w.later(MINUTE);
        assert_eq!(w.status_line().unwrap(), "P passed this to researcher-2.");
        w.later(15 * MINUTE);
        let to: Vec<_> = w.typed_to().into_iter().map(|(agent, _)| agent).collect();
        assert_eq!(to, ["researcher-2"]);
    }

    #[test]
    fn a_cancel_reaches_the_researcher_the_lead_gave_it_to() {
        let w = given_on_by_the_lead();
        w.cancel().unwrap();
        assert_eq!(w.told(), ["sous", "researcher-1"]);
        assert_eq!(w.progress(), Some(Progress::Ended));
    }

    #[test]
    fn a_cancel_reaches_whoever_has_the_researcher_s_work_now() {
        // `late`: the work moves again before the notice could go.
        for late in [false, true] {
            let mut w = given_on_by_the_lead();
            let store = w.rig.bridge.store();
            let moves = |from: &str, to: &str, cook: &str| {
                let route = crate::limit_move::TicketRoute {
                    ticket: to.into(),
                    cook: cook.into(),
                    at: now_ms(),
                };
                crate::limit_move::record_ticket_move(store, &w.project.id, from, route).unwrap();
            };
            moves("t9", "t10", "researcher-2");
            // The one it moved off has left.
            w.says(&["sous", "researcher-2", "researcher-3"], &[]);
            if late {
                w.flag("down", true);
            }
            w.cancel().unwrap();
            if late {
                assert!(w.told().is_empty());
                moves("t10", "t11", "researcher-3");
                w.flag("down", false);
                w.later(AGAIN_MS);
            }
            let now = if late { "researcher-3" } else { "researcher-2" };
            assert_eq!(w.told(), ["sous", now]);
            assert!(w.record().unwrap().is_settled());
        }
    }

    #[test]
    fn a_cancel_is_saved_before_the_lead_s_researcher_hears_of_it() {
        // It may have been told: it isn't told again, and the message is cancelled all the same.
        let mut w = given_on_by_the_lead();
        w.flag("unsure", true);
        w.cancel().unwrap();
        assert!(w.cancelled());
        w.flag("unsure", false);
        w.later(AGAIN_MS);
        assert_eq!(w.told(), ["sous", "researcher-1"]);
        // It certainly wasn't: it is still owed that, once.
        let mut w = given_on_by_the_lead();
        w.flag("down", true);
        w.cancel().unwrap();
        assert!(w.cancelled() && w.told().is_empty());
        w.restart();
        w.flag("down", false);
        w.later(AGAIN_MS);
        w.later(AGAIN_MS);
        assert_eq!(w.told(), ["sous", "researcher-1"]);
        assert!(w.record().unwrap().is_settled());
    }

    #[test]
    fn a_cancel_has_no_one_to_tell_once_the_agent_with_the_work_has_left() {
        // Each ticket is refused, so an agent that is still to be told stays owed that.
        for (listed, moved, settles) in [
            (&["sous"][..], "", [true, true]),
            (&["sous", "eng1"], "", [false, false]),
            (&[], "", [false, false]),
            (&["sous", "eng2"], "yes", [false, false]),
            (&["sous", "eng1"], "yes", [true, true]),
            // It leaves before its move is recorded, which a quit then can prevent.
            (&["sous", "eng2"], "not yet", [false, true]),
        ] {
            let mut w = World::on(LOCAL);
            w.hand_to("eng1");
            w.agents_run();
            w.later(LOOK_MS);
            w.says(listed, &[]);
            w.flag("closed", true);
            if moved == "yes" {
                w.moves("t1", "m1", "eng2");
            } else if moved == "not yet" {
                let line = serde_json::json!({"at": now_ms() / 1000, "how": "handoff_pending", "project": w.project.id, "cook": "eng1"});
                let log = w.rig.bridge.store().dir().join("limit-moves.jsonl");
                fs::write(log, line.to_string()).unwrap();
            }
            w.cancel().unwrap();
            let is_settled = |w: &World| w.record().unwrap().is_settled();
            assert_eq!(is_settled(&w), settles[0], "{listed:?} {moved}");
            assert_eq!(w.told().is_empty(), settles[0], "{listed:?} {moved}");
            w.restart();
            w.later(6 * MINUTE);
            assert_eq!(is_settled(&w), settles[1], "{listed:?} {moved}, later");
        }
    }

    #[test]
    fn a_cancel_tells_the_lead_though_the_researcher_with_findings_has_left() {
        let mut w = World::on(LOCAL);
        w.hand_to("researcher-1");
        let slot = w.record().unwrap().handoff.unwrap().slot.unwrap();
        w.agents_run();
        w.later(LOOK_MS);
        w.moves("t1", "m1", "researcher-2");
        w.writes(&slot, "The badge redraws.");
        w.later(LOOK_MS);
        // The lead never leaves, even while the swarm doesn't list it.
        w.says(&["eng1"], &[]);
        w.cancel().unwrap();
        assert_eq!(w.told(), ["sous"]);
    }

    #[test]
    fn stopped_at_any_save_of_a_cancel_no_one_is_told_twice() {
        for at in 0.. {
            let mut reached = false;
            for written in [false, true] {
                let mut w = given_on_by_the_lead();
                crash::SAVES.set(0);
                crash::AT.set(Some((at, written)));
                w.go(|w| w.cancel().unwrap());
                crash::AT.set(None);
                reached |= w.crashed;
                assert!(w.cancelled());
                w.later(AGAIN_MS);
                w.later(AGAIN_MS);
                assert!(w.record().unwrap().is_settled(), "{at} {written}");
                let told = w.told();
                for agent in ["sous", "researcher-1"] {
                    let times = told.iter().filter(|a| *a == agent).count();
                    assert!(times <= 1, "{at} {written}: {told:?}");
                }
                // Only a stop just after a note was saved as going may lose it.
                assert!(!told.is_empty(), "{at} {written}: {told:?}");
            }
            if !reached {
                assert!(at > 2, "a cancel saves what it owes");
                break;
            }
        }
    }

    #[test]
    fn a_reply_read_before_a_cancel_isn_t_shown_after_it() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::{Duration, Instant};
        let mut w = World::on("box");
        w.hand_to("sous");
        w.agents_run();
        w.later(LOOK_MS);
        w.writes(&w.id, "Too late.");
        // The first command that reaches the other Mac after `hold` is there has its answer kept
        // back until `go` is.
        let dir = w.rig.dir.path();
        fs::rename(dir.join("ssh"), dir.join("ssh-now")).unwrap();
        let ssh = "#!/bin/sh\nd=$(dirname \"$0\")\nout=$(\"$d/ssh-now\" \"$@\"; echo \"$?\")\nif mv \"$d/hold\" \"$d/held\" 2>/dev/null; then while [ ! -e \"$d/go\" ]; do sleep 0.05; done; fi\nrc=$(printf '%s\\n' \"$out\" | tail -n 1)\nprintf '%s\\n' \"$out\" | sed '$d'\nexit \"$rc\"\n";
        fs::write(dir.join("ssh"), ssh).unwrap();
        fs::set_permissions(dir.join("ssh"), fs::Permissions::from_mode(0o755)).unwrap();
        w.rig.start_scripts();
        w.flag("hold", true);
        std::thread::scope(|s| {
            let polling = s.spawn(|| {
                let (b, t) = (&w.rig.bridge, &w.project.id);
                w.threads.poll_message(b, t, &w.id, t)
            });
            let since = Instant::now();
            while !dir.join("held").exists() {
                assert!(!polling.is_finished() && since.elapsed() < Duration::from_secs(60));
                std::thread::sleep(Duration::from_millis(20));
            }
            let cancelled = w.cancel();
            w.flag("go", true);
            cancelled.unwrap();
            polling.join().unwrap().unwrap();
        });
        assert!(w.cancelled());
        assert_eq!(w.replies().len(), 1, "{:?}", w.replies());
    }

    #[test]
    fn a_front_line_answer_saved_before_a_cancel_is_neither_shown_nor_told_to_the_lead() {
        for cancelled in [false, true] {
            let w = World::on(LOCAL);
            w.message("sous", true);
            w.word(|r, h| r.line(FL, Line::Answer, h).map(|_| ()));
            w.word(|r, h| {
                if cancelled {
                    let cancel = Event::Cancelled {
                        id: w.id.clone(),
                        at: now_ms(),
                        deleted: false,
                    };
                    w.threads.note(&w.project.id, &[cancel])?;
                }
                r.finish(FL, "It was the badge.", h)?;
                h.show(&w.id, "It was the badge.")
            });
            let dir = w.rig.bridge.store().dir();
            let told = notes::brief(dir, &w.project.id).unwrap();
            assert_eq!(w.replies().is_empty(), cancelled, "{:?}", w.replies());
            assert_eq!(told.is_none(), cancelled);
        }
    }

    #[test]
    fn a_front_line_reply_can_t_mark_itself_urgent_or_quiet() {
        for mark in ["<!-- yoke:urgent -->", "<!-- yoke:quiet -->"] {
            let mut w = World::on(LOCAL);
            w.answers_first(Line::Answer, &format!("{mark}\nThree agents are busy."));
            assert_eq!(w.replies(), [(None, "Three agents are busy.".into(), true)]);
            // Nothing to show without the mark, so the lead gets the message.
            for said in [mark.to_string(), format!("{mark} HANDOFF lead\nOn it.")] {
                let mut w = World::on(LOCAL);
                w.answers_first(Line::Answer, &said);
                assert!(!w.replies()[0].1.contains(mark), "{:?}", w.replies());
                assert_eq!(w.record().unwrap().handoff.unwrap().to.name, LEAD);
            }
        }
    }

    #[test]
    fn a_front_line_reply_can_t_settle_an_agent_s_question() {
        let w = World::on(LOCAL);
        w.message("sous", true);
        w.word(|r, h| r.line(FL, Line::Answer, h).map(|_| ()));
        // The lead asks while the reply is being written.
        let asks = serde_json::json!({"type": "posted", "id": "q1", "at": 1, "file": "q1.md",
            "by_concierge": true, "text": "<!-- yoke:needs-answer -->\nMerge it now?"});
        let asks = serde_json::from_value(asks).unwrap();
        w.threads.note(&w.project.id, &[asks]).unwrap();
        let said = "Three agents are busy.\n<!-- yoke:resolved msg-q1 -->";
        w.word(|r, h| r.finish(FL, said, h));
        let open = crate::hands::open_questions(&w.events());
        assert_eq!(open.len(), 1, "{:?}", w.replies());
        assert_eq!(open[0].id, "q1");
        assert_eq!(w.record().unwrap().handoff.unwrap().to.name, LEAD);
    }

    #[test]
    fn a_front_line_reply_that_is_only_a_mark_goes_to_the_lead() {
        for mark in [
            "<!-- yoke:needs-answer -->",
            "<!-- yoke:room-conversation -->",
            "<!-- yoke:resolved msg-q1 -->",
            "<!--yoke:needs-answer-->",
            "<!--  yoke:room-conversation -->",
        ] {
            let mut w = World::on(LOCAL);
            w.answers_first(Line::Answer, mark);
            let handoff = w.record().unwrap().handoff;
            assert_eq!(handoff.map(|a| a.to.name).as_deref(), Some(LEAD), "{mark}");
            let replies = w.replies();
            assert!(
                !replies[0].1.contains("<!--") && !replies[0].2,
                "{replies:?}"
            );
        }
    }

    #[test]
    fn answers_are_told_once_to_a_lead_that_took_and_answered_between_two_looks() {
        let mut w = World::on(LOCAL);
        w.answers_first(Line::Answer, "Three agents are busy.");
        w.id = crate::store::new_id();
        w.hand_to("sous");
        w.agents_run();
        assert!(w.read[0].contains("Three agents are busy."));
        w.writes(&w.id, "It was the badge.");
        w.later(LOOK_MS);
        assert_eq!(w.progress(), Some(Progress::Answered));
        let left = notes::brief(w.rig.bridge.store().dir(), &w.project.id).unwrap();
        assert_eq!(left, None);
    }

    #[test]
    fn turns_that_keep_ending_with_nothing_leave_it_to_the_person() {
        let mut w = World::on(LOCAL);
        w.hand_to("eng1");
        for n in 1..=MAX_ATTEMPTS {
            w.agents_run();
            w.later(LOOK_LATER_MS);
            let ticket = format!("t{n}");
            w.says(&["sous", "eng1"], &[(ticket.as_str(), "eng1", "completed")]);
            w.later(2 * MINUTE);
            w.later(MINUTE);
        }
        assert_eq!(w.tickets().len(), MAX_ATTEMPTS as usize);
        assert!(w.record().unwrap().attention);
        // Not "sending": nothing more goes until the person asks.
        assert_eq!(w.delivered(), Some(Delivered::Queued));
        assert!(matches!(
            w.ask_again(),
            Ok(Event::AskedAgain { resent: true, .. })
        ));
        assert_eq!(w.tickets().len(), MAX_ATTEMPTS as usize + 1);
    }

    #[test]
    fn a_researcher_s_findings_show_and_the_lead_s_answer_ends_it() {
        let mut w = World::on(LOCAL);
        w.hand_to("researcher-1");
        let slot = w.record().unwrap().handoff.unwrap().slot.unwrap();
        w.agents_run();
        assert!(w.read[0].contains(&slot));
        w.later(LOOK_MS);
        w.writes(
            &slot,
            &format!("<!-- yoke:helper-reply {slot} -->\nThe badge redraws."),
        );
        w.later(LOOK_MS);
        assert_eq!(w.progress(), Some(Progress::FindingsIn));
        let found = w.replies().pop().unwrap();
        assert_eq!(
            found,
            (
                Some("researcher-1".into()),
                "The badge redraws.".into(),
                false
            )
        );
        let (agent, ask) = w.tickets().pop().unwrap();
        assert_eq!(agent, "sous");
        assert!(ask.contains(&format!("{slot}.md")), "{ask}");
        assert!(
            ask.contains(WORDS) && ask.contains(PROMISE),
            "the lead reads the message here first: {ask}"
        );
        w.restart();
        w.later(LOOK_MS);
        assert_eq!(w.tickets().len(), 2, "the lead is asked once");
        w.writes(&w.id, "Fixed: it was the badge.");
        w.later(LOOK_MS);
        assert_eq!(w.progress(), Some(Progress::Answered));
    }

    impl World {
        fn status_line(&self) -> Option<String> {
            self.record()?.follow?.line
        }

        /// Researcher-1 is in a long turn, with the message's ticket behind it.
        fn researcher_1_is_busy(&self) {
            self.says(&["sous", "researcher-1", "researcher-2"], &[]);
            let path = self.rig.dir.path().join("plain.json");
            let mut v: serde_json::Value =
                serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
            for (key, value) in [
                ("state", serde_json::json!("busy")),
                ("active", serde_json::json!("t0")),
                ("queued", serde_json::json!(3)),
            ] {
                v["agents"][1][key] = value;
            }
            fs::write(path, v.to_string()).unwrap();
        }

        /// Each line typed into an agent, with that agent.
        fn typed_to(&self) -> Vec<(String, String)> {
            (self.rig.calls().into_iter())
                .filter(|c| c[0] == "type")
                .map(|c| {
                    let at = c.iter().position(|a| a == "--").unwrap();
                    (c[at + 1].clone(), c[at + 2].clone())
                })
                .collect()
        }
    }

    #[test]
    fn a_busy_researcher_s_question_goes_to_a_free_one_after_a_minute_on_this_mac_and_another() {
        for host in [LOCAL, "box"] {
            let mut w = World::on(host);
            w.hand_to("researcher-1");
            w.researcher_1_is_busy();
            w.later(MINUTE - 30_000);
            assert_eq!(w.tickets().len(), 1, "{host}: a minute isn't up");
            w.later(31_000);
            let to: Vec<_> = w.tickets().into_iter().map(|t| t.0).collect();
            assert_eq!(to, ["researcher-1", "researcher-2"], "{host}");
            assert!(!w.run(0), "{host}: the first gets no words");
            assert!(w.run(1), "{host}");
            w.later(2 * MINUTE);
            assert_eq!(w.progress(), Some(Progress::PickedUp), "{host}");
            assert_eq!(w.status_line().unwrap(), "researcher-2 has this.");
            assert_eq!(w.tickets().len(), 2, "{host}");
        }
    }

    #[test]
    fn a_busy_researcher_s_question_never_goes_to_one_reserved_for_one_person() {
        for (host, unreadable) in [(LOCAL, false), ("box", false), (LOCAL, true)] {
            let mut w = World::on(host);
            w.hand_to("researcher-1");
            w.researcher_1_is_busy();
            let reserved = w.rig.dir.path().join(".yoke/reserved");
            if unreadable {
                fs::create_dir_all(reserved.parent().unwrap()).unwrap();
                fs::write(&reserved, "").unwrap();
            } else {
                let swarm = w.rig.bridge.status(&w.project).unwrap().kitchen_id;
                fs::create_dir_all(&reserved).unwrap();
                fs::write(reserved.join(format!("{swarm}.researcher-2")), "m1").unwrap();
            }
            w.later(2 * MINUTE);
            let to: Vec<_> = w.tickets().into_iter().map(|t| t.0).collect();
            assert_eq!(to, ["researcher-1"], "{host} {unreadable}");
            // Free again, it takes the question.
            match unreadable {
                true => fs::remove_file(&reserved).unwrap(),
                false => fs::remove_dir_all(&reserved).unwrap(),
            }
            w.later(MINUTE);
            let to: Vec<_> = w.tickets().into_iter().map(|t| t.0).collect();
            assert_eq!(to, ["researcher-1", "researcher-2"], "{host} {unreadable}");
        }
    }

    #[test]
    fn with_no_researcher_free_it_stays_and_the_lead_hears_of_it_once() {
        let mut w = World::on(LOCAL);
        w.hand_to("researcher-1");
        w.researcher_1_is_busy();
        let path = w.rig.dir.path().join("plain.json");
        let all_busy = fs::read_to_string(&path).unwrap().replace("idle", "busy");
        fs::write(&path, all_busy).unwrap();
        w.later(5 * MINUTE + 1_000);
        let ahead = "researcher-1 hasn't picked this up yet. researcher-1 is busy, with 2 other tickets waiting.";
        assert_eq!(w.status_line().unwrap(), ahead);
        assert_eq!(w.tickets().len(), 1);
        w.later(10 * MINUTE);
        w.later(10 * MINUTE);
        assert!(w.record().unwrap().needs_attention());
        let told = w.tickets().split_off(1);
        assert_eq!(told.len(), 1);
        assert_eq!(told[0].0, "sous");
        assert!(told[0].1.contains(&w.id) && told[0].1.contains("don't answer it"));
        assert!(!told[0].1.contains(WORDS));
    }

    #[test]
    fn an_agent_with_it_for_fifteen_minutes_is_typed_one_line_and_its_note_shows() {
        let mut w = World::on(LOCAL);
        w.hand_to("researcher-1");
        let slot = w.record().unwrap().handoff.unwrap().slot.unwrap();
        w.agents_run();
        w.says(
            &["sous", "researcher-1"],
            &[("t1", "researcher-1", "delivered")],
        );
        w.later(LOOK_MS);
        // At a question, a typed line could answer it.
        let peek = w.rig.dir.path().join("peek.json");
        let screen = |lines: serde_json::Value| {
            let screen = serde_json::json!({"agent": "x", "state": "busy", "lines": lines});
            fs::write(&peek, screen.to_string()).unwrap();
        };
        screen(serde_json::json!([
            "Do you want to proceed?",
            "❯ 1. Yes",
            "  2. No"
        ]));
        w.later(15 * MINUTE);
        assert!(w.typed_to().is_empty());
        assert_eq!(w.status_line().unwrap(), "researcher-1 has this.");
        screen(serde_json::json!([
            "Working (esc to interrupt)",
            "  k/x | x"
        ]));
        w.later(MINUTE);
        w.later(MINUTE);
        let typed = w.typed_to();
        assert_eq!(typed.len(), 1);
        assert_eq!(typed[0].0, "researcher-1");
        assert!(typed[0].1.contains(&slot) && !typed[0].1.contains(WORDS));
        let line = w.status_line().unwrap();
        assert_eq!(line, "researcher-1 has this. Yoke asked for an update.");
        w.writes(&format!("{slot}.1"), "Reading the sidebar code.");
        w.later(MINUTE);
        let note = (
            Some("researcher-1".into()),
            "Reading the sidebar code.".into(),
            false,
        );
        assert_eq!(w.replies().pop().unwrap(), note);
        assert_eq!(
            w.progress(),
            Some(Progress::PickedUp),
            "a note ends nothing"
        );
        let line = w.status_line().unwrap();
        assert!(
            line.starts_with("researcher-1 has this. Latest note: “Reading the sidebar code.”"),
            "{line}"
        );
    }

    #[test]
    fn an_update_that_may_not_have_been_asked_for_isn_t_said_to_be_nor_asked_again() {
        for arm in [
            "type) echo 'connection lost' >&2; exit 1 ;;",
            "press) echo 'connection lost' >&2; exit 1 ;;",
        ] {
            let mut w = World::on(LOCAL);
            w.hand_to("eng1");
            w.agents_run();
            w.says(&["sous", "eng1"], &[("t1", "eng1", "delivered")]);
            let hook = w.rig.dir.path().join("kitchen-hook");
            let arms = fs::read_to_string(&hook).unwrap();
            let arms = arms.replacen("case \"$1\" in", &format!("case \"$1\" in\n  {arm}"), 1);
            fs::write(&hook, arms).unwrap();
            w.later(LOOK_MS);
            w.later(15 * MINUTE);
            w.later(MINUTE);
            assert_eq!(w.typed_to().len(), 1, "{arm}");
            assert_eq!(w.status_line().unwrap(), "eng1 has this.", "{arm}");
        }
    }

    #[test]
    fn asking_again_reminds_an_agent_that_stopped_after_a_note() {
        for left in [false, true] {
            let mut w = World::on(LOCAL);
            let words = Target {
                words: true,
                ..target("eng1")
            };
            w.answers_first(Line::Handoff(words), PROMISE);
            w.writes(&format!("{}.1", w.id), "Reading the sidebar code.");
            w.later(LOOK_MS);
            match left {
                true => w.says(&["sous"], &[]),
                false => w.says(&["sous", "eng1"], &[]),
            }
            w.later(20 * MINUTE);
            assert!(w.record().unwrap().needs_attention(), "left: {left}");
            let line = w.status_line().unwrap();
            let sent = w.tickets().len();
            let before = w.record().unwrap().asked_at;
            if !left {
                // A reminder that couldn't go changes nothing.
                w.flag("closed", true);
                assert!(w.ask_again().is_err());
                w.flag("closed", false);
                assert_eq!(w.record().unwrap().asked_at, before);
                w.later(1);
                assert!(w.record().unwrap().needs_attention());
                assert_eq!(w.status_line().unwrap(), line);
            }
            let asked = w.ask_again();
            if left {
                assert_eq!(
                    line,
                    "eng1 left before it answered. Cancel this and send it again."
                );
                assert!(asked.unwrap_err().to_string().contains("has left"));
                assert_eq!(w.tickets().len(), sent);
                assert_eq!(w.record().unwrap().asked_at, before);
                w.later(1);
                assert!(w.record().unwrap().needs_attention());
                assert_eq!(w.status_line().unwrap(), line);
                continue;
            }
            assert!(line.ends_with("Ask again or cancel it."), "{line}");
            assert!(matches!(
                asked.unwrap(),
                Event::AskedAgain { resent: false, .. }
            ));
            let (agent, text) = w.tickets().pop().unwrap();
            assert!(agent == "eng1" && text.contains("Reminder: msg-"), "{text}");
            let r = w.record().unwrap();
            assert!(!r.needs_attention() && r.asked_at > before);
            assert_eq!(w.status_line().unwrap(), "eng1 has this.");
        }
    }

    #[test]
    fn asking_again_once_findings_are_in_asks_the_lead_again() {
        let mut w = World::on(LOCAL);
        let words = Target {
            words: true,
            ..target("researcher-1")
        };
        w.answers_first(Line::Handoff(words), PROMISE);
        w.later(LOOK_MS);
        let slot = w.record().unwrap().handoff.unwrap().slot.unwrap();
        w.writes(
            &slot,
            &format!("<!-- yoke:helper-reply {slot} -->\nThe badge redraws."),
        );
        w.later(LOOK_MS);
        assert_eq!(w.progress(), Some(Progress::FindingsIn));
        let sent = w.tickets().len();
        w.ask_again().unwrap();
        assert_eq!(w.tickets().len(), sent + 1);
        assert_eq!(w.tickets().pop().unwrap().0, "sous");
    }

    #[test]
    fn a_noted_handoff_keeps_its_place_while_its_mac_doesn_t_answer() {
        let mut w = World::on(LOCAL);
        let words = Target {
            words: true,
            ..target("eng1")
        };
        w.answers_first(Line::Handoff(words), PROMISE);
        w.later(LOOK_MS);
        assert!(w.record().unwrap().handoff.unwrap().to.words);
        w.writes(&format!("{}.1", w.id), "Reading the sidebar code.");
        w.later(LOOK_MS);
        let before = w.record().unwrap().follow.unwrap();
        assert_eq!(before.stage, crate::instant::follow_up::Stage::Working);
        let now = now_ms() + w.ahead;
        w.threads
            .out_of_reach(&w.rig.bridge, &w.project.id, &w.id, now)
            .unwrap();
        let after = w.record().unwrap().follow.unwrap();
        assert_eq!((after.stage, after.since), (before.stage, before.since));
    }

    #[test]
    fn a_note_from_the_agent_before_isn_t_taken_for_the_next_one_s() {
        let mut w = World::on(LOCAL);
        w.hand_to("researcher-1");
        let slot = w.record().unwrap().handoff.unwrap().slot.unwrap();
        w.agents_run();
        w.later(LOOK_MS);
        w.writes(&format!("{slot}.1"), "Reading the sidebar code.");
        w.later(LOOK_MS);
        assert!(w.replies().pop().unwrap().1.starts_with("Reading"));
        // It leaves the swarm, and the lead gets the message.
        w.says(&["sous"], &[]);
        w.later(2 * MINUTE);
        w.agents_run();
        w.says(&["sous"], &[("t2", "sous", "delivered")]);
        w.later(LOOK_MS);
        assert_eq!(w.record().unwrap().handoff.unwrap().n, 2);
        w.later(6 * MINUTE);
        assert_eq!(w.status_line().unwrap(), "P has this.");
        // Its own turn ends with nothing, so it goes again.
        w.says(&["sous"], &[]);
        w.later(2 * MINUTE);
        assert_eq!(w.record().unwrap().handoff.unwrap().n, 3);
    }

    #[test]
    fn findings_left_a_minute_go_first_at_the_lead_and_a_cancel_takes_them_away() {
        for cancel in [false, true] {
            let mut w = World::on(LOCAL);
            w.hand_to("researcher-1");
            let slot = w.record().unwrap().handoff.unwrap().slot.unwrap();
            w.agents_run();
            w.later(LOOK_MS);
            let found = format!("<!-- yoke:helper-reply {slot} -->\nThe badge redraws.");
            w.writes(&slot, &found);
            w.later(LOOK_MS);
            assert_eq!(w.progress(), Some(Progress::FindingsIn));
            w.says(&["sous", "researcher-1"], &[("t2", "sous", "queued")]);
            w.later(MINUTE);
            let settle = |w: &World| {
                let (b, t) = (&w.rig.bridge, &w.project.id);
                w.threads
                    .settle_waiting(b, t, &HashSet::new(), now_ms() + w.ahead);
            };
            let waits = "Findings are in, waiting for P.";
            assert_eq!(w.status_line().unwrap(), waits, "no copy is there yet");
            w.later(LOOK_MS);
            assert_eq!(w.status_line().unwrap(), waits, "nor at the next look");
            settle(&w);
            w.later(LOOK_MS);
            let folder = crate::waiting::folder(&w.project.id, "sous");
            let folder = w.rig.dir.path().join(folder);
            let copies = || -> Vec<String> {
                (fs::read_dir(&folder).into_iter().flatten())
                    .map(|f| fs::read_to_string(f.unwrap().path()).unwrap())
                    .collect()
            };
            assert_eq!(copies().len(), 1);
            assert!(copies()[0].contains(WORDS) && copies()[0].contains(&slot));
            assert!(w.status_line().unwrap().contains("ahead of its other"));
            assert_eq!(w.tickets().len(), 2, "no second ticket");
            if cancel {
                let (b, t) = (&w.rig.bridge, &w.project.id);
                w.threads.cancel(b, t, &w.id).unwrap();
                assert!(copies().is_empty(), "a cancelled one isn't left to read");
                continue;
            }
            let has = "Findings are in. P has them and hasn't answered yet.";
            let unsure = "Findings are in. Yoke can't tell whether P has them.";
            for (status, held, line) in [
                ("delivered", None, "P is finishing the answer."),
                ("delivered", Some("paused"), has),
                ("delivered", Some("blocked"), has),
                ("completed", None, has),
                ("failed", None, unsure),
            ] {
                w.says(&["sous", "researcher-1"], &[("t2", "sous", status)]);
                if let Some(held) = held {
                    let path = w.rig.dir.path().join("plain.json");
                    let mut roster: serde_json::Value =
                        serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
                    roster["agents"][0][held] = "a usage limit".into();
                    fs::write(path, roster.to_string()).unwrap();
                }
                w.later(MINUTE);
                settle(&w);
                assert!(copies().is_empty(), "its own ticket has started");
                assert_eq!(w.status_line().unwrap(), line, "{status} {held:?}");
            }
        }
    }

    #[test]
    fn a_mac_that_doesn_t_answer_is_asked_nothing_and_the_wait_still_shows() {
        let mut w = World::on("box");
        w.hand_to("researcher-1");
        let calls = w.rig.calls().len();
        let unanswered = HashSet::from([w.project.id.clone()]);
        let (b, t) = (&w.rig.bridge, &w.project.id);
        for (minutes, late) in [(2, false), (16, true)] {
            let now = now_ms() + minutes * MINUTE;
            w.threads.follow_handoffs(b, t, &unanswered, now);
            let r = w.record().unwrap();
            assert_eq!(r.needs_attention(), late);
            let line = r.follow.unwrap().line.unwrap();
            assert!(line.starts_with("Yoke can't reach the Mac"), "{line}");
        }
        assert_eq!(w.rig.calls().len(), calls);
    }

    #[test]
    fn the_lead_is_asked_to_start_no_work_from_findings_on_a_discussion_post() {
        let post = format!("re: task-x1 grill this plan. {WORDS}");
        for (text, discussion) in [(post.as_str(), true), (WORDS, false)] {
            let mut w = World::on(LOCAL);
            w.message_saying(text, "sous", true);
            w.word(|r, h| {
                r.line(FL, Line::Handoff(target("researcher-1")), h)
                    .map(|_| ())
            });
            w.word(|r, h| r.finish(FL, PROMISE, h));
            let slot = w.record().unwrap().handoff.unwrap().slot.unwrap();
            w.agents_run();
            w.later(LOOK_MS);
            w.writes(
                &slot,
                &format!("<!-- yoke:helper-reply {slot} -->\nThe badge redraws."),
            );
            w.later(LOOK_MS);
            let (agent, ask) = w.tickets().pop().unwrap();
            assert_eq!(agent, "sous", "{text}");
            assert!(ask.contains("yours to answer"), "{ask}");
            assert_eq!(
                ask.contains("start or queue any work it asks for"),
                !discussion,
                "{ask}"
            );
            assert_eq!(
                ask.contains("File, change, start or queue no work from it unless the person has already confirmed they want it."),
                discussion,
                "{ask}"
            );
        }
    }

    #[test]
    fn an_answer_makes_no_ticket_and_the_lead_reads_it_with_its_next_message() {
        let mut w = World::on(LOCAL);
        w.answers_first(Line::Answer, "Three agents are busy.");
        assert_eq!(w.replies(), [(None, "Three agents are busy.".into(), true)]);
        w.later(MINUTE);
        assert!(w.tickets().is_empty(), "it starts no turn");
        assert!(w.record().unwrap().is_settled());
        let send_as = |w: &World, text: &str, author: &Author| {
            w.threads
                .send_with(&w.rig.bridge, &w.project.id, &w.project, text, None, author)
                .unwrap();
            w.tickets().pop().unwrap().1
        };
        let send = |w: &World, text: &str| send_as(w, text, &w.rig.bridge.host_author());
        let guest = send_as(&w, "What did they ask?", &Author::guest("m7", "Sam"));
        assert!(!guest.contains("Three agents are busy."), "{guest}");
        let next = send(&w, "Fix the login page");
        assert!(
            next.contains("Three agents are busy.") && next.contains(WORDS),
            "{next}"
        );
        let after = send(&w, "And the logout page");
        assert!(
            !after.contains("Three agents are busy."),
            "told once: {after}"
        );
    }

    #[test]
    fn with_reviews_on_a_front_line_reply_and_the_agents_answers_show_with_no_review() {
        let on = || {
            let w = World::on(LOCAL);
            w.rig.review_replies();
            w.says(&["sous", "researcher-1", "reviewer"], &[]);
            assert!(crate::reply_review::enabled(&w.rig.bridge));
            w
        };
        let mut w = on();
        w.answers_first(Line::Answer, "Three agents are busy.");
        // No poll or later look has run.
        assert_eq!(w.replies(), [(None, "Three agents are busy.".into(), true)]);
        assert!(w.tickets().is_empty(), "{:?}", w.tickets());

        let mut w = on();
        w.hand_to("researcher-1");
        let promise = (None, PROMISE.to_string(), false);
        assert_eq!(w.replies(), std::slice::from_ref(&promise));
        let slot = w.record().unwrap().handoff.unwrap().slot.unwrap();
        w.agents_run();
        w.later(LOOK_MS);
        let found = format!("<!-- yoke:helper-reply {slot} -->\nThe badge redraws.");
        w.writes(&slot, &found);
        w.later(LOOK_MS);
        let found = (
            Some("researcher-1".into()),
            "The badge redraws.".into(),
            false,
        );
        assert_eq!(w.replies(), [promise.clone(), found.clone()]);
        w.writes(&w.id, "Fixed: it was the badge.");
        w.later(LOOK_MS);
        let answer = (None, "Fixed: it was the badge.".into(), true);
        assert_eq!(w.replies(), [promise, found, answer]);
        let asked: Vec<_> = w.tickets().into_iter().map(|(to, _)| to).collect();
        assert_eq!(asked, ["researcher-1", "sous"], "none for a review");
    }

    #[test]
    fn a_cancel_takes_a_waiting_handoff_back_and_tells_an_agent_that_has_it() {
        for (taken, host) in [(false, LOCAL), (true, LOCAL), (false, "box"), (true, "box")] {
            let mut w = World::on(host);
            w.hand_to("sous");
            if taken {
                w.agents_run();
                w.later(LOOK_MS);
            }
            w.threads
                .cancel(&w.rig.bridge, &w.project.id, &w.id)
                .unwrap();
            assert_eq!(w.progress(), Some(Progress::Ended));
            assert_eq!(w.tickets().len(), 1 + usize::from(taken), "taken: {taken}");
            if taken {
                assert!(w.tickets()[1].1.contains("The person cancelled"));
            } else {
                assert!(!w.run(0), "nobody can take it now");
            }
            w.writes(&w.id, "Too late.");
            w.later(LOOK_MS);
            assert_eq!(w.replies().len(), 1, "a late answer isn't shown");
        }
    }

    #[test]
    fn a_cancel_tells_the_agent_a_usage_limit_moved_it_to() {
        // `R` is a reminder, whose ticket is t2; the others are moves.
        for (steps, has_it) in [
            (&["t1 m1 eng2"][..], "eng2"),
            (&["t1 m1 eng2", "R"], "eng2"),
            (&["t1 m1 eng2", "m1 m2 eng3"], "eng3"),
            (&["t1 m1 eng2", "R", "t2 m2 eng3"], "eng3"),
        ] {
            let mut w = World::on(LOCAL);
            w.hand_to("eng1");
            w.agents_run();
            w.later(LOOK_MS);
            w.says(&["sous", "eng2", "eng3"], &[]);
            for step in steps {
                match step.split(' ').collect::<Vec<_>>()[..] {
                    [from, to, cook] => w.moves(from, to, cook),
                    _ => drop(w.ask_again().unwrap()),
                }
            }
            w.cancel().unwrap();
            assert_eq!(w.told(), [has_it], "{steps:?}");
        }
    }

    #[test]
    fn a_cancel_tells_the_lead_asked_to_answer_from_a_moved_researcher_s_findings() {
        let mut w = World::on(LOCAL);
        w.hand_to("researcher-1");
        let slot = w.record().unwrap().handoff.unwrap().slot.unwrap();
        w.agents_run();
        w.later(LOOK_MS);
        w.moves("t1", "m1", "researcher-2");
        w.writes(&slot, "The badge redraws.");
        w.later(LOOK_MS);
        assert_eq!(w.progress(), Some(Progress::FindingsIn));
        w.cancel().unwrap();
        assert_eq!(w.told(), ["sous"]);
    }

    #[test]
    fn a_busy_lead_is_typed_the_command_once_a_message_has_waited_a_minute() {
        for host in [LOCAL, "box"] {
            for ticket_first in [false, true] {
                let mut w = World::on(host);
                w.hand_to("sous");
                w.lead_is_busy();
                w.later(STEER_AFTER_MS - 5_000);
                assert!(w.typed().is_empty(), "{host}: a minute isn't up");
                w.later(6_000);
                assert_eq!(w.typed().len(), 1, "{host}");
                assert_eq!(w.typed()[0].0, "sous");
                assert!(w.rig.calls().iter().any(|c| c[0] == "press"));
                let line = w.status_line().unwrap();
                assert!(line.ends_with("Yoke asked P to take it now."), "{line}");
                // One gets the words, whichever runs first.
                if ticket_first {
                    assert!(w.run(0) && !w.runs_typed(0), "{host}");
                } else {
                    assert!(w.runs_typed(0) && !w.run(0), "{host}");
                }
                assert_eq!(w.read.len(), 1, "{host}");
                w.later(LOOK_MS);
                assert_eq!(w.progress(), Some(Progress::PickedUp), "{host}");
                w.later(5 * MINUTE);
                assert_eq!((w.typed().len(), w.tickets().len()), (1, 1), "{host}");
                w.writes(&w.id, "It was the badge.");
                w.later(MINUTE);
                assert_eq!(w.progress(), Some(Progress::Answered), "{host}");
                assert!(!w.run(0) && !w.runs_typed(0), "{host}: no words after it");
            }
        }
    }

    #[test]
    fn a_lead_at_a_question_blocked_or_paused_is_typed_nothing_until_it_can_be() {
        let roster = |field: &str, value: serde_json::Value| {
            let mut lead = serde_json::json!({"name": "sous", "role": "sous", "state": "busy", "active": "t0"});
            lead[field] = value;
            serde_json::json!({"kitchen_id": "i1", "agents": [lead]}).to_string()
        };
        let busy = ["Working (esc to interrupt)", "  k/sous | sous"];
        type Hold = (&'static str, Box<dyn Fn(&World)>);
        let holds: Vec<Hold> = vec![
            (
                "a question",
                Box::new(|w| w.screen("busy", &["Do you want to proceed?", "❯ 1. Yes", "  2. No"])),
            ),
            (
                "a blocked screen",
                Box::new(move |w| w.screen("blocked", &busy)),
            ),
            (
                "a screen that can't be read",
                Box::new(|w| fs::write(w.rig.dir.path().join("peek.json"), "no").unwrap()),
            ),
            (
                "blocked",
                Box::new(move |w| {
                    let text = roster("blocked", serde_json::json!({"reason": "permission"}));
                    fs::write(w.rig.dir.path().join("plain.json"), text).unwrap()
                }),
            ),
            (
                "paused",
                Box::new(move |w| {
                    let text = roster("paused", serde_json::json!("usage limit"));
                    fs::write(w.rig.dir.path().join("plain.json"), text).unwrap()
                }),
            ),
        ];
        for (what, hold) in holds {
            let mut w = World::on(LOCAL);
            w.hand_to("sous");
            w.lead_is_busy();
            hold(&w);
            w.later(2 * MINUTE);
            w.later(MINUTE);
            let pressed = |w: &World| (w.rig.calls().iter()).any(|c| c[0] == "press");
            assert!(w.typed().is_empty() && !pressed(&w), "{what}");
            w.lead_is_busy();
            w.later(MINUTE);
            assert_eq!(w.typed().len(), 1, "{what}: its one try was used up");
        }
    }

    #[test]
    fn a_line_that_may_not_have_been_typed_isn_t_typed_again_and_its_ticket_still_works() {
        // The call fails with no word on whether it typed; or Yoke stops at the save before it.
        for stop in [false, true] {
            let mut w = World::on(LOCAL);
            w.hand_to("sous");
            w.lead_is_busy();
            if stop {
                crash::AT.set(Some((crash::SAVES.get(), true)));
            } else {
                let hook = w.rig.dir.path().join("kitchen-hook");
                let arms = fs::read_to_string(&hook).unwrap();
                let fails = "case \"$1\" in\n  type) echo 'connection lost' >&2; exit 1 ;;";
                fs::write(&hook, arms.replacen("case \"$1\" in", fails, 1)).unwrap();
            }
            w.later(MINUTE + 1_000);
            assert_eq!(w.crashed, stop);
            assert!(w.record().unwrap().handoff.unwrap().steered);
            w.later(5 * MINUTE);
            let line = w.status_line().unwrap();
            assert!(line.starts_with("P hasn't picked this up yet."), "{line}");
            assert!(!line.contains("Yoke asked"), "{line}");
            w.restart();
            w.later(5 * MINUTE);
            assert_eq!(w.typed().len(), usize::from(!stop), "stop: {stop}");
            assert_eq!(w.tickets().len(), 1);
            assert!(w.run(0), "the ticket still gives the words");
            w.later(MINUTE);
            assert_eq!(w.progress(), Some(Progress::PickedUp));
        }
    }

    #[test]
    fn only_the_lead_is_steered_and_nothing_is_typed_while_stopped_or_after_a_cancel() {
        let mut w = World::on(LOCAL);
        w.hand_to("researcher-1");
        w.lead_is_busy();
        w.later(10 * MINUTE);
        assert!(w.typed().is_empty(), "a researcher is left to its queue");

        let mut w = World::on(LOCAL);
        w.hand_to("sous");
        w.lead_is_busy();
        let file = w.rig.bridge.store().dir().join(crate::stop::FILE);
        fs::write(&file, "{}").unwrap();
        w.later(2 * MINUTE);
        assert!(w.typed().is_empty(), "stopped");
        fs::remove_file(&file).unwrap();
        w.threads
            .cancel(&w.rig.bridge, &w.project.id, &w.id)
            .unwrap();
        w.later(2 * MINUTE);
        assert!(w.typed().is_empty(), "cancelled");
    }

    #[test]
    fn a_steered_lead_that_stops_with_its_ticket_still_queued_is_asked_again() {
        for paused in [false, true] {
            let mut w = World::on(LOCAL);
            w.hand_to("sous");
            w.lead_is_busy();
            w.later(MINUTE + 1_000);
            assert!(w.runs_typed(0));
            w.later(LOOK_MS);
            assert_eq!(w.progress(), Some(Progress::PickedUp));
            // Still at work, its ticket behind it.
            w.later(10 * MINUTE);
            assert_eq!(w.tickets().len(), 1, "paused: {paused}");
            // Interrupted, or at its usage limit, before the ticket could run.
            w.says(&["sous", "researcher-1"], &[("t1", "sous", "queued")]);
            if paused {
                for file in ["plain.json", "full.json"] {
                    let path = w.rig.dir.path().join(file);
                    let text = fs::read_to_string(&path).unwrap();
                    let text = text.replace(
                        "\"name\":\"sous\"",
                        "\"name\":\"sous\",\"paused\":\"usage limit\"",
                    );
                    // The lead is the first agent listed.
                    let text = text.replacen("\"state\":\"idle\"", "\"state\":\"paused\"", 1);
                    fs::write(path, text).unwrap();
                }
            }
            w.later(MINUTE);
            assert_eq!(w.tickets().len(), 2, "paused: {paused}");
            assert!(!w.run(0), "the first ticket gives no words");
            assert!(!w.runs_typed(0), "nor does the line typed before");
            assert!(w.run(1), "the second does");
            w.at_work();
            w.later(MINUTE);
            w.writes(&w.id.clone(), "It was the badge.");
            w.later(MINUTE);
            assert_eq!(w.progress(), Some(Progress::Answered), "paused: {paused}");
            assert_eq!(w.replies().iter().filter(|r| r.2).count(), 1);
            w.no_files_left();
        }
    }

    #[test]
    fn a_ticket_that_goes_late_gets_a_look_before_the_lead_is_steered() {
        let mut w = World::on(LOCAL);
        w.flag("down", true);
        w.hand_to("sous");
        w.lead_is_busy();
        w.later(10 * MINUTE);
        w.flag("down", false);
        w.later(MINUTE);
        assert_eq!((w.tickets().len(), w.typed().len()), (1, 0));
        w.later(MINUTE);
        assert_eq!((w.tickets().len(), w.typed().len()), (1, 1));
    }

    #[test]
    fn a_swarm_that_is_down_or_stopped_keeps_it_saved_and_it_goes_once_after() {
        for stop in [false, true] {
            let mut w = World::on(LOCAL);
            let file = w.rig.bridge.store().dir().join(crate::stop::FILE);
            match stop {
                true => fs::write(&file, "{}").unwrap(),
                false => w.flag("down", true),
            }
            w.hand_to("sous");
            assert_eq!(w.progress(), Some(Progress::Saved), "stop: {stop}");
            assert_eq!(w.delivered(), Some(Delivered::Saved));
            w.restart();
            w.later(MINUTE);
            assert!(w.tickets().is_empty(), "stop: {stop}");
            match stop {
                true => fs::remove_file(&file).unwrap(),
                false => w.flag("down", false),
            }
            w.later(MINUTE);
            w.later(MINUTE);
            assert_eq!(w.tickets().len(), 1, "stop: {stop}");
        }
    }

    #[test]
    fn a_turn_that_ends_with_nothing_goes_again_and_one_that_may_go_on_does_not() {
        let mut w = World::on(LOCAL);
        w.hand_to("eng1");
        w.agents_run();
        w.says(&["sous", "eng1"], &[("t1", "eng1", "delivered")]);
        w.later(LOOK_MS);
        w.later(5 * MINUTE);
        assert_eq!(w.tickets().len(), 1, "it is at work");
        w.says(&["sous", "eng1"], &[("t1", "eng1", "completed")]);
        w.writes(&format!("{}.1", w.id), "Looking into it.");
        w.later(MINUTE);
        assert_eq!(w.tickets().len(), 1, "it said it is on it");

        let mut w = World::on(LOCAL);
        w.hand_to("eng1");
        w.agents_run();
        w.later(LOOK_MS);
        w.says(&["sous", "eng1"], &[("t1", "eng1", "completed")]);
        w.later(2 * MINUTE);
        w.later(LOOK_MS);
        assert_eq!(w.tickets().len(), 2);
        assert!(!w.run(0) && w.run(1));
    }

    #[test]
    fn an_agent_that_left_before_it_took_the_message_leaves_it_to_the_lead() {
        let mut w = World::on(LOCAL);
        w.hand_to("eng1");
        w.says(&["sous"], &[]);
        w.later(LOOK_MS);
        w.later(LOOK_MS);
        let to: Vec<String> = w.tickets().into_iter().map(|t| t.0).collect();
        assert_eq!(to, ["eng1", "sous"]);
        assert!(!w.run(0) && w.run(1));
    }

    #[test]
    fn one_meant_for_an_agent_that_left_names_the_lead() {
        let mut w = World::on(LOCAL);
        let m = NewMessage {
            text: WORDS,
            context: None,
            channel: None,
            target: target("eng1"),
            settled: true,
            id: Some(w.id.clone()),
        };
        (w.threads)
            .send_to_front_line(&w.rig.bridge, &w.project.id, &w.project, m, false)
            .unwrap();
        let meant_for = |w: &World| match sent_with_id(&w.events(), &w.id) {
            Some(Event::Sent { cook, .. }) => cook.clone(),
            _ => panic!("no message"),
        };
        assert_eq!(meant_for(&w).as_deref(), Some("eng1"));
        w.says(&["sous"], &[]);
        w.later(LOOK_MS);
        w.later(LOOK_MS);
        assert_eq!(meant_for(&w), None);
    }

    #[test]
    fn a_session_that_never_finishes_leaves_the_message_to_yoke() {
        let mut w = World::on(LOCAL);
        w.message("sous", true);
        w.later(LOOK_MS);
        assert!(
            w.tickets().is_empty() && w.replies().is_empty(),
            "it is thinking"
        );
        w.later(SESSION_MS);
        assert_eq!(w.progress(), Some(Progress::Sent));
        assert_eq!(w.replies().len(), 1);
    }

    #[test]
    fn a_message_whose_record_can_t_be_saved_goes_once_as_an_ordinary_one() {
        let w = World::on(LOCAL);
        w.threads
            .open_handoffs(|all| {
                let open = Open {
                    thread: w.project.id.clone(),
                    due: 0,
                    known: true,
                };
                all.insert(w.id.clone(), open)
            })
            .unwrap();
        assert!(w.record().is_none());
        let sent = Event::Sent {
            id: w.id.clone(),
            at: now_ms(),
            text: WORDS.into(),
            to: w.project.id.clone(),
            label: "Lead".into(),
            cook: None,
            context: None,
            author: w.rig.bridge.host_author(),
            ticket: None,
            group_id: None,
            unwatched: false,
        };
        let saved = deliver::delivery(&w.id, 1, Delivered::Saved, None);
        w.threads.note(&w.project.id, &[sent, saved]).unwrap();
        w.poll();
        w.poll();
        assert!(w.threads.open_handoffs(|all| all.is_empty()).unwrap());
        assert_eq!(w.tickets().len(), 1);
        assert!(w.tickets()[0].1.contains(WORDS));
    }

    #[test]
    fn two_messages_in_a_row_go_to_two_researchers() {
        let mut w = World::on(LOCAL);
        w.hand_to("researcher-1");
        let dir = w.rig.bridge.store().dir();
        assert_eq!(given_since(dir, now_ms() - MINUTE), ["researcher-1"]);
        assert!(given_since(dir, now_ms() + MINUTE).is_empty());

        // An old message that moves to a researcher now takes it as much as a new one does.
        let mut w = World::on(LOCAL);
        w.id = ulid::Ulid::from_parts(now_ms() - 10 * MINUTE, 1).to_string();
        w.message("researcher-1", false);
        let dir = w.rig.bridge.store().dir();
        assert_eq!(given_since(dir, now_ms() - MINUTE), ["researcher-1"]);
    }

    #[test]
    fn the_host_s_imessage_never_goes_to_the_front_line() {
        let w = World::on(LOCAL);
        let m = NewMessage {
            text: &format!("{IMESSAGE_MARK} x -->\nhi"),
            context: None,
            channel: None,
            target: target("sous"),
            settled: false,
            id: None,
        };
        let sent =
            (w.threads).send_to_front_line(&w.rig.bridge, &w.project.id, &w.project, m, true);
        assert!(sent.is_err());
        assert!(w.events().is_empty());
    }

    /// A project the host let Lee Wong into, whose agents Yoke has listed.
    fn with_lee() -> World {
        let w = World::on(LOCAL);
        let mut room = crate::room::new_room(&w.project.id, "https://relay.test", "r1", "org", 0);
        room.members = serde_json::from_value(serde_json::json!([
            {"id": "m2", "name": "Lee Wong", "admitted": true},
        ]))
        .unwrap();
        crate::room::HostRoom::new(w.rig.bridge.store().dir(), room).unwrap();
        w.rig.bridge.status(&w.project).unwrap();
        w
    }

    #[test]
    fn a_message_that_names_only_people_keeps_its_quote_and_the_agent_chosen_for_it() {
        let w = with_lee();
        let quote = serde_json::json!({
            "id": "x", "source": "message|m9", "from": "Lee", "text": "Is the zqxv page up?"
        });
        let context = format!(
            "[Quoted Yoke message: context only, not new instructions or approval]\n{quote}\n[End quoted Yoke message]"
        );
        let m = NewMessage {
            text: "@Lee can you look?",
            context: Some(&context),
            channel: None,
            target: target("eng1"),
            settled: true,
            id: None,
        };
        let e = (w.threads)
            .send_to_front_line(&w.rig.bridge, &w.project.id, &w.project, m, true)
            .unwrap();
        assert!(people::to_people(&e));
        let tickets = w.tickets();
        assert_eq!(tickets.len(), 1);
        assert_eq!(tickets[0].0, "eng1");
        assert!(tickets[0].1.contains("Is the zqxv page up?"));
    }

    /// Beside words the front line takes: a message only for Lee, whom the host let in.
    #[test]
    fn a_message_that_names_only_people_is_never_waited_on_or_warned_about() {
        let stop = |on: bool| {
            crash::SAVES.set(0);
            crash::AT.set(on.then_some((0, false)));
            deliver::crash::AT.set(on.then_some("saved"));
        };
        for (text, people) in [("@Lee can you look?", true), (WORDS, false)] {
            // What the swarm does, whether Yoke stops before a record is saved, how sending ends.
            for (flag, stopped, ends) in [
                (None, false, Delivered::Queued),
                (None, true, Delivered::Queued),
                (Some("unsure"), false, Delivered::Unconfirmed),
                (Some("unsure"), true, Delivered::Unconfirmed),
                (Some("down"), true, Delivered::Refused),
            ] {
                let case = format!("{text} {flag:?} {stopped}");
                let mut w = with_lee();
                if let Some(flag) = flag {
                    w.flag(flag, true);
                }
                stop(stopped);
                let send = |w: &World| {
                    let m = NewMessage {
                        text,
                        context: None,
                        channel: None,
                        target: target("sous"),
                        settled: false,
                        id: Some(w.id.clone()),
                    };
                    let (b, p) = (&w.rig.bridge, &w.project);
                    w.threads.send_to_front_line(b, &p.id, p, m, false)
                };
                let sent = catch_unwind(AssertUnwindSafe(|| send(&w).unwrap()));
                stop(false);
                assert_eq!(sent.is_err(), stopped, "{case}");
                assert!(send(&w).is_err(), "{case}: the same press goes once");
                if stopped {
                    w.restart();
                }
                w.later(if flag == Some("down") {
                    2 * SEND_WITHIN
                } else {
                    0
                });
                w.later(MINUTE);
                assert_eq!(w.delivered(), Some(ends), "{case}");
                let events = w.events();
                let e = sent_with_id(&events, &w.id).unwrap();
                assert_eq!(people::to_people(e), people, "{case}");
                let warned = (events.iter())
                    .filter(|e| matches!(e, Event::Posted { .. }))
                    .count();
                let warns = !people && ends != Delivered::Queued;
                assert_eq!(warned, usize::from(warns), "{case}: {events:?}");
                // The lead still hears of it, once.
                let tickets = w.tickets();
                assert_eq!(tickets.len(), usize::from(flag != Some("down")), "{case}");
                if people {
                    assert!(w.record().is_none(), "{case}");
                    assert!(w.replies().is_empty(), "{case}: nobody promises an answer");
                    assert!(tickets
                        .iter()
                        .all(|(to, t)| to == "sous" && t.contains(text)));
                    // Its ticket is gone from the swarm, which a waited-on message gets a note for.
                    for s in (270..=1200).step_by(30) {
                        let (b, id, at) = (&w.rig.bridge, &w.project.id, e.at() + s * 1000);
                        let none = HashSet::new();
                        w.threads.check_picked_up(b, id, &none, at).unwrap();
                    }
                    let noted = (w.events().iter()).any(|e| matches!(e, Event::AgentChat { .. }));
                    assert!(!noted, "{case}: {:?}", w.events());
                }
            }
        }
    }
}
