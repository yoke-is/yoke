//! What the Builder Index reporter counts: the token use of one Claude Code or Codex account
//! folder, totalled per UTC day and model. Only counts come out: never a prompt, a reply, a
//! folder or a file name. Nothing is read while the switch is off, while everything is stopped,
//! or while AI Enabled is off ([`may_send`]).

use serde::Serialize;
use std::collections::{BTreeMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

pub use crate::agent_sessions::Kind;

/// Whether anything may be read for, or sent to, the Builder Index now: the person turned it on,
/// AI Enabled is on, and everything isn't stopped.
pub fn may_send(config: &crate::store::Config, stopped: bool) -> bool {
    config.builder_index && !config.no_ai_enabled && !stopped
}

/// One day's token counts for one model. Cached input is counted apart from fresh input, as both
/// CLIs report it.
#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq, Eq)]
pub struct Tokens {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}

impl Tokens {
    fn add(&mut self, o: Tokens) {
        self.input += o.input;
        self.output += o.output;
        self.cache_read += o.cache_read;
        self.cache_write += o.cache_write;
    }

    fn is_empty(&self) -> bool {
        *self == Tokens::default()
    }
}

/// Per UTC day (`YYYY-MM-DD`) and model, an account's token counts.
pub type Daily = BTreeMap<(String, String), Tokens>;

/// The UTC day of a CLI's timestamp, which both write as RFC 3339 in UTC (`…Z`).
fn day_of(timestamp: &str) -> Option<String> {
    let b = timestamp.as_bytes();
    let ok = timestamp.ends_with('Z')
        && b.len() > 10
        && b[10] == b'T'
        && b[..10].iter().enumerate().all(|(i, c)| {
            if i == 4 || i == 7 {
                *c == b'-'
            } else {
                c.is_ascii_digit()
            }
        });
    ok.then(|| timestamp[..10].to_string())
}

/// `YYYY-MM-DD` of a count of days since 1970-01-01.
pub fn day_name(days: i64) -> String {
    let (y, m, d) = crate::said::civil(days);
    format!("{y:04}-{m:02}-{d:02}")
}

fn u(v: &serde_json::Value, k: &str) -> u64 {
    v[k].as_u64().unwrap_or(0)
}

/// Adds the token use in one transcript to `out`, for days at or after `since` (`YYYY-MM-DD`).
/// Claude Code writes one assistant message more than once as it streams; each message id and
/// request id pair counts once, across every file `seen` has been given.
fn read_file(kind: Kind, path: &Path, since: &str, seen: &mut HashSet<String>, out: &mut Daily) {
    let Ok(f) = File::open(path) else { return };
    // Codex names the model in the turn's context, before the counts that turn reports.
    let mut model = String::from("unknown");
    // Codex can write one turn's count again unchanged; its running total tells a repeat apart.
    let mut last_total = serde_json::Value::Null;
    for line in BufReader::new(f).split(b'\n').map_while(Result::ok) {
        let wanted: &[u8] = match kind {
            Kind::Claude => b"\"usage\"",
            Kind::Codex => b"\"payload\"",
        };
        if !line.windows(wanted.len()).any(|w| w == wanted) {
            continue;
        }
        let Ok(v) = serde_json::from_slice::<serde_json::Value>(&line) else {
            continue;
        };
        let Some(day) = v["timestamp"].as_str().and_then(day_of) else {
            continue;
        };
        let (m, t) = match kind {
            Kind::Claude => {
                if v["type"] != "assistant" {
                    continue;
                }
                let msg = &v["message"];
                let key = match (msg["id"].as_str(), v["requestId"].as_str()) {
                    (Some(id), Some(req)) => format!("{id}:{req}"),
                    (Some(id), None) => id.to_string(),
                    _ => continue,
                };
                if !seen.insert(key) {
                    continue;
                }
                let us = &msg["usage"];
                let t = Tokens {
                    input: u(us, "input_tokens"),
                    output: u(us, "output_tokens"),
                    cache_read: u(us, "cache_read_input_tokens"),
                    cache_write: u(us, "cache_creation_input_tokens"),
                };
                let m = msg["model"].as_str().unwrap_or("unknown");
                // Claude Code's own placeholder for a message no model wrote.
                if m == "<synthetic>" {
                    continue;
                }
                (m.to_string(), t)
            }
            Kind::Codex => {
                let p = &v["payload"];
                match (v["type"].as_str(), p["type"].as_str()) {
                    (Some("turn_context"), _) => {
                        if let Some(m) = p["model"].as_str() {
                            model = m.to_string();
                        }
                        continue;
                    }
                    (Some("event_msg"), Some("token_count")) => {
                        let last = &p["info"]["last_token_usage"];
                        if !last.is_object() {
                            continue;
                        }
                        let total = &p["info"]["total_token_usage"];
                        if total.is_object() && *total == last_total {
                            continue;
                        }
                        last_total = total.clone();
                        let cached = u(last, "cached_input_tokens");
                        let t = Tokens {
                            // Codex counts cached input inside input_tokens.
                            input: u(last, "input_tokens").saturating_sub(cached),
                            output: u(last, "output_tokens"),
                            cache_read: cached,
                            cache_write: 0,
                        };
                        (model.clone(), t)
                    }
                    _ => continue,
                }
            }
        };
        if day.as_str() < since || t.is_empty() {
            continue;
        }
        out.entry((day, m)).or_default().add(t);
    }
}

/// The transcripts of one CLI folder that changed at or after `since_secs`: a file untouched since
/// then holds nothing for the days asked.
fn recent(kind: Kind, home: &Path, since_secs: i64) -> Vec<PathBuf> {
    crate::agent_sessions::transcripts(kind, home)
        .into_iter()
        .filter(|p| {
            p.metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .is_some_and(|d| d.as_secs() as i64 >= since_secs)
        })
        .collect()
}

/// One account folder's token use per UTC day and model, from day `since_day` (days since
/// 1970-01-01) on.
pub fn usage(kind: Kind, home: &Path, since_day: i64) -> Daily {
    let since = day_name(since_day);
    let mut out = Daily::new();
    let mut seen = HashSet::new();
    for path in recent(kind, home, since_day * 86_400) {
        read_file(kind, &path, &since, &mut seen, &mut out);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, lines: &[&str]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, lines.join("\n") + "\n").unwrap();
    }

    /// 2026-12-19 in days since 1970-01-01.
    const DEC_19: i64 = 20_806;

    #[test]
    fn nothing_goes_unless_the_switch_and_ai_are_on_and_nothing_is_stopped() {
        let mut c = crate::store::Config::default();
        assert!(!c.builder_index, "off by default");
        assert!(!may_send(&c, false));
        c.builder_index = true;
        assert!(may_send(&c, false));
        assert!(!may_send(&c, true), "Stop");
        c.no_ai_enabled = true;
        assert!(!may_send(&c, false), "AI off");
        let read: crate::store::Config = serde_json::from_str("{}").unwrap();
        assert!(!read.builder_index, "absent from the file means off");
    }

    #[test]
    fn day_names_are_utc_calendar_days() {
        assert_eq!(day_name(DEC_19), "2026-12-19");
        assert_eq!(
            day_of("2026-12-19T23:59:59.999Z").as_deref(),
            Some("2026-12-19")
        );
        assert_eq!(day_of("2026-12-19T23:59:59+02:00"), None);
        assert_eq!(day_of("yesterday"), None);
    }

    #[test]
    fn claude_counts_each_streamed_message_once_per_day_and_model() {
        let d = tempfile::tempdir().unwrap();
        let a = |at: &str, id: &str, req: &str, model: &str, i: u64, o: u64| {
            format!(
                r#"{{"type":"assistant","timestamp":"{at}","requestId":"{req}","message":{{"id":"{id}","model":"{model}","content":[{{"type":"text","text":"secret words"}}],"usage":{{"input_tokens":{i},"output_tokens":{o},"cache_read_input_tokens":100,"cache_creation_input_tokens":10}}}}}}"#
            )
        };
        write(
            &d.path().join("projects/-Users-x-proj/s1.jsonl"),
            &[
                r#"{"type":"user","timestamp":"2026-12-19T10:00:00Z","message":{"content":"hi"}}"#,
                &a("2026-12-19T10:00:01Z", "m1", "r1", "claude-opus-5-5", 3, 7),
                // The same message again as it streamed: counted once.
                &a("2026-12-19T10:00:02Z", "m1", "r1", "claude-opus-5-5", 3, 7),
                &a("2026-12-19T11:00:00Z", "m2", "r2", "claude-opus-5-5", 1, 2),
                &a("2026-12-19T11:00:00Z", "m3", "r3", "claude-haiku-5-5", 5, 5),
                &a("2026-12-18T11:00:00Z", "m4", "r4", "claude-opus-5-5", 9, 9),
                &a("2026-12-19T11:00:00Z", "m5", "r5", "<synthetic>", 0, 0),
            ],
        );
        let got = usage(Kind::Claude, d.path(), DEC_19);
        let opus = Tokens {
            input: 4,
            output: 9,
            cache_read: 200,
            cache_write: 20,
        };
        let haiku = Tokens {
            input: 5,
            output: 5,
            cache_read: 100,
            cache_write: 10,
        };
        assert_eq!(
            got.into_iter().collect::<Vec<_>>(),
            vec![
                (("2026-12-19".into(), "claude-haiku-5-5".into()), haiku),
                (("2026-12-19".into(), "claude-opus-5-5".into()), opus),
            ]
        );
    }

    #[test]
    fn codex_counts_each_turns_last_use_under_the_model_its_context_names() {
        let d = tempfile::tempdir().unwrap();
        let tc = |at: &str, i: u64, c: u64, o: u64| {
            format!(
                r#"{{"timestamp":"{at}","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":{at:?}}},"last_token_usage":{{"input_tokens":{i},"cached_input_tokens":{c},"output_tokens":{o},"reasoning_output_tokens":1,"total_tokens":0}}}}}}}}"#
            )
        };
        write(
            &d.path().join("sessions/2026/12/19/rollout-a.jsonl"),
            &[
                r#"{"timestamp":"2026-12-19T09:00:00Z","type":"session_meta","payload":{"cwd":"/x"}}"#,
                r#"{"timestamp":"2026-12-19T09:00:00Z","type":"turn_context","payload":{"model":"gpt-5.5-codex"}}"#,
                &tc("2026-12-19T09:00:01Z", 100, 40, 8),
                // A count with no info yet (rate limits only) adds nothing.
                r#"{"timestamp":"2026-12-19T09:00:02Z","type":"event_msg","payload":{"type":"token_count","info":null}}"#,
                &tc("2026-12-19T09:00:03Z", 50, 0, 2),
                // The same count written again, running total unchanged, counts once.
                &tc("2026-12-19T09:00:03Z", 50, 0, 2),
            ],
        );
        let got = usage(Kind::Codex, d.path(), DEC_19);
        assert_eq!(
            got.into_iter().collect::<Vec<_>>(),
            vec![(
                ("2026-12-19".into(), "gpt-5.5-codex".into()),
                Tokens {
                    input: 110,
                    output: 10,
                    cache_read: 40,
                    cache_write: 0,
                }
            )]
        );
    }
}
