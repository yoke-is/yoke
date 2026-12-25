//! Where each epic deploys: one of its project's previews, the project's own or a named product.
//! An epic with no choice deploys to the project's own preview, the project's usual target. The
//! choices are kept on this Mac in `epic-deploy/<project>.json`, epic id → the preview chosen,
//! with its name then, so a product taken down later is still named rather than quietly dropped.
//! Choices that can't be read are never taken for none: the next choice made in the project sets
//! that file aside as `epic-deploy/<project>.<hash>.unreadable` and starts new ones.

use crate::site_deploy::{self, Listed};
use crate::store::{read_json, write_json, Project, Store};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// A preview an epic can deploy to: its id (`site_deploy`'s preview id) and the name people know
/// it by.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Target {
    pub preview: String,
    pub name: String,
}

/// A project's choices are read, changed and written one at a time.
static WRITING: Mutex<()> = Mutex::new(());

fn file(dir: &Path, project: &str) -> PathBuf {
    dir.join("epic-deploy").join(format!("{project}.json"))
}

/// Where choices that couldn't be read, `bytes`, are kept once new ones replace them. Named by
/// what is in them, so a later file never replaces an earlier one.
fn set_aside(dir: &Path, project: &str, bytes: &[u8]) -> PathBuf {
    let hash = format!("{:x}", Sha256::digest(bytes));
    dir.join("epic-deploy")
        .join(format!("{project}.{}.unreadable", &hash[..12]))
}

/// Every file of `project`'s choices that was set aside.
fn all_set_aside(dir: &Path, project: &str) -> io::Result<Vec<PathBuf>> {
    let files = match std::fs::read_dir(dir.join("epic-deploy")) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        other => other?,
    };
    let mut kept = Vec::new();
    for f in files {
        let f = f?;
        let name = f.file_name().to_string_lossy().into_owned();
        if name.starts_with(&format!("{project}.")) && name.ends_with(".unreadable") {
            kept.push(f.path());
        }
    }
    Ok(kept)
}

/// The previews `project` can deploy an epic to: its own first, then its named products that
/// are up (`site_deploy::named`).
pub fn targets(project: &Project, named: &[Listed]) -> Vec<Target> {
    std::iter::once(Target {
        preview: project.id.clone(),
        name: project.name.clone(),
    })
    .chain(named.iter().map(|l| Target {
        preview: l.id.clone(),
        name: l.product.name.clone(),
    }))
    .collect()
}

/// What a project's epics can deploy to and where each does, for the window.
#[derive(Debug, Serialize, PartialEq)]
pub struct WhereTo {
    pub targets: Vec<Target>,
    pub chosen: BTreeMap<String, Target>,
    /// The file of choices is there but isn't one, so where any epic deploys isn't known.
    pub unreadable: bool,
}

/// Where the epics of project `id` can deploy, and where each does.
pub fn where_to(store: &Store, id: &str) -> io::Result<WhereTo> {
    let p = store.get_project(id)?;
    let targets = targets(&p, &site_deploy::named(store, &p.id)?);
    let (chosen, unreadable) = match chosen(store.dir(), &p.id) {
        Err(e) if e.kind() == io::ErrorKind::InvalidData => (BTreeMap::new(), true),
        other => (other?, false),
    };
    Ok(WhereTo {
        targets,
        chosen,
        unreadable,
    })
}

/// Epic id → the preview chosen for it. Epics not listed deploy to the project's own preview.
pub fn chosen(dir: &Path, project: &str) -> io::Result<BTreeMap<String, Target>> {
    Ok(read_json(&file(dir, project))?.unwrap_or_default())
}

/// A bd id: letters, digits, dots, dashes and underscores.
fn valid_epic(epic: &str) -> bool {
    !epic.is_empty()
        && epic.len() <= 100
        && epic
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
}

/// Choose where `epic` of `project` deploys: one of `targets`, or with `None` the project's own
/// preview again. A preview that isn't one of `targets` is refused, and nothing is written. Over
/// choices that can't be read, it sets their file aside and this choice is the only one.
pub fn choose(
    dir: &Path,
    project: &str,
    epic: &str,
    preview: Option<&str>,
    targets: &[Target],
) -> Result<(), String> {
    if !valid_epic(epic) {
        return Err("That epic's ID couldn't be read.".into());
    }
    let target =
        match preview {
            None => None,
            Some(p) => {
                Some(targets.iter().find(|t| t.preview == p).cloned().ok_or(
                    "That preview isn't one of this project's. Refresh, then choose again.",
                )?)
            }
        };
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut all = match chosen(dir, project) {
        Err(e) if e.kind() == io::ErrorKind::InvalidData => {
            // A copy: until the new choices are written, the file that can't be read has to stay.
            std::fs::read(file(dir, project))
                .and_then(|bytes| std::fs::write(set_aside(dir, project, &bytes), bytes))
                .map_err(|_| "Couldn't set aside the choices that can't be read.")?;
            BTreeMap::new()
        }
        other => other.map_err(|_| "Couldn't read where this project's epics deploy.")?,
    };
    match target {
        // The project's own preview is every epic's usual target, so it isn't kept.
        Some(t) if t.preview != project => {
            all.insert(epic.to_string(), t);
        }
        _ => {
            all.remove(epic);
        }
    }
    write_json(&file(dir, project), &all)
        .map_err(|_| "Couldn't save where this epic deploys.".to_string())
}

/// Forget where a removed project's epics deployed. A project added again starts with none.
pub fn forget_project(dir: &Path, project: &str) -> io::Result<()> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    for kept in std::iter::once(file(dir, project)).chain(all_set_aside(dir, project)?) {
        match std::fs::remove_file(kept) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::site_deploy::Named;

    fn project() -> Project {
        serde_json::from_value(serde_json::json!({
            "id": "p1", "name": "Shop", "folder": "/tmp/shop",
            "kitchen": {"host": "local"}
        }))
        .unwrap()
    }

    fn listed(id: &str, name: &str) -> Listed {
        Listed {
            id: id.into(),
            product: Named {
                name: name.into(),
                folder: "site".into(),
            },
        }
    }

    #[test]
    fn an_epic_deploys_to_the_project_s_own_preview_until_another_is_chosen() {
        let d = tempfile::tempdir().unwrap();
        let all = targets(&project(), &[listed("p1.admin", "Admin")]);
        assert_eq!(
            all,
            vec![
                Target {
                    preview: "p1".into(),
                    name: "Shop".into()
                },
                Target {
                    preview: "p1.admin".into(),
                    name: "Admin".into()
                },
            ]
        );
        assert!(chosen(d.path(), "p1").unwrap().is_empty());
        choose(d.path(), "p1", "yoke-e1", Some("p1.admin"), &all).unwrap();
        choose(d.path(), "p1", "yoke-e2", Some("p1"), &all).unwrap();
        let kept = chosen(d.path(), "p1").unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(
            kept["yoke-e1"],
            Target {
                preview: "p1.admin".into(),
                name: "Admin".into()
            }
        );
        // Another project's epics keep their own.
        assert!(chosen(d.path(), "p2").unwrap().is_empty());
        choose(d.path(), "p1", "yoke-e1", None, &all).unwrap();
        assert!(chosen(d.path(), "p1").unwrap().is_empty());
    }

    #[test]
    fn a_choice_stays_named_after_its_product_is_taken_down() {
        let d = tempfile::tempdir().unwrap();
        let all = targets(&project(), &[listed("p1.admin", "Admin")]);
        choose(d.path(), "p1", "yoke-e1", Some("p1.admin"), &all).unwrap();
        // Taken down, the product is no longer a target, but the epic's choice says what it was.
        assert_eq!(targets(&project(), &[]).len(), 1);
        assert_eq!(chosen(d.path(), "p1").unwrap()["yoke-e1"].name, "Admin");
    }

    #[test]
    fn a_preview_that_isn_t_the_project_s_or_an_unreadable_epic_is_refused() {
        let d = tempfile::tempdir().unwrap();
        let all = targets(&project(), &[]);
        for (epic, preview) in [
            ("yoke-e1", "p2"),
            ("yoke-e1", "p1.gone"),
            ("", "p1"),
            ("../x", "p1"),
        ] {
            assert!(
                choose(d.path(), "p1", epic, Some(preview), &all).is_err(),
                "{epic} {preview}"
            );
        }
        assert!(!file(d.path(), "p1").exists());
    }

    #[test]
    fn a_removed_project_s_epics_forget_their_picks() {
        let d = tempfile::tempdir().unwrap();
        let all = targets(&project(), &[listed("p1.admin", "Admin")]);
        choose(d.path(), "p1", "yoke-e1", Some("p1.admin"), &all).unwrap();
        let other = Target {
            preview: "p2.shop".into(),
            name: "Other".into(),
        };
        choose(
            d.path(),
            "p2",
            "yoke-e1",
            Some("p2.shop"),
            std::slice::from_ref(&other),
        )
        .unwrap();
        forget_project(d.path(), "p1").unwrap();
        assert!(chosen(d.path(), "p1").unwrap().is_empty());
        // Another project's picks stay.
        assert_eq!(chosen(d.path(), "p2").unwrap()["yoke-e1"], other);
        // Forgetting twice, or a project that never picked, is fine.
        forget_project(d.path(), "p1").unwrap();
        forget_project(d.path(), "p3").unwrap();
    }

    #[test]
    fn a_deploy_log_that_can_t_be_read_is_an_error_not_a_product_taken_down() {
        let rig = crate::bridge::tests::Rig::new();
        let store = rig.bridge.store();
        let kitchen = crate::store::KitchenRef {
            host: "local".into(),
            name: "k".into(),
        };
        let p = store
            .add_project("shop", "/Users/test/shop", kitchen)
            .unwrap();
        let read = where_to(store, &p.id).unwrap();
        assert_eq!(read.targets.len(), 1);
        std::fs::write(store.dir().join("deploys.jsonl"), [0xff, 0xfe, b'\n']).unwrap();
        assert!(where_to(store, &p.id).is_err());
    }

    #[test]
    fn choices_that_can_t_be_read_are_said_to_be_and_the_next_choice_starts_new_ones() {
        let rig = crate::bridge::tests::Rig::new();
        let store = rig.bridge.store();
        let kitchen = crate::store::KitchenRef {
            host: "local".into(),
            name: "k".into(),
        };
        let p = store
            .add_project("shop", "/Users/test/shop", kitchen)
            .unwrap();
        let dir = store.dir();
        std::fs::create_dir_all(dir.join("epic-deploy")).unwrap();
        let damaged = "{\"yoke-e1\": ";
        std::fs::write(file(dir, &p.id), damaged).unwrap();
        let read = where_to(store, &p.id).unwrap();
        assert!(read.unreadable && read.chosen.is_empty());
        assert_eq!(read.targets.len(), 1);
        // A refused choice leaves the file where it is.
        assert!(choose(dir, &p.id, "yoke-e1", Some("p9"), &read.targets).is_err());
        assert!(where_to(store, &p.id).unwrap().unreadable);
        // Nor does one that can't be written: the choices are still not known.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let (folder, mode) = (dir.join("epic-deploy"), std::fs::Permissions::from_mode);
            std::fs::write(set_aside(dir, &p.id, damaged.as_bytes()), "").unwrap();
            std::fs::set_permissions(&folder, mode(0o555)).unwrap();
            let refused = choose(dir, &p.id, "yoke-e1", None, &read.targets);
            std::fs::set_permissions(&folder, mode(0o755)).unwrap();
            assert_eq!(
                refused,
                Err("Couldn't save where this epic deploys.".into())
            );
            assert!(where_to(store, &p.id).unwrap().unreadable);
        }
        // Choosing the usual target counts as a choice here too.
        choose(dir, &p.id, "yoke-e1", None, &read.targets).unwrap();
        assert!(!where_to(store, &p.id).unwrap().unreadable);
        // A second damaged file is kept beside the first.
        std::fs::write(file(dir, &p.id), "[]").unwrap();
        choose(dir, &p.id, "yoke-e1", None, &read.targets).unwrap();
        let mut kept: Vec<_> = std::fs::read_dir(dir.join("epic-deploy"))
            .unwrap()
            .map(|f| f.unwrap().path())
            .filter(|f| f.extension().is_some_and(|e| e == "unreadable"))
            .map(|f| std::fs::read_to_string(f).unwrap())
            .collect();
        kept.sort();
        assert_eq!(kept, ["[]", damaged]);
        forget_project(dir, &p.id).unwrap();
        assert_eq!(
            std::fs::read_dir(dir.join("epic-deploy")).unwrap().count(),
            0
        );
    }

    #[test]
    fn a_project_forgotten_without_asking_forgets_its_epics_picks() {
        let rig = crate::bridge::tests::Rig::new();
        let b = &rig.bridge;
        let dir = b.store().dir();
        let kitchen = || crate::store::KitchenRef {
            host: "local".into(),
            name: "k".into(),
        };
        let add = |name: &str| {
            let folder = format!("/Users/test/{name}");
            b.store().add_project(name, &folder, kitchen()).unwrap()
        };
        let (gone, other) = (add("gone"), add("other"));
        for p in [&gone, &other] {
            let admin = format!("{}.admin", p.id);
            let all = targets(p, &[listed(&admin, "Admin")]);
            choose(dir, &p.id, "yoke-e1", Some(&admin), &all).unwrap();
        }
        crate::project_forget::remove_unasked(b, &gone.id).unwrap();
        assert!(!file(dir, &gone.id).exists());
        assert_eq!(chosen(dir, &other.id).unwrap().len(), 1);
    }
}
