//! Restoring a project's `.env` file from its 1Password backup, and undoing that.
//!
//! A restore never leaves the project and never leaves a restored secret committable:
//! the path is checked against the scan's rules and every folder on the way must be the
//! project's own (no symlinks); a file git tracks is never restored over; the download lands
//! in a fresh 0700 folder inside the project's git dir, never beside the target; an ignore rule
//! goes into `info/exclude` before the file appears; and a file it replaces is kept beside it
//! as `<name>.yoke-replaced`, which also blocks a second overwrite until that one is undone.

use crate::envbackup::Backup;
use crate::envfiles::{self, git_run, REPLACED_SUFFIX};
use crate::onepassword::{OpError, OpOutput};
use serde::Serialize;
use std::fs;
use std::io;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};

pub fn document_get_argv(item: &str, vault: &str, out: &Path) -> Vec<String> {
    ["document", "get", item, "--vault", vault, "--out-file"]
        .iter()
        .map(|s| s.to_string())
        .chain([out.to_string_lossy().into_owned()])
        .collect()
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Outcome {
    /// The file is the backup now. `replaced`: the earlier file is kept as `<name>.yoke-replaced`.
    /// `excluded`: lines Yoke added to `info/exclude`, which Undo takes out again.
    Restored {
        sha256: String,
        replaced: bool,
        excluded: Vec<String>,
    },
    /// The file here already matches the backup; nothing changed.
    Same,
    /// The file here differs from the backup, and replacing it wasn't asked for.
    Differs,
    Failed {
        message: String,
    },
}

fn failed(m: impl Into<String>) -> Outcome {
    Outcome::Failed { message: m.into() }
}

/// Where `rel` goes under `root`: the folder on the way and the file must be the project's own,
/// never a symlink. The file may not exist yet, nor its folder; `make` makes a missing folder.
pub fn target_in(root: &Path, rel: &str, make: bool) -> io::Result<PathBuf> {
    let invalid = |m: &str| io::Error::new(io::ErrorKind::InvalidInput, m.to_string());
    if !envfiles::is_env_path(rel) {
        return Err(invalid("that isn't a .env path in the project"));
    }
    let mut at = root.canonicalize()?;
    let parts: Vec<&str> = rel.split('/').collect();
    if let [dir, _] = parts.as_slice() {
        at.push(dir);
        match fs::symlink_metadata(&at) {
            Ok(m) if m.file_type().is_symlink() => {
                return Err(invalid("a symlinked folder isn't the project's own"))
            }
            Ok(m) if !m.is_dir() => return Err(invalid("that folder is a file")),
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                if make {
                    fs::create_dir(&at)?;
                }
            }
            Err(e) => return Err(e),
        }
    }
    at.push(parts[parts.len() - 1]);
    match fs::symlink_metadata(&at) {
        Ok(m) if !m.file_type().is_file() => Err(invalid("a symlink or folder is in the way")),
        _ => Ok(at),
    }
}

fn replaced_of(target: &Path) -> PathBuf {
    let mut name = target.file_name().unwrap_or_default().to_os_string();
    name.push(REPLACED_SUFFIX);
    target.with_file_name(name)
}

/// A gitignore pattern matching exactly `path` from the repository's top.
pub fn exclude_line(prefix: &str, rel: &str) -> String {
    let mut line = String::from("/");
    for ch in format!("{prefix}{rel}").chars() {
        if matches!(ch, '\\' | '[' | ']' | '*' | '?') {
            line.push('\\');
        }
        line.push(ch);
    }
    line
}

fn git_out(root: &Path, git: &str, args: &[&str]) -> io::Result<String> {
    let argv: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    let out = git_run(root, git, &argv, None)?;
    if out.code != Some(0) {
        return Err(io::Error::other(format!("git {} didn't answer", args[0])));
    }
    Ok(out.stdout)
}

/// `git rev-parse --git-path <name>`, as a path (git answers relative to the folder it ran in).
fn git_path(root: &Path, git: &str, name: &str) -> io::Result<PathBuf> {
    let p = git_out(root, git, &["rev-parse", "--git-path", name])?;
    Ok(root.join(p.trim_end_matches('\n')))
}

fn is_ignored(root: &Path, git: &str, rel: &str) -> io::Result<bool> {
    let argv: Vec<String> = ["check-ignore", "-q", "--", rel]
        .iter()
        .map(|s| s.to_string())
        .collect();
    match git_run(root, git, &argv, None)?.code {
        Some(0) => Ok(true),
        Some(1) => Ok(false),
        _ => Err(io::Error::other("git check-ignore didn't answer")),
    }
}

fn is_tracked(root: &Path, git: &str, rel: &str) -> io::Result<bool> {
    Ok(!git_out(root, git, &["ls-files", "-z", "--", rel])?.is_empty())
}

/// Append `lines` to the exclude file, on a line of their own.
fn add_lines(file: &Path, lines: &[String]) -> io::Result<()> {
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir)?;
    }
    let mut text = fs::read_to_string(file).or_else(|e| match e.kind() {
        io::ErrorKind::NotFound => Ok(String::new()),
        _ => Err(e),
    })?;
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    for l in lines {
        text.push_str(l);
        text.push('\n');
    }
    fs::write(file, text)
}

/// Take out one copy of each of `lines`, matching whole lines, and nothing else.
pub fn remove_lines(file: &Path, lines: &[String]) -> io::Result<()> {
    if lines.is_empty() {
        return Ok(());
    }
    let text = fs::read_to_string(file)?;
    let mut left: Vec<&str> = text.lines().collect();
    for l in lines {
        if let Some(i) = left.iter().rposition(|x| x == l) {
            left.remove(i);
        }
    }
    let mut out = left.join("\n");
    if !out.is_empty() {
        out.push('\n');
    }
    fs::write(file, out)
}

/// A fresh 0700 folder, removed with everything in it when this goes away.
struct Scratch(PathBuf);

impl Scratch {
    fn new(parent: &Path) -> io::Result<Scratch> {
        fs::create_dir_all(parent)?;
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700))?;
        let dir = parent.join(ulid::Ulid::new().to_string());
        fs::create_dir(&dir)?;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
        Ok(Scratch(dir))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub struct Target<'a> {
    pub root: &'a Path,
    pub git: &'a str,
    pub vault: &'a str,
}

/// Restore `path` from its backup in `saved`. A file here that differs is replaced only when
/// `overwrite`; otherwise the answer is `Differs` and nothing changes.
pub fn restore(
    op: &dyn Fn(Vec<String>) -> Result<OpOutput, OpError>,
    t: &Target,
    saved: &[Backup],
    path: &str,
    overwrite: bool,
) -> Outcome {
    match restore_inner(op, t, saved, path, overwrite) {
        Ok(o) => o,
        Err(e) => failed(e),
    }
}

fn restore_inner(
    op: &dyn Fn(Vec<String>) -> Result<OpOutput, OpError>,
    t: &Target,
    saved: &[Backup],
    path: &str,
    overwrite: bool,
) -> Result<Outcome, String> {
    let items: Vec<&Backup> = saved
        .iter()
        .filter(|b| b.path.as_deref() == Some(path))
        .collect();
    let item = match items.as_slice() {
        [] => return Err("there's no backup of it in 1Password".into()),
        [b] => b,
        _ => return Err("there are two backups of it in 1Password: keep one there first".into()),
    };
    let root = t
        .root
        .canonicalize()
        .map_err(|_| "Yoke couldn't open the project folder".to_string())?;
    let git_err = |_| "git didn't answer".to_string();
    if !envfiles::is_repo(&root, t.git, envfiles::git_redirected()).map_err(git_err)? {
        return Err("restoring needs the project to be a git repository".into());
    }
    // The folder, if missing, is made only just before the file goes in, so a refusal leaves none.
    let target = target_in(&root, path, false).map_err(|e| e.to_string())?;
    if is_tracked(&root, t.git, path).map_err(git_err)? {
        return Err("git tracks it, so it isn't restored over".into());
    }
    let scratch_parent = git_path(&root, t.git, "yoke-restore").map_err(git_err)?;
    let exclude = git_path(&root, t.git, "info/exclude").map_err(git_err)?;
    // Paths are at most one folder deep, so a missing folder's place on disk is the root's.
    let parent = target.parent().unwrap_or(&root).to_path_buf();
    let parent_missing = !parent.exists();
    let folder: &Path = if parent_missing { &root } else { &parent };
    let same_disk = |a: &Path, b: &Path| -> io::Result<bool> {
        Ok(fs::metadata(a)?.dev() == fs::metadata(b)?.dev())
    };
    let git_dir = scratch_parent.parent().unwrap_or(&root);
    if !same_disk(git_dir, folder).map_err(|_| "Yoke couldn't look at the git folder")? {
        return Err(
            "the project's git folder is on another disk, so Yoke can't restore safely here".into(),
        );
    }

    // Download into the git dir: nothing there is scanned or committable.
    let scratch = Scratch::new(&scratch_parent)
        .map_err(|_| "Yoke couldn't make a private folder for the download")?;
    let download = scratch.0.join("download");
    op(document_get_argv(&item.item, t.vault, &download)).map_err(|e| e.to_string())?;
    fs::set_permissions(&download, fs::Permissions::from_mode(0o600))
        .map_err(|_| "the download didn't arrive")?;
    let sha256 = envfiles::sha256_file(&download).map_err(|_| "the download didn't arrive")?;

    let exists = fs::symlink_metadata(&target).is_ok();
    if exists {
        let here =
            envfiles::sha256_file(&target).map_err(|_| "Yoke couldn't read the file here")?;
        if here == sha256 {
            return Ok(Outcome::Same);
        }
        if !overwrite {
            return Ok(Outcome::Differs);
        }
        if fs::symlink_metadata(replaced_of(&target)).is_ok() {
            return Err("undo the earlier restore, or delete its replaced copy, first".into());
        }
    }

    // The ignore rule goes in before the file exists, so it is never committable.
    let prefix = git_out(&root, t.git, &["rev-parse", "--show-prefix"])
        .map_err(git_err)?
        .trim_end_matches('\n')
        .to_string();
    let mut excluded = Vec::new();
    for rel in [path.to_string(), format!("{path}{REPLACED_SUFFIX}")] {
        if !is_ignored(&root, t.git, &rel).map_err(git_err)? {
            excluded.push(exclude_line(&prefix, &rel));
        }
    }
    add_lines(&exclude, &excluded).map_err(|_| "Yoke couldn't add the ignore rule")?;
    // A .gitignore rule beats info/exclude: check both the file and the copy it may leave.
    let mut still_open = !is_ignored(&root, t.git, path).map_err(git_err)?;
    if exists {
        still_open |=
            !is_ignored(&root, t.git, &format!("{path}{REPLACED_SUFFIX}")).map_err(git_err)?;
    }
    if still_open {
        let _ = remove_lines(&exclude, &excluded);
        return Err(
            "a rule in the project un-ignores it, so a restored copy could be committed".into(),
        );
    }

    if parent_missing {
        if let Err(e) = target_in(&root, path, true) {
            let _ = remove_lines(&exclude, &excluded);
            return Err(e.to_string());
        }
    }
    let old = replaced_of(&target);
    if exists {
        if fs::rename(&target, &old).is_err() {
            let _ = remove_lines(&exclude, &excluded);
            return Err("Yoke couldn't set the file here aside".into());
        }
        let _ = fs::set_permissions(&old, fs::Permissions::from_mode(0o600));
    }
    // A folder made for this restore goes again if the file doesn't land (only when empty).
    if fs::rename(&download, &target).is_err() {
        if parent_missing {
            let _ = fs::remove_dir(&parent);
        }
        if exists && fs::rename(&old, &target).is_err() {
            return Err(format!(
                "the restore failed, and the earlier file is still at {path}{REPLACED_SUFFIX}: rename it back to {path} to have it again"
            ));
        }
        let _ = remove_lines(&exclude, &excluded);
        return Err("Yoke couldn't put the restored file in place".into());
    }
    Ok(Outcome::Restored {
        sha256,
        replaced: exists,
        excluded,
    })
}

/// Undo a restore, only while the file still holds what was restored: put back the file it
/// replaced (or remove it, when there was none) and take out the ignore lines Yoke added.
pub fn undo(
    root: &Path,
    git: &str,
    path: &str,
    sha256: &str,
    replaced: bool,
    excluded: &[String],
) -> Result<(), String> {
    let target = target_in(root, path, false).map_err(|e| e.to_string())?;
    let now = envfiles::sha256_file(&target).map_err(|_| format!("{path} isn't there now"))?;
    if now != sha256 {
        return Err(format!(
            "{path} changed since the restore, so both files stay as they are"
        ));
    }
    if replaced {
        let old = replaced_of(&target);
        if !fs::symlink_metadata(&old).is_ok_and(|m| m.file_type().is_file()) {
            return Err(format!("{path}{REPLACED_SUFFIX} isn't there now"));
        }
        fs::rename(&old, &target).map_err(|_| "Yoke couldn't put the earlier file back")?;
    } else {
        fs::remove_file(&target).map_err(|_| "Yoke couldn't remove the restored file")?;
    }
    if !excluded.is_empty() {
        let root = root.canonicalize().map_err(|e| e.to_string())?;
        let exclude = git_path(&root, git, "info/exclude").map_err(|_| "git didn't answer")?;
        // Only the lines a restore of this path could have added, whatever the caller sends.
        let prefix = git_out(&root, git, &["rev-parse", "--show-prefix"])
            .map_err(|_| "git didn't answer")?
            .trim_end_matches('\n')
            .to_string();
        let ours = [
            exclude_line(&prefix, path),
            exclude_line(&prefix, &format!("{path}{REPLACED_SUFFIX}")),
        ];
        let lines: Vec<String> = excluded
            .iter()
            .filter(|l| ours.contains(l))
            .cloned()
            .collect();
        remove_lines(&exclude, &lines).map_err(|_| "Yoke couldn't take out the ignore rule")?;
    }
    Ok(())
}

/// Delete `<path>.yoke-replaced` (asked first in the UI: it can't be undone).
pub fn delete_replaced(root: &Path, path: &str) -> Result<(), String> {
    let target = target_in(root, path, false).map_err(|e| e.to_string())?;
    let old = replaced_of(&target);
    match fs::symlink_metadata(&old) {
        Ok(m) if m.file_type().is_file() => {
            fs::remove_file(&old).map_err(|_| "Yoke couldn't delete it".to_string())
        }
        Ok(_) => Err("that isn't a file Yoke made".into()),
        Err(_) => Err(format!("{path}{REPLACED_SUFFIX} isn't there")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::envbackup::{project_tag, ENV_TAG};
    use std::cell::RefCell;
    use std::process::Command;

    fn git_bin() -> &'static str {
        envfiles::git_path().expect("git is installed where the tests run")
    }

    fn git(dir: &Path, args: &[&str]) {
        let ok = Command::new(git_bin())
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap()
            .status
            .success();
        assert!(ok, "git {args:?}");
    }

    fn write(dir: &Path, rel: &str, text: &str) {
        let p = dir.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, text).unwrap();
    }

    fn read(dir: &Path, rel: &str) -> Option<String> {
        fs::read_to_string(dir.join(rel)).ok()
    }

    fn repo() -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        git(d.path(), &["init", "-q"]);
        d
    }

    fn backup(path: &str) -> Backup {
        Backup {
            item: "ITEM1".into(),
            path: Some(path.into()),
            sha256: None,
            version: 2,
            tags: vec![ENV_TAG.into(), project_tag("P1")],
            updated_at: None,
        }
    }

    /// An `op` whose `document get` writes `body` to the `--out-file`, recording each call.
    struct FakeOp {
        body: Option<String>,
        calls: RefCell<Vec<Vec<String>>>,
    }

    impl FakeOp {
        fn with(body: &str) -> Self {
            FakeOp {
                body: Some(body.into()),
                calls: RefCell::new(Vec::new()),
            }
        }
        fn op(&self, args: Vec<String>) -> Result<OpOutput, OpError> {
            self.calls.borrow_mut().push(args.clone());
            let out = args.last().unwrap();
            match &self.body {
                Some(b) => {
                    fs::write(out, b).unwrap();
                    // As `op` does: the secret never shows on stdout through Yoke.
                    Ok(OpOutput {
                        stdout: "SECRET=from-stdout".into(),
                    })
                }
                None => Err(OpError::Failed {
                    code: Some(1),
                    message: "[ERROR] item not found".into(),
                }),
            }
        }
        fn out_file(&self) -> PathBuf {
            PathBuf::from(self.calls.borrow()[0].last().unwrap())
        }
    }

    fn run(d: &Path, fake: &FakeOp, saved: &[Backup], path: &str, overwrite: bool) -> Outcome {
        let t = Target {
            root: d,
            git: git_bin(),
            vault: "V1",
        };
        restore(&|a| fake.op(a), &t, saved, path, overwrite)
    }

    fn exclude(d: &Path) -> String {
        read(d, ".git/info/exclude").unwrap_or_default()
    }

    #[test]
    fn a_vault_only_file_is_restored_behind_an_ignore_rule_added_first() {
        let d = repo();
        let fake = FakeOp::with("A=1\n");
        let out = run(d.path(), &fake, &[backup("web/.env")], "web/.env", false);
        let Outcome::Restored {
            sha256,
            replaced,
            excluded,
        } = out
        else {
            panic!("{out:?}")
        };
        assert_eq!(read(d.path(), "web/.env").as_deref(), Some("A=1\n"));
        assert!(!replaced);
        assert_eq!(excluded, ["/web/.env", "/web/.env.yoke-replaced"]);
        assert!(exclude(d.path()).ends_with("/web/.env\n/web/.env.yoke-replaced\n"));
        let mode = fs::metadata(d.path().join("web/.env"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
        // The download went to a private folder in the git dir, gone afterwards.
        let dl = fake.out_file();
        let git_dir = d.path().canonicalize().unwrap().join(".git/yoke-restore");
        assert!(dl.starts_with(&git_dir), "{dl:?}");
        assert!(!dl.parent().unwrap().exists());
        assert_eq!(
            fs::metadata(&git_dir).unwrap().permissions().mode() & 0o777,
            0o700
        );

        undo(d.path(), git_bin(), "web/.env", &sha256, false, &excluded).unwrap();
        assert_eq!(read(d.path(), "web/.env"), None);
        assert!(!exclude(d.path()).contains("/web/.env"));
    }

    #[test]
    fn an_ignored_file_gets_no_new_rule_and_a_matching_one_is_left_alone() {
        let d = repo();
        write(d.path(), ".gitignore", ".env*\n");
        write(d.path(), ".env", "A=1\n");
        let before = exclude(d.path());
        let fake = FakeOp::with("A=1\n");
        assert_eq!(
            run(d.path(), &fake, &[backup(".env")], ".env", true),
            Outcome::Same
        );
        let fake = FakeOp::with("A=2\n");
        let out = run(d.path(), &fake, &[backup(".env")], ".env", true);
        assert!(
            matches!(&out, Outcome::Restored { excluded, .. } if excluded.is_empty()),
            "{out:?}"
        );
        assert_eq!(exclude(d.path()), before);
    }

    #[test]
    fn a_differing_file_is_replaced_only_when_asked_and_undo_puts_it_back() {
        let d = repo();
        write(d.path(), ".gitignore", ".env*\n");
        write(d.path(), ".env", "MINE=1\n");
        let fake = FakeOp::with("BACKUP=1\n");
        assert_eq!(
            run(d.path(), &fake, &[backup(".env")], ".env", false),
            Outcome::Differs
        );
        assert_eq!(read(d.path(), ".env").as_deref(), Some("MINE=1\n"));

        let fake = FakeOp::with("BACKUP=1\n");
        let Outcome::Restored {
            sha256, replaced, ..
        } = run(d.path(), &fake, &[backup(".env")], ".env", true)
        else {
            panic!()
        };
        assert!(replaced);
        assert_eq!(read(d.path(), ".env").as_deref(), Some("BACKUP=1\n"));
        assert_eq!(
            read(d.path(), ".env.yoke-replaced").as_deref(),
            Some("MINE=1\n")
        );

        // A second overwrite would lose the first one's Undo.
        let fake = FakeOp::with("NEWER=1\n");
        let out = run(d.path(), &fake, &[backup(".env")], ".env", true);
        assert!(
            matches!(out, Outcome::Failed { ref message } if message.contains("undo the earlier restore"))
        );
        assert_eq!(read(d.path(), ".env").as_deref(), Some("BACKUP=1\n"));

        undo(d.path(), git_bin(), ".env", &sha256, true, &[]).unwrap();
        assert_eq!(read(d.path(), ".env").as_deref(), Some("MINE=1\n"));
        assert_eq!(read(d.path(), ".env.yoke-replaced"), None);
    }

    #[test]
    fn undo_leaves_a_file_edited_since_alone_and_its_copy_can_then_be_deleted() {
        let d = repo();
        write(d.path(), ".gitignore", ".env*\n");
        write(d.path(), ".env", "MINE=1\n");
        let fake = FakeOp::with("BACKUP=1\n");
        let Outcome::Restored { sha256, .. } =
            run(d.path(), &fake, &[backup(".env")], ".env", true)
        else {
            panic!()
        };
        write(d.path(), ".env", "EDITED=1\n");
        let e = undo(d.path(), git_bin(), ".env", &sha256, true, &[]).unwrap_err();
        assert!(e.contains("changed since the restore"), "{e}");
        assert_eq!(read(d.path(), ".env").as_deref(), Some("EDITED=1\n"));
        assert_eq!(
            read(d.path(), ".env.yoke-replaced").as_deref(),
            Some("MINE=1\n")
        );
        delete_replaced(d.path(), ".env").unwrap();
        assert_eq!(read(d.path(), ".env.yoke-replaced"), None);
        assert_eq!(read(d.path(), ".env").as_deref(), Some("EDITED=1\n"));
    }

    #[test]
    fn paths_out_of_the_project_tracked_files_and_plain_folders_are_refused_before_any_download() {
        let d = repo();
        write(d.path(), "web/.env", "T=1\n");
        git(d.path(), &["add", "web/.env"]);
        let fake = FakeOp::with("X=1\n");
        let refused = |path: &str, root: &Path| {
            let out = run(root, &fake, &[backup(path)], path, true);
            assert!(matches!(out, Outcome::Failed { .. }), "{path}: {out:?}");
        };
        refused("web/.env", d.path());
        refused("../x/.env", d.path());
        refused(".git/hooks/x", d.path());
        refused(".envrc", d.path());
        let plain = tempfile::tempdir().unwrap();
        if !plain
            .path()
            .canonicalize()
            .unwrap()
            .ancestors()
            .any(|a| a.join(".git").exists())
        {
            refused(".env", plain.path());
        }
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), d.path().join("linked")).unwrap();
        refused("linked/.env", d.path());
        assert!(fake.calls.borrow().is_empty(), "nothing was downloaded");
        assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
    }

    #[test]
    fn a_rule_that_unignores_the_file_stops_the_restore_and_takes_its_lines_out() {
        let d = repo();
        write(d.path(), ".gitignore", "!.env\n");
        let fake = FakeOp::with("A=1\n");
        let out = run(d.path(), &fake, &[backup(".env")], ".env", false);
        assert!(
            matches!(out, Outcome::Failed { ref message } if message.contains("un-ignores")),
            "{out:?}"
        );
        assert_eq!(read(d.path(), ".env"), None);
        assert!(!exclude(d.path()).contains("/.env"));
    }

    #[test]
    fn a_rule_that_unignores_the_kept_copy_stops_an_overwrite() {
        let d = repo();
        write(d.path(), ".gitignore", ".env\n!*.yoke-replaced\n");
        write(d.path(), ".env", "MINE=1\n");
        let fake = FakeOp::with("BACKUP=1\n");
        let out = run(d.path(), &fake, &[backup(".env")], ".env", true);
        assert!(
            matches!(out, Outcome::Failed { ref message } if message.contains("un-ignores")),
            "{out:?}"
        );
        assert_eq!(read(d.path(), ".env").as_deref(), Some("MINE=1\n"));
        assert_eq!(read(d.path(), ".env.yoke-replaced"), None);
        assert!(!exclude(d.path()).contains("yoke-replaced"));
    }

    #[test]
    fn a_refused_restore_leaves_no_new_folder_and_two_backups_are_refused() {
        let d = repo();
        write(d.path(), ".gitignore", "!api/.env\n");
        let fake = FakeOp::with("A=1\n");
        let out = run(d.path(), &fake, &[backup("api/.env")], "api/.env", false);
        assert!(matches!(out, Outcome::Failed { .. }), "{out:?}");
        assert!(!d.path().join("api").exists());
        let two = [backup(".env"), backup(".env")];
        let fake = FakeOp::with("A=1\n");
        assert!(
            matches!(run(d.path(), &fake, &two, ".env", false), Outcome::Failed { ref message } if message.contains("two backups"))
        );
        assert!(fake.calls.borrow().is_empty());
    }

    #[test]
    fn undo_takes_out_only_lines_a_restore_of_that_path_could_add() {
        let d = repo();
        let fake = FakeOp::with("A=1\n");
        let Outcome::Restored { sha256, .. } =
            run(d.path(), &fake, &[backup(".env")], ".env", false)
        else {
            panic!()
        };
        let excl = d.path().join(".git/info/exclude");
        let mine = format!("{}/keep-me\n", fs::read_to_string(&excl).unwrap());
        fs::write(&excl, &mine).unwrap();
        let claimed = ["/.env".to_string(), "/keep-me".to_string()];
        undo(d.path(), git_bin(), ".env", &sha256, false, &claimed).unwrap();
        let after = fs::read_to_string(&excl).unwrap();
        assert!(after.contains("/keep-me"), "{after}");
        assert!(!after.lines().any(|l| l == "/.env"), "{after}");
    }

    #[test]
    fn undo_with_a_missing_kept_copy_changes_nothing() {
        let d = repo();
        write(d.path(), ".gitignore", ".env*\n");
        write(d.path(), ".env", "MINE=1\n");
        let fake = FakeOp::with("BACKUP=1\n");
        let Outcome::Restored { sha256, .. } =
            run(d.path(), &fake, &[backup(".env")], ".env", true)
        else {
            panic!()
        };
        fs::remove_file(d.path().join(".env.yoke-replaced")).unwrap();
        assert!(undo(d.path(), git_bin(), ".env", &sha256, true, &[]).is_err());
        assert_eq!(read(d.path(), ".env").as_deref(), Some("BACKUP=1\n"));
    }

    #[test]
    fn a_failed_download_says_why_without_stdout_and_leaves_no_folder() {
        let d = repo();
        let fake = FakeOp {
            body: None,
            calls: RefCell::new(Vec::new()),
        };
        let out = run(d.path(), &fake, &[backup(".env")], ".env", false);
        assert_eq!(
            out,
            Outcome::Failed {
                message: "1Password: [ERROR] item not found".into()
            }
        );
        assert!(!fake.out_file().parent().unwrap().exists());
        assert_eq!(read(d.path(), ".env"), None);
    }

    #[test]
    fn in_a_subfolder_of_a_repository_the_rule_names_the_path_from_the_top() {
        let d = repo();
        fs::create_dir_all(d.path().join("apps/web")).unwrap();
        let project = d.path().join("apps/web");
        let fake = FakeOp::with("A=1\n");
        let out = run(&project, &fake, &[backup(".env")], ".env", false);
        assert!(
            matches!(&out, Outcome::Restored { excluded, .. } if excluded[0] == "/apps/web/.env"),
            "{out:?}"
        );
        assert_eq!(read(&project, ".env").as_deref(), Some("A=1\n"));
    }

    #[test]
    fn glob_characters_in_a_path_are_escaped_and_removing_lines_takes_only_ours() {
        assert_eq!(exclude_line("", "a[1]*/.env"), "/a\\[1\\]\\*/.env");
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("exclude");
        fs::write(&f, "# mine\n/.env\nother").unwrap();
        add_lines(&f, &["/.env".into(), "/x".into()]).unwrap();
        assert_eq!(
            fs::read_to_string(&f).unwrap(),
            "# mine\n/.env\nother\n/.env\n/x\n"
        );
        remove_lines(&f, &["/.env".into(), "/x".into()]).unwrap();
        assert_eq!(fs::read_to_string(&f).unwrap(), "# mine\n/.env\nother\n");
    }
}
