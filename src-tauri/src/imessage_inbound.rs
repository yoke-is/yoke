//! The host's iMessages to this Mac's Plow line, shown in a project's Yoke thread and handed to
//! its Concierge, once each.
//!
//! Off unless `imessage-inbound.json` in the app's folder says `{"on": true, "project": "<id>"}`:
//! until Yoke also routes the Concierge's answer (so the Concierge stops answering Plow itself),
//! turning it on would give the host two answers. While on, every tick reads each chat on the
//! line. Only a message whose sender is the chat's owner, matched on Plow's participant uid or the
//! owner's phone or email (`provider_key`), never a display name, counts; anyone else in a group
//! chat is left out. Each counted message goes into the thread as the host's, marked with where it
//! came from and when Plow says it was sent (delivery can be late and out of order), and is never
//! handed to the Concierge twice: its uid is recorded as taken before it goes, so a crash midway
//! loses it rather than sending it again. A chat seen for the first time only records what it
//! holds, so turning this on doesn't replay a chat's history.
//!
//! Every such message stays with the host: never shared with a room's guests or the paired phone,
//! never sent to Memory or to chat-log storage (`chat::private_to_host`). A group chat's message
//! is treated the same as a private one's, the safe reading when in doubt. It doesn't count as the
//! host writing in Yoke, so it doesn't end Away. Stop reads and sends nothing (the loop halts).

use crate::bridge::{BridgeError, Result};
use crate::chat::FromImessage;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, VecDeque};
use std::path::Path;

pub const SETTING: &str = "imessage-inbound.json";
pub const STATE: &str = "imessage-inbound-state.json";

/// How many message uids each chat remembers as taken or seen.
const REMEMBER: usize = 400;

/// How often the background loop reads the chats.
pub const EVERY: std::time::Duration = std::time::Duration::from_secs(20);

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct Setting {
    #[serde(default)]
    pub on: bool,
    #[serde(default)]
    pub project: String,
}

/// The setting, or off when it is missing, unreadable or names no project.
pub fn setting(dir: &Path) -> Option<Setting> {
    let s: Setting = crate::store::read_json(&dir.join(SETTING)).ok().flatten()?;
    (s.on && !s.project.is_empty()).then_some(s)
}

/// Who owns a chat, as Plow names its participants: its `uid`, and its phone or email.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Owner {
    pub uid: Option<String>,
    pub key: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Chat {
    pub uid: String,
    /// None when Plow named no owner: such a chat is skipped.
    pub owner: Option<Owner>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Message {
    pub uid: String,
    pub body: String,
    pub sender: Value,
    /// As Plow gives it (ISO 8601).
    pub sent: Option<String>,
}

/// Plow's chats and their newest messages; `plow` itself in the app, a fake in tests.
pub trait Source {
    fn chats(&self) -> Result<Vec<Chat>>;
    /// The newest messages of `chat`, newest first.
    fn read(&self, chat: &str) -> Result<Vec<Message>>;
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct State {
    /// Per chat, the uids already seen (taken or not counted), newest last.
    #[serde(default)]
    chats: BTreeMap<String, VecDeque<String>>,
}

/// Whether `sender` is `owner`: a member whose participant uid, or else phone or email, matches.
/// A display name never counts, and a sender with neither field is no one.
fn is_owner(sender: &Value, owner: &Owner) -> bool {
    let field = |k: &str| {
        sender
            .get(k)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    };
    if field("type") != Some("member") {
        return false;
    }
    // The participant uid decides when both have one; the phone or email otherwise.
    if let (Some(want), Some(got)) = (&owner.uid, field("uid")) {
        return want == got;
    }
    matches!((&owner.key, field("provider_key")), (Some(want), Some(got)) if want == got)
}

/// One pass: each chat's messages not yet seen, oldest first; the owner's go to `deliver` (after
/// they are recorded as taken). Returns how many went.
pub fn tick(
    dir: &Path,
    source: &dyn Source,
    deliver: &mut dyn FnMut(&FromImessage, &str) -> Result<()>,
) -> Result<usize> {
    let path = dir.join(STATE);
    let mut state: State = crate::store::read_json(&path)?.unwrap_or_default();
    let mut sent = 0;
    for chat in source.chats()? {
        let Some(owner) = &chat.owner else {
            continue;
        };
        let page = match source.read(&chat.uid) {
            Ok(p) => p,
            Err(e) => {
                eprintln!("yoke: couldn't read a Plow chat for the host's iMessages: {e}");
                continue;
            }
        };
        let first_time = !state.chats.contains_key(&chat.uid);
        let seen = state.chats.entry(chat.uid.clone()).or_default();
        let mut new: Vec<Message> = page
            .into_iter()
            .filter(|m| !seen.contains(&m.uid))
            .collect();
        // Oldest first by when Plow says each was sent; page order (newest first) otherwise.
        new.reverse();
        new.sort_by(|a, b| a.sent.cmp(&b.sent));
        for m in new {
            let seen = state.chats.entry(chat.uid.clone()).or_default();
            seen.push_back(m.uid.clone());
            while seen.len() > REMEMBER {
                seen.pop_front();
            }
            if first_time || !is_owner(&m.sender, owner) || m.body.trim().is_empty() {
                continue;
            }
            // Taken before it goes: never twice, even after a crash or a failed send.
            crate::store::write_json(&path, &state)?;
            let from = FromImessage {
                chat: chat.uid.clone(),
                message: m.uid.clone(),
                sent: m.sent.clone(),
            };
            deliver(&from, &m.body)?;
            sent += 1;
        }
    }
    crate::store::write_json(&path, &state)?;
    Ok(sent)
}

/// `plow chat list`'s chats with their owners, from its raw JSON.
pub fn chats_of(v: &Value) -> Vec<Chat> {
    let text = |v: Option<&Value>| {
        v.and_then(Value::as_str)
            .map(str::to_string)
            .filter(|s| !s.is_empty())
    };
    v.get("chats")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|c| {
            let uid = text(c.get("uid")).filter(|u| u.starts_with("cht_"))?;
            let owner = c
                .get("participants")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .find(|p| p.get("role").and_then(Value::as_str) == Some("owner"))
                .map(|p| Owner {
                    uid: text(p.get("uid")),
                    key: text(p.get("provider_key")),
                })
                .filter(|o| o.uid.is_some() || o.key.is_some());
            Some(Chat { uid, owner })
        })
        .collect()
}

/// A `plow chat read` page's messages, newest first as plow gives them.
pub fn messages_of(v: &Value) -> Vec<Message> {
    v.get("messages")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|m| {
            Some(Message {
                uid: m.get("uid")?.as_str()?.to_string(),
                body: m
                    .get("body")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                sender: m.get("sender").cloned().unwrap_or(Value::Null),
                sent: m
                    .get("created_at")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            })
        })
        .collect()
}

/// This Mac's `plow`, read-only: `chat list` and `chat read`.
pub struct PlowSource<'a> {
    pub b: &'a crate::bridge::KitchenBridge,
}

impl Source for PlowSource<'_> {
    fn chats(&self) -> Result<Vec<Chat>> {
        Ok(chats_of(&crate::bots::plow_json(
            self.b,
            &["chat", "list"],
        )?))
    }

    fn read(&self, chat: &str) -> Result<Vec<Message>> {
        if !chat.starts_with("cht_") {
            return Err(BridgeError::Invalid("not a Plow chat".into()));
        }
        Ok(messages_of(&crate::bots::plow_json(
            self.b,
            &["chat", "read", chat, "--limit", "20"],
        )?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;

    struct Fake {
        chats: Vec<Chat>,
        pages: RefCell<BTreeMap<String, Vec<Message>>>,
    }

    impl Source for Fake {
        fn chats(&self) -> Result<Vec<Chat>> {
            Ok(self.chats.clone())
        }
        fn read(&self, chat: &str) -> Result<Vec<Message>> {
            Ok(self.pages.borrow().get(chat).cloned().unwrap_or_default())
        }
    }

    fn host() -> Owner {
        Owner {
            uid: Some("cpt_host".into()),
            key: Some("+15550100000".into()),
        }
    }

    fn msg(uid: &str, body: &str, sender: Value, sent: &str) -> Message {
        Message {
            uid: uid.into(),
            body: body.into(),
            sender,
            sent: Some(sent.into()),
        }
    }

    fn from_host(uid: &str, body: &str, sent: &str) -> Message {
        msg(
            uid,
            body,
            json!({"type": "member", "uid": "cpt_host", "provider_key": "+15550100000", "display_name": "Pat"}),
            sent,
        )
    }

    fn fake(chats: &[&str]) -> Fake {
        Fake {
            chats: chats
                .iter()
                .map(|c| Chat {
                    uid: c.to_string(),
                    owner: Some(host()),
                })
                .collect(),
            pages: RefCell::new(BTreeMap::new()),
        }
    }

    /// `page` becomes chat's newest-first page with `m` on top.
    fn arrive(f: &Fake, chat: &str, m: Message) {
        f.pages
            .borrow_mut()
            .entry(chat.into())
            .or_default()
            .insert(0, m);
    }

    fn run(dir: &Path, f: &Fake) -> Vec<(FromImessage, String)> {
        let mut got = Vec::new();
        tick(dir, f, &mut |from, body| {
            got.push((from.clone(), body.to_string()));
            Ok(())
        })
        .unwrap();
        got
    }

    #[test]
    fn a_chat_seen_first_replays_nothing_then_each_new_host_message_goes_once_oldest_first() {
        let d = tempfile::tempdir().unwrap();
        let f = fake(&["cht_one"]);
        arrive(
            &f,
            "cht_one",
            from_host("m1", "old news", "2026-12-21T01:00:00Z"),
        );
        assert!(run(d.path(), &f).is_empty(), "history isn't replayed");
        // Delivered late and out of order: Plow's page has the later one on top.
        arrive(
            &f,
            "cht_one",
            from_host("m2", "first", "2026-12-21T02:00:00Z"),
        );
        arrive(
            &f,
            "cht_one",
            from_host("m3", "second", "2026-12-21T03:00:00Z"),
        );
        {
            let mut pages = f.pages.borrow_mut();
            pages.get_mut("cht_one").unwrap().swap(0, 1);
        }
        let got = run(d.path(), &f);
        let bodies: Vec<_> = got.iter().map(|(_, b)| b.as_str()).collect();
        assert_eq!(bodies, ["first", "second"]);
        assert_eq!(got[0].0.sent.as_deref(), Some("2026-12-21T02:00:00Z"));
        assert_eq!(got[0].0.chat, "cht_one");
        assert_eq!(got[0].0.message, "m2");
        assert!(run(d.path(), &f).is_empty(), "never twice");
    }

    #[test]
    fn only_the_owner_counts_never_by_display_name() {
        let d = tempfile::tempdir().unwrap();
        let f = fake(&["cht_group"]);
        run(d.path(), &f);
        // Someone else in a group chat, even named like the host, and an agent.
        arrive(
            &f,
            "cht_group",
            msg(
                "x1",
                "from Sam",
                json!({"type": "member", "uid": "cpt_sam", "provider_key": "+15550109999", "display_name": "Pat"}),
                "2026-12-21T02:00:00Z",
            ),
        );
        arrive(
            &f,
            "cht_group",
            msg(
                "x2",
                "a name alone",
                json!({"type": "member", "display_name": "Pat"}),
                "2026-12-21T02:01:00Z",
            ),
        );
        arrive(
            &f,
            "cht_group",
            msg(
                "x3",
                "an agent",
                json!({"type": "agent", "relationship": "peer", "uid": "cpt_host"}),
                "2026-12-21T02:02:00Z",
            ),
        );
        // The owner's participant uid wins over a matching phone number on someone else.
        arrive(
            &f,
            "cht_group",
            msg(
                "x4",
                "same phone, other uid",
                json!({"type": "member", "uid": "cpt_other", "provider_key": "+15550100000"}),
                "2026-12-21T02:03:00Z",
            ),
        );
        arrive(
            &f,
            "cht_group",
            from_host("x5", "from the host", "2026-12-21T02:04:00Z"),
        );
        // A sender Plow gives only a phone for still matches on it.
        arrive(
            &f,
            "cht_group",
            msg(
                "x6",
                "phone only",
                json!({"type": "member", "provider_key": "+15550100000"}),
                "2026-12-21T02:05:00Z",
            ),
        );
        let bodies: Vec<_> = run(d.path(), &f).into_iter().map(|(_, b)| b).collect();
        assert_eq!(bodies, ["from the host", "phone only"]);
    }

    #[test]
    fn a_chat_with_no_owner_named_is_skipped() {
        let d = tempfile::tempdir().unwrap();
        let mut f = fake(&["cht_bare"]);
        f.chats[0].owner = None;
        run(d.path(), &f);
        arrive(
            &f,
            "cht_bare",
            from_host("m1", "hi", "2026-12-21T02:00:00Z"),
        );
        assert!(run(d.path(), &f).is_empty());
    }

    #[test]
    fn a_message_taken_before_a_failed_send_isnt_sent_again() {
        let d = tempfile::tempdir().unwrap();
        let f = fake(&["cht_one"]);
        run(d.path(), &f);
        arrive(&f, "cht_one", from_host("m1", "hi", "2026-12-21T02:00:00Z"));
        let failed = tick(d.path(), &f, &mut |_, _| {
            Err(BridgeError::Failed("ticket".into()))
        });
        assert!(failed.is_err());
        assert!(
            run(d.path(), &f).is_empty(),
            "taken before it went: at most once"
        );
    }

    #[test]
    fn several_chats_each_deliver_their_new_messages() {
        let d = tempfile::tempdir().unwrap();
        let f = fake(&["cht_a", "cht_b"]);
        run(d.path(), &f);
        arrive(&f, "cht_a", from_host("a1", "in a", "2026-12-21T02:00:00Z"));
        arrive(&f, "cht_b", from_host("b1", "in b", "2026-12-21T02:00:00Z"));
        arrive(
            &f,
            "cht_a",
            from_host("a2", "in a again", "2026-12-21T02:01:00Z"),
        );
        let bodies: Vec<_> = run(d.path(), &f).into_iter().map(|(_, b)| b).collect();
        assert_eq!(bodies, ["in a", "in a again", "in b"]);
    }

    #[test]
    fn off_unless_the_setting_says_on_with_a_project() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(setting(d.path()), None);
        std::fs::write(d.path().join(SETTING), r#"{"on": true}"#).unwrap();
        assert_eq!(setting(d.path()), None);
        std::fs::write(d.path().join(SETTING), r#"{"on": false, "project": "p"}"#).unwrap();
        assert_eq!(setting(d.path()), None);
        std::fs::write(d.path().join(SETTING), "not json").unwrap();
        assert_eq!(setting(d.path()), None);
        std::fs::write(d.path().join(SETTING), r#"{"on": true, "project": "p"}"#).unwrap();
        assert_eq!(setting(d.path()).map(|s| s.project), Some("p".into()));
    }

    #[test]
    fn reads_owners_and_messages_from_plows_json() {
        let chats = chats_of(&json!({"chats": [
            {"uid": "cht_1", "participants": [
                {"relationship": "self", "type": "agent", "line": {"uid": "lin_1"}},
                {"role": "owner", "type": "member", "uid": "cpt_host", "provider_key": "+15550100000", "display_name": "Pat"},
                {"role": "member", "type": "member", "uid": "cpt_sam", "display_name": "Sam"}]},
            {"uid": "cht_2", "participants": [{"role": "member", "uid": "cpt_sam"}]},
            {"uid": "bad"}
        ]}));
        assert_eq!(chats.len(), 2);
        assert_eq!(chats[0].owner, Some(host()));
        assert_eq!(chats[1].owner, None);
        let msgs = messages_of(&json!({"messages": [
            {"uid": "msg_2", "body": "hi", "sender": {"type": "member"}, "created_at": "2026-12-21T02:00:00Z"},
            {"body": "no uid"}
        ]}));
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].sent.as_deref(), Some("2026-12-21T02:00:00Z"));
    }
}
