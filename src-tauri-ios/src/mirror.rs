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
    /// The Mac window's Inbox. `None` until it publishes one, or on an older Mac.
    pub inbox: Option<Value>,
    pub inbox_owner: Option<String>,
    pub inbox_receipts: Vec<String>,
    #[serde(skip)]
    pub inbox_version: Option<String>,
    #[serde(skip)]
    inbox_parts: Option<InboxParts>,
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

#[derive(Debug, Clone, PartialEq)]
struct InboxParts {
    version: String,
    owner: String,
    after: Option<String>,
    parts: Vec<Option<String>>,
}

impl Mirror {
    pub fn is_empty(&self) -> bool {
        self == &Self {
            version: self.version,
            ..Self::default()
        }
    }

    /// Fold in one of the Mac's frames; true when anything changed.
    pub fn apply(&mut self, f: &Opened) -> bool {
        let b = &f.body;
        if f.kind == "presence" && b.get("inbox_part").is_some() {
            let had_owner = self.inbox_owner.clone();
            self.inbox_manifest(&b["inbox"]);
            let complete = self.inbox_part(&b["inbox_part"]);
            if !complete && had_owner.is_some() && self.inbox_owner != had_owner {
                self.version += 1;
                return true;
            }
            return complete;
        }
        if f.kind == "agents" && b.get("inbox_part").is_some() {
            return self.inbox_part(&b["inbox_part"]);
        }
        let project = || b["project"].as_str().map(str::to_owned);
        let changed = match f.kind.as_str() {
            "agents" => match b["projects"].as_array() {
                Some(list) => {
                    let ids: Vec<&str> = list.iter().filter_map(|p| p["id"].as_str()).collect();
                    // A project the Mac no longer has takes its board and thread with it.
                    self.boards.retain(|k, _| ids.contains(&k.as_str()));
                    self.threads.retain(|k, _| ids.contains(&k.as_str()));
                    self.projects = Some(Value::Array(list.clone()));
                    if b["inbox_stream"] != true {
                        self.inbox_manifest(&b["inbox"]);
                    }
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

    fn inbox_manifest(&mut self, value: &Value) {
        let version = value["version"].as_str();
        let owner = value["owner"].as_str();
        let count = value["parts"].as_u64().filter(|n| *n > 0 && *n <= 4096);
        let after = value["after"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .map(str::to_owned);
        if let (Some(version), Some(owner), Some(count)) = (version, owner, count) {
            if self.inbox_owner.as_deref() != Some(owner) {
                self.inbox = None;
                self.inbox_owner = None;
                self.inbox_version = None;
                self.inbox_receipts.clear();
            }
            if self.inbox_parts.as_ref().is_none_or(|p| {
                p.version != version
                    || p.owner != owner
                    || p.after != after
                    || p.parts.len() != count as usize
            }) {
                self.inbox_parts = Some(InboxParts {
                    version: version.into(),
                    owner: owner.into(),
                    after,
                    parts: vec![None; count as usize],
                });
            }
        } else {
            self.inbox_parts = None;
            self.inbox = None;
            self.inbox_owner = None;
            self.inbox_version = None;
            self.inbox_receipts.clear();
        }
    }

    fn inbox_part(&mut self, value: &Value) -> bool {
        let Some(parts) = &mut self.inbox_parts else {
            return false;
        };
        if value["version"] != parts.version {
            return false;
        }
        let Some(index) = value["index"]
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
        else {
            return false;
        };
        let Some(slot) = parts.parts.get_mut(index) else {
            return false;
        };
        let Some(text) = value["text"]
            .as_str()
            .filter(|t| t.chars().count() <= 16_000)
        else {
            return false;
        };
        *slot = Some(text.into());
        if parts.parts.iter().any(Option::is_none) {
            return false;
        }
        let text = parts
            .parts
            .iter()
            .filter_map(Option::as_deref)
            .collect::<String>();
        let Ok(value) = serde_json::from_str::<Value>(&text) else {
            return false;
        };
        if !value.is_array() {
            return false;
        }
        let receipt = parts
            .after
            .as_ref()
            .filter(|id| !self.inbox_receipts.contains(id));
        if self.inbox.as_ref() == Some(&value)
            && self.inbox_version.as_deref() == Some(&parts.version)
            && receipt.is_none()
        {
            return false;
        }
        if let Some(id) = receipt {
            self.inbox_receipts.push(id.clone());
            if self.inbox_receipts.len() > 64 {
                self.inbox_receipts.remove(0);
            }
        }
        self.inbox = Some(value);
        self.inbox_owner = Some(parts.owner.clone());
        self.inbox_version = Some(parts.version.clone());
        self.version += 1;
        true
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

    #[test]
    fn a_receipt_waits_for_every_part_even_when_the_inbox_text_has_not_changed() {
        let mut m = Mirror::default();
        let part = |after: Option<&str>, index, text| {
            frame(
                1,
                "presence",
                json!({
                    "inbox":{"version":"v1", "parts":2, "owner":"owner", "after":after},
                    "inbox_part":{"version":"v1", "index":index, "text":text}
                }),
            )
        };
        assert!(!m.apply(&part(None, 0, "[")));
        assert!(m.apply(&part(None, 1, "]")));
        assert!(m.inbox_receipts.is_empty());
        assert!(!m.apply(&part(Some("command"), 0, "[")));
        assert!(m.inbox_receipts.is_empty());
        assert!(m.apply(&part(Some("command"), 1, "]")));
        assert_eq!(m.inbox_receipts, ["command"]);
        m.apply(&frame(
            2,
            "agents",
            json!({"projects":[], "inbox_stream":true}),
        ));
        assert_eq!(m.inbox, Some(json!([])));
        assert_eq!(m.inbox_receipts, ["command"]);
    }

    #[test]
    fn inbox_parts_stream_live_without_replacing_the_retained_project_roster() {
        let mut m = Mirror::default();
        m.apply(&frame(9, "agents", json!({"projects":[{"id":"p"}]})));
        let body = json!({"inbox":{"version":"v1", "parts":1, "owner":"owner"}, "inbox_part":{"version":"v1", "index":0, "text":"[{\"id\":\"ask\"}]"}});
        assert!(m.apply(&frame(9, "presence", body)));
        assert_eq!(m.projects, Some(json!([{"id":"p"}])));
        assert_eq!(m.inbox, Some(json!([{"id":"ask"}])));
        assert_eq!(m.inbox_owner.as_deref(), Some("owner"));
    }

    #[test]
    fn an_inbox_is_published_only_after_all_its_parts_arrive_and_old_parts_cannot_replace_it() {
        let mut m = Mirror::default();
        let manifest = |version| json!({"projects": [], "inbox": {"version": version, "parts": 2, "owner":"owner"}});
        let part = |version, index, text| {
            frame(
                1,
                "agents",
                json!({"inbox_part": {"version":version, "index":index, "text":text}}),
            )
        };
        m.apply(&frame(1, "agents", manifest("a")));
        assert!(!m.apply(&part("a", 0, "[{\"id\":\"old\"}")));
        assert_eq!(m.inbox, None);
        m.apply(&frame(2, "agents", manifest("b")));
        assert!(!m.apply(&part("a", 1, "]")));
        assert!(!m.apply(&part("b", 1, "]")));
        assert!(m.apply(&part("b", 0, "[{\"id\":\"current\"}")));
        assert_eq!(m.inbox, Some(json!([{"id":"current"}])));
        assert!(!m.apply(&part("a", 0, "[]")));
        assert_eq!(m.inbox, Some(json!([{"id":"current"}])));
        m.clear();
        assert_eq!(m.inbox, None);
        assert!(!m.apply(&part("b", 0, "[]")));
    }

    #[test]
    fn an_older_mac_is_unknown_rather_than_an_empty_inbox() {
        let mut m = Mirror::default();
        m.apply(&frame(1, "agents", json!({"projects": []})));
        assert_eq!(m.inbox, None);
        m.apply(&frame(
            2,
            "agents",
            json!({"projects": [], "inbox": {"version":"empty", "parts":1, "owner":"owner"}}),
        ));
        assert!(m.apply(&frame(
            3,
            "agents",
            json!({"inbox_part":{"version":"empty", "index":0, "text":"[]"}})
        )));
        assert_eq!(m.inbox, Some(json!([])));
        m.apply(&frame(4, "agents", json!({"projects": []})));
        assert_eq!(m.inbox, None);
    }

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
