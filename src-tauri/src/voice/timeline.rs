//! The voice timeline log: one JSON line per voice event (speech start/end, countdown arm,
//! cancel and fire), so a hands-free session that "heard me but did nothing" can be read back.
//! Lines carry an event name from a fixed list, numeric fields from a fixed list and, on a send,
//! the id of the thread it went to (letters, digits, '-' and '_' only; anything else is left
//! out and the line still written), so no caller can put transcript text in the log.

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::LazyLock;

pub const FILE: &str = "voice.log";
/// Past this size the log moves to `voice.log.1` (replacing the previous one) and starts over.
pub const MAX_BYTES: u64 = 1 << 20;

/// The event and field names the UI logs; the UI's tests hold its own lists equal to this file.
const NAMES_JSON: &str = include_str!("../../../src/voice/voiceLog.json");

#[derive(serde::Deserialize)]
struct Names {
    events: Vec<String>,
    fields: Vec<String>,
}

static NAMES: LazyLock<Names> =
    LazyLock::new(|| serde_json::from_str(NAMES_JSON).expect("src/voice/voiceLog.json"));

/// The longest thread id the log takes; project ids are 26-character ULIDs.
const MAX_THREAD: usize = 64;

fn is_thread_id(t: &str) -> bool {
    !t.is_empty()
        && t.len() <= MAX_THREAD
        && t.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn append(
    dir: &Path,
    kind: &str,
    data: &BTreeMap<String, f64>,
    thread: Option<&str>,
    unix_ms: u128,
) -> Result<(), String> {
    if !NAMES.events.iter().any(|e| e == kind) {
        return Err(format!("unknown voice event {kind:?}"));
    }
    if let Some(k) = data.keys().find(|k| !NAMES.fields.contains(k)) {
        return Err(format!("unknown field {k:?}"));
    }
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let path = dir.join(FILE);
    if fs::metadata(&path)
        .map(|m| m.len() >= MAX_BYTES)
        .unwrap_or(false)
    {
        fs::rename(&path, dir.join(format!("{FILE}.1"))).map_err(|e| e.to_string())?;
    }
    let mut line = serde_json::json!({ "t": unix_ms as u64, "event": kind });
    for (k, v) in data {
        line[k] = serde_json::json!(v);
    }
    if let Some(t) = thread.filter(|t| is_thread_id(t)) {
        line["thread"] = serde_json::json!(t);
    }
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    writeln!(f, "{line}").map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir() -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!(
            "yoke-timeline-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn appends_one_json_line_per_event() {
        let d = dir();
        append(
            &d,
            "speech-end",
            &BTreeMap::from([("words".to_string(), 4.0)]),
            None,
            7,
        )
        .unwrap();
        append(
            &d,
            "countdown-fire",
            &BTreeMap::new(),
            Some("01M9HVYV5NYG2WAZ2W2D2HCSFV"),
            9,
        )
        .unwrap();
        let text = fs::read_to_string(d.join(FILE)).unwrap();
        let lines: Vec<serde_json::Value> = text
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(
            lines[0],
            serde_json::json!({"t": 7, "event": "speech-end", "words": 4.0})
        );
        assert_eq!(
            lines[1],
            serde_json::json!({"t": 9, "event": "countdown-fire", "thread": "01M9HVYV5NYG2WAZ2W2D2HCSFV"})
        );
    }

    #[test]
    fn the_shared_name_lists_parse_without_duplicates() {
        let n: Names = serde_json::from_str(NAMES_JSON).unwrap();
        for list in [&n.events, &n.fields] {
            let unique: std::collections::BTreeSet<_> = list.iter().collect();
            assert!(!list.is_empty());
            assert_eq!(unique.len(), list.len());
        }
    }

    #[test]
    fn refuses_names_that_could_carry_text() {
        let d = dir();
        assert!(append(&d, "ship-the-memo", &BTreeMap::new(), None, 1).is_err());
        assert!(append(
            &d,
            "partial",
            &BTreeMap::from([("hello".to_string(), 1.0)]),
            None,
            1
        )
        .is_err());
        assert!(append(
            &d,
            "partial",
            &BTreeMap::from([("event".to_string(), 1.0)]),
            None,
            1
        )
        .is_err());
        assert!(!d.join(FILE).exists());
    }

    #[test]
    fn names_a_thread_only_by_an_id_and_keeps_the_line_without_one() {
        let d = dir();
        let long = "x".repeat(MAX_THREAD);
        let longer = "x".repeat(MAX_THREAD + 1);
        let threads = [
            "a-b_C9",
            long.as_str(),
            "ship the memo",
            "",
            "memo.",
            longer.as_str(),
        ];
        for t in threads {
            append(&d, "countdown-fire", &BTreeMap::new(), Some(t), 1).unwrap();
        }
        let named: Vec<Option<String>> = fs::read_to_string(d.join(FILE))
            .unwrap()
            .lines()
            .map(|l| {
                let v: serde_json::Value = serde_json::from_str(l).unwrap();
                assert_eq!(v["event"], "countdown-fire");
                v.get("thread").map(|t| t.as_str().unwrap().to_string())
            })
            .collect();
        assert_eq!(
            named,
            vec![Some("a-b_C9".into()), Some(long), None, None, None, None]
        );
    }

    #[test]
    fn rolls_over_past_the_size_cap() {
        let d = dir();
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join(FILE), vec![b'x'; MAX_BYTES as usize]).unwrap();
        append(&d, "speaking-on", &BTreeMap::new(), None, 1).unwrap();
        assert_eq!(
            fs::metadata(d.join(format!("{FILE}.1"))).unwrap().len(),
            MAX_BYTES
        );
        assert_eq!(fs::read_to_string(d.join(FILE)).unwrap().lines().count(), 1);
    }
}
