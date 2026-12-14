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
        polled.agent_requests = self.agent_requests(thread, &self.load(thread)?);
        Ok(polled)
    }

    pub fn agent_requests(&self, thread: &str, events: &[Event]) -> Vec<AgentRequestState> {
        events.iter().filter(|event|eligible(event,thread)).filter_map(|event| {
            let Event::AgentChat {id,at,..}=event else {return None};
            let finished=events.iter().any(|e|matches!(e,Event::AgentChat {reply_to:Some(request),is_final:true,..} if request==id));
            let cancelled=events.iter().any(|e|matches!(e,Event::Cancelled {id:request,..} if request==id));
            let busy=self.cancelling.lock().unwrap_or_else(|e|e.into_inner()).contains(&format!("{thread}/{id}"));
            let resend_id=events.iter().find_map(|e|match e {Event::AgentChat {id:new,resend_of:Some(old),..} if old==id=>Some(new.clone()),_=>None});
            let state=if finished {"finished"} else if cancelled {
                if busy {"cancelling"} else if fs::read(self.cancellation_path(id)).ok().and_then(|bytes|serde_json::from_slice::<bool>(&bytes).ok())==Some(true) {"cancel_requested"} else {"cancel_unconfirmed"}
            } else if now_ms().saturating_sub(*at)>=POLL_FOR_MS {"expired"} else if busy {"sending"} else if self.dispatch_confirmed(id) {"open"} else {"uncertain"};
            let active=matches!(state,"open"|"uncertain");
            Some(AgentRequestState {id:id.clone(),state,can_cancel:active,can_resend:state=="uncertain"&&resend_id.is_none(),can_poll:active||state=="sending",resend_id})
        }).collect()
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
        self.snapshot(thread, None, Vec::new())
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
                {
                    let _write = self.write.lock().unwrap_or_else(|e| e.into_inner());
                    if !open_messages(&self.load(thread)?, now_ms())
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
                        }],
                    )?;
                }
                let quoted = format!("Agent request from {}: {}", from.name, text);
                let confirmed = bridge
                    .cancel_to_sous(&target, message, &quoted, cook)
                    .is_ok();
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

    fn quote(path: &Path) -> String {
        format!("'{}'", path.to_string_lossy().replace('\'', "'\\''"))
    }

    #[test]
    fn cancellation_is_durable_before_the_notice_leaves() {
        let (rig, p, t, id) = setup();
        let script = rig.dir.path().join("kitchen");
        let original = fs::read_to_string(&script).unwrap();
        let marker = rig.dir.path().join("reserved-before-notice");
        let prefix = format!(
            r#"ticket) case " $* " in *" --notice "*) grep -q '"type":"cancelled"' {} && touch {} ;; esac; echo"#,
            quote(&t.path(&p.id)),
            quote(&marker)
        );
        fs::write(&script, original.replace("ticket) echo", &prefix)).unwrap();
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
                "#!/bin/sh\nprintf 'attempt\\n' >> {}\nexit 1\n",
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
