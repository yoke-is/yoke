//! One swarm per project: repair shared routing and retain project action history.

use crate::bridge::{BridgeError, KitchenBridge, KitchenInfo, Result};
use crate::store::{self, ActionKind, KitchenRef, Project, ProjectAction};
use std::path::PathBuf;

/// Whether routing points at another project's swarm or a different folder.
/// Each host is checked against its own list; the first project is not exempt.
pub fn shares_kitchen(p: &Project, projects: &[Project], kitchens: &[KitchenInfo]) -> bool {
    if p.folder.is_empty() {
        return false;
    }
    if p.kitchen.name.is_empty() {
        return true;
    }
    let same = projects
        .iter()
        .take_while(|o| o.id != p.id)
        .any(|o| o.kitchen == p.kitchen);
    let canon = |s: &str| {
        if p.is_local() {
            std::fs::canonicalize(s).unwrap_or_else(|_| PathBuf::from(s))
        } else {
            PathBuf::from(s.trim_end_matches('/'))
        }
    };
    let elsewhere = kitchens.iter().any(|k| {
        k.name == p.kitchen.name
            && k.cwd
                .as_deref()
                .is_some_and(|c| canon(c) != canon(&p.folder))
    });
    let own_folder = kitchens.iter().any(|k| {
        k.name != p.kitchen.name
            && k.cwd
                .as_deref()
                .is_some_and(|c| canon(c) == canon(&p.folder))
    });
    let already_here = kitchens.iter().any(|k| {
        k.name == p.kitchen.name
            && k.cwd
                .as_deref()
                .is_some_and(|c| canon(c) == canon(&p.folder))
    });
    same || elsewhere || (own_folder && !already_here)
}

/// Whether to offer "give this project its own team" for project `id`.
pub fn offer(b: &KitchenBridge, id: &str) -> Result<bool> {
    let projects = b.store().load_projects()?.unwrap_or_default();
    let Some(p) = projects.iter().find(|p| p.id == id) else {
        return Ok(false);
    };
    if p.without_agents() {
        return Ok(false);
    }
    // Kitchens that can't be listed only lose the "runs in another folder" signal.
    let kitchens = b.list_kitchens(&p.kitchen.host).unwrap_or_default();
    Ok(shares_kitchen(p, &projects, &kitchens))
}

/// Move project `id` to its own kitchen: the one running in its folder, or a new one
/// there, with beads if the folder has none. Logged, so it can be undone: one made without
/// agents goes back to having none.
pub fn give_own_team(b: &KitchenBridge, id: &str) -> Result<ProjectAction> {
    let _guard = b.swarm_lock();
    give_own_swarm(b, id)
}

/// `give_own_team` for a caller that holds the swarm lock.
pub(crate) fn give_own_swarm(b: &KitchenBridge, id: &str) -> Result<ProjectAction> {
    let projects = b.store().load_projects()?.unwrap_or_default();
    let p = projects
        .iter()
        .find(|p| p.id == id)
        .cloned()
        .ok_or_else(|| BridgeError::Invalid("that project isn't in Yoke".into()))?;
    let kitchens = b.list_kitchens(&p.kitchen.host).unwrap_or_default();
    if !p.without_agents() && !shares_kitchen(&p, &projects, &kitchens) {
        return Err(BridgeError::Invalid(format!(
            "{} already has its own swarm.",
            p.name
        )));
    }
    let k = crate::setup::ensure_kitchen_on(b, &p.kitchen.host, &p.folder)?;
    if k.name == p.kitchen.name {
        return Err(BridgeError::Invalid(format!(
            "{} already has its own swarm.",
            p.name
        )));
    }
    if let Some(o) = projects
        .iter()
        .find(|o| o.id != p.id && o.kitchen.host == p.kitchen.host && o.kitchen.name == k.name)
    {
        return Err(BridgeError::Invalid(format!(
            "The Concierge in {}'s folder already answers for {}.",
            p.name, o.name
        )));
    }
    let after = crate::setup::attached_route(b, &p.kitchen.host, &k)?;
    let after_ref = after.clone();
    let moved = b
        .store()
        .modify_project(id, |x| x.kitchen = after.clone())?;
    let beads = crate::setup::ensure_beads(b, &moved);
    let summary = format!(
        "Prepared {}'s own swarm in {}{}. Previous swarm: {}.",
        p.name,
        p.folder,
        beads.words(),
        match p.without_agents() {
            true => "none".to_string(),
            false => sharer(&p, &projects),
        }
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

/// Separate old shared projects before the window loads agents and threads.
#[derive(serde::Serialize)]
pub struct SwarmReport {
    pub projects: Vec<Project>,
    pub ready: Vec<Project>,
    pub failed: Vec<String>,
    pub blocked: Vec<String>,
    pub message: Option<String>,
}

#[cfg(test)]
pub fn ensure_swarms(b: &KitchenBridge) -> Result<Vec<Project>> {
    let report = prepare_swarms(b, &|| true)?;
    match report.message {
        Some(message) => Err(BridgeError::Failed(message)),
        None => Ok(report.projects),
    }
}

/// `running` is false once the global Stop is pressed; no further swarm is opened after that.
pub fn prepare_swarms(b: &KitchenBridge, running: &dyn Fn() -> bool) -> Result<SwarmReport> {
    prepare_host_swarms(b, running, None)
}

/// Check only the projects on `host` (every Mac when None), so one Mac that is slow to answer
/// over SSH doesn't hold up the projects on the others.
pub fn prepare_host_swarms(
    b: &KitchenBridge,
    running: &dyn Fn() -> bool,
    host: Option<&str>,
) -> Result<SwarmReport> {
    let mut initial = b.ensure_seeded()?;
    initial.retain(|p| host.is_none_or(|h| p.kitchen.host == h));
    // Taken in sorted order, so passes over overlapping sets of Macs can't deadlock.
    let hosts: std::collections::BTreeSet<_> =
        initial.iter().map(|p| p.kitchen.host.clone()).collect();
    let passes: Vec<_> = hosts.iter().map(|h| b.swarm_pass(h)).collect();
    let _held: Vec<_> = passes
        .iter()
        .map(|p| p.lock().unwrap_or_else(|e| e.into_inner()))
        .collect();
    let mut ready = Vec::new();
    let mut failed = Vec::new();
    let mut failures = Vec::new();
    let mut unreachable = Vec::new();
    let mut hosts = std::collections::BTreeMap::new();
    for seed in initial {
        if !running() {
            break;
        }
        let id = seed.id.clone();
        let outcome = (|| -> Result<()> {
            if !b
                .store()
                .load_projects()?
                .unwrap_or_default()
                .iter()
                .any(|p| p.id == id)
            {
                return Ok(());
            }
            let mut project = b.store().get_project(&id)?;
            // Its agents start only when the person asks (`give_own_team`).
            if project.without_agents() {
                b.swarm_pending(&id, false);
                ready.push(project);
                return Ok(());
            }
            let listed = hosts
                .entry(project.kitchen.host.clone())
                .or_insert_with(|| b.list_kitchens(&project.kitchen.host).ok());
            let Some(kitchens) = listed else {
                // An asleep or offline Mac must not block a route nothing else could be
                // sharing: once the Mac answers, its commands work without a relaunch.
                let projects = b.store().load_projects()?.unwrap_or_default();
                let chosen = shared_by_choice(b, &projects)?;
                let shared = project.kitchen.name.is_empty()
                    || project.folder.is_empty()
                    || projects
                        .iter()
                        .take_while(|p| p.id != id)
                        .filter(|p| !chosen.contains(&p.id))
                        .any(|p| {
                            p.kitchen.host == project.kitchen.host
                                && (p.kitchen.name == project.kitchen.name
                                    || crate::setup::same_project_folder(
                                        &project.kitchen.host,
                                        &p.folder,
                                        &project.folder,
                                    ))
                        });
                if shared && !b.swarm_verified(&project) && !chosen.contains(&id) {
                    b.swarm_pending(&id, true);
                }
                failed.push(id.clone());
                unreachable.push(project.name);
                return Ok(());
            };
            if project.folder.is_empty() {
                b.swarm_pending(&id, true);
                let found = kitchens
                    .iter()
                    .find(|k| !project.kitchen.name.is_empty() && k.name == project.kitchen.name);
                if let Some(folder) = found.and_then(|k| k.cwd.clone()) {
                    project = b.store().modify_project(&id, |p| {
                        if p.folder.is_empty() {
                            p.folder = folder;
                        }
                    })?;
                } else {
                    failed.push(id.clone());
                    failures.push(project.name);
                    return Ok(());
                }
            }
            if !project.is_local() {
                if let Some(current) = kitchens
                    .iter()
                    .find(|k| k.name == project.kitchen.name)
                    .and_then(|k| k.cwd.clone())
                {
                    if std::path::Path::new(current.trim_end_matches('/'))
                        != std::path::Path::new(project.folder.trim_end_matches('/'))
                    {
                        let resolved =
                            crate::setup::remote_folder(b, &project.kitchen.host, &project.folder)
                                .and_then(|folder| {
                                    crate::setup::remote_folder(b, &project.kitchen.host, &current)
                                        .map(|cwd| (folder, cwd))
                                });
                        match resolved {
                            Ok((folder, cwd)) => {
                                let previous = project.clone();
                                project = b.store().modify_project(&id, |p| {
                                    if p.folder == previous.folder && p.kitchen == previous.kitchen
                                    {
                                        p.folder = folder;
                                    }
                                })?;
                                if let Some(k) =
                                    kitchens.iter_mut().find(|k| k.name == project.kitchen.name)
                                {
                                    k.cwd = Some(cwd);
                                }
                            }
                            Err(error) => {
                                eprintln!("yoke: resolving project folder: {error}");
                                b.swarm_pending(&id, true);
                                failed.push(id.clone());
                                failures.push(project.name);
                                return Ok(());
                            }
                        }
                    }
                }
            }
            let projects = b.store().load_projects()?.unwrap_or_default();
            if projects.iter().take_while(|p| p.id != id).any(|p| {
                p.kitchen.host == project.kitchen.host
                    && !p.folder.is_empty()
                    && crate::setup::same_project_folder(
                        &project.kitchen.host,
                        &p.folder,
                        &project.folder,
                    )
            }) {
                b.swarm_pending(&id, true);
                failed.push(id.clone());
                failures.push(project.name);
                return Ok(());
            }
            // A project sharing by choice neither moves nor counts against the swarm's owner.
            let chosen = shared_by_choice(b, &projects)?;
            let owners: Vec<Project> = projects
                .iter()
                .filter(|p| p.id == id || !chosen.contains(&p.id))
                .cloned()
                .collect();
            if !chosen.contains(&id) && shares_kitchen(&project, &owners, kitchens) {
                b.swarm_pending(&id, true);
                if !b.swarm_retry_ready(&id) {
                    failed.push(id.clone());
                    failures.push(project.name);
                    return Ok(());
                }
                let _guard = b.swarm_lock();
                if !running() {
                    return Ok(());
                }
                if !offer(b, &id)? {
                    project = b.store().get_project(&id)?;
                } else {
                    match give_own_swarm(b, &id) {
                        Ok(action) => {
                            // With no swarm before (a folder edit blanks it), Undo has
                            // nothing to move the project back to.
                            if action.before.as_ref().is_none_or(|k| k.name.is_empty()) {
                                if let Err(error) = b.store().dismiss(&action.id) {
                                    eprintln!(
                                        "yoke: closing an Undo with no swarm before: {error}"
                                    );
                                }
                            }
                            project = b.store().get_project(&id)?;
                            hosts.remove(&project.kitchen.host);
                        }
                        Err(error) => {
                            eprintln!("yoke: preparing swarm for {}: {error}", project.name);
                            b.swarm_failed(&id, true);
                            failed.push(id.clone());
                            failures.push(project.name);
                            return Ok(());
                        }
                    }
                }
            }
            let _guard = b.swarm_lock();
            let latest = b.store().get_project(&id)?;
            if latest.folder != project.folder || latest.kitchen != project.kitchen {
                failed.push(id.clone());
                failures.push(project.name);
                return Ok(());
            }
            b.verify_swarm(&latest);
            ready.push(latest);
            b.swarm_pending(&id, false);
            b.swarm_failed(&id, false);
            Ok(())
        })();
        if let Err(error) = outcome {
            eprintln!("yoke: checking project swarm: {error}");
            if let Some(latest) = b
                .store()
                .load_projects()?
                .unwrap_or_default()
                .into_iter()
                .find(|p| p.id == id)
            {
                if !b.swarm_verified(&latest) {
                    b.swarm_pending(&id, true);
                }
                failed.push(id);
                failures.push(latest.name);
            }
        }
    }
    let mut notes = Vec::new();
    if !unreachable.is_empty() {
        notes.push(format!(
            "Could not reach the Mac for {}. Check that it's awake and connected.",
            unreachable.join("; ")
        ));
    }
    if !failures.is_empty() {
        notes.push(format!("Could not prepare independent swarms for {}. Edit the project folder or check its setup, then retry.", failures.join("; ")));
    }
    let message = (!notes.is_empty()).then(|| notes.join(" "));
    let projects = b.store().load_projects()?.unwrap_or_default();
    let mut blocked = b.pending_swarm_ids();
    // Another Mac's check may be running beside this one: its projects aren't this pass's to report.
    if let Some(host) = host {
        blocked.retain(|id| {
            projects
                .iter()
                .any(|p| &p.id == id && p.kitchen.host == host)
        });
    }
    Ok(SwarmReport {
        projects,
        ready,
        failed,
        blocked,
        message,
    })
}

/// Projects whose latest separation the person undid, so they share their previous
/// swarm by choice. Giving one its own swarm again logs a newer action.
fn shared_by_choice(b: &KitchenBridge, projects: &[Project]) -> Result<Vec<String>> {
    let actions = b.store().actions()?;
    Ok(projects
        .iter()
        .filter(|p| {
            actions
                .iter()
                .rev()
                .find(|a| a.project == p.id)
                .is_some_and(|a| chose_to_share(a, p))
        })
        .map(|p| p.id.clone())
        .collect())
}

/// Whether `a`, the latest action on `p`, is a separation the person undid and `p` still
/// points at the swarm it went back to.
fn chose_to_share(a: &ProjectAction, p: &Project) -> bool {
    a.kind == ActionKind::OwnTeam && a.undone && a.before.as_ref() == Some(&p.kitchen)
}

/// The undone separation that left project `id` sharing its previous swarm by choice,
/// or None when it doesn't (so the UI offers its own swarm again only then).
pub fn shared_choice(b: &KitchenBridge, id: &str) -> Result<Option<ProjectAction>> {
    let projects = b.store().load_projects()?.unwrap_or_default();
    let Some(p) = projects.iter().find(|p| p.id == id) else {
        return Ok(None);
    };
    Ok(b.store()
        .actions()?
        .into_iter()
        .rev()
        .find(|a| a.project == id && a.kind != ActionKind::ClaudePointer)
        .filter(|a| chose_to_share(a, p)))
}

/// Undo logged action `action`: an own team points back at the kitchen before; an
/// add forgets the project. Neither stops a kitchen or touches the folder or beads.
pub fn undo(b: &KitchenBridge, action: &str) -> Result<ProjectAction> {
    let _guard = b.swarm_lock();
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
    if a.kind == ActionKind::ClaudePointer {
        return crate::claude_pointer::undo(a);
    }
    // Undo only what is still as the action left it.
    if now.as_ref().map(|p| &p.kitchen) != Some(&a.after) {
        return Err(BridgeError::Invalid(
            "the project has changed since, so this can't be undone".into(),
        ));
    }
    if a.kind == ActionKind::Added {
        // Before the Library: Remove, which its refusal sends people to, refuses this one too.
        crate::server_move::keep_room(b.store().dir(), &a.project).map_err(BridgeError::Refused)?;
    }
    match (&a.kind, &a.before) {
        (ActionKind::OwnTeam, Some(before)) if before.name.is_empty() => {
            return Err(BridgeError::Invalid(
                "it had no swarm before, so there's nothing to move it back to".into(),
            ))
        }
        (ActionKind::OwnTeam, Some(before)) => {
            b.store()
                .modify_project(&a.project, |p| p.kitchen = before.clone())?;
        }
        (ActionKind::Added, _) => {
            // Undo doesn't ask, so it never takes away a Library item or a past sketch.
            if let Some(what) = crate::project_forget::held(b, &a.project)? {
                return Err(BridgeError::Invalid(format!(
                    "It has {what}, and Undo doesn't delete them. Remove the project from the sidebar instead: it asks first, then deletes them."
                )));
            }
            crate::project_forget::remove_unasked(b, &a.project)?
        }
        (ActionKind::OwnTeam, None) | (ActionKind::ClaudePointer, _) => {
            return Err(BridgeError::Invalid("there's nothing to undo".into()))
        }
    }
    Ok(())
}

/// The latest action on project `id`, while it can be undone and its Undo wasn't
/// closed. Only the latest: an earlier action is never offered in its place.
/// A CLAUDE.md pointer only holds the slot while it's open, so one undone or closed gives the
/// earlier action back its Undo.
pub fn last_undoable(b: &KitchenBridge, id: &str) -> Result<Option<ProjectAction>> {
    Ok(b.store()
        .actions()?
        .into_iter()
        .rev()
        .filter(|a| a.project == id)
        .find(|a| a.kind != ActionKind::ClaudePointer || !(a.undone || a.dismissed))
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
    let a = action(project, kind, summary, before, after);
    b.store().log_action(&a)?;
    Ok(a)
}

/// A new, open action, not yet logged.
pub(crate) fn action(
    project: &str,
    kind: ActionKind,
    summary: String,
    before: Option<KitchenRef>,
    after: KitchenRef,
) -> ProjectAction {
    ProjectAction {
        id: store::new_id(),
        at: crate::chat::now_ms(),
        project: project.to_string(),
        kind,
        summary,
        before,
        after,
        file: None,
        undone: false,
        dismissed: false,
    }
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
    use crate::store::LOCAL;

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
            improving: false,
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
        // Host-local metadata decides ownership; unresolved projects also need a swarm.
        assert_eq!(shares, ["drodio", "stray", "imac", "unknown"]);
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
                .starts_with("Prepared DRODIO's own swarm in /work/chef")
                && a.summary.ends_with("Previous swarm: YOKE."),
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

        assert_eq!(shared_choice(&rig.bridge, "drodio").unwrap(), None);

        let undone = undo(&rig.bridge, &a.id).unwrap();
        assert!(undone.undone);
        assert_eq!(store.get_project("drodio").unwrap().kitchen.name, "yoke");
        assert_eq!(last_undoable(&rig.bridge, "drodio").unwrap(), None);
        // Undo leaves it sharing by choice, which the UI offers to reverse.
        assert_eq!(
            shared_choice(&rig.bridge, "drodio").unwrap(),
            Some(undone.clone())
        );
        assert_eq!(shared_choice(&rig.bridge, "yoke").unwrap(), None);
        assert_eq!(shared_choice(&rig.bridge, "nope").unwrap(), None);
        let again = undo(&rig.bridge, &a.id).unwrap_err().to_string();
        assert!(again.contains("already undone"), "{again}");
        let unknown = undo(&rig.bridge, "nope").unwrap_err().to_string();
        assert!(unknown.contains("there's nothing to undo"), "{unknown}");

        // Choosing its own swarm again logs a newer action, so it no longer shares by choice.
        give_own_team(&rig.bridge, "drodio").unwrap();
        assert_eq!(shared_choice(&rig.bridge, "drodio").unwrap(), None);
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
        assert_eq!(
            e.to_string(),
            "Chef wasn't added: Yoke couldn't record the add, so it couldn't be undone. Try again."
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
    fn an_added_project_stays_logged_and_remove_forgets_it_keeping_its_folder() {
        let rig = rig_with(&[proj("yoke", LOCAL, "yoke", "/y")]);
        let folder = tempfile::tempdir().unwrap();
        std::fs::write(folder.path().join("notes.md"), "mine").unwrap();
        let path = folder.path().to_str().unwrap();
        // The swarm already running in that folder, so the add uses it.
        rig.kitchen_cases(&format!(
            "  ls) echo '{{\"kitchens\":[{{\"id\":\"g1\",\"name\":\"gator\",\"cwd\":\"{path}\",\"running\":true}}]}}' ;;"
        ));
        let p = crate::setup::open_named(&rig.bridge, path, "Gator").unwrap();
        // What the project menu's Remove (`remove_project`) forgets it with.
        rig.bridge
            .store()
            .remove_project_with_preview_cleanup(&p.id, "https://relay.example")
            .unwrap();
        let left = rig.bridge.store().load_projects().unwrap().unwrap();
        assert_eq!(
            left.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            ["yoke"]
        );
        assert_eq!(
            std::fs::read_to_string(folder.path().join("notes.md")).unwrap(),
            "mine"
        );
        let logged = rig.bridge.store().actions().unwrap();
        assert!(
            logged.iter().any(|a| a.project == p.id
                && a.kind == ActionKind::Added
                && a.summary.starts_with("Added Gator with its own swarm in ")),
            "{logged:?}"
        );
    }

    #[test]
    fn undoing_an_add_forgets_the_project_only() {
        let rig = rig_with(&[proj("yoke", LOCAL, "yoke", "/y")]);
        let p = crate::setup::open_named(&rig.bridge, "/work/chef", "Chef").unwrap();
        let a = last_undoable(&rig.bridge, &p.id).unwrap().unwrap();
        assert_eq!(a.kind, ActionKind::Added);
        assert!(
            a.summary.starts_with("Added Chef with its own swarm"),
            "{}",
            a.summary
        );
        undo(&rig.bridge, &a.id).unwrap();
        let left = rig.bridge.store().load_projects().unwrap().unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].id, "yoke");
    }

    #[test]
    fn undoing_an_add_never_forgets_a_project_that_moved_to_its_server() {
        use crate::project_forget::tests::{assert_kept, seed, seed_sketch};
        for held in [false, true] {
            let rig = rig_with(&[proj("yoke", LOCAL, "yoke", "/y")]);
            let p = crate::setup::open_named(&rig.bridge, "/work/chef", "Chef").unwrap();
            let a = last_undoable(&rig.bridge, &p.id).unwrap().unwrap();
            seed(&rig.bridge, &p.id, held);
            seed_sketch(&rig.bridge, &p.id);
            crate::server_move::keep_moved(rig.bridge.store().dir(), &p.id);
            let why = undo(&rig.bridge, &a.id).unwrap_err().to_string();
            assert!(why.contains(crate::server_move::KEPT), "{held}: {why}");
            assert!(rig.bridge.store().get_project(&p.id).is_ok());
            assert_kept(&rig.bridge, &p.id, held);
        }
    }

    #[test]
    fn a_moved_projects_folder_isnt_changed_to_one_with_another_bd() {
        let rig = rig_with(&[proj("yoke", LOCAL, "yoke", "/y")]);
        crate::server_move::keep_moved(rig.bridge.store().dir(), "yoke");
        let edit = |name: &str, folder: &str| {
            crate::setup::edit_project(&rig.bridge, "yoke", name, None, Some(folder))
        };
        let why = edit("Other", "/elsewhere").unwrap_err().to_string();
        assert!(why.contains(crate::server_move::SAME_BD), "{why}");
        let kept = rig.bridge.store().get_project("yoke").unwrap();
        assert_eq!((kept.name.as_str(), kept.folder.as_str()), ("YOKE", "/y"));
        // Its name still changes.
        assert_eq!(edit("Other", "/y").unwrap().name, "Other");

        // Where the folder is now has the bd its move shut, and another folder has one of its own.
        let bd = rig.dir.path().join("bd");
        let at = "#!/bin/sh\nprintf '{\"path\":\"%s/.beads\"}' \"$PWD\"\n";
        std::fs::write(&bd, at).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&bd, std::fs::Permissions::from_mode(0o755)).unwrap();
        let folder = |name: &str, settings: &str| {
            let beads = rig.dir.path().join(name).join(".beads");
            std::fs::create_dir_all(&beads).unwrap();
            std::fs::write(beads.join("config.yaml"), settings).unwrap();
            rig.dir.path().join(name).display().to_string()
        };
        let own = folder("own", "");
        assert!(edit("Other", &own).is_err());
        let shut =
            "readonly: true # Yoke: the project server holds these tasks, and bd is a copy of it";
        let another = folder("another", &format!("{shut} (room r2)\n"));
        assert!(edit("Other", &another).is_err());
        let now = folder("now", &format!("{shut} (room room)\n"));
        assert_eq!(edit("Other", &now).unwrap().folder, now);
    }

    #[test]
    fn undoing_an_add_turns_its_memory_off_and_clears_what_remove_would() {
        use crate::project_forget::tests::{assert_forgotten, assert_kept, seed, seed_sketch};
        let rig = rig_with(&[proj("yoke", LOCAL, "yoke", "/y")]);
        let p = crate::setup::open_named(&rig.bridge, "/work/chef", "Chef").unwrap();
        seed(&rig.bridge, &p.id, false);
        seed(&rig.bridge, "yoke", true);
        seed_sketch(&rig.bridge, "yoke");
        let a = last_undoable(&rig.bridge, &p.id).unwrap().unwrap();
        undo(&rig.bridge, &a.id).unwrap();
        assert_forgotten(&rig.bridge, &p.id);
        assert_kept(&rig.bridge, "yoke", true);
        // Its preview sites are taken down as Remove's are: the request waits until it's done.
        let pending = rig.bridge.store().pending_preview_cleanup().unwrap();
        assert_eq!(
            pending.get(&p.id).map(String::as_str),
            Some(crate::relay::base().as_str()),
            "{pending:?}"
        );
        assert!(!pending.contains_key("yoke"), "{pending:?}");
    }

    #[test]
    fn undoing_an_add_whose_library_has_items_is_refused_and_changes_nothing() {
        use crate::project_forget::tests::{assert_kept, seed, seed_sketch};
        let rig = rig_with(&[proj("yoke", LOCAL, "yoke", "/y")]);
        let p = crate::setup::open_named(&rig.bridge, "/work/chef", "Chef").unwrap();
        seed(&rig.bridge, &p.id, true);
        seed_sketch(&rig.bridge, &p.id);
        let a = last_undoable(&rig.bridge, &p.id).unwrap().unwrap();
        let e = undo(&rig.bridge, &a.id).unwrap_err();
        assert_eq!(
            e.to_string(),
            "It has items in its Library and past sketches, and Undo doesn't delete them. Remove the project from the sidebar instead: it asks first, then deletes them."
        );
        assert!(rig.bridge.store().get_project(&p.id).is_ok());
        assert_kept(&rig.bridge, &p.id, true);
        // Still offered, for once the Library is emptied.
        assert_eq!(last_undoable(&rig.bridge, &p.id).unwrap().unwrap().id, a.id);
    }

    #[test]
    fn undoing_an_add_that_has_past_sketches_is_refused_and_changes_nothing() {
        use crate::project_forget::tests::{assert_kept, seed, seed_sketch};
        let rig = rig_with(&[proj("yoke", LOCAL, "yoke", "/y")]);
        let p = crate::setup::open_named(&rig.bridge, "/work/chef", "Chef").unwrap();
        seed(&rig.bridge, &p.id, false);
        seed_sketch(&rig.bridge, &p.id);
        let a = last_undoable(&rig.bridge, &p.id).unwrap().unwrap();
        let e = undo(&rig.bridge, &a.id).unwrap_err();
        assert_eq!(
            e.to_string(),
            "It has past sketches, and Undo doesn't delete them. Remove the project from the sidebar instead: it asks first, then deletes them."
        );
        assert!(rig.bridge.store().get_project(&p.id).is_ok());
        assert_kept(&rig.bridge, &p.id, false);
        assert_eq!(last_undoable(&rig.bridge, &p.id).unwrap().unwrap().id, a.id);
    }
}

#[cfg(test)]
mod automatic_tests {
    use super::*;
    use crate::bridge::tests::Rig;
    fn project(id: &str, host: &str, folder: &str) -> Project {
        Project {
            id: id.into(),
            name: id.into(),
            folder: folder.into(),
            kitchen: KitchenRef {
                host: host.into(),
                name: "shared".into(),
            },
            chief: "Lead".into(),
            subtitle: String::new(),
            remote_agent: None,
            improving: false,
        }
    }
    // One key stops everything: separation can open a swarm per project, each taking up to
    // minutes, so it checks Stop before each project and again before opening anything.
    #[test]
    fn stop_before_separation_opens_no_swarm() {
        let rig = Rig::new();
        let projects = vec![
            project("first", "local", "/work/chef"),
            project("anchor", "local", "/anchor"),
        ];
        rig.bridge.store().save_projects(&projects).unwrap();
        prepare_swarms(&rig.bridge, &|| false).unwrap();
        assert!(rig.bridge.store().actions().unwrap().is_empty());
        assert_eq!(
            rig.bridge
                .store()
                .get_project("first")
                .unwrap()
                .kitchen
                .name,
            "shared"
        );
        assert!(!rig
            .calls()
            .iter()
            .any(|call| call.first().is_some_and(|c| c == "open" || c == "hire")));
    }
    #[test]
    fn automatic_swarm_separation_preserves_project_identity_and_repeats_safely() {
        let rig = Rig::new();
        let projects = vec![
            project("first", "local", "/work/chef"),
            project("anchor", "local", "/anchor"),
        ];
        rig.bridge.store().save_projects(&projects).unwrap();
        let ready = ensure_swarms(&rig.bridge).unwrap();
        assert_eq!(ready[0].id, "first");
        assert_eq!(ready[0].kitchen.name, "chef");
        assert_eq!(ready[0].chief, "Lead");
        assert_eq!(ready[1], projects[1]);
        let actions = rig.bridge.store().actions().unwrap();
        assert_eq!(actions.len(), 1);
        assert_eq!(ensure_swarms(&rig.bridge).unwrap(), ready);
        assert_eq!(rig.bridge.store().actions().unwrap().len(), 1);
        assert!(!rig.calls().iter().any(|call| call
            .first()
            .is_some_and(|c| c == "open" || c == "close" || c == "hire")));
    }
    #[test]
    fn automatic_separation_can_be_undone_and_the_shared_swarm_stays_chosen() {
        let rig = Rig::new();
        let projects = vec![
            project("first", "local", "/work/chef"),
            project("anchor", "local", "/anchor"),
        ];
        rig.bridge.store().save_projects(&projects).unwrap();
        ensure_swarms(&rig.bridge).unwrap();
        let action = last_undoable(&rig.bridge, "first").unwrap().unwrap();
        assert_eq!(action.kind, ActionKind::OwnTeam);
        undo(&rig.bridge, &action.id).unwrap();
        let back = rig.bridge.store().get_project("first").unwrap();
        assert_eq!(back.kitchen, projects[0].kitchen);
        // The next launch keeps the person's choice: not blocked, not separated again.
        let report = prepare_swarms(&rig.bridge, &|| true).unwrap();
        assert!(report.message.is_none(), "{:?}", report.message);
        assert!(report.ready.contains(&back));
        assert!(!report.blocked.contains(&back.id));
        assert_eq!(rig.bridge.kitchen_of(&back).unwrap(), back.kitchen);
        assert_eq!(rig.bridge.store().actions().unwrap().len(), 1);
        // Giving it its own swarm again by hand ends the choice.
        give_own_team(&rig.bridge, "first").unwrap();
        assert_eq!(
            rig.bridge
                .store()
                .get_project("first")
                .unwrap()
                .kitchen
                .name,
            "chef"
        );
    }
    #[test]
    fn a_separation_with_no_previous_swarm_offers_no_undo() {
        // A folder edit blanks the swarm name, as here.
        let rig = Rig::new();
        let mut p = project("first", "local", "/work/chef");
        p.kitchen.name.clear();
        rig.bridge.store().save_projects(&[p]).unwrap();
        let ready = ensure_swarms(&rig.bridge).unwrap();
        assert_eq!(ready[0].kitchen.name, "chef");
        assert!(last_undoable(&rig.bridge, "first").unwrap().is_none());
    }
    #[test]
    fn remote_shared_project_uses_its_own_remote_swarm() {
        let rig = Rig::new();
        rig.bridge
            .store()
            .save_projects(&[
                project("remote", "box", "/work/chef"),
                project("anchor", "box", "/anchor"),
            ])
            .unwrap();
        let ready = ensure_swarms(&rig.bridge).unwrap();
        assert_eq!(
            ready[0].kitchen,
            KitchenRef {
                host: "box".into(),
                name: "chef".into()
            }
        );
        assert!(!rig
            .calls()
            .iter()
            .any(|call| call.first().is_some_and(|c| c == "open" || c == "close")));
    }
}

#[cfg(test)]
mod failure_tests {
    use super::*;
    use crate::bridge::tests::Rig;
    #[test]
    fn failed_separation_blocks_routing_to_the_previous_shared_swarm() {
        let rig = Rig::new();
        let p = Project {
            id: "p".into(),
            name: "P".into(),
            folder: "/work/chef".into(),
            kitchen: KitchenRef {
                host: "local".into(),
                name: "shared".into(),
            },
            chief: String::new(),
            subtitle: String::new(),
            remote_agent: None,
            improving: false,
        };
        let occupied = Project {
            id: "occupied".into(),
            folder: "/work/chef".into(),
            kitchen: KitchenRef {
                host: "local".into(),
                name: "chef".into(),
            },
            ..p.clone()
        };
        rig.bridge
            .store()
            .save_projects(&[p.clone(), occupied])
            .unwrap();
        assert!(ensure_swarms(&rig.bridge).is_err());
        assert!(rig
            .bridge
            .kitchen_of(&p)
            .unwrap_err()
            .to_string()
            .contains("swarm is not ready"));
        assert!(!rig
            .calls()
            .iter()
            .any(|args| args.first().is_some_and(|c| c == "open" || c == "close")));
    }
}

#[cfg(test)]
mod healthy_tests {
    use super::*;
    use crate::bridge::tests::Rig;
    #[test]
    fn checking_a_healthy_swarm_does_not_interrupt_concurrent_routing() {
        let rig = Rig::new();
        let p = Project {
            id: "healthy".into(),
            name: "Healthy".into(),
            folder: "/work/chef".into(),
            kitchen: KitchenRef {
                host: "local".into(),
                name: "chef".into(),
            },
            chief: String::new(),
            subtitle: String::new(),
            remote_agent: None,
            improving: false,
        };
        rig.bridge
            .store()
            .save_projects(std::slice::from_ref(&p))
            .unwrap();
        let entered = rig.dir.path().join("entered");
        let release = rig.dir.path().join("release");
        let script=format!("#!/bin/sh\ntouch {}\nwhile [ ! -e {} ]; do sleep 0.02; done\nprintf '%s\\n' '{{\"kitchens\":[{{\"id\":\"chef\",\"name\":\"chef\",\"cwd\":\"/work/chef\",\"running\":true}}]}}'\n",crate::quote::sh_quote(entered.to_str().unwrap()),crate::quote::sh_quote(release.to_str().unwrap()));
        std::fs::write(rig.dir.path().join("kitchen"), script).unwrap();
        std::thread::scope(|scope| {
            let check = scope.spawn(|| ensure_swarms(&rig.bridge));
            let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while !entered.exists() && std::time::Instant::now() < until {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            let routed = rig.bridge.kitchen_of(&p);
            std::fs::write(&release, "").unwrap();
            assert!(entered.exists());
            assert_eq!(routed.unwrap(), p.kitchen);
            check.join().unwrap().unwrap();
        });
    }
}

#[cfg(test)]
mod recovery_tests {
    use super::*;
    use crate::bridge::tests::Rig;
    #[test]
    fn blank_legacy_remote_metadata_requires_a_folder_before_adopting_a_swarm() {
        let rig = Rig::new();
        let p = Project {
            id: "legacy".into(),
            name: "Legacy".into(),
            folder: String::new(),
            kitchen: KitchenRef {
                host: "box".into(),
                name: String::new(),
            },
            chief: String::new(),
            subtitle: String::new(),
            remote_agent: None,
            improving: false,
        };
        rig.bridge.store().save_projects(&[p]).unwrap();
        assert!(ensure_swarms(&rig.bridge).is_err());
        crate::setup::edit_project(&rig.bridge, "legacy", "Legacy", None, Some("/work/chef"))
            .unwrap();
        let ready = ensure_swarms(&rig.bridge).unwrap();
        assert_eq!(ready[0].folder, "/work/chef");
        assert_eq!(ready[0].kitchen.name, "chef");
        assert_eq!(rig.bridge.kitchen_of(&ready[0]).unwrap(), ready[0].kitchen);
        let action = rig.bridge.store().actions().unwrap().remove(0);
        assert!(action.dismissed);
        assert!(undo(&rig.bridge, &action.id).is_err());
        assert!(!rig
            .calls()
            .iter()
            .any(|args| args.first().is_some_and(|c| c == "open" || c == "close")));
    }
    #[test]
    fn a_folder_edit_recovers_a_blocked_legacy_project_without_changing_its_id() {
        let rig = Rig::new();
        let p = Project {
            id: "legacy".into(),
            name: "Legacy".into(),
            folder: String::new(),
            kitchen: KitchenRef {
                host: "box".into(),
                name: "missing".into(),
            },
            chief: String::new(),
            subtitle: String::new(),
            remote_agent: None,
            improving: false,
        };
        rig.bridge.store().save_projects(&[p]).unwrap();
        assert!(ensure_swarms(&rig.bridge).is_err());
        let edited =
            crate::setup::edit_project(&rig.bridge, "legacy", "Legacy", None, Some("/work/chef"))
                .unwrap();
        assert_eq!(edited.id, "legacy");
        assert!(rig.bridge.kitchen_of(&edited).is_err());
        let ready = ensure_swarms(&rig.bridge).unwrap();
        assert_eq!(ready[0].id, "legacy");
        assert_eq!(ready[0].kitchen.name, "chef");
    }
}

#[cfg(test)]
mod path_tests {
    use super::*;
    use crate::bridge::tests::Rig;
    #[test]
    fn remote_alias_and_trailing_slash_preserve_the_existing_custom_swarm() {
        let rig = Rig::new();
        let real = rig.dir.path().join("project");
        let alias = rig.dir.path().join("alias");
        std::fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        let cwd = std::fs::canonicalize(&real).unwrap().display().to_string();
        let metadata=serde_json::json!({"kitchens":[{"id":"custom","name":"custom","cwd":cwd,"running":true}]}).to_string();
        std::fs::write(
            rig.dir.path().join("kitchen"),
            format!(
                "#!/bin/sh\nprintf '%s\\n' {}\n",
                crate::quote::sh_quote(&metadata)
            ),
        )
        .unwrap();
        let p = Project {
            id: "custom".into(),
            name: "Custom".into(),
            folder: format!("{}/", alias.display()),
            kitchen: KitchenRef {
                host: "box".into(),
                name: "custom".into(),
            },
            chief: String::new(),
            subtitle: String::new(),
            remote_agent: None,
            improving: false,
        };
        rig.bridge.store().save_projects(&[p]).unwrap();
        let ready = ensure_swarms(&rig.bridge).unwrap();
        assert_eq!(ready[0].kitchen.name, "custom");
        assert_eq!(ready[0].folder, cwd);
        assert!(rig.bridge.store().actions().unwrap().is_empty());
    }
}

#[cfg(test)]
mod stop_lock_tests {
    use super::*;
    use crate::bridge::tests::Rig;
    #[test]
    fn corrupt_repair_history_does_not_hide_normal_stop_targets() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        std::fs::write(
            rig.bridge.store().dir().join("project-actions.json"),
            "broken",
        )
        .unwrap();
        assert!(rig.bridge.project_kitchens().unwrap().contains(&p.kitchen));
    }
    #[test]
    fn stop_targets_say_why_a_running_swarm_may_be_missing() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        let (targets, warning) = rig.bridge.stop_targets().unwrap();
        assert!(targets.contains(&p.kitchen));
        assert_eq!(warning, None);
        std::fs::write(
            rig.bridge.store().dir().join("project-actions.json"),
            "broken",
        )
        .unwrap();
        // A project on a host that can't be asked which swarms it runs.
        let far = rig.project("down", "", "/work/far");
        let (targets, warning) = rig.bridge.stop_targets().unwrap();
        assert!(targets.contains(&p.kitchen));
        assert!(
            targets.contains(&far.kitchen),
            "kept, so Stop shows it as not found"
        );
        assert_eq!(
            warning.as_deref(),
            Some("Couldn't ask down which swarms it's running. Yoke couldn't read its swarm repair history, so a swarm a project used before a repair wasn't checked.")
        );
    }
    #[test]
    fn stop_names_every_place_it_couldnt_ask() {
        let say = |p: &[&str]| {
            crate::bridge::unasked_sentence(&p.iter().map(|s| s.to_string()).collect::<Vec<_>>())
        };
        assert_eq!(
            say(&["this Mac"]),
            "Couldn't ask this Mac which swarms it's running."
        );
        assert_eq!(
            say(&["this Mac", "box"]),
            "Couldn't ask this Mac and box which swarms they're running."
        );
        assert_eq!(
            say(&["a", "b", "c"]),
            "Couldn't ask a, b and c which swarms they're running."
        );
    }
    #[test]
    fn emergency_target_lookup_does_not_wait_for_the_provisioning_lock() {
        let rig = Rig::new();
        rig.project("local", "", "/work/chef");
        std::thread::scope(|scope| {
            let guard = rig.bridge.swarm_lock();
            let (tx, rx) = std::sync::mpsc::channel();
            let bridge = &rig.bridge;
            scope.spawn(move || {
                let _ = tx.send(bridge.project_kitchens());
            });
            let result = rx.recv_timeout(std::time::Duration::from_secs(2));
            drop(guard);
            let targets = result.expect("Stop waited for setup").unwrap();
            assert_eq!(
                targets,
                vec![KitchenRef {
                    host: "local".into(),
                    name: "chef".into()
                }]
            );
        });
    }
    #[test]
    fn recovery_folder_validation_is_atomic_and_audited() {
        let rig = Rig::new();
        let p = rig.project("local", "missing", "/old");
        let before = rig.bridge.store().get_project(&p.id).unwrap();
        assert!(
            crate::setup::edit_project(&rig.bridge, &p.id, "Changed", None, Some("relative"))
                .is_err()
        );
        assert_eq!(rig.bridge.store().get_project(&p.id).unwrap(), before);
        let occupied = rig.project("local", "chef", "/work/chef");
        assert!(crate::setup::edit_project(
            &rig.bridge,
            &p.id,
            "Changed",
            None,
            Some(&occupied.folder)
        )
        .is_err());
        crate::setup::edit_project(&rig.bridge, &p.id, "Changed", None, Some("/new")).unwrap();
        let actions = rig.bridge.store().actions().unwrap();
        assert_eq!(actions.len(), 1);
        assert!(actions[0].dismissed);
        assert_eq!(actions[0].before.as_ref(), Some(&before.kitchen));
        assert!(rig
            .bridge
            .project_kitchens()
            .unwrap()
            .contains(&before.kitchen));
    }
}

#[cfg(test)]
mod report_tests {
    use super::*;
    use crate::bridge::tests::Rig;
    #[test]
    fn partial_failure_reports_valid_projects_independently() {
        let rig = Rig::new();
        let good = rig.project("local", "chef", "/work/chef");
        let bad = rig.project("down", "", "/missing");
        let report = prepare_swarms(&rig.bridge, &|| true).unwrap();
        assert!(report.ready.iter().any(|p| p.id == good.id));
        assert!(report.failed.contains(&bad.id));
        assert!(!report.blocked.contains(&good.id));
        assert!(report.blocked.contains(&bad.id));
        assert!(rig.bridge.kitchen_of(&good).is_ok());
    }
    #[test]
    fn a_mac_still_being_checked_does_not_hold_up_another_macs_projects() {
        let rig = Rig::new();
        let good = rig.project("local", "chef", "/work/chef");
        let slow = rig.project("down", "known", "/project");
        // As if the other Mac's check were waiting on its SSH timeout.
        let pass = rig.bridge.swarm_pass("down");
        let checking = pass.lock().unwrap();
        let (done, got) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            scope.spawn(|| done.send(prepare_host_swarms(&rig.bridge, &|| true, Some("local"))));
            let answered = got.recv_timeout(std::time::Duration::from_secs(10));
            // Let a check that did wait finish, so a failure here fails instead of hanging.
            drop(checking);
            let report = answered
                .expect("local check waited for the other Mac")
                .unwrap();
            assert!(report.ready.iter().any(|p| p.id == good.id));
            assert!(!report.blocked.contains(&slow.id));
            assert!(rig.bridge.kitchen_of(&good).is_ok());
        });
    }
    #[test]
    fn overlapping_passes_do_not_reblock_a_repaired_project() {
        let rig = Rig::new();
        let p = rig.project("local", "wrong", "/work/chef");
        std::thread::scope(|scope| {
            let a = scope.spawn(|| prepare_swarms(&rig.bridge, &|| true));
            let b = scope.spawn(|| prepare_swarms(&rig.bridge, &|| true));
            assert!(a.join().unwrap().unwrap().failed.is_empty());
            assert!(b.join().unwrap().unwrap().failed.is_empty());
        });
        let latest = rig.bridge.store().get_project(&p.id).unwrap();
        assert_eq!(latest.kitchen.name, "chef");
        assert!(rig.bridge.kitchen_of(&latest).is_ok());
        assert_eq!(rig.bridge.store().actions().unwrap().len(), 1);
    }
}

#[cfg(test)]
mod listing_failure_tests {
    use super::*;
    use crate::bridge::tests::Rig;
    #[test]
    fn an_unreachable_mac_leaves_a_unique_unverified_route_usable() {
        let rig = Rig::new();
        let p = rig.project("down", "known", "/project");
        let report = prepare_swarms(&rig.bridge, &|| true).unwrap();
        assert!(report.failed.contains(&p.id));
        assert!(!report.blocked.contains(&p.id));
        assert_eq!(rig.bridge.kitchen_of(&p).unwrap(), p.kitchen);
        let message = report.message.unwrap();
        assert!(message.contains("awake"), "{message}");
        assert!(!message.contains("Edit the project folder"), "{message}");
    }
    #[test]
    fn an_unreachable_mac_still_blocks_a_second_project_on_the_same_swarm() {
        let rig = Rig::new();
        let a = rig.project("down", "known", "/project");
        let b = rig.project("down", "known", "/other");
        let report = prepare_swarms(&rig.bridge, &|| true).unwrap();
        assert!(!report.blocked.contains(&a.id));
        assert!(report.blocked.contains(&b.id));
        assert!(rig.bridge.kitchen_of(&b).is_err());
    }
    #[test]
    fn a_verified_route_remains_usable_during_a_transient_listing_failure() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        assert!(prepare_swarms(&rig.bridge, &|| true)
            .unwrap()
            .failed
            .is_empty());
        std::fs::write(rig.dir.path().join("kitchen"), "#!/bin/sh\nexit 1\n").unwrap();
        let report = prepare_swarms(&rig.bridge, &|| true).unwrap();
        assert!(report.failed.contains(&p.id));
        assert!(!report.blocked.contains(&p.id));
        assert_eq!(rig.bridge.kitchen_of(&p).unwrap(), p.kitchen);
    }
    #[test]
    fn separate_swarm_names_do_not_make_one_folder_two_independent_projects() {
        let rig = Rig::new();
        let a = rig.project("local", "chef", "/work/chef");
        let b = rig.project("local", "other", "/work/chef");
        std::fs::write(rig.dir.path().join("kitchen"), "#!/bin/sh\nprintf '%s\\n' '{\"kitchens\":[{\"id\":\"chef\",\"name\":\"chef\",\"cwd\":\"/work/chef\",\"running\":true},{\"id\":\"other\",\"name\":\"other\",\"cwd\":\"/work/chef\",\"running\":true}]}'\n").unwrap();
        let report = prepare_swarms(&rig.bridge, &|| true).unwrap();
        assert!(report.ready.iter().any(|p| p.id == a.id));
        assert!(report.blocked.contains(&b.id));
        assert!(rig.bridge.kitchen_of(&b).is_err());
    }
}
