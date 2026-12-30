//! Reactions: an emoji on one message, recorded as a line of the thread. Nobody is ticketed and
//! nothing waits on one, so acknowledging a message costs no one a turn.

use super::*;

/// The first line of an outbox file that is an agent's reaction, not a post.
pub(super) const MARKER: &str = "<!-- yoke:react -->";

/// The emoji anyone can react with. A short fixed set keeps reactions readable and comparable.
pub const EMOJI: [&str; 6] = ["👍", "👎", "✅", "👀", "❤️", "🎉"];

/// An agent's reaction, as its outbox file states it after the marker.
#[derive(Deserialize)]
struct Request {
    from: String,
    /// The message, as `msg-<id>`.
    to: String,
    emoji: String,
}

/// The reply source (`replySources.ts`) by which a reaction names `e`: a person's message
/// (`message|id`), a reply file (`reply|id|file`) or a post (`posted|id`). None for Yoke's note that
/// a message may not have arrived: it says neither who may see that message nor where it is.
fn source(e: &Event) -> Option<String> {
    match e {
        Event::Sent { id, .. } | Event::Steered { id, .. } => Some(format!("message|{id}")),
        Event::Reply { id, file, .. } => Some(format!("reply|{id}|{file}")),
        Event::Posted { id, file, .. } if !is_unconfirmed_file(file) => {
            Some(format!("posted|{id}"))
        }
        _ => None,
    }
}

/// The reply sources a reaction can name in `events`.
fn targets(events: &[Event]) -> HashSet<String> {
    events.iter().filter_map(source).collect()
}

/// The line of `events` that the reaction at line `at` is on; none for any other line.
pub(crate) fn reacted_to(events: &[Event], at: usize) -> Option<usize> {
    let Event::Reaction { target, .. } = events.get(at)? else {
        return None;
    };
    (events[..at].iter()).rposition(|e| source(e).as_ref() == Some(target))
}

/// Whether `a` and `b` are the same person or agent, as the window counts them (`whoKey` in
/// `src/reactionLogic.ts`).
fn same(a: &Author, b: &Author) -> bool {
    let key = |a: &Author| match a.id.is_empty() {
        true => a.name.clone(),
        false => a.id.clone(),
    };
    a.role == b.role && (a.role == Role::Host || key(a) == key(b))
}

/// The message an agent names as `msg-<id>`: a post by that id, else a person's message.
fn named(events: &[Event], msg: &str) -> Option<String> {
    let id = msg.trim().strip_prefix("msg-")?;
    let posted = events
        .iter()
        .any(|e| matches!(e, Event::Posted { id: p, .. } if p == id));
    if posted {
        return Some(format!("posted|{id}"));
    }
    events
        .iter()
        .any(|e| matches!(e, Event::Sent { id: s, .. } | Event::Steered { id: s, .. } if s == id))
        .then(|| format!("message|{id}"))
}

impl Threads {
    /// Record `author`'s `emoji` on message `target` in `thread`, or take it back (`on` false).
    /// Refused when the emoji isn't one of `EMOJI` or the thread has no such message. Asked for
    /// what already stands, it records nothing and returns the line that says so.
    pub fn react(
        &self,
        thread: &str,
        target: &str,
        emoji: &str,
        on: bool,
        author: Author,
    ) -> io::Result<Event> {
        if !EMOJI.contains(&emoji) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "not a reaction Yoke offers",
            ));
        }
        let _w = self.write.lock().unwrap_or_else(|e| e.into_inner());
        let stands = self.outbox_index(thread, |seen| {
            targets(&seen.events).contains(target).then(|| {
                let on_it = seen.reactions.iter().rev().find(|e| {
                    matches!(e, Event::Reaction { target: t, emoji: j, author: a, .. }
                        if t == target && j == emoji && same(a, &author))
                });
                on_it.cloned()
            })
        })?;
        let Some(stands) = stands else {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "that message isn't in this thread",
            ));
        };
        if let Some(e) = stands {
            if matches!(e, Event::Reaction { on: was, .. } if was == on) {
                return Ok(e);
            }
        }
        let event = Event::Reaction {
            id: ulid::Ulid::new().to_string(),
            at: now_ms(),
            target: target.to_string(),
            emoji: emoji.to_string(),
            on,
            author,
        };
        self.append(thread, std::slice::from_ref(&event))?;
        Ok(event)
    }

    /// Record an agent's outbox reaction. `known` says whether its `from` names an agent of the
    /// project (`agent::member`), so a chip never names someone who didn't react; an error is
    /// "couldn't check", returned so the file waits for the next poll. One from anyone else,
    /// naming no message here, or with an emoji Yoke doesn't offer, is dropped: it reaches no
    /// one either way, and the file is still acked. The author is the roster name as written.
    pub(super) fn agent_reaction(
        &self,
        thread: &str,
        text: &str,
        known: &dyn Fn(&str) -> io::Result<bool>,
    ) -> io::Result<Option<Event>> {
        let Some(body) = text.strip_prefix(MARKER) else {
            return Ok(None);
        };
        let Ok(r) = serde_json::from_str::<Request>(body.trim()) else {
            return Ok(None);
        };
        let name = r.from.trim().to_string();
        if name.is_empty() || !known(&name)? {
            return Ok(None);
        }
        let Some(target) = self.outbox_index(thread, |seen| named(&seen.events, &r.to))? else {
            return Ok(None);
        };
        let author = Author {
            name,
            role: Role::Agent,
            ..Default::default()
        };
        match self.react(thread, &target, &r.emoji, true, author) {
            Ok(e) => Ok(Some(e)),
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::InvalidInput | io::ErrorKind::NotFound
                ) =>
            {
                Ok(None)
            }
            Err(e) => Err(e),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn thread() -> (tempfile::TempDir, Threads) {
        let dir = tempfile::tempdir().unwrap();
        let t = Threads::new(dir.path());
        t.append(
            "P",
            &[
                Event::Sent {
                    id: "m1".into(),
                    at: 1,
                    text: "Ship it?".into(),
                    to: "P".into(),
                    label: "Concierge".into(),
                    cook: None,
                    context: None,
                    author: Author::default(),
                    ticket: None,
                    group_id: None,
                    unwatched: false,
                },
                Event::Reply {
                    id: "m1".into(),
                    at: 2,
                    file: "m1.md".into(),
                    seq: None,
                    is_final: true,
                    text: "Shipped.".into(),
                    from: None,
                },
                Event::Posted {
                    id: "p1".into(),
                    at: 3,
                    file: "news.md".into(),
                    text: "Review done.".into(),
                    by_concierge: false,
                    answers: None,
                },
            ],
        )
        .unwrap();
        (dir, t)
    }

    fn reactions(t: &Threads) -> Vec<(String, String, bool, String, Role)> {
        t.load("P")
            .unwrap()
            .into_iter()
            .filter_map(|e| match e {
                Event::Reaction {
                    target,
                    emoji,
                    on,
                    author,
                    ..
                } => Some((target, emoji, on, author.name, author.role)),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn the_hosts_reaction_to_an_invited_persons_message_is_there_after_a_restart() {
        let (d, t) = thread();
        let mut events = t.load("P").unwrap();
        let Event::Sent { id, author, .. } = &mut events[0] else {
            panic!("{events:?}")
        };
        (*id, *author) = ("m2".into(), Author::guest("u1", "Sam"));
        t.append("P", &events[..1]).unwrap();
        t.react("P", "message|m2", "👍", true, Author::default())
            .unwrap();
        let r = reactions(&Threads::new(d.path()));
        assert_eq!((r.len(), r[0].0.as_str(), r[0].2), (1, "message|m2", true));
    }

    #[test]
    fn a_person_reacts_to_a_reply_and_takes_it_back() {
        let (_d, t) = thread();
        t.react("P", "reply|m1|m1.md", "👍", true, Author::default())
            .unwrap();
        t.react("P", "reply|m1|m1.md", "👍", false, Author::default())
            .unwrap();
        let r = reactions(&t);
        assert_eq!(r.len(), 2);
        assert!(r[0].2 && !r[1].2);
        assert_eq!(r[0].0, "reply|m1|m1.md");
    }

    #[test]
    fn the_same_reaction_twice_is_recorded_once_for_each_person() {
        let (_d, t) = thread();
        let react = |on, author: Author| t.react("P", "message|m1", "👍", on, author).unwrap();
        let sam = || Author::guest("m1", "Sam");
        let first = react(true, sam());
        assert_eq!(react(true, sam()), first);
        // Renamed since: still the same person.
        assert_eq!(react(true, Author::guest("m1", "Samuel")), first);
        // Someone else with their name, and the host, are not them.
        react(true, Author::guest("m2", "Sam"));
        react(true, Author::default());
        assert_eq!(reactions(&t).len(), 3);
        react(false, sam());
        react(false, sam());
        react(true, sam());
        assert_eq!(reactions(&t).len(), 5);
    }

    #[test]
    fn only_offered_emoji_on_messages_in_the_thread() {
        let (_d, t) = thread();
        let e = t
            .react("P", "message|m1", "🍕", true, Author::default())
            .unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::InvalidInput);
        let e = t
            .react("P", "message|nope", "👍", true, Author::default())
            .unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::NotFound);
        assert!(reactions(&t).is_empty());
    }

    #[test]
    fn nobody_reacts_to_the_note_that_a_message_may_not_have_arrived() {
        let (_d, t) = thread();
        let note = Event::Posted {
            id: "n1".into(),
            at: 4,
            file: "send-unconfirmed-m1.md".into(),
            text: "It may have arrived.".into(),
            by_concierge: false,
            answers: None,
        };
        t.append("P", &[note]).unwrap();
        let e = t
            .react("P", "posted|n1", "👍", true, Author::default())
            .unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::NotFound);
        let file = format!("{MARKER}\n{{\"from\":\"atlas\",\"to\":\"msg-n1\",\"emoji\":\"👍\"}}\n");
        assert!(t
            .agent_reaction("P", &file, &|_| Ok(true))
            .unwrap()
            .is_none());
        assert!(reactions(&t).is_empty());
    }

    #[test]
    fn an_agent_reacts_by_msg_id_through_its_outbox() {
        let (_d, t) = thread();
        let atlas_only = |name: &str| Ok(name == "atlas");
        let file = |to: &str, emoji: &str| {
            format!("{MARKER}\n{{\"from\":\"atlas\",\"to\":\"{to}\",\"emoji\":\"{emoji}\"}}\n")
        };
        // A roster that couldn't be read is an error, so the file waits rather than being lost.
        let unreadable = |_: &str| Err(io::Error::other("ssh: no route to host"));
        assert!(t
            .agent_reaction("P", &file("msg-m1", "✅"), &unreadable)
            .is_err());
        // Only an agent of the project may react: never as the person, or as a stranger.
        for from in ["You", "Pat", "mallory"] {
            let spoof =
                format!("{MARKER}\n{{\"from\":\"{from}\",\"to\":\"msg-m1\",\"emoji\":\"👍\"}}");
            assert!(t
                .agent_reaction("P", &spoof, &atlas_only)
                .unwrap()
                .is_none());
        }
        assert!(t
            .agent_reaction("P", &file("msg-m1", "✅"), &atlas_only)
            .unwrap()
            .is_some());
        assert!(t
            .agent_reaction("P", &file("msg-p1", "👀"), &atlas_only)
            .unwrap()
            .is_some());
        // Unknown message, unoffered emoji, unreadable JSON: dropped, nothing recorded.
        assert!(t
            .agent_reaction("P", &file("msg-zz", "✅"), &atlas_only)
            .unwrap()
            .is_none());
        assert!(t
            .agent_reaction("P", &file("msg-m1", "🍕"), &atlas_only)
            .unwrap()
            .is_none());
        assert!(t
            .agent_reaction("P", &format!("{MARKER}\nnot json"), &atlas_only)
            .unwrap()
            .is_none());
        assert_eq!(
            reactions(&t),
            vec![
                (
                    "message|m1".into(),
                    "✅".into(),
                    true,
                    "atlas".into(),
                    Role::Agent
                ),
                (
                    "posted|p1".into(),
                    "👀".into(),
                    true,
                    "atlas".into(),
                    Role::Agent
                ),
            ]
        );
    }

    #[test]
    fn an_agent_reaction_in_the_outbox_is_recorded_not_posted() {
        let rig = crate::bridge::tests::Rig::new();
        let p = rig.project("box", "k", "/");
        let t = Threads::new(rig.bridge.store().dir());
        t.append(
            &p.id,
            &[Event::Posted {
                id: "p1".into(),
                at: 1,
                file: "news.md".into(),
                text: "Review done.".into(),
                by_concierge: false,
                answers: None,
            }],
        )
        .unwrap();
        let outbox = rig.dir.path().join(".yoke/outbox").join(&p.id);
        fs::create_dir_all(&outbox).unwrap();
        fs::write(
            outbox.join("ack.md"),
            format!("{MARKER}\n{{\"from\":\"Concierge\",\"to\":\"msg-p1\",\"emoji\":\"👍\"}}\n"),
        )
        .unwrap();
        fs::write(
            outbox.join("spoof.md"),
            format!("{MARKER}\n{{\"from\":\"You\",\"to\":\"msg-p1\",\"emoji\":\"❤️\"}}\n"),
        )
        .unwrap();
        // While stopped, a reaction waits: checking its sender can mean asking another Mac.
        t.outbox_while(&rig.bridge, &p.id, &|| false).unwrap();
        assert!(outbox.join("claimed/ack.md").exists() && outbox.join("claimed/spoof.md").exists());
        assert!(!t
            .load(&p.id)
            .unwrap()
            .iter()
            .any(|e| matches!(e, Event::Reaction { .. })));
        t.outbox_while(&rig.bridge, &p.id, &|| true).unwrap();
        let events = t.load(&p.id).unwrap();
        // Someone not in the project's roster is acked and shows nothing.
        assert!(outbox.join("sent/spoof.md").exists());
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, Event::Reaction { .. }))
                .count(),
            1
        );
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, Event::Posted { .. }))
                .count(),
            1,
            "{events:?}"
        );
        assert!(events.iter().any(
            |e| matches!(e, Event::Reaction { target, emoji, .. } if target == "posted|p1" && emoji == "👍")
        ));
        assert!(outbox.join("sent/ack.md").exists() && !outbox.join("ack.md").exists());
    }
}
