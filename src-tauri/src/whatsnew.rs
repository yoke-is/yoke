//! "What's new": after an update restarts Yoke, the new version's release notes, shown once.
//! `whats-new.json` in the data dir holds the last version the user saw and the notes saved
//! from `latest.json` just before the restart; GitHub's release body is the fallback.

use serde::{Deserialize, Serialize};
use std::path::Path;

use crate::store::{read_json, write_json, Store};

const FILE: &str = "whats-new.json";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WhatsNew {
    pub version: String,
    pub notes: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct State {
    #[serde(default)]
    seen: Option<String>,
    #[serde(default)]
    saved: Option<WhatsNew>,
}

fn load(dir: &Path) -> State {
    read_json(&dir.join(FILE))
        .ok()
        .flatten()
        .unwrap_or_default()
}

fn change(dir: &Path, f: impl FnOnce(&mut State)) {
    let mut s = load(dir);
    f(&mut s);
    let _ = write_json(&dir.join(FILE), &s);
}

/// Keeps the notes of the update about to be installed, for the first launch after it.
pub fn save(dir: &Path, version: &str, notes: Option<&str>) {
    let saved = notes.filter(|n| !n.trim().is_empty()).map(|n| WhatsNew {
        version: version.into(),
        notes: n.into(),
    });
    change(dir, |s| s.saved = saved);
}

pub fn mark_seen(dir: &Path, version: &str) {
    change(dir, |s| s.seen = Some(version.into()));
}

/// The notes to show for `current`: at launch (`again` false) only if it differs from the last
/// version seen; from the version label (`again` true) always. A fresh install (nothing seen and
/// no projects yet) records its version and shows nothing; so does a version with no notes.
/// A failed lookup records nothing, so the next launch asks again.
pub fn pending(
    dir: &Path,
    current: &str,
    again: bool,
    fetch: impl FnOnce(&str) -> Result<Option<String>, String>,
) -> Option<WhatsNew> {
    let s = load(dir);
    if !again {
        let fresh = s.seen.is_none() && !dir.join("projects.json").exists();
        if fresh || s.seen.as_deref() == Some(current) {
            if fresh {
                mark_seen(dir, current);
            }
            return None;
        }
    }
    let saved = s.saved.filter(|w| w.version == current).map(|w| w.notes);
    let found = match saved {
        Some(n) => Ok(Some(n)),
        None => fetch(current),
    };
    let looked = found.is_ok();
    let notes = found
        .ok()
        .flatten()
        .map(|n| highlights(&n))
        .filter(|n| !n.trim().is_empty());
    if notes.is_none() && looked && !again {
        mark_seen(dir, current);
    }
    notes.map(|notes| WhatsNew {
        version: current.into(),
        notes,
    })
}

/// The "What's new" section of a release body when it has one, else the whole body.
pub fn highlights(body: &str) -> String {
    let mut lines = body
        .lines()
        .skip_while(|l| !l.to_ascii_lowercase().starts_with("## what's new"));
    if lines.next().is_none() {
        return body.trim().to_string();
    }
    lines
        .take_while(|l| !l.starts_with("## "))
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

/// The GitHub release body: none when there is no such release, an error when GitHub
/// couldn't say (offline, rate-limited).
fn github_body(version: &str) -> Result<Option<String>, String> {
    let url = format!("https://api.github.com/repos/yoke-is/yoke/releases/tags/v{version}");
    let agent = ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(15))
        .build();
    let release: serde_json::Value = match agent.get(&url).call() {
        Ok(r) => r.into_json().map_err(|e| e.to_string())?,
        Err(ureq::Error::Status(404, _)) => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    Ok(release["body"].as_str().map(str::to_string))
}

#[tauri::command]
pub async fn whats_new<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    again: bool,
) -> Option<WhatsNew> {
    let current = app.package_info().version.to_string();
    // one-shot: reads this release's notes once
    let found = tauri::async_runtime::spawn_blocking(move || {
        pending(&Store::default_dir(), &current, again, github_body)
    });
    found.await.ok().flatten()
}

#[tauri::command]
pub async fn whats_new_seen(version: String) {
    mark_seen(&Store::default_dir(), &version);
}

#[cfg(test)]
mod tests {
    use super::*;

    const BODY: &str =
        "Intro.\n\n## What's new in v0.2.0\n\n- **Faster.** Much.\n\n## Download\n\nGet it.";
    fn none(_: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    fn upgraded() -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("projects.json"), "{\"projects\":[]}").unwrap();
        mark_seen(d.path(), "0.1.0");
        d
    }

    #[test]
    fn a_fresh_install_records_its_version_and_shows_nothing() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(
            pending(d.path(), "0.2.0", false, |_| panic!(
                "no fetch on a fresh install"
            )),
            None
        );
        assert_eq!(load(d.path()).seen.as_deref(), Some("0.2.0"));
    }

    #[test]
    fn an_upgrade_shows_the_saved_notes_until_dismissed() {
        let d = upgraded();
        save(d.path(), "0.2.0", Some(BODY));
        let shown = pending(d.path(), "0.2.0", false, |_| {
            panic!("saved notes need no fetch")
        });
        assert_eq!(
            shown,
            Some(WhatsNew {
                version: "0.2.0".into(),
                notes: "- **Faster.** Much.".into()
            })
        );
        assert!(
            pending(d.path(), "0.2.0", false, none).is_some(),
            "not dismissed yet: shown again"
        );
        mark_seen(d.path(), "0.2.0");
        assert_eq!(pending(d.path(), "0.2.0", false, |_| panic!("seen")), None);
    }

    #[test]
    fn skipped_versions_show_the_newest_and_github_is_the_fallback() {
        let d = upgraded();
        save(d.path(), "0.1.5", Some("old notes"));
        let shown = pending(d.path(), "0.3.0", false, |v| {
            Ok((v == "0.3.0").then(|| BODY.to_string()))
        });
        assert_eq!(shown.map(|w| w.notes), Some("- **Faster.** Much.".into()));
    }

    #[test]
    fn no_notes_shows_nothing_and_does_not_ask_again() {
        let d = upgraded();
        assert_eq!(pending(d.path(), "0.2.0", false, none), None);
        assert_eq!(load(d.path()).seen.as_deref(), Some("0.2.0"));
    }

    #[test]
    fn a_failed_lookup_shows_nothing_and_asks_again_next_launch() {
        let d = upgraded();
        let offline = |_: &str| Err("offline".to_string());
        assert_eq!(pending(d.path(), "0.2.0", false, offline), None);
        assert_eq!(load(d.path()).seen.as_deref(), Some("0.1.0"));
        let shown = pending(d.path(), "0.2.0", false, |_| Ok(Some(BODY.into())));
        assert_eq!(shown.map(|w| w.notes), Some("- **Faster.** Much.".into()));
    }

    #[test]
    fn the_version_label_reopens_the_current_notes_after_dismissal() {
        let d = upgraded();
        save(d.path(), "0.2.0", Some("Plain notes."));
        mark_seen(d.path(), "0.2.0");
        assert_eq!(
            pending(d.path(), "0.2.0", true, none).map(|w| w.notes),
            Some("Plain notes.".into())
        );
    }

    #[test]
    fn a_body_without_a_whats_new_section_is_kept_whole() {
        assert_eq!(highlights("  - one\n- two\n"), "- one\n- two");
    }
}
