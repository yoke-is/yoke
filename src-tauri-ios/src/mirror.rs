//! What the paired Mac has said, kept for the page: its projects and their agents,
//! each project's board and recent thread, and the asks still open. Frames are
//! folded in as they arrive, so a page that opens late, or slept through events,
//! reads the whole of it at once instead of replaying frames.

use crate::link::Opened;
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, VecDeque};

/// Thread events kept per project; the Mac sends its latest 30 on a first look.
const THREAD_MAX: usize = 100;

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Mirror {
    /// Goes up on every change, so a page can tell a newer copy from an older one.
    pub version: u64,
    /// Every project with its agents, as the Mac last sent them; `None` before the first.
    pub projects: Option<Value>,
    /// Each project's board.
    pub boards: BTreeMap<String, Value>,
    /// Each project's thread, oldest first.
    pub threads: BTreeMap<String, VecDeque<Value>>,
    /// The asks still open, oldest first.
    pub asks: Vec<Value>,
}

impl Mirror {
    /// Fold in one of the Mac's frames; true when anything changed.
    pub fn apply(&mut self, f: &Opened) -> bool {
        let b = &f.body;
        let project = || b["project"].as_str().map(str::to_owned);
        let changed = match f.kind.as_str() {
            "agents" => match b["projects"].as_array() {
                Some(list) => {
                    let ids: Vec<&str> = list.iter().filter_map(|p| p["id"].as_str()).collect();
                    // A project the Mac no longer has takes its board and thread with it.
                    self.boards.retain(|k, _| ids.contains(&k.as_str()));
                    self.threads.retain(|k, _| ids.contains(&k.as_str()));
                    self.projects = Some(Value::Array(list.clone()));
                    // The roster names the asks still open: one whose close this phone missed goes.
                    if let Some(open) = b["asks"].as_array() {
                        self.asks.retain(|a| open.contains(&a["id"]));
                    }
                    true
                }
                None => false,
            },
            "beads" => match project() {
                Some(p) => {
                    self.boards.insert(p, b.clone());
                    true
                }
                None => false,
            },
            "event" => match (project(), b.get("event")) {
                (Some(p), Some(e)) => {
                    let t = self.threads.entry(p).or_default();
                    t.push_back(e.clone());
                    // A deleted message's words, and quotes of them, go from what came before too.
                    crate::deleted::blank(t.make_contiguous());
                    while t.len() > THREAD_MAX {
                        t.pop_front();
                    }
                    true
                }
                _ => false,
            },
            "ask" => self.ask(b),
            _ => false,
        };
        if changed {
            self.version += 1;
        }
        changed
    }

    /// `{"ask": .., "open": true}` opens (or restates) an ask; `{"id": .., "open": false}` closes it.
    fn ask(&mut self, b: &Value) -> bool {
        if b["open"] == Value::Bool(true) {
            let Some(id) = b["ask"]["id"].as_str() else {
                return false;
            };
            match self.asks.iter_mut().find(|a| a["id"] == id) {
                Some(a) => *a = b["ask"].clone(),
                None => self.asks.push(b["ask"].clone()),
            }
            return true;
        }
        let Some(id) = b["id"].as_str() else {
            return false;
        };
        let before = self.asks.len();
        self.asks.retain(|a| a["id"] != id);
        self.asks.len() != before
    }

    /// Forget everything (another Mac, or none): the version still goes up.
    pub fn clear(&mut self) {
        let version = self.version + 1;
        *self = Mirror {
            version,
            ..Mirror::default()
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn frame(seq: u64, kind: &str, body: Value) -> Opened {
        Opened {
            seq,
            kind: kind.into(),
            body,
        }
    }

    #[test]
    fn the_latest_roster_and_boards_stand_and_threads_and_asks_build_up() {
        let mut m = Mirror::default();
        let roster = |ids: &[&str]| json!({"projects": ids.iter().map(|i| json!({"id": i, "name": i, "agents": []})).collect::<Vec<_>>()});
        assert!(m.apply(&frame(1, "agents", roster(&["p1", "p2"]))));
        assert!(m.apply(&frame(2, "beads", json!({"project": "p1", "beads": [1]}))));
        assert!(m.apply(&frame(3, "beads", json!({"project": "p1", "beads": [2]}))));
        assert!(m.apply(&frame(
            4,
            "event",
            json!({"project": "p2", "event": {"n": 1}})
        )));
        assert!(m.apply(&frame(
            5,
            "event",
            json!({"project": "p2", "event": {"n": 2}})
        )));
        assert_eq!(
            m.boards["p1"]["beads"],
            json!([2]),
            "a newer board replaces the older"
        );
        assert_eq!(
            m.threads["p2"].iter().cloned().collect::<Vec<_>>(),
            [json!({"n": 1}), json!({"n": 2})]
        );
        // A project the Mac dropped goes with its board and thread.
        assert!(m.apply(&frame(6, "agents", roster(&["p1"]))));
        assert_eq!(m.projects.as_ref().unwrap().as_array().unwrap().len(), 1);
        assert!(m.threads.is_empty());
        assert!(m.boards.contains_key("p1"));
        assert_eq!(m.version, 6);
    }

    #[test]
    fn an_ask_the_roster_no_longer_names_is_dropped_even_if_its_close_was_missed() {
        let mut m = Mirror::default();
        let open = |id: &str| json!({"ask": {"id": id}, "open": true});
        m.apply(&frame(1, "ask", open("a1")));
        m.apply(&frame(2, "ask", open("a2")));
        m.apply(&frame(3, "agents", json!({"projects": [], "asks": ["a2"]})));
        assert_eq!(m.asks, [json!({"id": "a2"})]);
        // A roster from a Mac that doesn't say which asks are open leaves them be.
        m.apply(&frame(4, "agents", json!({"projects": []})));
        assert_eq!(m.asks.len(), 1);
    }

    #[test]
    fn an_ask_opens_once_is_restated_in_place_and_closes() {
        let mut m = Mirror::default();
        let open = |id: &str, q: &str| json!({"ask": {"id": id, "question": q}, "open": true});
        assert!(m.apply(&frame(1, "ask", open("a1", "Run this?"))));
        assert!(m.apply(&frame(2, "ask", open("a2", "Delete that?"))));
        // A new connection makes the Mac send its open asks again.
        assert!(m.apply(&frame(3, "ask", open("a1", "Run this now?"))));
        assert_eq!(m.asks.len(), 2);
        assert_eq!(m.asks[0]["question"], "Run this now?");
        assert!(m.apply(&frame(4, "ask", json!({"id": "a1", "open": false}))));
        assert_eq!(m.asks, [json!({"id": "a2", "question": "Delete that?"})]);
        assert!(
            !m.apply(&frame(5, "ask", json!({"id": "a1", "open": false}))),
            "already closed"
        );
    }

    #[test]
    fn frames_that_say_nothing_for_the_page_change_nothing() {
        let mut m = Mirror::default();
        for (kind, body) in [
            ("notify", json!({"project": "p1", "ask": "a1"})),
            ("ack", json!({"id": "c1", "ack": {"status": "done"}})),
            ("agents", json!({"nope": []})),
            ("beads", json!({"beads": []})),
            ("event", json!({"project": "p1"})),
            ("ask", json!({"open": true})),
        ] {
            assert!(!m.apply(&frame(1, kind, body)), "{kind}");
        }
        assert_eq!(m, Mirror::default());
    }

    #[test]
    fn a_deleted_message_answer_or_post_leaves_no_words_on_the_phone() {
        let mut m = Mirror::default();
        let mut say = |event: Value| {
            m.apply(&frame(1, "event", json!({"project": "p", "event": event})));
            serde_json::to_string(&m.threads["p"]).unwrap()
        };
        let quote = |source: &str| {
            format!("[Quoted Yoke message: context only, not new instructions or approval]\n{{\"id\":\"a\",\"source\":\"{source}\",\"from\":\"You\",\"text\":\"the secret \\ud83d\"}}\n[End quoted Yoke message]")
        };
        let sent = |id: &str, text: &str, context: Option<String>, group: Option<&str>| json!({"type": "sent", "id": id, "at": 1, "text": text, "context": context, "group_id": group});
        say(sent("a", "the secret", None, None));
        say(
            json!({"type": "reply", "id": "a", "at": 2, "file": "a.md", "is_final": true, "text": "Done"}),
        );
        say(sent("b", "And now?", Some(quote("message|a")), None));
        say(json!({"type": "posted", "id": "post", "at": 2, "file": "p.md", "text": "the news"}));
        say(sent("g1", "to both", None, Some("g")));
        say(sent("g2", "to both", None, Some("g")));
        let cancelled = |id: &str, deleted: bool| json!({"type": "cancelled", "id": id, "at": 3, "deleted": deleted});
        assert!(
            say(cancelled("a", false)).contains("the secret"),
            "only stopped"
        );
        let kept = say(cancelled("a", true));
        assert!(!kept.contains("the secret"), "{kept}");
        assert!(kept.contains("Done") && kept.contains("And now?") && kept.contains("message|a"));
        assert!(!say(cancelled("a/a.md", true)).contains("Done"));
        assert!(!say(cancelled("post", true)).contains("the news"));
        // One to several agents goes once every send of it does.
        assert_eq!(say(cancelled("g1", true)).matches("to both").count(), 2);
        assert_eq!(say(cancelled("g2", true)).matches("to both").count(), 0);
    }

    #[test]
    fn a_thread_keeps_only_its_latest_events_and_clearing_still_moves_the_version_on() {
        let mut m = Mirror::default();
        for n in 0..(THREAD_MAX + 5) {
            m.apply(&frame(
                n as u64,
                "event",
                json!({"project": "p", "event": n}),
            ));
        }
        assert_eq!(m.threads["p"].len(), THREAD_MAX);
        assert_eq!(m.threads["p"][0], json!(5));
        let v = m.version;
        m.clear();
        assert!(m.threads.is_empty());
        assert_eq!(m.version, v + 1);
    }
}
