//! Short conversation excerpts selected by existing agents, verified against the project's
//! public chat before they become shared Library items and saved memories.

use super::*;
use crate::library::Library;
use serde::Deserialize;
use sha2::{Digest, Sha256};

pub(super) const MARKER: &str = "<!-- yoke:moments -->";

/// Recognize malformed requests too, so their excerpts never fall through as ordinary posts.
pub(super) fn is_request(text: &str) -> bool {
    text.trim_start().starts_with("<!-- yoke:moments")
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    from: String,
    moments: Vec<Selection>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    message: String,
    kind: Kind,
    quote: String,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Decision,
    Idea,
    TurningPoint,
}

impl Kind {
    fn label(self) -> &'static str {
        match self {
            Self::Decision => "Decision",
            Self::Idea => "Idea",
            Self::TurningPoint => "Turning point",
        }
    }
}

struct Capture {
    key: String,
    title: String,
    text: String,
    said: crate::said::Said,
}

fn check_autonomy(bridge: &KitchenBridge, project: &Project, from: &str) -> Result<()> {
    let dir = bridge.store().dir();
    let definitions = crate::risk::load(dir)?;
    let cook = if from == agent::chief(project) {
        crate::bridge::CHIEF_OF_STAFF
    } else {
        from
    };
    let level = crate::agent_autonomy::node_level(dir, &definitions, &project.id, cook)?;
    if level < crate::risk::Autonomy::Teammate {
        return Err(BridgeError::Invalid("This agent's autonomy is read-only, so conversation moments cannot be saved automatically.".into()));
    }
    Ok(())
}

impl Threads {
    /// Resolve an excerpt from this project's current public messages. No supplied title or
    /// summary is trusted: all captured words and attribution come from the recorded message.
    fn moment_source(&self, dir: &Path, project: &str, selected: &Selection) -> Result<Capture> {
        let no = || {
            BridgeError::Invalid("That conversation moment is not a short excerpt of a public message in this project.".into())
        };
        let id = selected
            .message
            .strip_prefix("msg-")
            .filter(|s| !s.is_empty())
            .ok_or_else(no)?;
        let quote = selected.quote.trim();
        if quote.is_empty() || quote.chars().count() > 1200 {
            return Err(no());
        }
        let events = self.load(project)?;
        if stays_with_host(&events, id)
            || events.iter().any(|e| matches!(e, Event::Cancelled { id: message, deleted: true, .. } if message == id))
        {
            return Err(no());
        }
        let view = crate::channels::view(dir, project)?;
        let written = crate::channels::written(dir, project)?.through(&view, &events);
        if let Some(channel) = view.placed.get(id) {
            if !view
                .channels
                .iter()
                .any(|c| &c.id == channel && c.people.is_none())
            {
                return Err(no());
            }
        }
        if events.iter().enumerate().any(|(at, e)| {
            crate::channels::message_of(e) == Some(id)
                && crate::channels::private_at(&view, &written, at, e).is_some()
        }) {
            return Err(no());
        }
        let (text, author, group, at) = events
            .iter()
            .rev()
            .find_map(|e| match e {
                Event::Sent {
                    id: message,
                    text,
                    author,
                    group_id,
                    at,
                    ..
                } if message == id && matches!(author.role, Role::Host | Role::Guest) => {
                    Some((text, author, group_id.as_deref(), *at))
                }
                _ => None,
            })
            .ok_or_else(no)?;
        if !text.contains(quote) || !text_only(text).contains(quote) {
            return Err(no());
        }
        if crate::secrets::redact_for_memory(quote) != quote
            || !crate::secrets::redact_for_memory(text).contains(quote)
        {
            return Err(BridgeError::Invalid("That excerpt appears to contain credentials or a secret link. Select a shorter excerpt without them.".into()));
        }
        let mut hash = Sha256::new();
        for value in [project, group.unwrap_or(id), quote] {
            hash.update(value.as_bytes());
            hash.update([0]);
        }
        let key = format!("moment-{:x}", hash.finalize());
        let name = display_name(&author.name);
        let (by, label, authority) = if author.role == Role::Guest {
            (
                format!("Invited person {name}"),
                format!("{} from an invited person", selected.kind.label()),
                "; this is not the Owner's approval",
            )
        } else {
            (name, selected.kind.label().to_string(), "")
        };
        Ok(Capture {
            key,
            title: format!("{}: {}", label, quote.chars().take(80).collect::<String>()),
            text: format!("{label}\n\n{quote}\n\nSaid by {by}{authority}\nSource: msg-{id}"),
            said: crate::said::Said {
                by,
                at: at - at % 60_000,
                message: Some(id.to_string()),
            },
        })
    }

    pub(super) fn agent_moments(
        &self,
        bridge: &KitchenBridge,
        project: &Project,
        post: &Outgoing,
        deliver: &dyn Fn() -> bool,
    ) -> Result<()> {
        let note = format!("moments-{}-{}", post.file, short_hash(&post.text));
        let request = post
            .text
            .trim_start()
            .strip_prefix(MARKER)
            .and_then(|body| serde_json::from_str::<Request>(body.trim()).ok());
        let Some(request) = request.filter(|r| (1..=5).contains(&r.moments.len())) else {
            return bridge.note_outbox(
                project,
                &post.file,
                OutboxNote::Refused,
                "A conversation-moment request needs an agent and one to five short excerpts.",
            );
        };
        let result = (|| -> Result<(usize, usize)> {
            if agent::member(bridge, project, &request.from)? != agent::Member::Agent {
                return Err(BridgeError::Invalid(
                    "Only this project's agents can capture conversation moments.".into(),
                ));
            }
            let dir = bridge.store().dir();
            // Validate the whole batch before the first write.
            for selected in &request.moments {
                self.moment_source(dir, &project.id, selected)?;
            }
            let library = Library::of(dir, &project.id)?;
            let mut added = 0;
            let mut processed = std::collections::HashSet::new();
            for selected in &request.moments {
                if !deliver() {
                    return Err(BridgeError::Failed(
                        "Conversation capture waits for Resume.".into(),
                    ));
                }
                check_autonomy(bridge, project, &request.from)?;
                let capture = self.moment_source(dir, &project.id, selected)?;
                processed.insert(capture.key.clone());
                if library.has_moment(&capture.key)? {
                    continue;
                }
                if !Library::moment_memory(bridge.store(), &project.id, &capture.key, false)? {
                    let provider = bridge.store().storage(&project.id)?.memories;
                    bridge.store().with_memory(&project.id, provider, || {
                        // The Memory lock can have waited behind a person's edit or provider move.
                        if !deliver() {
                            return Err(BridgeError::Failed(
                                "Conversation capture waits for Resume.".into(),
                            ));
                        }
                        check_autonomy(bridge, project, &request.from)?;
                        self.moment_source(dir, &project.id, selected)?;
                        crate::beads::remember_excerpt(
                            bridge,
                            project,
                            &capture.key,
                            &capture.text,
                            &capture.said,
                            &request.from,
                        )?;
                        Library::moment_memory(bridge.store(), &project.id, &capture.key, true)?;
                        Ok(())
                    })?;
                }
                if !deliver() {
                    return Err(BridgeError::Failed(
                        "Conversation capture waits for Resume.".into(),
                    ));
                }
                check_autonomy(bridge, project, &request.from)?;
                // The Memory provider may have waited on another Mac. Check the source again
                // before placing its words in the shared Library.
                let capture = self.moment_source(dir, &project.id, selected)?;
                if Library::keep_artifact(
                    bridge.store(),
                    &project.id,
                    crate::library::Artifact::Moment {
                        key: &capture.key,
                        title: &capture.title,
                        text: &capture.text,
                        kind: selected.kind.label(),
                    },
                    &request.from,
                    now_ms(),
                )?
                .is_some()
                {
                    added += 1;
                }
            }
            Ok((processed.len(), added))
        })();
        match result {
            Ok((count, added)) => {
                let receipt = serde_json::json!({"status":"complete", "count":count, "new":added});
                bridge.note_outbox(
                    project,
                    &post.file,
                    OutboxNote::Receipt,
                    &receipt.to_string(),
                )?;
                if added > 0 {
                    let noun = if added == 1 { "moment" } else { "moments" };
                    self.agent_note(
                        &project.id,
                        &note,
                        &format!("Added {added} conversation {noun} to the Library. To undo a capture, remove its Library item and saved Memory."),
                    )?;
                }
                Ok(())
            }
            Err(BridgeError::Invalid(why)) => {
                bridge.note_outbox(project, &post.file, OutboxNote::Refused, &why)
            }
            Err(error) => Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::bridge::tests::Rig;
    use crate::chat::{Author, Event, Role, Threads};
    use crate::library::Library;
    use serde_json::json;
    use std::fs;

    fn setup() -> (Rig, crate::store::Project, Threads) {
        let rig = Rig::new();
        let p = rig.project("box", "ad", "/");
        let p = rig.bridge.store().set_chief(&p.id, "AD").unwrap();
        rig.bridge
            .store()
            .change_storage(
                &p.id,
                |mut plan| {
                    plan.memories = crate::storage::Memories::Markdown;
                    Ok(plan)
                },
                |_, save| {
                    save()?;
                    Ok(())
                },
            )
            .unwrap();
        let t = Threads::new(rig.bridge.store().dir());
        let sent = |id: &str, text: &str| Event::Sent {
            id: id.into(),
            at: 1,
            text: text.into(),
            to: p.id.clone(),
            label: "P".into(),
            cook: None,
            context: None,
            author: Author {
                name: "Pat".into(),
                role: Role::Host,
                ..Default::default()
            },
            ticket: None,
            group_id: None,
            unwatched: false,
        };
        t.append(
            &p.id,
            &[
                sent(
                    "01PLAN",
                    "Let's launch the small pilot on Friday. We decided to keep it invite-only.",
                ),
                sent(
                    "01IDEA",
                    "An idea: use a shared sketch to collect everyone's feedback.",
                ),
            ],
        )
        .unwrap();
        (rig, p, t)
    }

    fn ask(rig: &Rig, p: &crate::store::Project, file: &str, body: serde_json::Value) {
        let out = rig.dir.path().join(".yoke/outbox").join(&p.id);
        fs::create_dir_all(&out).unwrap();
        fs::write(out.join(file), format!("<!-- yoke:moments -->\n{body}\n")).unwrap();
    }

    fn selection() -> serde_json::Value {
        json!({"from":"AD", "moments":[
            {"message":"msg-01PLAN","kind":"decision","quote":"We decided to keep it invite-only."},
            {"message":"msg-01IDEA","kind":"idea","quote":"use a shared sketch to collect everyone's feedback."}
        ]})
    }

    #[test]
    fn a_conversation_yields_two_source_linked_library_items_and_memories_without_a_keep_click() {
        let (rig, p, t) = setup();
        ask(&rig, &p, "moments.a.md", selection());
        t.outbox(&rig.bridge, &p.id).unwrap();
        let library = Library::of(rig.bridge.store().dir(), &p.id).unwrap();
        let items = library.list().unwrap();
        assert_eq!(items.len(), 2);
        let words: Vec<String> = items
            .iter()
            .map(|i| String::from_utf8(library.bytes(&i.id).unwrap().1).unwrap())
            .collect();
        assert!(words
            .iter()
            .any(|s| s.contains("We decided to keep it invite-only.") && s.contains("msg-01PLAN")));
        assert!(words
            .iter()
            .any(|s| s.contains("use a shared sketch") && s.contains("msg-01IDEA")));
        let memories = crate::beads::memories(&rig.bridge, &p).unwrap();
        assert_eq!(memories.len(), 2);
        assert!(memories
            .iter()
            .any(|m| m.text.contains("invite-only") && m.text.contains("msg-01PLAN")));
        assert!(items.iter().all(|i| i.added_by == "AD"));
        let path = rig
            .dir
            .path()
            .join(".yoke/outbox")
            .join(&p.id)
            .join("sent/moments.a.md.receipt");
        let receipt: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
        assert_eq!(receipt, json!({"status":"complete","count":2,"new":2}));
    }

    #[test]
    fn an_invited_person_with_the_owners_name_keeps_their_role_in_both_saved_copies() {
        let (rig, p, t) = setup();
        let mut event = t
            .load(&p.id)
            .unwrap()
            .into_iter()
            .find(|e| matches!(e, Event::Sent {id, ..} if id == "01PLAN"))
            .unwrap();
        let quote = "We decided to keep it invite-only, collect feedback from the first small group, and revisit the launch date when their shared sketch is ready.";
        if let Event::Sent {
            author, text, at, ..
        } = &mut event
        {
            *author = Author::guest("g1", "Pat");
            *text = quote.into();
            *at = 123_456_789;
        }
        t.append(&p.id, &[event]).unwrap();
        let mut body = selection();
        body["moments"].as_array_mut().unwrap().truncate(1);
        body["moments"][0]["quote"] = json!(quote);
        ask(&rig, &p, "moments.guest.md", body.clone());
        t.outbox(&rig.bridge, &p.id).unwrap();
        let library = Library::of(rig.bridge.store().dir(), &p.id).unwrap();
        let items = library.list().unwrap();
        assert_eq!(items.len(), 1);
        assert!(items[0].title.contains("invited person"));
        let text = String::from_utf8(library.bytes(&items[0].id).unwrap().1).unwrap();
        assert!(text.contains("Invited person Pat; this is not the Owner's approval"));
        let memories = crate::beads::memories(&rig.bridge, &p).unwrap();
        assert_eq!(memories[0].text, text);
        let said = memories[0].said.as_ref().unwrap();
        assert_eq!(said.by, "Invited person Pat");
        assert_eq!(said.at, 123_420_000);
        assert_eq!(said.message.as_deref(), Some("01PLAN"));
        let reference = library.with_refs(&format!("lib-{}", items[0].id));
        assert!(reference.contains("Read it at"));
        assert!(
            !reference.contains(quote),
            "the excerpt must not be inlined"
        );
        let notes = || {
            t.load(&p.id)
                .unwrap()
                .into_iter()
                .filter(|e| matches!(e, Event::Posted {file, ..} if file.starts_with("moments-")))
                .count()
        };
        let before = notes();
        assert_eq!(before, 1);
        ask(&rig, &p, "moments.guest-again.md", body);
        t.outbox(&rig.bridge, &p.id).unwrap();
        assert_eq!(notes(), before, "a duplicate is quiet");
    }

    #[test]
    fn a_preexisting_memory_keeps_its_text_priority_and_attribution() {
        let (rig, p, t) = setup();
        let body = selection();
        let source = serde_json::from_value(body["moments"][0].clone()).unwrap();
        let capture = t
            .moment_source(rig.bridge.store().dir(), &p.id, &source)
            .unwrap();
        crate::beads::remember(
            &rig.bridge,
            &p,
            &capture.key,
            "Pat's later wording",
            Some(1),
            "Pat",
            60_000,
        )
        .unwrap();
        let before = crate::beads::memories(&rig.bridge, &p).unwrap().remove(0);
        ask(&rig, &p, "moments.existing.md", body);
        t.outbox(&rig.bridge, &p.id).unwrap();
        let after = crate::beads::memories(&rig.bridge, &p)
            .unwrap()
            .into_iter()
            .find(|m| m.key == capture.key)
            .unwrap();
        assert_eq!(after, before);
        assert_eq!(
            Library::of(rig.bridge.store().dir(), &p.id)
                .unwrap()
                .list()
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn a_secret_excerpt_cannot_drop_its_label_or_shorten_a_key_to_evade_detection() {
        for (text, quote, allowed) in [
            ("The staging password is hunter2.", "hunter2", false),
            (
                "The key is sk-FAKEEXAMPLE012345678901234567890123456789.",
                "sk-FAKEEXAMPLE012",
                false,
            ),
            (
                "We decided to start a small pilot. The staging password is hunter2.",
                "We decided to start a small pilot.",
                true,
            ),
        ] {
            let (rig, p, t) = setup();
            let mut event = t.load(&p.id).unwrap()[0].clone();
            if let Event::Sent {
                id, text: source, ..
            } = &mut event
            {
                *id = "01LABEL".into();
                *source = text.into();
            }
            t.append(&p.id, &[event]).unwrap();
            ask(
                &rig,
                &p,
                "moments.label.md",
                json!({"from":"AD","moments":[{"message":"msg-01LABEL","kind":"decision","quote":quote}]}),
            );
            t.outbox(&rig.bridge, &p.id).unwrap();
            assert_eq!(
                Library::of(rig.bridge.store().dir(), &p.id)
                    .unwrap()
                    .list()
                    .unwrap()
                    .len(),
                usize::from(allowed)
            );
            assert_eq!(
                crate::beads::memories(&rig.bridge, &p).unwrap().len(),
                usize::from(allowed)
            );
        }
    }

    #[test]
    fn credentials_are_refused_but_ordinary_links_ids_and_paths_are_kept() {
        for (quote, allowed) in [
            (
                r#"Use the demo key: \"sk-FAKEEXAMPLE012345678901234567890123456789\"."#,
                false,
            ),
            (
                "Use https://example.org/notes at /Projects/demo/notes.md for task-demo.1.",
                true,
            ),
        ] {
            let (rig, p, t) = setup();
            let mut event = t.load(&p.id).unwrap()[0].clone();
            if let Event::Sent { id, text, .. } = &mut event {
                *id = "01REFERENCE".into();
                *text = quote.into();
            }
            t.append(&p.id, &[event]).unwrap();
            ask(
                &rig,
                &p,
                "moments.reference.md",
                json!({"from":"AD","moments":[{"message":"msg-01REFERENCE","kind":"idea","quote":quote}]}),
            );
            t.outbox(&rig.bridge, &p.id).unwrap();
            let expected = usize::from(allowed);
            assert_eq!(
                Library::of(rig.bridge.store().dir(), &p.id)
                    .unwrap()
                    .list()
                    .unwrap()
                    .len(),
                expected
            );
            assert_eq!(
                crate::beads::memories(&rig.bridge, &p).unwrap().len(),
                expected
            );
            if !allowed {
                let why = fs::read_to_string(
                    rig.dir
                        .path()
                        .join(".yoke/outbox")
                        .join(&p.id)
                        .join("sent/moments.reference.md.why"),
                )
                .unwrap();
                assert!(why.contains("credentials"));
                assert!(!why.contains("FAKEEXAMPLE"));
            }
        }
    }

    #[test]
    fn another_file_with_the_same_selection_does_not_duplicate_or_restore_removed_moments() {
        let (rig, p, t) = setup();
        ask(&rig, &p, "moments.a.md", selection());
        t.outbox(&rig.bridge, &p.id).unwrap();
        let library = Library::of(rig.bridge.store().dir(), &p.id).unwrap();
        let items = library.list().unwrap();
        assert_eq!(items.len(), 2);
        library
            .remove(&items[0].id, "Pat", crate::chat::now_ms())
            .unwrap();
        let memory = crate::beads::memories(&rig.bridge, &p).unwrap().remove(0);
        crate::beads::forget(&rig.bridge, &p, &memory.key, "Pat").unwrap();
        ask(&rig, &p, "moments.b.md", selection());
        t.outbox(&rig.bridge, &p.id).unwrap();
        assert_eq!(library.list().unwrap().len(), 1);
        assert_eq!(crate::beads::memories(&rig.bridge, &p).unwrap().len(), 1);
    }

    #[test]
    fn an_invented_excerpt_or_unknown_message_saves_nothing() {
        for (message, quote) in [
            ("msg-01PLAN", "Launch worldwide today"),
            ("msg-ELSEWHERE", "We decided to keep it invite-only."),
        ] {
            let (rig, p, t) = setup();
            ask(
                &rig,
                &p,
                "moments.bad.md",
                json!({"from":"AD","moments":[{"message":message,"kind":"decision","quote":quote}]}),
            );
            t.outbox(&rig.bridge, &p.id).unwrap();
            let why = rig
                .dir
                .path()
                .join(".yoke/outbox")
                .join(&p.id)
                .join("sent/moments.bad.md.why");
            assert!(!fs::read_to_string(why).unwrap().is_empty());
            assert!(Library::of(rig.bridge.store().dir(), &p.id)
                .unwrap()
                .list()
                .unwrap()
                .is_empty());
            assert!(crate::beads::memories(&rig.bridge, &p).unwrap().is_empty());
        }
    }
    #[test]
    fn private_and_formerly_private_messages_cannot_supply_captures() {
        for opened in [false, true] {
            let (rig, p, t) = setup();
            let dir = rig.bridge.store().dir();
            let (channel, _) = crate::channels::add(
                dir,
                &p.id,
                "Small group",
                None,
                Some(vec!["Pat".into()]),
                "Pat",
            )
            .unwrap();
            let mut secret = t.load(&p.id).unwrap()[0].clone();
            if let Event::Sent { id, text, .. } = &mut secret {
                *id = "01SECRET".into();
                *text = "The private pilot uses a different budget.".into();
            }
            crate::channels::place(dir, &p.id, "01SECRET", &channel.id).unwrap();
            t.append(&p.id, &[secret]).unwrap();
            if opened {
                crate::channels::set_people(dir, &p.id, &channel.id, None, "Pat").unwrap();
            }
            ask(
                &rig,
                &p,
                "moments.private.md",
                json!({"from":"AD","moments":[{"message":"msg-01SECRET","kind":"decision","quote":"The private pilot uses a different budget."}]}),
            );
            t.outbox(&rig.bridge, &p.id).unwrap();
            assert!(
                Library::of(dir, &p.id).unwrap().list().unwrap().is_empty(),
                "opened: {opened}"
            );
            assert!(
                crate::beads::memories(&rig.bridge, &p).unwrap().is_empty(),
                "opened: {opened}"
            );
        }
    }

    #[test]
    fn host_only_messages_are_never_captured() {
        let (rig, p, t) = setup();
        let mut message = t.load(&p.id).unwrap()[0].clone();
        if let Event::Sent { id, text, .. } = &mut message {
            *id = "01PERSONAL".into();
            *text = format!("{} Private budget details.", crate::chat::IMESSAGE_MARK);
        }
        t.append(&p.id, &[message]).unwrap();
        ask(
            &rig,
            &p,
            "moments.personal.md",
            json!({"from":"AD","moments":[{"message":"msg-01PERSONAL","kind":"decision","quote":"Private budget details."}]}),
        );
        t.outbox(&rig.bridge, &p.id).unwrap();
        assert!(Library::of(rig.bridge.store().dir(), &p.id)
            .unwrap()
            .list()
            .unwrap()
            .is_empty());
        assert!(crate::beads::memories(&rig.bridge, &p).unwrap().is_empty());
    }

    #[test]
    fn stop_leaves_the_request_waiting_and_resume_captures_it() {
        let (rig, p, t) = setup();
        ask(&rig, &p, "moments.stop.md", selection());
        t.outbox_with_delivery(&rig.bridge, &p.id, false).unwrap();
        let library = Library::of(rig.bridge.store().dir(), &p.id).unwrap();
        assert!(library.list().unwrap().is_empty());
        assert!(crate::beads::memories(&rig.bridge, &p).unwrap().is_empty());
        let out = rig.dir.path().join(".yoke/outbox").join(&p.id);
        assert!(out.join("claimed/moments.stop.md").exists());
        assert!(!out.join("sent/moments.stop.md").exists());
        t.outbox(&rig.bridge, &p.id).unwrap();
        assert_eq!(library.list().unwrap().len(), 2);
    }

    #[test]
    fn a_read_only_agent_cannot_capture_automatically() {
        let (rig, p, t) = setup();
        let definitions = crate::risk::Definitions {
            autonomy: Some(crate::risk::Autonomy::Intern),
            ..Default::default()
        };
        crate::risk::save(rig.bridge.store().dir(), &definitions).unwrap();
        ask(&rig, &p, "moments.readonly.md", selection());
        t.outbox(&rig.bridge, &p.id).unwrap();
        assert!(Library::of(rig.bridge.store().dir(), &p.id)
            .unwrap()
            .list()
            .unwrap()
            .is_empty());
        assert!(crate::beads::memories(&rig.bridge, &p).unwrap().is_empty());
    }

    #[test]
    fn an_invalid_batch_captures_nothing_even_when_its_first_excerpt_is_valid() {
        for change in ["extra", "too_many", "not_agent"] {
            let (rig, p, t) = setup();
            let mut body = selection();
            match change {
                "extra" => body["moments"][1]["title"] = json!("An invented title"),
                "too_many" => body["moments"] = json!(vec![body["moments"][0].clone(); 6]),
                _ => body["from"] = json!("not-a-project-agent"),
            }
            ask(&rig, &p, "moments.invalid.md", body);
            t.outbox(&rig.bridge, &p.id).unwrap();
            assert!(
                Library::of(rig.bridge.store().dir(), &p.id)
                    .unwrap()
                    .list()
                    .unwrap()
                    .is_empty(),
                "{change}"
            );
            assert!(
                crate::beads::memories(&rig.bridge, &p).unwrap().is_empty(),
                "{change}"
            );
        }
    }

    #[test]
    fn a_library_write_failure_keeps_the_request_and_preserves_a_later_memory_deletion() {
        let (rig, p, t) = setup();
        let library_dir = rig.bridge.store().dir().join("library").join(&p.id);
        fs::create_dir_all(&library_dir).unwrap();
        let blocked = library_dir.join("files");
        fs::write(&blocked, "not a directory").unwrap();
        ask(&rig, &p, "moments.retry.md", selection());
        let out = rig.dir.path().join(".yoke/outbox").join(&p.id);
        fs::File::options()
            .write(true)
            .open(out.join("moments.retry.md"))
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH)
            .unwrap();
        fs::write(out.join("later.memory.md"), "<!-- yoke:memory -->\n{}").unwrap();
        let failed = t.outbox(&rig.bridge, &p.id).unwrap();
        assert!(!failed.errors.is_empty());
        assert!(
            out.join("claimed/later.memory.md").exists(),
            "later Memory requests cannot pass the failed capture"
        );
        let library = Library::of(rig.bridge.store().dir(), &p.id).unwrap();
        assert!(library.list().unwrap().is_empty());
        let kept = crate::beads::memories(&rig.bridge, &p).unwrap();
        assert_eq!(kept.len(), 1);
        crate::beads::forget(&rig.bridge, &p, &kept[0].key, "Pat").unwrap();
        fs::remove_file(blocked).unwrap();
        t.outbox(&rig.bridge, &p.id).unwrap();
        assert_eq!(library.list().unwrap().len(), 2);
        let kept = crate::beads::memories(&rig.bridge, &p).unwrap();
        assert_eq!(kept.len(), 1);
    }

    #[test]
    fn a_chiefs_own_read_only_level_is_not_raised_by_the_project_level() {
        let (rig, p, t) = setup();
        let defs = crate::risk::load(rig.bridge.store().dir()).unwrap();
        crate::agent_autonomy::set(
            rig.bridge.store().dir(),
            &defs,
            &p.id,
            crate::bridge::CHIEF_OF_STAFF,
            crate::agent_autonomy::Setting {
                level: Some(crate::risk::Autonomy::Intern),
                ..Default::default()
            },
            "Pat",
            false,
            0,
        )
        .unwrap();
        ask(&rig, &p, "moments.own-level.md", selection());
        t.outbox(&rig.bridge, &p.id).unwrap();
        assert!(Library::of(rig.bridge.store().dir(), &p.id)
            .unwrap()
            .list()
            .unwrap()
            .is_empty());
        assert!(crate::beads::memories(&rig.bridge, &p).unwrap().is_empty());
    }

    #[test]
    fn copies_sent_to_two_agents_are_one_source_moment() {
        let (rig, p, t) = setup();
        let source = t.load(&p.id).unwrap()[0].clone();
        for id in ["01COPYA", "01COPYB"] {
            let mut copy = source.clone();
            if let Event::Sent {
                id: message,
                group_id,
                ..
            } = &mut copy
            {
                *message = id.into();
                *group_id = Some("01GROUP".into());
            }
            t.append(&p.id, &[copy]).unwrap();
            ask(
                &rig,
                &p,
                &format!("moments.{id}.md"),
                json!({"from":"AD","moments":[{"message":format!("msg-{id}"),"kind":"decision","quote":"We decided to keep it invite-only."}]}),
            );
            t.outbox(&rig.bridge, &p.id).unwrap();
        }
        assert_eq!(
            Library::of(rig.bridge.store().dir(), &p.id)
                .unwrap()
                .list()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(crate::beads::memories(&rig.bridge, &p).unwrap().len(), 1);
    }

    #[test]
    fn a_deleted_message_is_not_available_for_a_capture() {
        let (rig, p, t) = setup();
        // A recorded deletion, as cancel_one writes it, keeps the original line in the file.
        t.append(
            &p.id,
            &[Event::Cancelled {
                id: "01PLAN".into(),
                at: 3,
                deleted: true,
            }],
        )
        .unwrap();
        ask(&rig, &p, "moments.deleted.md", selection());
        t.outbox(&rig.bridge, &p.id).unwrap();
        assert!(Library::of(rig.bridge.store().dir(), &p.id)
            .unwrap()
            .list()
            .unwrap()
            .is_empty());
        assert!(crate::beads::memories(&rig.bridge, &p).unwrap().is_empty());
    }

    #[test]
    fn stop_between_the_checkpoint_and_memory_write_leaves_both_copies_waiting() {
        let (rig, p, t) = setup();
        ask(&rig, &p, "moments.before-memory.md", selection());
        let checkpoint = rig
            .bridge
            .store()
            .dir()
            .join("library")
            .join(&p.id)
            .join("items.json");
        let going = || !checkpoint.exists();
        assert!(t.read_outbox(&rig.bridge, &p.id, false, &going).is_empty());
        assert!(
            checkpoint.exists(),
            "Stop follows the checkpoint, before the provider write"
        );
        assert!(crate::beads::memories(&rig.bridge, &p).unwrap().is_empty());
        let library = Library::of(rig.bridge.store().dir(), &p.id).unwrap();
        assert!(library.list().unwrap().is_empty());
        t.outbox(&rig.bridge, &p.id).unwrap();
        assert_eq!(library.list().unwrap().len(), 2);
        assert_eq!(crate::beads::memories(&rig.bridge, &p).unwrap().len(), 2);
    }

    #[test]
    fn stop_after_memory_is_saved_leaves_the_library_write_for_resume() {
        let (rig, p, t) = setup();
        ask(&rig, &p, "moments.mid-stop.md", selection());
        let saved = rig.bridge.store().dir().join("saved-memories").join(&p.id);
        let stopped = std::cell::Cell::new(false);
        let going = || {
            if saved.exists() {
                stopped.set(true);
            }
            !stopped.get()
        };
        let errors = t.read_outbox(&rig.bridge, &p.id, false, &going);
        assert!(
            stopped.get(),
            "the first Memory write must precede this Stop"
        );
        assert!(errors.is_empty());
        assert_eq!(crate::beads::memories(&rig.bridge, &p).unwrap().len(), 1);
        let library = Library::of(rig.bridge.store().dir(), &p.id).unwrap();
        assert!(library.list().unwrap().is_empty());
        let out = rig.dir.path().join(".yoke/outbox").join(&p.id);
        assert!(out.join("claimed/moments.mid-stop.md").exists());
        t.outbox(&rig.bridge, &p.id).unwrap();
        assert_eq!(library.list().unwrap().len(), 2);
        assert_eq!(crate::beads::memories(&rig.bridge, &p).unwrap().len(), 2);
    }
}
