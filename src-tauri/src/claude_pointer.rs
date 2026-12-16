//! A project's CLAUDE.md as a one-line pointer to its AGENTS.md. Claude Code reads CLAUDE.md,
//! not AGENTS.md, so in a folder with only AGENTS.md its agents get none of those instructions;
//! `@AGENTS.md` makes Claude Code read AGENTS.md in its place. Yoke writes the pointer only into a
//! project on this Mac whose folder has AGENTS.md and no CLAUDE.md, never over an existing one.
//! Each write is a logged project action, and its Undo deletes the file only while it still
//! holds just that one line.

use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::store::{ActionKind, Project, ProjectAction};
use std::fs;
use std::io::{ErrorKind, Write as _};
use std::path::{Path, PathBuf};

pub const POINTER: &str = "@AGENTS.md\n";

/// The project's AGENTS.md and CLAUDE.md, for a project on this Mac with a folder.
fn files(p: &Project) -> Option<(PathBuf, PathBuf)> {
    if !p.is_local() || p.folder.trim().is_empty() {
        return None;
    }
    let dir = Path::new(&p.folder);
    Some((dir.join("AGENTS.md"), dir.join("CLAUDE.md")))
}

/// Nothing at all at `path`: not a file, a folder or a link, even a broken one.
fn absent(path: &Path) -> bool {
    matches!(fs::symlink_metadata(path), Err(e) if e.kind() == ErrorKind::NotFound)
}

/// Whether to offer the pointer for `p`: its folder has AGENTS.md and no CLAUDE.md.
pub fn wanted(p: &Project) -> bool {
    files(p).is_some_and(|(agents, claude)| agents.is_file() && absent(&claude))
}

/// Whether to offer the pointer for project `id`.
pub fn offer(b: &KitchenBridge, id: &str) -> Result<bool> {
    let projects = b.store().load_projects()?.unwrap_or_default();
    Ok(projects.iter().find(|p| p.id == id).is_some_and(wanted))
}

/// Write the pointer into project `id`'s folder and log it, so it can be undone.
pub fn point(b: &KitchenBridge, id: &str) -> Result<ProjectAction> {
    let p = b
        .store()
        .get_project(id)
        .map_err(|_| BridgeError::Invalid("that project isn't in Yoke".into()))?;
    let Some((agents, claude)) = files(&p) else {
        return Err(BridgeError::Invalid(
            "Yoke can only write CLAUDE.md for a project on this Mac.".into(),
        ));
    };
    if !agents.is_file() {
        return Err(BridgeError::Invalid(
            "This project's folder has no AGENTS.md to point at.".into(),
        ));
    }
    // create_new: a CLAUDE.md that appeared since the offer is never written over.
    let mut f = match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&claude)
    {
        Ok(f) => f,
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {
            return Err(BridgeError::Invalid(
                "This project's folder already has a CLAUDE.md, so Yoke left it as it is.".into(),
            ))
        }
        Err(e) => {
            eprintln!("yoke: writing {}: {e}", claude.display());
            return Err(couldnt("write"));
        }
    };
    if let Err(e) = f.write_all(POINTER.as_bytes()) {
        drop(f);
        eprintln!("yoke: writing {}: {e}", claude.display());
        // Created just now, so whatever part was written is Yoke's own to take back.
        let _ = fs::remove_file(&claude);
        return Err(couldnt("write"));
    }
    let mut a = crate::team::action(
        &p.id,
        ActionKind::ClaudePointer,
        format!(
            "Wrote {} with one line, @AGENTS.md, so Claude agents read this project's AGENTS.md.",
            claude.display()
        ),
        None,
        p.kitchen.clone(),
    );
    a.file = Some(claude.display().to_string());
    // Unlogged, the file would have no Undo: take it back out.
    if let Err(e) = b.store().log_action(&a) {
        eprintln!("yoke: logging the CLAUDE.md pointer: {e}");
        if is_pointer(&claude) {
            let _ = fs::remove_file(&claude);
        }
        return Err(BridgeError::Invalid(
            "Yoke couldn't record this change, so it took CLAUDE.md back out.".into(),
        ));
    }
    Ok(a)
}

fn couldnt(what: &str) -> BridgeError {
    BridgeError::Invalid(format!(
        "Yoke couldn't {what} CLAUDE.md in this project's folder. Check that the folder is there and you can change it."
    ))
}

fn changed() -> BridgeError {
    BridgeError::Invalid(
        "CLAUDE.md has changed since Yoke wrote it, so Yoke won't delete it. Edit or delete it yourself."
            .into(),
    )
}

/// Whether `claude` holds just the pointer line.
fn is_pointer(claude: &Path) -> bool {
    fs::read_to_string(claude).is_ok_and(|t| t.trim_end() == POINTER.trim_end())
}

/// Undo logged pointer `a`: delete the CLAUDE.md it wrote while that still holds just
/// `@AGENTS.md`. One already gone counts as undone.
pub fn undo(a: &ProjectAction) -> Result<()> {
    let Some(claude) = a.file.as_deref().map(Path::new) else {
        return Err(BridgeError::Invalid("there's nothing to undo".into()));
    };
    // What is there is checked before reading it: a link, folder or pipe now means it changed.
    match fs::symlink_metadata(claude) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        Err(e) => {
            eprintln!("yoke: reading {}: {e}", claude.display());
            return Err(couldnt("read"));
        }
        Ok(m) if !m.file_type().is_file() => return Err(changed()),
        Ok(_) => {}
    }
    match fs::read_to_string(claude) {
        Err(e) if e.kind() == ErrorKind::InvalidData => return Err(changed()),
        Err(e) => {
            eprintln!("yoke: reading {}: {e}", claude.display());
            return Err(couldnt("read"));
        }
        Ok(t) if t.trim_end() != POINTER.trim_end() => return Err(changed()),
        Ok(_) => {}
    }
    fs::remove_file(claude).map_err(|e| {
        eprintln!("yoke: deleting {}: {e}", claude.display());
        couldnt("delete")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::store::{KitchenRef, LOCAL};

    fn project(host: &str, folder: &Path) -> Project {
        Project {
            id: "yoke".into(),
            name: "Yoke".into(),
            folder: folder.display().to_string(),
            kitchen: KitchenRef {
                host: host.into(),
                name: "yoke".into(),
            },
            chief: String::new(),
            subtitle: String::new(),
            remote_agent: None,
            improving: false,
        }
    }

    /// A rig with one project on this Mac, in a folder holding AGENTS.md.
    fn rig() -> (Rig, tempfile::TempDir) {
        let rig = Rig::new();
        let folder = tempfile::tempdir().unwrap();
        fs::write(folder.path().join("AGENTS.md"), "# Rules\n").unwrap();
        rig.bridge
            .store()
            .save_projects(&[project(LOCAL, folder.path())])
            .unwrap();
        (rig, folder)
    }

    fn claude(folder: &tempfile::TempDir) -> PathBuf {
        folder.path().join("CLAUDE.md")
    }

    #[test]
    fn the_pointer_is_offered_only_beside_agents_md_with_no_claude_md() {
        let folder = tempfile::tempdir().unwrap();
        let p = project(LOCAL, folder.path());
        assert!(!wanted(&p), "no AGENTS.md");
        fs::write(folder.path().join("AGENTS.md"), "x").unwrap();
        assert!(wanted(&p));
        assert!(!wanted(&project("imac", folder.path())), "another Mac");
        std::os::unix::fs::symlink("nowhere", folder.path().join("CLAUDE.md")).unwrap();
        assert!(!wanted(&p), "even a broken link counts as a CLAUDE.md");
    }

    #[test]
    fn pointing_writes_one_line_and_logs_it_with_an_undo() {
        let (rig, folder) = rig();
        assert!(offer(&rig.bridge, "yoke").unwrap());
        let a = point(&rig.bridge, "yoke").unwrap();
        assert_eq!(fs::read_to_string(claude(&folder)).unwrap(), "@AGENTS.md\n");
        assert_eq!(a.kind, ActionKind::ClaudePointer);
        assert!(a.summary.contains("@AGENTS.md"), "{}", a.summary);
        assert!(!offer(&rig.bridge, "yoke").unwrap());
        let latest = crate::team::last_undoable(&rig.bridge, "yoke").unwrap();
        assert_eq!(latest.as_ref(), Some(&a));

        crate::team::undo(&rig.bridge, &a.id).unwrap();
        assert!(!claude(&folder).exists());
        assert_eq!(
            fs::read_to_string(folder.path().join("AGENTS.md")).unwrap(),
            "# Rules\n"
        );
        assert!(crate::team::last_undoable(&rig.bridge, "yoke")
            .unwrap()
            .is_none());
    }

    #[test]
    fn an_existing_claude_md_is_never_written_over() {
        let (rig, folder) = rig();
        fs::write(claude(&folder), "my own\n").unwrap();
        let e = point(&rig.bridge, "yoke").unwrap_err().to_string();
        assert!(e.contains("already has a CLAUDE.md"), "{e}");
        assert_eq!(fs::read_to_string(claude(&folder)).unwrap(), "my own\n");
        assert!(rig.bridge.store().actions().unwrap().is_empty());
    }

    #[test]
    fn undo_after_an_edit_keeps_the_file_and_the_undo() {
        let (rig, folder) = rig();
        let a = point(&rig.bridge, "yoke").unwrap();
        fs::write(claude(&folder), "@AGENTS.md\nAlso: be brief.\n").unwrap();
        let e = crate::team::undo(&rig.bridge, &a.id)
            .unwrap_err()
            .to_string();
        assert!(e.contains("changed since"), "{e}");
        assert_eq!(
            fs::read_to_string(claude(&folder)).unwrap(),
            "@AGENTS.md\nAlso: be brief.\n"
        );
        // Refused, so it can still be undone once the person puts the line back.
        fs::write(claude(&folder), "@AGENTS.md\n").unwrap();
        crate::team::undo(&rig.bridge, &a.id).unwrap();
        assert!(!claude(&folder).exists());
    }

    #[test]
    fn undo_of_a_pointer_already_deleted_succeeds() {
        let (rig, folder) = rig();
        let a = point(&rig.bridge, "yoke").unwrap();
        fs::remove_file(claude(&folder)).unwrap();
        crate::team::undo(&rig.bridge, &a.id).unwrap();
    }

    #[test]
    fn a_pointer_that_cant_be_logged_is_taken_back_out() {
        let (rig, folder) = rig();
        // A folder where the log file goes makes writing the log fail.
        fs::create_dir(rig.bridge.store().dir().join("project-actions.json")).unwrap();
        assert!(point(&rig.bridge, "yoke").is_err());
        assert!(!claude(&folder).exists());
    }

    #[test]
    fn an_earlier_undo_comes_back_once_the_pointer_is_undone_or_closed() {
        let (rig, folder) = rig();
        let added = crate::team::log(
            &rig.bridge,
            "yoke",
            ActionKind::Added,
            "Added Yoke".into(),
            None,
            project(LOCAL, folder.path()).kitchen,
        )
        .unwrap();
        let a = point(&rig.bridge, "yoke").unwrap();
        let latest = || crate::team::last_undoable(&rig.bridge, "yoke").unwrap();
        assert_eq!(
            latest(),
            Some(a.clone()),
            "the pointer holds the slot while open"
        );
        crate::team::undo(&rig.bridge, &a.id).unwrap();
        assert_eq!(latest(), Some(added.clone()));

        let again = point(&rig.bridge, "yoke").unwrap();
        crate::team::dismiss(&rig.bridge, &again.id).unwrap();
        assert_eq!(latest(), Some(added));
    }

    #[test]
    fn point_refuses_another_mac_and_a_folder_without_agents_md() {
        let (rig, folder) = rig();
        let elsewhere = project("imac", folder.path());
        rig.bridge.store().save_projects(&[elsewhere]).unwrap();
        assert!(point(&rig.bridge, "yoke")
            .unwrap_err()
            .to_string()
            .contains("on this Mac"));
        fs::remove_file(folder.path().join("AGENTS.md")).unwrap();
        rig.bridge
            .store()
            .save_projects(&[project(LOCAL, folder.path())])
            .unwrap();
        assert!(point(&rig.bridge, "yoke")
            .unwrap_err()
            .to_string()
            .contains("no AGENTS.md"));
        assert!(!claude(&folder).exists());
    }

    #[test]
    fn undo_deletes_the_file_it_wrote_even_after_the_project_moved() {
        let (rig, folder) = rig();
        let a = point(&rig.bridge, "yoke").unwrap();
        let other = tempfile::tempdir().unwrap();
        fs::write(other.path().join("CLAUDE.md"), POINTER).unwrap();
        rig.bridge
            .store()
            .save_projects(&[project(LOCAL, other.path())])
            .unwrap();
        crate::team::undo(&rig.bridge, &a.id).unwrap();
        assert!(!claude(&folder).exists());
        assert!(
            other.path().join("CLAUDE.md").exists(),
            "not the one it wrote"
        );
    }

    #[test]
    fn undo_calls_a_file_that_is_no_longer_text_or_a_file_or_a_link_changed() {
        let (rig, folder) = rig();
        let a = point(&rig.bridge, "yoke").unwrap();
        fs::write(claude(&folder), [0xff, 0xfe, 0x00]).unwrap();
        let e = crate::team::undo(&rig.bridge, &a.id)
            .unwrap_err()
            .to_string();
        assert!(e.contains("changed since"), "{e}");
        fs::remove_file(claude(&folder)).unwrap();
        fs::create_dir(claude(&folder)).unwrap();
        let e = crate::team::undo(&rig.bridge, &a.id)
            .unwrap_err()
            .to_string();
        assert!(e.contains("changed since"), "{e}");
        fs::remove_dir(claude(&folder)).unwrap();
        std::os::unix::fs::symlink("nowhere", claude(&folder)).unwrap();
        let e = crate::team::undo(&rig.bridge, &a.id)
            .unwrap_err()
            .to_string();
        assert!(e.contains("changed since"), "a broken link: {e}");
        assert!(
            fs::symlink_metadata(claude(&folder)).is_ok(),
            "left in place"
        );
    }
}
