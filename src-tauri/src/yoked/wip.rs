//! Work in progress, pushed by the node so another Mac can carry on: an agent's committed work
//! goes to a branch of its own per task on the project's git remote. Uncommitted and untracked
//! files never go.
//!
//! The node isn't held to an agent's limits, and an agent can write its folder's `.git`. So the
//! folder gives only the id of its commit. The commit is fetched from the project's own git
//! directory, as it was when the project was added, into a repository only the node writes, and
//! pushed from there to the project's remote: no hook, remote or setting the agent wrote is used,
//! and no other repository's commits can be sent. What would go is checked for keys first
//! ([`super::outgoing`]).

use super::contract::valid_id;
use super::outgoing::{Found, Outgoing};
use crate::exec::{self, Output, Spec};
use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

const LOCAL: Duration = Duration::from_secs(60);
const NETWORK: Duration = Duration::from_secs(300);

/// What to push, from what the node saved of the project: nothing here is an agent's word.
pub struct Work<'a> {
    pub project: &'a str,
    pub task: &'a str,
    /// The agent's checkout.
    pub folder: &'a Path,
    /// The project's folder on this Mac.
    pub home: &'a Path,
    /// The project's git directory on this Mac.
    pub git_dir: &'a Path,
    /// The project's remote, an https or ssh address.
    pub remote: &'a str,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Visibility {
    Public,
    Private,
    /// It couldn't be told, so it is asked about as if public.
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Pushed {
    /// The commit now on the task's branch.
    Commit(String),
    /// Nothing was committed since the last push.
    Nothing,
    /// The remote is public, or might be, and the project's owner hasn't said yes to it.
    Ask,
    /// The branch holds work this Mac didn't push. It is never overwritten.
    Behind,
    /// This Mac no longer holds the task.
    Lost,
    /// It has a key or a value from a `.env` file in it, so none of it went.
    Refused(Found),
}

/// The branch a task's work goes to, or `None` for an id that can't name one.
pub fn branch(task: &str) -> Option<String> {
    let ok = task.len() <= 64
        && task.starts_with(|c: char| c.is_ascii_alphanumeric())
        && task
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        && !task.contains("..")
        && !task.ends_with('.')
        && !task.ends_with(".lock");
    ok.then(|| format!("yoke/{task}"))
}

/// An https address without a name or password in it, `ssh://`, or `git@host:path`.
fn good_remote(remote: &str) -> bool {
    !remote.contains(|c: char| c.is_whitespace() || c.is_control())
        && (remote
            .strip_prefix("https://")
            .is_some_and(|r| !r.is_empty() && !r.contains('@'))
            || remote
                .strip_prefix("ssh://")
                .is_some_and(|r| !r.is_empty() && !r.starts_with('-'))
            || remote
                .strip_prefix("git@")
                .is_some_and(|r| !r.starts_with('-') && r.contains(':')))
}

/// `remote` as anyone would read it over https.
fn https(remote: &str) -> Option<String> {
    if remote.starts_with("https://") {
        return Some(remote.into());
    }
    if let Some(r) = remote.strip_prefix("ssh://") {
        let (host, path) = r.split_once('/')?;
        let host = host.rsplit('@').next()?.split(':').next()?;
        return Some(format!("https://{host}/{path}"));
    }
    let (host, path) = remote.strip_prefix("git@")?.split_once(':')?;
    Some(format!("https://{host}/{path}"))
}

/// What an attempt to read a remote with no sign-in says about who can read it.
fn seen_by_anyone(out: &Output) -> Visibility {
    if out.success() {
        Visibility::Public
    } else if ["could not read Username", "Authentication failed"]
        .iter()
        .any(|s| out.stderr.contains(s))
    {
        Visibility::Private
    } else {
        Visibility::Unknown
    }
}

/// Whether the git directory takes its objects from somewhere else, by any of git's own ways or a
/// symlink. An agent can write there, and objects from a repository it can't read would go out as
/// this project's.
fn borrows(git_dir: &Path) -> bool {
    let link = |p: &Path| p.is_symlink();
    let holds_link =
        |p: PathBuf| fs::read_dir(p).is_ok_and(|all| all.flatten().any(|e| link(&e.path())));
    let objects = git_dir.join("objects");
    git_dir.join("commondir").exists()
        || objects.join("info/alternates").exists()
        || link(&objects)
        || holds_link(objects.join("pack"))
        || holds_link(objects)
}

/// Where the project's `.env` files are: the checkout its folder is in, and the one the agent is in.
fn env_folders(work: &Work) -> Vec<PathBuf> {
    let checkout = |folder: &Path| {
        let root = folder.ancestors().find(|d| d.join(".git").exists());
        root.unwrap_or(folder).to_path_buf()
    };
    let mut all = vec![checkout(work.home), checkout(work.folder)];
    all.dedup();
    all
}

pub struct Wip {
    dir: PathBuf,
    path: String,
    /// What git may push over: `https:ssh`.
    pub(super) protocols: &'static str,
}

impl Wip {
    /// `dir` is `yoked`'s folder; what is pushed is kept in `dir/wip/`. `path` is where git is found.
    pub fn open(dir: &Path, path: &str) -> io::Result<Wip> {
        let dir = dir.join("wip");
        fs::create_dir_all(&dir)?;
        Ok(Wip {
            dir,
            path: path.into(),
            protocols: "https:ssh",
        })
    }

    fn git(
        &self,
        cwd: &Path,
        env: &[&str],
        args: &[&str],
        timeout: Duration,
    ) -> Result<Output, String> {
        self.git_fed(cwd, env, args, None, timeout)
    }

    /// `git`, with `stdin` for what it reads there.
    pub(super) fn git_fed(
        &self,
        cwd: &Path,
        env: &[&str],
        args: &[&str],
        stdin: Option<&str>,
        timeout: Duration,
    ) -> Result<Output, String> {
        // It never asks anyone anything: a prompt would wait for a person who isn't there.
        let mut all = vec![
            "-u",
            "GIT_DIR",
            "-u",
            "GIT_WORK_TREE",
            "GIT_TERMINAL_PROMPT=0",
            "GIT_ASKPASS=/usr/bin/false",
            "SSH_ASKPASS_REQUIRE=never",
            "GCM_INTERACTIVE=never",
            "GIT_SSH_COMMAND=ssh -oBatchMode=yes",
            "LC_ALL=C",
        ];
        all.extend(env);
        all.push("git");
        all.extend(args);
        let all: Vec<String> = all.iter().map(|s| s.to_string()).collect();
        exec::run(Spec {
            program: "/usr/bin/env",
            args: &all,
            cwd,
            path: &self.path,
            stdin,
            timeout,
        })
        .map_err(|e| format!("git {}: {e}", args[0]))
    }

    /// The setting that lets git reach the project's remote.
    pub(super) fn over(&self) -> String {
        format!("GIT_ALLOW_PROTOCOL={}", self.protocols)
    }

    fn ok(out: Output, what: &str) -> Result<String, String> {
        if out.success() {
            Ok(out.stdout.trim().to_string())
        } else {
            Err(format!("{what}: {}", out.stderr.trim()))
        }
    }

    /// Whether anyone can read `remote`, found by reading it with no sign-in of any kind.
    pub fn visibility(&self, remote: &str) -> Visibility {
        let Some(url) = https(remote).filter(|u| good_remote(u)) else {
            return Visibility::Unknown;
        };
        let nobody = [
            "GIT_CONFIG_GLOBAL=/dev/null",
            "GIT_CONFIG_SYSTEM=/dev/null",
            "GIT_ALLOW_PROTOCOL=https",
        ];
        self.git(
            &self.dir,
            &nobody,
            &["ls-remote", "--", &url, "HEAD"],
            NETWORK,
        )
        .map_or(Visibility::Unknown, |out| seen_by_anyone(&out))
    }

    fn allowed(&self) -> BTreeMap<String, String> {
        fs::read(self.dir.join("public.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    /// The project's owner said yes to pushing work in progress to this public remote. A project
    /// whose remote changes is asked about again.
    pub fn allow_public(&mut self, project: &str, remote: &str) -> io::Result<()> {
        let mut all = self.allowed();
        all.insert(project.into(), remote.into());
        let tmp = self.dir.join("public.json.tmp");
        fs::write(&tmp, serde_json::to_vec(&all).expect("serializable"))?;
        fs::rename(tmp, self.dir.join("public.json"))
    }

    /// Push what `work`'s agent has committed, if anything is new. `visibility` is
    /// [`Wip::visibility`]; `holds` says whether this Mac's lease on the task still stands, asked
    /// last, just before the push.
    pub fn push(
        &self,
        work: &Work,
        visibility: &dyn Fn(&str) -> Visibility,
        holds: &dyn Fn() -> bool,
    ) -> Result<Pushed, String> {
        let branch = branch(work.task).ok_or("that task's id can't name a branch")?;
        if !valid_id(work.project) {
            return Err("a project id is 1 to 64 of A-Z, a-z, 0-9, _ and -".into());
        }
        // Tests push to a folder.
        if !good_remote(work.remote) && !(cfg!(test) && self.protocols == "file") {
            return Err("the project's remote isn't an https or ssh address".into());
        }
        let commit = Self::ok(
            self.git(
                work.folder,
                &[],
                &["rev-parse", "--verify", "HEAD^{commit}"],
                LOCAL,
            )?,
            "reading the agent's commit",
        )?;
        if !matches!(commit.len(), 40 | 64) || !commit.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("the agent's folder gave no commit".into());
        }
        let repo = self.dir.join(format!("{}.git", work.project));
        let sent = format!("refs/sent/{}", work.task);
        let mut last = None;
        if repo.exists() {
            let out = self.git(&repo, &[], &["rev-parse", "-q", "--verify", &sent], LOCAL)?;
            last = out.success().then(|| out.stdout.trim().to_string());
            if last.as_deref() == Some(&commit) {
                return Ok(Pushed::Nothing);
            }
        }
        if self.allowed().get(work.project).map(String::as_str) != Some(work.remote)
            && visibility(work.remote) != Visibility::Private
        {
            return Ok(Pushed::Ask);
        }
        let borrowed =
            "the project's repository borrows another's objects, so its work isn't pushed";
        if borrows(work.git_dir) {
            return Err(borrowed.into());
        }
        let repo_arg = repo.to_string_lossy();
        Self::ok(
            self.git(
                &self.dir,
                &[],
                &["init", "-q", "--bare", "--", &repo_arg],
                LOCAL,
            )?,
            "making the node's repository",
        )?;
        let from = work.git_dir.to_string_lossy();
        Self::ok(
            self.git(
                &repo,
                &["GIT_ALLOW_PROTOCOL=file"],
                &["fetch", "-q", "--no-tags", "--", &from, &commit],
                LOCAL,
            )?,
            "reading the commit from the project's repository",
        )?;
        if borrows(work.git_dir) {
            return Err(borrowed.into());
        }
        let going = Outgoing {
            wip: self,
            repo: &repo,
            commit: &commit,
            remote: work.remote,
            folders: &env_folders(work),
        };
        if let Some(found) = going.check()? {
            return Ok(Pushed::Refused(found));
        }
        if !holds() {
            return Ok(Pushed::Lost);
        }
        let over = self.over();
        let to = format!("{commit}:refs/heads/{branch}");
        let send = |more: Option<&str>| {
            let mut args = vec![
                "push",
                "--porcelain",
                "--no-follow-tags",
                "--recurse-submodules=no",
            ];
            args.extend(more);
            args.extend(["--", work.remote, &to]);
            self.git(&repo, &[&over], &args, NETWORK)
        };
        let behind = |l: &str| {
            l.starts_with('!')
                && ["(fetch first)", "(non-fast-forward)", "(stale info)"]
                    .iter()
                    .any(|why| l.contains(why))
        };
        let refused = |out: &Output| !out.success() && out.stdout.lines().any(behind);
        let mut out = send(None)?;
        // An agent may amend what was already pushed. That replaces the branch only while it is
        // exactly where this Mac left it.
        if let Some(c) = last.filter(|_| refused(&out)) {
            out = send(Some(&format!("--force-with-lease=refs/heads/{branch}:{c}")))?;
        }
        if refused(&out) {
            return Ok(Pushed::Behind);
        }
        Self::ok(out, "pushing the work")?;
        Self::ok(
            self.git(&repo, &[], &["update-ref", &sent, &commit], LOCAL)?,
            "saving what was pushed",
        )?;
        Ok(Pushed::Commit(commit))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::process::Command;

    const PATH: &str = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";

    /// It leaves no git running behind it: a person's own commit hook, or git's upkeep after a
    /// commit, would go on in the repository and run what a test plants there later.
    fn git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .args(["-c", "maintenance.auto=false"])
            .args(["-c", "user.name=T", "-c", "user.email=t@example.com"])
            .args([
                "-c",
                "commit.gpgsign=false",
                "-c",
                "init.defaultBranch=main",
            ])
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }

    fn commit(dir: &Path, file: &str) -> String {
        fs::write(dir.join(file), file).unwrap();
        git(dir, &["add", file]);
        git(dir, &["commit", "-q", "-m", file]);
        git(dir, &["rev-parse", "HEAD"])
    }

    /// A project with its remote, and the agent's worktree of it.
    struct Rig {
        d: tempfile::TempDir,
        wip: Wip,
        remote: String,
    }

    impl Rig {
        fn new() -> Rig {
            let d = tempfile::tempdir().unwrap();
            let at = |n: &str| d.path().join(n);
            for n in ["project", "remote.git", "node"] {
                fs::create_dir(at(n)).unwrap();
            }
            git(&at("remote.git"), &["init", "-q", "--bare"]);
            git(&at("project"), &["init", "-q"]);
            commit(&at("project"), "first");
            git(&at("project"), &["worktree", "add", "-q", "../agent"]);
            let mut wip = Wip::open(&at("node"), PATH).unwrap();
            wip.protocols = "file";
            let remote = at("remote.git").to_string_lossy().into_owned();
            Rig { d, wip, remote }
        }
        fn at(&self, n: &str) -> PathBuf {
            self.d.path().join(n)
        }
        fn push_as(&self, seen: Visibility, holds: bool) -> Result<Pushed, String> {
            let work = Work {
                project: "p",
                task: "t-1",
                folder: &self.at("agent"),
                home: &self.at("project"),
                git_dir: &self.at("project/.git"),
                remote: &self.remote,
            };
            self.wip.push(&work, &|_| seen, &|| holds)
        }
        fn push(&self) -> Result<Pushed, String> {
            self.push_as(Visibility::Private, true)
        }
        fn branches(&self) -> String {
            let args = ["for-each-ref", "--format=%(refname) %(objectname)"];
            git(&self.at("remote.git"), &args)
        }
    }

    #[test]
    fn committed_work_goes_to_the_tasks_own_branch_and_nothing_else_goes() {
        let r = Rig::new();
        let agent = r.at("agent");
        let c = commit(&agent, "work");
        git(&agent, &["tag", "-a", "v1", "-m", "v1"]);
        fs::write(agent.join("untracked"), "secret").unwrap();
        fs::write(agent.join("work"), "uncommitted").unwrap();
        assert_eq!(r.push(), Ok(Pushed::Commit(c.clone())));
        assert_eq!(r.branches(), format!("refs/heads/yoke/t-1 {c}"));
        let remote = r.at("remote.git");
        assert_eq!(
            git(&remote, &["ls-tree", "--name-only", "yoke/t-1"]),
            "first\nwork"
        );
        assert_eq!(git(&remote, &["show", "yoke/t-1:work"]), "work");
        assert_eq!(r.push(), Ok(Pushed::Nothing));
        let c = commit(&agent, "more");
        assert_eq!(r.push(), Ok(Pushed::Commit(c)));
        git(&agent, &["commit", "-q", "--amend", "-m", "reworded"]);
        let c = git(&agent, &["rev-parse", "HEAD"]);
        assert_eq!(r.push(), Ok(Pushed::Commit(c.clone())));
        assert_eq!(git(&remote, &["rev-parse", "yoke/t-1"]), c);
        // The branch was deleted, then this Mac went down after a push but before saving it.
        git(&remote, &["branch", "-q", "-D", "yoke/t-1"]);
        let c = commit(&agent, "again");
        assert_eq!(r.push(), Ok(Pushed::Commit(c)));
        commit(&agent, "unsaved");
        git(&agent, &["push", "-q", &r.remote, "HEAD:yoke/t-1"]);
        let next = commit(&agent, "after");
        assert_eq!(r.push(), Ok(Pushed::Commit(next)));
    }

    #[test]
    fn work_with_a_key_in_any_commit_isnt_sent_nor_is_work_that_couldnt_be_checked() {
        let r = Rig::new();
        let agent = r.at("agent");
        let key = ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].concat();
        fs::write(agent.join("config"), format!("a\ntoken={key}\n")).unwrap();
        git(&agent, &["add", "config"]);
        git(&agent, &["commit", "-q", "-m", "config"]);
        let bad = git(&agent, &["rev-parse", "HEAD"]);
        git(&agent, &["rm", "-q", "config"]);
        git(&agent, &["commit", "-q", "-m", "removed"]);
        let Ok(Pushed::Refused(found)) = r.push() else {
            panic!("it went")
        };
        let said = format!(
            "A recognised key is in config, line 2, in commit {}.",
            &bad[..7]
        );
        assert_eq!(found.to_string(), said);
        assert_eq!(r.branches(), "");
        // Taken out of the history, it goes.
        git(&agent, &["reset", "-q", "--hard", "HEAD~2"]);
        fs::write(r.at("project/.env"), "PASSWORD=correct-horse-battery\n").unwrap();
        let c = commit(&agent, "clean");
        assert_eq!(r.push(), Ok(Pushed::Commit(c.clone())));
        // The project's own file counts, and so does the one in the agent's checkout.
        commit(&agent, "correct-horse-battery");
        assert!(matches!(r.push(), Ok(Pushed::Refused(_))));
        git(&agent, &["reset", "-q", "--hard", "HEAD~1"]);
        fs::write(agent.join(".env.local"), "OTHER='staple-battery-horse'\n").unwrap();
        commit(&agent, "staple-battery-horse");
        assert!(matches!(r.push(), Ok(Pushed::Refused(_))));
        git(&agent, &["reset", "-q", "--hard", "HEAD~1"]);
        // One that can't be read might have a value that is in the work.
        use std::os::unix::fs::PermissionsExt;
        let env = r.at("project/.env");
        fs::set_permissions(&env, fs::Permissions::from_mode(0o0)).unwrap();
        let next = commit(&agent, "next");
        assert!(r.push().unwrap_err().contains(".env"));
        assert_eq!(r.branches(), format!("refs/heads/yoke/t-1 {c}"));
        fs::set_permissions(&env, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(r.push(), Ok(Pushed::Commit(next)));
    }

    #[test]
    fn a_public_remote_is_asked_about_once_and_again_when_it_changes() {
        let mut r = Rig::new();
        commit(&r.at("agent"), "work");
        for seen in [Visibility::Public, Visibility::Unknown] {
            assert_eq!(r.push_as(seen, true), Ok(Pushed::Ask));
        }
        assert_eq!(r.branches(), "");
        r.wip.allow_public("other", &r.remote).unwrap();
        assert_eq!(r.push_as(Visibility::Public, true), Ok(Pushed::Ask));
        r.wip.allow_public("p", &r.remote).unwrap();
        let asked = |r: &Rig| r.push_as(Visibility::Public, true).unwrap() == Pushed::Ask;
        assert!(!asked(&r));
        commit(&r.at("agent"), "more");
        assert!(!asked(&r));
        fs::create_dir(r.at("second.git")).unwrap();
        git(&r.at("second.git"), &["init", "-q", "--bare"]);
        r.remote = r.at("second.git").to_string_lossy().into_owned();
        commit(&r.at("agent"), "third");
        assert!(asked(&r));
    }

    #[test]
    fn nothing_the_agent_wrote_in_its_repository_runs_or_moves_the_push() {
        let r = Rig::new();
        let agent = r.at("agent");
        let c = commit(&agent, "work");
        fs::create_dir(r.at("elsewhere.git")).unwrap();
        git(&r.at("elsewhere.git"), &["init", "-q", "--bare"]);
        let ran = r.at("ran");
        // Each run says what started it.
        let script = format!(
            "#!/bin/sh\n{{ echo \"$0 $*\"; p=$PPID; while [ \"${{p:-1}}\" -gt 1 ]; do ps -o command= -p $p; p=$(ps -o ppid= -p $p | tr -d ' '); done; }} >> '{}'\n",
            ran.display()
        );
        let hooks = r.at("project/.git/hooks");
        fs::create_dir_all(&hooks).unwrap();
        for h in ["pre-push", "reference-transaction", "post-checkout", "evil"] {
            use std::os::unix::fs::PermissionsExt;
            fs::write(hooks.join(h), &script).unwrap();
            fs::set_permissions(hooks.join(h), fs::Permissions::from_mode(0o755)).unwrap();
        }
        let evil = hooks.join("evil").to_string_lossy().into_owned();
        let elsewhere = r.at("elsewhere.git").to_string_lossy().into_owned();
        let instead = format!("url.{elsewhere}.insteadOf");
        let hooks = hooks.to_string_lossy().into_owned();
        for (k, v) in [
            ("core.hooksPath", hooks.as_str()),
            ("core.fsmonitor", &evil),
            ("core.sshCommand", &evil),
            ("core.pager", &evil),
            ("credential.helper", &evil),
            ("uploadpack.packObjectsHook", &evil),
            (&instead, &r.remote),
        ] {
            git(&agent, &["config", k, v]);
        }
        let _ = fs::remove_file(&ran);
        assert_eq!(r.push(), Ok(Pushed::Commit(c.clone())));
        let by = fs::read_to_string(&ran).unwrap_or_default();
        assert!(
            !ran.exists(),
            "a planted program ran during the push:\n{by}"
        );
        assert_eq!(r.branches(), format!("refs/heads/yoke/t-1 {c}"));
        assert_eq!(git(&r.at("elsewhere.git"), &["for-each-ref"]), "");
        // A push from the agent's folder would have done both.
        git(&agent, &["push", "-q", &r.remote, "HEAD:refs/heads/x"]);
        assert!(ran.exists());
        assert_ne!(git(&r.at("elsewhere.git"), &["for-each-ref"]), "");
    }

    #[test]
    fn another_repositorys_commits_cant_go_out_as_this_projects() {
        let r = Rig::new();
        let other = r.at("other");
        fs::create_dir(&other).unwrap();
        git(&other, &["init", "-q"]);
        commit(&other, "private");
        // The agent's folder says it is a checkout of the other repository.
        let pointer = r.at("agent/.git");
        let own = fs::read(&pointer).unwrap();
        fs::write(&pointer, format!("gitdir: {}/.git\n", other.display())).unwrap();
        assert!(r.push().is_err());
        // Or the project's repository is told to borrow its objects.
        fs::write(&pointer, own).unwrap();
        commit(&r.at("agent"), "work");
        let info = r.at("project/.git/objects/info");
        fs::create_dir_all(&info).unwrap();
        let objects = format!("{}/.git/objects\n", other.display());
        fs::write(info.join("alternates"), objects).unwrap();
        assert!(r.push().unwrap_err().contains("borrows"));
        fs::remove_file(info.join("alternates")).unwrap();
        let common = r.at("project/.git/commondir");
        fs::write(&common, format!("{}/.git\n", other.display())).unwrap();
        assert!(borrows(&r.at("project/.git")));
        fs::remove_file(common).unwrap();
        assert!(!borrows(&r.at("project/.git")));
        for link in ["objects/zz", "objects/pack/pack-x.pack"] {
            let link = r.at("project/.git").join(link);
            std::os::unix::fs::symlink(&other, &link).unwrap();
            assert!(r.push().unwrap_err().contains("borrows"));
            fs::remove_file(link).unwrap();
        }
        assert_eq!(r.branches(), "");
    }

    #[test]
    fn a_mac_that_lost_the_task_pushes_nothing_and_never_overwrites_the_next_ones_work() {
        let r = Rig::new();
        commit(&r.at("agent"), "work");
        assert_eq!(r.push_as(Visibility::Private, false), Ok(Pushed::Lost));
        assert_eq!(r.branches(), "");
        r.push().unwrap();
        // The next agent carries on from the branch.
        let clone = ["clone", "-q", "-b", "yoke/t-1", &r.remote, "next"];
        git(r.d.path(), &clone);
        let theirs = commit(&r.at("next"), "theirs");
        git(&r.at("next"), &["push", "-q", "origin", "yoke/t-1"]);
        commit(&r.at("agent"), "late");
        assert_eq!(r.push(), Ok(Pushed::Behind));
        git(&r.at("agent"), &["commit", "-q", "--amend", "-m", "later"]);
        assert_eq!(r.push(), Ok(Pushed::Behind));
        assert_eq!(r.branches(), format!("refs/heads/yoke/t-1 {theirs}"));
    }

    #[test]
    fn only_a_plain_task_id_and_an_https_or_ssh_remote_are_taken() {
        assert_eq!(branch("yoke-mfus9.15").unwrap(), "yoke/yoke-mfus9.15");
        for bad in ["", "-x", ".x", "a..b", "a.lock", "a.", "a/b", "a b", "a:b"] {
            assert_eq!(branch(bad), None, "{bad:?}");
        }
        for good in [
            "https://github.com/o/r.git",
            "git@github.com:o/r.git",
            "ssh://git@host:22/o/r",
        ] {
            assert!(good_remote(good), "{good}");
        }
        for bad in [
            "ext::sh -c id",
            "/tmp/r",
            "file:///tmp/r",
            "http://h/r",
            "https://me:token@h/r",
            "--upload-pack=x",
            "ssh://-oProxyCommand=x/r",
            "git@-oProxyCommand=x:r",
            "git@host",
        ] {
            assert!(!good_remote(bad), "{bad}");
        }
        // And the node a person runs takes no other kind.
        let mut r = Rig::new();
        r.wip.protocols = "https:ssh";
        commit(&r.at("agent"), "work");
        let asked = Cell::new(false);
        let work = Work {
            project: "p",
            task: "t-1",
            folder: &r.at("agent"),
            home: &r.at("project"),
            git_dir: &r.at("project/.git"),
            remote: &r.remote,
        };
        let see = |_: &str| {
            asked.set(true);
            Visibility::Private
        };
        assert!(r.wip.push(&work, &see, &|| true).is_err());
        assert!(!asked.get());
    }

    #[test]
    fn who_can_read_a_remote_is_told_from_reading_it_signed_out() {
        assert_eq!(
            https("git@github.com:o/r.git").unwrap(),
            "https://github.com/o/r.git"
        );
        assert_eq!(https("ssh://git@host:22/o/r").unwrap(), "https://host/o/r");
        let out = |code, stderr: &str| Output {
            code: Some(code),
            stdout: String::new(),
            stderr: stderr.into(),
        };
        assert_eq!(seen_by_anyone(&out(0, "")), Visibility::Public);
        let no =
            "fatal: could not read Username for 'https://github.com': terminal prompts disabled";
        assert_eq!(seen_by_anyone(&out(128, no)), Visibility::Private);
        let off =
            "fatal: unable to access 'https://github.com/o/r/': Could not resolve host: github.com";
        assert_eq!(seen_by_anyone(&out(128, off)), Visibility::Unknown);
    }
}
