//! One kitchen per project: whether a project still shares one, moving it to its own
//! ("give this project its own team"), and undoing what was done, from the project
//! action log.

use crate::bridge::{BridgeError, KitchenBridge, KitchenInfo, Result};
use crate::store::{self, ActionKind, KitchenRef, Project, ProjectAction, LOCAL};
use std::path::PathBuf;

/// Whether `p` shares its kitchen, so its Concierge also answers for other work: another
/// project uses the same kitchen, or the kitchen runs in another folder. The first
/// project is the concierge (see `bridge::scope_of`) and keeps the kitchen it has. Only
/// projects on this Mac, with a folder, can be moved.
pub fn shares_kitchen(p: &Project, projects: &[Project], kitchens: &[KitchenInfo]) -> bool {
    if !p.is_local() || p.folder.is_empty() || p.kitchen.name.is_empty() {
        return false;
    }
    if projects.first().is_none_or(|c| c.id == p.id) {
        return false;
    }
    let same = projects
        .iter()
        .any(|o| o.id != p.id && o.kitchen == p.kitchen);
    let canon = |s: &str| std::fs::canonicalize(s).unwrap_or_else(|_| PathBuf::from(s));
    let elsewhere = kitchens.iter().any(|k| {
        k.name == p.kitchen.name
            && k.cwd
                .as_deref()
                .is_some_and(|c| canon(c) != canon(&p.folder))
    });
    same || elsewhere
}

/// Whether to offer "give this project its own team" for project `id`.
pub fn offer(b: &KitchenBridge, id: &str) -> Result<bool> {
    let projects = b.store().load_projects()?.unwrap_or_default();
    let Some(p) = projects.iter().find(|p| p.id == id) else {
        return Ok(false);
    };
    // Kitchens that can't be listed only lose the "runs in another folder" signal.
    let kitchens = b.list_kitchens(LOCAL).unwrap_or_default();
    Ok(shares_kitchen(p, &projects, &kitchens))
}

/// Move project `id` to its own kitchen: the one running in its folder, or a new one
/// there, with beads if the folder has none. Logged, so it can be undone.
pub fn give_own_team(b: &KitchenBridge, id: &str) -> Result<ProjectAction> {
    let projects = b.store().load_projects()?.unwrap_or_default();
    let p = projects
        .iter()
        .find(|p| p.id == id)
        .cloned()
        .ok_or_else(|| BridgeError::Invalid("that project isn't in Yoke".into()))?;
    let kitchens = b.list_kitchens(LOCAL).unwrap_or_default();
    if !shares_kitchen(&p, &projects, &kitchens) {
        return Err(BridgeError::Invalid(format!(
            "{} already has its own team.",
            p.name
        )));
    }
    let k = crate::setup::ensure_kitchen(b, &p.folder)?;
    if k.name == p.kitchen.name {
        return Err(BridgeError::Invalid(format!(
            "{} already has its own team.",
            p.name
        )));
    }
    if let Some(o) = projects
        .iter()
        .find(|o| o.id != p.id && o.kitchen.host == LOCAL && o.kitchen.name == k.name)
    {
        return Err(BridgeError::Invalid(format!(
            "The Concierge in {}'s folder already answers for {}.",
            p.name, o.name
        )));
    }
    let after = KitchenRef {
        host: LOCAL.into(),
        name: k.name.clone(),
    };
    let after_ref = after.clone();
    let moved = b
        .store()
        .modify_project(id, |x| x.kitchen = after.clone())?;
    let beads = crate::setup::ensure_beads(b, &moved);
    let summary = format!(
        "Gave {} its own Concierge, started in {}{}. Before, it shared {}'s.",
        p.name,
        p.folder,
        beads.words(),
        sharer(&p, &projects)
    );
    // Logged, or not done: a move with no Undo is put back.
    log(
        b,
        &p.id,
        ActionKind::OwnTeam,
        summary,
        Some(p.kitchen.clone()),
        after,
    )
    // Only the routing is put back, and only while it is still this move's: the new
    // kitchen keeps running and the folder's beads stay, as the confirm said.
    .inspect_err(|_| {
        if let Err(e) = b.store().modify_project(id, |x| {
            if x.kitchen == after_ref {
                x.kitchen = p.kitchen.clone();
            } else {
                eprintln!("yoke: left {} as is: it changed during the move", p.name);
            }
        }) {
            eprintln!("yoke: putting {} back after a failed log: {e}", p.name);
        }
    })
}

/// Undo logged action `action`: an own team points back at the kitchen before; an
/// add forgets the project. Neither stops a kitchen or touches the folder or beads.
pub fn undo(b: &KitchenBridge, action: &str) -> Result<ProjectAction> {
    let a = b
        .store()
        .actions()?
        .into_iter()
        .find(|a| a.id == action)
        .ok_or_else(|| BridgeError::Invalid("there's nothing to undo".into()))?;
    if a.undone {
        return Err(BridgeError::Invalid("that was already undone".into()));
    }
    // Claimed first, so a second Undo is refused; handed back if this one doesn't apply.
    let claimed = b.store().mark_undone(&a.id).map_err(|e| match e.kind() {
        std::io::ErrorKind::InvalidInput => BridgeError::Invalid("that was already undone".into()),
        _ => e.into(),
    })?;
    let applied = apply_undo(b, &a);
    if applied.is_err() {
        if let Err(e) = b.store().reopen(&a.id) {
            eprintln!("yoke: reopening undo {}: {e}", a.id);
        }
    }
    applied.map(|()| claimed)
}

fn apply_undo(b: &KitchenBridge, a: &ProjectAction) -> Result<()> {
    let now = b.store().get_project(&a.project).ok();
    // Undo only what is still as the action left it.
    if now.as_ref().map(|p| &p.kitchen) != Some(&a.after) {
        return Err(BridgeError::Invalid(
            "the project has changed since, so this can't be undone".into(),
        ));
    }
    match (&a.kind, &a.before) {
        (ActionKind::OwnTeam, Some(before)) => {
            b.store()
                .modify_project(&a.project, |p| p.kitchen = before.clone())?;
        }
        (ActionKind::Added, _) => b.store().remove_project(&a.project)?,
        (ActionKind::OwnTeam, None) => {
            return Err(BridgeError::Invalid("there's nothing to undo".into()))
        }
    }
    Ok(())
}

/// The latest action on project `id`, while it can be undone and its Undo wasn't
/// closed. Only the latest: an earlier action is never offered in its place.
pub fn last_undoable(b: &KitchenBridge, id: &str) -> Result<Option<ProjectAction>> {
    Ok(b.store()
        .actions()?
        .into_iter()
        .rev()
        .find(|a| a.project == id)
        .filter(|a| !a.undone && !a.dismissed))
}

/// Close an action's Undo for good. The action stays in the log.
pub fn dismiss(b: &KitchenBridge, action: &str) -> Result<()> {
    Ok(b.store().dismiss(action)?)
}

pub(crate) fn log(
    b: &KitchenBridge,
    project: &str,
    kind: ActionKind,
    summary: String,
    before: Option<KitchenRef>,
    after: KitchenRef,
) -> Result<ProjectAction> {
    let a = ProjectAction {
        id: store::new_id(),
        at: crate::chat::now_ms(),
        project: project.to_string(),
        kind,
        summary,
        before,
        after,
        undone: false,
        dismissed: false,
    };
    b.store().log_action(&a)?;
    Ok(a)
}

/// The project `p` shared its kitchen with, as the person knows it.
fn sharer(p: &Project, projects: &[Project]) -> String {
    projects
        .iter()
        .find(|o| o.id != p.id && o.kitchen == p.kitchen)
        .map_or_else(|| p.kitchen.name.clone(), |o| o.name.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;

    fn proj(id: &str, host: &str, kitchen: &str, folder: &str) -> Project {
        Project {
            id: id.into(),
            name: id.to_uppercase(),
            folder: folder.into(),
            kitchen: KitchenRef {
                host: host.into(),
                name: kitchen.into(),
            },
            chief: String::new(),
            subtitle: String::new(),
            remote_agent: None,
        }
    }

    fn kitchen(name: &str, cwd: &str) -> KitchenInfo {
        KitchenInfo {
            id: name.into(),
            name: name.into(),
            cwd: Some(cwd.into()),
            running: true,
        }
    }

    #[test]
    fn a_project_shares_when_another_uses_its_kitchen_or_it_runs_elsewhere() {
        let all = [
            proj("yoke", LOCAL, "yoke", "/y"),
            proj("drodio", LOCAL, "yoke", "/d"),
            proj("site", LOCAL, "site", "/s"),
            proj("stray", LOCAL, "other", "/t"),
            proj("imac", "imac", "yoke", "/i"),
            proj("unknown", LOCAL, "", "/u"),
        ];
        let ks = [
            kitchen("yoke", "/y"),
            kitchen("site", "/s"),
            kitchen("other", "/o"),
        ];
        let shares: Vec<&str> = all
            .iter()
            .filter(|p| shares_kitchen(p, &all, &ks))
            .map(|p| p.id.as_str())
            .collect();
        // The concierge keeps its kitchen; another Mac's and undiscovered ones aren't moved.
        assert_eq!(shares, ["drodio", "stray"]);
    }

    fn rig_with(projects: &[Project]) -> Rig {
        let rig = Rig::new();
        rig.bridge.store().save_projects(projects).unwrap();
        rig
    }

    #[test]
    fn giving_a_project_its_own_team_moves_only_it_and_undo_moves_it_back() {
        // The rig's `kitchen ls` has kitchen "chef" running in /work/chef.
        let rig = rig_with(&[
            proj("yoke", LOCAL, "yoke", "/y"),
            proj("drodio", LOCAL, "yoke", "/work/chef"),
        ]);
        assert!(offer(&rig.bridge, "drodio").unwrap());
        assert!(!offer(&rig.bridge, "yoke").unwrap());

        let a = give_own_team(&rig.bridge, "drodio").unwrap();
        assert_eq!(a.kind, ActionKind::OwnTeam);
        assert_eq!(a.before.as_ref().unwrap().name, "yoke");
        assert_eq!(a.after.name, "chef");
        assert!(
            a.summary
                .starts_with("Gave DRODIO its own Concierge, started in /work/chef")
                && a.summary.ends_with("Before, it shared YOKE's."),
            "{}",
            a.summary
        );
        let store = rig.bridge.store();
        assert_eq!(store.get_project("drodio").unwrap().kitchen.name, "chef");
        assert_eq!(store.get_project("yoke").unwrap().kitchen.name, "yoke");
        assert!(!offer(&rig.bridge, "drodio").unwrap());
        assert!(matches!(
            give_own_team(&rig.bridge, "drodio"),
            Err(BridgeError::Invalid(_))
        ));
        assert_eq!(
            last_undoable(&rig.bridge, "drodio").unwrap(),
            Some(a.clone())
        );

        let undone = undo(&rig.bridge, &a.id).unwrap();
        assert!(undone.undone);
        assert_eq!(store.get_project("drodio").unwrap().kitchen.name, "yoke");
        assert_eq!(last_undoable(&rig.bridge, "drodio").unwrap(), None);
        let again = undo(&rig.bridge, &a.id).unwrap_err().to_string();
        assert!(again.contains("already undone"), "{again}");
        let unknown = undo(&rig.bridge, "nope").unwrap_err().to_string();
        assert!(unknown.contains("there's nothing to undo"), "{unknown}");
    }

    #[test]
    fn undo_refuses_when_the_project_changed_since() {
        let rig = rig_with(&[
            proj("yoke", LOCAL, "yoke", "/y"),
            proj("drodio", LOCAL, "yoke", "/work/chef"),
        ]);
        let a = give_own_team(&rig.bridge, "drodio").unwrap();
        rig.bridge
            .store()
            .modify_project("drodio", |p| p.kitchen.name = "later".into())
            .unwrap();
        assert!(matches!(
            undo(&rig.bridge, &a.id),
            Err(BridgeError::Invalid(_))
        ));
        assert_eq!(
            rig.bridge
                .store()
                .get_project("drodio")
                .unwrap()
                .kitchen
                .name,
            "later"
        );
    }

    #[test]
    fn a_move_that_cant_be_logged_is_put_back() {
        let rig = rig_with(&[
            proj("yoke", LOCAL, "yoke", "/y"),
            proj("drodio", LOCAL, "yoke", "/work/chef"),
        ]);
        // A folder where the log file should be: the write fails.
        std::fs::create_dir_all(rig.bridge.store().dir().join("project-actions.json")).unwrap();
        assert!(give_own_team(&rig.bridge, "drodio").is_err());
        assert_eq!(
            rig.bridge
                .store()
                .get_project("drodio")
                .unwrap()
                .kitchen
                .name,
            "yoke"
        );
    }

    #[test]
    fn a_kitchen_another_project_has_is_not_shared_again() {
        let rig = rig_with(&[
            proj("yoke", LOCAL, "yoke", "/y"),
            proj("drodio", LOCAL, "yoke", "/work/chef"),
            proj("chef", LOCAL, "chef", "/elsewhere"),
        ]);
        let e = give_own_team(&rig.bridge, "drodio").unwrap_err();
        assert!(e.to_string().contains("already answers for CHEF"), "{e}");
        assert_eq!(
            rig.bridge
                .store()
                .get_project("drodio")
                .unwrap()
                .kitchen
                .name,
            "yoke"
        );
    }

    #[test]
    fn an_undo_that_cant_apply_stays_undoable() {
        let rig = rig_with(&[
            proj("yoke", LOCAL, "yoke", "/y"),
            proj("drodio", LOCAL, "yoke", "/work/chef"),
        ]);
        let a = give_own_team(&rig.bridge, "drodio").unwrap();
        rig.bridge
            .store()
            .modify_project("drodio", |p| p.kitchen.name = "later".into())
            .unwrap();
        assert!(undo(&rig.bridge, &a.id).is_err());
        assert_eq!(
            last_undoable(&rig.bridge, "drodio").unwrap().unwrap().id,
            a.id
        );
    }

    #[test]
    fn an_add_whose_log_cant_be_written_is_refused_and_not_kept() {
        let rig = rig_with(&[proj("yoke", LOCAL, "yoke", "/y")]);
        std::fs::create_dir_all(rig.bridge.store().dir().join("project-actions.json")).unwrap();
        let e = crate::setup::open_named(&rig.bridge, "/work/chef", "Chef").unwrap_err();
        let shown = e.to_string();
        assert!(shown.contains("Chef wasn't added"), "{shown}");
        assert!(
            !shown.contains("project-actions") && !shown.contains("os error"),
            "no raw error: {shown}"
        );
        let left = rig.bridge.store().load_projects().unwrap().unwrap();
        assert_eq!(
            left.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            ["yoke"]
        );
        // The kitchen it started stays: nothing is stopped as a rollback.
        assert!(
            !rig.calls()
                .iter()
                .any(|c| c.iter().any(|a| a == "close" || a == "stop")),
            "{:?}",
            rig.calls()
        );
    }

    #[test]
    fn only_the_latest_action_is_offered_and_a_dismissed_one_stays_hidden() {
        let rig = rig_with(&[proj("yoke", LOCAL, "yoke", "/y")]);
        let p = crate::setup::open_named(&rig.bridge, "/work/chef", "Chef").unwrap();
        let added = last_undoable(&rig.bridge, &p.id).unwrap().unwrap();
        dismiss(&rig.bridge, &added.id).unwrap();
        assert_eq!(last_undoable(&rig.bridge, &p.id).unwrap(), None);
        // Read again from disk, as after a restart: still dismissed.
        let again = crate::store::Store::new(rig.bridge.store().dir().to_path_buf());
        assert!(again.actions().unwrap()[0].dismissed);

        let rig = rig_with(&[
            proj("yoke", LOCAL, "yoke", "/y"),
            proj("drodio", LOCAL, "yoke", "/work/chef"),
        ]);
        log(
            &rig.bridge,
            "drodio",
            ActionKind::Added,
            "Added DROdio".into(),
            None,
            KitchenRef {
                host: LOCAL.into(),
                name: "yoke".into(),
            },
        )
        .unwrap();
        let moved = give_own_team(&rig.bridge, "drodio").unwrap();
        undo(&rig.bridge, &moved.id).unwrap();
        // The add before it isn't offered in its place.
        assert_eq!(last_undoable(&rig.bridge, "drodio").unwrap(), None);
    }

    #[test]
    fn undoing_an_add_forgets_the_project_only() {
        let rig = rig_with(&[proj("yoke", LOCAL, "yoke", "/y")]);
        let p = crate::setup::open_named(&rig.bridge, "/work/chef", "Chef").unwrap();
        let a = last_undoable(&rig.bridge, &p.id).unwrap().unwrap();
        assert_eq!(a.kind, ActionKind::Added);
        assert!(
            a.summary.starts_with("Added Chef with its own Concierge"),
            "{}",
            a.summary
        );
        undo(&rig.bridge, &a.id).unwrap();
        let left = rig.bridge.store().load_projects().unwrap().unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].id, "yoke");
    }
}
