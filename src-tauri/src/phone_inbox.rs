//! The host window supplies the same Inbox it draws. The paired phone can invoke only
//! the named actions on that exact copy; their handlers stay in the host window.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Action {
    pub item: String,
    pub revision: String,
    pub action: String,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub view: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Request {
    Refresh,
    Reset,
    Renew {
        item: String,
        view: String,
    },
    Action {
        id: String,
        #[serde(flatten)]
        action: Action,
    },
}

type Emit = Box<dyn Fn(Request) -> Result<(), String> + Send + Sync>;
type Replies = Arc<Mutex<BTreeMap<String, mpsc::Sender<Result<(), String>>>>>;

/// A window reply belongs to the room, independent of any relay connection.
pub struct Pending {
    rx: mpsc::Receiver<Result<(), String>>,
    until: Instant,
    cleanup: Option<(Replies, String)>,
}

impl Pending {
    fn unknown() -> String {
        "The Mac hasn't confirmed this action. Check the item before trying again.".into()
    }

    pub fn poll(&self) -> Option<Result<(), String>> {
        match self.rx.try_recv() {
            Ok(result) => Some(result),
            Err(mpsc::TryRecvError::Empty) if Instant::now() < self.until => None,
            Err(_) => Some(Err(Self::unknown())),
        }
    }

    #[cfg(test)]
    pub fn from_receiver(rx: mpsc::Receiver<Result<(), String>>) -> Self {
        Self {
            rx,
            until: Instant::now() + Duration::from_secs(600),
            cleanup: None,
        }
    }

    #[cfg(test)]
    pub fn ready(result: Result<(), String>) -> Self {
        let (tx, rx) = mpsc::channel();
        let _ = tx.send(result);
        Self::from_receiver(rx)
    }

    #[cfg(test)]
    pub fn wait(self) -> Result<(), String> {
        self.rx
            .recv_timeout(self.until.saturating_duration_since(Instant::now()))
            .unwrap_or_else(|_| Err(Self::unknown()))
    }
}

impl Drop for Pending {
    fn drop(&mut self) {
        if let Some((pending, id)) = &self.cleanup {
            pending.lock().unwrap().remove(id);
        }
    }
}

#[derive(Default)]
pub struct Inbox {
    snapshot: Mutex<Option<Value>>,
    emit: OnceLock<Emit>,
    pending: Replies,
}

impl Inbox {
    pub fn attach(&self, emit: Emit) {
        let _ = self.emit.set(emit);
    }

    pub fn publish(&self, items: Value) {
        *self.snapshot.lock().unwrap() = Some(items);
    }

    pub fn clear(&self) {
        *self.snapshot.lock().unwrap() = None;
        self.pending.lock().unwrap().clear();
        if let Some(emit) = self.emit.get() {
            let _ = emit(Request::Reset);
        }
    }

    pub fn snapshot(&self) -> Option<Value> {
        if let Some(emit) = self.emit.get() {
            let _ = emit(Request::Refresh);
        }
        self.snapshot.lock().unwrap().clone()
    }

    /// Presence extends an existing read without a command, audit entry or receipt.
    pub fn renew(&self, item: &str, view: &str) {
        if let Some(emit) = self.emit.get() {
            let _ = emit(Request::Renew {
                item: item.into(),
                view: view.into(),
            });
        }
    }

    pub fn answer(&self, id: &str, error: Option<String>) {
        if let Some(tx) = self.pending.lock().unwrap().remove(id) {
            let _ = tx.send(error.map_or(Ok(()), Err));
        }
    }

    pub fn start(&self, action: Action) -> Result<Pending, String> {
        // Writes can include remote tracker commands and several PR checks.
        let seconds = match action.action.as_str() {
            "open" | "read" | "seen" | "close" | "keep" => 15,
            _ => 600,
        };
        self.start_for(action, Duration::from_secs(seconds))
    }

    #[cfg(test)]
    pub fn act(&self, action: Action) -> Result<(), String> {
        self.start(action)?.wait()
    }

    #[cfg(test)]
    fn within(&self, action: Action, wait: Duration) -> Result<(), String> {
        self.start_for(action, wait)?.wait()
    }

    fn start_for(&self, action: Action, wait: Duration) -> Result<Pending, String> {
        let current = self.snapshot.lock().unwrap().clone();
        let item = current
            .as_ref()
            .and_then(Value::as_array)
            .and_then(|items| {
                items
                    .iter()
                    .find(|i| i["id"] == action.item && i["revision"] == action.revision)
            });
        let allowed = item
            .and_then(|i| i["actions"].as_array())
            .is_some_and(|actions| actions.iter().any(|a| a["id"] == action.action));
        // View metadata can outlive a row. The window restores Open only from
        // sources it previously published; writes always need the current copy.
        if !allowed && !matches!(action.action.as_str(), "open" | "close" | "keep") {
            return Err("This item changed on the Mac. Open its latest copy before acting.".into());
        }
        let emit = self.emit.get().ok_or("The Mac's Inbox isn't ready yet.")?;
        let id = crate::control::fresh_id();
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(id.clone(), tx);
        let pending = Pending {
            rx,
            until: Instant::now() + wait,
            cleanup: Some((Arc::clone(&self.pending), id.clone())),
        };
        emit(Request::Action { id, action })?;
        Ok(pending)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Arc;

    fn action() -> Action {
        Action {
            item: "ask".into(),
            revision: "v1".into(),
            action: "approve".into(),
            text: None,
            view: None,
        }
    }

    #[test]
    fn only_the_published_item_revision_and_write_action_reach_the_window() {
        let inbox = Arc::new(Inbox::default());
        inbox.publish(json!([{"id":"ask", "revision":"v1", "actions":[{"id":"approve"}]}]));
        let done = Arc::clone(&inbox);
        inbox.attach(Box::new(move |request| {
            let Request::Action { id, action } = request else {
                panic!("expected an action")
            };
            assert_eq!(action.action, "approve");
            done.answer(&id, None);
            Ok(())
        }));
        assert!(inbox.act(action()).is_ok());
        let mut stale = action();
        stale.revision = "old".into();
        assert!(inbox.act(stale).unwrap_err().contains("changed"));
        let mut other = action();
        other.action = "shell".into();
        assert!(inbox.act(other).unwrap_err().contains("changed"));
    }

    #[test]
    fn a_write_keeps_waiting_when_the_window_answers_after_the_read_deadline() {
        let inbox = Arc::new(Inbox::default());
        inbox.publish(json!([{"id":"ask", "revision":"v1", "actions":[{"id":"approve"}]}]));
        let done = Arc::clone(&inbox);
        inbox.attach(Box::new(move |request| {
            if let Request::Action { id, .. } = request {
                let done = Arc::clone(&done);
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(16));
                    done.answer(&id, None);
                });
            }
            Ok(())
        }));
        assert!(
            inbox.act(action()).is_ok(),
            "a delayed write still gets its completion receipt"
        );
    }

    #[test]
    fn releasing_or_resetting_a_pending_request_removes_its_reply_route() {
        let inbox = Inbox::default();
        inbox.publish(json!([{"id":"ask", "revision":"v1", "actions":[{"id":"approve"}]}]));
        inbox.attach(Box::new(|_| Ok(())));
        let pending = inbox.start(action()).unwrap();
        assert!(pending.poll().is_none());
        drop(pending);
        assert!(inbox.pending.lock().unwrap().is_empty());
        let pending = inbox.start(action()).unwrap();
        inbox.clear();
        assert!(pending.poll().unwrap().is_err());
        assert!(inbox.pending.lock().unwrap().is_empty());
    }

    #[test]
    fn a_window_that_does_not_answer_never_reports_success() {
        let inbox = Inbox::default();
        inbox.publish(json!([{"id":"ask", "revision":"v1", "actions":[{"id":"approve"}]}]));
        inbox.attach(Box::new(|_| Ok(())));
        assert!(inbox
            .within(action(), Duration::ZERO)
            .unwrap_err()
            .contains("hasn't confirmed"));
        assert!(inbox.pending.lock().unwrap().is_empty());
    }

    #[test]
    fn clearing_the_pairing_resets_the_window_views_and_cached_snapshot() {
        let inbox = Inbox::default();
        inbox.publish(json!([]));
        let reset = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let saw = Arc::clone(&reset);
        inbox.attach(Box::new(move |request| {
            if matches!(request, Request::Reset) {
                saw.store(true, std::sync::atomic::Ordering::Relaxed);
            }
            Ok(())
        }));
        inbox.clear();
        assert!(reset.load(std::sync::atomic::Ordering::Relaxed));
        assert!(inbox.snapshot().is_none());
    }

    #[test]
    fn reopening_a_read_uses_the_windows_source_check_but_never_relaxes_a_write() {
        let inbox = Arc::new(Inbox::default());
        let done = Arc::clone(&inbox);
        inbox.attach(Box::new(move |request| {
            if let Request::Action { id, action } = request {
                done.answer(
                    &id,
                    (action.item != "remembered").then(|| "Not remembered".into()),
                );
            }
            Ok(())
        }));
        let mut read = action();
        read.item = "remembered".into();
        read.action = "open".into();
        assert!(inbox.act(read.clone()).is_ok());
        read.item = "unknown".into();
        assert_eq!(inbox.act(read.clone()), Err("Not remembered".into()));
        read.item = "remembered".into();
        read.action = "comment".into();
        assert!(inbox.act(read).unwrap_err().contains("changed"));
    }

    #[test]
    fn the_windows_error_is_returned_and_an_unknown_reply_does_not_finish_an_action() {
        let inbox = Arc::new(Inbox::default());
        inbox.publish(json!([{"id":"ask", "revision":"v1", "actions":[{"id":"approve"}]}]));
        let failed = Arc::clone(&inbox);
        inbox.attach(Box::new(move |request| {
            if let Request::Action { id, .. } = request {
                failed.answer("another request", None);
                failed.answer(&id, Some("This item changed".into()));
            }
            Ok(())
        }));
        assert_eq!(inbox.act(action()), Err("This item changed".into()));
    }
}
