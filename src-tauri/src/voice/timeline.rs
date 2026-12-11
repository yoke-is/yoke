//! The voice timeline log: one JSON line per voice event (speech start/end, countdown arm,
//! cancel and fire), so a hands-free session that "heard me but did nothing" can be read back.
//! Lines carry an event name from a fixed list and numeric fields from a fixed list, so no
//! caller can put transcript text in the log.

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

pub const FILE: &str = "voice.log";
/// Past this size the log moves to `voice.log.1` (replacing the previous one) and starts over.
pub const MAX_BYTES: u64 = 1 << 20;

/// The events the UI logs (`src/voice/controller.ts`, `log(...)`).
pub const EVENTS: &[&str] = &[
    "speaking-on",
    "speaking-off",
    "partial",
    "speech-end",
    "final",
    "arm-skipped-speaking",
    "arm-skipped-short",
    "countdown-arm",
    "countdown-cancel",
    "countdown-fire",
    "countdown-stale",
    "countdown-empty",
];
pub const FIELDS: &[&str] = &["words", "ms"];

pub fn append(dir: &Path, kind: &str, data: &BTreeMap<String, f64>, unix_ms: u128) -> Result<(), String> {
    if !EVENTS.contains(&kind) {
        return Err(format!("unknown voice event {kind:?}"));
    }
    if let Some(k) = data.keys().find(|k| !FIELDS.contains(&k.as_str())) {
        return Err(format!("unknown field {k:?}"));
    }
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let path = dir.join(FILE);
    if fs::metadata(&path).map(|m| m.len() >= MAX_BYTES).unwrap_or(false) {
        fs::rename(&path, dir.join(format!("{FILE}.1"))).map_err(|e| e.to_string())?;
    }
    let mut line = serde_json::json!({ "t": unix_ms as u64, "event": kind });
    for (k, v) in data {
        line[k] = serde_json::json!(v);
    }
    let mut f = OpenOptions::new().create(true).append(true).open(&path).map_err(|e| e.to_string())?;
    writeln!(f, "{line}").map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir() -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("yoke-timeline-{}-{:?}", std::process::id(), std::thread::current().id()));
        let _ = fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn appends_one_json_line_per_event() {
        let d = dir();
        append(&d, "speech-end", &BTreeMap::from([("words".to_string(), 4.0)]), 7).unwrap();
        append(&d, "countdown-fire", &BTreeMap::new(), 9).unwrap();
        let text = fs::read_to_string(d.join(FILE)).unwrap();
        let lines: Vec<serde_json::Value> = text.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!(lines[0], serde_json::json!({"t": 7, "event": "speech-end", "words": 4.0}));
        assert_eq!(lines[1], serde_json::json!({"t": 9, "event": "countdown-fire"}));
    }

    #[test]
    fn refuses_names_that_could_carry_text() {
        let d = dir();
        assert!(append(&d, "ship-the-memo", &BTreeMap::new(), 1).is_err());
        assert!(append(&d, "partial", &BTreeMap::from([("hello".to_string(), 1.0)]), 1).is_err());
        assert!(append(&d, "partial", &BTreeMap::from([("event".to_string(), 1.0)]), 1).is_err());
        assert!(!d.join(FILE).exists());
    }

    #[test]
    fn rolls_over_past_the_size_cap() {
        let d = dir();
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join(FILE), vec![b'x'; MAX_BYTES as usize]).unwrap();
        append(&d, "speaking-on", &BTreeMap::new(), 1).unwrap();
        assert_eq!(fs::metadata(d.join(format!("{FILE}.1"))).unwrap().len(), MAX_BYTES);
        assert_eq!(fs::read_to_string(d.join(FILE)).unwrap().lines().count(), 1);
    }
}
