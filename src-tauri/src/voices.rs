//! Which voice and speed read each agent's replies aloud, kept in Yoke's `voices.json`.
//!
//! Voices are kept per source ("system" for the Mac's own voices), so a paid service's voices
//! can sit beside them later. Agents are keyed `<project id>/<agent name>`; the Concierge is an
//! agent like any other. Nothing here is lost when a voice disappears from the Mac: the choice
//! stays in the file and resolution falls back past it.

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
    /// Source → its default voice and each agent's.
    #[serde(default)]
    pub voices: BTreeMap<String, SourceVoices>,
    #[serde(default)]
    pub speed: Speeds,
}

/// One change from the menu or Settings. `agent: None` changes the default; a `None` value
/// clears the choice, so the agent follows the default again.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Change {
    Voice {
        source: String,
        agent: Option<String>,
        voice: Option<String>,
    },
    Speed {
        agent: Option<String>,
        speed: Option<f64>,
    },
}

pub fn load(store: &Store) -> Result<Voices> {
    Ok(read_json(&store.dir().join(FILE))?.unwrap_or_default())
}

/// Apply `change` under the store lock and return the whole file as saved.
pub fn set(store: &Store, change: Change) -> Result<Voices> {
    let invalid = |m: &str| Err(BridgeError::Invalid(m.into()));
    let blank = |v: &Option<String>| v.as_ref().is_some_and(|s| s.trim().is_empty());
    match &change {
        Change::Voice {
            source,
            agent,
            voice,
        } => {
            if source.trim().is_empty() || blank(agent) || blank(voice) {
                return invalid(
                    "a voice choice needs a source, and an agent and voice that aren't blank",
                );
            }
        }
        Change::Speed { agent, speed } => {
            if blank(agent) {
                return invalid("a speed choice's agent can't be blank");
            }
            if speed.is_some_and(|x| !(MIN_SPEED..=MAX_SPEED).contains(&x)) {
                return invalid("speed must be between 0.75x and 2x");
            }
        }
    }
    let _locked = store.lock();
    let mut all = load(store)?;
    match change {
        Change::Voice {
            source,
            agent,
            voice,
        } => {
            let src = all.voices.entry(source.clone()).or_default();
            match agent {
                None => src.default = voice,
                Some(a) => match voice {
                    Some(v) => {
                        src.agents.insert(a, v);
                    }
                    None => {
                        src.agents.remove(&a);
                    }
                },
            }
            if src.default.is_none() && src.agents.is_empty() {
                all.voices.remove(&source);
            }
        }
        Change::Speed { agent, speed } => match agent {
            None => all.speed.default = speed,
            Some(a) => match speed {
                Some(x) => {
                    all.speed.agents.insert(a, x);
                }
                None => {
                    all.speed.agents.remove(&a);
                }
            },
        },
    }
    write_json(&store.dir().join(FILE), &all)?;
    Ok(all)
}

impl Voices {
    /// The voice for `agent` from `source`: its own, else the default, skipping any voice not in
    /// `available` (no longer on this Mac). `None` means the system default voice.
    pub fn voice_for(&self, source: &str, agent: &str, available: &[String]) -> Option<String> {
        let src = self.voices.get(source)?;
        [src.agents.get(agent), src.default.as_ref()]
            .into_iter()
            .flatten()
            .find(|v| available.contains(v))
            .cloned()
    }

    /// The speed for `agent`: its own, else the default, else 1x; held to the range, since the
    /// file can be edited by hand.
    pub fn speed_for(&self, agent: &str) -> f64 {
        let s = self
            .speed
            .agents
            .get(agent)
            .copied()
            .or(self.speed.default)
            .unwrap_or(1.0);
        if s.is_finite() {
            s.clamp(MIN_SPEED, MAX_SPEED)
        } else {
            1.0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (tempfile::TempDir, Store) {
        let d = tempfile::tempdir().unwrap();
        let s = Store::new(d.path().to_path_buf());
        (d, s)
    }

    fn ids(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    fn voice(agent: Option<&str>, voice: Option<&str>) -> Change {
        Change::Voice {
            source: "system".into(),
            agent: agent.map(str::to_string),
            voice: voice.map(str::to_string),
        }
    }

    fn speed(agent: Option<&str>, speed: Option<f64>) -> Change {
        Change::Speed {
            agent: agent.map(str::to_string),
            speed,
        }
    }

    #[test]
    fn a_missing_file_reads_as_no_choices() {
        let (_d, s) = store();
        let v = load(&s).unwrap();
        assert_eq!(v, Voices::default());
        assert_eq!(v.voice_for("system", "p/ada", &ids(&["daniel"])), None);
        assert_eq!(v.speed_for("p/ada"), 1.0);
    }

    #[test]
    fn choices_are_saved_and_read_back() {
        let (_d, s) = store();
        set(&s, voice(Some("p/ada"), Some("daniel"))).unwrap();
        set(&s, voice(None, Some("samantha"))).unwrap();
        set(&s, speed(Some("p/ada"), Some(1.25))).unwrap();
        let again = load(&Store::new(s.dir().to_path_buf())).unwrap();
        let sys = &again.voices["system"];
        assert_eq!(sys.default.as_deref(), Some("samantha"));
        assert_eq!(sys.agents["p/ada"], "daniel");
        assert_eq!(again.speed.agents["p/ada"], 1.25);
        let raw: serde_json::Value =
            serde_json::from_slice(&std::fs::read(s.dir().join(FILE)).unwrap()).unwrap();
        assert_eq!(raw["voices"]["system"]["agents"]["p/ada"], "daniel");
    }

    #[test]
    fn an_unknown_agent_gets_the_default_then_the_system_voice() {
        let (_d, s) = store();
        let all = ids(&["daniel", "samantha"]);
        set(&s, voice(Some("p/ada"), Some("daniel"))).unwrap();
        let v = load(&s).unwrap();
        assert_eq!(v.voice_for("system", "p/bob", &all), None);
        let v = set(&s, voice(None, Some("samantha"))).unwrap();
        assert_eq!(
            v.voice_for("system", "p/bob", &all).as_deref(),
            Some("samantha")
        );
        assert_eq!(
            v.voice_for("system", "p/ada", &all).as_deref(),
            Some("daniel")
        );
        assert_eq!(v.voice_for("elsewhere", "p/ada", &all), None);
    }

    #[test]
    fn a_voice_no_longer_on_this_mac_falls_back_but_stays_saved() {
        let (_d, s) = store();
        set(&s, voice(None, Some("samantha"))).unwrap();
        let v = set(&s, voice(Some("p/ada"), Some("daniel"))).unwrap();
        assert_eq!(
            v.voice_for("system", "p/ada", &ids(&["samantha"]))
                .as_deref(),
            Some("samantha")
        );
        assert_eq!(v.voice_for("system", "p/ada", &ids(&[])), None);
        assert_eq!(load(&s).unwrap().voices["system"].agents["p/ada"], "daniel");
    }

    #[test]
    fn clearing_a_choice_follows_the_default_again() {
        let (_d, s) = store();
        set(&s, voice(Some("p/ada"), Some("daniel"))).unwrap();
        set(&s, speed(Some("p/ada"), Some(2.0))).unwrap();
        set(&s, speed(None, Some(1.5))).unwrap();
        set(&s, voice(Some("p/ada"), None)).unwrap();
        let v = set(&s, speed(Some("p/ada"), None)).unwrap();
        assert!(v
            .voices
            .get("system")
            .is_none_or(|sys| !sys.agents.contains_key("p/ada")));
        assert_eq!(v.speed_for("p/ada"), 1.5);
        let v = set(&s, speed(None, None)).unwrap();
        assert_eq!(v.speed_for("p/ada"), 1.0);
    }

    #[test]
    fn a_speed_outside_the_range_is_refused() {
        let (_d, s) = store();
        for bad in [0.5, 2.5, f64::NAN, f64::INFINITY] {
            assert!(set(&s, speed(Some("p/ada"), Some(bad))).is_err(), "{bad}");
        }
        assert!(set(&s, speed(Some("p/ada"), Some(0.75))).is_ok());
        assert!(set(&s, speed(Some("p/ada"), Some(2.0))).is_ok());
    }

    #[test]
    fn a_hand_edited_speed_out_of_range_is_held_to_the_range() {
        let (_d, s) = store();
        std::fs::write(
            s.dir().join(FILE),
            r#"{"speed":{"default":0.1,"agents":{"p/ada":99}}}"#,
        )
        .unwrap();
        let v = load(&s).unwrap();
        assert_eq!(v.speed_for("p/ada"), MAX_SPEED);
        assert_eq!(v.speed_for("p/bob"), MIN_SPEED);
    }

    #[test]
    fn a_blank_agent_or_voice_is_refused() {
        let (_d, s) = store();
        assert!(set(&s, voice(Some(""), Some("daniel"))).is_err());
        assert!(set(&s, voice(Some("p/ada"), Some(" "))).is_err());
        assert!(set(&s, speed(Some(""), Some(1.0))).is_err());
        assert_eq!(load(&s).unwrap(), Voices::default());
    }

    #[test]
    fn set_waits_for_the_store_lock() {
        let (_d, s) = store();
        let held = s.lock();
        std::thread::scope(|t| {
            let writer = t.spawn(|| set(&s, voice(None, Some("daniel"))).unwrap());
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
