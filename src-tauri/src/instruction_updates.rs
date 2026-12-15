//! Recommended updates to agent instructions, from the weekly scan. The scan writes one JSON
//! file per run into `instruction-updates/` in Yoke's folder; Settings lists each update, and the
//! person accepts or skips it. Nothing is applied until they accept. An accepted update can be
//! undone while the file still holds what it wrote; a skipped one can be brought back.
//!
//! A scan file:
//! `{"updates":[{"target":"default","replace":null,"text":"...","why":"...","source":"https://..."}]}`
//! `target` is `default` (the instructions new agents start with) or the absolute path of an
//! `AGENTS.md` or `CLAUDE.md`. With `replace` set, the update swaps that exact text, which must
//! appear once, for `text`; without it, `text` is added at the end.

use crate::bridge::{BridgeError, Result};
use crate::store::Store;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

const DIR: &str = "instruction-updates";
/// What the person decided, kept beside the folder so a scan can't write over it.
const DECISIONS: &str = "instruction-updates.json";
const FILE_NAMES: &[&str] = &["AGENTS.md", "CLAUDE.md"];

#[derive(Deserialize)]
struct Scan {
    #[serde(default)]
    updates: Vec<Update>,
}

#[derive(Deserialize, Clone)]
struct Update {
    target: String,
    #[serde(default)]
    replace: Option<String>,
    text: String,
    #[serde(default)]
    why: String,
    #[serde(default)]
    source: String,
}

impl Update {
    fn change(&self) -> String {
        format!(
            "{}\u{0}{}",
            self.replace.as_deref().unwrap_or(""),
            self.text
        )
    }

    fn decided<'a>(&self, d: Option<&'a Decision>) -> Option<&'a Decision> {
        d.filter(|d| d.target == self.target && d.change == self.change())
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Pending,
    Accepted,
    Skipped,
}

#[derive(Serialize, Deserialize, Clone)]
struct Decision {
    state: State,
    /// The update it was made on: its target, and `replace` and `text` joined, so a scan file
    /// rewritten in place doesn't hand the decision to a different update.
    target: String,
    change: String,
    /// The file's text before and after an accept, to undo it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    after: Option<String>,
}

/// One update as Settings shows it.
#[derive(Serialize, Debug, PartialEq)]
pub struct UpdateView {
    /// `SCAN#N`: the scan file's name without `.json`, and the update's place in it from 1.
    pub id: String,
    pub scan: String,
    /// Where it goes, in words: "Instructions for new agents" or the file's path.
    pub target: String,
    pub replace: Option<String>,
    pub text: String,
    pub why: String,
    pub source: String,
    pub state: State,
}

/// Every update still waiting, newest scan first, then those decided from the newest scan.
pub fn list(store: &Store) -> Result<Vec<UpdateView>> {
    let decisions = load_decisions(store.dir())?;
    let scans = scans(store.dir());
    let newest = scans.first().map(|(name, _)| name.clone());
    let mut out = Vec::new();
    for (name, scan) in &scans {
        for (i, u) in scan.updates.iter().enumerate() {
            let id = format!("{name}#{}", i + 1);
            let state = u
                .decided(decisions.get(&id))
                .map_or(State::Pending, |d| d.state.clone());
            if state != State::Pending && Some(name) != newest.as_ref() {
                continue;
            }
            out.push(UpdateView {
                target: target_label(&u.target),
                replace: u.replace.clone(),
                text: u.text.clone(),
                why: u.why.clone(),
                source: web_link(&u.source),
                scan: name.clone(),
                id,
                state,
            });
        }
    }
    Ok(out)
}

/// Apply update `id` to its file.
pub fn accept(store: &Store, id: &str) -> Result<Vec<UpdateView>> {
    let _g = store.lock();
    let mut decisions = load_decisions(store.dir())?;
    let u = find(store.dir(), id)?;
    if u.decided(decisions.get(id)).is_some() {
        return Err(already());
    }
    let target = Target::of(&u.target)?;
    let before = target.read(store)?;
    let after = apply(&before, &u, &target)?;
    target.check_project(store)?;
    target.write(store, &after)?;
    decisions.insert(
        id.into(),
        Decision {
            state: State::Accepted,
            target: u.target.clone(),
            change: u.change(),
            before: Some(before.clone()),
            after: Some(after),
        },
    );
    // Unrecorded, the update would show as waiting, and accepting it again would add it twice.
    if let Err(e) = save_decisions(store.dir(), &decisions) {
        target.write(store, &before)?;
        return Err(e);
    }
    crate::report::record(&format!(
        "instructions: accepted update {id} to {}",
        target_label(&u.target)
    ));
    drop(_g);
    list(store)
}

pub fn skip(store: &Store, id: &str) -> Result<Vec<UpdateView>> {
    let _g = store.lock();
    let mut decisions = load_decisions(store.dir())?;
    let u = find(store.dir(), id)?;
    if u.decided(decisions.get(id)).is_some() {
        return Err(already());
    }
    decisions.insert(
        id.into(),
        Decision {
            state: State::Skipped,
            target: u.target.clone(),
            change: u.change(),
            before: None,
            after: None,
        },
    );
    save_decisions(store.dir(), &decisions)?;
    drop(_g);
    list(store)
}

/// Put update `id` back to waiting: an accepted one gets its file's earlier text back, as long
/// as nothing changed the file since.
pub fn undo(store: &Store, id: &str) -> Result<Vec<UpdateView>> {
    let _g = store.lock();
    let mut decisions = load_decisions(store.dir())?;
    let Some(d) = decisions.get(id).cloned() else {
        return Err(BridgeError::Invalid(
            "That update is already waiting for you.".into(),
        ));
    };
    if d.state == State::Accepted {
        let target = Target::of(&d.target)?;
        let (Some(before), Some(after)) = (d.before, d.after) else {
            return Err(BridgeError::Store(format!("no earlier text kept for {id}")));
        };
        if target.read(store)? != after {
            return Err(BridgeError::Invalid(format!(
                "{} changed after this update was applied, so Yoke won't put back its earlier text. Edit it yourself to undo the update.",
                target_label(&d.target)
            )));
        }
        target.write(store, &before)?;
        decisions.remove(id);
        // Unrecorded, the update would still show as accepted with an undo that can't work.
        if let Err(e) = save_decisions(store.dir(), &decisions) {
            target.write(store, &after)?;
            return Err(e);
        }
        crate::report::record(&format!(
            "instructions: undid update {id} to {}",
            target_label(&d.target)
        ));
    } else {
        decisions.remove(id);
        save_decisions(store.dir(), &decisions)?;
    }
    drop(_g);
    list(store)
}

fn already() -> BridgeError {
    BridgeError::Invalid(
        "You already decided on that update. Undo it first to change your mind.".into(),
    )
}

enum Target {
    Default,
    File(PathBuf),
}

impl Target {
    /// Where an update may go: the default, or an existing AGENTS.md or CLAUDE.md, so a scan can't
    /// have Yoke write anywhere else.
    fn of(target: &str) -> Result<Target> {
        if target == "default" {
            return Ok(Target::Default);
        }
        let path = Path::new(target);
        let named = path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| FILE_NAMES.contains(&n));
        if !path.is_absolute() || !named {
            return Err(BridgeError::Invalid(format!(
                "Yoke applies updates only to the instructions for new agents or to an AGENTS.md or CLAUDE.md, not {target}."
            )));
        }
        // A link (CLAUDE.md -> AGENTS.md) is written through, as long as it ends at one of the two.
        let real = fs::canonicalize(path).map_err(|_| {
            BridgeError::Invalid(format!("{} isn't there anymore.", target_label(target)))
        })?;
        let real_named = real
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| FILE_NAMES.contains(&n));
        if !real_named || !real.is_file() {
            return Err(BridgeError::Invalid(format!(
                "{} leads to a file that isn't an AGENTS.md or CLAUDE.md, so Yoke won't write to it.",
                target_label(target)
            )));
        }
        Ok(Target::File(real))
    }

    fn check_project(&self, store: &Store) -> Result<()> {
        let Target::File(path) = self else {
            return Ok(());
        };
        let projects = store
            .load_projects()
            .map_err(|_| {
                BridgeError::Invalid(
                    "Could not check the registered projects. Reopen Yoke and try again.".into(),
                )
            })?
            .unwrap_or_default();
        let unchanged = fs::canonicalize(path).is_ok_and(|real| real == *path);
        let known = projects
            .iter()
            .filter(|project| project.is_local())
            .any(|project| {
                fs::canonicalize(&project.folder).is_ok_and(|root| path.starts_with(root))
            });
        if unchanged && known {
            return Ok(());
        }
        Err(BridgeError::Invalid("This instructions file is no longer inside a registered project on this Mac. Nothing was changed.".into()))
    }

    fn read(&self, store: &Store) -> Result<String> {
        match self {
            Target::Default => crate::instructions::default_text(store),
            Target::File(p) => Ok(fs::read_to_string(p)?),
        }
    }

    fn write(&self, store: &Store, text: &str) -> Result<()> {
        match self {
            Target::Default => crate::instructions::set_default(store, text),
            Target::File(p) => write_atomic(p, text),
        }
    }
}

fn apply(before: &str, u: &Update, target: &Target) -> Result<String> {
    let text = u.text.trim();
    if text.is_empty() {
        return Err(BridgeError::Invalid(
            "This update has no text to add.".into(),
        ));
    }
    match u.replace.as_deref().filter(|r| !r.trim().is_empty()) {
        None => Ok(format!("{}\n\n{text}\n", before.trim_end())),
        Some(old) => {
            let old = old.trim();
            if before.matches(old).count() != 1 {
                let place = match target {
                    Target::Default => "the instructions for new agents".to_string(),
                    Target::File(p) => p.display().to_string(),
                };
                return Err(BridgeError::Invalid(format!(
                    "The text this update replaces isn't in {place} exactly once anymore, so Yoke can't tell where it goes. Skip it, or make the change yourself."
                )));
            }
            Ok(before.replacen(old, text, 1))
        }
    }
}

fn target_label(target: &str) -> String {
    if target == "default" {
        return "Instructions for new agents".into();
    }
    match std::env::var("HOME") {
        Ok(home) if !home.is_empty() => match target.strip_prefix(&home) {
            Some(rest) if rest.starts_with('/') => format!("~{rest}"),
            _ => target.into(),
        },
        _ => target.into(),
    }
}

/// The scan files that parse, newest first (their names sort by date). One that doesn't parse
/// is logged and left out, so a bad scan can't hide the others.
fn scans(dir: &Path) -> Vec<(String, Scan)> {
    let Ok(entries) = fs::read_dir(dir.join(DIR)) else {
        return Vec::new();
    };
    let mut out: Vec<(String, Scan)> = entries
        .flatten()
        .filter_map(|e| {
            let path = e.path();
            let name = path
                .file_name()?
                .to_str()?
                .strip_suffix(".json")?
                .to_string();
            if name.starts_with('.') {
                return None;
            }
            let parsed = fs::read_to_string(&path)
                .map_err(|e| e.to_string())
                .and_then(|t| serde_json::from_str::<Scan>(&t).map_err(|e| e.to_string()));
            match parsed {
                Ok(scan) => Some((name, scan)),
                Err(e) => {
                    crate::report::record(&format!(
                        "instructions: skipped unreadable scan {name}.json: {e}"
                    ));
                    None
                }
            }
        })
        .collect();
    out.sort_by(|a, b| b.0.cmp(&a.0));
    out
}

fn find(dir: &Path, id: &str) -> Result<Update> {
    let gone = || BridgeError::Invalid("That update isn't in Yoke's list anymore.".into());
    let (name, n) = id.rsplit_once('#').ok_or_else(gone)?;
    let n: usize = n.parse().map_err(|_| gone())?;
    scans(dir)
        .into_iter()
        .find(|(s, _)| s == name)
        .and_then(|(_, scan)| scan.updates.get(n.checked_sub(1)?).cloned())
        .ok_or_else(gone)
}

fn load_decisions(dir: &Path) -> Result<BTreeMap<String, Decision>> {
    match fs::read_to_string(dir.join(DECISIONS)) {
        Ok(t) => {
            serde_json::from_str(&t).map_err(|e| BridgeError::Store(format!("{DECISIONS}: {e}")))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(e) => Err(e.into()),
    }
}

fn save_decisions(dir: &Path, d: &BTreeMap<String, Decision>) -> Result<()> {
    fs::create_dir_all(dir)?;
    let text = serde_json::to_string_pretty(d).map_err(|e| BridgeError::Store(e.to_string()))?;
    write_atomic(&dir.join(DECISIONS), &text)
}

fn write_atomic(path: &Path, text: &str) -> Result<()> {
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".yoke-tmp");
    let tmp = PathBuf::from(tmp);
    let written = fs::write(&tmp, text)
        .and_then(|_| match fs::metadata(path) {
            Ok(m) => fs::set_permissions(&tmp, m.permissions()),
            Err(_) => Ok(()),
        })
        .and_then(|_| fs::rename(&tmp, path));
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    Ok(written?)
}

/// A source shown as a link only when it's a web address.
fn web_link(source: &str) -> String {
    let s = source.trim();
    if s.starts_with("https://") || s.starts_with("http://") {
        s.into()
    } else {
        String::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::instructions::{default_text, set_default, SEED};

    struct Rig {
        dir: tempfile::TempDir,
        store: Store,
    }

    fn rig() -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().join("support"));
        fs::create_dir_all(store.dir().join(DIR)).unwrap();
        fs::create_dir_all(dir.path().join("repo")).unwrap();
        fs::write(
            store.dir().join("projects.json"),
            serde_json::json!({"projects":[{
                "id":"test", "name":"Test", "folder":dir.path().join("repo"),
                "kitchen":{"host":"local","name":""}
            }]})
            .to_string(),
        )
        .unwrap();
        Rig { dir, store }
    }

    impl Rig {
        fn scan(&self, name: &str, json: serde_json::Value) {
            fs::write(
                self.store.dir().join(DIR).join(format!("{name}.json")),
                json.to_string(),
            )
            .unwrap();
        }
        fn repo_file(&self, name: &str, text: &str) -> String {
            let p = self.dir.path().join("repo").join(name);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, text).unwrap();
            p.display().to_string()
        }
    }

    fn states(v: &[UpdateView]) -> Vec<(String, State)> {
        v.iter().map(|u| (u.id.clone(), u.state.clone())).collect()
    }

    #[test]
    fn nothing_is_applied_until_accepted_and_an_accept_adds_to_the_default() {
        let r = rig();
        r.scan(
            "2026-12-14",
            serde_json::json!({"updates":[
                {"target":"default","text":"Fix a stale command you hit.","why":"w","source":"https://a"},
                {"target":"default","text":"Second.","why":"w2","source":"https://b"}
            ]}),
        );
        let listed = list(&r.store).unwrap();
        assert_eq!(
            states(&listed),
            [
                ("2026-12-14#1".into(), State::Pending),
                ("2026-12-14#2".into(), State::Pending)
            ]
        );
        assert_eq!(listed[0].target, "Instructions for new agents");
        assert_eq!(listed[0].source, "https://a");
        assert_eq!(default_text(&r.store).unwrap(), SEED);

        let after = accept(&r.store, "2026-12-14#1").unwrap();
        assert_eq!(after[0].state, State::Accepted);
        assert_eq!(
            default_text(&r.store).unwrap(),
            format!("{}\n\nFix a stale command you hit.\n", SEED.trim_end())
        );
        assert!(accept(&r.store, "2026-12-14#1")
            .unwrap_err()
            .to_string()
            .contains("already decided"));
    }

    #[test]
    fn acceptance_rechecks_the_project_after_a_proposal_is_published() {
        let r = rig();
        let path = r.repo_file("AGENTS.md", "Original.");
        r.scan(
            "s1",
            serde_json::json!({"updates":[{"target":path,"text":"Added."}]}),
        );
        fs::write(r.store.dir().join("projects.json"), r#"{"projects":[]}"#).unwrap();
        let error = accept(&r.store, "s1#1").unwrap_err().to_string();
        assert!(error.contains("registered project"), "{error}");
        assert_eq!(fs::read_to_string(path).unwrap(), "Original.");
    }

    #[test]
    fn a_replace_swaps_text_that_appears_once_and_refuses_otherwise() {
        let r = rig();
        let path = r.repo_file("AGENTS.md", "# Yoke\nCI wins.\nMore.\n");
        set_default(&r.store, "Same.\nSame.\n").unwrap();
        r.scan(
            "s1",
            serde_json::json!({"updates":[
                {"target": path, "replace":"CI wins.", "text":"CI wins; fix this file in the same PR."},
                {"target":"default", "replace":"Same.", "text":"Other."},
                {"target": path, "replace":"Not there.", "text":"x"}
            ]}),
        );
        accept(&r.store, "s1#1").unwrap();
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "# Yoke\nCI wins; fix this file in the same PR.\nMore.\n"
        );
        for id in ["s1#2", "s1#3"] {
            let e = accept(&r.store, id).unwrap_err().to_string();
            assert!(e.contains("exactly once"), "{id}: {e}");
        }
        assert_eq!(default_text(&r.store).unwrap(), "Same.\nSame.\n");
        let left = states(&list(&r.store).unwrap());
        assert_eq!(left[1].1, State::Pending);
        assert_eq!(left[2].1, State::Pending);
    }

    #[test]
    fn undo_restores_the_earlier_text_unless_the_file_changed_since() {
        let r = rig();
        let path = r.repo_file("CLAUDE.md", "Start.\n");
        r.scan(
            "s1",
            serde_json::json!({"updates":[
                {"target": path, "text":"Added."},
                {"target":"default", "text":"Also."}
            ]}),
        );
        accept(&r.store, "s1#1").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "Start.\n\nAdded.\n");
        let v = undo(&r.store, "s1#1").unwrap();
        assert_eq!(v[0].state, State::Pending);
        assert_eq!(fs::read_to_string(&path).unwrap(), "Start.\n");

        accept(&r.store, "s1#2").unwrap();
        set_default(&r.store, "Edited by hand.").unwrap();
        let e = undo(&r.store, "s1#2").unwrap_err().to_string();
        assert!(e.contains("changed after"), "{e}");
        assert_eq!(default_text(&r.store).unwrap(), "Edited by hand.\n");
        assert_eq!(list(&r.store).unwrap()[1].state, State::Accepted);
    }

    #[test]
    fn a_skip_changes_no_file_and_can_be_brought_back() {
        let r = rig();
        r.scan(
            "s1",
            serde_json::json!({"updates":[{"target":"default","text":"T."}]}),
        );
        assert_eq!(skip(&r.store, "s1#1").unwrap()[0].state, State::Skipped);
        assert_eq!(default_text(&r.store).unwrap(), SEED);
        assert_eq!(undo(&r.store, "s1#1").unwrap()[0].state, State::Pending);
    }

    #[test]
    fn only_the_default_or_an_existing_agents_or_claude_file_is_written() {
        let r = rig();
        let other = r.repo_file("README.md", "Keep.\n");
        let missing = r.dir.path().join("gone").join("AGENTS.md");
        r.scan(
            "s1",
            serde_json::json!({"updates":[
                {"target": other, "text":"x"},
                {"target": "AGENTS.md", "text":"x"},
                {"target": missing, "text":"x"}
            ]}),
        );
        for (id, says) in [
            ("s1#1", "only to the instructions"),
            ("s1#2", "only to the instructions"),
            ("s1#3", "isn't there anymore"),
        ] {
            let e = accept(&r.store, id).unwrap_err().to_string();
            assert!(e.contains(says), "{id}: {e}");
        }
        assert_eq!(fs::read_to_string(&other).unwrap(), "Keep.\n");
        assert!(!missing.exists());
    }

    #[test]
    fn older_scans_show_only_what_still_waits_and_a_bad_scan_hides_nothing_else() {
        let r = rig();
        r.scan(
            "2026-12-07",
            serde_json::json!({"updates":[{"target":"default","text":"a"},{"target":"default","text":"b"}]}),
        );
        r.scan(
            "2026-12-14",
            serde_json::json!({"updates":[{"target":"default","text":"c"}]}),
        );
        fs::write(r.store.dir().join(DIR).join("2026-12-15.json"), "not json").unwrap();
        skip(&r.store, "2026-12-07#1").unwrap();
        skip(&r.store, "2026-12-14#1").unwrap();
        assert_eq!(
            states(&list(&r.store).unwrap()),
            [
                ("2026-12-14#1".into(), State::Skipped),
                ("2026-12-07#2".into(), State::Pending)
            ]
        );
        assert!(accept(&r.store, "2026-12-15#1")
            .unwrap_err()
            .to_string()
            .contains("isn't in Yoke's list"));
    }
    #[test]
    fn undo_works_from_what_was_kept_even_when_the_scan_is_gone_or_rewritten() {
        let r = rig();
        let path = r.repo_file("AGENTS.md", "A.\n");
        r.scan(
            "s1",
            serde_json::json!({"updates":[{"target": path, "text":"B."}]}),
        );
        accept(&r.store, "s1#1").unwrap();
        r.scan(
            "s1",
            serde_json::json!({"updates":[{"target":"default", "text":"Other."}]}),
        );
        assert_eq!(list(&r.store).unwrap()[0].state, State::Pending);
        fs::remove_file(r.store.dir().join(DIR).join("s1.json")).unwrap();
        undo(&r.store, "s1#1").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "A.\n");
    }

    #[test]
    fn an_accept_that_cant_be_recorded_puts_the_file_back() {
        let r = rig();
        let path = r.repo_file("AGENTS.md", "A.\n");
        r.scan(
            "s1",
            serde_json::json!({"updates":[{"target": path, "text":"B."}]}),
        );
        // A folder where the decisions file's temporary copy goes makes saving it fail.
        fs::create_dir_all(
            r.store
                .dir()
                .join(format!("{DECISIONS}.yoke-tmp"))
                .join("x"),
        )
        .unwrap();
        assert!(accept(&r.store, "s1#1").is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "A.\n");
    }

    #[cfg(unix)]
    #[test]
    fn a_link_is_written_through_only_when_it_ends_at_an_instructions_file() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let r = rig();
        let agents = r.repo_file("AGENTS.md", "A.\n");
        fs::set_permissions(&agents, fs::Permissions::from_mode(0o640)).unwrap();
        let readme = r.repo_file("README.md", "R.\n");
        let claude = r.dir.path().join("repo").join("CLAUDE.md");
        symlink(&agents, &claude).unwrap();
        let other = r.dir.path().join("other").join("CLAUDE.md");
        fs::create_dir_all(other.parent().unwrap()).unwrap();
        symlink(&readme, &other).unwrap();
        r.scan(
            "s1",
            serde_json::json!({"updates":[{"target": claude, "text":"B."},{"target": other, "text":"x"}]}),
        );
        accept(&r.store, "s1#1").unwrap();
        assert!(fs::symlink_metadata(&claude)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(fs::read_to_string(&agents).unwrap(), "A.\n\nB.\n");
        assert_eq!(
            fs::metadata(&agents).unwrap().permissions().mode() & 0o777,
            0o640
        );
        let e = accept(&r.store, "s1#2").unwrap_err().to_string();
        assert!(e.contains("won't write to it"), "{e}");
        assert_eq!(fs::read_to_string(&readme).unwrap(), "R.\n");
    }

    #[test]
    fn only_a_web_address_is_offered_as_the_source() {
        let r = rig();
        r.scan(
            "s1",
            serde_json::json!({"updates":[
                {"target":"default","text":"a","source":"javascript:alert(1)"},
                {"target":"default","text":"b","source":" https://ok.example/x "}
            ]}),
        );
        let v = list(&r.store).unwrap();
        assert_eq!(v[0].source, "");
        assert_eq!(v[1].source, "https://ok.example/x");
    }

    #[test]
    fn an_undo_that_cant_be_recorded_leaves_the_update_applied() {
        let r = rig();
        let path = r.repo_file("AGENTS.md", "A.\n");
        r.scan(
            "s1",
            serde_json::json!({"updates":[{"target": path, "text":"B."}]}),
        );
        accept(&r.store, "s1#1").unwrap();
        let tmp = r.store.dir().join(format!("{DECISIONS}.yoke-tmp"));
        fs::create_dir_all(tmp.join("x")).unwrap();
        assert!(undo(&r.store, "s1#1").is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "A.\n\nB.\n");
        fs::remove_dir_all(&tmp).unwrap();
        undo(&r.store, "s1#1").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "A.\n");
        assert!(!r
            .dir
            .path()
            .join("repo")
            .join("AGENTS.md.yoke-tmp")
            .exists());
    }
}
