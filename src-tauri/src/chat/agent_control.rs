//! Host controls operate on recorded outgoing requests, never on activity-only rows.
use super::*;

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentAction {
    Cancel,
    Resend,
}

#[derive(Debug, Clone, Serialize)]
pub struct AgentRequestState {
    pub id: String,
    pub state: &'static str,
    pub can_cancel: bool,
    pub can_resend: bool,
    pub can_poll: bool,
    pub resend_id: Option<String>,
}

/// What request states need from a thread, kept up to date from the lines appended after
/// byte `read`, so a poll reads only the new end of the file.
#[derive(Default)]
pub(super) struct RequestIndex {
    read: u64,
    /// Eligible outgoing requests (id, sent at), oldest first.
    requests: Vec<(String, u64)>,
    finished: HashSet<String>,
    cancelled: HashSet<String>,
    /// Original request id → the first resend of it.
    resends: HashMap<String, String>,
    /// Cancelled request id → whether its notice was confirmed. The receipt is written once,
    /// while the request is held, so once read outside that it never changes.
    cancel_receipts: HashMap<String, bool>,
}

impl RequestIndex {
    fn add(&mut self, event: &Event, thread: &str) {
        if eligible(event, thread) {
            if let Event::AgentChat { id, at, .. } = event {
                self.requests.push((id.clone(), *at));
            }
        }
        match event {
            Event::AgentChat {
                reply_to: Some(request),
                is_final: true,
                ..
            } => {
                self.finished.insert(request.clone());
            }
            Event::Cancelled { id, .. } => {
                self.cancelled.insert(id.clone());
            }
            _ => {}
        }
        if let Event::AgentChat {
            id,
            resend_of: Some(old),
            ..
        } = event
        {
            self.resends
                .entry(old.clone())
                .or_insert_with(|| id.clone());
        }
    }
}

pub(super) struct Active<'a> {
    set: &'a Mutex<HashSet<String>>,
    key: String,
}
impl Drop for Active<'_> {
    fn drop(&mut self) {
        self.set
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.key);
    }
}

fn eligible(event: &Event, thread: &str) -> bool {
    matches!(event, Event::AgentChat {id,from,reply_to:None,request_hash:Some(_),..} if from.project==thread && check_name(id).is_ok())
}

impl Threads {
    pub(super) fn agent_enter(&self, thread: &str, id: &str) -> Result<Active<'_>> {
        let key = format!("{thread}/{id}");
        if !self
            .cancelling
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key.clone())
        {
            return Err(BridgeError::Invalid(
                "this request is already being updated".into(),
            ));
        }
        Ok(Active {
            set: &self.cancelling,
            key,
        })
    }

    fn cancellation_path(&self, id: &str) -> PathBuf {
        self.dir
            .join("agent-cancellations")
            .join(format!("{id}.json"))
    }

    /// What followed cursor `since` (the whole thread without one), with the host's request
    /// controls, which depend on the whole thread.
    pub(super) fn snapshot(
        &self,
        thread: &str,
        since: Option<u64>,
        errors: Vec<(String, String)>,
    ) -> Result<Polled> {
        let mut polled = self.polled(thread, since, errors)?;
        polled.agent_requests = self.agent_requests(thread)?;
        Ok(polled)
    }

    /// The thread's outgoing requests and their controls. Only lines appended since the last
    /// call are read; a file that no longer continues where it left off is read again whole.
    pub fn agent_requests(&self, thread: &str) -> io::Result<Vec<AgentRequestState>> {
        let mut indexes = self.requests.lock().unwrap_or_else(|e| e.into_inner());
        let index = indexes.entry(thread.to_string()).or_default();
        let (lines, read, full) = self.read_lines(thread, Some(index.read))?;
        if full {
            *index = RequestIndex::default();
        }
        for (_, event) in &lines {
            index.add(event, thread);
        }
        index.read = read;
        // After the lines are read: a cancellation is recorded while its request is held, so one
        // that is read and not held here has its receipt written.
        let prefix = format!("{thread}/");
        let busy: HashSet<String> = self
            .cancelling
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .filter_map(|key| key.strip_prefix(&prefix).map(str::to_string))
            .collect();
        let requests = std::mem::take(&mut index.requests);
        let states = requests
            .iter()
            .map(|(id, at)| self.request_state(index, id, *at, busy.contains(id)))
            .collect();
        index.requests = requests;
        Ok(states)
    }

    fn request_state(
        &self,
        index: &mut RequestIndex,
        id: &str,
        at: u64,
        busy: bool,
    ) -> AgentRequestState {
        let resend_id = index.resends.get(id).cloned();
        let state = if index.finished.contains(id) {
            "finished"
        } else if index.cancelled.contains(id) {
            if busy {
                "cancelling"
            } else if *index
                .cancel_receipts
                .entry(id.to_string())
                .or_insert_with(|| {
                    fs::read(self.cancellation_path(id))
                        .ok()
                        .and_then(|bytes| serde_json::from_slice::<bool>(&bytes).ok())
                        == Some(true)
                })
            {
                "cancel_requested"
            } else {
                "cancel_unconfirmed"
            }
        } else if now_ms().saturating_sub(at) >= POLL_FOR_MS {
            "expired"
        } else if busy && !self.dispatch_path(id).exists() {
            "sending"
        } else if self.dispatch_confirmed(id) {
            "open"
        } else {
            "uncertain"
        };
        let active = matches!(state, "open" | "uncertain");
        AgentRequestState {
            id: id.to_string(),
            state,
            can_cancel: active,
            can_resend: state == "uncertain" && resend_id.is_none(),
            can_poll: active || state == "sending",
            resend_id,
        }
    }

    /// A host action is reserved in the log before external work. Restart never
    /// turns an unconfirmed attempt into an automatic second dispatch.
    #[allow(clippy::too_many_arguments)]
    pub fn agent_action(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        message: &str,
        action: AgentAction,
        host: bool,
        confirm: bool,
        deliver: &dyn Fn() -> bool,
    ) -> Result<Polled> {
        self.agent_action_since(
            bridge, thread, message, action, host, confirm, deliver, None,
        )
    }

    /// `agent_action`, answering with only what was recorded after cursor `since`.
    #[allow(clippy::too_many_arguments)]
    pub fn agent_action_since(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        message: &str,
        action: AgentAction,
        host: bool,
        confirm: bool,
        deliver: &dyn Fn() -> bool,
        since: Option<u64>,
    ) -> Result<Polled> {
        if !host {
            return Err(BridgeError::Invalid(
                "only the host can update agent requests".into(),
            ));
        }
        check_name(message)?;
        let active = self.agent_enter(thread, message)?;
        let result = self.perform_agent_action(bridge, thread, message, action, confirm, deliver);
        drop(active);
        result?;
        self.snapshot(thread, since, Vec::new())
    }

    #[allow(clippy::too_many_arguments)]
    fn perform_agent_action(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        message: &str,
        action: AgentAction,
        confirm: bool,
        deliver: &dyn Fn() -> bool,
    ) -> Result<()> {
        let events = self.load(thread)?;
        let original = events
            .iter()
            .find(|e| eligible(e, thread) && matches!(e,Event::AgentChat {id,..} if id==message))
            .ok_or_else(|| BridgeError::Invalid("no outgoing agent request here".into()))?;
        let cancelled = events
            .iter()
            .any(|e| matches!(e,Event::Cancelled {id,..} if id==message));
        if matches!(action, AgentAction::Cancel) && cancelled {
            return Ok(());
        }
        if matches!(action, AgentAction::Resend)
            && events
                .iter()
                .any(|e| matches!(e,Event::AgentChat {resend_of:Some(id),..} if id==message))
        {
            return Ok(());
        }
        if !open_messages(&events, now_ms())
            .iter()
            .any(|(id, _)| id == message)
        {
            return Err(BridgeError::Invalid(
                "this request is no longer open".into(),
            ));
        }
        match action {
            AgentAction::Resend => {
                if self.dispatch_confirmed(message) {
                    return Err(BridgeError::Invalid(
                        "delivery was confirmed; wait for its reply".into(),
                    ));
                }
                if !confirm {
                    return Err(BridgeError::Invalid(
                        "confirm that the recipient may already have the first request".into(),
                    ));
                }
                if !deliver() {
                    return Err(BridgeError::Invalid("requests are paused by Stop".into()));
                }
                self.resend_agent(
                    bridge,
                    &bridge.store().get_project(thread)?,
                    original,
                    deliver,
                )
            }
            AgentAction::Cancel => {
                let Event::AgentChat { to, from, text, .. } = original else {
                    unreachable!()
                };
                let target = bridge.store().get_project(&to.project)?;
                let chief = if target.chief.trim().is_empty() {
                    "Concierge"
                } else {
                    target.chief.trim()
                };
                let cook = (to.project == thread && to.name != chief).then_some(to.name.as_str());
                let route = self.dispatch_ticket(message).and_then(|id| {
                    crate::limit_move::ticket_route(bridge.store(), &target.id, &id)
                });
                let cook = route.as_ref().map(|r| r.cook.as_str()).or(cook);
                {
                    let _write = self.write.lock().unwrap_or_else(|e| e.into_inner());
                    if !self
                        .open_messages(thread)?
                        .iter()
                        .any(|(id, _)| id == message)
                    {
                        return Err(BridgeError::Invalid(
                            "this request is no longer open".into(),
                        ));
                    }
                    self.append(
                        thread,
                        &[Event::Cancelled {
                            id: message.into(),
                            at: now_ms(),
                            deleted: false,
                        }],
                    )?;
                }
                let quoted = format!("Agent request from {}: {}", from.name, text);
                let told = if to.session {
                    let notice = crate::bridge::cancel_notice(message, &quoted, None, None);
                    crate::session_inbox::cancel(bridge, &target, &to.name, message, &notice)
                } else {
                    bridge.cancel_to_sous(&target, message, &quoted, cook, None)
                };
                let confirmed = told.is_ok();
                crate::store::write_json(&self.cancellation_path(message), &confirmed)?;
                Ok(())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::session_inbox::tests::{inbox, take};

    fn setup() -> (Rig, Project, Threads, String) {
        let rig = Rig::new();
        let source = rig.project("box", "ad", "/");
        let source = rig.bridge.store().set_chief(&source.id, "AD").unwrap();
        let target = rig.project("box", "ap", "/");
        rig.bridge.store().set_chief(&target.id, "AP").unwrap();
        let threads = Threads::new(rig.bridge.store().dir());
        let out = rig.dir.path().join(".yoke/outbox").join(&source.id);
        fs::create_dir_all(&out).unwrap();
        fs::write(
            out.join("ask.md"),
            format!(
                "{}\n{}",
                agent::MARKER,
                serde_json::json!({"from":"AD","text":"@AP check the build"})
            ),
        )
        .unwrap();
        let result = threads.outbox(&rig.bridge, &source.id).unwrap();
        let id = result.agent_requests[0].id.clone();
        (rig, source, threads, id)
    }
    /// What AD asks in a new outbox file; returns the request's id.
    fn ask(rig: &Rig, p: &Project, t: &Threads, file: &str, text: &str) -> String {
        let out = rig.dir.path().join(".yoke/outbox").join(&p.id);
        let request = serde_json::json!({"from": "AD", "text": text});
        fs::write(out.join(file), format!("{}\n{request}", agent::MARKER)).unwrap();
        let requests = t.outbox(&rig.bridge, &p.id).unwrap().agent_requests;
        requests.last().unwrap().id.clone()
    }
    /// `setup`, then a request to Dragon, a session connected to AD's project.
    fn session_setup() -> (Rig, Project, Threads, String) {
        let (rig, p, t, _) = setup();
        crate::session_members::connect(&rig.bridge, &p, "Dragon", "Ana").unwrap();
        let id = ask(&rig, &p, &t, "dragon.md", "@Dragon check the build");
        (rig, p, t, id)
    }
    fn uncertain(t: &Threads, id: &str) {
        fs::remove_file(t.dir.join("agent-dispatches").join(format!("{id}.json"))).unwrap();
    }
    fn tickets(rig: &Rig) -> usize {
        rig.calls().iter().filter(|a| a[0] == "ticket").count()
    }
    fn state(t: &Threads, p: &Project, id: &str) -> AgentRequestState {
        t.snapshot(&p.id, None, vec![])
            .unwrap()
            .agent_requests
            .into_iter()
            .find(|s| s.id == id)
            .unwrap()
    }

    #[test]
    fn an_idle_poll_keeps_request_states_without_rereading_the_thread() {
        let (rig, p, t, id) = setup();
        let image = format!("![shot](data:image/png;base64,{})", "A".repeat(2 << 20));
        t.append(
            &p.id,
            &[Event::Posted {
                id: "01IMAGE".into(),
                at: 1,
                file: "shot.md".into(),
                text: image,
                by_concierge: false,
                answers: None,
            }],
        )
        .unwrap();
        let first = t.outbox_since(&rig.bridge, &p.id, &|| true, None).unwrap();
        let read = || t.read.swap(0, std::sync::atomic::Ordering::Relaxed);
        read();
        let idle = t
            .outbox_since(&rig.bridge, &p.id, &|| true, first.cursor)
            .unwrap();
        assert!(idle.events.is_empty());
        assert_eq!(idle.agent_requests[0].state, "open");
        assert!(read() < 1024, "an idle poll read the 2 MB thread");

        t.append(
            &p.id,
            &[Event::Cancelled {
                id: id.clone(),
                at: now_ms(),
                deleted: false,
            }],
        )
        .unwrap();
        let next = t
            .outbox_since(&rig.bridge, &p.id, &|| true, idle.cursor)
            .unwrap();
        assert_eq!(next.agent_requests[0].state, "cancel_unconfirmed");
        assert!(
            read() < 1024,
            "a poll with one new line read the 2 MB thread"
        );
        // A window without a cursor still gets every request.
        let whole = t.outbox_since(&rig.bridge, &p.id, &|| true, None).unwrap();
        assert_eq!(whole.agent_requests.len(), 1);
    }

    #[test]
    fn request_states_follow_a_thread_file_that_was_replaced() {
        let (_rig, p, t, id) = setup();
        assert_eq!(t.agent_requests(&p.id).unwrap()[0].id, id);
        fs::remove_file(t.path(&p.id)).unwrap();
        assert!(t.agent_requests(&p.id).unwrap().is_empty());
        t.append(
            &p.id,
            &[Event::Cancelled {
                id,
                at: 1,
                deleted: false,
            }],
        )
        .unwrap();
        assert!(t.agent_requests(&p.id).unwrap().is_empty());
    }

    #[test]
    fn only_an_attempt_without_an_outcome_shows_as_sending() {
        let (_rig, p, t, id) = setup();
        let held = t.agent_enter(&p.id, &id).unwrap();
        assert_eq!(state(&t, &p, &id).state, "open");
        crate::store::write_json(&t.dispatch_path(&id), &false).unwrap();
        assert_eq!(state(&t, &p, &id).state, "uncertain");
        fs::remove_file(t.dispatch_path(&id)).unwrap();
        assert_eq!(state(&t, &p, &id).state, "sending");
        drop(held);
        assert_eq!(state(&t, &p, &id).state, "uncertain");
    }

    #[test]
    fn a_request_held_in_one_thread_is_not_held_in_another() {
        let (_rig, p, t, id) = setup();
        fs::remove_file(t.dispatch_path(&id)).unwrap();
        let other = t.agent_enter("another", &id).unwrap();
        assert_eq!(state(&t, &p, &id).state, "uncertain");
        let held = t.agent_enter(&p.id, &id).unwrap();
        assert_eq!(state(&t, &p, &id).state, "sending");
        drop((other, held));
    }

    #[test]
    fn cancel_notifies_the_target_once_and_survives_restart() {
        let (rig, p, t, id) = setup();
        assert!(state(&t, &p, &id).can_cancel);
        t.agent_action(
            &rig.bridge,
            &p.id,
            &id,
            AgentAction::Cancel,
            true,
            false,
            &|| false,
        )
        .unwrap();
        t.agent_action(
            &rig.bridge,
            &p.id,
            &id,
            AgentAction::Cancel,
            true,
            false,
            &|| true,
        )
        .unwrap();
        let reopened = Threads::new(rig.bridge.store().dir());
        reopened
            .agent_action(
                &rig.bridge,
                &p.id,
                &id,
                AgentAction::Cancel,
                true,
                false,
                &|| true,
            )
            .unwrap();
        let calls = rig.calls();
        let notice: Vec<_> = calls
            .iter()
            .filter(|a| a.iter().any(|s| s == "--notice"))
            .collect();
        assert_eq!(notice.len(), 1);
        assert!(notice[0].iter().any(|s| s == "ap"));
        assert!(notice[0].last().unwrap().contains(&id));
        assert!(notice[0].last().unwrap().contains("Agent request from AD"));
        let result = reopened.snapshot(&p.id, None, vec![]).unwrap();
        assert_eq!(
            result
                .events
                .iter()
                .filter(|e| matches!(e, Event::Cancelled { .. }))
                .count(),
            1
        );
        assert_eq!(state(&reopened, &p, &id).state, "cancel_requested");
        assert!(!state(&reopened, &p, &id).can_poll);
        assert_eq!(tickets(&rig), 2);
    }

    #[test]
    fn cancelling_a_sessions_request_takes_it_back_or_tells_the_session() {
        let (rig, p, t, waiting) = session_setup();
        // Stop is on: cancelling still works.
        let cancel = |id: &str| {
            let act = AgentAction::Cancel;
            t.agent_action(&rig.bridge, &p.id, id, act, true, false, &|| false)
                .unwrap();
            state(&t, &p, id).state
        };
        assert_eq!(inbox(&rig, &p, "Dragon").len(), 1);
        assert_eq!(cancel(&waiting), "cancel_requested");
        assert!(inbox(&rig, &p, "Dragon").is_empty());

        let taken = ask(&rig, &p, &t, "site.md", "@Dragon check the site");
        take(&rig, &p, "Dragon", &format!("{taken}.json"));
        assert_eq!(cancel(&taken), "cancel_requested");
        let left = inbox(&rig, &p, "Dragon");
        let [(file, notice)] = &left[..] else {
            panic!("expected one notice, got {left:?}")
        };
        assert_eq!(file, &format!("{taken}.cancelled.json"));
        assert_eq!(notice["type"], "cancelled");
        assert_eq!(notice["id"], taken);
        let text = notice["text"].as_str().unwrap();
        assert!(
            text.contains("> Agent request from AD: @Dragon check the site"),
            "{text}"
        );

        // It may have had this one and cleared it away, so it is told.
        let unsure = ask(&rig, &p, &t, "app.md", "@Dragon check the app");
        uncertain(&t, &unsure);
        take(&rig, &p, "Dragon", &format!("{unsure}.json"));
        let read = rig.dir.path().join(".yoke/sessions").join(&p.id);
        fs::remove_file(read.join(format!("Dragon/inbox/read/{unsure}.json"))).unwrap();
        assert_eq!(cancel(&unsure), "cancel_requested");
        let left = inbox(&rig, &p, "Dragon");
        assert_eq!(left.last().unwrap().0, format!("{unsure}.cancelled.json"));
        // The swarm's Concierge hears of none of them: its one ticket is AP's from `setup`.
        assert_eq!(tickets(&rig), 1);

        let unreachable = ask(&rig, &p, &t, "docs.md", "@Dragon check the docs");
        let sessions = rig.dir.path().join(".yoke/sessions");
        fs::remove_dir_all(&sessions).unwrap();
        fs::write(&sessions, "").unwrap();
        assert_eq!(cancel(&unreachable), "cancel_unconfirmed");
    }

    #[test]
    fn a_request_sent_to_a_session_again_says_so_in_its_inbox() {
        let (rig, p, t, id) = session_setup();
        uncertain(&t, &id);
        let act = AgentAction::Resend;
        t.agent_action(&rig.bridge, &p.id, &id, act, true, true, &|| true)
            .unwrap();
        let again = state(&t, &p, &id).resend_id.unwrap();
        let left = inbox(&rig, &p, "Dragon");
        assert_eq!(left.len(), 2, "{left:?}");
        assert_eq!(left[1].0, format!("{again}.json"));
        assert_eq!(left[1].1["resend_of"], id);
        let context = left[1].1["context"].as_str().unwrap();
        assert!(
            context.contains(&format!("deliberately resent msg-{id}")),
            "{context}"
        );
        assert_eq!(state(&t, &p, &again).state, "open");
        assert_eq!(tickets(&rig), 1);
    }

    #[test]
    fn a_resend_that_fails_tells_the_host_once_when_its_sender_cant_be_told() {
        let resend = |(rig, p, t, id): &(Rig, Project, Threads, String)| {
            let act = AgentAction::Resend;
            t.agent_action(&rig.bridge, &p.id, id, act, true, true, &|| true)
                .map(|_| ())
                .map_err(|e| e.to_string())
        };
        let untold = "the resend was not delivered and its sender could not be told";
        // Neither the look at the recipient nor a ticket works.
        let down = "  peek|ticket) echo 'no running kitchen' >&2; exit 1 ;;";
        let case = setup();
        let (rig, p, t, id) = &case;
        uncertain(t, id);
        rig.kitchen_cases(down);
        assert_eq!(resend(&case).unwrap_err(), untold);
        // The first request, then the notice to AD. A second press sends nothing.
        assert_eq!(tickets(rig), 2);
        resend(&case).unwrap();
        assert_eq!(tickets(rig), 2);
        let again = state(t, p, id).resend_id.unwrap();
        assert_eq!(state(t, p, &again).state, "finished");

        // A session hears through its inbox instead.
        for blocked in [false, true] {
            let (rig, p, t, _) = session_setup();
            let out = rig.dir.path().join(".yoke/outbox").join(&p.id);
            let ask = r#"{"from":"Dragon","text":"@AP check the site"}"#;
            fs::write(out.join("s.md"), format!("{}\n{ask}", agent::MARKER)).unwrap();
            let sent = t.outbox(&rig.bridge, &p.id).unwrap().agent_requests;
            let id = sent.last().unwrap().id.clone();
            uncertain(&t, &id);
            rig.kitchen_cases(down);
            if blocked {
                let sessions = rig.dir.path().join(".yoke/sessions");
                fs::remove_dir_all(&sessions).unwrap();
                fs::write(&sessions, "").unwrap();
            }
            let told = resend(&(rig, p, t, id));
            assert_eq!(told.err().as_deref(), blocked.then_some(untold));
        }
    }

    #[test]
    fn a_settled_cancellation_is_read_once_not_on_every_poll() {
        let (rig, p, t, id) = setup();
        t.agent_action(
            &rig.bridge,
            &p.id,
            &id,
            AgentAction::Cancel,
            true,
            false,
            &|| true,
        )
        .unwrap();
        assert_eq!(state(&t, &p, &id).state, "cancel_requested");
        // A poll that read the receipt again would now report the cancellation unconfirmed.
        fs::write(t.cancellation_path(&id), "not json").unwrap();
        assert_eq!(state(&t, &p, &id).state, "cancel_requested");
        assert_eq!(
            state(&Threads::new(rig.bridge.store().dir()), &p, &id).state,
            "cancel_unconfirmed"
        );
    }

    #[test]
    fn an_action_with_a_cursor_answers_with_only_the_new_lines() {
        let (rig, p, t, id) = setup();
        let before = t.snapshot(&p.id, None, vec![]).unwrap();
        let answer = t
            .agent_action_since(
                &rig.bridge,
                &p.id,
                &id,
                AgentAction::Cancel,
                true,
                false,
                &|| true,
                before.cursor,
            )
            .unwrap();
        assert!(matches!(answer.events.as_slice(), [Event::Cancelled { id: c, .. }] if *c == id));
        assert_eq!(
            answer
                .agent_requests
                .iter()
                .find(|r| r.id == id)
                .unwrap()
                .state,
            "cancel_requested"
        );
    }

    fn quote(path: &Path) -> String {
        format!("'{}'", path.to_string_lossy().replace('\'', "'\\''"))
    }

    #[test]
    fn cancellation_is_durable_before_the_notice_leaves() {
        let (rig, p, t, id) = setup();
        let marker = rig.dir.path().join("reserved-before-notice");
        rig.kitchen_cases(&format!(
            r#"  ticket) case " $* " in *" --notice "*) grep -q '"type":"cancelled"' {} && touch {} ;; esac; exit 99 ;;"#,
            quote(&t.path(&p.id)),
            quote(&marker)
        ));
        t.agent_action(
            &rig.bridge,
            &p.id,
            &id,
            AgentAction::Cancel,
            true,
            false,
            &|| true,
        )
        .unwrap();
        assert!(marker.exists());
    }

    #[test]
    fn an_uncertain_resend_is_not_repeated_after_restart() {
        let (rig, p, t, id) = setup();
        uncertain(&t, &id);
        let attempts = rig.dir.path().join("failed-attempts");
        fs::write(
            rig.dir.path().join("kitchen"),
            format!(
                "#!/bin/sh\n[ \"$1\" = peek ] && echo '{{\"agent\":\"ap\",\"state\":\"idle\",\"lines\":[\"ready\"]}}' && exit 0\nprintf 'attempt\\n' >> {}\nexit 1\n",
                quote(&attempts)
            ),
        )
        .unwrap();
        let first = t
            .agent_action(
                &rig.bridge,
                &p.id,
                &id,
                AgentAction::Resend,
                true,
                true,
                &|| true,
            )
            .unwrap();
        let new = first
            .agent_requests
            .iter()
            .find(|s| s.id == id)
            .unwrap()
            .resend_id
            .clone()
            .unwrap();
        assert_eq!(state(&t, &p, &new).state, "uncertain");
        let reopened = Threads::new(rig.bridge.store().dir());
        reopened
            .agent_action(
                &rig.bridge,
                &p.id,
                &id,
                AgentAction::Resend,
                true,
                true,
                &|| true,
            )
            .unwrap();
        assert_eq!(fs::read_to_string(attempts).unwrap().lines().count(), 1);
    }

    #[test]
    fn a_reserved_cancel_without_receipt_stays_unconfirmed_and_is_not_repeated() {
        let (rig, p, t, id) = setup();
        t.append(
            &p.id,
            &[Event::Cancelled {
                id: id.clone(),
                at: now_ms(),
                deleted: false,
            }],
        )
        .unwrap();
        let reopened = Threads::new(rig.bridge.store().dir());
        assert_eq!(state(&reopened, &p, &id).state, "cancel_unconfirmed");
        reopened
            .agent_action(
                &rig.bridge,
                &p.id,
                &id,
                AgentAction::Cancel,
                true,
                false,
                &|| true,
            )
            .unwrap();
        assert_eq!(tickets(&rig), 1);
    }

    #[test]
    fn failed_cancellation_is_not_reported_as_delivered() {
        let (rig, p, t, id) = setup();
        fs::write(rig.dir.path().join("kitchen"), "#!/bin/sh\nexit 1\n").unwrap();
        t.agent_action(
            &rig.bridge,
            &p.id,
            &id,
            AgentAction::Cancel,
            true,
            false,
            &|| true,
        )
        .unwrap();
        assert_eq!(state(&t, &p, &id).state, "cancel_unconfirmed");
    }

    #[test]
    fn uncertain_resend_requires_confirmation_and_has_one_new_id_after_restart() {
        let (rig, p, t, id) = setup();
        uncertain(&t, &id);
        assert_eq!(state(&t, &p, &id).state, "uncertain");
        assert!(t
            .agent_action(
                &rig.bridge,
                &p.id,
                &id,
                AgentAction::Resend,
                true,
                false,
                &|| true
            )
            .is_err());
        assert_eq!(tickets(&rig), 1);
        let result = t
            .agent_action(
                &rig.bridge,
                &p.id,
                &id,
                AgentAction::Resend,
                true,
                true,
                &|| true,
            )
            .unwrap();
        let new = result
            .agent_requests
            .iter()
            .find(|s| s.id == id)
            .unwrap()
            .resend_id
            .clone()
            .unwrap();
        assert_ne!(id, new);
        assert_eq!(state(&t, &p, &new).state, "open");
        let reopened = Threads::new(rig.bridge.store().dir());
        reopened
            .agent_action(
                &rig.bridge,
                &p.id,
                &id,
                AgentAction::Resend,
                true,
                true,
                &|| true,
            )
            .unwrap();
        assert_eq!(state(&reopened, &p, &id).resend_id, Some(new.clone()));
        assert_eq!(tickets(&rig), 2);
        reopened
            .agent_action(
                &rig.bridge,
                &p.id,
                &id,
                AgentAction::Cancel,
                true,
                false,
                &|| false,
            )
            .unwrap();
        assert_eq!(state(&reopened, &p, &id).state, "cancel_requested");
        assert!(state(&reopened, &p, &new).can_cancel);
        assert_eq!(tickets(&rig), 3);
    }

    #[test]
    fn final_replies_disable_both_actions_and_guests_are_denied() {
        let (rig, p, t, id) = setup();
        uncertain(&t, &id);
        for action in [AgentAction::Cancel, AgentAction::Resend] {
            assert!(t
                .agent_action(&rig.bridge, &p.id, &id, action, false, true, &|| true)
                .is_err());
        }
        let replies = rig.dir.path().join(".yoke/replies");
        fs::create_dir_all(&replies).unwrap();
        fs::write(replies.join(format!("{id}.md")), "Done").unwrap();
        t.poll(&rig.bridge, &p.id).unwrap();
        assert_eq!(state(&t, &p, &id).state, "finished");
        for action in [AgentAction::Cancel, AgentAction::Resend] {
            assert!(t
                .agent_action(&rig.bridge, &p.id, &id, action, true, true, &|| true)
                .is_err());
        }
        assert_eq!(tickets(&rig), 1);
    }

    #[test]
    fn resend_obeys_stop_and_never_retargets_a_changed_recipient() {
        let (rig, p, t, id) = setup();
        uncertain(&t, &id);
        assert!(t
            .agent_action(
                &rig.bridge,
                &p.id,
                &id,
                AgentAction::Resend,
                true,
                true,
                &|| false
            )
            .is_err());
        let target = rig
            .bridge
            .store()
            .load_projects()
            .unwrap()
            .unwrap()
            .into_iter()
            .find(|p| p.chief == "AP")
            .unwrap();
        rig.bridge
            .store()
            .set_chief(&target.id, "Someone else")
            .unwrap();
        assert!(t
            .agent_action(
                &rig.bridge,
                &p.id,
                &id,
                AgentAction::Resend,
                true,
                true,
                &|| true
            )
            .is_err());
        assert_eq!(tickets(&rig), 1);
    }

    #[test]
    fn concurrent_resend_clicks_dispatch_only_once() {
        let (rig, p, t, id) = setup();
        uncertain(&t, &id);
        std::thread::scope(|scope| {
            let a = scope.spawn(|| {
                t.agent_action(
                    &rig.bridge,
                    &p.id,
                    &id,
                    AgentAction::Resend,
                    true,
                    true,
                    &|| true,
                )
            });
            let b = scope.spawn(|| {
                t.agent_action(
                    &rig.bridge,
                    &p.id,
                    &id,
                    AgentAction::Resend,
                    true,
                    true,
                    &|| true,
                )
            });
            let a = a.join().unwrap();
            let b = b.join().unwrap();
            assert!(a.is_ok() || b.is_ok());
        });
        assert_eq!(tickets(&rig), 2);
    }
}
