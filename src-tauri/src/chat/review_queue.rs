use super::*;
use crate::{reply_review, store};

#[derive(Serialize, Deserialize)]
enum Anchor {
    Reply {
        id: String,
        file: String,
        is_final: bool,
    },
    Post {
        id: String,
        file: String,
    },
}

#[derive(Serialize, Deserialize)]
struct Pending {
    thread: String,
    anchor: Anchor,
    text: String,
    at: u64,
    sender: Option<String>,
    owner: bool,
}

impl Anchor {
    fn source(&self, project: &str) -> String {
        match self {
            Self::Reply { file, .. } => format!("~/.yoke/replies/{file}"),
            Self::Post { file, .. } => format!("~/.yoke/outbox/{project}/claimed/{file}"),
        }
    }

    fn is_current(&self, events: &[Event]) -> bool {
        match self {
            Self::Reply { id, file, .. } => events.iter().any(|e| {
                matches!(e, Event::Reply { id: old, file: name, .. } if old == id && name == file)
            }),
            Self::Post { id, file } => events.iter().rev().find_map(|e| match e {
                Event::Posted { id: old, file: name, .. } if name == file => Some(old == id),
                _ => None,
            }) == Some(true),
        }
    }

    fn follow_up(&self, hash: &str, text: String) -> Event {
        let file = format!("review-{hash}.md");
        match self {
            // Names the reply it checked, so the chat can show an edit in place of exactly that
            // one; a message can have several replies waiting on their checks at once.
            Self::Reply {
                id,
                file: reviewed,
                is_final,
            } => Event::Reply {
                id: id.clone(),
                at: now_ms(),
                file,
                seq: None,
                is_final: *is_final,
                text: format!("{text}\n\n<!-- yoke:reviews {reviewed} -->"),
                from: None,
            },
            Self::Post { id, .. } => Event::Posted {
                id: format!("review{}", &hash[..20]),
                at: now_ms(),
                file,
                text: format!("{text}\n\nReply check for msg-{id}."),
                by_concierge: true,
                answers: None,
            },
        }
    }
}

fn directory(bridge: &KitchenBridge, project: &str) -> PathBuf {
    bridge
        .store()
        .dir()
        .join("reply-review-pending")
        .join(project)
}

pub(super) fn stage(
    bridge: &KitchenBridge,
    thread: &str,
    project: &Project,
    event: &Event,
    text: &str,
    sender: Option<&str>,
    owner: bool,
) -> Result<()> {
    if !reply_review::enabled(bridge) {
        return Ok(());
    }
    let anchor = match event {
        Event::Reply {
            id, file, is_final, ..
        } => Anchor::Reply {
            id: id.clone(),
            file: file.clone(),
            is_final: *is_final,
        },
        Event::Posted { id, file, .. } => Anchor::Post {
            id: id.clone(),
            file: file.clone(),
        },
        _ => return Ok(()),
    };
    let source = anchor.source(&project.id);
    let policy = reply_review::policy(bridge)?;
    let hash = reply_review::key(&project.id, &source, text, &policy);
    let pending = Pending {
        thread: thread.into(),
        anchor,
        text: text.into(),
        at: now_ms(),
        sender: sender.map(str::to_owned),
        owner,
    };
    store::write_json(
        &directory(bridge, &project.id).join(format!("{hash}.json")),
        &pending,
    )?;
    Ok(())
}

impl Threads {
    /// Counts staged, published replies and posts. Orphaned replies use the separate
    /// Concierge gate and never create a pending check here.
    pub(crate) fn queued_reply_checks(
        &self,
        bridge: &KitchenBridge,
        project: &Project,
        policy: &str,
    ) -> Result<usize> {
        let entries = match fs::read_dir(directory(bridge, &project.id)) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
            Err(error) => return Err(error.into()),
        };
        let now = now_ms();
        let mut count = 0;
        let mut threads = HashMap::new();
        for entry in entries {
            let path = entry?.path();
            if path.extension().is_none_or(|ext| ext != "json") {
                continue;
            }
            let pending = match store::read_json::<Pending>(&path) {
                Ok(Some(pending)) => pending,
                Ok(None) => continue,
                Err(error) if error.kind() == io::ErrorKind::InvalidData => continue,
                Err(error) => return Err(error.into()),
            };
            if now.saturating_sub(pending.at) >= reply_review::WAIT_MS {
                continue;
            }
            let source = pending.anchor.source(&project.id);
            let hash = reply_review::key(&project.id, &source, &pending.text, policy);
            if path.file_stem().and_then(|stem| stem.to_str()) != Some(hash.as_str())
                || !reply_review::ready_for_pool(bridge, &hash, now)?
            {
                continue;
            }
            let events = match threads.entry(pending.thread) {
                std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::hash_map::Entry::Vacant(entry) => {
                    let events = self.load(entry.key())?;
                    entry.insert(events)
                }
            };
            if pending.anchor.is_current(events) {
                count += 1;
            }
        }
        Ok(count)
    }

    /// Runs independently of reply publication. A final reply stops its own poll, so the
    /// project's continuing outbox poll wakes this worker even after the thread is answered.
    pub(crate) fn check_ready_replies(&self, bridge: &KitchenBridge, project: &str) -> Result<()> {
        crate::bridge::check_id(project)?;
        let lock = self
            .reply_checks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(project.into())
            .or_default()
            .clone();
        let Ok(_running) = lock.try_lock() else {
            return Ok(());
        };
        let entries = match fs::read_dir(directory(bridge, project)) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        let project = bridge.store().get_project(project)?;
        let mut failure = None;
        for entry in entries {
            let path = entry?.path();
            if path.extension().is_some_and(|ext| ext == "json") {
                if let Err(error) = self.check_ready_reply(bridge, &project, &path) {
                    failure.get_or_insert(error);
                }
            }
        }
        failure.map_or(Ok(()), Err)
    }

    fn check_ready_reply(
        &self,
        bridge: &KitchenBridge,
        project: &Project,
        path: &Path,
    ) -> Result<()> {
        let Some(pending) = store::read_json::<Pending>(path)? else {
            return Ok(());
        };
        let thread = &pending.thread;
        let source = pending.anchor.source(&project.id);
        let policy = reply_review::policy(bridge)?;
        let hash = reply_review::key(&project.id, &source, &pending.text, &policy);
        if path.file_stem().and_then(|name| name.to_str()) != Some(hash.as_str()) {
            fs::remove_file(path)?;
            return Ok(());
        }
        let expired = now_ms().saturating_sub(pending.at) >= reply_review::WAIT_MS;
        if !reply_review::enabled(bridge) || !pending.anchor.is_current(&self.load(thread)?) {
            if expired {
                fs::remove_file(path)?;
            }
            return Ok(());
        }
        let sender = pending.sender.as_deref();
        let candidate = reply_review::Candidate {
            source: &source,
            text: &pending.text,
            policy: &policy,
            hash: &hash,
            sender,
            can_dispatch: !expired,
        };
        let verdict = match reply_review::check_in_background(bridge, self, project, candidate) {
            Ok(reply_review::VerdictPoll::Ready(verdict)) => Some(verdict),
            Ok(reply_review::VerdictPoll::Unsaved(error)) => return Err(error),
            _ if expired => None,
            Ok(reply_review::VerdictPoll::Waiting) => return Ok(()),
            Err(error) => return Err(error),
        };
        let _write = self.write.lock().unwrap_or_else(|e| e.into_inner());
        let events = self.load(thread)?;
        let file = format!("review-{hash}.md");
        if !reply_review::enabled(bridge) {
            return Ok(());
        }
        if reply_review::policy(bridge)? != policy {
            fs::remove_file(path)?;
            return Ok(());
        }
        if pending.anchor.is_current(&events)
            && !events.iter().any(|e| matches!(e, Event::Reply { file: old, .. } | Event::Posted { file: old, .. } if old == &file))
        {
            let text = match verdict {
                Some(verdict) => reply_review::follow_up(bridge, &hash, &project.id, &source, &pending.text, pending.owner, verdict),
                None => Some("<!-- yoke:quiet -->\nUnreviewed: its reviewer is unavailable.".into()),
            };
            if let Some(text) = text {
                let mut event = pending.anchor.follow_up(&hash, text);
                if let (
                    Anchor::Post { id, .. },
                    Event::Posted {
                        id: check, answers, ..
                    },
                ) = (&pending.anchor, &mut event)
                {
                    *answers = events.iter().find_map(|e| match e {
                        Event::Posted {
                            id: posted,
                            answers,
                            ..
                        } if posted == id => answers.clone(),
                        _ => None,
                    });
                    crate::channels::place_beside(bridge.store().dir(), thread, check, id)?;
                }
                self.append(thread, &[event])?;
            }
        }
        fs::remove_file(path)?;
        Ok(())
    }
}
