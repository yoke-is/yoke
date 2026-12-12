//! Grok as an agent in Yoke, through xAI's OpenAI-compatible Chat Completions API.
//!
//! The API key lives in the login Keychain (written from Yoke's own process), or in a
//! 1Password item named [`VAULT_ITEM`] in a vault named "Yoke", read with `op`. The key
//! is never logged, never returned to the window, and scrubbed from any error text.

use crate::bridge::{BridgeError, Result};
use crate::exec::{self, Spec};
use security_framework::passwords;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

pub const API_BASE: &str = "https://api.x.ai/v1";
/// xAI's flagship text model (docs.grok.com/docs/models).
pub const MODEL: &str = "grok-4.7";
/// Where a user makes a key.
pub const CONSOLE_URL: &str = "https://console.x.ai/team/default/api-keys";
/// The 1Password item Yoke reads when the Keychain has no key.
pub const VAULT_ITEM: &str = "xAI API key (Yoke)";
const VAULT: &str = "Yoke";
/// What a `bots.json` alias points at when it is a Grok agent, not a Plow chat.
pub const TARGET: &str = "xai";

const ACCOUNT: &str = "api-key";
/// `errSecItemNotFound`.
const NOT_FOUND: i32 = -25300;
const TIMEOUT: Duration = Duration::from_secs(120);
const OP_TIMEOUT: Duration = Duration::from_secs(60);
/// The most a request's messages may hold, in bytes.
const MAX_REQUEST: usize = 96 * 1024;

/// A dev build keeps its own Keychain item, like its sign-in.
fn service(dev: bool) -> &'static str {
    if dev {
        "is.yoke.app.dev.xai"
    } else {
        "is.yoke.app.xai"
    }
}

/// The last 1Password lookup this run, found or not: `op` may ask for Touch ID, so a send
/// reuses it. `None`: not looked up yet.
static VAULT_KEY: Mutex<Option<Option<String>>> = Mutex::new(None);

fn forget_vault_key() {
    *VAULT_KEY.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum KeyStatus {
    /// `source`: "keychain" or "1password".
    Ready { source: &'static str },
    Missing {
        console: &'static str,
        vault_item: &'static str,
    },
}

fn missing() -> KeyStatus {
    KeyStatus::Missing {
        console: CONSOLE_URL,
        vault_item: VAULT_ITEM,
    }
}

fn keychain_get(dev: bool) -> Result<Option<String>> {
    match passwords::get_generic_password(service(dev), ACCOUNT) {
        Ok(bytes) => String::from_utf8(bytes)
            .map(|k| Some(k.trim().to_string()).filter(|k| !k.is_empty()))
            .map_err(|_| BridgeError::Failed("the Keychain's xAI key isn't text".into())),
        Err(e) if e.code() == NOT_FOUND => Ok(None),
        Err(e) => Err(BridgeError::Failed(format!(
            "Keychain read failed ({})",
            e.code()
        ))),
    }
}

/// `op` where Homebrew or 1Password's installer puts it.
fn op_path() -> Option<&'static str> {
    ["/opt/homebrew/bin/op", "/usr/local/bin/op"]
        .into_iter()
        .find(|p| Path::new(p).is_file())
}

/// The vault item's secret, trying the API Credential field, then a Password item's. By
/// title through `op item get`: a secret reference (`op://…`) can't name an item whose title
/// has parentheses.
fn vault_get(op: &str) -> Option<String> {
    for field in ["credential", "password"] {
        let args = [
            "item".to_string(),
            "get".to_string(),
            VAULT_ITEM.to_string(),
            "--vault".to_string(),
            VAULT.to_string(),
            "--fields".to_string(),
            format!("label={field}"),
            "--reveal".to_string(),
        ];
        let out = exec::run(Spec {
            program: op,
            args: &args,
            cwd: Path::new("/"),
            path: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
            stdin: None,
            timeout: OP_TIMEOUT,
        })
        .ok()?;
        let key = out.stdout.trim();
        if out.success() && !key.is_empty() {
            return Some(key.to_string());
        }
    }
    None
}

/// The key and where it came from: the Keychain, then 1Password, else none. `fresh` looks in
/// 1Password again rather than reusing this run's last answer.
pub fn key(dev: bool, fresh: bool) -> Result<Option<(String, &'static str)>> {
    if let Some(k) = keychain_get(dev)? {
        return Ok(Some((k, "keychain")));
    }
    let cached = if fresh {
        None
    } else {
        VAULT_KEY.lock().unwrap_or_else(|e| e.into_inner()).clone()
    };
    // `op` runs outside the lock: a prompt waiting on the user holds up nothing else.
    let found = match cached {
        Some(found) => found,
        None => {
            let found = op_path().and_then(vault_get);
            *VAULT_KEY.lock().unwrap_or_else(|e| e.into_inner()) = Some(found.clone());
            found
        }
    };
    Ok(found.map(|k| (k, "1password")))
}

/// Asked when the user chooses Grok: looks in 1Password afresh, for an item just made.
pub fn status(dev: bool) -> Result<KeyStatus> {
    Ok(match key(dev, true)? {
        Some((_, source)) => KeyStatus::Ready { source },
        None => missing(),
    })
}

/// What a pasted key must look like: no spaces, nothing that isn't printable ASCII.
pub fn check_key(key: &str) -> Result<&str> {
    let k = key.trim();
    if k.len() < 8 || k.len() > 512 || !k.chars().all(|c| c.is_ascii_graphic()) {
        return Err(BridgeError::Invalid(
            "that doesn't look like an xAI API key: paste the whole key, with no spaces".into(),
        ));
    }
    Ok(k)
}

pub fn save_key(dev: bool, key: &str) -> Result<KeyStatus> {
    let k = check_key(key)?;
    passwords::set_generic_password(service(dev), ACCOUNT, k.as_bytes())
        .map_err(|e| BridgeError::Failed(format!("Keychain write failed ({})", e.code())))?;
    Ok(KeyStatus::Ready { source: "keychain" })
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Message {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Answer {
    pub text: String,
    pub model: String,
}

fn check_messages(messages: &[Message]) -> Result<()> {
    if messages.is_empty() {
        return Err(BridgeError::Invalid("nothing to send to Grok".into()));
    }
    if let Some(m) = messages
        .iter()
        .find(|m| !["system", "user", "assistant"].contains(&m.role.as_str()))
    {
        return Err(BridgeError::Invalid(format!("unknown role {:?}", m.role)));
    }
    let size: usize = messages.iter().map(|m| m.content.len()).sum();
    if size > MAX_REQUEST {
        return Err(BridgeError::Invalid(format!(
            "the message and its context are too long for Grok ({size} bytes)"
        )));
    }
    Ok(())
}

/// `text` with the key, and anything shaped like an xAI key, masked.
fn scrub(text: &str, key: &str) -> String {
    let t = if key.is_empty() {
        text.to_string()
    } else {
        text.replace(key, "«key»")
    };
    let mut out = String::with_capacity(t.len());
    let mut rest = t.as_str();
    while let Some(i) = rest.find("xai-") {
        out.push_str(&rest[..i]);
        let tail = &rest[i + 4..];
        let n = tail
            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '*'))
            .unwrap_or(tail.len());
        out.push_str(if n >= 6 {
            "«key»"
        } else {
            &rest[i..i + 4 + n]
        });
        rest = &tail[n..];
    }
    out.push_str(rest);
    out
}

/// xAI's error message from a failed response body, if it has one.
fn api_message(body: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(body).ok()?;
    let m = v
        .pointer("/error/message")
        .or_else(|| v.get("error"))
        .or_else(|| v.get("message"))?;
    m.as_str().map(|s| s.chars().take(300).collect())
}

fn why(code: u16, body: &str, key: &str) -> BridgeError {
    let said = api_message(body).map(|m| scrub(&m, key));
    let names_key = said
        .as_deref()
        .is_some_and(|m| m.to_ascii_lowercase().contains("api key"));
    // A 403 is also a team out of credits or without the model: a bad key only when it says so.
    let bad_key = code == 401 || ((code == 400 || code == 403) && names_key);
    if bad_key {
        return BridgeError::Invalid(format!(
            "xAI didn't accept the API key ({code}). Make a new one at console.x.ai, then save it with Add agent → Grok"
        ));
    }
    if code == 429 {
        return BridgeError::Failed(
            "xAI says too many requests, or the team is out of credits (429). Try again in a minute, or check credits at console.x.ai".into(),
        );
    }
    BridgeError::Failed(match said {
        Some(m) => format!("xAI answered {code}: {m}"),
        None => format!("xAI answered {code}"),
    })
}

/// One Chat Completions request to `base`, as `model`.
pub fn ask_at(base: &str, key: &str, model: &str, messages: &[Message]) -> Result<Answer> {
    check_messages(messages)?;
    let agent = ureq::AgentBuilder::new()
        .timeout(TIMEOUT)
        .redirects(0)
        .build();
    let body = serde_json::json!({ "model": model, "messages": messages });
    let res = agent
        .post(&format!("{base}/chat/completions"))
        .set("Authorization", &format!("Bearer {key}"))
        .set("Content-Type", "application/json")
        .send_json(body);
    let v: serde_json::Value = match res {
        Ok(r) => r
            .into_json()
            .map_err(|e| BridgeError::Failed(format!("xAI's answer isn't JSON: {}", e.kind())))?,
        Err(ureq::Error::Status(code, r)) => {
            return Err(why(code, &r.into_string().unwrap_or_default(), key))
        }
        Err(ureq::Error::Transport(t)) => {
            return Err(BridgeError::Failed(format!(
                "couldn't reach xAI ({})",
                t.kind()
            )))
        }
    };
    let text = v
        .pointer("/choices/0/message/content")
        .and_then(|c| c.as_str())
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .ok_or_else(|| BridgeError::Failed("xAI answered with no text".into()))?;
    Ok(Answer {
        text: text.to_string(),
        model: v["model"].as_str().unwrap_or(model).to_string(),
    })
}

/// Ask Grok, with the key from the Keychain or 1Password.
pub fn ask(dev: bool, messages: &[Message]) -> Result<Answer> {
    check_messages(messages)?;
    let (key, source) = key(dev, false)?.ok_or_else(|| {
        BridgeError::Invalid(format!(
            "Grok has no xAI API key on this Mac. Make one at console.x.ai and save it with Add agent → Grok, or keep it in 1Password as \"{VAULT_ITEM}\""
        ))
    })?;
    let r = ask_at(API_BASE, &key, MODEL, messages);
    // A refused 1Password key may since have been replaced there: look again next time.
    if source == "1password" && matches!(r, Err(BridgeError::Invalid(_))) {
        forget_vault_key();
    }
    r
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;

    /// A one-request stub of xAI: answers `status` with `body`, and hands back the
    /// request's headers and body.
    fn stub(status: u16, body: &'static str) -> (String, mpsc::Receiver<(Vec<String>, String)>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut r = BufReader::new(s.try_clone().unwrap());
            let mut headers = vec![];
            let mut len = 0;
            loop {
                let mut line = String::new();
                r.read_line(&mut line).unwrap();
                let line = line.trim_end().to_string();
                if line.is_empty() {
                    break;
                }
                if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    len = v.trim().parse().unwrap();
                }
                headers.push(line);
            }
            let mut buf = vec![0; len];
            r.read_exact(&mut buf).unwrap();
            tx.send((headers, String::from_utf8(buf).unwrap())).unwrap();
            write!(
                s,
                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        });
        (base, rx)
    }

    fn msgs() -> Vec<Message> {
        vec![
            Message {
                role: "system".into(),
                content: "You are Grok.".into(),
            },
            Message {
                role: "user".into(),
                content: "hello".into(),
            },
        ]
    }

    const KEY: &str = "xai-TESTKEY0123456789abcdef";

    #[test]
    fn sends_the_thread_with_the_key_and_returns_the_reply() {
        let (base, rx) = stub(
            200,
            r#"{"model":"grok-4.7","choices":[{"message":{"role":"assistant","content":" Hi, Grok here. "}}]}"#,
        );
        let a = ask_at(&base, KEY, MODEL, &msgs()).unwrap();
        assert_eq!(
            a,
            Answer {
                text: "Hi, Grok here.".into(),
                model: "grok-4.7".into()
            }
        );
        let (headers, body) = rx.recv().unwrap();
        assert!(
            headers[0].starts_with("POST /v1/chat/completions "),
            "{headers:?}"
        );
        assert!(headers
            .iter()
            .any(|h| h == &format!("Authorization: Bearer {KEY}")));
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["model"], MODEL);
        assert_eq!(
            v["messages"][1],
            serde_json::json!({"role": "user", "content": "hello"})
        );
    }

    #[test]
    fn a_refused_key_says_where_to_make_one_and_never_echoes_it() {
        let (base, _rx) = stub(
            400,
            r#"{"error":{"message":"Incorrect API key provided: xai-TESTKEY0123456789abcdef. You can obtain an API key from https://console.x.ai."}}"#,
        );
        let e = ask_at(&base, KEY, MODEL, &msgs()).unwrap_err().to_string();
        assert!(e.contains("console.x.ai"), "{e}");
        assert!(!e.contains("TESTKEY"), "{e}");
        // What api.x.ai answered a made-up key with on 2026-12-12.
        let (base, _rx) = stub(
            400,
            r#"{"code":"invalid-argument","error":"Incorrect API key provided. You can obtain an API key from https://console.x.ai."}"#,
        );
        let e = ask_at(&base, KEY, MODEL, &msgs()).unwrap_err().to_string();
        assert!(e.contains("didn't accept the API key (400)"), "{e}");
        let (base, _rx) = stub(401, "{}");
        let e = ask_at(&base, KEY, MODEL, &msgs()).unwrap_err().to_string();
        assert!(e.contains("didn't accept the API key (401)"), "{e}");
    }

    #[test]
    fn other_failures_say_what_xai_said_without_the_key() {
        let (base, _rx) = stub(403, r#"{"error":"The team has no credits"}"#);
        let e = ask_at(&base, KEY, MODEL, &msgs()).unwrap_err().to_string();
        assert!(
            e.contains("xAI answered 403: The team has no credits"),
            "{e}"
        );
        let (base, _rx) = stub(429, r#"{"error":"slow down"}"#);
        let e = ask_at(&base, KEY, MODEL, &msgs()).unwrap_err().to_string();
        assert!(e.contains("429"), "{e}");
        let (base, _rx) = stub(
            500,
            r#"{"error":{"message":"boom for xai-TESTKEY0123456789abcdef"}}"#,
        );
        let e = ask_at(&base, KEY, MODEL, &msgs()).unwrap_err().to_string();
        assert!(e.contains("xAI answered 500: boom for «key»"), "{e}");
    }

    #[test]
    fn refuses_bad_requests_before_sending() {
        assert!(ask_at("http://127.0.0.1:9", KEY, MODEL, &[]).is_err());
        let bad = vec![Message {
            role: "tool".into(),
            content: "x".into(),
        }];
        assert!(matches!(
            ask_at("http://127.0.0.1:9", KEY, MODEL, &bad),
            Err(BridgeError::Invalid(_))
        ));
        let big = vec![Message {
            role: "user".into(),
            content: "x".repeat(MAX_REQUEST + 1),
        }];
        assert!(matches!(
            ask_at("http://127.0.0.1:9", KEY, MODEL, &big),
            Err(BridgeError::Invalid(_))
        ));
    }

    #[test]
    fn scrubs_keys_but_not_words() {
        assert_eq!(
            scrub("key xai-abcdef123 and xai-ab", ""),
            "key «key» and xai-ab"
        );
        assert_eq!(scrub("secret sk123456", "sk123456"), "secret «key»");
    }

    #[test]
    fn a_pasted_key_must_be_one_printable_word() {
        assert_eq!(check_key("  xai-abc12345\n").unwrap(), "xai-abc12345");
        for bad in ["", "short", "xai-abc 12345", "xai-abc\u{7}12345"] {
            assert!(check_key(bad).is_err(), "{bad:?}");
        }
    }
}
