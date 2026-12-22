//! Asking again for an answer to a message that has none. A message is never left waiting twice:
//! while its agent still has it (its ticket is queued, being delivered, or delivered or completed,
//! which is taken up even with no answer yet), the agent gets a short reminder that names it, not
//! its words again. Only when its ticket failed, was interrupted, stopped with its agent paused or
//! is gone, its agent left, or the swarm can't be read or doesn't say, so that delivery failed or
//! isn't known, do its words go again, under the same id.

use super::*;

/// What a reminder quotes of the message, so an agent that lost track of the id still knows it.
const QUOTED: usize = 200;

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

impl Threads {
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
        let _active = self.agent_enter(thread, message).map_err(|_| {
            BridgeError::Invalid("that message is being asked again or cancelled".into())
        })?;
        let events = self.load(thread)?;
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
        if !open_messages(&events, now_ms())
            .iter()
            .any(|(id, _)| id == message)
        {
            return Err(BridgeError::Invalid(
                "that message is already answered, cancelled or more than a day old".into(),
            ));
        }
        let mut project = bridge.store().get_project(to)?;
        // The host's iMessage: its words, or a reminder quoting them, go only to a swarm whose
        // screens Memory never reads, as the message itself did. The project may have changed
        // swarms since. They go as the thread holds them, with the mark that says they're private.
        if private.is_some() {
            project = bridge.hold_imessage_session(&project)?;
        }
        let (text, context) = match private {
            Some(stored) => stored,
            None => (text, context),
        };
        // The latest ticket its words went with, and the agent holding it after any move.
        let ticket = latest_ticket(&events, message).or(ticket.map(str::to_owned));
        let route = (ticket.as_deref())
            .and_then(|t| crate::limit_move::ticket_route(bridge.store(), to, t));
        let agent = route
            .as_ref()
            .map(|r| r.cook.clone())
            .or(cook.map(str::to_owned))
            .unwrap_or_else(|| "sous".into());
        let ticket = route.map(|r| r.ticket).or(ticket);
        // A reply of any kind, a progress note included, shows its agent took it up. A swarm that
        // can't be read counts as not having it: the words go again rather than lean on a copy
        // nobody can show is there, since delivery that isn't known is treated as failed.
        let has = replied_to(&events, message)
            || ticket
                .as_deref()
                .is_some_and(|t| pickup::agent_has(bridge, &project, t));
        let (resent, words) = if has {
            let mut words = reminder(message, at, now_ms(), imessage_words(text));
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
        // The reminder is Yoke's word about the person's message, not a message from them: sent as
        // theirs, it would count as their new ask wherever their messages are kept apart (a
        // waiting list keeps one entry per message id, which the reminder's words would replace).
        let yoke = Author {
            role: Role::Notice,
            name: "Yoke".into(),
            ..Author::default()
        };
        let sent = bridge.send_ticket_in_thread(
            &project,
            &agent,
            &words,
            if resent { context } else { None },
            if resent { &me } else { &yoke },
            message,
            thread,
            self,
            false,
        )?;
        let e = Event::AskedAgain {
            id: message.to_string(),
            at: now_ms(),
            resent,
            ticket: sent.ticket_id(),
            author: Author {
                name: display_name(&me.name),
                ..me
            },
        };
        let _w = self.write.lock().unwrap_or_else(|e| e.into_inner());
        self.append(thread, std::slice::from_ref(&e))?;
        Ok(e)
    }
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
            author: Author::default(),
        };
        assert_eq!(
            open_messages(&[sent, again], now),
            vec![("m1".to_string(), "p".to_string())]
        );
    }
}
