//! Work in progress, pushed by the node so another Mac can carry on: an agent's committed work
//! goes to a branch of its own per task on the project's git remote. Uncommitted and untracked
//! files never go.
//!
//! The node isn't held to an agent's limits, and an agent can write its folder's `.git`. So the
//! folder gives only the id of its commit. The commit is fetched from the project's own git
//! directory, as it was when the project was added, into a repository only the node writes, and
//! pushed from there to the project's remote: no hook, remote or setting the agent wrote is used,
//! and no other repository's commits can be sent.

use super::contract::valid_id;
use crate::exec::{self, Output, Spec};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const LOCAL: Duration = Duration::from_secs(60);
const NETWORK: Duration = Duration::from_secs(300);

/// Git's settings when it reads a remote as someone with no sign-in would.
const NOBODY: [&str; 5] = [
    "GIT_CONFIG_GLOBAL=/dev/null",
    "GIT_CONFIG_SYSTEM=/dev/null",
    // Apple's git has settings of its own beside those, which name the keychain.
    "GIT_CONFIG_NOSYSTEM=1",
    // Where `.netrc` would be.
    "HOME=/var/empty",
    "GIT_ALLOW_PROTOCOL=https",
];

/// Holds the end that reads the project's repository to that repository's own objects (`GIT`), and
/// the node's (`NODE`), whatever a link in it points to by then. Sandbox rules see a file's real path.
const OWN_OBJECTS: &str = r##"(version 1)
(allow default)
(deny file-read* (regex #"/objects/"))
(allow file-read* (subpath (param "GIT")) (subpath (param "NODE")))
"##;

/// What to push, from what the node saved of the project: nothing here is an agent's word.
pub struct Work<'a> {
    pub project: &'a str,
    pub task: &'a str,
    /// The agent's checkout.
    pub folder: &'a Path,
    /// The commit made there.
    pub commit: &'a str,
    /// Newer files than its are on the branch already.
    pub late: bool,
    /// The project's git directory on this Mac.
    pub git_dir: &'a Path,
    /// The project's remote, an https or ssh address.
    pub remote: &'a str,
    /// What this same agent's last push left on the task's branch there.
    pub last: Option<&'a str>,
    /// What a later push of its was to leave there, which wasn't heard to land.
    pub unheard: Option<&'a str>,
}

/// A setting as git said it, if it is there, or why git didn't say.
pub type Said = Result<Option<String>, String>;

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
    /// `commit` is on the task's branch, under `tip`, which joins it to what was pushed before.
    Joined { commit: String, tip: String },
    /// Nothing was committed since the last push.
    Nothing,
    /// The remote is public, or might be, and the project's owner hasn't said yes to it.
    Ask,
    /// The branch holds work this Mac didn't push. It is never overwritten.
    Behind,
    /// This Mac no longer holds the task.
    Lost,
    /// The project's repository lacks part of its history, so it can't be pushed anywhere.
    Partial,
    /// It takes its objects from elsewhere (see [`borrows`]), so none are read from it.
    Borrows,
    /// It names its objects by SHA-256, and the node's own repository by SHA-1.
    Sha256,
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

/// Whether an address after its `ssh://` has a password beside its name.
fn names_password(rest: &str) -> bool {
    let host = rest.split('/').next().unwrap_or_default();
    host.rsplit_once('@')
        .is_some_and(|(who, _)| who.contains(':'))
}

/// An https address without a name or password in it, `ssh://` without a password, or
/// `git@host:path`.
fn good_remote(remote: &str) -> bool {
    !remote.contains(|c: char| c.is_whitespace() || c.is_control())
        && (remote
            .strip_prefix("https://")
            .is_some_and(|r| !r.is_empty() && !r.contains('@'))
            || remote
                .strip_prefix("ssh://")
                .is_some_and(|r| !r.is_empty() && !r.starts_with('-') && !names_password(r))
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

/// Whether the git directory lacks some of its history: a clone made with `--depth` or `--filter`.
fn partial(git_dir: &Path) -> bool {
    let promised = |e: fs::DirEntry| e.path().extension().is_some_and(|x| x == "promisor");
    git_dir.join("shallow").exists()
        || fs::read_dir(git_dir.join("objects/pack")).is_ok_and(|all| all.flatten().any(promised))
}

/// The most of a checkout's log that is read.
const LOG_MAX: u64 = 32 << 20;

/// The most commits of a checkout's log that are looked at.
const STEPS_MAX: usize = 5000;

/// A step in a checkout's log of where it has been.
struct Step {
    /// All of it but who, which tells it from the others.
    key: String,
    from: String,
    to: String,
    /// When, in seconds.
    at: u64,
    /// Whether it left for another place, by `git checkout` or `git switch`.
    left: bool,
    /// Whether it stayed where it was or git says it only went somewhere, which its time tells too, unless the commit there
    /// was made in that same second.
    went: bool,
}

/// Whether `id` is a commit's.
fn an_id(id: &str) -> bool {
    matches!(id.len(), 40 | 64) && id.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The first `max` bytes of the file at `path` in a git directory. An agent can put anything there,
/// such as a pipe that never ends, and only a plain file is read.
fn plain(path: &Path, max: u64) -> Option<String> {
    use std::io::Read;
    use std::os::unix::fs::OpenOptionsExt;
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut text = Vec::new();
    file.take(max).read_to_end(&mut text).ok()?;
    Some(String::from_utf8_lossy(&text).into_owned())
}

/// The log of the checkout with git directory `dir`.
fn steps(dir: &Path) -> Option<Vec<Step>> {
    let log = plain(&dir.join("logs/HEAD"), LOG_MAX)?;
    let step = |l: &str| {
        let (line, how) = l.split_once('\t').unwrap_or((l, ""));
        let mut words = line.split(' ');
        let (from, to) = (words.next()?, words.next()?);
        let at = line.rsplit(' ').nth(1)?;
        // What git did, before the commit's own words.
        let (did, rest) = how.split_once(": ").unwrap_or((how, ""));
        let forward = !did.starts_with("commit") && rest.eq_ignore_ascii_case("fast-forward");
        (an_id(from) && an_id(to)).then_some(Step {
            key: format!("{from} {to} {at} {how}"),
            from: from.into(),
            to: to.into(),
            at: at.parse().ok()?,
            left: did == "checkout",
            went: from == to
                || ["checkout", "reset"].contains(&did)
                || did.ends_with(" (start)")
                || forward,
        })
    };
    Some(log.lines().filter_map(step).collect())
}

/// A commit's own time, and what it is on top of.
struct About {
    at: u64,
    parents: Vec<String>,
}

/// Where a checkout is.
#[derive(PartialEq)]
struct Place {
    step: Option<String>,
    head: Option<String>,
    rebase: Option<String>,
}

/// What was committed in a checkout.
#[derive(Debug, Default, PartialEq)]
pub struct Made {
    /// Each commit its agent still wants, oldest first, without those under another of them.
    pub commits: Vec<String>,
    /// What a rebase that is under way has made so far, which may still change.
    pub midway: Option<String>,
    /// What is checked out, when it is new and wasn't made there: whose it is can't be told.
    pub elsewhere: Option<String>,
    /// Every commit made there, wanted or not, oldest first.
    pub all: Vec<String>,
}

/// Remove what fetches that were ended left in `repo` more than an hour ago.
fn sweep(repo: &Path) {
    let old = |e: &fs::DirEntry| {
        let age = e.metadata().and_then(|m| m.modified());
        e.file_name().to_string_lossy().starts_with("tmp_pack_")
            && age.is_ok_and(|t| t.elapsed().is_ok_and(|a| a > Duration::from_secs(3600)))
    };
    let all = fs::read_dir(repo.join("objects/pack"));
    for e in all.into_iter().flatten().flatten().filter(old) {
        let _ = fs::remove_file(e.path());
    }
}

/// Held while a project's repository is made, so two agents' first pushes don't make it at once.
static MAKING: Mutex<()> = Mutex::new(());

/// Work already on a task's branch when an agent takes the task.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Earlier {
    pub commit: String,
    /// The commits the agent's checkout lacks, as a git bundle holding [`earlier_ref`]; none when
    /// it has them all.
    pub bundle: Option<PathBuf>,
}

/// The ref a task's earlier work has in its bundle.
pub fn earlier_ref(task: &str) -> String {
    format!("refs/earlier/{task}")
}

pub struct Wip {
    dir: PathBuf,
    path: String,
    /// What git may push over: `https:ssh`.
    pub(super) protocols: &'static str,
    /// Asked while each git command runs: once it says yes, the command is ended.
    give_up: Arc<dyn Fn() -> bool + Send + Sync>,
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
            give_up: Arc::new(|| false),
        })
    }

    /// This one, ending each git command it runs once `give_up` says yes.
    pub fn until(mut self, give_up: impl Fn() -> bool + Send + Sync + 'static) -> Wip {
        self.give_up = Arc::new(give_up);
        self
    }

    /// This one, ending each git command it runs at `end` too.
    pub fn by(&self, end: Instant) -> Wip {
        let give_up = self.give_up.clone();
        Wip {
            dir: self.dir.clone(),
            path: self.path.clone(),
            protocols: self.protocols,
            give_up: Arc::new(move || Instant::now() >= end || give_up()),
        }
    }

    fn git(
        &self,
        cwd: &Path,
        env: &[&str],
        args: &[&str],
        timeout: Duration,
    ) -> Result<Output, String> {
        // The node's own folder may be inside a repository, such as a home folder kept in git, whose
        // settings are none of its business.
        let above = format!("GIT_CEILING_DIRECTORIES={}", self.above().display());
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
            "GIT_SSH_COMMAND=ssh -oBatchMode=yes -oStrictHostKeyChecking=yes -oConnectTimeout=10 -oServerAliveInterval=5",
            "LC_ALL=C",
            // An object missing from a checkout isn't fetched: the agent's own settings would say
            // from where, and with what command. Older gits know only the second of these.
            "GIT_NO_LAZY_FETCH=1",
            "GIT_ALLOW_PROTOCOL=",
            &above,
        ];
        all.extend(env);
        all.push("git");
        all.extend(args);
        let all: Vec<String> = all.iter().map(|s| s.to_string()).collect();
        let spec = Spec {
            program: "/usr/bin/env",
            args: &all,
            cwd,
            path: &self.path,
            stdin: None,
            timeout,
        };
        exec::run_whole_until(spec, &*self.give_up)
            .map_err(|e| format!("git {}: {e}", args[0]))?
            .ok_or_else(|| format!("git {} was ended before it was done", args[0]))
    }

    fn above(&self) -> &Path {
        self.dir.parent().unwrap_or(&self.dir)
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
        self.git(
            &self.dir,
            &NOBODY,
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
        self.save_allowed(&all)
    }

    fn save_allowed(&self, all: &BTreeMap<String, String>) -> io::Result<()> {
        let tmp = self.dir.join("public.json.tmp");
        fs::write(&tmp, serde_json::to_vec(all).expect("serializable"))?;
        fs::rename(tmp, self.dir.join("public.json"))
    }

    /// The owner took their yes to `remote` back, so nothing more goes there while anyone may read it.
    pub fn forbid_public(&mut self, project: &str, remote: &str) -> io::Result<()> {
        let mut all = self.allowed();
        if all.get(project).is_none_or(|r| r != remote) {
            return Ok(());
        }
        all.remove(project);
        self.save_allowed(&all)
    }

    /// The public remote the project's owner said yes to.
    pub fn public(&self, project: &str) -> Option<String> {
        self.allowed().remove(project)
    }

    /// Whether `remote` answers with this Mac's own git sign-in.
    pub fn reaches(&self, remote: &str) -> bool {
        let over = format!("GIT_ALLOW_PROTOCOL={}", self.protocols);
        self.git(
            &self.dir,
            &[&over],
            &["ls-remote", "--", remote, "HEAD"],
            NETWORK,
        )
        .is_ok_and(|out| out.success())
    }

    /// The git directory of the very checkout `folder` is in, apart from any other worktree's.
    pub fn checkout(&self, folder: &Path) -> Result<PathBuf, String> {
        let dir = Self::ok(
            self.git(folder, &[], &["rev-parse", "--absolute-git-dir"], LOCAL)?,
            "finding the agent's checkout",
        )?;
        fs::canonicalize(dir).map_err(|e| e.to_string())
    }

    /// Whether `folder` has no commit checked out because there is none: it is in no repository, or
    /// in one whose branch has no commit yet.
    pub fn bare_of_commits(&self, folder: &Path) -> bool {
        let Ok(real) = fs::canonicalize(folder) else {
            return false;
        };
        if !real
            .ancestors()
            .any(|d| d.join(".git").symlink_metadata().is_ok())
        {
            return true;
        }
        let says = |args: &[&str]| {
            self.git(folder, &[], args, LOCAL)
                .ok()
                .and_then(|out| out.code)
        };
        says(&["symbolic-ref", "-q", "HEAD"]) == Some(0)
            && says(&["rev-parse", "-q", "--verify", "HEAD"]) == Some(1)
    }

    /// Where `folder`'s checkout is in its own log of where it has been; empty at its start, none
    /// without a log.
    pub fn mark(&self, folder: &Path) -> Option<String> {
        let all = steps(&self.checkout(folder).ok()?)?;
        Some(all.last().map_or(String::new(), |s| s.key.clone()))
    }

    /// What was committed in `folder`'s checkout since `mark`, or since the time `at` where its log
    /// doesn't tell.
    ///
    /// Git gives a commit and the step to it in the log one time, so a commit was made there when
    /// the two are the same: one that was only gone to has an earlier time. It is still wanted while
    /// `HEAD`, a branch or a tag has it, or when it was left for another place, not replaced or dropped.
    pub fn committed(&self, folder: &Path, mark: Option<&str>, at: u64) -> Result<Made, String> {
        let dir = self.checkout(folder)?;
        let mut tries = 0;
        loop {
            let made = self.made_in(folder, &dir, mark, at)?;
            tries += 1;
            // Its agent goes on while this reads.
            if made.1 == self.place(folder, &dir) || tries == 5 {
                return Ok(made.0);
            }
        }
    }

    /// Where a checkout is: its last step, its commit, and the one a rebase under way began at.
    fn place(&self, folder: &Path, dir: &Path) -> Place {
        let rebase = ["rebase-merge", "rebase-apply"]
            .iter()
            .find_map(|d| plain(&dir.join(d).join("orig-head"), 100));
        Place {
            step: steps(dir).and_then(|all| all.last().map(|s| s.key.clone())),
            head: self.head(folder).ok(),
            rebase: rebase.map(|id| id.trim().to_string()),
        }
    }

    fn made_in(
        &self,
        folder: &Path,
        dir: &Path,
        mark: Option<&str>,
        at: u64,
    ) -> Result<(Made, Place), String> {
        let place = self.place(folder, dir);
        if mark.is_none() {
            // Whether it holds a commit at all.
            self.head(folder)?;
        }
        // With none, or one emptied since, whose a commit there is can't be told.
        let had = mark.is_some_and(|m| !m.is_empty());
        let log = steps(dir)
            .filter(|all| !(had && all.is_empty()))
            .ok_or("git keeps no log of the checkout")?;
        let since = match mark.map(|m| log.iter().position(|s| s.key == m)) {
            Some(Some(i)) => &log[i + 1..],
            Some(None) if mark == Some("") => &log[..],
            // Git clears out old steps in time.
            _ => &log[log.iter().position(|s| s.at >= at).unwrap_or(log.len())..],
        };
        let since = &since[since.len().saturating_sub(STEPS_MAX)..];
        let mut ids: Vec<&str> = since.iter().map(|s| &*s.to).collect();
        // While a rebase is under way, the commit it began at says whose work it is.
        let began = place.rebase.as_ref().filter(|r| an_id(r));
        ids.extend(place.head.as_deref());
        ids.extend(began.map(|r| &**r));
        ids.sort_unstable();
        ids.dedup();
        let about = self.about(folder, &ids)?;
        let made = |s: &&Step| !s.went && about.get(&s.to).is_some_and(|c| c.at == s.at);
        let mut all: Vec<String> = Vec::new();
        for s in since.iter().filter(made) {
            all.retain(|c| *c != s.to);
            all.push(s.to.clone());
        }
        let new = |id: &str| about.get(id).is_some_and(|c| c.at >= at);
        // What is checked out counts too where the log doesn't go back to the take.
        if let Some(head) = place.head.as_ref().filter(|h| !all.contains(h)) {
            let here = || mark.is_none() && log.iter().any(|s| s.to == **head && made(&s));
            if new(head) && here() {
                all.push(head.clone());
            }
        }
        let at_now = began.or(place.head.as_ref());
        let elsewhere = at_now.filter(|h| !all.contains(h) && new(h)).cloned();
        if all.is_empty() {
            let made = Made {
                elsewhere,
                ..Made::default()
            };
            return Ok((made, place));
        }
        let mut args = vec!["rev-list", "--ignore-missing"];
        args.extend(all.iter().map(|c| &**c));
        args.extend(["--not", "--branches", "--tags"]);
        // A rebase's own commits aren't wanted yet.
        args.extend(at_now.map(|h| &**h));
        let gone = Self::ok(
            self.git(folder, &[], &args, LOCAL)?,
            "reading which commits are still there",
        )?;
        let gone: HashSet<&str> = gone.lines().collect();
        let wanted = |c: &&String| {
            let last = since.iter().rfind(|s| s.from == **c && s.to != **c);
            !gone.contains(&***c) || last.is_some_and(|s| s.left)
        };
        let commits: Vec<String> = all.iter().filter(wanted).cloned().collect();
        let under: HashSet<String> = (commits.iter())
            .filter_map(|c| about.get(c))
            .flat_map(|c| c.parents.iter().cloned())
            .collect();
        let midway = (place.head.clone())
            .filter(|h| place.rebase.is_some() && all.contains(h) && gone.contains(&**h));
        let made = Made {
            commits: commits.into_iter().filter(|c| !under.contains(c)).collect(),
            midway,
            elsewhere,
            all,
        };
        Ok((made, place))
    }

    /// The time and parents of each of `ids` that `folder`'s repository has.
    fn about(&self, folder: &Path, ids: &[&str]) -> Result<HashMap<String, About>, String> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let mut args = vec!["rev-list", "--no-walk", "--ignore-missing"];
        args.extend(["--format=%H %ct %P"]);
        args.extend(ids);
        let said = Self::ok(
            self.git(folder, &[], &args, LOCAL)?,
            "reading the agent's commits",
        )?;
        let of = |l: &str| {
            let mut words = l.split(' ');
            let id = words.next().filter(|id| an_id(id))?;
            let at = words.next()?.parse().ok()?;
            let parents = words.map(str::to_string).collect();
            Some((id.to_string(), About { at, parents }))
        };
        Ok(said.lines().filter_map(of).collect())
    }

    /// Whether a remote is known to have `commit`: the node pushed or read it for a task of `project`,
    /// or `folder`'s repository has it from its last fetch or push.
    pub fn on_a_remote(&self, project: &str, folder: &Path, commit: &str) -> Result<bool, String> {
        let repo = self.repo(project);
        if repo.is_dir() {
            let has = ["for-each-ref", "--count=1", "--contains", commit];
            let refs = ["refs/sent", "refs/earlier"];
            // It fails for a commit the node's own repository lacks.
            let out = self.git(&repo, &[], &[&has[..], &refs].concat(), LOCAL)?;
            if out.success() && !out.stdout.trim().is_empty() {
                return Ok(true);
            }
        }
        let lacks = ["rev-list", "-n", "1", commit, "--not", "--remotes"];
        let said = Self::ok(
            self.git(folder, &[], &lacks, LOCAL)?,
            "reading which commits a remote has",
        )?;
        Ok(said.is_empty())
    }

    /// Whether `last` already has `commit`, in the repository at `dir`; none when git can't tell.
    pub fn within(&self, dir: &Path, commit: &str, last: &str) -> Option<bool> {
        let has = ["merge-base", "--is-ancestor", commit, last];
        match self.git(dir, &[], &has, LOCAL).ok()?.code {
            Some(0) => Some(true),
            Some(1) => Some(false),
            _ => None,
        }
    }

    /// The commit `folder` has checked out.
    pub fn head(&self, folder: &Path) -> Result<String, String> {
        let commit = Self::ok(
            self.git(
                folder,
                &[],
                &["rev-parse", "--verify", "HEAD^{commit}"],
                LOCAL,
            )?,
            "reading the agent's commit",
        )?;
        if !an_id(&commit) {
            return Err("the agent's folder gave no commit".into());
        }
        Ok(commit)
    }

    /// The git directory of the project in `folder`, and the address its `origin` is pushed to, if it
    /// has one that can be, or why git didn't say.
    pub fn project(&self, folder: &Path) -> Result<(PathBuf, Said), String> {
        let dir = Self::ok(
            self.git(
                folder,
                &[],
                &["rev-parse", "--path-format=absolute", "--git-common-dir"],
                LOCAL,
            )?,
            "reading the project's git directory",
        )?;
        // Git exits with 1 for a setting that isn't there, and one that is there prints a line even
        // when it is empty. Anything else, such as a git that was ended, says nothing of it.
        let get = |key| -> Said {
            let out = self.git(folder, &[], &["config", "--local", "--get", key], LOCAL)?;
            match out.code {
                Some(1) => Ok(None),
                Some(0) if !out.stdout.is_empty() => Ok(Some(out.stdout.trim().to_string())),
                _ => Err(format!("reading {key}: {}", out.stderr.trim())),
            }
        };
        let remote = match get("remote.origin.pushurl") {
            Ok(None) => get("remote.origin.url"),
            set => set,
        };
        Ok((
            fs::canonicalize(dir).map_err(|e| e.to_string())?,
            remote.map(|r| r.filter(|r| self.takes(r))),
        ))
    }

    fn takes(&self, remote: &str) -> bool {
        // Tests push to a folder.
        good_remote(remote) || (cfg!(test) && self.protocols == "file" && !remote.is_empty())
    }

    pub(super) fn repo(&self, project: &str) -> PathBuf {
        self.dir.join(format!("{project}.git"))
    }

    /// The node's own repository for `project`, made when there is none.
    fn made(&self, project: &str) -> Result<PathBuf, String> {
        let repo = self.repo(project);
        let _one = MAKING.lock().unwrap_or_else(|e| e.into_inner());
        let arg = repo.to_string_lossy();
        Self::ok(
            self.git(&self.dir, &[], &["init", "-q", "--bare", "--", &arg], LOCAL)?,
            "making the node's repository",
        )?;
        Ok(repo)
    }

    /// A commit with the files of `commit`, or with `tip`'s when that is `late`, on top of both: what
    /// an agent rewrote goes on the branch without taking off what is there.
    fn joined(&self, repo: &Path, tip: &str, commit: &str, late: bool) -> Result<String, String> {
        let who = [
            "GIT_AUTHOR_NAME=Yoke",
            "GIT_AUTHOR_EMAIL=yoke@localhost",
            "GIT_COMMITTER_NAME=Yoke",
            "GIT_COMMITTER_EMAIL=yoke@localhost",
        ];
        let tree = format!("{}^{{tree}}", if late { tip } else { commit });
        let said = "The agent's newer commits, in place of those saved before";
        let join = [
            "-c",
            "commit.gpgsign=false",
            "commit-tree",
            &tree,
            "-p",
            tip,
            "-p",
            commit,
            "-m",
            said,
        ];
        Self::ok(
            self.git(repo, &who, &join, LOCAL)?,
            "joining the agent's newer commits to those saved before",
        )
    }

    /// Bring `commit` from the project's repository into the node's.
    fn bring(&self, repo: &Path, git_dir: &Path, commit: &str) -> Result<(), String> {
        let borrowed =
            "the project's repository borrows another's objects, so its work isn't pushed";
        if borrows(git_dir) {
            return Err(borrowed.into());
        }
        sweep(repo);
        let from = git_dir.to_string_lossy();
        let node = fs::canonicalize(repo).map_err(|e| e.to_string())?;
        let held = [
            format!("GIT={from}"),
            format!("NODE={}", node.to_string_lossy()),
        ];
        Self::ok(
            self.git(
                repo,
                &[
                    "GIT_ALLOW_PROTOCOL=file",
                    "/usr/bin/sandbox-exec",
                    "-D",
                    &held[0],
                    "-D",
                    &held[1],
                    "-p",
                    OWN_OBJECTS,
                ],
                &[
                    "fetch",
                    "-q",
                    "--no-tags",
                    // The end that reads the agent's settings may fetch nothing itself.
                    "--upload-pack=GIT_ALLOW_PROTOCOL= git-upload-pack",
                    "--",
                    &from,
                    commit,
                ],
                // The first one brings the whole history.
                NETWORK,
            )?,
            "reading the commit from the project's repository",
        )?;
        if borrows(git_dir) {
            return Err(borrowed.into());
        }
        Ok(())
    }

    /// The work on `task`'s branch at `remote`, if there is any. What a checkout at `base` lacks of
    /// it is written to `bundle`, for an agent that can't read the node's folder or the network.
    pub fn earlier(
        &self,
        work: &Work,
        base: Option<&str>,
        bundle: &Path,
    ) -> Result<Option<Earlier>, String> {
        let branch = branch(work.task).ok_or("that task's id can't name a branch")?;
        if !valid_id(work.project) || !self.takes(work.remote) {
            return Err("the project's remote can't be read".into());
        }
        let over = format!("GIT_ALLOW_PROTOCOL={}", self.protocols);
        let from = format!("refs/heads/{branch}");
        let there = Self::ok(
            self.git(
                &self.dir,
                &[&over],
                &["ls-remote", "--", work.remote, &from],
                NETWORK,
            )?,
            "looking for earlier work",
        )?;
        if there.is_empty() {
            return Ok(None);
        }
        let repo = self.made(work.project)?;
        let kept = earlier_ref(work.task);
        let to = format!("+{from}:{kept}");
        Self::ok(
            self.git(
                &repo,
                &[&over],
                &["fetch", "-q", "--no-tags", "--", work.remote, &to],
                NETWORK,
            )?,
            "reading the earlier work",
        )?;
        let commit = Self::ok(
            self.git(&repo, &[], &["rev-parse", "--verify", &kept], LOCAL)?,
            "reading the earlier work",
        )?;
        let file = bundle.to_string_lossy();
        let mut args = vec!["bundle", "create", "-q", &file, &kept];
        let without = base.map(|b| format!("^{b}"));
        if let (Some(base), Some(without)) = (base, &without) {
            self.bring(&repo, work.git_dir, base)?;
            let has = ["merge-base", "--is-ancestor", &commit, base];
            if self.git(&repo, &[], &has, LOCAL)?.success() {
                return Ok(Some(Earlier {
                    commit,
                    bundle: None,
                }));
            }
            args.push(without);
        }
        Self::ok(
            self.git(&repo, &[], &args, LOCAL)?,
            "writing out the earlier work",
        )?;
        Ok(Some(Earlier {
            commit,
            bundle: Some(bundle.into()),
        }))
    }

    /// Note that `tip` is on `task`'s branch. It also keeps git from clearing out what the next push is
    /// compared with.
    fn sent(&self, repo: &Path, task: &str, tip: &str) {
        let sent = format!("refs/sent/{task}");
        if let Err(e) = self
            .git(repo, &[], &["update-ref", &sent, tip], LOCAL)
            .and_then(|out| Self::ok(out, "keeping what was pushed"))
        {
            eprintln!("yoked: {e}");
        }
    }

    /// Push what `work`'s agent has committed, if anything is new. `visibility` is
    /// [`Wip::visibility`]; `holds` says whether this Mac's lease on the task still stands, asked
    /// last, just before the push, with the agent's commit, what the push is to leave on the branch,
    /// and whether `work.unheard` did land.
    pub fn push(
        &self,
        work: &Work,
        visibility: &dyn Fn(&str) -> Visibility,
        holds: &dyn Fn(&str, &str, bool) -> bool,
    ) -> Result<Pushed, String> {
        let branch = branch(work.task).ok_or("that task's id can't name a branch")?;
        if !valid_id(work.project) {
            return Err("a project id is 1 to 64 of A-Z, a-z, 0-9, _ and -".into());
        }
        if !self.takes(work.remote) {
            return Err("the project's remote isn't an https or ssh address".into());
        }
        let commit = work.commit.to_string();
        if work.last == Some(&commit) {
            return Ok(Pushed::Nothing);
        }
        let repo = self.repo(work.project);
        if self.allowed().get(work.project).map(String::as_str) != Some(work.remote)
            && visibility(work.remote) != Visibility::Private
        {
            return Ok(Pushed::Ask);
        }
        self.made(work.project)?;
        if let Err(e) = self.bring(&repo, work.git_dir, &commit) {
            return if partial(work.git_dir) {
                Ok(Pushed::Partial)
            } else if borrows(work.git_dir) {
                Ok(Pushed::Borrows)
            } else if commit.len() == 64 {
                Ok(Pushed::Sha256)
            } else {
                Err(e)
            };
        }
        let over = format!("GIT_ALLOW_PROTOCOL={}", self.protocols);
        // One that did land is on the branch, so the next goes on top of it. One that didn't isn't
        // sent now: its agent may have amended it away.
        let mut landed = None;
        if let Some(unheard) = work.unheard {
            let of = format!("refs/heads/{branch}");
            let ask = ["ls-remote", "--", work.remote, &of];
            let there = Self::ok(
                self.git(&self.dir, &[&over], &ask, NETWORK)?,
                "looking for the last push",
            )?;
            landed = there.starts_with(unheard).then_some(unheard);
        }
        if let Some(tip) = landed {
            self.sent(&repo, work.task, tip);
        }
        let mut tip = commit.clone();
        if let Some(last) = landed.or(work.last) {
            let within = |a: &str, b: &str| {
                self.within(&repo, a, b)
                    .ok_or("comparing it with the last push failed")
            };
            if within(&commit, last)? {
                return Ok(match landed {
                    None => Pushed::Nothing,
                    Some(_) if last == commit => Pushed::Commit(commit),
                    Some(tip) => Pushed::Joined {
                        commit,
                        tip: tip.into(),
                    },
                });
            }
            if !within(last, &commit)? {
                tip = self.joined(&repo, last, &commit, work.late)?;
            }
        }
        if !holds(&commit, &tip, landed.is_some()) {
            return Ok(Pushed::Lost);
        }
        let to = format!("{tip}:refs/heads/{branch}");
        // Never by force: what is on the branch stays there.
        let args = [
            "push",
            "--porcelain",
            "--no-follow-tags",
            "--recurse-submodules=no",
            "--",
            work.remote,
            &to,
        ];
        let out = self.git(&repo, &[&over], &args, NETWORK)?;
        let behind = |l: &str| {
            l.starts_with('!')
                && ["(fetch first)", "(non-fast-forward)"]
                    .iter()
                    .any(|why| l.contains(why))
        };
        let refused = |out: &Output| !out.success() && out.stdout.lines().any(behind);
        if refused(&out) {
            return Ok(Pushed::Behind);
        }
        if !out.success() && partial(work.git_dir) {
            return Ok(Pushed::Partial);
        }
        Self::ok(out, "pushing the work")?;
        self.sent(&repo, work.task, &tip);
        Ok(if tip == commit {
            Pushed::Commit(commit)
        } else {
            Pushed::Joined { commit, tip }
        })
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

    /// A commit made in `dir` a while ago: git's times are in seconds, and one made just now can have the
    /// time of an agent's next step.
    fn commit_before(dir: &Path, file: &str) {
        fs::write(dir.join(file), file).unwrap();
        git(dir, &["add", file]);
        let ident = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
        let done = Command::new("git")
            .args(ident)
            .args(["-c", "commit.gpgsign=false", "commit", "-q", "-m", file])
            .env("GIT_COMMITTER_DATE", "2001-01-01T00:00:00Z")
            .current_dir(dir)
            .status();
        assert!(done.unwrap().success());
    }

    /// A project with its remote, and the agent's worktree of it.
    struct Rig {
        d: tempfile::TempDir,
        wip: Wip,
        remote: String,
        /// What the last push left there.
        last: std::cell::RefCell<Option<String>>,
    }

    impl Rig {
        fn new() -> Rig {
            let d = tempfile::tempdir().unwrap();
            let root = fs::canonicalize(d.path()).unwrap();
            let at = |n: &str| root.join(n);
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
            let last = Default::default();
            Rig {
                d,
                wip,
                remote,
                last,
            }
        }
        fn at(&self, n: &str) -> PathBuf {
            fs::canonicalize(self.d.path()).unwrap().join(n)
        }
        fn push_as(&self, seen: Visibility, holds: bool) -> Result<Pushed, String> {
            let last = self.last.borrow().clone();
            let commit = self.wip.head(&self.at("agent"))?;
            let work = Work {
                project: "p",
                task: "t-1",
                folder: &self.at("agent"),
                commit: &commit,
                late: false,
                git_dir: &self.at("project/.git"),
                remote: &self.remote,
                last: last.as_deref(),
                unheard: None,
            };
            let done = self.wip.push(&work, &|_| seen, &|_, _, _| holds);
            if let Ok(Pushed::Commit(c) | Pushed::Joined { tip: c, .. }) = &done {
                *self.last.borrow_mut() = Some(c.clone());
            }
            done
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
        // The branch was deleted, then this Mac went down after a push but before saving it.
        git(&remote, &["branch", "-q", "-D", "yoke/t-1"]);
        let c = commit(&agent, "again");
        assert_eq!(r.push(), Ok(Pushed::Commit(c)));
        commit(&agent, "unsaved");
        git(&agent, &["push", "-q", &r.remote, "HEAD:yoke/t-1"]);
        let c = commit(&agent, "after");
        assert_eq!(r.push(), Ok(Pushed::Commit(c.clone())));
        git(&agent, &["commit", "-q", "--amend", "-m", "reworded"]);
        let reworded = git(&agent, &["rev-parse", "HEAD"]);
        let Ok(Pushed::Joined { commit: sent, tip }) = r.push() else {
            panic!("it isn't on top of the last")
        };
        assert_eq!(sent, reworded);
        let on = |what: &str| git(&remote, &["rev-parse", what]);
        assert_eq!(on("yoke/t-1"), tip);
        // What went before stays, and the files are the agent's own.
        assert_eq!((on("yoke/t-1^1"), on("yoke/t-1^2")), (c, reworded.clone()));
        assert_eq!(on("yoke/t-1^{tree}"), on(&format!("{reworded}^{{tree}}")));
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
        assert_eq!(r.push(), Ok(Pushed::Borrows));
        fs::remove_file(info.join("alternates")).unwrap();
        let common = r.at("project/.git/commondir");
        fs::write(&common, format!("{}/.git\n", other.display())).unwrap();
        assert!(borrows(&r.at("project/.git")));
        fs::remove_file(common).unwrap();
        assert!(!borrows(&r.at("project/.git")));
        for link in ["objects/zz", "objects/pack/pack-x.pack"] {
            let link = r.at("project/.git").join(link);
            std::os::unix::fs::symlink(&other, &link).unwrap();
            assert_eq!(r.push(), Ok(Pushed::Borrows));
            fs::remove_file(link).unwrap();
        }
        assert_eq!(r.branches(), "");
    }

    #[test]
    fn a_remote_git_couldnt_say_isnt_read_as_none() {
        use std::os::unix::fs::PermissionsExt;
        let r = Rig::new();
        git(&r.at("project"), &["remote", "add", "origin", &r.remote]);
        let bin = r.at("bin");
        fs::create_dir(&bin).unwrap();
        let read = |config: &str| {
            let path = std::env::var("PATH").unwrap();
            let git = format!(
                "#!/bin/sh\ncase $1 in config) {config} ;; esac\nPATH='{path}' exec git \"$@\"\n"
            );
            fs::write(bin.join("git"), git).unwrap();
            fs::set_permissions(bin.join("git"), fs::Permissions::from_mode(0o755)).unwrap();
            let path = format!("{}:{path}", bin.display());
            let mut wip = Wip::open(&r.at("node"), &path).unwrap();
            wip.protocols = "file";
            wip.project(&r.at("project")).unwrap().1
        };
        assert_eq!(read(":"), Ok(Some(r.remote.clone())));
        assert_eq!(read("exit 1"), Ok(None), "it has none");
        assert!(read("exit 0").is_err(), "what it said was lost");
        assert!(read("kill -9 $$").is_err(), "it was ended");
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
            "ssh://me:secret@host/r",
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
            commit: &r.wip.head(&r.at("agent")).unwrap(),
            late: false,
            git_dir: &r.at("project/.git"),
            remote: &r.remote,
            last: None,
            unheard: None,
        };
        let see = |_: &str| {
            asked.set(true);
            Visibility::Private
        };
        assert!(r.wip.push(&work, &see, &|_, _, _| true).is_err());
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

    #[test]
    fn a_checkout_missing_its_objects_cant_have_git_run_a_command_to_fetch_them() {
        use std::os::unix::fs::PermissionsExt;
        let r = Rig::new();
        let (ran, evil) = (r.at("ran"), r.at("evil"));
        fs::write(
            &evil,
            format!("#!/bin/sh\ntouch '{}'\nexit 1\n", ran.display()),
        )
        .unwrap();
        fs::set_permissions(&evil, fs::Permissions::from_mode(0o755)).unwrap();
        let there = r.at("agent");
        for (key, value) in [
            ("core.repositoryformatversion", "1"),
            ("extensions.partialclone", "evil"),
            ("remote.evil.promisor", "true"),
            ("remote.evil.url", &r.remote),
            ("remote.evil.uploadpack", &evil.to_string_lossy()),
        ] {
            git(&there, &["config", key, value]);
        }
        // One whose file is gone: only what is brought to the node's repository misses it.
        commit(&there, "one");
        let blob = git(&there, &["rev-parse", "HEAD:one"]);
        let objects = r.at("project/.git/objects");
        fs::remove_file(objects.join(&blob[..2]).join(&blob[2..])).unwrap();
        assert!(r.push().is_err());
        assert!(!ran.exists(), "bringing the commit ran it");
        // And one that isn't there at all.
        let gone = "1234567890123456789012345678901234567890";
        fs::write(r.at("project/.git/worktrees/agent/HEAD"), gone).unwrap();
        assert!(r.wip.head(&there).is_err());
        assert!(!ran.exists(), "reading the commit ran it");
        // Git by itself does.
        let out = Command::new("git")
            .args(["rev-parse", "--verify", "HEAD^{commit}"])
            .current_dir(&there)
            .output()
            .unwrap();
        assert!(!out.status.success() && ran.exists());
    }

    fn private_other(r: &Rig) -> (PathBuf, String) {
        let other = r.at("other");
        fs::create_dir(&other).unwrap();
        git(&other, &["init", "-q"]);
        let c = commit(&other, "private");
        (other, c)
    }

    #[test]
    fn a_git_dir_swapped_for_a_link_sends_no_other_repositorys_commits() {
        let r = Rig::new();
        let (other, _) = private_other(&r);
        let theirs = format!("gitdir: {}/.git\n", other.display());
        fs::write(r.at("agent/.git"), theirs).unwrap();
        let (dot, aside) = (r.at("project/.git"), r.at("project/.git-aside"));
        let work = Work {
            project: "p",
            task: "t-1",
            folder: &r.at("agent"),
            commit: &r.wip.head(&r.at("agent")).unwrap(),
            late: false,
            git_dir: &dot,
            remote: &r.remote,
            last: None,
            unheard: None,
        };
        // Swapped once everything was looked at.
        let look = |_: &str| {
            fs::rename(&dot, &aside).unwrap();
            std::os::unix::fs::symlink(other.join(".git"), &dot).unwrap();
            Visibility::Private
        };
        assert!(r.wip.push(&work, &look, &|_, _, _| true).is_err());
        assert_eq!(r.branches(), "");
    }

    #[test]
    fn objects_linked_one_by_one_send_no_other_repositorys_commits() {
        let r = Rig::new();
        let (other, theirs) = private_other(&r);
        let mine = r.at("project/.git/objects");
        for dir in fs::read_dir(other.join(".git/objects")).unwrap().flatten() {
            let name = dir.file_name();
            if name.len() != 2 {
                continue;
            }
            fs::create_dir_all(mine.join(&name)).unwrap();
            for o in fs::read_dir(dir.path()).unwrap().flatten() {
                let to = mine.join(&name).join(o.file_name());
                let _ = std::os::unix::fs::symlink(o.path(), to);
            }
        }
        let head = r.at("project/.git/worktrees/agent/HEAD");
        fs::write(head, format!("{theirs}\n")).unwrap();
        assert!(r.push().is_err());
        assert_eq!(r.branches(), "");
    }

    #[test]
    fn reading_a_remote_signed_out_uses_none_of_this_macs_sign_ins() {
        let mut r = Rig::new();
        // Apple's git, whose own settings name the keychain.
        r.wip.path = "/usr/bin:/bin".into();
        let show = |name: &str| {
            let ask = ["config", "--get-all", name];
            r.wip.git(r.d.path(), &NOBODY, &ask, LOCAL).unwrap().stdout
        };
        assert_eq!(show("credential.helper"), "");
    }

    #[test]
    fn reading_a_remote_signed_out_reads_no_netrc_and_no_repository_around_it() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let (bin, home) = (d.path().join("bin"), d.path().join("home"));
        // As a home folder kept in git, with settings of its own.
        for args in [
            &["init", "-q"][..],
            &["config", "url.https://elsewhere/.insteadOf", "https://x/"],
        ] {
            let out = Command::new("git")
                .args(args)
                .current_dir(d.path())
                .output();
            assert!(out.unwrap().status.success());
        }
        fs::create_dir(&bin).unwrap();
        let fake = format!(
            "#!/bin/sh\necho \"$HOME\" > '{}'\n/usr/bin/git config --get-regexp '^url' >> '{0}'\nexit 1\n",
            home.display()
        );
        fs::write(bin.join("git"), fake).unwrap();
        fs::set_permissions(bin.join("git"), fs::Permissions::from_mode(0o755)).unwrap();
        let path = format!("{}:/usr/bin:/bin", bin.display());
        let wip = Wip::open(d.path(), &path).unwrap();
        wip.visibility("https://x/r.git");
        assert_eq!(fs::read_to_string(&home).unwrap(), "/var/empty\n");
        assert!(!Path::new("/var/empty/.netrc").exists());
    }

    #[test]
    fn what_git_started_ends_with_it() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let (bin, ran, up) = (
            d.path().join("bin"),
            d.path().join("ran"),
            d.path().join("up"),
        );
        fs::create_dir(&bin).unwrap();
        let fake = format!(
            "#!/bin/sh\n(touch '{}'; sleep 1; touch '{}') &\nwait\n",
            up.display(),
            ran.display()
        );
        fs::write(bin.join("git"), fake).unwrap();
        fs::set_permissions(bin.join("git"), fs::Permissions::from_mode(0o755)).unwrap();
        let path = format!("{}:/usr/bin:/bin", bin.display());
        let wip = Wip::open(d.path(), &path)
            .unwrap()
            .until(move || up.exists());
        assert!(wip.git(d.path(), &[], &["push"], LOCAL).is_err());
        std::thread::sleep(Duration::from_millis(2000));
        assert!(!ran.exists(), "the helper went on");
    }

    #[test]
    fn two_steps_between_the_same_commits_in_one_second_are_told_apart() {
        let d = tempfile::tempdir().unwrap();
        fs::create_dir(d.path().join("logs")).unwrap();
        let (a, b) = ("a".repeat(40), "b".repeat(40));
        let line = |how: &str| format!("{a} {b} T <t@example.com> 1700000000 +0000\t{how}\n");
        let log = line("commit: one") + &line("merge x: Fast-forward");
        fs::write(d.path().join("logs/HEAD"), log).unwrap();
        let all = steps(d.path()).unwrap();
        assert_ne!(all[0].key, all[1].key);
    }

    #[test]
    fn a_commit_made_elsewhere_in_the_same_second_isnt_taken_for_the_agents() {
        for to in ["checkout --detach", "reset --hard", "merge", "rebase"] {
            let r = Rig::new();
            let agent = r.at("agent");
            let mark = r.wip.mark(&agent);
            // The second may turn in between, and then this shows less.
            commit(&r.at("project"), "theirs");
            let run: Vec<&str> = to.split(' ').chain(["-q", "main"]).collect();
            git(&agent, &run);
            let made = r.wip.committed(&agent, mark.as_deref(), 0).unwrap();
            let log = fs::read_to_string(r.at("project/.git/worktrees/agent/logs/HEAD"));
            assert_eq!(made.all, [""; 0], "{to}: {}", log.unwrap());
        }
    }

    #[test]
    fn a_commits_own_words_never_say_it_was_only_gone_to() {
        let r = Rig::new();
        let agent = r.at("agent");
        let mark = r.wip.mark(&agent);
        for title in [
            "Fast-forward",
            "Handle a fast-forward",
            "Retry (start): wait longer",
            "reset: all of it",
            "checkout: moving from a to b",
        ] {
            git(&agent, &["commit", "-q", "--allow-empty", "-m", title]);
            let one = git(&agent, &["rev-parse", "HEAD"]);
            let made = r.wip.committed(&agent, mark.as_deref(), 0).unwrap();
            assert_eq!(made.commits, [one], "{title}");
        }
    }

    #[test]
    fn what_a_finished_rebase_replaced_stays_replaced_while_another_is_under_way() {
        let r = Rig::new();
        let agent = r.at("agent");
        git(&agent, &["checkout", "-q", "-b", "work"]);
        let mark = r.wip.mark(&agent);
        commit(&agent, "one");
        commit_before(&r.at("project"), "newer");
        git(&agent, &["rebase", "-q", "main"]);
        let new = git(&agent, &["rev-parse", "HEAD"]);
        git(&agent, &["checkout", "-q", "-b", "next", "main"]);
        let two = commit(&agent, "two");
        commit_before(&r.at("project"), "newest");
        let out = Command::new("git")
            .args(["-c", "user.name=T", "-c", "user.email=t@example.com"])
            .args(["rebase", "-q", "--exec", "false", "main"])
            .current_dir(&agent)
            .output()
            .unwrap();
        assert!(!out.status.success(), "it stops after its first commit");
        let made = r.wip.committed(&agent, mark.as_deref(), 0).unwrap();
        assert_eq!(made.commits, [new, two]);
        assert!(made.midway.is_some());
    }

    #[test]
    fn only_commits_made_since_and_still_wanted_are_found() {
        let r = Rig::new();
        let agent = r.at("agent");
        let first = git(&agent, &["rev-parse", "HEAD"]);
        git(&agent, &["branch", "theirs"]);
        let before = commit(&agent, "before");
        let mark = r.wip.mark(&agent);
        let made = || {
            let made = r.wip.committed(&agent, mark.as_deref(), 0).unwrap();
            assert_eq!(made.midway, None);
            made.commits
        };
        assert_eq!(made(), [""; 0]);
        git(&agent, &["checkout", "-q", "-b", "side"]);
        assert_eq!(made(), [""; 0]);
        commit(&agent, "one");
        git(&agent, &["commit", "-q", "--amend", "-m", "one again"]);
        let one = git(&agent, &["rev-parse", "HEAD"]);
        assert_eq!(made(), std::slice::from_ref(&one));
        // Left for another place, it still counts; the place doesn't.
        git(&agent, &["checkout", "-q", "theirs"]);
        assert_eq!(made(), std::slice::from_ref(&one));
        let two = commit(&agent, "two");
        assert_eq!(made(), [one.clone(), two.clone()]);
        // One it dropped doesn't.
        commit(&agent, "three");
        git(&agent, &["reset", "-q", "--hard", &two]);
        assert_eq!(made(), [one.clone(), two.clone()]);
        // Back at one it left, it may still replace it.
        git(&agent, &["checkout", "-q", "side"]);
        git(&agent, &["commit", "-q", "--amend", "-m", "one at last"]);
        let one = git(&agent, &["rev-parse", "HEAD"]);
        assert_eq!(made(), [two.clone(), one.clone()]);
        // On no branch, one left by a checkout still counts, until it is replaced.
        git(&agent, &["checkout", "-q", "--detach"]);
        let loose = commit(&agent, "loose");
        git(&agent, &["checkout", "-q", "theirs"]);
        assert_eq!(made(), [two.clone(), loose.clone()]);
        git(&agent, &["checkout", "-q", &loose]);
        git(&agent, &["reset", "-q", "--hard", &one]);
        git(&agent, &["checkout", "-q", "theirs"]);
        assert_eq!(made(), [two.clone(), one]);
        git(&agent, &["merge", "-q", "--no-edit", "side"]);
        let both = git(&agent, &["rev-parse", "HEAD"]);
        assert_eq!(made(), std::slice::from_ref(&both));
        // Its time is in seconds.
        std::thread::sleep(Duration::from_millis(1100));
        git(&agent, &["checkout", "-q", "--detach", &first]);
        git(&agent, &["merge", "-q", &before]);
        assert_eq!(made(), std::slice::from_ref(&both));
        // Git cleared out its oldest steps.
        let log = r.at("project/.git/worktrees/agent/logs/HEAD");
        let all = fs::read_to_string(&log).unwrap();
        let later: Vec<&str> = all.lines().skip(4).collect();
        fs::write(&log, later.join("\n") + "\n").unwrap();
        assert_eq!(made(), [both]);
        // With no log to go by, or an emptied one, it can't be told.
        fs::write(&log, "").unwrap();
        assert!(r.wip.committed(&agent, mark.as_deref(), 0).is_err());
        fs::remove_file(&log).unwrap();
        assert!(r.wip.committed(&agent, mark.as_deref(), 0).is_err());
    }

    #[test]
    fn with_no_mark_an_older_commit_made_there_isnt_the_agents() {
        let r = Rig::new();
        let agent = r.at("agent");
        commit(&agent, "before");
        let made = r.wip.committed(&agent, None, u64::MAX).unwrap();
        assert_eq!(made.all, [""; 0]);
    }

    #[test]
    fn a_tagged_commit_that_was_reset_away_is_still_wanted() {
        let r = Rig::new();
        let agent = r.at("agent");
        let mark = r.wip.mark(&agent);
        let one = commit(&agent, "one");
        git(&agent, &["tag", "v1"]);
        git(&agent, &["reset", "-q", "--hard", "HEAD~1"]);
        let made = r.wip.committed(&agent, mark.as_deref(), 0).unwrap();
        assert_eq!(made.commits, [one]);
    }

    /// A rebase of `agent`'s commits onto `onto` that stops on a conflict in its first one.
    fn conflicts(agent: &Path, onto: &str) {
        let out = Command::new("git")
            .args(["-c", "user.name=T", "-c", "user.email=t@example.com"])
            .args(["-c", "commit.gpgsign=false", "rebase", "-q", onto])
            .current_dir(agent)
            .output()
            .unwrap();
        assert!(!out.status.success(), "it stops at the conflict");
    }

    #[test]
    fn a_pipe_in_place_of_a_rebases_file_holds_nothing_up() {
        for d in ["rebase-merge", "rebase-apply"] {
            let r = Rig::new();
            let agent = r.at("agent");
            let mark = r.wip.mark(&agent);
            let one = commit(&agent, "one");
            let dir = r.wip.checkout(&agent).unwrap().join(d);
            fs::create_dir(&dir).unwrap();
            let made = Command::new("mkfifo").arg(dir.join("orig-head")).status();
            assert!(made.unwrap().success());
            let (tell, told) = std::sync::mpsc::channel();
            // one-shot: ends with the read, or with the test when that never does.
            std::thread::spawn(move || {
                let made = r.wip.committed(&agent, mark.as_deref(), 0);
                let _ = tell.send(made.map(|m| m.commits));
            });
            let made = told.recv_timeout(Duration::from_secs(30));
            assert_eq!(made.expect("it is read"), Ok(vec![one]), "{d}");
        }
    }

    #[test]
    fn a_pipe_in_place_of_a_checkouts_log_isnt_an_empty_log() {
        let r = Rig::new();
        let agent = r.at("agent");
        assert!(r.wip.mark(&agent).is_some());
        let log = r.wip.checkout(&agent).unwrap().join("logs/HEAD");
        fs::remove_file(&log).unwrap();
        assert!(Command::new("mkfifo").arg(&log).status().unwrap().success());
        let (tell, told) = std::sync::mpsc::channel();
        // one-shot: ends with the read, or with the test when that never does.
        std::thread::spawn(move || {
            let _ = tell.send(r.wip.mark(&agent));
        });
        let mark = told.recv_timeout(Duration::from_secs(30));
        assert_eq!(mark.expect("it is read"), None);
    }

    #[test]
    fn a_push_address_of_its_own_is_where_work_goes() {
        let r = Rig::new();
        let project = r.at("project");
        git(&project, &["config", "remote.origin.url", "/read/here"]);
        let to = |r: &Rig| r.wip.project(&project).unwrap().1.unwrap();
        assert_eq!(to(&r).as_deref(), Some("/read/here"));
        git(&project, &["config", "remote.origin.pushurl", "/push/here"]);
        assert_eq!(to(&r).as_deref(), Some("/push/here"));
        assert!(!good_remote("DISABLED"));
    }

    #[test]
    fn a_rebase_under_way_is_judged_by_the_commit_it_began_at() {
        for theirs in [true, false] {
            let r = Rig::new();
            let (agent, project) = (r.at("agent"), r.at("project"));
            let mark = r.wip.mark(&agent);
            git(&project, &["checkout", "-q", "-b", "other"]);
            fs::write(project.join("x"), "another").unwrap();
            git(&project, &["add", "x"]);
            git(&project, &["commit", "-q", "-m", "another x"]);
            git(&project, &["checkout", "-q", "main"]);
            let began = if theirs {
                let one = commit(&project, "x");
                git(&agent, &["merge", "-q", "main"]);
                one
            } else {
                commit(&agent, "x")
            };
            conflicts(&agent, "other");
            let made = r.wip.committed(&agent, mark.as_deref(), 0).unwrap();
            assert_eq!(made.elsewhere, theirs.then_some(began), "{theirs}");
        }
    }
}
