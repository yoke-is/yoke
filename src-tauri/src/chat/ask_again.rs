//! Asking again for an answer to a message that has none. A message is never left waiting twice:
//! while its agent still has it (its ticket is queued, being delivered, or delivered or completed,
//! which is taken up even with no answer yet), the agent gets a short reminder that names it, not
//! its words again. Only when its ticket failed, was interrupted, was cut off by a pause or
//! is gone, its agent left, or the swarm can't be read or doesn't say, so that delivery failed or
//! isn't known, do its words go again, under the same id.
//!
//! An answer read while a reminder of its message still waits in the agent's queue takes that
//! reminder back ([`Threads::take_back_reminders`]), so the agent isn't asked for what it has given.
//! That is tried once (known limit: a reminder stays queued when the agent's Mac doesn't answer
//! then, or everything is stopped).
//!
//! Yoke also asks again on its own for the host's unanswered messages, after gaps that double from
//! 10 seconds ([`retry_gap`]), each counted from the last ask, until the agent answers, the message
//! is cancelled, its agent is interrupted, or the retries run out about a day after it was sent.
//! A person's Ask again starts the gaps over.
//! On its own it only reminds an agent that has the message, paused or held ones included, or
//! sends the words again when the swarm says their delivery failed, or a pause cut off the turn on
//! them, and the agent is free to take them now. An agent that replied, with a progress note even,
//! has the message; otherwise [`pickup::holding`] says, and nothing goes while it can't tell. That
//! includes an interrupted message, which waits for a person's Ask again, one a pause cut off while
//! its agent is still paused or held, and the lead's while it is paused or held after its turn
//! started (its ticket completes as the turn starts). Nothing goes while a helper has the message
//! either. An automatic retry also waits while a reply to the message waits to be read, or replies
//! can't be looked for, and one to another Mac while its agent's screen reports a blocked state,
//! shows a prompt, or can't be read. A retry whose own send fails is tried again after the gap that
//! follows. Once a copy of the words arrived before a pause cut it off, or may have arrived, they
//! say from then on that they may be a second copy (known limit: not after Yoke restarts, which
//! forgets it).

use super::*;
use crate::preamble::MAYBE_SENT;

/// What a reminder quotes of the message, so an agent that lost track of the id still knows it.
const QUOTED: usize = 200;

/// How long Yoke waits before the first of its own retries; each later wait is twice the last.
const FIRST_GAP_MS: u64 = 10 * 1000;

/// How many retries Yoke makes on its own (`AUTO_RETRIES` in src/thread.ts is the same number). The
/// 13th falls 22 h 45 min after the message; one more would fall after its replies stop being looked
/// for (`POLL_FOR_MS`).
const RETRIES: u8 = 13;

/// How long a retry that was due but held back waits before it is looked at again.
const HELD_MS: u64 = 30 * 1000;

/// How often Yoke looks whether it can still go on asking, between retries further apart.
const LOOK_MS: u64 = 5 * 60 * 1000;

/// How many messages one poll looks at, so many left waiting don't hold back its replies.
const LOOKS_A_POLL: usize = 2;

/// After this many retries in a row failed to send, the person is told rather than left to wait.
const FAILS_TO_TELL: u8 = 3;

/// How long the swarm has to take a reminder back. The poll's other replies wait on it.
const TAKE_BACK_FOR: std::time::Duration = std::time::Duration::from_secs(10);

/// What Yoke keeps of a message whose asking again didn't go as it should.
#[derive(Default)]
pub(super) struct Held {
    /// When its next retry may be looked at again.
    until: u64,
    /// How many of its retries in a row failed to send.
    failed: u8,
    /// A send of its words that nothing confirms may have arrived. No later send can rule that out.
    maybe_sent: bool,
    /// Yoke can't go on by itself: it doesn't know that the agent has the message or that its
    /// delivery failed, a helper has it, or its agent's screen can't be read. As of `looked`.
    stuck: bool,
    /// Its agent is stopped at a prompt; Yoke goes on once that is answered. As of `looked`.
    prompt: bool,
    looked: u64,
    /// How many times in a row sending it, saved but never sent, failed.
    unsent: u8,
}

impl Held {
    /// Whether it isn't to be looked at yet at `now`.
    pub(super) fn waits(&self, now: u64) -> bool {
        now < self.until
    }

    /// Leaves it for [`HELD_MS`] from `now`.
    pub(super) fn hold(&mut self, now: u64) {
        self.until = now + HELD_MS;
    }

    /// Leaves it after another failed send: twice as long each time, up to about an hour.
    pub(super) fn back_off(&mut self, now: u64) {
        self.until = now + (HELD_MS << self.unsent.min(7));
        self.unsent = self.unsent.saturating_add(1);
    }
}

/// The wait before retry `retries + 1`, or `None` when there is none.
pub(super) fn retry_gap(retries: u8) -> Option<u64> {
    (retries < RETRIES).then(|| FIRST_GAP_MS << retries)
}

/// Whether retry `retries + 1` is due at `now` for a message last asked for at `asked`.
pub(super) fn retry_due(retries: u8, asked: u64, now: u64) -> bool {
    retry_gap(retries).is_some_and(|gap| now.saturating_sub(asked) >= gap)
}

/// The reminder's words, `now` being when it goes. Its ticket answers under the message's own id,
/// so whatever the agent says lands on that message.
fn reminder(id: &str, sent_at: u64, now: u64, text: &str) -> String {
    let words = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let quoted = match words.char_indices().nth(QUOTED) {
        Some((cut, _)) => format!("{}…", &words[..cut]),
        None => words,
    };
    let ago = match now.saturating_sub(sent_at) / 1000 {
        s @ 0..60 => format!("{s} s"),
        s => format!("{} min", s / 60),
    };
    format!(
        "Reminder: msg-{id}, sent {ago} ago, is still waiting for your answer. This is that same message, not a new request: do its work once. If you have already answered it, end this turn with no reply.\n\nIt began: “{quoted}”"
    )
}

/// Yoke's own word: a reminder, and the line for a retry Yoke made without being asked.
fn yoke() -> Author {
    Author {
        role: Role::Notice,
        name: "Yoke".into(),
        ..Author::default()
    }
}

impl Threads {
    /// From now on, polls of this process ask again on their own for the host's unanswered
    /// messages. The app's alone: one process sends the retries.
    pub fn ask_again_on_its_own(&self) {
        (self.retrying).store(true, std::sync::atomic::Ordering::Relaxed);
    }

    /// Ask again for an answer to the host's open message `message` in `thread`: remind its agent
    /// when it still has the message, else send `text` (and `context`), the message's words with
    /// its images inlined, again under its id. Records and returns the line that says which.
    pub fn ask_again(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        message: &str,
        text: &str,
        context: Option<&str>,
    ) -> Result<Event> {
        let _turn = (self.take_turn(thread, message)?)
            .ok_or_else(|| BridgeError::Invalid(BEING_UPDATED.into()))?;
        let events = self.load(thread)?;
        // Only Yoke's own retries are ever held back.
        let asked = self
            .ask(
                bridge,
                thread,
                &events,
                message,
                text,
                context,
                None,
                false,
                now_ms(),
            )?
            .ok_or_else(|| BridgeError::Invalid("that message wasn't asked again".into()))?;
        self.asked_now(thread, message);
        Ok(asked)
    }

    /// `message` was just asked again: its next retry is held back by nothing before that.
    fn asked_now(&self, thread: &str, message: &str) {
        let mut all = self.retry_held.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(held) = all.get_mut(&format!("{thread}/{message}")) {
            (held.until, held.failed, held.stuck, held.prompt) = (0, 0, false, false);
        }
    }

    /// A send of `message`'s words may have arrived, though nothing shows it did.
    pub(super) fn may_have_arrived(&self, thread: &str, message: &str) {
        let mut all = self.retry_held.lock().unwrap_or_else(|e| e.into_inner());
        all.entry(format!("{thread}/{message}"))
            .or_default()
            .maybe_sent = true;
    }

    /// Keeps whether Yoke can go on asking about `message` by itself, as seen at `now`.
    fn set_stuck(&self, thread: &str, message: &str, stuck: bool, now: u64) {
        let mut all = self.retry_held.lock().unwrap_or_else(|e| e.into_inner());
        let held = all.entry(format!("{thread}/{message}")).or_default();
        (held.stuck, held.prompt, held.looked) = (stuck, false, now);
    }

    /// Keeps that `message` waits for its agent's prompt to be answered, as seen at `now`.
    fn set_at_prompt(&self, thread: &str, message: &str, now: u64) {
        let mut all = self.retry_held.lock().unwrap_or_else(|e| e.into_inner());
        let held = all.entry(format!("{thread}/{message}")).or_default();
        (held.stuck, held.prompt, held.looked) = (false, true, now);
    }

    /// The host's messages in `thread` that Yoke goes on asking about by itself, one whose retry
    /// waits for an earlier reminder, a prompt or a Mac to answer included; then those of them that
    /// wait for a prompt. None while everything is stopped, or in a process that sends no retries.
    pub(super) fn still_asking(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        now: u64,
    ) -> (Vec<String>, Vec<String>) {
        if !self.retrying.load(std::sync::atomic::Ordering::Relaxed)
            || crate::remote_recovery::running(bridge).is_err()
        {
            return Default::default();
        }
        let left = self.open_index(thread, |index| {
            (index.retries_left(now).map(|m| m.id.clone())).collect::<Vec<_>>()
        });
        let all = self.retry_held.lock().unwrap_or_else(|e| e.into_inner());
        let held = |id: &String| all.get(&format!("{thread}/{id}"));
        let asking: Vec<String> = (left.unwrap_or_default().into_iter())
            .filter(|id| !held(id).is_some_and(|h| h.stuck || h.failed >= FAILS_TO_TELL))
            .collect();
        let at_prompt = (asking.iter())
            .filter(|id| held(id).is_some_and(|h| h.prompt))
            .cloned()
            .collect();
        (asking, at_prompt)
    }

    /// Looks whether Yoke can still go on asking about each message that has waited [`LOOK_MS`]
    /// since it was last asked for or looked at, or [`HELD_MS`] at a prompt. Sends nothing.
    fn look_at_waiting(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        unanswered: &HashSet<String>,
        now: u64,
    ) {
        let Ok(mut left) = self.open_index(thread, |index| {
            (index.retries_left(now))
                .filter(|m| now.saturating_sub(m.asked) >= LOOK_MS && !unanswered.contains(&m.to))
                .map(|m| (m.id.clone(), m.to.clone(), m.retries + 1))
                .collect::<Vec<_>>()
        }) else {
            return;
        };
        {
            let mut all = self.retry_held.lock().unwrap_or_else(|e| e.into_inner());
            let key = |id: &str| format!("{thread}/{id}");
            left.retain(|(id, ..)| {
                let gap = |h: &Held| if h.prompt { HELD_MS } else { LOOK_MS };
                (all.get(&key(id))).is_none_or(|h| now.saturating_sub(h.looked) >= gap(h))
            });
            left.truncate(LOOKS_A_POLL);
            // Also when the look fails, so it doesn't take another message's turn every poll.
            for (id, ..) in &left {
                all.entry(key(id)).or_default().looked = now;
            }
        }
        // The thread is read only for a look, not at every poll of a long wait.
        if left.is_empty() {
            return;
        }
        let Ok(events) = self.load(thread) else {
            return;
        };
        for (id, to, retry) in left {
            // One that joined a person's queued message is answered in that one's ticket. Cut off by a
            // pause, that ticket is neither run again nor taken as over, so nothing goes on its own.
            let seen = if let Some(ticket) = crate::waiting::ticket_of(bridge.store().dir(), &id) {
                (bridge.store().get_project(&to).map_err(BridgeError::from)).map(|project| {
                    let holding = pickup::holding(bridge, &project, &ticket);
                    let stuck =
                        matches!(holding, pickup::Holding::Unknown | pickup::Holding::CutOff);
                    self.set_stuck(thread, &id, stuck, now);
                })
            } else {
                let retry = Some(retry);
                self.ask(bridge, thread, &events, &id, "", None, retry, true, now)
                    .map(|_| ())
            };
            if let Err(e) = seen {
                eprintln!("yoke: looking at {id} in {thread}: {e}");
            }
        }
    }

    /// Yoke's own retries: asks again for each of the host's messages in `thread` whose next
    /// retry is due at `now`. Nothing goes while everything is stopped, to a project whose Mac
    /// didn't answer this poll (`unanswered`), or for a message that joined a person's queued one,
    /// which [`crate::waiting`] sends again itself.
    pub(super) fn retry_unanswered(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        unanswered: &HashSet<String>,
        now: u64,
    ) {
        if !self.retrying.load(std::sync::atomic::Ordering::Relaxed)
            || crate::remote_recovery::running(bridge).is_err()
        {
            return;
        }
        let Ok(due) = self.open_index(thread, |index| index.retries_due(now)) else {
            return;
        };
        for (id, to, retry) in due {
            if unanswered.contains(&to)
                || crate::waiting::ticket_of(bridge.store().dir(), &id).is_some()
            {
                continue;
            }
            let key = format!("{thread}/{id}");
            {
                let all = self.retry_held.lock().unwrap_or_else(|e| e.into_inner());
                if all.get(&key).is_some_and(|held| now < held.until) {
                    continue;
                }
            }
            let sent = self.retry(bridge, thread, &id, retry, now);
            if matches!(sent, Ok(true)) {
                self.asked_now(thread, &id);
                continue;
            }
            let mut all = self.retry_held.lock().unwrap_or_else(|e| e.into_inner());
            let held = all.entry(key).or_default();
            match sent {
                Ok(_) => held.until = now + HELD_MS,
                Err(e) => {
                    eprintln!("yoke: asking again for {id} in {thread}: {e}");
                    // As long as if this one had gone, so a Mac that takes none isn't tried
                    // every few seconds for a day.
                    held.failed = held.failed.saturating_add(1);
                    let gap = retry - 1 + held.failed.min(RETRIES);
                    held.until = now + retry_gap(gap.min(RETRIES - 1)).unwrap_or(POLL_FOR_MS);
                }
            }
        }
        self.look_at_waiting(bridge, thread, unanswered, now);
    }

    /// Retry number `retry` for the host's message `message`, unless it was asked again by hand,
    /// answered or cancelled since it fell due, or is being asked again or cancelled now. Whether
    /// it went.
    fn retry(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        message: &str,
        retry: u8,
        now: u64,
    ) -> Result<bool> {
        let Some(_turn) = self.take_turn(thread, message)? else {
            return Ok(false);
        };
        let still = self.open_index(thread, |index| index.retries_due(now))?;
        if !still.iter().any(|(id, _, n)| id == message && *n == retry) {
            return Ok(false);
        }
        let events = self.load(thread)?;
        let Some((text, context)) = events.iter().find_map(|e| match e {
            Event::Sent {
                id, text, context, ..
            } if id == message => Some((text.as_str(), context.as_deref())),
            _ => None,
        }) else {
            return Ok(false);
        };
        let e = self.ask(
            bridge,
            thread,
            &events,
            message,
            text,
            context,
            Some(retry),
            false,
            now,
        )?;
        Ok(e.is_some())
    }

    /// Reminds `message`'s agent of it, or sends its words again, and records which. A retry of
    /// Yoke's own (`retry`) is held back, returning `None`, while an earlier reminder of it still
    /// waits in the agent's queue, so at most one waits there (one whose send wasn't confirmed isn't
    /// known of, and can leave a second). `look`: only notes whether a retry could go.
    #[allow(clippy::too_many_arguments)]
    fn ask(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        events: &[Event],
        message: &str,
        text: &str,
        context: Option<&str>,
        retry: Option<u8>,
        look: bool,
        now: u64,
    ) -> Result<Option<Event>> {
        let Some((to, at, author, cook, private)) = events.iter().find_map(|e| match e {
            Event::Sent {
                id,
                to,
                at,
                text,
                context,
                author,
                cook,
                ..
            } if id == message => Some((
                to,
                *at,
                author,
                cook.as_deref(),
                private_to_host(e).then_some((text.as_str(), context.as_deref())),
            )),
            _ => None,
        }) else {
            return Err(BridgeError::Invalid(
                "no such message in this thread".into(),
            ));
        };
        if author.role != Role::Host {
            return Err(BridgeError::Invalid(
                "only the owner's own messages can be asked again".into(),
            ));
        }
        // A person may ask at any age: that starts another day of looking for the answer.
        let age_at = if retry.is_some() { now } else { 0 };
        if !open_messages(events, age_at)
            .iter()
            .any(|(id, _)| id == message)
        {
            return Err(BridgeError::Invalid(
                "that message is already answered or cancelled".into(),
            ));
        }
        let mut project = bridge.store().get_project(to)?;
        let (text, context) = match private {
            Some(stored) => stored,
            None => (text, context),
        };
        // The latest ticket its words went with, and the agent holding it after any move.
        let went_with = ticket_of(events, message).map(str::to_owned);
        let ticket = went_with.clone();
        let route = (ticket.as_deref())
            .and_then(|t| crate::limit_move::ticket_route(bridge.store(), to, t));
        let agent = route
            .as_ref()
            .map(|r| r.cook.clone())
            .or(cook.map(str::to_owned))
            .unwrap_or_else(|| "sous".into());
        let ticket = route.map(|r| r.ticket).or(ticket);
        // A helper the message was handed to answers it; a retry to its first agent would go
        // to one that no longer holds it.
        if retry.is_some() && front_desk::queued_helper(bridge, message)?.is_some() {
            self.set_stuck(thread, message, true, now);
            return Ok(None);
        }
        // A reply of any kind, a progress note included, shows its agent took it up. Asked by a
        // person, a swarm that can't be read counts as not having it: the words go again rather
        // than lean on a copy nobody can show is there. On its own, Yoke sends them again only
        // when the swarm says their delivery failed or a pause cut them off, and the agent is free.
        let holding = if replied_to(events, message) {
            pickup::Holding::Has
        } else {
            (ticket.as_deref()).map_or(pickup::Holding::Unknown, |t| {
                pickup::holding(bridge, &project, t)
            })
        };
        let has = holding == pickup::Holding::Has;
        if retry.is_some() {
            self.set_stuck(thread, message, holding == pickup::Holding::Unknown, now);
        }
        if retry.is_some() && holding == pickup::Holding::Unknown {
            return Ok(None);
        }
        // Sending to an agent on another Mac may decline a permission prompt it is at, or tell the
        // person it couldn't. That is for a message a person just sent: Yoke's own waits instead,
        // and goes on once the prompt is answered.
        if retry.is_some() {
            match crate::remote_recovery::at_prompt(bridge, &project, &agent) {
                Ok(false) => {}
                Ok(true) => {
                    self.set_at_prompt(thread, message, now);
                    return Ok(None);
                }
                Err(_) => {
                    self.set_stuck(thread, message, true, now);
                    return Ok(None);
                }
            }
            if has && reminder_waits(bridge, &project, events, message) {
                return Ok(None);
            }
        }
        if look {
            return Ok(None);
        }
        // The host's iMessage: its words, or a reminder quoting them, go only to a swarm whose
        // screens Memory never reads, as the message itself did. The project may have changed
        // swarms since. They go as the thread holds them, with the mark that says they're private.
        if private.is_some() {
            project = match bridge.hold_imessage_session(&project) {
                Ok(pinned) => pinned,
                // Nothing went, so a later try may still send it.
                Err(e) if retry.is_some() => {
                    self.set_stuck(thread, message, true, now);
                    eprintln!("yoke: asking again for {message} in {thread} waits: {e}");
                    return Ok(None);
                }
                Err(e) => return Err(e),
            };
        }
        // Last, as everything above takes a while: an answer may have come since the poll that led
        // here. One written from now on doesn't stop it: a reminder still waiting once that is read
        // is taken back.
        if retry.is_some() && !no_reply_waits(bridge, &project, events, message) {
            return Ok(None);
        }
        let earlier = deliver::handoff_of(events, message);
        let never_went =
            earlier.is_some_and(|h| matches!(h.state, Delivered::Saved | Delivered::Refused));
        // Not known to have failed, the copy that went before may be with the agent, or was.
        if matches!(holding, pickup::Holding::Unknown | pickup::Holding::CutOff) && !never_went {
            self.may_have_arrived(thread, message);
        }
        let maybe_sent = {
            let all = self.retry_held.lock().unwrap_or_else(|e| e.into_inner());
            all.get(&format!("{thread}/{message}"))
                .is_some_and(|held| held.maybe_sent)
        };
        let (resent, words) = if has {
            let mut words = reminder(message, at, now, imessage_words(text));
            if private.is_some() {
                let kept = if text.starts_with(super::IMESSAGE_QUOTED) {
                    super::IMESSAGE_QUOTES_PRIVATE
                } else {
                    IMESSAGE_PRIVATE
                };
                words = format!("{words}\n\n{kept}");
            }
            (false, words)
        } else if maybe_sent {
            (true, format!("{MAYBE_SENT}\n\n{text}"))
        } else {
            (true, text.to_string())
        };
        let me = bridge.host_author();
        let notice = yoke();
        // The reminder is Yoke's word about the person's message, not a message from them: sent as
        // theirs, it would count as their new ask wherever their messages are kept apart (a
        // waiting list keeps one entry per message id, which the reminder's words would replace).
        let attempt = earlier.map_or(1, |h| h.attempt) + 1;
        if resent {
            // Saved first: words found at this step after a restart may have gone, and aren't sent
            // a second time.
            self.note(
                thread,
                &[deliver::delivery(
                    message,
                    attempt,
                    Delivered::Sending,
                    None,
                )],
            )?;
            deliver::step("resending");
        }
        let sent = bridge.send_ticket_in_thread(
            &project,
            &agent,
            &words,
            if resent { context } else { None },
            if resent { &me } else { &notice },
            message,
            thread,
            self,
            false,
        );
        // Lost after the ticket command ran, the words may have been queued.
        let maybe = matches!(
            sent,
            Err(BridgeError::Unconfirmed(_) | BridgeError::Timeout(_))
        );
        if resent && maybe {
            self.may_have_arrived(thread, message);
        }
        let sent = match sent {
            Ok(sent) => sent,
            Err(e) => {
                if resent {
                    // The copy that went before is again the one that counts, when there is one.
                    let state = match earlier {
                        _ if went_with.is_some() => Delivered::Queued,
                        Some(h) if !maybe => h.state,
                        _ => Delivered::Unconfirmed,
                    };
                    // Nothing said so yet of one that never went before.
                    if never_went && state == Delivered::Unconfirmed {
                        let label = (events.iter()).find_map(|e| match e {
                            Event::Sent { id, label, .. } if id == message => Some(label.as_str()),
                            _ => None,
                        });
                        self.unconfirmed(
                            thread,
                            events,
                            message,
                            label.unwrap_or(&agent),
                            attempt,
                        )?;
                    } else {
                        self.restore(thread, message, attempt, state, went_with)?;
                    }
                }
                return Err(e);
            }
        };
        if resent {
            deliver::step("resent");
        }
        // A retry is Yoke's doing, not the person's: it never counts as them writing.
        let author = match retry {
            Some(_) => notice,
            None => Author {
                name: display_name(&me.name),
                ..me
            },
        };
        let e = Event::AskedAgain {
            id: message.to_string(),
            at: now,
            resent,
            ticket: sent.ticket_id(),
            retry,
            author,
        };
        let mut lines = vec![e.clone()];
        if resent {
            lines.push(deliver::delivery(
                message,
                attempt,
                Delivered::Queued,
                sent.ticket_id(),
            ));
        }
        if let Err(err) = self.note(thread, &lines) {
            // They went, and the thread doesn't know it.
            if resent {
                self.may_have_arrived(thread, message);
            }
            return Err(err.into());
        }
        // An answer recorded while it was being sent found no reminder to take back.
        if !resent && self.is_over(thread, message) {
            self.take_back_or_say(bridge, thread, message, to);
        }
        Ok(Some(e))
    }
}

impl Threads {
    /// Whether `message` needs no answer now: it has its last one, or was cancelled.
    pub(super) fn is_over(&self, thread: &str, message: &str) -> bool {
        self.open_index(thread, |index| index.answered.contains(message))
            .unwrap_or(false)
    }

    /// [`Self::take_back_reminders`], where a reminder left queued is no failure of the caller's.
    pub(super) fn take_back_or_say(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        message: &str,
        to: &str,
    ) {
        if let Err(e) = self.take_back_reminders(bridge, thread, message, to) {
            eprintln!("yoke: a reminder of {message}, which is over, stays queued: {e}");
        }
    }

    /// Takes the reminders of `message`, which needs no answer now, out of its agent's queue, the
    /// latest first. The message's own words are never taken back. One the swarm refuses is left as
    /// it is: it has gone to its agent, and so have those queued before it, or that swarm's kitchen
    /// is too old to take any back.
    fn take_back_reminders(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        message: &str,
        to: &str,
    ) -> Result<()> {
        let events = self.load(thread)?;
        let reminders: Vec<&str> = (events.iter().rev())
            .filter_map(|e| match e {
                Event::AskedAgain {
                    id,
                    resent: false,
                    ticket,
                    ..
                } if id == message => ticket.as_deref(),
                _ => None,
            })
            .collect();
        if reminders.is_empty() {
            return Ok(());
        }
        crate::remote_recovery::running(bridge)?;
        let project = bridge.store().get_project(to)?;
        let k = bridge.kitchen_of(&project)?;
        for ticket in reminders {
            // A move off a usage limit gives it to another agent as a new ticket.
            let ticket = crate::limit_move::ticket_route(bridge.store(), &project.id, ticket)
                .map_or_else(|| ticket.to_string(), |route| route.ticket);
            let args = ["withdraw", ticket.as_str()];
            bridge.kitchen_call_within(&k.host, &k.name, &args, TAKE_BACK_FOR)?;
            crate::report::record(&format!(
                "asking again: took back reminder {ticket} of {message}, which needs no answer now"
            ));
        }
        Ok(())
    }
}

/// Whether nothing `message`'s agent wrote, an answer or a progress note, waits for the next poll to
/// read it into the thread. Replies that can't be looked for may be there.
fn no_reply_waits(
    bridge: &KitchenBridge,
    project: &Project,
    events: &[Event],
    message: &str,
) -> bool {
    bridge
        .poll_replies(project, message)
        .is_ok_and(|mut replies| {
            replies.retain(|reply| !front_desk::never_read(bridge, message, reply));
            new_replies(events, message, replies, 0).is_empty()
        })
}

/// Whether the latest reminder of `message` still waits in its agent's queue, queued or being
/// delivered, or may: a swarm that can't be read doesn't say.
fn reminder_waits(
    bridge: &KitchenBridge,
    project: &Project,
    events: &[Event],
    message: &str,
) -> bool {
    let Some(ticket) = events.iter().rev().find_map(|e| match e {
        Event::AskedAgain {
            id,
            resent: false,
            ticket,
            ..
        } if id == message => ticket.clone(),
        _ => None,
    }) else {
        return false;
    };
    // A move off a usage limit gives it to another agent as a new ticket.
    let ticket = crate::limit_move::ticket_route(bridge.store(), &project.id, &ticket)
        .map_or(ticket, |route| route.ticket);
    let status = bridge
        .kitchen_of(project)
        .and_then(|k| bridge.ticket_status(&k, &ticket));
    match status {
        Ok(status) => matches!(status.as_deref(), Some("queued" | "delivering")),
        Err(_) => true,
    }
}

fn replied_to(events: &[Event], message: &str) -> bool {
    events
        .iter()
        .any(|e| matches!(e, Event::Reply { id, .. } if id == message))
}

#[cfg(test)]
mod tests {
    use super::super::pickup::tests::{idle, Swarm};
    use super::*;
    use crate::store::LOCAL;

    /// The text of each ticket the swarm was sent, oldest first.
    fn tickets(s: &Swarm) -> Vec<String> {
        s.rig
            .calls()
            .into_iter()
            .filter(|c| c[0] == "ticket")
            .map(|c| c.join(" "))
            .collect()
    }

    fn ask(s: &Swarm) -> Result<Event> {
        s.threads.ask_again(
            &s.rig.bridge,
            &s.project.id,
            "m1",
            "Fix the login page",
            None,
        )
    }

    /// How many times the thread records the message as sent: once, however often it is asked again.
    fn sends(thread: &[Event]) -> usize {
        (thread.iter())
            .filter(|e| matches!(e, Event::Sent { id, .. } if id == "m1"))
            .count()
    }

    fn resent(e: &Event) -> bool {
        matches!(e, Event::AskedAgain { resent: true, .. })
    }

    #[test]
    fn a_message_still_in_its_agents_queue_gets_a_reminder_not_a_second_copy() {
        for status in ["queued", "delivering", "delivered", "completed"] {
            let s = Swarm::on(LOCAL);
            s.message("m1", "t0");
            s.says(&[("sous", idle())], &[("t0", "sous", status)]);
            let e = ask(&s).unwrap();
            assert!(!resent(&e), "{status}");
            let sent = tickets(&s);
            assert_eq!(sent.len(), 1, "{status}");
            // Yoke's word about the message, not the person's new ask.
            assert!(sent[0].contains("This message is from Yoke,"), "{status}");
            assert!(
                sent[0].contains("Reminder: msg-m1, sent 60 min ago, is still waiting for your answer. This is that same message, not a new request"),
                "{status}: {}",
                sent[0]
            );
            let thread = s.threads.load(&s.project.id).unwrap();
            assert!(thread.contains(&e), "{status}");
            assert_eq!(sends(&thread), 1, "{status}");
        }
    }

    #[test]
    fn a_message_whose_ticket_failed_or_is_gone_goes_again_under_its_own_id() {
        for status in ["failed", "interrupted", "paused", "missing"] {
            let s = Swarm::on(LOCAL);
            s.message("m1", "t0");
            let paused = serde_json::json!({"paused": "authentication_failed: Please run /login"});
            if status == "missing" {
                s.says(&[("sous", idle())], &[]);
            } else {
                s.says(&[("sous", paused)], &[("t0", "sous", status)]);
            }
            let e = ask(&s).unwrap();
            assert!(resent(&e), "{status}");
            assert!(matches!(&e, Event::AskedAgain { ticket: Some(t), .. } if t == "t1"));
            let sent = tickets(&s);
            assert_eq!(sent.len(), 1, "{status}");
            assert!(sent[0].contains("Fix the login page"), "{status}");
            assert!(!sent[0].contains("Reminder:"), "{status}");
            assert!(!sent[0].contains("This message is from Yoke,"), "{status}");
            // Its words went under the message's own id, so the answer lands on it.
            assert!(sent[0].contains("m1"), "{status}");
            assert_eq!(
                sends(&s.threads.load(&s.project.id).unwrap()),
                1,
                "{status}"
            );
        }
    }

    /// The host's iMessage m1 in the thread, delivered as t0.
    fn imessage(s: &Swarm) {
        let from = FromImessage {
            chat: "c1".into(),
            message: "i1".into(),
            sent: None,
        };
        private_message(s, imessage_text(&from, "Book the clinic"));
    }

    /// The host's message m1 in the thread, delivered as t0.
    fn private_message(s: &Swarm, text: String) {
        s.add(Event::Sent {
            id: "m1".into(),
            at: s.sent,
            text,
            to: s.project.id.clone(),
            label: "AP".into(),
            cook: None,
            context: Some("the quoted form".into()),
            author: Author::default(),
            ticket: Some("t0".into()),
            group_id: None,
            unwatched: false,
        });
    }

    #[test]
    fn asking_again_about_an_imessage_marks_the_swarm_it_goes_to_and_says_it_is_private() {
        for status in ["queued", "failed"] {
            let s = Swarm::on(LOCAL);
            imessage(&s);
            s.says(&[("sous", idle())], &[("t0", "sous", status)]);
            // The swarm the project uses now, which was never handed an iMessage.
            s.rig.kitchen_cases(
                r#"  ls) echo '{"kitchens":[{"id":"i9","name":"k","running":true}]}' ;;"#,
            );
            assert!(s.rig.bridge.config().imessage_swarms.is_empty());
            let e = ask(&s).unwrap();
            assert_eq!(resent(&e), status == "failed");
            assert_eq!(s.rig.bridge.config().imessage_swarms, ["i9"], "{status}");
            let sent = tickets(&s);
            assert_eq!(sent.len(), 1, "{status}");
            // To that swarm by its id alone, with the thread's words, not the window's.
            assert!(sent[0].contains("--kitchen-id i9"), "{status}: {}", sent[0]);
            assert!(sent[0].contains("Book the clinic"), "{status}");
            assert!(sent[0].contains(IMESSAGE_PRIVATE), "{status}");
            assert!(!sent[0].contains("Fix the login page"), "{status}");
            // What it quoted goes again with its words.
            assert_eq!(
                sent[0].contains("the quoted form"),
                status == "failed",
                "{status}"
            );
            // The line that records it stays with the host, as the message does.
            let thread = s.threads.load(&s.project.id).unwrap();
            assert!(host_only(&e, &private_ids(&thread)), "{status}");
            assert!(!host_only(&e, &Default::default()), "{status}");
        }
    }

    #[test]
    fn yokes_own_retry_of_an_imessage_marks_its_swarm_only_when_it_goes() {
        let ls = r#"  ls) echo '{"kitchens":[{"id":"i9","name":"k","running":true}]}' ;;"#;
        // Delivery isn't known, so nothing goes, and that swarm's sessions stay as they were.
        let s = Swarm::on(LOCAL);
        imessage(&s);
        s.says(&[("sous", idle())], &[]);
        s.rig.kitchen_cases(ls);
        assert_eq!(retries(&s, 0, 120), Vec::<u64>::new());
        assert!(s.rig.bridge.config().imessage_swarms.is_empty());
        for status in ["queued", "failed"] {
            let s = Swarm::on(LOCAL);
            imessage(&s);
            s.says(&[("sous", idle())], &[("t0", "sous", status)]);
            s.rig.kitchen_cases(ls);
            assert_eq!(retries(&s, 0, 10), vec![10], "{status}");
            assert_eq!(s.rig.bridge.config().imessage_swarms, ["i9"], "{status}");
            let sent = tickets(&s);
            assert!(sent[0].contains("--kitchen-id i9"), "{status}: {}", sent[0]);
            assert!(sent[0].contains("Book the clinic"), "{status}");
            assert!(sent[0].contains(IMESSAGE_PRIVATE), "{status}");
            let thread = s.threads.load(&s.project.id).unwrap();
            let seen = crate::chat::shown(&thread);
            let line = seen.last().unwrap();
            assert!(matches!(line, Event::AskedAgain { retry: Some(1), .. }));
            assert!(host_only(line, &private_ids(&thread)), "{status}");
        }
    }

    #[test]
    fn an_imessage_sent_again_as_a_maybe_second_copy_stays_private() {
        let s = Swarm::on(LOCAL);
        imessage(&s);
        s.says(&[("sous", idle())], &[("t0", "sous", "paused")]);
        s.rig.kitchen_cases(
            r#"  ls) echo '{"kitchens":[{"id":"i9","name":"k","running":true}]}' ;;"#,
        );
        assert_eq!(retries(&s, 0, 10), vec![10]);
        let sent = tickets(&s);
        assert!(sent[0].contains(MAYBE_SENT), "{}", sent[0]);
        assert!(sent[0].contains("Book the clinic"));
        assert!(sent[0].contains(IMESSAGE_PRIVATE));
        assert!(sent[0].contains("--kitchen-id i9"), "{}", sent[0]);
        assert_eq!(s.rig.bridge.config().imessage_swarms, ["i9"]);
        // The waiting folder is shared with whichever swarm the project uses next.
        assert!(crate::waiting::kept(s.rig.bridge.store().dir(), "m1").is_none());
    }

    #[test]
    fn a_retry_of_an_imessage_held_at_a_prompt_leaves_its_swarm_unmarked() {
        let s = Swarm::on("box");
        imessage(&s);
        s.says(&[("sous", idle())], &[("t0", "sous", "delivered")]);
        s.rig.kitchen_cases(
            r#"  ls) echo '{"kitchens":[{"id":"i9","name":"k","running":true}]}' ;;"#,
        );
        let screen = |lines: &[&str]| {
            let peek = serde_json::json!({"state": "idle", "lines": lines});
            fs::write(s.rig.dir.path().join("peek.json"), peek.to_string()).unwrap();
        };
        screen(&["Do you want to proceed?", "❯ 1. Yes", "  2. No (esc)"]);
        assert_eq!(retries(&s, 0, 120), Vec::<u64>::new());
        assert!(s.rig.bridge.config().imessage_swarms.is_empty());
        screen(&["Ready"]);
        assert_eq!(retries(&s, 150, 150), vec![150]);
        assert_eq!(s.rig.bridge.config().imessage_swarms, ["i9"]);
    }

    #[test]
    fn yokes_own_retry_of_an_imessage_waits_out_a_swarm_that_cant_be_marked() {
        let s = Swarm::on(LOCAL);
        imessage(&s);
        s.says(&[("sous", idle())], &[("t0", "sous", "failed")]);
        s.rig.kitchen_cases("  ls) exit 1 ;;");
        assert_eq!(retries(&s, 0, 120), Vec::<u64>::new());
        assert!(asking(&s, 120).is_empty(), "the window doesn't say it is");
        assert!(ask(&s).is_err(), "asked by hand, it says so");
        s.rig.kitchen_cases(
            r#"  ls) echo '{"kitchens":[{"id":"i9","name":"k","running":true}]}' ;;"#,
        );
        assert_eq!(retries(&s, 150, 150), vec![150]);
        assert_eq!(asking(&s, 151), ["m1"]);
        assert_eq!(s.rig.bridge.config().imessage_swarms, ["i9"]);
    }

    #[test]
    fn a_reminder_of_a_message_that_quotes_an_imessage_still_lets_the_agent_do_what_it_asks() {
        let s = Swarm::on(LOCAL);
        private_message(
            &s,
            format!("{IMESSAGE_QUOTED} {IMESSAGE_QUOTES_PRIVATE} -->\nGo ahead"),
        );
        s.says(&[("sous", idle())], &[("t0", "sous", "queued")]);
        s.rig.kitchen_cases(
            r#"  ls) echo '{"kitchens":[{"id":"i9","name":"k","running":true}]}' ;;"#,
        );
        assert!(!resent(&ask(&s).unwrap()));
        let sent = tickets(&s);
        assert!(sent[0].contains("--kitchen-id i9"), "{}", sent[0]);
        assert!(sent[0].contains("Go ahead"));
        assert!(sent[0].contains(IMESSAGE_QUOTES_PRIVATE));
        assert!(!sent[0].contains(IMESSAGE_PRIVATE));
    }

    #[test]
    fn an_imessage_isnt_asked_about_again_in_a_swarm_that_cant_be_marked() {
        let s = Swarm::on(LOCAL);
        imessage(&s);
        s.says(&[("sous", idle())], &[("t0", "sous", "failed")]);
        s.rig.kitchen_cases(r#"  ls) echo '{"kitchens":[]}' ;;"#);
        assert!(ask(&s).is_err());
        assert!(tickets(&s).is_empty());
    }

    #[test]
    fn a_swarm_that_cannot_be_read_counts_as_not_knowing_so_the_words_go_again() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.unreadable(true);
        let e = ask(&s).unwrap();
        assert!(resent(&e));
    }

    #[test]
    fn a_message_its_agent_has_replied_on_gets_a_reminder_without_asking_the_swarm() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.add(Event::Reply {
            id: "m1".into(),
            at: s.sent + 1000,
            file: "m1.1.md".into(),
            seq: Some(1),
            is_final: false,
            text: "Looking into it".into(),
            from: None,
        });
        s.unreadable(true);
        let e = ask(&s).unwrap();
        assert!(!resent(&e));
        assert!(!s.rig.calls().iter().any(|c| c[0] == "status"));
    }

    #[test]
    fn after_its_words_go_again_the_next_ask_looks_at_the_new_ticket() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.says(&[("sous", idle())], &[("t0", "sous", "failed")]);
        assert!(resent(&ask(&s).unwrap()));
        // t1 is the ticket the words went again with; the swarm now has it queued.
        s.says(
            &[("sous", idle())],
            &[("t0", "sous", "failed"), ("t1", "sous", "queued")],
        );
        assert!(!resent(&ask(&s).unwrap()));
    }

    #[test]
    fn only_the_hosts_open_messages_are_asked_again() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.add(Event::Reply {
            id: "m1".into(),
            at: s.sent + 1000,
            file: "m1.md".into(),
            seq: None,
            is_final: true,
            text: "Done".into(),
            from: None,
        });
        assert!(ask(&s).is_err());
        assert!(tickets(&s).is_empty());

        let s = Swarm::on(LOCAL);
        s.add(Event::Sent {
            id: "m1".into(),
            at: s.sent,
            text: "Fix the login page".into(),
            to: s.project.id.clone(),
            label: "AP".into(),
            cook: None,
            context: None,
            author: Author::guest("g1", "Sam"),
            ticket: Some("t0".into()),
            group_id: None,
            unwatched: false,
        });
        assert!(ask(&s).is_err());
        assert!(tickets(&s).is_empty());
    }

    const MINUTE: u64 = 60_000;

    /// The swarm says the message's ticket, and the one each retry went with, failed to an agent
    /// that is free to take them again.
    fn failed(s: &Swarm) {
        s.says(
            &[("sous", idle())],
            &[("t0", "sous", "failed"), ("t1", "sous", "failed")],
        );
    }

    /// Looks for Yoke's own retries at each of `at`, in seconds after `m1` was sent, returning
    /// the second of each ticket that went.
    fn went(s: &Swarm, at: impl IntoIterator<Item = u64>) -> Vec<u64> {
        s.threads.ask_again_on_its_own();
        let mut went = Vec::new();
        for second in at {
            let before = tickets(s).len();
            let now = s.sent + second * 1000;
            (s.threads).retry_unanswered(&s.rig.bridge, &s.project.id, &HashSet::new(), now);
            went.extend((before..tickets(s).len()).map(|_| second));
        }
        went
    }

    /// `went`, looking every 10 seconds from `from` to `to`.
    fn retries(s: &Swarm, from: u64, to: u64) -> Vec<u64> {
        went(s, (from..=to).step_by(10))
    }

    /// The retry number of each line Yoke recorded for `m1` on its own, oldest first.
    fn retry_lines(s: &Swarm) -> Vec<u8> {
        (s.threads.load(&s.project.id).unwrap().iter())
            .filter_map(|e| match e {
                Event::AskedAgain {
                    id,
                    retry: Some(n),
                    author,
                    ..
                } if id == "m1" => {
                    assert_eq!((author.role, author.name.as_str()), (Role::Notice, "Yoke"));
                    Some(*n)
                }
                _ => None,
            })
            .collect()
    }

    /// Leaves the reply file `file` holding `text` where `m1`'s agent writes them, while the swarm
    /// answers its next status read.
    fn replies_at_status(s: &Swarm, file: &str, text: &str) {
        let dir = s.rig.dir.path();
        let to = dir.join(".yoke/replies");
        fs::create_dir_all(&to).unwrap();
        let hook = format!("printf '%s' '{text}' > '{}'", to.join(file).display());
        fs::write(dir.join("on-status"), hook).unwrap();
    }

    #[test]
    fn a_reply_that_lands_after_a_retrys_check_stops_it() {
        // An answer or a progress note, before its words would go again or a reminder.
        for (host, status, file) in [
            (LOCAL, "failed", "m1.md"),
            (LOCAL, "delivered", "m1.md"),
            (LOCAL, "failed", "m1.1.md"),
            ("box", "failed", "m1.md"),
            ("box", "delivered", "m1.md"),
        ] {
            let case = format!("{host} {status} {file}");
            let s = Swarm::on(host);
            s.message("m1", "t0");
            s.says(&[("sous", idle())], &[("t0", "sous", status)]);
            replies_at_status(&s, file, "Done.");
            assert_eq!(went(&s, [10]), Vec::<u64>::new(), "{case}");
            assert_eq!(retry_lines(&s), Vec::<u8>::new(), "{case}");
            // Left for the poll, which records it.
            fs::write(s.rig.dir.path().join("on-status"), "").unwrap();
            s.threads.poll(&s.rig.bridge, &s.project.id).unwrap();
            let thread = s.threads.load(&s.project.id).unwrap();
            let read = |e: &Event| matches!(e, Event::Reply { id, text, .. } if id == "m1" && text == "Done.");
            assert_eq!(thread.iter().filter(|e| read(e)).count(), 1, "{case}");
        }
    }

    #[test]
    fn a_progress_note_already_in_the_thread_doesnt_stop_a_retry() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.says(&[("sous", idle())], &[("t0", "sous", "delivered")]);
        s.add(Event::Reply {
            id: "m1".into(),
            at: s.sent,
            file: "m1.1.md".into(),
            seq: Some(1),
            is_final: false,
            text: "On it.".into(),
            from: None,
        });
        // Its file wasn't moved aside.
        let to = s.rig.dir.path().join(".yoke/replies");
        fs::create_dir_all(&to).unwrap();
        fs::write(to.join("m1.1.md"), "On it.").unwrap();
        assert_eq!(went(&s, [10]), vec![10]);
    }

    #[test]
    fn a_retry_waits_while_its_replies_cant_be_looked_for() {
        let s = Swarm::on("box");
        s.message("m1", "t0");
        s.says(&[("sous", idle())], &[("t0", "sous", "failed")]);
        let dir = s.rig.dir.path();
        let (ssh, real) = (dir.join("ssh"), dir.join("ssh-real"));
        fs::rename(&ssh, &real).unwrap();
        let script = format!(
            "#!/bin/sh\ns=$(cat)\ncase \"$s\" in *YOKE-FILE*) exit 255 ;; esac\nprintf '%s\\n' \"$s\" | {} \"$@\"\n",
            real.display()
        );
        fs::write(&ssh, script).unwrap();
        fs::set_permissions(&ssh, fs::metadata(&real).unwrap().permissions()).unwrap();
        assert_eq!(went(&s, [10]), Vec::<u64>::new());
        // A person's Ask again doesn't.
        ask(&s).unwrap();
        assert_eq!(tickets(&s).len(), 1);
    }

    #[test]
    fn a_second_request_to_hand_on_a_refused_message_doesnt_hold_its_retries_for_good() {
        let s = Swarm::on(LOCAL);
        let id = crate::store::new_id();
        s.message(&id, "t0");
        let has = ["t0", "t1", "t2", "t3"].map(|t| (t, "sous", "delivered"));
        s.says(&[("sous", idle())], &has);
        // The short status, which lists who could take it.
        s.rig.kitchen_cases(
            r#"  status) case "$*" in *--full*) exit 99 ;; esac; echo '{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle","active":null}]}' ;;"#,
        );
        let to = s.rig.dir.path().join(".yoke/replies");
        fs::create_dir_all(&to).unwrap();
        let hand_on = |n: u8| {
            let text = format!("{}{{\"helper\":\"researcher\"}}", front_desk::HANDOFF);
            fs::write(to.join(format!("{id}.{n}.md")), text).unwrap();
        };
        // The poll will read the first one, and refuse it: there is no researcher.
        hand_on(1);
        assert_eq!(went(&s, [10]), Vec::<u64>::new());
        s.threads.poll(&s.rig.bridge, &s.project.id).unwrap();
        assert!(!to.join(format!("{id}.1.md")).exists());
        // Written again, as if Yoke quit before its receipt reached the thread, it is still read.
        let thread = s.threads.path(&s.project.id);
        let all = fs::read_to_string(&thread).unwrap();
        let unread: String = (all.split_inclusive('\n').filter(|l| !l.contains(".1.md"))).collect();
        assert_ne!(unread, all);
        fs::write(&thread, unread).unwrap();
        hand_on(1);
        assert_eq!(went(&s, [3650]), Vec::<u64>::new());
        s.threads.poll(&s.rig.bridge, &s.project.id).unwrap();
        assert!(!to.join(format!("{id}.1.md")).exists());
        hand_on(2);
        s.threads.poll(&s.rig.bridge, &s.project.id).unwrap();
        assert!(to.join(format!("{id}.2.md")).exists());
        // The poll made a retry of its own, an hour after the message.
        assert_eq!(went(&s, [3700]), vec![3700]);
    }

    #[test]
    fn a_retry_held_back_for_a_reply_goes_once_none_waits() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.says(&[("sous", idle())], &[("t0", "sous", "failed")]);
        replies_at_status(&s, "m1.md", "Done.");
        assert_eq!(went(&s, [10]), Vec::<u64>::new());
        fs::write(s.rig.dir.path().join("on-status"), "").unwrap();
        fs::remove_file(s.rig.dir.path().join(".yoke/replies/m1.md")).unwrap();
        assert_eq!(went(&s, [20, 40]), vec![40]);
    }

    #[test]
    fn an_imessages_retry_held_back_for_a_reply_goes_private_once_none_waits() {
        let s = Swarm::on(LOCAL);
        imessage(&s);
        s.says(&[("sous", idle())], &[("t0", "sous", "failed")]);
        s.rig.kitchen_cases(
            r#"  ls) echo '{"kitchens":[{"id":"i9","name":"k","running":true}]}' ;;"#,
        );
        replies_at_status(&s, "m1.md", "Booked.");
        assert_eq!(went(&s, [10]), Vec::<u64>::new());
        assert!(tickets(&s).is_empty());
        // The swarm was settled before the last look for a reply, so it is marked though nothing went.
        assert_eq!(s.rig.bridge.config().imessage_swarms, ["i9"]);
        fs::write(s.rig.dir.path().join("on-status"), "").unwrap();
        fs::remove_file(s.rig.dir.path().join(".yoke/replies/m1.md")).unwrap();
        assert_eq!(went(&s, [20, 40]), vec![40]);
        let sent = tickets(&s);
        assert_eq!(sent.len(), 1);
        assert!(sent[0].contains("--kitchen-id i9"), "{}", sent[0]);
        assert!(sent[0].contains(IMESSAGE_PRIVATE));
    }

    #[test]
    fn an_unanswered_message_is_asked_for_again_at_gaps_doubling_from_10_seconds_for_a_day() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        // The swarm says each delivery failed, so each retry sends its words again.
        failed(&s);
        let due = [
            10, 30, 70, 150, 310, 630, 1270, 2550, 5110, 10230, 20470, 40950, 81910,
        ];
        // Just before each is due, when it is, and well past the last.
        let looks = due.iter().flat_map(|at| [at - 1, *at]);
        assert_eq!(went(&s, looks.chain([86_399, 86_401, 200_000])), due);
        assert_eq!(retry_lines(&s), (1..=13).collect::<Vec<u8>>());
        assert!(tickets(&s).iter().all(|t| t.contains("Fix the login page")));
        assert_eq!(sends(&s.threads.load(&s.project.id).unwrap()), 1);
    }

    #[test]
    fn only_a_process_told_to_asks_again_on_its_own() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        let now = s.sent + 5 * MINUTE;
        (s.threads).retry_unanswered(&s.rig.bridge, &s.project.id, &HashSet::new(), now);
        assert!(tickets(&s).is_empty());
        assert_eq!(retries(&s, 300, 300), vec![300]);
    }

    #[test]
    fn an_answer_stops_the_retries() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        assert_eq!(retries(&s, 0, 40), vec![10, 30]);
        s.add(Event::Reply {
            id: "m1".into(),
            at: s.sent + 40_000,
            file: "m1.md".into(),
            seq: None,
            is_final: true,
            text: "Done".into(),
            from: None,
        });
        assert_eq!(retries(&s, 40, 7200), Vec::<u64>::new());
    }

    #[test]
    fn a_cancel_an_interrupt_or_stop_ends_them() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        s.add(Event::Cancelled {
            id: "m1".into(),
            at: s.sent + 5_000,
            deleted: false,
        });
        assert_eq!(retries(&s, 0, 7200), Vec::<u64>::new());

        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        assert_eq!(retries(&s, 0, 20), vec![10]);
        s.add(Event::Interrupted {
            id: "i1".into(),
            at: s.sent + 25_000,
            to: s.project.id.clone(),
            label: "AP".into(),
            cook: "sous".into(),
            author: Author::default(),
        });
        assert_eq!(retries(&s, 30, 7200), Vec::<u64>::new());

        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        let stop = s.rig.bridge.store().dir().join(crate::stop::FILE);
        fs::write(&stop, "{}").unwrap();
        assert_eq!(retries(&s, 0, 7200), Vec::<u64>::new());
    }

    /// The tickets the swarm was asked to take back, in order.
    fn withdrawn(s: &Swarm) -> Vec<String> {
        (s.rig.calls().into_iter())
            .filter(|c| c[0] == "withdraw")
            .map(|c| c.last().unwrap().clone())
            .collect()
    }

    /// Leaves `m1`'s reply file `file`, and polls the thread for it.
    fn poll_with(s: &Swarm, file: &str) -> Polled {
        let to = s.rig.dir.path().join(".yoke/replies");
        fs::create_dir_all(&to).unwrap();
        fs::write(to.join(file), "Done.").unwrap();
        s.threads.poll(&s.rig.bridge, &s.project.id).unwrap()
    }

    const TAKEN_BACK: &str = r#"  withdraw) echo '{"withdrawn":"t1","cook":"sous"}' ;;"#;

    /// `m1`, which its agent took up, reminded of once as t1, which waits in the queue.
    fn reminded(host: &str) -> Swarm {
        let s = Swarm::on(host);
        s.message("m1", "t0");
        s.says(&[("sous", idle())], &[("t0", "sous", "delivered")]);
        assert_eq!(retries(&s, 0, 10), vec![10]);
        assert!(tickets(&s)[0].contains("Reminder: msg-m1"));
        s.says(
            &[("sous", idle())],
            &[("t0", "sous", "delivered"), ("t1", "sous", "queued")],
        );
        s
    }

    #[test]
    fn an_answer_takes_back_the_reminder_still_waiting_in_the_queue() {
        for host in [LOCAL, "box"] {
            let s = reminded(host);
            s.rig.kitchen_cases(TAKEN_BACK);
            // A progress note is no answer, so the reminder goes out as before.
            poll_with(&s, "m1.1.md");
            assert_eq!(withdrawn(&s), Vec::<String>::new(), "{host}");
            poll_with(&s, "m1.md");
            assert_eq!(withdrawn(&s), ["t1"], "{host}");
            // Once, however often its answer is looked for again.
            s.threads.poll(&s.rig.bridge, &s.project.id).unwrap();
            (s.threads.publish_held(&s.rig.bridge, &s.project.id, "m1")).unwrap();
            assert_eq!(withdrawn(&s), ["t1"], "{host}");
        }
    }

    #[test]
    fn a_reminder_of_an_unanswered_message_is_left_in_the_queue() {
        let s = reminded(LOCAL);
        s.rig.kitchen_cases(TAKEN_BACK);
        // Another message's answer says nothing about this one.
        s.message("m2", "t9");
        poll_with(&s, "m2.md");
        assert_eq!(withdrawn(&s), Vec::<String>::new());
        assert_eq!(tickets(&s).len(), 1);
    }

    #[test]
    fn a_reminder_the_swarm_wont_take_back_is_left_and_the_answer_still_shows() {
        for refusal in [
            "error: unrecognized subcommand 'withdraw'",
            "ERR_KITCHEN UNSUPPORTED: this kitchen doesn't know the request op \"withdraw\".",
            "ERR_KITCHEN ticket t1 has already gone to sous, so it can't be withdrawn",
        ] {
            let s = reminded(LOCAL);
            fs::write(s.rig.dir.path().join("refusal"), refusal).unwrap();
            let file = s.rig.dir.path().join("refusal");
            s.rig.kitchen_cases(&format!(
                "  withdraw) cat '{}' >&2; exit 2 ;;",
                file.display()
            ));
            let polled = poll_with(&s, "m1.md");
            assert!(polled.errors.is_empty(), "{refusal}");
            assert!(front_desk::ended(&polled.events, "m1"), "{refusal}");
            s.threads.poll(&s.rig.bridge, &s.project.id).unwrap();
            assert_eq!(withdrawn(&s), ["t1"], "{refusal}");
        }
    }

    #[test]
    fn a_reminder_still_being_sent_when_the_answer_is_recorded_is_taken_back() {
        for own in [true, false] {
            let s = Swarm::on(LOCAL);
            s.message("m1", "t0");
            s.says(&[("sous", idle())], &[("t0", "sous", "delivered")]);
            let dir = s.rig.dir.path().display().to_string();
            // Sending it takes until the test has recorded the answer.
            s.rig.kitchen_cases(&format!(
                "  ticket) touch {dir}/sending; while [ ! -e {dir}/answered ]; do sleep 0.02; done; exit 99 ;;\n{TAKEN_BACK}"
            ));
            std::thread::scope(|scope| {
                scope.spawn(|| {
                    if own {
                        assert_eq!(went(&s, [10]), vec![10]);
                    } else {
                        ask(&s).unwrap();
                    }
                });
                let sending = s.rig.dir.path().join("sending");
                let give_up = std::time::Instant::now() + std::time::Duration::from_secs(20);
                while !sending.exists() && std::time::Instant::now() < give_up {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                let shown = sending.exists();
                poll_with(&s, "m1.md");
                fs::write(s.rig.dir.path().join("answered"), "").unwrap();
                assert!(shown);
            });
            assert_eq!(withdrawn(&s), ["t1"], "{own}");
        }
    }

    #[test]
    fn words_that_went_again_are_never_taken_back() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        assert_eq!(retries(&s, 0, 10), vec![10]);
        s.rig.kitchen_cases(TAKEN_BACK);
        poll_with(&s, "m1.md");
        assert_eq!(withdrawn(&s), Vec::<String>::new());
    }

    #[test]
    fn a_reminder_moved_to_another_agent_is_taken_back_there() {
        let s = reminded(LOCAL);
        fs::write(
            s.rig.bridge.store().dir().join("limit-move-tickets.json"),
            serde_json::json!({&s.project.id: {"t1": {"ticket": "t5", "cook": "basil", "at": 1}}})
                .to_string(),
        )
        .unwrap();
        s.rig.kitchen_cases(TAKEN_BACK);
        poll_with(&s, "m1.md");
        assert_eq!(withdrawn(&s), ["t5"]);
    }

    #[test]
    fn every_reminder_still_waiting_is_taken_back_the_latest_first() {
        let s = reminded(LOCAL);
        // The person's own Ask again doesn't wait for the first to leave the queue.
        let line = |ticket: &str| Event::AskedAgain {
            id: "m1".into(),
            at: s.sent + 20_000,
            resent: false,
            ticket: Some(ticket.into()),
            retry: None,
            author: Author::default(),
        };
        s.add(line("t2"));
        s.add(line("t3"));
        // t2 has gone to its agent, so t1, queued before it, has too.
        s.rig.kitchen_cases(
            r#"  withdraw) case "$*" in *t2) echo "ERR_KITCHEN ticket t2 has already gone to sous, so it can't be withdrawn" >&2; exit 1 ;; *) echo '{}' ;; esac ;;"#,
        );
        poll_with(&s, "m1.md");
        assert_eq!(withdrawn(&s), ["t3", "t2"]);
    }

    #[test]
    fn nothing_is_taken_back_while_everything_is_stopped() {
        let s = reminded(LOCAL);
        s.rig.kitchen_cases(TAKEN_BACK);
        let stop = s.rig.bridge.store().dir().join(crate::stop::FILE);
        fs::write(&stop, "{}").unwrap();
        poll_with(&s, "m1.md");
        assert_eq!(withdrawn(&s), Vec::<String>::new());
    }

    #[test]
    fn a_second_reminder_waits_until_the_first_has_left_the_queue() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.says(&[("sous", idle())], &[("t0", "sous", "delivered")]);
        assert_eq!(retries(&s, 0, 10), vec![10]);
        assert!(tickets(&s)[0].contains("Reminder: msg-m1, sent 10 s ago,"));
        // The reminder went as t1, still queued when the next retry falls due.
        s.says(
            &[("sous", idle())],
            &[("t0", "sous", "delivered"), ("t1", "sous", "queued")],
        );
        assert_eq!(retries(&s, 20, 300), Vec::<u64>::new());
        s.says(
            &[("sous", idle())],
            &[("t0", "sous", "delivered"), ("t1", "sous", "completed")],
        );
        assert_eq!(retries(&s, 330, 340), vec![330]);
        assert_eq!(retry_lines(&s), vec![1, 2]);
    }

    /// The messages the window is told Yoke still asks about, `second` seconds after `m1` was sent.
    fn asking(s: &Swarm, second: u64) -> Vec<String> {
        let now = s.sent + second * 1000;
        s.threads.still_asking(&s.rig.bridge, &s.project.id, now).0
    }

    /// Those of them the window is told wait for their agent's prompt.
    fn at_prompt(s: &Swarm, second: u64) -> Vec<String> {
        let now = s.sent + second * 1000;
        s.threads.still_asking(&s.rig.bridge, &s.project.id, now).1
    }

    #[test]
    fn a_message_whose_reminder_waits_behind_a_busy_agents_work_is_still_being_asked_about() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.says(
            &[("sous", serde_json::json!({"busy": true}))],
            &[("t0", "sous", "completed"), ("t1", "sous", "queued")],
        );
        assert_eq!(retries(&s, 0, 7200), vec![10]);
        assert_eq!(asking(&s, 7200), ["m1"]);
        // Nothing goes, so nothing is still being asked about, while everything is stopped.
        let stop = s.rig.bridge.store().dir().join(crate::stop::FILE);
        fs::write(&stop, "{}").unwrap();
        assert!(asking(&s, 7200).is_empty());
        fs::remove_file(&stop).unwrap();
        assert_eq!(asking(&s, 7200), ["m1"]);
        s.add(Event::Reply {
            id: "m1".into(),
            at: s.sent + 7_200_000,
            file: "m1.md".into(),
            seq: None,
            is_final: true,
            text: "Done".into(),
            from: None,
        });
        assert!(asking(&s, 7201).is_empty());
    }

    #[test]
    fn a_message_is_still_being_asked_about_until_the_last_retry_went() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        assert!(asking(&s, 0).is_empty(), "this process sends no retries");
        went(
            &s,
            [
                10, 30, 70, 150, 310, 630, 1270, 2550, 5110, 10230, 20470, 40950,
            ],
        );
        assert_eq!(asking(&s, 81_909), ["m1"]);
        assert_eq!(went(&s, [81_910]), [81_910]);
        assert!(asking(&s, 81_911).is_empty());
    }

    #[test]
    fn a_message_yoke_cannot_ask_about_by_itself_is_left_to_the_person_until_it_can() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        // Its ticket is gone: it may have arrived or not.
        s.says(&[("sous", idle())], &[]);
        assert_eq!(retries(&s, 0, 600), Vec::<u64>::new());
        assert!(asking(&s, 600).is_empty());
        failed(&s);
        assert_eq!(retries(&s, 630, 640), vec![630]);
        assert_eq!(asking(&s, 640), ["m1"]);
    }

    #[test]
    fn between_retries_far_apart_yoke_still_notices_that_it_cannot_go_on() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        assert_eq!(went(&s, [10, 30, 70, 150, 310, 630, 1270, 2550]).len(), 8);
        // The next is due at 5110 s. Its agent leaves meanwhile.
        s.says(&[], &[("t1", "sous", "failed")]);
        assert_eq!(went(&s, [2849]), Vec::<u64>::new());
        assert_eq!(asking(&s, 2849), ["m1"]);
        assert_eq!(went(&s, [2850]), Vec::<u64>::new());
        assert!(asking(&s, 2850).is_empty());
        // Back, with the message taken up: looking sends no reminder early.
        s.says(&[("sous", idle())], &[("t1", "sous", "completed")]);
        assert_eq!(went(&s, [3150]), Vec::<u64>::new());
        assert_eq!(asking(&s, 3150), ["m1"]);
    }

    #[test]
    fn between_retries_far_apart_an_answered_prompt_is_noticed_within_half_a_minute() {
        let s = Swarm::on("box");
        s.message("m1", "t0");
        let screen = |lines: &[&str]| {
            let peek = serde_json::json!({"state": "idle", "lines": lines});
            fs::write(s.rig.dir.path().join("peek.json"), peek.to_string()).unwrap();
        };
        screen(&["Ready"]);
        s.says(
            &[("sous", idle())],
            &[("t0", "sous", "delivered"), ("t1", "sous", "completed")],
        );
        assert_eq!(went(&s, [10, 30, 70, 150, 310, 630, 1270, 2550]).len(), 8);
        // The next is due at 5110 s.
        screen(&[
            "Do you want to proceed?",
            "❯ 1. Yes",
            "  2. No, and tell Claude what to do differently (esc)",
        ]);
        assert_eq!(went(&s, [2850]), Vec::<u64>::new());
        assert_eq!(at_prompt(&s, 2850), ["m1"]);
        screen(&["Ready"]);
        assert_eq!(went(&s, [2880]), Vec::<u64>::new());
        assert!(at_prompt(&s, 2880).is_empty());
        assert_eq!(asking(&s, 2880), ["m1"]);
    }

    #[test]
    fn one_poll_looks_at_only_a_few_of_the_messages_left_waiting() {
        let s = Swarm::on(LOCAL);
        for id in ["m1", "m2", "m3"] {
            s.message(id, "t0");
            s.add(Event::AskedAgain {
                id: id.into(),
                at: s.sent + 1000,
                resent: false,
                ticket: None,
                retry: Some(9),
                author: yoke(),
            });
        }
        s.says(&[("sous", idle())], &[]);
        went(&s, [400]);
        assert_eq!(asking(&s, 400), ["m3"]);
        went(&s, [403]);
        assert!(asking(&s, 403).is_empty());
    }

    #[test]
    fn a_reply_poll_names_the_messages_still_being_asked_about() {
        let mut s = Swarm::on(LOCAL);
        s.sent = now_ms() - 60_000;
        s.message("m1", "t0");
        s.says(&[("sous", idle())], &[("t0", "sous", "completed")]);
        let named =
            |s: &Swarm| (s.threads.poll(&s.rig.bridge, &s.project.id).unwrap()).still_asking;
        assert!(named(&s).is_empty());
        s.threads.ask_again_on_its_own();
        assert_eq!(named(&s), ["m1"]);
        // Also while another poll of the thread runs.
        s.threads
            .polling
            .lock()
            .unwrap()
            .insert(s.project.id.clone());
        assert_eq!(named(&s), ["m1"]);
    }

    #[test]
    fn a_message_whose_retries_keep_failing_to_send_is_left_to_the_person() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        let fails = s.rig.dir.path().join("ticket-fails");
        fs::write(&fails, "refused").unwrap();
        went(&s, [10, 30]);
        assert_eq!(asking(&s, 30), ["m1"]);
        went(&s, [70]);
        assert!(asking(&s, 70).is_empty());
        fs::remove_file(&fails).unwrap();
        assert_eq!(went(&s, [150]), [150]);
        assert_eq!(asking(&s, 150), ["m1"]);
    }

    #[test]
    fn a_message_that_joined_one_whose_ticket_was_paused_is_left_to_the_person() {
        for (status, still) in [("queued", true), ("paused", false)] {
            let s = Swarm::on(LOCAL);
            s.message("m1", "t0");
            s.says(&[("sous", idle())], &[("t0", "sous", status)]);
            crate::waiting::keep(
                s.rig.bridge.store().dir(),
                crate::waiting::Entry {
                    id: "m1".into(),
                    thread: s.project.id.clone(),
                    project: s.project.id.clone(),
                    agent: "sous".into(),
                    ticket: "t0".into(),
                    at: s.sent,
                    body: "Fix the login page".into(),
                    resent: false,
                    first: false,
                    copy: crate::waiting::Copied::No,
                    maybe_sent: false,
                },
            )
            .unwrap();
            assert_eq!(retries(&s, 0, 600), Vec::<u64>::new());
            assert_eq!(!asking(&s, 600).is_empty(), still, "{status}");
        }
    }

    #[test]
    fn a_reminder_waits_behind_one_moved_to_another_agent_and_while_the_swarm_cant_be_read() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.says(&[("sous", idle())], &[("t0", "sous", "delivered")]);
        assert_eq!(retries(&s, 0, 10), vec![10]);
        // A move off a usage limit put the reminder, t1, in another agent's queue as t5.
        fs::write(
            s.rig.bridge.store().dir().join("limit-move-tickets.json"),
            serde_json::json!({&s.project.id: {"t1": {"ticket": "t5", "cook": "basil", "at": 1}}})
                .to_string(),
        )
        .unwrap();
        let queued = |status: &str| {
            s.says(
                &[("sous", idle()), ("basil", idle())],
                &[
                    ("t0", "sous", "delivered"),
                    ("t1", "sous", "interrupted"),
                    ("t5", "basil", status),
                ],
            )
        };
        queued("queued");
        assert_eq!(retries(&s, 40, 80), Vec::<u64>::new());
        queued("completed");
        // A progress note shows its agent has it without a read, but not whether t5 still waits.
        s.add(Event::Reply {
            id: "m1".into(),
            at: s.sent + 85_000,
            file: "m1.1.md".into(),
            seq: Some(1),
            is_final: false,
            from: None,
            text: "Looking into it".into(),
        });
        s.unreadable(true);
        assert_eq!(retries(&s, 110, 140), Vec::<u64>::new());
        s.unreadable(false);
        assert_eq!(retries(&s, 170, 170), vec![170]);
    }

    #[test]
    fn words_the_waiting_list_sent_again_are_reminded_of_not_sent_once_more() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        joined(&s);
        let settle = |minute: u64| {
            let at = s.sent + minute * 60_000;
            (s.threads).settle_waiting(&s.rig.bridge, &s.project.id, &HashSet::new(), at);
        };
        settle(1);
        settle(2);
        assert_eq!(tickets(&s).len(), 1);
        // The lead took that copy, and the list lets go of it. The thread knows it went as t1.
        s.says(
            &[("sous", idle())],
            &[("t0", "sous", "failed"), ("t1", "sous", "completed")],
        );
        settle(3);
        settle(5);
        let thread = s.threads.load(&s.project.id).unwrap();
        assert_eq!(ticket_of(&thread, "m1"), Some("t1"));
        assert_eq!(retries(&s, 300, 300), vec![300]);
        assert!(tickets(&s)[1].contains("Reminder: msg-m1"));
    }

    /// `m1` is with the waiting list, having joined the queued ticket t0.
    fn joined(s: &Swarm) {
        crate::waiting::keep(
            s.rig.bridge.store().dir(),
            crate::waiting::Entry {
                id: "m1".into(),
                thread: s.project.id.clone(),
                project: s.project.id.clone(),
                agent: "sous".into(),
                ticket: "t0".into(),
                at: s.sent,
                body: "Fix the login page".into(),
                resent: false,
                first: false,
                copy: crate::waiting::Copied::No,
                maybe_sent: false,
            },
        )
        .unwrap();
    }

    #[test]
    fn a_first_message_with_a_copy_waiting_is_still_asked_again() {
        let ask = |copy: bool| {
            let s = Swarm::on(LOCAL);
            s.message("m1", "t0");
            failed(&s);
            if copy {
                crate::waiting::keep(
                    s.rig.bridge.store().dir(),
                    crate::waiting::Entry {
                        id: "m1".into(),
                        thread: s.project.id.clone(),
                        project: s.project.id.clone(),
                        agent: "sous".into(),
                        ticket: "t0".into(),
                        at: s.sent,
                        body: "Fix the login page".into(),
                        resent: false,
                        first: true,
                        copy: crate::waiting::Copied::No,
                        maybe_sent: false,
                    },
                )
                .unwrap();
            }
            retries(&s, 0, 120)
        };
        assert!(!ask(false).is_empty());
        assert_eq!(ask(true), ask(false));
    }

    #[test]
    fn a_message_that_joined_a_queued_one_is_left_to_the_waiting_list() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        joined(&s);
        assert_eq!(retries(&s, 0, 7200), Vec::<u64>::new());
    }

    #[test]
    fn asking_again_by_hand_starts_the_gaps_over_for_another_day() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        assert_eq!(retries(&s, 0, 100), vec![10, 30, 70]);
        let by_hand = |second: u64| {
            s.add(Event::AskedAgain {
                id: "m1".into(),
                at: s.sent + second * 1000,
                resent: true,
                ticket: Some("t1".into()),
                retry: None,
                author: Author::default(),
            })
        };
        by_hand(100);
        assert_eq!(retries(&s, 100, 180), vec![110, 130, 170]);
        assert_eq!(retry_lines(&s), vec![1, 2, 3, 1, 2, 3]);
        // Also after a day, when Yoke's own have ended.
        by_hand(100_000);
        assert_eq!(retries(&s, 100_000, 100_040), vec![100_010, 100_030]);
    }

    #[test]
    fn a_message_asked_again_waits_afresh_from_then() {
        let now = now_ms();
        let old = now - POLL_FOR_MS - 1000;
        let sent = Event::Sent {
            id: "m1".into(),
            at: old,
            text: "Fix the login page".into(),
            to: "p".into(),
            label: "AP".into(),
            cook: None,
            context: None,
            author: Author::default(),
            ticket: Some("t0".into()),
            group_id: None,
            unwatched: false,
        };
        assert!(open_messages(std::slice::from_ref(&sent), now).is_empty());
        let again = Event::AskedAgain {
            id: "m1".into(),
            at: now - 1000,
            resent: false,
            ticket: Some("t9".into()),
            retry: None,
            author: Author::default(),
        };
        assert_eq!(
            open_messages(&[sent, again], now),
            vec![("m1".to_string(), "p".to_string())]
        );
    }

    #[test]
    fn delivery_that_isnt_known_is_never_sent_again_on_its_own() {
        // The swarm has no record of the ticket: it may still have arrived.
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.says(&[("sous", idle())], &[]);
        assert_eq!(retries(&s, 0, 7200), Vec::<u64>::new());
        // A person asking again still sends the words.
        assert!(resent(&ask(&s).unwrap()));

        // The swarm can't be read.
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.unreadable(true);
        assert_eq!(retries(&s, 0, 7200), Vec::<u64>::new());
    }

    #[test]
    fn a_retry_that_fails_to_send_is_tried_again_at_doubling_gaps_until_one_goes() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        let fails = s.rig.dir.path().join("ticket-fails");
        // Refused before it was queued, so it can't have arrived: the plain words go again.
        fs::write(&fails, "ERR_KITCHEN unknown cook sous").unwrap();
        assert_eq!(retries(&s, 0, 100), vec![10, 30, 70]);
        assert_eq!(retry_lines(&s), Vec::<u8>::new());
        fs::remove_file(&fails).unwrap();
        assert_eq!(retries(&s, 110, 150), vec![150]);
        assert_eq!(retry_lines(&s), vec![1]);
        assert!(tickets(&s).iter().all(|t| !t.contains(MAYBE_SENT)));
    }

    #[test]
    fn asking_by_hand_ends_the_wait_after_failed_sends() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        let fails = s.rig.dir.path().join("ticket-fails");
        fs::write(&fails, "ERR_KITCHEN unknown cook sous").unwrap();
        // The next try would come at 5110; the press is an hour after the message, as is now.
        assert_eq!(retries(&s, 0, 3590).last(), Some(&2550));
        fs::remove_file(&fails).unwrap();
        ask(&s).unwrap();
        assert_eq!(retries(&s, 3620, 3620), vec![3620]);
    }

    #[test]
    fn words_that_may_have_arrived_say_so_each_time_they_go_again() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        let fails = s.rig.dir.path().join("ticket-fails");
        fs::write(&fails, "timed out").unwrap();
        assert_eq!(retries(&s, 0, 20), vec![10]);
        fs::remove_file(&fails).unwrap();
        assert_eq!(retries(&s, 30, 50), vec![30, 50]);
        let sent = tickets(&s);
        assert!(!sent[0].contains(MAYBE_SENT));
        assert!(sent[1].contains(MAYBE_SENT) && sent[1].contains("Fix the login page"));
        // That one was confirmed and then failed, which says nothing of the first.
        assert!(sent[2].contains(MAYBE_SENT));
        // Nor does a person asking again.
        ask(&s).unwrap();
        assert!(tickets(&s)[3].contains(MAYBE_SENT));
    }

    #[test]
    fn words_whose_sending_cannot_be_recorded_do_not_go_until_it_can() {
        use std::os::unix::fs::PermissionsExt;
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        let thread = (s.rig.bridge.store().dir()).join(format!("threads/{}.jsonl", s.project.id));
        let writable = |mode| fs::set_permissions(&thread, fs::Permissions::from_mode(mode));
        writable(0o400).unwrap();
        assert_eq!(retries(&s, 10, 10), Vec::<u64>::new());
        assert!(tickets(&s).is_empty());
        writable(0o600).unwrap();
        assert_eq!(retry_lines(&s), Vec::<u8>::new());
        assert_eq!(retries(&s, 20, 30), vec![30]);
        // It never went before.
        assert!(!tickets(&s)[0].contains(MAYBE_SENT));
    }

    #[test]
    fn words_sent_by_hand_say_they_may_be_a_second_copy_unless_the_first_is_known_to_have_failed() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        ask(&s).unwrap();
        assert!(!tickets(&s)[0].contains(MAYBE_SENT));
        // A pause cut it off: the agent had the words, though it is free now.
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.says(&[("sous", idle())], &[("t0", "sous", "paused")]);
        ask(&s).unwrap();
        assert!(tickets(&s)[0].contains(MAYBE_SENT));
        // The swarm doesn't know the ticket, so it can't say whether the words arrived.
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.says(&[("sous", idle())], &[]);
        ask(&s).unwrap();
        assert!(tickets(&s)[0].contains(MAYBE_SENT));
    }

    #[test]
    fn a_message_to_help_sent_again_keeps_its_help_brief_and_a_reminder_of_one_has_none() {
        for (status, again, noted) in [
            ("failed", true, false),
            ("paused", true, true),
            ("queued", false, false),
        ] {
            let s = Swarm::on(LOCAL);
            s.message("m1", "t0");
            s.says(&[("sous", idle())], &[("t0", "sous", status)]);
            let e = s
                .threads
                .ask_again(
                    &s.rig.bridge,
                    &s.project.id,
                    "m1",
                    "@help Yoke won't start",
                    None,
                )
                .unwrap();
            assert_eq!(resent(&e), again, "{status}");
            let sent = tickets(&s);
            assert_eq!(sent.len(), 1, "{status}");
            let note = "this message may have reached you before";
            assert_eq!(sent[0].contains(note), noted, "{status}: {}", sent[0]);
            assert_eq!(
                sent[0].contains("answer as Help"),
                again,
                "{status}: {}",
                sent[0]
            );
        }
    }

    #[test]
    fn a_person_can_ask_again_after_a_day_and_the_answer_is_looked_for_once_more() {
        let mut s = Swarm::on(LOCAL);
        s.sent = now_ms() - POLL_FOR_MS - 60_000;
        s.message("m1", "t0");
        failed(&s);
        assert!(s.threads.open_messages(&s.project.id).unwrap().is_empty());
        ask(&s).unwrap();
        assert_eq!(s.threads.open_messages(&s.project.id).unwrap().len(), 1);
    }

    #[test]
    fn a_bare_thumbs_up_or_down_on_an_image_is_never_asked_about() {
        let react = |text: &str, image: &str| {
            let s = Swarm::on(LOCAL);
            s.add(Event::Sent {
                id: "m1".into(),
                at: s.sent,
                text: text.into(),
                to: s.project.id.clone(),
                label: "AP".into(),
                cook: None,
                context: Some(format!(
                    r#"{{"id":"m0","source":"message|m0","from":"AP","text":"[Image 1]"{image}}}"#
                )),
                author: Author::default(),
                ticket: Some("t0".into()),
                group_id: None,
                unwatched: false,
            });
            failed(&s);
            retries(&s, 0, 10)
        };
        assert_eq!(react("👍", r#","image":1"#), Vec::<u64>::new());
        assert_eq!(react("👎", r#","image":1"#), Vec::<u64>::new());
        // Words about an image, or a thumbs up to a question, do want an answer.
        assert_eq!(react("Crop it", r#","image":1"#), vec![10]);
        assert_eq!(react("👍", ""), vec![10]);
    }

    #[test]
    fn a_reminder_quotes_only_the_message_also_when_its_words_may_have_arrived_twice() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        let fails = s.rig.dir.path().join("ticket-fails");
        fs::write(&fails, "timed out").unwrap();
        assert_eq!(retries(&s, 0, 20), vec![10]);
        fs::remove_file(&fails).unwrap();
        s.says(&[("sous", idle())], &[("t0", "sous", "delivered")]);
        assert_eq!(retries(&s, 30, 30), vec![30]);
        assert!(tickets(&s)[1].contains("It began: “Fix the login page”"));
    }

    #[test]
    fn words_sent_by_hand_that_may_have_arrived_say_so_when_yoke_sends_them() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        let fails = s.rig.dir.path().join("ticket-fails");
        fs::write(&fails, "timed out").unwrap();
        assert!(ask(&s).is_err());
        fs::remove_file(&fails).unwrap();
        assert_eq!(retries(&s, 10, 10), vec![10]);
        assert!(tickets(&s)[1].contains(MAYBE_SENT));
    }

    #[test]
    fn another_agents_interrupt_leaves_a_message_to_the_lead_alone_and_going_on_ends_its_own() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        let interrupt = |cook: &str, second: u64| {
            s.add(Event::Interrupted {
                id: format!("i{second}"),
                at: s.sent + second * 1000,
                to: s.project.id.clone(),
                label: "AP".into(),
                cook: cook.into(),
                author: Author::default(),
            })
        };
        interrupt("basil", 5);
        assert_eq!(retries(&s, 10, 20), vec![10]);
        interrupt("sous", 25);
        assert_eq!(retries(&s, 30, 60), Vec::<u64>::new());
        let steer = |second: u64, entered: bool| {
            s.add(Event::Steered {
                id: format!("s{second}"),
                at: s.sent + second * 1000,
                text: "go on".into(),
                to: s.project.id.clone(),
                label: "AP".into(),
                cook: "sous".into(),
                entered,
                author: Author::default(),
            })
        };
        // Typed but not entered, the agent hasn't been told anything.
        steer(65, false);
        assert_eq!(retries(&s, 70, 80), Vec::<u64>::new());
        steer(85, true);
        assert_eq!(retries(&s, 90, 90), vec![90]);
    }

    #[test]
    fn an_interrupt_while_a_retry_is_being_sent_ends_the_rest_until_asked_again_by_hand() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        // The retry due at 10 s is recorded once it has gone, after the interrupt at 12 s.
        s.add(Event::Interrupted {
            id: "i1".into(),
            at: s.sent + 12_000,
            to: s.project.id.clone(),
            label: "AP".into(),
            cook: "sous".into(),
            author: Author::default(),
        });
        let asked = |second: u64, retry: Option<u8>| {
            s.add(Event::AskedAgain {
                id: "m1".into(),
                at: s.sent + second * 1000,
                resent: true,
                ticket: Some("t1".into()),
                retry,
                author: Author::default(),
            })
        };
        asked(10, Some(1));
        assert_eq!(retries(&s, 13, 7200), Vec::<u64>::new());
        asked(7300, None);
        assert_eq!(retries(&s, 7300, 7340), vec![7310, 7330]);
    }

    #[test]
    fn a_retry_waits_while_an_agent_on_another_mac_is_at_a_prompt() {
        let s = Swarm::on("box");
        s.message("m1", "t0");
        s.says(&[("sous", idle())], &[("t0", "sous", "delivered")]);
        let screen = |lines: &[&str]| {
            let peek = serde_json::json!({"state": "idle", "lines": lines});
            fs::write(s.rig.dir.path().join("peek.json"), peek.to_string()).unwrap();
        };
        screen(&[
            "Do you want to proceed?",
            "❯ 1. Yes",
            "  2. No, and tell Claude what to do differently (esc)",
        ]);
        let before = s.threads.load(&s.project.id).unwrap();
        assert_eq!(retries(&s, 0, 300), Vec::<u64>::new());
        assert!(!s.rig.calls().iter().any(|c| c[0] == "press"));
        assert_eq!(s.threads.load(&s.project.id).unwrap(), before);
        // Yoke goes on by itself once the prompt is answered: until then the window says what it waits for.
        assert_eq!(asking(&s, 300), ["m1"]);
        assert_eq!(at_prompt(&s, 300), ["m1"]);
        screen(&["Ready"]);
        assert_eq!(retries(&s, 330, 330), vec![330]);
        assert_eq!(asking(&s, 330), ["m1"]);
        assert!(at_prompt(&s, 330).is_empty());
        // Behind a reminder it hasn't read, a prompt is still named, and gone within 30 s of its answer.
        s.says(
            &[("sous", idle())],
            &[("t0", "sous", "delivered"), ("t1", "sous", "queued")],
        );
        screen(&[
            "Do you want to proceed?",
            "❯ 1. Yes",
            "  2. No, and tell Claude what to do differently (esc)",
        ]);
        assert_eq!(retries(&s, 700, 700), Vec::<u64>::new());
        assert_eq!(at_prompt(&s, 700), ["m1"]);
        screen(&["Ready"]);
        assert_eq!(retries(&s, 730, 730), Vec::<u64>::new());
        assert_eq!(asking(&s, 730), ["m1"]);
        assert!(at_prompt(&s, 730).is_empty());
        // A screen that can't be read says nothing of when Yoke could go on: the person is told.
        fs::write(s.rig.dir.path().join("peek.json"), "not json").unwrap();
        assert_eq!(retries(&s, 1100, 1100), Vec::<u64>::new());
        assert!(asking(&s, 1100).is_empty());
    }

    #[test]
    fn a_paused_held_or_interrupted_agents_message_is_not_sent_again_on_its_own() {
        let paused = serde_json::json!({"paused": "usage limit until 5pm"});
        let blocked = serde_json::json!({"blocked": "waiting on a person"});
        let cases = [
            ("paused", paused.clone()),
            ("interrupted", idle()),
            ("failed", paused),
            ("failed", blocked),
        ];
        for (status, agent) in cases {
            let s = Swarm::on(LOCAL);
            s.message("m1", "t0");
            s.says(&[("sous", agent.clone())], &[("t0", "sous", status)]);
            assert_eq!(retries(&s, 0, 7200), Vec::<u64>::new(), "{status} {agent}");
        }
    }

    #[test]
    fn a_message_a_pause_cut_off_goes_again_once_its_agent_runs_again() {
        let limit = serde_json::json!({"paused": "rate_limit: You've hit your weekly limit"});
        let blocked = serde_json::json!({"blocked": "waiting on a person"});
        for held in [limit, blocked] {
            let s = Swarm::on(LOCAL);
            s.message("m1", "t0");
            s.says(
                &[("sous", idle()), ("basil", held)],
                &[("t0", "basil", "paused")],
            );
            assert_eq!(retries(&s, 0, 600), Vec::<u64>::new());
            // Free again: the first retry, long due, goes at the next look, with the words.
            s.says(
                &[("sous", idle()), ("basil", idle())],
                &[("t0", "basil", "paused"), ("t1", "basil", "queued")],
            );
            assert_eq!(retries(&s, 630, 630), vec![630]);
            let sent = tickets(&s);
            assert!(sent[0].contains("Fix the login page"), "{}", sent[0]);
            assert!(!sent[0].contains("Reminder:"), "{}", sent[0]);
            // It had them once, and may have done some of the work.
            assert!(sent[0].contains(MAYBE_SENT), "{}", sent[0]);
            assert_eq!(retry_lines(&s), vec![1]);
        }
        // Its agent left the swarm: nothing shows who would take the words.
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.says(&[("sous", idle())], &[("t0", "basil", "paused")]);
        assert_eq!(retries(&s, 0, 7200), Vec::<u64>::new());
    }

    #[test]
    fn a_message_handed_to_a_helper_gets_no_retries() {
        let id = ulid::Ulid::new().to_string();
        let s = Swarm::on(LOCAL);
        s.message(&id, "t0");
        failed(&s);
        let desk = s.rig.bridge.store().dir().join("front-desk");
        fs::create_dir_all(&desk).unwrap();
        fs::write(
            desk.join(format!("{id}.handoff.json")),
            r#"{"file":"h.md","helper":"fern","label":"Fern","outcome":{"queued":{"ticket":"t5"}}}"#,
        )
        .unwrap();
        assert_eq!(retries(&s, 0, 7200), Vec::<u64>::new());
        // The same message with no helper is asked for again, once its last hold has passed.
        fs::remove_file(desk.join(format!("{id}.handoff.json"))).unwrap();
        assert_eq!(retries(&s, 7230, 7230), vec![7230]);
    }
}
