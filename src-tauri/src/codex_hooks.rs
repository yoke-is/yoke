//! The Codex hooks `bd init` writes in a project's `.codex/hooks.json`. Codex stops every agent
//! started in the folder to ask whether they may run, so new projects are set up without them
//! (`BD_INIT_SCRIPT` in `bridge.rs`), and Yoke removes them here from a project that has them. Only
//! a file that is exactly bd's goes. Each removal is a logged project action; its Undo puts the file
//! back, and Yoke then leaves it there. Nothing is committed: git shows the removal, and a new
//! worktree has the file until the person commits it.

use crate::applog;
use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::quote::sh_quote;
use crate::store::{ActionKind, Project, ProjectAction};

const SCRIPT: &str = include_str!("bd_codex_hooks.sh");

/// Run one of the script's functions in the project's folder, on the Mac that holds it.
fn run(b: &KitchenBridge, p: &Project, function: &str) -> Result<String> {
    let script = format!(
        "set -- {}\n{SCRIPT}cd \"$1\" && {function}",
        sh_quote(&p.folder)
    );
    let out = b.run_script(&p.kitchen.host, &script)?;
    if !out.success() {
        return Err(BridgeError::Failed(out.stderr.trim().to_string()));
    }
    Ok(out.stdout.trim().to_string())
}

/// Look once at every project this Mac hosts, on whichever Mac its folder is. A Mac that can't be
/// reached is tried at the next launch.
pub fn clean_all(b: &KitchenBridge, hosts: &dyn Fn(&str) -> bool, running: &dyn Fn() -> bool) {
    for p in b.store().load_projects().ok().flatten().unwrap_or_default() {
        if !running() {
            return;
        }
        if hosts(&p.id) {
            clean(b, &p);
        }
    }
}

/// Remove bd's Codex hooks from project `p`, unless the person once put them back.
pub fn clean(b: &KitchenBridge, p: &Project) {
    if let Err(e) = remove(b, p) {
        applog::write(&format!("Codex hooks in {}: {e}", p.name));
    }
}

/// Set up beads in project `p`, and take away a hooks file that came with its folder.
pub fn bd_init(b: &KitchenBridge, p: &Project) -> Result<String> {
    let said = b.bd_init(p)?;
    clean(b, p);
    Ok(said)
}

fn remove(b: &KitchenBridge, p: &Project) -> Result<Option<ProjectAction>> {
    let kept =
        |a: &ProjectAction| a.project == p.id && a.kind == ActionKind::CodexHooks && a.undone;
    if p.folder.trim().is_empty() || b.store().actions()?.iter().any(kept) {
        return Ok(None);
    }
    if run(b, p, "drop_bd_codex_hooks")? != "removed" {
        return Ok(None);
    }
    let file = format!("{}/.codex/hooks.json", p.folder.trim_end_matches('/'));
    let mut a = crate::team::action(
        &p.id,
        ActionKind::CodexHooks,
        format!("Removed {file}, which made Codex agents here stop and ask about hooks. If it is in git, commit the removal so new worktrees leave it out too."),
        None,
        p.kitchen.clone(),
    );
    a.file = Some(file);
    // Unlogged, the removal would have no Undo: put the file back.
    if let Err(e) = b.store().log_action(&a) {
        run(b, p, "restore_bd_codex_hooks")?;
        return Err(e.into());
    }
    Ok(Some(a))
}

/// Undo logged removal `a` in project `now`: put bd's file back, unless another is there.
pub fn undo(b: &KitchenBridge, a: &ProjectAction, now: Option<&Project>) -> Result<()> {
    let here = |p: &&Project| {
        p.kitchen.host == a.after.host
            && a.file.as_deref()
                == Some(&format!(
                    "{}/.codex/hooks.json",
                    p.folder.trim_end_matches('/')
                ))
    };
    let Some(p) = now.filter(here) else {
        return Err(BridgeError::Invalid(
            "The project has another folder now, so this can't be undone.".into(),
        ));
    };
    match run(b, p, "restore_bd_codex_hooks")?.as_str() {
        "changed" => Err(BridgeError::Invalid(
            "This project has another .codex/hooks.json now, so Yoke left it as it is.".into(),
        )),
        _ => Ok(()),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::store::LOCAL;
    use std::fs;
    use std::path::Path;

    /// The file bd 1.2.2 writes.
    pub(crate) fn bds() -> String {
        let json = SCRIPT.split('\'').nth(1).unwrap();
        let hooks: serde_json::Value = serde_json::from_str(json).unwrap();
        let on = hooks["hooks"].as_object().unwrap();
        let commands: Vec<_> = on
            .values()
            .map(|h| h[0]["hooks"][0]["command"].as_str().unwrap())
            .collect();
        assert_eq!(
            commands,
            [
                "bd codex-hook PostCompact",
                "bd codex-hook PreCompact",
                "bd codex-hook SessionStart",
                "bd codex-hook UserPromptSubmit"
            ]
        );
        format!("{json}\n")
    }

    /// A project whose `.codex` holds bd's settings and, with `hooks`, that hooks file.
    fn project(rig: &Rig, name: &str, hooks: Option<&str>) -> Project {
        let codex = rig.dir.path().join(name).join(".codex");
        fs::create_dir_all(&codex).unwrap();
        fs::write(codex.join("config.toml"), "[features]\nhooks = true\n").unwrap();
        if let Some(hooks) = hooks {
            fs::write(codex.join("hooks.json"), hooks).unwrap();
        }
        let folder = rig.dir.path().join(name);
        let mut p = rig.project(LOCAL, "chef", folder.to_str().unwrap());
        p.id = name.into();
        rig.bridge
            .store()
            .save_projects(std::slice::from_ref(&p))
            .unwrap();
        p
    }

    fn hooks(p: &Project) -> Option<String> {
        fs::read_to_string(format!("{}/.codex/hooks.json", p.folder)).ok()
    }

    #[test]
    fn only_bds_own_file_is_removed_and_the_rest_of_the_folder_stays() {
        let rig = Rig::new();
        let bds = bds();
        let another = bds.replace(
            "\"hooks\": {\n    \"Post",
            "\"hooks\": {\n    \"Stop\": [],\n    \"Post",
        );
        let changed = bds.replace("codex-hook PreCompact", "codex-hook PreCompact; echo mine");
        assert!(another != bds && changed != bds);
        let (longer, shorter) = (format!("{bds}\n"), bds.trim_end().to_string());
        for (name, holds, goes) in [
            ("bds", Some(&bds), true),
            ("another", Some(&another), false),
            ("changed", Some(&changed), false),
            ("longer", Some(&longer), false),
            ("shorter", Some(&shorter), false),
            ("none", None, false),
        ] {
            let p = project(&rig, name, holds.map(String::as_str));
            assert_eq!(remove(&rig.bridge, &p).unwrap().is_some(), goes, "{name}");
            assert_eq!(hooks(&p).as_ref(), holds.filter(|_| !goes), "{name}");
            assert!(Path::new(&p.folder).join(".codex/config.toml").exists());
        }
        // One the folder only links to is some other place's.
        let shared = project(&rig, "shared", Some(&bds));
        let linked = rig.dir.path().join("linked");
        fs::create_dir(&linked).unwrap();
        std::os::unix::fs::symlink(format!("{}/.codex", shared.folder), linked.join(".codex"))
            .unwrap();
        let p = rig.project(LOCAL, "chef", linked.to_str().unwrap());
        assert!(remove(&rig.bridge, &p).unwrap().is_none());
        assert_eq!(hooks(&shared), Some(bds.clone()));
        // The home folder's .codex is every project's.
        let home = rig.bridge.run_script(LOCAL, "printf %s \"$HOME\"").unwrap();
        let p = rig.project(LOCAL, "chef", &home.stdout);
        fs::create_dir_all(format!("{}/.codex", p.folder)).unwrap();
        fs::write(format!("{}/.codex/hooks.json", p.folder), &bds).unwrap();
        assert!(remove(&rig.bridge, &p).unwrap().is_none());
        assert_eq!(hooks(&p), Some(bds));
    }

    #[test]
    fn undo_puts_the_file_back_for_good_and_never_over_another() {
        let rig = Rig::new();
        let p = project(&rig, "yoke", Some(&bds()));
        clean_all(&rig.bridge, &|_| true, &|| true);
        assert_eq!(hooks(&p), None);
        let a = crate::team::last_undoable(&rig.bridge, "yoke")
            .unwrap()
            .unwrap();
        assert_eq!(a.kind, ActionKind::CodexHooks);
        assert!(a
            .summary
            .contains(&format!("{}/.codex/hooks.json", p.folder)));

        let file = format!("{}/.codex/hooks.json", p.folder);
        for mine in ["mine".to_string(), format!("{}\n", bds())] {
            fs::write(&file, &mine).unwrap();
            assert!(crate::team::undo(&rig.bridge, &a.id).is_err());
            assert_eq!(hooks(&p), Some(mine));
        }
        fs::remove_file(&file).unwrap();
        crate::team::undo(&rig.bridge, &a.id).unwrap();
        assert_eq!(hooks(&p), Some(bds()));
        clean_all(&rig.bridge, &|_| true, &|| true);
        assert_eq!(hooks(&p), Some(bds()), "the person wants it");
        assert_eq!(
            crate::team::last_undoable(&rig.bridge, "yoke").unwrap(),
            None
        );
    }

    #[test]
    fn adding_a_folder_that_has_the_file_shows_its_removal_with_its_undo() {
        let mut rig = Rig::new();
        // With no swarm to start, so the add asks nothing of kitchen.
        rig.take_agent_tools();
        let folder = rig.dir.path().join("cloned");
        fs::create_dir_all(folder.join(".codex")).unwrap();
        fs::create_dir(folder.join(".beads")).unwrap();
        fs::write(folder.join(".codex/hooks.json"), bds()).unwrap();
        let p = crate::setup::add_project(
            &rig.bridge,
            rig.dir.path(),
            LOCAL,
            folder.to_str().unwrap(),
            "Cloned",
            Default::default(),
            false,
        )
        .unwrap();
        assert_eq!(hooks(&p), None);
        let open = || crate::team::last_undoable(&rig.bridge, &p.id).unwrap();
        let logged = || rig.bridge.store().actions().unwrap();
        let removed = open().unwrap_or_else(|| panic!("{:?}", logged()));
        assert_eq!(removed.kind, ActionKind::CodexHooks);
        rig.bridge.store().dismiss(&removed.id).unwrap();
        assert_eq!(
            open().map(|a| a.kind),
            Some(ActionKind::Added),
            "{:?}",
            logged()
        );
    }

    #[test]
    fn a_project_given_its_own_swarm_shows_the_removal_and_then_the_move() {
        let rig = Rig::new();
        let anchor = rig.project(LOCAL, "shared", "/anchor");
        let mut p = project(&rig, "yoke", Some(&bds()));
        p.kitchen = anchor.kitchen.clone();
        fs::create_dir(format!("{}/.beads", p.folder)).unwrap();
        rig.kitchen_cases(&format!(
            "  ls) echo '{{\"kitchens\":[{{\"id\":\"g1\",\"name\":\"own\",\"cwd\":\"{}\",\"running\":true}}]}}' ;;",
            p.folder
        ));
        rig.bridge
            .store()
            .save_projects(&[anchor, p.clone()])
            .unwrap();
        let told = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let heard = std::sync::Arc::clone(&told);
        rig.bridge
            .store()
            .on_action(move |id| heard.lock().unwrap().push(id.to_string()));
        let moved = crate::team::give_own_team(&rig.bridge, "yoke").unwrap();
        assert_eq!(hooks(&p), None);
        let open = || crate::team::last_undoable(&rig.bridge, "yoke").unwrap();
        let removed = open().unwrap();
        assert_eq!(removed.kind, ActionKind::CodexHooks);
        // The window hears of both, so neither waits for a restart to show, and of each one closed.
        assert_eq!(told.lock().unwrap().len(), 2);
        let store = rig.bridge.store();
        store.dismiss(&removed.id).unwrap();
        assert_eq!(*told.lock().unwrap(), ["yoke", "yoke", "yoke"]);
        store.mark_undone(&moved.id).unwrap();
        assert_eq!(told.lock().unwrap().len(), 4);
        assert!(store.mark_undone(&moved.id).is_err());
        assert_eq!(told.lock().unwrap().len(), 4);
        store.reopen(&moved.id).unwrap();
        assert_eq!(told.lock().unwrap().len(), 5);
        assert_eq!(open().unwrap().id, moved.id);
    }

    #[test]
    fn a_removal_logged_before_a_move_keeps_its_undo_after_the_move_is_closed() {
        let rig = Rig::new();
        let p = project(&rig, "yoke", None);
        let log = |kind| {
            crate::team::log(
                &rig.bridge,
                "yoke",
                kind,
                "Did it.".into(),
                None,
                p.kitchen.clone(),
            )
            .unwrap()
            .id
        };
        let added = log(ActionKind::Added);
        let removed = log(ActionKind::CodexHooks);
        let moved = log(ActionKind::OwnTeam);
        let open = || {
            crate::team::last_undoable(&rig.bridge, "yoke")
                .unwrap()
                .map(|a| a.id)
        };
        let close = |id: &str| rig.bridge.store().dismiss(id).unwrap();
        assert_eq!(open(), Some(moved.clone()));
        close(&moved);
        assert_eq!(open(), Some(removed.clone()));
        close(&removed);
        // The add came before the move, so its Undo stays gone.
        assert_eq!(open(), None, "{added}");
    }

    #[test]
    fn setting_up_beads_removes_a_file_that_came_with_the_folder() {
        let rig = Rig::new();
        let p = project(&rig, "yoke", Some(&bds()));
        fs::create_dir(format!("{}/.beads", p.folder)).unwrap();
        bd_init(&rig.bridge, &p).unwrap();
        assert_eq!(hooks(&p), None);
        assert_eq!(rig.bridge.store().actions().unwrap().len(), 1);
    }

    #[test]
    fn a_project_joined_from_another_host_or_a_stop_is_left_alone() {
        let rig = Rig::new();
        let p = project(&rig, "yoke", Some(&bds()));
        clean_all(&rig.bridge, &|_| false, &|| true);
        clean_all(&rig.bridge, &|_| true, &|| false);
        assert_eq!(hooks(&p), Some(bds()));
    }

    #[test]
    fn a_removal_that_cant_be_logged_is_put_back() {
        let rig = Rig::new();
        let p = project(&rig, "yoke", Some(&bds()));
        // The log can be read but not written.
        use std::os::unix::fs::PermissionsExt;
        let dir = rig.bridge.store().dir().to_path_buf();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o500)).unwrap();
        let logged = remove(&rig.bridge, &p);
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(logged.is_err(), "{logged:?}");
        assert_eq!(hooks(&p), Some(bds()));
    }
}
