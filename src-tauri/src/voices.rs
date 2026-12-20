//! The default voice and speed that read agents' replies aloud, kept in Yoke's `voices.json`.
//!
//! Voices are kept per source ("system" for the Mac's own voices), so a paid service's voices
//! can sit beside them later. Nothing here is lost when a voice disappears from the Mac: the choice
//! stays in the file and resolution (in `src/voiceLogic.ts`) falls back past it.
//!
//! An earlier version also kept a voice and speed for each agent, keyed `<project id>/<agent
//! name>`. Those are no longer used: they are read so Settings can say so, and the next change
//! drops them.

use crate::bridge::{BridgeError, Result};
use crate::store::{read_json, write_json, Store};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const FILE: &str = "voices.json";

pub const MIN_SPEED: f64 = 0.75;
pub const MAX_SPEED: f64 = 2.0;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SourceVoices {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<String>,
    #[serde(default)]
    pub agents: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Speeds {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<f64>,
    #[serde(default)]
    pub agents: BTreeMap<String, f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Voices {
    /// Source → its default voice, and each agent's from an earlier version.
    #[serde(default)]
    pub voices: BTreeMap<String, SourceVoices>,
    #[serde(default)]
    pub speed: Speeds,
}

/// One change from Settings to a default. A `None` value clears it, back to the Mac's own voice
/// or normal speed.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Change {
    Voice {
        source: String,
        voice: Option<String>,
    },
    Speed {
        speed: Option<f64>,
    },
}

pub fn load(store: &Store) -> Result<Voices> {
    Ok(read_json(&store.dir().join(FILE))?.unwrap_or_default())
}

/// Apply `change` under the store lock, drop any agent's own choice, and return the whole file as
/// saved.
pub fn set(store: &Store, change: Change) -> Result<Voices> {
    let invalid = |m: &str| Err(BridgeError::Invalid(m.into()));
    match &change {
        Change::Voice { source, voice } => {
            if source.trim().is_empty() || voice.as_ref().is_some_and(|v| v.trim().is_empty()) {
                return invalid("a voice choice needs a source, and a voice that isn't blank");
            }
        }
        Change::Speed { speed } => {
            if speed.is_some_and(|x| !(MIN_SPEED..=MAX_SPEED).contains(&x)) {
                return invalid("speed must be between 0.75x and 2x");
            }
        }
    }
    let _locked = store.lock();
    let mut all = load(store)?;
    match change {
        Change::Voice { source, voice } => all.voices.entry(source).or_default().default = voice,
        Change::Speed { speed } => all.speed.default = speed,
    }
    all.speed.agents.clear();
    for src in all.voices.values_mut() {
        src.agents.clear();
    }
    all.voices.retain(|_, src| src.default.is_some());
    write_json(&store.dir().join(FILE), &all)?;
    Ok(all)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (tempfile::TempDir, Store) {
        let d = tempfile::tempdir().unwrap();
        let s = Store::new(d.path().to_path_buf());
        (d, s)
    }

    fn voice(voice: Option<&str>) -> Change {
        Change::Voice {
            source: "system".into(),
            voice: voice.map(str::to_string),
        }
    }

    fn speed(speed: Option<f64>) -> Change {
        Change::Speed { speed }
    }

    /// A file an earlier version wrote, with a voice and speed chosen for one agent.
    fn with_agent_choices(s: &Store) {
        std::fs::write(
            s.dir().join(FILE),
            r#"{"voices":{"system":{"default":"samantha","agents":{"p/ada":"daniel"}}},"speed":{"default":1.25,"agents":{"p/ada":1.5}}}"#,
        )
        .unwrap();
    }

    #[test]
    fn a_missing_file_reads_as_no_choices() {
        let (_d, s) = store();
        let v = load(&s).unwrap();
        assert_eq!(v, Voices::default());
    }

    #[test]
    fn defaults_are_saved_and_read_back() {
        let (_d, s) = store();
        set(&s, voice(Some("samantha"))).unwrap();
        set(&s, speed(Some(1.25))).unwrap();
        let again = load(&Store::new(s.dir().to_path_buf())).unwrap();
        assert_eq!(again.voices["system"].default.as_deref(), Some("samantha"));
        assert_eq!(again.speed.default, Some(1.25));
    }

    #[test]
    fn clearing_a_default_leaves_no_choice() {
        let (_d, s) = store();
        set(&s, voice(Some("samantha"))).unwrap();
        set(&s, speed(Some(1.5))).unwrap();
        set(&s, voice(None)).unwrap();
        let v = set(&s, speed(None)).unwrap();
        assert_eq!(v, Voices::default());
    }

    #[test]
    fn an_earlier_versions_agent_choices_are_read_until_the_next_change_drops_them() {
        let (_d, s) = store();
        with_agent_choices(&s);
        // Settings reads them to say they no longer apply.
        let before = load(&s).unwrap();
        assert_eq!(before.voices["system"].agents["p/ada"], "daniel");
        assert_eq!(before.speed.agents["p/ada"], 1.5);
        let v = set(&s, speed(Some(1.75))).unwrap();
        assert!(v.voices["system"].agents.is_empty());
        assert!(v.speed.agents.is_empty());
        assert_eq!(v.voices["system"].default.as_deref(), Some("samantha"));
        assert_eq!(v.speed.default, Some(1.75));
        assert_eq!(load(&s).unwrap(), v);
        // A source left with only an agent's choice goes with it.
        std::fs::write(
            s.dir().join(FILE),
            r#"{"voices":{"system":{"agents":{"p/ada":"daniel"}}},"speed":{"agents":{}}}"#,
        )
        .unwrap();
        assert_eq!(set(&s, speed(None)).unwrap(), Voices::default());
    }

    #[test]
    fn a_change_for_one_agent_is_refused() {
        for change in [
            serde_json::json!({"kind": "voice", "source": "system", "agent": "p/ada", "voice": "daniel"}),
            serde_json::json!({"kind": "speed", "agent": "p/ada", "speed": 1.5}),
        ] {
            assert!(
                serde_json::from_value::<Change>(change.clone()).is_err(),
                "{change}"
            );
        }
        let default: Change = serde_json::from_value(
            serde_json::json!({"kind": "voice", "source": "system", "voice": "daniel"}),
        )
        .unwrap();
        assert_eq!(default, voice(Some("daniel")));
    }

    #[test]
    fn a_speed_outside_the_range_is_refused() {
        let (_d, s) = store();
        for bad in [0.5, 2.5, f64::NAN, f64::INFINITY] {
            assert!(set(&s, speed(Some(bad))).is_err(), "{bad}");
        }
        assert!(set(&s, speed(Some(0.75))).is_ok());
        assert!(set(&s, speed(Some(2.0))).is_ok());
    }

    #[test]
    fn a_blank_source_or_voice_is_refused() {
        let (_d, s) = store();
        assert!(set(&s, voice(Some(" "))).is_err());
        let blank_source = Change::Voice {
            source: " ".into(),
            voice: Some("daniel".into()),
        };
        assert!(set(&s, blank_source).is_err());
        assert_eq!(load(&s).unwrap(), Voices::default());
    }

    #[test]
    fn set_waits_for_the_store_lock() {
        let (_d, s) = store();
        let held = s.lock();
        std::thread::scope(|t| {
            let writer = t.spawn(|| set(&s, voice(Some("daniel"))).unwrap());
            std::thread::sleep(std::time::Duration::from_millis(100));
            assert!(
                !s.dir().join(FILE).exists(),
                "wrote while the lock was held"
            );
            drop(held);
            writer.join().unwrap();
        });
        assert!(s.dir().join(FILE).exists());
    }
}
