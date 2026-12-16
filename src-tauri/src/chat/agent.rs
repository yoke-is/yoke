//! Agent requests use the existing atomic outbox and SSH bridge. Only roster
//! names route work; message text is never treated as a shell command.

use super::*;
use sha2::{Digest, Sha256};

pub(super) const MARKER: &str = "<!-- yoke:agent-chat -->";
const MAX_IN_FLIGHT: usize = 8;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    from: String,
    text: String,
}

fn chief(project: &Project) -> &str {
    if project.chief.trim().is_empty() {
        "Concierge"
    } else {
        project.chief.trim()
    }
}

fn slug(name: &str) -> String {
    name.split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-")
        .to_ascii_lowercase()
}

fn invalid(message: &str) -> BridgeError {
    BridgeError::Invalid(message.into())
}

/// What a request's `@name` turned out to be.
enum Destination {
    /// An agent in `project`'s swarm, by its name there: `sous` for the Concierge.
    Agent { project: Project, cook: String },
    /// A session the host connected to the sending project.
    Session,
}

/// Why a request to the connected session `name` goes no further.
fn no_session_delivery(name: &str) -> BridgeError {
    invalid(&format!(
        "{name} is a connected session, and Yoke can't deliver messages to those yet."
    ))
}

fn route(
    bridge: &KitchenBridge,
    source: &Project,
    request: &Request,
) -> Result<(Destination, AgentPeer)> {
    // These names enter the preamble as identity, so reject syntax and invisible
    // characters rather than silently rewriting a claimed sender's name.
    if request.from.is_empty()
        || request.from.len() > NAME_MAX
        || !request
            .from
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || " ._-".contains(c))
    {
        return Err(invalid("agent sender must be a roster name"));
    }
    // Connected sessions are in a file here; reading the roster can mean asking another Mac.
    if request.from != chief(source)
        && !crate::session_members::connected(bridge.store(), &source.id, &request.from)
        && !bridge
            .status(source)?
            .agents
            .iter()
            .any(|a| a.name == request.from)
    {
        return Err(invalid(
            "agent sender is not in this project's roster or connected to it",
        ));
    }
    let text = request.text.trim();
    let rest = text
        .strip_prefix('@')
        .ok_or_else(|| invalid("agent message must start with @agent"))?;
    let end = rest
        .find(|c: char| !(c.is_ascii_alphanumeric() || "_.-".contains(c)))
        .unwrap_or(rest.len());
    let handle = rest[..end].trim_end_matches(['.', '-']);
    if handle.is_empty()
        || rest[end..]
            .trim_matches(|c: char| c.is_whitespace() || ",:".contains(c))
            .is_empty()
    {
        return Err(invalid("say something after @agent"));
    }
    let projects = bridge.store().load_projects()?.unwrap_or_default();
    let matches: Vec<_> = projects
        .into_iter()
        .filter(|p| {
            chief(p).eq_ignore_ascii_case(handle) || slug(&p.name) == handle.to_ascii_lowercase()
        })
        .collect();
    // A repeated Concierge name is ambiguous: use the unique project slug.
    if matches.len() > 1 {
        return Err(invalid("ambiguous @agent; use its unique project name"));
    }
    if let Some(target) = matches.into_iter().next() {
        let peer = AgentPeer {
            name: chief(&target).into(),
            project: target.id.clone(),
            mac: None,
        };
        let concierge = Destination::Agent {
            project: target,
            cook: "sous".into(),
        };
        return Ok((concierge, peer));
    }
    crate::agents::check_cook(handle)?;
    let peer = AgentPeer {
        name: handle.into(),
        project: source.id.clone(),
        mac: None,
    };
    if bridge
        .status(source)?
        .agents
        .iter()
        .any(|a| a.name == handle && a.role != "sous")
    {
        let agent = Destination::Agent {
            project: source.clone(),
            cook: handle.into(),
        };
        return Ok((agent, peer));
    }
    // Last, so a session never gets what was meant for an agent that shares its name.
    if crate::session_members::connected(bridge.store(), &source.id, handle) {
        return Ok((Destination::Session, peer));
    }
    Err(invalid(
        "unknown @agent; use a project's Concierge or an agent here",
    ))
}

impl Threads {
    pub(super) fn agent_outbox(
        &self,
        bridge: &KitchenBridge,
        source: &Project,
        post: &Outgoing,
        deliver: &dyn Fn() -> bool,
    ) -> Result<bool> {
        self.agent_outbox_with_transport(
            bridge,
            source,
            post,
            deliver,
            &crate::agent_transport::Ssh::in_threads(bridge, self),
        )
    }

    pub(crate) fn agent_outbox_with_transport(
        &self,
        bridge: &KitchenBridge,
        source: &Project,
        post: &Outgoing,
        deliver: &dyn Fn() -> bool,
        transport: &dyn crate::agent_transport::Transport,
    ) -> Result<bool> {
        let events = self.load(&source.id)?;
        let hash = format!("{:x}", Sha256::digest(post.text.as_bytes()));
        // A replay of the same bytes must not ticket twice. A corrected request
        // may reuse a filename; ordinary posts do not reserve agent requests.
        if let Some(id) = events.iter().find_map(|e| match e {
            Event::AgentChat {
                id,
                file: Some(file),
                request_hash: old,
                reply_to: None,
                ..
            } if file == &post.file && old.as_ref().is_none_or(|old| old == &hash) => Some(id),
            _ => None,
        }) {
            let result_id = format!("not-delivered-{id}");
            if events
                .iter()
                .any(|event| matches!(event, Event::AgentChat { id, .. } if id == &result_id))
            {
                self.not_delivered_note(
                    &source.id,
                    id,
                    crate::remote_recovery::running(bridge).is_ok(),
                )?;
            } else if !self.dispatch_confirmed(id) {
                self.uncertain_note(&source.id, id)?;
            } else {
                self.agent_note(
                    &source.id,
                    &format!("agent-replay-{id}.md"),
                    "This agent request was recorded earlier. It was not sent again.",
                )?;
            }
            return Ok(true);
        }
        let parsed = serde_json::from_str::<Request>(post.text[MARKER.len()..].trim())
            .map_err(|_| invalid("invalid agent request JSON; expected from and text"))
            .and_then(|request| {
                let (destination, to) = route(bridge, source, &request)?;
                if to.project == source.id && to.name == request.from {
                    return Err(invalid("an agent cannot message itself."));
                }
                match destination {
                    Destination::Agent { project, cook } => Ok((request, (project, cook, to))),
                    Destination::Session => Err(no_session_delivery(&to.name)),
                }
            });
        let (request, (target, cook, to)) = match parsed {
            Ok(value) => value,
            Err(error) => {
                eprintln!("yoke: agent outbox {}: {error}", source.id);
                let explanation = match error {
                    BridgeError::Invalid(message) => message,
                    _ => {
                        "Yoke couldn't check the project's agents. Check that its Mac is connected."
                            .into()
                    }
                };
                return self
                    .agent_note(
                        &source.id,
                        &post.file,
                        &format!("Agent request was not sent: {explanation}"),
                    )
                    .map(|()| true);
            }
        };
        self.dispatch_agent(
            source,
            post,
            (request, (target, cook, to)),
            None,
            deliver,
            transport,
        )
    }

    fn dispatch_agent(
        &self,
        source: &Project,
        post: &Outgoing,
        routed: (Request, (Project, String, AgentPeer)),
        resend_of: Option<String>,
        deliver: &dyn Fn() -> bool,
        transport: &dyn crate::agent_transport::Transport,
    ) -> Result<bool> {
        let (request, (target, cook, to)) = routed;
        let events = self.load(&source.id)?;
        let hash = format!("{:x}", Sha256::digest(post.text.as_bytes()));
        let open = open_messages(&events, now_ms());
        let in_flight = events.iter().filter(|event| matches!(event, Event::AgentChat { id, reply_to: None, .. } if open.iter().any(|(pending, _)| pending == id))).count();
        if in_flight >= MAX_IN_FLIGHT {
            if resend_of.is_some() {
                return Err(invalid("wait for an answer before sending another request"));
            }
            return self.agent_note(&source.id, &post.file, "Agent request was not sent: this project already has eight unanswered agent requests. Wait for an answer before submitting another request.").map(|()| true);
        }
        // Checking a cook's roster may have waited on SSH. A stop that landed
        // during that check leaves the file queued, without reserving an id.
        if !deliver() {
            return Ok(false);
        }
        let id = crate::store::new_id();
        let from = AgentPeer {
            name: request.from,
            project: source.id.clone(),
            mac: None,
        };
        let _active = self.agent_enter(&source.id, &id)?;
        let message = crate::agent_transport::Message {
            id: id.clone(),
            at: now_ms(),
            from: from.clone(),
            to: to.clone(),
            text: request.text.clone(),
            resend_of: resend_of.clone(),
        };
        let event = Event::AgentChat {
            id: message.id.clone(),
            at: message.at,
            from: message.from.clone(),
            to: message.to.clone(),
            text: message.text.clone(),
            file: Some(post.file.clone()),
            reply_to: None,
            is_final: false,
            request_hash: Some(hash),
            activity: None,
            observed: None,
            resend_of: resend_of.clone(),
        };
        {
            let _write = self.write.lock().unwrap_or_else(|e| e.into_inner());
            let fresh = self.load(&source.id)?;
            if let Some(original) = &resend_of {
                if fresh.iter().any(
                    |e| matches!(e, Event::AgentChat {resend_of:Some(old),..} if old==original),
                ) {
                    return Ok(true);
                }
                if !open_messages(&fresh, now_ms())
                    .iter()
                    .any(|(id, _)| id == original)
                {
                    return Err(invalid("this request is no longer open"));
                }
            }
            let fresh_open = open_messages(&fresh, now_ms());
            if fresh.iter().filter(|e|matches!(e,Event::AgentChat {id,reply_to:None,..} if fresh_open.iter().any(|(pending,_)|pending==id))).count() >= MAX_IN_FLIGHT {
                return Err(invalid("wait for an answer before sending another request"));
            }
            self.append(&source.id, &[event])?;
        }
        match transport.send(&target, &cook, &message) {
            Err(error) => {
                eprintln!("yoke: agent request {id}: {error}");
                if matches!(error, BridgeError::NotDelivered(_)) {
                    self.not_delivered_note(&source.id, &id, deliver())?;
                    if let Err(error) = crate::store::write_json(&self.dispatch_path(&id), &false) {
                        crate::report::record(&format!(
                            "not-delivered receipt could not be saved: {error}"
                        ));
                    }
                } else {
                    self.uncertain_note(&source.id, &id)?;
                    crate::store::write_json(&self.dispatch_path(&id), &false)?;
                }
            }
            // The receipt names the recipient's ticket when there is one, so a later check can
            // ask its kitchen whether it was picked up.
            Ok(Some(ticket)) => crate::store::write_json(
                &self.dispatch_path(&id),
                &serde_json::json!({ "ticket": ticket }),
            )?,
            Ok(None) => crate::store::write_json(&self.dispatch_path(&id), &true)?,
        }
        Ok(true)
    }

    pub(super) fn resend_agent(
        &self,
        bridge: &KitchenBridge,
        source: &Project,
        original: &Event,
        deliver: &dyn Fn() -> bool,
    ) -> Result<()> {
        let Event::AgentChat {
            id, from, to, text, ..
        } = original
        else {
            return Err(invalid("not an agent request"));
        };
        let request = Request {
            from: from.name.clone(),
            text: text.clone(),
        };
        let (destination, peer) = route(bridge, source, &request)?;
        if &peer != to {
            return Err(invalid(
                "the recipient changed; check the request before sending again",
            ));
        }
        let Destination::Agent { project, cook } = destination else {
            return Err(no_session_delivery(&peer.name));
        };
        let post = Outgoing {
            file: format!("host-resend-{}.md", crate::store::new_id()),
            text: format!(
                "{MARKER}\n{}",
                serde_json::json!({"from":from.name,"text":text})
            ),
        };
        if !self.dispatch_agent(
            source,
            &post,
            (request, (project, cook, peer)),
            Some(id.clone()),
            deliver,
            &crate::agent_transport::Ssh::in_threads(bridge, self),
        )? {
            return Err(invalid("requests are paused by Stop"));
        }
        Ok(())
    }

    /// Says once that an agent request is waiting in the outbox rather than holding it silently.
    /// Stop or an automatic review can hold it, and either can start while the outbox is read, so
    /// the note names both. It names no sender or recipient, since agent coordination stays off
    /// what a room's guests see.
    pub(super) fn held_agent_note(&self, thread: &str, post: &Outgoing) -> Result<()> {
        let key = held_key(thread, post);
        if self
            .held_notes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&key)
        {
            return Ok(());
        }
        let file = format!("agent-held-{}.md", &key[key.len() - 16..]);
        self.agent_note(thread, &file, "Held: an agent request is waiting in this project's outbox. Yoke sends it once Stop is off and no automatic review is running.")?;
        self.held_notes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key);
        Ok(())
    }

    /// Forgets that `post` was held, once it has gone out.
    pub(super) fn held_agent_sent(&self, thread: &str, post: &Outgoing) {
        self.held_notes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&held_key(thread, post));
    }

    fn agent_note(&self, thread: &str, file: &str, text: &str) -> Result<()> {
        let _write = self.write.lock().unwrap_or_else(|e| e.into_inner());
        if self.load(thread)?.iter().any(|e| matches!(e, Event::Posted { file: old_file, text: old_text, .. } if old_file == file && old_text == text)) { return Ok(()); }
        self.append(
            thread,
            &[Event::Posted {
                id: crate::store::new_id(),
                at: now_ms(),
                file: file.into(),
                text: text.into(),
            }],
        )?;
        Ok(())
    }

    /// Where an attempt's outcome is kept: `{"ticket": id}` (or `true` when kitchen gave no id)
    /// once delivery was confirmed, false when the attempt ended unconfirmed. Missing while the
    /// attempt is under way.
    pub(super) fn dispatch_path(&self, id: &str) -> PathBuf {
        self.dir.join("agent-dispatches").join(format!("{id}.json"))
    }

    fn not_delivered_note(&self, thread: &str, request: &str, attention: bool) -> Result<()> {
        let _write = self.write.lock().unwrap_or_else(|e| e.into_inner());
        let events = self.load(thread)?;
        let id = format!("not-delivered-{request}");
        if events
            .iter()
            .any(|event| matches!(event, Event::AgentChat { id: old, .. } if old == &id))
        {
            return Ok(());
        }
        let Some(to) = events.iter().find_map(|event| match event {
            Event::AgentChat {
                id,
                from,
                reply_to: None,
                ..
            } if id == request => Some(from.clone()),
            _ => None,
        }) else {
            return Err(invalid("missing agent request"));
        };
        self.append(thread, &[Event::AgentChat {
            id, at: now_ms(), from: AgentPeer { name: "Yoke".into(), project: thread.into(), mac: None }, to,
            text: format!("{}Agent message was not delivered. Review the remote agent before submitting a new request. It was not resent automatically.", if attention { "<!-- yoke:needs-answer -->\n" } else { "" }),
            file: None, reply_to: Some(request.into()), is_final: true, request_hash: None, activity: None, observed: None, resend_of: None,
        }])?;
        Ok(())
    }

    /// A receipt is `true` or `{"ticket": …}` once kitchen took the request, `false` otherwise.
    fn receipt(&self, id: &str) -> Option<serde_json::Value> {
        serde_json::from_slice(&fs::read(self.dispatch_path(id)).ok()?).ok()
    }

    /// The ticket request `id` became in its recipient's swarm, when the receipt names one.
    pub(super) fn dispatch_ticket(&self, id: &str) -> Option<String> {
        Some(self.receipt(id)?.get("ticket")?.as_str()?.to_string())
    }

    pub(super) fn dispatch_confirmed(&self, id: &str) -> bool {
        match self.receipt(id) {
            Some(serde_json::Value::Bool(ok)) => ok,
            Some(serde_json::Value::Object(o)) => o.contains_key("ticket"),
            _ => false,
        }
    }

    fn uncertain_note(&self, thread: &str, id: &str) -> Result<()> {
        self.agent_note(thread, &format!("agent-uncertain-{id}.md"), "Yoke could not confirm delivery of this agent request. It will not resend automatically: the other Mac may have accepted it. Check the recipient before submitting a new file.")
    }
}

pub(super) fn replies(events: &[Event], id: &str, replies: &[Reply]) -> Option<Vec<Event>> {
    let (from, to) = events.iter().find_map(|e| match e {
        Event::AgentChat {
            id: request,
            from,
            to,
            reply_to: None,
            ..
        } if request == id => Some((from, to)),
        _ => None,
    })?;
    let seen: HashSet<_> = events
        .iter()
        .filter_map(|e| match e {
            Event::AgentChat {
                reply_to: Some(request),
                file: Some(file),
                ..
            } if request == id => Some(file),
            _ => None,
        })
        .collect();
    Some(
        replies
            .iter()
            .filter(|reply| !seen.contains(&reply.file))
            .map(|reply| Event::AgentChat {
                id: crate::store::new_id(),
                at: now_ms(),
                from: to.clone(),
                to: from.clone(),
                text: reply.text.clone(),
                file: Some(reply.file.clone()),
                reply_to: Some(id.into()),
                is_final: reply.is_final,
                request_hash: None,
                activity: None,
                observed: None,
                resend_of: None,
            })
            .collect(),
    )
}

/// One held request: its outbox file and words, within `thread`.
fn held_key(thread: &str, post: &Outgoing) -> String {
    let hash = Sha256::digest(format!("{}\n{}", post.file, post.text).as_bytes());
    format!("{thread}/{hash:x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(
        rig: &crate::bridge::tests::Rig,
        source: &Project,
        file: &str,
        from: &str,
        text: &str,
    ) {
        let dir = rig.dir.path().join(".yoke/outbox").join(&source.id);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join(file),
            format!("{MARKER}\n{}", serde_json::json!({"from":from,"text":text})),
        )
        .unwrap();
    }

    fn pair(rig: &crate::bridge::tests::Rig) -> Project {
        let source = rig.project("box", "ad", "/");
        let source = rig.bridge.store().set_chief(&source.id, "AD").unwrap();
        let target = rig.project("box", "ap", "/");
        rig.bridge.store().set_chief(&target.id, "AP").unwrap();
        source
    }

    #[test]
    fn a_held_request_says_so_once_and_sends_on_resume() {
        let rig = crate::bridge::tests::Rig::new();
        let source = pair(&rig);
        let t = Threads::new(rig.bridge.store().dir());
        request(&rig, &source, "ask.md", "AD", "@AP ping");
        let held = |t: &Threads| {
            t.load(&source.id)
                .unwrap()
                .into_iter()
                .filter(|e| matches!(e, Event::Posted { text, .. } if text.starts_with("Held:")))
                .count()
        };
        for _ in 0..3 {
            t.outbox_while(&rig.bridge, &source.id, &|| false).unwrap();
        }
        assert_eq!(held(&t), 1);
        assert!(!rig.calls().iter().any(|a| a[0] == "ticket"));
        // A restart forgets what it noted, and finds the note already in the thread.
        let restarted = Threads::new(rig.bridge.store().dir());
        restarted
            .outbox_while(&rig.bridge, &source.id, &|| false)
            .unwrap();
        assert_eq!(held(&restarted), 1);
        let Some(Event::Posted { text, .. }) = restarted.load(&source.id).unwrap().pop() else {
            panic!("expected the note")
        };
        assert!(!text.contains("AD") && !text.contains("ping"), "{text}");
        restarted
            .outbox_while(&rig.bridge, &source.id, &|| true)
            .unwrap();
        assert_eq!(rig.calls().iter().filter(|a| a[0] == "ticket").count(), 1);
        assert_eq!(held(&restarted), 1);
    }

    #[test]
    fn the_same_request_text_held_again_from_a_new_file_gets_its_own_note() {
        let rig = crate::bridge::tests::Rig::new();
        let source = pair(&rig);
        let t = Threads::new(rig.bridge.store().dir());
        request(&rig, &source, "one.md", "AD", "@AP ping");
        request(&rig, &source, "two.md", "AD", "@AP ping");
        t.outbox_holding(&rig.bridge, &source.id, true, &|| false, None)
            .unwrap();
        let notes = t
            .load(&source.id)
            .unwrap()
            .into_iter()
            .filter(|e| matches!(e, Event::Posted { text, .. } if text.starts_with("Held:")))
            .count();
        assert_eq!(notes, 2);
    }

    #[test]
    fn stopped_and_uncertain_transport_dispatches_are_never_retried() {
        use crate::agent_transport::{Message, Transport};
        struct Uncertain(std::cell::Cell<usize>);
        impl Transport for Uncertain {
            fn send(&self, _: &Project, _: &str, _: &Message) -> Result<Option<String>> {
                self.0.set(self.0.get() + 1);
                Err(invalid("connection lost after acceptance"))
            }
        }
        let rig = crate::bridge::tests::Rig::new();
        let source = pair(&rig);
        let threads = Threads::new(rig.bridge.store().dir());
        let transport = Uncertain(Default::default());
        let post = Outgoing {
            file: "uncertain.md".into(),
            text: format!("{MARKER}\n{{\"from\":\"AD\",\"text\":\"@AP hello\"}}"),
        };
        assert!(!threads
            .agent_outbox_with_transport(&rig.bridge, &source, &post, &|| false, &transport)
            .unwrap());
        assert!(threads.load(&source.id).unwrap().is_empty());
        assert_eq!(transport.0.get(), 0);
        for _ in 0..2 {
            assert!(threads
                .agent_outbox_with_transport(&rig.bridge, &source, &post, &|| true, &transport)
                .unwrap());
        }
        assert_eq!(transport.0.get(), 1);
        let events = threads.load(&source.id).unwrap();
        assert!(
            matches!(&events[..], [Event::AgentChat { id, .. }, Event::Posted { text, .. }] if !threads.dispatch_confirmed(id) && text.contains("could not confirm delivery"))
        );
        assert!(!rig.calls().iter().any(|call| call[0] == "ticket"));
    }

    #[test]
    fn selected_transport_gets_the_durable_canonical_request_once() {
        use crate::agent_transport::{Message, Transport};
        struct Capture<'a> {
            threads: &'a Threads,
            source: &'a str,
            calls: std::cell::RefCell<Vec<Message>>,
        }
        impl Transport for Capture<'_> {
            fn send(
                &self,
                target: &Project,
                agent: &str,
                message: &Message,
            ) -> Result<Option<String>> {
                assert_eq!(target.id, message.to.project);
                assert_eq!(agent, "sous");
                let stored = serde_json::to_value(self.threads.load(self.source)?).unwrap();
                assert!(
                    !stored.as_array().unwrap().is_empty(),
                    "request must be durable before dispatch"
                );
                assert_eq!(message.from.mac, None);
                assert_eq!(message.to.mac, None);
                let wire = serde_json::to_value(message).unwrap();
                for field in ["type", "id", "at", "from", "to", "text"] {
                    assert_eq!(stored[0][field], wire[field]);
                }
                assert!(wire.get("ts").is_none() && wire.get("project").is_none());
                self.calls.borrow_mut().push(message.clone());
                Ok(Some("t9".into()))
            }
        }
        let rig = crate::bridge::tests::Rig::new();
        let source = pair(&rig);
        let threads = Threads::new(rig.bridge.store().dir());
        let capture = Capture {
            threads: &threads,
            source: &source.id,
            calls: Default::default(),
        };
        let post = Outgoing {
            file: "ask.md".into(),
            text: format!("{MARKER}\n{{\"from\":\"AD\",\"text\":\"@AP hello\"}}"),
        };
        for _ in 0..2 {
            assert!(threads
                .agent_outbox_with_transport(&rig.bridge, &source, &post, &|| true, &capture)
                .unwrap());
        }
        assert_eq!(capture.calls.borrow().len(), 1);
        assert!(!rig.calls().iter().any(|call| call[0] == "ticket"));
        let id = &capture.calls.borrow()[0].id;
        assert!(threads.dispatch_confirmed(id));
        // The receipt names the recipient's ticket.
        assert_eq!(
            threads.receipt(id),
            Some(serde_json::json!({ "ticket": "t9" }))
        );
    }

    #[test]
    fn a_receipt_reads_as_confirmed_with_or_without_a_ticket_id() {
        let rig = crate::bridge::tests::Rig::new();
        let t = Threads::new(rig.bridge.store().dir());
        let receipt = |id: &str, v: serde_json::Value| {
            crate::store::write_json(&t.dispatch_path(id), &v).unwrap();
            t.dispatch_confirmed(id)
        };
        assert!(receipt("a", serde_json::json!(true)));
        assert!(receipt("b", serde_json::json!({ "ticket": "t1" })));
        assert!(!receipt("c", serde_json::json!(false)));
        assert!(!receipt("d", serde_json::json!({})));
        assert!(!t.dispatch_confirmed("missing"));
    }

    #[test]
    fn a_confirmed_identical_resubmission_gets_a_visible_not_resent_note() {
        let rig = crate::bridge::tests::Rig::new();
        let source = pair(&rig);
        let t = Threads::new(rig.bridge.store().dir());
        request(&rig, &source, "ask.md", "AD", "@AP ping");
        t.outbox(&rig.bridge, &source.id).unwrap();
        request(&rig, &source, "ask.md", "AD", "@AP ping");
        let result = t.outbox(&rig.bridge, &source.id).unwrap();
        assert!(
            matches!(&result.events[..], [Event::AgentChat { .. }, Event::Posted { text, .. }] if text.contains("recorded earlier") && text.contains("was not sent again"))
        );
        assert_eq!(rig.calls().iter().filter(|a| a[0] == "ticket").count(), 1);
    }

    #[test]
    fn a_legacy_request_without_a_hash_is_not_dispatched_again() {
        let rig = crate::bridge::tests::Rig::new();
        let source = pair(&rig);
        let t = Threads::new(rig.bridge.store().dir());
        let legacy: Event = serde_json::from_value(serde_json::json!({
            "type":"agent_chat", "id":"OLDREQUEST", "at":now_ms(),
            "from":{"name":"AD","project":source.id}, "to":{"name":"AP","project":"remote"},
            "text":"@AP ping", "file":"ask.md"
        }))
        .unwrap();
        t.append(&source.id, &[legacy]).unwrap();
        request(&rig, &source, "ask.md", "AD", "@AP ping");
        let result = t.outbox(&rig.bridge, &source.id).unwrap();
        assert!(
            matches!(&result.events[..], [Event::AgentChat { .. }, Event::Posted { text, .. }] if text.contains("could not confirm delivery"))
        );
        assert!(!rig.calls().iter().any(|a| a[0] == "ticket"));
    }

    #[test]
    fn changed_content_can_reuse_a_filename_without_being_dropped() {
        let rig = crate::bridge::tests::Rig::new();
        let source = pair(&rig);
        let t = Threads::new(rig.bridge.store().dir());
        let dir = rig.dir.path().join(".yoke/outbox").join(&source.id);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("ask.md"), "An ordinary post").unwrap();
        t.outbox(&rig.bridge, &source.id).unwrap();
        request(&rig, &source, "ask.md", "AD", "@AP first request");
        t.outbox(&rig.bridge, &source.id).unwrap();
        request(&rig, &source, "ask.md", "AD", "@AP corrected request");
        let result = t.outbox(&rig.bridge, &source.id).unwrap();
        assert_eq!(result.events.len(), 3);
        assert_eq!(rig.calls().iter().filter(|a| a[0] == "ticket").count(), 2);
    }

    #[test]
    fn a_missing_dispatch_receipt_is_reported_without_resending() {
        let rig = crate::bridge::tests::Rig::new();
        let source = pair(&rig);
        request(&rig, &source, "ask.md", "AD", "@AP hello");
        let t = Threads::new(rig.bridge.store().dir());
        let result = t.outbox(&rig.bridge, &source.id).unwrap();
        let Event::AgentChat { id, .. } = &result.events[0] else {
            panic!("a request")
        };
        fs::remove_file(t.dispatch_path(id)).unwrap();
        request(&rig, &source, "ask.md", "AD", "@AP hello");
        let reopened = Threads::new(rig.bridge.store().dir());
        let recovered = reopened.outbox(&rig.bridge, &source.id).unwrap();
        assert!(
            matches!(&recovered.events[..], [Event::AgentChat { .. }, Event::Posted { text, .. }] if text.contains("could not confirm delivery"))
        );
        assert_eq!(rig.calls().iter().filter(|a| a[0] == "ticket").count(), 1);
    }

    #[test]
    fn a_receipt_write_failure_does_not_block_an_ordinary_neighbor() {
        let rig = crate::bridge::tests::Rig::new();
        let source = pair(&rig);
        request(&rig, &source, "ask.md", "AD", "@AP hello");
        let t = Threads::new(rig.bridge.store().dir());
        // Dispatch succeeds, but recording its confirmation cannot create a
        // directory at this path. The reserved request must not be resent.
        fs::create_dir_all(&t.dir).unwrap();
        fs::write(t.dir.join("agent-dispatches"), "blocked directory").unwrap();
        let dir = rig.dir.path().join(".yoke/outbox").join(&source.id);
        fs::write(dir.join("ordinary.md"), "Neighbor update").unwrap();
        let result = t.outbox(&rig.bridge, &source.id).unwrap();
        assert!(result
            .events
            .iter()
            .any(|e| matches!(e, Event::Posted { text, .. } if text == "Neighbor update")));
        assert!(dir.join("sent/ordinary.md").exists());
        assert!(t.outbox_errors.lock().unwrap().contains_key(&source.id));
        assert!(dir.join("claimed/ask.md").exists());
        t.outbox(&rig.bridge, &source.id).unwrap();
        assert_eq!(rig.calls().iter().filter(|a| a[0] == "ticket").count(), 1);
    }

    #[test]
    fn self_requests_are_refused_and_pending_requests_are_bounded() {
        let rig = crate::bridge::tests::Rig::new();
        let source = pair(&rig);
        let t = Threads::new(rig.bridge.store().dir());
        request(&rig, &source, "self.md", "AD", "@AD loop");
        let result = t.outbox(&rig.bridge, &source.id).unwrap();
        assert!(
            matches!(&result.events[..], [Event::Posted { text, .. }] if text.contains("cannot message itself"))
        );
        for n in 0..9 {
            request(&rig, &source, &format!("ask-{n}.md"), "AD", "@AP hello");
        }
        let result = t.outbox(&rig.bridge, &source.id).unwrap();
        assert_eq!(
            rig.calls().iter().filter(|a| a[0] == "ticket").count(),
            MAX_IN_FLIGHT
        );
        assert!(result
            .events
            .iter()
            .any(|e| matches!(e, Event::Posted { text, .. } if text.contains("eight unanswered"))));
    }

    #[test]
    fn project_slugs_and_local_cooks_route_and_ambiguous_chiefs_do_not() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"agents":[{"name":"sous","role":"sous","state":"idle"},{"name":"eng1","role":"eng","state":"idle"}]}"#,
        );
        let source = pair(&rig);
        let first = rig.project("box", "other1", "/");
        let second = rig.project("box", "other2", "/");
        rig.bridge
            .store()
            .rename_project(&first.id, "Pool House Test", None)
            .unwrap();
        let r = |text: &str| {
            route(
                &rig.bridge,
                &source,
                &Request {
                    from: "AD".into(),
                    text: text.into(),
                },
            )
        };
        let agent = |text: &str| match r(text).unwrap().0 {
            Destination::Agent { project, cook } => (project.id, cook),
            Destination::Session => panic!("{text} went to a session"),
        };
        assert!(r("@Concierge hello").is_err());
        assert_eq!(
            agent("@pool-house-test hello"),
            (first.id.clone(), "sous".into())
        );
        assert_eq!(agent("@eng1 hello"), (source.id.clone(), "eng1".into()));
        assert_ne!(second.id, first.id);
    }

    fn tickets(rig: &crate::bridge::tests::Rig) -> Vec<Vec<String>> {
        let mut calls = rig.calls();
        calls.retain(|a| a[0] == "ticket");
        calls
    }

    #[test]
    fn a_session_sends_only_while_the_host_has_it_connected() {
        let rig = crate::bridge::tests::Rig::new();
        let source = pair(&rig);
        let t = Threads::new(rig.bridge.store().dir());
        let ask = |file: &str| {
            request(&rig, &source, file, "Dragon", &format!("@AP {file}"));
            t.outbox(&rig.bridge, &source.id).unwrap().events.pop()
        };
        let refused = |e: Option<Event>| matches!(e, Some(Event::Posted { text, .. }) if text.starts_with("Agent request was not sent: agent sender is not in this project's roster"));
        assert!(refused(ask("before.md")));
        // Connected to another project, it still isn't this one's.
        let other = rig.project("box", "other", "/");
        crate::session_members::connect(&rig.bridge, &other, "Dragon", "Ana").unwrap();
        assert!(refused(ask("elsewhere.md")));
        assert!(tickets(&rig).is_empty());

        crate::session_members::connect(&rig.bridge, &source, "Dragon", "Ana").unwrap();
        let Some(Event::AgentChat { from, to, .. }) = ask("connected.md") else {
            panic!("expected the request in the chat")
        };
        assert_eq!(
            (from.name, from.project),
            ("Dragon".into(), source.id.clone())
        );
        assert_eq!(to.name, "AP");
        assert_eq!(tickets(&rig).len(), 1);

        crate::session_members::disconnect(rig.bridge.store(), &source.id, "Dragon", "Ana")
            .unwrap();
        assert!(refused(ask("after.md")));
        assert_eq!(tickets(&rig).len(), 1);
    }

    #[test]
    fn a_message_to_a_connected_session_says_it_was_not_sent() {
        let rig = crate::bridge::tests::Rig::new();
        let source = pair(&rig);
        crate::session_members::connect(&rig.bridge, &source, "Dragon", "Ana").unwrap();
        let t = Threads::new(rig.bridge.store().dir());
        request(&rig, &source, "ask.md", "AD", "@Dragon are you there?");
        let events = t.outbox(&rig.bridge, &source.id).unwrap().events;
        let [Event::Posted { text, .. }] = &events[..] else {
            panic!("expected one note, got {events:?}")
        };
        assert_eq!(text, "Agent request was not sent: Dragon is a connected session, and Yoke can't deliver messages to those yet.");
        assert!(tickets(&rig).is_empty());
    }

    #[test]
    fn a_damaged_session_list_stops_sessions_but_not_the_swarms_own_agents() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"agents":[{"name":"sous","role":"sous","state":"idle"},{"name":"eng1","role":"eng","state":"idle"}]}"#,
        );
        let source = pair(&rig);
        crate::session_members::connect(&rig.bridge, &source, "Dragon", "Ana").unwrap();
        fs::write(rig.bridge.store().dir().join("session-members.json"), "{").unwrap();
        let t = Threads::new(rig.bridge.store().dir());
        request(&rig, &source, "agent.md", "eng1", "@AP hello");
        request(&rig, &source, "session.md", "Dragon", "@AP hello");
        let events = t.outbox(&rig.bridge, &source.id).unwrap().events;
        assert!(
            matches!(&events[..], [Event::AgentChat { from, .. }, Event::Posted { text, .. }]
                if from.name == "eng1" && text.contains("not in this project's roster")),
            "{events:?}"
        );
        assert_eq!(tickets(&rig).len(), 1);
    }

    #[test]
    fn a_name_a_session_shares_still_means_the_agent_or_concierge() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"agents":[{"name":"sous","role":"sous","state":"idle"},{"name":"eng1","role":"eng","state":"idle"}]}"#,
        );
        let source = pair(&rig);
        // As if the agent joined, and the Concierge was renamed, after the sessions were connected.
        let session = |name: &str| serde_json::json!({"name":name,"by":"Ana","at":1});
        crate::store::write_json(
            &rig.bridge.store().dir().join("session-members.json"),
            &serde_json::json!({ &source.id: [session("eng1"), session("AP")] }),
        )
        .unwrap();
        let t = Threads::new(rig.bridge.store().dir());
        request(&rig, &source, "agent.md", "AD", "@eng1 hello");
        request(&rig, &source, "concierge.md", "AD", "@AP hello");
        t.outbox(&rig.bridge, &source.id).unwrap();
        let went_to = |name: &str| {
            tickets(&rig)
                .iter()
                .filter(|args| args.iter().any(|a| a == name))
                .count()
        };
        assert_eq!((went_to("eng1"), went_to("sous")), (1, 1));
    }

    #[test]
    fn bad_identity_or_target_never_tickets_and_keeps_a_visible_explanation() {
        let rig = crate::bridge::tests::Rig::new();
        let source = rig.project("box", "ad", "/");
        let source = rig.bridge.store().set_chief(&source.id, "AD").unwrap();
        let target = rig.project("box", "ap", "/");
        rig.bridge.store().set_chief(&target.id, "AP").unwrap();
        let t = Threads::new(rig.bridge.store().dir());
        for (n, from, text) in [
            ("syntax", "AD;$(touch bad)", "@AP hi"),
            ("unknown", "stranger", "@AP hi"),
            ("target", "AD", "@missing hi"),
            ("empty", "AD", "@AD"),
            ("plain", "AD", "AP, hi"),
        ] {
            request(&rig, &source, &format!("{n}.md"), from, text);
        }
        let result = t.outbox(&rig.bridge, &source.id).unwrap();
        assert_eq!(result.events.len(), 5);
        assert!(result.events.iter().all(|e| matches!(e, Event::Posted { text, .. } if text.starts_with("Agent request was not sent:"))));
        assert!(!rig.calls().iter().any(|a| a[0] == "ticket"));
    }

    #[test]
    fn stopped_outbox_leaves_agent_requests_queued_but_reads_ordinary_posts() {
        let rig = crate::bridge::tests::Rig::new();
        let source = rig.project("box", "ad", "/");
        let source = rig.bridge.store().set_chief(&source.id, "AD").unwrap();
        let target = rig.project("box", "ap", "/");
        rig.bridge.store().set_chief(&target.id, "AP").unwrap();
        request(&rig, &source, "ask.md", "AD", "@AP hello");
        let dir = rig.dir.path().join(".yoke/outbox").join(&source.id);
        fs::write(dir.join("post.md"), "Ordinary update").unwrap();
        let t = Threads::new(rig.bridge.store().dir());
        let paused = t
            .outbox_with_delivery(&rig.bridge, &source.id, false)
            .unwrap();
        // The held request says so once, beside the ordinary post.
        assert!(matches!(
            &paused.events[..],
            [Event::Posted { text: held, .. }, Event::Posted { text, .. }]
                if held.starts_with("Held:") && text == "Ordinary update"
        ));
        assert!(dir.join("claimed/ask.md").exists());
        assert!(!rig.calls().iter().any(|a| a[0] == "ticket"));
        assert_eq!(t.outbox(&rig.bridge, &source.id).unwrap().events.len(), 3);
        assert_eq!(rig.calls().iter().filter(|a| a[0] == "ticket").count(), 1);
    }

    #[test]
    fn a_stop_during_an_outbox_batch_prevents_the_next_dispatch() {
        let rig = crate::bridge::tests::Rig::new();
        let source = rig.project("box", "ad", "/");
        let source = rig.bridge.store().set_chief(&source.id, "AD").unwrap();
        let target = rig.project("box", "ap", "/");
        rig.bridge.store().set_chief(&target.id, "AP").unwrap();
        request(&rig, &source, "first.md", "AD", "@AP first");
        request(&rig, &source, "second.md", "AD", "@AP second");
        let t = Threads::new(rig.bridge.store().dir());
        let result = t
            .outbox_while(&rig.bridge, &source.id, &|| {
                !rig.calls().iter().any(|a| a[0] == "ticket")
            })
            .unwrap();
        // The first request, then a note that Stop holds the second.
        assert!(matches!(
            &result.events[..],
            [Event::AgentChat { .. }, Event::Posted { text, .. }] if text.starts_with("Held:")
        ));
        assert_eq!(rig.calls().iter().filter(|a| a[0] == "ticket").count(), 1);
        assert!(rig
            .dir
            .path()
            .join(".yoke/outbox")
            .join(&source.id)
            .join("claimed/second.md")
            .exists());
    }

    #[test]
    fn a_stop_during_validation_leaves_the_request_queued() {
        let rig = crate::bridge::tests::Rig::new();
        let source = pair(&rig);
        request(&rig, &source, "ask.md", "AD", "@AP hello");
        let t = Threads::new(rig.bridge.store().dir());
        let checks = std::cell::Cell::new(0);
        let stopped = t
            .outbox_while(&rig.bridge, &source.id, &|| {
                checks.set(checks.get() + 1);
                checks.get() == 1
            })
            .unwrap();
        assert!(stopped.events.is_empty());
        assert!(!t.outbox_errors.lock().unwrap().contains_key(&source.id));
        assert!(!rig.calls().iter().any(|a| a[0] == "ticket"));
        assert_eq!(t.outbox(&rig.bridge, &source.id).unwrap().events.len(), 1);
    }

    #[test]
    fn failed_remote_preflight_is_not_retried_after_a_restart() {
        let rig = crate::bridge::tests::Rig::new();
        let source = rig.project("box", "ad", "/");
        let source = rig.bridge.store().set_chief(&source.id, "AD").unwrap();
        let target = rig.project("down", "ap", "/");
        rig.bridge.store().set_chief(&target.id, "AP").unwrap();
        request(&rig, &source, "ask.md", "AD", "@AP hello");
        let t = Threads::new(rig.bridge.store().dir());
        let first = t.outbox(&rig.bridge, &source.id).unwrap();
        assert!(matches!(
            first.events.first(),
            Some(Event::AgentChat { .. })
        ));
        assert!(first.events.iter().any(|event| matches!(event, Event::AgentChat { text, .. } if text.contains("was not delivered") && text.contains("not resent automatically"))));
        assert!(open_messages(&first.events, now_ms()).is_empty());
        // The outbox ack may have failed; the same claimed filename still must
        // not cause a second dispatch or duplicate the explanation.
        request(&rig, &source, "ask.md", "AD", "@AP hello");
        let reopened = Threads::new(rig.bridge.store().dir());
        assert_eq!(
            reopened.outbox(&rig.bridge, &source.id).unwrap().events,
            first.events
        );
    }

    #[test]
    fn an_unconfirmed_attempt_explains_itself_even_if_its_outcome_cannot_be_saved() {
        let rig = crate::bridge::tests::Rig::new();
        let source = rig.project("box", "ad", "/");
        let source = rig.bridge.store().set_chief(&source.id, "AD").unwrap();
        let target = rig.project("box", "ap", "/");
        rig.bridge.store().set_chief(&target.id, "AP").unwrap();
        // The remote agent is reachable, but the ticket's outcome is unknown.
        fs::write(
            rig.dir.path().join("ticket-fails"),
            "connection closed after write\n",
        )
        .unwrap();
        request(&rig, &source, "ask.md", "AD", "@AP hello");
        let t = Threads::new(rig.bridge.store().dir());
        fs::create_dir_all(&t.dir).unwrap();
        // Outcomes can't be written under a file.
        fs::write(t.dir.join("agent-dispatches"), "").unwrap();
        t.outbox(&rig.bridge, &source.id).unwrap();
        assert!(
            matches!(&t.load(&source.id).unwrap()[..], [Event::AgentChat { .. }, Event::Posted { text, .. }] if text.contains("could not confirm delivery"))
        );
    }

    #[test]
    fn uncertain_ticket_failure_is_not_retried_after_restart() {
        let rig = crate::bridge::tests::Rig::new();
        let source = rig.project("box", "ad", "/");
        let source = rig.bridge.store().set_chief(&source.id, "AD").unwrap();
        let target = rig.project("box", "ap", "/");
        rig.bridge.store().set_chief(&target.id, "AP").unwrap();
        fs::write(
            rig.dir.path().join("ticket-fails"),
            "connection closed after write\n",
        )
        .unwrap();
        request(&rig, &source, "ask.md", "AD", "@AP hello");
        let t = Threads::new(rig.bridge.store().dir());
        let first = t.outbox(&rig.bridge, &source.id).unwrap().events;
        assert!(first.iter().any(|event| matches!(event, Event::Posted { text, .. } if text.contains("could not confirm delivery"))));
        request(&rig, &source, "ask.md", "AD", "@AP hello");
        assert_eq!(
            Threads::new(rig.bridge.store().dir())
                .outbox(&rig.bridge, &source.id)
                .unwrap()
                .events,
            first
        );
        assert_eq!(
            rig.calls()
                .iter()
                .filter(|call| call[0] == "ticket")
                .count(),
            1
        );
    }

    #[test]
    fn overlapping_outbox_polls_dispatch_once() {
        let rig = crate::bridge::tests::Rig::new();
        let source = rig.project("box", "ad", "/");
        let source = rig.bridge.store().set_chief(&source.id, "AD").unwrap();
        let target = rig.project("box", "ap", "/");
        rig.bridge.store().set_chief(&target.id, "AP").unwrap();
        request(&rig, &source, "ask.md", "AD", "@AP hello");
        let t = Threads::new(rig.bridge.store().dir());
        std::thread::scope(|scope| {
            let a = scope.spawn(|| t.outbox(&rig.bridge, &source.id).unwrap());
            let b = scope.spawn(|| t.outbox(&rig.bridge, &source.id).unwrap());
            a.join().unwrap();
            b.join().unwrap();
        });
        assert_eq!(rig.calls().iter().filter(|a| a[0] == "ticket").count(), 1);
    }
}
