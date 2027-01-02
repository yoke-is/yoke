//! Editing a sent message. The thread's file is never rewritten for it: an `Event::Edited` line says
//! the new words, and whoever reads the thread puts them in the message ([`fold_edits`]), so search,
//! quotes, shares and a message asked again all go by what it says now. An edit changes the words
//! alone: the files and pictures the message carries stay as they were sent.
use super::*;

const NOT_YOURS: &str = "you can edit only your own messages";
const NOT_EDITABLE: &str = "that message can't be edited";
const ON_SERVER: &str =
    "messages can't be edited in this project, since its chat is on Yoke's server";
const STILL_GOING: &str = "that message hasn't reached its agent yet; try again in a moment";
const NO_WORDS: &str = "write something first, or delete the message";
const YOURS_ALONE: &str =
    "that names one of your iMessages, which stays with you; take it out, or send a new message";
const NO_NEW_FILES: &str = "an edit can't add files or pictures; send them in a new message";
/// How Yoke's own marks in a text start; one that has them isn't only what the person wrote.
const MARK: &str = "<!-- yoke:";

/// Whether `line` is only a picture, as the thread or the window's copy of it holds one.
fn picture(line: &str) -> bool {
    let line = line.trim();
    image_line(line).is_some()
        || (line.starts_with("![")
            && line.contains(&format!("]({IMAGE_REF}"))
            && line.ends_with(')'))
}

/// Where the list of files and the pictures `withAttachments` (src/attachLogic.ts) put at the end
/// of `text` start, blank lines before them included: its length when it carries none.
/// `wordsEnd` in src/editLogic.ts finds the same place; both run test-fixtures/message-words.json.
fn words_end(text: &str) -> usize {
    let mut lines: Vec<(usize, &str)> = Vec::new();
    let mut at = 0;
    for l in text.split('\n') {
        lines.push((at, l));
        at += l.len() + 1;
    }
    let mut n = lines.len();
    let mut pictures = lines.len();
    while n > 0 && (lines[n - 1].1.trim().is_empty() || picture(lines[n - 1].1)) {
        n -= 1;
        if picture(lines[n].1) {
            pictures = n;
        }
    }
    let mut files = n;
    while files > 0 && lines[files - 1].1.starts_with("- /") {
        files -= 1;
    }
    let listed = files < n
        && files > 0
        && lines[files - 1].1 == "Attached:"
        && (files == 1 || lines[files - 2].1.is_empty());
    let mut start = if listed { files - 1 } else { pictures };
    if start == lines.len() {
        return text.len();
    }
    while start > 0 && lines[start - 1].1.trim().is_empty() {
        start -= 1;
    }
    match start {
        0 => 0,
        // Just past the last line of words, without its line break.
        n => lines[n - 1].0 + lines[n - 1].1.len(),
    }
}

/// `text` saying `words`, with the files and pictures it carries.
fn reworded(text: &str, words: &str) -> String {
    let carried = text[words_end(text)..].trim_start_matches(['\n', '\r', ' ', '\t']);
    match (words.is_empty(), carried.is_empty()) {
        (true, _) => String::new(),
        (_, true) => words.to_string(),
        _ => format!("{words}\n\n{carried}"),
    }
}

/// Put each edited message's newest words in it. Doing it again changes nothing.
pub(crate) fn fold_edits(events: &mut [Event]) {
    let edits: HashMap<String, String> = (events.iter())
        .filter_map(|e| match e {
            Event::Edited { id, text, .. } => Some((id.clone(), text.clone())),
            _ => None,
        })
        .collect();
    if edits.is_empty() {
        return;
    }
    for e in events {
        if let Event::Sent { id, text, .. } = e {
            if let Some(words) = edits.get(id).filter(|_| !text.is_empty()) {
                *text = reworded(text, words);
            }
        }
    }
}

/// The ids of every send of the host's `message`: one, or one for each agent it went to. Refused
/// for anyone else's, and for one no agent was given.
pub(super) fn own_sends<'a>(events: &'a [Event], message: &str) -> Result<Vec<&'a str>> {
    let invalid = |why: &str| Err(BridgeError::Invalid(why.into()));
    let Some(Event::Sent {
        author,
        group_id,
        unwatched,
        ..
    }) = sent_with_id(events, message)
    else {
        return invalid(NOT_EDITABLE);
    };
    // Yoke sends some of its own under the host's name, unwatched.
    if author.role != Role::Host || *unwatched {
        return invalid(NOT_YOURS);
    }
    Ok((events.iter())
        .filter_map(|e| match e {
            Event::Sent {
                id, group_id: g, ..
            } if id == message || (g.is_some() && g == group_id) => Some(id.as_str()),
            _ => None,
        })
        .collect())
}

impl Threads {
    /// Change what the host's `message` says to `words`, in every send of it when it went to
    /// several agents. Each agent it went to is told the new words first, so one that can't be
    /// told leaves the message as it was; editing again finishes one that stopped partway.
    pub fn edit(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        message: &str,
        words: &str,
    ) -> Result<()> {
        let invalid = |why: &str| Err(BridgeError::Invalid(why.into()));
        let p = bridge.store().get_project(thread)?;
        if crate::bd_mirror::kept_here(&p)
            && crate::project_chat::synced(bridge.store().dir(), &p.id)
        {
            return invalid(ON_SERVER);
        }
        let words = words.trim();
        let events = self.load(thread)?;
        let sends = own_sends(&events, message)?;
        if words.is_empty() {
            return invalid(NO_WORDS);
        }
        if words_end(words) != words.len() || words.lines().any(picture) {
            return invalid(NO_NEW_FILES);
        }
        if words.contains(MARK) {
            return invalid(NOT_EDITABLE);
        }
        // Everyone in the project, and the agent's own session, would get it.
        if quotes_private(&events, words, None) {
            return invalid(YOURS_ALONE);
        }
        let mut changed = Vec::new();
        for id in sends {
            let text = editable(&events, id)?;
            if text[..words_end(text)].trim() != words {
                changed.push(id);
            }
        }
        for id in changed {
            self.edit_one(bridge, thread, id, words)?;
        }
        Ok(())
    }

    /// Tell the agent that has the send `message` its new words, then record them.
    fn edit_one(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        message: &str,
        words: &str,
    ) -> Result<()> {
        let _turn = (self.turn_within(thread, message, edit_pause::TURN_WAIT)?)
            .ok_or_else(|| BridgeError::Invalid(BEING_UPDATED.into()))?;
        let _route = front_desk::lock_route(bridge, message)?;
        // Read again now nothing else can change it: it may have been deleted or answered since.
        let events = self.load(thread)?;
        let text = editable(&events, message)?;
        let Some(Event::Sent { to, cook, .. }) = sent_with_id(&events, message) else {
            return Err(BridgeError::Invalid(NOT_EDITABLE.into()));
        };
        let told = self.told_new_words(bridge, thread, message, words)?;
        {
            let route = ticket_of(&events, message)
                .and_then(|t| crate::limit_move::ticket_route(bridge.store(), to, t));
            let helper = front_desk::helper_now(bridge, to, message)?;
            let recorded = (self.handoff_now(bridge, to, message)?)
                .map(|(agent, ..)| agent)
                .filter(|agent| agent != crate::bridge::CHIEF_OF_STAFF);
            let has_it = (helper.as_deref())
                .or(recorded.as_deref())
                .or_else(|| route.as_ref().map(|r| r.cook.as_str()))
                .or(cook.as_deref());
            let e = crate::bridge::Edit {
                id: message,
                was: &text[..words_end(text)],
                words,
                cook: has_it,
                answered: front_desk::ended(&events, message),
            };
            let project = bridge.store().get_project(to)?;
            if !told {
                bridge.edit_to_sous(&project, &e)?;
            }
            bridge.edit_kept(&project, &e);
        }
        let _w = self.write.lock().unwrap_or_else(|e| e.into_inner());
        self.append(
            thread,
            &[Event::Edited {
                id: message.to_string(),
                at: now_ms(),
                text: words.to_string(),
            }],
        )?;
        Ok(())
    }
}

/// What the send `id` says, when that can be changed.
fn editable<'a>(events: &'a [Event], id: &str) -> Result<&'a str> {
    let invalid = |why: &str| Err(BridgeError::Invalid(why.into()));
    let Some(e @ Event::Sent { text, .. }) = sent_with_id(events, id) else {
        return invalid(NOT_EDITABLE);
    };
    // A picture among the words would go with them: it stays only after them.
    let fixed = text.contains(MARK) || text[..words_end(text)].lines().any(picture);
    let cancelled = (events.iter()).any(|e| matches!(e, Event::Cancelled { id: c, .. } if c == id));
    if fixed || cancelled || private_to_host(e) || given_to_no_agent(e) {
        return invalid(NOT_EDITABLE);
    }
    // One the front line answered itself went to no agent.
    if !deliver::went(events, id) && !front_desk::ended(events, id) {
        return invalid(STILL_GOING);
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;

    #[test]
    fn the_words_of_a_message_end_where_the_window_says_they_do() {
        #[derive(serde::Deserialize)]
        struct Case {
            name: String,
            text: String,
            words: String,
        }
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../../../test-fixtures/message-words.json"))
                .unwrap();
        assert!(cases.len() > 5);
        for c in cases {
            assert_eq!(&c.text[..words_end(&c.text)], c.words, "{}", c.name);
        }
    }

    fn sent(threads: &Threads, thread: &str) -> Vec<String> {
        let texts = threads.load(thread).unwrap().into_iter();
        texts
            .filter_map(|e| match e {
                Event::Sent { text, .. } => Some(text),
                _ => None,
            })
            .collect()
    }

    fn told(rig: &Rig) -> Vec<String> {
        let calls = rig.calls().into_iter();
        calls
            .filter(|c| c.iter().any(|a| a == "--notice"))
            .map(|c| c.last().unwrap().clone())
            .collect()
    }

    #[test]
    fn an_edit_changes_the_words_keeps_the_files_and_tells_the_agent() {
        let rig = Rig::new();
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let threads = Threads::new(rig.bridge.store().dir());
        let files = "Attached:\n- /tmp/a.txt";
        let e = threads
            .send(
                &rig.bridge,
                &p.id,
                &p,
                &format!("Ship on Monday\n\n{files}"),
            )
            .unwrap();
        let Event::Sent { id, .. } = e else { panic!() };
        let edit = |words: &str| threads.edit(&rig.bridge, &p.id, &id, words);

        edit("Ship on Tuesday").unwrap();
        let now = format!("Ship on Tuesday\n\n{files}");
        assert_eq!(sent(&threads, &p.id), std::slice::from_ref(&now));
        let notices = told(&rig);
        assert_eq!(notices.len(), 1, "{notices:?}");
        for part in [
            id.as_str(),
            "> Ship on Monday",
            "> Ship on Tuesday",
            "Go by the new words",
        ] {
            assert!(notices[0].contains(part), "{part}: {}", notices[0]);
        }
        // The project's log says who edited, and not the words.
        let log = crate::audit::read(rig.bridge.store().dir(), &p.id).unwrap();
        let entry = log.entries.iter().find(|e| e.kind == "edit").unwrap();
        let me = rig.bridge.host_author().name;
        assert!(!me.is_empty());
        assert_eq!(entry.action, format!("{me} edited a message"));
        assert_eq!(entry.actor.name, me);
        assert!(!serde_json::to_string(entry).unwrap().contains("Tuesday"));
        // The window's copy, read by its cursor, says the same.
        let shown = threads.history(&p.id).unwrap();
        assert!(matches!(&shown[0], Event::Sent { text, .. } if *text == now));

        // The same words again: nothing to tell and nothing to write.
        edit(" Ship on Tuesday\n").unwrap();
        let edits = threads.load(&p.id).unwrap().into_iter();
        let edits = edits.filter(|e| matches!(e, Event::Edited { .. })).count();
        assert_eq!((told(&rig).len(), edits), (1, 1));

        // What can't be an edit leaves everything as it is.
        for bad in [
            "",
            "  \n",
            "x\n\nAttached:\n- /etc/passwd",
            "x <!-- yoke:imessage -->",
        ] {
            assert!(edit(bad).is_err(), "{bad:?}");
        }
        assert_eq!(sent(&threads, &p.id), [now]);
        assert_eq!(told(&rig).len(), 1);
    }

    #[test]
    fn new_words_that_name_one_of_the_hosts_imessages_are_refused() {
        let rig = Rig::new();
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let threads = Threads::new(rig.bridge.store().dir());
        let private = format!("{IMESSAGE_MARK}c1 m1 {IMESSAGE_PRIVATE} -->\nCall the bank");
        let send = |text: &str| match threads.send(&rig.bridge, &p.id, &p, text).unwrap() {
            Event::Sent { id, .. } => id,
            other => panic!("{other:?}"),
        };
        let (theirs, id) = (send(&private), send("Ship on Monday"));
        let edit = |words: &str| threads.edit(&rig.bridge, &p.id, &id, words);
        let refused = edit(&format!("See msg-{theirs}")).unwrap_err().to_string();
        assert!(refused.contains("one of your iMessages"), "{refused}");
        assert!(told(&rig).is_empty());
        edit(&format!("See msg-{id}")).unwrap();
    }

    #[test]
    fn an_edit_the_agent_cant_be_told_of_isnt_made() {
        let rig = Rig::new();
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let threads = Threads::new(rig.bridge.store().dir());
        let e = threads.send(&rig.bridge, &p.id, &p, "one").unwrap();
        let Event::Sent { id, .. } = e else { panic!() };
        std::fs::write(rig.dir.path().join("ticket-fails"), "no kitchen").unwrap();
        assert!(threads.edit(&rig.bridge, &p.id, &id, "two").is_err());
        assert_eq!(sent(&threads, &p.id), ["one"]);
    }

    #[test]
    fn a_deleted_message_or_one_of_yokes_own_cant_be_edited() {
        let rig = Rig::new();
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let threads = Threads::new(rig.bridge.store().dir());
        let e = threads.send(&rig.bridge, &p.id, &p, "first").unwrap();
        let Event::Sent { id, .. } = e else { panic!() };
        threads.edit(&rig.bridge, &p.id, &id, "second").unwrap();
        threads.delete(&rig.bridge, &p.id, &id).unwrap();
        let before = told(&rig).len();
        let e = threads.edit(&rig.bridge, &p.id, &id, "back").unwrap_err();
        assert!(e.to_string().contains("can't be edited"), "{e}");
        let theirs = Event::Sent {
            id: "g1".into(),
            at: now_ms(),
            to: p.id.clone(),
            label: "Concierge".into(),
            cook: None,
            text: "theirs".into(),
            context: None,
            author: Author::guest("m1", "Sam"),
            ticket: Some("t9".into()),
            group_id: None,
            unwatched: false,
        };
        threads.append(&p.id, &[theirs]).unwrap();
        let e = threads.edit(&rig.bridge, &p.id, "g1", "mine").unwrap_err();
        assert!(e.to_string().contains("only your own"), "{e}");
        assert_eq!(told(&rig).len(), before);
    }

    #[test]
    fn a_kept_copy_of_a_waiting_message_says_its_new_words() {
        let rig = Rig::new();
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let threads = Threads::new(rig.bridge.store().dir());
        let e = threads
            .send(&rig.bridge, &p.id, &p, "Ship on Monday")
            .unwrap();
        let Event::Sent { id, .. } = e else { panic!() };
        let dir = rig.bridge.store().dir();
        assert!(
            crate::waiting::kept(dir, &id).is_some(),
            "the test needs a waiting copy"
        );
        threads
            .edit(&rig.bridge, &p.id, &id, "Ship on Tuesday")
            .unwrap();
        let body = crate::waiting::kept(dir, &id).unwrap().body;
        assert!(body.contains("> Ship on Tuesday"), "{body}");
    }

    #[test]
    fn a_cook_reads_the_edit_in_its_own_copy_as_said_to_it() {
        let rig = Rig::with_status(COOKS);
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let threads = Threads::new(rig.bridge.store().dir());
        let id = to_cook(&rig, &threads, &p, "cx", None);
        threads
            .edit(&rig.bridge, &p.id, &id, "Ship on Tuesday")
            .unwrap();
        let notices = told(&rig);
        assert!(
            notices[0].contains("Tell cx to go by the new words"),
            "{notices:?}"
        );
        let kept = crate::waiting::kept(rig.bridge.store().dir(), &id).unwrap();
        assert_eq!(kept.agent, "cx");
        assert!(kept.body.contains("> Ship on Tuesday"), "{}", kept.body);
        assert!(
            !kept.body.contains("your cook") && !kept.body.contains("Tell cx"),
            "{}",
            kept.body
        );
    }

    #[test]
    fn an_edit_that_reached_only_one_agent_is_finished_by_the_same_words() {
        let rig = Rig::with_status(COOKS);
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let threads = Threads::new(rig.bridge.store().dir());
        let first = to_cook(&rig, &threads, &p, "cx", Some("G"));
        to_cook(&rig, &threads, &p, "dee", Some("G"));
        let half = Event::Edited {
            id: first.clone(),
            at: now_ms(),
            text: "Ship on Tuesday".into(),
        };
        threads.append(&p.id, &[half]).unwrap();
        assert_eq!(sent(&threads, &p.id), ["Ship on Tuesday", "Ship on Monday"]);
        threads
            .edit(&rig.bridge, &p.id, &first, "Ship on Tuesday")
            .unwrap();
        assert_eq!(
            sent(&threads, &p.id),
            ["Ship on Tuesday", "Ship on Tuesday"]
        );
        let notices = told(&rig);
        assert!(
            notices.len() == 1 && notices[0].contains("your cook dee"),
            "{notices:?}"
        );
    }

    const COOKS: &str = r#"{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle"},{"name":"cx","role":"eng","state":"idle"},{"name":"dee","role":"eng","state":"idle"}]}"#;

    fn to_cook(
        rig: &Rig,
        threads: &Threads,
        p: &Project,
        cook: &str,
        group: Option<&str>,
    ) -> String {
        let group = group.map(str::to_string);
        let e = threads.send_from_host(
            &rig.bridge,
            &p.id,
            p,
            Some(cook),
            "Ship on Monday",
            None,
            group,
            &[],
            false,
            None,
        );
        match e.unwrap() {
            Event::Sent { id, .. } => id,
            other => panic!("{other:?}"),
        }
    }
}
