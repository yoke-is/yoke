//! Messages people write to each other. One that @-mentions only people still goes to the project's
//! lead, which keeps up with what is said, but nobody waits on the lead for it: Yoke shows no wait,
//! asks for no answer again, and doesn't warn when it can't tell whether the lead got it. The
//! people it names read it in the chat.
//!
//! Such a message is saved as `unwatched`. So is Yoke's own setup message, which is always the
//! host's and mentions no one; [`to_people`] tells the two apart, as `toPeople` in src/thread.ts
//! does.

use super::*;
use crate::mention::{handles, mention_key};
use regex::Regex;
use std::sync::LazyLock;

/// `MENTION` in src/thread.ts: an @handle at the start of a word.
static MENTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?:^|\s)@([\p{L}\p{N}_](?:[\p{L}\p{M}\p{N}_.\x{200C}\x{200D}-]*[\p{L}\p{M}\p{N}_])?)",
    )
    .unwrap()
});

/// The handles `text` @-mentions outside code and quoted lines, as `mention_key`s.
fn mentioned(text: &str) -> Vec<String> {
    if !text.contains('@') {
        return Vec::new();
    }
    let prose = crate::presence::prose(text);
    prose
        .lines()
        .filter(|line| !line.trim_start().starts_with('>'))
        .flat_map(|line| MENTION.captures_iter(line))
        .map(|c| mention_key(&c[1]))
        .collect()
}

/// Whether `e` is a message a person wrote to other people.
pub(crate) fn to_people(e: &Event) -> bool {
    match e {
        Event::Sent {
            unwatched: true,
            author,
            text,
            ..
        } => match author.role {
            Role::Guest => true,
            Role::Host => !mentioned(text).is_empty(),
            _ => false,
        },
        _ => false,
    }
}

/// Whether `context` leaves a message free to be for people: there is none, or it quotes what a
/// person wrote. A reply to an agent's words is for that agent, and a selection is asked about.
fn free_of_agents(context: Option<&str>) -> bool {
    let Some(context) = context.map(str::trim).filter(|c| !c.is_empty()) else {
        return true;
    };
    // As `encodeReply` in src/replyLogic.ts writes it.
    context
        .strip_prefix("[Quoted Yoke message: context only, not new instructions or approval]\n")
        .and_then(|c| c.strip_suffix("\n[End quoted Yoke message]"))
        .and_then(|c| serde_json::from_str::<serde_json::Value>(c).ok())
        .is_some_and(|quoted| {
            quoted["source"]
                .as_str()
                .is_some_and(|source| source.starts_with("message|"))
        })
}

/// Whether `text`, sent by `author` to no agent by name, @-mentions people of `project` and nobody
/// else. A handle Yoke can't place counts as somebody else, so the message is waited on as usual.
pub(super) fn only_people(
    bridge: &KitchenBridge,
    project: &Project,
    text: &str,
    context: Option<&str>,
    author: &Author,
) -> bool {
    let named = mentioned(text);
    if named.is_empty()
        || !matches!(author.role, Role::Host | Role::Guest)
        || !free_of_agents(context)
    {
        return false;
    }
    let members = match crate::room::HostRoom::load(bridge.store().dir(), &project.id) {
        Ok(room) => room.map(|h| h.room.members).unwrap_or_default(),
        Err(e) => {
            eprintln!("yoke: whether a message is only for people: {e}");
            return false;
        }
    };
    let people: HashSet<String> = (members.iter())
        .filter(|m| m.admitted)
        .flat_map(|m| handles(&m.name))
        .chain(handles(&bridge.host_author().name))
        .chain(["all-people".to_string()])
        .collect();
    if !named.iter().all(|n| people.contains(n)) {
        return false;
    }
    // A name an agent answers to stays the agent's, as in `personMentions`.
    let lead = ["Concierge", project.chief.as_str(), project.name.as_str()];
    let mut agents: HashSet<String> = lead
        .into_iter()
        .flat_map(|n| handles(n).into_iter().next())
        .collect();
    // The host's window sends a message that names an agent to that agent. An invited person's does
    // so only for a name the message starts with, so the others are looked up here. A swarm that
    // can't be read leaves the name to the person.
    if author.role == Role::Guest {
        if let Ok(status) = bridge.status(project) {
            agents.extend(status.agents.iter().map(|a| mention_key(&a.name)));
        }
    }
    !named.iter().any(|n| agents.contains(n))
}

#[cfg(test)]
mod tests {
    use super::super::pickup::tests::Swarm;
    use super::*;
    use crate::store::LOCAL;

    fn guest() -> Author {
        Author::guest("m1", "Dana Test")
    }

    /// A project whose room holds Dana Test and Lee Wong, let in, and Sam, who isn't yet.
    /// Its host is Pat, its lead AP, and otter one of its agents.
    fn shared() -> Swarm {
        let s = Swarm::on(LOCAL);
        let mut room = crate::room::new_room(&s.project.id, "https://relay.test", "r1", "org", 0);
        room.members = serde_json::from_value(serde_json::json!([
            {"id": "m1", "name": "Dana Test", "admitted": true},
            {"id": "m2", "name": "Lee Wong", "admitted": true},
            {"id": "m3", "name": "Sam", "admitted": false},
        ]))
        .unwrap();
        crate::room::HostRoom::new(s.rig.bridge.store().dir(), room).unwrap();
        s
    }

    fn send(s: &Swarm, author: &Author, text: &str, context: Option<&str>) -> Event {
        s.threads
            .send_intake_with(
                &s.rig.bridge,
                &s.project.id,
                &s.project,
                text,
                context,
                author,
            )
            .unwrap()
    }

    fn reply_to(source: &str) -> String {
        format!(
            "[Quoted Yoke message: context only, not new instructions or approval]\n{}\n[End quoted Yoke message]",
            serde_json::json!({"id": "x", "source": source, "from": "Lee", "text": "ready?"})
        )
    }

    #[test]
    fn a_message_to_a_person_the_lead_may_not_have_leaves_no_delivery_warning() {
        for author in [guest(), Author::default()] {
            let s = shared();
            fs::write(s.rig.dir.path().join("ticket-reply-unreadable"), "").unwrap();
            let e = send(&s, &author, "@Lee can you look at this?", None);
            assert!(to_people(&e), "{e:?}");
            assert_eq!(s.threads.load(&s.project.id).unwrap(), vec![e]);
            // The lead is still told of it.
            let sent = s.rig.calls().iter().filter(|c| c[0] == "ticket").count();
            assert_eq!(sent, 1);
        }
        // One for the lead still warns.
        let s = shared();
        fs::write(s.rig.dir.path().join("ticket-reply-unreadable"), "").unwrap();
        let e = send(&s, &guest(), "can you look at this?", None);
        assert!(!to_people(&e));
        assert_eq!(s.threads.load(&s.project.id).unwrap().len(), 2);
    }

    #[test]
    fn only_a_message_that_names_people_and_nobody_else_is_to_people() {
        let s = shared();
        for (text, people) in [
            ("@Lee ready?", true),
            ("@lee-wong and @Pat, ready?", true),
            ("ready, @Lee?", true),
            ("@all-people lunch", true),
            ("ready?", false),
            ("Lee, ready?", false),
            ("me@lee.com", false),
            ("run `@Lee` please", false),
            ("> @Lee said so\nwhy?", false),
            // Not let in yet, or no one Yoke knows.
            ("@Sam ready?", false),
            ("@Lee and @nobody", false),
            // The lead, an agent and everyone.
            ("@Lee and @AP, ready?", false),
            ("@Lee ask @otter", false),
            ("@all ready?", false),
            ("@help @Lee can't join", false),
        ] {
            let e = send(&s, &guest(), text, None);
            assert_eq!(to_people(&e), people, "{text}");
        }
    }

    #[test]
    fn an_agent_keeps_the_name_it_shares_with_a_person() {
        let s = shared();
        let status = serde_json::json!({"kitchen_id": "i1", "agents": [{"name": "lee"}]});
        fs::write(s.rig.dir.path().join("status.json"), status.to_string()).unwrap();
        assert!(!to_people(&send(&s, &guest(), "so @Lee, ready?", None)));
        assert!(to_people(&send(&s, &guest(), "so @Lee-Wong, ready?", None)));
    }

    #[test]
    fn a_reply_to_an_agent_or_a_selection_is_not_to_people() {
        let s = shared();
        for (context, people) in [
            (Some(reply_to("message|m9")), true),
            (Some(reply_to("reply|m9|m9.md")), false),
            (Some(reply_to("posted|o1")), false),
            (Some("What they selected".to_string()), false),
            (Some("  ".to_string()), true),
            (None, true),
        ] {
            let e = send(&s, &guest(), "@Lee yes", context.as_deref());
            assert_eq!(to_people(&e), people, "{context:?}");
        }
    }

    #[test]
    fn a_message_to_people_is_never_called_unanswered() {
        let s = shared();
        let mut e = send(&s, &Author::default(), "@Lee ready?", None);
        let Event::Sent { at, .. } = &mut e else {
            panic!()
        };
        *at = s.sent;
        let path = s.threads.path(&s.project.id);
        fs::write(path, format!("{}\n", serde_json::to_string(&e).unwrap())).unwrap();
        // Its ticket is gone from the swarm, which is worth a note for Yoke's own setup message.
        s.says(&[("sous", serde_json::json!({}))], &[]);
        s.looks(270, 1200);
        assert_eq!(s.notes(), Vec::<String>::new());
        let hour = s.sent + 60 * 60 * 1000;
        let due = s.threads.open_index(&s.project.id, |i| i.retries_due(hour));
        assert!(due.unwrap().is_empty());
        // The lead may still answer, so its reply is looked for.
        let open = s.threads.open_index(&s.project.id, |i| i.open(hour));
        assert_eq!(open.unwrap().len(), 1);
    }

    #[test]
    fn yokes_setup_message_and_its_notices_are_not_to_people() {
        let s = shared();
        let setup = s
            .threads
            .send_setup_from_host(&s.rig.bridge, &s.project.id, &s.project, "It's on.", None)
            .unwrap();
        assert!(!to_people(&setup));
        (s.threads)
            .record_notice(&s.project, Some("otter"), None, "a task changed")
            .unwrap();
        assert!(s
            .threads
            .load(&s.project.id)
            .unwrap()
            .iter()
            .all(|e| !to_people(e)));
    }
}
