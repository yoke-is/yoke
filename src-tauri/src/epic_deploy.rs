//! Where each epic deploys: one of its project's previews, the project's own or a named product.
//! An epic with no choice deploys to the project's own preview, the project's usual target. The
//! choices are kept on this Mac in `epic-deploy/<project>.json`, epic id → the preview chosen,
//! with its name then, so a product taken down later is still named rather than quietly dropped.

use crate::site_deploy::Listed;
use crate::store::{read_json, write_json, Project};
use serde::{Deserialize, Serialize};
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
/// preview again. A preview that isn't one of `targets` is refused, and nothing is written.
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
    let mut all =
        chosen(dir, project).map_err(|_| "Couldn't read where this project's epics deploy.")?;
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
    match std::fs::remove_file(file(dir, project)) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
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
