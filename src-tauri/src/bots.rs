//! Bots reached through Plow chats (`@grok` and friends): the alias → chat
//! settings in `bots.json`, and the `plow chat send|read` calls.
//!
//! Plow authenticates as this Mac's agent line from `$PLOW_HOME/agent.env`.
//! Yoke never reads that file; it only tells `plow` which home to use.

use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::exec::{self, Spec};
use crate::store::{read_json, write_json, Store};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

const PLOW_TIMEOUT: Duration = Duration::from_secs(30);
/// How far back one poll looks for the bot's answers.
const READ_LIMIT: &str = "50";
/// `plow` exit code: the request was sent but the answer was lost.
const OUTCOME_UNKNOWN: i32 = 5;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct BotSettings {
    /// Alias (lowercase, without `@`) → Plow chat uid (`cht_…`).
    #[serde(default)]
    pub aliases: BTreeMap<String, String>,
    /// `PLOW_HOME` for `plow`; unset means plow's own default (`~/.plow`).
    #[serde(default)]
    pub plow_home: Option<String>,
}

const FILE: &str = "bots.json";

pub fn load(store: &Store) -> Result<BotSettings> {
    Ok(read_json(&store.dir().join(FILE))?.unwrap_or_default())
}

/// Read-change-write `bots.json` under the store lock.
pub fn update(
    store: &Store,
    change: impl FnOnce(&mut BotSettings) -> Result<()>,
) -> Result<BotSettings> {
    let _g = store.lock();
    let mut s = load(store)?;
    change(&mut s)?;
    write_json(&store.dir().join(FILE), &s)?;
    Ok(s)
}

pub fn set_alias(store: &Store, alias: &str, chat: &str) -> Result<BotSettings> {
    let alias = normalize_alias(alias)?;
    let chat = chat.trim();
    check_chat(chat)?;
    update(store, |s| {
        s.aliases.insert(alias, chat.to_string());
        Ok(())
    })
}

pub fn remove_alias(store: &Store, alias: &str) -> Result<BotSettings> {
    let alias = normalize_alias(alias)?;
    update(store, |s| {
        s.aliases.remove(&alias);
        Ok(())
    })
}

pub fn set_plow_home(store: &Store, home: Option<&str>) -> Result<BotSettings> {
    let home = home.map(str::trim).filter(|h| !h.is_empty());
    if let Some(h) = home {
        if !h.starts_with('/') {
            return Err(BridgeError::Invalid(
                "Plow home must be an absolute path".into(),
            ));
        }
    }
    update(store, |s| {
        s.plow_home = home.map(str::to_string);
        Ok(())
    })
}

/// `@Grok` / `grok` → `grok`. Letters, digits, `-` and `_` only.
pub fn normalize_alias(alias: &str) -> Result<String> {
    let a = alias.trim().trim_start_matches('@').to_ascii_lowercase();
    if !a.is_empty()
        && a.len() <= 32
        && a.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        Ok(a)
    } else {
        Err(BridgeError::Invalid(format!(
            "an alias is letters, digits, - or _: {alias:?}"
        )))
    }
}

fn check_chat(chat: &str) -> Result<()> {
    let ok = chat.len() > 4
        && chat.len() <= 80
        && chat.starts_with("cht_")
        && chat
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if ok {
        Ok(())
    } else {
        Err(BridgeError::Invalid(format!(
            "a Plow chat uid looks like cht_…: {chat:?}"
        )))
    }
}

/// This Mac's `plow` and the chat configured for `alias`.
pub fn for_alias(b: &KitchenBridge, alias: &str) -> Result<(Plow, String)> {
    let settings = load(b.store())?;
    let alias = normalize_alias(alias)?;
    let chat = settings.aliases.get(&alias).cloned().ok_or_else(|| {
        BridgeError::Invalid(format!(
            "@{alias} isn't set up: add its Plow chat in Settings"
        ))
    })?;
    let program = b.tool(crate::store::LOCAL, "plow")?;
    Ok((
        Plow {
            program,
            home: settings.plow_home,
        },
        chat,
    ))
}

/// One message from the bot's chat, as the thread shows it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BotMessage {
    pub uid: String,
    pub body: String,
    /// Plow's `sender`, passed through (the UI picks a display name from it).
    pub sender: Value,
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BotSent {
    pub chat: String,
    /// Newest message in the chat before ours: replies are what comes after it.
    pub baseline: Option<String>,
    /// Our message's uid, when Plow confirmed it.
    pub sent_uid: Option<String>,
    /// Plow lost the answer to the send (exit 5): it may or may not have gone.
    pub outcome_unknown: bool,
}

impl BotSent {
    /// Where replies start: after our own message, else after the baseline.
    pub fn boundaries(&self) -> Vec<String> {
        self.sent_uid
            .iter()
            .chain(self.baseline.iter())
            .cloned()
            .collect()
    }
}

/// `plow` as this Mac's agent line.
pub struct Plow {
    pub program: String,
    pub home: Option<String>,
}

impl Plow {
    fn call(&self, args: &[&str], stdin: Option<&str>) -> Result<(Option<i32>, Value)> {
        let mut full: Vec<String> = Vec::new();
        // The child env is scrubbed of PLOW_*; `env` hands plow its home back.
        let program = match &self.home {
            Some(h) => {
                full.push(format!("PLOW_HOME={h}"));
                full.push(self.program.clone());
                "/usr/bin/env"
            }
            None => self.program.as_str(),
        };
        full.extend(args.iter().map(|s| s.to_string()));
        let out = exec::run(Spec {
            program,
            args: &full,
            cwd: Path::new("/"),
            path: &exec::path_for(&[&self.program]),
            stdin,
            timeout: PLOW_TIMEOUT,
        })
        .map_err(|e| match e {
            exec::ExecError::Timeout { .. } => BridgeError::Timeout(format!("plow: {e}")),
            exec::ExecError::Spawn(_) => BridgeError::MissingTool(format!("plow: {e}")),
        })?;
        if out.success() {
            let v = serde_json::from_str(out.stdout.trim())
                .map_err(|e| BridgeError::Parse(format!("plow {}: {e}", args.join(" "))))?;
            return Ok((out.code, v));
        }
        if out.code == Some(OUTCOME_UNKNOWN) {
            return Ok((out.code, Value::Null));
        }
        Err(plow_error(&out.stderr, &out.stdout))
    }

    /// Uid of the newest message in `chat`, if any.
    pub fn newest(&self, chat: &str) -> Result<Option<String>> {
        check_chat(chat)?;
        let (_, v) = self.call(&["chat", "read", chat, "--limit", "1"], None)?;
        Ok(messages(&v).first().map(|m| m.uid.clone()))
    }

    /// Send `text` to `chat`, once (plow's own rule: never blindly resend).
    pub fn send(&self, chat: &str, text: &str) -> Result<BotSent> {
        check_chat(chat)?;
        if text.trim().is_empty() {
            return Err(BridgeError::Invalid("empty message".into()));
        }
        let baseline = self.newest(chat)?;
        let (code, v) = self.call(&["chat", "send", chat, "-"], Some(text))?;
        let sent_uid = v
            .pointer("/message/uid")
            .and_then(Value::as_str)
            .map(str::to_string);
        Ok(BotSent {
            chat: chat.to_string(),
            baseline,
            sent_uid,
            outcome_unknown: code == Some(OUTCOME_UNKNOWN),
        })
    }

    /// Messages in `chat` newer than the first of `after` found on the page
    /// (see `BotSent::boundaries`) that didn't come from this Mac's agent line,
    /// oldest first.
    pub fn replies(&self, chat: &str, after: &[String]) -> Result<Vec<BotMessage>> {
        check_chat(chat)?;
        let (_, v) = self.call(&["chat", "read", chat, "--limit", READ_LIMIT], None)?;
        let after: Vec<&str> = after.iter().map(String::as_str).collect();
        Ok(replies_after(&v, &after))
    }
}

/// Raw messages of a `plow chat read` page, newest first as plow gives them.
struct Raw {
    uid: String,
    direction: String,
    msg: BotMessage,
}

fn messages(page: &Value) -> Vec<Raw> {
    page.get("messages")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|m| {
                    let uid = m.get("uid")?.as_str()?.to_string();
                    Some(Raw {
                        uid: uid.clone(),
                        direction: m
                            .get("direction")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        msg: BotMessage {
                            uid,
                            body: m
                                .get("body")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string(),
                            sender: m.get("sender").cloned().unwrap_or(Value::Null),
                            created_at: m
                                .get("created_at")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                        },
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// With no boundary (the chat was empty) every inbound message counts. A
/// boundary that has scrolled off the page yields nothing, so old messages
/// never come back as new replies.
fn replies_after(page: &Value, after: &[&str]) -> Vec<BotMessage> {
    let all = messages(page);
    if !after.is_empty() && !all.iter().any(|m| after.contains(&m.uid.as_str())) {
        return Vec::new();
    }
    let mut out: Vec<BotMessage> = all
        .into_iter()
        .take_while(|m| !after.contains(&m.uid.as_str()))
        .filter(|m| m.direction != "outbound")
        .map(|m| m.msg)
        .collect();
    out.reverse();
    out
}

/// plow prints `{"error":{"code","message",…}}` on failure.
fn plow_error(stderr: &str, stdout: &str) -> BridgeError {
    let parsed = [stderr, stdout]
        .iter()
        .find_map(|s| serde_json::from_str::<Value>(s.trim()).ok())
        .and_then(|v| v.get("error").cloned());
    let code = parsed
        .as_ref()
        .and_then(|e| e.get("code"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let msg = parsed
        .as_ref()
        .and_then(|e| e.get("message"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            let s = if stderr.trim().is_empty() {
                stdout
            } else {
                stderr
            };
            s.trim().lines().next().unwrap_or("failed").to_string()
        });
    match code {
        "no_credential" | "not_configured" | "needs_setup" | "not_an_agent" => {
            BridgeError::Invalid(format!("Plow isn't set up on this Mac: {msg}"))
        }
        "no_such_chat" => BridgeError::Invalid(format!("Plow has no such chat: {msg}")),
        "" => BridgeError::Failed(format!("plow: {msg}")),
        c => BridgeError::Failed(format!("plow {c}: {msg}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    const CHAT: &str = "cht_test123";

    fn page() -> Value {
        json!({
            "chat_uid": CHAT,
            "messages": [
                {"uid": "msg_5", "direction": "inbound", "body": "and another thing", "sender": {"display_name": "Grok"}},
                {"uid": "msg_4", "direction": "inbound", "body": "Hi! I'm Grok.", "sender": {"display_name": "Grok"}, "created_at": "2026-12-11T07:00:02Z"},
                {"uid": "msg_3", "direction": "outbound", "body": "hello grok", "sender": null},
                {"uid": "msg_2", "direction": "inbound", "body": "old reply", "sender": "Grok"},
                {"uid": "msg_1", "direction": "outbound", "body": "old question"}
            ],
            "next_before": null
        })
    }

    #[test]
    fn replies_are_inbound_messages_after_the_baseline_oldest_first() {
        let r = replies_after(&page(), &["msg_2"]);
        let bodies: Vec<_> = r.iter().map(|m| m.body.as_str()).collect();
        assert_eq!(bodies, vec!["Hi! I'm Grok.", "and another thing"]);
        assert_eq!(r[0].created_at.as_deref(), Some("2026-12-11T07:00:02Z"));
    }

    #[test]
    fn replies_count_from_our_own_message_when_plow_confirmed_it() {
        // Someone posted between our baseline read (msg_2) and our send (msg_3).
        let p = json!({"messages": [
            {"uid": "msg_4", "direction": "inbound", "body": "the reply"},
            {"uid": "msg_3", "direction": "outbound", "body": "ours"},
            {"uid": "msg_x", "direction": "inbound", "body": "interloper"},
            {"uid": "msg_2", "direction": "inbound", "body": "baseline"}
        ]});
        let bodies = |after: &[&str]| {
            replies_after(&p, after)
                .into_iter()
                .map(|m| m.body)
                .collect::<Vec<_>>()
        };
        assert_eq!(bodies(&["msg_3", "msg_2"]), vec!["the reply"]);
        // Without a confirmed send uid, the baseline is all we have.
        assert_eq!(bodies(&["msg_2"]), vec!["interloper", "the reply"]);
    }

    #[test]
    fn a_boundary_missing_from_the_page_returns_nothing_not_old_messages() {
        assert!(replies_after(&page(), &["msg_gone"]).is_empty());
    }

    #[test]
    fn an_empty_chat_has_no_baseline_and_every_inbound_message_counts() {
        assert_eq!(replies_after(&page(), &[]).len(), 3);
        assert!(replies_after(&json!({"messages": []}), &[]).is_empty());
        assert!(replies_after(&json!({}), &["x"]).is_empty());
    }

    #[test]
    fn plow_errors_map_to_clear_states() {
        let e = plow_error(
            r#"{"error":{"code":"no_credential","exit":2,"message":"this machine has no Plow agent credential"}}"#,
            "",
        );
        assert_eq!(
            e,
            BridgeError::Invalid(
                "Plow isn't set up on this Mac: this machine has no Plow agent credential".into()
            )
        );
        let e = plow_error(
            r#"{"error":{"code":"plow_denied","exit":4,"message":"no"}}"#,
            "",
        );
        assert_eq!(e, BridgeError::Failed("plow plow_denied: no".into()));
        assert_eq!(
            plow_error("boom\nmore", ""),
            BridgeError::Failed("plow: boom".into())
        );
    }

    #[test]
    fn aliases_and_chats_are_validated() {
        assert_eq!(normalize_alias("@Grok").unwrap(), "grok");
        assert_eq!(normalize_alias(" grok-4 ").unwrap(), "grok-4");
        assert!(normalize_alias("gr ok").is_err());
        assert!(normalize_alias("@").is_err());
        assert!(check_chat("cht_abc").is_ok());
        assert!(check_chat("abc").is_err());
        assert!(check_chat("cht_a;b").is_err());
        assert!(check_chat("cht_").is_err());
    }

    #[test]
    fn settings_round_trip_through_bots_json() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        assert_eq!(load(&store).unwrap(), BotSettings::default());
        set_alias(&store, "@Grok", "cht_abc").unwrap();
        set_plow_home(&store, Some("/Users/me/.plow")).unwrap();
        assert!(set_plow_home(&store, Some("relative")).is_err());
        let s = load(&store).unwrap();
        assert_eq!(s.aliases.get("grok").map(String::as_str), Some("cht_abc"));
        assert_eq!(s.plow_home.as_deref(), Some("/Users/me/.plow"));
        remove_alias(&store, "grok").unwrap();
        set_plow_home(&store, Some("  ")).unwrap();
        assert_eq!(load(&store).unwrap(), BotSettings::default());
    }

    /// A fake `plow`: records each argv line and stdin, answers with canned JSON.
    fn stub(dir: &Path, send_exit: i32) -> String {
        let p = dir.join("plow");
        let log = dir.join("argv.log");
        let stdin_log = dir.join("stdin.log");
        let script = format!(
            r#"#!/bin/sh
printf '%s|' "PLOW_HOME=${{PLOW_HOME:-}}" "$@" >> '{log}'
printf '\n' >> '{log}'
case "$2" in
  send)
    cat > '{stdin_log}'
    if [ {send_exit} -ne 0 ]; then echo '{{"error":{{"code":"outcome_unknown","exit":5,"message":"lost"}}}}' >&2; exit {send_exit}; fi
    echo '{{"message":{{"uid":"msg_3","direction":"outbound","body":"hello grok"}}}}' ;;
  read)
    if [ "$5" = 1 ]; then
      echo '{{"chat_uid":"{CHAT}","messages":[{{"uid":"msg_2","direction":"inbound","body":"old reply"}}],"next_before":"msg_2"}}'
    else
      echo '{{"chat_uid":"{CHAT}","messages":[{{"uid":"msg_4","direction":"inbound","body":"Hi! I am Grok.","sender":{{"display_name":"Grok"}}}},{{"uid":"msg_3","direction":"outbound","body":"hello grok"}},{{"uid":"msg_2","direction":"inbound","body":"old reply"}}],"next_before":null}}'
    fi ;;
  *) echo '{{"error":{{"code":"usage","exit":2,"message":"bad"}}}}' >&2; exit 2 ;;
esac
"#,
            log = log.display(),
            stdin_log = stdin_log.display(),
        );
        fs::write(&p, script).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        p.to_string_lossy().into_owned()
    }

    #[test]
    fn send_then_read_the_reply_through_a_stub_plow() {
        let dir = tempfile::tempdir().unwrap();
        let plow = Plow {
            program: stub(dir.path(), 0),
            home: Some("/tmp/plow-home".into()),
        };
        let sent = plow.send(CHAT, "hello grok; it's \"$HOME\" `x`\n").unwrap();
        assert_eq!(sent.baseline.as_deref(), Some("msg_2"));
        assert_eq!(sent.sent_uid.as_deref(), Some("msg_3"));
        assert!(!sent.outcome_unknown);
        let replies = plow.replies(CHAT, &sent.boundaries()).unwrap();
        assert_eq!(replies.len(), 1);
        assert_eq!(replies[0].body, "Hi! I am Grok.");
        assert_eq!(replies[0].sender, json!({"display_name": "Grok"}));

        let log = fs::read_to_string(dir.path().join("argv.log")).unwrap();
        let lines: Vec<_> = log.lines().collect();
        assert_eq!(
            lines,
            vec![
                format!("PLOW_HOME=/tmp/plow-home|chat|read|{CHAT}|--limit|1|"),
                format!("PLOW_HOME=/tmp/plow-home|chat|send|{CHAT}|-|"),
                format!("PLOW_HOME=/tmp/plow-home|chat|read|{CHAT}|--limit|50|"),
            ]
        );
        // The text goes on stdin, byte for byte, never on the command line.
        assert_eq!(
            fs::read_to_string(dir.path().join("stdin.log")).unwrap(),
            "hello grok; it's \"$HOME\" `x`\n"
        );
    }

    #[test]
    fn inherited_plow_env_never_reaches_plow_without_a_configured_home() {
        let dir = tempfile::tempdir().unwrap();
        let plow = Plow {
            program: stub(dir.path(), 0),
            home: None,
        };
        plow.newest(CHAT).unwrap();
        let log = fs::read_to_string(dir.path().join("argv.log")).unwrap();
        assert!(log.starts_with("PLOW_HOME=|chat|read|"), "{log}");
    }

    #[test]
    fn a_lost_send_is_reported_as_outcome_unknown_not_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let plow = Plow {
            program: stub(dir.path(), 5),
            home: None,
        };
        let sent = plow.send(CHAT, "hello").unwrap();
        assert!(sent.outcome_unknown);
        assert_eq!(sent.sent_uid, None);
        assert_eq!(sent.baseline.as_deref(), Some("msg_2"));
    }

    #[test]
    fn a_failed_read_stops_the_send_before_anything_is_posted() {
        let dir = tempfile::tempdir().unwrap();
        let plow = Plow {
            program: stub(dir.path(), 0),
            home: None,
        };
        // The stub refuses an unknown chat read the same way plow does.
        fs::write(
            dir.path().join("plow"),
            format!("#!/bin/sh\nprintf '%s|' \"$@\" >> '{}'\necho '{{\"error\":{{\"code\":\"no_credential\",\"message\":\"none\"}}}}' >&2\nexit 2\n", dir.path().join("argv.log").display()),
        )
        .unwrap();
        assert!(matches!(
            plow.send(CHAT, "hello"),
            Err(BridgeError::Invalid(_))
        ));
        let log = fs::read_to_string(dir.path().join("argv.log")).unwrap();
        assert!(!log.contains("send"), "{log}");
    }

    #[test]
    fn bad_input_never_runs_plow() {
        let dir = tempfile::tempdir().unwrap();
        let plow = Plow {
            program: stub(dir.path(), 0),
            home: None,
        };
        assert!(plow.send("--help", "x").is_err());
        assert!(plow.send(CHAT, "  ").is_err());
        assert!(!dir.path().join("argv.log").exists());
    }
}
