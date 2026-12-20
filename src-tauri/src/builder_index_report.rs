//! One Builder Index report: the request body built from each account's daily counts, and the
//! send to the Builder Index's usage endpoint with the person's key.
//!
//! The body carries only what the endpoint needs: the username, this Mac's pinned client id,
//! the protocol version, how many days it covers, and per day and model the input, output and
//! cached token counts and which CLI they came from. Never a team (a sent one overwrites the
//! person's own), a cost, session statistics or anything about the machine.

use crate::builder_index_usage::{Daily, Kind, Tokens};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::time::Duration;

/// The usage endpoint. The leaderboard's own site is not the API host.
pub const ENDPOINT: &str = "https://tokenmaxxing.odio.dev/api/usage";
/// The protocol version this client speaks, bare semver: the server freezes a profile reported
/// to with anything prefixed or below its minimum.
pub const CLIENT_VERSION: &str = "1.3.0";
const TIMEOUT: Duration = Duration::from_secs(20);

/// What the server files a row under besides the day and model.
fn source(kind: Kind) -> &'static str {
    match kind {
        Kind::Claude => "claude",
        Kind::Codex => "codex",
    }
}

/// This Mac's id for `username`: the first 32 hex characters of sha256(machine id + "|" +
/// username), as the reference client derives it, so a person moving off it keeps one identity.
pub fn derive_client_id(machine_id: &str, username: &str) -> String {
    let digest = Sha256::digest(format!("{machine_id}|{username}").as_bytes());
    digest.iter().take(16).map(|b| format!("{b:02x}")).collect()
}

/// The request body, with each account's counts summed per day, model and CLI. Returns the body
/// and how many rows it holds.
pub fn body(
    username: &str,
    client_id: &str,
    report_days: u32,
    accounts: &[(Kind, Daily)],
) -> (Value, usize) {
    let mut rows: BTreeMap<(String, String, &'static str), Tokens> = BTreeMap::new();
    for (kind, daily) in accounts {
        for ((day, model), t) in daily {
            let r = rows
                .entry((day.clone(), model.clone(), source(*kind)))
                .or_default();
            r.input += t.input;
            r.output += t.output;
            r.cache_read += t.cache_read;
            r.cache_write += t.cache_write;
        }
    }
    let count = rows.len();
    let mut days: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for ((day, model, src), t) in rows {
        days.entry(day).or_default().push(json!({
            "modelName": model,
            "inputTokens": t.input,
            "outputTokens": t.output,
            "cacheCreationTokens": t.cache_write,
            "cacheReadTokens": t.cache_read,
            "totalTokens": t.input + t.output + t.cache_write + t.cache_read,
            "source": src,
        }));
    }
    let data: Vec<Value> = days
        .into_iter()
        .map(|(date, breakdowns)| json!({"date": date, "modelBreakdowns": breakdowns}))
        .collect();
    (
        json!({
            "username": username,
            "client_id": client_id,
            "client_version": CLIENT_VERSION,
            "report_days": report_days,
            "data": data,
        }),
        count,
    )
}

/// How many rows the server stored, from its reply to a report of `sent` rows. A reply that
/// stored none of a non-empty report is a failure: the server answers 200 even to a profile it
/// froze.
pub fn stored(status: u16, reply: &str, sent: usize) -> Result<u64, String> {
    if !(200..300).contains(&status) {
        return Err(format!(
            "The Builder Index refused the report (HTTP {status})."
        ));
    }
    let v: Value = serde_json::from_str(reply)
        .map_err(|_| "The Builder Index's reply couldn't be read.".to_string())?;
    if v["ok"] != json!(true) {
        return Err("The Builder Index didn't accept the report.".into());
    }
    if v["profile_frozen"] == json!(true) {
        return Err(
            "The Builder Index froze this profile and stored nothing. Check your username on the Builder Index."
                .into(),
        );
    }
    let rows = v["rows"].as_u64().unwrap_or(0);
    if sent > 0 && rows == 0 {
        return Err("The Builder Index stored none of the report.".into());
    }
    Ok(rows)
}

/// Send one report to the Builder Index with the person's key.
pub fn send_report(key: &str, body: &Value, sent: usize) -> Result<u64, String> {
    send(ENDPOINT, key, body, sent)
}

/// Send one report to `url` with the person's key. Errors never carry the key or the body.
fn send(url: &str, key: &str, body: &Value, sent: usize) -> Result<u64, String> {
    let agent = ureq::AgentBuilder::new().timeout(TIMEOUT).build();
    let reply = agent
        .post(url)
        .set("Authorization", &format!("Bearer {key}"))
        .set("Content-Type", "application/json")
        .send_string(&body.to_string());
    match reply {
        Ok(r) => {
            let status = r.status();
            let text = r.into_string().unwrap_or_default();
            stored(status, &text, sent)
        }
        Err(ureq::Error::Status(code, r)) => {
            stored(code, &r.into_string().unwrap_or_default(), sent)
        }
        Err(_) => Err("The Builder Index couldn't be reached.".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};

    fn t(input: u64, output: u64, cache_read: u64, cache_write: u64) -> Tokens {
        Tokens {
            input,
            output,
            cache_read,
            cache_write,
        }
    }

    #[test]
    fn the_client_id_matches_the_reference_derivation() {
        // python3: hashlib.sha256(b'ABCD-1234|ada').hexdigest()[:32]
        assert_eq!(
            derive_client_id("ABCD-1234", "ada"),
            "dbf7185037bd121da6042738a0302365"
        );
    }

    #[test]
    fn the_body_sums_accounts_per_day_model_and_cli_and_carries_nothing_else() {
        let mut a = Daily::new();
        a.insert(
            ("2026-12-19".into(), "claude-opus".into()),
            t(10, 20, 30, 40),
        );
        let mut b = Daily::new();
        b.insert(("2026-12-19".into(), "claude-opus".into()), t(1, 2, 3, 4));
        b.insert(("2026-12-18".into(), "claude-opus".into()), t(5, 0, 0, 0));
        let mut c = Daily::new();
        c.insert(("2026-12-19".into(), "gpt-5".into()), t(7, 8, 9, 0));
        let (body, rows) = body(
            "ada",
            "dbf7185037bd121da6042738a0302365",
            7,
            &[(Kind::Claude, a), (Kind::Claude, b), (Kind::Codex, c)],
        );
        assert_eq!(rows, 3);
        assert_eq!(
            body,
            json!({
                "username": "ada",
                "client_id": "dbf7185037bd121da6042738a0302365",
                "client_version": "1.3.0",
                "report_days": 7,
                "data": [
                    {"date": "2026-12-18", "modelBreakdowns": [
                        {"modelName": "claude-opus", "inputTokens": 5, "outputTokens": 0,
                         "cacheCreationTokens": 0, "cacheReadTokens": 0, "totalTokens": 5,
                         "source": "claude"}
                    ]},
                    {"date": "2026-12-19", "modelBreakdowns": [
                        {"modelName": "claude-opus", "inputTokens": 11, "outputTokens": 22,
                         "cacheCreationTokens": 44, "cacheReadTokens": 33, "totalTokens": 110,
                         "source": "claude"},
                        {"modelName": "gpt-5", "inputTokens": 7, "outputTokens": 8,
                         "cacheCreationTokens": 0, "cacheReadTokens": 9, "totalTokens": 24,
                         "source": "codex"}
                    ]}
                ]
            })
        );
    }

    #[test]
    fn a_reply_that_stored_nothing_is_a_failure() {
        assert_eq!(stored(200, r#"{"ok":true,"rows":3}"#, 3), Ok(3));
        assert_eq!(stored(200, r#"{"ok":true,"rows":0}"#, 0), Ok(0));
        assert_eq!(
            stored(200, r#"{"ok":true,"rows":0}"#, 3),
            Err("The Builder Index stored none of the report.".into())
        );
        assert_eq!(
            stored(200, r#"{"ok":true,"rows":0,"profile_frozen":true}"#, 3),
            Err("The Builder Index froze this profile and stored nothing. Check your username on the Builder Index.".into())
        );
        assert_eq!(
            stored(401, r#"{"error":"bad key"}"#, 3),
            Err("The Builder Index refused the report (HTTP 401).".into())
        );
        assert_eq!(
            stored(200, "<html>", 3),
            Err("The Builder Index's reply couldn't be read.".into())
        );
    }

    /// A one-request endpoint on this Mac: answers `status` and `reply`, and hands back the
    /// request's head and body.
    fn fake(
        status: u16,
        reply: &'static str,
    ) -> (String, std::thread::JoinHandle<(String, String)>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/api/usage", listener.local_addr().unwrap());
        // one-shot: answers a single request
        let handle = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut r = BufReader::new(stream.try_clone().unwrap());
            let mut head = String::new();
            let mut len = 0;
            loop {
                let mut line = String::new();
                r.read_line(&mut line).unwrap();
                if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    len = v.trim().parse().unwrap();
                }
                if line == "\r\n" {
                    break;
                }
                head.push_str(&line);
            }
            let mut body = vec![0; len];
            r.read_exact(&mut body).unwrap();
            let mut s = stream;
            write!(
                s,
                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                reply.len()
            )
            .unwrap();
            (head, String::from_utf8(body).unwrap())
        });
        (url, handle)
    }

    #[test]
    fn a_report_goes_with_the_key_as_a_bearer_and_the_body_as_json() {
        let (url, server) = fake(200, r#"{"ok":true,"rows":1}"#);
        let mut a = Daily::new();
        a.insert(("2026-12-19".into(), "gpt-5".into()), t(1, 1, 0, 0));
        let (b, rows) = body("ada", "cid", 7, &[(Kind::Codex, a)]);
        assert_eq!(send(&url, "bi_fake_key", &b, rows), Ok(1));
        let (head, sent) = server.join().unwrap();
        assert!(head.starts_with("POST /api/usage HTTP/1.1\r\n"), "{head}");
        assert!(
            head.contains("Authorization: Bearer bi_fake_key\r\n"),
            "{head}"
        );
        assert!(
            head.to_ascii_lowercase()
                .contains("content-type: application/json\r\n"),
            "{head}"
        );
        let sent: Value = serde_json::from_str(&sent).unwrap();
        assert_eq!(sent, b);
        for absent in ["team", "cost", "session_stats", "machine_config"] {
            assert!(!sent.to_string().contains(absent), "{absent} in {sent}");
        }
    }

    #[test]
    fn a_refused_report_says_so_without_the_key() {
        let (url, server) = fake(401, r#"{"error":"invalid key bi_fake_key"}"#);
        let e = send(&url, "bi_fake_key", &json!({}), 1).unwrap_err();
        server.join().unwrap();
        assert_eq!(e, "The Builder Index refused the report (HTTP 401).");
        let e = send("http://127.0.0.1:9/api/usage", "bi_fake_key", &json!({}), 1).unwrap_err();
        assert_eq!(e, "The Builder Index couldn't be reached.");
    }
}
