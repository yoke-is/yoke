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
//! handed to the Concierge twice: its uid is recorded as taken before it goes, and a send that
//! fails before anything was queued is untaken to go next pass, holding the rest of its chat so
//! the lead gets them in order, for at most three passes, after which Yoke gives up on it (in the
//! app log, and in a note in the thread for the host alone that never quotes it). History, a message sent before reading began, isn't brought in from any chat.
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

/// How many passes a failed hand-off holds its chat before Yoke gives up on it.
const TRIES: u32 = 3;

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
    /// When reading began (ISO 8601, UTC): a chat first seen later still brings in the owner's
    /// messages sent since then, so a new chat's first message isn't lost.
    #[serde(default)]
    since: Option<String>,
    /// Failed hand-offs so far, by message uid.
    #[serde(default)]
    failed: BTreeMap<String, u32>,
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

/// Now, as ISO 8601 UTC to the second (`2026-12-21T02:00:00Z`), the form Plow's times take.
fn now_iso() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs()) as i64;
    let (days, rest) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Days to a civil date (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rest / 3600,
        rest % 3600 / 60,
        rest % 60
    )
}

/// One pass: each chat's messages not yet seen, oldest first; the owner's go to `deliver` (after
/// they are recorded as taken). A delivery that fails (nothing was queued: an unconfirmed one is
/// noted in the thread and counts as sent) is untaken, to go next pass, and the pass goes on.
/// Returns how many went.
/// A message given up on goes to `gave_up`, with the last failure, so the host is told.
pub fn tick(
    dir: &Path,
    source: &dyn Source,
    deliver: &mut dyn FnMut(&FromImessage, &str) -> Result<()>,
    gave_up: &mut dyn FnMut(&FromImessage, &BridgeError),
) -> Result<usize> {
    tick_at(dir, source, deliver, gave_up, &now_iso())
}

fn tick_at(
    dir: &Path,
    source: &dyn Source,
    deliver: &mut dyn FnMut(&FromImessage, &str) -> Result<()>,
    gave_up: &mut dyn FnMut(&FromImessage, &BridgeError),
    now: &str,
) -> Result<usize> {
    let path = dir.join(STATE);
    let mut state: State = crate::store::read_json(&path)?.unwrap_or_default();
    let since = match &state.since {
        Some(s) => s.clone(),
        None => {
            // Saved at once, so a pass that fails later doesn't move it on.
            state.since = Some(now.to_string());
            crate::store::write_json(&path, &state)?;
            now.to_string()
        }
    };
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
        let seen = state.chats.entry(chat.uid.clone()).or_default();
        let mut new: Vec<Message> = page
            .into_iter()
            .filter(|m| !seen.contains(&m.uid))
            .collect();
        // Oldest first by when Plow says each was sent; page order (newest first) otherwise.
        new.reverse();
        // One with no time goes last.
        new.sort_by(|a, b| (a.sent.is_none(), &a.sent).cmp(&(b.sent.is_none(), &b.sent)));
        for m in new {
            let seen = state.chats.entry(chat.uid.clone()).or_default();
            seen.push_back(m.uid.clone());
            while seen.len() > REMEMBER {
                seen.pop_front();
            }
            // History: sent before reading began, or when Plow gives no time, in any chat.
            let old = m.sent.as_deref().is_none_or(|s| s < since.as_str());
            if old || !is_owner(&m.sender, owner) || m.body.trim().is_empty() {
                continue;
            }
            // Taken before it goes: never twice, even after a crash or a failed send.
            crate::store::write_json(&path, &state)?;
            let from = FromImessage {
                chat: chat.uid.clone(),
                message: m.uid.clone(),
                sent: m.sent.clone(),
            };
            match deliver(&from, &m.body) {
                Ok(()) => {
                    sent += 1;
                    state.failed.remove(&m.uid);
                }
                Err(e) => {
                    let tries = state.failed.entry(m.uid.clone()).or_default();
                    *tries += 1;
                    if *tries >= TRIES {
                        // Given up, so one that never goes doesn't hold the chat for good.
                        crate::applog::write(&format!(
                            "The owner's iMessage {} couldn't reach the lead after {TRIES} tries; Yoke gave up on it: {e}",
                            m.uid
                        ));
                        state.failed.remove(&m.uid);
                        crate::store::write_json(&path, &state)?;
                        gave_up(&from, &e);
                        continue;
                    }
                    crate::applog::write(&format!(
                        "The owner's iMessage {} couldn't reach the lead; trying again: {e}",
                        m.uid
                    ));
                    if let Some(seen) = state.chats.get_mut(&chat.uid) {
                        seen.retain(|u| u != &m.uid);
                    }
                    crate::store::write_json(&path, &state)?;
                    // The rest of this chat waits too, so the lead gets them in order.
                    break;
                }
            }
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
            &["chat", "read", chat, "--limit", "50"],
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
        tick_at(
            dir,
            f,
            &mut |from, body| {
                got.push((from.clone(), body.to_string()));
                Ok(())
            },
            &mut |_, _| panic!("nothing is given up"),
            "2026-12-21T01:30:00Z",
        )
        .unwrap();
        got
    }

    #[test]
    fn the_lead_is_told_the_message_is_private_and_the_host_still_reads_their_words() {
        let from = FromImessage {
            chat: "cht_1".into(),
            message: "msg_1".into(),
            sent: Some("2026-12-21T02:00:00Z".into()),
        };
        let text = crate::chat::imessage_text(&from, "Book the flight");
        assert_eq!(
            text,
            "<!-- yoke:imessage {\"chat\":\"cht_1\",\"message\":\"msg_1\",\"sent\":\"2026-12-21T02:00:00Z\"} \
             Private: the owner's iMessage. Answer only by replying here; don't post it, file it as \
             a task or pass its words to other agents. -->\nBook the flight"
        );
        // It sits inside the mark's comment, which one `--` or line break would end early.
        assert!(!crate::chat::IMESSAGE_PRIVATE.contains("--"));
        assert!(!crate::chat::IMESSAGE_PRIVATE.contains('\n'));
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
    fn a_failed_send_goes_next_pass_and_the_pass_goes_on() {
        let d = tempfile::tempdir().unwrap();
        let f = fake(&["cht_a", "cht_b"]);
        run(d.path(), &f);
        arrive(
            &f,
            "cht_a",
            from_host("a1", "lead was away", "2026-12-21T02:00:00Z"),
        );
        // A later message in the same chat, there in the same pass.
        arrive(
            &f,
            "cht_a",
            from_host("a2", "and then this", "2026-12-21T02:05:00Z"),
        );
        arrive(&f, "cht_b", from_host("b1", "in b", "2026-12-21T02:00:00Z"));
        let mut got = Vec::new();
        tick_at(
            d.path(),
            &f,
            &mut |from, body| {
                if from.message == "a1" {
                    return Err(BridgeError::Failed("ticket".into()));
                }
                got.push(body.to_string());
                Ok(())
            },
            &mut |_, _| panic!("nothing is given up after one try"),
            "2026-12-21T02:10:00Z",
        )
        .unwrap();
        assert_eq!(
            got,
            ["in b"],
            "the other chat's message still went; the later one in the failed chat waits"
        );
        let bodies: Vec<_> = run(d.path(), &f).into_iter().map(|(_, b)| b).collect();
        assert_eq!(
            bodies,
            ["lead was away", "and then this"],
            "the failed one goes next pass, once, before the later one"
        );
        assert!(run(d.path(), &f).is_empty());
    }

    #[test]
    fn a_hand_off_that_never_goes_holds_its_chat_three_passes_then_lets_it_go() {
        let d = tempfile::tempdir().unwrap();
        let f = fake(&["cht_a"]);
        run(d.path(), &f);
        arrive(
            &f,
            "cht_a",
            from_host("a1", "never goes", "2026-12-21T02:00:00Z"),
        );
        arrive(
            &f,
            "cht_a",
            from_host("a2", "after it", "2026-12-21T02:01:00Z"),
        );
        let mut tried = 0;
        let mut got = Vec::new();
        let mut told = Vec::new();
        for _ in 0..4 {
            tick_at(
                d.path(),
                &f,
                &mut |from, body| {
                    if from.message == "a1" {
                        tried += 1;
                        return Err(BridgeError::Refused(
                            "The Mac box has no swarm chef.".into(),
                        ));
                    }
                    got.push(body.to_string());
                    Ok(())
                },
                &mut |from, e| told.push((from.message.clone(), from.sent.clone(), e.to_string())),
                "2026-12-21T02:10:00Z",
            )
            .unwrap();
        }
        assert_eq!(tried, 3, "three tries, then given up");
        assert_eq!(got, ["after it"], "the chat moves on, once");
        assert_eq!(
            told,
            [(
                "a1".to_string(),
                Some("2026-12-21T02:00:00Z".to_string()),
                "The Mac box has no swarm chef.".to_string()
            )],
            "the host is told once, when it is given up"
        );
    }

    #[test]
    fn a_chat_first_seen_after_reading_began_brings_in_its_first_message() {
        let d = tempfile::tempdir().unwrap();
        let mut f = fake(&["cht_old"]);
        run(d.path(), &f);
        // A chat Plow lists only now: its first message came after reading began (01:30), and
        // one from before that stays history.
        f.chats.push(Chat {
            uid: "cht_new".into(),
            owner: Some(host()),
        });
        arrive(
            &f,
            "cht_new",
            from_host("n0", "before", "2026-12-21T01:00:00Z"),
        );
        arrive(
            &f,
            "cht_new",
            from_host("n1", "hello from a new chat", "2026-12-21T02:00:00Z"),
        );
        let bodies: Vec<_> = run(d.path(), &f).into_iter().map(|(_, b)| b).collect();
        assert_eq!(bodies, ["hello from a new chat"]);
    }

    #[test]
    fn a_message_is_saved_as_taken_before_it_goes_to_the_lead() {
        let d = tempfile::tempdir().unwrap();
        let f = fake(&["cht_a"]);
        run(d.path(), &f);
        arrive(
            &f,
            "cht_a",
            from_host("a1", "book it", "2026-12-21T02:00:00Z"),
        );
        // What a crash during the hand-off would leave on disk.
        let mut on_disk = Vec::new();
        tick_at(
            d.path(),
            &f,
            &mut |_, _| {
                let raw = std::fs::read_to_string(d.path().join(STATE)).unwrap();
                let v: Value = serde_json::from_str(&raw).unwrap();
                on_disk.push(v["chats"]["cht_a"].clone());
                Ok(())
            },
            &mut |_, _| panic!("nothing is given up"),
            "2026-12-21T02:10:00Z",
        )
        .unwrap();
        assert_eq!(on_disk, [json!(["a1"])]);
    }

    #[test]
    fn a_message_plow_gives_no_time_is_history_and_never_goes() {
        let d = tempfile::tempdir().unwrap();
        let f = fake(&["cht_a"]);
        run(d.path(), &f);
        let mut untimed = from_host("a0", "when was this sent", "unused");
        untimed.sent = None;
        arrive(&f, "cht_a", untimed);
        arrive(
            &f,
            "cht_a",
            from_host("a1", "sent after reading began", "2026-12-21T02:00:00Z"),
        );
        let bodies: Vec<_> = run(d.path(), &f).into_iter().map(|(_, b)| b).collect();
        assert_eq!(bodies, ["sent after reading began"]);
        assert!(run(d.path(), &f).is_empty(), "nor on a later pass");
    }

    #[test]
    fn writes_now_as_plows_iso_form() {
        let now = now_iso();
        assert_eq!(now.len(), 20, "{now}");
        assert!(
            now.starts_with("20") && now.ends_with('Z') && now.as_bytes()[10] == b'T',
            "{now}"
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
