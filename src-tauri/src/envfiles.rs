//! A project's `.env` files: which ones there are, whether git would commit them, and what
//! they hold (as a hash). Read-only; the 1Password backup in `onepassword.rs` builds on it.

use crate::exec::{self, Spec};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

/// Folders a scan never enters: they hold dependencies, build output or git's own files.
pub(crate) const SKIP_DIRS: &[&str] = &["node_modules", ".git", "target", "dist"];
/// Examples meant to be committed, not secrets.
const SKIP_NAMES: &[&str] = &[".env.example", ".env.sample", ".env.template"];
/// What a restore leaves beside a file it replaced.
pub const REPLACED_SUFFIX: &str = ".yoke-replaced";

const GIT_TIMEOUT: Duration = Duration::from_secs(10);
const GIT_ENV_PATH: &str = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";

/// git, where one is installed. `/usr/bin/git` is only a stub until the developer tools are
/// installed, and calling the stub opens an install dialog, so it counts only when they are.
pub fn git_path() -> Option<&'static str> {
    for p in ["/opt/homebrew/bin/git", "/usr/local/bin/git"] {
        if Path::new(p).exists() {
            return Some(p);
        }
    }
    let tools = [
        "/Library/Developer/CommandLineTools/usr/bin/git",
        "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
    ];
    tools
        .iter()
        .any(|t| Path::new(t).exists())
        .then_some("/usr/bin/git")
}

/// A file name the scan lists: `.env` or `.env.<something>`, but not an example or a side file.
pub fn is_env_name(name: &str) -> bool {
    (name == ".env" || (name.starts_with(".env.") && name.len() > ".env.".len()))
        && !SKIP_NAMES.contains(&name)
        && !name.ends_with(REPLACED_SUFFIX)
}

/// A path in the project that a scan could have found: relative, `/`-separated, at most one
/// folder deep, never into a skipped or hidden-parent folder, ending in an env name. Anything
/// read back from 1Password goes through this before it touches the disk.
pub fn is_env_path(rel: &str) -> bool {
    let parts: Vec<&str> = rel.split('/').collect();
    let ok_dir = |d: &str| {
        !d.is_empty() && d != "." && d != ".." && !SKIP_DIRS.contains(&d) && !d.contains('\\')
    };
    match parts.as_slice() {
        [name] => is_env_name(name),
        [dir, name] => ok_dir(dir) && is_env_name(name),
        _ => false,
    }
}

/// What git can say about the project folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GitState {
    Repo,
    NotRepo,
    /// No git on this Mac, so nothing is known about ignore rules.
    Missing,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    /// The path in the project, `/`-separated.
    pub path: String,
    pub tracked: bool,
    /// An ignore rule covers it. `false` outside a repository.
    pub ignored: bool,
}

/// The `.env` files in `root` and its folders one level down.
pub fn scan(root: &Path, git: Option<&str>) -> io::Result<(GitState, Vec<Found>)> {
    let mut paths = Vec::new();
    collect(root, "", &mut paths)?;
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        // A symlinked folder could point anywhere; its files aren't the project's.
        if entry.file_type()?.is_dir() && !SKIP_DIRS.contains(&name) {
            collect(&entry.path(), name, &mut paths)?;
        }
    }
    paths.sort();
    let Some(git) = git else {
        return Ok((GitState::Missing, untracked(paths)));
    };
    if !is_repo(root, git, git_redirected())? {
        return Ok((GitState::NotRepo, untracked(paths)));
    }
    let tracked = git_set(root, git, &["ls-files", "-z", "--"], &paths, false)?;
    let ignored = git_set(root, git, &["check-ignore", "-z", "--stdin"], &paths, true)?;
    let found = paths
        .into_iter()
        .map(|path| Found {
            tracked: tracked.contains(&path),
            ignored: ignored.contains(&path),
            path,
        })
        .collect();
    Ok((GitState::Repo, found))
}

fn collect(dir: &Path, prefix: &str, out: &mut Vec<String>) -> io::Result<()> {
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        // A subfolder the person can't read is skipped, not an error for the whole project.
        Err(e) if !prefix.is_empty() && e.kind() == io::ErrorKind::PermissionDenied => {
            return Ok(())
        }
        Err(e) => return Err(e),
    };
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        // Only regular files: a symlink named `.env` could read a file outside the project.
        if is_env_name(name) && entry.file_type()?.is_file() {
            out.push(if prefix.is_empty() {
                name.to_string()
            } else {
                format!("{prefix}/{name}")
            });
        }
    }
    Ok(())
}

fn untracked(paths: Vec<String>) -> Vec<Found> {
    paths
        .into_iter()
        .map(|path| Found {
            path,
            tracked: false,
            ignored: false,
        })
        .collect()
}

pub(crate) fn git_run(
    root: &Path,
    git: &str,
    args: &[String],
    stdin: Option<&str>,
) -> io::Result<exec::Output> {
    exec::run(Spec {
        program: git,
        args,
        cwd: root,
        path: GIT_ENV_PATH,
        stdin,
        timeout: GIT_TIMEOUT,
    })
    .map_err(|e| io::Error::other(format!("git: {e}")))
}

/// Whether `root` is in a git work tree. With no `.git` in it or any folder above it, it isn't,
/// and git isn't asked. With one, git must say yes: any other answer (a timeout, a folder git
/// won't trust) is an error, because reading it as "not a repository" would let a tracked file
/// through as if nothing tracked it. No git message text is read, so a translated git works too.
pub(crate) fn is_repo(root: &Path, git: &str, redirected: bool) -> io::Result<bool> {
    // git looks from the real folder, so the walk does too (a project folder may be a symlink
    // into a repository). Only a sure "no .git anywhere above" skips git; a folder or `.git`
    // that can't be looked at leaves the answer to git.
    let no_git_above = !redirected
        && root.canonicalize().is_ok_and(|real| {
            real.ancestors()
                .all(|d| matches!(d.join(".git").try_exists(), Ok(false)))
        });
    if no_git_above {
        return Ok(false);
    }
    let args = ["rev-parse", "--is-inside-work-tree"].map(String::from);
    let out = git_run(root, git, &args, None)?;
    if out.code == Some(0) && out.stdout.trim() == "true" {
        return Ok(true);
    }
    Err(io::Error::other(
        "git couldn't tell whether this is a repository",
    ))
}

/// GIT_DIR or GIT_WORK_TREE is set for Yoke, and so for git: git may then find a repository
/// the `.git` walk can't see, so only git can say.
pub(crate) fn git_redirected() -> bool {
    ["GIT_DIR", "GIT_WORK_TREE"]
        .iter()
        .any(|v| std::env::var_os(v).is_some())
}

/// Which of `paths` a git command names back. `on_stdin` sends them NUL-separated on stdin;
/// otherwise they go after the arguments. `check-ignore` exits 1 when it names none.
fn git_set(
    root: &Path,
    git: &str,
    args: &[&str],
    paths: &[String],
    on_stdin: bool,
) -> io::Result<BTreeSet<String>> {
    if paths.is_empty() {
        return Ok(BTreeSet::new());
    }
    let mut argv: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    let input = paths.join("\0");
    if !on_stdin {
        argv.extend(paths.iter().cloned());
    }
    let out = git_run(root, git, &argv, on_stdin.then_some(input.as_str()))?;
    let none_matched = on_stdin && out.code == Some(1);
    if out.code != Some(0) && !none_matched {
        return Err(io::Error::other(format!("git {} didn't answer", args[0])));
    }
    Ok(out
        .stdout
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect())
}

/// The SHA-256 of a file's bytes, in hex.
pub fn sha256_file(path: &Path) -> io::Result<String> {
    let bytes = fs::read(path)?;
    Ok(Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

/// `rel` under `root`, when every part of the way is a real folder or file of the project's
/// own: no symlink anywhere, nothing outside the root.
pub fn inside(root: &Path, rel: &str) -> io::Result<PathBuf> {
    if !is_env_path(rel) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "that isn't a .env path in the project",
        ));
    }
    let root = root.canonicalize()?;
    let mut at = root.clone();
    for part in Path::new(rel).components() {
        let Component::Normal(part) = part else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "not a plain path",
            ));
        };
        at.push(part);
        if fs::symlink_metadata(&at)?.file_type().is_symlink() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "a symlink isn't the project's own file",
            ));
        }
    }
    Ok(at)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn git_bin() -> &'static str {
        git_path().expect("git is installed where the tests run")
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

    fn repo() -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        git(d.path(), &["init", "-q"]);
        d
    }

    #[test]
    fn names_are_env_files_but_not_examples_or_side_files() {
        for yes in [".env", ".env.local", ".env.production"] {
            assert!(is_env_name(yes), "{yes}");
        }
        for no in [
            ".envrc",
            ".env.",
            "env",
            ".env.example",
            ".env.sample",
            ".env.template",
            ".env.yoke-replaced",
            ".env.local.yoke-replaced",
        ] {
            assert!(!is_env_name(no), "{no}");
        }
    }

    #[test]
    fn paths_are_one_folder_deep_and_never_into_skipped_folders() {
        for yes in [".env", "web/.env", "api/.env.local", ".config/.env"] {
            assert!(is_env_path(yes), "{yes}");
        }
        for no in [
            "/etc/.env",
            "../.env",
            "a/b/.env",
            "./.env",
            "../x/.env",
            ".git/.env",
            ".git/hooks/x",
            "node_modules/.env",
            ".envrc",
            "web/.envrc",
            "",
            "/.env",
            "a\\b/.env",
        ] {
            assert!(!is_env_path(no), "{no}");
        }
    }

    #[test]
    fn the_scan_finds_env_files_one_level_down_and_skips_the_rest() {
        let d = repo();
        let root = d.path();
        for rel in [
            ".env",
            ".env.local",
            ".env.example",
            "web/.env",
            "web/deep/.env",
            "node_modules/.env",
            "target/.env",
            "dist/.env",
            ".envrc",
            ".env.yoke-replaced",
        ] {
            write(root, rel, "X=1\n");
        }
        write(root, ".gitignore", ".env*\n");
        let (state, found) = scan(root, Some(git_bin())).unwrap();
        assert_eq!(state, GitState::Repo);
        let paths: Vec<&str> = found.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, [".env", ".env.local", "web/.env"]);
        assert!(found.iter().all(|f| f.ignored && !f.tracked));
    }

    #[test]
    fn a_tracked_env_is_marked_tracked_and_an_unignored_one_unprotected() {
        let d = repo();
        let root = d.path();
        write(root, ".env", "A=1\n");
        write(root, "web/.env", "B=1\n");
        git(root, &["add", ".env"]);
        let (_, found) = scan(root, Some(git_bin())).unwrap();
        assert_eq!(
            found,
            [
                Found {
                    path: ".env".into(),
                    tracked: true,
                    ignored: false
                },
                Found {
                    path: "web/.env".into(),
                    tracked: false,
                    ignored: false
                },
            ]
        );
    }

    #[test]
    fn a_folder_that_isnt_a_repository_or_has_no_git_says_so() {
        let d = tempfile::tempdir().unwrap();
        write(d.path(), ".env", "A=1\n");
        let (state, found) = scan(d.path(), Some(git_bin())).unwrap();
        assert_eq!(state, GitState::NotRepo);
        assert_eq!(found.len(), 1);
        let (state, _) = scan(d.path(), None).unwrap();
        assert_eq!(state, GitState::Missing);
    }

    #[cfg(unix)]
    #[test]
    fn a_git_that_fails_in_a_repository_is_an_error_not_no_repository() {
        use std::os::unix::fs::PermissionsExt;
        let d = repo();
        write(d.path(), ".env", "A=1\n");
        git(d.path(), &["add", ".env"]);
        let bin = tempfile::tempdir().unwrap();
        let broken = bin.path().join("git");
        // A translated "not a git repository" isn't read as one: inside a repository, any
        // answer but yes stops the check.
        fs::write(
            &broken,
            "#!/bin/sh\necho 'fatal: kein Git-Repository' >&2\nexit 128\n",
        )
        .unwrap();
        fs::set_permissions(&broken, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(scan(d.path(), Some(broken.to_str().unwrap())).is_err());
        // Outside any repository git isn't asked, so the same git still reads "not a repository".
        let plain = tempfile::tempdir().unwrap();
        let real = plain.path().canonicalize().unwrap();
        if real.ancestors().any(|a| a.join(".git").exists()) {
            return; // The temp folder sits inside a checkout here; this half can't be checked.
        }
        write(plain.path(), ".env", "A=1\n");
        let (state, _) = scan(plain.path(), Some(broken.to_str().unwrap())).unwrap();
        assert_eq!(state, GitState::NotRepo);
    }

    #[cfg(unix)]
    #[test]
    fn with_git_pointed_elsewhere_only_git_can_say_there_is_no_repository() {
        use std::os::unix::fs::PermissionsExt;
        let plain = tempfile::tempdir().unwrap();
        let real = plain.path().canonicalize().unwrap();
        if real.ancestors().any(|a| a.join(".git").exists()) {
            return; // The temp folder sits inside a checkout here.
        }
        let bin = tempfile::tempdir().unwrap();
        let broken = bin.path().join("git");
        fs::write(&broken, "#!/bin/sh\nexit 128\n").unwrap();
        fs::set_permissions(&broken, fs::Permissions::from_mode(0o755)).unwrap();
        let git = broken.to_str().unwrap();
        assert!(!is_repo(plain.path(), git, false).unwrap());
        assert!(is_repo(plain.path(), git, true).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_project_folder_that_is_a_symlink_into_a_repository_is_still_in_it() {
        let d = repo();
        write(d.path(), "apps/web/.env", "A=1\n");
        git(d.path(), &["add", "apps/web/.env"]);
        let links = tempfile::tempdir().unwrap();
        let link = links.path().join("web");
        std::os::unix::fs::symlink(d.path().join("apps/web"), &link).unwrap();
        let (state, found) = scan(&link, Some(git_bin())).unwrap();
        assert_eq!(state, GitState::Repo);
        assert!(found[0].tracked, "{found:?}");
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_are_never_listed_or_followed() {
        let d = repo();
        let outside = tempfile::tempdir().unwrap();
        write(outside.path(), ".env", "SECRET=elsewhere\n");
        std::os::unix::fs::symlink(outside.path().join(".env"), d.path().join(".env")).unwrap();
        std::os::unix::fs::symlink(outside.path(), d.path().join("linked")).unwrap();
        let (_, found) = scan(d.path(), Some(git_bin())).unwrap();
        assert!(found.is_empty(), "{found:?}");
        assert!(inside(d.path(), ".env").is_err());
        assert!(inside(d.path(), "linked/.env").is_err());
    }

    #[test]
    fn inside_answers_the_projects_own_file_only() {
        let d = tempfile::tempdir().unwrap();
        write(d.path(), "web/.env", "A=1\n");
        let p = inside(d.path(), "web/.env").unwrap();
        assert_eq!(p, d.path().canonicalize().unwrap().join("web/.env"));
        assert!(inside(d.path(), "../.env").is_err());
        assert!(inside(d.path(), ".envrc").is_err());
    }

    #[test]
    fn the_hash_is_the_files_sha256() {
        let d = tempfile::tempdir().unwrap();
        write(d.path(), ".env", "abc");
        assert_eq!(
            sha256_file(&d.path().join(".env")).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
