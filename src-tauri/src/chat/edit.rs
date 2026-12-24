//! Editing a sent message. The thread's file is never rewritten for it: an `Event::Edited` line says
//! the new words, and whoever reads the thread puts them in the message ([`fold_edits`]), so search,
//! quotes, shares and a message asked again all go by what it says now. An edit changes the words
//! alone: the files and pictures the message carries stay as they were sent.
use super::*;

const NOT_YOURS: &str = "you can edit only your own messages";
const NOT_EDITABLE: &str = "that message can't be edited";
const NO_WORDS: &str = "write something first, or delete the message";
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
        // Its words were taken out (`blank_words`), which takes what it carried too.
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

impl Threads {
    /// Change what `message` says to `words`, for the host who wrote it (or room member `member`,
    /// when one asks), in every send of it when it went to several agents. Each agent it went to is
    /// told the new words first, so one that can't be told leaves the message as it was; editing
    /// again finishes one that stopped partway. `may` says, by the agent each send went to, whether
    /// a member's words may go to it; it is asked once for each send whose words change.
    pub fn edit(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        message: &str,
        words: &str,
        member: Option<&str>,
        may: &dyn Fn(Option<&str>) -> std::result::Result<(), String>,
    ) -> Result<()> {
        let invalid = |why: &str| Err(BridgeError::Invalid(why.into()));
        let p = bridge.store().get_project(thread)?;
        if crate::bd_mirror::kept_here(&p)
            && crate::project_chat::synced(bridge.store().dir(), &p.id)
        {
            return invalid(crate::room::EDIT_MOVED);
        }
        let words = words.trim();
        let events = self.load(thread)?;
        let Some(by) = events.iter().find_map(|e| writer(e, message)) else {
            return invalid("no such message in this thread");
        };
        let theirs = match member {
            None => by.role == Role::Host,
            Some(m) => by.role == Role::Guest && by.id == m,
        };
        if !theirs {
            return invalid(NOT_YOURS);
        }
        let group = events.iter().find_map(|e| match e {
            Event::Sent { id, group_id, .. } if id == message => Some(group_id.clone()),
            _ => None,
        });
        let Some(group) = group else {
            return invalid(NOT_EDITABLE);
        };
        if words.is_empty() {
            return invalid(NO_WORDS);
        }
        if words_end(words) != words.len() || words.lines().any(picture) {
            return invalid(NO_NEW_FILES);
        }
        if words.contains(MARK) {
            return invalid(NOT_EDITABLE);
        }
        let sends: Vec<(&str, &str, Option<&str>)> = (events.iter())
            .filter_map(|e| match e {
                Event::Sent {
                    id,
                    text,
                    cook,
                    group_id,
                    ..
                } if id == message || (group.is_some() && *group_id == group) => {
                    Some((id.as_str(), text.as_str(), cook.as_deref()))
                }
                _ => None,
            })
            .collect();
        for (id, text, _) in &sends {
            let said = &text[..words_end(text)];
            // A picture among the words would go with them: it stays only after them.
            let fixed = text.contains(MARK) || said.lines().any(picture);
            if fixed || events.iter().any(|e| deletes(e, id)) {
                return invalid(NOT_EDITABLE);
            }
        }
        let changed = (sends.iter()).filter(|(_, text, _)| text[..words_end(text)].trim() != words);
        for (_, _, cook) in changed.clone() {
            may(*cook).map_err(BridgeError::Invalid)?;
        }
        for (id, _, _) in changed {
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
        let _active = self
            .agent_enter(thread, message)
            .map_err(|_| BridgeError::Invalid(BEING_UPDATED.into()))?;
        let _route = front_desk::lock_route(bridge, message)?;
        // Read again now nothing else can change it: it may have been deleted or answered since.
        let events = self.load(thread)?;
        let sent = events.iter().find(|e| {
            matches!(e, Event::Sent { id, .. } if id == message)
                && !events.iter().any(|c| deletes(c, message))
        });
        let Some(Event::Sent {
            to,
            text,
            author,
            cook,
            ticket,
            ..
        }) = sent
        else {
            return Err(BridgeError::Invalid(NOT_EDITABLE.into()));
        };
        let route = (ticket.as_deref())
            .and_then(|t| crate::limit_move::ticket_route(bridge.store(), to, t));
        let helper = front_desk::queued_helper(bridge, message)?;
        let has_it = (helper.as_deref())
            .or_else(|| route.as_ref().map(|r| r.cook.as_str()))
            .or(cook.as_deref());
        bridge.edit_to_sous(
            &bridge.store().get_project(to)?,
            &crate::bridge::Edit {
                id: message,
                was: &text[..words_end(text)],
                words,
                cook: has_it,
                guest: (author.role == Role::Guest).then_some(author.name.as_str()),
                answered: front_desk::ended(&events, message),
            },
        )?;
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

    fn any(_: Option<&str>) -> std::result::Result<(), String> {
        Ok(())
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
        let edit = |words: &str| threads.edit(&rig.bridge, &p.id, &id, words, None, &any);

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
        // The window's copy, read by its cursor, says the same.
        let shown = threads.history(&p.id).unwrap();
        assert!(matches!(&shown[0], Event::Sent { text, .. } if *text == now));

        // The same words again: nothing to tell and nothing to write.
        edit(" Ship on Tuesday\n").unwrap();
        assert_eq!(
            (told(&rig).len(), threads.load(&p.id).unwrap().len()),
            (1, 2)
        );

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
    fn an_edit_the_agent_cant_be_told_of_isnt_made() {
        let rig = Rig::new();
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let threads = Threads::new(rig.bridge.store().dir());
        let e = threads.send(&rig.bridge, &p.id, &p, "one").unwrap();
        let Event::Sent { id, .. } = e else { panic!() };
        std::fs::write(rig.dir.path().join("ticket-fails"), "no kitchen").unwrap();
        assert!(threads
            .edit(&rig.bridge, &p.id, &id, "two", None, &any)
            .is_err());
        assert_eq!(sent(&threads, &p.id), ["one"]);
    }

    #[test]
    fn deleting_an_edited_message_takes_every_wording_of_it() {
        let rig = Rig::new();
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let threads = Threads::new(rig.bridge.store().dir());
        let e = threads.send(&rig.bridge, &p.id, &p, "firstword").unwrap();
        let Event::Sent { id, .. } = e else { panic!() };
        for words in ["secondword", "thirdword"] {
            threads
                .edit(&rig.bridge, &p.id, &id, words, None, &any)
                .unwrap();
        }
        assert_eq!(sent(&threads, &p.id), ["thirdword"]);
        threads.delete(&rig.bridge, &p.id, &id, None).unwrap();
        let file = rig
            .bridge
            .store()
            .dir()
            .join(format!("threads/{}.jsonl", p.id));
        let kept = std::fs::read_to_string(file).unwrap();
        for w in ["firstword", "secondword", "thirdword"] {
            assert!(!kept.contains(w), "{w}: {kept}");
        }
        assert!(threads
            .edit(&rig.bridge, &p.id, &id, "back", None, &any)
            .is_err());
        assert_eq!(sent(&threads, &p.id), [""]);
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
            .edit(&rig.bridge, &p.id, &id, "Ship on Tuesday", None, &any)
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
            .edit(&rig.bridge, &p.id, &id, "Ship on Tuesday", None, &any)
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
            .edit(&rig.bridge, &p.id, &first, "Ship on Tuesday", None, &any)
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
