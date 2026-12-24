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

/// Days each report covers, today included. The server replaces each (client id, day), so
/// sending the trailing week again heals a missed report without counting a day twice.
pub const REPORT_DAYS: u32 = 7;
/// Days the first report for this Mac's id covers, once the Builder Index stores it. A retry of
/// one that failed sends them again, which the server's replace per day keeps from counting twice.
pub const BACKFILL_DAYS: u32 = 180;
/// Each attempt's line, in Yoke's data folder; never the key, the username or the counts' body.
pub const LOG: &str = "builder-index.jsonl";
/// The first report waits this long after launch, then one goes about every two hours.
const FIRST_WAIT: u64 = 5 * 60;
const EVERY: u64 = 2 * 60 * 60;
const JITTER: u64 = 15 * 60;

/// One line of [`LOG`].
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Entry {
    /// Unix seconds.
    pub at: i64,
    /// Whether a send was tried. A tried send that failed may not have reached the Builder
    /// Index; `error` says how it ended.
    pub attempted: bool,
    /// Rows (day, model and CLI) in the report.
    pub rows: usize,
    /// Accounts whose folders had token use in the window.
    pub accounts: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stored: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// What one report cycle reads the world through, so tests can stand in for each.
pub struct World<'a> {
    pub keys: &'a dyn crate::builder_index::Keys,
    /// Every Claude Code and Codex folder Yoke knows on this Mac, listed only once the gates pass.
    pub homes: &'a dyn Fn() -> Vec<(Kind, std::path::PathBuf)>,
    pub stopped: &'a dyn Fn() -> bool,
    pub hardware_id: &'a dyn Fn() -> Result<String, String>,
    pub send: &'a dyn Fn(&str, &Value, usize) -> Result<u64, String>,
    /// Unix seconds now.
    pub now: i64,
}

/// Whether a report may go now: the switch, AI Enabled and Stop, then the account gate.
fn allowed(config: &crate::store::Config, w: &World) -> bool {
    crate::builder_index_usage::may_send(config, (w.stopped)())
        && crate::builder_index::ready(config, w.keys).is_ok()
}

/// One report cycle. Returns `None` when it may not report (nothing is read, sent or logged),
/// and otherwise the line it wrote to [`LOG`].
pub fn run_once(bridge: &crate::bridge::KitchenBridge, w: &World) -> Option<Entry> {
    let config = bridge.config();
    if !allowed(&config, w) {
        return None;
    }
    let username = config.builder_index_username.clone()?;
    let entry = |attempted, rows, accounts, stored, error: Option<String>| Entry {
        at: w.now,
        attempted,
        rows,
        accounts,
        stored,
        error,
    };
    let client_id = match &config.builder_index_client_id {
        Some(id) => id.clone(),
        None => match (w.hardware_id)() {
            Ok(hw) => match bridge
                .pin_builder_index_client_id(&username, &derive_client_id(&hw, &username))
            {
                Ok(Some(id)) => id,
                // The username changed while this cycle ran: the next one reports for it.
                Ok(None) => return None,
                Err(_) => {
                    return Some(log(
                        bridge,
                        entry(
                            false,
                            0,
                            0,
                            None,
                            Some("This Mac's Builder Index id couldn't be saved.".into()),
                        ),
                    ))
                }
            },
            Err(_) => {
                return Some(log(
                    bridge,
                    entry(
                        false,
                        0,
                        0,
                        None,
                        Some("This Mac's hardware id couldn't be read.".into()),
                    ),
                ))
            }
        },
    };
    // Consent given while Settings said 7 days never widens to the 180.
    let backfill = config.builder_index_consent_terms >= Some(crate::builder_index::CONSENT_TERMS)
        && config.builder_index_backfilled.as_deref() != Some(client_id.as_str());
    let days = if backfill { BACKFILL_DAYS } else { REPORT_DAYS };
    let today = w.now.div_euclid(86_400);
    let since = today - i64::from(days) + 1;
    let listed = (w.homes)();
    let accounts: Vec<(Kind, Daily)> = listed
        .iter()
        .map(|(kind, home)| (*kind, crate::builder_index_usage::usage(*kind, home, since)))
        .filter(|(_, d)| !d.is_empty())
        .collect();
    let (report, rows) = body(&username, &client_id, days, &accounts);
    if rows == 0 {
        return Some(log(bridge, entry(false, 0, 0, None, None)));
    }
    // Reading can take a while: the switch, Stop and the account are asked again just before
    // anything leaves.
    let now = bridge.config();
    if !allowed(&now, w) || now.builder_index_username.as_deref() != Some(username.as_str()) {
        return None;
    }
    let key = match w.keys.get() {
        Ok(Some(k)) => k,
        _ => {
            return Some(log(
                bridge,
                entry(
                    false,
                    rows,
                    accounts.len(),
                    None,
                    Some("The Builder Index API key couldn't be read from the Keychain.".into()),
                ),
            ))
        }
    };
    let result = (w.send)(&key, &report, rows);
    if backfill && result.is_ok() {
        // Unsaved, the next report covers the 180 days again: the server replaces each day.
        let _ = bridge.mark_builder_index_backfilled(&client_id);
    }
    Some(log(
        bridge,
        match result {
            Ok(stored) => entry(true, rows, accounts.len(), Some(stored), None),
            Err(e) => entry(true, rows, accounts.len(), None, Some(e)),
        },
    ))
}

/// Append `e` to [`LOG`]; a log that can't be written doesn't stop the report.
fn log(bridge: &crate::bridge::KitchenBridge, e: Entry) -> Entry {
    use std::io::Write;
    if let (Ok(line), Ok(mut f)) = (
        serde_json::to_string(&e),
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(bridge.store().dir().join(LOG)),
    ) {
        let _ = writeln!(f, "{line}");
    }
    e
}

/// Seconds until the next report: two hours, give or take fifteen minutes, from `seed`.
fn next_wait(seed: u64) -> u64 {
    EVERY - JITTER + seed % (2 * JITTER + 1)
}

/// Report about every two hours for as long as Yoke runs, the first five minutes after launch.
/// Each cycle checks every gate itself, and nothing runs while everything is stopped.
pub fn start(
    bridge: std::sync::Arc<crate::bridge::KitchenBridge>,
    stop: std::sync::Arc<crate::stop::Stop>,
    homes: fn(&crate::store::Store) -> Vec<(Kind, std::path::PathBuf)>,
) {
    crate::stop::spawn("builder-index", move || {
        let mut wait = FIRST_WAIT;
        loop {
            for _ in 0..wait {
                std::thread::sleep(Duration::from_secs(1));
            }
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default();
            wait = next_wait(u64::from(now.subsec_nanos()));
            let listed = || homes(bridge.store());
            let stopped = || stop.is_stopped();
            let w = World {
                keys: &crate::builder_index::Keychain,
                homes: &listed,
                stopped: &stopped,
                hardware_id: &crate::yoked::pairing::hardware_uuid,
                send: &send_report,
                now: now.as_secs() as i64,
            };
            if let Some(e) = run_once(&bridge, &w) {
                crate::applog::write(&match (&e.error, e.attempted) {
                    (None, true) => format!(
                        "Builder Index: reported {} rows, {} stored",
                        e.rows,
                        e.stored.unwrap_or(0)
                    ),
                    (None, false) => "Builder Index: no token use to report, nothing sent".into(),
                    (Some(err), _) => format!("Builder Index: report failed: {err}"),
                });
            }
        }
    });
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

    mod cycle {
        use super::super::*;
        use crate::bridge::tests::Rig;
        use crate::builder_index::tests::Fake;
        use crate::builder_index::Keys;
        use std::cell::RefCell;
        use std::path::{Path, PathBuf};

        /// 2026-12-19 12:00 UTC.
        const NOW: i64 = 1_797_681_600;

        fn write(path: &Path, lines: &[&str]) {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, lines.join("\n") + "\n").unwrap();
        }

        /// One Claude Code folder and one Codex folder, each with one turn on 2026-12-19.
        fn homes(root: &Path) -> Vec<(Kind, PathBuf)> {
            let claude = root.join("claude-a");
            write(
                &claude.join("projects/p/s.jsonl"),
                &[
                    r#"{"timestamp":"2026-12-19T09:00:00Z","type":"assistant","requestId":"r1","message":{"id":"m1","model":"claude-opus","usage":{"input_tokens":10,"output_tokens":20,"cache_read_input_tokens":30,"cache_creation_input_tokens":40}}}"#,
                ],
            );
            let codex = root.join("codex-b");
            write(
                &codex.join("sessions/2026/12/19/rollout-a.jsonl"),
                &[
                    r#"{"timestamp":"2026-12-19T09:00:00Z","type":"turn_context","payload":{"model":"gpt-5"}}"#,
                    r#"{"timestamp":"2026-12-19T09:00:01Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":7},"last_token_usage":{"input_tokens":7,"cached_input_tokens":2,"output_tokens":3}}}}"#,
                ],
            );
            vec![(Kind::Claude, claude), (Kind::Codex, codex)]
        }

        /// A rig whose Builder Index is on, consented, with username "ada" and a made-up key.
        fn ready_rig(keys: &Fake) -> Rig {
            let rig = Rig::new();
            rig.bridge.set_builder_index(true, keys).unwrap();
            rig.bridge
                .set_builder_index_account("ada", "bi_fake_key", keys)
                .unwrap();
            rig
        }

        /// What was sent, and how many times the account folders were listed.
        struct Sent(RefCell<Vec<(String, Value)>>, std::cell::Cell<u32>);

        fn run(
            rig: &Rig,
            keys: &Fake,
            homes: &[(Kind, PathBuf)],
            stopped: bool,
            sent: &Sent,
            reply: Result<u64, String>,
        ) -> Option<Entry> {
            let send = |key: &str, body: &Value, _rows: usize| {
                sent.0.borrow_mut().push((key.to_string(), body.clone()));
                reply.clone()
            };
            let listed = || {
                sent.1.set(sent.1.get() + 1);
                homes.to_vec()
            };
            let w = World {
                keys,
                homes: &listed,
                stopped: &|| stopped,
                hardware_id: &|| Ok("HW-1".into()),
                send: &send,
                now: NOW,
            };
            run_once(&rig.bridge, &w)
        }

        fn log_text(rig: &Rig) -> String {
            std::fs::read_to_string(rig.bridge.store().dir().join(LOG)).unwrap_or_default()
        }

        #[test]
        fn each_account_is_reported_with_the_key_and_a_pinned_client_id() {
            let keys = Fake::default();
            let rig = ready_rig(&keys);
            let d = tempfile::tempdir().unwrap();
            let sent = Sent(RefCell::new(vec![]), Default::default());
            let e = run(&rig, &keys, &homes(d.path()), false, &sent, Ok(2)).unwrap();
            assert_eq!(
                e,
                Entry {
                    at: NOW,
                    attempted: true,
                    rows: 2,
                    accounts: 2,
                    stored: Some(2),
                    error: None
                }
            );
            assert_eq!(sent.1.get(), 1, "listed once the gates passed");
            let sent = sent.0.into_inner();
            assert_eq!(sent.len(), 1);
            assert_eq!(sent[0].0, "bi_fake_key");
            assert_eq!(
                sent[0].1,
                json!({
                    "username": "ada",
                    // python3: hashlib.sha256(b'HW-1|ada').hexdigest()[:32]
                    "client_id": "485f6abf5f371a71c70f88683490909e",
                    "client_version": "1.3.0",
                    // The first report for this Mac's id is the backfill.
                    "report_days": 180,
                    "data": [{"date": "2026-12-19", "modelBreakdowns": [
                        {"modelName": "claude-opus", "inputTokens": 10, "outputTokens": 20,
                         "cacheCreationTokens": 40, "cacheReadTokens": 30, "totalTokens": 100,
                         "source": "claude"},
                        {"modelName": "gpt-5", "inputTokens": 5, "outputTokens": 3,
                         "cacheCreationTokens": 0, "cacheReadTokens": 2, "totalTokens": 10,
                         "source": "codex"}
                    ]}]
                })
            );
            assert_eq!(
                rig.bridge.config().builder_index_client_id.as_deref(),
                Some("485f6abf5f371a71c70f88683490909e"),
                "pinned"
            );
            let log = log_text(&rig);
            assert_eq!(
                log,
                format!(
                    "{{\"at\":{NOW},\"attempted\":true,\"rows\":2,\"accounts\":2,\"stored\":2}}\n"
                )
            );
        }

        #[test]
        fn the_last_180_days_are_stored_once_and_a_failed_try_is_retried() {
            let keys = Fake::default();
            let rig = ready_rig(&keys);
            let d = tempfile::tempdir().unwrap();
            let mut homes = homes(d.path());
            // 100 days before the last week, and one day past the 180.
            let old = |day: &str, id: &str| {
                format!(
                    r#"{{"timestamp":"{day}T09:00:00Z","type":"assistant","requestId":"{id}","message":{{"id":"{id}","model":"claude-opus","usage":{{"input_tokens":1,"output_tokens":2}}}}}}"#
                )
            };
            let earlier = d.path().join("claude-c");
            write(
                &earlier.join("projects/p/old.jsonl"),
                &[
                    old("2026-09-10", "o1").as_str(),
                    old("2026-06-22", "o2").as_str(),
                ],
            );
            homes.push((Kind::Claude, earlier));
            let report = |reply: Result<u64, String>| {
                let sent = Sent(RefCell::new(vec![]), Default::default());
                run(&rig, &keys, &homes, false, &sent, reply).unwrap();
                let body = sent.0.into_inner().remove(0).1;
                let dates: Vec<String> = body["data"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|d| d["date"].as_str().unwrap().to_string())
                    .collect();
                (body["report_days"].clone(), dates)
            };
            let backfill = (json!(180), vec!["2026-09-10".into(), "2026-12-19".into()]);
            let week = (json!(7), vec!["2026-12-19".to_string()]);
            // The endpoint stored none of the first try: the next report sends the 180 days again.
            assert_eq!(
                report(Err("The Builder Index stored none of the report.".into())),
                backfill
            );
            assert_eq!(rig.bridge.config().builder_index_backfilled, None);
            assert_eq!(report(Ok(3)), backfill);
            // Stored once, it is never sent again.
            assert_eq!(report(Ok(2)), week);
            assert_eq!(report(Ok(2)), week);
            assert_eq!(
                rig.bridge.config().builder_index_backfilled.as_deref(),
                Some("485f6abf5f371a71c70f88683490909e")
            );
            // Turn off and forget, then on again: a new consent backfills again.
            rig.bridge.forget_builder_index(&keys).unwrap();
            rig.bridge.set_builder_index(true, &keys).unwrap();
            rig.bridge
                .set_builder_index_account("ada", "bi_fake_key", &keys)
                .unwrap();
            assert_eq!(report(Ok(3)), backfill);
            assert_eq!(report(Ok(2)), week);
        }

        #[test]
        fn consent_given_while_settings_said_7_days_never_sends_180() {
            let keys = Fake::default();
            let ready = ready_rig(&keys);
            // config.json as a Yoke before the 180-day wording saved it: consent, no terms.
            let mut old = ready.bridge.store().load_config().unwrap();
            old.builder_index_consent_terms = None;
            ready.bridge.store().save_config(&old).unwrap();
            assert!(
                !std::fs::read_to_string(ready.bridge.store().dir().join("config.json"))
                    .unwrap()
                    .contains("builder_index_consent_terms")
            );
            let config = ready.bridge.store().load_config().unwrap();
            assert!(config.builder_index_consented_at.is_some());
            let rig = Rig {
                bridge: crate::bridge::KitchenBridge::with_config(
                    crate::store::Store::new(ready.dir.path().join("support")),
                    config,
                    ready.dir.path().join("control"),
                ),
                dir: ready.dir,
            };
            let d = tempfile::tempdir().unwrap();
            let mut homes = homes(d.path());
            let earlier = d.path().join("claude-c");
            write(
                &earlier.join("projects/p/old.jsonl"),
                &[
                    r#"{"timestamp":"2026-09-10T09:00:00Z","type":"assistant","requestId":"o1","message":{"id":"o1","model":"claude-opus","usage":{"input_tokens":1,"output_tokens":2}}}"#,
                ],
            );
            homes.push((Kind::Claude, earlier));
            let report = || {
                let sent = Sent(RefCell::new(vec![]), Default::default());
                run(&rig, &keys, &homes, false, &sent, Ok(2)).unwrap();
                let body = sent.0.into_inner().remove(0).1;
                let dates: Vec<String> = body["data"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|d| d["date"].as_str().unwrap().to_string())
                    .collect();
                (body["report_days"].clone(), dates)
            };
            let week = (json!(7), vec!["2026-12-19".to_string()]);
            assert_eq!(report(), week);
            assert_eq!(report(), week);
            assert_eq!(rig.bridge.config().builder_index_backfilled, None);
            // Turned off and on again, under the wording that names the 180 days: those go once.
            rig.bridge.set_builder_index(false, &keys).unwrap();
            rig.bridge.set_builder_index(true, &keys).unwrap();
            assert_eq!(
                report(),
                (json!(180), vec!["2026-09-10".into(), "2026-12-19".into()])
            );
            assert_eq!(report(), week);
        }

        #[test]
        fn nothing_is_read_sent_or_logged_unless_every_gate_holds() {
            let d = tempfile::tempdir().unwrap();
            let homes = homes(d.path());
            let listed = || homes.clone();
            let none = |rig: &Rig, keys: &Fake, stopped: bool, why: &str| {
                let sent = Sent(RefCell::new(vec![]), Default::default());
                assert_eq!(run(rig, keys, &homes, stopped, &sent, Ok(1)), None, "{why}");
                assert!(sent.0.borrow().is_empty(), "{why}: sent");
                assert_eq!(sent.1.get(), 0, "{why}: listed the account folders");
                assert_eq!(log_text(rig), "", "{why}: logged");
                assert_eq!(
                    rig.bridge.config().builder_index_client_id,
                    None,
                    "{why}: read the hardware id"
                );
            };
            // Never turned on.
            let keys = Fake::default();
            none(&Rig::new(), &keys, false, "off");
            // On and complete, but stopped, or AI off.
            let keys = Fake::default();
            let rig = ready_rig(&keys);
            none(&rig, &keys, true, "stopped");
            let mut c = rig.bridge.config();
            c.no_ai_enabled = true;
            rig.bridge.store().save_config(&c).unwrap();
            let off = crate::bridge::KitchenBridge::open_unresolved(crate::store::Store::new(
                rig.bridge.store().dir().to_path_buf(),
            ));
            let sent = Sent(RefCell::new(vec![]), Default::default());
            let w = World {
                keys: &keys,
                homes: &listed,
                stopped: &|| false,
                hardware_id: &|| Ok("HW-1".into()),
                send: &|_: &str, _: &Value, _: usize| {
                    sent.0.borrow_mut().push((String::new(), Value::Null));
                    Ok(1)
                },
                now: NOW,
            };
            assert_eq!(run_once(&off, &w), None, "AI off");
            assert!(sent.0.borrow().is_empty(), "AI off: sent");
            // Switch on and account saved, but no consent: ticked before the fields existed.
            let keys = Fake::default();
            let rig = Rig::new();
            rig.bridge
                .set_builder_index_account("ada", "bi_fake_key", &keys)
                .unwrap();
            let mut c = rig.bridge.config();
            c.builder_index = true;
            rig.bridge.store().save_config(&c).unwrap();
            let unconsented = crate::bridge::KitchenBridge::open_unresolved(
                crate::store::Store::new(rig.bridge.store().dir().to_path_buf()),
            );
            assert!(unconsented.config().builder_index);
            assert_eq!(unconsented.config().builder_index_consented_at, None);
            let w = World { keys: &keys, ..w };
            assert_eq!(run_once(&unconsented, &w), None, "no consent");
            assert!(sent.0.borrow().is_empty(), "no consent: sent");
            // No key in the Keychain.
            let keys = Fake::default();
            let rig = ready_rig(&keys);
            keys.delete().unwrap();
            none(&rig, &keys, false, "no key");
        }

        #[test]
        fn a_failed_send_and_an_empty_week_are_logged_without_the_key() {
            let keys = Fake::default();
            let rig = ready_rig(&keys);
            let d = tempfile::tempdir().unwrap();
            let sent = Sent(RefCell::new(vec![]), Default::default());
            let e = run(
                &rig,
                &keys,
                &homes(d.path()),
                false,
                &sent,
                Err("The Builder Index stored none of the report.".into()),
            )
            .unwrap();
            assert_eq!(
                e.error.as_deref(),
                Some("The Builder Index stored none of the report.")
            );
            assert!(e.attempted);
            let empty = tempfile::tempdir().unwrap();
            let sent2 = Sent(RefCell::new(vec![]), Default::default());
            let e = run(
                &rig,
                &keys,
                &[(Kind::Claude, empty.path().to_path_buf())],
                false,
                &sent2,
                Ok(1),
            )
            .unwrap();
            assert_eq!(
                e,
                Entry {
                    at: NOW,
                    attempted: false,
                    rows: 0,
                    accounts: 0,
                    stored: None,
                    error: None
                }
            );
            assert!(sent2.0.borrow().is_empty(), "an empty week sends nothing");
            let log = log_text(&rig);
            assert_eq!(log.lines().count(), 2);
            assert!(
                !log.contains("bi_fake_key") && !log.contains("ada"),
                "{log}"
            );
        }

        #[test]
        fn a_stop_while_reading_sends_nothing() {
            let keys = Fake::default();
            let rig = ready_rig(&keys);
            let d = tempfile::tempdir().unwrap();
            let homes = homes(d.path());
            // Stop comes while the report's folders are read.
            let stop = std::cell::Cell::new(false);
            let listed = || {
                stop.set(true);
                homes.clone()
            };
            let stopped = || stop.get();
            let sent = Sent(RefCell::new(vec![]), Default::default());
            let send = |_: &str, _: &Value, _: usize| {
                sent.0.borrow_mut().push((String::new(), Value::Null));
                Ok(1)
            };
            let w = World {
                keys: &keys,
                homes: &listed,
                stopped: &stopped,
                hardware_id: &|| Ok("HW-1".into()),
                send: &send,
                now: NOW,
            };
            assert_eq!(run_once(&rig.bridge, &w), None);
            assert!(stop.get(), "the folders were read");
            assert!(sent.0.borrow().is_empty());
            assert_eq!(log_text(&rig), "");
        }

        #[test]
        fn a_hardware_id_that_cant_be_read_sends_nothing() {
            let keys = Fake::default();
            let rig = ready_rig(&keys);
            let d = tempfile::tempdir().unwrap();
            let homes = homes(d.path());
            let listed = || homes.clone();
            let sent = Sent(RefCell::new(vec![]), Default::default());
            let send = |_: &str, _: &Value, _: usize| {
                sent.0.borrow_mut().push((String::new(), Value::Null));
                Ok(1)
            };
            let w = World {
                keys: &keys,
                homes: &listed,
                stopped: &|| false,
                hardware_id: &|| Err("no ioreg".into()),
                send: &send,
                now: NOW,
            };
            let e = run_once(&rig.bridge, &w).unwrap();
            assert_eq!(
                e.error.as_deref(),
                Some("This Mac's hardware id couldn't be read.")
            );
            assert!(!e.attempted);
            assert!(sent.0.borrow().is_empty());
            assert_eq!(rig.bridge.config().builder_index_client_id, None);
        }

        #[test]
        fn reports_come_about_every_two_hours() {
            assert_eq!(next_wait(0), 6300);
            assert_eq!(next_wait(1800), 8100);
            assert_eq!(next_wait(1801), 6300);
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
