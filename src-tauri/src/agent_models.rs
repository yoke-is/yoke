//! The model and reasoning effort Add agent offers for each runtime, and the choice each
//! project last made, kept in Yoke's `agent-models.json` so its next agent starts the same way.
//! The names are the swarm runtime's own `--model` shorthands: kitchen resolves each to that
//! runtime's newest model of the kind when the agent starts, so the list doesn't go stale.

use crate::agents::Profile;
use crate::bridge::{BridgeError, Result};
use crate::store::{read_json, write_json, Store};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const FILE: &str = "agent-models.json";

/// Efforts Claude and Codex take, least to most; a Hermes agent is offered neither these nor a model.
const EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// `--model` shorthands `kitchen hire` takes for `backend`; none for a runtime it doesn't hire.
fn models(backend: &str) -> &'static [&'static str] {
    match backend {
        "claude" => &["fable", "opus", "sonnet"],
        "codex" => &["sol", "luna", "astra"],
        _ => &[],
    }
}

/// A model and effort; `None` leaves that to the runtime's own default.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Choice {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

/// What Add agent offers for one runtime, and what the project chose last time.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Offer {
    pub models: Vec<&'static str>,
    pub efforts: Vec<&'static str>,
    pub saved: Choice,
}

/// Project id → backend → its last choice.
type Saved = BTreeMap<String, BTreeMap<String, Choice>>;

fn load(store: &Store) -> Result<Saved> {
    Ok(read_json(&store.dir().join(FILE))?.unwrap_or_default())
}

fn edit(store: &Store, change: impl FnOnce(&mut Saved)) -> Result<()> {
    let _g = store.lock();
    let mut all = load(store)?;
    let before = all.clone();
    change(&mut all);
    all.retain(|_, by_backend| !by_backend.is_empty());
    if all != before {
        write_json(&store.dir().join(FILE), &all)?;
    }
    Ok(())
}

/// The profile a new `backend` agent starts with, refusing a model or effort the runtime
/// doesn't take. Blank means the runtime's own default.
pub fn profile(backend: &str, choice: &Choice) -> Result<Profile> {
    fn pick(v: &Option<String>) -> Option<&str> {
        v.as_deref().map(str::trim).filter(|s| !s.is_empty())
    }
    let model = pick(&choice.model);
    let effort = pick(&choice.effort);
    if let Some(m) = model.filter(|m| !models(backend).contains(m)) {
        return Err(BridgeError::Invalid(format!(
            "{m:?} isn't a model Yoke can start a {backend} agent on."
        )));
    }
    if let Some(e) = effort.filter(|e| !EFFORTS.contains(e)) {
        return Err(BridgeError::Invalid(format!(
            "{e:?} isn't an effort level."
        )));
    }
    Ok(Profile {
        model: model.map(Into::into),
        effort: effort.map(Into::into),
        ..Profile::default()
    })
}

/// What Add agent offers for `backend` in `project`. A saved model the list no longer has
/// isn't offered back.
pub fn offer(store: &Store, project: &str, backend: &str) -> Result<Offer> {
    let mut saved = load(store)?
        .get(project)
        .and_then(|b| b.get(backend))
        .cloned()
        .unwrap_or_default();
    if profile(backend, &saved).is_err() {
        saved = Choice::default();
    }
    Ok(Offer {
        models: models(backend).to_vec(),
        efforts: EFFORTS.to_vec(),
        saved,
    })
}

/// Remember what `project`'s latest `backend` agent was started with; the runtime's defaults
/// forget the choice.
pub fn remember(store: &Store, project: &str, backend: &str, p: &Profile) -> Result<()> {
    let choice = Choice {
        model: p.model.clone(),
        effort: p.effort.clone(),
    };
    edit(store, |all| {
        if choice == Choice::default() {
            if let Some(b) = all.get_mut(project) {
                b.remove(backend);
            }
        } else {
            all.entry(project.to_string())
                .or_default()
                .insert(backend.to_string(), choice);
        }
    })
}

/// A removed project's choices go with it.
pub fn forget_project(store: &Store, project: &str) -> Result<()> {
    edit(store, |all| {
        all.remove(project);
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (tempfile::TempDir, Store) {
        let d = tempfile::tempdir().unwrap();
        let s = Store::new(d.path().to_path_buf());
        (d, s)
    }

    fn choice(model: Option<&str>, effort: Option<&str>) -> Choice {
        Choice {
            model: model.map(Into::into),
            effort: effort.map(Into::into),
        }
    }

    #[test]
    fn each_runtime_takes_only_its_own_models_and_known_efforts() {
        let p = profile("claude", &choice(Some("opus"), Some("high"))).unwrap();
        assert_eq!(
            (p.model.as_deref(), p.effort.as_deref()),
            (Some("opus"), Some("high"))
        );
        let p = profile("codex", &choice(Some(" sol "), Some(""))).unwrap();
        assert_eq!((p.model.as_deref(), p.effort), (Some("sol"), None));
        // Every Codex model lists max among its reasoning levels, as Claude Code takes it.
        let p = profile("codex", &choice(Some("astra"), Some("max"))).unwrap();
        assert_eq!(p.effort.as_deref(), Some("max"));
        assert_eq!(
            profile("codex", &Choice::default()).unwrap(),
            Profile::default()
        );
        // Another runtime's model, a made-up one, or an unknown effort never reaches kitchen.
        for (backend, c) in [
            ("codex", choice(Some("opus"), None)),
            ("claude", choice(Some("sol"), None)),
            ("claude", choice(Some("gpt-x; rm -rf /"), None)),
            ("claude", choice(None, Some("ultra"))),
            ("grok", choice(Some("opus"), None)),
        ] {
            assert!(
                matches!(profile(backend, &c), Err(BridgeError::Invalid(_))),
                "{backend} {c:?}"
            );
        }
    }

    #[test]
    fn a_project_offers_back_its_last_choice_per_runtime() {
        let (_d, s) = store();
        assert_eq!(offer(&s, "p", "claude").unwrap().saved, Choice::default());
        let opus = profile("claude", &choice(Some("opus"), Some("max"))).unwrap();
        remember(&s, "p", "claude", &opus).unwrap();
        let o = offer(&Store::new(s.dir().to_path_buf()), "p", "claude").unwrap();
        assert_eq!(o.saved, choice(Some("opus"), Some("max")));
        assert_eq!(o.models, ["fable", "opus", "sonnet"]);
        // Another runtime, or another project, keeps its own.
        assert_eq!(offer(&s, "p", "codex").unwrap().saved, Choice::default());
        assert_eq!(offer(&s, "q", "claude").unwrap().saved, Choice::default());
        // Back to the defaults forgets it; so does removing the project.
        remember(&s, "p", "claude", &Profile::default()).unwrap();
        assert_eq!(offer(&s, "p", "claude").unwrap().saved, Choice::default());
        remember(&s, "p", "claude", &opus).unwrap();
        forget_project(&s, "p").unwrap();
        assert_eq!(offer(&s, "p", "claude").unwrap().saved, Choice::default());
    }

    #[test]
    fn a_saved_model_no_longer_offered_is_dropped() {
        let (_d, s) = store();
        std::fs::write(
            s.dir().join(FILE),
            r#"{"p":{"claude":{"model":"claude-2","effort":"high"}}}"#,
        )
        .unwrap();
        assert_eq!(offer(&s, "p", "claude").unwrap().saved, Choice::default());
    }
}
