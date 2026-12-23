//! Asking again for an answer to a message that has none. A message is never left waiting twice:
//! while its agent still has it (its ticket is queued, being delivered, or delivered or completed,
//! which is taken up even with no answer yet), the agent gets a short reminder that names it, not
//! its words again. Only when its ticket failed, was interrupted, was cut off by a pause or
//! is gone, its agent left, or the swarm can't be read or doesn't say, so that delivery failed or
//! isn't known, do its words go again, under the same id.
//!
//! Yoke also asks again on its own for the host's unanswered messages, after each gap in
//! [`RETRY_MINUTES`] counted from the last ask, until the agent answers, the message is
//! cancelled, its agent is interrupted, or the retries run out about an hour after it was sent.
//! On its own it only reminds an agent that has the message, or sends the words again when the
//! swarm says their delivery failed, or a pause cut off the turn on them, and the agent is free to
//! take them now. It sends nothing while delivery isn't known, the agent is paused, held or was
//! interrupted, or a helper has the message. An interrupted one waits for a person's Ask again. A retry whose own send fails or can't be
//! confirmed ends this process's retries of that message (known limit: until Yoke restarts).

use super::*;

/// What a reminder quotes of the message, so an agent that lost track of the id still knows it.
const QUOTED: usize = 200;

/// The minutes Yoke waits before each of its own retries, each counted from the ask before it.
const RETRY_MINUTES: [u64; 6] = [1, 2, 4, 8, 16, 32];

/// How long a retry that was due but held back waits before it is looked at again.
const HELD_MS: u64 = 30 * 1000;

/// What `retry_held` keeps for a message whose own retry failed to send: never looked at again.
const STOPPED: u64 = u64::MAX;

/// Whether retry `retries + 1` is due at `now` for a message last asked for at `asked`.
pub(super) fn retry_due(retries: u8, asked: u64, now: u64) -> bool {
    RETRY_MINUTES
        .get(usize::from(retries))
        .is_some_and(|gap| now.saturating_sub(asked) >= gap * 60_000)
}

/// The reminder's words, `now` being when it goes. Its ticket answers under the message's own id,
/// so whatever the agent says lands on that message.
fn reminder(id: &str, sent_at: u64, now: u64, text: &str) -> String {
    let words = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let quoted = match words.char_indices().nth(QUOTED) {
        Some((cut, _)) => format!("{}…", &words[..cut]),
        None => words,
    };
    let minutes = now.saturating_sub(sent_at) / 60_000;
    format!(
        "Reminder: msg-{id}, sent {minutes} min ago, is still waiting for your answer. This is that same message, not a new request: do its work once. If you have already answered it, end this turn with no reply.\n\nIt began: “{quoted}”"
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
        let _active = self
            .agent_enter(thread, message)
            .map_err(|_| BridgeError::Invalid(BEING_UPDATED.into()))?;
        let events = self.load(thread)?;
        // Only Yoke's own retries are ever held back.
        self.ask(
            bridge,
            thread,
            &events,
            message,
            text,
            context,
            None,
            now_ms(),
        )?
        .ok_or_else(|| BridgeError::Invalid("that message wasn't asked again".into()))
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
                let held = self.retry_held.lock().unwrap_or_else(|e| e.into_inner());
                if held
                    .get(&key)
                    .is_some_and(|at| *at == STOPPED || now.saturating_sub(*at) < HELD_MS)
                {
                    continue;
                }
            }
            // A send that failed or can't be confirmed may have queued the words anyway: it is
            // never tried again on its own, so a retry can't go twice or every 30 seconds.
            let sent = self.retry(bridge, thread, &id, retry, now).map_err(|e| {
                eprintln!("yoke: asking again for {id} in {thread}: {e}");
            });
            let mut held = self.retry_held.lock().unwrap_or_else(|e| e.into_inner());
            match sent {
                Ok(true) => held.remove(&key),
                Ok(false) => held.insert(key, now),
                Err(()) => held.insert(key, STOPPED),
            };
        }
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
        let Ok(_active) = self.agent_enter(thread, message) else {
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
            now,
        )?;
        Ok(e.is_some())
    }

    /// Reminds `message`'s agent of it, or sends its words again, and records which. A retry of
    /// Yoke's own (`retry`) is held back, returning `None`, while an earlier reminder of it still
    /// waits in the agent's queue, so at most one ever waits there.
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
        now: u64,
    ) -> Result<Option<Event>> {
        let Some((to, at, author, cook, ticket, private)) = events.iter().find_map(|e| match e {
            Event::Sent {
                id,
                to,
                at,
                text,
                context,
                author,
                cook,
                ticket,
                ..
            } if id == message => Some((
                to,
                *at,
                author,
                cook.as_deref(),
                ticket.as_deref(),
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
                "only the host's own messages can be asked again".into(),
            ));
        }
        if !open_messages(events, now)
            .iter()
            .any(|(id, _)| id == message)
        {
            return Err(BridgeError::Invalid(
                "that message is already answered, cancelled or more than a day old".into(),
            ));
        }
        let mut project = bridge.store().get_project(to)?;
        let (text, context) = match private {
            Some(stored) => stored,
            None => (text, context),
        };
        // The latest ticket its words went with, and the agent holding it after any move.
        let ticket = latest_ticket(events, message).or(ticket.map(str::to_owned));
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
        if retry.is_some()
            && (holding == pickup::Holding::Unknown
                || has && reminder_waits(bridge, &project, events, message))
        {
            return Ok(None);
        }
        // The host's iMessage: its words, or a reminder quoting them, go only to a swarm whose
        // screens Memory never reads, as the message itself did. The project may have changed
        // swarms since. They go as the thread holds them, with the mark that says they're private.
        if private.is_some() {
            project = match bridge.hold_imessage_session(&project) {
                Ok(pinned) => pinned,
                // Nothing went, so a later look may still send it.
                Err(e) if retry.is_some() => {
                    eprintln!("yoke: asking again for {message} in {thread} waits: {e}");
                    return Ok(None);
                }
                Err(e) => return Err(e),
            };
        }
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
        } else {
            (true, text.to_string())
        };
        let me = bridge.host_author();
        let notice = yoke();
        // The reminder is Yoke's word about the person's message, not a message from them: sent as
        // theirs, it would count as their new ask wherever their messages are kept apart (a
        // waiting list keeps one entry per message id, which the reminder's words would replace).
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
        )?;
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
        let _w = self.write.lock().unwrap_or_else(|e| e.into_inner());
        self.append(thread, std::slice::from_ref(&e))?;
        Ok(Some(e))
    }
}

/// Whether the latest reminder of `message` still waits in its agent's queue, queued or being
/// delivered. A swarm that can't be read doesn't hold a retry back.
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
    let status = bridge
        .kitchen_of(project)
        .and_then(|k| bridge.ticket_status(&k, &ticket));
    matches!(status, Ok(Some(s)) if s == "queued" || s == "delivering")
}

/// The ticket `message`'s words last went with when they were sent again.
fn latest_ticket(events: &[Event], message: &str) -> Option<String> {
    events.iter().rev().find_map(|e| match e {
        Event::AskedAgain {
            id,
            resent: true,
            ticket,
            ..
        } if id == message => ticket.clone(),
        _ => None,
    })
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
        assert_eq!(retries(&s, 0, 2), Vec::<f64>::new());
        assert!(s.rig.bridge.config().imessage_swarms.is_empty());
        for status in ["queued", "failed"] {
            let s = Swarm::on(LOCAL);
            imessage(&s);
            s.says(&[("sous", idle())], &[("t0", "sous", status)]);
            s.rig.kitchen_cases(ls);
            assert_eq!(retries(&s, 0, 1), vec![1.0], "{status}");
            assert_eq!(s.rig.bridge.config().imessage_swarms, ["i9"], "{status}");
            let sent = tickets(&s);
            assert!(sent[0].contains("--kitchen-id i9"), "{status}: {}", sent[0]);
            assert!(sent[0].contains("Book the clinic"), "{status}");
            assert!(sent[0].contains(IMESSAGE_PRIVATE), "{status}");
            let thread = s.threads.load(&s.project.id).unwrap();
            let line = thread.last().unwrap();
            assert!(matches!(line, Event::AskedAgain { retry: Some(1), .. }));
            assert!(host_only(line, &private_ids(&thread)), "{status}");
        }
    }

    #[test]
    fn yokes_own_retry_of_an_imessage_waits_out_a_swarm_that_cant_be_marked() {
        let s = Swarm::on(LOCAL);
        imessage(&s);
        s.says(&[("sous", idle())], &[("t0", "sous", "failed")]);
        s.rig.kitchen_cases("  ls) exit 1 ;;");
        assert_eq!(retries(&s, 0, 2), Vec::<f64>::new());
        assert!(ask(&s).is_err(), "asked by hand, it says so");
        s.rig.kitchen_cases(
            r#"  ls) echo '{"kitchens":[{"id":"i9","name":"k","running":true}]}' ;;"#,
        );
        assert_eq!(retries(&s, 3, 3), vec![3.0]);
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

    /// Steps Yoke's own retries every 30 seconds from `from` to `to` minutes after `m1` was sent,
    /// returning the minute of each ticket that went.
    fn retries(s: &Swarm, from: u64, to: u64) -> Vec<f64> {
        s.threads.ask_again_on_its_own();
        let mut went = Vec::new();
        for step in from * 2..=to * 2 {
            let before = tickets(s).len();
            let now = s.sent + step * MINUTE / 2;
            (s.threads).retry_unanswered(&s.rig.bridge, &s.project.id, &HashSet::new(), now);
            went.extend((before..tickets(s).len()).map(|_| step as f64 / 2.0));
        }
        went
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

    #[test]
    fn an_unanswered_message_is_asked_for_again_at_1_2_4_8_16_and_32_minute_gaps() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        // The swarm says each delivery failed, so each retry sends its words again.
        failed(&s);
        assert_eq!(retries(&s, 0, 120), vec![1.0, 3.0, 7.0, 15.0, 31.0, 63.0]);
        assert_eq!(retry_lines(&s), vec![1, 2, 3, 4, 5, 6]);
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
        assert_eq!(retries(&s, 5, 5), vec![5.0]);
    }

    #[test]
    fn an_answer_stops_the_retries() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        assert_eq!(retries(&s, 0, 4), vec![1.0, 3.0]);
        s.add(Event::Reply {
            id: "m1".into(),
            at: s.sent + 4 * MINUTE,
            file: "m1.md".into(),
            seq: None,
            is_final: true,
            text: "Done".into(),
            from: None,
        });
        assert_eq!(retries(&s, 4, 120), Vec::<f64>::new());
    }

    #[test]
    fn a_cancel_an_interrupt_or_stop_ends_them() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        s.add(Event::Cancelled {
            id: "m1".into(),
            at: s.sent + 30_000,
            deleted: false,
        });
        assert_eq!(retries(&s, 0, 120), Vec::<f64>::new());

        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        assert_eq!(retries(&s, 0, 1), vec![1.0]);
        s.add(Event::Interrupted {
            id: "i1".into(),
            at: s.sent + 2 * MINUTE,
            to: s.project.id.clone(),
            label: "AP".into(),
            cook: "sous".into(),
            author: Author::default(),
        });
        assert_eq!(retries(&s, 2, 120), Vec::<f64>::new());

        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        let stop = s.rig.bridge.store().dir().join(crate::stop::FILE);
        fs::write(&stop, "{}").unwrap();
        assert_eq!(retries(&s, 0, 120), Vec::<f64>::new());
    }

    #[test]
    fn a_second_reminder_waits_until_the_first_has_left_the_queue() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.says(&[("sous", idle())], &[("t0", "sous", "delivered")]);
        assert_eq!(retries(&s, 0, 1), vec![1.0]);
        assert!(tickets(&s)[0].contains("Reminder: msg-m1"));
        // The reminder went as t1, still queued when the next retry falls due.
        s.says(
            &[("sous", idle())],
            &[("t0", "sous", "delivered"), ("t1", "sous", "queued")],
        );
        assert_eq!(retries(&s, 2, 5), Vec::<f64>::new());
        s.says(
            &[("sous", idle())],
            &[("t0", "sous", "delivered"), ("t1", "sous", "completed")],
        );
        assert_eq!(retries(&s, 6, 7), vec![6.0]);
        assert_eq!(retry_lines(&s), vec![1, 2]);
    }

    #[test]
    fn a_message_that_joined_a_queued_one_is_left_to_the_waiting_list() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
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
            },
        )
        .unwrap();
        assert_eq!(retries(&s, 0, 120), Vec::<f64>::new());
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
    fn asking_again_by_hand_restarts_the_gap_without_using_up_a_retry() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        assert_eq!(retries(&s, 0, 2), vec![1.0]);
        s.add(Event::AskedAgain {
            id: "m1".into(),
            at: s.sent + 2 * MINUTE,
            resent: true,
            ticket: Some("t1".into()),
            retry: None,
            author: Author::default(),
        });
        assert_eq!(retries(&s, 2, 5), vec![4.0]);
        assert_eq!(retry_lines(&s), vec![1, 2]);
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
        assert_eq!(retries(&s, 0, 120), Vec::<f64>::new());
        // A person asking again still sends the words.
        assert!(resent(&ask(&s).unwrap()));

        // The swarm can't be read.
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.unreadable(true);
        assert_eq!(retries(&s, 0, 120), Vec::<f64>::new());
    }

    #[test]
    fn a_retry_whose_send_cant_be_confirmed_is_not_tried_again() {
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        failed(&s);
        fs::write(s.rig.dir.path().join("ticket-fails"), "timed out").unwrap();
        // One attempt at the first retry, then none: not every 30 seconds, not at later gaps.
        assert_eq!(retries(&s, 0, 120), vec![1.0]);
        assert_eq!(retry_lines(&s), Vec::<u8>::new());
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
            assert_eq!(retries(&s, 0, 120), Vec::<f64>::new(), "{status} {agent}");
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
            assert_eq!(retries(&s, 0, 10), Vec::<f64>::new());
            // Free again: the first retry, long due, goes at the next look, with the words.
            s.says(
                &[("sous", idle()), ("basil", idle())],
                &[("t0", "basil", "paused"), ("t1", "basil", "queued")],
            );
            assert_eq!(retries(&s, 11, 12), vec![11.0]);
            let sent = tickets(&s);
            assert!(sent[0].contains("Fix the login page"), "{}", sent[0]);
            assert!(!sent[0].contains("Reminder:"), "{}", sent[0]);
            assert_eq!(retry_lines(&s), vec![1]);
        }
        // Its agent left the swarm: nothing shows who would take the words.
        let s = Swarm::on(LOCAL);
        s.message("m1", "t0");
        s.says(&[("sous", idle())], &[("t0", "basil", "paused")]);
        assert_eq!(retries(&s, 0, 120), Vec::<f64>::new());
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
        assert_eq!(retries(&s, 0, 120), Vec::<f64>::new());
        // The same message with no helper is asked for again, once its last hold has passed.
        fs::remove_file(desk.join(format!("{id}.handoff.json"))).unwrap();
        assert_eq!(retries(&s, 121, 122), vec![121.0]);
    }
}
